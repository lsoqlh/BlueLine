#!/usr/bin/env node
// ci-exempt: 需 DB——从 server/blueline.sqlite 做 /tmp 只读副本（VACUUM INTO）后跑；CI 无主库 ⇒ 按设计 exit 2，不假绿。
//
// `/api/v2/*` 写端点的脚本式回归。
// 端点契约直接复用 server 导出的 buildWriteStmts/writeEventRow 等实现
// 测试使用 /tmp 只读副本，主库零写。
//
// 覆盖（每组一行 OK/FAIL）：
//   1 能力位 / 鉴权 / 路由：默认关闭 503、meta.writeFace、未授权 401（且不读 body）、405、GET 不被写面截获；
// 2 POST /sources：只增不删、已存在不覆盖、非法 id、超量、413、幂等
// 3 PATCH /stories/:id：白名单/落库/position 不动/幂等 unchanged/409 STALE_STORY/404/400
// 4 POST /stories/:id/events：加性 upsert+挂链/幂等 no-op/非法 skip/macro 红线 422/413
// 5 PATCH .../events/:eventId：合并写/不重键/幂等 unchanged/409 STALE_EVENT/404/400
// 6 DELETE .../events/:eventId：只解链（**events 行必须保留**）/幂等/stock 视图分支
// 7 POST /stories/:id/merge：单事务 keep 写+事件移动+drop 删除+权威 events detach/幂等/负控
// 8 DELETE /stories/:id：仅删 stories 行（事件保留）/幂等/stock tracked=0
//   9 回退开关（运行期关回 503）+ 静态机检（写面不调用 assembleState）+ **零主库写入校验**。
//
// 红线（本脚本逐条对应打印）：
//   · 测试库 = /tmp `VACUUM INTO` 副本（主库只读打开两次：一次做副本、一次前后快照）；
//   · **绝不监听端口**（直接调用 `handleV2` handler，不用 http.createServer）⇒ 不占 8787；
//   · 主库前后 counts/quick_check 对比 + `task38-*` 标记行必须为 0（若运行中的本地服务并发写入，
//     计数差异只 WARN 并点名来源，不把外部写入算成本测试的写入）。
//
// 用法：node scripts/test-v2-write-endpoints.mjs
//       BLUE_LINE_DB=/path/to/other.sqlite node scripts/test-v2-write-endpoints.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const MAIN_DB = process.env.BLUE_LINE_DB ?? join(REPO, 'server/blueline.sqlite')
const RUN = Date.now().toString(36)
const MAIN_MARKER_PREFIX = 'task38-'
const MAIN_TOKEN = 'task38-test-admin-token'

let checks = 0
let failures = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  ok    ${name}`)
  else { failures++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
function section(title) {
  console.log(`\n── ${title} ${'─'.repeat(Math.max(3, 62 - title.length))}`)
}

/** 主库只读快照（counts + quick_check + task38 标记行）。 */
function mainSnapshot() {
  const st = statSync(MAIN_DB)
  const db = new DatabaseSync(MAIN_DB, { readOnly: true })
  const count = (sql, ...args) => db.prepare(sql).get(...args).c
  const counts = {
    events: count('SELECT COUNT(*) c FROM events'),
    stories: count('SELECT COUNT(*) c FROM stories'),
    story_events: count('SELECT COUNT(*) c FROM story_events'),
    sources: count('SELECT COUNT(*) c FROM sources'),
    event_entities: count('SELECT COUNT(*) c FROM event_entities'),
    task38_rows: count(`SELECT COUNT(*) c FROM stories WHERE id LIKE '${MAIN_MARKER_PREFIX}%'`)
      + count(`SELECT COUNT(*) c FROM events WHERE id LIKE '${MAIN_MARKER_PREFIX}%'`)
      + count(`SELECT COUNT(*) c FROM sources WHERE id LIKE 'live:${MAIN_MARKER_PREFIX}%'`),
  }
  const quick = db.prepare('PRAGMA quick_check').get()?.quick_check
  db.close()
  return { size: st.size, mtimeMs: st.mtimeMs, counts, quickCheck: quick }
}

// ── 主库存在性 ────────────────────────────────────────────────────────────────
if (!existsSync(MAIN_DB)) {
  console.error(`SKIP: 主库不存在（${MAIN_DB}）——本脚本按设计需要 server/blueline.sqlite 的副本；CI 不跑。`)
  process.exit(2)
}
console.log('/api/v2/* 写端点 W1–W7 回归（/tmp 副本 + handler 直接调用，零端口、零主库写）')
console.log(`  主库：${MAIN_DB}`)

// ── 0. 副本（主库只读 VACUUM INTO）────────────────────────────────────────────
section('0 副本准备')
const mainBefore = mainSnapshot()
console.log(`  主库只读快照(before)：events=${mainBefore.counts.events} stories=${mainBefore.counts.stories} story_events=${mainBefore.counts.story_events} sources=${mainBefore.counts.sources} quick_check=${mainBefore.quickCheck}`)
const TMP = mkdtempSync(join(tmpdir(), 'bl-v2-write-'))
const TMP_DB = join(TMP, 'copy.sqlite')
{
  const src = new DatabaseSync(MAIN_DB, { readOnly: true })
  src.exec(`VACUUM INTO '${TMP_DB.replace(/'/g, "''")}'`)
  src.close()
}
console.log(`  副本：${TMP_DB} (${(statSync(TMP_DB).size / 1048576).toFixed(1)} MiB)`)

