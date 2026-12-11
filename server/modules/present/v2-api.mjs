// Blue Line v2 resource API。
// 目标：把 `GET /api/state` 这种“全站大包裹”拆成可按需分页的资源接口。
//
// 本模块**当前含两半**（原「只读」章程已扩）：
//   ① 只读资源面（GET /api/v2/meta|stories|forecasts|search|changes|markets|terminal|stream）：
//      只读取与轻量组装，不改库；
// ② 写面 –（PATCH/DELETE/POST /api/v2/*）：**默认关闭**（`BLUE_LINE_V2_WRITE=0`）
//      环境变量一键开启/回退；关闭时写端点返回 503 WRITE_FACE_DISABLED，运行期行为与改造前
// 完全一致。设计依据 =
// /。写路径**定向读写单资源**，禁止调用 assembleState()/readStateFile()
//      （写面 A11）；全部 SQL 在 db/access.mjs 的写 helper 里，本文件不写裸 SQL。

import { readStateFileCached, nodeDb } from '../../shared/state-store.mjs'
import {
  storyEventsFull,
  eventDetailFull,
  stockStoryId,
  // ── 写面复用面：抽取的写原语 + 新增的定向读写 helper ──
  buildWriteStmts,
  buildWriteContext,
  writeEventRow,
  linkEventToStory,
  detachEventFromStory,
  detachEntityFromEvent,
  deleteStoryRow,
  readStoryForWrite,
  patchStoryRow,
  STORY_PATCH_COLUMNS,
  writeStoryRow,
  readEventForWrite,
  linkEventToEntity,
  entityRefByStoryId,
  untrackEntityByStoryId,
  reconcileStoryEventLinks,
  insertSourceIfAbsent,
  touchStateSavedAt,
  takeNewEntityTickers,
  invalidateStateCache,
  isDbBusyError,
  markEventSupersededIfOrphan,
} from '../../shared/db/access.mjs'
import { storyKindOf } from '../process/stock-topics.mjs'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { fetchIndexQuotes } from '../collect/quotes.mjs'
import { v2Subscribe, v2Publish } from './realtime.mjs'
import { LIMITS } from '../../shared/limits.mjs'
import { rateLimitOk } from '../../shared/metering.mjs'
// 产品模式闸（宏观转向，v0.4）：v2 读面同样遵守
// 单开关——meta 不报个股、search 不出个股/隐藏 IDX、markets 族不下发。
// 写面复用它做 macro 红线前置校验（与 writeEventRow 内的硬闸同一谓词，前置只为「整批拒绝时
// 零写入 + 明确 422」，不是第二道口径）。
import { isMacro, isHiddenStoryId, PRODUCT_MODE, isMacroRedlineText } from '../../shared/mode.mjs'

function num(v, def, min, max) {
  // ⚠ Number(null) === 0 陷阱（本项目**第四次**踩：stock-fundamentals.numOrNull → 批 6
  // 「0 冒充缺失」→ prompts.mjs 价格校准块 num → 本次）。
  // 机理：`url.searchParams.get('limit')` **缺参返回 null**（不是 undefined）→ Number(null)=0
  // 是有限值 → 哨兵分支永不触发 → Math.max(min, 0) 恒等于 min。实测（主审独立复核）：
  // /api/v2/forecasts|stories|terminal/hk **省略 limit 均只回 1 条**，HTTP 200、
  // total/nextOffset 形状正常、**零错误信号**——五个调用点（stories/events/forecasts/
  // search/terminal）全中，当前 UI 未爆只因为前端都显式传了 limit。
  // 修法：空值（null/undefined/''）先返回 def；要 0 的地方必须显式传 0（0 会被 min 钳位，
  // 符合本函数「读参数并钳位」的语义——本函数不表达「0 次/0 条」这类业务值）。
  if (v == null || v === '') return def
  const n = Number(v)
  if (!Number.isFinite(n)) return def
  return Math.max(min, Math.min(max, Math.round(n)))
}

// ── 响应层：ETag / If-None-Match / gzip──────────────────
// 依据：
// 「每资源 ETag/If-None-Match」。v1 时期 `/api/state` 的 ETag 是整站大包裹；资源化之后
// 每个列表/详情响应各自带 ETag，客户端轮询带 If-None-Match 直接 304（体 0 字节）。
// 口径：
//   · ETag = SHA-1(响应体 JSON 原文) 前 32 hex，前缀 `v2-` 与按页视图端点（`view-`）区分；
//   · `Cache-Control: no-cache` = 可存但每次使用前必须回源校验（不是 no-store：允许 304）；
//   · gzip 只在客户端 `Accept-Encoding` 含 gzip 时压缩；`Vary: Accept-Encoding` 必带；
//   · 304 不重算/不发体；HEAD 由 Node http 层自动抑制响应体（与既有 `send` 行为一致）。
// 只给「列表摘要/详情/事件时间线」这族小响应使用；`/api/v2/forecasts`（单页可 >1MB）与
// `/terminal/*`（非 lean 全量投影可达数 MB）**不在此列**：为它们每请求算 SHA-1 是新增 CPU
// 成本，且这些调用方（V2 页）尚未迁移到条件请求——单点改造留在 Phase 1 后续窗口。
const V2_CACHE_CONTROL = 'no-cache'
function etagOfJson(body) {
  return `"v2-${createHash('sha1').update(body).digest('hex').slice(0, 32)}"`
}
function sendV2(req, res, obj) {
  const body = JSON.stringify(obj)
  const etag = etagOfJson(body)
  const common = { ETag: etag, 'Cache-Control': V2_CACHE_CONTROL, Vary: 'Accept-Encoding' }
  if (req.headers?.['if-none-match'] === etag) {
    res.writeHead(304, common)
    res.end()
    return
  }
  const wantsGzip = /\bgzip\b/.test(String(req.headers?.['accept-encoding'] ?? ''))
  const out = wantsGzip ? gzipSync(Buffer.from(body, 'utf8')) : Buffer.from(body, 'utf8')
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': out.length,
    ...(wantsGzip ? { 'Content-Encoding': 'gzip' } : {}),
    ...common,
  })
  res.end(out)
}

// ── 游标分页（offset → keyset游标，additive）─────────────
// 依据：「游标分页」+「游标（cursor/keyset）分页优于 offset」。
// 为什么必须换：本列表的默认排序键是 `latestEventDate`，而 cron 在**头部**插入新事件 ⇒
// 排序值持续前移，offset 分页在"头部插入"下会漏行/重复行（`/api/feed` 已因此用 keyset）。
// 兼容纪律（本次红线）：
//   · **offset/nextOffset 原样保留**（既有调用方零影响），新增可选 `cursor` 入参 +
//     `nextCursor`/`sort` 出参；`cursor` 与 `offset` **互斥**（同时给 = 400，不静默二选一）；
//   · 游标 = base64url(JSON `{v,sort,key:[主键, id]}`)，不透明、客户端不得解析；
//   · 排序键补 **id 次级键** 形成全序（原比较器对同值返回 0 靠数组原序，游标无法接续）；
//     这是排序口径的唯一改动：**只在主键相同的行之间**把顺序定死（如 latest 同日期按 id 升序）。
const STORY_SORTS = ['latest', 'title', 'ticker', 'urgency']
const V2_CURSOR_VERSION = 1
/** 每个排序口径的游标键：[主键, id]。主键形态与 compareV2Keys 的解析一致。 */
function cursorKeyOf(sort, story) {
  const id = String(story.id ?? '')
  if (sort === 'title') return [String(story.title ?? ''), id]
  if (sort === 'ticker') return [String(story.tickers?.[0] ?? ''), id]
  // urgency：字符串化时补零，保证与 Number() 互转后仍是同一个值。
  if (sort === 'urgency') return [String(Number(story.urgency) || 0).padStart(4, '0'), id]
  return [String(story.latestEventDate ?? story.startedAt ?? ''), id]
}
/** 排序比较：<0 = a 在前；>0 = b 在前。latest/urgency 降序，title/ticker 升序（原口径）。 */
function compareV2Keys(sort, a, b) {
  const c = sort === 'urgency'
    ? Number(b[0]) - Number(a[0])
    : (sort === 'latest' ? b[0].localeCompare(a[0]) : a[0].localeCompare(b[0]))
  if (c !== 0) return c
  return a[1].localeCompare(b[1])
}
function encodeV2Cursor(sort, key) {
  return Buffer.from(JSON.stringify({ v: V2_CURSOR_VERSION, sort, key })).toString('base64url')
}
function decodeV2Cursor(raw) {
  try {
    const o = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'))
    if (!o || o.v !== V2_CURSOR_VERSION) return null
    if (!STORY_SORTS.includes(o.sort)) return null
    if (!Array.isArray(o.key) || o.key.length !== 2 || o.key.some((x) => typeof x !== 'string')) return null
    return { sort: o.sort, key: o.key }
  } catch {
    return null
  }
}
/**
 * `?cursor=` 参数校验（非法值显式 400，不静默退回第 1 页——那会让客户端以为翻页成功，
 * 无限重复同一页）。返回 null = 合法。
 */
function storiesCursorError(searchParams) {
  const raw = searchParams.get('cursor')
  if (raw == null || raw === '') return null
  if (searchParams.get('offset') != null) {
    return { error: 'cursor and offset are mutually exclusive', code: 'BAD_PARAM', param: 'offset' }
  }
  const decoded = decodeV2Cursor(raw)
  if (!decoded) return { error: 'invalid cursor', code: 'BAD_PARAM', param: 'cursor' }
  const sort = searchParams.get('sort') ?? 'latest'
  if (decoded.sort !== sort) {
    return { error: 'cursor was issued for a different sort', code: 'BAD_PARAM', param: 'sort', cursorSort: decoded.sort }
  }
  return null
}

/**
 * story → 四栏终端大类（`hk`/`ax`/`cn`/`commodity`；`null` = 不属于任一大类）。
 *
 * ⚠ 本函数于 （.5-a）**只加了 `export` 一个关键词**：`GET /api/feed` 的
 * anchor 形状带 `category` 字段，`server/index.mjs` 需要**同一个**判定。**函数体逐字节未改、
 * 既有端点行为零变化**（`handleV2` 的三处调用点照旧）。导出的意义与 `state-etag.mjs` 抽叶子
 * 模块同源（审计 「测试 import 同一个函数」）：**同一语义只允许一个实现**——若在
 * `index.mjs` 里另抄一份后缀映射，日后改这里而那边不动就是页面上的错数字。
 */
export function categoryOfStory(story) {
  if (story && story.id && story.id.startsWith('commodity-')) return 'commodity'
  const t = story?.tickers?.[0] ?? ''
  if (/\.HK$/i.test(t)) return 'hk'
  if (/\.AX$/i.test(t)) return 'ax'
  if (/\.(SS|SZ)$/i.test(t)) return 'cn'
  return null
}

