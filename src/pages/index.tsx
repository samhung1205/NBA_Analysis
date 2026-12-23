/**
 * 前端頁面殼子 (規格書 §3.4)
 * ------------------------------------------------------------
 * 這些 JSX 僅輸出「結構」，實際資料一律由前端 JS 呼叫 /api/* 取得，
 * 前端程式碼裡沒有任何寫死的假資料（符合 §0 銜接原則）。
 */

import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppBindings } from '../db'
import { renderer } from '../renderer'
import { getDb } from '../db'
import { getGameById } from '../db/queries'

const pages = new Hono<{ Bindings: AppBindings }>()
pages.use(renderer)

const CDN_CHART = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js'

/* ----------------------- 賽事總覽（首頁） ----------------------- */

pages.get('/', (c) => {
  // 數據報風格（docs/redesign/SPEC.md §5）。資料一律由 games.js 讀 /api/games?date=
  return c.render(
    <section id="games-page" class="gp">
      <div class="gp-hero">
        <div class="gp-hero-main">
          <div class="gp-days" role="group" aria-label="日期">
            <button type="button" class="p-btn" data-day-tab="-1" aria-pressed="false">昨天</button>
            <button type="button" class="p-btn" data-day-tab="0" aria-pressed="false">今天</button>
            <button type="button" class="p-btn" data-day-tab="1" aria-pressed="false">明天</button>
            <button type="button" class="p-btn" data-day-tab="2" aria-pressed="false">後天</button>
            <input type="date" id="date-picker" class="gp-date" aria-label="選擇日期" />
          </div>
          <h1 id="games-headline" class="p-h1">今日賽事</h1>
          <p id="games-lede" class="p-lede"></p>
        </div>
        <aside id="model-recent" class="gp-model" aria-labelledby="model-recent-title" hidden></aside>
      </div>
      <div id="games-toolbar" class="gp-toolbar" hidden></div>
      <div id="games-list" class="gp-list">
        <div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
      <p class="p-note gp-legend">
        有把握是勝率 65% 以上，五五波是不到 55%。
        模型過線是指模型機率高過台彩賠率的損益兩平點，不是下注建議；能不能下、能下多少只看<a href="/decision">決策中心</a>。
      </p>
    </section>,
    { title: '今日賽事', nav: 'games', script: '/static/js/games.js', theme: 'paper' }
  )
})

/* ----------------------- D.5 今日決策中心 ----------------------- */

pages.get('/decision', (c) => {
  return c.render(
    <section id="decision-page" class="dc">
      <div class="dc-bar">
        <p class="dc-eyebrow"><span id="decision-title">決策中心</span></p>
        <div class="dc-days" role="group" aria-label="投注日">
          <button type="button" class="p-btn" data-dday="0" aria-pressed="true">今天</button>
          <button type="button" class="p-btn" data-dday="1" aria-pressed="false">明天</button>
          <label class="sr-only" for="decision-date">選擇投注日（台灣日期）</label>
          <input type="date" id="decision-date" class="dc-date" />
          <button type="button" id="decision-refresh" class="p-btn">重新整理</button>
        </div>
      </div>
      <div class="dc-hero">
        <div class="dc-hero-main">
          <h1 id="decision-headline" class="p-h1">讀取決策資料…</h1>
          <p id="decision-lede" class="p-lede"></p>
          <div id="decision-banner"></div>
          <div class="dc-cta">
            <span id="decision-cta-extra"></span>
            <button type="button" id="twsport-sync-button" class="p-btn" disabled>同步台彩盤口</button>
            <a href="https://www.sportslottery.com.tw/sportsbook" target="_blank" rel="noopener noreferrer" class="dc-link">開啟台灣運彩</a>
            <a href="/static/twsport-sync-help.html" target="_blank" rel="noopener noreferrer" class="dc-link">同步助手設定與限制</a>
          </div>
          <p id="twsport-sync-status" class="p-note dc-sync-status" role="status" aria-live="polite">正在確認同步功能…</p>
          <script src="/static/js/twsport-sync.js" defer></script>
        </div>
        <div id="decision-summary" class="dc-capacity"></div>
      </div>
      <div id="decision-games" class="dc-board p-section">
        <div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
      <section class="p-section dc-foot" aria-labelledby="dc-fresh-h">
        <h2 class="p-h2" id="dc-fresh-h">資料新不新鮮</h2>
        <div id="decision-health"></div>
        <div id="decision-evidence"></div>
      </section>
      <div id="record-modal-root"></div>
      <div id="decision-dock" class="dock" hidden></div>
    </section>,
    { title: '決策中心', nav: 'decision', script: '/static/js/decision.js', theme: 'paper' }
  )
})

