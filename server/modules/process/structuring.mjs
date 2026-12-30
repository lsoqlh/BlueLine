import { documentEvidence, sourceCoverage, describeDocument } from '../../shared/db/evidence.mjs'
// Blue Line — LLM structuring pipeline (sweep / layered backfill).
// Moved verbatim from server/index.mjs. This module must NOT import from
// index.mjs (that would be an import cycle). The runtime dependencies that
// live in index — the llmJSON wrapper (which wires onUsage→recordLLMUsage),
// enrichArticleImages, mergeTickersServer, tickerRuleCandidates — are injected
// once at startup via initStructuring(...).

import {
  DAY_MS, fmtDay, eventTime, sortedValidEvents, timelineIntervals,
  usableImage, titleSimScore, dedupeEventsDetailed, isAnnouncementArticle,
  clampSourceQuote, normalizeQuantities, mergeSourceLists,
} from './util.mjs'
import { isMacro, isMacroRedlineText, recordMacroGateRejection } from '../../shared/mode.mjs'
import {
  retrieveMulti, retrieveBackfill, effectiveBackfillStart,
  cachedRetrieveBackfill, completeRetrieval, clearBackfillStructuredMark,
  backfillStructureMark,
  secFilingsForTickers,
  exchangeAnnouncementsForTickers, eodhdNewsForTickers,
  cnZhNewsForSweep,
  fetchEastmoneyAnnouncementContent,
} from '../collect/retrieval.mjs'
import { SYS, sweepPrompt, layeredBackfillPrompt } from '../predict/prompts.mjs'
import { LIMITS } from '../../shared/limits.mjs'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 分层回填的"窗口级"并发（同时处理几个时间窗）。每个窗口内部调 llmJSON，后者经
// llm.mjs 里每个 provider 各自的并发闸（默认各 8）。默认 8，过去默认 50 是并发风暴主因。
const BACKFILL_LAYER_CONCURRENCY = LIMITS.retrieval.backfillLayerConcurrency

// ── 信源 name → 域名白名单（v0.4步骤2「Registry」）────────────
// 数据在 server/source-domains.json（可维护，可审计，AI初标 + 复核），代码只做
// **最小校验**：URL 能解析且 hostname 命中该 name 的登记域名 ⇒ `s.verified = true`，
// 否则 `false` 并 console.log 一次（按 name|host 去重，防每轮刷屏）。
// 边界：只写 JSON 字段与日志——**不改 DB schema、不进隔离区、不拦发布**
// （B条"不匹配不进首页"属后续批次）。白名单缺失/损坏时全量 verified=false
// 且日志说明一次（绝不猜测域名）。
const __dirname = dirname(fileURLToPath(import.meta.url))
let SOURCE_DOMAIN_INDEX = new Map()
try {
  const raw = JSON.parse(readFileSync(join(__dirname, '..', '..', 'source-domains.json'), 'utf8'))
  SOURCE_DOMAIN_INDEX = new Map(Object.entries(raw?.domains ?? {}).map(([name, domain]) => [String(name).trim().toLowerCase(), String(domain).trim().toLowerCase()]))
} catch (err) {
  console.log(`[source-domain] 白名单加载失败（全部标 unverified，不猜域名）：${err?.message ?? err}`)
}
const _sourceVerifiedLogged = new Set()

/** 给单条 source 打 `verified`（就地）：能解析 URL 且 hostname 命中登记域名 = true。 */
function verifySourceDomain(s) {
  const name = String(s?.name ?? '').trim().toLowerCase()
  const domain = SOURCE_DOMAIN_INDEX.get(name) ?? null
  let host = ''
  try {
    host = new URL(String(s?.url ?? '')).hostname.toLowerCase()
  } catch { host = '' }
  const ok = Boolean(domain && host && (host === domain || host.endsWith(`.${domain}`)))
  s.verified = ok
  if (!ok) {
    const key = `${name}|${host}`
    if (_sourceVerifiedLogged.size < 500 && !_sourceVerifiedLogged.has(key)) {
      _sourceVerifiedLogged.add(key)
      console.log(`[source-domain] unverified source: name="${s?.name ?? ''}" host="${host || '(none)'}" expected="${domain ?? '(not registered)'}"`)
    }
  }
  return ok
}

// Injected at startup by index.mjs (see initStructuring below).
let llmJSONImpl = null
let enrichArticleImagesImpl = null
let mergeTickersServerImpl = null
let tickerRuleCandidatesImpl = null

// B 治本：去重命中时把新副本 tickers 并入旧行（供后续分层去重
// 信号与持久化使用），不整体丢弃。tickers 经 mergeTickersServerImpl 归一化去重；
// 注入未完成时（单测）退回本地 Set 并集。
function mergeDupTickersIntoExisting(merged) {
  for (const m of merged) {
    if (!m?.into || !m?.event) continue
    if (Array.isArray(m.event.tickers) && m.event.tickers.length) {
      if (typeof mergeTickersServerImpl === 'function') {
        m.into.tickers = mergeTickersServerImpl(m.into.tickers ?? [], m.event.tickers)
      } else {
        m.into.tickers = [...new Set([...(m.into.tickers ?? []), ...m.event.tickers])].slice(0, 8)
      }
    }
    // D（不变量D）：去重命中时 sources 取并集，不丢证据；主源按 tier 取最高。
    // 本层只做对象并集（结构层还没有 source id 注册上下——id 由 index/pipeline 的
    // registerStateSources 在落库前统一补齐，applySweepResult 再做一次同口径并集）。
    if (Array.isArray(m.event.sources) && m.event.sources.length) {
      m.into.sources = mergeSourceLists(m.into.sources ?? [], m.event.sources)
    }
  }
}

