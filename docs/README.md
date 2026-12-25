# 文件索引（Docs Index）

使用說明請看根目錄 [README.md](../README.md)。本資料夾收錄維運手冊與開發報告。

## 維運（Operations）

| 文件 | 用途 |
|---|---|
| [production-runbook.md](production-runbook.md) | **正式環境操作手冊**：Railway / Cloudflare 設定、每日維運、狀態判讀、台彩 HAR 匯入、回滾 |
| [supabase-egress-2026-11-03.md](supabase-egress-2026-11-03.md) | Free 組織流量限制、查詢根因、Egress 修正與容量／恢復邊界 |
| [data-source-access-2026-10-15.md](data-source-access-2026-10-15.md) | 免費 NBA 來源實測、球員 / lineup / 旅行 / 裁判邊界、台彩離線 HAR 檢查與匯入 |
| [browser-sync-upload-fix-2026-10-28.md](browser-sync-upload-fix-2026-10-28.md) | 正式上傳 500、Postgres 斷線重連與冪等收據恢復 |
| [browser-sync-guide.md](browser-sync-guide.md) | 免費 Chrome 同步助手：安裝、設定、資料契約與驗證；本機實作，尚未正式啟用 |
| [twsport-api-authorization-request.md](twsport-api-authorization-request.md) | 先前 API 授權詢問稿，未寄送；使用者要求免費後不推進付費申請 |
| [twsport-api-integration-plan.md](twsport-api-integration-plan.md) | 免費方案比較與權利邊界；保留先前付費 API 評估（不推進） |
| [../DEPLOY.md](../DEPLOY.md) | 部署平台選型評估（2026-10-05；部分數字如 job 數、PBKDF2 迭代數已被 runbook 更新） |

## 現況與稽核（Status）

| 文件 | 用途 |
|---|---|
| [model-review-2026-10-29.md](model-review-2026-10-29.md) | 68 場新賽季實際賽前預測、重訓確認、台彩證據缺口與自適應校正邊界；含唯讀評估指令 |
| [model-shadow-2026-10-29.md](model-shadow-2026-10-29.md) | 獨立自適應影子實驗、凍結規則、網站前瞻績效與部署證據；0014 已套用，10/29 台灣 17:28 正式啟用 |
| [project-audit-2026-10-15.md](project-audit-2026-10-15.md) | 恢復工作前的全專案稽核：各階段驗證結果、已知缺陷（P1/P2）、建議推進順序 |
| [phase-d5-fixes-2026-10-15.md](phase-d5-fixes-2026-10-15.md) | P1/P2 本機修正與回歸驗證，部署與真實賽事流程仍待完成 |
| [paper-evening-2026-12-22.md](paper-evening-2026-12-22.md) | 前一晚決策的 paper 版本 `execution-v2-evening`：規則、依據與驗證 |
| [market-anchor-design-2026-12-22.md](market-anchor-design-2026-12-22.md) | 國際盤定錨 `market-anchor-v1`：凍結規則、前瞻報告與決策中心「國際盤檢核」 |
| [decision-v2-design-2026-12-22.md](decision-v2-design-2026-12-22.md) | 決策中心 `decision-v2`：國際盤也支持才可下、注碼取較小者；規則、驗證與回滾 |
| [player-impact-2026-12-22.md](player-impact-2026-12-22.md) | 球員實力特徵 `player-impact-v1`：事前規則與離線評測，尚未用於正式預測 |
| [player-impact-season-review-2026-12-22.md](player-impact-season-review-2026-12-22.md) | 球員實力與本季 435 場正式預測的回顧：規則與結果 |
| [player-impact-shadow-design-2026-12-22.md](player-impact-shadow-design-2026-12-22.md) | 球員實力與正式模型並行預測的設計與實作，含資料庫用量推算與定期回顧安排；容量方案 A 已完成，並行預測與每月回顧已於 12/22 部署並啟用 |
| [venue-travel-2026-12-22.md](venue-travel-2026-12-22.md) | 旅行與各隊主場 `venue-travel-v1`：事前規則與離線評測；兩項都無改善，不加入模型 |
| [motivation-2026-12-22.md](motivation-2026-12-22.md) | 動機 `motivation-v1`：開季定位與下半季形勢的事前規則與離線評測；兩項都未達標，不加入模型 |
| [season-start-2026-12-23.md](season-start-2026-12-23.md) | 季初與換隊 `season-start-v1`：重新分配權重、開季前預期、換隊三項的事前規則與離線評測；都未達標，不加入模型 |
| [player-pairing-2026-12-25.md](player-pairing-2026-12-25.md) | 球員搭配 `player-pairing-v1`：兩人搭配與熟悉度的事前規則與離線驗證；無改善，不加入模型 |
| [roster-asof-design-2026-12-23.md](roster-asof-design-2026-12-23.md) | 賽前名單接入預測：影響量測與當時的設計 |
| [roster-asof-2026-12-23.md](roster-asof-2026-12-23.md) | 賽前名單回測 `roster-asof-v1`：以官方異動日期修正球員歸屬；未通過驗證門檻，不接入 |
| [total-bias-2026-12-23.md](total-bias-2026-12-23.md) | 總分偏高診斷：非固定偏差，國際盤整季也偏高；不扣分修正 |
| [player-total-2026-12-23.md](player-total-2026-12-23.md) | 球員實力用於總分 `player-total-v1`：離線評測有改善 |
| [player-total-shadow-design-2026-12-23.md](player-total-shadow-design-2026-12-23.md) | 總分並行預測 `player-total-shadow-v1`：規格、判定與檢查；已部署，第一次訓練成功 |
| [game-verdict-2026-12-25.md](game-verdict-2026-12-25.md) | 每場清楚結論：寫法、把握程度的歷史命中率與比分誤差；已部署 |
| [ui-status-fixes-2026-10-28.md](ui-status-fixes-2026-10-28.md) | 傷病長姓名排版、六筆狀態提示診斷與分類修正、免 HAR 匯入可行性評估 |
| [injury-reason-parsing-2026-12-21.md](injury-reason-parsing-2026-12-21.md) | 傷病原因混入相鄰球員：原因、修正、影響範圍與既有資料更正清單 |
| [../AGENTS.md](../AGENTS.md) | 跨模型共用的專案工作規則 |
| [agent-instructions-rationale.md](agent-instructions-rationale.md) | OpenAI／Anthropic 最新官方指南與指令設計取捨 |
| [stage2-phase-summary.md](stage2-phase-summary.md) | 階段二 Phase A ~ D.5 進度總覽、關鍵數字與指令 |

