"""execution-v2-evening：前一晚第一次成功同步即決策（暫存 schema；與 execution-v1 分開累積）"""
from __future__ import annotations

import json
from dataclasses import replace
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from core.execution import ledger
from core.execution import policy as pol
from core.execution.policy import EXECUTION_V1, EXECUTION_V2_EVENING, PRIMARY_SCOPE, strategy_id
from core.odds import store
from core.odds.canonical import MONEYLINE
from core.odds.store import persist_snapshots
from core.sizing.policy import RISK_V1
from test_execution_db import finalize, rows, second_game
from test_pricing_artifact import S, TIP, game, insert_pred, league, setup  # noqa: F401
from test_sizing_db import generous_ml

pytestmark = pytest.mark.db
M = timedelta(minutes=1)
TPE = ZoneInfo("Asia/Taipei")
DAY = TIP.astimezone(TPE).date()                                  # betting day
SID = strategy_id(EXECUTION_V2_EVENING, RISK_V1, PRIMARY_SCOPE)
V1 = strategy_id(EXECUTION_V1, RISK_V1, PRIMARY_SCOPE)


def tpe(days, hh, mm=0):
    return datetime.combine(DAY + timedelta(days=days), time(hh, mm), TPE).astimezone(timezone.utc)


EVE = tpe(-1, 21)


@pytest.fixture(autouse=True)
def active(monkeypatch):
    """合成賽程早於正式啟用日 → 測試內把啟用時間提前（同一版本字串，登記表一併替換）。"""
    p = replace(EXECUTION_V2_EVENING, tracking_start=TIP - timedelta(days=5))
    monkeypatch.setitem(pol.REGISTERED_EXECUTION_POLICIES, p.version, p)
    return p


