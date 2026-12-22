"""本季回顧：決策時點與當時預測的選取（不連 DB）。"""
from datetime import datetime, timedelta, timezone

from core.production.impact_shadow import decision_time, pick_baseline

UTC = timezone.utc
TIP = datetime(2026, 12, 22, 0, 0, tzinfo=UTC)               # 台灣 12/22 08:00


def row(i, created, as_of=None):
    return {"id": i, "created_at": created, "as_of": (as_of or created).isoformat()}


def test_decision_times_use_the_taiwan_evening_before():
    assert decision_time(TIP, "evening") == datetime(2026, 12, 21, 14, 0, tzinfo=UTC)
    # 台灣凌晨 01:00 開賽仍是前一日 22:00
    assert decision_time(datetime(2026, 12, 21, 17, 0, tzinfo=UTC), "evening") == datetime(2026, 12, 21, 14, 0, tzinfo=UTC)
    assert decision_time(TIP, "T-60") == TIP - timedelta(minutes=60)


def test_baseline_is_the_latest_prediction_that_existed_then():
    at = decision_time(TIP, "evening")
    rows = [row(1, at - timedelta(hours=9)), row(2, at), row(3, at + timedelta(seconds=1)),
            row(4, at - timedelta(minutes=1), as_of=at + timedelta(minutes=5))]
    assert pick_baseline(rows, TIP, "evening")["id"] == 2
    assert pick_baseline(rows, TIP, "T-60")["id"] == 3
    assert pick_baseline(rows[2:3], TIP, "evening") is None
