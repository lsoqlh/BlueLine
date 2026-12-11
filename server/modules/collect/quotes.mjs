// BlueLine — network helpers: Google News redirect resolver, article metadata
// fetcher, and Yahoo Finance stock quotes. Self-contained; no import cycles.

import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { readJsonLedger, writeJsonLedgerAtomic } from '../../shared/atomic-json.mjs'
import { fileURLToPath } from 'node:url'
import { usableImage } from '../process/util.mjs'
import { LIMITS } from '../../shared/limits.mjs'
import { guardBefore, guardAfter, CircuitOpenError } from '../../shared/outbound-guard.mjs'
import { EODHD_KEY, fetchEodSnapshot } from './eodhd.mjs'
import { commodityTitleEvidence } from '../process/ticker-entities.mjs'
import { isNegativeHit } from './commodity-terms.mjs'
import { commodityEntryFor } from './commodity-registry.mjs'
import { readCommodityMarket } from '../../shared/db/access.mjs'
import { secureFetchWithRedirects, readResponseText, cancelSecureResponse } from '../../shared/security-fetch.mjs'

// ── fetch 超时：行情链路此前无超时，上游挂起会阻塞 /api/quotes
// 整批响应与相关后台链路（跑马灯/摘要）。15s 上限：行情有 30s 缓存 + 免费源多级兜底
// （新浪→东财、Yahoo 失败降级 price:null），不值得久等。
// 超时抛带域名标记的普通 Error，走各调用点现有 catch（静默降级 / 失败日志）。
// AbortSignal.timeout 每次调用新建（一次性 signal），覆盖响应体读取；无外部 abort
// 传递，但保留合并逻辑以防未来调用方传 signal。与 retrieval.mjs 的 fetchTimed 同款。
//
// 出站熔断（wedge根治）：fetch 前先过 guardBefore（开路 ⇒ CircuitOpenError
// 直接向上抛 = 现有超时失败的等价快速版，走同一批调用方 catch）；settle 后按结果
// guardAfter 记账：TimeoutError→'timeout'、网络层错误（TypeError/ECONNREFUSED 等）→'network'、
// 拿到响应（哪怕 500）→'http'、res.ok→'ok'。口径见 outbound-guard.mjs 文件头。
const QUOTES_FETCH_TIMEOUT_MS = LIMITS.misc.quotesFetchTimeoutMs
function fetchTimed(url, options = {}, timeoutMs = QUOTES_FETCH_TIMEOUT_MS) {
  return guardedNetworkFetch(fetch, url, options, timeoutMs)
}

// 仅文章与 Google resolver 使用：在 fetchTimed 的超时/熔断语义上加 DNS pin 与逐跳校验。
function fetchPublicTimed(url, options = {}, timeoutMs = QUOTES_FETCH_TIMEOUT_MS) {
  return guardedNetworkFetch(secureFetchWithRedirects, url, options, timeoutMs)
}

function guardedNetworkFetch(transport, url, options, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  const { signal, ...rest } = options ?? {}
  let host = null
  try { host = new URL(url).hostname } catch { /* 非法 URL：transport 原样报错 */ }
  if (host) {
    try {
      guardBefore(host)
    } catch (err) {
      if (err instanceof CircuitOpenError) console.log(`[quotes] circuit open: ${host}（${err.retryAfterSec}s 后恢复）`)
      return Promise.reject(err)
    }
  }
  return transport(url, { ...rest, signal: signal ? AbortSignal.any([signal, timer]) : timer })
    .then((res) => {
      if (host) guardAfter(host, res.ok ? 'ok' : 'http')
      return res
    })
    .catch((err) => {
      if (host) guardAfter(host, err?.name === 'TimeoutError' ? 'timeout' : 'network')
      if (err?.name === 'TimeoutError') {
        let logHost = 'unknown-host'
        try { logHost = new URL(url).host } catch { /* keep unknown-host */ }
        console.log(`[quotes] fetch timeout after ${timeoutMs}ms: ${logHost}`)
        throw new Error(`fetch timeout after ${timeoutMs}ms (${logHost})`)
      }
      throw err
    })
}

// ── 商品现货新源日用量台账（档 2-4：LBMA/FRED 天然气/Yahoo 期货/生意社
// 扩展）——全部免费源，台账仅作限速节流（模式同 eodhd-usage.json）：按自然日滚动，
// 每次真实上游请求计数写穿 server/commodity-spot-usage.json（gitignored）。
// 有计数键：sunsirs / fred-ng / **fred-oil（补记，此前原油抓取不计数）** /
// lbma / yahoo-futures。
// 软日上限 LIMITS.commoditySpot.dailyCallCap：超限当日跳过上游（返回旧缓存），次日自愈；
// 回填脚本传 opts.bypassBudget 不设闸（一次性回填，手动任务不受预算门控同款语义），
// 台账照常计数（用量可见）。并发写低频、写失败静默——与 eodhd 台账同口径。
const __dirnameQuotes = dirname(fileURLToPath(import.meta.url))
const COMMODITY_SPOT_USAGE_FILE = process.env.BLUE_LINE_COMMODITY_SPOT_USAGE_FILE ?? join(__dirnameQuotes, '..', '..', 'commodity-spot-usage.json')
let _cspotUsage = { day: '', sources: {} }
let _cspotUsageError = null
try {
  _cspotUsage = readJsonLedger(COMMODITY_SPOT_USAGE_FILE, _cspotUsage)
  if (!_cspotUsage.sources || typeof _cspotUsage.sources !== 'object' || Array.isArray(_cspotUsage.sources)) {
    throw new Error('商品用量台账 sources 必须是对象')
  }
} catch (err) {
  _cspotUsageError = err
  console.log(`[quotes] 商品用量台账损坏，保守停用上游预算调用：${err.message}`)
}

function cspotUsageDay() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })
}
function cspotUsageLoaded() {
  const day = cspotUsageDay()
  if (_cspotUsage.day !== day) _cspotUsage = { day, sources: {} }
  return _cspotUsage
}
// gated=true 计入日预算闸（cron 常态路径）；回填脚本传 opts.bypassBudget → gated=false
// （一次性手动回填不占闸，避免回填当天把 cron 挤到「暂时故障」假象；台账照常计数）。
export function noteCommoditySpotCall(source, gated = true) {
  // 台账故障时不覆盖损坏文件，也不把失败吞成「已可靠计数」；后续预算调用保守关闭。
  if (_cspotUsageError) return false
  const u = cspotUsageLoaded()
  u.sources[source] = (u.sources[source] ?? 0) + 1
  if (gated) u.gated = (u.gated ?? 0) + 1
  try {
    writeJsonLedgerAtomic(COMMODITY_SPOT_USAGE_FILE, u)
    return true
  } catch (err) {
    _cspotUsageError = err
    console.log(`[quotes] 商品用量台账写入失败，保守停用后续上游预算调用：${err.message}`)
    return false
  }
}
export function commoditySpotBudgetOk() {
  if (_cspotUsageError) return false
  const u = cspotUsageLoaded()
  return (u.gated ?? 0) < LIMITS.commoditySpot.dailyCallCap
}

// 长期运行进程缓存统一有界 LRU。读取提升热度；覆写既有键不额外增长。
export function lruCacheGet(map, key) {
  if (!map.has(key)) return undefined
  const value = map.get(key)
  map.delete(key)
  map.set(key, value)
  return value
}
export function lruCacheSet(map, key, value, limit) {
  const cap = Math.max(1, Math.floor(Number(limit) || 1))
  map.delete(key)
  map.set(key, value)
  while (map.size > cap) map.delete(map.keys().next().value)
  return value
}

// ── Google News redirect resolver: news.google.com/rss/articles/<token> ─────
// links are obfuscated tokens, not publisher URLs. Decode via the batchexecute
// RPC (signature + timestamp scraped from the interstitial page), with the old
// inline-base64 format as a fast path.
const gnewsResolveCache = new Map()

function googleNewsArticle(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'news.google.com' || (url.port && url.port !== '443')) return null
    const match = url.pathname.match(/^\/(?:rss\/)?articles\/([A-Za-z0-9_-]{1,2048})\/?$/)
    return match ? { url, id: match[1] } : null
  } catch { return null }
}

export async function resolveGoogleNewsUrl(url, { signal } = {}) {
  if (signal?.aborted) return url
  const target = typeof url === 'string' ? googleNewsArticle(url) : null
  if (!target) return url
  const cached = lruCacheGet(gnewsResolveCache, url)
  if (cached) return cached
  const { id } = target
  let resolved = null
  try {
    // Legacy format: the base64 payload embeds the URL in plain text.
    const buf = Buffer.from(id.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1')
    const m = buf.match(/https?:\/\/[^\x00-\x1f"'\\]+/)
    if (m && !m[0].includes('google.')) resolved = m[0]
  } catch {
    /* fall through to batchexecute */
  }
  if (!resolved) {
    try {
      // The interstitial only carries sig/ts when requested with edition params.
      const pageUrl = new URL(target.url)
      pageUrl.searchParams.set('hl', 'en-US')
      pageUrl.searchParams.set('gl', 'US')
      pageUrl.searchParams.set('ceid', 'US:en')
      const pageRes = await fetchPublicTimed(pageUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36' },
        signal,
      })
      if (!pageRes.ok) { cancelSecureResponse(pageRes); throw new Error(`HTTP ${pageRes.status}`) }
      const page = await readResponseText(pageRes, { maxBytes: LIMITS.externalFetch.googlePageBytes, signal })
      const sig = page.match(/data-n-a-sg="([^"]+)"/)?.[1]
      const ts = page.match(/data-n-a-ts="([^"]+)"/)?.[1]
      if (sig && ts && !signal?.aborted) {
        const req = [
          'garturlreq',
          [
            ['en-US', 'US', ['FINANCE_TOP_INDICES', 'WEB_TEST_1_0_0'], null, null, 1, 1, 'US:en', null, 180, null, null, null, null, null, 0, null, null, [1608992183, 723341000]],
            'en-US', 'US', 1, [2, 3, 4, 8], 1, 0, '655000234', 0, 0, null, 0,
          ],
          id,
          Number(ts),
          sig,
        ]
        const payload = [[['Fbv4je', JSON.stringify(req), null, 'generic']]]
        const res = await fetchPublicTimed('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: `f.req=${encodeURIComponent(JSON.stringify(payload))}`,
          signal,
        })
        if (!res.ok) { cancelSecureResponse(res); throw new Error(`HTTP ${res.status}`) }
        const text = await readResponseText(res, { maxBytes: LIMITS.externalFetch.googleRpcBytes, signal })
        // URL lives inside the escaped wrb.fr payload: \"garturlres\",\"<url>\"
        const inner = text.match(/garturlres\\",\\"(https?:\/\/[^"\\]+)/)?.[1]
        if (inner) resolved = inner
      }
    } catch {
      /* keep original */
    }
  }
  const final = resolved ?? url
  lruCacheSet(gnewsResolveCache, url, final, 200)
  return final
}

// ── Bing News apiclick 跳转链解码 ───────────────────────────────────────
// Bing News RSS 的 <link> 是 https://www.bing.com/news/apiclick.aspx?…&url=<原文>。
// 历史实现只解码了 Google News 的 obfuscated token，Bing 链接未解；叠加 RSS XML
// 实体（&amp;）未被解码，url 参数损坏 → fetchReadable 抓回的是 Bing 跳转页
// （无 og:image）→ 图片富集全灭（[images] enriched 0/N）。这里从 url 参数
// 提取直达原文（仅接受 http/https，其余保留原 URL 让下游按失败处理）。
export function resolveBingNewsUrl(url) {
  if (!url || typeof url !== 'string' || !url.includes('bing.com/news/apiclick')) return url
  try {
    const target = new URL(url).searchParams.get('url')
    if (target && /^https?:\/\//i.test(target)) return target
  } catch { /* keep original */ }
  return url
}

/**
 * 文章 URL 归一化（图片富集/检索层共用）：先还原 RSS XML 实体（&amp; → &，
 * 兼容存量脏 URL），再解 Bing apiclick，最后解 Google News token（异步）。
 */
export async function resolveArticleUrl(url) {
  if (!url || typeof url !== 'string') return url
  const cleaned = String(url).replace(/&amp;/g, '&')
  const direct = resolveBingNewsUrl(cleaned)
  if (direct !== cleaned) return direct
  return resolveGoogleNewsUrl(cleaned)
}

// ── Article metadata fetcher: internal use for og:image enrichment ──────────
const articleCache = new Map()

export function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
}

export async function fetchReadable(target, { signal } = {}) {
  const cached = lruCacheGet(articleCache, target)
  if (cached) return cached
  const res = await fetchPublicTimed(target, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36' },
    signal,
  }, 12_000)
  if (!res.ok) { cancelSecureResponse(res); throw new Error(`HTTP ${res.status}`) }
  const html = await readResponseText(res, { maxBytes: LIMITS.externalFetch.articleBytes, signal })
  const title =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i)?.[1] ??
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ??
    ''
  const rawImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i)?.[1] ?? null
  let image = null
  if (rawImage) {
    try {
      image = usableImage(new URL(decodeEntities(rawImage).trim(), res.url).toString())
    } catch {
      image = usableImage(decodeEntities(rawImage).trim())
    }
  }
  let body =
    html.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i)?.[1] ??
    html.match(/<body[\s\S]*?>([\s\S]*?)<\/body>/i)?.[1] ??
    html
  body = body.replace(/<(script|style|noscript|header|footer|nav|aside)[\s\S]*?<\/\1>/gi, '')
  const paras = [...body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, '')).trim())
    .filter((t) => t.length > 30)
  let text = paras.join('\n\n')
  if (text.length > 8000) text = `${text.slice(0, 8000)}…`
  const out = { title: decodeEntities(title).trim(), text, finalUrl: res.url, image }
  lruCacheSet(articleCache, target, out, 80)
  return out
}

