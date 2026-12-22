"""Cold storage keeps historical input and the live provenance contract."""
from datetime import date, timedelta

import pytest
from psycopg.errors import RaiseException

from core import quota_archive
from core.injury_asof import load_index
from core.jobs.daily import ingest_injury_rows
from core.production.injury_cache import load_recent
from core.timeutil import tpe_date
from test_decision_db import NOW, _ready, account, record_bet, run, user
from test_pricing_artifact import TIP, game, league, setup  # noqa: F401


def _table(cur, name):
    cur.execute(f"SELECT to_jsonb(r) AS row FROM {name} r ORDER BY id")
    return [r["row"] for r in cur.fetchall()]


def test_archive_keeps_live_references_and_round_trips(db, game, setup, tmp_path):
    _ready(db, game, setup)
    uid = user(db)
    account(db, uid)
    run(db, uid=uid)
    day = tpe_date(TIP)
    recent = NOW + timedelta(days=7)
    with db.cursor() as cur:
        cur.execute("SELECT id FROM decision_snapshots WHERE betting_day=%s", (day,))
        referenced_snapshot = cur.fetchone()["id"]
        cur.execute("SELECT * FROM decision_opportunities WHERE snapshot_id=%s AND scope_kind='taiwan_primary' LIMIT 1",
                    (referenced_snapshot,))
        opp = cur.fetchone()
        assert opp is not None
        record_bet(cur, uid, game, stake=5.0, opp=opp)
        # Same day, strictly newer headlines; also add a superseded snapshot
        # without an actual bet and one sizing replacement for every quote.
        for suffix in ("superseded", "latest"):
            cur.execute("""INSERT INTO decision_snapshots
                SELECT (jsonb_populate_record(NULL::decision_snapshots,to_jsonb(s) || jsonb_build_object(
                    'id',nextval('decision_snapshots_id_seq'),'input_fingerprint',%s::text,
                    'last_confirmed_at',last_confirmed_at + interval '1 minute' * %s))).*
                FROM decision_snapshots s WHERE id=%s RETURNING id""",
                        (suffix, 1 if suffix == "superseded" else 2, referenced_snapshot))
            sid = cur.fetchone()["id"]
            cur.execute("""INSERT INTO decision_opportunities
                SELECT (jsonb_populate_record(NULL::decision_opportunities,to_jsonb(o) || jsonb_build_object(
                    'id',nextval('decision_opportunities_id_seq'),'snapshot_id',%s::bigint))).*
                FROM decision_opportunities o WHERE snapshot_id=%s""", (sid, referenced_snapshot))
        cur.execute("""INSERT INTO bet_sizing_snapshots
            SELECT (jsonb_populate_record(NULL::bet_sizing_snapshots,to_jsonb(s) || jsonb_build_object(
                'id',nextval('bet_sizing_snapshots_id_seq'),'portfolio_key','new-head',
                'analysis_as_of',analysis_as_of + interval '1 minute'))).*
            FROM bet_sizing_snapshots s""")
        seed = [{
            "game_date": "10/21/2026", "matchup": "BOS@NYK", "team": "Boston Celtics",
            "player_name": "Synthetic, Player", "status": "Out", "reason": "fixture",
        }]
        ingest_injury_rows(cur, seed, NOW - timedelta(minutes=10))
        ingest_injury_rows(cur, seed, recent)
        cutoffs = dict(injury_before=(NOW+timedelta(days=1)).date(), snapshots_before=day+timedelta(days=1))
        old_history = load_index(cur)
        assert sum(len(entries) for s in old_history.snapshots for entries in s.entries.values()) == 2
        old_cache = load_recent(cur, NOW-timedelta(hours=1), NOW, tmp_path)
        names = ("injury_report_entries", "decision_snapshots", "decision_opportunities", "bet_sizing_snapshots", "bets")
        original = {name: _table(cur, name) for name in names}
        pending = quota_archive.preview(cur, **cutoffs)
        assert pending["decisions"] == pending["sizing"] == 0
        cur.execute("UPDATE games SET status='final' WHERE id=%s", (game,))
        scope = quota_archive.preview(cur, **cutoffs)
        scope.pop("database_bytes")
        cur.execute(quota_archive._OLD_DECISIONS, (cutoffs["snapshots_before"],))
        selected_ids = {r["id"] for r in cur.fetchall()}
    assert referenced_snapshot not in selected_ids
    assert selected_ids == {r["id"] for r in original["decision_snapshots"]
                            if r["input_fingerprint"] == "superseded"}
    assert scope["decisions"] == 1 and scope["opportunities"] > 0
    assert scope["sizing"] > 0 and scope["injuries"] == 1
    with db.get_pool().connection() as conn:
        with pytest.raises(ValueError, match="changed since review"):
            quota_archive.archive_history(conn, **cutoffs, expected_counts={**scope, "injuries": 0})
        assert quota_archive.archive_history(conn, **cutoffs, expected_counts=scope) == scope
    with db.cursor() as cur:
        assert load_index(cur) == old_history
        assert load_recent(cur, NOW-timedelta(hours=1), NOW, tmp_path) == old_cache
        assert _table(cur, "bets") == original["bets"]
        assert {r["input_fingerprint"] for r in _table(cur, "decision_snapshots") if r["betting_day"] == day.isoformat()} >= {"latest"}
        assert any(r["id"] == referenced_snapshot for r in _table(cur, "decision_snapshots"))
        assert any(r["id"] == opp["sizing_snapshot_id"] for r in _table(cur, "bet_sizing_snapshots"))
        with pytest.raises(RaiseException, match="immutable"):
            cur.execute("DELETE FROM decision_snapshots WHERE input_fingerprint='latest'")
        with pytest.raises(RaiseException, match="immutable"):
            cur.execute("DELETE FROM decision_opportunities WHERE snapshot_id=%s", (referenced_snapshot,))
        left = quota_archive.preview(cur, **cutoffs)
        assert left["decisions"] == 0 and left["sizing"] == 0 and left["injuries"] == 0
    with db.get_pool().connection() as conn:
        quota_archive.restore_history(conn)
    with db.cursor() as cur:
        assert {name: _table(cur, name) for name in names} == original
        assert load_index(cur) == old_history


