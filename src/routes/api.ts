/**
 * API 路由 (規格書 §3.3)
 * ------------------------------------------------------------
 * 全部從資料庫讀取，前端不寫死任何假資料。
 * 階段二把真實資料寫進同一個資料庫後，這些端點與前端都無需修改。
 */

import { Hono, type Context } from 'hono'
import type { AppBindings, Db } from '../db'
import { getDb } from '../db'
import * as q from '../db/queries'
import {
  todayTpe,
  tomorrowTpe,
  formatTpe,
} from '../lib/time'
import { PRICING_VERSION, legacyEdges, shapePricing } from '../lib/pricing'
import { RISK_POLICY_VERSION, attachSizing, shapeDaySizing } from '../lib/sizing'
import { classifySource } from '../lib/source-health'
import { getCurrentUser } from '../lib/auth'

type Env = { Bindings: AppBindings; Variables: { requestDb: Db } }

const api = new Hono<Env>()

// Reuse only within this request; never share Postgres sockets between Workers requests.
async function requestDb(c: Context<Env>) {
  let db = c.get('requestDb')
  if (!db) { db = await getDb(c.env); c.set('requestDb', db) }
  return db
}

// Keep captured odds private even after sync is disabled. The worker's first heartbeat is a durable marker.
api.use('*', async (c, next) => {
  if (/^\/(games(?:\/|$)|odds\/|sizing(?:\/|$))/.test(c.req.path.replace(/^\/api/, ''))) {
    c.header('Cache-Control', 'no-store')
    if (!(await getCurrentUser(c))) {
      const privateOdds = c.env.TWSPORT_SYNC_ENABLED === 'true' ||
        !!(await (await requestDb(c)).one("SELECT source_key FROM data_sources WHERE source_key = 'browser_sync'"))
      if (privateOdds) return c.json({ error: 'unauthorized', message: '請登入查看賽事與盤口資料' }, 401)
    }
  }
  await next()
})

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function num(v: any): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function parseJson(v: any) {
  if (v == null) return null
  if (typeof v === 'object') return v // Postgres JSONB 已是物件
  try {
    return JSON.parse(v)
  } catch {
    return null
  }
}

function shapeTeam(row: any, side: 'home' | 'away') {
  return {
    id: row[`${side}_team_id`],
    abbr: row[`${side}_abbr`],
    name: row[`${side}_name`],
    name_zh: row[`${side}_name_zh`],
  }
}

function shapeGame(row: any) {
  return {
    id: row.id,
    nba_game_id: row.nba_game_id,
    season: row.season,
    date_utc: row.date_utc,
    date_tpe_display: formatTpe(row.date_utc),
    status: row.status,
    arena: row.arena,
    home: shapeTeam(row, 'home'),
    away: shapeTeam(row, 'away'),
    score: {
      home: num(row.home_pts),
      away: num(row.away_pts),
      home_h1: num(row.home_h1),
      away_h1: num(row.away_h1),
      home_h2: num(row.home_h2),
      away_h2: num(row.away_h2),
      quarters: {
        home: [row.home_q1, row.home_q2, row.home_q3, row.home_q4].map(num),
        away: [row.away_q1, row.away_q2, row.away_q3, row.away_q4].map(num),
        home_ot: num(row.home_ot),
        away_ot: num(row.away_ot),
      },
    },
  }
}

function shapePrediction(p: any) {
  if (!p) return null
  return {
    id: p.id ?? null, // D.2 新增：對照 odds.pricing.markets[].prediction_id
    model_version: p.model_version,
    created_at: p.created_at,
    home_win_prob: num(p.home_win_prob),
    pred_margin: num(p.pred_margin),
    pred_total: num(p.pred_total),
    half1: {
      home: num(p.pred_home_h1),
      away: num(p.pred_away_h1),
      margin:
        num(p.pred_home_h1) != null && num(p.pred_away_h1) != null
          ? Number((num(p.pred_home_h1)! - num(p.pred_away_h1)!).toFixed(2))
          : null,
      total:
        num(p.pred_home_h1) != null && num(p.pred_away_h1) != null
          ? Number((num(p.pred_home_h1)! + num(p.pred_away_h1)!).toFixed(2))
          : null,
    },
    half2: {
      home: num(p.pred_home_h2),
      away: num(p.pred_away_h2),
    },
    confidence: num(p.confidence),
    features: parseJson(p.features_json),
  }
}

