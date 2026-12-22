"""
player-impact-shadow-v1：球員實力並行預測（規則見 docs/player-impact-shadow-design-2026-12-22.md）
------------------------------------------------------------
凍結的 combo_l30_h400 與正式 ml-v2.0 同時預測新比賽。只寫 0014 影子表，不寫 predictions，所以定價與決策讀不到。

    train     正式模型每出一個新版本，用相同截止時間訓練一份候選，存 artifact 目錄（不進資料庫）
    capture   台灣 22:00（evening）與開賽前 75~60 分鐘（T-60）；對照當時最新的正式預測，用相同資料截止時間；錯過不補
    summary   與正式模型的成對比較；只提供檢視條件，不自動換模型
"""
from __future__ import annotations

import json
import logging
import math
import os
from dataclasses import replace
from datetime import date, datetime, time, timedelta
from pathlib import Path
from uuid import uuid4

from ..timeutil import ET, TPE, ensure_utc, now_utc, parse_utc, tpe_date
from . import spec

log = logging.getLogger(__name__)

VERSION = "player-impact-shadow-v1"
CONFIG = "combo_l30_h400"
WHENS = ("evening", "T-60")
RESULT_LAG = timedelta(hours=3)                 # 開賽 3 小時後才視為結果已知
EVENING_GRACE = timedelta(minutes=15)
MAX_DB_BYTES = 470_000_000                      # 達到就停止寫入（專案額度 500 MB）
MAX_TRAIN_ATTEMPTS = 3
KEEP_CANDIDATES = 4
SPEC = {"version": VERSION, "model": "player-impact-v1", "config": CONFIG,
        "hp": {"win": 0.01, "margin": 300.0}, "baseline_model_version": spec.MODEL_VERSION,
        "training": "same cutoff as each production artifact", "inputs": "same as-of as the paired formal prediction",
        "primary_metrics": ["paired margin MAE", "paired win log loss"], "review_min_pairs": 400,
        "max_margin_mae_ci_upper": 0.10, "max_missing_rate": 0.05, "automatic_promotion": False}
HEARTBEAT = dict(source_key="impact_shadow", display_name="球員實力並行預測", category="model",
                 expected_interval_min=24 * 60)


def enabled() -> bool:
    return os.getenv("PLAYER_IMPACT_SHADOW_ENABLED", "").lower() in ("1", "true")


def experiment(when: str) -> str:
    return f"{VERSION}/{when}"


# ------------------------------------------------------------------ #
# 時點與對照                                                            #
# ------------------------------------------------------------------ #

def decision_time(tip: datetime, when: str) -> datetime:
    tip = ensure_utc(tip)
    if when == "T-60":
        return tip - timedelta(minutes=60)
    return ensure_utc(datetime.combine(tpe_date(tip) - timedelta(days=1), time(22, 0), tzinfo=TPE))


def pick_baseline(rows: list[dict], tip: datetime, when: str) -> dict | None:
    """決策時點當時已存在的最新一筆正式預測。"""
    at = decision_time(tip, when)
    ok = [r for r in rows if ensure_utc(r["created_at"]) <= at and parse_utc(r["as_of"]) <= at]
    return max(ok, key=lambda r: (ensure_utc(r["created_at"]), r["id"])) if ok else None


def capture_window(now: datetime, when: str) -> tuple[datetime, datetime] | None:
    """現在可以擷取的開賽時間範圍 [起, 迄)；不在時窗內 → None。"""
    now = ensure_utc(now)
    if when == "T-60":
        return now + timedelta(minutes=60), now + timedelta(minutes=75)
    start = datetime.combine(tpe_date(now), time(22, 0), tzinfo=TPE)
    if not start <= now <= start + EVENING_GRACE:
        return None
    day = datetime.combine(tpe_date(now) + timedelta(days=1), time(0, 0), tzinfo=TPE)
    return ensure_utc(day), ensure_utc(day + timedelta(days=1))


# ------------------------------------------------------------------ #
# 個人數據（依週快取在磁碟，只重抓有變動的週）                              #
# ------------------------------------------------------------------ #

