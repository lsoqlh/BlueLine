#!/usr/bin/env node
// 从历史一致性备份恢复 macro_hidden=1 事件丢失的可见专题关联。
// 只 INSERT 当前缺失的 story_events；不改事件文本、不改 macro_hidden、不覆盖现有链接。
// 默认 dry-run；apply 前 VACUUM INTO 备份；--rollback=<plan.json> 只删除该计划插入的链接。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HIDDEN_STORY_IDS } from '../server/shared/mode.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Map(process.argv.slice(2).map((arg) => {
  const m = arg.match(/^--([^=]+)(?:=(.*))?$/)
  return m ? [m[1], m[2] ?? 'true'] : [arg, 'true']
}))
const APPLY = args.has('apply')
const YES = args.get('yes') === 'true'
const ROLLBACK = args.get('rollback') ?? null
if (APPLY && ROLLBACK) throw new Error('--apply 与 --rollback 不能同时使用')
if ((APPLY || ROLLBACK) && !YES) throw new Error('写库需要同时显式传 --yes')
const FROM = args.get('from') ?? null
if (!ROLLBACK && !FROM) throw new Error('必须显式提供 --from=<历史 SQLite 备份>')
const WRITE = APPLY || Boolean(ROLLBACK)
const resolveArg = (value) => resolve(isAbsolute(value) ? value : join(ROOT, value))
const DB_PATH = args.get('db') ? resolveArg(args.get('db')) : join(ROOT, 'server', 'blueline.sqlite')
const SOURCE_PATH = FROM ? resolveArg(FROM) : null
if (!existsSync(DB_PATH)) throw new Error(`数据库不存在：${DB_PATH}`)
if (SOURCE_PATH && !existsSync(SOURCE_PATH)) throw new Error(`历史备份不存在：${SOURCE_PATH}`)
if (SOURCE_PATH === DB_PATH) throw new Error('--from 不能指向当前数据库')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const OUT_DIR = join(ROOT, 'server', 'backups', 'macro-story-links', `${ROLLBACK ? 'rollback' : APPLY ? 'apply' : 'dry-run'}-${stamp}`)
const hidden = new Set(HIDDEN_STORY_IDS)