function shapeOdds(o: any) {
  return {
    id: o.id,
    fetched_at: o.fetched_at,
    source: o.source,
    market: o.market,
    line: num(o.line),
    home_odds: num(o.home_odds),
    away_odds: num(o.away_odds),
    over_odds: num(o.over_odds),
    under_odds: num(o.under_odds),
    // ---- D.1 新增（純新增欄位；舊資料為 null）----
    bookmaker: o.bookmaker ?? null,
    market_type: o.market_type ?? null,
    period: o.period ?? null,
    outcome_set: o.outcome_set ?? null,
    away_line: num(o.away_line),
    draw_odds: num(o.draw_odds),
    model_target: o.model_target ?? null,
    model_threshold: num(o.model_threshold),
    market_status: o.market_status ?? null,
    source_updated_at: o.source_updated_at ?? null,
    last_seen_at: o.last_seen_at ?? null,
  }
}

/**
 * 同一來源有多家 bookmaker（The Odds API）時，總覽卡片只顯示一家作對照：
 * 固定偏好順序，其餘依 bookmaker key 字母序 —— 這是「顯示用的決定性選擇」，不是挑最佳盤、不是平均。
 * 全部 bookmaker 另在 international_books 回傳。
 */
const DISPLAY_BOOK_ORDER = ['pinnacle', 'draftkings', 'fanduel', 'betmgm', 'williamhill_us', 'betrivers']
function bookRank(b: string | null) {
  const i = DISPLAY_BOOK_ORDER.indexOf(b ?? '')
  return i === -1 ? DISPLAY_BOOK_ORDER.length : i
}

/**
 * 綜合模型預測與盤口。
 * D.2：去水 / 模型機率 / edge / EV 一律由 Python pricing engine 計算並寫入 market_pricing_snapshots，
 * 這裡只讀取與分組（不在 TS 重算任何機率）。台彩(twsport)與每家國際 bookmaker 各自獨立定價，不平均、不挑最佳。
 */
function buildEdgeAnalysis(pred: any, oddsList: any[], pricingRows: any[] | null, sizingRows: any[] | null) {
  const shaped = oddsList.map(shapeOdds)
  const pick = (source: string, market: string) =>
    shaped
      .filter((o) => o.source === source && o.market === market)
      .sort((a, b) => bookRank(a.bookmaker) - bookRank(b.bookmaker) || String(a.bookmaker ?? '').localeCompare(String(b.bookmaker ?? '')))[0] ?? null

  const tw = {
    ml: pick('twsport', 'ml'),
    spread: pick('twsport', 'spread'),
    total: pick('twsport', 'total'),
    h1_spread: pick('twsport', 'h1_spread'),
    h1_total: pick('twsport', 'h1_total'),
  }
  const intl = {
    ml: pick('oddsapi', 'ml'),
    spread: pick('oddsapi', 'spread'),
    total: pick('oddsapi', 'total'),
  }

  const pricing = shapePricing(
    pricingRows,
    shaped.map((o) => Number(o.id)),
    pred?.id != null ? Number(pred.id) : null
  )
  // D.3：理論注碼（Python sizing engine 寫入 bet_sizing_snapshots；這裡只對照到各 outcome，不計算）
  const sizing = attachSizing(pricing, pricingRows == null ? null : sizingRows)
  return {
    twsport: tw,
    international: intl,
    international_books: shaped.filter((o) => o.source === 'oddsapi'),
    sizing,
    // D.2 正式欄位：每個 bookmaker × 市場 × outcome 的 raw implied / 去水 / 模型 / push / edge / EV
    pricing,
    // deprecated：階段一形狀，僅由 pricing 導出（台彩、已定價市場）；kelly_quarter / line_gap 為 null
    edges: legacyEdges(pricing),
    edges_deprecated: 'edges[] 已停用新功能：請改讀 odds.pricing.markets（edge = edge_vs_fair = model_prob − fair_no_vig_prob）。'
      + '讓分與大小分不再以線差（line_gap）當 edge；kelly_quarter 保持 null——D.3 理論注碼請讀 odds.sizing 與 '
      + 'odds.pricing.markets[].outcomes[].sizing（Python 計算）。',
  }
}

