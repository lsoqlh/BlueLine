// 新闻检索层（从 index.mjs 拆出）：GDELT / Google News RSS（带熔断）/ Bing News RSS /
// mediastack 抓取、回填窗口检索与磁盘缓存、头条聚合、RSS/Atom/arXiv 解析、交易所公告和 SEC EDGAR。
//
// 本模块位于 LLM 与结构化层之前：只负责把原始文章/信号拉回来、去重、排序，不调用 LLM，
// 也不 import index / structuring / cron / router，避免循环依赖。
import { loadEnv } from '../../shared/env.mjs'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  compactText, DAY_MS, fmtDay, usableImage,
} from '../process/util.mjs'
import {
  mediastackUsed, bumpMediastackUsed,
  MS_DAILY_SOFT_CAP, MS_REALTIME_ENABLED, MS_BACKFILL_ENABLED, MS_HEADLINES_ENABLED,
  MS_FOCUS_ENABLED, MS_IMAGE_BACKFILL_ENABLED, MS_HEADLINES_CACHE_MS, MS_REQUEST_CACHE_MS,
  msDay, msUnderSoftCap, rollMsDayToDate,
  msRequestCache, msRequestCacheHits, bumpMsRequestCacheHits,
  saveUsageMeters, recordMediastackUsage, meterToday,
} from '../../shared/metering.mjs'
import { LIMITS } from '../../shared/limits.mjs'
import { guardedNetworkFetch } from '../../shared/outbound-guard.mjs'
import { resolveGoogleNewsUrl, resolveBingNewsUrl, decodeEntities } from './quotes.mjs'
import { fetchEodNews } from './eodhd.mjs'
import { COMMODITY_REGIONS, GEO_REGIONS } from '../process/taxonomy.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const RETRIEVAL_UA = 'Mozilla/5.0 (compatible; blueline-prototype/0.1)'

loadEnv()

// mediastack (paid news API, ~quota-limited): supplements Google News RSS with
// real article URLs (no google redirect wrapper) and cover images. Env var is
// named access_key per the provider's docs.
const MEDIASTACK_KEY = process.env.MEDIASTACK_ACCESS_KEY ?? process.env.access_key ?? ''

// ── 垃圾域黑名单（AI灌水财经站等）────────────────────────────────
// 所有检索源的统一过滤点：URL/domain 命中即丢，不进去重、不进 backfill 缓存。
// 从诊断报告的样例域起步（americanbankingnews），持续扩充——新增一行即可。
const JUNK_DOMAINS = new Set([
  'americanbankingnews.com',
])

/** domain 命中黑名单（容忍子域，如 feeds.americanbankingnews.com）。 */
function isJunkDomain(domain) {
  const d = String(domain ?? '').toLowerCase().replace(/^www\./, '').trim()
  if (!d) return false
  for (const j of JUNK_DOMAINS) {
    if (d === j || d.endsWith(`.${j}`)) return true
  }
  return false
}

/** URL 命中黑名单（解析失败视为非垃圾，不误伤）。 */
function isJunkUrl(url) {
  try {
    return isJunkDomain(new URL(String(url)).hostname)
  } catch {
    return false
  }
}

// 每次检索都设超时，避免上游挂起阻塞定时任务。undici 有时把连接错误码放在 cause 中，
// 要与请求超时和 HTTP 限流区分，防止按限流策略反复重试。
function connectErrCode(err) {
  const code = err?.code ?? err?.cause?.code
  return typeof code === 'string' && code.startsWith('UND_ERR_') ? code : null
}
function fetchTimed(url, options = {}, timeoutMs = LIMITS.retrieval.fetchTimeoutMs) {
  return guardedNetworkFetch(fetch, url, options, timeoutMs, 'retrieval', connectErrCode)
}

const GDELT_RATELIMIT_TEXT_RE = /limit requests|please limit|too many requests|throttl|rate[- ]?limit/i
const GDELT_ERROR_TEXT_RE = /TIMESPAN|too large|error|invalid|bad request|unsupported|failed/i
async function gdeltArticles(query, { timespan = '7d', startdatetime, enddatetime, maxrecords = 30, retry429 = 'backoff' } = {}) {
  let url =
    'https://api.gdeltproject.org/api/v2/doc/doc?mode=artlist&format=json' +
    `&query=${encodeURIComponent(query)}`
  if (startdatetime || enddatetime) {
    if (!startdatetime || !enddatetime) throw new Error('GDELT startdatetime/enddatetime must both be provided')
    url += `&startdatetime=${encodeURIComponent(startdatetime)}&enddatetime=${encodeURIComponent(enddatetime)}`
  } else {
    const m = String(timespan).match(/^(\d{14})-(\d{14})$/)
    if (m) {
      // 旧缺陷兜底：dash 窗口曾被 GDELT 确定性拒绝；改拼独立参数（caller 应直接传 start/end）
      console.warn(`[gdelt] dash timespan "${timespan}" auto-split to startdatetime/enddatetime (fix at caller)`)
      url += `&startdatetime=${m[1]}&enddatetime=${m[2]}`
    } else {
      url += `&timespan=${encodeURIComponent(timespan)}`
    }
  }
  url += `&maxrecords=${maxrecords}&sort=datedesc`
  let res = null
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
    } catch (err) {
      // 连接层失败（fetchTimed 已包成 "connect failure (UND_ERR_*)" 并保留 code；
      // 双查 err.code 与 err.cause.code——cause-only 形态（Node 26 undici）直跑到这里
      // 要立刻上抛、绝不进退避循环——同 IP 现场重试只会每窗各白烧 ~10.5s。
      if (connectErrCode(err) || /^connect failure \(/.test(String(err?.message ?? ''))) {
        throw new Error(`GDELT ${err.message}`)
      }
      throw err
    }
    if (res.ok) {
      // 200 的两种非 JSON 形态：限速页（"Please limit requests to one every 5 seconds..."）
      // 与确定性拒绝（"The TIMESPAN is too large."）。按体文本分流——限速页走退避
      // （'skip' 时与 429 同口径立即放弃），明确错误与未知非 JSON 都立即直抛原文：
      // 绝不把 API 错误当限速白烧 8/16/24s×3，也不当"无覆盖"静默吞掉（教训）。
      const text = await res.text()
      let data = null
      try { data = JSON.parse(text) } catch { /* 非 JSON，按体文本分类 */ }
      if (data == null) {
        if (GDELT_RATELIMIT_TEXT_RE.test(text)) {
          if (retry429 === 'skip') return []
          if (attempt === 3) throw new Error(`GDELT rate-limited after retries: ${text.slice(0, 120)}`)
          await new Promise((r) => setTimeout(r, 8000 * (attempt + 1))) // 限速页退避更长
          continue
        }
        if (GDELT_ERROR_TEXT_RE.test(text)) {
          throw new Error(`GDELT API rejected request: ${text.slice(0, 300)}`)
        }
        throw new Error(`GDELT unexpected non-JSON response: ${text.slice(0, 300)}`)
      }
      return (data?.articles ?? []).map((a) => ({
        title: a.title,
        url: a.url,
        domain: a.domain,
        seendate: a.seendate, // e.g. 20250730T143000Z
        language: a.language,
        country: a.sourcecountry,
        image: usableImage(a.socialimage) ?? null,
      })).filter((a) => !isJunkDomain(a.domain) && !isJunkUrl(a.url))
    }
    if (res.status === 429) {
      // GDELT 免费档硬限：同 IP 每 5 秒 1 请求。旧退避 1.5/3/4.5/6s 全部落在 5s 窗口内，
      // 被限后重试自身持续触发 429（自锁）；cron/脚本同 IP 并发消费更让窗口一直不空。
      // 修复：退避提到 6/12/24s（每次都越过 5s 窗口；'backoff' 是默认，
      // 供依赖 GDELT 覆盖的回填脚本）；例行路径用 'skip'——429 立即放弃（返回 []），
      // 快速落回 Google/Bing RSS 兜底链，不为一个可替代源白等数十秒。5xx 非限速，
      // 维持原短退避。
      if (retry429 === 'skip') return []
      if (attempt === 3) break // 最后一次 429：等待也无重试机会，直接走下方 throw
      await new Promise((r) => setTimeout(r, 6000 * 2 ** attempt))
      continue
    }
    // 4xx（非 429）= 确定性拒绝（参数/查询形态），重试无益、也不是"无覆盖"——直抛，
    // 走调用方兜底链（retrieveMulti 落 Google/Bing RSS；回填脚本如实记 status:'error'）。
    if (res.status < 500) throw new Error(`GDELT rejected request (HTTP ${res.status})`)
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))) // backoff for 5xx
  }
  if (!res || !res.ok) throw new Error(`GDELT retrieval failed (HTTP ${res?.status ?? 'no response'}) after retries`)
  return []
}

// ── Fallback retrieval: Google News RSS (free, no key, generous limits) ─────
const LOCALES = {
  'zh-CN': 'hl=zh-CN&gl=CN&ceid=CN:zh-Hans',
  'en-US': 'hl=en-US&gl=US&ceid=US:en',
}


// Google RSS 连续失败时指数退避，冷却后只允许一个探针。搜索、头条和初始化请求共用间隔队列。
const GNEWS_COOLDOWN_MS = LIMITS.retrieval.gnewsCooldownMs
const GNEWS_COOLDOWN_STEPS_MS = LIMITS.retrieval.gnewsCooldownStepsMs
const GNEWS_MIN_INTERVAL_MS = LIMITS.retrieval.gnewsMinIntervalMs
let gnewsState = 'open' // open | blocked | probing
let gnewsConsecutiveFails = 0
let gnewsBlockedUntil = 0
let gnewsLastRequestAt = 0
let gnewsPaceChain = Promise.resolve()
const gnewsBlocked = () => gnewsState !== 'open'
/** 最近一次失败实际应用的冷却档（fails=0 时报基础档；第 N 次失败 → steps[N-1]）。 */
function gnewsCooldownMs() {
  return GNEWS_COOLDOWN_STEPS_MS[Math.min(Math.max(0, gnewsConsecutiveFails - 1), GNEWS_COOLDOWN_STEPS_MS.length - 1)]
}
function noteGnewsFailure(err) {
  // 指数退避档位按失败前的计数取：第 1 次失败 30m、第 2 次 1h、… 8h 封顶
  const cooldown = GNEWS_COOLDOWN_STEPS_MS[Math.min(gnewsConsecutiveFails, GNEWS_COOLDOWN_STEPS_MS.length - 1)]
  gnewsConsecutiveFails++
  gnewsBlockedUntil = Date.now() + cooldown
  gnewsState = 'blocked'
  console.log(`[rss] google news blocked (fail #${gnewsConsecutiveFails}), cooling down ${Math.round(cooldown / 60000)}min (bing fallback active): ${err.message}`)
}
function noteGnewsSuccess() {
  if (gnewsConsecutiveFails > 0) console.log(`[rss] google news recovered after ${gnewsConsecutiveFails} failure(s), circuit reset`)
  gnewsConsecutiveFails = 0
  gnewsBlockedUntil = 0
  gnewsState = 'open'
}
/**
 * 单探针门控：open 全放行；blocked 冷却期一律 fast-fail；冷却到期转 probing，
 * 只放行第一个在途探针（其余仍 fast-fail），探针成败由 noteGnewsSuccess/Failure
 * 收尾回到 open/blocked。探针请求经 gnewsSpacing 排队后单发，不会与别的请求并排。
 */
function gnewsEnterGate() {
  if (gnewsState === 'open') return true
  if (gnewsState === 'blocked' && Date.now() >= gnewsBlockedUntil) {
    gnewsState = 'probing' // 冷却到期：本次调用即探针
    return true
  }
  return false
}
/** Google 请求最小间隔（3-5s）：串行排队削峰，先到先得。 */
function gnewsSpacing() {
  const delay = Math.max(0, gnewsLastRequestAt + GNEWS_MIN_INTERVAL_MS - Date.now()) + Math.random() * 2000
  gnewsLastRequestAt = Date.now() + delay
  const run = gnewsPaceChain.then(() => new Promise((r) => setTimeout(r, delay)))
  gnewsPaceChain = run.catch(() => {})
  return run
}
function gnewsStatus() {
  return {
    state: gnewsState,
    blocked: gnewsBlocked(),
    blockedUntil: gnewsBlockedUntil ? new Date(gnewsBlockedUntil).toISOString() : null,
    consecutiveFails: gnewsConsecutiveFails,
    cooldownMs: gnewsCooldownMs(),
    minIntervalMs: GNEWS_MIN_INTERVAL_MS,
  }
}

/** Bing News RSS 熔断（与 Google 对称）：失败进冷却期快速失败，防未来真被封时白打循环。 */
const BING_COOLDOWN_MS = LIMITS.retrieval.bingCooldownMs
let bingBlockedUntil = 0
const bingBlocked = () => Date.now() < bingBlockedUntil
function noteBingFailure(err) {
  bingBlockedUntil = Date.now() + BING_COOLDOWN_MS
  console.log(`[rss] bing news blocked, cooling down ${Math.round(BING_COOLDOWN_MS / 60000)}min: ${err.message}`)
}
function bingStatus() {
  return { blocked: bingBlocked(), blockedUntil: bingBlockedUntil ? new Date(bingBlockedUntil).toISOString() : null, cooldownMs: BING_COOLDOWN_MS }
}

/** Bing News RSS 的 locale 参数映射（与 LOCALES 的键一致）。cc=CN 会触发 302 到首页，中文只用 setlang。 */
function bingLocale(locale) {
  return locale === 'en-US' ? 'setlang=en&cc=US' : 'setlang=zh-hans'
}

// 搜索和头条使用相同的 HTTP 失败处理。只有请求失败或非成功状态触发来源熔断，
// 读取和解析响应体的错误仍由各调用方处理。
async function fetchNewsRss(url, label, onFailure) {
  try {
    const res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
    if (!res.ok) throw new Error(`${label} failed (HTTP ${res.status})`)
    return res
  } catch (err) {
    onFailure(err)
    throw err
  }
}

async function bingFeed(query, max, locale, label) {
  if (bingBlocked()) throw new Error(`${label} cooling down (blocked)`)
  const url = `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&${bingLocale(locale)}`
  const res = await fetchNewsRss(url, label, noteBingFailure)
  const items = rssItems(await res.text(), max)
  // 还原 apiclick 原文链接，避免后续图片采集访问跳转页。
  for (const a of items) a.url = resolveBingNewsUrl(a.url)
  return items
}

// RSS 日期可能跨时区，边界各放宽一天；无法解析发布日期时保留条目。
function inNewsWindow(after, before) {
  const from = after ? +new Date(`${after}T00:00:00Z`) - DAY_MS : null
  const to = before ? +new Date(`${before}T00:00:00Z`) + DAY_MS : null
  return (seendate) => {
    const pub = seendate ? +new Date(seendate) : NaN
    if (!Number.isFinite(pub)) return true
    if (from != null && pub < from) return false
    if (to != null && pub > to) return false
    return true
  }
}

// Bing 不支持日期运算符，多取候选后在本地筛选。
async function bingNewsArticles(query, max = 30, locale = 'zh-CN', { after, before } = {}) {
  const items = await bingFeed(query, max * 3, locale, 'Bing News RSS')
  const inWindow = inNewsWindow(after, before)
  return items.filter(item => inWindow(item.seendate)).slice(0, max)
}

// Bing 无查询词不返回 RSS。
async function bingTopHeadlines(max = 60) {
  return bingFeed('要闻', max, 'zh-CN', 'Bing News top RSS')
}

