#!/usr/bin/env node
// 初始化一个空数据库（基础表 + 增量列 + 旁路表）。
// 服务端首次启动会自动调用同一逻辑；本脚本用于部署前显式初始化/自检。
//
// 用法：node scripts/init-db.mjs [--db=<path>]
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { databaseArgument } from '../server/shared/db/paths.mjs'
import { spawnSync } from 'node:child_process'
import { ensureBaseSchema } from '../server/shared/db/schema.mjs'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'

const dbPath = databaseArgument(process.argv.slice(2))
const cli = spawnSync(process.env.SQLITE_BIN || 'sqlite3', ['--version'], { timeout: 5000 })
if (cli.status !== 0) console.warn('[init-db] Analytics and feedback need the sqlite3 CLI. Install sqlite3 or set SQLITE_BIN. Native database initialization can proceed.')

mkdirSync(dirname(dbPath), { recursive: true })
const db = new DatabaseSync(dbPath)
let created
try {
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
  created = ensureBaseSchema(db)
  const columns = db.prepare('PRAGMA table_info(stories)').all()
  if (!columns.length || columns.some(c => c.name === 'data')) throw new Error('Incomplete or legacy schema. Run server/shared/db/cutover.mjs on the database first.')
  ensureSchemaExtras(db)
  db.exec('COMMIT')
} finally {
  if (db.isTransaction) db.exec('ROLLBACK')
  db.close()
}

if (created) console.log(`[init-db] 已创建基础表结构：${dbPath}`)
else console.log(`[init-db] 数据库已存在且结构完整：${dbPath}`)
