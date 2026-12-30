#!/usr/bin/env node
// 清理存量 U+FFFD 乱码（�）：LLM 生成时对某些中文 token 失败输出替换符，落库后前端显示乱码。
// 901 条 events + 71 条 stories 受影响。策略：直接删除乱码字符（宁可缺字不留乱码）。
// 用法
// node scripts/clean-mojibake.mjs # dry-run 报告受影响行数
// node scripts/clean-mojibake.mjs --yes # 执行清理
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

const BAD = /[�￼￾￿￰-￸]/g
const clean = (s) => (typeof s === 'string' ? s.replace(BAD, '').replace(/\s{2,}/g, ' ') : s)

const badEvents = db.prepare(`SELECT id, title, summary FROM events WHERE title LIKE '%�%' OR summary LIKE '%�%'`).all()
const badStories = db.prepare(`SELECT id, title, dek FROM stories WHERE title LIKE '%�%' OR dek LIKE '%�%'`).all()
const badEntities = db.prepare(`SELECT ref, name, name_zh FROM entities WHERE name LIKE '%�%' OR name_zh LIKE '%�%'`).all()

console.log(`受影响：events ${badEvents.length} · stories ${badStories.length} · entities ${badEntities.length}`)

if (!yes) {
  console.log('dry-run：加 --yes 执行（只删乱码字符，不改结构）。')
  db.close()
  process.exit(0)
}

let fixed = 0
for (const r of badEvents) {
  const title = clean(r.title)
  const summary = clean(r.summary)
  if (title !== r.title || summary !== r.summary) {
    db.prepare(`UPDATE events SET title=?, summary=? WHERE id=?`).run(title, summary, r.id)
    fixed++
  }
}
for (const r of badStories) {
  const title = clean(r.title)
  const dek = clean(r.dek)
  if (title !== r.title || dek !== r.dek) {
    db.prepare(`UPDATE stories SET title=?, dek=? WHERE id=?`).run(title, dek, r.id)
    fixed++
  }
}
for (const r of badEntities) {
  const name = clean(r.name)
  const name_zh = clean(r.name_zh)
  if (name !== r.name || name_zh !== r.name_zh) {
    db.prepare(`UPDATE entities SET name=?, name_zh=? WHERE ref=?`).run(name, name_zh, r.ref)
    fixed++
  }
}

// 更新 savedAt 让 ETag 失效
try {
  db.prepare(`UPDATE state_info SET value = ? WHERE key = 'savedAt'`).run(new Date().toISOString())
} catch { /* ignore */ }

const remaining = db.prepare(`SELECT COUNT(*) FROM events WHERE title LIKE '%�%' OR summary LIKE '%�%'`).get()['COUNT(*)']
console.log(`已清理 ${fixed} 行，剩余乱码行：${remaining}`)
db.close()