// 保留最高 tier：去重中新副本胜出（replaced 条目）时，
// 把本地 existing 数组里旧行的槽位原位换成胜者（只换数组槽位、不改旧行对象）。
// 库内旧行由 applySweepResult 对 story.events 的同款替换收敛。
function applyReplacedToExisting(existing, replaced) {
  for (const r of replaced ?? []) {
    const i = existing.indexOf(r?.into)
    if (i < 0) continue
    // D：替换胜者继承旧行的 sources 并集（换主源 ≠ 丢证据）。
    const prev = existing[i]
    if (Array.isArray(prev?.sources) && prev.sources.length && r?.event) {
      r.event.sources = mergeSourceLists(r.event.sources ?? [], prev.sources)
    }
    existing[i] = r.event
  }
}

export function initStructuring({ llmJSON, enrichArticleImages, mergeTickersServer, tickerRuleCandidates }) {
  llmJSONImpl = llmJSON
  enrichArticleImagesImpl = enrichArticleImages
  mergeTickersServerImpl = mergeTickersServer
  tickerRuleCandidatesImpl = tickerRuleCandidates
}

/**
 * 事件证据锚校验（幻觉治本，ORA案）：LLM 输出的每条事件必须带
 * sourceArticleTitle（输入文章标题逐字照抄），此处校验它确实存在于输入文章
 * 集合中；不存在（幻觉事件/旧闻串入的锚必然无法命中）则拒收该事件——宁可
 * 少产出也不编造。requireAnchor=true（sweep/分层回填路径）时，缺字段的事件
 * 同样拒收；false（discover/commodity 等其他 LLM 路径与存量兼容）时缺字段放行。
 * 命中后把文章对象挂在 e.__sourceArticle 临时字段，由 fillSourceUrls 消费
 * （URL 绑定 + 配图兜底）后删除。
 */
/** macro 内容闸：结构化输出在锚校验后、去重前拒收价格型事件。
 *  写路径 writeEvent 还有同口径的落库硬闸（双保险：LLM 路径与浏览器回传都挡）。 */
function rejectMacroRedlineEvents(events, logTag) {
  if (!isMacro() || !Array.isArray(events)) return { kept: events ?? [], rejected: [] }
  const kept = []
  const rejected = []
  for (const e of events) {
    if (isMacroRedlineText(e?.title, e?.summary)) rejected.push(e)
    else kept.push(e)
  }
  if (rejected.length) {
    recordMacroGateRejection(`structuring-${String(logTag ?? 'unknown').slice(0, 40)}`, rejected.length)
    console.log(`[macro-gate] ${logTag}: drop ${rejected.length} redline event(s) — ${rejected.slice(0, 3).map((e) => String(e?.title ?? '').slice(0, 30)).join(' / ')}`)
  }
  return { kept, rejected }
}

