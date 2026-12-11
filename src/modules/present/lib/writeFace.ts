// writeFace —— 前端写面切流适配层。
//
// 职责只有两件，全部在保存路径上：能力探测 + 增量 flush；
// 不新增任何 UI/轮询/合并语义。写面端点契约见 server/v2-api.mjs 的「写面」段。
// 幂等/冲突/乱序与兼容期三窗口由服务端与调用方共同约束。
// 1. 能力探测：GET /api/v2/meta → `writeFace.enabled`（缓存 60s；网络失败/字段缺失/版本
// 不认识 ⇒ 按「关闭」处理，方向永远是安全的一侧）。服务器 env 一键开关/回退，
// 前端不需要重建。
// 2. 增量 flush：把 newsStore.persistNow 已经算好的「签名变化的 story / 删除集合 /
// 新增信源」映射到 –。任何失败（能力关闭、503/401/404/405、网络错、无法无损
// 表达的边角变更）都返回 `{mode:'legacy'}`，由调用方用**与改造前逐字相同的**
// `POST /api/state`（mode:merge）补发一次——旧路径保留整个兼容期。
//
// 映射规则（与服务端写面契约一一对应）
// changed story（仅字段变化） → PATCH /api/v2/stories/:id （只带变化字段）
// changed story（含事件数组/事件内容） → POST /api/v2/stories/:id/events（加性 upsert
// 仅发本地已加载事件；未加载 = 事件集未知 ⇒ 不发）
// mergeDuplicateStories（keep/drop 配对）→ POST /api/v2/stories/:id/merge（单事务）
// removeStoryIds → DELETE /api/v2/stories/:id（事件行保留）
// removeEventIds[storyId] → DELETE /api/v2/stories/:id/events/:eventId（只解链）
// 新增 live 信源（id 差集） → POST /api/v2/sources（只增不删）
//
// 三条硬约束（与 newsStore 的既有语义对齐，不改变行为）：
// · **不新增** `fetch('/api/state')` 调用点：本文件只碰 /api/v2/*，旧 POST
// 的**唯一**字面量仍在 newsStore.persistNow（fallback 复用同一行代码）。
// · **幂等**：所有端点按稳定 id 幂等（重复提交 no-op 或 `unchanged`）。因此
// 「v2 部分成功后回落旧 POST 全量补发」是安全的（旧 merge 也是并集幂等）。
// · **不新增重试框架**：失败仍由 newsStore 既有的 `persistFailedRef` + 轮询重试机制处理。
//
// 为什么需要「prevSig」：newsStore 的 persistedSigsRef 存的就是每次成功持久化时的
// `storySignature`（= story 全字段 JSON，事件压成 id 数组，派生段排除）。它正好是**上次
// 已落库快照**，故 能只发真正变化的字段（小包），并且能判断「事件集合是否
// 有未声明的删除」——那种情况旧 merge 是并集语义、 表达不了，必须回退旧路径。

// ⚠ 运行时 import 一律带 `.ts` 扩展名（tsconfig `allowImportingTsExtensions` 已开）：
// `scripts/test-write-face-parity.mjs` 用 Node 26 原生 TS 类型擦除**直接**加载本文件复跑
// 同一套映射逻辑（不复制一份），路径别名 `@/` 在 Node 下不可解析故此处不用别名。
import { adminHeaders } from './api.ts'
import { storySignature } from './storySignature.ts'
import type { NewsEvent, Source, Story } from '../../../types/news.ts'

/** `/api/v2/meta.writeFace` 的能力位（P3 契约：`{enabled, legacyMerge, version:1}`）。 */
export interface WriteFaceCapability {
  enabled: boolean
  legacyMerge: boolean
  version: number
}

/** persistNow 里「签名变化的 story」+ 它上次成功持久化时的签名（null = 本地新增）。 */
export interface WriteFaceChangedStory {
  story: Story
  prevSig: string | null
}

/** mergeDuplicateStories 产出的 keep/drop 配对（用于 单事务合并）。 */
export interface WriteFaceMergeHint {
  keepId: string
  dropStoryIds: string[]
}

