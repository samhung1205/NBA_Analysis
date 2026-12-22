"""Offline process-boundary regressions: no configured DB or external API is used."""
from datetime import datetime, timedelta
from contextlib import contextmanager, nullcontext
import io
import json
import os
import subprocess
import sys
from types import SimpleNamespace

import pytest

from core import job_process as worker
from core.timeutil import UTC


def test_injury_cadence_gate_still_runs_before_starting_worker(monkeypatch):
    from core.jobs import daily

    calls = []
    monkeypatch.setattr(worker, "run_isolated", lambda *a, **k: calls.append((a, k)))
    monkeypatch.setattr(daily, "injury_poll_job", lambda **k: None)
    worker.injury_poll_job()
    assert calls == []
    now = datetime(2026, 10, 30, 2, 15, tzinfo=UTC)
    monkeypatch.setattr(daily, "injury_poll_job", lambda *, fetch_job: fetch_job(now, expected_interval_min=60))
    worker.injury_poll_job()
    assert calls == [(("injuries",), {"now": now.isoformat(), "expected_interval_min": 60})]


def test_fixed_worker_command_uses_same_interpreter_and_inherits_environment(monkeypatch):
    calls = []
    monkeypatch.setattr(worker.subprocess, "run", lambda *a, **k: calls.append((a, k)))
    monkeypatch.setattr(worker, "resident_mib", lambda: 100.0)
    worker.run_isolated("retrain")
    (args, kwargs), = calls
    assert args == ([sys.executable, "-u", "-m", "core.job_process", "retrain"],)
    assert kwargs["input"] == "{}" and kwargs["check"] is True
    assert kwargs["cwd"] == worker.PIPELINE_DIR and kwargs["timeout"] == 3600
    assert "env" not in kwargs and "capture_output" not in kwargs and "stdout" not in kwargs
    assert not kwargs.get("shell", False)
    with pytest.raises(KeyError):
        worker.run_isolated("unregistered-job")
    worker.run_isolated("impact_train")                       # 1 vCPU：只有球員實力工作限制執行緒
    env = calls[1][1]["env"]
    assert env["OPENBLAS_NUM_THREADS"] == env["OMP_NUM_THREADS"] == "1" and env["PATH"] == os.environ["PATH"]


@pytest.mark.parametrize("job,kwargs,interval", [("injuries", {"expected_interval_min": 15}, 15),
                                               ("retrain", {}, 7 * 24 * 60),
                                               ("predict", {}, 24 * 60)])
def test_failed_worker_heartbeat_keeps_source_and_cadence(monkeypatch, job, kwargs, interval):
    from core import db

    sentinel, calls = object(), []
    @contextmanager
    def cursor():
        yield sentinel
    monkeypatch.setattr(db, "cursor", cursor)
    monkeypatch.setattr(db, "heartbeat", lambda cur, **kw: calls.append((cur, kw)))
    worker._record_failure(job, "worker_timeout", kwargs)
    (cur, fields), = calls
    assert cur is sentinel and fields["status"] == "error"
    assert fields["error"] == "worker_timeout" and fields["expected_interval_min"] == interval
    assert fields["source_key"] == worker.JOBS[job][3]["source_key"]


@pytest.mark.parametrize("job,payload,function", [
    ("injuries", {"now": "2026-10-30T02:15:00+00:00", "expected_interval_min": 15}, "fetch_injuries_job"),
    ("retrain", {}, "retrain_job"),
    ("predict", {"now": "2026-10-30T02:15:00Z", "kind": "final"}, "predict_upcoming_games_job"),
])
def test_child_dispatches_existing_job_without_changing_inputs(monkeypatch, job, payload, function):
    calls = []
    fake = SimpleNamespace(**{function: lambda **k: calls.append(k)})
    monkeypatch.setattr(worker.importlib, "import_module", lambda name: fake)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(payload)))
    assert worker.main([job]) == 0
    assert len(calls) == 1
    if job == "injuries":
        assert calls[0] == {"now": datetime(2026, 10, 30, 2, 15, tzinfo=UTC), "expected_interval_min": 15}
    elif job == "predict":
        assert calls[0] == {"now": datetime(2026, 10, 30, 2, 15, tzinfo=UTC), "kind": "final"}
    else:
        assert calls[0] == {}


