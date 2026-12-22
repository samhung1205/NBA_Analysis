"""Verified, in-database archive. No keys or immutable audit IDs are regenerated."""
from datetime import timedelta

from .quota_archive import archive_history, preview

# Only closed history: no latest series (including ties), daily sizing head,
# retained opportunities, wager references or unresolved games may be moved.
_PRICES = """
WITH odds AS (
 SELECT id, fetched_at, max(fetched_at) OVER
 (PARTITION BY game_id,source,COALESCE(bookmaker,source),market) AS latest,
 max(fetched_at) OVER
 (PARTITION BY game_id,source,COALESCE(NULLIF(bookmaker,''),source),market) AS normalized
 FROM odds_snapshots
), sizes AS (
 SELECT id, market_pricing_snapshot_id, betting_day, analysis_as_of,
 max(analysis_as_of) OVER (PARTITION BY betting_day,risk_policy_version) AS daily
 FROM bet_sizing_snapshots
), keep AS (
 SELECT pricing_snapshot_id AS id FROM decision_opportunities
 UNION SELECT reference_pricing_snapshot_id FROM bets
 UNION SELECT market_pricing_snapshot_id FROM sizes WHERE analysis_as_of=daily OR betting_day >= %s
 UNION SELECT market_pricing_snapshot_id FROM sizes WHERE id IN (
 SELECT sizing_snapshot_id FROM decision_opportunities UNION SELECT reference_sizing_snapshot_id FROM bets)
)
SELECT m.id FROM market_pricing_snapshots m JOIN games g ON g.id=m.game_id
 JOIN odds o ON o.id=m.odds_snapshot_id
 WHERE g.status='final' AND (g.date_utc AT TIME ZONE 'Asia/Taipei')::date < %s
 AND m.analysis_as_of < (%s::date::timestamp AT TIME ZONE 'Asia/Taipei')
 AND o.fetched_at<o.latest AND o.fetched_at<o.normalized
 AND NOT EXISTS (SELECT 1 FROM keep k WHERE k.id=m.id)
"""
# International quotes are diagnostic only. Once a game has been over for a few
# days their derived pricing and sizing are not needed online. Raw odds, Taiwan
# rows and anything a retained opportunity or wager points to stay in place. So
# does a row JSON cannot reproduce exactly (a -0.0 line): it must not stop the job.
INTL_KEEP_DAYS = 3
_INTL_SIZING = """
SELECT s.id FROM bet_sizing_snapshots s JOIN games g ON g.id=s.game_id
 WHERE s.source='oddsapi' AND g.status='final' AND (g.date_utc AT TIME ZONE 'Asia/Taipei')::date < %s
 AND NOT EXISTS (SELECT 1 FROM decision_opportunities o WHERE o.sizing_snapshot_id=s.id)
 AND NOT EXISTS (SELECT 1 FROM bets b WHERE b.reference_sizing_snapshot_id=s.id)
 AND record_send(s)=record_send(jsonb_populate_record(NULL::bet_sizing_snapshots,to_jsonb(s)))
"""
_INTL_PRICES = """
SELECT m.id FROM market_pricing_snapshots m JOIN games g ON g.id=m.game_id
 WHERE m.source='oddsapi' AND g.status='final' AND (g.date_utc AT TIME ZONE 'Asia/Taipei')::date < %s
 AND NOT EXISTS (SELECT 1 FROM decision_opportunities o WHERE o.pricing_snapshot_id=m.id)
 AND NOT EXISTS (SELECT 1 FROM bets b WHERE b.reference_pricing_snapshot_id=m.id)
 AND NOT EXISTS (SELECT 1 FROM bet_sizing_snapshots s WHERE s.market_pricing_snapshot_id=m.id)
 AND record_send(m)=record_send(jsonb_populate_record(NULL::market_pricing_snapshots,to_jsonb(m)))
"""
_TABLES = {
    "cold_decisions": ("snapshot_id", 4),
    "cold_sizing_batches": ("batch_key", 4),
    "bet_sizing_snapshots": ("id", 250),
    "market_pricing_snapshots": ("id", 250),
}


