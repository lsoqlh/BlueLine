#!/usr/bin/env node
// 状态读路径索引保障（幂等、可重复运行、只建索引不改数据/不改 schema 语义）。
//
// 背景：db-doctor 检查 13（qep-scan-big-tables，新增）首跑发现
//   assemble:event_entities(origin)→entities 对 event_entities 全表扫描（12932 行，
//   origin 列无索引）——数据量涨上来后 /api/state 组装（缓存失效后）线性变慢。
//   本脚本给这些读路径查询补索引，跑完 db-doctor 的该条 WARN 应消失。
//
// 行为：
//   1. 先对 db-doctor 检查 13 的 6 条读路径查询跑 EXPLAIN QUERY PLAN 打印（前）；
//   2. 按下方 INDEXES 表建索引（CREATE INDEX IF NOT EXISTS，已存在则 no-op）；
//   3. 重跑 EXPLAIN 打印（后），比对大表全扫是否消除；表/列不存在（老库、测试库）
//      打印 INFO 跳过，不报错。
//
// 用法：
//   node scripts/ensure-state-indexes.mjs
//   BLUE_LINE_DB_FILE=/tmp/copy.sqlite node scripts/ensure-state-indexes.mjs   # 站内既有 env 名
//   BLUE_LINE_DB=/tmp/copy.sqlite node scripts/ensure-state-indexes.mjs        # 等价别名
//
// 退出码：0 = 索引就绪且大表全扫已消除（含表不存在被跳过）；1 = 应用后仍有大表全扫或出错。
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'

// BLUE_LINE_DB 是站内主名 BLUE_LINE_DB_FILE 的等价别名：主名未设时先落到主名，
// 路径解析（默认 server/blueline.sqlite、支持绝对路径、加载 server/.env）统一由
// state-store.mjs 单点负责——与 db-doctor/rebuild-derived-state 同一口径。
if (!process.env.BLUE_LINE_DB_FILE && process.env.BLUE_LINE_DB) process.env.BLUE_LINE_DB_FILE = process.env.BLUE_LINE_DB
const { DB_FILE } = await import('../server/shared/state-store.mjs')

// 索引清单（唯一来源）：每条 = 读路径缺索引的过滤/JOIN 列。加新条目即加新索引，
// 已有条目保持幂等。索引名约定 idx_<表>_<列>。
const INDEXES = [
  {
    // db-doctor 检查 13 首跑发现：assembleState 按 origin 过滤 event_entities 时全表扫描。
    table: 'event_entities', column: 'origin', name: 'idx_event_entities_origin',
    ddl: `CREATE INDEX IF NOT EXISTS idx_event_entities_origin ON event_entities(origin)`,
    reason: 'assemble:event_entities(origin)→entities 全表扫描',
  },
]

// 与 scripts/db-doctor.mjs 检查 13 的 QEP_QUERIES 同口径（该文件是脚本、import 即执行，
// 故此处只读复制；两处口径变更需同步）。aliases 把查询里的别名映射回真实表名。
const SCAN_ROW_THRESHOLD = Number(process.env.BLUE_LINE_DOCTOR_SCAN_ROWS ?? 10_000)
const QEP_QUERIES = [
  { label: 'assemble:story_events→events', aliases: { se: 'story_events', ev: 'events' },
    sql: `SELECT se.story_id, se.event_id FROM story_events se JOIN events ev ON ev.id = se.event_id ORDER BY ev.date ASC, ev.rowid ASC` },
  { label: 'assemble:story_events(主属主)→stories', aliases: { se: 'story_events', s: 'stories' },
    sql: `SELECT se.event_id, se.story_id, s.title FROM story_events se JOIN stories s ON s.id = se.story_id WHERE se.is_primary = 1` },
  { label: 'assemble:event_entities(origin)→entities', aliases: { ee: 'event_entities', e: 'entities' },
    sql: `SELECT ee.event_id, ee.entity_ref, e.name, e.name_zh FROM event_entities ee JOIN entities e ON e.ref = ee.entity_ref WHERE ee.origin = 'stock-sweep'` },
  { label: 'storyEventsFull:event_entities(个股)→events', aliases: { ee: 'event_entities', ev: 'events' },
    sql: `SELECT ev.* FROM event_entities ee JOIN events ev ON ev.id = ee.event_id WHERE ee.entity_ref = ? ORDER BY ev.date ASC` },
  { label: 'storyEventsFull:story_events(专题)→events', aliases: { se: 'story_events', ev: 'events' },
    sql: `SELECT ev.* FROM story_events se JOIN events ev ON ev.id = se.event_id WHERE se.story_id = ? ORDER BY ev.date ASC` },
  { label: 'eventDetail:story_events(反向)→stories', aliases: { se: 'story_events', s: 'stories' },
    sql: `SELECT se.story_id, se.is_primary, s.title FROM story_events se JOIN stories s ON s.id = se.story_id WHERE se.event_id = ? ORDER BY se.is_primary DESC, se.rowid ASC` },
]

