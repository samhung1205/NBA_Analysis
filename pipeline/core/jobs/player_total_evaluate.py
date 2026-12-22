"""
player-total-v1 離線評估：球員實力用於總分（規則見 docs/player-total-2026-12-23.md；不連 DB、不寫 production）
------------------------------------------------------------
    python -m core.jobs.player_total_evaluate features    # 特徵（early / T-60）→ artifacts
    python -m core.jobs.player_total_evaluate select      # 2022-23、2023-24 驗證 → 凍結設定
    python -m core.jobs.player_total_evaluate evaluate    # 2024-25 起三季只跑一次
"""
from __future__ import annotations

import json
import sys

import numpy as np
import pandas as pd
from sklearn.linear_model import Ridge
from sklearn.preprocessing import StandardScaler

from ..models import player_impact as pi
from ..models import temporal_model as tm
from ..timeutil import ensure_utc
from . import player_impact_evaluate as pe
from . import player_impact_review as review
from .c5c_evaluate import ALPHA_GRID, score

VERSION = "player-total-v1"
FEATURES = pe.ART / "player_total_features.pkl"
SELECTED = pe.ART / "player_total_selected.json"
RESULTS = pe.ART / "player_total_results.json"
PREDS = pe.ART / "player_total_eval_predictions.csv.gz"
SEASONS = ["2024-25", "2025-26", "2026-27"]
BASE_HP, MIN_GAIN = 1.0, 0.05
BASE = {"total": tm.TOTAL_GROUPS["E_count"], "h1_total": tm.H1_TOTAL_GROUPS["E_count"]}


def feats(target: str, cfg: str | None) -> list[str]:
    return BASE[target] + ([] if cfg is None else [f"pt_{cfg}_now_sum", f"pt_{cfg}_lost_sum"])


# ---------------- 特徵 ---------------- #

def total_row(inp, g) -> tuple[dict[int, float], float] | None:
    """兩隊實際上場單位（每隊總和 5，都為正）與換算成 48 分鐘的總分。"""
    u = pe.actual_units(inp, g)
    if not u:
        return None
    minutes = sum(float(r[2] or 0.0) for r in inp.players[g.game_id]) / (2 * pi.TEAM_UNITS)
    length = 48.0 + 5.0 * max(round((minutes - 48.0) / 5.0), 0)
    return {p: abs(x) for p, x in u.items()}, (g.home_pts + g.away_pts) * 48.0 / length


def box_coefficients(df: pd.DataFrame) -> dict[str, np.ndarray]:
    """每季的個人數據係數：各季內去平均後估計，只用更早賽季；第一季用自己（只作訓練）。"""
    X = pd.DataFrame({k: df[f"home_pi_now_{k}"] + df[f"away_pi_now_{k}"] for k in pi.STATS}).assign(y=df["y_total"].astype(float))
    D = (X - X.groupby(df["season"]).transform("mean"))
    out = {}
    for s in sorted(df["season"].unique()):
        m = ((df["season"] == s) if s == pe.FIRST_SEASON else (df["season"] < s)) & D["y"].notna()
        sc = StandardScaler().fit(D.loc[m, list(pi.STATS)].to_numpy())
        out[s] = Ridge(alpha=pe.BOX_ALPHA).fit(sc.transform(D.loc[m, list(pi.STATS)].to_numpy()), D.loc[m, "y"]).coef_ / sc.scale_
    return out


def centred(impacts: list[dict]) -> list[dict]:
    """box 扣掉當時全部球員的平均（與 combo 相同）；否則各季係數不同，整體水準會跳動。"""
    return [{**x, "box": {p: v - m for p, v in x["box"].items()}} for x in impacts for m in [float(np.mean(list(x["box"].values())))]]


def add_total(df: pd.DataFrame, lineups, times, impacts, configs=pe.CONFIGS) -> pd.DataFrame:
    """兩隊目前陣容的影響總和，以及因缺陣而改變的量。"""
    ix = np.searchsorted(np.array([t.timestamp() for t in times]),
                         [ensure_utc(t).timestamp() for t in df["game_time_utc"]], side="right") - 1
    cols = {f"pt_{c}_{k}_sum": np.empty(len(df)) for c in configs for k in ("now", "lost")}
    for n, (gid, h, a, k) in enumerate(zip(df["game_id"], df["home_team_id"], df["away_team_id"], ix)):
        for c in configs:
            now, full = (sum(pi.lineup_value(lineups[gid][t][w], impacts[k][c]) for t in (h, a)) for w in ("now", "full"))
            cols[f"pt_{c}_now_sum"][n], cols[f"pt_{c}_lost_sum"][n] = now, now - full
    return pd.DataFrame({"game_id": df["game_id"].values, **cols})