export interface WriteFaceFlushInput {
  changed: WriteFaceChangedStory[]
  removeStoryIds: string[]
  removeEventIds: Record<string, string[]>
  /** 本次是否要发送信源注册表（与改造前同一判据：live 信源 id 集合变化）。 */
  sendSources: boolean
  /** 当前 live 信源快照（与改造前 `snapshotSources` 同源）。 */
  sources: Source[]
  /** 上次成功持久化时的信源 id 签名（',' 连接； 只发差集新增）。 */
  prevSourcesSig: string
  merges: WriteFaceMergeHint[]
}

/** flush 结果：`ok` = 新写面已完成；`legacy` = 调用方必须回落旧 `POST /api/state`。 */
export type WriteFaceFlushOutcome =
  | { mode: 'ok'; requests: number; skipped: number }
  | { mode: 'legacy'; reason: string }

// ── 能力探测（缓存 60s；失败按关闭处理，短 TTL 便于服务器恢复后自动重试）─────────────
const WRITE_FACE_VERSION = 1
const CAP_TTL_MS = 60_000
const CAP_FAIL_TTL_MS = 15_000
const DISABLED_CAPABILITY: WriteFaceCapability = { enabled: false, legacyMerge: true, version: 0 }

let capCache: { at: number; ttl: number; value: WriteFaceCapability } | null = null
let capInflight: Promise<WriteFaceCapability> | null = null

function cacheCapability(value: WriteFaceCapability, ttl: number): WriteFaceCapability {
  capCache = { at: Date.now(), ttl, value }
  return value
}

/**
 * 标记「能力位暂不可用」（写端点返回 503 WRITE_FACE_DISABLED / 404 / 405 时调用）：
 * 立刻按关闭处理并短 TTL 缓存，避免每一次保存都先撞一次 503 再回退。 */
export function noteWriteFaceUnavailable(): void {
  cacheCapability(DISABLED_CAPABILITY, CAP_FAIL_TTL_MS)
}

/** 读能力位（`enabled` 为唯一判据；字段缺失/版本不认识/请求失败一律按关闭）。 */
export async function getWriteFaceCapability(opts: { force?: boolean } = {}): Promise<WriteFaceCapability> {
  const now = Date.now()
  if (!opts.force && capCache && now - capCache.at < capCache.ttl) return capCache.value
  if (capInflight) return capInflight
  capInflight = (async (): Promise<WriteFaceCapability> => {
    try {
      const res = await fetch('/api/v2/meta', { headers: { Accept: 'application/json' } })
      if (!res.ok) return cacheCapability(DISABLED_CAPABILITY, CAP_FAIL_TTL_MS)
      const body: unknown = await res.json()
      const wf = (body as { writeFace?: unknown } | null)?.writeFace
      if (!wf || typeof wf !== 'object') return cacheCapability(DISABLED_CAPABILITY, CAP_FAIL_TTL_MS)
      const raw = wf as { enabled?: unknown; legacyMerge?: unknown; version?: unknown }
      // 版本不认识 = 契约不匹配 ⇒ 关闭（方向安全）；只有 version:1 才接手。
      if (raw.version !== WRITE_FACE_VERSION) return cacheCapability(DISABLED_CAPABILITY, CAP_FAIL_TTL_MS)
      const value: WriteFaceCapability = {
        enabled: raw.enabled === true,
        legacyMerge: raw.legacyMerge !== false,
        version: WRITE_FACE_VERSION,
      }
      return cacheCapability(value, CAP_TTL_MS)
    } catch {
      // 网络失败/服务端旧代码（404 无 body）：按关闭处理，短 TTL 自动恢复。
      return cacheCapability(DISABLED_CAPABILITY, CAP_FAIL_TTL_MS)
    } finally {
      capInflight = null
    }
  })()
  return capInflight
}

// ── 单次 flush ─────────────────────────────────────────────────────────────────
const MAX_CONCURRENCY = 2
const MAX_EVENTS_PER_REQUEST = 200
const MAX_SOURCES_PER_REQUEST = 50
const MAX_MERGE_DROP = 20

/** 可预期写面错误（HTTP 层）。 */
class V2RequestError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'V2RequestError'
    this.status = status
    this.code = code
  }
}

/** 无法用 v2 增量端点无损表达（新专题/个股视图/未声明的事件删除/不可 patch 字段等）⇒ 回退旧路径。 */
class UnmappableWrite extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'UnmappableWrite'
  }
}