export function validateEventSourceAnchors(events, articles, { requireAnchor = false, logTag = 'structure' } = {}) {
  const list = articles ?? []
  const norm = (t) => String(t ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  const byTitle = new Map()
  for (const a of list) {
    if (!a?.title) continue
    const key = String(a.title).trim()
    if (key && !byTitle.has(key)) byTitle.set(key, a)
  }
  const byNorm = new Map()
  for (const [key, a] of byTitle) {
    const k = norm(key)
    if (!byNorm.has(k)) byNorm.set(k, a)
  }
  const kept = []
  const rejected = []
  for (const e of events ?? []) {
    const raw = e?.sourceArticleTitle
    if (typeof raw !== 'string' || !raw.trim()) {
      if (requireAnchor) {
        rejected.push({ event: e, reason: 'missing sourceArticleTitle' })
        continue
      }
      kept.push(e)
      continue
    }
    const t = String(raw).trim()
    const matched = byTitle.get(t) ?? byNorm.get(norm(t)) ?? null
    if (!matched) {
      rejected.push({ event: e, reason: `sourceArticleTitle 未命中输入文章（${t.slice(0, 60)}）` })
      continue
    }
    e.__sourceArticle = matched // 临时字段，fillSourceUrls 消费后删除，不落库
    kept.push(e)
  }
  if (rejected.length) {
    console.log(
      `[${logTag}] evidence-anchor rejection: ${rejected.length} event(s) dropped — ` +
      rejected.map((r) => `${String(r.event?.title ?? '?').slice(0, 40)}（${r.reason}）`).join(' | '),
    )
  }
  return { kept, rejected }
}

// ── sourceQuote 原文级校验（retrieval岗）──
// 指出的弱点：锚定校验只证明 sourceArticleTitle 在输入文章列表里，不证明文章
// 正文真的支持该事件。LLM 抽取 prompt 新增 sourceQuote（逐字摘录支撑事件的关键
// 原文句），这里在锚文章正文中检索它。
// 正文可得性探测结论：
//   有正文：EODHD 新闻（API 自带全文，adaptEodNewsItems 已附 content/contentTruncated，
//          零额外请求）、东财公告 A/H（artCode → fetchEastmoneyAnnouncementContent
//          按需拉取，走 emCache 30min 请求缓存 + EASTMONEY_DAILY_CAP 日软配额）；
//   仅标题/摘要：mediastack、GDELT、Google/Bing RSS、ASX（headline 级）、cninfo
//          （PDF URL 无文本）、HKEX、NSE、SEC EDGAR（form 级）、东财/新浪搜索；
//   完全没有：无（上述即全部检索路径）。
// 校验口径（定调）：拒收仅限「正文完整可得且 quote 完全检索不到」；正文缺失、
// 拉取失败/配额截断、或截断正文检索不到时一律降级保留 + 日志（防字符差异与尾部
// 截断误杀真实事件）。匹配宽松：归一化后子串命中，或词级/bigram 重合 ≥ 阈值。
// （输入密度）：kept 事件的 sourceQuote 不再 delete——归一 + 截断
// ≤120 字后落 events.source_quote，供预测注入（FORECAST_SOURCE_QUOTE，默认关）；
// 同一处归一 quantities（单位白名单）。校验本身零改动（拒收/降级判定逐字不变）。

const QUOTE_MIN_NORM_LEN = 8 // 归一化后字符数下限（过短不足以构成证据句，视同缺失降级）
const QUOTE_MATCH_THRESHOLD = 0.8

/** 归一化：小写、去空白与全部标点符号（保字母数字与 CJK）。 */
export function normalizeQuoteText(s) {
  return String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * quote 与正文的宽松匹配度（纯函数，单测直调）。归一化子串命中 → 1；
 * 否则按重合度兜底：CJK 用双字 bigram（去空白后算）、拉丁用单词（在原文
 * 上切词——归一化会并掉空格导致整句变一个 token）。容忍转写/排版差异，
 * 如繁简标点空白与个别措辞出入。quote 过短或正文缺失返回 0。
 */
export function quoteMatchScore(quote, body) {
  const rawQ = String(quote ?? '').toLowerCase()
  const q = normalizeQuoteText(rawQ)
  if (!q || q.length < QUOTE_MIN_NORM_LEN) return 0
  const b = normalizeQuoteText(body)
  if (!b) return 0
  if (b.includes(q)) return 1
  if (/[一-鿿]/.test(q)) {
    const grams = new Set()
    for (let i = 0; i + 1 < q.length; i++) grams.add(q.slice(i, i + 2))
    if (!grams.size) return 0
    let hit = 0
    for (const g of grams) if (b.includes(g)) hit++
    return hit / grams.size
  }
  const words = rawQ.match(/[a-z0-9]{2,}/g) ?? []
  if (!words.length) return 0
  const bodyWords = new Set(String(body ?? '').toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])
  let hit = 0
  for (const w of words) if (bodyWords.has(w)) hit++
  return hit / words.length
}

// ── 无正文源事件抽取门槛（retrieval岗）──────────────────
// 的强拒收只对「完整正文可得」的源生效；mediastack/GDELT/RSS/ASX/cninfo/HKEX/
// SEC EDGAR 等仅标题/摘要的源只能降级保留，假事件仍可穿透。第二道零正文依赖的
// 弱校验：事件标题与 sourceQuote 的相似度闸——标题即事实的硬事件（quote 与标题
// 同指一事）通过；quote 与标题完全无关（瞎编）拒收。跨脚本（中文标题配英文原文
// 摘录，如 ASX/HKEX 公告；LANGUAGE 规则强制标题中文而 quote 是原文逐字摘录）
// 无法做 CJK bigram 比较 → 不误杀，直接保留。
// 高风险动作类事件（并购/回购/减持等）在无正文源时强制 sourceQuote 非空且过闸，
// 否则拒收；普通事件缺 quote 仍按过渡期规则保留（stats.missing， 的
// 全量强制留待后续过渡期结束再收紧）。
const TITLE_QUOTE_OVERLAP_MIN = 0.25 // 宽松阈值：只拒「完全无关」（通常 0~0.15），放行改写/转述级重合

// 高风险公司动作类动作词（与 announcement-statements/management-statements 的词表
// 口径一致但收窄到资本动作）：命中标题或摘要即进入强制核验。
const HIGH_RISK_ACTION_RE = /并购|收购|合并|回购|剥离|分拆|出售|增持|减持|重组|私有化|退市/

/**
 * 事件标题 ↔ sourceQuote 弱相似度（纯函数，单测直调）。方向：标题的 bigram/词在
 * quote 中检索（标题即事实 → quote 覆盖标题）。返回 null（标题或 quote 缺失、
 * 或两者脚本不一致无法比较）或 0..1。阈值见 TITLE_QUOTE_OVERLAP_MIN。
 */
export function titleQuoteOverlap(title, quote) {
  const t = normalizeQuoteText(title)
  const q = normalizeQuoteText(quote)
  if (!t || !q) return null
  const tCjk = /[一-鿿]/.test(t)
  const qCjk = /[一-鿿]/.test(q)
  if (tCjk !== qCjk) return null // 跨脚本（中文标题 vs 英文原文摘录）不做 bigram 比较
  if (q.includes(t)) return 1
  if (tCjk) {
    const grams = new Set()
    for (let i = 0; i + 1 < t.length; i++) grams.add(t.slice(i, i + 2))
    if (!grams.size) return 0
    let hit = 0
    for (const g of grams) if (q.includes(g)) hit++
    return hit / grams.size
  }
  const words = String(title ?? '').toLowerCase().match(/[a-z0-9]{2,}/g) ?? []
  if (!words.length) return 0
  const qWords = new Set(String(quote ?? '').toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])
  let hit = 0
  for (const w of words) if (qWords.has(w)) hit++
  return hit / words.length
}

/** 高风险公司动作类事件判定：标题/摘要命中动作词。 */
export function isHighRiskActionEvent(e) {
  return HIGH_RISK_ACTION_RE.test(`${String(e?.title ?? '')} ${String(e?.summary ?? '')}`)
}

/**
 * sourceQuote 原文级校验+ 无正文源标题闸。必须在
 * validateEventSourceAnchors 之后、fillSourceUrls 之前调用（依赖锚定挂的
 * e.__sourceArticle 临时字段；fillSourceUrls 会消费并删除它）。正文来源与口径见
 * 上文注释。kept 事件上 sourceQuote **留用**（输入密度改造：
 * 归一化 + 截断 ≤120 字用于本轮处理；eventFromLLM 只保留核验元数据）
 * ——校验语义不变，仅消费方式变更；quantities 同点归一（白名单单位，只降不升）。
 * 返回 { kept, rejected, stats }。fetchContent 可注入（测试用），默认包装
 * fetchEastmoneyAnnouncementContent。stats.titleGateRejected 是标题闸拒收的
 * 子计数（stats.rejected 仍为拒收总数）。
 */
