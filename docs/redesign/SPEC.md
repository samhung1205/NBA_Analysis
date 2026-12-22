# NBA 預測平台改版規格：數據報風格

版本：2026-12-16。對照的程式版本：`488dc02`。

這份規格給 Claude Code 使用。範圍是**網站呈現層**：`src/renderer.tsx`、`src/pages/index.tsx`、`public/static/`。不改模型、定價、風控、資料庫結構和 pipeline。

設計稿原始檔在 `docs/redesign/reference/*.dc.html`。它們是設計工具的格式，不能直接當成網站執行；請從裡面讀精確的字級、間距、顏色和標記結構。數字是 2026-12-16 的快照，其中**資金金額已換成範例值**，不可寫進程式。

---

## 1. 不可違反的規則

1. **前端不做風控數學。** 沿用 `AGENTS.md`：機率、去水、EV、Kelly、exposure、剩餘額度、資金彙總只由 Python 計算。前端只能讀取、格式化、分組、排序、比較已經算好的值。
2. **「過線」只看 `ev_per_unit > 0`。** 不可用 `edge_vs_fair` 判斷，也不可在前端用模型機率和賠率重算。
3. **能不能下、能下多少，只看 `/api/decision-board`。** 首頁和單場頁不顯示金額。
4. **`capacity_valid` 不是 `true` 時，不顯示任何可下金額。**
5. **過線不是下注建議。** 免責聲明要留在每一頁，內容需包含「不保證獲利」（smoke test 會檢查）。
6. **沒有台彩盤口就說沒有。** 不用國際盤代替，也不把「沒有證據」顯示成 0。
7. 不增加首頁的 API 請求數。每次只讀目前選取日期的 `/api/games?date=`，不為了顯示其他日期的場數而預先抓取（見 `docs/supabase-egress-2026-11-17.md`）。
8. 正式部署、正式 migration、寫入正式資料都不在授權範圍內。

### 與現行原則不同的地方

`public/static/style.css` 和 `common.js` 的註解寫明，目前避免用綠色或火焰等「鼓勵」訊號。新設計用**實心紅標籤**，這是刻意的改變，並有三個限制：

- 紅色只用在決策中心**可下**的選項：模型過線，而且國際盤也支持（2026-12-22 起，[decision-v2](../decision-v2-design-2026-12-22.md)）。過期與錯誤用 `--alert`，目前頁面用墨色。
- 模型過線本身用墨色外框與字重，不用紅色；盤口過舊時加「賠率過舊」標籤。今日賽事與單場頁沒有紅色。
- 損益的正負不用紅綠色，只用正負號和字重。

---

## 2. 設計 token

放在 `style.css` 的 `:root`。

```css
:root {
  --paper: #F1F3F2;      /* 頁面底色 */
  --ink: #12171A;        /* 文字、粗線、主要按鈕 */
  --muted: #515B5F;      /* 次要文字 */
  --line: #C2CACA;       /* 細線 */
  --selected: #DFE5E4;   /* 選取列、滑過 */
  --red: #C4251B;        /* 決策中心可下的選項 */
  --score-dim: #7B868A;  /* 落後方的大比分，只用在 24px 以上 */
  --bar-dim: #A9B3B5;    /* 勝率條的另一邊 */
  --bar-weak: #8B9699;   /* 把握不足 65% 的長條 */
  --field-line: #6B777B; /* 表單框線 */

  --font-text: 'Noto Sans TC', 'PingFang TC', 'Microsoft JhengHei', sans-serif;
  --font-num: 'Barlow Condensed', 'Arial Narrow', sans-serif;
}
```

字型用 Google Fonts：Barlow Condensed 500／600／700／800，Noto Sans TC 400／500／700／900，加 `display=swap`。

| 用途 | 字級 | 字重 |
|---|---|---|
| 頁面大標 h1 | `clamp(32px, 4.4vw, 56px)`，行高 1.18 | 900 |
| 區塊標題 h2 | 32px | 900 |
| 單場結論句 | 22px | 900 |
| 內文 | 15–16px，行高 1.75 | 400 |
| 表頭、說明 | 13–14px | 400–500 |
| 表格數字 | 18–22px，`--font-num`，`tabular-nums` | 500–700 |
| 展開列的比分 | 108px，小數點後 45px | 800 |
| 單場頁的比分 | `clamp(120px, 17vw, 232px)` | 800 |

