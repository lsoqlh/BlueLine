#!/usr/bin/env node
// 回填 entities.name 缺失行（命中率诊断）
// ════════════════════════════════════════════════════════════════════════════
// 背景（20 笔最差 miss 取证报告 数据质量）：`0136.HK`、`688031.SS` 在 entities 里
// `name = NULL`；`002008.SZ`/`002938.SZ`/`300604.SZ` 的 `name` 直接等于代码本身。
// name 是**实体匹配的兜底证据**（buildNameIndex / 事件标题检索 / 前端展示都读它），
// 为空会让「按名检索事件」静默漏掉这些标的。
//
// 本脚本是**零网络零 LLM** 的本地兜底（不替代 scripts/backfill-entity-names.mjs 的
// Yahoo 英文名 + DeepSeek 中文名回填，只是把 NULL 先填成可用值）：
//   name_zh 有 → 用 name_zh；否则 ticker；再否则 ref。
// 幂等：只动 name IS NULL OR name='' 的行；`--normalize-code` 额外把「name 恰等于 ticker」
// 的行也纳入（这类行不是缺失、只是没名字，默认不动以免覆盖人工/回填脚本的成果）。
//
// 用法：
//   node scripts/backfill-entity-name-fallback.mjs [--apply] [--normalize-code]
//   node scripts/backfill-entity-name-fallback.mjs --db=/path/to.sqlite --apply

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')
const APPLY = process.argv.includes('--apply')
const NORMALIZE_CODE = process.argv.includes('--normalize-code')

if (!existsSync(DB)) {
  console.log(`skip: 库不存在 ${DB}`)
  process.exit(0)
}

/** 兜底名选择（纯函数，export 供离线单测）：name_zh > ticker > ref。 */
export function fallbackName({ name_zh: nameZh, ticker, ref } = {}) {
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return pick(nameZh) ?? pick(ticker) ?? pick(ref) ?? null
}

const db = new DatabaseSync(DB)
const all = db.prepare(`SELECT ref, type, name, name_zh, ticker FROM entities`).all()
const targets = []
for (const r of all) {
  const missing = r.name == null || String(r.name).trim() === ''
  const isCode = NORMALIZE_CODE && String(r.name ?? '').trim() === String(r.ticker ?? '').trim() && r.ticker
  if (!missing && !isCode) continue
  const next = fallbackName(r)
  if (!next || next === r.name) continue
  targets.push({ ref: r.ref, from: r.name, to: next, why: missing ? 'missing' : 'code-only' })
}

console.log(`entities 总数：${all.length}｜待回填：${targets.length}（缺失 ${targets.filter((t) => t.why === 'missing').length}／仅代码 ${targets.filter((t) => t.why === 'code-only').length}）`)
for (const t of targets.slice(0, 12)) console.log(`  ${t.ref}: ${t.from === null ? 'NULL' : JSON.stringify(t.from)} → ${JSON.stringify(t.to)}`)
if (targets.length > 12) console.log(`  …其余 ${targets.length - 12} 行`)

if (!APPLY) {
  console.log('\n（dry-run）加 --apply 才会写入。')
  process.exit(0)
}
const now = new Date().toISOString()
const stmt = db.prepare(`UPDATE entities SET name=?, updated_at=? WHERE ref=?`)
let written = 0
db.exec('BEGIN')
try {
  for (const t of targets) written += stmt.run(t.to, now, t.ref).changes
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  console.error(`写入失败已回滚：${err.message}`)
  process.exit(1)
}
console.log(`\n已回填 ${written} 行（name 兜底；英文/中文正式名仍由 backfill-entity-names.mjs 负责）。`)
