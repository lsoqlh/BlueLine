// 虚拟盘计算口径单测锚（总表 v1）
// 唯一事实源
// 断言名 = 总表行号（A-1..O-1 / EX-1..EX-8）——规则：改总表 口径必须同步本文件锚。
// 场景构建说明：
//   - planEntry/planExit/dayOutcome 直接调引擎纯函数（时间注入，无 Date.now/网络）；
//   - 总表内部函数（slotOf/equityOf/weekPair 于 assemblePortfolioInner 未导出）用
//     【同源 roundPrice/round2 公式组合】锚定并注明（H-2/H-3/C-5）。
// 用法：node scripts/test-portfolio-math.mjs
import {
  round2, roundPrice, planEntry, planExit, dayOutcome, deriveCashFromTrades,
  computeWeekRates, computeWeeklyAttribution, lastCompleteMarkBar, lotConfigOf, limitPctOf,
  buildPendingOps, useAdjustedOf, equityOfAccount, slotsOfAccount, weekPairOf, currentAnchorOf,
  benchEquityOf, benchAnchorOf,
} from '../server/modules/present/portfolio.mjs'
import { isMarketClosedOn } from '../server/modules/collect/market-cache.mjs'
import { hkexBoardLotOf } from '../server/modules/collect/hkex-lots.mjs'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures += 1; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// minSleeveFraction 与 server/shared/limits.mjs 默认同步（0.5 → 半个袖套 = 10,000；A-3c 闸）
const CFG = { confidenceMin: 0.65, freshnessDays: 3, budget: 20000, maxPositions: 5, exitHorizon: 5, bTriggerWindow: 3, dataGapMaxBars: 21, minSleeveFraction: 0.5 }
const sigOf = (over = {}) => ({
  id: 's1', ticker: 'T.AX', t0: '2026-09-01', created_at: '2026-09-01T02:00:00Z',
  direction: 'up', probability: 0.9,
  baseline_price: 10, baseline_date: '2026-09-01', price10: -5, price50: 0, price90: 5, horizon_days: 5,
  ...over,
})