/**
 * 分档计数（hk/ax/cn/commodity/watch）——**全站真值**：入参须是完整 stories 集合，
 * 结果不受任何 filter（kind/category/q）与 limit/offset 切片影响。
 *
 * 单一实现，三处共用（口径分叉会直接变成页面上的错数字）：
 *   · `/api/v2/meta` 的 `categories`（取四键，历史形状不含 watch）
 *   · `/api/v2/terminal/*` 的 `counts`
 * · `/api/v2/stories` 的 `counts`（增：四栏终端 watch 路由此前用客户端
 *     字面量 `counts: {}` 顶替 → `countsOverride ?? derived` 里 `{}` 是真值 → hk/ax/cn
 *     三类计数恒 0，而真值 151/100/306）
 *
 * `watch` 恒 0：自选清单是账号内客户端状态，服务端无账号上下文
 * （见 `/api/v2/terminal/watch` 的 400 WATCH_NOT_SERVER_SIDE）——不发明数字。
 */
function categoryCounts(stories) {
  const counts = { hk: 0, ax: 0, cn: 0, commodity: 0, watch: 0 }
  for (const s of stories) {
    const c = categoryOfStory(s)
    if (c && counts[c] != null) counts[c]++
  }
  return counts
}

function storySummary(story, { includeEvents = false, lean = false } = {}) {
  const events = Array.isArray(story.events) ? story.events : []
  const latest = events.length ? events[events.length - 1] : null
  const pending = []
  const forecast = story.forecast
  if (forecast?.events) pending.push(...forecast.events)
  const out = {
    id: story.id,
    kind: storyKindOf(story),
    title: story.title,
    dek: story.dek ?? '',
    status: story.status,
    urgency: story.urgency,
    tags: story.tags ?? [],
    tickers: isMacro() ? [] : (story.tickers ?? []),
    query: story.query,
    queryEn: story.queryEn,
    marketPrimary: story.marketPrimary ?? false,
    pinned: story.pinned ?? false,
    startedAt: story.startedAt,
    imageUrl: story.imageUrl,
    location: story.location,
    category: categoryOfStory(story),
    eventTotal: story.eventTotal ?? events.length,
    latestEventDate: latest?.date ?? null,
    lastRefreshed: story.lastRefreshed,
    nextRefreshIn: story.nextRefreshIn,
    pendingForecastCount: pending.length,
    hasAnalysis: Boolean(story.analysis),
    updatedByAgent: story.updatedByAgent,
  }
  if (includeEvents) out.events = events
  // `lean`（列表投影）省略三个重字段 —— `forecast`/`analysis`/`record`。
  // 实测 `hk limit=500` 默认 4,608,942B（每项 ~24KB）；列表不需要它们，详情由
  // `/api/v2/stories/:id` 另取（V2Page 实测确有此请求）。默认行为不变 ⇒ 零回归。
  if (!lean) {
    if (story.forecast) out.forecast = story.forecast
    if (story.forecastGatedAt) out.forecastGatedAt = story.forecastGatedAt
    if (story.analysis) out.analysis = story.analysis
    if (story.record) out.record = story.record
  }
  if (story.eventsTruncated) out.eventsTruncated = true
  return out
}

function storyMatchesQuery(story, q) {
  if (!q) return true
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  const hay = [
    story.title,
    story.dek,
    ...(story.tickers ?? []),
    ...(story.tags ?? []),
  ].join(' ').toLowerCase()
  return hay.includes(needle)
}


/**
 * GET /api/v2/stories — 专题/个股/商品列表（kind×category×q 过滤 + 排序 + 分页）。
 *
 * 契约（口径与切片，显式化）：
 *  · `total` = **当前筛选（kind×category×q）下的全量条数**，与 limit/offset 切片无关；
 *  · `nextOffset` 非 null = 还有下一页（切片披露，翻页三件套 offset/limit/nextOffset 自洽）；
 *  · `counts` = **全站真值分档计数** {hk,ax,cn,commodity,watch}，与本次筛选/切片无关
 *    （同 `/api/v2/terminal/*` 的 counts，同 `categoryCounts`）。**注意与
 *    `/api/v2/forecasts` 的 counts（五键预测口径）同名不同口径**。
 *
 * ⚠ items.length ≠ 全量：`limit` 有上限（1000）且默认 50，**调用方不得把切片长当全量**
 * ——旧缺陷：V2MarketsPage / V2TerminalFull(watch) 都只取 limit=500 且
 * 忽略 total/nextOffset，全站 554 只个股被切掉尾部 54 只（**全是 .AX**，sort=latest 下
 * 澳股排在尾部），其中 40 只有待验证涨跌预测 → 行整片不渲染、零提示；自选清单里同批澳股
 * 也一并消失。取全 = 按 nextOffset 翻页（或单次 limit≥total，见 total 对账）。
 */
function listStories(url) {
  const state = readStateFileCached()
  const stories = state.stories ?? []
  const kind = url.searchParams.get('kind') ?? ''
  const category = url.searchParams.get('category') ?? ''
  const q = url.searchParams.get('q') ?? ''
  const sort = url.searchParams.get('sort') ?? 'latest'
  const offset = num(url.searchParams.get('offset'), 0, 0, 1_000_000)
  const limit = num(url.searchParams.get('limit'), 50, 1, 1000)

  let items = stories.filter((s) => {
    if (kind && storyKindOf(s) !== kind) return false
    if (category) {
      if (category === 'commodity') {
        if (!s.id.startsWith('commodity-')) return false
      } else if (categoryOfStory(s) !== category) return false
    }
    return storyMatchesQuery(s, q)
  })

  const cursorRaw = url.searchParams.get('cursor')
  const cursor = cursorRaw ? decodeV2Cursor(cursorRaw) : null
  const sortable = STORY_SORTS.includes(sort)
  if (sortable) {
    // 全序排序（主键 + id 次级键；与游标 seek 用**同一个**比较函数，口径不可能漂移）。
    items = [...items].sort((a, b) => compareV2Keys(sort, cursorKeyOf(sort, a), cursorKeyOf(sort, b)))
  }

  const total = items.length
  // 游标 = 从「严格在游标之后」的开始；无游标 = 既有 offset 语义。
  // 响应里的 `offset` 恒为**本次实际跳过的条数**（两条路径同一口径，不造新字段）。
  let start = offset
  if (cursor) {
    start = 0
    while (start < total && compareV2Keys(sort, cursorKeyOf(sort, items[start]), cursor.key) <= 0) start++
  }
  // 列表投影（同族）：`?fields=lean` 省略 forecast/analysis/record。
  // 实测 `/api/v2/stories?limit=1000` 默认 **14,487,637B**（`/v2/markets` 与完整终端都用 limit=1000）。
  // 仅**确认不读这些字段**的调用方才开：`/v2/markets` 已开（grep .forecast/.analysis/.record = 0）；
  // `V2TerminalFull` **仍用默认**（它从列表项读 forecast/analysis/record，各 1–2 处）⇒ 它的 14.5MB 另修。
  const page = items.slice(start, start + limit).map((s) => storySummary(s, { lean: url.searchParams.get('fields') === 'lean' }))
  const end = start + page.length
  return {
    items: page,
    total,
    counts: categoryCounts(stories),
    // 排序口径随包下发（与 /api/v2/forecasts 的 `sort` 同惯例）：客户端据此做游标一致性断言。
    sort,
    offset: start,
    limit,
    nextOffset: end < total ? end : null,
    // keyset 游标：只在「还有下一页 + 有可排序键」时给；`nextOffset` 保持既有语义双轨并存。
    nextCursor: end < total && page.length && sortable ? encodeV2Cursor(sort, cursorKeyOf(sort, items[end - 1])) : null,
  }
}

function getStory(id, url) {
  const state = readStateFileCached()
  const story = (state.stories ?? []).find((s) => s.id === id)
  if (!story) return null
  const includeEvents = url.searchParams.get('include') === 'events'
  return storySummary(story, { includeEvents })
}

function listStoryEvents(id, url) {
  const full = storyEventsFull(nodeDb(), id)
  if (!full) return null
  const events = full.events ?? []
  const offset = num(url.searchParams.get('offset'), 0, 0, 1_000_000)
  const limit = num(url.searchParams.get('limit'), 50, 1, 100)
  const total = events.length
  return {
    id,
    total,
    offset,
    limit,
    nextOffset: offset + Math.min(limit, total - offset) < total ? offset + limit : null,
    items: events.slice(offset, offset + limit),
  }
}

function search(q, url) {
  const needle = String(q ?? '').trim().toLowerCase()
  const limit = num(url.searchParams.get('limit'), 20, 1, 100)
  const offset = num(url.searchParams.get('offset'), 0, 0, 1_000_000)
  if (!needle) return { items: [], collected: 0 }
  const state = readStateFileCached()
  const macro = isMacro()
  const stories = (state.stories ?? []).filter((s) => !(macro && isHiddenStoryId(s.id)))
  const ranked = []
  const eventMatches = new Map()
  const recencyBoost = (date) => {
    const ts = Date.parse(String(date ?? ''))
    if (!Number.isFinite(ts)) return 0
    const ageDays = Math.max(0, (Date.now() - ts) / 86400_000)
    return Math.max(0, 24 - Math.log10(ageDays + 1) * 12)
  }
  for (const s of stories) {
    const title = String(s.title ?? '').toLowerCase()
    const queryText = `${s.query ?? ''} ${s.queryEn ?? ''}`.toLowerCase()
    const inTitle = title.includes(needle)
    const inQuery = queryText.includes(needle)
    const inTags = (s.tags ?? []).some((t) => String(t).toLowerCase().includes(needle))
    const inTicker = !macro && (s.tickers ?? []).some((t) => String(t).toLowerCase().includes(needle))
    if (inTitle || inQuery || inTags || inTicker) {
      const latest = s.latestEventDate ?? s.events?.[s.events.length - 1]?.date ?? s.startedAt
      ranked.push({
        score: (inTitle ? 180 : 0) + (inQuery ? 140 : 0) + (inTags ? 100 : 0) + (inTicker ? 80 : 0) + recencyBoost(latest),
        date: String(latest ?? ''),
        item: { type: 'story', ...storySummary(s) },
      })
    }
    for (const ev of s.events ?? []) {
      const titleHit = String(ev.title ?? '').toLowerCase().includes(needle)
      const summaryHit = String(ev.summary ?? '').toLowerCase().includes(needle)
      if (!titleHit && !summaryHit) continue
      const candidate = {
        score: (titleHit ? 90 : 45) + recencyBoost(ev.date),
        date: String(ev.date ?? ''),
        item: {
          type: 'event', id: ev.id, storyId: s.id, storyTitle: s.title,
          date: ev.date, title: ev.title, summary: ev.summary ?? '',
          tickers: macro ? [] : (ev.tickers ?? []),
        },
      }
      const previous = eventMatches.get(ev.id)
      if (!previous || candidate.score > previous.score) eventMatches.set(ev.id, candidate)
    }
  }
  ranked.push(...eventMatches.values())
  ranked.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || String(a.item.id).localeCompare(String(b.item.id)))
  const out = ranked.map((r) => r.item)
  const page = out.slice(offset, offset + limit)
  return {
    items: page,
    collected: out.length,
    offset,
    limit,
    nextOffset: offset + page.length < out.length ? offset + page.length : null,
    truncated: offset + page.length < out.length,
  }
}

