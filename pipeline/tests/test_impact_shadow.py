"""player-impact-shadow-v1：重播正確性、不用截止後資料、時窗、容量保護、不影響正式預測。"""
import copy
import json
import os
import subprocess
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

import prod_fixtures as fx
from core.models import player_impact as pi
from core.models import temporal_features as tf
from core.production import artifact as art_mod
from core.production import features as pf
from core.production import impact_shadow as s
from core.production import spec

UTC = timezone.utc
VERSION = "ml-v2.0+fixture"


def make_box(h):
    return {(gid, r[1]): (r[2] / 2, r[2] / 3, 2.0, 1.0, r[1] % 7, r[1] % 5, 1.0, 0.5, 1.0) for gid, rows in h.players.items() for r in rows}


@pytest.fixture(scope="module")
def world():
    h = fx.synthetic_league()
    order = sorted(h.games, key=lambda g: g.game_time_utc)
    cutoff = order[-30].game_time_utc + timedelta(hours=5)
    box = make_box(h)
    return h, box, order, s.fit_candidate(h.before(cutoff - spec.TRAINING_GAME_BUFFER), box, cutoff, VERSION)


@pytest.fixture(scope="module")
def both(world):
    h, box, order, cand = world
    cutoff = order[-30].game_time_utc + timedelta(hours=5)
    return s.fit_candidates(h.before(cutoff - spec.TRAINING_GAME_BUFFER), box, cutoff, VERSION)


def same(a, b):
    """候選逐值相同（模型以內容比較）。"""
    import joblib
    return joblib.hash(a) == joblib.hash(b)


def run(world, history=None, box=None, profile="final", i=-5):
    h, b, order, cand = world
    g = order[i]
    as_of = g.game_time_utc - timedelta(minutes=70)
    return s.predict(cand, profile, history or h, box or b, [fx.as_scheduled(g)], [], as_of)[g.game_id]


@pytest.mark.parametrize("profile", ["early", "final"])
def test_replay_matches_a_full_walk_through_every_game(world, monkeypatch, profile):
    h, box, order, cand = world
    g, seen = order[-5], {}
    original = pf.finalize
    monkeypatch.setattr(pf, "finalize", lambda frame, *a: seen.setdefault("frame", original(frame, *a)))
    run(world, profile=profile)
    calib = tf.InjuryCalibrator.from_state(cand["profiles"][profile]["calibrator"])
    b = pi.ImpactBuilder(h.derived, h.players, h.injury_index, tf.make_cutoff(spec.PROFILES[profile]), box=box, calibrator=calib)
    for x in order[:-5]:
        b.features(x)
        b.pending_obs.clear()               # 凍結校準器不再學習
        b.absorb(x)
    row = b.features(g, cutoff=g.game_time_utc - timedelta(minutes=70))
    got = seen["frame"].iloc[0]
    for k in [c for c in row if "_pi_" in c or c.endswith(("_inj_min_lost_recent", "_est_net_rtg_l10"))]:
        assert got[k] == pytest.approx(row[k], nan_ok=True), k


def test_nothing_after_the_information_cutoff_changes_the_prediction(world):
    h, box, order, _ = world
    base, target = run(world), order[-5]
    as_of = target.game_time_utc - timedelta(minutes=70)
    late = {g.game_id for g in order if g.game_time_utc >= as_of - s.RESULT_LAG}
    games = [replace(g, home_pts=g.home_pts + 60) if g.game_id in late else g for g in h.games]
    players = {k: [(r[0], r[1], 1.0, *r[3:]) for r in v] if k in late else v for k, v in h.players.items()}
    index = copy.deepcopy(h.injury_index)
    index = type(index)([x for x in index.snapshots if x.report_time_utc < as_of] + [
        fx.snapshot(9999, as_of, target.game_time_utc, [target.home_team_id, target.away_team_id],
                    {target.home_team_id: [(fx.pid_of(target.home_team_id, k), "Out") for k in range(5)]})])
    changed = replace(h, games=games, players=players, injury_index=index)
    assert run(world, history=changed, box={k: ((99.0,) * 9 if k[0] in late else v) for k, v in box.items()}) == base


