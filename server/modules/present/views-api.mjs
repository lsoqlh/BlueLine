// 页只读视图（主会话接管实现）。
//
// 目的：`/today`、`/forecast`、`/story/:id` 不再拉 15MB / 6–9s 的 `/api/state`。
// 三个端点返回**同一外壳** `{stories,sources,meta}`，只是 stories 的深度按页裁剪；
// 前端 `NewsProvider` 只把 GET 换成 `/api/view/*`，页面逻辑与写路径（POST /api/state）不变。
//
// 硬约束：
//   · 禁止调用 `assembleState()`（6s 级）。
//   · 直接读 stories / entities / story_events / events / forecast_events / sources；
//     forecast 优先读 `stories.forecast` / `entities.forecast` JSON 缓存（pipeline 每次生成/
//     裁决后写），缺失才单 story 组装；record 一条 `forecastRecordsByStory()` GROUP BY；
//     目标 story 事件复用 `storyEventsFull()`。
// · today 只给 pending 事件；ledger 只给事件账；story 只给事件预测。
//   · `sources`：today/ledger 给全站注册表的 id/name/tier/score（供更新流 SourceChip 解析，
//     2706 条约 226KB）；story 只给被 target 事件引用到的全字段子集（含事件级 url）。
//
// 缓存：进程内 60s 数据缓存（cron 分钟级写入，重复读不重建）+ ETag/Cache-Control 30s；
// 轮询带 If-None-Match 时 304。

import { createHash } from 'node:crypto'
import {
  eventForecastByStory,
  forecastRecordsByStory,
  storyEventsFull,
  stockStoryId,
  ensureMacroPolicyFns,
  macroEventVisibleSql,
} from '../../shared/db/access.mjs'
import { STOCK_TOPICS, makeStockTopicStory } from '../process/stock-topics.mjs'
// 内部 ID 文本清洗单一真源（前端 cleanText 同源；宏路径已由 access.mjs 读边界兜底，
// 这里补 full 回滚态的 stories/entities.forecast JSON 缓存读路径）。
import { stripInternalIdText } from '../../shared/internal-id-text.mjs'
// 产品模式闸（宏观转向）：macro 下视图层同样不组装个股/隐藏 IDX、不下发价格账本。
import { isMacro, isHiddenStoryId, visibleForecastPredicate } from '../../shared/mode.mjs'

const VIEW_TTL_SECONDS = 30
const MAX_STORY_EVENTS = 300 // 超过则截断（页面会自己补拉全量）；CU 实测 358 条/232KB，300 条足够首屏
const COMPACT_SOURCE_COLS = 'id, name, tier, score, url'

/** generatedAt 量化到 30s：ETag 稳定 ⇒ 轮询能拿 304（毫秒时间戳会让 ETag 每次变）。 */
const stamp = () => new Date(Math.floor(Date.now() / 30000) * 30000).toISOString()
const jsonParse = (raw, fallback = null) => {
  if (raw == null || raw === '') return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}
const bool = (v) => v === 1 || v === true

function etagOf(payload) {
  // generatedAt 是**呈现时间戳**，不代表数据变化；跨 30s 桶时不应让 ETag 翻新，
  // 否则客户端轮询拿不到 304（对账脚本实测第二次 200）。ETag 只对数据内容敏感。
  const basis = payload.replace(/"generatedAt":"[^"]*"/g, '"generatedAt":""')
  return `"view-${createHash('sha1').update(basis).digest('hex')}"`
}

/** 缓存年龄（ms）：给响应头/慢日志用；无缓存返回 null（不编造 0）。 */
const cacheAgeOf = (at) => (at ? Math.max(0, Math.round(Date.now() - at)) : null)

/**
 * JSON 下发 + 分段计时（第一阶段）。
 * `Server-Timing: view-build;dur=…, view-json;dur=…` 让「DB/建图/序列化」与总耗时分离，
 * 前端 resource timing / 外部脚本可直接读；超过 `BLUE_LINE_SLOW_VIEW_MS`（默认 250ms）
 * 打一行 `[view] slow …`（含字节数/故事数/缓存年龄），供生产 grep 定位长尾。
 */