// ── env 必须在 import server 模块之前固定 ─────────────────────────────────────
process.env.BLUE_LINE_DB_FILE = TMP_DB
process.env.ADMIN_TOKEN = MAIN_TOKEN
process.env.BLUE_LINE_V2_WRITE = '0' // 默认关闭（= 现状）
process.env.BLUE_LINE_PRODUCT_MODE = 'macro' // 与本地/生产一致；显式固定避免受 shell 影响
process.env.BLUE_LINE_DEV_MODE = '0'
process.env.BLUE_LINE_R04_PERSIST_GATE = '1'

const { handleV2 } = await import('../server/modules/present/v2-api.mjs')
const { nodeDb, DB_FILE } = await import('../server/shared/state-store.mjs')
const db = nodeDb()

// ── mock HTTP（handler 直接调用：不监听端口、不经过 index.mjs 路由）────────────
function makeReq(method, path, { body, raw, token, trapBody = false } = {}) {
  const headers = { 'content-type': 'application/json' }
  let chunks = []
  if (trapBody) {
    headers['content-length'] = '1048576'
  } else if (raw !== undefined) {
    chunks = [Buffer.from(raw)]
    headers['content-length'] = String(Buffer.byteLength(raw))
  } else if (body !== undefined) {
    const s = JSON.stringify(body)
    chunks = [Buffer.from(s)]
    headers['content-length'] = String(Buffer.byteLength(s))
  }
  if (token !== undefined) headers['x-admin-token'] = token
  return {
    method,
    url: path,
    headers,
    async *[Symbol.asyncIterator]() {
      if (trapBody) throw new Error('请求体不应被读取（能力位/鉴权必须先于 body）')
      for (const c of chunks) yield c
    },
  }
}
function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    payload: undefined,
    writableEnded: false,
    writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers },
    end(body) { if (body !== undefined) this.payload = body; this.writableEnded = true },
    write() {},
    on() {},
    once() {},
  }
}
/** 与 server/index.mjs 的 `send` 同签名（JSON + status）。 */
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(obj))
}
/** 调用 handleV2；`handled=false` 按 index.mjs 兜底记为 404。 */
async function call(method, path, opts = {}) {
  const res = makeRes()
  const url = new URL(`http://127.0.0.1${path}`)
  let handled = false
  let thrown = null
  try {
    handled = await handleV2(makeReq(method, path, opts), res, url, { send })
  } catch (err) {
    thrown = String(err?.message ?? err)
  }
  if (!handled && res.statusCode === 0) return { handled: false, status: 404, body: null, headers: {}, raw: '', thrown }
  let body = null
  if (res.payload != null) {
    try { body = JSON.parse(res.payload) } catch { body = res.payload }
  }
  return { handled, status: res.statusCode, body, headers: res.headers, raw: res.payload ?? '', thrown }
}
const TOKEN = MAIN_TOKEN
const sqlCount = (table) => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c
const storyRow = (id) => db.prepare('SELECT * FROM stories WHERE id=?').get(id)
const eventRow = (id) => db.prepare('SELECT * FROM events WHERE id=?').get(id)
const storyEventCount = (storyId) => db.prepare('SELECT COUNT(*) c FROM story_events WHERE story_id=?').get(storyId).c
const NOW_ISO = new Date().toISOString()
let positionSeq = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM stories').get().m + 1
/*** 合成专题行（只写 /tmp 副本）：覆盖 /// 所需的 stories 行。 */
function insertStory(id, { title = `task38 测试专题 ${id}` } = {}) {
  db.prepare(`INSERT INTO stories (id, kind, title, dek, status, urgency, position, pinned, tags, tickers,
      last_refreshed_ms, next_refresh_in, created_at, updated_at)
    VALUES (?, 'topic', ?, '', 'active', 3, ?, 0, '[]', '[]', 0, 0, ?, ?)`).run(id, title, positionSeq++, NOW_ISO, NOW_ISO)
  return storyRow(id)
}

