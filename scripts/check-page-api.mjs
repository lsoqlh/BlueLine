#!/usr/bin/env node
// ci-exempt: 需本机 8787 API、已构建 dist 与 Chrome，离线 CI 不具备
/****
 *
 * 目的：把「/today、/forecast、/story/:id 不再拉 15MB /api/state」变成**可重复的机检**，
 * 而不是一次性人眼。做法：
 * ① 起一个 Caddy 同构的静态服务（dist + /prerendered 直出 + /api 反代 + SPA 回退）；
 * ② 用 puppeteer-core 复用系统 Chrome，逐页记录 `/api/*` 请求与 PerformanceResourceTiming；
 * ③ 判据：scoped 页 `/api/state` 计数必须 = 0；首个内容出现 < `--max-ready`（默认 3000ms）；
 * 页面无 pageerror / console error；`/story/*` 不得落到「未找到该故事」。
 *
 * 用法：
 * node scripts/check-page-api.mjs # 需 8787 后端 + dist 已 build
 * node scripts/check-page-api.mjs --base=http://127.0.0.1:8796 --port=8799
 * node scripts/check-page-api.mjs --json
 *
 * 退出码：0 全绿；1 有红项；2 环境错误（dist/后端/Chrome 不可用）。
 * 说明：本脚本只测量，不改数据；`/api/state` 计数来自浏览器请求日志，不是推断。 */
import http from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = path.resolve(import.meta.dirname, '..')
const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v = '1'] = a.replace(/^--/, '').split('=')
    return [k, v]
  }),
)
const BASE = String(args.get('base') || 'http://127.0.0.1:8787').replace(/\/$/, '')
const DIST = path.resolve(ROOT, String(args.get('dist') || 'dist'))
const PORT = Number(args.get('port') || 8799)
const MAX_READY = Number(args.get('max-ready') || 3000)
const JSON_OUT = args.has('json')
/** 逗号分隔的路由 name 过滤（如 --only=terminal-list,terminal-stock）；空=全部。 */
const ONLY = String(args.get('only') || '').split(',').map((x) => x.trim()).filter(Boolean)

const CHROME = process.env.BL_UI_CHROME
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  || '/usr/bin/google-chrome'

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.map': 'application/json',
}

function startStatic() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const p = decodeURIComponent(url.pathname)

    if (p.startsWith('/api/')) {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const headers = { ...req.headers }
      delete headers.host
      const upstream = await fetch(BASE + req.url, {
        method: req.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      })
      const out = {}
      for (const [k, v] of upstream.headers) {
        if (k === 'content-encoding' || k === 'content-length' || k === 'transfer-encoding') continue
        out[k] = v
      }
      const buf = Buffer.from(await upstream.arrayBuffer())
      out['content-length'] = String(buf.length)
      res.writeHead(upstream.status, out)
      res.end(buf)
      return
    }

    let file = null
    const story = p.match(/^\/story\/(.+)$/)
    const event = p.match(/^\/event\/(.+)$/)
    if (story) {
      const f = path.join(DIST, 'prerendered', `story-${story[1]}.html`)
      if (existsSync(f)) file = f
    } else if (event) {
      const f = path.join(DIST, 'prerendered', `event-${event[1]}.html`)
      if (existsSync(f)) file = f
    } else if (p === '/news' || p === '/news/') {
      file = path.join(DIST, 'news.html')
    } else {
      const f = path.join(DIST, p)
      if (existsSync(f) && statSync(f).isFile()) file = f
    }
    if (!file) file = path.join(DIST, 'index.html')

    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' })
    createReadStream(file).pipe(res)
  })
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)))
}

