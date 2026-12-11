#!/usr/bin/env node
// SAVEPOINT 前后故障注入回归：只在 workspace 临时库运行，结束清理。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-persist-'))
const dbPath = join(workdir, 'persist.sqlite')
process.env.BLUE_LINE_DB_FILE = dbPath

const migration = readFileSync(join(ROOT, 'server/shared/db/schema.mjs'), 'utf8')
const ddl = [...migration.matchAll(/CREATE TABLE (?!IF NOT EXISTS meta|IF NOT EXISTS state_info)[\s\S]*?\);/g)].map((m) => m[0])
assert.ok(ddl.length >= 9, '规范化 schema 真源解析失败')
const db = new DatabaseSync(dbPath)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;')
for (const sql of ddl) db.exec(sql)
db.exec(`
  ALTER TABLE stories_v2 RENAME TO stories;
  ALTER TABLE sources_v2 RENAME TO sources;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)

const { persistState, ensureSchemaExtras } = await import('../server/shared/db/access.mjs')
ensureSchemaExtras(db)

const story = (id) => ({
  id, kind: 'topic', title: id, dek: '', status: 'active', urgency: 3,
  tags: [], tickers: [], lastRefreshed: 0, nextRefreshIn: 0, events: [],
})
const state = (id) => ({ stories: [story(id)], sources: [], meta: {} })
let recovered = 0
function proveWritable(label) {
  assert.equal(db.isTransaction, false, `${label}: 连接残留事务`)
  const id = `recovered-${++recovered}`
  persistState(db, state(id))
  assert.ok(db.prepare('SELECT 1 AS ok FROM stories WHERE id=?').get(id), `${label}: 后续写未落库`)
  console.log(`ok - ${label}: 抛错后连接可继续写`)
}

try {
  persistState(db, state('baseline'))
  let contextCalls = 0
  const before = story('before-context')
  Object.defineProperty(before, 'events', { get() { throw new Error('injected before buildWriteContext') } })
  assert.throws(
    () => persistState(db, { stories: [before], sources: [], meta: {} }, {
      buildWriteContextImpl() { contextCalls++; throw new Error('must not run') },
    }),
    /injected before buildWriteContext/,
  )
  assert.equal(contextCalls, 0, '前置故障不应进入 buildWriteContext')
  proveWritable('buildWriteContext 前故障')

  assert.throws(
    () => persistState(db, state('inside-context'), {
      buildWriteContextImpl() { throw new Error('injected inside buildWriteContext') },
    }),
    /injected inside buildWriteContext/,
  )
  proveWritable('buildWriteContext 内故障')

  db.exec('BEGIN IMMEDIATE;')
  assert.throws(
    () => persistState(db, state('nested-context'), {
      buildWriteContextImpl() { throw new Error('injected nested context failure') },
    }),
    /injected nested context failure/,
  )
  assert.equal(db.isTransaction, true, '嵌套失败不得替调用方回滚外层事务')
  db.exec('ROLLBACK;')
  proveWritable('嵌套事务故障')

  console.log('PASS - SAVEPOINT 全语句收尾与恢复写回归')
} finally {
  if (db.isTransaction) db.exec('ROLLBACK;')
  db.close()
  rmSync(workdir, { recursive: true, force: true })
}