export async function verifyEventQuotes(events, articles, { logTag = 'structure', fetchContent = null, concurrency = 3 } = {}) {
  const list = events ?? []
  const fetcher = fetchContent
    ?? (async (artCode) => fetchEastmoneyAnnouncementContent(artCode, { maxPages: 12, maxChars: 60000 }))
  const kept = []
  const rejected = []
  const documents = []
  const stats = { verified: 0, unchecked: 0, missing: 0, rejected: 0, titleGateRejected: 0 }
  // kept 事件的字段收口：sourceQuote 归一 + 截断 ≤120 字后留用
  // quantities 白名单归一；两者皆空则 delete 字段（不写占位值）。校验三态语义不变。
  const keepFields = (e, quote) => {
    const clamped = clampSourceQuote(quote)
    if (clamped) e.sourceQuote = clamped
    else delete e.sourceQuote
    const qs = normalizeQuantities(e.quantities)
    if (qs) e.quantities = qs
    else delete e.quantities
    return e
  }
  let cursor = 0
  async function worker() {
    while (cursor < list.length) {
      const e = list[cursor++]
      const quote = typeof e?.sourceQuote === 'string' ? e.sourceQuote.trim() : ''
      const anchor = e?.__sourceArticle ?? null
      const observe = outcome => {
        stats[outcome]++
        const record = describeDocument(anchor, outcome)
        documents.push(record)
        if (e) e[documentEvidence] = record
      }
      if (!anchor) {
        // 无锚路径（requireAnchor=true 的生产路径不会发生；兼容路径维持旧口径）
        observe('unchecked')
        kept.push(keepFields(e, quote))
        continue
      }
      const hasInlineBody = typeof anchor.content === 'string' && Boolean(anchor.content.trim())
      const hasFetchableBody = anchor.source === 'eastmoney-announcements' && Boolean(anchor.artCode)
      if (!quote) {
        // 过渡期不因缺 quote 拒收（模型需时间适应新字段）；例外：高风险
        // 动作类事件锚在真·无正文源（无 content 也无公告正文可拉）→ 强制拒收。
        // 缺 quote 时不拉公告正文（纯浪费配额）——artCode 源按「正文可得」对待。
        if (!hasInlineBody && !hasFetchableBody && isHighRiskActionEvent(e)) {
          rejected.push({ event: e, reason: '高风险动作类事件（无正文源）缺 sourceQuote' })
          observe('rejected')
          stats.titleGateRejected++
        } else {
          observe('missing')
          kept.push(keepFields(e, quote))
        }
        continue
      }
      let body = null
      let complete = false
      if (hasInlineBody) {
        body = anchor.content
        complete = !anchor.contentTruncated
      } else if (hasFetchableBody) {
        try {
          const r = await fetcher(anchor.artCode)
          if (r?.ok && typeof r.text === 'string' && r.text.trim()) {
            body = r.text
            complete = r.text.length < 60000 // maxChars 截断视同不完整（尾部误杀防线）
          } else {
            console.log(`[${logTag}] quote-verification: 公告正文拉取失败（artCode=${anchor.artCode}）：${r?.error ?? 'no text'} → 降级不拒收`)
          }
        } catch (err) {
          console.log(`[${logTag}] quote-verification: 公告正文拉取异常（artCode=${anchor.artCode}）：${String(err?.message ?? err)} → 降级不拒收`)
        }
      }
      if (!body) {
        // ── 无正文源路径（第二道闸）：标题↔quote 相似度弱校验 ──
        // 标题即事实的硬事件（quote 与标题同指一事）通过；quote 与标题完全无关
        // （瞎编）拒收。跨脚本（中文标题 vs 英文原文摘录）无法比较 → 保留不误杀。
        const overlap = titleQuoteOverlap(e.title, quote)
        if (overlap != null && overlap < TITLE_QUOTE_OVERLAP_MIN) {
          rejected.push({
            event: e,
            reason: `无正文源且 sourceQuote 与事件标题无关（overlap=${overlap.toFixed(2)}${isHighRiskActionEvent(e) ? '，高风险动作类强制过闸' : ''}）：${quote.slice(0, 40)}`,
          })
          observe('rejected')
          stats.titleGateRejected++
        } else {
          observe('unchecked')
          kept.push(keepFields(e, quote))
        }
        continue
      }
      if (quoteMatchScore(quote, body) >= QUOTE_MATCH_THRESHOLD) {
        observe('verified')
        kept.push(keepFields(e, quote))
      } else if (complete) {
        rejected.push({ event: e, reason: `sourceQuote 未在锚文章正文中检索到（${quote.slice(0, 40)}）` })
        observe('rejected')
      } else {
        observe('unchecked') // 截断正文检索不到：不拒收
        kept.push(keepFields(e, quote))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), list.length) }, () => worker()))
  if (stats.rejected) {
    console.log(
      `[${logTag}] quote-unverifiable rejection: ${stats.rejected} event(s) dropped — ` +
      rejected.map((r) => `${String(r.event?.title ?? '?').slice(0, 40)}（${r.reason}）`).join(' | '),
    )
  }
  if (stats.titleGateRejected) {
    console.log(`[${logTag}] quote-title-gate: ${stats.titleGateRejected} rejected by no-body title-overlap gate`)
  }
  if (stats.unchecked || stats.missing) {
    console.log(`[${logTag}] quote-unchecked: ${stats.unchecked} kept without body verification, ${stats.missing} kept with missing quote`)
  }
  if (stats.verified) console.log(`[${logTag}] quote-verified: ${stats.verified} event(s)`)
  const coverage = sourceCoverage(documents)
  if (documents.length) console.log('[document-coverage]', JSON.stringify(coverage))
  return { kept, rejected, stats, coverage, documents }
}

/**
 * 信源 URL 反查：LLM 不再产 URL（重构后产 src=文章索引），这里按 src 索引取
 * 文章 URL（检索层已把 Google News 跳转链接解码成直达原文）。src 非法/缺失时，
 * 若有证据锚文章（validateEventSourceAnchors 挂的 __sourceArticle）则绑定锚文章
 * URL——事件从哪篇文章来，信源就指向那篇文章（幻觉治本，ORA 案：
 * LLM 自由分配信源会错配到无关文章）；两者皆无则 URL 留空（宁缺勿错——错误
 * URL 摧毁信任甚于缺失 URL）。
 * 配图兜底：事件无 image 时优先用锚文章封面，再按标题最相似的文章封面补。
 */
