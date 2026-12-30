#!/usr/bin/env node
// 个股历史行情深挖回填：datapro 引擎单次只回最近 ~11 根 bar，90 日走势图需要分段拼接。
// cron 每天自动累积新 bar（mergeBars），本脚本负责一次性把"存量历史"补深到 --days。
// 配额预算制：默认每次运行最多 240 次 call，跨天多跑几次直到全部补满。
// 幂等：段内覆盖率达标（缺 < MIN_MISSING 个交易日）自动跳过；拉了也补不上的段
// （退市/停牌/长假期）连续 2 次无增长后 7 天内跳过，不重复烧配额。
//
// 用法
// node scripts/backfill-stock-history.mjs # dry-run 看缺多少
// node scripts/backfill-stock-history.mjs --yes # 执行（默认预算 240 次）
//   node scripts/backfill-stock-history.mjs --yes --days=90 --max-calls=120
// node scripts/backfill-stock-history.mjs --yes --ticker=002594.SZ # 定向回填单只
// node scripts/backfill-stock-history.mjs --yes --ticker=002594.SZ,600519.SS # 多只逗号分隔
import { DatabaseSync } from 'node:sqlite'
import { fetchBarsRange, mergeBars } from '../server/modules/collect/datapro.mjs'
import { ensureSchemaExtras, readMarket, writeMarket } from '../server/shared/db/access.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  return m ? Number(m.split('=')[1]) : dflt
}
const DAYS = arg('days', 90)
const MAX_CALLS = arg('max-calls', 240)
// ticker= 定向过滤（逗号分隔多只，去重+去空白）；不传 = 全量 tracked 行为不变
const TICKER_FILTER = [...new Set((process.argv.find((a) => a.startsWith('--ticker='))?.split('=')[1] ?? '')
  .split(',').map((t) => t.trim().toUpperCase()).filter(Boolean))]
const CHUNK_DAYS = 15 // 引擎单次返回窗口尾部 ~11 交易日 ≈ 15 自然日
const MIN_MISSING = 3 // 段内缺 ≥3 个交易日才算缺段（容忍单日节假日与窗口边缘误差）

// ── 缺段判断：段内覆盖率（治本，修「跨段边界缝隙洞」）────────────────────
// 老逻辑「段内有任意一根 bar 即跳过」漏掉跨段边界的洞：RIO.AX 的 06-19→07-02
// 缺口——06-03~06-18 段尾有 4 根、07-03~07-18 段头有 1 根，中间洞永远漏网。
// 改为：枚举段内工作日（周一~周五），缺 ≥ MIN_MISSING 个交易日的 bar 即视为缺段重拉。
// 单日节假日只缺 1-2 个工作日不会误判；多日闭市/退市/停牌等「拉了也补不上」的段
// 由下方失败护栏（history-meta）收敛，保幂等。
function missingTradingDays(bars, fromStr, toStr) {
  const have = new Set()
  for (const b of bars) if (b.date >= fromStr && b.date <= toStr) have.add(b.date)
  const d = new Date(`${fromStr}T00:00:00Z`)
  const end = new Date(`${toStr}T00:00:00Z`)
  let missing = 0
  for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay()
    if (dow === 0 || dow === 6) continue // 周末不开市，不算缺
    if (!have.has(d.toISOString().slice(0, 10))) missing++
  }
  return missing
}

// 失败护栏：借 stock_market 旁路表存每个 (ticker,段) 的失败计数——
// 段拉取后 bar 无增长记一次失败，连续 META_MAX_ATTEMPTS 次后在 META_COOLDOWN_MS
// 内跳过该段（退市/停牌/长闭市不会每跑必拉、重复烧配额），冷却到期再试。
const META_KIND = 'history-meta'
const META_COOLDOWN_MS = 7 * 24 * 3600_000
const META_MAX_ATTEMPTS = 2

function readMeta(db, ticker) {
  return readMarket(db, ticker, META_KIND, null) ?? {}
}
function metaShouldSkip(db, ticker, fromStr) {
  const f = readMeta(db, ticker).failures?.[fromStr]
  return !!f && f.attempts >= META_MAX_ATTEMPTS && Date.now() - f.lastMs < META_COOLDOWN_MS
}
function metaNoteFailure(db, ticker, fromStr) {
  const meta = readMeta(db, ticker)
  const f = meta.failures?.[fromStr] ?? { attempts: 0, lastMs: 0 }
  f.attempts += 1
  f.lastMs = Date.now()
  writeMarket(db, ticker, META_KIND, { ...meta, failures: { ...(meta.failures ?? {}), [fromStr]: f } })
}
function metaClearFailure(db, ticker, fromStr) {
  const meta = readMeta(db, ticker)
  if (!meta.failures?.[fromStr]) return
  const failures = { ...meta.failures }
  delete failures[fromStr]
  writeMarket(db, ticker, META_KIND, { ...meta, failures })
}

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// 脚本直连 DB（不走 openDb），stock_market 等增量表要自己确保存在——
// 否则对一个从未被新版服务端打开过的库会报 no such table:stock_market
ensureSchemaExtras(db)