def make_features() -> None:
    hist, box, _ = review.load_all()
    built = {t: pe.run_builder(hist, box, t, snapshots=t == "T-60") for t in pe.TIMINGS}
    base, _, snaps = built["T-60"]
    impacts = centred(pe.impact_timeline(hist, snaps, box_coefficients(base), row=total_row))
    out = {t: add_total(df, b.lineups, [s[0] for s in snaps], impacts) for t, (df, b, _) in built.items()}
    pd.to_pickle({"features": out, "last": impacts[-1]}, FEATURES)
    for t, x in out.items():
        print(t, x.shape, "NaN", int(x.isna().sum().sum()))
        print(x.drop(columns="game_id").std().round(2).to_dict())


# ---------------- 訓練 / 評測 ---------------- #

def frame(timing: str) -> pd.DataFrame:
    x = pd.read_pickle(review.FRAMES)["train"][timing]
    out = x.merge(pd.read_pickle(FEATURES)["features"][timing], on="game_id", validate="one_to_one")
    assert len(out) == len(x)
    return out


def select() -> None:
    folds = [pe.prepare(frame("T-60"), s) for s in pe.VAL_SEASONS]

    def losses(cfg, hp):
        return [tm.per_game_loss("mae", pe.predict(tr, te, "total", feats("total", cfg), hp), te["y_total"].astype(float).values)
                for tr, te in folds]

    trials = {(c, hp): losses(c, hp) for c in (None, *pe.CONFIGS) for hp in ALPHA_GRID}
    mae = {k: float(np.concatenate(v).mean()) for k, v in trials.items()}
    seasons = {k: [float(x.mean()) for x in v] for k, v in trials.items()}
    best = {c: min(ALPHA_GRID, key=lambda hp: mae[(c, hp)]) for c in (None, *pe.CONFIGS)}
    cfg = min(pe.CONFIGS, key=lambda c: mae[(c, best[c])])
    now, tuned, cand = (None, BASE_HP), (None, best[None]), (cfg, best[cfg])
    ok = (mae[cand] <= min(mae[now], mae[tuned]) - MIN_GAIN
          and all(a < b for a, b in zip(seasons[cand], seasons[now])))
    out = {"version": VERSION, "n": int(sum(len(te) for _, te in folds)),
           "current": {"mae": mae[now], "seasons": seasons[now]},
           "tuned": {"hp": best[None], "mae": mae[tuned], "seasons": seasons[tuned]},
           "candidates": {c: {"hp": best[c], "mae": mae[(c, best[c])], "seasons": seasons[(c, best[c])]} for c in pe.CONFIGS},
           "best": cfg, "selected": {"config": cfg, "hp": best[cfg]} if ok else None}
    SELECTED.write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))


def evaluate() -> None:
    if RESULTS.exists():
        raise SystemExit("評測已跑過一次；依規則不重跑")
    frozen = json.loads(SELECTED.read_text())
    sel = frozen["selected"]
    if sel is None:
        raise SystemExit("沒有設定通過驗證門檻；依規則不使用評測季")
    rows = []
    for t in pe.TIMINGS:
        full = frame(t)
        for s in SEASONS:
            tr, te = pe.prepare(full, s)
            for target in BASE:
                for name, cfg, hp in (("base", None, BASE_HP), ("tuned", None, frozen["tuned"]["hp"]), ("PT", sel["config"], sel["hp"])):
                    rows.append(pd.DataFrame({
                        "timing": t, "season": s, "target": target, "model": name, "game_id": te["game_id"].values,
                        "pred": pe.predict(tr, te, target, feats(target, cfg), hp),
                        "y": te[tm.TARGETS[target][0]].astype(float).values, "et_day": tm.et_day(te["game_time_utc"])}))
    p = pd.concat(rows, ignore_index=True)
    p = p[p["y"].notna()]
    p.to_csv(PREDS, index=False)

    def cmp(d, new="PT", old="base"):
        w = d.pivot(index=["season", "game_id", "et_day", "y"], columns="model", values="pred").reset_index()
        return {"n": len(w), **tm.paired_bootstrap(tm.per_game_loss("mae", w[new], w["y"]),
                                                   tm.per_game_loss("mae", w[old], w["y"]), w["et_day"].values)}

    out = {}
    for (t, target), d in p.groupby(["timing", "target"]):
        out.setdefault(t, {})[target] = {
            **{m: score(target, g["pred"].values, g["y"].values) for m, g in d.groupby("model")},
            "diff": {"combined": cmp(d), **{s: cmp(d[d["season"] == s]) for s in SEASONS}},
            "diff_vs_tuned": {"combined": cmp(d, "PT", "tuned"), **{s: cmp(d[d["season"] == s], "PT", "tuned") for s in SEASONS}}}
    RESULTS.write_text(json.dumps({"selected": sel, "results": out}, indent=1))
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    {"features": make_features, "select": select, "evaluate": evaluate}[sys.argv[1]]()