def test_a_reported_absence_lowers_the_teams_strength(world):
    h, _, order, _ = world
    g, base = order[-5], run(world)
    out = fx.snapshot(9998, g.game_time_utc - timedelta(minutes=80), g.game_time_utc, [g.home_team_id, g.away_team_id],
                      {g.home_team_id: [(fx.pid_of(g.home_team_id, k), "Out") for k in range(4)]})
    index = type(h.injury_index)([x for x in h.injury_index.snapshots if x.report_time_utc != out.report_time_utc] + [out])
    assert run(world, history=replace(h, injury_index=index))["lost"] != base["lost"]


def test_candidate_trained_after_the_prediction_time_is_rejected(world):
    with pytest.raises(tf.LeakageError):
        run(world, i=-60)


def test_training_rejects_games_inside_the_buffer(world):
    h, box, order, _ = world
    with pytest.raises(ValueError):
        s.fit_candidate(h, box, order[-1].game_time_utc + timedelta(hours=1), VERSION)


def predict_total(world, both, history=None, box=None, profile="final"):
    h, b, order, _ = world
    g = order[-5]
    return s.predict(both["impact"], profile, history or h, box or b, [fx.as_scheduled(g)], [],
                     g.game_time_utc - timedelta(minutes=70), both["total"])[g.game_id]


def test_total_leaves_the_impact_candidate_and_prediction_unchanged(world, both):
    assert same(both["impact"], world[3])
    row = predict_total(world, both)
    total = row.pop("total")
    assert row == run(world) and set(total) == {"t", "h", "now", "lost"} and total["t"] > total["h"] > 50


@pytest.mark.parametrize("profile", ["early", "final"])
def test_total_replay_matches_a_full_walk(world, both, profile):
    from core.models import player_impact as pm
    h, box, order, _ = world
    calib = tf.InjuryCalibrator.from_state(both["impact"]["profiles"][profile]["calibrator"])
    b = pi.ImpactBuilder(h.derived, h.players, h.injury_index, tf.make_cutoff(spec.PROFILES[profile]), box=box, calibrator=calib)
    for x in order[:-5]:
        b.features(x)
        b.pending_obs.clear()
        b.absorb(x)
    g = order[-5]
    b.features(g, cutoff=g.game_time_utc - timedelta(minutes=70))
    now = sum(pm.lineup_value(b.lineups[g.game_id][t]["now"], both["total"]["impact"]) for t in (g.home_team_id, g.away_team_id))
    assert predict_total(world, both, profile=profile)["total"]["now"] == pytest.approx(now, abs=1e-3)


def test_total_failure_never_stops_the_impact_side(world, both, monkeypatch):
    h, box, order, cand = world
    monkeypatch.setattr(s, "_predict_total", lambda *a: 1 / 0)
    assert predict_total(world, both) == run(world)
    cutoff = order[-30].game_time_utc + timedelta(hours=5)
    past = h.before(cutoff - spec.TRAINING_GAME_BUFFER)
    for step in ("_total_timeline", "_fit_total"):
        with monkeypatch.context() as m:
            m.setattr(s, step, lambda *a: 1 / 0)
            out = s.fit_candidates(past, box, cutoff, VERSION)
            assert list(out) == ["impact"] and same(out["impact"], cand)
            with pytest.raises(ZeroDivisionError):
                s.fit_candidates(past, box, cutoff, VERSION, ("total",))
    assert same(s.fit_candidates(past, box, cutoff, VERSION, ("total",))["total"], both["total"])


def test_capture_windows():
    def tpe(*a):
        return datetime(*a, tzinfo=s.TPE)
    lo, hi = s.capture_window(tpe(2026, 12, 23, 22, 5), "evening")
    assert (lo, hi) == (tpe(2026, 12, 24, 0, 0), tpe(2026, 12, 25, 0, 0))
    assert s.capture_window(tpe(2026, 12, 23, 21, 59), "evening") is None
    assert s.capture_window(tpe(2026, 12, 23, 22, 16), "evening") is None
    now = datetime(2026, 12, 23, tzinfo=UTC)
    assert s.capture_window(now, "T-60") == (now + timedelta(minutes=60), now + timedelta(minutes=75))


def pair(p, m, formal_p=.5, formal_m=0.0, day=1):
    return dict(game_id=1, date_utc=datetime(2026, 12, day, tzinfo=UTC), home_pts=110, away_pts=100, p=p, m=m,
                formal_p=formal_p, formal_m=formal_m)