/** 枚举参数白名单（值域单点声明，400 载荷与文档共用）。 */
const FORECAST_KINDS = ['event']
const FORECAST_STATUSES = ['pending', 'graded']

/** 排序口径 id（响应里随包下发，前端可据此写文案/断言，不必猜顺序）。 */
const FORECAST_SORT = 'activity_desc'

/**
 * kind/status 枚举校验：拼错的值（如 `kind=events`）此前会**静默回空集**——HTTP 200、
 * total=0、页面「当前筛选下暂无预测记录」，与「确实没有数据」不可区分（假空态家族，
 * 同族）。现在显式 400，把「参数写错」与「没有数据」分开。
 * 返回 null = 合法。
 */
function forecastParamError(searchParams) {
  for (const [name, allowed] of [['kind', FORECAST_KINDS], ['status', FORECAST_STATUSES]]) {
    const v = (searchParams.get(name) ?? '').trim()
    if (v && !allowed.includes(v)) return { error: `invalid ${name}`, code: 'BAD_PARAM', param: name, allowed, got: v }
  }
  return null
}

/**
 * 行级排序键 = 「最近活动时间」：已裁决行取 `verdict.gradedAt`，否则生成时间
 * （event: `created`）。恒非空（forecast_events.created_at 是 NOT NULL 列，
 * 实库 0 行空值；事件行另有 date 兜底）→ 不存在「整类行同键塌陷」。
 */
function forecastActivityAt(item) {
  const gradedAt = item.verdict?.gradedAt
  if (gradedAt) return String(gradedAt)
  return String(item.created ?? '')
}

function compareForecasts(a, b) {
  const ka = forecastActivityAt(a)
  const kb = forecastActivityAt(b)
  if (ka !== kb) return kb.localeCompare(ka)
  return String(a.storyId ?? '').localeCompare(String(b.storyId ?? ''))
}

/**
 * GET /api/v2/forecasts — 预测账本（事件预测 + 涨跌预测 × 待验证 + 已复盘）。
 *
 * 契约（DOM实测「事件预测」页签假空态）：
 *  · `kind=event|price`、`status=pending|graded` **服务端过滤**（白名单校验见上）；两者可组合。
 *  · `total` = **当前筛选（kind×status 组合）下的全量条数**：与 items 同源、与 limit/offset
 *    切片无关（旧实现同此语义，但页面把它当「全站共 N 条」展示 → 与「当前筛选 X 条」不可比）。
 *  · `counts` = **全站真实条数**（不受本次请求的 kind/status 影响），按五个页签口径：
 *    { all, event, price, pending, graded }——前端页签计数与「全站共 N 条」一律取真值，
 *    不再用切片后的 items.length 冒充（旧页面「当前筛选 0 条 · 全站共 1678 条」两个数都不可信）。
 *  · `sort` = 排序口径 id；`nextOffset` 非 null = 还有下一页（切片披露）。
 *  · 口径边界（与客户端同源）：population = 服务端 state 视图（在案行 + 已裁决行，含被替换
 *    已裁决行）；**不含**被替换且未裁决的行（不进账本）与复核移除档案行（pred_type=review_remove）。
 *
 * 排序（FORECAST_SORT='activity_desc'，最近活动在前）——旧实现为什么崩：
 *  只有 `at`）→ 空串恒排最前 → 906 条涨跌行整类聚在头部；且次级键 `created` 涨跌行同样没有
 *  → 比较器恒返回 0。QA 实测 `?limit=300` 第 1 页 300/300 全是涨跌行，「事件预测」页签 0 条
 *  → 页面「当前筛选下暂无预测记录」，而全站事件预测真实 773 条。
 *  为什么新键不会引入新的塌陷：① 两种 kind 的键都恒非空（理由见 forecastActivityAt）；
 * ② **目标日不是排序键**——事件行 `date` 是「预计发生日」，日历事实可远在未来（
 *  这类），与涨跌行的生成时间混排会把未来行整类顶到头部（实盘试算：第一页 300/300 全是
 *  事件行、涨跌行被整类挤出——另一种塌陷），生成/裁决时间恒 ≤ 现在、跨 kind 可比；
 *  ③ 倒序与 V1 账本同口径（ForecastLedger.collectSeals 的 at = gradedAt ?? 生成/目标时间，
 *  同样倒序）——同类数据全站同一表现。
 *  注：裁决是新近批量发生的事件（如某日存量回溯裁决一批），头部可能由刚裁决的行占多数——
 *  那是真实活动分布（数据面），不是结构性塌陷（每个 kind 内部键严格单调）。
 */
function listForecasts(url) {
  const state = readStateFileCached()
  const kind = (url.searchParams.get('kind') ?? '').trim()
  const status = (url.searchParams.get('status') ?? '').trim()
  const limit = num(url.searchParams.get('limit'), 100, 1, 500)
  const offset = num(url.searchParams.get('offset'), 0, 0, 1_000_000)
  const rows = []
  for (const story of state.stories ?? []) {
    const f = story.forecast
    if (!f) continue
    const pendingEvents = (f.events ?? []).map((e) => ({ ...e, storyId: story.id, storyTitle: story.title, kind: 'event' }))
    const gradedEvents = (f.graded ?? []).map((e) => ({ ...e, storyId: story.id, storyTitle: story.title, kind: 'event' }))
    rows.push(...pendingEvents, ...gradedEvents)
  }
  // counts 在过滤前统计 = 全站真值。
  const counts = { all: rows.length, event: 0, pending: 0, graded: 0 }
  for (const r of rows) {
    counts.event++
    if (r.verdict) counts.graded++
    else counts.pending++
  }
  const filtered = rows.filter((r) => {
    if (kind && r.kind !== kind) return false
    if (status === 'pending') return !r.verdict
    if (status === 'graded') return Boolean(r.verdict)
    return true
  })
  filtered.sort(compareForecasts)
  const total = filtered.length
  return {
    items: filtered.slice(offset, offset + limit),
    total,
    offset,
    limit,
    counts,
    sort: FORECAST_SORT,
    nextOffset: offset + Math.min(limit, total - offset) < total ? offset + limit : null,
  }
}

/**
 * GET /api/v2/terminal/:category — 四栏终端单大类列表（hk/ax/cn/commodity）。
 *
 * 契约：
 *  · `total` = **当前 category 筛选下的全量条数**（与 limit/offset 切片无关）；
 *    `nextOffset` 非 null = 还有下一页。
 *  · `counts` = **全站真值分档计数**（与本次 category 无关，与 /api/v2/stories 的 counts
 *    同源）——左栏四个大类计数一律取它，**不得用 items.length 或前端 derived 计数冒充**
 * （切片冒充真值 = `/v2/forecasts` 与 `/v2/terminal/watch`
 *    两次计数事故的同一根因）。
 *  · `category='watch'` 恒 400（WATCH_NOT_SERVER_SIDE）：自选是账号内客户端状态，
 *    客户端自行拉 all-stocks 后本地过滤——服务端不发明「全宇宙」当自选（见路由处注释）。
 */
function terminal(category, url) {
  const state = readStateFileCached()
  const stories = state.stories ?? []
  // counts = 全站真值（过滤前统计），与 V2Page/V2TerminalFull 的左栏计数同源。
  const counts = categoryCounts(stories)
  const all = []
  for (const s of stories) {
    const c = categoryOfStory(s)
    if (category && c !== category) continue
    if (category === 'commodity' && !s.id.startsWith('commodity-')) continue
    // 终端列表默认投影每项 ~24KB（limit=500 实测 4.6MB）——列表不需要
    // `forecast`/`analysis`/`record` 三个重字段（详情由 /api/v2/stories/:id 另取）。
    // **默认行为不变**（零回归），仅当显式 `?fields=lean` 时省略；客户端 V2Page 已改为显式请求。
    all.push(storySummary(s, { lean: url.searchParams.get('fields') === 'lean' }))
  }
  all.sort((a, b) => String(a.tickers?.[0] ?? a.title).localeCompare(String(b.tickers?.[0] ?? b.title)))
  const offset = num(url?.searchParams?.get('offset'), 0, 0, 1_000_000)
  const limit = num(url?.searchParams?.get('limit'), 100, 1, 500)
  const total = all.length
  const items = all.slice(offset, offset + limit)
  return {
    category: category || null,
    counts,
    total,
    offset,
    limit,
    nextOffset: offset + items.length < total ? offset + items.length : null,
    items,
  }
}

function meta() {
  const state = readStateFileCached()
  const stories = state.stories ?? []
  // categories 与 terminal/stories 的 counts 同源同算法（categoryCounts），只取四键
  // ——保持本端点的历史形状（不含 watch；watch 无服务端账号上下文）。
  const counts = categoryCounts(stories)
  // macro：stocks=0；个股四类（hk/ax/cn/commodity）不再下发
  // ——宏观形态没有终端四栏，返回空对象比返回一堆 0 更诚实（前端据此判断"无分类"）。
  const macro = isMacro()
  const categories = macro ? {} : { hk: counts.hk, ax: counts.ax, cn: counts.cn, commodity: counts.commodity }
  let stocks = 0
  let topics = 0
  for (const s of stories) {
    if (storyKindOf(s) === 'stock') stocks++; else topics++
  }
  return {
    savedAt: state.savedAt,
    stories: stories.length,
    stocks: macro ? 0 : stocks,
    topics,
    sources: (state.sources ?? []).length,
    categories,
    // 写面能力位（additive）：前端运行时据此切流/回退，服务器 env 一键改，
    // 无需重建前端。enabled=false（默认）= 写端点 503、前端继续走旧 POST /api/state。
    writeFace: writeFaceCapability(),
    ...(macro ? { productMode: PRODUCT_MODE } : {}),
  }
}


