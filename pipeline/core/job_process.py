"""Run injury fetching, training and scheduled inference in disposable interpreters.

Only the fixed jobs below are accepted. Business logic, database credentials,
artifact paths and Python version are inherited; no shell, pickle or job output
is buffered by the parent. Cheap eligibility checks stay in the scheduler.
"""
from __future__ import annotations

import argparse
import importlib
import json
import logging
import os
from pathlib import Path
import resource
import subprocess
import sys
import time

from .production.predict import HEARTBEAT as PREDICTION_HEARTBEAT

log = logging.getLogger(__name__)
PIPELINE_DIR = Path(__file__).resolve().parents[1]
JOBS = {
    "monitor": ("core.production.observability", "scheduled", 1500,
                dict(source_key="model_monitor", display_name="模型前瞻績效", category="model",
                     expected_interval_min=30)),
    "browser_sync": ("core.odds.browser_sync", "browser_sync_job", 900,
                     dict(source_key="browser_sync", display_name="Chrome 盤口匯入處理器",
                          category="odds", expected_interval_min=1)),
    "pricing": ("core.pricing.job", "pricing_job", 240,
                dict(source_key="market_pricing", display_name="盤口定價（D.2 去水 / edge / EV）",
                     category="model", expected_interval_min=5)),
    "paper": ("core.execution.ledger", "_run_paper", 240,
              dict(source_key="paper_strategy", display_name="Paper strategy ledger（D.4 execution-v1）",
                   category="model", expected_interval_min=5)),
    "shadow": ("core.production.shadow", "scheduled", 55,
               dict(source_key="model_shadow", display_name="獨立影子校正實驗", category="model",
                    expected_interval_min=1)),
    "alerts": ("core.notify.job", "notify_system_alerts_scheduled", 300,
               dict(source_key="notify_telegram", display_name="Telegram 推播（E.1 notify-v1）", category="notify")),
    "injuries": ("core.jobs.daily", "fetch_injuries_job", 600,
                 {"source_key": "nbainjuries", "display_name": "NBA 官方傷病報告", "category": "injury"}),
    "retrain": ("core.production.retrain", "retrain_job", 3600,
                {"source_key": "model_retrain", "display_name": "模型重訓（ml-v2.0）", "category": "model"}),
    "impact_train": ("core.production.impact_shadow", "train_job", 600,
                     dict(source_key="impact_shadow", display_name="球員實力並行預測", category="model",
                          expected_interval_min=24 * 60)),
    "impact_capture": ("core.production.impact_shadow", "capture_job", 240,
                       dict(source_key="impact_shadow", display_name="球員實力並行預測", category="model",
                            expected_interval_min=24 * 60)),
    "model_review": ("core.production.model_review", "job", 600,
                     dict(source_key="model_review", display_name="模型定期回顧", category="model",
                          expected_interval_min=24 * 60)),
    "predict": ("core.production.predict", "predict_upcoming_games_job", 600, PREDICTION_HEARTBEAT),
}


def resident_mib() -> float | None:
    """Current RSS, not the all-time high-water mark. No additional dependency."""
    try:
        if sys.platform.startswith("linux"):
            pages = int(Path("/proc/self/statm").read_text().split()[1])
            return round(pages * os.sysconf("SC_PAGE_SIZE") / 1024**2, 1)
        if sys.platform == "darwin":
            rss = subprocess.check_output(["ps", "-o", "rss=", "-p", str(os.getpid())], text=True)
            return round(int(rss.strip()) / 1024, 1)
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