def test_review_conditions(monkeypatch):
    def result(rows, n_final):
        monkeypatch.setattr(s, "load_pairs", lambda *_: {w: {"activated_at": datetime(2026, 12, 1, tzinfo=UTC), "rows": rows,
                                                             "n_final": n_final} for w in s.WHENS})
        return s.summary(None, datetime(2027, 3, 1, tzinfo=UTC))
    better = [pair(.7, 5.0, day=1 + i % 28) for i in range(400)]
    out = result(better, 410)
    assert out["status"] == "READY_FOR_REVIEW" and all(out["checks"].values())
    assert out["timings"]["evening"]["margin_mae_diff"]["mean"] == -5
    assert "checks" not in result(better[:399], 400)
    assert result(better, 500)["checks"]["missing_below_limit"] is False
    worse = result([pair(.4, -1.0, day=1 + i % 28) for i in range(400)], 400)["checks"]
    assert worse["point_estimates_not_worse"] is False and worse["margin_ci_upper_below_limit"] is False


def test_total_review_conditions(monkeypatch):
    def result(t, n=400, n_final=410, h1=100):
        rows = [{**pair(.5, 0.0, day=1 + i % 28), "h1": h1, "t": t, "h": 104.0, "formal_t": 215, "formal_h": 106} for i in range(n)]
        monkeypatch.setattr(s, "load_pairs", lambda *_: {w: {"activated_at": datetime(2026, 12, 1, tzinfo=UTC), "rows": rows,
                                                             "n_final": n_final} for w in s.WHENS})
        return s.total_summary(None, datetime(2027, 3, 1, tzinfo=UTC))
    out = result(213.0)
    assert out["status"] == "READY_FOR_REVIEW" and all(out["checks"].values())
    t = out["timings"]["T-60"]
    assert t["total_mae_diff"]["mean"] == -2 and t["h1_total_mae_diff"]["mean"] == -2 and t["formal"]["total_bias"] == 5
    assert not any(result(216.0, n_final=500)["checks"].values())
    assert "checks" not in result(213.0, n=399) and "h1_total_mae_diff" not in result(213.0, h1=None)["timings"]["T-60"]


def test_disabled_jobs_do_nothing(monkeypatch):
    monkeypatch.delenv("PLAYER_IMPACT_SHADOW_ENABLED", raising=False)
    monkeypatch.setattr("core.job_process.run_isolated", lambda *a, **k: pytest.fail("must not start"))
    monkeypatch.setattr("core.db.cursor", lambda: pytest.fail("must not open the database"))
    s.train_scheduled()
    s.capture_scheduled()


def test_scheduler_process_stays_light_and_paths_match(tmp_path):
    code = ("import sys; from core import scheduling, job_process; scheduling.job_specs(); "
            "from core.production import impact_shadow as s; job_process.run_isolated = lambda *a, **k: print('spawn', a[0]); "
            "s.train_scheduled(); print(sorted({'numpy', 'pandas', 'sklearn', 'joblib'} & set(sys.modules)))")
    (tmp_path / "CURRENT.json").write_text(json.dumps({"artifact_version": VERSION}))
    env = {**os.environ, "PLAYER_IMPACT_SHADOW_ENABLED": "true", "MODEL_ARTIFACT_DIR": str(tmp_path)}
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env=env, check=True, cwd=s.Path(s.__file__).parents[2])
    assert out.stdout.split("\n")[:2] == ["spawn impact_train", "[]"]
    assert s._root() == art_mod.artifact_root() and s._root(tmp_path) == art_mod.artifact_root(tmp_path)


def test_training_stops_after_three_failures(tmp_path, monkeypatch):
    (tmp_path / "CURRENT.json").write_text(json.dumps({"artifact_version": VERSION}))
    monkeypatch.setattr(art_mod, "load_version", lambda *a: (_ for _ in ()).throw(RuntimeError("broken")))
    for _ in range(s.MAX_TRAIN_ATTEMPTS):
        with pytest.raises(RuntimeError):
            s.train(tmp_path)
    assert s.train(tmp_path) == {"status": "GAVE_UP", "artifact_version": VERSION, "kinds": ["impact", "total"]}
    assert s._tries(s.candidate_path(VERSION, tmp_path, "total")) == 1          # 重試時只訓練勝負與分差


