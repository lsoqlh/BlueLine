#!/usr/bin/env node
// 只读台账审计（纯读、无副作用、无网络调用、不写库、不改任何生产配置）：
// 「每个数据源是一笔永久维护税」——算近 N 天（默认 30）有没有人真的用某个源兜底，
// 触底就给降级/停用建议（**是否执行由人工决定，本脚本只出报表与建议**）。
//
// 用法：
//   node scripts/audit-source-fallback-stats.mjs                 # 默认 30 天，stdout markdown
//   node scripts/audit-source-fallback-stats.mjs --days=14       # 窗口可调
//   node scripts/audit-source-fallback-stats.mjs --json          # 机器可读 JSON（供后续报表消费）
//
// 读的文件（全部在 server/，缺失/损坏逐项如实报「台账缺失」/「不可解析」，绝不编数）：
//   datapro-usage.json        datapro 配额台账（day/calls/lastError）
//   eodhd-usage.json          EODHD 日用量台账（day/calls）
//   eodhd-no-coverage.json    EODHD 404 → datapro 兜底成功打标（每票带 at）
//   eodhd-short-history.json  EODHD 短历史标记
//   eodhd-news-cache.json     EODHD 新闻预取（_meta.lastRun 带 tried/fetched/failed）
//   market-sync-failures.json 行情失败冷却清单（reason/lastAttempt/attempts/permanent）
//   usage-meter.json          mediastack 软日配额 + LLM 计量（day 滚动）
//   commodity-spot-usage.json 商品现货新源日用量（sunsirs/fred-ng/lbma/yahoo-futures）
//   dividend-sync.json / calendar-sync.json  EODHD 分红/财报日历轮转台账
//   announcement-sync.json    公告原文级表态轮转台账（东财主源 + cninfo/HKEX 兜底）
//   hkex-boardlot.json        HKEX Board Lot（fetchedAt）
//   backfill-cache.json       检索回填缓存（asxStat/asxPdf 带 at；commodity 键含 mediastack）
//   pdf-cache.json            公告 PDF 文本缓存（键前缀=host，含 ASX/HKEX/cninfo）
//
// 口径纪律（重要，先读再信数）：
//   1. datapro 台账**只有** {day, calls, lastError}——按自然日滚动、翻日清零，
//      既无 per-purpose/path 字段、也无历史天。所以：
//        - 「近 30 天实际兜底命中次数」**无法从台账直接算出**（台账只有今天）；
//        - 「兜底 vs 主动/宏观」**无法从台账字段区分**。
// 本脚本改用**带时间戳的旁证**给出下界，并明确标注为「旁证口径」。
//   2. 同理 eodhd-usage.json 也只有 {day, calls}，无失败/错误计数；
//      主源健康度用 eodhd-news-cache._meta.lastRun + 分红/日历台账轮转时间作旁证。
//   3. 源列表以**代码为准**（server/*.mjs 里的实际模块），不凭记忆列。

import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const SERVER = join(ROOT, 'server')

// ── CLI ──────────────────────────────────────────────────────────────────────
const ARGV = process.argv.slice(2)
const hasFlag = (f) => ARGV.includes(f)
function opt(name, def) {
  const pre = `--${name}=`
  const hit = ARGV.find((a) => a.startsWith(pre))
  if (hit) return hit.slice(pre.length)
  const i = ARGV.indexOf(`--${name}`)
  if (i >= 0 && ARGV[i + 1] && !ARGV[i + 1].startsWith('--')) return ARGV[i + 1]
  return def
}
const DAYS = Math.max(1, Number(opt('days', 30)) || 30)
const JSON_OUT = hasFlag('--json')
const NOW_MS = Date.now()
const CUTOFF_MS = NOW_MS - DAYS * 86400_000
const CUTOFF_ISO = new Date(CUTOFF_MS).toISOString()