def _box_query(as_of, since=None, *, fingerprints=False):
    from ..models.player_impact import STATS
    key = ("date_trunc('week', g.date_utc AT TIME ZONE 'UTC')::date AS bucket, ARRAY[s.game_id, s.player_id] AS sort_id, "
           if fingerprints else "")
    cols = ", ".join(f"s.{k}" for k in STATS if k != "pm")
    bound = " AND g.date_utc >= %s" if since is not None else ""
    return (f"SELECT {key}s.game_id, s.player_id, {cols} FROM player_game_stats s JOIN games g ON g.id = s.game_id"
            f" WHERE g.status = 'final' AND s.min > 0 AND g.date_utc < %s{bound}",
            (as_of, since) if since is not None else (as_of,))


def load_box(cur, as_of: datetime, directory) -> dict[tuple[int, int], tuple]:
    from ..models.player_impact import STATS
    from ..timeutil import UTC
    from .input_cache import load_partitions
    names = [k for k in STATS if k != "pm"]

    def fetch(bucket):
        start = datetime.combine(date.fromisoformat(bucket), time(0, 0), tzinfo=UTC)
        cur.execute(*_box_query(min(as_of, start + timedelta(days=7)), start))
        return [[r["game_id"], r["player_id"], *(float(r[k] or 0) for k in names)] for r in cur.fetchall()]

    parts = load_partitions(cur, directory, "impact-box", [_box_query(as_of, fingerprints=True)], fetch,
                            lambda rows: rows, lambda rows: rows)
    return {(r[0], r[1]): tuple(r[2:]) for rows in parts for r in rows}


# ------------------------------------------------------------------ #
# 訓練                                                                 #
# ------------------------------------------------------------------ #

def _root(root=None) -> Path:
    """與 artifact.artifact_root 相同；排程主行程每小時會用到，所以不匯入會載入 sklearn 的 artifact 模組。"""
    default = Path(__file__).resolve().parents[2] / "artifacts" / "production"
    return Path(root or os.environ.get("MODEL_ARTIFACT_DIR") or default)


def candidate_path(artifact_version: str, root=None) -> Path:
    from importlib.metadata import version
    return _root(root) / "player-impact" / f"{artifact_version}.sk{version('scikit-learn')}.joblib"


def current_artifact(root=None) -> str | None:
    try:
        return json.loads((_root(root) / "CURRENT.json").read_text())["artifact_version"]
    except (OSError, ValueError, KeyError):
        return None


def fit_candidate(history, box: dict, cutoff: datetime, artifact_version: str) -> dict:
    """history 必須已截在 cutoff − 4 小時之前（與正式重訓相同）。"""
    import numpy as np

    from ..jobs import player_impact_evaluate as pe
    from ..models import elo_state
    from ..models import temporal_model as tm
    from . import features as pf

    limit = ensure_utc(cutoff) - spec.TRAINING_GAME_BUFFER
    if any(ensure_utc(g.game_time_utc) >= limit for g in history.games):
        raise ValueError("訓練資料含開賽不早於 cutoff − buffer 的比賽")
    # 兩個時點依序處理並釋放：Railway 上限 2 GB，不同時保留兩份中間資料
    df, b, snaps = pe.run_builder(history, box, spec.PROFILES["final"], snapshots=True)
    snaps.append(pe.impact_snapshot(b, limit))              # 最後一點 = 之後一週預測用的影響力
    impacts, times = pe.impact_timeline(history, snaps, pe.box_coefficients(df), [CONFIG]), [s[0] for s in snaps]
    _, elo_before = elo_state.replay(history.games)
    pc, elo = pf.phase_c_frame(history, elo_before), pf.elo_frame(elo_before)
    games, cols, profiles = {g.game_id: g for g in history.games}, pe.feats(CONFIG), {}
    del snaps
    for name in ("final", *(p for p in spec.PROFILES if p != "final")):
        if name != "final":
            del df, b, frame, fin
            df, b, _ = pe.run_builder(history, box, spec.PROFILES[name], snapshots=False)
        frame = pf.side_targets(pf.model_frame(pe.add_impact(df, b.lineups, times, impacts, [CONFIG]), pc, elo),
                                games, history.derived)
        params = tm.fit_all_blends(frame)
        fin, fills = tm.add_model_columns(tm.apply_blends(frame, params))
        y_win, y_margin = fin["y_home_win"].astype(int), fin["y_margin"].astype(float)
        win, margin = tm.fit_logistic(fin[cols], y_win, SPEC["hp"]["win"]), tm.fit_ridge(fin[cols], y_margin, SPEC["hp"]["margin"])
        ll = tm.per_game_loss("log_loss", tm.predict(win, fin[cols], classifier=True), y_win.astype(float)).mean()
        mae = np.abs(tm.predict(margin, fin[cols], classifier=False) - y_margin).mean()
        if not (ll < math.log(2) and mae < np.abs(y_margin - y_margin.mean()).mean()):
            raise ValueError(f"{name} 候選模型未通過檢查")
        profiles[name] = {"blend": params, "fills": fills, "calibrator": b.calib.to_state(), "win": win, "margin": margin,
                          "listed": {gid: {t: sorted(p) for t, p in by.items() if p} for gid, by in b.listed.items()}}
    return {"spec": SPEC, "artifact_version": artifact_version, "training_cutoff_utc": ensure_utc(cutoff).isoformat(),
            "limit": limit, "n_games": len(history.games), "impact": impacts[-1][CONFIG], "profiles": profiles}


