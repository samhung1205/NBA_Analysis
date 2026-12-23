/**
 * 資料查詢層
 * ------------------------------------------------------------
 * 所有 SQL 集中於此，routes 只組裝回應格式。
 * SQL 一律使用 `?` 佔位符與標準語法，D1(SQLite) 與 Postgres 皆可執行。
 */

import type { Db } from './index'
import { etDateString, tpeDayRangeUtc } from '../lib/time'

export type GameRow = {
  id: number
  nba_game_id: string | null
  season: string
  date_utc: string
  status: string
  arena: string | null
  home_pts: number | null
  away_pts: number | null
  home_h1: number | null
  away_h1: number | null
  home_h2: number | null
  away_h2: number | null
  home_team_id: number
  away_team_id: number
  home_abbr: string
  home_name: string
  home_name_zh: string | null
  away_abbr: string
  away_name: string
  away_name_zh: string | null
}

const GAME_SELECT = `
  SELECT g.id, g.nba_game_id, g.season, g.date_utc, g.status, g.arena,
         g.home_pts, g.away_pts, g.home_h1, g.away_h1, g.home_h2, g.away_h2,
         g.home_q1, g.home_q2, g.home_q3, g.home_q4, g.home_ot,
         g.away_q1, g.away_q2, g.away_q3, g.away_q4, g.away_ot,
         g.home_team_id, g.away_team_id,
         ht.abbr AS home_abbr, ht.name AS home_name, ht.name_zh AS home_name_zh,
         at.abbr AS away_abbr, at.name AS away_name, at.name_zh AS away_name_zh
  FROM games g
  JOIN teams ht ON ht.id = g.home_team_id
  JOIN teams at ON at.id = g.away_team_id
`

/** 指定台灣日期的賽事（含球隊資訊） */
export async function getGamesByTpeDate(db: Db, tpeDate: string): Promise<GameRow[]> {
  const { startUtc, endUtc } = tpeDayRangeUtc(tpeDate)
  return db.all<GameRow>(
    `${GAME_SELECT} WHERE g.date_utc >= ? AND g.date_utc < ? ORDER BY g.date_utc ASC`,
    [startUtc, endUtc]
  )
}

export async function getGameById(db: Db, id: number): Promise<GameRow | null> {
  return db.one<GameRow>(`${GAME_SELECT} WHERE g.id = ?`, [id])
}

/** 預測的顯示欄位（不含 features_json；那是每場約 5 KB 的 JSON，只有需要的端點才另外選） */
const PREDICTION_COLUMNS = `p.id, p.game_id, p.model_version, p.created_at, p.home_win_prob, p.pred_margin, p.pred_total,
  p.pred_home_h1, p.pred_away_h1, p.pred_home_h2, p.pred_away_h2, p.confidence`

/**
 * 每場最新一筆預測（批次）
 * - withFeatures = false（決策中心）：不讀 features_json，減少 DB 傳輸。
 */
export async function getLatestPredictions(db: Db, gameIds: number[], opts: { withFeatures?: boolean } = {}) {
  if (!gameIds.length) return new Map<number, any>()
  const ph = gameIds.map(() => '?').join(',')
  const select = opts.withFeatures === false ? PREDICTION_COLUMNS : `${PREDICTION_COLUMNS}, p.features_json`
  const rows = await db.all<any>(
    `SELECT ${select} FROM predictions p
      WHERE p.game_id IN (${ph})
        AND p.created_at = (
          SELECT MAX(p2.created_at) FROM predictions p2 WHERE p2.game_id = p.game_id
        )`,
    gameIds
  )
  const map = new Map<number, any>()
  for (const r of rows) if (!map.has(r.game_id)) map.set(r.game_id, r)
  return map
}

export async function getLatestPredictionForGame(db: Db, gameId: number) {
  return db.one<any>(
    `SELECT * FROM predictions WHERE game_id = ? ORDER BY created_at DESC LIMIT 1`,
    [gameId]
  )
}

/**
 * 盤口的 API 欄位（shapeOdds 用到的；不含 raw_json / content_hash 等擷取稽核欄位，那些只留在 DB）。
 * D1 與 Postgres 都有這些欄位（0001 + 0004）。
 */
const ODDS_COLUMNS = `o.id, o.game_id, o.fetched_at, o.source, o.market, o.line, o.home_odds, o.away_odds, o.over_odds, o.under_odds,
  o.bookmaker, o.market_type, o.period, o.outcome_set, o.away_line, o.draw_odds, o.model_target, o.model_threshold,
  o.market_status, o.source_updated_at, o.last_seen_at`