// Google 支持日期运算符，但仍会混入窗口外的报道。
async function gnewsArticles(query, max = 30, locale = 'zh-CN', { after, before } = {}) {
  if (!gnewsEnterGate()) throw new Error('Google News RSS cooling down (blocked)')
  await gnewsSpacing()
  let q = query
  if (after) q += ` after:${after}`
  if (before) q += ` before:${before}`
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&${LOCALES[locale] ?? LOCALES['zh-CN']}`
  const res = await fetchNewsRss(url, 'Google News RSS', noteGnewsFailure)
  noteGnewsSuccess()
  // Google 搜索先过滤再截断，并保留 guid。普通 RSS 在解析前截断。
  const filtered = parseNewsRss(await res.text(), undefined, inNewsWindow(after, before)).slice(0, max)
  // 尽量使用原文链接。解码失败时保留原地址。
  await Promise.all(filtered.map(async (a) => {
    if (!a.url || !a.url.includes('news.google.com')) return
    try { a.url = await resolveGoogleNewsUrl(a.url) } catch { /* keep original */ }
  }))
  return filtered
}

/** Retrieve via GDELT first, then Google News RSS, then Bing News RSS（熔断兜底链）。
 *  opts.skipGdelt：并行 cron sweep 用（GDELT 全域共享 250/天配额 + 6s 限速，
 *  并发会瞬间撞限），跳过 GDELT 只用 RSS 兜底链。 */
async function retrieveArticles(query, opts) {
  if (!opts?.skipGdelt) {
    try {
      // 例行路径（retrieveMulti → RSS 兜底链）：429 不重试（retry429:'skip'），快落回 RSS；
      // 长退避（默认 'backoff'）只留给直接 import 的回填脚本。
      const arts = await gdeltArticles(query, { ...opts, retry429: 'skip' })
      if (arts.length) return { articles: arts, via: 'gdelt' }
    } catch {
      /* fall through to RSS */
    }
  }
  try {
    const arts = await gnewsArticles(query, opts?.maxrecords ?? 30, opts?.locale ?? 'zh-CN', opts)
    if (arts.length) return { articles: arts, via: 'google-news-rss' }
  } catch (err) {
    console.log(`[rss] google search failed, trying bing: ${err.message}`)
  }
  const arts = await bingNewsArticles(query, opts?.maxrecords ?? 30, opts?.locale ?? 'zh-CN', opts)
  return { articles: arts, via: 'bing-news-rss' }
}

/**
 * Multilingual retrieval: run the Chinese query AND (when provided) the English
 * query, so sources span both Chinese outlets and international wire agencies.
 * Results are merged and de-duplicated by URL.
 */
async function retrieveMulti(query, queryEn, opts) {
  const jobs = [retrieveArticles(query, opts)]
  if (queryEn && queryEn.trim() && queryEn.trim().toLowerCase() !== String(query ?? '').trim().toLowerCase()) {
    jobs.push(retrieveArticles(queryEn, { ...opts, locale: 'en-US' }))
  }
  // 主源 mediastack：无日期参数即取实时新闻，中英文各一次（每次刷新 2 请求）。
  // 例行刷新受软日配额约束，超限后退回 gdelt/RSS，配额留给回填与头条。
  // msMode（管理员手动任务）：'off' 完全跳过；'force' 无视 env 开关与软上限（仍计数）。
  const msMode = opts?.msMode ?? 'auto'
  const msForce = msMode === 'force'
  if (MEDIASTACK_KEY && msMode !== 'off' && (msForce || (MS_REALTIME_ENABLED && msUnderSoftCap()))) {
    jobs.push(
      (async () => {
        const [en, zh] = await Promise.allSettled([
          queryEn?.trim() ? mediastackNews({ keywords: queryEn.trim(), languages: 'en', limit: 50 }, { force: msForce }) : Promise.resolve([]),
          query?.trim() ? mediastackNews({ keywords: String(query).trim(), languages: 'zh', limit: 50 }, { force: msForce }) : Promise.resolve([]),
        ])
        const arts = [...(en.status === 'fulfilled' ? en.value : []), ...(zh.status === 'fulfilled' ? zh.value : [])]
        return { articles: arts, via: 'mediastack' }
      })(),
    )
  }
  const results = await Promise.allSettled(jobs)
  const seen = new Set()
  const merged = []
  const vias = []
  // mediastack 结果排在最后返回，先把它入列：带图直链优先占据去重名额
  for (const r of [...results.slice(2), ...results.slice(0, 2)]) {
    if (r.status !== 'fulfilled') continue
    vias.push(r.value.via)
    for (const a of r.value.articles) {
      const key = a.url || a.title
      if (!key || seen.has(key)) continue
      seen.add(key)
      merged.push(a)
    }
  }
  return { articles: merged.slice(0, 60), via: vias.join(' + ') }
}

// ── mediastack: direct-URL + image-rich supplement ──────────────────────────
// One request per logical operation (per backfill, per cached headlines batch)
// to stay inside the monthly quota. Paid plan supports HTTPS + date filtering.
async function mediastackNews({ keywords, dateFrom, dateTo, languages = 'zh,en', limit = 100 } = {}, { force = false } = {}) {
  if (!MEDIASTACK_KEY) return []
  const p = new URLSearchParams({ access_key: MEDIASTACK_KEY, languages, limit: String(limit), sort: 'published_desc' })
  if (keywords) p.set('keywords', keywords)
  if (dateFrom && dateTo) p.set('date', `${dateFrom},${dateTo}`)
  const url = `https://api.mediastack.com/v1/news?${p}`
  const now = Date.now()
  pruneMsRequestCache(now)
  const cached = msRequestCache.get(url)
  if (cached && now - cached.at < MS_REQUEST_CACHE_MS) {
    bumpMsRequestCacheHits()
    return cached.items
  }
  // force（管理员手动任务勾选）：跳过软日配额，但仍照常计数。
  if (!force && !msUnderSoftCap()) return []
  bumpMediastackUsed()
  recordMediastackUsage()
  // 配额归零口径与门控 msUnderSoftCap 一致（meterToday 走墨尔本时区）
  // 此前用 UTC（toISOString）会在墨尔本 10:00 提前归零计数、与门控错配。
  rollMsDayToDate(meterToday())
  msDay.count++
  saveUsageMeters()
  const res = await fetchTimed(url, { headers: { 'User-Agent': 'blueline/1.0' } })
  const body = await res.json().catch(() => null)
  if (!res.ok || body?.error) {
    const msg = body?.error?.message ?? `HTTP ${res.status}`
    throw new Error(`mediastack: ${msg}`)
  }
  const rows = Array.isArray(body?.data) ? body.data : []
  const items = rows
    .filter((r) => r?.title && r?.url && !isJunkDomain(r.source) && !isJunkUrl(r.url))
    .map((r) => ({
      title: r.title,
      url: r.url, // direct publisher URL — no google redirect wrapper
      domain: r.source ?? null,
      seendate: r.published_at ?? null,
      image: usableImage(r.image) ?? null,
    }))
  msRequestCache.set(url, { at: now, items })
  return items
}

/**
 * Backfill retrieval: walk from the story's start date to today in consecutive
 * date windows, querying Google News RSS with after:/before: per window. This
 * works around the feed's ~100-item-per-query cap and its recency bias — each
 * window only needs the coverage of its own few days.
 *
 * Window size adapts to total range: ≤30d → 3-day windows, ≤90d → 7-day,
 * longer → 14-day, capped at 15 windows. Both the Chinese and English queries
 * run per window (when both exist). Items are de-duplicated by Google guid,
 * then by normalized title. Polite jittered delay between requests.
 */
async function retrieveBackfill(query, queryEn, startDate, { perWindow = 8, onProgress, endDate, cap = 120, msMode = 'auto' } = {}) {
  const startMs = startDate ? +new Date(startDate) : NaN
  if (!Number.isFinite(startMs)) throw new Error('retrieveBackfill needs a valid startDate')
  const endMs = endDate ? +new Date(endDate) : Date.now()
  if (!Number.isFinite(endMs) || endMs <= startMs) throw new Error('retrieveBackfill needs a valid endDate after startDate')
  const totalDays = Math.max(1, Math.ceil((endMs - startMs) / DAY_MS))
  let windowDays = totalDays <= 30 ? 3 : totalDays <= 90 ? 7 : 14
  while (Math.ceil(totalDays / windowDays) > 15) windowDays *= 2
  const windowMs = windowDays * DAY_MS
  const totalWindows = Math.ceil((endMs - startMs) / windowMs)

  const queries = [{ q: query, locale: 'zh-CN' }]
  if (queryEn && queryEn.trim() && queryEn.trim().toLowerCase() !== String(query ?? '').trim().toLowerCase()) {
    queries.push({ q: queryEn.trim(), locale: 'en-US' })
  }

  const seen = new Set()
  const merged = []
  const windowLog = []
  const windows = []
  let msCount = 0
  let rssCount = 0
  // msMode（管理员手动任务）：'off' 完全跳过 mediastack；'force' 无视 env 开关与软上限（仍计数）。
  const msForce = msMode === 'force'
  const msQueries = [
    { kw: queryEn && queryEn.trim() ? queryEn.trim() : null, lang: 'en' },
    { kw: query && String(query).trim() ? String(query).trim() : null, lang: 'zh' },
  ].filter((x) => x.kw)

  // ── 主源 mediastack：按历史窗口逐段查询，而不是对多年跨度只查一次。
  // mediastack 的 date range + limit 是“该区间最新 N 条”，单次扫多年会被
  // 最近新闻挤满；分窗口后 historical data 才能真正覆盖早期事件。
  // RSS 仍作为辅源补中文/区域媒体。
  for (let t = startMs; t < endMs; t += windowMs) {
    const after = fmtDay(new Date(t))
    const before = fmtDay(new Date(Math.min(t + windowMs, endMs) + DAY_MS)) // before: is exclusive-ish; +1d covers the last day
    const failures = []
    let msAdded = 0
    let rssAdded = 0
    if (MEDIASTACK_KEY && msMode !== 'off' && (msForce || (MS_BACKFILL_ENABLED && msUnderSoftCap()))) {
      for (const { kw, lang } of msQueries) {
        try {
          const ms = await mediastackNews({
            keywords: kw,
            languages: lang,
            dateFrom: after,
            dateTo: before,
            limit: 100,
          }, { force: msForce })
          for (const a of ms) {
            const key = (a.url || a.title).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
            if (!key || seen.has(key)) continue
            seen.add(key)
            merged.push(a)
            msAdded++
          }
          console.log(`[backfill] ${after}→${before} mediastack(${lang}) +${msAdded}/${ms.length} (requests this process: ${mediastackUsed})`)
        } catch (err) {
          failures.push('mediastack/' + lang)
        console.log(`[backfill] ${after}→${before} mediastack(${lang}) failed (non-fatal): ${err.message}`)
        }
      }
    }
    for (const { q, locale } of queries) {
      try {
        let arts
        try {
          arts = await gnewsArticles(q, perWindow, locale, { after, before })
        } catch (gErr) {
          // Google 限流/熔断期间用 Bing News RSS 兜底（同一日期窗口，客户端过滤）
          console.log(`[backfill] ${after}→${before} rss(${locale}) failed, trying bing: ${gErr.message}`)
          arts = await bingNewsArticles(q, perWindow, locale, { after, before })
        }
        for (const a of arts) {
          const key = a.guid || a.title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
          if (!key || seen.has(key)) continue
          seen.add(key)
          merged.push(a)
          rssAdded++
        }
      } catch (err) {
        failures.push('rss/' + locale)
        console.log(`[backfill] ${after}→${before} rss(${locale}) failed: ${err.message}`)
      }
      await new Promise((r) => setTimeout(r, 350 + Math.random() * 300)) // avoid CAPTCHA
    }
    const status = failures.length ? 'failed' : msAdded + rssAdded ? 'ok' : 'empty'
    windows.push({ id: after + '..' + before, status, failures })
    msCount += msAdded
    rssCount += rssAdded
    windowLog.push(`${after}..${before}:ms${msAdded}/rss${rssAdded}`)
    onProgress?.({ phase: 'retrieve', status, failures, window: windowLog.length, total: totalWindows, range: `${after}→${before}`, found: merged.length })
  }
  // Chronological order, capped for prompt size. If over cap, keep
  // image-bearing articles first (hero visuals depend on them), sample the
  // rest evenly so the whole range stays represented.
  merged.sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
  let articles = merged
  const CAP = cap // 尽可能完整的时间线回溯；结构层按 15 篇/块分块处理
  if (articles.length > CAP) {
    const withImg = articles.filter((a) => a.image).slice(0, 48)
    const rest = articles.filter((a) => !withImg.includes(a))
    const slots = CAP - withImg.length
    const step = rest.length / Math.max(1, slots)
    const sampled = Array.from({ length: Math.min(slots, rest.length) }, (_, i) => rest[Math.floor(i * step)])
    articles = [...withImg, ...sampled].sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
  }
  console.log(`[backfill] mediastack ${msCount} + rss ${rssCount} (${windowDays}d×${queries.length}) → ${merged.length} articles (using ${articles.length}) | ${windowLog.join(' ')}`)
  return { articles, windows, via: `mediastack + google-news-rss-backfill(${windowDays}d×${Math.ceil(totalDays / windowDays)})` }
}

// ── Backfill cache: repeat backfills of the same story reuse previously ─────
// fetched articles and only scan the gap since the last fetch.
const CACHE_FILE = join(__dirname, '..', '..', 'backfill-cache.json')
let backfillCache
try {
  backfillCache = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
} catch {
  backfillCache = { stories: {} }
}
if (!backfillCache.stories) backfillCache.stories = {}
if (!backfillCache.asxStat) backfillCache.asxStat = {} // ASX statistics 列表缓存（`code|year` → {at,rows}，24h，见 fetchAsxStatisticsList）
if (!backfillCache.asxPdf) backfillCache.asxPdf = {} // ASX idsId 两步直链缓存（`code|idsId` → {at,url}，24h，见 resolveAsxPdfUrl）

function saveCache() {
  const tmp = `${CACHE_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...backfillCache, savedAt: new Date().toISOString() }))
  renameSync(tmp, CACHE_FILE)
}

const cacheKeyFor = (query, queryEn) => `${query}::${queryEn ?? ''}`.trim().toLowerCase()

/**
 * 免费检索源覆盖有限（GDELT ~3 个月、Google News RSS 更短）。起始日锚在很早
 * 以前的专题（如按上市日创建的个股专题），补全重心放在最近 92 天；更早历史
 * 等接入官方公告源（SEC EDGAR 已部分接入、ASX 公告待接）后再补。
 */
const BACKFILL_MAX_RANGE_MS = 92 * DAY_MS
function effectiveBackfillStart(startDate) {
  const floor = new Date(Date.now() - BACKFILL_MAX_RANGE_MS)
  return +new Date(startDate) < +floor ? floor.toISOString() : startDate
}

// 整批重试一次。有缺口时不发布，也不覆盖上次已提交的进度。
export async function completeRetrieval(fetchBatch, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try {
      const batch = await fetchBatch()
      const gaps = (batch.windows ?? []).filter(w => w.status === 'failed')
      if (gaps.length) throw new Error('Incomplete windows ' + gaps.map(w => w.id + '/' + w.failures.join(',')).join(' '))
      return batch
    } catch (error) {
      if (attempt >= 1) throw error
      await wait(750)
    }
  }
}

async function cachedRetrieveBackfill(query, queryEn, startDate, { onProgress, msMode = 'auto', retrieve = retrieveBackfill } = {}) {
  const key = cacheKeyFor(query, queryEn)
  const entry = backfillCache.stories[key]
  let fetchFrom = startDate
  let cached = []
  const cacheCoversStart =
    entry?.coverageVersion === 2 && entry.startDate &&
    Number.isFinite(+new Date(entry.startDate)) &&
    +new Date(entry.startDate) <= +new Date(startDate)
  if (entry?.articles?.length && cacheCoversStart && +new Date(entry.fetchedUntil) > +new Date(startDate)) {
    // Re-scan from the day before the last fetch (overlap guards against
    // boundary leaks), reuse everything older from the cache.
    fetchFrom = fmtDay(new Date(+new Date(entry.fetchedUntil) - DAY_MS))
    cached = entry.articles
    console.log(`[backfill] cache hit: reusing ${cached.length} articles, fetching from ${fetchFrom}`)
    onProgress?.({ phase: 'cache', reused: cached.length, since: entry.fetchedUntil })
  }
  const cutoff = fmtDay(new Date())
  const fresh = await completeRetrieval(() => retrieve(query, queryEn, fetchFrom, { onProgress, msMode }))
  const seen = new Set()
  const merged = []
  for (const a of [...cached, ...fresh.articles]) {
    const k = a.guid || a.title?.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
    if (!k || seen.has(k)) continue
    seen.add(k)
    merged.push(a)
  }
  merged.sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
  return {
    afterCommit() {
      if (backfillCache.stories[key] !== entry) return
      backfillCache.stories[key] = { coverageVersion: 2, startDate, fetchedUntil: cutoff,
        structuredUntil: cutoff, articles: merged.slice(-240), windows: fresh.windows ?? [] }
      try { saveCache() } catch (err) { backfillCache.stories[key] = entry; throw err }
    },
    windows: fresh.windows ?? [],
    articles: merged,
    via: `${cached.length ? `cache(${cached.length})+` : ''}${fresh.via}`,
    structuredUntil: cacheCoversStart ? entry?.structuredUntil ?? null : null,
  }
}

/**
 * 深历史回填前置（全历史回填脚本用）：清掉 structuredUntil 增量标记，
 * 强制下一次 backfill 走全量结构化——否则 92 天窗口外的老文章（EODHD 全历史
 * 2021+）会被 executeSweep 的增量过滤（seendate > structuredUntil）整体滤掉。
 * 只清标记不动已缓存的检索文章（RSS 分段缓存保留，下次回填只补缺口），
 * 幂等性靠 executeSweep 对 body.existing 的服务端去重保证。
 */
function clearBackfillStructuredMark(query, queryEn) {
  const key = cacheKeyFor(query, queryEn)
  const entry = backfillCache.stories[key]
  if (!entry) return false
  delete entry.structuredUntil
  saveCache()
  return true
}

/**
 * 暖缓存衔接：读 backfill 缓存的 structuredUntil 增量标记（无 IO，进程内 Map）。
 * executeSweep 用它判断「repeat backfill」（标记存在 = 该 story 已完整结构化过一轮），
 * 决定 EODHD 分支能否整体服务日刷暖缓存（见 eodhdNewsForTickers 的 prefetchedFloor）。
 */
function backfillStructureMark(query, queryEn) {
  const entry = backfillCache.stories[cacheKeyFor(query, queryEn)]
  return entry?.coverageVersion === 2 ? entry.structuredUntil ?? null : null
}

// Bing 只提供通用头条。特定分区不可用时交给上层处理。
async function topHeadlines(max = 60, topic = null, locale = 'zh-CN') {
  if (!gnewsEnterGate()) {
    if (topic) throw new Error('Google News top RSS cooling down (blocked)')
    return bingTopHeadlines(max)
  }
  await gnewsSpacing()
  const base = topic ? `https://news.google.com/rss/headlines/section/topic/${topic}` : 'https://news.google.com/rss'
  const url = `${base}?${LOCALES[locale] ?? LOCALES['zh-CN']}`
  let res
  try {
    res = await fetchNewsRss(url, 'Google News top RSS', noteGnewsFailure)
  } catch (err) {
    if (topic) throw err
    console.log(`[headlines] google top failed, trying bing: ${err.message}`)
    return bingTopHeadlines(max)
  }
  noteGnewsSuccess()
  return rssItems(await res.text(), max)
}

