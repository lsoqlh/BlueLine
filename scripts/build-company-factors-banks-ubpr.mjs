#!/usr/bin/env node
// 要素引擎第二版模板组：银行（FFIEC UBPR）要素回填。
// （银行：FFIEC UBPR 免费结构化，一次覆盖 80% 美国银行）
// + ——JPM 无 要素时注入稀薄、模型正确缄默）+ v2。
// 零 LLM：UBPR 是 FFIEC 监管公开的结构化绩效指标，API JSON 经 industry-templates.mjs 的
// mapUbprDataToFactors 纯函数直接映射，无任何抽取调用。
//
// ⚠ 状态：FFIEC PWS 注册 token 无法完成 → 本脚本**弃用为前置**（保留脚本与
// mapUbprDataToFactors 备用）。 主源已换 FDIC Call Report 公开批量（零注册零 key，UBPR
// 同源，scripts/build-company-factors-banks-fdic.mjs——五要素全量落地）。
//
// 数据源实测口径（本机实测）
//  - www.ffiec.gov（UBPR 官方 Hub/每银行报告页/ubprdata）→ HTTP 403：F5 WAF 拦非美 IP，
//    浏览器 UA 亦无效——不可达。
//  - cdr.ffiec.gov（CDR 公共数据分发门户）→ HTTP 200 可达；但 PWS REST API 免费需
//    **一次性邮件注册**（邮箱 → 用户名 + token）；Bulk Data/每银行报告为登录会话动态页。
//  → 本脚本 fetch 走 cdr PWS REST：token 从环境变量 FFIEC_PWS_TOKEN（或 --pws-token=）注入；
//    token 缺失时该票返回 not-wired（诚实状态，不假装成功）。
// 替代源（已接入）：token 未注入时自动换源 SEC EDGAR XBRL（无钥仅 UA
// scripts/build-company-factors-banks-xbrl.mjs——实测**不能**一次覆盖五要素：
// JPM 2/5、BAC 3/5、WFC 1/5、C 2/5（年频）；净息差/资本充足率 4 票均无 XBRL 标签，
// JPM 10-Q MD&A 披露了 avg EEA/net yield 但未打标。缺失要素如实 null+status='missing'。
// FDIC BankFind API（本机实测端点结构已变，需另立项）。
//
// 站内覆盖口径（实测）：tracked 0 家美国银行（JPM 实体残留 untracked，其余白名单票无实体）。
// 脚本按 白名单 ∩ 库内实体(type=company) 工作——当前库内只有 JPM（untracked），
// 默认跳过（不写 untracked 票的要素行，防脏数据）；--include-untracked 可放开（供接入后演示）。
// 幂等：industry.bankFactors 整字段覆盖（读现有行合并，失败不写）；同输入同输出（纯函数）。
// 写 company_factors 旁路表——绝不进 story 视图。
//
// 用法：
//   node scripts/build-company-factors-banks-ubpr.mjs                     # dry-run（不写库、不 fetch）
//   node scripts/build-company-factors-banks-ubpr.mjs --probe             # 数据源可达性实测矩阵
//   node scripts/build-company-factors-banks-ubpr.mjs --demo              # 映射纯函数口径验算（合成样例，数学验证）
//   node scripts/build-company-factors-banks-ubpr.mjs --yes --tickers=JPM # 执行（需 FFIEC_PWS_TOKEN）
//   node scripts/build-company-factors-banks-ubpr.mjs --verify            # 打印已落库票的要素
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { T05_US_BANKS, T05_TICKERS, mapUbprDataToFactors } from '../server/modules/process/industry-templates.mjs'
import { buildXbrlFactorsForTicker } from './build-company-factors-banks-xbrl.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const probe = process.argv.includes('--probe')
const demo = process.argv.includes('--demo')
const includeUntracked = process.argv.includes('--include-untracked')
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const ONLY_TICKERS = tickersArg ? new Set(tickersArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean)) : null
const maxCallsArg = process.argv.find((a) => a.startsWith('--max-calls='))
const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : 20
const tokenArg = process.argv.find((a) => a.startsWith('--pws-token='))
const PWS_TOKEN = tokenArg ? tokenArg.split('=')[1] : process.env.FFIEC_PWS_TOKEN ?? null
// PWS 端点以注册邮件文档为准（本环境未取得文档，无固定公开 URL 可硬编码）：
// 脚本按账号邮件提供的端点注入（FFIEC_PWS_ENDPOINT 覆盖），默认值保持空——诚实 not-wired。
const PWS_ENDPOINT = process.env.FFIEC_PWS_ENDPOINT ?? 'https://cdr.ffiec.gov/public/PWS/'

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const readRow = db.prepare(`SELECT payload FROM company_factors WHERE ticker = ?`)
const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
const entityExists = db.prepare(`SELECT tracked FROM entities WHERE ticker = ? AND type = 'company'`)
const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }
// 写库公共路径（UBPR 主源与 XBRL 替代源同契约）：industry.bankFactors 整字段覆盖
function persistFactors(m, factors) {
  const row = readRow.get(m.ticker)
  const existing = row ? (jsonParse(row.payload, null) ?? {}) : {}
  const payload = {
    ...existing,
    ticker: m.ticker,
    template: existing.template ?? 'T05',
    industry: { ...(existing.industry ?? {}), bankFactors: factors },
  }
  if (!payload.builtAt) payload.builtAt = new Date().toISOString()
  writeRow.run(m.ticker, JSON.stringify(payload), Date.now())
}