/**
 * 每場 / 每來源 / 每 bookmaker / 每玩法的最新盤口（批次）
 * - D.1 起同一來源可有多家 bookmaker（The Odds API）：latest 以 bookmaker 分開取，不混在一起。
 *   舊資料 bookmaker 為 NULL → 視為來源本身（台彩只有自己一家）。
 * - 最新一筆若為 suspended / closed，代表「目前沒有可下注的報價」→ 不回傳（不退回較舊的 open 報價）。
 *   舊資料（market_status 為 NULL）視為 open。歷史仍完整保留在 odds_snapshots（見 getOddsHistory）。
 */
export async function getLatestOdds(db: Db, gameIds: number[]) {
  if (!gameIds.length) return new Map<number, any[]>()
  const ph = gameIds.map(() => '?').join(',')
  const rows = await db.all<any>(
    `SELECT ${ODDS_COLUMNS} FROM odds_snapshots o
      WHERE o.game_id IN (${ph})
        AND o.fetched_at = (
          SELECT MAX(o2.fetched_at) FROM odds_snapshots o2
           WHERE o2.game_id = o.game_id AND o2.source = o.source AND o2.market = o.market
             AND COALESCE(o2.bookmaker, o2.source) = COALESCE(o.bookmaker, o.source)
        )
      ORDER BY o.source, o.market, o.bookmaker`,
    gameIds
  )
  const map = new Map<number, any[]>()
  for (const r of rows) {
    if (r.market_status != null && r.market_status !== 'open') continue
    if (!map.has(r.game_id)) map.set(r.game_id, [])
    map.get(r.game_id)!.push(r)
  }
  return map
}

/**
 * D.2：指定 odds snapshot 的定價結果（Python pricing engine 寫入 market_pricing_snapshots；這裡只讀、不計算）
 * - 每個 snapshot 可能有多組定價（每次有新的預測就多一組）→ 取 analysis_as_of 最新、同時間取 prediction_id 最大的那組。
 * - 表尚未建立（migration 0005 未套用）→ 回傳 null，API 以 pricing.status='unavailable' 呈現，不讓整個端點失敗。
 */
export async function getPricingForSnapshots(db: Db, snapshotIds: number[], pricingVersion: string) {
  if (!snapshotIds.length) return [] as any[]
  const ph = snapshotIds.map(() => '?').join(',')
  try {
    return await db.all<any>(
      `SELECT m.* FROM market_pricing_snapshots m
        WHERE m.odds_snapshot_id IN (${ph}) AND m.pricing_version = ?
          AND m.analysis_as_of = (
            SELECT MAX(m2.analysis_as_of) FROM market_pricing_snapshots m2
             WHERE m2.odds_snapshot_id = m.odds_snapshot_id AND m2.pricing_version = m.pricing_version
          )
        ORDER BY m.odds_snapshot_id, m.id`,
      [...snapshotIds, pricingVersion]
    )
  } catch (e) {
    console.warn('market_pricing_snapshots 讀取失敗（migration 0005 未套用？）', (e as Error)?.message)
    return null
  }
}

/**
 * D.3：指定定價列的最新 sizing（Python sizing engine 寫入 bet_sizing_snapshots；這裡只讀、不計算 Kelly / 上限 / 縮放）
 * - 同一定價列在不同組合（portfolio_key）下可能有多組 sizing → 取 analysis_as_of 最新的一組。
 * - 表尚未建立（migration 0006 未套用）→ 回傳 null，API 以 sizing.status='unavailable' 呈現。
 */
export async function getSizingForPricing(db: Db, pricingIds: number[], riskPolicyVersion: string) {
  if (!pricingIds.length) return [] as any[]
  const ph = pricingIds.map(() => '?').join(',')
  try {
    return await db.all<any>(
      `SELECT s.* FROM bet_sizing_snapshots s
        WHERE s.market_pricing_snapshot_id IN (${ph}) AND s.risk_policy_version = ?
          AND s.analysis_as_of = (
            SELECT MAX(s2.analysis_as_of) FROM bet_sizing_snapshots s2
             WHERE s2.market_pricing_snapshot_id = s.market_pricing_snapshot_id
               AND s2.risk_policy_version = s.risk_policy_version
          )
        ORDER BY s.market_pricing_snapshot_id, s.id`,
      [...pricingIds, riskPolicyVersion]
    )
  } catch (e) {
    console.warn('bet_sizing_snapshots 讀取失敗（migration 0006 未套用？）', (e as Error)?.message)
    return null
  }
}

