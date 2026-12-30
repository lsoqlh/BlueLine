#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// BlueLine CI —— **唯一入口**。
//
// 推送与拉取请求均执行本脚本，部署产物另由发布脚本检查。
// 交易日历的每日定时任务复用本脚本列出的日历测试。
//
// 用法：
//   npm run ci                 # 跑全部步骤
//   node scripts/ci.mjs        # 同上
//   CI_VERBOSE=1 npm run ci    # 每步打印完整输出（默认：通过步只打最后一行，失败步打全量）
//
// 退出码：0 = 全部通过；1 = 任一步失败，或"完整性门"不通过。
//
// 失败不早退（run-all）：所有步骤都跑完再汇总，一次 CI 就能看到**全部**坏掉的闸门，
// 而不是一次只暴露一个、来回 push 挤牙膏。单步超时会中断该步并判失败（防 CI 挂死）。
// ─────────────────────────────────────────────────────────────────────────────
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const VERBOSE = process.env.CI_VERBOSE === '1'
const STEP_TIMEOUT_MS = Number(process.env.CI_STEP_TIMEOUT_MS ?? 300_000)

const NODE = process.execPath
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx'

// ── 步骤清单 ─────────────────────────────────────────────────────────────────
// 显式列全，不用通配：通配会让"新加的文件没接进 CI"变成静默漏掉，
// 那正是本次要消灭的那类"假绿"。
for (const [name, command] of Object.entries(JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).scripts)) {
  for (const [path] of command.matchAll(/(?:scripts|server)\/[\w./-]+\.mjs/g)) {
    if (!existsSync(join(REPO, path))) throw new Error(`npm run ${name} references a missing file: ${path}`)
  }
}
const GATE_STEPS = [
  ...['integrity', 'architecture', 'operations', 'reader', 'history', 'release', 'simplification'].map(name => ({
    label: 'regression-' + name, cmd: NODE, args: ['scripts/regression-' + name + '.mjs'],
  })),
  { label: 'Offline demo and reader journeys', cmd: NODE, args: ['scripts/demo-check.mjs', '--browser'] },
  { label: 'Overview performance', cmd: NODE, args: ['scripts/overview-benchmark.mjs'] },
  { label: 'Production builds and browser checks', cmd: NODE, args: ['scripts/browser-smoke.mjs'] },
  { label: 'npm run lint', cmd: NPM, args: ['run', 'lint'] },
  { label: 'npx tsc -b', cmd: NPX, args: ['--no-install', 'tsc', '-b'] },
  // tsc 管不到 .mjs（它不在 tsconfig 的 include 里），.mjs 的语法闸只能靠 node --check。
  { label: 'node --check server/index.mjs', cmd: NODE, args: ['--check', 'server/index.mjs'] },
  { label: 'node --check server/pipeline.mjs', cmd: NODE, args: ['--check', 'server/pipeline.mjs'] },
  { label: 'node --check server/shared/maintenance.mjs', cmd: NODE, args: ['--check', 'server/shared/maintenance.mjs'] },
]

