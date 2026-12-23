import { raw } from 'hono/html'
import { jsxRenderer } from 'hono/jsx-renderer'
import { THEME_HEAD, THEME_SWITCH } from './lib/theme'

/**
 * 共用外框（docs/redesign/SPEC.md §3）
 * - 全部頁面使用數據報風格（body.theme-paper）。頁面傳入的 theme 參數不再影響外框，保留只為相容。
 * - 不載入 Tailwind CDN 與 Font Awesome（改版階段 7 移除）；樣式只來自 /static/style.css。
 * - 導覽 5 項；系統狀態移到頁尾連結（/status 保留）。
 * - 舊 nav key（bets / bankroll）歸到「我的帳本」。
 */
export const NAV_ITEMS = [
  { key: 'games', href: '/', label: '今日賽事', short: '賽事' },
  { key: 'decision', href: '/decision', label: '決策中心', short: '決策' },
  { key: 'injuries', href: '/injuries', label: '傷病', short: '傷病' },
  { key: 'performance', href: '/performance', label: '模型戰績', short: '戰績' },
  { key: 'ledger', href: '/ledger', label: '我的帳本', short: '帳本' },
] as const

const NAV_ALIAS: Record<string, string> = { bets: 'ledger', bankroll: 'ledger' }

const FONTS_HREF =
  'https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@500;600;700;800&family=Noto+Sans+TC:wght@400;500;700;900&display=swap'

export const renderer = jsxRenderer(({ children, Layout, ...props }) => {
  const p = props as any
  const title = p.title ? `${p.title} — NBA 預測平台` : 'NBA 對戰預測平台'
  const rawNav = p.nav as string | undefined
  const nav = rawNav ? NAV_ALIAS[rawNav] ?? rawNav : undefined
  const bodyScript = p.script as string | undefined
  const current = (key: string) => (nav === key ? 'page' : undefined)

  const disclaimer = (
    <p class="site-footer-note">
      <strong>模型輸出僅為機率參考，不保證獲利。</strong>
      僅供個人於台灣運彩（合法管道）投注參考，不對外提供投注服務、不代操、不收費。未滿 18 歲不得投注。
    </p>
  )

  // 「部分資料異常」只由本來就讀到 system_health 的頁面呼叫 NBA.setDataIssue() 顯示，外框不發請求。
  const statusLine = (
    <p class="site-footer-status">
      <a href="/status" aria-current={current('status')}>系統狀態</a>
      <span id="footer-health-alert" class="footer-health-alert p-alert" role="status" hidden>
        部分資料異常
      </span>
    </p>
  )

  return (
    <html lang="zh-Hant">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
        <title>{title}</title>
        {raw(THEME_HEAD)}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
        <link rel="stylesheet" href={FONTS_HREF} />
        <link rel="icon" type="image/svg+xml" href="/static/favicon.svg" />
        <link href="/static/style.css" rel="stylesheet" />
      </head>
      <body class="theme-paper">
        <a href="#main-content" class="skip-link">跳到主要內容</a>
        <header id="site-header" class="site-header">
          <div class="paper-wrap site-header-inner">
            <a href="/" class="site-brand">NBA 預測平台</a>
            <nav id="main-nav" class="site-nav" aria-label="主要導覽">
              {NAV_ITEMS.map((item) => (
                <a href={item.href} aria-current={current(item.key)}>{item.label}</a>
              ))}
            </nav>
            <div id="auth-box" class="site-auth">
              <span class="site-auth-pending" aria-hidden="true">…</span>
            </div>
          </div>
        </header>

        <main id="main-content" tabindex="-1" class="paper-wrap site-main">
          {children}
        </main>

        <footer id="site-footer" class="site-footer">
          <div class="paper-wrap site-footer-inner">
            {disclaimer}
            {statusLine}
            {raw(THEME_SWITCH)}
          </div>
        </footer>

        <nav id="bottom-nav" class="bnav" aria-label="主要導覽">
          {NAV_ITEMS.map((item) => (
            <a href={item.href} class="bnav-item" aria-current={current(item.key)}>
              <span>{item.short}</span>
            </a>
          ))}
        </nav>

        <div id="nba-live" class="sr-only" role="status"></div>
        <script src="/static/js/theme.js"></script>
        <script src="/static/js/common.js"></script>
        {bodyScript ? <script src={bodyScript}></script> : null}
      </body>
    </html>
  )
})