/** D.3：某個 betting day（台灣日期）最新一次 sizing 的全部列（單日 exposure 檢視；只讀） */
export async function getSizingForDay(db: Db, bettingDay: string, riskPolicyVersion: string) {
  try {
    return await db.all<any>(
      `SELECT s.*, ht.abbr AS home_abbr, at.abbr AS away_abbr, g.date_utc
         FROM bet_sizing_snapshots s
         JOIN games g ON g.id = s.game_id
         JOIN teams ht ON ht.id = g.home_team_id
         JOIN teams at ON at.id = g.away_team_id
        WHERE s.betting_day = ? AND s.risk_policy_version = ?
          AND s.analysis_as_of = (
            SELECT MAX(s2.analysis_as_of) FROM bet_sizing_snapshots s2
             WHERE s2.betting_day = s.betting_day AND s2.risk_policy_version = s.risk_policy_version
          )
        ORDER BY g.date_utc, s.game_id, s.source, s.bookmaker, s.market, s.id`,
      [bettingDay, riskPolicyVersion]
    )
  } catch (e) {
    console.warn('bet_sizing_snapshots 讀取失敗（migration 0006 未套用？）', (e as Error)?.message)
    return null
  }
}

/** 單場完整盤口歷史（供折線圖） */
export async function getOddsHistory(db: Db, gameId: number) {
  return db.all<any>(
    `SELECT ${ODDS_COLUMNS} FROM odds_snapshots o WHERE o.game_id = ? ORDER BY o.fetched_at ASC, o.id ASC`,
    [gameId]
  )
}

/**
 * 比賽的傷病名單（傷病頁、單場頁、決策中心共用）：兩隊每位球員取開賽前最新一筆。
 *
 * injuries 只在狀態變化時才新增一列，長期缺陣的球員會一直掛在較早的比賽上，
 * 所以依球隊對到比賽，不能只看 injuries.game_id 或申報時間落在哪一天。
 * - 「可出賽」只在掛在這場時才列（否則是以前的傷病已經解除）。
 * - 已離隊的球員不列，除非那筆就是這場的申報。
 */
const injuriesOfGames = (where: string) => `
  SELECT i.id, i.report_time_utc, i.status, i.reason, i.source,
         g.id AS game_id, i.player_id,
         p.name AS player_name, p.position, p.is_starter,
         t.id AS team_id, t.abbr AS team_abbr, t.name AS team_name, t.name_zh AS team_name_zh
    FROM games g
    JOIN injuries i ON i.team_id IN (g.home_team_id, g.away_team_id)
    JOIN players  p ON p.id = i.player_id
    JOIN teams    t ON t.id = i.team_id
   WHERE ${where}
     AND i.report_time_utc = (
       SELECT MAX(i2.report_time_utc) FROM injuries i2
        WHERE i2.player_id = i.player_id AND i2.report_time_utc <= g.date_utc
     )
     AND (i.game_id = g.id OR (i.status <> 'Available' AND p.team_id = i.team_id))
   ORDER BY t.abbr ASC, i.status ASC, p.name ASC`

/** 指定台灣日期所有比賽的傷病名單 */
export async function getInjuriesByTpeDate(db: Db, tpeDate: string) {
  const { startUtc, endUtc } = tpeDayRangeUtc(tpeDate)
  return db.all<any>(injuriesOfGames('g.date_utc >= ? AND g.date_utc < ?'), [startUtc, endUtc])
}

/** 指定比賽的傷病名單；keyOnly 只取主力（先發）確定／很可能缺陣 */
export async function getInjuriesForGames(db: Db, gameIds: number[], { keyOnly = false } = {}) {
  if (!gameIds.length) return []
  const ph = gameIds.map(() => '?').join(',')
  const key = keyOnly ? " AND p.is_starter = 1 AND i.status IN ('Out', 'Doubtful')" : ''
  return db.all<any>(injuriesOfGames(`g.id IN (${ph})${key}`), gameIds)
}

export type InjuryCoverage = Record<string, Record<string, { nys?: boolean }>> | null

/** 未開賽，而且最新報告沒有這隊這場的申報（例如連兩天出賽）：名單是上一次申報的狀態 */
export function injuryReportPending(coverage: InjuryCoverage, game: { status: string; date_utc: Date | string } | null, abbr: string): boolean {
  if (!coverage || game?.status !== 'scheduled') return false
  const c = coverage[etDateString(game.date_utc)]?.[abbr]
  return !c || !!c.nys
}

