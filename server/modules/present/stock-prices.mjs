// Price reads and refreshes stay outside the story state. Single and bulk requests
// share cache policy, but only the bulk endpoint combines provider fallbacks.
import { readMarket, writeMarket, readCompanyFundamentalsRow, mergeStockHistoryBars } from '../../shared/db/access.mjs'
import { fetchBarsDeep, fetchSnapshots } from '../collect/datapro.mjs'
import { fetchYahooSummary } from '../collect/quotes.mjs'
import {
  marketFailureBlocksFallback, marketFailurePermanent, noteMarketFailure, clearMarketFailure,
} from '../collect/market-sync.mjs'
import {
  STOCK_SNAPSHOT_TTL_MS, withYahooSummary, stockEntityFor, persistYahooIndustryFallback,
  fetchMarketSnapshot, fetchMarketSnapshotDatapro, fetchMarketHistory,
  decorateSnapshotWithCloseBackfill, joinMarketSnapshotFlight,
} from '../collect/market-cache.mjs'

const STOCK_HISTORY_TTL_MS = Number(process.env.STOCK_HISTORY_TTL_MS ?? 24 * 3600_000)

function failureMessage(symbol) {
  return marketFailurePermanent(symbol) ? '已退市或查无此票（永久无数据）' : '已知失败冷却中'
}

function cachedPrice(db, symbol, ttl) {
  const snap = readMarket(db, symbol, 'snapshot', ttl)
  return snap?.price > 0 ? snap : null
}

// When a symbol is blocked, a stale price is usable but another upstream call is not.
function lookupSnapshot(db, symbol) {
  const fresh = cachedPrice(db, symbol, STOCK_SNAPSHOT_TTL_MS)
  if (fresh) return { snapshot: fresh }
  if (!marketFailureBlocksFallback(symbol)) return null
  const snapshot = cachedPrice(db, symbol, null)
  return snapshot ? { snapshot } : { snapshot: null, error: failureMessage(symbol) }
}

function withFundamentalCap(db, symbol, snapshot) {
  if (snapshot.marketCap == null) {
    try {
      const raw = readCompanyFundamentalsRow(db, symbol)?.payload
      const payload = typeof raw === 'string' ? JSON.parse(raw) : raw
      const marketCap = payload?.valuation?.marketCap
      if (Number.isFinite(marketCap) && marketCap > 0) return { ...snapshot, marketCap }
    } catch { /* Missing fundamentals leave the cap unset. */ }
  }
  return snapshot
}

function enrichSnapshot(db, symbol, stock, snapshot, summary, includeCap) {
  const base = stock?.industry != null ? { ...snapshot, industry: stock.industry } : snapshot
  const enriched = withYahooSummary(base, summary)
  const result = includeCap ? withFundamentalCap(db, symbol, enriched) : enriched
  if (result.industry != null && !stock?.industryFromDatapro && stock?.industry !== result.industry) {
    persistYahooIndustryFallback(db, symbol, result.industry)
  }
  return result
}

export async function stockSnapshot(db, symbol, stock) {
  const cached = lookupSnapshot(db, symbol)
  if (cached?.error) return cached
  let snapshot = cached?.snapshot
  if (!snapshot) {
    const result = await fetchMarketSnapshot(db, stock, symbol)
    if (result.ok && result.snap) snapshot = result.snap
    else if (result.viaDatapro) snapshot = await fetchMarketSnapshotDatapro(db, stock, symbol)
    if (!snapshot) {
      const stale = readMarket(db, symbol, 'snapshot', null)
      if (!stale || stale.price == null || stale.price <= 0) {
        return { snapshot: null, error: result.error ?? '暂无行情数据' }
      }
      snapshot = stale
    }
  }
  const summary = await fetchYahooSummary(symbol)
  snapshot = enrichSnapshot(db, symbol, stock, snapshot, summary, true)
  return { snapshot: await decorateSnapshotWithCloseBackfill(db, symbol, snapshot) }
}