// ── GET /api/v2/changes?since=<cursor>（后端先行）──────────────
// 依据：
// 「新增 GET /api/v2/changes?since=<cursor>（或 SSE delta），客户端规范化 store，轮询只拉变更」。
// 本次按「做不完就只交付后端端点+文档，不改前端」只交付后端：消费方接入前本端点无任何调用方
// （additive，零回归）。前端轮询留待 Phase 2 后续窗口。
//
// 口径（可机检）：
//   · 变更水位 = 该 story 的**最大写入时间**，取下列信号的最大值（缺任一会漏变更）：
//       ① stories/entities.updated_at —— 写路径每次 upsert 必 touch；
//       ② stories/entities.last_refreshed_ms —— sweep/预测管线的刷新时间（毫秒时间戳）；
//       ③ forecast_events.updated_at —— 预测生成/裁决（不进 stories.forecast JSON 的独立表）；
//       ④ story_events.added_at / events.updated_at —— 新事件入库与事件富化。
//   · 游标 = base64url(JSON `{v, at: ISO 水位, id: 同刻次级键}`)，不透明；
//     排序 = **(updatedAt 升序, id 升序)** —— 增量同步语义（客户端从旧到新追平），
//     与列表端点的展示序（降序）**刻意相反**，两个游标不得混用。
//   · `since` 缺省 = **基线调用**：只回当前水位游标 + 空 items（客户端先取基线，之后按游标轮询）。
//   · **删除不可发现**（库内无 story 墓碑）：客户端必须保留低频全量重同步兜底；本端点不假装是
//     完整同步通道（否则删掉的专题会在客户端永久残留 = 假数据）。
//   · macro 形态只报专题（个股整类不下发），8 个隐藏 IDX 不报；full 形态加报 tracked 个股。
//   · limit 默认 50、上限 500；`hasMore=true` 时客户端用返回的 `cursor` 继续追平，直到 false。
const CHANGES_CURSOR_VERSION = 1
const CHANGES_DEFAULT_LIMIT = 50
const CHANGES_MAX_LIMIT = 500

/** 任意时间戳表示（ISO 字符串 / 毫秒数）→ 毫秒；不可解析/null → null。 */
function toEpochMs(v) {
  if (v == null || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : null
}
function encodeChangesCursor(atIso, id) {
  return Buffer.from(JSON.stringify({ v: CHANGES_CURSOR_VERSION, at: atIso, id })).toString('base64url')
}
function decodeChangesCursor(raw) {
  try {
    const o = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'))
    if (!o || o.v !== CHANGES_CURSOR_VERSION) return null
    if (typeof o.at !== 'string' || !Number.isFinite(Date.parse(o.at))) return null
    if (typeof o.id !== 'string') return null
    return { at: new Date(Date.parse(o.at)).toISOString(), id: o.id }
  } catch {
    return null
  }
}
/** 非法 `since`/`limit` 显式 400（游标坏掉若静默回基线，客户端会以为"没有变更"= 假空）。 */
function changesParamError(searchParams) {
  const raw = searchParams.get('since')
  if (raw != null && raw !== '' && !decodeChangesCursor(raw)) {
    return { error: 'invalid since cursor', code: 'BAD_PARAM', param: 'since' }
  }
  const limitRaw = searchParams.get('limit')
  if (limitRaw != null && limitRaw !== '') {
    const n = Number(limitRaw)
    if (!Number.isFinite(n) || n < 1) {
      return { error: 'invalid limit', code: 'BAD_PARAM', param: 'limit', min: 1, max: CHANGES_MAX_LIMIT }
    }
  }
  return null
}

/** 集合式 SQL 一次算好每个 story 的变更水位（固定 2~4 条 SQL，不做逐 story 子查询）。 */
function collectStoryChangeRows(db, macro) {
  const topics = db.prepare(`
    WITH se AS (
      SELECT se2.story_id AS id,
             MAX(COALESCE(e.updated_at, se2.added_at)) AS at,
             COUNT(*) AS n
      FROM story_events se2 LEFT JOIN events e ON e.id = se2.event_id
      GROUP BY se2.story_id
    ), fc AS (
      SELECT story_id AS id, MAX(updated_at) AS at FROM forecast_events GROUP BY story_id
    )
    SELECT s.id, s.title, s.dek, s.status, s.urgency, s.last_refreshed_ms, s.updated_at,
           se.at AS eventAt, COALESCE(se.n, 0) AS eventCount, fc.at AS forecastAt
    FROM stories s
    LEFT JOIN se ON se.id = s.id
    LEFT JOIN fc ON fc.id = s.id
    WHERE s.kind = 'topic'`).all()
  const rows = []
  for (const r of topics) {
    if (macro && isHiddenStoryId(r.id)) continue
    rows.push({
      id: r.id, kind: 'topic', title: r.title, dek: r.dek ?? '',
      status: r.status, urgency: Number(r.urgency ?? 3),
      eventCount: Number(r.eventCount ?? 0),
      atMs: Math.max(
        toEpochMs(r.updated_at) ?? 0,
        toEpochMs(r.last_refreshed_ms) ?? 0,
        toEpochMs(r.eventAt) ?? 0,
        toEpochMs(r.forecastAt) ?? 0,
      ),
    })
  }
  if (macro) return rows
  // full 形态：tracked 个股（story id 与 assembleState 的 stockStoryId 同一规则）。
  // ⚠ forecast_events.story_id 对个股是 `stock-xxx`（不是 ticker），不能在 SQL JOIN 里直接对
  //   `en.ticker` 匹配（且 `stockStoryId` 是 JS 函数、SQLite 不可见）⇒ 先取一张 max 映射表，再在 JS 里按键取。
  const forecastMax = new Map(
    db.prepare(`SELECT story_id AS id, MAX(updated_at) AS at FROM forecast_events GROUP BY story_id`)
      .all().map((r) => [r.id, r.at]),
  )
  const stocks = db.prepare(`
    WITH ev AS (
      SELECT ee.entity_ref AS id,
             MAX(e.updated_at) AS at,
             COUNT(*) AS n
      FROM event_entities ee LEFT JOIN events e ON e.id = ee.event_id
      GROUP BY ee.entity_ref
    )
    SELECT en.ref, en.ticker, en.name, en.name_zh, en.status, en.urgency,
           en.last_refreshed_ms, en.updated_at,
           ev.at AS eventAt, COALESCE(ev.n, 0) AS eventCount
    FROM entities en
    LEFT JOIN ev ON ev.id = en.ref
    WHERE en.type = 'company' AND en.tracked = 1 AND en.ticker IS NOT NULL`).all()
  for (const r of stocks) {
    const id = stockStoryId(r.ticker)
    rows.push({
      id, kind: 'stock',
      title: `${r.name_zh || r.name || r.ticker}（${r.ticker}）个股动态`, dek: '',
      status: r.status, urgency: Number(r.urgency ?? 3),
      eventCount: Number(r.eventCount ?? 0),
      atMs: Math.max(
        toEpochMs(r.updated_at) ?? 0,
        toEpochMs(r.last_refreshed_ms) ?? 0,
        toEpochMs(r.eventAt) ?? 0,
        toEpochMs(forecastMax.get(id)) ?? 0,
      ),
    })
  }
  return rows
}

/**
 * `GET /api/v2/changes?since=<cursor>&limit=` —— 增量变更流（后端）。
 * 返回：`{ since, cursor, limit, total, hasMore, items: [{id,kind,title,dek,status,urgency,
 * updatedAt,eventCount}] }`。
 */
function listChanges(url) {
  const sinceRaw = url.searchParams.get('since')
  const since = sinceRaw ? decodeChangesCursor(sinceRaw) : null
  const limit = num(url.searchParams.get('limit'), CHANGES_DEFAULT_LIMIT, 1, CHANGES_MAX_LIMIT)
  const rows = collectStoryChangeRows(nodeDb(), isMacro())
  // 基线 = 当前最大水位（含本轮已发生的全部写入）→ 之后只看严格更新的变更。
  const watermarkMs = rows.reduce((m, r) => Math.max(m, r.atMs), 0)
  if (!since) {
    const at = watermarkMs > 0 ? new Date(watermarkMs).toISOString() : new Date().toISOString()
    return { since: null, cursor: encodeChangesCursor(at, ''), limit, total: 0, hasMore: false, items: [] }
  }
  const sinceMs = Date.parse(since.at)
  // 严格「晚于水位」的变更；同毫秒的行用 id 次级键续传。⚠ `id === ''` = 基线游标
  // （`since` 缺省调用返回的水位）——它表示「水位及之前的行客户端都已有」，故同毫秒行
  // 一律不报，否则基线之后的第一次轮询会把整批同时间戳行误报成"全部变更"（实测 222 条）。
  const changed = rows
    .filter((r) => r.atMs > sinceMs || (since.id !== '' && r.atMs === sinceMs && r.id > since.id))
    .sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id))
  const page = changed.slice(0, limit)
  const last = page[page.length - 1]
  // 游标推进规则：有下一页→最后一项的 (at,id)（客户端继续追平）；本页取尽→水位=最后一项
  // （即本轮最大变化时间）；**零变更→原样返回入参游标**（ETag 因此稳定，轮询可拿 304）。
  const cursor = last
    ? encodeChangesCursor(new Date(last.atMs).toISOString(), last.id)
    : encodeChangesCursor(since.at, since.id)
  return {
    since: sinceRaw,
    cursor,
    limit,
    total: changed.length,
    hasMore: changed.length > page.length,
    items: page.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.title,
      dek: r.dek,
      status: r.status,
      urgency: r.urgency,
      updatedAt: new Date(r.atMs).toISOString(),
      eventCount: r.eventCount,
    })),
  }
}

/** Return true if this request was handled by v2. */
// ═══════════════════════════════════════════════════════════════════════════════
// 写面 –

// 端点契约（PATCH story / DELETE story / POST events / PATCH event /
// DELETE event link / POST merge / POST sources）、 写路径复用
// 幂等/冲突/乱序、 回退开关；已导出 buildWriteStmts/writeEventRow 等。
//
// 硬约束（本段代码逐条对应）：
//   · **默认关闭**：`BLUE_LINE_V2_WRITE`（兼容读取计划书原名 `BLUE_LINE_WRITE_FACE`），
//     只有显式 1/true/on 才开启。关闭时写端点 503 WRITE_FACE_DISABLED，运行期行为与改造前
//     完全一致（`/api/v2/meta.writeFace.enabled=false` 供前端回落旧 POST）。
//   · 与 index.mjs 的 `adminOk` **同语义**（本文件独立实现，不改 index.mjs）：ADMIN_TOKEN
//     为空时仅 `BLUE_LINE_DEV_MODE=1` 放行；否则比对 `x-admin-token`。未授权不读 body。
//   · **不调用 assembleState()/readStateFile()**：写路径只走 db/access.mjs 的定向
//     helper（点查/单行 UPDATE/单资源 upsert）；成功后 invalidateStateCache + v2Publish。
//   · 事务 = SAVEPOINT（复用 persistState 的 hadTx/ROLLBACK/RELEASE 收尾范式）；busy →
//     503 DB_BUSY + retryAfterMs（客户端按既有机制重试）。
// · 数据红线：不删除 events/sources 行；只删 stories 行（story_events CASCADE）
// stock-* 只 tracked=0；只解链；只增不覆盖。
// ═══════════════════════════════════════════════════════════════════════════════

