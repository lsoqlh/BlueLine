// 公告原文级管理层表态抽取。
// 与事件流抽取（management-statements.mjs，媒体转述）互补：从交易所公告
// （标题 + 可得正文）经 LLM 抽取「战略、资本配置、资产处置、回购、并购、分红」类
// 管理层表态，写 management_statements 表（source_type='announcement'，带 url）。
// 四类宇宙只做 A股（.SS/.SZ）、港股（.HK）、澳股（.AX）——不做美股（SEC EDGAR 排除）。
//
// 信源可用深度（本机curl探测）：
//   - A股 .SS/.SZ：东财公告列表（np-anotice-stock）+ 内容 API（np-cnotice-stock）
//     分页数字化全文——A股+港股公告均覆盖（实测 601899 分红法律意见书 1 页 2533 字、
//     02899.HK 中期业绩 21 页），是正文级主源；cninfo 巨潮 JSON 接口为标题级兜底
//     （SSE 的 gssh0+代码拼接失效，需 topSearch 查真 orgId，实测 601899→9900004143；
//     adjunctUrl 为 PDF 直链，站内无 PDF 解析 → 标题级）。
//   - 港股 .HK：东财 ann_type=H 列表（5 位前导零）+ 同一内容 API 全文 → 正文级主源；
//     HKEX 披露易 titleSearchServlet 标题级兜底（FILE_LINK 全为 .pdf → 标题级）。
//   - 澳股 .AX：ASX MarkitDigital API 只回最近 5 条 headline+type，detail 端点 404、
//     PDF 不可解析 → 标题级（如实降级，LLM 只依据标题，禁模型记忆补内容）。
//   - 大陆站点（东财）反爬风险与生产 IP（香港 ECS）可达性未验证（与既有东财源同风险，
// 注释见 retrieval.mjs benchmark）；失败自动降级标题级源，链路不中断。
//
// 预算制 + 幂等：
//   - 请求与 LLM 调用各自日软配额（LIMITS.announcements；LLM 日计数随轮转台账
// 持久化——worker 重启同日内不归零，fetch 计数进程内、重启归零
//     可接受；1 只票 = 1 次 LLM 调用 + ≤maxWithText 次正文请求）。
//   - 行 id = mgmt-ann-{sourceKey}-{ticker} 稳定键 upsert（em-{art_code} /
//     cninfo-{announcementId} / hkex-{文件基名} / asx-{documentKey}）。
//   - 轮转进度持久化于台账 JSON（checked 表，同 dividend-sync 模式；路径经
//     BLUE_LINE_ANNOUNCEMENT_LEDGER 覆盖或随 DB 文件定位，见 LEDGER_PATH）。
import { readFileSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LIMITS } from '../../shared/limits.mjs'
import { llmJSON } from '../../shared/llm.mjs'
import { extractPdfText } from '../../shared/pdf-parse.mjs'
import { writeAtomicJson } from '../../shared/file-lock.mjs'
import { nodeDb, DB_FILE } from '../../shared/state-store.mjs'
import { upsertManagementStatement } from '../../shared/db/access.mjs'
import { announcementStatementsPrompt } from './prompts.mjs'
import { DAY_MS, fmtDay } from '../process/util.mjs'
import {
  fetchEastmoneyAnnouncements, fetchEastmoneyAnnouncementContent,
  fetchCninfoAnnouncements, fetchCninfoOrgId, fetchHkexAnnouncements, fetchAsxAnnouncements,
} from '../collect/retrieval.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── 轮转台账路径──────────────────────────────────
// 旧版硬编码 server/announcement-sync.json：QA 副本 worker 误启动（BLUE_LINE_DB_FILE
// 指向副本库）时污染共享台账（30 ticker checked 标记）+ 白烧 LLM 调用。现改为：
//   1. env BLUE_LINE_ANNOUNCEMENT_LEDGER 显式覆盖（相对路径按 server/ 目录解析，
//      与 state-store.mjs 里 BLUE_LINE_DB_FILE 的相对路径口径一致）；
//   2. 主库（DB_FILE 解析后 == server/blueline.sqlite）沿用历史路径，保住线上
//      既有轮转进度；
//   3. 其余（副本库/自定库）台账随库定位：与 DB 文件同目录的
//      <库文件名>.announcement-sync.json，副本 worker 不再触碰主台账。
function resolveLedgerPath() {
  const env = process.env.BLUE_LINE_ANNOUNCEMENT_LEDGER
  if (env) return env.startsWith('/') ? env : join(__dirname, '..', '..', env)
  if (DB_FILE === join(__dirname, 'blueline.sqlite')) return join(__dirname, '..', '..', 'announcement-sync.json')
  return join(dirname(DB_FILE), `${basename(DB_FILE)}.announcement-sync.json`)
}
export const LEDGER_PATH = resolveLedgerPath()

