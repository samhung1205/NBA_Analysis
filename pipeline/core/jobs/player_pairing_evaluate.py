"""
player-pairing-v1 離線評估（規則見 docs/player-pairing-2026-12-25.md；不寫資料庫、不進 production）
------------------------------------------------------------
    python -m core.jobs.player_pairing_evaluate ids         # 唯讀匯出賽事、球員、球隊編號對照（一次）
    python -m core.jobs.player_pairing_evaluate fetch       # 逐比賽日讀官方五人同場紀錄，可中斷後續傳
    python -m core.jobs.player_pairing_evaluate reconcile   # 分鐘與正負分對帳
    python -m core.jobs.player_pairing_evaluate features    # 搭配值與熟悉度
    python -m core.jobs.player_pairing_evaluate select      # 2022-23、2023-24 驗證 → 凍結設定
    python -m core.jobs.player_pairing_evaluate evaluate    # 通過門檻才跑；2024-25、2025-26 只跑一次
"""
from __future__ import annotations

import json
import random
import sys
import time

import numpy as np
import pandas as pd

from ..models import player_pairing as pp
from ..models import temporal_model as tm
from ..timeutil import ensure_utc
from . import c5c_inputs
from . import player_impact_evaluate as pe
from .c5c_evaluate import EVAL_SEASONS, score

ART = c5c_inputs.CACHE.parent
RAW = ART / "lineups"
IDS = ART / "player_pairing_ids.json"
SEASON_TYPES = {"002": "Regular Season", "004": "Playoffs", "005": "PlayIn"}   # 盃賽冠軍戰（006）沒有對應類型，視為未知
MAX_FAILURES = 5
STATE = ART / "player_pairing_state.pkl"          # 預計上場與每週影響力（沿用 player-impact-v1 的算法）
FEATURES = ART / "player_pairing_features.pkl"
SELECTED = ART / "player_pairing_selected.json"
RESULTS = ART / "player_pairing_results.json"
PREDS = ART / "player_pairing_eval_predictions.csv.gz"

IMPACT = "combo_l30_h400"
PI = pe.feats(IMPACT)
MIN_USABLE = 0.95
CANDIDATES = {"pair_k200": ["pair_k200"], "pair_k800": ["pair_k800"], "fam": ["fam"],
              "both_k200": ["pair_k200", "fam"], "both_k800": ["pair_k800", "fam"]}
MODELS = {"PI": PI, "solo": PI + ["pp_solo_diff"],
          **{n: PI + [f"pp_{c}_diff" for c in cols] for n, cols in CANDIDATES.items()}}


def export_ids() -> None:
    from ..db import cursor
    with cursor() as cur:
        cur.execute("SET TRANSACTION READ ONLY")
        cur.execute("""SELECT id, nba_game_id, season, (date_utc AT TIME ZONE 'America/New_York')::date::text AS et_date
                         FROM games WHERE season BETWEEN '2021-22' AND '2025-26' AND status = 'final' ORDER BY date_utc, id""")
        games = [dict(r) for r in cur.fetchall()]
        cur.execute("SELECT nba_player_id, id FROM players WHERE nba_player_id IS NOT NULL")
        players = {str(r["nba_player_id"]): r["id"] for r in cur.fetchall()}
        cur.execute("SELECT nba_team_id, id FROM teams WHERE nba_team_id IS NOT NULL")
        teams = {str(r["nba_team_id"]): r["id"] for r in cur.fetchall()}
    IDS.write_text(json.dumps({"games": games, "players": players, "teams": teams}))
    print(len(games), len(players), len(teams))


def fetch() -> None:
    """每個比賽日一次請求；已有檔案就略過。連續失敗即停止，不換 IP、不繞過限制。"""
    from nba_api.stats.endpoints import leaguedashlineups

    days = sorted({(g["et_date"], g["season"], SEASON_TYPES[g["nba_game_id"][:3]])
                   for g in json.loads(IDS.read_text())["games"] if g["nba_game_id"][:3] in SEASON_TYPES})
    RAW.mkdir(exist_ok=True)
    failures = done = 0
    for day, season, stype in days:
        path = RAW / f"{day}_{stype.replace(' ', '')}.json"
        if path.exists():
            continue
        y, m, d = day.split("-")
        try:
            df = leaguedashlineups.LeagueDashLineups(
                group_quantity=5, season=season, season_type_all_star=stype, timeout=30,
                date_from_nullable=f"{m}/{d}/{y}", date_to_nullable=f"{m}/{d}/{y}").get_data_frames()[0]
        except Exception as exc:  # noqa: BLE001 — 單日失敗留待下次續傳
            failures += 1
            print(day, type(exc).__name__, flush=True)
            if failures >= MAX_FAILURES:
                raise SystemExit("連續失敗，停止")
            time.sleep(20)
            continue
        failures = 0
        if len(df) >= 2000:
            raise SystemExit(f"{day} 達到單次列數上限，資料可能被截斷")
        rows = [[int(t), [int(x) for x in g.strip("-").split("-")], round(s / 3000, 4), float(p)] for t, g, s, p in
                zip(df["TEAM_ID"], df["GROUP_ID"], df["SUM_TIME_PLAYED"], df["PLUS_MINUS"])] if len(df) else []
        path.write_text(json.dumps(rows))
        done += 1
        if done % 50 == 0:
            print(day, done, flush=True)
        time.sleep(random.uniform(0.6, 1.2))
    print("完成", done, "天；共", len(list(RAW.glob("*.json"))), "/", len(days), flush=True)


