"""market-anchor-v1 前瞻報告（唯讀；不寫任何表、不改模型）。

輸入（盤口、預測、賽果、fetch run）本來就帶時間保存，依凍結的 SPEC 以各場 T 重建即可，不另存一份。
T = 比賽台灣日期前一日 22:00；只計 T ≥ ACTIVATED_AT 的比賽，之前的比賽都已看過，不列入。
"""
from __future__ import annotations

from datetime import datetime, time, timedelta, timezone
import math
from typing import Any

from .. import market_anchor as ma
from ..execution.asof import confirmed_last_seen_as_of
from ..execution.policy import EXECUTION_V2_EVENING, PRIMARY_SCOPE, strategy_id
from ..models.distributions import FittedDistribution, central_interval
from ..pricing.alignment import select_prediction
from ..sizing.policy import RISK_V1
from ..timeutil import ET, TPE, ensure_utc, parse_utc, tpe_date
from .monitoring import _day_bootstrap_ci

ACTIVATED_AT = datetime(2026, 12, 22, 14, 0, tzinfo=timezone.utc)      # 台灣 2026-12-22 22:00
ODDS_COLUMNS = ("id,game_id,source,bookmaker,market,market_type,period,outcome_set,line,away_line,home_odds,away_odds,"
                "draw_odds,over_odds,under_odds,model_threshold,market_status,source_event_id,fetched_at,last_seen_at")


def evaluation_time(tip: datetime) -> datetime:
    return datetime.combine(tpe_date(ensure_utc(tip)) - timedelta(days=1), time(22, 0), TPE).astimezone(timezone.utc)


def load_anchors(cur, points: list[tuple[int, datetime]], preds: list[dict]) -> dict[tuple[int, datetime], tuple[dict, dict | None]]:
    """(game_id, T) → (定錨, T 時點有效的 ml-v2.0 預測)。"""
    if not points:
        return {}
    cols = ",".join("o." + c for c in ODDS_COLUMNS.split(","))
    cur.execute(f"""SELECT DISTINCT ON (t.gid,t.asof,o.bookmaker,o.market) t.asof AS point, {cols}
        FROM unnest(%s::int[],%s::timestamptz[]) AS t(gid,asof)
        JOIN odds_snapshots o ON o.game_id=t.gid AND o.source='oddsapi' AND o.market IN ('spread','total')
                             AND o.fetched_at<=t.asof
        ORDER BY t.gid,t.asof,o.bookmaker,o.market,o.fetched_at DESC,o.id DESC""",
                ([p[0] for p in points], [p[1] for p in points]))
    rows: dict[tuple, list[dict]] = {}
    for r in cur.fetchall():
        rows.setdefault((r["game_id"], ensure_utc(r["point"])), []).append(r)
    lo, hi = min(p[1] for p in points) - timedelta(days=1), max(p[1] for p in points)
    cur.execute("""SELECT source,fetched_at,outcome,diagnostics FROM odds_fetch_runs WHERE source='oddsapi'
                    AND fetched_at BETWEEN %s AND %s AND outcome IN ('success','partial')""", (lo, hi))
    runs = cur.fetchall()
    out = {}
    for gid, t in points:
        t = ensure_utc(t)
        # 只需要 T 前一天內的 run：更早的確認一定已超過 12 小時時效
        near = [r for r in runs if t - timedelta(days=1) <= ensure_utc(r["fetched_at"]) <= t]
        odds = [{**r, "last_seen_at": confirmed_last_seen_as_of(r, t, near)} for r in rows.get((gid, t), [])]
        p = select_prediction(preds, gid, t)
        out[(gid, t)] = (ma.build_anchor(odds, t, ma.model_scales(p.row if p else None)), p.row if p else None)
    return out


def _logloss(p: float, y: float) -> float:
    p = min(1 - 1e-12, max(1e-12, p))
    return -(y * math.log(p) + (1 - y) * math.log(1 - p))


