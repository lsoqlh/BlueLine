#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbFile = process.env.BLUE_LINE_DB_FILE
  ? (process.env.BLUE_LINE_DB_FILE.startsWith('/') ? process.env.BLUE_LINE_DB_FILE : join(root, process.env.BLUE_LINE_DB_FILE))
  : join(root, 'server', 'blueline.sqlite')
const backupDir = process.env.BLUE_LINE_BACKUP_DIR ?? join(root, 'backups')
const write = process.argv.includes('--write')
const limit = argNumber('--limit', 80)
const concurrency = Math.max(1, Math.min(8, argNumber('--concurrency', 4)))
const useGdelt = !process.argv.includes('--no-gdelt')

const gnewsResolveCache = new Map()
const articleCache = new Map()
const gdeltCache = new Map()

function argNumber(name, fallback) {
  const idx = process.argv.indexOf(name)
  if (idx < 0) return fallback
  const value = Number(process.argv[idx + 1])
  return Number.isFinite(value) ? value : fallback
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function sqliteJson(sql) {
  const out = execFileSync('sqlite3', ['-json', dbFile, sql], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 }).trim()
  return out ? JSON.parse(out) : []
}

function isGoogleHostedImage(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase()
    return host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com') ||
      host === 'gstatic.com' ||
      host.endsWith('.gstatic.com') ||
      host === 'google.com' ||
      host.endsWith('.google.com')
  } catch {
    return /(^|\/\/|\.)(googleusercontent|gstatic|google)\.com/i.test(url)
  }
}

