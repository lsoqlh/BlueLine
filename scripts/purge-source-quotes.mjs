#!/usr/bin/env node
// 清理 events.source_quote（版权收口）。
// 新事件已不再落库（server/modules/process/materialize.mjs）；本脚本只处理存量，默认 dry-run。
// 用法：node scripts/purge-source-quotes.mjs [--yes] [--db=server/blueline.sqlite]
// 预测管线默认 FORECAST_SOURCE_QUOTE=0，不清洗也不影响公开面；清洗后原文数字句不可恢复。
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const yes = args.includes('--yes')
const dbPath = resolve(args.find((a) => a.startsWith('--db='))?.slice(5) ?? 'server/blueline.sqlite')
const db = new DatabaseSync(dbPath)
try {
  const n = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE source_quote IS NOT NULL AND source_quote <> ''`).get().n
  console.log(`${dbPath}: source_quote 非空 ${n} 行${yes ? '' : '（dry-run；加 --yes 执行 UPDATE）'}`)
  if (yes && n > 0) {
    db.prepare(`UPDATE events SET source_quote=NULL WHERE source_quote IS NOT NULL AND source_quote <> ''`).run()
    const left = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE source_quote IS NOT NULL AND source_quote <> ''`).get().n
    console.log(`已清理，剩余 ${left} 行（应 = 0）`)
  }
} finally {
  db.close()
}