def test_total_can_be_switched_off(monkeypatch, tmp_path):
    assert s.missing_candidates(VERSION, tmp_path) == ["impact", "total"]
    monkeypatch.setenv("PLAYER_TOTAL_SHADOW_ENABLED", "false")
    assert s.missing_candidates(VERSION, tmp_path) == ["impact"]


# ---------------- DB ---------------- #

def test_db_train_and_capture_end_to_end(db, tmp_path, monkeypatch):
    h = fx.synthetic_league(games_per_season=60)
    fx.seed_db(db, h)
    cutoff = fx.last_tip(h) + timedelta(hours=5)
    (tmp_path / "CURRENT.json").write_text(json.dumps({"artifact_version": VERSION}))
    monkeypatch.setattr(art_mod, "load_version", lambda *a: SimpleNamespace(bundle={"training_cutoff_utc": cutoff.isoformat()}))
    monkeypatch.setenv("PLAYER_TOTAL_SHADOW_ENABLED", "false")
    assert set(s.train(tmp_path)["bytes"]) == {"impact"}
    monkeypatch.delenv("PLAYER_TOTAL_SHADOW_ENABLED")           # 已有球員實力候選時，只補訓練總分
    kept = s.candidate_path(VERSION, tmp_path).stat().st_mtime_ns
    assert set(s.train(tmp_path)["bytes"]) == {"total"} and s.candidate_path(VERSION, tmp_path).stat().st_mtime_ns == kept
    assert s.train(tmp_path)["status"] == "CURRENT"
    with db.cursor() as cur:
        cur.execute("SELECT now() AS now")
        now = cur.fetchone()["now"]
        for gid, minutes, created in ((9001, 70, 5), (9002, 50, 5), (9003, 71, None)):
            tip = now + timedelta(minutes=minutes)
            fx.add_scheduled(cur, fx.scheduled(gid, tip, 1 + (gid - 9001) * 2, 2 + (gid - 9001) * 2))
            if created:
                at = now - timedelta(minutes=created)
                cur.execute("""INSERT INTO predictions (game_id, model_version, created_at, home_win_prob, pred_margin, pred_total, features_json)
                               VALUES (%s, 'ml-v2.0', %s, .6, 4, 220, %s::jsonb)""",
                            (gid, at, json.dumps({"profile": "final", "artifact_version": VERSION, "prediction_as_of_utc": at.isoformat()})))
    monkeypatch.setattr(s, "MAX_DB_BYTES", 1)
    assert s.capture(tmp_path)["status"] == "DB_LIMIT"
    monkeypatch.setattr(s, "MAX_DB_BYTES", 10 ** 12)
    first = s.capture(tmp_path)
    assert first["captured"] == 2 and list(first["skipped"].values()) == ["no_baseline"] * 2
    assert s.capture(tmp_path)["captured"] == 0
    with db.cursor() as cur:
        cur.execute("SELECT * FROM model_shadow_predictions WHERE experiment_version = 'player-total-shadow-v1/T-60'")
        total = cur.fetchall()
        assert [r["game_id"] for r in total] == [9001] and len(total[0]["payload"]) < 100
        assert set(json.loads(total[0]["payload"])) == {"t", "h", "now", "lost"}
        cur.execute("SELECT * FROM model_shadow_predictions WHERE experiment_version LIKE 'player-impact-%'")
        rows = cur.fetchall()
        assert [r["game_id"] for r in rows] == [9001]             # 9002 已過時窗：不補
        body = json.loads(rows[0]["payload"])
        assert set(body) == {"p", "m", "now", "lost"} and 0 < body["p"] < 1 and len(rows[0]["payload"]) < 100
        cur.execute("SELECT count(*) AS n FROM predictions")
        assert cur.fetchone()["n"] == 2
        assert s.summary(cur, now)["timings"]["T-60"]["n"] == 0 and s.total_summary(cur, now)["timings"]["T-60"]["n"] == 0
        cur.execute("UPDATE games SET status = 'final', home_pts = 120, away_pts = 110, home_h1 = 60, away_h1 = 55 WHERE id = 9001")
        later = now + timedelta(hours=9)
        done, t = s.summary(cur, later)["timings"]["T-60"], s.total_summary(cur, later)["timings"]["T-60"]
        assert done["n"] == t["n"] == 1 and t["formal"]["total_bias"] == -10
        assert t["impact"]["total_mae"] == pytest.approx(abs(json.loads(total[0]["payload"])["t"] - 230), abs=1e-3)