interface PlannedRequest {
  label: string
  run: () => Promise<unknown>
}

async function sendJson(path: string, method: string, body: unknown): Promise<unknown> {
  const headers: Record<string, string> = { ...adminHeaders() }
  const init: RequestInit = { method, headers }
  if (body !== null) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const res = await fetch(path, init)
  let payload: unknown = null
  try {
    payload = await res.json()
  } catch {
    payload = null
  }
  if (!res.ok) {
    const code = typeof (payload as { code?: unknown } | null)?.code === 'string'
      ? String((payload as { code: string }).code)
      : ''
    throw new V2RequestError(res.status, code, `${method} ${path} -> ${res.status} ${code}`.trim())
  }
  return payload
}

/** 稳定 JSON 比较（对象键序不影响判定）。 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null || typeof a !== 'object') return false
  return JSON.stringify(a) === JSON.stringify(b)
}

/** 解析已持久化签名（storySignature 的产物 = story 快照 JSON，事件压成 id 数组）。 */
function parsePersistedSig(sig: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(sig)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    /* 落到抛错 */
  }
  throw new UnmappableWrite('persisted-signature-unparsable')
}

// 白名单（= access.mjs STORY_PATCH_COLUMNS 的键集；服务端仍是最终真源，未知键会被 400 拒绝）。
const PATCHABLE_FIELDS = new Set([
  'title', 'dek', 'status', 'urgency', 'pinned', 'tags', 'tickers', 'query', 'queryEn',
  'imageUrl', 'marketPrimary', 'startedAt', 'lastRefreshed', 'updatedByAgent',
])
const NULLABLE_PATCH_FIELDS = new Set(['query', 'queryEn', 'imageUrl', 'startedAt', 'updatedByAgent'])
/** 签名里存在、但 按契约不写的字段：forecast/forecastGatedAt 是预测管线专属（服务端权威），
 * events 单独处理。它们变化不触发，也不算「不可表达」。 */
const SIGNATURE_ONLY_FIELDS = new Set(['forecast', 'forecastGatedAt', 'events'])

/**
 * 由「上次已落库快照」与「当前快照」算 patch（只带变化字段）。
 * 任何**无法用 白名单无损表达**的变化（例如 location 被编辑）⇒ 抛 UnmappableWrite
 * 让整次保存回落旧 POST——宁可多写一次旧的，也不静默丢一次编辑。 */
function diffStoryPatch(prev: Record<string, unknown>, cur: Record<string, unknown>): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {}
  for (const key of Object.keys(cur)) {
    if (SIGNATURE_ONLY_FIELDS.has(key) || !PATCHABLE_FIELDS.has(key)) continue
    if (sameJson(prev[key], cur[key])) continue
    const value = cur[key]
    if (value === undefined) {
      if (!NULLABLE_PATCH_FIELDS.has(key)) throw new UnmappableWrite(`unrepresentable-field:${key}`)
      patch[key] = null
      continue
    }
    patch[key] = value
  }
  // 当前快照缺键、上次有值：可空字段 = 本地清空 ⇒ 显式 null 清；其它字段不猜。
  for (const key of NULLABLE_PATCH_FIELDS) {
    if (key in cur || prev[key] === undefined) continue
    patch[key] = null
  }
  // 白名单之外、且不在签名单列忽略集里的变化 ⇒ 无法表达（location/eventTotal 等派生面变化
  // 理论上不会发生；真的发生了就回退旧路径，由旧 merge 的整条 story 写回处理）。
  for (const key of Object.keys(cur)) {
    if (SIGNATURE_ONLY_FIELDS.has(key) || PATCHABLE_FIELDS.has(key)) continue
    if (!sameJson(prev[key], cur[key])) throw new UnmappableWrite(`unrepresentable-field:${key}`)
  }
  for (const key of Object.keys(prev)) {
    if (SIGNATURE_ONLY_FIELDS.has(key) || PATCHABLE_FIELDS.has(key)) continue
    if (!(key in cur)) throw new UnmappableWrite(`unrepresentable-field:${key}`)
  }
  return Object.keys(patch).length ? patch : null
}