def train(root=None) -> dict:
    """目前正式版本還沒有對應候選時才訓練；同一版本最多試三次。"""
    import joblib

    from ..db import cursor
    from .artifact import load_version
    from .inputs import load_history

    version = current_artifact(root)
    if version is None:
        return {"status": "NO_ARTIFACT"}
    path = candidate_path(version, root)
    if path.exists():
        return {"status": "CURRENT", "artifact_version": version}
    path.parent.mkdir(parents=True, exist_ok=True)
    tries = path.with_suffix(".attempts")
    n = int(tries.read_text()) if tries.exists() else 0
    if n >= MAX_TRAIN_ATTEMPTS:
        return {"status": "GAVE_UP", "artifact_version": version}
    tries.write_text(str(n + 1))
    cutoff = parse_utc(load_version(version, root).bundle["training_cutoff_utc"])
    limit, cache = cutoff - spec.TRAINING_GAME_BUFFER, _root(root) / ".runtime-cache" / "history"
    with cursor() as cur:
        history = load_history(cur, limit, full_injuries=True, cache_dir=cache).before(limit)
        box = load_box(cur, limit, cache)
    cand = fit_candidate(history, box, cutoff, version)
    tmp = path.with_suffix(".tmp")
    joblib.dump(cand, tmp, compress=3)
    os.replace(tmp, path)
    tries.unlink(missing_ok=True)
    old = sorted(path.parent.glob("*.joblib"), key=lambda p: p.stat().st_mtime)[:-KEEP_CANDIDATES]
    for p in old:
        p.unlink(missing_ok=True)
    return {"status": "TRAINED", "artifact_version": version, "n_games": cand["n_games"], "bytes": path.stat().st_size}


# ------------------------------------------------------------------ #
# 預測                                                                 #
# ------------------------------------------------------------------ #

