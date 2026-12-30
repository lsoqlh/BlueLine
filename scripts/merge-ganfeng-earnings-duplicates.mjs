#!/usr/bin/env node
// 赣锋「扭亏为盈」重复变体合并去重
// 3 条存量变体（同主题不同措辞，此前只挂 PLS.AX/1772.HK 的 hidden 事件）
// 合并进最新保留行 srv-stock-002460-sz-1787278688907-1（后端 force sweep 挂好的）。
//
// 动作（幂等，dry-run 默认，--yes 执行；先 VACUUM INTO 备份）：
//   1. event_entities 折叠：旧行链接（1772.HK evidence 等）并入保留行（INSERT OR IGNORE；
//      002460.SZ/PLS.AX 保留行已有，no-op）
//   2. event_sources 并集（INSERT OR IGNORE）；event_subject_tags 并集（INSERT OR IGNORE）
//   3. 保留行 image_url/summary 空档回填（COALESCE，旧行有则补）
//   4. 删 3 条旧 events 行（event_entities/event_sources/event_subject_tags 随 FK 级联清；
//      3 条 story_events 均已核为 0）
// 融资券对（08-10 旧行 srv-stock-1772-hk-1787233457003-0 vs 新行 1787278688903-0）不在本
// 脚本范围（未点名），视图中暂为 2 条。
//
// 用法：
//   node scripts/merge-ganfeng-earnings-duplicates.mjs          # dry-run 预览
//   node scripts/merge-ganfeng-earnings-duplicates.mjs --yes    # 执行
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const KEEP = 'srv-stock-002460-sz-1787278688907-1'
const OLDS = [
  'srv-stock-002460-sz-1787233449274-0',
  'srv-stock-1772-hk-1787233457024-1',
  'srv-stock-002460-sz-1787267314732-1',
]

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')
const now = new Date().toISOString()

console.log(`合并 3 条旧行 → 保留行 ${KEEP}${yes ? '' : '（dry-run）'}`)
const keepRow = db.prepare(`SELECT id, date, title, summary, image_url FROM events WHERE id=?`).get(KEEP)
if (!keepRow) { console.error('保留行不存在，中止'); process.exit(1) }
console.log(`保留行: ${String(keepRow.date).slice(0, 16)} | ${keepRow.title} | image=${keepRow.image_url ? '有' : '无'} | summary=${keepRow.summary ? '有' : '空'}`)

let foldedLinks = 0, foldedSources = 0, foldedTags = 0
const delIds = []
for (const id of OLDS) {
  const ev = db.prepare(`SELECT id, date, title, summary, image_url FROM events WHERE id=?`).get(id)
  if (!ev) { console.log(`  ${id}: 不存在（可能已合并），跳过`); continue }
  delIds.push(id)
  const links = db.prepare(`SELECT event_id, entity_ref, origin, mention_count FROM event_entities WHERE event_id=?`).all(id)
  const srcs = db.prepare(`SELECT source_id FROM event_sources WHERE event_id=?`).all(id)
  const tags = db.prepare(`SELECT tag, is_primary FROM event_subject_tags WHERE event_id=?`).all(id)
  console.log(`  旧行 ${id}: ${String(ev.date).slice(0, 10)} | ${ev.title} | links=${links.length} srcs=${srcs.length} tags=${tags.length} | image=${ev.image_url ? '有' : '无'}`)
  if (!yes) continue
  for (const l of links) {
    const r = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, ?, ?)`)
      .run(KEEP, l.entity_ref, l.mention_count ?? 1, l.origin)
    foldedLinks += Number(r.changes)
  }
  for (const s of srcs) {
    const r = db.prepare(`INSERT OR IGNORE INTO event_sources (event_id, source_id) VALUES (?, ?)`).run(KEEP, s.source_id)
    foldedSources += Number(r.changes)
  }
  for (const t of tags) {
    const r = db.prepare(`INSERT OR IGNORE INTO event_subject_tags (event_id, tag, is_primary) VALUES (?, ?, ?)`).run(KEEP, t.tag, t.is_primary)
    foldedTags += Number(r.changes)
  }
  // 保留行空档回填
  const fill = db.prepare(`
    UPDATE events SET
      image_url = COALESCE(events.image_url, ?),
      summary = COALESCE(NULLIF(events.summary, ''), ?),
      updated_at = ?
    WHERE id = ? AND (events.image_url IS NULL OR events.summary IS NULL OR events.summary = '')`)
  fill.run(ev.image_url ?? null, ev.summary ?? null, now, KEEP)
}

if (yes && delIds.length) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-ganfeng-merge-${stamp}`
  db.exec(`VACUUM INTO '${bak}'`)
  console.log(`[backup] VACUUM INTO → ${bak.split('/').pop()}`)
  db.exec('BEGIN IMMEDIATE')
  try {
    const del = db.prepare(`DELETE FROM events WHERE id=?`)
    let n = 0
    for (const id of delIds) n += Number(del.run(id).changes)
    db.exec('COMMIT')
    console.log(`[执行] 折叠：链接 +${foldedLinks}、信源 +${foldedSources}、标签 +${foldedTags}；删除旧行 ${n}`)
  } catch (err) { db.exec('ROLLBACK'); throw err }
}

// ── 对账 ────────────────────────────────────────────────────────────────────
const view = db.prepare(`
  SELECT ee.event_id, ev.date, ev.title FROM event_entities ee JOIN events ev ON ev.id = ee.event_id
  WHERE ee.entity_ref = '002460.SZ' AND (ev.title LIKE '%扭亏%' OR ev.title LIKE '%融资券%')
  ORDER BY ev.date DESC`).all()
console.log('\n[verify] 002460.SZ 视图「扭亏/融资券」事件：')
for (const r of view) console.log(`  ${r.event_id} | ${String(r.date).slice(0, 10)} | ${r.title}`)
const keep = db.prepare(`SELECT id, title, summary, image_url FROM events WHERE id=?`).get(KEEP)
const keepLinks = db.prepare(`SELECT entity_ref, origin FROM event_entities WHERE event_id=?`).all(KEEP)
console.log(`[verify] 保留行: ${keep ? '在位' : '丢失！'} | links=${keepLinks.map(l => l.entity_ref + '(' + l.origin + ')').join(',')} | image=${keep?.image_url ? '有' : '无'} | summary=${keep?.summary ? '有' : '空'}`)
const remaining = OLDS.filter(id => db.prepare(`SELECT 1 FROM events WHERE id=?`).get(id))
console.log(`[verify] 旧行残留：${remaining.length}${remaining.length ? '：' + remaining.join(',') : ''}`)
const orphan = db.prepare(`SELECT COUNT(*) c FROM event_entities ee WHERE NOT EXISTS (SELECT 1 FROM events ev WHERE ev.id = ee.event_id)`).get().c
console.log(`[verify] 孤儿外键（event_entities 无事件行）：${orphan}`)
console.log(`\n${yes ? '已执行' : 'dry-run（--yes 执行；执行前自动 VACUUM INTO 备份）'}`)