function eventLocation(ev: NewsEvent): Record<string, unknown> | null {
  const loc = ev.location
  if (!loc) return null
  const out: Record<string, unknown> = {}
  if (typeof loc.lat === 'number') out.lat = loc.lat
  if (typeof loc.lon === 'number') out.lon = loc.lon
  if (typeof loc.place === 'string' && loc.place) out.place = loc.place
  return Object.keys(out).length ? out : null
}

/** 前端 NewsEvent → v2 写端点事件入参（只带写语义消费得到的字段，排除前端派生标注）。
 * 注意：`/api/state` 下发的事件运行时还带 `sources:[{id,name?,url?}]` 与 `quantities`
 * （TS 类型未声明，属服务端组装附加字段）—— 的幂等比较会用到 sources 的 url，
 * 带上它们才能让「已存在事件」被判 unchanged（否则每条都要重写一次，虽内容等价但浪费）。 */
function eventPayload(ev: NewsEvent): Record<string, unknown> {
  const extra = ev as unknown as {
    sources?: Array<{ id?: unknown; url?: unknown }>
    quantities?: unknown
  }
  const out: Record<string, unknown> = {
    id: ev.id,
    date: ev.date,
    title: ev.title,
    summary: ev.summary ?? '',
    major: ev.major === true,
    tags: Array.isArray(ev.tags) ? ev.tags : [],
    tickers: Array.isArray(ev.tickers) ? ev.tickers : [],
    sourceIds: Array.isArray(ev.sourceIds) ? ev.sourceIds : [],
  }
  if (typeof ev.enriched === 'boolean') out.enriched = ev.enriched
  const location = eventLocation(ev)
  if (location) out.location = location
  if (typeof ev.imageUrl === 'string' && ev.imageUrl) out.imageUrl = ev.imageUrl
  if (ev.keywords) out.keywords = ev.keywords
  if (Array.isArray(extra.sources) && extra.sources.length) {
    out.sources = extra.sources
      .filter((s): s is { id: string; url?: string } => typeof s?.id === 'string' && s.id.length > 0)
      .map((s) => (typeof s.url === 'string' && s.url ? { id: s.id, url: s.url } : { id: s.id }))
  }
  if (extra.quantities) out.quantities = extra.quantities
  return out
}

/** 前端 Story → story 载荷（权威整条；字段映射对齐 access.writeStoryRow/persistState）。 */
function mergeStoryPayload(story: Story): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: story.id,
    title: story.title,
    dek: story.dek,
    status: story.status,
    urgency: story.urgency,
    pinned: story.pinned === true,
    tags: Array.isArray(story.tags) ? story.tags : [],
    tickers: Array.isArray(story.tickers) ? story.tickers : [],
    events: (Array.isArray(story.events) ? story.events : []).map(eventPayload),
  }
  if (typeof story.query === 'string') out.query = story.query
  if (typeof story.queryEn === 'string') out.queryEn = story.queryEn
  if (story.marketPrimary === true) out.marketPrimary = true
  if (typeof story.imageUrl === 'string' && story.imageUrl) out.imageUrl = story.imageUrl
  if (typeof story.startedAt === 'string' && story.startedAt) out.startedAt = story.startedAt
  const location = story.location
  if (location) {
    const loc: Record<string, unknown> = {}
    if (typeof location.lat === 'number') loc.lat = location.lat
    if (typeof location.lon === 'number') loc.lon = location.lon
    if (typeof location.place === 'string' && location.place) loc.place = location.place
    if (Object.keys(loc).length) out.location = loc
  }
  if (Number.isFinite(story.lastRefreshed)) out.lastRefreshed = story.lastRefreshed
  if (Number.isFinite(story.nextRefreshIn)) out.nextRefreshIn = story.nextRefreshIn
  if (typeof story.updatedByAgent === 'string' && story.updatedByAgent) out.updatedByAgent = story.updatedByAgent
  if (story.forecast) out.forecast = story.forecast
  if (typeof story.forecastGatedAt === 'string' && story.forecastGatedAt) out.forecastGatedAt = story.forecastGatedAt
  return out
}

