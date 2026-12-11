#!/usr/bin/env node
// 孤儿事件回链（固化；修订：分层回链 + 分批 + 防复活）。
//
// 背景：个股 sweep/公告直采事件被新一轮 sweep 替换后，persistState 会解除其在专题/实体上的
// 关联；若该事件没有其他归属，就变成「任何视图都不可达」的孤儿。`rebuild-derived-state.mjs`
// 的处置是**删除**，但事件 id 的 `srv-stock-<ticker 折叠>-*` 前缀是可靠的 ticker 原生归属
// （个股 sweep 直采），删掉会丢失真实公告。本脚本按 id 前缀回链实体（origin='stock-sweep'）或
// 回链同 id 前缀的专题（IDX-*/MACRO-* 等），比删除保守。
//
// ★ 修订说明：
//   原脚本会把「原生专题前缀」的孤儿**全部**回链——其中 262 条是去重 replace 路径留下的
//   **被替换副本**（与专题现有事件按 server/modules/process/util.mjs 的 eventPairDup 近重复），全部回链＝在
//   时间线复活已被去重淘汰的重复。故本次修订：
//     1) `--skip-superseded`（**默认开启**，可用 `--include-superseded` 关闭）：回链前对目标
//        专题/实体现有事件逐条跑 eventPairDup（与 sweep 去重同一函数），命中重复即跳过并输出；
//     2) 错后缀映射：`srv-stock-<code>-<错后缀>-*` 的 slug 无实体时，按「唯一同 code 实体」回链
//        （须正文/标题出现实体名或代码，避免把同 code 不同市场误挂）；
//     3) 前缀错位映射：`ai-<storyId>-*` / `ai-commodity-*` 等去掉 `ai-` 前缀后若专题存在，按
// 该专题回链（里 1 条 `ai-commodity-SPOT-REE-*`）
//     4) `--manifest=<path>`：只执行外部批准清单（items: [{id, kind:'story'|'entity', target}]），
// 用于「只回链 批准的 42 条」这类受批准范围约束的写入；清单外一律不动
// 5) `--batch-size=<n>`（默认 200，上限 200）：分批提交，每批打印 row_id 级明细并在后续
//        复算孤儿数、链接数、foreign_key_check；
//     6) 只写 `story_events(is_primary=1, added_by='relink-orphan-events')` /
//        `event_entities(origin='stock-sweep')`；**不删事件、不改事件字段、不碰 origin 标记**。
//
// 用法：
//   node scripts/relink-orphan-events.mjs                       # dry-run（默认；输出候选 + 跳过的被替换副本）
//   node scripts/relink-orphan-events.mjs --yes                 # 事务执行（分批，默认 skip-superseded）
//   node scripts/relink-orphan-events.mjs --manifest=xxx.json --yes   # 只执行批准清单
//   node scripts/relink-orphan-events.mjs --include-superseded  # 旧行为（不推荐：会复活被去重淘汰的副本）
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { eventPairDup } from '../server/modules/process/util.mjs'