// ── 公告标题本地过滤（LLM 之前的廉价闸）──────────────────────────────────────
// 命中词 = 任务口径六类（战略/回购/分红/收购/出售/重组/产能/投资，含英文市场变体）
// + 业绩/中报/年报（分红方案与管理层战略表态的官方载体，A股「半年度A股利润分配方案
// 的公告」、港股「中期业绩公告」实测都在其中）。
// 不含裸「董事会决议/月报表」等程序性标题——无实质动作词不进 LLM。
const ANN_TITLE_RE = /回购|增持|减持|分红|派息|利润分配|收购|并购|要约|出售|剥离|重组|整合|战略|产能|扩产|新建|投资|增资|合资|合作|定增|增发|可转债|募集|私有化|分拆|股权激励|员工持股|购股权|授出|业绩公告|業績公告|中期业绩|中期業績|全年业绩|全年業績|半年度|中期报告|中期報告|年报|年度报告|年報|buy[- ]?back|dividend|distribution|acquisition|merger|takeover|demerger|spin[- ]?off|capital (management|return|raise)|placement|entitlement offer|share (purchase|buy)|on[- ]?market|off[- ]?market|interim results|annual report|results announcement/i
// 程序性噪声（命中即排除）：月报表/翌日披露/证券变动/海外监管公告（A+H 双挂交叉引用，
// 内容与 A 股列表重复）/风险持续评估报告/资金占用汇总表/聘任辞任/更名/股东大会通告/审计。
const ANN_NOISE_RE = /月报表|翌日披露|证券变动|海外監管公告|海外监管公告|风险持续评估报告|资金占用|汇总表|聘任|辞任|董事名单|更改公司名称|公司名称变更|周年大会通告|股东特别大会通告|股东大会通知|董事会会议(通告|通知)|审计|会计师事务所|next day disclosure|monthly return|change of name/i

// LLM 输出允许的动作词（与 management-statements.mjs 的 actionsFromText 同词表）。
const ACTION_VOCAB = ['buyback', 'divest', 'acquire', 'capex', 'dividend', 'restructure', 'retain']

// ── 日软配额（同 retrieval.mjs eastmoney 的 dayState 模式）────────────────────
// LLM 日计数随台账持久化（台账 llmDay/llmCount 字段
// writeLedger 每次原子写入时合并当前值）——worker 重启同日内计数水合不归零；
// 跨日/台账缺失归零。fetch 计数维持进程内（请求配额宽容，重启归零无害）。
let dayState = { day: '', llm: 0, fetch: 0 }
function rollDay() {
  const d = new Date().toISOString().slice(0, 10)
  if (dayState.day === d) return
  const persisted = readLedger() // 同日重启从台账水合；跨日自然归零
  dayState = { day: d, llm: persisted.llmDay === d ? persisted.llmCount : 0, fetch: 0 }
}
export function takeLlm() {
  rollDay()
  if (dayState.llm >= LIMITS.announcements.dailyLlmCap) return false
  dayState.llm++
  writeLedger(readLedger()) // 即时落盘：LLM 调用开始后中断/崩溃也不丢计数
  return true
}
function takeFetch() {
  rollDay()
  if (dayState.fetch >= LIMITS.announcements.fetchDailyCap) return false
  dayState.fetch++
  return true
}
export function announcementCapStatus() {
  rollDay()
  return { day: dayState.day, llm: dayState.llm, llmCap: LIMITS.announcements.dailyLlmCap, fetch: dayState.fetch, fetchCap: LIMITS.announcements.fetchDailyCap }
}