/** 信源载荷（只带契约字段；id 由服务端按 `^live:[a-z0-9][a-z0-9-]{0,39}$` 再校验）。 */
function sourcePayload(src: Source): Record<string, unknown> {
  const out: Record<string, unknown> = { id: src.id, name: src.name }
  if (typeof src.tier === 'string' && src.tier) out.tier = src.tier
  if (typeof src.url === 'string' && src.url) out.url = src.url
  if (typeof src.note === 'string' && src.note) out.note = src.note
  if (Number.isFinite(src.score)) out.score = src.score
  return out
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

function storyPath(id: string): string {
  return `/api/v2/stories/${encodeURIComponent(id)}`
}

/**
 * 同步构建本次 flush 的请求计划（纯函数、无 IO）。抛 UnmappableWrite = 整次回落旧路径。
 * 计划为空 = 本次变更全部不需要落库（例如只有 forecast 这类服务端权威字段变化）。 */
function buildPlan(input: WriteFaceFlushInput): { requests: PlannedRequest[]; skipped: number } {
  const requests: PlannedRequest[] = []
  let skipped = 0
  const changedById = new Map(input.changed.map((c) => [c.story.id, c]))
  const mergeKeepIds = new Set<string>()
  const mergeDropIds = new Set<string>()

  // 1) merge（单事务； 「原子性关键」）。先处理，后续列表排除其 keep/drop。
  for (const hint of input.merges) {
    const keep = changedById.get(hint.keepId)
    const drops = hint.dropStoryIds.filter((id) => id !== hint.keepId)
    if (!keep || !drops.length) throw new UnmappableWrite('merge-hint-incomplete')
    if (drops.length > MAX_MERGE_DROP) throw new UnmappableWrite('merge-drop-too-many')
    if (drops.some((id) => id.startsWith('stock-'))) throw new UnmappableWrite('merge-drop-stock-unsupported')
    const story = keep.story
    if (story.kind === 'stock') throw new UnmappableWrite('merge-stock-unsupported')
    if (!Array.isArray(story.events)) throw new UnmappableWrite('merge-events-unavailable')
    // 事件未加载（列表形态）时 的「权威 events」会把服务端既有事件当成缺项 detach ⇒ 绝不发。
    if (!story.events.length && (story.eventTotal ?? 0) > 0) throw new UnmappableWrite('merge-events-unloaded')
    mergeKeepIds.add(story.id)
    for (const id of drops) mergeDropIds.add(id)
    const body = { story: mergeStoryPayload(story), dropStoryIds: drops }
    requests.push({
      label: `merge:${story.id}`,
      run: () => sendJson(`${storyPath(story.id)}/merge`, 'POST', body),
    })
  }

  // 2) 变化专题：（字段）+ （事件，加性 upsert）。
  for (const { story, prevSig } of input.changed) {
    if (mergeKeepIds.has(story.id)) continue // 由 整条权威写
    if (story.kind === 'stock') throw new UnmappableWrite(`stock-story-unsupported:${story.id}`)
    // 本地新增专题（签名表里没有）：服务端可能还没有该 stories 行， 会 404、v2 没有建专题端点
    // ⇒ 交给旧 merge（它按入站 story 新建）。个股视图 ensureStockTopic 也落在这里。
    if (prevSig === null) throw new UnmappableWrite(`new-story-unsupported:${story.id}`)
    const prev = parsePersistedSig(prevSig)
    const cur = parsePersistedSig(storySignature(story))
    const patch = diffStoryPatch(prev, cur)

    const events = Array.isArray(story.events) ? story.events : []
    const curIds = new Set(events.map((e) => e.id))
    const declaredRemovals = new Set(input.removeEventIds[story.id] ?? [])
    const prevIds = Array.isArray(prev.events) ? (prev.events as unknown[]) : []
    for (const id of prevIds) {
      if (typeof id !== 'string' || curIds.has(id) || declaredRemovals.has(id)) continue
      // 本地事件数组少了没被显式删除声明的事件：旧 merge 是「并集 + 权威缺项仅对 lastRefreshed>0
      // 的专题 detach」， 是纯加性、 只处理显式删除 ⇒ 无法断言等价，回落旧路径。
      throw new UnmappableWrite(`undeclared-event-removal:${story.id}`)
    }

    if (patch) {
      requests.push({
        label: `patch:${story.id}`,
        run: () => sendJson(storyPath(story.id), 'PATCH', { patch }),
      })
    }
    for (const part of chunk(events, MAX_EVENTS_PER_REQUEST)) {
      if (!part.length) continue
      const body = { events: part.map(eventPayload) }
      requests.push({
        label: `events:${story.id}`,
        run: () => sendJson(`${storyPath(story.id)}/events`, 'POST', body),
      })
    }
    if (!patch && !events.length) skipped += 1 // 只有服务端权威字段（forecast 等）变化 ⇒ 无需落库
  }

  // 3) 删除专题。
  const removed = new Set(input.removeStoryIds)
  for (const id of removed) {
    if (mergeDropIds.has(id)) continue
    requests.push({ label: `delete-story:${id}`, run: () => sendJson(storyPath(id), 'DELETE', null) })
  }

  // 4) 删除事件链接。专题已被删除时其链接随 级联，跳过。
  for (const [storyId, ids] of Object.entries(input.removeEventIds)) {
    if (removed.has(storyId)) continue
    for (const eventId of ids) {
      if (!storyId || !eventId) continue
      requests.push({
        label: `detach:${storyId}/${eventId}`,
        run: () => sendJson(`${storyPath(storyId)}/events/${encodeURIComponent(eventId)}`, 'DELETE', null),
      })
    }
  }

  // 5) 新增信源（只发 id 差集，只增不覆盖）。
  if (input.sendSources) {
    const known = new Set(input.prevSourcesSig.split(',').filter(Boolean))
    const fresh = input.sources.filter((s) => s.id.startsWith('live:') && !known.has(s.id))
    for (const part of chunk(fresh, MAX_SOURCES_PER_REQUEST)) {
      if (!part.length) continue
      const body = { sources: part.map(sourcePayload) }
      requests.push({ label: 'sources', run: () => sendJson('/api/v2/sources', 'POST', body) })
    }
  }

  return { requests, skipped }
}

/** 简单分批并发（≤2；每批 await 到全部 settle，确保回落旧 POST 时没有在途 v2 写）。 */
async function runPool(requests: PlannedRequest[]): Promise<void> {
  for (let i = 0; i < requests.length; i += MAX_CONCURRENCY) {
    const batch = requests.slice(i, i + MAX_CONCURRENCY)
    const results = await Promise.allSettled(batch.map((r) => r.run()))
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) throw failed.reason
  }
}