export function fillSourceUrls(events, articles) {
  const list = articles ?? []
  if (!list.length && !(events ?? []).some((e) => e?.sources?.length || e?.__sourceArticle)) return
  for (const e of events ?? []) {
    const anchor = e?.__sourceArticle ?? null
    const anchorUrl = anchor ? (anchor.browserUrl ?? anchor.url ?? null) : null
    let imageFromSource = anchor && usableImage(anchor.image) ? anchor.image : null
    for (const s of e?.sources ?? []) {
      const rawSrc = s?.src
      const src = (rawSrc === null || rawSrc === undefined || rawSrc === '') ? -1 : Number(rawSrc)
      if (Number.isInteger(src) && src >= 0 && src < list.length) {
        const a = list[src]
        s.url = a.browserUrl ?? a.url ?? null
        if (usableImage(a.image)) imageFromSource = a.image
      } else if (anchorUrl) {
        // src 非法/缺失但有证据锚：绑定锚文章 URL（LLM 不再自由分配信源）。
        // 旧习惯返回的 url 字段不信任——错误 URL 摧毁信任甚于缺失 URL。
        s.url = anchorUrl
      } else {
        // 无锚且 src 非法/缺失：一律置 null（宁缺勿错），信源名仍保留。
        s.url = null
      }
      // 清掉临时 src 字段，不落库
      delete s.src
    }
    // 事件无任何 source 但带锚：补一条以锚文章为信源的 source（URL 不落空，
    // 且保证证据可追溯——幻觉治本）。锚是交易所/监管公告时 tier
    // 升格 official（信源优先级公告是一手官方信息，
    // 去重保留最高 tier 才有意义）。
    if (!(e.sources ?? []).length && anchorUrl) {
      e.sources = [{ name: anchor.domain ?? 'source', tier: isAnnouncementArticle(anchor) ? 'official' : 'mainstream', url: anchorUrl }]
    }
    // src 指向公告文章的 source：tier 升格 official（LLM 自由分配的 tier 未必
    // 知道 ASX/cninfo 是官方一手来源；锚文章即证据，证据的层级决定信源层级）。
    for (const s of e.sources ?? []) {
      if (!s?.url || s.tier === 'official') continue
      const bound = list.find((a) => (a?.browserUrl ?? a?.url ?? null) === s.url && isAnnouncementArticle(a))
      if (bound) s.tier = 'official'
    }
    // 域名校验（最小面）：所有 source（含锚兜底补出的那条）统一打 verified。
    // 放在最后一遍，确保 tier 升格/锚补源之后每条都有该字段（形状恒为布尔）。
    for (const s of e.sources ?? []) verifySourceDomain(s)
    delete e.__sourceArticle
    if (!e.image && imageFromSource) e.image = imageFromSource
    if (!e.image) {
      const byTitle = list
        .filter((c) => usableImage(c.image) && c.title)
        .map((c) => ({ ...c, score: titleSimScore(e.title, c.title) }))
        .sort((a, b) => b.score - a.score)[0]
      if (byTitle?.score >= 0.25) e.image = byTitle.image
    }
  }
}

export function fillProposalStoryMedia(stories, articles) {
  for (const s of stories ?? []) fillSourceUrls(s?.events, articles)
}

async function llmLayer(body, articles, { layer, windowLabel, anchors, existing, onProgress }) {
  if (!articles.length) return { events: [], relatedTickers: [], note: '' }
  const out = await llmJSONImpl(
    SYS,
    layeredBackfillPrompt({ ...body, articles, layer, windowLabel, anchors, existing }),
    (info) => onProgress?.({ phase: 'retry', ...info }),
  )
  return verifySweepEvents(out, articles, 'backfill')
}

export async function verifySweepEvents(out, articles, logTag) {
  const anchors = validateEventSourceAnchors(out?.events, articles, { requireAnchor: true, logTag })
  const quotes = await verifyEventQuotes(anchors.kept, articles, { logTag })
  const gate = rejectMacroRedlineEvents(quotes.kept, logTag)
  out.events = gate.kept
  out.rejectedCount = anchors.rejected.length + quotes.rejected.length + gate.rejected.length
  if (logTag === 'sweep' && quotes.rejected.length) {
    out.note = `${out.note ?? ''} 证据锚拒收 ${anchors.rejected.length + quotes.rejected.length} 条（sourceArticleTitle 未命中或 sourceQuote 正文检索失败）。`.trim()
  }
  fillSourceUrls(out.events, articles)
  return out
}

async function runLayerWindows(body, windows, { layer, existing, onProgress, perWindow, cap, imageMax }) {
  const rows = []
  let cursor = 0
  async function worker() {
    while (cursor < windows.length) {
      const idx = cursor++
      const iv = windows[idx]
      const windowLabel = `${fmtDay(new Date(iv.start))} → ${fmtDay(new Date(iv.end))}`
      try {
        const sub = await completeRetrieval(() => retrieveBackfill(body.query, body.queryEn, new Date(iv.start).toISOString(), {
          endDate: new Date(iv.end).toISOString(),
          perWindow,
          cap,
        }))
        await enrichArticleImagesImpl(sub.articles, { max: imageMax })
        const out = await llmLayer(body, sub.articles, {
          layer,
          windowLabel,
          anchors: iv.anchors,
          existing,
          onProgress,
        })
        rows[idx] = { idx, iv, out, status: sub.articles.length ? 'ok' : 'empty' }
      } catch (err) {
        rows[idx] = { idx, iv, status: 'failed', out: { events: [], relatedTickers: [], note: '' }, error: err }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(BACKFILL_LAYER_CONCURRENCY, windows.length) }, () => worker()))
  return rows.filter(Boolean).sort((a, b) => a.idx - b.idx)
}

/**
 * L1 采样（信源优先级）：原有图 28 + 无图 44（cap 72）之上，
 * 公告来源文章（isAnnouncementArticle）不经采样直接进 L1——官方一手信息优先占
 * LLM 上下文；公告超 72 篇按日期取最新 72。普通文章在剩余名额内维持旧采样口径
 * （有图直取 + 无图跨步采样），公告排在最前（与抓取拼装顺序同口径）。
 * 纯函数导出供单测直调。
 */
