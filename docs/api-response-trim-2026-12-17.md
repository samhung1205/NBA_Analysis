# 縮小 `/api/games` 與 `/api/decision-board` 回應（2026-12-17）

## 背景

2026-12-17 登入後實測正式站：`/api/games?date=2026-12-17` 約 1.95 MB、2.7–2.9 秒；`/api/decision-board?date=2026-12-17` 約 1.5 MB、約 4 秒（13 場）。DB 端查詢只要幾 ms，時間主要花在孟買 Supabase 與台灣之間的傳輸；同一份資料也計入 Supabase Egress（見 [supabase-egress-2026-11-03.md](supabase-egress-2026-11-03.md)）。

## 量測方式

- **正式資料（唯讀）**：只用彙總 SQL 量列數與欄位長度，並抽出各表 1–2 列樣本（不下載整批資料）。2026-12-17 當天：13 場；最新 open 盤口 420 筆（台彩 71、國際盤 349）；定價 851 列、注碼 851 列；決策快照 1 份、機會 851 列（台彩 153、國際盤診斷 698）；`features_json` 每場約 5.6 KB。
- **本機同量級重現**：記憶體 SQLite（D1 migrations + seed），依上述列數與正式樣本列建 13 場資料，直接呼叫實際的 Hono 路由量回應位元組。修改前的重現結果與正式站一致（games 2.10 MB vs 正式 1.95 MB；board 1.55 MB vs 1.5 MB）。修改前後用同一份資料、同一時間戳各跑一次。
- 前後比對：修改後回應中每一個保留下來的值，都與修改前相同路徑的值逐一比較（33,273 個值，全部相同；只略過 seed 每次產生的時間戳）。

## 修改前每部分大小（本機同量級重現）

`/api/games`：總計 2,101,884 B

| 部分 | 大小 | 前端是否使用 |
|---|---:|---|
| `odds.pricing.markets` 國際盤（349 個市場，含 outcomes 與 sizing） | 1,443,123 B | 列表頁不用；單場頁用 |
| `odds.pricing.markets` 台彩（71 個） | 302,752 B | 用（其中 outcome 的 sizing 只用 `qualification_status`） |
| 全部 outcome 的 `sizing`（含於上兩列） | 945,005 B | 列表頁只用 `qualification_status` |
| `odds.international_books` | 156,977 B | 不用 |
| `markets[].diagnostics`（含於上兩列） | 126,840 B | 不用 |
| `prediction.features` | 80,119 B | 列表頁只用 `data_quality.flags`；單場頁全用 |
| pricing / sizing `definitions` | 19,500 B | 不用 |

`/api/decision-board`：總計 1,551,690 B，其中 `games[].international`（698 列國際盤診斷）1,251,269 B、`games[].taiwan` 276,889 B。決策中心頁的國際盤對照表只讀 莊家 / 選項 / 賠率 / 期望值。

## 修改內容

1. **賽事列表**（`/api/games`、`/api/games/today`、`/api/games/tomorrow`，`src/routes/api.ts`）改為精簡格式，回應加 `view: 'list'`：
   - `prediction.features` 只留 `data_quality`。
   - 不回傳 `odds.international_books` 與國際盤的 `pricing.markets`；`pricing.international_markets_omitted` 標示省略幾個。
   - 不回傳 pricing / sizing 的 `definitions` 與 `markets[].diagnostics`。
   - 台彩 outcome 的 `sizing` 只留 `sizing_id`、`pricing_id`、`betting_day`、`qualification_status`、`mathematically_eligible`、`actionable`、`final_stake_fraction`。
   - `pricing.status`、`unpriced_odds_snapshot_ids`、`odds.sizing` 的狀態 / policy / exposure、`edges` 都在精簡前用完整資料算好，數值不變。
   - **單場 `/api/games/:id` 不變**，仍回傳完整預測、全部 bookmaker 的定價與注碼。
2. **決策中心**（`src/routes/decision.ts`、`src/lib/decision.ts`）：`games[].international` 改為精簡列（`diagnosticOpportunity`），保留識別、莊家、玩法、選項、盤口、賠率、期望值、`decision_status` / `status_group` / `evidence_label` / `scope_kind`、`capacity_valid` 與（物化值為 null 的）金額欄位。**台彩列（`games[].taiwan`）完全不變。**
3. **查詢改選需要的欄位**（D1 與 Postgres 共用 SQL，未用方言專屬語法）：
   - `getLatestPredictions` 改列欄位；決策中心用 `{ withFeatures: false }`，不再讀 `features_json`（原本只為顯示 5 個欄位而讀整段 JSON）。
   - `getLatestOdds`、`getOddsHistory` 不再讀 `raw_json`、`content_hash` 等擷取稽核欄位（每列約 0.5–1 KB，`shapeOdds` 從未輸出）。
   - `getOpportunities` 改列 `shapeOpportunity` 用到的欄位。