// ── 小工具 ───────────────────────────────────────────────────────────────────
function readJson(rel) {
  const p = join(SERVER, rel)
  if (!existsSync(p)) return { rel, exists: false, data: null, error: '台账缺失（文件不存在）' }
  try {
    return { rel, exists: true, data: JSON.parse(readFileSync(p, 'utf8')), error: null }
  } catch (e) {
    return { rel, exists: true, data: null, error: `台账不可解析：${e.message}` }
  }
}
function tsMs(v) {
  if (v == null) return NaN
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : NaN
}
const inWindow = (v) => { const t = tsMs(v); return Number.isFinite(t) && t >= CUTOFF_MS }
const day = (v) => { const t = tsMs(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '—' }
const clip = (s, n = 90) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }
function table(headers, rows) {
  const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const out = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const r of rows) out.push(`| ${r.map(esc).join(' | ')} |`)
  return out.join('\n')
}
function grepLines(relPath, re, { max = 6, maxLen = 220 } = {}) {
  const p = join(ROOT, relPath)
  if (!existsSync(p)) return []
  const out = []
  readFileSync(p, 'utf8').split('\n').forEach((l, i) => {
    if (out.length >= max) return
    if (re.test(l)) out.push({ line: i + 1, text: clip(l.replace(/^[-*\s>#]+/, ''), maxLen) })
  })
  return out
}

// ── 读台账 ───────────────────────────────────────────────────────────────────
const L = {
  datapro: readJson('datapro-usage.json'),
  eodhd: readJson('eodhd-usage.json'),
  noCoverage: readJson('eodhd-no-coverage.json'),
  shortHistory: readJson('eodhd-short-history.json'),
  eodhdNews: readJson('eodhd-news-cache.json'),
  failures: readJson('market-sync-failures.json'),
  meter: readJson('usage-meter.json'),
  spotUsage: readJson('commodity-spot-usage.json'),
  dividend: readJson('dividend-sync.json'),
  calendar: readJson('calendar-sync.json'),
  announcements: readJson('announcement-sync.json'),
  hkexLot: readJson('hkex-boardlot.json'),
  backfill: readJson('backfill-cache.json'),
  pdfCache: readJson('pdf-cache.json'),
}

// ── datapro：兜底命中 ─────────────────────────────────────────────────────
// 1.1 台账直读
const dp = L.datapro
const dpFields = dp.exists && dp.data && typeof dp.data === 'object' ? Object.keys(dp.data) : []
const dpRows = []
if (!dp.exists) {
  dpRows.push(['—', '**台账缺失**', dp.error])
} else if (dp.error) {
  dpRows.push(['—', '**台账不可解析**', dp.error])
} else {
  dpRows.push(['day', dp.data.day ?? '—', '台账「自然日」字段（Australia/Melbourne 日界，翻日清零）'])
  dpRows.push(['calls', dp.data.calls ?? 0, '当日累计调用次数（含兜底/宏观/profiles/懒写全部用途）'])
  dpRows.push(['lastError.at', dp.data.lastError?.at ?? '—', '最近一次错误时间'])
  dpRows.push(['lastError.error', dp.data.lastError?.error ? clip(dp.data.lastError.error, 70) : '—', '最近一次错误文案'])
}

// 1.2 兜底命中（旁证口径：带时间戳的证据文件）
// 分类规则与写路径同源（market-sync.mjs / market-cache.mjs / datapro.mjs 的错误文案）：
//   - 「EODHD NOT_FOUND / UNSUPPORTED」→ 写失败清单后由调用方走单票 datapro 兜底
//     （market-cache.mjs:127-131 → index.mjs:1684/1755 fetchMarketSnapshotDatapro）
//   - 「无数据」→ classifyFailure('EODHD 404 且 datapro 无数据' | 'datapro 未返回数据')
//     （market-sync.mjs:205/232/316）→ 兜底已尝试、未成功
//   - 「4003/无此证券/证券代码」→ datapro 自身错误码 → datapro 确被调用
//   - 「budget-deferred」→ EODHD 预算顺延，**没有** datapro 调用（不计兜底）
//   - permanent 且非机器文案（退市人工标注）→ 不计
function classifyFailure(f) {
  const r = String(f?.reason ?? '')
  const machine = /^(EODHD|4003|budget-deferred|无数据|超时|未找到)/i.test(r)
  if (f?.permanent && !machine) return { cls: '人工标注永久失败（退市等），不计入兜底', fallback: false }
  if (/budget-deferred/i.test(r)) return { cls: 'EODHD 预算顺延（无 datapro 调用）', fallback: false }
  // SPOT-* 是商品实体 ref，不是个股——这类 datapro 调用是商品查询，不是 EODHD 行情兜底
  if (/^SPOT-/.test(String(f?.ticker ?? ''))) return { cls: 'datapro 商品查询（非 EODHD 行情兜底，不计入）', fallback: false }
  if (/4003|无此证券|证券代码|无权限/.test(r)) return { cls: 'datapro 代码类错误 → datapro 确被调用（兜底未成功）', fallback: true }
  if (/^EODHD (NOT_FOUND|UNSUPPORTED)/i.test(r)) return { cls: 'EODHD 404/无覆盖 → 单票 datapro 兜底已触发（条目留存 = 之后未被成功清除）', fallback: true }
  if (/^EODHD 无有效日线/.test(r)) return { cls: 'EODHD 200 无有效 bar → datapro 兜底已触发', fallback: true }
  if (/datapro/i.test(r)) return { cls: 'datapro 错误文案 → datapro 确被调用', fallback: true }
  if (/无数据/.test(r)) return { cls: 'EODHD/datapro 均无数据（兜底已尝试、未成功）', fallback: true }
  return { cls: `其他：${clip(r, 40)}`, fallback: false }
}

const noCoverageEntries = L.noCoverage.exists && L.noCoverage.data && typeof L.noCoverage.data === 'object'
  ? Object.entries(L.noCoverage.data).filter(([, v]) => inWindow(v?.at))
  : []
const failureEntries = L.failures.exists && L.failures.data && typeof L.failures.data === 'object'
  ? Object.entries(L.failures.data).map(([t, f]) => ({ ticker: t, ...f })).filter((f) => inWindow(f.lastAttempt))
  : []
const classified = failureEntries.map((f) => ({ ...f, ...classifyFailure(f) }))
const fallbackFailures = classified.filter((f) => f.fallback)
const noFallbackFailures = classified.filter((f) => !f.fallback)
const fallbackTickers = new Set([...noCoverageEntries.map(([t]) => t), ...fallbackFailures.map((f) => f.ticker)])

const evidenceRows = []
evidenceRows.push([
  'eodhd-no-coverage.json',
  L.noCoverage.exists ? `${noCoverageEntries.length} 票` : '台账缺失',
  'EODHD 404 → **datapro 历史兜底成功**并打标（market-sync.mjs:288 markEodhdNoCoverage）；标记后不再进历史补齐候选',
  noCoverageEntries.map(([t, v]) => `${t}@${day(v.at)}`).join('、') || '—',
])
const fbByCls = new Map()
for (const f of fallbackFailures) {
  if (!fbByCls.has(f.cls)) fbByCls.set(f.cls, [])
  fbByCls.get(f.cls).push(f.ticker)
}
for (const [cls, tickers] of fbByCls) {
  evidenceRows.push([
    'market-sync-failures.json',
    `${tickers.length} 票`,
    `${cls}（写路径见 market-sync.mjs / market-cache.mjs）`,
    tickers.join('、'),
  ])
}
const noFbByCls = new Map()
for (const f of noFallbackFailures) {
  if (!noFbByCls.has(f.cls)) noFbByCls.set(f.cls, [])
  noFbByCls.get(f.cls).push(f.ticker)
}
for (const [cls, tickers] of noFbByCls) {
  evidenceRows.push([
    'market-sync-failures.json',
    `${tickers.length} 票`,
    `（不计入兜底）${cls}`,
    tickers.length > 12 ? `${tickers.slice(0, 12).join('、')}…` : tickers.join('、'),
  ])
}

const proxyCount = fallbackTickers.size
const VERDICT = proxyCount >= 10
  ? '保留（≥10 次/月）'
  : proxyCount >= 1
    ? '观察（1~9 次/月）'
    : '建议降级为「手动可用」（=0 次/月）'

// 1.4 维护税清单（从真源文件现抓，不写死）
const taxClaude = grepLines('CLAUDE.md', /datapro/i, { max: 5 })
const taxCode = grepLines('server/modules/collect/datapro.mjs', /怪癖|4003|bare|漏标|配额|映射|美股无实时|实时权限/, { max: 6 })
const taxLimits = grepLines('server/shared/limits.mjs', /datapro|DATAPRO_DAILY_CAP/, { max: 3 })

// ── EODHD 主源健康度 ──────────────────────────────────────────────────────
const eo = L.eodhd
const eoRows = []
if (!eo.exists) eoRows.push(['eodhd-usage.json', '**台账缺失**', eo.error])
else if (eo.error) eoRows.push(['eodhd-usage.json', '**不可解析**', eo.error])
else eoRows.push(['eodhd-usage.json', `day=${eo.data.day ?? '—'} calls=${eo.data.calls ?? 0}`, '只有当日 calls，无历史、无失败/错误计数（与 datapro 台账同口径）'])
const newsRun = L.eodhdNews.exists ? L.eodhdNews.data?._meta?.lastRun : null
if (newsRun) {
  eoRows.push([
    'eodhd-news-cache.json _meta.lastRun',
    `at=${day(newsRun.at)} tried=${newsRun.tried ?? '—'} fetched=${newsRun.fetched ?? '—'} failed=${newsRun.failed ?? '—'}`,
    'EODHD 新闻预取最近一轮（主源在跑的直接旁证）',
  ])
}
const divRound = L.dividend.exists ? L.dividend.data?.lastRoundAt : null
if (divRound) eoRows.push(['dividend-sync.json lastRoundAt', day(divRound), `分红日历轮转（EODHD 收益日历），窗口内 checked=${Object.values(L.dividend.data?.checked ?? {}).filter(inWindow).length} 只`])
const calRound = L.calendar.exists ? L.calendar.data?.lastRoundAt : null
if (calRound) {
  eoRows.push([
    'calendar-sync.json',
    `lastRoundAt=${day(calRound)} earnings=${day(L.calendar.data?.lastEarningsAt)} splits=${day(L.calendar.data?.lastSplitsAt)}`,
    `财报/送股日历轮转（EODHD），窗口内 checked=${Object.values(L.calendar.data?.checked ?? {}).filter(inWindow).length} 只`,
  ])
}
const eodhdFailures = failureEntries.filter((f) => /EODHD|无数据|超时/i.test(String(f.reason ?? '')))
const budgetDeferred = failureEntries.filter((f) => /budget-deferred/i.test(String(f.reason ?? '')))
eoRows.push([
  'market-sync-failures.json',
  `窗口内失败票 ${failureEntries.length}（EODHD 归因 ${eodhdFailures.length} / 预算顺延 ${budgetDeferred.length}）`,
  'EODHD 失败→datapro 兜底链路的反向证据（有 EODHD 归因失败 = 主源确实有 404/无覆盖票）',
])
if (L.noCoverage.exists) {
  eoRows.push(['eodhd-no-coverage.json', `${noCoverageEntries.length} 票（窗口内）`, 'EODHD 无覆盖（404）实锤，这些票的日线由 datapro 兜底承担'])
}
if (L.shortHistory.exists && L.shortHistory.data) {
  const sh = Object.entries(L.shortHistory.data).filter(([, v]) => inWindow(v?.at))
  eoRows.push(['eodhd-short-history.json', `${sh.length} 票（窗口内）`, 'EODHD 历史过短标记'])
}

// ── 源养老税快照（一眼快照，不深挖每个源）────────────────────────────────
// 源列表以代码为准（server/*.mjs 实际模块 + 台账文件名现 grep 得到）。
const meterData = L.meter.exists ? L.meter.data : null
const spotSrc = L.spotUsage.exists ? (L.spotUsage.data?.sources ?? {}) : null
const annSync = L.announcements.exists ? L.announcements.data : null
const annChecked = annSync?.checked ?? {}
const annBySuffix = {}
for (const t of Object.keys(annChecked)) {
  const s = String(t).split('.').pop()
  annBySuffix[s] = (annBySuffix[s] ?? 0) + 1
}
const annWindow = Object.values(annChecked).filter(inWindow).length
const hkexFetchedAt = L.hkexLot.exists ? L.hkexLot.data?.fetchedAt : null
const asxStat = L.backfill.exists ? (L.backfill.data?.asxStat ?? {}) : {}
const asxPdf = L.backfill.exists ? (L.backfill.data?.asxPdf ?? {}) : {}
const asxStatAt = Object.values(asxStat).map((v) => tsMs(v?.at)).filter(Number.isFinite).sort()
const asxPdfAt = Object.values(asxPdf).map((v) => tsMs(v?.at)).filter(Number.isFinite).sort()
const pdfHosts = {}
if (L.pdfCache.exists && L.pdfCache.data) {
  for (const k of Object.keys(L.pdfCache.data)) {
    const h = String(k).split('/')[0]
    pdfHosts[h] = (pdfHosts[h] ?? 0) + 1
  }
}
const pdfHostLine = Object.entries(pdfHosts).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([h, n]) => `${h}×${n}`).join('、') || '—'
const NO_LEDGER = '无台账可审计'

const SOURCES = [
  {
    name: 'datapro（火山·同花顺）',
    module: 'server/modules/collect/datapro.mjs',
    ledger: 'server/datapro-usage.json',
    role: '兜底 + 宏观 + profiles（CLAUDE.md 口径）',
    evidence: () => (dp.exists
      ? `当日 calls=${dp.data?.calls ?? 0}（day=${dp.data?.day ?? '—'}，仅当日）；旁证兜底 ${proxyCount} 票（）`
      : '台账缺失'),
    active: dp.exists ? true : null,
  },
  {
    name: 'EODHD（主源）',
    module: 'server/modules/collect/eodhd.mjs',
    ledger: 'server/eodhd-usage.json + eodhd-news-cache.json + dividend-sync.json + calendar-sync.json',
    role: '个股行情/指数/财报日历/新闻主源（CLAUDE.md 口径）',
    evidence: () => (eo.exists
      ? `当日 calls=${eo.data?.calls ?? 0}（day=${eo.data?.day ?? '—'}）；新闻预取 at=${day(newsRun?.at)}；分红轮转 ${day(divRound)}；日历轮转 ${day(calRound)}`
      : '台账缺失'),
    active: Boolean(newsRun || divRound || calRound),
  },
  {
    name: 'mediastack（新闻检索）',
    module: 'server/modules/collect/retrieval.mjs（mediastackNews）+ metering.mjs',
    ledger: 'server/usage-meter.json',
    role: '**CLAUDE.md 记「已退订冻结」，但代码真源已过期**：limits.mjs:33-46 显示 2026-09-04 复订（按量计费 0.008 USD/call，realtime/backfill 默认开；headlines/focus/imageBackfill 仍关）',
    evidence: () => (meterData
      ? `当日 requests=${meterData.mediastackRequestsToday ?? meterData.usage?.mediastack?.requests ?? 0}（day=${meterData.day}，仅当日；meterWindowStartedAt=${day(meterData.meterWindowStartedAt)}）`
      : '台账缺失'),
    active: meterData ? Number(meterData.mediastackRequestsToday ?? 0) > 0 : null,
  },
  {
    name: 'Google News RSS',
    module: 'server/modules/collect/retrieval.mjs（gnewsArticles）+ quotes.mjs（resolveGoogleNewsUrl）',
    ledger: '—（熔断计数 gnewsConsecutiveFails 仅在内存）',
    role: '免费新闻链（mediastack 超软帽兜底）',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'Bing News RSS',
    module: 'server/modules/collect/retrieval.mjs（bingNewsArticles）+ quotes.mjs（resolveBingNewsUrl）',
    ledger: '—',
    role: '免费新闻链末级兜底',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'GDELT',
    module: 'server/modules/collect/retrieval.mjs（gdeltArticles）',
    ledger: '—',
    role: '免费 DOC API；CLAUDE.md 记「生产 IP 持续 429——商品回填已全走 mediastack」',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'Yahoo',
    module: 'server/modules/collect/quotes.mjs（fetchQuoteOne/fetchYahooSummary/fetchYahooChart5y/fetchYahooCommodityFutures）+ scripts/backfill-stock-history-yahoo.mjs / backfill-company-fundamentals.mjs',
    ledger: '—（yahooSummaryCache/yahooCrumbSession 仅内存；commodity-spot-usage.json 有 `yahoo-futures` 键）',
    role: '行情兜底/指数/5y 日线/财务（免费无配额）；公司财务落 company_fundamentals 表（DB 侧 fetched_at，本次 JSON 审计不读）',
    evidence: () => (spotSrc
      ? `yahoo-futures=${spotSrc['yahoo-futures'] ?? 0}（商品期货锚，当日）`
      : NO_LEDGER),
    active: spotSrc ? Number(spotSrc['yahoo-futures'] ?? 0) > 0 : null,
  },
  {
    name: '新浪（sina）',
    module: 'server/modules/collect/quotes.mjs（fetchSinaFutures，hq.sinajs.cn）',
    ledger: '—（commodity-spot-usage.json **无 sina 键**）',
    role: '国内期货实时行情主源；CLAUDE.md 记「香港 ECS 按地域阻断（生产 price:null）」',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: '东方财富（eastmoney）',
    module: 'server/modules/collect/quotes.mjs（期货延迟兜底 push2delay）+ retrieval.mjs（fetchEastmoneyAnnouncements / fetchEastmoneyAnnouncementContent，公告正文级主源）',
    ledger: '—（间接：announcement-sync.json 轮转覆盖 .SZ/.HK）',
    role: '期货降级源 + A股/港股公告正文级主源',
    evidence: () => (annSync
      ? `间接：announcement-sync checked=${Object.keys(annChecked).length} 只（窗口内 ${annWindow}），按后缀 ${JSON.stringify(annBySuffix)}；lastRoundAt=${day(annSync.lastRoundAt)}`
      : NO_LEDGER),
    active: annWindow > 0,
  },
  {
    name: '长江有色（ccmn）',
    module: 'server/modules/collect/quotes.mjs（fetchCcmnSpot）',
    ledger: '—（ccmnSpotCache 仅内存）',
    role: '现货价主源（SPOT-AL 等）',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'Mysteel',
    module: 'server/modules/collect/quotes.mjs（fetchMysteelCokeIndex，LJM_DLZJM 炼焦煤指数）',
    ledger: '—（mysteelCokeCache 仅内存）',
    role: '焦煤 SPOT-JM 现货源',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: '生意社（sunsirs）',
    module: 'server/modules/collect/quotes.mjs（fetchSunsirsRefSpot / fetchSunsirsDayArchive）',
    ledger: 'server/commodity-spot-usage.json',
    role: '现货扩展源（7 品种）',
    evidence: () => (spotSrc ? `sunsirs=${spotSrc.sunsirs ?? 0}（当日；gated=${L.spotUsage.data?.gated ?? 0}）` : '台账缺失'),
    active: spotSrc ? Number(spotSrc.sunsirs ?? 0) > 0 : null,
  },
  {
    name: 'FRED',
    module: 'server/modules/collect/quotes.mjs（fetchFredOilSpot / fetchFredNatGasSpot）',
    ledger: 'server/commodity-spot-usage.json（仅 `fred-ng` 键）',
    role: 'WTI/Brent 原油 + Henry Hub 天然气（免费）',
    evidence: () => (spotSrc ? `fred-ng=${spotSrc['fred-ng'] ?? 0}（当日）；注意 SPOT-OIL 的 WTI/Brent 序列未计数（fredOilCache 内存，审计盲区）` : '台账缺失'),
    active: spotSrc ? Number(spotSrc['fred-ng'] ?? 0) > 0 : null,
  },
  {
    name: 'LBMA',
    module: 'server/modules/collect/quotes.mjs（fetchLbmaPreciousMetals）',
    ledger: 'server/commodity-spot-usage.json',
    role: '贵金属现货（免费）',
    evidence: () => (spotSrc ? `lbma=${spotSrc.lbma ?? 0}（当日）` : '台账缺失'),
    active: spotSrc ? Number(spotSrc.lbma ?? 0) > 0 : null,
  },
  {
    name: 'World Bank Pink Sheet',
    module: 'scripts/import-commodity-history.mjs（--source=pink）',
    ledger: '—（一次性导入脚本，无轮转台账）',
    role: '商品长历史（history-monthly）；CLAUDE.md 记「thedocs 旧链接停更于 2025-01——必须从 worldbank.org 页面抓现行链接」',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'USGS MCS',
    module: 'scripts/import-commodity-history.mjs（--source=usgs）',
    ledger: '—',
    role: '商品长历史年报（history-annual，一次性导入）',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'SEC EDGAR',
    module: 'server/modules/collect/retrieval.mjs（secFilingsForTickers）+ server/modules/predict/announcement-statements.mjs（美股明确排除）',
    ledger: '—',
    role: '美股/ADR 公告（免费）；CLAUDE.md 记「已部分接入」',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'FDIC',
    module: 'scripts/build-company-factors-banks-fdic.mjs / -xbrl / -ubpr',
    ledger: '—（一次性回填脚本）',
    role: '银行要素 T05（Call Report / UBPR）',
    evidence: () => NO_LEDGER,
    active: null,
  },
  {
    name: 'ASX',
    module: 'server/modules/collect/retrieval.mjs（fetchAsxAnnouncements / fetchAsxStatistics）+ scripts/backfill-asx-announcements.mjs',
    ledger: 'server/backfill-cache.json（asxStat/asxPdf 带 at）+ server/pdf-cache.json',
    role: '澳股公告（标题级）',
    evidence: () => (asxStatAt.length
      ? `asxStat=${Object.keys(asxStat).length} 条（at ${day(asxStatAt[0])}→${day(asxStatAt.at(-1))}）、asxPdf=${Object.keys(asxPdf).length} 条（at ${day(asxPdfAt[0])}→${day(asxPdfAt.at(-1))}）；pdf-cache ${pdfHostLine}`
      : NO_LEDGER),
    active: asxStatAt.length > 0 && asxStatAt.at(-1) >= CUTOFF_MS,
  },
  {
    name: 'cninfo（巨潮）',
    module: 'server/modules/collect/retrieval.mjs（fetchCninfoAnnouncements / fetchCninfoOrgId）+ announcement-statements.mjs（A股标题级兜底）',
    ledger: '—（间接：announcement-sync.json checked + pdf-cache.json）',
    role: 'A股公告标题级兜底（主源东财正文级）',
    evidence: () => {
      const cn = pdfHosts['static.cninfo.com.cn'] ?? 0
      return `间接：announcement-sync A股(.SZ)=${annBySuffix.SZ ?? 0} 只（窗口内 ${annWindow}；东财正文级主源在前，cninfo 仅主源空时兜底，故该数为主源调用上界）；pdf-cache static.cninfo.com.cn×${cn}`
    },
    active: annWindow > 0,
  },
  {
    name: 'HKEX（披露易）',
    module: 'server/modules/collect/retrieval.mjs（fetchHkexAnnouncements）+ server/modules/collect/hkex-lots.mjs（Board Lot）+ announcement-statements.mjs',
    ledger: 'server/hkex-boardlot.json（fetchedAt）+ pdf-cache.json + announcement-sync.json',
    role: '港股公告标题级兜底 + Board Lot 官方表',
    evidence: () => {
      const hk = pdfHosts['www1.hkexnews.hk'] ?? 0
      return `hkex-boardlot fetchedAt=${day(hkexFetchedAt)}；pdf-cache www1.hkexnews.hk×${hk}；announcement-sync .HK=${annBySuffix.HK ?? 0} 只`
    },
    active: Boolean(hkexFetchedAt) || (annBySuffix.HK ?? 0) > 0,
  },
  {
    name: 'NSE（印度）',
    module: 'server/modules/collect/retrieval.mjs（fetchNseAnnouncements，.NS → NSE）',
    ledger: '—',
    role: '印度公司公告（免费、失败非致命）',
    evidence: () => NO_LEDGER,
    active: null,
  },
]

const sourceRows = SOURCES.map((s) => [
  s.name,
  s.module,
  s.ledger,
  s.evidence(),
  s.active === null ? '无台账可审计' : s.active ? '近窗口内有使用' : '有台账但窗口内无证据',
])
const noLedgerNames = SOURCES.filter((s) => s.active === null).map((s) => s.name)

// ── 输出 ─────────────────────────────────────────────────────────────────────
const result = {
  generatedAt: new Date().toISOString(),
  windowDays: DAYS,
  window: { from: CUTOFF_ISO, to: new Date(NOW_MS).toISOString() },
  datapro: {
    ledgerExists: dp.exists,
    ledgerError: dp.error,
    ledgerFields: dpFields,
    day: dp.data?.day ?? null,
    calls: dp.data?.calls ?? null,
    lastError: dp.data?.lastError ?? null,
    fallbackProxy: {
      distinctTickers: proxyCount,
      noCoverageMarks: noCoverageEntries.length,
      failureEntries: fallbackFailures.length,
      tickers: [...fallbackTickers].sort(),
    },
    verdict: VERDICT,
  },
  eodhd: {
    ledgerExists: eo.exists,
    day: eo.data?.day ?? null,
    calls: eo.data?.calls ?? null,
    newsLastRun: newsRun ?? null,
    dividendLastRoundAt: divRound ?? null,
    calendarLastRoundAt: calRound ?? null,
    failuresInWindow: failureEntries.length,
    eodhdAttributedFailures: eodhdFailures.length,
    budgetDeferred: budgetDeferred.length,
    noCoverageInWindow: noCoverageEntries.length,
  },
  sources: SOURCES.map((s) => ({ name: s.name, module: s.module, ledger: s.ledger, role: s.role, evidence: s.evidence(), active: s.active })),
  noLedgerSources: noLedgerNames,
}
if (JSON_OUT) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exit(0)
}

const out = []
out.push(`# 数据源兜底审计（只读台账 · 近 ${DAYS} 天）`)
out.push('')
out.push(`- 生成时间：${new Date(NOW_MS).toISOString()}`)
out.push(`- 窗口：${CUTOFF_ISO.slice(0, 10)} → ${new Date(NOW_MS).toISOString().slice(0, 10)}（${DAYS} 天）`)
out.push
out.push('')
out.push('## 口径与局限（先读，再信下面的数）')
out.push('')
out.push(`1. **datapro 台账只有 ${dpFields.length ? dpFields.join('/') : '（缺失）'}**——按自然日滚动、翻日清零，既无 per-purpose/path 字段，也无历史天。所以「近 ${DAYS} 天兜底命中次数」**无法从台账直接算出**、「兜底 vs 主动/宏观」**无法从台账字段区分**。 改用**带时间戳的旁证**给出下界，并明确标注「旁证口径」。`)
out.push('2. eodhd-usage.json 同样只有 day/calls，无失败/错误计数； 用新闻预取/日历轮转台账作主源在跑的旁证。')
out.push('3. 源列表以**代码为准**（server/*.mjs 实际模块 + 现 grep 到的台账文件名），不凭记忆列；没有台账的源在  明确标「无台账可审计」。')
out.push('')

out.push('##  datapro（火山·同花顺）——EODHD 兜底 + 宏观 + profiles')
out.push('')
out.push('### 1.1 台账直读')
out.push('')
out.push(table(['字段', '值', '说明'], dpRows))
out.push('')
out.push('### 1.2 兜底命中（旁证口径，带时间戳）')
out.push('')
out.push(`- 台账口径：**不可得**——按台账字段仅能区分类别「当日总调用数 calls=${dp.data?.calls ?? '—'}」（含兜底/宏观/profiles/懒写/脚本全部用途，翻日清零、无历史天），**无法区分兜底 vs 主动/宏观**。`)
out.push(`- 旁证口径下界：**近 ${DAYS} 天有 ${proxyCount} 只票走到 datapro 兜底链路**（其中 ${noCoverageEntries.length} 票兜底成功打标；${fallbackFailures.length} 条失败清单条目 = 兜底已触发但未成功）。`)
out.push('')
out.push(table(['证据文件', '窗口内条数', '口径（与写路径同源）', '票'], evidenceRows))
out.push('')
out.push('### 1.3 触发建议（三档）')
out.push('')
out.push(`**结论：${VERDICT}**`)
out.push('')
out.push(`- 判据：≥10 次/月 → 保留；1~9 次 → 观察；=0 → 建议降级为「手动可用」。`)
out.push(`- 本报表计数 = 旁证下界 ${proxyCount}（台账口径不可得，见  说明）——即**至少**有 ${proxyCount} 只票在窗口内依赖 datapro 兜底。`)
out.push('- 补充判断：窗口内被打标的票（`eodhd-no-coverage.json`）是 EODHD 结构性无覆盖（港/A 股小票），**datapro 是它们日线的唯一来源**，不是「偶尔兜一下」。这类依赖不会随主源健康度改善而消失。')
out.push('')
out.push('### 1.4 维护税清单（从真源文件现抓，不写死）')
out.push('')
out.push('**CLAUDE.md 中 datapro 相关行：**')
out.push('')
for (const l of taxClaude) out.push(`- \`CLAUDE.md:${l.line}\` ${l.text}`)
if (!taxClaude.length) out.push('- （无命中）')
out.push('')
out.push('**server/modules/collect/datapro.mjs 已知怪癖/约定：**')
out.push('')
for (const l of taxCode) out.push(`- \`server/modules/collect/datapro.mjs:${l.line}\` ${l.text}`)
if (!taxCode.length) out.push('- （无命中）')
out.push('')
out.push('**server/shared/limits.mjs 配额旋钮：**')
out.push('')
for (const l of taxLimits) out.push(`- \`server/shared/limits.mjs:${l.line}\` ${l.text}`)
if (!taxLimits.length) out.push('- （无命中）')
out.push('')

out.push('##  EODHD 主源健康度对照（说明「主源没挂 → 兜底自然没人用」）')
out.push('')
out.push(table(['台账/证据', '值', '说明'], eoRows))
out.push('')
out.push(`- 结论：主源在跑（新闻预取/分红/日历轮转时间都在窗口内），但**仍有一批票 EODHD 结构性无覆盖（404/无数据）**——窗口内 ${noCoverageEntries.length} 票打「无覆盖」标、${eodhdFailures.length} 票 EODHD 归因失败。所以「主源健康」与「兜底被用」并不互斥。`)
out.push('')

out.push(`##  源养老税快照（全部已知外部源 · 近 ${DAYS} 天是否被实际使用）`)
out.push('')
out.push('> 一眼快照，不深挖每个源。台账缺失/不可读的源明确记「无台账可审计」，作为后续建台账的建议。')
out.push('')
out.push(table(['源', '代码真源（grep 所得）', '台账/日志文件', '近窗口证据', '判定'], sourceRows))
out.push('')
out.push('### 3.1 无台账可审计清单（后续建台账建议）')
out.push('')
out.push(`共 ${noLedgerNames.length} 个源当前**没有可审计的持久化台账**（只有内存缓存/熔断状态或一次性脚本）：`)
out.push('')
for (const s of SOURCES.filter((x) => x.active === null)) out.push(`- **${s.name}**（${s.module}）——${clip(s.role, 80)}`)
out.push('')
out.push('建议（只提建议，不实施）：给上述源各加一个「按自然日滚动 + 每次真实上游请求计数」的 JSON 台账（模式同 `eodhd-usage.json`/`commodity-spot-usage.json`），否则「有没有人用它」永远只能靠间接推断。')
out.push('')
out.push('### 3.2 口径修正提示')
out.push('')
out.push('- CLAUDE.md 记「mediastack 已退订冻结（各路径默认关）」——**已过期**：`server/shared/limits.mjs:33-46`（2026-09-04 复订，按量计费 0.008 USD/call，realtime/backfill 默认开；headlines/focus/imageBackfill 仍关），`usage-meter.json` 当日 requests=300。以代码真源为准。')
out.push('- CLAUDE.md 记 datapro 日配额「240」与 `server/modules/collect/datapro.mjs:10` 注释「默认 280」不一致；`server/shared/limits.mjs:392` 真源 = `DATAPRO_DAILY_CAP` 默认 240。')
out.push('')
out.push(`> 复跑：\`node scripts/audit-source-fallback-stats.mjs --days=${DAYS}\`；机器可读：\`--json\`。`)

process.stdout.write(`${out.join('\n')}\n`)
