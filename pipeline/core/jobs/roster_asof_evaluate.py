"""
roster-asof-v1 離線回測（規則見 docs/roster-asof-2026-12-23.md；不寫 DB）
------------------------------------------------------------
    python -m core.jobs.roster_asof_evaluate fetch       # 下載官方異動紀錄；唯讀匯出球員與球隊編號
    python -m core.jobs.roster_asof_evaluate audit       # 以實際換隊核對紀錄，不看賽果
    python -m core.jobs.roster_asof_evaluate features    # 以當時名單重算陣容特徵，並列出受影響場數
    python -m core.jobs.roster_asof_evaluate select      # 2022-23、2023-24 選規則
    python -m core.jobs.roster_asof_evaluate evaluate    # 2024-25 起三季只跑一次
"""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict

import numpy as np
import pandas as pd

from ..models import roster_asof as ra
from ..models import temporal_model as tm
from ..timeutil import ensure_utc
from . import player_impact_evaluate as pe
from . import player_impact_review as review
from .c5c_evaluate import score

URL = "https://stats.nba.com/js/data/playermovement/NBA_Player_Movement.json"
RAW = pe.ART / "roster_movements.json"
FEATURES = pe.ART / "roster_asof_features.pkl"
CONFIG = "combo_l30_h400"
COLS = [f"pi_{CONFIG}_now_diff", f"pi_{CONFIG}_lost_diff"]
PI, HP = pe.feats(CONFIG), {"margin": 300.0, "win": 0.01}
SEASONS = ["2024-25", "2025-26", "2026-27"]
SELECTED = pe.ART / "roster_asof_selected.json"
RESULTS = pe.ART / "roster_asof_results.json"
PREDS = pe.ART / "roster_asof_eval_predictions.csv.gz"
RULES = {"D": False, "DA": True}                 # D：只移除離隊；DA：另補入新加入


def fetch() -> None:
    import requests

    from ..db import cursor
    r = requests.get(URL, timeout=60)
    r.raise_for_status()
    rows = [x for x in r.json()["NBA_Player_Movement"]["rows"] if x["TRANSACTION_DATE"] >= "2021-07-01"]
    with cursor() as cur:
        cur.execute("SET TRANSACTION READ ONLY")
        cur.execute("SELECT id, nba_player_id, name FROM players ORDER BY id")
        players = [[p["id"], p["nba_player_id"], p["name"]] for p in cur.fetchall()]
        cur.execute("SELECT id, nba_team_id FROM teams ORDER BY id")
        teams = [[t["nba_team_id"], t["id"]] for t in cur.fetchall()]
    RAW.write_text(json.dumps({"rows": rows, "players": players, "teams": teams}, ensure_ascii=False))
    print(len(rows), "筆", dict(Counter(x["Transaction_Type"] for x in rows)), rows[-1]["TRANSACTION_DATE"][:10], "至", rows[0]["TRANSACTION_DATE"][:10])


def load_moves() -> dict[int, list[ra.Move]]:
    raw = json.loads(RAW.read_text())
    return ra.moves(raw["rows"], {n: i for i, n, _ in raw["players"]}, dict(raw["teams"]))


def audit() -> None:
    """每次實際換隊（最後替 A 出賽 → 首次替 B 出賽）之前，紀錄是否已顯示離開 A、加入 B；以及顯示離隊卻仍替原隊出賽。"""
    hist, _, _ = review.load_all()
    mv, names = load_moves(), {i: n for i, _, n in json.loads(RAW.read_text())["players"]}
    played = defaultdict(list)
    for g in sorted(hist.games, key=lambda g: (g.game_time_utc, g.game_id)):
        for r in hist.players.get(g.game_id, []):
            if g.home_pts is not None and float(r[2] or 0) > 0:
                played[r[1]].append((ensure_utc(g.game_time_utc), r[0]))
    stat, bad, wrong = defaultdict(Counter), [], []
    for pid, v in played.items():
        for (a0, t0), (a1, t1) in zip(v, v[1:]):
            seen = [m for m in mv.get(pid, []) if a0 < m.known <= a1]
            if t0 == t1:
                if seen and seen[-1].team_id != t0:
                    wrong.append((names[pid], seen[-1].known.date().isoformat(), a1.date().isoformat()))
                continue
            s = stat["季中" if (a1 - a0).days < 100 else "休賽季"]
            s["換隊"] += 1
            s["已顯示離開"] += bool(seen) and seen[-1].team_id != t0
            s["已顯示加入新隊"] += bool(seen) and seen[-1].team_id == t1
            if not seen or seen[-1].team_id != t1:
                bad.append((names[pid], a0.date().isoformat(), a1.date().isoformat(), len(seen)))
    print({k: dict(v) for k, v in stat.items()})
    print("未顯示加入新隊：", len(bad), bad[:20])
    print("顯示離隊卻仍替原隊出賽：", len(wrong), wrong[:20])