// ── 1. 能力位 / 鉴权 / 路由 ───────────────────────────────────────────────────
section('1 能力位 / 鉴权 / 路由（默认关闭）')
let r = await call('GET', '/api/v2/meta')
check('meta 200 且 writeFace.enabled=false（默认关闭=现状）', r.status === 200 && r.body?.writeFace?.enabled === false, JSON.stringify(r.body?.writeFace))
check('meta.writeFace 含 version=1 / legacyMerge=true', r.body?.writeFace?.version === 1 && r.body?.writeFace?.legacyMerge === true, JSON.stringify(r.body?.writeFace))
r = await call('POST', '/api/v2/sources', { body: { sources: [] }, token: TOKEN })
check('关闭态写端点 → 503 WRITE_FACE_DISABLED', r.status === 503 && r.body?.code === 'WRITE_FACE_DISABLED', `${r.status} ${JSON.stringify(r.body)}`)
r = await call('POST', '/api/v2/sources', { token: TOKEN, trapBody: true })
check('关闭态不读请求体（503 先于 body）', r.status === 503)
process.env.BLUE_LINE_V2_WRITE = '1'
r = await call('GET', '/api/v2/meta')
check('开启后 meta.writeFace.enabled=true（运行期切换，无需重启）', r.body?.writeFace?.enabled === true, JSON.stringify(r.body?.writeFace))
r = await call('POST', '/api/v2/sources', { body: { sources: [] } })
check('未授权 → 401 ADMIN_REQUIRED', r.status === 401 && r.body?.code === 'ADMIN_REQUIRED', `${r.status}`)
r = await call('POST', '/api/v2/sources', { body: { sources: [] }, token: 'wrong-token' })
check('错误 token → 401', r.status === 401)
r = await call('POST', '/api/v2/sources', { trapBody: true })
check('未授权不读请求体（body trap 未被消费）', r.status === 401)
r = await call('PUT', '/api/v2/sources', { token: TOKEN })
check('动词错 → 405 METHOD_NOT_ALLOWED + Allow: POST', r.status === 405 && r.body?.code === 'METHOD_NOT_ALLOWED' && r.headers?.Allow === 'POST', `${r.status} ${JSON.stringify(r.headers)}`)
r = await call('GET', '/api/v2/sources')
check('GET 写面路径 → 仍按只读面兜底 404（不被写面截获）', r.status === 404)
r = await call('GET', '/api/v2/stories?limit=2')
check('只读面未受影响：GET /api/v2/stories 200 + items（写面为 additive）', r.status === 200 && Array.isArray(r.body?.items) && r.body.items.length > 0, `${r.status}`)

// ── 2. sources ─────────────────────────────────────────────────────────────
section('2 W7 POST /api/v2/sources（只增不删 / 已存在不覆盖 / 幂等 / 校验）')
const existingSource = db.prepare(`SELECT id, name, tier FROM sources WHERE id LIKE 'live:%' ORDER BY id LIMIT 1`).get()
check('前置：副本内有 live 信源可测「不覆盖」', Boolean(existingSource?.id), JSON.stringify(existingSource))
const sourcesBefore = sqlCount('sources')
const newSources = [
  { id: `live:task38-${RUN}`, name: 'Task38 测试源', tier: 'mainstream', url: 'https://example.com/task38', note: 'task38 回归' },
  { id: `live:task38-${RUN}-2`, name: 'Task38 测试源 2' },
]
r = await call('POST', '/api/v2/sources', { body: { sources: newSources }, token: TOKEN })
check('W7 新增 2 条 → added=2 / ignored=0', r.status === 200 && r.body?.added === 2 && r.body?.ignored === 0, JSON.stringify(r.body))
check('W7 响应体 ≤1KB（契约：响应尽量小）', String(r.raw).length <= 1024, `${String(r.raw).length}B`)
check('W7 落库 sources +2', sqlCount('sources') === sourcesBefore + 2, `${sqlCount('sources')}`)
r = await call('POST', '/api/v2/sources', { body: { sources: newSources }, token: TOKEN })
check('W7 重复提交 → added=0 / ignored=2 / unchanged（幂等）', r.status === 200 && r.body?.added === 0 && r.body?.ignored === 2 && r.body?.unchanged === true, JSON.stringify(r.body))
check('W7 重复提交不增行', sqlCount('sources') === sourcesBefore + 2)
r = await call('POST', '/api/v2/sources', { body: { sources: [{ id: existingSource.id, name: 'OVERWRITTEN-BY-CLIENT', tier: 'blog', score: 1 }] }, token: TOKEN })
const existingNameAfter = db.prepare('SELECT name FROM sources WHERE id=?').get(existingSource.id)?.name
check('W7 已存在不覆盖（保留服务端 name/tier）', r.status === 200 && r.body?.added === 0 && existingNameAfter === existingSource.name, `${existingNameAfter} vs ${existingSource.name}`)
const sourcesBeforeBad = sqlCount('sources')
r = await call('POST', '/api/v2/sources', { body: { sources: [{ id: 'not-a-live-id', name: 'x' }] }, token: TOKEN })
check('W7 非法 id → 400 BAD_PARAM 且零写入', r.status === 400 && r.body?.code === 'BAD_PARAM' && sqlCount('sources') === sourcesBeforeBad)
r = await call('POST', '/api/v2/sources', { body: { sources: Array.from({ length: 51 }, (_, i) => ({ id: `live:task38-${RUN}-x${i}`, name: `n${i}` })) }, token: TOKEN })
check('W7 >50 条 → 400', r.status === 400)
r = await call('POST', '/api/v2/sources', { raw: JSON.stringify({ sources: [{ id: `live:task38-${RUN}-big`, name: 'x'.repeat(70000) }] }), token: TOKEN })
check('W7 请求体 >64KB → 413 RESOURCE_BODY_TOO_LARGE', r.status === 413 && r.body?.code === 'RESOURCE_BODY_TOO_LARGE', `${r.status}`)

