#!/usr/bin/env node
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = mkdtempSync(join(ROOT, '.tmp-security-records-snapshot-'))
const DB_FILE = join(TMP, 'records.sqlite')
const ATTEMPTS = join(TMP, 'attempts')
mkdirSync(ATTEMPTS)
const ARM = join(TMP, 'arm')
const MARKER = join(TMP, 'snapshot-ready')
const RELEASE = join(TMP, 'release')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
let checks = 0
function check(name, condition, detail = '') {
  checks++
  if (condition) console.log(`  OK   ${name}`)
  else { failures++; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

const migration = readFileSync(join(ROOT, 'server/shared/db/schema.mjs'), 'utf8')
const ddl = [...migration.matchAll(/CREATE TABLE (?!IF NOT EXISTS meta|IF NOT EXISTS state_info)[\s\S]*?\);/g)].map((m) => m[0])
assert.ok(ddl.length >= 9, '规范化 schema 真源解析失败')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
for (const sql of ddl) db.exec(sql)
db.exec(`
  ALTER TABLE stories_v2 RENAME TO stories;
  ALTER TABLE sources_v2 RENAME TO sources;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)
ensureSchemaExtras(db)
const now = new Date().toISOString()
const insertForecast = db.prepare(`INSERT INTO forecast_events
  (id,story_id,kind,pred_type,date_sensitivity,date_precision,date,title,verdict,created_at,updated_at)
  VALUES (?,?,'event','result','date_sensitive','day','2026-12-01',?,?,?,?)`)
insertForecast.run('snapshot-hit', 'story-snapshot', '首轮命中', 'hit', now, now)

const tag = `${process.pid}-${Date.now()}`
const tempAccess = join(ROOT, 'server/shared/db', `.tmp-records-${tag}-access.mjs`)
const tempIndex = join(ROOT, 'server', `.tmp-records-${tag}-index.mjs`)
let accessSource = readFileSync(join(ROOT, 'server/shared/db/access.mjs'), 'utf8')
const aggregateAnchor = 'GROUP BY story_id`).all(...args)'
assert.equal(accessSource.split(aggregateAnchor).length - 1, 1, 'records 聚合插桩锚点必须唯一')
accessSource = accessSource.replace(aggregateAnchor, `${aggregateAnchor}
  if (!globalThis.__recordsSnapshotPauseDone && existsSync(${JSON.stringify(ARM)})) {
    globalThis.__recordsSnapshotPauseDone = true
    writeFileSync(${JSON.stringify(MARKER)}, 'ready')
    const waitWord = new Int32Array(new SharedArrayBuffer(4))
    while (!existsSync(${JSON.stringify(RELEASE)})) Atomics.wait(waitWord, 0, 0, 100)
  }`)
accessSource = accessSource.replace(
  "import { existsSync } from 'node:fs'",
  "import { existsSync, writeFileSync } from 'node:fs'",
)
writeFileSync(tempAccess, accessSource)

let indexSource = readFileSync(join(ROOT, 'server/index.mjs'), 'utf8')
assert.ok(indexSource.includes("from './shared/db/access.mjs'"))
assert.ok(indexSource.includes('const body = JSON.stringify(payload)'))
indexSource = indexSource.replace("from './shared/db/access.mjs'", `from './shared/db/${tempAccess.split('/').at(-1)}'`)
indexSource = indexSource.replace(
  'const body = JSON.stringify(payload)',
  `const body = JSON.stringify(payload)
      globalThis.__recordsSnapshotAttempts = (globalThis.__recordsSnapshotAttempts ?? 0) + 1
      writeFileSync(join(${JSON.stringify(ATTEMPTS)}, 'attempt-' + globalThis.__recordsSnapshotAttempts + '.json'), body)`,
)
writeFileSync(tempIndex, indexSource)

const portServer = net.createServer()
await new Promise((resolve, reject) => portServer.once('error', reject).listen(0, '127.0.0.1', resolve))
const port = portServer.address().port
await new Promise((resolve) => portServer.close(resolve))
const base = `http://127.0.0.1:${port}`
const childSource = `
  globalThis.fetch = async (input) => {
    throw new Error('isolated records snapshot blocked fetch: ' + String(input))
  }
  await import(${JSON.stringify(pathToFileURL(tempIndex).href)})
`
let child = null
let stdout = ''
let stderr = ''
function childLog() { return `\n--- child stdout ---\n${stdout.slice(-6000)}\n--- child stderr ---\n${stderr.slice(-6000)}` }
async function waitFor(label, predicate, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const value = await predicate()
    if (value) return value
    if (child && child.exitCode != null) throw new Error(`${label}: 子进程已退出 ${child.exitCode}${childLog()}`)
    await sleep(20)
  }
  throw new Error(`${label}: 等待超时${childLog()}`)
}
async function request(headers = {}) {
  const res = await fetch(base + '/api/records', { headers: { 'X-Forwarded-For': '198.51.100.90', ...headers } })
  return { status: res.status, etag: res.headers.get('etag'), encoding: res.headers.get('content-encoding'), text: await res.text() }
}
function attemptPayloads() {
  if (!existsSync(ATTEMPTS)) return []
  return readdirSync(ATTEMPTS).filter((name) => /^attempt-\d+\.json$/.test(name)).sort((a, b) => (
    Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])
  )).map((name) => JSON.parse(readFileSync(join(ATTEMPTS, name), 'utf8')))
}
function assertEventAxes(payload, hit, miss) {
  const rec = payload.records['story-snapshot']
  assert.ok(rec, 'story-snapshot record 缺失')
  const full = { hit, partial: 0, miss, unverifiable: 0, pending: 0 }
  const zero = { hit: 0, partial: 0, miss: 0, unverifiable: 0, pending: 0 }
  assert.deepEqual(rec.event, full)
  assert.deepEqual(rec.eventBySensitivity.date_sensitive, full)
  assert.deepEqual(rec.eventBySensitivity.date_insensitive, zero)
  assert.deepEqual(rec.eventByPrecision.day, full)
  assert.deepEqual(rec.eventByPrecision.week, zero)
  assert.deepEqual(rec.eventByPrecision.month, zero)
  assert.deepEqual(payload.totals.event, full)
  assert.deepEqual(payload.totals.eventBySensitivity.date_sensitive, full)
  assert.deepEqual(payload.totals.eventBySensitivity.date_insensitive, zero)
  assert.deepEqual(payload.totals.eventByPrecision.day, full)
  assert.deepEqual(payload.totals.eventByPrecision.week, zero)
  assert.deepEqual(payload.totals.eventByPrecision.month, zero)
}

