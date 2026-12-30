#!/usr/bin/env node
// ci-exempt: 只读审计需要真实库文件（server/blueline.sqlite）作数据源；离线 CI 无生产库。
//
//
// 背景：复核 /api/view/today 的 464 条待裁决里有 33 条 rationale 含
// `（<epoch>-n）` / 长数字事件编号；修复（server/shared/internal-id-text.mjs + 写/读边界 + 存量清洗）
// 后需要一条**可重放、同口径**的读数。本脚本直接扫库（不依赖活服务），输出：
// 各文本列 / JSON 缓存里的命中数
//   · 受影响专题/条数、样本前后对照
//   · 「若经共享清洗函数处理」的预估残留（应为 0；用于确认修复函数本身够用）
//
// 用法：
//   node scripts/forecast-text-audit.mjs                 # 默认扫 server/blueline.sqlite
//   node scripts/forecast-text-audit.mjs --db=/path/x.sqlite --json
//   node scripts/forecast-text-audit.mjs --samples=10
// 退出码：0 = 干净；1 = 有命中（审计发现问题）。
//
// ⚠ 只读：不建表、不写库、不开写事务（DatabaseSync readOnly）。

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { INTERNAL_ID_AUDIT_PATTERNS, stripInternalIdText } from '../server/shared/internal-id-text.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const DB_PATH = resolve(argOf('db', join(REPO, 'server', 'blueline.sqlite')))
const SAMPLES = Math.max(0, Math.min(50, Number(argOf('samples', '5')) || 0))
const AS_JSON = args.includes('--json')

if (!existsSync(DB_PATH)) {
  console.error(`[forecast-text-audit] 库不存在：${DB_PATH}`)
  process.exit(2)
}

const db = new DatabaseSync(DB_PATH, { readOnly: true })

const PATTERNS = Object.entries(INTERNAL_ID_AUDIT_PATTERNS)
const hitsOf = (text) => {
  const s = String(text ?? '')
  const out = {}
  for (const [name, re] of PATTERNS) {
    re.lastIndex = 0
    const m = s.match(re)
    if (m?.length) out[name] = m.slice(0, 4)
  }
  return out
}
const hasHit = (text) => Object.keys(hitsOf(text)).length > 0
const residualOf = (text) => hasHit(stripInternalIdText(text))

const TEXT_COLUMNS = ['title', 'rationale', 'resolution_source', 'falsification', 'verdict_note', 'review_note']
const result = {
  checkedAt: new Date().toISOString(),
  db: DB_PATH,
  columns: {},
  jsonCaches: {},
  totals: { hitRows: 0, affectedStories: 0, residualAfterClean: 0 },
  samples: [],
}

const storyIds = new Set()

// ── 1) forecast_events 文本列 ────────────────────────────────────────────────
for (const col of TEXT_COLUMNS) {
  const rows = db.prepare(`SELECT story_id, date, ${col} AS v FROM forecast_events WHERE ${col} IS NOT NULL`).all()
  let hit = 0
  for (const r of rows) {
    if (!hasHit(r.v)) continue
    hit++
    result.totals.hitRows++
    if (r.story_id) storyIds.add(r.story_id)
    if (residualOf(r.v)) result.totals.residualAfterClean++
    if (result.samples.length < SAMPLES) {
      result.samples.push({
        location: `forecast_events.${col}`,
        storyId: r.story_id,
        date: r.date,
        matches: hitsOf(r.v),
        before: String(r.v).slice(0, 220),
        after: stripInternalIdText(String(r.v)).slice(0, 220),
      })
    }
  }
  result.columns[col] = { rowsScanned: rows.length, hit }
}

