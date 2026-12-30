#!/usr/bin/env node
// 证据链 URL 覆盖率：只读，输出 event_sources 与事件的原文链接覆盖。
// 用途：给采集侧排优先级；不在前端伪造任何 source URL。
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
const args = process.argv.slice(2)
const dbPath = resolve(args.find((a) => a.startsWith('--db='))?.slice(5) ?? 'server/blueline.sqlite')
const json = args.includes('--json')
const db = new DatabaseSync(dbPath, { readOnly: true })
try {
  const rows = db.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN url IS NOT NULL AND url<>'' THEN 1 ELSE 0 END) with_url FROM event_sources`).get()
  const ev = db.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id AND es.url IS NOT NULL AND es.url<>'') THEN 1 ELSE 0 END) with_url FROM events e`).get()
  const top = db.prepare(`SELECT e.story_id AS story_id, COUNT(DISTINCT es.event_id) AS total,
      COUNT(DISTINCT CASE WHEN es.url IS NOT NULL AND es.url<>'' THEN es.event_id END) AS linked
    FROM event_sources es JOIN story_events e ON e.event_id=es.event_id
    GROUP BY e.story_id ORDER BY total DESC LIMIT 12`).all()
  const out = {
    rows: Number(rows.n ?? 0), rowsWithUrl: Number(rows.with_url ?? 0),
    events: Number(ev.n ?? 0), eventsWithUrl: Number(ev.with_url ?? 0),
    rowsCoverage: rows.n ? Number(rows.with_url ?? 0) / Number(rows.n) : 0,
    eventsCoverage: ev.n ? Number(ev.with_url ?? 0) / Number(ev.n) : 0,
    top,
  }
  if (json) console.log(JSON.stringify(out, null, 2))
  else {
    console.log(`event_sources ${out.rowsWithUrl}/${out.rows}（${(out.rowsCoverage * 100).toFixed(1)}%）`)
    console.log(`events ${out.eventsWithUrl}/${out.events}（${(out.eventsCoverage * 100).toFixed(1)}%）`)
    for (const t of top) console.log(`- ${t.story_id}\t${t.linked}/${t.total}`)
  }
} finally { db.close() }