其他規則：

- 內容最寬 1280px，左右留白 `clamp(16px, 4vw, 48px)`。
- 不用圓角、陰影、漸層和卡片底色。層次靠 4px 粗線（區塊）、2px（表頭）、1px（列）。
- 按鈕和可點區域至少 44px 高。一頁只有一個實心主要按鈕，其他用 2px 外框。
- 焦點樣式：3px 紅色外框，位移 2px。
- 負數用真正的減號「−」（U+2212）。
- 不用圖示裝飾標題；展開箭頭用行內 SVG。

---

## 3. 共用外框

修改 `src/renderer.tsx`。

**導覽從 7 項改成 5 項：**

| 標籤 | 路徑 | `nav` key |
|---|---|---|
| 今日賽事 | `/` | `games` |
| 決策中心 | `/decision` | `decision` |
| 傷病 | `/injuries` | `injuries` |
| 模型戰績 | `/performance` | `performance` |
| 我的帳本 | `/ledger` | `ledger` |

- 系統狀態移到頁尾連結，`/status` 保留。
- 任一 operational 來源異常時，頁尾連結旁顯示紅字「部分資料異常」。只在該頁本來就會讀到 `system_health` 時顯示，不額外發請求。
- 帳號和登出放在頁首右側（`#auth-box` 保留）。
- 小於 768px 時，保留現有的**底部分頁列**，改成 5 欄。設計稿的手機畫面把導覽畫在上方，實作以底部分頁列為準。
- 保留跳到主要內容的連結、`aria-current`、`env(safe-area-inset-bottom)`。

**逐頁切換：** `renderer` 新增 `theme` 參數。`theme: 'paper'` 的頁面套用新樣式；未改的頁面維持原樣，這樣每一階段都能獨立完成和檢查。

---

## 4. 必須保留的掛載點與行為

測試和既有腳本會用到這些 id，不可改名或移除：

| 頁面 | 必留 |
|---|---|
| `/` | `#games-list`、`#date-picker`、`[data-day-tab]` |
| `/decision` | `#decision-games`、`#decision-date`、`#twsport-sync-button`、`#twsport-sync-status`、`#record-modal-root` |
| `/performance` | `#metrics-root`、`#model-observability-root` |
| `/bets` | `#bets-root`、`#bet-form-wrap` |
| `/bankroll` | `#bankroll-summary`、`#bankroll-form` |
| `/injuries`、`/status`、`/login` | `#injuries-root`、`#status-root`、`#auth-form` |

既有行為也要完整保留：

- 記錄草稿與恢復（`nba.decision.recordDraft.v1`）、`client_request_id` 重送。
- 409 `confirmation_required` 的確認流程和必填原因。
- 更正、作廢、手動結算、顯示已作廢與已更正的紀錄。
- `NBA.dialog` 的焦點管理、Esc 關閉、背景 `inert`。
- 網址的 `?date=`、`/bets?game_id=`、登入後的 `next`。

---

## 5. 今日賽事 `/`

參考：`Main.dc.html`（2 場、13 場）、`Phone.dc.html`。腳本：`public/static/js/games.js`。資料：`GET /api/games?date=`。

### 5.1 日期

- 分頁是昨天、今天、明天、後天，再加日期選擇器（設計稿只畫了今天和明天；昨天是 2026-12-23 加的，用來看賽後對錯）。
- 預設日期從明天改成今天。今天已經沒有 `scheduled` 或 `live` 的比賽時，預設改為明天。決策中心用同一條規則（`NBA.defaultDay`）；傷病頁讀不到賽程，沿用今天在前兩頁判斷過的結果，還沒判斷過就看今天。
- 導覽的今日賽事、決策中心、傷病會帶著正在看的日期（`NBA.setDay`）；過去的日期不帶。單場頁到決策中心的連結帶 `?date=` 和 `?game=`，只列那一場。
- 場數只顯示在目前選取的日期上。

### 5.2 大標

