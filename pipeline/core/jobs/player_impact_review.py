"""
player-impact-v1 本季回顧（規則見 docs/player-impact-season-review-2026-12-22.md；只讀 DB、不寫入）
------------------------------------------------------------
    python -m core.jobs.player_impact_review fetch      # 唯讀匯出本季輸入與當時的正式預測
    python -m core.jobs.player_impact_review replay     # 重播特徵（訓練用 + 各時點 as-of）
    python -m core.jobs.player_impact_review check      # 重訓現行特徵組，與存下的正式預測核對（不讀賽果成績）
    python -m core.jobs.player_impact_review compare    # 候選與正式預測比較，只跑一次
"""
from __future__ import annotations

import json
import pickle
import sys
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from ..injury_asof import InjuryIndex, load_index
from ..models import elo_state
from ..models import player_impact as pi
from ..models import temporal_features as tf
from ..models import temporal_model as tm
from ..production import features as pf
from ..production import spec
from ..production.impact_shadow import RESULT_LAG, WHENS, pick_baseline
from ..timeutil import ensure_utc, parse_utc
from . import c5c_inputs
from . import player_impact_evaluate as pe

SEASON = "2026-27"
SEASON_START = datetime.fromisoformat("2026-09-25T00:00:00+00:00")
SEASON_INPUT = pe.ART / "player_impact_review_inputs.pkl"
FRAMES = pe.ART / "player_impact_review_frames.pkl"
RESULTS = pe.ART / "player_impact_review_results.json"
PREDS = pe.ART / "player_impact_review_predictions.csv.gz"


def fetch() -> None:
    from ..db import cursor
    from ..production.inputs import _load_history_base
    with cursor() as cur:
        cur.execute("SELECT now() AS t")
        now = ensure_utc(cur.fetchone()["t"])
        games, stages, derived, players = _load_history_base(cur, now, since=SEASON_START)
        index = load_index(cur, since=SEASON_START, until=now)
        cols = ", ".join(f"s.{k}" for k in pi.STATS if k != "pm")
        cur.execute(f"""SELECT s.game_id, s.player_id, {cols} FROM player_game_stats s JOIN games g ON g.id = s.game_id
                         WHERE g.status = 'final' AND g.date_utc >= %s AND g.date_utc < %s""", (SEASON_START, now))
        box = {(r["game_id"], r["player_id"]): tuple(float(r[k] or 0) for k in pi.STATS if k != "pm") for r in cur.fetchall()}
        cur.execute("""SELECT p.id, p.game_id, p.created_at, p.home_win_prob, p.pred_margin,
                              p.features_json->>'profile' AS profile, p.features_json->>'artifact_version' AS artifact,
                              p.features_json->>'training_cutoff_utc' AS cutoff, p.features_json->>'prediction_as_of_utc' AS as_of
                         FROM predictions p JOIN games g ON g.id = p.game_id
                        WHERE p.model_version = %s AND g.status = 'final' AND g.date_utc >= %s""",
                    (spec.MODEL_VERSION, SEASON_START))
        preds = [dict(r) for r in cur.fetchall()]
    with SEASON_INPUT.open("wb") as f:
        pickle.dump(dict(now=now, games=games, stages=stages, derived=derived, players=players, index=index, box=box,
                         preds=preds), f)
    print(f"games={len(games)} box={len(box)} reports={len(index.snapshots)} predictions={len(preds)}")


def load_all():
    old = c5c_inputs.load()
    with SEASON_INPUT.open("rb") as f:
        new = pickle.load(f)
    games = [g for g in old.games if g.season < SEASON] + [g for g in new["games"] if g.season == SEASON]
    stage = dict(zip(old.phase_c["game_id"], old.phase_c["season_stage"]))
    stages = {g.game_id: new["stages"].get(g.game_id) or stage.get(g.game_id, "playin") for g in games}
    first = new["index"].snapshots[0].report_time_utc
    snaps = [s for s in old.injury_index.snapshots if s.report_time_utc < first] + list(new["index"].snapshots)
    hist = pf.HistoryInputs(games, stages, {**old.derived, **new["derived"]}, {**old.players, **new["players"]},
                            InjuryIndex(snaps), new["now"])
    raw = pd.read_csv(pe.BOX_CSV)
    box = dict(zip(zip(raw["game_id"], raw["player_id"]),
                   raw[[k for k in pi.STATS if k != "pm"]].astype(float).itertuples(index=False, name=None)))
    return hist, {**box, **new["box"]}, new["preds"]


