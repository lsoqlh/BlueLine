#!/usr/bin/env node
/**
 * 本地 soak 体检。每日一次并追加到账本；本轮通过不等于一个月观察期完成。
 * 硬判据：live 延迟、第二次（真正热请求）state 延迟与合理体积、manifest/HTML/sitemap
 * 同源、完整预渲染接线与产物机检、cron/worker 存活、视图端点和磁盘余量。
 * 用法：node scripts/soak-check.mjs
 * SOAK_SILENT=1 同时关闭控制台明细与 webhook；SOAK_DISABLE_ALERTS=1 只关闭 webhook。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, appendFileSync, globSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { notifyOpsError } from '../server/shared/alerting.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

export const STATE_BYTE_LIMITS = Object.freeze({
  macro: Object.freeze({ minExclusive: 100_000, maxExclusive: 2_000_000 }),
  full: Object.freeze({ minExclusive: 5_000_000, maxExclusive: 30_000_000 }),
})
export const VIEW_BYTE_LIMITS = Object.freeze({ minExclusive: 100_000, maxExclusive: 3_000_000 })

/** 所有 HTTP 体积都同时显示原始 bytes 与二进制 MiB，避免把 2,000,000B 当成 2MiB。 */
export function formatBytesMiB(value) {
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) return '未知 bytes（未知 MiB）'
  return `${Math.round(bytes)} bytes（${(bytes / 1_048_576).toFixed(2)} MiB）`
}

export function stateBytesOk(value, macro) {
  const bytes = Number(value)
  const limits = STATE_BYTE_LIMITS[macro ? 'macro' : 'full']
  return Number.isFinite(bytes) && bytes > limits.minExclusive && bytes < limits.maxExclusive
}

export function viewBytesOk(value) {
  const bytes = Number(value)
  return Number.isFinite(bytes) && bytes > VIEW_BYTE_LIMITS.minExclusive && bytes < VIEW_BYTE_LIMITS.maxExclusive
}

/** 只统计当前账本末尾未被人工判无效的标准 FAIL 行；返回值是本轮之前的连续轮数。 */
export function previousConsecutiveFailures(ledgerText) {
  const verdicts = [...String(ledgerText ?? '').matchAll(/^\|\s*\d{4}-\d{2}-\d{2}\s*\|\s*(?:\*\*(PASS|FAIL|WARN)\*\*|(~~FAIL~~\s*\*\*判无效\*\*))/gm)]
    .map((match) => match[1] ?? 'INVALID')
  let count = 0
  // 人工判无效会打断“连续”，不能跨过去把更早的 FAIL 也累计进来。
  for (let i = verdicts.length - 1; i >= 0 && verdicts[i] === 'FAIL'; i--) count++
  return count
}

export function soakAlertsDisabled(env = process.env) {
  return Boolean(env.SOAK_SILENT) || env.SOAK_DISABLE_ALERTS === '1' || env.SOAK_ALERTS === '0' || env.SOAK_TEST === '1'
}

/**
 * 任一 FAIL 都告警；连续第二轮起另发升级告警。throttleKey 不含日期、体积或失败数，
 * 由 server/shared/alerting.mjs 按稳定键节流，避免每天/每次读数变化绕过节流。
 * 测试通过 notify 注入 mock；SOAK_TEST / SOAK_SILENT / 显式禁用均不会触达真实通道。
 */
export async function notifySoakFailures({
  failures,
  consecutiveFailures,
  day,
  env = process.env,
  notify = notifyOpsError,
}) {
  if (!failures.length || soakAlertsDisabled(env)) return []
  const context = {
    day,
    consecutiveFailures,
    failures: failures.map(({ name, value, note }) => ({ name, value, note: note || undefined })),
  }
  const names = failures.map((row) => row.name).join('、')
  const deliveries = [{
    scope: 'soak-check FAIL',
    message: `本轮 ${failures.length} 项 FAIL：${names}`,
    throttleKey: 'any-fail',
  }]
  if (consecutiveFailures >= 2) {
    deliveries.push({
      scope: 'soak-check 连续 FAIL',
      message: `已连续 ${consecutiveFailures} 轮 FAIL，请立即排查本地长稳实例`,
      throttleKey: 'consecutive-fail',
    })
  }
  for (const delivery of deliveries) {
    await notify(delivery.scope, new Error(delivery.message), context, { throttleKey: delivery.throttleKey })
  }
  return deliveries
}

