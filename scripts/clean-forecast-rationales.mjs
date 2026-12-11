#!/usr/bin/env node
// ci-exempt: 存量清洗需要真实库文件（server/blueline.sqlite）；离线 CI 无生产库，且默认 dry-run 亦需库。
//
// 预测正文内部 ID 存量清洗
//
// 用途：把修复前已入库的脏文本（`（<epoch>-n）` / `（证据事件 …）` / `（动态…）` 等）
// 用与写/读边界**同一个**清洗函数（server/shared/internal-id-text.mjs）洗一遍；只删内部 ID 与
// 引用包裹，不补写来源、不改原意。覆盖：
//   · forecast_events：title / rationale / resolution_source / falsification / verdict_note / review_note
//   · stories.forecast / entities.forecast JSON 缓存：events/graded/price/prices/... 的
//     title / rationale / resolutionSource / falsification / reviewNote / verdict.note
//
// 默认 **dry-run**（只读连接 + 打印将改动条数与样本，不写库）；加 `--apply` 才写
// （写路径 = BEGIN IMMEDIATE 事务；失败回滚）。
//
// 用法：
// node scripts/clean-forecast-rationales.mjs # dry-run
//   node scripts/clean-forecast-rationales.mjs --samples=10
//   node scripts/clean-forecast-rationales.mjs --apply        # 真写
//   node scripts/clean-forecast-rationales.mjs --db=/path/x.sqlite
// 幂等：已清洗过的行第二次运行 0 改动。写后复验：node scripts/forecast-text-audit.mjs（期望 0 命中）。

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { stripInternalIdText } from '../server/shared/internal-id-text.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const DB_PATH = resolve(argOf('db', join(REPO, 'server', 'blueline.sqlite')))
const APPLY = args.includes('--apply')
const SAMPLES = Math.max(0, Math.min(50, Number(argOf('samples', '5')) || 0))

if (!existsSync(DB_PATH)) {
  console.error(`[clean-forecast-rationales] 库不存在：${DB_PATH}`)
  process.exit(2)
}

const db = new DatabaseSync(DB_PATH, { readOnly: !APPLY })
if (APPLY) db.exec('PRAGMA busy_timeout=5000')

const TEXT_COLUMNS = ['title', 'rationale', 'resolution_source', 'falsification', 'verdict_note', 'review_note']
const JSON_STRING_FIELDS = ['title', 'rationale', 'resolutionSource', 'falsification', 'reviewNote']

const samples = []
const pushSample = (location, key, before, after) => {
  if (samples.length < SAMPLES) samples.push({ location, key, before: String(before).slice(0, 220), after: String(after).slice(0, 220) })
}

/** 清洗一个事件/预测对象（in place）；返回被改动的字段说明列表。 */
const cleanEventLike = (e, bucket, out) => {
  if (!e || typeof e !== 'object') return
  for (const field of JSON_STRING_FIELDS) {
    const v = e[field]
    if (typeof v !== 'string' || !v) continue
    const next = stripInternalIdText(v)
    if (next === v) continue
    e[field] = next
    out.push({ field: `${bucket}.${field}`, before: v, after: next })
  }
  const note = e.verdict?.note
  if (typeof note === 'string' && note) {
    const next = stripInternalIdText(note)
    if (next !== note) {
      e.verdict = { ...e.verdict, note: next }
      out.push({ field: `${bucket}.verdict.note`, before: note, after: next })
    }
  }
}

const cleanForecastJson = (raw) => {
  let forecast
  try { forecast = JSON.parse(raw) } catch { return { changed: false, json: raw, changes: [] } }
  const changes = []
  const walk = (value, bucket) => {
    if (Array.isArray(value)) { value.forEach((item, i) => cleanEventLike(item, `${bucket}[${i}]`, changes)) }
    else if (value && typeof value === 'object') cleanEventLike(value, bucket, changes)
  }
  for (const key of ['events', 'graded', 'price', 'prices', 'priceGraded', 'pricePendingExtra']) walk(forecast?.[key], key)
  if (!changes.length) return { changed: false, json: raw, changes: [] }
  return { changed: true, json: JSON.stringify(forecast), changes }
}

let rowChanges = 0
let jsonRows = 0
let textFieldsChanged = 0

if (APPLY) db.exec('BEGIN IMMEDIATE')
try {
  // 1) forecast_events 文本列
  for (const col of TEXT_COLUMNS) {
    const rows = db.prepare(`SELECT id, ${col} AS v FROM forecast_events WHERE ${col} IS NOT NULL`).all()
    const stmt = APPLY ? db.prepare(`UPDATE forecast_events SET ${col} = ? WHERE id = ?`) : null
    for (const r of rows) {
      const before = String(r.v)
      const after = stripInternalIdText(before)
      if (after === before) continue
      rowChanges++
      textFieldsChanged++
      pushSample(`forecast_events.${col}`, r.id, before, after)
      if (stmt) stmt.run(after, r.id)
    }
  }

  // 2) JSON 缓存
  for (const { table, idCol } of [
    { table: 'stories', idCol: 'id' },
    { table: 'entities', idCol: 'ref' },
  ]) {
    const rows = db.prepare(`SELECT ${idCol} AS id, forecast FROM ${table} WHERE forecast IS NOT NULL`).all()
    const stmt = APPLY ? db.prepare(`UPDATE ${table} SET forecast = ? WHERE ${idCol} = ?`) : null
    for (const r of rows) {
      const raw = String(r.forecast)
      const { changed, json, changes } = cleanForecastJson(raw)
      if (!changed) continue
      jsonRows++
      textFieldsChanged += changes.length
      for (const c of changes) pushSample(`${table}.forecast.${c.field}`, String(r.id), c.before, c.after)
      if (stmt) stmt.run(json, r.id)
    }
  }

  if (APPLY) db.exec('COMMIT')
} catch (err) {
  if (APPLY) db.exec('ROLLBACK')
  db.close()
  console.error(`[clean-forecast-rationales] 失败，已回滚：${err?.stack || err}`)
  process.exit(1)
}
db.close()

console.log(`[clean-forecast-rationales] ${new Date().toISOString()}  db=${DB_PATH}  模式=${APPLY ? 'APPLY（已写库）' : 'dry-run（未写库）'}`)
console.log(`  ${APPLY ? '已改动' : '将改动'}：forecast_events 行 ${rowChanges} · JSON 缓存行 ${jsonRows} · 文本字段 ${textFieldsChanged}`)
if (samples.length) {
  console.log('\n  样本（before → after）：')
  for (const s of samples) {
    console.log(`\n  · [${s.location}] key=${s.key}`)
    console.log(`    before: ${s.before}`)
    console.log(`    after : ${s.after}`)
  }
}
console.log(APPLY
  ? '\n  复验：node scripts/forecast-text-audit.mjs（期望 0 命中）'
  : '\n  加 --apply 才会写库；写后复验：node scripts/forecast-text-audit.mjs（期望 0 命中）')