def replay_asof(hist, box, as_of: dict[int, datetime]):
    """本季比賽在各自的 as_of 算特徵；結果在開賽 3 小時後才併入。"""
    b = pi.ImpactBuilder(hist.derived, hist.players, hist.injury_index, tf.make_cutoff("T-60"), box=box)
    events = []
    for g in hist.games:
        tip = ensure_utc(g.game_time_utc)
        events.append((as_of.get(g.game_id, tip - timedelta(minutes=60)), 1, g.game_id, g))
        events.append((tip + RESULT_LAG, 0, g.game_id, g))
    rows = []
    for at, kind, _, g in sorted(events, key=lambda e: e[:3]):
        if kind == 0:
            b.absorb(g)
            continue
        row = b.features(g, cutoff=at)
        if g.game_id in as_of:
            for side in ("home", "away"):
                last = row[f"{side}_asof_game_utc"]
                if last is not None and last + RESULT_LAG > at:
                    raise tf.LeakageError(f"game_id={g.game_id} 用到 as_of 時尚未結束的比賽")
            rows.append({**row, "as_of": at})
    df = pd.DataFrame(rows).sort_values(["game_time_utc", "game_id"]).reset_index(drop=True)
    tf.assert_no_leakage(df)
    return df, b.lineups


def replay() -> None:
    hist, box, preds = load_all()
    by_game: dict[int, list[dict]] = {}
    for p in preds:
        by_game.setdefault(p["game_id"], []).append(p)
    games = {g.game_id: g for g in hist.games}
    _, elo_before = elo_state.replay(hist.games)
    pc, elo = pf.phase_c_frame(hist, elo_before), pf.elo_frame(elo_before)

    def final(df):
        return pf.side_targets(pf.model_frame(df, pc, elo), games, hist.derived)

    built = {t: pe.run_builder(hist, box, t, snapshots=t == "T-60") for t in pe.TIMINGS}
    base, _, snaps = built["T-60"]
    impacts, times = pe.impact_timeline(hist, snaps, pe.box_coefficients(base)), [s[0] for s in snaps]
    train = {t: final(pe.add_impact(df, b.lineups, times, impacts)) for t, (df, b, _) in built.items()}
    test, chosen = {}, {}
    for when in WHENS:
        picked = {gid: b for gid, rows in by_game.items() if gid in games
                  and (b := pick_baseline(rows, games[gid].game_time_utc, when))}
        df, lineups = replay_asof(hist, box, {gid: parse_utc(b["as_of"]) for gid, b in picked.items()})
        # 球員影響力以 as_of（不是開賽時間）選週更新
        timed = pe.add_impact(df.assign(game_time_utc=df["as_of"]), lineups, times, impacts)
        test[when] = final(timed.assign(game_time_utc=df["game_time_utc"]))
        chosen[when] = picked
        print(when, len(test[when]), "場；本季", sum(g.season == SEASON for g in hist.games), "場")
    pd.to_pickle({"train": train, "test": test, "baseline": chosen}, FRAMES)


