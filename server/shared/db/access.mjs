// 规范化数据访问层。
//
// 对上（server/index.mjs）保持与旧 JSON-blob 模型完全一致的契约：
//   assembleState() -> { stories: [...带 events[] 的专题/个股], sources, meta, savedAt }
//   persistState(state) -> 把上述形状拆解写入规范化表
// 对下使用 events/stories/story_events/event_entities/event_subject_tags/event_sources/entities。
//
// 关键设计：
//   - 专题（stories 表，kind='topic'）通过 story_events 拥有事件。
//   - 个股不是 story 行，而是实体视图：从 entities(tracked=1) 读出，事件由 event_entities 关联。
//     读取时把它们"组装"成与旧前端兼容的 kind:'stock' 虚拟 story（events 已填好），
//     写入时把 kind:'stock' 的 story 路由回 entities 行。
//   - 事件的 tags/tickers/sourceIds 在事件表之外，按并集写入（INSERT OR IGNORE），
//     因为同一条事件可被多个专题/个股共享，任何一方提供的标注都不应覆盖另一方。

import { writeEvidence } from './evidence.mjs'
import { projectCorrection, readTimeline } from './timeline.mjs'
import { ensureSchemaExtras } from './schema-extras.mjs'
import {
  buildWriteStmts, deleteStoryRow, detachEntityFromEvent, detachEventFromStory,
  linkEventToStory, touchStateSavedAt, upsertSourceRow, writeTopic,
} from './write-statements.mjs'

import { DatabaseSync } from 'node:sqlite'
import { ensureBaseSchema } from './schema.mjs'
import { createHash } from 'node:crypto'
import { STOCK_TOPICS, makeStockTopicStory, isLegacyStockQuery, isCoreMarketTicker, stockQueryFor } from '../../modules/process/stock-topics.mjs'
import { TICKER_ENTITY_TERMS, COMMODITY_ENTITY_TERMS, buildDynamicEntityTerms, linkVerdict, buildNameIndex, resolveCompany, buildTickerBaseIndex, normalizeEntity, isShortEntityKey } from '../../modules/process/ticker-entities.mjs'
import { canonicalTicker } from '../../modules/process/ticker-canonical.mjs'
// ticker 归一化单一真源（结构审计 -A-1）：别名沿用本文件历史函数名，
// 调用点不动。本文件口径 = 只收 string（非 string 走 String(t ?? '') 语义，与收敛前逐字节等价）。
import { normalizeTickerCore as normalizeTicker } from '../../modules/process/ticker-core.mjs'
import { isValidCoord, placePrecision, normalizeKeywords, normalizeQuantities, clampSourceQuote, forecastWindowEnd, ENTITY_STARTED_AT_CLAMP, stripInternalIds } from '../../modules/process/util.mjs'
import { meterToday } from '../metering.mjs'
import { mergeBars } from '../../modules/collect/datapro.mjs'
// 组装缓存 TTL 旋钮真源。limits.mjs 只依赖 env.mjs/util.mjs，故此向 import 无环。
import { LIMITS } from '../limits.mjs'
// 产品模式闸（宏观转向，v0.4）：读路径的隐藏/去价格化
// 与写路径的实体链接闸都从这里取口径（叶子模块，无环）。
import {
  isMacro,
  isHiddenStoryId,
  isMacroRedlineText,
  isVisibleMacroEvent,
  isVisibleMacroForecast,
  recordMacroGateRejection,
  HIDDEN_STORY_IDS,
} from '../mode.mjs'

export { ensureSchemaExtras }
export {
  buildWriteStmts, deleteStoryRow, detachEntityFromEvent, detachEventFromStory,
  insertSourceIfAbsent, linkEventToStory, touchStateSavedAt, upsertSourceRow, writeStoryRow,
} from './write-statements.mjs'

// SQLite 与 JS 必须共享同一套宏观可见性逻辑。UDF 让 COUNT、keyset 候选页和详情
// 在取数前过滤，避免“先 LIMIT 再 JS 筛”造成缺行、游标跳行和跨页数字分叉。
const macroPolicyFnReady = new WeakSet()
export function ensureMacroPolicyFns(db) {
  if (typeof db?.function !== 'function' || macroPolicyFnReady.has(db)) return
  db.function('bl_macro_story_ok', { deterministic: true }, id => isHiddenStoryId(id) ? 0 : 1)
  db.function('bl_macro_event_ok', { deterministic: true }, (hidden, title, summary) => (
    isVisibleMacroEvent({ macro_hidden: hidden, title, summary }) ? 1 : 0
  ))
  db.function('bl_macro_forecast_ok', { deterministic: true }, (title, rationale, resolutionSource) => (
    isVisibleMacroForecast({ title, rationale, resolutionSource }) ? 1 : 0
  ))
  macroPolicyFnReady.add(db)
}
export const macroEventVisibleSql = (alias = 'ev') =>
  `bl_macro_event_ok(COALESCE(${alias}.macro_hidden, 0), ${alias}.title, ${alias}.summary) = 1`
export const macroForecastVisibleSql = () =>
  'bl_macro_forecast_ok(title, rationale, resolution_source) = 1'

const FEATURED_TICKERS = new Set(Object.keys(STOCK_TOPICS))

let dbSingleton = null

// 开库遇锁的退避序列。背景实测：server.err.log 记录 8 次
// 'database is locked'（errcode 5），其中一次从 openDb → ensureSchemaExtras 抛出
// **未捕获异常**，把进程直接打死（index.mjs 的 listen 回调里 restoreTasks 无保护）。
// 两条锁逃逸路径：
//   ① `PRAGMA journal_mode=WAL` 的写升级**不吃 busy_timeout**（SQLite 对 journal_mode
//      变更立即回 BUSY，不等待）——web/worker/CLI 同时拉起时最容易撞上；
//   ② 建表种子/迁移写入是普通语句，受 busy_timeout=15000 保护，但另一进程持锁超 15s
//      （长事务 cron）仍会抛出。
// 对策：journal_mode 只在实测非 wal 时才发（WAL 是库文件持久属性，稳态下该 PRAGMA
// 退化为读，零锁需求）；再对「打开 + 建表种子」整体做有限次退避重试，失败先 close
// 半开连接（不 close 会漏文件句柄并持续持锁）再重试。
const OPEN_DB_RETRY_DELAYS_MS = [0, 250, 750, 2000, 5000]
// 「库被写锁占住」的判据 + 同步退避。**导出**：任务队列的 finishTask
// 要用同一判据做重试（task-queue.mjs）——同一语义两套实现必然漂移，故此处是单一真源。
export const isDbBusyError = (err) => /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? err))
// 同步退避（openDb 是同步契约，调用方按同步使用）。Atomics.wait 是 Node 主线程可用的
// 同步睡眠原语；仅启动/重试路径使用，总等待上界 8s，不进入请求热路径。
export function sleepSyncMs(ms) {
  if (!(ms > 0)) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function openDb(dbPath) {
  if (dbSingleton) return dbSingleton
  let lastErr = null
  for (let attempt = 0; attempt < OPEN_DB_RETRY_DELAYS_MS.length; attempt++) {
    sleepSyncMs(OPEN_DB_RETRY_DELAYS_MS[attempt])
    let db = null
    try {
      db = new DatabaseSync(dbPath)
      // busy_timeout 必须先设：其后语句才有锁等待（journal_mode 例外，见上）。
      //
      
      // 机制：node:sqlite 是**同步**驱动 ⇒ 锁等待的每一毫秒都直接冻结本进程的 event loop
      
      // 库副本实测矩阵（holder 持锁 H / waiter 一次写）：
      //   T=15000：H≤10000 全部「等到并成功」（H=10000 ⇒ 冻 9,665ms），H=20000 冻 15,976ms 后失败
      //   T=5000 ：H≤5000 等到并成功（H=5000 ⇒ 冻 4,711ms），H≥10000 冻 5,393ms 后失败
      //   T=3000 ：H≤3000 成功，H=5000 起失败，最坏冻 3,245ms
      //   T=2000 ：H≤2000 成功，H=3000 起失败，最坏冻 2,189ms
      // 取舍（为什么不是 2000）：2000 会把「3~5s 的持锁」从"等一下就能成功"变成失败，
      // 而 3~5s 正是**本进程自己**最长单次写（tick 末尾全量写回 persistState 实测
      // 1,179.5~1,367.5ms，见 backendstall-roi-write-shape.mjs）加上机器抖动/库增长后的量级，
      // 也是 worker 侧公告/表态写入的量级；5000 对这条留了 ≥3× 余量，代价只是最坏冻结
      // 比 2000 多 ~3.2s。故取 3000~5000 折中带的**上界 5000**。
      // 已知代价（**不粉饰**）：worker.mjs 的管理表态重建是**单个 BEGIN IMMEDIATE 长事务**，
      // 库副本实测 rebuild 11,834ms、扣掉其内部 assembleState(2,453ms) ⇒ **持锁 ≈9.4s**。
      // 这类 5s 以上的持锁在 5000 下不再「等到并成功」：单次尝试的写会失败（调用方行为见下）。
      //   · cron 检查点/tick 末尾写：已有 try/catch → 打 `checkpoint failed (non-fatal)` / 跳过本 tick
      //   · task_queue 认领/收尾/续租：retryOnBusySync 会退避重试（首项 0），通常在第 2 次成功
      //   · POST /api/state（浏览器保存）：返回 5xx，前端标脏并在下次轮询重试（既有机制）
      // 真正的治本是让 worker 那个长事务分段提交（不在本次允许改的文件范围内，已记入报告）。
      // 另一个实测事实：persistState 那条路径（SAVEPOINT → 先读 entities → 再写）在别的进程
      // 持写锁时**立刻** database is locked（1~25ms，SQLite 不给等），所以它从来不是 15s 冻结的
      // 来源——本行改动影响的是「纯写」路径（task_queue/行情/回填/analytics CLI 等）。
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
      const mode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '').toLowerCase()
      if (mode !== 'wal') db.exec('PRAGMA journal_mode=WAL;')
      ensureBaseSchema(db)
      ensureSchemaExtras(db)
      dbSingleton = db
      return db
    } catch (err) {
      lastErr = err
      try { db?.close() } catch { /* 半开连接关闭失败不掩盖原始错误 */ }
      if (!isDbBusyError(err)) throw err
      console.warn(`[db] openDb 第 ${attempt + 1}/${OPEN_DB_RETRY_DELAYS_MS.length} 次遇锁（${err?.message ?? err}），退避重试`)
    }
  }
  throw lastErr
}

function freshPayload(row, maxAgeMs) {
  if (!row) return null
  if (maxAgeMs != null && Date.now() - Number(row.fetched_at) > maxAgeMs) return null
  return jsonParse(row.payload, null)
}

// stock_market 读写：payload 为任意 JSON；maxAgeMs 内视为新鲜返回，否则 null。
export function readMarket(db, ticker, kind, maxAgeMs) {
  const row = db.prepare(`SELECT payload, fetched_at FROM stock_market WHERE ticker = ? AND kind = ?`).get(ticker, kind)
  return freshPayload(row, maxAgeMs)
}

export function writeMarket(db, ticker, kind, payload) {
  db.prepare(`INSERT INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(ticker, kind) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
    .run(ticker, kind, JSON.stringify(payload), Date.now())
}

// commodity_market 读写：payload 为任意 JSON；maxAgeMs 内视为新鲜返回，否则 null。
// 与 readMarket/writeMarket 同构，只是无实体外键（nf_/ccmn 非 entities 的 ticker）。
export function readCommodityMarket(db, symbol, kind, maxAgeMs) {
  const row = db.prepare(`SELECT payload, fetched_at FROM commodity_market WHERE symbol = ? AND kind = ?`).get(symbol, kind)
  return freshPayload(row, maxAgeMs)
}

export function writeCommodityMarket(db, symbol, kind, payload) {
  db.prepare(`INSERT INTO commodity_market (symbol, kind, payload, fetched_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(symbol, kind) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
    .run(symbol, kind, JSON.stringify(payload), Date.now())
}

// 管理层结构化表态旁路读写。
export function readManagementStatements(db, ticker, limit = 5) {
  const rows = db.prepare(`
    SELECT id, ticker, date, source_type, source_title, quote, summary, actions, url, updated_at
    FROM management_statements
    WHERE ticker = ?
    ORDER BY date DESC, updated_at DESC
    LIMIT ?
  `).all(ticker, limit)
  return rows.map((r) => ({
    id: r.id,
    ticker: r.ticker,
    date: r.date,
    sourceType: r.source_type,
    sourceTitle: r.source_title,
    quote: r.quote,
    summary: r.summary,
    actions: jsonParse(r.actions, []),
    url: r.url,
    updatedAt: r.updated_at,
  }))
}

export function upsertManagementStatement(db, row) {
  const nowIso = new Date().toISOString()
  const actions = Array.isArray(row.actions) ? row.actions : []
  db.prepare(`
    INSERT INTO management_statements
      (id, ticker, date, source_type, source_title, quote, summary, actions, url, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      date=excluded.date,
      source_type=excluded.source_type,
      source_title=excluded.source_title,
      quote=excluded.quote,
      summary=excluded.summary,
      actions=excluded.actions,
      url=excluded.url,
      updated_at=excluded.updated_at
  `).run(
    row.id,
    row.ticker,
    row.date ?? null,
    row.sourceType ?? 'event',
    row.sourceTitle ?? null,
    row.quote ?? null,
    row.summary ?? null,
    JSON.stringify(actions),
    row.url ?? null,
    nowIso,
    nowIso,
  )
}

// （实锤）：stock_market history 的 mergeBars
// 累积写。调用方模式是「读旧 bars → await 上游补新 → merge → 写回」，await 期间
// cron/另一请求可能已合入新 bar，用陈旧 existing 覆盖会丢 bar。合并必须放进
// BEGIN IMMEDIATE 写事务：事务内重读最新 bars 再 merge 写回；SQLite 单写者语义
// 同时兜住 Step 3 web/worker 双进程（WAL + busy_timeout=15s 在 openDb 已设）。
// 全程同步（无 await），事务段毫秒级，不跨事件循环持有写锁。
export function mergeStockHistoryBars(db, ticker, incomingBars, cap = 260) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const existing = readMarket(db, ticker, 'history', null)?.bars ?? []
    const merged = mergeBars(existing, incomingBars)
    // 加长序列守卫（backlog @ 「5年历史升格」原文：「>260根时保长不截」）：
    // 存量或入参已是深历史（>cap ≈1 年交易日）时不截断——否则 5 年升格回填的结果会在
    // 下一次增量合并被 slice(-cap) 打回 260 根（~90 日窗口），升格白做。
    // 正常 90 日窗口口径不变：浅存量 + 短入参增量（每日 cron / 过期补新）仍按窗口截断防膨胀。
    const capped = merged.length > cap && (existing.length > cap || incomingBars.length > cap)
      ? merged
      : merged.slice(-cap)
    writeMarket(db, ticker, 'history', { bars: capped })
    db.exec('COMMIT')
    return capped
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* 回滚失败仅说明连接已坏，原错误照抛 */ }
    throw err
  }
}

// spot-daily bar 合并（A3）：按 date 去重（同日以新价覆盖，幂等——同日重复
// 跑/重试不追加重复 bar），date 升序，封顶 1300 根（≈5 年工作日；档 2 LBMA
// 贵金属 5 年深历史入 spot-daily——原 400 根 ≈1.6 年放不下 5 年回填，扩容到 5 年口径，
// 与 stock history slice(-260) 同精神）。商品现货日更，每自然日最多一根 bar。
// publishDate 兼容 YYYY-MM-DD 与 YYYY/MM/DD 两种写法，统一归一为 YYYY-MM-DD。
export function mergeSpotDailyBars(existing, incoming) {
  const byDate = new Map()
  for (const b of [...(existing ?? []), ...(incoming ?? [])]) {
    const day = String(b?.date ?? '').replace(/\//g, '-').slice(0, 10)
    const price = Number(b?.price)
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(price) && price > 0) {
      byDate.set(day, { date: day, price })
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-1300)
}

// company_fundamentals 读写：与 stock_market 同构的旁路表（TTM 财务日频易变，
// 不进 story 视图）。payload = fetchYahooFinancials 的结构化字段子集（financial/
// profile/earnings 三块）；maxAgeMs 内视为新鲜返回，否则 null。
export function readCompanyFundamentals(db, ticker, maxAgeMs) {
  const row = db.prepare(`SELECT payload, fetched_at FROM company_fundamentals WHERE ticker = ?`).get(ticker)
  return freshPayload(row, maxAgeMs)
}

/** 原始行（payload + fetchedAt）：/api/stock/fundamentals 需要透出采集时间；
 *  readCompanyFundamentals 只回 payload，故单开一个只读 helper（不设 TTL——陈旧与否由端点诚实透出）。 */
export function readCompanyFundamentalsRow(db, ticker) {
  const row = db.prepare(`SELECT payload, fetched_at FROM company_fundamentals WHERE ticker = ?`).get(ticker)
  if (!row) return null
  return { payload: jsonParse(row.payload, null), fetchedAt: Number(row.fetched_at) }
}

// company_factors 读写：与 company_fundamentals 同构旁路（要素快照，见 v17 注释）。
export function readCompanyFactors(db, ticker, maxAgeMs) {
  const row = db.prepare(`SELECT payload, fetched_at FROM company_factors WHERE ticker = ?`).get(ticker)
  return freshPayload(row, maxAgeMs)
}

export function writeCompanyFactors(db, ticker, payload) {
  db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
    .run(ticker, JSON.stringify(payload), Date.now())
}

// ── 产业链上游信号（旁路读）─────────────────────────────────────
// 取 to_ref（公司 ticker）在 entity_relations 里的上游边，JOIN 出这些 from_ref（商品实体）
// 近期挂上的富化事件，供个股预测 prompt 注入。只读、绝不写 story.events。
// limits: { upstreamMaxPerEdge, upstreamMaxEvents, upstreamExcludeCalendar,
//           upstreamMaxAgeDays, upstreamPreferPrice }（来自 LIMITS.forecast）。

/**
 * 上游信号挑选（纯函数，可离线直测，export供断言）。
 *
 * 背景：旧实现把 SQL 的
 * 「ORDER BY ev.date DESC + 每条边取最近 2 条」直接当语义用，而 `events.date` 是 TEXT
 * 且**格式混用**——日历行是 ``（纯日期、且是未来「预计」日），新闻是
 * `T04:29:06Z`（时间戳）。字符串降序下未来日期的日历行恒排最前，把真新闻
 * 挤出槽位：全库实测 47 条边 / 80 个槽位里 **25 个（31%）被 srv-cal-* 占满**；
 * 紫金矿业（2899.HK）黄金边的两个槽位全是「Bellevue Gold财报日（预计 09-22）」，而
 * 「美联储加息…金价跌至 4310 美元/盎司」正排在其后——恰好是那轮金价见顶回落。
 *
 * 修复（各自可关，关掉即回旧行为）：
 *   ① 新鲜度门槛：只保留 cutoffDay 之后的信号（null=不限）；
 *   ② 每条边内排序：先「价格类优先」（含数字 + 价/涨跌/% 等词 → 真驱动排在
 *      「某公司提交股东大会通知」之前），再按 ISO 日（substr(date,1,10)）降序，
 *      最后原始 date 串 tie-break（同日内时间戳相对稳定、结果可复现）；
 *   ③ 日历行剔除在 SQL 侧（`ev.id NOT LIKE 'srv-cal-%'`），本函数不重复判定。
 *
 * @param {Array<{from_ref:string,kind:string,date:string,title?:string,summary?:string}>} rows
 * @param {{maxPerEdge?:number,maxEvents?:number,cutoffDay?:string|null,preferPrice?:boolean}} opts
 */
export function pickUpstreamSignals(rows, opts = {}) {
  const maxPerEdge = Math.max(1, Number(opts?.maxPerEdge) || 2)
  const maxEvents = Math.max(1, Number(opts?.maxEvents) || 6)
  const cutoffDay = opts?.cutoffDay && /^\d{4}-\d{2}-\d{2}$/.test(String(opts.cutoffDay)) ? String(opts.cutoffDay) : null
  const preferPrice = opts?.preferPrice !== false
  // 「价格类」判据：必须带数字，且带价格/涨跌语义词（与 buildUpstreamPrompt 呈现的字段同源）
  const PRICE_RE = /(价格|价|元|美元|吨|盎司|涨|跌|升|降|突破|跌破|新高|新低|美分|基点|%)/
  const dayOf = (r) => String(r?.date ?? '').slice(0, 10)
  const isPriceLike = (r) => {
    const text = `${r?.title ?? ''} ${r?.summary ?? ''}`
    return /\d/.test(text) && PRICE_RE.test(text)
  }
  // 每条边（from_ref+kind）各取最近 maxPerEdge 条——不能整体 LIMIT maxEvents，否则
  // 日期密集的某条边会淹没其他边（上游信号要覆盖到不同商品/传导方向）。
  const byEdge = new Map()
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue
    if (cutoffDay && dayOf(r) < cutoffDay) continue // 新鲜度门槛（归一化到 ISO 日再比）
    const key = `${r.from_ref}|${r.kind}`
    const list = byEdge.get(key) ?? []
    list.push(r)
    byEdge.set(key, list)
  }
  const out = []
  for (const list of byEdge.values()) {
    list.sort((a, b) => {
      if (preferPrice) {
        const pa = isPriceLike(a) ? 1 : 0
        const pb = isPriceLike(b) ? 1 : 0
        if (pa !== pb) return pb - pa
      }
      const da = dayOf(a)
      const db = dayOf(b)
      if (da !== db) return db.localeCompare(da)
      return String(b?.date ?? '').localeCompare(String(a?.date ?? ''))
    })
    out.push(...list.slice(0, maxPerEdge))
  }
  return out.slice(0, maxEvents)
}

export function readUpstreamSignals(db, toRef, limits = {}) {
  if (!toRef) return []
  const maxPerEdge = Math.max(1, Number(limits?.upstreamMaxPerEdge) || 2)
  const maxEvents = Math.max(1, Number(limits?.upstreamMaxEvents) || 6)
  // 默认口径 = limits.mjs forecast 段的默认值（剔除日历行 / 45 天新鲜度 / 价格类优先）；
  // 显式传 false / 0 可逐项回退旧行为（层信号等无参调用方与预测 prompt 同口径）。
  const excludeCalendar = limits?.upstreamExcludeCalendar !== false
  const ageDays = Number.isFinite(Number(limits?.upstreamMaxAgeDays)) ? Math.max(0, Number(limits.upstreamMaxAgeDays)) : 45
  const cutoffDay = ageDays > 0 ? new Date(Date.now() - ageDays * 86400000).toISOString().slice(0, 10) : null
  const sql = `
    SELECT er.from_ref, er.commodity_ref, er.kind, er.confidence, er.note,
           ev.date, ev.title, ev.summary, ev.id AS event_id
    FROM entity_relations er
    JOIN event_entities ee ON ee.entity_ref = er.from_ref
    JOIN events ev ON ev.id = ee.event_id
    WHERE er.to_ref = ? AND ev.enriched = 1
      ${excludeCalendar ? "AND ev.id NOT LIKE 'srv-cal-%'" : ''}
      ${cutoffDay ? 'AND substr(ev.date, 1, 10) >= ?' : ''}
    ORDER BY er.from_ref, er.kind, substr(ev.date, 1, 10) DESC, ev.date DESC
  `
  const rows = cutoffDay ? db.prepare(sql).all(toRef, cutoffDay) : db.prepare(sql).all(toRef)
  return pickUpstreamSignals(rows, {
    maxPerEdge, maxEvents, cutoffDay,
    preferPrice: limits?.upstreamPreferPrice !== false,
  })
}

// ── 关系边抽取写路径（五层归因）────────────
// 旁路纪律同上游信号：抽取边只进 /api/stock/layer-signals 与 forecast prompt，
// 绝不写 story.events（防前端签名→回传循环，stock_market 同款红线）。
// kind 白名单为本地镜像：两套互斥白名单由 entity-relations.mjs 落地
// COMPANY_RELATION_KINDS/COMMODITY_RELATION_KINDS 导出，
// 此处防 import 时序依赖（未落地时本模块不炸）；两处若漂移须按各自置顶注释对齐。
const COMPANY_RELATION_KINDS = new Set(['supplier', 'customer', 'competitor', 'partner', 'indirect'])
const COMMODITY_RELATION_KINDS = new Set(['input', 'output', 'substitute', 'complement'])
// confidence 分档序：high > medium > low；只升不降比较用。
const CONFIDENCE_RANK = { high: 3, medium: 2, low: 1 }

