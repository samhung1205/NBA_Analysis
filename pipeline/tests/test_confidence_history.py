import pandas as pd

from core.jobs.confidence_history import summarize


def _rows(games):
    out = []
    for i, (prob, margin, home_win, actual) in enumerate(games):
        for target, pred, y in (("win", prob, home_win), ("margin", margin, actual), ("total", 220, 230)):
            out.append(dict(profile="final", game_id=i, season=f"s{i % 2}", target=target, pred=pred, y=y))
    return pd.DataFrame(out)


def test_groups_use_the_favored_side_and_site_boundaries():
    got = summarize(_rows([(.65, 5, 1, 9), (.35, -5, 1, 3), (.55, 2, 1, 1), (.549, 1, 0, -4), (.5, 0, 1, 2), (1.0, 20, 1, 24)]))
    assert got["bins"] == {"sure": {"n": 3, "hits": 2}, "lean": {"n": 1, "hits": 1}, "even": {"n": 2, "hits": 1}}
    assert got["seasons"] == 2 and got["marginMiss"] == 4 and got["totalMiss"] == 10
