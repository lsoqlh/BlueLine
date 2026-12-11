#!/usr/bin/env node
// 旧 JSON 快照 → 宏观专题种子。
//
// 输入：server/data.json（旧 blob；gitignored，不是当前规范化库）
// 输出：默认 dry-run，只打印候选专题/标签映射/重复检查；--apply 才写 stories（**不写 events**）。
//
// 为什么只导 story 不导 event：旧事件只有 sourceIds（机构主页），没有原文 URL；
// 既定 要求每条发布事件有 verified 链接。导 story 让现有发现/sweep 重新抓事件
// 证据链由新管线重建；旧事件最多另做“历史存档”，不进当前时间线。
//
// 用法：
// node scripts/import-legacy-data-json.mjs # dry-run
//   node scripts/import-legacy-data-json.mjs --json          # 机检 JSON
//   node scripts/import-legacy-data-json.mjs --limit=20      # 最多 20 条候选
//   node scripts/import-legacy-data-json.mjs --apply --yes   # 写库（先备份）
//
// 安全：dry-run 以只读打开 DB；--apply 前 copyFileSync 备份；单事务；INSERT OR IGNORE。

import { readFileSync, copyFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const JSON_PATH = join(ROOT, 'server', 'data.json')
const DB_PATH = process.env.BLUE_LINE_IMPORT_DB || join(ROOT, 'server', 'blueline.sqlite')

const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const dryRun = !args.has('apply')
const confirmed = args.get('yes') === 'true'
const jsonOut = args.has('json')
const limit = Math.max(1, Number(args.get('limit') ?? 20) || 20)
const minEvents = Math.max(1, Number(args.get('min-events') ?? 5) || 5)
const since = String(args.get('since') ?? '2026-06-01')

// 旧标签 → 当前 taxonomy（server/modules/process/taxonomy.mjs）。null = 丢弃。
const TAG_MAP = {
  'security.legal': 'politics.law',
  'security.judicial': 'politics.law',
  'security.elections': 'politics.election',
  'diplomacy.elections': 'politics.election',
  'climate.flood': 'climate',
  'finance.gambling': 'finance',
  'medical.epidemiology': 'medical',
  'medical.infectious-disease': 'medical',
  'aviation.space': 'tech.space',
  'manufacturing.infrastructure': 'manufacturing',
  'science.ai': 'tech.ai',
  'humanitarian.disaster': 'humanitarian',
  'markets.entertainment': null,
  'security.crime': null,
}
// 这些根标签的专题不作为宏观种子（罪案/体育/娱乐）；若映射后只剩它们则跳过。
const NON_MACRO_ROOTS = new Set(['sports', 'culture', 'lifestyle', 'travel'])
const BAD_TITLE = /个股|股价|涨跌|涨幅|跌幅|反弹|大涨|大跌|票房|报价|价格|涨停|跌停|汇市|汇率|干预/
const ALLOWED_ROOT = new Set([
  'security', 'diplomacy', 'politics', 'middle-east', 'europe', 'humanitarian', 'climate',
  'energy', 'trade', 'shipping', 'tech', 'medical', 'finance', 'markets', 'agriculture',
  'manufacturing', 'realestate', 'consumer', 'education', 'science', 'society',
])

function rootOf(tag) {
  return String(tag ?? '').split('.')[0]
}

function mapTags(tags) {
  const out = []
  for (const raw of tags ?? []) {
    const t = String(raw ?? '').trim()
    if (!t) continue
    const mapped = Object.prototype.hasOwnProperty.call(TAG_MAP, t) ? TAG_MAP[t] : t
    if (!mapped) continue
    if (!ALLOWED_ROOT.has(rootOf(mapped))) continue
    if (!out.includes(mapped)) out.push(mapped)
  }
  return out
}

function normalizeTitle(t) {
  return String(t ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function latestDate(events) {
  return (events ?? [])
    .map((e) => String(e?.date ?? '').slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort()
    .at(-1) ?? ''
}

if (!existsSync(JSON_PATH)) {
  console.error(`[import] missing ${JSON_PATH}`)
  process.exit(2)
}
if (!existsSync(DB_PATH)) {
  console.error(`[import] missing ${DB_PATH}`)
  process.exit(2)
}

const blob = JSON.parse(readFileSync(JSON_PATH, 'utf8'))
const stories = Array.isArray(blob.stories) ? blob.stories : []
const db = new DatabaseSync(DB_PATH, { readOnly: dryRun })
const existing = db.prepare(`SELECT id, title FROM stories`).all()
const existingNorm = new Set(existing.map((r) => normalizeTitle(r.title)))
const maxPos = Number(db.prepare(`SELECT COALESCE(MAX(position), 0) AS p FROM stories`).get()?.p ?? 0)

const stats = { total: stories.length, selected: 0, skipped: {} }
const skip = (reason) => { stats.skipped[reason] = (stats.skipped[reason] ?? 0) + 1 }

const candidates = []
for (const s of stories) {
  const events = Array.isArray(s.events) ? s.events : []
  const latest = latestDate(events)
  const title = String(s.title ?? '').trim()
  if (!title) { skip('no-title'); continue }
  if ((s.tickers ?? []).length) { skip('has-tickers'); continue }
  if (BAD_TITLE.test(title)) { skip('price/stock-title'); continue }
  if (events.length < minEvents) { skip(`events<${minEvents}`); continue }
  if (!latest || latest < since) { skip(`stale<${since}`); continue }
  if (existingNorm.has(normalizeTitle(title))) { skip('duplicate-title'); continue }

  const tags = mapTags(s.tags)
  if (!tags.length) { skip('no-macro-tag'); continue }
  if (tags.every((t) => NON_MACRO_ROOTS.has(rootOf(t)))) { skip('non-macro-tags'); continue }

  const primaryTag = tags.find((t) => !NON_MACRO_ROOTS.has(rootOf(t))) ?? tags[0]
  candidates.push({
    id: String(s.id),
    title,
    dek: String(s.dek ?? '').trim(),
    status: 'active',
    urgency: 2,
    tags,
    primaryTag,
    tickers: [],
    query: String(s.query ?? title).trim() || title,
    queryEn: String(s.queryEn ?? '').trim(),
    startedAt: latest,
    events: events.length,
    latest,
    sources: new Set(events.flatMap((e) => e.sourceIds ?? [])).size,
    oldStatus: s.status ?? '',
  })
}

candidates.sort((a, b) => (b.events - a.events) || b.latest.localeCompare(a.latest) || a.title.localeCompare(b.title, 'zh'))
const picked = candidates.slice(0, limit)

const report = {
  mode: dryRun ? 'dry-run' : 'apply',
  jsonPath: JSON_PATH,
  dbPath: DB_PATH,
  totalStories: stats.total,
  eligible: candidates.length,
  picked: picked.length,
  skipped: stats.skipped,
  existingStories: existing.length,
  maxPosition: maxPos,
  items: picked,
}

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`[import] ${report.mode} · 旧 story ${stats.total} → 合格 ${candidates.length} → 选中 ${picked.length}（limit=${limit}）`)
  console.log(`[import] 跳过：${Object.entries(stats.skipped).map(([k, v]) => `${k}=${v}`).join('  ') || '(none)'}`)
  console.log('')
  console.log('| # | 事件 | 最新 | 专题 | 映射标签 |')
  console.log('|---:|---:|---|---|---|')
  picked.forEach((x, i) => {
    console.log(`| ${i + 1} | ${x.events} | ${x.latest} | ${x.title.replace(/\|/g, '\\|').slice(0, 46)} | ${x.tags.join(',')} |`)
  })
  console.log('')
  console.log('[import] 说明：dry-run 不写库；--apply --yes 只写 stories（不写 events），先备份 DB。')
}

if (dryRun) {
  db.close()
  process.exit(0)
}

if (!confirmed) {
  console.error('[import] --apply 需要同时传 --yes（会写库；先备份）')
  db.close()
  process.exit(2)
}

const backup = `${DB_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(DB_PATH, backup)
console.log(`[import] backup → ${backup}`)

const now = new Date().toISOString()
const insert = db.prepare(`
  INSERT OR IGNORE INTO stories
    (id, kind, title, dek, status, urgency, position, pinned, primary_tag, tags, tickers,
     query, query_en, market_primary, image_url, started_at, lat, lon, place,
     forecast_at, forecast, last_refreshed_ms, next_refresh_in, updated_by_agent,
     created_at, updated_at)
  VALUES (?, 'topic', ?, ?, ?, ?, ?, 0, ?, ?, '[]', ?, ?, 0, NULL, ?, NULL, NULL, NULL,
          NULL, NULL, 0, ?, 'legacy-seed', ?, ?)
`)
let inserted = 0
db.exec('BEGIN')
try {
  picked.forEach((x, i) => {
    const r = insert.run(
      x.id, x.title, x.dek || x.title, x.status, x.urgency, maxPos + i + 1,
      x.primaryTag, JSON.stringify(x.tags), x.query, x.queryEn || null,
      x.startedAt, 1800 + (i % 12) * 1800, now, now,
    )
    inserted += Number(r.changes ?? 0)
  })
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  console.error(`[import] apply failed, rolled back: ${err.message}`)
  db.close()
  process.exit(1)
}
db.close()
console.log(`[import] applied: ${inserted} story row(s) inserted (events NOT imported)`) 
