"""
market-anchor-v1：以國際盤共識為中心的候選機率（純函式；docs/market-anchor-design-2026-12-22.md）
------------------------------------------------------------
用途只有兩個：前瞻報告（core/production/anchor_report.py）與決策中心的「國際盤檢核」。
**不**寫 predictions、不參與定價 / qualification / 注碼 / paper decision；國際盤不是台彩證據。

    中心    每家國際盤：盤口線 L 與去水機率 p（proportional-v1）→ L + σ·Φ⁻¹(p)；取各家中位數
    分佈    σ = 該場當時有效預測記錄的 dist-v2 尺度（gaussian），離散化規則與 models.distributions 相同，不新增參數。
            決策中心每分鐘在排程主行程內執行，所以這裡只用標準函式庫（主行程不載入 numpy / scipy）；
            tests/test_market_anchor.py 鎖定兩者數值相同。
    獨贏    由分差分佈推導（與 D.2 定價相同）；上半場不支援（沒有國際上半場盤，不由全場推估）
    EV      一律用台彩實際賠率（pricing.engine.expected_value）

SPEC 於 2026-12-22 啟用前凍結；要改規則 → 新版本字串。
"""
from __future__ import annotations

import math
from datetime import datetime
from statistics import NormalDist, median
from typing import Any, Iterable

from .execution.asof import quote_is_stale
from .odds.canonical import OPEN, SPREAD, TOTAL
from .pricing import novig
from .pricing.alignment import latest_snapshots_as_of, odds_input_from_row
from .pricing.engine import expected_value, win_push_loss
from .sizing.policy import RISK_V1
from .timeutil import ensure_utc, parse_utc

VERSION = "market-anchor-v1"
SPEC = {"version": VERSION, "source": "oddsapi", "period": "full_game", "center_markets": ["spread", "total"],
        "min_books_per_market": 3, "no_vig": novig.NO_VIG_METHOD, "center": "median of line + sigma * probit(p)",
        "scale": "dist-v2 scale recorded on the as-of prediction", "model_weight": 0.0,
        "quote_max_age_hours": 12, "moneyline": "derived from margin distribution", "h1": "unsupported",
        "evaluation_as_of": "22:00 Asia/Taipei on the day before the game's Taipei date",
        "primary_metric": "paired margin-derived home-win log loss, anchor minus ml-v2.0",
        "review_min_pairs": 300, "review_min_et_days": 28, "review_min_elapsed_days": 42,
        "automatic_promotion": False}

OK, UNAVAILABLE = "ok", "unavailable"
TARGET_OF = {SPREAD: "margin", TOTAL: "total"}
SUPPORTED_RULES = ("moneyline_ot_included", "half_line_no_push", "integer_line_push_refund")
_N = NormalDist()


def model_scales(prediction_row: dict | None) -> dict[str, float] | None:
    """預測列記錄的 dist-v2 尺度；缺少或不是 gaussian → None（不猜尺度）。"""
    fj = (prediction_row or {}).get("features_json")
    dists = fj.get("predictive_distributions") if isinstance(fj, dict) else None
    out = {}
    for t in TARGET_OF.values():
        d = (dists or {}).get(t) or {}
        s = d.get("scale")
        if d.get("distribution") != "gaussian" or not isinstance(s, (int, float)) or not 0 < s < 100:
            return None
        out[t] = float(s)
    return out


