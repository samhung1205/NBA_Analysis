# 改版進度（數據報風格）

規格：[SPEC.md](SPEC.md)。每一階段完成後停下來回報，經同意再進行下一階段。以下皆為本機修正，**未部署**。

## 階段 0：token、字型、共用外框（2026-12-16）

改了什麼：

- `public/static/style.css`：`:root` 加入 SPEC §2 的 token；新增 `body.theme-paper` 範圍內的外框、字級（`.p-h1`、`.p-h2`…）、按鈕（`.p-btn`、`.p-btn-primary`）、靜態載入佔位（`.p-placeholder`）、紅色 3px 焦點框、`prefers-reduced-motion`。底部分頁列改 5 欄。
- `src/renderer.tsx`：新增 `theme` 參數。`theme: 'paper'` 載入 Barlow Condensed／Noto Sans TC（`display=swap`），輸出新頁首、頁尾與純文字底部分頁列；其他頁面維持原外框。
- 導覽改 5 項：今日賽事、決策中心、傷病、模型戰績、我的帳本（`/ledger`）。舊 nav key `bets`、`bankroll` 歸到「我的帳本」。系統狀態移到頁尾連結（目前頁面為 `/status` 時有 `aria-current`）。舊外框頁尾移除過時的「階段一（網站殼子）」說明行。
- `src/pages/index.tsx`：`/ledger` 先回傳現有資金頁（200，不轉址），階段 5 再合併。
- `public/static/js/common.js`：`NBA.setDataIssue(on)` 控制頁尾「部分資料異常」；paper 外框的帳號／登出改用新樣式，未登入的「登入」連結帶 `next`。
- `decision.js`、`status.js`：這兩頁本來就讀 `system_health`／`/api/system/status`，順帶呼叫 `NBA.setDataIssue`，沒有新增請求。決策中心只看資料來源元件的 `error`／`blocked`／`stale`（不含個人 bankroll、actual exposure 未設定）；系統狀態頁看 operational 來源的 `stale`／`warning`／`blocked`／`error`。

目前沒有任何頁面設定 `theme: 'paper'`；階段 1 起逐頁切換。

驗證：

- `npm run build`；`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（暫存目錄的 Wrangler 設定與 state，排除 `DATABASE_URL`，確認 `db_driver = d1`）：`test:api` 162／162 通過；`/ledger`、`/bets`、`/bankroll`、`/status` 皆 200。
- 瀏覽器：在隔離副本的建置檔暫時把 `/ledger`、`/status` 切成 paper 檢查外框。1024px 與 390px 無橫向捲動；手機隱藏頂部導覽、底部 5 欄；`aria-current` 正確；系統狀態頁在 seed 有過期來源時顯示「部分資料異常」。未切換的首頁維持舊樣式、5 項導覽。主控台只有未登入時資金 API 的既有 401。

未驗證：Barlow Condensed 要等有頁面用到 `--font-num` 才會載入；Windows／Android 字型後備；鍵盤焦點框只檢查了 CSS，未逐項按 Tab 驗證。

### 階段 0 補充（2026-12-16，使用者指示）

新樣式的顏色與字型一律引用 `:root` 變數，頁面與 JS 不寫色碼。新增 `--alert`（資料過期、錯誤，值暫與 `--red` 相同），`--red` 只用於過線與目前導覽。階段 0 的 `.p-btn-primary:hover` 色碼改為 `var(--muted)`，頁尾「部分資料異常」改用 `--alert`。舊主題（深色）原有 CSS 色碼在階段 7 清除前維持不動。

## 階段 1：今日賽事 `/`（2026-12-16）

改了什麼：

- `src/pages/index.tsx`：首頁改用 `theme: 'paper'`；保留 `#games-list`、`#date-picker`、`[data-day-tab]`。
- `public/static/js/common.js` 新增共用函式（階段 3 決策中心沿用）：`homeWinProb`（台彩 ml 已定價用 ml home `model_prob`，否則 `prediction.home_win_prob`）、`favorite`、`confidenceCategory`（具名常數 `PROB_SURE = 0.65`、`PROB_LEAN = 0.55`）、`isCrossing`（只看 `ev_per_unit > 0`）、`marketRows`、`crossState`／`crossTag`、`crossChart`（軸 45%–75%，`push_prob > 0` 不畫圖）、`gameHeadline`、`homeHeadline`、`modelVerdict`、`signedNum`（U+2212 減號）、短隊名 `teamShort`。`reasonText` 加入 SPEC §6 的資料品質旗標中文（`:home`／`:away` 換隊名，未知代碼原樣顯示）。
- `public/static/js/games.js` 重寫：日期分頁（今天／明天／後天＋日期選擇器，場數只顯示在選取日期）、大標、模型近況、分類與排序（寫入 `?cat=`、`?sort=`，0 場停用）、3 場內展開／超過收合、逐場與全部切換、已開賽改顯示實際比分。
- `public/static/style.css`：首頁與共用的表格、過線圖、標籤、錯誤樣式。
- 新增 `scripts/ui-helpers-test.mjs`（`npm run test:ui`），在 Node vm 載入 `common.js` 測試純函式。

與規格不同或規格未定、在此決定的地方：

- 大標與「有過線」只計**未開賽**比賽（已開賽不顯示過線標籤，選項也不能再下）。另加兩種大標：全部已開賽或結束（「N 場，都已開賽或結束」）、有台彩原始盤口但未定價（「N 場，台彩盤口還沒定價」），避免誤說「還沒開盤」。
- 「有過線」與收合列的過線欄包含上半場獨贏（與「任一台彩 outcome」一致）；展開表仍列 5 種玩法。
- 整數盤列（`push_prob > 0`）的「損益兩平」顯示「—」，因為 `raw_implied_prob` 此時不是損益兩平點。
- 「看完整對戰」用外框按鈕：SPEC §2 規定一頁只有一個實心主要按鈕（設計稿每場都是實心）。
- 排序目前選項底線用 `--ink`，不用紅色：SPEC §1 限制紅色只用在過線、過期／錯誤與目前導覽。
- 預設日期：網址沒有 `?date=` 且今天已沒有未開賽或進行中的比賽時，會再讀一次明天（多一次請求，只在這種情況）。沒有新增自動重新整理。
- 頁尾不寫死模型版本；隊名在首頁用短名（勇士、湖人），對照表 `TEAM_SHORT`。

驗證：

- `npm run build`；`test:ui` 18、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`）：`test:api` 162／162，未修改既有測試。
- 瀏覽器（seed 資料）：1440px 與 390px 無頁面橫向捲動，比較表只在自己的區塊內捲動；`?cat=cross&sort=conf` 讀回正確；鍵盤 Enter／Space 切換分類、展開列後焦點留在同一列；全部展開／收合；今天 2 場（1 場進行中、1 場已結束）顯示實際比分與「都已開賽或結束」。主控台沒有本頁錯誤（只有先前開 `/ledger` 未登入的 401）。

未驗證：

- 模型近況區塊：seed 沒有 `prospective-model-v1` 報告，只看到「沒有報告整塊不顯示」；有報告時的呈現與 `stale` 註記未實測。
- 超過 3 場自動收合：seed 每天最多 3 場，只以程式邏輯確認，未用 13 場實測。
- 賠率過舊（`stale_quote`）外框標籤：只有單元測試，seed 沒有這種狀態。
- 文字對比只以 token 值估算（`--muted`／`--paper` 約 6:1、`--red`／`--paper` 約 5:1），未用工具逐項量測。

## 階段 2：單場對戰 `/games/:id`（2026-12-16）

改了什麼：

- `src/pages/index.tsx`：單場頁與「找不到比賽」改用 `theme: 'paper'`；`#game-detail` 保留，伺服器先放靜態佔位。找不到比賽維持 HTTP 200（與原本相同）。
- `public/static/js/game-detail.js` 重寫，依 SPEC §6 由上到下：返回連結／時間／狀態／預測更新時間 → 結論大標、兩隊大比分、勝率條 → 跟台彩比（6 種玩法，「對照 N 家國際盤」展開，標明僅供診斷、不標過線）→ 為什麼看好（`contributions` 依絕對值取前 8 項，負值在左）→ 上下半場對照台彩大小分盤線 → 看之前先留意（本場傷病、資料品質旗標、台彩市場警示、賠率擷取時間）→ 近 10 場分差長條圖與歷史對戰一句話 → 完整資料（收合）：逐節比分、全部定價、理論注碼、盤口變動圖、本場傷病、球隊數據、近況與歷史對戰明細、原始特徵值。原有內容都保留，只換樣式。
- `public/static/js/common.js`：比較表搬成共用 `crossTable`（首頁 5 種、單場 6 種），注意事項 `gameNotes`、圖例 `crossLegend` 共用；新增純函式 `matchupHeadline`、`favMargin`、`topContributions`、`contributionText`、`teamMargins`、`recentHeadline`、`h2hText`、`halvesVsLines`、`intlBooks`、`injuryNotes`、`hasActualScore`；`reasonText` 補上注碼原因（`ev_not_positive`、`game_exposure_scaled` 等）。
- `public/static/js/games.js`：改用共用的 `crossTable`／`gameNotes`，行為不變。
- `public/static/style.css`：`.gd-*` 與共用 `.x-legend`，只引用 `:root` 變數。
- `scripts/ui-helpers-test.mjs`：加 5 項（單場大標順序、因素排序與說明句、近況分差與大標、上下半場對照、國際盤家數與傷病排序），共 23 項。