async function discoveryHeadlines(max = 80, topic = null) {
  const includeResearch = topic === 'SCIENCE' || topic === 'TECHNOLOGY'
  const [msItems, rss, arxiv] = await Promise.all([
    msHeadlinesCached(),
    topHeadlines(max, topic).catch((err) => {
      console.log(`[headlines] google top failed (non-fatal): ${err.message}`)
      return []
    }),
    includeResearch ? arxivHeadlines(40) : Promise.resolve([]),
  ])
  // 同一地址优先保留研究来源，其次是带图直链，最后是 RSS。
  return dedupeArticleLike([...arxiv, ...msItems, ...rss]).slice(0, max)
}

// 宏观模式只合并中英文 WORLD 和 BUSINESS 分区。单路失败不阻断其他分区，全空时回退 Bing。
async function macroDiscoveryHeadlines(max = 80) {
  const jobs = []
  for (const topic of ['WORLD', 'BUSINESS']) {
    for (const locale of ['zh-CN', 'en-US']) {
      jobs.push(
        topHeadlines(Math.max(20, Math.ceil(max / 3)), topic, locale).catch((err) => {
          console.log(`[headlines] macro ${topic}/${locale} failed (non-fatal): ${err.message}`)
          return []
        }),
      )
    }
  }
  const batches = await Promise.all(jobs)
  const all = batches.flat()
  if (!all.length) {
    // 兜底：Google 全线熔断时用 Bing 头条（中文「要闻」），至少保证发现轮次有输入。
    try {
      const bing = await bingTopHeadlines(Math.max(30, max))
      return bing.slice(0, max)
    } catch (err) {
      console.log(`[headlines] macro bing fallback failed (non-fatal): ${err.message}`)
      return []
    }
  }
  return uniqueArticles(all, a => a.guid || articleKey(a)).slice(0, max)
}

// Regional search terms keyed by GEO_REGIONS id.
// ⚠ **默认关闭**：LIMITS.retrieval.regionQueriesEnabled（默认 false，env
// REGION_QUERIES_ENABLED 同名可覆盖）。关时 regionQueriesFor() 恒返回 []，检索路径
// 与改动前逐字节一致；开时才在商品专题 sweep 的 cnZhNewsForSweep 里追加东财搜索。
// 本次只写配置与接线，**不执行任何真实检索**（mediastack/GDELT/RSS 一律未调用）。
//
// 覆盖 = COMMODITY_REGIONS 的 5 个试点品种、13 个产地节点（不变式：每个被映射的节点
// 都必须在本表里有词，临时校验脚本已断言）。
const REGION_QUERIES = {
  // 稀土
  'geo.cn.inner-mongolia.baotou': ['包头 稀土', '包头稀土高新区 镨钕', '白云鄂博 稀土矿'],
  'geo.cn.jiangxi.ganzhou': ['赣州 稀土', '赣南 稀土 开采指标', '赣州 中重稀土 价格'],
  'geo.cn.sichuan.liangshan': ['凉山 稀土', '冕宁 稀土矿', '牦牛坪 稀土'],
  // 锂
  'geo.cn.jiangxi.yichun': ['宜春 锂矿', '宜春 锂电 产业', '宜丰 奉新 锂矿'],
  'geo.cn.qinghai.golmud': ['格尔木 盐湖提锂', '察尔汗盐湖 锂', '青海 盐湖 碳酸锂'],
  'geo.cn.sichuan.ganzi': ['甘孜 锂矿', '甲基卡 锂矿', '康定 锂 开发'],
  'geo.cn.sichuan.aba': ['阿坝 锂矿', '可尔因 锂矿', '马尔康 锂'],
  // 锑（冷水江·锡矿山）
  'geo.cn.hunan.loudi': ['冷水江 锑', '锡矿山 锑矿', '娄底 锑'],
  // 焦煤
  'geo.cn.shanxi.lvliang': ['吕梁 焦煤', '孝义 焦化', '柳林 煤炭'],
  'geo.cn.shanxi.linfen': ['临汾 焦煤', '乡宁 焦煤', '临汾 焦化 限产'],
  // 铁矿石（产地 + 接卸港）
  'geo.cn.hebei.tangshan': ['唐山 铁矿石', '曹妃甸 铁矿石 到港', '迁安 铁矿'],
  'geo.cn.shandong.rizhao': ['日照港 铁矿石', '日照 铁矿石 到港量', '岚山 矿石码头'],
  'geo.cn.jiangsu.lianyungang': ['连云港 铁矿石', '连云港港 矿石 吞吐', '连云港 进口矿'],
}

/**
 * 品种 → 地域检索计划（**默认关闭**，开关 = LIMITS.retrieval.regionQueriesEnabled）。
 * 返回顺序 = COMMODITY_REGIONS 的产地顺序 × REGION_QUERIES 的词序（确定性，便于断言）。
 * @param {string|null|undefined} ref 商品实体 ref（如 'SPOT-REE'）
 * @returns {{q:string, region:string, scope:string|null}[]} 关闭时 / 品种无映射时返回 []
 */
function regionQueriesFor(ref) {
  if (!LIMITS.retrieval.regionQueriesEnabled) return []
  const out = []
  for (const id of COMMODITY_REGIONS[ref] ?? []) {
    const scope = GEO_REGIONS[id]?.scope ?? null
    for (const q of REGION_QUERIES[id] ?? []) out.push({ q, region: id, scope })
  }
  return out
}

const SEC_USER_AGENT = process.env.SEC_USER_AGENT || 'blueline/1.0 contact=admin@example.com'
let secTickerCache = { at: 0, map: new Map() }

async function secTickerMap() {
  if (Date.now() - secTickerCache.at < 24 * 60 * 60 * 1000 && secTickerCache.map.size) return secTickerCache.map
  const url = 'https://www.sec.gov/files/company_tickers_exchange.json'
  try {
    const res = await fetchTimed(url, { headers: { 'User-Agent': SEC_USER_AGENT, Accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const fields = body?.fields ?? []
    const rows = body?.data ?? []
    const tickerIdx = fields.indexOf('ticker')
    const cikIdx = fields.indexOf('cik')
    const nameIdx = fields.indexOf('name')
    const map = new Map()
    for (const row of rows) {
      const ticker = String(row[tickerIdx] ?? '').toUpperCase()
      const cik = String(row[cikIdx] ?? '').padStart(10, '0')
      if (ticker && cik) map.set(ticker, { cik, name: row[nameIdx] ?? ticker })
    }
    secTickerCache = { at: Date.now(), map }
    return map
  } catch (err) {
    console.log(`[headlines] SEC ticker map failed: ${err.message}`)
    return secTickerCache.map
  }
}

/** 拉单个美股代码的近期官方 filing（8-K/10-Q/20-F 等），返回文章形态条目。 */
async function secRecentFilings(ticker, meta, { max = 4, sinceMs = 0 } = {}) {
  const url = `https://data.sec.gov/submissions/CIK${meta.cik}.json`
  try {
    const res = await fetchTimed(url, { headers: { 'User-Agent': SEC_USER_AGENT, Accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const recent = body?.filings?.recent ?? {}
    const forms = recent.form ?? []
    const dates = recent.filingDate ?? []
    const accessions = recent.accessionNumber ?? []
    const primaryDocs = recent.primaryDocument ?? []
    const accepted = new Set(['8-K', '10-Q', '10-K', '6-K', '20-F', '40-F', 'S-1', '424B5'])
    const out = []
    for (let i = 0; i < forms.length && out.length < max; i++) {
      if (!accepted.has(forms[i])) continue
      if (sinceMs && dates[i] && +new Date(`${dates[i]}T00:00:00Z`) < sinceMs) continue
      const accession = String(accessions[i] ?? '').replace(/-/g, '')
      const href = accession && primaryDocs[i]
        ? `https://www.sec.gov/Archives/edgar/data/${Number(meta.cik)}/${accession}/${primaryDocs[i]}`
        : `https://www.sec.gov/edgar/browse/?CIK=${ticker}`
      out.push({
        title: compactText('[SEC EDGAR]', ticker, meta.name, forms[i], dates[i]),
        url: href,
        domain: 'SEC EDGAR',
        seendate: dates[i] ? `${dates[i]}T00:00:00Z` : new Date().toISOString(),
        image: null,
      })
    }
    return out
  } catch (err) {
    console.log(`[sec] submissions ${ticker} failed: ${err.message}`)
    return []
  }
}

/**
 * 个股专题的官方公告源：把专题的 ticker 映射到美股代码（ASX 大票走 ADR 映射），
 * 拉 SEC EDGAR 近期 filing 并入检索结果。免费、无需 key（仅需 UA）。
 */
const SEC_ADR_MAP = { 'BHP.AX': 'BHP', 'RIO.AX': 'RIO' }

async function secFilingsForTickers(tickers, { max = 8, sinceMs = 0 } = {}) {
  const us = [...new Set(
    (tickers ?? [])
      .map((t) => SEC_ADR_MAP[t] ?? (/\.[A-Z]+$/.test(String(t)) ? null : t))
      .filter(Boolean),
  )]
  if (!us.length) return []
  const tickerMap = await secTickerMap()
  const jobs = us.slice(0, 5).map(async (ticker) => {
    const meta = tickerMap.get(ticker)
    if (!meta) return []
    return secRecentFilings(ticker, meta, { max: 4, sinceMs })
  })
  const batches = await Promise.all(jobs)
  return dedupeArticleLike(batches.flat()).slice(0, max)
}

// ── 交易所公告源：ASX（澳股）+ cninfo 巨潮（A股）─────────────────────────────
// 个股动态的第一手来源（RSS 链潮汐式封锁下的替代源）。免费、无 quota 迹象；
// 与 SEC EDGAR 同模式：公告转成 article 形状喂给现有检索/结构化管线。

/**
 * ASX 公司公告，双路径（调研接入）：
 *   ① statistics 全列表（深回填/全量窗口主通道）：调用方给 startDate 时走
 *      asx.com.au/asx/v2/statistics/announcements.do（官网「Historical Announcements」
 *      现役 JSP，iframe 唯一搜索界面），按代码×年份全量返回（≤200 条/年），
 *      客户端按日期窗过滤——消除 markitdigital「只回最近 5 条」的深回填限制。
 *   ② markitdigital 5 条快路径（无窗口例行取数 + statistics 任何失败的整体降级）：
 *      GET asx-research/1.0/companies/{code}/announcements，无鉴权无 quota 迹象。
 * 实测行为：count/page/fromDate/toDate 参数均被接受但服务器只回
 *      最近 5 条——例行刷新够用；日期窗仍做客户端过滤兜底。
 * PDF 直链（调研实测）：
 *   https://asx.api.cmfyapp.com/asx-research/1.0/file/{documentKey} = ASX 官网官方文件端点
 *   （裸 curl 200 application/pdf，无鉴权无 referer；SVL DFS 15.2MB %PDF-1.7 / 372 页）。
 *   关键注意：markitdigital 同源 /file/{documentKey} 也返回 200 但是错版 PDF
 *   （98 页无文本层 vs 官方 372 页）——pdfUrl 只拼 cmfyapp host，绝不 fallback 回
 *   markitdigital 的 file 端点；同 documentKey ≠ 同文档。旧 asxpdf 路径
 *   www.asx.com.au/asxpdf/... 已 404 停用（announcements.asx.com.au 迁移），
 *   statistics 路径的直链走新 host，见下方 resolveAsxPdfUrl。
 * 合规注记：statistics 两步 PDF 的条款页（displayAnnouncement.do）明示
 * 公告「for private and personal use」、商业用途需 ASX 书面授权——本采集为站内
 */
async function fetchAsxAnnouncements(code, { startDate, endDate, count = 20 } = {}) {
  // 有日期窗 → statistics 全量路径；任何失败（网络/HTTP/解析空页）整体退回快路径
  if (startDate && Number.isFinite(+new Date(startDate))) {
    try {
      return await fetchAsxStatistics(code, { startDate, endDate })
    } catch (err) {
      console.log(`[asx] statistics ${code} failed, fallback to 5-item endpoint: ${err.message}`)
    }
  }
  const url = `https://asx.api.markitdigital.com/asx-research/1.0/companies/${encodeURIComponent(code)}/announcements?count=${Math.max(1, Math.min(100, count))}&marketSensitive=false&accessible=true`
  const res = await fetchTimed(url, { headers: { 'User-Agent': 'blueline/1.0 (asx announcements source)' } })
  if (!res.ok) throw new Error(`ASX announcements failed (HTTP ${res.status})`)
  const body = await res.json().catch(() => null)
  const items = body?.data?.items ?? []
  const startMs = startDate ? +new Date(startDate) : NaN
  const endMs = endDate ? +new Date(`${endDate}T23:59:59Z`) : NaN // 含当天
  return items
    .filter((i) => {
      const t = i?.date ? +new Date(i.date) : NaN
      if (!Number.isFinite(t)) return false
      if (Number.isFinite(startMs) && t < startMs) return false
      if (Number.isFinite(endMs) && t > endMs) return false
      return true
    })
    .map((i) => {
      const sensitive = i.isPriceSensitive === true
      const pageUrl = `https://www.asx.com.au/markets/company/${encodeURIComponent(code)}`
      return {
        title: compactText('[ASX公告]', i.headline, sensitive ? '(价格敏感)' : ''),
        url: i.documentKey ? `${pageUrl}#ann-${i.documentKey}` : pageUrl, // fragment 保证逐条唯一
        domain: 'ASX announcements',
        source: 'asx-announcements',
        seendate: i.date,
        image: null,
        priceSensitive: sensitive, // major/优先级线索：结构化层可用
        announcementType: i.announcementType ?? null,
        documentKey: i.documentKey ?? null,
        // 官方文件端点直链（cmfyapp host，接入）：供公告正文富化
        // （如 announcement-statements 的 PDF 直链候选）与后续正文抽取；
        // 与 url（可点公司页）职责分开，两者都挂。host 白名单见 pdf-parse.mjs。
        pdfUrl: i.documentKey ? `https://asx.api.cmfyapp.com/asx-research/1.0/file/${encodeURIComponent(i.documentKey)}` : null,
      }
    })
    .filter((a) => a.title && a.seendate)
}

// ── ASX 全历史列表：statistics.do（接入）─────────────────────────
// 端点形态（调研实测）：GET /asx/v2/statistics/announcements.do?by=asxCode&asxCode={code}
// &timeframe=Y&year={YYYY} → 200 HTML 表格（行=日期 dd/mm/yyyy + dates-time 上下午 +
// 标题锚 displayAnnouncement.do?display=pdf&idsId=N + pricesens 列）。实测 LTR
// 2026 → 61 条（..09-04）、2025 → 101、2020 → 117、2016 → 81、高发票 CBA
// 116 条无截断；行序最新在前（04/09 → 09/01）。period 相对窗与日期窗参数实测无效
// （M3 0 条），只采用 year 模式 + 客户端日期窗过滤。
// PDF 两步跳转：idsId → displayAnnouncement.do?display=pdf（条款页 hidden pdfURL）
// → https://announcements.asx.com.au/asxpdf/YYYYMMDD/pdf/{hash}.pdf 直连（hash 无
// 规律不可穷举，必须两步拿 URL；条款页无鉴权无 cookie，直链裸 UA 200 application/pdf）。
// 直链 host 已在 pdf-parse.mjs 白名单（asx.com.au/announcements/asx.com.au，
// 预置），本次核对无需补行。
const ASX_STAT_PDF_RESOLVE_MAX = 12 // 每调用解析两步直链的最新条目数（≥ LIMITS.announcements.maxWithText=6；年报季同日集群
// 如 08-31 的 FY26 results/Annual Report/4G 常成串出现，留量覆盖公告台账最关心的文档）
const ASX_STAT_CACHE_TTL_MS = 24 * 3600_000 // code+year 列表 / code+idsId 直链，与 backfill 窗口缓存同机制

/** 解析 statistics 列表 HTML：锚定 idsId 行 + 前向定位日期单元格。
 * title 取锚文本首行（`<br>` 前，剥掉 pdf 图标/页数/大小）；价格敏感看 pricesens 列
 * 的 icon-price-sensitive.svg 图标。解析失败返回空数组（调用方整页退回快路径）。 */
function parseAsxStatisticsHtml(html) {
  const out = []
  const rows = String(html ?? '').match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? []
  for (const tr of rows) {
    const ids = tr.match(/idsId=(\d{6,})/)
    if (!ids) continue
    const d = tr.match(/<td>\s*(\d{1,2})\/(\d{1,2})\/(\d{4})<br>\s*<span class="dates-time">([^<]*)<\/span>/)
    if (!d) continue
    const link = tr.match(/<a[^>]*href="[^"]*displayAnnouncement\.do[^"]*"[^>]*>([\s\S]*?)<\/a>/)
    if (!link) continue
    const rawTitle = String(link[1]).split(/<br\s*\/?>/i)[0]
    const title = rawTitle.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    if (!title) continue
    // 时间「h:mm am/pm」→ 24h。ASX 时间为澳东（AEST/AEDT），seendate 按 ASX 展示的
    // 日历日期原样输出（不换算时区）：事件以列示日期锚定，与日期窗过滤同口径，
    // 边界误差 ≤1 天（公告事件本身以日历日锚定，可接受）。
    const hm = String(d[4]).trim().match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i)
    let hh = hm ? parseInt(hm[1], 10) : 0
    if (hm && /pm/i.test(hm[3]) && hh < 12) hh += 12
    if (hm && /am/i.test(hm[3]) && hh === 12) hh = 0
    const mm = hm ? parseInt(hm[2], 10) : 0
    out.push({
      idsId: ids[1],
      title,
      seendate: `${d[3]}-${d[2].padStart(2, '0')}-${d[1].padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`,
      sensitive: /icon-price-sensitive\.svg/.test(tr),
    })
  }
  return out
}

/** 按 code+year 拉全量列表，请求级缓存（backfill-cache.json 同文件，24h TTL）。
 * 页面 ~130-215KB；跨年窗口逐年串行组织在 fetchAsxStatistics。 */
async function fetchAsxStatisticsList(code, year) {
  const key = `${code}|${year}`
  const got = backfillCache.asxStat?.[key]
  if (got?.at && Date.now() - +new Date(got.at) < ASX_STAT_CACHE_TTL_MS && Array.isArray(got.rows) && got.rows.length) {
    return got.rows
  }
  const url = `https://www.asx.com.au/asx/v2/statistics/announcements.do?by=asxCode&asxCode=${encodeURIComponent(code)}&timeframe=Y&year=${year}`
  const res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
  if (!res.ok) throw new Error(`ASX statistics list failed (HTTP ${res.status})`)
  const html = await res.text().catch(() => '')
  const rows = parseAsxStatisticsHtml(html)
  if (!rows.length) throw new Error('ASX statistics list parse failed (page shape may have changed)')
  backfillCache.asxStat[key] = { at: new Date().toISOString(), rows }
  saveCache()
  return rows
}

/** idsId → 条款页（display=pdf）hidden pdfURL → announcements.asx.com.au 直链。
 * 缓存 code|idsId（24h）；失败抛错由调用方单条跳过（非致命）。 */
async function resolveAsxPdfUrl(code, idsId) {
  const key = `${code}|${idsId}`
  const got = backfillCache.asxPdf?.[key]
  if (got?.at && Date.now() - +new Date(got.at) < ASX_STAT_CACHE_TTL_MS && typeof got.url === 'string') return got.url
  const url = `https://www.asx.com.au/asx/v2/statistics/displayAnnouncement.do?display=pdf&idsId=${encodeURIComponent(idsId)}`
  const res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
  if (!res.ok) throw new Error(`ASX terms page failed (HTTP ${res.status})`)
  const html = await res.text().catch(() => '')
  const m = html.match(/name="pdfURL"\s+value="([^"]+)"|value="([^"]+)"\s+name="pdfURL"/)
  const pdf = m ? (m[1] ?? m[2]) : null
  if (!pdf || !/^https:\/\/announcements\.asx\.com\.au\/asxpdf\//.test(pdf)) {
    throw new Error(`ASX terms page pdfURL missing/invalid (idsId=${idsId})`)
  }
  backfillCache.asxPdf[key] = { at: new Date().toISOString(), url: pdf }
  saveCache()
  return pdf
}

/** statistics 全窗口编排：跨年逐年拉（1-2s 串行礼貌）→ 客户端日期窗过滤 →
 * 最新 N 条两步解析 PDF 直链（与正文富化取值窗口重叠；全量逐条两步会无谓放大
 * 请求面）。返回形状与 markitdigital 路径一致。 */
async function fetchAsxStatistics(code, { startDate, endDate } = {}) {
  const startMs = startDate ? +new Date(startDate) : NaN
  const endMs = endDate ? +new Date(`${endDate}T23:59:59Z`) : NaN
  if (!Number.isFinite(startMs)) throw new Error('ASX statistics requires startDate')
  const y0 = new Date(startMs).getUTCFullYear()
  const y1 = new Date(Number.isFinite(endMs) ? Math.min(endMs, Date.now()) : Date.now()).getUTCFullYear()
  const all = []
  for (let y = y0; y <= y1; y++) {
    if (all.length) await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000)) // 串行 1-2s 礼貌
    all.push(...await fetchAsxStatisticsList(code, y))
  }
  const pageUrl = `https://www.asx.com.au/markets/company/${encodeURIComponent(code)}`
  const filtered = all
    .filter((row) => {
      const t = +new Date(row.seendate)
      if (!Number.isFinite(t)) return false
      if (Number.isFinite(startMs) && t < startMs) return false
      if (Number.isFinite(endMs) && t > endMs) return false
      return true
    })
    .sort((a, b) => +new Date(b.seendate) - +new Date(a.seendate)) // 最新在前（PDF 直链解析优先级）
    .map((row) => ({ ...row })) // 拷贝：缓存行不落解析结果
  // 两步 PDF 直链（最新 N 条；单条失败跳过，其余继续）
  for (let i = 0; i < Math.min(ASX_STAT_PDF_RESOLVE_MAX, filtered.length); i++) {
    try {
      filtered[i].pdfUrl = await resolveAsxPdfUrl(code, filtered[i].idsId)
    } catch (err) {
      console.log(`[asx] pdf resolve ${code} ${filtered[i].idsId} failed (non-fatal): ${err.message}`)
    }
    if (i + 1 < Math.min(ASX_STAT_PDF_RESOLVE_MAX, filtered.length)) {
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000)) // 条款页串行礼貌
    }
  }
  return filtered.map((row) => ({
    title: compactText('[ASX公告]', row.title, row.sensitive ? '(价格敏感)' : ''),
    url: `${pageUrl}#ann-${row.idsId}`, // fragment 保证逐条唯一
    domain: 'ASX announcements',
    source: 'asx-announcements',
    seendate: row.seendate,
    image: null,
    priceSensitive: row.sensitive, // major/优先级线索：结构化层可用
    announcementType: null,
    // stat 路径无 cmfyapp documentKey：合成稳定键（announcement-statements keyOf
    // 用），`stat-{idsId}` 逐条唯一、与 markitdigital 的 documentKey 命名空间分开
    documentKey: `stat-${row.idsId}`,
    pdfUrl: row.pdfUrl ?? null, // announcements.asx.com.au/asxpdf 直链（供公告正文富化）
  })).filter((a) => a.title && a.seendate)
}

/**
 * cninfo 巨潮资讯公告（A股）。POST new/hisAnnouncement/query，
 * column=szse（.SZ）/sse（.SS），stock 参数带 orgId（gssh0/gssz0 + 6 位代码）
 * 精确过滤单家公司，seDate 为 YYYY-MM-DD~YYYY-MM-DD 日期窗。
 * HTTP 与 HTTPS 均通，https 优先；响应 ~0.25s，无校验需求但保持礼貌间隔。
 * adjunctUrl 为相对路径（finalpage/...），拼 static.cninfo.com.cn 直链。
 * orgId 可显式传入（SSE 的 gssh0+代码拼接失效，真身需 fetchCninfoOrgId 查询，
 * 实测 601899 → 9900004143）；省略时沿用 gssh0/gssz0 拼接（.SZ 实测有效）。
 */
async function fetchCninfoAnnouncements(secCode, board, { startDate, endDate, pageSize = 30, orgId = null } = {}) {
  const column = board === 'szse' ? 'szse' : 'sse'
  const orgPrefix = board === 'szse' ? 'gssz0' : 'gssh0'
  const base = new URLSearchParams({
    pageNum: '1',
    pageSize: String(Math.max(1, Math.min(50, pageSize))),
    column,
    tabName: 'fulltext',
    stock: orgId ? `${secCode},${orgId}` : `${secCode},${orgPrefix}${secCode}`,
    seDate: `${startDate}~${endDate}`,
  })
  const out = []
  for (let page = 1; page <= 10; page++) { // 封顶 10 页，防异常翻页风暴
    base.set('pageNum', String(page))
    const res = await fetchTimed('https://www.cninfo.com.cn/new/hisAnnouncement/query', {
      method: 'POST',
      headers: {
        'User-Agent': RETRIEVAL_UA,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: base.toString(),
    })
    if (!res.ok) throw new Error(`cninfo announcements failed (HTTP ${res.status})`)
    const body = await res.json().catch(() => null)
    const rows = Array.isArray(body?.announcements) ? body.announcements : []
    for (const a of rows) {
      // stock= 参数可能模糊匹配，按 secCode 精确过滤兜底
      if (String(a?.secCode ?? '') !== String(secCode)) continue
      const adj = String(a.adjunctUrl ?? '')
      const ts = Number(a.announcementTime)
      if (!a.announcementTitle || !Number.isFinite(ts) || ts <= 0) continue
      out.push({
        title: compactText('[巨潮公告]', a.announcementTitle),
        url: /^https?:/i.test(adj)
          ? adj
          : adj
            ? `https://static.cninfo.com.cn/${adj}`
            : `https://www.cninfo.com.cn/new/disclosure/stock?stockCode=${secCode}`,
        domain: '巨潮资讯',
        source: 'cninfo-announcements',
        seendate: new Date(ts).toISOString(), // epoch ms → ISO
        image: null,
        secCode: a.secCode ?? null,
        secName: a.secName ?? null,
        announcementId: a.announcementId ?? null, // 稳定键（公告原文级抽取幂等 id 用）
      })
    }
    if (!body?.hasMore) break
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 300)) // 翻页礼貌间隔
  }
  return out
}

