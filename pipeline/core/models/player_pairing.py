"""
player-pairing-v1：球員搭配與熟悉度（離線研究；docs/player-pairing-2026-12-25.md）
------------------------------------------------------------
純函式庫，不連 DB、不進 production。只累計已併入的比賽；呼叫端負責同時開賽的比賽先算特徵、再併入結果。
"""
from __future__ import annotations

import math
from collections.abc import Iterable
from datetime import datetime
from itertools import combinations

from .player_impact import REPLACEMENT, TEAM_UNITS, lineup_value

VERSION = "player-pairing-v1"
HALF_LIFE_DAYS = 365.0
PAIR_K = (200.0, 800.0)          # 搭配值的收縮分鐘
SOLO_K = 800.0
FAMILIAR_MIN = 300.0
PAIR_UNITS = 10.0                # 五人有 10 對
HOME_PRIOR, HOME_PRIOR_GAMES = 2.5, 200.0
FEATURES = tuple(f"pair_k{int(k)}" for k in PAIR_K) + ("fam", "solo")

Row = tuple[list[int], float, float]          # 五名球員、同場分鐘、正負分


def reconciles(rows: list[Row], margin: float, periods_ot: int) -> bool:
    """分鐘合計（五人各算一次 → 全場分鐘）與正負分合計都對得上終場。"""
    return bool(rows) and all(len(set(p)) == 5 for p, _, _ in rows) \
        and abs(sum(m for _, m, _ in rows) - (48 + 5 * periods_ot)) * TEAM_UNITS <= 1.0 \
        and abs(sum(pm for _, _, pm in rows) - margin) <= 1.0


class Decayed:
    """key → (超出預期的分差總和, 分鐘)，依半衰期降低權重。"""

    def __init__(self):
        self.d: dict = {}

    def add(self, key, at: datetime, resid: float, minutes: float) -> None:
        r, m = self.get(key, at)
        self.d[key] = (r + resid, m + minutes, at)

    def get(self, key, at: datetime) -> tuple[float, float]:
        if key not in self.d:
            return 0.0, 0.0
        r, m, t = self.d[key]
        w = 0.5 ** (max((at - t).total_seconds(), 0.0) / 86400 / HALF_LIFE_DAYS)
        return r * w, m * w


class Pairing:
    def __init__(self):
        self.pairs, self.solos = Decayed(), Decayed()
        self.home_sum, self.home_n = HOME_PRIOR * HOME_PRIOR_GAMES, HOME_PRIOR_GAMES

    @property
    def home_edge(self) -> float:
        return self.home_sum / self.home_n

    def features(self, units: dict[int, float], at: datetime) -> dict[str, float]:
        """units：今天預計上場單位（全隊合計 5）。虛擬替補佔同場時間，但搭配值與熟悉度為 0。"""
        out = dict.fromkeys(FEATURES, 0.0)
        total = 0.0
        for i, j in combinations(sorted(units), 2):
            w = units[i] * units[j]
            total += w
            if REPLACEMENT in (i, j):
                continue
            r, m = self.pairs.get((i, j), at)
            for k in PAIR_K:
                out[f"pair_k{int(k)}"] += w * 48.0 * r / (m + k)
            out["fam"] += w * m / (m + FAMILIAR_MIN)
        for k in PAIR_K:
            out[f"pair_k{int(k)}"] *= PAIR_UNITS / total if total else 0.0
        out["fam"] /= total or 1.0
        for p, u in units.items():
            if p != REPLACEMENT:
                r, m = self.solos.get(p, at)
                out["solo"] += u * 48.0 * r / (m + SOLO_K)
        return out

    def absorb(self, at: datetime, rows: Iterable[Row], opponent: dict[int, float], value: dict[int, float],
               home: bool | None) -> None:
        """一隊一場的五人組合。opponent：對手當場實際上場單位；value：該場以前的球員影響力。"""
        base = -lineup_value(opponent, value) + (0.0 if home is None else self.home_edge * (1 if home else -1))
        rep = value.get(REPLACEMENT, 0.0)
        for five, minutes, pm in rows:
            resid = pm - (math.fsum(value.get(p, rep) for p in five) + base) * minutes / 48.0
            for pair in combinations(sorted(five), 2):
                self.pairs.add(pair, at, resid, minutes)
            for p in five:
                self.solos.add(p, at, resid, minutes)

    def absorb_home(self, margin: float) -> None:
        self.home_sum += margin
        self.home_n += 1.0
