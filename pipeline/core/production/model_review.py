"""
model-review-v1：定期回顧（規則見 docs/player-impact-shadow-design-2026-12-22.md「定期回顧」）
------------------------------------------------------------
每天 18:45 檢查一次，只有到期才產生報告：
  * 每月：上個月（台灣日期）與本季累計，兩個時點各一份
  * 里程碑：球員實力並行滿 400 場、例行賽結束、球季結束
報告寫入 model_evaluation_reports 後不覆寫；更正另存 /r2、/r3 並註明原因。只看表現與提醒，不改任何設定。

正式模型只評分當時已存下的預測。Elo 依賽果重播；國際盤用當時已抓到的盤口與 market-anchor-v1 的換算。
"""
from __future__ import annotations

import argparse
import json
import logging
import os
from datetime import date, datetime, timedelta
from types import SimpleNamespace

from ..timeutil import ET, ensure_utc, now_utc, tpe_date
from . import impact_shadow as shadow
from . import spec

log = logging.getLogger(__name__)

VERSION = "model-review-v1"
SOURCES = {"formal": "正式模型", "impact": "加入球員實力", "elo": "Elo", "market": "國際盤"}
WHEN_ZH = {"evening": "前一晚 22:00", "T-60": "賽前 60 分鐘"}
MISSING_LIMIT = 0.05
REGULAR_SEASON_MIN_GAMES = 1200         # 全季 1,230 場；賽程只預載到隔天，不能只看「沒有未來場次」
RESEND_DAYS = 7
HEARTBEAT = dict(source_key="model_review", display_name="模型定期回顧", category="model", expected_interval_min=24 * 60)


