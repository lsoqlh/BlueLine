#!/usr/bin/env node
// partial 行复评可行性普查（数据采集）。
//
// 只读、零 LLM、零写库：统计近 N 天已裁决为 partial 的预测行分布，供
// FORECAST_REVIEW_PARTIAL 试跑设计选样（见 历史记录
// forecast-model-v41-trial-design-.md）。
//
// 输出三块：
//   ① 总量与构成（按 graded_by / date_precision / date_sensitivity / 月份 / 专题）
//   ② 可复评性——graded_by='llm' 且故事时间线在该预测日之后仍有证据行的行数
//      （无更晚证据的行复评无新增信息，试跑选样建议排除；code 裁决行设计上不复评）
//   ③ 样本清单（--limit，默认 15 条）
//
// 用法：
//   node scripts/forecast-partial-recheck.mjs                 # 人类可读，近 90 天
//   node scripts/forecast-partial-recheck.mjs --days=0        # 不限窗口
//   node scripts/forecast-partial-recheck.mjs --limit=50 --json
//
// 注意：本工具不执行复评、不写库。复评机制在 server/pipeline.mjs
// gradeStoryPredictions 内（flag FORECAST_REVIEW_PARTIAL=1 开启，默认关）。
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { stockStoryId } from '../server/shared/db/access.mjs'

const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}
const asJson = process.argv.includes('--json')
const days = Math.max(0, Number(arg('days', '90')) || 0)
const limit = Math.max(1, Number(arg('limit', '15')) || 15)

const db = new DatabaseSync(DB_FILE, { readOnly: true })
db.exec('PRAGMA busy_timeout=15000;')
const q = (sql, ...params) => db.prepare(sql).all(...params)
const q1 = (sql, ...params) => db.prepare(sql).get(...params)

const today = new Date().toISOString().slice(0, 10)
const cutoff = days > 0 ? new Date(Date.now() - days * 86400_000).toISOString() : null

// 全部活跃 partial 行（不限窗口），再按 verdict_at（缺则 created_at）切窗口。
const rows = q(`
  SELECT id, story_id, date, date_precision, date_sensitivity, title, confidence,
         verdict_at, verdict_note, graded_by, created_at, tickers
  FROM forecast_events
  WHERE kind='event' AND pred_type='result' AND verdict='partial' AND superseded_at IS NULL
  ORDER BY COALESCE(verdict_at, created_at) DESC`)
const inWindow = cutoff ? rows.filter((r) => String(r.verdict_at ?? r.created_at ?? '') >= cutoff) : rows

// ticker 反查表（stock story id 是有损小写归一，用 stockStoryId 正查建映射，不做反推）
const tickerByStoryId = new Map()
for (const e of q(`SELECT ticker FROM entities WHERE type='company' AND ticker IS NOT NULL`)) {
  tickerByStoryId.set(stockStoryId(e.ticker), e.ticker)
}

// 更晚证据行数：与 gradeStoryPredictions 同源口径——topic 走 story_events、stock 走
// event_entities；剔除日历注入（srv-cal-/srv-macro-，日历事实不是「实际发生」的动态）。
// A/H 多页实体的跨页事件并集（entityGroupTickers）不计入——普查是下界，注明即可。
function laterEvidenceCount(r) {
  const after = String(r.date ?? '').slice(0, 10)
  const storyId = String(r.story_id ?? '')
  const ticker = tickerByStoryId.get(storyId)
  const notCal = `e.id NOT LIKE 'srv-cal-%' AND e.id NOT LIKE 'srv-macro-%'`
  try {
    if (ticker) {
      return q1(`SELECT COUNT(*) AS c FROM event_entities ee JOIN events e ON e.id=ee.event_id
                 WHERE ee.entity_ref=? AND e.date > ? AND e.date <= ? AND ${notCal}`, ticker, after, today).c
    }
    return q1(`SELECT COUNT(*) AS c FROM story_events se JOIN events e ON e.id=se.event_id
               WHERE se.story_id=? AND e.date > ? AND e.date <= ? AND ${notCal}`, storyId, after, today).c
  } catch { return -1 } // 表缺失/查询失败 → 未知，如实标 -1
}