順便修正（SPEC §6）：

- 未開賽時逐節「實際」欄一律顯示「—」。
- 盤口變動圖的圖例：台彩一個、國際盤一個（獨贏再分主客隊），點圖例會一起隱藏同組；提示框顯示莊家名稱。顏色在執行時讀 CSS 變數。
- 盤口變動圖改成打開「完整資料」才讀 `/api/odds/:id`，沒打開就不發這個請求（原本只要有盤口歷史就會讀）。

與規格不同或規格未定、在此決定的地方：

- **勝率和預測比分指向不同隊時不寫分數。** 勝率來自 logistic 或台彩 ml 定價，比分來自分差模型（SPEC §14.2），偶爾不一致；這時大標寫「模型看好 X」，不寫「贏 N 分」。首頁 `gameHeadline` 一併套用。大比分的深色改跟著比分高的一邊（首頁一併套用）。
- 單場大標兩行：第一行是勝負看法，第二行是過線結論。只有 1 個過線寫「但只有〔選項〕過線」，多個寫「過線的是〔第一個〕等 N 個」。選項文字沿用首頁的 `optionLabel`（例如「上半場大小 小 115.5」），沒有改成設計稿的「上半場小分」，兩頁說法一致。
- 已開賽或已結束：大標寫實際比分（「熱火贏 7 分」「比賽進行中，尼克領先 4 分」），第二行寫模型賽前看好誰與結果是否相符；沒有預測的已結束比賽也先寫結果。比較區不列台彩過線，改說明完整定價在頁尾。
- 上下半場的小標題依差距產生：上半場與盤口差 2 分以上且明顯大於全場時寫「上半場才是分歧所在」，相反時寫「分歧在全場總分」，都在 2 分內寫「總分和台彩盤口接近」，其他寫「上下半場預測」。紅字只用在有過線選項的那一盤。預測總分的下半場欄顯示加總（設計稿是「—」）。
- 近況大標：一隊只贏 3 場以內且兩隊差 3 場以上時寫「〔隊〕只贏 N 場」，差 3 場以上寫「〔隊〕多贏 N 場」，否則「兩隊戰績接近」。長條高度兩隊共用同一比例。
- 「為什麼看好」的數值顯示絕對值，方向由長條左右表示；偏向看好那一邊的長條用 `--ink`，另一邊用 `--bar-weak`。附註說明單位是模型內部的 log-odds。
- 「跟台彩比」下方說明：看好那一邊的不讓分沒過線時，補一句「台彩抽水約 X%，所以模型看好〔隊〕P，仍低於賠率需要的 Q」，數字都是 API 已有的 `market_overround`、`model_prob`、`raw_implied_prob`。
- 傷病注意事項列出「可出賽」以外的所有申報，依確定缺陣 → 很可能缺陣 → 出賽存疑 → 很可能出賽排序；原因保留英文原文。
- 國際盤展開表只列莊家、玩法、選項、賠率、去水後機率、模型機率，不列期望值也不標過線；完整數字在「全部定價」。

驗證：

- `npm run build`；`test:ui` 23、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`）：`test:api` 162／162，未修改既有測試。之後只改了找不到比賽的狀態碼與前端檔案，重啟站台後確認 `/games/999999` 回 200，11 個頁面都回 200 且含「不保證獲利」。
- 瀏覽器（seed 資料，1440px 與 375px）：
  - 未開賽 `/games/1`、`/games/2`：大標、6 種玩法比較表與圖例、國際盤展開（`aria-expanded` 切換）、因素圖、上下半場與紅字、注意事項、近況長條、完整資料展開後盤口變動圖載入，逐節實際欄全是「—」。
  - 進行中 `/games/4`、已結束且沒有預測 `/games/5`：大標寫實際比分；`/games/5` 的完整資料有逐節比分與球隊數據。
  - 375px 無頁面橫向捲動，寬表格只在自己的區塊內捲動；大標不在詞中間斷行。
  - 鍵盤：Enter 開關國際盤、Enter 打開完整資料。
  - 主控台：本頁沒有錯誤，只有既有的 Tailwind CDN 警告（階段 7 移除）。
  - 首頁改用共用比較表後，明天 3 場仍是 13 列、8 個過線標籤。

未驗證：

- seed 的 `contributions` 是舊格式（分數單位、6 項），沒有正式模型的 log-odds 8 項；`data_quality.flags` 在 seed 也沒有，旗標文字只有單元測試。
- 國際盤 seed 只有 1 家（oddsapi），「9 家」的版面與圖例分組只以程式邏輯確認。
- 近況 seed 每隊只有 3–4 場，10 場長條在手機上的寬度未實測。
- 賠率過舊外框、整數盤（`push_prob > 0`）在單場頁沒有 seed 資料，只有首頁共用函式的單元測試。
- 文字對比未用工具逐項量測。

## 階段 3：決策中心 `/decision`（2026-12-16）

改了什麼：

- `src/pages/index.tsx`：`/decision` 改用 `theme: 'paper'`。保留 `#decision-games`、`#decision-date`、`#twsport-sync-button`、`#twsport-sync-status`、`#record-modal-root`，也保留 `#decision-title`、`#decision-refresh`、`[data-dday]`、`#decision-banner`、`#decision-summary`、`#decision-evidence`、`#decision-health`、`#decision-dock` 與 `twsport-sync.js`。新增 `#decision-headline`、`#decision-lede`、`#decision-cta-extra`。
- `public/static/js/decision.js`：重寫畫面，分成大標與警示、額度區、選項表（篩選）、明細、頁尾資料新鮮度與前瞻驗證。以下行為照舊：
  - 記錄草稿與恢復（`nba.decision.recordDraft.v1`、同一個 `client_request_id`）。
  - 409 `confirmation_required` 的勾選與必填原因。
  - 收據。
  - 背景 `inert` 與 Esc 關閉，焦點回到原按鈕。
  - 底部額度列與「下一個可下」。
  - 60 秒與回到分頁的背景刷新，刷新時保留展開、捲動與焦點。
  - `?date=`、401 時連到 `/login?next=`。
- `public/static/js/common.js`：
  - `decisionHeadline`（§7.1 順序）、`decisionOpps`（攤平並依 EV 排序）、`decisionFilter`、`freshnessComponents`、`isStaleOpp`、`yuan`、`DECISION_GROUP_ZH`。
  - `reasonText` 補 `linked_actual_bet`、`over_theoretical_target`、`no_top_up:*` 三種原因的中文。
- `public/static/style.css`：`.dc-*`、`.rec-*`，以及記錄視窗與底部額度列的數據報樣式，只引用 `:root` 變數，過期與錯誤用 `--alert`。
- `scripts/ui-helpers-test.mjs`：加 4 項（大標順序、額度無效不寫金額、排序與篩選、新鮮度元件），共 27 項。

與規格不同或規格未定、在此決定的地方：

- 大標條件照 §7.1。另外加了第一條「這天沒有 NBA 比賽」（沒有比賽時其他條件都不適用）。金額只在每個可操作選項的 `capacity_valid` 都是 true 且 `suggested_stake_amount` 相同時才寫，只有 1 個選項時寫「最多 N 元」，不寫「各自」。
- 主要按鈕：
  - 「重新整理」「前往我的帳本」「前往登入」由頁面另外放一個實心按鈕。
  - 要同步時把 `#twsport-sync-button` 換成實心樣式。
  - 同步功能未設定時，按鈕由 `twsport-sync.js` 停用，這部分照舊。
- 額度區：額度無效時大數字寫「—」，用量條和「已用 X%，上限 8%」仍顯示，但標「（上次計算）」。單筆上限只在有效時顯示。
- 選取的列存在這個分頁的 sessionStorage（依投注日），重新整理後仍選同一列。上下鍵可在列之間移動。
- 明細的「單筆上限」「同場剩餘」只在 `risk_state.capacity_valid` 為 true 時顯示金額，否則寫「—」。「目前可下」在選項 `capacity_valid` 不是 true 時一律寫 0 元並附原因。
- 「先留意」列出：選項 warnings（`seed_fixture` 除外）、`prediction.data_quality_flags`，以及主力缺陣人數。
- 記錄按鈕的實心或外框依 `capacity_valid` 與 `status_group` 決定；按鈕文字照 §7.4 寫「記錄下注」或「我已下注」。
- 版面：容器寬度放不下兩欄時（約 1000px 以下），明細移到表格上方；明細在寬螢幕會黏在畫面上方。表格在 900px 以下只留選項、模型、期望值三欄，對戰與玩法改寫在選項上方。手機的篩選列改成可橫向捲動。
- 頁尾新鮮度固定列 4 項；其他資料來源（國際盤、定價、物化等）只在過期、受阻或錯誤時加列。bankroll 與實際曝險屬於個人資料，不列。