// ── Stock quotes via Yahoo Finance chart endpoint (free, no key) ────────────
// 股票/指数短名称查询（Yahoo search API，服务端缓存——chart 接口不返回名称）
const quoteNameCache = new Map()

export async function yahooShortName(sym) {
  if (quoteNameCache.has(sym)) return lruCacheGet(quoteNameCache, sym)
  let name = null
  try {
    const res = await fetchTimed(
      `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sym)}&quotesCount=8&newsCount=0&listsCount=0`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)' } },
    )
    const quotes = (await res.json())?.quotes ?? []
    // 精确符号匹配优先：finance/search 是模糊搜索，对已退市/歧义代码会把 HES 匹配成
    // HSAI（Hesai Group）或 HSSM 等错名，进而污染证据字典（buildDynamicEntityTerms →
    // linkVerdict），让「禾赛」事件误链到 HES。无精确匹配（如已退市的 HES=赫斯，被
    // 雪佛龙收购后不再交易）宁可返回 null，也不信任模糊首条。
    const exact = quotes.find((q) => (q.symbol ?? '').toUpperCase() === sym.toUpperCase())
    name = exact?.shortname ?? exact?.longname ?? null
  } catch { /* name stays null */ }
  lruCacheSet(quoteNameCache, sym, name, 1000)
  return name
}

export async function fetchQuoteOne(sym, { names = true } = {}) {
  const [res, name] = await Promise.all([
    fetchTimed(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)' } },
    ),
    names ? yahooShortName(sym) : Promise.resolve(null),
  ])
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const meta = (await res.json())?.chart?.result?.[0]?.meta
  if (!meta || meta.regularMarketPrice == null) return { symbol: sym, name, price: null, changePct: null }
  const prev = meta.chartPreviousClose ?? meta.previousClose
  // chart meta 的 longName/shortName 是精确权威名（区别于 yahooShortName 的搜索名），优先采用
  const authoritativeName = names ? (meta.longName ?? meta.shortName ?? name) : null
  return {
    symbol: sym,
    name: authoritativeName,
    price: meta.regularMarketPrice,
    currency: meta.currency ?? null,
    changePct: prev ? ((meta.regularMarketPrice - prev) / prev) * 100 : null,
    // 最近成交时间（epoch秒，指数条asof标注用）。停牌/无成交为 null。
    time: meta.regularMarketTime ?? null,
  }
}

// ── Yahoo quoteSummary（52周高低 / PE / PB / 市值）────────────────────────────
// 52周高低走 chart 接口 range=1y 的 meta（无需 crumb）；PE/PB/市值走 quoteSummary v10，
// 后者需 cookie+crumb 三步流程（fc.yahoo.com 种 cookie → getcrumb → quoteSummary?crumb=）。
// crumb 可跨 symbol 复用、实测约 1 年有效：模块级缓存 + 401/429 时退避重取。
// 关键：必须用生产 UA（浏览器 UA 会 429）。
const YAHOO_UA = 'Mozilla/5.0 (compatible; blueline-prototype/0.1)'
const YAHOO_SUMMARY_TTL = LIMITS.quotes.summaryTtlMs
const YAHOO_CRUMB_TTL = LIMITS.quotes.crumbTtlMs
const YAHOO_SUMMARY_BACKOFF = LIMITS.quotes.summaryBackoffMs

const yahooSummaryCache = new Map() // symbol -> { at, summary }
let yahooCrumbSession = null // { crumb, cookie, at }

// Yahoo JSON 标量可能是裸 number，也可能是 { raw, fmt } 对象（quoteSummary v10 为后者）
function ynum(v) {
  if (v == null) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'object') {
    const raw = v.raw ?? v.value
    if (raw == null) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// Node fetch 的 Headers.getSetCookie() 返回完整 Set-Cookie 数组，取 name=value 段拼接
function cookieFromHeaders(headers) {
  try {
    const cookies = headers?.getSetCookie?.()
    if (!cookies?.length) return null
    return cookies.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ')
  } catch { return null }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getYahooCrumb(force = false, { signal } = {}) {
  if (!force && yahooCrumbSession?.crumb && Date.now() - yahooCrumbSession.at < YAHOO_CRUMB_TTL) {
    return yahooCrumbSession
  }
  const seed = await fetchTimed('https://fc.yahoo.com', { headers: { 'User-Agent': YAHOO_UA }, signal })
  const cookie = cookieFromHeaders(seed.headers)
  const crumbRes = await fetchTimed('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': YAHOO_UA, ...(cookie ? { Cookie: cookie } : {}) }, signal,
  })
  if (!crumbRes.ok) throw new Error(`crumb HTTP ${crumbRes.status}`)
  const crumb = (await crumbRes.text()).trim()
  if (!crumb || crumb.length > 64) throw new Error('bad crumb')
  yahooCrumbSession = { crumb, cookie, at: Date.now() }
  return yahooCrumbSession
}

// quoteSummary 通用调用：crumb/cookie 会话复用 + 401/429 退避重取 crumb 再试一次。
// modules 由调用方指定（个股摘要用 defaultKeyStatistics,summaryDetail,price；
// 公司基本面用 financialData,assetProfile,earnings）。
async function callYahooQuoteSummary(symbol, modules, { signal } = {}) {
  let session = yahooCrumbSession
  if (!session?.crumb) session = await getYahooCrumb(false, { signal })
  const call = (s) =>
    fetchTimed(
      `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${modules}&crumb=${encodeURIComponent(s.crumb)}`,
      { headers: { 'User-Agent': YAHOO_UA, ...(s.cookie ? { Cookie: s.cookie } : {}), signal } },
    )
  let res = await call(session)
  if (!signal?.aborted && (res.status === 401 || res.status === 429)) {
    // crumb 失效 / 被限流：退避后重取 crumb 再试一次
    await sleep(YAHOO_SUMMARY_BACKOFF)
    if (signal?.aborted) throw signal.reason ?? new Error('request aborted')
    session = await getYahooCrumb(true, { signal })
    res = await call(session)
  }
  if (!res.ok) throw new Error(`summary HTTP ${res.status}`)
  const result = (await res.json())?.quoteSummary?.result?.[0]
  if (!result) throw new Error('empty summary')
  return result
}

async function fetchYahooQuoteSummary(symbol, { signal } = {}) {
  const result = await callYahooQuoteSummary(symbol, 'defaultKeyStatistics,summaryDetail,price,assetProfile', { signal })
  const dks = result.defaultKeyStatistics ?? {}
  const sd = result.summaryDetail ?? {}
  const price = result.price ?? {}
  const ap = result.assetProfile ?? {}
  const current = ynum(price.regularMarketPrice) ?? ynum(sd.regularMarketPrice)
  const trailingEps = ynum(dks.trailingEps)
  const forwardPE = ynum(dks.forwardPE)
  const priceToBook = ynum(dks.priceToBook)
  // marketCap 只在 price.marketCap（defaultKeyStatistics.marketCap 恒为 null）
  const marketCap = ynum(price.marketCap) ?? ynum(sd.marketCap)
  // trailingPE 字段已被 Yahoo 移除：用 price / trailingEps 自算（EPS≤0 置 null）
  const trailingPE = current != null && trailingEps != null && trailingEps > 0 ? current / trailingEps : null
  // 行业兜底真源（GICS 字符串，不做 ynum）；个股快照的 industry 由 withYahooSummary 转发
  const sector = typeof ap.sector === 'string' && ap.sector ? ap.sector : null
  const industry = typeof ap.industry === 'string' && ap.industry ? ap.industry : null
  return { forwardPE, priceToBook, marketCap, trailingPE, sector, industry }
}

// ── Yahoo 公司基本面（quoteSummary 免费模块，无 key 无配额）──────────────────
// financialData（TTM 全套财务，含 financialCurrency——A/H 股正确标 CNY）
// + assetProfile（GICS sector/industry、员工数、国别）
// + earnings.financialsChart（免费 4 年年度 + 4 季度营收/利润序列）
// + calendarEvents（财报日历：earnings.earningsDate 下次财报日区间 + isEarningsDateEstimate）
// + price/summaryDetail/defaultKeyStatistics（v4=深研批 A ③：估值段 marketCap/
//   shares/PE/EV/52w + financialData 的 analyst 段）。字段与 fetchYahooQuoteSummary
//   同源同口径（price.marketCap 是真值——defaultKeyStatistics.marketCap 恒 null）。
// 与个股摘要同走 crumb/cookie 会话（callYahooQuoteSummary）+ 401/429 退避。
// 无进程内缓存：批量回填脚本（scripts/backfill-company-fundamentals.mjs）每 ticker
// 只调一次、新鲜度由 company_fundamentals 表 fetched_at 管理（24h 幂等）；未来运行时
// 读路径走该旁路表（与 stock_market 同模式），不直呼本函数。返回字段子集而非全量
// dump——Yahoo 每个模块还有几十个冗余字段（趋势/展望等），只保留行业模板要用的。
// revenueGrowth/earningsGrowth 是原始比率（如 0.025 = +2.5%），不乘 100。
export async function fetchYahooFinancials(symbol) {
  const result = await callYahooQuoteSummary(symbol, 'financialData,assetProfile,earnings,calendarEvents,price,summaryDetail,defaultKeyStatistics')
  const fd = result.financialData ?? {}
  const ap = result.assetProfile ?? {}
  const chart = result.earnings?.financialsChart ?? {}
  const dks = result.defaultKeyStatistics ?? {}
  const sd = result.summaryDetail ?? {}
  const price = result.price ?? {}
  // 财报日历（诊断修复：BHP系miss实证「财报日期猜错一天」，注入已宣布日期即可翻案）。
  // earningsDate 是数组（最早/最晚区间，实测美/澳/港股各 1 条；A 股如 600519.SS 返回
  // 空数组——Yahoo 无 A 股财报日历数据）。取最早未来日期作下次财报日；全部已过期则取
  // 最后一条（历史参考）。注入层（个股预测 prompt）会再次校验日期未过期才引用。
  // isEarningsDateEstimate：false=公司已官方宣布（可信照抄）、true=Yahoo 推算（仅参考）。
  // 日期优先取 fmt（Yahoo 展示口径、市场本地历日）；fmt 缺失/非 ISO 时退回 raw epoch
  // 的 UTC 日期。exDividendDate 与预测无关，不存。
  const todayStr = new Date().toISOString().slice(0, 10)
  const announced = (Array.isArray(result.calendarEvents?.earnings?.earningsDate) ? result.calendarEvents.earnings.earningsDate : [])
    .map((d) => {
      const fmt = typeof d?.fmt === 'string' ? d.fmt.slice(0, 10) : null
      if (fmt && /^\d{4}-\d{2}-\d{2}$/.test(fmt)) return fmt
      const raw = Number(d?.raw)
      return Number.isFinite(raw) && raw > 0 ? new Date(raw * 1000).toISOString().slice(0, 10) : null
    })
    .filter(Boolean)
  const earningsDate = announced.find((d) => d >= todayStr) ?? announced.at(-1) ?? null
  const series = (arr, cap) =>
    Array.isArray(arr)
      ? arr.slice(0, cap).map((it) => ({
          date: it?.date ?? null,
          revenue: ynum(it?.revenue),
          earnings: ynum(it?.earnings),
        }))
      : []
  return {
    financial: {
      totalCash: ynum(fd.totalCash),
      freeCashflow: ynum(fd.freeCashflow),
      ebitda: ynum(fd.ebitda),
      totalDebt: ynum(fd.totalDebt),
      totalRevenue: ynum(fd.totalRevenue),
      debtToEquity: ynum(fd.debtToEquity),
      quickRatio: ynum(fd.quickRatio),
      currentRatio: ynum(fd.currentRatio),
      returnOnAssets: ynum(fd.returnOnAssets),
      returnOnEquity: ynum(fd.returnOnEquity),
      grossMargins: ynum(fd.grossMargins),
      ebitdaMargins: ynum(fd.ebitdaMargins),
      operatingMargins: ynum(fd.operatingMargins),
      profitMargins: ynum(fd.profitMargins),
      revenueGrowth: ynum(fd.revenueGrowth),
      earningsGrowth: ynum(fd.earningsGrowth),
      currency: fd.financialCurrency ?? null, // 字符串，ynum 不适用（Number('USD')=NaN）
    },
    profile: {
      sector: ap.sector ?? null,
      industry: ap.industry ?? null,
      employees: ynum(ap.fullTimeEmployees),
      country: ap.country ?? null,
    },
    earnings: {
      yearly: series(chart.yearly, 4),
      quarterly: series(chart.quarterly, 4),
    },
    earningsDate, // 下次财报日 'YYYY-MM-DD' | null（A 股等 Yahoo 无日历数据时为 null）
    earningsDateIsEstimate: earningsDate ? (result.calendarEvents?.earnings?.isEarningsDateEstimate ?? null) : null, // false=官方宣布 true=Yahoo 推算；无日期时不存
    // v4（深研批A）：四财年序列化（financialsChart yearly 免费 4 年，
    //   供报告层财务矩阵；不再需要重复拉——Yahoo 已含，只做序列化）。
    //   注：EODHD /fundamentals 的 Income/BS/CF 4y 在当前套餐 403（审计实证），
    //   序列化走 Yahoo 序列为唯一零成本路径；BS/CF 年度列缺（遗留，报告层诚实省略）。
    incomeHistory: (Array.isArray(chart.yearly) ? chart.yearly : []).slice(0, 4).map((it) => ({
      year: String(it?.date ?? '').slice(0, 4) || null,
      revenue: ynum(it?.revenue),
      netIncome: ynum(it?.earnings), // financialsChart 的 earnings = 年度净利
    })),
    // v4（深研批A）：估值段（Yahoo 免费模块；报告层 P/NAV/估值倍数数据源）。
    //   trailingPE = price/eps 自算（Yahoo 已移除字段；EPS≤0 → null）；marketCap 求真值
    //   price 模块（与 fetchYahooQuoteSummary 同口径）；dividendYield 为 Yahoo 现值
    //   百分比口径（如 1.7 = 1.7%），无值 null。
    valuation: {
      marketCap: ynum(price.marketCap) ?? ynum(sd.marketCap),
      sharesOutstanding: ynum(dks.sharesOutstanding),
      beta: ynum(dks.beta),
      forwardPE: ynum(dks.forwardPE),
      trailingPE: (() => {
        const cur = ynum(price.regularMarketPrice) ?? ynum(sd.regularMarketPrice)
        const eps = ynum(dks.trailingEps)
        return cur != null && eps != null && eps > 0 ? cur / eps : null
      })(),
      priceToBook: ynum(dks.priceToBook),
      enterpriseValue: ynum(dks.enterpriseValue),
      enterpriseToEbitda: ynum(dks.enterpriseToEbitda),
      enterpriseToRevenue: ynum(dks.enterpriseToRevenue),
      fiftyTwoWeekHigh: ynum(sd.fiftyTwoWeekHigh) ?? ynum(price.fiftyTwoWeekHigh),
      fiftyTwoWeekLow: ynum(sd.fiftyTwoWeekLow) ?? ynum(price.fiftyTwoWeekLow),
      dividendYield: ynum(sd.dividendYield),
      currency: price.currency ?? null,
    },
    // v4（深研批A）：分析师段（Yahoo financialData 模块内置——零新源替代 EODHD
    //   AnalystRatings 段的 403 缺口；字段缺失时诚实为 null，不编造评级）。
    analyst: {
      numberOfAnalystOpinions: ynum(fd.numberOfAnalystOpinions),
      recommendationKey: typeof fd.recommendationKey === 'string' ? fd.recommendationKey : null,
      recommendationMean: ynum(fd.recommendationMean),
      targetMeanPrice: ynum(fd.targetMeanPrice),
      targetHighPrice: ynum(fd.targetHighPrice),
      targetLowPrice: ynum(fd.targetLowPrice),
      targetMedianPrice: ynum(fd.targetMedianPrice),
    },
  }
}

