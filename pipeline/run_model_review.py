#!/usr/bin/env python
"""模型定期回顧（model-review-v1）。

  python run_model_review.py                          # 預覽上個月，不寫資料庫、不送 Telegram
  python run_model_review.py --month 2026-12 --write  # 寫入並送出
  python run_model_review.py --month 2026-12 --revise "更正原因" --write
"""
from core.production.model_review import main

if __name__ == "__main__":
    raise SystemExit(main())