def score_pair(game: dict, anchor: dict, pred: dict) -> dict[str, Any]:
    """同一場、同一 T：定錨 vs ml-v2.0（兩邊用同一尺度；模型中心用當時記錄的分佈中心）。"""
    margin, total = game["home_pts"] - game["away_pts"], game["home_pts"] + game["away_pts"]
    dists = pred["features_json"]["predictive_distributions"]
    model = {"center": {t: float(dists[t]["center"]) for t in ("margin", "total")}, "scale": anchor["scale"]}
    y = float(margin > 0)
    row = {"game_id": game["id"], "et_day": ensure_utc(parse_utc(game["date_utc"])).astimezone(ET).date().isoformat(),
           "model_logistic_log_loss": _logloss(float(pred["home_win_prob"]), y)}
    for name, a in (("anchor", anchor), ("model", model)):
        row[f"{name}_log_loss"] = _logloss(ma.line_probability(a, "margin", 0)["probability_above"], y)
        for t, actual in (("margin", margin), ("total", total)):
            row[f"{name}_{t}_ae"] = abs(actual - a["center"][t])
            for level in (80, 95):
                lo, hi = central_interval(FittedDistribution(t, "gaussian", 0.0, a["scale"][t]), a["center"][t], level / 100)
                row[f"{name}_{t}_in{level}"] = float(lo <= actual <= hi)
    for t, actual in (("margin", margin), ("total", total)):
        row[f"{t}_gap"] = model["center"][t] - anchor["center"][t]
        row[f"{t}_residual"] = actual - anchor["center"][t]
    return row


def _mean(rows, key):
    return sum(r[key] for r in rows) / len(rows)


def _weight(rows, target) -> dict[str, Any]:
    """模型應得權重 = 殘差對（模型 − 國際盤）的無截距迴歸係數；ET 比賽日區塊 bootstrap。"""
    import numpy as np

    x = np.array([r[f"{target}_gap"] for r in rows])
    y = np.array([r[f"{target}_residual"] for r in rows])
    if not (x @ x) > 0:
        return {"estimate": None, "et_day_bootstrap_95": None}
    _, ix = np.unique([r["et_day"] for r in rows], return_inverse=True)
    sxy, sxx = np.bincount(ix, x * y), np.bincount(ix, x * x)
    ci = None
    if len(sxx) >= 2:
        b = np.random.default_rng(20261222).integers(0, len(sxx), (2000, len(sxx)))
        den = sxx[b].sum(axis=1)
        ci = np.quantile(sxy[b].sum(axis=1)[den > 0] / den[den > 0], [.025, .975]).tolist()
    return {"estimate": float((x @ y) / (x @ x)), "et_day_bootstrap_95": ci}


def summarize(pairs: list[dict], n_final: int, now: datetime) -> dict[str, Any]:
    days = sorted({r["et_day"] for r in pairs})
    s = ma.SPEC
    ready = (len(pairs) >= s["review_min_pairs"] and len(days) >= s["review_min_et_days"]
             and now - ACTIVATED_AT >= timedelta(days=s["review_min_elapsed_days"]))
    out = {"spec": s, "activated_at": ACTIVATED_AT.isoformat(), "checked_at": now.isoformat(),
           "status": "READY_FOR_REVIEW" if ready else "COLLECTING", "n_final_games": n_final, "n_pairs": len(pairs),
           "n_et_days": len(days), "evidence": "prospective model comparison; not betting evidence"}
    if not pairs:
        return out
    metrics = ("log_loss", "margin_ae", "total_ae")
    out["scores"] = {n: {m: _mean(pairs, f"{n}_{m}") for m in metrics
                         + tuple(f"{t}_in{q}" for t in ("margin", "total") for q in (80, 95))} for n in ("anchor", "model")}
    out["scores"]["model"]["logistic_log_loss"] = _mean(pairs, "model_logistic_log_loss")
    out["paired_anchor_minus_model"] = {}
    for m in metrics:
        d = [r[f"anchor_{m}"] - r[f"model_{m}"] for r in pairs]
        out["paired_anchor_minus_model"][m] = {"mean": sum(d) / len(d),
                                               "et_day_bootstrap_95": _day_bootstrap_ci(d, [r["et_day"] for r in pairs])}
    out["model_weight"] = {t: _weight(pairs, t) for t in ("margin", "total")}
    return out


def taiwan_check(decisions: list[dict], anchors: dict, twsport: dict[int, dict]) -> dict[str, Any]:
    """前一晚 paper 決策時，模型 EV > 0 的台彩全場選項在同時點與 T−60 的定錨 EV。"""
    rows = []
    for d in decisions:
        for x in d["sizing"] or []:
            o = twsport.get(x["odds_snapshot_id"])
            if o is None or (x.get("ev_per_unit") or 0) <= 0 or o["period"] != "full_game":
                continue
            o = {**o, "decimal_odds": x["decimal_odds"], **_side_spec(o, x["side"])}
            now_, late = (ma.check_outcome(anchors[(d["game_id"], ensure_utc(t))][0], o)
                          for t in (d["decision_time"], d["scheduled_tipoff"] - timedelta(minutes=60)))
            rows.append((x["ev_per_unit"], now_ and now_["ev"], late and late["ev"]))
    both = [r for r in rows if r[1] is not None]
    late = [r for r in rows if r[2] is not None]
    avg = lambda v: sum(v) / len(v) if v else None  # noqa: E731
    return {"n_decisions": len(decisions), "n_model_positive_ev": len(rows), "n_checked": len(both),
            "n_anchor_positive_ev": sum(r[1] > 0 for r in both), "mean_model_ev": avg([r[0] for r in both]),
            "mean_anchor_ev": avg([r[1] for r in both]), "n_checked_t60": len(late),
            "mean_anchor_ev_t60": avg([r[2] for r in late])}