async function fetchYahoo52Week(symbol, { signal } = {}) {
  const res = await fetchTimed(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1y`,
    { headers: { 'User-Agent': YAHOO_UA }, signal },
  )
  if (!res.ok) throw new Error(`chart HTTP ${res.status}`)
  const meta = (await res.json())?.chart?.result?.[0]?.meta
  return {
    fiftyTwoWeekHigh: ynum(meta?.fiftyTwoWeekHigh),
    fiftyTwoWeekLow: ynum(meta?.fiftyTwoWeekLow),
  }
}

// ── Yahoo 5 年日线（chart v8 range=5y，免费、无 crumb）──────────────────────
// 要素引擎批 2：单请求回全 5 年 ~1250 根日线，含复权收盘 adjClose（分红/拆股已
// 计入，总回报序列直接可算）。chart 接口不需要 quoteSummary 的 cookie/crumb 会话，
// 免 crumb 直接 GET；免费无日配额——333+ 只全量回填 ≈ 333 请求（datapro 同覆盖要
// ~1.26 万次付费调用）。A/港/美股通用（600519.SS 实测可用）。timestamp 是市场本地
// 时区开盘时刻的 epoch 秒，toISOString 取 UTC 日期与交易日同历日（美东 13:30 UTC、
// 沪深/港股 01:30 UTC），date 直接产出 YYYY-MM-DD（与 datapro bars 同格式）。
// 超时 30s（比 1d 行情的 15s 宽）：5y 响应 ~0.5-2MB，生产 ECS 到 Yahoo 实测 <3s，
// 30s 覆盖网络抖动。单次尽力不重试（fetchQuoteOne 同款），失败由调用方
// （scripts/backfill-stock-history-yahoo.mjs）重试。无进程内缓存：回填脚本每 ticker
// 只调一次，新鲜度由 stock_market 表 kind='history-5y' 的幂等护栏管理。
export async function fetchYahooChart5y(symbol) {
  const res = await fetchTimed(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5y`,
    { headers: { 'User-Agent': YAHOO_UA } },
    30_000,
  )
  if (!res.ok) throw new Error(`chart5y HTTP ${res.status}`)
  const result = (await res.json())?.chart?.result?.[0]
  if (!result) throw new Error('empty chart result')
  const ts = result.timestamp ?? []
  const q = result.indicators?.quote?.[0] ?? {}
  const adj = result.indicators?.adjclose?.[0]?.adjclose ?? []
  const bars = []
  for (let i = 0; i < ts.length; i++) {
    const close = ynum(q.close?.[i])
    if (close == null || ts[i] == null) continue // 无成交/坏时间戳的槽位跳过
    const date = new Date(ts[i] * 1000).toISOString().slice(0, 10)
    bars.push({
      date,
      open: ynum(q.open?.[i]),
      high: ynum(q.high?.[i]),
      low: ynum(q.low?.[i]),
      close,
      adjClose: Number.isFinite(Number(adj[i])) ? Number(adj[i]) : null,
      volume: ynum(q.volume?.[i]),
    })
  }
  if (!bars.length) throw new Error('no bars')
  return {
    bars,
    meta: {
      currency: result.meta?.currency ?? null,
      firstDate: bars[0].date,
      lastDate: bars[bars.length - 1].date,
    },
  }
}

// 个股近段日线 —— **Yahoo 备用来源**（「把yahoo加入备用来源」）。
// 用途：EODHD 无覆盖（不在其 active 名单，404）+ datapro 停更时的最后一道，补齐
// stock_market 的 history/snapshot。与 fetchYahooChart5y 同一个 chart v8 接口、同一套
// 解析，两点差异：
//   ① 窗口可调（默认 1y ≈ 250 根日线，响应远小于 5y 的 0.5-2MB），够覆盖裁决窗口 +
//      90 日走势图 + slice(-260) 窗口；
//   ② 复权字段名映射为**站内契约 adjustedClose**（站内 bar 形状定义见 eodhd.mjs:172
//      {date,open,high,low,close,volume,adjustedClose}）。⚠ 不能沿用 5y 那条路径的
// `adjClose`：那只写 history-5y 专属 payload（供读）。字段名不一致会让
//      裁决侧 useAdjusted 判定失败、静默降级成 raw 口径（除权跳空被误判成 miss）。
// 免费、无 key、无日配额；失败抛异常，由调用方（market-sync.yahooFallbackForTicker）
// 兜住并只记日志（**不写失败台账**：Yahoo 是末级兜底，写进去会把它变成新的冻结源）。
// 超时 12s（5y 用 30s）：本函数会被**请求路径**调用（/api/stock/snapshot|history 的
// 陈旧兜底），单点端点的客户端超时是 15s，12s 留出余量；1y 响应仅 ~100-200KB，足够。
export async function fetchYahooBarsRecent(symbol, { range = '1y', timeoutMs = 12_000 } = {}) {
  const res = await fetchTimed(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=${encodeURIComponent(range)}`,
    { headers: { 'User-Agent': YAHOO_UA } },
    timeoutMs,
  )
  if (!res.ok) throw new Error(`chart ${range} HTTP ${res.status}`)
  const result = (await res.json())?.chart?.result?.[0]
  if (!result) throw new Error('empty chart result')
  const ts = result.timestamp ?? []
  const q = result.indicators?.quote?.[0] ?? {}
  const adj = result.indicators?.adjclose?.[0]?.adjclose ?? []
  const bars = []
  for (let i = 0; i < ts.length; i++) {
    const close = ynum(q.close?.[i])
    if (close == null || ts[i] == null) continue // 无成交/坏时间戳的槽位跳过（与 5y 同口径）
    bars.push({
      date: new Date(ts[i] * 1000).toISOString().slice(0, 10),
      open: ynum(q.open?.[i]),
      high: ynum(q.high?.[i]),
      low: ynum(q.low?.[i]),
      close,
      volume: ynum(q.volume?.[i]),
      adjustedClose: Number.isFinite(Number(adj[i])) ? Number(adj[i]) : null,
    })
  }
  if (!bars.length) throw new Error('no bars')
  return {
    bars,
    meta: {
      currency: result.meta?.currency ?? null,
      firstDate: bars[0].date,
      lastDate: bars[bars.length - 1].date,
    },
  }
}

// 个股摘要汇总（52周高低 + PE/PB/市值）。失败静默降级：单项 null，不抛错阻塞页面。
// in-memory 缓存（默认 5 分钟）：crumb/cookie 已在更底层复用，这里只缓存组装结果。
export async function fetchYahooSummary(symbol, { signal } = {}) {
  const key = String(symbol).toUpperCase()
  const hit = lruCacheGet(yahooSummaryCache, key)
  if (hit && Date.now() - hit.at < YAHOO_SUMMARY_TTL) return hit.summary
  const [wk52, summary] = await Promise.all([
    fetchYahoo52Week(key, { signal }).catch(() => ({ fiftyTwoWeekHigh: null, fiftyTwoWeekLow: null })),
    fetchYahooQuoteSummary(key, { signal }).catch(() => null),
  ])
  const out = {
    symbol: key,
    fiftyTwoWeekHigh: wk52.fiftyTwoWeekHigh ?? null,
    fiftyTwoWeekLow: wk52.fiftyTwoWeekLow ?? null,
    trailingPE: summary?.trailingPE ?? null,
    forwardPE: summary?.forwardPE ?? null,
    priceToBook: summary?.priceToBook ?? null,
    marketCap: summary?.marketCap ?? null,
    sector: summary?.sector ?? null,
    industry: summary?.industry ?? null,
  }
  // 全空（Yahoo 整体不可用）不缓存，让下一次请求继续重试自愈
  const dataFields = [out.fiftyTwoWeekHigh, out.fiftyTwoWeekLow, out.trailingPE, out.forwardPE, out.priceToBook, out.marketCap, out.sector, out.industry]
  if (dataFields.some((v) => v != null)) {
    lruCacheSet(yahooSummaryCache, key, { at: Date.now(), summary: out }, 500)
  }
  return out
}

// ── 国内商品期货 via 新浪财经（free, no key, GBK）───────────────────────────
// 焦煤/焦炭/铁矿石/螺纹钢/碳酸锂/工业硅等国内品种 Yahoo 无代码，走新浪 hq.sinajs.cn。
// 前端以 `nf_` 前缀区分（如 nf_JM0 = 焦煤连续、nf_LC0 = 碳酸锂连续）。返回 GBK，需解码。
// 字段（逗号分隔）：0名称 1时间 2开盘 3最高 4最低 5昨收 6买价 7卖价 8最新价
// 9今结算 10昨结算 11买量 12卖量 13持仓 14成交 15交易所 16品种 17日期 …
// 涨跌参考国内期货惯例：相对「昨结算」([10])，兜底「昨收」([5])。
const SINA_FUTURE_RE = /hq_str_([A-Za-z0-9_.]+)="([^"]*)"/g

function parseSinaFuture(symbol, body) {
  const f = (body ?? '').split(',')
  if (f.length < 9 || !f[0]) return { symbol, name: null, price: null, changePct: null }
  const price = Number(f[8])
  const prev = Number(f[10]) || Number(f[5]) || null
  return {
    symbol,
    name: f[0], // 如「焦煤连续」
    price: Number.isFinite(price) ? price : null,
    changePct: prev && Number.isFinite(price) ? ((price - prev) / prev) * 100 : null,
  }
}

async function fetchSinaFutures(symbols) {
  const list = symbols.join(',')
  // 12s 超时（与 fetchReadable 同模式）：生产阿里云香港 ECS 被新浪按地域阻断（大陆源对海外
  // IP 拒绝服务），不设超时会让 fetch 挂到系统默认超时才失败，阻塞 /api/quotes 整批响应。
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12_000)
  try {
    const res = await fetch(`https://hq.sinajs.cn/list=${list}`, {
      headers: { Referer: 'https://finance.sina.com.cn', 'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)' },
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`sina HTTP ${res.status}`)
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer())
    const bySymbol = new Map()
    for (let m; (m = SINA_FUTURE_RE.exec(text)) !== null;) {
      bySymbol.set(m[1], parseSinaFuture(m[1], m[2]))
    }
    return symbols.map((s) => bySymbol.get(s) ?? { symbol: s, name: null, price: null, changePct: null })
  } catch (err) {
    // 不再静默吞：把真实失败原因（超时/HTTP 状态/网络错误/解码错误）打到日志，便于定位
    // 「国内期货生产环境没价格」。调用方 fetchQuotes 仍会降级为 price:null（不写缓存）。
    // AbortController.abort() 抛 AbortError；AbortSignal.timeout 抛 TimeoutError（DOMException），
    // 两者都归入 timeout 类（防TimeoutError被当普通error淹没日志）。
    const kind = (err?.name === 'AbortError' || err?.name === 'TimeoutError') ? 'timeout' : (err?.name ?? 'error')
    console.log(`[quotes] sina futures failed (${list}): ${kind}${err?.message ? ` — ${err.message}` : ''}`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

// ── 国内商品期货 via 东方财富延迟行情（兜底源，~15 分钟延迟）────────────────
// 新浪 hq.sinajs.cn 对香港 ECS 按地域阻断（生产 price:null），东财「延迟主机」
// push2delay.eastmoney.com 香港可达，作为 nf_ 期货的兜底：新浪可用优先（实时），
// 新浪挂才降级东财（延迟）。一次 ulist 批量拉全部品种，symbol 用 nf_ 前缀（非 secid）。
// secid 映射：nf_JM0→114.jmm（焦煤连续）nf_J0→114.jm nf_I0→114.im nf_RB0→113.rbm
//            nf_LC0→225.lcm（碳酸锂连续）nf_SI0→225.sim nf_ZN0→113.znm
// 字段：f12=代码(secid 尾段) f14=名称 f2=最新价 f3=涨跌幅% f4=涨跌额。fltt=2 必带
// （否则价格为 ×100 整数、涨跌幅同样缩放）。f3 是官方涨跌幅，与新浪「相对昨结算」
// 同口径，直接采用不重算。
const EAST_MONEY_FUTURES_SECID = {
  nf_JM0: '114.jmm',
  nf_J0: '114.jm',
  nf_I0: '114.im',
  nf_RB0: '113.rbm',
  nf_LC0: '225.lcm',
  nf_SI0: '225.sim',
  nf_ZN0: '113.znm',
}
const EAST_MONEY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const EAST_MONEY_UT = 'fa5fd1943c7b386f172d6893dbfba10b'
const EAST_MONEY_TIMEOUT_MS = 12_000
const EAST_MONEY_MAX_RETRIES = 3
const EAST_MONEY_RETRY_DELAYS = [800, 1600, 3200]

async function fetchEastMoneyFutures(symbols) {
  const secids = symbols.map((s) => EAST_MONEY_FUTURES_SECID[s]).filter(Boolean)
  if (!secids.length) return symbols.map((s) => ({ symbol: s, name: null, price: null, changePct: null }))
  const url =
    `https://push2delay.eastmoney.com/api/qt/ulist.np/get?secids=${encodeURIComponent(secids.join(','))}` +
    `&fields=f12,f14,f2,f3,f4&fltt=2&invt=2&ut=${EAST_MONEY_UT}`
  let lastErr = null
  for (let attempt = 0; attempt <= EAST_MONEY_MAX_RETRIES; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), EAST_MONEY_TIMEOUT_MS)
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': EAST_MONEY_UA, Referer: 'https://quote.eastmoney.com/' },
        signal: ctrl.signal,
      })
      if (!res.ok) throw new Error(`eastmoney HTTP ${res.status}`)
      const diff = (await res.json())?.data?.diff
      if (!Array.isArray(diff) || !diff.length) throw new Error('eastmoney empty diff')
      const byCode = new Map(diff.map((it) => [String(it?.f12), it]))
      return symbols.map((s) => {
        const it = byCode.get(EAST_MONEY_FUTURES_SECID[s]?.split('.')[1])
        if (!it) return { symbol: s, name: null, price: null, changePct: null }
        const price = Number(it.f2)
        const changePct = Number(it.f3)
        return {
          symbol: s,
          name: it.f14 ?? null,
          price: Number.isFinite(price) ? price : null,
          changePct: Number.isFinite(changePct) ? changePct : null,
        }
      })
    } catch (err) {
      lastErr = err
      if (attempt < EAST_MONEY_MAX_RETRIES) await sleep(EAST_MONEY_RETRY_DELAYS[attempt] ?? 2000)
    } finally {
      clearTimeout(timer)
    }
  }
  const kind = (lastErr?.name === 'AbortError' || lastErr?.name === 'TimeoutError') ? 'timeout' : (lastErr?.name ?? 'error')
  console.log(`[quotes] eastmoney futures failed (${secids.join(',')}): ${kind}${lastErr?.message ? ` — ${lastErr.message}` : ''}`)
  return symbols.map((s) => ({ symbol: s, name: null, price: null, changePct: null }))
}

