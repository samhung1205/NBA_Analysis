/**
 * NBA 對戰預測平台 — 階段一（網站殼子）
 * ------------------------------------------------------------
 * Hono + Cloudflare Pages
 * - 前端頁面：src/pages
 * - API：    src/routes/api.ts（§3.3）
 * - 驗證：    src/routes/auth.ts（§3.2）
 * - 資料庫：  src/db（Postgres / D1 雙驅動，正式環境用 Postgres 供階段二共用）
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import type { AppBindings } from './db'
import api from './routes/api'
import decision from './routes/decision'
import auth from './routes/auth'
import pages from './pages/index'
import twsportSync from './routes/twsport-sync'
import { THEME_HEAD, THEME_SWITCH } from './lib/theme'
import { NAV_ITEMS } from './renderer'

const navLinks = (key: 'label' | 'short', cls = '') =>
  NAV_ITEMS.map((i) => `<a href="${i.href}"${cls}>${key === 'short' ? `<span>${i.short}</span>` : i.label}</a>`).join('')

/** 404／500 用的極簡頁：不經過共用外框（避免外框本身出錯），只載入 style.css 和顯示模式切換，樣式同數據報風格；導覽是寫死的連結，不讀登入狀態 */
const escapeHtml = (v: string) =>
  v.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string)
const plainPage = (title: string, body: string) => `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — NBA 預測平台</title>
  ${THEME_HEAD}
  <link rel="icon" type="image/svg+xml" href="/static/favicon.svg"><link href="/static/style.css" rel="stylesheet"></head>
  <body class="theme-paper"><header class="site-header"><div class="paper-wrap site-header-inner"><a href="/" class="site-brand">NBA 預測平台</a>
  <nav class="site-nav" aria-label="主要導覽">${navLinks('label')}</nav></div></header><main class="paper-wrap site-main plain-page">${body}
  <p class="site-footer-note"><strong>模型輸出僅為機率參考，不保證獲利。</strong></p>
  ${THEME_SWITCH}</main><nav class="bnav" aria-label="主要導覽">${navLinks('short', ' class="bnav-item"')}</nav><script src="/static/js/theme.js"></script></body></html>`

const app = new Hono<{ Bindings: AppBindings }>()

app.use('*', logger())
app.use('/api/*', cors({ origin: '*', credentials: true }))

// 健康檢查（部署與階段二排程器可用來確認服務存活）
app.get('/healthz', (c) => c.json({ ok: true, stage: 'stage-1', ts: new Date().toISOString() }))

app.route('/api/auth', auth)
app.route('/api', twsportSync)
app.route('/api', decision) // D.5：decision board / bets / bankroll（需登入）
app.route('/api', api)
app.route('/', pages)

// API 錯誤統一格式
app.onError((err, c) => {
  console.error('[error]', err)
  const isApi = new URL(c.req.url).pathname.startsWith('/api/')
  const message = err instanceof Error ? err.message : '伺服器錯誤'
  if (isApi) return c.json({ error: 'internal_error', message }, 500)
  return c.html(
    plainPage('伺服器錯誤', `<h1 class="p-h1">伺服器發生錯誤</h1>
      <p class="p-lede">這一頁暫時無法顯示。請稍後重新整理；一直失敗時請查看系統狀態。</p>
      <p><span class="p-alert">錯誤</span> 伺服器回應：</p>
      <pre class="plain-error">${escapeHtml(message)}</pre>
      <p><a class="p-btn" href="/status">看系統狀態</a></p>`),
    500
  )
})

app.notFound((c) => {
  const isApi = new URL(c.req.url).pathname.startsWith('/api/')
  if (isApi) return c.json({ error: 'not_found' }, 404)
  return c.html(
    plainPage('找不到頁面', `<h1 class="p-h1">找不到這個頁面</h1>
      <p class="p-lede">網址可能打錯，或這個頁面已經移除。</p>
      <p><a class="p-btn" href="/">回今日賽事</a></p>`),
    404
  )
})

export default app
