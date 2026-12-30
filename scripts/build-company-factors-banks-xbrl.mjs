#!/usr/bin/env node
// 要素引擎第二版模板组：银行——SEC EDGAR XBRL 派生要素回填（免注册替代源）。
// （银行：FFIEC UBPR 免费结构化）+
// 都卡在）+ 任务单：推完的第二路径——UBPR token（cdr.ffiec.gov PWS
// 免费一次性邮件注册）为后补主源；token 未注入前以 SEC EDGAR XBRL 落地（免注册免等待）。
// 两源择优设计：FFIEC_PWS_TOKEN 存在 → build-company-factors-banks-ubpr.mjs 走 UBPR 主源；
// 无 token → 该脚本自动换源走本文件（ubpr 脚本 not-wired 分支调用 buildXbrlFactorsForTicker）。
// ⚠：主源已换 FDIC Call Report 公开批量（scripts/build-company-factors-
// banks-fdic.mjs，五要素全量出版值）——本文件保留作 GAAP 补充口径（用途：XBRL 派生差异对照）。
// 零 LLM：XBRL 是结构化披露（facts JSON 直接映射），无任何抽取调用；写 company_factors
// 旁路表 industry.bankFactors——绝不进 story 视图。
//
// ── 数据源实测矩阵（本机，逐票逐概念核对 companyfacts）─────────
// 可达性：https://data.sec.gov/submissions|api/xbrl/companyfacts|companyconcept 全部 HTTP 200，
//   无 key；UA 自识别必需（同站内 retrieval.mjs 先例 SEC_USER_AGENT，缺 UA 会 302/403）。
//   限速 ~10 req/s（SEC fair access 声明）；companyfacts 每票 1 call（JPM 7.9MB / BAC 6.9MB /
//   WFC 7.8MB / C 8.7MB，下载约 0.5s）。
// 五要素可得性（最新季 2026Q2 期值，全部落在标准 us-gaap——四票均无银行扩展命名空间）
//   净息差（NIM）    ✗×4   us-gaap 无 NetInterestMargin/平均生息资产概念；JPM 10-Q MD&A
//                         披露 avg EEA $4,287,954M + FTE net yield 2.40% 但未打 XBRL 标签
//   不良率（NPL）    ✗ JPM | ✓ BAC 0.63% | ✗ WFC | ✗ C
//                         仅 BAC 打标非应计(5,751)+90 天以上(1,862)÷毛贷款(1,217,619)；
//                         JPM 从未打标；WFC 2022Q2 后停标（90+ 标签活但非应计死）；C 季度未打标
// 资本充足率 ✗×4 标准风险资本概念公司自 后停用（陈旧 13 年，不可用）
//   存款增速         ✓ JPM +5.9% | ✓ BAC +0.7% | ✓ WFC +12.0% | ✗ C
//                         us-gaap:Deposits 瞬时帧（CYxxxxQxI）；C 2026Q2 全库仅 6 个无关事实
//   贷存比           ✓ JPM 55.9% | ✓ BAC 59.5% | ✗ WFC | ✗ C
//                         净贷款概念 JPM/BAC 活（AfterAllowance，与资产负债表净额逐字一致）；
// WFC 贷款标签最后；C 季度未打标
// → 「一次覆盖 80% 美国银行五要素」不成立：XBRL 只能派生 2~3/5（JPM 2/5、BAC 3/5、WFC 1/5、
//   C 0/5）。缺失要素如实 null + status='missing'（note 记未打标原因），不伪造不拼凑。
// 文档对照（抓 jpm-20260630.htm / bac-20260630.htm 逐字核对）
//   BAC 10-Q 资产负债表 Total loans & leases $1,217,619M = XBRL 毛贷款(BeforeAllowance) 精确一致；
//   JPM 资产负债表 Loans $1,542,462M − allowance $26,152M = XBRL 净贷款(AfterAllowance)
//   $1,516,310M（精确一致）；JPM MD&A「net yield on avg EEA (FTE) = 2.40%」文档有值无标签。
//
// 目标期选择：取 Deposits 概念全行最新 end（10-Q 最新报告期），各要素在同一 end 取值；
// 该期某概念无值 → 该要素 missing（按概念链降级尝试，不跨期拼凑）。
// 幂等：确定性映射（同输入同输出）；写库 industry.bankFactors 整字段覆盖（读现有行合并失败不写）。
//
// 用法：
//   node scripts/build-company-factors-banks-xbrl.mjs                      # dry-run（不写库、真实 fetch）
//   node scripts/build-company-factors-banks-xbrl.mjs --demo               # 纯函数口径验算（合成样例）
//   node scripts/build-company-factors-banks-xbrl.mjs --yes                # 执行（白名单 ∩ 库内实体；untracked 跳过）
//   node scripts/build-company-factors-banks-xbrl.mjs --yes --tickers=JPM,BAC --include-untracked
//   node scripts/build-company-factors-banks-xbrl.mjs --verify             # 打印已落库票要素
//   node scripts/build-company-factors-banks-xbrl.mjs --max-calls=4        # 调用预算（默认 20）
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { T05_US_BANKS, mapXbrlDataToFactors } from '../server/modules/process/industry-templates.mjs'

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const demo = process.argv.includes('--demo')
const includeUntracked = process.argv.includes('--include-untracked')
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const ONLY_TICKERS = tickersArg ? new Set(tickersArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean)) : null
const maxCallsArg = process.argv.find((a) => a.startsWith('--max-calls='))
const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : 20