大標先講預測（2026-12-23 起，使用者決定）；過線數移到說明文字。

| 狀況 | 大標 |
|---|---|
| 有未開賽的比賽 | 明天 N 場，最看好{隊}，勝率 x%（未開賽裡勝率最高的一場） |
| 未開賽的都不到 55% | 明天 N 場，都接近五五波 |
| 未開賽但沒有預測 | 明天 N 場，還沒有模型預測 |
| 全部結束 | 昨天 N 場，模型猜對 M 場 |
| 都已開賽、還沒打完 | 今天 N 場，都已開賽或結束 |
| 沒有比賽 | 這天沒有比賽 |

說明文字寫對手、開賽時間、有把握的場數，再寫台彩：「台彩 N 個選項有 M 個模型過線」「模型都沒有過線」或「還沒開盤」。過線的計數範圍是未開賽場次中 `source === 'twsport'` 且 `status === 'priced'` 的所有 outcome。有盤口時附上最舊的 `odds_fetched_at` 和到決策中心同步的連結。

### 5.3 勝率取值

同一場只能顯示一個勝率：

1. 台彩 `ml` 已定價：用 `odds.pricing.markets[]` 該市場 `home` outcome 的 `model_prob`。
2. 否則用 `prediction.home_win_prob`。

現在的頁面同時顯示兩個來源，曾出現同一場看好不同隊的情況，這次要消除。`confidence` 不再顯示。

### 5.4 分類與排序

`p` 是看好那一邊的勝率。

| 分類 | 條件 |
|---|---|
| 有過線 | 任一台彩 outcome `ev_per_unit > 0` |
| 有把握 | `p ≥ 0.65` |
| 略偏一邊 | `0.55 ≤ p < 0.65` |
| 五五波 | `p < 0.55` |

- 門檻寫成具名常數，方便之後調整。
- 後三類互斥，加起來等於有預測的場數。沒有預測的比賽只出現在「全部」。
- 0 場的分類按鈕停用。
- 排序：時間（預設）、把握高低。
- 分類和排序寫進網址（`?cat=`、`?sort=`）。
- 分類列往下捲時固定在上方。頁首在這一頁不固定，避免疊成兩層。

### 5.5 比賽列

- 當天 **3 場以內全部展開，超過 3 場全部收合**；手機（容器 600px 以下）一律先收合，第一個畫面才看得到比賽列。使用者可以逐場切換，也可以全部展開或收合。
- 收合：時間、兩隊預測比分、勝率偏向長條、看好的隊伍與勝率、過線選項。相同時間只在第一列顯示。
- 預測比分是 `half1 + half2`，和現行單場頁相同。欄名寫「比分」，每一列標明「預測」「目前」或「實際」；已開賽的再附賽前預測。
- 已結束的比賽寫「猜對」或「猜錯」：賽前看好的一邊有沒有贏（`NBA.pickResult`）。
- 過線欄顯示 `ev_per_unit` 最大的一個；超過一個時加「等 N 個」。沒有過線顯示「沒有過線」，沒有盤口顯示「未開盤」。
- 展開：結論句、大比分、勝率條、台彩比較表、注意事項、「看完整對戰」。
- 展開按鈕用真正的 `<button>` 和 `aria-expanded`。
- 重新載入資料時，保留使用者已展開的列。

**結論句依序套用第一個符合的：**

1. 沒有預測：「還沒有模型預測。」
2. 沒有盤口、五五波：「幾乎五五波，模型只略偏{隊}。」
3. 沒有盤口：「模型看好{隊}，預測贏 {x} 分。」
4. 有過線：「模型看好{隊}，模型過線的是{選項}。」
5. 沒有過線：「模型看好{隊}，但台彩賠率下沒有模型過線的選項。」

設計稿裡較長的結論句是人工撰寫的範例，不要求自動產生。

**已開賽或已結束：** 大比分改為實際比分，預測比分縮成一行小字，過線標籤不顯示。

### 5.6 台彩比較表

每種玩法只列 `ev_per_unit` 較高的一邊，依 `ev_per_unit` 由高到低排。

