// BlueLine — 退市核查（下线唯一原则 = 是否在证券交易所退市）。
// 背景：空窗自动下线（empty_streak>=3 → tracked=0）停用——空窗仅是观察指标
// （server/db/access.mjs persistState 生命周期段的注释与计数保留）。下线判据迁本模块：
// 每周低峰批对照「权威退市名单」产出疑似退市候选清单（server/delisted-candidates.json，
// gitignored）+ 告警，**绝不自动 untrack**——退市是重要事件，宁可慢：候选经人工确认
// （编辑清单文件把 status 改 'confirmed'）后，由 scripts/untrack-delisted.mjs --yes 执行。
//
// 判据（收口——**候选必须至少一条外部名单命中**，sources数组记录）：
//   a) eodhd-delisted —— EODHD /exchange-symbol-list/{EXCHANGE}?delisted=true（只含退市
// 证券，与 active 集合互斥；实测 US/AU/HK/SHG/SHE 全 200）。⚠ 名单
//      覆盖不全已知：CIV.AX（人工核实 2025 退市）不在 AU 集合——「在名单」是退市充分
//      证据，「不在名单」不是上市证据；⚠ 代码复用假阳性已知（AU 的 HST=HASTIE GRP、
//      MRC=Mineral Commodities——站内实体名不符），人工复核以
//      evidence 里的 name/ISIN 为准；⚠ 但「站内名不符」≠ 候选误报：HK 的 1207 站内名
//      挂成 CITIC Resources（中信资源，真代码 1205.HK），而 1207=Sre Group Ltd 退市为真
// （按 ticker 口径确认下线；证据链见 delisted-candidates.json
//      该行 note）。
//   b) manual-verified —— PERMANENT_DEAD（人工核实死票常量，如 SYD.AX/CIV.AX）。
//      **唯一可单独成立的非外部源**（它就是人工结论本身，非机器推断）。
//   c) station-verified —— market-sync-failures.json 的 permanent 行。**只作佐证**：
//      有外部命中时并入 sources；单独命中只进 stationOnly 观察桶（可见可查**不可批**）。
// d) asx-not-listed（只覆盖 .AX）—— **交易所自己的一手判定**：
//      ASX 官方活跃名单 CSV（ASXListedCompanies.csv）里没有该码 ∧ ASX 公司页
//      HEAD .../markets/company/{CODE} 返回 404（实测对照 BHP/CBA=200、ESS/CIV/DXL/MOR=404）。
//      它是「外部名单命中」的一种，用于补 EODHD AU delisted 集**已知覆盖不全**的缺口
//      （CIV.AX 即该类）：DXL.AX/MOR.AX 两只在 EODHD 活跃/退市、Yahoo 三处全无记录，
//      旧口径下永远拿不到外证、进不了候选。
//      ⚠ 语义边界：本渠道对「真退市」与「错码/换码」都会命中——两者都该下线，但人工复核
//      要按 evidence 的 name/aliases 分辨属哪一类（MOR.AX 的 aliases 混着 Moreton
//      Resources / Morphic 等多个名字，更像错码/代码复用）。
//      ⚠ 失败即跳过：活跃名单拉取/解析失败整条渠道不参与本轮（绝不把「名单为空」当
//      「全市场都不在名单」——那会一次跑批把整个 ASX 判退市）。
// e) hkex-not-listed（只覆盖 .HK）—— HKEX「List of Securities」
//      当前上市证券名单（xlsx，1.4MB，17,861 个代码）**缺席**即命中。为什么不直接查
//      HKEX 除牌登记册：港股**代码复用**严重——登记册里 00700 是 YAOHAN INT'L（八佰伴，
//      90 年代退市），腾讯后来才拿到该码，实测按登记册判会**误报活票**。正向名单不受
//      代码复用影响。除牌登记册只作 evidence 附注（historicalDelistedName，帮人工分辨
//      「真退市」与「错码」）。对照实证：01081/02249/02475/02676 在册、01207/00011 不在册。
// f) cninfo-terminated（覆盖 .SS/.SZ）—— 巨潮资讯（交易所指定披露
//      平台）按股票查公告，标题命中「终止上市/退市整理/摘牌」即命中（附公告标题+日期+直链）。
//      为什么不查名单：CN 没有一行式在册名单，cninfo 目录的「退市」名后缀**漏判换股吸收
//      合并型退市**（实证 600837 海通证券仍叫「海通证券」）。成本：只对**疑似票**（无 history
//      或末根 bar 超过 5 天）查询，单轮封顶 20 只、间隔 250ms。对照实证：600837/000004
//      各命中 12 条，活票 600519/000001 命中 0 条。
//   ★ 渠道体检：本轮各渠道的代码数/疑似数/命中数落在 res.channels 与 lastRunSummary.channels
//     ——「0 候选」必须能与「渠道空转」区分（否则渠道静默失效没人看得见）。
//      背景：该标记源头曾是「EODHD NOT_FOUND 连续 ≥3 次自动永久」，而 404 只是上游
//      覆盖缺口（001391.SZ 实测 200+[]、2249.HK 404，两只当日 datapro 均有行情），
// 照单盲批会把活票踢下线（整改）。
//
// 市场路由：站内 ticker 后缀 → EODHD exchange（.AX→AU / .HK→HK / .SS→SHG / .SZ→SHE /
// .US→US）；bare 无后缀（如站内 ADT 这类历史遗留 ref）→ 全市场 code 匹配（evidence
// 含 exchange 字段供人工复核）。五市场集合一次全拉（1 call/市场，无 LLM 成本，高峰
// tick 照跑——挂在 runServerCron 非 LLM 每日维护区）。
//
// 自包含叶子模块（模式同 market-sync.mjs）：不 import index.mjs/state-store.mjs；
// DB handle 由调用方传入（cron 传 nodeDb，脚本传 openDb(DB_FILE)）。
//
// 清单文件结构（status 人工态机：pending → confirmed（人工核准退市）/ dismissed（人工
// 否掉误判）；untrack-delisted.mjs 处理后置 'untracked'）：
// {
//   "version": 1,
//   "lastRunAt": "ISO",
//   "lastRunSummary": { "checked": n, "new": n, "pending": n, "sources": {...} },
//   "candidates": [ { "ref","name","nameZh","firstSeenAt","lastSeenAt","status",
//                     "sources":[...], "evidence":[{"exchange","code","name","type","isin"}], "note":null } ]
// }