def _side_spec(o: dict, side: str) -> dict[str, Any]:
    from ..pricing.alignment import odds_input_from_row
    from ..pricing.engine import settlement_rule

    snap = odds_input_from_row(o).snapshot
    q = next((q for q in snap.quotes() if q.side == side), None) if snap else None
    if q is None:
        return {"settlement_rule": None}
    return {"settlement_rule": settlement_rule(snap)[0], "model_target": q.model_target,
            "model_threshold": q.model_threshold, "comparator": q.comparator}


def report() -> dict[str, Any]:
    """直接連線並驗證 READ ONLY。"""
    import psycopg
    from psycopg.rows import dict_row

    from ..config import settings

    with psycopg.connect(settings.database_url, row_factory=dict_row, connect_timeout=15) as conn:
        conn.read_only = True
        with conn.cursor() as cur:
            cur.execute("SHOW transaction_read_only")
            if cur.fetchone()["transaction_read_only"] != "on":
                raise RuntimeError("read-only transaction required")
            cur.execute("SET LOCAL statement_timeout = '30s'")
            return build_report(cur)


def build_report(cur) -> dict[str, Any]:
    cur.execute("SELECT now() AS now")
    now = ensure_utc(cur.fetchone()["now"])
    cur.execute("""SELECT id,date_utc,status,home_pts,away_pts FROM games
        WHERE season_stage IN ('regular','playin','playoffs') AND status='final' AND home_pts<>away_pts
          AND date_utc>%s AND date_utc<%s ORDER BY date_utc,id""", (ACTIVATED_AT, now))
    games = [g for g in cur.fetchall() if evaluation_time(g["date_utc"]) >= ACTIVATED_AT]
    sid = strategy_id(EXECUTION_V2_EVENING, RISK_V1, PRIMARY_SCOPE)
    cur.execute("""SELECT game_id,decision_time,scheduled_tipoff,sizing FROM paper_strategy_decisions
                    WHERE strategy_id=%s AND decision_time>=%s AND scheduled_tipoff - interval '60 minutes' <= %s
                    ORDER BY decision_time,game_id""", (sid, ACTIVATED_AT, now))
    decisions = cur.fetchall()
    points = [(g["id"], evaluation_time(g["date_utc"])) for g in games]
    points += [(d["game_id"], ensure_utc(t)) for d in decisions
               for t in (d["decision_time"], d["scheduled_tipoff"] - timedelta(minutes=60))]
    points = sorted(set(points))
    cur.execute("""SELECT id,game_id,model_version,created_at,home_win_prob,pred_margin,pred_total,pred_home_h1,pred_away_h1,
        jsonb_build_object('artifact_version',features_json->'artifact_version','profile',features_json->'profile',
          'prediction_kind',features_json->'prediction_kind','prediction_as_of_utc',features_json->'prediction_as_of_utc',
          'model_version',features_json->'model_version',
          'predictive_distributions',features_json->'predictive_distributions') AS features_json
        FROM predictions WHERE game_id=ANY(%s) AND model_version='ml-v2.0'""", (sorted({p[0] for p in points}),))
    anchors = load_anchors(cur, points, cur.fetchall())
    pairs = []
    for g in games:
        a, p = anchors[(g["id"], evaluation_time(g["date_utc"]))]
        if a["status"] == ma.OK and p is not None:
            pairs.append(score_pair(g, a, p))
    out = summarize(pairs, len(games), now)
    ids = sorted({x["odds_snapshot_id"] for d in decisions for x in d["sizing"] or []})
    cur.execute(f"SELECT {ODDS_COLUMNS} FROM odds_snapshots WHERE id=ANY(%s)", (ids,))
    out["taiwan_check"] = taiwan_check(decisions, anchors, {r["id"]: r for r in cur.fetchall()})
    return out
