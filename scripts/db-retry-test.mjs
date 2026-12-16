// Postgres adapter：連線階段逾時只換一條新連線重試一次；查詢錯誤不重試。
// 用假的 postgres.js client，不連任何資料庫。
import assert from 'node:assert/strict'
import { createPostgresDb, isConnectTimeout, postgresTarget } from '../src/db/index.ts'
import { resolveSessionSecret } from '../src/lib/auth.ts'

const timeout = () => Object.assign(new Error('write CONNECT_TIMEOUT'), { code: 'CONNECT_TIMEOUT' })

/** behaviour: 'timeout' 每個查詢都連線逾時；'ok' 正常回傳；其他字串當成查詢錯誤碼 */
function fakeClient(behaviour, log) {
  const client = {
    ended: false,
    sent: [],
    unsafe(text, params) {
      if (behaviour === 'timeout') return Promise.reject(timeout())
      if (behaviour !== 'ok') return Promise.reject(Object.assign(new Error('query failed'), { code: behaviour }))
      client.sent.push(text)
      return Promise.resolve(Object.assign([{ id: 7, text, params }], { count: 1 }))
    },
    async begin(fn) {
      if (behaviour === 'timeout') throw timeout()
      client.sent.push('BEGIN')
      const out = await fn({ unsafe: (t, p) => client.unsafe(t, p) })
      client.sent.push('COMMIT')
      return out
    },
    async end() { client.ended = true },
  }
  log.push(client)
  return client
}

function factory(...behaviours) {
  const clients = []
  let i = 0
  const connect = () => fakeClient(behaviours[Math.min(i++, behaviours.length - 1)], clients)
  return { connect, clients }
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('只認連線階段逾時', () => {
  assert.equal(isConnectTimeout(timeout()), true)
  assert.equal(isConnectTimeout({ code: '23505' }), false)
  assert.equal(isConnectTimeout(null), false)
})

test('第一次連線逾時：換新連線後查詢成功，舊連線關閉', async () => {
  const { connect, clients } = factory('timeout', 'ok')
  const db = createPostgresDb(connect)
  const rows = await db.all('SELECT * FROM games WHERE id = ?', [5])
  assert.equal(rows[0].text, 'SELECT * FROM games WHERE id = $1')
  assert.deepEqual(rows[0].params, [5])
  assert.equal(clients.length, 2)
  await Promise.resolve()
  assert.equal(clients[0].ended, true)
})

test('同一個請求只重試一次：第二條也逾時就拋出', async () => {
  const { connect, clients } = factory('timeout', 'timeout', 'ok')
  const db = createPostgresDb(connect)
  await assert.rejects(db.one('SELECT 1'), (e) => e.code === 'CONNECT_TIMEOUT')
  assert.equal(clients.length, 2)
  await assert.rejects(db.one('SELECT 1'), (e) => e.code === 'CONNECT_TIMEOUT')
  assert.equal(clients.length, 2, '不再建立第三條連線')
})

test('查詢錯誤不重試，也不換連線', async () => {
  const { connect, clients } = factory('23505', 'ok')
  const db = createPostgresDb(connect)
  await assert.rejects(db.run('INSERT INTO bets(id) VALUES (?)', [1]), (e) => e.code === '23505')
  assert.equal(clients.length, 1)
})

test('並行查詢一起逾時：共用同一條新連線，各自成功', async () => {
  const { connect, clients } = factory('timeout', 'ok')
  const db = createPostgresDb(connect)
  const [a, b, c] = await Promise.all([db.all('SELECT 1'), db.all('SELECT 2'), db.one('SELECT 3')])
  assert.equal(a[0].text, 'SELECT 1')
  assert.equal(b[0].text, 'SELECT 2')
  assert.equal(c.text, 'SELECT 3')
  assert.equal(clients.length, 2)
  assert.deepEqual(clients[1].sent.sort(), ['SELECT 1', 'SELECT 2', 'SELECT 3'])
})

test('交易在連線逾時後整個重跑一次，每個語句只送出一次', async () => {
  const { connect, clients } = factory('timeout', 'ok')
  const db = createPostgresDb(connect)
  const counts = await db.atomic([
    { sql: 'UPDATE bankroll SET v = ? WHERE risk_state_version = ?', params: [1, 2] },
    { sql: 'INSERT INTO bets(id) VALUES (?)', params: [3] },
  ])
  assert.deepEqual(counts, [1, 1])
  assert.deepEqual(clients[0].sent, [])
  assert.deepEqual(clients[1].sent, [
    'BEGIN',
    'UPDATE bankroll SET v = $1 WHERE risk_state_version = $2',
    'INSERT INTO bets(id) VALUES ($1)',
    'COMMIT',
  ])
})

test('有 Hyperdrive binding 時優先使用，否則退回 DATABASE_URL', () => {
  const hd = { connectionString: 'postgresql://hd.example.test/db' }
  assert.deepEqual(postgresTarget({ HYPERDRIVE: hd, DATABASE_URL: 'postgresql://direct.example.test/db' }),
    { url: 'postgresql://hd.example.test/db', via: 'hyperdrive' })
  assert.deepEqual(postgresTarget({ DATABASE_URL: 'postgresql://direct.example.test/db' }),
    { url: 'postgresql://direct.example.test/db', via: 'direct' })
  assert.equal(postgresTarget({}), null)
})

test('只有 Hyperdrive 也算正式環境：SESSION_SECRET 缺少或過弱就拒絕', () => {
  const HYPERDRIVE = { connectionString: 'postgresql://hd.example.test/db' }
  assert.throws(() => resolveSessionSecret({ HYPERDRIVE }), /SESSION_SECRET/)
  assert.throws(() => resolveSessionSecret({ HYPERDRIVE, SESSION_SECRET: 'short' }), /SESSION_SECRET/)
  const strong = 'x'.repeat(48)
  assert.equal(resolveSessionSecret({ HYPERDRIVE, SESSION_SECRET: strong }), strong)
})

let failed = 0
for (const [name, fn] of tests) {
  try { await fn(); console.log(`  ✓ ${name}`) }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.message}`) }
}
console.log(`\n${tests.length - failed} passed${failed ? `, ${failed} failed` : ''}`)
if (failed) process.exit(1)
