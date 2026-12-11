#!/usr/bin/env node
// 要素引擎：T01 矿业「储量寿命 + 成本曲线」年报/公告 LLM 抽取。
//
// 流程（单票单次 LLM 调用抽双字段，省配额）：
//   1. 公告源定向取年报/业绩类公告（server/modules/collect/retrieval.mjs fetchAnnualReportAnnouncements：
//      东财公告 A/H 列表 + cninfo 真 orgId + HKEX/ASX 标题候选，按标题关键词过滤）；
//   2. 文本化：PDF 直链（ASX cmfyapp / cninfo / HKEX / 东财）走 server/shared/pdf-parse.mjs
//      extractPdfText（pdftotext 文本层零 API 成本 + host 白名单；扫描件视觉 OCR 默认关，
//      --vision 开启）；东财公告内容 API（fetchEastmoneyAnnouncementContent，分页数字化
//      全文，实测紫金 2025 年报摘要 3 页 / 2026 半年报 106 页）；HTML 页走 fetchReadable；
//      PDF 全文 >16K 字符先按「储量/成本/产量标记词+密度」选段再喂（年报参数区在正文后部）；
//      全无文本时降级 EODHD 英文新闻（全文 content，媒体转述口径）；
//   3. LLM 抽取（MINE_REPORT_SYS + mineReportExtractPrompt，flash 默认模型非 pro），
//      输出严格 JSON，no-disclosure 是合法结果；
//   4. 幂等覆盖 company_factors.payload.industry 的 reserveLife / costCurve 两字段
//      （只动这两个字段，general/commodityPricePercentile/builtAt 原样保留）；
//      抽取失败（LLM 报错/JSON 非法）不写该字段（下轮自愈）；
//      无文本源 → 写 status:'insufficient'（如实记录，区别于 no-disclosure）。
//
// 成本纪律：每票 ≤1 次 LLM 调用（预算 ¥8/次上限）；每票调用前过 autoBudgetGate
// （与 sweep llmCap 同源：日调用/日花费/余额跑道三重闸）+ 本地 BUDGET_CNY 护栏；
// 抽取失败计入 failed 统计，不重试不烧配额。
//
// 写库纪律：只写 company_factors 旁路表（不进 story 视图，防前端签名→回传循环；
// stock_market 同款教训）。WAL + busy_timeout 15s，与生产 server 进程共存（同
// build-company-factors.mjs 口径）。DDL 自建兜底，不依赖服务端 access.mjs 版本。
//
// 用法：
//   node scripts/build-company-factors-4b.mjs                 # dry-run：只取公告列表+文本可得性统计，不调 LLM 不写库
//   node scripts/build-company-factors-4b.mjs --yes           # 全量抽取并写入
//   node scripts/build-company-factors-4b.mjs --tickers=2899.HK,601899.SS --yes
//   node scripts/build-company-factors-4b.mjs --verify        # 抽样 4 家全流程抽取+原文摘录对账（不写库）
//   node scripts/build-company-factors-4b.mjs --verify --yes  # 抽样对账 + 写库
//   node scripts/build-company-factors-4b.mjs --yes --force   # 无视 TTL 全量强制重抽
// node scripts/build-company-factors-4b.mjs --yes --tickers=BHP.AX,ARU.AX --force # 指定票强制重抽（--tickers= 不限于）
//   node scripts/build-company-factors-4b.mjs --yes --vision  # PDF 扫描件开视觉 OCR（独立 Doubao 调用，不占 30 次帽）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { T01_TICKERS } from '../server/modules/process/industry-templates.mjs'
import {
  fetchAnnualReportAnnouncements, fetchEastmoneyAnnouncementContent,
} from '../server/modules/collect/retrieval.mjs'
import { fetchReadable } from '../server/modules/collect/quotes.mjs'
import { fetchEodNews } from '../server/modules/collect/eodhd.mjs'
import { extractPdfText } from '../server/shared/pdf-parse.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { recordLLMUsage, tokenCostCny, autoBudgetGate } from '../server/shared/metering.mjs'
import { MINE_REPORT_SYS, mineReportExtractPrompt } from '../server/modules/predict/prompts.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const ONLY_TICKERS = tickersArg ? new Set(tickersArg.split('=')[1].split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)) : null
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  const v = m.split('=')[1]
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
}
const BUDGET_CNY = arg('budget-cny', 8)   // 本次运行 LLM 花费上限（0=不限）
const MAX_CALLS = arg('max-calls', 40)    // 本次运行 LLM 调用数上限（硬防呆）
const TTL_DAYS = arg('ttl-days', 60)      // 抽取字段 TTL：两字段 asOf 均在此窗口内且已定案 → 跳过重抽
const FORCE = process.argv.includes('--force') // 无视 TTL 强制重抽
const MIN_TEXT_CHARS = 1000               // 文档文本低于此长度视为不可用（年报全文 cover-only ~600 字，须排除）
const MAX_DOC_CHARS = 20000               // 单文档喂 LLM 的文本上限（prompt 内再截 18k）
const MAX_DOCS = 2                        // 每票最多喂几篇文档
const VISION = process.argv.includes('--vision') // PDF 扫描件视觉 OCR（额外 Doubao LLM 调用，默认关：budget ≤30 次纪律）

