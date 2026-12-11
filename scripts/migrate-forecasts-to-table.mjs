#!/usr/bin/env node
// 迁移预测到 forecast_events 表（裁决层重建第一步）。
// 把 stories.forecast.events（进行中专题预测）+ entities.forecast.price（进行中个股涨跌预测）
// 幂等：按 id 去重（id = story_id|date|title 的 sha1），重复跑不重复。
//
// 用法
// node scripts/migrate-forecasts-to-table.mjs # dry-run
// node scripts/migrate-forecasts-to-table.mjs --yes # 迁移
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { ensureSchemaExtras, stockStoryId } from '../server/shared/db/access.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
ensureSchemaExtras(db)

const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')
const dirZh = { up: '看涨', down: '看跌', flat: '震荡' }

// 收集所有待迁预测
const rows = []

// 专题事件预测（stories.forecast.events 进行中 + graded 历史裁决）
for (const s of db.prepare(`SELECT id, forecast FROM stories WHERE forecast IS NOT NULL`).all()) {
  let f
  try { f = JSON.parse(s.forecast) } catch { continue }
  for (const e of f.events ?? []) {
    rows.push({
      id: sha1(`${s.id}|event|${e.date}|${e.title}`),
      storyId: s.id, kind: 'event', predType: e.predType ?? 'result',
      date: (e.date ?? '').slice(0, 10), title: e.title, rationale: e.rationale ?? null,
      confidence: e.confidence ?? null, probability: null, baselinePrice: null,
      verdict: e.verdict?.status ?? null, verdictAt: e.verdict?.gradedAt ?? null,
      verdictNote: e.verdict?.note ?? null, gradedBy: null,
    })
  }
  for (const g of f.graded ?? []) {
    rows.push({
      id: sha1(`${s.id}|event|${g.date}|${g.title}`),
      storyId: s.id, kind: 'event', predType: g.predType ?? 'result',
      date: (g.date ?? '').slice(0, 10), title: g.title, rationale: g.rationale ?? null,
      confidence: g.confidence ?? null, probability: null, baselinePrice: null,
      verdict: g.verdict?.status ?? null, verdictAt: g.verdict?.gradedAt ?? null,
      verdictNote: g.verdict?.note ?? null, gradedBy: 'llm',
    })
  }
}

for (const e of db.prepare(`SELECT ref, forecast FROM entities WHERE forecast IS NOT NULL`).all()) {
  let f
  try { f = JSON.parse(e.forecast) } catch { continue }
  const storyId = stockStoryId(e.ref) // 与运行期 setStoryForecast 的 story.id 同键（stock-xxx 小写）
  // 个股事件预测 + 复盘（漏迁修复：entities 循环要对称地迁 events/graded，与 stories 循环一致）
  for (const ev of f.events ?? []) {
    rows.push({
      id: sha1(`${storyId}|event|${ev.date}|${ev.title}`),
      storyId, kind: 'event', predType: ev.predType ?? 'result',
      date: (ev.date ?? '').slice(0, 10), title: ev.title, rationale: ev.rationale ?? null,
      confidence: ev.confidence ?? null, probability: null, baselinePrice: null,
      verdict: ev.verdict?.status ?? null, verdictAt: ev.verdict?.gradedAt ?? null,
      verdictNote: ev.verdict?.note ?? null, gradedBy: null,
    })
  }
  for (const g of f.graded ?? []) {
    rows.push({
      id: sha1(`${storyId}|event|${g.date}|${g.title}`),
      storyId, kind: 'event', predType: g.predType ?? 'result',
      date: (g.date ?? '').slice(0, 10), title: g.title, rationale: g.rationale ?? null,
      confidence: g.confidence ?? null, probability: null, baselinePrice: null,
      verdict: g.verdict?.status ?? null, verdictAt: g.verdict?.gradedAt ?? null,
      verdictNote: g.verdict?.note ?? null, gradedBy: 'llm',
    })
  }
  if (f.price) {
    const p = f.price
    rows.push({
      id: sha1(`${storyId}|price|${p.at}`),
      storyId, kind: 'price', predType: 'result',
      date: (p.at ?? '').slice(0, 10), title: `5日方向：${dirZh[p.direction] ?? p.direction}`,
      rationale: p.rationale ?? null, confidence: null, probability: p.probability ?? null,
      baselinePrice: p.baselinePrice ?? null,
      verdict: p.verdict?.status ?? null, verdictAt: p.verdict?.gradedAt ?? null,
      verdictNote: p.verdict?.note ?? null, gradedBy: p.verdict ? 'code' : null,
    })
  }
  for (const g of f.priceGraded ?? []) {
    rows.push({
      id: sha1(`${storyId}|price|${g.at}`),
      storyId, kind: 'price', predType: 'result',
      date: (g.at ?? '').slice(0, 10), title: `5日方向：${dirZh[g.direction] ?? g.direction}`,
      rationale: g.rationale ?? null, confidence: null, probability: g.probability ?? null,
      baselinePrice: g.baselinePrice ?? null,
      verdict: g.verdict?.status ?? null, verdictAt: g.verdict?.gradedAt ?? null,
      verdictNote: g.verdict?.note ?? null, gradedBy: 'code',
    })
  }
}

// 去重（同 id）
const seen = new Set()
const unique = rows.filter((r) => { if (seen.has(r.id)) return false; seen.add(r.id); return true })

console.log(`待迁移预测：${unique.length} 条（专题 ${unique.filter(r => r.kind === 'event').length} + 个股 ${unique.filter(r => r.kind === 'price').length}）`)
if (!yes) { console.log('dry-run：加 --yes 执行。'); db.close(); process.exit(0) }

const upsert = db.prepare(`INSERT INTO forecast_events
  (id, story_id, kind, pred_type, date, title, rationale, confidence, probability, baseline_price, verdict, verdict_at, verdict_note, graded_by, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO NOTHING`)
const now = new Date().toISOString()
for (const r of unique) {
  upsert.run(r.id, r.storyId, r.kind, r.predType, r.date, r.title, r.rationale, r.confidence, r.probability, r.baselinePrice, r.verdict, r.verdictAt, r.verdictNote, r.gradedBy, now, now)
}

const count = db.prepare(`SELECT COUNT(*) c FROM forecast_events`).get().c
console.log(`迁移完成。forecast_events 表当前 ${count} 条`)
db.close()