function sendJson(req, res, obj, meta = {}) {
  const tJson = performance.now()
  const payload = JSON.stringify(obj)
  const jsonMs = performance.now() - tJson
  const etag = etagOf(payload)
  const bytes = Buffer.byteLength(payload)
  const buildMs = Number(meta.buildMs ?? 0)
  const totalMs = buildMs + jsonMs
  const timing = `view-build;dur=${buildMs.toFixed(1)}, view-json;dur=${jsonMs.toFixed(1)}`
  const timedHeaders = {
    'Server-Timing': timing,
    ...(meta.cacheAgeMs != null ? { 'X-View-Cache-Age-Ms': String(meta.cacheAgeMs) } : {}),
  }
  const notModified = req.headers['if-none-match'] === etag
  if (totalMs >= SLOW_VIEW_MS) {
    console.log(`[view] slow ${meta.route ?? ''} status=${notModified ? 304 : 200} total=${totalMs.toFixed(1)}ms build=${buildMs.toFixed(1)} json=${jsonMs.toFixed(1)} bytes=${bytes} stories=${obj?.stories?.length ?? '-'} cacheAgeMs=${meta.cacheAgeMs ?? '-'}`)
  }
  if (notModified) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': `public, max-age=${VIEW_TTL_SECONDS}`, ...timedHeaders })
    res.end()
    return
  }
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes,
    ETag: etag,
    'Cache-Control': `public, max-age=${VIEW_TTL_SECONDS}`,
    ...timedHeaders,
  })
  res.end(payload)
}

const emptyLedger = () => ({
  event: { hit: 0, partial: 0, miss: 0, unverifiable: 0, pending: 0 },
})

/** 只留事件账与敏感性/精度拆账。 */
function eventRecordOf(rec) {
  if (!rec) return emptyLedger()
  return {
    event: rec.event,
    eventBySensitivity: rec.eventBySensitivity,
    eventByPrecision: rec.eventByPrecision,
  }
}

function topicMeta(row) {
  return {
    id: row.id,
    kind: 'topic',
    title: row.title,
    dek: row.dek ?? '',
    status: row.status ?? 'active',
    urgency: Number(row.urgency ?? 3),
    tags: jsonParse(row.tags, []) ?? [],
    tickers: isMacro() ? [] : (jsonParse(row.tickers, []) ?? []),
    marketPrimary: bool(row.market_primary),
    ...(row.image_url ? { imageUrl: row.image_url } : {}),
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.query ? { query: row.query } : {}),
    ...(row.query_en ? { queryEn: row.query_en } : {}),
    ...(row.lat != null || row.lon != null || row.place
      ? { location: { lat: row.lat ?? undefined, lon: row.lon ?? undefined, place: row.place ?? undefined } }
      : {}),
    lastRefreshed: Number(row.last_refreshed_ms ?? 0),
    nextRefreshIn: Number(row.next_refresh_in ?? 0),
    ...(row.updated_by_agent ? { updatedByAgent: row.updated_by_agent } : {}),
  }
}

function stockMeta(row) {
  const ticker = row.ticker || row.ref
  const id = stockStoryId(ticker)
  const info = STOCK_TOPICS[ticker]
  const base = info ? makeStockTopicStory(ticker, info, id) : null
  const meta = jsonParse(row.metadata, {}) ?? {}
  return {
    id,
    kind: 'stock',
    title: base?.title ?? `${row.name_zh || row.name || ticker}（${ticker}）个股动态`,
    dek: base?.dek ?? '',
    status: row.status ?? 'active',
    urgency: Number(row.urgency ?? 3),
    tags: Array.isArray(meta.tags) && meta.tags.length ? meta.tags : (base?.tags ?? ['markets']),
    tickers: [ticker],
    marketPrimary: true,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.query ? { query: row.query } : {}),
    ...(row.query_en ? { queryEn: row.query_en } : {}),
    ...(row.lat != null || row.lon != null || row.place
      ? { location: { lat: row.lat ?? undefined, lon: row.lon ?? undefined, place: row.place ?? undefined } }
      : {}),
    lastRefreshed: Number(row.last_refreshed_ms ?? 0),
    nextRefreshIn: Number(row.next_refresh_in ?? 0),
    ...(row.updated_by_agent ? { updatedByAgent: row.updated_by_agent } : {}),
  }
}

