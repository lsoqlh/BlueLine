#!/usr/bin/env node
// ci-exempt: 需 DB——从 server/blueline.sqlite 做 /tmp 只读副本（VACUUM INTO）后跑；CI 无主库 ⇒ exit 2，不假绿。
//
// 前端写面切流（src/modules/present/lib/writeFace.ts）与旧 `POST /api/state`（mode:merge）的
// **新旧等价回放**（计划书 A9 / / /tmp 副本，主库零写」
// 证据 明确把 A9 parity 列为 必补项）。
//
// 测试方式（双车道 + 同一 base 副本，避免「先旧后新」的串行污染）：
//   0. 主库只读 `VACUUM INTO` 出**一份 base 副本**；两条车道（legacy / v2）再从 base 各自
//      `VACUUM INTO` 一份**独立副本**，输入逐字节相同。
//   1. 两条车道都先做一次「空 payload 的旧 merge 写」canonicalize（= 旧路径的不动点；
//      实测该写只把 1 条 story 的 `tickers` 缓存列改成读侧派生值，其余内容不变）——
//      保证之后旧车道「全库重写」不再引入与内容无关的漂移，比较才只反映真实语义差异。
//   2. legacy 车道：复刻 server/index.mjs 的 `POST /api/state` merge 分支
//      （入站事件标题去重 + state-store.mergeStatePayload + persistState）落库。
//      v2 车道：**直接 import 真实前端适配层 `src/modules/present/lib/writeFace.ts`**（Node 26 原生 TS
//      类型擦除；本脚本用 fetch shim 把 /api/v2/* 转发给真实 `server/modules/present/v2-api.mjs` 的
// `handleV2`——不监听端口、不起服务），把同一份浏览器本地变更 flush 到 /////。
//   3. 每个场景跑两遍（第二遍 = 幂等回放，模拟保存失败后的重试），断言两次后归一化 DB
//      终态逐表相同（幂等）。
//   4. v2 车道补 409/422 错误路径：断言状态码/错误码 + **DB 零变化**（旧路径没有这两个守卫，
//      属 v2 侧防御性契约，不参与新旧等价比较，单独断言）。
//   5. 归一化比较（排除**写路径时间戳**：stories/events 的 created_at/updated_at、
//      story_events.added_at、state_info.savedAt；其余列全比），并额外比较
//      `assembleState` 全量 JSON 的 sha256（A9「归一化后 assembleState 逐字节一致」口径）。
//
// 三条残余风险（本脚本覆盖不到，证据文档单列）：
//   · **full 形态未覆盖**：本机/生产当前 `BLUE_LINE_PRODUCT_MODE=macro`，脚本固定 macro
// 运行（full 下 / 会走实体建行/event_entities 链接，未回放）。
//   · **A9 七场景只覆盖 3 个**（story patch / events add+source / merge）+ 幂等 + 409/422；
// （单事件 patch）/（删事件解链）/（删专题）/ 独立回放、sweep 自愈写未覆盖。
// ** 的「权威 events detach」与旧 merge 的并集语义**在「服务端在本轮 merge 前又新增了
//     事件、而本地事件数组尚未拉取」的竞态窗口内不等价——本脚本副本是静态库，无法构造该竞态；
//     前端用 `eventsUnloaded` 护栏（eventTotal>0 且本地 events 空 ⇒ 跳过合并）缩小窗口，
//     该残余风险登记在证据文档。
//
// 用法：node scripts/test-write-face-parity.mjs
//       BLUE_LINE_DB=/path/to/other.sqlite node scripts/test-write-face-parity.mjs
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const HERE = fileURLToPath(import.meta.url)
const REPO = join(dirname(HERE), '..')
const MAIN_DB = resolve(process.env.BLUE_LINE_DB ?? join(REPO, 'server/blueline.sqlite'))
const TOKEN = 'task39-parity-admin-token'
const MARKER = 'task39-'
const FIXED_TS = '2026-12-01T00:00:00.000Z'
const FIXED_LAST_REFRESHED = 1793600000000
const NEW_EVENT_DATE = '2026-12-05'
const ALL_SCENARIOS = ['storyPatch', 'eventsAdd', 'merge']
const SCENARIOS = (process.env.PARITY_SCENARIOS ?? '').split(',').filter(Boolean).length
  ? (process.env.PARITY_SCENARIOS ?? '').split(',').filter(Boolean)
  : ALL_SCENARIOS
const LANES = ['legacy', 'v2']

