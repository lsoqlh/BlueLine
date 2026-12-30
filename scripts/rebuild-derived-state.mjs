#!/usr/bin/env node
// 衍生数据幂等重建：events 是树干，event_entities / stories.tickers 缓存 / 实体生命周期
// 都是衍生数据。重建规则与写入路径完全同口径（ticker-entities.mjs 的 linkVerdict +
// buildDynamicEntityTerms），可反复运行收敛到一致状态：
//
//   1. 逐链接重审（减法）：只对 origin='llm-unverified' 的存量链接重新裁决——
//      有文本证据 → 升级 origin=evidence；
//      有属主专题且无证据、字典可验证 → 删除（写路径今天就会拒绝的 LLM 误标）；
//      无属主（个股 sweep 直采）且无证据、字典可验证 → 删除（裸代码检索时代的打捞噪声，
//        如 F 的 sweep 捞回整批法拉第未来；新的 name 锚定检索不产生这类）；
//      字典无法验证 → 保留但标 llm-unverified / stock-sweep（doctor 持续观测）。
//      管线原生归属（evidence=证据裁决通过 / stock-sweep=个股 sweep 直采 / llm-name=
// 公司名锚自洽）原样保留、绝不重审——事故：全量重审把 167 条原生
//      归属按「文本未点名」误删（公告/个股直采标题常不重复点名公司），连带孤儿事件
//      清理删掉 49 个事件，个股页时间线缩水、预测口径失衡。
//   2. 证据补链（加法）：对每条事件跑证据规则，补上被明确提及但未链接的公司。
// 补链额外受四类宇宙收口过滤（A股 .SS/.SZ、ASX .AX、港股 .HK
//      SPOT-* 商品之外不建实体——见下方 inUniverse），这是本脚本与 server 写路径的
//      刻意差异：重建不得复活 data-governance 已清理的宇宙外实体。
//   3. 缓存重算：stories.tickers = 其事件实际链到的公司（频次序，上限 10）；
//      缓存清空时顺带清 market_primary。
//   4. 生命周期：tracked 但 sweep 过仍零链接的实体 → tracked=0（个股页下线）；
//      未 tracked 且零链接的实体行【不再删除】（只统计——ref 是 PK+FK，删行破坏
//      event_entities + canonical_ref 外键）；无属主且无链接的孤儿事件删除。
//
// ── R-01（补丁）：删除面四件套安全阀 ──────────────────────────────
// 背景：补丁前本脚本执行（--yes）会删 **983** 个事件，其中 **386** 个被账本证据
// （forecast_events.evidence_event_ids）引用、打断 48–51 条活跃账本行，并撤销
// 特意保留的 6 行 / 已处置标记行 730+。以下四件套是**写死**的安全不变量，任何
// 删除都必须同时通过：
//   ① origin 豁免白名单 = recovery / superseded / legacy-hidden-idx / archived
// （的处置标记行永不删；报告用 exemptedByOrigin 透明计数）。
//   ② 同题合并加**日期窗**：分组键 = normTitle(title) + '|' + date.slice(0,10)，
//      只有「同日同题」才算重复。旧口径只有 normTitle ⇒ 同名不同日的**真事件**会被
// 合并（实测 FOMC / 10-28 / 12-09 三场不同会议同标题，跨度 84 天
//      全库旧口径跨日期组 130 组 / 323 行）。这是数据正确性修复，不只是账本问题。
//   ③ 账本引用行 / 处置标记行 / 专题属主行**永不删** + 硬闸：对「删除面」先做
//      ④（仅启动孤儿）→ ①（标记行剔除）→ ③（属主行剔除），若得到的删除面与
//      `forecast_events.evidence_event_ids` 引用集非空且未传 `--allow-evidence-deletion`
//      ⇒ **exit 2、零写**（不备份、不写库、先打印前 20 条明细要求人工复核）。
//      `--allow-evidence-deletion` **只越过 exit 2 闸门并逐 id 留审计报告，不解除任何
//      行级保护**（②③① 行照样不删）——比修改书要求更保守：本脚本只做「本来就不是
//      孤儿 / 有账本证据 / 有属主」的行零删除，绝不制造证据悬空。
//   ④ 只删「加载时已是孤儿」的行：脚本开头对 events 做只读快照（无属主 + 零链接），
// 最终删除面必须 ⊆ 该快照。第 1 步的链接重审（减法）会新造孤儿（④ 实测
//      5 个，其中 3 个被账本引用）——非启动孤儿一律不删，杜绝「自己造孤儿再删掉」。
// 判定代码 dry-run 与 --yes 共用（先算完、打印、再决定退出/执行），避免「dry-run 看到
// 一套、执行另一套」。dry-run 以 readOnly 连接打开数据库（结构性零写）；--yes 才会
// 备份/删除。
//
// 用法：
//   node scripts/rebuild-derived-state.mjs                          # dry-run 预览（默认，只读零写）
//   node scripts/rebuild-derived-state.mjs --yes --plan=<planId>    # 校验已预览的计划，备份后执行
//   node scripts/rebuild-derived-state.mjs --allow-evidence-deletion # 仅越过账本硬闸（仍不删受保护行）
//   # 负控/演练可经 BLUE_LINE_DB_FILE=/tmp/copy.sqlite 指向副本库（勿指向生产库）
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { snapshotBeforeWrite, checkReferences } from '../server/shared/db/snapshot.mjs'
import { join, dirname } from 'node:path'
import { buildDynamicEntityTerms, linkVerdict } from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS, isCoreMarketTicker } from '../server/modules/process/stock-topics.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const dbPath = DB_FILE
const yes = process.argv.includes('--yes')
// R-01 硬闸旁路标志：只越过 exit 2 闸门并逐 id 留审计报告，不解除任何行级保护（见文件头 ③）。
const allowEvidenceDeletion = process.argv.includes('--allow-evidence-deletion')