// ── 轮转台账（announcement-sync.json，同 dividend-sync 模式）─────────────────
// 台账另承载 LLM 日计数（llmDay/llmCount）——与 checked
// 轮转标记同一条原子写路径，worker 重启后 rollDay 从台账水合计数。
function readLedger() {
  try {
    const l = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
    return {
      checked: l?.checked && typeof l.checked === 'object' ? l.checked : {},
      lastRoundAt: l?.lastRoundAt ?? null,
      llmDay: typeof l?.llmDay === 'string' ? l.llmDay : '',
      llmCount: Number.isInteger(l?.llmCount) && l.llmCount >= 0 ? l.llmCount : 0,
    }
  } catch { return { checked: {}, lastRoundAt: null, llmDay: '', llmCount: 0 } }
}
function writeLedger(ledger) {
  // SUGGESTION-1：tmp+rename 原子写收敛到共享 writeAtomicJson（原子写
  // 与票级即时落盘行为不变；file-lock.mjs 无项目 import，无循环依赖）。
  // 每次写入合并当前 dayState 的 llmDay/llmCount（不依赖调用方携带）
  // takeLlm 的即时落盘与轮转写入共用此路径，LLM 日计数持久化无分叉。
  // 写失败非致命（writeAtomicJson 返回 false 不抛错）：台账只影响轮转顺序，不影响主流程。
  writeAtomicJson(LEDGER_PATH, { ...ledger, llmDay: dayState.day, llmCount: dayState.llm, lastRoundAt: new Date().toISOString() })
}

// 四类宇宙：核心市场 tracked 个股（.SS/.SZ/.HK/.AX）。
function coreAnnTickers(db) {
  return db.prepare(`
    SELECT ticker FROM entities
    WHERE tracked = 1 AND ticker IS NOT NULL
      AND (ticker LIKE '%.SS' OR ticker LIKE '%.SZ' OR ticker LIKE '%.HK' OR ticker LIKE '%.AX')
    ORDER BY ticker
  `).all().map((r) => r.ticker)
}

