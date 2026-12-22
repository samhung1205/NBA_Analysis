"""旅行與各隊主場特徵：地點、出發地規則、不使用當天以後的結果（不連 DB）。"""
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

from core.models import venue as v
from core.models.pregame_features import GameRecord

UTC = timezone.utc
IDS = {"BOS": 1, "LAL": 2, "DEN": 3, "SAS": 4, "NYK": 5}
D0 = datetime(2025, 1, 10, 0, 30, tzinfo=UTC)            # ET 1/9 19:30


def game(i, day, home, away, margin=5, season="2024-25"):
    return GameRecord(game_id=i, season=season, game_time_utc=D0 + timedelta(days=day), home_team_id=IDS[home],
                      away_team_id=IDS[away], home_abbr=home, away_abbr=away, home_pts=100 + margin, away_pts=100,
                      home_h1=50, away_h1=50)


def rows(games, arenas=None):
    return {r["game_id"]: r for r in v.build(games, arenas or {}, {g.game_id: (1500.0, 1500.0) for g in games})}


def test_places():
    assert len(v.HOME) == 30
    assert v.distance_km(v.HOME["BOS"], v.HOME["LAL"]) == pytest.approx(4170, abs=30)
    assert v.distance_km(v.HOME["DEN"], v.HOME["UTA"]) == pytest.approx(600, abs=20)
    assert v.venue_of("SAS", "Moody Center") == (v.SATELLITE["Moody Center"], False)
    assert v.venue_of("MIL", "T-Mobile Arena")[1] and not v.venue_of("PHX", "Footprint Center")[1]
    # 亞利桑那沒有日光節約時間：與洛杉磯夏天 0 小時、冬天 1 小時
    assert v.tz_shift(v.HOME["PHX"], v.HOME["LAL"], datetime(2025, 4, 5, tzinfo=UTC)) == 0
    assert v.tz_shift(v.HOME["PHX"], v.HOME["LAL"], D0) == 1


def test_travel_starts_from_last_arena_unless_rested():
    r = rows([game(1, 0, "LAL", "BOS"), game(2, 1, "DEN", "BOS"), game(3, 6, "NYK", "BOS")])
    assert r[1]["vt_dist_diff"] == pytest.approx(-4.17, abs=0.03) and r[1]["vt_tz_diff"] == -3
    # 第二天從洛杉磯飛丹佛，不是從波士頓
    assert r[2]["vt_dist_diff"] == pytest.approx(-v.distance_km(v.HOME["LAL"], v.HOME["DEN"]) / 1000)
    assert r[2]["vt_road_diff"] == -2 and r[2]["vt_alt_diff"] == pytest.approx(-1.575)
    assert r[3]["vt_dist_diff"] == pytest.approx(-0.3, abs=0.02)          # 休息 4 天 → 從波士頓出發
    assert r[3]["vt_road_diff"] == -3


def test_dense_schedule_and_home_team_returning():
    r = rows([game(1, 0, "LAL", "BOS"), game(2, 1, "DEN", "BOS"), game(3, 3, "BOS", "NYK"), game(4, 4, "BOS", "NYK")])
    assert [r[i]["vt_dense_diff"] for i in (1, 2, 3, 4)] == [0, 0, 1, 1]
    assert r[3]["vt_dist_diff"] > 2 and r[3]["vt_road_diff"] == -1       # 主隊從丹佛回來；客隊第一場客場


PAIRS = [(h, a) for h in IDS for a in IDS if h != a]


def league(n):
    """五隊輪流對戰，波士頓主場特別強。"""
    return [game(i, i, *PAIRS[i * 7 % 20], margin=20 if PAIRS[i * 7 % 20][0] == "BOS" else 2) for i in range(n)]


def test_neutral_site_has_no_home_edge():
    gs = [*league(40), game(99, 45, "BOS", "LAL")]
    home, neutral = rows(gs)[99], rows(gs, {99: "Accor Arena"})[99]
    assert home["vt_neutral"] == 0 and home["vt_hca100"] > home["vt_hca300"] > 0
    assert neutral["vt_neutral"] == 1 and neutral["vt_hca100"] == neutral["vt_hca300"] == 0
    assert neutral["vt_road_diff"] > home["vt_road_diff"]              # 主隊也離開自己主場
    # 中立場地的結果不列入主場差異
    big = [replace(g, home_pts=300) if g.game_id == 20 else g for g in gs]
    assert rows(big, {20: "Uber Arena"})[99]["vt_hca100"] == rows(gs, {20: "Uber Arena"})[99]["vt_hca100"]


def test_home_edge_sign_and_shrinkage():
    e = v.HomeEdge()
    for i in range(50):
        for h, a in ((1, 2), (2, 1), (1, 3), (3, 1), (2, 3), (3, 2)):
            e.add(D0, h, a, 6.0 if h == 1 else 2.0)      # 只有第 1 隊主場特別強
    t = e.table(D0)
    assert t[1][0] > 0 > t[2][0] and t[2][0] == pytest.approx(t[3][0])
    assert sum(d for d, _ in t.values()) == pytest.approx(0) and t[1][1] == 100
    assert e.table(D0 + timedelta(days=730))[1][1] == pytest.approx(50)


def test_results_on_the_same_day_or_later_are_not_used():
    gs = league(40)
    day = gs[30].game_time_utc
    base = rows(gs)[30]

    def bump(games, cond):
        return [replace(g, home_pts=g.home_pts + 60) if cond(g) else g for g in games]

    assert rows(bump(gs, lambda g: g.game_time_utc >= day))[30] == base
    assert rows(bump(gs, lambda g: g.game_id == 29))[30]["vt_hca100"] != base["vt_hca100"]
    same_day = [replace(g, game_time_utc=day - timedelta(hours=4)) if g.game_id == 29 else g for g in gs]        # 同日下午場
    assert rows(bump(same_day, lambda g: g.game_id == 29))[30]["vt_hca100"] == rows(same_day)[30]["vt_hca100"]
    late = [replace(g, game_time_utc=g.game_time_utc + timedelta(hours=3)) if g.game_id == 29 else g for g in gs]  # 前晚 22:30
    assert rows(bump(late, lambda g: g.game_id == 29))[30]["vt_hca100"] == rows(late)[30]["vt_hca100"]