// ═══════════════════════════════════════════════════════════════════════════════
// 共用快照（归一化 DB 终态）：排除列 = 写路径时间戳（各自 savedAt，语义等价）。
// ═══════════════════════════════════════════════════════════════════════════════
const TABLE_SQLS = {
  stories: `SELECT id, kind, title, dek, status, urgency, position, pinned, primary_tag, tags, tickers,
      query, query_en, market_primary, image_url, started_at, lat, lon, place,
      forecast_at, forecast, last_refreshed_ms, next_refresh_in, updated_by_agent
    FROM stories ORDER BY id`,
  events: `SELECT id, date, title, summary, major, image_url, lat, lon, place, enriched, keywords,
      source_quote, quantities FROM events ORDER BY id`,
  story_events: `SELECT story_id, event_id, is_primary, added_by FROM story_events ORDER BY story_id, event_id`,
  event_entities: `SELECT event_id, entity_ref, mention_count, origin FROM event_entities ORDER BY event_id, entity_ref`,
  event_subject_tags: `SELECT event_id, tag, is_primary FROM event_subject_tags ORDER BY event_id, tag`,
  event_sources: `SELECT event_id, source_id, url FROM event_sources ORDER BY event_id, source_id`,
  sources: `SELECT id, name, tier, score, note, url FROM sources ORDER BY id`,
  subject_tags: `SELECT path, name_zh, parent FROM subject_tags ORDER BY path`,
  meta: `SELECT key, value FROM meta ORDER BY key`,
}
const COUNT_SQLS = {
  stories: 'SELECT COUNT(*) c FROM stories',
  events: 'SELECT COUNT(*) c FROM events',
  story_events: 'SELECT COUNT(*) c FROM story_events',
  event_entities: 'SELECT COUNT(*) c FROM event_entities',
  event_sources: 'SELECT COUNT(*) c FROM event_sources',
  event_subject_tags: 'SELECT COUNT(*) c FROM event_subject_tags',
  sources: 'SELECT COUNT(*) c FROM sources',
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}
function dumpTables(db) {
  const tables = {}
  for (const [name, sql] of Object.entries(TABLE_SQLS)) tables[name] = db.prepare(sql).all()
  const counts = {}
  for (const [name, sql] of Object.entries(COUNT_SQLS)) counts[name] = db.prepare(sql).get().c
  return { tables, counts }
}
/*** 全量快照：归一化表 + counts +assembleState 全量 JSON 哈希。 */
async function snapshot(db, { withAssemble = false } = {}) {
  const base = dumpTables(db)
  const tablesJson = JSON.stringify(base.tables)
  let assembleHash = null
  if (withAssemble) {
    const { assembleState } = await import('../server/shared/db/access.mjs')
    // A9 口径「归一化时间戳后逐字节一致」：assembleState 顶层 `savedAt` 是写路径时间戳
    // （每次写 = 各自 savedAt），比较前剔除；其余内容全部参与哈希。
    const state = assembleState(db)
    const normalized = { ...state, savedAt: null }
    assembleHash = sha256(JSON.stringify(normalized))
  }
  return { ...base, tablesHash: sha256(tablesJson), assembleHash }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CLI
// ═══════════════════════════════════════════════════════════════════════════════
function arg(name, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const LANE_ARG = arg('lane')
const SCENARIO_ARG = arg('scenario')
const DB_ARG = arg('db')
const OUT_ARG = arg('out')
const DUMP_ASSEMBLE_ARG = arg('dump-assemble')

// ═══════════════════════════════════════════════════════════════════════════════
// 子进程：单车道 × 单场景（独立 DB 副本、独立模块状态）
// ═══════════════════════════════════════════════════════════════════════════════
async function childMain() {
  const lane = LANE_ARG
  const scenario = SCENARIO_ARG
  const dbPath = resolve(DB_ARG)
  if (!LANES.includes(lane)) throw new Error(`unknown lane: ${lane}`)
  if (!SCENARIOS.includes(scenario)) throw new Error(`unknown scenario: ${scenario}`)
  if (!existsSync(dbPath)) throw new Error(`copy db missing: ${dbPath}`)
  if (dbPath === MAIN_DB) throw new Error('refuse to run on main db')
  if (!dbPath.startsWith(resolve(tmpdir()))) throw new Error(`copy db must live under tmpdir: ${dbPath}`)

  process.env.BLUE_LINE_DB_FILE = dbPath
  process.env.ADMIN_TOKEN = TOKEN
  process.env.BLUE_LINE_V2_WRITE = '1' // v2 车道必须开着（能力位/端点都靠它）
  process.env.BLUE_LINE_PRODUCT_MODE = 'macro' // 与本地/生产一致；full 形态未覆盖（见头注释）
  process.env.BLUE_LINE_DEV_MODE = '0'
  process.env.BLUE_LINE_R04_PERSIST_GATE = '1'
  process.env.SERVER_CRON_ENABLED = '0'

  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: String(detail) })
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`)
  }

  const store = await import('../server/shared/state-store.mjs')
  const { storySignature } = await import('../src/modules/present/lib/storySignature.ts')
  check(`副本进程 DB_FILE 指向副本（${dbPath}）`, store.DB_FILE === dbPath, store.DB_FILE)
  check('测试库不是主库', resolve(store.DB_FILE) !== MAIN_DB)
  const db = store.nodeDb()

  // ── 0. canonicalize：一次空 payload 的旧 merge 写（= 旧路径不动点，见头注释）──
  store.writeStateFile(store.mergeStatePayload(store.readStateFile(), { stories: [], sources: [] }))

  // ── 1. 场景前置数据（仅 merge 场景需要合成 keep/drop 专题）──
  if (scenario === 'merge') setupMergeFixture(db)

  // ── 2. 构造「浏览器本地视图 + 本次变更」（两条车道完全同一份输入）──
  const ctx = await buildScenarioContext(store, scenario, { storySignature })
  const sourcesAfter = ctx.sources
  const newSourceId = ctx.newSource?.id ?? ''

  // ── 3. 应用第一遍 ──
  let v2Detail = null
  if (lane === 'legacy') {
    applyLegacyMerge(store, ctx)
  } else {
    v2Detail = await applyV2(ctx, { db })
    console.log(`    v2 flush #1：${JSON.stringify(v2Detail.outcome)}`)
    check('flushWriteFace 实际走 v2 端点（mode=ok，未静默回落旧路径）', v2Detail.outcome.mode === 'ok', JSON.stringify(v2Detail.outcome))
    check('v2 至少发了 1 个增量请求', (v2Detail.outcome.requests ?? 0) > 0, JSON.stringify(v2Detail.outcome))
  }
  const snap1 = await snapshot(db, { withAssemble: true })

  // ── 4. 幂等：同一输入再应用一遍，归一化终态必须不变 ──
  if (lane === 'legacy') applyLegacyMerge(store, ctx)
  else {
    const second = await applyV2(ctx, { db })
    console.log(`    v2 flush #2（幂等回放）：${JSON.stringify(second.outcome)}`)
  }
  const snap2 = await snapshot(db, { withAssemble: false })
  check('第二遍应用后归一化 DB 终态不变（幂等）', snap2.tablesHash === snap1.tablesHash,
    `${snap1.tablesHash.slice(0, 12)} → ${snap2.tablesHash.slice(0, 12)}`)

  // ── 5. v2 专有错误路径（409/422）：状态码/错误码 + DB 零变化 ──
  if (lane === 'v2') {
    const probeBefore = JSON.stringify(dumpTables(db))
    const probeStory = ctx.probeStoryId
    const probeEvent = ctx.probeEventId
    const probes = []
    probes.push(['W1 expectedUpdatedAt 不符 → 409 STALE_STORY', await v2Call('PATCH',
      `/api/v2/stories/${encodeURIComponent(probeStory)}`,
      { patch: { title: 'task39 stale probe' }, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }),
    (r) => r.status === 409 && r.body?.code === 'STALE_STORY'])
    probes.push(['W4 expectedUpdatedAt 不符 → 409 STALE_EVENT', await v2Call('PATCH',
      `/api/v2/stories/${encodeURIComponent(probeStory)}/events/${encodeURIComponent(probeEvent)}`,
      { patch: { summary: 'stale probe' }, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }),
    (r) => r.status === 409 && r.body?.code === 'STALE_EVENT'])
    probes.push(['W3 macro 红线 → 422 MACRO_GATE_REJECTED', await v2Call('POST',
      `/api/v2/stories/${encodeURIComponent(probeStory)}/events`,
      { events: [{ id: `${MARKER}redline-${scenario}`, date: NEW_EVENT_DATE, title: 'task39 测试：涨停板资金净流入 3.2 亿元' }] }),
    (r) => r.status === 422 && r.body?.code === 'MACRO_GATE_REJECTED'])
    probes.push(['W1 未知专题 → 404 STORY_NOT_FOUND', await v2Call('PATCH',
      `/api/v2/stories/${MARKER}missing-${scenario}`, { patch: { title: 'x' } }),
    (r) => r.status === 404 && r.body?.code === 'STORY_NOT_FOUND'])
    for (const [name, res, pred] of probes) {
      check(name, pred(res), `status=${res.status} code=${res.body?.code ?? ''}`)
    }
    check('409/422/404 错误路径后 DB 零变化', JSON.stringify(dumpTables(db)) === probeBefore)
    if (newSourceId) {
      const exists = db.prepare('SELECT 1 AS x FROM sources WHERE id=?').get(newSourceId) != null
      check('W7 新信源已入库（只增）', exists, newSourceId)
    }

    // ── 6. 默认部署（writeFace.enabled=false）行为锚点：适配层必须直接返回 legacy 且零 v2 写 ──
    const beforeOff = JSON.stringify(dumpTables(db))
    const writesBefore = _v2Calls.writes
    const wf = await writeFaceModule()
    process.env.BLUE_LINE_V2_WRITE = '0'
    wf.resetWriteFaceCapabilityCache()
    const offOutcome = await wf.flushWriteFace({
      changed: [], removeStoryIds: [], removeEventIds: {},
      sendSources: false, sources: [], prevSourcesSig: '', merges: [],
    })
    check('能力位关闭 → 适配层返回 legacy（默认部署原样走旧 POST，零行为变化）',
      offOutcome.mode === 'legacy' && offOutcome.reason === 'capability-off', JSON.stringify(offOutcome))
    check('能力位关闭时零 v2 写请求（不读 body/不落库）', _v2Calls.writes === writesBefore, `${writesBefore}→${_v2Calls.writes}`)
    check('能力位关闭探针 DB 零变化', JSON.stringify(dumpTables(db)) === beforeOff)
    process.env.BLUE_LINE_V2_WRITE = '1'
    wf.resetWriteFaceCapabilityCache()
  }

  if (DUMP_ASSEMBLE_ARG) {
    const { assembleState } = await import('../server/shared/db/access.mjs')
    writeFileSync(DUMP_ASSEMBLE_ARG, JSON.stringify({ ...assembleState(db), savedAt: null }, null, 1))
  }
  writeFileSync(OUT_ARG, JSON.stringify({
    lane,
    scenario,
    checks,
    snapshot: snap1,
    idempotent: snap2.tablesHash === snap1.tablesHash,
    v2: v2Detail ? { outcome: v2Detail.outcome, requestLabels: v2Detail.requestLabels } : null,
    v2Calls: lane === 'v2' ? { ..._v2Calls } : null,
  }))
  const failed = checks.filter((c) => !c.ok).length
  process.exitCode = failed ? 1 : 0
}

