// Blue Line — `/api/stories/overview`（专题总览首屏聚合）
//
// 目的：给 `/` 的新「专题总览」页一个**轻量、只读、单请求**的数据面。
//   · 现状 `/` 落地四栏终端，首屏依赖 `GET /api/state`（实测 15MB raw / ≈2.7MB gzip）；
//     本端点只回 20–30 行聚合结果（实测 ~25KB raw / ~6KB gzip）。
//   · 数据全部来自**已 cutover 的规范化表**：`stories` / `story_events` / `events` /
//     `forecast_events`。零 LLM、零写库、零网络、零 `assembleState`。
//
// 口径（写死在这里，页面不得自行重算——否则同屏两个数会打架）：
//   · 活跃：近 90 天（`activeSince` 起、且 <= 请求时刻）至少 1 条事件。
//     0 事件 / 0 预测的专题**不伪装成活跃**：直接从榜单剔除，只在 totals 里计数。
//   · 排序：本周事件数降序 → 最近事件日期降序 → story id 升序（确定性兜底）。
//   · 本周：ISO 周（周一 00:00 UTC 起）到请求时刻；**未来日期事件一律排除**
//     （日历注入事件存在未来日期，若不排除会把「预告」算成「本周已发生」）。
//   · 密度：滚动 27 个自然月（含当前月，当前月为「本月至今」），按月数事件。
// 这是**本库检索到的报道量**，不是真实世界事件发生总量（news-source-expansion）。
//   · 一句判断：取「最近重大事件（major=1）」的 summary 首句；无 major 时退最近事件；
//     无 summary → null（页面显示「暂无摘要」，**绝不编造**）。来源事件 id/date 一并下发，
//     便于审计每个判断到底来自哪条事件。
//   · 账本：`forecast_events` 的**单一真源谓词** `LEDGER_POPULATION_WHERE`
//     （`pred_type='result' AND (superseded_at IS NULL OR verdict IS NOT NULL)`，与
//     `server/db/access.mjs` 的 `forecastRecordsByStory` / `meta.ledgerTotals` 同源）。
//     命中率分母 = hit + miss（partial / unverifiable 不进分母），`n` = 该分母；
//     n=0 ⇒ `rate=null`，页面必须显式写「暂无样本」，不得用 0% 冒充。
//     同时下发 event / price 两本子账，供审计与后续 UI 拆分。
//
// 响应协商：gzip（Accept-Encoding）+ ETag（按未压缩体内容哈希；304 语义与 GET 相同）。
// 只读：不建表、不写库、不开 WAL 写事务。

import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { LEDGER_COUNTS_SQL, LEDGER_POPULATION_WHERE, ensureMacroPolicyFns, macroEventVisibleSql } from '../../shared/db/access.mjs'
// 产品模式闸（宏观转向）：macro 下总览不列 8 个下线 IDX，账本只留事件侧

import { isMacro, isHiddenStoryId } from '../../shared/mode.mjs'

/** 密度窗口：滚动 27 个自然月（含当前月）。 */
export const DENSITY_MONTHS = 27
/** 活跃判据：近 90 天有事件。 */
export const ACTIVE_DAYS = 90
/** 首屏展示条数：默认 24，可显式传 limit（钳位）。上限放宽到 500，让「加载更多」可以
 *  逐页取到全部活跃专题（当前全站约 285 个），同时旧客户端不传 offset 时行为不变。 */
export const DEFAULT_LIMIT = 24
export const MIN_LIMIT = 20
export const MAX_LIMIT = 500

const DAY_MS = 86_400_000

const pad2 = (n) => String(n).padStart(2, '0')
const isoDay = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`

/** 滚动 27 个月键（升序，含当前月）。 */
function densityMonthKeys(now) {
  const out = []
  for (let i = DENSITY_MONTHS - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    out.push(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`)
  }
  return out
}

/** ISO 周起点（周一 00:00 UTC）的日期串。 */
function isoWeekStartDay(now) {
  const dow = now.getUTCDay() || 7 // 周一=1 … 周日=7
  return isoDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (dow - 1))))
}

/**
 * 摘要首句：中文/英文句末标点切第一句；无句末标点则截 200 字加省略号。
 * 只做「取原文首句」这一件事——不总结、不改写、不补全。
 */
export function firstSentence(text, maxLen = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return null
  const cut = s.match(new RegExp(`^(.{1,${maxLen}}?)[。！？!?](?:\\s|$)?`))
  let out = cut ? cut[1] : s.slice(0, maxLen)
  if (!cut && s.length > out.length) out += '…'
  return out.trim() || null
}

