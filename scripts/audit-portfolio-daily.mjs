// 虚拟盘每日一致性巡检（只读）。
//
// 唯一事实源
// +
// 设计：**只读**（node:sqlite readOnly）+ 零 LLM + 零网络（只读 stock_market/指数旁路缓存）。
// 检查项（对账失败 → exit code = 失败项数）：
//   ① 逐笔价对账：entry/exit 落库价 vs 同日 bar 的 adjOpen/adjClose（容差 0.005）
//   ② 账户恒等式：快照 equity ≡ round2(cash + Σ shares×mark)（逐日重算）
//   ③ cash 双算（S1 探针）：逐日累加（Σ 动账）vs deriveCashFromTrades vs 快照 cash
//   ④ barDate-vs-markDate 滞后分布（>1 个交易日 → 报警）
//   ⑤ 账本-快照日期覆盖（轴缺日 / 快照缺日 / 周锚点唯一性）
//   ⑥ BENCH 折算对账：快照 equity vs round2(100000 × close/baselineOpen)
//   ⑦ 真实拍子抽检：最近 N 笔 entry 价 vs 原始 open / 复权 open
// 用法：
//   node scripts/audit-portfolio-daily.mjs                 # 全市场，stdout markdown
//   node scripts/audit-portfolio-daily.mjs --market=AX     # 单市场
//   node scripts/audit-portfolio-daily.mjs --out=path.md   # 另存文件
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import {
  PF_MARKETS, PF_BENCHMARK_SOURCES, accountIdsOf,
  deriveCashFromTrades, round2, roundPrice, useAdjustedOf, isoWeekOf, lastCompleteMarkBar,
} from '../server/modules/present/portfolio.mjs'
import { readMarket } from '../server/shared/db/access.mjs'

const DB_PATH = new URL('../server/blueline.sqlite', import.meta.url).pathname
const args = process.argv.slice(2)
const onlyMarket = (args.find((a) => a.startsWith('--market=')) ?? '').split('=')[1]?.toUpperCase() || null
const outPath = (args.find((a) => a.startsWith('--out=')) ?? '').slice('--out='.length) || null
const PRICE_TOL = 0.005
const MARK_LAG_ALERT = 1 // 快照 barDate − markDate > 1 个交易日 → 报警

const db = new DatabaseSync(DB_PATH, { readOnly: true })
const markets = PF_MARKETS.filter((m) => !onlyMarket || m === onlyMarket)
const lines = []
const failures = []
const out = (s = '') => lines.push(s)
const fail = (id, msg) => { failures.push(`${id} ${msg}`); out(`- ❌ **${id}** ${msg}`) }
const pass = (id, msg) => out(`- ✅ **${id}** ${msg}`)
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)
const barsOf = (ticker) => readMarket(db, ticker, 'history', null)?.bars ?? []
const adjOpenOfBar = (bars, b) => {
  if (!b || b.open == null) return NaN
  if (useAdjustedOf(bars) && b.adjustedClose != null && Number(b.close) > 0) return (Number(b.open) * Number(b.adjustedClose)) / Number(b.close)
  return Number(b.open)
}
const adjCloseOfBar = (bars, b) => {
  if (!b || b.close == null) return NaN
  return useAdjustedOf(bars) && b.adjustedClose != null ? Number(b.adjustedClose) : Number(b.close)
}
/** 引擎口径：bars 裁剪到 ≤ asOf（dayOutcome 的 dayBars 同款），口径判定与引擎逐字同源。 */
const barsUpTo = (ticker, asOf) => barsOf(ticker).filter((b) => String(b.date) <= String(asOf))

out(`# 虚拟盘一致性巡检（${new Date().toISOString().slice(0, 10)}，只读）`)
out()
out(`> 库：\`server/blueline.sqlite\`（readOnly，未写一字节）；市场：${markets.join(' / ')}；容差 0.005 / 金额 0.02`)
out()