/* ------------------------- 我的帳本（注單＋資金，SPEC §9） ------------------------- */

// /ledger、/bets、/bankroll 回傳同一頁（200，不轉址），只差預設分頁；四個掛載點每條路徑都輸出。
const ledgerPage = (tab: 'bets' | 'bankroll') => (c: Context<{ Bindings: AppBindings }>) => {
  return c.render(
    <section id="ledger-page" class="lg" data-default-tab={tab}>
      <div id="ledger-gate"></div>
      <div id="ledger-body">
        <div class="lg-hero">
          <div class="lg-hero-main">
            <h1 id="ledger-headline" class="p-h1 lg-h1">讀取帳本…</h1>
            <div id="ledger-stats"></div>
            <p id="ledger-state" class="lg-state" role="status" hidden></p>
          </div>
          <aside id="bankroll-summary" class="lg-cap" aria-label="可用資金"></aside>
        </div>
        <div class="lg-tabbar">
          <div class="lg-tabs" role="tablist" aria-label="帳本分頁">
            <button type="button" role="tab" id="lg-tab-bets" class="lg-tab" aria-controls="lg-panel-bets" aria-selected={tab === 'bets' ? 'true' : 'false'} tabindex={tab === 'bets' ? 0 : -1} data-tab="bets">注單 <span class="p-num" data-count="bets"></span></button>
            <button type="button" role="tab" id="lg-tab-bankroll" class="lg-tab" aria-controls="lg-panel-bankroll" aria-selected={tab === 'bankroll' ? 'true' : 'false'} tabindex={tab === 'bankroll' ? 0 : -1} data-tab="bankroll">資金異動 <span class="p-num" data-count="bankroll"></span></button>
          </div>
          <div id="ledger-filters" class="lg-filters" role="group" aria-label="篩選注單" hidden={tab !== 'bets'}></div>
        </div>
        <div id="lg-panel-bets" class="lg-panel" role="tabpanel" aria-labelledby="lg-tab-bets" hidden={tab !== 'bets'}>
          <div class="lg-main">
            <p id="ledger-flash" class="lg-flash" role="status" tabindex={-1}></p>
            <div id="ledger-chart"></div>
            <div id="bets-root"><div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div></div>
          </div>
          <div id="bet-form-wrap" class="lg-side"></div>
        </div>
        <div id="lg-panel-bankroll" class="lg-panel" role="tabpanel" aria-labelledby="lg-tab-bankroll" hidden={tab !== 'bankroll'}>
          <div class="lg-main" id="bankroll-tables"></div>
          <div id="bankroll-form" class="lg-side"></div>
        </div>
      </div>
    </section>,
    { title: '我的帳本', nav: 'ledger', script: '/static/js/ledger.js', theme: 'paper' }
  )
}

pages.get('/ledger', ledgerPage('bets'))
pages.get('/bets', ledgerPage('bets'))
pages.get('/bankroll', ledgerPage('bankroll'))

/* ------------------------- 單場詳情頁 ------------------------- */

pages.get('/games/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.notFound()

  // 伺服器端先驗證比賽存在，避免顯示空殼頁
  const db = await getDb(c.env)
  const game = await getGameById(db, id)
  if (!game) {
    return c.render(
      <section class="gd-missing">
        <h1 class="p-h1">找不到這場比賽</h1>
        <p class="p-lede">編號 {id} 的比賽不在資料庫裡，可能是網址打錯，或這場比賽已被移除。</p>
        <p><a class="p-btn" href="/">回今日賽事</a></p>
      </section>,
      { title: '找不到比賽', nav: 'games', theme: 'paper' }
    )
  }

  return c.render(
    <>
      <script src={CDN_CHART}></script>
      <script dangerouslySetInnerHTML={{ __html: `window.__GAME_ID__=${id};` }}></script>
      <div id="game-detail" class="gd" aria-busy="true">
        <p class="gd-meta"><a href="/">回今日賽事</a></p>
        <h1 class="p-h1">讀取比賽資料…</h1>
        <div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
    </>,
    {
      title: `${game.away_abbr} @ ${game.home_abbr}`,
      nav: 'games',
      script: '/static/js/game-detail.js',
      theme: 'paper',
    }
  )
})