// 视图数据缓存（性能收口）：cron 每分钟才写一次内容，60s 内的重复读直接复用，
// 避免每次请求重建 699 个 forecast（forecastByStory 在 245MB 库上实测 1s+）。
// 单进程单库；缓存只在读路径使用，写路径仍经 /api/state，8s 陈旧可接受。
//
// 尾延迟第一阶段：过期后**先回旧数据、把同步重建挪出请求路径**
// （stale-while-revalidate）。原因：node:sqlite 同步查询在 web 进程 event loop 上，一次冷重建
// 期间所有并发请求排队（仓库既有诊断实测该族现象）；SWR 让最坏请求延迟 ≈ 旧缓存读取，
// 重建在 setTimeout(0) 的下一轮空闲执行。数据新鲜度上限 = TTL + 一小轮，与 60s 轮询口径相容。
const CACHE_TTL_MS = (() => {
  // 运维/验证可覆盖（0 = 永远走 SWR 过期路径，用来验证「先回旧体+后台重建」而不等 60s）。
  const v = Number(process.env.BLUE_LINE_VIEW_CACHE_TTL_MS)
  return Number.isFinite(v) && v >= 0 ? v : 60000
})()
/** 慢请求日志阈值（ms）：Server-Timing 之外的可 grep 证据，定位长尾用。 */
const SLOW_VIEW_MS = (() => {
  const v = Number(process.env.BLUE_LINE_SLOW_VIEW_MS)
  return Number.isFinite(v) && v >= 0 ? v : 250
})()
let storiesCache = { at: 0, rows: null }
let storiesRefreshScheduled = false
const storyEventsCache = new Map()
/** 正在后台刷新的 story id（防同一 id 的过期请求各排一次重建）。 */
const storyEventsRefreshing = new Set()
/** 全站信源紧凑表缓存（today/ledger 每次请求都要，2,706 行查询本身不重但没必要每请求打）。 */
let sourcesCache = { at: 0, rows: null }
let liteRefreshScheduled = false

function visibleEventCounts(db) {
  const macro = isMacro()
  if (macro) ensureMacroPolicyFns(db)
  const topicWhere = macro ? `WHERE ${macroEventVisibleSql('ev')}` : ''
  const topicRows = db.prepare(`
    SELECT se.story_id, COUNT(*) AS n
    FROM story_events se JOIN events ev ON ev.id=se.event_id
    ${topicWhere} GROUP BY se.story_id`).all()
  const stockRows = macro ? [] : db.prepare(`
    SELECT ee.entity_ref AS ref, COUNT(*) AS n
    FROM event_entities ee
    JOIN entities e ON e.ref=ee.entity_ref
    JOIN events ev ON ev.id=ee.event_id
    WHERE e.type='company' AND e.tracked=1
    GROUP BY ee.entity_ref`).all()
  return {
    topics: new Map(topicRows.map((r) => [r.story_id, Number(r.n)])),
    stocks: new Map(stockRows.map((r) => [r.ref, Number(r.n)])),
  }
}

function buildStories(db) {
  const allTopics = db.prepare(`SELECT * FROM stories WHERE kind='topic' ORDER BY position ASC, id ASC`).all()
  // macro：8 个下线 IDX 不进视图；个股整类不组装（665 只空壳不再进 today/ledger）。
  const macro = isMacro()
  const topics = macro ? allTopics.filter((t) => !isHiddenStoryId(t.id)) : allTopics
  const entities = macro ? [] : db.prepare(`SELECT * FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL ORDER BY featured DESC, ref ASC`).all()
  const recordMap = forecastRecordsByStory(db)
  // macro 的明细与 record 必须同源：直接读账本表，不用可能滞后的 JSON 缓存；
  const macroForecasts = macro ? eventForecastByStory(db) : null
  const counts = visibleEventCounts(db)
  // full 沿用 stories/entities.forecast JSON 缓存；macro 使用上面的账本表投影。
  const rows = []
  const recOf = (id) => eventRecordOf(recordMap.get(id))
  for (const t of topics) {
    const meta = { ...topicMeta(t), eventTotal: counts.topics.get(t.id) ?? 0 }
    const forecast = macro ? (macroForecasts.get(t.id) ?? null) : jsonParse(t.forecast, null)
    rows.push({ meta, forecast, record: recOf(t.id) })
  }
  for (const e of entities) {
    const meta = { ...stockMeta(e), eventTotal: counts.stocks.get(e.ref) ?? 0 }
    rows.push({ meta, forecast: jsonParse(e.forecast, null), record: recOf(meta.id) })
  }
  storiesCache = { at: Date.now(), rows }
  return rows
}

