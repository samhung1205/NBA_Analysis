"""
roster-asof-v1：由 NBA 官方球員異動推得「當時」球員屬於哪一隊（研究用；規則見 docs/roster-asof-2026-12-23.md）
------------------------------------------------------------
異動日期只到「日」，一律從隔天 ET 00:00 起才視為已知；之後若有出賽，以出賽的球隊為準。
"""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from typing import NamedTuple

import numpy as np

from ..timeutil import ET, ensure_utc
from . import player_impact as pi

VERSION = "roster-asof-v1"
JOIN = {"Trade", "Signing", "AwardOnWaivers", "ContractConverted"}       # 交易紀錄的球隊是「取得」的一方
LEAVE = {"Waive"}
OFFSEASON_LOOKBACK = timedelta(days=240)                                 # 開季首戰：上季有出賽即可
ROTATION_MIN = 20.0                                                      # 主要輪替球員：近 10 次出賽平均


class Move(NamedTuple):
    known: datetime
    pid: int
    team_id: int | None                                                  # None：被釋出


def known_from(day: date) -> datetime:
    return ensure_utc(datetime.combine(day + timedelta(days=1), time(0, 0), tzinfo=ET))


def moves(records: list[dict], pids: dict[int, int], teams: dict[int, int]) -> dict[int, list[Move]]:
    """records：官方原始列。同一天先交易，再依編號處理簽約與釋出。"""
    def order(r):
        kind, _, no = r["GroupSort"].partition(" ")
        return r["TRANSACTION_DATE"], kind != "Trade", int(no)

    out: dict[int, list[Move]] = defaultdict(list)
    for r in sorted(records, key=order):
        kind, pid = r["Transaction_Type"], pids.get(int(r["PLAYER_ID"] or 0))
        if pid is None or kind not in JOIN | LEAVE:
            continue
        out[pid].append(Move(known_from(date.fromisoformat(r["TRANSACTION_DATE"][:10])), pid,
                             teams[int(r["TEAM_ID"])] if kind in JOIN else None))
    return dict(out)


class RosterImpactBuilder(pi.ImpactBuilder):
    """預計陣容改用當時名單。add=False 只移除已離隊的球員；add=True 另補入已加入、尚未替本隊出賽的球員。"""

    def __init__(self, *args, roster: dict[int, list[Move]], add: bool, **kw):
        super().__init__(*args, **kw)
        self.roster, self.add = roster, add
        self.known = {pid: [m.known for m in mv] for pid, mv in roster.items()}
        self.changed: dict[int, dict[str, float]] = {}                   # game_id → 本場被移除 / 補入者的最高平均上場時間

    def latest(self, pid: int, tip: datetime) -> Move | None:
        """最近一次出賽之後、開賽前已知的最新異動。"""
        i = bisect_right(self.known.get(pid, ()), tip)
        m = self.roster[pid][i - 1] if i else None
        return m if m and m.known > self.last_played[pid] else None

    def pool(self, t, tip, tid, listed) -> set[int]:
        base = super().pool(t, tip, tid, listed)
        moved = {pid: m for pid in self.last_played if (m := self.latest(pid, tip))}
        drop = {pid for pid in base if pid in moved and moved[pid].team_id != tid}
        new = set()
        if self.add:
            back = OFFSEASON_LOOKBACK if not t.cur_lines else pi.ROSTER_LOOKBACK
            new = {pid for pid, m in moved.items() if m.team_id == tid and self.player_team[pid] != tid
                   and (tip - self.last_played[pid] <= back or pid in listed)}
        rec = self.changed.setdefault(self._gid, {"drop": 0.0, "add": 0.0})
        for key, who in (("drop", drop), ("add", new - base)):
            rec[key] = max([rec[key], *(float(np.mean(self.player_hist[p])) for p in who if self.player_hist.get(p))])
        return (base - drop) | new