const tickerWhere = TICKER_FILTER.length ? `AND ticker IN (${TICKER_FILTER.map(() => '?').join(',')})` : ''
const stocks = db.prepare(`
  SELECT ticker, name, name_zh, metadata FROM entities
  WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL ${tickerWhere}
  ORDER BY featured DESC, ticker`).all(...TICKER_FILTER)
  .map((r) => {
    let code = null
    try { code = JSON.parse(r.metadata ?? '{}')?.datapro?.code ?? null } catch { /* ignore */ }
    return { ticker: r.ticker, name: r.name_zh ?? r.name ?? undefined, code: code ?? undefined }
  })
if (TICKER_FILTER.length) {
  const found = new Set(stocks.map((s) => s.ticker))
  const missing = TICKER_FILTER.filter((t) => !found.has(t))
  if (missing.length) console.log(`--ticker 中 ${missing.join(' ')} 不在 tracked 个股表（未建实体或未 tracked），已忽略`)
}

// 预读存量历史（避免段循环里每只股票重复 parse 全量 bars）
const stockBars = new Map(stocks.map((s) => [s.ticker, readMarket(db, s.ticker, 'history', null)?.bars ?? []]))

// 计算每只股票缺哪些 15 日段（段内工作日覆盖率缺 ≥ MIN_MISSING 个交易日即算缺）
const segments = Math.max(1, Math.ceil(DAYS / CHUNK_DAYS))
const work = [] // { from,to,fromStr,toStr,stocks[] }
for (let i = segments - 1; i >= 0; i--) {
  const to = new Date(Date.now() - i * CHUNK_DAYS * 24 * 3600_000)
  const from = new Date(Date.now() - (i + 1) * CHUNK_DAYS * 24 * 3600_000)
  const fromStr = from.toISOString().slice(0, 10)
  const toStr = to.toISOString().slice(0, 10)
  const need = stocks.filter((s) => {
    if (metaShouldSkip(db, s.ticker, fromStr)) return false
    return missingTradingDays(stockBars.get(s.ticker), fromStr, toStr) >= MIN_MISSING
  })
  if (need.length) work.push({ from, to, fromStr, toStr, stocks: need })
}

const neededCalls = work.reduce((n, w) => n + Math.ceil(w.stocks.length / 3), 0)
console.log(`${stocks.length} 只 tracked 个股，目标 ${DAYS} 天：缺 ${work.length} 个时间段，约需 ${neededCalls} 次 call（本次预算 ${MAX_CALLS}）`)
if (!yes) {
  for (const w of work) {
    const names = w.stocks.length <= 10
      ? w.stocks.map((s) => s.ticker).join(' ')
      : `${w.stocks.slice(0, 10).map((s) => s.ticker).join(' ')} 等 ${w.stocks.length} 只`
    console.log(`  段 ${w.fromStr} → ${w.toStr}：缺 ${w.stocks.length} 只（${names}）`)
  }
}

let calls = 0, filled = 0
outer: for (const w of work) {
  const segCalls = Math.ceil(w.stocks.length / 3)
  if (calls + segCalls > MAX_CALLS) { console.log('预算用完，剩余下次再跑（幂等）'); break outer }
  calls += segCalls
  if (!yes) continue
  // 段内全部标的一次交出，batched 内部 3 只/批 × 10 并发（总 call 数不变，墙钟 ~10x）
  const part = await fetchBarsRange(w.stocks, w.from, w.to, { concurrency: 10, purpose: 'script' })
  // 配额熔断：整段都是配额错误就别再空转了
  const errs = w.stocks.map((s) => part.get(s.ticker)?.error).filter(Boolean)
  if (errs.length === w.stocks.length && errs.some((e) => /配额/.test(e))) {
    console.log('datapro 日配额已用尽，中止（明天接着跑，幂等）')
    break outer
  }
  const got = []
  for (const s of w.stocks) {
    const d = part.get(s.ticker)
    const before = stockBars.get(s.ticker)
    if (!d?.bars?.length) { metaNoteFailure(db, s.ticker, w.fromStr); continue }
    const full = mergeBars(before, d.bars)
    if (full.length === before.length) { metaNoteFailure(db, s.ticker, w.fromStr); continue } // 拉回的都在存量里（闭市等），记失败待冷却
    const merged = full.slice(-260)
    writeMarket(db, s.ticker, 'history', { bars: merged })
    stockBars.set(s.ticker, merged)
    metaClearFailure(db, s.ticker, w.fromStr)
    filled++
    got.push(s.ticker)
  }
  console.log(`  ${w.from.toISOString().slice(0, 10)} 段：合并 ${got.length}/${w.stocks.length}${got.length < w.stocks.length ? `（无数据：${errs[0] ?? '引擎未返回'} 等）` : ''}`)
}
console.log(yes ? `已写入：${filled} 只/段，消耗 ${calls} 次 call` : `dry-run（加 --yes 执行）`)
