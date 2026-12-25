from datetime import datetime, timedelta, timezone

import pytest

from core.models import player_pairing as pp
from core.models.player_impact import REPLACEMENT

T0 = datetime(2024, 1, 1, tzinfo=timezone.utc)
FIVE, OPP = [1, 2, 3, 4, 5], {p: 1.0 for p in (6, 7, 8, 9, 10)}
ZERO = {p: 0.0 for p in range(1, 13)} | {REPLACEMENT: 0.0}


def test_reconcile_needs_minutes_margin_and_five_distinct_players():
    rows = [(FIVE, 30.0, 8.0), ([1, 2, 3, 4, 6], 18.0, -3.0)]
    assert pp.reconciles(rows, 5, 0) and not pp.reconciles(rows, 9, 0) and not pp.reconciles(rows, 5, 1)
    assert not pp.reconciles([([1, 1, 2, 3, 4], 48.0, 5.0)], 5, 0) and not pp.reconciles([], 0, 0)


def test_residual_removes_player_strength_opponent_and_home_edge():
    p = pp.Pairing()
    value = ZERO | {1: 6.0, 6: 2.0}
    # 預期每 48 分鐘 = 6 − 2 + 2.5；24 分鐘剛好打出一半，沒有額外搭配
    p.absorb(T0, [(FIVE, 24.0, 3.25)], OPP, value, True)
    assert p.pairs.get((1, 2), T0) == pytest.approx((0.0, 24.0))
    p.absorb(T0, [(FIVE, 24.0, 0.75 + 4.0)], OPP, value, False)      # 客場預期 0.75，多 4 分
    assert p.pairs.get((1, 2), T0) == pytest.approx((4.0, 48.0))


def test_pair_value_is_shrunk_weighted_and_separate_from_familiarity():
    p = pp.Pairing()
    p.absorb(T0, [(FIVE, 200.0, 20.0)], OPP, ZERO, None)
    even = p.features({q: 1.0 for q in FIVE}, T0)
    assert even["pair_k200"] == pytest.approx(10 * 48 * 20 / 400) and even["pair_k800"] == pytest.approx(10 * 48 * 20 / 1000)
    assert even["fam"] == pytest.approx(200 / 500) and even["solo"] == pytest.approx(5 * 48 * 20 / 1000)
    strangers = p.features({1: 1.0, 11: 1.0, 12: 1.0, 13: 1.0, 14: 1.0}, T0)
    assert strangers["pair_k200"] == 0.0 and strangers["fam"] == 0.0 and strangers["solo"] > 0
    short = p.features({1: 1.0, 2: 1.0, REPLACEMENT: 3.0}, T0)
    assert 0 < short["fam"] < even["fam"]                             # 替補佔時間但沒有熟悉度


def test_old_games_fade():
    p = pp.Pairing()
    p.absorb(T0, [(FIVE, 100.0, 10.0)], OPP, ZERO, None)
    assert p.pairs.get((1, 2), T0 + timedelta(days=365)) == pytest.approx((5.0, 50.0))