// ── cninfo 重述类公告清单（C2-1，只读清单）─────────────────────────────────
// 背景（五粮液「前期会计差错更正」缺口）：
// 事件库里的重述前数字曾把审计判据顶偏，需要一个「哪些公司出了更正/重述公告」的可核对清单。
// 实测依据（联网实测）——cninfo hisAnnouncement/query 的 searchkey 全文检索可用，
// 去掉 stock 参数即市场级扫描：
// searchkey=会计差错更正 & seDate=~→ totalRecordNum=484；
// 收窄 seDate=~→ 命中 000858 五粮液《关于前期会计差错更正的公告》

// 与 fetchCninfoAnnouncements 的关系：复用同一 POST 端点与响应字段，但**按票 + searchkey 组合
// 未实测**，故本函数固定走「市场级 searchkey 扫描 + 本地标题闸 + tickers 输出过滤」，不改原函数。
// 用途约束（方案红线）：产物是清单——消费方为 DB/dd 巡检与人工复核；**不进事件写路径、
// 不进 executeSweep 语料、不进 management_statements/预测 prompt**（前向链路需另批）。
const CNINFO_RESTATEMENT_SEARCHKEY = '会计差错更正' // 实测可用（市场级2026 YTD 484条）
const CNINFO_RESTATEMENT_TITLE_RE = /更正|追溯|重述|会计差错/ // 标题闸（宽口径，正文已由 searchkey 收窄）
const CNINFO_RESTATEMENT_BOARDS = ['szse', 'sse'] // 深市 + 沪市（北交所/新三板 column 未实测，不承诺）
const CNINFO_RESTATEMENT_PAGE_SIZE = 50 // 同 fetchCninfoAnnouncements 的页大小上限（>50 服务端截断）

/** 北京日（cninfo seDate 口径；本机/服务器时区与北京不同，不能用 fmtDay(Date.now())）。 */
function cninfoToday(offsetMs = 0) {
  return fmtDay(new Date(Date.now() + 8 * 3600_000 + offsetMs))
}