// ── 3. story patch ────────────────────────────────────────────────────────
section('3 W1 PATCH /api/v2/stories/:id（白名单 / 幂等 / 409 / 404）')
const storyA = `task38-${RUN}-story-a`
insertStory(storyA)
const rowA0 = storyRow(storyA)
const patchA = { title: 'task38 改标题', dek: '新 dek', tags: ['宏观', '测试'], urgency: 2 }
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { patch: patchA }, token: TOKEN })
const rowA1 = storyRow(storyA)
check('W1 200 + updatedAt', r.status === 200 && r.body?.ok === true && typeof r.body?.updatedAt === 'string', JSON.stringify(r.body))
check('W1 字段落库（title/dek/urgency/tags）', rowA1.title === 'task38 改标题' && rowA1.dek === '新 dek' && rowA1.urgency === 2 && JSON.parse(rowA1.tags)[0] === '宏观')
check('W1 primary_tag 随 tags[0] 同步', rowA1.primary_tag === '宏观', String(rowA1.primary_tag))
check('W1 position 未变（契约：position 不动）', rowA1.position === rowA0.position, `${rowA0.position} → ${rowA1.position}`)
check('W1 updated_at 变化', rowA1.updated_at !== rowA0.updated_at)
r = await call('GET', '/api/v2/meta')
check('W1 写后读缓存失效：meta.savedAt == 本次写 updatedAt', r.status === 200 && r.body?.savedAt === rowA1.updated_at, `${r.body?.savedAt} vs ${rowA1.updated_at}`)
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { patch: patchA }, token: TOKEN })
check('W1 重复写同内容 → unchanged:true 且不重写 updated_at', r.status === 200 && r.body?.unchanged === true && storyRow(storyA).updated_at === rowA1.updated_at, JSON.stringify(r.body))
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { expectedUpdatedAt: '2000-01-01T00:00:00.000Z', patch: { title: 'stale' } }, token: TOKEN })
check('W1 expectedUpdatedAt 不符 → 409 STALE_STORY + current', r.status === 409 && r.body?.code === 'STALE_STORY' && r.body?.current?.updatedAt === rowA1.updated_at, `${r.status} ${JSON.stringify(r.body)}`)
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { expectedUpdatedAt: rowA1.updated_at, patch: { title: 'task38 改标题 2' } }, token: TOKEN })
check('W1 expectedUpdatedAt 相符 → 200', r.status === 200, JSON.stringify(r.body))
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { patch: { position: 0 } }, token: TOKEN })
check('W1 非白名单字段 → 400（position 不可写）', r.status === 400 && r.body?.code === 'BAD_PARAM')
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { patch: {} }, token: TOKEN })
check('W1 空 patch → 400', r.status === 400)
r = await call('PATCH', `/api/v2/stories/task38-${RUN}-missing`, { body: { patch: { title: 'x' } }, token: TOKEN })
check('W1 不存在 → 404 STORY_NOT_FOUND', r.status === 404 && r.body?.code === 'STORY_NOT_FOUND')
r = await call('PATCH', '/api/v2/stories/stock-tst-ax', { body: { patch: { title: 'x' } }, token: TOKEN })
check('W1 stock-* → 400（个股视图不是 stories 行）', r.status === 400)
r = await call('PATCH', `/api/v2/stories/${storyA}`, { body: { patch: { title: 'x'.repeat(401) } }, token: TOKEN })
check('W1 超长 title → 400', r.status === 400)
check('W1 响应体 ≤1KB', String(r.raw).length <= 1024, `${String(r.raw).length}B`)

