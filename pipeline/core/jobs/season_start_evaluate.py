"""
season-start-v1 離線評估（規則見 docs/season-start-2026-12-23.md；不連 DB）
------------------------------------------------------------
    python -m core.jobs.season_start_evaluate features   # 需先有 player_impact_review 的輸入與特徵檔
    python -m core.jobs.season_start_evaluate check      # 特徵檢查，不看預測好壞
    python -m core.jobs.season_start_evaluate select     # 2022-23、2023-24 驗證 → 凍結設定
    python -m core.jobs.season_start_evaluate evaluate   # 2024-25 起三季只跑一次（只含通過門檻的項目）
"""
from __future__ import annotations

import json
import sys

import numpy as np
import pandas as pd

from ..models import season_start as ss
from ..models import temporal_model as tm
from ..timeutil import ensure_utc
from . import player_impact_evaluate as pe
from . import player_impact_review as review
from .c5c_evaluate import score

FEATURES = pe.ART / "season_start_features.pkl"
CONFIG = "combo_l30_h400"
PI = pe.feats(CONFIG)
SELECTED = pe.ART / "season_start_selected.json"
RESULTS = pe.ART / "season_start_results.json"
PREDS = pe.ART / "season_start_eval_predictions.csv.gz"
CANDIDATES: dict[str, dict[str, list[str]]] = {
    "W": {f"W_{k}": [f"ss_elo{k}", f"ss_pi{k}"] for k in ss.FADES},
    "M": {f"M_{k}": [f"ss_wt{k}_diff"] for k in ss.FADES},
    "R": {"R_new": ["ss_new_diff"], "R_full": ["ss_new_diff", "ss_shift_diff"]},
}
EXTRA = {name: cols for group in CANDIDATES.values() for name, cols in group.items()}
SCOPE = {"W": "early20", "M": "early20", "R": "new30"}
SEASONS = ["2024-25", "2025-26", "2026-27"]
CI_LEVEL = 100 - 5 / 3


def make_features() -> None:
    hist, box, _ = review.load_all()
    built = {t: pe.run_builder(hist, box, t, snapshots=t == "T-60") for t in pe.TIMINGS}
    df, _, snaps = built["T-60"]
    impacts = pe.impact_timeline(hist, snaps, pe.box_coefficients(df), configs=[CONFIG])
    at = np.array([s[0].timestamp() for s in snaps])

    def impact_at(tip):
        return impacts[int(np.searchsorted(at, ensure_utc(tip).timestamp(), side="right")) - 1][CONFIG]

    units = {}
    for g in hist.games:
        u = pe.actual_units(hist, g)
        if u:                                       # 主隊為正、客隊為負
            units[g.game_id] = {g.home_team_id: {p: v for p, v in u.items() if v > 0},
                                g.away_team_id: {p: -v for p, v in u.items() if v < 0}}
    out = {t: pd.DataFrame(ss.build(hist.games, b.lineups, units, impact_at)) for t, (_, b, _) in built.items()}
    pd.to_pickle(out, FEATURES)
    print({t: x.shape for t, x in out.items()})


def frames() -> dict[str, pd.DataFrame]:
    extra, out = pd.read_pickle(FEATURES), {}
    for t, x in pd.read_pickle(review.FRAMES)["train"].items():
        x = x.merge(extra[t], on="game_id", how="left", validate="one_to_one")
        for k in ss.FADES:
            x[f"ss_elo{k}"] = x["elo_diff"] / 100 * x[f"ss_fade{k}"]
            x[f"ss_pi{k}"] = x[f"pi_{CONFIG}_now_diff"] * x[f"ss_fade{k}"]
        assert not x[[c for c in x if c.startswith("ss_")]].isna().any().any()
        out[t] = x
    return out


def check() -> None:
    x = frames()["T-60"]
    cols = [c for c in x if c.startswith("ss_")]
    print(x[cols].describe().T[["mean", "std", "min", "max"]].round(3).to_string())
    print(x.groupby("season").agg(n=("game_id", "size"), first20=("ss_min_gp", lambda s: int((s < 20).sum()))).to_string())
    x["gp_bin"] = pd.cut(x["ss_min_gp"], [-1, 0, 4, 9, 19, 40, 60, 120])
    print(x.groupby("gp_bin", observed=True)["ss_max_new"].describe()[["count", "mean", "25%", "50%", "75%", "max"]].round(2).to_string())
    for c in (.2, .3, .4):
        print("max_new >=", c, x[x["ss_max_new"] >= c].groupby("season").size().to_dict(),
              "20 場後", int(((x["ss_max_new"] >= c) & (x["ss_min_gp"] >= 20)).sum()))