/** 过期缓存先服务；同步重建排到下一轮事件循环（见上方 注释）。 */
function scheduleStoriesRefresh(db) {
  if (storiesRefreshScheduled) return
  storiesRefreshScheduled = true
  setTimeout(() => {
    storiesRefreshScheduled = false
    try { buildStories(db) } catch (err) { console.log(`[view] background stories refresh failed: ${err?.message ?? err}`) }
  }, 0)
}

function loadStories(db) {
  const fresh = storiesCache.rows && Date.now() - storiesCache.at < CACHE_TTL_MS
  if (fresh) return storiesCache.rows
  if (storiesCache.rows) {
    scheduleStoriesRefresh(db)
    return storiesCache.rows
  }
  return buildStories(db)
}

/** 读边界兜底：JSON 缓存里的预测行可能仍是修复前写下的脏文本
 *  （当前库 stories/entities.forecast 各 24/10 条命中），reads 前原位复刻一份干净对象，
 *  不改缓存本体、不补写内容。与 access.mjs 的 DB 投影读边界同口径（同一共享实现）。 */
function cleanForecastEventForRead(e) {
  if (!e || typeof e !== 'object') return e
  const out = { ...e }
  if (typeof out.title === 'string') out.title = stripInternalIdText(out.title)
  if (typeof out.rationale === 'string') out.rationale = stripInternalIdText(out.rationale)
  if (typeof out.resolutionSource === 'string') out.resolutionSource = stripInternalIdText(out.resolutionSource)
  if (typeof out.falsification === 'string') out.falsification = stripInternalIdText(out.falsification)
  if (out.verdict && typeof out.verdict === 'object' && typeof out.verdict.note === 'string') {
    out.verdict = { ...out.verdict, note: stripInternalIdText(out.verdict.note) }
  }
  return out
}

/** 事件账（today/ledger 用）：去掉价格字段与大数组；文本先过读边界清洗再走可见性谓词。 */
function eventForecast(forecast, { pendingOnly = false } = {}) {
  if (!forecast) return null
  // JSON 明细与 forecast_events 聚合共用同一谓词（含 resolutionSource）。
  const pass = (e) => visibleForecastPredicate(e)
  const events = (forecast.events ?? []).map(cleanForecastEventForRead).filter((e) => pass(e) && (pendingOnly ? !e.verdict : true))
  const out = { at: forecast.at ?? null, events }
  if (!pendingOnly && Array.isArray(forecast.graded)) {
    const graded = forecast.graded.map(cleanForecastEventForRead).filter(pass)
    if (graded.length) out.graded = graded
  }
  return out
}

function hasEventForecast(f) {
  return !!f && ((f.events?.length ?? 0) > 0 || (f.graded?.length ?? 0) > 0)
}

/** today/ledger 只需要“id → 名称”来解析更新流里的 SourceChip；1971 条全字段 ≈ 570KB，
 *  只给 id+name 约 100KB。story 页用 usedSources（被 target 事件引用的全字段子集）。 */
function allSourceNames(db) {
  if (sourcesCache.rows && Date.now() - sourcesCache.at < CACHE_TTL_MS) return sourcesCache.rows
  // 四字段：SourceChip 要 name + tier 着色 + score 分档；note/url 是长字段，today/ledger 用不到。
  const rows = db.prepare(`SELECT id, name, tier, score FROM sources ORDER BY id ASC`).all()
  sourcesCache = { at: Date.now(), rows }
  return rows
}

