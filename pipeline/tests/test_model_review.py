"""model-review-v1：計分、提醒條件、固定保存、只送一次。"""
import json
from datetime import date, datetime, timedelta, timezone

import pytest

import prod_fixtures as fx
from core.production import model_review as mr

UTC = timezone.utc


def row(day, home=110, away=100, **src):
    d = date(2026, 12, 1) + timedelta(days=day)
    return {"game_id": day, "day": d, "et_day": d.isoformat(), "home_pts": home, "away_pts": away,
            "formal": None, "impact": None, "elo": None, "market": None, **src}


def pred(p, m=None, t=None):
    return {"p": p, "m": m, "t": t}


def test_scores_use_only_games_that_have_a_prediction():
    rows = [row(0, formal=pred(.7, 6.0, 215.0)), row(1, home=100, away=110, formal=pred(.6, 2.0, 205.0)), row(2)]
    e = mr.evaluate(rows)
    x = e["sources"]["formal"]
    assert (x["n"], x["hits"], x["margin_mae"], x["total_mae"]) == (2, 1, 8.0, 5.0)
    assert x["margin_gap"]["mean"] == -4.0 and x["home_win_gap"]["mean"] == pytest.approx(-.15)
    assert e["missing_rate"] == pytest.approx(1 / 3, abs=1e-4) and e["sources"]["market"] == {"n": 0}


def test_alerts_only_when_the_interval_excludes_zero():
    even = [row(i, home=110 if i % 2 else 100, away=100 if i % 2 else 110, formal=pred(.5, 0.0, 210.0), elo=pred(.5)) for i in range(28)]
    assert mr.alerts({"T-60": mr.evaluate(even)}) == []
    bad = [row(i, formal=pred(.3, 0.0, 215.0), elo=pred(.8)) for i in range(28)] + [row(28), row(29)]
    text = " ".join(mr.alerts({"T-60": mr.evaluate(bad)}))
    for part in ("比 Elo 差", "主隊勝率平均低估 70.0 個百分點", "主隊分差平均低估 10.0 分", "總分平均高估 5.0 分", "沒有正式預測"):
        assert part in text


def test_previous_month_crosses_the_year():
    assert mr.previous_month(date(2027, 1, 1)) == "2026-12"
    with pytest.raises(ValueError):
        mr.run(datetime(2026, 12, 22, tzinfo=UTC), month="2026-12")


class Client:
    def __init__(self):
        self.texts = []

    def send(self, text):
        self.texts.append(text)


def test_db_month_is_saved_once_corrections_are_separate_and_sent_once(db, monkeypatch):
    from core.notify import job as nj
    h = fx.synthetic_league(games_per_season=60, injuries=False)
    fx.seed_db(db, h)
    client = Client()
    monkeypatch.setattr(nj, "client_from_settings", lambda _: client)
    last = fx.last_tip(h)
    day = mr.tpe_date(last)
    now = datetime(day.year, day.month, 28, 12, tzinfo=UTC) + timedelta(days=8)
    month = last.astimezone(mr.shadow.TPE).strftime("%Y-%m")
    g = max(h.games, key=lambda g: g.game_time_utc)
    at = g.game_time_utc - timedelta(minutes=90)
    with db.cursor() as cur:
        cur.execute("""INSERT INTO predictions (game_id, model_version, created_at, home_win_prob, pred_margin, pred_total, features_json)
                       VALUES (%s, 'ml-v2.0', %s, .6, 4, 220, %s::jsonb)""",
                    (g.game_id, at, json.dumps({"profile": "final", "artifact_version": "x", "prediction_as_of_utc": at.isoformat()})))
    preview = mr.run(now, month=month, dry_run=True)
    assert list(preview["reports"]) == [f"model-review-v1/{month}"] and not client.texts
    first = mr.run(now, month=month)
    assert first["created"] == [f"model-review-v1/{month}"] and first["sent"] == 1
    again = mr.run(now + timedelta(hours=1), month=month)
    assert again["created"] == [] and again["sent"] == 0 and len(client.texts) == 1
    fixed = mr.run(now + timedelta(hours=2), month=month, revise="賽果更正")
    assert fixed["created"] == [f"model-review-v1/{month}/r2"] and fixed["sent"] == 1
    with db.cursor() as cur:
        cur.execute("SELECT report_key, payload FROM model_evaluation_reports ORDER BY report_key")
        saved = {r["report_key"]: json.loads(r["payload"]) for r in cur.fetchall()}
    body = saved[f"model-review-v1/{month}"]
    assert body["month"]["T-60"]["sources"]["formal"]["n"] == 1 and body["month"]["evening"]["sources"]["formal"]["n"] == 0
    assert body["month"]["T-60"]["sources"]["elo"]["n"] == body["month"]["T-60"]["n_games"]
    assert saved[f"model-review-v1/{month}/r2"]["revision_note"] == "賽果更正"
    assert saved["player-impact-shadow-v1"]["status"] == "NOT_ACTIVATED"