@pytest.mark.parametrize("job,payload", [("retrain", {"cutoff": "future"}),
                                         ("injuries", {"now": "bad", "expected_interval_min": 15}),
                                         ("injuries", {"now": "2026-10-30T02:15:00Z", "expected_interval_min": 1}),
                                         ("predict", {"now": None, "kind": "early"}),
                                         ("predict", {"now": "2026-10-30T02:15:00Z", "kind": "arbitrary"})])
def test_child_invalid_request_never_imports_job(monkeypatch, job, payload):
    def must_not_import(name):
        pytest.fail("invalid request reached a job")
    monkeypatch.setattr(worker.importlib, "import_module", must_not_import)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(payload)))
    assert worker.main([job]) == 1


def test_real_child_exits_and_releases_large_allocation(monkeypatch, tmp_path):
    result = tmp_path / "worker.json"
    code = """
import json, os, sys
from pathlib import Path
allocated = bytearray(64 * 1024**2)
Path(sys.argv[1]).write_text(json.dumps({'pid': os.getpid(), 'allocated': len(allocated)}))
print('worker-log-streamed', flush=True)
"""
    monkeypatch.setattr(worker, "_command", lambda job: [sys.executable, "-c", code, str(result)])
    worker.run_isolated("retrain")
    data = json.loads(result.read_text())
    assert data["allocated"] == 64 * 1024**2 and data["pid"] != os.getpid()
    with pytest.raises(ProcessLookupError):
        os.kill(data["pid"], 0)


@pytest.mark.parametrize("mode,reason", [("exit", "worker_failed"), ("timeout", "worker_timeout")])
def test_real_worker_failure_is_reaped_and_marks_error(monkeypatch, tmp_path, mode, reason):
    pid_file = tmp_path / "pid"
    code = """
import os, sys, time
from pathlib import Path
Path(sys.argv[1]).write_text(str(os.getpid()))
if sys.argv[2] == 'exit':
    raise SystemExit(7)
time.sleep(30)
"""
    monkeypatch.setattr(worker, "_command", lambda job: [sys.executable, "-c", code, str(pid_file), mode])
    module, fn, _, meta = worker.JOBS["retrain"]
    monkeypatch.setitem(worker.JOBS, "retrain", (module, fn, 1, meta))
    recorded = []
    monkeypatch.setattr(worker, "_record_failure", lambda *a: recorded.append(a))
    with pytest.raises(RuntimeError, match=reason):
        worker.run_isolated("retrain")
    assert recorded == [("retrain", reason, {})]
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid_file.read_text()), 0)


def test_scheduled_prediction_only_launches_worker_when_due(monkeypatch):
    from core import db, timeutil
    from core.production import activity

    now = datetime(2026, 11, 12, 2, 15, tzinfo=UTC)
    monkeypatch.setattr(timeutil, "now_utc", lambda: now)
    monkeypatch.setattr(db, "cursor", nullcontext)
    calls = []
    monkeypatch.setattr(worker, "run_isolated", lambda name, **kwargs: calls.append((name, kwargs)))

    tip = now - timedelta(hours=1)
    monkeypatch.setattr(activity, "has_eligible_game_between", lambda cur, start, end: start < tip <= end)
    worker.final_prediction_job()
    worker.injury_refresh_job()
    assert not calls

    worker.early_prediction_job()
    tip = now + timedelta(minutes=60)
    worker.final_prediction_job()
    worker.injury_refresh_job()
    assert [kwargs["kind"] for _, kwargs in calls] == ["early", "final"]

    tip = now + timedelta(hours=5)
    worker.final_prediction_job()
    worker.injury_refresh_job()
    assert calls == [("predict", {"kind": kind, "now": now.isoformat()})
                     for kind in ("early", "final", "refresh")]


def test_registering_jobs_never_imports_jvm_or_heavy_model_modules():
    # Fresh interpreter: pytest itself imports numerical modules for other tests.
    code = """
import json, sys
from core.scheduling import build_scheduler
s = build_scheduler(run_on_start=False)
assert len(s.get_jobs()) == len({j.id for j in s.get_jobs()}) >= 21
assert 'nbainjuries' not in sys.modules and 'jpype' not in sys.modules
assert 'core.production.retrain' not in sys.modules
assert 'core.production.inference' not in sys.modules
assert not {'numpy', 'pandas', 'sklearn'} & sys.modules.keys()
"""
    env = {**os.environ, "DATABASE_URL": "postgresql://invalid:invalid@127.0.0.1:1/none", "PYTHON_DOTENV_DISABLED": "1"}
    subprocess.run([sys.executable, "-c", code], cwd=worker.PIPELINE_DIR, env=env, check=True, timeout=30)


