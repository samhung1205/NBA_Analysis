"""球員實力用於總分：上場單位、延長賽換算、特徵加總、迴歸方向（不連 DB）。"""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

from core.jobs import player_impact_evaluate as pe
from core.jobs import player_total_evaluate as pt
from core.models import player_impact as pi

T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)


def game(gid=1, h=110, a=100, at=T0):
    return SimpleNamespace(game_id=gid, season="2025-26", game_time_utc=at, home_team_id=10, away_team_id=20, home_pts=h, away_pts=a)


def players(minutes=48.0, home=range(1, 6), away=range(11, 16)):
    return [(10, p, minutes, True, 0) for p in home] + [(20, p, minutes, True, 0) for p in away]


@pytest.mark.parametrize("minutes,expected", [(48.0, 210.0), (47.6, 210.0), (53.0, 210 * 48 / 53), (58.0, 210 * 48 / 58)])
def test_units_positive_and_overtime_scaled(minutes, expected):
    u, y = pt.total_row(SimpleNamespace(players={1: players(minutes)}), game())
    assert set(u.values()) == {1.0} and sum(u.values()) == pytest.approx(10) and y == pytest.approx(expected)


def test_missing_team_is_skipped():
    assert pt.total_row(SimpleNamespace(players={1: players()[:5]}), game()) is None


def test_sum_and_lost_use_latest_snapshot_before_tip():
    lu = {1: {10: {"now": {1: 5.0}, "full": {1: 4.0, 2: 1.0}}, 20: {"now": {3: 5.0}, "full": {3: 5.0}}}}
    df = pd.DataFrame([{"game_id": 1, "home_team_id": 10, "away_team_id": 20, "game_time_utc": T0}])
    imp = [{"box": {1: 1.0, 2: 6.0, 3: 2.0}}, {"box": {1: 99.0, 2: 99.0, 3: 99.0}}]
    r = pt.add_total(df, lu, [T0 - timedelta(days=1), T0 + timedelta(days=1)], imp, ["box"]).iloc[0]
    assert r["pt_box_now_sum"] == pytest.approx(15) and r["pt_box_lost_sum"] == pytest.approx(-5)


def test_timeline_finds_high_total_player_without_future_games():
    rng, games, pl = np.random.default_rng(0), [], {}
    for i in range(300):
        star = i % 2 == 0
        games.append(game(i, 110 + 8 * star + int(rng.integers(-3, 4)), 100, T0 + timedelta(days=i)))
        pl[i] = players(home=(range(1, 6) if star else range(2, 7)))
    rates = {pi.REPLACEMENT: np.zeros(len(pi.STATS)), **{p: np.zeros(len(pi.STATS)) for p in [*range(1, 7), *range(11, 16)]}}
    snaps = [(T0, rates, [6]), (T0 + timedelta(days=299), rates, [6])]
    out = pe.impact_timeline(SimpleNamespace(games=games, players=pl), snaps, {"2025-26": np.zeros(len(pi.STATS))},
                             ["apm_l30_h400"], row=pt.total_row)
    first, last = (x["apm_l30_h400"] for x in out)
    assert set(first.values()) == {0.0} and last[1] - last[6] > 4


def test_box_coefficients_ignore_season_level_and_use_earlier_seasons():
    rng, n = np.random.default_rng(1), 400
    x = rng.normal(100, 5, (3, n))
    df = pd.concat([pd.DataFrame({**{f"{s}_pi_now_{k}": rng.normal(0, 1, n) for s in ("home", "away") for k in pi.STATS},
                                  "season": s}).assign(home_pi_now_pts=x[i], y_total=lambda d: k * (d.home_pi_now_pts + d.away_pi_now_pts) + lvl)
                    for i, (s, k, lvl) in enumerate((("2021-22", 1, 0), ("2022-23", 1, 500), ("2023-24", -5, 0)))], ignore_index=True)
    c = pt.box_coefficients(df)
    assert c["2023-24"][0] == pytest.approx(1, abs=0.15)


def test_box_level_is_removed():
    a, b = pt.centred([{"box": {1: 10.0, 2: 14.0}, "apm": {1: 3.0}}, {"box": {1: 110.0, 2: 114.0}, "apm": {1: 3.0}}])
    assert a == b == {"box": {1: -2.0, 2: 2.0}, "apm": {1: 3.0}}
