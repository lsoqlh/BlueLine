#!/usr/bin/env node
// ci-exempt: 需只读打开本机 server/blueline.sqlite 生产库，离线 CI 无此数据源。
// 宏观形态红线扫描。
//
// 用途：上线前/后检查“保留专题 + 新事件”是否仍出现价格/交易语言。
// 只读：以只读方式打开 server/blueline.sqlite，不写任何表。
//
// 用法：
//   node scripts/check-macro-redline.mjs            # 近 7 天事件 + 全部专题
//   node scripts/check-macro-redline.mjs --days=30  # 近 30 天事件
//   node scripts/check-macro-redline.mjs --json     # 机检输出
//

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { MACRO_REDLINE_RE, MACRO_REDLINE_TERMS, isMacroRedlineText } from '../server/shared/mode.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB = join(__dirname, '..', 'server', 'blueline.sqlite')

// 只读扫描不在 SQL 里预套当前正则；正负控制由 test-macro-content-gate.mjs 独立执行。

const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const days = Math.max(1, Number(args.get('days') ?? 7) || 7)
const json = args.has('json')

if (!existsSync(DB)) {
  console.error(`[redline] db not found: ${DB}`)
  process.exit(2)
}

const db = new DatabaseSync(DB, { readOnly: true })
const re = MACRO_REDLINE_RE

const HIDDEN_STORY_IDS = new Set(['IDX-CSI300', 'IDX-HSI', 'IDX-HSTECH', 'IDX-US', 'IDX-SSE', 'IDX-HSCEI', 'IDX-HXC', 'IDX-VHSI'])
const hits = []
const check = (kind, id, label, text) => {
  const s = String(text ?? '')
  if (!isMacroRedlineText(s)) return
  const m = s.match(re)
  hits.push({ kind, id, label, term: m?.[0] ?? '价格/交易语境', text: s.slice(0, 120) })
}

// 专题：标题/副标题/检索词
try {
  const rows = db.prepare(`SELECT id, title, dek, query, query_en FROM stories`).all()
  for (const r of rows) {
    if (HIDDEN_STORY_IDS.has(r.id)) continue
    check('story', r.id, 'title', r.title)
    check('story', r.id, 'dek', r.dek)
    check('story', r.id, 'query', r.query)
    check('story', r.id, 'query_en', r.query_en)
  }
} catch (err) {
  console.error(`[redline] stories scan failed: ${err.message}`)
}

// 事件：近 N 天
try {
  const since = new Date(Date.now() - days * 86400_000).toISOString()
  // 只扫“至少有一个可见 topic 锚点”的事件（与 /api/feed 的 macro 候选集同口径）；
  const hiddenList = [...HIDDEN_STORY_IDS].map((id) => `'${id}'`).join(', ')
  const rows = db.prepare(`
    SELECT e.id, e.title, e.summary, e.created_at FROM events e
    WHERE e.created_at >= ?
      AND COALESCE(e.macro_hidden, 0) = 0
      AND EXISTS (
        SELECT 1 FROM story_events se JOIN stories s ON s.id = se.story_id
        WHERE se.event_id = e.id AND s.id NOT IN (${hiddenList})
      )
    ORDER BY e.created_at DESC
  `).all(since)
  for (const r of rows) {
    check('event', r.id, 'title', r.title)
    check('event', r.id, 'summary', r.summary)
  }
} catch (err) {
  console.error(`[redline] events scan failed: ${err.message}`)
}

db.close()

if (json) {
  console.log(JSON.stringify({ days, banned: MACRO_REDLINE_TERMS, hits, count: hits.length }, null, 2))
} else if (!hits.length) {
  console.log(`[redline] OK：近 ${days} 天事件与全部专题未命中 ${MACRO_REDLINE_TERMS.length} 个禁用词`)
} else {
  console.log(`[redline] FAIL：${hits.length} 处命中（近 ${days} 天）`)
  for (const h of hits.slice(0, 100)) {
    console.log(`  · ${h.kind}:${h.id} ${h.label} — “${h.term}” — ${h.text}`)
  }
  if (hits.length > 100) console.log(`  … 其余 ${hits.length - 100} 条省略`)
}

process.exit(hits.length ? 1 : 0)
