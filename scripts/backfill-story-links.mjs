#!/usr/bin/env node
// 历史事件回链：实体 → 专题（story_events 补链）。**dry-run 默认，--yes 才写库。**
//
// 目标：把「有实体关联（event_entities）但未挂任何专题（story_events）」的历史事件，
// 按实体→专题映射补 story_events 行；is_primary 恒 0（历史回链不抢主责，主责仍归抓取该
// 事件的专题——库内 4,261 行 story_events 现有行 is_primary 全为 1）。
//
// ── 映射口径（一律取库里现成口径，本文件不新造、不复制实现）────────────────────
//   商品实体   ref=SPOT-*            → `commodity-${ref}`
//       同口径先例：server/modules/collect/market-cache.mjs:626（row.type==='commodity' ? `commodity-${ticker}` : stockStoryId）
//                   server/pipeline.mjs:5232（checkCommodityStoryFreshness：se.story_id='commodity-'||en.ref）
//   指数/宏观  ref=IDX-*/MACRO-*     → ref 本身（与 macro-index-registry / story.id 同写法）
//   个股实体   其余                   → stockStoryId(ref)
//       **import 自 server/shared/db/access.mjs（唯一实现）**，不在此复写其「小写化 + 非字母数字折叠为 -
//       + stock- 前缀」逻辑（BHP.AX→stock-bhp-ax 这类有损折叠抄一份必漂移）。
//
//   ⚠ 目标专题 id 必须**已存在于 stories 表**才进写库计划；否则如实计数 + 列清单，**不硬凑**。
// 库内实况（实测）：stories 表 34 行、全部 kind='topic'（20 个 commodity-SPOT-*
//     12 个 IDX-*、2 个 MACRO-*），**没有一行 stock-***；story_events 里也**从来没有** stock-* 的
//     story_id（实测 0 行）。原因是设计如此：个股不是 story 行而是实体视图，它的事件经
//     event_entities 直接进个股页（access.mjs:3336-3368 storyEventsFull 的 stock 分支），
//     access.mjs:2648 逐字写着「个股（stock-*）无 story_events 行」。
//     ⇒ 个股实体映射出的 stock-* 目标必然落进 `no-story-row` 跳过桶（不是本脚本的取舍）。
//     硬写进去也不会成功：story_events.story_id 有外键 `REFERENCES stories(id)`，而
//     openDb 设了 `PRAGMA foreign_keys=ON`（access.mjs:69）⇒ FOREIGN KEY constraint failed。
//     本脚本写路径同样显式开该 PRAGMA，并在写入前校验目标专题存在（双闸）。
//
// ── 幂等（重复运行不产生重复行）────────────────────────────────────────────
//   计划阶段 detect-and-skip：先剔除库里已存在的 (story_id,event_id) 对；
//   写入用 `INSERT OR IGNORE`，且 story_events 主键 = PRIMARY KEY (story_id, event_id)
//   （实测 sqlite_master DDL）⇒ 同一对再跑一次 = 0 新增。
//   ⚠ 读法：dry-run **零写入**，连跑两次打印的「可回链 N 行」是**计划规模**（故 N 相同，不是
//   幂等失效）；真正判幂等的读数是 --yes 后的 inserted / skipped-existing 两个计数。
//
// ── 纪律 ─────────────────────────────────────────────────────────────────
//   · dry-run 以 **readOnly** 打开库 ⇒ 结构上不可能写库（任何写语句都会被 SQLite 拒）。
//   · --yes 写库前按工程红线 3 **停服**（kill keepalive+server+worker）；本脚本不代替停服，
//     也不做服务端组装缓存失效（脚本不 import server 运行时）。
//   · 不建表 / 不迁移 schema / 不 unlink wal·shm（规则 3）；只 INSERT OR IGNORE 自己标的行。
//   · 回滚一条命令（added_by 是本脚本专属标记）：
//       DELETE FROM story_events WHERE added_by='backfill-story-links';
//
// 预算：0 次 LLM、0 次联网；纯本地 SQLite 只读扫描（dry-run 全量约 1 秒）。
//
// 用法：
//   node scripts/backfill-story-links.mjs                     # dry-run（默认，只读）
//   node scripts/backfill-story-links.mjs --json               # 机器可读
//   node scripts/backfill-story-links.mjs --before=2026-01     # 换窗口（默认 2026-08）
//   node scripts/backfill-story-links.mjs --top=50             # 清单长度（默认 20）
//   node scripts/backfill-story-links.mjs --max-rows=100       # 预算上限（默认 0=不限）
//   node scripts/backfill-story-links.mjs --yes                # 执行写库（⚠ 先停服）
//   BLUE_LINE_DB=/tmp/copy.sqlite node scripts/backfill-story-links.mjs --yes   # 副本演练
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stockStoryId } from '../server/shared/db/access.mjs'

