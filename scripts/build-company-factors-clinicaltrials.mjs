#!/usr/bin/env node
// 要素引擎第二版模板组 /：ClinicalTrials.gov 管线催化日历回填。
// （管线催化日历，L1 全站最高价值要素）+
// 第一优先（免费 API、零 LLM）。现金跑道等通用要素由 build-company-factors.mjs 继承。
//
// 数据源：ClinicalTrials.gov API v2（免费、无 key、~50 req/min）。
// 参数 query.spons（实测；query.sponsor 是 400 unknown parameter）
//  - pageSize=1000 单页全量（实测 6 家全部一次取完，无 nextPageToken）
//  - fields 短名 + 点路径混用（NCTId/BriefTitle/OverallStatus/Phase/StudyType/
//    EnrollmentInfo/PrimaryCompletionDate/protocolSection.conditionsModule.conditions/
//    protocolSection.sponsorCollaboratorsModule.leadSponsor.name）
// 零 LLM：API JSON 经 server/modules/process/industry-templates.mjs 的 mapClinicalTrialCalendar 纯函数
// 直接映射，无任何抽取调用。请求计数即成本（免费 API 仅算请求量，预算制用 --max-calls）。
//
// 幂等：industry.clinicalCatalystCalendar 整字段覆盖（读现有行合并，失败不写）；同天重跑
// 输出确定性（today/asOf 参入纯函数排序）。写 company_factors 旁路表——绝不进 story 视图。
//
// 用法：
//   node scripts/build-company-factors-clinicaltrials.mjs              # dry-run（fetch + 预览，不写库）
//   node scripts/build-company-factors-clinicaltrials.mjs --yes        # 全量 6 家执行
//   node scripts/build-company-factors-clinicaltrials.mjs --yes --tickers=600276.SS,688192.SS
//   node scripts/build-company-factors-clinicaltrials.mjs --verify     # 打印每家日历头部
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { T12T13_TRIAL_SPONSORS, mapClinicalTrialCalendar } from '../server/modules/process/industry-templates.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const ONLY_TICKERS = tickersArg ? new Set(tickersArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean)) : null
const maxCallsArg = process.argv.find((a) => a.startsWith('--max-calls='))
const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : 20

const CT_API = 'https://clinicaltrials.gov/api/v2/studies'
const CT_FIELDS = [
  'NCTId', 'BriefTitle', 'OverallStatus', 'Phase', 'StudyType', 'EnrollmentInfo',
  'PrimaryCompletionDate', 'protocolSection.conditionsModule.conditions',
  'protocolSection.sponsorCollaboratorsModule.leadSponsor.name',
].join(',')
const REQUEST_DELAY_MS = 1200 // ClinicalTrials 限速 ~50 req/min，保守 ≥1.2s/请求

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const readRow = db.prepare(`SELECT payload FROM company_factors WHERE ticker = ?`)
const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)

const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }

// ── ClinicalTrials API 拉取（单 sponsor 全量；失败重试 1 次）──────────────────
async function fetchTrials(sponsor) {
  const url = `${CT_API}?query.spons=${encodeURIComponent(sponsor)}&pageSize=1000&fields=${encodeURIComponent(CT_FIELDS)}&format=json`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const doc = await res.json()
      // v2 返回 {"studies":[...]}（错误时 {"error":{...}} 或文本）
      if (!Array.isArray(doc?.studies)) throw new Error(`unexpected payload: ${JSON.stringify(doc).slice(0, 120)}`)
      return doc.studies
    } catch (err) {
      if (attempt === 1) throw err
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
}

// ── 主体 ────────────────────────────────────────────────────────────────────
const mappings = ONLY_TICKERS
  ? T12T13_TRIAL_SPONSORS.filter((s) => ONLY_TICKERS.has(s.ticker))
  : T12T13_TRIAL_SPONSORS
console.log(`T12/T13 sponsor 映射 ${T12T13_TRIAL_SPONSORS.length} 条，本批处理 ${mappings.length} 条（--max-calls=${MAX_CALLS}）`)

const stats = { ok: 0, noTrials: 0, fail: 0, calls: 0 }
const samples = []
for (const m of mappings) {
  if (stats.calls >= MAX_CALLS) { console.log(`⚠ 达 --max-calls=${MAX_CALLS} 上限，剩余跳过`); break }
  const asOf = new Date().toISOString().slice(0, 10)
  const today = asOf
  try {
    const studies = await fetchTrials(m.sponsor)
    stats.calls++
    const calendar = mapClinicalTrialCalendar(studies, m.sponsor, asOf, today)
    if (calendar.status === 'no-trials') stats.noTrials++
    else stats.ok++
    if (yes) {
      const row = readRow.get(m.ticker)
      const existing = row ? (jsonParse(row.payload, null) ?? {}) : {}
      const payload = {
        ...existing,
        ticker: m.ticker,
        // 模板归属：脚本运行前 build-company-factors.mjs 可能已标 /；无则补标
        // （首次运行时 template 为 null，由本脚本按白名单补上）。
        template: existing.template ?? m.template,
        industry: { ...(existing.industry ?? {}), clinicalCatalystCalendar: calendar },
      }
      if (!payload.builtAt) payload.builtAt = new Date().toISOString()
      writeRow.run(m.ticker, JSON.stringify(payload), Date.now())
    }
    if (verify || !yes) samples.push({ ticker: m.ticker, sponsor: m.sponsor, calendar })
    const c = calendar.counts ?? {}
    console.log(`[${m.ticker}] sponsor=${m.sponsor} ${calendar.status}：total ${calendar.total}，活跃干预 ${c.activeInterventional ?? 0}（P3 ${c.phase3 ?? 0} / P2 ${c.phase2 ?? 0} / P1 ${c.phase1 ?? 0}），未来 12 月催化 ${c.next12m ?? 0}${yes ? ' ✓ 写入' : ''}`)
  } catch (err) {
    stats.fail++
    console.log(`[${m.ticker}] sponsor=${m.sponsor} FAIL：${err.message}`)
  }
  await new Promise((r) => setTimeout(r, REQUEST_DELAY_MS))
}

console.log(`\n完成：ok ${stats.ok} / noTrials ${stats.noTrials} / fail ${stats.fail}（请求 ${stats.calls} 次）${yes ? '，「写入 mode」' : '，dry-run（加 --yes 执行）'}`)

if (verify || !yes) {
  console.log('\n── 催化日历抽样（每家公司前 8 个活跃催化）────────────────────────')
  for (const s of samples) {
    console.log(`\n[${s.ticker}] ${s.sponsor}（${s.calendar.note ?? ''}）`)
    for (const t of (s.calendar.activeCalendar ?? []).slice(0, 8)) {
      console.log(`  ${t.catalystType.padEnd(14)} ${t.phase.padEnd(7)} ${t.status.padEnd(22)} ${t.primaryCompletionDate ?? '(无日期)'} ${(t.nctId ?? '').padEnd(12)} ${t.conditions.join('/').slice(0, 40)}`)
    }
    if ((s.calendar.next12m ?? []).length) {
      console.log(`  → 未来 12 月日历（${s.calendar.next12m.length} 条）：${s.calendar.next12m.slice(0, 6).map((t) => `${t.primaryCompletionDate} ${t.nctId}`).join('；')}`)
    }
  }
}