驗證：

- `npm run build`；`test:ui` 27、`test:auth` 16、`test:decision` 19，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`、排除 `DATABASE_URL`）：`test:api` 162／162。之後只改前端靜態檔（CSS 與 `decision.js` 捲動一行），沒有再改頁面標記。
- 瀏覽器（seed 帳號，1366px 與 375px）：
  - 12/17 實際 seed 狀態（`recalculation_pending`）：大標「額度重新計算中」，可下金額全部是「—」或 0 元，記錄按鈕是外框「我已下注」。
  - 在瀏覽器內把回應改成 `capacity_valid` 有效：大標「8 個過線選項」（金額不同，所以不寫金額）；額度 5,000 元、可用資金 97,000 元、單筆上限 2,000 元；明細同場剩餘 3,000 元、目前可下 718 元；記錄按鈕變實心。
  - 記錄流程：開視窗 → 輸入金額時存草稿 → 重新整理後提醒出現 → 繼續記錄時金額還在 → 送出得到 409 → 勾選後送出 → 收據「已記錄 #6」→ Esc 關閉，焦點回到同一個按鈕，背景 `inert` 移除，草稿清除。
  - 12/16（未物化）：大標「決策資料還沒產生」，不顯示金額，列出 2 場沒有台彩選項的原因。登出後顯示「登入後才能看決策中心」，連到 `/login?next=/decision?date=2026-12-17`。
  - 375px：沒有頁面橫向捲動，明細在表格上方，表格 3 欄，底部額度列顯示。
  - 主控台：只有預期的 409 回應紀錄。

未驗證：

- 「先同步盤口，再看 M 個過線選項」（全部過舊）、「先同步台彩盤口」（沒有台彩選項）、「先設定資金」三種大標在 seed 沒有對應資料，只有單元測試。
- 篩選超過 4 場時改用下拉選單，seed 只有 3 場，只確認了按鈕版。
- 真正的同步按鈕流程（Chrome 擴充功能與 `nba:twsport-synced` 事件）在本機沒有設定，按鈕維持停用。
- 測試寫入的 #6 注單只在隔離 D1；沒有在 Python 重新物化後確認「已記錄」狀態的呈現。
- 文字對比未用工具逐項量測。

## 階段 4：模型戰績 `/performance`（2026-12-16）

改了什麼：

- `src/pages/index.tsx`：`/performance` 改用 `theme: 'paper'`，保留 `#metrics-root`、`#model-observability-root`。拿掉 Chart.js 和個人損益（`#pnl-root`、`/api/bets` 請求），頁尾改放「看我的帳本」連結。分頁標題改為「模型戰績（回測 / 績效）」。
- `public/static/js/performance.js`：重寫。`/api/metrics/prospective` 與 `/api/metrics` 並行讀取，依序呈現：
  - 大標與「猜對勝負」
  - Brier 尺標
  - 預測來源比較表
  - 比分誤差
  - 影子實驗發散長條
  - 「各次回測細節」收合區
  - 「預測準，不等於下注會賺」

  兩個 API 各自失敗時，在各自的區塊顯示錯誤與重試按鈕。
- `public/static/js/common.js`：`performanceHeadline`（沿用 `modelVerdict` 的 Wilson 下限判斷）、`BRIER_AXIS`／`brierPos`、`SHADOW_TARGET_ZH`、`shadowSummary`。
- `public/static/style.css`：`.pf-*`，只引用 `:root` 變數，過期報告用 `--alert`。
- `scripts/ui-helpers-test.mjs`：加 3 項（大標三種說法與等待中、Brier 尺標邊界、影子實驗標題與說明句），共 30 項。

與規格不同或規格未定、在此決定的地方：

- 沒有本季報告（seed 的狀態）時大標寫「本季的預測成績還在等資料」，說明歷史回測不代表本季表現；報告 `stale` 時用 `--alert` 標示「這份報告已過期，只供歷史檢視」。
- 「樣本還小，」只在場數少於 200 時加。區間取 `accuracy_wilson_95` 四捨五入到整數百分比。
- Brier 尺標每一筆回測（版本 × 球季）各畫一點，標籤上下交錯；不在前端合併兩季。600px 以下改成由差到好排列的清單，說明改寫「越下面越準」。
- 現行版本取本季報告的 `model_version`。回測版本不同時寫「回測用的是 X，不能直接當成現行版本 Y 的成績」；沒有本季報告時也提醒回測不能直接當成現行版本的成績。
- 賽前 60 分鐘與最早預測的比較句只在兩者場數相同時寫，依 `hits` 差距三種說法。
- 影子實驗說明句：誤差差距（影子 − 正式）為負算「變小」，其他算「持平或略差」。長條比例以 4 項中最大的絕對值為準（至少 0.05）。`READY_FOR_REVIEW` 時寫「樣本已夠人工檢視，但還沒有驗收通過」。
- 比分誤差下的說明用 MAE 數字本身寫成，不引用設計稿的示例數字（例如「模型說贏 5.7 分」）。
- seed 的回測有 `sim_roi`（−1.82%、−2.64%），所以頁尾說明改成「模擬報酬率只在保存了當時台彩盤口的回測才算得出來，見各次回測細節」；全部是空值時才用設計稿的「沒有證據，不是 0」。

驗證：

- `npm run build`；`test:ui` 30、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`、排除 `DATABASE_URL`）：`test:api` 162／162。之後只改 CSS 和 `performance.js` 的一行說明。
- 瀏覽器（1366px 與 375px）：
  - seed 實際狀態（沒有本季與影子報告，有 2 筆 elo 回測）：大標「本季的預測成績還在等資料」，尺標與表格只有擲硬幣與回測，影子實驗寫「還沒啟用」。
  - 在瀏覽器內換成與設計稿相同數字的本季報告與影子報告：大標「近 78 場，模型只比擲硬幣好一點」、55.1%／78 場對 43 場／44% 到 66%、尺標 0.246 實心點、表格 4 列、「只差 3 場」說明、比分誤差 11.2／14.3／8.7、影子長條（半場總分 −0.134 黑色往左）。
  - 報告 `stale` 顯示過期說明；影子狀態 `READY_FOR_REVIEW` 時標題「影子實驗可以檢視了」。
  - 兩個 API 都回 503：顯示兩個錯誤區塊與重試按鈕，按重試後恢復。
  - 鍵盤：Enter 開關「各次回測細節」。375px 沒有頁面橫向捲動，比較表在自己的區塊內捲動。
  - 主控台：本頁沒有錯誤（列出的 401／409 是先前其他頁面的紀錄）。

未驗證：

- 真正 Python 產生的本季與影子報告只用瀏覽器內替換的假資料檢查版面，seed 沒有 `model_evaluation_reports`。
- 回測超過 4 筆時尺標標籤可能互相重疊，只用 2–4 個點看過。
- 個人損益搬到我的帳本是階段 5；目前 `/ledger` 仍是舊的資金頁。
- 文字對比未用工具逐項量測。

## 階段 5：我的帳本 `/ledger`（2026-12-16）

改了什麼：

- `src/pages/index.tsx`：舊的 `/bets`（投注紀錄）與 `/bankroll`（資金）兩頁合併成 `ledgerPage(tab)`。`/ledger`、`/bets`、`/bankroll` 都回 200、不轉址，只差預設分頁（`/bankroll` 預設「資金異動」）。三條路徑都輸出 `#bets-root`、`#bet-form-wrap`、`#bankroll-summary`、`#bankroll-form`，非目前分頁以 `hidden` 隱藏。
- `public/static/js/ledger.js`（新）：合併 `bets.js` 與 `bankroll.js` 的行為。
  - 摘要：大標、已結算／勝敗／投注額／報酬率取 `/api/bankroll` 的 `actual_performance`。可用資金、未結算、今日已用、額度剩取 `summary`。累積損益圖取 `/api/bets` 的 `pnl_curve`（SVG，依實際寬度繪製）。
  - `summary_state.status` 不是 `current` 時顯示「剛有異動，約一分鐘內更新」（`--alert`）。已結算不到 30 筆時寫「N 筆太少，還看不出策略好壞」。
  - 注單分頁：篩選「全部／待結算／已結算／已作廢」，只有已作廢才帶 `include_inactive=1`，含已更正列。每列顯示日期、選項＋對戰＋比分或狀態、賠率、金額、損益、結果、操作。選項下小字是策略判定中文；平台觀察賠率與實際不同時加「平台看到 x.xx」；手動結算加註。
  - 操作沿用原本的流程：
    - 更正：必填原因；遇 409 先勾確認再送；`client_request_id` 固定。
    - 作廢：必填原因。
    - 手動結算：原本是表格裡的下拉選單，改成按鈕開對話框選結果。
  - 手動記錄表單：保留所有欄位、檢查、409 確認（含必填原因）、`client_request_id` 與 `?game_id=` 預選。只有讓分／大小分才顯示盤線欄。
  - 資金異動分頁：異動紀錄表、每日起始資金表（`first_qualified_opportunity` 顯示「第一個合格機會出現時凍結」）、新增異動表單。初次只有「初始資金」並可填幣別；提出、調整、沖銷先開確認對話框，提出用危險色按鈕；錯誤碼對應中文；成功訊息跨重新載入保留。
  - 未登入：整頁只有一個登入提示，`next` 帶原路徑（含查詢字串）。
  - 還沒設定資金且沒有注單時，`/ledger` 直接切到「資金異動」。