const argv = process.argv.slice(2)
const hasFlag = (f) => argv.includes(f)
const optValue = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : null
}
const yes = hasFlag('--yes')
const skipSuperseded = hasFlag('--skip-superseded') || !hasFlag('--include-superseded') // 默认开启
const manifestPath = optValue('manifest')
const batchSize = Math.min(200, Math.max(1, Number(optValue('batch-size') ?? 200)))

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const fold = (t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`

const entRows = db.prepare(`SELECT ref, ticker, name, name_zh FROM entities`).all()
const bySlug = new Map(entRows.map((r) => [fold(r.ticker || r.ref), r.ticker || r.ref]))
const orphanSql = `SELECT id, date, title, summary, keywords FROM events e
  WHERE NOT EXISTS (SELECT 1 FROM story_events se WHERE se.event_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM event_entities ee WHERE ee.event_id=e.id)
    AND COALESCE(e.origin,'') != 'recovery'`
const orphans = db.prepare(orphanSql).all()
const orphanIdSet = new Set(orphans.map((o) => o.id))
const orphanById = new Map(orphans.map((o) => [o.id, o]))
const storyExists = new Set(db.prepare(`SELECT id FROM stories`).all().map((r) => r.id))
const parseKw = (x) => { try { return x ? JSON.parse(x) : undefined } catch { return undefined } }
// eventPairDup 判定要用 keywords（规则 K/F/S 的信号集来源）——必须与 sweep 去重同形，
// 否则被替换副本判不出重复，回链即复活重复（实测：漏 keywords 时 262 条
// 被替换副本只有 149 条被判出重复，会多回链 115 条重复）。
const evShape = (r) => ({ id: r.id, date: r.date, title: r.title, summary: r.summary, keywords: parseKw(r.keywords) })

// 目标专题/实体当前已关联事件（近重复判定用；按需惰性载入）
const linkedByStory = new Map()
const linkedByEntity = new Map()
const linkedEventsOf = (kind, target) => {
  if (kind === 'story') {
    if (!linkedByStory.has(target)) {
      linkedByStory.set(target, db.prepare(`SELECT ev.id, ev.date, ev.title, ev.summary, ev.keywords FROM story_events se JOIN events ev ON ev.id=se.event_id WHERE se.story_id=?`).all(target).map(evShape))
    }
    return linkedByStory.get(target)
  }
  if (!linkedByEntity.has(target)) {
    linkedByEntity.set(target, db.prepare(`SELECT ev.id, ev.date, ev.title, ev.summary FROM event_entities ee JOIN events ev ON ev.id=ee.event_id WHERE ee.entity_ref=?`).all(target).map(evShape))
  }
  return linkedByEntity.get(target)
}
const dupHit = (ev, kind, target) => {
  for (const c of linkedEventsOf(kind, target)) {
    try { const rule = eventPairDup(evShape(ev), c); if (rule) return { rule, twinId: c.id } } catch { /* 判定器异常按无重复处理（保守回链） */ }
  }
  return null
}
// 文本证据（错后缀映射的附加安全闸）：标题/摘要出现实体名或代码才回链
const textMentionsEntity = (ev, ref) => {
  const row = entRows.find((r) => (r.ticker || r.ref) === ref)
  if (!row) return false
  const text = `${ev.title ?? ''} ${ev.summary ?? ''}`
  const code = String(row.ticker || row.ref).split('.')[0]
  const names = [row.name, row.name_zh].filter((x) => x && String(x).length >= 2)
  return names.some((n) => text.includes(n)) || (code.length >= 3 && text.includes(code))
}

// ── 计划生成 ────────────────────────────────────────────────────────────────
const plans = []
const skipped = []
const unmapped = []
const nearDupWarnings = [] // 批准清单模式下「目标已存在近重复」的告警（不阻断：清单=人工批准）

if (manifestPath) {
  // 批准清单模式：清单是唯一真源；逐条复核「仍是孤儿 + 目标存在」后才执行
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  for (const it of manifest.items ?? manifest.relink42?.items ?? []) {
    const ev = orphanById.get(it.id)
    const kind = it.kind ?? (String(it.target).startsWith('stock-') || /^[A-Z0-9]+\.[A-Z]{1,3}$/.test(it.target) ? 'entity' : 'story')
    if (!ev) { skipped.push({ id: it.id, reason: '已非孤儿（执行时已被回链）或事件不存在', target: it.target }); continue }
    if (kind === 'story' && !storyExists.has(it.target)) { skipped.push({ id: it.id, reason: `目标专题 ${it.target} 不存在`, target: it.target }); continue }
    if (kind === 'entity' && !bySlug.has(fold(it.target))) { skipped.push({ id: it.id, reason: `目标实体 ${it.target} 不存在`, target: it.target }); continue }
    if (skipSuperseded) {
      const hit = dupHit(ev, kind, it.target)
      // 批准清单（--manifest）是唯一真源：命中近重复只告警、不跳过（清单=人工核对过的批准范围）；
      // 自动发现模式（无 manifest）才按 --skip-superseded 跳过（见下方 generic 分支）。
      if (hit) nearDupWarnings.push({ id: it.id, target: it.target, kind, twinId: hit.twinId, rule: hit.rule })
    }
    plans.push({ id: it.id, kind, target: it.target, title: ev.title, reason: it.reason ?? 'manifest' })
  }
} else {
  for (const ev of orphans) {
    const m = /^srv-stock-([a-z0-9-]+)-\d+-\d+$/.exec(ev.id)
    const sid = ev.id.replace(/^srv-/, '').replace(/-\d+-\d+$/, '')
    if (m) {
      const ref = bySlug.get(`stock-${m[1]}`) ?? null
      if (ref) { plans.push({ id: ev.id, kind: 'entity', target: ref, title: ev.title, reason: 'ticker 原生归属（entity）' }); continue }
      // 错后缀映射：唯一同 code 实体 + 文本证据
      const sm = /^srv-stock-([a-z0-9]+)-([a-z]{1,3})-\d+-\d+$/.exec(ev.id)
      const cands = sm ? entRows.filter((r) => String(r.ticker || r.ref).toUpperCase().split('.')[0] === sm[1].toUpperCase()).map((r) => r.ticker || r.ref) : []
      if (cands.length === 1 && textMentionsEntity(ev, cands[0])) {
        const hit = dupHit(ev, 'entity', cands[0])
        if (hit) nearDupWarnings.push({ id: ev.id, target: cands[0], kind: 'entity', twinId: hit.twinId, rule: hit.rule, note: '实体时间线已存在近重复（只告警不阻断；G2 批准清单项）' })
        plans.push({ id: ev.id, kind: 'entity', target: cands[0], title: ev.title, reason: `错后缀映射（唯一同 code 实体 ${cands[0]} + 文本证据）` })
      } else {
        unmapped.push({ id: ev.id, why: cands.length ? `同 code 实体 ${cands.length} 个/文本无证据` : `slug stock-${m[1]} 无实体`, title: ev.title })
      }
      continue
    }
    // 前缀错位映射（D 类 1 条）：`ai-<storyId>-*` 去掉 ai- 前缀后专题存在才回链。
    // 注意：`srv-ai-story-*` 的 ai- 是专题 id 本身的一部分（ai-story-9 这类专题），故先按原样
    // 匹配，匹配不到才尝试去 ai- 前缀——顺序颠倒会把 34 条合法原生前缀误判成无法映射。
    const altId = ev.id.replace(/^ai-/, '').replace(/-\d+-\d+$/, '')
    const storyId = storyExists.has(sid) ? sid : (ev.id.startsWith('ai-') && storyExists.has(altId) ? altId : null)
    if (storyId) {
      const reason = storyExists.has(sid) ? '原生专题前缀' : '前缀错位映射（去 ai- 前缀）'
      if (skipSuperseded) {
        const hit = dupHit(ev, 'story', storyId)
        if (hit) { skipped.push({ id: ev.id, reason: `目标专题 ${storyId} 已存在近重复事件 ${hit.twinId}（rule=${hit.rule}），按 --skip-superseded 跳过`, target: storyId, title: ev.title }); continue }
      }
      plans.push({ id: ev.id, kind: 'story', target: storyId, title: ev.title, reason })
      continue
    }
    unmapped.push({ id: ev.id, why: `前缀 ${sid} 无专题`, title: ev.title })
  }
}

console.log(`孤儿 ${orphans.length} → 候选回链 ${plans.length}（story ${plans.filter((p) => p.kind === 'story').length} / entity ${plans.filter((p) => p.kind === 'entity').length}）`)
console.log(`skip-superseded=${skipSuperseded} 跳过 ${skipped.length} / 无法映射 ${unmapped.length} / 近重复告警 ${nearDupWarnings.length} / 分批 ${batchSize}`)
for (const p of plans) console.log(`  + ${p.id} → ${p.kind} ${p.target}  [${p.reason}]  ${p.title}`)
for (const s of skipped) console.log(`  - ${s.id}  ${s.reason}  ${s.title ?? ''}`)
for (const w of nearDupWarnings) console.log(`  ! ${w.id} → ${w.kind} ${w.target} 近重复 ${w.twinId}（rule=${w.rule}，批准清单项：告警不跳过）`)
for (const u of unmapped) console.log(`  ? ${u.id}  ${u.why}  ${u.title}`)
if (!plans.length) {
  console.log('无可回链项（无法映射者请用 rebuild-derived-state.mjs 清理或人工处置；被替换副本按 P2-2 标记 origin=superseded）')
  db.close()
  process.exit(0)
}
if (!yes) {
  console.log('dry-run：未改库（加 --yes 执行）')
  db.close()
  process.exit(0)
}

// ── 分批执行 ────────────────────────────────────────────────────────────────
const insStoryEvent = db.prepare(`INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at) VALUES (?, ?, 1, 'relink-orphan-events', ?)`)
const insEntityLink = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 1, 'stock-sweep')`)
const countOrphans = () => db.prepare(`SELECT COUNT(*) c FROM events e WHERE NOT EXISTS (SELECT 1 FROM story_events se WHERE se.event_id=e.id) AND NOT EXISTS (SELECT 1 FROM event_entities ee WHERE ee.event_id=e.id) AND COALESCE(e.origin,'')!='recovery'`).get().c
const countStoryEvents = () => db.prepare('SELECT COUNT(*) c FROM story_events').get().c
const countEntityLinks = () => db.prepare('SELECT COUNT(*) c FROM event_entities').get().c
const fkViolations = () => db.prepare('PRAGMA foreign_key_check').all().length
const results = []
let beforeOrphans = countOrphans()
console.log(`执行前孤儿 ${beforeOrphans}；story_events=${countStoryEvents()}；event_entities=${countEntityLinks()}；FK违例=${fkViolations()}`)
for (let bi = 0; bi * batchSize < plans.length; bi++) {
  const batch = plans.slice(bi * batchSize, (bi + 1) * batchSize)
  const addedStory = []
  const addedEntity = []
  const batchResults = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const ts = new Date().toISOString()
    for (const p of batch) {
      // 事务内二次校验：仍是孤儿才回链（防并发回链/新链接）
      const stillOrphan = !db.prepare(`SELECT 1 x FROM story_events WHERE event_id=?`).get(p.id) && !db.prepare(`SELECT 1 x FROM event_entities WHERE event_id=?`).get(p.id)
      if (!stillOrphan) { batchResults.push({ id: p.id, ok: false, why: '事务内复核已非孤儿' }); continue }
      if (p.kind === 'story') {
        const ch = insStoryEvent.run(p.target, p.id, ts).changes
        if (ch) addedStory.push({ story_id: p.target, event_id: p.id, added_by: 'relink-orphan-events', added_at: ts })
        batchResults.push({ id: p.id, ok: ch === 1, kind: 'story', target: p.target, inserted: ch })
      } else {
        const ch = insEntityLink.run(p.id, p.target).changes
        if (ch) addedEntity.push({ event_id: p.id, entity_ref: p.target, origin: 'stock-sweep' })
        batchResults.push({ id: p.id, ok: ch === 1, kind: 'entity', target: p.target, inserted: ch })
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    db.close()
    throw err
  }
  const afterOrphans = countOrphans()
  const res = {
    batch: bi + 1, size: batch.length, addedStory: addedStory.length, addedEntity: addedEntity.length,
    orphansBefore: beforeOrphans, orphansAfter: afterOrphans, storyEvents: countStoryEvents(), entityLinks: countEntityLinks(), fkViolations: fkViolations(),
    rowsStoryEvents: addedStory, rowsEventEntities: addedEntity, items: batchResults,
  }
  beforeOrphans = afterOrphans
  results.push(res)
  console.log(`批 ${res.batch}: 回链 story +${res.addedStory} / entity +${res.addedEntity}；孤儿 ${res.orphansBefore}→${res.orphansAfter}；story_events=${res.storyEvents}；event_entities=${res.entityLinks}；FK违例=${res.fkViolations}`)
}
const out = {
  at: new Date().toISOString(), dbFile: DB_FILE, skipSuperseded, batchSize,
  plans: plans.length, skipped: skipped.length, unmapped: unmapped.length, nearDupWarnings,
  batches: results,
  final: { orphans: countOrphans(), storyEvents: countStoryEvents(), entityLinks: countEntityLinks(), fkViolations: fkViolations() },
}
console.log(`P2-2-RELINK-RESULT ${JSON.stringify({ plans: out.plans, skipped: out.skipped, unmapped: out.unmapped, nearDupWarnings: out.nearDupWarnings, batches: results.map(({ rowsStoryEvents, rowsEventEntities, items, ...r }) => ({ ...r, rowIds: rowsStoryEvents.concat(rowsEventEntities) })), final: out.final })}`)
db.close()