// ── 2) JSON 缓存（stories.forecast / entities.forecast）─────────────────────
const walkEvents = (forecast) => {
  const out = []
  for (const key of ['events', 'graded']) {
    if (Array.isArray(forecast?.[key])) for (const e of forecast[key]) out.push([`${key}`, e])
  }
  for (const key of ['price', 'prices', 'priceGraded', 'pricePendingExtra']) {
    const v = forecast?.[key]
    if (Array.isArray(v)) for (const e of v) out.push([`${key}`, e])
    else if (v && typeof v === 'object') out.push([`${key}`, v])
  }
  return out
}
const auditJson = (table, idCol) => {
  const rows = db.prepare(`SELECT ${idCol} AS id, forecast FROM ${table} WHERE forecast IS NOT NULL`).all()
  let hitRows = 0
  let eventsScanned = 0
  for (const r of rows) {
    let forecast = null
    try { forecast = JSON.parse(r.forecast) } catch { continue }
    for (const [bucket, e] of walkEvents(forecast)) {
      eventsScanned++
      const fields = ['title', 'rationale', 'resolutionSource', 'falsification']
      for (const field of fields) {
        const v = e?.[field]
        if (typeof v !== 'string' || !hasHit(v)) continue
        hitRows++
        result.totals.hitRows++
        storyIds.add(String(r.id))
        if (residualOf(v)) result.totals.residualAfterClean++
        if (result.samples.length < SAMPLES) {
          result.samples.push({
            location: `${table}.forecast.${bucket}.${field}`,
            storyId: String(r.id),
            matches: hitsOf(v),
            before: v.slice(0, 220),
            after: stripInternalIdText(v).slice(0, 220),
          })
        }
      }
      if (typeof e?.verdict?.note === 'string' && hasHit(e.verdict.note)) {
        hitRows++
        result.totals.hitRows++
        if (residualOf(e.verdict.note)) result.totals.residualAfterClean++
        if (result.samples.length < SAMPLES) {
          result.samples.push({
            location: `${table}.forecast.${bucket}.verdict.note`,
            storyId: String(r.id),
            matches: hitsOf(e.verdict.note),
            before: e.verdict.note.slice(0, 220),
            after: stripInternalIdText(e.verdict.note).slice(0, 220),
          })
        }
      }
    }
  }
  return { rowsScanned: rows.length, eventsScanned, hit: hitRows }
}
result.jsonCaches['stories.forecast'] = auditJson('stories', 'id')
result.jsonCaches['entities.forecast'] = auditJson('entities', 'ref')

result.totals.affectedStories = storyIds.size
db.close()

const ok = result.totals.hitRows === 0

if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`[forecast-text-audit] ${result.checkedAt}  db=${DB_PATH}`)
  console.log('  检测器口径：' + PATTERNS.map(([k, re]) => `${k}=${String(re.source)}`).join(' ／ '))
  console.log('\n  forecast_events 文本列：')
  for (const [col, r] of Object.entries(result.columns)) {
    console.log(`    ${col.padEnd(18)} 扫描 ${String(r.rowsScanned).padStart(6)} 行 · 命中 ${r.hit}`)
  }
  console.log('\n  JSON 缓存：')
  for (const [name, r] of Object.entries(result.jsonCaches)) {
    console.log(`    ${name.padEnd(18)} 扫描 ${String(r.rowsScanned).padStart(5)} 行/${String(r.eventsScanned).padStart(5)} 事件 · 字段命中 ${r.hit}`)
  }
  console.log(`\n  合计：命中字段 ${result.totals.hitRows} · 涉及专题 ${result.totals.affectedStories} · 清洗后预估残留 ${result.totals.residualAfterClean}`)
  if (result.samples.length) {
    console.log('\n  样本（before → after）：')
    for (const s of result.samples) {
      console.log(`\n  · [${s.location}] story=${s.storyId} ${s.date ?? ''}  matches=${JSON.stringify(s.matches)}`)
      console.log(`    before: ${s.before}`)
      console.log(`    after : ${s.after}`)
    }
  }
  console.log(ok ? '\n  ✔ 审计通过：内部 ID 泄漏 0' : '\n  ✖ 审计未通过：仍有内部 ID 泄漏（见上）')
}
process.exitCode = ok ? 0 : 1