- `public/static/js/common.js`：`DAY_START_REASON`、`settledCount`、`ledgerHeadline`、`smallSampleText`。
- `public/static/style.css`：`.lg-*`，只引用 `:root` 變數；沿用決策中心的 `.dc-meter`、`.dc-filter`、`.rec-*` 表單樣式。新增 `.rec-msg.is-ok`。共用的 `NBA.dialog`（作廢、更正、手動結算、出金確認）原本在 paper 頁仍是橘色按鈕與淡色字，加了 `.theme-paper` 覆寫：主要按鈕 `--ink`，作廢與提出用 `--alert`。
- `scripts/ui-helpers-test.mjs`：加 2 項（帳本大標各狀態、30 筆提醒與作廢不算結算），共 32 項。
- `bets.js`、`bankroll.js` 已沒有頁面載入，檔案先保留，等階段 7 清理時刪除。

與規格不同或規格未定、在此決定的地方：

- 大標以 `actual_performance` 為準。物化摘要比注單列表舊時，待結算筆數改用列表的數字；列表已有結算但摘要還沒重算時寫「結算結果約一分鐘內更新」，不寫「還沒有結算結果」。
- 有已結算注單時，大標下加一行「你的實際下注紀錄，不是模型策略的成績」（沿用舊頁的區分）。
- 已作廢列的「紀錄」欄顯示作廢原因；伺服器存的 `corrected:` 前綴顯示為「更正：」。
- 空狀態仍顯示篩選列（設計稿沒有），讓全部注單都被作廢時還能看「已作廢」。「已作廢」的數字要點過一次才會出現，避免多一次請求。
- 對話框關閉、表格重畫後，焦點回到同一筆的同一個按鈕；那筆已不在目前列表時（作廢後）回到分頁鈕。

驗證：

- `npm run build`；`test:ui` 32、`test:auth` 16、`test:decision` 19，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`、排除 `DATABASE_URL`）：`test:api` 162／162；`/ledger`、`/bets`、`/bankroll`、`/bets?game_id=1` 都 200，四個掛載點與「不保證獲利」都在，`data-default-tab` 正確。之後只改 `ledger.js`、`common.js`、CSS。
- 瀏覽器（1440px 與 375px，隔離 D1 的 demo 帳號，資料是 `test:api` 留下的）：
  - 未登入的 `/ledger` 與 `/bets`：只有登入提示，`next=%2Fledger`／`%2Fbets`。
  - 篩選：已作廢列出 `test:api` 留下的已更正列。
  - 手動結算 #2 為「贏」：表格出現 +750，篩選數字更新。
  - 作廢：空白原因被擋，填原因後列入已作廢。
  - 更正：金額改 99,999 → 409 確認區出現並聚焦勾選框 → 勾選後建立新列，舊列標「已更正」。對話框關閉後沒有殘留 `inert`。
  - 手動記錄：大小分顯示盤線欄，未填時被擋並聚焦。金額 50,000 → 409 確認 → 勾選後記錄 #7，換新的 `client_request_id`。
  - 資金異動：存入 500 成功；提出 200 開危險色確認框，Esc 關閉後沒有寫入；確認後伺服器回 `recalculation_pending`，顯示「資金正在重新計算…」，不以過期餘額出金；沖銷 #5 先確認再寫入。起始資金原因顯示「第一筆下注記錄時凍結」。
  - 在瀏覽器內換成設計稿的示意資料：大標「3 筆結算，2 勝 1 敗，目前賺 48 元」、4,948 元、今日已用 1.98%／額度剩 304 元／未結算 100 元、累積損益 +75／−25／+48 與「3 筆太少」。另檢查了空狀態（「還沒有注單，資金 5,000 元」與去決策中心按鈕）、未設定資金（自動切到資金異動、只有初始資金）、`/api/bets` 503（錯誤與重試，按重試後恢復）。
  - 鍵盤：分頁鈕用左右鍵切換並移動焦點，篩選列隨分頁隱藏。375px 沒有頁面橫向捲動，`?game_id=2` 預選正確。
  - 對話框：加覆寫後截圖確認作廢對話框為 paper 樣式（`--alert` 作廢鈕、錯誤訊息 `--alert`）。
  - 主控台：沒有 JS 例外，只有預期的 401／409 網路回應。

未驗證：

- Python 重新物化後的 `actual_performance`（隔離 D1 沒有跑 pipeline），摘要數字只用 seed 的舊快照與瀏覽器內替換的示意資料看過。
- 已結算 30 筆以上、跨很多天的累積損益圖，只看過 3 點。
- 真實台彩同步後的「平台看到」賠率差異只看過 `test:api` 的一筆。
- 文字對比未用工具逐項量測。

## 階段 6：傷病、系統狀態、登入（2026-12-16）

這三頁沒有設計稿，依 SPEC §10 照 token 換樣式，版面與功能不變。

改了什麼：

- `src/pages/index.tsx`：`/injuries`、`/status`、`/login` 改用 `theme: 'paper'`，拿掉 Font Awesome 圖示與 Tailwind class。保留 `#injuries-root`、`#status-root`、`#auth-form`，以及 `[data-inj-tab]`、`#inj-date`、`[data-mode]`、`#auth-submit`、`#auth-msg`、`#name-field`、`#pw-label`。傷病頁分頁標題改為「傷病」。現在 9 個頁面都是 paper。
- `public/static/js/injuries.js`：重寫。
  - 大標依資料寫「今天有 N 名主力缺陣」「今天沒有主力缺陣」或「今天還沒有傷病申報」，下方一行寫隊數、申報筆數和「主力缺陣」的定義。
  - 每隊一段：4px 粗線分隔，表格欄位是球員、位置、狀態、原因、申報時間。球員依狀態由重到輕排序，主力加外框標記。
  - 狀態只用文字加字重：確定缺陣 900、很可能缺陣 700、出賽存疑 500、其他 400 並用 `--muted`。
  - 支援 `?date=`（今天不帶參數）；換日期時忽略較早送出的回應。失敗時顯示錯誤與重試。
- `public/static/js/status.js`：重寫。
  - 大標「N 個即時來源需要處理」用 `--alert`，正常時寫「即時資料來源都正常」。下方是整體、即時來源過期、警告／受阻、歷史回填警告四個數字，再加一行檢查時間、資料庫驅動和階段。
  - 來源分三段：需要處理（段落標題線與標題用 `--alert`）、即時來源、歷史與未使用的來源。每段是一張表，說明、建議動作、上次執行紀錄寫在來源名稱下。
  - 保留：HAR 手動匯入說明、每分鐘自動刷新、頁首「資料異常」判斷。
  - 自動刷新失敗時保留上一份內容，只在上方加錯誤與重試。
- `public/static/js/login.js`：只改樣式相關的部分。
  - 登入／註冊切換改用 `aria-pressed` 與 `hidden`；訊息用 `.rec-msg`。
  - 送出中停用按鈕，失敗後恢復；錯誤優先顯示伺服器的中文 `message`（例如「此網站未開放註冊」）。
  - 註冊的 12 字元、`autocomplete` 切換與 `next` 安全檢查不變。
- `public/static/js/common.js`：`injuryWeight`、`injuriesHeadline`、`sourceIssue`（與頁首「資料異常」同一個判斷）、`sortSources`、`statusHeadline`。
- `public/static/style.css`：
  - 新增 `.ij-*`、`.st-*`、`.lgn-*`，只引用 `:root` 變數。登入表單沿用帳本的 `.lg-form`、`.rec-field`、`.inp`。
  - 600px 以下，傷病與系統狀態的表格改成每列直排（欄名放在值上方），不必左右捲動。
- `scripts/ui-helpers-test.mjs`：加 2 項（傷病大標與字重、系統狀態排序與大標），共 34 項。

與規格不同或規格未定、在此決定的地方：

- API 的 `key_players_out` 包含「確定缺陣」和「很可能缺陣」的先發球員，所以大標寫「主力缺陣」而不是「確定缺陣」，並在大標下說明定義；舊頁也是寫「主力缺陣」。
- 系統狀態的排序由「即時來源在前，再依健康程度」改成「需要處理的即時來源在前，再其他即時來源，最後歷史與未使用」，同段內依名稱排序。
- 「標題線用紅色」用 `--alert`（目前值與 `--red` 相同），因為這是異常狀態。
- 傷病與系統狀態的窄螢幕直排是本階段自己的表格；帳本注單表的同樣問題仍留在待修清單。