| 欄位 | 來源 |
|---|---|
| 玩法 | `market_label` |
| 較有利的一邊 | `side` + `display_line` |
| 賠率 | `decimal_odds` |
| 損益兩平 | `raw_implied_prob` |
| 模型 | `model_prob` |
| 有沒有過線 | 過線圖 |
| 期望值 | `ev_per_unit` |

首頁列 5 種玩法，單場頁列 6 種（加上半場獨贏）。

**過線圖**：水平軸固定 45%–75%，超出時貼齊邊緣。黑色直線是損益兩平，圓點是模型。過線用實心點和粗線段（決策中心可下的選項才用紅色，其他用墨色），未過線用灰色空心點。附上 `aria-label` 說明兩個數字。

`push_prob > 0` 時，損益兩平不再等於 `raw_implied_prob`，所以不畫過線圖，改寫「整數盤，退款機率 x%」。

**標籤狀態：**

| 條件 | 樣式 |
|---|---|
| `ev_per_unit > 0`，`sizing.qualification_status` 不是 `stale_quote` | 墨色外框；決策中心可下的選項是紅底白字 |
| `ev_per_unit > 0`，狀態是 `stale_quote` | 墨色外框，加「賠率過舊」 |
| 其他 | 灰色數字，沒有底色 |

### 5.7 模型近況

讀 `GET /api/metrics/prospective`，取 `prospective-model-v1` 的 `evaluations.final_t60.win_logistic`。只在頁面載入時讀一次，切換日期不重讀。報告的 `stale` 為真時加註更新時間；沒有報告就整塊不顯示。手機縮成大標下方的一段話，Brier 只留在戰績頁。

---

## 6. 單場對戰 `/games/:id`

參考：`Matchup.dc.html`。腳本：`game-detail.js`。資料：`GET /api/games/:id`，沒有新欄位。

由上到下：

1. 返回連結、時間、狀態、預測更新時間。
2. 結論大標、兩隊大比分、勝率條。勝率取值同 5.3。比分上方寫明「預測比分」「目前比分」或「實際比分」；勝率條下面引用同一把握度最近 14 天的命中率（這台裝置 24 小時內讀過的報告，不另外發請求），並連到模型戰績。
3. **為什麼看好**（2026-12-23 起移到台彩比較前面，連同第 5、6 項）：`prediction.features.contributions`，依絕對值排序取前 8 項。負值在左（有利客隊），正值在右（有利主隊）。文字說明有幾項偏向哪一隊。
4. **跟台彩比**：比較表（6 種玩法）。按「對照 9 家國際盤」展開國際盤，家數依實際資料，標明「僅供診斷」。
5. **上下半場預測**，對照台彩大小分盤線。
6. **注意事項**：本場傷病、`warnings`、資料品質旗標、盤口時間。
7. **近 10 場**：每場分差的長條圖，附勝敗數。
8. **完整資料**：一個收合區塊，放現有的逐節表、全部定價表、理論注碼表、盤口變動圖、歷史對戰、原始特徵值。內容不刪，只換樣式。

順便修正：

- 未開賽的比賽，逐節「實際」欄有時顯示 0。`status === 'scheduled'` 時一律顯示「—」。
- 盤口變動圖的圖例重複九個「國際盤 盤線」。改成一個圖例，並在提示中顯示莊家名稱。

### 資料品質旗標的中文

加到 `NBA.reasonText`。`:home`、`:away` 換成隊名。

| 代碼 | 顯示 |
|---|---|
| `injury_player_no_history` | {隊}有傷兵缺少歷史資料，傷病影響可能估不準 |
| `injury_unmatched_players` | {隊}有傷兵姓名對不上，傷病影響可能估不準 |
| `injury_unknown` | {隊}的傷病資料未知 |
| `injury_feed_stale` | 傷病資料過舊 |
| `roster_departed` | {隊}的名單有異動 |
| `continuity_unknown` | {隊}的先發延續性未知 |
| `no_prev_season` | {隊}缺少上季資料 |
| `pending_prior_game` | {隊}的上一場還沒有結果 |
| `stale_results` | {隊}的賽果資料過舊 |
| `missing_box_recent` | {隊}缺少近期比賽數據 |
| `season_opener`、`early_season`、`low_sample` | 球季初期或樣本太少 |
| `stage_out_of_training` | 這個賽事階段不在訓練範圍內 |
| `quote_not_confirmed_by_latest_poll` | 最近一次更新沒有再確認到這個賠率 |