def predict(cand: dict, profile: str, history, box: dict, upcoming: list, pending: list, as_of: datetime) -> dict[int, dict]:
    """{game_id: {p, m, now, lost}}。只用 as_of 三小時以前開賽的結果；傷病報告嚴格早於 as_of。"""
    from ..injury_asof import team_state_asof
    from ..jobs import player_impact_evaluate as pe
    from ..models import player_impact as pi
    from ..models import temporal_features as tf
    from ..models import temporal_model as tm
    from ..models.elo_state import EloState
    from ..timeutil import et_date
    from . import features as pf

    as_of, prof = ensure_utc(as_of), cand["profiles"][profile]
    known = sorted((g for g in history.games if ensure_utc(g.game_time_utc) < as_of - RESULT_LAG),
                   key=lambda g: (g.game_time_utc, g.game_id))
    if cand["limit"] > as_of:
        raise tf.LeakageError("候選模型的訓練資料晚於預測時間")
    ids = {g.game_id for g in known}
    targets = {g.game_id for g in upcoming}
    pending = [g for g in pending if g.game_id not in ids] + [
        pf.ScheduledGame(g.game_id, g.season, history.stages.get(g.game_id, "regular"), g.game_time_utc, g.home_team_id,
                         g.away_team_id, g.home_abbr, g.away_abbr) for g in history.games
        if g.game_id not in ids and g.game_id not in targets]
    cutoff_of = tf.make_cutoff(spec.PROFILES[profile])
    calib = tf.InjuryCalibrator.from_state(prof["calibrator"])
    b = pi.ImpactBuilder(history.derived, history.players, history.injury_index, cutoff_of, box=box, calibrator=calib)
    pc, elo = pf.PhaseCState(), EloState()
    for g in known:
        if g.game_id in prof["listed"]:
            b.listed[g.game_id] = {t: set(p) for t, p in prof["listed"][g.game_id].items()}
        else:                                               # 訓練之後才打的比賽：由保存的報告重建當時名單
            tip = ensure_utc(g.game_time_utc)
            for tid, abbr in ((g.home_team_id, g.home_abbr), (g.away_team_id, g.away_abbr)):
                b.listed[g.game_id][tid] = pi.ruled_out(team_state_asof(
                    history.injury_index, team_abbr=abbr, game_date=et_date(tip), cutoff_utc=cutoff_of(tip)))
        b.absorb(g)
        pc.absorb(g, history.stages.get(g.game_id, "regular"))
        elo.absorb(g.home_team_id, g.away_team_id, g.season, g.home_pts, g.away_pts)
    ctx = pf.UpcomingContext(b, pc, elo, ensure_utc(known[-1].game_time_utc) if known else None, len(known))
    frame = pf.upcoming_rows(ctx, upcoming, as_of, calib, pending)
    frame = pe.add_impact(frame, b.lineups, [cand["limit"]], [{CONFIG: cand["impact"]}], [CONFIG])
    fin, cols = pf.finalize(frame, prof["blend"], prof["fills"]), pe.feats(CONFIG)
    win, margin = tm.predict(prof["win"], fin[cols], classifier=True), tm.predict(prof["margin"], fin[cols], classifier=False)
    out = {int(gid): {"p": round(float(p), 5), "m": round(float(m), 3), "now": round(float(now), 3), "lost": round(float(lost), 3)}
           for gid, p, m, now, lost in zip(fin["game_id"], win, margin, fin[cols[-2]], fin[cols[-1]])}
    if not all(math.isfinite(v) for r in out.values() for v in r.values()):
        raise ValueError("候選預測不是有限值")
    return out


# ------------------------------------------------------------------ #
# 擷取                                                                 #
# ------------------------------------------------------------------ #

_DUE = """SELECT g.id, g.date_utc FROM games g WHERE g.status = 'scheduled' AND g.season_stage = ANY(%s)
          AND g.date_utc >= %s AND g.date_utc < %s AND NOT EXISTS (SELECT 1 FROM model_shadow_predictions p
              WHERE p.game_id = g.id AND p.experiment_version = %s) ORDER BY g.date_utc, g.id"""


def _due(cur, when: str, now: datetime) -> list[dict]:
    window = capture_window(now, when)
    if window is None:
        return []
    cur.execute(_DUE, (list(spec.HISTORY_STAGES), *window, experiment(when)))
    return cur.fetchall()