/** 重述类公告标题清洗：全文检索命中词常带 <em> 高亮标签，去标签 + 解实体 + 压空白。 */
function cleanCninfoTitle(raw) {
  return decodeEntities(String(raw ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

/**
 * 纯函数（无网络，测试直接注入行）：cninfo hisAnnouncement/query 的 announcements 行
 * → 重述类公告清单 `{ticker, date, title, url, org}`。
 *   - 标题闸：只留 CNINFO_RESTATEMENT_TITLE_RE 命中行（正文命中词已由 searchkey 预筛）；
 *   - ticker：secCode + board → `000858.SZ`/`.SS`（board 未知时 null，不猜交易所）；
 *   - date：announcementTime（epoch ms）→ ISO；since/endDate 按北京日闭区间二次过滤（兜底）；
 *   - url：adjunctUrl 相对路径 → static.cninfo.com.cn 直链（同 fetchCninfoAnnouncements），
 *     绝对 http(s) 原样，缺失 → disclosure 兜底页；
 *   - org：cninfo 机构代码 orgId（响应无该字段时 null）。
 * tickers 为输出过滤（接受 `000858.SZ` / `000858` 两种写法），不做按票查询（未实测）。
 */
function cninfoRestatementRows(rows, { board = null, tickers = null, since = null, endDate = null } = {}) {
  const want = Array.isArray(tickers) && tickers.length
    ? new Set(tickers.map((t) => String(t ?? '').trim().toUpperCase()).filter(Boolean))
    : null
  const sinceMs = since ? Date.parse(`${String(since).slice(0, 10)}T00:00:00+08:00`) : NaN
  const endMs = endDate ? Date.parse(`${String(endDate).slice(0, 10)}T23:59:59+08:00`) : NaN
  const suffix = board === 'szse' ? '.SZ' : board === 'sse' ? '.SS' : ''
  const out = []
  for (const a of Array.isArray(rows) ? rows : []) {
    const title = cleanCninfoTitle(a?.announcementTitle)
    if (!title || !CNINFO_RESTATEMENT_TITLE_RE.test(title)) continue
    const ts = Number(a?.announcementTime)
    if (!Number.isFinite(ts) || ts <= 0) continue
    if (Number.isFinite(sinceMs) && ts < sinceMs) continue
    if (Number.isFinite(endMs) && ts > endMs) continue
    const secCode = String(a?.secCode ?? '').trim()
    const ticker = /^\d{6}$/.test(secCode) && suffix ? `${secCode}${suffix}` : null
    if (want && !(want.has(ticker) || want.has(secCode))) continue
    const adj = String(a?.adjunctUrl ?? '')
    out.push({
      ticker,
      date: new Date(ts).toISOString(),
      title,
      url: /^https?:/i.test(adj)
        ? adj
        : adj
          ? `https://static.cninfo.com.cn/${adj}`
          : secCode
            ? `https://www.cninfo.com.cn/new/disclosure/stock?stockCode=${secCode}`
            : 'https://www.cninfo.com.cn/',
      org: a?.orgId ?? null,
    })
  }
  return out
}

/**
 * cninfo 重述类公告清单（C2-1）。市场级 searchkey 全文扫描（szse + sse 两板各翻页）→
 * 标题闸 → 去重（按 url）→ 按 date 降序。**只读清单，不写事件、不进 prompt。**
 * @param {string[]|null} tickers 输出过滤（可省，null=全市场）
 * @param {string|Date|number|null} since 起始日（YYYY-MM-DD / Date / epoch ms；省=近 365 天）
 * @param {string|Date|number|null} endDate 结束日（省=北京今日）
 * @param {number} maxPages 每板翻页上限（默认 40 × 50 条 = 2000 条/板，防异常翻页风暴）
 * @param {Function} fetchImpl 测试注入用（默认 fetchTimed；签名同 fetch）
 * @returns {Promise<Array<{ticker: string|null, date: string, title: string, url: string, org: string|null}>>}
 * 网络/HTTP 失败抛错（与 fetchCninfoAnnouncements 同口径，调用方自行非致命处理）。
 */
async function fetchCninfoRestatementAnnouncements({ tickers = null, since = null, endDate = null, maxPages = 40, fetchImpl = fetchTimed } = {}) {
  const sinceSafe = (() => {
    if (since == null) return cninfoToday(-365 * DAY_MS)
    const d = new Date(since)
    return Number.isFinite(+d) ? fmtDay(d) : cninfoToday(-365 * DAY_MS)
  })()
  const endSafe = (() => {
    if (endDate == null) return cninfoToday()
    const d = new Date(endDate)
    return Number.isFinite(+d) ? fmtDay(d) : cninfoToday()
  })()
  const seDate = `${sinceSafe}~${endSafe}`
  const out = []
  const seen = new Set()
  for (const board of CNINFO_RESTATEMENT_BOARDS) {
    for (let page = 1; page <= Math.max(1, maxPages); page++) {
      const params = new URLSearchParams({
        pageNum: String(page),
        pageSize: String(CNINFO_RESTATEMENT_PAGE_SIZE),
        column: board,
        tabName: 'fulltext',
        searchkey: CNINFO_RESTATEMENT_SEARCHKEY,
        seDate,
      })
      const res = await fetchImpl('https://www.cninfo.com.cn/new/hisAnnouncement/query', {
        method: 'POST',
        headers: {
          'User-Agent': RETRIEVAL_UA,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      })
      if (!res.ok) throw new Error(`cninfo restatement query failed (HTTP ${res.status})`)
      const body = await res.json().catch(() => null)
      const rows = Array.isArray(body?.announcements) ? body.announcements : []
      for (const row of cninfoRestatementRows(rows, { board, tickers, since: sinceSafe, endDate: endSafe })) {
        const key = row.url || `${row.ticker ?? ''}|${row.title}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(row)
      }
      if (!rows.length || !body?.hasMore) break
      await new Promise((r) => setTimeout(r, 300 + Math.random() * 300)) // 翻页礼貌间隔（同现模式）
    }
  }
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  return out
}

// ── 交易所公告源：HKEX 披露易（港股）+ NSE（印度）───────────────────────────

// HKEX/NSE 都只接受日期窗、单次返回全量——无按 ticker 过滤或翻页偏移能力，
// 故按天切片分批 GET（限窗口大小防触服务端条数上限），同一次 exchange 调用内
// 多 ticker 共享切片缓存（cache 参数），避免同一窗口重复拉取。
const HKEX_WINDOW_DAYS = 14 // rowRange 上限 10000 条；~490 条/日 → 14 天 ~7k 条，留足余量
const NSE_WINDOW_DAYS = 15 // 无条数上限迹象，切片只为控制单响应体积（~850 条/日）

/** startDay..endDay（含两端，YYYY-MM-DD）切成 ≤spanDays 的连续天片。 */
function dayWindows(startDay, endDay, spanDays) {
  const out = []
  const endMs = +new Date(`${endDay}T00:00:00Z`)
  if (!Number.isFinite(endMs)) return out
  let s = startDay
  for (let guard = 0; guard < 64; guard++) { // 3 个月回填 = 7 片，64 是硬防呆
    const sMs = +new Date(`${s}T00:00:00Z`)
    if (!Number.isFinite(sMs) || sMs > endMs) break
    const eMs = Math.min(sMs + (spanDays - 1) * DAY_MS, endMs)
    out.push({ s, e: fmtDay(new Date(eMs)) })
    s = fmtDay(new Date(eMs + DAY_MS))
  }
  return out
}

/** HKEX DATE_TIME：dd/MM/yyyy HH:mm（HKT=UTC+8，非 ISO）→ Date。 */
function parseHkDateTime(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return null
  const t = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4] - 8, +m[5]))
  return Number.isFinite(+t) ? t : null
}

/** HKEX 文本字段含 &#x2f; 类实体与 <br/> 标签：去标签 → 解实体 → 压空白。 */
function cleanHkexText(s) {
  return decodeEntities(String(s ?? '').replace(/<br\s*\/?>/gi, ' / ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

const NSE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** NSE 日期参数格式。实测 from_date/to_date 要数字月 dd-MM-yyyy（如 10-08-2026）；
 * dd-Mon-yyyy 会被静默接受但回 `{"data":[],"msg":"no data found"}`。 */
function fmtNseDay(day) {
  const d = new Date(`${fmtDay(new Date(day))}T00:00:00Z`)
  return Number.isFinite(+d)
    ? `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`
    : null
}

/** NSE an_dt：dd-Mon-yyyy HH:mm:ss（IST=UTC+5:30，非 ISO）→ Date。 */
function parseNseDateTime(s) {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return null
  const mon = NSE_MONTHS.indexOf(m[2])
  if (mon < 0) return null
  const t = new Date(Date.UTC(+m[3], mon, +m[1], +m[4], +m[5], +m[6]) - 5.5 * 3600 * 1000)
  return Number.isFinite(+t) ? t : null
}

/**
 * HKEX 披露易公告（港股）。GET titleSearchServlet，fromDate/toDate=YYYYMMDD 日期窗。
 * 实测坑：
 * ① result 是双层编码字符串——外层 JSON.parse 后 .result 仍是 JSON 字符串，需再
 *   parse 一次；② stockId/stockCode 参数被 servlet 忽略，必须客户端按 STOCK_CODE
 *   过滤；③ STOCK_CODE 是 5 位前导零（如 01211），多股用 <br/> 分隔
 *   （01211<br/>81211，尾 8xxx 为人民币柜台，前导零 pad 匹配天然排除）；④ rowRange
 *   是"前 N 条"上限而非分页偏移，且省略时默认只回 100 条——必须显式 rowRange=10000，
 *   窗口 >约 20 天会触顶截断 → 内部按 14 天切片保证全量；⑤ DATE_TIME 是
 *   dd/MM/yyyy HH:mm（HKT，非 ISO）；⑥ 文本字段含 &#x2f; 实体与 <br/> 标签。
 * FILE_LINK 相对路径（/listedco/...）拼 https://www1.hkexnews.hk 前缀（实测可下载）。
 */
async function fetchHkexAnnouncements(stockCode, { startDate, endDate, max = 60, cache } = {}) {
  const code = String(stockCode ?? '').trim().toUpperCase().padStart(5, '0') // 1211 → 01211
  if (!/^\d{5}$/.test(code)) return []
  const endDay = fmtDay(new Date(endDate && Number.isFinite(+new Date(endDate)) ? endDate : Date.now()))
  const startDay = fmtDay(new Date(startDate && Number.isFinite(+new Date(startDate)) ? startDate : Date.now() - 30 * DAY_MS))
  const windows = dayWindows(startDay, endDay, HKEX_WINDOW_DAYS)
  const out = []
  for (const w of windows) {
    const key = `hkex|${w.s}|${w.e}`
    let rows = cache?.has(key) ? cache.get(key) : null
    if (rows === null) {
      const params = new URLSearchParams({
        sortDir: '0', sortByOptions: 'DateTime', category: '0', market: 'SEHK',
        documentType: '-1', fromDate: w.s.replaceAll('-', ''), toDate: w.e.replaceAll('-', ''),
        searchType: '0', t1code: '-2', t2Gcode: '-2', t2code: '-2', lang: 'zh',
        rowRange: '10000', // 省略默认只回 100 条；这是"前 N 条"上限，不是分页偏移
      })
      const res = await fetchTimed(`https://www1.hkexnews.hk/search/titleSearchServlet.do?${params}`, {
        headers: { 'User-Agent': RETRIEVAL_UA },
      })
      if (!res.ok) throw new Error(`HKEX announcements failed (HTTP ${res.status})`)
      const outer = await res.json().catch(() => null)
      let inner = []
      try { inner = typeof outer?.result === 'string' ? JSON.parse(outer.result) : [] } catch { /* 双层编码解析失败按空处理 */ }
      rows = Array.isArray(inner) ? inner : []
      if (outer?.hasNextRow) console.log(`[retrieval] HKEX ${w.s}→${w.e} hit rowRange cap (hasNextRow), ${rows.length} rows may be truncated`)
      cache?.set(key, rows)
    }
    for (const r of rows) {
      // STOCK_CODE 多股 <br/> 分隔；两侧都 pad 到 5 位比较（港股代码带前导零）
      const segs = String(r?.STOCK_CODE ?? '').split(/<br\s*\/?>/i).map((s) => s.trim().toUpperCase().padStart(5, '0'))
      if (!segs.includes(code)) continue
      const ts = parseHkDateTime(r?.DATE_TIME)
      if (!ts) continue
      if (+ts < +new Date(startDay) || +ts > +new Date(`${endDay}T23:59:59Z`)) continue
      const title = cleanHkexText(r?.TITLE)
      if (!title) continue
      const fileLink = String(r?.FILE_LINK ?? '')
      out.push({
        title: compactText('[港交所公告]', title),
        url: fileLink
          ? `https://www1.hkexnews.hk${fileLink.startsWith('/') ? '' : '/'}${fileLink}`
          : 'https://www1.hkexnews.hk/search/titlesearch.xhtml',
        domain: '港交所披露易 HKEX',
        source: 'hkex-announcements',
        seendate: ts.toISOString(),
        image: null,
        announcementType: cleanHkexText(r?.LONG_TEXT) || null,
        secCode: segs.find((s) => s === code) ?? code,
        secName: cleanHkexText(r?.STOCK_NAME) || null,
      })
    }
    if (windows.length > 1) await new Promise((r) => setTimeout(r, 300 + Math.random() * 400)) // 多片时礼貌间隔
  }
  return out.slice(0, max)
}

/**
 * NSE 公司公告（印度）。GET /api/corporate-announcements?index=equities&from_date=dd-MM-yyyy。
 * 无需 cookie（/api 开放，浏览器 UA 即可）；page 参数被忽略，日期窗单次全量回
 * ~850 条/日；窗口过大单响应可达数 MB → 按 15 天切片。attchmntText 是官方公告
 * 摘要（免 PDF 解析），保留为 announcementText 供 LLM；an_dt=dd-Mon-yyyy
 * HH:mm:ss（IST=UTC+5:30，非 ISO）；attchmntFile 为绝对 https 直链。
 */
async function fetchNseAnnouncements(ticker, { startDate, endDate, max = 60, cache } = {}) {
  const symbol = String(ticker ?? '').toUpperCase().replace(/\.NS$/, '').trim() // TCS.NS → TCS
  if (!/^[A-Z0-9&.-]{1,15}$/.test(symbol)) return []
  const endDay = fmtDay(new Date(endDate && Number.isFinite(+new Date(endDate)) ? endDate : Date.now()))
  const startDay = fmtDay(new Date(startDate && Number.isFinite(+new Date(startDate)) ? startDate : Date.now() - 30 * DAY_MS))
  const windows = dayWindows(startDay, endDay, NSE_WINDOW_DAYS)
  const out = []
  for (const w of windows) {
    const key = `nse|${w.s}|${w.e}`
    let rows = cache?.has(key) ? cache.get(key) : null
    if (rows === null) {
      const from = fmtNseDay(w.s)
      const to = fmtNseDay(w.e)
      if (!from || !to) break
      const res = await fetchTimed(
        `https://www.nseindia.com/api/corporate-announcements?index=equities&from_date=${from}&to_date=${to}&period=company`,
        { headers: { 'User-Agent': RETRIEVAL_UA } },
      )
      if (!res.ok) throw new Error(`NSE announcements failed (HTTP ${res.status})`)
      const body = await res.json().catch(() => null)
      rows = Array.isArray(body) ? body : []
      cache?.set(key, rows)
    }
    for (const r of rows) {
      if (String(r?.symbol ?? '').toUpperCase() !== symbol) continue
      const ts = parseNseDateTime(r?.an_dt)
      if (!ts) continue
      if (+ts < +new Date(startDay) || +ts > +new Date(`${endDay}T23:59:59Z`)) continue
      const text = String(r?.attchmntText ?? '').replace(/\s+/g, ' ').trim()
      out.push({
        title: text
          ? `[NSE公告] · ${text.length > 120 ? `${text.slice(0, 117)}...` : text}`
          : compactText('[NSE公告]', r?.desc),
        url: /^https?:/i.test(String(r?.attchmntFile ?? ''))
          ? r.attchmntFile
          : 'https://www.nseindia.com/companies-listing/corporate-filings-announcements',
        domain: 'NSE corporate announcements',
        source: 'nse-announcements',
        seendate: ts.toISOString(),
        image: null,
        announcementType: r?.desc ?? null,
        announcementText: text || null,
        secCode: symbol,
        secName: r?.sm_name ?? null,
      })
    }
    if (windows.length > 1) await new Promise((r) => setTimeout(r, 300 + Math.random() * 400)) // 多片时礼貌间隔
  }
  return out.slice(0, max)
}

/**
 * 个股专题的交易所公告源路由：.AX → ASX、.SS/.SZ → cninfo、.HK → HKEX 披露易、
 * .NS → NSE，其余（美股/ADR）交给 SEC EDGAR。与 SEC 同模式（免费、失败非致命），
 * 串行 + 礼貌间隔访问。startDate/endDate 覆盖整个回填区间；刷新时给最近 30 天窗口。
 */
async function exchangeAnnouncementsForTickers(tickers, { startDate, endDate, max = 24 } = {}) {
  const list = [...new Set((tickers ?? []).map((t) => String(t).trim()).filter(Boolean))]
  if (!list.length) return []
  const out = []
  const hkexCache = new Map() // 同一次调用内多只港股共享日期窗切片结果
  const nseCache = new Map()
  for (const t of list) {
    const upper = t.toUpperCase()
    try {
      if (upper.endsWith('.AX')) {
        const code = upper.slice(0, -3)
        if (!/^[A-Z0-9]{3,6}$/.test(code)) continue
        out.push(...await fetchAsxAnnouncements(code, { startDate, endDate }))
      } else if (upper.endsWith('.SS') || upper.endsWith('.SZ')) {
        const secCode = upper.slice(0, -3)
        if (!/^\d{6}$/.test(secCode)) continue
        out.push(...await fetchCninfoAnnouncements(secCode, upper.endsWith('.SS') ? 'sse' : 'szse', { startDate, endDate }))
        // 东财公告并列补位（接入，benchmark）：6 位代码直查、
        // 无需 cninfo 的 orgId 拼接；失败由外层 catch 非致命处理（与 cninfo 同待遇）。
        out.push(...await fetchEastmoneyAnnouncements(secCode, { from: startDate, to: endDate }))
      } else if (upper.endsWith('.HK')) {
        const code = upper.slice(0, -3)
        if (!/^\d{1,5}$/.test(code)) continue
        out.push(...await fetchHkexAnnouncements(code, { startDate, endDate, cache: hkexCache }))
      } else if (upper.endsWith('.NS')) {
        const code = upper.slice(0, -3)
        if (!/^[A-Z0-9&.-]{1,15}$/.test(code)) continue
        out.push(...await fetchNseAnnouncements(code, { startDate, endDate, cache: nseCache }))
      }
    } catch (err) {
      console.log(`[sweep] exchange announcements ${t} failed (non-fatal): ${err.message}`)
    }
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 400)) // 各源均无 quota 迹象，仍保持低并发
  }
  return dedupeArticleLike(out).sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate)).slice(0, max)
}

const normalizedHeadline = a => a.title?.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
const articleKey = a => a.url || normalizedHeadline(a)

function dedupeArticleLike(items) {
  return uniqueArticles(items, articleKey)
}

// 按输入顺序保留首条。专题优先按链接，宏观头条优先按 guid，全站头条按标题。
function uniqueArticles(items, keyOf) {
  const seen = new Set()
  const out = []
  for (const a of items) {
    const key = keyOf(a)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(a)
  }
  return out
}

// ── EODHD 新闻（付费英文聚合源，接入）────────────────────
// 个股 sweep 的英文文章补充源：ASX 主力补充、港股大票英文稿补充；A股预期稀薄
// （茅台 6 年 43 条）如实不强求。与 Google News RSS 英文稿并行（追加非替换），
// 合并后走现有去重 + LLM 结构化。请求走 eodhd.mjs 的 fetchEodNews（复用其
// key/域名/礼貌限流/重试），此处只做文章形状适配 + 软日配额 + 请求缓存。
// docs 计费 5 calls/请求 + 5/ticker（≈10 calls/只）；软配额按请求数计。
const EODHD_NEWS_DAILY_CAP = LIMITS.eodhd.newsDailyCap
const EODHD_NEWS_CACHE_TTL_MS = LIMITS.eodhd.newsCacheTtlMs
let eodNewsDay = { day: '', count: 0 } // 进程内日软配额（与 mediastack 同口径的 meterToday 滚动；软上限重启归零可接受）
const eodNewsCache = new Map() // `ticker|from|to|limit` → { at, items }

function eodNewsUnderCap() {
  const day = meterToday()
  if (eodNewsDay.day !== day) eodNewsDay = { day, count: 0 }
  return eodNewsDay.count < EODHD_NEWS_DAILY_CAP
}

// ── 全站新闻日刷持久缓存（检索/LLM解耦）────────────
// 用闲置 EODHD 包月额度（100k calls/天、不按量计费）按固定节奏把全部 tracked
// 个股的 EODHD 英文新闻拉进持久缓存（eodhd-news-cache.json，与 backfill-cache.json
// 同款进程内读写 + 原子落盘；文件路径可用 EODHD_NEWS_CACHE_FILE 覆盖——测试
// 隔离/灾难重建用）。
// 键 = 站内 ticker（大写）。条目 { fetchedAt, from, to, complete, coveredFrom, articles }：
//   from/to = 最近一次日刷的整窗（默认 30 天 = cron 刷新窗口同宽）；
//   complete = 该窗内翻页到尽头（false = 超密集票只保留 newest maxArticles，
//     覆盖区间从窗口起点退化为 coveredFrom）；
//   coveredFrom = 可完整服务的覆盖起点（complete ? from : 最老保留文章日期）——
//     保留集恒为 newest 连续段，[coveredFrom, today] 内无洞。
// 每轮日刷整窗替换（无跨轮拼接 → 无洞）；单只失败保留旧条目（超 staleMs 后调用方
// 自然降级 live）。只由日刷写入——live 请求结果不写此缓存（仍走 eodNewsCache 2h
// 进程内请求缓存），两种缓存职责分离、语义不打架。
const EOD_NEWS_CACHE_FILE = process.env.EODHD_NEWS_CACHE_FILE || join(__dirname, '..', '..', 'eodhd-news-cache.json')
let eodNewsPersistCache
try {
  eodNewsPersistCache = JSON.parse(readFileSync(EOD_NEWS_CACHE_FILE, 'utf8'))
} catch {
  eodNewsPersistCache = { _meta: {} }
}
if (!eodNewsPersistCache || typeof eodNewsPersistCache !== 'object' || Array.isArray(eodNewsPersistCache)) {
  eodNewsPersistCache = { _meta: {} }
}