// Both phases use one consistent read snapshot. A repair must never implicitly
// upgrade an old schema or create a second database at a misspelled path.
if (!existsSync(dbPath)) throw new Error('Database not found: ' + dbPath)
const db = new DatabaseSync(dbPath, { readOnly: !yes })
db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON; BEGIN')
const expectedPlan = process.argv.find(arg => arg.startsWith('--plan='))?.slice(7)
if (yes && !expectedPlan) {
  db.close()
  throw new Error('--yes requires --plan=<planId> from a fresh dry-run preview')
}
function revision() {
  const hash = createHash('sha256')
  // Only the repair inputs matter. Price refreshes may continue during preview.
  const tables = ['events', 'stories', 'story_events', 'event_entities', 'entities', 'event_sources', 'event_subject_tags', 'forecast_events']
  for (const table of ['rebuild_survivors', 'event_documents', 'forecast_decisions']) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) tables.push(table)
  }
  for (const name of tables) {
    hash.update(name)
    for (const row of db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').iterate()) hash.update(JSON.stringify(row))
  }
  return hash.digest('hex')
}
const planRevision = revision()
// Retain original event IDs used by verification and forecast audit records.
// Older normalized databases may not have either table yet.
const hasTable = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
const auditIds = new Set()
if (hasTable('event_documents')) {
  for (const { event_id } of db.prepare('SELECT DISTINCT event_id FROM event_documents').iterate()) auditIds.add(event_id)
}
if (hasTable('forecast_decisions')) {
  for (const { value } of db.prepare(`SELECT DISTINCT item.value FROM forecast_decisions d,
    json_each(d.inputs, '$.eligibleIds') item WHERE item.type='text'`).iterate()) auditIds.add(value)
}
const previousSurvivors = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='rebuild_survivors'").get()
  ? new Set(db.prepare('SELECT event_id FROM rebuild_survivors').all().map(row => row.event_id)) : new Set()

const now = new Date().toISOString()
const report = { at: now, dryRun: !yes, steps: {} }