const byCount = (list, keyOf) => {
  const m = new Map()
  for (const r of list) {
    const k = keyOf(r) ?? '(空)'
    m.set(k, (m.get(k) ?? 0) + 1)
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}
const monthOf = (r) => String(r.verdict_at ?? r.created_at ?? '').slice(0, 7)

const enriched = inWindow.map((r) => ({ ...r, laterEvidence: laterEvidenceCount(r) }))
const llmRows = enriched.filter((r) => r.graded_by === 'llm')
const recheckable = llmRows.filter((r) => r.laterEvidence > 0)
const noEvidence = llmRows.filter((r) => r.laterEvidence === 0)
const codeRows = enriched.filter((r) => r.graded_by === 'code')

const report = {
  db: DB_FILE,
  asOf: today,
  windowDays: days || 'all',
  cutoff,
  partialTotalActive: rows.length,
  partialInWindow: inWindow.length,
  byGradedBy: Object.fromEntries(byCount(enriched, (r) => r.graded_by ?? 'null')),
  byDatePrecision: Object.fromEntries(byCount(enriched, (r) => r.date_precision)),
  byDateSensitivity: Object.fromEntries(byCount(enriched, (r) => r.date_sensitivity)),
  byMonth: Object.fromEntries(byCount(enriched, monthOf)),
  byStory: byCount(enriched, (r) => r.story_id).slice(0, 20),
  recheckScope: {
    llmRows: llmRows.length,
    recheckable: recheckable.length,
    noLaterEvidence: noEvidence.length,
    codeExcluded: codeRows.length,
  },
  samples: enriched.slice(0, limit).map((r) => ({
    id: r.id, storyId: r.story_id, date: String(r.date ?? '').slice(0, 10),
    precision: r.date_precision, sensitivity: r.date_sensitivity, gradedBy: r.graded_by,
    verdictAt: r.verdict_at, laterEvidence: r.laterEvidence,
    title: r.title, note: r.verdict_note,
  })),
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const pct = (n, d) => (d > 0 ? ` (${((n / d) * 100).toFixed(1)}%)` : '')
  console.log(`== partial 复评普查（只读，零 LLM）==`)
  console.log(`库：${DB_FILE}`)
  console.log(`口径：kind='event' pred_type='result' verdict='partial' superseded_at IS NULL；窗口 ${days ? `近 ${days} 天（verdict_at ≥ ${cutoff.slice(0, 10)}）` : '不限'}`)
  console.log(`\n总量：活跃 partial ${rows.length} 条，窗口内 ${inWindow.length} 条`)
  console.log(`\n按裁决方式：`)
  for (const [k, n] of byCount(enriched, (r) => r.graded_by ?? 'null')) {
    console.log(`  ${k.padEnd(10)} ${String(n).padStart(4)}${pct(n, inWindow.length)}${k === 'code' ? '  ← 设计上不复评（确定性优先）' : ''}`)
  }
  console.log(`\n按日期精度：${byCount(enriched, (r) => r.date_precision).map(([k, n]) => `${k}:${n}`).join('  ') || '（无）'}`)
  console.log(`按敏感度：  ${byCount(enriched, (r) => r.date_sensitivity).map(([k, n]) => `${k}:${n}`).join('  ') || '（无）'}`)
  console.log(`按月：      ${byCount(enriched, monthOf).map(([k, n]) => `${k}:${n}`).join('  ') || '（无）'}`)
  console.log(`\n可复评性（llm 行 × 故事在该预测日之后仍有证据行）：`)
  console.log(`  可复评 ${recheckable.length} / llm ${llmRows.length}；无更晚证据 ${noEvidence.length}（复评无新增信息，建议排除）`)
  console.log(`\nTop 专题：`)
  for (const [k, n] of byCount(enriched, (r) => r.story_id).slice(0, 10)) console.log(`  ${String(n).padStart(3)}  ${k}`)
  console.log(`\n样本（前 ${Math.min(limit, enriched.length)} 条）：`)
  for (const [i, r] of enriched.slice(0, limit).entries()) {
    console.log(`  [${i + 1}] ${String(r.date ?? '').slice(0, 10)} ${r.date_precision}/${r.date_sensitivity} ${r.graded_by} ev=${r.laterEvidence}｜${String(r.title ?? '').slice(0, 60)}`)
    if (r.verdict_note) console.log(`      note: ${String(r.verdict_note).slice(0, 100)}`)
  }
  console.log(`\n提示：本工具只普查不执行复评。复评机制见 server/pipeline.mjs gradeStoryPredictions（FORECAST_REVIEW_PARTIAL=1 开启，默认关）。`)
}
