#!/usr/bin/env node
// 宏观内容闸 B：存量可见事件的清洗与隐藏。
//
// 口径：
//   · 标题命中红线词 → events.macro_hidden=1（读面隐藏，历史行保留，可回滚）；
//   · 摘要命中、标题未命中 → 删除命中红线词的句子；清洗后为空 → 同样隐藏；
//   · 只处理“至少有一个可见 topic 锚点”的事件（8 个下线 IDX / 个股锚点不参与）。
//
// 新增列：events.macro_hidden INTEGER NOT NULL DEFAULT 0（幂等 ALTER；读路径过滤它）。
// 不改 events 的其它字段、不删行、不动 forecast_events（预测 claim 由读路径正则过滤）。
//
// 用法：
//   node scripts/apply-macro-content-gate.mjs            # dry-run
//   node scripts/apply-macro-content-gate.mjs --apply --yes
//
// 安全：dry-run 只读；apply 前备份；单事务。

import { copyFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { isMacroRedlineText } from '../server/shared/mode.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_PATH = process.env.BLUE_LINE_GATE_DB || join(__dirname, '..', 'server', 'blueline.sqlite')
const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const dryRun = !args.has('apply')
const confirmed = args.get('yes') === 'true'

const HIDDEN = ['IDX-CSI300', 'IDX-HSI', 'IDX-HSTECH', 'IDX-US', 'IDX-SSE', 'IDX-HSCEI', 'IDX-HXC', 'IDX-VHSI']

if (!existsSync(DB_PATH)) { console.error(`[gate] missing ${DB_PATH}`); process.exit(2) }
const db = new DatabaseSync(DB_PATH, { readOnly: dryRun })
const cols = db.prepare(`PRAGMA table_info(events)`).all().map((r) => r.name)
const hasCol = cols.includes('macro_hidden')
const hiddenList = HIDDEN.map((id) => `'${id}'`).join(', ')
const rows = db.prepare(`
  SELECT e.id, e.title, e.summary
  FROM events e
  WHERE EXISTS (
    SELECT 1 FROM story_events se JOIN stories s ON s.id = se.story_id
    WHERE se.event_id = e.id AND s.id NOT IN (${hiddenList})
  )
`).all()

const plan = []
for (const r of rows) {
  const titleHit = isMacroRedlineText(r.title)
  const summary = String(r.summary ?? '')
  const summaryHit = isMacroRedlineText(summary)
  if (!titleHit && !summaryHit) continue
  if (titleHit) { plan.push({ id: r.id, action: 'hide', title: String(r.title).slice(0, 70) }); continue }
  const sentences = summary.split(/(?<=[。！？!?])\s*/).filter(Boolean)
  const kept = sentences.filter((s) => !isMacroRedlineText(s))
  const next = kept.join('').trim()
  if (!next || next.replace(/[\s\p{P}\p{S}]/gu, '').length < 4) {
    plan.push({ id: r.id, action: 'hide-empty-summary', title: String(r.title).slice(0, 70) })
  } else {
    plan.push({ id: r.id, action: 'sanitize', title: String(r.title).slice(0, 70), from: summary.slice(0, 90), to: next.slice(0, 90) })
  }
}

const counts = plan.reduce((m, p) => { m[p.action] = (m[p.action] ?? 0) + 1; return m }, {})
console.log(`[gate] ${dryRun ? 'dry-run' : 'apply'} · 可见事件 ${rows.length} · 计划 ${plan.length}（${JSON.stringify(counts)}）· macro_hidden 列=${hasCol ? '有' : '无（apply 时新增）'}`)
for (const p of plan.slice(0, 8)) console.log(`  ${p.action} ${p.id} — ${p.title}${p.to ? `\n    → ${p.to}` : ''}`)
if (plan.length > 8) console.log(`  … 其余 ${plan.length - 8} 条省略`)

if (dryRun) { db.close(); console.log('[gate] dry-run 未写库；确认后加 --apply --yes'); process.exit(0) }
if (!confirmed) { console.error('[gate] --apply 需要同时传 --yes'); db.close(); process.exit(2) }

const backup = `${DB_PATH}.bak-gate-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(DB_PATH, backup)
console.log(`[gate] backup → ${backup}`)
let changed = 0
db.exec('BEGIN')
try {
  if (!hasCol) db.exec(`ALTER TABLE events ADD COLUMN macro_hidden INTEGER NOT NULL DEFAULT 0`)
  const hide = db.prepare(`UPDATE events SET macro_hidden=1, updated_at=? WHERE id=?`)
  const clean = db.prepare(`UPDATE events SET summary=?, updated_at=? WHERE id=?`)
  const now = new Date().toISOString()
  for (const p of plan) {
    changed += Number((p.action === 'sanitize' ? clean.run(p.to, now, p.id) : hide.run(now, p.id)).changes ?? 0)
  }
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  console.error(`[gate] failed, rolled back: ${err.message}`)
  db.close()
  process.exit(1)
}
db.close()
console.log(`[gate] applied: ${changed} event row(s) updated`)