/** 一批最新盤口 → 定價列（按 game 分組） */
async function pricingByGame(db: any, oddsMap: Map<number, any[]>) {
  const ids = [...oddsMap.values()].flat().map((o) => Number(o.id))
  const rows = await q.getPricingForSnapshots(db, ids, PRICING_VERSION)
  if (rows == null) return null
  const byGame = new Map<number, any[]>()
  for (const r of rows) {
    const g = Number(r.game_id)
    if (!byGame.has(g)) byGame.set(g, [])
    byGame.get(g)!.push(r)
  }
  return byGame
}

/** 一批定價列 → 最新 sizing 列（按 game 分組）；表不存在 → null */
async function sizingByGame(db: any, pricing: Map<number, any[]> | null) {
  if (pricing == null) return null
  const ids = [...pricing.values()].flat().map((r) => Number(r.id))
  const rows = await q.getSizingForPricing(db, ids, RISK_POLICY_VERSION)
  if (rows == null) return null
  const byGame = new Map<number, any[]>()
  for (const r of rows) {
    const g = Number(r.game_id)
    if (!byGame.has(g)) byGame.set(g, [])
    byGame.get(g)!.push(r)
  }
  return byGame
}

/*
 * 賽事列表（/api/games、/games/today、/games/tomorrow）的精簡格式
 * ------------------------------------------------------------
 * 列表頁（今日賽事、帳本的賽事選單）只讀台彩已定價市場與少數預測欄位；完整內容仍由單場 GET /api/games/:id 回傳。
 * 這裡只「拿掉」列表用不到的欄位，不改任何數值、狀態或計數：
 *   - prediction.features → 只留 data_quality（列表的注意事項用）；完整 features / contributions 看單場。
 *   - odds.international_books、國際盤的 pricing.markets（含其 outcomes 與 sizing）→ 不回傳，
 *     以 pricing.international_markets_omitted 標示省略幾個；國際盤僅供診斷，單場頁照舊完整呈現。
 *   - pricing / sizing 的 definitions 與 markets[].diagnostics → 不回傳（單場有）。
 *   - 台彩 outcomes[].sizing → 只留識別與狀態欄位（列表只用 qualification_status 判斷賠率過舊）。
 * pricing.status、unpriced_odds_snapshot_ids、odds.sizing 的狀態與 exposure 都在精簡前依完整資料算好，保持不變。
 */
const LIST_SIZING_FIELDS = [
  'sizing_id', 'pricing_id', 'betting_day', 'qualification_status', 'mathematically_eligible', 'actionable', 'final_stake_fraction',
] as const

function listSizing(s: any) {
  if (!s) return s ?? null
  const out: Record<string, unknown> = {}
  for (const k of LIST_SIZING_FIELDS) out[k] = s[k]
  return out
}

function listPrediction(p: ReturnType<typeof shapePrediction>) {
  if (!p) return p
  const dq = p.features?.data_quality
  return { ...p, features: dq == null ? null : { data_quality: dq } }
}

function listOdds(odds: ReturnType<typeof buildEdgeAnalysis>) {
  const { international_books: _books, pricing, sizing, ...rest } = odds
  const { definitions: _pd, markets, ...pricingRest } = pricing
  const { definitions: _sd, ...sizingRest } = sizing
  const tw = markets
    .filter((m: any) => m.source === 'twsport')
    .map(({ diagnostics: _d, ...m }: any) => ({ ...m, outcomes: m.outcomes.map((o: any) => ({ ...o, sizing: listSizing(o.sizing) })) }))
  return {
    ...rest,
    sizing: sizingRest,
    pricing: { ...pricingRest, markets: tw, international_markets_omitted: markets.length - tw.length },
  }
}

