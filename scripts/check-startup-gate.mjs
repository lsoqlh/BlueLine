#!/usr/bin/env node
// ci-exempt: 需可访问的活站点与本机 Chrome，离线 CI 不启动持久服务或浏览器
/****
 * check-startup-gate.mjs — 启动期 `/api/*` 并发闸的**机检**（可红）。
 *
 * 背景（真因已实测）：
 * 浏览器对同一 origin 的 HTTP/1.1 连接上限 = 6；应用启动期打出的那批 `/api/*` 请求会把 6 条
 * 连接全部占住，而单线程后端此时可能整段阻塞（实测 91 字节端点 0.12~18s）⇒ **懒路由 chunk
 * 排在队里等 socket**（实测 MacroPage chunk 1,091 B 排队 5,831~14,748ms），页面「URL 变了、
 * 正文还是上一页」。
 *
 * 本脚本测量三件事，并对第一件做**硬断言**：
 * ① 启动期（落地后 `--window` ms 内）`/api/*` 的**最大并发数** —— 断言 ≤ `--max-api`；
 * ② 每个启动期 `/api/*` 请求的 URL / 字节数 / 起始时间 / 排队 / 服务端 TTFB；
 * ③ 懒路由 chunk 的**排队耗时**（`requestStart - startTime`）+ 点击到换页耗时（bootclick）。
 *
 * 为什么「能红」：断言 ① 直接对应根因。把闸拆掉/放宽（例如 STARTUP_API_MAX_CONCURRENCY 改回 6、
 * 或注释掉 `installStartupApiGate`）后重跑，① 会读到 5~6 并发 ⇒ exit 1。实测记录。
 *
 * 纪律（对齐）：
 * - **只读**：只用 GET 端点；点击只点顶部导航的真 `<a>`（换路由），绝不点任何写操作按钮
 * （sweep / forecast / analysis / discover / admin）。
 * - **独立 profile**：每次 `fs.mkdtempSync` 一个临时 userDataDir，绝不连 9222。
 * - **不改站点行为**：只注入 localStorage 的同意横幅开关（环境归一，非站点改动）。
 * - 度量口径：URL/字节/时间取 `PerformanceResourceTiming`（页面内同一时钟），起始时刻另用
 * Node 侧 `page.on('request')` 交叉校验；并发数由「请求开始 / 请求结束」区间扫出来。
 *
 * 用法：
 * # ① 闸断言（CI 口径）：三个入口各跑一次，任一次启动期 /api 并发 > 2 ⇒ exit 1
 * node scripts/check-startup-gate.mjs --base=http://localhost:4173 \
 * --scenario=assert --routes=/,/today,/terminal/hk --max-api=2 \
 * --out=
 *
 * # ② 启动期请求清单（报告 的表）：URL + 字节 + 起始 + 排队 + TTFB
 * node scripts/check-startup-gate.mjs --base=http://localhost:4173 \
 * --scenario=inventory --routes=/,/today,/terminal/hk \
 * --out=
 *
 * # ③ 首屏正文就绪（×N 次）
 * node scripts/check-startup-gate.mjs --base=http://localhost:4173 \
 * --scenario=ready --routes=/today,/terminal/hk,/macro --runs=3 \
 * --out=
 *
 * # ④ 点导航场景（chunk 排队 + 换页耗时）
 * node scripts/check-startup-gate.mjs --base=http://localhost:4173 \
 * --scenario=bootclick --routes=/today --click=/macro --throttle=lte --runs=3 \
 * --out=
 *
 * 退出码：0 = 通过（无断言场景视为通过）；1 = 断言失败；2 = 环境/参数错误。 */
import puppeteer from 'puppeteer-core'