// ── 载入 ─────────────────────────────────────────────────────────────────────
const events = db.prepare(`SELECT id, title, summary, origin, date FROM events`).all()
const stories = db.prepare(`SELECT id, title, dek, tickers, market_primary FROM stories`).all()
const storyEvents = db.prepare(`SELECT story_id, event_id, is_primary FROM story_events`).all()
const links = db.prepare(`SELECT event_id, entity_ref, origin FROM event_entities`).all()
const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases, tracked, last_refreshed_ms FROM entities`).all()

const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
const storyById = new Map(stories.map((s) => [s.id, s]))
const evById = new Map(events.map((e) => [e.id, e]))
const ownerByEvent = new Map()
for (const r of storyEvents) {
  const cur = ownerByEvent.get(r.event_id)
  if (!cur || r.is_primary) ownerByEvent.set(r.event_id, r.story_id)
}
const textOf = (ev) => `${ev?.title ?? ''} ${ev?.summary ?? ''}`

// ── R-01 安全阀载入（① 豁免白名单 / ② 账本引用集 / ④ 启动时孤儿快照）───────────────
// ① 处置标记 origin 白名单：/只标记不删的行（被替换副本 / 下线 IDX / 恢复回灌）。
// 这些行的处置语义是「保留作证据」——永远不进删除面。
const EXEMPT_ORIGINS = new Set(['recovery', 'superseded', 'legacy-hidden-idx', 'archived'])
// ④ 启动时孤儿快照（加载即定、只读）：无专题属主 且 event_entities 零链接。
// 删除面必须 ⊆ 本集合——第 1 步链接重审（减法）会新造孤儿（④ 实测 5 个
// 其中 3 个被账本引用），那些不算启动孤儿、一律不删。
const loadLinkedIds = new Set(links.map((l) => l.event_id))
const startupOrphanIds = new Set(
  events.filter((e) => !ownerByEvent.has(e.id) && !loadLinkedIds.has(e.id)).map((e) => e.id),
)
// ② 账本证据引用集：forecast_events.evidence_event_ids 是**非 FK 文本内嵌 JSON 数组**
// （management_statements.id 的合成 id 同理），删事件不报错、不级联——最隐蔽的悬空来源。
// 账本引用不是外键，解析失败时不得假定证据为空。
const ledgerRefs = new Map() // eventId -> { rows, activeRows }
let ledgerRowsChecked = 0
let ledgerRowsWithEvidence = 0
for (const r of db.prepare(`SELECT id, superseded_at, evidence_event_ids FROM forecast_events`).all()) {
  ledgerRowsChecked++
  const arr = JSON.parse(r.evidence_event_ids ?? '[]')
  if (!Array.isArray(arr) || arr.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid ledger evidence: ' + r.id)
  if (arr.length) ledgerRowsWithEvidence++
  for (const raw of arr) {
    if (typeof raw !== 'string' || !raw) continue
    const cur = ledgerRefs.get(raw) ?? { rows: 0, activeRows: 0 }
    cur.rows++
    if (r.superseded_at == null) cur.activeRows++
    ledgerRefs.set(raw, cur)
  }
}
const ledgerSummary = { eventIds: ledgerRefs.size, forecastRowsChecked: ledgerRowsChecked, forecastRowsWithEvidence: ledgerRowsWithEvidence }

// ── 四类宇宙收口过滤（确定「立刻修」）─────────────────────────────
// 实体重建（toAdd → insEntity）只放行四类宇宙内 ref：A股 .SS/.SZ、ASX .AX、港股 .HK
// （isCoreMarketTicker：后缀判定，BLUE_LINE_CORE_MARKETS 可覆盖，默认 ss,sz,ax,hk）
// + SPOT-* 商品 ref。其余（美股/日股裸代码、.CO/.DE 等其他市场）不建实体、不置 tracked、
// 不复活。根因：buildDynamicEntityTerms 的种子字典含大量宇宙外代码（TICKER_ENTITY_TERMS
// 的美股 TSLA/NVDA/BABA/LI/NIO/XPEV/GS/C… 与 STOCK_TOPICS 白名单），linkVerdict 文本
// 命中后 insEntity 的 ON CONFLICT DO UPDATE SET tracked=1 会把 data-governance 已清理的
// 宇宙外实体复活为 tracked（实测 dry-run 拟复活 38 个已删实体、含 10 个白名单
// featured，227 条宇宙外链接）。此过滤是唯一闸口：宇宙边界由 人工确定（历史记录
// analysis.md），删除本过滤 = 重开宇宙，必须先问。
const inUniverse = (ref) => isCoreMarketTicker(ref) || String(ref).startsWith('SPOT-')

// ── 1+2. 链接重审 + 证据补链 ─────────────────────────────────────────────────
const relink = [] // {eventId, ref, origin, action: keep|update|add|delete}
const seen = new Set()
let keptEvidence = 0, keptSweep = 0, keptUnverified = 0, keptName = 0
for (const l of links) {
  const key = `${l.event_id}|${l.entity_ref}`
  seen.add(key)
  const ev = evById.get(l.event_id)
  if (!ev) { relink.push({ ...l, action: 'delete', why: 'event-missing' }); continue }
  // 管线原生归属（evidence / stock-sweep / llm-name）原样保留——不是 LLM 猜测，不得在
  // 重建时用 linkVerdict 重审降级。事故：全量重审把 167 条原生归属按
  // 「文本未点名」误删（港股/美股公告与个股直采标题常不重复点名公司），并连带孤儿
  // 事件清理删掉 49 个事件（个股页时间线缩水、预测口径失衡）。linkVerdict 只对
  // llm-unverified（建链时字典不可验证、暂收待审的链接）生效。origin NULL 的历史行
  // 同样保守保留（无从重审）。
  if (l.origin !== 'llm-unverified') {
    if (l.origin === 'evidence') keptEvidence++
    else if (l.origin === 'stock-sweep') keptSweep++
    else keptName++
    relink.push({ ...l, action: 'keep' })
    continue
  }
  const verdict = linkVerdict(dict, l.entity_ref, textOf(ev), { title: ev?.title })
  if (verdict === 'evidence') { keptEvidence++; relink.push({ ...l, action: 'update', origin: 'evidence' }); continue }
  if (verdict === 'reject') {
    // 有属主专题：写路径今天就会拒绝（LLM 误标）；无属主（个股 sweep 直采）：裸代码检索
    // 时代的打捞噪声（F 的 sweep 捞回整批法拉第未来）。两者都删。
    relink.push({ ...l, action: 'delete', why: ownerByEvent.has(l.event_id) ? 'no-evidence' : 'sweep-noise' }); continue
  }
  // unverified（实体无名称可验证）：暂收；无属主的保留 stock-sweep 语义
  const origin = ownerByEvent.has(l.event_id) ? 'llm-unverified' : 'stock-sweep'
  if (origin === 'llm-unverified') keptUnverified++; else keptSweep++
  relink.push({ ...l, action: l.origin === origin ? 'keep' : 'update', origin })
}
const toDelete = relink.filter((r) => r.action === 'delete')
const toUpdate = relink.filter((r) => r.action === 'update')
const toAdd = []
let skippedOutOfUniverse = 0 // 宇宙外 ref 的 evidence 命中数：仅统计（前后对比口径），不补链
for (const ev of events) {
  const text = textOf(ev)
  for (const ref of Object.keys(dict)) {
    if (linkVerdict(dict, ref, text, { title: ev?.title }) !== 'evidence') continue
    if (!inUniverse(ref)) { skippedOutOfUniverse++; continue } // 四类宇宙收口：不建实体、不置 tracked、不复活
    const key = `${ev.id}|${ref}`
    if (seen.has(key)) continue
    seen.add(key)
    toAdd.push({ eventId: ev.id, ref, origin: 'evidence' })
  }
}
report.steps.links = {
  total: links.length,
  keptEvidence, keptSweep, keptUnverified, keptName,
  originUpdated: toUpdate.length,
  deleted: toDelete.length,
  evidenceAdded: toAdd.length,
  evidenceSkippedOutOfUniverse: skippedOutOfUniverse,
  deletedByEntity: Object.entries(toDelete.reduce((m, r) => ({ ...m, [r.entity_ref]: (m[r.entity_ref] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]).slice(0, 20),
}

// 重审后的最终链接图（供缓存重算/生命周期用）
const finalLinks = new Map() // eventId -> Set(ref)
const linksByEntity = new Map() // ref -> count
for (const r of relink) {
  if (r.action === 'delete') continue
  if (!finalLinks.has(r.event_id)) finalLinks.set(r.event_id, new Set())
  finalLinks.get(r.event_id).add(r.entity_ref)
  linksByEntity.set(r.entity_ref, (linksByEntity.get(r.entity_ref) ?? 0) + 1)
}
for (const a of toAdd) {
  if (!finalLinks.has(a.eventId)) finalLinks.set(a.eventId, new Set())
  finalLinks.get(a.eventId).add(a.ref)
  linksByEntity.set(a.ref, (linksByEntity.get(a.ref) ?? 0) + 1)
}

// ── 3b. 重复实体合并（已停用）────────────────────────────────────────────────
// 原逻辑「按 name 相等分组 → 选主 → 删 loser 行」会误删主实体：选主规则（只比链接数 +
// 短 ref）与 canonical_ref 的选主相反，且 ref 是 PK+FK，删行破坏 event_entities +
// canonical_ref 外键。已停用：实体去重只走 canonical_ref 的 mark-only 语义
// （scripts/backfill-canonical-ref.mjs），本脚本绝不删实体行——不生成合并对、不重挂
// 链接、不删实体行；缓存重算/生命周期按未合并的原始 ref 归属计算。
report.steps.entityMerges = { disabled: true, pairs: 0, detail: [] }

// ── 3. 专题 tickers 缓存重算 ─────────────────────────────────────────────────
const eventsByStory = new Map()
for (const r of storyEvents) {
  if (!eventsByStory.has(r.story_id)) eventsByStory.set(r.story_id, [])
  eventsByStory.get(r.story_id).push(r.event_id)
}
const tickerUpdates = []
for (const s of stories) {
  const evIds = eventsByStory.get(s.id) ?? []
  if (!evIds.length) continue
  const freq = new Map()
  for (const id of evIds) for (const ref of finalLinks.get(id) ?? []) freq.set(ref, (freq.get(ref) ?? 0) + 1)
  const derived = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([ref]) => ref)
  const cached = JSON.parse(s.tickers ?? '[]')
  const same = cached.length === derived.length && cached.every((t) => derived.includes(t))
  if (!same) tickerUpdates.push({ id: s.id, title: s.title, from: cached, to: derived, clearMarketPrimary: derived.length === 0 && s.market_primary === 1 })
}
report.steps.tickerCache = { storiesUpdated: tickerUpdates.length, marketPrimaryCleared: tickerUpdates.filter((t) => t.clearMarketPrimary).length, detail: tickerUpdates.slice(0, 50) }

// ── 4. 生命周期（实体下线；删除行已停用，见下）─────────────────────────────────
const untrack = [] // swept 过仍零链接的 tracked 实体
const dropEntities = [] // 未 tracked 且零链接的实体行
for (const e of entityRows) {
  const count = linksByEntity.get(e.ticker || e.ref) ?? 0
  if (count > 0) continue
  if (e.tracked === 1 && Number(e.last_refreshed_ms ?? 0) > 0) untrack.push(e.ref)
  if (e.tracked !== 1) dropEntities.push(e.ref)
}
report.steps.lifecycle = { untracked: untrack.length, entitiesDropped: 0, entitiesDropDisabled: dropEntities.length, untrackRefs: untrack.slice(0, 30) }

// 孤儿判定依赖 finalLinks 的准确性：原生链接不再被重审删除（治本，见上）
// 故个股直采事件只要有 1 条原生链接就保命，不会重演 的连锁误删。
// ── 4. 孤儿删除面（R-01 ④：只删「加载时已是孤儿」）──────────────────────────────
// 旧版（补丁前）：删除面 = 最终孤儿（无属主 + 零链接）且 origin !== 'recovery'。
// 只认 recovery 一个豁免值 ⇒ /的 superseded / legacy-hidden-idx 标记行
//     （730+ 行，其中 349 个事件被账本引用）会被删；
//   · 按**最终判定**删 ⇒ 第 1 步链接重审（减法）新造的 5 个孤儿被当成历史孤儿删掉
//     （其中 3 个被账本引用）——自己造孤儿再删。
// 新版：删除面 = 启动快照孤儿（载入处 startupOrphanIds）∩ 最终孤儿；再经 ①③② 保护过滤。
const finalOrphanEvents = events.filter((e) => !ownerByEvent.has(e.id) && !finalLinks.has(e.id))
const finalOrphanIds = new Set(finalOrphanEvents.map((e) => e.id))
const orphanCandidates = finalOrphanEvents.filter((e) => startupOrphanIds.has(e.id))
const orphanSkippedNotStartup = finalOrphanEvents.filter((e) => !startupOrphanIds.has(e.id))
const orphanProtectedByOrigin = orphanCandidates.filter((e) => EXEMPT_ORIGINS.has(e.origin))
// 孤儿按定义无属主；属主保护对孤儿路径恒 0，保留显式判定是为了「四件套」逐条可核。
const orphanProtectedByOwner = orphanCandidates.filter((e) => ownerByEvent.has(e.id))
const orphanEligible = orphanCandidates.filter((e) => !EXEMPT_ORIGINS.has(e.origin) && !ownerByEvent.has(e.id) && !previousSurvivors.has(e.id) && !auditIds.has(e.id))

// ── 5. 同日同题重复事件自动合并（R-01 ② 日期窗 + ③ 四重保护）────────────────────
// R-01 ②：分组键 = normTitle(title) + '|' + date.slice(0,10)。旧口径只有 normTitle ⇒
// 同名不同日的**真事件**会被合并（实测 FOMC / 10-28 / 12-09 三场不同会议
//   同标题、跨度 84 天；全库旧口径跨日期组 130 组 / 323 行）。同日同题才视为重复。
// R-01 ④/①/③/②：删除副本行同样受「启动孤儿 / 处置标记 / 专题属主 / 账本引用」四重限制；
//   组内只要有 1 行受限就**整组跳过**——半合并会把未重挂完的重复留在库里，不如不并。
//   保留「链接数最多者」旧规则（score 不变）。
const normTitle = (t) => String(t ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
const dateKeyOf = (d) => String(d ?? '').slice(0, 10) // 日期窗（当日；跨日即不同组）
const dupGroups = new Map()
for (const e of events) {
  const k = normTitle(e.title)
  if (!k) continue
  const key = `${k}|${dateKeyOf(e.date)}`
  if (!dupGroups.has(key)) dupGroups.set(key, [])
  dupGroups.get(key).push(e)
}
const dupMerges = [] // 实际执行：{keepId, dropIds, title, dateKey}
const dupRawDropIds = [] // 所有候选副本（保护过滤前，用于报告透明度）
const dupGateDrops = [] // 通过 ④①③、进入账本硬闸（② 前）的副本行
const dupProtected = { byStartupSnapshot: [], byOrigin: [], byOwner: [], byLedger: [] }
const dupStats = { groups: 0, groupsMerged: 0, groupsSkipped: 0, skippedNotStartup: 0, skippedOrigin: 0, skippedOwner: 0, skippedLedger: 0, skippedAudit: 0, skippedMixed: 0 }
for (const group of dupGroups.values()) {
  if (group.length < 2) continue
  dupStats.groups++
  const score = (id) => (finalLinks.get(id)?.size ?? 0) * 10 + (ownerByEvent.has(id) ? 1 : 0)
  const sorted = [...group].sort((a, b) => score(b.id) - score(a.id) || a.id.localeCompare(b.id))
  const dropIds = sorted.slice(1).map((e) => e.id)
  dupRawDropIds.push(...dropIds)
  const reasons = new Map()
  for (const id of dropIds) {
    const ev = evById.get(id) ?? {}
    if (!startupOrphanIds.has(id)) { reasons.set(id, 'not-startup-orphan'); dupProtected.byStartupSnapshot.push(id); continue }
    if (EXEMPT_ORIGINS.has(ev.origin)) { reasons.set(id, 'exempt-origin'); dupProtected.byOrigin.push(id); continue }
    if (ownerByEvent.has(id)) { reasons.set(id, 'has-owner'); dupProtected.byOwner.push(id); continue }
    if (auditIds.has(id)) { reasons.set(id, 'audit'); continue }
    dupGateDrops.push(id) // ④①③ 通过：进入批 ② 账本硬闸判定
    if (ledgerRefs.has(id)) { reasons.set(id, 'ledger-ref'); dupProtected.byLedger.push(id); continue }
  }
  if (reasons.size) {
    dupStats.groupsSkipped++
    const kinds = new Set(reasons.values())
    if (kinds.size > 1) dupStats.skippedMixed++
    else {
      const only = [...kinds][0]
      if (only === 'not-startup-orphan') dupStats.skippedNotStartup++
      else if (only === 'exempt-origin') dupStats.skippedOrigin++
      else if (only === 'has-owner') dupStats.skippedOwner++
      else if (only === 'audit') dupStats.skippedAudit++
      else dupStats.skippedLedger++
    }
    continue
  }
  dupStats.groupsMerged++
  dupMerges.push({ keepId: sorted[0].id, dropIds, title: sorted[0].title, dateKey: dateKeyOf(sorted[0].date) })
}

// ── 6. R-01 ③ 硬闸（② 账本引用）+ 最终删除面 ────────────────────────────────────
// 删除面（④ → ① → ③ 过滤后）若仍与账本证据引用集相交 ⇒ **默认 exit 2、零写**：
// 说明「脚本判定想删的」与「账本证据保护」不一致，属需要人工复核的异常，不是自动放行。
// `--allow-evidence-deletion` 只越过本闸门并留审计报告；受保护行（①②③）在任何模式下都不删。
const orphanLedgerProtected = orphanEligible.filter((e) => ledgerRefs.has(e.id))
const gatePool = [...orphanEligible.map((e) => e.id), ...dupGateDrops]
const gateHits = [...new Set(gatePool.filter((id) => ledgerRefs.has(id)))]
const gateActiveRows = gateHits.reduce((s, id) => s + (ledgerRefs.get(id)?.activeRows ?? 0), 0)
const gateDetail = gateHits.slice(0, 20).map((id) => {
  const ev = evById.get(id) ?? {}
  const led = ledgerRefs.get(id) ?? { rows: 0, activeRows: 0 }
  return {
    id,
    title: String(ev.title ?? '').slice(0, 80),
    origin: ev.origin ?? '(null)',
    ownerStory: ownerByEvent.get(id) ?? null,
    ledgerRows: led.rows,
    ledgerActiveRows: led.activeRows,
    inStartupOrphanSnapshot: startupOrphanIds.has(id),
  }
})
const gateExits = !allowEvidenceDeletion && gateHits.length > 0

const dupDropIds = new Set(dupMerges.flatMap((m) => m.dropIds))
const keepIds = new Set(dupMerges.map(m => m.keepId))
// 孤儿路径：账本引用行剔除（② 硬保护）；已被第 5 步合并的副本不重复走孤儿删除。
const orphanDeletes = orphanEligible
  .map((e) => e.id)
  .filter((id) => !ledgerRefs.has(id) && !dupDropIds.has(id) && !keepIds.has(id))
const deletionSurfaceIds = [...orphanDeletes, ...dupDropIds]
if (deletionSurfaceIds.some(id => keepIds.has(id))) throw new Error('A merge survivor is scheduled for deletion')
report.planId = createHash('sha256').update(JSON.stringify({
  planRevision, orphanDeletes, dupMerges, toDelete, toUpdate, toAdd, tickerUpdates, untrack,
})).digest('hex')
db.exec('COMMIT')

// dry-run 与 --yes 共用同一份判定（本段之后只剩输出/执行分支）。
report.steps.orphanEvents = {
  deleted: orphanDeletes.length,
  startupOrphanSnapshot: startupOrphanIds.size,
  rawCandidates: orphanCandidates.length, // ④ 后候选（启动孤儿 ∩ 最终孤儿）
  finalOrphans: finalOrphanEvents.length,
  skippedNotStartupOrphan: orphanSkippedNotStartup.length, // ④ 拦下的「重审新造孤儿」
  exemptedByOrigin: orphanProtectedByOrigin.length, // ①
  protectedByOwner: orphanProtectedByOwner.length, // ③（孤儿路径恒 0，透明）
  protectedByLedger: orphanLedgerProtected.length, // ②
  ids: orphanDeletes.slice(0, 30),
}
report.steps.duplicateEvents = {
  dateWindow: 'normTitle(title)|date.slice(0,10)',
  groups: dupStats.groups,
  groupsMerged: dupStats.groupsMerged,
  groupsSkipped: dupStats.groupsSkipped,
  skippedDetail: {
    notStartupOrphan: dupStats.skippedNotStartup,
    exemptOrigin: dupStats.skippedOrigin,
    hasOwner: dupStats.skippedOwner,
    ledgerRef: dupStats.skippedLedger,
    audit: dupStats.skippedAudit,
    mixed: dupStats.skippedMixed,
  },
  eventsRemoved: dupDropIds.size,
  detail: dupMerges.slice(0, 20),
}
report.steps.safety = {
  exemptOrigins: [...EXEMPT_ORIGINS],
  auditEventIds: auditIds.size,
  allowEvidenceDeletion,
  startupOrphanSnapshot: {
    count: startupOrphanIds.size,
    byOrigin: events.reduce((m, e) => {
      if (!startupOrphanIds.has(e.id)) return m
      const o = e.origin ?? '(null)'
      m[o] = (m[o] ?? 0) + 1
      return m
    }, {}),
  },
  ledger: ledgerSummary,
  rawDeletionSurface: {
    orphanJudgment: finalOrphanIds.size,
    duplicateDropCandidates: dupRawDropIds.length,
    union: new Set([...finalOrphanIds, ...dupRawDropIds]).size,
  },
  // 修改书 要求的三段保护清单（逐 id，便于人工复核/负控断言）
  protectedByOriginIds: [...new Set([...orphanProtectedByOrigin.map((e) => e.id), ...dupProtected.byOrigin])],
  protectedByOwnerIds: [...new Set([...orphanProtectedByOwner.map((e) => e.id), ...dupProtected.byOwner])],
  protectedByLedgerIds: gateHits,
  protectedByStartupSnapshotIds: [
    ...new Set([...orphanSkippedNotStartup.map((e) => e.id), ...dupProtected.byStartupSnapshot]),
  ],
  gate: {
    projectedDeletionIntersectLedger: gateHits.length,
    activeLedgerRows: gateActiveRows,
    wouldExit2: gateExits,
    detail: gateDetail,
  },
  deletionSurface: {
    total: deletionSurfaceIds.length,
    orphanPath: orphanDeletes.length,
    duplicatePath: dupDropIds.size,
    ids: deletionSurfaceIds.slice(0, 100),
  },
}

// ── 输出 / 执行 ─────────────────────────────────────────────────────────────
const compactSteps = {
  ...report.steps,
  tickerCache: { ...report.steps.tickerCache, detail: undefined },
  safety: { ...report.steps.safety },
}
console.log(JSON.stringify({ ...report, steps: compactSteps }, null, 2))
for (const [ref, n] of report.steps.links.deletedByEntity) console.log(`  断链 ${ref}: ${n} 条`)
for (const t of tickerUpdates.slice(0, 20)) console.log(`  缓存 ${t.id}: [${t.from.join(',')}] → [${t.to.join(',')}]${t.clearMarketPrimary ? '（清 marketPrimary）' : ''}`)
console.log(`\n[R-01 安全阀] 启动孤儿快照 ${report.steps.safety.startupOrphanSnapshot.count} / ④ 拦下「重审新造孤儿」${orphanSkippedNotStartup.length} / ① 标记行 ${orphanProtectedByOrigin.length + dupProtected.byOrigin.length} / ③ 属主行 ${orphanProtectedByOwner.length + dupProtected.byOwner.length} / ② 账本引用 ${gateHits.length}（活跃账本行 ${gateActiveRows}）`)
console.log(`[R-01 删除面] 合计 ${deletionSurfaceIds.length} = 孤儿路径 ${orphanDeletes.length} + 同日重复合并 ${dupDropIds.size}（合并组 ${dupStats.groupsMerged}，跳过组 ${dupStats.groupsSkipped}）`)

// R-01 硬闸：默认拒绝。必须发生在备份/任何写操作之前。
if (gateExits) {
  console.error(`\n❌ R-01 硬闸触发：删除面 ∩ 账本证据引用 = ${gateHits.length} 个事件（活跃账本行 ${gateActiveRows}）——**exit 2、零写**。`)
  console.error('   这说明「脚本判定想删的行」与「账本证据保护」不一致，需人工复核后才可继续。前 20 条：')
  for (const d of gateDetail) console.error(`   - ${d.id} | origin=${d.origin} | ledger rows=${d.ledgerRows}/active=${d.ledgerActiveRows} | ${d.title}`)
  console.error('   复核后如只需执行安全子集，可加 --allow-evidence-deletion（该 flag **只越过本闸门**；①②③ 受保护行在任何模式下都不删）。')
  db.close()
  process.exit(2)
}

if (!yes) {
  console.log('\ndry-run：加 --yes 执行（会先备份 DB；受保护行在任何模式下都不删）')
  db.close()
  process.exit(0)
}

// --yes 执行前最后一道防线（防御性断言）：最终删除面不得含受保护行 / 非启动孤儿。
// 任何一条违反 ⇒ 抛错中止（发生在备份与写库之前，零写）。
const unsafeDeleteIds = deletionSurfaceIds.filter((id) => {
  const e = evById.get(id) ?? {}
  return auditIds.has(id) || ledgerRefs.has(id) || EXEMPT_ORIGINS.has(e.origin) || ownerByEvent.has(id) || !startupOrphanIds.has(id)
})
if (unsafeDeleteIds.length) {
  db.close()
  throw new Error(`R-01 执行前复核失败：删除面含 ${unsafeDeleteIds.length} 条受保护/非启动孤儿行（${unsafeDeleteIds.slice(0, 10).join(', ')}）——已中止，未写库`)
}

if (expectedPlan !== undefined && expectedPlan !== report.planId) {
  db.close()
  throw new Error('Stale plan. Preview the current database again.')
}

db.exec('BEGIN IMMEDIATE')
try {
  if (revision() !== planRevision) throw new Error('Ownership, evidence or repair inputs changed. Run a fresh preview.')
  const backup = snapshotBeforeWrite(db, dbPath, dbPath + '.pre-rebuild-' + now.replaceAll(':', '-'))
  console.log('已备份 → ' + backup)
  // A survivor can lack a story or company. Remember it across later sweeps
  // without overwriting the event's actual ingestion origin.
  if (keepIds.size) {
    db.exec('CREATE TABLE IF NOT EXISTS rebuild_survivors (event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE)')
    const keep = db.prepare('INSERT OR IGNORE INTO rebuild_survivors VALUES (?)')
    for (const id of keepIds) keep.run(id)
  }
  const delLink = db.prepare(`DELETE FROM event_entities WHERE event_id=? AND entity_ref=?`)
  for (const r of toDelete) delLink.run(r.event_id, r.entity_ref)
  const updOrigin = db.prepare(`UPDATE event_entities SET origin=? WHERE event_id=? AND entity_ref=?`)
  for (const r of toUpdate) updOrigin.run(r.origin, r.event_id, r.entity_ref)
  const insLink = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 1, ?)`)
  const insEntity = db.prepare(`
    INSERT INTO entities (ref, type, name, name_zh, ticker, featured, tracked, updated_at)
    VALUES (?, 'company', ?, ?, ?, ?, 1, ?)
    ON CONFLICT(ref) DO UPDATE SET tracked=1, updated_at=excluded.updated_at`)
  for (const a of toAdd) {
    // 双保险（四类宇宙收口）：toAdd 构造时已过滤，此处兜底拒绝宇宙外 ref
    // 建实体/建链——复活一条 tracked 实体就会把已清理的个股页重新上线。
    if (!inUniverse(a.ref)) continue
    const info = STOCK_TOPICS[a.ref]
    insEntity.run(a.ref, info?.nameEn ?? null, info?.name ?? null, a.ref, info ? 1 : 0, now)
    insLink.run(a.eventId, a.ref, a.origin)
  }
  const updStoryMp = db.prepare(`UPDATE stories SET tickers=?, market_primary=0, updated_at=? WHERE id=?`)
  const updStory = db.prepare(`UPDATE stories SET tickers=?, updated_at=? WHERE id=?`)
  for (const t of tickerUpdates) {
    if (t.clearMarketPrimary) updStoryMp.run(JSON.stringify(t.to), now, t.id)
    else updStory.run(JSON.stringify(t.to), now, t.id)
  }
  const doUntrack = db.prepare(`UPDATE entities SET tracked=0, updated_at=? WHERE ref=?`)
  for (const ref of untrack) doUntrack.run(now, ref)
  // 实体合并（已停用）：原「删 loser 行」逻辑会误删主实体（ref 是 PK+FK，删行破坏
  // event_entities + canonical_ref 外键）。实体去重改走 canonical_ref 的 mark-only 语义
  // （scripts/backfill-canonical-ref.mjs），本脚本绝不删实体行。mergePairs 恒为空，故整段注释掉。
  // const getEnt = db.prepare(`SELECT name, name_zh, aliases, tracked, featured FROM entities WHERE ref=?`)
  // const insLinkMerge = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, ?, ?)`)
  // const delLinksOf = db.prepare(`DELETE FROM event_entities WHERE entity_ref=?`)
  // const updWinner = db.prepare(`UPDATE entities SET name=COALESCE(NULLIF(name,''), ?), name_zh=COALESCE(NULLIF(name_zh,''), ?), aliases=?, tracked=MAX(tracked, ?), featured=MAX(featured, ?), updated_at=? WHERE ref=?`)
  // const delEnt = db.prepare(`DELETE FROM entities WHERE ref=?`)
  // for (const p of mergePairs) {
  //   const loserRows = db.prepare(`SELECT event_id, mention_count, origin FROM event_entities WHERE entity_ref=?`).all(p.loser)
  //   for (const r of loserRows) insLinkMerge.run(r.event_id, p.winner, r.mention_count, r.origin)
  //   delLinksOf.run(p.loser)
  //   const L = getEnt.get(p.loser)
  //   if (L) {
  //     const W = getEnt.get(p.winner)
  //     let mergedAliases = W?.aliases ?? '[]'
  //     try { mergedAliases = JSON.stringify([...new Set([...JSON.parse(W?.aliases ?? '[]'), ...JSON.parse(L.aliases ?? '[]')])]) } catch { /* 保留胜者原值 */ }
  //     updWinner.run(L.name, L.name_zh, mergedAliases, L.tracked, L.featured, now, p.winner)
  //     delEnt.run(p.loser)
  //   }
  // }
  // 生命周期删行（已停用）：未 tracked 且零链接的实体行不再删除——ref 是 PK+FK，删行可能
  // 破坏 canonical_ref 外键。保留 tracked→0 的下线（untrack），实体行本身不清除。
  // const delEntity = db.prepare(`DELETE FROM entities WHERE ref=?`)
  // for (const ref of dropEntities) delEntity.run(ref)
  const delEvent = db.prepare(`DELETE FROM events WHERE id=?`)
  // R-01：只删经「④ 启动孤儿 → ①③② 保护过滤」后的最终孤儿删除面（与 dry-run 同一份数组）
  for (const id of orphanDeletes) delEvent.run(id)
  // 精确重复合并：字段补缺（图/major 取并集）→ 重挂外键（INSERT OR IGNORE 防撞）→ 删除副本
  const fillFields = db.prepare(`UPDATE events SET
    image_url=COALESCE(image_url, (SELECT image_url FROM events WHERE id=?)),
    major=MAX(major, (SELECT major FROM events WHERE id=?))
    WHERE id=?`)
  const moveStory = db.prepare(`INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at) SELECT story_id, ?, is_primary, added_by, added_at FROM story_events WHERE event_id=?`)
  const moveEntity = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) SELECT ?, entity_ref, mention_count, origin FROM event_entities WHERE event_id=?`)
  const moveSource = db.prepare(`INSERT INTO event_sources (event_id, source_id, url)
    SELECT ?, source_id, url FROM event_sources WHERE event_id=?
    ON CONFLICT(event_id, source_id) DO UPDATE SET url=excluded.url
    WHERE COALESCE(event_sources.url,'')='' AND COALESCE(excluded.url,'')<>''`)
  const moveTag = db.prepare(`INSERT OR IGNORE INTO event_subject_tags (event_id, tag, is_primary) SELECT ?, tag, is_primary FROM event_subject_tags WHERE event_id=?`)
  for (const m of dupMerges) {
    for (const dropId of m.dropIds) {
      fillFields.run(dropId, dropId, m.keepId)
      moveStory.run(m.keepId, dropId)
      moveEntity.run(m.keepId, dropId)
      moveSource.run(m.keepId, dropId)
      moveTag.run(m.keepId, dropId)
      delEvent.run(dropId) // FK CASCADE 清掉旧关联行
    }
  }
  const exists = db.prepare('SELECT 1 FROM events WHERE id=?')
  for (const id of keepIds) if (!exists.get(id)) throw new Error('Missing survivor: ' + id)
  for (const id of deletionSurfaceIds) if (exists.get(id)) throw new Error('Deletion failed: ' + id)
  checkReferences(db)
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  throw err
}

mkdirSync(join(dirname(dbPath), 'backups'), { recursive: true })
const reportPath = join(dirname(dbPath), 'backups', `rebuild-derived-report-${now.replaceAll(':', '-')}.json`)
writeFileSync(reportPath, JSON.stringify(report, null, 2))
console.log(`done。报告 → ${reportPath}`)