def sync(db, gids, snap, pressed, *, state="succeeded", n_snapshots=1, status="matched"):
    """一次瀏覽器同步：每場一個 fetch run（各自擷取時間）→ job 在 2 分鐘後完成。回傳完成時間 T。"""
    run_ids = []
    for i, gid in enumerate(gids):
        at = pressed + timedelta(seconds=10 * (i + 1))
        with db.cursor() as cur:
            rid = store.start_run(cur, "twsport", at)
        if n_snapshots:
            with db.transaction() as cur:
                persist_snapshots(cur, [(gid, snap)], source="twsport", fetched_at=at, run_id=rid)
        with db.cursor() as cur:
            store.finish_run(cur, rid, fetched_at=at, finished_at=at, outcome="success", diagnostics={
                "events": [{"game_id": gid, "status": status, "n_snapshots": n_snapshots, "skipped_in_play": False}]})
        run_ids.append(rid)
    done = pressed + 2 * M
    with db.cursor() as cur:
        cur.execute("INSERT INTO users(email, password_hash) VALUES ('evening@test.local', 'x') "
                    "ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id")
        uid = cur.fetchone()["id"]
        key = pressed.isoformat()
        cur.execute("""INSERT INTO browser_sync_jobs (id, user_id, client_request_id, betting_day, state, created_at,
                         expires_at, finished_at, summary) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                    (key, uid, key, DAY, state, pressed, pressed + 5 * M, done, json.dumps({"run_ids": run_ids})))
    return done


def ml(setup, bump=0.0):
    oh, oa = generous_ml(setup)
    return S(MONEYLINE, prices={"home": round(oh + bump, 2), "away": oa})


def job(db, setup, policy, now, **kw):
    return ledger.paper_decision_job(now, policy=policy, root=setup["root"], db=db, **kw)


def test_first_evening_sync_decides_once_with_joint_batch(db, game, setup, seeded, active):
    g2 = second_game(db, seeded, TIP + 60 * M)
    early = insert_pred(db, game, setup, EVE - 180 * M, kind="early")
    insert_pred(db, g2, setup, EVE - 180 * M, kind="early")
    t = sync(db, [game, g2], ml(setup), EVE)
    insert_pred(db, game, setup, t + 1 * M, kind="refresh")                     # T 之後的預測不可用
    rep = job(db, setup, active, t + 4 * M)
    assert rep.strategies[SID]["decided"] == 2 and rep.strategies[SID]["missed"] == 0
    ds = rows(db, "paper_strategy_decisions")
    # 開賽時間不同、擷取時間不同，仍是同一次同步 → 同一個 T、一起分配當日額度
    assert {(d["strategy_id"], d["decision_time"], d["committed_fraction_before"]) for d in ds} == {(SID, t, 0.0)}
    d = next(x for x in ds if x["game_id"] == game)
    assert (d["decision_status"], d["prediction_id"], d["execution_policy_version"]) == (
        "bet", early, "execution-v2-evening")
    assert d["evaluation_lag_seconds"] == 240 and d["evidence_label"] == "taiwan_sports_lottery_strategy"
    before = [dict(r) for r in rows(db, "paper_strategy_bets")]
    # 當晚再次同步（賠率更好）→ 不重選
    t2 = sync(db, [game, g2], ml(setup, 0.6), EVE + 90 * M)
    assert job(db, setup, active, t2 + 2 * M).strategies[SID]["decided"] == 0
    assert [dict(r) for r in rows(db, "paper_strategy_bets")] == before and rows(db, "bets") == []


@pytest.mark.parametrize("pressed,due", [(tpe(-1, 17, 59), False), (tpe(-1, 18), True), (tpe(0, 1, 59), True),
                                         (tpe(0, 2), False)])
def test_window_boundaries_use_taipei_press_time(db, game, setup, active, pressed, due):
    t = sync(db, [game], ml(setup), pressed)
    with db.cursor() as cur:
        assert bool(ledger.evening_due_games(cur, SID, t + M, active)) is due
        assert ledger.paper_has_work(cur, t + M, policies=(active,)) is due


def test_uncovered_games_wait_for_the_next_sync_in_window(db, game, setup, active):
    insert_pred(db, game, setup, EVE - 180 * M, kind="early")
    for i, kw in enumerate((dict(state="failed"), dict(status="unmatched"), dict(n_snapshots=0))):
        t = sync(db, [game], ml(setup), EVE + i * 10 * M, **kw)
        assert job(db, setup, active, t + M).strategies[SID]["decided"] == 0
    t = sync(db, [game], ml(setup), EVE + 60 * M, state="partial")              # 匯入成功、物化未完成 → 盤口仍是觀測
    assert job(db, setup, active, t + M).strategies[SID]["decided"] == 1
    assert rows(db, "paper_strategy_decisions")[0]["decision_time"] == t


def test_late_job_is_missed_and_syncs_before_activation_are_ignored(db, game, setup, active, monkeypatch):
    insert_pred(db, game, setup, EVE - 180 * M, kind="early")
    t = sync(db, [game], ml(setup), EVE)
    later = replace(active, tracking_start=EVE + M)
    monkeypatch.setitem(pol.REGISTERED_EXECUTION_POLICIES, later.version, later)
    assert job(db, setup, later, t + M).strategies[SID]["decided"] == 0          # 啟用前的同步不補記
    monkeypatch.setitem(pol.REGISTERED_EXECUTION_POLICIES, active.version, active)
    assert job(db, setup, active, t + 16 * M).strategies[SID]["missed"] == 1
    d = rows(db, "paper_strategy_decisions")[0]
    assert (d["no_bet_reason"], d["decision_time"]) == ("decision_window_missed", t)


def test_both_versions_keep_separate_ledgers_and_settle(db, game, setup, active):
    insert_pred(db, game, setup, EVE - 180 * M, kind="early")
    t = sync(db, [game], ml(setup), EVE)
    job(db, setup, active, t + M)
    rep = job(db, setup, EXECUTION_V1, TIP - 58 * M)                             # 前一晚的盤口對 T-60 已過期
    assert rep.strategies[V1]["no_bet"] == {"stale_odds": 1}
    assert {(d["strategy_id"], d["decision_status"]) for d in rows(db, "paper_strategy_decisions")} == {
        (SID, "bet"), (V1, "no_bet")}
    finalize(db, game)
    assert ledger.paper_settlement_job(TIP + 240 * M, db=db).settled == 1
    assert ledger.paper_performance(policy=active, db=db)["metrics"]["n_bets"] == 1
    assert ledger.paper_performance(db=db)["metrics"]["n_bets"] == 0