const WRITE_FACE_VERSION = 1
/** 单端点请求体上限（计划：远低于全局 16/20MB 放行线；超限 413）。 */
const WRITE_BODY_LIMITS = Object.freeze({
  storyPatch: 64 * 1024,
  eventsAdd: 512 * 1024,
  eventPatch: 64 * 1024,
  merge: 1536 * 1024,
  sources: 64 * 1024,
})
const WRITE_COUNTS = Object.freeze({ eventsPerRequest: 200, sourcesPerRequest: 50, mergeDropMax: 20, mergeEventsMax: 2000 })
const STORY_STATUSES = Object.freeze(['active', 'breaking', 'closed'])
/** 事件 patch 白名单。未知键 = 400，不静默忽略（防客户端以为改了实际没改）。 */
const EVENT_PATCH_KEYS = Object.freeze([
  'title', 'summary', 'date', 'major', 'imageUrl', 'location',
  'tags', 'tickers', 'keywords', 'sourceQuote', 'quantities', 'sources',
])
const LIVE_SOURCE_ID_RE = /^live:[a-z0-9][a-z0-9-]{0,39}$/

/**
 * 写面开关（运行期读 env，不缓存 ⇒ 改 env 无需重启进程即可回退/开启，回滚演练友好）。
 * 默认 0 = 关闭 = 不改变现状。接受 1/true/on（大小写不敏感）。
 */
function writeFaceFlag() {
  const raw = process.env.BLUE_LINE_V2_WRITE ?? process.env.BLUE_LINE_WRITE_FACE ?? '0'
  const v = String(raw).trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'on'
}
/** 旧 merge 开关（供前端显示/排障；停用窗口才置 0，本次不改 POST /api/state 行为）。 */
function legacyMergeFlag() {
  return String(process.env.BLUE_LINE_STATE_LEGACY_MERGE ?? '1').trim() !== '0'
}
function writeFaceCapability() {
  return { enabled: writeFaceFlag(), legacyMerge: legacyMergeFlag(), version: WRITE_FACE_VERSION }
}
/** 与 index.mjs `adminOk` 同语义（见函数头注释；ADMIN_TOKEN 运行期读 env 仅为测试可注入）。 */
function adminOkV2(req) {
  const token = process.env.ADMIN_TOKEN ?? ''
  if (!token) return process.env.BLUE_LINE_DEV_MODE === '1'
  return req.headers?.['x-admin-token'] === token
}

/** 写端点可预期错误（status < 500）：dispatch 统一转 `{ok:false, code, ...detail}`。 */
class WriteFaceError extends Error {
  constructor(status, code, detail = {}) {
    super(code)
    this.status = status
    this.code = code
    this.detail = detail
  }
}

/** 读 JSON 请求体（本文件自包含：/api/v2/* 在 index.mjs 的 readBody 之前分发；上限按端点）。 */
async function readWriteBody(req, maxBytes) {
  const declared = Number(req.headers?.['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new WriteFaceError(413, 'RESOURCE_BODY_TOO_LARGE', { maxBytes, got: declared })
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    bytes += buf.length
    if (bytes > maxBytes) throw new WriteFaceError(413, 'RESOURCE_BODY_TOO_LARGE', { maxBytes, got: bytes })
    chunks.push(buf)
  }
  if (!bytes) return {}
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new WriteFaceError(400, 'BAD_JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field: 'body', reason: 'must be a JSON object' })
  }
  return parsed
}

/** 单资源写事务：SAVEPOINT + 失败回滚（收尾范式与 persistState 一致）。 */
function runWriteTransaction(db, fn) {
  const hadTx = db.isTransaction === true
  db.exec('SAVEPOINT v2_write;')
  try {
    const out = fn()
    db.exec('RELEASE v2_write;')
    return out
  } catch (err) {
    try {
      db.exec('ROLLBACK TO v2_write;')
      db.exec('RELEASE v2_write;')
    } catch { /* 收尾本身失败不掩盖原始错误 */ }
    if (!hadTx) {
      try { db.exec('ROLLBACK;') } catch { /* 已不在事务内 */ }
    }
    throw err
  }
}

/**
 * 写后统一出口（计划的依赖注入替代实现：本次不改index.mjs，故在写面内部收口）：
 * invalidateStateCache（下一次读重建/ETag 更新）+ v2Publish('state.updated')（SSE 通知）+
 * drain 新实体回填队列（macro 只 drain 不入队，与 pipeline.persistStateWithBackfill 同口径；
 * full 模式动态 import market-sync 后 queueEntityBackfill，避免 v2-api 静态依赖市场模块）。
 */
async function afterWrite(route) {
  invalidateStateCache()
  v2Publish('state.updated', { mode: 'v2-write', route })
  const newTickers = takeNewEntityTickers()
  if (!newTickers.length) return
  if (isMacro()) {
    console.log(`[v2-write] macro mode: drained ${newTickers.length} new entity ticker(s) without enqueue`)
    return
  }
  try {
    const { queueEntityBackfill } = await import('../collect/market-sync.mjs')
    for (const t of newTickers) queueEntityBackfill(t)
  } catch (err) {
    console.warn(`[v2-write] new-entity backfill queue failed (non-fatal): ${err?.message ?? err}`)
  }
}

// ── 参数校验原语（全部抛 WriteFaceError(400)；（错误码见计划通用契约）──────────
function requirePlainObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'must be an object' })
  }
  return value
}
function requireStringField(value, field, { max = 500, min = 0 } = {}) {
  if (typeof value !== 'string') throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'must be a string' })
  const out = value.trim()
  if (out.length < min || out.length > max) throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: `length must be ${min}..${max}` })
  return out
}
function requireFiniteNumber(value, field, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: `must be a finite number in ${min}..${max}` })
  }
  return value
}
function requireBoolean(value, field) {
  if (typeof value !== 'boolean') throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'must be a boolean' })
  return value
}
function normalizeStringArray(value, field, { maxItems = 50, maxItemLength = 120 } = {}) {
  if (!Array.isArray(value)) throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'must be an array of strings' })
  if (value.length > maxItems) throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: `at most ${maxItems} items` })
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'items must be strings' })
    const s = item.trim()
    if (!s || s.length > maxItemLength) throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: `item length 1..${maxItemLength}` })
    if (!out.includes(s)) out.push(s)
  }
  return out
}
function decodePathSegment(raw, field) {
  let out
  try {
    out = decodeURIComponent(raw)
  } catch {
    throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'invalid percent-encoding' })
  }
  if (!out || out.length > 200) throw new WriteFaceError(400, 'BAD_PARAM', { field, reason: 'id length 1..200' })
  return out
}

// ── story patch白名单校验 + 幂等比较 ─────────────────────────────────────────
const STORY_PATCH_LIMITS = Object.freeze({
  title: 400, dek: 4000, status: 40, query: 400, queryEn: 400,
  imageUrl: 2048, startedAt: 64, updatedByAgent: 120,
})
function normalizeStoryPatch(input) {
  const out = {}
  for (const key of Object.keys(input)) {
    const value = input[key]
    switch (key) {
      case 'title':
        out.title = requireStringField(value, 'title', { max: STORY_PATCH_LIMITS.title, min: 1 })
        break
      case 'dek':
        out.dek = requireStringField(value, 'dek', { max: STORY_PATCH_LIMITS.dek })
        break
      case 'status': {
        const status = requireStringField(value, 'status', { max: STORY_PATCH_LIMITS.status, min: 1 })
        if (!STORY_STATUSES.includes(status)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'status', allowed: STORY_STATUSES })
        out.status = status
        break
      }
      case 'urgency': {
        const urgency = requireFiniteNumber(value, 'urgency', { min: 1, max: 5 })
        if (!Number.isInteger(urgency)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'urgency', reason: 'must be an integer 1..5' })
        out.urgency = urgency
        break
      }
      case 'pinned':
        out.pinned = requireBoolean(value, 'pinned')
        break
      case 'marketPrimary':
        out.marketPrimary = requireBoolean(value, 'marketPrimary')
        break
      case 'tags':
        out.tags = normalizeStringArray(value, 'tags', { maxItems: 50, maxItemLength: 120 })
        break
      case 'tickers':
        out.tickers = normalizeStringArray(value, 'tickers', { maxItems: 50, maxItemLength: 40 })
        break
      case 'query':
        out.query = value === null ? null : requireStringField(value, 'query', { max: STORY_PATCH_LIMITS.query })
        break
      case 'queryEn':
        out.queryEn = value === null ? null : requireStringField(value, 'queryEn', { max: STORY_PATCH_LIMITS.queryEn })
        break
      case 'imageUrl':
        out.imageUrl = value === null ? null : requireStringField(value, 'imageUrl', { max: STORY_PATCH_LIMITS.imageUrl })
        break
      case 'startedAt':
        out.startedAt = value === null ? null : requireStringField(value, 'startedAt', { max: STORY_PATCH_LIMITS.startedAt })
        break
      case 'lastRefreshed':
        out.lastRefreshed = requireFiniteNumber(value, 'lastRefreshed', { min: 0 })
        break
      case 'updatedByAgent':
        out.updatedByAgent = value === null ? null : requireStringField(value, 'updatedByAgent', { max: STORY_PATCH_LIMITS.updatedByAgent })
        break
      default:
        throw new WriteFaceError(400, 'BAD_PARAM', { field: `patch.${key}`, reason: 'not patchable', allowed: Object.keys(STORY_PATCH_COLUMNS) })
    }
  }
  return out
}
/** 幂等：patch 值与库内现值逐字段相同 ⇒ 不写（返回既有 updatedAt + unchanged:true）。 */
function storyPatchIsNoop(patch, row) {
  for (const [key, value] of Object.entries(patch)) {
    const column = STORY_PATCH_COLUMNS[key]
    const current = row[column]
    if (key === 'tags' || key === 'tickers') {
      let cur = []
      try { cur = JSON.parse(current ?? '[]') } catch { cur = null }
      if (JSON.stringify(cur) !== JSON.stringify(Array.isArray(value) ? value : [])) return false
      continue
    }
    if (key === 'pinned' || key === 'marketPrimary') {
      if (Boolean(current) !== value) return false
      continue
    }
    if ((current ?? null) !== (value ?? null)) return false
  }
  return true
}