/**
 * 关系边幂等写（只升不降）：
 *  - PK 不冲突 → 直接插入（source='llm-extract'，created_at/updated_at 落入现时）；
 *  - 已有行 source='seed'（种子权威）→ 不覆盖；
 *  - 已有 confidence 不低于新值 → 不覆盖；
 *  - 仅当新 confidence 更高才 UPDATE note/evidence_url/confidence/updated_at（created_at 不回写）。
 * 校验（属 helper 段）：kind 白名单互斥（五枚举且非商品四类）、from_ref≠to_ref、
 * note 非空、confidence 可排序、evidence_url 非空且 http(s)（无 URL 拒写——
 * 表内恒不存在无 URL 边）。上限校验（note ≤ maxNoteChars）归调用方（LIMITS.relationExtract）。
 * 不 throw——返回结果供批循环日志；成功 { ok:true, action:'inserted'|'updated'|'unchanged',
 * reason? }，拒绝 { ok:false, reason:'invalid-edge'|'invalid-kind'|'self-ref'|'missing-url'|
 * 'invalid-url'|'invalid-confidence' }。
 * edge（data-pipeline 抽取脚本调用方契约）：
 *   { from_ref, to_ref, kind, note, confidence, evidence_url }
 */
export function upsertExtractedRelation(db, edge) {
  const need = (v) => typeof v === 'string' && v.trim() !== ''
  if (!edge || typeof edge !== 'object'
    || !need(edge.from_ref) || !need(edge.to_ref) || !need(edge.kind)
    || !need(edge.note) || !need(edge.confidence)) return { ok: false, reason: 'invalid-edge' }
  if (!COMPANY_RELATION_KINDS.has(edge.kind) || COMMODITY_RELATION_KINDS.has(edge.kind)) {
    return { ok: false, reason: 'invalid-kind' }
  }
  if (edge.from_ref === edge.to_ref) return { ok: false, reason: 'self-ref' }
  if (!Number.isFinite(CONFIDENCE_RANK[edge.confidence])) return { ok: false, reason: 'invalid-confidence' }
  if (!need(edge.evidence_url)) return { ok: false, reason: 'missing-url' }
  if (!/^https?:\/\//i.test(edge.evidence_url)) return { ok: false, reason: 'invalid-url' }

  const now = new Date().toISOString()
  const existing = db.prepare(
    `SELECT source, confidence FROM entity_relations WHERE from_ref = ? AND to_ref = ? AND kind = ?`
  ).get(edge.from_ref, edge.to_ref, edge.kind)
  if (existing) {
    if (existing.source === 'seed') return { ok: true, action: 'unchanged', reason: 'seed' }
    const curRank = CONFIDENCE_RANK[existing.confidence] ?? 0 // 未知档按最低（允许覆盖纠偏）
    if (curRank >= CONFIDENCE_RANK[edge.confidence]) {
      return { ok: true, action: 'unchanged', reason: 'confidence-not-higher' }
    }
    db.prepare(`UPDATE entity_relations
      SET note = ?, evidence_url = ?, confidence = ?, updated_at = ?
      WHERE from_ref = ? AND to_ref = ? AND kind = ?`)
      .run(edge.note, edge.evidence_url, edge.confidence, now, edge.from_ref, edge.to_ref, edge.kind)
    return { ok: true, action: 'updated' }
  }
  db.prepare(`INSERT INTO entity_relations
    (from_ref, to_ref, kind, note, evidence_url, source, confidence, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'llm-extract', ?, ?, ?)`)
    .run(edge.from_ref, edge.to_ref, edge.kind, edge.note, edge.evidence_url, edge.confidence, now, now)
  return { ok: true, action: 'inserted' }
}

/** 关系边读 helper：to_ref（受传导主体=个股 ticker）下全部边（种子+抽取），columns 全量。
 * 抽取脚本 dry-run 预览/T 账对账用；端点补 er-* 证据 url 同源直读。 */
export function listRelationEdges(db, toRef) {
  if (!toRef) return []
  return db.prepare(`
    SELECT from_ref, to_ref, kind, commodity_ref, note, evidence_url, source, confidence, created_at, updated_at
    FROM entity_relations WHERE to_ref = ? ORDER BY from_ref, kind`).all(toRef)
}

// ── 预测账本（forecast_events 落表，裁决层重建 v7）────────────────────────
//
// 被替换的预测只保留已裁决行，确保历史战绩不会随重新生成预测而变化。
const LEDGER_POPULATION_BASE = `pred_type='result' AND (superseded_at IS NULL OR verdict IS NOT NULL)`
export const LEDGER_POPULATION_WHERE = LEDGER_POPULATION_BASE +
  // macro 下 record / graded / pending / totals 共用同一文本闸；full 保持原 SQL。
  (isMacro() ? ` AND ${macroForecastVisibleSql()}` : '')

// These expressions are shared by the overview, global totals and per-story records.
// A superseded verdict contributes to history. A superseded pending row never does.
export const LEDGER_COUNTS_SQL = `
  SUM(CASE WHEN verdict='hit' THEN 1 ELSE 0 END) AS hit,
  SUM(CASE WHEN verdict='partial' THEN 1 ELSE 0 END) AS partial,
  SUM(CASE WHEN verdict='miss' THEN 1 ELSE 0 END) AS miss,
  SUM(CASE WHEN verdict='unverifiable' THEN 1 ELSE 0 END) AS unverifiable,
  SUM(CASE WHEN verdict IS NULL THEN 1 ELSE 0 END) AS pending`

export function ledgerEventTotals(db) {
  ensureMacroPolicyFns(db)
  // Include records without a visible story, too.
  const totals = db.prepare(`
    SELECT ${LEDGER_COUNTS_SQL}
    FROM forecast_events WHERE ${LEDGER_POPULATION_WHERE} AND kind='event'`).get()
  return {
    pending: Number(totals.pending ?? 0),
    hit: Number(totals.hit ?? 0),
    partial: Number(totals.partial ?? 0),
    miss: Number(totals.miss ?? 0),
    unverifiable: Number(totals.unverifiable ?? 0),
  }
}

function zeroAxes() {
  return { hit: 0, partial: 0, miss: 0, unverifiable: 0, pending: 0 }
}

function emptyRecord() {
  return {
    event: zeroAxes(),
    eventBySensitivity: { date_sensitive: zeroAxes(), date_insensitive: zeroAxes() },
    eventByPrecision: { day: zeroAxes(), week: zeroAxes(), month: zeroAxes() },
  }
}

const axes = Object.keys(zeroAxes())
function addAxes(dest, source) {
  for (const key of axes) dest[key] += Number(source[key] ?? 0)
}

export function forecastRecordsByStory(db, storyId = null) {
  ensureMacroPolicyFns(db)
  const only = storyId ? ' AND story_id = ?' : ''
  const args = storyId ? [String(storyId)] : []
  // 未迁移旧库与极简聚合夹具可能没有文本列；此时没有对聚合计数可施加的文本闸。
  // 当前宏观库三列齐备，record / graded / pending / totals 仍统一走完整可见性谓词。
  const forecastColumns = new Set(db.prepare('PRAGMA table_info(forecast_events)').all().map((c) => c.name))
  const hasForecastText = ['title', 'rationale', 'resolution_source'].every((name) => forecastColumns.has(name))
  const populationWhere = hasForecastText ? LEDGER_POPULATION_WHERE : LEDGER_POPULATION_BASE
  // At most six groups per story. Derive both breakdowns and the total from one read.
  const rows = db.prepare(`
    SELECT story_id,
      CASE WHEN date_sensitivity='date_insensitive' THEN 'date_insensitive' ELSE 'date_sensitive' END AS sensitivity,
      CASE WHEN date_precision='week' THEN 'week' WHEN date_precision='month' THEN 'month' ELSE 'day' END AS precision,
      ${LEDGER_COUNTS_SQL}
    FROM forecast_events WHERE kind='event' AND ${populationWhere}${only}
    GROUP BY story_id, sensitivity, precision`).all(...args)
  const records = new Map()
  for (const row of rows) {
    if (!records.has(row.story_id)) records.set(row.story_id, emptyRecord())
    const rec = records.get(row.story_id)
    addAxes(rec.event, row)
    addAxes(rec.eventBySensitivity[row.sensitivity], row)
    addAxes(rec.eventByPrecision[row.precision], row)
  }
  return records
}

// 同一库同一天的预测组装必须逐字节一致，保证 storySignature 稳定。
// 时间取 MAX(created_at)，数组显式排序；过期未裁决行只在读时投影进 graded。

const jsonArrParse = (v) => {
  if (!v) return []
  try {
    const a = JSON.parse(v)
    return Array.isArray(a) ? a : []
  } catch { return [] }
}

// ── market_flows 读写（港股信息补强）─────────────────────────────
/** 写一行市场资金日频（幂等：同 day 覆盖；payload 为 HKEX 解析结果）。 */
export function writeMarketFlow(db, day, payload, fetchedAt = Date.now()) {
  db.prepare(`INSERT INTO market_flows (day, payload, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
    .run(String(day).slice(0, 10), JSON.stringify(payload), fetchedAt)
}

/** 读最近 n 天（升序）。空/异常 → []。 */
export function readMarketFlows(db, days = 30) {
  try {
    const n = Math.max(1, Math.min(400, Number(days) || 30))
    return db.prepare(`SELECT day, payload, fetched_at FROM market_flows ORDER BY day DESC LIMIT ?`).all(n)
      .map((r) => ({ day: r.day, fetchedAt: Number(r.fetched_at), ...jsonParse(r.payload, {}) }))
      .sort((a, b) => a.day.localeCompare(b.day))
  } catch { return [] }
}

/** 最新一行（无数据 → null）。 */
export function readLatestMarketFlow(db) {
  try {
    const r = db.prepare(`SELECT day, payload, fetched_at FROM market_flows ORDER BY day DESC LIMIT 1`).get()
    if (!r) return null
    return { day: r.day, fetchedAt: Number(r.fetched_at), ...jsonParse(r.payload, {}) }
  } catch { return null }
}

/** forecast_events 表行 → ForecastEvent JSON 形状（pending/graded 通用；verdict 由本函数附带）。 */
export function eventRowToForecastEvent(r) {
  const evidenceIds = jsonArrParse(r.evidence_event_ids)
  // 宏观公开读面不下发证券代码；full 保持原字段。
  const tickers = isMacro() ? [] : jsonArrParse(r.tickers)
  // 读边界兜底：写边界 stripInternalIds 在才接入，且旧识别口径
  // 漏掉裸 epoch/关键词变体（当前库 281 条历史行、33 条仍在 /today 可见）——历史行不经重写不会
  // 自愈，故在**所有 DB 投影的单一出口**再剥一次（幂等、只删 ID 不编内容）。存量清洗脚本另跑。
  const cleanText = (v) => (v == null ? v : stripInternalIds(v))
  const out = {
    date: String(r.date ?? '').slice(0, 10),
    title: cleanText(r.title),
    // 预测生成日（与预计发生日并置展示）。created_at 落定后不变（裁决 UPDATE 不回写），
    // 组装确定性不受影响（同一库两次组装逐字节一致）。旧 JSON 回退路径无此字段 → 前端缺省不显。
    ...(r.created_at ? { created: String(r.created_at).slice(0, 10) } : {}),
    ...(r.rationale ? { rationale: cleanText(r.rationale) } : {}),
    ...(r.resolution_source ? { resolutionSource: cleanText(r.resolution_source) } : {}),
    ...(r.falsification && !(isMacro() && isMacroRedlineText(r.falsification)) ? { falsification: cleanText(r.falsification) } : {}),
    ...(r.confidence ? { confidence: r.confidence } : {}),
    predType: r.pred_type ?? 'result',
    dateSensitivity: r.date_sensitivity === 'date_insensitive' ? 'date_insensitive' : 'date_sensitive',
    datePrecision: r.date_precision === 'week' || r.date_precision === 'month' ? r.date_precision : 'day',
    ...(evidenceIds.length ? { evidenceEventIds: evidenceIds } : {}),
    ...(tickers.length ? { tickers } : {}),
    // 价值元数据：存量行 content_value DEFAULT 2 照实下发（「生成时锁定，存量不追诉」口径）。
    ...(r.content_value != null ? { contentValue: Number(r.content_value) } : {}),
    ...(r.value_total != null ? { valueTotal: Number(r.value_total) } : {}),
  }
  if (r.verdict) {
    out.verdict = {
      status: r.verdict,
      ...(r.verdict_note && !(isMacro() && isMacroRedlineText(r.verdict_note)) ? { note: cleanText(r.verdict_note) } : {}),
      ...(['code', 'llm', 'llm-recheck', 'human', 'backfill'].includes(r.graded_by) ? { gradedBy: r.graded_by } : {}),
      ...(r.verdict_at ? { gradedAt: r.verdict_at } : {}),
    }
  }
  return out
}

// 仅查询本页已展示的验证结果。排除后续改判前的引用、已删除事件及不可见事件。
// 不能将生成预测时的 evidence_event_ids 或模型见过的全部 inputs 当成实际验证依据。
function attachDecisionEvidence(db, decisions) {
  if (!decisions.size || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='forecast_decisions'").get()) return
  if (isMacro()) ensureMacroPolicyFns(db)
  const refs = db.prepare(`
    WITH latest AS (
      SELECT forecast_id, MAX(seq) AS seq FROM forecast_decisions
      WHERE phase='grade' AND forecast_id IN (SELECT value FROM json_each(?))
      GROUP BY forecast_id
    )
    SELECT DISTINCT f.id, ev.id AS event_id FROM latest l
    JOIN forecast_decisions d ON d.seq=l.seq
    JOIN forecast_events f ON f.id=l.forecast_id
    JOIN json_each(CASE WHEN json_valid(d.outcome) THEN d.outcome ELSE '{}' END, '$.refs') ref
    JOIN events ev ON ev.id=ref.value
    JOIN story_events se ON se.event_id=ev.id AND se.story_id=f.story_id
    WHERE CASE WHEN json_valid(d.outcome) THEN
      json_type(d.outcome, '$.refs')='array' AND json_extract(d.outcome, '$.status')=f.verdict
      AND json_extract(d.outcome, '$.gradedAt')=f.verdict_at END
    ${isMacro() ? `AND ${macroEventVisibleSql('ev')}` : ''}
    ORDER BY f.id, ev.date DESC, ev.id
  `).all(JSON.stringify([...decisions.keys()]))
  for (const { id, event_id } of refs) (decisions.get(id).evidenceEventIds ??= []).push(event_id)
}

/** 同一 story 的全部活跃行 → StoryForecast JSON 形状（或 null=无活跃预测）。 */
export function buildForecastFromRows(rows, today, storyId = null, decisions = null) {
  const todayStr = String(today ?? '').slice(0, 10) || meterToday()
  const events = []
  const decidedGraded = [] // 已裁决归档
  const ungradedGraded = [] // 过期未裁决（archiveExpiredPredictions 同口径投影）
  let newestCreatedAt = null
  for (const r of rows) {
    // 与 record 聚合、写侧硬闸共用 title/rationale/resolution_source 三字段谓词。
    if (isMacro() && r.kind === 'event' && !isVisibleMacroForecast(r)) continue
    if (r.created_at && (!newestCreatedAt || r.created_at > newestCreatedAt)) newestCreatedAt = r.created_at
    if (r.verdict) { decidedGraded.push(r); continue }
    // 过期投影：date_sensitive 且精度窗口最后一天 < 今天 → 移入 graded 等待裁决；
    // date_insensitive 留在 events 直到观察期裁决（与 archiveExpiredPredictions 同口径）。
    const isInsensitive = r.date_sensitivity === 'date_insensitive'
    const expired = !isInsensitive && r.date && forecastWindowEnd(r.date, r.date_precision ?? 'day') < todayStr
    if (expired) ungradedGraded.push(r)
    else events.push(r)
  }
  if (!events.length && !decidedGraded.length && !ungradedGraded.length) return null
  // 确定性排序。
  const byDateCreated = (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || String(a.title ?? '').localeCompare(String(b.title ?? ''))
  const byGradedDesc = (a, b) => String(b.verdict_at ?? b.date ?? '').localeCompare(String(a.verdict_at ?? a.date ?? ''))
  events.sort(byDateCreated)
  decidedGraded.sort(byGradedDesc)
  ungradedGraded.sort(byDateCreated)
  // graded 封顶 20：未裁决全保留（还欠着裁决，绝不能丢），已裁决补足到 20。
  const keptDecided = decidedGraded.slice(0, Math.max(0, 20 - ungradedGraded.length))
  const graded = [...ungradedGraded.map(eventRowToForecastEvent), ...keptDecided.map((row) => {
    const event = eventRowToForecastEvent(row)
    if (row.id && event.verdict?.gradedAt) decisions?.set(row.id, event.verdict)
    return event
  })]
  return {
    at: newestCreatedAt ?? new Date(0).toISOString(),
    events: events.map(eventRowToForecastEvent),
    ...(graded.length ? { graded } : {}),
  }
}

/** 全库一次查询 → Map<storyId, StoryForecast|null>（assembleState 批量组装用，防 N+1）。 */
function groupForecasts(db, rows) {
  const byStory = Map.groupBy(rows, row => row.story_id)
  const today = meterToday()
  const out = new Map()
  const decisions = new Map()
  for (const [storyId, list] of byStory) {
    out.set(storyId, buildForecastFromRows(list, today, storyId, decisions))
  }
  attachDecisionEvidence(db, decisions)
  return out
}

export function forecastByStory(db) {
  const rows = db.prepare(`SELECT * FROM forecast_events WHERE kind='event' AND pred_type='result' AND superseded_at IS NULL ORDER BY rowid ASC`).all()
  return groupForecasts(db, rows)
}

/**
 * 宏观事件账读源：与 record 聚合共用 LEDGER_POPULATION_WHERE，直接读账本表，
 * 不信任可能滞后的 stories.forecast JSON 缓存。
 * 被替换但已裁决的事件行同样保留，避免 record 有数、可见 graded 为空。
 */
export function eventForecastByStory(db) {
  ensureMacroPolicyFns(db)
  const rows = db.prepare(`SELECT * FROM forecast_events
    WHERE kind='event' AND ${LEDGER_POPULATION_WHERE} ORDER BY rowid ASC`).all()
  return groupForecasts(db, rows)
}

// 有活跃预测时优先展示账本，否则保留最近一次触发冷却的时间。
function forecastSpread(forecast, forecastAt) {
  if (forecast) return { forecast }
  return forecastAt ? { forecastGatedAt: forecastAt } : {}
}

/** 单 story 组装（eventDetailFull 等小批量读路径用）。 */
export function forecastForStory(db, storyId) {
  const rows = db.prepare(`SELECT * FROM forecast_events WHERE story_id=? AND kind='event' AND pred_type='result' AND superseded_at IS NULL ORDER BY rowid ASC`).all(storyId)
  const decisions = new Map()
  const forecast = buildForecastFromRows(rows, null, storyId, decisions)
  attachDecisionEvidence(db, decisions)
  return forecast
}

// 单条预测落表（upsert by id）。调用方永远写的是「本次活跃」的预测。
// ON CONFLICT 里重置 superseded_at/superseded_by 治 zombie 行：id 由 storyId|date|title 派生，
// LLM 重新生成时保留同 date+title 的预测会命中同一 id；若该行此前被软删过（superseded_at 非空），
// 不重置就会永久被 forecastRecordsByStory/gradeStoryPredictions 的 superseded_at IS NULL 过滤掉，
// 失去活跃/裁决/命中率资格（实测 6 行吞账本记录）。upsert=重新活跃，故清掉软删标记。
// 已裁决行（verdict 非空）从不被软删，重置是无害 no-op；COALESCE 继续保留已有 verdict。
// 改口语义：同 id 重新生成时 rationale/confidence 随 excluded 全量刷新
// （改口前的旧文案残留——含已剥除/未剥除 id 的旧 rationale——被新文案替换纯化）；
// date/title 不刷（id 由二者派生，同 id 即同值）；verdict/verdict_at/verdict_note/
// graded_by/actual_pct 走 COALESCE，改口不重置裁决。
export function upsertForecastEvent(db, f) {
  // macro 写路径硬闸：预测 claim/rationale 命中价格红线时拒收。
  if (isMacro() && (f.kind ?? 'event') === 'event' && !isVisibleMacroForecast(f)) {
    recordMacroGateRejection('forecast-write')
    console.log(`[macro-gate] drop redline forecast at write: ${String(f.title ?? '').slice(0, 50)}`)
    return
  }
  const jsonArr = (v) => (Array.isArray(v) && v.length ? JSON.stringify(v) : null)
  const real = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
  db.prepare(`INSERT INTO forecast_events
    (id, story_id, kind, pred_type, date_sensitivity, date_precision, date, title, rationale, resolution_source, falsification, confidence, probability, baseline_price, evidence_event_ids, tickers, direction, expected_pct_lo, expected_pct_hi, price10, price50, price90, horizon_days, baseline_date, actual_pct, actual_date, content_value, value_total, review_status, review_note, benchmark_yesterday_hit, benchmark_ma5_hit, generation_version, verdict, verdict_at, verdict_note, graded_by, created_at, updated_at)
    VALUES (@id, @storyId, @kind, @predType, @dateSensitivity, @datePrecision, @date, @title, @rationale, @resolutionSource, @falsification, @confidence, @probability, @baselinePrice, @evidenceEventIds, @tickers, @direction, @expectedPctLo, @expectedPctHi, @price10, @price50, @price90, @horizonDays, @baselineDate, @actualPct, @actualDate, @contentValue, @valueTotal, @reviewStatus, @reviewNote, @benchmarkYHit, @benchmarkMa5Hit, @generationVersion, @verdict, @verdictAt, @verdictNote, @gradedBy, @createdAt, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      verdict=COALESCE(excluded.verdict, forecast_events.verdict),
      verdict_at=COALESCE(excluded.verdict_at, forecast_events.verdict_at),
      verdict_note=COALESCE(excluded.verdict_note, forecast_events.verdict_note),
      graded_by=COALESCE(excluded.graded_by, forecast_events.graded_by),
      actual_pct=COALESCE(excluded.actual_pct, forecast_events.actual_pct),
      date_sensitivity=excluded.date_sensitivity,
      date_precision=excluded.date_precision,
      content_value=COALESCE(excluded.content_value, forecast_events.content_value),
      value_total=COALESCE(excluded.value_total, forecast_events.value_total),
      review_status=excluded.review_status,
      review_note=excluded.review_note,
      benchmark_yesterday_hit=COALESCE(excluded.benchmark_yesterday_hit, forecast_events.benchmark_yesterday_hit),
      benchmark_ma5_hit=COALESCE(excluded.benchmark_ma5_hit, forecast_events.benchmark_ma5_hit),
      generation_version=COALESCE(excluded.generation_version, forecast_events.generation_version),
      evidence_event_ids=excluded.evidence_event_ids,
      tickers=excluded.tickers,
      direction=excluded.direction,
      expected_pct_lo=excluded.expected_pct_lo,
      expected_pct_hi=excluded.expected_pct_hi,
      price10=excluded.price10,
      price50=excluded.price50,
      price90=excluded.price90,
      horizon_days=excluded.horizon_days,
      baseline_date=excluded.baseline_date,
      actual_date=COALESCE(excluded.actual_date, forecast_events.actual_date),
      superseded_at=NULL,
      superseded_by=NULL,
      rationale=excluded.rationale,
      resolution_source=COALESCE(excluded.resolution_source, forecast_events.resolution_source),
      falsification=COALESCE(excluded.falsification, forecast_events.falsification),
      confidence=excluded.confidence,
      updated_at=excluded.updated_at`)
    .run({
      id: f.id, storyId: f.storyId, kind: f.kind ?? 'event', predType: f.predType ?? 'result',
      dateSensitivity: f.dateSensitivity === 'date_insensitive' ? 'date_insensitive' : 'date_sensitive',
      // 白名单收敛：week|month 之外（含存量 undefined/null/脏值）一律 day，与列 DEFAULT 同口径。
      datePrecision: f.datePrecision === 'week' || f.datePrecision === 'month' ? f.datePrecision : 'day',
      date: f.date,
      // 写边界剥除：title/rationale 在写入层过 stripInternalIds——所有
      // upsertForecastEvent 调用方（生成路径/裁决 JSON 孤儿兜底/未来新路径）都带干净
      // 文本；幂等，是生成侧剥除后的第二道防线（残余泄漏只会来自表内存量旧值与
      // 改口时 ON CONFLICT 未刷新的 rationale——后者已由下方 DO UPDATE 修复）。
      title: f.title == null ? null : stripInternalIds(f.title),
      rationale: f.rationale == null ? null : stripInternalIds(f.rationale),
      resolutionSource: typeof f.resolutionSource === 'string' && f.resolutionSource.trim() ? stripInternalIds(f.resolutionSource).trim().slice(0, 160) : null,
      falsification: typeof f.falsification === 'string' && f.falsification.trim() ? stripInternalIds(f.falsification).trim().slice(0, 200) : null,
      confidence: f.confidence ?? null,
      probability: f.probability ?? null, baselinePrice: f.baselinePrice ?? null,
      // v19 展示字段（补列）：JSON 数组由本函数序列化；生成路径重写覆盖（excluded.*），
      // verdict/actual_pct 走 COALESCE 保裁决值不被生成 upsert 清掉。
      evidenceEventIds: jsonArr(f.evidenceEventIds),
      tickers: jsonArr(f.tickers),
      direction: ['up', 'down', 'flat'].includes(f.direction) ? f.direction : null,
      expectedPctLo: real(f.expectedPctLo), expectedPctHi: real(f.expectedPctHi),
      price10: real(f.price10), price50: real(f.price50), price90: real(f.price90),
      // 白名单钳制：个股/商品生成路径调用方已钳 [1,21]（forecastStoryEvents）；指数多档
      // （5/65/130）由 indexPriceHorizons 常量约束 ≤130——表写入上界放宽到 130 只对指数
      // 路径生效，个股路径值不变（钳制仍在生成侧，本处只是表级防御白名单）。
      horizonDays: Number.isFinite(Number(f.horizonDays)) && Number(f.horizonDays) >= 1 ? Math.min(130, Math.round(Number(f.horizonDays))) : null,
      baselineDate: typeof f.baselineDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f.baselineDate.slice(0, 10)) ? f.baselineDate.slice(0, 10) : null,
      actualPct: real(f.actualPct),
      // 裁决真实到期日（v31）：该行裁决锚定的那根 bar 的日期，格式白名单
      // YYYY-MM-DD（非法/缺失落 NULL，读侧回落 date 并如实计数）。生成路径不传 → DO UPDATE
      // 的 COALESCE 保留裁决写入值（改口重生成不抹裁决元数据）。
      actualDate: typeof f.actualDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(f.actualDate) ? f.actualDate.slice(0, 10) : null,
      // 价值元数据（生成时锁定；缺省时留 NULL 走 COALESCE 保表内旧值——存量行不追诉）。
      contentValue: Number.isFinite(Number(f.contentValue)) && Number(f.contentValue) >= 0 ? Number(f.contentValue) : null,
      valueTotal: Number.isFinite(Number(f.valueTotal)) && Number(f.valueTotal) >= 0 ? Number(f.valueTotal) : null,
      // 价格反幻觉复核三态（v22）：白名单钳制，非法值/缺失落 NULL
      //（NULL=unreviewed 语义）。直接赋值非 COALESCE——生成路径每次重写为本次复核状态。
      reviewStatus: ['reviewed', 'unreviewed', 'review_failed'].includes(f.reviewStatus) ? f.reviewStatus : null,
      // 复核 note（v23）：remove 理由 / review_failed 失败简述。
      // 长度钳 200；空串落 NULL。与 review_status 同口径：直接赋值非 COALESCE——生成
      // 路径每次重写为本次复核的 note（keep=NULL）。裁决两路径不改写生成期注记：
      // 有行走直接 UPDATE verdict（不触碰 review_note），JSON 兜底 upsert 显式透传
      // p.reviewNote。
      reviewNote: typeof f.reviewNote === 'string' && f.reviewNote.trim() ? f.reviewNote.trim().slice(0, 200) : null,
      // 朴素基准命中（v26，深度研究）：COALESCE 保留既有值（生成路径不覆盖已算基准）；
      // 裁决兜底路径（表无 pending 行的 JSON 孤儿）随行落表，聚合不丢。
      benchmarkYHit: f.benchmarkYHit == null ? null : (f.benchmarkYHit ? 1 : 0),
      benchmarkMa5Hit: f.benchmarkMa5Hit == null ? null : (f.benchmarkMa5Hit ? 1 : 0),
      // 账本生成版本（v29）：生成路径（setStoryForecast 落库点）传
      // LIMITS.forecast.generationVersion；裁决/孤儿兜底路径不传 → COALESCE 保留旧值
      //（无旧值则 NULL=legacy）。空串/非法值落 NULL，不写脏版本号。
      generationVersion: typeof f.generationVersion === 'string' && f.generationVersion.trim() ? f.generationVersion.trim().slice(0, 60) : null,
      verdict: f.verdict ?? null, verdictAt: f.verdictAt ?? null, verdictNote: f.verdictNote ?? null,
      gradedBy: f.gradedBy ?? null, createdAt: f.createdAt ?? new Date().toISOString(), updatedAt: f.updatedAt ?? new Date().toISOString(),
    })
}

function jsonParse(value, fallback) {
  if (value == null) return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

/** 规范化表是否已建好且已 cutover（stories 已是新形状）。 */
export function normalizedSchemaReady(db) {
  const events = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='events'`).get()
  if (!events) return false
  // cutover 后 stories 没有 data 列；仍为旧表时返回 false。
  const cols = db.prepare(`PRAGMA table_info(stories)`).all()
  return !cols.some((c) => c.name === 'data')
}

/** 镜像已就位但尚未 cutover：存在 stories_v2 且 stories 仍是旧表（含 data 列）。 */
export function cutoverPending(db) {
  const v2 = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='stories_v2'`).get()
  if (!v2) return false
  const cols = db.prepare(`PRAGMA table_info(stories)`).all()
  return cols.some((c) => c.name === 'data')
}

/**
 * 一次性切换：把旧的 blob 表 stories/sources 改名为 *_legacy，把镜像表提升为正式表。
 * 在维护窗口、停服后运行。幂等：已 cutover 则跳过。
 */
export function cutoverToNormalized(db) {
  if (normalizedSchemaReady(db)) return false
  if (!cutoverPending(db)) {
    throw new Error('cutover 需要先跑批次 A 迁移（未找到 stories_v2 镜像表）')
  }
  db.exec(`
    SAVEPOINT cutover;
    ALTER TABLE stories RENAME TO stories_legacy;
    ALTER TABLE stories_v2 RENAME TO stories;
    ALTER TABLE sources RENAME TO sources_legacy;
    ALTER TABLE sources_v2 RENAME TO sources;
    PRAGMA user_version = 2;
    RELEASE cutover;
  `)
  return true
}

// ── 读取：把规范化表组装回 {stories, sources, meta} ─────────────────────────

// 写失效的组装缓存。assembleState 每次全表 JOIN + 建 Map + 拼 stories，是数据量上来后的
// 主要 CPU 热点；GET /api/state 和各个写入路径都会读。
//
// ── 重建条件（三条任一成立即重建）─────────────
//   ① invalidateStateCache() 被调用（保住既有路径，尤其**本进程自己的写**：
//      persistState / 各旁路直写点写完后调它）。
//   ② `PRAGMA data_version` ≠ 建缓存时记录的值（**跨进程/跨连接写**：那 107 个直连库的
//      脚本、worker 进程、同进程第二连接）。SQLite 语义：本连接自己的写**不动**它，只有
//      **另一连接**提交了会改变本连接视图的写才递增（WAL 下）；纯读**不动**（无误报）。
//      故「自己的写」仍靠 ①，「别人写的」靠本条——两者互补，零 schema 变更、零脚本改动。
// ③ TTL 兜底（LIMITS.state.assemblyTtlMs，默认10s，防语义之外的漏网）。
//
// ⚠ data_version 是**每连接**的计数器，所以 baseline 只对**建缓存时的那个连接**成立
// （实跑复核：新连接的计数器起点与既有连接无关——旧连接已到 5 时，新连接
//   从 2 起）。凡 baseline 不可信，**一律重建**，绝不拿它当命中依据：
//     · 缓存条目记下建缓存用的 db 对象；`db !== cachedAssembly.db` ⇒ 连接已重开
//       （openDb 换了新 DatabaseSync，见该函数）⇒ 不比较数值，直接重建。
//     · 另一条保守判据：同一连接内计数器**单调不回退**，`dv < baseline` 在单连接里
//       不可能发生；一旦出现即说明 baseline 来自另一连接（新连接起点可能更低），同样重建。
//     · PRAGMA 读失败（连接损坏等）⇒ dv = null ⇒ 不可信 ⇒ 重建。**绝不吞掉异常去命中
//       缓存**：组装本身若也失败，仍按原有 503 路径冒泡（见 index.mjs /api/state 的 catch）。
//   ⇒ 结论：**不要假设连接永不重开**；重开只会多一次组装，不会发陈旧内容。
//
// 返回的对象仅供只读路径（GET）使用——会原地改 state 的调用方（cron/forecast/merge）
// 必须用 assembleState() 拿全新副本，不能用缓存。
// 缓存条目 = { state, hash, dataVersion, builtAt, db }；对调用方仍只暴露 state
// （assembleStateCached 的返回值语义不变；要 hash 用 stateCacheInfo()/stateContentHash()）。
let cachedAssembly = null
// 失效计数（六链trace）：ETag 种子曾包含此计数——savedAt 只在写回时 bump，
// 绕过 state 快照直写库的路径（商品价格生成/裁决等）内容变了但 ETag 相同，前端 60s 轮询
// 拿 304 看不到更新。
// ⚠ 后**不再承重**：ETag 种子已换成缓存条目里的**内容哈希**
// （stateContentHash：内容的纯函数，任何内容变化都改 ETag），与本计数无关。保留导出
// 仅为不破坏假设它的外部引用（本仓现存引用点见changelog条：仅access.mjs自身）；
// 递增保留是因为「失效次数」仍是廉价的观测值，且删掉会让外部脚本静默失效。
export let stateCacheVersion = 0
export function invalidateStateCache() {
  cachedAssembly = null
  stateCacheVersion++
}

/**
 * 组装结果的**内容哈希**：sha256(下发投影的 JSON)。
 * · 只在**重建缓存时算一次**（不是每请求），存进缓存条目供 index.mjs 的 stateEtag 当种子。
 * · 投影口径 = state-store.mjs `normalizeState` 的同一四键（stories/sources/meta/savedAt）：
 *   即 /api/state 实际下发的四个顶层键。故「缓存路径」与「未走缓存的 readStateFile 路径」
 *   对同一内容算出**同一个哈希**（POST /api/state 的响应 ETag 与随后的 GET ETag 因而一致）。
 * · 键序（对象字面量自身顺序）+ 数组顺序 = 内容顺序 ⇒ 同一内容 ⇒ 同一哈希；
 *   不同内容（含仅 meta 变化、仅事件数组顺序变化）⇒ 哈希不同。
 *   ⇒ ETag 由它派生后，「**同 ETag ⇒ 同内容**」成为可证明的不变式。
 * · **不含**下发变体（?detail=omit 等）：变体由 stateEtag 的种子前缀承担（见 index.mjs）。
 * · 空/缺失字段按 normalizeState 同口径兜底（[] / {} / null），故 undefined 与空**同哈希**——
 *   与「下发形状相同」一致。
 */
export function stateContentHash(state) {
  const projection = JSON.stringify({
    stories: Array.isArray(state?.stories) ? state.stories : [],
    sources: Array.isArray(state?.sources) ? state.sources : [],
    meta: state?.meta && typeof state.meta === 'object' ? state.meta : {},
    savedAt: typeof state?.savedAt === 'string' ? state.savedAt : null,
  })
  return createHash('sha256').update(projection).digest('hex')
}

/**
 * 当前缓存条目的元信息（新增导出，**不改** assembleStateCached的返回签名）。
 * 只读路径用它取内容哈希当 ETag 种子：`stateCacheInfo()?.hash`。
 * 返回 null = 当前没有可用缓存条目（如刚被 invalidateStateCache 清掉）。
 */
export function stateCacheInfo() {
  if (!cachedAssembly) return null
  return {
    hash: cachedAssembly.hash,
    dataVersion: cachedAssembly.dataVersion,
    builtAt: cachedAssembly.builtAt,
  }
}

// `PRAGMA data_version` 读数：不可读（连接已坏/非法 PRAGMA）→ null（= baseline 不可信）。
function readDataVersion(db) {
  try {
    const row = db.prepare('PRAGMA data_version').get()
    const v = row?.data_version
    return Number.isFinite(Number(v)) ? Number(v) : null
  } catch {
    return null
  }
}

// 同步组装失败的进程内退避。退避期间直接抛原错误，不返回旧代际内容，也不每请求重试全表组装。
let assemblyFailure = null
function noteAssemblyFailure(db, error, baseBackoffMs) {
  const failures = assemblyFailure?.db === db ? assemblyFailure.failures + 1 : 1
  const base = Math.max(25, Number(baseBackoffMs) || 1_000)
  const delay = Math.min(30_000, base * 2 ** Math.min(failures - 1, 5))
  assemblyFailure = { db, error, failures, retryAfter: Date.now() + delay }
}

// 多条查询必须看到同一代数据。事务内的调用直接沿用调用者的快照。
export function withReadSnapshot(db, read) {
  if (db.isTransaction) return read(db)
  db.exec('BEGIN')
  try {
    const value = read(db)
    db.exec('COMMIT')
    return value
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

export function assembleStateCached(db, {
  // 历史参数名保留以兼容调用方；现在没有后台 revalidate，仅表示「代际不变时可越过 TTL」。
  staleWhileRevalidate = false,
  assembleImpl = assembleState, // 故障注入/调用计数测试入口；生产缺省仍是同一 assembleState。
  failureBackoffMs = 1_000,
} = {}) {
  // Never cache an uncommitted view or serve a cached view to a transaction.
  if (db.isTransaction) return assembleImpl(db)
  if (cachedAssembly) {
    const entry = cachedAssembly
    const fresh = (Date.now() - entry.builtAt) <= LIMITS.state.assemblyTtlMs
    if (entry.db === db) {
      const dv = readDataVersion(db)
      if (dv !== null && dv === entry.dataVersion) {
        if (fresh) return entry.state
        if (staleWhileRevalidate) {
          // TTL 到期但代际未变：只做廉价 PRAGMA 检查并延长有效期，绝不在 setImmediate 里同步重组装。
          entry.builtAt = Date.now()
          return entry.state
        }
      }
      // data_version 改变必须同步重建；绝不把旧代际当新鲜内容返回。
    }
  }
  if (assemblyFailure?.db === db && Date.now() < assemblyFailure.retryAfter) throw assemblyFailure.error
  try {
    // Read the generation before assembly. Sampling after COMMIT could label
    // the previous snapshot with a concurrent writer's newer generation.
    const { dataVersion, state } = withReadSnapshot(db, () => ({
      dataVersion: readDataVersion(db),
      state: assembleImpl(db),
    }))
    cachedAssembly = {
      state,
      hash: stateContentHash(state),
      dataVersion,
      builtAt: Date.now(),
      db,
    }
    assemblyFailure = null
    return state
  } catch (err) {
    noteAssemblyFailure(db, err, failureBackoffMs)
    throw err
  }
}

function byEvent(rows) {
  return Map.groupBy(rows, row => row.event_id)
}

// 所有读面共用同一套字段顺序、可见性与坐标判断。各读面额外字段显式列出，
// 避免把详情页的原文引句带入全量状态、feed 或签名。
function projectEvent(row, view, { sources = [], tags = [], entities = [] }) {
  const event = {
    id: row.id,
    date: row.date,
    title: row.title,
    summary: row.summary ?? '',
    major: !!row.major,
    enriched: row.enriched === 1,
    sourceIds: sources.map(s => s.source_id),
  }
  if (view === 'state') {
    event.sources = sources.map(s => ({ id: s.source_id, name: s.name, ...(s.url ? { url: s.url } : {}) }))
  }
  event.tags = tags.map(t => t.tag)
  if (!isMacro()) {
    const tickers = entities.map(e => e.entity_ref).filter(isTickerRef)
    if (tickers.length) event.tickers = tickers
  }
  if (row.image_url) event.imageUrl = row.image_url
  const keywords = jsonParse(row.keywords, undefined)
  if (keywords) event.keywords = keywords
  if (view === 'state') {
    const quantities = jsonParse(row.quantities, undefined)
    if (Array.isArray(quantities) && quantities.length) event.quantities = quantities
  }
  if (view === 'detail' && row.source_quote) event.sourceQuote = row.source_quote
  projectCorrection(event, row)
  if (isValidCoord(row.lat, row.lon, row.place)) {
    event.location = { lat: row.lat, lon: row.lon, place: row.place, precision: placePrecision(row.place) }
  }
  return event
}

// ★★ （单）：把组装体改成**生成器**，在「纯 JS 建图」的各个
// 阶段之间插入 yield 点；同步驱动 assembleState() 逐段跑到完（对既有调用方**逐字节等价**），
// 异步驱动 assembleStateChunked() 在每个 yield 点让出一次事件循环（setTimeout(0)）。
//
// 什么：`runServerCron` 每个 tick 开头的一次全量组装实测 663~2,361ms（诊断单），
// 是 web 进程里剩余最长的**单段**同步冻结（22k 事件 / 698 视图 / 26k 关联）。这段组装
// 「是否真的需要」的结论是**需要**——sweep/forecast/analysis/晨报/全量写回都读完整的
// stories（含 events），而 persistState 的全量写回又会按 story.events 反向 reconcile
// （传半套 events 会把没带到的关联当"已删除"解链）。所以不能改成定点查询/惰性跳过；
// 能做的是**别让它连成一片**：与上一单把「组装 → 写回」切开同理，这次把组装自身切成
// 若干 ≤~150ms 的段（SQL 大查询后、每 ~40ms 的建图循环里各让出一次），最长连续冻结
// 从秒级降到百毫秒级，总工作量不变（不省 CPU，只改"连不连成一片"）。
//
// 快照一致性说明（重要）：yield 只发生在**已把行读进内存之后**的建图循环里；SQL 读段之间
// 也有 yield，但那与「另一进程在两次 SELECT 之间提交」是同一种竞态——本来就没有快照事务。
// 进程内并发写（POST /api/state）在组装期间提交会 bump savedAt，tick 尾部据此走
// 「重新组装 + 按 touched 合并」分支（既有语义），不会把旧快照整库覆盖。
const ASSEMBLY_CHUNK_MS = 40
function* assembleStateParts(db) {
  if (isMacro()) ensureMacroPolicyFns(db)
  yield
  const sources = db.prepare(`SELECT id, name, tier, score, note, url FROM sources ORDER BY rowid ASC`).all()
    .map((r) => ({ id: r.id, name: r.name, tier: r.tier, score: r.score, ...(r.note ? { note: r.note } : {}), ...(r.url ? { url: r.url } : {}) }))
  yield

  // 一次性载入所有事件 + 关联，按事件 id 建索引（~2000 事件，量级与旧 JSON 解析相当）
  const evRows = db.prepare(`SELECT id, date, title, summary, major, image_url, lat, lon, place, enriched, keywords, source_quote, quantities, correction FROM events ORDER BY date ASC`).all()
  yield // events 全表（22k 行）是单条最重的 SQL
  const tagRows = db.prepare(`SELECT event_id, tag FROM event_subject_tags`).all()
  const entRows = db.prepare(`SELECT event_id, entity_ref FROM event_entities`).all()
  // 事件级信源对象（数据面）：一条集合式 SQL 同时带出 es.url 与注册表 name，
  // 供每个事件下发 `sources: [{id, name, url?}]`（组装事件的所有读面同口径 —— v2 终端
  // `/api/v2/stories/:id?include=events` 直接下发本函数的 events）。**只认 event_sources.url**
  // ——绝不回退注册表 sources.url（源头级代表 URL，回退即错配）。
  // url 为空 ⇒ url 键缺席（前端 SourceChip 优雅降级），但 id/name 照给。
  const srcRows = db.prepare(`
    SELECT es.event_id, es.source_id, es.url, s.name
    FROM event_sources es JOIN sources s ON s.id = es.source_id
    ORDER BY es.event_id, es.source_id ASC
  `).all()

  const tagsByEvent = byEvent(tagRows)
  const entitiesByEvent = byEvent(entRows)
  const sourcesByEvent = byEvent(srcRows)
  yield

  function buildEvent(ev, { withProvenance = false } = {}) {
    const out = projectEvent(ev, 'state', {
      sources: sourcesByEvent.get(ev.id),
      tags: tagsByEvent.get(ev.id),
      entities: entitiesByEvent.get(ev.id),
    })
    if (withProvenance) {
      // 个股视图：标注事件实际所属的主专题（前端时间线展示"来自 XX 专题"）
      if (ev.from_story_id) out.fromStoryId = ev.from_story_id
      if (ev.from_story_title) out.fromStoryTitle = ev.from_story_title
    }
    return out
  }

  // 主专题属主（给个股视图的事件注入 provenance）
  const primaryOwner = db.prepare(`
    SELECT se.event_id, se.story_id, s.title
    FROM story_events se JOIN stories s ON s.id = se.story_id
    WHERE se.is_primary = 1
  `).all()
  const ownerByEvent = new Map(primaryOwner.map((r) => [r.event_id, r]))
  // 个股 sweep 事件的来源兜底：origin='stock-sweep' 的事件不在 story_events（个股非 story 行），
  // 其属主是 sweep 它的个股实体。查出来让跨个股 evidence 事件也能标「来自 XX 个股」，
  // 否则 from_story_id 恒 null，来源可追溯性断裂。
  const stockSweepOwner = db.prepare(`
    SELECT ee.event_id, ee.entity_ref, e.name, e.name_zh
    FROM event_entities ee
    JOIN entities e ON e.ref = ee.entity_ref
    WHERE ee.origin = 'stock-sweep'
  `).all()
  const stockOwnerByEvent = new Map(stockSweepOwner.map((r) => [r.event_id, r]))
  const evById = new Map(evRows.map((r) => [r.id, r]))
  yield

  // ── 专题 ──
  // macro：8 个下线 IDX 软隐藏——读路径直接不组装，历史行/关联都留在库里。
  const allStoryRows = db.prepare(`SELECT * FROM stories ORDER BY position ASC, rowid ASC`).all()
  const storyRows = isMacro() ? allStoryRows.filter((r) => !isHiddenStoryId(r.id)) : allStoryRows
  // 按事件日期升序（与 storyEventsFull / 个股路径同口径）+ rowid
  // 稳定 tiebreaker。此前按插入序（rowid），回填打乱插入顺序后「最近 40 条」裁剪失真
  // （稀土专题实测 465/979 对相邻乱序，混入 2025 旧闻、漏掉真·最新 22 条）。
  const storyEvents = db.prepare(`
    SELECT se.story_id, se.event_id
    FROM story_events se
    JOIN events ev ON ev.id = se.event_id
    ${isMacro() ? `WHERE ${macroEventVisibleSql('ev')}` : ''}
    ORDER BY ev.date ASC, ev.rowid ASC
  `).all()
  const eventsByStory = new Map()
  for (const r of storyEvents) {
    if (!eventsByStory.has(r.story_id)) eventsByStory.set(r.story_id, [])
    eventsByStory.get(r.story_id).push(r.event_id)
  }
  const storyTitleById = new Map(storyRows.map((r) => [r.id, r.title]))

  // B 方案：forecast 读侧由账本表组装（JSON 列退化为缓存、读侧不信任），
  // 双写分叉结构性消失。组装结果进 story.forecast → 前端 storySignature：组装必须确定性
  // （buildForecastFromRows 保证），否则签名随读漂移触发回传循环。
  const forecastByStoryId = forecastByStory(db)
  yield // forecastByStory 是三组全表聚合（~50ms），先让出再进建图循环
  const stories = []
  let _yieldTick = 0
  let _yieldAt = Date.now()
  for (const r of storyRows) {
    const evIds = eventsByStory.get(r.id) ?? []
    const events = evIds.map((id) => {
      const ev = evById.get(id)
      return ev ? buildEvent(ev) : null
    }).filter(Boolean)
    // 专题的 tickers 以"事件实际链到的公司"为准（事件为树干），这样跑马灯与时间线一致，
    // 不会再出现"灯带有 MAERSK，动态里却一条都不提"的错配。只有空壳专题（回填前 events=[]）
    // 才回退到 LLM 给的 story 级缓存 tickers，让灯带/SEC 检索仍能拿到该专题的目标公司；
    // 一旦有事件，就只展示时间线里真正提到的公司（可能合法地为空）。
    const cachedTickers = isMacro() ? [] : jsonParse(r.tickers, [])
    const eventTickers = []
    for (const ev of events) for (const t of ev.tickers ?? []) if (!eventTickers.includes(t)) eventTickers.push(t)
    const topicTickers = events.length ? eventTickers : cachedTickers
    const s = {
      id: r.id,
      kind: 'topic',
      title: r.title,
      dek: r.dek ?? '',
      status: r.status,
      urgency: r.urgency,
      tags: jsonParse(r.tags, []),
      query: r.query ?? undefined,
      queryEn: r.query_en ?? undefined,
      ...(topicTickers.length ? { tickers: topicTickers.slice(0, 10) } : {}),
      ...(r.market_primary ? { marketPrimary: true } : {}),
      ...(r.pinned ? { pinned: true } : {}),
      ...(r.image_url ? { imageUrl: r.image_url } : {}),
      ...(r.started_at ? { startedAt: r.started_at } : {}),
      location: { lat: r.lat ?? undefined, lon: r.lon ?? undefined, place: r.place ?? undefined },
      events,
      ...forecastSpread(forecastByStoryId.get(r.id), r.forecast_at),
      lastRefreshed: r.last_refreshed_ms,
      nextRefreshIn: r.next_refresh_in,
      ...(r.updated_by_agent ? { updatedByAgent: r.updated_by_agent } : {}),
    }
    stories.push(s)
    // 每 ~40ms 让出一次（每 16 个专题检查一次时钟，避免每项都调 Date.now()）
    if ((++_yieldTick & 15) === 0 && Date.now() - _yieldAt >= ASSEMBLY_CHUNK_MS) {
      _yieldAt = Date.now()
      yield
    }
  }

  // ── 个股（实体视图，组装成兼容的 kind:'stock' 虚拟 story）──
  // macro：个股整体软下线——**不组装 kind:'stock'**（状态里 kind:'stock' 恒 0），
  // 连 664 个 tracked 实体的全表读与分片查询一起省掉（顺带省一次组装耗时）。
  // entities/story 行与事件关联都留在库里，full 模式逐字节恢复原行为。
  if (!isMacro()) {
  const trackedEntities = db.prepare(`
    SELECT * FROM entities WHERE type='company' AND tracked=1 ORDER BY featured DESC, ref ASC
  `).all()
  yield // 664 个 tracked 实体的全表读（~60ms）
  // 一次性取出所有 tracked 实体的事件，按 entity_ref 分组，避免每个实体一次查询（N+1）。
  // ★ 分片：单条 IN 查询实测 ~133ms，是组装里最长的单段；
  // 按实体分片后每片 ~35ms、片间让出。**同一实体的行全在同一片里**且片内 ORDER BY 不变，
  // 故 eventsByEntity 的每实体事件顺序与单片查询逐字节一致（只切实体集合，不切行序）。
  const eventsByEntity = new Map()
  if (trackedEntities.length) {
    const refs = trackedEntities.map((e) => e.ticker || e.ref)
    const partSize = 200
    for (let i = 0; i < refs.length; i += partSize) {
      const part = refs.slice(i, i + partSize)
      const placeholders = part.map(() => '?').join(',')
      const rows = db.prepare(`
        SELECT ee.entity_ref AS entity_ref, ev.*
        FROM event_entities ee
        JOIN events ev ON ev.id = ee.event_id
        WHERE ee.entity_ref IN (${placeholders})
        ORDER BY ev.date ASC
      `).all(...part)
      for (const row of rows) {
        const ref = row.entity_ref
        if (!eventsByEntity.has(ref)) eventsByEntity.set(ref, [])
        eventsByEntity.get(ref).push(row)
      }
      yield
    }
  }
  _yieldTick = 0
  _yieldAt = Date.now()
  for (const ent of trackedEntities) {
    const ticker = ent.ticker || ent.ref
    const linked = eventsByEntity.get(ticker) ?? []
    const events = linked.map((ev) => {
      const owner = ownerByEvent.get(ev.id)
      // 优先专题属主；否则 stock-sweep 来源个股兜底（标「来自 XX 个股」）
      const stockOwner = stockOwnerByEvent.get(ev.id)
      const fromStoryId = owner?.story_id ?? (stockOwner ? stockStoryId(stockOwner.entity_ref) : null)
      const fromStoryTitle = owner
        ? (storyTitleById.get(owner.story_id) ?? null)
        : stockOwner
          ? (stockOwner.name_zh || stockOwner.name || stockOwner.entity_ref)
          : null
      const enriched = { ...ev, from_story_id: fromStoryId, from_story_title: fromStoryTitle }
      return buildEvent(enriched, { withProvenance: true })
    })
    const { id, title, info, base } = stockStoryPresentation(ent)
    const meta = jsonParse(ent.metadata, {})
    // 个股 tags 聚合事件标签（事件为树干）：非白名单个股 metadata.tags 几乎全空（约 95%），
    // 兜底 ['markets'] 会把 IBM/GOOGL 等科技股错误压平成「财经」频道。事件标签是它被提及的
    // 真实上下文，聚合后科技股自然带上 tech/tech.ai 进「科技」频道（财经版个股仍由
    // includeStocks 全保留，不依赖 tags）。
    const eventTags = [...new Set(events.flatMap((ev) => ev.tags ?? []))]
    const tags = eventTags.length ? eventTags : (meta.tags ?? base?.tags ?? ['markets'])
    stories.push({
      id,
      kind: 'stock',
      title,
      dek: base?.dek ?? '',
      status: ent.status ?? 'active',
      urgency: ent.urgency ?? 3,
      tags,
      // 短词化：历史库里存的长词汤 query 在读路径归一为公司名，本次
      // persist 写回时旧值被覆盖自愈；新生成/缺省值直接用短词兜底。
      query: isLegacyStockQuery(ent.query) ? (ent.name_zh || ent.name || ticker) : (ent.query ?? base?.query ?? (ent.name_zh || ent.name || ticker)),
      queryEn: isLegacyStockQuery(ent.query_en) ? (ent.name || ticker) : (ent.query_en ?? base?.queryEn ?? (ent.name || ticker)),
      tickers: [ticker],
      marketPrimary: true,
      // a''（b1+a'' 治本）：startedAt 读路径兜底——表值 ?? 白名单
      // ipo 推算 ?? clamp 下限。存量 NULL 行经 persistStockEntity upsert 的
      // started_at=COALESCE(entities.started_at, excluded.started_at) 在下一次全量
      // persist 时零 API 自愈（前端签名变化也会触发一次回传）。
      startedAt: ent.started_at ?? base?.startedAt ?? ENTITY_STARTED_AT_CLAMP,
      ...((ent.lat != null || info?.lat != null)
        ? { location: { lat: ent.lat ?? info?.lat, lon: ent.lon ?? info?.lon, place: ent.place ?? info?.place } }
        : {}),
      events,
      ...forecastSpread(forecastByStoryId.get(id), ent.forecast_at),
      ...(ent.analysis ? { analysis: jsonParse(ent.analysis, undefined) } : {}),
      lastRefreshed: ent.last_refreshed_ms,
      nextRefreshIn: ent.next_refresh_in,
      ...(ent.updated_by_agent ? { updatedByAgent: ent.updated_by_agent } : {}),
    })
    if ((++_yieldTick & 15) === 0 && Date.now() - _yieldAt >= ASSEMBLY_CHUNK_MS) {
      _yieldAt = Date.now()
      yield
    }
  }
  } // ← if (!isMacro()) 个股组装段结束（macro下整段跳过）

  yield
  // 全量战绩（forecast_events 落表，历史无上限）按 story 附到只读 record 字段：
  // 前端命中率真源，区别于 forecast.graded（JSON 封顶 20，只作印章展示）。只读、不回传。
  const recordByStory = forecastRecordsByStory(db)
  for (const s of stories) {
    const rec = recordByStory.get(s.id)
    if (rec) s.record = rec
  }

  const metaApp = db.prepare(`SELECT value FROM meta WHERE key='app'`).get()
  const savedAtRow = db.prepare(`SELECT value FROM state_info WHERE key='savedAt'`).get()
  const meta = metaApp ? jsonParse(metaApp.value, {}) : {}
  meta.ledgerTotals = ledgerEventTotals(db)
  return { stories, sources, meta, savedAt: savedAtRow?.value ?? null }
}

/** 同步驱动：逐段跑到生成器返回（对既有调用方 = 改动前的 assembleState，逐字节等价）。 */
export function assembleState(db) {
  return withReadSnapshot(db, () => {
    const steps = assembleStateParts(db)
    let step = steps.next()
    while (!step.done) step = steps.next()
    return step.value
  })
}

/** 默认让出原语：与 pipeline.yieldToLoop 同款 setTimeout(0)（走 timers → poll → check 完整一轮）。 */
const yieldToLoopDefault = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 异步驱动（**只给 cron 用**）：每跑到一个 yield 点就让出一次事件循环，测得的
 * 「单段连续冻结」≈ 生成器两段之间最长的那一段，而不是整次组装。
 * 返回值与 assembleState() 逐字节相同（同一生成器）；调用方负责保证 yieldFn 不会在
 * 组装期间做会破坏语义的事（pipeline 传的是纯 setTimeout(0)）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => Promise<unknown>} [yieldFn]
 */
export async function assembleStateChunked(db, yieldFn = yieldToLoopDefault) {
  // yield 期间不能在共享连接上保留事务，否则其他请求会误入同一事务。
  const path = db.location('main')
  if (!path || db.isTransaction) return assembleState(db)
  const reader = new DatabaseSync(path, { readOnly: true })
  try {
    reader.exec('PRAGMA busy_timeout=5000; BEGIN')
    const steps = assembleStateParts(reader)
    let step = steps.next()
    while (!step.done) {
      await yieldFn()
      step = steps.next()
    }
    reader.exec('COMMIT')
    return step.value
  } finally {
    reader.close()
  }
}

// 版本分配与更新必须持有同一写锁，即使两个请求发生在同一毫秒也不复用旧版本。
export function nextStateSavedAt(db) {
  const prior = Date.parse(db.prepare("SELECT value FROM state_info WHERE key='savedAt'").get()?.value)
  return new Date(Math.max(Date.now(), Number.isFinite(prior) ? prior + 1 : 0)).toISOString()
}

// Synchronous outer commit for state writes. Network work and publication
// belong outside this callback. A rolled-back entity must never queue a backfill.
export function withStateWrite(db, write, guard) {
  const pending = new Set(_newEntityTickers)
  db.exec('BEGIN IMMEDIATE')
  try {
    guard(db)
    const result = write(db)
    if (result?.then) throw new TypeError('State writes must be synchronous')
    guard(db)
    db.exec('COMMIT')
    return result
  } catch (err) {
    restorePendingTickers(pending)
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

// ── 写入：把 {stories,sources,meta} 拆解为规范化表 ──────────────────────────

/**
 * 写路径事件链接上下文：本批次实体快照 + 证据字典 + slug 索引 + 链接统计。
 * 从 persistState 原位置（SAVEPOINT 之后、try 之前）原样搬移。
 *
 * ⏱ 调用时序：必须在写事务内调用（persistState 在 SAVEPOINT 之后调用），保持抽取前
 *    「事务内读 entities 快照」的语义。`_slugIndex` 是模块级批内索引，调用即重建——
 *    与抽取前同为「每批重建一次，批内新建实体时同步更新」。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function buildWriteContext(db, { inboundEvents = null } = {}) {
  // 事件↔实体链接的验证字典：手写种子 ∪ entities 表已有名称 ∪ 白名单名。一次构建，
  // 本批次所有事件写入共用（writeEventRow 的 linkVerdict 裁决依赖它）。
  const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases FROM entities`).all()
  const tickerDict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
  // 每批重建 slug → 首个 ref 索引（批内新建实体时同步更新，见 warnSlugCollision 注释）
  _slugIndex = new Map(entityRows.map((r) => [stockStoryId(r.ref), r.ref]))
  // 公司名精确查表（主链路）：name 索引 + ticker base 索引（超短名走 ticker 通道用）。
  // 与 tickerDict 共用同一份 entityRows 快照，本批次所有事件写入共用。
  const nameIndex = buildNameIndex(entityRows)
  const tickerBaseIndex = buildTickerBaseIndex(entityRows)
  const linkStats = { rejected: 0, unverified: 0, evidence: 0 }
  // R-04 全局「同日同题」写闸上下文：只探测本批入站事件里的「新 id」、只对
  // 命中键查既有行（persistState 传 inboundEvents ⇒ 常见 round-trip 零额外开销；未传的
  // 调用方回退全量索引，闸仍生效但更慢）。关闸（BLUE_LINE_R04_PERSIST_GATE=0）时为 null
  // ⇒ writeEventRow 走原逻辑、且不付任何构建成本。见下方长注释。
  const eventCross = buildR04EventCrossIndex(db, inboundEvents)
  return { entityRows, tickerDict, nameIndex, tickerBaseIndex, linkStats, eventCross }
}

// ── R-04 全局「同日同题」写闸──────────────────────────────
// 背景（只读探针：）
// pipeline.mjs applySweepResult 的跨专题守卫只从 `state.stories[].events` 建索引，对
// **已脱离所有专题事件数组**的 events 行不可见——本机 macro 形态 36,490 行中 21,287 行
// （58.3%）不可见；db-doctor exact-duplicates 的 5 组里 5/5 组的旧副本都是 story_events
// 为空的孤儿（2 组新造 = 旧副本被 replaced/detach 后不可见，同一篇稿再次 sweep 时
// eventFromLLM 又分配新 srv-* id ⇒ 同 (date,title) 两行）。
// 本闸挂在运行期事件写入的唯一漏斗 writeEventRow（抽取的共享写面）：写事件前按
// `${date.slice(0,10)}\u0000${title.trim()}`（守卫 / db-doctor同口径）查
// **events 表全量内存索引**（不读组装态）：
//   · 命中且入站事件 id **不在"本事务前已存在的 events.id 集合"**里 ⇒ 复用既有 event id：
//     不新建 events 行、**不覆盖既有行内容（首写胜）**——与 applySweepResult 的 merged 语义
//     一致：既有行内容 + 新副本 tickers/companies/tags/sources 以 INSERT OR IGNORE 并集），
//     把 ev.id 原地改写为既有 id，后续 story_events / event_entities / event_sources 链接
//     全部落到既有行。上游 Jaccard 族/replaced 去重判据不变（本闸是其跨库兜底）。
//   · 未命中 / 入站是既有 id / 置 BLUE_LINE_R04_PERSIST_GATE=0 ⇒ 原逻辑逐字不变。
// 纪律：零 DDL、零删除、零存量重映射——存量 5 组（含 3 组被 forecast_events.
// evidence_event_ids 引用的旧副本）走「既有 id 直通」分支，不合并、不清 origin 标记；
// `origin='superseded'` 行照常参与索引（否则复用面又漏掉孤儿，正好漏掉要复用的那批）。
// 同 key 选择规则（确定性，禁止跨 persist 抖动）：created_at 最早（TEXT 字典序；库内
// created_at 一律 ISO-8601 ⇒ 与时间序一致）；created_at 并列 ⇒ rowid 最小（最早插入）。
// **不优先"已有 story 链接者"**——R-04 要复用的恰是脱离视图的孤儿行，优先链接者会跳过
// 孤儿、再造重复（刻意推翻该建议）。
// 性能/实现（两段式：只探测本批真正的新事件，避免每笔 persist 全量物化 3.6 万行——
// 本机实测「全表物化 + 建 Map」0.45–1.15s/次，远超的 65–75ms 估算）
//   ① 事务内「新 id 探测」：persistState 先收集本批将写入的事件（纯内存、O(事件数)），
//      再用 `VALUES (...) LEFT JOIN events ON id` 的 PK 探测出**本事务前不存在的新 id**
//      （实测 1000 id ≈ 2.4ms，15k id ≈ 30–60ms）。整批无新 id ⇒ 不建任何索引：闸必然
//      不触发（既有 id 直通），这是 round-trip / 无新增 persist 的常见路径（额外开销≈0）。
//   ② 有 N 个新 id ⇒ 只对它们的 (date[:10], title.trim()) 键做一次性表内 JOIN，取每键
//      created_at 最早（并列 rowid 最小）的既有行放进 byKey（N≤200 实测 ~60–100ms）；
//      N>200 的批量导入回退成一次全量索引（避免 N 次全表扫描叠加，实测 ~0.5–1s）。
//      批内后续同键新事件由 rememberR04EventKey 补登记（同批可见）。
// 排序/裁决规则不变：created_at 最早（TEXT 字典序，库内一律 ISO-8601）；并列 rowid 最小；
// 不优先"已有 story 链接者"（见上）。零 DDL、零删除、零存量重映射。并发安全：以上查询
// 均在 SAVEPOINT 之后（事务内读快照）执行，两进程各建一行的窗口由 WAL 写升级
// SQLITE_BUSY 关闭（后写方失败/重试，不会双双提交）。
// 回滚 = 撤本段代码（patch -R）或置 BLUE_LINE_R04_PERSIST_GATE=0。
const R04_GATE_ENABLED = () => String(process.env.BLUE_LINE_R04_PERSIST_GATE ?? '1').trim() !== '0'
// 新事件数超过该阈值 ⇒ 回退一次全量索引（~0.5–1s），避免 N 次全表 JOIN 扫描叠加。
const R04_EAGER_INDEX_THRESHOLD = 200
// 每条 SQL 的占位符批大小（远低于 SQLITE_MAX_VARIABLE_NUMBER 32766）。
const R04_IN_CHUNK = 5000

/** 全局同日同题键：与 pipeline.mjs crossKeyOf / db-doctor exact-duplicates 同口径。 */
function r04EventKey(date, title) {
  const d = String(date ?? '').slice(0, 10)
  const t = String(title ?? '').trim()
  return d && t ? `${d}\u0000${t}` : ''
}

/**
 * 事务内探测「入站 id 中本事务前不存在的新 id」：events 主键点探测（不物化全表行）。
 * @returns {Set<string>}
 */
function detectR04NewEventIds(db, ids) {
  const newIds = new Set()
  for (let i = 0; i < ids.length; i += R04_IN_CHUNK) {
    const chunk = ids.slice(i, i + R04_IN_CHUNK)
    const values = chunk.map(() => '(?)').join(',')
    const rows = db.prepare(`SELECT v.column1 AS id FROM (VALUES ${values}) AS v
      LEFT JOIN events e ON e.id = v.column1 WHERE e.id IS NULL`).all(...chunk)
    for (const r of rows) newIds.add(r.id)
  }
  return newIds
}

/**
 * 一次性表内 JOIN：给定本批新事件的 (date[:10], title.trim()) 键集合，取每键「最早既有行」。
 * 选择规则与全量索引同一确定性口径：created_at 最早（TEXT 字典序），并列 rowid 最小。
 * @returns {Map<string,string>} key → 既有 event id
 */
function lookupR04ExistingKeys(db, keys) {
  const best = new Map() // key → { id, createdAt, rid }
  const CHUNK = 500 // 每键 2 个占位符
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK)
    const values = chunk.map(() => '(?,?)').join(',')
    const params = chunk.flatMap((k) => [k.day, k.title])
    let rows
    try {
      rows = db.prepare(`SELECT v.column1 AS day, v.column2 AS title, e.id AS id,
          e.created_at AS createdAt, e.rowid AS rid
        FROM (VALUES ${values}) AS v
        JOIN events e ON substr(e.date,1,10) = v.column1 AND trim(e.title) = v.column2`).all(...params)
    } catch {
      // 防御：events 若改成 WITHOUT ROWID ⇒ 退回按 id 字典序裁决（闸不整体失效）。
      rows = db.prepare(`SELECT v.column1 AS day, v.column2 AS title, e.id AS id,
          e.created_at AS createdAt, NULL AS rid
        FROM (VALUES ${values}) AS v
        JOIN events e ON substr(e.date,1,10) = v.column1 AND trim(e.title) = v.column2`).all(...params)
    }
    for (const r of rows) {
      const key = r04EventKey(r.day, r.title)
      if (!key || typeof r.id !== 'string' || !r.id) continue
      const createdAt = String(r.createdAt ?? '')
      const rid = r.rid ?? 0
      const cur = best.get(key)
      if (!cur) { best.set(key, { id: r.id, createdAt, rid }); continue }
      if (createdAt < cur.createdAt || (createdAt === cur.createdAt && rid < cur.rid)) {
        best.set(key, { id: r.id, createdAt, rid })
      }
    }
  }
  const byKey = new Map()
  for (const [key, v] of best) byKey.set(key, v.id)
  return byKey
}

