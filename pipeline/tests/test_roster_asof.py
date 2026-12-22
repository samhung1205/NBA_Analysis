"""當時名單：異動何時算已知、同日順序、陣容移除與補入（不連 DB）。"""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from core.models import player_impact as pi
from core.models import roster_asof as ra

UTC = timezone.utc
PIDS, TEAMS = {101: 1, 102: 2}, {9001: 10, 9002: 20}


def row(kind, day, team=9001, player=101, no=1):
    return {"Transaction_Type": kind, "TRANSACTION_DATE": f"{day}T00:00:00", "TEAM_ID": float(team),
            "PLAYER_ID": float(player), "GroupSort": f"{kind} {no}"}


def test_known_from_next_day_eastern():
    m = ra.moves([row("Trade", "2026-02-05", 9002)], PIDS, TEAMS)[1][0]
    assert m == (datetime(2026, 2, 6, 5, tzinfo=UTC), 1, 20)


def test_same_day_order_and_ignored_rows():
    m = ra.moves([row("Waive", "2026-02-05", 9002, no=5), row("Signing", "2026-02-05", 9001, no=9),
                  row("Trade", "2026-02-05", 9002, no=2026030), row("Trade", "2026-02-05", 9002, player=999),
                  row("Other", "2026-02-06")], PIDS, TEAMS)
    assert [x.team_id for x in m[1]] == [20, None, 10] and list(m) == [1]


T0 = datetime(2026, 2, 5, 0, 30, tzinfo=UTC)               # ET 2/4 晚上


def builder(records, add, played=None, team=None):
    b = ra.RosterImpactBuilder({}, {}, None, lambda t: t, box={}, roster=ra.moves(records, PIDS, TEAMS), add=add)
    b.last_played = dict(played or {1: T0, 2: T0})
    b.player_team = dict(team or {1: 10, 2: 10})
    for p in b.last_played:
        b.player_hist[p].append(30.0)
    b._gid = 7
    return b


def pool(b, tip, tid, listed=(), started=True):
    return b.pool(SimpleNamespace(cur_lines=[1] if started else []), tip, tid, set(listed))


def test_traded_player_leaves_old_team_the_next_day():
    tx = [row("Trade", "2026-02-05", 9002)]
    b = builder(tx, add=False)
    same_day, next_day = T0 + timedelta(days=1), T0 + timedelta(days=2)
    assert pool(b, same_day, 10) == {1, 2}                  # 交易當天晚上還不使用
    assert pool(b, next_day, 10) == {2} and pool(b, next_day, 20) == set()
    assert b.changed[7]["drop"] == 30 and b.changed[7]["add"] == 0
    assert pool(builder(tx, add=True), next_day, 20) == {1}


def test_waived_and_resigned():
    b = builder([row("Waive", "2026-02-05")], add=True)
    assert pool(b, T0 + timedelta(days=2), 10) == {2}
    b = builder([row("Waive", "2026-02-05"), row("Signing", "2026-02-06")], add=True)
    assert pool(b, T0 + timedelta(days=4), 10) == {1, 2}


def test_playing_after_the_move_overrides_it():
    b = builder([row("Trade", "2026-02-05", 9002)], add=True, played={1: T0 + timedelta(days=3), 2: T0})
    assert pool(b, T0 + timedelta(days=5), 10) == {1, 2} and pool(b, T0 + timedelta(days=5), 20) == set()


def test_long_absent_newcomer_needs_injury_report_or_opening_game():
    b = builder([row("Trade", "2026-02-05", 9002)], add=True)
    far = T0 + timedelta(days=100)
    assert pool(b, far, 20) == set() and pool(b, far, 20, listed=[1]) == {1} and pool(b, far, 20, started=False) == {1}
    assert pool(b, T0 + timedelta(days=300), 20, started=False) == set()


def test_no_moves_matches_original_builder():
    b, o = builder([], add=True), pi.ImpactBuilder({}, {}, None, lambda t: t, box={})
    o.last_played, o.player_team = b.last_played, b.player_team
    t = SimpleNamespace(cur_lines=defaultdict(list))
    for d in (1, 59, 61, 200):
        assert b.pool(t, T0 + timedelta(days=d), 10, set()) == o.pool(t, T0 + timedelta(days=d), 10, set())


@pytest.mark.parametrize("kind", ["AwardOnWaivers", "ContractConverted", "Signing"])
def test_joining_kinds(kind):
    assert ra.moves([row(kind, "2026-01-01", 9002)], PIDS, TEAMS)[1][0].team_id == 20