// ── 事件入参校验（共用）────────────────────────────────────────────────
function normalizeEventInput(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { skipped: { index, reason: 'NOT_OBJECT' } }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id || id.length > 200) return { skipped: { index, reason: 'BAD_ID' } }
  const date = typeof raw.date === 'string' ? raw.date.trim() : ''
  if (!date || date.length > 64) return { skipped: { index, id, reason: 'BAD_DATE' } }
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (!title || title.length > 500) return { skipped: { index, id, reason: 'BAD_TITLE' } }
  const summary = typeof raw.summary === 'string' ? raw.summary : ''
  if (summary.length > 50000) return { skipped: { index, id, reason: 'BAD_SUMMARY' } }
  return { event: { ...raw, id, date, title, summary } }
}
function normalizeEventPatch(input) {
  const out = {}
  for (const key of Object.keys(input)) {
    const value = input[key]
    switch (key) {
      case 'title':
        out.title = requireStringField(value, 'title', { max: 500, min: 1 })
        break
      case 'summary':
        out.summary = requireStringField(value, 'summary', { max: 50000 })
        break
      case 'date':
        out.date = requireStringField(value, 'date', { max: 64, min: 1 })
        break
      case 'major':
        out.major = requireBoolean(value, 'major')
        break
      case 'imageUrl':
        out.imageUrl = value === null ? null : requireStringField(value, 'imageUrl', { max: 2048 })
        break
      case 'location': {
        if (value === null) { out.location = {}; break }
        const loc = requirePlainObject(value, 'location')
        const next = {}
        if (loc.lat != null) next.lat = requireFiniteNumber(loc.lat, 'location.lat', { min: -90, max: 90 })
        if (loc.lon != null) next.lon = requireFiniteNumber(loc.lon, 'location.lon', { min: -180, max: 180 })
        if (loc.place != null) next.place = requireStringField(loc.place, 'location.place', { max: 200 })
        out.location = next
        break
      }
      case 'tags':
        out.tags = normalizeStringArray(value, 'tags', { maxItems: 50, maxItemLength: 120 })
        break
      case 'tickers':
        out.tickers = normalizeStringArray(value, 'tickers', { maxItems: 50, maxItemLength: 40 })
        break
      case 'keywords':
        if (value !== null && typeof value !== 'object') throw new WriteFaceError(400, 'BAD_PARAM', { field: 'keywords', reason: 'must be an object/array or null' })
        out.keywords = value
        break
      case 'sourceQuote':
        out.sourceQuote = value === null ? null : requireStringField(value, 'sourceQuote', { max: 500 })
        break
      case 'quantities':
        if (value !== null && typeof value !== 'object') throw new WriteFaceError(400, 'BAD_PARAM', { field: 'quantities', reason: 'must be an object/array or null' })
        out.quantities = value
        break
      case 'sources': {
        if (!Array.isArray(value)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'sources', reason: 'must be an array' })
        if (value.length > 100) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'sources', reason: 'at most 100 items' })
        out.sources = value.map((item, i) => {
          const src = requirePlainObject(item, `sources[${i}]`)
          const id = requireStringField(src.id, `sources[${i}].id`, { max: 200, min: 1 })
          const url = src.url == null ? '' : requireStringField(src.url, `sources[${i}].url`, { max: 2048 })
          return { id, url }
        })
        break
      }
      default:
        throw new WriteFaceError(400, 'BAD_PARAM', { field: `patch.${key}`, reason: 'not patchable', allowed: EVENT_PATCH_KEYS })
    }
  }
  return out
}
/** 幂等：把「库内事件」与「patch 合并后事件」按可比投影比较（只比 patch 能改的面）。 */
function eventComparable(ev) {
  return JSON.stringify({
    title: ev.title ?? '',
    summary: ev.summary ?? '',
    date: ev.date ?? '',
    major: ev.major ? true : false,
    imageUrl: ev.imageUrl ?? null,
    location: { lat: ev.location?.lat ?? null, lon: ev.location?.lon ?? null, place: ev.location?.place ?? null },
    tags: Array.isArray(ev.tags) ? ev.tags : [],
    tickers: Array.isArray(ev.tickers) ? ev.tickers : [],
    keywords: ev.keywords ?? null,
    sourceQuote: ev.sourceQuote ?? null,
    quantities: ev.quantities ?? null,
    sources: Array.isArray(ev.sources) ? ev.sources.map((s) => ({ id: s.id, url: s.url ?? '' })) : [],
  })
}
function mergeEventPatch(existing, patch) {
  const ev = { ...existing }
  delete ev.updatedAt
  for (const key of Object.keys(patch)) {
    if (key === 'location') { ev.location = patch.location ?? {}; continue }
    if (key === 'sources') { ev.sources = patch.sources; ev.sourceIds = patch.sources.map((s) => s.id); continue }
    ev[key] = patch[key]
  }
  return ev
}

// ── 目标解析（topic story 行 / stock 实体视图）──────────────────────────────────
function resolveStoryTarget(db, storyId) {
  if (storyId.startsWith('stock-')) {
    const ref = entityRefByStoryId(db, storyId)
    return ref ? { kind: 'stock', id: storyId, ref } : null
  }
  const row = readStoryForWrite(db, storyId)
  return row ? { kind: 'topic', id: storyId, row } : null
}
function targetLinkIds(db, target) {
  const rows = target.kind === 'stock'
    ? db.prepare(`SELECT event_id FROM event_entities WHERE entity_ref=?`).all(target.ref)
    : db.prepare(`SELECT event_id FROM story_events WHERE story_id=?`).all(target.id)
  return new Set(rows.map((r) => r.event_id))
}
function linkTargetEvent(stmts, target, eventId, savedAt) {
  if (target.kind === 'stock') linkEventToEntity(stmts, target.ref, eventId, 'stock-sweep')
  else linkEventToStory(stmts, target.id, eventId, savedAt)
}
function targetHasLink(db, target, eventId) {
  const row = target.kind === 'stock'
    ? db.prepare(`SELECT 1 AS x FROM event_entities WHERE entity_ref=? AND event_id=?`).get(target.ref, eventId)
    : db.prepare(`SELECT 1 AS x FROM story_events WHERE story_id=? AND event_id=?`).get(target.id, eventId)
  return Boolean(row)
}

// ── : PATCH /api/v2/stories/:id ─────────────────────────────────────────────
async function w1PatchStory(req, res, storyIdRaw) {
  const id = decodePathSegment(storyIdRaw, 'id')
  if (id.startsWith('stock-')) {
    throw new WriteFaceError(400, 'BAD_PARAM', { reason: 'stock stories are entity views and are not patchable in P3', field: 'id' })
  }
  const body = await readWriteBody(req, WRITE_BODY_LIMITS.storyPatch)
  const patchInput = requirePlainObject(body.patch, 'patch')
  const keys = Object.keys(patchInput)
  if (!keys.length) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'patch', reason: 'empty patch' })
  const unknown = keys.filter((k) => !Object.prototype.hasOwnProperty.call(STORY_PATCH_COLUMNS, k))
  if (unknown.length) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field: 'patch', unknown, allowed: Object.keys(STORY_PATCH_COLUMNS) })
  }
  const patch = normalizeStoryPatch(patchInput)
  const db = nodeDb()
  const row = readStoryForWrite(db, id)
  if (!row) throw new WriteFaceError(404, 'STORY_NOT_FOUND', { id })
  if (body.expectedUpdatedAt != null) {
    if (typeof body.expectedUpdatedAt !== 'string' || body.expectedUpdatedAt !== String(row.updated_at)) {
      throw new WriteFaceError(409, 'STALE_STORY', { current: { updatedAt: row.updated_at, title: row.title } })
    }
  }
  if (storyPatchIsNoop(patch, row)) {
    return { ok: true, id, updatedAt: row.updated_at, unchanged: true }
  }
  const savedAt = new Date().toISOString()
  const changes = runWriteTransaction(db, () => {
    const n = patchStoryRow(db, id, patch, savedAt)
    touchStateSavedAt(db, savedAt)
    return n
  })
  if (!changes) throw new WriteFaceError(404, 'STORY_NOT_FOUND', { id })
  await afterWrite('stories.patch')
  return { ok: true, id, updatedAt: savedAt }
}

// ── : DELETE /api/v2/stories/:id ────────────────────────────────────────────
async function w2DeleteStory(req, res, storyIdRaw) {
  const id = decodePathSegment(storyIdRaw, 'id')
  const db = nodeDb()
  const savedAt = new Date().toISOString()
  if (id.startsWith('stock-')) {
    const ref = entityRefByStoryId(db, id)
    if (!ref) return { ok: true, id, kind: 'stock', removed: 0, unchanged: true }
    const removed = runWriteTransaction(db, () => {
      const n = untrackEntityByStoryId(db, id)
      touchStateSavedAt(db, savedAt)
      return n
    })
    if (removed) await afterWrite('stories.delete')
    return { ok: true, id, kind: 'stock', removed }
  }
  const row = readStoryForWrite(db, id)
  if (!row) return { ok: true, id, kind: null, removed: 0, unchanged: true }
  const removed = runWriteTransaction(db, () => {
    const stmts = buildWriteStmts(db)
    const n = deleteStoryRow(stmts, id)
    touchStateSavedAt(db, savedAt)
    return n
  })
  if (removed) await afterWrite('stories.delete')
  return { ok: true, id, kind: 'topic', removed }
}