驗證：

- `npm run build`；`test:ui` 34、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`、排除 `DATABASE_URL`）：`test:api` 162／162，其中 `/injuries`、`/status`、`/login` 的掛載點與免責聲明檢查都通過。之後只改 JS 文字、`data-label` 與 CSS。
- 瀏覽器（1440px 與 375px）：
  - 傷病：今天 7 隊 9 筆，大標「今天有 4 名主力缺陣」，欄寬各隊一致。
    - 明天分頁：網址變成 `?date=2026-12-17`，`aria-pressed` 跟著切換。
    - `?date=2026-11-01`：顯示沒有申報的說明，兩個分頁鈕都不按下。
    - API 503：顯示錯誤，按重試後恢復。
  - 系統狀態：seed 有 1～2 個異常來源（決策中心物化過期、國際盤警告），排在「需要處理」，大標與標題線是 `--alert`（`rgb(196, 37, 27)`）。換成 503 時保留原內容並加錯誤，重試後恢復。
  - 登入：
    - 切到註冊會顯示名稱欄、密碼最少 12 字元、按鈕「註冊並登入」，切回登入就隱藏名稱欄。
    - 密碼錯誤顯示「email 或密碼錯誤」（`--alert`）。
    - 正確登入後導向 `next` 的 `/ledger?tab=x`；已登入時顯示「已以 … 登入。繼續」。
  - 375px 三頁都沒有頁面橫向捲動，傷病與系統狀態的表格也不需要左右捲動。
  - 主控台：沒有 JS 例外，只有先前頁面預期的 401／409。

未驗證：

- 正式環境的資料來源種類與數量：seed 只有 9 個來源，很多來源同時異常時的版面沒看過。
- 傷病的球員名與原因是來源的英文原文，沒有在這個階段翻譯（版面與功能不變）。
- 375px 時表格外層的捲動區仍有 `tabindex="0"`，但已經不會捲動，讀屏會多停一次。
- 文字對比未用工具逐項量測。

## 階段 7：拿掉 Tailwind CDN、Font Awesome 與不用的 CSS（2026-12-16）

改了什麼：

- `src/renderer.tsx`：
  - 拿掉 Tailwind CDN `<script>`、Font Awesome `<link>`、舊暗色版的 body 與免責聲明分支，以及導覽的 `icon` 欄位。
  - 每頁固定 `body.theme-paper`，字型 preconnect 與 stylesheet 一律載入。`theme` 參數保留但不再有作用。
- `src/index.tsx`：非 API 的 404／500 頁原本是內嵌色碼的暗色頁，改成 `plainPage()` 極簡頁。
  - 只載入 `/static/style.css`，保留「不保證獲利」。
  - 500 頁的錯誤訊息改為先跳脫 HTML 再輸出（原本直接插入）。
- `public/static/js/common.js`：
  - 刪除沒有任何頁面或測試使用的 8 個舊輔助函式：`matchup`、`edgeTierOf`、`edgeBadge`、`statusBadge`、`gameStatusBadge`、`empty`、`error`、`skeletonCards`。
  - `NBA.dialog`、`NBA.confirmationHtml` 的 Tailwind 與 Font Awesome class 改成 paper class：`.dlg-title`、`.dlg-body`、`.dlg-msg`／`.is-error`、`.rec-confirm-title`／`-list`／`-text`。
  - `renderAuthBox` 只留 paper 版。
- `public/static/style.css`：
  - 舊暗色區（約 286 行）改寫成三部分：
    - `:root` token。
    - 等同 Tailwind preflight 的基本重設，預設框線色改用 `--line`。
    - 仍在使用的結構規則：對話框與手機底部抽屜、手機底部分頁列、決策中心底部額度列、觸控尺寸、頁尾狀態、skip link。
  - 刪除不再使用的舊 class：`prob-bar`、`edge-*`、`status-*`、`skeleton`、`stat-table`、`game-card`、`opp-*`、`record-btn`、`detail-grid`、`kv`、`panel`、`exposure-meter`、`icon-btn`、`draft-*` 等，以及 `--edge-*` token 與 Inter 字型。
  - 現在整份 CSS 只有 `:root` 裡有色碼。`.st-steps` 補 `list-style: decimal`，因為重設會把清單符號歸零。
- 刪除 `public/static/js/bets.js`、`bankroll.js`（階段 5 起已不載入，沒有其他引用），也刪掉 `dist/` 裡這兩個檔的建置殘留。

與規格不同或規格未定、在此決定的地方：

- 舊 Tailwind preflight 的預設框線色是 `#e5e7eb`。新重設改用 `--line`，不在 `:root` 外寫色碼；只在有畫框線卻沒指定顏色的元素上才看得出差別，目前比對沒有這種元素。
- 404 頁不套用完整外框（沒有導覽列），避免錯誤頁再呼叫 API；只留回首頁或系統狀態的連結與免責聲明。

驗證：