// ── PDF 全文预选段 v2───────────────────────────────────────
// v1 按 8K 块密度选段实测翻车：pdftotext -layout 下储量表行是无单位裸数字
// （单位只出现在表头），块密度评分（数字+单位 相邻才计分）选不到表所在块；
// BHP/S32/SFR/LTR 四份年报级文档 LLM 全判 no-disclosure，但原文都含储量/成本表。
// v2 改为「表头命中 → 邻域窗口」：以单位成本/储量/品位/产量表头词命中点为中心
// 取（前 2K + 后 5K）窗口（表头与其裸数字行在 layout 文本中相邻——实测 BHP/S32/SFR/LTR
// 四份年报版文档均有表头+行相邻结构），窗口评分 = 裸数字密度 + 单位词 + 成本词权重，
// 按评分降序贪婪取窗口到预算再按文档序拼接，头段锚定不变。
const PDF_BLOB_MAX = 16000
const PDF_WIN_BEFORE = 2000  // 窗口 ±：表头与裸数字行在 layout 文本中相邻，7K 窗口覆盖表体
const PDF_WIN_AFTER = 5000
const PDF_HEAD_CHARS = 1000 // 头段锚定：公司名/财年/披露口径上下文
const PDF_HIT_RE = /\b(ore reserves?|jorc|ni\s*43-?(10[12])?|resources?|aisc|\bc1\b|unit(?: cash)? cost|unit cost of sales|cash cost|cost of sales|operating cost|production target|annual production|production costs?|grade|品位|储量|资源量|可采|矿石量|产量|单位成本|收率)\b/gi
// 稀缺标记加成 v3：v2 的 7K 邻域窗按「裸数字/单位/成本」密度打分选段
// 储量/产量表所在窗口密度低于财务报表窗被挤出——BHP/LTR/A-H 五票 reserveLife 全部
// no-disclosure 且原文都含储量/成本段。修法：窗口评分给稀缺标记（ore reserves/JORC/AISC/
// C1/unit cost/储量/资源量/可采/产量/annual production 等）大权重加成（25→150），并改为
// 对整窗判定稀缺（命中点本身可能是常见词而窗内含稀缺表头的情形也加分），保证储量/成本/
// 产量段进 LLM 输入。追加 annual production|production target|产量|资源量 词（reserveLife
// 需储量×产量两段才可算——BHP/LTR note「缺年产量」即产量窗被挤出的直接证据）。
const PDF_HIT_BONUS_RE = /\b(ore reserves?|jorc|ni\s*43-?(10[12])?|aisc|\bc1\b|unit(?: cash)? cost|annual production|production target|储量|可采|资源量|产量)\b/i
const PDF_WIN_UNIT_RE = /\b(Mt|Moz|koz|g\/t|t\/yr|tonnes|t\s|Bt|%|\$|\/t|\/lb|\/oz|cents? per lb|万吨|亿吨|吨|元\/吨|克\/吨)\b/gi
const PDF_WIN_COST_RE = /\b(aisc|unit (?:cash )?cost|\bc1\b|cents? per lb|美元\/磅|元\/吨)\b/gi
function pdfBlobFor(text) {
  const t = String(text ?? '')
  if (t.length <= PDF_BLOB_MAX) return t
  const head = t.slice(0, PDF_HEAD_CHARS)
  const hits = []
  let m
  PDF_HIT_RE.lastIndex = 0
  while ((m = PDF_HIT_RE.exec(t)) !== null) {
    if (m.index < PDF_HEAD_CHARS) continue
    const s = Math.max(0, m.index - PDF_WIN_BEFORE)
    const e = Math.min(t.length, m.index + PDF_WIN_AFTER)
    const win = t.slice(s, e)
    const nakedNums = (win.match(/\d[\d,\.]{2,}/g) ?? []).length
    const unithits = (win.match(PDF_WIN_UNIT_RE) ?? []).length
    const costhits = (win.match(PDF_WIN_COST_RE) ?? []).length * 4
    const bonus = (PDF_HIT_BONUS_RE.exec(win) != null ? 150 : 0)
    hits.push({ s, e, score: nakedNums + unithits * 3 + costhits + bonus })
    PDF_HIT_RE.lastIndex = m.index + 1 // 窗口内后续命中同段不重复计（推进位防 O(n²)）
  }
  hits.sort((a, b) => b.score - a.score || a.s - b.s)
  const picked = []
  let used = head.length
  for (const h of hits) {
    if (used + (h.e - h.s) > PDF_BLOB_MAX) continue
    if (picked.some((p) => h.s < p.e && p.s < h.e)) continue // 窗口重叠去重
    picked.push(h)
    used += h.e - h.s
  }
  picked.sort((a, b) => a.s - b.s)
  return [head, ...picked.map((h) => t.slice(h.s, h.e))].join('\n').slice(0, PDF_BLOB_MAX)
}
const VERIFY_TICKERS = ['BHP.AX', 'RIO.AX', '2899.HK', '601899.SS'] // v2 抽样名单
const WINDOW_DAYS = 400                   // 公告候选窗口（覆盖 FY2025 年报季 Mar-Apr + 2025 中期）

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// 自建表（DDL 与 access.mjs v17 一致）：生产磁盘上的 access.mjs 可能尚未同步。
db.exec(`CREATE TABLE IF NOT EXISTS company_factors (
  ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
  payload    TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ticker)
)`)