/**
 * 最新一份官方傷病報告涵蓋的賽事日與球隊：{ 'YYYY-MM-DD'(ET): { ABBR: { nys } } }，nys = 還沒申報。
 * 本機 D1 沒有 injury_reports 表，回傳 null（無法判斷有沒有申報）。
 */
export async function getLatestInjuryCoverage(db: Db): Promise<InjuryCoverage> {
  try {
    const row = await db.one<any>('SELECT coverage FROM injury_reports ORDER BY report_time_utc DESC LIMIT 1', [])
    if (!row?.coverage) return null
    return typeof row.coverage === 'string' ? JSON.parse(row.coverage) : row.coverage
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message ?? e))) return null
    throw e
  }
}

/** 最近 N 場已完成比賽（球隊近況 / H2H 用） */
export async function getTeamRecentGames(db: Db, teamId: number, limit = 10) {
  return db.all<GameRow>(
    `${GAME_SELECT} WHERE (g.home_team_id = ? OR g.away_team_id = ?) AND g.status = 'final'
      ORDER BY g.date_utc DESC LIMIT ${Number(limit)}`,
    [teamId, teamId]
  )
}

/** 歷史對戰 H2H */
export async function getHeadToHead(db: Db, teamA: number, teamB: number, limit = 10) {
  return db.all<GameRow>(
    `${GAME_SELECT}
      WHERE g.status = 'final'
        AND ((g.home_team_id = ? AND g.away_team_id = ?) OR (g.home_team_id = ? AND g.away_team_id = ?))
      ORDER BY g.date_utc DESC LIMIT ${Number(limit)}`,
    [teamA, teamB, teamB, teamA]
  )
}

/** 單場雙方球隊數據 */
export async function getTeamGameStats(db: Db, gameId: number) {
  return db.all<any>(
    `SELECT s.*, t.abbr, t.name, t.name_zh
       FROM team_game_stats s JOIN teams t ON t.id = s.team_id
      WHERE s.game_id = ?`,
    [gameId]
  )
}

/** 單場球員 box score */
export async function getPlayerGameStats(db: Db, gameId: number) {
  return db.all<any>(
    `SELECT s.*, p.name AS player_name, p.position, t.abbr AS team_abbr
       FROM player_game_stats s
       JOIN players p ON p.id = s.player_id
       LEFT JOIN teams t ON t.id = s.team_id
      WHERE s.game_id = ?
      ORDER BY s.started DESC, s.min DESC`,
    [gameId]
  )
}

/** 個人投注紀錄 */
export async function getBets(db: Db, userId: number) {
  return db.all<any>(
    `SELECT b.*, g.date_utc, g.status AS game_status,
            g.home_pts, g.away_pts,
            ht.abbr AS home_abbr, at.abbr AS away_abbr,
            ht.name_zh AS home_name_zh, at.name_zh AS away_name_zh
       FROM bets b
       JOIN games g ON g.id = b.game_id
       JOIN teams ht ON ht.id = g.home_team_id
       JOIN teams at ON at.id = g.away_team_id
      WHERE b.user_id = ?
      ORDER BY b.placed_at DESC`,
    [userId]
  )
}

export async function getDataSources(db: Db) {
  return db.all<any>(`SELECT * FROM data_sources ORDER BY category, source_key`)
}

export async function getModelMetrics(db: Db) {
  return db.all<any>(
    `SELECT * FROM model_metrics ORDER BY evaluated_at DESC, model_version DESC`
  )
}

export async function getModelEvaluationReports(db: Db) {
  try {
    return await db.all<any>(`SELECT report_key, generated_at, payload FROM model_evaluation_reports
      WHERE report_key IN ('prospective-model-v1', 'adaptive-shadow-v1', 'player-impact-shadow-v1')
         OR report_key = (SELECT report_key FROM model_evaluation_reports WHERE report_key LIKE 'model-review-v1/%'
                           ORDER BY generated_at DESC, report_key DESC LIMIT 1)
      ORDER BY report_key`)
  } catch (error: any) {
    // Deploy-safe: missing migration is waiting; an actual DB outage must remain an error.
    if (error?.code === '42P01' || /no such table: (?:main\.)?model_evaluation_reports/i.test(error?.message || '')) return []
    throw error
  }
}

export async function getAllTeams(db: Db) {
  return db.all<any>(`SELECT * FROM teams ORDER BY conference, division, abbr`)
}
