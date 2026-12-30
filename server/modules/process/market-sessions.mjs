// Trading sessions, completed daily bars, and scheduled market refreshes.
import { LIMITS } from '../../shared/limits.mjs'
import { nodeDb, usingNormalized } from '../../shared/state-store.mjs'
import { readMarket, writeMarket } from '../../shared/db/access.mjs'
import { cnMarketHolidayOf } from '../../shared/cn-market-holidays.mjs'
import { mergeBars, snapshotFromBars } from '../collect/datapro.mjs'
import { EODHD_KEY, fetchEodBars, siteToEod, fetchExchangeDetails } from '../collect/eodhd.mjs'
import { marketFailureShouldSkip, writeDailySnapshot } from '../collect/market-sync.mjs'
import { SNAPSHOT_MARKET_BY_SUFFIX, marketMinutesIn, marketDayIn, marketWeekdayIn } from '../collect/market-cache.mjs'
import { isCoreMarketTicker, marketSuffixOfTicker } from './stock-topics.mjs'

const marketOf = ticker => SNAPSHOT_MARKET_BY_SUFFIX[marketSuffixOfTicker(ticker)]
const closeMinutes = market => market.closeHour * 60 + market.closeMinute

// CN covers both Shanghai and Shenzhen. Unknown suffixes do not map to US.
export function tickersInMarket(tickers, marketKey) {
  const key = String(marketKey ?? '').toUpperCase()
  if (!Object.values(SNAPSHOT_MARKET_BY_SUFFIX).includes(key)) return []
  return (tickers ?? []).filter(ticker => marketOf(ticker) === key)
}