def _baselines(cur, games: list[dict], when: str) -> dict[int, dict]:
    cur.execute("""SELECT id, game_id, created_at, features_json->>'profile' AS profile,
                          features_json->>'artifact_version' AS artifact, features_json->>'prediction_as_of_utc' AS as_of
                     FROM predictions WHERE game_id = ANY(%s) AND model_version = %s""",
                ([g["id"] for g in games], spec.MODEL_VERSION))
    rows = [r for r in cur.fetchall() if r["as_of"] and r["artifact"] and r["profile"] in spec.PROFILES
            and (when == "evening" or r["profile"] == "final")]
    picked = {g["id"]: pick_baseline([r for r in rows if r["game_id"] == g["id"]], g["date_utc"], when) for g in games}
    return {k: v for k, v in picked.items() if v}


def _store(when: str, game: dict, baseline: dict, cand: dict, row: dict) -> int:
    """以資料庫時間再核對一次時窗；同一場同一時點只會有一筆。"""
    from ..db import transaction
    from .shadow import dumps
    version, tip = experiment(when), ensure_utc(game["date_utc"])
    latest = decision_time(tip, when) + (EVENING_GRACE if when == "evening" else timedelta(0))
    with transaction() as cur:
        cur.execute("INSERT INTO model_shadow_experiments VALUES (%s, clock_timestamp(), %s) ON CONFLICT DO NOTHING",
                    (version, dumps({**SPEC, "when": when})))
        cur.execute("SELECT spec_json FROM model_shadow_experiments WHERE version = %s", (version,))
        if json.loads(cur.fetchone()["spec_json"]) != {**SPEC, "when": when}:
            raise ValueError("規格已改變；必須使用新的實驗版本")
        cur.execute("""INSERT INTO model_shadow_states VALUES (%s, %s, %s, clock_timestamp(), %s)
                       ON CONFLICT (experiment_version, period_key) DO NOTHING""",
                    (str(uuid4()), version, cand["artifact_version"],
                     dumps({"training_cutoff_utc": cand["training_cutoff_utc"], "n_games": cand["n_games"]})))
        cur.execute("SELECT id FROM model_shadow_states WHERE experiment_version = %s AND period_key = %s",
                    (version, cand["artifact_version"]))
        state = cur.fetchone()["id"]
        cur.execute("""INSERT INTO model_shadow_predictions
                       SELECT %s, %s, g.id, %s, %s, g.date_utc, clock_timestamp(), %s FROM games g
                        WHERE g.id = %s AND g.date_utc = %s AND g.status = 'scheduled'
                          AND clock_timestamp() BETWEEN %s AND %s
                       ON CONFLICT (experiment_version, game_id) DO NOTHING""",
                    (str(uuid4()), version, baseline["id"], state, dumps(row), game["id"], tip,
                     decision_time(tip, when) - (timedelta(0) if when == "evening" else timedelta(minutes=15)), latest))
        return cur.rowcount


def db_bytes(cur) -> int:
    cur.execute("SELECT pg_database_size(current_database()) AS n")
    return cur.fetchone()["n"]


def capture(root=None) -> dict:
    import joblib

    from ..db import cursor
    from .inputs import INJURY_LOOKBACK, load_history, load_pending, load_upcoming

    out = {"status": "ok", "captured": 0, "skipped": {}}
    with cursor() as cur:
        cur.execute("SELECT clock_timestamp() AS now")
        now = ensure_utc(cur.fetchone()["now"])
        todo = [(when, g) for when in WHENS for g in _due(cur, when, now)]
        if not todo:
            return out
        if db_bytes(cur) >= MAX_DB_BYTES:
            return {**out, "status": "DB_LIMIT"}
        base = {when: _baselines(cur, [g for w, g in todo if w == when], when) for when in WHENS}
    groups: dict[tuple, list] = {}
    for when, g in todo:
        b = base[when].get(g["id"])
        if b is None or not candidate_path(b["artifact"], root).exists():
            out["skipped"][f"{when}:{g['id']}"] = "no_baseline" if b is None else "no_candidate"
            continue
        groups.setdefault((b["artifact"], b["profile"], ensure_utc(parse_utc(b["as_of"]))), []).append((when, g, b))
    if not groups:
        return {**out, "status": "WAITING"}
    cands = {a: joblib.load(candidate_path(a, root)) for a in {k[0] for k in groups}}
    last, cache = max(k[2] for k in groups), _root(root) / ".runtime-cache" / "history"
    with cursor() as cur:
        history = load_history(cur, last, cache_dir=cache,
                               injury_since=min(c["limit"] for c in cands.values()) - INJURY_LOOKBACK)
        box = load_box(cur, last, cache)
        until = max(ensure_utc(g["date_utc"]) for _, g in todo) + timedelta(seconds=1)
        upcoming = {g.game_id: g for g in load_upcoming(cur, now, until)}
        pending = load_pending(cur, min(k[2] for k in groups), until)
    for (artifact, profile, as_of), items in groups.items():
        if cands[artifact]["spec"] != SPEC:
            raise ValueError("候選模型的規格與目前程式不同")
        rows = predict(cands[artifact], profile, history, box,
                       [upcoming[i] for i in sorted({g["id"] for _, g, _ in items}) if i in upcoming], pending, as_of)
        for when, g, b in items:
            if g["id"] in rows:
                out["captured"] += _store(when, g, b, cands[artifact], rows[g["id"]])
    if out["skipped"]:
        out["status"] = "PARTIAL"
    return out


