"""各把握程度的歷史命中率與比分誤差，供網站每場結論引用（docs/game-verdict-2026-12-25.md）。

    cd pipeline && python -m core.jobs.confidence_history

讀 C.5e 的逐季樣本外預測（每季只用更早的球季訓練），不連資料庫、不訓練、不改任何門檻。
輸出要和 public/static/js/common.js 的 PICK_HISTORY 相同；更換正式模型時要另外產生。
"""
import json
from pathlib import Path

import numpy as np
import pandas as pd

from core.production.monitoring import CONFIDENCE_GROUPS

SOURCE = Path(__file__).resolve().parents[2] / "artifacts" / "c5e_oos_predictions.csv.gz"


def summarize(rows: pd.DataFrame, profile: str = "final") -> dict:
    """rows：C.5e 長表（profile, game_id, season, target, pred, y）。勝率剛好 0.5 算看好主隊，和網站相同。"""
    rows = rows[rows["profile"] == profile]
    wide = rows.pivot(index="game_id", columns="target", values=["pred", "y"])
    prob = wide["pred"]["win"]
    fav = np.maximum(prob, 1 - prob)
    hit = (prob >= .5) == (wide["y"]["win"] == 1)
    miss = {t: (wide["pred"][t] - wide["y"][t]).abs() for t in ("margin", "total")}
    bins = {}
    for key, lo, hi in CONFIDENCE_GROUPS:
        group = (fav >= lo) & ((fav < hi) | (hi == 1.0))
        bins[key] = {"n": int(group.sum()), "hits": int(hit[group].sum())}
    return {"seasons": int(rows["season"].nunique()), "marginMiss": round(float(miss["margin"].median())),
            "totalMiss": round(float(miss["total"].median())), "bins": bins}


def main():
    rows = pd.read_csv(SOURCE)
    print(json.dumps({p: summarize(rows, p) for p in ("final", "early")}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
