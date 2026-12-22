"""
motivation-v1 離線評估（規則見 docs/motivation-2026-12-22.md；不寫 DB）
------------------------------------------------------------
    python -m core.jobs.motivation_evaluate fetch       # 唯讀匯出賽事階段與分區
    python -m core.jobs.motivation_evaluate check       # 特徵檢查，不看預測好壞
    python -m core.jobs.motivation_evaluate select      # 2022-23、2023-24 驗證 → 凍結設定
    python -m core.jobs.motivation_evaluate evaluate    # 2024-25、2025-26 只跑一次（只含通過門檻的項目）
"""
from __future__ import annotations

import json
import sys

import numpy as np
import pandas as pd

from ..models import motivation as mo
from ..models import temporal_model as tm
from . import c5c_inputs
from . import player_impact_evaluate as pe
from .c5c_evaluate import EVAL_SEASONS, score

INFO = pe.ART / "motivation_games.csv.gz"
SELECTED = pe.ART / "motivation_selected.json"
RESULTS = pe.ART / "motivation_results.json"
PREDS = pe.ART / "motivation_eval_predictions.csv.gz"

PI = pe.feats("combo_l30_h400")
CANDIDATES: dict[str, dict[str, list[str]]] = {
    "A": {"A_line": ["mo_wt_diff", "mo_wt_fade_diff"], "A_intent": [f"mo_{k}_diff" for k in mo.INTENT]},
    "B": {"B_slack": ["mo_out_diff", "mo_lock_diff"], "B_full": [f"mo_{k}_diff" for k in mo.RACE]},
}
EXTRA = {name: cols for group in CANDIDATES.values() for name, cols in group.items()}
PRIMARY = {"A": "all", "B": "march"}
CI_LEVEL = 97.5


def fetch() -> None:
    from ..db import cursor
    with cursor() as cur:
        cur.execute("SET TRANSACTION READ ONLY")
        cur.execute("""SELECT g.id AS game_id, g.season_stage AS stage, g.nba_game_id, g.home_team_id, h.conference
                       FROM games g JOIN teams h ON h.id = g.home_team_id
                       WHERE g.status = 'final' AND g.season BETWEEN '2021-22' AND '2025-26' ORDER BY g.id""")
        d = pd.DataFrame([dict(r) for r in cur.fetchall()])
    d["counts"] = (d["stage"] == "regular") & ~d["nba_game_id"].astype(str).str.startswith("006")       # NBA 盃冠軍賽不計戰績
    d.drop(columns="nba_game_id").to_csv(INFO, index=False)
    print(len(d), "場；計入戰績", int(d["counts"].sum()))


def features() -> pd.DataFrame:
    d = pd.read_csv(INFO)
    info = {int(i): (s, bool(c)) for i, s, c in zip(d["game_id"], d["stage"], d["counts"])}
    conf = {int(t): c for t, c in zip(d["home_team_id"], d["conference"])}
    return pd.DataFrame(mo.build(c5c_inputs.load().games, info, conf))


def frames() -> dict[str, pd.DataFrame]:
    f = features()
    out = {t: x.merge(f, on="game_id", how="left", validate="one_to_one")
           for t, x in pd.read_pickle(pe.FRAMES)["frames"].items()}
    assert not any(x[[c for cs in EXTRA.values() for c in cs]].isna().any().any() for x in out.values())
    return out


def check() -> None:
    x = frames()["T-60"]
    print("3 月起例行賽：", x[x["mo_march"]].groupby("season").size().to_dict())
    cols = [c for c in x if c.startswith("mo_") and c.endswith("_diff")]
    print(x[cols].describe().T[["mean", "std", "min", "max"]].round(3))
    print(x.loc[x["mo_march"], cols].std().round(3).to_dict())


def fold_loss(folds, target, cols, hp) -> dict[str, float]:
    y = tm.TARGETS[target][0]
    metric = "log_loss" if target == "win" else "mae"
    loss = np.concatenate([tm.per_game_loss(metric, pe.predict(tr, te, target, cols, hp), te[y].astype(float).values)
                           for tr, te in folds])
    march = np.concatenate([te["mo_march"].values.astype(bool) for _, te in folds])
    return {"all": float(loss.mean()), "march": float(loss[march].mean())}


def select() -> None:
    full = frames()["T-60"]
    folds = [pe.prepare(full, s) for s in pe.VAL_SEASONS]
    margin = {}
    for n in ["PI", *EXTRA]:
        cols = PI + EXTRA.get(n, [])
        hp = pe.best_hp(folds, "margin", cols)["hp"]
        margin[n] = {"hp": hp, **fold_loss(folds, "margin", cols, hp)}
    out = {"version": mo.VERSION, "validation_n": int(sum(len(te) for _, te in folds)),
           "validation_n_march": int(sum(te["mo_march"].sum() for _, te in folds)), "passed": {},
           "validation": {"margin": margin}}
    for group, cands in CANDIDATES.items():
        best = min(cands, key=lambda n: margin[n][PRIMARY[group]])
        if all(margin[best][k] < margin["PI"][k] for k in ("all", "march" if group == "B" else "all")):
            out["passed"][group] = best
    models = {"PI": PI, **{g: PI + EXTRA[n] for g, n in out["passed"].items()}}
    if len(out["passed"]) == 2:
        models["A+B"] = PI + [c for n in out["passed"].values() for c in EXTRA[n]]
    out["models"] = {m: {"cols": cols, "hp": {t: pe.best_hp(folds, t, cols) for t in ("margin", "win")}}
                     for m, cols in models.items()}
    SELECTED.write_text(json.dumps(out, indent=1))
    print(json.dumps({k: v for k, v in out.items() if k != "models"}, indent=1))
    print({m: v["hp"] for m, v in out["models"].items()})


def evaluate() -> None:
    if RESULTS.exists():
        raise SystemExit("評測已跑過一次；依規則不重跑")
    sel = json.loads(SELECTED.read_text())
    if not sel["passed"]:
        raise SystemExit("沒有項目通過驗證門檻；依規則不使用評測季")
    data, rows, out = frames(), [], {}
    for t in pe.TIMINGS:
        for season in EVAL_SEASONS:
            tr, te = pe.prepare(data[t], season)
            for target in ("win", "margin"):
                for name, m in sel["models"].items():
                    rows.append(pd.DataFrame({
                        "timing": t, "season": season, "target": target, "model": name, "game_id": te["game_id"].values,
                        "pred": pe.predict(tr, te, target, m["cols"], m["hp"][target]["hp"]),
                        "y": te[tm.TARGETS[target][0]].astype(float).values, "et_day": te["et_day"].values,
                        "march": te["mo_march"].values.astype(bool), "min_gp": te["min_gp"].values}))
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
            for scope, s in (("all", d), ("march", d[d["march"]])):
                r = out.setdefault(t, {}).setdefault(target, {})[scope] = {
                    m: {k: v for k, v in score(target, g["pred"].values, g["y"].values).items() if k != "reliability"}
                    for m, g in s.groupby("model")}
                r["diff"] = {m: {"combined": cmp(s, m, metric),
                                 **{y: cmp(s[s["season"] == y], m, metric) for y in EVAL_SEASONS}}
                             for m in sel["models"] if m != "PI"}
    RESULTS.write_text(json.dumps({"passed": sel["passed"], "ci_level": CI_LEVEL, "results": out}, indent=1))
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    {"fetch": fetch, "check": check, "select": select, "evaluate": evaluate}[sys.argv[1]]()
