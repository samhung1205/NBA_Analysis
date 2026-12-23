/** 傷病頁：依當天比賽分配名單（記憶體 SQLite + Hono，不連網）。 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import routes from '../src/routes/api.ts'
import { etDateString } from '../src/lib/time.ts'
import { getDb } from '../src/db/index.ts'
import { getGamesByTpeDate } from '../src/db/queries.ts'
import { getKeyAbsences } from '../src/db/decision-queries.ts'

const root = new URL('../', import.meta.url)
const sql = new DatabaseSync(':memory:')
const dir = new URL('migrations/d1/', root)
for (const name of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(name, dir), 'utf8'))
const statement = (query, params = []) => ({
  bind: (...args) => statement(query, args),
  all: async () => ({ results: sql.prepare(query).all(...params) }),
  first: async () => sql.prepare(query).get(...params) ?? null,
})
const env = { DB: { prepare: statement } }
const getJson = async (path) => {
  const r = await routes.request(path, {}, env)
  assert.equal(r.status, 200)
  return r.json()
}
const get = (date) => getJson(`/injuries/today?date=${date}`)
/** 決策中心的主力缺陣：{ game_id: ['名字:狀態[:pending]'] } */
const absences = async (date) => {
  const db = await getDb(env)
  const map = await getKeyAbsences(db, await getGamesByTpeDate(db, date))
  return Object.fromEntries([...map].map(([k, v]) => [k, v.map((p) => `${p.name}:${p.status}${p.report_pending ? ':pending' : ''}`).sort()]))
}
const gameInjuries = async (gid) => (await getJson(`/games/${gid}`)).injuries
const id = (q, ...a) => Number(sql.prepare(q).run(...a).lastInsertRowid)
const team = (abbr) => id('INSERT INTO teams (abbr, name, name_zh) VALUES (?, ?, ?)', abbr, abbr, abbr)
const [GSW, DAL, LAL, BOS] = ['GSW', 'DAL', 'LAL', 'BOS'].map(team)
const player = (name, t) => id("INSERT INTO players (name, team_id, status, is_starter) VALUES (?, ?, 'active', 1)", name, t)
const game = (nba, date, h, a, status) => id("INSERT INTO games (nba_game_id, season, date_utc, home_team_id, away_team_id, status) VALUES (?, '2026-27', ?, ?, ?, ?)", nba, date, h, a, status)
const report = (time, p, t, g, status) => id("INSERT INTO injuries (report_time_utc, player_id, team_id, game_id, status, reason, source) VALUES (?, ?, ?, ?, ?, 'x', 'nba_official')", time, p, t, g, status)

// 台灣 12/20 舊比賽；12/23 GSW–DAL；12/24 LAL–GSW（GSW 連兩天）、BOS–DAL
const old = game('1', '2026-12-20T03:00:00Z', GSW, LAL, 'final')
const today = game('2', '2026-12-23T03:30:00Z', GSW, DAL, 'scheduled')
const next = game('3', '2026-12-24T03:00:00Z', LAL, GSW, 'scheduled')
game('4', '2026-12-24T00:30:00Z', BOS, DAL, 'scheduled')
const longOut = player('Long Out', GSW)
report('2026-12-19T21:00:00Z', longOut, GSW, old, 'Out') // 之後狀態沒變，不會再有新的一列
const healed = player('Healed', GSW)
report('2026-12-19T21:00:00Z', healed, GSW, old, 'Out')
report('2026-12-21T21:00:00Z', healed, GSW, old, 'Available')
const traded = player('Traded', BOS)
report('2026-12-19T21:00:00Z', traded, LAL, old, 'Out')
const lakers = player('Laker', LAL)
report('2026-12-22T22:00:00Z', lakers, LAL, next, 'Doubtful') // 今天申報，比賽在明天
const flips = player('Flips', GSW)
report('2026-12-22T22:00:00Z', flips, GSW, today, 'Out')
report('2026-12-23T22:00:00Z', flips, GSW, next, 'Questionable') // 較新的申報是下一場的

let passed = 0
const ok = (name, fn) => { fn(); passed++; console.log(`  ✓ ${name}`) }
const names = (d, abbr) => (d.teams.find((t) => t.team.abbr === abbr)?.players ?? []).map((p) => `${p.name}:${p.status}`).sort()