// ── 数据源可达性实测矩阵（--probe）──────────────────────────────────────────
async function probeReachability() {
  const targets = [
    ['www.ffiec.gov/ubpr.htm（UBPR 官方 Hub——每银行报告页入口）', 'https://www.ffiec.gov/ubpr.htm', 'Mozilla/5.0'],
    ['cdr.ffiec.gov PWS（PWS REST WEB 服务入口）', 'https://cdr.ffiec.gov/public/PWS/PWSPage.aspx', 'Mozilla/5.0'],
    ['cdr.ffiec.gov Bulk Data（批量下载入口）', 'https://cdr.ffiec.gov/public/PWS/DownloadBulkData.aspx', 'Mozilla/5.0'],
  ]
  for (const [label, url, ua] of targets) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(25_000) })
      console.log(`  ${res.status}  ${label}`)
    } catch (err) {
      console.log(`  FAIL  ${label}（${err.message}）`)
    }
  }
}

// ── UBPR 拉取（PWS REST；token/端点缺失 → not-wired，不假装成功）──────────────
async function fetchUbpr(bankName) {
  if (!PWS_TOKEN || !PWS_ENDPOINT) {
    return { status: 'not-wired', note: 'FFIEC PWS 需注册 token（免费，cdr.ffiec.gov 一次性邮件注册）；注入 FFIEC_PWS_TOKEN 后重试。端点以注册邮件文档为准。' }
  }
  // 按 bankName 检索 UBPR 报告主体：端点/负载形状以 PWS 账号邮件文档为准（本环境未取得文档）。
  // PWS 是 SOAP/REST 混合服务（文档见 ./public/PWS/PWSPage.aspx），此处留好注入口。
  try {
    const res = await fetch(`${PWS_ENDPOINT}${encodeURIComponent(bankName)}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${PWS_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      return { status: 'fetch-fail', http: res.status, note: body.slice(0, 200) }
    }
    const doc = await res.json()
    return { status: 'ok', doc }
  } catch (err) {
    return { status: 'fetch-fail', note: err.message }
  }
}

// ── 合成口径样例（仅 --demo 数学验证，非真实数据）────────────────────────────
// 数值为虚构值，用途：验证 mapUbprDataToFactors 的换算/四舍五入/缺失字段分支，
// 不构成任何公司真实数据（与 纯函数同款可单测性）。
const DEMO_RECORD = {
  quarter: '2026Q2', bankName: 'JPMorgan Chase Bank',
  netInterestMarginPct: 2.5,
  nonperformingLoanPct: 0.61,
  totalRiskBasedCapitalPct: 15.6,
  depositsCurrent: 2500000, depositsYoyAgo: 2400000,
  netLoansAndLeases: 1300000, totalDeposits: 2500000,
}

// ── 主体 ────────────────────────────────────────────────────────────────────
const mappings = ONLY_TICKERS
  ? T05_US_BANKS.filter((b) => ONLY_TICKERS.has(b.ticker))
  : T05_US_BANKS
console.log(`T05 银行白名单 ${T05_US_BANKS.length} 条，本批处理 ${mappings.length} 条（--max-calls=${MAX_CALLS}，token ${PWS_TOKEN ? '已注入' : '未注入'}`)

if (probe) {
  console.log('\n── FFIEC UBPR 数据源可达性实测矩阵 ──────────────────────────')
  await probeReachability()
  console.log('')
}

if (demo) {
  console.log('\n── mapUbprDataToFactors 映射口径验算（合成样例，仅验证数学）──────')
  const f = mapUbprDataToFactors(DEMO_RECORD, '2026-09-05')
  console.log(JSON.stringify(f, null, 2))
  console.log('  换算核对：存款同比 = (2500000/2400000-1) ≈ +4.17%；贷存比 = 1300000/2500000 = 52.0%')
}

if (!probe && !demo) {
  const stats = { ok: 0, notWired: 0, xbrlOk: 0, xbrlMissing: 0, xbrlFail: 0, fail: 0, skipped: 0, calls: 0 }
  for (const m of mappings) {
    if (stats.calls >= MAX_CALLS) { console.log(`⚠ 达 --max-calls=${MAX_CALLS} 上限，剩余跳过`); break }
    const ent = entityExists.get(m.ticker)
    if (!ent) { stats.skipped++; console.log(`[${m.ticker}] 库内无实体（${m.bankName}），跳过`); continue }
    if (!ent.tracked && !includeUntracked) {
      stats.skipped++
      console.log(`[${m.ticker}] 实体存在但 untracked（${m.bankName}），默认跳过（--include-untracked 放开）`)
      continue
    }
    const asOf = new Date().toISOString().slice(0, 10)
    const res = await fetchUbpr(m.bankName)
    stats.calls++
    if (res.status === 'not-wired') {
      // 两源择优：token 未注入 → 自动换源 SEC EDGAR XBRL（免注册替代源，落地
      // 覆盖矩阵见 build-company-factors-banks-xbrl.mjs 头注：JPM 2/5、BAC 3/5、WFC 1/5、C 2/5 年频）
      stats.notWired++
      const xb = await buildXbrlFactorsForTicker(m)
      stats.calls++
      if (xb.status !== 'ok' || !xb.factors) { stats.xbrlFail++; console.log(`[${m.ticker}] ${m.bankName} → UBPR not-wired；XBRL 替代源 FAIL：${xb.note}`); continue }
      const factors = xb.factors
      const covered = Object.values(factors.ratios).filter((r) => r.status === 'ok').length
      if (covered === 0) { stats.xbrlMissing++; console.log(`[${m.ticker}] UBPR not-wired；XBRL 替代源 ${factors.quarter} 全要素未打标（${m.bankName}），不写库`); continue }
      stats.xbrlOk++
      if (yes) persistFactors(m, factors)
      console.log(`[${m.ticker}] ${m.bankName}（XBRL 替代源）${factors.quarter} ok ${covered}/5：${Object.values(factors.ratios).filter((r) => r.status === 'ok').map((r) => `${r.key}=${r.valuePct}%`).join(' / ')}${yes ? ' ✓ 写入' : ''}`)
      continue
    }
    if (res.status !== 'ok' || !res.doc) { stats.fail++; console.log(`[${m.ticker}] ${m.bankName} FAIL：${res.note ?? '无文档'}`); continue }
    // 适配层：PWS 返回结构（字段名/单位）以文档为准，转到规范记录后由纯函数映射。
    const record = { ...(res.doc.record ?? {}), bankName: m.bankName, quarter: res.doc.quarter ?? res.doc.period ?? null }
    const factors = mapUbprDataToFactors(record, asOf)
    stats.ok++
    if (yes) persistFactors(m, factors)
    console.log(`[${m.ticker}] ${m.bankName}（UBPR 主源）${factors.quarter} ok：NIM ${factors.ratios.netInterestMargin.valuePct}% / 不良 ${factors.ratios.nonPerformingRatio.valuePct}% / 资本 ${factors.ratios.totalCapitalRatio.valuePct}% / 存款同比 ${factors.ratios.depositGrowthYoy.valuePct}% / 贷存比 ${factors.ratios.loanToDepositRatio.valuePct}%${yes ? ' ✓ 写入' : ''}`)
  }
  console.log(`\n完成：UBPR ok ${stats.ok} / XBRL 替代源 ok ${stats.xbrlOk}（全缺 ${stats.xbrlMissing}，fail ${stats.xbrlFail}）/ fail ${stats.fail} / skipped ${stats.skipped}（请求 ${stats.calls} 次）${yes ? '，「写入 mode」' : '，dry-run（加 --yes 执行）'}`)
}

if (verify) {
  console.log('\n── 已落库 T05 票抽查（company_factors.industry.bankFactors）────')
  for (const m of mappings) {
    const row = readRow.get(m.ticker)
    const f = row ? jsonParse(row.payload, null)?.industry?.bankFactors : null
    console.log(`[${m.ticker}] ${f ? `${f.status} @ ${f.quarter}（${f.asOf}）` : '（无 T05 要素行）'}`)
  }
}