function usedSources(db, sourceIds) {
  if (!sourceIds.length) return []
  const placeholders = sourceIds.map(() => '?').join(',')
  return db.prepare(`SELECT ${COMPACT_SOURCE_COLS} FROM sources WHERE id IN (${placeholders})`).all(...sourceIds)
}

/** 全站 pending 证据集（feed 的「预测依据」/段内置顶判据）；只给 id，不给预测正文。
 *  价格已停用但历史 evidence 仍可能被 feed 行引用，故一并收集，保持与全量 state 同口径。 */
function evidenceIdsOf(forecast) {
  if (!forecast) return []
  const set = new Set()
  for (const e of [...(forecast.events ?? []), ...(forecast.graded ?? [])]) {
    if (!e.verdict) for (const id of e.evidenceEventIds ?? []) set.add(id)
  }
  return [...set]
}

/** 全站 Lite：只给 id/kind/title/... + eventTotal + 空 events，
 *  **不带 forecast/events 正文**。供 /watchlist 的关注标题与 /event 的 ensureStockTopic
 *  查找实体；两页因此不再拉 15MB /api/state。约 250KB（699 story）。 */
let liteCache = { at: 0, payload: null }
function buildLite(db) {
  const allTopics = db.prepare(`SELECT * FROM stories WHERE kind='topic' ORDER BY position ASC, id ASC`).all()
  // macro：8 个下线 IDX 不进视图；个股整类不组装（665 只空壳不再进 today/ledger）。
  const macro = isMacro()
  const topics = macro ? allTopics.filter((t) => !isHiddenStoryId(t.id)) : allTopics
  const entities = macro ? [] : db.prepare(`SELECT * FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL ORDER BY featured DESC, ref ASC`).all()
  const counts = visibleEventCounts(db)
  const stories = []
  for (const t of topics) {
    const meta = topicMeta(t)
    const n = counts.topics.get(t.id) ?? 0
    stories.push({ ...meta, events: [], eventTotal: n, eventsTruncated: n > 0 })
  }
  for (const e of entities) {
    const meta = stockMeta(e)
    const n = counts.stocks.get(e.ref) ?? 0
    stories.push({ ...meta, events: [], eventTotal: n, eventsTruncated: n > 0 })
  }
  const payload = { view: 'lite', stories, sources: [], meta: { view: 'lite', generatedAt: stamp() } }
  liteCache = { at: Date.now(), payload }
  return payload
}

function viewLite(db) {
  const fresh = liteCache.payload && Date.now() - liteCache.at < CACHE_TTL_MS
  if (fresh) return liteCache.payload
  if (liteCache.payload) {
    if (!liteRefreshScheduled) {
      liteRefreshScheduled = true
      setTimeout(() => {
        liteRefreshScheduled = false
        try { buildLite(db) } catch (err) { console.log(`[view] background lite refresh failed: ${err?.message ?? err}`) }
      }, 0)
    }
    return liteCache.payload
  }
  return buildLite(db)
}

function viewToday(db) {
  const rows = loadStories(db)
  const stories = []
  for (const r of rows) {
    const forecast = eventForecast(r.forecast, { pendingOnly: true })
    const pending = forecast?.events ?? []
    // 34 个专题**全部保留**（哪怕当前无 pending）：页面/对账都以 34 为全集，
    // 少发不会让 extractPending 多算，却会让计数与「专题总览」口径分叉。
    // 个股：无 pending 且无任何 evidence 才跳过；只要被 feed 行引用过（含历史价格 evidence），
    // 就保留 Lite + `evidenceEventIds`，否则段内置顶/「预测依据」会漏（实测缺 104 个 id）。
    const evidenceEventIds = evidenceIdsOf(r.forecast)
    if (r.meta.kind === 'stock' && pending.length === 0 && evidenceEventIds.length === 0) continue
    stories.push({
      ...r.meta,
      ...(evidenceEventIds.length ? { evidenceEventIds } : {}),
      forecast: { at: r.forecast?.at ?? null, events: pending },
    })
  }
  return { view: 'today', stories, sources: allSourceNames(db), meta: { view: 'today', generatedAt: stamp() } }
}