# ---------------- 對帳 ---------------- #

def lineup_rows(inp) -> tuple[dict[tuple[int, int], list[pp.Row]], pd.DataFrame]:
    """(game_id, team_id) → 對得上帳的五人組合；另回傳每個隊場的對帳結果。"""
    ids = json.loads(IDS.read_text())
    players = {int(k): v for k, v in ids["players"].items()}
    teams = {int(k): v for k, v in ids["teams"].items()}
    info = {g["id"]: g for g in ids["games"]}
    raw: dict[tuple[str, int], list] = {}
    for path in RAW.glob("*.json"):
        day = path.name[:10]
        for team, five, minutes, pm in json.loads(path.read_text()):
            # 沒對到的球員給負的 NBA 編號：保留同場資訊，影響力以替補水準計
            raw.setdefault((day, teams[team]), []).append(([players.get(p, -p) for p in five], minutes, pm))
    good, report = {}, []
    for g in inp.games:
        meta = info.get(g.game_id)
        if meta is None or g.home_pts is None:
            continue
        box = sum(float(r[2] or 0.0) for r in inp.players.get(g.game_id, [])) / 10.0
        ot = max(round((box - 48.0) / 5.0), 0)
        for tid, margin in ((g.home_team_id, g.home_pts - g.away_pts), (g.away_team_id, g.away_pts - g.home_pts)):
            rows = raw.get((meta["et_date"], tid), []) if meta["nba_game_id"][:3] in SEASON_TYPES else []
            ok = pp.reconciles(rows, margin, ot)
            if ok:
                good[(g.game_id, tid)] = rows
            report.append({"game_id": g.game_id, "season": g.season, "stage": meta["nba_game_id"][:3], "ok": ok, "rows": len(rows),
                           "min_gap": sum(r[1] for r in rows) - 48 - 5 * ot, "pm_gap": sum(r[2] for r in rows) - margin})
    return good, pd.DataFrame(report)


def reconcile() -> float:
    _, r = lineup_rows(c5c_inputs.load())
    print(r.groupby(["season", "stage"])["ok"].agg(["mean", "size"]).round(4))
    bad = r[~r["ok"]]
    print("可用率", round(r["ok"].mean(), 4), "；缺資料", int((bad["rows"] == 0).sum()), "；不符", int((bad["rows"] > 0).sum()))
    print(bad[bad["rows"] > 0][["min_gap", "pm_gap"]].describe().round(2))
    return float(r["ok"].mean())


# ---------------- 特徵 ---------------- #

def state() -> dict:
    if STATE.exists():
        return pd.read_pickle(STATE)
    inp = c5c_inputs.load()
    raw = pd.read_csv(pe.BOX_CSV)
    box = dict(zip(zip(raw["game_id"], raw["player_id"]),
                   raw[[k for k in pe.pi.STATS if k != "pm"]].astype(float).itertuples(index=False, name=None)))
    out = {"lineups": {}}
    for t in pe.TIMINGS:
        df, b, snaps = pe.run_builder(inp, box, t, snapshots=t == "T-60")
        out["lineups"][t] = {g: {tid: lu["now"] for tid, lu in v.items()} for g, v in b.lineups.items()}
        if t == "T-60":
            out["times"] = [s[0] for s in snaps]
            out["impacts"] = [x[IMPACT] for x in pe.impact_timeline(inp, snaps, pe.box_coefficients(df), [IMPACT])]
    pd.to_pickle(out, STATE)
    return out


def build(inp, rows, st) -> dict[str, pd.DataFrame]:
    p = pp.Pairing()
    times = np.array([t.timestamp() for t in st["times"]])
    games = sorted(inp.games, key=lambda g: (g.game_time_utc, g.game_id))
    out: dict[str, list] = {t: [] for t in pe.TIMINGS}
    i = 0
    while i < len(games):
        j = i
        while j < len(games) and games[j].game_time_utc == games[i].game_time_utc:
            j += 1
        tip = ensure_utc(games[i].game_time_utc)
        for g in games[i:j]:
            for t in pe.TIMINGS:
                h, a = (p.features(st["lineups"][t][g.game_id][x], tip) for x in (g.home_team_id, g.away_team_id))
                out[t].append({"game_id": g.game_id, **{f"pp_{k}_diff": h[k] - a[k] for k in pp.FEATURES}})
        value = st["impacts"][int(np.searchsorted(times, tip.timestamp(), side="right")) - 1]
        for g in games[i:j]:
            units = pe.actual_units(inp, g)
            if g.home_pts is None or not units:
                continue
            home = {q: u for q, u in units.items() if u > 0}
            away = {q: -u for q, u in units.items() if u < 0}
            p.absorb(tip, rows.get((g.game_id, g.home_team_id), []), away, value, True)
            p.absorb(tip, rows.get((g.game_id, g.away_team_id), []), home, value, False)
        for g in games[i:j]:
            if g.home_pts is not None:
                p.absorb_home(float(g.home_pts - g.away_pts))
        i = j
    return {t: pd.DataFrame(v) for t, v in out.items()}