// ── 场景前置：合成 keep/drop 专题 + 各自一条事件（直接写 /tmp 副本；两侧同字节）──
function setupMergeFixture(db) {
  const base = db.prepare('SELECT COALESCE(MAX(position), -1) m FROM stories').get().m
  const insertStory = db.prepare(`INSERT INTO stories
    (id, kind, title, dek, status, urgency, position, pinned, tags, tickers, last_refreshed_ms, next_refresh_in, created_at, updated_at)
    VALUES (?, 'topic', ?, ?, 'active', 3, ?, 0, ?, '[]', 0, 0, ?, ?)`)
  const insertEvent = db.prepare(`INSERT INTO events (id, date, title, summary, major, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?)`)
  const insertLink = db.prepare(`INSERT INTO story_events (story_id, event_id, is_primary, added_by, added_at)
    VALUES (?, ?, 1, 'llm', ?)`)
  const keepId = `${MARKER}merge-keep`
  const dropId = `${MARKER}merge-drop`
  insertStory.run(keepId, 'task39 合并保留专题：区域合作会议通报', '合并保留方', base + 1, '["markets"]', FIXED_TS, FIXED_TS)
  insertStory.run(dropId, 'task39 合并并入专题：基础设施项目启动', '合并被并入方', base + 2, '["markets"]', FIXED_TS, FIXED_TS)
  insertEvent.run(`${MARKER}merge-ev-keep`, '2026-11-20', '联合声明发布：多方就区域框架达成一致', '保留方事件', FIXED_TS, FIXED_TS)
  insertEvent.run(`${MARKER}merge-ev-drop`, '2026-11-21', '年度磋商机制建立：工作组正式启动', '被并入方事件', FIXED_TS, FIXED_TS)
  insertLink.run(keepId, `${MARKER}merge-ev-keep`, FIXED_TS)
  insertLink.run(dropId, `${MARKER}merge-ev-drop`, FIXED_TS)
}