try {
  child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    cwd: ROOT,
    env: {
      ...process.env,
      BLUE_LINE_DB_FILE: DB_FILE,
      BLUE_LINE_PORT: String(port),
      SERVER_CRON_ENABLED: '0',
      WATCHDOG_ENABLED: '0',
      BLUE_LINE_PRODUCT_MODE: 'full',
      DEEPSEEK_API_KEY: '', ARK_API_KEY: '', EODHD: '', DATAPRO_KEY: '', RESEND_API_KEY: '',
      BLUE_LINE_RECORDS_CACHE_TTL_MS: '60000',
      BLUE_LINE_EODHD_USAGE_FILE: join(TMP, 'eodhd-usage.json'),
      BLUE_LINE_DATAPRO_USAGE_FILE: join(TMP, 'datapro-usage.json'),
      BLUE_LINE_MARKET_FAILURES_FILE: join(TMP, 'market-failures.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-50_000) })
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-50_000) })
  await waitFor('HTTP ready', async () => {
    try { return (await fetch(base + '/api/live')).status === 200 } catch { return false }
  })
  check('records 隔离服务使用临时库与随机 loopback', port !== 8787 && port !== 3000)

  writeFileSync(ARM, 'pause-next-build')
  const pending = request()
  await waitFor('首轮聚合快照已建立', () => existsSync(MARKER))
  insertForecast.run('snapshot-miss', 'story-snapshot', '中途写入未中', 'miss', now, now)
  writeFileSync(RELEASE, 'continue')
  const response = await pending
  const attempts = attemptPayloads()
  check('中途提交触发同 flight 至少两次构建', response.status === 200 && attempts.length >= 2, `attempts=${attempts.length}`)
  assertEventAxes(attempts[0], 1, 0)
  check('首轮只读事务让聚合、敏感性、精度及 totals 全部保持 hit=1/miss=0', true)
  const finalPayload = JSON.parse(response.text)
  assertEventAxes(finalPayload, 1, 1)
  check('最终响应自动重建并让所有轴一致为 hit=1/miss=1', true)
  assertEventAxes(attempts.at(-1), 1, 1)

  const cached = await request({ 'X-Forwarded-For': '198.51.100.91' })
  check('立即重读不新增构建且 body/ETag 完全相同', cached.status === 200 && attemptPayloads().length === attempts.length
    && cached.text === response.text && cached.etag === response.etag && Boolean(cached.etag))
  const notModified = await request({ 'X-Forwarded-For': '198.51.100.92', 'If-None-Match': response.etag })
  check('稳定快照仍支持 If-None-Match = 304', notModified.status === 304 && notModified.text === ''
    && notModified.etag === response.etag && attemptPayloads().length === attempts.length)
  const gzip = await request({ 'X-Forwarded-For': '198.51.100.93', 'Accept-Encoding': 'gzip' })
  check('gzip 与 identity 返回同一最终快照且不重建', gzip.status === 200 && gzip.encoding === 'gzip'
    && gzip.text === response.text && gzip.etag === response.etag && attemptPayloads().length === attempts.length)
} catch (err) {
  failures++
  console.error('  FAIL 未捕获测试异常：', err?.stack ?? err, childLog())
} finally {
  if (child && child.exitCode == null) {
    try { child.kill('SIGTERM') } catch { /* already exited */ }
    const exited = await Promise.race([once(child, 'exit').then(() => true), sleep(5000).then(() => false)])
    if (!exited && child.exitCode == null) {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
      await once(child, 'exit').catch(() => {})
    }
  }
  try { db.close() } catch { /* already closed */ }
  rmSync(tempIndex, { force: true })
  rmSync(tempAccess, { force: true })
  rmSync(TMP, { recursive: true, force: true })
}
console.log(`\nrecords snapshot checks=${checks} failures=${failures}`)
process.exitCode = failures ? 1 : 0