function trackedCompanyTickers(db) {
  return db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`)
    .all().map(row => row.ticker)
}

// IANA 时区在时刻 t 的 UTC 偏移毫秒（GMT±h[:mm]；用于收盘瞬间的近似换算，DST 变更是小时级边界，对探测截止无实质影响）。
export function tzOffsetMs(iana, t) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: iana, timeZoneName: 'shortOffset' }).formatToParts(t)
  const o = p.find((x) => x.type === 'timeZoneName')?.value ?? 'GMT+0'
  const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(o)
  if (!m) return 0
  const h = Number(m[2])
  const min = Number(m[3] ?? 0)
  return (m[1] === '-' ? -1 : 1) * (h * 60 + min) * 60000
}

function marketInSession(now, sess) {
  const mins = marketMinutesIn(now, sess.iana)
  return sess.windows.some(([a, b]) => mins >= a && mins < b)
}
export function anyCoreMarketInSession(now) {
  return Object.values(LIMITS.marketSync.eodLive.sessions).some((s) => marketInSession(now, s))
}

// Select the last completed daily close, including the exchange's publication delay.
const US_CLOSE = { iana: 'America/New_York', closeHour: 16, closeMinute: 0 }
const INDEX_SYMBOL_MARKET = { '^HSI': 'HK', '000001.SS': 'CN', '000300.SS': 'CN', '^IXIC': 'US', 'DX-Y.NYB': 'US' }

function baselineCloseFor(ref) {
  const symbol = String(ref ?? '').toUpperCase()
  const suffix = marketSuffixOfTicker(ref)
  const key = suffix ? SNAPSHOT_MARKET_BY_SUFFIX[suffix] : INDEX_SYMBOL_MARKET[symbol]
  if (key === 'US' || (!suffix && !key && /^[A-Z][A-Z0-9.-]*$/.test(symbol))) return US_CLOSE
  return key ? LIMITS.marketSync.eodCloseProbe.closeTimes[key] : null
}

export function validDailyBars(bars) {
  return (bars ?? []).filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(String(b?.date ?? ''))
    && Number.isFinite(Number(b?.close)) && Number(b.close) > 0)
}

// Input is a chronological sequence from validDailyBars. Only the last bar may still be live.
export function lastCompletedBar(valid, ref, now = new Date()) {
  const last = valid.at(-1)
  if (!last) return null
  const close = baselineCloseFor(ref)
  if (!close) return last
  const localDay = marketDayIn(now, close.iana)
  const day = String(last.date)
  const finished = localDay > day || (localDay === day && marketMinutesIn(now, close.iana) >= closeMinutes(close))
  return finished ? last : valid.at(-2) ?? null
}

export function eventDayChangeMap(bars, ref, now = new Date()) {
  const valid = validDailyBars(bars)
  const map = new Map()
  if (valid.length < 2) return map
  const last = lastCompletedBar(valid, ref, now)
  for (let i = 1; i < valid.length; i++) {
    const b = valid[i]
    if (String(b.date).slice(0, 10) > String(last.date).slice(0, 10)) break
    const close = Number(b.adjustedClose ?? b.close)
    const prevClose = Number(valid[i - 1].adjustedClose ?? valid[i - 1].close)
    if (!Number.isFinite(close) || !Number.isFinite(prevClose) || prevClose <= 0) continue
    map.set(String(b.date).slice(0, 10), ((close - prevClose) / prevClose) * 100)
  }
  return map
}
/** 事件行「事件日收盘涨跌」标注：`（事件日收盘 +9.61%）`；无值/非法 → ''（不标注）。 */
export function eventDayTag(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) return ''
  const n = Number(pct)
  return `（事件日收盘 ${n >= 0 ? '+' : ''}${n.toFixed(2)}%）`
}

// Calendar lookups are shared across intraday snapshots and close probes. Missing
// years or unavailable providers leave the market open for refresh.

const _holidayCache = new Map() // sessions 键（CN/HK/AX）→ { at, dates:Set }
async function marketIsOnHoliday(sessKey, now) {
  const cfg = LIMITS.marketSync.eodLive
  const hit = _holidayCache.get(sessKey)
  if (hit && Date.now() - hit.at < cfg.holidaysCacheMs) {
    return hit.dates.has(marketDayIn(now, cfg.sessions[sessKey].iana))
  }
  const codes = cfg.holidaysExchanges?.[sessKey] ?? []
  if (!codes.length) return false
  const dates = new Set()
  try {
    for (const code of codes) {
      const r = await fetchExchangeDetails(code)
      if (r.ok) for (const d of r.holidays) dates.add(d)
    }
  } catch (err) {
    // 上游/网络异常：不缓存、降级放行（宁可按会话表多拉一次，不误停）
    console.log(`[cron] eod live holiday check "${sessKey}" failed (non-fatal): ${err.message}`)
    return false
  }
  if (!dates.size) return false // 空数据不缓存：下轮重试；本轮回退会话表口径
  _holidayCache.set(sessKey, { at: Date.now(), dates })
  return dates.has(marketDayIn(now, cfg.sessions[sessKey].iana))
}

export async function nonTradingDayOf(marketKey, now = new Date()) {
  const iana = LIMITS.marketSync.eodCloseProbe.closeTimes?.[marketKey]?.iana
    ?? LIMITS.marketSync.eodLive.sessions?.[marketKey]?.iana
  if (!iana) return null // 市场未知 → fail-open（照常探测）
  const wd = marketWeekdayIn(now, iana)
  if (wd === 0 || wd === 6) return 'weekend'
  // ① 本地权威表（仅 CN）：只认表里明确列出的工作日；缺年/开关关 → 不命中（fail-open）
  if (LIMITS.marketSync.cnHolidayTable !== false && cnMarketHolidayOf(marketKey, marketDayIn(now, iana))) {
    return 'holiday:cn-table'
  }
  // ② EODHD 日历（既有；HK/AX 主要靠它）
  if (LIMITS.marketSync.eodLive.holidaysEnabled === false) return null // 日历闸关 → fail-open
  return (await marketIsOnHoliday(marketKey, now)) ? 'holiday:eodhd' : null
}

// Close probes cache even an unknown result for that local day. Intraday checks
// can retry an unavailable calendar, and skip logs are limited to one per market and day.
const _eodProbeNonTradingMemo = new Map() // `市场|日` → 'weekend'|'holiday:cn-table'|'holiday:eodhd'|null
async function nonTradingDayOfMemo(m, now) {
  const k = `${m.suffix}|${m.day}`
  if (!_eodProbeNonTradingMemo.has(k)) _eodProbeNonTradingMemo.set(k, await nonTradingDayOf(m.suffix, now))
  return _eodProbeNonTradingMemo.get(k)
}

const _eodProbeSkipLogged = new Set()
const _eodLiveSkipLogged = new Set()
const NON_TRADING_REASON_CN = {
  weekend: '周末',
  'holiday:cn-table': '节假日（CN 休市表）',
  'holiday:eodhd': '节假日（EODHD 日历）',
}
function logNonTradingSkip(skipped) {
  for (const s of skipped) {
    const k = `${s.market}|${s.day}|${s.reason}`
    if (_eodProbeSkipLogged.has(k)) continue
    _eodProbeSkipLogged.add(k)
    console.log(`[cron] eod close probe: skip ${s.market} ${s.day} —— ${NON_TRADING_REASON_CN[s.reason] ?? `节假日（${s.reason}）`}（非交易日不发探测，EODHD calls 0）`)
  }
}

// All markets have their own probe window and interval. The deadline is inclusive.
export function probeDueMarkets(now) {
  const cfg = LIMITS.marketSync.eodCloseProbe
  const due = []
  for (const [suffix, m] of Object.entries(cfg.closeTimes)) {
    if (marketMinutesIn(now, m.iana) < closeMinutes(m)) continue
    const day = marketDayIn(now, m.iana)
    const closeAtUtc = Date.UTC(
      Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)),
      m.closeHour, m.closeMinute,
    ) - tzOffsetMs(m.iana, now)
    const maxProbes = Math.max(1, Number(m.maxProbes ?? cfg.maxProbesPerWindow))
    const deadlineUtc = closeAtUtc + maxProbes * cfg.intervalMinutes * 60_000
    if (now.getTime() > deadlineUtc) continue // 窗口超时（收盘后 maxProbes×间隔）：当日探测停止
    due.push({ suffix, ...m, day })
  }
  return due
}

// Probe only missing daily bars, recording the market's cursor even when all
// tickers are up to date. Non-trading markets do not advance their cursor.
export async function probeEodCloseBars(state, now = new Date()) {
  const cfg = LIMITS.marketSync.eodCloseProbe
  if (!cfg.enabled || !EODHD_KEY || !usingNormalized()) return { probed: 0, found: 0 }
  const due = probeDueMarkets(now)
  if (!due.length) return { probed: 0, found: 0, skipReason: 'no-market-closed' }
  // 非交易日闸（fail-open，见 nonTradingDayOf）：整市场跳过、不占用探测游标。
  const tradeable = []
  const skipped = []
  for (const m of due) {
    const nt = await nonTradingDayOfMemo(m, now)
    if (nt) { skipped.push({ market: m.suffix, day: m.day, reason: nt }); continue }
    tradeable.push(m)
  }
  if (skipped.length) logNonTradingSkip(skipped)
  if (!tradeable.length) return { probed: 0, found: 0, skipped, skipReason: 'non-trading-day' }
  const db = nodeDb()
  const prev = state.meta.serverCron.lastEodCloseProbe ?? {}
  const probedMarkets = []
  let probed = 0, found = 0
  const allTickers = trackedCompanyTickers(db)
  for (const m of tradeable) {
    const key = `${m.suffix}|${m.day}`
    if (now.getTime() - Number(prev[key] ?? 0) < cfg.intervalMinutes * 60_000) continue
    prev[key] = now.getTime()
    probedMarkets.push(m.suffix)
    const stocks = tickersInMarket(allTickers, m.suffix)
      .filter((t) => !marketFailureShouldSkip(t))
    for (const t of stocks) {
      const existing = readMarket(db, t, 'history', null)?.bars ?? []
      if ((existing.at(-1)?.date ?? '') >= m.day) continue // 当日 bar 已落库
      probed++
      const d = await fetchEodBars(t, { from: m.day })
      if (!d.ok || !d.bars.length) continue
      // Preserve deep histories. Only cap short rolling windows at 260 bars.
      const merged = mergeBars(existing, d.bars)
      const bars = existing.length > 260 || d.bars.length > 260 ? merged : merged.slice(-260)
      writeMarket(db, t, 'history', { bars })
      writeDailySnapshot(db, t, snapshotFromBars(merged, 'eodhd-daily'))
      found++
    }
  }
  if (probedMarkets.length) state.meta.serverCron.lastEodCloseProbe = prev
  return { probed, found, markets: probedMarkets, skipped }
}

// EODHD bills live requests per ticker even when the transport is batched.
let _eodLiveLastReqAt = 0
let _eodLiveCallCount = 0
const _liveLastAt = new Map() // ticker → 上次 live 刷新尝试 ms（成功失败都记）
async function eodLiveGet(codes) {
  const q = codes.join(',')
  const url = `https://eodhistoricaldata.com/api/real-time/${codes[0]}?s=${encodeURIComponent(q)}&fmt=json&api_token=${encodeURIComponent(EODHD_KEY)}`
  for (let attempt = 0; ; attempt++) {
    const wait = _eodLiveLastReqAt + LIMITS.eodhd.minIntervalMs - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    _eodLiveLastReqAt = Date.now()
    _eodLiveCallCount += codes.length // 计费 1 call/ticker（实测确认）
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), LIMITS.eodhd.timeoutMs)
    try {
      const res = await fetch(url, { signal: ctrl.signal })
      if (!res.ok) {
        if (attempt < LIMITS.eodhd.retries && (res.status >= 500 || res.status === 429)) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
          continue
        }
        return { ok: false, code: `HTTP_${res.status}` }
      }
      try {
        const json = await res.json()
        return { ok: true, rows: Array.isArray(json) ? json : [json] }
      } catch { return { ok: false, code: 'BAD_JSON' } }
    } catch (err) {
      if (attempt < LIMITS.eodhd.retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
        continue
      }
      return { ok: false, code: 'NETWORK', error: String(err?.message ?? err).slice(0, 120) }
    } finally { clearTimeout(timer) }
  }
}

