"""季初與換隊特徵：淡出、新球員比例、陣容變動、只用當時已知的結果（不連 DB）。"""
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

from core.models import season_start as ss
from core.models.pregame_features import GameRecord
from core.models.player_impact import REPLACEMENT

UTC = timezone.utc
D0 = datetime(2025, 11, 1, 0, 30, tzinfo=UTC)
VALUE = {1: 4.0, 2: 0.0, 3: -2.0, 9: 1.0, REPLACEMENT: -3.0}


def game(i, day, season="2025-26"):
    return GameRecord(game_id=i, season=season, game_time_utc=D0 + timedelta(days=day), home_team_id=10, away_team_id=20,
                      home_abbr="OKC", away_abbr="UTA", home_pts=100, away_pts=90, home_h1=50, away_h1=50)


def build(games, home_units, full):
    """home_units(g) → 主隊實際陣容；full：主隊預計陣容。客隊固定只有 9 號。"""
    units = {g.game_id: {10: home_units(g), 20: {9: 5.0}} for g in games}
    lineups = {g.game_id: {10: {"full": full}, 20: {"full": {9: 5.0}}} for g in games}
    return {r["game_id"]: r for r in ss.build(games, lineups, units, lambda tip: VALUE)}


def test_fade_and_win_lines():
    r = build([game(i, i) for i in range(45)], lambda g: {1: 5.0}, {1: 5.0})
    assert r[0]["ss_fade20"] == r[0]["ss_fade40"] == 1 and r[10]["ss_fade20"] == 0.5 and r[20]["ss_fade20"] == 0
    assert r[0]["ss_wt20_diff"] == pytest.approx((62.5 - 18.5) / 10) and r[10]["ss_wt20_diff"] == pytest.approx(2.2)
    assert r[20]["ss_wt20_diff"] == 0 and r[20]["ss_wt40_diff"] == pytest.approx(2.2) and r[40]["ss_wt40_diff"] == 0


def test_new_share_ignores_replacement_and_counts_games():
    assert ss.new_share({1: 2.0, 2: 1.0, REPLACEMENT: 2.0}, {1: 20, 2: 19}) == pytest.approx(1 / 3)
    assert ss.new_share({REPLACEMENT: 5.0}, {}) == 0
    r = build([game(i, i) for i in range(25)], lambda g: {1: 5.0}, {1: 2.5, 2: 2.5})
    assert r[19]["ss_new_diff"] == pytest.approx(0) and r[19]["ss_max_new"] == 1           # 雙方都未滿 20 場
    assert r[20]["ss_new_diff"] == pytest.approx(0.5)                                      # 2 號從未替本隊出賽


def test_returning_to_a_former_team_starts_over():
    gs = [game(i, i) for i in range(30)]
    units = {g.game_id: {10: {1: 5.0} if g.game_id != 25 else {2: 5.0}, 20: {9: 5.0} if g.game_id != 25 else {1: 5.0}} for g in gs}
    lineups = {g.game_id: {10: {"full": {1: 5.0}}, 20: {"full": {9: 5.0}}} for g in gs}
    r = {x["game_id"]: x for x in ss.build(gs, lineups, units, lambda tip: VALUE)}
    assert r[25]["ss_new_diff"] == 0 and r[27]["ss_new_diff"] == 1


def test_shift_compares_with_recent_actual_lineups():
    gs = [game(i, i) for i in range(40)]
    r = build(gs, lambda g: {3: 5.0} if g.game_id < 5 else {2: 5.0}, {1: 5.0})
    assert r[0]["ss_shift_diff"] == 0                                                      # 沒有過去陣容
    assert r[5]["ss_shift_diff"] == pytest.approx(20 + 10)                                 # 20 − (−10)
    assert r[39]["ss_shift_diff"] == pytest.approx(20)                                     # 只看最近 30 場


def test_season_change_resets_games_but_keeps_players():
    gs = [*[game(i, i) for i in range(30)], game(99, 340, season="2026-27")]
    r = build(gs, lambda g: {1: 5.0}, {1: 5.0})[99]
    assert r["ss_min_gp"] == 0 and r["ss_fade20"] == 1 and r["ss_max_new"] == 0


def test_same_day_or_later_games_are_not_used():
    gs = [game(i, i) for i in range(12)]
    a = build(gs, lambda g: {2: 5.0}, {1: 5.0})[10]
    assert build(gs, lambda g: {3: 5.0} if g.game_id >= 10 else {2: 5.0}, {1: 5.0})[10] == a
    assert build(gs, lambda g: {3: 5.0} if g.game_id == 9 else {2: 5.0}, {1: 5.0})[10] != a
    late = [replace(g, game_time_utc=g.game_time_utc + timedelta(hours=3)) if g.game_id == 9 else g for g in gs]
    assert build(late, lambda g: {2: 5.0}, {1: 5.0})[10]["ss_min_gp"] == 9