def make_features() -> None:
    hist, box, _ = review.load_all()
    base, b0, snaps = pe.run_builder(hist, box, "T-60", snapshots=True)
    impacts, times = pe.impact_timeline(hist, snaps, pe.box_coefficients(base), configs=[CONFIG]), [s[0] for s in snaps]
    # 重算的原始特徵須與既有特徵檔一致
    old = pd.read_pickle(review.FRAMES)["train"]["T-60"].set_index("game_id")[COLS]
    again = pe.add_impact(base, b0.lineups, times, impacts, [CONFIG]).set_index("game_id")[COLS].loc[old.index]
    assert float((again - old).abs().max().max()) < 1e-9
    mv, out = load_moves(), {}
    for t in pe.TIMINGS:
        for rule, add in RULES.items():
            df, b, _ = pe.run_builder(hist, box, t, snapshots=False, builder=ra.RosterImpactBuilder, roster=mv, add=add)
            x = pe.add_impact(df, b.lineups, times, impacts, [CONFIG])[["game_id", "season", *COLS]]
            ch = pd.DataFrame.from_dict(b.changed, orient="index").reindex(x["game_id"]).to_numpy()
            out[(t, rule)] = x.assign(drop=ch[:, 0], add=ch[:, 1])
    pd.to_pickle(out, FEATURES)
    for k, x in out.items():
        big = x[["drop", "add"]].max(axis=1) >= ra.ROTATION_MIN
        print(k, "有變動", int((x[["drop", "add"]].max(axis=1) > 0).sum()), "主要輪替", x[big].groupby("season").size().to_dict())


def frames(timing: str) -> dict[str, pd.DataFrame]:
    """{PI, D, DA}：同一批比賽，只有兩個陣容特徵不同；affected_<規則> 標記受影響比賽。"""
    x, new = pd.read_pickle(review.FRAMES)["train"][timing], pd.read_pickle(FEATURES)
    by = {r: new[(timing, r)].set_index("game_id").loc[x["game_id"]] for r in RULES}
    x = x.assign(**{f"affected_{r}": (f[["drop", "add"]].max(axis=1) >= ra.ROTATION_MIN).values for r, f in by.items()})
    assert not (x["affected_D"] & ~x["affected_DA"]).any()
    return {"PI": x, **{r: x.assign(**{c: f[c].values for c in COLS}) for r, f in by.items()}}


def predictions(timing: str, seasons, models, targets=("margin", "win")) -> pd.DataFrame:
    data, rows = frames(timing), []
    for s in seasons:
        for name in models:
            tr, te = pe.prepare(data[name], s)
            for target in targets:
                rows.append(pd.DataFrame({
                    "timing": timing, "season": s, "target": target, "model": name, "game_id": te["game_id"].values,
                    "pred": pe.predict(tr, te, target, PI, HP[target]), "y": te[tm.TARGETS[target][0]].astype(float).values,
                    "et_day": tm.et_day(te["game_time_utc"]), "affected_D": te["affected_D"].values, "affected_DA": te["affected_DA"].values}))
    return pd.concat(rows, ignore_index=True)


def select() -> None:
    p = predictions("T-60", pe.VAL_SEASONS, ["PI", *RULES], ("margin",))
    p["loss"] = (p["pred"] - p["y"]).abs()
    mae = {m: {"all": float(g["loss"].mean()), "affected_DA": float(g.loc[g["affected_DA"], "loss"].mean()),
               "affected_D": float(g.loc[g["affected_D"], "loss"].mean())} for m, g in p.groupby("model")}
    best = min(RULES, key=lambda r: mae[r]["affected_DA"])
    ok = all(mae[best][k] < mae["PI"][k] for k in ("all", "affected_DA"))
    one = p[p["model"] == "PI"]
    out = {"version": ra.VERSION, "n": {"all": len(one), "affected_DA": int(one["affected_DA"].sum()), "affected_D": int(one["affected_D"].sum())},
           "validation": mae, "rule": best if ok else None}
    SELECTED.write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))


def evaluate() -> None:
    if RESULTS.exists():
        raise SystemExit("評測已跑過一次；依規則不重跑")
    rule = json.loads(SELECTED.read_text())["rule"]
    if rule is None:
        raise SystemExit("沒有規則通過驗證門檻；依規則不使用評測季")
    p = pd.concat([predictions(t, SEASONS, ["PI", rule]) for t in pe.TIMINGS], ignore_index=True)
    p.to_csv(PREDS, index=False)

    def cmp(d, metric):
        w = d.pivot(index=["season", "game_id", "et_day", "y"], columns="model", values="pred").reset_index()
        return {"n": len(w), **tm.paired_bootstrap(tm.per_game_loss(metric, w[rule], w["y"]),
                                                   tm.per_game_loss(metric, w["PI"], w["y"]), w["et_day"].values)}

    out = {}
    for t in pe.TIMINGS:
        for target, metric in (("win", "log_loss"), ("margin", "mae")):
            d = p[(p["timing"] == t) & (p["target"] == target)]
            for scope, s in (("all", d), ("affected", d[d[f"affected_{rule}"]])):
                r = out.setdefault(t, {}).setdefault(target, {})[scope] = {
                    m: {k: v for k, v in score(target, g["pred"].values, g["y"].values).items() if k != "reliability"}
                    for m, g in s.groupby("model")}
                r["diff"] = {"combined": cmp(s, metric), **{y: cmp(s[s["season"] == y], metric) for y in SEASONS}}
    RESULTS.write_text(json.dumps({"rule": rule, "results": out}, indent=1))


if __name__ == "__main__":
    {"fetch": fetch, "audit": audit, "features": make_features, "select": select, "evaluate": evaluate}[sys.argv[1]]()