// ── 构造浏览器本地视图与本次变更（与 newsStore.persistNow/mergeDuplicateStories 同形）──
async function buildScenarioContext(store, scenario, { storySignature }) {
  const state = store.readStateFile()
  const localStories = state.stories ?? []
  const sources = state.sources ?? []
  const pickStory = (pred) => {
    const hit = localStories.find((s) => s.kind === 'topic' && (s.events?.length ?? 0) > 0 && pred(s))
    if (!hit) throw new Error('scenario fixture: no matching topic story')
    return hit
  }
  const baseSigs = new Map(localStories.map((s) => [s.id, storySignature(s)]))
  let nextStories = localStories
  let removeStoryIds = []
  let removeEventIds = {}
  let merges = []
  let sourcesAfter = sources
  let newSource = null
  let probeStoryId = ''
  let probeEventId = ''

  if (scenario === 'storyPatch') {
    const target = pickStory((s) => (s.tags?.length ?? 0) > 0)
    const next = {
      ...target,
      title: `${target.title}〔task39 改〕`,
      dek: `${target.dek}（task39 编辑说明）`,
      urgency: target.urgency === 5 ? 4 : target.urgency + 1,
      tags: [...new Set([...(target.tags ?? []), 'markets'])],
      lastRefreshed: FIXED_LAST_REFRESHED,
      updatedByAgent: 'task39 管理员编辑',
    }
    nextStories = localStories.map((s) => (s.id === target.id ? next : s))
    probeStoryId = target.id
    probeEventId = target.events[0]?.id ?? ''
  } else if (scenario === 'eventsAdd') {
    const target = pickStory(() => true)
    const liveSource = sources.find((s) => s.id.startsWith('live:'))
    const mkEvent = (id, title, date, extra = {}) => ({
      id, date, title, summary: `${title}（摘要）`, major: false,
      sourceIds: liveSource ? [liveSource.id] : [], tags: ['markets'],
      ...extra,
    })
    const newEvents = [
      mkEvent(`${MARKER}new-ev-1`, 'task39 新增事件一：区域合作会议通报', NEW_EVENT_DATE,
        { major: true, imageUrl: 'https://example.com/task39-parity.jpg', location: { lat: 35.68, lon: 139.69, place: '东京' }, keywords: { countries: ['JP'] } }),
      mkEvent(`${MARKER}new-ev-2`, 'task39 新增事件二：基础设施项目启动', NEW_EVENT_DATE),
    ]
    const events = [...(target.events ?? []), ...newEvents].sort((a, b) => +new Date(a.date) - +new Date(b.date))
    const next = { ...target, events, lastRefreshed: FIXED_LAST_REFRESHED }
    nextStories = localStories.map((s) => (s.id === target.id ? next : s))
    // 覆盖：本地新增一条 live 信源（浏览器 registerSources 同形），签名变化 ⇒ 整包发送
    newSource = { id: `live:${MARKER}parity-source`, name: 'task39 parity source', tier: 'mainstream', score: 50, url: 'https://example.com/task39-source' }
    sourcesAfter = [...sources, newSource]
    probeStoryId = target.id
    probeEventId = newEvents[1].id
  } else if (scenario === 'merge') {
    const keep = localStories.find((s) => s.id === `${MARKER}merge-keep`)
    const drop = localStories.find((s) => s.id === `${MARKER}merge-drop`)
    if (!keep || !drop) throw new Error('merge fixture stories missing')
    const byId = new Map([...(keep.events ?? []), ...(drop.events ?? [])].map((e) => [e.id, e]))
    const events = [...byId.values()].sort((a, b) => +new Date(a.date) - +new Date(b.date))
    const nextKeep = {
      ...keep,
      title: `${keep.title}（并后）`,
      tags: [...new Set([...(keep.tags ?? []), ...(drop.tags ?? [])])],
      tickers: [...new Set([...(keep.tickers ?? []), ...(drop.tickers ?? [])])],
      urgency: Math.max(keep.urgency ?? 3, drop.urgency ?? 3),
      startedAt: [keep.startedAt, drop.startedAt].filter(Boolean).sort()[0] ?? keep.startedAt,
      events,
    }
    nextStories = localStories.filter((s) => s.id !== drop.id).map((s) => (s.id === keep.id ? nextKeep : s))
    removeStoryIds = [drop.id]
    merges = [{ keepId: keep.id, dropStoryIds: [drop.id] }]
    probeStoryId = keep.id
    probeEventId = events[0]?.id ?? ''
  } else {
    throw new Error(`unknown scenario: ${scenario}`)
  }

  // 与 persistNow 同判据：逐 story 比「上次已持久化签名」
  const changedInfo = []
  for (const s of nextStories) {
    const prevSig = baseSigs.get(s.id) ?? null
    if (prevSig !== storySignature(s)) changedInfo.push({ story: s, prevSig })
  }
  const prevSourcesSig = sources.map((s) => s.id).join(',')
  const sourcesSig = sourcesAfter.map((s) => s.id).join(',')
  return {
    localStories,
    sources: sourcesAfter,
    newSource,
    nextStories,
    changedInfo,
    removeStoryIds,
    removeEventIds,
    merges,
    sendSources: sourcesSig !== prevSourcesSig,
    prevSourcesSig,
    probeStoryId,
    probeEventId,
  }
}