/**
 * 回退路径：一次全量索引（供未传 inboundEvents 的调用方 / 新事件数超过阈值的批量导入）。
 * @returns {{ byKey: Map<string,string>, ids: Set<string>, rows: number }}
 */
function buildR04FullKeyIndex(db) {
  let rows
  try {
    // rowid 参与「created_at 并列」的确定性裁决（普通 rowid 表）。
    rows = db.prepare(`SELECT rowid AS _rid, id, date, title, created_at FROM events`).all()
  } catch {
    rows = db.prepare(`SELECT NULL AS _rid, id, date, title, created_at FROM events`).all()
  }
  const best = new Map() // key → { id, createdAt, rid }
  const ids = new Set()
  for (const r of rows) {
    if (typeof r.id !== 'string' || !r.id) continue
    ids.add(r.id)
    const key = r04EventKey(r.date, r.title)
    if (!key) continue
    const createdAt = String(r.created_at ?? '')
    const rid = r._rid ?? 0
    const cur = best.get(key)
    if (!cur) { best.set(key, { id: r.id, createdAt, rid }); continue }
    if (createdAt < cur.createdAt || (createdAt === cur.createdAt && rid < cur.rid)) {
      best.set(key, { id: r.id, createdAt, rid })
    }
  }
  const byKey = new Map()
  for (const [key, v] of best) byKey.set(key, v.id)
  return { byKey, ids, rows: rows.length }
}