// Test discovery is explicit to keep live provider and production DB tests out of CI.
// Every check-* or test-* script must be listed here or contain a reasoned ci-exempt marker.
const MANDATED_CHECKS = [
  'check-route-methods.mjs',
  'check-prerender-wiring.mjs',
  'check-state-freeze.mjs',
  'check-story-timeline.mjs',
  'check-web-review.mjs',
]
const MANDATED_TESTS = [
  'test-init-db.mjs',
  'test-job-requests.mjs',
  'test-forecast-budget.mjs',
  'test-regime.mjs',
  'test-sectors.mjs',
  'test-hk-flows.mjs',
  'test-macro-calendar-types.mjs',
  'test-macro-content-gate.mjs',
  'test-date-local-format.mjs',
  'test-outbound-guard.mjs',
  'test-watchdog.mjs',
  'test-state-cache-freshness.mjs',
  'test-story-signature.mjs',
  'test-task-queue-lease.mjs',
  'test-portfolio-freshness.mjs',
  'test-pipeline-scope-probe.mjs',
  'test-cn-market-holidays.mjs',
  'test-portfolio-cash-derive.mjs',
  'test-dividend-sync-rounds.mjs',
  'test-portfolio-math.mjs',
  'test-file-lock-ledgers.mjs',
  'test-quote-verification.mjs',
  'test-forecast-date-precision.mjs',
  'test-retrieval-cninfo-restatement.mjs',
  'test-management-statements.mjs',
  'test-v2-stream-gate.mjs',
  'test-bhp-claims.mjs',
  'test-delisted-empty-tracked.mjs',
  'test-history-merge-tx.mjs',
  'test-persist-state-safety.mjs',
  'test-llm-gate-selection.mjs',
  'test-freshness.mjs',
  'test-layer-signals.mjs',
  'test-ma-motive-review.mjs',
  'test-ma-signals.mjs',
  'test-market-close-semantics.mjs',
  'test-pharma-pipeline-assets.mjs',
  'test-stock-shell-untracked-skip.mjs',
  'test-forecast-rationale-length.mjs',
  'test-internal-id-text.mjs',
  'test-top-claims.mjs',
  'test-color-contrast.mjs',
  'test-cron-host.mjs',
  'test-verifier-anchor.mjs',
  'test-verifier-family.mjs',
  'test-management-filter.mjs',
  'test-feed-endpoint.mjs',
  'test-events-detach-equivalence.mjs',
  'test-frontend-longrun-core.mjs',
  'test-frontend-review-blockers.mjs',
  'test-server-longrun-analytics.mjs',
  'test-server-longrun-atomic-json.mjs',
  'test-server-longrun-cron.mjs',
  'test-server-longrun-lru.mjs',
  'test-server-longrun-persist.mjs',
  'test-server-longrun-state-cache.mjs',
  'test-ops-longrun-ops-guards.mjs',
  'test-security-longrun-phase2-core.mjs',
  'test-security-longrun-phase2-http.mjs',
  'test-security-longrun-governance.mjs',
  'test-server-longrun-health-cache.mjs',
  'test-server-longrun-sqlite-timeout.mjs',
  'test-security-records-snapshot.mjs',
  'test-write-telemetry.mjs',
]