const ROUTES = [
  { path: '/', name: 'home', scoped: true, ready: () => document.querySelectorAll('a[href^="/story/"]').length >= 10 },
  // 首屏判据 = **第一块主预测已出现**，不等 RegimeBoard/SectorBoard（它们在 hero 之后、
  // 且 /api/sectors 冷启 2s+）。评估口径是「打开先看到预测」，不是「所有模块都加载完」。
  { path: '/today', name: 'today', scoped: true, ready: () => {
    const feed = document.querySelector('[data-block="today-feed"]')
    if (!feed) return false
    if (feed.querySelectorAll('li[data-event-id]').length > 0) return true
    const t = document.body.innerText || ''
    return t.includes('过去 48 小时暂无收录的新进展') || t.includes('近 48 小时进展暂时读取失败')
  } },
  { path: '/forecast', name: 'forecast', scoped: true, ready: () => {
    const h = document.querySelector('main h1')
    return !!h && h.textContent.trim() === '预测记录'
  } },
  { path: '/story/commodity-SPOT-CU', name: 'story-topic', scoped: true, ready: () => /事件时间线/.test(document.body.innerText || '') },
  { path: '/event/srv-commodity-SPOT-CU-1792277401407-348', name: 'event', scoped: true, ready: () => !!document.querySelector('h1') },
  { path: '/watchlist', name: 'watchlist', scoped: true, ready: () => /关注的专题/.test(document.body.innerText || '') },
  { path: '/story/stock-0005-hk', name: 'story-stock', scoped: true, ready: () => {
    const t = document.body.innerText || ''
    return /时间线|个股/.test(t) && !/未找到该故事/.test(t)
  } },
  // T 工位：四栏终端改走 /api/view/*（列表 lite / 选中股 story 视图）。
  // ready 锚点由 StockTerminal 在「目标视图已水合、四栏内容可渲染」时置 `data-terminal-ready`；
  // 列表页会自动 replace 到第一只股票的深链，因此两者都应零 `/api/state`、且 ready 是**内容**就绪。
  { path: '/terminal/hk', name: 'terminal-list', scoped: true, ready: () => !!document.querySelector('[data-terminal-ready]') },
  { path: '/terminal/commodity?ref=SPOT-CU', name: 'terminal-commodity', scoped: true, ready: () => !!document.querySelector('section[aria-label="大宗商品"]') },
  { path: '/terminal/hk/stock/0005.HK', name: 'terminal-stock', scoped: true, ready: () => {
    if (!document.querySelector('[data-terminal-ready]')) return false
    const t = document.body.innerText || ''
    return /0005\.HK/.test(t) && /预测|事件线/.test(t)
  } },
]

async function main() {
  if (!existsSync(path.join(DIST, 'index.html'))) {
    console.error(`dist 不存在：${DIST}（先 npm run build）`)
    process.exit(2)
  }
  try {
    const ping = await fetch(`${BASE}/api/live`)
    if (!ping.ok) throw new Error(`HTTP ${ping.status}`)
  } catch (e) {
    console.error(`后端不可达：${BASE}/api/live（${e.message}）`)
    process.exit(2)
  }

  let puppeteer
  try {
    ;({ default: puppeteer } = await import('puppeteer-core'))
  } catch {
    console.error('缺 puppeteer-core（devDependency）')
    process.exit(2)
  }
  if (!existsSync(CHROME)) {
    console.error(`找不到 Chrome：${CHROME}（用 BL_UI_CHROME 指定）`)
    process.exit(2)
  }

  const server = await startStatic()
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const routes = ONLY.length ? ROUTES.filter((r) => ONLY.includes(r.name)) : ROUTES
  const results = []
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  for (const route of routes) {
    const page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 800 })
    const reqs = []
    const errors = []
    page.on('request', (r) => { if (r.url().includes('/api/')) reqs.push(r.url().replace(`http://127.0.0.1:${PORT}`, '')) })
    page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)) })

    const t0 = Date.now()
    let readyMs = null
    try {
      await page.goto(`http://127.0.0.1:${PORT}${route.path}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      while (Date.now() - t0 < 60_000) {
        if (await page.evaluate(route.ready).catch(() => false)) { readyMs = Date.now() - t0; break }
        await sleep(100)
      }
      const perf = await page.evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0]
        const res = performance.getEntriesByType('resource')
        return {
          docBytes: nav?.decodedBodySize ?? null,
          totalTransfer: res.reduce((s, r) => s + (r.transferSize || 0), 0),
          stateDecoded: res.filter((r) => r.name.includes('/api/state')).reduce((s, r) => s + (r.decodedBodySize || 0), 0),
          viewCalls: [...new Set(res.filter((r) => r.name.includes('/api/view/')).map((r) => r.name.replace(location.origin, '')))],
        }
      })
      const stateCalls = reqs.filter((u) => u.startsWith('/api/state'))
      const text = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 120))
      results.push({
        ...route,
        readyMs,
        stateCalls: stateCalls.length,
        api: [...new Set(reqs)],
        ...perf,
        errors: errors.slice(0, 3),
        sample: text,
        pass: readyMs != null && readyMs <= MAX_READY && stateCalls.length === 0 && errors.length === 0,
      })
    } catch (e) {
      results.push({ ...route, readyMs, stateCalls: 0, errors: [String(e).slice(0, 200)], pass: false })
    }
    await page.close()
  }

  await browser.close()
  server.close()

  const failed = results.filter((r) => !r.pass)
  if (JSON_OUT) {
    console.log(JSON.stringify({ base: BASE, maxReady: MAX_READY, results, failed: failed.map((r) => r.name) }, null, 2))
  } else {
    for (const r of results) {
      const flag = r.pass ? 'PASS' : 'FAIL'
      console.log(`${flag} ${r.name.padEnd(12)} ready=${r.readyMs ?? '-'}ms state=${r.stateCalls} api=${r.api.join(',') || '-'}`)
      if (!r.pass) console.log(`      errors=${JSON.stringify(r.errors)} sample=${r.sample || ''}`)
    }
    console.log(`\n${results.length - failed.length}/${results.length} PASS`)
  }
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(2)
})
