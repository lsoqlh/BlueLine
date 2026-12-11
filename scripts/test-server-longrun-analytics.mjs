#!/usr/bin/env node
// 受控慢 sqlite CLI：验证请求写路径异步、有界背压、保留期清理不堵事件循环。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-analytics-'))
const dbPath = join(workdir, 'analytics.sqlite')
const realSqlite = execFileSync('which', ['sqlite3'], { encoding: 'utf8' }).trim()
const wrapper = join(workdir, 'slow-sqlite.mjs')
writeFileSync(wrapper, `#!/usr/bin/env node
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('slow-sqlite-wrapper'); process.exit(0) }
const delay = Number(process.env.BLUE_LINE_TEST_SQLITE_DELAY_MS ?? 150)
setTimeout(() => {
  const child = spawn(process.env.BLUE_LINE_TEST_SQLITE_BIN, args, { stdio: ['inherit', 'inherit', 'inherit'] })
  child.on('error', (err) => { console.error(err); process.exitCode = 1 })
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0) })
}, delay)
`)
chmodSync(wrapper, 0o755)
process.env.SQLITE_BIN = wrapper
process.env.BLUE_LINE_TEST_SQLITE_BIN = realSqlite
process.env.BLUE_LINE_TEST_SQLITE_DELAY_MS = '150'
process.env.BLUE_LINE_DB_FILE = dbPath
process.env.BLUE_LINE_ANALYTICS_WRITE_QUEUE_MAX = '2'
process.env.BLUE_LINE_ANALYTICS_RETENTION_INTERVAL_MS = '3600000'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const req = { headers: { host: 'example.com', 'user-agent': 'longrun-test' }, socket: { remoteAddress: '127.0.0.1' } }
const body = (sessionId, type = 'pageview') => ({ sessionId, type, path: '/today', device: 'desktop' })
let heartbeat

try {
  const { recordAnalyticsEvent, recordFeedback, analyticsWriteQueueStats } = await import('../server/modules/present/analytics.mjs')
  const drain = async () => {
    for (let i = 0; i < 100 && analyticsWriteQueueStats().pending > 0; i++) await sleep(25)
    assert.equal(analyticsWriteQueueStats().pending, 0, '写 worker 未排空')
  }

  // 冷启动也全部走异步初始化；先暖机并等独立 retention 任务完成。
  assert.equal((await recordAnalyticsEvent(req, body('warm-session', 'heartbeat'))).ok, true)
  await drain()

  let ticks = 0
  heartbeat = setInterval(() => { ticks++ }, 15)
  const analyticsResult = await recordAnalyticsEvent(req, body('slow-event'))
  clearInterval(heartbeat)
  heartbeat = null
  assert.equal(analyticsResult.ok, true)
  assert.ok(ticks >= 3, `慢 analytics 写期间事件循环仅推进 ${ticks} 次`)
  console.log(`ok - 慢 analytics 写期间事件循环推进 ${ticks} 次`)
  await drain()

  ticks = 0
  heartbeat = setInterval(() => { ticks++ }, 15)
  const feedbackResult = await recordFeedback(req, { message: '长期运行测试反馈', page: '/today' }, { notify: async () => {} })
  clearInterval(heartbeat)
  heartbeat = null
  assert.equal(feedbackResult.ok, true)
  assert.ok(ticks >= 3, `慢 feedback 写期间事件循环仅推进 ${ticks} 次`)
  console.log(`ok - 慢 feedback 写期间事件循环推进 ${ticks} 次`)

  // limit=2：一执行、一等待，第三个必须立即得到显式背压而非继续堆积。
  const p1 = recordAnalyticsEvent(req, body('queue-one', 'heartbeat'))
  const p2 = recordAnalyticsEvent(req, body('queue-two', 'heartbeat'))
  const p3 = recordAnalyticsEvent(req, body('queue-three', 'heartbeat'))
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(r3.code, 'WRITE_QUEUE_FULL')
  assert.equal(r3.status, 503)
  assert.ok(analyticsWriteQueueStats().limit === 2)
  console.log('ok - 第 3 个并发写显式返回 WRITE_QUEUE_FULL，pending 未越界')
  await drain()

  const sessions = Number(execFileSync(realSqlite, [dbPath, 'SELECT COUNT(*) FROM analytics_sessions;'], { encoding: 'utf8' }).trim())
  const feedback = Number(execFileSync(realSqlite, [dbPath, 'SELECT COUNT(*) FROM feedback;'], { encoding: 'utf8' }).trim())
  assert.equal(sessions, 4, 'warm + slow + 两个获准队列写应全部落库')
  assert.equal(feedback, 1)
  console.log('PASS - 异步写、事件循环进展、有界背压与实际落库均通过')
} finally {
  if (heartbeat) clearInterval(heartbeat)
  rmSync(workdir, { recursive: true, force: true })
}