function saveEodNewsPersistCache() {
  const tmp = `${EOD_NEWS_CACHE_FILE}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(eodNewsPersistCache))
    renameSync(tmp, EOD_NEWS_CACHE_FILE)
  } catch { /* 写失败不阻断（下轮日刷重写） */ }
}

/** /api/health 的 eodhd.newsPrefetch 字段：最近一轮日刷批次统计 + 缓存条目数。 */
export function eodhdNewsPrefetchStatus() {
  const meta = eodNewsPersistCache?._meta ?? {}
  const cachedTickers = Object.keys(eodNewsPersistCache ?? {}).filter((k) => k !== '_meta').length
  return { enabled: LIMITS.eodhd.newsPrefetch.enabled, cachedTickers, ...(meta.lastRun ?? {}) }
}

/**
 * 全站日刷（检索/LLM解耦）：把每只 ticker 最近 windowDays 天的 EODHD 英文
 * 新闻整窗拉进持久缓存。纯检索：不调 LLM、不受避峰/LLM 预算门控（调用方放 cron
 * 非 LLM 维护区）。逐只串行（eodhd.mjs 内置 50ms 节流 + tickerGapMs 只间间隔，
 * ≈ ≤7 req/s ≪ 1200 rpm）；单只失败非致命（保留旧缓存条目，超 staleMs 由调用
 * 路径自然降级 live）；幂等 = 整窗替换 + URL 去重，重复运行不产生重复文章、
 * newArticles 只计净新增。skip 集合（eodhd-no-coverage.json 的 EOD 无覆盖票）
 * 跳过；SPOT-* 等 siteToEod 无映射票由 fetchEodNews 返回 UNSUPPORTED 非致命兜底。
 * 超 maxRunMs 早停（下轮间隔后接续）。请求计数进 eodNewsDay 软日配额 +
 * eodhd.mjs 的 eodhd-usage.json 台账（每次 eodGet 自动记账）。
 * 返回 { tried, fetched, skipped, failed, requests, newArticles, stoppedEarly }。
 */
async function prefetchEodhdNewsCache(tickers, { skip = new Set(), maxRunMs = LIMITS.eodhd.newsPrefetch.maxRunMs } = {}) {
  const cfg = LIMITS.eodhd.newsPrefetch
  const list = [...new Set((tickers ?? []).map((t) => String(t).trim().toUpperCase()).filter(Boolean))]
  const out = { tried: 0, fetched: 0, skipped: 0, failed: 0, requests: 0, newArticles: 0, stoppedEarly: false }
  // 退出路径纪律（体检静默陈旧治本）：**每条出口都记 lastRun**。
  // 空宇宙若提前返回而不记，`at` 会冻结在上一轮（看似"批次停更"），而 DB 游标/
  // lastAttemptAt 照常推进 ⇒ /api/health 的 eodNewsPrefetchHealthProbe 判据
  // 「at 旧而 lastAttemptAt 新 ⇒ 批次在跑但一直失败」读出来是**错的**（本轮既没失败
  // 没跑），症状与线上 「看似静默停更」一模一样。记 lastRun 后
  // 「确实尝试过、结果为空」（at 新 + tried=0）与「从未尝试」（无 lastRun，at 字段缺）
  // 可区分。本函数只动这一处：out 内容与对外的成功/失败语义均不变。
  const recordLastRun = () => {
    eodNewsPersistCache._meta = { ...(eodNewsPersistCache._meta ?? {}), lastRun: { at: new Date().toISOString(), ...out } }
    saveEodNewsPersistCache()
  }
  if (!list.length) { recordLastRun(); return out } // 空宇宙：确实尝试过、结果为空
  const fromStr = fmtDay(new Date(Date.now() - cfg.windowDays * DAY_MS))
  const toStr = fmtDay(new Date())
  const PAGE_SIZE = LIMITS.eodhd.newsPageSize
  const startedAt = Date.now()
  const articleKey = (a) => a.url || a.title?.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))
  for (const t of list) {
    if (Date.now() - startedAt > maxRunMs) {
      out.stoppedEarly = true
      console.log(`[eodhd-news-prefetch] wall-clock cap reached, stopping early (${out.tried}/${list.length} done)`)
      break
    }
    if (skip.has(t)) { out.skipped++; continue }
    if (!eodNewsUnderCap()) {
      out.stoppedEarly = true
      console.log(`[eodhd-news-prefetch] daily soft cap reached (${eodNewsDay.count}/${EODHD_NEWS_DAILY_CAP} requests), stopping`)
      break
    }
    out.tried++
    const prev = eodNewsPersistCache[t]
    const prevKeys = new Set((prev?.articles ?? []).map(articleKey).filter(Boolean))
    const items = []
    let complete = false
    let failed = false
    let offset = 0
    while (eodNewsUnderCap()) {
      const r = await fetchEodNews(t, { from: fromStr, to: toStr, limit: PAGE_SIZE, offset })
        .catch((err) => ({ ok: false, code: 'NETWORK', error: String(err?.message ?? err) }))
      eodNewsDay.count++
      out.requests++
      if (!r.ok) {
        out.failed++
        failed = true
        console.log(`[eodhd-news-prefetch] ${t} page@${offset} failed (non-fatal): ${r.error ?? r.code}`)
        break
      }
      const page = adaptEodNewsItems(r)
      items.push(...page)
      if (page.length < PAGE_SIZE) { complete = true; break }
      if (items.length >= cfg.maxArticles) break
      offset += PAGE_SIZE
    }
    if (failed) {
      await sleepMs(cfg.tickerGapMs)
      continue // 失败：保留旧缓存条目（新旧都不写，超 staleMs 自然降级 live）
    }
    const kept = dedupeArticleLike(items)
      .sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
      .slice(-cfg.maxArticles)
    const newArticles = kept.filter((a) => !prevKeys.has(articleKey(a))).length
    // 落盘剥离正文（content 只供进程内 sourceQuote 校验，见 adaptEodNewsItems）——
    // 暖缓存命中路径的正文校验自然降级为 unchecked（verifyEventQuotes 口径），不拒收。
    eodNewsPersistCache[t] = {
      fetchedAt: new Date().toISOString(),
      from: fromStr,
      to: toStr,
      complete,
      coveredFrom: complete ? fromStr : String(kept[0]?.seendate ?? '').slice(0, 10),
      articles: kept.map(({ content, contentTruncated, ...rest }) => rest),
    }
    out.fetched++
    out.newArticles += newArticles
    if (list.length > 1) await sleepMs(cfg.tickerGapMs)
  }
  recordLastRun()
  return out
}

/** EODHD 新闻日期归一：ISO 8601 直通；空格分隔（" 06:18:05"）按 UTC 兜底。 */
function eodNewsDate(s) {
  const raw = String(s ?? '').trim()
  if (!raw) return null
  const d = new Date(raw)
  if (Number.isFinite(+d)) return d.toISOString()
  const iso = raw.replace(' ', 'T')
  if (!/^\d{4}-\d{2}-\d{2}T/.test(iso)) return null
  const d2 = new Date(/Z$|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`)
  return Number.isFinite(+d2) ? d2.toISOString() : null
}

/**
 * 个股专题的 EODHD 英文新闻：把 ticker 映射到 EODHD 代码（siteToEod 在
 * fetchEodNews 内完成，SPOT-* 返回 UNSUPPORTED 跳过），按 from/to 窗口拉取，
 * 归一为站内 article 形状（title/url/domain/seendate/source/image）。串行 +
 * eodhd.mjs 内置 50ms 礼貌间隔；失败非致命（逐票跳过）。domain 取原文链接
 * 主机名（GuruFocus/SeekingAlpha 系真实信源名，供 prompt 与事件信源展示）。
 *
 * 分页（全历史回填）：offset 逐页拉（limit=newsPageSize/页，API
 * 新→旧排序已实测确认），凑满 maxArticles 或到尽头即停；每页 = 1 次请求计入
 * 软日配额（与旧口径同）。请求缓存只存翻到尽头的完整窗口（key 含 from|to），
 * maxArticles 只是最终裁剪——同窗口不同 maxArticles 共享同一缓存条目。
 * 返回按日期升序取最近 maxArticles 条（此前旧实现取的是最旧 40 条）。
 *
 * 日刷暖缓存（检索/LLM解耦）：请求窗口被新鲜持久缓存
 * 覆盖时整段从缓存服务（零 API 请求），覆盖条件见函数体内注释；usePrefetched
 * 与 prefetchedFloor 由 executeSweep 的增量 repeat backfill 传入。
 */
/** EODHD news 条目 → 站内 article 形状（title/url/domain/source/seendate/image）。
 *  content：API 响应自带全文（零额外请求）——随对象附上，供 structuring.mjs
 * verifyEventQuotes 的事件 sourceQuote 原文级校验；只存进程内，
 *  持久缓存落盘时由 prefetchEodhdNewsCache 剥离（防 eodhd-news-cache.json 膨胀）。
 *  超出 EOD_NEWS_CONTENT_CAP 截断并标 contentTruncated——截断正文里检索不到的
 *  quote 只降级不拒收（防尾部误杀真实事件，口径见 verifyEventQuotes）。 */
const EOD_NEWS_CONTENT_CAP = 8000
function adaptEodNewsItems(r) {
  const hostOf = (u) => {
    try { return new URL(u).hostname.replace(/^www\./, '') } catch { return 'EODHD News' }
  }
  return (r?.items ?? [])
    .map((it) => {
      const url = String(it?.link ?? '').trim() || null
      const content = typeof it?.content === 'string' ? it.content.trim() : ''
      return {
        title: String(it?.title ?? '').trim(),
        url,
        domain: url ? hostOf(url) : 'EODHD News',
        source: 'eodhd-news',
        seendate: eodNewsDate(it?.date),
        image: null,
        ...(content
          ? {
              content: content.slice(0, EOD_NEWS_CONTENT_CAP),
              contentTruncated: content.length > EOD_NEWS_CONTENT_CAP,
            }
          : {}),
      }
    })
    .filter((a) => a.title && a.seendate && (!a.url || !isJunkUrl(a.url)))
}

async function eodhdNewsForTickers(tickers, { from, to, maxArticles = 40, usePrefetched = false, prefetchedFloor = null } = {}) {
  const list = [...new Set((tickers ?? []).map((t) => String(t).trim()).filter(Boolean))]
  if (!list.length) return []
  const PAGE_SIZE = LIMITS.eodhd.newsPageSize
  const out = []
  const prefetchCfg = LIMITS.eodhd.newsPrefetch
  for (const t of list) {
    const fromStr = from ? String(from).slice(0, 10) : ''
    const toStr = to ? String(to).slice(0, 10) : ''
    const cacheKey = `${t}|${fromStr}|${toStr}|${PAGE_SIZE}`
    const now = Date.now()
    for (const [k, e] of eodNewsCache) if (now - e.at >= EODHD_NEWS_CACHE_TTL_MS) eodNewsCache.delete(k)
    let items = null
    let servedFromPrefetch = false
    // ── 日刷暖缓存优先 ──────────────────────────────────────────────────
    // 命中（新鲜 + 覆盖请求窗口）时整段从持久缓存出，零 API 请求；未命中/不新鲜
    // → 原 live 分页路径照旧（软配额/2h 请求缓存语义不变）。
    // 空条目（窗口内零文章，A股稀疏票常态）不走暖缓存、回落 live+2h 请求缓存——
    // 保守：不把「零文章」当完整覆盖断言，行为与日刷上线前完全一致。
    // 服务条件：
    //   - 常规刷新（usePrefetched=false）：coveredFrom ≤ from（缓存完整覆盖请求窗口）。
    //     cron 刷新窗口（30d）与日刷窗口同宽 → 首轮日刷后即全量命中。
    //   - 增量 repeat backfill（usePrefetched=true + prefetchedFloor=structuredUntil）：
    //     coveredFrom ≤ floor-1 天（缓存完整覆盖「下游增量过滤会保留的全部区间」——
    //     seendate > floor-1 天的文章必在缓存内，服务缓存与 live 对下游等价；
    //     沉睡专题 floor 旧、缓存覆盖不足时降级 live，防漏结构中间期）。
    const pEntry = eodNewsPersistCache?.[String(t).toUpperCase()]
    const pFresh = pEntry && prefetchCfg.enabled && Array.isArray(pEntry.articles) && pEntry.articles.length
      && now - +new Date(pEntry.fetchedAt) < prefetchCfg.staleMs
    if (pFresh) {
      let serve
      if (usePrefetched) {
        const coverStart = String(pEntry.coveredFrom ?? pEntry.from ?? '').slice(0, 10)
        const floor = prefetchedFloor ? String(prefetchedFloor).slice(0, 10) : ''
        const floorMs = floor ? +new Date(floor) : NaN
        const floorMinus1 = Number.isFinite(floorMs) ? fmtDay(new Date(floorMs - DAY_MS)) : ''
        serve = !coverStart || !floorMinus1 || coverStart <= floorMinus1
      } else {
        serve = !fromStr || String(pEntry.coveredFrom ?? pEntry.from ?? '') <= fromStr
      }
      if (serve) {
        items = pEntry.articles.filter((a) => (!fromStr || (a.seendate ?? '') >= fromStr) && (!toStr || (a.seendate ?? '').slice(0, 10) <= toStr))
        servedFromPrefetch = true
        console.log(`[eodhd-news] ${t} warm-cache hit: ${items.length} prefetched articles (zero API requests)`)
      }
    }
    if (!servedFromPrefetch) {
      if (!eodNewsUnderCap()) {
        console.log(`[eodhd-news] daily soft cap reached (${eodNewsDay.count}/${EODHD_NEWS_DAILY_CAP} requests), skipping remaining tickers`)
        break
      }
      const cached = eodNewsCache.get(cacheKey)
      if (cached && now - cached.at < EODHD_NEWS_CACHE_TTL_MS) {
        items = cached.items
      } else {
        items = []
        let complete = false
        let offset = 0
        // 逐页拉：API 新→旧排序（实测确认），凑满 maxArticles 即得最近
        // maxArticles 条可早停；翻到尽头（整页 < PAGE_SIZE）才进缓存（完整窗口）。
        while (eodNewsUnderCap()) {
          const r = await fetchEodNews(t, { from: fromStr, to: toStr, limit: PAGE_SIZE, offset }).catch((err) => ({ ok: false, code: 'NETWORK', error: String(err?.message ?? err) }))
          eodNewsDay.count++
          if (!r.ok) {
            console.log(`[eodhd-news] ${t} page@${offset} failed (non-fatal): ${r.error ?? r.code}`)
            break
          }
          const page = adaptEodNewsItems(r)
          items.push(...page)
          if (page.length < PAGE_SIZE) { complete = true; break }
          if (items.length >= maxArticles) break
          offset += PAGE_SIZE
        }
        if (complete) eodNewsCache.set(cacheKey, { at: now, items })
      }
    }
    for (const a of items) out.push(a)
  }
  return dedupeArticleLike(out)
    .sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
    .slice(-maxArticles)
}

// ── 中文免费新闻源：东财搜索 + 东财公告 + 新浪搜索（benchmark实测接入）──
// 实测结论
//   东财搜索 = 中文第一主源（相关度 85-100%，mediastack 冻结后的中文补位，mediaName
//     高频含财联社/证券时报/一财等一手转载 → 间接覆盖财联社电报）；
//   东财公告 = A 股一手公告源，6 位代码直查（cninfo 需 orgId 拼接），与 cninfo 并列补位；
//   新浪搜索 = 交叉兜底，title 内 <font color='red'>…</font> 高亮可作相关性过滤信号。
// 诚实边界（benchmark）：
//   ① 生产 IP 可达性未验证——本机（墨尔本）实测通过，香港 ECS→大陆 CDN 需上线后探针；
//   ② 英文关键词分词差（Group/Lithium/"必"误配实证）——只喂中文查询，英文走 GNews/GDELT；
// ③ 接口非官方文档化（实测形态已固化），失败一律非致命日志 + 上层兜底源。

const EM_DAILY_CAP = LIMITS.retrieval.eastmoney.dailySoftCap
const EM_CACHE_TTL_MS = LIMITS.retrieval.eastmoney.requestCacheMs
const SINA_DAILY_CAP = LIMITS.retrieval.sina.dailySoftCap
const SINA_CACHE_TTL_MS = LIMITS.retrieval.sina.requestCacheMs
let emDay = { day: '', count: 0 } // 进程内日软配额（与 eodhdNews 同口径：meterToday 滚动，重启归零可接受）
let sinaDay = { day: '', count: 0 }
const emCache = new Map() // URL → { at, body }（搜索与公告共享东财配额与缓存）
const sinaCache = new Map()

/** 中文查询判定：东财/新浪英文分词差（benchmark 实证），接入层只喂中文。 */
function isChineseQuery(q) {
  return /[\u4e00-\u9fff]/.test(String(q ?? ''))
}