def scopes(x: pd.DataFrame) -> dict[str, np.ndarray]:
    return {"all": np.ones(len(x), bool), "early20": (x["ss_min_gp"] < 20).values, "new30": (x["ss_max_new"] >= .3).values}


def fold_loss(folds, cols, hp) -> dict[str, float]:
    y = tm.TARGETS["margin"][0]
    loss = np.concatenate([tm.per_game_loss("mae", pe.predict(tr, te, "margin", cols, hp), te[y].astype(float).values)
                           for tr, te in folds])
    masks = [scopes(te) for _, te in folds]
    return {k: float(loss[np.concatenate([m[k] for m in masks])].mean()) for k in masks[0]}


def select() -> None:
    full = frames()["T-60"]
    folds = [pe.prepare(full, s) for s in pe.VAL_SEASONS]
    margin = {}
    for n in ["PI", *EXTRA]:
        cols = PI + EXTRA.get(n, [])
        hp = pe.best_hp(folds, "margin", cols)["hp"]
        margin[n] = {"hp": hp, **fold_loss(folds, cols, hp)}
    out = {"version": ss.VERSION, "validation_n": {k: int(sum(scopes(te)[k].sum() for _, te in folds)) for k in ("all", "early20", "new30")},
           "passed": {}, "validation": {"margin": margin}}
    for group, cands in CANDIDATES.items():
        best = min(cands, key=lambda n: margin[n][SCOPE[group]])
        if all(margin[best][k] < margin["PI"][k] for k in ("all", SCOPE[group])):
            out["passed"][group] = best
    models = {"PI": PI, **{g: PI + EXTRA[n] for g, n in out["passed"].items()}}
    if len(out["passed"]) > 1:
        models["+".join(out["passed"])] = PI + [c for n in out["passed"].values() for c in EXTRA[n]]
    out["models"] = {m: {"cols": cols, "hp": {t: pe.best_hp(folds, t, cols) for t in ("margin", "win")}}
                     for m, cols in models.items()}
    SELECTED.write_text(json.dumps(out, indent=1))
    print(json.dumps({k: v for k, v in out.items() if k != "models"}, indent=1))
    print({m: {t: h["hp"] for t, h in v["hp"].items()} for m, v in out["models"].items()})


def evaluate() -> None:
    if RESULTS.exists():
        raise SystemExit("評測已跑過一次；依規則不重跑")
    sel = json.loads(SELECTED.read_text())
    if not sel["passed"]:
        raise SystemExit("沒有項目通過驗證門檻；依規則不使用評測季")
    data, rows, out = frames(), [], {}
    for t in pe.TIMINGS:
        for season in SEASONS:
            tr, te = pe.prepare(data[t], season)
            for target in ("win", "margin"):
                for name, m in sel["models"].items():
                    rows.append(pd.DataFrame({
                        "timing": t, "season": season, "target": target, "model": name, "game_id": te["game_id"].values,
                        "pred": pe.predict(tr, te, target, m["cols"], m["hp"][target]["hp"]),
                        "y": te[tm.TARGETS[target][0]].astype(float).values, "et_day": tm.et_day(te["game_time_utc"]),
                        "min_gp": te["ss_min_gp"].values, **scopes(te)}))
    p = pd.concat(rows, ignore_index=True)
    p.to_csv(PREDS, index=False)

    def cmp(d, name, metric):
        w = d.pivot(index=["season", "game_id", "et_day", "y"], columns="model", values="pred").reset_index()
        w = w[w["y"].notna()]
        return {"n": len(w), **tm.paired_bootstrap(tm.per_game_loss(metric, w[name], w["y"]),
                                                   tm.per_game_loss(metric, w["PI"], w["y"]), w["et_day"].values,
                                                   level=CI_LEVEL)}

    for t in pe.TIMINGS:
        for target, metric in (("win", "log_loss"), ("margin", "mae")):
            d = p[(p["timing"] == t) & (p["target"] == target)]
            for scope in ("all", "early20", "new30"):
                s = d[d[scope]]
                r = out.setdefault(t, {}).setdefault(target, {})[scope] = {
                    m: {k: v for k, v in score(target, g["pred"].values, g["y"].values).items() if k != "reliability"}
                    for m, g in s.groupby("model")}
                r["diff"] = {m: {"combined": cmp(s, m, metric),
                                 **{y: cmp(s[s["season"] == y], m, metric) for y in SEASONS}}
                             for m in sel["models"] if m != "PI"}
    RESULTS.write_text(json.dumps({"passed": sel["passed"], "ci_level": CI_LEVEL, "results": out}, indent=1))


if __name__ == "__main__":
    {"features": make_features, "check": check, "select": select, "evaluate": evaluate}[sys.argv[1]]()
