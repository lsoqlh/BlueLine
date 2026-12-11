#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbFile = process.env.BLUE_LINE_DB_FILE
  ? (process.env.BLUE_LINE_DB_FILE.startsWith('/') ? process.env.BLUE_LINE_DB_FILE : join(root, process.env.BLUE_LINE_DB_FILE))
  : join(root, 'server', 'blueline.sqlite')
const cacheFile = process.env.BLUE_LINE_BACKFILL_CACHE
  ? (process.env.BLUE_LINE_BACKFILL_CACHE.startsWith('/') ? process.env.BLUE_LINE_BACKFILL_CACHE : join(root, process.env.BLUE_LINE_BACKFILL_CACHE))
  : join(root, 'server', 'backfill-cache.json')
const backupDir = process.env.BLUE_LINE_BACKUP_DIR ?? join(root, 'backups')
const write = process.argv.includes('--write')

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

function latestImage(story) {
  return [...(story.events ?? [])]
    .sort((a, b) => (+new Date(b.date) || 0) - (+new Date(a.date) || 0))
    .find((e) => usableImage(e.imageUrl))?.imageUrl
}

function scrubCacheNode(node, stats) {
  if (Array.isArray(node)) return node.map((item) => scrubCacheNode(item, stats))
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'image' || key === 'imageUrl') && value && !usableImage(value)) {
      stats.cacheImagesRemoved++
      continue
    }
    out[key] = scrubCacheNode(value, stats)
  }
  return out
}

if (!existsSync(dbFile)) {
  console.error(`SQLite file not found: ${dbFile}`)
  process.exit(1)
}

const storyRows = sqliteJson('SELECT id, position, data FROM stories ORDER BY position ASC, id ASC;')
const sourceRows = sqliteJson('SELECT id, position, data FROM sources ORDER BY position ASC, id ASC;')
const metaRows = sqliteJson("SELECT value FROM meta WHERE key = 'app' LIMIT 1;")
const stories = storyRows.map((row) => JSON.parse(row.data))
let storyImagesRemoved = 0
let eventImagesRemoved = 0
const cacheStats = { cacheImagesRemoved: 0 }
let nextCache = null
if (existsSync(cacheFile)) {
  nextCache = scrubCacheNode(JSON.parse(readFileSync(cacheFile, 'utf8')), cacheStats)
}

const nextStories = stories.map((story) => {
  let changed = false
  const events = (story.events ?? []).map((event) => {
    if (!event.imageUrl || usableImage(event.imageUrl)) return event
    changed = true
    eventImagesRemoved++
    const { imageUrl, ...rest } = event
    return rest
  })
  let imageUrl = story.imageUrl
  if (imageUrl && !usableImage(imageUrl)) {
    storyImagesRemoved++
    imageUrl = latestImage({ ...story, events })
    changed = true
  }
  if (!changed) return story
  const next = { ...story, events }
  if (imageUrl) next.imageUrl = imageUrl
  else delete next.imageUrl
  return next
})

const stats = {
  stories: stories.length,
  sources: sourceRows.length,
  storyImagesRemoved,
  eventImagesRemoved,
  ...cacheStats,
  write,
}
console.log(JSON.stringify(stats, null, 2))
if (!write || (!storyImagesRemoved && !eventImagesRemoved && !cacheStats.cacheImagesRemoved)) {
  if (!write) console.log('Dry run only. Re-run with --write to persist local SQLite changes.')
  process.exit(0)
}

mkdirSync(backupDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
copyFileSync(dbFile, join(backupDir, `scrub-unusable-images-before-${stamp}.sqlite`))
if (existsSync(cacheFile)) copyFileSync(cacheFile, join(backupDir, `scrub-unusable-images-cache-before-${stamp}.json`))
const savedAt = new Date().toISOString()
const meta = metaRows[0]?.value ? JSON.parse(metaRows[0].value) : {}
const sql = [
  'BEGIN;',
  'DELETE FROM stories;',
  ...nextStories.map((story, i) => `INSERT INTO stories (id, position, data, updated_at) VALUES (${sqlQuote(story.id)}, ${i}, ${sqlQuote(JSON.stringify(story))}, ${sqlQuote(savedAt)});`),
  `INSERT INTO meta (key, value) VALUES ('app', ${sqlQuote(JSON.stringify({ ...meta, unusableImagesScrubbedAt: Date.now() }))}) ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  `INSERT INTO state_info (key, value) VALUES ('savedAt', ${sqlQuote(savedAt)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value;`,
  'COMMIT;',
].join('\n')
execFileSync('sqlite3', [dbFile], { input: sql, encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 })
if (nextCache && cacheStats.cacheImagesRemoved) writeFileSync(cacheFile, JSON.stringify(nextCache, null, 2))
console.log('Unusable images scrubbed.')