未知代碼照原樣顯示，不要吞掉。

---

## 7. 決策中心 `/decision`

參考：`Decision.dc.html`（`synced` 屬性可切換同步前後）。腳本：`decision.js`、`twsport-sync.js`。資料：`GET /api/decision-board?date=`。

### 7.1 大標依狀態決定，套用第一個符合的

| 條件 | 大標 | 主要按鈕 |
|---|---|---|
| `status` 為 `unavailable`，或還沒有物化結果 | 決策資料還沒產生 | 重新整理 |
| `risk_state.capacity_valid` 為假 | 額度重新計算中 | 重新整理 |
| 沒有設定資金 | 先設定資金 | 前往我的帳本 |
| 沒有台彩盤口 | 先同步台彩盤口 | 同步台彩盤口 |
| 有過線，但都是 `stale_odds` | 先同步盤口，再看 M 個模型過線選項 | 同步台彩盤口 |
| 有 `actionable` 或 `review`，且國際盤支持 | M 個可下選項，各自最多 N 元 | 同步台彩盤口 |
| 其他 | 今天沒有可下的選項（下方說明模型過線幾個、為什麼不可下） | 同步台彩盤口 |

- 各選項的額度不同時，大標只寫「M 個可下選項」，不寫金額。
- 草稿提醒、資料不完整、超過當日上限等警告沿用 `renderBanner` 的條件，用細線列表放在大標下方。

### 7.2 額度區

| 顯示 | 來源 |
|---|---|
| 今日額度還剩 | `actual_exposure.remaining_day_amount` |
| 可用資金 | `bankroll.available_bankroll` |
| 進度條 | `actual_exposure.day_cap_used_share` |
| 今日已用、上限 | `day_fraction`、`max_day_fraction` |
| 單筆上限 | `max_bet_amount` |

### 7.3 選項表

- 攤平所有 `games[].taiwan`，依 `ev_per_unit` 由高到低排。沒有 EV 的排最後。
- 篩選：全部、模型過線、全場、上半場，加上每場比賽一個。超過 4 場時，比賽篩選改成下拉選單。
- 選取列用 `oppKey` 記住，重新載入後維持選取。
- 預設選第一個可下的選項；沒有可下時選第一列。
- 過線標籤規則同 5.6，盤口過舊看 `decision_status === 'stale_odds'`。
- 國際盤不進這張表，放在明細內的收合區。

### 7.4 明細

| 顯示 | 來源 |
|---|---|
| 四分之一 Kelly | `fractional_kelly_fraction` |
| 單筆上限 | `actual_exposure.max_bet_amount` |
| 同場剩餘 | 該場的 `remaining_game_amount` |
| 目前可下 | 選項的 `capacity_valid` 為真時用 `suggested_stake_amount`；額度有效但這個選項不可下時是 0 元和原因；額度重算中或還沒設定資金時是「—」和原因 |
| 原因 | `reasons` 經過 `NBA.reasonText` |
| 先留意 | `warnings`、`prediction.data_quality_flags`、`key_absences` |

- `status_group` 要以文字顯示：可操作、需檢視、已記錄、受阻、無正期望值。拿掉英文標籤。
- 「記錄下注」沿用現有的記錄視窗和全部檢查。可操作時是實心按鈕，其他狀態是外框按鈕「我已下注」。
- 其餘欄位（去水機率、縮放、版本、paper decision）放進「計算細節」收合區。

### 7.5 手機

小於 900px 時，明細移到表格上方。表格只留選項、模型、期望值三欄。底部額度列（`#decision-dock`）保留並換成新樣式。

### 7.6 頁尾區塊

資料新鮮度讀 `system_health.components`，只列台彩盤口、預測、傷病、賽程；其他來源有異常時才加列。前瞻驗證讀 `evidence.prospective_paper`。

---

## 8. 模型戰績 `/performance`