// 行情 30 秒缓存：跑马灯与专题页常请求同一批 symbol，命中缓存直接返回，
// 避免每个客户端每分钟都对 Yahoo/新浪打满一轮请求。
const quoteCache = new Map() // symbol -> { at, quote }
export const QUOTE_TTL = LIMITS.quotes.cacheTtlMs

export async function fetchQuotes(symbols, opts = {}) {
  const wanted = symbols.slice(0, 60).map((s) => s.trim())
  const wantsNames = opts.names !== false
  const cacheKey = (s) => `${s}:${wantsNames ? 'full' : 'price'}`
  const isSina = (s) => s.startsWith('nf_')
  const miss = wanted.filter((s) => {
    const c = lruCacheGet(quoteCache, cacheKey(s))
    return !(c && Date.now() - c.at < QUOTE_TTL)
  })
  const sinaMiss = miss.filter(isSina)
  const yahooMiss = miss.filter((s) => !isSina(s))
  // 新浪国内期货：整批一次请求（hq.sinajs.cn 支持逗号多代码），再逐只落缓存。
  if (sinaMiss.length) {
    let quotes = await fetchSinaFutures(sinaMiss).catch(() => sinaMiss.map((s) => ({ symbol: s, name: null, price: null, changePct: null })))
    // 兜底：新浪挂（香港 ECS 地域阻断，整批/部分 price:null）时，仅对仍未拿到价格的
    // 品种降级东方财富延迟行情（~15 分钟延迟）。新浪可用优先（实时），不重复请求东财。
    const stillMissing = quotes.filter((q) => q?.price == null).map((q) => q.symbol)
    if (stillMissing.length) {
      const east = await fetchEastMoneyFutures(stillMissing)
      const bySymbol = new Map(east.map((q) => [q.symbol, q]))
      quotes = quotes.map((q) => (q?.price == null ? bySymbol.get(q.symbol) ?? q : q))
    }
    for (const q of quotes) {
      // 失败（price:null）不写缓存：避免把上游不可用状态固化 30s，下次请求立即重试
      if (q?.price != null) lruCacheSet(quoteCache, cacheKey(q.symbol), { at: Date.now(), quote: q }, 2000)
    }
  }
  await Promise.all(
    yahooMiss.map(async (s) => {
      const quote = await fetchQuoteOne(s, opts).catch(() => ({ symbol: s, price: null, changePct: null }))
      // 失败（price:null）不写缓存：避免把上游不可用状态固化 30s，下次请求立即重试
      if (quote?.price != null) lruCacheSet(quoteCache, cacheKey(s), { at: Date.now(), quote }, 2000)
    }),
  )
  return wanted.map((s) => lruCacheGet(quoteCache, cacheKey(s))?.quote ?? { symbol: s, price: null, changePct: null })
}

// ── 长江有色网（ccmn）现货价 ────────────────────────────────────────────────
// 现货价日更（每个工作日更新一次），与期货/股票的实时连续报价不同，不需要 60s 刷新。
// ccmn 公开 JSON 接口（未登录可用）：POST /shop/historyData/getCorpStmarketPriceList，
// 参数 marketVmid=市场ID；返回 body.priceList[]（productSortName/avgPrice/highsLowsAmount/unit/publishDate）。
// 「长江综合」市场覆盖锂/稀土/锑/战略小金属/基本金属/贵金属。
const CCMN_MARKET_VMID = '4028809232fb12120132fb4545a10001' // 长江综合
const CCMN_SPOT_TTL = 30 * 60_000 // 现货日更，30 分钟缓存足够（比实时 30s 长得多）

// 目标现货品种：productSortName 精确匹配 → 前端展示 label。按 BlueLine 战略小金属
// 主线 + 用户点名的锂/稀土挑选，避免把 100+ 条基本金属全塞进行情带。
const CCMN_SPOT_ITEMS = [
  { name: '金属锂', label: '金属锂' },
  { name: '电池级碳酸锂99.5%', label: '电池级碳酸锂' },
  { name: '动力型磷酸铁锂', label: '磷酸铁锂' },
  { name: '氧化镝', label: '氧化镝' },
  { name: '氧化钕', label: '氧化钕' },
  { name: '金属镨', label: '金属镨' },
  { name: '1#锑', label: '1#锑' },
  { name: '三氧化二锑99.8%', label: '三氧化二锑' },
  { name: '钨粉', label: '钨粉' },
  { name: '1#钴', label: '1#钴' },
  { name: '铟', label: '铟' },
  { name: '镓', label: '镓' },
  // A3 现货日频累积新增：SPOT-AL 的 ccmn 现货源（长江综合「A00铝」，
  // 23595 元/吨）；SPOT-GE 的现货源「锗」（25050 元/千克，启用商品 price 时补映射）。
  // 只影响抓取/缓存，展示仍由前端 quote 列表决定。
  { name: 'A00铝', label: 'A00铝' },
  { name: '锗', label: '锗' },
  // 货映射全扩：补入 1#铜（SPOT-CU，108065 元/吨实测），
  // 其余新映射品种（电池级碳酸锂/氧化钕/1#锑）本就在列表中。
  { name: '1#铜', label: '1#铜' },
  // 档 1 映射全扩
  // 锌/白银/黄金/钯金/工业硅（ccmn 列表实测有值 132 条，仅缺 ref 映射；0#锌/441#硅
  // 为备选口径，同 ref 双映射同日后者覆盖前者——列表序 0#锌 先于 1#锌，1#锌 胜出，确定性）。
  { name: '1#锌', label: '1#锌' },
  { name: '0#锌', label: '0#锌' },
  { name: '1#白银', label: '1#白银' },
  { name: '黄金', label: '黄金' },
  { name: '钯金', label: '钯金' },
  { name: '553#硅', label: '553#硅' },
  { name: '441#硅', label: '441#硅' },
]

// ccmn 现货品种 → 商品实体 ref 映射（A3/A4）：只有确认有现货源的品种才映射，
// 用于 spot-daily 日频累积（A3）与商品 price 基期价读取（A4.2）。每个 ref 只取一个最
// 具代表性的现货 label（商品价格裁决与进度读该序列，与前端 CommodityPane 现货图同口径）。
// 覆盖结论（首次实测 + 全扩实测ccmn长江综合135条priceList）：
//   钨粉→SPOT-W ✓（950000 元/吨）、A00铝→SPOT-AL ✓（23595 元/吨）、镓→SPOT-GA ✓（1830 元/千克）、
// 锗→SPOT-GE ✓（25050元/千克，补映射）
// 全扩（点名铜等主流品种缺现货）：
//   铜→1#铜 ✓（SPOT-CU，108065 元/吨，精确 label「1#铜」）
//   锑→1#锑 ✓（SPOT-SB，96950 元/吨）
//   锂→电池级碳酸锂 ✓（SPOT-LI，160500 元/吨，实测取「电池级碳酸锂99.5%」；金属锂 985000
//     元/吨虽亦在列但属小品种金属，碳酸锂才是锂现货通用报价基准，与 nf_LC0 期货同标的）
//   稀土→氧化钕 ✓（SPOT-REE，770000 元/吨；氧化镨/氧化钕价格几乎一致=镨钕对成交量大，
//     氧化镝 1420000 元/吨为重稀土小流通量，流动性代表取氧化钕）
// 铁矿/焦煤/原油 ccmn 无源（复核135条全无）——三大品种现货由本文件下方
//   新源接管（Mysteel 炼焦煤指数 / 生意社铁矿石基准价 / FRED WTI+Brent），见
//   COMMODITY_SPOT_SOURCES 注册表；商品 price 生成门禁已改为「spot-daily 有足够 bar」通用条件。
export const CCMN_SPOT_REF_BY_LABEL = {
  '钨粉': 'SPOT-W',
  'A00铝': 'SPOT-AL',
  '镓': 'SPOT-GA',
  '锗': 'SPOT-GE',
  '1#铜': 'SPOT-CU',
  '1#锑': 'SPOT-SB',
  '电池级碳酸锂': 'SPOT-LI',
  '氧化钕': 'SPOT-REE',
  // 档 1 映射全扩：锌/白银/黄金/钯金/铟（铟 item 早在前端列表中，
  // 仅缺映射；多晶硅刻意不映射——工业硅与多晶硅不同产品、价差 4 倍，混线造锯齿
  // 系 SPOT-LI 金属锂教训）
  // SPOT-SI 刻意不映射：spot-daily 主序列由生意社工业硅基准价独喂（有 90 日历史），
  // 若 ccmn 553#硅同喂该行会双口径混线（价差 ~0.2% 但口径纪律=SPOT-LI 教训）；
  // ccmn 553#硅/441#硅 仍在 CCMN_SPOT_ITEMS 抓取（列表展示价与预测价格锚照常命中）
  '1#锌': 'SPOT-ZN',
  '0#锌': 'SPOT-ZN',
  '1#白银': 'SPOT-AG',
  '黄金': 'SPOT-AU',
  '钯金': 'SPOT-PD',
  '铟': 'SPOT-IN',
}

