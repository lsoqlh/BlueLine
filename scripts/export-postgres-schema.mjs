// 从当前 SQLite 库生成 PostgreSQL 迁移用的 DDL（初版自动转换）。
// 运行：node scripts/export-postgres-schema.mjs
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'

const db = new DatabaseSync('server/blueline.sqlite')
const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map((r) => r.name)
const out = []
for (const table of tables) {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(table)
  if (!row?.sql) continue
  let sql = String(row.sql)
  sql = sql.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'BIGSERIAL PRIMARY KEY')
  sql = sql.replace(/INTEGER PRIMARY KEY/g, 'BIGINT PRIMARY KEY')
  sql = sql.replace(/\bINTEGER\b/g, 'BIGINT')
  sql = sql.replace(/\bREAL\b/g, 'DOUBLE PRECISION')
  out.push(`${sql};`)
}
writeFileSync('docs/postgres-schema.sql', `${out.join('\n\n')}\n`)
console.log(`wrote docs/postgres-schema.sql (${out.length} tables)`)