// ── 4. add events ────────────────────────────────────────────────────────
section('4 W3 POST /api/v2/stories/:id/events（加性 upsert / 挂链 / 幂等 / 红线）')
const eventsBefore = sqlCount('events')
const seBefore = storyEventCount(storyA)
const ev1 = `task38e-${RUN}-1`
const ev2 = `task38e-${RUN}-2`
const evPayload = [
  { id: ev1, date: '2026-12-07', title: `task38 事件一 ${RUN}`, summary: '摘要一', tags: ['宏观'] },
  { id: ev2, date: '2026-12-07', title: `task38 事件二 ${RUN}`, summary: '摘要二' },
]
r = await call('POST', `/api/v2/stories/${storyA}/events`, { body: { events: evPayload }, token: TOKEN })
check('W3 200 upserted=2 / linked=2', r.status === 200 && r.body?.upserted === 2 && r.body?.linked === 2, JSON.stringify(r.body))
check('W3 events 行 +2 / story_events +2', sqlCount('events') === eventsBefore + 2 && storyEventCount(storyA) === seBefore + 2, `events ${sqlCount('events')} se ${storyEventCount(storyA)}`)
r = await call('POST', `/api/v2/stories/${storyA}/events`, { body: { events: evPayload }, token: TOKEN })
check('W3 重复提交 → upserted=0 / unchanged=2 / linked=0（幂等 no-op）', r.status === 200 && r.body?.upserted === 0 && r.body?.unchanged === 2 && r.body?.linked === 0, JSON.stringify(r.body))
check('W3 重复提交不增行', sqlCount('events') === eventsBefore + 2)
r = await call('POST', `/api/v2/stories/${storyA}/events`, { body: { events: [...evPayload, { id: `task38e-${RUN}-bad`, date: '2026-12-07', summary: 'no title' }] }, token: TOKEN })
check('W3 单条非法 → 进 skipped 不整批失败', r.status === 200 && Array.isArray(r.body?.skipped) && r.body.skipped.length === 1 && r.body.skipped[0].reason === 'BAD_TITLE', JSON.stringify(r.body?.skipped))
r = await call('POST', `/api/v2/stories/${storyA}/events`, { body: { events: 'nope' }, token: TOKEN })
check('W3 events 非数组 → 400', r.status === 400)
r = await call('POST', `/api/v2/stories/task38-${RUN}-missing/events`, { body: { events: evPayload }, token: TOKEN })
check('W3 专题不存在 → 404', r.status === 404)
const redId = `task38e-${RUN}-red`
r = await call('POST', `/api/v2/stories/${storyA}/events`, { body: { events: [{ id: redId, date: '2026-12-07', title: `task38 红线测试 涨停 ${RUN}` }] }, token: TOKEN })
check('W3 macro 红线 → 422 MACRO_GATE_REJECTED 且零写入', r.status === 422 && r.body?.code === 'MACRO_GATE_REJECTED' && eventRow(redId) == null, `${r.status}`)
r = await call('POST', `/api/v2/stories/${storyA}/events`, { raw: JSON.stringify({ events: [{ id: `task38e-${RUN}-big`, date: '2026-12-07', title: `task38 大包 ${RUN}`, summary: 'y'.repeat(600000) }] }), token: TOKEN })
check('W3 请求体 >512KB → 413', r.status === 413, `${r.status}`)

