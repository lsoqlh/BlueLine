// 虚拟盘「多日重跑 cash 推导」回归测试
// 根因：advanceMarket 曾以 cash=initial_cash 初始化 ledger——多日重跑（cursor 非空）时 trades 已含
//   历史动账，重置会把已扣的 open 投入重复计入（快照 cash=100000、equity 重复计数）。
// 修复：deriveCashFromTrades（open 扣 invested、closed 回 invested+pnl、waiting/expired/skipped 零动账）。
// 场景：首日入场、次日无操作 → 断言次日 cash 仍 = initial − invested（而非初始值）。
// 用法：node scripts/test-portfolio-cash-derive.mjs
import { deriveCashFromTrades, dayOutcome, round2, buildPendingOps, lastCompleteMarkBar, belowMinSleeveCash } from '../server/modules/present/portfolio.mjs'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures += 1; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

console.log('── 1. deriveCashFromTrades 纯函数单元 ──')
const initial = 100000
// 首日入场后的账本（status=open）：invested 19992.3
const day1Trades = new Map([
  ['t1', { trade_id: 't1', account_id: 'AX-A', ticker: 'ABC.AX', status: 'open', invested: 19992.3, pnl: null }],
])
check('open 首日：cash = initial − invested', round2(deriveCashFromTrades(initial, day1Trades, 'AX-A')) === 80007.7,
  `got ${deriveCashFromTrades(initial, day1Trades, 'AX-A')}`)
check('他账户不受影响（AX-B 零动账 = initial）', round2(deriveCashFromTrades(initial, day1Trades, 'AX-B')) === 100000)
// closed 回款 + waiting/expired/skipped 零动账
const mixedTrades = new Map([
  ['t1', { trade_id: 't1', account_id: 'AX-A', ticker: 'A', status: 'open', invested: 19992.3, pnl: null }],
  ['t2', { trade_id: 't2', account_id: 'AX-A', ticker: 'B', status: 'closed', invested: 7500, pnl: 300 }],
  ['t3', { trade_id: 't3', account_id: 'AX-A', ticker: 'C', status: 'waiting', invested: null, pnl: null }],
  ['t4', { trade_id: 't4', account_id: 'AX-A', ticker: 'D', status: 'expired', invested: 9999, pnl: null }],
  ['t5', { trade_id: 't5', account_id: 'AX-A', ticker: 'E', status: 'skipped', invested: 9999, pnl: null }],
])
// S1 公式更正：closed 只回 pnl（原式 + (invested+pnl) 多计已平仓本金 Σclosed invested）
check('混合：open 扣 invested + closed 只回 pnl（300）+ 其余零动账 = 80307.7',
  round2(deriveCashFromTrades(initial, mixedTrades, 'AX-A')) === 80307.7,
  `got ${deriveCashFromTrades(initial, mixedTrades, 'AX-A')}`)
check('S1 回归：Σclosed invested 不再计入（t2 invested 7500 不出现在现金里）',
  round2(deriveCashFromTrades(initial, mixedTrades, 'AX-A')) === round2(initial - 19992.3 + 300))
check('非法初值 → 0（宁少不多）', deriveCashFromTrades(NaN, [], 'AX-A') === 0)
check('非有限 invested/pnl 按 0 计（防御）',
  deriveCashFromTrades(initial, [{ account_id: 'AX-A', status: 'open', invested: null }], 'AX-A') === 100000)

