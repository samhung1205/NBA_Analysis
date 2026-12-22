"""
player-impact-v1 離線評估（規則見 docs/player-impact-2026-12-22.md；不連 DB、不寫 production）
------------------------------------------------------------
    python -m core.jobs.player_impact_evaluate features    # 特徵（early / T-60）→ artifacts
    python -m core.jobs.player_impact_evaluate select      # 2022-23、2023-24 驗證 → 凍結設定
    python -m core.jobs.player_impact_evaluate evaluate    # 2024-25、2025-26 只跑一次
"""
from __future__ import annotations

import json
import sys
from dataclasses import replace
from datetime import timedelta

import numpy as np
import pandas as pd
from sklearn.linear_model import Ridge
from sklearn.preprocessing import StandardScaler

from ..models import player_impact as pi
from ..models import temporal_features as tf
from ..models import temporal_model as tm
from ..timeutil import ensure_utc
from . import c5c_inputs
from .c5c_evaluate import ALPHA_GRID, C_GRID, EVAL_SEASONS, assemble, score

ART = c5c_inputs.CACHE.parent
BOX_CSV = ART / "player_box_2021_2026.csv.gz"
FRAMES = ART / "player_impact_frames.pkl"
SELECTED = ART / "player_impact_selected.json"
RESULTS = ART / "player_impact_results.json"
PREDS = ART / "player_impact_eval_predictions.csv.gz"

TIMINGS = ["early", "T-60"]
VAL_SEASONS = ["2022-23", "2023-24"]
FIRST_SEASON = "2021-22"
BOX_ALPHA = 100.0
LAMBDAS = [30.0, 100.0, 300.0]
HALF_LIVES = [200.0, 400.0]
CONFIGS = ["box"] + [f"{k}_l{int(lam)}_h{int(hl)}" for k in ("apm", "combo") for lam in LAMBDAS for hl in HALF_LIVES]
BASE = tm.WIN_GROUPS["E"]


def feats(cfg: str | None) -> list[str]:
    return BASE if cfg is None else BASE + [f"pi_{cfg}_now_diff", f"pi_{cfg}_lost_diff"]


# ---------------- 特徵 ---------------- #

def run_builder(inp, box, timing, *, snapshots: bool, builder=pi.ImpactBuilder, **kw):
    """回傳 (特徵表, builder, 每週 (時間, 每 48 分鐘數據, 低上場時間球員))。"""
    b = builder(inp.derived, inp.players, inp.injury_index, tf.make_cutoff(timing), box=box, **kw)
    games = sorted(inp.games, key=lambda g: (g.game_time_utc, g.game_id))
    rows, snaps, i = [], [], 0
    while i < len(games):
        tip = ensure_utc(games[i].game_time_utc)
        j = i
        while j < len(games) and games[j].game_time_utc == games[i].game_time_utc:
            j += 1
        if snapshots and (not snaps or tip - snaps[-1][0] >= timedelta(days=pi.APM_REFIT_DAYS)):
            snaps.append(impact_snapshot(b, tip))
        rows += [b.features(g) for g in games[i:j]]
        for g in games[i:j]:
            b.absorb(g)
        i = j
    df = pd.DataFrame(rows).sort_values(["game_time_utc", "game_id"]).reset_index(drop=True)
    tf.assert_no_leakage(df)
    return df, b, snaps


def impact_snapshot(b: pi.ImpactBuilder, at) -> tuple:
    return at, b.rates(at), [p for p, h in b.player_hist.items() if h and np.mean(h) < pi.LOW_ROLE_MIN]


def box_coefficients(df: pd.DataFrame) -> dict[str, np.ndarray]:
    """每季的 box 係數：只用更早賽季；第一季用自己（只作訓練）。"""
    X = np.column_stack([df[f"home_pi_now_{k}"] - df[f"away_pi_now_{k}"] for k in pi.STATS])
    y = df["y_margin"].astype(float).values
    out = {}
    for s in sorted(df["season"].unique()):
        m = ((df["season"] == s) if s == FIRST_SEASON else (df["season"] < s)).values & ~np.isnan(y)
        sc = StandardScaler().fit(X[m])
        out[s] = Ridge(alpha=BOX_ALPHA).fit(sc.transform(X[m]), y[m]).coef_ / sc.scale_
    return out


def actual_units(inp, g) -> dict[int, float] | None:
    """主隊為正、客隊為負的實際上場單位；每隊總和 5。"""
    by: dict[int, dict[int, float]] = {g.home_team_id: {}, g.away_team_id: {}}
    for tid, pid, m, *_ in inp.players.get(g.game_id, []):
        if m > 0 and tid in by:
            by[tid][pid] = by[tid].get(pid, 0.0) + m
    if not all(by.values()):
        return None
    out: dict[int, float] = {}
    for tid, sign in ((g.home_team_id, 1.0), (g.away_team_id, -1.0)):
        tot = sum(by[tid].values())
        for pid, m in by[tid].items():
            out[pid] = out.get(pid, 0.0) + sign * m / tot * pi.TEAM_UNITS
    return out


