#!/usr/bin/env node
// 只使用临时目录、临时库和临时 sqlite3 wrapper；验证 CLI 永久挂起可被杀死且队列可恢复。
//
// ── 子进程 / 临时目录回收契约──────────────────────────────────────
// 任何退出路径（成功 / 断言失败 / 内部超时 / 抛异常 / 被 SIGINT|SIGTERM|SIGHUP 打断）都不得
// 遗留 wrapper 进程或 `.tmp-server-longrun-sqlite-timeout-*` 临时目录：
//   ① childRegistry 只登记本测试经 execFile 亲手创建的 wrapper 的 Node 句柄（可信身份来自
//      句柄本身，不靠外部进程名猜测）；回收只按这些句柄精确发信号；
//   ② 不做进程组 kill：execFile 未 detached，wrapper 与测试同进程组（pgid = 测试进程组），
//      kill(-pid) 打不到「wrapper 组」还可能误伤测试/无关进程，故一律按 pid 精确 kill；
//   ③ SIGTERM 优先：wrapper 收到 TERM 会把信号转发给真实 sqlite 子进程、等其 close 才退出，
//      因此 wrapper 的 grandchild 也不会遗留；1.5s 未退出才 SIGKILL 兜底；
//   ④ 回收开始后 analytics 队列仍可能迟到 spawn：registerChild 在回收期立刻 TERM 新句柄，
//      回收循环多轮收敛；
//   ⑤ 原先 CI 泄漏 7 个 wrapper 的直接原因：测试进程被 SIGTERM 杀死时 finally 不执行，
//      而「永久挂起」的 wrapper（无子进程、setInterval 常驻）只能靠 execFile 超时 SIGKILL
//      才会死 ⇒ 父进程一被信号带走，它就永久孤儿。现在信号走同一份幂等 cleanup。
//   ⑥ 测试进程被 SIGKILL 时任何 handler 都无法执行（不可防护残余）；CI 的 spawnSync 超时
//      发的是 SIGTERM，可被 ⑤ 覆盖。
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-sqlite-timeout-'))
const dbPath = join(workdir, 'analytics.sqlite')
const wrapperPath = join(workdir, 'sqlite-wrapper.cjs')
const versionCountPath = join(workdir, 'version-count.txt')
const hangFlagPath = join(workdir, 'hang-insert.flag')
const hangSeenPath = join(workdir, 'hang-observed.flag')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const originalExecFile = childProcess.execFile
const childRegistry = []
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }
// 宿主高负载时 wrapper（独立 Node 进程）启动可能 >2s：2s 会在「还没进入挂起分支」时就被 SIGKILL，
// 造成「未观察到 hang 哨兵」的假红（实测 load≈15 下偶发，1/4）。5s 仍远短于生产 20s CLI
// 超时上限，「短超时杀永久挂起」的语义不变。
const HANG_TIMEOUT_MS = 5000
// 回收预算：先 SIGTERM 等 1.5s（wrapper 会转发给真实 sqlite 并等 close），再 SIGKILL 兜底等 2s。
const REAP_TERM_GRACE_MS = 1500
const REAP_KILL_GRACE_MS = 2000
const REAP_SETTLE_GRACE_MS = 2000

let cleanupStarted = false
let cleanupPromise = null
let workdirRemoved = false
let receivedSignal = false
let reapTermSignals = 0
let reapKillSignals = 0

function registerChild(child) {
  // 只登记本测试 wrapper 的真实 ChildProcess；可信身份来自 Node 句柄自身而非外部进程查询。
  assert.equal(child.spawnfile, wrapperPath, '异步子进程必须是本测试唯一 wrapper')
  assert.ok(child.spawnargs.includes('--version') || child.spawnargs.includes(dbPath),
    'spawnargs 必须指向 --version 或本测试临时库')
  const entry = {
    child,
    pid: child.pid,
    spawnfile: child.spawnfile,
    spawnargs: [...child.spawnargs],
    workdir,
    dbPath,
    exited: false,
    closed: false,
    exitCode: null,
    exitSignal: null,
    closeCode: null,
    closeSignal: null,
    errors: [],
  }
  entry.exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      entry.exited = true
      entry.exitCode = code
      entry.exitSignal = signal
      resolve()
    })
  })
  entry.closePromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      entry.closed = true
      entry.closeCode = code
      entry.closeSignal = signal
      resolve()
    })
  })
  child.on('error', (err) => { entry.errors.push(err) })
  childRegistry.push(entry)
  // 回收开始后 analytics 队列仍可能迟到 spawn（例如主断言先失败、队列里还有排队写）：
  // 立刻按句柄发 TERM，由回收循环的下一轮等待它 exit/close。
  if (cleanupStarted) signalEntry(entry, 'SIGTERM')
  return entry
}

