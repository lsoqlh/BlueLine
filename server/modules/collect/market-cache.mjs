// server/market-cache.mjs — 行情旁路缓存（web/worker拆分从index.mjs原样搬移）
// stock_market/commodity_market 旁路读写与懒写 helper。web（懒写端点）与 worker
// （日刷/收盘探测/预测进度构建）共用：本模块是叶子模块，不 import index.mjs/pipeline.mjs。
// 行为零变化：全部函数体/注释与 index.mjs 搬移时版本逐行一致（build 脚本逐块逐字节校验）。

import { loadEnv } from '../../shared/env.mjs'
import { nodeDb, usingNormalized } from '../../shared/state-store.mjs'
import { readMarket, writeMarket, readCommodityMarket, stockStoryId, mergeStockHistoryBars } from '../../shared/db/access.mjs'
import { EODHD_KEY, fetchEodSnapshot, fetchEodBars, fetchExchangeDetails } from './eodhd.mjs'
import { DATAPRO_KEY, fetchRecentBars, fetchSnapshots, snapshotFromBars } from './datapro.mjs'
import { marketFailureShouldSkip, marketFailureBlocksFallback, noteMarketFailure, clearMarketFailure, markEodhdNoCoverage, yahooFallbackForTicker } from './market-sync.mjs'
import { marketSuffixOfTicker } from '../process/stock-topics.mjs'
import { LIMITS } from '../../shared/limits.mjs'

// ── .env loader（收敛：单一实现在env.mjs）───────────────────────────────
// 本模块在 index.mjs 主体的 loadEnv() 之前就被 import 求值，模块级 env 读取
// （SERVER_CRON_EVIDENCE_LINK_BATCH / STOCK_SNAPSHOT_TTL_MS）需要 .env 先加载。
// 已有环境变量不覆盖（幂等，多处各跑一次无副作用）。
loadEnv()

// ── 个股行情（datapro 专业数据集）──────────────────────────────────────────────
// 数据物理上依附实体（stock_market 表 ticker → entities.ticker 外键，级联删除），
// 但传输走独立端点旁路，不进 /api/state 的 story 视图——价格类高频字段进 story 会触发
// 端 storySignature 变化 → 1.5s 回传 POST /api/state → 多客户端互相覆盖（状态同步坑）。
const STOCK_SNAPSHOT_TTL_MS = Number(process.env.STOCK_SNAPSHOT_TTL_MS ?? 24 * 3600_000) // 收盘价化：与 cron 日刷同频，避免盘中懒写反复拉 datapro（每日一次）

