#!/usr/bin/env node
// 存量清理：删除「CJK 子串碰撞」造成的误链（origin='evidence'）。
//
// 判据（与写路径同源，幂等、可反复运行）：对每一行 origin='evidence' 的 event_entities
// 旧口径（清空自动碰撞表 CJK_COLLISION_SHADOWS）判 evidence 且 新口径判 reject
//   → 该行只被「子串碰撞 bug」支撑，删除。
// 只动 origin='evidence'：origin='stock-sweep'（属主结构性事实）/ 'calendar' / 'llm-name'
// 等不由 linkVerdict 产生，不在本脚本职责内（见脚本尾部的 --report-sweep 只读清单）。
//
// 用法
// node scripts/clean-cjk-substring-stale-links.mjs # dry-run（默认，不改库）
// node scripts/clean-cjk-substring-stale-links.mjs --yes # 执行删除
//   node scripts/clean-cjk-substring-stale-links.mjs --yes --relink-orphans
//        # 额外：对删完会变成「零实体链接」的事件，用 evidenceTickersWith 重新补上正确的实体链
//        # （同一份词典/裁决，绝不臆造；补不出就不补，事件留在专题时间线上）
// BLUE_LINE_DB=/path/to/copy.sqlite node ... --yes # 先拿副本演练
//
// 执行前置（项目纪律）：先 stop blueline 服务（cron 会并发写 event_entities）
// 执行完再 start；或用副本演练确认清单后再对主库执行。
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildDynamicEntityTerms, buildCjkCollisionShadows, installCjkCollisionShadows,
  linkVerdict, evidenceTickersWith,
} from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_PATH = process.env.BLUE_LINE_DB ?? join(__dirname, '../server/blueline.sqlite')
const args = process.argv.slice(2)
const YES = args.includes('--yes')
const RELINK = args.includes('--relink-orphans')

const db = new DatabaseSync(DB_PATH)
const entityRows = db.prepare('SELECT ref, ticker, name, name_zh, aliases FROM entities').all()
const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
const autoTable = buildCjkCollisionShadows(dict)

const all = db.prepare(`SELECT ee.entity_ref AS ref, ee.event_id AS id, ee.origin, e.title, e.summary
                        FROM event_entities ee JOIN events e ON e.id = ee.event_id`).all()

// ── 1) 待删清单：origin='evidence' 且「只有碰撞 bug 支撑」────────────────────
const victims = []
for (const l of all) {
  if (l.origin !== 'evidence' || !dict[l.ref]) continue
  const text = `${l.title ?? ''} ${l.summary ?? ''}`
  installCjkCollisionShadows(autoTable)
  if (linkVerdict(dict, l.ref, text, { title: l.title }) !== 'reject') continue
  installCjkCollisionShadows(new Map()) // 旧口径
  const old = linkVerdict(dict, l.ref, text, { title: l.title })
  installCjkCollisionShadows(autoTable)
  if (old === 'evidence') victims.push(l)
}
const byRef = {}
for (const v of victims) byRef[v.ref] = (byRef[v.ref] ?? 0) + 1
console.log(`库：${DB_PATH}`)
console.log(`待删误链 ${victims.length} 行（origin='evidence'，旧 evidence → 新 reject）`)
for (const [r, n] of Object.entries(byRef).sort((a, b) => b[1] - a[1])) console.log(`  ${r.padEnd(12)} ${n}`)
for (const v of victims) console.log(`  DEL ${v.ref} ← ${v.id}  「${v.title}」`)

// ── 2) 孤儿预检（可选补链）──────────────────────────────────────────────────
if (RELINK) {
  const remain = new Map()
  for (const l of all) if (!victims.includes(l)) remain.set(l.id, (remain.get(l.id) ?? 0) + 1)
  const affected = [...new Set(victims.map((v) => v.id))]
  const orphans = affected.filter((id) => (remain.get(id) ?? 0) === 0)
  console.log(`\n删后零实体链接的事件 ${orphans.length} 个：`)
  const adds = []
  for (const id of orphans) {
    const ev = db.prepare('SELECT title, summary FROM events WHERE id = ?').get(id)
    const refs = evidenceTickersWith({ title: ev?.title, summary: ev?.summary }, dict)
    console.log(`  ORPHAN ${id} 「${ev?.title ?? ''}」→ 可补 ${refs.length ? refs.join(',') : '（无）'}`)
    for (const r of refs) adds.push({ ref: r, id })
  }
  if (!YES) { console.log(`\n（dry-run）将删 ${victims.length} 行、补 ${adds.length} 行；加 --yes 执行`); process.exit(0) }
  db.exec('BEGIN')
  try {
    const del = db.prepare(`DELETE FROM event_entities WHERE entity_ref = ? AND event_id = ? AND origin = 'evidence'`)
    let n = 0
    for (const v of victims) n += del.run(v.ref, v.id).changes
    const ins = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'evidence')`)
    let m = 0
    for (const a of adds) m += ins.run(a.id, a.ref).changes
    db.exec('COMMIT')
    console.log(`\n已删 ${n} 行 / 已补 ${m} 行`)
  } catch (e) { db.exec('ROLLBACK'); throw e }
} else {
  if (!YES) { console.log(`\n（dry-run）加 --yes 执行删除；--relink-orphans 一并处理零链接事件`); process.exit(0) }
  db.exec('BEGIN')
  try {
    const del = db.prepare(`DELETE FROM event_entities WHERE entity_ref = ? AND event_id = ? AND origin = 'evidence'`)
    let n = 0
    for (const v of victims) n += del.run(v.ref, v.id).changes
    db.exec('COMMIT')
    console.log(`\n已删 ${n} 行`)
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

// ── 3) 只读附报：同名字串碰撞但 origin='stock-sweep' 的行（不在本脚本职责内）──
const sweep = all.filter((l) => l.origin === 'stock-sweep' && !victims.includes(l))
  .filter((l) => {
    installCjkCollisionShadows(autoTable)
    const now = linkVerdict(dict, l.ref, `${l.title ?? ''} ${l.summary ?? ''}`, { title: l.title })
    installCjkCollisionShadows(new Map())
    const old = linkVerdict(dict, l.ref, `${l.title ?? ''} ${l.summary ?? ''}`, { title: l.title })
    installCjkCollisionShadows(autoTable)
    return old === 'evidence' && now === 'reject'
  })
console.log(`\n[只读附报] 同碰撞但 origin='stock-sweep'（属主结构性事实，另行决策）的 ${sweep.length} 行：`)
for (const s of sweep) console.log(`  KEEP? ${s.ref} ← ${s.id}  「${s.title}」`)
db.close()