def make_features() -> None:
    inp = c5c_inputs.load()
    rows, report = lineup_rows(inp)
    if report["ok"].mean() < MIN_USABLE:
        raise SystemExit("可用率低於門檻；依規則停止")
    f = build(inp, rows, state())
    pd.to_pickle(f, FEATURES)
    x = f["T-60"].merge(pd.DataFrame([{"game_id": g.game_id, "season": g.season} for g in inp.games]), on="game_id")
    print(x.drop(columns="game_id").groupby("season").agg(["mean", "std"]).round(3).T)


def frames() -> dict[str, pd.DataFrame]:
    f = pd.read_pickle(FEATURES)
    out = {t: x.merge(f[t], on="game_id", how="left", validate="one_to_one")
           for t, x in pd.read_pickle(pe.FRAMES)["frames"].items()}
    assert not any(x[[c for c in x if c.startswith("pp_")]].isna().any().any() for x in out.values())
    return out


# ---------------- 選擇 / 評測 ---------------- #

def margin_loss(folds, cols, hp) -> dict[str, float]:
    per = [tm.per_game_loss("mae", pe.predict(tr, te, "margin", cols, hp), te["y_margin"].astype(float).values) for tr, te in folds]
    return {"all": float(np.concatenate(per).mean()), **{s: float(v.mean()) for s, v in zip(pe.VAL_SEASONS, per)}}


def select() -> None:
    full = frames()["T-60"]
    folds = [pe.prepare(full, s) for s in pe.VAL_SEASONS]
    margin = {}
    for n, cols in MODELS.items():
        hp = pe.best_hp(folds, "margin", cols)["hp"]
        margin[n] = {"hp": hp, **margin_loss(folds, cols, hp)}
        print(n, margin[n], flush=True)
    best = min(CANDIDATES, key=lambda n: margin[n]["all"])
    passed = margin[best]["all"] < margin["PI"]["all"] and margin[best]["all"] < margin["solo"]["all"] \
        and all(margin[best][s] <= margin["PI"][s] for s in pe.VAL_SEASONS)
    out = {"version": pp.VERSION, "best": best, "passed": passed, "validation_n": int(sum(len(te) for _, te in folds)),
           "validation": margin}
    if passed:
        out["hp"] = {n: {t: pe.best_hp(folds, t, MODELS[n])["hp"] for t in ("margin", "win")} for n in ("PI", best)}
    SELECTED.write_text(json.dumps(out, indent=1))
    print(json.dumps({k: v for k, v in out.items() if k != "validation"}, indent=1))


def evaluate() -> None:
    if RESULTS.exists():
        raise SystemExit("評測已跑過一次；依規則不重跑")
    sel = json.loads(SELECTED.read_text())
    if not sel["passed"]:
        raise SystemExit("沒有通過驗證門檻；依規則不使用評測季")
    best, data, rows, out = sel["best"], frames(), [], {}
    for t in pe.TIMINGS:
        for season in EVAL_SEASONS:
            tr, te = pe.prepare(data[t], season)
            for target in ("win", "margin"):
                for name in ("PI", best):
                    rows.append(pd.DataFrame({
                        "timing": t, "season": season, "target": target, "model": name, "game_id": te["game_id"].values,
                        "pred": pe.predict(tr, te, target, MODELS[name], sel["hp"][name][target]),
                        "y": te[tm.TARGETS[target][0]].astype(float).values, "et_day": te["et_day"].values}))
    p = pd.concat(rows, ignore_index=True)
    p.to_csv(PREDS, index=False)

    def cmp(d, metric):
        w = d.pivot(index=["season", "game_id", "et_day", "y"], columns="model", values="pred").reset_index()
        w = w[w["y"].notna()]
        return {"n": len(w), **tm.paired_bootstrap(tm.per_game_loss(metric, w[best], w["y"]),
                                                   tm.per_game_loss(metric, w["PI"], w["y"]), w["et_day"].values)}

    for t in pe.TIMINGS:
        for target, metric in (("win", "log_loss"), ("margin", "mae")):
            d = p[(p["timing"] == t) & (p["target"] == target)]
            r = out.setdefault(t, {})[target] = {
                m: {k: v for k, v in score(target, g["pred"].values, g["y"].values).items() if k != "reliability"}
                for m, g in d.groupby("model")}
            r["diff"] = {"combined": cmp(d, metric), **{s: cmp(d[d["season"] == s], metric) for s in EVAL_SEASONS}}
    RESULTS.write_text(json.dumps({"selected": best, "results": out}, indent=1))
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    {"ids": export_ids, "fetch": fetch, "reconcile": reconcile, "features": make_features,
     "select": select, "evaluate": evaluate}[sys.argv[1]]()
