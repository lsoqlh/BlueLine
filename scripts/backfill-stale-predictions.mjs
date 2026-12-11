#!/usr/bin/env node
// one-off：把到期超过 N 天仍无裁决的可见 topic 事件预测归档为 unverifiable。
// 用法：node scripts/backfill-stale-predictions.mjs [--days=7] [--apply]
// 默认 dry-run 只打印候选；--apply 前自动备份 DB。
import { copyFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backfillStaleEventPredictions } from '../server/pipeline.mjs'
import { isMacro } from '../server/shared/mode.mjs'

const args = new Map(process.argv.slice(2).map((a) => { const [k, v = 'true'] = a.replace(/^--/, '').split('='); return [k, v] }))
const days = Math.max(1, Number(args.get('days') ?? 7) || 7)
const apply = args.get('apply') === 'true'
if (!isMacro()) { console.error('[backfill] BLUE_LINE_PRODUCT_MODE 不是 macro，退出'); process.exit(2) }
const here = dirname(fileURLToPath(import.meta.url))
const dbPath = process.env.BLUE_LINE_GATE_DB || join(here, '..', 'server', 'blueline.sqlite')
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(new Date())
const db = new DatabaseSync(dbPath, { readOnly: !apply })

if (!apply) {
  // dry-run 复用同一函数但不写库：函数没有 dry-run，改为只计数候选（与函数同口径）。
  const cutoff = new Date(+new Date(`${today}T00:00:00Z`) - days * 86400_000).toISOString().slice(0, 10)
  const rows = db.prepare(`SELECT f.id, f.story_id, f.date, f.date_precision, f.date_sensitivity, f.created_at, s.kind
    FROM forecast_events f JOIN stories s ON s.id=f.story_id
    WHERE f.kind='event' AND f.pred_type='result' AND f.verdict IS NULL AND f.superseded_at IS NULL AND s.kind='topic'`).all()
  const hidden = new Set(['IDX-CSI300', 'IDX-HSI', 'IDX-HSTECH', 'IDX-US', 'IDX-SSE', 'IDX-HSCEI', 'IDX-HXC', 'IDX-VHSI'])
  const { forecastWindowEnd } = await import('../server/modules/process/util.mjs')
  let n = 0
  for (const r of rows) {
    if (hidden.has(r.story_id)) continue
    const due = r.date_sensitivity === 'date_insensitive'
      ? new Date(+new Date(`${String(r.created_at ?? '').slice(0, 10)}T00:00:00Z`) + 14 * 86400_000).toISOString().slice(0, 10)
      : forecastWindowEnd(r.date, r.date_precision ?? 'day')
    if (due < cutoff) n++
  }
  console.log(`[backfill] dry-run · today=${today} · days=${days} · 候选 ${n} 条；确认后加 --apply`)
  db.close(); process.exit(0)
}

const backup = `${dbPath}.bak-backfill-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(dbPath, backup)
console.log(`[backfill] backup → ${backup}`)
const n = backfillStaleEventPredictions(db, { today, days })
console.log(`[backfill] applied ${n} row(s) → unverifiable`)
db.close()
