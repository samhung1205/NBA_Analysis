#!/usr/bin/env python
"""market-anchor-v1 前瞻報告（唯讀；不重訓、不寫資料庫、不呼叫 Odds API）。

  python run_market_anchor.py
"""
import json

from core.production.anchor_report import report


def main():
    try:
        body = report()
    except Exception as exc:  # noqa: BLE001 — DB exception 可能帶入連線資訊，僅輸出錯誤類別
        print(json.dumps({"status": "FAIL", "error_type": type(exc).__name__}))
        return 1
    print(json.dumps(body, ensure_ascii=False, indent=2, default=str, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
