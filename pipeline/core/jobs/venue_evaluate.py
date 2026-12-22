"""
venue-travel-v1 離線評估（規則見 docs/venue-travel-2026-12-22.md；不寫 DB）
------------------------------------------------------------
    python -m core.jobs.venue_evaluate fetch       # 唯讀匯出球館名稱
    python -m core.jobs.venue_evaluate select      # 2022-23、2023-24 驗證 → 凍結設定
    python -m core.jobs.venue_evaluate evaluate    # 2024-25、2025-26 只跑一次（只含通過門檻的項目）
"""
from __future__ import annotations

import json
import sys

import pandas as pd

from ..models import elo_state
from ..models import temporal_model as tm
from ..models import venue
from . import c5c_inputs
from . import player_impact_evaluate as pe
from .c5c_evaluate import EVAL_SEASONS, score

ARENAS = pe.ART / "venue_arenas.csv.gz"
SELECTED = pe.ART / "venue_selected.json"
RESULTS = pe.ART / "venue_results.json"
PREDS = pe.ART / "venue_eval_predictions.csv.gz"

PI = pe.feats("combo_l30_h400")
CANDIDATES: dict[str, dict[str, list[str]]] = {
    "T": {"T_lite": ["vt_dist_diff", "vt_alt_diff"], "T_full": [f"vt_{k}_diff" for k in venue.TRAVEL]},
    "H": {f"H_{k}": [f"vt_hca{k}", "vt_neutral"] for k in venue.HCA_K},
}
EXTRA = {name: cols for group in CANDIDATES.values() for name, cols in group.items()}
CI_LEVEL = 97.5


def fetch() -> None:
    from ..db import cursor
    with cursor() as cur:
        cur.execute("SET TRANSACTION READ ONLY")
        cur.execute("SELECT id AS game_id, arena FROM games WHERE status = 'final' AND season < '2026-27' ORDER BY id")
        d = pd.DataFrame([dict(r) for r in cur.fetchall()])
    d.to_csv(ARENAS, index=False)
    print(len(d), "場；沒有球館名稱：", int(d["arena"].isna().sum()))


def frames() -> dict[str, pd.DataFrame]:
    games = c5c_inputs.load().games
    a = pd.read_csv(ARENAS)
    arenas = {int(i): (None if pd.isna(x) else x) for i, x in zip(a["game_id"], a["arena"])}
    missing = [g.game_id for g in games if g.game_id not in arenas]
    if missing:
        raise SystemExit(f"{len(missing)} 場不在球館匯出檔")
    vt = pd.DataFrame(venue.build(games, arenas, elo_state.replay(games)[1]))
    return {t: f.merge(vt, on="game_id", how="left", validate="one_to_one")
            for t, f in pd.read_pickle(pe.FRAMES)["frames"].items()}


def select() -> None:
    full = frames()["T-60"]
    folds = [pe.prepare(full, s) for s in pe.VAL_SEASONS]
    margin = {n: pe.best_hp(folds, "margin", PI + EXTRA.get(n, [])) for n in ["PI", *EXTRA]}
    out = {"version": venue.VERSION, "validation_n": int(sum(len(te) for _, te in folds)), "passed": {},
           "validation": {"margin": margin}}
    for group, cands in CANDIDATES.items():
        best = min(cands, key=lambda n: margin[n]["loss"])
        if margin[best]["loss"] < margin["PI"]["loss"]:
            out["passed"][group] = best
    models = {"PI": PI, **{g: PI + EXTRA[n] for g, n in out["passed"].items()}}
    if len(out["passed"]) == 2:
        models["T+H"] = PI + [c for n in out["passed"].values() for c in EXTRA[n]]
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
                        "y": te[tm.TARGETS[target][0]].astype(float).values, "et_day": te["et_day"].values}))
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
            r = out.setdefault(t, {})[target] = {
                m: {k: v for k, v in score(target, g["pred"].values, g["y"].values).items() if k != "reliability"}
                for m, g in d.groupby("model")}
            r["diff"] = {m: {"combined": cmp(d, m, metric),
                             **{s: cmp(d[d["season"] == s], m, metric) for s in EVAL_SEASONS}}
                         for m in sel["models"] if m != "PI"}
    RESULTS.write_text(json.dumps({"passed": sel["passed"], "ci_level": CI_LEVEL, "results": out}, indent=1))
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    {"fetch": fetch, "select": select, "evaluate": evaluate}[sys.argv[1]]()
