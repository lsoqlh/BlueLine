#!/usr/bin/env node
// 初始化一个空数据库（基础表 + 增量列 + 旁路表）。
// 服务端首次启动会自动调用同一逻辑；本脚本用于部署前显式初始化/自检。
//
// 用法：node scripts/init-db.mjs [--db=<path>]
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBaseSchema } from '../server/shared/db/schema.mjs'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = process.argv.find((a) => a.startsWith('--db='))
const defaultPath = process.env.BLUE_LINE_DB_FILE && !process.env.BLUE_LINE_DB_FILE.startsWith('/')
  ? resolve(ROOT, 'server', process.env.BLUE_LINE_DB_FILE)
  : resolve(ROOT, 'server', 'blueline.sqlite')
const dbPath = arg ? resolve(arg.slice(5)) : defaultPath

mkdirSync(dirname(dbPath), { recursive: true })
const db = new DatabaseSync(dbPath)
const created = ensureBaseSchema(db)
ensureSchemaExtras(db)
db.close()

if (created) console.log(`[init-db] 已创建基础表结构：${dbPath}`)
else console.log(`[init-db] 数据库已存在且结构完整：${dbPath}`)