const SELF_PATH = fileURLToPath(import.meta.url)
const __dirname = dirname(SELF_PATH)
const DB_PATH = process.env.BLUE_LINE_DB ?? join(__dirname, '../server/blueline.sqlite')

/** 写库行的溯源标记（回滚即按它删；勿与其他写入方共用）。 */
export const ADDED_BY = 'backfill-story-links'
/*** 默认窗口：date < '2026-08'（口径；字符串比较对 'YYYY-MM-DD…' 全部 5 种写法成立）。 */
export const DEFAULT_BEFORE = '2026-08'
/** is_primary **字面量 0** 写死在 SQL 里——不给调用方任何传 1 的机会。 */
const INSERT_SQL = `INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at) VALUES (?, ?, 0, ?, ?)`

// ── 映射（唯一实现见 server/shared/db/access.mjs / 上述先例；此处只是「选哪条口径」的分派）──
/** 实体行 → 目标专题 id（库里现成口径）。 */
export function targetStoryIdFor(entity) {
  const ref = String(entity?.ref ?? '')
  // 商品：type='commodity' 与 ref 前缀 SPOT- 双判据取并（库内 9 行 SPOT-* 的 type 被写成
  // 'company'——两种判据对它们给出的目标都**不在 stories 表**，故该歧义不影响本次计划）。
  if (entity?.type === 'commodity' || ref.startsWith('SPOT-')) return `commodity-${ref}`
  if (ref.startsWith('IDX-') || ref.startsWith('MACRO-')) return ref
  return stockStoryId(ref)
}

/** 目标种类（报告分桶用）：'commodity' | 'index' | 'stock'。 */
export function targetKindFor(entity) {
  const id = targetStoryIdFor(entity)
  if (id.startsWith('commodity-')) return 'commodity'
  if (id.startsWith('stock-')) return 'stock'
  return 'index'
}

/**
 * 只读扫描 + 出计划（零写入：调用方须自己保证 db 是只读打开的）。
 * 事件级跳过原因**互斥**、合计 = 窗口扫描数；实体级不可达目标另按「对」计数（不互斥）。
 */