function trackedExecFile(...args) {
  const child = Reflect.apply(originalExecFile, childProcess, args)
  registerChild(child)
  return child
}

function isLive(entry) {
  return !entry.exited && entry.child.exitCode === null && entry.child.signalCode === null
}

function signalEntry(entry, signal) {
  if (!isLive(entry)) return false
  try {
    return entry.child.kill(signal)
  } catch {
    return false
  }
}

async function waitForExitAndClose(entries, timeoutMs) {
  if (!entries.length) return true
  let timer
  const completed = await Promise.race([
    Promise.all(entries.flatMap((entry) => [entry.exitPromise, entry.closePromise])).then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) }),
  ])
  clearTimeout(timer)
  return completed
}

async function reapRegisteredChildren() {
  cleanupStarted = true
  // 多轮收敛：每轮先 TERM、等 grace，再对仍存活者 KILL、等 grace；期间若又有迟到 spawn
  // （registerChild 会立刻 TERM 它），下一轮继续等，避免「快照后新进程漏网」。
  for (let round = 0; round < 4; round++) {
    const live = childRegistry.filter(isLive)
    if (!live.length) break
    for (const entry of live) if (signalEntry(entry, 'SIGTERM')) reapTermSignals++
    await waitForExitAndClose(live, REAP_TERM_GRACE_MS)
    const stubborn = live.filter(isLive)
    for (const entry of stubborn) if (signalEntry(entry, 'SIGKILL')) reapKillSignals++
    if (stubborn.length) await waitForExitAndClose(stubborn, REAP_KILL_GRACE_MS)
  }
  // 最终静默等待：所有登记句柄必须 exit 且 close（含清理期间迟到登记者）。
  const settleDeadline = Date.now() + REAP_SETTLE_GRACE_MS
  for (;;) {
    const unsettled = childRegistry.filter((entry) => !entry.exited || !entry.closed)
    if (!unsettled.length) break
    const left = settleDeadline - Date.now()
    if (left <= 0) break
    for (const entry of unsettled) if (isLive(entry)) signalEntry(entry, 'SIGKILL')
    await waitForExitAndClose(unsettled, left)
  }
  return childRegistry.filter((entry) => isLive(entry) || !entry.exited || !entry.closed)
}

// 兜底核验：任何命令行里还带着「本次唯一 workdir」的进程只可能由本测试派生（wrapper，或
// wrapper 启动的真实 sqlite grandchild）。按 pid 精确处置；绝不用模糊进程名匹配。
// 返回 null 表示本机没有 pgrep（降级为仅句柄级核验），[] 表示无残留。
function findWorkdirProcesses() {
  try {
    const out = execFileSync('pgrep', ['-f', workdir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return out
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
  } catch (err) {
    if (err?.status === 1) return [] // pgrep 无匹配
    if (err?.code === 'ENOENT') return null // 平台无 pgrep：如实降级
    throw err
  }
}

async function reapWorkdirProcesses() {
  for (let round = 0; round < 3; round++) {
    const pids = findWorkdirProcesses()
    if (pids === null) return null
    if (!pids.length) return []
    for (const pid of pids) {
      try { process.kill(pid, round === 0 ? 'SIGTERM' : 'SIGKILL') } catch { /* 已退出 */ }
    }
    await sleep(round === 0 ? 500 : 300)
  }
  const remaining = findWorkdirProcesses()
  return remaining === null ? null : remaining
}

// 'exit' 与「第二次信号」的同步兜底：退出阶段不能 await，只能补发 SIGTERM（挂起 wrapper 无子进程
// 会直接退出；有子进程的 wrapper 会转发 TERM 并等 close，故 grandchild 不留），然后尽力删目录。
function emergencyReap() {
  for (const entry of childRegistry) if (isLive(entry)) signalEntry(entry, 'SIGTERM')
  if (workdirRemoved) return
  try {
    rmSync(workdir, { recursive: true, force: true })
    workdirRemoved = true
  } catch { /* 目录可能已不存在 */ }
}

// 幂等清理：成功/失败/异常 finally 与信号 handler 共用同一份 Promise，避免重复回收与竞态。
function cleanup() {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      const unresolvedWrappers = await reapRegisteredChildren()
      const strayPids = unresolvedWrappers.length ? [] : await reapWorkdirProcesses()
      const problems = []
      const leaked = [
        ...unresolvedWrappers.map((entry) => `wrapper pid=${entry.pid} args=${entry.spawnargs.join(' ')}`),
        ...(strayPids ?? []).map((pid) => `workdir 残留进程 pid=${pid}`),
      ]
      if (strayPids === null) problems.push('本机无 pgrep：无法做「命令行引用本次唯一 workdir」的兜底进程核验')
      if (leaked.length) {
        problems.push(`仍有子进程/残留进程未回收（退出兜底会再补 TERM 并尽力删目录）：${workdir}`)
        for (const line of leaked) console.error(`[reap] leaked ${line}`)
      } else {
        try {
          rmSync(workdir, { recursive: true, force: true })
          workdirRemoved = true
        } catch (err) {
          problems.push(`临时目录删除失败：${err?.message ?? err}`)
        }
        if (existsSync(workdir)) problems.push(`临时目录删除后仍存在：${workdir}`)
      }
      if (!problems.length) {
        console.log(`ok - ${childRegistry.length} 个 wrapper 句柄全部 exit/close（清理 SIGTERM ${reapTermSignals}，SIGKILL 兜底 ${reapKillSignals}）；临时目录已清理`)
      } else {
        console.error(`[reap] 清理未闭环：${problems.join('；')}`)
      }
      return { problems, leaked }
    })()
  }
  return cleanupPromise
}