# ------------------------------------------------------------------ #
# 評分                                                                 #
# ------------------------------------------------------------------ #

def load_pairs(cur, now: datetime) -> dict[str, dict]:
    """{時點: {activated_at, rows: 已完賽配對, n_final: 啟用後應有的完賽場次}}"""
    cur.execute("SELECT version, activated_at FROM model_shadow_experiments WHERE version = ANY(%s)",
                ([experiment(w) for w in WHENS],))
    active = {r["version"]: ensure_utc(r["activated_at"]) for r in cur.fetchall()}
    out = {}
    for when in WHENS:
        at = active.get(experiment(when))
        if at is None:
            continue
        cur.execute("""SELECT p.game_id, p.payload, b.home_win_prob, b.pred_margin, g.date_utc, g.home_pts, g.away_pts
                         FROM model_shadow_predictions p JOIN predictions b ON b.id = p.baseline_prediction_id
                         JOIN games g ON g.id = p.game_id
                        WHERE p.experiment_version = %s AND g.status = 'final' AND g.date_utc = p.scheduled_tipoff
                          AND g.home_pts <> g.away_pts AND g.date_utc < %s ORDER BY g.date_utc, g.id""",
                    (experiment(when), now))
        rows = [{**{k: r[k] for k in ("game_id", "date_utc", "home_pts", "away_pts")}, **json.loads(r["payload"]),
                 "formal_p": float(r["home_win_prob"]), "formal_m": float(r["pred_margin"])} for r in cur.fetchall()]
        cur.execute("""SELECT date_utc FROM games WHERE status = 'final' AND season_stage = ANY(%s)
                          AND date_utc > %s AND date_utc < %s""", (list(spec.HISTORY_STAGES), at, now))
        n_final = sum(decision_time(r["date_utc"], when) >= at - EVENING_GRACE for r in cur.fetchall())
        out[when] = {"activated_at": at, "rows": rows, "n_final": n_final}
    return out


def log_loss(p: float, y: float) -> float:
    p = min(1 - 1e-6, max(1e-6, p))
    return -(y * math.log(p) + (1 - y) * math.log(1 - p))


def _diff(values: list[float], days: list[str]) -> dict:
    from .monitoring import _day_bootstrap_ci
    ci = _day_bootstrap_ci(values, days)
    return {"mean": round(sum(values) / len(values), 5), "ci95": [round(x, 5) for x in ci] if ci else None}