def refit_predictions(data, when: str, models: dict[str, dict]) -> pd.DataFrame:
    """依每筆正式預測的 artifact 分組，用相同截止時間重訓。models：{名稱: {win/margin: (特徵, 超參數)}}"""
    te_all, base = data["test"][when], data["baseline"][when]
    keys = te_all["game_id"].map(lambda g: (base[g]["artifact"], base[g]["cutoff"], base[g]["profile"]))
    out = []
    for key in sorted(set(keys)):
        _, cutoff, profile = key
        frame = data["train"]["early" if profile == "early" else "T-60"]
        limit = parse_utc(cutoff) - spec.TRAINING_GAME_BUFFER
        tr0, te0 = frame[pd.to_datetime(frame["game_time_utc"], utc=True) < limit], te_all[(keys == key).values]
        params = tm.fit_all_blends(tr0)
        tr, fills = tm.add_model_columns(tm.apply_blends(tr0, params))
        te, _ = tm.add_model_columns(tm.apply_blends(te0, params), fills)
        r = pd.DataFrame({"game_id": te["game_id"].values, "et_day": tm.et_day(te["game_time_utc"]),
                          "min_gp": te[["home_gp", "away_gp"]].min(axis=1).values,
                          "star_out": te[["home_inj_top3_absent_w", "away_inj_top3_absent_w"]].max(axis=1).values})
        r["formal_win"] = [float(base[g]["home_win_prob"]) for g in r["game_id"]]
        r["formal_margin"] = [float(base[g]["pred_margin"]) for g in r["game_id"]]
        for name, cfg in models.items():
            for target, (cols, hp) in cfg.items():
                r[f"{name}_{target}"] = pe.predict(tr, te, target, cols, hp)
        out.append(r)
    return pd.concat(out, ignore_index=True)


def current_model() -> dict:
    return {t: (pe.BASE, spec.PRODUCTION_SPEC[t]["hp"]) for t in ("win", "margin")}


def check() -> bool:
    data, ok = pd.read_pickle(FRAMES), True
    for when in WHENS:
        r = refit_predictions(data, when, {"E": current_model()})
        dm, dp = (r["E_margin"] - r["formal_margin"]).abs(), (r["E_win"] - r["formal_win"]).abs()
        ok &= bool(dm.mean() < 0.3 and dp.mean() < 0.01)
        print(when, f"n={len(r)} 分差平均差 {dm.mean():.3f}（最大 {dm.max():.2f}） 主勝率平均差 {dp.mean():.4f}（最大 {dp.max():.3f}）")
    print("重算核對通過" if ok else "重算核對未通過")
    return ok


def compare() -> None:
    if RESULTS.exists():
        raise SystemExit("比較已跑過一次；依規則不重跑")
    if not check():
        raise SystemExit("重算核對未通過，不比較候選")
    data, sel = pd.read_pickle(FRAMES), json.loads(pe.SELECTED.read_text())
    cand = {t: (pe.feats(sel["config"]), sel["hp"][t]["PI"]) for t in ("win", "margin")}
    out, saved = {}, []
    for when in WHENS:
        r = refit_predictions(data, when, {"PI": cand, "E": current_model()})
        y = data["test"][when].set_index("game_id")["y_margin"].astype(float)
        r["y_margin"] = r["game_id"].map(y)
        r["y_win"] = (r["y_margin"] > 0).astype(float)
        saved.append(r.assign(when=when))
        res = out[when] = {"n": len(r)}
        for target, metric in (("margin", "mae"), ("win", "log_loss")):
            loss = {m: tm.per_game_loss(metric, r[f"{m}_{target}"], r[f"y_{target}"]) for m in ("formal", "PI", "E")}
            masks = {"all": np.ones(len(r), bool), "first10": (r["min_gp"] < 10).values, "star_out": (r["star_out"] >= 0.5).values}
            res[metric] = {m: float(np.mean(v)) for m, v in loss.items()}
            res[metric]["diff"] = {k: {"n": int(m.sum()), **tm.paired_bootstrap(np.asarray(loss["PI"])[m], np.asarray(loss["formal"])[m],
                                                                              r["et_day"].values[m])} for k, m in masks.items()}
        res["accuracy"] = {m: float(((r[f"{m}_win"] > 0.5) == (r["y_win"] == 1)).mean()) for m in ("formal", "PI", "E")}
    pd.concat(saved).to_csv(PREDS, index=False)
    worse = all(out[w][m]["PI"] > out[w][m]["formal"] for w in WHENS for m in ("mae", "log_loss"))
    RESULTS.write_text(json.dumps({"config": sel["config"], "stop": worse, "results": out}, indent=1))
    print(json.dumps({"stop": worse, **out}, indent=1))


if __name__ == "__main__":
    {"fetch": fetch, "replay": replay, "check": check, "compare": compare}[sys.argv[1]]()