- `npm run build`；`test:ui` 34、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`、排除 `DATABASE_URL`、`SESSION_SECRET`）：`test:api` 162／162。首頁 HTML 沒有 Tailwind 或 Font Awesome；不存在的網址回 404，頁面只載入 `style.css`。
- 前後比對：每頁先記錄所有可見元素的位置、尺寸、顏色、字型、行高、清單符號、框線與游標，再臨時注入原本的 Tailwind CDN 重記一次，比較兩次結果。差異為 0 就代表新重設和原本完全一樣。
  - 1440px：`/`、`/games/5`（全部展開）、`/decision?date=2026-12-17`（含記錄彈窗）、`/performance`、`/ledger`、`/ledger?tab=bankroll`、`/injuries`、`/status`、`/login`，差異都是 0。
  - 375px：`/`、`/decision`（含底部額度列、底部分頁列、記錄彈窗）、`/ledger`、`/status`，差異都是 0。
- 對話框：
  - 409 確認流程正常：額度驗證不了時顯示粗體標題、項目清單和說明。
  - 帳本「作廢」對話框：
    - 標題 22px、900 字重，並與 `aria-labelledby` 對應。
    - 原因空白時顯示 `.dlg-msg.is-error`，顏色是 `--alert`（`rgb(196, 37, 27)`）。
    - 開啟時焦點在輸入框，背景頁面 `inert`。
    - 按 Esc 關閉後，焦點回到原本按下的按鈕。
- 全站沒有 Font Awesome 元素，手機版頁面沒有橫向捲動。主控台只有預期的 401／404／409，沒有 JS 例外。

實作中修正：

- 第一次刪舊輔助函式時，誤刪了同一段裡的 `money`、`COMPLIANCE_TEXT`、`ORIGIN_TEXT`、`DECISION_STATUS_TEXT`、`DATA_QUALITY_TEXT`、`reasonText`、`checkText`。`test:ui` 擋了下來，已照原內容補回；與舊版逐一比對成員，只少了預定刪除的 8 個。

未驗證：

- 500 錯誤頁：沒有能觸發的頁面錯誤，只看過程式碼與 404 的同一個外框。
- `vite build` 不會清空 `dist/`，所以本機 `dist/static/js/` 還有一個不是本次產生的 `decision 2.js`（10/5 的檔案），沒有刪；`npm run deploy:prod` 會把它一起上傳。已列入待修。
- 字型後備與文字對比與先前階段相同，仍待實測與量測。

## 上線前修正（2026-12-16）

處理待修清單第 1、2、5、6、7 項（第 3、4 項已在階段 7 完成）。

改了什麼：

- 第 1 項，Brier 尺標標籤重疊：
  - `common.js` 新增 `NBA.labelLanes(boxes, gap)`：依標籤實際寬度分層。間距夠時照舊上下交錯，擠在一起時往外開第二、三排，同一排的標籤至少相隔 12px。
  - `performance.js` 新增 `layoutScales()`：量每個標籤寬度後分層，刻度線跟著拉長，尺標上下留白依層數增加。寬度改變（ResizeObserver）或字型載入完成後重新分層。600px 以下原本的清單版不變。
  - 標籤加 `--paper` 底色，外層的長刻度線從內層標籤後面穿過，不壓到字。
- 第 2 項，帳本注單表在手機要左右捲動：
  - 600px 以下注單改成每筆一塊：選項與比賽在最上面；日期、賠率、金額、損益、結果兩排，各自附欄名；更正／作廢／結算在最下面。
  - 已作廢或已更正的列，最下面一格附「原因」欄名。寬版仍是原本的表格。
- 第 6 項，直排後多餘的捲動區：
  - `common.js` 新增 `NBA.syncScrollRegions()`：表格外框改用 `data-scroll-label`。只有內容真的超出寬度時，才加 `role="region"`、`tabindex="0"` 和「…，可左右捲動」；不需要捲動時拿掉，正在聚焦的除外。
  - 頁面內容重畫、`hidden`／`open` 屬性改變（分頁切換、展開）或視窗縮放後，在下一個畫面更新時自動重新判斷。
  - 傷病、系統狀態、帳本三張表與模型戰績比較表都改用這個方式。
- 第 5 項，文字對比：
  - token 組合量測：`--ink`／`--paper` 16.2、`--muted`／`--paper` 6.26、`--muted`／`--selected` 5.47、`--red`／`--paper` 5.19、`--red`／`--selected` 4.54、`--paper`／`--red` 5.19、`--score-dim`（只用於 24px 以上）3.35、`--field-line` 表單框線 4.14。
  - 逐頁掃描所有可見文字的實際前景與背景（含半透明與 opacity），不足 4.5:1（大字 3:1）的只有停用的按鈕。WCAG 不要求停用元件的對比，所以 token 不調整。
  - `--bar-weak`（2.72）、`--bar-dim`（1.92）只用在長條，旁邊都有寫數字，SPEC 只要求文字對比，維持原值。
- 第 7 項，`dist/` 建置殘留：`vite.config.ts` 的 `build({ emptyOutDir: true })` 讓每次建置先清空 `dist/`。建置後 `dist/` 只剩 `_worker.js`、`_routes.json` 和 `public/` 的檔案，`decision 2.js` 已不在。
- `scripts/ui-helpers-test.mjs`：加 1 項，共 35 項。測分層的上下交錯、擠在一起時逐層外推，以及同一排不重疊。

驗證：

- `npm run build`；`test:ui` 35、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29，全部通過。
- 隔離 D1（重建 state、`db_driver = d1`、排除 `DATABASE_URL`、`SESSION_SECRET`）：`test:api` 162／162。之後只改 CSS 與 `common.js` 的監看屬性；最後的建置與瀏覽器驗證用的靜態檔完全相同。
- 瀏覽器：
  - Brier 尺標：在隔離 D1 加 6 筆 Brier 0.2205～0.2240 的回測，共 9 點。
    - 1440px 分成上下各四排，1024px 也是 0 個標籤重疊；標籤不壓到段落標題與比較表。
    - 375px 仍是清單版。
  - 帳本 375px：
    - 每筆的三個操作都在畫面內，頁面沒有橫向捲動。
    - 作廢一筆後，「已作廢」列下方顯示原因。
    - 1440px 仍是表格。
  - 捲動區：
    - 傷病 7 張、系統狀態 3 張表在 375px 與 1440px 都不需要捲動，因此沒有 `tabindex`。
    - 系統狀態在 700px 時表格超出，3 張都變成「…，可左右捲動」的區域。
    - 帳本切到「資金異動」分頁後，兩張超出的表才變成區域。
  - 對比掃描：首頁（今天、明天）、單場（全部展開）、決策中心（含記錄彈窗）、模型戰績、帳本兩個分頁與作廢對話框、傷病、系統狀態、登入、404，1440px 與 375px，結果如上。
  - 主控台沒有 JS 例外。

觀察到但沒改：

- 帳本注單表的「紀錄」欄寫了 `text-align: right`，但被 `.p-table td` 的 `text-align: left` 蓋過，從階段 5 起就一直靠左。目前畫面已經是確認過的樣子，這次不改。

未驗證：

- 尺標分層只用 seed 加的資料測過，正式回測筆數與分布未看過；超過 8 筆擠在一起時層數會更多，尺標會變高。
- 單場對戰、決策中心等頁的表格外框原本就沒有 `role="region"`，手機上可捲動但不能用鍵盤聚焦，不在這次清單內，未改。
- 500 錯誤頁仍未觸發驗證。

## 階段 0–7 檢查修正（`docs/redesign/phase-8/REVIEW-0-7.md` 的 A、B，2026-12-16）

只改網站呈現層。C（`.x-tag-stale` 改用 `--red`）屬於階段 8，這次沒動。

| 項目 | 改了什麼 | 結果 |
|---|---|---|
| A1 決策中心手機版期望值被切 | 容器 600px 以下，過舊標籤的數字和「賠率過舊」上下兩行；選項欄的「對戰・玩法」可換行；400px 以下欄距縮成左 4px、右 8px | 360／390／430px，有 2 個過舊標籤的表格 `scrollWidth` = `clientWidth`（328／358／396） |
| A2 帳本舊注單日期變成今天 | 新增 `NBA.betDay()`：`betting_day` → `date_utc` 換算台北日期 → 「—」；`NBA.monthDay()` 取代 ledger.js 的 `md` | seed 的 #2（`betting_day` 空、開賽 12/17 11:00）顯示 12/17，不再是 12/16；補 3 種情況與跨日測試 |
| A3 首頁、單場頁表格要左右滑 | `NBA.crossTable` 加 `x-cmp`：600px 以下只留 選項（玩法／選項／「賠率 1.75，損益兩平 57.1%」三行）、模型、期望值；過線圖和圖例隱藏。整數盤第三行寫退款機率 | 360／390／430px 首頁 3 張、單場 3 場都不用滑；1440px 仍是 7 欄、圖例在。國際盤對照表照舊左右滑 |
| B1 文字連結 | `:where(.theme-paper) a` 加底線（權重最低，導覽、品牌、底部分頁、按鈕各自的 `none` 會蓋過） | 「開啟台灣運彩」「同步助手設定與限制」「完整系統狀態」「回今日賽事」「決策中心」有底線；導覽、按鈕沒有 |
| B2 條列圓點 | `.gr-notes`、`.gd-notes`、`.dc-notes` 加 `list-style: disc` | 三處都是 disc |
| B3 展開符號 | `.dc-more > summary` 加「＋／－」，比照模型戰績 | 「計算細節」「國際盤對照」都有 |
| B4 大標上方間距 | `.lg`、`.st` 上內距 36px，`.ij` 20px；帳本未登入提示 `.lg-gate` 上內距改 0，避免變成 68px | 帳本、系統狀態、模型戰績大標距頁首都是 36px；傷病頁第一列距頁首 20px |
| B5 1024px 帳本表格被切 | `.lg-panel` 斷點改成容器 1177px（主區塊 < 700px）以下單欄，表單最寬 640px；空狀態的「下方／右邊」改用同一個寬度判斷 | 1024px：表單在表格下方、表格 927/927 不捲動、更正／作廢／結算都在畫面內；1440px 仍左右兩欄（主區塊 706px） |
| B6 注單很長 | 先顯示 20 筆，「顯示更多」每次加 20 筆，焦點移到新出現的第一筆；切換篩選回到 20 筆；累積損益圖移到表格上方 | 42 筆：20 → 40 → 42（按鈕消失）；切到已結算再切回都是 20；390px 頁高 7,535px（原本 40 筆約 12,800px） |
| B7 首頁五五波 | `gameHeadline` 勝率不到 55% 時寫「幾乎五五波，過線的是……」「幾乎五五波，台彩賠率下沒有過線選項。」 | seed 第一場（51.7%）首頁寫「幾乎五五波，過線的是不讓分 湖人 等 3 個。」 |
| B8 找不到哪個來源異常 | 新增 `NBA.healthCauses()`：列出 error、blocked、stale、not_configured 的元件；決策中心頁尾加「造成『部分資料來源異常』的是：……」；頁尾清單與原因用同一份中文名稱 | seed 四項都正常時，頁尾列出「定價、理論注碼、前瞻驗證策略（未設定）、決策物化（過期）」 |
| 小地方：不換行空格 | 選項名稱裡隊名／大小和盤口之間改 U+00A0（`NBA.sideLabel`、決策中心 `sidePlain`、帳本 `optionText`） | 「小 115.5」「塞爾提克 −3.5」不會被拆成兩行 |
| 小地方：已作廢對齊 | `.lg-filters .dc-filter` 垂直置中 | 四個篩選文字底線位置相同（原本差 3px） |
| 小地方：千分位 | 新增 `NBA.signedInt()`，累積損益圖數字、說明文字與注單損益欄都用 | 「−11,025」「+3,820」 |

順帶修的：

- 累積損益圖最低點就是倒數第二筆時，兩個數字和日期疊在一起（加千分位後更寬）。改成兩點距離不到 72px 時只留優先的那個（最後一筆 > 最高 > 最低）。

測試：

- `scripts/ui-helpers-test.mjs` 是本次改版自己加的測試。B7 改了「勝率 52% 有過線」的預期結論句，不換行空格改了 4 個選項字串的預期值，共更新 4 條斷言；另新增 5 個測試（A2、A3、B7、B8、千分位）。主規格要求不改的 `test:api` 沒有動。
- 自動測試：`npm run build` 成功；`test:ui` 40、`test:auth` 16、`test:decision` 19、`test:status` 18、`test:model-reports` 7、`test:twsport-sync` 29 全部通過；隔離 D1（重新產生的 seed）`test:api` 162/162。
- 瀏覽器（隔離站台，Chromium）：A1 為了重現，在暫存 seed 把 2 個過線選項改成 `stale_odds`；B5、B6 在隔離 D1 另外插入 40 筆已結算注單。驗完後用原始 seed 重建再跑 `test:api`。主控台沒有 JS 例外。

未驗證：

- Safari、實體手機。
- 首頁的 `stale_quote` 過舊標籤（seed 沒有），只靠同一條 CSS 規則推定。
- 正式資料很長的隊名加玩法時，決策中心 360px 的選項欄換行後的高度。

## 上線前待修清單（累積，2026-12-16 起）

使用者指示：各階段發現的待修項目不在階段之間修，等全部完成、上線前一起處理。「待修」是已知要改的；「待實測」是目前資料無法驗證、上線前要用真實資料確認的。

待修：

1. ~~模型戰績：回測超過 4 筆時 Brier 尺標標籤可能重疊~~：上線前修正已改成依寬度分層。
2. ~~我的帳本：375px 時注單表要左右捲動~~：上線前修正已改成每筆一塊。
3. ~~`NBA.dialog` 內部仍帶舊 Tailwind class~~：階段 7 已改成 paper class。
4. ~~刪除已不載入的 `bets.js`、`bankroll.js`~~：階段 7 已刪除。
5. ~~全站文字對比量測~~：上線前修正已量測，文字都達標，token 不調整。
6. ~~直排後外層捲動區仍有 `tabindex`~~：上線前修正改成依是否真的需要捲動自動判斷。
7. ~~`dist/` 建置殘留~~：上線前修正讓建置先清空 `dist/`。

待實測：

- 字型：Barlow Condensed 載入與 Windows／Android 後備；鍵盤 Tab 焦點框逐頁按過。（階段 0）
- 今日賽事：模型近況報告與 `stale` 註記、超過 3 場自動收合（13 場）、`stale_quote` 外框。（階段 1）
- 單場對戰：正式模型的 log-odds 8 項 `contributions` 與 `data_quality.flags`、國際盤 9 家的版面、10 場近況長條手機寬度、整數盤 `push_prob`。（階段 2）
- 決策中心：全部過舊／沒有台彩選項／未設定資金三種大標、超過 4 場的篩選下拉、真正的同步按鈕流程、記錄後 Python 重新物化的「已記錄」狀態。（階段 3）
- 模型戰績：真正 Python 產生的本季與影子報告。（階段 4）
- 我的帳本：Python 重新物化後的摘要、30 筆以上的累積損益圖。（階段 5）
- 系統狀態：正式環境很多來源同時異常時的版面。（階段 6）

## 正式上線後調整（2026-12-16）

使用者要求大標與單場比分「小一點點，但不要太小」。只改 `style.css` 字級，顏色、版面不動：

| 元素 | 原本 | 現在 |
|---|---|---|
| 共用大標 `.p-h1`（今日、帳本、傷病、狀態、登入） | clamp(32px, 4.4vw, 56px) | clamp(28px, 3.8vw, 48px) |
| 決策中心大標 | clamp(32px, 4vw, 52px) | clamp(28px, 3.4vw, 44px) |
| 單場對戰大標 `.gd-h1` | clamp(30px, 4vw, 48px) | clamp(26px, 3.4vw, 40px) |
| 模型戰績大標 `.pf-h1` | clamp(32px, 4.4vw, 60px) | clamp(28px, 3.8vw, 50px) |
| 單場比分 `.gd-big` | clamp(120px, 17vw, 232px) | clamp(100px, 14vw, 192px) |

實測（隔離 D1 站台）：360px 與 1440px 下七個頁面都沒有橫向溢出；單場比分 360px 為 100px、1440px 為 192px。`npm run build`、`npm run test:ui`（40）通過。尚未部署。

正式站檢查時新發現、延後處理：

8. 決策中心明細裡收合的「國際盤對照」表（`.dc-intl`）在 1920px 寬比外框寬 15px；本來就在可捲動容器內，內容不會被切掉。

## 下拉選單、表格對齊、傷病原因欄（2026-12-21）

- **下拉選單**：全站同一套（`style.css` 的 `.theme-paper select`），2px 墨線、直角、三角箭頭。支援 `appearance: base-select` 的瀏覽器（Chrome 135+）連展開清單一起套設計；其他瀏覽器展開時沿用系統清單。決策中心、單場頁改用 `.p-select`，移除 `.dc-select`、`.gd-select`。日期欄（`.gp-date`、`.dc-date`）用同一種框線與字型。
- 對話框裡展開選單按 Esc 只收選單、不關對話框（`NBA.isEscape`）。
- **對齊規則**：文字、日期、時間靠左，數字靠右，標題跟自己那欄；最後一欄貼齊右線；靠右的數字欄後面接文字欄時留 32px。系統狀態三張表固定欄寬，上下對齊。
- **今日賽事比賽列**：客隊、預測比分、主隊各自成欄，比分以冒號為中心；模型看好、過線選項改固定欄寬，每列對齊。「賠率過舊」移到標籤下一行。手機改成客隊在上、主隊在下。
- **傷病原因**：換行完整顯示，不截斷（正式資料最長 96 字，桌機兩行）；手機獨占整排。單場頁「原因與警示」原本因 `white-space: nowrap` 優先而不換行，一併修正。

實測（隔離 D1，各頁）：360、375、768、1024、1440px 沒有橫向溢出，可見表格沒有內容溢出儲存格。`npm run build`、離線測試 7 組、隔離 `test:api` 166/166 通過。

## 今日賽事比賽列間距（2026-12-21）

- 客隊改靠右、主隊靠左，以冒號為中心對稱，兩隊離比分都是 20px（原本客隊靠左，隊名短時離比分很遠）。這是「文字靠左」規則的例外。
- 每欄只留內容需要的寬度，剩下的空間平均分到欄與欄之間；「模型看好」的隊名和機率靠近。
- 「台彩過線選項」與箭頭共用最後一欄（290px），靠右、固定離箭頭 16px。最長的選項「上半場讓分 塞爾提克 −10.5 +100.0%」寬 253px，942px 以上的列寬都能排成一行。
- 容器 1000px 以下縮小間距；平板寬度的過線選項對齊比分起點；手機版面不變。

實測（隔離 D1）：360、375、768、1010、1024、1440、1920px 沒有橫向溢出或文字被切。`npm run build` 與離線測試 7 組通過。

## 階段 8.0：盤點（2026-12-21，分支 `redesign/phase-8`）

依 `docs/redesign/phase-8/SPEC.md` 8.0 盤點，程式只多了帳本「顯示更多」上方 16px（`.lg-more`）。行號以 main `15c66d6` 為準；沒寫檔名的行號都是 `style.css`。

### 1. token 以外的顏色

- **寫死的色碼只剩兩個檔案**：`public/static/twsport-sync-help.html:7`（`#020617`、`#e2e8f0`、`#fdba74` ×2、`#94a3b8`）、`public/static/favicon.svg`（`#f97316`、`#7c2d12`，規格允許）。
- `src/`、各頁 JS、`style.css` 的 token 定義以外都沒有色碼、`rgb()`、`hsl()`。具名顏色只有 `transparent` 和 `currentColor`；沒有 Tailwind 顏色 class。
- 規格表有、目前沒有的 token：`--field`、`--on-ink`、`--on-red`、`--on-alert`。
- 色塊上的文字目前用 `--paper`，要換：
  - 改 `--on-ink`：131、188、189、191、225、226（外框）、364、674、675、966、1055
  - 改 `--on-red`：307、314
  - 刪除樣式時一併處理：1059（`.rec-danger`）
