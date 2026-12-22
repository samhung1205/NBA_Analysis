"""
motivation-v1：開季定位與下半季戰績形勢（研究用；規則見 docs/motivation-2026-12-22.md）
------------------------------------------------------------
A 只用開季前公布的預期勝場；B 只用比賽日 ET 00:00 的 3 小時以前開賽的例行賽結果。
"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta

import numpy as np
from scipy.stats import binom

from ..timeutil import ET, ensure_utc, et_date

VERSION = "motivation-v1"
SEASON_GAMES = 82
FADE_GAMES = 20
PRIOR_GAMES = 20                     # 未來勝率往 5 成收縮的場數
LOW_WINS, TOP_WINS = 30.0, 50.0
RESULT_LAG = timedelta(hours=3)
INTENT = ("wt", "wt_fade", "low", "top")
RACE = ("out", "lock", "stake")

# 開季前預期勝場；來源 hoopsrumors.com「NBA Over/Unders: Recap」，發布日見文件
_ORDER = ("ATL BOS BKN CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS").split()
_LINES = {
    "2021-22": (47.5, 46.5, 55.5, 38.5, 42.5, 26.5, 48.5, 48.5, 25.5, 48.5, 26.5, 42.5, 43.5, 52.5, 41.5,
                48.5, 54.5, 34.5, 39.5, 42.5, 23.5, 22.5, 51.5, 51.5, 44.5, 36.5, 29.5, 36.5, 52.5, 34.5),
    "2022-23": (46.5, 55.5, 51.5, 36.5, 44.5, 47.5, 48.5, 51.5, 28.5, 53.5, 24.5, 23.5, 52.5, 45.5, 49.5,
                50.5, 52.5, 49.5, 44.5, 40.5, 22.5, 26.5, 50.5, 53.5, 40.5, 34.5, 23.5, 46.5, 25.5, 35.5),
    "2023-24": (42.5, 55.5, 37.5, 31.5, 37.5, 50.5, 44.5, 53.5, 27.5, 48.5, 31.5, 38.5, 46.5, 47.5, 46.5,
                46.5, 54.5, 44.5, 44.5, 45.5, 44.5, 37.5, 48.5, 52.5, 28.5, 44.5, 28.5, 36.5, 35.5, 24.5),
    "2024-25": (35.5, 58.5, 19.5, 29.5, 28.5, 48.5, 49.5, 51.5, 24.5, 44.5, 43.5, 47.5, 39.5, 43.5, 47.5,
                44.5, 50.5, 52.5, 46.5, 53.5, 56.5, 47.5, 52.5, 50.5, 22.5, 47.5, 36.5, 30.5, 29.5, 20.5),
    "2025-26": (47.5, 42.5, 20.5, 27.5, 32.5, 56.5, 41.5, 53.5, 46.5, 46.5, 52.5, 37.5, 48.5, 48.5, 39.5,
                37.5, 42.5, 49.5, 30.5, 53.5, 62.5, 51.5, 42.5, 31.5, 34.5, 34.5, 44.5, 37.5, 18.5, 21.5),
    "2026-27": (44.5, 51.5, 24.5, 38.5, 29.5, 48.5, 34.5, 49.5, 49.5, 39.5, 48.5, 44.5, 30.5, 46.5, 29.5,
                46.5, 25.5, 48.5, 28.5, 52.5, 62.5, 44.5, 50.5, 40.5, 41.5, 20.5, 60.5, 46.5, 38.5, 34.5),      # 供 season-start-v1 使用
}
WIN_LINES = {s: dict(zip(_ORDER, v, strict=True)) for s, v in _LINES.items()}


def intent(line: float, played: int) -> dict[str, float]:
    wt = (line - SEASON_GAMES / 2) / 10
    return {"wt": wt, "wt_fade": wt * FADE_GAMES / (FADE_GAMES + played),
            "low": max(0.0, LOW_WINS - line) / 10, "top": max(0.0, line - TOP_WINS) / 10}


def race(records: dict[int, tuple[int, int]]) -> dict[int, dict[str, float]]:
    """一個分區 {隊伍: (勝, 敗)} → 各隊形勢。records 須含全分區球隊。"""
    teams = list(records)
    wins = np.array([records[t][0] for t in teams])
    left = np.array([max(0, SEASON_GAMES - sum(records[t])) for t in teams])
    p = (wins + PRIOR_GAMES / 2) / (SEASON_GAMES - left + PRIOR_GAMES)
    w = np.arange(SEASON_GAMES + 2)
    pmf = np.array([binom.pmf(w - a, n, q) for a, n, q in zip(wins, left, p)])            # 最終勝場
    beat = 1 - np.cumsum(pmf, axis=1) + pmf / 2                                            # 最終勝場高於 w（同分算一半）
    out = {}
    for i, t in enumerate(teams):
        above = np.zeros((len(teams), len(w)))                                             # 排在前面的隊數分布，逐隊加入
        above[0] = 1.0
        rivals = [j for j in range(len(teams)) if j != i]
        for j in rivals:
            b = beat[j]
            above[1:] = above[1:] * (1 - b) + above[:-1] * b
            above[0] *= 1 - b
        top6, top10 = above[:6].sum(axis=0), above[:10].sum(axis=0)
        mean, var = beat[rivals].sum(axis=0), (beat[rivals] * (1 - beat[rivals])).sum(axis=0)
        now = pmf[i]
        sd = float(np.sqrt(max(0.0, now @ var + now @ mean**2 - (now @ mean) ** 2)))
        late = min(1.0, max(0.0, (sum(records[t]) - SEASON_GAMES / 2) / (SEASON_GAMES / 2)))
        stake = 0.0
        if left[i]:
            rest = binom.pmf(w - wins[i], left[i] - 1, p[i])                               # 本場以外的比賽
            v = top6 + top10
            stake = float(rest[:-1] @ (v[1:] - v[:-1]))
        out[t] = {"p6": float(now @ top6), "p10": float(now @ top10), "rank_sd": sd, "late": late,
                  "out": (1 - float(now @ top10)) * late, "lock": float(now @ top6) * max(0.0, 1 - sd) * late,
                  "stake": stake}
    return out


def build(games, info: dict[int, tuple[str, bool]], conference: dict[int, str]) -> list[dict]:
    """每場一列。info：{game_id: (賽事階段, 是否計入戰績)}。"""
    games = sorted(games, key=lambda g: (g.game_time_utc, g.game_id))
    results = [g for g in games if g.home_pts is not None and info[g.game_id][1]]
    rec: dict[str, dict[int, list[int]]] = defaultdict(lambda: {t: [0, 0] for t in conference})
    done, state, state_key, out = 0, {}, None, []
    for g in games:
        day = et_date(ensure_utc(g.game_time_utc))
        if (g.season, day) != state_key:
            midnight = datetime(day.year, day.month, day.day, tzinfo=ET)
            while done < len(results) and ensure_utc(results[done].game_time_utc) + RESULT_LAG <= midnight:
                x = results[done]
                home_won = x.home_pts > x.away_pts
                rec[x.season][x.home_team_id][0 if home_won else 1] += 1
                rec[x.season][x.away_team_id][1 if home_won else 0] += 1
                done += 1
            state = {}
            for c in sorted(set(conference.values())):
                state |= race({t: tuple(v) for t, v in rec[g.season].items() if conference[t] == c})
            state_key = (g.season, day)
        side = []
        for tid, abbr in ((g.home_team_id, g.home_abbr), (g.away_team_id, g.away_abbr)):
            side.append(intent(WIN_LINES[g.season][abbr], sum(rec[g.season][tid])) | state[tid])
        regular = info[g.game_id][0] == "regular"
        row = {"game_id": g.game_id, "mo_march": regular and 3 <= day.month <= 6}
        row |= {f"mo_{k}_diff": side[0][k] - side[1][k] for k in INTENT}
        row |= {f"mo_{k}_diff": (side[0][k] - side[1][k]) if regular else 0.0 for k in RACE}
        out.append(row)
    return out
