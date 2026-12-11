// 虚拟盘确定性重放。
//
// 唯一事实源
// 语义：从观察期起点按当前库真实 bar 逐日重放。
// 语义：把 pf_trades / pf_equity_snapshots 从观察期起点清空，用**当前库的真实 bar**（stock_market
//   日频 + pf_benchmark_bars 指数）按天重放记账引擎（零 LLM、零网络——fetchBenchmark:false），
//   得到与生产同口径的账本。逐日 tick（而非一次到今）是为了复现 S3 新鲜度窗口的**当日**播种节奏。
//
// 确定性：纯函数 + 固定输入 → 同参数两次重放应逐字节一致（本脚本 --verify-twice 自证）。
//   · 时戳字段（created_at/updated_at/entry_time/exit_time）不参与决策，比对时剔除；
//   · opts.now = 收盘确认闸的「现在」时刻（默认 = 真实墙钟 → 未收盘日不推进，见 portfolio.mjs S4）。
//   · 信号面加 F1 上界（t0 ≤ asOfDate）——重放时库里已有「未来」信号，必须显式排除。
//
// 用法：
//   node scripts/replay-virtual-portfolio.mjs                       # dry-run：只报告将做什么
//   node scripts/replay-virtual-portfolio.mjs --yes                 # 执行（必须已停本地 server）
// node scripts/replay-virtual-portfolio.mjs --yes --from=--to=
//   node scripts/replay-virtual-portfolio.mjs --yes --preview-eod    # 追加 EOD 预演（副本库，不写主库）
//   node scripts/replay-virtual-portfolio.mjs --yes --verify-twice   # 双跑对拍（副本库）
// 参数：--now=ISO 固定「现在」（默认真实时刻）；--preview-eod 用当日 23:59 HKT 在副本上预演
//       「若引擎在收盘后跑」的结果（只打印，不落主库）。
import { DatabaseSync } from 'node:sqlite'
import { existsSync, unlinkSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import {
  runPortfolioTick, hktDate, addDays, round2, accountIdsOf, PF_MARKETS,
} from '../server/modules/present/portfolio.mjs'

const args = process.argv.slice(2)
const arg = (k, d = null) => { const a = args.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d }
const DB_PATH = arg('db') ? String(arg('db')) : new URL('../server/blueline.sqlite', import.meta.url).pathname
const YES = args.includes('--yes')
const PREVIEW_EOD = args.includes('--preview-eod')
const VERIFY_TWICE = args.includes('--verify-twice')
const FORCE = args.includes('--force') // 跳过 8787 停服守卫（仅用于副本库演练）
const NOW = arg('now') ? new Date(arg('now')) : new Date()

/** 8787 是否仍被监听（停服守卫——写库前置）。 */
function portBusy(port = 8787) {
  return new Promise((resolve) => {
    const s = createConnection({ port, host: '127.0.0.1' })
    const done = (v) => { try { s.destroy() } catch { /* noop */ } resolve(v) }
    s.setTimeout(800)
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
  })
}

/** 账本快照（确定性比对用：固定键序 + 剔除挥发性时戳；保留全精度数值）。 */
function ledgerDigest(db) {
  const canon = (v) => {
    if (Array.isArray(v)) return v.map(canon)
    if (v && typeof v === 'object') {
      const o = {}
      for (const k of Object.keys(v).sort()) {
        if (['created_at', 'updated_at', 'entry_time', 'exit_time', 'fetched_at'].includes(k)) continue
        o[k] = canon(v[k])
      }
      return o
    }
    return v
  }
  const trades = db.prepare(`SELECT * FROM pf_trades ORDER BY trade_id`).all()
  const snaps = db.prepare(`SELECT * FROM pf_equity_snapshots ORDER BY account_id, bar_date`).all()
  return JSON.stringify(canon({ trades, snaps }))
}

function dumpLedger(db, label) {
  console.log(`\n── ${label} ──`)
  for (const market of PF_MARKETS) {
    for (const accId of [`${market}-A`, `${market}-B`, `${market}-BENCH`]) {
      const rows = db.prepare(`SELECT bar_date, equity, cash, positions_value, public FROM pf_equity_snapshots WHERE account_id=? ORDER BY bar_date`).all(accId)
      if (!rows.length) continue
      const last = rows.at(-1)
      console.log(`${accId}: ${rows.length} 日（${rows[0].bar_date}→${last.bar_date}）| 末值 equity=${last.equity} cash=${last.cash} pv=${last.positions_value} | public=1: ${rows.filter((r) => Number(r.public) === 1).map((r) => r.bar_date).join(',')}`)
    }
  }
  for (const market of PF_MARKETS) {
    const st = db.prepare(`SELECT status, COUNT(*) n FROM pf_trades WHERE account_id IN (?,?,?) GROUP BY status ORDER BY status`).all(...accountIdsOf(market))
    if (st.length) console.log(`${market} 账本：${st.map((r) => `${r.status}=${r.n}`).join(' ')}`)
  }
}

const busy = FORCE ? false : await portBusy()
if (busy) {
  console.error(`[replay] 端口 8787 仍被监听——写库前必须停服（kill keepalive + node server/index.mjs）。已中止。`)
  process.exit(2)
}
if (!existsSync(DB_PATH)) { console.error(`[replay] 库不存在：${DB_PATH}`); process.exit(2) }

const db = new DatabaseSync(DB_PATH)
db.exec('PRAGMA busy_timeout=15000;')

// 窗口 = 观察期起点（该库最早快照/账本日）→ 今天（HKT）
const firstSnap = db.prepare(`SELECT MIN(bar_date) m FROM pf_equity_snapshots`).get()?.m
const firstTrade = db.prepare(`SELECT MIN(created_at) m FROM pf_trades`).get()?.m
const FROM = arg('from') ?? (firstSnap ? String(firstSnap) : hktDate(firstTrade) ?? '2026-09-04')
const TO = arg('to') ?? hktDate(new Date().toISOString())
if (FROM > TO) { console.error(`[replay] --from(${FROM}) > --to(${TO})`); process.exit(2) }

const before = {
  trades: Number(db.prepare(`SELECT COUNT(*) n FROM pf_trades`).get().n),
  snaps: Number(db.prepare(`SELECT COUNT(*) n FROM pf_equity_snapshots`).get().n),
  minSnap: firstSnap ?? null,
}
console.log(`[replay] 库=${DB_PATH}`)
console.log(`[replay] 窗口 ${FROM} → ${TO}；now=${NOW.toISOString()}（收盘闸基准）；现状 trades=${before.trades} snaps=${before.snaps}（最早 ${before.minSnap}）`)
if (!YES) {
  console.log('[replay] dry-run（未写库）。加 --yes 执行：DELETE pf_trades/pf_equity_snapshots 后逐日重放。')
  process.exit(0)
}

// 备份（VACUUM INTO = 一致性快照，含 WAL 内容）
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const backupPath = `${DB_PATH}.pre-replay-${stamp}`
db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`)
console.log(`[replay] 备份 → ${backupPath}（${(statSync(backupPath).size / 1e6).toFixed(1)} MB）`)

/** 逐日重放（web 进程内的真实调用路径：runPortfolioTick → advanceMarket）。 */
function replayAll(handle, { now, from, to, quiet = false }) {
  const days = []
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d)
  for (const d of days) {
    const r = runPortfolioTick(handle, `${d}T23:59:59+08:00`, { fetchBenchmark: false, now })
    if (!quiet && (r.advanced || Object.values(r.perMarket ?? {}).some((m) => m?.gatedOut))) {
      const detail = Object.entries(r.perMarket ?? {}).map(([m, x]) => `${m}:${x?.advanced ?? 0}${x?.gatedOut ? `(闸${x.gatedOut})` : ''}`).join(' ')
      console.log(`  ${d} → 推进 ${r.advanced} 日 [${detail}]`)
    }
  }
}

db.exec('BEGIN IMMEDIATE')
db.exec(`DELETE FROM pf_trades`)
db.exec(`DELETE FROM pf_equity_snapshots`)
db.exec('COMMIT')
console.log(`[replay] 已清空 pf_trades / pf_equity_snapshots（仅此两表）`)

const t0 = Date.now()
replayAll(db, { now: NOW, from: FROM, to: TO })
console.log(`[replay] 重放完成（${((Date.now() - t0) / 1000).toFixed(1)}s）`)
dumpLedger(db, '重放结果')

// 关键断言（幻影/口径回归）
const checks = []
const assert = (name, cond, detail = '') => { checks.push({ name, cond, detail }); console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${detail && !cond ? ` — ${detail}` : ''}`) }
console.log('\n── 重放断言 ──')
// 1) 无「未来日」快照（S4 闸）：所有 bar_date ≤ 各市场已收盘确认日
for (const market of PF_MARKETS) {
  const maxD = db.prepare(`SELECT MAX(bar_date) m FROM pf_equity_snapshots WHERE account_id IN (?,?,?)`).get(...accountIdsOf(market))?.m
  if (!maxD) continue
  const { isMarketClosedOn } = await import('../server/modules/collect/market-cache.mjs')
  assert(`S4 闸：${market} 末快照日 ${maxD} 已收盘确认`, isMarketClosedOn(market, String(maxD), NOW) !== false)
}
// 2) cash 推导 ≡ 末快照（S1）
{
  const { deriveCashFromTrades } = await import('../server/modules/present/portfolio.mjs')
  for (const market of PF_MARKETS) {
    for (const accId of [`${market}-A`, `${market}-B`]) {
      const init = Number(db.prepare(`SELECT initial_cash c FROM pf_accounts WHERE account_id=?`).get(accId)?.c ?? 0)
      const trades = db.prepare(`SELECT account_id, status, invested, pnl FROM pf_trades WHERE account_id=?`).all(accId)
      const lastCash = db.prepare(`SELECT cash c FROM pf_equity_snapshots WHERE account_id=? ORDER BY bar_date DESC LIMIT 1`).get(accId)?.c
      if (lastCash == null) continue
      const derived = round2(deriveCashFromTrades(init, trades, accId))
      assert(`S1：${accId} 推导现金 ${derived} ≡ 末快照 ${lastCash}`, Math.abs(derived - Number(lastCash)) <= 0.02, `Δ=${round2(derived - Number(lastCash))}`)
    }
  }
}
// 3) 无「入场 bar 日期 == 信号日」的 A 档同日锚（R3）
{
  const rows = db.prepare(`SELECT trade_id, account_id, ticker, signal_at, entry_bar_date FROM pf_trades WHERE entry_bar_date IS NOT NULL AND account_id LIKE '%-A'`).all()
  const bad = rows.filter((r) => hktDate(String(r.signal_at)) && String(r.entry_bar_date) <= hktDate(String(r.signal_at)))
  assert(`R3：A 档无同日锚成交（${rows.length} 笔）`, bad.length === 0, bad.slice(0, 5).map((r) => `${r.ticker} sig=${hktDate(r.signal_at)} entry=${r.entry_bar_date}`).join('，'))
}
// 4) 无 R1 幻影：末快照 equity 与「推导现金 + 持仓市值」一致（② 恒等式简版）
{
  const { lastCompleteMarkBar } = await import('../server/modules/present/portfolio.mjs')
  for (const market of PF_MARKETS) {
    for (const accId of [`${market}-A`, `${market}-B`]) {
      const last = db.prepare(`SELECT bar_date, equity, cash FROM pf_equity_snapshots WHERE account_id=? ORDER BY bar_date DESC LIMIT 1`).get(accId)
      if (!last?.cash) continue
      let pv = 0
      for (const t of db.prepare(`SELECT ticker, shares, entry_price, entry_bar_date, exit_bar_date FROM pf_trades WHERE account_id=? AND status='open'`).all(accId)) {
        const bars = (db.prepare(`SELECT payload FROM stock_market WHERE ticker=? AND kind='history'`).get(String(t.ticker))?.payload ? JSON.parse(db.prepare(`SELECT payload FROM stock_market WHERE ticker=? AND kind='history'`).get(String(t.ticker)).payload).bars : []) ?? []
        const m = lastCompleteMarkBar(bars, String(last.bar_date))
        pv += Number(t.shares ?? 0) * (m ? m.price : Number(t.entry_price))
      }
      const exp = round2(Number(last.cash) + pv)
      assert(`C-2：${accId} 末快照 equity ${last.equity} ≡ cash+pv ${exp}`, Math.abs(exp - Number(last.equity)) <= 0.02, `Δ=${round2(Number(last.equity) - exp)}`)
    }
  }
}