/**
 * 构建 R-04 写闸上下文（事务内、SAVEPOINT 之后调用）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<object>|null} inboundEvents 本批将写入的事件（persistState 传入）；null/未传 =
 *   兼容旧调用方，回退全量索引（闸仍生效，成本更高）。
 * @returns {{ byKey: Map<string,string>, newIds?: Set<string>, ids?: Set<string>, mode: string, rows?: number } | null}
 */
function buildR04EventCrossIndex(db, inboundEvents) {
  if (!R04_GATE_ENABLED()) return null
  if (!Array.isArray(inboundEvents)) {
    const full = buildR04FullKeyIndex(db)
    return { byKey: full.byKey, ids: full.ids, mode: 'full-fallback', rows: full.rows }
  }
  const byId = new Map()
  for (const ev of inboundEvents) {
    if (!ev || typeof ev.id !== 'string' || !ev.id) continue
    if (!byId.has(ev.id)) byId.set(ev.id, ev)
  }
  if (!byId.size) return { newIds: new Set(), byKey: new Map(), mode: 'no-events', rows: 0 }
  const newIds = detectR04NewEventIds(db, [...byId.keys()])
  if (!newIds.size) return { newIds, byKey: new Map(), mode: 'all-existing', rows: 0 }
  const keySet = new Set()
  for (const id of newIds) {
    const ev = byId.get(id)
    if (!ev) continue
    const key = r04EventKey(ev.date, ev.title)
    if (key) keySet.add(key)
  }
  if (newIds.size > R04_EAGER_INDEX_THRESHOLD || keySet.size > R04_EAGER_INDEX_THRESHOLD) {
    const full = buildR04FullKeyIndex(db)
    return { newIds, byKey: full.byKey, mode: 'eager', rows: full.rows }
  }
  const byKey = lookupR04ExistingKeys(db, [...keySet].map((k) => {
    const sep = k.indexOf('\u0000')
    return { day: k.slice(0, sep), title: k.slice(sep + 1) }
  }))
  return { newIds, byKey, mode: 'probe', rows: keySet.size }
}

/**
 * R-04 写闸判定：返回应复用的既有 event id（null = 不命中/直通/闸关闭）。
 * 只对「入站新 id」判定——本事务前已存在的 id 直通（存量行不被重映射）。
 */
function resolveR04ReuseId(stmts, ev) {
  const cross = stmts?.eventCross
  if (!cross) return null
  if (typeof ev?.id !== 'string' || !ev.id) return null
  if (cross.newIds) {
    if (!cross.newIds.has(ev.id)) return null // 既有 id 直通（round-trip 常见路径）
  } else if (cross.ids) {
    if (cross.ids.has(ev.id)) return null // 全量回退路径：同样直通既有 id
  } else {
    return null
  }
  const key = r04EventKey(ev.date, ev.title)
  if (!key) return null
  const hit = cross.byKey.get(key)
  return hit && hit !== ev.id ? hit : null
}

/** 新插入事件后登记键（同批后续事件可见）；已有候选不覆盖（保持确定性最早规则）。 */
function rememberR04EventKey(stmts, ev) {
  const cross = stmts?.eventCross
  if (!cross || typeof ev?.id !== 'string' || !ev.id) return
  // 用 cleanText 后的标题登记 = upsertEvent 实际写入 events.title 的形态（跨批索引读库一致）。
  const key = r04EventKey(ev.date, cleanText(ev.title))
  if (key && !cross.byKey.has(key)) cross.byKey.set(key, ev.id)
}

