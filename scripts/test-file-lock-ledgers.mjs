// 跨进程台账锁验证（既定，Step 3 web/worker 双进程前置）
//   1. withFileLock 原语：N 个进程并发 read-modify-write 无丢失更新
//   2. metering usage-meter：两个进程各 recordLLMUsage × 5，计数/token 合并正确
//   3. market-sync 失败清单：两个进程各 noteMarketFailure × 20，attempts 合并正确
// 4. 孤儿接管分支（D7 / R2）：原持锁者临界区超 staleMs 被接管后
//      其释放不得删掉接管者的哨兵（否则第三进程可与接管者同时持锁 = double-hold）
// 用法：
//   node scripts/test-file-lock-ledgers.mjs           # 父进程模式（编排全部）
// 内部子模式由父进程 spawn，不单独手工调用。
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 与 server/shared/file-lock.mjs 同款的同步睡眠（子进程里造"临界区超 staleMs"用）。
function sleepMs(ms) {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const script = new URL(import.meta.url).pathname
const mode = process.argv[2]

// ── 子模式：withFileLock 原语 ────────────────────────────────────────────────
if (mode === 'lock-child') {
  const file = process.argv[3]
  const iters = Number(process.argv[4] ?? 50)
  const { withFileLock } = await import('../server/shared/file-lock.mjs')
  for (let i = 0; i < iters; i++) {
    withFileLock(file, () => {
      let n = 0
      try { n = Number(JSON.parse(readFileSync(file, 'utf8')).count ?? 0) } catch { /* 首次 */ }
      writeFileSync(file, JSON.stringify({ count: n + 1 }))
    })
  }
  process.exit(0)
}

// ── 子模式：metering recordLLMUsage（真实模块，BLUE_LINE_USAGE_METER_FILE 指向临时文件）──
if (mode === 'meter-child') {
  const { recordLLMUsage } = await import('../server/shared/metering.mjs')
  const iters = Number(process.argv[3] ?? 5)
  for (let i = 0; i < iters; i++) {
    recordLLMUsage('deepseek', { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 })
  }
  process.exit(0)
}

// ── 子模式：market-sync noteMarketFailure（BLUE_LINE_MARKET_FAILURES_FILE 指向临时文件）──
if (mode === 'fail-child') {
  const { noteMarketFailure } = await import('../server/modules/collect/market-sync.mjs')
  const n = Number(process.argv[3] ?? 20)
  for (let i = 0; i < n; i++) noteMarketFailure(`SIM${i}.AX`, 'test-boom')
  process.exit(0)
}

// ── 子模式：孤儿接管 double-hold（D7 / R2）──
// argv[3]=角色 holder|taker|intruder，argv[4]=目标文件，argv[5]=共享日志，
// argv[6]=临界区时长，argv[7]=timeoutMs，argv[8]=staleMs。三者同一 staleMs，
// 与生产同口径：第三方只允许在"接管者的哨兵也 stale"之后才抢。
if (mode === 'steal-child') {
  const [role, file, logFile, holdMs, timeoutMs, staleMs] = process.argv.slice(3)
  const { withFileLock } = await import('../server/shared/file-lock.mjs')
  const log = (ev) => appendFileSync(logFile, `${role}\t${ev}\t${Date.now()}\n`)
  log(`SPAWNED ${process.pid}`)
  const ok = withFileLock(file, () => {
    log('CRIT_START')
    sleepMs(Number(holdMs))
    log(`CRIT_END sentinelPresent=${existsSync(`${file}.lock`)}`)
  }, { staleMs: Number(staleMs), timeoutMs: Number(timeoutMs), retryMs: 5 })
  log(`RETURNED ok=${ok}`)
  process.exit(0)
}

// ── 父模式 ───────────────────────────────────────────────────────────────────
const tmpDir = mkdtempSync(join(tmpdir(), 'bl-ledger-'))
const lockFile = join(tmpDir, 'primitive.json')
const meterFile = join(tmpDir, 'usage-meter.json')
const failFile = join(tmpDir, 'market-sync-failures.json')

// 真正并发 spawn：先全部拉起再一起收口（spawnSync 串行会让"并发"名不副实）
function runChildren(n, mode, args, env = {}) {
  return Promise.all(Array.from({ length: n }, () => new Promise((resolve) => {
    const p = spawn(process.execPath, [script, mode, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('close', (code) => resolve({ code, err }))
    p.on('error', (e) => resolve({ code: -1, err: String(e) }))
  })))
}

// 逐次拉起 + 跨进程时序断言用：等某个角色打出某事件（日志文件轮询）。
async function waitForEvent(logFile, role, ev, ms = 10_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      const hit = readFileSync(logFile, 'utf8').trimEnd().split('\n').some((l) => {
        const f = l.split('\t')
        return f[0] === role && (f[1] ?? '').startsWith(ev)
      })
      if (hit) return true
    } catch { /* 日志尚未创建 */ }
    await new Promise((r) => setTimeout(r, 5))
  }
  return false
}

function logSpan(logFile, role) {
  const rows = readFileSync(logFile, 'utf8').trimEnd().split('\n').map((l) => l.split('\t'))
  const s = rows.find((r) => r[0] === role && (r[1] ?? '').startsWith('CRIT_START'))
  const e = rows.find((r) => r[0] === role && (r[1] ?? '').startsWith('CRIT_END'))
  return s && e ? { start: Number(s[2]), end: Number(e[2]), note: e[1] } : null
}

// 1) withFileLock 原语：6 进程 × 50 次并发自增，终值必须 = 300（无丢失更新）
{
  const procs = 6, iters = 50
  const children = await runChildren(procs, 'lock-child', [lockFile, String(iters)])
  for (const [i, c] of children.entries()) {
    check(`lock-child ${i} 退出码 0`, c.code === 0, c.err?.slice(0, 200))
  }
  const final = Number(JSON.parse(readFileSync(lockFile, 'utf8')).count)
  check(`withFileLock：${procs} 进程 × ${iters} 次并发自增无丢失（= ${procs * iters}）`, final === procs * iters, `got ${final}`)
  check('无孤儿锁残留', !existsSync(`${lockFile}.lock`))
}

// 2) metering：两个进程各 5 次 recordLLMUsage（100 in / 10 out tokens）
{
  const procs = 2, iters = 5
  const children = await runChildren(procs, 'meter-child', [String(iters)], { BLUE_LINE_USAGE_METER_FILE: meterFile })
  for (const [i, c] of children.entries()) {
    check(`meter-child ${i} 退出码 0`, c.code === 0, c.err?.slice(0, 200))
  }
  const disk = JSON.parse(readFileSync(meterFile, 'utf8'))
  check(`metering：calls 合并 = ${procs * iters}（无丢失更新）`, disk.usage?.deepseek?.calls === procs * iters, `got ${disk.usage?.deepseek?.calls}`)
  check('metering：inputTokens 合并 = 1000', disk.usage?.deepseek?.inputTokens === 100 * procs * iters, `got ${disk.usage?.deepseek?.inputTokens}`)
  check('metering：outputTokens 合并 = 500', disk.usage?.deepseek?.outputTokens === 10 * procs * iters, `got ${disk.usage?.deepseek?.outputTokens}`)
  check('metering：无锁残留', !existsSync(`${meterFile}.lock`))
}

// 3) market-sync：两个进程各 noteMarketFailure × 20（同一批 ticker），attempts 应为 2
{
  const procs = 2, n = 20
  const children = await runChildren(procs, 'fail-child', [String(n)], { BLUE_LINE_MARKET_FAILURES_FILE: failFile })
  for (const [i, c] of children.entries()) {
    check(`fail-child ${i} 退出码 0`, c.code === 0, c.err?.slice(0, 200))
  }
  const disk = JSON.parse(readFileSync(failFile, 'utf8'))
  let mergedOk = true
  for (let i = 0; i < n; i++) {
    if (disk[`SIM${i}.AX`]?.attempts !== procs) { mergedOk = false; check(`market-sync：SIM${i}.AX attempts=${procs}`, false, `got ${disk[`SIM${i}.AX`]?.attempts}`) }
  }
  check(`market-sync：${n} 个 ticker 的 attempts 全部合并为 ${procs}（无丢失更新）`, mergedOk)
  check('market-sync：reason 保留', disk['SIM0.AX']?.reason === 'test-boom')
  check('market-sync：无锁残留', !existsSync(`${failFile}.lock`))
}

// 4) 孤儿接管分支（D7 / R2）：原持锁者临界区 > staleMs 被接管后
//    其 finally 只许删自己的哨兵——旧实现无条件 unlink 会拆掉接管者的新锁，
//    第三进程即可在"接管者哨兵远未 stale"时抢到锁 → double-hold。
{
  const S = 1_200, HOLDER_HOLD = 1_500, TAKER_HOLD = 900, INTRUDER_HOLD = 200
  const stealFile = join(tmpDir, 'orphan-steal.json')
  const stealLog = join(tmpDir, 'orphan-steal.log')
  // 复用 runChildren（n=1）但**不 await**：三个角色要按时序错开拉起
  const stage = (role, hold, timeout) => runChildren(1, 'steal-child',
    [role, stealFile, stealLog, String(hold), String(timeout), String(S)]).then((r) => r[0])

  const holder = stage('holder', HOLDER_HOLD, 5_000)
  check('孤儿接管：原持锁者进入临界区', await waitForEvent(stealLog, 'holder', 'CRIT_START'))
  const taker = stage('taker', TAKER_HOLD, 10_000) // t≈S 时发现原哨兵 stale → rename 接管 + 抢新锁
  check('孤儿接管：接管者抢到新锁（接管分支被真实触发，非健康路径）', await waitForEvent(stealLog, 'taker', 'CRIT_START'))
  const intruder = stage('intruder', INTRUDER_HOLD, 6_000) // 只能靠"锁文件消失"提前进；合法路径要等 taker 哨兵自己 stale
  const codes = await Promise.all([holder, taker, intruder])
  for (const [role, c] of [['holder', codes[0]], ['taker', codes[1]], ['intruder', codes[2]]]) {
    check(`孤儿接管：${role} 退出码 0`, c.code === 0, c.err?.slice(0, 200))
  }
  const h = logSpan(stealLog, 'holder'), t = logSpan(stealLog, 'taker'), i = logSpan(stealLog, 'intruder')
  check('孤儿接管：接管发生在原持锁者临界区之内（真接管）', !!h && !!t && t.start < h.end,
    `holder=${JSON.stringify(h)} taker=${JSON.stringify(t)}`)
  check('孤儿接管：原持锁者释放后接管者哨兵仍在（未被误删）', !!t && t.note.includes('sentinelPresent=true'),
    `taker CRIT_END note="${t?.note}"`)
  check('孤儿接管：第三进程未能在接管者临界区内抢到锁（无 double-hold）', !!t && !!i && i.start >= t.end,
    `taker[${t?.start},${t?.end}] intruder[${i?.start},${i?.end}] 重叠 ${t && i ? Math.min(t.end, i.end) - Math.max(t.start, i.start) : '?'}ms`)
  check('孤儿接管：收尾无锁残留', !existsSync(`${stealFile}.lock`))
}

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