// 双跑对拍（副本库；确定性自证）
if (VERIFY_TWICE) {
  const copyPath = `${DB_PATH}.verify-${stamp}`
  const src = new DatabaseSync(backupPath, { readOnly: true })
  src.exec(`VACUUM INTO '${copyPath.replace(/'/g, "''")}'`)
  src.close()
  const copy = new DatabaseSync(copyPath)
  copy.exec('PRAGMA busy_timeout=15000;')
  copy.exec('BEGIN IMMEDIATE'); copy.exec('DELETE FROM pf_trades'); copy.exec('DELETE FROM pf_equity_snapshots'); copy.exec('COMMIT')
  replayAll(copy, { now: NOW, from: FROM, to: TO, quiet: true })
  const a = ledgerDigest(db)
  const b = ledgerDigest(copy)
  assert('F3：双跑重放逐字节一致（副本库 diff=0）', a === b, a === b ? '' : `长度 ${a.length} vs ${b.length}`)
  copy.close()
  unlinkSync(copyPath)
}

// EOD 预演（副本库）：now = 窗口末日 23:59 HKT —— 「若引擎在收盘后跑」的结果，只打印不落主库
if (PREVIEW_EOD) {
  const copyPath = `${DB_PATH}.eod-preview-${stamp}`
  const src = new DatabaseSync(backupPath, { readOnly: true })
  src.exec(`VACUUM INTO '${copyPath.replace(/'/g, "''")}'`)
  src.close()
  const copy = new DatabaseSync(copyPath)
  copy.exec('PRAGMA busy_timeout=15000;')
  copy.exec('BEGIN IMMEDIATE'); copy.exec('DELETE FROM pf_trades'); copy.exec('DELETE FROM pf_equity_snapshots'); copy.exec('COMMIT')
  const eodNow = new Date(`${TO}T23:59:59+08:00`)
  replayAll(copy, { now: eodNow, from: FROM, to: TO, quiet: true })
  dumpLedger(copy, `EOD 预演（now=${eodNow.toISOString()}，副本库，不落主库）`)
  copy.close()
  unlinkSync(copyPath)
}

const failed = checks.filter((c) => !c.cond).length
console.log(`\n[replay] 断言 ${checks.length - failed}/${checks.length} 通过；备份留存 ${backupPath}`)
process.exit(failed ? 1 : 0)