def test_verified_pack_and_corrupt_rollback(db):
    from core.cold_packs import compact, unpack_all
    from psycopg import Error

    with db.cursor() as cur:
        cur.execute("""SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
                       WHERE e.extname='pgcrypto' AND n.nspname='extensions'""")
        if not cur.fetchone():
            pytest.skip("requires pgcrypto in extensions")
        cur.execute("""INSERT INTO cold_decisions VALUES (11,'{"id":11}', '[{"id":1}]')""")
        cur.execute("SELECT * FROM cold_decisions")
        expected = cur.fetchall()
    with db.get_pool().connection() as conn:
        assert compact(conn, before=date(2025, 1, 1), tables=["cold_decisions"]) == {"cold_decisions": 1}
        with pytest.raises((ValueError, Error)), conn.transaction(), conn.cursor() as cur:
            cur.execute("UPDATE cold_packs SET digest='broken'")
            unpack_all(cur)
        with conn.transaction(), conn.cursor() as cur:
            unpack_all(cur)
            cur.execute("SELECT * FROM cold_decisions")
            assert cur.fetchall() == expected


@pytest.mark.parametrize("with_board", [False, True])
def test_finished_international_rows_pack_and_restore(db, game, setup, with_board):
    """Only old, finished, unreferenced international rows leave the live tables."""
    from core.cold_packs import INTL_KEEP_DAYS, compact, unpack_all

    tables = ("market_pricing_snapshots", "bet_sizing_snapshots", "odds_snapshots", "decision_opportunities")
    _ready(db, game, setup)
    if with_board:
        uid = user(db)
        account(db, uid)
        run(db, uid=uid)
    with db.cursor() as cur:
        cur.execute("""SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
                       WHERE e.extname='pgcrypto' AND n.nspname='extensions'""")
        if not cur.fetchone():
            pytest.skip("requires pgcrypto in extensions")
        # The fixture's pick'em lines are -0.0. Keep exactly one to prove it is skipped.
        for t in tables[:2]:
            cur.execute(f"UPDATE {t} SET line=line+0, display_line=display_line+0")
        cur.execute("""UPDATE bet_sizing_snapshots SET line='-0'::float8 WHERE id=(
            SELECT min(id) FROM bet_sizing_snapshots WHERE source='oddsapi')
            RETURNING id, market_pricing_snapshot_id AS pricing""")
        inexact = cur.fetchone()
        original = {t: _table(cur, t) for t in tables}
        cur.execute("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date AS d")
        before = cur.fetchone()["d"] - timedelta(days=INTL_KEEP_DAYS)
    assert {r["source"] for r in original["bet_sizing_snapshots"]} == {"oddsapi", "twsport"}
    refs = {o["pricing_snapshot_id"] for o in original["decision_opportunities"]}
    assert bool(refs) == with_board

    def pack(**game_state):
        with db.cursor() as cur:
            cur.execute("UPDATE games SET status=%(status)s, date_utc=now() - %(age)s WHERE id=%(id)s",
                        dict(game_state, id=game))
        with db.get_pool().connection() as conn:
            return compact(conn, before=before, tables=["intl"], max_prices=5)

    with db.get_pool().connection() as conn, pytest.raises(ValueError, match="retain recent"):
        compact(conn, before=before + timedelta(days=1), tables=["intl"])
    assert pack(status="scheduled", age=timedelta(days=9))["intl"] == 0
    assert pack(status="final", age=timedelta(days=INTL_KEEP_DAYS - 1))["intl"] == 0
    moved = {"intl_sizing": 0, "intl_prices": 0}
    while (step := pack(status="final", age=timedelta(days=9)))["intl"]:
        for k in moved:
            moved[k] += step[k]
            assert step[k] <= 5

    def keep(row, table):
        if row["source"] != "oddsapi":
            return True
        if table == "bet_sizing_snapshots":
            return row["id"] == inexact["id"]
        return row["id"] in refs or row["id"] == inexact["pricing"]

    with db.cursor() as cur:
        live = {t: _table(cur, t) for t in tables}
        for t in ("market_pricing_snapshots", "bet_sizing_snapshots"):
            assert live[t] == [r for r in original[t] if keep(r, t)]
        assert live["odds_snapshots"] == original["odds_snapshots"]
        assert live["decision_opportunities"] == original["decision_opportunities"]
    assert moved["intl_sizing"] == len(original["bet_sizing_snapshots"]) - len(live["bet_sizing_snapshots"]) > 0
    assert moved["intl_prices"] == len(original["market_pricing_snapshots"]) - len(live["market_pricing_snapshots"])
    assert with_board or moved["intl_prices"] > 0
    with db.get_pool().connection() as conn, conn.transaction(), conn.cursor() as cur:
        unpack_all(cur)
    with db.cursor() as cur:
        assert {t: _table(cur, t) for t in tables} == original