export function buildBackfillPlan(db, opts = {}) {
  const before = String(opts.before ?? DEFAULT_BEFORE)
  const maxRows = Number(opts.maxRows ?? 0) || 0

  const storyRows = db.prepare(`SELECT id, kind, title FROM stories`).all()
  const storyById = new Map(storyRows.map((r) => [r.id, r]))
  const entByRef = new Map(db.prepare(`SELECT ref, type, name, name_zh, tracked FROM entities`).all().map((r) => [r.ref, r]))

  const events = db.prepare(`
    SELECT e.id, e.date, e.title, e.enriched,
           EXISTS (SELECT 1 FROM story_events se WHERE se.event_id = e.id) AS linked
    FROM events e WHERE e.date < ? ORDER BY e.date ASC, e.id ASC`).all(before)
  const linksByEvent = new Map()
  for (const l of db.prepare(`
      SELECT ee.event_id AS eventId, ee.entity_ref AS ref
      FROM event_entities ee JOIN events e ON e.id = ee.event_id
      WHERE e.date < ? ORDER BY ee.event_id, ee.entity_ref`).all(before)) {
    if (!linksByEvent.has(l.eventId)) linksByEvent.set(l.eventId, [])
    linksByEvent.get(l.eventId).push(l.ref)
  }
  const existingPairs = new Set(db.prepare(`SELECT story_id, event_id FROM story_events`).all()
    .map((r) => `${r.story_id}|${r.event_id}`))

  const stats = {
    window: events.length, alreadyLinked: 0, notEnriched: 0, noEntity: 0,
    noStoryRowCompany: 0, noStoryRowCommodity: 0, noStoryRowIndex: 0, entityRowMissing: 0,
    plannedEvents: 0, plannedRows: 0, existingInPlan: 0, companySkipEventsWithTracked: 0,
    unroutableStockPairs: 0, unroutableCommodityPairs: 0, unroutableIndexPairs: 0,
  }
  const byStory = new Map()
  const blockers = new Map() // ref → { ref,name,type,target,events:Set }
  const plan = []

  for (const ev of events) {
    if (ev.linked) { stats.alreadyLinked++; continue }
    if (Number(ev.enriched) !== 1) { stats.notEnriched++; continue }
    const refs = linksByEvent.get(ev.id) ?? []
    if (!refs.length) { stats.noEntity++; continue }

    const targets = new Set()
    let missCompany = false
    let missCommodity = false
    let missIndex = false
    let missRow = false
    let hasTrackedCompany = false
    for (const ref of refs) {
      const ent = entByRef.get(ref)
      if (!ent) { missRow = true; continue } // event_entities 指向不存在的实体行（对级不计数）
      if (ent.type === 'company' && Number(ent.tracked) === 1) hasTrackedCompany = true
      const target = targetStoryIdFor(ent)
      if (storyById.has(target)) { targets.add(target); continue }
      const kind = targetKindFor(ent)
      const b = blockers.get(ref) ?? {
        ref, name: ent.name_zh || ent.name || '', type: ent.type, target, events: new Set(),
      }
      b.events.add(ev.id)
      blockers.set(ref, b)
      if (kind === 'commodity') { missCommodity = true; stats.unroutableCommodityPairs++ }
      else if (kind === 'index') { missIndex = true; stats.unroutableIndexPairs++ }
      else { missCompany = true; stats.unroutableStockPairs++ }
    }
    if (hasTrackedCompany) stats.companySkipEventsWithTracked++

    if (!targets.size) {
      if (missCompany) stats.noStoryRowCompany++
      else if (missCommodity) stats.noStoryRowCommodity++
      else if (missIndex) stats.noStoryRowIndex++
      else if (missRow) stats.entityRowMissing++
      continue
    }
    stats.plannedEvents++
    for (const t of targets) {
      plan.push({ storyId: t, eventId: ev.id, date: ev.date })
      byStory.set(t, (byStory.get(t) ?? 0) + 1)
    }
  }

  stats.plannedRows = plan.length
  const budgeted = maxRows > 0 && plan.length > maxRows ? plan.slice(0, maxRows) : plan
  stats.plannedRowsAfterBudget = budgeted.length
  stats.budgetApplied = budgeted.length !== plan.length
  stats.existingInPlan = budgeted.filter((p) => existingPairs.has(`${p.storyId}|${p.eventId}`)).length
  stats.plannedStories = byStory.size
  const blockerList = [...blockers.values()]
  stats.unroutableStockEntities = new Set(blockerList.filter((b) => targetKindFor(b) === 'stock').map((b) => b.ref)).size
  stats.unroutableCommodityEntities = new Set(blockerList.filter((b) => targetKindFor(b) === 'commodity').map((b) => b.ref)).size
  stats.blockerEntities = blockers.size

  return {
    before, storyById, stats, plan, budgeted, byStory,
    blockers: [...blockers.values()].map((b) => ({ ...b, eventCount: b.events.size })),
  }
}

/***
 * 写计划（**仅 --yes 路径调用**）。三重防线：
 * ① 每个 story_id 必须已在 stories 表（口径 + 外键前置校验）；
 * ② 连接显式 `PRAGMA foreign_keys=ON`（外键是第二道闸，不靠人记得开）；
 * ③ is_primary 在 SQL 里写死 0。
 * @returns {{inserted:number,skippedExisting:number,countDelta:number}} */
export function applyBackfill(db, rows, opts = {}) {
  const at = String(opts.at ?? new Date().toISOString())
  if (!rows.length) return { inserted: 0, skippedExisting: 0, countDelta: 0 }
  const known = new Set(db.prepare(`SELECT id FROM stories`).all().map((r) => r.id))
  const bad = [...new Set(rows.filter((r) => !known.has(r.storyId)).map((r) => r.storyId))]
  if (bad.length) throw new Error(`拒绝写入：story_id 不在 stories 表（外键/口径必错）：${bad.slice(0, 5).join(', ')}`)
  db.exec('PRAGMA foreign_keys=ON;')
  const ins = db.prepare(INSERT_SQL)
  const countBefore = db.prepare(`SELECT COUNT(*) AS n FROM story_events`).get().n
  let changes = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const r of rows) changes += Number(ins.run(r.storyId, r.eventId, ADDED_BY, at).changes ?? 0)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败不掩盖原错 */ }
    throw err
  }
  const countDelta = db.prepare(`SELECT COUNT(*) AS n FROM story_events`).get().n - countBefore
  if (countDelta !== changes) {
    // 计数不一致 ⇒ 现场已被并发写入污染，读数不可信：如实抛出，不静默。
    throw new Error(`写入计数不自洽：changes=${changes} countDelta=${countDelta}（有并发写入方？写库前须停服）`)
  }
  return { inserted: changes, skippedExisting: rows.length - changes, countDelta }
}

