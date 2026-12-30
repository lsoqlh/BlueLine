import { readCommodityMarket, writeCommodityMarket } from '../../shared/db/access.mjs'
import { COMMODITY_PRIMARY_SERIES } from '../process/industry-templates.mjs'
import { commodityEntryFor } from '../collect/commodity-registry.mjs'
import {
  fetchQuotes, fetchCcmnSpot, fetchCommoditySpotExtras, fetchIndexQuotes,
  CCMN_SPOT_REFS, COMMODITY_SPOT_SOURCES, SUNSIRS_SPOT_REFS, commodityRefForCcmnItem,
  AUX_SPOT_SERIES, buildSpotDailyDoc,
} from '../collect/quotes.mjs'

// The daily feed shares availability data with live prices for ten minutes.
let availability
function rememberDown(down) {
  availability = { at: Date.now(), down }
  return down
}

const ccmnDown = () => CCMN_SPOT_REFS.map(ref => ({ ref, source: '长江有色', note: '长江有色现货 · 日更' }))
const sourceInfo = ({ ref, source, note }) => ({ ref, source, note })

function withSpec(it) {
  const ref = it?.ref ?? commodityRefForCcmnItem(it)
  const spec = ref ? commodityEntryFor(ref)?.spec : null
  return spec ? { ...it, spec } : it
}

export async function spotPrices(db) {
  const stale = () => db ? readCommodityMarket(db, 'ccmn', 'spot', null) : null
  try {
    const [items, extras] = await Promise.all([fetchCcmnSpot(), fetchCommoditySpotExtras().catch(() => [])])
    const available = []
    const down = []
    for (const item of extras) {
      if (item?.error === 'source_down') down.push(sourceInfo(item))
      else available.push(item?.error ? sourceInfo(item) : item)
    }

    const primary = items.length ? items : stale()
    const spot = [...(primary ?? []), ...available].map(withSpec)
    if (items.length && db) writeCommodityMarket(db, 'ccmn', 'spot', items)
    return { spot, down: rememberDown(primary ? down : [...ccmnDown(), ...down]) }
  } catch (err) {
    const cached = stale()
    if (cached) return { spot: cached.map(withSpec), down: [] }
    return { spot: [], down: rememberDown(ccmnDown()), error: String(err?.message ?? err) }
  }
}

async function unavailableSources() {
  if (availability && Date.now() - availability.at < 10 * 60_000) return availability.down
  try {
    const primary = await fetchCcmnSpot()
    const extras = await fetchCommoditySpotExtras().catch(() => [])
    const down = primary.length ? [] : ccmnDown()
    for (const item of extras) if (item?.error === 'source_down') down.push(sourceInfo(item))
    return rememberDown(down)
  } catch {
    return [] // A probe failure must not prevent reading stored prices.
  }
}

export async function spotDaily(db, searchParams) {
  const refs = (searchParams.get('refs') ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const daily = {}
  if (!db || !refs.length) return { daily, down: [] }
  const withContext = searchParams.get('context') !== '0'
  for (const ref of refs) {
    if (!ref.startsWith('SPOT-')) continue
    const doc = buildSpotDailyDoc(db, ref, { withContext })
    if (doc) daily[ref] = doc
  }
  return { daily, down: await unavailableSources() }
}

const AUX_UNIT = { 'SPOT-OIL': '美元/桶', 'SPOT-AU': '美元/盎司', 'SPOT-AG': '美元/盎司', 'SPOT-PD': '美元/盎司' }

function spotSourceNameFor(ref) {
  if (SUNSIRS_SPOT_REFS[ref]) return '中国现货（生意社）'
  if (CCMN_SPOT_REFS.includes(ref)) return '中国现货（长江有色）'
  const m = String(COMMODITY_SPOT_SOURCES[ref]?.note ?? '').match(/^([A-Za-z]+)/)
  return m ? `${m[1]} 现货` : '现货'
}
/** Pink Sheet 单位归一（($/mt) → 美元/吨 等；中文惯用，与 commodityPriceAnchorBlock 同口径）。 */
function normalizeMonthlyUnit(raw) {
  const u = String(raw ?? '').trim()
  const map = { '$/mt': '美元/吨', 'US$/mt': '美元/吨', '$/oz': '美元/盎司', 'US$/oz': '美元/盎司', 'US$/troy oz': '美元/盎司', '/t': '美元/吨', '$/bbl': '美元/桶', 'US$/bbl': '美元/桶' }
  const key = u.replace(/[()]/g, '').replace('$', 'US$').replace('/troy oz', '/troy_oz')
  return map[key] ?? u.replace(/[()]/g, '')
}

function normBarDate(d) {
  const s = String(d ?? '')
  return /^\d{4}-\d{2}$/.test(s) ? `${s}-01` : s
}

function pricePoints(bars, field) {
  return (bars ?? [])
    .filter(bar => bar?.date && Number.isFinite(Number(bar[field])))
    .map(bar => ({ date: bar.date, value: Number(bar[field]) }))
}

export function commodityPrices(db, searchParams) {
  const series = []
  if (!db) return { ref: null, series }
  const ref = (searchParams.get('ref') ?? '').trim().toUpperCase()
  if (!/^SPOT-[A-Z]+$/.test(ref)) return { ref, series }
  const months = Math.min(60, Math.max(6, Number(searchParams.get('months') ?? 24) || 24))
  function read(kind) {
    try { return readCommodityMarket(db, ref, kind, null) }
    catch { return null }
  }
  function daily(key, kind, label, unit) {
    const points = pricePoints(read(kind)?.bars, 'price')
    if (points.length) series.push({ key, label, freq: 'daily', unit, axis: 'left', points })
  }

  daily('spot', 'spot-daily', spotSourceNameFor(ref), commodityEntryFor(ref)?.spec?.unit ?? '元/吨')
  // The secondary line uses the left axis only when it is compatible with the primary unit.
  const aux = AUX_SPOT_SERIES[ref]
  if (aux && !/元/.test(series[0]?.unit ?? '元/吨')) {
    daily('aux', aux[0], aux[1], AUX_UNIT[ref] ?? '美元/桶')
  }

  const monthly = read('history-monthly')?.series ?? []
  const selected = monthly.find(s => s.name === COMMODITY_PRIMARY_SERIES[ref]) ?? monthly[0]
  const points = pricePoints(selected?.bars, 'value').slice(-months)
  if (points.length) {
    series.push({
      key: 'pink', label: 'Pink Sheet（月频）', freq: 'monthly',
      unit: normalizeMonthlyUnit(selected.unit), axis: 'right',
      points: points.map(({ date, value }) => ({ date: normBarDate(date), value })),
    })
  }
  return { ref, months, series, asof: Date.now() }
}

// Only domestic futures are cached here. Other quote providers manage their own freshness.
export async function listedQuotes(db, symbols, names) {
  try {
    const quotes = await fetchQuotes(symbols, { names })
    if (db) {
      for (const quote of quotes) {
        if (!quote?.symbol?.startsWith('nf_')) continue
        if (quote.price != null) writeCommodityMarket(db, quote.symbol, 'quote', quote)
        else {
          const stale = readCommodityMarket(db, quote.symbol, 'quote', null)
          if (stale) Object.assign(quote, stale)
        }
      }
    }
    return { quotes }
  } catch (err) {
    return { quotes: [], error: String(err?.message ?? err) }
  }
}

export async function indexQuotes() {
  try {
    return { quotes: await fetchIndexQuotes(), asof: new Date().toISOString() }
  } catch (err) {
    return { quotes: [], asof: new Date().toISOString(), error: String(err?.message ?? err) }
  }
}