// 同 symbol 冷 miss 共享上游，但每个 HTTP 等待者独立取消。只有最后一个等待者
// 离开才 abort 共享 controller，避免一个断连误杀其他请求正在等的同一快照。
const marketSnapshotFlights = new Map()
export function joinMarketSnapshotFlight(symbol, signal, task) {
  const key = String(symbol).toUpperCase()
  let flight = marketSnapshotFlights.get(key)
  if (!flight) {
    const controller = new AbortController()
    flight = { controller, waiters: 0, settled: false, promise: null }
    marketSnapshotFlights.set(key, flight)
    flight.promise = Promise.resolve().then(() => task(controller.signal))
      .then((value) => { flight.settled = true; return value }, (err) => { flight.settled = true; throw err })
      .finally(() => { if (marketSnapshotFlights.get(key) === flight) marketSnapshotFlights.delete(key) })
  }
  flight.waiters++
  return new Promise((resolve, reject) => {
    let waiting = true
    const release = () => {
      if (!waiting) return
      waiting = false
      signal?.removeEventListener('abort', onAbort)
      flight.waiters--
      if (!flight.waiters && !flight.settled) flight.controller.abort()
    }
    const onAbort = () => {
      release()
      resolve({ ok: false, snap: null, error: 'request aborted', aborted: true })
    }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    flight.promise.then((value) => { if (waiting) { release(); resolve(value) } }, (err) => {
      if (waiting) { release(); reject(err) }
    })
  })
}
export function marketSnapshotFlightStats() {
  return { active: marketSnapshotFlights.size, waiters: [...marketSnapshotFlights.values()].reduce((n, f) => n + f.waiters, 0) }
}
// Yahoo 摘要富集（行业/52周高低/PE/PB/市值）合并进 datapro 快照。datapro 的 pe/marketCap
// 优先（同花顺口径，A/港股已有值），Yahoo 只补缺（美股 datapro 降级后 pe/marketCap=null）；
// 52周高低/PB 只有 Yahoo 有，直接采用。行业同理：快照已带 datapro 行业（entities.metadata）
// 时优先，否则 Yahoo assetProfile 的 industry 兜底、再 sector 兜底；都缺则字段不设置
// （undefined 会被 JSON.stringify 丢弃）。summary 全部 null 时原样返回快照。
function withYahooSummary(snap, sum) {
  if (!sum) return snap
  return {
    ...snap,
    industry: snap.industry ?? sum.industry ?? sum.sector ?? undefined,
    pe: snap.pe ?? sum.trailingPE,
    pb: sum.priceToBook,
    marketCap: snap.marketCap ?? sum.marketCap,
    forwardPe: sum.forwardPE,
    fiftyTwoWeekHigh: sum.fiftyTwoWeekHigh,
    fiftyTwoWeekLow: sum.fiftyTwoWeekLow,
  }
}
function stockEntityFor(ticker) {
  if (!usingNormalized()) return null
  const row = nodeDb().prepare(`SELECT ticker, name, name_zh, metadata FROM entities WHERE ticker = ? AND tracked = 1`).get(ticker)
  if (!row) return null
  let code = null, industry = null, industryFromDatapro = false
  try {
    const md = JSON.parse(row.metadata ?? '{}') ?? {}
    code = md?.datapro?.code ?? null
    // 行业真源：datapro 基本资料（add-stock 建实体时写入）第一优先；datapro 缺失
    // （ASX 全空）时用 metadata.industry（Yahoo GICS 兜底，快照端点持久化写入）。
    if (md?.datapro?.industry != null && md.datapro.industry !== '') {
      industry = md.datapro.industry
      industryFromDatapro = true
    } else {
      industry = md?.industry ?? null
    }
  } catch { /* metadata 损坏时忽略 */ }
  return { ticker: row.ticker, name: row.name_zh ?? row.name ?? undefined, code: code ?? undefined, industry: industry ?? undefined, industryFromDatapro }
}
// ── 行业双口径统一（L3 写路径治本）────────────────────
// L3 产业层读 metadata.industry（Yahoo GICS/EODHD 权威行业，layer-signals.mjs
// entityIndustry 同字段）；metadata.datapro.industry（同花顺）是互为补充的另一源
// （Yahoo 缺失时同花顺有、同花顺缺失时 Yahoo 有）。本函数在写 datapro profile 的
// 写入点统一「industry 先填充」：Yahoo 值缺失且 datapro 有 → 用 datapro 值回填
// metadata.industry（source 标 metadata.industrySource='datapro-fill'）；
// 两者皆缺 → 保持空（L3 诚实空态）。**只填充不覆盖**：已有 Yahoo 值一律不动。
// 纯函数、就地修改传入 metadata 对象并返回（调用方随后 stringify 落库）。
function applyIndustryFirstFill(md) {
  const cur = md?.industry
  const d = md?.datapro?.industry
  if ((cur == null || String(cur).trim() === '') && typeof d === 'string' && d.trim()) {
    md.industry = d.trim()
    md.industrySource = 'datapro-fill'
  }
  return md
}
// Yahoo 行业兜底落库：metadata.industry（Yahoo GICS 字符串，独立于 datapro 命名空间，
// 不冒充 datapro 数据）。只在值变化时写（调用方先判），避免每次浏览都 UPDATE。
// 失败静默：行业留空比造假好，下次浏览重试。
function persistYahooIndustryFallback(db, ticker, industry) {
  if (typeof industry !== 'string' || !industry) return
  try {
    const row = db.prepare(`SELECT metadata FROM entities WHERE ticker = ?`).get(ticker)
    if (!row) return
    let md = {}
    try { md = JSON.parse(row.metadata ?? '{}') ?? {} } catch { md = {} }
    if (md.industry === industry) return
    md.industry = industry
    db.prepare(`UPDATE entities SET metadata = ?, updated_at = ? WHERE ticker = ?`)
      .run(JSON.stringify(md), new Date().toISOString(), ticker)
  } catch (err) {
    console.log(`[industry] persist Yahoo fallback failed for ${ticker}: ${err?.message ?? err}`)
  }
}
// ── 懒写四路径行情补新：EODHD 主源 + datapro 兜底 ────
// 与 market-sync 两级模式同款：EODHD 404/无数据/不支持 → 单票 datapro 兜底；
// EODHD 网络错误/5xx/429/无 key → 直接 datapro。成功清失败清单（cooling 中的票
// 在调用方先经 marketFailureShouldSkip 拦截），失败记入失败清单（7 天冷却，
// HST.AX 这类死票不再每次浏览白烧配额）。
// 快照 helper：EODHD 主路径 = fetchEodSnapshot（1 call，近 16 日 bars）→ 推导
// 'eodhd-daily' 收盘价快照（snapshotFromBars 与 market-sync 同口径）；bars 顺带
// mergeBars 进历史（1 call 同时覆盖快照+历史，不重复计费）。
// 返回 { ok:true, snap, barsWritten:boolean } | { ok:false, snap:null, error }。
async function fetchMarketSnapshot(db, stock, symbol, { signal } = {}) {
  if (signal?.aborted) return { ok: false, snap: null, error: 'request aborted', aborted: true }
  const snapFromBars = (bars) => {
    // 合并走 mergeStockHistoryBars 的 SQLite 写事务（事务内重读最新 bars）
    // Step 3 双进程时 cron/懒写合入的新 bar 不会被陈旧读覆盖丢。
    const merged = mergeStockHistoryBars(db, symbol, bars)
    const snap = snapshotFromBars(merged, 'eodhd-daily')
    return { snap, barsWritten: true }
  }
  if (EODHD_KEY && !marketFailureShouldSkip(symbol)) {
    const d = await fetchEodSnapshot(symbol, { signal }) // 永不抛异常（eodhd.mjs 内部已重试）
    if (signal?.aborted || d.code === 'ABORTED') return { ok: false, snap: null, error: 'request aborted', aborted: true }
    if (d.ok) {
      const { snap } = snapFromBars(d.bars)
      if (snap && !snap.error && snap.price != null && snap.price > 0) {
        writeMarket(db, symbol, 'snapshot', snap)
        clearMarketFailure(symbol)
        return { ok: true, snap, barsWritten: true }
      }
      // EODHD 200 但无有效 bar：按 NOT_FOUND 走单票兜底（与 market-sync 口径）。
      // 同为 EODHD 侧问题 → source='eodhd'（只跳同源重试，不阻断兜底）。
      const c = 'EODHD 无有效日线'
      noteMarketFailure(symbol, c, undefined, { source: 'eodhd' })
      return { ok: false, snap: null, error: c, viaDatapro: true }
    }
    if (d.code === 'NOT_FOUND' || d.code === 'UNSUPPORTED') {
      // 单票 datapro 兜底（market-sync 两级同款：404/无数据 → 单票兜底）。
      // 治本：条目记 source='eodhd'——只跳 EODHD 同源重试，**不阻断兜底**
      // （旧行为记无源条目 → marketFailureBlocksFallback 整只跳过 → 3 次浏览即冻结活票，
      // 实测 001391.SZ/2249.HK/9630.HK/1081.HK 四只活票被此规则冻结）。
      noteMarketFailure(symbol, `EODHD ${d.code}`, undefined, { source: 'eodhd' })
      return { ok: false, snap: null, error: d.error, viaDatapro: true }
    }
    // 网络错误/5xx/429/403/无 key：直接 datapro（整批降级的单票等价）
    return { ok: false, snap: null, error: `EODHD ${d.code}`, viaDatapro: true }
  }
  return { ok: false, snap: null, error: 'EODHD 未配置或冷却中', viaDatapro: true }
}
// 快照单票 datapro 兜底（fetchSnapshots 内部 fetchRecentBars：3 只/批 1 call +
// 日配额台账自控；bars 由 datapro 引擎内部 merge，本站不重复 merge 历史——
// 与迁移前懒写同口径）。成功清失败清单；失败记清单（含 classify 的配额顺延）。
// purpose='active'（本模块全部 datapro 调用同此口径）：HTTP 请求驱动的懒写补新，
// 与 market-sync 的批处理兜底（fallback）分账。
async function fetchMarketSnapshotDatapro(db, stock, symbol, { signal } = {}) {
  if (signal?.aborted) return null
  try {
    const got = await fetchSnapshots([stock], { purpose: 'active', signal })
    if (signal?.aborted) return null
    const fetched = got.get(symbol)
    if (fetched && !fetched.error && fetched.price != null && fetched.price > 0) {
      writeMarket(db, symbol, 'snapshot', fetched)
      clearMarketFailure(symbol)
      // 第三级备用来源（Yahoo）：datapro 快照陈旧（活票停更）时用 Yahoo 日线续新
      const y = await yahooFallbackForTicker(db, symbol, { log: () => {} })
      if (signal?.aborted) return null
      if (y.used && y.snap) return y.snap
      return fetched
    }
    // datapro 无数据 → Yahoo 先兜；命中即成功，**不记失败台账**
    if (signal?.aborted) return null
    const y = await yahooFallbackForTicker(db, symbol, { log: () => {} })
    if (signal?.aborted) return null
    if (y.used && y.snap) return y.snap
    noteMarketFailure(symbol, fetched?.error ?? 'datapro 无数据')
    return null
  } catch (err) {
    if (signal?.aborted) return null
    const y = await yahooFallbackForTicker(db, symbol, { log: () => {} })
    if (signal?.aborted) return null
    if (y.used && y.snap) return y.snap
    noteMarketFailure(symbol, String(err?.message ?? err))
    return null
  }
}
// 历史 helper：EODHD 主源 fetchEodBars（1 call/窗口）；404/无数据/网络错误 →
// datapro fetchRecentBars 单票兜底（调用方自行 decide 补段 or 深挖窗口）。
// 治本：404/UNSUPPORTED 不再提前 return（旧实现与其上方注释自相矛盾——
// 注释写「404 → 单票兜底」但代码把 404 排除，3 次浏览即累积成自动永久失败）。
// 现在统一落到下方 datapro 段；EODHD 侧只记 source='eodhd' 条目（跳同源重试用）。
// 兜底成功后打 eodhd-no-coverage（= EODHD 无覆盖实锤，与 syncHistoryBatch 同口径）。
// 返回 { ok:true, bars } | { ok:false, bars:null, error }（EODHD 成功即清清单）。
async function fetchMarketHistory(db, symbol, { from, viaDataproOnly = false, signal } = {}) {
  if (signal?.aborted) return { ok: false, bars: null, error: 'request aborted', aborted: true }
  let eodhdUncovered = false
  if (EODHD_KEY && !viaDataproOnly && !marketFailureShouldSkip(symbol)) {
    const d = await fetchEodBars(symbol, { ...(from ? { from } : {}), signal })
    if (signal?.aborted) return { ok: false, bars: null, error: 'request aborted', aborted: true }
    if (d.ok) {
      clearMarketFailure(symbol)
      return { ok: true, bars: d.bars }
    }
    if (d.code === 'NOT_FOUND' || d.code === 'UNSUPPORTED') {
      // 上游无覆盖：只跳同源重试，继续走兜底（条目不再是「整只跳过」的判据）
      noteMarketFailure(symbol, `EODHD ${d.code}`, undefined, { source: 'eodhd' })
      eodhdUncovered = true
    }
    // 网络错误/5xx/429/403/无 key → datapro 兜底（不记清单：EODHD 侧瞬时故障，
    // 让下一轮懒写/探测继续走 EODHD 主源）
  }
  try {
    const d = (await fetchRecentBars([{ ticker: symbol }], { purpose: 'active', signal })).get(symbol)
    if (signal?.aborted) return { ok: false, bars: null, error: 'request aborted', aborted: true }
    if (d?.bars?.length) {
      clearMarketFailure(symbol)
      if (eodhdUncovered) markEodhdNoCoverage(symbol) // 兜底成功 + EODHD 404 = 无覆盖实锤
      // 第三级备用来源（Yahoo）：datapro「成功」但数据陈旧时
      // （活票停更形态，实测1081/2249/2475/2676.HK停在）再补一次——
      // 只按报错回退永远轮不到第三级。命中则用 Yahoo 的 bars（已 merge 进 history）。
      const y = await yahooFallbackForTicker(db, symbol, { log: () => {} })
      if (y.used) return { ok: true, bars: y.bars }
      return { ok: true, bars: d.bars }
    }
    // datapro 无数据 → Yahoo 先兜；命中即成功，**不记失败台账**（否则该票被冻 7 天）
    const y = await yahooFallbackForTicker(db, symbol, { log: () => {} })
    if (y.used) return { ok: true, bars: y.bars }
    noteMarketFailure(symbol, d?.error ?? 'datapro 无日频数据') // datapro 侧 → 整只跳过
    return { ok: false, bars: null, error: d?.error ?? '暂无历史行情' }
  } catch (err) {
    const y = await yahooFallbackForTicker(db, symbol, { log: () => {} })
    if (y.used) return { ok: true, bars: y.bars }
    noteMarketFailure(symbol, String(err?.message ?? err)) // 同上，默认 source='datapro'
    return { ok: false, bars: null, error: String(err?.message ?? err) }
  }
}
// ── 快照语义字段（「收盘标签」治本）──────────────────
// 背景（盲测 5/5 铁证）：stock_market 快照缓存里可能躺着盘中/延迟值——eodLive 盘中
// 每 15min 写 source='eodhd-live'/realtime=true/asof=上游 ISO 时戳的快照（pipeline.mjs
// refreshEodLiveSnapshots），收盘后直到次日 ~04:00 日刷之间一直挂着；前端只按 asof
// 切日期 → 把盘中价标成「收盘 MM/DD」（中金 21.28 vs 真收盘 19.86、BHP +0.22% vs
// 真收盘 -0.60%——方向都反）。
// 本模块在**响应边界**补三个判别字段（不改缓存、不改写路径、不改 /api/state）：
//   asof         股价对应的时点。盘中/延迟快照按该市场 IANA 时区带偏移输出
// （'T10:15:00+08:00'，前端切 slice(11,16) 即「盘中 HH:mm」）；
//                日线快照保持 'YYYY-MM-DD' 原样（切片语义不变，零破坏）。
//   marketState  'open' | 'closed' | 'premarket' | 'afterhours' | null。
//                会话窗口取 limits.marketSync.eodLive.sessions（含午休拆分），
//                交易日历取 EODHD /exchange-details 节假日（与 pipeline.mjs
//                marketIsOnHoliday 同源同 7 天缓存口径）；市场未知（美股裸代码等）
//                或日历取不到 → null（诚实未知，不猜）。
//   isFinalClose true = 该 asof 已确认为当日最终收盘：history 中存在日期 == asof
//                （按市场 IANA 本地日）的日线 bar 且其收盘 == 股价。日线快照
//                （snapshotFromBars 产物）天然命中；盘中/延迟快照（asof=ISO）命不中。
// 前端标注契约：isFinalClose=true →「收盘 MM/DD」；false →「盘中 HH:mm」+ asof。
// 盘后强覆盖（见 finalCloseFromBars / decorateSnapshotSemantics）：本地日线已有
// 「今日」完成 bar 时，一律以该 bar 的 close/change 为准（与 /api/stock/history
// 同源，两个接口不再打架）。