// 文章形状（retrieval 交易所公告源输出）→ 候选公告 {sourceKey,date,title,url,text,artCode}
function toCandidates(articles, prefix, keyOf) {
  const out = []
  for (const a of articles ?? []) {
    const title = String(a?.title ?? '')
    if (!ANN_TITLE_RE.test(title) || ANN_NOISE_RE.test(title)) continue
    const date = String(a?.seendate ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    const key = keyOf(a)
    if (!key) continue
    out.push({
      sourceKey: `${prefix}-${key}`,
      date,
      title,
      // PDF 直链优先（retrieval ASX 源已挂 pdfUrl=cmfyapp 官方文件端点；
      // cninfo/HKEX 本来就把 PDF 直链放 url）——下游 enrichCandidateText 读 c.url。
      url: a.pdfUrl ?? a.url ?? null,
      text: null,
      artCode: a?.artCode ?? null,
    })
  }
  return out
}

/**
 * 按 ticker 拉最近窗口的公告候选（标题关键词已过滤）。
 * 主源可用即不回退：东财（正文级）优先，cninfo/HKEX（标题级）兜底；
 * ASX 只有标题级。任何源失败非致命（console 记录，返回空候选）。
 */
export async function announcementCandidatesForTicker(ticker, { startDate, endDate }) {
  const upper = String(ticker ?? '').toUpperCase()
  const fail = (tag, err) => { console.log(`[ann-stmts] ${tag} ${upper} failed (non-fatal): ${err.message}`); return [] }
  try {
    if (upper.endsWith('.SS') || upper.endsWith('.SZ')) {
      const secCode = upper.slice(0, -3)
      try {
        const em = await fetchEastmoneyAnnouncements(upper, { from: startDate, to: endDate })
        const cands = toCandidates(em, 'em', (a) => a?.artCode)
        if (cands.length) return cands
      } catch (err) { console.log(`[ann-stmts] eastmoney ${upper} failed (non-fatal): ${err.message}`) }
      // 兜底：巨潮标题级（.SS 需 topSearch 查真 orgId，gssh0+代码拼接失效）
      const orgId = upper.endsWith('.SS') ? await fetchCninfoOrgId(secCode) : null
      const cn = await fetchCninfoAnnouncements(secCode, upper.endsWith('.SS') ? 'sse' : 'szse', { startDate, endDate, orgId })
      return toCandidates(cn, 'cninfo', (a) => a?.announcementId)
    }
    if (upper.endsWith('.HK')) {
      const code = upper.slice(0, -3)
      try {
        const em = await fetchEastmoneyAnnouncements(upper, { from: startDate, to: endDate })
        const cands = toCandidates(em, 'em', (a) => a?.artCode)
        if (cands.length) return cands
      } catch (err) { console.log(`[ann-stmts] eastmoney ${upper} failed (non-fatal): ${err.message}`) }
      const hk = await fetchHkexAnnouncements(code, { startDate, endDate, max: 30 })
      return toCandidates(hk, 'hkex', (a) => (String(a?.url ?? '').split('/').pop() || null))
    }
    if (upper.endsWith('.AX')) {
      const ax = await fetchAsxAnnouncements(upper.slice(0, -3), { startDate, endDate, count: 20 })
      return toCandidates(ax, 'asx', (a) => a?.documentKey)
    }
    return [] // 美股/其他市场：四类宇宙之外，明确不做
  } catch (err) { return fail('announcements', err) }
}

/** 给候选拉正文节选；其他源（无正文）保持标题级。
 *  A股/港股：东财 artCode 走既有分页正文 API（正文级主源）。
 *  cninfo（adjunctUrl PDF 直链）与 HKEX（FILE_LINK PDF 直链）经 pdf-parse 文本化
 * （pdftotext 文本层 → 扫描件 DeepSeek 视觉 OCR 兜底，见 pdf-parse.mjs；
 * 规范落仓）。ASX 候选现走 pdfUrl（cmfyapp官方文件端点，接入）→
 *  正文级；c.textParse 透出解析状态（可观测，不改变上游契约）。 */
async function enrichCandidateText(cands) {
  const cap = LIMITS.announcements
  if (!cap.maxWithText) return cands
  // 最新公告优先拉正文（回填价值递减），老公告保持标题级。
  const withArt = cands
    .filter((c) => c.artCode)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, cap.maxWithText)
  // PDF 直链候选（cninfo/HKEX 的 .pdf 直链 + ASX 的 cmfyapp 官方文件端点
  // ——后者 file URL 无 .pdf 后缀，按 host 判）：与东财共用同一 fetch 日软帽
  // （takeFetch），不新增配额面；视觉 LLM 调用走 takeLlm 日帽（与抽取 LLM 同帽，
  // 跨日持久化）。
  const withPdf = cands
    .filter((c) => !c.artCode && (/\.pdf(\?|$)/i.test(String(c.url ?? '')) || /asx\.api\.cmfyapp\.com/.test(String(c.url ?? ''))))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, cap.maxWithText)
  for (const c of withArt) {
    if (!takeFetch()) { console.log(`[ann-stmts] fetch daily soft cap reached (${cap.fetchDailyCap}), content fetch stops for this run`); break }
    try {
      const r = await fetchEastmoneyAnnouncementContent(c.artCode, {
        maxPages: cap.contentMaxPages, maxChars: cap.contentMaxChars, pauseMs: 250,
      })
      if (r?.ok && r.text) c.text = String(r.text).slice(0, cap.contentMaxChars)
    } catch (err) { console.log(`[ann-stmts] content ${c.sourceKey} failed (non-fatal): ${err.message}`) }
  }
  for (const c of withPdf) {
    if (!takeFetch()) { console.log(`[ann-stmts] fetch daily soft cap reached (${cap.fetchDailyCap}), pdf content fetch stops for this run`); break }
    try {
      const r = await extractPdfText(c.url, { visionAllowed: () => takeLlm() })
      c.textParse = { status: r.status, source: r.source, cached: !!r.cached, chars: r.text?.length ?? 0 }
      if (r.ok && r.text) c.text = String(r.text).slice(0, cap.contentMaxChars)
      else console.log(`[ann-stmts] pdf ${c.sourceKey} parse status=${r.status} (source=${r.source}), keep title-level`)
    } catch (err) { console.log(`[ann-stmts] pdf ${c.sourceKey} failed (non-fatal): ${err.message}`) }
  }
  return cands
}

