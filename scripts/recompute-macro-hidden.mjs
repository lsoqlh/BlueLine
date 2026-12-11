#!/usr/bin/env node
// 按当前宏观文本闸双向重算 events.macro_hidden。
// 默认 dry-run：只读数据库，在 server/backups 下写完整差异 JSON。
// apply：先 VACUUM INTO 一致性备份，再单事务只更新 macro_hidden；支持按差异 JSON 回滚。
// 不修改标题、摘要、关联、预测或任何其它列，也不调用旧的单向清洗脚本。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HIDDEN_STORY_IDS, isMacroRedlineText } from '../server/shared/mode.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Map(process.argv.slice(2).map((arg) => {
  const m = arg.match(/^--([^=]+)(?:=(.*))?$/)
  return m ? [m[1], m[2] ?? 'true'] : [arg, 'true']
}))
const APPLY = args.has('apply')
const YES = args.get('yes') === 'true'
const ROLLBACK = args.get('rollback') ?? null
if (APPLY && ROLLBACK) throw new Error('--apply 与 --rollback 不能同时使用')
const WRITE = APPLY || Boolean(ROLLBACK)
if (WRITE && !YES) throw new Error('写库需要同时显式传 --yes')

const dbArg = args.get('db')
const DB_PATH = resolve(dbArg ? (isAbsolute(dbArg) ? dbArg : join(ROOT, dbArg)) : join(ROOT, 'server', 'blueline.sqlite'))
if (!existsSync(DB_PATH)) throw new Error(`数据库不存在：${DB_PATH}`)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const OUT_ROOT = join(ROOT, 'server', 'backups', 'macro-hidden-recompute')
const OUT_DIR = join(OUT_ROOT, `${ROLLBACK ? 'rollback' : APPLY ? 'apply' : 'dry-run'}-${stamp}`)
const hiddenSql = HIDDEN_STORY_IDS.map((id) => `'${id.replaceAll("'", "''")}'`).join(', ')