def build_anchor(odds_rows: Iterable[dict], as_of: datetime, scales: dict[str, float] | None) -> dict[str, Any]:
    """單場 as_of 時點的定錨中心。odds_rows 的 last_seen_at 必須是 as_of 時點已知的確認時間。"""
    if scales is None:
        return {"version": VERSION, "status": UNAVAILABLE, "reason": "no_model_scale"}
    as_of = ensure_utc(as_of)
    rows = [r for r in odds_rows if r.get("source") == SPEC["source"] and r.get("market") in SPEC["center_markets"]]
    centers: dict[str, list[float]] = {t: [] for t in TARGET_OF.values()}
    newest = None
    for r in latest_snapshots_as_of(rows, as_of):
        snap = odds_input_from_row(r).snapshot
        fetched = ensure_utc(parse_utc(r["fetched_at"]))
        seen = ensure_utc(parse_utc(r.get("last_seen_at")) or fetched)
        if snap is None or snap.status != OPEN or quote_is_stale(r["source"], fetched, seen, as_of, RISK_V1):
            continue
        first = "home" if snap.market_type == SPREAD else "over"
        prices = {q.side: q.price for q in snap.quotes()}
        other = "away" if first == "home" else "under"
        if prices.get(first) is None or prices.get(other) is None:
            continue
        try:
            p = novig.proportional_no_vig([prices[first], prices[other]]).fair[0]
        except novig.NoVigError:
            continue
        t = TARGET_OF[snap.market_type]
        centers[t].append(snap.model_threshold + scales[t] * _N.inv_cdf(p))
        newest = max(newest, fetched) if newest else fetched
    n = {t: len(v) for t, v in centers.items()}
    if min(n.values()) < SPEC["min_books_per_market"]:
        return {"version": VERSION, "status": UNAVAILABLE, "reason": "not_enough_international_books", "n_books": n}
    return {"version": VERSION, "status": OK, "n_books": n, "quotes_at": newest.isoformat(),
            "center": {t: round(median(v), 3) for t, v in centers.items()}, "scale": dict(scales)}


def line_probability(anchor: dict, target: str, threshold: float) -> dict[str, float]:
    """整數結果 Y 對一條線的機率：P(Y=k) = G(k+0.5) − G(k−0.5)；全場分差沒有平手（條件於 Y ≠ 0）。"""
    g = NormalDist(anchor["center"][target], anchor["scale"][target]).cdf
    k = math.floor(threshold)
    below_eq = g(k + 0.5)                                       # P(Y ≤ floor(threshold))
    push = below_eq - g(k - 0.5) if float(threshold).is_integer() else 0.0
    if target == "margin":
        tie = g(0.5) - g(-0.5)
        if k >= 0:
            below_eq -= tie
        if threshold == 0:
            push = 0.0
        below_eq, push = below_eq / (1 - tie), push / (1 - tie)
    return {"probability_above": 1 - below_eq, "probability_push": push, "probability_below": below_eq - push}


def check_outcome(anchor: dict, o: dict) -> dict[str, float] | None:
    """一個台彩 outcome 在定錨機率下的 (勝率, EV)；不支援的玩法或缺值 → None。"""
    if (anchor.get("status") != OK or o.get("period") != "full_game" or o.get("model_target") not in TARGET_OF.values()
            or o.get("settlement_rule") not in SUPPORTED_RULES or o.get("comparator") not in ("gt", "lt")
            or o.get("decimal_odds") is None or o.get("model_threshold") is None):
        return None
    w, push, loss = win_push_loss(o["comparator"], line_probability(anchor, o["model_target"], float(o["model_threshold"])))
    return {"prob": round(w, 4), "ev": round(expected_value(w, push, loss, float(o["decimal_odds"])), 4)}


def outcome_key(o: dict) -> str:
    return f"{int(o['odds_snapshot_id'])}:{o['side']}"


def game_check(odds_rows: Iterable[dict], prediction_row: dict | None, outcomes: Iterable[dict], as_of: datetime
               ) -> dict[str, Any]:
    """決策中心用：定錨摘要 + 每個台彩全場 outcome 的檢核（key = odds_snapshot_id:side）。"""
    a = build_anchor(odds_rows, as_of, model_scales(prediction_row))
    if a["status"] == OK:
        a["checks"] = {outcome_key(o): c for o in outcomes if (c := check_outcome(a, o)) is not None}
        a.pop("scale")
    return a