def _setup(cur):
    cur.execute("SET LOCAL lock_timeout='3s'")
    cur.execute("SET LOCAL statement_timeout='150s'")
    cur.execute("SET LOCAL extra_float_digits=3")
    cur.execute("SET LOCAL timezone='UTC'")
    cur.execute("SELECT n.nspname AS ns FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE extname='pgcrypto'")
    if (cur.fetchone() or {}).get("ns") != "extensions":
        raise RuntimeError("pgcrypto required in extensions schema")


def _unpack(alias):
    return f"extensions.pgp_sym_decrypt({alias}.payload,'nba-codec-v1')"


def _pack(cur, table, where):
    key, batch = _TABLES[table]
    # The codec label is public. RLS and database permissions protect the data.
    cur.execute(f"""WITH moved AS (
        DELETE FROM {table} t WHERE {where} RETURNING t.*
    ), numbered AS (
        SELECT (row_number() OVER (ORDER BY x.{key})-1)/{batch} AS grp, x AS item FROM moved x
    ), batches AS MATERIALIZED (
        SELECT count(*) AS n,jsonb_agg(to_jsonb(item))::text AS body FROM numbered GROUP BY grp
    ), inserted AS (
        INSERT INTO cold_packs(source_table,row_count,digest,payload)
        SELECT %s,n,sha256(convert_to(body,'UTF8'))::text,
           extensions.pgp_sym_encrypt(body,'nba-codec-v1','compress-algo=2,compress-level=6,s2k-count=1024')
        FROM batches RETURNING *
    ), unpacked AS MATERIALIZED (
        SELECT row_count,digest,{_unpack('a')} AS body FROM inserted a
    ), restored AS (
        SELECT r.* FROM unpacked u CROSS JOIN LATERAL jsonb_populate_recordset(NULL::{table},u.body::jsonb) r
    )
    SELECT (SELECT count(*) FROM moved) AS n,
        (SELECT count(*) FROM restored) AS recovered,
        (SELECT bool_and(digest=sha256(convert_to(body,'UTF8'))::text AND
          jsonb_array_length(body::jsonb)=row_count) FROM unpacked) AS verified,
        (SELECT array_agg(sha256(record_send(m)) ORDER BY m.{key}) FROM moved m)
        IS NOT DISTINCT FROM
        (SELECT array_agg(sha256(record_send(r)) ORDER BY r.{key}) FROM restored r) AS identical""", (table,))
    check = cur.fetchone()
    if check["n"] and not (check["n"] == check["recovered"] and check["verified"] and check["identical"]):
        raise ValueError("pack round trip failed")
    return check["n"]