export async function main() {
  const BASE = process.env.SOAK_BASE || 'http://127.0.0.1:8787'
  const LEDGER = process.env.SOAK_LEDGER
    ? path.resolve(process.env.SOAK_LEDGER)
    : path.join(ROOT, 'soak-ledger.md')
  const rows = []
  const add = (name, value, verdict, note = '') => rows.push({ name, value, verdict, note })
  const ms = (t) => Math.round(t * 1000)
  const sh = (cmd, args, timeout = 20000) => {
    try { return execFileSync(cmd, args, { encoding: 'utf8', timeout, cwd: ROOT }).trim() } catch { return '' }
  }

  let health = null
  try { health = JSON.parse(sh('curl', ['-s', '--max-time', '15', `${BASE}/api/health`])) } catch {}

  // 1) /api/live ×5
  let lives = []
  for (let i = 0; i < 5; i++) {
    const out = sh('curl', ['-s', '-o', '/dev/null', '-w', '%{time_total}', '--max-time', '30', `${BASE}/api/live`])
    const v = Number(out)
    if (!Number.isFinite(v) || v <= 0) { lives = []; break }
    lives.push(v)
  }
  if (!lives.length) add('后端 /api/live', '不可达', 'FAIL', 'curl 失败或超时')
  else {
    const s = [...lives].sort((a, b) => a - b)
    const p50 = s[Math.floor(s.length / 2)], max = s[s.length - 1]
    add('/api/live', `p50 ${ms(p50)}ms · max ${ms(max)}ms`, p50 < 0.05 && max < 0.5 ? 'PASS' : 'FAIL')
  }

  // 2) 先 warm-up，再测第二次状态请求；不把冷请求冒充热请求，也不再把超 2s 降级为 WARN。
  sh('curl', ['-s', '-o', '/dev/null', '--max-time', '90', `${BASE}/api/state`], 95000)
  const st = sh('curl', ['-s', '-o', '/dev/null', '-w', '%{time_total} %{size_download}', '--max-time', '90', `${BASE}/api/state`], 95000).split(' ')
  const stTime = Number(st[0]), stBytes = Number(st[1])
  const macro = health?.productMode?.macro !== false
  const bytesOk = stateBytesOk(stBytes, macro)
  add('/api/state 热', `${ms(stTime)}ms · ${formatBytesMiB(stBytes)} · ${macro ? 'macro' : 'full'}`,
    stTime > 0 && stTime < 2 && bytesOk ? 'PASS' : 'FAIL', stTime >= 2 ? '热请求超过 2s' : (!bytesOk ? '状态响应体积超出当前模式合理范围' : ''))

  // 3) 产物数量跟随当前 manifest，sitemap 跟随其中 sitemap:true 的页面；再跑完整一致性门。
  let manifest = null
  try { manifest = JSON.parse(readFileSync(path.join(ROOT, 'dist/prerendered/manifest.json'), 'utf8')) } catch {}
  const pages = Array.isArray(manifest?.pages) ? manifest.pages : []
  let arts = 0
  try { arts = globSync('dist/prerendered/*.html', { cwd: ROOT }).length } catch {}
  add('预渲染产物', `${arts} 页 · manifest ${pages.length} 页`, pages.length > 0 && arts === pages.length ? 'PASS' : 'FAIL')
  let locs = 0
  try { locs = (readFileSync(path.join(ROOT, 'dist/sitemap.xml'), 'utf8').match(/<loc>/g) || []).length } catch {}
  const expectedLocs = pages.filter((p) => p.sitemap === true || p.route === '/').length
  add('sitemap', `${locs} URL · 预期 ${expectedLocs}`, expectedLocs > 0 && locs === expectedLocs ? 'PASS' : 'FAIL')
  const wiring = sh(process.execPath, ['scripts/check-prerender-wiring.mjs', '--require-artifacts'], 60000)
  add('预渲染一致性', wiring.includes('check-prerender-wiring: PASS') ? '接线/字节/哈希/内容/SEO 全通过' : '失败', wiring.includes('check-prerender-wiring: PASS') ? 'PASS' : 'FAIL')

  // 4) 今日视图首屏取数口。
  const viewProbe = sh('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code} %{size_download} %{time_total}', '--max-time', '20', `${BASE}/api/view/today`]).split(' ')
  const [vCode, vBytes, vTime] = [Number(viewProbe[0]), Number(viewProbe[1]), Number(viewProbe[2])]
  add('/api/view/today', `${vCode || '-'} · ${formatBytesMiB(vBytes)} · ${ms(vTime)}ms`,
    vCode === 200 && viewBytesOk(vBytes) ? 'PASS' : 'FAIL',
    vCode === 200 ? '' : '视图端点不可用 ⇒ 今日/预测/专题三页会退化为空态')

  // 5) cron + worker
  const cron = health?.serverCron ?? null
  add('cron', cron ? `enabled=${cron.enabled} busy=${cron.busy}` : '读不到', cron?.enabled ? 'PASS' : 'FAIL',
    cron?.busy ? 'busy=true（批次仍在运行；任务结果由其它健康检查判定）' : '')
  const worker = sh('pgrep', ['-f', 'server/worker.mjs'])
  add('worker 进程', worker ? worker.split('\n').join(',') : '未运行', worker ? 'PASS' : 'FAIL')

  // 6) 磁盘
  const df = sh('df', ['-g', ROOT]).split('\n')[1]?.split(/\s+/) || []
  const avail = Number(df[3])
  add('磁盘可用', Number.isFinite(avail) ? `${avail}GB` : '未知', Number.isFinite(avail) && avail > 5 ? 'PASS' : 'FAIL')

  const fail = rows.filter((r) => r.verdict === 'FAIL')
  const warn = rows.filter((r) => r.verdict === 'WARN')
  const verdict = fail.length ? 'FAIL' : warn.length ? 'WARN' : 'PASS'
  const day = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const previousLedger = existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8') : ''
  const consecutiveFailures = fail.length ? previousConsecutiveFailures(previousLedger) + 1 : 0
  const row = `| ${day} | **${verdict}** | ${rows.map((r) => `${r.name}=${r.value}${r.note ? `（${r.note}）` : ''}`).join(' · ')} |`
  if (!existsSync(LEDGER)) {
    writeFileSync
  }
  appendFileSync(LEDGER, row + '\n')

  try {
    await notifySoakFailures({ failures: fail, consecutiveFailures, day })
  } catch (err) {
    // 告警通道故障不能覆盖本轮体检原始退出码；错误仍显式落日志。
    if (!process.env.SOAK_SILENT) console.error(`  告警投递失败：${err?.message ?? err}`)
  }

  if (!process.env.SOAK_SILENT) {
    console.log(`soak ${day} → ${verdict}`)
    for (const r of rows) console.log(`  ${r.verdict.padEnd(4)} ${r.name}: ${r.value}${r.note ? ' — ' + r.note : ''}`)
    console.log('  已追加到 ' + path.relative(ROOT, LEDGER))
  }
  process.exitCode = verdict === 'FAIL' ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main()
}
