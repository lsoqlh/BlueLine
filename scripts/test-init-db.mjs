#!/usr/bin/env node
// 空库初始化回归：从零建库、幂等、关键表齐全。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { ensureBaseSchema } from '../server/shared/db/schema.mjs'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'

const dir = mkdtempSync(join(tmpdir(), 'bl-init-db-'))
const dbPath = join(dir, 'fresh.sqlite')
let db
try {
  db = new DatabaseSync(dbPath)
  assert.equal(ensureBaseSchema(db), true, '空库应被初始化')
  ensureSchemaExtras(db)
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
  for (const t of ['events', 'stories', 'sources', 'story_events', 'event_sources', 'entities', 'meta', 'state_info']) {
    assert.ok(tables.has(t), `缺表：${t}`)
  }
  assert.ok(!tables.has('stories_v2'), '镜像表应已改名')
  assert.equal(ensureBaseSchema(db), false, '重复初始化应幂等')

  // 最小写入/读取：事件落表后可查回
  db.prepare(`INSERT INTO events (id, date, title, summary, created_at, updated_at) VALUES (?,?,?,?,?,?)`)
    .run('e1', '2026-01-01T00:00:00Z', 't', 's', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  assert.equal(db.prepare('SELECT count(*) c FROM events').get().c, 1)
  db.close(); db = null
  console.log('PASS: 空库初始化（建表 / 幂等 / 读写）')
} finally {
  try { db?.close() } catch { /* 已关闭 */ }
  rmSync(dir, { recursive: true, force: true })
}