function viewLedger(db) {
  const rows = loadStories(db)
  const stories = []
  const ledgerTotals = { event: { hit: 0, miss: 0, partial: 0, unverifiable: 0, pending: 0 } }
  const macro = isMacro()
  // full 保持全库对账口径；macro 只汇总本次实际下发的可见专题，不能把隐藏 IDX / 个股旧账算进来。
  const totalRecords = macro ? null : forecastRecordsByStory(db)
  for (const r of rows) {
    const forecast = eventForecast(r.forecast)
    // 34 个专题全部保留（无事件账也给空 forecast/record，供 tabs/品类计数与对账）；
    // 个股只在确有事件账时保留（665 只全发会白增 ~1MB，且它们对账本页没有行）。
    if (r.meta.kind === 'stock' && !hasEventForecast(forecast)) continue
    stories.push({ ...r.meta, forecast: forecast ?? { at: null, events: [] }, record: r.record })
  }
  for (const rec of (macro ? stories.map((story) => story.record) : totalRecords.values())) {
    for (const k of ['hit', 'miss', 'partial', 'unverifiable', 'pending']) {
      ledgerTotals.event[k] += Number(rec?.event?.[k] ?? 0)
    }
  }
  // `/api/state` 的 meta.ledgerTotals 是**扁平** `{pending,hit,partial,miss,unverifiable}`，
  // NewsProvider 直接把它塞进 Context，ForecastLedger 读 `.hit`。视图若只给嵌套
  // `{event,price}`，页面会拿到 undefined。故两者并出：扁平=事件+价格合计（兼容旧消费方），
  // 嵌套=对账/新口径（可用）。
  const flatTotals = { pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0 }
  for (const k of Object.keys(flatTotals)) flatTotals[k] += Number(ledgerTotals.event[k] ?? 0)
  return { view: 'ledger', stories, sources: allSourceNames(db), meta: { view: 'ledger', generatedAt: stamp(), ledgerTotals: { ...flatTotals, event: ledgerTotals.event } } }
}