const DB_MARKERS = [/node:sqlite/, /DatabaseSync/, /blueline\.sqlite/]
const NET_MARKERS = [/fetch\(/, /https?\.request/, /https?\.get\(/, /undici/, /puppeteer/, /EventSource\(/]
// 需要豁免的测试，必须**在文件内**显式写一行 `// ci-exempt: <理由>`——
// 豁免是显式、可复核、可被 grep 出来的，而不是"默认漏掉"。空理由视为无效豁免。
const EXEMPT_RE = /^[ \t]*\/\/[ \t]*ci-exempt:[ \t]*(\S.*)$/m

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`)
// npm 自身的环境告警（本仓 .npmrc 的 manage-package-manager-versions）混在子进程 stderr 里，
// 且因为是最后一段，取"最后一行"时会顶掉真正的结果行（如 `> eslint .`）——当噪声滤掉，
// 否则 CI 日志里"通过"的证据行会变成一句与闸门无关的 npm 告警，等于没有证据。
const NOISE_RE = /^npm (warn|notice) /i
const tailLine = (s) => {
  const lines = String(s ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !NOISE_RE.test(l.trim()))
  return lines.length ? lines[lines.length - 1] : ''
}

function assertCompleteness(included) {
  const dir = join(REPO, 'scripts')
  const errors = []
  const all = readdirSync(dir).filter(file => /^(test|check)-.*\.mjs$/.test(file)).sort()
  for (const file of all) {
    const src = readFileSync(join(dir, file), 'utf8')
    if (/^[ \t]*\/\/[ \t]*ci-exempt:[ \t]*$/m.test(src)) {
      errors.push(file + ' has a blank ci-exempt reason')
    }
    const exemption = src.match(EXEMPT_RE)
    if (exemption) {
      console.log('Exempt', file, exemption[1].trim(), included.has(file) ? '(also listed)' : '')
    } else if (!included.has(file)) {
      errors.push(file + ' must be listed in CI or have a documented ci-exempt reason')
    } else if (VERBOSE) {
      // A database or HTTP reference can be a mock. Never use markers as exemptions.
      const db = DB_MARKERS.some(re => re.test(src))
      const net = NET_MARKERS.some(re => re.test(src))
      if (db || net) console.log('Included', file, { db, net })
    }
  }
  console.log('Checked', all.length, 'scripts for CI coverage')
  for (const error of errors) console.error(error)
  return errors
}

function scriptSteps(files) {
  return [...new Set(files)].map(file => ({
    label: `node scripts/${file}`,
    cmd: NODE,
    args: [`scripts/${file}`],
  }))
}
const checkSteps = scriptSteps(MANDATED_CHECKS)
const testSteps = scriptSteps(MANDATED_TESTS)
const STEPS = [...GATE_STEPS, ...checkSteps, ...testSteps]

console.log('════════ BlueLine CI（单一入口：scripts/ci.mjs）════════')
console.log(`  node ${process.version}   repo ${REPO}`)
console.log(`  步骤 ${STEPS.length} 个（门基础 ${GATE_STEPS.length} + check 脚本 ${checkSteps.length} + 测试 ${testSteps.length}），单步超时 ${fmtMs(STEP_TIMEOUT_MS)}`)
const failures = []
const t0All = Date.now()

for (let i = 0; i < STEPS.length; i++) {
  const step = STEPS[i]
  const n = `[${String(i + 1).padStart(2)}/${STEPS.length}]`
  process.stdout.write(`▶ ${n} ${step.label}\n`)
  const t0 = Date.now()
  const r = spawnSync(step.cmd, step.args, {
    cwd: REPO,
    encoding: 'utf8',
    timeout: STEP_TIMEOUT_MS,
    env: process.env,
  })
  const ms = Date.now() - t0
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const timedOut = r.error && r.error.code === 'ETIMEDOUT'
  const ok = !timedOut && r.status === 0

  if (ok) {
    console.log(`✔ ${n} PASS ${fmtMs(ms)}  ${step.label}${VERBOSE ? '' : `  ← ${tailLine(out).slice(0, 100)}`}`)
    if (VERBOSE && out.trim()) console.log(out.trimEnd().split('\n').map((l) => `      │ ${l}`).join('\n'))
  } else {
    console.log(`✖ ${n} FAIL ${fmtMs(ms)}  ${step.label}${timedOut ? `  （超时 ${fmtMs(STEP_TIMEOUT_MS)}）` : `  （exit ${r.status}）`}`)
    if (r.error && !timedOut) console.log(`      spawn error: ${r.error.message}`)
    const body = out.trimEnd()
    if (body) console.log(body.split('\n').map((l) => `      │ ${l}`).join('\n'))
    failures.push({ step: step.label, ms, why: timedOut ? `超时 ${fmtMs(STEP_TIMEOUT_MS)}` : `exit ${r.status}` })
  }
}

// 完整性门在步骤之后跑（无论步骤是否失败都要跑：它是"CI 自身有没有漏接闸门"的自检）。
// 两个家族都要传进去：check 与 test 清单的并集 = "已接进 CI 的机检脚本"全集。
const gateErrors = assertCompleteness(
  new Set([...checkSteps, ...testSteps].map((s) => s.args[0].replace(/^scripts\//, ''))),
)

const total = Date.now() - t0All
console.log('\n──────────────── 汇总 ────────────────')
console.log(`  步骤 通过 ${STEPS.length - failures.length} / ${STEPS.length}，失败 ${failures.length}`)
if (failures.length) {
  console.log('  失败步骤：')
  for (const f of failures) console.log(`    · ${f.step} （${f.why}）`)
}
console.log(`  完整性门：${gateErrors.length ? `不通过（${gateErrors.length} 项应纳未纳）` : '通过'}`)
console.log(`  总用时 ${fmtMs(total)}`)

const pass = failures.length === 0 && gateErrors.length === 0
console.log(pass ? '\nCI PASS ✅' : '\nCI FAIL ❌')
process.exit(pass ? 0 : 1)