參考：`Record.dc.html`。腳本：`performance.js`。資料：`/api/metrics/prospective`、`/api/metrics`。除了把握度命中率，需要的欄位都已存在。

| 顯示 | 來源 |
|---|---|
| 命中率、對幾場 | `final_t60.win_logistic` 的 `accuracy`、`hits`、`n` |
| 「可能落在 44% 到 66%」 | 同上的 `accuracy_wilson_95` |
| 把握度命中率（有把握、略偏一邊、五五波各猜對多少） | 同上的 `confidence_bins`（Python 物化，2026-12-23 新增；舊報告沒有這欄時寫「下次更新報告後會列在這裡」） |
| 擲硬幣的 Brier | `constant_50_brier` |
| 分差、總分、半場誤差 | `margin.mae`、`total.mae`、`h1_total.mae` |
| 影子實驗 | `adaptive-shadow-v1` 的 `paired_mae_delta`、`n_pairs`、`n_adjusted_pairs` |
| 回測 | `/api/metrics` 的 `metrics[]` |

大標依 `accuracy_wilson_95` 的下限決定：

- 下限小於等於 0.5：「近 N 場，模型只比擲硬幣好一點」。命中率本身不到 50% 時改成「近 N 場，模型沒有比擲硬幣準」。
- 下限大於 0.5：「近 N 場，模型猜對 x%」。

其他規則：

- Brier 尺標左端固定 0.250，右端固定 0.200，越右越準。超出範圍時貼齊邊緣。
- 回測列一定要寫出版本和球季。回測版本和現行版本不同時，顯示「不能直接當成現行版本的成績」。
- 影子實驗標題依結果決定：狀態不是 `READY_FOR_REVIEW` 時寫「影子實驗還不能換上線」；是的話寫「影子實驗可以檢視了」。不可寫成已通過。
- `sim_roi` 是空值時顯示「沒有證據」。
- 現有的上半場命中率、各次回測備註放進「各次回測細節」收合區。
- 個人損益從這頁移到我的帳本，原位置留一個連結。

---

## 9. 我的帳本 `/ledger`

參考：`Ledger.dc.html`（目前沒有注單）、`LedgerFilled.dc.html`（有紀錄，內容是編的）。合併 `bets.js` 和 `bankroll.js`。

### 9.1 路由

新增 `/ledger`。`/bets` 和 `/bankroll` **直接回傳同一頁，狀態碼 200**，只差在預設開哪個分頁。不要用轉址，因為 smoke test 用 `redirect: 'manual'` 並要求 200。

三個路徑都要同時輸出 `#bets-root`、`#bet-form-wrap`、`#bankroll-summary`、`#bankroll-form`。非目前分頁用 `hidden` 隱藏。

### 9.2 摘要

| 顯示 | 來源 |
|---|---|
| 可用資金、未結算 | `/api/bankroll` 的 `summary.available_bankroll`、`committed_open_stake` |
| 今日已用、額度剩 | `summary.daily_risk_used_fraction`、`remaining_risk_budget_amount` |
| 已結算、勝敗、投注額、報酬率 | `actual_performance` 的 `wins`、`losses`、`pushes`、`total_staked_graded`、`actual_yield` |
| 累積損益圖 | `/api/bets` 的 `pnl_curve` |

- 摘要以 Python 物化的 `actual_performance` 為準，不用 `/api/bets` 的 `summary`。
- `summary_state.status` 不是 `current` 時，顯示「剛有異動，約一分鐘內更新」（`stale` 時寫超過 10 分鐘沒有更新）；可用資金改成「—」，不顯示額度剩和未結算，已用比例標明「上次計算」。期間每分鐘重讀一次 `/api/bankroll`，最多 10 次。
- 已結算不到 30 筆時，固定顯示「N 筆太少，還看不出策略好壞」。

### 9.3 注單分頁

- 篩選：全部、待結算、已結算、已作廢。選到「已作廢」時才用 `include_inactive=1` 讀取，並包含已更正的紀錄。
- 每列顯示：日期、選項與對戰、賠率、金額、損益、結果、操作。
- 選項下方的小字加上 `strategy_compliance` 的中文。平台觀察賠率和實際賠率不同時也列出來。
- 操作：更正、作廢、手動結算（設計稿沒有畫手動結算，請放在同一區）。三者都沿用現有對話框。
- 手動記錄表單沿用現有的全部欄位、驗證和確認流程。讓分和大小分才顯示盤線。

