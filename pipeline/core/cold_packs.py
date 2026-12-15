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
        cur.execute("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date - 3 AS cutoff")
        if before > cur.fetchone()["cutoff"]:
            raise ValueError("retain three full local days")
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
            cutoff = state["today"] - timedelta(days=4)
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
        for scope in ("cold_decisions", "cold_sizing_batches", "prices"):
            for _ in range(6):
                moved = compact(conn, before=cutoff, tables=[scope], max_prices=1200)
                log.info("[quota] packed=%s", moved)
                if not moved[scope]:
                    break
