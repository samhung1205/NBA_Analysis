"""market-anchor-v1：定錨計算、決策中心檢核、前瞻報告的純邏輯（不連 DB）。"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

import test_decision as td
from core import market_anchor as ma
from core.production import anchor_report as rep

UTC = timezone.utc
T = td.T
SCALES = {"margin": 13.8, "total": 18.7}


def intl(oid, gid, book, market, line, a, b, *, fetched=T - timedelta(hours=2), seen=None, status="open"):
    first, second = ("home", "away") if market == "spread" else ("over", "under")
    return {"id": oid, "game_id": gid, "source": "oddsapi", "bookmaker": book, "market": market, "market_type": market,
            "period": "full_game", "outcome_set": "two_way", "line": line,
            "away_line": -line if market == "spread" else None,
            "model_threshold": -line if market == "spread" else line, "market_status": status, "fetched_at": fetched,
            "last_seen_at": seen or fetched, f"{first}_odds": a, f"{second}_odds": b}


def books(gid=1, *, spread=-4.0, total=220.0, n=3, base=5000, **kw):
    out = []
    for i in range(n):
        out += [intl(base + gid * 100 + 2 * i, gid, f"b{i}", "spread", spread, 1.91, 1.91, **kw),
                intl(base + gid * 100 + 2 * i + 1, gid, f"b{i}", "total", total, 1.91, 1.91, **kw)]
    return out


def pred(gid, pid=None, **kw):
    r = td.pred(pid or 100 + gid, gid, **kw)
    r["features_json"]["predictive_distributions"] = {
        t: {"distribution": "gaussian", "center": c, "scale": SCALES[t]} for t, c in (("margin", 4.0), ("total", 224.0))}
    return r


def ml(side="home", odds=2.0):
    return {"period": "full_game", "model_target": "margin", "settlement_rule": "moneyline_ot_included",
            "comparator": "gt" if side == "home" else "lt", "model_threshold": 0.0, "decimal_odds": odds,
            "odds_snapshot_id": 7, "side": side}


# ---------------- 中心 ---------------- #

def test_balanced_prices_put_center_on_the_line_and_skew_moves_it():
    a = ma.build_anchor(books(), T, SCALES)
    assert a["status"] == "ok" and a["center"] == {"margin": 4.0, "total": 220.0} and a["n_books"] == {"margin": 3, "total": 3}
    rows = [r for r in books() if r["market"] == "total"]
    rows += [intl(900 + i, 1, f"b{i}", "spread", -4.0, 1.80, 2.02) for i in range(3)]
    assert ma.build_anchor(rows, T, SCALES)["center"]["margin"] > 4.0       # 主隊過盤機率 > 50%


def test_center_is_median_across_books():
    rows = [r for r in books() if r["market"] == "total"]
    rows += [intl(900 + i, 1, f"b{i}", "spread", line, 1.91, 1.91) for i, line in enumerate((-3.0, -4.0, -12.0))]
    assert ma.build_anchor(rows, T, SCALES)["center"]["margin"] == 4.0


@pytest.mark.parametrize("rows", [
    books(n=2),
    books(fetched=T - timedelta(hours=13)),
    books(fetched=T + timedelta(minutes=1)),
    books(n=2) + [r | {"market_status": "suspended"} for r in books(base=8000, n=1)],
    [r | {"source": "twsport"} for r in books()],
])
def test_too_few_stale_future_closed_or_non_international_quotes_are_unavailable(rows):
    a = ma.build_anchor(rows, T, SCALES)
    assert a["status"] == "unavailable" and a["reason"] == "not_enough_international_books"


def test_closed_latest_quote_never_falls_back_to_older_open_quote():
    rows = books() + [intl(9999, 1, "b0", "spread", -4.0, 1.91, 1.91, fetched=T - timedelta(hours=1), status="suspended")]
    assert ma.build_anchor(rows, T, SCALES)["status"] == "unavailable"


def test_missing_or_non_gaussian_scale_is_not_guessed():
    p = pred(1)
    assert ma.model_scales(p) == SCALES
    p["features_json"]["predictive_distributions"]["total"]["distribution"] = "empirical"
    assert ma.model_scales(p) is None and ma.model_scales(td.pred(1, 1)) is None
    assert ma.build_anchor(books(), T, None)["reason"] == "no_model_scale"


@pytest.mark.parametrize("target,centers,lines", [
    ("margin", (-14.3, -0.4, 0.0, 6.7), (-20.5, -7, -0.5, 0, 0.5, 1, 4.5, 15)),
    ("total", (205.25, 231.8), (190.5, 210, 220.5, 231, 260.5))])
def test_stdlib_line_probability_equals_dist_v2(target, centers, lines):
    from core.models.distributions import FittedDistribution, line_probabilities
    for c in centers:
        a = {"center": {target: c}, "scale": SCALES}
        dist = FittedDistribution(target, "gaussian", 0.0, SCALES[target])
        for lp in line_probabilities(dist, c, lines):
            mine = ma.line_probability(a, target, lp.line)
            for k in ("probability_above", "probability_push", "probability_below"):
                assert mine[k] == pytest.approx(getattr(lp, k), abs=2e-7), (c, lp.line, k)


# ---------------- outcome ---------------- #

def test_outcome_ev_uses_taiwan_price_and_moneyline_sides_are_complementary():
    a = ma.build_anchor(books(), T, SCALES)
    h, w = ma.check_outcome(a, ml("home", 1.5)), ma.check_outcome(a, ml("away", 2.5))
    assert h["prob"] + w["prob"] == pytest.approx(1, abs=2e-4) and h["prob"] > 0.6
    assert h["ev"] == pytest.approx(h["prob"] * 1.5 - 1, abs=2e-4)


def test_first_half_and_unsupported_rules_are_not_checked():
    a = ma.build_anchor(books(), T, SCALES)
    assert ma.check_outcome(a, ml() | {"period": "h1", "model_target": "h1_margin"}) is None
    assert ma.check_outcome(a, ml() | {"settlement_rule": "quarter_line_split_settlement"}) is None


# ---------------- 決策中心：由 DB 列建立定錨 ---------------- #

def build(odds_extra=()):
    games, odds, _, pricing = td.slate(2)
    return td.board.build_board(td.board.BoardInputs(
        now=T, betting_day=td.DAY, user_id=1, games=games, odds_rows=odds + list(odds_extra),
        pred_rows=[pred(1), pred(2)], pricing_rows=pricing, bets=[], account=td.ACCOUNT, ledger=td.FUNDING,
        day_snapshot=None, twsport_source=td.TWS_OK, paper={}, evidence={"badge": "x"}))


def test_board_builds_the_check_from_stored_international_quotes():
    res = build(books(1, spread=8.0) + books(2, spread=-8.0, total=235.0))         # 第 1 場國際盤看好客隊，第 2 場與模型同向
    g1, g2 = (g["market_anchor"] for g in res.snapshot["games"])
    assert g1["checks"]["1010:home"]["ev"] < 0 and "stake" not in g1["checks"]["1010:home"] and "scale" not in g1
    assert set(g1["checks"]) == {"1010:home", "1010:away", "1011:over", "1011:under"}
    assert g2["checks"]["1020:home"]["ev"] > 0 and g2["checks"]["1020:home"]["stake"] == 0.02
    assert {(o["game_id"], o["market"], o["side"]) for o in td.q(res)} == {(2, "ml", "home"), (2, "total", "over")}


def test_board_without_international_quotes_has_nothing_actionable():
    res = build()
    assert not td.q(res) and res.snapshot["summary"]["n_anchor_unavailable"] == 4
    assert res.snapshot["games"][0]["market_anchor"]["reason"] == "not_enough_international_books"


def test_started_game_has_no_check():
    games, odds, _, pricing = td.slate(1, start=T - timedelta(minutes=1))
    inp = td.board.BoardInputs(now=T, betting_day=td.DAY, user_id=1, games=games, odds_rows=odds, pred_rows=[pred(1)],
                               pricing_rows=pricing, bets=[], account=td.ACCOUNT, ledger=td.FUNDING, day_snapshot=None,
                               twsport_source=td.TWS_OK, paper={}, evidence={"badge": "x"})
    assert td.board.build_board(inp).snapshot["games"][0]["market_anchor"] is None


# ---------------- 前瞻報告 ---------------- #

def test_evaluation_time_is_22_taipei_on_previous_taipei_day():
    # 台灣 12/24 08:00 開賽 → 12/23 22:00 台灣 = 14:00Z
    assert rep.evaluation_time(datetime(2026, 12, 24, 0, 0, tzinfo=UTC)) == datetime(2026, 12, 23, 14, 0, tzinfo=UTC)


def scored(i, day, margin=4):
    a = {"center": {"margin": 4.0, "total": 220.0}, "scale": SCALES}
    p = pred(i) | {"home_win_prob": 0.6}
    p["features_json"]["predictive_distributions"]["margin"]["center"] = 10.0
    tip = datetime(2026, 12, 24, 0, 0, tzinfo=UTC) + timedelta(days=day)
    return rep.score_pair({"id": i, "date_utc": tip, "home_pts": 112 + margin, "away_pts": 112}, a, p)


def test_pair_scores_and_weight_sign():
    r = scored(1, 0)
    assert r["et_day"] == "2026-12-23" and r["anchor_margin_ae"] == 0 and r["model_margin_ae"] == 6
    assert r["margin_gap"] == 6 and r["margin_residual"] == 0
    out = rep.summarize([scored(i, i % 5, margin=10) for i in range(10)], 12, rep.ACTIVATED_AT)
    assert out["model_weight"]["margin"]["estimate"] == pytest.approx(1.0)      # 結果都落在模型中心 → 權重 1
    assert out["paired_anchor_minus_model"]["margin_ae"]["mean"] == pytest.approx(6.0)


def test_review_status_needs_all_three_gates():
    pairs = [scored(i, i % 28) for i in range(300)]
    late = rep.ACTIVATED_AT + timedelta(days=42)
    assert rep.summarize(pairs, 300, late)["status"] == "READY_FOR_REVIEW"
    assert rep.summarize(pairs[:299], 300, late)["status"] == "COLLECTING"
    assert rep.summarize(pairs, 300, late - timedelta(days=1))["status"] == "COLLECTING"
    assert rep.summarize([p | {"et_day": "2026-12-23"} for p in pairs], 300, late)["status"] == "COLLECTING"
    assert rep.summarize([], 0, late)["status"] == "COLLECTING"


def test_taiwan_check_rebuilds_paper_quotes_at_decision_and_t60():
    tip = datetime(2026, 12, 24, 0, 0, tzinfo=UTC)
    d = {"game_id": 1, "decision_time": tip - timedelta(hours=12), "scheduled_tipoff": tip,
         "sizing": [{"odds_snapshot_id": 1010, "side": "home", "decimal_odds": 2.0, "ev_per_unit": 0.2},
                    {"odds_snapshot_id": 1010, "side": "away", "decimal_odds": 1.9, "ev_per_unit": -0.2}]}
    tw = {1010: td.odds_ml(1010, 1, 2.0, 1.9)}
    away_fav = ma.build_anchor(books(spread=8.0), T, SCALES)
    none = {"status": "unavailable"}
    out = rep.taiwan_check([d], {(1, d["decision_time"]): (away_fav, None), (1, tip - timedelta(minutes=60)): (none, None)}, tw)
    assert (out["n_model_positive_ev"], out["n_checked"], out["n_anchor_positive_ev"], out["n_checked_t60"]) == (1, 1, 0, 0)
    assert out["mean_anchor_ev"] < 0 and out["mean_anchor_ev_t60"] is None