import { readFileSync, existsSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LIMITS } from '../../shared/limits.mjs'
import { fetchDelistedTickers } from './eodhd.mjs'
import { PERMANENT_DEAD, marketFailures } from './market-sync.mjs'
import { notifyOpsError, alertHealth } from '../../shared/alerting.mjs'
import { withJsonLedger } from '../../shared/file-lock.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 测试/脚本可用环境变量覆盖清单路径（同名环境变量覆盖惯例，同 MARKET_FAILURES_FILE）
export const DELISTED_CANDIDATES_FILE = process.env.BLUE_LINE_DELISTED_CANDIDATES_FILE ?? join(__dirname, '..', '..', 'delisted-candidates.json')

// 站内 ticker 后缀 → EODHD 交易所代码（fetchDelistedTickers 的 exchange 参数）
const SUFFIX_TO_EOD = { '.AX': 'AU', '.HK': 'HK', '.SS': 'SHG', '.SZ': 'SHE', '.US': 'US' }
// 五市场一次全拉（覆盖站内全部核心市场；bare 无后缀 ref 靠全市场 code 匹配兜底）
const DELISTED_EXCHANGES = ['US', 'AU', 'HK', 'SHG', 'SHE']

// 非公司实体排除（商品/宏观/指数 ref 全部跳过）
const NON_COMPANY_REF_RE = /^(SPOT-|IDX-|MACRO-)/

// ── ASX 官方渠道（「asx能否check」）───────────────────────
// 两个端点都实测可用（无 key、无配额）：
//   ① 官方活跃名单 CSV：ASXListedCompanies.csv（~2046 家，首行是 as-at 时间戳，正文
//      形如 "1414 DEGREES LIMITED","14D","Capital Goods"——引号包裹，代码是第 2 列）；
//   ② 公司页 .../markets/company/{CODE}：**HEAD 可用且零体积**（BHP/CBA=200、
//      ESS/CIV/DXL/MOR=404），比抓网页省得多。
const ASX_ACTIVE_LIST_URL = 'https://www.asx.com.au/asx/research/ASXListedCompanies.csv'
// 公司页逐个 HEAD 的礼貌间隔与单轮上限（只对「不在活跃名单」的 .AX 票发，通常个位数）
const ASX_PAGE_CHECK_MAX = 25
const ASX_PAGE_INTERVAL_MS = 200
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))