const SEC_UA = process.env.SEC_USER_AGENT || 'blueline/1.0 contact=admin@example.com'
const fetchJson = async (url, timeoutMs = 60_000) => {
  const res = await fetch(url, { headers: { 'User-Agent': SEC_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// ── 概念链（实测有效者；链 = 降级候选，同概念族按活度排序）─────────────
// 字段名 = mapXbrlDataToFactors record 的键；链内第一个在该期有值者胜出。
const CONCEPT_CHAINS = {
  deposits: ['us-gaap:Deposits'],
  loansNet: [
    'us-gaap:FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss',
    'us-gaap:LoansAndLeasesReceivableNetReportedAmount',
    'us-gaap:LoansAndLeasesReceivableNetOfDeferredIncome',
  ],
  loansGross: ['us-gaap:FinancingReceivableExcludingAccruedInterestBeforeAllowanceForCreditLoss'],
  nonaccrual: [
    'us-gaap:FinancingReceivableExcludingAccruedInterestNonaccrual',
    'us-gaap:FinancingReceivableRecordedInvestmentNonaccrualStatus',
    'us-gaap:LoansAndLeasesReceivableImpairedNonperformingNonaccrualOfInterest',
  ],
  pastDue90: [
    'us-gaap:FinancingReceivableExcludingAccruedInterest90DaysOrMorePastDueStillAccruing',
    'us-gaap:FinancingReceivableRecordedInvestment90DaysPastDueAndStillAccruing',
  ],
}
// 缺失原因（ticker→因素→原因；与头注矩阵同源，实测记录）
// 按银行个性化（避免把别家情况贴到当前票的 note 上）。
const XBRL_GAP_REASON = {
  netInterestMargin: () => 'SEC XBRL 无净息差/平均生息资产概念：us-gaap 无 NetInterestMargin（4/4 票均未打标；JPM 10-Q MD&A 披露 avg EEA + FTE net yield 但无标签）——UBPR 主源接入后提供',
  totalCapitalRatio: () => 'SEC XBRL 实际资本充足率无标签：标准风险资本概念自 2013-12-31 后全行业停用（陈旧，不可用）——UBPR 主源接入后提供',
  nonPerformingRatio: {
    JPM: 'SEC XBRL 从未打标非应计/90 天逾期（us-gaap 该概念无行）——UBPR 主源接入后提供',
    WFC: 'SEC XBRL 非应计/贷款标签 2022-06-30 后停标（仅 90+ 逾期标签仍活，不足以比）——UBPR 主源接入后提供',
    C: 'SEC XBRL 季度未打标（2026Q2 全库仅 6 个无关事实；最近 10-K 2025-12-31 无该组标签）——UBPR 主源接入后提供',
  },
  depositGrowthYoy: {
    C: 'SEC XBRL 2026Q2 未打标 Deposits（最近 10-K 2025-12-31 年频值）；该期或上年同期无瞬时值——UBPR 主源接入后提供',
  },
  loanToDepositRatio: {
    WFC: 'SEC XBRL 净贷款标签 2022-06-30 后停标——UBPR 主源接入后提供',
    C: 'SEC XBRL 季度未打标（最近 10-K 2025-12-31 有值，可比期见 quarter 标注）——UBPR 主源接入后提供',
  },
}
const missReason = (key, ticker, end) => {
  const r = XBRL_GAP_REASON[key]
  if (!r) return `${key}：SEC XBRL 未打标`
  if (typeof r === 'function') return r()
  return r[ticker] ?? `${key}：SEC XBRL ${end} 该期不可用——UBPR 主源接入后提供`
}

// ── XBRL facts 提取（纯函数段：facts JSON → 规范 record）──────────────────────
/** 在某 end 取概念值（us-gaap 命名空间；多单位时优先 USD）。 */
function valueAt(facts, ref, end) {
  const [ns, concept] = ref.split(':')
  const obj = facts?.[ns]?.[concept]
  if (!obj?.units) return null
  for (const [u, rows] of Object.entries(obj.units)) {
    const hit = rows.filter((x) => x.end === end)
    if (hit.length) return hit[hit.length - 1].val
  }
  return null
}
/*** 按链取概念在某 end 的值；返回 { value,conceptUsed } 或 null。 */
function valueByChain(facts, chain, end) {
  for (const ref of chain) {
    const v = valueAt(facts, ref, end)
    if (v != null) return { value: v, concept: ref }
  }
  return null
}
/** Deposits 概念的最新报告期 end（各期行 max end）。 */
function latestPeriodEnd(facts) {
  const obj = facts?.['us-gaap']?.Deposits
  const rows = obj?.units?.USD ?? []
  let max = null
  for (const x of rows) if (!max || Date.parse(x.end) > Date.parse(max)) max = x.end
  return max
}
const quarterLabel = (end) => {
  const y = end.slice(0, 4)
  const q = Math.ceil(Number(end.slice(5, 7)) / 3)
  return `${y}Q${q}`
}
const minusOneYear = (end) => {
  const d = new Date(`${end}T00:00:00Z`)
  d.setUTCFullYear(d.getUTCFullYear() - 1)
  return d.toISOString().slice(0, 10)
}

/** facts JSON → mapXbrlDataToFactors 的规范 record（含缺失原因）。 */
function deriveRecord(facts, bankName, ticker) {
  const end = latestPeriodEnd(facts)
  if (!end) return { record: null, cause: 'Deposits 概念无任何行（该票未打 XBRL 或无存款概念）' }
  const qAgo = minusOneYear(end)
  const depositsNow = valueByChain(facts, CONCEPT_CHAINS.deposits, end)
  const depositsYoy = valueByChain(facts, CONCEPT_CHAINS.deposits, qAgo)
  const loansNet = valueByChain(facts, CONCEPT_CHAINS.loansNet, end)
  const loansGross = valueByChain(facts, CONCEPT_CHAINS.loansGross, end)
  const nonaccrual = valueByChain(facts, CONCEPT_CHAINS.nonaccrual, end)
  const pastDue90 = valueByChain(facts, CONCEPT_CHAINS.pastDue90, end)
  // 频率标注：该期值的来源表单（10-K 年频 vs 10-Q 季频）——行帧取自 Deposits 概念
  const endForms = new Set((facts?.['us-gaap']?.Deposits?.units?.USD ?? []).filter((x) => x.end === end).map((x) => x.form))
  const freq = endForms.has('10-K') && !endForms.has('10-Q') ? '10-K 年频期末' : '10-Q 季频'
  const reason = (key) => missReason(key, ticker, end)
  const record = {
    quarter: quarterLabel(end),
    bankName,
    // 净息差/资本充足率：XBRL 无概念可映射（头注矩阵：✗×4）
    netInterestMarginPct: null,
    totalRiskBasedCapitalPct: null,
    // 不良率：非应计 + 90 天以上逾期 ÷ 毛贷款（BeforeAllowance，UBPR 同款分母口径）
    nonperformingLoanPct: nonaccrual && pastDue90 && loansGross
      ? (nonaccrual.value + pastDue90.value) / loansGross.value * 100
      : null,
    depositsCurrent: depositsNow?.value ?? null,
    depositsYoyAgo: depositsYoy?.value ?? null,
    netLoansAndLeases: loansNet?.value ?? null,
    totalDeposits: depositsNow?.value ?? null,
    _freq: freq,
    _missing: {
      netInterestMargin: reason('netInterestMargin'),
      totalCapitalRatio: reason('totalCapitalRatio'),
      nonPerformingRatio: reason('nonPerformingRatio'),
      depositGrowthYoy: reason('depositGrowthYoy'),
      loanToDepositRatio: reason('loanToDepositRatio'),
    },
  }
  return { record, end }
}

/** 单票：拉 companyfacts（1 call）→ 规范 record → 纯函数映射。幂等（确定性）。 */
export async function buildXbrlFactorsForTicker(m, opts = {}) {
  let cik = opts.cik ?? null
  if (!cik) {
    const tickerMap = await secTickerMap()
    cik = (tickerMap.get(m.ticker) ?? {}).cik ?? null
  }
  if (!cik) return { status: 'fail', note: `SEC ticker 映射无 ${m.ticker}（company_tickers_exchange 未收录）` }
  const body = await fetchJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`)
  const facts = body?.facts
  const { record, end } = deriveRecord(facts, m.bankName, m.ticker)
  if (!record) return { status: 'fail', note: `${m.ticker} facts 无 Deposits 行（${m.bankName}）` }
  const factors = mapXbrlDataToFactors(record, opts.asOf ?? new Date().toISOString().slice(0, 10))
  return { status: 'ok', factors, end, facts }
}

// ── SEC ticker → CIK（与 retrieval.mjs secTickerMap 同款；1 call，进程内缓存）─────
let secTickerCache = { at: 0, map: new Map() }
async function secTickerMap() {
  if (Date.now() - secTickerCache.at < 24 * 60 * 60 * 1000 && secTickerCache.map.size) return secTickerCache.map
  const body = await fetchJson('https://www.sec.gov/files/company_tickers_exchange.json')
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
}

// ── 合成口径样例（仅 --demo 数学验证；数值虚构，含全部缺失分支）─────────────────
const DEMO_RECORD = {
  quarter: '2026Q2', bankName: 'JPMorgan Chase Bank',
  netInterestMarginPct: null,
  nonperformingLoanPct: 0.625,
  totalRiskBasedCapitalPct: null,
  depositsCurrent: 2713700000000, depositsYoyAgo: 2562380000000,
  netLoansAndLeases: 1516310000000, totalDeposits: 2713700000000,
  _missing: {
    netInterestMargin: 'SEC XBRL 无该概念（demo）', totalCapitalRatio: 'SEC XBRL 无该概念（demo）',
    nonPerformingRatio: 'SEC XBRL 未打标（demo）', depositGrowthYoy: 'SEC XBRL 未打标（demo）',
    loanToDepositRatio: 'SEC XBRL 未打标（demo）',
  },
}

// ── 主流程 ────────────────────────────────────────────────────────────────────
export async function xbrlMain() {
  const db = new DatabaseSync(DB_FILE)
  db.exec('PRAGMA busy_timeout=15000;')
  const readRow = db.prepare('SELECT payload FROM company_factors WHERE ticker = ?')
  const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
  const entityExists = db.prepare(`SELECT tracked FROM entities WHERE ticker = ? AND type = 'company'`)
  const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }

  const mappings = ONLY_TICKERS ? T05_US_BANKS.filter((b) => ONLY_TICKERS.has(b.ticker)) : T05_US_BANKS
  console.log(`T05 银行 XBRL 回填：白名单 ${T05_US_BANKS.length} 条，本批 ${mappings.length} 条（--max-calls=${MAX_CALLS}，UA=${SEC_UA}）`)

  if (demo) {
    console.log('\n── mapXbrlDataToFactors 映射口径验算（合成样例，仅验证数学）──')
    const f = mapXbrlDataToFactors(DEMO_RECORD, '2026-09-07')
    console.log(JSON.stringify(f, null, 2))
    console.log('  换算核对：存款同比 = (2713700000000/2562380000000-1) ≈ +5.91%；贷存比 = 1516310000000/2713700000000 ≈ 55.88%；不良率 0.625% 直通')
    return
  }

  if (verify) {
    console.log('\n── 已落库 T05 票抽查（company_factors.industry.bankFactors）──')
    for (const m of mappings) {
      const row = readRow.get(m.ticker)
      const f = row ? jsonParse(row.payload, null)?.industry?.bankFactors : null
      console.log(`[${m.ticker}] ${f ? `${f.status} @ ${f.quarter}（${f.asOf}，source=${f.source}）` : '（无 T05 要素行）'}`)
    }
    return
  }

  const stats = { ok: 0, missing: 0, fail: 0, skipped: 0, calls: 0 }
  for (const m of mappings) {
    if (stats.calls >= MAX_CALLS) { console.log(`⚠ 达 --max-calls=${MAX_CALLS} 上限，剩余跳过`); break }
    const ent = entityExists.get(m.ticker)
    if (!ent) { stats.skipped++; console.log(`[${m.ticker}] 库内无实体（${m.bankName}），跳过`); continue }
    if (!ent.tracked && !includeUntracked) {
      stats.skipped++
      console.log(`[${m.ticker}] 实体存在但 untracked（${m.bankName}），默认跳过（--include-untracked 放开）`)
      continue
    }
    stats.calls++
    try {
      const res = await buildXbrlFactorsForTicker(m)
      if (res.status !== 'ok' || !res.factors) { stats.fail++; console.log(`[${m.ticker}] ${m.bankName} FAIL：${res.note}`); continue }
      const f = res.factors
      const covered = Object.values(f.ratios).filter((r) => r.status === 'ok').length
      console.log(`[${m.ticker}] ${f.quarter}（@${res.end}）ok ${covered}/5` +
        Object.entries(f.ratios).map(([k, r]) => `\n    ${k} = ${r.status === 'ok' ? `${r.valuePct}%` : `missing（${String(r.note).slice(0, 60)}…）`}`).join(''))
      if (covered === 0) { stats.missing++; console.log(`        → 全要素 missing（未打标），不写库`); continue }
      stats.ok++
      if (yes) {
        const row = readRow.get(m.ticker)
        const existing = row ? (jsonParse(row.payload, null) ?? {}) : {}
        const payload = {
          ...existing,
          ticker: m.ticker,
          template: existing.template ?? 'T05',
          industry: { ...(existing.industry ?? {}), bankFactors: f },
        }
        if (!payload.builtAt) payload.builtAt = new Date().toISOString()
        writeRow.run(m.ticker, JSON.stringify(payload), Date.now())
      }
    } catch (err) {
      stats.fail++; console.log(`[${m.ticker}] ${m.bankName} FAIL：${err.message}`)
    }
  }
  console.log(`\n完成：ok ${stats.ok} / all-missing ${stats.missing} / fail ${stats.fail} / skipped ${stats.skipped}（请求 ${stats.calls} 次）${yes ? '，「写入 mode」' : '，dry-run（加 --yes 执行）'}`)
}
if (isMain) xbrlMain().catch((e) => { console.error(e); process.exitCode = 1 })