// ── legacy 车道：复刻 server/index.mjs 的 POST /api/state merge 分支（DB 效果逐条同源）──
function applyLegacyMerge(store, ctx) {
  const { findDupIn } = utilCache()
  const payload = {
    stories: ctx.changedInfo.map((c) => c.story),
    ...(ctx.sendSources ? { sources: ctx.sources } : {}),
    mode: 'merge',
    ...(ctx.removeStoryIds.length ? { removeStoryIds: ctx.removeStoryIds } : {}),
    ...(Object.keys(ctx.removeEventIds).length ? { removeEventIds: ctx.removeEventIds } : {}),
  }
  const state = store.readStateFile()
  // 与 index.mjs:2470-2506 等价的入站事件标题去重（只跳过「新 id 且与库内事件标题相似」的副本）
  for (const inc of payload.stories) {
    if (!inc?.id || !Array.isArray(inc.events) || !inc.events.length) continue
    const cur = (state.stories ?? []).find((s) => s?.id === inc.id)
    if (!cur?.events?.length) continue
    const prior = cur.events.filter((e) => e?.title && e?.date)
    const kept = []
    for (const e of inc.events) {
      if (!e?.title || !e?.date) { kept.push(e); continue }
      if (findDupIn(e, prior.filter((p) => p.id !== e.id))) continue
      kept.push(e)
    }
    if (kept.length !== inc.events.length) {
      console.log(`    [state-merge] ${inc.id}: 入站事件 ${inc.events.length} → ${kept.length}（标题与库内重复，跳过）`)
      inc.events = kept
    }
  }
  const merged = store.mergeStatePayload(state, payload)
  store.writeStateFile(merged) // = persistState；HTTP 层的 SSE 广播/回填排队 macro 下无 DB 效果
}

