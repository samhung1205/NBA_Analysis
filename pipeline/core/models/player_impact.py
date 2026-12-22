"""
player-impact-v1：球員實力 × 預計上場時間（離線研究；docs/player-impact-2026-12-22.md）
------------------------------------------------------------
純函式庫，不連 DB、不進 production。時間順序沿用 temporal_features._Builder：同開賽時間的比賽先一起算特徵，
再併入結果，所以每個數值只含開賽前已結束的比賽；傷病沿用同一個 as-of 報告與 walk-forward 校準。

    lineup   {pid: 今天預計分鐘 / 48}、{pid: 沒有缺陣時的預計分鐘 / 48}（各自調整到全隊 5 × 48 分鐘）
    box 影響 每 48 分鐘個人數據（半衰期、收縮）× 係數；係數只由更早賽季估計
    apm      分差 ~ 上場時間差 的收縮迴歸，每週更新；可往 0 或往 box 影響收縮
"""
from __future__ import annotations

import math
from collections import defaultdict, deque
from datetime import datetime, timedelta
from typing import Any

import numpy as np

from ..injury_history import NOT_LISTED
from ..timeutil import ensure_utc
from . import temporal_features as tf

VERSION = "player-impact-v1"
STATS = ("pts", "fga", "fta", "fg3m", "ast", "reb", "stl", "blk", "tov", "pm")
RATE_HALF_LIFE_DAYS = 180.0
RATE_SHRINK_MIN = 300.0
LOW_ROLE_MIN = 15.0              # 收縮目標：單場上場 < 15 分鐘者的聯盟平均
TEAM_UNITS = 5.0                 # 全隊 240 分鐘 = 5 × 48
MAX_SCALE_UP = 1.25
ROSTER_LOOKBACK = timedelta(days=60)
REPLACEMENT = -1                 # 補足分鐘用的虛擬球員
APM_REFIT_DAYS = 7


class ImpactBuilder(tf._Builder):
    def __init__(self, *args, box: dict[tuple[int, int], tuple], **kw):
        super().__init__(*args, **kw)
        self.box = box                                                   # (game_id, pid) → STATS 前 9 項
        self.tot: dict[int, np.ndarray] = {}                             # pid → [分鐘, *STATS]（衰減後）
        self.tot_at: dict[int, datetime] = {}
        self.low = np.zeros(len(STATS) + 1)                              # 低上場時間球員的聯盟累計
        self.app: dict[int, dict[int, deque]] = defaultdict(lambda: defaultdict(lambda: deque(maxlen=10)))
        self.last_played: dict[int, datetime] = {}
        self.lineups: dict[int, dict[int, dict[str, dict[int, float]]]] = defaultdict(dict)
        self.listed: dict[int, dict[int, set[int]]] = defaultdict(dict)   # 賽前已列 Out / Doubtful 的球員
        self._gid: int | None = None

    # ---- 個人數據 ---- #
    def low_rate(self) -> np.ndarray:
        return self.low[1:] / self.low[0] * 48.0 if self.low[0] > 0 else np.zeros(len(STATS))

    def rate(self, pid: int, at: datetime) -> np.ndarray:
        """每 48 分鐘數據，往低上場時間球員平均收縮。"""
        base = self.low_rate()
        t = self.tot.get(pid)
        if t is None:
            return base
        w = 0.5 ** (max((at - self.tot_at[pid]).total_seconds(), 0) / 86400 / RATE_HALF_LIFE_DAYS)
        return (t[1:] * w * 48.0 + base * RATE_SHRINK_MIN) / (t[0] * w + RATE_SHRINK_MIN)

    def rates(self, at: datetime) -> dict[int, np.ndarray]:
        return {REPLACEMENT: self.low_rate(), **{pid: self.rate(pid, at) for pid in self.tot}}

    # ---- 預計上場 ---- #
    def features(self, g, **kw) -> dict[str, Any]:
        self._gid = g.game_id
        row = super().features(g, **kw)
        for side, tid in (("home", g.home_team_id), ("away", g.away_team_id)):
            lu = self.lineups[g.game_id][tid]
            for kind in ("now", "full"):
                s = np.zeros(len(STATS))
                for pid, u in lu[kind].items():
                    s += u * (self.low_rate() if pid == REPLACEMENT else self.rate(pid, row["game_time_utc"]))
                row.update({f"{side}_pi_{kind}_{k}": v for k, v in zip(STATS, s)})
        return row

    def pool(self, t, tip, tid, listed) -> set[int]:
        """可能替 tid 出賽的球員：最近一次出賽是本隊，且 60 天內打過或列在傷病報告。"""
        pool = {pid for pid, at in self.last_played.items()
                if self.player_team.get(pid) == tid and (tip - at <= ROSTER_LOOKBACK or pid in listed)}
        if not t.cur_lines:                      # 季初第一場：休賽季超過 60 天，改用最近一次出賽仍屬本隊的球員
            newest = max((self.last_played[p] for p, x in self.player_team.items() if x == tid), default=None)
            if newest is not None:
                pool |= {p for p, x in self.player_team.items() if x == tid
                         and newest - self.last_played[p] <= ROSTER_LOOKBACK}
        return pool

    def _injury(self, state, t, tip, cutoff, tid):
        out = super()._injury(state, t, tip, cutoff, tid)
        listed = {p.player_id: p.status for p in state.players if p.player_id is not None} if state.known else {}
        lead_h = (tip - state.report_time_utc).total_seconds() / 3600.0 if state.known else 1.0
        self.listed[self._gid][tid] = ruled_out(state)
        now, full = {}, {}
        pool = self.pool(t, tip, tid, listed)
        for pid in pool:
            hist = self.player_hist.get(pid)
            if not hist:
                continue
            seen = [played for played, out_ in self.app[tid].get(pid, ()) if not out_]
            play = (sum(seen) + 1.0) / (len(seen) + 1.0)
            base = float(np.mean(hist)) * play
            full[pid] = base
            now[pid] = base * (1.0 - self.calib.p_absent(listed.get(pid, NOT_LISTED), lead_h))
        self.lineups[self._gid][tid] = {"now": normalize(now), "full": normalize(full)}
        return out

    def absorb(self, g) -> None:
        super().absorb(g)
        tip = ensure_utc(g.game_time_utc)
        out_by_team = self.listed.get(g.game_id, {})
        played: dict[int, set[int]] = defaultdict(set)
        for rec in self.players.get(g.game_id, []):
            tid, pid, m = rec[0], rec[1], float(rec[2] or 0.0)
            if m <= 0:
                continue
            played[tid].add(pid)
            self.last_played[pid] = tip
            line = np.array([m, *self.box.get((g.game_id, pid), (0,) * (len(STATS) - 1)), float(rec[4] or 0.0)])
            if pid in self.tot:
                w = 0.5 ** ((tip - self.tot_at[pid]).total_seconds() / 86400 / RATE_HALF_LIFE_DAYS)
                self.tot[pid] = self.tot[pid] * w + line
            else:
                self.tot[pid] = line
            self.tot_at[pid] = tip
            if m < LOW_ROLE_MIN:
                self.low += line
        for tid in (g.home_team_id, g.away_team_id):
            if not played[tid]:
                continue
            for pid in set(self.app[tid]) | played[tid]:
                if self.player_team.get(pid) == tid:
                    self.app[tid][pid].append((pid in played[tid], pid in out_by_team.get(tid, ())))