function cnSourceUnderCap(dayState, cap) {
  const day = meterToday()
  if (dayState.day !== day) { dayState.day = day; dayState.count = 0 }
  return dayState.count < cap
}

/**
 * 请求级缓存 + 日软配额门控的 JSON 抓取。命中缓存不计配额（按实际网络请求计）。
 * jsonp=true 时剥 `cb(...)` 外壳。配额超限返回 { capped: true }（调用方跳过并记日志）。
 */
async function cachedCnFetch(url, { cache, ttlMs, dayState, cap, jsonp = false }) {
  const now = Date.now()
  for (const [k, e] of cache) if (now - e.at >= ttlMs) cache.delete(k)
  const cached = cache.get(url)
  if (cached && now - cached.at < ttlMs) return { body: cached.body, capped: false, cached: true }
  if (!cnSourceUnderCap(dayState, cap)) return { body: null, capped: true, cached: false }
  dayState.count++
  const res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const text = await res.text()
  const body = jsonp
    ? JSON.parse(text.replace(/^[^(]*\(/, '').replace(/\)\s*;?\s*$/, ''))
    : JSON.parse(text)
  cache.set(url, { at: now, body })
  return { body, capped: false, cached: false }
}

/** 东财日期归一："12:14:00"（北京时间，无时区）→ ISO。 */
function cnNewsDate(s) {
  const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)$/.exec(String(s ?? '').trim())
  if (!m) return null
  const d = new Date(`${m[1].replace(' ', 'T')}+08:00`)
  return Number.isFinite(+d) ? d.toISOString() : null
}

/**
 * 东财搜索（中文主源）。免费 JSONP 直链、相关度排序（sort=default 实测远优于
 * sort=time，后者按时间排但全文匹配稀释）。无日期范围参数（benchmark 实测
 * begin/endDateTime 被忽略）——窗口靠翻页 + 客户端按 date 过滤；30 天 ≈ 3 页 × 50
 * （benchmark）。window = 回溯天数。
 */
async function fetchEastmoneySearch(query, { window = 30, pageSize = 50, maxPages = LIMITS.retrieval.eastmoney.searchMaxPages } = {}) {
  const q = String(query ?? '').trim()
  if (!q || !isChineseQuery(q)) return []
  const cutoff = Date.now() - Math.max(1, Number(window) || 30) * DAY_MS
  const out = []
  for (let page = 1; page <= maxPages; page++) {
    const param = {
      uid: '', keyword: q, type: ['cmsArticleWebOld'],
      client: 'web', clientType: 'web', clientVersion: 'curr',
      param: {
        cmsArticleWebOld: {
          searchScope: 'default', sort: 'default', pageIndex: page, pageSize, preTag: '', postTag: '',
        },
      },
    }
    const url = `https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param=${encodeURIComponent(JSON.stringify(param))}`
    const { body, capped, cached } = await cachedCnFetch(url, {
      cache: emCache, ttlMs: EM_CACHE_TTL_MS, dayState: emDay, cap: EM_DAILY_CAP, jsonp: true,
    }).catch((err) => {
      console.log(`[eastmoney] search page ${page} failed (non-fatal): ${err.message}`)
      return { body: null, capped: false, cached: false }
    })
    if (capped) {
      console.log(`[eastmoney] daily soft cap reached (${emDay.count}/${EM_DAILY_CAP} requests), skipping`)
      break
    }
    if (!body) break
    const rows = Array.isArray(body?.result?.cmsArticleWebOld) ? body.result.cmsArticleWebOld : []
    if (!rows.length) break
    for (const r of rows) {
      const seendate = cnNewsDate(r?.date)
      const ts = seendate ? +new Date(seendate) : NaN
      if (!Number.isFinite(ts) || ts < cutoff) continue
      const url = String(r?.url ?? '').trim()
      if (!r?.title || !url || isJunkUrl(url)) continue
      let domain = null
      try { domain = new URL(url).hostname.replace(/^www\./, '') } catch { /* keep null */ }
      out.push({
        title: String(r.title).trim(),
        url,
        domain,
        source: String(r?.mediaName ?? '').trim() || domain || '东方财富',
        seendate,
        image: null,
      })
    }
    if (!cached) await new Promise((r) => setTimeout(r, 250 + Math.random() * 250)) // 大陆站点礼貌间隔（仅真实请求）
  }
  return dedupeArticleLike(out).sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
}

/**
 * 东财公告（A股）：6 位代码直查交易所公告，与 cninfo 并列补位。响应
 * data.list[] 带 title/title_ch/notice_date/art_code/codes[]；无日期窗参数——
 * 按 notice_date 客户端过滤，列表时间倒序，整页越窗即停（更深页只会更旧）。
 * 详情页 URL 形态 https://data.eastmoney.com/notices/detail/{code}/{art_code}.html
 * （本机实测200，生产探针时再复核）。
 */
async function fetchEastmoneyAnnouncements(ticker, { from, to, pageSize = 50, maxPages = LIMITS.retrieval.eastmoney.annMaxPages } = {}) {
  const raw = String(ticker ?? '').toUpperCase()
  // 公告原文级抽取（announcement-statements.mjs）扩展：支持 .HK（ann_type=H、
  // 5 位前导零，实测 02899 有效）——东财公告内容 API 对 A股/港股都回分页数字化全文，
  // 是公告正文当前唯一免费文本源。
  const isH = /\.HK$/.test(raw)
  const code = raw.replace(/\.(SS|SZ|HK)$/, '').trim()
  if (!(/^\d{6}$/.test(code) || (isH && /^\d{1,5}$/.test(code)))) return []
  const stockList = isH ? code.padStart(5, '0') : code
  const annType = isH ? 'H' : 'A'
  const fromMs = from ? +new Date(String(from).length === 10 ? `${from}T00:00:00+08:00` : from) : NaN
  const toMs = to ? +new Date(String(to).length === 10 ? `${to}T23:59:59+08:00` : to) : NaN
  const out = []
  for (let page = 1; page <= maxPages; page++) {
    const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${pageSize}&page_index=${page}&ann_type=${annType}&client_source=web&stock_list=${stockList}`
    const { body, capped, cached } = await cachedCnFetch(url, {
      cache: emCache, ttlMs: EM_CACHE_TTL_MS, dayState: emDay, cap: EM_DAILY_CAP,
    }).catch((err) => {
      console.log(`[eastmoney] announcements ${code} page ${page} failed (non-fatal): ${err.message}`)
      return { body: null, capped: false, cached: false }
    })
    if (capped) {
      console.log(`[eastmoney] daily soft cap reached (${emDay.count}/${EM_DAILY_CAP} requests), skipping`)
      break
    }
    if (!body) break
    const rows = Array.isArray(body?.data?.list) ? body.data.list : []
    if (!rows.length) break
    let pageOlder = 0
    for (const r of rows) {
      const seendate = cnNewsDate(r?.notice_date)
      const t = seendate ? +new Date(seendate) : NaN
      if (!Number.isFinite(t)) continue
      if (Number.isFinite(fromMs) && t < fromMs) { pageOlder++; continue }
      if (Number.isFinite(toMs) && t > toMs) continue
      const art = String(r?.art_code ?? '').trim()
      const title = String(r?.title_ch ?? r?.title ?? '').trim()
      if (!title) continue
      out.push({
        title: compactText('[东财公告]', title),
        url: art ? `https://data.eastmoney.com/notices/detail/${stockList}/${art}.html` : 'https://data.eastmoney.com/notices/',
        domain: '东方财富公告',
        source: 'eastmoney-announcements',
        seendate,
        image: null,
        artCode: art || null, // 公告正文文本源入口（fetchEastmoneyAnnouncementContent）
      })
    }
    if (pageOlder >= rows.length) break
    if (!cached) await new Promise((r) => setTimeout(r, 250 + Math.random() * 250)) // 仅真实请求
  }
  return dedupeArticleLike(out).sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
}

/**
 * 新浪搜索（交叉兜底）。免费 JSON 分页（page 参数有效），title 带
 * <font color='red'>…</font> 高亮标记——benchmark 实测高亮=精确短语命中（4/4 全相关），
 * 非高亮条目混入大量 intro 误配（如"胡润品牌榜"因正文提茅台而命中）。
 * 作为兜底源宁缺勿滥：只收高亮条目，标题入库前剥掉 <font> 标签。
 * ctime 为秒级 epoch；media_show → source。
 */
async function fetchSinaSearch(query, { pageSize = 20, maxPages = LIMITS.retrieval.sina.searchMaxPages } = {}) {
  const q = String(query ?? '').trim()
  if (!q || !isChineseQuery(q)) return []
  const out = []
  for (let page = 1; page <= maxPages; page++) {
    const url = `https://search.sina.com.cn/api/search?q=${encodeURIComponent(q)}&c=news${page > 1 ? `&page=${page}` : ''}`
    const { body, capped, cached } = await cachedCnFetch(url, {
      cache: sinaCache, ttlMs: SINA_CACHE_TTL_MS, dayState: sinaDay, cap: SINA_DAILY_CAP,
    }).catch((err) => {
      console.log(`[sina] search page ${page} failed (non-fatal): ${err.message}`)
      return { body: null, capped: false, cached: false }
    })
    if (capped) {
      console.log(`[sina] daily soft cap reached (${sinaDay.count}/${SINA_DAILY_CAP} requests), skipping`)
      break
    }
    if (!body) break
    const rows = Array.isArray(body?.data?.list) ? body.data.list : []
    if (!rows.length) break
    for (const r of rows) {
      const rawTitle = String(r?.title ?? '')
      if (!/<font[^>]*>/i.test(rawTitle)) continue // 高亮 = 相关性过滤信号
      const title = rawTitle.replace(/<[^>]+>/g, '').trim()
      const url = String(r?.url ?? '').trim()
      const ctime = Number(r?.ctime)
      if (!title || !url || isJunkUrl(url) || !Number.isFinite(ctime) || ctime <= 0) continue
      let domain = null
      try { domain = new URL(url).hostname.replace(/^www\./, '') } catch { /* keep null */ }
      out.push({
        title,
        url,
        domain,
        source: String(r?.media_show ?? '').trim() || domain || '新浪财经',
        seendate: new Date(ctime * 1000).toISOString(),
        image: null,
      })
    }
    if (!cached) await new Promise((r) => setTimeout(r, 250 + Math.random() * 250)) // 仅真实请求
  }
  return dedupeArticleLike(out).sort((a, b) => +new Date(a.seendate) - +new Date(b.seendate))
}

// ── 年报/季报定向（b：T01储量寿命 + 成本曲线LLM抽取）────────────────────
// 目标：按 ticker 定向取年报/业绩类公告作为 LLM 抽取输入

// 文本化现实：
//   - ASX/cninfo/HKEX 公告正文均为 PDF，站内无 PDF 解析能力 → 只贡献候选列表；
//   - 东财公告内容 API（np-cnotice-stock）对年报摘要/半年报/中期业绩等文档返回分页数字化全文
//     （A股+港股均覆盖，实测紫金 2025 年报摘要 3 页、2026 半年报 106 页）→ 当前唯一免费文本源；
//   - cninfo SSE 的 orgId 不是 gssh0+代码拼接（实测 601899 真身 9900004143）——本组函数自行
//     经 topSearch 查真 orgId；fetchCninfoAnnouncements 的 gssh0 拼接对 SSE 失效是既有坑（未动，
//     sweep 路径不受本组函数影响）；
//   - .AX 无文本源 → 抽取结果 insufficient（下轮重试），如实不强求。

/** 年报/业绩类公告标题关键词（多市场口径）。 */
function isAnnualReportTitle(title) {
  const t = String(title ?? '')
  return /年报|年度报告|年報|全年业绩|全年業績|年度业绩|年度業績|业绩公告|業績公告|annual report|final results|preliminary final|appendix 4e|jorc|储量|reserves|半年报|半年報|中期报告|中期報告|中期业绩|中期業績|interim|half[- ]year|季度报告|季度報告|quarterly/i.test(t)
}

/** 公告标题 → 优先级分（抽取文档挑选）。
 * 口径（实测修正）：储量/资源量表只在年报披露，且年报全文在东财内容 API
 *  多为 cover-only（page_size=1），年报「摘要」是储量数字的最密文本源 → 年报摘要排最前；
 *  半年报/中期含单位成本但不含储量 → 排年报之后；「半年度报告」含「年度报告」子串，
 *  必须先判 interim 再判 annual，防半年报混入年报档。 */
function annualReportTitleScore(title) {
  const t = String(title ?? '')
  const annual = /年度报告|年報|年报|annual report|appendix 4e|preliminary final/i.test(t)
  const interim = /半年|中期|interim|half[- ]year/i.test(t)
  const summary = /摘要/i.test(t)
  const results = /全年业绩|全年業績|年度业绩|年度業績|业绩公告|業績公告|final results/i.test(t)
  if (annual && summary && !interim) return 6
  if (annual && !interim) return 5
  if (interim && !summary) return 4
  if (interim) return 3
  if (results) return 2
  if (/季度报告|季度報告|quarterly|jorc|储量|reserves/i.test(t)) return 1
  return 0
}

/**
 * 东财公告内容 API（b文本源）：art_code → 分页数字化全文。
 * GET np-cnotice-stock.eastmoney.com/api/content/ann?art_code=&page_index=，逐页拼接
 * notice_content（HTML → 去标签压空白）；page_size 为总页数（实测半年报 106 页、摘要 3 页），
 * maxPages 封顶防大文档（储量/成本段落通常在文档前 1/4，12 页覆盖摘要全文与半年报 MD&A）。
 * 返回 { ok, artCode, text, pages, pageSize, title, attachUrl, noticeDate }；失败 ok:false。
 */