let _util = null
function utilCache() {
  if (!_util) throw new Error('utilCache() must be primed before use')
  return _util
}

// ── v2 车道：真实前端适配层 + 真实 handleV2（fetch shim，零端口）──
let _writeFace = null
async function writeFaceModule() {
  if (!_writeFace) _writeFace = await import('../src/modules/present/lib/writeFace.ts')
  return _writeFace
}
async function applyV2(ctx, { db }) {
  const v2 = await import('../server/modules/present/v2-api.mjs')
  const { flushWriteFace } = await writeFaceModule()
  installFetchShim(v2.handleV2)
  const requestLabels = []
  const outcome = await flushWriteFace({
    changed: ctx.changedInfo,
    removeStoryIds: ctx.removeStoryIds,
    removeEventIds: ctx.removeEventIds,
    sendSources: ctx.sendSources,
    sources: ctx.sources,
    prevSourcesSig: ctx.prevSourcesSig,
    merges: ctx.merges,
  })
  requestLabels.push(outcome.mode)
  return { outcome, requestLabels }
}

function makeMockReq(method, path, body) {
  const headers = {}
  const chunks = []
  if (body !== undefined) {
    const raw = JSON.stringify(body)
    chunks.push(Buffer.from(raw))
    headers['content-length'] = String(Buffer.byteLength(raw))
  }
  headers['x-admin-token'] = TOKEN
  return {
    method,
    url: path,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
    },
  }
}
function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    payload: undefined,
    writableEnded: false,
    writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers },
    write() {},
    end(chunk) {
      if (chunk !== undefined) this.payload = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      this.writableEnded = true
    },
    on() {},
    once() {},
  }
}
function sendMock(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(obj))
}
/*** 调用真实 handleV2（不监听端口）；返回 {status,body}。 */
let _handleV2 = null
const _v2Calls = { reads: 0, writes: 0 }
async function v2Call(method, path, body) {
  if (!_handleV2) throw new Error('v2Call before shim install')
  if (String(method).toUpperCase() === 'GET') _v2Calls.reads += 1
  else _v2Calls.writes += 1
  const res = makeMockRes()
  const req = makeMockReq(method, path, body)
  const handled = await _handleV2(req, res, new URL(`http://127.0.0.1${path}`), { send: sendMock })
  const status = res.statusCode || (handled ? 200 : 404)
  let parsed = null
  if (res.payload != null) {
    try { parsed = JSON.parse(res.payload) } catch { parsed = res.payload }
  }
  return { handled, status, body: parsed }
}
function installFetchShim(handleV2) {
  _handleV2 = handleV2
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (!url.startsWith('/api/v2/')) throw new Error(`unexpected fetch in parity harness: ${url}`)
    const method = String(init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const out = await v2Call(method, url, body)
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      json: async () => out.body,
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 父进程：主库只读快照 → base 副本 → 双车道 × 三场景 → 比较 → 主库后校验
// ═══════════════════════════════════════════════════════════════════════════════
function mainSnapshot() {
  const st = statSync(MAIN_DB)
  const db = new DatabaseSync(MAIN_DB, { readOnly: true })
  const counts = {}
  for (const [name, sql] of Object.entries(COUNT_SQLS)) counts[name] = db.prepare(sql).get().c
  counts.marker_stories = db.prepare(`SELECT COUNT(*) c FROM stories WHERE id LIKE '${MARKER}%'`).get().c
  counts.marker_events = db.prepare(`SELECT COUNT(*) c FROM events WHERE id LIKE '${MARKER}%'`).get().c
  counts.marker_sources = db.prepare(`SELECT COUNT(*) c FROM sources WHERE id LIKE 'live:${MARKER}%'`).get().c
  const quick = db.prepare('PRAGMA quick_check').get()?.quick_check
  const fkRows = db.prepare('PRAGMA foreign_key_check').all().length
  db.close()
  return { size: st.size, mtimeMs: st.mtimeMs, counts, quick, fkRows }
}

function compareSnapshots(scenario, legacySnap, v2Snap) {
  const diffs = []
  for (const table of Object.keys(legacySnap.tables)) {
    const a = legacySnap.tables[table]
    const b = v2Snap.tables[table]
    if (JSON.stringify(a) === JSON.stringify(b)) continue
    const first = (() => {
      const n = Math.max(a.length, b.length)
      for (let i = 0; i < n; i++) {
        if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
          return { index: i, legacy: a[i] ?? null, v2: b[i] ?? null }
        }
      }
      return null
    })()
    diffs.push({ table, legacyRows: a.length, v2Rows: b.length, first })
  }
  const countsEqual = JSON.stringify(legacySnap.counts) === JSON.stringify(v2Snap.counts)
  const assembleEqual = legacySnap.assembleHash === v2Snap.assembleHash
  return { scenario, diffs, countsEqual, assembleEqual, ok: !diffs.length && countsEqual && assembleEqual }
}

function printCompareResult(result) {
  const tag = result.ok ? 'ok  ' : 'FAIL'
  console.log(`  ${tag} ${result.scenario}: 归一化 DB 终态${result.ok ? '逐表一致' : '不一致'}（counts ${result.countsEqual ? '一致' : '不一致'}，assembleState sha256 ${result.assembleEqual ? '一致' : '不一致'}）`)
  for (const d of result.diffs) {
    console.log(`        table=${d.table} legacyRows=${d.legacyRows} v2Rows=${d.v2Rows}`)
    if (d.first) {
      console.log(`        first diff @${d.first.index}:`)
      console.log(`          legacy=${JSON.stringify(d.first.legacy)?.slice(0, 400)}`)
      console.log(`          v2    =${JSON.stringify(d.first.v2)?.slice(0, 400)}`)
    }
  }
}

function copyDb(fromPath, toPath) {
  const src = new DatabaseSync(fromPath, { readOnly: true })
  try {
    src.exec(`VACUUM INTO '${toPath.replace(/'/g, "''")}'`)
  } finally {
    src.close()
  }
}

async function parentMain() {
  if (!existsSync(MAIN_DB)) {
    console.error(`SKIP: 主库不存在（${MAIN_DB}）——本脚本按设计需要 server/blueline.sqlite 的副本；CI 不跑。`)
    process.exitCode = 2
    return
  }
  console.log('P4 写面切流 · 新旧等价回放（双车道 /tmp 副本 + 真实 handleV2 + 真实 writeFace.ts；零端口、零主库写）')
  console.log(`  主库：${MAIN_DB}`)

  const mainBefore = mainSnapshot()
  console.log(`  主库只读快照(before)：events=${mainBefore.counts.events} stories=${mainBefore.counts.stories} story_events=${mainBefore.counts.story_events} sources=${mainBefore.counts.sources} quick_check=${mainBefore.quick}`)

  const tmpRoot = mkdtempSync(join(tmpdir(), 'bl-writeface-parity-'))
  const baseDb = join(tmpRoot, 'base.sqlite')
  let failures = 0
  try {
    copyDb(MAIN_DB, baseDb)
    console.log(`  base 副本：${baseDb} (${(statSync(baseDb).size / 1048576).toFixed(1)} MiB)`)

    const results = []
    for (const scenario of SCENARIOS) {
      console.log(`\n── 场景 ${scenario} ${'─'.repeat(Math.max(3, 58 - scenario.length))}`)
      const snaps = {}
      for (const lane of LANES) {
        const laneDb = join(tmpRoot, `${scenario}-${lane}.sqlite`)
        const outPath = join(tmpRoot, `${scenario}-${lane}.json`)
        copyDb(baseDb, laneDb)
        console.log(`  → 车道 ${lane}（副本 ${laneDb}）`)
        const child = spawnSync(process.execPath, [HERE,
          `--lane=${lane}`, `--scenario=${scenario}`, `--db=${laneDb}`, `--out=${outPath}`,
        ], { stdio: ['ignore', 'inherit', 'inherit'], cwd: REPO, env: process.env })
        if (child.status !== 0) {
          failures += 1
          console.log(`  FAIL  ${scenario}/${lane} 子进程退出码 ${child.status}`)
          snaps[lane] = null
          continue
        }
        snaps[lane] = JSON.parse(readFileSync(outPath, 'utf8'))
        const failedChecks = snaps[lane].checks.filter((c) => !c.ok)
        if (failedChecks.length) failures += 1
        console.log(`  车道 ${lane} 自检：${snaps[lane].checks.length - failedChecks.length}/${snaps[lane].checks.length} ok`
          + (failedChecks.length ? `，FAIL: ${failedChecks.map((c) => c.name).join(' | ')}` : ''))
      }
      if (!snaps.legacy || !snaps.v2) continue
      const cmp = compareSnapshots(scenario, snaps.legacy.snapshot, snaps.v2.snapshot)
      results.push(cmp)
      printCompareResult(cmp)
      if (!cmp.ok) failures += 1
    }

    // ── 主库后校验（只读；运行中服务可能自然写入 ⇒ 计数差异 WARN 不 FAIL）──
    const mainAfter = mainSnapshot()
    console.log(`\n── 主库只读快照(after)：events=${mainAfter.counts.events} stories=${mainAfter.counts.stories} story_events=${mainAfter.counts.story_events} sources=${mainAfter.counts.sources} quick_check=${mainAfter.quick}`)
    const quickOk = mainBefore.quick === 'ok' && mainAfter.quick === 'ok'
    const fkOk = mainBefore.fkRows === 0 && mainAfter.fkRows === 0
    const markersZero = mainAfter.counts.marker_stories === 0 && mainAfter.counts.marker_events === 0 && mainAfter.counts.marker_sources === 0
    console.log(`  ${quickOk ? 'ok  ' : 'FAIL'} 主库 quick_check 前后均为 ok（${mainBefore.quick}/${mainAfter.quick}）`)
    if (!quickOk) failures += 1
    console.log(`  ${fkOk ? 'ok  ' : 'FAIL'} 主库 foreign_key_check 前后 0 行（${mainBefore.fkRows}/${mainAfter.fkRows}）`)
    if (!fkOk) failures += 1
    console.log(`  ${markersZero ? 'ok  ' : 'FAIL'} 主库无 ${MARKER}* 测试标记行（stories/events/sources）`)
    if (!markersZero) failures += 1
    const countKeys = Object.keys(mainBefore.counts).filter((k) => !k.startsWith('marker_'))
    const changed = countKeys.filter((k) => mainBefore.counts[k] !== mainAfter.counts[k])
    if (changed.length) {
      console.warn(`  WARN  主库计数在测试窗口内变化（可能来自运行中的本地 web/cron/worker，不是本测试——本测试仅 readOnly 打开主库）：${changed.map((k) => `${k} ${mainBefore.counts[k]}→${mainAfter.counts[k]}`).join(', ')}`)
    } else {
      console.log('  ok   主库 7 张表计数测试前后一致（本测试对主库零写入）')
    }

    // ── 汇总 ──
    console.log(`\n结果：${results.filter((r) => r.ok).length}/${results.length} 场景新旧终态一致`
      + `，子进程自检失败 ${failures} 项${failures ? '（见上）' : '（全绿）'}`)
    process.exitCode = failures || results.length !== SCENARIOS.length ? 1 : 0
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
    console.log(`  测试副本已清理：${tmpRoot}`)
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
if (LANE_ARG) {
  const util = await import('../server/modules/process/util.mjs')
  _util = util
  await childMain()
} else {
  await parentMain()
}