- 欄位底色目前是 `--paper`，改 `--field`：199、215（下拉選單）、230（日期）、763（輸入框）。

### 2. `--red` 和 `--alert`

`--red` 共 17 行、20 處：

| 處理 | 行 | 用途 |
|---|---|---|
| 保留 | 265、583 | `.p-red`：大標的過線文字、決策明細期望值、單場頁上下半場表 |
| 保留 | 293、303、304、501 | 過線選項的模型機率、過線圖、圖例 |
| 保留 | 307、314 | 過線標籤（表格、首頁收合列） |
| 改 `--muted` | 126、166、609、732、894 | 連結、頁尾連結、可展開標題的滑過 |
| 改 `--ink` | 129 | 鍵盤焦點外框（已是 3px、位移 2px） |
| 改 `--ink` | 149、244、246 | 導覽、手機分頁列的目前頁面 |

`--alert` 共 24 行、28 處：

| 用途 | 行 | 階段 8 |
|---|---|---|
| 過舊的過線標籤外框和數字 | 310（REVIEW C 段寫的 260）、318（首頁收合列，C 段沒提到） | 先改 `--red`；「賠率過舊」改警示標籤 |
| 首頁收合列「賠率過舊」文字 | 415 | 警示標籤 |
| 資料過期、異常文字 | 167、350、647、744、745、747、824、947、1094、1101、1102、1117 | 警示標籤；線條改 `--ink` |
| 錯誤區塊、表單錯誤、500 頁 | 282、283、773、1050、1158 | 警示標籤加 `--ink` 粗體 |
| 額度條超過上限 | 661、662 | 改 `--ink`，見下方落差 5 |
| 確認區塊上框線 | 768 | `--ink` |
| 作廢、出金確認按鈕 | 1059、1060；`ledger.js:308`、`ledger.js:611`、`common.js:239` | 改用一般主要按鈕 |

