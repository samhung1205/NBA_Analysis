"""
season-start-v1：季初與換隊特徵（研究用；規則見 docs/season-start-2026-12-23.md）
------------------------------------------------------------
W 季初重新加權：Elo、陣容實力在季初另給一組權重；M 開季前預期勝場，固定場數後歸零；R 新球員比例與陣容變動。
戰績、出賽與陣容只用比賽日 ET 00:00 的 3 小時以前開賽的結果。
"""
from __future__ import annotations

from collections import defaultdict, deque
from datetime import datetime, timedelta

from ..timeutil import ET, ensure_utc, et_date
from .motivation import WIN_LINES
from .player_impact import REPLACEMENT, lineup_value

VERSION = "season-start-v1"
RESULT_LAG = timedelta(hours=3)
FADES = (20, 40)
NEW_GAMES = 20                       # 替本隊出賽未滿此數 → 新球員
PAST_GAMES = 30                      # 過去實際陣容的場數（可跨季）


def fade(played: int, k: int) -> float:
    return max(0.0, 1.0 - played / k)


def new_share(full: dict[int, float], stint: dict[int, int]) -> float:
    """預計陣容中，由新球員負責的上場比例。補足分鐘用的虛擬球員不算。"""
    known = {p: u for p, u in full.items() if p != REPLACEMENT}
    tot = sum(known.values())
    return sum(u for p, u in known.items() if stint.get(p, 0) < NEW_GAMES) / tot if tot > 0 else 0.0


def build(games, lineups, units, impact_at) -> list[dict]:
    """
    lineups[gid][tid]["full"]：沒有傷病時的預計陣容；units[gid][tid]：{pid: 實際上場單位}（總和 5）；
    impact_at(開賽時間) → 當時最近一次週更新的球員影響力。
    """
    games = sorted(games, key=lambda g: (g.game_time_utc, g.game_id))
    results = [g for g in games if g.home_pts is not None]
    played: dict[tuple[str, int], int] = defaultdict(int)
    stint: dict[int, dict[int, int]] = defaultdict(lambda: defaultdict(int))     # 隊伍 → {球員: 本次加入後的出賽數}
    team_of: dict[int, int] = {}
    past: dict[int, deque] = defaultdict(lambda: deque(maxlen=PAST_GAMES))
    done, out = 0, []
    for g in games:
        tip = ensure_utc(g.game_time_utc)
        day = et_date(tip)
        midnight = datetime(day.year, day.month, day.day, tzinfo=ET)
        while done < len(results) and ensure_utc(results[done].game_time_utc) + RESULT_LAG <= midnight:
            x = results[done]
            for tid in (x.home_team_id, x.away_team_id):
                played[(x.season, tid)] += 1
                u = units.get(x.game_id, {}).get(tid)
                if not u:
                    continue
                past[tid].append(u)
                for pid in u:
                    if team_of.get(pid) != tid:
                        stint[tid][pid] = 0
                        team_of[pid] = tid
                    stint[tid][pid] += 1
            done += 1
        value, side = impact_at(tip), []
        for tid, abbr in ((g.home_team_id, g.home_abbr), (g.away_team_id, g.away_abbr)):
            full, n = lineups[g.game_id][tid]["full"], played[(g.season, tid)]
            wt = (WIN_LINES[g.season][abbr] - 41) / 10
            before = [lineup_value(u, value) for u in past[tid]]
            side.append({"gp": n, "new": new_share(full, stint[tid]),
                         "shift": lineup_value(full, value) - sum(before) / len(before) if before else 0.0,
                         **{f"wt{k}": wt * fade(n, k) for k in FADES}})
        h, a = side
        low = min(h["gp"], a["gp"])
        row = {"game_id": g.game_id, "ss_min_gp": low, "ss_max_new": max(h["new"], a["new"]),
               **{f"ss_fade{k}": fade(low, k) for k in FADES}}
        out.append(row | {f"ss_{c}_diff": h[c] - a[c] for c in ("new", "shift", *(f"wt{k}" for k in FADES))})
    return out