def test_finished_day_keeps_both_api_and_confirmation_heads(db, game, setup):
    _ready(db, game, setup)
    uid = user(db)
    account(db, uid)
    run(db, uid=uid)
    day = tpe_date(TIP)
    with db.cursor() as cur:
        cur.execute("UPDATE games SET status='final' WHERE id=%s", (game,))
        cur.execute("SELECT id FROM decision_snapshots WHERE betting_day=%s", (day,))
        first = cur.fetchone()["id"]
        for key, minutes, confirmed in (("api", 3, 3), ("confirmed", 2, 4)):
            cur.execute("""INSERT INTO decision_snapshots
                SELECT (jsonb_populate_record(NULL::decision_snapshots,to_jsonb(s) || jsonb_build_object(
                    'id',nextval('decision_snapshots_id_seq'),'input_fingerprint',%s::text,
                    'as_of',as_of+interval '1 minute' * %s,
                    'last_confirmed_at',last_confirmed_at+interval '1 minute' * %s))).*
                FROM decision_snapshots s WHERE id=%s""", (key, minutes, confirmed, first))
        cur.execute(quota_archive._OLD_DECISIONS, (day+timedelta(days=1),))
        assert [r["id"] for r in cur.fetchall()] == [first]


@pytest.mark.parametrize("size,schema,busy,wal,vacuums", [
    (409999999, "public", False, 0, 0),
    (430000000, "test_only", False, 0, 0),
    (430000000, "public", True, 0, 0),
    (430000000, "public", False, 1050000000, 0),
    (430000000, "public", False, 100000000, 1),
])
def test_reclaim_guards_and_scope(monkeypatch, size, schema, busy, wal, vacuums):
    from unittest.mock import MagicMock
    import psycopg
    from core.cold_packs import _reclaim_if_needed

    source, maintenance = MagicMock(), MagicMock()
    source.info = maintenance.info
    source.execute.return_value.fetchone.return_value = {"n": size, "ns": schema, "db": "test"}
    maintenance.execute.return_value.fetchone.side_effect = [
        {"db": "test", "ns": "public"},
        {"n": size, "busy": busy, "bytes": 30000000, "wal": wal},
        {"n": size},
    ]
    connect = MagicMock()
    connect.return_value.__enter__.return_value = maintenance
    monkeypatch.setattr(psycopg, "connect", connect)
    _reclaim_if_needed(source, MagicMock(), {"decision_opportunities"})
    calls = [a.args[0] for a in maintenance.execute.call_args_list if a.args[0].startswith("VACUUM")]
    assert calls == ["VACUUM (FULL, ANALYZE) decision_opportunities"] * vacuums