def ruled_out(state) -> set[int]:
    return {p.player_id for p in state.players if p.player_id is not None and p.status in ("Out", "Doubtful")} \
        if state.known else set()


def normalize(minutes: dict[int, float]) -> dict[int, float]:
    """預計分鐘 → 48 分鐘單位，總和 = 5；放大不超過 1.25 倍，其餘由替補水準補足。"""
    total = sum(minutes.values()) / 48.0
    if total <= 0:
        return {REPLACEMENT: TEAM_UNITS}
    scale = min(TEAM_UNITS / total, MAX_SCALE_UP)
    out = {pid: m / 48.0 * scale for pid, m in minutes.items() if m > 0}
    short = TEAM_UNITS - sum(out.values())
    if short > 1e-9:
        out[REPLACEMENT] = short
    return out


def lineup_value(units: dict[int, float], value: dict[int, float]) -> float:
    return math.fsum(u * value.get(pid, value.get(REPLACEMENT, 0.0)) for pid, u in units.items())


class RollingApm:
    """分差 − 主場優勢 = Σ 上場單位差 × 球員影響。以衰減後的正規方程逐場累加。"""

    def __init__(self, pids: list[int], half_life_days: float):
        self.ix = {p: i for i, p in enumerate(pids)}
        self.A = np.zeros((len(pids), len(pids)))
        self.b = np.zeros(len(pids))
        self.c = np.zeros(len(pids))                 # Σ w·x：扣除主場優勢用
        self.wy = self.w = 0.0
        self.hl, self.at = half_life_days, None

    def add_day(self, at: datetime, rows: list[tuple[dict[int, float], float]]) -> None:
        if self.at is not None:
            d = 0.5 ** ((at - self.at).total_seconds() / 86400 / self.hl)
            self.A *= d
            self.b *= d
            self.c *= d
            self.wy *= d
            self.w *= d
        self.at = at
        for units, margin in rows:
            idx = np.array([self.ix[p] for p in units])
            x = np.array(list(units.values()))
            self.A[np.ix_(idx, idx)] += np.outer(x, x)
            self.b[idx] += x * margin
            self.c[idx] += x
            self.wy += margin
            self.w += 1.0

    def solve(self, lam: float, prior: np.ndarray | None = None) -> np.ndarray:
        if self.w <= 0:
            return np.zeros(len(self.b)) if prior is None else prior
        m = np.zeros(len(self.b)) if prior is None else prior
        rhs = self.b - self.c * (self.wy / self.w) - self.A @ m
        return m + np.linalg.solve(self.A + lam * np.eye(len(self.b)), rhs)