// ── 5. patch event ───────────────────────────────────────────────────────
section('5 W4 PATCH /api/v2/stories/:id/events/:eventId')
const evPath = `/api/v2/stories/${storyA}/events/${ev1}`
const rowEv1a = eventRow(ev1)
const patchEv = { summary: '摘要一（已编辑）', major: true, tags: ['宏观', '测试'] }
r = await call('PATCH', evPath, { body: { patch: patchEv }, token: TOKEN })
const rowEv1b = eventRow(ev1)
check('W4 200 + 字段落库', r.status === 200 && rowEv1b.summary === '摘要一（已编辑）' && rowEv1b.major === 1, JSON.stringify(r.body))
check('W4 事件行保留原 id/标题（不重键）', rowEv1b.id === ev1 && rowEv1b.title === rowEv1a.title)
check('W4 标签链接并集写入（+测试）', db.prepare('SELECT COUNT(*) c FROM event_subject_tags WHERE event_id=?').get(ev1).c >= 2)
check('W4 保持 story 链接', storyEventCount(storyA) >= seBefore + 2)
r = await call('PATCH', evPath, { body: { patch: patchEv }, token: TOKEN })
check('W4 重复写同内容 → unchanged:true', r.status === 200 && r.body?.unchanged === true, JSON.stringify(r.body))
r = await call('PATCH', evPath, { body: { expectedUpdatedAt: '2000-01-01T00:00:00.000Z', patch: { summary: 'x' } }, token: TOKEN })
check('W4 stale → 409 STALE_EVENT', r.status === 409 && r.body?.code === 'STALE_EVENT', JSON.stringify(r.body))
r = await call('PATCH', `/api/v2/stories/${storyA}/events/task38-${RUN}-noev`, { body: { patch: { summary: 'x' } }, token: TOKEN })
check('W4 事件不存在 → 404 EVENT_NOT_FOUND', r.status === 404 && r.body?.code === 'EVENT_NOT_FOUND')
r = await call('PATCH', evPath, { body: { patch: { position: 1 } }, token: TOKEN })
check('W4 非白名单字段 → 400', r.status === 400)
check('W4 响应体 ≤1KB', String(r.raw).length <= 1024, `${String(r.raw).length}B`)

// ── 6. detach event link ─────────────────────────────────────────────────
section('6 W5 DELETE /api/v2/stories/:id/events/:eventId（只解链，绝不删 events 行）')
const eventsRowBeforeDetach = sqlCount('events')
r = await call('DELETE', evPath, { token: TOKEN })
check('W5 解链 detached=1', r.status === 200 && r.body?.detached === 1, JSON.stringify(r.body))
check('W5 events 行保留（红线：不 DELETE events）', eventRow(ev1) != null && sqlCount('events') === eventsRowBeforeDetach)
check('W5 story_events 链接解除', db.prepare('SELECT COUNT(*) c FROM story_events WHERE story_id=? AND event_id=?').get(storyA, ev1).c === 0)
r = await call('DELETE', evPath, { token: TOKEN })
check('W5 幂等：无链接 → detached=0', r.status === 200 && r.body?.detached === 0)
check('W5 事件仍保留', eventRow(ev1) != null)
// stock 视图分支（合成实体 + event_entities 链接）
const stockRef = 'TST.AX'
db.prepare(`INSERT INTO entities (ref, type, name, ticker, featured, tracked, last_refreshed_ms, next_refresh_in, updated_at)
  VALUES (?, 'company', 'Task38 Test Co', ?, 0, 1, 0, 0, ?) ON CONFLICT(ref) DO NOTHING`).run(stockRef, stockRef, NOW_ISO)
