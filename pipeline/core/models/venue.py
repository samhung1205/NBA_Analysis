"""
venue-travel-v1：旅行與各隊主場特徵（研究用；規則見 docs/venue-travel-2026-12-22.md）
------------------------------------------------------------
旅行只用賽程；各隊主場只用比賽日 ET 00:00 的 3 小時以前開賽的結果。
"""
from __future__ import annotations

import math
from collections import defaultdict
from datetime import datetime, timedelta
from typing import NamedTuple
from zoneinfo import ZoneInfo

import numpy as np

from ..timeutil import ET, ensure_utc, et_date

VERSION = "venue-travel-v1"
HOME_REST_DAYS = 3                 # 休息日達此數 → 視為已回自己城市
ROAD_CAP = 7
ALT_MIN_M = 1000
ELO_PER_POINT = 28.0
HCA_HALF_LIFE_DAYS = 730.0
RESULT_LAG = timedelta(hours=3)
HCA_K = (100, 300)
TRAVEL = ("dist", "tz", "road", "dense", "alt")


class Place(NamedTuple):
    lat: float
    lon: float
    tz: str
    alt_m: float


_E, _C, _M, _P = "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"
HOME: dict[str, Place] = {
    "ATL": Place(33.757, -84.396, _E, 315), "BOS": Place(42.366, -71.062, _E, 5), "BKN": Place(40.683, -73.975, _E, 15),
    "CHA": Place(35.225, -80.839, _E, 230), "CHI": Place(41.881, -87.674, _C, 180), "CLE": Place(41.497, -81.688, _E, 200),
    "DAL": Place(32.790, -96.810, _C, 130), "DEN": Place(39.749, -105.008, _M, 1580), "DET": Place(42.341, -83.055, _E, 185),
    "GSW": Place(37.768, -122.388, _P, 3), "HOU": Place(29.751, -95.362, _C, 15), "IND": Place(39.764, -86.156, _E, 220),
    "LAC": Place(34.043, -118.267, _P, 90), "LAL": Place(34.043, -118.267, _P, 90), "MEM": Place(35.138, -90.051, _C, 80),
    "MIA": Place(25.781, -80.188, _E, 2), "MIL": Place(43.045, -87.917, _C, 190), "MIN": Place(44.980, -93.276, _C, 255),
    "NOP": Place(29.949, -90.082, _C, 1), "NYK": Place(40.751, -73.994, _E, 10), "OKC": Place(35.463, -97.515, _C, 365),
    "ORL": Place(28.539, -81.384, _E, 30), "PHI": Place(39.901, -75.172, _E, 5), "PHX": Place(33.446, -112.071, "America/Phoenix", 330),
    "POR": Place(45.532, -122.667, _P, 15), "SAC": Place(38.580, -121.500, _P, 9), "SAS": Place(29.427, -98.438, _C, 200),
    "TOR": Place(43.643, -79.379, "America/Toronto", 80), "UTA": Place(40.768, -111.901, _M, 1300), "WAS": Place(38.898, -77.021, _E, 10),
}
_MEX = Place(19.497, -99.176, "America/Mexico_City", 2240)
NEUTRAL: dict[str, Place] = {
    "Accor Arena": Place(48.839, 2.379, "Europe/Paris", 35), "Arena CDMX": _MEX, "Mexico City Arena": _MEX,
    "The O2 Arena": Place(51.503, 0.003, "Europe/London", 5), "Uber Arena": Place(52.505, 13.443, "Europe/Berlin", 35),
    "T-Mobile Arena": Place(36.103, -115.178, _P, 620),
}
SATELLITE: dict[str, Place] = {"Moody Center": Place(30.282, -97.732, _C, 150)}       # 馬刺的奧斯汀主場


def venue_of(home_abbr: str, arena: str | None) -> tuple[Place, bool]:
    """(地點, 是否中立場地)；其餘球館名稱（含冠名更換）一律視為主隊球館。"""
    if arena in NEUTRAL:
        return NEUTRAL[arena], True
    return SATELLITE.get(arena) or HOME[home_abbr], False


def distance_km(a: Place, b: Place) -> float:
    p1, p2 = math.radians(a.lat), math.radians(b.lat)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b.lon - a.lon) / 2) ** 2
    return 2 * 6371.0 * math.asin(math.sqrt(h))


def tz_shift(a: Place, b: Place, at: datetime) -> float:
    off = [at.astimezone(ZoneInfo(p.tz)).utcoffset().total_seconds() / 3600 for p in (a, b)]
    return abs(off[1] - off[0])