def margin_row(inp, g) -> tuple[dict[int, float], float] | None:
    u = actual_units(inp, g)
    return (u, float(g.home_pts - g.away_pts)) if u else None


def impact_timeline(inp, snaps, coef, configs=CONFIGS, row=margin_row) -> list[dict[str, dict[int, float]]]:
    """每個週更新點 → {設定: {pid: 影響力}}；第 k 點只含該時間之前開賽的比賽。row：一場比賽 → (上場單位, 迴歸目標)。"""
    pids = sorted({r[1] for v in inp.players.values() for r in v})
    col = {p: i for i, p in enumerate(pids)}
    season_at = sorted((ensure_utc(g.game_time_utc), g.season) for g in inp.games)
    used = [hl for hl in HALF_LIVES if any(c.endswith(f"_h{int(hl)}") for c in configs)]      # 沒用到的半衰期不算
    apms = {hl: pi.RollingApm(pids, hl) for hl in used}
    games = sorted((g for g in inp.games if g.home_pts is not None), key=lambda g: (g.game_time_utc, g.game_id))
    out, gi, si = [], 0, 0
    for at, rates, low in snaps:
        while gi < len(games) and ensure_utc(games[gi].game_time_utc) < at:
            tip, day = ensure_utc(games[gi].game_time_utc), []
            while gi < len(games) and ensure_utc(games[gi].game_time_utc) == tip:
                if (r := row(inp, games[gi])) is not None:
                    day.append(r)
                gi += 1
            for a in apms.values():
                a.add_day(tip, day)
        while si < len(season_at) - 1 and season_at[si][0] < at:
            si += 1
        c = coef[season_at[si][1]]
        box = {pid: float(r @ c) for pid, r in rates.items()}
        rep = box[pi.REPLACEMENT]
        prior = np.array([box.get(p, rep) for p in pids])
        cur = {"box": box}
        low_ix = [col[p] for p in low]
        for hl, a in apms.items():
            for lam in LAMBDAS:
                for kind, pr in (("apm", None), ("combo", prior - prior.mean())):
                    name = f"{kind}_l{int(lam)}_h{int(hl)}"
                    if name not in configs:
                        continue
                    v = a.solve(lam, pr)
                    val = dict(zip(pids, v.tolist()))
                    val[pi.REPLACEMENT] = float(v[low_ix].mean()) if low_ix else 0.0
                    cur[name] = val
        out.append(cur)
    return out


def add_impact(df: pd.DataFrame, lineups, times, impacts, configs=CONFIGS) -> pd.DataFrame:
    ix = np.searchsorted(np.array([t.timestamp() for t in times]),
                         [ensure_utc(t).timestamp() for t in df["game_time_utc"]], side="right") - 1
    cols = {f"pi_{c}_{k}_diff": np.empty(len(df)) for c in configs for k in ("now", "lost")}
    for n, (gid, h, a, k) in enumerate(zip(df["game_id"], df["home_team_id"], df["away_team_id"], ix)):
        lh, la = lineups[gid][h], lineups[gid][a]
        for c in configs:
            v = impacts[k][c]
            now = pi.lineup_value(lh["now"], v) - pi.lineup_value(la["now"], v)
            full = pi.lineup_value(lh["full"], v) - pi.lineup_value(la["full"], v)
            cols[f"pi_{c}_now_diff"][n], cols[f"pi_{c}_lost_diff"][n] = now, now - full
    return df.assign(**cols)


def make_features() -> None:
    inp = c5c_inputs.load()
    raw = pd.read_csv(BOX_CSV)
    box = dict(zip(zip(raw["game_id"], raw["player_id"]),
                   raw[[k for k in pi.STATS if k != "pm"]].astype(float).itertuples(index=False, name=None)))
    frames, impacts, times = {}, None, None
    built = {t: run_builder(inp, box, t, snapshots=t == "T-60") for t in TIMINGS}
    df, _, snaps = built["T-60"]
    impacts, times = impact_timeline(inp, snaps, box_coefficients(df)), [s[0] for s in snaps]
    for t, (df, b, _) in built.items():
        frames[t] = assemble(add_impact(df, b.lineups, times, impacts), inp)
        print(t, frames[t].shape, "impact NaN:", int(frames[t][[f"pi_{c}_now_diff" for c in CONFIGS]].isna().sum().sum()))
    pd.to_pickle({"frames": frames, "last_impacts": impacts[-1]}, FRAMES)


# ---------------- 訓練 / 評測 ---------------- #