未改任何機率、EV、Kelly、額度、`capacity_valid` 的計算或判斷，未改 Python、schema、模型或風控設定。

## 結果

| 回應 | 修改前 | 修改後 | 減少 |
|---|---:|---:|---:|
| `/api/games?date=`（本機同量級重現） | 2,101,884 B | 244,263 B | −88% |
| `/api/decision-board?date=`（本機同量級重現） | 1,551,690 B | 648,198 B | −58% |
| `/api/games?date=`（隔離 D1 seed，3 場） | 102,773 B | 44,149 B | −57% |
| `/api/decision-board?date=`（隔離 D1 seed） | 80,993 B | 63,322 B | −22% |

修改後決策中心的國際盤 698 列約 348 KB、台彩 153 列約 277 KB（未動）。DB→Worker 的傳輸也同時減少（不再讀 `features_json` 給決策中心、不再讀盤口 `raw_json`），這部分沒有單獨量測。

## 驗證

- `npm run build` 通過。
- `npm run test:ui` 40 passed；`npm run test:decision` 19 passed。
- 隔離 D1（暫存 Wrangler state、只含隨機 `SESSION_SECRET` 的 env file、`--binding DATABASE_URL=`、`env -u DATABASE_URL -u SESSION_SECRET`，確認 `db_driver = d1`）：`BASE=http://127.0.0.1:<port> npm run test:api` **166 通過 / 0 失敗**。
  - `scripts/smoke-test.mjs`：D.2 / D.3 的定價與注碼不變量改對單場 `/api/games/:id` 驗證（列表已不含國際盤定價）；新增 4 項：列表只含台彩市場且省略數與單場一致、列表台彩 outcome 數值與單場完全相同、列表 prediction 只留 `data_quality`、決策中心國際盤為精簡列而台彩列完整。
- 瀏覽器：舊版建置與新版建置各開一個隔離 D1 站台（同一份 seed），登入後比對今日賽事（`/?date=`）、單場（`/games/1`）、決策中心（`/decision?date=`）在展開全部 `<details>` 後的 `main` HTML，三頁雜湊完全相同；帳本頁的賽事選單正常，主控台無錯誤。

## 未驗證 / 限制

- **尚未部署**，正式站的實際回應大小與延遲未在修改後量測；上表正式量級數字來自本機重現。上線後應以登入狀態重量 `/api/games?date=` 與 `/api/decision-board?date=` 的大小與時間。
- 本機重現的國際盤列數、欄位長度與正式一致，但 `decision_snapshots.games` 等 JSON 內容是依長度合成，不是正式內容。
- 單場 `/api/games/:id` 未縮小（它需要完整資料）；若之後要再縮，可考慮不回傳 `diagnostics` / `definitions`。
- 若有本專案以外的程式讀列表端點的國際盤定價或完整 `features`，需改讀單場端點；repo 內除前端頁面與 smoke test 外沒有其他使用者。

## 正式部署與實測（2026-12-17）

- 合併進 main `5db2b81`（在 Hyperdrive 與 Placement 之後），Pages `71dd389c`。合併後 `npm run build`、`test:db-retry` 8、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29、`test:ui` 40；隔離 D1 `test:api` 166/166。
- 正式站（登入後，同一個 Chrome，各 3 次）：

| API | 部署前 | 部署後 |
|---|---|---|
| `/api/games?date=2026-12-17`（13 場） | 2,019,831 B；1.30–1.71 秒 | 240,698 B；0.93–1.05 秒 |
| `/api/decision-board?date=2026-12-17` | 1,542,162 B；1.04–1.67 秒 | 653,626 B；1.00–1.12 秒 |
| `/api/games?date=2026-12-18` | 28,169 B；0.24–0.47 秒 | 5,743 B；0.37–0.47 秒 |
| `/api/decision-board?date=2026-12-18` | 10,650 B；0.36–0.62 秒 | 10,650 B；0.32–0.37 秒 |

- 畫面：今日賽事 12/17 全部展開後 13 張比較表、60 列、17 個「賠率過舊」標記、注意事項正常；單場 `/games/22658` 11 張表；決策中心 153 列、國際盤對照 54 列（莊家／選項／賠率／期望值）；帳本表單選單正常。四頁主控台都沒有錯誤；表格沒有 undefined／NaN。
- `/healthz` 200、未登入 `/api/bets` 401、`db_via=hyperdrive`。