function reasonOf(err: unknown): string {
  if (err instanceof V2RequestError) return `http-${err.status}${err.code ? `:${err.code}` : ''}`
  if (err instanceof UnmappableWrite) return err.message
  return 'network-error'
}

/**
 * 执行一次新写面 flush。
 *
 * 返回 `{mode:'ok'}` 时调用方应按「旧 POST 成功」同款更新签名/删除集合/信源签名；
 * 返回 `{mode:'legacy'}` 时调用方**必须**用改造前那条 `POST /api/state` 原样补发
 * （能力关闭是常态路径，不是错误——默认部署下每次都会走这里）。
 * 本函数不抛异常（内部全部收敛为 legacy 结果），调用方不需要 try/catch。 */
export async function flushWriteFace(input: WriteFaceFlushInput): Promise<WriteFaceFlushOutcome> {
  const capability = await getWriteFaceCapability()
  if (!capability.enabled) return { mode: 'legacy', reason: 'capability-off' }

  let plan: { requests: PlannedRequest[]; skipped: number }
  try {
    plan = buildPlan(input)
  } catch (err) {
    // 无法无损映射 = 回落旧路径（旧 merge 的整条 story 写回/并集语义能兜住）。
    return { mode: 'legacy', reason: reasonOf(err) }
  }
  if (!plan.requests.length) return { mode: 'ok', requests: 0, skipped: plan.skipped }

  try {
    await runPool(plan.requests)
    return { mode: 'ok', requests: plan.requests.length, skipped: plan.skipped }
  } catch (err) {
    if (err instanceof V2RequestError) {
      // 能力位与端点路由不可用（服务端旧代码/被 env 关回/路由变更）：短 TTL 视作关闭，
      // 下一次保存直接走旧路径（不再每次先撞一次 503）。
      if ((err.status === 503 && err.code === 'WRITE_FACE_DISABLED') || err.status === 404 || err.status === 405) {
        noteWriteFaceUnavailable()
      }
    }
    return { mode: 'legacy', reason: reasonOf(err) }
  }
}

/** 测试/排障用：清空能力位缓存（生产代码不调用）。 */
export function resetWriteFaceCapabilityCache(): void {
  capCache = null
}