def prepare(full: pd.DataFrame, season: str):
    tr0, te0 = full[full["season"] < season], full[full["season"] == season]
    params = tm.fit_all_blends(tr0)
    if tr0["season"].nunique() == 1:            # 沒有「有上季資料」的訓練列 → 沿用只看本季的收縮
        params = {(m, mode): bp if mode == "current" else replace(params[(m, "current")], mode=mode)
                  for (m, mode), bp in params.items()}
    tr, fills = tm.add_model_columns(tm.apply_blends(tr0, params))
    te, _ = tm.add_model_columns(tm.apply_blends(te0, params), fills)
    return tr, te


def predict(tr, te, target, cols, hp) -> np.ndarray:
    y = tm.TARGETS[target][0]
    trn = tr[tr[y].notna()]
    if target == "win":
        return tm.predict(tm.fit_logistic(trn[cols], trn[y].astype(int), hp), te[cols], classifier=True)
    return tm.predict(tm.fit_ridge(trn[cols], trn[y].astype(float), hp), te[cols], classifier=False)


def pooled(folds, target, cols, hp) -> float:
    y = tm.TARGETS[target][0]
    loss = [tm.per_game_loss("log_loss" if target == "win" else "mae", predict(tr, te, target, cols, hp),
                             te[y].astype(float).values) for tr, te in folds]
    return float(np.concatenate(loss).mean())


def best_hp(folds, target, cols) -> dict:
    trials = {hp: pooled(folds, target, cols, hp) for hp in (C_GRID if target == "win" else ALPHA_GRID)}
    hp = min(trials, key=trials.get)
    return {"hp": hp, "loss": trials[hp]}


def select() -> None:
    full = pd.read_pickle(FRAMES)["frames"]["T-60"]
    folds = [prepare(full, s) for s in VAL_SEASONS]
    margin = {c or "E": best_hp(folds, "margin", feats(c)) for c in [None, *CONFIGS]}
    chosen = min(CONFIGS, key=lambda c: margin[c]["loss"])
    win = {c or "E": best_hp(folds, "win", feats(c)) for c in (None, chosen)}
    out = {"version": pi.VERSION, "config": chosen, "validation_n": int(sum(len(te) for _, te in folds)),
           "hp": {"margin": {"E": margin["E"]["hp"], "PI": margin[chosen]["hp"]},
                  "win": {"E": win["E"]["hp"], "PI": win[chosen]["hp"]}},
           "validation": {"margin": margin, "win": win}}
    SELECTED.write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))


def evaluate() -> None:
    if RESULTS.exists():
        raise SystemExit("評測已跑過一次；依規則不重跑")
    sel = json.loads(SELECTED.read_text())
    frames = pd.read_pickle(FRAMES)["frames"]
    out, rows = {}, []
    for t in TIMINGS:
        for season in EVAL_SEASONS:
            tr, te = prepare(frames[t], season)
            for target in ("win", "margin"):
                for name, cfg in (("E", None), ("PI", sel["config"])):
                    pred = predict(tr, te, target, feats(cfg), sel["hp"][target][name])
                    rows.append(pd.DataFrame({
                        "timing": t, "season": season, "target": target, "model": name, "game_id": te["game_id"].values,
                        "pred": pred, "y": te[tm.TARGETS[target][0]].astype(float).values,
                        "min_gp": te["min_gp"].values, "et_day": te["et_day"].values,
                        "star_out": te[["home_inj_top3_absent_w", "away_inj_top3_absent_w"]].max(axis=1).values}))
    p = pd.concat(rows, ignore_index=True)
    p.to_csv(PREDS, index=False)

    def cmp(d, target, metric):
        w = d.pivot(index=["season", "game_id", "et_day", "y"], columns="model", values="pred").reset_index()
        w = w[w["y"].notna()]
        return {"n": len(w), **tm.paired_bootstrap(tm.per_game_loss(metric, w["PI"], w["y"]),
                                                   tm.per_game_loss(metric, w["E"], w["y"]), w["et_day"].values)}

    for t in TIMINGS:
        for target, metric in (("win", "log_loss"), ("margin", "mae")):
            d = p[(p["timing"] == t) & (p["target"] == target)]
            r = out.setdefault(t, {})[target] = {
                m: {k: v for k, v in score(target, g["pred"].values, g["y"].values).items() if k != "reliability"}
                for m, g in d.groupby("model")}
            r["diff"] = {"combined": cmp(d, target, metric),
                         **{s: cmp(d[d["season"] == s], target, metric) for s in EVAL_SEASONS},
                         "first10": cmp(d[d["min_gp"] < 10], target, metric),
                         "star_out": cmp(d[d["star_out"] >= 0.5], target, metric)}
    RESULTS.write_text(json.dumps({"selected": sel["config"], "results": out}, indent=1))
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    {"features": make_features, "select": select, "evaluate": evaluate}[sys.argv[1]]()