function parseJsonArray(raw) {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

function normalizeTickers(raw, max = 4) {
  const out = []
  const seen = new Set()
  for (const t of parseJsonArray(raw)) {
    const s = String(t ?? '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

/** story id → 页面栏目（只看 id 前缀，不看 ticker 后缀——IDX/MACRO/commodity 都不是个股）。 */
export function categoryOfOverviewStory(id) {
  const s = String(id ?? '')
  if (s.startsWith('commodity-')) return 'commodity'
  if (s.startsWith('IDX-')) return 'index'
  if (s.startsWith('MACRO-')) return 'macro'
  return 'topic'
}

const CATEGORY_LABEL = { commodity: '商品', index: '指数', macro: '宏观', topic: '专题' }

function clampLimit(raw) {
  if (raw == null || raw === '') return DEFAULT_LIMIT
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_LIMIT
  return Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, Math.round(n)))
}

function clampOffset(raw) {
  if (raw == null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1_000_000, Math.round(n)))
}

/** 增量参数：不传 → 保留原有 lead 排序（旧客户端逐字节兼容）；
 *  'week' = 本周新增事件数降序；'recent' = 最近事件日期降序。 */
function normalizeSort(raw) {
  if (raw === 'week' || raw === 'recent') return raw
  return 'lead'
}

/** 增量参数：按 story id 前缀分类筛选；不传 / 未知值 → 全部（旧行为）。 */
function normalizeCategory(raw) {
  if (raw === 'commodity' || raw === 'index' || raw === 'macro' || raw === 'topic') return raw
  return 'all'
}

function ledgerSide(row) {
  return {
    hit: Number(row?.hit ?? 0),
    miss: Number(row?.miss ?? 0),
    partial: Number(row?.partial ?? 0),
    unverifiable: Number(row?.unverifiable ?? 0),
    pending: Number(row?.pending ?? 0),
  }
}

// 只有 hit、miss 进入命中率分母。保留分账，首页可单独展示事件账。
function overviewLedger({ event = ledgerSide(), price = ledgerSide() } = {}) {
  const hits = event.hit + price.hit
  const misses = event.miss + price.miss
  const n = hits + misses
  return {
    n,
    hits,
    misses,
    rate: n > 0 ? Math.round((hits / n) * 10_000) / 10_000 : null,
    partial: event.partial + price.partial,
    unverifiable: event.unverifiable + price.unverifiable,
    pending: event.pending + price.pending,
    event,
    price,
  }
}

// 60s 进程内缓存 + stale-while-revalidate（第一阶段）。
// 本端点每次现算 27 个月密度 + 全站事件分组（冷构建是首页长尾之一，且 gzipSync 同步占 loop）；
// 过期后先回旧体、重建排到下一轮事件循环。缓存键 = 钳制后的参数（limit/offset/sort/category）。
const OVERVIEW_TTL_MS = (() => {
  const v = Number(process.env.BLUE_LINE_VIEW_CACHE_TTL_MS)
  return Number.isFinite(v) && v >= 0 ? v : 60_000
})()
const SLOW_OVERVIEW_MS = (() => {
  const v = Number(process.env.BLUE_LINE_SLOW_VIEW_MS)
  return Number.isFinite(v) && v >= 0 ? v : 250
})()
const overviewCache = new Map()
const overviewRefreshing = new Set()
const cacheAgeOf = (at) => (at ? Math.max(0, Math.round(Date.now() - at)) : null)
const MAX_OVERVIEW_CACHE_ENTRIES = 96

/** 分页参数带来更大的键空间，缓存必须有界，避免任意 offset 请求把进程内存撑大。 */
function rememberOverview(key, value) {
  overviewCache.delete(key)
  overviewCache.set(key, value)
  while (overviewCache.size > MAX_OVERVIEW_CACHE_ENTRIES) {
    const oldest = overviewCache.keys().next().value
    if (oldest == null) break
    overviewCache.delete(oldest)
  }
}

function cachedStoriesOverview(db, rawLimit, rawOffset, rawSort, rawCategory) {
  const limit = clampLimit(rawLimit)
  const offset = clampOffset(rawOffset)
  const sort = normalizeSort(rawSort)
  const category = normalizeCategory(rawCategory)
  const key = `${limit}|${offset}|${sort}|${category}`
  const hit = overviewCache.get(key)
  const now = Date.now()
  if (hit && now - hit.at < OVERVIEW_TTL_MS) return { ...hit, cacheAgeMs: cacheAgeOf(hit.at) }
  if (hit) {
    if (!overviewRefreshing.has(key)) {
      overviewRefreshing.add(key)
      setTimeout(() => {
        overviewRefreshing.delete(key)
        try { rememberOverview(key, { at: Date.now(), ...buildStoriesOverview(db, { limit, offset, sort, category }) }) }
        catch (err) { console.log(`[overview] background refresh failed: ${err?.message ?? err}`) }
      }, 0)
    }
    return { ...hit, cacheAgeMs: cacheAgeOf(hit.at) }
  }
  const built = buildStoriesOverview(db, { limit, offset, sort, category })
  rememberOverview(key, { at: Date.now(), ...built })
  return { ...built, cacheAgeMs: 0 }
}

/**
 * 构建总览载荷（纯函数式：只读 db，不写任何东西）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ now?: Date, limit?: number|string, offset?: number|string, sort?: string, category?: string }} [opts]
 */
export function buildStoriesOverview(db, opts = {}) {
  const rawNow = opts.now instanceof Date && Number.isFinite(+opts.now) ? opts.now : new Date()
  // 时间量化到分钟（60s 向下取整）：同一分钟内重复请求的响应体逐字节相同 ⇒ ETag 稳定、
  // If-None-Match 能真正命中 304；数据变化（cron 写入）仍会改变内容哈希。若不量化，
  // `generatedAt` 每次都变 ⇒ ETag 每次都变 ⇒ 304 永远不命中（实测踩到）。
  const now = new Date(Math.floor(rawNow.getTime() / 60_000) * 60_000)
  const nowIso = now.toISOString()
  const limit = clampLimit(opts.limit)
  const offset = clampOffset(opts.offset)
  const requestedSort = normalizeSort(opts.sort)
  const category = normalizeCategory(opts.category)
  const monthKeys = densityMonthKeys(now)
  const densityFrom = monthKeys[0]
  const densityTo = monthKeys[monthKeys.length - 1]
  const activeSince = isoDay(new Date(now.getTime() - ACTIVE_DAYS * DAY_MS))
  const weekFrom = isoWeekStartDay(now)

  const macro = isMacro()
  if (macro) ensureMacroPolicyFns(db)
  const allStories = db.prepare(`
    SELECT id, title, tickers, status
    FROM stories
    WHERE kind='topic'
    ORDER BY id`).all()
  // macro：8 个下线 IDX 不进总览（历史行仍在库里，full 模式原样返回）。
  const stories = macro ? allStories.filter((s) => !isHiddenStoryId(s.id)) : allStories

  // 一次取全部专题的可见事件链接；总数、lead 与 briefs 已在 SQL 候选集同口径过滤。
  const eventRows = db.prepare(`
    SELECT se.story_id AS storyId, e.id AS id, e.date AS date, e.major AS major, e.title AS title, e.created_at AS collectedAt
    FROM story_events se
    JOIN events e ON e.id = se.event_id
    ${macro ? `WHERE ${macroEventVisibleSql('e')}` : ''}`).all()
  const eventById = new Map(eventRows.map((r) => [r.id, r]))
  // 首页 lead / 专题行可用的事件级 brief：同一批 eventRows 已在内存，
  // 不再 N+1 查询；只给最近 5 条，供读者点回证据，不让“判断”只剩一条摘要。
  const eventsByStory = new Map()
  for (const r of eventRows) {
    if (!eventsByStory.has(r.storyId)) eventsByStory.set(r.storyId, [])
    eventsByStory.get(r.storyId).push(r)
  }

  const acc = new Map()
  for (const s of stories) {
    acc.set(s.id, {
      density: new Map(),
      weekCount: 0,
      recentCount90: 0,
      latestDate: null,
      latestId: null,
      latestMajorDate: null,
      latestMajorId: null,
    })
  }
  let latestIngest = 0
  for (const r of eventRows) {
    const a = acc.get(r.storyId)
    if (!a) continue
    const raw = String(r.date ?? '')
    if (!raw) continue
    const day = raw.slice(0, 10)
    // 未来日期（日历注入的预告）不进任何「已发生」计数。
    if (raw > nowIso) continue
    const ingested = Date.parse(r.collectedAt)
    if (ingested > latestIngest && ingested <= rawNow.getTime()) latestIngest = ingested
    const mk = day.slice(0, 7)
    if (mk >= densityFrom && mk <= densityTo) a.density.set(mk, (a.density.get(mk) ?? 0) + 1)
    if (day >= activeSince) a.recentCount90++
    if (raw >= weekFrom) a.weekCount++
    if (!a.latestDate || raw > a.latestDate || (raw === a.latestDate && r.id > a.latestId)) {
      a.latestDate = raw
      a.latestId = r.id
    }
    if (Number(r.major) === 1 && (!a.latestMajorDate || raw > a.latestMajorDate || (raw === a.latestMajorDate && r.id > a.latestMajorId))) {
      a.latestMajorDate = raw
      a.latestMajorId = r.id
    }
  }

  // 账本：单一真源谓词（与 access.mjs 同源），一次 GROUP BY。
  const forecastRows = db.prepare(`
    SELECT story_id AS storyId, kind, ${LEDGER_COUNTS_SQL}
    FROM forecast_events
    WHERE ${LEDGER_POPULATION_WHERE}
    GROUP BY story_id, kind`).all()
  const ledgerByStory = new Map()
  for (const r of forecastRows) {
    // macro：价格账本整类不计（side 只可能 event），下方 top-level 合计随之只含事件账。
    if (macro && r.kind === 'price') continue
    if (!ledgerByStory.has(r.storyId)) ledgerByStory.set(r.storyId, {})
    const side = r.kind === 'price' ? 'price' : 'event'
    ledgerByStory.get(r.storyId)[side] = ledgerSide(r)
  }

  const rows = []
  for (const s of stories) {
    const a = acc.get(s.id)
    if (!a || a.recentCount90 <= 0) continue // 0 事件专题不伪装成活跃
    const latestMajor = a.latestMajorId ? eventById.get(a.latestMajorId) : null
    const latestEvent = a.latestId ? eventById.get(a.latestId) : null
    rows.push({
      id: s.id,
      title: s.title,
      category: categoryOfOverviewStory(s.id),
      categoryLabel: CATEGORY_LABEL[categoryOfOverviewStory(s.id)] ?? '专题',
      density: monthKeys.map((m) => a.density.get(m) ?? 0),
      weekCount: a.weekCount,
      recentCount90: a.recentCount90,
      latestEventDate: a.latestDate ? String(a.latestDate).slice(0, 10) : null,
      latestMajor: latestMajor
        ? { id: latestMajor.id, date: String(latestMajor.date ?? '').slice(0, 10), title: latestMajor.title, major: true }
        : null,
      latestEvent: latestEvent
        ? { id: latestEvent.id, date: String(latestEvent.date ?? '').slice(0, 10), title: latestEvent.title, major: Number(latestEvent.major) === 1 }
        : null,
      tickers: macro ? [] : normalizeTickers(s.tickers, 4),
      ledger: overviewLedger(ledgerByStory.get(s.id)),
    })
  }

  // lead 不再只看“本周事件数”。近 7 天有 major 的专题优先，其次 30 天 major，
  // 再按本周更新量与最近事件日期；这是可解释的“重要性 + 时效”排序，不是编辑主观选择。
  const leadScore = (s) => {
    const d = s.latestMajor?.date
    if (!d) return 0
    if (String(d).slice(0, 10) >= weekFrom) return 3
    if (String(d).slice(0, 10) >= activeSince) return 2
    return 1
  }
  if (requestedSort === 'lead') rows.sort((a, b) => {
    if (leadScore(b) !== leadScore(a)) return leadScore(b) - leadScore(a)
    if (b.weekCount !== a.weekCount) return b.weekCount - a.weekCount
    const byDate = String(b.latestEventDate ?? '').localeCompare(String(a.latestEventDate ?? ''))
    if (byDate !== 0) return byDate
    return a.id.localeCompare(b.id)
  })

  // 增量排序（仅在显式传 sort 时启用）：默认排序保持原样，旧客户端不受影响。
  let ordered = rows
  const byWeek = (a, b) =>
    b.weekCount - a.weekCount ||
    String(b.latestEventDate ?? '').localeCompare(String(a.latestEventDate ?? '')) ||
    a.id.localeCompare(b.id)
  const byRecent = (a, b) =>
    String(b.latestEventDate ?? '').localeCompare(String(a.latestEventDate ?? '')) ||
    b.weekCount - a.weekCount ||
    a.id.localeCompare(b.id)
  if (requestedSort === 'week') ordered = [...rows].sort(byWeek)
  else if (requestedSort === 'recent') ordered = [...rows].sort(byRecent)

  // 分类计数（全部活跃专题，不受当前筛选影响）——供前端领域 chips 显示准确数字。
  const byCategory = { commodity: 0, index: 0, macro: 0, topic: 0 }
  for (const r of rows) byCategory[r.category] = (byCategory[r.category] ?? 0) + 1

  const filtered = category === 'all' ? ordered : ordered.filter((r) => r.category === category)
  const page = filtered.slice(offset, offset + limit)

  // Only resolve summaries and progress for visible rows, in one query per page.
  const ids = page.map(row => (row.latestMajor ?? row.latestEvent)?.id).filter(Boolean)
  const summaries = new Map(db.prepare(`SELECT id, summary FROM events
    WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)).map(r => [r.id, r.summary]))
  for (const row of page) {
    const source = row.latestMajor ?? row.latestEvent
    row.judgment = firstSentence(summaries.get(source?.id)) || null
    row.judgmentFrom = !row.judgment ? null : row.latestMajor ? 'latest_major_summary' : 'latest_event_summary'
    row.judgmentEventId = row.judgment ? source.id : null
    row.judgmentDate = row.judgment ? source.date : null
    row.briefs = (eventsByStory.get(row.id) ?? [])
      .filter(e => e.date && e.date <= nowIso)
      .sort((x, y) => y.date.localeCompare(x.date) || y.id.localeCompare(x.id))
      .slice(0, 5)
      .map(e => ({ id: e.id, date: e.date.slice(0, 10), title: e.title, major: Number(e.major) === 1 }))
  }

  const payload = {
    generatedAt: nowIso,
    latestCollectedAt: latestIngest ? new Date(latestIngest).toISOString() : null,
    window: {
      densityFrom,
      densityTo,
      densityMonths: DENSITY_MONTHS,
      densityAsOf: nowIso,
      activeDays: ACTIVE_DAYS,
      activeSince,
      weekFrom,
      weekTo: nowIso,
      timezone: 'UTC',
    },
    totals: {
      stories: stories.length,
      active: rows.length,
      displayed: page.length,
      limit,
      offset,
      // 当前筛选下的总条数与分领域计数是新增字段（旧客户端忽略即可）。
      matched: filtered.length,
      byCategory,
    },
    sort: requestedSort === 'recent'
      ? ['latestEventDate:desc', 'weekCount:desc', 'id:asc']
      : ['weekCount:desc', 'latestEventDate:desc', 'id:asc'],
    stories: page,
  }

  const body = JSON.stringify(payload)
  const gzip = zlib.gzipSync(Buffer.from(body, 'utf8'))
  const etag = `"ov-${createHash('sha256').update(body).digest('hex').slice(0, 24)}"`
  return { payload, body, gzip, etag }
}

/**
 * HTTP handler。由 `server/index.mjs` 在只读路由处调用（method 守卫已在入口处 covering）。
 * 返回 true = 已处理。
 */
export function handleStoriesOverview(req, res, url, { db }) {
  const buildStart = performance.now()
  const { payload, body, gzip, etag, cacheAgeMs } = cachedStoriesOverview(
    db,
    url.searchParams.get('limit'),
    url.searchParams.get('offset'),
    url.searchParams.get('sort'),
    url.searchParams.get('category'),
  )
  const buildMs = performance.now() - buildStart
  if (buildMs >= SLOW_OVERVIEW_MS) {
    console.log(`[overview] slow status=200 total=${buildMs.toFixed(1)}ms bytes=${body.length} stories=${payload.stories?.length ?? '-'} cacheAgeMs=${cacheAgeMs ?? '-'}`)
  }
  const common = {
    ETag: etag,
    // 把构建耗时与缓存年龄放到响应头，供前端 resource timing / 巡检脚本读取。
    'Server-Timing': `overview-build;dur=${buildMs.toFixed(1)}`,
    'X-Overview-Cache-Age-Ms': String(cacheAgeMs ?? 0),
    // 30s 内浏览器/反代可复用；过期必须回源校验（ETag 命中即 304，成本 ~5ms）。
    'Cache-Control': 'public, max-age=30, must-revalidate',
    Vary: 'Accept-Encoding',
    'X-Overview-Stories': String(payload.totals.displayed),
    'X-Overview-Generated-At': payload.generatedAt,
  }
  const inm = String(req.headers?.['if-none-match'] ?? '')
  if (inm.split(',').map((s) => s.trim()).includes(etag)) {
    res.writeHead(304, common)
    res.end()
    return true
  }
  const wantsGzip = /\bgzip\b/.test(String(req.headers?.['accept-encoding'] ?? ''))
  const out = wantsGzip ? gzip : Buffer.from(body, 'utf8')
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': out.length,
    ...(wantsGzip ? { 'Content-Encoding': 'gzip' } : {}),
    ...common,
  })
  res.end(out)
  return true
}