for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
  process.on(signal, () => {
    if (receivedSignal) {
      // 第二次信号：放弃等待，同步兜底后立即退出。
      emergencyReap()
      process.exit(code)
    }
    receivedSignal = true
    console.error(`[reap] 收到 ${signal}：先回收 wrapper 子进程与临时目录再退出`)
    void (async () => {
      try {
        const report = await cleanup()
        void report
      } catch (err) {
        console.error(`[reap] 信号清理异常：${err?.stack ?? err}`)
      } finally {
        emergencyReap()
        process.exit(code)
      }
    })()
  })
}
process.on('exit', () => { emergencyReap() })

let primaryError = null
let cleanupReport = null
try {
  const realSqlite = execFileSync('which', ['sqlite3'], { encoding: 'utf8' }).trim()
  assert.ok(realSqlite, '测试需要系统 sqlite3')

  // 直接以当前 Node 为解释器，避免 /usr/bin/env 中间进程使命令超时只杀死 env、遗留真正 wrapper。
  writeFileSync(wrapperPath, `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const args = process.argv.slice(2)
if (args.includes('--version')) {
  const file = ${JSON.stringify(versionCountPath)}
  const count = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0
  fs.writeFileSync(file, String(count + 1))
  if (count === 0) {
    process.stderr.write('injected first --version failure\\n')
    process.exit(41)
  }
  process.stdout.write('3.0.0 wrapper-test\\n')
  process.exit(0)
}
let input = ''
let child = null
let terminating = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.on('SIGTERM', () => {
  // 真实 sqlite 是 wrapper 的直接子进程：用其句柄转发信号，并等待 close 后才退出。
  if (terminating) return
  terminating = true
  if (!child || child.exitCode !== null || child.signalCode !== null) process.exit(0)
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }, 250)
  force.unref()
  child.once('close', () => {
    clearTimeout(force)
    process.exit(0)
  })
  child.kill('SIGTERM')
})
process.stdin.on('end', () => {
  const shouldHang = fs.existsSync(${JSON.stringify(hangFlagPath)}) && input.includes('INSERT INTO analytics_sessions')
  if (shouldHang) {
    // 哨兵证明超时来自真正的永久挂起分支，而非 wrapper 启动慢或 SQLite 锁等待。
    fs.writeFileSync(${JSON.stringify(hangSeenPath)}, String(process.pid))
    setInterval(() => {}, 1000)
    return
  }
  child = spawn(${JSON.stringify(realSqlite)}, args, { stdio: ['pipe', 'inherit', 'inherit'] })
  child.on('error', (err) => { console.error(err); process.exit(1) })
  child.on('exit', (code, signal) => {
    if (terminating) return
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 1)
  })
  child.stdin.end(input)
})
`)
  chmodSync(wrapperPath, 0o700)
  process.env.SQLITE_BIN = wrapperPath
  process.env.BLUE_LINE_DB_FILE = dbPath
  process.env.BLUE_LINE_ANALYTICS_RETENTION_INTERVAL_MS = '86400000'

  // 只替换测试进程内的异步 execFile；state-store 随后加载时取得可登记句柄的版本。
  childProcess.execFile = trackedExecFile
  syncBuiltinESMExports()
  const { ensureSqliteAsync, sqliteState } = await import('../server/shared/state-store.mjs')
  const { recordAnalyticsEvent, analyticsWriteQueueStats } = await import('../server/modules/present/analytics.mjs')
  async function waitQueueIdle() {
    for (let i = 0; i < 200; i++) {
      if (analyticsWriteQueueStats().pending === 0) return
      await sleep(10)
    }
    assert.fail(`analytics queue did not drain: ${JSON.stringify(analyticsWriteQueueStats())}`)
  }
  const req = { headers: { host: '127.0.0.1' } }
  const event = { sessionId: 'timeout-session-1', type: 'pageview', path: '/timeout-test', device: 'desktop' }
  function pageviews() {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const value = db.prepare(`SELECT pageviews FROM analytics_daily_paths WHERE path='/timeout-test'`).get()?.pageviews ?? 0
    db.close()
    return value
  }

  assert.equal(await ensureSqliteAsync(), false, '第一次 --version 注入失败')
  assert.equal(sqliteState.checked, false, '失败状态不得阻止初始化重试')
  assert.equal(await ensureSqliteAsync(), true, '第二次初始化应成功')
  assert.equal(Number(readFileSync(versionCountPath, 'utf8')), 2)
  console.log('ok - 首次 CLI 初始化失败后，无需重启即可重试成功')

  // 最终断言 pageviews=2 需要一条确定的基线：首次成功 1 + 挂起请求 0 + 恢复请求 1。
  // 不依赖执行顺序、旧日历史行或 CI 时序偶然凑出 2。
  const baseline = await recordAnalyticsEvent(req, event)
  assert.deepEqual(baseline, { ok: true, type: 'pageview' })
  await waitQueueIdle()
  assert.equal(pageviews(), 1, '故障注入前必须恰好一次成功浏览')
  console.log('ok - 故障注入前建立确定的一次成功 pageview 基线')

  writeFileSync(hangFlagPath, '1')
  await assert.rejects(
    // HANG_TIMEOUT_MS 必须长到足以覆盖高负载下 wrapper 的启动（否则会误杀在故障注入之前，
    // 表现为 hang 哨兵缺失）；5s 仍远短于生产 20s 上限。
    recordAnalyticsEvent(req, event, { timeoutMs: HANG_TIMEOUT_MS }),
    (err) => err?.killed === true && err?.signal === 'SIGKILL',
    '永久挂起的真实 analytics INSERT 必须按短测试超时 SIGKILL',
  )
  await waitQueueIdle()
  assert.equal(existsSync(hangFlagPath), true)
  assert.equal(existsSync(hangSeenPath), true, '必须确认实际进入永久挂起分支，不能把启动慢当成故障注入')
  assert.equal(pageviews(), 1, '被 SIGKILL 的挂起请求不得新增浏览计数')
  console.log('ok - 永久挂起的 analytics CLI 被 SIGKILL，Promise reject 且队列 pending 归零')

  rmSync(hangFlagPath)
  const recovered = await recordAnalyticsEvent(req, event)
  assert.deepEqual(recovered, { ok: true, type: 'pageview' })
  await waitQueueIdle()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const sessions = db.prepare(`SELECT COUNT(*) AS n FROM analytics_sessions WHERE session_id='timeout-session-1'`).get().n
  const paths = db.prepare(`SELECT pageviews FROM analytics_daily_paths WHERE path='/timeout-test'`).get()?.pageviews
  db.close()
  assert.equal(sessions, 1, '恢复后下一写必须真实落库且不能重复 session')
  // 基线成功 1 + 挂起请求 0 + 恢复成功 1 = 2；不把 2 改成 1 掩盖问题。
  assert.equal(paths, 2)
  assert.deepEqual(analyticsWriteQueueStats(), { pending: 0, waiting: 0, limit: 64, draining: false })
  console.log('ok - 关闭故障后下一写成功，临时库 session 不重复，worker 继续排空')
  console.log('PASS - sqlite CLI 超时杀死 / 初始化重试 / analytics 队列恢复')
} catch (err) {
  // 主断言失败/异常优先：清理问题只告警，不替换原始错误（退出码语义不变：失败仍非 0）。
  primaryError = err
} finally {
  try {
    cleanupReport = await cleanup()
  } catch (err) {
    if (!primaryError) primaryError = err
    else console.error(`[reap] 清理自身异常（不掩盖主断言失败）：${err?.stack ?? err}`)
  } finally {
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
  }
}

if (primaryError) {
  if (cleanupReport?.problems.length) console.error(`[reap] 失败路径清理问题：${cleanupReport.problems.join('；')}`)
  throw primaryError
}
if (cleanupReport.problems.length) assert.fail(`子进程/临时目录回收未闭环：${cleanupReport.problems.join('；')}`)