console.log('── A-1 入场 bar 判定（A 档有效锚 = max(baseline_date, T0)；R3 同日锚顺延 T0+1）──')
{
  // 基线滞后批量（信号 09-04、基线 09-02）：纯基线锚会拿 09-03「幽灵入场」
  // R3（裁决）后 A 档有效锚 = max(09-02,09-04) = 09-04 → 首 bar 09-05（同日锚 09-04 不可成交）。
  const bars = [
    { date: '2026-09-02', open: 100, close: 100.5 },
    { date: '2026-09-03', open: 100.2, close: 100.4 },
    { date: '2026-09-04', open: 100.4, close: 100.6 },
    { date: '2026-09-05', open: 100.8, close: 101 },
    { date: '2026-09-06', open: 101, close: 101.2 },
  ]
  const p = planEntry('A', sigOf({ t0: '2026-09-04', baseline_date: '2026-09-02', baseline_price: 100 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })
  check('A-1：入场 bar = 09-05（T0+1，非纯基线锚的 09-03、非同日的 09-04）',
    p?.action === 'enter' && String(p.bar.date) === '2026-09-05', JSON.stringify(p))
  // R3 实证对照：信号 09-04 19:27 HKT（002739.SZ 类）旧锚以 09-04 开盘成交（早于信号 ~10h）
  const pSame = planEntry('A', sigOf({ t0: '2026-09-04', baseline_date: '2026-09-03', baseline_price: 100 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })
  check('A-1/R3：同日锚（baseline=09-03、T0=09-04）→ 入场 09-05（旧行为 = 09-04 开盘前视）',
    pSame?.action === 'enter' && String(pSame.bar.date) === '2026-09-05', JSON.stringify(pSame))
  // B 档同场景（R3 不动 B）：effFrom = max(基线, T0−1) = 09-03 → D₁ = 09-04，前收 09-03 = 100.4；
  // floorLower = 100×(1+(−5)/100) = 95 → 100.4 > 95 不触发 → D₂ = 09-05 前收 100.6 > 95 → 不触发 → 作废
  const pB = planEntry('B', sigOf({ t0: '2026-09-04', baseline_date: '2026-09-03', baseline_price: 100 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null, dayDate: '2026-09-05' })
  check('A-1/B 档：R3 不动 B（判定锚 max(基线, T0−1)）→ 未触发 → expire floor-not-triggered',
    pB?.action === 'expire' && pB?.reason === 'floor-not-triggered', JSON.stringify(pB))
}

console.log('── A-2 entry_price = roundPrice(adjOpenOf)（<1 → 4 位）──')
{
  // 0.145 是 round2 丢精度经典值：JS 浮点 0.145×100=14.49999… → round2=0.14（第 4 位丢失）；
  // roundPrice → 0.145（adjClose/close=1 → adjOpen=0.145）
  check('A-2 前置：round2(0.145)=0.14（旧写路径丢精度行为锚）', round2(0.145) === 0.14, `got ${round2(0.145)}`)
  const bars = [{ date: '2026-09-02', open: 0.145, close: 0.145, adjustedClose: 0.145 }]
  const p = planEntry('A', sigOf({ baseline_price: 0.145 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })
  check('A-2：entry_price = 0.145（roundPrice 保留 4 位；round2 会变 0.14）',
    p?.action === 'enter' && p.price === 0.145, JSON.stringify(p))
  check('A-2：invested 按 0.145 计（137931 股 × 0.145 = 19999.995 → round2 20000）', p?.invested === 20000,
    `got ${p?.invested}`)
  check('A-2：roundPrice 幂等（roundPrice(roundPrice(x))=roundPrice(x)）', roundPrice(roundPrice(0.0865)) === 0.0865)
}

console.log('── A-3 手数规则（CN 100 整手 / 688 段 200 递增 / HK 官方每手 / AX 整数）──')
{
  const bars = [{ date: '2026-09-02', open: 10.3, close: 10.3 }]
  const pCn = planEntry('A', sigOf({ baseline_price: 10 }), bars, 20000, new Set(), CFG, { lotCfg: lotConfigOf('CN', '002364.SZ'), limitPct: limitPctOf('CN', '002364.SZ') })
  check('A-3(CN)：100 股一手 → shares=1900、invested=19570', pCn?.shares === 1900 && pCn?.invested === 19570,
    `shares=${pCn?.shares} invested=${pCn?.invested}`)
  const pStar = planEntry('A', sigOf({ ticker: '688981.SS', baseline_price: 100 }), [{ date: '2026-09-02', open: 100, close: 100 }], 20000, new Set(), CFG, { lotCfg: lotConfigOf('CN', '688981.SS'), limitPct: limitPctOf('CN', '688981.SS') })
  check('A-3(科创 688)：min=200、1 股递增 → shares=200', pStar?.shares === 200, `shares=${pStar?.shares}`)
  const pHk = planEntry('A', sigOf({ ticker: '09999.HK', baseline_price: 20 }), [{ date: '2026-09-02', open: 20, close: 20 }], 20000, new Set(), CFG, { lotCfg: lotConfigOf('HK', '09999.HK'), limitPct: limitPctOf('HK', '09999.HK') })
  if (hkexBoardLotOf('09999') != null) {
    check('A-3(HK)：HKEX 官方每手（09999 lot=100）→ shares=1000、invested=20000', pHk?.shares === 1000 && pHk?.invested === 20000,
      `shares=${pHk?.shares}`)
  } else {
    check('A-3(HK)：lot 文件缺失（全部无表票）→ skip data-gap',
      pHk?.action === 'skip' && pHk?.reason === 'data-gap', JSON.stringify(pHk))
  }
  // 收尾修批约定 ⑦：HKEX 表未命中 → 每手未知，不回落 1000 → skip data-gap
  const pHkMiss = planEntry('A', sigOf({ ticker: '99999.HK', baseline_price: 20 }), [{ date: '2026-09-02', open: 20, close: 20 }], 20000, new Set(), CFG, { lotCfg: lotConfigOf('HK', '99999.HK'), limitPct: null })
  check('A-3(HK 例外)：HKEX 表未命中 → lotCfg.unknown + skip data-gap（不回落 1000 猜手数）',
    lotConfigOf('HK', '99999.HK').unknown === true && pHkMiss?.action === 'skip' && pHkMiss?.reason === 'data-gap',
    JSON.stringify([lotConfigOf('HK', '99999.HK'), pHkMiss]))
  const pAx = planEntry('A', sigOf({ baseline_price: 10 }), [{ date: '2026-09-02', open: 10.3, close: 10.3 }], 20000, new Set(), CFG, { lotCfg: lotConfigOf('AX', 'T.AX'), limitPct: limitPctOf('AX', 'T.AX') })
  check('A-3(AX)：整数股 → shares=1941（floor(20000/10.3)）', pAx?.shares === 1941, `shares=${pAx?.shares}`)
  // 新增 A-3c：最小有效仓位闸（既定；总表 v1）——当日共享现金池
  // 剩余 < minSleeveFraction × BUDGET（默认 0.5 × 20000 = 10,000）→ skip partial-sleeve-cash
  // （诚实跳过、不建残仓；与 insufficient-cash 分桶）。指数实证：CN-A 五矿发展（4,082 残仓）+ AX-A FEX（42.22）。
  const gateBars = [{ date: '2026-09-02', open: 10, close: 10 }]
  const gate = (cash, cfg = CFG) => planEntry('A', sigOf({ baseline_price: 10 }), gateBars, cash, new Set(), cfg, { lotCfg: { lot: 1 }, limitPct: null })
  check('A-3c：cash 20000（满额）→ 照常入场 2000 股（≥ 阈值不受影响）',
    gate(20000)?.action === 'enter' && gate(20000)?.shares === 2000 && gate(20000)?.budget === 20000, JSON.stringify(gate(20000)))
  check('A-3c：cash 15000（大半仓 ≥ 10,000）→ 入场、budget = min(20000,15000) = 15000 → 1500 股',
    gate(15000)?.action === 'enter' && gate(15000)?.budget === 15000 && gate(15000)?.shares === 1500, JSON.stringify(gate(15000)))
  check('A-3c：cash = 阈值 10000（严格 < 才触发）→ 照常入场 1000 股（边界不误杀）',
    gate(10000)?.action === 'enter' && gate(10000)?.shares === 1000, JSON.stringify(gate(10000)))
  check('A-3c：cash 9999（残仓 < 半个袖套）→ skip partial-sleeve-cash（不建残仓）',
    gate(9999)?.action === 'skip' && gate(9999)?.reason === 'partial-sleeve-cash', JSON.stringify(gate(9999)))
  check('A-3c：闸先于手数规则——同残仓（9999）价 300（旧口径 insufficient-cash 分支）→ 仍报 partial-sleeve-cash（分桶可审计）',
    planEntry('A', sigOf({ baseline_price: 300 }), [{ date: '2026-09-02', open: 300, close: 300 }], 9999, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })?.reason === 'partial-sleeve-cash')
  check('A-3c：闸关（minSleeveFraction=0）→ 同场景（cash 100 < 价 300）回落 insufficient-cash（旧口径可隔离/回滚）',
    planEntry('A', sigOf({ baseline_price: 300 }), [{ date: '2026-09-02', open: 300, close: 300 }], 100, new Set(), { ...CFG, minSleeveFraction: 0 }, { lotCfg: { lot: 1 }, limitPct: null })?.reason === 'insufficient-cash')
}

console.log('── A-4 budget/invested 上限（浮点黑区 epsilon 补偿 + 超预算降步）──')
{
  // 4.795 ≥ 1 → roundPrice = 4.8（2 位）；浮点除法黑区（20000/4.8=4166.66…/100=41.66…）：
  // +1e-7 补偿后 floor 得 41 手（不因 41.666 边界微差少买）
  const bars = [{ date: '2026-09-02', open: 4.795, close: 4.795 }]
  const p = planEntry('A', sigOf({ baseline_price: 4.795 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 100 }, limitPct: null })
  check('A-4：price=4.8、20000 预算 → 4100 股、invested=round2(4100×4.8)=19680（≤budget）',
    p?.shares === 4100 && p?.invested === 19680 && p?.budget === 20000, JSON.stringify(p))
  // 买不起 1 股的锚改用满额池（cash 20000 = BUDGET，不受 A-3c 闸）——原 cash=100 场景
  // 现由 A-3c 先判 partial-sleeve-cash（证据：A 档 hand-size 分支未变，闸只是在其前多一层资金闸）。
  const pPoor = planEntry('A', sigOf({ baseline_price: 25000 }), [{ date: '2026-09-02', open: 25000, close: 25000 }], 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })
  check('A-4：满额池（20000）但价 25000 → 买不起 1 股 → skip insufficient-cash',
    pPoor?.action === 'skip' && pPoor?.reason === 'insufficient-cash',
    JSON.stringify(pPoor))
}

console.log('── A-5 gap = round2((entry−baseline)/baseline×100)（落库价同源；B 档同公式）──')
{
  const bars = [{ date: '2026-09-02', open: 10.3, close: 10.3 }]
  const p = planEntry('A', sigOf({ baseline_price: 10 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })
  check('A-5：gap = 3.0（与落库 entry 10.3 同源复算）', p?.gap === 3, `gap=${p?.gap}`)
  // B 档正例：D2 触发（09-03 前收 90 < floorLower 95）→ 09-04 开盘 88 入场；gap 可正可负（本例为负）
  const pB = planEntry('B', sigOf({ ticker: '600105.SS', baseline_price: 100, price10: -5, price50: 0, price90: 5 }), [
    { date: '2026-09-01', open: 96, close: 96 },
    { date: '2026-09-02', open: 90, close: 90 },
    { date: '2026-09-03', open: 89, close: 89.5 },
    { date: '2026-09-04', open: 88, close: 88 },
  ], 20000, new Set(), CFG, { lotCfg: { lot: 100 }, limitPct: null })
  check('A-5(B 档正例)：D2 触发（前收 90<95）→ 09-04 开盘 88 入场，triggerDay=2；gap=round2(−12)=−12（可负）',
    pB?.action === 'enter' && pB?.triggerDay === 2 && String(pB.bar.date) === '2026-09-04' && pB?.gap === -12,
    JSON.stringify(pB))
}

console.log('── H-1 mark = 最新完整收盘 bar（复权优先；asOf 防前视）──')
{
  const bars = [
    { date: '2026-09-04', open: 93.75, close: 95.9, adjustedClose: 95.9 },
    { date: '2026-09-07', open: 97.65, close: 91.4, adjustedClose: 91.4 },
  ]
  check('H-1：asOf=09-07 → mark=91.4（adjClose 优先）', lastCompleteMarkBar(bars, '2026-09-07')?.price === 91.4)
  check('H-1：asOf=09-06 → 仍 09-04（95.9），不跨 asOf 用迟到 bar', lastCompleteMarkBar(bars, '2026-09-06')?.price === 95.9)
}

console.log('── H-2/H-3 持仓收益率/盈亏额（公式锚；slotOf/equityOf 内联公式同源组合）──')
{
  // 锚定总表公式：pnlPct = round2((mark−entry)/entry×100)（原始值）；pnlAmount = round2(shares×(roundPrice(mark)−roundPrice(entry)))
  const entry = 0.265, markRaw = 0.2588, shares = 10000
  const pnlPct = round2(((markRaw - entry) / entry) * 100)
  check('H-2：pnlPct = round2(−2.339…%) = −2.34（原始值算、显示才取整）', pnlPct === -2.34, `got ${pnlPct}`)
  const pnlAmount = round2(shares * (roundPrice(markRaw) - roundPrice(entry)))
  check('H-3：pnlAmount = round2(10000 × (0.2588−0.265)) = −62（roundPrice 显示级）', pnlAmount === -62, `got ${pnlAmount}`)
  check('H-3 对照：roundPrice(0.2588)=0.2588、roundPrice(0.265)=0.265（<1 均 4 位不抹平）',
    roundPrice(0.2588) === 0.2588 && roundPrice(0.265) === 0.265)
}

console.log('── X-1 E3 到期出场（T+5 收盘；封跌停顺延；EX-4 entry 越期守卫）──')
{
  const mk = (d, o, c) => ({ date: d, open: o, close: c })
  const t = { ticker: 'T.AX', baseline_date: '2026-09-01', entry_bar_date: '2026-09-02' }
  const bars = [
    mk('2026-09-01', 10, 10), mk('2026-09-02', 10.1, 10.2), mk('2026-09-03', 10.3, 10.4),
    mk('2026-09-04', 10.4, 10.5), mk('2026-09-05', 10.5, 10.55), mk('2026-09-06', 10.6, 10.6),
    mk('2026-09-07', 10.65, 10.7),
  ]
  const p = planExit(t, bars, [], CFG, null)
  check('X-1：T+5 = 基线后第 5 根 bar = 09-06 收盘，price=roundPrice(10.6)',
    p?.rule === 't5-close' && String(p.bar.date) === '2026-09-06' && p.price === 10.6, JSON.stringify(p))
  // EX-4：入场顺延越过 T+5（entry=09-06 与到期同 bar）→ 顺延至 entry 后首个收盘 bar（09-07）
  const pGuard = planExit({ ...t, entry_bar_date: '2026-09-06' }, bars, [], CFG, null)
  check('EX-4：entry=09-06（=T+5 到期日）→ 到期 bar ≤ entry → 顺延至 09-07 收盘',
    pGuard?.rule === 't5-close' && String(pGuard.bar.date) === '2026-09-07', JSON.stringify(pGuard))
  // 封跌停（CN ±10%）：09-06 收盘 86.5 ≤ 前收 96.5×0.9+0.02=86.87 → 封板 → 顺延 09-07（91，未封）
  const tCn = { ticker: '000001.SZ', baseline_date: '2026-09-01', entry_bar_date: '2026-09-02' }
  const barsCn = [
    mk('2026-09-01', 100, 100), mk('2026-09-02', 99, 99.5), mk('2026-09-03', 98, 98.5),
    mk('2026-09-04', 97, 97.5), mk('2026-09-05', 96, 96.5), mk('2026-09-06', 90, 86.5),
    mk('2026-09-07', 91, 91),
  ]
  const pSeal = planExit(tCn, barsCn, [], CFG, 0.1)
  check('EX-2(卖出封跌停)：T+5=09-06 收盘 86.5 ≤ floor(96.5×0.9)+0.02 → 封板 → 顺延 09-07 收盘 91',
    pSeal?.rule === 't5-close' && String(pSeal.bar.date) === '2026-09-07' && pSeal.price === 91,
    JSON.stringify(pSeal))
}

console.log('── X-2 E4 提前平仓（同票 down 信号；开盘跌停顺延；roundPrice）──')
{
  const t = { ticker: 'T.AX', baseline_date: '2026-09-01', entry_bar_date: '2026-09-02' }
  const bars = [
    { date: '2026-09-01', open: 10, close: 10 }, { date: '2026-09-02', open: 10.1, close: 9.9 },
    { date: '2026-09-03', open: 8.9, close: 8.8 }, { date: '2026-09-04', open: 9.8, close: 9.9 },
  ]
  const down = [{ id: 'd1', ticker: 'T.AX', t0: '2026-09-02', created_at: '2026-09-02T02:00:00Z', direction: 'down', probability: 0.9 }]
  const pSealed = planExit(t, bars, down, CFG, 0.1)
  // down t0=09-02 → 首候选 bar 09-03：开盘 8.9 ≤ 前收 9.9×0.9+0.02=8.93 → 封跌停 → 跳过 → 09-04 开盘 9.8 成交
  check('X-2：开盘跌停（09-03）封板不可成交 → 顺延 09-04 开盘 9.8（roundPrice 原样）',
    pSealed?.rule === 'early-down' && String(pSealed.bar.date) === '2026-09-04' && pSealed.price === 9.8,
    JSON.stringify(pSealed))
  const pE4 = planExit(t, bars, down, CFG, null)
  check('X-2(无板)：同票 down 信号 → T0 后首 bar 开盘 = 09-03 → 8.9',
    pE4?.rule === 'early-down' && String(pE4.bar.date) === '2026-09-03' && pE4.price === 8.9, JSON.stringify(pE4))
  const pD6 = planExit({ ...t, entry_bar_date: '2026-09-05' }, bars, down, CFG, null)
  check('X-2(D6)：down 出场 bar（09-03）≤ entry（09-05）→ 不适用（继续持有）', pD6 === null, JSON.stringify(pD6))
}

console.log('── X-3/X-4 平仓 pnl 落库价同源 / pnl_pct（dayOutcome 全链路）──')
{
  const bars = [
    { date: '2026-09-01', open: 10, close: 10.2 },
    { date: '2026-09-02', open: 10.3, close: 10.4 },
    { date: '2026-09-03', open: 10.5, close: 10.6 },
    { date: '2026-09-04', open: 10.7, close: 10.8 },
    { date: '2026-09-05', open: 10.9, close: 11 },
    { date: '2026-09-06', open: 11.1, close: 11.2 },
  ]
  const sig = sigOf({ baseline_price: 10 })
  const barByTicker = new Map([['T.AX', bars]])
  const inputs = (dayDate) => ({
    market: 'AX', signals: new Map([['s1', sig]]), downSignals: [], barsByTicker: barByTicker,
    benchCloseByDate: new Map(), baselineOpen: 20000, startDate: '2026-09-04',
  })
  const waitingRow = { trade_id: 't1', account_id: 'AX-A', signal_id: 's1', ticker: 'T.AX', status: 'waiting', name: 'T', remark: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-01', baseline_close: 10, entry_price: null, shares: null, invested: null, pnl: null }
  const l0 = { accounts: { 'AX-A': { cash: deriveCashFromTrades(100000, new Map([['t1', waitingRow]]), 'AX-A') }, 'AX-B': { cash: 100000 } }, trades: new Map([['t1', waitingRow]]) }
  const d1 = dayOutcome(l0, inputs('2026-09-02'), '2026-09-02', CFG)
  check('X-3 前置：09-02 入场 — entry_price=10.3、shares=1941、invested=19992.3',
    round2(d1.trades.get('t1').entry_price) === 10.3 && d1.trades.get('t1').shares === 1941 && round2(d1.trades.get('t1').invested) === 19992.3,
    JSON.stringify(d1.trades.get('t1')))
  const l1 = { accounts: { 'AX-A': { cash: d1.accounts['AX-A'].cash }, 'AX-B': { cash: 100000 } }, trades: new Map([['t1', { ...d1.trades.get('t1'), status: 'open' }]]) }
  const d2 = dayOutcome(l1, inputs('2026-09-06'), '2026-09-06', CFG)
  const closed = d2.trades.get('t1')
  check('X-3：T+5 = 09-06 收盘 11.2 平仓 — exit_price=11.2、pnl=round2((11.2−10.3)×1941)=1746.9（落库价同源）',
    closed?.status === 'closed' && closed?.exit_price === 11.2 && closed?.pnl === 1746.9,
    JSON.stringify(closed))
  check('X-3：回收 = invested+pnl → cash = 100000+1746.9 = 101746.9',
    round2(d2.accounts['AX-A'].cash) === 101746.9, `got ${d2.accounts['AX-A'].cash}`)
  check('X-4：pnl_pct = round2(1746.9/19992.3×100) = 8.74',
    closed?.pnl_pct === 8.74, `got ${closed?.pnl_pct}`)
}

console.log('── C-1 cash 推导（S1 公式更正 2026-09-09：closed 只回 pnl）──')
{
  check('C-1：closed 只回盈亏 — initial 100000 + 500 = 100500（旧式 110500 多计已平仓本金 10000）',
    round2(deriveCashFromTrades(100000, [{ account_id: 'AX-A', status: 'closed', invested: 10000, pnl: 500 }], 'AX-A')) === 100500)
  check('C-1 回归：Σclosed invested 不再计入（+1 笔 closed 只加 pnl）',
    round2(deriveCashFromTrades(100000, [
      { account_id: 'AX-A', status: 'closed', invested: 19994.22, pnl: 412.86 },
      { account_id: 'AX-A', status: 'closed', invested: 19985.56, pnl: 562.68 },
    ], 'AX-A')) === 100975.54)
  check('C-1：waiting/skipped/expired 零动账（恒等 initial）',
    deriveCashFromTrades(100000, [
      { account_id: 'AX-A', status: 'waiting', invested: null },
      { account_id: 'AX-A', status: 'skipped', invested: 9999 },
      { account_id: 'AX-A', status: 'expired', invested: 9999 },
    ], 'AX-A') === 100000)
}

console.log('── C-2 权益快照 = round2(cash + Σshares×mark)（原始 mark）──')
{
  const l = { accounts: { 'AX-A': { cash: 80007.7 }, 'AX-B': { cash: 100000 } }, trades: new Map() }
  const out = dayOutcome(l, {
    market: 'AX', signals: new Map(), downSignals: [],
    barsByTicker: new Map(), benchCloseByDate: new Map(), baselineOpen: 20000, startDate: '2026-09-04',
  }, '2026-09-03', CFG)
  const snap = out.snapshots.find((s) => s.accountId === 'AX-A')
  check('C-2：空仓快照 positionsValue=0、equity=round2(cash+0)=80007.7',
    snap != null && snap.positionsValue === 0 && snap.equity === 80007.7, JSON.stringify(out.snapshots))
}

console.log('── C-3 基准折算 = round2(100000 × close/baselineOpen)──')
{
  const inputs = {
    market: 'AX', signals: new Map(), downSignals: [], barsByTicker: new Map(),
    benchCloseByDate: new Map([['2026-09-02', 21000]]), baselineOpen: 20000, startDate: '2026-09-04',
  }
  const l = { accounts: { 'AX-A': { cash: 100000 }, 'AX-B': { cash: 100000 } }, trades: new Map() }
  const out = dayOutcome(l, inputs, '2026-09-02', CFG)
  const bench = out.snapshots.find((s) => s.accountId === 'AX-BENCH')
  check('C-3：BENCH equity = round2(100000×21000/20000) = 105000', bench != null && bench.equity === 105000,
    JSON.stringify(out.snapshots))
}

console.log('── W-1 周指标（geomean/年化三档）──')
{
  const cfg = { metricMinWeeksMean: 2, metricMinWeeksAnnual: 8 }
  const five = Array.from({ length: 5 }, () => ({ equity: 100000 }))
  const w4 = computeWeekRates(five, cfg)
  check('W-1：n=4 → geo=0、annualized null、extrapolated:true（外推带 4≤N<8）',
    w4.count === 4 && w4.geoMeanPct === 0 && w4.annualizedPct === null && w4.extrapolated === true,
    JSON.stringify(w4))
  const nine = Array.from({ length: 9 }, () => ({ equity: 100000 }))
  const w8 = computeWeekRates(nine, cfg)
  check('W-1：n=8 → annualized=0 正常显示、extrapolated:false', w8.count === 8 && w8.annualizedPct === 0 && w8.extrapolated === false,
    JSON.stringify(w8))
  const w0 = computeWeekRates([{ equity: 100000 }], cfg)
  check('W-1：n=0（N=1）→ sufficient:false（「数据积累中」）', w0.count === 0 && w0.sufficient === false && w0.geoMeanPct === null,
    JSON.stringify(w0))
}

console.log('── W-3 占本周（绝对权重分母；2026-09-08 修复——原分母=周净变动 43.95 → 805% 荒谬值）──')
{
  // 真实案例（AX-A，本地库实测）：realized 1286.12（ILU 353.88/NAB 98.99/NHC 833.25）
  // + unrealized −1242.17（FEX −370.37/HMX −888.89/PDN +17.09）= 周净 +43.95；
  // W-3 分母 = Σ|全部归因额| = 2562.47（非 43.95）；ILU = 353.88/2562.47 = 13.81%
  const rows = [
    { ticker: 'ILU', realized: 353.88, unrealized: null },
    { ticker: 'NAB', realized: 98.99, unrealized: null },
    { ticker: 'NHC', realized: 833.25, unrealized: null },
    { ticker: 'FEX', realized: null, unrealized: -370.37 },
    { ticker: 'HMX', realized: null, unrealized: -888.89 },
    { ticker: 'PDN', realized: null, unrealized: 17.09 },
  ]
  const net = rows.reduce((s, r) => s + (r.realized ?? 0) + (r.unrealized ?? 0), 0)
  const denomAbs = rows.reduce((s, r) => s + Math.abs(r.realized ?? 0) + Math.abs(r.unrealized ?? 0), 0)
  const shareOf = (r) => (denomAbs > 0 ? ((r.realized ?? 0) + (r.unrealized ?? 0)) / denomAbs * 100 : null)
  check('W-3：净变动 43.95 极小时不再作分母——denomAbs = 2562.47', round2(net) === 43.95 && denomAbs === 2562.47,
    `net=${net} denomAbs=${denomAbs}`)
  const ilu = shareOf(rows[0])
  check('W-3：ILU 占本周 = 353.88/2562.47 = 13.81% → 显示 13.8%（旧分母 43.95 → 805% 荒谬值）',
    Math.abs(ilu - 13.8101) < 0.001 && Number(ilu.toFixed(1)) === 13.8, `ilu=${ilu}`)
  check('W-3：旧口径（net 分母）为荒谬锚——353.88/43.95 = 805.2%', round2(353.88 / 43.95 * 100) === 805.19)
  const shareWith = (rowSet, r) => {
    const d = rowSet.reduce((s, x) => s + Math.abs(x.realized ?? 0) + Math.abs(x.unrealized ?? 0), 0)
    return d > 0 ? ((r.realized ?? 0) + (r.unrealized ?? 0)) / d * 100 : null
  }
  check('W-3：分母 = 0（无归因行）→ null（「—」）；分子 0 → 0.0% 中性',
    shareWith([], { realized: 0, unrealized: 0 }) === null
    && shareWith(rows, { realized: 0, unrealized: null }) === 0)
  const sharePdn = shareOf(rows[5])
  check('W-3：PDN（正贡献小笔）= 17.09/2562.47 = 0.67% > 0（带符号分子，正负保留）',
    Math.abs(sharePdn - 0.6669) < 0.001, `pdn=${sharePdn}`)
}

console.log('── W-2 周收益归因（窗口内建仓未实现 = shares×mark−invested；B11 冻结）──')
{
  // B11 防御：两账户（A/B）周锚点都需 ≥2（本账户缺则整体冻结）——与账本语义一致（归因按账户独立分解）
  const wk2 = [
    { bar_date: '2026-09-04', public: 1, equity: 100000 },
    { bar_date: '2026-09-11', public: 1, equity: 100000 },
  ]
  const snapByAcct = new Map([['AX-A', wk2], ['AX-B', wk2]])
  const tradesRaw = [{ account_id: 'AX-A', ticker: 'T.AX', status: 'open', entry_bar_date: '2026-09-05', shares: 100, invested: 1000, entry_price: 10, name: 'T', pnl: null }]
  const bars = new Map([['T.AX', [
    { date: '2026-09-04', close: 9.5 }, { date: '2026-09-05', close: 10 }, { date: '2026-09-11', close: 10.6 },
  ]]])
  const attr = computeWeeklyAttribution({ market: 'AX', snapByAcct, tradesRaw, barsByTicker: bars, nameByTicker: new Map() })
  check('W-2：窗口内建仓未实现 = 100×10.6 − 1000 = 60', attr != null && attr.accounts[0].rows.length === 1
    && attr.accounts[0].rows[0].unrealized === 60 && attr.accounts[0].total === 60, JSON.stringify(attr))
  const attrClosed = computeWeeklyAttribution({
    market: 'AX', snapByAcct, barsByTicker: bars, nameByTicker: new Map(),
    tradesRaw: [{ account_id: 'AX-A', ticker: 'T.AX', status: 'closed', entry_bar_date: '2026-09-05', exit_bar_date: '2026-09-11', shares: 100, invested: 1000, pnl: 150, name: 'T' }],
  })
  check('W-2：窗口内建仓已实现 = pnl 整笔 150', attrClosed != null && attrClosed.accounts[0].rows[0].realized === 150,
    JSON.stringify(attrClosed))
  // B11：entry ≤ W_prev 缺 mark(W_prev=09-04) → 冻结 null
  const barsNoPrev = new Map([['T.AX', [{ date: '2026-09-05', close: 10 }, { date: '2026-09-11', close: 10.6 }]]])
  const attrFrozen = computeWeeklyAttribution({
    market: 'AX', snapByAcct, barsByTicker: barsNoPrev, nameByTicker: new Map(),
    tradesRaw: [{ account_id: 'AX-A', ticker: 'T.AX', status: 'open', entry_bar_date: '2026-09-01', shares: 100, invested: 1000, entry_price: 9, name: 'T', pnl: null }],
  })
  check('W-2(B11)：周前 mark 缺失 → null（归因数据生成中，不假数）', attrFrozen === null, JSON.stringify(attrFrozen))
}

console.log('── O-1 队列金额/排序投影锚 ──')
{
  const sig = sigOf({ id: 'x-exit', ticker: '9888.HK', t0: '2026-09-01', baseline_price: 96, baseline_date: '2026-08-31' })
  const openRow = {
    trade_id: 'tx', account_id: 'HK-A', signal_id: 'x-exit', ticker: '9888.HK', status: 'open', name: '9888',
    remark: '', signal_at: '', direction: 'up', probability: 0.9, horizon_days: 5,
    baseline_date: '2026-08-31', baseline_close: 96, entry_bar_date: '2026-09-01', entry_price: 96,
    budget: 20000, shares: 200, invested: 19200, pnl: null,
  }
  const bars = new Map([['9888.HK', ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04'].map((d) => ({ date: d, open: 96, close: 95 }))]])
  const b = buildPendingOps({
    asOfDate: '2026-09-04', signals: new Map(), downSignals: [], barsByTicker: bars,
    ledgerTrades: [openRow], accounts: { A: { cash: 80000 }, B: { cash: 100000 } }, cfg: CFG,
  })
  const op = b.ops.find((o) => o.action === 'exitDue')
  check('O-1：exitDue amount = round2(200×95) = 19000（估算，标注）', op != null && op.amount === 19000, JSON.stringify(op))
}

console.log('── EX-2 涨停封板（买入方向顺延，封板日计入 E5 进度）──')
{
  const bars = [
    { date: '2026-09-01', open: 100, close: 100 },
    { date: '2026-09-02', open: 110.02, close: 110 },
    { date: '2026-09-03', open: 110.5, close: 111 },
  ]
  const p = planEntry('A', sigOf({ ticker: '600519.SS', baseline_price: 100 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 100 }, limitPct: 0.1 })
  check('EX-2：09-02 开盘 110.02 ≥ cap(110)−0.02 封板 → 顺延 09-03（scanK=2）',
    p?.action === 'enter' && String(p.bar.date) === '2026-09-03' && p.scanK === 2, JSON.stringify(p))
}

console.log('── EX-3 新上市/无前收 → 不判封板（可成交）──')
{
  const bars = [{ date: '2026-09-02', open: 110, close: 110 }]
  const p = planEntry('A', sigOf({ ticker: '600519.SS', baseline_price: 100 }), bars, 20000, new Set(), CFG, { lotCfg: { lot: 100 }, limitPct: 0.1 })
  check('EX-3：无前收（idx≤0）→ sealedUpOpen=false → 09-02 可成交',
    p?.action === 'enter' && String(p.bar.date) === '2026-09-02', JSON.stringify(p))
}

console.log('── C-4 展示口径重算（equityOfAccount/slotsOfAccount，2026-09-09 导出纯函数）──')
{
  const snapByAcct = new Map([
    ['AX-A', [{ bar_date: '2026-09-08', equity: 999, cash: 2148.53, positions_value: 0, public: 1 }]],
  ])
  const tradesRaw = [
    { account_id: 'AX-A', status: 'open', ticker: 'FEX.AX', entry_bar_date: '2026-09-07', entry_price: 0.265, shares: 74074, invested: 19999.98, baseline_close: 0.28, baseline_date: '2026-09-04', name: 'FEX' },
    { account_id: 'AX-A', status: 'closed', ticker: 'ILU.AX', entry_bar_date: '2026-09-01', exit_bar_date: '2026-09-07', entry_price: 6.78, exit_price: 6.92, shares: 2949, invested: 19994.22, pnl: 412.86, name: 'ILU' },
  ]
  const markBarOf = (t) => (t === 'FEX.AX' ? { date: '2026-09-08', price: 0.25 } : null)
  const eq = equityOfAccount('AX-A', { snapByAcct, tradesRaw, markBarOf, asOf: '2026-09-08' })
  check('C-4：equity = round2(cash + Σ shares×mark)（恒等式）',
    eq != null && eq.cash === 2148.53 && eq.positionsValue === round2(74074 * 0.25)
    && eq.value === round2(2148.53 + 74074 * 0.25) && eq.markDate === '2026-09-08',
    JSON.stringify(eq))
  // 无完整 bar → 入场价回退（H-1/C-4 例外）；入场价亦不可用 → markNote 点名且该仓不计入
  const eqFb = equityOfAccount('AX-A', { snapByAcct, tradesRaw, markBarOf: () => null, asOf: '2026-09-08' })
  check('C-4：无完整收盘 bar → 按入场价标记（positionsValue = Σ shares×entry_price）',
    eqFb?.positionsValue === round2(74074 * 0.265), JSON.stringify(eqFb))
  const eqBad = equityOfAccount('AX-A', {
    snapByAcct, tradesRaw: [{ ...tradesRaw[0], entry_price: null }], markBarOf: () => null, asOf: '2026-09-08',
  })
  check('C-4：无 bar 且入场价不可用 → markNote 点名 ticker（该仓不计入 positionsValue）',
    eqBad?.positionsValue === 0 && /FEX\.AX/.test(String(eqBad?.markNote)), JSON.stringify(eqBad))
  // 槽位表：价格 roundPrice（0.265 保 4 位）、盈亏额 round2、earlyDown 注入
  const slots = slotsOfAccount('AX-A', { tradesRaw, markBarOf, earlyDownOf: (t) => t === 'FEX.AX' })
  check('C-4(slot)：entryPrice=0.2650 保 4 位、markPrice=0.25、pnlPct=round2((0.25−0.265)/0.265×100)=−5.66',
    slots.length === 1 && slots[0].entryPrice === 0.265 && slots[0].markPrice === 0.25
    && slots[0].pnlPct === -5.66 && slots[0].pnlAmount === round2(74074 * (0.25 - 0.265))
    && slots[0].earlyDownSignal === true,
    JSON.stringify(slots))
}

console.log('── C-5 周环比 / 基准对照（weekPairOf，2026-09-09 导出纯函数）──')
{
  const snapByAcct = new Map([
    ['AX-A', [
      { bar_date: '2026-09-04', equity: 100000, public: 1 },
      { bar_date: '2026-09-11', equity: 101000, public: 1 },
    ]],
    ['AX-BENCH', [
      { bar_date: '2026-09-04', equity: 100000, public: 1 },
      { bar_date: '2026-09-11', equity: 100500, public: 1 },
    ]],
  ])
  // 空仓 + 快照无 cash 列 → equityOfAccount 退快照 equity（= 冻结值），故本例 cur 与冻结一致；
  // benchCur 显式传「无读时基准锚」（live:false）→ 基准腿吃冻结 BENCH 末点（100,500）
  const ctxEmpty = { tradesRaw: [], markBarOf: () => null, asOf: '2026-09-11', benchCur: { value: null, date: null, live: false } }
  const wk = weekPairOf('AX-A', snapByAcct, 'AX', ctxEmpty)
  check('C-5：pct=+1.00、amount=+1000、basePct=+0.50、vsBench=+0.50（点数差）',
    wk.pct === 1 && wk.amount === 1000 && wk.basePct === 0.5 && round2(wk.pct - wk.basePct) === 0.5 && wk.sufficient === true,
    JSON.stringify(wk))
  const wk1 = weekPairOf('AX-A', new Map([['AX-A', [{ bar_date: '2026-09-04', equity: 100000, public: 1 }]]]), 'AX', ctxEmpty)
  check('C-5：周锚点 <2 → sufficient:false、pct/amount null（显示「—」）',
    wk1.sufficient === false && wk1.pct === null && wk1.amount === null, JSON.stringify(wk1))
  // C-5d（BENCH 末点读时重算）：基准腿走 benchCur（读时折算），非冻结 BENCH 末点
  // 守卫：benchCur 日期与本草案当前锚点不一致 / live=false → 回退冻结值；ctx 缺 benchCur 键 → 抛。
  const benchCurLive = { value: 101000, date: '2026-09-11', live: true }
  const wkBenchLive = weekPairOf('AX-A', snapByAcct, 'AX', { ...ctxEmpty, benchCur: benchCurLive })
  check('C-5d：basePct 走读时基准锚（101,000/100,000 → +1.00），非冻结末点（+0.50）',
    wkBenchLive.basePct === 1 && wkBenchLive.pct === 1, JSON.stringify(wkBenchLive))
  const wkBenchHist = weekPairOf('AX-A', snapByAcct, 'AX', { ...ctxEmpty, benchCur: { value: 101000, date: '2026-09-04', live: true } })
  check('C-5d：benchCur 日期 ≠ 本对当前锚点日 → 回退冻结末点（basePct=+0.50）',
    wkBenchHist.basePct === 0.5, JSON.stringify(wkBenchHist))
  let threw = false
  try { weekPairOf('AX-A', snapByAcct, 'AX', { tradesRaw: [], markBarOf: () => null, asOf: '2026-09-11' }) } catch { threw = true }
  check('C-5d：ctx 缺 benchCur → 抛（拒绝静默退回冻结基准口径）', threw === true)

  // C-5b（四处同源收口）：当前锚点读时重算，prev 冻结不动。
  // 场景 = 快照写入时 mark 滞后（快照 100,500），事后重算 101,000（cash 80,000 + 20,000 股 × 1.05）。
  const snapStale = new Map([['AX-A', [
    { bar_date: '2026-09-04', equity: 100000, cash: 100000, positions_value: 0, public: 1 },
    { bar_date: '2026-09-11', equity: 100500, cash: 80000, positions_value: 20500, public: 1 },
  ]]])
  const tradesOpen = [{ account_id: 'AX-A', status: 'open', ticker: 'FEX.AX', entry_bar_date: '2026-09-07', entry_price: 1, shares: 20000, invested: 20000 }]
  const ctxStale = { tradesRaw: tradesOpen, markBarOf: (t) => (t === 'FEX.AX' ? { date: '2026-09-11', price: 1.05 } : null), asOf: '2026-09-11', benchCur: { value: null, date: null, live: false } }
  const anchor = currentAnchorOf('AX-A', { snapByAcct: snapStale, ...ctxStale })
  check('C-5b：当前锚点 = 读时重算 101,000（非冻结 100,500）、live=true',
    anchor.value === 101000 && anchor.live === true && anchor.date === '2026-09-11', JSON.stringify(anchor))
  const wkStale = weekPairOf('AX-A', snapStale, 'AX', ctxStale)
  check('C-5b：pct/amount 走读时值（+1.00 / +1000），非冻结口径（+0.50 / +500）——与账户卡/曲线末点/累计盈亏同源',
    wkStale.pct === 1 && wkStale.amount === 1000 && wkStale.basePct === null && wkStale.sufficient === true, JSON.stringify(wkStale))
  // C-5c：守卫——末点 public 锚点日期 ≠ equityOfAccount.barDate（引擎又处理了更晚的非 public 日）
  // → 该末点是历史，保持冻结值（与前端 curvesForChart 同一守卫）。
  const snapOlder = new Map([['AX-A', [
    { bar_date: '2026-09-04', equity: 100000, cash: 100000, positions_value: 0, public: 1 },
    { bar_date: '2026-09-11', equity: 100500, cash: 80000, positions_value: 20500, public: 1 },
    { bar_date: '2026-09-12', equity: 100900, cash: 80000, positions_value: 20900, public: 0 },
  ]]])
  const anchorHist = currentAnchorOf('AX-A', { snapByAcct: snapOlder, ...ctxStale })
  check('C-5c：末点非「当前已处理日」→ 回退冻结值 100,500（live=false，审计链不回溯）',
    anchorHist.value === 100500 && anchorHist.live === false, JSON.stringify(anchorHist))
  const wkHist = weekPairOf('AX-A', snapOlder, 'AX', ctxStale)
  check('C-5c：对应周环比走冻结末点（+0.50 / +500）', wkHist.pct === 0.5 && wkHist.amount === 500, JSON.stringify(wkHist))
}

console.log('── C-3b BENCH 折算与当前锚点（benchEquityOf / benchAnchorOf，2026-09-12 PM 批读时重算）──')
{
  check('C-3b：benchEquityOf = round2(100000×21000/20000) = 105000（写读同一实现）',
    benchEquityOf(21000, 20000) === 105000, String(benchEquityOf(21000, 20000)))
  check('C-3b：close/baselineOpen 非法 → null（close=0 / open=null / NaN）',
    benchEquityOf(0, 20000) === null && benchEquityOf(21000, null) === null && benchEquityOf('x', 20000) === null,
    JSON.stringify([benchEquityOf(0, 20000), benchEquityOf(21000, null), benchEquityOf('x', 20000)]))
  const snapBench = new Map([['AX-BENCH', [
    { bar_date: '2026-09-04', equity: 100000, public: 1 },
    { bar_date: '2026-09-11', equity: 98800, public: 1 },
  ]]])
  // 冻结末点 98,800（写入时用的盘中值）→ 读时按现表 close 重算：100000×9010/9000 = 100111.11
  const bcLive = benchAnchorOf('AX-BENCH', snapBench, { asOf: '2026-09-11', benchClose: 9010, baselineOpen: 9000 })
  check('C-3b：末点=当前已处理日 → 读时折算 100,111.11（live=true，非冻结 98,800）',
    bcLive.value === 100111.11 && bcLive.live === true && bcLive.date === '2026-09-11', JSON.stringify(bcLive))
  const bcHist = benchAnchorOf('AX-BENCH', snapBench, { asOf: '2026-09-12', benchClose: 9010, baselineOpen: 9000 })
  check('C-3b：末点非当前已处理日 → 回退冻结 98,800（live=false，历史点不动）',
    bcHist.value === 98800 && bcHist.live === false, JSON.stringify(bcHist))
  const bcBad = benchAnchorOf('AX-BENCH', snapBench, { asOf: '2026-09-11', benchClose: null, baselineOpen: 9000 })
  check('C-3b：读时 close 缺失 → 回退冻结 98,800（不显空/不猜）',
    bcBad.value === 98800 && bcBad.live === false, JSON.stringify(bcBad))
}

console.log('── R4 复权启用判定（全序列皆 adj 才启用，2026-09-09 裁决）──')
{
  const allAdj = [
    { date: '2026-09-01', open: 10, close: 10.5, adjustedClose: 9.8 },
    { date: '2026-09-02', open: 10.6, close: 11, adjustedClose: 10.3 },
  ]
  const mixed = [
    { date: '2026-09-01', open: 10, close: 10.5 },
    { date: '2026-09-02', open: 10.6, close: 11, adjustedClose: 10.3 },
  ]
  check('R4：全序列皆 adj → true（entry/mark 同基准）', useAdjustedOf(allAdj) === true)
  check('R4：混段（前段无 adj）→ false（整体退 raw，单笔内口径自洽）', useAdjustedOf(mixed) === false)
  check('R4：空序列/含非法 adj → false（诚实不启用）',
    useAdjustedOf([]) === false && useAdjustedOf([{ date: '2026-09-01', open: 1, close: 1, adjustedClose: 0 }]) === false)
  // 混段序列入场价 = raw open（不再 adjOpen 折算）
  const p = planEntry('A', sigOf({ baseline_price: 10 }), mixed, 20000, new Set(), CFG, { lotCfg: { lot: 1 }, limitPct: null })
  check('R4：混段序列 entry_price = raw open 10.6（旧判据会折算为 10.6×10.3/11=9.93）',
    p?.action === 'enter' && p.price === 10.6, JSON.stringify(p))
}

console.log('── R5 E5 超窗判据 = 自然日（停牌僵尸行到期 expire）──')
{
  // 停牌：锚后无任何 bar，处理日已越过 21 自然日窗口 → expire data-gap（旧口径按 bar 计数永不超窗）
  const haltBars = [{ date: '2026-08-01', open: 10, close: 10 }]
  const pHalt = planEntry('A', sigOf({ t0: '2026-08-01', baseline_date: '2026-07-31', baseline_price: 10 }), haltBars, 20000, new Set(), CFG,
    { lotCfg: { lot: 1 }, limitPct: null, dayDate: '2026-09-07' })
  check('R5：停牌票（锚后无 bar）+ 处理日 > 窗口 → expire data-gap',
    pHalt?.action === 'expire' && pHalt?.reason === 'data-gap', JSON.stringify(pHalt))
  // 窗口内（处理日距锚 ≤21 自然日）→ 仍 wait（不误杀）
  const pWait = planEntry('A', sigOf({ t0: '2026-08-01', baseline_date: '2026-07-31', baseline_price: 10 }), haltBars, 20000, new Set(), CFG,
    { lotCfg: { lot: 1 }, limitPct: null, dayDate: '2026-08-20' })
  check('R5：窗口内（08-20 距锚 20 自然日）→ wait（不误杀）',
    pWait?.action === 'wait', JSON.stringify(pWait))
  // bar 超窗：首个可成交 bar 落在窗口外 → expire（即使存在）
  const lateBars = [
    { date: '2026-08-01', open: 10, close: 10 },
    { date: '2026-09-01', open: 11, close: 11 },
  ]
  const pLate = planEntry('A', sigOf({ t0: '2026-08-01', baseline_date: '2026-07-31', baseline_price: 10 }), lateBars, 20000, new Set(), CFG,
    { lotCfg: { lot: 1 }, limitPct: null, dayDate: '2026-09-01' })
  check('R5：首个可成交 bar 已超窗（09-01 距锚 32 日）→ expire data-gap',
    pLate?.action === 'expire' && pLate?.reason === 'data-gap', JSON.stringify(pLate))
  // B 档僵尸：判定日不足 + 处理日超窗 → expire
  const pBz = planEntry('B', sigOf({ t0: '2026-08-01', baseline_date: '2026-07-31', baseline_price: 10 }), haltBars, 20000, new Set(), CFG,
    { lotCfg: { lot: 1 }, limitPct: null, dayDate: '2026-09-07' })
  check('R5：B 档判定日不足 + 超窗 → expire data-gap', pBz?.action === 'expire' && pBz?.reason === 'data-gap', JSON.stringify(pBz))
}

console.log('── S4 收盘确认闸（isMarketClosedOn，2026-09-09 裁决）──')
{
  const now = new Date('2026-09-09T04:56:00Z') // 12:56 Sydney / 10:56 HKT（三市场盘中）
  check('S4：AX 09-08（过去日）→ 已确认', isMarketClosedOn('AX', '2026-09-08', now) === true)
  check('S4：AX/HK/CN 09-09（当日未收盘）→ 未确认（不推进游标）',
    isMarketClosedOn('AX', '2026-09-09', now) === false
    && isMarketClosedOn('HK', '2026-09-09', now) === false
    && isMarketClosedOn('CN', '2026-09-09', now) === false)
  const eod = new Date('2026-09-09T15:59:00Z') // 23:59 HKT（三市场均已收盘）
  check('S4：EOD 后三市场 09-09 → 已确认',
    isMarketClosedOn('AX', '2026-09-09', eod) === true
    && isMarketClosedOn('HK', '2026-09-09', eod) === true
    && isMarketClosedOn('CN', '2026-09-09', eod) === true)
  check('S4：未知市场 → null（诚实不设闸）', isMarketClosedOn('US', '2026-09-09', now) === null)
}

console.log('── S1/S2 恒等式：逐日累加 ≡ 日快照 cash（现金双算探针）──')
{
  // 两日重放：09-02 入场（invested 19992.3）→ 09-06 平仓（pnl 1746.9）；逐笔动账 vs deriveCash 对拍
  const cfg = { ...CFG }
  const bars = [
    { date: '2026-09-01', open: 10, close: 10.2 },
    { date: '2026-09-02', open: 10.3, close: 10.4 },
    { date: '2026-09-03', open: 10.5, close: 10.6 },
    { date: '2026-09-04', open: 10.8, close: 11 },
    { date: '2026-09-05', open: 11.1, close: 11.15 },
    { date: '2026-09-06', open: 11.15, close: 11.2 },
  ]
  const sig = sigOf({ id: 's1', t0: '2026-09-01', baseline_date: '2026-09-01', baseline_price: 10 })
  const mkInputs = () => ({ market: 'AX', signals: new Map([['s1', sig]]), downSignals: [], barsByTicker: new Map([['T.AX', bars]]), benchCloseByDate: new Map(), baselineOpen: 20000, startDate: '2026-09-04' })
  const waiting = { trade_id: 't1', account_id: 'AX-A', signal_id: 's1', ticker: 'T.AX', status: 'waiting', name: 'T', remark: '', direction: 'up', probability: 0.9, horizon_days: 5, baseline_date: '2026-09-01', baseline_close: 10, entry_price: null, shares: null, invested: null, pnl: null }
  let ledger = { accounts: { 'AX-A': { cash: 100000 }, 'AX-B': { cash: 100000 } }, trades: new Map([['t1', waiting]]) }
  let lastSnap = null
  for (const d of ['2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05', '2026-09-06']) {
    const out = dayOutcome(ledger, mkInputs(), d, cfg)
    lastSnap = out.snapshots.find((s) => s.accountId === 'AX-A')
    // 恒等式 1：日快照 equity = round2(cash + positionsValue)
    check(`S1 恒等式：${d} equity = round2(cash + positionsValue)`,
      lastSnap.equity === round2(lastSnap.cash + lastSnap.positionsValue),
      `equity=${lastSnap.equity} cash=${lastSnap.cash} pv=${lastSnap.positionsValue}`)
    ledger = { accounts: out.accounts, trades: new Map([...out.trades].map(([k, v]) => [k, { ...v, _dirty: false }])) }
  }
  // 恒等式 2：推导现金 ≡ 最后一根快照 cash（closed 只回 pnl）
  const derived = deriveCashFromTrades(100000, ledger.trades, 'AX-A')
  check('S1 恒等式：deriveCashFromTrades ≡ 末快照 cash（逐笔动账与推导同源）',
    round2(derived) === round2(lastSnap.cash), `derived=${round2(derived)} snap=${lastSnap.cash}`)
  // 平仓后仍持有其他仓时也不漂移（closed 本金不重复计）
  check('S1：末快照 cash = 100000 − Σopen invested + Σclosed pnl',
    round2(lastSnap.cash) === round2(100000 + Number(ledger.trades.get('t1').pnl)), `cash=${lastSnap.cash}`)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