// ── : POST /api/v2/stories/:id/events ───────────────────────────────────────
async function w3AddEvents(req, res, storyIdRaw) {
  const id = decodePathSegment(storyIdRaw, 'id')
  const body = await readWriteBody(req, WRITE_BODY_LIMITS.eventsAdd)
  if (!Array.isArray(body.events)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'events', reason: 'must be an array' })
  if (!body.events.length) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'events', reason: 'must not be empty' })
  if (body.events.length > WRITE_COUNTS.eventsPerRequest) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field: 'events', reason: `at most ${WRITE_COUNTS.eventsPerRequest} events per request` })
  }
  const skipped = []
  const accepted = []
  for (const [i, raw] of body.events.entries()) {
    const normalized = normalizeEventInput(raw, i)
    if (normalized.skipped) { skipped.push(normalized.skipped); continue }
    // macro 红线**前置**校验：与 writeEventRow 内的硬闸是同一谓词；整批含红线时零写入 + 422。
    if (isMacro() && isMacroRedlineText(normalized.event.title, normalized.event.summary)) {
      skipped.push({ index: i, id: normalized.event.id, reason: 'MACRO_GATE_REJECTED' })
      continue
    }
    accepted.push(normalized.event)
  }
  const macroRejected = skipped.filter((s) => s.reason === 'MACRO_GATE_REJECTED')
  if (macroRejected.length) {
    throw new WriteFaceError(422, 'MACRO_GATE_REJECTED', { rejected: macroRejected.length, skipped })
  }
  if (!accepted.length) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'events', reason: 'no valid event', skipped })
  const db = nodeDb()
  const target = resolveStoryTarget(db, id)
  if (!target) throw new WriteFaceError(404, 'STORY_NOT_FOUND', { id })
  const savedAt = new Date().toISOString()
  const stats = runWriteTransaction(db, () => {
    const stmts = buildWriteStmts(db)
    const ctx = buildWriteContext(db, { inboundEvents: accepted })
    const writeStmts = { ...stmts, ...ctx }
    const existing = targetLinkIds(db, target)
    let upserted = 0
    let unchanged = 0
    let linked = 0
    for (const ev of accepted) {
      // 幂等（计划 「重复提交同内容 no-op」）：既有行与入站内容可比面相同 ⇒ 不重写行，
      // 但仍确保链接存在（缺链补链）。内容不同才走 writeEventRow 的 upsert 语义。
      const prev = readEventForWrite(db, ev.id)
      if (prev && eventComparable(prev) === eventComparable(ev)) {
        linkTargetEvent(stmts, target, ev.id, savedAt)
        if (!existing.has(ev.id)) { existing.add(ev.id); linked++ }
        unchanged++
        continue
      }
      const ok = writeEventRow(db, writeStmts, ev, savedAt)
      if (!ok) throw new WriteFaceError(422, 'MACRO_GATE_REJECTED', { rejected: 1, skipped })
      linkTargetEvent(stmts, target, ev.id, savedAt)
      upserted++
      if (!existing.has(ev.id)) { existing.add(ev.id); linked++ }
    }
    touchStateSavedAt(db, savedAt)
    return { upserted, unchanged, linked }
  })
  await afterWrite('stories.events.add')
  return { ok: true, id, kind: target.kind, upserted: stats.upserted, unchanged: stats.unchanged, linked: stats.linked, skipped }
}

// ── : PATCH /api/v2/stories/:id/events/:eventId ─────────────────────────────
async function w4PatchEvent(req, res, storyIdRaw, eventIdRaw) {
  const id = decodePathSegment(storyIdRaw, 'id')
  const eventId = decodePathSegment(eventIdRaw, 'eventId')
  const db = nodeDb()
  const target = resolveStoryTarget(db, id)
  if (!target) throw new WriteFaceError(404, 'STORY_NOT_FOUND', { id })
  const existing = readEventForWrite(db, eventId)
  if (!existing) throw new WriteFaceError(404, 'EVENT_NOT_FOUND', { eventId })
  const body = await readWriteBody(req, WRITE_BODY_LIMITS.eventPatch)
  const patchInput = requirePlainObject(body.patch, 'patch')
  const keys = Object.keys(patchInput)
  if (!keys.length) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'patch', reason: 'empty patch' })
  const unknown = keys.filter((k) => !EVENT_PATCH_KEYS.includes(k))
  if (unknown.length) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'patch', unknown, allowed: EVENT_PATCH_KEYS })
  const patch = normalizeEventPatch(patchInput)
  if (body.expectedUpdatedAt != null) {
    if (typeof body.expectedUpdatedAt !== 'string' || body.expectedUpdatedAt !== String(existing.updatedAt ?? '')) {
      throw new WriteFaceError(409, 'STALE_EVENT', { current: { updatedAt: existing.updatedAt ?? null, title: existing.title } })
    }
  }
  const merged = mergeEventPatch(existing, patch)
  const noop = eventComparable(existing) === eventComparable(merged)
  const savedAt = new Date().toISOString()
  if (noop) {
    // 幂等：内容未变则不重写事件行；但「确保挂到该 story」仍需满足（缺链时补链）。
    if (!targetHasLink(db, target, eventId)) {
      runWriteTransaction(db, () => {
        const stmts = buildWriteStmts(db)
        linkTargetEvent(stmts, target, eventId, savedAt)
        touchStateSavedAt(db, savedAt)
      })
      await afterWrite('stories.events.patch')
    }
    return { ok: true, id, eventId, updatedAt: existing.updatedAt ?? savedAt, unchanged: true }
  }
  runWriteTransaction(db, () => {
    const stmts = buildWriteStmts(db)
    const ctx = buildWriteContext(db, { inboundEvents: [merged] })
    const writeStmts = { ...stmts, ...ctx }
    if (!writeEventRow(db, writeStmts, merged, savedAt)) {
      throw new WriteFaceError(422, 'MACRO_GATE_REJECTED', { eventId })
    }
    linkTargetEvent(stmts, target, eventId, savedAt)
    touchStateSavedAt(db, savedAt)
  })
  await afterWrite('stories.events.patch')
  return { ok: true, id, eventId, updatedAt: savedAt }
}

// ── : DELETE /api/v2/stories/:id/events/:eventId（只解链，绝不删 events 行）──────
async function w5DetachEvent(req, res, storyIdRaw, eventIdRaw) {
  const id = decodePathSegment(storyIdRaw, 'id')
  const eventId = decodePathSegment(eventIdRaw, 'eventId')
  const db = nodeDb()
  const target = resolveStoryTarget(db, id)
  if (!target) throw new WriteFaceError(404, 'STORY_NOT_FOUND', { id })
  const savedAt = new Date().toISOString()
  const detached = runWriteTransaction(db, () => {
    const stmts = buildWriteStmts(db)
    if (!targetHasLink(db, target, eventId)) return 0
    if (target.kind === 'stock') detachEntityFromEvent(stmts, target.ref, eventId)
    else detachEventFromStory(stmts, id, eventId)
    // 解链后若事件已无任何视图可达 → origin='superseded'（与 persistStoryEvents 同口径）。
    try { markEventSupersededIfOrphan(db, eventId) } catch { /* 标记失败不影响写语义 */ }
    touchStateSavedAt(db, savedAt)
    return 1
  })
  if (detached) await afterWrite('stories.events.detach')
  return { ok: true, id, eventId, kind: target.kind, detached }
}

// ── : POST /api/v2/stories/:id/merge ────────────────────────────────────────
async function w6Merge(req, res, storyIdRaw) {
  const keepId = decodePathSegment(storyIdRaw, 'id')
  const body = await readWriteBody(req, WRITE_BODY_LIMITS.merge)
  const story = requirePlainObject(body.story, 'story')
  const id = typeof story.id === 'string' ? story.id.trim() : ''
  if (!id || id !== keepId) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'story.id', reason: 'must equal path id' })
  if (id.startsWith('stock-')) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'story.id', reason: 'merge only supports topic stories' })
  if (!Array.isArray(story.events)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'story.events', reason: 'authoritative events array required' })
  if (story.events.length > WRITE_COUNTS.mergeEventsMax) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field: 'story.events', reason: `at most ${WRITE_COUNTS.mergeEventsMax} events` })
  }
  const dropRaw = body.dropStoryIds
  if (!Array.isArray(dropRaw)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'dropStoryIds', reason: 'must be an array' })
  if (dropRaw.length > WRITE_COUNTS.mergeDropMax) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field: 'dropStoryIds', reason: `at most ${WRITE_COUNTS.mergeDropMax}` })
  }
  const dropIds = []
  for (const item of dropRaw) {
    if (typeof item !== 'string' || !item.trim()) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'dropStoryIds', reason: 'items must be non-empty strings' })
    const dropId = item.trim()
    if (dropId.startsWith('stock-')) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'dropStoryIds', reason: 'stock stories cannot be merge-dropped' })
    if (dropId === keepId) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'dropStoryIds', reason: 'cannot drop the keep story' })
    if (!dropIds.includes(dropId)) dropIds.push(dropId)
  }
  const skipped = []
  const accepted = []
  for (const [i, raw] of story.events.entries()) {
    const normalized = normalizeEventInput(raw, i)
    if (normalized.skipped) { skipped.push(normalized.skipped); continue }
    if (isMacro() && isMacroRedlineText(normalized.event.title, normalized.event.summary)) {
      skipped.push({ index: i, id: normalized.event.id, reason: 'MACRO_GATE_REJECTED' })
      continue
    }
    accepted.push(normalized.event)
  }
  if (skipped.some((s) => s.reason === 'MACRO_GATE_REJECTED')) {
    throw new WriteFaceError(422, 'MACRO_GATE_REJECTED', { rejected: skipped.filter((s) => s.reason === 'MACRO_GATE_REJECTED').length, skipped })
  }
  const db = nodeDb()
  const keepRow = readStoryForWrite(db, id)
  if (!keepRow) throw new WriteFaceError(404, 'STORY_NOT_FOUND', { id })
  const savedAt = new Date().toISOString()
  const stats = runWriteTransaction(db, () => {
    // partialStories: true ⇒ 既有行保 position（merge 不应把 keep 专题挤到队首）。
    const stmts = buildWriteStmts(db, { partialStories: true })
    const ctx = buildWriteContext(db, { inboundEvents: accepted })
    const writeStmts = { ...stmts, ...ctx }
    const existingLinks = targetLinkIds(db, { kind: 'topic', id })
    writeStoryRow(stmts, { ...story, id }, { position: keepRow.position ?? 0, keepPosition: true, savedAt })
    const keepIds = new Set()
    let linked = 0
    for (const ev of accepted) {
      const ok = writeEventRow(db, writeStmts, ev, savedAt)
      if (!ok) throw new WriteFaceError(422, 'MACRO_GATE_REJECTED', { rejected: 1, skipped })
      linkEventToStory(stmts, id, ev.id, savedAt)
      if (!keepIds.has(ev.id)) {
        keepIds.add(ev.id)
        if (!existingLinks.has(ev.id)) linked++
      }
    }
    const reconciled = reconcileStoryEventLinks(db, stmts, id, keepIds)
    let removed = 0
    for (const dropId of dropIds) removed += deleteStoryRow(stmts, dropId)
    touchStateSavedAt(db, savedAt)
    return { keptEvents: keepIds.size, linked, removed, detached: reconciled.detached, superseded: reconciled.superseded }
  })
  await afterWrite('stories.merge')
  return { ok: true, id, keptEvents: stats.keptEvents, linked: stats.linked, removed: stats.removed, detached: stats.detached, superseded: stats.superseded, skipped }
}

