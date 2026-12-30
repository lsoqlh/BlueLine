#!/usr/bin/env node
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureAccountsTable } from '../server/modules/present/accounts-api.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = mkdtempSync(join(ROOT, '.tmp-security-governance-'))
const DB_FILE = join(TMP, 'governance.sqlite')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
let checks = 0
function check(name, condition, detail = '') {
  checks++
  if (condition) console.log(`  OK   ${name}`)
  else { failures++; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
function section(name) { console.log(`\n── ${name}`) }

process.env.OUTBOUND_BREAKER_REGISTRY_MAX = '24'
process.env.OUTBOUND_BREAKER_REGISTRY_TTL_MS = '1000'
const { LIMITS } = await import('../server/shared/limits.mjs')
const {
  readProjectProfile, readPeerTable, invalidateProjectCache, projectCacheInfo,
} = await import('../server/modules/process/project-db.mjs')
const {
  guardBefore, guardAfter, guardSnapshot, guardResetAll, CircuitOpenError,
} = await import('../server/shared/outbound-guard.mjs')

function fakeProjectDb() {
  const counts = { profile: 0, peer: 0 }
  const db = {
    prepare(sql) {
      if (sql.includes('FROM project_assets WHERE company_ref') && sql.includes('LIMIT 1')) {
        return { get: () => { counts.peer++; return null } }
      }
      if (sql.includes('FROM project_assets WHERE company_ref')) {
        return { all: () => { counts.profile++; return [] } }
      }
      return { all: () => [], get: () => null }
    },
  }
  return { db, counts }
}

function openError(host, now) {
  try { guardBefore(host, { now }); return null } catch (err) {
    return err instanceof CircuitOpenError ? err : null
  }
}

function runAlertProbe() {
  const source = `
    let now = Date.parse('2026-12-08T00:00:00Z')
    Date.now = () => now
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return { ok: true, json: async () => ({ code: 0 }) }
    }
    const { notifyOpsError, alertThrottleInfo } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'server/shared/alerting.mjs')).href)})
    await notifyOpsError('probe', new Error('first'), {}, { throttleKey: 'stable' })
    await notifyOpsError('probe', new Error('dynamic-second'), {}, { throttleKey: 'stable' })
    const afterStable = calls.length
    await notifyOpsError('probe', new Error('other'), {}, { throttleKey: 'other' })
    const afterOther = calls.length
    const capacity = alertThrottleInfo().capacity
    for (let i = 0; i < capacity - 2; i++) {
      await notifyOpsError('bulk', new Error(String(i)), {}, { throttleKey: 'bulk-' + i })
    }
    const full = alertThrottleInfo()
    const beforeOverflow = calls.length
    await notifyOpsError('bulk', new Error('overflow'), {}, { throttleKey: 'overflow' })
    await notifyOpsError('bulk', new Error('dynamic-active'), {}, { throttleKey: 'bulk-' + (capacity - 3) })
    const activeProtected = calls.length === beforeOverflow && alertThrottleInfo().size === capacity
    now += 1001
    await notifyOpsError('bulk', new Error('after-window'), {}, { throttleKey: 'after-window' })
    const boundedAfterEviction = alertThrottleInfo().size <= capacity && calls.length === beforeOverflow + 1
    now += alertThrottleInfo().ttlMs + 1
    await notifyOpsError('ttl', new Error('sweep'), {}, { throttleKey: 'ttl' })
    const ttlSize = alertThrottleInfo().size
    console.log(JSON.stringify({ afterStable, afterOther, full, activeProtected, boundedAfterEviction, ttlSize, calls: calls.length }))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: ROOT,
    env: {
      ...process.env,
      BLUE_LINE_ALERT_WEBHOOK_URL: 'https://ops-test.invalid/webhook',
      BLUE_LINE_ALERT_MIN_INTERVAL_MS: '1000',
      BLUE_LINE_ALERT_THROTTLE_MAX: '16',
      BLUE_LINE_ALERT_THROTTLE_TTL_MS: '2000',
    },
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout.trim().split('\n').at(-1))
}

// 临时库 DDL 只从生产迁移真源重放。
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
ensureAccountsTable(db)
const nowIso = new Date().toISOString()
const insertAccount = db.prepare(`INSERT INTO accounts (account_hash,email,prefs,follows,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
insertAccount.run('a'.repeat(64), 'digest-a@example.com', '{}', '[]', nowIso, nowIso)
insertAccount.run('b'.repeat(64), 'digest-b@example.com', '{}', '[]', nowIso, nowIso)
insertAccount.run('c'.repeat(64), null, '{}', '[]', nowIso, nowIso)
const fillerHashes = Array.from({ length: 127 }, (_, i) => i.toString(16).padStart(64, '0'))
for (const [i, hash] of fillerHashes.entries()) {
  insertAccount.run(hash, `digest-filler-${i}@example.com`, '{}', '[]', nowIso, nowIso)
}

// 只对被测入口加计数/故障桩；其余生产 import 与路由代码保持原样，文件在 finally 清理。
const tag = `${process.pid}-${Date.now()}`
const tempIndex = join(ROOT, 'server', `.tmp-governance-${tag}-index.mjs`)
const tempAccess = join(ROOT, 'server/shared/db', `.tmp-governance-${tag}-access.mjs`)
let indexSource = readFileSync(join(ROOT, 'server/index.mjs'), 'utf8')
assert.ok(indexSource.includes("from './shared/db/access.mjs'"))
assert.ok(indexSource.includes("import { gzipSync } from 'node:zlib'"))
assert.ok(indexSource.includes('const body = JSON.stringify(payload)'))
const recordsFlightStart = 'await new Promise((resolve) => setImmediate(resolve))\n    for (;;) {\n      const builtGeneration = recordsGeneration(db)'
assert.ok(indexSource.includes(recordsFlightStart))
indexSource = indexSource.replace("from './shared/db/access.mjs'", `from './shared/db/${tempAccess.split('/').at(-1)}'`)
indexSource = indexSource.replace(
  "import { gzipSync } from 'node:zlib'",
  `import { gzipSync as governanceOriginalGzip } from 'node:zlib'\nconst gzipSync = (...args) => { globalThis.__governanceTest.gzipCalls++; return governanceOriginalGzip(...args) }`,
)
// 故障构建短暂挂起，确保两个 HTTP 请求在失败前稳定进入同一个 flight。
indexSource = indexSource.replace(
  recordsFlightStart,
  'await new Promise((resolve) => setTimeout(resolve, globalThis.__governanceTest.failRecords > 0 ? 100 : 0))\n    for (;;) {\n      const builtGeneration = recordsGeneration(db)',
)
indexSource = indexSource.replace(
  'const body = JSON.stringify(payload)',
  'const body = (globalThis.__governanceTest.jsonCalls++, JSON.stringify(payload))',
)
writeFileSync(tempIndex, indexSource)
writeFileSync(tempAccess, `
  export * from './access.mjs'
  export function storyRecordsAll(db) {
    const state = globalThis.__governanceTest
    state.recordsCalls++
    if (state.failRecords > 0) { state.failRecords--; throw new Error('isolated records failure') }
    const marker = db.prepare("SELECT value FROM meta WHERE key='records-test'").get()?.value ?? '0'
    return { records: {}, totals: {}, storyCount: Number(marker) }
  }
`)

const portServer = net.createServer()
await new Promise((resolve, reject) => portServer.once('error', reject).listen(0, '127.0.0.1', resolve))
const port = portServer.address().port
await new Promise((resolve) => portServer.close(resolve))
const base = `http://127.0.0.1:${port}`
const childSource = `
  const state = { recordsCalls: 0, gzipCalls: 0, jsonCalls: 0, failRecords: 0 }
  globalThis.__governanceTest = state
  const report = (message) => { if (process.send) process.send(message, () => {}) }
  process.on('message', (message) => {
    if (message?.type !== 'control') return
    if (message.action === 'reset') { state.recordsCalls = 0; state.gzipCalls = 0; state.jsonCalls = 0; state.failRecords = 0 }
    if (message.action === 'fail') state.failRecords = message.count
    report({ type: 'control-ack', id: message.id, stats: { recordsCalls: state.recordsCalls, gzipCalls: state.gzipCalls, jsonCalls: state.jsonCalls } })
  })
  globalThis.fetch = async (input, init = {}) => {
    const raw = String(input)
    if (raw === 'https://api.resend.com/emails') {
      report({ type: 'mail', mail: JSON.parse(String(init.body ?? '{}')) })
      return new Response(JSON.stringify({ id: 'mock-digest' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    report({ type: 'blocked-fetch', url: raw })
    throw new Error('isolated governance test blocked fetch')
  }
  await import(${JSON.stringify(pathToFileURL(tempIndex).href)})
`

let child = null
let stdout = ''
let stderr = ''
const mails = []
const blocked = []
const pendingControls = new Map()
let controlId = 0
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
async function control(action, extra = {}) {
  if (!child?.connected) throw new Error('控制通道不可用')
  const id = ++controlId
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pendingControls.delete(id); reject(new Error(`控制 ${action} 超时`)) }, 5000)
    pendingControls.set(id, (message) => { clearTimeout(timer); resolve(message.stats) })
  })
  child.send({ type: 'control', id, action, ...extra })
  return reply
}
async function request(path, { ip = '198.51.100.50', method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'X-Forwarded-For': ip, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* HEAD/304/非 JSON 负控 */ }
  return { status: res.status, headers: res.headers, text, json }
}
const digestPost = (hash, ip = '198.51.100.80') => request('/api/account/digest/send', {
  method: 'POST', ip, headers: { 'Content-Type': 'application/json', 'X-Bl-Account': hash }, body: {},
})

