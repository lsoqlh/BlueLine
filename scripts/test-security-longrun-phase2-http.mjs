#!/usr/bin/env node
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureAccountsTable } from '../server/modules/present/accounts-api.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = mkdtempSync(join(ROOT, '.tmp-security-http-'))
const DB_FILE = join(TMP, 'security.sqlite')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
let checks = 0
function check(name, condition, detail = '') {
  checks++
  if (condition) console.log(`  OK   ${name}`)
  else { failures++; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
function section(name) { console.log(`\n── ${name}`) }

// 从生产迁移真源重放 DDL；不复制第二份 schema，也绝不打开正式库。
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

const now = new Date().toISOString()
const credential = `bl1_${'a'.repeat(32)}`
const oldHash = createHash('sha256').update(credential).digest('hex')
const email = 'phase2@example.com'
db.prepare(`INSERT INTO accounts (account_hash,email,prefs,follows,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
  .run(oldHash, email, '{"dueReminders":true,"weeklyDigest":false}', '["topic-phase2"]', now, now)
const expiredHash = 'e'.repeat(64)
const usedHash = 'u'.repeat(64)
const insertToken = db.prepare(`INSERT INTO account_magic_tokens (token_hash,account_hash,expires_at,used_at,created_at) VALUES (?,?,?,?,?)`)
insertToken.run(expiredHash, oldHash, Date.now() - 1000, null, now)
insertToken.run(usedHash, oldHash, Date.now() + 60_000, now, now)
const insertEntity = db.prepare(`INSERT INTO entities
  (ref,type,ticker,name,name_zh,tracked,featured,started_at,metadata,updated_at)
  VALUES (?, 'company', ?, ?, ?, 1, 0, ?, ?, ?)`)
for (const ticker of ['ZZTEST1.AX', 'ZZTEST2.AX']) insertEntity.run(ticker, ticker, ticker, ticker, '2020-01-01', '{}', now)

const portServer = net.createServer()
await new Promise((resolve, reject) => portServer.once('error', reject).listen(0, '127.0.0.1', resolve))
const port = portServer.address().port
await new Promise((resolve) => portServer.close(resolve))
const base = `http://127.0.0.1:${port}`

// 除两封 mock 邮件与两个指定 EODHD ticker 外，所有 fetch 都拒绝，防止预热访问公网。
// 指定 EODHD 请求保持 pending，只在真实外部 abort 到达时拒绝并上报。
const childSource = `
  const report = (message) => { if (process.send) process.send(message, () => {}) }
  globalThis.fetch = async (input, init = {}) => {
    const raw = String(input)
    if (raw === 'https://api.resend.com/emails') {
      const mail = JSON.parse(String(init.body ?? '{}'))
      report({ type: 'mail', mail })
      return new Response(JSON.stringify({ id: 'mock' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const url = new URL(raw)
    const match = /^\\/api\\/eod\\/(ZZTEST[12])\\.AU$/.exec(url.pathname)
    if (url.hostname === 'eodhistoricaldata.com' && match) {
      const ticker = match[1] + '.AU'
      report({ type: 'upstream-start', ticker })
      return new Promise((_resolve, reject) => {
        const signal = init.signal
        const onAbort = () => {
          report({ type: 'upstream-abort', ticker })
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
        }
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    report({ type: 'blocked-fetch', url: raw })
    throw new Error('isolated test blocked fetch: ' + raw)
  }
  await import(${JSON.stringify(pathToFileURL(join(ROOT, 'server/index.mjs')).href)})
`

let child = null
let snapshotRequest = null
let stdout = ''
let stderr = ''
const mails = []
const starts = []
const aborts = []
const blocked = []
function childLog() { return `\n--- child stdout ---\n${stdout.slice(-8000)}\n--- child stderr ---\n${stderr.slice(-8000)}` }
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
async function post(path, body, ip = '198.51.100.10') {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}
function magicToken(mail) {
  return /\/account\/magic\?token=([A-Za-z0-9_-]+)/.exec(String(mail?.text ?? ''))?.[1] ?? null
}

function parseRawResponses(buffer) {
  const responses = []
  let offset = 0
  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf('\r\n\r\n', offset)
    if (headerEnd < 0) break
    const head = buffer.subarray(offset, headerEnd).toString('latin1')
    const match = /^HTTP\/1\.1 (\d{3})[^\r]*\r\n([\s\S]*)$/.exec(head)
    if (!match) throw new Error(`无法解析原始响应：${head}`)
    const headers = Object.fromEntries(match[2].split('\r\n').map((line) => {
      const colon = line.indexOf(':')
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]
    }))
    let end = headerEnd + 4
    if (headers['content-length'] !== undefined) end += Number(headers['content-length'])
    else if (/chunked/i.test(headers['transfer-encoding'] ?? '')) {
      const chunkEnd = buffer.indexOf('\r\n0\r\n\r\n', end)
      if (chunkEnd < 0) break
      end = chunkEnd + 7
    } else break
    if (buffer.length < end) break
    responses.push({ status: Number(match[1]), headers, raw: buffer.subarray(offset, end).toString('latin1') })
    offset = end
  }
  return responses
}

async function rawPipeline(requestText, { expectedResponses, serverMustClose = false }) {
  const socket = net.createConnection({ host: '127.0.0.1', port })
  const chunks = []
  let serverClosed = false
  socket.on('data', (chunk) => chunks.push(chunk))
  socket.on('end', () => { serverClosed = true })
  await once(socket, 'connect')
  socket.write(requestText)
  const started = Date.now()
  while (Date.now() - started < 5000) {
    const buffer = Buffer.concat(chunks)
    const responses = parseRawResponses(buffer)
    if (responses.length >= expectedResponses) {
      if (!serverMustClose) {
        socket.destroy()
        return { responses, serverClosed, raw: buffer.toString('latin1') }
      }
      if (serverClosed || socket.destroyed) return { responses, serverClosed, raw: buffer.toString('latin1') }
    }
    if (serverClosed || socket.destroyed) return { responses, serverClosed, raw: buffer.toString('latin1') }
    await sleep(10)
  }
  socket.destroy()
  throw new Error(`原始响应等待超时：${Buffer.concat(chunks).toString('latin1')}`)
}

try {
  child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    cwd: ROOT,
    env: {
      ...process.env,
      BLUE_LINE_DB_FILE: DB_FILE,
      BLUE_LINE_PORT: String(port),
      SERVER_CRON_ENABLED: '0',
      BLUE_LINE_PRODUCT_MODE: 'full',
      EODHD: 'test',
      BLUE_LINE_SITE_URL: 'http://localhost:8787', RESEND_API_KEY: 'test',
      BLUE_LINE_MAIL_FROM: 'test@example.com',
      BLUE_LINE_MAGIC_COOLDOWN_MS: '1000',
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
    else if (message?.type === 'upstream-start') starts.push(message.ticker)
    else if (message?.type === 'upstream-abort') aborts.push(message.ticker)
    else if (message?.type === 'blocked-fetch') blocked.push(message.url)
  })
  await waitFor('HTTP ready', async () => {
    try { return (await fetch(base + '/api/live')).status === 200 } catch { return false }
  })
  check('临时 HTTP 服务已就绪且未占用正式端口', port !== 8787 && port !== 3000)

  section('请求体拒收：完整响应后关闭连接且不解析后续流水线')
  const smallMagic = 'POST /api/account/magic/request HTTP/1.1\r\n'
    + 'Host: 127.0.0.1\r\nX-Forwarded-For: 198.51.100.60\r\nContent-Type: application/json\r\n'
    + 'Content-Length: 2\r\nConnection: keep-alive\r\n\r\n{}'
  const live = 'GET /api/live HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n'
  const normalPipeline = await rawPipeline(smallMagic + live, { expectedResponses: 2 })
  check('负控：小请求体同连接后续 /api/live 正常返回 200', normalPipeline.responses.length === 2
    && normalPipeline.responses[0].status === 400 && normalPipeline.responses[1].status === 200)
  const oversizedMagic = smallMagic.replace('Content-Length: 2', 'Content-Length: 5000').replace('198.51.100.60', '198.51.100.61')
  const rejectedPipeline = await rawPipeline(oversizedMagic + live, { expectedResponses: 1, serverMustClose: true })
  check('Content-Length 预检 413 返回 Connection: close', rejectedPipeline.responses.length === 1
    && rejectedPipeline.responses[0].status === 413 && rejectedPipeline.responses[0].headers.connection === 'close')
  check('完整拒收响应由服务端关闭且不处理第二个 HTTP 请求', rejectedPipeline.serverClosed
    && !rejectedPipeline.responses.some((r) => r.status === 200)
    && (rejectedPipeline.raw.match(/HTTP\/1\.1 /g) ?? []).length === 1)

  section('magic-link：统一响应、冷却、撤销、清理与一次性消费')
  const known1 = await post('/api/account/magic/request', { email })
  await waitFor('第一封 magic 邮件', () => mails.length >= 1)
  const unknown = await post('/api/account/magic/request', { email: 'missing@example.com' }, '198.51.100.11')
  check('存在与不存在邮箱统一 200 + configured 响应', known1.status === 200 && unknown.status === 200
    && JSON.stringify(known1.body) === JSON.stringify(unknown.body)
    && known1.body.ok === true && known1.body.configured === true)
  await sleep(50)
  check('负控：不存在邮箱不发邮件', mails.length === 1)
  const immediate = await post('/api/account/magic/request', { email })
  await sleep(50)
  check('同邮箱冷却内统一成功但不新增邮件/令牌', immediate.status === 200 && mails.length === 1
    && db.prepare('SELECT count(*) n FROM account_magic_tokens WHERE account_hash=?').get(oldHash).n === 1)
  check('过期与已用令牌已清理', !db.prepare('SELECT 1 ok FROM account_magic_tokens WHERE token_hash IN (?,?)').get(expiredHash, usedHash))
  const firstRow = db.prepare('SELECT token_hash FROM account_magic_tokens WHERE account_hash=?').get(oldHash)
  const firstToken = magicToken(mails[0])
  check('首封邮件含可提取的一次性 token', Boolean(firstRow?.token_hash && firstToken))

  await sleep(1100)
  const known2 = await post('/api/account/magic/request', { email })
  await waitFor('第二封 magic 邮件', () => mails.length >= 2)
  const secondRow = db.prepare('SELECT token_hash FROM account_magic_tokens WHERE account_hash=?').get(oldHash)
  const secondToken = magicToken(mails[1])
  check('冷却后允许新邮件且同账号仍只有一行', known2.status === 200 && mails.length === 2
    && db.prepare('SELECT count(*) n FROM account_magic_tokens WHERE account_hash=?').get(oldHash).n === 1)
  check('重新申请撤销旧 hash 并签发不同 token', Boolean(secondToken && secondToken !== firstToken
    && secondRow?.token_hash && secondRow.token_hash !== firstRow?.token_hash))

  const oldConsumed = await post('/api/account/magic/consume', { token: firstToken })
  check('负控：旧 token 已撤销，consume = 400', oldConsumed.status === 400)
  const consumed = await post('/api/account/magic/consume', { token: secondToken })
  check('新 token consume = 200 并迁移账号 hash', consumed.status === 200 && consumed.body.ok === true
    && consumed.body.accountHash && consumed.body.accountHash !== oldHash
    && !db.prepare('SELECT 1 ok FROM accounts WHERE account_hash=?').get(oldHash)
    && db.prepare('SELECT 1 ok FROM accounts WHERE account_hash=? AND email=?').get(consumed.body.accountHash, email))
  check('消费后旧账号全部令牌删除', db.prepare('SELECT count(*) n FROM account_magic_tokens WHERE account_hash IN (?,?)')
    .get(oldHash, consumed.body.accountHash).n === 0)
  const reused = await post('/api/account/magic/consume', { token: secondToken })
  check('负控：同一 token 重用 = 400', reused.status === 400)

  section('snapshots：严格列表、断连早退与上游取消')
  const startsBeforeValidation = starts.length
  const invalid = await fetch(base + '/api/stock/snapshots?tickers=ZZTEST1.AX,BAD%2FTICKER')
  check('非法 ticker 整批 400 且不触发上游', invalid.status === 400 && starts.length === startsBeforeValidation)
  const tooMany = Array.from({ length: 61 }, (_, i) => `T${i}.US`).join(',')
  const over = await fetch(base + '/api/stock/snapshots?tickers=' + tooMany)
  check('61 个去重 ticker 整批 400 且不触发上游', over.status === 400 && starts.length === startsBeforeValidation)

  const requestPath = '/api/stock/snapshots?tickers=ZZTEST1.AX,zztest1.ax,ZZTEST2.AX'
  snapshotRequest = http.get({ host: '127.0.0.1', port, path: requestPath, headers: { 'X-Forwarded-For': '198.51.100.12' } })
  snapshotRequest.on('error', () => {})
  snapshotRequest.on('response', (res) => res.resume())
  await waitFor('首个 EODHD ticker start', () => starts.includes('ZZTEST1.AU'))
  snapshotRequest.destroy()
  await waitFor('首个 EODHD abort', () => aborts.includes('ZZTEST1.AU'))
  check('客户端断连已取消当前共享上游', aborts.filter((t) => t === 'ZZTEST1.AU').length === 1)
  await sleep(350)
  check('断连后不再启动第二 ticker/后续兜底', starts.length === 1 && starts[0] === 'ZZTEST1.AU'
    && !starts.includes('ZZTEST2.AU'), JSON.stringify({ starts, aborts }))
  check('重复 ticker 归一化后没有重复上游', starts.filter((t) => t === 'ZZTEST1.AU').length === 1)
  check('隔离期间所有非白名单 fetch 均被 mock 拦截', blocked.every((url) => !url.includes('ZZTEST')))
} catch (err) {
  failures++
  console.error('  FAIL 未捕获测试异常：', err?.stack ?? err, childLog())
} finally {
  try { snapshotRequest?.destroy() } catch { /* already closed */ }
  if (child && child.exitCode == null) {
    try { child.kill('SIGTERM') } catch { /* already exited */ }
    const exited = await Promise.race([once(child, 'exit').then(() => true), sleep(5000).then(() => false)])
    if (!exited && child.exitCode == null) {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
      await once(child, 'exit').catch(() => {})
    }
  }
  try { db.close() } catch { /* already closed */ }
  rmSync(TMP, { recursive: true, force: true })
}
console.log(`\nhttp security checks=${checks} failures=${failures}`)
process.exitCode = failures ? 1 : 0