function usableImage(url) {
  if (!url || typeof url !== 'string') return null
  const u = url.trim()
  if (!/^https:\/\//i.test(u)) return null
  if (isGoogleHostedImage(u)) return null
  if (/^https?:\/\/[^/]+\/.*https?:\/\//i.test(u)) return null
  if (/\b(apple-touch-icon|sprite|placeholder|blank)\b/i.test(u)) return null
  if (/(^|[/?&._-])favicon\d*([/?&._-]|$)/i.test(u)) return null
  if (/(^|[/?&._-])logo([/?&._-]|$)/i.test(u)) return null
  if (/(^|[/?&._-])share\.(png|jpe?g|webp)([?&]|$)/i.test(u)) return null
  if (/(^|[/?&._-])(img-default|default-rfi)([/?&._-]|$)/i.test(u)) return null
  if (/defaultPromoCrop/i.test(u)) return null
  if (/(?:resize,w_|[?&](?:w|width)=)([12]\d{2})(?:\D|$)/i.test(u)) return null
  return u
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
}

async function resolveGoogleNewsUrl(url) {
  if (!url || !url.includes('news.google.com')) return url
  const cached = gnewsResolveCache.get(url)
  if (cached) return cached
  const id = url.split('/articles/')[1]?.split('?')[0]
  if (!id) return url
  let resolved = null
  try {
    const buf = Buffer.from(id.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1')
    const m = buf.match(/https?:\/\/[^\x00-\x1f"'\\]+/)
    if (m && !m[0].includes('google.')) resolved = m[0]
  } catch {
    /* fall through */
  }
  if (!resolved) {
    try {
      const pageUrl = `${url}${url.includes('?') ? '&' : '?'}hl=en-US&gl=US&ceid=US:en`
      const page = await fetchText(pageUrl, 12_000)
      const sig = page.match(/data-n-a-sg="([^"]+)"/)?.[1]
      const ts = page.match(/data-n-a-ts="([^"]+)"/)?.[1]
      if (sig && ts) {
        const req = [
          'garturlreq',
          [
            ['en-US', 'US', ['FINANCE_TOP_INDICES', 'WEB_TEST_1_0_0'], null, null, 1, 1, 'US:en', null, 180, null, null, null, null, null, 0, null, null, [1608992183, 723341000]],
            'en-US', 'US', 1, [2, 3, 4, 8], 1, 0, '655000234', 0, 0, null, 0,
          ],
          id,
          Number(ts),
          sig,
        ]
        const payload = [[['Fbv4je', JSON.stringify(req), null, 'generic']]]
        const res = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: `f.req=${encodeURIComponent(JSON.stringify(payload))}`,
        })
        const text = await res.text()
        const inner = text.match(/garturlres\\",\\"(https?:\/\/[^"\\]+)/)?.[1]
        if (inner) resolved = inner
      }
    } catch {
      /* keep original */
    }
  }
  const final = resolved ?? url
  gnewsResolveCache.set(url, final)
  return final
}

async function fetchText(url, timeoutMs = 12_000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

function extractImages(html, baseUrl) {
  const out = []
  const patterns = [
    /<meta[^>]+property=["']og:image(?::url)?["'][^>]+content=["']([^"']+)/gi,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)/gi,
    /<meta[^>]+itemprop=["']image["'][^>]+content=["']([^"']+)/gi,
    /<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)/gi,
  ]
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) out.push(match[1])
  }
  for (const match of html.matchAll(/"image"\s*:\s*(?:"([^"]+)"|\[\s*"([^"]+)")/gi)) {
    out.push(match[1] ?? match[2])
  }
  return out
    .map((raw) => {
      try {
        return usableImage(new URL(decodeEntities(raw).trim(), baseUrl).toString())
      } catch {
        return usableImage(decodeEntities(raw).trim())
      }
    })
    .filter(Boolean)
}

async function imageFromArticle(url) {
  const resolved = await resolveGoogleNewsUrl(url)
  const cached = articleCache.get(resolved)
  if (cached !== undefined) return cached
  try {
    const html = await fetchText(resolved)
    const image = extractImages(html, resolved)[0] ?? null
    articleCache.set(resolved, image)
    return image
  } catch {
    articleCache.set(resolved, null)
    return null
  }
}

function dayWindow(date) {
  const t = +new Date(date)
  if (!Number.isFinite(t)) return {}
  const start = new Date(t - 3 * 86_400_000)
  const end = new Date(t + 4 * 86_400_000)
  const fmt = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  return { startdatetime: fmt(start), enddatetime: fmt(end) }
}

async function imageFromGdelt(event, story) {
  if (!useGdelt) return null
  const key = `${event.date}|${event.title}`
  if (gdeltCache.has(key)) return gdeltCache.get(key)
  try {
    const terms = String(event.title ?? story.title ?? '')
      .replace(/[“”"'’‘,，。:：;；!?！？()[\]{}]/g, ' ')
      .split(/\s+/)
      .filter((s) => s.length > 1)
      .slice(0, 10)
      .join(' ')
    if (!terms) return null
    const params = new URLSearchParams({
      query: terms,
      mode: 'ArtList',
      format: 'json',
      maxrecords: '10',
      sort: 'HybridRel',
      ...dayWindow(event.date),
    })
    const res = await fetch(`https://api.gdeltproject.org/api/v2/doc/doc?${params}`, {
      headers: { 'User-Agent': 'blueline-image-backfill/1.0' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const image = (body?.articles ?? []).map((a) => usableImage(a.socialimage)).find(Boolean) ?? null
    gdeltCache.set(key, image)
    return image
  } catch {
    gdeltCache.set(key, null)
    return null
  }
}

function latestImage(story) {
  return [...(story.events ?? [])]
    .sort((a, b) => (+new Date(b.date) || 0) - (+new Date(a.date) || 0))
    .find((e) => usableImage(e.imageUrl))?.imageUrl
}

if (!existsSync(dbFile)) {
  console.error(`SQLite file not found: ${dbFile}`)
  process.exit(1)
}

const storyRows = sqliteJson('SELECT id, position, data FROM stories ORDER BY position ASC, id ASC;')
const sourceRows = sqliteJson('SELECT id, position, data FROM sources ORDER BY position ASC, id ASC;')
const metaRows = sqliteJson("SELECT value FROM meta WHERE key = 'app' LIMIT 1;")
const stories = storyRows.map((row) => JSON.parse(row.data))
const sources = sourceRows.map((row) => JSON.parse(row.data))
const sourcesById = new Map(sources.map((source) => [source.id, source]))

const jobs = []
for (const story of stories) {
  for (const event of story.events ?? []) {
    if (jobs.length >= limit) break
    if (usableImage(event.imageUrl)) continue
    jobs.push({ story, event })
  }
  if (jobs.length >= limit) break
}

let cursor = 0
let checked = 0
let filledFromSource = 0
let filledFromGdelt = 0
const images = new Map()

async function worker() {
  while (cursor < jobs.length) {
    const { story, event } = jobs[cursor++]
    checked++
    const urls = [...new Set((event.sourceIds ?? []).map((sid) => sourcesById.get(sid)?.url).filter(Boolean))]
    let image = null
    for (const url of urls.slice(0, 4)) {
      image = await imageFromArticle(url)
      if (image) {
        filledFromSource++
        break
      }
    }
    if (!image) {
      image = await imageFromGdelt(event, story)
      if (image) filledFromGdelt++
    }
    if (image) {
      images.set(event.id, image)
      console.log(`[fill] ${event.id} ${image}`)
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

const nextStories = stories.map((story) => {
  let changed = false
  const events = (story.events ?? []).map((event) => {
    const imageUrl = images.get(event.id)
    if (!imageUrl) return event
    changed = true
    return { ...event, imageUrl }
  })
  if (!changed) return story
  return { ...story, events, imageUrl: usableImage(story.imageUrl) ?? latestImage({ ...story, events }) }
})

const eventCount = stories.reduce((n, story) => n + (story.events?.length ?? 0), 0)
const beforeImages = stories.reduce((n, story) => n + (story.events ?? []).filter((e) => usableImage(e.imageUrl)).length, 0)
const afterImages = nextStories.reduce((n, story) => n + (story.events ?? []).filter((e) => usableImage(e.imageUrl)).length, 0)
const stats = {
  stories: stories.length,
  events: eventCount,
  existingEventImages: beforeImages,
  checked,
  filled: images.size,
  filledFromSource,
  filledFromGdelt,
  afterEventImages: afterImages,
  afterCoveragePct: eventCount ? Math.round((afterImages / eventCount) * 100) : 0,
  write,
  mediastack: 'disabled',
}
console.log(JSON.stringify(stats, null, 2))

if (!write || !images.size) {
  if (!write) console.log('Dry run only. Re-run with --write to persist local SQLite changes.')
  process.exit(0)
}

mkdirSync(backupDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
copyFileSync(dbFile, join(backupDir, `source-image-backfill-before-${stamp}.sqlite`))
const savedAt = new Date().toISOString()
const meta = metaRows[0]?.value ? JSON.parse(metaRows[0].value) : {}
const sql = [
  'BEGIN;',
  'DELETE FROM stories;',
  ...nextStories.map((story, i) => `INSERT INTO stories (id, position, data, updated_at) VALUES (${sqlQuote(story.id)}, ${i}, ${sqlQuote(JSON.stringify(story))}, ${sqlQuote(savedAt)});`),
  `INSERT INTO meta (key, value) VALUES ('app', ${sqlQuote(JSON.stringify({ ...meta, sourceImageBackfillLastRun: Date.now(), sourceImageBackfillLastFilled: images.size }))}) ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  `INSERT INTO state_info (key, value) VALUES ('savedAt', ${sqlQuote(savedAt)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  'COMMIT;',
].join('\n')
execFileSync('sqlite3', [dbFile], { input: sql, encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 })
console.log(`Wrote ${images.size} images into ${dbFile}`)