// ticker 后缀 → 会话键。只覆盖有会话表的核心市场（CN/HK/AX，与 limits
// eodLive.sessions / eodCloseProbe.closeTimes 同源）；其余后缀返回 null。
const SNAPSHOT_MARKET_BY_SUFFIX = { ss: 'CN', sz: 'CN', hk: 'HK', ax: 'AX' }

/**
 * 市场键（'HK'|'CN'|'AX'，= eodLive.sessions 的键）→ 会话配置
 * { key, iana, windows, closeMin } | null。closeMin 取 eodCloseProbe.closeTimes
 * （含收盘后发布余量：HK/AX 16:10、CN 15:00），未配置 → null（诚实未知）。
 * 从 snapshotMarketFor 抽出并导出（虚拟盘收盘确认闸复用，见isMarketClosedOn）。
 */
export function sessionForMarketKey(key) {
  const k = String(key ?? '').toUpperCase()
  const sess = LIMITS.marketSync.eodLive?.sessions?.[k]
  if (!sess?.iana) return null
  const close = LIMITS.marketSync.eodCloseProbe?.closeTimes?.[k]
  return {
    key: k,
    iana: sess.iana,
    windows: Array.isArray(sess.windows) ? sess.windows : [],
    closeMin: close ? Number(close.closeHour) * 60 + Number(close.closeMinute) : null,
  }
}