// Derive the active markets once per refresh rather than formatting a time zone per ticker.
function activeMarkets(now) {
  const { sessions } = LIMITS.marketSync.eodLive
  return new Set(Object.keys(sessions).filter(key => marketInSession(now, sessions[key])))
}

export async function liveHolidaySkipFor(now = new Date()) {
  return holidaySkips(now, activeMarkets(now))
}

async function holidaySkips(now, active) {
  const cfg = LIMITS.marketSync.eodLive
  const skip = new Set()
  for (const key of active) {
    const nt = await nonTradingDayOf(key, now)
    if (!nt) continue
    skip.add(key)
    const k = `${key}|${marketDayIn(now, cfg.sessions[key].iana)}`
    if (!_eodLiveSkipLogged.has(k)) {
      _eodLiveSkipLogged.add(k)
      console.log(`[cron] eod live: skip ${k} —— ${NON_TRADING_REASON_CN[nt] ?? nt}（当日不拉取快照）`)
    }
  }
  return skip
}

// 一轮 live 刷新：写 stock_market 快照（旁路，不进 story 视图、不改 state.meta，
// 调用方不置 changed——live 高频写库不触发整库 persist）。返回 { fetched }。
export async function refreshEodLiveSnapshots(now = new Date()) {
  const cfg = LIMITS.marketSync.eodLive
  if (!cfg.enabled || !EODHD_KEY || !usingNormalized()) return { fetched: 0 }
  const db = nodeDb()
  const active = activeMarkets(now)
  const holidaySkip = await holidaySkips(now, active)
  const due = trackedCompanyTickers(db)
    .filter((t) => {
      if (!isCoreMarketTicker(t) || marketFailureShouldSkip(t)) return false
      const market = marketOf(t)
      if (!active.has(market) || holidaySkip.has(market)) return false
      return now.getTime() - (_liveLastAt.get(t) ?? 0) >= cfg.intervalMinutes * 60_000
    })
    .sort((a, b) => (_liveLastAt.get(a) ?? 0) - (_liveLastAt.get(b) ?? 0))
    .slice(0, cfg.maxPerTick)
  if (!due.length) return { fetched: 0 }
  let fetched = 0
  for (let i = 0; i < due.length; i += cfg.batchSize) {
    const batch = due.slice(i, i + cfg.batchSize)
    // Match the first ticker for a provider code, preserving request order.
    const byCode = new Map()
    for (const t of batch) {
      const code = siteToEod(t)
      if (code && !byCode.has(code)) byCode.set(code, t)
    }
    for (const t of batch) _liveLastAt.set(t, now.getTime()) // 成功失败都记：失败按 interval 重试，不逐 tick 风暴
    if (!byCode.size) continue
    const r = await eodLiveGet([...byCode.keys()])
    if (!r.ok) {
      console.log(`[cron] eod live fetch failed (${r.code}${r.error ? `: ${r.error}` : ''})`)
      continue
    }
    for (const row of r.rows ?? []) {
      const t = byCode.get(String(row?.code ?? ''))
      if (!t) continue
      const close = Number(row.close)
      if (!Number.isFinite(close) || close <= 0) continue
      const ts = Number(row.timestamp)
      const prev = readMarket(db, t, 'snapshot', null) // 保留 d5/d20/pe 等既有字段
      const snap = {
        ...(prev ?? {}),
        price: close,
        prevClose: Number.isFinite(Number(row.previousClose)) ? Number(row.previousClose) : null,
        changePct: Number.isFinite(Number(row.change_p)) ? Number(row.change_p) : null,
        volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : null,
        asof: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : now.toISOString(),
        realtime: true,
        source: 'eodhd-live',
      }
      writeMarket(db, t, 'snapshot', snap)
      fetched++
    }
  }
  if (fetched) console.log(`[cron] eod live refresh: ${fetched} snapshots (live calls ${_eodLiveCallCount} process-cumulative)`)
  return { fetched }
}