export function sampleL1Articles(articles) {
  const list = articles ?? []
  if (list.length <= 72) return list
  const byDateDesc = (a, b) => +new Date(b.seendate) - +new Date(a.seendate)
  const byDateAsc = (a, b) => +new Date(a.seendate) - +new Date(b.seendate)
  const anns = list.filter(isAnnouncementArticle).sort(byDateDesc).slice(0, 72).sort(byDateAsc)
  const others = list.filter((a) => !isAnnouncementArticle(a))
  const slots = 72 - anns.length
  if (slots <= 0) return anns
  const withImg = others.filter((a) => usableImage(a.image))
  const noImg = others.filter((a) => !usableImage(a.image))
  const imgKeep = withImg.slice(0, Math.min(28, slots))
  const noImgSlots = slots - imgKeep.length
  const noImgKeep = noImgSlots > 0
    ? noImg
      .filter((_, i) => i % Math.max(1, Math.floor(noImg.length / 44)) === 0)
      .slice(0, Math.min(44, noImgSlots))
    : []
  return [...anns, ...imgKeep, ...noImgKeep]
}

export async function structureLayeredBackfill(body, articles, spanLabel, onProgress, opts = {}) {
  const startMs = body.startDate ? +new Date(body.startDate) : null
  const endMs = Date.now()
  // 各层窗口的检索上限可由调用方经 body.caps 覆盖（网页端只传参数；服务端校验并封顶 60）
  const capNum = (v, d) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.min(60, Math.round(n)) : d
  }
  const caps = body.caps ?? {}
  const existing = [...(body.existing ?? [])]
  const events = []
  const tickers = []
  const notes = []
  let urgency, urgencyReason
  let anchorRejected = 0

  onProgress?.({ phase: 'structure', chunk: 0, total: 3, added: 0, events: 0, layer: 1 })
  const l1Articles = sampleL1Articles(articles)
  const layer1 = await llmLayer(body, l1Articles, {
    layer: 1,
    windowLabel: spanLabel,
    anchors: [],
    existing,
    onProgress,
  })
  anchorRejected += layer1.rejectedCount ?? 0
  // 商品专题页域身份（D 路多维指纹 C1b）：分层去重时注入 scopeCommodityRefs
  const scopeCommodityRefs = body?.commodityRef ? [body.commodityRef] : null
  // 去重 opts 统一：tier 保留（sourceTiers 由 executeSweep 从调用方透传——存量行
  // 只有 sourceIds，需映射回 tier 才能比较「保留最高 tier」）+ 商品域指纹。
  const dedupeOpts = { scopeCommodityRefs, ...(opts?.sourceTiers ? { sourceTiers: opts.sourceTiers } : {}) }
  // Keep the prompt compact, but let the write transaction reconcile every source.
  const candidates = opts.canonical ? [] : null
  function selectLayer(rows = []) {
    candidates?.push(...structuredClone(rows))
    const { kept, merged, replaced } = dedupeEventsDetailed(rows, existing, dedupeOpts)
    mergeDupTickersIntoExisting(merged)
    applyReplacedToExisting(existing, replaced)
    events.push(...kept)
    const replacements = new Set((replaced ?? []).map(r => r.event))
    for (const event of kept) if (!replacements.has(event)) existing.push(event)
    return kept
  }
  let got = selectLayer(layer1.events ?? [])
  for (const t of layer1.relatedTickers ?? []) if (typeof t === 'string' && !tickers.includes(t)) tickers.push(t)
  if (layer1.urgency != null) urgency = layer1.urgency
  if (layer1.urgencyReason) urgencyReason = layer1.urgencyReason
  if (layer1.note) notes.push(layer1.note)
  onProgress?.({ phase: 'structure', chunk: 1, total: 3, added: got.length, events: events.length, layer: 1 })

  const layer1Anchors = sortedValidEvents([...got, ...(body.existing ?? [])]).filter((e) => e.major || got.includes(e))
  const intervals = timelineIntervals(layer1Anchors, startMs ?? eventTime(articles[0]) ?? Date.now() - 30 * DAY_MS, endMs)
    .sort((a, b) => (b.end - b.start) - (a.end - a.start))
    .slice(0, 8)

  let layer2Added = 0
  let layer2WindowsWithEvents = []
  const layer2Rows = await runLayerWindows(body, intervals, { layer: 2, existing, onProgress, perWindow: capNum(caps.l2PerWindow, 5), cap: capNum(caps.l2Cap, 45), imageMax: 12 })
  for (const row of layer2Rows) {
    const { idx, iv, out, error } = row
    anchorRejected += out.rejectedCount ?? 0
    got = selectLayer(out.events ?? [])
    for (const t of out.relatedTickers ?? []) if (typeof t === 'string' && !tickers.includes(t)) tickers.push(t)
    if (out.note) notes.push(out.note)
    if (error) notes.push(`第 2 层窗口失败：${String(error.message ?? error).slice(0, 80)}`)
    layer2Added += got.length
    if (got.length) layer2WindowsWithEvents.push({ ...iv, newEvents: got })
    onProgress?.({ phase: 'structure', chunk: idx + 1, total: intervals.length, added: got.length, events: events.length, layer: 2 })
  }

  let layer3Added = 0
  const layer3Windows = layer2WindowsWithEvents
    .flatMap((iv) => timelineIntervals(sortedValidEvents([...iv.anchors, ...iv.newEvents]), iv.start, iv.end))
    .sort((a, b) => (b.end - b.start) - (a.end - a.start))
    .slice(0, 6)
  const layer3Rows = await runLayerWindows(body, layer3Windows, { layer: 3, existing, onProgress, perWindow: capNum(caps.l3PerWindow, 4), cap: capNum(caps.l3Cap, 30), imageMax: 8 })
  for (const row of layer3Rows) {
    const { idx, out, error } = row
    anchorRejected += out.rejectedCount ?? 0
    got = selectLayer(out.events ?? [])
    for (const t of out.relatedTickers ?? []) if (typeof t === 'string' && !tickers.includes(t)) tickers.push(t)
    if (out.note) notes.push(out.note)
    if (error) notes.push(`第 3 层窗口失败：${String(error.message ?? error).slice(0, 80)}`)
    layer3Added += got.length
    onProgress?.({ phase: 'structure', chunk: idx + 1, total: layer3Windows.length, added: got.length, events: events.length, layer: 3 })
  }

  const windows = [layer2Rows, layer3Rows].flatMap((rows, i) => rows.map(({ iv, status }) => ({
    id: `L${i + 2}/${new Date(iv.start).toISOString()}..${new Date(iv.end).toISOString()}`, status,
  })))
  return {
    windows,
    events: candidates ?? events,
    urgency,
    urgencyReason,
    relatedTickers: tickers.slice(0, 8),
    note: `三层自动补全：主干 ${events.length - layer2Added - layer3Added} 条，中层 ${layer2Added} 条，细层 ${layer3Added} 条。${anchorRejected ? `证据锚拒收 ${anchorRejected} 条（sourceArticleTitle 未命中或 sourceQuote 正文检索失败）。` : ''}${notes.at(-1) ?? ''}`,
    aborted: windows.some(w => w.status === 'failed'),
  }
}