/* -------------------------- 傷病中心 -------------------------- */

pages.get('/injuries', (c) => {
  return c.render(
    <section id="injuries-page" class="ij">
      <div class="ij-bar">
        <div class="gp-days" role="group" aria-label="日期">
          <button type="button" class="p-btn" data-inj-tab="0" aria-pressed="true">今天</button>
          <button type="button" class="p-btn" data-inj-tab="1" aria-pressed="false">明天</button>
        </div>
        <input type="date" aria-label="選擇日期" id="inj-date" class="gp-date" />
      </div>
      <div class="ij-hero">
        <h1 id="injuries-headline" class="p-h1">讀取傷病申報…</h1>
        <p id="injuries-summary" class="p-lede"></p>
      </div>
      <div id="injuries-root" aria-busy="true">
        <div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
    </section>,
    { title: '傷病', nav: 'injuries', script: '/static/js/injuries.js', theme: 'paper' }
  )
})

/* ------------------------ 回測 / 績效頁 ------------------------ */

pages.get('/performance', (c) => {
  return c.render(
    <section id="performance-page" class="pf">
      {/* 本季前瞻成績、影子實驗（/api/metrics/prospective） */}
      <div id="model-observability-root" aria-live="polite" aria-busy="true">
        <h1 class="p-h1 pf-h1">讀取模型戰績…</h1>
        <div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
      {/* 歷史回測（/api/metrics）：Brier 尺標、比較表與各次回測細節由腳本合併呈現 */}
      <div id="metrics-root" aria-busy="true"></div>
      <section class="p-section pf-sec pf-money" aria-labelledby="pf-money-h">
        <div>
          <h2 class="p-h2 pf-h2" id="pf-money-h">預測準，不等於下注會賺</h2>
          <p id="pf-money-text" class="p-note">過去沒有保存台彩盤口，所以投注報酬率是「沒有證據」，不是 0。實際下注的結果記在我的帳本。</p>
        </div>
        <a class="p-btn-primary" href="/ledger">看我的帳本</a>
      </section>
    </section>,
    { title: '模型戰績（回測 / 績效）', nav: 'performance', script: '/static/js/performance.js', theme: 'paper' }
  )
})

/* -------------------------- 系統狀態 -------------------------- */

pages.get('/status', (c) => {
  return c.render(
    <section id="status-page" class="st">
      <div class="st-hero">
        <h1 id="status-headline" class="p-h1">讀取系統狀態…</h1>
        <div id="status-overall"></div>
      </div>
      <div id="status-root" aria-busy="true">
        <div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>
      </div>
    </section>,
    { title: '系統狀態', nav: 'status', script: '/static/js/status.js', theme: 'paper' }
  )
})

/* --------------------------- 登入頁 --------------------------- */

pages.get('/login', (c) => {
  return c.render(
    <section id="login-page" class="lgn">
      <h1 class="p-h1 lgn-h1">個人帳號</h1>
      <p class="p-lede">登入後才能看我的帳本、記錄下注。帳號只給你自己使用，平台不會自動下注。</p>
      <div class="lgn-modes" role="group" aria-label="已有帳號或建立帳號">
        <button type="button" class="p-btn" data-mode="login" aria-pressed="true">已有帳號</button>
        <button type="button" class="p-btn" data-mode="register" aria-pressed="false">建立帳號</button>
      </div>
      <form id="auth-form" class="lg-form lgn-form">
        <label class="rec-field">
          <span>Email</span>
          <input name="email" type="email" required autocomplete="email" class="inp" />
        </label>
        <label class="rec-field">
          <span id="pw-label">密碼</span>
          <input name="password" type="password" required autocomplete="current-password" class="inp" />
        </label>
        <label id="name-field" class="rec-field" hidden>
          <span>顯示名稱（選填）</span>
          <input name="display_name" type="text" class="inp" />
        </label>
        <button id="auth-submit" type="submit" class="p-btn-primary lg-submit">登入</button>
        <p id="auth-msg" class="rec-msg" role="status"></p>
      </form>
    </section>,
    { title: '登入', nav: '', script: '/static/js/login.js', theme: 'paper' }
  )
})

export default pages