/** 組裝賽事列表（含預測與盤口）—— 總覽頁的核心資料（精簡格式，見上） */
async function buildGameList(db: any, tpeDate: string) {
  const games = await q.getGamesByTpeDate(db, tpeDate)
  const ids = games.map((g) => g.id)
  const [predMap, oddsMap] = await Promise.all([
    q.getLatestPredictions(db, ids),
    q.getLatestOdds(db, ids),
  ])
  const pricing = await pricingByGame(db, oddsMap)
  const sizing = await sizingByGame(db, pricing)
  return games.map((row) => {
    const pred = predMap.get(row.id) ?? null
    const oddsList = oddsMap.get(row.id) ?? []
    return {
      ...shapeGame(row),
      prediction: listPrediction(shapePrediction(pred)),
      odds: listOdds(buildEdgeAnalysis(
        pred,
        oddsList,
        pricing == null ? null : (pricing.get(row.id) ?? []),
        sizing == null ? null : (sizing.get(row.id) ?? [])
      )),
    }
  })
}

/* ------------------------------------------------------------------ */
/* §3.3-5  GET /api/games/tomorrow — 隔日(台灣時間)賽事                  */
/* ------------------------------------------------------------------ */

api.get('/games/tomorrow', async (c) => {
  const db = await requestDb(c)
  const date = tomorrowTpe()
  return c.json({ tpe_date: date, view: 'list', games: await buildGameList(db, date) })
})

/** GET /api/games/today — 今日賽事（總覽頁切換用） */
api.get('/games/today', async (c) => {
  const db = await requestDb(c)
  const date = todayTpe()
  return c.json({ tpe_date: date, view: 'list', games: await buildGameList(db, date) })
})

/** GET /api/games?date=YYYY-MM-DD — 任意台灣日期 */
api.get('/games', async (c) => {
  const db = await requestDb(c)
  const date = c.req.query('date') || todayTpe()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: 'date 格式須為 YYYY-MM-DD（台灣時間）' }, 400)
  }
  return c.json({ tpe_date: date, view: 'list', games: await buildGameList(db, date) })
})

/* ------------------------------------------------------------------ */
/* §3.3-6  GET /api/games/:id — 單場詳情                                */
/* ------------------------------------------------------------------ */

api.get('/games/:id', async (c) => {
  const db = await requestDb(c)
  const id = Number(c.req.param('id'))
  if (!Number.isInteger(id)) return c.json({ error: 'invalid game id' }, 400)

  const row = await q.getGameById(db, id)
  if (!row) return c.json({ error: 'game not found' }, 404)

  const [pred, oddsList, oddsHistory, teamStats, playerStats, h2h, homeRecent, awayRecent, injuries, coverage] =
    await Promise.all([
      q.getLatestPredictionForGame(db, id),
      q.getLatestOdds(db, [id]),
      q.getOddsHistory(db, id),
      q.getTeamGameStats(db, id),
      q.getPlayerGameStats(db, id),
      q.getHeadToHead(db, row.home_team_id, row.away_team_id, 10),
      q.getTeamRecentGames(db, row.home_team_id, 10),
      q.getTeamRecentGames(db, row.away_team_id, 10),
      q.getInjuriesForGames(db, [id]),
      q.getLatestInjuryCoverage(db),
    ])

  const pricing = await pricingByGame(db, oddsList)
  const sizing = await sizingByGame(db, pricing)

  return c.json({
    game: shapeGame(row),
    prediction: shapePrediction(pred),
    odds: buildEdgeAnalysis(
      pred,
      oddsMapToList(oddsList, id),
      pricing == null ? null : (pricing.get(id) ?? []),
      sizing == null ? null : (sizing.get(id) ?? [])
    ),
    odds_history: oddsHistory.map(shapeOdds),
    team_game_stats: teamStats,
    player_game_stats: playerStats,
    head_to_head: h2h.map(shapeGame),
    recent_form: {
      home: homeRecent.map(shapeGame),
      away: awayRecent.map(shapeGame),
    },
    injuries: injuries.map((i) => ({
      status: i.status, reason: i.reason, report_time_utc: i.report_time_utc, player_name: i.player_name,
      is_starter: i.is_starter, team_abbr: i.team_abbr, report_pending: q.injuryReportPending(coverage, row, i.team_abbr),
    })),
  })
})

function oddsMapToList(map: Map<number, any[]>, id: number) {
  return map.get(id) ?? []
}