/**
 * 公告行稳定键（trader- F2治本）：取 URL 的 host+path 规范化形式——
 * host 小写、去查询串/锚点、path 去尾部斜杠。同一公告详情页即使跟踪参数
 * （?from=...&_=... 等）或截断位不同，也收敛到同一行 id → upsertManagementStatement
 * 的 ON CONFLICT(id) DO UPDATE 自然去重（此前 sourceKey 键：URL 截断位不同 →
 * sourceKey 不同 → 相同 quote 双行）。url 缺失（ASX 等标题级候选可能无 url）回退
 * sourceKey（artCode/公告 id 级，仍唯一）。
 */
export function annRowStableKey(c, ticker) {
  const u = String(c?.url ?? '')
  if (u) {
    try {
      const p = new URL(u)
      const path = p.pathname.replace(/\/+$/, '') || '/'
      return `${p.hostname.toLowerCase()}${path}`
    } catch { /* 非法 URL 回退 sourceKey */ }
  }
  return c.sourceKey
}

/**
 * 单票抽取：候选 → 正文富集 → LLM → 落库行（幂等 upsert 由调用方执行）。
 * 返回 {ticker, candidates, llmCalls, rows, capped}；capped=true 表示 LLM 日软配额
 * 已耗尽（未发 LLM 调用）；LLM 抛错上抛（调用方决定重试策略）。
 */