/** ccmn 现货 item → 商品实体 ref（无映射返回 null）。 */
export function commodityRefForCcmnItem(item) {
  return CCMN_SPOT_REF_BY_LABEL[item?.label] ?? null
}

/** ccmn 源覆盖的全部商品 ref（失败占位用：ccmn 整源失败时这些 ref 全部标 down）。 */
export const CCMN_SPOT_REFS = [...new Set(Object.values(CCMN_SPOT_REF_BY_LABEL))]

/** 商品实体 ref → ccmn 现货 label（A4.2 基期价读取用；无映射返回 null）。 */
export function ccmnLabelForCommodityRef(ref) {
  for (const [label, r] of Object.entries(CCMN_SPOT_REF_BY_LABEL)) {
    if (r === ref) return label
  }
  return null
}

let ccmnSpotCache = { at: 0, items: [] }

/**
 * 抓取 ccmn 现货价（长江综合市场）。返回目标品种的 { name,label,price,change,unit,date }。
 * change 是涨跌额（元/吨、元/千克…），不是百分比——现货报价按绝对涨跌。日更，缓存 30 分钟。
 */
export async function fetchCcmnSpot() {
  if (ccmnSpotCache.items.length && Date.now() - ccmnSpotCache.at < CCMN_SPOT_TTL) return ccmnSpotCache.items
  try {
    const res = await fetchTimed(`https://www.ccmn.cn/shop/historyData/getCorpStmarketPriceList`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: 'https://www.ccmn.cn/cjxh.shtml',
        'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)',
      },
      body: new URLSearchParams({ marketVmid: CCMN_MARKET_VMID }).toString(),
    })
    if (!res.ok) throw new Error(`ccmn HTTP ${res.status}`)
    const data = await res.json()
    const list = data?.body?.priceList ?? []
    const wanted = new Set(CCMN_SPOT_ITEMS.map((i) => i.name))
    const items = list
      .filter((p) => wanted.has(p.productSortName))
      .map((p) => {
        const meta = CCMN_SPOT_ITEMS.find((i) => i.name === p.productSortName)
        return {
          name: p.productSortName,
          label: meta?.label ?? p.productSortName,
          price: Number.isFinite(Number(p.avgPrice)) ? Number(p.avgPrice) : null,
          change: Number.isFinite(Number(p.highsLowsAmount)) ? Number(p.highsLowsAmount) : null,
          unit: p.unit ?? null,
          date: p.publishDate ?? null,
        }
      })
    if (items.length) {
      ccmnSpotCache = { at: Date.now(), items }
    }
    return ccmnSpotCache.items
  } catch (err) {
    console.log(`[ccmn] 现货价抓取失败: ${err.message}`)
    return ccmnSpotCache.items // 失败返回旧缓存（可能为空）
  }
}

// ── 三大品种现货源（接入）──────────────────────────────────
// 焦煤→Mysteel 炼焦煤指数（SPOT-JM）、铁矿→生意社基准价（SPOT-IO）、原油→FRED（SPOT-OIL）。
// 全部实测于，URL/参数/签名以该文档为准。
// 与 ccmn 现货同路径：commodity_market spot-daily 日频累积（cron refreshCommodityMarketDaily），
// /api/spot 追加展示（不进 story 视图，防签名回传循环）。全部免费源：注意请求礼貌
// （缓存 + 失败熔断退避，Mysteel 密钥公开存在轮换风险，熔断避免轮换期锤打接口）。
const QUOTES_UA = 'Mozilla/5.0 (compatible; blueline-prototype/0.1)'
const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null)

// 失败熔断退避器：连续失败后按 1m/2m/4m/8m/16m 翻倍退避（封顶 30m），期间调用方拿到旧缓存。
function sourceBreaker(backoffBaseMs = 60_000) {
  let fails = 0
  let nextTryAt = 0
  return {
    blocked() { return fails > 0 && Date.now() < nextTryAt },
    fail(name) {
      fails++
      nextTryAt = Date.now() + Math.min(30 * 60_000, backoffBaseMs * 2 ** (fails - 1))
      console.log(`[quotes] ${name} 失败（连续第 ${fails} 次），熔断退避至 ${new Date(nextTryAt).toISOString()}`)
    },
    ok() { fails = 0; nextTryAt = 0 },
  }
}

// 现货源注册表：ref → 展示口径（label 与前端 CommodityPane COMMODITY_SPOT_REF_LABELS
// 及 pipeline.mjs COMMODITY_ANCHOR_SPOT_NAMES 同口径）。note 是前端现货图口径标注文案。
// 档 2-4 全扩
// LBMA 美元口径（PT 主源；AU/AG/PD 为 ccmn 人民币口径之外的美元第二序列，
// kind='spot-daily-usd'）+ FRED 天然气 + 生意社 7 品种 + Yahoo 期货锚（咖啡/小麦）。
export const COMMODITY_SPOT_SOURCES = {
  'SPOT-JM': { label: '低硫主焦煤', unit: '元/吨', note: 'Mysteel 炼焦煤指数（低硫主焦煤）· 日更' },
  'SPOT-IO': { label: '铁矿石(澳)', unit: '元/吨', note: '生意社基准价（澳矿 61% 湿吨）· 日更' },
  'SPOT-OIL': { label: 'WTI 现货', unit: '美元/桶', note: 'WTI Cushing 现货 · FRED · 滞后数日' },
  'SPOT-NG': { label: 'Henry Hub 现货', unit: '美元/MMBtu', note: 'Henry Hub 现货 · FRED · 滞后数日' },
  'SPOT-PT': { label: 'LBMA 铂金', unit: '美元/盎司', note: 'LBMA 铂金 PM 定价 · 日更' },
  'SPOT-AU': { label: 'LBMA 黄金', unit: '美元/盎司', note: 'LBMA 黄金 PM 定价 · 日更' },
  'SPOT-AG': { label: 'LBMA 白银', unit: '美元/盎司', note: 'LBMA 白银 · 日更' },
  'SPOT-PD': { label: 'LBMA 钯金', unit: '美元/盎司', note: 'LBMA 钯金 PM 定价 · 日更' },
  'SPOT-JT': { label: '焦炭(市场价)', unit: '元/吨', note: '生意社基准价（焦炭）· 日更' },
  'SPOT-RB': { label: '螺纹钢(市场价)', unit: '元/吨', note: '生意社基准价（螺纹钢）· 日更' },
  'SPOT-CORN': { label: '玉米(市场价)', unit: '元/吨', note: '生意社基准价（玉米）· 日更' },
  'SPOT-SOY': { label: '大豆(市场价)', unit: '元/吨', note: '生意社基准价（大豆）· 日更' },
  'SPOT-SUGAR': { label: '白糖(市场价)', unit: '元/吨', note: '生意社基准价（白糖）· 日更' },
  'SPOT-COTTON': { label: '棉花(市场价)', unit: '元/吨', note: '生意社基准价（棉花）· 日更' },
  'SPOT-SI': { label: '工业硅(市场价)', unit: '元/吨', note: '生意社基准价（工业硅）· 日更' },
  // 动力煤：生意社基准价（uk prodetail-369 Thermal Coal，实测
  // 952.75 元/吨 @，与首页「09月07日动力煤952.75元/吨」新闻一致；日更）
  'SPOT-THERMAL': { label: '动力煤(市场价)', unit: '元/吨', note: '生意社基准价（动力煤）· 日更' },
  'SPOT-COFFEE': { label: '咖啡(阿拉比卡期货)', unit: '美分/磅', note: 'ICE 阿拉比卡期货主力 · Yahoo · 日更' },
  'SPOT-WH': { label: '小麦(CBOT 期货)', unit: '美分/蒲式耳', note: 'CBOT 小麦期货主力 · Yahoo · 日更' },
}

/** ref → 现货代表 label（ccmn + 三大新源统一）：用于 commodityPseudoStory 标题等展示位。 */
export function commoditySpotLabelForRef(ref) {
  if (CCMN_SPOT_REF_BY_LABEL[ref]) return ccmnLabelForCommodityRef(ref)
  return COMMODITY_SPOT_SOURCES[ref]?.label ?? null
}

// ── ① 焦煤（SPOT-JM）：Mysteel 炼焦煤指数 LJM_DLZJM ──────────────────────────
// 纯 JSON、零登录零 cookie：sign = MD5("path" + path + "timestamp" + ts + "version1.0.0"
// + appSecret).toUpperCase()（密钥硬编码于公开前端 JS，实测复现成功）。一次返回全量
// 2090 个日频点（此后，元/吨，工作日更新、节假日沿用前值）。缓存 30 分钟。
const MYSTEEL_APP_KEY = '47EE3F12CF0C443F8FD51EFDA73AC815'
const MYSTEEL_APP_SECRET = '3BA6477330684B19AA6AF4485497B5F2'
const MYSTEEL_COKE_TTL = 30 * 60_000
const mysteelCokeBreaker = sourceBreaker()
let mysteelCokeCache = { at: 0, bars: [] }

function mysteelCokeSign(ts) {
  return createHash('md5')
    .update(`path/zs/newxpic/getDetailChart.mstimestamp${ts}version1.0.0${MYSTEEL_APP_SECRET}`, 'utf8')
    .digest('hex')
    .toUpperCase()
}

/**
 * 抓取 Mysteel 低硫主焦煤价格指数（LJM_DLZJM）。返回全量日频序列
 * [{date:'YYYY-MM-DD', value:number}]（升序）；失败返回旧缓存（可能为空）。
 */
