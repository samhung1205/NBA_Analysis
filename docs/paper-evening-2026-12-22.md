# 前一晚決策的 paper 版本：execution-v2-evening（2026-12-22）

使用者多半在前一晚決定下注，無法在 T−120～T−60 分之間同步台彩盤口，因此 `execution-v1` 只會累積 `stale_odds`／`no_odds`。新增獨立版本 `execution-v2-evening`，`execution-v1`、`risk-v1` 與模型都不變。

## 規則（在產生任何 evening decision 之前定義）

| 項目 | 定義 |
|---|---|
| 同步時窗 | betting day 前一日 18:00 至 betting day 02:00（Asia/Taipei，以按下同步的時間計，不含 02:00） |
| 決策時間 T | 時窗內第一次成功涵蓋該場比賽的 Chrome 同步的完成時間；同一次同步的比賽一起分配當日額度 |
| 重複同步 | 已決策的比賽不重選；先前未涵蓋的比賽由下一次時窗內同步決策 |
| 沒有同步 | 不產生 decision：沒有觀測，不是 `no_bet` |
| 逾時 | 排程晚於 T 超過 15 分鐘，記為 `decision_window_missed`，不事後補做 |
| 啟用時間 | 台灣 2026-12-22 18:00；之前的同步不補記 |
| 其餘 | `risk-v1`、60 分鐘報價時效、day-start、結算規則與 `execution-v1` 相同 |

改動時窗或選取規則必須使用新的版本字串。手動 HAR 匯入不觸發此版本。

## 實作

- `core/execution/policy.py` 登記新版本；`core/execution/ledger.py` 的 `evening_due_games` 由 `browser_sync_jobs` 與 `odds_fetch_runs` 找出候選，其餘沿用既有重建、注碼與寫入流程。
- 沿用 0007 的三張表，以 `strategy_id` 區分，不需要 migration。兩個版本各自執行，單一版本失敗不影響另一版本或結算。
- 決策中心的「本場前瞻驗證」與前瞻證據仍只顯示 `execution-v1`。前一晚版本目前用指令查看：`run_paper.py --policy execution-v2-evening --report`。

## 選擇依據

2026-27 例行賽 427 場同場配對，比較前一晚 22:00（台灣）與 T−60 當時已存在的預測：勝負命中 64.9% 比 63.2%，log loss 0.6370 比 0.6365（差異 95% 區間 −0.007～0.007），分差 MAE 11.14 比 11.12，總分 MAE 14.69 比 14.70。沒有可測得的差別，不代表前一晚較準。

這個版本只解決「能不能取得證據」。同期國際盤仍較模型準確（log loss 0.606），因此 paper 紀錄累積之前，不能把模型的正 EV 視為下注優勢。使用者自行決定哪幾天同步，結果只代表有同步的日子。

## 驗證

- Python 邏輯測試與隔離 schema 的 paper、排程、瀏覽器同步 DB 測試通過；新增案例涵蓋時窗邊界、第一次同步不重選、未涵蓋場次、逾時、啟用前不補記及兩版本分帳結算。
- 以正式資料唯讀演練選場：12/22 00:40 的同步選出 10 場、同一個 T。本機沒有線上版本的模型檔，未在本機演練正式定價。
- 第一筆正式 evening decision 需等待啟用後的第一次時窗內同步。