const db = new DatabaseSync(DB_PATH, { readOnly: !WRITE })
try {
  const cols = db.prepare('PRAGMA table_info(events)').all().map((r) => r.name)
  if (!cols.includes('macro_hidden')) {
    throw new Error('events.macro_hidden 不存在；请先执行既有幂等迁移，本脚本不擅自改表结构')
  }

  function scan() {
    // 扫描所有至少有一个可见专题锚点的事件，包括当前 macro_hidden=0 的行
    // 这样“未标记但命中新口径”与“旧标记误杀”会在同一次重算中双向收敛。
    const rows = db.prepare(`
      SELECT e.id, e.title, e.summary, e.macro_hidden
      FROM events e
      WHERE EXISTS (
        SELECT 1 FROM story_events se JOIN stories s ON s.id = se.story_id
        WHERE se.event_id = e.id
          AND s.id NOT IN (${hiddenSql})
          AND s.id NOT LIKE 'stock-%'
      )
      ORDER BY e.id ASC
    `).all()
    const changes = []
    let keep = 0
    let keepVisible = 0
    let keepHidden = 0
    for (const row of rows) {
      const before = Number(row.macro_hidden ?? 0) ? 1 : 0
      const after = isMacroRedlineText(row.title, row.summary) ? 1 : 0
      if (before === after) {
        keep++
        if (after) keepHidden++
        else keepVisible++
        continue
      }
      changes.push({
        id: row.id,
        before,
        after,
        action: after ? 'hide' : 'restore',
        title: String(row.title ?? ''),
        summary: String(row.summary ?? ''),
      })
    }
    const restore = changes.filter((c) => c.action === 'restore').length
    return {
      candidates: rows.length,
      counts: {
        restore,
        hide: changes.length - restore,
        keep,
        keepVisible,
        keepHidden,
        targetVisible: keepVisible + restore,
        targetHidden: keepHidden + changes.length - restore,
      },
      changes,
    }
  }

  const signature = (changes) => JSON.stringify(changes.map(({ id, before, after }) => ({ id, before, after })))
  const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`
  function consistentBackup() {
    mkdirSync(OUT_DIR, { recursive: true })
    const backupPath = join(OUT_DIR, 'blueline.before.sqlite')
    // VACUUM INTO 生成包含已 checkpoint/未 checkpoint WAL 内容的一致独立快照
    // 不能只 copy 主库文件，否则活服务 WAL 中的最新行可能缺失。
    db.exec(`VACUUM INTO ${sqlString(backupPath)}`)
    return backupPath
  }
  function saveManifest(manifest) {
    mkdirSync(OUT_DIR, { recursive: true })
    const path = join(OUT_DIR, 'plan.json')
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return path
  }
  function printSummary(label, plan, planPath = null, backupPath = null) {
    console.log(`[macro-hidden] ${label}`)
    console.log(`  候选 ${plan.candidates}；恢复 ${plan.counts.restore}；新增隐藏 ${plan.counts.hide}；不变 ${plan.counts.keep}`)
    console.log(`  重算后可见 ${plan.counts.targetVisible}；隐藏 ${plan.counts.targetHidden}`)
    for (const action of ['restore', 'hide']) {
      const examples = plan.changes.filter((c) => c.action === action).slice(0, 12)
      for (const c of examples) console.log(`  ${action} ${c.id} — ${c.title}`)
    }
    if (planPath) console.log(`  完整差异：${planPath}`)
    if (backupPath) console.log(`  一致性备份：${backupPath}`)
  }
  function updateRows(changes, fromKey, toKey) {
    const update = db.prepare(`UPDATE events SET macro_hidden=? WHERE id=? AND macro_hidden=?`)
    for (const change of changes) {
      const result = update.run(change[toKey], change.id, change[fromKey])
      if (Number(result.changes ?? 0) !== 1) throw new Error(`并发变化或缺行：${change.id}；未提交任何更新`)
    }
    const verify = db.prepare('SELECT macro_hidden FROM events WHERE id=?')
    for (const change of changes) {
      const actual = Number(verify.get(change.id)?.macro_hidden ?? 0) ? 1 : 0
      if (actual !== change[toKey]) throw new Error(`写入后核验失败：${change.id}`)
    }
  }

  if (ROLLBACK) {
    const rollbackPath = resolve(isAbsolute(ROLLBACK) ? ROLLBACK : join(ROOT, ROLLBACK))
    const source = JSON.parse(readFileSync(rollbackPath, 'utf8'))
    if (!Array.isArray(source.changes)) throw new Error('回滚文件缺 changes 数组')
    const changes = source.changes.map((c) => ({
      id: String(c.id), before: Number(c.before) ? 1 : 0, after: Number(c.after) ? 1 : 0,
      title: String(c.title ?? ''), summary: String(c.summary ?? ''),
    }))
    if (!changes.length) throw new Error('差异为空，无需回滚')
    const backupPath = consistentBackup()
    const rollbackManifest = {
      version: 1,
      mode: 'rollback',
      createdAt: new Date().toISOString(),
      sourcePlan: rollbackPath,
      database: DB_PATH,
      backup: backupPath,
      candidates: changes.length,
      counts: { restore: changes.length, hide: 0, keep: 0 },
      changes: changes.map((c) => ({ ...c, before: c.after, after: c.before, action: c.before ? 'hide' : 'restore' })),
    }
    const planPath = saveManifest(rollbackManifest)
    db.exec('BEGIN IMMEDIATE')
    try {
      updateRows(changes, 'after', 'before')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    printSummary(`已按差异回滚 ${changes.length} 行（只写 macro_hidden）`, rollbackManifest, planPath, backupPath)
  } else {
    const planned = scan()
    if (!WRITE) {
      const manifest = {
        version: 1,
        mode: 'recompute-dry-run',
        createdAt: new Date().toISOString(),
        database: DB_PATH,
        policy: 'isMacroRedlineText(title, summary)',
        ...planned,
      }
      const planPath = saveManifest(manifest)
      printSummary('dry-run，未写数据库', planned, planPath)
    } else if (!planned.changes.length) {
      printSummary('无需更新，未创建备份也未写库', planned)
    } else {
      const backupPath = consistentBackup()
      const manifest = {
        version: 1,
        mode: 'recompute-apply',
        createdAt: new Date().toISOString(),
        database: DB_PATH,
        backup: backupPath,
        policy: 'isMacroRedlineText(title, summary)',
        ...planned,
      }
      const planPath = saveManifest(manifest)
      db.exec('BEGIN IMMEDIATE')
      try {
        const current = scan()
        if (signature(current.changes) !== signature(planned.changes)) {
          throw new Error('备份后数据发生变化；已回滚，未更新。请重新 dry-run/apply')
        }
        updateRows(planned.changes, 'before', 'after')
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      printSummary(`已重算 ${planned.changes.length} 行（只写 macro_hidden）`, planned, planPath, backupPath)
      console.log(`  回滚命令：node scripts/recompute-macro-hidden.mjs --rollback=${planPath} --yes`)
    }
  }
} finally {
  db.close()
}