console.log('── 2. dayOutcome 两日重放：首日入场、次日无操作 ──')
const cfg = { confidenceMin: 0.65, freshnessDays: 3, budget: 20000, maxPositions: 5, exitHorizon: 5, bTriggerWindow: 3, dataGapMaxBars: 21 }
const bars = [
  { date: '2026-09-01', open: 10, close: 10.2 },
  { date: '2026-09-02', open: 10.3, close: 10.4 },
  { date: '2026-09-03', open: 10.5, close: 10.6 },
]
const sig = { id: 'sig1', ticker: 'ABC.AX', t0: '2026-09-01', created_at: '2026-09-01T02:00:00Z', direction: 'up', probability: 0.9, baseline_price: 10, baseline_date: '2026-09-01', price10: 1, price50: 5, price90: 10, horizon_days: 5 }
const barByTicker = new Map([['ABC.AX', bars]])
const benchCloseByDate = new Map([
  ['2026-09-02', 21000],
  ['2026-09-03', 21100],
])
const inputs = (dayDate) => ({
  market: 'AX', signals: new Map([['sig1', sig]]), downSignals: [], barsByTicker: barByTicker,
  benchCloseByDate, baselineOpen: 20000, startDate: '2026-09-04',
})
// 首日：账本无动账 → 推导 cash = initial；waiting 行入场
const waitingRow = { trade_id: 't1', account_id: 'AX-A', signal_id: 'sig1', ticker: 'ABC.AX', status: 'waiting', name: 'ABC', remark: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-01', baseline_close: 10, entry_price: null, shares: null, invested: null, pnl: null }
const day0Trades = new Map([['t1', waitingRow]])
const day0Ledger = {
  accounts: {
    'AX-A': { cash: deriveCashFromTrades(initial, day0Trades, 'AX-A') },
    'AX-B': { cash: deriveCashFromTrades(initial, day0Trades, 'AX-B') },
  },
  trades: day0Trades,
}
const day1 = dayOutcome(day0Ledger, inputs('2026-09-02'), '2026-09-02', cfg)
const day1Cash = day1.accounts['AX-A'].cash
check('首日入场：cash 扣减 = 80007.7', round2(day1Cash) === 80007.7, `got ${day1Cash}`)
check('首日入场：invested = 19992.3（20000 预算 → 1941 股 × 10.3）',
  round2(day1.trades.get('t1').invested) === 19992.3, `got ${day1.trades.get('t1')?.invested}`)
check('首日快照 cash = 80007.7', round2(day1.snapshots.find((s) => s.accountId === 'AX-A').cash) === 80007.7)

// 次日（修复后 runner 行为 = 以推导值重起步）：trades 已含 open 动账
const day1ResultTrades = new Map([['t1', { ...day1.trades.get('t1'), status: 'open' }]])
const day1LedgerDerived = {
  accounts: {
    'AX-A': { cash: deriveCashFromTrades(initial, day1ResultTrades, 'AX-A') },
    'AX-B': { cash: deriveCashFromTrades(initial, day1ResultTrades, 'AX-B') },
  },
  trades: day1ResultTrades,
}
const day2 = dayOutcome(day1LedgerDerived, inputs('2026-09-03'), '2026-09-03', cfg)
const day2Cash = day2.accounts['AX-A'].cash
check('次日无操作：cash 维持 = initial − invested（非 100000 重置）', round2(day2Cash) === 80007.7,
  `got ${day2Cash}（修复前为 100000）`)
check('次日快照 cash = 80007.7（此前 bug 行为 = 100000）',
  round2(day2.snapshots.find((s) => s.accountId === 'AX-A').cash) === 80007.7,
  `got ${day2.snapshots.find((s) => s.accountId === 'AX-A')?.cash}`)
check('次日持仓标记不变（position-value 正确计入 equity 而非重复加到 100000）',
  round2(day2.snapshots.find((s) => s.accountId === 'AX-A').equity) === round2(80007.7 + 1941 * 10.6),
  `got ${day2.snapshots.find((s) => s.accountId === 'AX-A')?.equity}`)

console.log('── 2b. S2 严格现金时序（2026-09-09 裁决：同日回款不得供当日开盘入场）──')
{
  // 场景：09-07 当日 1 笔出场（回款 20492.3，到账时点=收盘）+ 1 笔入场（当日开盘价 10）。
  // 开盘前现金 = 1000 → 入场预算 = min(20000, 1000) = 1000 → 100 股；旧口径会用当日回款买 2000 股。
  // **隔离声明**：本块只验证 S2 时序语义（微额资金池 1000 是它的被测对象）
  // A-3c 最小有效仓位闸（默认 0.5 → 阈值 10,000）会先于 S2 判据触发——故此处显式关闸
  // （minSleeveFraction:0）以隔离变量；闸门本体的锚。
  const s2cfg = { ...cfg, minSleeveFraction: 0 }
  const s2bars = [
    { date: '2026-09-01', open: 9.9, close: 10 },
    { date: '2026-09-02', open: 10, close: 10.1 },
    { date: '2026-09-03', open: 10.1, close: 10.2 },
    { date: '2026-09-04', open: 10.2, close: 10.3 },
    { date: '2026-09-07', open: 10, close: 10.5 },
  ]
  const exitRow = {
    trade_id: 't-old', account_id: 'AX-A', signal_id: 'sig-old', ticker: 'OLD.AX', status: 'open', name: 'OLD',
    remark: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-08-31', baseline_close: 10,
    entry_bar_date: '2026-09-01', entry_price: 10, budget: 20000, shares: 1000, invested: 10000, pnl: null,
  }
  const entryRow = {
    trade_id: 't-new', account_id: 'AX-A', signal_id: 'sig-new', ticker: 'NEW.AX', status: 'waiting', name: 'NEW',
    remark: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-04', baseline_close: 10,
    entry_price: null, shares: null, invested: null, pnl: null,
  }
  const entryRow2 = { ...entryRow, trade_id: 't-new2', signal_id: 'sig-new2', ticker: 'NEW2.AX', name: 'NEW2' }
  const newSig = { id: 'sig-new', ticker: 'NEW.AX', t0: '2026-09-04', created_at: '2026-09-04T02:00:00Z', direction: 'up', probability: 0.9, baseline_price: 10, baseline_date: '2026-09-04', price10: 1, price50: 5, price90: 10, horizon_days: 5 }
  const newSig2 = { ...newSig, id: 'sig-new2', ticker: 'NEW2.AX' }
  const s2out = dayOutcome(
    { accounts: { 'AX-A': { cash: 1000 }, 'AX-B': { cash: 1000 } }, trades: new Map([['t-old', exitRow], ['t-new', entryRow], ['t-new2', entryRow2]]) },
    {
      market: 'AX', signals: new Map([['sig-new', newSig], ['sig-new2', newSig2]]), downSignals: [],
      barsByTicker: new Map([['OLD.AX', s2bars], ['NEW.AX', s2bars], ['NEW2.AX', s2bars]]),
      benchCloseByDate: new Map(), baselineOpen: 20000, startDate: '2026-09-04',
    },
    '2026-09-07', s2cfg,
  )
  const newTrade = s2out.trades.get('t-new')
  check('S2：入场预算 = 开盘前现金 1000（不含当日回款 10492.3）→ 100 股 / invested 1000',
    newTrade.status === 'open' && newTrade.shares === 100 && round2(newTrade.invested) === 1000,
    JSON.stringify(newTrade))
  check('S2：出场回款仍全额入账（1000 + (10000+500) − 1000 = 10500）',
    round2(s2out.accounts['AX-A'].cash) === 10500, `got ${s2out.accounts['AX-A'].cash}`)
  check('S2：快照 cash = 10500、equity = round2(10500 + 100×10.5) = 11550',
    round2(s2out.snapshots.find((s) => s.accountId === 'AX-A').cash) === 10500
    && round2(s2out.snapshots.find((s) => s.accountId === 'AX-A').equity) === 11550,
    JSON.stringify(s2out.snapshots.find((s) => s.accountId === 'AX-A')))
  // 同日多笔入场共享开盘前资金池（逐笔扣减）：t-new 用掉 1000 → t-new2 预算 0 → skip
  check('S2：同日第二笔入场预算 0（开盘前资金池已被第一笔用尽）→ skipped insufficient-cash',
    s2out.trades.get('t-new2').status === 'skipped' && s2out.trades.get('t-new2').skip_reason === 'insufficient-cash',
    JSON.stringify(s2out.trades.get('t-new2')))
}

console.log('── 2c. A-3c 最小有效仓位闸（2026-09-11 产品决定：现金池填不满半个袖套 → skip partial-sleeve-cash）──')
{
  // 场景（CN-A 实证形态：五矿发展 4,082 残仓）：09-02 开盘前现金 25000、两只同价 10 候选 →
  // 首笔用满 20000（2000 股）→ 池剩 5000 < 0.5×20000=10000 → 第二笔 skip partial-sleeve-cash
  // （旧行为：照收 500 股残仓、占满一个槽位）。
  const gateCfg = { ...cfg } // 含默认 minSleeveFraction（本文件 cfg 无该键 → 引擎回落 0.5）
  const gateBars = [{ date: '2026-09-01', open: 10, close: 10 }, { date: '2026-09-02', open: 10, close: 10 }]
  const mkRow = (tid, sid, tk) => ({
    trade_id: tid, account_id: 'AX-A', signal_id: sid, ticker: tk, status: 'waiting', name: tk, remark: '',
    direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-01', baseline_close: 10,
    entry_price: null, shares: null, invested: null, pnl: null,
  })
  const mkSig = (sid, tk) => ({ id: sid, ticker: tk, t0: '2026-09-01', created_at: '2026-09-01T02:00:00Z', direction: 'up', probability: 0.9, baseline_price: 10, baseline_date: '2026-09-01', price10: 1, price50: 5, price90: 10, horizon_days: 5 })
  const runDay = (cashStart, rows) => dayOutcome(
    { accounts: { 'AX-A': { cash: cashStart }, 'AX-B': { cash: 100000 } }, trades: new Map(rows.map((r) => [r.trade_id, r])) },
    {
      market: 'AX', signals: new Map(rows.map((r) => [r.signal_id, mkSig(r.signal_id, r.ticker)])), downSignals: [],
      barsByTicker: new Map(rows.map((r) => [r.ticker, gateBars])), benchCloseByDate: new Map(), baselineOpen: 9000, startDate: '2026-09-01',
    },
    '2026-09-02', gateCfg,
  )
  const twoRows = [mkRow('g1', 'sig-g1', 'G1.AX'), mkRow('g2', 'sig-g2', 'G2.AX')]
  const out2 = runDay(25000, twoRows)
  const g1 = out2.trades.get('g1'); const g2 = out2.trades.get('g2')
  check('A-3c：池 25000 → 首笔满额 20000（2000 股）照常入场（≥ 阈值不受闸门影响）',
    g1.status === 'open' && g1.budget === 20000 && g1.shares === 2000, JSON.stringify(g1))
  check('A-3c：池剩 5000（< 半个袖套 10000）→ 第二笔 skipped partial-sleeve-cash（不建残仓；分桶非 insufficient-cash）',
    g2.status === 'skipped' && g2.skip_reason === 'partial-sleeve-cash' && !['open', 'waiting'].includes(g2.status)
    && g2.shares == null, JSON.stringify({ status: g2.status, reason: g2.skip_reason, budget: g2.budget }))
  check('A-3c：skip 行 budget 字段留痕 = 决策时点池余额 5000（审计可复盘，不吞数）',
    round2(g2.budget) === 5000, `got ${g2.budget}`)
  check('A-3c：账户现金 = 25000 − 20000 = 5000（skip 零动账、不超支）',
    round2(out2.accounts['AX-A'].cash) === 5000, `got ${out2.accounts['AX-A'].cash}`)
  const outEdge = runDay(10000, [mkRow('g3', 'sig-g3', 'G3.AX')])
  check('A-3c：池 = 阈值 10000（严格 < 才触发）→ 照常入场 1000 股（边界不误杀）',
    outEdge.trades.get('g3').status === 'open' && outEdge.trades.get('g3').shares === 1000,
    JSON.stringify(outEdge.trades.get('g3')))
  const outLow = runDay(9999, [mkRow('g4', 'sig-g4', 'G4.AX')])
  check('A-3c：池 9999（差 1 元）→ skipped partial-sleeve-cash（阈值硬边界，不四舍五入放行）',
    outLow.trades.get('g4').status === 'skipped' && outLow.trades.get('g4').skip_reason === 'partial-sleeve-cash',
    JSON.stringify(outLow.trades.get('g4')))
  const outOff = dayOutcome(
    { accounts: { 'AX-A': { cash: 9999 }, 'AX-B': { cash: 100000 } }, trades: new Map([['g5', mkRow('g5', 'sig-g5', 'G5.AX')]]) },
    {
      market: 'AX', signals: new Map([['sig-g5', mkSig('sig-g5', 'G5.AX')]]), downSignals: [],
      barsByTicker: new Map([['G5.AX', gateBars]]), benchCloseByDate: new Map(), baselineOpen: 9000, startDate: '2026-09-01',
    },
    '2026-09-02', { ...cfg, minSleeveFraction: 0 },
  )
  check('A-3c：闸关（minSleeveFraction=0）→ 同场景回落旧行为入场（999 股；证明闸是唯一差异、旋钮可隔离/回滚）',
    outOff.trades.get('g5').status === 'open' && outOff.trades.get('g5').shares === 999,
    JSON.stringify(outOff.trades.get('g5')))
}

console.log('── 3. buildPendingOps 账户形状契约（2026-09-07 修复：acctCash {A:{cash},B:{cash}}）──')
const pfCfg = { ...cfg, bTriggerWindow: 3 }
const asOfPending = '2026-09-03'
// A 空仓 + 合格信号 → entryA；B 触发（前收 100 < floorLower 105）→ entryB 金额 = min(budget, B cash)
const sigA = { id: 'sigA', ticker: '002364.SZ', t0: '2026-09-03', created_at: '2026-09-03T02:00:00Z', direction: 'up', probability: 0.9, baseline_price: 100, baseline_date: '2026-09-03', price10: 5, price50: 8, price90: 12, horizon_days: 5 }
const sigB = { id: 'sigB', ticker: '600105.SS', t0: '2026-09-03', created_at: '2026-09-03T02:00:00Z', direction: 'up', probability: 0.9, baseline_price: 100, baseline_date: '2026-09-03', price10: 5, price50: 8, price90: 12, horizon_days: 5 }
const waitingA = { trade_id: 'ta', account_id: 'CN-A', signal_id: 'sigA', ticker: '002364.SZ', status: 'waiting', name: null, remark: '', signal_at: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-03', baseline_close: 100, entry_price: null, shares: null, invested: null, pnl: null }
const waitingB = { trade_id: 'tb', account_id: 'CN-B', signal_id: 'sigB', ticker: '600105.SS', status: 'waiting', name: null, remark: '', signal_at: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-03', baseline_close: 100, entry_price: null, shares: null, invested: null, pnl: null }
const barsPending = new Map([
  ['002364.SZ', [{ date: '2026-09-03', open: 100, close: 100.5 }]],
  ['600105.SS', [{ date: '2026-09-03', open: 99, close: 100 }, { date: '2026-09-04', open: 101, close: 102 }]],
])
const signalsMap = new Map([['sigA', sigA], ['sigB', sigB]])
const pendingAccount = (cashA, cashB) => ({ A: { cash: cashA }, B: { cash: cashB } })
// 三问题修复：buildPendingOps 返回 { ops,observations,meta }——待判定/作废移入 observations
const fixedBundle = buildPendingOps({
  asOfDate: asOfPending, signals: signalsMap, downSignals: [], barsByTicker: barsPending,
  ledgerTrades: [waitingA, waitingB], accounts: pendingAccount(80007.7, 100000), cfg: pfCfg,
})
const opsFixed = fixedBundle.ops
const opA = opsFixed.find((o) => o.action === 'entryA')
const opB = opsFixed.find((o) => o.action === 'entryB' && String(o.ticker) === '600105.SS')
check('entryA 浮现：金额>0（=min(budget,cash)=20000）', opA != null && Number(opA.amount) > 0,
  `opA=${JSON.stringify(opA)}`)
check('entryA 金额 = 20000（min(20000, 80007.7)）', opA != null && Number(opA.amount) === 20000,
  `got ${opA?.amount}`)
check('entryB（600105 类）触发：金额 = 20000（min(20000, B cash 100000)）',
  opB != null && Number(opB.amount) === 20000, `opB=${JSON.stringify(opB)}`)
check('entryB 金额非 0（修复前恒 0 的回归锚点）', opB != null && Number(opB.amount) !== 0)
// 旧形状对照（扁平数值）：entryA 全吞、entryB amount=0 —— 纪录 bug 行为，防回退到扁平形状
const oldShapeBundle = buildPendingOps({
  asOfDate: asOfPending, signals: signalsMap, downSignals: [], barsByTicker: barsPending,
  ledgerTrades: [waitingA, waitingB], accounts: { A: 80007.7, B: 100000 }, cfg: pfCfg,
})
const opsOldShape = oldShapeBundle.ops
// A-3c 投影感知后本锚口径变化（记录在案）：扁平形状 → cashOf 读 undefined → 全 0
// ——entryA 被 cash<=0 吞、entryB 被 A-3c 闸拦（cash=0 < 半个袖套），两类 entry 都不再漏出；
// 修复前（09-11 之前）entryB 会以 amount=0 列出。锚点改为「退化输入 → 零 entry」。
check('对照（旧形状）：entryA/entryB 均不产出——扁平形状读不到 cash（0）→ 退化输入锚（2026-09-11 起 A-3c 闸也拦 entryB）',
  !opsOldShape.some((o) => o.action === 'entryA') && !opsOldShape.some((o) => o.action === 'entryB'),
  `old shape ops=${JSON.stringify(opsOldShape.filter((o) => o.action !== 'pendingCheck'))}`)

console.log('── 4. buildPendingOps P4/P7 投影感知 + observations 拆分（2026-09-08 三问题修复）──')
const capCfg = { ...pfCfg, maxPositions: 5 }
const asOfCap = '2026-09-07'
const sigTmpl = (id, ticker) => ({
  id, ticker, t0: '2026-09-07', created_at: '2026-09-07T02:00:00Z', direction: 'up', probability: 0.9,
  baseline_price: 100, baseline_date: '2026-09-07', price10: 5, price50: 8, price90: 12, horizon_days: 5,
})
const waitRowCap = (tradeId, accountId, sigId, ticker) => ({
  trade_id: tradeId, account_id: accountId, signal_id: sigId, ticker, status: 'waiting', name: null,
  remark: '', signal_at: '', direction: 'up', probability: 0.9, horizon_days: 5,
  baseline_date: '2026-09-07', baseline_close: 100, entry_price: null, shares: null, invested: null, pnl: null,
})
const openRowCap = (tradeId, accountId, ticker) => ({
  trade_id: tradeId, account_id: accountId, signal_id: 'open-sig', ticker, status: 'open', name: null,
  remark: '', signal_at: '', direction: 'up', probability: 0.9, horizon_days: 5,
  baseline_date: '2026-08-31', baseline_close: 100, entry_bar_date: '2026-09-01', entry_price: 100,
  budget: 20000, shares: 100, invested: 10000, pnl: null,
})
// A：open=1（0005.HK）+ 候选 c0..c5（signal_id 升序 c0<c1<…<c5）——c0 与开仓同票（P4）、c1..c4 应生成、c5 容量溢出（P7）
const aSignals = new Map(['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map((s, i) => [s, sigTmpl(s, i === 0 ? '0005.HK' : `c${i}.HK`)]))
const aWaitings = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map((s, i) => waitRowCap(`tw-${s}`, 'HK-A', s, i === 0 ? '0005.HK' : `c${i}.HK`))
const aBundle = buildPendingOps({
  asOfDate: asOfCap, signals: aSignals, downSignals: [], barsByTicker: new Map(),
  ledgerTrades: [...aWaitings, ...([openRowCap('tk-0', 'HK-A', '0005.HK')])],
  accounts: pendingAccount(80000, 100000), cfg: capCfg,
})
const aEntries = aBundle.ops.filter((o) => o.action === 'entryA')
check('A 档：open=1 + 5 候选 → entryA 只 4 条（剩余槽位 5−1）', aEntries.length === 4, `got ${aEntries.length}`)
check('A 档：生成的 4 条按 signal_id 序（c1..c4，无 c0/c5）',
  ['c1.HK', 'c2.HK', 'c3.HK', 'c4.HK'].every((t) => aEntries.some((o) => o.ticker === t))
  && !aEntries.some((o) => o.ticker === '0005.HK' || o.ticker === 'c5.HK'),
  JSON.stringify(aEntries.map((o) => o.ticker)))
check('A 档：ops 无 pendingCheck/expireB（只买/卖）', !aBundle.ops.some((o) => o.action === 'pendingCheck' || o.action === 'expireB'))
check('A 档：meta.skippedByCapacity[HK-A] count=2（P4 同票 c0 + P7 容量 c5）',
  aBundle.meta.skippedByCapacity['HK-A']?.count === 2,
  JSON.stringify(aBundle.meta.skippedByCapacity['HK-A']))
check('A 档：P4/P7 分账审计正确（position-exists=[0005.HK]，max-positions=[c5.HK]）',
  JSON.stringify(aBundle.meta.skippedByCapacity['HK-A']?.reasons['position-exists']) === '["0005.HK"]'
  && JSON.stringify(aBundle.meta.skippedByCapacity['HK-A']?.reasons['max-positions']) === '["c5.HK"]',
  JSON.stringify(aBundle.meta.skippedByCapacity['HK-A']?.reasons))
// B 档：open=3（notin/d1 同票记 P4）+ 候选 d0..d3——剩余 5−3=2 → d1/d2 生成、d3 容量溢出
const bOpen = ['b0.HK', 'b1.HK', 'b2.HK']
const bSigTicker = (s) => (s === 'pend' ? 'p1.HK' : s === 'd0' ? 'b0.HK' : `${s}.HK`)
const bSignals = new Map(['d0', 'd1', 'd2', 'd3', 'pend'].map((s) => [s, sigTmpl(s, bSigTicker(s))]))
const bWaitings = [
  ...['d0', 'd1', 'd2', 'd3'].map((s, i) => waitRowCap(`tb-${s}`, 'HK-B', s, i === 0 ? 'b0.HK' : `d${i}.HK`)),
  waitRowCap('tb-pend', 'HK-B', 'pend', 'p1.HK'),
]
const bBars = new Map()
for (const [s, ticker] of [['d0', 'b0.HK'], ['d1', 'd1.HK'], ['d2', 'd2.HK'], ['d3', 'd3.HK']]) {
  bBars.set(ticker, [{ date: '2026-09-07', open: 100, close: 100 }]) // 前收 100 < floor 105 → 触发
}
bBars.set('p1.HK', [{ date: '2026-09-04', open: 100, close: 100 }]) // 09-07 无 bar → pendingCheck
const bBundle = buildPendingOps({
  asOfDate: asOfCap, signals: bSignals, downSignals: [], barsByTicker: bBars,
  ledgerTrades: [...bWaitings, ...bOpen.map((t, i) => openRowCap(`tb-open-${i}`, 'HK-B', t))],
  accounts: pendingAccount(80000, 100000), cfg: capCfg,
})
const bEntries = bBundle.ops.filter((o) => o.action === 'entryB')
check('B 档：open=3 + 4 候选 → entryB 只 2 条（剩余槽位 5−3）', bEntries.length === 2, `got ${bEntries.length}`)
check('B 档：生成的 2 条 = d1/d2（d0 同票 P4、d3 容量 P7，均被省略）',
  ['d1.HK', 'd2.HK'].every((t) => bEntries.some((o) => o.ticker === t))
  && !bEntries.some((o) => o.ticker === 'b0.HK' || o.ticker === 'd3.HK'),
  JSON.stringify(bEntries.map((o) => o.ticker)))
check('B 档：meta.skippedByCapacity[HK-B] count=2（P4 + P7）', bBundle.meta.skippedByCapacity['HK-B']?.count === 2,
  JSON.stringify(bBundle.meta.skippedByCapacity['HK-B']))
// observations：pendingCheck 原样保留（action/checkDate/dependsOn/checkDay/reason 零改写）
const bPend = bBundle.observations.find((o) => o.action === 'pendingCheck')
check('observations：pendingCheck 原样（checkDate=09-08、dependsOn=close of 2026-09-07、checkDay=1）',
  bPend != null && String(bPend.checkDate) === '2026-09-08' && String(bPend.dependsOn) === 'close of 2026-09-07'
  && Number(bPend.checkDay) === 1 && String(bPend.ticker) === 'p1.HK',
  JSON.stringify(bPend))
check('observations：全部为 pendingCheck/expireB（ops 不做信息承载体）',
  bBundle.observations.every((o) => o.action === 'pendingCheck' || o.action === 'expireB'))
// 同票双候选中仅第一条生成（planned 去重——dayOutcome 同日同序 skip position-exists）
const dupSignals = new Map(['x1', 'x2'].map((s) => [s, sigTmpl(s, '1111.HK')]))
const dupBundle = buildPendingOps({
  asOfDate: asOfCap, signals: dupSignals, downSignals: [], barsByTicker: new Map(),
  ledgerTrades: [waitRowCap('td-1', 'HK-A', 'x1', '1111.HK'), waitRowCap('td-2', 'HK-A', 'x2', '1111.HK')],
  accounts: pendingAccount(80000, 100000), cfg: capCfg,
})
check('同票双候选中仅 1 条 entryA（第二条计入 position-exists 审计）',
  dupBundle.ops.filter((o) => o.action === 'entryA').length === 1
  && dupBundle.meta.skippedByCapacity['HK-A']?.reasons['position-exists']?.length === 1,
  `entries=${JSON.stringify(dupBundle.ops.filter((o) => o.action === 'entryA'))} meta=${JSON.stringify(dupBundle.meta)}`)

// ③ 顺延诚实化：exitDue 投影（t5d=周一投影）但 bar 未到（数据内仅 4 根）→ reason 注明「以代码判定为准」
const exitCfg = { ...capCfg }
const exitSig = { id: 'x-exit', ticker: '9888.HK', t0: '2026-09-01', created_at: '2026-09-01T02:00:00Z', direction: 'up', probability: 0.9, baseline_price: 96, baseline_date: '2026-08-31', price10: 5, price50: 8, price90: 12, horizon_days: 5 }
const exitOpen = {
  trade_id: 'tx', account_id: 'HK-A', signal_id: 'x-exit', ticker: '9888.HK', status: 'open', name: '9888',
  remark: '', signal_at: '', direction: 'up', probability: 0.9, horizon_days: 5,
  baseline_date: '2026-08-31', baseline_close: 96, entry_bar_date: '2026-09-01', entry_price: 96,
  budget: 20000, shares: 200, invested: 19200, pnl: null,
}
const exitBars = new Map([['9888.HK', ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04'].map((d) => ({ date: d, open: 96, close: 95 }))]])
const exitBundle = buildPendingOps({
  asOfDate: '2026-09-04', signals: new Map(), downSignals: [], barsByTicker: exitBars,
  ledgerTrades: [exitOpen], accounts: pendingAccount(80000, 100000), cfg: exitCfg,
})
const exitOp = exitBundle.ops.find((o) => o.action === 'exitDue')
check('exitDue：t5d=09-07 投影、bar 未到齐 → reason 注明顺延（「若 09-07 无收盘 bar…以代码判定为准」）',
  exitOp != null && String(exitOp.date) === '2026-09-07' && /若 2026-09-07 无收盘 bar/.test(String(exitOp.reason))
  && /以代码判定为准/.test(String(exitOp.reason)),
  JSON.stringify(exitOp))
// ③′ entry 类：ticker bar 停在 asOf 前（停牌/数据缺口）→ reason 注顺延；bar 新鲜 → 不注
const staleSig = new Map([['st', sigTmpl('st', 'stale.HK')]])
const staleBundle = buildPendingOps({
  asOfDate: asOfCap, signals: staleSig, downSignals: [], barsByTicker: new Map([['stale.HK', [{ date: '2026-09-04', open: 100, close: 100 }]]]),
  ledgerTrades: [waitRowCap('ts', 'HK-A', 'st', 'stale.HK')],
  accounts: pendingAccount(80000, 100000), cfg: capCfg,
})
const freshSig = new Map([['fr', sigTmpl('fr', 'fresh.HK')]])
const freshBundle = buildPendingOps({
  asOfDate: asOfCap, signals: freshSig, downSignals: [], barsByTicker: new Map([['fresh.HK', [{ date: '2026-09-07', open: 100, close: 100 }]]]),
  ledgerTrades: [waitRowCap('tf', 'HK-A', 'fr', 'fresh.HK')],
  accounts: pendingAccount(80000, 100000), cfg: capCfg,
})
check('entryA：bar 停在前（09-04<09-07）→ reason 注「停牌/数据缺口…以代码判定为准」',
  /停牌\/数据缺口/.test(String(staleBundle.ops.find((o) => o.action === 'entryA')?.reason)),
  JSON.stringify(staleBundle.ops.find((o) => o.action === 'entryA')))
check('entryA：bar 新鲜（09-07=asOf）→ reason 不注顺延（不引入噪声）',
  !/以代码判定为准/.test(String(freshBundle.ops.find((o) => o.action === 'entryA')?.reason)),
  JSON.stringify(freshBundle.ops.find((o) => o.action === 'entryA')))

console.log('── 4b. buildPendingOps A-3c 投影感知（2026-09-11：投影与引擎共用 belowMinSleeveCash）──')
// 根因：A-3c 闸 09-11 落地在引擎（finalizePlan），投影层只模拟 insufficient-cash 这半档 →
// 池填不满半个袖套时，队列仍会列出引擎终将 skip partial-sleeve-cash 的入场（队列与台账打架）。
// 修复 = 投影 entry 类生成前套同一纯函数（同源、非复制 if）。本段逐点锁死：
// 残额不列 / 边界 10000 不误杀 / 满额与大半仓金额口径不变 / 闸关（0）回落 / 与纯函数逐点同判。
{
  const gateBundle = (cashA, cashB, extra = {}) => buildPendingOps({
    asOfDate: asOfPending, signals: signalsMap, downSignals: [], barsByTicker: barsPending,
    ledgerTrades: [waitingA, waitingB], accounts: pendingAccount(cashA, cashB), cfg: { ...pfCfg, ...extra },
  })
  const hasA = (b) => b.ops.some((o) => o.action === 'entryA')
  const hasB = (b) => b.ops.some((o) => o.action === 'entryB')
  const low = gateBundle(9999, 9999)
  check('A-3c 投影：A 盘池 9999（< 半个袖套 10000）→ entryA 不列出（引擎必 skip partial-sleeve-cash）',
    !hasA(low), JSON.stringify(low.ops.filter((o) => o.action === 'entryA')))
  check('A-3c 投影：B 盘池 9999 → entryB 亦不列出（两档同一把尺子）',
    !hasB(low), JSON.stringify(low.ops.filter((o) => o.action === 'entryB')))
  const edge = gateBundle(10000, 100000)
  check('A-3c 投影：边界池 10000（严格 < 才触发）→ 照常列出 entryA（不误杀）',
    hasA(edge), JSON.stringify(edge.ops.filter((o) => o.action === 'entryA')))
  const off = gateBundle(9999, 100000, { minSleeveFraction: 0 })
  check('A-3c 投影：闸关（minSleeveFraction=0）→ 池 9999 照旧列出 entryA（隔离/回滚；证明闸是唯一差异）',
    hasA(off), JSON.stringify(off.ops.filter((o) => o.action === 'entryA')))
  const mid = gateBundle(15000, 100000)
  const midA = mid.ops.find((o) => o.action === 'entryA')
  check('A-3c 投影：大半仓池 15000（≥ 阈值）→ 列出且 amount 口径不变 = min(20000, 15000) = 15000',
    midA != null && Number(midA.amount) === 15000, JSON.stringify(midA))
  // 同源不变式（防「复制一份 if」回退）：逐点对照「投影是否列出」与纯函数判定。
  const points = [0, 5000, 9999, 10000, 15000, 80000]
  check('A-3c 同源不变式：投影列出 entryA ≡ !belowMinSleeveCash(池, cfg)（逐点 0/5000/9999/10000/15000/80000）',
    points.every((c) => hasA(gateBundle(c, 100000)) === !belowMinSleeveCash(c, { ...pfCfg })),
    JSON.stringify(points.map((c) => [c, hasA(gateBundle(c, 100000)), belowMinSleeveCash(c, { ...pfCfg })])))
}

console.log('── 5. lastCompleteMarkBar 展示口径重算边界（2026-09-08 mark 滞后修复）──')
// 场景还原：9888.HK——09-04 close 95.9 已入库、09-07 close 91.4 迟到补齐；asOf=09-07（引擎已处理日）
const barsLate = [
  { date: '2026-09-04', open: 93.75, close: 95.9, adjustedClose: 95.9 },
  { date: '2026-09-07', open: 97.65, close: 91.4, adjustedClose: 91.4 },
]
check('迟到 bar 补齐后：asOf=09-07 → mark=91.4（修复前快照停在 95.9）',
  lastCompleteMarkBar(barsLate, '2026-09-07')?.price === 91.4,
  JSON.stringify(lastCompleteMarkBar(barsLate, '2026-09-07')))
check('防前视：asOf=09-06（09-07 bar 未处理）→ 仍用 09-04（95.9），不用迟到 91.4',
  lastCompleteMarkBar(barsLate, '2026-09-06')?.price === 95.9,
  JSON.stringify(lastCompleteMarkBar(barsLate, '2026-09-06')))
// 复权优先：series 含 adjustedClose（个别 bar 缺）→ 全系列取 adjustedClose 同口径
const barsAdj = [
  { date: '2026-09-01', open: 10, close: 10.4, adjustedClose: 10 },
  { date: '2026-09-02', open: 11, close: 11.5 },
]
check('复权优先：缺 adjustedClose 的末根按 close 回退（等于 close 11.5）',
  lastCompleteMarkBar(barsAdj, '2026-09-02')?.price === 11.5,
  JSON.stringify(lastCompleteMarkBar(barsAdj, '2026-09-02')))
check('无有效 close（零/负/缺失）→ null（按入场价回退的入口条件）',
  lastCompleteMarkBar([{ date: '2026-09-01', close: null }, { date: '2026-09-02', open: 1, close: 0 }], '2026-09-02') === null
  && lastCompleteMarkBar([], '2026-09-02') === null)
check('asOf 前无 bar → null（不跨过 asOf 用迟到 bar）',
  lastCompleteMarkBar([{ date: '2026-09-03', close: 90 }], '2026-09-02') === null)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