export function persistState(db, state, { buildWriteContextImpl = buildWriteContext } = {}) {
  let savedAt
  const stories = Array.isArray(state.stories) ? state.stories : []
  const sources = Array.isArray(state.sources) ? state.sources : []
  // ★★ 部分写（`partialStories: true`，后端阻塞ROI单）：
  // 语义 =「stories 数组是**本次要写的全部**，不是"整个库的全集"」。只有 cron 检查点用
  // （checkpointCronState：把本 tick 真正动过的专题写回去，而不是把 22k 事件/696 专题
  // 全量重写一遍——实测全量写回同步占住 event loop 1,141.9~1,166.1ms）。
  // 开启后**两处**语义必须跟着变，否则部分载荷会毁库：
  //   ① 删除循环（下方「删除：state 里已不存在的专题」）必须整体跳过——它是按
  //      「不在入站 stories 数组里 ⇒ 用户删了」来 DELETE 的（连带 story_events 的
  //      ON DELETE CASCADE 销毁时间线）。部分载荷下"不在数组里"只表示"本 tick 没动它"，
  // 跑一遍就会把其余 686 个专题全删掉。这既是本函数最危险的语义，也是
  // 体检修过一次的同族问题（那次用 observedStoryIds 基线兜住 read-modify-write）。
  //   ② position 不再按入站顺序重排（见下方 upsertStoryKeepPosition）：部分载荷的数组
  //      下标没有全库语义，照旧写会把被触及的专题挤到队首、打乱 /api/state 的专题顺序
  //      （assembleState 的 `ORDER BY position ASC, rowid ASC` 就是前端看到的顺序）。
  //      新专题（INSERT）仍追加在现有最大 position 之后。
  const partialStories = state.partialStories === true

  // prepare 失败时还未开启事务，无需回滚。
  const stmts = buildWriteStmts(db, { partialStories })

  // 事务语义：SAVEPOINT 在「本连接已在事务内」
  // 与「不在事务内」两种情形下含义不同，收尾动作必须跟着变，否则会把连接留在开事务状态：
  //   · 已在事务内（cron 合并/看门狗路径）⇒ SAVEPOINT 是嵌套点 ⇒ 只回滚本段、**不提交外层**；
  //   · 不在事务内 ⇒ SAVEPOINT 隐式开启事务 ⇒ RELEASE = 提交本段，必须提交（否则整批写丢失）。
  // 原实现两处都不对：成功路径 `RELEASE` 在**不在事务内**时其实是对的（会提交），但在
  // **已在事务内**时只弹 savepoint、把外层事务留给调用方——这条依赖调用方自觉；
  // 失败路径更严重：`ROLLBACK TO persist_state` **既不关闭事务也不释放 savepoint**
  // （SQLite 语义）⇒ 一次 persist 失败后，进程单例连接永久停留在开事务状态、持写锁，
  // 后续 `mergeStockHistoryBars` 的 BEGIN IMMEDIATE、project-db/portfolio 全部抛
  // "cannot start a transaction within a transaction"，其他进程阻塞 busy_timeout 后失败
  // ⇒ **只能重启进程恢复**。故失败路径必须补齐 release 段：先在事务内做
  // `ROLLBACK TO; RELEASE`（顺序有约束），随后按「事务是否由本段开启」决定是否
  // 补一次 ROLLBACK 回到自动提交态（外层事务已被前面的 ROLLBACK TO 掉，只能整体收尾）。
  const hadTx = db.isTransaction === true
  const pendingTickers = new Set(_newEntityTickers)
  db.exec('SAVEPOINT persist_state;')
  let succeeded = false
  let linkStats
  try {
    // SAVEPOINT 之后的所有语句（含收集与buildWriteContext）都必须在同一收尾范围内：
    // 任一 getter、SQL 或上下文构建抛错都要释放 savepoint，不能毒化进程级连接。
    // 相同毫秒内的第二次提交也必须拥有新版本。
    savedAt = nextStateSavedAt(db)
    const r04InboundEvents = []
    for (const story of stories) {
      for (const ev of story?.events ?? []) {
        if (ev?.id && ev.title && ev.date) r04InboundEvents.push(ev)
      }
    }
    // buildWriteContextImpl 仅作故障注入测试入口；生产缺省仍调用同一 buildWriteContext。
    const ctx = buildWriteContextImpl(db, { inboundEvents: r04InboundEvents })
    const { entityRows } = ctx
    linkStats = ctx.linkStats
    const writeStmts = { ...stmts, ...ctx }
    // 信源（helper：同一条upsertSource，同一last-write-wins语义）
    for (const s of sources) upsertSourceRow(stmts, s)

    // 部分写：新专题（INSERT）从现有最大 position 之后追加，既有行保 position（见
    // upsertStoryKeepPosition）。全量写：仍然是「按入站顺序重排 0..N-1」，行为不变。
    const savedTickers = db.prepare('SELECT tickers FROM stories WHERE id=?')
    let position = partialStories
      ? Number(db.prepare(`SELECT COALESCE(MAX(position), -1) AS m FROM stories`).get().m ?? -1) + 1
      : 0
    const topicIds = new Set()
    for (const story of stories) {
      if (!story?.id) continue
      const isStock = story.kind === 'stock'
      if (isStock) {
        persistStockEntity(db, writeStmts, story, savedAt)
        continue
      }
      topicIds.add(story.id)
      const tickers = (isMacro() || !Array.isArray(story.tickers) || state.preserveTopicTickers)
        ? savedTickers.get(story.id)?.tickers ?? JSON.stringify(story.tickers ?? [])
        : JSON.stringify(story.tickers)
      writeTopic(stmts, story, { position: position++, keepPosition: partialStories, savedAt }, tickers)
      persistStoryEvents(db, writeStmts, story, savedAt)
    }

    // 读面可能是宏观过滤、分页或过期视图。只有显式删除或已验证的管理恢复能删专题。
    if (partialStories && (state.replaceTopics || state.removeStoryIds || state.removeEventIds)) {
      throw new Error('persistState: partialStories 与显式删除互斥')
    }
    const removals = new Set(Array.isArray(state.removeStoryIds) ? state.removeStoryIds : [])
    if (state.replaceTopics === true) {
      for (const { id } of db.prepare('SELECT id FROM stories').all()) {
        if (!topicIds.has(id)) removals.add(id)
      }
    }
    for (const id of removals) {
      if (typeof id !== 'string' || !id || id.startsWith('stock-')) continue
      if (isMacro() && isHiddenStoryId(id)) continue
      deleteStoryRow(stmts, id)
    }

    // 删除个股页：个股不是 story 行（entities.tracked 控制可见性），仅靠 stories 数组缺席
    // 无法让它下线。removeStoryIds（由 mergeStatePayload 从 merge 请求透传）命中 stock-* 时把
    // 对应实体 tracked 置 0。事件关联（event_entities）保留——事件为树干，可能被其他专题/个股共享。
    // stock id 折叠有损（BHP.AX→stock-bhp-ax），用 entities 表 ref 经 stockStoryId 正变换反解
    // （与 storyEventsFull 的 stock 分支同口径），只 UPDATE type='company'（商品实体误命中不误伤）。
    const removeStockIds = (Array.isArray(state.removeStoryIds) ? state.removeStoryIds : [])
      .filter((id) => typeof id === 'string' && id.startsWith('stock-'))
    if (removeStockIds.length) {
      const untrackEntity = db.prepare(`UPDATE entities SET tracked=0 WHERE ref=? AND type='company'`)
      for (const id of removeStockIds) {
        const ref = entityRows.find((r) => stockStoryId(r.ref) === id)?.ref
        if (ref) untrackEntity.run(ref)
      }
    }

    // 显式删除（removeEventIds，mergeStatePayload 从 merge 请求透传）：用户点了删除 →
    // 命中的关联**无条件解除**，不受 persistStoryEvents/persistStockEntity 里
    // lastRefreshed>0 门槛约束。两种语义必须区分（Top）：
    //   · 显式删除 = 用户明确传达的意图（前端 deleteEvent → removeEventIds），必须生效。
    //     若被门槛挡住，lastRefreshed=0 的专题/实体（库内 commodity-SPOT-* 9 个专题 194 条
    //     关联、155 个实体）删除后关联仍在，下次 GET 事件"复活"——前端认为删了、服务端还挂着。
    //   · 常规 reconcile 缺项 = 入站 events 数组里没有该事件，但可能只是空壳未回填/迁移关联，
    //     继续走 lastRefreshed>0 守卫（见两函数内注释），防迁移或其他来源的关联被误删。
    // 执行位置必须在全部 story 处理完之后：同一事件可被多个专题共享，前面的专题 writeEventRow
    // 可能按证据重新链接该实体（origin='evidence'），先解除会被同批事务内复活。
    // 个股（stock-*）无 story_events 行，解除 event_entities；ref 经 stockStoryId 反解，
    // 与上方 removeStockIds 同口径。删除只解除「本 story 声明的 (story,event) 对」——
    // 同事件挂其他专题、或同专题其他事件的关联不受影响（事件为树干，多视图共享）。
    const forcedRemovals = state.removeEventIds && typeof state.removeEventIds === 'object' ? state.removeEventIds : {}
    for (const [storyId, ids] of Object.entries(forcedRemovals)) {
      if (typeof storyId !== 'string' || !storyId || !Array.isArray(ids)) continue
      if (storyId.startsWith('stock-')) {
        const ref = entityRows.find((r) => stockStoryId(r.ref) === storyId)?.ref
        if (!ref) continue
        for (const id of ids) if (typeof id === 'string' && id) detachEntityFromEvent(stmts, ref, id)
      } else {
        for (const id of ids) if (typeof id === 'string' && id) detachEventFromStory(stmts, storyId, id)
      }
    }

    db.prepare(`INSERT INTO meta (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(state.meta ?? {}))
    touchStateSavedAt(db, savedAt)

    db.exec('RELEASE persist_state;')
    succeeded = true
  } catch (err) {
    restorePendingTickers(pendingTickers)
    // 顺序有约束：必须在事务内先 ROLLBACK TO（回滚本段）再 RELEASE（释放 savepoint）。
    // 失败路径绝不能只做 ROLLBACK TO —— 那会把连接留在开事务状态（见本函数 SAVEPOINT 处注释）。
    try {
      db.exec('ROLLBACK TO persist_state;')
      db.exec('RELEASE persist_state;')
    } catch { /* 收尾本身失败不掩盖原始错误 */ }
    throw err
  } finally {
    // hadTx=false 时本段拥有事务：任何失败（包括上下文构建或收尾异常）都回到自动提交态。
    // hadTx=true 时只回滚/释放本 savepoint，绝不替调用方提交或回滚外层事务。
    if (!succeeded && !hadTx && db.isTransaction) {
      try { db.exec('ROLLBACK;') } catch { /* 已不在事务内 */ }
    }
  }
  // 写成功后让只读缓存失效；下一次 assembleStateCached 会重建。
  // 统一走 invalidateStateCache()：此处原为裸 `cachedAssembly = null`
  // （不清 stateCacheVersion），是「清缓存不递增版本」的同族成因——缓存条目将来再多一个
  // 字段（如 hash/generation），裸置空就会漏掉它。收口到唯一入口后**结构上不可能再分叉**。
  // 该计数与 hash 的分工：stateCacheVersion 今已不承重（ETag 种子 = 内容哈希，任何内容
  // 变化都改 ETag，见 stateContentHash 注释），故这里递增与否**不改变对外可观测行为**；
  // 递增只是让「失效次数」这一观测值在持久化路径上保持连续。
  invalidateStateCache()
  return { savedAt, linkStats }
}

// ── 防复发：被替换/解链后的旧事件打 origin 标记 ───────────────────
// 背景（盘点根因）：
// ① 去重 replace（pipeline.mjs applySweepResult 的 replaced 分支）把旧事件原位换新胜者，
//    旧行随 persistState 解除 story_events 链接；② 本文件两处 detach（专题 persistStoryEvents /
//    个股 persistStockEntity 的「events 数组里已不存在」同步）也会解除关联。若该事件没有其他
//    归属，就变成「任何视图都不可达」的无标记孤儿——被 db-doctor WARN 持续计数（2026-11 实测
//    仍 +12~39 条/日；其中 262 条与专题现有事件近重复 = 被去重淘汰的副本，回链会复活重复）。
// 治本（批准）：写入路径在解除链接时给这类旧行打 origin='superseded'
// （与一次性标记的 262 条同标记），让「被替换/解链」成为一等状态；db-doctor 对标记行归 INFO
// 透明展示（scripts/db-doctor.mjs 的 superseded-orphans）。
// 纪律：只写 origin、仅当 origin 为空（不覆盖 recovery/人工标记）、不改其它字段、不删行。
export function markEventOriginSuperseded(db, eventId) {
  if (!eventId) return 0
  return db.prepare(`UPDATE events SET origin='superseded' WHERE id=? AND COALESCE(origin,'')=''`).run(eventId).changes
}

/** 解链后若事件已无任何视图可达（无 story_events 且无 event_entities），打 origin='superseded'。
 *  仍有任一链接则不动（避免把其他视图可达的事件误标为历史副本）。返回写入行数（0/1）。 */
export function markEventSupersededIfOrphan(db, eventId) {
  if (!eventId) return 0
  const linked = db.prepare(`SELECT 1 AS x FROM story_events WHERE event_id=?
    UNION ALL SELECT 1 AS x FROM event_entities WHERE event_id=? LIMIT 1`).get(eventId, eventId)
  if (linked) return 0
  return markEventOriginSuperseded(db, eventId)
}

function persistStoryEvents(db, stmts, story, savedAt) {
  // 专题↔事件归属：该专题创建/拥有的事件标记 is_primary。事件级 ticker 标注的实体链接
  // 全部在 writeEventRow 里过证据裁决（linkVerdict）；这里不再做任何"整专题强链"——
  // 那是 QCOM/野火、ARM/市场剧震、TM/俄乌 三轮个股页污染的来源，已永久移除。
  const eventIds = new Set()
  for (const ev of story.events ?? []) {
    if (!ev?.id || !ev.title || !ev.date) continue
    // 内容闸拒收时事件不会落库；此时不能再写依赖 events.id 的关联，否则触发外键错误。
    if (!writeEventRow(db, stmts, ev, savedAt)) continue
    eventIds.add(ev.id)
    // 该专题创建/拥有的事件：若无其他主专题，则它为主。ON CONFLICT 的 MAX 保留已有的 1。
    linkEventToStory(stmts, story.id, ev.id, savedAt)
  }
  // 同步：只在该专题被真正 sweep/编辑过（lastRefreshed>0）时，解除 events 数组里已不存在的关联。
  // 对 lastRefreshed=0 的全新空壳不做 detach，避免误删迁移或其他来源已建好的关联。
  if (Number(story.lastRefreshed ?? 0) > 0) {
    reconcileStoryEventLinks(db, stmts, story.id, eventIds)
  }
}

function persistStockEntity(db, stmts, story, savedAt) {
  const rawTicker = normalizeTicker(story.tickers?.[0]) || tickerFromStockStoryId(story.id)
  if (!rawTicker) return
  // 幽灵实体归并治本（b2）：canonical 映射在建实体/挂链前重定向到真身 ref
  // （BHP.JO→BHP.AX 等，映射表 server/ticker-canonical.mjs）。rawTicker 保留用于识别
  // 「重定向新壳」——见下方 isRedirectedNewShell（新壳字段全空，全字段 upsert 会把真身
  // forecast/query/last_refreshed 冲成空值）。
  let ticker = canonicalTicker(rawTicker)
  // slug 撞车拦截：折叠 slug 已有其他 ref（BRK-A vs BRK.A → 同一 stock-brk-a）→ 把
  // ticker 替换为已有实体的 ref（站内规范写法），后续 upsert/事件链接/生命周期查询
  // 全部走该已有行，绝不新建第二行。同 slug 同 ref 的正常幂等 upsert 不经过拦截；
  // 折叠只差标点，Yahoo 语义里就是同一证券（数字歧义如 0123.HK 已在 normalizeTicker
  // 归一）。真出现不同公司撞 slug，db-doctor 的 stock-id-collisions 会列出人工裁决。
  const slug = stockStoryId(ticker)
  const slugOwner = _slugIndex.get(slug)
  if (slugOwner && slugOwner !== ticker) {
    logSlugRedirect(ticker, slugOwner, slug)
    ticker = slugOwner
  } else if (!slugOwner) _slugIndex.set(slug, ticker)
  const info = STOCK_TOPICS[ticker]
  const loc = story.location || {}
  // 非白名单实体白名单没有名字：从个股页标题「名称（TICKER）个股动态」回收（标题由
  // makeStockTopicStory 生成，名称可能来自 Yahoo 解析），让动态证据字典能验证后续打标。
  // 标题回收名可能是中文（标题偏好 name_zh）——中文必须归 name_zh，绝不能漏进 name，
  // 否则 server cron 每轮 persist 会把 name 从「Hess Corporation」覆写成「赫斯」。
  const titleName = typeof story.title === 'string' ? story.title.match(/^(.+?)（[^（）]*）个股动态/)?.[1]?.trim() : null
  const derivedName = titleName && titleName !== ticker ? titleName : null
  const derivedIsCjk = typeof derivedName === 'string' && /[一-鿿]/.test(derivedName)
  // 读 sweep 前的实体状态（必须在 upsertEntity 之前：upsert 会把 last_refreshed_ms
  // 覆写为本次传入值，覆盖「上轮 sweep 时间」这个轮次信号——empty_streak 生命周期依赖它）。
  const prev = db.prepare(`SELECT last_refreshed_ms, empty_streak, tracked, metadata, aliases FROM entities WHERE ref=?`).get(ticker)
  // metadata 合并而非覆盖（治本B）：白名单字典只含 tags/ipo，旧逻辑
  // 对非白名单实体写 '{}'，每 tick 冲掉 datapro/priceGatedAt 等运行时键（COALESCE 挡不住
  // 非空字符串）。现在其余键从既有行继承，白名单 tags/ipo 刷新语义不变。
  const prevMeta = jsonParse(prev?.metadata, {})
  const meta = { ...prevMeta, ...(info ? { tags: info.tags, ipo: info.ipo } : {}) }
  // 别名合并而非覆盖（b2幽灵归并配套治本）：旧逻辑每次 persist 用种子词表
  // 覆写 aliases，把归并补的别名（'BHP Group Limited'/'elvr'/'SFR.V' 等）冲掉——防复活
  // 的第一道数据防线（动态证据字典读 aliases）因此失效，第一批补的别名实测全丢。现在：
  // 既有行别名 ∪ 种子词表，大小写不敏感去重（maybeAddAlias/补名 cron 的增量写入不受影响）。
  let prevAliases = []
  try { prevAliases = typeof prev?.aliases === 'string' ? JSON.parse(prev.aliases) : (Array.isArray(prev?.aliases) ? prev.aliases : []) } catch { prevAliases = [] }
  if (!Array.isArray(prevAliases)) prevAliases = []
  const mergedAliases = [...(TICKER_ENTITY_TERMS[ticker] ?? [])]
  for (const a of prevAliases) {
    if (typeof a === 'string' && a.trim() && !mergedAliases.some((x) => String(x).toLowerCase() === a.toLowerCase())) mergedAliases.push(a)
  }
  // 重定向新壳（canonical 映射或 slug 撞车落到已有真身，且 story 是未 sweep 的空壳）：
  // 跳过全字段 upsert 与生命周期——空壳 forecast/query/lastRefreshed 会把真身运行态冲掉
  // （forecast=NULL 直接抹掉真身预测）。事件仍照写（真身时间线受益），不建行不触发回填。
  const isRedirectedNewShell = ticker !== rawTicker && !!prev && Number(story.lastRefreshed ?? 0) === 0
  const writeStockEvents = () => {
    const eventIds = new Set()
    for (const ev of story.events ?? []) {
      if (!ev?.id || !ev.title || !ev.date) continue
      if (!writeEventRow(db, stmts, ev, savedAt)) continue
      eventIds.add(ev.id)
      const verdict = linkVerdict(stmts.tickerDict, ticker, `${ev.title ?? ''} ${ev.summary ?? ''}`)
      if (stmts.linkStats) stmts.linkStats[verdict === 'evidence' ? 'evidence' : verdict === 'reject' ? 'rejected' : 'unverified']++
      stmts.linkEntity.run(ev.id, ticker, 'stock-sweep')
    }
    return eventIds
  }
  const countLinks = () => db.prepare(`SELECT COUNT(*) AS c FROM event_entities WHERE entity_ref=?`).get(ticker).c
  const beforeLinks = countLinks()
  if (isRedirectedNewShell) {
    writeStockEvents()
    return
  }
  stmts.upsertEntity.run({
    ref: ticker,
    // 存的是公司名（不是含"（ticker）个股动态"后缀的显示标题）——否则每次读写周期标题会无限叠加后缀。
    // name（英文）只用白名单 nameEn 或非 CJK 的标题回收名；中文名交 backfill 的 DeepSeek 轮。
    name: info?.nameEn ?? (derivedIsCjk ? null : derivedName),
    nameZh: info?.name ?? (derivedIsCjk ? derivedName : null),
    aliases: JSON.stringify(mergedAliases),
    ticker,
    lat: loc.lat ?? info?.lat ?? null,
    lon: loc.lon ?? info?.lon ?? null,
    place: loc.place ?? info?.place ?? null,
    featured: FEATURED_TICKERS.has(ticker) ? 1 : 0,
    // 四类宇宙收口：非核心市场个股的新建行 tracked=0——不主动
    // 花资源（不进个股页/不出预测/不进 sweep），事件提及仍照挂链接。核心市场照旧 1。
    // 既有行不受影响：upsert 是 tracked=MAX(现有, 本次)——已 tracked=1 的不会被降，
    // 生命周期翻转逻辑（下方 empty_streak 段）不动。
    tracked: isCoreMarketTicker(ticker) ? 1 : 0,
    metadata: JSON.stringify(meta),
    status: story.status ?? 'active',
    urgency: Number.isFinite(story.urgency) ? story.urgency : 3,
    query: story.query ?? null,
    queryEn: story.queryEn ?? null,
    startedAt: story.startedAt ?? null,
    forecastAt: story.forecast?.at ?? story.forecastGatedAt ?? null,
    forecast: story.forecast ? JSON.stringify(story.forecast) : null,
    analysisAt: story.analysis?.at ?? null,
    analysis: story.analysis ? JSON.stringify(story.analysis) : null,
    lastRefreshed: Number.isFinite(story.lastRefreshed) ? story.lastRefreshed : 0,
    nextRefresh: Number.isFinite(story.nextRefreshIn) ? story.nextRefreshIn : 0,
    updatedByAgent: story.updatedByAgent ?? null,
    updatedAt: savedAt,
  })
  // 新建实体（upsert 前无行）→ 记入回填触发集合（建实体必触发回填，drain 在 index.mjs）
  if (!prev) _newEntityTickers.add(ticker)
  // 个股 sweep 新抓到的事件：落 events + 经实体关联。检索虽按公司名+代码锚定，源仍会
  // 返回只沾关键词的宏观/板块新闻（GOLD 的 sweep 捞回整批金价宏观稿）。
  // A 治本：story 自链改结构保证——检索 query 就是该公司名+代码，
  // 属主链接是结构性事实，无条件挂 origin='stock-sweep'，不因 linkVerdict reject 跳过
  // （曾致 002460.SZ 等中文名缺失实体的 sweep 事件对自己 story 零链接 → 个股视图不可见
  // → 去重失明 → 重复事件）。
  // origin 语义（可解释性）：writeEventRow（上方先跑）按裁决写「事件点名他公司」链接
  // （evidence/llm-name/llm-unverified）；本结构链 INSERT OR IGNORE 兜底——同 (event,ref)
  // 已被 writeEventRow 写入时保留其 origin（evidence 类优先），未写入（LLM 漏标/reject）时
  // 补 'stock-sweep'。事件点名其他公司的证据门槛仍在 writeEventRow 的 linkVerdict 处不变。
  // linkStats 仍记录 verdict 分布（doctor 观测口径不变），reject 只计数不再跳链。
  const eventIds = writeStockEvents()
  const newLinks = countLinks() - beforeLinks
  // 个股生命周期（口径：下线唯一条件 = 是否在证券交易所退市）：
  // 真正 sweep 过一轮（lastRefreshed 前进）却零新链接的实体，空窗计数 +1；本轮 sweep
  // 链到新事件则清零。**empty_streak 仅是观察指标（连续空窗自然日数），不再触发
  // tracked=0**——空窗自动下线机制停用（「个股下线唯一原则 = 是否
  // 在证券交易所退市」）：并购/破产/长期负债仍上市的一律不下线；只要在交易所挂牌就保持
  // tracked，由 server/delisted.mjs 的周批退市核查（EODHD delisted 名单）+ 人工确认
  // untrack（scripts/untrack-delisted.mjs）接管下线判据。
  // 计数保留的语义（观察指标，不删列不清零历史）：空窗 ≥3 天但仍在上市 → 页面照常，
  // db-doctor 可据此观察「无内容但退市核查尚未确认」的存量。
  // 计数规则（-04修正演进保留）：清零只认「本轮 sweep 新增了链接」（前后
  // 计数差量）；计数只发生在「本轮真正 sweep 过」；自然日时间闸——同一自然日内多轮
  // 空窗 sweep 只计 1 次（计数日存 metadata 键 emptyStreakDay，空窗由「轮数」变为
  // 「连续空窗自然日数」）。无 sweep 的常规 persist 不动 streak/tracked。
  // 冻结（peak pause）：高峰全停 → cron 不产生新 lastRefreshed → sweepHappened=false 走
  // 到下方 else（不计数不清零），streak/tracked 天然冻结。
  const sweepHappened = Number(story.lastRefreshed ?? 0) > Number(prev?.last_refreshed_ms ?? 0)
  let emptyStreak = Number(prev?.empty_streak ?? 0)
  let tracked = Number(prev?.tracked ?? 1)
  if (Number(story.lastRefreshed ?? 0) === 0) {
    // 新壳（尚未回填）：被重新提及/重建即复活 tracked=1、streak 清零；不计数。
    // 例外：**人工确认下线的实体不复活**——判据 = 显式标记
    // metadata.untrackedAt（scripts/untrack-delisted.mjs 执行退市 untrack 时写入）。
    // 背景（实证）：buildServerStockTopics（pipeline.mjs）每 tick 扫全部 story.tickers 与
    // 事件级 tickers（含**别家公司**事件里出现的 ticker）为「无个股视图」的票建新壳，
    // 而 untrack 后该票恰好没有个股视图 → 新壳经本分支把 tracked 置回 1——批
    // untrack 的 12 只里 10 只已被此环复活（0011.HK 经汇丰事件、LLL.AX 经赣锋事件）。
    // 语义边界（只挡人工 untrack，不挡「从未 tracked」）：无标记的行（非核心市场被动
    // 提及实体等）走原逻辑，行为逐字不变；SPOT-/IDX-/MACRO- 不走本函数。
    // 复活通道：删 metadata.untrackedAt（或置 null）后下一 tick 即按常规复活，
    // 与失败清单「运维删条目即可自愈」同惯例。
    if (meta.untrackedAt) {
      emptyStreak = 0
      tracked = 0 // 保持下线（upsert 的 tracked=MAX 已被下方写回压平，见函数尾部注释）
    } else {
      emptyStreak = 0
      tracked = 1
      delete meta.emptyStreakDay
    }
  } else if (sweepHappened) {
    if (newLinks > 0) {
      emptyStreak = 0
      delete meta.emptyStreakDay
    } else {
      // 自然日闸：同日重复空窗不累加。日界取服务器本地自然日（线上=北京时间，与峰谷
      // 时区基准一致）；计数日取本轮 sweep 完成时刻（lastRefreshed），而非 persist 时刻。
      // 原「if (emptyStreak >= 3) tracked = 0」翻转已删除——空窗不再下线。
      const d = new Date(Number(story.lastRefreshed))
      const sweepDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      if (meta.emptyStreakDay !== sweepDay) {
        emptyStreak += 1
        meta.emptyStreakDay = sweepDay
      }
    }
  }
  // tracked 写回 prev 值（上面不再翻转它）——upsertEntity 的 tracked=MAX 只升不降，
  // 此处压回保证退市核查 untrack 过的行不会被常规 persist 复活。
  // 补强：`prev` 缺失（行刚被重建 / 首次读到）时上面的 `?? 1` 兜底会把 tracked
  // 抬回 1，只靠「压回 prev」挡不住（实证：ESS.AX 带 09-16 写入的 untrackedAt 标记仍被
  // 复活成 tracked=1 并持续被 cron 日刷）。人工下线标记在此处显式压平，优先级高于 prev。
  if (meta.untrackedAt) tracked = 0
  db.prepare(`UPDATE entities SET empty_streak=?, tracked=?, metadata=? WHERE ref=?`).run(emptyStreak, tracked, JSON.stringify(meta), ticker)
  // 同步解除：只在该实体被真正 sweep/编辑过（lastRefreshed>0）时，把 events 数组里已不存在的
  // 关联解除。对 lastRefreshed=0 的全新空壳（buildServerStockTopics 刚建、尚未回填），events=[]
  // 不代表"删除全部"——否则会把迁移/其他专题已建好的 event_entities 关联误清空。
  if (Number(story.lastRefreshed ?? 0) > 0) {
    const linked = db.prepare(`SELECT event_id FROM event_entities WHERE entity_ref=?`).all(ticker)
    const detach = db.prepare(`DELETE FROM event_entities WHERE entity_ref=? AND event_id=?`)
    for (const r of linked) {
      if (eventIds.has(r.event_id)) continue
      detach.run(ticker, r.event_id)
      // 防复发：同上（个股视图 detach 也是孤儿来源之一：事件不再出现在任何专题/个股）。
      try { markEventSupersededIfOrphan(db, r.event_id) } catch { /* 标记失败不影响持久化语义 */ }
    }
  }
}

// ── 白名单实体播种（rebuild-database尾部重播种 + 数据治理补建共用）──────
// NST.AX 消失 12 天根因：实体创建唯一
// 入口是事件驱动（buildServerStockTopics/ensureCompanyEntity），白名单 STOCK_TOPICS 只是
// 元数据查询表——整库重建后「无新事件」的白名单票永远不会自己回来。本函数按
// persistStockEntity 的白名单种子行同口径无条件补建缺失行：featured=1、
// name/name_zh 来自白名单（nameEn→name、name→name_zh，与 upsert 口径一致）、
// started_at = min(ipo, 10 年封顶)（makeStockTopicStory 同款）、last_refreshed_ms=0
// （空时间线，等 cron 自然 sweep）、next_refresh_in=8h、不建任何事件、不碰 forecast。
// tracked 口径：核心市场（.ss/.sz/.ax/.hk）→ 1（进个股页/进 cron sweep 选题）；
// 非核心（美股裸代码等）→ 0（四类宇宙收口不主动花资源，
// 事件提及仍照挂链接）。metadata 打 seed 标记（seed:'whitelist' + seededAt），与运行态键
// 共存（persistStockEntity 的 metadata 是 prevMeta 继承制合并，seed 键不会被冲掉）。
// 幂等：只 INSERT 缺失键（任何 type 的既有行都算已存在），已存在行一律不动
// （featured/tracked 对齐是运行路径职责）。返回新建 ticker 列表。
export function seedWhitelistEntities(db, opts = {}) {
  const now = new Date().toISOString()
  const existing = new Set(db.prepare(`SELECT ref FROM entities`).all().map((r) => r.ref))
  const insert = db.prepare(`
    INSERT INTO entities (ref, type, name, name_zh, aliases, ticker, lat, lon, place,
                          featured, tracked, metadata, status, urgency, query, query_en,
                          started_at, last_refreshed_ms, next_refresh_in, updated_by_agent, updated_at)
    VALUES (?, 'company', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'active', 3, ?, ?, ?, 0, ?, ?, ?)
  `)
  const created = []
  for (const [ticker, wl] of Object.entries(STOCK_TOPICS)) {
    if (existing.has(ticker)) continue
    const story = makeStockTopicStory(ticker, wl, stockStoryId(ticker))
    const { query, queryEn } = stockQueryFor(wl.name, wl.nameEn, ticker)
    const meta = { tags: wl.tags, ipo: wl.ipo, seed: 'whitelist', seededAt: now }
    insert.run(
      ticker,
      wl.nameEn ?? ticker,
      wl.name ?? ticker,
      TICKER_ENTITY_TERMS[ticker] ? JSON.stringify(TICKER_ENTITY_TERMS[ticker]) : null,
      ticker,
      wl.lat ?? null,
      wl.lon ?? null,
      wl.place ?? null,
      isCoreMarketTicker(ticker) ? 1 : 0,
      JSON.stringify(meta),
      query,
      queryEn,
      story.startedAt,
      story.nextRefreshIn,
      opts.updatedByAgent ?? 'AI 个股专题',
      now,
    )
    created.push(ticker)
  }
  return created
}

export function writeEventRow(db, stmts, ev, savedAt) {
  // macro 写路径硬闸：LLM 结构化/浏览器回传/未来写路径一律拒收
  // 命中价格红线的事件；不依赖 prompt，也不让“先入库再读面隐藏”成为唯一防线。
  if (isMacro() && isMacroRedlineText(ev.title, ev.summary)) {
    recordMacroGateRejection('event-write')
    console.log(`[macro-gate] drop redline event at write: ${String(ev.id ?? '').slice(0, 40)} · ${String(ev.title ?? '').slice(0, 60)}`)
    return false
  }
  // ── R-04 全局「同日同题」写闸：见 buildWriteContext 上方长注释 ──────────
  // 顺序：macro 红线闸（上方，已拒收的不进本闸）→ 本闸 → upsert。命中 ⇒ 复用既有
  // event id（ev.id 原地改写，下游链接全部落既有行），**不新建行、不覆盖既有行内容**
  // （首写胜；新副本的 tickers/companies/tags/sources 由下方 INSERT OR IGNORE 并集）。
  const reuseId = resolveR04ReuseId(stmts, ev)
  if (reuseId) {
    const droppedId = ev.id
    ev.id = reuseId
    // 可观测（与 pipeline.mjs 的 [dedupe-cross-story] 同族；巡检/db-doctor 可查日志确认闸生效）
    console.log(`[persist-dedupe-cross] reuse=${reuseId} drop=${droppedId} date=${String(ev.date ?? '').slice(0, 10)} title=${String(ev.title ?? '').slice(0, 40)}`)
  } else {
    const loc = ev.location || {}
    // 写库前清假坐标：金标准 DB 不该存 Null Island/Global 兜底/抽象地名质心
    const coordOk = isValidCoord(loc.lat, loc.lon, loc.place)
    // 关键词最后一道归一化闸（前端/事件级可能带原始 LLM keywords，这里防御性再归一）。
    // 只进 events.keywords 列（匹配/去重用），绝不据此建实体——见 writeEventRow 下方的 ticker 链接注释。
    const keywords = normalizeKeywords(ev.keywords)
    // v28：sourceQuote 截断 ≤120 字 + quantities 白名单归一（只降不升）。
    // 这是落库的最后一道闸——结构化路径已在 structuring.mjs 归一，此处对浏览器回传/
    // 旧客户端/未来写路径做同口径防御（非法值落 NULL，绝不炸整条事件）。
    const sourceQuote = clampSourceQuote(ev.sourceQuote)
    const quantities = normalizeQuantities(ev.quantities)
    stmts.upsertEvent.run({
      id: ev.id,
      date: ev.date,
      title: cleanText(ev.title),
      summary: cleanText(ev.summary ?? ''),
      major: ev.major ? 1 : 0,
      imageUrl: ev.imageUrl ?? null,
      lat: coordOk ? loc.lat : null,
      lon: coordOk ? loc.lon : null,
      place: loc.place ?? null,
      enriched: ev.enriched === false ? 0 : 1,
      keywords: keywords ? JSON.stringify(keywords) : null,
      sourceQuote: sourceQuote ?? null,
      quantities: quantities ? JSON.stringify(quantities) : null,
      createdAt: savedAt,
      updatedAt: savedAt,
    })
    rememberR04EventKey(stmts, ev)
  }
  for (const tag of ev.tags ?? []) {
    if (!tag) continue
    stmts.upsertTag.run(tag, tag, parentOf(tag))
    stmts.linkTag.run(ev.id, tag)
  }
  // 事件↔实体链接的唯一写入口：LLM 打标必须过证据裁决（linkVerdict，与重建脚本同口径）。
  // 有名称可验证但文本未命中的一律拒绝（LLM 误标高发：F←法拉第未来 这类），
  // 无法验证的（实体名缺失）标 llm-unverified 暂收，doctor 持续观测其比例。
  // 商品实体（SPOT-*）的 span 只认标题（opts.title）。
  //
  // ★ macro（v0.4 「实体」）：新事件**不再创建/关联 entities**——
  // 这是"建实体 + 挂链"的唯一写入口（ticker 通道与公司名通道都在下面），一处闸住即可。
  // 存量链接原样保留（这里只是不再 INSERT OR IGNORE，不删任何行）；full 模式整段恢复。
  if (!isMacro()) {
  for (const t of ev.tickers ?? []) {
    // canonical 映射（幽灵归并治本）：裁决与挂链都用真身 ref——文本 "BHP.JO" 由
    // BHP.AX 的 base 词边界命中；"ELVR" 由 ELV.AX 的 'elvr' 别名命中；"SFR.V" 由
    // SRAFF 的 'SFR.V' 别名命中（映射表 server/ticker-canonical.mjs）。
    const sym = canonicalTicker(normalizeTicker(t))
    if (!sym) continue
    const verdict = linkVerdict(stmts.tickerDict, sym, `${ev.title ?? ''} ${ev.summary ?? ''}`, { title: ev.title })
    if (verdict === 'reject') {
      if (stmts.linkStats) stmts.linkStats.rejected++
      continue
    }
    if (stmts.linkStats) stmts.linkStats[verdict === 'evidence' ? 'evidence' : 'unverified']++
    // 商品实体（SPOT-*）不自动建为 company 个股页：ensureCompanyEntity 硬编码 type='company'，
    // 会把 SPOT-W/GA/GE/IN（有别名但无种子实体）误建成 type='company' tracked=1 的假个股页
    // （stock-spot-w）。商品实体由 backfill-commodity-history.mjs 直写 type='commodity'，这里只链接不建实体。
    // 返回 ref 可能与 sym 不同（slug 撞车重定向到已有实体），链接必须挂到返回 ref。
    let symRef = sym
    if (!Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, sym)) {
      // 四类宇宙收口（口径）：非四类公司 ticker 在写路径建实体但
      // tracked=0（不主动花资源：不进个股页/不出预测/不进 sweep），事件提及照挂链接；
      // 四类市场后缀照旧 tracked=1。SPOT-* 商品 ref 维持现行为（商品管线负责建行，只链接）。
      // 注：normalizeTicker 不过滤 .SH 后缀（603199.SH 这类 LLM 常见写法原样进库，与站内
      symRef = ensureCompanyEntity(db, sym, savedAt, { tracked: isCoreMarketTicker(sym) ? 1 : 0 }) ?? sym
    }
    stmts.linkEntity.run(ev.id, symRef, verdict === 'evidence' ? 'evidence' : 'llm-unverified')
  }
  // 公司名连接锚（主链路，加法不替换）：LLM 逐字照抄公司名 → normalizeEntity 精确查表。
  // 裁决顺序：① 精确命中唯一 ref → 过 linkVerdict 三态裁决（link-rule治本）——
  //   a 文本命中该实体名称/别名/代码（≥3 字符词边界）→ evidence（顺手把 LLM 给的 ticker 补进 aliases）；
  //   b 有名称可验证但文本未命中（精确查表只证明「LLM 写的名字是已知实体名」，不证明事件文本
  //     真提到该公司——公司名锚不校验文本的原根因）→ 拒绝（LLM 幻觉/误标）；
  //   c 字典无任何可用名称 → llm-unverified 暂收。与 ticker 通道（上方）同纪律同函数。
  //   商品实体（SPOT-*）与 srv-* 数据事件不适用此校验：商品链接由商品管线 title-span 规则
  //   自己裁决（writeEventRow 只挂链不建实体）；srv-* 数据事件由 pipeline.mjs 直连注入，不经 LLM；
  //   两者保持原行为（evidence）。
  // ② 超短名（F / 单字中文）走 ticker 通道 → llm-unverified，文本复核真出现完整名才升 evidence；
  // ③ 未命中但名字自洽出现在事件文本 → 建新实体，落 llm-name；④ 未命中且名字没出现在文本
  // （幻觉）→ 丢弃，不建不链。
  const evText = `${ev.title ?? ''} ${ev.summary ?? ''}`
  for (const c of ev.companies ?? []) {
    const rawName = typeof c?.name === 'string' ? c.name.trim() : ''
    if (!rawName) continue
    const key = normalizeEntity(rawName)

    // ② 超短名：不进 name 索引，改走 ticker 通道（ticker base 唯一匹配）。
    if (isShortEntityKey(key)) {
      const ref = resolveTickerBase(stmts.tickerBaseIndex, c?.ticker)
      if (ref) {
        const verdict = linkVerdict(stmts.tickerDict, ref, evText, { title: ev.title })
        if (stmts.linkStats) stmts.linkStats[verdict === 'evidence' ? 'evidence' : 'unverified']++
        stmts.linkEntity.run(ev.id, ref, verdict === 'evidence' ? 'evidence' : 'llm-unverified')
      }
      continue
    }

    // ① 精确命中唯一 ref → 三态裁决（与 ticker 通道同纪律，linkVerdict 复用）。
    const resolved = resolveCompany(stmts.nameIndex, rawName)
    if (typeof resolved === 'string') {
      if (Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, resolved) || String(ev.id ?? '').startsWith('srv-')) {
        // 排除项：商品实体 / srv-* 数据事件——原行为（evidence 直挂），见上方裁决顺序注释。
        if (stmts.linkStats) stmts.linkStats.evidence++
        stmts.linkEntity.run(ev.id, resolved, 'evidence')
        maybeAddAlias(db, resolved, c?.ticker)
        continue
      }
      const verdict = linkVerdict(stmts.tickerDict, resolved, evText, { title: ev.title })
      if (verdict === 'reject') {
        if (stmts.linkStats) stmts.linkStats.rejected++
        continue
      }
      if (stmts.linkStats) stmts.linkStats[verdict === 'evidence' ? 'evidence' : 'unverified']++
      stmts.linkEntity.run(ev.id, resolved, verdict === 'evidence' ? 'evidence' : 'llm-unverified')
      if (verdict === 'evidence') maybeAddAlias(db, resolved, c?.ticker)
      continue
    }
    // 多实体同名：无法唯一裁决，跳过（不建不链）。
    if (resolved && resolved.ambiguous) continue

    // ③/④ 未命中：名字自洽（出现在事件文本）才建新实体，否则幻觉丢弃。
    if (!nameAppearsInText(rawName, evText)) continue
    const ticker = canonicalTicker(normalizeTicker(c?.ticker))
    if (!ticker) continue // 无代码无法键控实体（私有公司走 keywords.entities，不建实体）
    // 商品 ticker：与上方 ticker 通道同口径——商品管线负责建行，这里只挂链不建实体
    // （防 ensureCompanyEntity 硬编码 type='company' 误建假商品个股页）。
    if (Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, ticker)) {
      stmts.linkEntity.run(ev.id, ticker, 'llm-name')
      continue
    }
    // 四类宇宙收口（口径）：非四类公司 ticker 建实体但 tracked=0
    // （事件提及照挂链接，不主动花资源）；四类市场照旧 tracked=1。
    const ref = ensureCompanyEntity(db, ticker, savedAt, { name: rawName, tracked: isCoreMarketTicker(ticker) ? 1 : 0 }) ?? ticker
    stmts.linkEntity.run(ev.id, ref, 'llm-name')
  }
  } // ← if (!isMacro()) 实体建行/挂链段结束（macro 下整段跳过）
  // 事件级信源 URL（v18）：ev.sources 由 eventFromLLM 按 sourceIds 同序 zip（{id, url}），
  // 这里逐篇带上 url 写 event_sources。LLM-fresh 事件才有 sources 字段（assembleState
  // round-trip 后只剩 sourceIds）——重写时缺 url，条件更新 不覆盖存量值。
  // 缺 URL 闸：信源无 URL 写 '' 显式空串（宁缺勿错/本应无），
  // 不再写 NULL——NULL 语义保留表存量丢失（db-doctor events-missing-url 只计 NULL；
  // '' 在 eventDetailFull 读路径 (r.url ? ...) 与 NULL 同样被剥掉，消费方无差异）。
  const sourceUrlBy = new Map((Array.isArray(ev.sources) ? ev.sources : []).map((s) => [s?.id, s?.url ?? '']))
  for (const sid of ev.sourceIds ?? []) {
    if (!sid) continue
    ensureSourceExists(db, sid)
    const url = String(sourceUrlBy.get(sid) ?? '').trim()
    stmts.linkSource.run(ev.id, sid, /^https?:\/\//i.test(url) && URL.canParse(url) ? url : '')
  }
  writeEvidence(db, ev)
  return true
}

// 由 SQLite 判断存在性，进程级缓存会在回滚后记住已不存在的行。
function ensureSourceExists(db, id) {
  db.prepare(`INSERT OR IGNORE INTO sources (id, name, tier, score) VALUES (?, ?, 'mainstream', 50)`)
    .run(id, id.startsWith('live:') ? id.slice(5) : id)
}

// 个股 id 撞车拦截（stockStoryId 有损折叠：BRK-A/BRK.A → stock-brk-a，两个实体共用一个
// 个股页 id，/api/story 反解只取第一个）。persistState 每批从 entityRows 快照重建索引；
// 本模块的实体创建收口点（persistStockEntity/ensureCompanyEntity）建新 ref 前查一次：
// 折叠 slug 撞车且 ref 不同 → 重定向到已有实体的 ref（不新建第二行）；同 slug 同 ref
// 的幂等写入原行为不变。db-doctor 的 stock-id-collisions check 是定期体检防线
// （真歧义碰撞由它列出，人工裁决）。进程内去重防 cron 每分钟 persist 刷屏。
let _slugIndex = new Map()
const _slugWarned = new Set()
function logSlugRedirect(ticker, owner, slug) {
  const key = `${ticker}>${owner}`
  if (_slugWarned.has(key)) return
  _slugWarned.add(key)
  console.warn(`[entities] slug collision redirect: ${ticker} -> ${owner} (${slug})`)
}

// 建实体必触发回填（治本三件套之二）：本模块所有实体创建收口点
// （ensureCompanyEntity / persistStockEntity）真正新建行时把 ticker 记入本集合，由
// index.mjs 的 persistStateWithBackfill 在每次写状态后 drain（takeNewEntityTickers）
// → queueEntityBackfill 异步排队回填（快照 + 90 日历史，不阻塞请求）。
// 只记录不触发（DB 层不做网络调用）；脚本进程内记录无人 drain，随进程退出丢弃（无害）。
const _newEntityTickers = new Set()
function restorePendingTickers(previous) {
  _newEntityTickers.clear()
  for (const ticker of previous) _newEntityTickers.add(ticker)
}

export function takeNewEntityTickers() {
  if (!_newEntityTickers.size) return []
  const out = [..._newEntityTickers]
  _newEntityTickers.clear()
  return out
}
// name 参数：LLM 逐字照抄的公司名。新建实体时写进 name/name_zh（CJK 归 name_zh，
// 其余归 name）；实体已存在但名字为空时（如 tickers 循环刚建的壳）后补名字。
// slug 撞车拦截：折叠 slug 已有其他 ref → 跳过新建，返回已有实体的 ref，调用方拿
// 返回 ref 挂链（LLM 输出连字符写法 BRK-A 而库里规范是 BRK.A 的场景）。
function ensureCompanyEntity(db, ticker, savedAt, opts = {}) {
  if (!ticker) return null
  // 幽灵实体归并治本：canonical 映射（BHP.JO→BHP.AX 等）——建实体前重定向到真身 ref，
  // 调用方拿返回 ref 挂链（writeEventRow 的 ticker/companies 通道都经本收口建实体）。
  ticker = canonicalTicker(ticker)
  const llmName = typeof opts?.name === 'string' ? opts.name.trim() : ''
  // tracked 默认值：新建行 tracked=0 = 被动提及的非四类公司
  // （不主动花资源）；四类市场调用方传 1。既有行不受影响（ON CONFLICT DO NOTHING）。
  const tracked = opts?.tracked === 0 ? 0 : 1
  const info = STOCK_TOPICS[ticker]
  const slug = stockStoryId(ticker)
  const slugOwner = _slugIndex.get(slug)
  const redirect = slugOwner && slugOwner !== ticker
  if (redirect) logSlugRedirect(ticker, slugOwner, slug)
  else if (!slugOwner) _slugIndex.set(slug, ticker)
  const ref = redirect ? slugOwner : ticker
  if (!redirect && !db.prepare('SELECT 1 FROM entities WHERE ref=?').get(ref)) {
    const llmIsCjk = llmName && /[一-鿿]/.test(llmName)
    // b1（b1+a'' 治本）：新行 started_at 直接落 clamp 默认值，
    // 不再留 NULL（NULL 曾让新闻深回填拿不到窗口起点而无法跑）。metadata 打
    // startedAt 占位标记（真实上市日后续写入时改为 listDate）——persistStockEntity
    // 的 metadata 是 prevMeta 继承制合并，本标记不会被后续 persist 冲掉。
    const res = db.prepare(`
      INSERT INTO entities (ref, type, name, name_zh, aliases, ticker, lat, lon, place, featured, tracked, started_at, metadata, updated_at)
      VALUES (?, 'company', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ref) DO NOTHING
    `).run(
      ref,
      llmName && !llmIsCjk ? llmName : (info?.nameEn ?? null),
      llmIsCjk ? llmName : (info?.name ?? null),
      TICKER_ENTITY_TERMS[ref] ? JSON.stringify(TICKER_ENTITY_TERMS[ref]) : null,
      ref,
      info?.lat ?? null,
      info?.lon ?? null,
      info?.place ?? null,
      FEATURED_TICKERS.has(ref) ? 1 : 0,
      tracked,
      ENTITY_STARTED_AT_CLAMP,
      JSON.stringify({ ...(info ? { tags: info.tags, ipo: info.ipo } : {}), startedAt: { source: 'clamp-default' } }),
      savedAt,
    )
    // 真正 INSERT 成功（changes=1；conflict 时 DO NOTHING 得 0）→ 记入回填触发集合
    if (res.changes === 1 && tracked) _newEntityTickers.add(ref)
  }
  // 后补 LLM 名字（不依赖上面是否新建）：实体已存在但名字为空时补上，只在空时填。
  // 重定向时也写到已有实体行——空名裸实体正是撞车产物，顺手补名。
  if (llmName) {
    if (/[一-鿿]/.test(llmName)) {
      db.prepare(`UPDATE entities SET name_zh=COALESCE(NULLIF(name_zh,''), ?) WHERE ref=?`).run(llmName, ref)
    } else {
      db.prepare(`UPDATE entities SET name=COALESCE(NULLIF(name,''), ?) WHERE ref=?`).run(llmName, ref)
    }
  }
  return ref
}

// 超短名 ticker 通道：ticker → base（BHP.AX→BHP、2142.HK→2142）→ 唯一 ref；无唯一匹配返回 null。
function resolveTickerBase(tickerBaseIndex, ticker) {
  const sym = normalizeTicker(ticker)
  if (!sym) return null
  return tickerBaseIndex?.get(sym.split('.')[0].toUpperCase()) ?? null
}

// name 自洽判定：公司名（或其归一化形式）出现在事件标题/摘要里才算「真出现在文本」。
function nameAppearsInText(name, text) {
  const n = String(name ?? '').trim()
  const t = String(text ?? '').trim()
  if (!n || !t) return false
  if (t.toLowerCase().includes(n.toLowerCase())) return true
  const nn = normalizeEntity(n)
  const tn = normalizeEntity(t)
  if (!nn || !tn) return false
  return tn.includes(nn)
}

// 顺手把 LLM 给的 ticker 补进实体 aliases（当该实体缺这个 ticker 时）——名字命中已有实体
// 但 LLM 给了个新代码，记录下来供后续证据匹配（buildDynamicEntityTerms 读 aliases）。
function maybeAddAlias(db, ref, ticker) {
  const sym = normalizeTicker(ticker)
  if (!sym || sym.toUpperCase() === String(ref).toUpperCase()) return
  const row = db.prepare(`SELECT aliases FROM entities WHERE ref=?`).get(ref)
  if (!row) return
  let aliases = []
  try { aliases = typeof row.aliases === 'string' ? JSON.parse(row.aliases) : [] } catch { aliases = [] }
  if (!Array.isArray(aliases)) aliases = []
  if (aliases.some((a) => String(a).toUpperCase() === sym.toUpperCase())) return
  aliases.push(sym)
  db.prepare(`UPDATE entities SET aliases=? WHERE ref=?`).run(JSON.stringify(aliases), ref)
}

// ── 客户端 state 裁剪（大库防线，写在 HTTP 边界：写路径永远全量）────────────
// 压测实证：83k 事件 / 5.7k 专题的全量 state = 54.5 MB，浏览器渲染卡死。
// 每个 story 只带最近 N 条事件 + eventsTruncated/eventTotal 标记，完整时间线由
// GET /api/story/:id/events 按需拉取（前端本地展开，不触发签名回传）。
//
// ── ★ 从「裁到最近 N 条」一般化为「列表完全不发 events」──
// 依据：omit 载荷 **75.8% = 6,270,136 B** 是 `stories[].events`，去掉才跨得过 8 MB
// 门槛）/ （消费面实测）/ （`/today` 的跨story更新流改走 `/api/feed`，.5-a已落地）。
// 本函数**就是** 说的那套已有机制的一般化：同一份 `eventsTruncated/eventTotal` 标记 +
// 同一个 `GET /api/story/:id/events` 按需口，只是不再"超限才补"。
//
// 下发形态（**两种 `?detail` 形态一致**，见本文件 .5-b注释与F3变更说明）：
//   · `events` **恒为显式空数组**：列表不携带正文，但保留旧消费者依赖的数组字段；
// 真正的无事件与按需补取由 `eventTotal/eventsTruncated` 区分（契约兼容）。
//   · `eventTotal` **逐 story 全量下发**（既有契约字段；原只在被裁的 story 上出现）——
//     消费面①「纯计数」与前端 `storySignature` 都要它；
//   · `eventsTruncated = n > 0` —— ⚠ **语义已变**：原义「被 40 条上限裁过」，现义「**本列表形态
//     未携带该 story 的事件全集**」（恒等于 `eventTotal > 0`，n=0 时为 false ⇒ 不是恒真字段）。
//     保留该键的理由：6 处既有消费点（EventsPane ×5 / StoryPage ×2）以它作为"按需补全"的闸，
//     删键会把一次读模型变更扩散成更多改动；代价是它与 `eventTotal` 在列表形态下**冗余**，
//     这一点在 F3 变更说明里如实登记（P4 页面迁移时可一并删）。
//   · 入参 `maxEvents` 已**不再生效**（列表不发事件 ⇒ 没有可裁的东西）。参数保留只为调用点
//     零改动 + 语义自证：**翻它不会再让事件回来**，回滚点是 `DETACH_LIST_EVENTS`。
export const DETACH_LIST_EVENTS = true // ← .5-b 单点回滚开关：改 false + 重新部署即恢复"最近 N 条"旧形态
export function truncateStateForClient(state, maxEvents) {
  const max = Math.max(10, Number(maxEvents) || 40)
  if (!DETACH_LIST_EVENTS) {
    let changed = false
    const stories = (state.stories ?? []).map((s) => {
      const n = s.events?.length ?? 0
      if (n <= max) return s
      changed = true
      return {
        ...s,
        events: s.events.slice(-max), // events 按日期升序（assembleState 保证），保留最近
        eventsTruncated: true,
        eventTotal: n,
      }
    })
    if (!changed) return state
    return { ...state, stories }
  }
  // ⚠ 绝不 mutate 入参：readStateFileCached() 返回进程内共享的组装缓存对象（与
  //   stripStoryDetailForClient 同一条纪律），原地 delete 会让一次请求永久污染后续响应。
  const stories = (state.stories ?? []).map((s) => {
    const out = { ...s }
    delete out.events
    // 契约兼容：正文仍按需补取，但显式给旧消费者一个空数组，
    // 避免“有 eventTotal、却没有 events 字段”被误判为响应损坏。
    out.events = []
    const n = Array.isArray(s.events) ? s.events.length : Number(s.eventTotal ?? 0)
    out.eventTotal = n
    out.eventsTruncated = n > 0
    return out
  })
  return { ...state, stories }
}

// ── /api/state 双下发窗口─────────────────────────────
// 依据：state-size-p2-.md :280「移除字段不是 additive，需前端同批上线——
// 建议保留一个 window 的双下发」。语义与默认值由 LIMITS.state.defaultDetail 单一持有
// （缺省 'full' = 四段照旧下发，旧前端零影响），请求级用 `GET /api/state?detail=omit`
// 显式覆盖。本函数只在下发前摘键，**不改裁剪语义**（truncateStateForClient 保持原样）。
//
// 摘掉的四段 = 已迁到按需端点的四段（原方案即四段，`record` 于补迁）：
//   analysis / record
// **record 的迁出依据**（「按原四段执行」）：上一步只算 gzip 边际
// （26,556 B）故留 state，**漏算 raw**——record 的 raw 是 425,811 B（全站最大的「高压缩比」
// 段之一：`forecastRecordsByStory` 全表按 story 分组的计数对象，字段极规整）。omit 态实测
// raw 因此从 8,131,426（方案预算四段全迁）变成 8,549,888（record 留 state）。
// 消费路径 = `GET /api/records`（站级批量，一次取数，见 storyRecordsAll）；单 story 走
// `GET /api/story/:id/detail`。
//
// ⚠ 绝不 mutate 入参：readStateFileCached() 返回的是进程内共享的组装缓存对象
//   （assembleStateCached 的同一引用）。原地 delete 会让一次 omit 请求永久污染后续
//   full 请求的响应。故逐 story 建新对象、只复制不修改。
export function stripStoryDetailForClient(state) {
  const stories = (state.stories ?? []).map((s) => {
    const hasAnalysis = Object.prototype.hasOwnProperty.call(s, 'analysis')
    const hasRecord = Object.prototype.hasOwnProperty.call(s, 'record')
    if (!hasAnalysis && !hasRecord) return s
    const out = { ...s }
    if (hasAnalysis) delete out.analysis
    if (hasRecord) delete out.record
    return out
  })
  return { ...state, stories }
}

// 单个 story 的完整事件（/api/story/:id/events）：topic 走 story_events，
// stock 走 event_entities（虚拟视图与 assembleState 同口径：ticker 键控）。
export function storyEventsFull(db, storyId, { limit, before } = {}) {
  const macro = isMacro()
  if (macro) ensureMacroPolicyFns(db)
  const stock = String(storyId).startsWith('stock-')
  const owner = stock
    ? db.prepare('SELECT ref FROM entities').all().find(r => stockStoryId(r.ref) === storyId)?.ref ?? null
    : storyId
  return readTimeline(db, { id: storyId, owner, stock, macro, limit, before, jsonParse,
    visibility: macro ? `AND ${macroEventVisibleSql('ev')}` : '' })
}

// ── GET /api/feed：跨 story + 时间窗的事件流（.5-a第一交付物）──────────
// 依据（唯一事实来源）：****
// （参数表 / 响应形状 / 游标选型 / 落址）；硬约束出处 ****。
// 语义 = `/today` 的「近 48h、跨全站、上限 200 条」更新流（`src/modules/present/lib/feed.ts:41/43/194`）
// ——**服务端侧的唯一实现**（本口同时解两件事： 列表去 `events` 的省流量前提，删v1的前置）。
//
// ★ 落址（**不要再选型**）：实现**已批 ** 的 `GET /api/feed`
// **不要新建 `/api/v2/events`**。
//   **`/api/feed` 是本仓唯一一处刻意不落 `/api/v2/*` 的端点**（理由：它是**组合视图（feed）**、
//   不是 v2 资源族里某个既有资源的第二实现）。**后人若发现它没落在 v2 下，那是有意的；不得因此
//   新建 `/api/v2/events`（那就是两个端点并存 = 真正的「同一语义两套实现」）。** 若日后产品要求
//   统一命名，正确动作 = **把唯一实现重命名进 v2**，绝不是新增。
//
// ★ 为什么必须是**集合式 SQL**（本函数存在的技术理由）：既有单 story 读口
//   `storyEventsFull` 的 `build(row)` **对每条事件发 4 次预备查询**（上第 :3068-3072：
//   `event_sources` / `event_subject_tags` / `event_entities` / `keywords`）⇒ 48h 窗 229 行 ≈
//   **900+ 次子查询**。本函数反过来：**先取本页事件行，再按 `IN (...)` 批量带出关联表** ⇒
//   固定 6 条 SQL、子查询数从 O(行数) 降到 O(1)。**不得**改成逐行调用 `storyEventsFull`。
//
// ★ 游标 = **keyset（seek）**、绝不是 limit/offset（三条理由）：本口的集合是**滑动窗口**
//   `[now-48h, now]`（每次请求都在移动），且 cron 每 30 分钟在**时间倒序的头部**插入新行 ⇒
//   offset 分页在"头部插入"下**必漏行/重复行**（不是概率问题，排序方向还会放大它）。
//   排序键 = `(datetime(date) DESC, id DESC)`，游标 = 末行的 `(date, id)`；
//   `WHERE (date,id) < (cursor.date, cursor.id)`。
//   注：用 `datetime()` 而非裸字符串比较——`events.date` 实测并存 **5 种写法**
//   （`YYYY-MM-DD` / `…THH:MM:SS` / `…SSZ` / `…SS.SSSZ` / `…+08:00`），裸字符串序会把带时区
//   偏移的行排错位；`datetime()` 归一为 UTC，且不可解析值返回 NULL（= 被两侧边界同时排除，
//   与 `feed.ts:198` 丢弃不可解析日期的既有行为同向）。
//
// ★ 候选集 = `feed.ts` 扫过的那个集合（等口径，**不是**"全部事件"）：topic 侧 `story_events`、
//   个股侧 `event_entities ⋈ entities(type='company', tracked=1)`——`assembleState` 的个股视图
//   只发 `tracked=1` 实体，故未 tracked 实体的事件本就不是 feed 的候选。
//
// ⚠ **口径边界（有意）**：本函数**不算** `isEvidence`、**不做**日分段（(b)/(c)）：
//   前者由客户端用 `/api/v2/stories` 已下发的 `forecast` 现算（服务端再算一遍 = 同一语义两套实现），
// 者是**浏览器本地时区**口径（`feed.ts:47-53` 的教训：UTC切片在UTC+8/+10错标一天）。
export const FEED_WINDOW_MS = 48 * 60 * 60 * 1000
/** 默认页大小（实测50行 ≈ 44 KB，是PR B估的10–40 KB/页的上沿，故取50不取100）。 */
export const FEED_DEFAULT_LIMIT = 50
/** 上限 = `FEED_UPDATES_MAX`（`src/modules/present/lib/feed.ts:43`）**同值**：渲染硬顶就是 200，端点不该允许
 *  超过渲染上限的页。⚠ 该常量在 `server/limits.mjs` 里**没有**对应旋钮，而本次的文件边界不含
 *  `limits.mjs` ⇒ 此处就地声明并注明双写面（改 `feed.ts:43` 必须同步本行；前端常量本就在
 *  `feed.ts` 而非 `limits.mjs`，见该文件 :29-30 的自述）。 */
export const FEED_MAX_LIMIT = 200

/** 候选集谓词（两处共用：本页查询与 total 计数——**同一份文本**，避免两处漂移）。 */
const FEED_ANCHOR_PREDICATE = `(
      EXISTS (SELECT 1 FROM story_events se WHERE se.event_id = ev.id)
      OR EXISTS (
        SELECT 1 FROM event_entities ee JOIN entities e ON e.ref = ee.entity_ref
        WHERE ee.event_id = ev.id AND e.type = 'company' AND e.tracked = 1
      )
    )`

// ── located 投影过滤的坐标谓词（.5-c，审计的密度处置）────────────
// ★ **SQL 侧唯一实现 = 直接调用 `isValidCoord`**（经 `ensureFeedCoordFn` 注册的确定性 UDF），
//   而**不是**在 SQL 里把判据再写一遍。理由（这条是本改动的承重点，别改成"近似 SQL 判据"）：
//   `isValidCoord` 的四条里有**一条是 JS 正则**（抽象地名 `ABSTRACT_PLACES`：全球/欧洲/中东…），
//   SQL 无法复刻；若 SQL 侧写一份"差不多"的判据（例如只管 lat/lon 非空 + 非 Null Island），
//   被它放进 `located=1` 的行里就会有假坐标行，而**投影仍按 `isValidCoord` 不给 `location`**
//   ⇒ 同一个响应自相矛盾（`located=1` 却有条目没有坐标），并且那段 SQL 与 JS 会静默漂移。
// ⇒ 本仓对"同一语义两套实现"的态度见迁移方案 （feed落址同精神）：
//     **宁可多一个确定性 UDF，也不写第二份判据。**
//   为什么必须进 SQL、不能"取完页再在 JS 里筛"：那样会**截短页面**（LIMIT 取回 N 行、筛掉 k 行
//   ⇒ 返回 N−k 行且 `nextCursor` 仍指向被筛掉的那行之后）⇒ keyset 语义与
//   "page1 + page2 == L[1:2n]"这条不变式当场破。**过滤必须是候选集的一部分**（与 total 同谓词）。
const FEED_LOCATED_PREDICATE = 'bl_coord_ok(ev.lat, ev.lon, ev.place) = 1'

// ── 宏观形态的候选集谓词（v0.4）─────────────────
// 口径：**只认有可见 topic 锚点的事件**——个股锚点（event_entities ⋈ entities）不计入，
// 8 个下线 IDX 的 topic 锚点也不计入（"只有隐藏专题/个股锚点"的事件整条排除）。
// 与 FEED_ANCHOR_PREDICATE 一样是**候选集的一部分**（total 与本页同一份文本）：
// 若取完页再在 JS 里筛，会截短页面并让 nextCursor 指向被筛掉的行之后（keyset 语义破裂）。
const FEED_MACRO_ANCHOR_PREDICATE = `(
      EXISTS (
        SELECT 1 FROM story_events se JOIN stories s ON s.id = se.story_id
        WHERE se.event_id = ev.id
          AND s.id NOT IN (${HIDDEN_STORY_IDS.map((id) => `'${id}'`).join(', ')})
      )
    )`

/** UDF 注册（每连接一次）：`bl_coord_ok(lat, lon, place) -> 1|0`，函数体就是 `isValidCoord`。
 *  `deterministic: true` 是**必需**的（否则 SQLite 不能对它做任何常量折叠/索引优化，且语义上
 *  它就是纯函数）；用 WeakSet 记已注册连接 ⇒ 同一连接重复注册（node:sqlite 会抛"已存在"）
 *  与不同连接互相污染都不会发生。⚠ 若传入的 db 没有 `.function`（机检脚本的计数包装器就是
 *  这种鸭子类型），这里**静默跳过**：真正执行 `located=1` 查询时会由 SQLite 报
 *  `no such function: bl_coord_ok`（**当场失败**，不会静默返回未过滤的结果）。 */
const feedCoordFnReady = new WeakSet()
function ensureFeedCoordFn(db) {
  if (typeof db?.function !== 'function' || feedCoordFnReady.has(db)) return
  db.function('bl_coord_ok', { deterministic: true }, (lat, lon, place) => (isValidCoord(lat, lon, place) ? 1 : 0))
  feedCoordFnReady.add(db)
}

/** keyset 游标编码：`base64url(JSON{d,i})`，d = 末行 date（原样、不归一）、i = 末行 id。
 * 形状与的示例（`eyJkIjoiMjAyNi0wOS0xN1QwODo…`）逐字一致。 */
export function encodeFeedCursor(row) {
  return Buffer.from(JSON.stringify({ d: row.date, i: row.id }), 'utf8').toString('base64url')
}

/** 游标解码：任何非法输入一律返回 `null`（调用方据此 **400**，绝不静默当成"从头再来"——
 *  「静默重头」正是 offset 语义的病：第 2 页悄悄变成第 1 页、客户端拿到重复行而不自知）。 */
export function decodeFeedCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor) return null
  let obj = null
  try {
    obj = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  const d = obj.d
  const i = obj.i
  if (typeof d !== 'string' || typeof i !== 'string' || !d || !i) return null
  if (!Number.isFinite(Date.parse(d))) return null
  return { d, i }
}

/**
 * 跨 story 时间窗事件页（`GET /api/feed` 的唯一取数口）。
 *
 * @param db       node:sqlite DatabaseSync
 * @param opts.since ISO8601（含下界，闭区间）
 * @param opts.until ISO8601（含上界，闭区间）——调用方保证它**不晚于请求时刻**（未来日期排除，
 * 这是本口最容易做错的一条： 实测 48h 窗内另有 56 个**未来日期**预告事件，
 *                  `feed.ts:200` 的守卫明确排除它们）
 * @param opts.limit 1..FEED_MAX_LIMIT（校验在 HTTP 层；此处按传入值取 `limit+1` 行探测"是否还有下一页"）
 * @param opts.cursor 已解码的 keyset 游标 `{d,i}`（null = 首页）
 * @param opts.located **缺省 `false` = 今天的行为逐字不变**（无任何附加谓词 ⇒ 同参同响应、同 ETag）。
 *                  `true` = 只回**带有效坐标**的事件（坐标判据 = `isValidCoord`，见
 *                  `FEED_LOCATED_PREDICATE` 段注释）⇒ 每一项必带 `location`。**这是同一端点的
 *                  一种查询模式（投影过滤），不是第二个端点、也不改响应形状**。
 * @returns {{total:number, items:Array, nextCursor:string|null}}
 *   items[] = `{event, anchors[], breaking}`；anchors[] = `{storyId,title,kind,tickers,urgency}`
 *   （**url / category 由 HTTP 层补**：那是展示字段，且 category 的单源在 `v2-api.mjs` 的
 *   `categoryOfStory`——本模块不能 import 它（`v2-api.mjs` 反向 import 本模块 = 成环））。
 *   `total` = 窗口内去重行数；`located=true` 时 = 其中**带有效坐标**的行数（谓词与候选集同源）。
 */
export function feedWindowPage(db, { since, until, limit = FEED_DEFAULT_LIMIT, cursor = null, located = false } = {}) {
  if (located) ensureFeedCoordFn(db)
  // macro（GET /api/feed）：候选集换成"有可见 topic 锚点"的谓词；个股锚点整类不计。
  const macro = isMacro()
  if (macro) ensureMacroPolicyFns(db)
  const anchorPredicate = macro ? FEED_MACRO_ANCHOR_PREDICATE : FEED_ANCHOR_PREDICATE
  // 窗口谓词（**无** seek 项）：total 与首页共用；带游标时 total 仍是"窗口内去重行数"
  
  // ⚠ located 与宏观可见性谓词都必须在这份共用文本里，不能取页后再筛。
  const windowWhere = `
    WHERE datetime(ev.date) >= datetime($since)
      AND datetime(ev.date) <= datetime($until)
      ${located ? `AND ${FEED_LOCATED_PREDICATE}` : ''}
      ${macro ? `AND ${macroEventVisibleSql('ev')}` : ''}
      AND ${anchorPredicate}`
  // keyset seek：与 ORDER BY **逐项对应**（先比 datetime(date)、再比 id），才是稳定全序。
  const seekWhere = cursor
    ? `
      AND (datetime(ev.date) < datetime($cdate)
           OR (datetime(ev.date) = datetime($cdate) AND ev.id < $cid))`
    : ''

  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM events ev${windowWhere}`)
    .get({ since, until }).c ?? 0)

  const pageParams = { since, until, limit: limit + 1 }
  if (cursor) {
    pageParams.cdate = cursor.d
    pageParams.cid = cursor.i
  }
  const probed = db.prepare(`
    SELECT ev.id, ev.date, ev.title, ev.summary, ev.major, ev.enriched,
           ev.image_url, ev.lat, ev.lon, ev.place, ev.keywords, ev.correction
    FROM events ev${windowWhere}${seekWhere}
    ORDER BY datetime(ev.date) DESC, ev.id DESC
    LIMIT $limit
  `).all(pageParams)

  const hasMore = probed.length > limit
  const rows = hasMore ? probed.slice(0, limit) : probed
  const nextCursor = hasMore && rows.length ? encodeFeedCursor(rows[rows.length - 1]) : null

  if (!rows.length) return { total, items: [], nextCursor: null }

  // ── 下面是"集合式"的关键：三条批量关联查询，按本页 id 集合一次取全（不是每行 4 次）──
  const ids = rows.map((r) => r.id)
  const ph = ids.map(() => '?').join(',')
  const srcByEvent = byEvent(db.prepare(`SELECT event_id, source_id FROM event_sources WHERE event_id IN (${ph})`).all(...ids))
  const tagByEvent = byEvent(db.prepare(`SELECT event_id, tag FROM event_subject_tags WHERE event_id IN (${ph})`).all(...ids))
  const entByEvent = byEvent(db.prepare(`SELECT event_id, entity_ref FROM event_entities WHERE event_id IN (${ph})`).all(...ids))

  // 锚点：topic（story_events ⋈ stories）+ 个股（event_entities ⋈ entities，只 tracked 公司）。
  // macro：只发可见 topic 锚点（隐藏 IDX 不出现、个股锚点整类不发）——与候选集谓词同口径，
  // 保证「页面里的每一条都至少有一个 anchor，且 anchor 都是可见专题」。
  const topicRows = db.prepare(`
    SELECT se.event_id, s.id AS story_id, s.title AS title, s.urgency AS urgency
    FROM story_events se JOIN stories s ON s.id = se.story_id
    WHERE se.event_id IN (${ph})
      ${macro ? `AND s.id NOT IN (${HIDDEN_STORY_IDS.map((id) => `'${id}'`).join(', ')})` : ''}
  `).all(...ids)
  const stockRows = macro ? [] : db.prepare(`
    SELECT ee.event_id, e.ref AS ref, e.ticker AS ticker, e.name AS name, e.name_zh AS name_zh, e.urgency AS urgency
    FROM event_entities ee JOIN entities e ON e.ref = ee.entity_ref
    WHERE ee.event_id IN (${ph}) AND e.type = 'company' AND e.tracked = 1
  `).all(...ids)

  // topic 锚点的 tickers：与 assembleState 的 `topicTickers` **同规则**（事件级聚合：按事件
  // 日期升序 + rowid 稳定序、ticker 形态过滤、去重、上限 10）——一次集合式查询算全页，
  // 不为每个 story 单独跑一遍（此处**不**过滤时间窗：assembleState 也是对该 story 的全部事件聚合）。
  const topicIds = [...new Set(topicRows.map((r) => r.story_id))]
  const tickersByStory = new Map()
  if (topicIds.length && !macro) {
    const tph = topicIds.map(() => '?').join(',')
    const agg = db.prepare(`
      SELECT se.story_id AS story_id, ee.entity_ref AS ref
      FROM story_events se
      JOIN events ev ON ev.id = se.event_id
      JOIN event_entities ee ON ee.event_id = se.event_id
      WHERE se.story_id IN (${tph})
      ORDER BY se.story_id, ev.date ASC, ev.rowid ASC
    `).all(...topicIds)
    for (const r of agg) {
      if (!isTickerRef(r.ref)) continue
      const arr = tickersByStory.get(r.story_id) ?? []
      if (!arr.includes(r.ref) && arr.length < 10) arr.push(r.ref)
      tickersByStory.set(r.story_id, arr)
    }
  }

  const anchorsByEvent = new Map()
  const pushAnchor = (eventId, anchor) => {
    const arr = anchorsByEvent.get(eventId) ?? []
    arr.push(anchor)
    anchorsByEvent.set(eventId, arr)
  }
  for (const r of topicRows) {
    pushAnchor(r.event_id, {
      storyId: r.story_id,
      title: r.title,
      kind: 'topic',
      tickers: tickersByStory.get(r.story_id) ?? [],
      urgency: r.urgency,
    })
  }
  for (const r of stockRows) {
    const { ticker, id, title } = stockStoryPresentation(r)
    pushAnchor(r.event_id, {
      storyId: id,
      title,
      kind: 'stock',
      tickers: [ticker],
      urgency: r.urgency ?? 3,
    })
  }

  const items = rows.map((r) => {
    const ev = projectEvent(r, 'feed', {
      sources: srcByEvent.get(r.id),
      tags: tagByEvent.get(r.id),
      entities: entByEvent.get(r.id),
    })
    const anchors = anchorsByEvent.get(r.id) ?? []
    // macro：item 级补 `tags`（= 事件标签去重并集）供前端做宏观垂直筛选
    // （政策/矿产/地缘/能源/贸易，见 uiux-macro-pivot）。event.tags 本身已存在，
    // 这里只在顶层镜像一份，避免前端为筛选逐条下钻 event。full 模式不加（形状零变化）。
    const item = { event: ev, anchors, breaking: anchors.some((a) => a.urgency >= 4) }
    if (macro) item.tags = [...new Set(ev.tags ?? [])]
    return item
  })

  return { total, items, nextCursor }
}

// ── 单 story 按需详情（GET /api/story/:id/detail）────────
// 依据：方案 D 表 :262
// 与风险段 :280（双下发窗口）。把「非首屏、按 story 展开」的负载从 /api/state 迁到本
// 读路径。**纯读**：真源与 assembleState 完全同一批函数（forecastForStory /
// forecastRecordsByStory / entities.analysis 列），**不新增写路径、不碰 persistState、
// 不进 storySignature 签名链**（这正是方案判定 「零红线接触」的原因）。
//
// 字段口径（与 /api/state 逐字段等价，同一真源同一口径，不改名不改语义）：
//   analysis     ← stories[].analysis                     （仅个股视图；专题行恒无此键）
// record ← stories[].record —— **补迁**（原方案就是四段
//                  上一步只算 gzip 边际 26,556 B 而漏算 raw 425,811 B）。真源 = 同一
//                  `forecastRecordsByStory(db, storyId)`（assembleState 用的同一个函数，
//                  只是加了 `AND story_id=?` 过滤），故逐字段等价由「同函数」保证。
//
// 零信息损失），且任一行在响应中只出现一次。
// ⚠ **上面这句「逐行相同、零信息损失」依赖「两段行内 `status` 口径一致」**（
//   (c) 单补注）：该断言此前**被实测证伪** —— 并集的行数/`at`/`verdict` 全对，但 graded 行的
//   `status` 从 'graded' 变成 undefined（`gradedRowToOutlook` 当时从不设 status），而 `status`
//   title）⇒ 已裁决灰带被标成「未到期裁决（不计入战绩）」，与战绩账本对撞。
// 行内 `status` 的下发口径（逐字段等价，不是"紧跟在零信息损失后面"的笼统保证）：
//   ⇒ 两段同名同值语义，调用方按 `at` 去重时无论保留哪一条都拿得到 `status`

// ⚠ 规则 1：本端点返回的是价格**预测档案**（生成时锁定、只读、不回传），不是行情现价；
//   易变行情仍只走 /api/stock/* 旁路表，绝不进 story 视图/签名链。
// 返回 null = 该 story 在本库不存在（路由层转 404）。
export function storyDetailFull(db, storyId) {
  const id = String(storyId ?? '')
  if (!id) return null
  const isStockStory = id.startsWith('stock-')
  let entityAnalysis = null
  if (isStockStory) {
    // 个股视图：story id 是 stockStoryId 的有损折叠，用 entities.ref 正变换反解
    // （与 storyEventsFull / persistState 同一手法）。口径 = assembleState 的
    // trackedEntities 谓词（type='company' AND tracked=1），保证「能出现在 state 的
    // 个股 story」才有详情。
    const ent = db.prepare(`SELECT ref, analysis FROM entities WHERE type='company' AND tracked=1`).all()
      .find((r) => stockStoryId(r.ref) === id)
    if (!ent) return null
    entityAnalysis = ent.analysis ?? null
  } else if (!db.prepare(`SELECT 1 AS ok FROM stories WHERE id=?`).get(id)) {
    // 专题/商品/指数 story 行；不在 stories 表但账本里有行（防御：孤儿 story_id）也算存在
    if (!db.prepare(`SELECT 1 AS ok FROM forecast_events WHERE story_id=? LIMIT 1`).get(id)) return null
  }

  const out = { id }
  // analysis：与 assembleState 的 `...(ent.analysis ? { analysis: jsonParse(ent.analysis, undefined) } : {})`
  // 同口径；JSON 解析失败时 state 侧序列化后该键消失，这里同样不下发（保持逐字段等价）。
  if (entityAnalysis) {
    const parsed = jsonParse(entityAnalysis, undefined)
    if (parsed !== undefined) out.analysis = parsed
  }
  // record：与 assembleState 的 `recordByStory.get(s.id)` 同一函数（加 story_id 过滤），
  // 同输入同输出。键缺席语义与 state 一致：该 story 在账本表无行 → 不下发该键。
  const rec = forecastRecordsByStory(db, id).get(id)
  if (rec) out.record = rec
  return out
}

// /api/records 返回每个 story 的完整计数，供前端在任意专题子集上求和。
// totals 包含没有可见专题的账本行，仅供全库对账；各页面应按自己展示的专题求和。
export function storyRecordsAll(db, { snapshotDbPath = null } = {}) {
  // /api/records 走独立只读连接的事务快照，避免建表信息和聚合结果跨越其他连接的提交。
  // 旧调用不传路径时保持原连接与原行为；只读快照的宏策略 UDF 由聚合函数自行注册。
  if (snapshotDbPath) {
    const snapshot = new DatabaseSync(snapshotDbPath, { readOnly: true })
    let transaction = false
    try {
      snapshot.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN;')
      transaction = true
      const payload = storyRecordsAll(snapshot)
      snapshot.exec('COMMIT')
      transaction = false
      return payload
    } finally {
      if (transaction) {
        try { snapshot.exec('ROLLBACK') } catch { /* 保留原始构建错误 */ }
      }
      snapshot.close()
    }
  }
  const map = forecastRecordsByStory(db)
  const records = {}
  const totals = emptyRecord()
  for (const [sid, rec] of map) {
    records[sid] = rec
    addAxes(totals.event, rec.event)
    addAxes(totals.eventBySensitivity.date_sensitive, rec.eventBySensitivity?.date_sensitive)
    addAxes(totals.eventBySensitivity.date_insensitive, rec.eventBySensitivity?.date_insensitive)
    addAxes(totals.eventByPrecision.day, rec.eventByPrecision?.day)
    addAxes(totals.eventByPrecision.week, rec.eventByPrecision?.week)
    addAxes(totals.eventByPrecision.month, rec.eventByPrecision?.month)
  }
  return { records, totals, storyCount: map.size }
}

// ── 事件详情页（/api/event/:id）──────────────────────────────────────────────
// 单事件完整视图（一等导航单元）：事件本体（buildEvent 同口径）+ 信源直接解析
// （前端 sources registry 可能缺新源）+ 所属专题清单（story_events 反向查，
// isPrimary 标记；另含事件 tickers 的个股实体视图，forecast 由账本表组装）+ 主专题
// 前后文脉 ±N（date+rowid 双键排序定位）。只做数据搬运，不提取「活跃预测」——
// 该口径由前端 extractPending 单一维护（见 WatchForecast.tsx）。
export function eventDetailFull(db, eventId) {
  const evRow = db.prepare(`SELECT * FROM events WHERE id = ?`).get(eventId)
  if (!evRow) return null
  // 详情与列表共用“旧标记 + 当前文本”谓词，不能只在详情认旧标记。
  if (isMacro()) {
    ensureMacroPolicyFns(db)
    if (!isVisibleMacroEvent(evRow)) return null
  }

  const event = projectEvent(evRow, 'detail', {
    sources: db.prepare(`SELECT source_id FROM event_sources WHERE event_id=?`).all(evRow.id),
    tags: db.prepare(`SELECT tag FROM event_subject_tags WHERE event_id=?`).all(evRow.id),
    entities: isMacro() ? [] : db.prepare(`SELECT entity_ref FROM event_entities WHERE event_id=?`).all(evRow.id),
  })
  const tickers = event.tickers ?? []

  // 信源直接解析好（详情页深链不依赖前端 registry）。
  // 事件级 URL（es.url，v18 起信源错配治本）：优先取
  // event_sources.url（该事件该源的真实文章外链）；缺失（存量行）如实 NULL——
  // **不回退注册表 s.url**（注册表 url 是源头级代表 URL，回退即错配）。
  const sources = db.prepare(`
    SELECT s.id, s.name, s.tier, s.score, s.note, es.url
    FROM event_sources es JOIN sources s ON s.id = es.source_id
    WHERE es.event_id = ? ORDER BY es.rowid ASC
  `).all(evRow.id).map((r) => ({
    id: r.id, name: r.name, tier: r.tier, score: r.score,
    ...(r.note ? { note: r.note } : {}), ...(r.url ? { url: r.url } : {}),
  }))

  // 所属专题（story_events 反向查，多对多；isPrimary 排序在前）
  // macro（uiux-macro-pivot）：事件的"所属专题"只列可见专题——
  // 8 个下线 IDX 不出现（隐藏专题的事件详情页不再显示它）。
  const memberRows = db.prepare(`
    SELECT se.story_id, se.is_primary, s.title, s.urgency, s.status, s.forecast, s.forecast_at
    FROM story_events se JOIN stories s ON s.id = se.story_id
    WHERE se.event_id = ?
      ${isMacro() ? `AND s.id NOT IN (${HIDDEN_STORY_IDS.map((id) => `'${id}'`).join(', ')})` : ''}
    ORDER BY se.is_primary DESC, se.rowid ASC
  `).all(evRow.id)
  // 计数、最近日期和主专题上下文必须基于同一组可见事件。
  const visible = isMacro() ? `AND ${macroEventVisibleSql('ev')}` : ''
  const topicActivity = db.prepare(`
    SELECT COUNT(*) AS n, MAX(ev.date) AS latest
    FROM story_events se JOIN events ev ON ev.id = se.event_id
    WHERE se.story_id = ? ${visible}
  `)
  function activity(id, forecastAt, { n, latest }) {
    return {
      eventTotal: n,
      ...(latest ? { latestEventDate: latest } : {}),
      ...forecastSpread(forecastForStory(db, id), forecastAt),
    }
  }
  const stories = memberRows.map(r => ({
    id: r.story_id,
    kind: 'topic',
    title: r.title,
    urgency: r.urgency ?? 3,
    isPrimary: r.is_primary === 1,
    ...activity(r.story_id, r.forecast_at, topicActivity.get(r.story_id)),
  }))

  // 个股实体视图（事件 tickers 的 company 实体）：kind='stock' 虚拟 story 同口径，
  // 带 tickers/forecast，供前端「相关标的」区块渲染活跃涨跌预测与进度
  // macro：个股整类软下线——事件页不再挂"相关标的"个股视图。
  if (tickers.length && !isMacro()) {
    const ph = tickers.map(() => '?').join(',')
    const entRows = db.prepare(`SELECT * FROM entities WHERE type='company' AND ref IN (${ph})`).all(...tickers)
    // 个股原来按链接计数；LEFT JOIN 保留缺失事件的历史链接。
    const stockActivity = db.prepare(`
      SELECT COUNT(*) AS n, MAX(ev.date) AS latest
      FROM event_entities ee LEFT JOIN events ev ON ev.id = ee.event_id
      WHERE ee.entity_ref = ?
    `)
    for (const ent of entRows) {
      const ticker = ent.ticker || ent.ref
      const id = stockStoryId(ticker)
      stories.push({
        id,
        kind: 'stock',
        title: stockEntityTitle(ent, ticker),
        urgency: ent.urgency ?? 3,
        isPrimary: false,
        tickers: [ticker],
        ...activity(id, ent.forecast_at, stockActivity.get(ent.ref)),
      })
    }
  }

  // 前后文脉：主专题时间线切片 ±N（同日期多事件用 rowid 双键保证确定性）。
  // story_events 是全量关联（裁剪只发生在 /api/state 的 HTTP 边界），上下文天然完整。
  const CONTEXT_N = 3
  let context = null
  if (memberRows.length) {
    const primary = memberRows[0] // 已按 is_primary DESC 排序：有主即主，无主即第一个所属专题
    const rows = db.prepare(`
      SELECT ev.id, ev.date, ev.title, ev.major
      FROM story_events se JOIN events ev ON ev.id = se.event_id
      WHERE se.story_id = ? ${visible}
      ORDER BY ev.date ASC, ev.rowid ASC
    `).all(primary.story_id)
    const idx = rows.findIndex((r) => r.id === evRow.id)
    if (idx >= 0) {
      const summary = (r) => ({ id: r.id, date: r.date, title: r.title, major: !!r.major })
      context = {
        storyId: primary.story_id,
        storyTitle: primary.title,
        before: rows.slice(Math.max(0, idx - CONTEXT_N), idx).map(summary),
        after: rows.slice(idx + 1, idx + 1 + CONTEXT_N).map(summary),
      }
    }
  }

  return { event, sources, stories, context }
}

// ── /api/v2/* 写端点定向读写 helper────────────
// 依据：。
// 纪律（可机检）：
//   · 本块**只做定向单资源读写**：每条 SQL 都是 WHERE id=? 的点查询/单表 UPDATE，绝不
//     调用 assembleState / readStateFile；SQL 文本集中在本层，HTTP 层（v2-api.mjs）不写裸
//     SQL。写路径**不允许**全量组装（计划 A11）。
// · 写语义复用抽取面：buildWriteStmts / buildWriteContext / writeEventRow /
//     linkEventToStory / detachEventFromStory / deleteStoryRow / upsertSourceRow。本块是
//     这些原语的薄封装（单行读取 / 白名单列 patch / 幂等插入），不复制证据裁决、宏观红线
//     闸、关键词归一、detach 标记那套语义。
// · 不新增 schema/DDL；不删 events/sources 行（只删stories行，只解链）。
//   · 事务边界由调用方（v2-api）用 SAVEPOINT 开；本块函数只在调用方事务内跑。

/** 允许 patch 的 story 列白名单（patch 键 → 列名）。与 persistState 的 upsertStory 列
 * 集对齐但**不含 position/kind/forecast/created_at**—— 明确「position 不动」、forecast
 *  由预测管线专属；created_at 不重写。 */
export const STORY_PATCH_COLUMNS = Object.freeze({
  title: 'title',
  dek: 'dek',
  status: 'status',
  urgency: 'urgency',
  pinned: 'pinned',
  tags: 'tags',
  tickers: 'tickers',
  query: 'query',
  queryEn: 'query_en',
  imageUrl: 'image_url',
  marketPrimary: 'market_primary',
  startedAt: 'started_at',
  lastRefreshed: 'last_refreshed_ms',
  updatedByAgent: 'updated_by_agent',
})

/** 定向读一条专题行（用）；不存在 → null。 */
export function readStoryForWrite(db, id) {
  if (typeof id !== 'string' || !id) return null
  return db.prepare(`SELECT * FROM stories WHERE id = ?`).get(id) ?? null
}

/**
 * 按白名单列做**单行** UPDATE（只写调用方给的键；position/kind 永不在更新面内）。
 * 调用方必须已用 STORY_PATCH_COLUMNS 过滤+校验 patch；tags 变化同步 primary_tag
 * （与 persistState 的 upsertStory 同口径：primary_tag = tags[0] ?? null）。
 * @returns {number} 实际更新行数（0 = 行不存在）
 */
export function patchStoryRow(db, id, patch, savedAt) {
  const sets = []
  const params = []
  for (const [key, column] of Object.entries(STORY_PATCH_COLUMNS)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue
    let value = patch[key]
    if (key === 'tags' || key === 'tickers') value = JSON.stringify(Array.isArray(value) ? value : [])
    else if (key === 'pinned' || key === 'marketPrimary') value = value ? 1 : 0
    sets.push(`${column}=?`)
    params.push(value ?? null)
  }
  if (!sets.length) return 0
  if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
    sets.push('primary_tag=?')
    params.push(Array.isArray(patch.tags) ? patch.tags[0] ?? null : null)
  }
  sets.push('updated_at=?')
  params.push(savedAt)
  params.push(id)
  return db.prepare(`UPDATE stories SET ${sets.join(', ')} WHERE id=?`).run(...params).changes
}

/**
 * 定向读一条事件为「writeEventRow 入参形状」（含 tags/tickers/sources/keywords/
 * quantities/location）。用于「读出既有行 → 合并 patch → 走同一 writeEventRow」，避免
 * 让端点自己拼装事件写语义。不存在 → null。
 */
export function readEventForWrite(db, eventId) {
  if (typeof eventId !== 'string' || !eventId) return null
  const row = db.prepare(`SELECT * FROM events WHERE id = ?`).get(eventId)
  if (!row) return null
  const tags = db.prepare(`SELECT tag FROM event_subject_tags WHERE event_id=? ORDER BY rowid ASC`).all(eventId).map((r) => r.tag)
  // event_entities 里可能含非 ticker 形态 ref（商品 SPOT-* 等），只回传 ticker 形态：
  // writeEventRow 的 ticker 通道只吃 ticker；非 ticker 链接不删除也不重写（writeEventRow
  // 只做 INSERT OR IGNORE，不回传不会丢既有链接）。
  const tickers = db.prepare(`SELECT entity_ref FROM event_entities WHERE event_id=? ORDER BY rowid ASC`).all(eventId)
    .map((r) => r.entity_ref).filter((ref) => isTickerRef(ref))
  const srcRows = db.prepare(`SELECT source_id AS id, url FROM event_sources WHERE event_id=? ORDER BY rowid ASC`).all(eventId)
  const ev = {
    id: row.id,
    date: row.date,
    title: row.title,
    summary: row.summary ?? '',
    major: row.major === 1,
    enriched: row.enriched === 1,
    tags,
    tickers,
    companies: [],
    sourceIds: srcRows.map((r) => r.id),
    sources: srcRows.map((r) => ({ id: r.id, url: r.url ?? '' })),
    // 幂等判定/响应用的行时间戳（writeEventRow 忽略未知键）
    updatedAt: row.updated_at,
  }
  if (row.image_url) ev.imageUrl = row.image_url
  if (row.lat != null || row.lon != null || row.place) ev.location = { lat: row.lat, lon: row.lon, place: row.place }
  const kw = jsonParse(row.keywords, null)
  if (kw) ev.keywords = kw
  const quantities = jsonParse(row.quantities, null)
  if (quantities) ev.quantities = quantities
  if (row.source_quote) ev.sourceQuote = row.source_quote
  return ev
}

/** /（个股视图）：按个股 story id 反解实体 ref（与 persistState removeStoryIds /
 *  storyEventsFull 的 stock 分支同口径：entities.ref 经 stockStoryId 正变换反解）。
 *  stock id 折叠有损，故遍历实体行做正变换比较。不存在 → null。 */
export function entityRefByStoryId(db, storyId) {
  if (typeof storyId !== 'string' || !storyId.startsWith('stock-')) return null
  const rows = db.prepare(`SELECT ref FROM entities WHERE type='company' ORDER BY ref`).all()
  for (const r of rows) if (stockStoryId(r.ref) === storyId) return r.ref
  return null
}

/** （个股视图下线）：把 stock-* story 对应实体 tracked 置 0（行保留，与 persistState
 *  removeStoryIds 语义一致）。`AND tracked<>0` 让重复删除返回 changes=0（幂等）。
 *  @returns {number} 实际更新行数 */
export function untrackEntityByStoryId(db, storyId) {
  const ref = entityRefByStoryId(db, storyId)
  if (!ref) return 0
  return db.prepare(`UPDATE entities SET tracked=0 WHERE ref=? AND type='company' AND tracked<>0`).run(ref).changes
}

/** /（个股视图挂链）：事件↔实体归属链接（复用的linkEntity原语，INSERT OR IGNORE）。
 *  origin 与 persistStockEntity 的结构性自链同口径：'stock-sweep'。 */
export function linkEventToEntity(stmts, entityRef, eventId, origin = 'stock-sweep') {
  if (!entityRef || !eventId) return
  stmts.linkEntity.run(eventId, entityRef, origin)
}

/**
 * 按「权威 events 数组」reconcile 该专题的 story_events —— 只解链「库里有、入站没有」
 * 的链接（语义 = 旧 merge 的 changed story：事件缺项会 detach），并复用 persistStoryEvents
 * 的两条纪律：① macro 下隐藏事件不解链（过滤不等于用户删除）；② 解链后孤儿行打
 * origin='superseded'（防复发）。**绝不 DELETE events 行。**
 * @returns {{detached:number, superseded:number}}
 */
export function reconcileStoryEventLinks(db, stmts, storyId, keepEventIds) {
  const keep = keepEventIds instanceof Set ? keepEventIds : new Set(keepEventIds ?? [])
  const current = db.prepare(`
    SELECT se.event_id, ev.macro_hidden, ev.title, ev.summary
    FROM story_events se JOIN events ev ON ev.id = se.event_id
    WHERE se.story_id=?
  `).all(storyId)
  let detached = 0
  let superseded = 0
  for (const r of current) {
    if (keep.has(r.event_id)) continue
    if (isMacro() && !isVisibleMacroEvent(r)) continue
    detachEventFromStory(stmts, storyId, r.event_id)
    detached++
    try { superseded += markEventSupersededIfOrphan(db, r.event_id) } catch { /* 标记失败不影响写语义 */ }
  }
  return { detached, superseded }
}

// ── helpers ──────────────────────────────────────────────────────────────────
export function stockStoryId(ticker) {
  return `stock-${String(ticker).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

// 事件成员与变更流使用实体原名；专题视图、锚点和提醒优先使用配置的专题名。
export function stockEntityTitle(row, ticker) {
  return `${row.name_zh || row.name || ticker}（${ticker}）个股动态`
}

export function stockStoryPresentation(row) {
  const ticker = row.ticker || row.ref
  const id = stockStoryId(ticker)
  const info = STOCK_TOPICS[ticker]
  const base = info ? makeStockTopicStory(ticker, info, id) : null
  const title = base?.title ?? stockEntityTitle(row, ticker)
  return { ticker, id, title, info, base }
}

function tickerFromStockStoryId(id) {
  if (typeof id !== 'string' || !id.startsWith('stock-')) return null
  return id.slice(6).toUpperCase()
}
function isTickerRef(ref) {
  // entity_ref 里个股用 ticker（含点如 BHP.AX）；未来人物/地点实体 ref 不含此形态。
  return /^[A-Z0-9]+(?:\.[A-Z]{1,4})?$/.test(ref)
}
function parentOf(tag) {
  return typeof tag === 'string' && tag.includes('.') ? tag.slice(0, tag.lastIndexOf('.')) : null
}

/** 清理 LLM 输出的 U+FFFD 替换符（�）等乱码——901 条存量事件的教训：
 *  LLM 对某些中文 token 生成失败会输出 �，落库后前端直接显示乱码。写入前过滤掉，
 *  宁可缺一个字也不能留乱码。 */
function cleanText(s) {
  if (typeof s !== 'string') return ''
  const cleaned = s.replace(/�+/g, '').replace(/￼/g, '').replace(/￾|￿/g, '')
  return cleaned.trim() || s.trim()
}