def previous_month(day: date) -> str:
    return (day.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")


# ------------------------------------------------------------------ #
# 計分（純函式）                                                         #
# ------------------------------------------------------------------ #

def _ci(values, days, digits=4):
    from .monitoring import _day_bootstrap_ci
    ci = _day_bootstrap_ci(values, days)
    return [round(x, digits) for x in ci] if ci else None


def score(rows: list[dict], source: str) -> dict:
    """rows：{et_day, home_pts, away_pts, <source>: {p, m, t}}；沒有該來源的場次不列入。"""
    from .monitoring import _wilson
    use = [r for r in rows if r.get(source)]
    out: dict = {"n": len(use)}
    if not use:
        return out
    days = [r["et_day"] for r in use]
    y = [float(r["home_pts"] > r["away_pts"]) for r in use]
    p = [r[source]["p"] for r in use]
    hits = [(a > .5) == (b == 1) for a, b in zip(p, y)]
    out.update(hits=sum(hits), accuracy=round(sum(hits) / len(use), 4),
               accuracy_ci95=[round(x, 4) for x in _wilson(sum(hits), len(use))],
               log_loss=round(sum(shadow.log_loss(a, b) for a, b in zip(p, y)) / len(use), 4))
    # 正值 = 實際比預測高：主隊勝率、看好的一方的勝率、主隊分差、總分
    gaps = {"home_win_gap": [b - a for a, b in zip(p, y)],
            "favorite_gap": [float(h) - max(a, 1 - a) for a, h in zip(p, hits)]}
    for key, name, actual in (("m", "margin", [r["home_pts"] - r["away_pts"] for r in use]),
                              ("t", "total", [r["home_pts"] + r["away_pts"] for r in use])):
        if all(r[source].get(key) is not None for r in use):
            err = [a - r[source][key] for a, r in zip(actual, use)]
            out[f"{name}_mae"] = round(sum(map(abs, err)) / len(err), 3)
            gaps[f"{name}_gap"] = err
    for k, v in gaps.items():
        out[k] = {"mean": round(sum(v) / len(v), 4), "ci95": _ci(v, days)}
    return out


def compare(rows: list[dict], other: str) -> dict | None:
    """同一批比賽的 log loss 與分差誤差差值 = 正式模型 − 另一來源；負值表示正式模型較準。"""
    use = [r for r in rows if r.get("formal") and r.get(other)]
    if not use:
        return None
    days, out = [r["et_day"] for r in use], {"n": len(use)}
    y = [float(r["home_pts"] > r["away_pts"]) for r in use]
    ll = [shadow.log_loss(r["formal"]["p"], b) - shadow.log_loss(r[other]["p"], b) for r, b in zip(use, y)]
    out["log_loss"] = {"mean": round(sum(ll) / len(ll), 4), "ci95": _ci(ll, days)}
    if all(r[other].get("m") is not None for r in use):
        ae = [abs(r["home_pts"] - r["away_pts"] - r["formal"]["m"]) - abs(r["home_pts"] - r["away_pts"] - r[other]["m"]) for r in use]
        out["margin_mae"] = {"mean": round(sum(ae) / len(ae), 3), "ci95": _ci(ae, days, 3)}
    return out


def evaluate(rows: list[dict]) -> dict:
    return {"n_games": len(rows), "missing_rate": round(1 - sum(bool(r.get("formal")) for r in rows) / len(rows), 4) if rows else None,
            "sources": {s: score(rows, s) for s in SOURCES}, "formal_minus": {s: compare(rows, s) for s in SOURCES if s != "formal"}}


def alerts(month: dict[str, dict]) -> list[str]:
    """只提醒需要調查的項目；單次提醒不代表模型壞掉。"""
    out = []
    names = {"home_win_gap": ("主隊勝率", 100, "個百分點"), "margin_gap": ("主隊分差", 1, "分"), "total_gap": ("總分", 1, "分")}
    for when, e in month.items():
        if not e["n_games"]:
            continue
        elo = (e["formal_minus"].get("elo") or {}).get("log_loss")
        if elo and elo["ci95"] and elo["ci95"][0] > 0:
            out.append(f"{WHEN_ZH[when]}：正式模型的勝率預測比 Elo 差")
        for key, (label, scale, unit) in names.items():
            g = e["sources"]["formal"].get(key)
            if g and g["ci95"] and (g["ci95"][0] > 0 or g["ci95"][1] < 0):
                out.append(f"{WHEN_ZH[when]}：{label}平均{'低估' if g['mean'] > 0 else '高估'} {abs(g['mean']) * scale:.1f} {unit}")
        if e["missing_rate"] > MISSING_LIMIT:
            out.append(f"{WHEN_ZH[when]}：{e['missing_rate'] * 100:.0f}% 的比賽沒有正式預測")
    return out


# ------------------------------------------------------------------ #
# 資料                                                                 #
# ------------------------------------------------------------------ #

def load_rows(cur, now: datetime) -> tuple[str | None, dict[str, list[dict]]]:
    """本季每場已結束比賽，兩個時點各一列（含各來源當時的預測）。"""
    from .. import market_anchor as ma
    from ..models import elo, elo_state
    from .anchor_report import load_anchors
    cur.execute("""SELECT id, season, date_utc, home_team_id, away_team_id, home_pts, away_pts FROM games
                    WHERE status = 'final' AND season_stage = ANY(%s) AND home_pts IS NOT NULL AND away_pts IS NOT NULL
                      AND home_pts <> away_pts AND date_utc < %s ORDER BY date_utc, id""", (list(spec.HISTORY_STAGES), now))
    every = cur.fetchall()
    if not every:
        return None, {w: [] for w in shadow.WHENS}
    season = every[-1]["season"]
    _, before = elo_state.replay(SimpleNamespace(game_id=g["id"], season=g["season"], game_time_utc=ensure_utc(g["date_utc"]),
                                                 home_team_id=g["home_team_id"], away_team_id=g["away_team_id"],
                                                 home_pts=g["home_pts"], away_pts=g["away_pts"]) for g in every)
    games = [g for g in every if g["season"] == season]
    cur.execute("""SELECT id, game_id, model_version, created_at, home_win_prob, pred_margin, pred_total, pred_home_h1, pred_away_h1,
                          features_json->>'prediction_as_of_utc' AS as_of,
                          jsonb_build_object('artifact_version', features_json->'artifact_version', 'profile', features_json->'profile',
                            'prediction_kind', features_json->'prediction_kind', 'model_version', features_json->'model_version',
                            'prediction_as_of_utc', features_json->'prediction_as_of_utc', 'predictive_distributions', jsonb_build_object(
                              'margin', jsonb_build_object('distribution', features_json#>'{predictive_distributions,margin,distribution}',
                                                           'scale', features_json#>'{predictive_distributions,margin,scale}'),
                              'total', jsonb_build_object('distribution', features_json#>'{predictive_distributions,total,distribution}',
                                                          'scale', features_json#>'{predictive_distributions,total,scale}'))) AS features_json
                     FROM predictions WHERE game_id = ANY(%s) AND model_version = %s""",
                ([g["id"] for g in games], spec.MODEL_VERSION))
    by_game: dict[int, list[dict]] = {}
    for r in cur.fetchall():
        if r["as_of"]:
            by_game.setdefault(r["game_id"], []).append(r)
    impact = {w: {r["game_id"]: r for r in v["rows"]} for w, v in shadow.load_pairs(cur, now).items()}
    points = {(g["id"], w): shadow.decision_time(g["date_utc"], w) for g in games for w in shadow.WHENS}
    anchors: dict = {}
    for gid in {g["id"] for g in games}:                    # 逐場只比對自己的預測，避免場次 × 全部預測
        pts = sorted({points[(gid, w)] for w in shadow.WHENS})
        anchors[gid] = (pts, by_game.get(gid, []))
    market = _anchors(cur, load_anchors, anchors)
    out: dict[str, list[dict]] = {w: [] for w in shadow.WHENS}
    for g in games:
        tip, (eh, ea) = ensure_utc(g["date_utc"]), before[g["id"]]
        for w in shadow.WHENS:
            f, a, s = shadow.pick_baseline(by_game.get(g["id"], []), tip, w), market.get((g["id"], points[(g["id"], w)])), impact.get(w, {}).get(g["id"])
            out[w].append({
                "game_id": g["id"], "day": tpe_date(tip), "et_day": tip.astimezone(ET).date().isoformat(),
                "home_pts": g["home_pts"], "away_pts": g["away_pts"],
                "formal": f and {"p": float(f["home_win_prob"]), "m": float(f["pred_margin"]), "t": float(f["pred_total"])},
                "impact": s and {"p": s["p"], "m": s["m"], "t": None},
                "elo": {"p": elo.win_prob(eh + elo.HOME_ADVANTAGE - ea), "m": None, "t": None},
                "market": {"p": ma.line_probability(a, "margin", 0)["probability_above"], "m": a["center"]["margin"],
                           "t": a["center"]["total"]} if a and a["status"] == ma.OK else None})
    return season, out


def _anchors(cur, load_anchors, wanted: dict[int, tuple[list, list]], batch: int = 60) -> dict:
    out, ids = {}, sorted(wanted)
    for i in range(0, len(ids), batch):
        part = ids[i:i + batch]
        got = load_anchors(cur, [(gid, t) for gid in part for t in wanted[gid][0]], [p for gid in part for p in wanted[gid][1]])
        out.update({k: v[0] for k, v in got.items()})
    return out


# ------------------------------------------------------------------ #
# 報告                                                                 #
# ------------------------------------------------------------------ #

def build(kind: str, label: str, season: str, rows: dict[str, list[dict]], impact: dict, *, month: str | None = None) -> dict:
    out = {"version": VERSION, "kind": kind, "label": label, "season": season, "changes_model": False,
           "season_to_date": {w: evaluate(v) for w, v in rows.items()}, "impact_shadow": impact}
    if month:
        out["month"] = {w: evaluate([r for r in v if r["day"].strftime("%Y-%m") == month]) for w, v in rows.items()}
        out["alerts"] = alerts(out["month"])
    return out


def due_milestones(cur, season: str, impact: dict, now: datetime) -> list[tuple[str, str]]:
    """[(代號, 標題)]；是否已產生由報告鍵判斷。"""
    out = []
    if impact.get("status") == "READY_FOR_REVIEW":
        out.append((f"{season}-impact-400", "球員實力並行滿 400 場"))
    if (impact.get("total") or {}).get("status") == "READY_FOR_REVIEW":
        out.append((f"{season}-total-400", "總分並行滿 400 場"))
    cur.execute("""SELECT season_stage, count(*) FILTER (WHERE status = 'final') AS done, max(date_utc) AS last,
                          count(*) FILTER (WHERE status <> 'final' AND date_utc > %s) AS ahead
                     FROM games WHERE season = %s GROUP BY season_stage""", (now - timedelta(days=1), season))
    st = {r["season_stage"]: r for r in cur.fetchall()}
    reg, po = st.get("regular"), st.get("playoffs")
    if reg and reg["done"] >= REGULAR_SEASON_MIN_GAMES and not reg["ahead"]:
        out.append((f"{season}-regular-end", "例行賽結束，季後賽前檢視"))
    if po and po["done"] and not po["ahead"] and tpe_date(now).month in (6, 7, 8) and now - ensure_utc(po["last"]) > timedelta(days=7):
        out.append((f"{season}-season-end", "球季結束，整季回顧"))
    return out


def _pct(v) -> str:
    return "—" if v is None else f"{v * 100:.1f}%"


def message(r: dict, site_url: str | None = None) -> str:
    part, span = (r["month"], "本月") if r.get("month") else (r["season_to_date"], "本季")
    lines = [f"📊 <b>模型回顧：{r['label']}</b>", ""]
    for w, e in part.items():
        lines.append(f"<b>{WHEN_ZH[w]}</b>（{span} {e['n_games']} 場）")
        for s, label in SOURCES.items():
            x = e["sources"][s]
            if x["n"]:
                mae = f"，分差誤差 {x['margin_mae']:.1f} 分" if x.get("margin_mae") is not None else ""
                lines.append(f"{label}：猜對 {_pct(x['accuracy'])}（{x['hits']}/{x['n']}）{mae}")
        lines.append("")
    if r.get("month"):
        total = r["season_to_date"]["T-60"]["sources"]["formal"]
        if total["n"]:
            lines += [f"本季累計（賽前 60 分鐘）：正式模型猜對 {_pct(total['accuracy'])}（{total['hits']}/{total['n']}）", ""]
        lines += ["⚠️ 需要調查："] + [f"・{a}" for a in r["alerts"]] if r["alerts"] else ["沒有需要調查的異常。"]
    for name, x in (("球員實力", r["impact_shadow"]), ("總分", r["impact_shadow"].get("total") or {})):
        if x.get("timings"):
            lines.append(f"{name}並行：已比較 {min(t['n'] for t in x['timings'].values())}／{x['review_min_pairs']} 場。")
        if x.get("checks"):
            lines.append(f"{name}符合換上條件，是否換上由你決定。" if all(x["checks"].values()) else f"{name}還不符合換上條件，建議維持現行模型。")
    lines.append("單月場數少，準確率可能只因運氣上下差約 6 個百分點；這份回顧不會自動更改模型。" if r.get("month")
                 else "這份回顧不會自動更改模型。")
    if site_url:
        lines.append(site_url.rstrip("/") + "/performance")
    return "\n".join(lines)


def _exists(cur, key: str) -> bool:
    cur.execute("SELECT 1 FROM model_evaluation_reports WHERE report_key = %s", (key,))
    return cur.fetchone() is not None


def _save(cur, key: str, now: datetime, payload: dict) -> bool:
    from .shadow import dumps
    cur.execute("INSERT INTO model_evaluation_reports VALUES (%s, %s, %s) ON CONFLICT (report_key) DO NOTHING",
                (key, now, dumps(payload)))
    return cur.rowcount == 1


def run(now: datetime | None = None, *, month: str | None = None, revise: str | None = None, dry_run: bool = False,
        send: bool = True) -> dict:
    """month 省略 = 上個月。revise = 更正原因：另存一份，不改舊報告。"""
    from ..db import cursor
    from .shadow import dumps, schema_ready
    now = ensure_utc(now or now_utc())
    month = month or previous_month(tpe_date(now))
    if month >= tpe_date(now).strftime("%Y-%m"):
        raise ValueError("只能回顧已經結束的月份")
    out: dict = {"status": "ok", "created": []}
    with cursor() as cur:
        if not schema_ready(cur):
            return {"status": "WAITING_SCHEMA"}
        impact = {**shadow.summary(cur, now), "total": shadow.total_summary(cur, now)}
        if not dry_run:
            cur.execute("""INSERT INTO model_evaluation_reports VALUES (%s, %s, %s) ON CONFLICT (report_key) DO UPDATE
                           SET generated_at = EXCLUDED.generated_at, payload = EXCLUDED.payload""", (shadow.VERSION, now, dumps(impact)))
        cur.execute("SELECT season FROM games WHERE status = 'final' AND season_stage = ANY(%s) ORDER BY date_utc DESC LIMIT 1",
                    (list(spec.HISTORY_STAGES),))
        latest = cur.fetchone()
        if latest is None:
            return out
        key = f"{VERSION}/{month}"
        if revise:
            n = 2
            while _exists(cur, f"{key}/r{n}"):
                n += 1
            key = f"{key}/r{n}"
        cur.execute("""SELECT EXISTS (SELECT 1 FROM games WHERE status = 'final' AND season_stage = ANY(%s)
                              AND to_char(date_utc AT TIME ZONE 'Asia/Taipei', 'YYYY-MM') = %s) AS ok""",
                    (list(spec.HISTORY_STAGES), month))
        due = [(key, "month", month)] if cur.fetchone()["ok"] and (dry_run or not _exists(cur, key)) else []
        due += [(f"{VERSION}/{code}", "milestone", label) for code, label in due_milestones(cur, latest["season"], impact, now)
                if not _exists(cur, f"{VERSION}/{code}")]
        if due:
            season, rows = load_rows(cur, now)
            for key, kind, label in due:
                if kind == "month":     # 本季累計只算到該月底，之後補產生也得到相同範圍
                    part = {w: [r for r in v if r["day"].strftime("%Y-%m") <= month] for w, v in rows.items()}
                    body = build(kind, f"{int(month[:4])} 年 {int(month[5:])} 月", season, part, impact, month=month)
                    if revise:
                        body["revision_note"] = revise
                else:
                    body = build(kind, label, season, rows, impact)
                if dry_run:
                    out.setdefault("reports", {})[key] = body
                elif _save(cur, key, now, body):
                    out["created"].append(key)
    if send and not dry_run:
        out["sent"] = send_pending(now)
    return out


def send_pending(now: datetime) -> int:
    """近七天的報告若還沒送出 Telegram 就送；同一份只送一次。"""
    from ..config import settings
    from ..db import cursor
    from ..notify.job import send_report
    with cursor() as cur:
        cur.execute("""SELECT report_key, payload FROM model_evaluation_reports WHERE report_key LIKE %s AND generated_at > %s
                        ORDER BY generated_at, report_key""", (VERSION + "/%", now - timedelta(days=RESEND_DAYS)))
        reports = cur.fetchall()
    return sum(send_report(r["report_key"], message(json.loads(r["payload"]), settings.notify_site_url), now=now) for r in reports)


def job() -> dict:
    from ..db import cursor, heartbeat
    out = run()
    with cursor() as cur:
        heartbeat(cur, status="ok", records_updated=len(out.get("created", [])), **HEARTBEAT)
    log.info("[model-review] %s", out)
    return out


def scheduled() -> None:
    if os.getenv("MODEL_REVIEW_ENABLED", "true").lower() not in ("1", "true"):
        return
    from .. import job_process
    job_process.run_isolated("model_review")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="模型定期回顧（預設只預覽，不寫資料庫、不送 Telegram）")
    ap.add_argument("--month", help="YYYY-MM，預設上個月")
    ap.add_argument("--write", action="store_true", help="寫入報告並送 Telegram")
    ap.add_argument("--revise", help="更正原因：另存一份更正版")
    a = ap.parse_args(argv)
    out = run(month=a.month, revise=a.revise, dry_run=not a.write)
    for key, body in out.pop("reports", {}).items():
        print(f"--- {key}（{len(json.dumps(body, ensure_ascii=False).encode())} bytes）\n{message(body)}\n")
    print(json.dumps(out, ensure_ascii=False, default=str))
    return 0