「目前排序」底線（372）和「目前可下」金額（`.dc-kv-strong`）已經是 `--ink`，不用改。

### 3. 大字預測比分

| 位置 | 字級 | 程式 |
|---|---|---|
| 首頁收合列 `.gr-num` | 28px（手機 24px） | `games.js:167-190` |
| 首頁展開列 `.gr-big` | 80–108px | `games.js:198-216` |
| 單場頁 `.gd-big`（含 `aria-label`） | 100–192px | `game-detail.js:50-69`、`:90` |

- 三處都用「比分高的一邊」決定深淺，平手時主隊較深；規格改成勝率較高的一邊，整數相同時兩邊都深。
- 寫分差的句子：`common.js:497-498`（首頁）、`common.js:607-608`（單場頁）。改完後 `favMargin` 沒有人用，可刪。測試 `ui-helpers-test.mjs:115`、`:165` 要跟著改。
- 已開賽的比賽另有小字賽前預測（`games.js:218` 14px、`game-detail.js:71` 19px），不屬於大比分。

### 4. 圖表

- Chart.js 只有一張：單場頁盤口變動圖（`game-detail.js:468-542`）。線條、格線、刻度、圖例已從 CSS 變數讀取，但只在畫圖當下讀一次，主題改變時要重畫。
- 提示框沒有設定顏色，用 Chart.js 預設的黑底白字，要補。
- 帳本累積損益圖、過線圖、勝率條、Brier 尺標都是 SVG 或 CSS，換變數就會跟著變。

### 5. 不經過 `renderer` 的頁面

| 頁面 | 現況 |
|---|---|
| 404、500（`src/index.tsx:25-29`） | 有載入 `style.css`；沒有字型連結、favicon、`theme-color`、`common.js` 和共用頁尾 |
| 同步助手說明（`twsport-sync-help.html`） | 自己的行內樣式，固定深色；沒有載入 `style.css`、頁首、頁尾 |

### 和規格的落差

1. **「完整資料」沒有預測分差**。8.2 說拿掉大標的分差後，分差仍在那裡；實際上只有逐節比分表列兩隊預測總分。建議在該表下方加一行「預測分差」。
2. **夜間的視窗遮罩會變成淺灰**。750 用 `--ink` 55% 混透明，夜間 `--ink` 是淺色。建議新增 `--backdrop`，淺色指向 `--ink`、夜間指向 `--paper`，不增加新色值。
3. **123 在 `body` 固定 `color-scheme: light`**，會蓋過 `:root` 的設定，夜間的原生日期圖示和捲軸仍是淺色。8.3 要刪掉這一條。
4. **列印**：規格的 CSS 寫法在夜間會印出夜間版。建議兩段夜間 token 都只套用在螢幕（`@media screen`），列印自然用淺色；Chart.js 圖在列印前重畫。
5. **額度條超過上限**：`--alert` 變成 `--ink` 後，和一般額度條看起來一樣。決策中心上方已有超過上限的警示句，建議加「超過上限」標籤，額度條不另外標示。
6. **切換控制項要放在每頁，但 404、500、說明頁沒有共用頁尾和 `common.js`**。建議切換程式獨立成一支小檔案，三種頁面共用；說明頁改用 `style.css`。
7. **系統狀態大標**（1094）是整句大字，不適合做成標籤。建議大標改 `--ink`，標籤放在各來源的「狀態」欄。
8. 設計稿沒有「顯示模式」控制項、記錄視窗、404 和說明頁的畫面，這些依規格文字和現有元件做。

規格色表的對比已計算：一般文字最低 4.54:1（淺色紅字在選取列上），落後方大比分在頁面底色上最低 3.35:1，都達標。落後方大比分放在 `--selected` 上只有 2.93:1，目前沒有這種組合。

### 帳本「顯示更多」

實測（隔離 D1，注單以攔截回應補成 45 筆）：360、390、768、1440px 按鈕離表格都是 16px，按一次顯示 40 筆，沒有橫向溢出或頁面錯誤。`npm run build` 與離線測試 7 組通過。按鈕和下方說明文字之間仍是 0，這次沒改。

## 階段 8.1–8.3：紅色收斂、整數比分、夜間模式（2026-12-21，分支 `redesign/phase-8`）

尚未合併、尚未部署。沒有改 API、schema 或 Python。

### 8.0 八個落差的處理

1. 「完整資料」的逐節比分表下方加一行「預測分差」。
2. 新增 `--backdrop`：淺色是 `--ink` 55%，夜間是 `--paper` 70%。
3. 拿掉 `body` 的 `color-scheme: light`，由 `:root` 決定。
4. 夜間 token 只放在 `@media screen`，列印固定用淺色；盤口圖在列印前後各重畫一次。
5. 「超過上限」是警示句前的標籤，額度條不另外標示。
6. 防閃白的程式直接寫在每頁 `<head>`，包含 404、500 和說明頁（`src/lib/theme.ts` 的 `THEME_HEAD`；說明頁是靜態檔，內容照抄一份，改的時候兩邊要一起改）。切換控制項是獨立的 `public/static/js/theme.js`，說明頁改用 `style.css`。
7. 系統狀態大標用 `--ink`，標籤放在各來源的「狀態」欄。
8. 設計稿沒有的畫面，依規格文字和現有元件做。

### 做了什麼

- **8.1**：`--red` 只剩過線的文字、標籤和圖。滑過改 `--muted`，焦點外框和目前頁面改 `--ink`。過期、錯誤、超過上限改成黑底白字的 `.p-alert` 標籤（「賠率過舊」「過期」「異常」「錯誤」「超過上限」等）。過舊的過線選項是紅框加「賠率過舊」標籤。作廢、出金按鈕改成一般主要按鈕。
- **8.2**：首頁收合列、展開列和單場頁的大比分改成整數，深色給勝率較高的一邊，整數相同時兩邊都深。大標拿掉分差。小數仍在上下半場表、逐節表和賽前預測小字。
- **8.3**：頁尾「顯示模式」有自動、淺色、夜間，存在瀏覽器的 `nba.theme.v1`，不送 API。瀏覽器不能儲存時照裝置設定，當頁仍可切換。
- **間距**：整數比小數窄，首頁比分欄跟著縮小，隊名和比分維持 20px。決策中心「資料新不新鮮」的異常說明上方加 16px。帳本「顯示更多」下方加 12px。

### 測試

| 項目 | 結果 |
|---|---|
| `npm run build` | 通過 |
| auth／status／model-reports／twsport-sync／decision／ui／db-retry | 16／20／7／29／20／52／8，全部通過 |
| `test:api`（全新的隔離 D1） | 167／167 |
| Python `not db` | 746 通過、**1 失敗** |
| Python `db` | 沒有跑（這次沒有改 Python 或 schema） |

失敗的是 `test_no_exposure_capacity_or_bankroll_math_in_typescript_or_frontend`。同一個測試在改動前的 `15c66d6` 也失敗，抓到的是相同三行：`common.js` 決策大標、`decision.js` 額度、`ledger.js` 可用資金，都是顯示金額時的 `Math.round`，沒有另外計算額度。已於 2026-12-22 修正，見下方。

瀏覽器檢查（Chromium，隔離 D1，模擬裝置深淺色）：

- 13 個畫面在 390、1440px 的淺色和夜間都沒有橫向溢出或頁面錯誤；賽事、決策、單場另看淺色 768、1024px。
- 賠率過舊、過期、資料不完整、超過上限、來源異常、載入錯誤、記錄視窗、作廢視窗，以攔截回應或只填表不送出的方式檢查 1440px（深淺）、360px（淺色）、390px（深淺）。360px 只有國際盤對照表在自己的區塊內左右捲 7px。
- 沒有過線選項時，10 個頁面在兩種模式都找不到紅色（單場頁的圖例不算）。
- 選夜間後換頁，擋掉 `theme.js` 時 9 個頁面的 `<html>` 仍是夜間。自動模式會跟著裝置改變；盤口圖換色正確，列印事件時是淺色。
- 帳本「顯示更多」在 360、390、768、1440px 都是上 16px、下 12px。

### 還沒驗證

- Safari、iPhone 和 Android 實機、實際印出的紙本或 PDF、正式站資料。
- 500 頁沒有實際觸發，只確認它和 404 共用同一個頁面函式。

### 前端金額測試修正（2026-12-22）

- 新增 `NBA.wholeAmount`，只負責把金額四捨五入成整數顯示，`NBA.yuan` 也改用它。原本被抓到的三處，加上帳本注單金額和資金異動金額，都改呼叫這個函式。
- 沒有改測試規則，也沒有改任何額度計算；畫面顯示的數字不變。決策大標改成比較顯示出來的金額，相同才寫「最多 N 元」。
- 重跑結果：`npm run build` 通過，離線 7 組全部通過，`test:api` 167／167（全新的隔離 D1），Python `not db` 747 項全部通過。`db` 測試沒有跑。
- 隔離站確認決策中心額度、大標金額，帳本可用資金、注單和資金異動金額顯示正常，沒有頁面錯誤。
