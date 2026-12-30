#!/usr/bin/env node
// 短历史个股 EODHD 深回填补齐。
// 根因：建实体时的 90 日深回填未生效，bar 从 ~08-03 起逐日累积（每日 mergeBars
// 只加新 bar 不回补过去）。本脚本把存量短历史票一次性补到全历史（slice(-260) 截断，
// 90 日窗口口径不变）。
//
// 与 scripts/sync-market-data.mjs 的全量管线共用同一实现（market-sync.mjs 的
// syncHistoryBatch）：EODHD 主源 1 call/只拉上市以来全历史；EODHD 404 → 单票
// datapro fetchBarsDeep 90 日兜底；EODHD 网络错误 → 整批降级 datapro。失败进
// market-sync-failures.json 冷却、EODHD 无覆盖票标记 eodhd-no-coverage.json。
// 与 backfill-stock-history.mjs（datapro 分段深挖）的区别：EODHD 1 call 全历史
// 无需 15 日分段，成本从 ~6 calls/只降为 1 call/只（EODHD 包月不按量计费）。
//
// 直连 DB（不经 API）：与运行中 server（WAL）共存，只写 stock_market 旁路表。
// 预算制 + 幂等：mergeBars 按 date 去重合并，重复跑数据不变、不重复烧配额。
// 冷却护栏：真实失败（NOT_FOUND/无数据/超时等）冷却内不重试；budget-deferred 是
// 全量管线日预算的顺延记账（非失败），定向补齐（=顺延工作的执行）不跳过。
// 近期 IPO 护栏：EODHD 拉取成功但 merge 零增长（全历史本就 <60 根的次新股，如
// 668.HK 上市、688836.SS 上市）记入 server/eodhd-short-history.json
// 自动候选不再重选（防每次运行白烧 1 call；显式 --ticker= 定向仍可强制）。
//
// 用法：
//   node scripts/backfill-stock-history-eodhd.mjs                # dry-run：自动选出短历史票
//   node scripts/backfill-stock-history-eodhd.mjs --yes          # 执行（默认预算 60 次 EODHD call）
//   node scripts/backfill-stock-history-eodhd.mjs --yes --max-calls=120
//   node scripts/backfill-stock-history-eodhd.mjs --yes --ticker=DYL.AX,600519.SS  # 定向
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureSchemaExtras, readMarket } from '../server/shared/db/access.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { dataproStatus } from '../server/modules/collect/datapro.mjs'
import { eodhdStatus } from '../server/modules/collect/eodhd.mjs'
import {
  syncHistoryBatch, marketFailures, eodhdNoCoverageSet,
} from '../server/modules/collect/market-sync.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 近期 IPO 记档（成功但零增长 = 全历史本就短），自动候选跳过（模式同 eodhd-no-coverage.json）
const SHORT_HISTORY_FILE = join(__dirname, '..', 'server', 'eodhd-short-history.json')
function loadShortHistory() {
  try { return existsSync(SHORT_HISTORY_FILE) ? JSON.parse(readFileSync(SHORT_HISTORY_FILE, 'utf8')) : {} } catch { return {} }
}
function noteShortHistory(ticker) {
  const f = loadShortHistory()
  f[String(ticker).toUpperCase()] = { at: new Date().toISOString() }
  try { writeFileSync(SHORT_HISTORY_FILE, JSON.stringify(f, null, 2)) } catch { /* 写失败不阻断 */ }
}

const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  return m ? (Number(m.split('=')[1]) || dflt) : dflt
}
const MAX_CALLS = arg('max-calls', 60) // EODHD 1 只 = 1 call（datapro 兜底另计）
const TICKER_FILTER = [...new Set((process.argv.find((a) => a.startsWith('--ticker='))?.split('=')[1] ?? '')
  .split(',').map((t) => t.trim().toUpperCase()).filter(Boolean))]
// 短历史资格线：bars < 60 且 first_bar > （验证口径「≥60 根或 first_bar ≤ 06-01」的补集）
const MIN_BARS = 60
const FIRST_BAR_LATEST = '2026-06-01'

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
ensureSchemaExtras(db) // stock_market 等增量表自己确保存在（与 backfill-stock-history.mjs 同口径）

function historyOf(ticker) {
  const bars = readMarket(db, ticker, 'history', null)?.bars ?? []
  return { n: bars.length, first: bars[0]?.date ?? null, last: bars[bars.length - 1]?.date ?? null }
}