const db = new DatabaseSync(DB_PATH, { readOnly: !WRITE })
const source = SOURCE_PATH ? new DatabaseSync(SOURCE_PATH, { readOnly: true }) : null
try {
  const visibleStories = new Set(db.prepare('SELECT id FROM stories').all()
    .map((r) => r.id).filter((id) => !hidden.has(id) && !id.startsWith('stock-')))
  const hiddenEvents = new Set(db.prepare('SELECT id FROM events WHERE macro_hidden=1').all().map((r) => r.id))
  const sourceLinks = source ? source.prepare(`
    SELECT event_id, story_id, is_primary, added_by, added_at FROM story_events ORDER BY event_id, story_id
  `).all().filter((r) => hiddenEvents.has(r.event_id) && visibleStories.has(r.story_id)) : []

  function scan() {
    const existing = new Set(db.prepare('SELECT event_id, story_id FROM story_events').all()
      .map((r) => `${r.event_id}\u0000${r.story_id}`))
    const changes = []
    const seen = new Set()
    for (const row of sourceLinks) {
      const key = `${row.event_id}\u0000${row.story_id}`
      if (existing.has(key) || seen.has(key)) continue
      seen.add(key)
      changes.push({
        eventId: row.event_id,
        storyId: row.story_id,
        isPrimary: Number(row.is_primary ?? 0) ? 1 : 0,
        addedBy: String(row.added_by ?? 'macro-gate-recovery'),
        addedAt: String(row.added_at ?? new Date(0).toISOString()),
      })
    }
    return changes
  }
  const signature = (changes) => JSON.stringify(changes.map((c) => [c.eventId, c.storyId]))
  const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`
  function backup() {
    mkdirSync(OUT_DIR, { recursive: true })
    const path = join(OUT_DIR, 'blueline.before.sqlite')
    db.exec(`VACUUM INTO ${sqlString(path)}`)
    return path
  }
  function save(manifest) {
    mkdirSync(OUT_DIR, { recursive: true })
    const path = join(OUT_DIR, 'plan.json')
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return path
  }
  function summary(label, changes, planPath = null, backupPath = null) {
    const stories = new Set(changes.map((c) => c.storyId))
    const events = new Set(changes.map((c) => c.eventId))
    console.log(`[macro-story-links] ${label}`)
    console.log(`  待恢复关联 ${changes.length}；事件 ${events.size}；专题 ${stories.size}`)
    for (const c of changes.slice(0, 16)) console.log(`  restore ${c.eventId} → ${c.storyId}`)
    if (planPath) console.log(`  完整差异：${planPath}`)
    if (backupPath) console.log(`  一致性备份：${backupPath}`)
  }

  if (ROLLBACK) {
    const rollbackPath = resolveArg(ROLLBACK)
    const plan = JSON.parse(readFileSync(rollbackPath, 'utf8'))
    if (!Array.isArray(plan.changes) || !plan.changes.length) throw new Error('回滚差异为空或格式不正确')
    const changes = plan.changes.map((c) => ({
      eventId: String(c.eventId), storyId: String(c.storyId),
      isPrimary: Number(c.isPrimary) ? 1 : 0,
      addedBy: String(c.addedBy ?? ''), addedAt: String(c.addedAt ?? ''),
    }))
    const backupPath = backup()
    const manifest = {
      version: 1, mode: 'rollback', createdAt: new Date().toISOString(),
      database: DB_PATH, sourcePlan: rollbackPath, backup: backupPath, changes,
    }
    const planPath = save(manifest)
    const remove = db.prepare('DELETE FROM story_events WHERE event_id=? AND story_id=?')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const c of changes) {
        if (Number(remove.run(c.eventId, c.storyId).changes ?? 0) !== 1) {
          throw new Error(`关联不存在或已被改变：${c.eventId} → ${c.storyId}；未提交`)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    summary(`已回滚 ${changes.length} 条关联`, changes, planPath, backupPath)
  } else {
    const planned = scan()
    if (!APPLY) {
      const manifest = {
        version: 1, mode: 'restore-dry-run', createdAt: new Date().toISOString(),
        database: DB_PATH, source: SOURCE_PATH, changes: planned,
      }
      const planPath = save(manifest)
      summary('dry-run，未写数据库', planned, planPath)
    } else if (!planned.length) {
      summary('没有缺失关联，未创建备份也未写库', planned)
    } else {
      const backupPath = backup()
      const manifest = {
        version: 1, mode: 'restore-apply', createdAt: new Date().toISOString(),
        database: DB_PATH, source: SOURCE_PATH, backup: backupPath, changes: planned,
      }
      const planPath = save(manifest)
      const insert = db.prepare(`INSERT INTO story_events (story_id,event_id,is_primary,added_by,added_at) VALUES (?,?,?,?,?)`)
      db.exec('BEGIN IMMEDIATE')
      try {
        const current = scan()
        if (signature(current) !== signature(planned)) throw new Error('备份后关联发生变化；已回滚，请重新执行')
        for (const c of planned) {
          const result = insert.run(c.storyId, c.eventId, c.isPrimary, c.addedBy, c.addedAt)
          if (Number(result.changes ?? 0) !== 1) throw new Error(`关联写入失败：${c.eventId} → ${c.storyId}`)
        }
        const verify = db.prepare('SELECT 1 ok FROM story_events WHERE event_id=? AND story_id=?')
        for (const c of planned) if (!verify.get(c.eventId, c.storyId)?.ok) throw new Error(`关联核验失败：${c.eventId}`)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      summary(`已恢复 ${planned.length} 条关联`, planned, planPath, backupPath)
      console.log(`  回滚命令：node scripts/restore-macro-story-links.mjs --rollback=${planPath} --yes`)
    }
  }
} finally {
  source?.close()
  db.close()
}
