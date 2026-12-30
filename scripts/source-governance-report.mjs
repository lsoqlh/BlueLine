#!/usr/bin/env node
// 信源治理报告（T0 层）：只读库，输出每个信源的近 N 天贡献与分层。
// 目的：让“T0 官方 whitelist / 连续零贡献降级”从口头规则变成可核对的清单；
// 本脚本不自动改库（降级是编辑动作，需人工复核），--json 供 cron/日报消费。
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const days = Math.max(1, Number(args.find((a) => a.startsWith('--days='))?.slice(7) ?? 30))
const dbPath = resolve(args.find((a) => a.startsWith('--db='))?.slice(5) ?? 'server/blueline.sqlite')
const json = args.includes('--json')
const db = new DatabaseSync(dbPath, { readOnly: true })
try {
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
  const rows = db.prepare(`
    SELECT s.id, s.name, s.tier, s.score,
           COUNT(DISTINCT es.event_id) AS total,
           SUM(CASE WHEN substr(e.date,1,10) >= ? THEN 1 ELSE 0 END) AS recent,
           MAX(substr(e.date,1,10)) AS last_date
      FROM sources s
      LEFT JOIN event_sources es ON es.source_id = s.id
      LEFT JOIN events e ON e.id = es.event_id
     GROUP BY s.id
     ORDER BY recent DESC, total DESC, s.name
  `).all(since)
  const out = rows.map((r) => ({
    id: r.id, name: r.name, tier: r.tier, score: r.score,
    total: Number(r.total ?? 0), recent: Number(r.recent ?? 0), last_date: r.last_date ?? null,
    // 官方/通讯社零贡献需要人工确认是否停更/换域名；不自动降级。
    zeroContribution: Number(r.recent ?? 0) === 0,
    t0: r.tier === 'official',
  }))
  if (json) {
    console.log(JSON.stringify({ days, since, sources: out, zeroOfficial: out.filter((x) => x.t0 && x.zeroContribution).length }, null, 2))
  } else {
    console.log(`source governance · ${dbPath} · ${days} 天（since ${since}）`)
    for (const x of out.filter((s) => s.zeroContribution).slice(0, 80)) {
      console.log(`- ${x.tier ?? '?'}\t${x.name}\ttotal=${x.total}\tlast=${x.last_date ?? '—'}`)
    }
    console.log(`零贡献 ${out.filter((x) => x.zeroContribution).length}/${out.length}；其中 T0 官方 ${out.filter((x) => x.t0 && x.zeroContribution).length}`)
  }
} finally { db.close() }