db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 1, 'stock-sweep')`).run(ev2, stockRef)
check('前置：stock 实体 + event_entities 链接就绪', db.prepare('SELECT 1 AS x FROM event_entities WHERE entity_ref=? AND event_id=?').get(stockRef, ev2) != null)
r = await call('DELETE', `/api/v2/stories/stock-tst-ax/events/${ev2}`, { token: TOKEN })
check('W5 stock 视图解链 detached=1 且事件保留', r.status === 200 && r.body?.detached === 1 && eventRow(ev2) != null, JSON.stringify(r.body))
r = await call('DELETE', `/api/v2/stories/stock-tst-none/events/${ev2}`, { token: TOKEN })
check('W5 未知 stock story → 404', r.status === 404)

// ── 7. merge ────────────────────────────────────────────────────────────
section('7 W6 POST /api/v2/stories/:id/merge（单事务 / 权威 events / 幂等）')
const keepId = `task38-${RUN}-merge-keep`
const dropId = `task38-${RUN}-merge-drop`
insertStory(keepId, { title: 'task38 merge keep' })
insertStory(dropId, { title: 'task38 merge drop' })
const evKeep = `task38e-${RUN}-keep`
const evDrop = `task38e-${RUN}-drop`
await call('POST', `/api/v2/stories/${keepId}/events`, { body: { events: [{ id: evKeep, date: '2026-12-07', title: `task38 keep 事件 ${RUN}`, summary: 'k' }] }, token: TOKEN })
await call('POST', `/api/v2/stories/${dropId}/events`, { body: { events: [{ id: evDrop, date: '2026-12-07', title: `task38 drop 事件 ${RUN}`, summary: 'd' }] }, token: TOKEN })
const keepPosBefore = storyRow(keepId).position
const keepEvents = [
  { id: evKeep, date: '2026-12-07', title: `task38 keep 事件 ${RUN}`, summary: 'k' },
  { id: evDrop, date: '2026-12-07', title: `task38 drop 事件 ${RUN}`, summary: 'd' },
]
const mergeBody = {
  story: { id: keepId, title: 'task38 merge keep（已合并）', dek: '合并后', status: 'active', urgency: 2, tags: ['宏观'], tickers: [], events: keepEvents },
  dropStoryIds: [dropId],
}
r = await call('POST', `/api/v2/stories/${keepId}/merge`, { body: mergeBody, token: TOKEN })
check('W6 200 removed=1 / keptEvents=2 / linked=1', r.status === 200 && r.body?.removed === 1 && r.body?.keptEvents === 2 && r.body?.linked === 1, JSON.stringify(r.body))
check('W6 drop 专题行已删、keep 行保留', storyRow(dropId) == null && storyRow(keepId) != null)
check('W6 移动的事件挂到 keep（story_events 2 条）', storyEventCount(keepId) === 2, `${storyEventCount(keepId)}`)
check('W6 事件行不删（keep+drop 事件均保留）', eventRow(evKeep) != null && eventRow(evDrop) != null)
check('W6 keep position 不变（保序）', storyRow(keepId).position === keepPosBefore, `${keepPosBefore} → ${storyRow(keepId).position}`)
check('W6 keep 字段落库', storyRow(keepId).title === 'task38 merge keep（已合并）' && JSON.parse(storyRow(keepId).tags)[0] === '宏观')
r = await call('POST', `/api/v2/stories/${keepId}/merge`, { body: mergeBody, token: TOKEN })
check('W6 重复调用幂等（removed=0 / linked=0）', r.status === 200 && r.body?.removed === 0 && r.body?.linked === 0, JSON.stringify(r.body))
const evExtra = `task38e-${RUN}-extra`
db.prepare(`INSERT INTO events (id, date, title, summary, major, created_at, updated_at) VALUES (?, '2026-12-07', ?, '', 0, ?, ?)`).run(evExtra, `task38 extra ${RUN}`, NOW_ISO, NOW_ISO)
db.prepare(`INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at) VALUES (?, ?, 1, 'llm', ?)`).run(keepId, evExtra, NOW_ISO)
check('前置：额外事件已挂 keep（3 条链接）', storyEventCount(keepId) === 3)
r = await call('POST', `/api/v2/stories/${keepId}/merge`, { body: { story: { ...mergeBody.story, events: keepEvents }, dropStoryIds: [] }, token: TOKEN })
check('W6 权威 events 缺项 → detach=1 且事件行保留', r.status === 200 && r.body?.detached === 1 && eventRow(evExtra) != null, JSON.stringify(r.body))
r = await call('POST', `/api/v2/stories/${keepId}/merge`, { body: { story: { ...mergeBody.story, id: 'other-story' }, dropStoryIds: [] }, token: TOKEN })
check('W6 story.id 与路径不符 → 400', r.status === 400)
r = await call('POST', `/api/v2/stories/${keepId}/merge`, { body: { story: { id: keepId }, dropStoryIds: [] }, token: TOKEN })
check('W6 缺权威 events 数组 → 400', r.status === 400)
r = await call('POST', `/api/v2/stories/${keepId}/merge`, { body: { story: mergeBody.story, dropStoryIds: ['stock-tst-ax'] }, token: TOKEN })
check('W6 drop stock-* → 400', r.status === 400)
const missingKeepId = `task38-${RUN}-nokeep`
r = await call('POST', `/api/v2/stories/${missingKeepId}/merge`, { body: { story: { ...mergeBody.story, id: missingKeepId }, dropStoryIds: [] }, token: TOKEN })
check('W6 keep 不存在 → 404', r.status === 404)

// ── 8. delete story ─────────────────────────────────────────────────────
section('8 W2 DELETE /api/v2/stories/:id（仅删 stories 行 / stock tracked=0）')
const delId = `task38-${RUN}-del`
insertStory(delId)
const evDel = `task38e-${RUN}-del`
await call('POST', `/api/v2/stories/${delId}/events`, { body: { events: [{ id: evDel, date: '2026-12-07', title: `task38 del 事件 ${RUN}`, summary: 'x' }] }, token: TOKEN })
check('前置：待删专题有 1 条事件链接', storyEventCount(delId) === 1)
r = await call('DELETE', `/api/v2/stories/${delId}`, { token: TOKEN })
check('W2 200 removed=1 kind=topic', r.status === 200 && r.body?.removed === 1 && r.body?.kind === 'topic', JSON.stringify(r.body))
check('W2 专题行已删、story_events 级联为空', storyRow(delId) == null && storyEventCount(delId) === 0)
check('W2 事件行保留（红线）', eventRow(evDel) != null)
r = await call('DELETE', `/api/v2/stories/${delId}`, { token: TOKEN })
check('W2 幂等：不存在 → removed=0', r.status === 200 && r.body?.removed === 0, JSON.stringify(r.body))
r = await call('DELETE', '/api/v2/stories/stock-tst-ax', { token: TOKEN })
check('W2 stock-* → tracked=0 且实体行保留', r.status === 200 && r.body?.removed === 1 && r.body?.kind === 'stock' && db.prepare('SELECT tracked FROM entities WHERE ref=?').get(stockRef)?.tracked === 0, JSON.stringify(r.body))
r = await call('DELETE', '/api/v2/stories/stock-tst-ax', { token: TOKEN })
check('W2 stock 重复删除 → removed=0（幂等）', r.status === 200 && r.body?.removed === 0, JSON.stringify(r.body))

// ── 9. 回退开关 + 静态机检 + 零主库写入 ─────────────────────────────────────
section('9 回退开关 / 静态机检 / 零主库写入')
process.env.BLUE_LINE_V2_WRITE = '0'
r = await call('POST', '/api/v2/sources', { body: { sources: [{ id: `live:task38-${RUN}-off`, name: 'x' }] }, token: TOKEN })
check('关回写面 → 503 WRITE_FACE_DISABLED（回滚=改 env，无需重启）', r.status === 503 && r.body?.code === 'WRITE_FACE_DISABLED', `${r.status}`)
r = await call('GET', '/api/v2/meta')
check('关回后 meta.writeFace.enabled=false', r.body?.writeFace?.enabled === false)
check('关闭态无写入（该 source 未建）', db.prepare('SELECT 1 AS x FROM sources WHERE id=?').get(`live:task38-${RUN}-off`) == null)
/*** 剥掉注释（块注释 + 整行/行内 // 注释）后再做「代码里是否出现调用」机检——注释里写
 * 「禁止调用 assembleState」不能被当成调用（机检只认代码）。字符串内无该标识符。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
}
const v2src = readFileSync(join(REPO, 'server/modules/present/v2-api.mjs'), 'utf8')
check('机检：server/modules/present/v2-api.mjs 代码面无 assembleState( 调用（计划 A11）', !/assembleState\s*\(/.test(stripComments(v2src)))
const accsrc = readFileSync(join(REPO, 'server/shared/db/access.mjs'), 'utf8')
const accBlockStart = accsrc.indexOf('// ── /api/v2/* 写端点')
const accBlock = stripComments(accBlockStart >= 0 ? accsrc.slice(accBlockStart) : '')
check('机检：access.mjs 写端点 helper 段代码面无 assembleState/readStateFile 调用', accBlockStart >= 0 && !/assembleState\s*\(|readStateFile/.test(accBlock))
check('本次测试库 = /tmp 副本（state-store DB_FILE 指向副本，非主库）', DB_FILE === TMP_DB && TMP_DB !== MAIN_DB, `DB_FILE=${DB_FILE}`)
check('本脚本未创建 http server / 未监听端口（handler 直接调用）', !/\bcreateServer\s*\(/.test(readFileSync(new URL(import.meta.url), 'utf8')))

const mainAfter = mainSnapshot()
console.log(`  主库只读快照(after)： events=${mainAfter.counts.events} stories=${mainAfter.counts.stories} story_events=${mainAfter.counts.story_events} sources=${mainAfter.counts.sources} quick_check=${mainAfter.quickCheck}`)
check('主库 quick_check 前后均为 ok', mainBefore.quickCheck === 'ok' && mainAfter.quickCheck === 'ok', `${mainBefore.quickCheck}/${mainAfter.quickCheck}`)
check('主库无 task38-* 测试行（本测试对主库零写入）', mainBefore.counts.task38_rows === 0 && mainAfter.counts.task38_rows === 0, `${mainBefore.counts.task38_rows}/${mainAfter.counts.task38_rows}`)
const mainCountKeys = Object.keys(mainBefore.counts).filter((k) => k !== 'task38_rows')
const changedCounts = mainCountKeys.filter((k) => mainBefore.counts[k] !== mainAfter.counts[k])
if (changedCounts.length) {
  console.warn(`  WARN  主库计数在测试窗口内变化（可能来自运行中的本地 web/worker/cron，不是本测试——本测试仅 readOnly 打开主库）：${changedCounts.map((k) => `${k} ${mainBefore.counts[k]}→${mainAfter.counts[k]}`).join(', ')}`)
} else {
  check('主库 5 张表计数测试前后一致（本测试零写入）', true)
}

// ── 收尾 ──────────────────────────────────────────────────────────────────
rmSync(TMP, { recursive: true, force: true })
console.log(`\n结果：${checks - failures}/${checks} PASS${failures ? `，${failures} FAIL` : '（全绿）'}`)
console.log(`  测试库已清理：${TMP}`)
process.exitCode = failures ? 1 : 0