function targetFor(db, id) {
  const rows = loadStories(db)
  const target = rows.find((r) => r.meta.id === id)
  if (!target) return null
  // storyEventsFull 返回 {id,eventTotal,events}（不是裸数组，修正）。
  // 同一 id 60s 内复用（storyEventsFull 对每条事件发 4 条预备查询，300 条 ≈1.2k SQL）。
  // 过期时先回旧数据、后台重建（同款SWR，冷启动无缓存仍走同步路径）。
  const cachedEvents = storyEventsCache.get(id)
  let full
  if (cachedEvents && Date.now() - cachedEvents.at < CACHE_TTL_MS) {
    full = cachedEvents.full
  } else if (cachedEvents) {
    full = cachedEvents.full
    if (!storyEventsRefreshing.has(id)) {
      storyEventsRefreshing.add(id)
      setTimeout(() => {
        storyEventsRefreshing.delete(id)
        try { storyEventsCache.set(id, { at: Date.now(), full: storyEventsFull(db, id) }) } catch (err) { console.log(`[view] background story refresh failed (${id}): ${err?.message ?? err}`) }
      }, 0)
    }
  } else {
    full = storyEventsFull(db, id)
    storyEventsCache.set(id, { at: Date.now(), full })
  }
  const allEvents = Array.isArray(full) ? full : (full?.events ?? [])
  const eventTotal = Array.isArray(full) ? full.length : (full?.eventTotal ?? allEvents.length)
  const truncated = allEvents.length > MAX_STORY_EVENTS
  // 截断必须保留**最新**事件（否则首页/预渲染的 latest marker 永远找不到；故事页
  // 也看不到最近 3 个月）。storyEventsFull 按日期升序，故取尾部。
  const shown = truncated ? allEvents.slice(-MAX_STORY_EVENTS) : allEvents
  const sourceIds = [...new Set(shown.flatMap((e) => e.sourceIds ?? []))]
  // 全量口径：头部“时间/信源”不能用已加载 300 条冒充全量。
  const allSourceIds = new Set(allEvents.flatMap((e) => e.sourceIds ?? []))
  const dates = allEvents.map((e) => String(e.date ?? '').slice(0, 10)).filter(Boolean).sort()
  const firstEventDate = dates[0] ?? undefined
  const lastEventDate = dates[dates.length - 1] ?? undefined
  // macro 的 target.forecast 已来自账本表事件投影；full 保持缓存形状并只删逐行价格历史。
  const forecast = target.forecast
    ? (isMacro()
      ? eventForecast(target.forecast)
      // full 回滚态：JSON 缓存读路径同样过读边界清洗（事件条 + 价格条 rationale/verdict note）。
      : {
          ...target.forecast,
          ...(Array.isArray(target.forecast.events) ? { events: target.forecast.events.map(cleanForecastEventForRead) } : {}),
          ...(Array.isArray(target.forecast.graded) ? { graded: target.forecast.graded.map(cleanForecastEventForRead) } : {}),
          ...(Array.isArray(target.forecast.graded) ? { graded: target.forecast.graded.map(cleanForecastEventForRead) } : {}),
        })
    : null
  // 个股 target 的 analysis 在 entities 表（不在 stories/Lite 里）；只给 target 补，不塞进 665 个 Lite。
  let analysis = null
  if (target.meta.kind === 'stock') {
    const row = db.prepare(`SELECT ticker, analysis FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`).all()
      .find((r) => stockStoryId(r.ticker) === id)
    analysis = row?.analysis ? jsonParse(row.analysis, null) : null
  }
  const story = {
    ...target.meta,
    ...(analysis ? { analysis } : {}),
    events: shown,
    eventTotal,
    ...(firstEventDate ? { firstEventDate, lastEventDate } : {}),
    sourceTotal: allSourceIds.size,
    eventsTruncated: truncated,
    ...(forecast ? { forecast } : {}),
    ...(target.record ? { record: target.record } : {}),
  }
  // 其余 story 只给元数据（供相关专题 Jaccard / knownTickers），不带 forecast/events。
  const others = rows.filter((r) => r.meta.id !== id).map((r) => r.meta)
  return {
    view: 'story',
    stories: [story, ...others],
    sources: usedSources(db, sourceIds),
    meta: { view: 'story', generatedAt: stamp() },
  }
}

/** 启动预热：首击冷建 forecast 约 1.4s（37 个缓存缺失走一次全站建图），
 *  在 listen 后 1.5s 后台跑一次，避免首个真实用户/对账脚本吃冷启动。失败静默、下个请求重试。 */
export function warmViews(db) {
  try {
    loadStories(db)
    viewLite(db)
  } catch { /* 预热失败不影响服务，首个请求会重建 */ }
}

/**
 * @param {{db: import('node:sqlite').DatabaseSync}} ctx
 */
export function handleView(req, res, url, { db }) {
  if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET' })
    res.end()
    return
  }
  const pathname = url.pathname
  // 视图构建耗时（DB 查询 + 组装；不含 JSON 序列化，后者在 sendJson 内单独计时）。
  const buildStart = performance.now()
  const send = (payload, extra) => sendJson(req, res, payload, { route: pathname, buildMs: performance.now() - buildStart, ...extra })
  try {
    if (pathname === '/api/view/lite') return send(viewLite(db), { cacheAgeMs: cacheAgeOf(liteCache.at) })
    if (pathname === '/api/view/today') return send(viewToday(db), { cacheAgeMs: cacheAgeOf(storiesCache.at) })
    if (pathname === '/api/view/ledger') return send(viewLedger(db), { cacheAgeMs: cacheAgeOf(storiesCache.at) })
    const m = pathname.match(/^\/api\/view\/story\/([^/]+)\/?$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const payload = targetFor(db, id)
      if (!payload) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'not_found', view: 'story' }))
        return
      }
      return send(payload, { cacheAgeMs: cacheAgeOf(storyEventsCache.get(id)?.at) })
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'unknown_view' }))
  } catch (err) {
    console.log(`[view] ${pathname} failed: ${err?.stack || err}`)
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'view_failed' }))
  }
}