// ── 候选选择 ────────────────────────────────────────────────────────────────
const failures = marketFailures()
const noCoverage = eodhdNoCoverageSet()
const shortHistory = loadShortHistory()
const isActiveCooldown = (t) => {
  const f = failures[String(t).toUpperCase()]
  if (!f) return false
  if (Date.now() >= Number(f.cooldownUntil)) return false // 冷却已到期：可重试
  return !/budget-deferred/.test(f.reason) // budget-deferred = 顺延记账非失败，定向补齐不跳过
}
const tracked = db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL ORDER BY ticker`).all().map((r) => r.ticker)
const autoCandidates = tracked.filter((t) => {
  if (t.startsWith('SPOT-')) return false // 商品实体走 commodity_market
  if (noCoverage.has(t)) return false // EODHD 404 已实锤（datapro 兜底档），不重试
  if (shortHistory[t]) return false // 近期 IPO：全历史已满（成功但零增长记档）
  if (isActiveCooldown(t)) return false // 真实失败冷却中，不重试烧配额
  const { n, first } = historyOf(t)
  return n >= 1 && n < MIN_BARS && first != null && first > FIRST_BAR_LATEST
})
const chosen = TICKER_FILTER.length
  ? TICKER_FILTER.filter((t) => tracked.includes(t))
  : autoCandidates
const missing = TICKER_FILTER.filter((t) => !tracked.includes(t))
if (missing.length) console.log(`--ticker 中 ${missing.join(' ')} 不在 tracked 个股表，已忽略`)
const stocks = chosen.slice(0, MAX_CALLS).map((t) => ({ ticker: t }))
const deferred = chosen.slice(MAX_CALLS)

console.log(`${chosen.length} 只短历史候选${deferred.length ? `（预算 ${MAX_CALLS}，本轮 ${stocks.length} 只${deferred.length ? `，顺延 ${deferred.length} 只` : ''}）` : ''}`)
for (const s of stocks) {
  const { n, first } = historyOf(s.ticker)
  console.log(`  ${s.ticker}  bars=${n}  first=${first}`)
}
if (!yes) {
  console.log('dry-run（加 --yes 执行）')
  process.exit(0)
}
if (!stocks.length) { console.log('无待回填候选'); process.exit(0) }

// ── 执行（market-sync 同款分批：3 只/批）────────────────────────────────────
const dsBefore = dataproStatus()
const esBefore = eodhdStatus()
const before = new Map(stocks.map((s) => [s.ticker, historyOf(s.ticker)]))
let ok = 0, failed = 0, calls = 0
for (let i = 0; i < stocks.length; i += 3) {
  const batch = stocks.slice(i, i + 3)
  const r = await syncHistoryBatch(db, batch, { log: console.log })
  ok += r.ok
  failed += r.failed
  calls += r.calls
  if (r.quotaExhausted) { console.log('datapro 兜底配额用尽，剩余顺延（幂等）'); break }
}

// ── 对账输出 ────────────────────────────────────────────────────────────────
const dsAfter = dataproStatus()
const esAfter = eodhdStatus()
console.log('')
console.log('── 对账 ────────────────────────────────────────────────')
const failuresAfter = marketFailures() // 重读：包含本轮新增失败条目
for (const s of stocks) {
  const b = before.get(s.ticker)
  const a = historyOf(s.ticker)
  const pass = a.n >= MIN_BARS || (a.first != null && a.first <= FIRST_BAR_LATEST)
  if (a.n === b.n && !failuresAfter[s.ticker]) {
    noteShortHistory(s.ticker) // 成功但零增长 = 全历史本就短（近期 IPO），记档防白烧
    console.log(`  ${s.ticker}  ${String(b.n).padStart(3)}→${String(a.n).padStart(3)} 根  first ${b.first ?? '-'}→${a.first ?? '-'}  ✅（零增长=全历史已满，记入短历史档）`)
  } else {
    console.log(`  ${s.ticker}  ${String(b.n).padStart(3)}→${String(a.n).padStart(3)} 根  first ${b.first ?? '-'}→${a.first ?? '-'}  ${pass ? '✅' : '⚠ 未达验证口径'}`)
  }
}
console.log('')
console.log(`完成：成功 ${ok} / 失败 ${failed}（进失败清单冷却）；EODHD 消耗 ${calls} 次 call（今日 ${esBefore.callsToday}→${esAfter.callsToday}，日额度 ${esAfter.dailyCap}）`)
console.log(`datapro 兜底：今日 ${dsBefore.callsToday}→${dsAfter.callsToday} 次（日配额 ${dsAfter.dailyCap}）`)