/** ASX 官方活跃名单 → Set<ASX code>（大写）。解析失败抛错（调用方隔离为 skippedSources）。 */
async function fetchAsxListedCodes() {
  const res = await fetch(ASX_ACTIVE_LIST_URL, {
    headers: { 'User-Agent': 'blueline/1.0 (delisted-check asx channel)' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`ASX 活跃名单 HTTP ${res.status}`)
  const codes = new Set()
  for (const line of (await res.text()).split('\n')) {
    const m = /^"([^"]*)","([^"]*)"/.exec(line.trim())
    if (m) codes.add(m[2].toUpperCase())
  }
  // 空集 = 页面改版/被拦（**绝不能当成「所有票都不在名单」**，否则一次跑批把全市场判退市）
  if (codes.size < 100) throw new Error(`ASX 活跃名单解析异常：仅 ${codes.size} 条`)
  return codes
}

/** ASX 公司页 HTTP 状态（HEAD，零体积）。仅返回状态码，不判定。 */
async function asxCompanyPageStatus(code) {
  const res = await fetch(`https://www.asx.com.au/markets/company/${encodeURIComponent(code)}`, {
    method: 'HEAD',
    headers: { 'User-Agent': 'blueline/1.0 (delisted-check asx channel)' },
    signal: AbortSignal.timeout(20_000),
  })
  return res.status
}

// ── 港交所官方渠道（只覆盖 .HK）────────────────────────────────
// 为什么需要：EODHD 的 HK delisted 集与 AU 集一样**不能当上市证据**，而港股**代码复用**
// 极其常见——HKEX 的「除牌公司」历史登记册里 00700 挂的是 YAOHAN INT'L（八佰伴，90 年代
// 退市），腾讯后来才拿到这个码 ⇒ 单看「在除牌登记册」会误判活票（实测假阳性）。
// 因此本渠道判据 = **当前上市证券名单缺席**（正向名单，不受代码复用影响）：
//   https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx
//   实测 200 / 1.4MB / xlsx（17,868 行 → 17,861 个证券代码，解析 39ms）。
//   对照：00005 HSBC、00700 TENCENT、01081 DAJIN、02249 NEXCHIP、02475 LUXSHARE、
// 02676 NOVOSENSE 全在册；01207 Sre Group、00011 恒生银行（退市）不在册。
// 次要证据：HKEX DI 除牌登记册（di.hkex.com.hk/di/NSDelistedStockList.aspx，150KB HTML）
// 提供该代码的**历史**除牌名称——只作 evidence 附注，帮人工分辨「真退市」与「错码」。
const HKEX_LIST_URL = 'https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx'
const HKEX_DELISTED_REGISTER_URL = 'https://di.hkex.com.hk/di/NSDelistedStockList.aspx?lang=EN'

/** 最小 XLSX 读取（项目零依赖）：按 local file header 顺序扫 zip，只取需要的成员并 inflateRaw。 */
function readZipEntry(buf, want) {
  let off = 0
  while (off < buf.length - 4) {
    if (buf.readUInt32LE(off) !== 0x04034b50) { off++; continue } // PK\x03\x04
    const method = buf.readUInt16LE(off + 8)
    const csize = buf.readUInt32LE(off + 18)
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8')
    const start = off + 30 + nameLen + extraLen
    const data = buf.subarray(start, start + csize)
    if (want.test(name)) {
      try { return (method === 0 ? data : inflateRawSync(data)).toString('utf8') } catch { return null }
    }
    off = start + csize
  }
  return null
}

/** HKEX 当前上市证券代码 → Set<5 位代码>（覆盖股票/权证/债券/ETF 全证券类型）。 */
async function fetchHkexListedCodes() {
  const res = await fetch(HKEX_LIST_URL, {
    headers: { 'User-Agent': 'blueline/1.0 (delisted-check hkex channel)' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) throw new Error(`HKEX ListOfSecurities HTTP ${res.status}`)
  const sheet = readZipEntry(Buffer.from(await res.arrayBuffer()), /sheet1\.xml$/)
  if (!sheet) throw new Error('HKEX ListOfSecurities 解析失败（zip 内无 sheet1.xml）')
  const codes = new Set()
  for (const row of sheet.matchAll(/<x:row[^>]*>([\s\S]*?)<\/x:row>/g)) {
    const m = /<x:c r="A\d+"[^>]*>[\s\S]*?<x:v>([\s\S]*?)<\/x:v>/.exec(row[1])
    const c = m?.[1]?.trim()
    if (c && /^\d{1,5}$/.test(c)) codes.add(c.padStart(5, '0'))
  }
  // 空/半截解析绝不能当「全部不在册」（否则一次跑批把整个港股判退市）
  if (codes.size < 1000) throw new Error(`HKEX 上市名单解析异常：仅 ${codes.size} 个代码`)
  return codes
}

/** HKEX DI 除牌登记册：5 位代码 → 历史除牌名称（仅作 evidence 附注）。 */
async function fetchHkexDelistedRegister() {
  const res = await fetch(HKEX_DELISTED_REGISTER_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`HKEX 除牌登记册 HTTP ${res.status}`)
  const html = await res.text()
  const out = new Map()
  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => x[1].replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim())
    if (cells.length >= 2 && /^\d{4,5}$/.test(cells[0])) out.set(cells[0].padStart(5, '0'), cells[1])
  }
  return out
}

// ── A 股官方渠道（覆盖 .SS/.SZ）：巨潮资讯「终止上市」公告 ──────────
// 为什么需要：CN 没有类似 ASX/HKEX 的一行式在册名单（cninfo 目录 szse_stock.json 里
// 退市票靠名字后缀「退市/退」标记，**换股吸收合并型退市不带后缀**——实证 600837
// 海通证券仍叫「海通证券」⇒ 后缀法漏判）。改用**公告级证据**（最权威、且逐票可证）：
//   600837 海通证券 → 命中「关于公司A股股票终止上市的公告」等 12 条；
//   000004 国华退 → 命中「股票终止上市暨摘牌公告」等 12 条；
//   对照活票 600519 贵州茅台 / 000001 平安银行 → 0 条。
// 成本边界：只对**疑似票**（无 history 或末根 bar 超过 CNINFO_SUSPECT_STALE_DAYS 天）
// 查询，单轮封顶 CNINFO_PROBE_MAX 只、逐个间隔 250ms——稳态下通常 0-15 只。
const CNINFO_QUERY_URL = 'https://www.cninfo.com.cn/new/hisAnnouncement/query'
const CNINFO_PROBE_MAX = 20
const CNINFO_SUSPECT_STALE_DAYS = 5
const CNINFO_LOOKBACK_DAYS = 730

/** 巨潮按股票查公告（POST 表单；column=sse|szse）。返回 [{title, date, url}]。 */
async function fetchCninfoAnnouncementsFor(secCode, board) {
  const orgPrefix = board === 'szse' ? 'gssz0' : 'gssh0'
  const end = new Date()
  const start = new Date(Date.now() - CNINFO_LOOKBACK_DAYS * 86_400_000)
  const day = (d) => d.toISOString().slice(0, 10)
  const body = new URLSearchParams({
    pageNum: '1', pageSize: '30', column: board, tabName: 'fulltext',
    stock: `${secCode},${orgPrefix}${secCode}`, seDate: `${day(start)}~${day(end)}`,
  })
  const res = await fetch(CNINFO_QUERY_URL, {
    method: 'POST',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; blueline-prototype/0.1)', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`cninfo HTTP ${res.status}`)
  const j = await res.json().catch(() => null)
  const rows = Array.isArray(j?.announcements) ? j.announcements : []
  return rows
    .filter((a) => String(a?.secCode ?? '') === String(secCode) && a?.announcementTitle) // stock= 可能模糊匹配，精确过滤
    .map((a) => {
      const adj = String(a.adjunctUrl ?? '')
      return {
        title: String(a.announcementTitle).replace(/<[^>]*>/g, '').trim(),
        date: Number.isFinite(Number(a.announcementTime)) ? new Date(Number(a.announcementTime)).toISOString().slice(0, 10) : null,
        url: adj ? (adj.startsWith('http') ? adj : `https://static.cninfo.com.cn/${adj}`) : `https://www.cninfo.com.cn/new/disclosure/stock?stockCode=${secCode}`,
      }
    })
}



// ── 清单读写（withJsonLedger 跨进程原子，模式同 market-sync.mjs）────────────
function loadCandidates() {
  try {
    return existsSync(DELISTED_CANDIDATES_FILE)
      ? JSON.parse(readFileSync(DELISTED_CANDIDATES_FILE, 'utf8'))
      : null
  } catch { return null } // 损坏则从空重建（下次运行覆盖）
}
function saveCandidates(data) {
  return withJsonLedger(DELISTED_CANDIDATES_FILE, (disk) => data)
}
function candidateKeyOf(row) { return String(row.ref ?? row.ticker ?? '') }

/** /api/health 的 delisted 字段：清单积压与上次运行摘要（不动库存量）。 */
export function delistedStatus() {
  const data = loadCandidates()
  const cands = Array.isArray(data?.candidates) ? data.candidates : []
  const stationOnly = Array.isArray(data?.stationOnly) ? data.stationOnly : []
  const pending = cands.filter((c) => c.status === 'pending')
  return {
    enabled: LIMITS.cron.delistedCheckEnabled,
    webhookConfigured: alertHealth().webhookConfigured,
    lastRunAt: data?.lastRunAt ?? null,
    lastRunSummary: data?.lastRunSummary ?? null,
    pending: pending.length,
    pendingRefs: pending.map((c) => c.ref),
    untracked: cands.filter((c) => c.status === 'untracked').length,
    // 观察桶：仅站内标记、无外部佐证的票——不可批，仅供人工复核
    stationOnly: stationOnly.length,
    stationOnlyRefs: stationOnly.map((c) => c.ref),
    candidatesFile: DELISTED_CANDIDATES_FILE,
  }
}

// ── 站内佐证源：人工核实死票（PERMANENT_DEAD）+ 永久失败清单 ─────────────────
// 分两类，**永不混称**：
//   manual  = PERMANENT_DEAD（人工常量，可单独成立候选，标 'manual-verified'）
//   machine = market-sync-failures.json 的 permanent 行（机器推断，**只作佐证**，
//             必须有外部名单命中才进候选；单独命中只进 stationOnly 观察桶，不可批）
// 返回 Map<大写 ticker, { reason, manual }>（key 可查 ref 与 ticker 两种写法；人工优先）。
function stationVerifiedMap() {
  const out = new Map()
  for (const [t, why] of Object.entries(PERMANENT_DEAD)) out.set(String(t).toUpperCase(), { reason: why, manual: true })
  for (const [t, f] of Object.entries(marketFailures())) {
    const k = String(t).toUpperCase()
    if (out.has(k)) continue // 人工核实的记录不被机器条目覆盖
    if (f?.permanent) out.set(k, { reason: f.reason ?? '永久失败（EODHD 查无此票）', manual: false })
  }
  return out
}

/**
 * 退市核查主函数。
 * @param {object} db   nodeDb（调用方传入）
 * @param {object} opts { persist=true 写清单+告警；false=纯计算 dry-run 返回 }
 * @returns {object} { checked, newCandidates, pending, untracked, skippedSources,
 *                     candidates:[{ref,name,nameZh,status,sources,evidence}], errors:[...] }
 */
export async function runDelistedCheck(db, { persist = true } = {}) {
  const res = { checked: 0, newCandidates: 0, pending: 0, untracked: 0, stationOnly: [], skippedSources: [], errors: [], candidates: [] }
  if (!LIMITS.cron.delistedCheckEnabled) return { ...res, skipped: 'delistedCheckEnabled=false' }
  if (!db) return { ...res, skipped: 'no db handle' }

  // 1) 候选实体：全部 tracked 公司（排除 SPOT-/IDX-/MACRO- ref 与无 ticker 行）
  const entities = db.prepare(
    `SELECT ref, ticker, name, name_zh, tracked FROM entities
     WHERE type='company' AND tracked=1 AND ticker IS NOT NULL AND ticker != ''
       AND ref NOT LIKE 'SPOT-%' AND ref NOT LIKE 'IDX-%' AND ref NOT LIKE 'MACRO-%'`,
  ).all()
  if (!entities.length) return { ...res, skipped: 'no tracked company entities' }

  // 2) 拉 EODHD 退市集合（五市场，单个失败隔离继续）
  const delistedByCode = new Map() // 大写 code → [{exchange, name, type, isin}]
  for (const exg of DELISTED_EXCHANGES) {
    try {
      const r = await fetchDelistedTickers(exg)
      if (!r.ok) { res.skippedSources.push({ exchange: exg, reason: `${r.code}: ${r.error}` }); continue }
      for (const t of r.tickers) {
        if (!t.code) continue
        const arr = delistedByCode.get(t.code)
        const entry = { exchange: exg, name: t.name, type: t.type, isin: t.isin }
        if (arr) arr.push(entry)
        else delistedByCode.set(t.code, [entry])
      }
    } catch (err) {
      res.skippedSources.push({ exchange: exg, reason: String(err?.message ?? err).slice(0, 120) })
    }
  }

  // 3) 匹配实体：suffix 实体只认主市场命中的 evidence；bare 实体认全市场。
  // 候选成立门槛= 至少一条外部名单命中（eodhd-delisted）
  //    或人工核实常量（manual-verified）；站内机器标记只作佐证（见下方分支注释）。
  const stVerified = stationVerifiedMap()
  const prevList = loadCandidates()
  const prevByRef = new Map((Array.isArray(prevList?.candidates) ? prevList.candidates : [])
    .map((c) => [candidateKeyOf(c), c]))
  const prevStationOnly = new Map((Array.isArray(prevList?.stationOnly) ? prevList.stationOnly : [])
    .map((c) => [candidateKeyOf(c), c]))
  const nowIso = new Date().toISOString()
  const merged = []
  const demoted = new Set() // 本轮落为 station-only 的 ref：尾部「保留存量 pending」不得再捞回

  // ── ASX 官方渠道（「asx能否check」，只覆盖 .AX）──────────────
  // 为什么需要：EODHD 的 AU delisted 集**已知覆盖不全**（CIV.AX 人工核实 2025 退市却不在
  // 集里），于是像 DXL.AX / MOR.AX 这种「EODHD 活跃无、退市也无、Yahoo 404」的票拿不到
  // 任何「外部名单命中」→ 永远进不了候选。本渠道用**交易所自己的一手判定**补这一格：
  //   ① ASX 官方活跃名单 CSV（无 key，~105KB，实测 200）里没有该码；
  //   ② ASX 公司页 HEAD .../markets/company/{CODE} 返回 404
  //      （实测对照：BHP/CBA=200，ESS/CIV/DXL/MOR=404；HEAD 零体积）。
  // 两条同时成立 ⇒ 该码**当前不是 ASX 上市证券**。语义边界如实写进 evidence：
  // 真退市 与 错码/换码 都会命中本渠道，**两者都该下线**，但人工复核要按 name/aliases
  // 分辨属哪一类（MOR.AX 的 aliases 就混着 Moreton Resources / Morphic 等多个名字）。
  // 礼貌与成本：活跃名单每轮 1 次（含在下方 asxActive 缓存）；公司页只对「不在活跃名单」
  // 的 .AX 票发请求，单个 200ms 间隔、单轮封顶 ASX_PAGE_CHECK_MAX 只（余量下轮继续）。
  let asxActiveOk = false
  const asxActive = new Set()
  const asxVanished = new Map() // CODE → { pageStatus, url }
  try {
    const codes = await fetchAsxListedCodes()
    for (const c of codes) asxActive.add(c)
    asxActiveOk = true
  } catch (err) {
    res.skippedSources.push({ exchange: 'ASX-active-list', reason: String(err?.message ?? err) })
  }
  if (asxActiveOk) {
    const axCodes = entities
      .map((r) => String(r.ticker ?? '').toUpperCase())
      .filter((t) => t.endsWith('.AX'))
      .map((t) => t.slice(0, -3))
      .filter((c) => c && !asxActive.has(c))
    const uniq = [...new Set(axCodes)]
    for (const code of uniq.slice(0, ASX_PAGE_CHECK_MAX)) {
      try {
        const status = await asxCompanyPageStatus(code)
        if (status === 404) asxVanished.set(code, { pageStatus: status, url: `https://www.asx.com.au/markets/company/${code}` })
      } catch { /* 网络失败不判定（宁可慢，不误报） */ }
      await sleepMs(200)
    }
    if (uniq.length > ASX_PAGE_CHECK_MAX) {
      res.skippedSources.push({ exchange: 'ASX-page-check', reason: `活跃名单外 ${uniq.length} 只，本轮只查前 ${ASX_PAGE_CHECK_MAX} 只（余量下轮继续）` })
    }
    if (asxVanished.size) res.asxVanished = [...asxVanished.keys()]
  }

  // ── 港交所渠道（.HK）：当前上市证券名单缺席 ──────────────────────────────────
  // 判据 = 不在 HKEX「List of Securities」当前名单里（正向名单，天然不受代码复用影响）。
  // 除牌登记册只用来给 evidence 附一条**历史**除牌名称，帮人工分辨「真退市」与「错码」。
  const hkexNotListed = new Map() // '00700' → { historicalDelistedName }
  let hkexDelistedRegister = null
  try {
    const listed = await fetchHkexListedCodes()
    try { hkexDelistedRegister = await fetchHkexDelistedRegister() } catch (err) {
      res.skippedSources.push({ exchange: 'HKEX-delisted-register', reason: String(err?.message ?? err) })
    }
    for (const t of entities.map((r) => String(r.ticker ?? '').toUpperCase()).filter((t) => t.endsWith('.HK'))) {
      const code = t.slice(0, -3).padStart(5, '0')
      if (!listed.has(code)) hkexNotListed.set(code, { historicalDelistedName: hkexDelistedRegister?.get(code) ?? null })
    }
    res.hkexNotListed = [...hkexNotListed.keys()]
    res.channels = { ...(res.channels ?? {}), hkexListedCodes: listed.size, hkexDelistedRegister: hkexDelistedRegister?.size ?? null }
  } catch (err) {
    res.skippedSources.push({ exchange: 'HKEX-active-list', reason: String(err?.message ?? err) })
  }

  // ── A 股渠道（.SS/.SZ）：巨潮「终止上市」公告 ────────────────────────────────
  // 只查**疑似票**（无 history 或末根 bar 超过 CNINFO_SUSPECT_STALE_DAYS 天）——
  // 正常在交易的票没必要打公告接口；命中即外部证据（公告标题+日期+直链）。
  const cninfoTerminated = new Map() // '600837.SS' → { title, date, url }
  const cnSuspects = entities
    .map((r) => String(r.ticker ?? '').toUpperCase())
    .filter((t) => t.endsWith('.SS') || t.endsWith('.SZ'))
    .filter((t) => {
      try {
        const bars = db.prepare(`SELECT payload FROM stock_market WHERE ticker=? AND kind='history'`).get(t)
        const arr = bars ? JSON.parse(bars.payload)?.bars ?? [] : []
        const last = String(arr.at(-1)?.date ?? '')
        if (!last) return true // 从无行情 → 疑似
        return (Date.now() - Date.parse(`${last}T00:00:00Z`)) / 86_400_000 > CNINFO_SUSPECT_STALE_DAYS
      } catch { return false } // 读库异常不纳入（宁可不查，不误报）
    })
  for (const t of cnSuspects.slice(0, CNINFO_PROBE_MAX)) {
    const secCode = t.slice(0, -3)
    const board = t.endsWith('.SZ') ? 'szse' : 'sse'
    try {
      const anns = await fetchCninfoAnnouncementsFor(secCode, board)
      const hit = anns.find((a) => /终止上市|退市整理|摘牌|终止上市交易/.test(a.title))
      if (hit) cninfoTerminated.set(t, hit)
    } catch (err) {
      res.skippedSources.push({ exchange: `cninfo:${secCode}`, reason: String(err?.message ?? err) })
    }
    await sleepMs(250)
  }
  if (cnSuspects.length > CNINFO_PROBE_MAX) {
    res.skippedSources.push({ exchange: 'cninfo-probe', reason: `疑似票 ${cnSuspects.length} 只，本轮只查前 ${CNINFO_PROBE_MAX} 只（余量下轮继续）` })
  }
  if (cninfoTerminated.size) res.cninfoTerminated = [...cninfoTerminated.keys()]
  res.channels = { ...(res.channels ?? {}), cninfoSuspects: cnSuspects.length, cninfoProbed: Math.min(cnSuspects.length, CNINFO_PROBE_MAX), cninfoTerminated: cninfoTerminated.size }

  for (const row of entities) {
    const ticker = String(row.ticker).toUpperCase()
    const bare = ticker.includes('.') ? ticker.slice(0, ticker.lastIndexOf('.')) : ticker
    const suffix = ticker.includes('.') ? ticker.slice(ticker.lastIndexOf('.')).toUpperCase() : ''
    const mainExg = SUFFIX_TO_EOD[suffix] ?? null // bare → null = 全市场
    const evidence = []
    const sources = []

    const hits = (delistedByCode.get(bare) ?? []).filter((e) => mainExg ? e.exchange === mainExg : true)
    for (const h of hits) evidence.push({ ...h, code: bare })
    if (hits.length) sources.push('eodhd-delisted')
    // ASX 官方渠道命中（只 .AX）：交易所活跃名单无此码 ∧ 公司页 404
    const asxHit = suffix === '.AX' ? asxVanished.get(bare) : null
    if (asxHit) {
      evidence.push({ source: 'asx-not-listed', exchange: 'ASX', code: bare, pageStatus: asxHit.pageStatus, url: asxHit.url })
      sources.push('asx-not-listed')
    }
    // HKEX 官方渠道命中（只 .HK）：不在当前上市证券名单（historicalDelistedName 仅供人工分辨真退市/错码）
    const hkexHit = suffix === '.HK' ? hkexNotListed.get(bare.padStart(5, '0')) : null
    if (hkexHit) {
      evidence.push({
        source: 'hkex-not-listed', exchange: 'HKEX', code: bare.padStart(5, '0'),
        url: HKEX_LIST_URL, historicalDelistedName: hkexHit.historicalDelistedName ?? null,
      })
      sources.push('hkex-not-listed')
    }
    // 巨潮「终止上市」公告命中（只 .SS/.SZ，且只查过疑似票）
    const cninfoHit = cninfoTerminated.get(ticker) ?? null
    if (cninfoHit) {
      evidence.push({ source: 'cninfo-terminated', exchange: suffix === '.SZ' ? 'SZSE' : 'SSE', code: bare, title: cninfoHit.title, date: cninfoHit.date, url: cninfoHit.url })
      sources.push('cninfo-terminated')
    }
    const external = hits.length > 0 || Boolean(asxHit || hkexHit || cninfoHit) // 外部名单/交易所/公告命中（候选成立的硬门槛）

    const stHit = stVerified.get(ticker) ?? stVerified.get(String(row.ref).toUpperCase()) ?? stVerified.get(ticker.replace(/\.[A-Z]+$/, ''))
    // 判据：候选必须**至少一条外部名单命中**（external）；
    // 唯一例外 = 人工核实的 PERMANENT_DEAD（manual，可单独成立，标 'manual-verified'）。
    // 站内机器标记（失败清单 permanent，源头是 EODHD NOT_FOUND 之类）**不得单独成立**——
    // 实测 4 只活票（001391.SZ/2249.HK/9630.HK/1081.HK）曾被它推成 pending 候选，
    // 若人工照单盲批即误下线活票（ticker 仍在交易所交易，Yahoo/datapro 均有行情）。
    if (stHit && (external || stHit.manual)) {
      evidence.push({ source: stHit.manual ? 'manual-verified' : 'station-verified', note: stHit.reason })
      sources.push(stHit.manual ? 'manual-verified' : 'station-verified')
    }
    if (!external && !stHit?.manual) {
      // 仅站内（机器）命中 → 观察桶：可见、可查、**不可批**（不进 candidates、不告警；
      // untrack-delisted.mjs 只认 candidates 里 status='confirmed' 的行）。
      const key = candidateKeyOf(row)
      const prev = prevByRef.get(key)
      if (prev && (prev.status === 'untracked' || prev.status === 'confirmed' || prev.status === 'dismissed')) {
        merged.push(prev) // 人工决定优先：原样保留，不因降级丢失处置记录
      } else if (stHit) {
        const old = prevStationOnly.get(key)
        res.stationOnly.push({
          ref: key, name: row.name ?? null, nameZh: row.name_zh ?? null,
          reason: stHit.reason, source: 'station-verified',
          firstSeenAt: old?.firstSeenAt ?? nowIso, lastSeenAt: nowIso,
          note: '仅站内标记、无外部名单佐证——不构成退市候选；需外部名单/公告佐证后才会进 candidates',
        })
        demoted.add(key) // 存量 pending 不再由尾部循环捞回（旧规则下它曾是候选）
      }
      continue
    }
    if (!sources.length) continue

    const key = candidateKeyOf(row)
    const prev = prevByRef.get(key)
    let rec
    if (prev) {
      // 已处理（untracked/confirmed/dismissed）不动——人工决定优先于机器重复检出
      if (prev.status === 'untracked' || prev.status === 'confirmed' || prev.status === 'dismissed') {
        merged.push(prev)
        continue
      }
      rec = { ...prev, lastSeenAt: nowIso, sources: [...new Set([...(prev.sources ?? []), ...sources])], evidence: evidence.length ? evidence : (prev.evidence ?? []) }
    } else {
      rec = {
        ref: key, name: row.name ?? null, nameZh: row.name_zh ?? null,
        firstSeenAt: nowIso, lastSeenAt: nowIso,
        status: 'pending', sources, evidence, note: null,
      }
      res.newCandidates++
    }
    merged.push(rec)
  }

  // 保留未在本次命中的存量 pending（可能上次检出、本次名单不含——保留供人工复核）。
  // demoted = 本轮因「仅站内标记」降级到观察桶的 ref：不得再捞回 candidates。
  for (const c of prevByRef.values()) {
    if (demoted.has(candidateKeyOf(c))) continue
    if (c.status === 'pending' && !merged.some((m) => candidateKeyOf(m) === candidateKeyOf(c))) merged.push(c)
  }
  // 观察桶合并（同款「保留未命中存量」语义）：本轮命中刷新 lastSeenAt，未命中的保留
  const mergedStationOnly = [...res.stationOnly]
  for (const c of prevStationOnly.values()) {
    if (candidateKeyOf(c) === '' ) continue
    if (!mergedStationOnly.some((m) => candidateKeyOf(m) === candidateKeyOf(c))) mergedStationOnly.push(c)
  }
  res.stationOnly = mergedStationOnly

  const pendingCount = merged.filter((c) => c.status === 'pending').length
  res.checked = entities.length
  res.pending = pendingCount
  res.untracked = merged.filter((c) => c.status === 'untracked').length
  res.candidates = merged

  const summary = {
    checked: res.checked, new: res.newCandidates, pending: pendingCount, stationOnly: mergedStationOnly.length,
    sources: { eodhd: DELISTED_EXCHANGES.length - res.skippedSources.length, skipped: res.skippedSources },
    // 渠道体检：渠道数/代码数/疑似数一律落盘——不然「0 候选」无法区分
    // 「真的都干净」与「渠道悄悄空转」（如名单解析成空、疑似票为 0）。
    channels: res.channels ?? null,
  }

  if (persist) {
    const payload = {
      version: 1, lastRunAt: nowIso,
      lastRunSummary: { checked: summary.checked, new: summary.new, pending: summary.pending, stationOnly: mergedStationOnly.length, skippedSources: res.skippedSources },
      candidates: merged,
      stationOnly: mergedStationOnly, // 观察桶（不可批）：仅站内标记、无外部佐证
    }
    saveCandidates(payload)
    // 告警只打「新检出」候选（观察桶不告警——它不是可执行项；存量 pending 不刷屏；
    // 积压经 /api/health delisted 字段可见）
    if (res.newCandidates > 0) {
      const refs = merged.filter((c) => c.status === 'pending').map((c) => c.ref)
      void notifyOpsError('delisted-candidates',
        new Error(`退市核查发现 ${res.newCandidates} 只疑似退市个股（候选不自动下线；人工确认后跑 scripts/untrack-delisted.mjs --yes）`),
        { tickers: refs.join(','), file: DELISTED_CANDIDATES_FILE })
    }
  }

  console.log(`[delisted] check: ${summary.checked} tracked entities, ${res.skippedSources.length} source(s) skipped, new candidates ${res.newCandidates}, pending ${pendingCount}, station-only ${mergedStationOnly.length}`)
  for (const c of merged.filter((x) => x.status === 'pending')) {
    console.log(`[delisted]   candidate ${c.ref} (${c.nameZh ?? ''}${c.name ?? ''}) sources=${(c.sources ?? []).join('+')} evidence=${(c.evidence ?? []).map((e) => e.exchange ?? e.source ?? '').join(',')}`)
  }
  for (const c of mergedStationOnly) {
    console.log(`[delisted]   station-only(不可批) ${c.ref} (${c.nameZh ?? ''}${c.name ?? ''}) reason=${c.reason ?? ''}`)
  }
  return res
}