# 1 vCPU 上數值函式庫若依主機核心數開執行緒，會互相搶 CPU；只限制球員實力工作，不動正式重訓
SINGLE_THREAD_JOBS = ("impact_train", "impact_capture")
SINGLE_THREAD_ENV = {"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}


def _command(job: str) -> list[str]:
    return [sys.executable, "-u", "-m", "core.job_process", job]


def _record_failure(job: str, reason: str, kwargs: dict) -> None:
    from .db import cursor, heartbeat

    meta = dict(JOBS[job][3])
    if job in ("injuries", "retrain"):
        meta["expected_interval_min"] = kwargs.get("expected_interval_min", 30) if job == "injuries" else 7 * 24 * 60
    with cursor() as cur:
        heartbeat(cur, status="error", error=reason, **meta)


# True only in the long-lived scheduler, never inherited by a fresh interpreter.
scheduler_parent = False


def run_isolated(job: str, **kwargs) -> bool | None:
    spec = JOBS[job]  # reject unknown jobs before launching a process
    started, before = time.monotonic(), resident_mib()
    log.info("[memory-worker] %s starting parent_rss_mib=%s", job, before)
    try:
        # Inherit stdout/stderr: PDF / training logs cannot build up in parent RAM.
        extra = {"env": {**os.environ, **SINGLE_THREAD_ENV}} if job in SINGLE_THREAD_JOBS else {}
        subprocess.run(_command(job), input=json.dumps(kwargs), text=True, check=True,
                       cwd=PIPELINE_DIR, timeout=spec[2], **extra)
    except (OSError, subprocess.SubprocessError) as exc:
        if job == "pricing" and isinstance(exc, subprocess.CalledProcessError) and exc.returncode == 3:
            return False
        reason = "worker_timeout" if isinstance(exc, subprocess.TimeoutExpired) else "worker_failed"
        # The prediction job already records model failures with their cause.
        # Report worker infrastructure failures separately.
        if not (job == "predict" and isinstance(exc, subprocess.CalledProcessError) and exc.returncode == 1):
            try:
                _record_failure(job, reason, kwargs)
            except Exception:  # a failed DB must not turn a failed worker into a success
                log.error("[memory-worker] %s could not record failure heartbeat", job)
        raise RuntimeError(f"{job}: {reason}") from None
    finally:
        log.info("[memory-worker] %s finished elapsed_s=%.1f parent_rss_mib=%s",
                 job, time.monotonic() - started, resident_mib())


def _fetch_injuries(now, *, expected_interval_min):
    return run_isolated("injuries", now=now.isoformat(), expected_interval_min=expected_interval_min)


def injury_poll_job() -> None:
    from .jobs.daily import injury_poll_job as poll

    # Keeps the existing next-game / cadence check and idle observability in parent.
    return poll(fetch_job=_fetch_injuries)


def retrain_job() -> None:
    return run_isolated("retrain")


def _scheduled_prediction(kind: str) -> None:
    from .production import activity, predict
    from .timeutil import now_utc

    now = now_utc()
    if not predict.has_prediction_window(kind, now):
        activity.log_skip(f"predict_{kind}", "no_game_in_window")
        return
    run_isolated("predict", kind=kind, now=now.isoformat())


def early_prediction_job() -> None:
    _scheduled_prediction("early")


def final_prediction_job() -> None:
    _scheduled_prediction("final")


def injury_refresh_job() -> None:
    _scheduled_prediction("refresh")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", choices=JOBS)
    args = parser.parse_args(argv)
    from .logging_conf import setup_logging

    setup_logging()
    try:
        payload = json.load(sys.stdin)
        if args.job == "injuries":
            from .timeutil import parse_utc

            if set(payload) != {"now", "expected_interval_min"}:
                raise ValueError("invalid injury worker arguments")
            payload["now"] = parse_utc(payload["now"])
            if payload["expected_interval_min"] not in (15, 30, 60, 120):
                raise ValueError("invalid injury interval")
        elif args.job in ("pricing", "paper"):
            from .timeutil import parse_utc

            if set(payload) != {"now"} or not isinstance(payload["now"], str):
                raise ValueError("timestamp required")
            payload["now"] = parse_utc(payload["now"])
            if payload["now"] is None:
                raise ValueError("invalid timestamp")
        elif args.job == "predict":
            from .production.predict import KINDS
            from .timeutil import parse_utc

            if set(payload) != {"kind", "now"} or payload["kind"] not in KINDS:
                raise ValueError("invalid prediction worker arguments")
            payload["now"] = parse_utc(payload["now"])
            if payload["now"] is None:
                raise ValueError("prediction worker requires a timestamp")
        elif payload != {}:
            raise ValueError("worker takes no arguments")
        module, function, _, _ = JOBS[args.job]
        result = getattr(importlib.import_module(module), function)(**payload)
        if args.job == "pricing" and result.errors:
            return 3  # heartbeat contains details; caller must retry next cycle
        return 0
    except Exception as exc:
        log.error("[memory-worker] %s failed (%s)", args.job, type(exc).__name__)
        return 1
    finally:
        # Close the worker's own pool, never share scheduler connections across PIDs.
        db_module = sys.modules.get("core.db")
        pool = getattr(db_module, "_pool", None)
        if pool is not None:
            pool.close()
        scale = 1024**2 if sys.platform == "darwin" else 1024
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / scale
        log.info("[memory-worker] %s exiting peak_rss_mib=%.1f", args.job, peak)


if __name__ == "__main__":
    raise SystemExit(main())