export async function extractStatementsForTicker(ticker, { startDate, endDate, company = null } = {}) {
  const cands = await announcementCandidatesForTicker(ticker, { startDate, endDate })
  if (!cands.length) return { ticker, candidates: 0, llmCalls: 0, rows: [] }
  if (!takeLlm()) return { ticker, candidates: cands.length, llmCalls: 0, rows: [], capped: true }
  await enrichCandidateText(cands)
  const cap = LIMITS.announcements
  const items = cands.slice(0, cap.maxCandidates).map((c) => ({
    date: c.date, title: c.title, text: c.text,
  }))
  const today = fmtDay(new Date())
  const out = await llmJSON(
    '你是公告管理层表态抽取员。只从给定公告抽取管理层/公司实质表态；只输出 JSON。',
    announcementStatementsPrompt({ ticker, company, today, items }),
    () => {},
  )
  const rows = []
  const stmts = Array.isArray(out?.statements) ? out.statements : []
  for (const s of stmts) {
    const c = cands[Number(s?.idx)]
    if (!c) continue
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(s?.date ?? '')) ? String(s.date).slice(0, 10) : null
    if (!date || date > today || date < '2000-01-01') continue // 日期防幻觉：未来/远古不落库
    const actions = (Array.isArray(s?.actions) ? s.actions : [])
      .filter((a) => ACTION_VOCAB.includes(a)).slice(0, 3)
    const quote = String(s?.quote ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
    const summary = String(s?.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
    if (!quote && !summary) continue // 空表态不落库
    const tickerUpper = ticker.toUpperCase()
    rows.push({
      id: `mgmt-ann-${annRowStableKey(c, tickerUpper)}-${tickerUpper}`,
      ticker: tickerUpper,
      date,
      sourceType: 'announcement',
      sourceTitle: String(s?.title ?? c.title).trim().slice(0, 200) || c.title,
      quote,
      summary,
      actions,
      url: c.url ?? null,
    })
  }
  return { ticker, candidates: cands.length, llmCalls: 1, rows }
}

/**
 * worker 每日公告同步：按「最久未查」顺序轮转核心市场 tracked 个股，
 * 每轮 batch 只、每票 refreshMs 一次，LLM/请求日软配额各自闸断。
 * 与事件流 management sync 独立（worker 中各自 try/catch，互不影响）。
 */
export async function syncAnnouncementStatements({ batch = LIMITS.announcements.syncBatch, windowDays = LIMITS.announcements.windowDays, tickers = null } = {}) {
  const db = nodeDb()
  const ledger = readLedger()
  const refreshMs = LIMITS.announcements.tickerRefreshMs
  const now = Date.now()
  let pool = tickers ?? coreAnnTickers(db)
  const freshSkipped = pool.filter((t) => {
    const last = ledger.checked?.[t]
    return last && now - +new Date(last) < refreshMs
  }).length
  pool = pool
    .filter((t) => {
      const last = ledger.checked?.[t]
      return !last || now - +new Date(last) >= refreshMs
    })
    .sort((a, b) => (+new Date(ledger.checked?.[a] ?? 0)) - (+new Date(ledger.checked?.[b] ?? 0)))
  const endDate = fmtDay(new Date())
  const startDate = fmtDay(new Date(now - windowDays * DAY_MS))
  // trader-r5 F2 删除收敛：announcement 行只保留窗口内——date 早于 startDate 的删除。
  // source_type='announcement' 限定，event 行绝不碰；date 为 NULL 的行不匹配 < 谓词
  // 自然保留（announcement 写入路径日期必校验，仅防御旧存量）。
  try {
    const pruned = db.prepare(`DELETE FROM management_statements WHERE source_type = 'announcement' AND date < ?`).run(startDate)
    if (pruned.changes > 0) console.log(`[ann-stmts] pruned ${pruned.changes} announcement rows older than ${startDate} (window ${windowDays}d)`)
  } catch (err) { console.log(`[ann-stmts] prune failed (non-fatal): ${err.message}`) }
  const summary = { processed: 0, attempted: 0, llmCalls: 0, statements: 0, skippedFresh: freshSkipped, capped: null, failed: 0 }
  for (const t of pool) {
    let company = null
    try {
      const row = db.prepare(`SELECT name, name_zh FROM entities WHERE ticker = ?`).get(t)
      company = row?.name_zh || row?.name || null
    } catch { /* 实体名缺失不致命 */ }
    summary.attempted++ // SUGGESTION：batch 按尝试数推进——全失败轮不再遍历全 pool 每票重烧 LLM
    try {
      const r = await extractStatementsForTicker(t, { startDate, endDate, company })
      if (r.capped) { summary.capped = 'llm'; break } // 日配额耗尽，本轮到此为止
      for (const row of r.rows) upsertManagementStatement(db, row)
      summary.processed++
      summary.llmCalls += r.llmCalls
      summary.statements += r.rows.length
      // 成功或零候选都标 checked（refreshMs 内不重跑；源短暂故障下轮自然重试）。
      ledger.checked[t] = new Date().toISOString()
      writeLedger(ledger) // 票级即时落盘，worker 中断不丢本批进度
    } catch (err) {
      summary.failed++
      console.log(`[ann-stmts] ${t} failed (non-fatal): ${err.message}`)
      // LLM/网络失败不标 checked——下轮重试；但连续失败会每轮重烧，靠日配额兜底。
    }
    if (summary.attempted >= batch) break
  }
  writeLedger(ledger)
  return summary
}