@pytest.mark.parametrize("name", ["pricing", "paper", "shadow", "alerts", "monitor", "browser_sync"])
def test_light_scheduler_dispatch(monkeypatch, name):
    calls = []
    payload = {"now": "2026-12-15T02:15:00Z"} if name in ("pricing", "paper") else {}
    def execute(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(errors=[])
    fake = SimpleNamespace(**{worker.JOBS[name][1]: execute})
    monkeypatch.setattr(worker.importlib, "import_module", lambda _: fake)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(payload)))
    assert worker.main([name]) == 0
    assert calls == ([{"now": datetime(2026, 12, 15, 2, 15, tzinfo=UTC)}] if payload else [{}])


def test_failed_pricing_keeps_specific_heartbeat_and_retries(monkeypatch):
    def failed(*args, **kwargs):
        raise subprocess.CalledProcessError(3, ["pricing"])
    monkeypatch.setattr(worker.subprocess, "run", failed)
    monkeypatch.setattr(worker, "resident_mib", lambda: 0)
    monkeypatch.setattr(worker, "_record_failure", lambda *args: pytest.fail("overwrote pricing error"))
    assert worker.run_isolated("pricing", now="2026-12-15T02:15:00Z") is False


def _stats_fixture(dates):
    from nba_api.stats.endpoints import scoreboardv3
    return os.getpid(), dates


def test_stats_endpoint_is_disposable(monkeypatch):
    from core.jobs.games_sync import _stats_call
    from core.sources import nba_stats
    import pickle

    monkeypatch.setattr(worker, 'scheduler_parent', True)
    dates = [datetime(2026, 12, 18, tzinfo=UTC).date()]
    pid, result = _stats_call(_stats_fixture, dates)
    assert pid != os.getpid() and result == dates
    for fetch in (nba_stats.fetch_box_advanced, nba_stats.fetch_box_traditional, nba_stats.fetch_games_for_et_dates):
        assert pickle.loads(pickle.dumps(fetch)) is fetch


@pytest.mark.parametrize("queued", [True, False])
def test_browser_probe_releases_before_dispatch(monkeypatch, queued):
    from core import db
    from core.odds import browser_sync as sync

    events = []

    class Cursor:
        connection = None

        def execute(self, sql, *args):
            events.append(sql)

        def fetchone(self):
            if events[-1].startswith("SELECT 1 "):
                return {"one": 1} if queued else None
            return {"ok": True}

    cur = Cursor()
    monkeypatch.setenv("TWSPORT_SYNC_ENABLED", "true")
    monkeypatch.setattr(worker, "scheduler_parent", True)
    monkeypatch.setattr(worker, "run_isolated", events.append)
    monkeypatch.setattr(db, "cursor", lambda: nullcontext(cur))
    monkeypatch.setattr(db, "heartbeat", lambda *a, **kw: events.append(kw["status"]))
    monkeypatch.setattr(sync._ConnectionDb, "cursor", lambda self: nullcontext(cur))
    sync.browser_sync_job()
    assert "ok" in events and not any("SELECT *" in s for s in events)
    assert "pg_advisory_unlock" in events[-2 if queued else -1]
    assert ("browser_sync" in events) == queued


def test_monitor_isolated_when_enabled(monkeypatch):
    from core.production import observability
    monkeypatch.setattr(worker, "scheduler_parent", True)
    calls = []
    monkeypatch.setattr(worker, "run_isolated", calls.append)
    monkeypatch.setenv("MODEL_MONITOR_ENABLED", "false")
    assert observability.scheduled() == {"status": "DISABLED"}
    monkeypatch.setenv("MODEL_MONITOR_ENABLED", "true")
    observability.scheduled()
    assert calls == ["monitor"]


def test_simultaneous_startup_jobs_share_one_pool(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    import time
    from core import db

    start = Barrier(6)
    created = []

    def make_pool(*args, **kwargs):
        pool = object()
        created.append(pool)
        time.sleep(0.05)
        return pool

    def get(_):
        start.wait(timeout=5)
        return db.get_pool()

    monkeypatch.setattr(db, "_pool", None)
    monkeypatch.setattr(db, "ConnectionPool", make_pool)
    with ThreadPoolExecutor(max_workers=6) as executor:
        pools = list(executor.map(get, range(6)))
    assert len(created) == 1 and all(pool is created[0] for pool in pools)
