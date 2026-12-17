"""Reduced wire rows must produce the identical decision / sizing outputs."""
from dataclasses import asdict
from datetime import timedelta

from core.decision import board, job as decision
from core.odds.canonical import MONEYLINE, CLOSED
from core.pricing import job as pricing
from core.pricing.alignment import latest_snapshots_as_of, select_prediction
from core.pricing.queries import load_latest_odds
from core.read_cache import read_unchanged
from core.sizing import job as sizing
from core.timeutil import tpe_date
from test_pricing_artifact import TIP, S, game, league, setup, insert_pred, write_odds  # noqa: F401
from test_sizing_db import prepare


def _legacy(cur, gid, now):
    out = {}
    for key, table, timecol in [('odds','odds_snapshots','fetched_at'),
                                ('preds','predictions','created_at'),
                                ('pricing','market_pricing_snapshots','analysis_as_of'),
                                ('sizing','bet_sizing_snapshots','analysis_as_of')]:
        cur.execute(f'SELECT * FROM {table} WHERE game_id=%s AND {timecol}<=%s ORDER BY id', (gid, now))
        out[key] = cur.fetchall()
    cur.execute('SELECT id,date_utc,status FROM games WHERE id=%s', (gid,))
    out['games'] = cur.fetchall()
    return out


def test_reduced_inputs_keep_fallback_asof_provenance_and_entire_board(db, game, setup):
    t1 = TIP-timedelta(hours=10)
    prepare(db, game, setup, t1)
    pricing.pricing_job(t1+timedelta(minutes=1), root=setup['root'], db=db)
    sizing.sizing_job(t1+timedelta(minutes=1), db=db)
    good = insert_pred(db, game, setup, t1+timedelta(minutes=20))
    now = t1+timedelta(minutes=25)
    pricing.pricing_job(now, root=setup['root'], db=db)
    sizing.sizing_job(now, db=db)
    bad = insert_pred(db, game, setup, now-timedelta(seconds=30))
    future = insert_pred(db, game, setup, now-timedelta(seconds=15))
    with db.cursor() as cur:
        cur.execute("UPDATE predictions SET features_json=features_json-'artifact_version' WHERE id=%s", (bad,))
        cur.execute("UPDATE predictions SET features_json=jsonb_set(features_json,'{prediction_as_of_utc}',to_jsonb(%s::text)) WHERE id=%s",
                    ((now+timedelta(hours=1)).isoformat(), future))
        old = _legacy(cur, game, now)
        reduced = decision.load_day_inputs(cur, tpe_date(TIP), now)
    assert select_prediction(reduced['preds'], game, now).prediction_id == good
    assert len(reduced['pricing']) < len(old['pricing'])
    assert len(reduced['sizing']) < len(old['sizing'])
    a = sizing.select_candidates(old['games'], old['odds'], old['preds'], old['pricing'], now)
    b = sizing.select_candidates(reduced['games'], reduced['odds'], reduced['preds'], reduced['pricing'], now)
    assert asdict(a) == asdict(b)
    def build(inp):
        return board.build_board(board.BoardInputs(now=now, betting_day=tpe_date(TIP), user_id=1,
            games=inp['games'], odds_rows=inp['odds'], pred_rows=inp['preds'],
            pricing_rows=inp['pricing'], sizing_rows=inp['sizing']))
    assert asdict(build(old)) == asdict(build(reduced))