export async function fetchMysteelCokeIndex() {
  if (mysteelCokeCache.bars.length && Date.now() - mysteelCokeCache.at < MYSTEEL_COKE_TTL) return mysteelCokeCache.bars
  if (mysteelCokeBreaker.blocked()) {
    console.log(`[quotes] mysteel 炼焦煤指数熔断中，返回旧缓存 ${mysteelCokeCache.bars.length} 点`)
    return mysteelCokeCache.bars
  }
  try {
    const ts = Date.now()
    const url = `https://index.mysteel.com/zs/newxpic/getDetailChart.ms?typeNames=${encodeURIComponent('低硫主焦煤')}&tabNames=LJM_DLZJM&catalog=&dataType=rel&callback=json&v=${ts}`
    const res = await fetchTimed(url, {
      headers: { 'User-Agent': QUOTES_UA, version: '1.0.0', appKey: MYSTEEL_APP_KEY, timestamp: String(ts), sign: mysteelCokeSign(ts) },
    })
    if (!res.ok) throw new Error(`mysteel HTTP ${res.status}`)
    const data = (await res.json())?.[0]?.data
    if (!Array.isArray(data) || !data.length) throw new Error('mysteel empty data')
    const bars = data
      .map((p) => {
        const date = String(p?.date ?? '').replace(/\//g, '-').slice(0, 10)
        const value = Number(p?.value)
        return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(value) && value > 0 ? { date, value } : null
      })
      .filter(Boolean)
      .sort((a, b) => a.date.localeCompare(b.date))
    if (bars.length) {
      mysteelCokeCache = { at: Date.now(), bars }
      mysteelCokeBreaker.ok()
    }
    return mysteelCokeCache.bars
  } catch (err) {
    mysteelCokeBreaker.fail('mysteel 炼焦煤指数')
    return mysteelCokeCache.bars
  }
}

// ── ② 生意社基准价（SPOT-IO 铁矿 + 档 3 泛化为 8 品种：焦炭/螺纹钢/玉米/
// 大豆/白糖/棉花/工业硅）────────────────────────────────────────────────────────────
// 反爬二步握手：无 cookie 访问返回 660B JS 挑战页（内嵌 HW_CHECK cookie，10 分钟有效，
// 值每次访问轮换——实测 5d8042f15bb8bf13734ee7e10e09389a、实测
// f054be8fca2931b7ebce1c39ec109f5c）；带该 cookie 重取即回全量 HTML。100ppi.com 与
// sunsirs.com（英文版）共用同一 cookie，sunsirsGet 已处理轮换重握手。
// 当日价：uk prodetail-{id}.html SSR 表格（含最近约 6 个自然日的显式日期值，周末沿用
// 值；品种 id 已实测确认）。
// 历史：sdetail-day-YYYY-MMDD.html 按日归档（一页全品种 414 行，回填脚本逐日遍历
// 一次 GET 同时喂全部 refs；归档滞后约 3 个交易日——仅历史回填用，不当日更）。
const SUNSIRS_COOKIE_TTL = 9 * 60_000 // 挑战 cookie 10 分钟有效，提前刷新
const SUNSIRS_SPOT_TTL = 30 * 60_000
let sunsirsCookie = { value: null, at: 0 }
// 握手单飞（并发化配套）：9 品种并发取价时，若各自发现 cookie 过期/被拒会同时
// 打 100ppi.com 挑战页（重复握手 = 无谓上游请求 + cookie 轮换互踩）。改单飞：同一时刻
// 至多一次握手在途，并发调用共享同一个 promise（无论成功/失败，finally 清空 in-flight，
// 下次调用重新握手）。
let sunsirsHandshakeInflight = null

async function sunsirsHandshake() {
  if (sunsirsCookie.value && Date.now() - sunsirsCookie.at < SUNSIRS_COOKIE_TTL) return sunsirsCookie.value
  if (!sunsirsHandshakeInflight) {
    sunsirsHandshakeInflight = (async () => {
      try {
        console.log('[quotes] sunsirs 握手（cookie 刷新）')
        const res = await fetchTimed('https://www.100ppi.com/', { headers: { 'User-Agent': QUOTES_UA } })
        const text = await res.text()
        const m = text.match(/var _0x2 = "([a-f0-9]{16,})"/)
        if (!m) throw new Error('sunsirs challenge cookie not found')
        sunsirsCookie = { value: m[1], at: Date.now() }
        return sunsirsCookie.value
      } finally {
        sunsirsHandshakeInflight = null
      }
    })()
  }
  return sunsirsHandshakeInflight
}

const isSunsirsChallenge = (text) => typeof text === 'string' && text.length < 2000 && text.includes('HW_CHECK')

async function sunsirsGet(url) {
  let cookie = await sunsirsHandshake()
  let res = await fetchTimed(url, { headers: { 'User-Agent': QUOTES_UA, Cookie: `HW_CHECK=${cookie}` } })
  let text = await res.text()
  if (isSunsirsChallenge(text)) {
    // cookie 被拒（值轮换）：强制重握手再试一次
    sunsirsCookie = { value: null, at: 0 }
    cookie = await sunsirsHandshake()
    res = await fetchTimed(url, { headers: { 'User-Agent': QUOTES_UA, Cookie: `HW_CHECK=${cookie}` } })
    text = await res.text()
  }
  if (!res.ok) throw new Error(`sunsirs HTTP ${res.status}`)
  return text
}

/** uk 产品页行解析：最近 N 个自然日 [{date, price}]（升序），无则 []。
 * 表格形如 <tr><td><a>Name</a></td><td>Category</td><td>707.78</td><td></td></tr>
 *  （prodetail 无锚点、sdetail-day 带 prodetail-XXX.html 锚点，两者都兼容）。 */
function parseSunsirsProductRows(html, name) {
  const out = []
  const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`<tr[^>]*>\\s*<td[^>]*>(?:<a[^>]*>)?${esc}(?:</a>)?</td>\\s*<td[^>]*>[^<]*</td>\\s*<td[^>]*>([^<]+)</td>\\s*<td[^>]*>([^<]+)</td>`, 'g')
  for (let m; (m = re.exec(html)) !== null;) {
    const price = Number(String(m[1]).replace(/,/g, ''))
    const date = String(m[2]).trim().slice(0, 10)
    if (Number.isFinite(price) && price > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date)) out.push({ date, price })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

/** 生意社品种注册表：ref → { id（uk prodetail 页 id）, name（表格行锚名）}。
 * 全部实测有当日值（探测，见调研文档）。IO 沿用接入口径。 */
export const SUNSIRS_SPOT_REFS = {
  'SPOT-IO': { id: '961', name: 'Iron ore' },
  'SPOT-JT': { id: '346', name: 'Coke' },
  'SPOT-RB': { id: '927', name: 'Rebar' },
  'SPOT-CORN': { id: '274', name: 'Corn' },
  'SPOT-SOY': { id: '769', name: 'Soybean' },
  'SPOT-SUGAR': { id: '564', name: 'White granulated sugar' },
  'SPOT-COTTON': { id: '344', name: 'Cotton Lint' },
  'SPOT-SI': { id: '238', name: 'Metal Silicon' },
  // 动力煤：uk 首页 JS 品类登记表实测 category '11' id '369' name 'Thermal Coal'
  // （array push 原文复现）；prodetail-369 近 6 日行解析通过（952.75 @）；
  // sdetail-day 按日归档（2026-0827 实测 21 万 B 含该行）——历史深回填路径畅通。
  'SPOT-THERMAL': { id: '369', name: 'Thermal Coal' },
}
const sunsirsRefCache = new Map() // ref → { at, bars }
const sunsirsRefBreakers = new Map() // ref → 独立熔断（单品种页面故障不拖累整源）
function sunsirsBreakerFor(ref) {
  if (!sunsirsRefBreakers.has(ref)) sunsirsRefBreakers.set(ref, sourceBreaker())
  return sunsirsRefBreakers.get(ref)
}

/**
 * 抓取生意社单品种基准价近期行（prodetail-{id}.html，含最近约 6 个自然日）。
 * 返回 bars [{date, price}]（升序）；失败/熔断/日预算超限返回旧缓存（可能为 []）。
 */
export async function fetchSunsirsRefSpot(ref, opts = {}) {
  const def = SUNSIRS_SPOT_REFS[ref]
  if (!def) return []
  const c = sunsirsRefCache.get(ref)
  if (c && Date.now() - c.at < SUNSIRS_SPOT_TTL) return c.bars
  const br = sunsirsBreakerFor(ref)
  if (br.blocked()) {
    console.log(`[quotes] sunsirs ${ref} 熔断中，返回旧缓存`)
    return c?.bars ?? []
  }
  if (!opts.bypassBudget && !commoditySpotBudgetOk()) {
    console.log(`[quotes] 商品现货源日预算已尽，sunsirs ${ref} 顺延（返回旧缓存）`)
    return c?.bars ?? []
  }
  try {
    const html = await sunsirsGet(`https://www.sunsirs.com/uk/prodetail-${def.id}.html`)
    noteCommoditySpotCall('sunsirs', !opts.bypassBudget)
    const bars = parseSunsirsProductRows(html, def.name)
    if (!bars.length) throw new Error(`sunsirs ${ref} row not found`)
    sunsirsRefCache.set(ref, { at: Date.now(), bars })
    br.ok()
    return bars
  } catch (err) {
    br.fail(`sunsirs ${ref}`)
    return c?.bars ?? []
  }
}

/**
 * 抓取 sunsirs 英文版按日归档（sdetail-day-YYYY-MMDD.html）全品种行。
 * 返回 [{id, name, price}]（该页全品种 414 行）；404/无行抛错（回填脚本逐日跳过容错，
 * ≥2s/页礼貌限速）。归档滞后约 3 个交易日——只作历史回填，不当日更。不计日预算
 * （一次性手动回填，台账照常计数）。
 */
export async function fetchSunsirsDayArchive(dayStr, opts = {}) {
  const mmdd = String(dayStr).slice(5).replace('-', '')
  const html = await sunsirsGet(`https://www.sunsirs.com/uk/sdetail-day-${String(dayStr).slice(0, 4)}-${mmdd}.html`)
  noteCommoditySpotCall('sunsirs', !opts.bypassBudget)
  const rows = []
  const re = /<tr[^>]*>\s*<td[^>]*><a[^>]*href="prodetail-(\d+)\.html"[^>]*>([^<]+)<\/a><\/td>\s*<td[^>]*>[^<]*<\/td>\s*<td[^>]*>([^<]+)<\/td>/g
  for (let m; (m = re.exec(html)) !== null;) {
    const price = Number(String(m[3]).replace(/,/g, ''))
    if (Number.isFinite(price) && price > 0) rows.push({ id: m[1], name: m[2], price })
  }
  return rows
}

// ── ③ 原油（SPOT-OIL）：FRED fredgraph.csv（WTI Cushing 主序列 + Brent 第二序列）──
// 免 key 免注册，CSV 端点完全开放（HTML 页面对爬虫 403 不影响 CSV）。日频回溯 1986。
// 诚实口径：EIA 现货价按周发布逐日值，滞后约 4 个工作日（实测拉取最新到
// 08-18）——展示层标注「滞后数日」，严禁混入新浪期货当日价（口径污染）。
// 缓存 24h：日更且滞后 4 天，高频重拉无信息量。
const FRED_OIL_TTL = 24 * 3600_000
const fredOilBreaker = sourceBreaker(5 * 60_000)
let fredOilCache = { at: 0, wti: [], brent: [] }

function parseFredCsv(text) {
  const bars = []
  for (const line of String(text ?? '').split('\n')) {
    const [date, v] = line.split(',')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) continue
    const value = Number(v)
    if (!Number.isFinite(value) || value <= 0) continue // '.' 缺失值
    bars.push({ date: String(date).trim(), value })
  }
  return bars.sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * 抓取 FRED 原油现货日频序列。返回 { wti: bars, brent: bars }（DCOILWTICO / DCOILBRENTEU，
 * 美元/桶，升序）；失败返回旧缓存（可能为空）。
 *
 * 台账口径（修正，data-pipeline单发现「原油零计数」）：本函数此前**完全
 * 不写商品现货台账**——当日台账里 NG 有 `fred-ng:1`、原油却零计数（审计盲区，见
 * scripts/audit-source-fallback-stats.mjs 对 SPOT-OIL 的 evidence 说明）。现按上游**真实
 * HTTP 请求**逐序列计数（`fred-oil`），与 LBMA 四序列计 4 次同款口径：一次完整抓取成功
 * = 2 次（WTI + Brent 各 1；单序列失败只计成功的那一条），走既有的 noteCommoditySpotCall，
 * 不新造计数器、不新增上游请求。
 * ⚠ 本函数当前**没有**日预算闸（与同源的 fetchFredNatGasSpot / fetchLbmaPreciousMetals
 * 不同：那两者有 `commoditySpotBudgetOk()` 前置早退）。本次只补「如实计数」，**不给原油
 * 补闸**——补闸属闸口径变更（会改变预算耗尽时的抓取行为），本次不补；期间 oil 的调用
 * 会计入共享 `gated` 计数（如实反映上游调用量），但不会被该
 * 闸拦下。opts.bypassBudget 与其它源同义（一次性回填不占闸，台账照常计数）。
 */
export async function fetchFredOilSpot(opts = {}) {
  if ((fredOilCache.wti.length || fredOilCache.brent.length) && Date.now() - fredOilCache.at < FRED_OIL_TTL) return fredOilCache
  if (fredOilBreaker.blocked()) {
    console.log(`[quotes] fred 原油熔断中，返回旧缓存（wti ${fredOilCache.wti.length} / brent ${fredOilCache.brent.length}）`)
    return fredOilCache
  }
  // 双序列各自容错（C6）：Promise.all 全有全无——单序列 HTTP 失败会抛错
  // 拖死另一序列（WTI 失败 → 原油整行消失）。allSettled 后各自收编：成功序列更新，
  // 失败序列保留旧缓存（无旧缓存则为空）；仅两序列全失败才计熔断。
  const fetchSeries = async (seriesId) => {
    const res = await fetchTimed(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}`, { headers: { 'User-Agent': QUOTES_UA } })
    if (!res.ok) throw new Error(`fred ${seriesId} HTTP ${res.status}`)
    // 计数点与 LBMA 一致：HTTP 200 之后、取正文之前（真发生了一次上游请求就记一笔；
    // 解析失败的请求同样是已消耗的上游调用，与 lbma/fred-ng 的记账位置保持同口径）。
    noteCommoditySpotCall('fred-oil', !opts.bypassBudget)
    return parseFredCsv(await res.text())
  }
  try {
    const [wtiRes, brentRes] = await Promise.allSettled([fetchSeries('DCOILWTICO'), fetchSeries('DCOILBRENTEU')])
    if (wtiRes.status === 'rejected') console.log(`[quotes] fred WTI 抓取失败（Brent 不受影响）: ${wtiRes.reason?.message}`)
    if (brentRes.status === 'rejected') console.log(`[quotes] fred Brent 抓取失败（WTI 不受影响）: ${brentRes.reason?.message}`)
    const wti = wtiRes.status === 'fulfilled' ? wtiRes.value : fredOilCache.wti
    const brent = brentRes.status === 'fulfilled' ? brentRes.value : fredOilCache.brent
    if (wtiRes.status === 'rejected' && brentRes.status === 'rejected') {
      fredOilBreaker.fail('fred 原油')
      return fredOilCache
    }
    fredOilCache = { at: Date.now(), wti, brent }
    fredOilBreaker.ok()
    return fredOilCache
  } catch (err) {
    fredOilBreaker.fail('fred 原油')
    return fredOilCache
  }
}

// ── ③b 天然气（SPOT-NG）：FRED DHHNGSP（Henry Hub 现货，美元/MMBtu，1997 起日频）──
// 原油 FRED 同构（档2）：免 key CSV、EIA 周批发布（滞后约 1 周）、24h 缓存。
const FRED_NG_TTL = 24 * 3600_000
const fredNgBreaker = sourceBreaker(5 * 60_000)
let fredNgCache = { at: 0, bars: [] }

/**
 * 抓取 FRED Henry Hub 天然气现货日频序列。返回 [{date, price}]（美元/MMBtu，升序）；
 * 失败/熔断/日预算超限返回旧缓存（可能为 []）。
 */
export async function fetchFredNatGasSpot(opts = {}) {
  if (fredNgCache.bars.length && Date.now() - fredNgCache.at < FRED_NG_TTL) return fredNgCache.bars
  if (fredNgBreaker.blocked()) {
    console.log(`[quotes] fred 天然气熔断中，返回旧缓存 ${fredNgCache.bars.length} 点`)
    return fredNgCache.bars
  }
  if (!opts.bypassBudget && !commoditySpotBudgetOk()) {
    console.log('[quotes] 商品现货源日预算已尽，fred 天然气顺延（返回旧缓存）')
    return fredNgCache.bars
  }
  try {
    const res = await fetchTimed('https://fred.stlouisfed.org/graph/fredgraph.csv?id=DHHNGSP', { headers: { 'User-Agent': QUOTES_UA } })
    if (!res.ok) throw new Error(`fred DHHNGSP HTTP ${res.status}`)
    noteCommoditySpotCall('fred-ng', !opts.bypassBudget)
    const bars = parseFredCsv(await res.text())
    if (!bars.length) throw new Error('fred DHHNGSP empty')
    fredNgCache = { at: Date.now(), bars }
    fredNgBreaker.ok()
  } catch (err) {
    fredNgBreaker.fail('fred 天然气')
  }
  return fredNgCache.bars
}

// ── ③c 贵金属（SPOT-AU/AG/PT/PD 国际美元口径）：LBMA 公开 JSON 免 key（
// 档 2）——gold_pm/silver/platinum_pm/palladium_pm 四文件，v=[USD,GBP,EUR] 首位美元；
// 黄金 1968 起、其余数十年日频（文件 0.5-0.9MB/个，日更一次）。铂金（SPOT-PT）以此为
// 唯一现货源（ccmn 无铂金）；AU/AG/PD 为 ccmn 人民币口径之外的美元第二序列
// （kind='spot-daily-usd'）。EODHD 已付费外汇现货（XAUUSD.FOREX 等）作 SLA 兜底。
const LBMA_SERIES = {
  gold: 'https://prices.lbma.org.uk/json/gold_pm.json',
  silver: 'https://prices.lbma.org.uk/json/silver.json',
  platinum: 'https://prices.lbma.org.uk/json/platinum_pm.json',
  palladium: 'https://prices.lbma.org.uk/json/palladium_pm.json',
}
const LBMA_TTL = 24 * 3600_000
const lbmaBreaker = sourceBreaker(5 * 60_000)
let lbmaCache = { at: 0, bars: {} } // { gold/silver/platinum/palladium: bars }

function parseLbmaJson(text) {
  let arr
  try { arr = JSON.parse(text) } catch { return [] }
  if (!Array.isArray(arr)) return []
  const bars = []
  for (const p of arr) {
    const date = String(p?.d ?? '').slice(0, 10)
    const usd = Number(p?.v?.[0])
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(usd) && usd > 0) bars.push({ date, price: usd })
  }
  return bars.sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * 抓取 LBMA 四贵金属日频序列。返回 { gold, silver, platinum, palladium } 各为
 * [{date, price}]（美元/盎司，升序）；单序列失败保留旧缓存（同 fred 双序列口径），
 * 全失败计熔断。失败/熔断/日预算超限返回旧缓存（可能为空对象）。
 */
export async function fetchLbmaPreciousMetals(opts = {}) {
  if (Object.keys(lbmaCache.bars).length && Date.now() - lbmaCache.at < LBMA_TTL) return lbmaCache.bars
  if (lbmaBreaker.blocked()) {
    console.log('[quotes] lbma 贵金属熔断中，返回旧缓存')
    return lbmaCache.bars
  }
  if (!opts.bypassBudget && !commoditySpotBudgetOk()) {
    console.log('[quotes] 商品现货源日预算已尽，lbma 顺延（返回旧缓存）')
    return lbmaCache.bars
  }
  const out = {}
  let failures = 0
  await Promise.all(Object.entries(LBMA_SERIES).map(async ([k, url]) => {
    try {
      const res = await fetchTimed(url, { headers: { 'User-Agent': QUOTES_UA } }, 30_000)
      if (!res.ok) throw new Error(`lbma ${k} HTTP ${res.status}`)
      noteCommoditySpotCall('lbma', !opts.bypassBudget)
      const bars = parseLbmaJson(await res.text())
      if (bars.length) out[k] = bars
    } catch (err) {
      failures++
      console.log(`[quotes] lbma ${k} 抓取失败: ${err.message}`)
    }
  }))
  if (Object.keys(out).length) {
    lbmaCache = { at: Date.now(), bars: { ...lbmaCache.bars, ...out } }
    lbmaBreaker.ok()
  } else if (failures >= Object.keys(LBMA_SERIES).length) {
    lbmaBreaker.fail('lbma 贵金属')
  }
  return lbmaCache.bars
}

/** LBMA 熔断/无数据时的 EODHD 外汇现货兜底（已付费订阅，近 16 日窗口取最近收盘）。
 *  返回 { date, price } | null；EODHD 无 key/失败返回 null（该 ref 转 source_down 占位）。 */
async function fetchEodPreciousFallback(symbol) {
  if (!EODHD_KEY) return null
  try {
    const r = await fetchEodSnapshot(symbol)
    if (r?.ok && r.bars?.length) {
      const last = r.bars.at(-1)
      return { date: last.date, price: last.close }
    }
  } catch (err) {
    console.log(`[quotes] eodhd 贵金属兜底失败（${symbol}）: ${err.message}`)
  }
  return null
}

// ── ④ 咖啡/小麦期货锚（SPOT-COFFEE/SPOT-WH）：Yahoo chart v8（档4）──
// 这两个品种全宇宙无免费日频现货（生意社 uk 归档无小麦/咖啡行、新浪国内期货无对应
// 主力），用国际期货主力近似的唯一可靠免费日频；咖啡故事锚定口径本就是「阿拉比卡
// 期货」，KC=F 即正确口径。期货口径在展示层诚实标注（note）。range=5d 取尾部落
// spot-daily（merge 幂等，周末缺口自愈）；5 年深历史回填走 fetchYahooChart5y。
const YAHOO_COMMODITY_FUTURES = [
  { ref: 'SPOT-COFFEE', symbol: 'KC=F' },
  { ref: 'SPOT-WH', symbol: 'ZW=F' },
]
const YAHOO_FUTURES_TTL = 30 * 60_000
const yahooFuturesCache = new Map() // symbol → { at, bars }
const yahooFuturesBreakers = new Map() // symbol → 独立熔断
function yahooFuturesBreakerFor(symbol) {
  if (!yahooFuturesBreakers.has(symbol)) yahooFuturesBreakers.set(symbol, sourceBreaker())
  return yahooFuturesBreakers.get(symbol)
}

/**
 * 抓取咖啡/小麦国际期货主力近 5 日 bar。返回 SpotItem 形状数组
 * （ref/source/note/bars 齐备，供 fetchCommoditySpotExtras 直接拼接）；单只失败/
 * 熔断/日预算超限返回旧缓存，全空时推 source_down 占位。
 */
export async function fetchYahooCommodityFutures(opts = {}) {
  const out = []
  for (const { ref, symbol } of YAHOO_COMMODITY_FUTURES) {
    const meta = COMMODITY_SPOT_SOURCES[ref]
    const c = yahooFuturesCache.get(symbol)
    const pushItem = (bars) => {
      if (bars && bars.length > 1) {
        const last = bars.at(-1)
        const prev = bars.at(-2)
        out.push({
          name: meta.label, label: meta.label,
          price: last.price, change: round2(last.price - prev.price),
          unit: meta.unit, date: last.date,
          bars: bars.slice(-5),
          ref, source: 'Yahoo', note: meta.note,
        })
      } else {
        out.push({ ref, error: 'source_down', source: 'Yahoo', note: meta.note })
      }
    }
    if (c && Date.now() - c.at < YAHOO_FUTURES_TTL) { pushItem(c.bars); continue }
    const br = yahooFuturesBreakerFor(symbol)
    if (br.blocked()) {
      console.log(`[quotes] yahoo ${symbol} 熔断中，返回旧缓存`)
      pushItem(c?.bars)
      continue
    }
    if (!opts.bypassBudget && !commoditySpotBudgetOk()) {
      console.log(`[quotes] 商品现货源日预算已尽，yahoo ${symbol} 顺延（返回旧缓存）`)
      pushItem(c?.bars)
      continue
    }
    try {
      const res = await fetchTimed(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`,
        { headers: { 'User-Agent': YAHOO_UA } },
      )
      if (!res.ok) throw new Error(`yahoo ${symbol} HTTP ${res.status}`)
      noteCommoditySpotCall('yahoo-futures', !opts.bypassBudget)
      const result = (await res.json())?.chart?.result?.[0]
      const ts = result?.timestamp ?? []
      const q = result?.indicators?.quote?.[0] ?? {}
      const bars = []
      for (let i = 0; i < ts.length; i++) {
        const close = Number(q.close?.[i])
        const date = ts[i] ? new Date(ts[i] * 1000).toISOString().slice(0, 10) : ''
        if (Number.isFinite(close) && close > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date)) bars.push({ date, price: close })
      }
      if (!bars.length) throw new Error(`yahoo ${symbol} no bars`)
      yahooFuturesCache.set(symbol, { at: Date.now(), bars })
      br.ok()
      pushItem(bars)
    } catch (err) {
      br.fail(`yahoo ${symbol}`)
      pushItem(c?.bars)
    }
  }
  return out
}