// ── : POST /api/v2/sources（只增不删、已存在不覆盖）──────────────────────────────
async function w7AddSources(req, res) {
  const body = await readWriteBody(req, WRITE_BODY_LIMITS.sources)
  if (!Array.isArray(body.sources)) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'sources', reason: 'must be an array' })
  if (!body.sources.length) throw new WriteFaceError(400, 'BAD_PARAM', { field: 'sources', reason: 'must not be empty' })
  if (body.sources.length > WRITE_COUNTS.sourcesPerRequest) {
    throw new WriteFaceError(400, 'BAD_PARAM', { field: 'sources', reason: `at most ${WRITE_COUNTS.sourcesPerRequest}` })
  }
  const normalized = body.sources.map((item, i) => {
    const src = requirePlainObject(item, `sources[${i}]`)
    const id = typeof src.id === 'string' ? src.id.trim() : ''
    if (!LIVE_SOURCE_ID_RE.test(id)) {
      throw new WriteFaceError(400, 'BAD_PARAM', { field: `sources[${i}].id`, reason: 'must match /^live:[a-z0-9][a-z0-9-]{0,39}$/' })
    }
    const name = requireStringField(src.name, `sources[${i}].name`, { max: 200, min: 1 })
    const tier = src.tier == null ? 'mainstream' : requireStringField(src.tier, `sources[${i}].tier`, { max: 40, min: 1 })
    const url = src.url == null ? null : requireStringField(src.url, `sources[${i}].url`, { max: 2048 })
    const note = src.note == null ? null : requireStringField(src.note, `sources[${i}].note`, { max: 500 })
    const scoreRaw = src.score == null ? 50 : Number(src.score)
    const score = Number.isFinite(scoreRaw) ? Math.max(0, Math.min(100, Math.round(scoreRaw))) : 50
    return { id, name, tier, score, note, url: url || null }
  })
  const db = nodeDb()
  const savedAt = new Date().toISOString()
  const stats = runWriteTransaction(db, () => {
    let added = 0
    let ignored = 0
    for (const src of normalized) {
      if (insertSourceIfAbsent(db, src)) added++
      else ignored++
    }
    if (added) touchStateSavedAt(db, savedAt)
    return { added, ignored }
  })
  if (stats.added) await afterWrite('sources.add')
  return { ok: true, added: stats.added, ignored: stats.ignored, ...(stats.added ? {} : { unchanged: true }) }
}

const WRITE_HANDLERS = Object.freeze({
  storyPatch: w1PatchStory,
  storyDelete: w2DeleteStory,
  eventsAdd: w3AddEvents,
  eventPatch: w4PatchEvent,
  eventDetach: w5DetachEvent,
  merge: w6Merge,
  sourcesAdd: w7AddSources,
})

// 路径 → 允许动词（同一路径只声明写动词；GET 仍由本文件既有只读分支处理）。
const WRITE_ROUTES = Object.freeze([
  { pattern: /^\/api\/v2\/stories\/([^/]+)$/, methods: { PATCH: 'storyPatch', DELETE: 'storyDelete' } },
  { pattern: /^\/api\/v2\/stories\/([^/]+)\/events$/, methods: { POST: 'eventsAdd' } },
  { pattern: /^\/api\/v2\/stories\/([^/]+)\/events\/([^/]+)$/, methods: { PATCH: 'eventPatch', DELETE: 'eventDetach' } },
  { pattern: /^\/api\/v2\/stories\/([^/]+)\/merge$/, methods: { POST: 'merge' } },
  { pattern: /^\/api\/v2\/sources$/, methods: { POST: 'sourcesAdd' } },
])

/**
 * 写面分发（GET 不进入；返回 true = 已响应）。顺序有讲究：
 *   ① 路径/动词匹配（动词不合法 → 405，路由层语义，与开关无关）；
 *   ② 能力位（关闭 → 503 且**不读 body**，前端据此回落旧 POST）；
 *   ③ 鉴权（未授权 → 401 且**不读 body**，防大包 DoS）；
 *   ④ 端点（校验 → 事务 → afterWrite → 200；可预期错误 → 4xx，DB busy → 503）。
 */
async function handleV2Write(req, res, url, { send }) {
  const method = req.method ?? 'GET'
  if (method === 'GET' || method === 'HEAD') return false
  const { pathname } = url
  if (!pathname.startsWith('/api/v2/')) return false
  let matched = null
  for (const route of WRITE_ROUTES) {
    const m = pathname.match(route.pattern)
    if (m) { matched = { route, params: m.slice(1) }; break }
  }
  if (!matched) return false
  const handlerName = matched.route.methods[method]
  if (!handlerName) {
    const allow = Object.keys(matched.route.methods).join(', ')
    send(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', allow }, { Allow: allow })
    return true
  }
  if (!writeFaceFlag()) {
    send(res, 503, {
      ok: false,
      code: 'WRITE_FACE_DISABLED',
      error: '写面未启用（BLUE_LINE_V2_WRITE=0）；继续使用 POST /api/state mode:merge',
      writeFace: writeFaceCapability(),
    })
    return true
  }
  if (!adminOkV2(req)) {
    send(res, 401, { ok: false, code: 'ADMIN_REQUIRED', error: '需要管理员令牌（x-admin-token）' })
    return true
  }
  try {
    const payload = await WRITE_HANDLERS[handlerName](req, res, ...matched.params)
    send(res, 200, payload ?? { ok: true })
    return true
  } catch (err) {
    if (err instanceof WriteFaceError) {
      send(res, err.status, { ok: false, code: err.code, ...err.detail })
      return true
    }
    if (isDbBusyError(err)) {
      send(res, 503, { ok: false, code: 'DB_BUSY', retryAfterMs: 250 })
      return true
    }
    console.error(`[v2-write] ${method} ${pathname} failed:`, err)
    send(res, 500, { ok: false, code: 'WRITE_FAILED' })
    return true
  }
}

export async function handleV2(req, res, url, { send }) {
  const { pathname } = url
  const method = req.method ?? 'GET'

  if (pathname.startsWith('/api/v2/') && method === 'GET' && pathname !== '/api/v2/stream') {
    if (!rateLimitOk(req, 'v2', { limit: LIMITS.rate.v2[0], windowMs: LIMITS.rate.v2[1] })) {
      send(res, 429, { error: 'Too many v2 requests', code: 'RATE_LIMIT' })
      return true
    }
  }

  // macro：`/api/v2/markets*` 整族（含 /markets/indices 行情报价）不再下发。
  // index.mjs 的前缀闸是第一道，这里再守一道——handleV2 是自包含的 v2 分发口，
  // 别让未来新增的 /api/v2/markets/* 子资源绕过模式闸。
  if (isMacro() && (pathname === '/api/v2/markets' || pathname.startsWith('/api/v2/markets/'))) {
    send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
    return true
  }

  if (pathname === '/api/v2/meta' && method === 'GET') {
    // 资源级 ETag/304：meta 是小响应（<1KB），条件请求成本可忽略。
    sendV2(req, res, meta())
    return true
  }

  if (pathname === '/api/v2/stream' && method === 'GET') {
    if (!rateLimitOk(req, 'v2Stream', { limit: LIMITS.rate.v2Stream[0], windowMs: LIMITS.rate.v2Stream[1] })) {
      send(res, 429, { error: 'Too many stream connections', code: 'RATE_LIMIT' })
      return true
    }
    const sub = v2Subscribe(req, res)
    if (!sub.ok) {
      // reason: 'global' | 'perIp'（上限现值见 /api/health 的 v2Stream 字段）
      send(res, 429, { error: 'Too many concurrent v2 stream clients', code: 'STREAM_LIMIT', reason: sub.reason })
      return true
    }
    return true
  }


  if (pathname === '/api/v2/stories' && method === 'GET') {
    // 游标参数校验必须在 listStories 之前：非法游标不再静默退回第 1 页（见 storiesCursorError）。
    const badCursor = storiesCursorError(url.searchParams)
    if (badCursor) {
      send(res, 400, badCursor)
      return true
    }
    sendV2(req, res, listStories(url))
    return true
  }

  if (pathname === '/api/v2/forecasts' && method === 'GET') {
    // 参数校验必须在 listForecasts 之前：非法枚举值不再静默回空集（见 forecastParamError）。
    const badParam = forecastParamError(url.searchParams)
    if (badParam) {
      send(res, 400, badParam)
      return true
    }
    send(res, 200, listForecasts(url))
    return true
  }

  if (pathname === '/api/v2/search' && method === 'GET') {
    send(res, 200, search(url.searchParams.get('q'), url))
    return true
  }

  // 增量变更流（后端先行，前端轮询未接线，详见listChanges头注释）。
  if (pathname === '/api/v2/changes' && method === 'GET') {
    const bad = changesParamError(url.searchParams)
    if (bad) {
      send(res, 400, bad)
      return true
    }
    sendV2(req, res, listChanges(url))
    return true
  }

  if (pathname === '/api/v2/markets/indices' && method === 'GET') {
    const data = await fetchIndexQuotes()
    send(res, 200, { quotes: data, asof: new Date().toISOString() })
    return true
  }

  const terminalMatch = pathname.match(/^\/api\/v2\/terminal\/([a-z]+)$/)
  if (terminalMatch && method === 'GET') {
    const allowed = ['hk', 'ax', 'cn', 'commodity', 'watch']
    const category = terminalMatch[1]
    if (!allowed.includes(category)) {
      send(res, 404, { error: 'unknown terminal category', code: 'BAD_CATEGORY' })
      return true
    }
    if (category === 'watch') {
      // watch 是账号内自选集合，服务端 v2 无账号上下文，不再错误返回全宇宙。
      // 客户端应自行拉取 all-stocks 后用本地 watchlist 过滤。
      send(res, 400, { error: 'watch requires client-side tickers filtering', code: 'WATCH_NOT_SERVER_SIDE' })
      return true
    }
    send(res, 200, terminal(category, url))
    return true
  }

  const storyEventsMatch = pathname.match(/^\/api\/v2\/stories\/([^/]+)\/events$/)
  if (storyEventsMatch && method === 'GET') {
    const id = decodeURIComponent(storyEventsMatch[1])
    const out = listStoryEvents(id, url)
    if (!out) {
      send(res, 404, { error: 'story not found', code: 'STORY_NOT_FOUND' })
      return true
    }
    sendV2(req, res, out)
    return true
  }

  const storyMatch = pathname.match(/^\/api\/v2\/stories\/([^/]+)$/)
  if (storyMatch && method === 'GET') {
    const id = decodeURIComponent(storyMatch[1])
    const out = getStory(id, url)
    if (!out) {
      send(res, 404, { error: 'story not found', code: 'STORY_NOT_FOUND' })
      return true
    }
    sendV2(req, res, out)
    return true
  }

  const eventMatch = pathname.match(/^\/api\/v2\/events\/([^/]+)$/)
  if (eventMatch && method === 'GET') {
    const id = decodeURIComponent(eventMatch[1])
    const out = eventDetailFull(nodeDb(), id)
    if (!out) {
      send(res, 404, { error: 'event not found', code: 'EVENT_NOT_FOUND' })
      return true
    }
    send(res, 200, out)
    return true
  }

  // 写面 –（默认关闭）。放在只读分支之后：GET 永不被写面截获。
  if (await handleV2Write(req, res, url, { send })) return true

  return false
}