def _team_travel(abbr: str, prev: list[tuple], place: Place, at_home: bool, tip: datetime) -> dict[str, float]:
    """prev：本季較早的 [(ET 日期, 地點, 是否在自己主場)]。"""
    day, base = et_date(tip), HOME[abbr]
    rested = not prev or (day - prev[-1][0]).days - 1 >= HOME_REST_DAYS
    start = base if rested else prev[-1][1]
    road = 0
    if not at_home:
        road = 1
        for _, _, h in reversed(prev):
            if h:
                break
            road += 1
    return {"dist": distance_km(start, place) / 1000, "tz": tz_shift(start, place, tip), "road": float(min(road, ROAD_CAP)),
            "dense": float(sum((day - d).days <= 3 for d, _, _ in prev) >= 2),
            "alt": max(0.0, place.alt_m - base.alt_m) / 1000 if place.alt_m >= ALT_MIN_M else 0.0}


class HomeEdge:
    """各隊主場差異：主、客場平均殘差之差的一半，減全聯盟平均，再依樣本數收縮。"""

    def __init__(self):
        self.rows: list[tuple[float, int, int, float]] = []       # (時間, 主隊, 客隊, 殘差)

    def add(self, tip: datetime, home: int, away: int, resid: float) -> None:
        self.rows.append((tip.timestamp(), home, away, resid))

    def table(self, at: datetime) -> dict[int, tuple[float, float]]:
        """{隊伍: (未收縮的差異, 樣本數)}"""
        if not self.rows:
            return {}
        t, h, a, r = (np.array(x) for x in zip(*self.rows))
        w = 0.5 ** ((at.timestamp() - t) / 86400 / HCA_HALF_LIFE_DAYS)
        raw = {}
        for team in np.unique(np.concatenate([h, a])):
            wh, wa = w * (h == team), w * (a == team)
            if wh.sum() > 0 and wa.sum() > 0:
                raw[int(team)] = ((wh @ r / wh.sum() + wa @ r / wa.sum()) / 2, float(min(wh.sum(), wa.sum())))
        mean = float(np.mean([d for d, _ in raw.values()])) if raw else 0.0
        return {k: (float(d - mean), n) for k, (d, n) in raw.items()}


def build(games, arenas: dict[int, str | None], elo_before: dict[int, tuple[float, float]]) -> list[dict]:
    """每場一列。games 可含未來比賽（無比分）：只有旅行會用到它們的賽程。"""
    games = sorted(games, key=lambda g: (g.game_time_utc, g.game_id))
    log: dict[tuple[int, str], list[tuple]] = defaultdict(list)
    edge, done, table, table_day, out = HomeEdge(), 0, {}, None, []
    results = [g for g in games if g.home_pts is not None]
    for g in games:
        tip = ensure_utc(g.game_time_utc)
        day = et_date(tip)
        if day != table_day:
            midnight = datetime(day.year, day.month, day.day, tzinfo=ET)
            while done < len(results) and ensure_utc(results[done].game_time_utc) + RESULT_LAG <= midnight:
                x = results[done]
                if not venue_of(x.home_abbr, arenas.get(x.game_id))[1]:
                    eh, ea = elo_before[x.game_id]
                    edge.add(ensure_utc(x.game_time_utc), x.home_team_id, x.away_team_id,
                             x.home_pts - x.away_pts - (eh - ea) / ELO_PER_POINT)
                done += 1
            table, table_day = edge.table(midnight), day
        place, neutral = venue_of(g.home_abbr, arenas.get(g.game_id))
        row = {"game_id": g.game_id, "vt_neutral": float(neutral)}
        side = {}
        for name, tid, abbr in (("home", g.home_team_id, g.home_abbr), ("away", g.away_team_id, g.away_abbr)):
            prev = log[(tid, g.season)]
            at_home = name == "home" and not neutral
            side[name] = _team_travel(abbr, prev, place, at_home, tip)
            prev.append((day, place, at_home))
        row |= {f"vt_{k}_diff": side["home"][k] - side["away"][k] for k in TRAVEL}
        for k in HCA_K:
            parts = [d * n / (n + k) for d, n in (table.get(t, (0.0, 0.0)) for t in (g.home_team_id, g.away_team_id))]
            row[f"vt_hca{k}"] = 0.0 if neutral else sum(parts)
        out.append(row)
    return out