try {
  section('默认限流档位与 project LRU/TTL')
  check('health/records/storyRead 默认宽松（120/60/120 次每分钟）',
    LIMITS.rate.health[0] === 120 && LIMITS.rate.records[0] === 60 && LIMITS.rate.storyRead[0] === 120
    && LIMITS.rate.health[1] === 60_000 && LIMITS.rate.records[1] === 60_000 && LIMITS.rate.storyRead[1] === 60_000)

  const realNow = Date.now
  let fakeNow = Date.parse('2026-12-08T00:00:00Z')
  Date.now = () => fakeNow
  try {
    const { db: fake, counts } = fakeProjectDb()
    invalidateProjectCache()
    const capacity = projectCacheInfo().profile.capacity
    for (let i = 0; i <= capacity; i++) readProjectProfile(fake, `T${i}.AX`)
    check('profile 容量有界且最旧项被淘汰', projectCacheInfo().profile.size === capacity)
    let before = counts.profile
    readProjectProfile(fake, 'T0.AX')
    check('负控：溢出后的最旧 profile 重新读库', counts.profile === before + 1)
    before = counts.profile
    readProjectProfile(fake, `T${capacity}.AX`)
    check('最新 profile 命中不重读库', counts.profile === before)

    invalidateProjectCache()
    readProjectProfile(fake, 'A.AX')
    readProjectProfile(fake, 'B.AX')
    for (let i = 0; i < capacity - 2; i++) readProjectProfile(fake, `X${i}.AX`)
    before = counts.profile
    readProjectProfile(fake, 'A.AX')
    readProjectProfile(fake, 'NEW.AX')
    readProjectProfile(fake, 'A.AX')
    check('读命中刷新 LRU，A 未被淘汰', counts.profile === before + 1)
    readProjectProfile(fake, 'B.AX')
    check('负控：未刷新的 B 被淘汰并重读', counts.profile === before + 2)

    invalidateProjectCache()
    readProjectProfile(fake, 'OLD-A.AX')
    readProjectProfile(fake, 'OLD-B.AX')
    fakeNow += projectCacheInfo().profile.ttlMs + 1
    readProjectProfile(fake, 'FRESH.AX')
    check('TTL 到期写入触发全表清扫', projectCacheInfo().profile.size === 1, JSON.stringify(projectCacheInfo()))

    invalidateProjectCache()
    for (let i = 0; i <= capacity; i++) readPeerTable(fake, `P${i}.AX`)
    const peerShape = readPeerTable(fake, `P${capacity}.AX`)
    check('peer 同样有界且调用方形状不变', projectCacheInfo().peer.size === capacity
      && peerShape.subject.company_ref === `P${capacity}.AX` && Array.isArray(peerShape.rows))
  } finally {
    Date.now = realNow
    invalidateProjectCache()
  }

  section('outbound host 容量/TTL 与熔断保持')
  guardResetAll()
  const T0 = Date.parse('2026-12-08T01:00:00Z')
  const cap = LIMITS.outboundBreaker.registryMax
  const cooldown = LIMITS.outboundBreaker.cooldownMs
  for (let i = 0; i < LIMITS.outboundBreaker.fails; i++) guardAfter('keep-open.test', 'timeout', { now: T0 + i })
  for (let i = 0; i < cap + 12; i++) guardAfter(`closed-${i}.test`, 'ok', { now: T0 + 10 })
  check('host 注册表不超容量', Object.keys(guardSnapshot({ now: T0 + 11 })).length <= cap)
  check('容量清理不重置开路状态', openError('keep-open.test', T0 + 11) instanceof CircuitOpenError)
  check('冷却期满放行一个半开探测', openError('keep-open.test', T0 + cooldown + 2) === null)
  for (let i = 0; i < cap + 12; i++) guardAfter(`probe-flood-${i}.test`, 'ok', { now: T0 + cooldown + 3 })
  const probeSnapshot = guardSnapshot({ now: T0 + cooldown + 4 })['keep-open.test']
  check('容量压力下半开闸不丢失且第二探测仍 fail-fast', probeSnapshot?.probing === true
    && openError('keep-open.test', T0 + cooldown + 4) instanceof CircuitOpenError)
  guardAfter('keep-open.test', 'ok', { now: T0 + cooldown + 5 })
  guardAfter('expired.test', 'ok', { now: T0 + cooldown + 5 })
  guardAfter('sweep-trigger.test', 'ok', { now: T0 + cooldown + LIMITS.outboundBreaker.registryTtlMs + 6 })
  check('闭路 host 按 TTL 清扫', !guardSnapshot({ now: T0 + cooldown + LIMITS.outboundBreaker.registryTtlMs + 6 })['expired.test'])
  guardResetAll()

  section('alert 稳定 throttleKey、容量与 TTL')
  const alert = runAlertProbe()
  check('稳定 throttleKey 下动态消息不重复告警', alert.afterStable === 1)
  check('负控：不同 throttleKey 正常发送', alert.afterOther === 2)
  check('alertLastSent 容量有界', alert.full.size === 16 && alert.full.capacity === 16)
  check('活跃节流键不被容量淘汰或绕过节流', alert.activeProtected)
  check('越过窗口的旧键可安全淘汰且表仍有界', alert.boundedAfterEviction)
  check('TTL 清扫回收历史告警键', alert.ttlSize === 1, JSON.stringify(alert))

  section('启动隔离 HTTP（随机 loopback / 临时库 / mock mail）')
  child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    cwd: ROOT,
    env: {
      ...process.env,
      BLUE_LINE_DB_FILE: DB_FILE,
      BLUE_LINE_PORT: String(port),
      SERVER_CRON_ENABLED: '0',
      WATCHDOG_ENABLED: '0',
      BLUE_LINE_PRODUCT_MODE: 'full',
      DEEPSEEK_API_KEY: '', ARK_API_KEY: '', EODHD: '', DATAPRO_KEY: '',
      BLUE_LINE_SITE_URL: 'http://localhost:8787', RESEND_API_KEY: 'test', BLUE_LINE_MAIL_FROM: 'test@example.com',
      BLUE_LINE_RECORDS_CACHE_TTL_MS: '1000',
      RATE_HEALTH: '2', RATE_RECORDS: '3', RATE_STORY_READ: '2', RATE_DIGEST: '20',
      BLUE_LINE_COOLDOWN_MAX: '128',
      BLUE_LINE_DIGEST_COOLDOWN_MS: '60000',
      BLUE_LINE_EODHD_USAGE_FILE: join(TMP, 'eodhd-usage.json'),
      BLUE_LINE_DATAPRO_USAGE_FILE: join(TMP, 'datapro-usage.json'),
      BLUE_LINE_MARKET_FAILURES_FILE: join(TMP, 'market-failures.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-50_000) })
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-50_000) })
  child.on('message', (message) => {
    if (message?.type === 'mail') mails.push(message.mail)
    else if (message?.type === 'blocked-fetch') blocked.push(message.url)
    else if (message?.type === 'control-ack') {
      const resolve = pendingControls.get(message.id)
      if (resolve) { pendingControls.delete(message.id); resolve(message) }
    }
  })
  await waitFor('HTTP ready', async () => {
    try { return (await fetch(base + '/api/live')).status === 200 } catch { return false }
  })
  check('隔离 HTTP 使用随机端口且邮件只走 mock', port !== 8787 && port !== 3000)

  const healthStatuses = []
  for (let i = 0; i < 3; i++) healthStatuses.push((await request('/api/health', { ip: '198.51.100.1' })).status)
  check('/api/health 每 IP 限流命中', healthStatuses.join(',') === '200,200,429', healthStatuses.join(','))
  check('负控：其他 IP 的 health 不受该桶影响', (await request('/api/health', { ip: '198.51.100.2' })).status === 200)

  await control('reset')
  const concurrent = await Promise.all([
    request('/api/records', { ip: '198.51.100.10' }),
    request('/api/records', { ip: '198.51.100.10', headers: { 'Accept-Encoding': 'gzip' } }),
    request('/api/records', { ip: '198.51.100.10' }),
  ])
  let stats = await control('stats')
  check('records 并发只构建一次 storyRecordsAll/JSON/gzip', concurrent.every((r) => r.status === 200)
    && stats.recordsCalls === 1 && stats.jsonCalls === 1 && stats.gzipCalls === 1, JSON.stringify(stats))
  check('records identity/gzip 响应结构一致', concurrent.every((r) => r.json?.storyCount === 0
    && Object.keys(r.json).sort().join(',') === 'records,storyCount,totals'))

  const cached = await request('/api/records', { ip: '198.51.100.11' })
  const etag = cached.headers.get('etag')
  stats = await control('stats')
  check('TTL 内新 IP 也共享公开响应且不重建', cached.status === 200 && stats.recordsCalls === 1 && stats.gzipCalls === 1)
  const head = await request('/api/records', { ip: '198.51.100.12', method: 'HEAD' })
  check('records HEAD 无体且 ETag 与 GET 相同', head.status === 200 && head.text === '' && Boolean(etag) && head.headers.get('etag') === etag)
  const notModified = await request('/api/records', { ip: '198.51.100.13', headers: { 'If-None-Match': etag } })
  stats = await control('stats')
  check('records ETag 304 不触发重建', notModified.status === 304 && stats.recordsCalls === 1)

  db.prepare(`INSERT INTO meta (key,value) VALUES ('records-test','1')`).run()
  const afterWrite = await request('/api/records', { ip: '198.51.100.14' })
  stats = await control('stats')
  check('其他连接写后即使 TTL 未到也按内容代际重建', afterWrite.status === 200 && afterWrite.json?.storyCount === 1 && stats.recordsCalls === 2)

  db.prepare(`UPDATE meta SET value='2' WHERE key='records-test'`).run()
  await control('fail', { count: 1 })
  const failed = await Promise.all([
    request('/api/records', { ip: '198.51.100.15' }),
    request('/api/records', { ip: '198.51.100.15' }),
  ])
  const failedStats = await control('stats')
  check('records 构建失败保留既有 503 且 single-flight', failed.every((r) => r.status === 503 && r.json?.code === 'RECORDS_UNAVAILABLE')
    && failedStats.recordsCalls === 3, JSON.stringify(failedStats))
  const retried = await request('/api/records', { ip: '198.51.100.16' })
  stats = await control('stats')
  check('错误不缓存，下一请求立即重建成功', retried.status === 200 && retried.json?.storyCount === 2
    && stats.recordsCalls === 4 && stats.jsonCalls === 3 && stats.gzipCalls === 3, JSON.stringify(stats))

  await sleep(1100)
  const beforeTtl = await control('stats')
  const ttlExpired = await request('/api/records', { ip: '198.51.100.17' })
  const afterTtl = await control('stats')
  check('短 TTL 到期会重建', ttlExpired.status === 200 && afterTtl.recordsCalls === beforeTtl.recordsCalls + 1)

  const recordRate = []
  for (let i = 0; i < 4; i++) recordRate.push((await request('/api/records', { ip: '198.51.100.18' })).status)
  check('/api/records 每 IP 限流命中', recordRate.join(',') === '200,200,200,429', recordRate.join(','))
  check('负控：其他 IP 仍读共享缓存', (await request('/api/records', { ip: '198.51.100.19' })).status === 200)

  const eventRate = []
  for (let i = 0; i < 3; i++) eventRate.push((await request('/api/story/no-such/events', { ip: '198.51.100.20' })).status)
  check('/api/story/:id/events 每 IP 限流命中', eventRate.join(',') === '404,404,429', eventRate.join(','))
  check('负控：events 其他 IP 未被误限', (await request('/api/story/no-such/events', { ip: '198.51.100.21' })).status === 404)
  const statsRate = []
  for (let i = 0; i < 3; i++) statsRate.push((await request('/api/story/no-such/stats', { ip: '198.51.100.22' })).status)
  check('/api/story/:id/stats 每 IP 限流命中', statsRate.join(',') === '404,404,429', statsRate.join(','))
  check('负控：stats 其他 IP 未被误限', (await request('/api/story/no-such/stats', { ip: '198.51.100.23' })).status === 404)

  section('digest/send 每账号冷却与账号行为')
  const digestA = await Promise.all([digestPost('a'.repeat(64)), digestPost('a'.repeat(64))])
  await waitFor('第一封 digest mock 邮件', () => mails.length >= 1)
  check('同账号并发冷却只发一封，另一请求 429', digestA.map((r) => r.status).sort((a, b) => a - b).join(',') === '200,429' && mails.length === 1)
  const digestAAgain = await digestPost('a'.repeat(64))
  check('同账号冷却窗内不重复发信', digestAAgain.status === 429 && mails.length === 1)
  const digestB = await digestPost('b'.repeat(64))
  await waitFor('第二账号 digest mock 邮件', () => mails.length >= 2)
  check('不同账号冷却隔离且只发给自己的邮箱', digestB.status === 200 && mails.length === 2
    && mails[0].to?.[0] === 'digest-a@example.com' && mails[1].to?.[0] === 'digest-b@example.com')
  const missing = await digestPost('d'.repeat(64))
  const noEmail = await digestPost('c'.repeat(64))
  check('不存在账号与无邮箱账号统一公开失败且不泄露/不发信', missing.status === 400 && noEmail.status === 400
    && JSON.stringify(missing.json) === JSON.stringify(noEmail.json) && mails.length === 2)

  const fillerResults = []
  for (let i = 0; i < 126; i++) {
    const ip = `203.0.${Math.floor(i / 250)}.${(i % 250) + 1}`
    fillerResults.push(await digestPost(fillerHashes[i], ip))
  }
  await waitFor('128 个活跃冷却键对应的 mock 邮件', () => mails.length >= 128)
  check('A/B 加 126 个新账号恰好填满 128 键且均只发一封', fillerResults.every((r) => r.status === 200) && mails.length === 128)
  const overflow = await digestPost(fillerHashes[126], '203.0.1.1')
  await sleep(50)
  check('容量满时第 127 个新账号 fail-closed 且不发信', overflow.status === 429 && mails.length === 128)
  const activeAfterOverflow = await digestPost('a'.repeat(64))
  await sleep(50)
  check('负控：容量挤压没有逐出 A 的活跃冷却或诱发重复邮件', activeAfterOverflow.status === 429 && mails.length === 128)
  check('mock mail 零真实发信，最终邮件固定为 128 且非白名单 fetch 均被拦截', mails.length === 128
    && !blocked.some((url) => url.includes('api.resend.com')))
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
console.log(`\ngovernance checks=${checks} failures=${failures}`)
process.exitCode = failures ? 1 : 0
