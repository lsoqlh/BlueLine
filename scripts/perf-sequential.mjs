#!/usr/bin/env node
/* eslint-disable no-undef -- page.evaluate() 回调在浏览器上下文执行（window/document/location 由宿主提供）；本文件是 Node 侧测量脚本。 */
// ci-exempt: 依赖本机运行中的前后端（dev 3000 或生产构建 preview）与 Chrome；性能测量不能进离线 CI。
//
// 顺序尾延迟回归（复核）
//   · 单浏览器、单页顺序、关缓存，按「首页 → 今日 → 快讯 → 情景账本」逐页冷加载；
//   · 每页记录 domContentLoaded / 关键内容就绪（readyMs）/ LCP / 传输字节 / 各 API 耗时与响应头；
//   · 多轮后按路由给出 P50 / P95 / max，并对首页、今日执行预算断言（P95 ≤ 3000ms、max < 10000ms）；
//   · 同时校验 `/api/view/*` 的 Server-Timing 分段头确实存在（防止计时实现被删/失效）。
//
// 用法（先起服务）：
//   npm run dev &            # 或 BLUE_LINE_API_PROXY=... npm run dev
//   node scripts/perf-sequential.mjs --rounds=3
//   生产构建同口径：npm run build && npx vite preview --port 4173
//     node scripts/perf-sequential.mjs --base=http://127.0.0.1:4173 --rounds=30
// 退出码：预算超标/计时头缺失 = 1；只告警默认不静默吞。

import fs from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const argOf = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const BASE = argOf('base', process.env.BL_PERF_BASE ?? 'http://127.0.0.1:3000')
const ROUNDS = Math.max(1, Number(argOf('rounds', process.env.BL_PERF_ROUNDS ?? 3)) || 3)
const WIDTH = Number(argOf('width', '390')) || 390
const HEIGHT = Number(argOf('height', '844')) || 844
const OUT = path.resolve(argOf('out', '/tmp/bl-perf-sequential.json'))
const BUDGET_P95_MS = Number(argOf('budget-p95-ms', '3000')) || 3000
const BUDGET_MAX_MS = Number(argOf('budget-max-ms', '10000')) || 10000
const CHROME = process.env.BL_UI_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const BUDGET_ROUTES = new Set(['home', 'today'])
const pages = [
  { name: 'home', route: '/', ready: '[data-lead-title]', extra: '[data-story-row]' },
  { name: 'today', route: '/today', ready: '[data-block="today-top-news"] [data-top-news-link]', extra: '[data-prediction-title]' },
  { name: 'news', route: '/news', ready: '[data-unit="urgent"]' },
  { name: 'forecast', route: '/forecast', ready: '[data-claim-title]' },
]
const profile = path.join('/tmp', `bl-perf-profile-${process.pid}`)
fs.rmSync(profile, { recursive: true, force: true })
fs.mkdirSync(profile, { recursive: true })
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: profile, args: ['--no-sandbox'] })
const results = []
try {
  for (let round = 1; round <= ROUNDS; round++) {
    for (const item of pages) {
      const page = await browser.newPage()
      await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 })
      await page.setCacheEnabled(false)
      page.setDefaultTimeout(60_000)
      await page.evaluateOnNewDocument(() => {
        try { localStorage.setItem('blueline.consent.analytics', 'denied') } catch {}
        window.__reviewLcp = 0
        try {
          new PerformanceObserver((list) => {
            const entries = list.getEntries()
            if (entries.length) window.__reviewLcp = entries.at(-1).startTime
          }).observe({ type: 'largest-contentful-paint', buffered: true })
        } catch {}
      })
      const record = { round, name: item.name, route: item.route, apiResponseHeaders: [] }
      page.on('response', (res) => {
        const url = new URL(res.url())
        if (!url.pathname.startsWith('/api/')) return
        record.apiResponseHeaders.push({
          route: url.pathname + url.search,
          status: res.status(),
          serverTiming: res.headers()['server-timing'] ?? null,
          cacheAgeMs: res.headers()['x-view-cache-age-ms'] ?? null,
        })
      })
      results.push(record)
      const started = performance.now()
      try {
        const response = await page.goto(BASE + item.route, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        record.httpStatus = response?.status() ?? null
        record.domContentLoadedMs = Math.round(performance.now() - started)
        await page.waitForSelector(item.ready, { visible: true, timeout: 60_000 })
        if (item.extra) await page.waitForSelector(item.extra, { visible: true, timeout: 60_000 })
        await page.evaluate(() => document.fonts?.ready)
        record.readyMs = Math.round(performance.now() - started)
        await new Promise((resolve) => setTimeout(resolve, 250))
        record.metrics = await page.evaluate(() => {
          const nav = performance.getEntriesByType('navigation')[0]
          const resources = performance.getEntriesByType('resource')
          return {
            lcp: Math.round(window.__reviewLcp || 0),
            load: nav ? Math.round(nav.loadEventEnd) : null,
            transferBytes: resources.reduce((sum, r) => sum + (r.transferSize || 0), 0),
            api: resources.filter((r) => r.name.includes('/api/')).map((r) => ({ name: r.name.replace(location.origin, ''), duration: Math.round(r.duration), bytes: r.transferSize || 0 })),
          }
        })
      } catch (error) {
        record.error = String(error?.stack ?? error)
      } finally {
        console.log(JSON.stringify(record))
        await page.close()
      }
    }
  }
} finally {
  await browser.close()
  fs.rmSync(profile, { recursive: true, force: true })
}