let d23 = await get('2026-12-23')
let d24 = await get('2026-12-24')
ok('長期缺陣、狀態沒變的球員會列在當天', () => assert.ok(names(d23, 'GSW').includes('Long Out:Out')))
ok('明天比賽的球隊不列在今天，列在明天並附對手', () => {
  assert.deepEqual(d23.teams.map((t) => t.team.abbr), ['GSW'])
  assert.equal(d23.teams[0].game.opponent_abbr, 'DAL')
  assert.deepEqual(names(d24, 'LAL'), ['Laker:Doubtful'])
  assert.ok(d24.teams.every((t) => t.game))
})
ok('取開賽前最新一筆：今天看今天那場的狀態，明天看較新的', () => {
  assert.ok(names(d23, 'GSW').includes('Flips:Out'))
  assert.ok(names(d24, 'GSW').includes('Flips:Questionable'))
})
ok('已康復與已離隊的球員不列', () => {
  assert.ok(!names(d23, 'GSW').some((n) => n.startsWith('Healed')))
  assert.ok(!d24.teams.some((t) => t.players.some((p) => p.name === 'Traded')))
})
ok('沒有 injury_reports 表時不宣稱還沒申報；主力缺陣數與排序正確', () => {
  assert.ok(d24.teams.every((t) => t.report_pending === false))
  assert.equal(d23.teams[0].key_players_out, 2)
})
const none = await get('2026-12-28')
ok('沒有比賽的日期回傳 0 場', () => assert.deepEqual([none.total_games, none.teams.length], [0, 0]))

sql.exec('CREATE TABLE injury_reports (report_time_utc TEXT, coverage TEXT)')
const cover = (time, c) => sql.prepare('INSERT INTO injury_reports VALUES (?, ?)').run(time, JSON.stringify(c))
cover('2026-12-23T03:00:00Z', { '2026-12-22': { GSW: { nys: false }, DAL: { nys: false } }, '2026-12-23': { LAL: { nys: false }, GSW: { nys: true } } })
d23 = await get('2026-12-23')
d24 = await get('2026-12-24')
ok('連兩天出賽、下一場還沒申報：標示並排最後，不算主力缺陣', () => {
  const g = d24.teams.at(-1)
  assert.equal(g.team.abbr, 'GSW')
  assert.equal(g.report_pending, true)
  assert.equal(g.key_players_out, 0)
  assert.equal(d24.teams[0].key_players_out, 1)
  assert.equal(d23.teams[0].report_pending, false)
})
// 單場頁與決策中心用同一套名單
const todayGame = await gameInjuries(today)
const nextGame = await gameInjuries(next)
const oldGame = await gameInjuries(old)
const [abs23, abs24] = [await absences('2026-12-23'), await absences('2026-12-24')]
ok('單場頁：長期缺陣會列，下一場才申報的不混進來，還沒申報的球隊有標示', () => {
  assert.deepEqual(todayGame.map((i) => `${i.player_name}:${i.status}`).sort(), ['Flips:Out', 'Long Out:Out'])
  assert.ok(todayGame.every((i) => i.report_pending === false))
  assert.deepEqual(nextGame.map((i) => `${i.player_name}:${i.report_pending}`).sort(), ['Flips:true', 'Laker:false', 'Long Out:true'])
})
ok('單場頁：完賽的比賽看當時的狀態，不受之後的申報影響', () => {
  assert.deepEqual(oldGame.map((i) => `${i.player_name}:${i.status}`).sort(), ['Healed:Out', 'Long Out:Out', 'Traded:Out'])
  assert.ok(oldGame.every((i) => i.report_pending === false))
})
ok('決策中心：主力缺陣含長期缺陣，出賽存疑不算，還沒申報的有標示', () => {
  assert.deepEqual(abs23, { [today]: ['Flips:Out', 'Long Out:Out'] })
  assert.deepEqual(abs24, { [next]: ['Laker:Doubtful', 'Long Out:Out:pending'] })
})
ok('美東賽事日換算（含夏令時間）', () => {
  assert.equal(etDateString('2026-12-24T03:00:00Z'), '2026-12-23')
  assert.equal(etDateString('2026-04-10T04:30:00Z'), '2026-04-10')
})
console.log(`\n${passed} passed`)
