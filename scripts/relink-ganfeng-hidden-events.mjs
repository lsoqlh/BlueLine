#!/usr/bin/env node
// 赣锋锂业存量 hidden 事件 re-link
// A+B 修复（个股 sweep 事件自动挂本实体）只保证今后不再新增
// 存量「只挂 PLS.AX/1772.HK、未挂 002460.SZ」的 hidden 事件仍不在 A 股视图。
// 本脚本补挂 002460.SZ（origin='stock-sweep'，与 A 的新口径一致）。
//
// 范围（人工确认）：主清单 3 条 08-18「扭亏为盈」变体 + 候选 1 条 08-10「融资券」。
// 2025-09 历史回填事件（srv-stock-1772-hk-1787269612710-0）不在范围。
// 后端 force sweep 刚挂好的 stock-sweep 事件不碰（不在 TARGETS 内）。
//
// 用法：
//   node scripts/relink-ganfeng-hidden-events.mjs          # dry-run 预览
//   node scripts/relink-ganfeng-hidden-events.mjs --yes    # 执行（INSERT OR IGNORE 幂等）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const TARGETS = [
  'srv-stock-002460-sz-1787233449274-0', // 扭亏为盈，扣非仍亏损（仅 PLS.AX）
  'srv-stock-1772-hk-1787233457024-1',   // 扭亏为盈但扣非仍亏损（1772.HK + PLS.AX）
  'srv-stock-002460-sz-1787267314732-1', // 扭亏为盈（仅 PLS.AX）
  'srv-stock-1772-hk-1787233457003-0',   // 7.1 亿元绿色短期融资券（仅 1772.HK）
]
const ENTITY = '002460.SZ'

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')

console.log(`re-link ${TARGETS.length} 条事件 → ${ENTITY}（origin='stock-sweep'，INSERT OR IGNORE 幂等）${yes ? '' : '（dry-run）'}`)
for (const id of TARGETS) {
  const ev = db.prepare(`SELECT id, date, title FROM events WHERE id=?`).get(id)
  const links = db.prepare(`SELECT entity_ref, origin FROM event_entities WHERE event_id=?`).all(id)
  if (!ev) { console.log(`  ${id}: 事件不存在，跳过`); continue }
  const has = links.some(l => l.entity_ref === ENTITY)
  console.log(`  ${id} | ${String(ev.date).slice(0, 10)} | ${(ev.title ?? '').slice(0, 40)} | 现有链接: ${links.map(l => l.entity_ref).join(',')}${has ? ' | 已挂 002460.SZ，跳过' : ''}`)
  if (yes && !has) {
    db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 1, 'stock-sweep')`)
      .run(id, ENTITY)
    console.log(`    → 已补挂 ${ENTITY}`)
  }
}

// ── 验证 ────────────────────────────────────────────────────────────────────
const view = db.prepare(`
  SELECT ee.event_id, ev.date, ev.title
  FROM event_entities ee JOIN events ev ON ev.id = ee.event_id
  WHERE ee.entity_ref = ?
  ORDER BY ev.date DESC`).all(ENTITY)
console.log(`\n[verify] ${ENTITY} 视图事件数：${view.length}`)
for (const r of view) console.log(`  ${r.event_id} | ${String(r.date).slice(0, 10)} | ${(r.title ?? '').slice(0, 44)}`)
const missing = TARGETS.filter(id => !db.prepare(`SELECT 1 FROM event_entities WHERE event_id=? AND entity_ref=?`).get(id, ENTITY))
console.log(`[verify] 目标 ${TARGETS.length} 条中仍未挂 ${ENTITY} 的：${missing.length}${missing.length ? '：' + missing.join(',') : ''}`)
const orphan = db.prepare(`SELECT COUNT(*) c FROM event_entities ee WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.ref = ee.entity_ref)`).get().c
console.log(`[verify] 孤儿外键（event_entities 引用无实体行）：${orphan}`)