def compact(conn, *, before, tables, max_prices=5000):
    from psycopg.pq import TransactionStatus
    if conn.info.transaction_status != TransactionStatus.IDLE or not 0 < max_prices <= 10000:
        raise ValueError("dedicated connection and bounded batch required")
    with conn.transaction(), conn.cursor() as cur:
        _setup(cur)
        cur.execute("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date + 1 AS cutoff")
        if before > cur.fetchone()["cutoff"]:
            raise ValueError("retain future local days")
        cur.execute("SELECT pg_advisory_xact_lock(hashtext('nba-cold-packs'))")
        counts = {}
        for table in tables:
            if table in ("cold_decisions", "cold_sizing_batches"):
                key = _TABLES[table][0]
                counts[table] = _pack(cur, table, f"t.{key} IN (SELECT {key} FROM {table} ORDER BY {key} LIMIT 100)")
            elif table == "prices":
                cur.execute("""LOCK TABLE bets,decision_opportunities,bet_sizing_snapshots,
                    market_pricing_snapshots,odds_snapshots,games IN SHARE ROW EXCLUSIVE MODE""")
                cur.execute("CREATE TEMP TABLE pack_prices ON COMMIT DROP AS "+_PRICES+" ORDER BY m.id LIMIT %s",
                            (before, before, before, max_prices))
                cur.execute("CREATE UNIQUE INDEX ON pack_prices(id)")
                counts["sizing"] = _pack(cur, "bet_sizing_snapshots",
                    "t.market_pricing_snapshot_id IN (SELECT id FROM pack_prices)")
                cur.execute("""SELECT 1 FROM bet_sizing_snapshots WHERE
                    market_pricing_snapshot_id IN (SELECT id FROM pack_prices) LIMIT 1""")
                if cur.fetchone():
                    raise RuntimeError("refuse cascading removal")
                counts["prices"] = _pack(cur, "market_pricing_snapshots","t.id IN (SELECT id FROM pack_prices)")
            elif table == "intl":
                cur.execute("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date AS today")
                if before > cur.fetchone()["today"] - timedelta(days=INTL_KEEP_DAYS):
                    raise ValueError("retain recent international pricing")
                cur.execute("""LOCK TABLE bets,decision_opportunities,bet_sizing_snapshots,
                    market_pricing_snapshots,games IN SHARE ROW EXCLUSIVE MODE""")
                # Sizing first: pricing is only selected once nothing depends on it.
                for name, live, select in (("intl_sizing", "bet_sizing_snapshots", _INTL_SIZING),
                                           ("intl_prices", "market_pricing_snapshots", _INTL_PRICES)):
                    cur.execute(f"CREATE TEMP TABLE pack_{name} ON COMMIT DROP AS {select} ORDER BY 1 LIMIT %s",
                                (before, max_prices))
                    cur.execute(f"CREATE UNIQUE INDEX ON pack_{name}(id)")
                    counts[name] = _pack(cur, live, f"t.id IN (SELECT id FROM pack_{name})")
                counts["intl"] = counts["intl_sizing"] + counts["intl_prices"]
            else:
                raise ValueError("unknown scope")
        return counts


def unpack_all(cur):
    _setup(cur)
    cur.execute("SELECT pg_advisory_xact_lock(hashtext('nba-cold-packs'))")
    for table in ("market_pricing_snapshots", "bet_sizing_snapshots", "cold_decisions", "cold_sizing_batches"):
        cur.execute(f"""WITH moved AS (DELETE FROM cold_packs WHERE source_table=%s RETURNING *),
            recovered AS MATERIALIZED (SELECT row_count,digest,{_unpack('m')} body FROM moved m),
            restored AS (INSERT INTO {table} SELECT r.* FROM recovered x
                CROSS JOIN LATERAL jsonb_populate_recordset(NULL::{table},x.body::jsonb) r
                WHERE digest=sha256(convert_to(body,'UTF8'))::text RETURNING 1)
            SELECT COALESCE(sum(row_count),0)=(SELECT count(*) FROM restored) AS ok FROM recovered""",(table,))
        if not cur.fetchone()["ok"]:
            raise ValueError("incomplete recovery")