const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }
const readRow = db.prepare(`SELECT payload FROM company_factors WHERE ticker = ?`)
const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── LLM 用量台账（与 backfill-commodity-history.mjs 同口径）─────────────────
let llmCalls = 0
let runSpendCny = 0
function onUsage(provider, usage) {
  recordLLMUsage(provider, usage)
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 0)
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? 0)
  runSpendCny += tokenCostCny(provider, usage, input, output)
}

// ── 文本获取 ────────────────────────────────────────────────────────────────
/*** 单条候选 → 文本化文档（PDF 直链 extractPdfText / 东财内容 API / HTML 页 / EODHD 新闻全文），失败返回 null。
 * PDF 路径（升级）：ASX/cmfyapp/cninfo/HKEX 官方 PDF 直链——v1 4b
 * 无 PDF 解析能力只能记 no-disclosure/insufficient，现经 server/shared/pdf-parse.mjs
 * （pdftotext 文本层零 API 成本 + 白名单 host 守卫）闭环；扫描件视觉 OCR 默认关
 * （--vision 开启，属独立 Doubao 调用，不占 30 次抽取帽）。 */
async function textForCandidate(c) {
  const pdfUrl = c?.pdfUrl ?? (/\.pdf(\?|$)/i.test(String(c?.url ?? '')) ? c.url : null)
  if (pdfUrl) {
    try {
      const r = await extractPdfText(pdfUrl, { allowVision: VISION })
      if (r.ok && (r.text?.length ?? 0) >= MIN_TEXT_CHARS) {
        return {
          title: c.title ?? '年报 PDF',
          source: r.status === 'vision' ? 'PDF 视觉 OCR' : 'PDF 文本化（官方直链）',
          date: String(c.seendate ?? '').slice(0, 10),
          url: pdfUrl,
          text: pdfBlobFor(r.text),
        }
      }
      console.log(`  [pdf] ${c.title?.slice(0, 44)} → status=${r.status}（${r.source}，chars=${r.text?.length ?? 0}）`)
    } catch (err) {
      console.log(`  [pdf] ${c.title?.slice(0, 40)} extractPdfText 失败（非致命）：${err.message}`)
    }
    return null
  }
  if (c?.artCode) {
    const r = await fetchEastmoneyAnnouncementContent(c.artCode, { maxPages: 12, maxChars: MAX_DOC_CHARS })
    if (r.ok && r.text?.length >= MIN_TEXT_CHARS) {
      return { title: r.title ?? c.title, source: c.source ?? '东方财富公告', date: String(r.noticeDate ?? c.seendate ?? '').slice(0, 10), url: c.url, text: r.text.slice(0, MAX_DOC_CHARS) }
    }
    return null
  }
  if (!c?.url) return null
  try {
    const r = await fetchReadable(c.url)
    if (r?.text?.length >= MIN_TEXT_CHARS) {
      return { title: r.title || c.title, source: c.source ?? '公告页', date: String(c.seendate ?? '').slice(0, 10), url: c.url, text: r.text.slice(0, MAX_DOC_CHARS) }
    }
  } catch (err) {
    console.log(`  [text] ${c.title?.slice(0, 40)} fetchReadable 失败（非致命）：${err.message}`)
  }
  return null
}