async function refreshMissing(db, misses, snapshots, errors, signal) {
  const datapro = []
  function useStale(ticker, error) {
    snapshots[ticker] = cachedPrice(db, ticker, null)
    if (!snapshots[ticker]) errors[ticker] = error ?? '暂无行情数据'
  }

  // Serial requests share any existing upstream work for that symbol.
  for (const stock of misses) {
    if (signal.aborted) return
    const { ticker } = stock
    const result = await joinMarketSnapshotFlight(ticker, signal, upstream =>
      fetchMarketSnapshot(db, stock, ticker, { signal: upstream }))
    if (signal.aborted) return
    if (result.ok && result.snap) snapshots[ticker] = result.snap
    else if (result.viaDatapro) datapro.push(stock)
    else useStale(ticker, result.error)
  }
  if (!datapro.length || signal.aborted) return
  const batch = await fetchSnapshots(datapro, { concurrency: 2, purpose: 'active', signal })
  for (const { ticker } of datapro) {
    if (signal.aborted) return
    const item = batch.get(ticker)
    if (item && !item.error && item.price > 0) {
      writeMarket(db, ticker, 'snapshot', item)
      snapshots[ticker] = item
    } else useStale(ticker, item?.error)
  }
}

// The caller validates every ticker before opening the database.
export async function stockSnapshots(db, tickers, enrichMax, signal) {
  const snapshots = {}
  const errors = {}
  const stocks = new Map()
  const misses = []
  for (const ticker of tickers) {
    const stock = stockEntityFor(ticker)
    stocks.set(ticker, stock)
    const cached = stock ? lookupSnapshot(db, ticker) : { snapshot: null, error: '未知个股' }
    if (!cached) misses.push(stock)
    else {
      snapshots[ticker] = cached.snapshot
      if (cached.error) errors[ticker] = cached.error
    }
  }
  if (misses.length) await refreshMissing(db, misses, snapshots, errors, signal)
  if (signal.aborted) return

  // Opt-in enrichment applies to the requested prefix, including empty slots.
  if (enrichMax) {
    for (const ticker of tickers.slice(0, enrichMax)) {
      if (signal.aborted) return
      const snap = snapshots[ticker]
      if (!snap) continue
      const summary = await fetchYahooSummary(ticker, { signal })
      if (signal.aborted) return
      snapshots[ticker] = enrichSnapshot(db, ticker, stocks.get(ticker), snap, summary, false)
    }
  } else {
    for (const ticker of tickers) {
      const snap = snapshots[ticker]
      const industry = stocks.get(ticker)?.industry
      if (snap && industry != null && snap.industry !== industry) snapshots[ticker] = { ...snap, industry }
    }
  }

  let next = 0
  await Promise.all(Array.from({ length: Math.min(6, tickers.length) }, async () => {
    while (!signal.aborted && next < tickers.length) {
      const ticker = tickers[next++]
      if (!snapshots[ticker]) continue
      snapshots[ticker] = await decorateSnapshotWithCloseBackfill(db, ticker, snapshots[ticker], new Date(), { signal })
    }
  }))
  if (!signal.aborted) return { snapshots, errors }
}

export async function stockHistory(db, symbol, stock) {
  const cached = readMarket(db, symbol, 'history', STOCK_HISTORY_TTL_MS)
  if (cached) return { history: cached }
  const existing = readMarket(db, symbol, 'history', null)?.bars
  if (marketFailureBlocksFallback(symbol)) {
    return existing?.length ? { history: { bars: existing } } : { history: null, error: failureMessage(symbol) }
  }

  // Include the last trading day to refresh a preliminary close. The existing
  // history takes priority over a second provider when an incremental read fails.
  const from = existing?.length ? String(existing.at(-1)?.date ?? '').slice(0, 10) : ''
  const primary = await fetchMarketHistory(db, symbol, from ? { from } : {})
  if (primary.ok && primary.bars?.length) return { history: { bars: mergeStockHistoryBars(db, symbol, primary.bars) } }
  if (existing?.length) return { history: { bars: existing } }

  let fallback
  try {
    fallback = (await fetchBarsDeep([stock], 45, { purpose: 'active' })).get(symbol)
  } catch (err) {
    noteMarketFailure(symbol, String(err?.message ?? err))
  }
  if (!fallback?.bars?.length) return { history: null, error: fallback?.error ?? primary.error ?? '暂无历史行情' }
  clearMarketFailure(symbol)
  return { history: { bars: mergeStockHistoryBars(db, symbol, fallback.bars) } }
}