/* ------------------------------------------------------------------ */
/* D.3  GET /api/sizing?date=YYYY-MM-DD — 單一 betting day 的理論注碼    */
/* ------------------------------------------------------------------ */

/** 該台灣日期最新一次 sizing 的全部 outcome 與單日 / 單場 exposure（Python 計算；只讀、不排序、不推薦） */
api.get('/sizing', async (c) => {
  const db = await requestDb(c)
  const date = c.req.query('date') || tomorrowTpe()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: 'date 格式須為 YYYY-MM-DD（台灣時間 betting day）' }, 400)
  }
  return c.json(shapeDaySizing(date, await q.getSizingForDay(db, date, RISK_POLICY_VERSION)))
})

/* ------------------------------------------------------------------ */
/* §3.3-7  GET /api/injuries/today                                     */
/* ------------------------------------------------------------------ */

api.get('/injuries/today', async (c) => {
  const db = await requestDb(c)
  const date = c.req.query('date') || todayTpe()
  const [rows, games, coverage] = await Promise.all([
    q.getInjuriesByTpeDate(db, date), q.getGamesByTpeDate(db, date), q.getLatestInjuryCoverage(db),
  ])
  // 每隊當天的比賽（對手、開賽時間、連結用）
  const gameOf = (abbr: string) => {
    const g = games.find((x: any) => x.home_abbr === abbr || x.away_abbr === abbr) as any
    if (!g) return null
    const home = g.home_abbr === abbr
    return { id: Number(g.id), date_utc: g.date_utc, status: g.status, is_home: home, opponent_abbr: home ? g.away_abbr : g.home_abbr }
  }

  // 依球隊分組，並標示主力缺陣警示
  const byTeam = new Map<string, any>()
  for (const r of rows) {
    const key = r.team_abbr ?? 'UNK'
    if (!byTeam.has(key)) {
      const game = gameOf(key)
      byTeam.set(key, {
        team: { id: r.team_id, abbr: r.team_abbr, name: r.team_name, name_zh: r.team_name_zh },
        game,
        report_pending: q.injuryReportPending(coverage, game, key), // 不算進主力缺陣
        players: [] as any[],
        key_players_out: 0,
      })
    }
    const t = byTeam.get(key)!
    const isKeyOut = !!r.is_starter && ['Out', 'Doubtful'].includes(r.status)
    if (isKeyOut && !t.report_pending) t.key_players_out += 1
    t.players.push({
      player_id: r.player_id,
      name: r.player_name,
      position: r.position,
      is_starter: !!r.is_starter,
      status: r.status,
      reason: r.reason,
      report_time_utc: r.report_time_utc,
      source: r.source,
      key_absence_alert: isKeyOut,
    })
  }

  return c.json({
    tpe_date: date,
    total_games: games.length,
    total_reports: rows.length,
    teams: [...byTeam.values()].sort((a, b) => Number(a.report_pending) - Number(b.report_pending) || b.key_players_out - a.key_players_out),
  })
})

/* ------------------------------------------------------------------ */
/* §3.3-8  GET /api/predictions/:gameId                                */
/* ------------------------------------------------------------------ */

api.get('/predictions/:gameId', async (c) => {
  const db = await requestDb(c)
  const gameId = Number(c.req.param('gameId'))
  if (!Number.isInteger(gameId)) return c.json({ error: 'invalid game id' }, 400)
  const pred = await q.getLatestPredictionForGame(db, gameId)
  if (!pred) return c.json({ game_id: gameId, prediction: null, message: '尚無預測資料' }, 200)
  return c.json({ game_id: gameId, prediction: shapePrediction(pred) })
})

/* ------------------------------------------------------------------ */
/* §3.3-9  GET /api/odds/:gameId — 盤口快照歷史（供折線圖）              */
/* ------------------------------------------------------------------ */