/**
 * 有界并发池（礼貌节流用，实施：/api/spot冷启并发化）。
 * **硬上限**来自调用方传入的 limit（旋钮在 limits.mjs，生意社默认 3、封顶 4）——
 * 本项目禁止无上限 `Promise.all` 全放：这几个源是免费公开端点/爬取页，一次性全放
 * 会被反爬/限流（生意社还有二步握手 cookie）。
 * 语义与串行等价：结果按**入参下标**回填（顺序与串行逐项一致），单个任务抛错也由
 * 调用方各自的 try/catch 收编（本函数不吞错、不改变失败语义）。
 */
async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length)
  const width = Math.max(1, Math.min(limit, items.length))
  let next = 0
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (;;) {
        const i = next++
        if (i >= items.length) return
        out[i] = await fn(items[i], i)
      }
    }),
  )
  return out
}

/**
 * 三大品种新现货源最新值（/api/spot 追加展示 + cron spot-daily 累积共用）。
 * 每个源独立缓存/熔断，单源失败只缺席该项、不拖累其余。返回 SpotItem 形状数组
 * （附 ref/source/note 字段；铁矿石额外带 bars=最近 6 日）。
 * 失败占位（C4）：源熔断/失败且无旧缓存时不再静默缺席，改推
 * { ref, error:'source_down', source, note } 占位项——/api/spot 拆出为 down 数组，
 * 前端渲染「数据源暂时故障」；cron spot-daily 累积按 date/price 缺失跳过（无影响）。
 */
export async function fetchCommoditySpotExtras() {
  const items = []
  const jmBars = await fetchMysteelCokeIndex()
  if (jmBars.length > 1) {
    const last = jmBars.at(-1)
    const prev = jmBars.at(-2)
    const meta = COMMODITY_SPOT_SOURCES['SPOT-JM']
    items.push({
      name: meta.label, label: meta.label,
      price: last.value, change: round2(last.value - prev.value),
      unit: meta.unit, date: last.date,
      // 尾部 5 点供 cron spot-daily 合并（覆盖服务重启漏采的短缺口；历史回填由脚本做）
      bars: jmBars.slice(-5).map((b) => ({ date: b.date, price: b.value })),
      ref: 'SPOT-JM', source: 'Mysteel', note: meta.note,
    })
  } else if (jmBars.length === 0) {
    items.push({ ref: 'SPOT-JM', error: 'source_down', source: 'Mysteel', note: COMMODITY_SPOT_SOURCES['SPOT-JM'].note })
  }
  // 生意社组（IO + 档 3 七品种）：逐品种独立缓存/熔断，单品种失败只缺席该项。
  // 并发化：9 品种串行冷启实测合计 9590ms（708–3042ms/品种），
  // 是 /api/spot 冷启 17.8s 的最大单项。改**有界并发**（上限 LIMITS.commoditySpot.
  // sunsirsConcurrency，默认 3、旋钮层封顶 4——禁止全放 9 并发），握手由 sunsirsHandshake
  // 单飞收口。结果按 SUNSIRS_SPOT_REFS 的键序回填 ⇒ 与串行版逐项同序、同字段、同 down 语义。
  const sunsirsRefs = Object.keys(SUNSIRS_SPOT_REFS)
  const sunsirsBars = await mapWithLimit(sunsirsRefs, LIMITS.commoditySpot.sunsirsConcurrency, (ref) => fetchSunsirsRefSpot(ref))
  for (const [i, ref] of sunsirsRefs.entries()) {
    const bars = sunsirsBars[i] ?? []
    const meta = COMMODITY_SPOT_SOURCES[ref]
    if (bars.length > 1) {
      const last = bars.at(-1)
      const prev = bars.at(-2)
      items.push({
        name: meta.label, label: meta.label,
        price: last.price, change: round2(last.price - prev.price),
        unit: meta.unit, date: last.date,
        bars: bars.slice(-5),
        ref, source: '生意社', note: meta.note,
      })
    } else {
      items.push({ ref, error: 'source_down', source: '生意社', note: meta.note })
    }
  }
  const oil = await fetchFredOilSpot()
  if (oil.wti.length > 1) {
    const last = oil.wti.at(-1)
    const prev = oil.wti.at(-2)
    const meta = COMMODITY_SPOT_SOURCES['SPOT-OIL']
    items.push({
      name: meta.label, label: meta.label,
      price: last.value, change: round2(last.value - prev.value),
      unit: meta.unit, date: last.date,
      bars: oil.wti.slice(-5).map((b) => ({ date: b.date, price: b.value })),
      ref: 'SPOT-OIL', source: 'FRED', note: meta.note,
    })
  } else if (oil.wti.length === 0) {
    items.push({ ref: 'SPOT-OIL', error: 'source_down', source: 'FRED', note: COMMODITY_SPOT_SOURCES['SPOT-OIL'].note })
  }

  // 天然气（FRED DHHNGSP，档 2；parseFredCsv 产出 {date, value}，与原油同款转换）
  const ng = await fetchFredNatGasSpot()
  if (ng.length > 1) {
    const last = ng.at(-1)
    const prev = ng.at(-2)
    const meta = COMMODITY_SPOT_SOURCES['SPOT-NG']
    items.push({
      name: meta.label, label: meta.label,
      price: last.value, change: round2(last.value - prev.value),
      unit: meta.unit, date: last.date,
      bars: ng.slice(-5).map((b) => ({ date: b.date, price: b.value })),
      ref: 'SPOT-NG', source: 'FRED', note: meta.note,
    })
  } else if (ng.length === 0) {
    items.push({ ref: 'SPOT-NG', error: 'source_down', source: 'FRED', note: COMMODITY_SPOT_SOURCES['SPOT-NG'].note })
  }

  // 贵金属 LBMA（档 2）：PT 主源走 spot-daily；AU/AG/PD 美元第二序列走 spot-daily-usd
  // （ccmn 人民币口径为主展示，LBMA 作美元口径历史/兜底）。LBMA 无数据时用 EODHD
  // 外汇现货兜底（已付费订阅）；兜底也无 → down 占位（AU/AG/PD 的 ccmn 项仍在，
  // 展示不受影响，PT 显示「数据源暂时故障」）。
  const lbma = await fetchLbmaPreciousMetals()
  const LBMA_REFS = [['SPOT-PT', 'platinum'], ['SPOT-AU', 'gold'], ['SPOT-AG', 'silver'], ['SPOT-PD', 'palladium']]
  const EOD_PRECIOUS = { 'SPOT-PT': 'XPTUSD.FOREX', 'SPOT-AU': 'XAUUSD.FOREX', 'SPOT-AG': 'XAGUSD.FOREX', 'SPOT-PD': 'XPDUSD.FOREX' }
  for (const [ref, key] of LBMA_REFS) {
    const bars = lbma[key] ?? []
    const meta = COMMODITY_SPOT_SOURCES[ref]
    if (bars.length > 1) {
      const last = bars.at(-1)
      const prev = bars.at(-2)
      items.push({
        name: meta.label, label: meta.label,
        price: last.price, change: round2(last.price - prev.price),
        unit: meta.unit, date: last.date,
        bars: bars.slice(-10),
        ref, source: 'LBMA', note: meta.note,
        kind: ref === 'SPOT-PT' ? 'spot-daily' : 'spot-daily-usd', // 美元第二序列（pipeline cron 按 kind 落库）
      })
    } else {
      const fb = await fetchEodPreciousFallback(EOD_PRECIOUS[ref])
      if (fb) {
        items.push({
          name: meta.label, label: meta.label,
          price: fb.price, change: null, unit: meta.unit, date: fb.date,
          bars: [fb],
          ref, source: 'EODHD', note: `${meta.note}（EODHD 兜底）`,
          kind: ref === 'SPOT-PT' ? 'spot-daily' : 'spot-daily-usd',
        })
      } else {
        items.push({ ref, error: 'source_down', source: 'LBMA', note: meta.note })
      }
    }
  }

  // 咖啡/小麦期货锚（档 4）：内部已按 symbol 独立缓存/熔断
  items.push(...(await fetchYahooCommodityFutures()))

  return items
}