// ── CLI ─────────────────────────────────────────────────────────────────
const nf = (n) => Number(n).toLocaleString('en-US')
const argVal = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}

function printReport(r, opts) {
  const { stats: s } = r
  const vf = (v) => String(v).padStart(9)
  const line = (k, v) => console.log(`  ${String(k).padEnd(24)}${vf(v)}`)
  console.log(`\n跳过原因分类（事件级 · 互斥 · 合计 = 扫描数）`)
  line('already-linked', nf(s.alreadyLinked))
  line('not-enriched', nf(s.notEnriched))
  line('no-entity', nf(s.noEntity))
  line('no-story-row(company)', nf(s.noStoryRowCompany))
  line('no-story-row(commodity)', nf(s.noStoryRowCommodity))
  line('no-story-row(index)', nf(s.noStoryRowIndex))
  line('entity-row-missing', nf(s.entityRowMissing))
  line('→ 可回链事件', nf(s.plannedEvents))
  const sum = s.alreadyLinked + s.notEnriched + s.noEntity + s.noStoryRowCompany
    + s.noStoryRowCommodity + s.noStoryRowIndex + s.entityRowMissing + s.plannedEvents
  console.log(`  合计校验：${nf(sum)} ${sum === s.window ? '== 扫描数 ✓' : `!= 扫描数 ${nf(s.window)} ✗`}`)
  const mapped = s.plannedEvents + s.noStoryRowCompany + s.noStoryRowCommodity + s.noStoryRowIndex + s.entityRowMissing
  console.log(`  读法：进入实体→专题映射阶段的事件 ${nf(mapped)} 条（未挂专题 + enriched=1 + 有实体关联），`
    + `其中 ${nf(s.companySkipEventsWithTracked)} 条至少挂一只 tracked=1 公司实体 ⇒ 个股页/feed 已有出口，`
    + `无任何出口的只有 no-entity 桶 ${nf(s.noEntity)} 条（既无专题、也无实体）。`)

  console.log(`\n实体→目标口径不可达（对级 · 不互斥 · 未进计划）`)
  console.log(`  个股实体 → stock-*（stories 无该行）   ${nf(s.unroutableStockPairs)} 对 / ${nf(s.unroutableStockEntities)} 个实体`)
  console.log(`  商品实体 → commodity-*（缺专题行）      ${nf(s.unroutableCommodityPairs)} 对 / ${nf(s.unroutableCommodityEntities)} 个实体`)
  console.log(`  指数实体 → IDX-*/MACRO-*（缺专题行）    ${nf(s.unroutableIndexPairs)} 对`)

  const dist = [...r.byStory.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  console.log(`\n按专题分布（Top ${Math.min(opts.top, dist.length)} / 共 ${nf(dist.length)} 个专题）`)
  for (const [id, n] of dist.slice(0, opts.top)) {
    const title = r.storyById.get(id)?.title ?? ''
    console.log(`  ${id.padEnd(24)} ${vf(nf(n))}   ${title}`)
  }

  const blockers = [...r.blockers].sort((a, b) => b.eventCount - a.eventCount || a.ref.localeCompare(b.ref))
  console.log(`\n无对应专题的实体 Top ${Math.min(opts.top, blockers.length)}（按阻断回链的事件数；共 ${nf(blockers.length)} 个）`)
  for (const b of blockers.slice(0, opts.top)) {
    console.log(`  ${b.ref.padEnd(12)} ${(b.name || '-').slice(0, 20).padEnd(22)} ${b.type.padEnd(10)} → ${b.target.padEnd(24)} ${vf(nf(b.eventCount))}`)
  }
  const cmdMissing = blockers.filter((b) => targetKindFor(b) === 'commodity')
  if (cmdMissing.length) {
    console.log(`\n商品实体缺专题行（全 ${nf(cmdMissing.length)} 个 · 不硬凑，未进计划）`)
    for (const b of cmdMissing) console.log(`  ${b.ref.padEnd(14)} ${(b.name || '-').padEnd(10)} → ${b.target.padEnd(24)} ${vf(nf(b.eventCount))}`)
  }
}

async function main() {
  const yes = process.argv.includes('--yes')
  const json = process.argv.includes('--json')
  const help = process.argv.includes('--help') || process.argv.includes('-h')
  const before = argVal('before', DEFAULT_BEFORE)
  const maxRows = Number(argVal('max-rows', '0')) || 0
  const top = Number(argVal('top', '20')) || 20

  if (help) {
    console.log(`用法：node scripts/backfill-story-links.mjs [--yes] [--json] [--before=${DEFAULT_BEFORE}] [--top=20] [--max-rows=0]
  （默认 dry-run，readOnly 打开库 ⇒ 结构上不可能写库；--yes 写库前须按工程红线 3 停服）
  完整口径与纪律见本文件头部注释：${SELF_PATH}`)
    return 0
  }

  const selfHash = createHash('sha256').update(readFileSync(SELF_PATH)).digest('hex')
  // dry-run 一律 readOnly 打开 ⇒ 写库在结构上不可能（不是靠自觉）。
  const db = new DatabaseSync(DB_PATH, yes ? {} : { readOnly: true })
  db.exec('PRAGMA busy_timeout=15000;')
  if (yes) db.exec('PRAGMA foreign_keys=ON;')

  const r = buildBackfillPlan(db, { before, maxRows })
  const s = r.stats
  const out = {
    mode: yes ? 'write' : 'dry-run', wrote: false, db: DB_PATH, before,
    script: 'scripts/backfill-story-links.mjs', scriptSha256: selfHash,
    insertSql: INSERT_SQL, stats: { ...s, unroutableStockEntities: s.unroutableStockEntities },
    byStory: Object.fromEntries([...r.byStory.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
    noStoryEntities: [...r.blockers].sort((a, b) => b.eventCount - a.eventCount || a.ref.localeCompare(b.ref)),
    plan: r.budgeted.map((p) => ({ storyId: p.storyId, eventId: p.eventId })),
  }

  if (json) {
    if (yes) {
      const w = applyBackfill(db, r.budgeted, {})
      out.wrote = true
      out.write = w
    }
    console.log(JSON.stringify(out, null, 2))
    db.close()
    return 0
  }

  console.log(`[backfill-story-links] ${yes ? '**写库模式**' : 'dry-run · **未写库**'} · db=${DB_PATH}`)
  console.log(`  窗口 date < ${before} · 扫描事件 ${nf(s.window)} · sha256=${selfHash.slice(0, 16)}…（对不上 = 你跑的不是冻结版）`)
  printReport(r, { top })

  console.log(`\n可回链（写库计划）`)
  console.log(`  ${nf(s.plannedEvents)} 条事件 → ${nf(s.plannedRows)} 行 (story_id,event_id) · 影响 ${nf(s.plannedStories)} 个专题`)
  console.log(`  幂等：计划内已存在的 (story,event) 对 ${nf(s.existingInPlan)} 行（detect-and-skip）`)
  console.log(`  预算：--max-rows=${maxRows}${s.budgetApplied ? ` ⇒ 本次截断为 ${nf(s.plannedRowsAfterBudget)} 行（按 date,id 升序取前 N）` : '（不限，全部）'}`)
  console.log(`  写库语句（本次未执行）：${INSERT_SQL}`)

  if (yes) {
    const w = applyBackfill(db, r.budgeted, {})
    out.wrote = true
    out.write = w
    console.log(`\n✅ 已写库：inserted=${nf(w.inserted)} skipped-existing=${nf(w.skippedExisting)}（added_by='${ADDED_BY}'）`)
    console.log(`   回滚：DELETE FROM story_events WHERE added_by='${ADDED_BY}';`)
  } else {
    console.log(`\n未写库：本进程以 readOnly 打开库，且 --yes 未提供。`)
    console.log(`独立复核（不走本脚本）：`)
    console.log(`  node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('server/blueline.sqlite',{readOnly:true});console.log(d.prepare(\\"SELECT COUNT(*) n FROM (SELECT DISTINCT 'commodity-'||ee.entity_ref s,e.id i FROM events e JOIN event_entities ee ON ee.event_id=e.id JOIN stories st ON st.id='commodity-'||ee.entity_ref WHERE e.date<? AND e.enriched=1 AND ee.entity_ref LIKE 'SPOT-%' AND NOT EXISTS(SELECT 1 FROM story_events se WHERE se.event_id=e.id))\\").get('${before}').n)"`)
  }
  db.close()
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // ⚠ 不用 process.exit()：管道/重定向下 stdout 是**异步**写，进程立刻退出会把缓冲区截断
  // （实测 --json 经管道只收到 62,874 字节、JSON 半截 ⇒ 解析失败；落文件因同步写才看不出）。
  main()
    .then((c) => { process.exitCode = c })
    .catch((err) => { console.error('[backfill-story-links] 失败：', err); process.exitCode = 1 })
}