// Both scheduled and manual sweeps give filings priority over secondary news.
// Filter URLs against earlier sources only, preserving each provider's own ordering.
// Short cron refreshes skip the manual backfill cache and non-mainland Chinese queries.
export async function prioritySources({
  query, queryEn, tickers, stock, commodityRef, cron = false,
  backfill = false, startDate = null, rawStartDate = null,
}) {
  const articles = []
  const vias = []
  const failedSources = []
  const seen = new Set()
  const unseen = article => !article.url || !seen.has(article.url)
  const result = {
    failedSources,
    merge(base, via) {
      return {
        articles: [...articles, ...(base ?? []).filter(unseen)],
        via: [...vias, via ?? 'none'].filter(Boolean).join(' + '),
      }
    },
  }
  if (isMacro()) return result

  const prefix = cron ? '[cron]' : '[sweep]'
  const symbols = Array.isArray(tickers) ? tickers.join(', ') : ''
  const from = () => startDate ? +new Date(startDate) : Date.now() - 30 * DAY_MS
  const range = () => ({ startDate: startDate ?? fmtDay(new Date(from())), endDate: fmtDay(new Date()) })

  async function collect(name, tag, fetchRows, unit = ' articles', target = symbols || 'n/a') {
    try {
      const rows = await fetchRows()
      if (!rows.length) return
      const outlets = tag ? null : [...new Set(rows.map(a => a.source).filter(Boolean))]
      const fresh = rows.filter(unseen)
      if (!fresh.length) return
      for (const row of fresh) if (row.url) seen.add(row.url)
      articles.push(...fresh)
      vias.push(tag ?? outlets.join('+'))
      const detail = outlets ? `${outlets.join(', ')}; ${target}` : target
      console.log(`${prefix} ${name}: +${fresh.length}${unit} (${detail})`)
    } catch (err) {
      failedSources.push(name)
      console.log(`${prefix} ${name} fetch failed (non-fatal): ${err.message}`)
    }
  }

  await collect('exchange announcements', null, () => exchangeAnnouncementsForTickers(tickers, range()), '')
  await collect('SEC EDGAR', 'sec-edgar', () => secFilingsForTickers(tickers, { sinceMs: from() }), ' filings')

  // EODHD accepts dates older than the segmented RSS window. Read its watermark
  // before a forceFullStructure request can clear the base retrieval watermark.
  const mark = backfill ? backfillStructureMark(query, queryEn ?? null) : null
  if (stock && tickers?.length) {
    await collect('EODHD news', 'eodhd-news', () => {
      const rawMs = rawStartDate ? +new Date(rawStartDate) : NaN
      const start = Number.isFinite(rawMs) ? Math.max(rawMs, +new Date(LIMITS.eodhd.newsEarliestDate)) : from()
      return eodhdNewsForTickers(tickers, {
        from: fmtDay(new Date(start)), to: fmtDay(new Date()),
        ...(!cron && { maxArticles: LIMITS.eodhd.newsSweepMaxArticles, usePrefetched: Boolean(mark), prefetchedFloor: mark }),
      })
    })
  }
  if (!cron || (stock && tickers?.some(t => /\.(SS|SZ)$/i.test(t)))) {
    await collect('CN zh sources', 'eastmoney-sina', () => cnZhNewsForSweep(query, tickers, {
      ...(!cron && { commodityRef: commodityRef ?? null }), ...range(),
    }), ' articles', symbols || commodityRef || 'n/a')
  }
  return result
}