// ── 宏观指数条────────────────────────────────────
// 终端顶部常驻 8 指数：一次批量 Yahoo chart v8（免费无 key），独立 60s 进程缓存
// （任务口径；不与 fetchQuotes 的 30s quoteCache 混用——指数条是常驻组件高频轮询，
// 60s 够新且避免与跑马灯缓存互相污染）。
// 符号实测（query1.finance.yahoo.com chart v8）：
//   任务口径列出的 ^SSE / ^CSI300 无效——^SSE 返回与上证无关的陈旧序列（110.33，
//   2015 年时间戳）、^CSI300 直接 404。上证真实符号 000001.SS（3912.52，SSE Composite
//   Index）、沪深300 真实符号 000300.SS（4590.79，CSI 300 Index）。其余 ^HSI/^IXIC/
//   ^DJI/^GSPC/DX-Y.NYB/CNH=X 全部实测有价。
// 名字用注册表固定 label：指数无歧义，省 8 次 yahooShortName 搜索请求。
export const INDEX_QUOTES = [
  { symbol: '^HSI', label: '恒指' },
  { symbol: '000001.SS', label: '上证' },
  { symbol: '000300.SS', label: '沪深300' },
  { symbol: '^IXIC', label: '纳指' },
  { symbol: '^DJI', label: '道指' },
  { symbol: '^GSPC', label: '标普' },
  { symbol: 'DX-Y.NYB', label: '美元指数' },
  { symbol: 'CNH=X', label: '离岸人民币' },
]
export const INDEX_QUOTES_TTL_MS = 60_000
let indexQuotesCache = { at: 0, quotes: [] }

/**
 * 批量拉取宏观指数行情。返回 INDEX_QUOTES 顺序的
 * [{symbol,name,price,changePct,currency,asof}]；单只失败 price:null 不拖整批
 * （与 fetchQuotes 同款降级）。全空不写缓存（上游整体不可用下次重试自愈）。
 */
export async function fetchIndexQuotes() {
  if (indexQuotesCache.quotes.length && Date.now() - indexQuotesCache.at < INDEX_QUOTES_TTL_MS) {
    return indexQuotesCache.quotes
  }
  const quotes = await Promise.all(
    INDEX_QUOTES.map(async (it) => {
      const q = await fetchQuoteOne(it.symbol, { names: false }).catch(() => null)
      return {
        symbol: it.symbol,
        name: q?.name ?? it.label,
        price: q?.price ?? null,
        changePct: q?.changePct ?? null,
        currency: q?.currency ?? null,
        asof: q?.time ? new Date(q.time * 1000).toISOString() : null,
      }
    }),
  )
  if (quotes.some((q) => q.price != null)) indexQuotesCache = { at: Date.now(), quotes }
  return indexQuotesCache.quotes
}

// ── 商品价格变因对齐（data-pipeline A单，零LLM，零新列）────────────
// 目标：给 spot-daily 的每根 bar 附「该日 ±2 天内与该商品相关的事件标题」，让模型能回答
// 「这个价格变化为什么发生」（库存/政策/天气/发运）。相关性判定只用现有字段，两条证据：
//   ① 标题证据（强）：registry 派生的品名/别名命中（commodityTitleEvidence，与 linkVerdict
//      同口径的 ≥3 字符词边界），先过 isNegativeHit 负向词（金牌/可乐等成簇噪音）；
//   ② 商品族标签（弱）：事件带 taxonomy 的大宗商品叶子标签（markets.resources / energy /
//      fuels / agriculture.commodities，取自 TAG_GROUPS 的 markets/energy/agriculture 三组）。
// 排序：证据强度（title 先于 tag）→ |日期差| 升序 → major=1 优先 → 日期/id 兜底。
// 为什么把证据强度放第一键（偏离任务书字面的「日期差升序、major 优先」单键排序）：实测
// 商品族标签事件 2859 条 ≈ 全库 24%，纯按日期差排会被当日泛大宗新闻淹没——SPOT-THERMAL
// @的严格日期差前 3 全是油/铜标题且当日无一条煤标题。分层后强证据恒占前排，
// 弱证据只作补充；同层内仍是「日期差升序 + major 优先」。
// 每 bar 上限 3 条；零匹配的 bar 不附字段（响应形状零变化）。写入方零副作用：本函数只读库。
export const COMMODITY_CONTEXT_FAMILY_TAGS = new Set([
  'markets.resources', 'energy', 'fuels', 'agriculture.commodities',
])
const CONTEXT_DAY_MS = 86_400_000
const CONTEXT_WINDOW_DAYS = 2
const CONTEXT_MAX_CANDIDATES = 3
const ymdShift = (ymd, n) => new Date(+new Date(`${ymd}T00:00:00Z`) + n * CONTEXT_DAY_MS).toISOString().slice(0, 10)
const ymdOf = (v) => {
  const s = String(v ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null
}

/**
 * 给商品日频 bars 逐根附 `contextCandidates`（该日 ±2 天内相关事件，上限 3 条）。
 * 纯读：不写库、不改入参（无命中时原样返回入参引用，调用方可用 === 判断零变化）。
 * @param {import('node:sqlite').DatabaseSync} db 规范化库（只读使用）
 * @param {string} ref 商品 ref（如 'SPOT-THERMAL'；须在 COMMODITIES 注册表内才有别名词）
 * @param {{date?: string}[]} bars spot-daily bars（[{date:'YYYY-MM-DD', price}]）
 * @returns {{date?: string, price?: number, contextCandidates?: {id:string,date:string,title:string,major:boolean,via:'title'|'tag'}[]}[]}
 */
export function attachSpotContextCandidates(db, ref, bars, opts = {}) {
  const windowDays = opts.windowDays ?? CONTEXT_WINDOW_DAYS
  const maxCandidates = opts.maxCandidates ?? CONTEXT_MAX_CANDIDATES
  if (!db || !ref || !Array.isArray(bars) || !bars.length) return bars
  const days = bars.map((b) => ymdOf(b?.date)).filter(Boolean).sort()
  if (!days.length) return bars
  // 事件 date 列全是 ISO 前缀（实测 100% YYYY-MM-DD 开头，含 T/空格后缀），字符串比较即日期比较；
  // 上界用「末日+1」开区间，避开同日带时间后缀（' T09:00:00Z' > ' '）的漏取。
  const from = ymdShift(days[0], -windowDays)
  const until = ymdShift(days[days.length - 1], windowDays + 1)
  let rows
  try {
    rows = db.prepare(`
      SELECT e.id, e.date, e.title, e.major, GROUP_CONCAT(t.tag) AS tags
      FROM events e
      LEFT JOIN event_subject_tags t ON t.event_id = e.id
      WHERE e.date >= ? AND e.date < ?
      GROUP BY e.id
    `).all(from, until)
  } catch {
    return bars // 库结构异常（未迁移库）不阻塞行情端点
  }
  const byDay = new Map()
  for (const r of rows) {
    const day = ymdOf(r?.date)
    const title = String(r?.title ?? '')
    if (!day || !title) continue
    if (isNegativeHit(ref, title)) continue
    const tags = String(r?.tags ?? '').split(',').filter(Boolean)
    const via = commodityTitleEvidence(ref, title)
      ? 'title'
      : (tags.some((t) => COMMODITY_CONTEXT_FAMILY_TAGS.has(t)) ? 'tag' : null)
    if (!via) continue
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day).push({ id: r.id, date: day, title, major: !!r.major, via })
  }
  if (!byDay.size) return bars
  let changed = false
  const out = bars.map((bar) => {
    const day = ymdOf(bar?.date)
    if (!day) return bar
    const cands = []
    for (let i = -windowDays; i <= windowDays; i++) {
      for (const c of byDay.get(ymdShift(day, i)) ?? []) cands.push({ c, dayDiff: Math.abs(i) })
    }
    if (!cands.length) return bar
    cands.sort((a, b) => (
      (a.c.via === b.c.via ? 0 : a.c.via === 'title' ? -1 : 1)
      || a.dayDiff - b.dayDiff
      || Number(b.c.major) - Number(a.c.major)
      || a.c.date.localeCompare(b.c.date)
      || String(a.c.id).localeCompare(String(b.c.id))
    ))
    changed = true
    return { ...bar, contextCandidates: cands.slice(0, maxCandidates).map((x) => x.c) }
  })
  return changed ? out : bars
}

// 商品现货第二序列字典（原在 server/index.mjs，A 单②搬来本模块——它描述的是
// commodity_market 的序列口径，与 spot 源注册表同域；搬移后 buildSpotDailyDoc 可直接单测）：
// ref → [commodity_market kind, 展示名]。OIL brent；档 2 扩展
// AU/AG/PD 的 LBMA 美元口径（kind='spot-daily-usd'）。
export const AUX_SPOT_SERIES = {
  'SPOT-OIL': ['spot-daily-brent', 'Brent 现货'],
  'SPOT-AU': ['spot-daily-usd', 'LBMA 黄金'],
  'SPOT-AG': ['spot-daily-usd', 'LBMA 白银'],
  'SPOT-PD': ['spot-daily-usd', 'LBMA 钯金'],
}

/**
 * /api/spot/daily 单 ref 文档组装（A单从index.mjs端点抽出，便于单测）：
 * 主序列 spot-daily + 可选 aux 第二序列 + registry spec（品种语义注记）+ 逐 bar 变因候选。
 * 返回 null 表示主/辅序列都无数据（端点跳过该 ref）。只读。
 * opts.withContext=false 可关掉 contextCandidates（端点 ?context=0 透传，图表消费方省流量）。
 */
export function buildSpotDailyDoc(db, ref, opts = {}) {
  const { auxSeries = AUX_SPOT_SERIES, withContext = true } = opts
  const payload = readCommodityMarket(db, ref, 'spot-daily', null)
  const [auxKind, auxName] = auxSeries[ref] ?? []
  const aux = auxKind ? readCommodityMarket(db, ref, auxKind, null) : null
  if (!payload && !aux) return null
  const spec = commodityEntryFor(ref)?.spec ?? null
  const withCands = (doc) => {
    if (!withContext || !doc?.bars?.length) return doc
    const bars = attachSpotContextCandidates(db, ref, doc.bars)
    return bars === doc.bars ? doc : { ...doc, bars }
  }
  const main = withCands(payload)
  const auxDoc = withCands(aux)
  return {
    ...(main ?? { bars: [] }),
    ...(auxDoc ? { aux: { name: auxName, bars: auxDoc.bars ?? [] } } : {}),
    ...(spec ? { spec } : {}),
  }
}
