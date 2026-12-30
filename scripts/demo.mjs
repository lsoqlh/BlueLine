// npm run demo — both existing React entries, backed only by generated data.
// No server/* runtime imports: the normal server dependency tree loads server/.env.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { demoData } from './demo-data.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const htmlType = 'text/html; charset=utf-8'
const mime = {
  '.html': htmlType, '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
  '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml',
}

const banner = `<aside data-demo role="note"><strong>离线演示</strong>
  <span>专题、来源、预测与复盘均为虚构</span>
  <a href="/event/demo-harbor-29">查看更正示例</a></aside>`
const demoCss = `
[data-demo]{background:#173454;color:#f4f8fc;display:flex;align-items:center;justify-content:center;gap:0 12px;flex-wrap:wrap;padding:6px 10px;font:13px/22px system-ui,sans-serif}
[data-demo] a{color:inherit;text-decoration:underline;text-underline-offset:3px}
@media(min-width:768px){#root [data-shell=terminal]{height:calc(100dvh - 34px);min-height:calc(100dvh - 34px)}}
.demo-article{max-width:42em;margin:4em auto;padding:0 1em;color:#162939;font:17px/1.8 system-ui,sans-serif}
.demo-article h1{font-size:1.5em;line-height:1.4}
`

// Page-local preferences only. Never read or write a pre-existing browser account.
const storage = `
function memoryStore() {
  const values = new Map()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    clear: () => values.clear()
  }
}
globalThis.demoLocal = memoryStore()
globalThis.demoSession = memoryStore()
`

async function buildAssets() {
  const result = await build({
    root, configFile: false, envDir: false, envPrefix: [], publicDir: false, logLevel: 'error',
    define: { localStorage: 'globalThis.demoLocal', sessionStorage: 'globalThis.demoSession' },
    resolve: {
      alias: [
        // Retain search in both headers without mounting account and feedback forms.
        { find: /^@\/modules\/present\/components\/(GlobalTools|HeaderActions)$/, replacement: resolve(root, 'src/modules/present/components/SearchButton.tsx') },
        { find: '@', replacement: resolve(root, 'src') },
      ],
    },
    plugins: [react(), {
      name: 'demo-disable-tracking',
      enforce: 'pre',
      resolveId(id) {
        if (/\/(AnalyticsTracker|ConsentBanner|IslandAnalytics)$/.test(id)) return '\0demo-disabled'
      },
      load(id) {
        if (id === '\0demo-disabled') return 'export default function Disabled() { return null }'
      },
    }],
    build: {
      write: false,
      rollupOptions: { input: [resolve(root, 'index.html'), resolve(root, 'news.html')] },
    },
  })
  const assets = new Map([['/demo.css', demoCss], ['/demo-storage.js', storage]])
  for (const entry of result.output) {
    let content = entry.type === 'chunk' ? entry.code : entry.source
    if (entry.fileName.endsWith('.html')) {
      content = String(content).replace('<body>', `<body><link rel="stylesheet" href="/demo.css"><script src="/demo-storage.js"></script>${banner}`)
    }
    assets.set('/' + entry.fileName, content)
  }
  return assets
}