// 执行一次扫描/回填：检索 →（分段）结构化 → 服务器端去重。结果以返回值交给
// 调用方（同步 HTTP 响应，或异步经 SSE result 事件推送——绕开 Cloudflare 免费版
// 100 秒代理超时，见 /api/sweep）；任务状态由调用方记录。
export async function executeSweep(body, { backfill, timespan, msMode, progress, sourceTiers = null, canonical = false }) {
  // 起始日更早（如按上市日锚定的个股专题）时，回填起点收敛到最近 92 天
  // （GDELT/RSS 只覆盖 ~3 个月）。rawStartDate 保留原始起点：EODHD 新闻源
  // 可回溯 2021（全历史回填），其分支单独用放宽窗口（见下）。
  const rawStartDate = body.startDate ?? null
  const startDate = backfill && rawStartDate && Number.isFinite(+new Date(rawStartDate))
    ? effectiveBackfillStart(rawStartDate)
    : null
  // 治本（后端岗）：startDate 收敛到最近 92 天后同步回写 body——否则
  // structureLayeredBackfill 用原始 body.startDate 划分层窗口：104/107 只个股的
  // started_at 是 2016-08 建库日期，第 2/3 层窗口被撑成 448 天的 RSS 分段回溯
  // （单窗 30+ 次串行抓取 + 超大 LLM 上下文，单只个股 sweep 从分钟级膨胀到小时级）。
  // 商品页（commodityRef）的历史回填不受此收敛约束（商品深度回填走独立管线口径）。
  if (startDate && !body.commodityRef) body.startDate = startDate
  progress?.({ phase: 'retrieve', window: 0, total: 0, range: backfill ? 'backfill' : timespan, found: 0 })
  const priority = await prioritySources({
    query: body.query, queryEn: body.queryEn, tickers: body.story?.tickers,
    stock: body.story?.stock, commodityRef: body.commodityRef, backfill, startDate, rawStartDate,
  })
  let afterCommit
  let baseArticles = []
  let baseVia = 'none'
  let segmented = false
  let structuredUntil = null
  if (startDate) {
    // 深历史回填（forceFullStructure，EODHD全历史脚本）：清掉
    // structuredUntil 增量标记，强制本次全量结构化——92 天窗口外的老文章
    // （EODHD 2021+ 全历史）否则会被增量过滤（seendate > structuredUntil）
    // 整体滤掉。检索文章缓存保留（下次回填只补缺口），幂等靠 existing 去重。
    // 与 cachedRetrieveBackfill 的缓存读取在同一同步 tick 内完成，无竞态窗口。
    if (body.forceFullStructure === true) clearBackfillStructuredMark(body.query, body.queryEn ?? null)
    // Segmented date-window backfill from the story's start to today,
    // with a per-story cache so repeat runs only fetch the gap.
    // Falls back to the single-shot GDELT/RSS path if it comes up empty.
    try {
      const r = await cachedRetrieveBackfill(body.query, body.queryEn, startDate, { onProgress: progress, msMode })
      baseArticles = r.articles ?? []
      baseVia = r.via ?? baseVia
      structuredUntil = r.structuredUntil
      segmented = true
      afterCommit = r.afterCommit
    } catch (err) {
      throw new Error('Backfill incomplete: ' + err.message, { cause: err })
    }
  }
  if (startDate && priority.failedSources.length) throw new Error('Backfill sources failed: ' + priority.failedSources.join(', '))
  if (!segmented && !baseArticles?.length) {
    const r = await retrieveMulti(body.query, body.queryEn, { timespan, msMode })
    baseArticles = r.articles ?? []
    baseVia = r.via ?? baseVia
  }
  // 基础源拼装最后（公告/EODHD/中文源已在前面），URL 与优先级源去重
  const { articles, via } = priority.merge(baseArticles, baseVia)
  if (!articles.length) {
    progress?.({ phase: 'done', events: 0 })
    return { afterCommit, taskDetail: 'no articles', payload: { events: [], note: 'Retrieval found no recent articles.', articlesChecked: 0, via } }
  }
  progress?.({ phase: 'retrieve-done', found: articles.length })
  // Incremental structuring applies ONLY after a previous full backfill
  // completed (structuredUntil mark in the cache). A first-time backfill
  // always structures the whole range so seed-only timelines get filled.
  let toStructure = articles
  if (segmented && structuredUntil && Number.isFinite(+new Date(structuredUntil))) {
    const untilMs = +new Date(structuredUntil)
    toStructure = articles.filter((a) => +new Date(a.seendate) > untilMs - DAY_MS)
    console.log(`[sweep] incremental backfill (structuredUntil=${structuredUntil}): ${articles.length - toStructure.length} cached articles skipped, ${toStructure.length} new to structure`)
    if (!toStructure.length) {
      progress?.({ phase: 'done', events: 0 })
      return { afterCommit, taskDetail: 'no new articles', payload: { events: [], note: 'No new articles since the last backfill.', articlesChecked: 0, articlesRetrieved: articles.length, via } }
    }
  }
  const spanLabel = startDate ? `${String(startDate).slice(0, 10)} → ${fmtDay(new Date())}` : timespan
  await enrichArticleImagesImpl(toStructure, { max: backfill ? 36 : 24 })
  progress?.({ phase: 'structure', chunk: 0, total: segmented ? Math.ceil(toStructure.length / 15) : 1, added: 0, events: 0 })
  let out
  if (segmented) {
    out = await structureLayeredBackfill(body, toStructure, spanLabel, progress, { sourceTiers, canonical })
  } else {
    out = await llmJSONImpl(SYS, sweepPrompt({ ...body, articles: toStructure, backfill, timespan: spanLabel }), (info) => progress?.({ phase: 'retry', ...info }))
    await verifySweepEvents(out, toStructure, 'sweep')
  }
  if (!canonical && Array.isArray(out.events)) {
    const before = out.events.length
    // B 治本：去重命中时把新副本 tickers 并入旧行（body.existing 现在
    // 传的是真实事件对象引用，并入的链接随 story 持久化），不整体丢弃。
    const dedupRes = dedupeEventsDetailed(out.events, body.existing, {
      scopeCommodityRefs: body?.commodityRef ? [body.commodityRef] : null,
      ...(sourceTiers ? { sourceTiers } : {}),
    })
    mergeDupTickersIntoExisting(dedupRes.merged)
    out.events = dedupRes.kept
    if (out.events.length < before) console.log(`[sweep] server-side dedupe: ${before} → ${out.events.length} events`)
  }
  if (Array.isArray(out.events)) {
    for (const e of out.events) {
      const t = mergeTickersServerImpl(
        Array.isArray(e?.tickers) ? e.tickers : [],
        tickerRuleCandidatesImpl({ title: e?.title, summary: e?.summary }),
      ).slice(0, 8)
      if (t.length) e.tickers = t
      else delete e.tickers
    }
  }
  // Only mark the range as fully structured when nothing was aborted —
  // otherwise the next backfill must re-scan the missing window.
  if (out.aborted) {
    const failed = out.windows.filter(w => w.status === 'failed').map(w => w.id)
    progress?.({ phase: 'failed', failed })
    return { taskDetail: 'Incomplete backfill ' + failed.join(', '), payload: { aborted: true, events: [], failed } }
  }
  progress?.({ phase: 'done', events: (out.events ?? []).length })
  return {
    afterCommit,
    taskDetail: `${out.events?.length ?? 0} events from ${toStructure.length} articles`,
    payload: { ...out, articlesChecked: toStructure.length, articlesRetrieved: articles.length, via },
  }
}