def scheduled():
    """Run once at a quiet Taipei time. Never auto-enable on a fresh schema."""
    import logging
    from .db import get_pool
    log = logging.getLogger(__name__)
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('cold_packs') IS NOT NULL AS ready")
            if not cur.fetchone()["ready"]:
                return
            cur.execute("""SELECT EXISTS (SELECT 1 FROM cold_packs) AS started,
                           (now() AT TIME ZONE 'Asia/Taipei')::date AS today,
                           (now() AT TIME ZONE 'UTC')::date AS utc_day""")
            state = cur.fetchone()
            if not state["started"]:
                return
            cutoff = state["today"] + timedelta(days=1)
            cuts = dict(injury_before=state["utc_day"] - timedelta(days=8), snapshots_before=cutoff)
            counts = preview(cur, **cuts)
            size = counts.pop("database_bytes")
            log.info("[quota] bytes=%d candidates=%s", size, counts)
            if size >= 430000000:
                log.warning("[quota] database approaching Free limit: %d bytes", size)
            if (counts["decisions"] > 300 or counts["opportunities"] > 60000
                    or counts["sizing"] > 40000 or counts["injuries"] > 50000):
                raise RuntimeError("unusually large archive; review required")
        if any(counts.values()):
            archive_history(conn, **cuts, expected_counts=counts)
        # Newly unreferenced sizing rows become eligible only after decisions move.
        if counts["decisions"]:
            with conn.cursor() as cur:
                remaining = preview(cur, **cuts)
                remaining.pop("database_bytes")
            if remaining["sizing"] > 40000 or any(remaining[k] for k in ("decisions", "opportunities", "injuries")):
                raise RuntimeError("archive scope changed; review required")
            if remaining["sizing"]:
                archive_history(conn, **cuts, expected_counts=remaining)
        changed = set()
        if counts["decisions"]:
            changed.update(("decision_opportunities", "decision_snapshots"))
        if counts["sizing"] or (counts["decisions"] and remaining["sizing"]):
            changed.add("bet_sizing_snapshots")
        for scope in ("cold_decisions", "cold_sizing_batches", "prices", "intl"):
            before = state["today"] - timedelta(days=INTL_KEEP_DAYS) if scope == "intl" else cutoff
            for _ in range(6):
                moved = compact(conn, before=before, tables=[scope], max_prices=1200)
                log.info("[quota] packed=%s", moved)
                if not moved[scope]:
                    break
                if scope in ("prices", "intl"):
                    changed.update(("market_pricing_snapshots", "bet_sizing_snapshots"))
                else:
                    changed.add(scope)
        if changed:
            _reclaim_if_needed(conn, log, changed)


def _reclaim_if_needed(conn, log, changed):
    """Reclaim physical space only under pressure, outside game windows.

    VACUUM FULL requires an exclusive lock. Use a separate short-lived
    connection so lock/statement timeouts cannot leak to pooled callers.
    """
    import psycopg
    from psycopg.rows import dict_row
    from .config import settings

    threshold = 410_000_000  # allow for other databases counted by the dashboard
    source = conn.execute("SELECT current_schema() AS ns,current_database() AS db,"
                          "pg_database_size(current_database()) AS n").fetchone()
    if source["ns"] != "public" or source["n"] < threshold:
        return
    with psycopg.connect(settings.database_url, autocommit=True, row_factory=dict_row, connect_timeout=8) as c:
        if c.execute("SELECT current_database() AS db,current_schema() AS ns").fetchone() != {
                "db": source["db"], "ns": "public"} or c.info.host != conn.info.host or c.info.port != conn.info.port:
            raise RuntimeError("maintenance connection mismatch")
        c.execute("SET lock_timeout='500ms'")
        c.execute("SET statement_timeout='25s'")
        for table in ("decision_opportunities", "bet_sizing_snapshots", "cold_decisions",
                      "cold_sizing_batches", "market_pricing_snapshots", "decision_snapshots"):
            if table not in changed:
                continue
            state = c.execute("""SELECT pg_database_size(current_database()) AS n,
                pg_total_relation_size(%s::regclass) AS bytes,
                (SELECT sum(size) FROM pg_ls_waldir()) AS wal,
                EXISTS(SELECT FROM games WHERE status IS DISTINCT FROM 'final'
                    AND date_utc BETWEEN now()-interval '6 hours' AND now()+interval '2 hours') AS busy""",
                (table,)).fetchone()
            if state["n"] < 395_000_000 or state["busy"]:
                break
            if state["bytes"] < 2_000_000:
                continue
            if state["n"] + state["wal"] + 2 * state["bytes"] >= 1_450_000_000:
                log.warning("[quota] insufficient rewrite headroom")
                break
            try:
                c.execute("VACUUM (FULL, ANALYZE) " + table)
            except (psycopg.errors.LockNotAvailable, psycopg.errors.QueryCanceled):
                log.warning("[quota] deferred busy table %s", table)
                break
            log.info("[quota] reclaimed %s before=%d", table, state["bytes"])
        log.info("[quota] final bytes=%d", c.execute(
            "SELECT pg_database_size(current_database()) AS n").fetchone()["n"])
