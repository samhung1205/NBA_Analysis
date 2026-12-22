"""動機特徵：開季定位、排名機率、只用當時已知的結果（不連 DB）。"""
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

from core.models import motivation as m
from core.models.pregame_features import GameRecord

UTC = timezone.utc
D0 = datetime(2025, 1, 10, 0, 30, tzinfo=UTC)            # ET 1/9 19:30


def conf(records):
    """15 隊；沒指定的隊伍補成 41 勝上下的中段班。"""
    base = {i: (30 + i, 40 - i) for i in range(15)}
    return m.race(base | records)


def test_win_lines_are_complete():
    for s, lines in m.WIN_LINES.items():
        assert len(lines) == 30 and 1200 <= sum(lines.values()) <= 1275, s
    # 抽查發布的數字
    assert (m.WIN_LINES["2021-22"]["OKC"], m.WIN_LINES["2022-23"]["UTA"], m.WIN_LINES["2023-24"]["BOS"]) == (23.5, 25.5, 55.5)
    assert (m.WIN_LINES["2024-25"]["BKN"], m.WIN_LINES["2025-26"]["WAS"], m.WIN_LINES["2025-26"]["SAS"]) == (19.5, 21.5, 44.5)


def test_intent():
    a = m.intent(20.5, 0)
    assert a["wt"] == a["wt_fade"] == pytest.approx(-2.05) and a["low"] == pytest.approx(0.95) and a["top"] == 0
    b = m.intent(60.5, 60)
    assert b["wt_fade"] == pytest.approx(b["wt"] / 4) and b["top"] == pytest.approx(1.05) and b["low"] == 0


def test_race_extremes():
    r = conf({0: (10, 70), 14: (70, 10)})
    assert r[0]["p10"] < 1e-6 and r[0]["out"] == pytest.approx(39 / 41, abs=1e-4) and r[0]["stake"] < 1e-6
    assert r[14]["p6"] == pytest.approx(1) and r[14]["rank_sd"] < 1e-3 and r[14]["lock"] == pytest.approx(39 / 41, abs=1e-3)
    assert r[14]["out"] < 1e-9 and r[14]["stake"] < 1e-6
    # 每個名次恰有一隊：前 6、前 10 機率總和接近 6 與 10
    assert sum(x["p6"] for x in r.values()) == pytest.approx(6, abs=0.4)
    assert sum(x["p10"] for x in r.values()) == pytest.approx(10, abs=0.4)


def test_first_half_has_no_slack_and_bubble_game_matters_more_late():
    early = m.race({i: (20, 20) for i in range(15)})
    late = m.race({i: (40, 40) for i in range(15)})
    assert early[0]["out"] == early[0]["lock"] == 0 and early[0]["p10"] == pytest.approx(late[0]["p10"], abs=0.05)
    assert late[0]["stake"] > 3 * early[0]["stake"] > 0
    done = m.race({i: (30 + i, 52 - i) for i in range(15)})
    assert done[4]["p10"] == 0 and done[5]["p10"] == 1 and done[5]["stake"] == 0 and done[14]["lock"] == 1


CONF = {i: "East" if i < 15 else "West" for i in range(30)}
ABBR = list(m.WIN_LINES["2024-25"])


def game(i, day, home, away, margin=5, season="2024-25"):
    return GameRecord(game_id=i, season=season, game_time_utc=D0 + timedelta(days=day), home_team_id=home, away_team_id=away,
                      home_abbr=ABBR[home], away_abbr=ABBR[away], home_pts=100 + margin, away_pts=100, home_h1=50, away_h1=50)


def rows(games, info=None):
    return {r["game_id"]: r for r in m.build(games, {g.game_id: ("regular", True) for g in games} | (info or {}), CONF)}


def season(n=60):
    """第 0 隊一直輸給第 1 隊。"""
    return [game(i, i, 1, 0) for i in range(n)]


def test_team_with_no_hope_has_positive_out():
    r = rows(season())
    assert r[59]["mo_out_diff"] < -0.2 and r[30]["mo_out_diff"] == 0           # 主隊減客隊；客隊無望
    assert r[59]["mo_march"] and not r[30]["mo_march"]                         # 3/9 與 2/8（ET）
    assert r[0]["mo_wt_diff"] == pytest.approx((58.5 - 35.5) / 10)


def test_playoffs_and_cup_final():
    gs = season()
    r = rows(gs, {59: ("playoffs", False)})
    assert r[59]["mo_out_diff"] == r[59]["mo_stake_diff"] == 0 and not r[59]["mo_march"] and r[59]["mo_wt_diff"] != 0
    # 不計入戰績的比賽改變勝負，不影響後面
    flip = [replace(g, home_pts=80) if g.game_id == 50 else g for g in gs]
    assert rows(flip, {50: ("regular", False)})[59] == rows(gs, {50: ("regular", False)})[59]
    assert rows(flip)[59] != rows(gs)[59]


def test_results_on_the_same_day_or_later_are_not_used():
    gs = season()
    base = rows(gs)[55]
    assert rows([replace(g, home_pts=80) if g.game_id >= 55 else g for g in gs])[55] == base
    assert rows([replace(g, home_pts=80) if g.game_id == 54 else g for g in gs])[55] != base
    late = [replace(g, game_time_utc=g.game_time_utc + timedelta(hours=3)) if g.game_id == 54 else g for g in gs]   # 前晚 22:30
    flip = [replace(g, home_pts=80) if g.game_id == 54 else g for g in late]
    assert rows(late)[55] == rows(flip)[55]


def test_new_season_starts_from_zero():
    gs = [*season(), game(99, 290, 1, 0, season="2025-26")]
    r = rows(gs)[99]
    assert r["mo_out_diff"] == 0 and r["mo_wt_fade_diff"] == pytest.approx(r["mo_wt_diff"])