// Only fixture values are interpolated. No URL, query, header or request body is rendered.
function articleHtml({ event, source }) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>演示原文 · ${event.title}</title><link rel="stylesheet" href="/demo.css"></head>
    <body>${banner}<article class="demo-article"><a href="/">Blue Line · 专题总览</a>
    <h1>${event.title}</h1><p>${source.name} · ${event.date.slice(0, 10)}</p>
    <p>${event.summary}</p>${event.hasCorrection ? `<p><strong>后续更正</strong>　${event.correction}</p>` : ''}
    <a href="/event/${event.id}">返回事件与证据</a></article></body></html>`
}

function readApi({ pathname, searchParams: params }, data) {
  const { stories, sources, generatedAt, ledgerTotals } = data
  const integer = (key, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    Math.trunc(Math.max(min, Math.min(max, Number(params.get(key)) || fallback)))
  const limit = integer('limit', 20, 1, 200)
  const offset = integer('offset')
  if (pathname === '/api/macro/calendar') return data.calendar(integer('days', 7, 1, 30))
  if (pathname === '/api/live') return { ok: true, version: { startedAt: Date.parse(generatedAt) } }
  if (pathname === '/api/health') return { ok: true, configured: false, demo: true, productMode: { mode: 'macro' }, stateSize: { defaultVariant: 'full' } }
  if (pathname === '/api/stories/overview') {
    const category = params.get('category') || 'all'
    const sorted = data.overview.filter(s => category === 'all' || category === s.category)
    const recent = params.get('sort') === 'recent'
    sorted.sort((a, b) => (!recent && b.weekCount - a.weekCount) || b.latestEventDate.localeCompare(a.latestEventDate))
    const page = sorted.slice(offset, offset + limit)
    return {
      generatedAt, latestCollectedAt: generatedAt, window: data.window, stories: page, sort: [recent ? 'recent' : 'week'],
      totals: { stories: stories.length, active: stories.length, matched: sorted.length, displayed: page.length, limit, offset, byCategory: data.byCategory },
    }
  }
  if (pathname === '/api/feed') {
    const window = params.get('window')
    const hours = window === '7d' ? 168 : window === '72h' ? 72 : 48
    const since = new Date(Date.parse(generatedAt) - hours * 3600_000).toISOString()
    const filtered = data.feed.filter(x => x.event.date >= since)
    const index = integer('cursor')
    const items = filtered.slice(index, index + limit)
    const next = index + items.length
    return { generatedAt, window: { since, until: generatedAt }, items, total: filtered.length, nextCursor: next < filtered.length ? String(next) : null }
  }
  if (pathname === '/api/v2/search') {
    const q = (params.get('q') ?? '').trim().toLowerCase()
    const hits = [
      ...stories.map(({ events, ...s }) => ({ ...s, type: 'story', pendingForecastCount: s.forecast.events.length })),
      ...data.feed.map(({ event, anchors }) => ({ ...event, type: 'event', storyId: anchors[0].storyId, storyTitle: anchors[0].title })),
    ].filter(x => q && (x.title + (x.summary || x.dek)).toLowerCase().includes(q))
    const next = offset + limit
    return { items: hits.slice(offset, next), collected: hits.length, nextOffset: next < hits.length ? next : null }
  }
  const snapshot = /^\/api\/story\/([^/]+)\/events$/.exec(pathname)
  if (snapshot) {
    const story = data.byId.get(snapshot[1])
    if (!story) return null
    const { id, events, eventTotal, eventRevision, sourceTotal, firstEventDate, lastEventDate } = story
    return { id, events, eventTotal, eventRevision, sourceTotal, firstEventDate, lastEventDate, sources }
  }
  if (pathname.startsWith('/api/event/')) return data.detail(pathname.slice('/api/event/'.length))
  const view = /^\/api\/view\/(lite|today|ledger|story\/([^/]+))$/.exec(pathname)
  if (view || pathname === '/api/state') {
    const target = view?.[2]
    if (target && !data.byId.has(target)) return null
    const rows = stories.map(s => !view || s.id === target ? s : { ...s, events: [], eventsTruncated: true })
    return { stories: rows, sources, meta: { generatedAt, ledgerTotals } }
  }
  return null
}

export async function startDemo() {
  const assets = await buildAssets()
  let url, data
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const send = (code, type, body) => {
      res.writeHead(code, { 'Content-Type': type })
      res.end(body)
    }
    const json = (code, payload) => send(code, 'application/json; charset=utf-8', JSON.stringify(payload))
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: 'Read-only demo' })
    if ('http://' + req.headers.host !== url) return json(403, { error: 'Loopback only' })
    const parsed = URL.parse(req.url, url)
    if (parsed?.origin !== url) return json(400, { error: 'Invalid request' })
    const path = parsed.pathname
    if (path === '/api/v2/stream') return send(204, 'text/event-stream', '')
    if (path.startsWith('/api/')) {
      const payload = readApi(parsed, data)
      return payload ? json(200, payload) : json(404, { error: 'Unknown demo resource' })
    }
    if (data.articles.has(path)) return send(200, htmlType, articleHtml(data.articles.get(path)))
    if (assets.has(path)) return send(200, mime[extname(path)] ?? 'application/octet-stream', assets.get(path))
    if (/^\/news\/?$/.test(path)) return send(200, htmlType, assets.get('/news.html'))
    if (/^\/(?:today|feed|forecast|about|methodology|privacy|story\/[\w.-]+|event\/[\w.-]+)?\/?$/.test(path)) {
      return send(200, htmlType, assets.get('/index.html'))
    }
    return json(404, { error: 'Unknown demo page' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = 'http://127.0.0.1:' + server.address().port
  data = demoData(url, Date.now())
  return { url, close: () => new Promise(resolve => server.close(resolve)) }
}

if (import.meta.main) {
  const demo = await startDemo()
  console.log(`Blue Line · 离线演示（全部为虚构数据）\n${demo.url}/\nCtrl+C 退出并清除演示数据。`)
}