## 開發報告（Development Reports）

| 文件 | 內容 |
|---|---|
| [stage1-website-report.md](stage1-website-report.md) | 階段一網站：頁面、API、資料架構、DB adapter、seed、驗收紀錄 |
| [phase-c5a-report.md](phase-c5a-report.md) | 資料來源 fallback、排程、傷病硬化 |
| [phase-c5b-report.md](phase-c5b-report.md) | 五季歷史資料與賽前特徵底座 |
| [phase-c5c-report.md](phase-c5c-report.md) | 時間尺度特徵與 walk-forward 模型選擇 |
| [phase-c5d-report.md](phase-c5d-report.md) | Production inference 與模型生命週期 |
| [phase-c5e-report.md](phase-c5e-report.md) | 預測分佈（任意盤口線機率） |
| [phase-d1-report.md](phase-d1-report.md) | 盤口擷取與市場正規化 |
| [phase-d2-report.md](phase-d2-report.md) | 去水、edge、EV |
| [phase-d3-report.md](phase-d3-report.md) | Qualification、Kelly sizing、risk-v1 |
| [phase-d4-report.md](phase-d4-report.md) | 策略執行、結算、paper ledger |
| [phase-d5-report.md](phase-d5-report.md) | 決策中心、實際下注 exposure、bankroll |
| [phase-e1-telegram-report.md](phase-e1-telegram-report.md) | Telegram 推播（notify-v1）：ACTIONABLE、每日摘要、系統告警 |
| [phase-e2-referees-report.md](phase-e2-referees-report.md) | 賽前裁判分派收集（referees-v1）：as-of 版本化儲存、賽事比對、排程 |

## 參考（Reference）

| 文件 | 用途 |
|---|---|
| [api-connect-retry-2026-12-17.md](api-connect-retry-2026-12-17.md) | 網站 API 連線偶發卡在 SCRAM 握手：重試一次、改走 Cloudflare Hyperdrive |
| [api-response-trim-2026-12-17.md](api-response-trim-2026-12-17.md) | 縮小賽事列表與決策中心 API 回應：列表改精簡格式、國際盤診斷列精簡，前後大小實測 |
| [dev-pitfalls.md](dev-pitfalls.md) | 開發踩坑紀錄：連線池、資料來源封鎖、APScheduler、PBKDF2 等 |
| [../NBA預測平台規格書_兩階段.md](../NBA預測平台規格書_兩階段.md) | 原始規格書 v2.0 |

> 各 Phase 報告是完成當時的快照；其中「尚未套用 / 尚未部署」等字樣不代表今日狀態。