def test_latest_closed_quote_ties_and_bookmaker_fallback_do_not_reopen_market(db, game, setup):
    t1 = TIP-timedelta(hours=10)
    prepare(db, game, setup, t1)
    write_odds(db, game, S(MONEYLINE, status=CLOSED, prices={'home':1.8,'away':2.0}), t1+timedelta(minutes=1))
    with db.cursor() as cur:
        # The ingestion uniqueness guard intentionally rejects changed content
        # at an identical source timestamp. Model legacy ties explicitly here.
        cur.execute("UPDATE odds_snapshots SET bookmaker='',fetched_at=%s WHERE game_id=%s AND market='ml' AND market_status='closed'", (t1, game))
    write_odds(db, game, S(MONEYLINE, prices={'home':2.1,'away':1.8}), t1+timedelta(hours=1))
    now = t1+timedelta(minutes=5)
    with db.cursor() as cur:
        old = _legacy(cur, game, now)['odds']
        reduced = load_latest_odds(cur, [game], now)
    assert latest_snapshots_as_of(old, now) == latest_snapshots_as_of(reduced, now)
    assert len(reduced) < len(old)
    assert next(r for r in reduced if r['market']=='ml')['market_status']=='closed'


def test_verified_query_hit_sends_only_revision_and_updates_changed_rows(db):
    with db.cursor() as cur:
        cur.execute("CREATE TEMP TABLE quota_test_rows (id int PRIMARY KEY, payload jsonb)")
        try:
            cur.execute("""INSERT INTO quota_test_rows VALUES (1, '{"state":"pending"}'), (2, '{"state":"open"}')""")

            def fetch():
                rows = read_unchanged(cur, ("quota-test",), "SELECT * FROM quota_test_rows", ())
                return rows, cur.rowcount

            original, sent = fetch()
            assert sent == 2
            assert fetch() == (original, 1)
            cur.execute("""UPDATE quota_test_rows SET payload='{"state":"settled"}' WHERE id=1""")
            corrected, sent = fetch()
            assert sent == 2
            assert corrected[0]["payload"]["state"] == "settled"
            assert fetch() == (corrected, 1)
            cur.execute("DELETE FROM quota_test_rows")
            assert fetch() == ([], 1)
        finally:
            cur.execute("DROP TABLE quota_test_rows")


def test_at_tip_and_final_keep_full_board_without_market_downloads(db, game, setup):
    prepare(db, game, setup, TIP-timedelta(hours=10))
    with db.cursor() as cur:
        for status in ("scheduled", "final"):
            cur.execute("UPDATE games SET status=%s WHERE id=%s", (status, game))
            old = _legacy(cur, game, TIP)
            new = decision.load_day_inputs(cur, tpe_date(TIP), TIP)
            assert old["odds"] and new["preds"]
            assert new["odds"] == new["pricing"] == new["sizing"] == []

            def render(rows):
                return asdict(board.build_board(board.BoardInputs(
                    now=TIP, betting_day=tpe_date(TIP), user_id=1, games=rows["games"],
                    odds_rows=rows["odds"], pred_rows=rows["preds"],
                    pricing_rows=rows["pricing"], sizing_rows=rows["sizing"])))
            assert render(old) == render(new)


def test_sizing_reference_cache_rechecks_asof_and_ties(db):
    from core.pricing.queries import load_sizing_references
    with db.transaction() as cur:
        cur.execute("""CREATE TEMP TABLE bet_sizing_snapshots(
            id bigint PRIMARY KEY,market_pricing_snapshot_id bigint,risk_policy_version text,
            analysis_as_of timestamptz) ON COMMIT DROP""")
        cur.execute("""INSERT INTO bet_sizing_snapshots VALUES
            (1,10,'v',%s),(2,20,'v',%s),(3,10,'v',%s),(4,10,'v',%s)""",
            (TIP, TIP, TIP+timedelta(seconds=1), TIP+timedelta(seconds=1)))

        def ids(at):
            return [r["id"] for r in load_sizing_references(cur, [10,20], "v", at)]
        assert ids(TIP) == [1,2]
        assert ids(TIP) == [1,2] and cur.rowcount == 1
        assert ids(TIP+timedelta(seconds=1)) == [2,4]
        cur.execute("DELETE FROM bet_sizing_snapshots WHERE id=4")
        assert ids(TIP+timedelta(seconds=1)) == [2,3]
        assert ids(TIP) == [1,2]