// ── 汇总：按路由 P50 / P95 / max（P95 用最近秩法，rounds 小时也确定）────────────────
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
const byRoute = new Map()
for (const r of results) {
  if (r.error || !Number.isFinite(r.readyMs)) continue
  if (!byRoute.has(r.name)) byRoute.set(r.name, [])
  byRoute.get(r.name).push(r.readyMs)
}
const summary = {}
for (const [name, vals] of byRoute) {
  const sorted = [...vals].sort((a, b) => a - b)
  summary[name] = { n: sorted.length, p50: pct(sorted, 50), p95: pct(sorted, 95), max: sorted[sorted.length - 1] }
}
const viewApis = results.flatMap((r) => r.apiResponseHeaders).filter((h) => h.route.startsWith('/api/view/'))
const viewWithTiming = viewApis.filter((h) => h.serverTiming && /view-(build|json);dur=/.test(h.serverTiming))
const timingOk = viewApis.length > 0 && viewWithTiming.length === viewApis.length
const budgetFailures = []
for (const name of BUDGET_ROUTES) {
  const s = summary[name]
  if (!s) { budgetFailures.push(`${name}: 无有效样本`); continue }
  if (s.p95 > BUDGET_P95_MS) budgetFailures.push(`${name}: P95 ${s.p95}ms > ${BUDGET_P95_MS}ms`)
  if (s.max >= BUDGET_MAX_MS) budgetFailures.push(`${name}: max ${s.max}ms ≥ ${BUDGET_MAX_MS}ms`)
}
const report = {
  checkedAt: new Date().toISOString(),
  base: BASE,
  rounds: ROUNDS,
  viewport: { width: WIDTH, height: HEIGHT },
  budgets: { p95Ms: BUDGET_P95_MS, maxMs: BUDGET_MAX_MS, routes: [...BUDGET_ROUTES] },
  summary,
  serverTiming: { viewApis: viewApis.length, withTiming: viewWithTiming.length, ok: timingOk },
  budgetFailures,
  errors: results.filter((r) => r.error).map((r) => ({ round: r.round, name: r.name, error: r.error.slice(0, 300) })),
  results,
}
fs.writeFileSync(OUT, JSON.stringify(report, null, 2))
console.log('\n── 顺序尾延迟汇总 ──')
for (const [name, s] of Object.entries(summary)) console.log(`${name.padEnd(9)} n=${s.n} P50=${s.p50}ms P95=${s.p95}ms max=${s.max}ms`)
console.log(`Server-Timing 覆盖：${viewWithTiming.length}/${viewApis.length}（/api/view/*）`)
if (budgetFailures.length) {
  console.log('预算失败：')
  for (const f of budgetFailures) console.log('  ·', f)
}
if (!timingOk) console.log('⚠ /api/view/* 响应缺 Server-Timing 分段头（计时实现被删或服务未跑新代码）')
console.log(`报告：${OUT}`)
if (budgetFailures.length || !timingOk) process.exitCode = 1
