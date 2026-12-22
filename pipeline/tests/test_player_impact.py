"""player-impact-v1（離線研究）：無未來資料、上場時間調整、收縮迴歸。"""
import copy
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

import test_temporal_features as t
from core.models import player_impact as pi
from core.models import temporal_features as tf

T0 = datetime(2023, 10, 25, tzinfo=timezone.utc)


def build(games, derived, players, box=None):
    b = pi.ImpactBuilder(derived, players, None, tf.make_cutoff("T-60"), box=box or {})
    rows = {}
    for g in sorted(games, key=lambda g: g.game_time_utc):
        rows[g.game_id] = b.features(g)
        b.absorb(g)
    return b, rows


def cols(row):
    return {k: v for k, v in row.items() if "_pi_" in k}


def test_changing_a_game_never_changes_its_own_or_earlier_features():
    games, derived, players = t.two_seasons()
    b, base = build(games, derived, players)
    gid = games[20].game_id
    alt = copy.deepcopy(players)
    alt[gid] = [(a, p, m / 2 + 3, s, -9.0) for a, p, m, s, _ in alt[gid]]
    b2, changed = build(games, derived, alt)
    order = [g.game_id for g in sorted(games, key=lambda g: g.game_time_utc)]
    for x in order[: order.index(gid) + 1]:
        assert cols(base[x]) == cols(changed[x]) and b.lineups[x] == b2.lineups[x]
    assert any(cols(base[x]) != cols(changed[x]) for x in order[order.index(gid) + 1:])


def test_lineups_always_sum_to_five_players():
    games, derived, players = t.two_seasons()
    b, _ = build(games, derived, players)
    for by_team in b.lineups.values():
        for lu in by_team.values():
            for units in lu.values():
                assert sum(units.values()) == pytest.approx(5.0) and min(units.values()) >= 0


def test_normalize_caps_scale_and_fills_with_replacement():
    out = pi.normalize({1: 30.0, 2: 30.0})
    assert out[1] == pytest.approx(30 / 48 * 1.25) and out[pi.REPLACEMENT] == pytest.approx(5 - 2 * out[1])
    assert pi.normalize({}) == {pi.REPLACEMENT: 5.0}
    assert pi.REPLACEMENT not in pi.normalize({i: 30.0 for i in range(10)})


def test_rate_shrinks_to_low_minute_average_and_decays():
    b = pi.ImpactBuilder({}, {}, None, tf.make_cutoff("T-60"), box={})
    b.low = np.array([48.0] + [8.0] * len(pi.STATS))
    b.tot[1], b.tot_at[1] = np.array([300.0] + [300 / 48 * 20.0] * len(pi.STATS)), T0
    assert b.rate(1, T0) == pytest.approx(np.full(len(pi.STATS), 14.0))          # 一半自己、一半收縮目標
    assert (b.rate(1, T0 + timedelta(days=180)) < 14.0).all()
    assert b.rate(99, T0) == pytest.approx(np.full(len(pi.STATS), 8.0))


def test_apm_recovers_known_impacts_and_prior_is_used_without_data():
    rng = np.random.default_rng(3)
    pids = list(range(20))
    truth = rng.normal(0, 3, 20)
    apm = pi.RollingApm(pids, 1e6)
    rows = []
    for _ in range(3000):
        p = rng.permutation(20)[:10]
        u = {int(x): (1.0 if i < 5 else -1.0) for i, x in enumerate(p)}
        rows.append((u, 2.5 + sum(truth[k] * v for k, v in u.items()) + rng.normal(0, 5)))
    apm.add_day(T0, rows)
    est = apm.solve(1.0)
    assert np.corrcoef(est, truth)[0, 1] > 0.99
    prior = np.full(20, 1.5)
    assert pi.RollingApm(pids, 100).solve(30, prior) == pytest.approx(prior)
    assert np.abs(apm.solve(1e9, prior) - prior).max() < 0.01