if (!existsSync(DB_FILE)) {
  console.error(`[ensure-state-indexes] 库不存在：${DB_FILE}（BLUE_LINE_DB_FILE 可指定路径）`)
  process.exit(1)
}

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

const tables = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name))
const indexNames = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all().map((r) => r.name))
const rowCountCache = new Map()
function rowsOf(table) {
  if (!rowCountCache.has(table)) {
    let n = 0
    try { n = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c } catch { n = 0 }
    rowCountCache.set(table, n)
  }
  return rowCountCache.get(table)
}

// 跑 6 条查询的 EXPLAIN QUERY PLAN，返回 { plans, scans, errors }；scans = 大表全扫。
function explainAll() {
  const plans = []
  const scans = []
  const errors = []
  for (const { label, sql, aliases } of QEP_QUERIES) {
    let plan
    try {
      plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
    } catch (err) {
      errors.push(`${label}: ${err?.message ?? err}`)
      plans.push({ label, details: [`（EXPLAIN 失败：${err?.message ?? err}）`] })
      continue
    }
    const details = plan.map((p) => String(p?.detail ?? ''))
    plans.push({ label, details })
    for (const detail of details) {
      const m = /^SCAN ([A-Za-z_][A-Za-z0-9_]*)/.exec(detail)
      if (!m) continue
      const table = aliases[m[1]] ?? (tables.has(m[1]) ? m[1] : null)
      if (!table) continue // 非表 token（CONSTANT ROW / 子查询等）跳过
      const n = rowsOf(table)
      if (n > SCAN_ROW_THRESHOLD) scans.push({ label, table, rows: n, detail })
    }
  }
  return { plans, scans, errors }
}

function printPlans(title, plans) {
  console.log(`\n── EXPLAIN QUERY PLAN（${title}）────────────────────────────`)
  for (const { label, details } of plans) {
    console.log(`[${label}]`)
    for (const d of details) console.log(`    ${d}`)
  }
}
function fmtScans(scans) {
  return scans.length ? scans.map((s) => `${s.label} → SCAN ${s.table}（${s.rows} 行）`).join('；') : '无'
}

console.log(`[ensure-state-indexes] 库：${DB_FILE}`)
console.log(`[ensure-state-indexes] 阈值：${SCAN_ROW_THRESHOLD} 行（BLUE_LINE_DOCTOR_SCAN_ROWS 可覆盖）`)
console.log(`[ensure-state-indexes] event_entities 基线行数：${tables.has('event_entities') ? rowsOf('event_entities') : '表不存在'}`)

const before = explainAll()
printPlans('前', before.plans)
console.log(`\n[ensure-state-indexes] 前：大表全扫 ${before.scans.length} 处 — ${fmtScans(before.scans)}`)
if (before.errors.length) console.log(`[ensure-state-indexes] 前：EXPLAIN 失败 ${before.errors.length} 条（${before.errors[0]}）`)

console.log('\n── 应用索引 ──────────────────────────────────────────────')
let applied = 0
let skipped = 0
for (const idx of INDEXES) {
  if (!tables.has(idx.table)) {
    console.log(`ℹ [INFO] 跳过 ${idx.name}：表 ${idx.table} 不存在（老库/测试库，非错误）`)
    skipped++
    continue
  }
  const cols = db.prepare(`PRAGMA table_info("${idx.table}")`).all().map((c) => c.name)
  if (!cols.includes(idx.column)) {
    console.log(`ℹ [INFO] 跳过 ${idx.name}：列 ${idx.table}.${idx.column} 不存在（老库，非错误）`)
    skipped++
    continue
  }
  if (indexNames.has(idx.name)) {
    console.log(`= [EXISTS] ${idx.name} 已存在，no-op（${idx.reason}）`)
    continue
  }
  db.exec(idx.ddl)
  applied++
  console.log(`+ [CREATE] ${idx.name} on ${idx.table}(${idx.column}) — ${idx.reason}`)
}
if (!applied) console.log(`（本次无新建索引：已存在 ${INDEXES.length - skipped} 条 / 跳过 ${skipped} 条）`)

const after = explainAll()
printPlans('后', after.plans)
console.log(`\n[ensure-state-indexes] 后：大表全扫 ${after.scans.length} 处 — ${fmtScans(after.scans)}`)
if (after.errors.length) console.log(`[ensure-state-indexes] 后：EXPLAIN 失败 ${after.errors.length} 条（${after.errors[0]}）`)

// 结论：以「大表全扫是否消除」为唯一判据（≤阈值的有意全表 load 属正常，不算问题）。
const beforeKey = new Set(before.scans.map((s) => `${s.label}|${s.table}`))
const fixed = [...beforeKey].filter((k) => !after.scans.some((s) => `${s.label}|${s.table}` === k))
if (fixed.length) console.log(`[ensure-state-indexes] 已消除：${fixed.join('；')}`)
if (after.scans.length) {
  console.error(`[ensure-state-indexes] ✗ 仍有大表全扫 ${after.scans.length} 处：${fmtScans(after.scans)} — 需人工评估补索引`)
  process.exit(1)
}
console.log('[ensure-state-indexes] ✓ 大表全扫已消除（或本来就没有），索引就绪')