for (const market of markets) {
  const accIds = accountIdsOf(market)
  const accRows = db.prepare(`SELECT account_id, initial_cash, start_date FROM pf_accounts WHERE account_id IN (?, ?, ?) ORDER BY account_id`).all(...accIds)
  const startDate = String(accRows.find((r) => r.account_id === `${market}-A`)?.start_date ?? '')
  const initByAcct = new Map(accRows.map((r) => [String(r.account_id), Number(r.initial_cash)]))
  const snapRows = db.prepare(`SELECT account_id, bar_date, equity, cash, positions_value, public FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?) ORDER BY account_id, bar_date`).all(...accIds)
  const trades = db.prepare(`SELECT * FROM pf_trades WHERE account_id IN (?, ?, ?)`).all(...accIds)
  const snapByAcct = new Map()
  for (const r of snapRows) {
    if (!snapByAcct.has(r.account_id)) snapByAcct.set(r.account_id, [])
    snapByAcct.get(r.account_id).push(r)
  }
  const src = PF_BENCHMARK_SOURCES[market]
  const bench = db.prepare(`SELECT bar_date, open, close FROM pf_benchmark_bars WHERE index_id=? AND bar_date >= ? ORDER BY bar_date`).all(src.indexId, startDate)
  const benchByDate = new Map(bench.map((r) => [String(r.bar_date), r]))
  const baselineOpen = bench.length ? Number(bench[0].open) : null
  const asOf = snapRows.length ? snapRows.map((r) => String(r.bar_date)).sort().at(-1) : null

  out(`## ${market}（asOf=${asOf ?? '—'}，账户 ${accIds.join(' / ')}，${trades.length} 笔）`)
  out()

  // ① 逐笔价对账（entry/exit vs 同日 bar 的 adjOpen/adjClose；容差 0.005）
  {
    const bad = []
    let checked = 0
    for (const t of trades) {
      const ticker = String(t.ticker)
      const bars = barsOf(ticker)
      const mk = (barDate, field, actual, label) => {
        if (!barDate || actual == null) return
        const bar = bars.find((b) => String(b.date) === String(barDate))
        if (!bar) { bad.push(`${ticker} ${label} bar ${barDate} 缺失（落库 ${actual}）`); return }
        // 引擎口径：以该 bar 日期为上限的序列判复权（dayOutcome 裁剪同源）
        const cut = bars.filter((b) => String(b.date) <= String(barDate))
        const exp = field === 'open' ? adjOpenOfBar(cut, bar) : adjCloseOfBar(cut, bar)
        checked += 1
        if (!Number.isFinite(exp) || Math.abs(exp - Number(actual)) > PRICE_TOL) {
          bad.push(`${ticker} ${label} bar=${barDate} 落库 ${actual} vs 复算 ${roundPrice(exp)}（Δ=${round2(Number(actual) - exp)}）`)
        }
      }
      mk(t.entry_bar_date, 'open', t.entry_price, 'entry')
      mk(t.exit_bar_date, 'close', t.exit_price, 'exit')
    }
    if (bad.length) fail('①', `逐笔价对账 ${bad.length}/${checked} 笔不符：\n  - ${bad.slice(0, 8).join('\n  - ')}${bad.length > 8 ? `\n  - …（共 ${bad.length}）` : ''}`)
    else pass('①', `逐笔价对账 ${checked} 个价点全部命中（容差 ${PRICE_TOL}）`)
  }

  // ② 账户恒等式 + ③ cash 双算（逐日）
  for (const accId of [`${market}-A`, `${market}-B`]) {
    const snaps = snapByAcct.get(accId) ?? []
    if (!snaps.length) { fail('②', `${accId} 无快照`); continue }
    const initial = initByAcct.get(accId)
    let eqBad = 0
    let cashBad = 0
    let worstEq = null
    let worstCash = null
    for (const s of snaps) {
      const D = String(s.bar_date)
      const openAt = trades.filter((t) => t.account_id === accId && t.entry_bar_date && String(t.entry_bar_date) <= D
        && (!t.exit_bar_date || String(t.exit_bar_date) > D))
      let pv = 0
      for (const t of openAt) {
        const bars = barsUpTo(String(t.ticker), D)
        const mark = lastCompleteMarkBar(bars, D)
        const px = mark ? mark.price : Number(t.entry_price)
        if (Number.isFinite(px) && px > 0) pv += Number(t.shares ?? 0) * px
      }
      const eqExp = s.cash != null ? round2(Number(s.cash) + pv) : null
      if (eqExp != null && Math.abs(eqExp - Number(s.equity)) > 0.02) {
        eqBad += 1
        if (!worstEq) worstEq = `${D}: 快照 ${s.equity} vs 复算 ${eqExp}（Δ=${round2(Number(s.equity) - eqExp)}）`
      }
      // 逐日累加（含平仓本金回流——入场 −invested、平仓 +(invested+pnl)）：
      //   cash(D) = initial − Σ_{entry≤D} invested + Σ_{exit≤D} (invested + pnl)
      // 终态化简即 S1 式（initial − Σopen invested + Σclosed pnl）；逐日口径必须带回流本金，
      // 否则中间日会漏计「已平仓本金」（巡检自检修正）。
      let cash = initial
      for (const t of trades) {
        if (t.account_id !== accId) continue
        if (t.entry_bar_date && String(t.entry_bar_date) <= D) cash -= Number.isFinite(Number(t.invested)) ? Number(t.invested) : 0
        if (t.exit_bar_date && String(t.exit_bar_date) <= D) {
          cash += (Number.isFinite(Number(t.invested)) ? Number(t.invested) : 0)
            + (Number.isFinite(Number(t.pnl)) ? Number(t.pnl) : 0)
        }
      }
      if (s.cash != null && Math.abs(round2(cash) - Number(s.cash)) > 0.02) {
        cashBad += 1
        if (!worstCash) worstCash = `${D}: 快照 ${s.cash} vs 逐日累加 ${round2(cash)}（Δ=${round2(Number(s.cash) - cash)}）`
      }
    }
    if (eqBad) fail('②', `${accId} equity 恒等式不符 ${eqBad}/${snaps.length} 日（首个：${worstEq}）`)
    else pass('②', `${accId} equity ≡ cash + Σ shares×mark（${snaps.length} 日全过）`)
    if (cashBad) fail('③', `${accId} cash 双算不符 ${cashBad}/${snaps.length} 日（首个：${worstCash}）`)
    else {
      // 终值对拍：deriveCashFromTrades vs 末快照
      const derived = round2(deriveCashFromTrades(initial, trades, accId))
      const lastCash = Number(snaps.at(-1).cash)
      if (Math.abs(derived - lastCash) > 0.02) fail('③', `${accId} 推导现金 ${derived} ≠ 末快照 ${lastCash}（Δ=${round2(derived - lastCash)}）`)
      else pass('③', `${accId} cash 双算全过（逐日累加 ≡ 推导 ≡ 快照，末值 ${derived}）`)
    }
  }

  // ④ barDate-vs-markDate 滞后分布
  {
    const lags = []
    for (const accId of [`${market}-A`, `${market}-B`]) {
      const snaps = snapByAcct.get(accId) ?? []
      for (const s of snaps) {
        const D = String(s.bar_date)
        const openAt = trades.filter((t) => t.account_id === accId && t.entry_bar_date && String(t.entry_bar_date) <= D
          && (!t.exit_bar_date || String(t.exit_bar_date) > D))
        let markDate = null
        for (const t of openAt) {
          const m = lastCompleteMarkBar(barsUpTo(String(t.ticker), D), D)
          if (m && (!markDate || m.date > markDate)) markDate = m.date
        }
        if (markDate) lags.push({ accId, D, markDate, lag: daysBetween(markDate, D) })
      }
    }
    const over = lags.filter((l) => l.lag > MARK_LAG_ALERT)
    const dist = new Map()
    for (const l of lags) dist.set(l.lag, (dist.get(l.lag) ?? 0) + 1)
    const distStr = [...dist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}日:${v}`).join(' / ')
    if (over.length) fail('④', `mark 滞后 > ${MARK_LAG_ALERT} 日 ${over.length} 处：${over.slice(0, 5).map((l) => `${l.accId}@${l.D} mark=${l.markDate}`).join('，')}`)
    else pass('④', `mark 滞后分布（自然日）${distStr || '—'}，无 >${MARK_LAG_ALERT} 日报警`)
  }

  // ⑤ 日期覆盖 + 周锚点唯一性
  {
    const axis = bench.map((r) => String(r.bar_date))
    const axisInWin = axis.filter((d) => d >= startDate && (!asOf || d <= asOf))
    const problems = []
    for (const accId of accIds) {
      const snaps = snapByAcct.get(accId) ?? []
      const dates = new Set(snaps.map((r) => String(r.bar_date)))
      const missing = axisInWin.filter((d) => !dates.has(d))
      const extra = [...dates].filter((d) => !axisInWin.includes(d))
      if (missing.length) problems.push(`${accId} 缺 ${missing.length} 日（${missing.slice(0, 4).join(',')}）`)
      if (extra.length) problems.push(`${accId} 多 ${extra.length} 日（${extra.slice(0, 4).join(',')}）`)
    }
    // 周锚点唯一性：每账户每 ISO 周至多一行 public=1，且该行 = 当周最后快照日
    for (const accId of accIds) {
      const snaps = snapByAcct.get(accId) ?? []
      const byWeek = new Map()
      for (const r of snaps) {
        const wk = isoWeekOf(String(r.bar_date))
        if (!byWeek.has(wk)) byWeek.set(wk, [])
        byWeek.get(wk).push(r)
      }
      for (const [wk, rows] of byWeek) {
        const pubs = rows.filter((r) => Number(r.public) === 1)
        const last = rows.map((r) => String(r.bar_date)).sort().at(-1)
        if (pubs.length !== 1) problems.push(`${accId} ${wk} public=1 行数 ${pubs.length}（应 1）`)
        else if (String(pubs[0].bar_date) !== last) problems.push(`${accId} ${wk} public=1 非当周最后日（${pubs[0].bar_date}≠${last}）`)
      }
    }
    if (problems.length) fail('⑤', `日期覆盖/周锚点：\n  - ${problems.slice(0, 8).join('\n  - ')}`)
    else pass('⑤', `轴 ${axisInWin.length} 日三账户全覆盖、周锚点唯一且落在当周最后日`)
  }

  // ⑥ BENCH 折算对账
  {
    const snaps = snapByAcct.get(`${market}-BENCH`) ?? []
    const bad = []
    for (const s of snaps) {
      const b = benchByDate.get(String(s.bar_date))
      if (!b || !Number.isFinite(baselineOpen) || baselineOpen <= 0) { bad.push(`${s.bar_date} 无基准 bar`); continue }
      const exp = round2((100000 * Number(b.close)) / baselineOpen)
      if (Math.abs(exp - Number(s.equity)) > 0.02) bad.push(`${s.bar_date} 快照 ${s.equity} vs 折算 ${exp}`)
    }
    if (bad.length) fail('⑥', `BENCH 折算不符 ${bad.length} 日：${bad.slice(0, 5).join('，')}`)
    else pass('⑥', `BENCH 折算 ${snaps.length} 日全部命中（baselineOpen=${baselineOpen} @ ${bench[0]?.bar_date}）`)
  }

  // ⑦ 真实拍子抽检（最近 3 笔有入场价的交易：落库 entry_price vs 原始 open / 复权 open）
  {
    const recent = trades.filter((t) => t.entry_price != null).sort((a, b) => String(b.entry_bar_date).localeCompare(String(a.entry_bar_date))).slice(0, 3)
    if (!recent.length) out('- ⏭ **⑦** 无成交样本（跳过）')
    else {
      const rows = recent.map((t) => {
        const bars = barsUpTo(String(t.ticker), String(t.entry_bar_date))
        const bar = bars.find((b) => String(b.date) === String(t.entry_bar_date))
        const rawOpen = bar ? Number(bar.open) : null
        const adjOpen = bar ? roundPrice(adjOpenOfBar(bars, bar)) : null
        return `${t.ticker}@${t.entry_bar_date} 落库=${t.entry_price} rawOpen=${rawOpen} adjOpen=${adjOpen}`
      })
      pass('⑦', `真实拍子抽检：${rows.join('；')}`)
    }
  }
  out()
}

out(`**结论**：${failures.length === 0 ? '全部对账通过' : `${failures.length} 项失败`}`)
const report = `${lines.join('\n')}\n`
console.log(report)
if (outPath) { writeFileSync(outPath, report); console.log(`[audit] 报表已写入 ${outPath}`) }
process.exit(Math.min(failures.length, 250))
