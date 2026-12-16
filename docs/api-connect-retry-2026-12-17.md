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

## 未驗證／未做

- 尚未部署，正式環境的效果還沒觀察。
- 根本做法是 Cloudflare Hyperdrive（在邊緣保留連線，不必每次握手）；屬新增平台服務，需先和使用者討論，未動。