api.get('/odds/:gameId', async (c) => {
  const db = await requestDb(c)
  const gameId = Number(c.req.param('gameId'))
  if (!Number.isInteger(gameId)) return c.json({ error: 'invalid game id' }, 400)
  const rows = (await q.getOddsHistory(db, gameId)).map(shapeOdds)

  // 依 source+market 分組為時間序列，前端直接餵給 Chart.js
  const series = new Map<string, any>()
  for (const r of rows) {
    // D.1：同一來源的不同 bookmaker 是不同時間序列（不可混成一條線）
    const key = `${r.source}:${r.bookmaker ?? r.source}:${r.market}`
    if (!series.has(key)) {
      series.set(key, { source: r.source, bookmaker: r.bookmaker ?? r.source, market: r.market, points: [] as any[] })
    }
    series.get(key)!.points.push({
      t: r.fetched_at,
      line: r.line,
      home_odds: r.home_odds,
      away_odds: r.away_odds,
      over_odds: r.over_odds,
      under_odds: r.under_odds,
      draw_odds: r.draw_odds,
      market_status: r.market_status,
      last_seen_at: r.last_seen_at,
    })
  }
  return c.json({ game_id: gameId, snapshots: rows, series: [...series.values()] })
})

/* ------------------------------------------------------------------ */
/* §3.3-10  /api/bets — 個人下單紀錄（需登入）                             */
/*   D.5 起移至 src/routes/decision.ts（provenance / risk-v1 檢查 / void / correction / 稽核紀錄）；  */
/*   0008 未套用時該模組退回本階段以前的行為。                                                     */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* §3.3-11  GET /api/system/status — 各資料來源最後更新時間               */
/* ------------------------------------------------------------------ */

api.get('/system/status', async (c) => {
  const db = await requestDb(c)
  const rows = await q.getDataSources(db)
  const now = Date.now()

  const sources = rows.map((r) => {
    const last = r.last_success_at ? new Date(r.last_success_at).getTime() : null
    const ageMin = last ? Math.round((now - last) / 60000) : null
    const expected = r.expected_interval_min ?? null
    return {
      source_key: r.source_key,
      display_name: r.display_name,
      category: r.category,
      last_success_at: r.last_success_at,
      last_attempt_at: r.last_attempt_at,
      last_status: r.last_status,
      last_error: r.last_error,
      expected_interval_min: expected,
      records_updated: r.records_updated,
      last_outcome: r.last_outcome ?? null, // D.1：success / partial / no_nba_markets / parser_changed / quota_low …
      age_minutes: ageMin,
      ...classifySource(r, rows, now),
    }
  })

  return c.json({
    checked_at: new Date().toISOString(),
    db_driver: db.driver,
    db_via: db.via ?? null,
    stage: 'stage-2',
    note: db.driver === 'd1'
      ? '本機 D1 開發資料；狀態不代表正式環境。'
      : '來源狀態由 Python 排程器記錄；歷史回填、備援待命與排程休息不等於即時資料過期。',
    overall:
      sources.some((s) => s.operational && s.health === 'error')
        ? 'error'
        : sources.some((s) => s.operational && s.health === 'warn')
          ? 'warn'
          : sources.some((s) => s.operational && s.health === 'ok') ? 'ok' : 'unknown',
    sources,
  })
})

/* ------------------------------------------------------------------ */
/* 回測 / 績效：模型指標（規格書 §3.4-15）                                */
/* ------------------------------------------------------------------ */

api.get('/metrics', async (c) => {
  const db = await requestDb(c)
  const rows = await q.getModelMetrics(db)
  return c.json({ metrics: rows })
})

api.get('/metrics/prospective', async (c) => {
  c.header('Cache-Control', 'no-store')
  const rows = await q.getModelEvaluationReports(await requestDb(c))
  const reports = rows.map((row) => {
    const report = parseJson(row.payload)
    const generated = new Date(row.generated_at).getTime()
    // 定期回顧是固定紀錄，不會過期；並行比較每天更新一次，其餘每 30 分鐘
    const review = String(row.report_key).startsWith('model-review-v1/')
    const maxAge = review ? Infinity : row.report_key === 'player-impact-shadow-v1' ? 26 * 3600000 : 90 * 60000
    return { key: row.report_key, generated_at: row.generated_at, report,
      stale: !report || !Number.isFinite(generated) || generated > Date.now() || Date.now() - generated > maxAge }
  })
  return c.json({ status: reports.length ? 'available' : 'waiting', reports })
})

api.get('/teams', async (c) => {
  const db = await requestDb(c)
  return c.json({ teams: await q.getAllTeams(db) })
})

export default api