async function fetchEastmoneyAnnouncementContent(artCode, { maxPages = 12, maxChars = 60000, pauseMs = 250 } = {}) {
  const art = String(artCode ?? '').trim()
  if (!/^[A-Za-z0-9]{6,40}$/.test(art)) return { ok: false, error: 'bad art_code' }
  let text = ''
  let pages = 0
  let pageSize = 0
  let title = null
  let attachUrl = null
  let noticeDate = null
  for (let p = 1; p <= Math.max(1, maxPages); p++) {
    const url = `https://np-cnotice-stock.eastmoney.com/api/content/ann?art_code=${encodeURIComponent(art)}&client_source=web&page_index=${p}`
    // 改走 cachedCnFetch——计入 emDay/EM_DAILY_CAP 日软配额并进 emCache
    // （此前裸 fetchTimed 绕过配额与缓存，重复拉正文重复计费、无缓存）。
    const { body, capped, cached } = await cachedCnFetch(url, {
      cache: emCache, ttlMs: EM_CACHE_TTL_MS, dayState: emDay, cap: EM_DAILY_CAP,
    }).catch((err) => {
      console.log(`[eastmoney] announcement content ${art} page ${p} failed (non-fatal): ${err.message}`)
      return { body: null, capped: false, cached: false }
    })
    if (capped) {
      console.log(`[eastmoney] daily soft cap reached (${emDay.count}/${EM_DAILY_CAP} requests), content fetch stops for ${art}`)
      if (p === 1) return { ok: false, error: 'daily cap' }
      break
    }
    if (!body) {
      if (p === 1) return { ok: false, error: 'fetch failed' }
      break
    }
    const data = body?.data ?? null
    const content = String(data?.notice_content ?? '')
    if (p === 1) {
      pageSize = Number(data?.page_size ?? 0)
      title = data?.notice_title ?? null
      attachUrl = data?.attach_url ?? null
      noticeDate = data?.notice_date ?? null
      if (!content) return { ok: false, error: 'empty content' }
    }
    // pageSize 之后 API 重复回最后一页内容（实测）——越界立即停，防文本重复膨胀。
    if (pageSize > 0 && p > pageSize) break
    const plain = decodeEntities(content.replace(/<br\s*\/?>/gi, ' / ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (!plain) break
    text += (text ? '\n\n' : '') + plain
    pages = p
    if (text.length >= maxChars) break
    if (!cached && p < maxPages) await new Promise((r) => setTimeout(r, pauseMs + Math.random() * 200)) // 逐页礼貌间隔（仅真实请求）
  }
  return { ok: true, artCode: art, text, pages, pageSize, title, attachUrl, noticeDate }
}

/** cninfo topSearch：6 位代码 → 真 orgId（gssh0/gssz0 拼接对 SSE 失效，实测 601899 真身 9900004143）。 */
async function fetchCninfoOrgId(secCode) {
  try {
    const res = await fetchTimed('https://www.cninfo.com.cn/new/information/topSearch/query', {
      method: 'POST',
      headers: { 'User-Agent': RETRIEVAL_UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `keyWord=${encodeURIComponent(secCode)}&maxNum=10`,
    })
    if (!res.ok) return null
    const rows = await res.json().catch(() => null)
    const hit = (Array.isArray(rows) ? rows : []).find((r) => String(r?.code ?? '') === String(secCode))
    return hit?.orgId ?? null
  } catch { return null }
}

/**
 * 年报/季报定向（b helper）：按 ticker 定向取年报/业绩类公告，返回文章列表
 * （article 形状；东财条目带 artCode 供 fetchEastmoneyAnnouncementContent 取文本，
 *  其余条目仅标题候选）。路由：
 *   .SS/.SZ → 东财公告（ann_type=A）+ cninfo 巨潮（真 orgId 查询，标题候选）
 *   .HK     → 东财公告（ann_type=H，5 位前导零）+ HKEX 披露易（标题候选）
 *   .AX     → ASX 公告（服务器只回最近 5 条，标题候选）
 * 各源失败非致命（console 记录）；结果按标题优先级分 desc + 日期 desc，封顶 max。
 */
async function fetchAnnualReportAnnouncements(ticker, { startDate, endDate, max = 30 } = {}) {
  const upper = String(ticker ?? '').toUpperCase()
  const startMs = startDate ? +new Date(startDate) : NaN
  const endMs = endDate ? +new Date(`${endDate}T23:59:59Z`) : NaN
  const seen = new Set()
  const out = []
  const push = (a) => {
    if (!a?.title) return
    const key = a.url || a.title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(a)
  }
  const inWindow = (t) => Number.isFinite(t) && (!Number.isFinite(startMs) || t >= startMs) && (!Number.isFinite(endMs) || t <= endMs)
  const pause = () => new Promise((r) => setTimeout(r, 250 + Math.random() * 250))
  async function collectEastmoney(stockList, type, label) {
    const emListPages = 3
    for (let page = 1; page <= emListPages; page++) {
      const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=50&page_index=${page}&ann_type=${type}&client_source=web&stock_list=${stockList}`
      let rows = []
      try {
        const res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
        if (!res.ok) break
        const body = await res.json().catch(() => null)
        rows = Array.isArray(body?.data?.list) ? body.data.list : []
      } catch (err) {
        console.log(`[retrieval] eastmoney annual-list ${label} page ${page} failed (non-fatal): ${err.message}`)
        break
      }
      if (!rows.length) break
      let pageOlder = 0
      for (const r of rows) {
        const seendate = cnNewsDate(r?.notice_date)
        const t = seendate ? +new Date(seendate) : NaN
        if (!inWindow(t)) { if (Number.isFinite(t) && Number.isFinite(startMs) && t < startMs) pageOlder++; continue }
        const art = String(r?.art_code ?? '').trim()
        const title = String(r?.title_ch ?? r?.title ?? '').trim()
        if (!title || !isAnnualReportTitle(title)) continue
        push({
          title: compactText('[东财公告]', title),
          url: art ? `https://data.eastmoney.com/notices/detail/${stockList}/${art}.html` : 'https://data.eastmoney.com/notices/',
          domain: '东方财富公告', source: 'eastmoney-announcements', seendate, image: null,
          artCode: art || null, score: annualReportTitleScore(title),
        })
      }
      if (pageOlder >= rows.length) break
      await pause()
    }
  }
  if (upper.endsWith('.SS') || upper.endsWith('.SZ')) {
    const secCode = upper.slice(0, -3)
    if (/^\d{6}$/.test(secCode)) {
      // 东财公告列表（A股）：带 artCode，是文本源入口。
      await collectEastmoney(secCode, 'A', secCode)
      // cninfo 真 orgId 候选（标题只读，PDF 无文本化）。
      const orgId = await fetchCninfoOrgId(secCode)
      if (orgId) {
        try {
          const column = /^gssz/i.test(orgId) ? 'szse' : 'sse'
          const params = new URLSearchParams({ pageNum: '1', pageSize: '30', column, tabName: 'fulltext', stock: `${secCode},${orgId}`, seDate: `${startDate}~${endDate}` })
          const res = await fetchTimed('https://www.cninfo.com.cn/new/hisAnnouncement/query', {
            method: 'POST',
            headers: { 'User-Agent': RETRIEVAL_UA, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params.toString(),
          })
          if (res.ok) {
            const rows = (await res.json().catch(() => null))?.announcements ?? []
            for (const a of rows) {
              if (String(a?.secCode ?? '') !== String(secCode)) continue
              const ts = Number(a?.announcementTime)
              if (!a?.announcementTitle || !Number.isFinite(ts) || ts <= 0) continue
              if (!inWindow(ts)) continue
              const title = String(a.announcementTitle)
              if (!isAnnualReportTitle(title)) continue
              const adj = String(a.adjunctUrl ?? '')
              push({
                title: compactText('[巨潮公告]', title),
                url: /^https?:/i.test(adj) ? adj : adj ? `https://static.cninfo.com.cn/${adj}` : `https://www.cninfo.com.cn/new/disclosure/stock?stockCode=${secCode}`,
                domain: '巨潮资讯', source: 'cninfo-announcements', seendate: new Date(ts).toISOString(), image: null,
                artCode: null, score: annualReportTitleScore(title),
              })
            }
          }
        } catch (err) {
          console.log(`[retrieval] cninfo annual-list ${secCode} failed (non-fatal): ${err.message}`)
        }
        await pause()
      }
    }
  } else if (upper.endsWith('.HK')) {
    const code = upper.slice(0, -3)
    if (/^\d{1,5}$/.test(code)) {
      // 东财公告列表（港股）：ann_type=H + 5 位前导零（实测 02899 有效），文本源入口。
      const stockList = code.padStart(5, '0')
      await collectEastmoney(stockList, 'H', `${code} (H)`)
      // HKEX 披露易标题候选（PDF 无文本化）。窗口收窄到 210 天：HKEX 按天切片请求
      // （14 天/片），400 天窗 = 29 片/票太慢——年报季（Dec 财年 → 次年 3 月）落在
      // 210 天内；东财 H 列表（150 条 ≈ 一年余）兜住更深历史。
      try {
        const hkStart = new Date(Date.now() - 210 * DAY_MS).toISOString().slice(0, 10)
        const hk = await fetchHkexAnnouncements(code, { startDate: hkStart, endDate, max: 40 })
        for (const a of hk) {
          if (!isAnnualReportTitle(a.title)) continue
          push({ ...a, artCode: null, score: annualReportTitleScore(a.title) })
        }
      } catch (err) {
        console.log(`[retrieval] hkex annual-list ${code} failed (non-fatal): ${err.message}`)
      }
    }
  } else if (upper.endsWith('.AX')) {
    const code = upper.slice(0, -3)
    if (/^[A-Z0-9]{3,6}$/.test(code)) {
      try {
        const ax = await fetchAsxAnnouncements(code, { startDate, endDate, count: 20 })
        for (const a of ax) {
          if (!isAnnualReportTitle(a.title)) continue
          push({ ...a, artCode: null, score: annualReportTitleScore(a.title) })
        }
      } catch (err) {
        console.log(`[retrieval] asx annual-list ${code} failed (non-fatal): ${err.message}`)
      }
    }
  }
  return out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || +new Date(b.seendate) - +new Date(a.seendate)).slice(0, Math.max(1, max))
}

/**
 * 中文源 sweep 合并器：东财搜索（中文主源）+ 新浪搜索（兜底）+ 东财公告（A股，
 * cninfo 并列）。适用面（benchmark）：.SS/.SZ 个股与中文商品词
 * （commodityRef）；英文查询分词差跳过；ASX 中文零覆盖不适用（PLS 东财 32 条
 * 总命中/新浪 0）。公告只对 .SS/.SZ 6 位代码直查。三源并行、失败非致命。
 *
 * 地域/产业带补位：commodityRef 命中 COMMODITY_REGIONS 时，
 * 若 LIMITS.retrieval.regionQueriesEnabled（**默认 false**）打开，则按产地追加东财搜索
 * （每词 1 次请求）；关闭时 regionQueriesFor() 返回 [] ⇒ jobs 与改动前完全一致。
 */
async function cnZhNewsForSweep(query, tickers, { commodityRef = null, startDate, endDate, max = 40 } = {}) {
  const q = String(query ?? '').trim()
  if (!q || !isChineseQuery(q)) return []
  const list = [...new Set((tickers ?? []).map((t) => String(t).trim()).filter(Boolean))]
  const hasAshare = list.some((t) => /\.(SS|SZ)$/i.test(t))
  if (!hasAshare && !commodityRef) return []
  const jobs = [fetchEastmoneySearch(q, { window: 30 }), fetchSinaSearch(q)]
  for (const t of list) {
    if (!/\.(SS|SZ)$/i.test(t)) continue
    jobs.push(fetchEastmoneyAnnouncements(t, { from: startDate, to: endDate }))
  }
  // 地域/产业带检索（默认关；打开后每产地每词 1 次东财搜索，词表见 REGION_QUERIES）
  const regionPlan = regionQueriesFor(commodityRef)
  if (regionPlan.length) {
    const regions = [...new Set(regionPlan.map((r) => r.region))]
    console.log(`[region-queries] ${commodityRef}: +${regionPlan.length} 词 / ${regions.length} 产地（${regions.join(', ')}）`)
    for (const { q: rq } of regionPlan) jobs.push(fetchEastmoneySearch(rq, { window: 30 }))
  }
  const batches = await Promise.all(jobs)
  // 最新优先截断：sweep 的价值是新文章（旧文章已在时间线，喂回去只会被去重白烧 token）；
  // 与 eodhd/交易所公告的「旧优先保窗口覆盖」不同——那些是日期窗参数化的完整流，
  // 东财搜索的 sort=default 相关度序让旧条目每次都能重捞，不存在永久丢失。
  return dedupeArticleLike(batches.flat())
    .sort((a, b) => +new Date(b.seendate) - +new Date(a.seendate))
    .slice(0, max)
}

function rssItems(xml, max) {
  return parseNewsRss(xml, max)
}

function parseNewsRss(xml, max, googleWindow) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, max).map((m) => {
    const b = m[1]
    // 解码 XML 实体，确保 Bing apiclick 等链接的查询参数完整。
    const pick = (re) => {
      const v = b.match(re)?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, '').trim()
      return v == null ? v : decodeEntities(v)
    }
    const seendate = pick(/<pubDate>([\s\S]*?)<\/pubDate>/)
    if (googleWindow && !googleWindow(seendate)) return null
    return {
      ...(googleWindow && { guid: pick(/<guid[^>]*>([\s\S]*?)<\/guid>/) }),
      title: pick(/<title>([\s\S]*?)<\/title>/),
      url: pick(/<link>([\s\S]*?)<\/link>/),
      domain: pick(/<source[^>]*>([\s\S]*?)<\/source>/),
      seendate,
    }
  }).filter((a) => a?.title && !isJunkDomain(a.domain) && !isJunkUrl(a.url))
}

function atomEntries(xml, max) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, max).map((m) => {
    const b = m[1]
    const pick = (re) => b.match(re)?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, '').trim()
    const link = b.match(/<link[^>]+href=["']([^"']+)["'][^>]*>/)?.[1]
    return {
      title: pick(/<title>([\s\S]*?)<\/title>/)?.replace(/\s+/g, ' '),
      url: link,
      domain: 'arXiv',
      seendate: pick(/<updated>([\s\S]*?)<\/updated>/) ?? pick(/<published>([\s\S]*?)<\/published>/),
    }
  }).filter((a) => a.title)
}

async function arxivHeadlines(max = 40) {
  const query = 'cat:cs.AI+OR+cat:cs.CL+OR+cat:cs.LG+OR+cat:cs.RO+OR+cat:quant-ph+OR+cat:physics.gen-ph+OR+cat:q-bio.BM'
  const url = `https://export.arxiv.org/api/query?search_query=${query}&start=0&max_results=${max}&sortBy=submittedDate&sortOrder=descending`
  try {
    const res = await fetchTimed(url, { headers: { 'User-Agent': 'blueline/1.0 (research discovery)' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return atomEntries(await res.text(), max)
  } catch (err) {
    console.log(`[headlines] arxiv failed (non-fatal): ${err.message}`)
    return []
  }
}

// ── Bootstrap harvest: several hundred headlines across topic feeds ─────────
const BOOTSTRAP_FEEDS = [
  ['https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 60],
  ['https://news.google.com/rss/headlines/section/topic/WORLD?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 60],
  ['https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 50],
  ['https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 40],
  ['https://news.google.com/rss/headlines/section/topic/HEALTH?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 30],
  ['https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 30],
  ['https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=zh-CN&gl=CN&ceid=CN:zh-Hans', 30],
  ['https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-US&gl=US&ceid=US:en', 50],
  ['https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en', 40],
  ['https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=en-US&gl=US&ceid=US:en', 35],
  ['https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=en-US&gl=US&ceid=US:en', 35],
  ['https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=en-US&gl=US&ceid=US:en', 35],
]

// mediastack headlines are quota-priced, so cache one batch for several hours and
// reuse it across sweeps; RSS feeds are free and fetched fresh every time.
let msHeadlinesCache = { at: 0, items: [] }

function pruneMsRequestCache(now = Date.now()) {
  for (const [key, entry] of msRequestCache) {
    if (now - entry.at >= MS_REQUEST_CACHE_MS) msRequestCache.delete(key)
  }
}

async function msHeadlinesCached() {
  if (!MEDIASTACK_KEY || !MS_HEADLINES_ENABLED || !msUnderSoftCap()) return []
  if (Date.now() - msHeadlinesCache.at < MS_HEADLINES_CACHE_MS) return msHeadlinesCache.items
  try {
    const items = await mediastackNews({ limit: 100 })
    msHeadlinesCache = { at: Date.now(), items }
    console.log(`[headlines] mediastack ${items.length} articles (requests this process: ${mediastackUsed})`)
    return items
  } catch (err) {
    console.log(`[headlines] mediastack failed (non-fatal): ${err.message}`)
    return msHeadlinesCache.items
  }
}

async function worldHeadlines() {
  const [msItems, arxivItems, ...feedResults] = await Promise.all([
    msHeadlinesCached(),
    arxivHeadlines(45),
    ...BOOTSTRAP_FEEDS.map(async ([url, max]) => {
      try {
        // bootstrap 的 12 个 Google feed 直连不走熔断门（一次性路径，数据优先），
        // 但仍经 gnewsSpacing 串行排队削峰；失败记入熔断，Google 整体封锁时
        // 其他调用方（sweep/头条）能立刻吃到冷却。
        await gnewsSpacing()
        const res = await fetchTimed(url, { headers: { 'User-Agent': RETRIEVAL_UA } })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return rssItems(await res.text(), max)
      } catch (err) {
        noteGnewsFailure(err)
        return []
      }
    }),
  ])
  return uniqueArticles([...arxivItems, ...msItems, ...feedResults.flat()], normalizedHeadline).slice(0, 300)
}

function mediastackStatus() {
  return MEDIASTACK_KEY
    ? {
        configured: true,
        used: mediastackUsed,
        today: msDay.count,
        dailySoftCap: MS_DAILY_SOFT_CAP,
        requestCache: {
          ttlMs: MS_REQUEST_CACHE_MS,
          size: msRequestCache.size,
          hits: msRequestCacheHits,
        },
        modes: {
          realtime: MS_REALTIME_ENABLED,
          backfill: MS_BACKFILL_ENABLED,
          headlines: MS_HEADLINES_ENABLED,
          focus: MS_FOCUS_ENABLED,
          imageBackfill: MS_IMAGE_BACKFILL_ENABLED,
          headlinesCacheMs: MS_HEADLINES_CACHE_MS,
        },
      }
    : { configured: false }
}

export {
  MEDIASTACK_KEY,
  // data tables / config
  LOCALES, BOOTSTRAP_FEEDS,
  // 地域/产业带检索词表（默认关，见LIMITS.retrieval.regionQueriesEnabled）
  REGION_QUERIES, regionQueriesFor,
  BACKFILL_MAX_RANGE_MS, GNEWS_COOLDOWN_MS,
  SEC_USER_AGENT, SEC_ADR_MAP,
  // circuit breaker state/mutators
  gnewsBlocked, noteGnewsFailure, noteGnewsSuccess, gnewsStatus,
  bingBlocked, noteBingFailure, bingStatus,
  // fetchers + retrieval pipeline
  gdeltArticles, bingLocale, bingNewsArticles, bingTopHeadlines, gnewsArticles,
  retrieveArticles, retrieveMulti, mediastackNews,
  // backfill
  retrieveBackfill, effectiveBackfillStart, cachedRetrieveBackfill,
  clearBackfillStructuredMark,
  backfillStructureMark,
  // EODHD 新闻日刷暖缓存
  prefetchEodhdNewsCache,
  // headline aggregators
  topHeadlines, discoveryHeadlines, macroDiscoveryHeadlines, worldHeadlines,
  // parsers
  rssItems, atomEntries, arxivHeadlines,
  // official/regulatory signal adapters
  secTickerMap, secRecentFilings, secFilingsForTickers,
  fetchAsxAnnouncements, fetchCninfoAnnouncements, fetchHkexAnnouncements, fetchNseAnnouncements,
  fetchCninfoOrgId,
  // cninfo 重述类公告清单（C2-1，只读清单：不写事件/不进 prompt）
  fetchCninfoRestatementAnnouncements, cninfoRestatementRows,
  exchangeAnnouncementsForTickers, eodhdNewsForTickers,
  fetchEastmoneySearch, fetchEastmoneyAnnouncements, fetchSinaSearch, cnZhNewsForSweep,
  dedupeArticleLike,
  fetchAnnualReportAnnouncements, fetchEastmoneyAnnouncementContent, annualReportTitleScore,
  // mediastack headline cache accessor + status
  msHeadlinesCached, pruneMsRequestCache, mediastackStatus,
}