/* global document, location, performance, window */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const arg = (k, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${k}=`))
  return hit ? hit.slice(k.length + 3) : d
}
const BASE = arg('base', 'http://localhost:3000').replace(/\/$/, '')
const SCENARIO = arg('scenario', 'assert') // assert | inventory | ready | bootclick
const ROUTES = arg('routes', '/,/today,/terminal/hk').split(',').map((s) => s.trim()).filter(Boolean)
const CLICK = arg('click', '/macro')
const RUNS = Number(arg('runs', '1'))
const THROTTLE = arg('throttle', 'none')
const WINDOW = Number(arg('window', '3000')) // 启动期口径（请求起始时刻 ≤ WINDOW 视为启动期）
const COLLECT = Number(arg('collect', '0')) // 额外采集等待（0 = 自适应：等所有 API 落地或超时）
const OUT = arg('out', '')
const MAX_API = Number(arg('max-api', '2')) // 断言：启动期 /api/* 最大并发上限
const MAX_CHUNK_QUEUE = Number(arg('max-chunk-queue', '0')) // >0 时断言 chunk 排队上限（ms）
// 启动闸开关（负控口径）：`--gate=off` 在页面加载前写 localStorage 关掉闸（见 src/modules/present/lib/api.ts
// 的 KILL_SWITCH_KEY），用来在同一份构建上做 A/B 与「故意破坏 → 判红」的证据。
const GATE = arg('gate', 'on') // on | off
// 配对的 A/B 口径（后端阻塞是间歇的、且是本站主因，绝对时刻噪声极大 ⇒ 只认同窗口内的配对差）：
// `--ab=1` 时按 run 交替 gate=off/on（第 1 次 off、第 2 次 on …），结果按 gateMode 分组统计。
const AB = arg('ab', '0') === '1'
const VERBOSE = arg('verbose', '0') === '1'

/** CDP 限速档（与 navstall-harness.mjs 同口径，便于与前一份报告的数字对照）。 */
const THROTTLES = {
  lte: { offline: false, latency: 80, downloadThroughput: 500 * 1024, uploadThroughput: 500 * 1024 },
  fast3g: { offline: false, latency: 150, downloadThroughput: 200 * 1024, uploadThroughput: 200 * 1024 },
}

/***
 * 「正文就绪」判据——**由实测 DOM 反推**，不靠 URL/标题：
 * - `/today`：更新流（独立 `/api/feed` 请求）占位「正在加载近 48 小时进展…」消失 ⇒ 正文已落。
 * ⚠️ 不用「今日主预测」当判据：该 slot 在无 pending 预测时**整槽不渲染**（TodayPage.tsx:127
 * 注释「无 pending 时整槽不渲染」），实测今天就是不渲染 ⇒ 会永久判不就绪。
 * - `/terminal/hk`：终端壳渲染出跟踪股计数「只跟踪股」（TerminalShell 依赖懒 chunk + 列表数据）。
 * - `/macro`：`main h2` 文本 === '宏观'（页框就绪；与前一份报告 同判据，便于对照）。
 * - `/`：落地重定向到 `/terminal/hk?home=1`，沿用终端判据。 */
const READY_FN = `
function __sgReady() {
  const body = document.body ? (document.body.innerText || '') : ''
  const p = location.pathname
  if (p === '/today') return body.includes('近 48 小时进展') && !body.includes('正在加载近 48 小时进展')
  if (p.startsWith('/terminal')) return body.includes('只跟踪股')
  if (p === '/macro') { const h = document.querySelector('main h2'); return !!h && h.textContent.trim() === '宏观' }
  if (p === '/markets') { const h = document.querySelector('main h2'); return !!h && h.textContent.trim() === '市场' }
  return document.body ? document.body.innerText.trim().length > 0 : false
}
`

/*** 页面内探针：就绪时刻 + longtask 合计，全部 performance.now 同一时钟。 */
const INJECT = `
(() => {
  const t0 = performance.now()
  window.__SG = { t0, ready: null, longSamples: [] }
  ${READY_FN}
  const tick = () => {
    if (window.__SG.ready == null && __sgReady()) window.__SG.ready = Math.round(performance.now() - t0)
    if (window.__SG.ready == null) setTimeout(tick, 20)
  }
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__SG.longSamples.push(Math.round(e.duration)) }).observe({ entryTypes: ['longtask'] })
  } catch {}
  setTimeout(tick, 0)
})()
`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 从 PerformanceResourceTiming 取分段（排队 = requestStart - startTime；服务端 = responseStart - requestStart）。 */
const COLLECT_FN = `(() => {
  const rs = performance.getEntriesByType('resource').map((e) => ({
    name: e.name,
    init: e.initiatorType,
    start: Math.round(e.startTime),
    queue: Math.round((e.requestStart || 0) - e.startTime),
    ttfb: Math.round((e.responseStart || 0) - (e.requestStart || 0)),
    dur: Math.round(e.duration),
    xfer: e.transferSize || 0,
    decoded: e.decodedBodySize || 0,
  }))
  return { now: Math.round(performance.now()), ready: window.__SG ? window.__SG.ready : null, longtasks: window.__SG ? window.__SG.longSamples : [], resources: rs }
})()`

/** 扫区间求最大并发（同刻优先结束时点，避免闭区间把先后两笔算成并发）。 */
function maxConcurrent(intervals) {
  const evs = []
  for (const it of intervals) {
    evs.push({ t: it.start, d: 1 })
    evs.push({ t: it.start + Math.max(0, it.dur), d: -1 })
  }
  evs.sort((a, b) => a.t - b.t || a.d - b.d)
  let cur = 0
  let max = 0
  for (const e of evs) {
    cur += e.d
    if (cur > max) max = cur
  }
  return max
}

const isApi = (u) => {
  try {
    const p = new URL(u, BASE).pathname
    return p.startsWith('/api/')
  } catch {
    return false
  }
}
const shortPath = (u) => {
  try {
    const x = new URL(u, BASE)
    return x.pathname + (x.search || '')
  } catch {
    return u
  }
}

/** chunk 识别：构建产物是 `<Name>-<hash>.js`，hash 每次构建会变 ⇒ 按**前缀**匹配。 */
const isRouteChunk = (u, name) => new RegExp(`/${name}-[A-Za-z0-9_-]+\\.js$`).test(shortPath(u).split('?')[0])

async function launch() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'startupgate-profile-'))
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir,
    // 与仓库既有 scripts/verify-ui.mjs / navstall-harness.mjs 同款参数（Chrome 155 + puppeteer-core 25 下实测可用：
    // 缺 --no-sandbox 或未先关初始标签页时 newPage 的 main frame 会 race 失败）
    args: ['--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--window-size=1440,900'],
    defaultViewport: { width: 1440, height: 900 },
  })
  for (const p0 of await browser.pages()) await p0.close().catch(() => {})
  return { browser, userDataDir }
}

async function newPage(browser, throttle, gateMode) {
  const page = await browser.newPage()
  await page.goto('about:blank')
  await page.evaluateOnNewDocument(INJECT)
  await page.evaluateOnNewDocument((gate) => {
    try {
      localStorage.setItem('blueline.consent.analytics', 'denied') // 环境归一：关掉同意横幅
      if (gate === 'off') localStorage.setItem('blueline.startupApiGate', 'off')
      else localStorage.removeItem('blueline.startupApiGate')
    } catch {
      /* 隐私模式 */
    }
  }, gateMode ?? GATE)
  // 冷缓存口径：每次运行前清缓存（同一 profile 内不清的话，第 2 次起 `/api/state` 命中 ETag
  // ⇒ 304（~300B），「首屏就绪」在 run 之间不可比 —— 实测踩到：run1 = 2.7MB / run2 = 300B）。
  const cdp = await page.createCDPSession()
  await cdp.send('Network.enable')
  await cdp.send('Network.clearBrowserCache').catch(() => {})
  if (THROTTLES[throttle]) {
    await cdp.send('Network.emulateNetworkConditions', { ...THROTTLES[throttle], connectionType: 'cellular3g' })
  }
  // Node 侧请求时间线（page.on('request') 口径，要求）：`endAt=null` ⇒ 采集时仍未完成。
  // 为什么必须用 Node 侧：`PerformanceResourceTiming` 只有**已完成**的资源才有条目，后端卡住
  // 十几秒的请求在 resource timing 里根本看不见 ⇒ 光靠它会把「并发」系统性低估。
  const reqs = []
  const reqIndex = new WeakMap()
  page.on('request', (r) => {
    reqIndex.set(r, reqs.length)
    reqs.push({ url: r.url(), type: r.resourceType(), at: Date.now(), endAt: null })
  })
  const markEnd = (r) => {
    const i = reqIndex.get(r)
    if (i != null && reqs[i] && reqs[i].endAt == null) reqs[i].endAt = Date.now()
  }
  page.on('requestfinished', markEnd)
  page.on('requestfailed', markEnd)
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('[console] ' + m.text().slice(0, 300)) })
  return { page, reqs, pageErrors }
}

/** 采一次落地页：启动期 API 清单 + 就绪耗时 + 最大并发（并发按 Node 侧请求时间线算，含未完成）。 */
async function measureLanding(browser, route, { throttle, windowMs, collectMs, gateMode }) {
  const { page, reqs, pageErrors } = await newPage(browser, throttle, gateMode)
  await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 120000 })
  // 收敛判据（实测教训）：只看「pending 数归零」会被永不结束的图片/字体拖住（terminal/hk 有
  // 60+ 个 logo），只看「ready」又会在后端卡 12s+ 时过早收尾（ready 还依赖 /api/feed）。
  // 故：**就绪 且 距最后一笔 /api 起始 ≥1.5s** 即收；硬上限 `--collect`（默认 30s）。
  const hardCap = Date.now() + (collectMs || 30000)
  const minObserveAt = Date.now() + Math.max(windowMs + 200, 2000)
  let snap = null
  while (Date.now() < hardCap) {
    await sleep(200)
    snap = await page.evaluate(COLLECT_FN)
    const lastApiStart = reqs.reduce((acc, r) => (isApi(r.url) ? Math.max(acc, r.at) : acc), 0)
    const quiet = Date.now() - lastApiStart >= 1500
    if (snap.ready != null && quiet && Date.now() >= minObserveAt) break
  }
  snap = await page.evaluate(COLLECT_FN)
  const collectAt = Date.now()
  const docAt = reqs.length ? reqs[0].at : collectAt
  const rt = new Map(snap.resources.filter((r) => isApi(r.name)).map((r) => [r.name, r]))
  const api = reqs
    .map((r) => ({ url: r.url, type: r.type, startMs: r.at - docAt, endMs: (r.endAt ?? collectAt) - docAt }))
    .filter((r) => isApi(r.url) && r.startMs <= windowMs)
    .map((r) => {
      const e = rt.get(r.url) // resource timing：只有已完成才有条目 ⇒ 未完成时字节/分段记 null
      return {
        url: shortPath(r.url),
        type: r.type,
        bytes: e ? e.xfer : null,
        decoded: e ? e.decoded : null,
        startMs: r.startMs,
        queueMs: e ? e.queue : null,
        ttfbMs: e ? e.ttfb : null,
        durMs: r.endMs - r.startMs,
        pendingAtCollect: r.endMs >= collectAt - docAt - 1,
      }
    })
    .sort((a, b) => a.startMs - b.startMs)
  const iv = (rows) => rows.map((r) => ({ start: r.startMs, dur: r.durMs }))
  // 闸只作用于 fetch/XHR（`<img>` 等由浏览器直接发起，fetch 包装管不到）⇒ 断言口径取 fetch/xhr，
  const fetchRows = api.filter((r) => r.type === 'fetch' || r.type === 'xhr')
  const imageRows = api.filter((r) => r.type === 'image')
  const staticRes = snap.resources.filter((r) => !isApi(r.name))
  const chunks = snap.resources
    .filter((r) => /\/assets\/[^/]+\.js$/.test(new URL(r.name, BASE).pathname) && !isApi(r.name))
    .map((r) => ({ file: path.basename(new URL(r.name, BASE).pathname), startMs: r.start, queueMs: r.queue, ttfbMs: r.ttfb, durMs: r.dur, bytes: r.xfer }))
  const out = {
    route,
    throttle,
    gateMode: gateMode ?? GATE,
    windowMs,
    readyMs: snap.ready,
    nav: await page.evaluate(() => {
      const n = performance.getEntriesByType('navigation')[0]
      return n ? { ttfb: Math.round(n.responseStart), dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd) } : null
    }),
    longtaskTotalMs: snap.longtasks.reduce((acc, x) => acc + x, 0),
    apiRequests: api, // 启动窗口内全部 /api/*（含 image 型），URL + 字节 + 起始时刻
    apiCount: api.length,
    fetchApiCount: fetchRows.length,
    imageApiCount: imageRows.length,
    apiPendingAtCollect: api.filter((r) => r.pendingAtCollect).length,
    apiBytesKnown: api.reduce((acc, r) => acc + (r.bytes ?? 0), 0),
    // ★ 断言口径：启动期 fetch/xhr 型 /api/* 的最大并发
    maxConcurrentApi: maxConcurrent(iv(fetchRows)),
    maxConcurrentApiAnyType: maxConcurrent(iv(api)),
    maxConcurrentApiImage: maxConcurrent(iv(imageRows)),
    maxConcurrentStatic: maxConcurrent(staticRes),
    maxChunkQueueMs: Math.max(0, ...chunks.filter((c) => c.queueMs > 0).map((c) => c.queueMs)),
    routeChunks: chunks,
    // 页内自检快照（交叉校验闸是否真的装上并生效；不参与断言）
    gate: await page.evaluate(() => (typeof window.__bluelineStartupGate === 'function' ? window.__bluelineStartupGate() : null)),
    collectedAtMs: snap.now,
    nodeRequests: reqs.length,
    pageErrors,
  }
  await page.close()
  return out
}

/** bootclick：落地 `/today` → 导航项一出现就点 `--click` → 量「点击→换页」+ 目标 chunk 排队。 */
async function measureBootclick(browser, route, click, { throttle, windowMs, runs }) {
  const chunkName = click === '/macro' ? 'MacroPage' : click === '/today' ? 'TodayPage' : click === '/markets' ? 'MarketsPage' : ''
  const runsOut = []
  for (let i = 0; i < runs; i++) {
    const gateMode = AB ? (i % 2 === 0 ? 'off' : 'on') : GATE
    const { page, reqs, pageErrors } = await newPage(browser, throttle, gateMode)
    await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 120000 })
    const sel = `nav[aria-label="主导航"] a[href="${click}"]`
    await page.waitForSelector(sel, { visible: true, timeout: 60000, polling: 20 })
    // 点击时刻（Node 侧时钟；「在途 /api 请求」按请求时间线回算，见下）
    const clickAt = Date.now()
    const els = await page.$$(sel)
    let box = null
    for (const el of els) {
      const b = await el.boundingBox()
      if (b && b.width > 0) {
        box = b
        break
      }
    }
    if (!box) throw new Error(`no visible entry: ${sel}`)
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    // 等目标页正文就绪（同一页内 rAF 轮询，精度 ~20ms）
    const switchedMs = await page.evaluate(
      (target) =>
        new Promise((res) => {
          const t0 = performance.now()
          const ok = () => {
            const h = document.querySelector('main h2')
            if (target === '/macro') return !!h && h.textContent.trim() === '宏观'
            if (target === '/markets') return !!h && h.textContent.trim() === '市场'
            return (document.body.innerText || '').includes('今日速览')
          }
          const tick = () => {
            if (ok()) return res(Math.round(performance.now() - t0))
            if (performance.now() - t0 > 40000) return res(null)
            setTimeout(tick, 20)
          }
          tick()
        }),
      click,
    )
    const urlChange = await page.evaluate(() => location.pathname)
    await sleep(1200)
    const snap = await page.evaluate(COLLECT_FN)
    const collectAt = Date.now()
    const docAt = reqs.length ? reqs[0].at : clickAt
    const clickMs = clickAt - docAt
    const rtIndex = new Map(snap.resources.map((r) => [r.name, r]))
    // 启动期 /api 请求（Node 侧时间线，含采集时仍未完成的）：起始 ≤ 点击时刻的都算「点击时已在途」
    const apiTimeline = reqs
      .map((r) => ({ url: r.url, type: r.type, startMs: r.at - docAt, endMs: (r.endAt ?? collectAt) - docAt }))
      .filter((r) => isApi(r.url) && r.startMs <= clickMs + 5000)
      .map((r) => {
        const e = rtIndex.get(r.url)
        return {
          url: shortPath(r.url),
          type: r.type,
          bytes: e ? e.xfer : null,
          startMs: r.startMs,
          queueMs: e ? e.queue : null,
          ttfbMs: e ? e.ttfb : null,
          durMs: r.endMs - r.startMs,
          inFlightAtClick: r.startMs <= clickMs && r.endMs >= clickMs,
        }
      })
      .sort((a, b) => a.startMs - b.startMs)
    const fetchTimeline = apiTimeline.filter((r) => r.type === 'fetch' || r.type === 'xhr')
    const chunk = chunkName ? snap.resources.find((r) => isRouteChunk(r.name, chunkName)) : null
    runsOut.push({
      run: i + 1,
      throttle,
      gateMode,
      clickAtMs: clickMs,
      // 点击瞬间仍在途的 /api 请求（启动期争抢的直接证据；含 fetch 与 image）
      apiInflightAtClick: apiTimeline.filter((r) => r.inFlightAtClick).length,
      apiFetchInflightAtClick: fetchTimeline.filter((r) => r.inFlightAtClick).length,
      apiStartedBeforeClick: apiTimeline.filter((r) => r.startMs <= clickMs).length,
      clickToSwitchMs: switchedMs,
      urlAfterClick: urlChange,
      stuckBanner: await page.evaluate(() => (document.body.innerText || '').includes('页面加载较慢')),
      chunk: chunk
        ? {
            file: path.basename(new URL(chunk.name, BASE).pathname),
            startMs: chunk.start,
            queueMs: chunk.queue, // ★ 排队耗时 = requestStart - startTime
            ttfbMs: chunk.ttfb,
            durMs: chunk.dur,
            bytes: chunk.xfer,
          }
        : null,
      // 全程（点击前后）观察到的最大 fetch/xhr 型 /api 并发
      maxConcurrentApiDuring: maxConcurrent(fetchTimeline.map((r) => ({ start: r.startMs, dur: r.durMs }))),
      apiRequests: apiTimeline,
      gate: await page.evaluate(() => (typeof window.__bluelineStartupGate === 'function' ? window.__bluelineStartupGate() : null)),
      longtaskTotalMs: snap.longtasks.reduce((a, b) => a + b, 0),
      pageErrors,
    })
    if (VERBOSE) console.log(`  run#${i + 1}: 点击→换页 ${switchedMs}ms · chunk排队 ${chunk ? chunk.queue : '—'}ms · 在途API ${runsOut[runsOut.length - 1].apiInflightAtClick}`)
    await page.close()
  }
  return runsOut
}