/**
 * 收盘确认（虚拟盘 / 闸）：市场键 key 在 date（该市场本地日历日）
 * 是否已「收盘确认」——即该日的行情 bar 可视为最终值。规则（与 marketStateFor 同源会话表）：
 *   date < 该市场本地今日  → true（过去日必已收盘）
 *   date > 该市场本地今日  → false（未来日）
 *   date = 今日            → 本地分钟 ≥ closeMin（未配置收盘时刻 → true，不设闸）
 * 市场未知（无会话表）→ null（诚实未知，调用方决定放行/拦截）。
 */
export function isMarketClosedOn(key, date, now = new Date()) {
  const m = sessionForMarketKey(key)
  if (!m) return null
  const day = String(date ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const today = marketDayIn(now, m.iana)
  if (day < today) return true
  if (day > today) return false
  if (m.closeMin == null) return true
  return marketMinutesIn(now, m.iana) >= m.closeMin
}

/** 该 ticker 的快照市场配置 { key, iana, windows, closeMin } | null。 */
function snapshotMarketFor(ticker) {
  const sfx = marketSuffixOfTicker(ticker)
  const key = sfx ? SNAPSHOT_MARKET_BY_SUFFIX[sfx] : null
  if (!key) return null
  return sessionForMarketKey(key)
}

// IANA 本地分钟/日历日/星期（与 pipeline.mjs marketLocalMinutes/marketLocalDay 同口径；
// 本模块是叶子模块不能 import pipeline——重复 3 个小函数，Step 3 迁 worker 时收敛）。
function marketMinutesIn(t, iana) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: iana, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t)
  const get = (type) => Number(p.find((x) => x.type === type)?.value ?? 0)
  return get('hour') * 60 + get('minute')
}
function marketDayIn(t, iana) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: iana, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t)
}
function marketWeekdayIn(t, iana) {
  // 'en-US' 短星期名 → 0(周日)..6(周六)
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: iana, weekday: 'short' }).format(t)
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd)
}
// IANA 时区的 ISO 串（带偏移，如 ' T10:15:00+08:00'）：前端切位即本地时间。
function marketIsoIn(t, iana) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: iana, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(t)
  const g = (type) => p.find((x) => x.type === type)?.value ?? '00'
  const offRaw = new Intl.DateTimeFormat('en-US', { timeZone: iana, timeZoneName: 'longOffset' }).formatToParts(t)
    .find((x) => x.type === 'timeZoneName')?.value ?? 'GMT+00:00'
  const off = /^GMT([+-]\d{2}:\d{2})$/.exec(offRaw)?.[1] ?? '+00:00'
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}:${g('second')}${off}`
}

// 节假日（交易日历）：与 pipeline.mjs marketIsOnHoliday 同源同缓存口径（EODHD
// /exchange-details，7 天缓存，1 call/市场/周），但**绝不阻塞请求**——快照端点是
// 用户读路径，上游 timeout 30s×2 次重试不能挂在响应里；缓存缺失/过期时后台刷新，
// 本次先按会话表回答（marketState 只是辅助信息，isFinalClose 不依赖它）。
const _holidayCache = new Map() // 会话键 → { at, dates:Set }
const _holidayInflight = new Map()
function refreshHolidays(sessKey) {
  const inflight = _holidayInflight.get(sessKey)
  if (inflight) return inflight
  const cfg = LIMITS.marketSync.eodLive
  const codes = cfg?.holidaysExchanges?.[sessKey] ?? []
  if (cfg?.holidaysEnabled === false || !codes.length) return null
  const p = (async () => {
    const dates = new Set()
    try {
      for (const code of codes) {
        const r = await fetchExchangeDetails(code)
        if (r.ok) for (const d of r.holidays) dates.add(d)
      }
      if (dates.size) _holidayCache.set(sessKey, { at: Date.now(), dates })
    } catch (err) {
      console.log(`[market-cache] holiday fetch "${sessKey}" failed (non-fatal): ${err?.message ?? err}`)
    } finally {
      _holidayInflight.delete(sessKey)
    }
  })()
  _holidayInflight.set(sessKey, p)
  return p
}
/** 该会话的节假日日期集（Set | null）；缓存过期时后台刷新不阻塞。 */
function holidayDatesFor(sessKey) {
  const hit = _holidayCache.get(sessKey)
  const ttl = LIMITS.marketSync.eodLive?.holidaysCacheMs ?? 7 * 24 * 3600_000
  if (hit && Date.now() - hit.at < ttl) return hit.dates
  refreshHolidays(sessKey) // fire-and-forget（成功不阻塞本次响应，下次请求即用上）
  return hit?.dates ?? null
}

/**
 * 市场状态（会话窗口 + 交易日历）。规则：
 *   周末 → closed；节假日（日历命中）→ closed；
 *   落在任一交易窗口内 → open；
 *   早于首个窗口 → premarket；晚于末个窗口 → afterhours；
 *   窗口间空档（午休）→ closed（不交易即 closed，非 open/pre/after）。
 * 市场未知（无会话表：美股裸代码等）→ null（诚实未知）。
 */
function marketStateFor(ticker, now = new Date(), holidays = null) {
  const m = snapshotMarketFor(ticker)
  if (!m) return null
  const day = marketDayIn(now, m.iana)
  if (holidays?.has(day)) return 'closed'
  const wd = marketWeekdayIn(now, m.iana)
  if (wd === 0 || wd === 6) return 'closed'
  const mins = marketMinutesIn(now, m.iana)
  if (m.windows.some(([a, b]) => mins >= Number(a) && mins < Number(b))) return 'open'
  const first = m.windows[0]?.[0]
  const lastEnd = m.windows.at(-1)?.[1]
  if (first != null && mins < Number(first)) return 'premarket'
  if (lastEnd != null && mins >= Number(lastEnd)) return 'afterhours'
  return 'closed' // 窗口间空档（午休）
}

/**
 * 盘后强覆盖：本地日线已有「今日」完成 bar 时返回 { bar, prev }，否则 null。
 * 条件：history 最后一根有效 bar 的日期 == 该市场 IANA 本地「今日」且当前已过收盘
 * 时刻（当日 bar 只可能在收盘后出现，此处是防御性二次确认）。市场未知 → null
 * （不猜市场日，覆盖不生效——美股等无盘中快照，日线快照本身即收盘，不受影响）。
 */
function finalCloseFromBars(bars, m, now) {
  const valid = (bars ?? []).filter((b) => b?.date && Number(b.close) > 0)
  const last = valid.at(-1)
  if (!last) return null
  if (String(last.date).slice(0, 10) !== marketDayIn(now, m.iana)) return null
  if (m.closeMin != null && marketMinutesIn(now, m.iana) < m.closeMin) return null
  return { bar: last, prev: valid.length > 1 ? valid.at(-2) : null }
}
function finalCloseBarFor(db, ticker, now = new Date()) {
  const m = snapshotMarketFor(ticker)
  if (!m) return null
  let bars = []
  try { bars = readMarket(db, ticker, 'history', null)?.bars ?? [] } catch { return null }
  return finalCloseFromBars(bars, m, now)
}

// asof → 市场本地日历日（日线日期串原样；ISO 时戳按市场时区换算，市场未知用 UTC）。
function asofMarketDay(asof, m) {
  const s = String(asof ?? '').trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const t = Date.parse(s)
  if (!Number.isFinite(t)) return null
  return marketDayIn(new Date(t), m?.iana ?? 'UTC')
}
// asof 归一：日线日期串原样；ISO 时戳 → 市场本地带偏移 ISO（市场未知保持 UTC ISO）。
function decorateAsof(asof, m) {
  const s = String(asof ?? '').trim()
  if (!s) return asof ?? null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const t = Date.parse(s)
  if (!Number.isFinite(t)) return s
  return m ? marketIsoIn(new Date(t), m.iana) : new Date(t).toISOString()
}
// 该 asof 日是否有收盘价等于快照价的日线 bar（按日期定位而非「最后一根」：快照
// 落后一天时，asof 那天仍是已确认收盘，前端标「收盘 MM/DD」正确）。
function historyCloseMatches(bars, day, price) {
  const p = Number(price)
  if (!Number.isFinite(p) || p <= 0) return false
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i]
    if (String(b?.date ?? '').slice(0, 10) !== day) continue
    const c = Number(b?.close)
    return Number.isFinite(c) && c > 0 && Math.abs(c - p) <= Math.max(1e-6, Math.abs(c) * 1e-6)
  }
  return false
}

// ── 52 周高低（严格365日滚动窗口，盲测批）────────────────────
// 真源改本站 stock_market history 日频 bar 自算，不再直接用 Yahoo chart meta 的
// fiftyTwoWeekHigh/Low：Yahoo 的 range=1y 窗口以「今天」为锚，实测窗口起点比严格
// 365 日滚动窗口晚 1-2 天——1093.HK 的 11.63 高值被漏掉，页面显示
// 11.36（次高值在），与 /api/stock/history 同图不同口径（用户盲测实锤）。
// 口径（写死，注释即规则）：
//   · 窗口 = [最后一根有效 bar 的日期 − 364 天, 最后一根有效 bar 的日期]（含端点，
//     共 365 个自然日）；用 bar 的 high/low（缺失回退 close）——与 Yahoo 同口径
//     （日内极值），不是收盘极值；
//   · 覆盖不足（窗口内 <60 根 bar，或首末跨度 < minDays 天）→ 返回 null，调用方回退
//     Yahoo meta 值（诚实降级：宁可外部源的完整窗口，也不用半截窗口算出偏窄高低点）；
//   · 纯函数、零 IO——export 供离线单测直调（同 layer-signals 纯函数惯例）。
export function fiftyTwoWeekRange(bars, { endDate = null, minDays = 300 } = {}) {
  const valid = (bars ?? []).filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(String(b?.date ?? '').slice(0, 10))
    && Number.isFinite(Number(b?.close)) && Number(b.close) > 0)
  if (!valid.length) return null
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(endDate ?? '')) ? String(endDate) : String(valid.at(-1).date).slice(0, 10)
  const endMs = Date.parse(`${end}T00:00:00Z`)
  if (!Number.isFinite(endMs)) return null
  const start = new Date(endMs - 364 * 86_400_000).toISOString().slice(0, 10)
  const win = valid.filter((b) => { const d = String(b.date).slice(0, 10); return d >= start && d <= end })
  if (win.length < 60) return null
  const coverDays = Math.round((endMs - Date.parse(`${String(win[0].date).slice(0, 10)}T00:00:00Z`)) / 86_400_000)
  if (!Number.isFinite(coverDays) || coverDays < minDays) return null
  let high = null
  let low = null
  for (const b of win) {
    const hi = Number.isFinite(Number(b.high)) && Number(b.high) > 0 ? Number(b.high) : Number(b.close)
    const lo = Number.isFinite(Number(b.low)) && Number(b.low) > 0 ? Number(b.low) : Number(b.close)
    if (high == null || hi > high) high = hi
    if (low == null || lo < low) low = lo
  }
  if (high == null || low == null) return null
  return { high, low, from: String(win[0].date).slice(0, 10), to: end }
}

/**
 * 快照响应装饰（/api/stock/snapshot 与 /api/stock/snapshots 共用，纯读不改缓存）：
 *   1) 盘后强覆盖：本地日线已有今日完成 bar → price/prevClose/changePct/asof 一律
 *      取该 bar（与 /api/stock/history 同源），realtime=false，isFinalClose=true；
 *   2) 否则保持快照原值，按上面的口径补 marketState / isFinalClose，asof 归一为
 *      市场本地 ISO（日线日期串原样）；
 * 3) 52 周高低：本地日线覆盖够 → 严格 365 日滚动窗口自算覆盖
 *      Yahoo meta 值（fiftyTwoWeekRange；Yahoo 1y 窗口起点晚 1-2 天，见其注释），
 *      覆盖不足 → 保留 Yahoo 值。
 * 返回新对象（浅拷贝），调用方原对象不被修改。
 */
function decorateSnapshotSemantics(db, ticker, snap, now = new Date()) {
  if (!snap || typeof snap !== 'object') return snap
  const m = snapshotMarketFor(ticker)
  const marketState = marketStateFor(ticker, now, m ? holidayDatesFor(m.key) : null)
  let bars = []
  try { bars = readMarket(db, ticker, 'history', null)?.bars ?? [] } catch { /* 无表/无行：按无历史处理 */ }
  // 52 周高低本地自算（严格 365 日窗口）；覆盖不足 → wk52=null，保留快照原值
  const r52 = fiftyTwoWeekRange(bars)
  const wk52 = r52 ? { fiftyTwoWeekHigh: r52.high, fiftyTwoWeekLow: r52.low } : null
  const fin = m ? finalCloseFromBars(bars, m, now) : null
  if (fin) {
    const close = Number(fin.bar.close)
    const prev = fin.prev ? Number(fin.prev.close) : null
    return {
      ...snap,
      price: close,
      prevClose: prev,
      changePct: prev != null && prev > 0 ? ((close - prev) / prev) * 100 : null,
      asof: String(fin.bar.date).slice(0, 10),
      realtime: false,
      source: 'daily-close', // 响应侧覆盖标记：股价取自本地日线完成 bar（非上游快照）
      marketState,
      isFinalClose: true,
      ...(wk52 ?? {}),
    }
  }
  const day = asofMarketDay(snap.asof, m)
  // 进行中蜡烛防御（与 pipeline.mjs lastCompletedBar 同口径）：EODHD /eod 盘中可能带
  // 当日进行中蜡烛，若被懒写路径合入 history，日线快照的 asof 会是「今天」但价格是
  // 盘中价——当日未收盘时一律不算最终收盘（覆盖分支的 closeMin 闸门已排除此情形）。
  const inProgress = Boolean(m && day && m.closeMin != null
    && day === marketDayIn(now, m.iana) && marketMinutesIn(now, m.iana) < m.closeMin)
  return {
    ...snap,
    asof: decorateAsof(snap.asof, m),
    marketState,
    isFinalClose: Boolean(day) && !inProgress && historyCloseMatches(bars, day, snap.price),
    ...(wk52 ?? {}),
  }
}

// ── 收盘态请求驱动补当日日线（GPT案）─────────────────────────────
// 场景：市场本地已收盘（≥ closeMin），但本地 history 还没有当日 bar——cron 日刷/收盘探测
// 尚未跑到、或该票不在 cron 批刷范围。此时 decorateSnapshotSemantics 只能按旧快照标
// isFinalClose=false（前端显示「盘中 HH:mm」），语义错位：收盘已成事实，只是本站没取到。
// 口径：请求驱动补齐，一次调用/只（与懒补同预算）：
//   ① 先查本地 stock_market history 是否已含市场本地「今日」bar（mergeBars 懒路径/日刷
//      已写入的情形）→ 已含则不做任何事；
//   ② 未含且市场已收盘 → fetchEodBars 拉一次日线（与 scripts/sync-market-data.mjs
//      --fetchEodBars 同款 1 call）→ mergeStockHistoryBars 写 history → 调用方重新装饰
//      即得当日收盘（盘后强覆盖分支）；
//   ③ 失败/上游尚未出当日 bar → 不谎报收盘：响应补 dailyPending:true 字段（前端可据
//      此标注「收盘价待更新」），下次请求（10 分钟后）再试。
// 预算与冷却：进程内 10 分钟/只（页面刷新不重复打上游）+ market-sync 失败清单（7 天冷却，
// 死票不再每次浏览白烧配额）。**不写失败清单**——「当日 bar 还没出」是时间差而非死票，
// 记入会让该票 7 天不再补（宁可 10 分钟后重试一次）。
const DAILY_CLOSE_RETRY_MS = Math.max(60_000, Number(process.env.DAILY_CLOSE_RETRY_MS ?? 10 * 60_000))
const _dailyCloseAttempts = new Map() // ticker -> 上次尝试 ms（进程内，重启清零）

/**
 * 是否需要补当日日线（纯函数，导出供单测）：市场已知 + 该市场本地「今日」已收盘 +
 * 本地 history 无当日有效 bar + 距上次尝试 ≥ retryMs。
 */
export function needsDailyCloseBackfill({ market, bars, now = new Date(), lastAttemptMs = 0, retryMs = DAILY_CLOSE_RETRY_MS }) {
  if (!market?.iana || !market?.key) return false
  const today = marketDayIn(now, market.iana)
  if (isMarketClosedOn(market.key, today, now) !== true) return false
  const hasToday = (bars ?? []).some((b) => String(b?.date ?? '').slice(0, 10) === today && Number(b?.close) > 0)
  if (hasToday) return false
  return now.getTime() - Number(lastAttemptMs ?? 0) >= retryMs
}

/**
 * 收盘态补当日日线（异步、写 history）：成功返回当日 bar，跳过/失败返回 null。
 * `_fetchBars` 为测试注入缝（生产不传，行为不变）。
 */
export async function backfillTodayCloseBar(db, ticker, now = new Date(), { _fetchBars, signal } = {}) {
  if (signal?.aborted) return null
  const m = snapshotMarketFor(ticker)
  if (!m) return null
  let bars = []
  try { bars = readMarket(db, ticker, 'history', null)?.bars ?? [] } catch { bars = [] }
  if (!needsDailyCloseBackfill({ market: m, bars, now, lastAttemptMs: _dailyCloseAttempts.get(ticker) ?? 0 })) return null
  _dailyCloseAttempts.set(ticker, now.getTime())
  if (!EODHD_KEY || marketFailureShouldSkip(ticker)) return null
  const today = marketDayIn(now, m.iana)
  let r = null
  try { r = await (_fetchBars ?? fetchEodBars)(ticker, { from: today, to: today, signal }) } catch { return null }
  if (signal?.aborted || !r?.ok || !(r.bars ?? []).length) return null
  const bar = r.bars.find((b) => String(b?.date ?? '').slice(0, 10) === today && Number(b?.close) > 0)
  if (!bar) return null
  try { mergeStockHistoryBars(db, ticker, r.bars) } catch { return null }
  return signal?.aborted ? null : bar
}

/**
 * 快照端点装饰入口（单点/批量共用）：decorateSnapshotSemantics + 收盘态补当日日线。
 * 装饰后仍 isFinalClose=false 且市场已收盘 → 补拉一次日线并重新装饰；补不到 →
 * dailyPending:true（诚实标注，不谎报收盘）。纯读装饰不变，写只发生在补拉成功时。
 */
export async function decorateSnapshotWithCloseBackfill(db, ticker, snap, now = new Date(), { _fetchBars, signal } = {}) {
  if (signal?.aborted) return snap
  let out = decorateSnapshotSemantics(db, ticker, snap, now)
  if (!out || typeof out !== 'object' || out.isFinalClose === true) return out
  const m = snapshotMarketFor(ticker)
  if (!m) return out
  const today = marketDayIn(now, m.iana)
  if (isMarketClosedOn(m.key, today, now) !== true) return out
  const bar = await backfillTodayCloseBar(db, ticker, now, { _fetchBars, signal })
  if (signal?.aborted) return snap
  if (bar) return decorateSnapshotSemantics(db, ticker, snap, now)
  return { ...out, dailyPending: true }
}

// 商品 ref 判定（A4）：entities 表 type='commodity' 的实体 ref 为 SPOT-*，
// 无 stock_market 数据——读源路由到 commodity_market。个股 ticker 无此前缀。
const isCommodityRef = (t) => typeof t === 'string' && t.startsWith('SPOT-')
export {
  STOCK_SNAPSHOT_TTL_MS,
  withYahooSummary, stockEntityFor, persistYahooIndustryFallback, applyIndustryFirstFill,
  fetchMarketSnapshot, fetchMarketSnapshotDatapro, fetchMarketHistory,
  isCommodityRef,
  snapshotMarketFor, marketStateFor, finalCloseBarFor, decorateSnapshotSemantics,
}