def score_when(rows: list[dict], n_final: int) -> dict:
    out = {"n": len(rows), "n_final": n_final, "missing_rate": round(1 - min(1, len(rows) / n_final), 4) if n_final else None}
    if not rows:
        return out
    y = [float(r["home_pts"] > r["away_pts"]) for r in rows]
    actual = [r["home_pts"] - r["away_pts"] for r in rows]
    days = [ensure_utc(r["date_utc"]).astimezone(ET).date().isoformat() for r in rows]
    loss = {}
    for name, p, m in (("formal", "formal_p", "formal_m"), ("impact", "p", "m")):
        ll, ae = [log_loss(r[p], v) for r, v in zip(rows, y)], [abs(r[m] - v) for r, v in zip(rows, actual)]
        loss[name] = (ll, ae)
        out[name] = {"hits": sum((r[p] > .5) == (v == 1) for r, v in zip(rows, y)),
                     "log_loss": round(sum(ll) / len(ll), 5), "margin_mae": round(sum(ae) / len(ae), 4)}
    for i, key in enumerate(("log_loss", "margin_mae")):
        out[f"{key}_diff"] = _diff([a - b for a, b in zip(loss["impact"][i], loss["formal"][i])], days)
    return out


def summary(cur, now: datetime) -> dict:
    """diff = 球員實力 − 正式模型，負值表示球員實力較準。"""
    pairs = load_pairs(cur, now)
    base = {"version": VERSION, "collector_enabled": enabled(), "review_min_pairs": SPEC["review_min_pairs"],
            "automatic_promotion": False}
    if not pairs:
        return {**base, "status": "NOT_ACTIVATED"}
    out = {**base, "activated_at": min(p["activated_at"] for p in pairs.values()),
           "timings": {w: score_when(p["rows"], p["n_final"]) for w, p in pairs.items()}}
    t = out["timings"]
    ready = set(t) == set(WHENS) and all(x["n"] >= SPEC["review_min_pairs"] for x in t.values())
    out["status"] = "READY_FOR_REVIEW" if ready else "COLLECTING"
    if ready:
        out["checks"] = {
            "point_estimates_not_worse": all(x[f"{k}_diff"]["mean"] <= 0 for x in t.values() for k in ("log_loss", "margin_mae")),
            "margin_ci_upper_below_limit": all(x["margin_mae_diff"]["ci95"] is not None and
                                               x["margin_mae_diff"]["ci95"][1] < SPEC["max_margin_mae_ci_upper"] for x in t.values()),
            "missing_below_limit": all(x["missing_rate"] < SPEC["max_missing_rate"] for x in t.values())}
    return out


# ------------------------------------------------------------------ #
# 排程進入點                                                            #
# ------------------------------------------------------------------ #

def _beat(status: str, *, error=None, n=None) -> None:
    from ..db import cursor, heartbeat
    with cursor() as cur:
        heartbeat(cur, status=status, error=error, records_updated=n, **HEARTBEAT)


def train_job() -> dict:
    out = train()
    if out["status"] == "GAVE_UP":
        _beat("error", error="候選模型訓練失敗三次，等待下一個正式版本或人工處理")
    elif out["status"] == "TRAINED":
        _beat("ok")
    log.info("[impact-shadow] train %s", out)
    return out


def capture_job() -> dict:
    out = capture()
    if out["status"] == "DB_LIMIT":
        _beat("warn", error=f"資料庫已達 {MAX_DB_BYTES / 1e6:.0f} MB，暫停寫入並行預測")
    elif out["skipped"]:
        _beat("warn", error=f"{len(out['skipped'])} 場缺少正式預測或候選模型", n=out["captured"])
    elif out["captured"]:
        _beat("ok", n=out["captured"])
    log.info("[impact-shadow] capture %s", out)
    return out


def train_scheduled() -> None:
    """每小時：先只比對檔名，需要訓練才開子程序。"""
    if not enabled():
        return
    version = current_artifact()
    if version is None or candidate_path(version).exists():
        return
    from .. import job_process
    job_process.run_isolated("impact_train")


def capture_scheduled() -> None:
    if not enabled():
        return
    from .. import job_process
    from ..db import cursor
    now = now_utc()
    with cursor() as cur:
        cur.execute("SELECT to_regclass('model_shadow_predictions') IS NOT NULL AS ok")
        if not cur.fetchone()["ok"]:
            return
        due = {when: _due(cur, when, now) for when in WHENS}
        if not any(due[w] and _baselines(cur, due[w], w) for w in WHENS):
            return
    job_process.run_isolated("impact_capture")
