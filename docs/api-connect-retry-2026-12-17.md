# 網站 API 連線逾時重試（2026-12-17）

## 現象

2026-12-16 正式站檢查時，部分 API 回 500（約 10 秒後）或要 24 秒才回應；同一端點其他時候約 1.1–1.7 秒。

## 原因（實際查證）

- Supabase Supavisor 紀錄：2026-12-16 11:43–11:44 UTC 有 11 次連線卡在 SCRAM 密碼驗證握手（`auth_scram_first_wait`、`Timeout while waiting for message in state SCRAM first`），來源是 Cloudflare 出口 IP、`postgres.js`，最後被網站端 10 秒 `connect_timeout` 放棄。前 23 小時為 0 次。
- 網站每個請求開一條新連線到孟買（ap-south-1）的 Session pooler；頁面一次發多個請求時，偶發卡住就會讓那個請求失敗。
- DB 本身負載低：`pg_stat_statements` 自 2026-10-01 起所有查詢合計約占 0.6% 時間；當時 `pg_stat_activity` 只有約 20 條連線（上限 60）。
- 網站 API 程式自 `488dc02` 以來沒變，改版部署不是原因。

## 修正

`src/db/index.ts` 的 Postgres adapter：

- `connect_timeout` 10 → 5 秒。
- 只有 `code === 'CONNECT_TIMEOUT'` 時，同一個請求換一條新連線重試一次；舊連線關閉。並行查詢共用同一條新連線；第二條也逾時就照常拋出。
- 查詢錯誤（例如 unique violation）不重試。
- `postgres.js` 的連線計時器到 ReadyForQuery 才取消，逾時代表還沒送出任何語句（包含交易的 BEGIN），所以重試不會重複寫入或重複執行交易。

最壞情況由「10 秒後 500」變成「約 10 秒後成功或 500」；常見的單次卡住會在約 5–6 秒內完成。

## 驗證

- `npm run test:db-retry`（新增，假 client，不連網）6 項通過；拿掉重試後 4 項失敗。
- 實際 `postgres.js` 連到只接受 TCP 不回應的本機埠，確認錯誤碼是 `CONNECT_TIMEOUT`。
- `npm run build`；`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29、`test:ui` 40 通過。

## 部署（2026-12-17）

- 重試與字級：main `f267f8e`，Pages `762d4150`（production）。第一次在 detached HEAD 執行 `deploy:prod` 被判為 preview（`6312a88e`），改用 `npm run deploy:prod -- --branch main` 才上 production。
- 部署後：`/healthz` 200、`db_driver=postgres`、未登入 `/api/bets` 401，靜態檔與建置一致。

## 改用 Cloudflare Hyperdrive（2026-12-17，使用者同意）

- 免費方案可用：每天 10 萬次查詢（UTC 0 點重置，超過當天經 Hyperdrive 的查詢會失敗，不會自動扣款）、每個設定約 20 條 origin 連線。只有網站經 Hyperdrive；Railway 排程器仍直連 Session pooler。
- 設定 `nba-supabase`（id `5211e943898043e3ad20bbfa04aa8760`）：Supabase **直接連線**（依 Cloudflare 的 Supabase 指南，不經 Supavisor，因此不占排程器的 pooler 名額）、`--caching-disabled`（額度、盤口一律讀即時資料）、`--origin-connection-limit=10`。連線字串由本機設定組出、未輸出；建立時 Cloudflare 已實際連線驗證。
- `wrangler.jsonc` 只在 `env.production` 加 `HYPERDRIVE` binding；本機 `pages dev` 仍用 D1。`getDb` 優先用 binding、否則退回 `DATABASE_URL`；只有 Hyperdrive 時 `SESSION_SECRET` 一樣 fail closed；`/api/system/status` 多回 `db_via`。
- main `bd7c579`，Pages `1e51db50`。
- 驗證：`test:db-retry` 8、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29、`test:ui` 40；隔離 D1 `test:api` 162/162。正式站 `db_via=hyperdrive`，`/healthz` 200、未登入 `/api/bets` 401、四個頁面 200；DB 端 Hyperdrive 常駐約 5 條連線（總約 21／上限 60）。
- 公開的 `/api/system/status` 逐筆約 0.4–0.5 秒（原 1.1–1.3 秒），偶有 1.1 秒。登入後：`/api/bets` 2.1→1.2 秒、`/api/bankroll` 3.4→2.7 秒、`/api/decision-board` 約 4 秒（之前未量）。

## 回滾

- 移除 `env.production.hyperdrive` 後重新部署即退回 `DATABASE_URL`；或 Pages 回滾到 `762d4150`（只有重試與字級）。`DATABASE_URL` secret 保留未動。

## 未驗證／後續

- 長時間的穩定度與每日查詢量尚未觀察；可在 Cloudflare 儀表板的 Hyperdrive 頁看用量。
- 剩下的延遲主要來自每筆查詢都從台灣往返孟買 → 已用下方的 Placement 處理。

## Pages Functions 放在資料庫附近（2026-12-17，使用者同意）

- 先開 `"placement": { "mode": "smart" }`（main `d7f6e62`）：Pages 專案設定已顯示 `smart`，回應有 `cf-placement` 標頭，但持續發流量 20 分鐘仍是 `local-TPE`，Cloudflare 沒有搬移。
- 改用區域提示 `"placement": { "region": "aws:ap-south-1" }`（main `87075aa`，Pages `27229882`）；專案設定顯示 `mode: targeted`。這個模式不回 `cf-placement` 標頭，以速度判斷是否生效。免費。
- 實測（家中網路，各 6 次；登入後各 3 次）：

| 路徑 | 之前 | 之後 |
|---|---|---|
| `/healthz`（不查資料庫） | 0.06–0.09 秒 | 0.21–0.25 秒 |
| 首頁 HTML `/` | 0.05–0.07 秒 | 0.20–0.24 秒 |
| `/api/system/status` | 0.40–0.61 秒 | 0.24–0.27 秒 |
| 單場頁 `/games/1` | 0.54–0.70 秒 | 0.24–0.28 秒 |
| `/api/bets`（登入） | 1.2–1.4 秒 | 0.26–0.45 秒 |
| `/api/bankroll`（登入） | 2.5–2.8 秒 | 0.28–0.44 秒 |
| `/api/decision-board`（登入） | 4.0–4.3 秒 | 1.06–1.15 秒 |
| `/api/games`（登入） | 2.7–2.9 秒 | 1.3–1.4 秒 |

- 代價：不查資料庫的回應多約 0.15 秒；靜態檔 `/static/*` 不經 Functions，不受影響。剩下的時間主要是 1.5–2 MB 的大回應（另案縮小）。
- 部署後：`/healthz` 200、未登入 `/api/bets` 401、`db_via=hyperdrive`、七個頁面 200；登入後決策中心正常載入、無主控台錯誤。
- 回滾：刪掉 `placement` 重新部署，或 Pages 回滾到 `1e51db50`。
- 注意：Placement Hints 在 Pages 文件未明列支援（實測有效）；Supabase 若改區域，要一起改這個值。