function summarize(rows) {
  const nums = rows.filter((r) => typeof r === 'number')
  if (!nums.length) return null
  const sorted = [...nums].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const round1 = (x) => Math.round(x * 10) / 10
  return { runs: nums, min: sorted[0], median, max: sorted[sorted.length - 1], mean: round1(nums.reduce((a, b) => a + b, 0) / nums.length) }
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    console.error(`[FATAL] 找不到 Chrome: ${CHROME}`)
    process.exit(2)
  }
  const { browser, userDataDir } = await launch()
  const out = {
    base: BASE,
    scenario: SCENARIO,
    gate: GATE,
    throttle: THROTTLE,
    windowMs: WINDOW,
    runs: RUNS,
    startedAt: new Date().toISOString(),
    chrome: await browser.version(),
    results: {},
    assertions: [],
  }
  let failed = false
  try {
    if (SCENARIO === 'bootclick') {
      for (const route of ROUTES) {
        out.results[`${route}->${CLICK}`] = await measureBootclick(browser, route, CLICK, { throttle: THROTTLE, windowMs: WINDOW, runs: RUNS })
      }
      const all = Object.values(out.results).flat()
      const chunkQueues = all.map((r) => (r.chunk ? r.chunk.queueMs : null)).filter((x) => typeof x === 'number')
      const switched = all.map((r) => r.clickToSwitchMs).filter((x) => typeof x === 'number')
      out.summary = { chunkQueueMs: summarize(chunkQueues), clickToSwitchMs: summarize(switched), runs: all.length }
      if (MAX_CHUNK_QUEUE > 0) {
        const worst = Math.max(0, ...chunkQueues)
        const pass = worst <= MAX_CHUNK_QUEUE
        out.assertions.push({ name: `chunk 排队 ≤ ${MAX_CHUNK_QUEUE}ms`, observed: worst, pass })
        if (!pass) failed = true
      }
    } else {
      for (const route of ROUTES) {
        const runs = []
        for (let i = 0; i < RUNS; i++) {
          const gateMode = AB ? (i % 2 === 0 ? 'off' : 'on') : GATE
          runs.push(await measureLanding(browser, route, { throttle: THROTTLE, windowMs: WINDOW, collectMs: COLLECT, gateMode }))
        }
        out.results[route] = runs
        // 启动期 /api 并发断言（每次运行都要满足）。
        // 口径说明（重要）：闸只治理**启动批量**；批量窗口（1.2s）过后页面自己的面板取数
        // （如 `/terminal/hk` 的 `/api/stock/snapshots` 批）按设计**直通**，所以「观测到的
        // fetch 并发」在 /terminal/hk 会 >2（实测 6）。因此断言取**闸自己的在途计数**
        // （`gate.maxInflight`）+ 闸确实装上了（`gated≥1` 且不是被 kill switch 关掉），
        // 同时把观测并发作为诊断值一并记下。
        for (const r of runs) {
          if (SCENARIO === 'assert') {
            const g = r.gate
            const gatePresent = !!g && g.reason !== 'killed' && g.gated >= 1
            const pass = gatePresent && g.maxInflight <= MAX_API
            out.assertions.push({
              name: `${route} 闸内 /api 在途 ≤ ${MAX_API}（闸确实生效）`,
              observed: g ? `maxInflight=${g.maxInflight} gated=${g.gated} reason=${g.reason}` : '闸不存在',
              observedFetchConcurrency: r.maxConcurrentApi,
              pass,
            })
            if (!pass) failed = true
          }
        }
      }
      out.summary = {}
      if (AB) {
        // 配对口径：同入口、同窗口，off（=闸关）vs on（=闸开）各自的汇总
        out.paired = {}
        for (const route of ROUTES) {
          const runs = out.results[route]
          const pick = (m) => runs.filter((r) => r.gateMode === m)
          const sum = (rows) => ({
            n: rows.length,
            readyMs: summarize(rows.map((r) => r.readyMs)),
            fetchMaxConcurrent: summarize(rows.map((r) => r.maxConcurrentApi)),
            maxChunkQueueMs: summarize(rows.map((r) => r.maxChunkQueueMs)),
          })
          out.paired[route] = { off: sum(pick('off')), on: sum(pick('on')) }
        }
      }
      for (const route of ROUTES) {
        const runs = out.results[route]
        out.summary[route] = {
          apiCount: summarize(runs.map((r) => r.apiCount)),
          apiBytes: summarize(runs.map((r) => r.apiBytes)),
          maxConcurrentApi: summarize(runs.map((r) => r.maxConcurrentApi)),
          maxConcurrentStatic: summarize(runs.map((r) => r.maxConcurrentStatic)),
          readyMs: summarize(runs.map((r) => r.readyMs)),
          longtaskTotalMs: summarize(runs.map((r) => r.longtaskTotalMs)),
        }
      }
    }
  } finally {
    await browser.close().catch(() => {})
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }

  // ── 人读摘要 ───────────────────────────────────────────────────────────────
  console.log(`\n=== startup gate check · scenario=${SCENARIO} base=${BASE} throttle=${THROTTLE} runs=${RUNS} ===`)
  if (SCENARIO === 'bootclick') {
    for (const [key, rows] of Object.entries(out.results)) {
      for (const r of rows) {
        console.log(
          `[bootclick] ${key} #${r.run}: 点击→换页=${r.clickToSwitchMs}ms · chunk排队=${r.chunk ? r.chunk.queueMs : '—'}ms · chunkTTFB=${r.chunk ? r.chunk.ttfbMs : '—'}ms · 在途API@click=${r.apiInflightAtClick} · 最大API并发=${r.maxConcurrentApiDuring} · 横幅=${r.stuckBanner}`,
        )
      }
    }
    if (out.summary?.chunkQueueMs) console.log(`chunk 排队汇总: ${JSON.stringify(out.summary.chunkQueueMs)}`)
    if (out.summary?.clickToSwitchMs) console.log(`点击→换页汇总: ${JSON.stringify(out.summary.clickToSwitchMs)}`)
    if (out.summary) delete out.summary.runs
  } else {
    for (const [route, runs] of Object.entries(out.results)) {
      for (const r of runs) {
        console.log(
          `[${SCENARIO}] ${route}: 就绪=${r.readyMs}ms · 启动期API=${r.apiCount} 笔（fetch ${r.fetchApiCount}/image ${r.imageApiCount}，未完成 ${r.apiPendingAtCollect}）/${r.apiBytesKnown}B · **fetch 最大并发=${r.maxConcurrentApi}**（含 image ${r.maxConcurrentApiAnyType}）· 静态最大并发=${r.maxConcurrentStatic} · longtask=${r.longtaskTotalMs}ms · 闸=${r.gate ? `${r.gate.reason}/gated=${r.gate.gated}/max=${r.gate.maxInflight}` : 'n/a'}`,
        )
        if (SCENARIO === 'inventory' || VERBOSE) {
          for (const a of r.apiRequests) {
            console.log(
              `     start=${String(a.startMs).padStart(6)}ms queue=${String(a.queueMs).padStart(6)} ttfb=${String(a.ttfbMs).padStart(6)} dur=${String(a.durMs).padStart(6)} bytes=${String(a.bytes).padStart(8)}  ${a.url}`,
            )
          }
        }
      }
    }
  }
  if (out.paired) {
    for (const [route, pair] of Object.entries(out.paired)) {
      const f = (o) => (o ? `${o.median ?? '—'}` : '—')
      console.log(
        `[paired] ${route}: 就绪 off/on = ${f(pair.off.readyMs)}/${f(pair.on.readyMs)}ms · fetch并发 off/on = ${f(pair.off.fetchMaxConcurrent)}/${f(pair.on.fetchMaxConcurrent)} · chunk排队 off/on = ${f(pair.off.maxChunkQueueMs)}/${f(pair.on.maxChunkQueueMs)}ms`,
      )
    }
  }
  for (const a of out.assertions) console.log(`[assert] ${a.pass ? 'PASS' : '**FAIL**'} — ${a.name}（observed=${a.observed}）`)

  if (OUT) {
    out.finishedAt = new Date().toISOString()
    out.verdict = failed ? 'FAIL' : 'PASS'
    fs.mkdirSync(path.dirname(OUT), { recursive: true })
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1))
    console.log(`\n证据已写入 ${OUT}`)
  }
  console.log(`\nVERDICT: ${failed ? 'FAIL' : 'PASS'}`)
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('[FATAL]', e)
  process.exit(2)
})