/** EODHD 英文新闻降级：全文 content，媒体转述口径（.AX 无公告文本源时的兜底）。 */
async function eodhdFallbackDocs(ticker) {
  const from = new Date(Date.now() - 60 * 86400_000).toISOString().slice(0, 10)
  const to = new Date().toISOString().slice(0, 10)
  const r = await fetchEodNews(ticker, { from, to, limit: 20 }).catch((err) => ({ ok: false, error: String(err?.message ?? err) }))
  if (!r.ok) return []
  const hits = (r.items ?? [])
    .filter((it) => {
      const t = String(it?.title ?? '')
      // 排除通用页面稿（"share price and company info" 类公司档案页）与软文
      if (/share price|company (info|profile)|insider|13[fF]|holdings|dividend/i.test(t)) return false
      return /results|annual|earnings|copper|gold|cost|production|reserve|quarter|half[- ]year|outlook|guidance/i.test(t)
    })
    .map((it) => ({
      title: String(it?.title ?? '').trim(),
      source: 'EODHD 新闻（媒体转述）',
      date: String(it?.date ?? '').slice(0, 10),
      url: String(it?.link ?? '').trim() || null,
      text: String(it?.content ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    }))
    .filter((d) => d.title && d.text?.length >= MIN_TEXT_CHARS)
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
    .slice(0, MAX_DOCS)
  if (hits.length) console.log(`  [text] EODHD 新闻降级：${hits.length} 篇（媒体转述口径）`)
  return hits
}

/*** 单票抽取：候选公告 → 文本化 → LLM 双字段。返回 { reserveLife,costCurve,docs,gate,error }。
 * doLLM=false（dry-run）时只做免费步骤（公告列表+文本化），不调 LLM 不烧配额。 */
// 候选重排：年报/业绩公告正文优先，摘要/制度类程序性公告降权——江西铜业
// 600362.SS 实测「摘要(7141 字,无储量表)+差错责任追究制度(1386 字)」占 MAX_DOCS=2 前两席，
// 正文「2025 年年度报告(22730 字,含储量/产量/品位)」排第 3 被挤出 → LLM 无数据可抽判
// no-disclosure。中文/英文正文优先词命中 +30，程序性关键词命中 -40（确定性重排，非语义）。
// 注意：不得用 \b 词界——CJK 字符间 \b 不成立（实测全 0 分），中文直接子串匹配。
const CAND_RANK_RE = /(年报|年度报告|annual report|annual results|results announcement|业绩公告|半年报告|中报|业绩报告|中期业绩)/i
const CAND_DEMOTE_RE = /(摘要|差错|责任追究|制度|决议|独立董事|审计报告|会议通知|法律意见|募集说明书|保荐|评级|更正|指南|目录)/i
function rankCandidate(c) {
  const t = String(c?.title ?? c?.url ?? '')
  let s = 0
  if (CAND_RANK_RE.test(t)) s += 30
  if (CAND_DEMOTE_RE.test(t)) s -= 40
  return s
}
async function extractForTicker(ticker, name, doLLM) {
  const today = new Date().toISOString().slice(0, 10)
  const startDate = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString().slice(0, 10)
  let candidates = []
  try {
    candidates = await fetchAnnualReportAnnouncements(ticker, { startDate, endDate: today, max: 30 })
  } catch (err) {
    console.log(`  [src] 公告候选获取失败（非致命）：${err.message}`)
  }
  const docs = []
  const used = new Set()
  candidates.sort((a, b) => rankCandidate(b) - rankCandidate(a) || 0)
  for (const c of candidates) {
    if (docs.length >= MAX_DOCS) break
    const key = c.url ?? c.title
    if (used.has(key)) continue
    used.add(key)
    const d = await textForCandidate(c)
    if (d) docs.push(d)
  }
  const asOf = today
  const insufficient = (note) => ({
    reserveLife: { status: 'insufficient', note, asOf },
    costCurve: { status: 'insufficient', note, asOf },
  })
  if (!docs.length) {
    const fb = await eodhdFallbackDocs(ticker)
    if (!fb.length) {
      return { ...insufficient('公告源无可文本化文档（ASX/cninfo/HKEX 正文为 PDF，站内无 PDF 解析能力；东财内容 API 无覆盖）'), docs: [], error: null }
    }
    docs.push(...fb)
  }
  if (!doLLM) {
    return {
      reserveLife: { status: 'preview', note: `dry-run：文本就绪 ${docs.length} 篇（${docs.map((d) => d.source).join('、')}），--yes/--verify 才调 LLM 抽取`, asOf },
      costCurve: { status: 'preview', note: 'dry-run 未抽取', asOf },
      docs, error: null,
    }
  }
  const gate = await autoBudgetGate('mine-report-4b')
  if (!gate.ok) return { ...insufficient('预算闸拦截：' + gate.reason), docs, error: null }
  if (runSpendCny >= BUDGET_CNY) return { ...insufficient('本地预算护栏：本次运行已花 ¥' + runSpendCny.toFixed(2)), docs, error: null }
  if (llmCalls >= MAX_CALLS) return { ...insufficient('本地调用数护栏：已达 ' + MAX_CALLS), docs, error: null }
  llmCalls++
  let out
  try {
    out = await llmJSON(MINE_REPORT_SYS, mineReportExtractPrompt({ company: name, ticker, docs }), undefined, { onUsage })
  } catch (err) {
    return { reserveLife: null, costCurve: null, docs, error: `LLM 调用失败：${err.message}` }
  }
  if (!out || typeof out !== 'object') return { reserveLife: null, costCurve: null, docs, error: 'LLM 输出非 JSON 对象' }
  const confidence = ['high', 'medium'].includes(out.confidence) ? out.confidence : 'medium'
  const srcUrl = docs[0]?.url ?? null
  const build = (spec, kind) => {
    // 子对象或 null：null / 缺数字 → no-disclosure（合法结果）。
    if (!spec || typeof spec !== 'object') return { status: 'no-disclosure', asOf, sourceUrl: srcUrl }
    if (kind === 'reserveLife') {
      const years = Number(spec.reserveLifeYears ?? spec.years)
      if (!Number.isFinite(years) || years <= 0) return { status: 'no-disclosure', asOf, sourceUrl: srcUrl, note: spec.note ?? null, fy: spec.fy ?? null }
      const ore = spec.oreReserves && typeof spec.oreReserves === 'object' && Number.isFinite(Number(spec.oreReserves.value))
        ? { value: Number(spec.oreReserves.value), unit: spec.oreReserves.unit ?? null, note: spec.oreReserves.note ?? null }
        : null
      const prod = spec.annualProduction && typeof spec.annualProduction === 'object' && Number.isFinite(Number(spec.annualProduction.value))
        ? { value: Number(spec.annualProduction.value), unit: spec.annualProduction.unit ?? null }
        : null
      return {
        status: 'ok', reserveLifeYears: Math.round(years * 10) / 10,
        ...(ore ? { oreReserves: ore } : {}), ...(prod ? { annualProduction: prod } : {}),
        note: spec.note ?? null, fy: spec.fy ?? null, asOf, sourceUrl: srcUrl, confidence,
      }
    }
    const value = Number(spec.value)
    // 负数合法：矿业财务记法用括号表示负值（如 C1 -24.7 USc/lb = 副产品冲抵后的净单位成本），
    // 实跑抓出 build `value>0` 把模型正确输出 (-24.7) 判成 no-disclosure 的假阴性。
    if (!Number.isFinite(value)) return { status: 'no-disclosure', asOf, sourceUrl: srcUrl, note: spec.note ?? null, fy: spec.fy ?? null }
    return {
      status: 'ok',
      metric: ['C1', 'AISC'].includes(spec.metric) ? spec.metric : (spec.metric ?? '其他'),
      value, unit: spec.unit ?? null, note: spec.note ?? null, fy: spec.fy ?? null, asOf, sourceUrl: srcUrl, confidence,
    }
  }
  return { reserveLife: build(out.reserveLife, 'reserveLife'), costCurve: build(out.costCurve, 'costCurve'), docs, error: null }
}

// ── 写库（幂等覆盖 industry 两字段，不动其他）───────────────────────────────
function writeFields(ticker, fields) {
  const row = readRow.get(ticker)
  const payload = row ? jsonParse(row.payload, null) ?? { ticker } : { ticker }
  const industry = payload.industry ?? {}
  if (fields.reserveLife) industry.reserveLife = fields.reserveLife
  if (fields.costCurve) industry.costCurve = fields.costCurve
  payload.industry = industry
  writeRow.run(ticker, JSON.stringify(payload), Date.now())
}

// ── 对账摘录（--verify）：文本中储量/成本关键词上下文，供人工对年报原文核对 ──
function snippetLines(docs) {
  const kws = ['储量', '资源量', 'reserves', 'resources', 'AISC', 'C1', '单位销售成本', '成本']
  const lines = []
  for (const d of docs) {
    for (const kw of kws) {
      let idx = -1
      let count = 0
      while ((idx = d.text.indexOf(kw, idx + 1)) >= 0 && count < 2) {
        lines.push(`  「${d.title?.slice(0, 40)}」…${d.text.slice(Math.max(0, idx - 80), idx + 120).replace(/\s+/g, ' ')}…`)
        count++
      }
    }
  }
  return lines.slice(0, 14)
}

// ── 主体 ────────────────────────────────────────────────────────────────────
const tracked = new Set(db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL`).all().map((r) => r.ticker))
const universe = [...T01_TICKERS].filter((t) => tracked.has(t)).sort()
// verify 抽样模式（v2 名单）：只对 4 家抽样票跑 LLM 并出对账；显式 --tickers= 覆盖之。
// tickers= 显式名单不限于 白名单（深研项目档案矿业票 ARU/LTR/SFR 等
// 有 PDF 年报缓存，属 试水范围——template 标 null，industry 两字段照抽）。
const work = ONLY_TICKERS
  ? [...ONLY_TICKERS].filter((t) => tracked.has(t))
  : verify
    ? universe.filter((t) => VERIFY_TICKERS.includes(t))
    : universe
const doLLM = yes || verify
console.log(`T01 白名单 ${universe.length} 只（tracked 口径），本批处理 ${work.length} 只；模式：${yes ? '写入' : '不写库'}，LLM 抽取：${doLLM ? '开' : '关（dry-run 不烧配额，加 --yes/--verify 开启）'}，预算 ¥${BUDGET_CNY} / ${MAX_CALLS} 次封顶`)

// 已抽取且双字段均在 TTL 内 → 跳过（幂等重跑不烧配额；--force 强制重抽）。
const settled = new Set(['ok', 'no-disclosure', 'insufficient'])
function withinTtl(f) {
  if (!f || typeof f !== 'object') return false
  const t = +new Date(f.asOf)
  return Number.isFinite(t) && Date.now() - t < TTL_DAYS * 86400_000 && settled.has(f.status)
}

const stats = { ok: 0, noDisclosure: 0, insufficient: 0, failed: 0, gated: 0, llmCalls: 0, skipped: 0 }
const audit = []
for (const ticker of work) {
  const name = db.prepare(`SELECT name FROM entities WHERE ticker = ?`).get(ticker)?.name ?? ticker
  console.log(`\n[${ticker}] ${name}`)
  const prev = jsonParse(readRow.get(ticker)?.payload ?? null, null)
  if (!FORCE && withinTtl(prev?.industry?.reserveLife) && withinTtl(prev?.industry?.costCurve)) {
    const age = Math.max(0, Math.round((Date.now() - +new Date(prev.industry.reserveLife.asOf)) / 86400_000))
    console.log(`  已抽取（${age} 天前，TTL ${TTL_DAYS} 天内）→ 跳过：reserveLife=${prev.industry.reserveLife.status} costCurve=${prev.industry.costCurve.status}`)
    stats.skipped++
    continue
  }
  const res = await extractForTicker(ticker, name, doLLM)
  const rlStatus = res.reserveLife?.status ?? 'failed'
  const ccStatus = res.costCurve?.status ?? 'failed'
  console.log(`  reserveLife=${rlStatus} costCurve=${ccStatus}${res.error ? ` | ${res.error}` : ''}${res.docs.length ? ` | 文档 ${res.docs.length} 篇：${res.docs.map((d) => d.title?.slice(0, 32)).join('；')}` : ''}`)
  if (res.reserveLife?.status === 'ok') {
    console.log(`  → 储量寿命 ${res.reserveLife.reserveLifeYears} 年（${res.reserveLife.fy ?? '财年未标'}，置信度 ${res.reserveLife.confidence}）${res.reserveLife.note ? `；${res.reserveLife.note}` : ''}`)
  }
  if (res.costCurve?.status === 'ok') {
    console.log(`  → 成本 ${res.costCurve.metric} ${res.costCurve.value}${res.costCurve.unit ? ` ${res.costCurve.unit}` : ''}（${res.costCurve.fy ?? '财年未标'}，置信度 ${res.costCurve.confidence}）${res.costCurve.note ? `；${res.costCurve.note}` : ''}`)
  }
  if (rlStatus === 'ok' || ccStatus === 'ok') stats.ok++
  if (rlStatus === 'no-disclosure' && ccStatus === 'no-disclosure') stats.noDisclosure++
  if (rlStatus === 'insufficient') stats.insufficient++
  if (rlStatus === 'failed' || ccStatus === 'failed') stats.failed++
  if (String(res.reserveLife?.note ?? '').startsWith('预算闸') || String(res.reserveLife?.note ?? '').startsWith('本地预算')) stats.gated++
  if (yes) {
    if (res.reserveLife) writeFields(ticker, { reserveLife: res.reserveLife })
    if (res.costCurve) writeFields(ticker, { costCurve: res.costCurve })
  }
  if (verify && VERIFY_TICKERS.includes(ticker)) audit.push({ ticker, name, res })
  await sleep(600) // 单票间隔（礼貌访问公告源）
}

console.log(`\n── 汇总 ──────────────────────────────────────────────────────────`)
console.log(`票数 ${work.length}：双字段任一 ok ${stats.ok}，双 no-disclosure ${stats.noDisclosure}，insufficient ${stats.insufficient}，LLM/解析失败 ${stats.failed}，预算闸拦截 ${stats.gated}，TTL 内跳过 ${stats.skipped}`)
console.log(`LLM 调用 ${llmCalls} 次，本次花费 ¥${runSpendCny.toFixed(3)}（台账已同步 usage-meter）`)

if (verify) {
  console.log(`\n── 抽样对账（4 家：抽取值 vs 原文摘录）───────────────────────────`)
  for (const a of audit) {
    console.log(`\n[${a.ticker}] ${a.name}`)
    console.log(`  reserveLife: ${JSON.stringify(a.res.reserveLife ?? null)}`)
    console.log(`  costCurve  : ${JSON.stringify(a.res.costCurve ?? null)}`)
    if (a.res.error) console.log(`  错误：${a.res.error}`)
    console.log('  原文摘录（对账依据）：')
    for (const l of snippetLines(a.res.docs ?? [])) console.log(l)
  }
}