### 9.4 資金異動分頁

- 異動紀錄、每日起始資金兩張表，加上新增異動表單。
- 提出、調整、沖銷仍要先確認。
- `first_qualified_opportunity` 顯示為「第一個合格機會出現時凍結」。

### 9.5 未登入

整頁只顯示一個登入提示，`next` 帶回原本的路徑。

---

## 10. 沒有設計稿的頁面

傷病、系統狀態、登入沒有畫稿，照第 2 節的 token 換樣式，版面和功能不變：

- 傷病：每隊一段，粗線分隔，用表格而不是卡片。狀態用文字加字重，確定缺陣用最重的字。
- 系統狀態：異常的來源排最前面，標題線用紅色。
- 登入：單欄表單，樣式同手動記錄表單。

---

## 11. 每頁都要處理的狀態

載入中、沒有資料、部分資料、資料過期、讀取失敗、未登入（適用時）。

- 載入中用靜態的細線佔位，不用閃動。尊重 `prefers-reduced-motion`。
- 錯誤訊息寫出發生什麼事和下一步，附重試按鈕。
- 所有 API 字串輸出前都要經過 `NBA.esc`。

---

## 12. 實作順序

每一階段完成後停下來回報，再進行下一階段。

| 階段 | 內容 |
|---|---|
| 0 | token、字型、共用外框、`theme` 參數、5 項導覽（`/ledger` 先指向現有 `/bankroll`） |
| 1 | 今日賽事 |
| 2 | 單場對戰 |
| 3 | 決策中心 |
| 4 | 模型戰績 |
| 5 | 我的帳本與三個路由 |
| 6 | 傷病、系統狀態、登入 |
| 7 | 所有頁面都換完後，移除 Tailwind CDN、Font Awesome 和沒有用到的 CSS |

階段 1 和 3 會共用過線圖、過線標籤、勝率取值。請放進 `common.js` 的共用函式，不要各寫一份。

---

## 13. 驗收

### 自動檢查

```bash
npm run build
npm run test:auth
npm run test:decision
npm run test:status
npm run test:model-reports
npm run test:twsport-sync
# 只對隔離的本機站台執行，這個測試會寫入資料
BASE=http://127.0.0.1:<port> npm run test:api
```

`test:api` 的頁面檢查要在**不修改既有測試**的情況下通過。可以新增 `/ledger` 的檢查。

請為下列純函式補測試：勝率取值、分類邊界（0.55、0.65 剛好等於時）、過線判斷、結論句順序、決策中心大標順序。

### 人工檢查

- [ ] 同一場比賽，各頁顯示的勝率相同。
- [ ] `edge_vs_fair` 為正但 `ev_per_unit` 為負的選項，沒有任何一處標成過線。
- [ ] 盤口過舊時，標籤是外框，決策中心可下金額是 0。
- [ ] 2 場自動展開，13 場自動收合；三個把握分類的場數加起來等於有預測的場數。
- [ ] 390px 寬時頁面不會左右捲動，寬表格只在自己的區塊內捲動。
- [ ] 只用鍵盤可以完成：切換分類、展開比賽、選取選項、記錄下注、關閉視窗。
- [ ] 文字對比至少 4.5:1，大字至少 3:1。
- [ ] 主控台沒有錯誤。

回報時請分開寫：改了什麼、實際執行的檢查和結果、還沒驗證的部分。

---

## 14. 另案處理，不在這次改版內

1. **傷兵姓名對不上。** 2026-12-16 金塊對拓荒者出現 `injury_unmatched_players:home`，傷病頁也沒有列出這場的申報，但傷病是模型在這場影響最大的因素。應該查姓名對應，不能用前端修。
2. **兩個勝率來源。** 這次只統一顯示。logistic 勝率和分差分佈是否要在模型端統一，屬於模型決策，需要獨立版本和評估。
3. **開放給其他人使用。** 到時再處理公開頁面和私人資金的權限分離。
