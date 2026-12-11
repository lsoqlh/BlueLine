/**
 * 契约形状 mock（端点未就绪时演示/用，URL `?mock=full|sparse|1` 才启用——生产零走样，
 * 失败/404 诚实不渲染，绝不静默假数据）。
 * 全部基于 契约形状；数据确定性（零随机）。
 * 扩市场：mock 按市场解析（mockFor）——hk 有 full/sparse 两态；cn/ax 为新市场，
 * 只有 sparse 形态（已起账零交易，首月零笔属预期，见 ——不为演示伪造曲线/交易）。 */
import type { PfMarket, PortfolioState, PfCurve, PfTrade } from './types'

function weeklyCurve(start: string, pcts: number[]): PfCurve['points'] {
  // 每点：上一周值 × (1 + 周涨跌幅%)；日期顺序 +7 天（mock 周粒度，非真实交易日历）
  const out: { date: string; equity: number; public: number }[] = []
  let eq = 100000
  pcts.forEach((p, i) => {
    eq = i === 0 ? 100000 : eq * (1 + p / 100)
    out.push({ date: start, equity: Math.round(eq * 100) / 100, public: 1 })
    const d = new Date(`${start}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() + 7 * (i + 1))
    start = d.toISOString().slice(0, 10)
  })
  return out
}

const A_PCTS = [0, 0.44, 1.65, -0.39, 2.16, -0.86, 3.20, 1.60, -0.74, 2.51, -0.45, 2.46]
const B_PCTS = [0, 0.01, 0.49, -0.20, 0.90, -0.40, 1.59, 1.07, -0.39, 1.54, -0.48, 1.53]
const BENCH_PCTS = [0, 1.10, -1.29, 1.10, 1.49, -0.88, 2.46, 1.06, -0.76, 1.82, -0.47, 1.32]

// gate：四个 mock 态共用——**形状照契约逐字段镜像**（真源 server/limits.mjs
// candidatePercentile=0.72 → 服务端派生 topPercent=28，见 server/portfolio.mjs gateConfigOf）。
// 这里是契约夹具、不是渲染源：口径数字由组件读契约渲染（format.ts gateClauseOf），走
// `?mock=full|sparse` 时口径文案与「绝对态」分支才可验。
const MOCK_GATE_PERCENTILE: PortfolioState['gate'] = { mode: 'percentile', candidatePercentile: 0.72, topPercent: 28, confidenceMin: null }

/** 完整演示态：五槽、三线曲线、两档指标（周快照 N=12 ≥ 8 → 年化正常显示无外推标注） */
export const MOCK_FULL: PortfolioState = {
  status: 'ok',
  market: 'hk',
  gate: MOCK_GATE_PERCENTILE,
  asOf: '2026-11-20',
  accounts: [
    {
      id: 'A', name: '主盘', currency: 'HKD',
      equity: { value: 112300, cash: 43940, positionsValue: 68360, barDate: '2026-11-20' },
      weekChange: { pct: 0.44, amount: 440, basePct: 0.2, sufficient: true },
      vsBenchmarkPct: 4.85,
      closedCount: 4,
      slots: [
        // pnlAmount 与台账同源：(现价−入场)×股数 — 0700 52 股 / 3690 144 股 / 0857 2898 股
        // entryDate 与台账 entry.barDate 同源（两择：契约 slot.entryDate ?? 台账 open 仓兜底）
        // baselineClose/baselineDate 与台账 signal.baselinePrice/baselineDate 同源（预测价 = 信号参考价）
        // name_zh = 中文名（displayName 优先；name 作回退——mock 同时携带以体现 name_zh ?? name 口径）
        { slot: 1, ticker: '0700.HK', name: '腾讯控股', name_zh: '腾讯控股', entryPrice: 381.2, markPrice: 386.1, pnlPct: 1.29, earlyDownSignal: true, pnlAmount: 254.8, entryDate: '2026-09-07', baselineClose: 380.0, baselineDate: '2026-09-04' },
        { slot: 2, ticker: '3690.HK', name: '美团-W', name_zh: '美团-W', entryPrice: 138.5, markPrice: 136.3, pnlPct: -1.59, earlyDownSignal: false, pnlAmount: -316.8, entryDate: '2026-09-14', baselineClose: 138.0, baselineDate: '2026-09-11' },
        { slot: 3, ticker: '0857.HK', name: '中石油', name_zh: '中石油', entryPrice: 6.9, markPrice: 7.05, pnlPct: 2.17, earlyDownSignal: false, pnlAmount: 434.7, entryDate: '2026-10-05', baselineClose: 6.85, baselineDate: '2026-10-02' },
      ],
    },
    {
      id: 'B', name: '观察盘', currency: 'HKD',
      equity: { value: 106390, cash: 49800, positionsValue: 56590, barDate: '2026-11-20' },
      weekChange: { pct: 0.6, amount: 601.2, basePct: 0.2, sufficient: true },
      vsBenchmarkPct: -1.21,
      closedCount: 2,
      // B 也挂 slots（B 盘「现在」持仓贡献行需真实值）——bar 仍只消费 A
      slots: [
        { slot: 1, ticker: '1211.HK', name: '比亚迪股份', name_zh: '比亚迪股份', entryPrice: 280.4, markPrice: 288.75, pnlPct: 2.98, earlyDownSignal: false, pnlAmount: 601.2, entryDate: '2026-11-16', baselineClose: 278.0, baselineDate: '2026-11-12' },
      ],
      triggerStats: { candidates: 6, triggered: 2, expired: 4, rate: 0.33 },
    },
  ],
  benchmark: { name: '恒生指数', baselineDate: '2026-09-04', baselineOpen: 17820.5 },
  curves: [
    { accountId: 'A', points: weeklyCurve('2026-09-04', A_PCTS) },
    { accountId: 'B', points: weeklyCurve('2026-09-04', B_PCTS) },
    { accountId: 'BENCH', points: weeklyCurve('2026-09-04', BENCH_PCTS) },
  ],
  trades: [
    // A 当前持仓
    { tradeId: 'a-0700', accountId: 'A', status: 'open', ticker: '0700.HK', name: '腾讯控股',
      signal: { id: 'sig-0700-up', direction: 'up', baselinePrice: 380.0, baselineDate: '2026-09-04', generatedAt: '2026-09-04T06:30:00Z', horizonDays: 5, verdict: null },
      entry: { barDate: '2026-09-07', field: 'open', price: 381.2, budget: 20000, shares: 52 },
      exit: null, B: null, pnl: null, gap: 0.32, skipReason: null },
    { tradeId: 'a-3690', accountId: 'A', status: 'open', ticker: '3690.HK', name: '美团-W',
      signal: { id: 'sig-3690-up', direction: 'up', baselinePrice: 138.0, baselineDate: '2026-09-11', generatedAt: '2026-09-10T03:10:00Z', horizonDays: 5, verdict: null },
      entry: { barDate: '2026-09-14', field: 'open', price: 138.5, budget: 20000, shares: 144 },
      exit: null, B: null, pnl: null, gap: 0.36, skipReason: null },
    { tradeId: 'a-0857', accountId: 'A', status: 'open', ticker: '0857.HK', name: '中石油',
      signal: { id: 'sig-0857-up', direction: 'up', baselinePrice: 6.85, baselineDate: '2026-10-02', generatedAt: '2026-10-01T12:00:00Z', horizonDays: 7, verdict: null },
      entry: { barDate: '2026-10-05', field: 'open', price: 6.9, budget: 20000, shares: 2898 },
      exit: null, B: null, pnl: null, gap: 0.72, skipReason: null },
    // A 已平仓（含裁决 JOIN；closedCount=3 未到 5 → bar 胜率小标不出现 %）
    { tradeId: 'a-0883', accountId: 'A', status: 'closed', ticker: '0883.HK', name: '中海油',
      signal: { id: 'sig-0883-up', direction: 'up', baselinePrice: 10.0, baselineDate: '2026-09-07', generatedAt: '2026-09-06T05:00:00Z', horizonDays: 5,
        verdict: { status: 'hit', gradedAt: '2026-09-22T06:00:00Z', actualPct: 3.2 } },
      entry: { barDate: '2026-09-08', field: 'open', price: 10.34, budget: 20000, shares: 1934 },
      exit: { barDate: '2026-09-15', field: 'close', price: 10.45, rule: 't5-close' },
      B: null, pnl: { amount: 212.7, pct: 1.06 }, gap: 3.4, skipReason: null },
    { tradeId: 'a-1088', accountId: 'A', status: 'closed', ticker: '1088.HK', name: '中国神华',
      signal: { id: 'sig-1088-up', direction: 'up', baselinePrice: 28.0, baselineDate: '2026-09-18', generatedAt: '2026-09-17T02:00:00Z', horizonDays: 5,
        verdict: { status: 'miss', gradedAt: '2026-10-02T06:00:00Z', actualPct: -2.4 } },
      entry: { barDate: '2026-09-21', field: 'open', price: 28.45, budget: 20000, shares: 703 },
      exit: { barDate: '2026-09-28', field: 'close', price: 27.82, rule: 't5-close' },
      B: null, pnl: { amount: -442.9, pct: -2.21 }, gap: 1.61, skipReason: null },
    { tradeId: 'a-0939', accountId: 'A', status: 'closed', ticker: '0939.HK', name: '建设银行',
      signal: { id: 'sig-0939-up', direction: 'up', baselinePrice: 5.6, baselineDate: '2026-10-02', generatedAt: '2026-10-01T08:00:00Z', horizonDays: 5,
        verdict: { status: 'partial', gradedAt: '2026-10-16T06:00:00Z', actualPct: 0.9 } },
      entry: { barDate: '2026-10-05', field: 'open', price: 5.72, budget: 20000, shares: 3496 },
      exit: { barDate: '2026-10-12', field: 'close', price: 5.78, rule: 't5-close' },
      B: null, pnl: { amount: 209.8, pct: 1.05 }, gap: 2.14, skipReason: null },
    // A 本周已平仓（11-13..11-20 窗口内 → attribution.realized 与之同源，B5 守恒）
    { tradeId: 'a-2388', accountId: 'A', status: 'closed', ticker: '2388.HK', name: '中银香港',
      signal: { id: 'sig-2388-up', direction: 'up', baselinePrice: 30.4, baselineDate: '2026-11-13', generatedAt: '2026-11-12T07:00:00Z', horizonDays: 5, verdict: null },
      entry: { barDate: '2026-11-16', field: 'open', price: 30.55, budget: 18700, shares: 612 },
      exit: { barDate: '2026-11-18', field: 'close', price: 30.66, rule: 't5-close' },
      B: null, pnl: { amount: 67.3, pct: 0.36 }, gap: 1.2, skipReason: null },
    // A skipped（P6 决策记录：同票已有持仓）
    { tradeId: 'a-0968', accountId: 'A', status: 'skipped', ticker: '0968.HK', name: '信义光能',
      signal: { id: 'sig-0968-up', direction: 'up', baselinePrice: 3.1, baselineDate: '2026-10-16', generatedAt: '2026-10-16T09:30:00Z', horizonDays: 5, verdict: null },
      entry: null, exit: null, B: null, pnl: null, gap: null, skipReason: 'position-exists' },
    // B 观察盘：2 触发（triggerDay 1/2）+ 1 作废（floor-not-triggered）+ 1 跳过
    { tradeId: 'b-0700', accountId: 'B', status: 'closed', ticker: '0700.HK', name: '腾讯控股',
      signal: { id: 'sig-0700-up', direction: 'up', baselinePrice: 380.0, baselineDate: '2026-09-04', generatedAt: '2026-09-04T06:30:00Z', horizonDays: 5,
        verdict: { status: 'partial', gradedAt: '2026-09-22T06:00:00Z', actualPct: 0.9 } },
      entry: { barDate: '2026-09-08', field: 'open', price: 383.4, budget: 20000, shares: 52 },
      exit: { barDate: '2026-09-15', field: 'close', price: 384.8, rule: 't5-close' },
      B: { triggerDay: 1, entryField: 'open' }, pnl: { amount: 72.8, pct: 0.37 }, gap: 0.89, skipReason: null },
    { tradeId: 'b-0883', accountId: 'B', status: 'closed', ticker: '0883.HK', name: '中海油',
      signal: { id: 'sig-0883-up', direction: 'up', baselinePrice: 10.0, baselineDate: '2026-09-07', generatedAt: '2026-09-06T05:00:00Z', horizonDays: 5,
        verdict: { status: 'miss', gradedAt: '2026-09-22T06:00:00Z', actualPct: -1.2 } },
      entry: { barDate: '2026-09-09', field: 'open', price: 10.02, budget: 20000, shares: 1996 },
      exit: { barDate: '2026-09-16', field: 'close', price: 9.96, rule: 't5-close' },
      B: { triggerDay: 2, entryField: 'open' }, pnl: { amount: -119.8, pct: -0.6 }, gap: 0.2, skipReason: null },
    { tradeId: 'b-0857', accountId: 'B', status: 'expired', ticker: '0857.HK', name: '中石油',
      signal: { id: 'sig-0857-up', direction: 'up', baselinePrice: 6.85, baselineDate: '2026-10-02', generatedAt: '2026-10-01T12:00:00Z', horizonDays: 7, verdict: null },
      entry: null, exit: null, B: { triggerDay: null, entryField: null }, pnl: null, gap: null, skipReason: 'floor-not-triggered' },
    { tradeId: 'b-1088', accountId: 'B', status: 'skipped', ticker: '1088.HK', name: '中国神华',
      signal: { id: 'sig-1088-up', direction: 'up', baselinePrice: 28.0, baselineDate: '2026-09-18', generatedAt: '2026-09-17T02:00:00Z', horizonDays: 5, verdict: null },
      entry: null, exit: null, B: { triggerDay: null, entryField: null }, pnl: null, gap: null, skipReason: 'data-gap' },
    // B 当前持仓（与 B slots 同源：本周新开 11-16 → attribution B 未实现 ∈ 窗口，B5 守恒）
    { tradeId: 'b-1211', accountId: 'B', status: 'open', ticker: '1211.HK', name: '比亚迪股份',
      signal: { id: 'sig-1211-up', direction: 'up', baselinePrice: 278.0, baselineDate: '2026-11-12', generatedAt: '2026-11-11T06:00:00Z', horizonDays: 5, verdict: null },
      entry: { barDate: '2026-11-16', field: 'open', price: 280.4, budget: 20200, shares: 72 },
      exit: null, B: { triggerDay: 1, entryField: 'open' }, pnl: null, gap: 0.85, skipReason: null },
  ] as PfTrade[],
  gapStats: { A: { count: 3, avg: 0.29, median: 0.32 }, B: { count: 2, avg: 0.55, median: 0.55 } },
  metrics: {
    // A：后端标外推（note 非空）→ 前端显示「（外推自 N 周）」；B：无标注 → 裸数字（D-15 读后端字段）
    A: { weeks: { count: 6, geoMeanPct: 0.21, annualizedPct: 9.9, sufficient: true, note: '样本 6 周 · 演示数据' } },
    B: { weeks: { count: 12, geoMeanPct: 0.08, annualizedPct: 4.2, sufficient: true, note: '' } },
  },
  pendingOps: [
    { action: 'expireB', ticker: '1088.HK', date: '2026-11-20', priceBasis: null, amount: null, reason: '连续 3 个交易日收盘价都没有低于 AI 预估的下限价 → 该信号作废，不再参与', account: 'B' },
    { action: 'entryA', ticker: '0941.HK', date: '2026-11-23', priceBasis: 'open', amount: 20000, reason: '信号出现后的下一个交易日，按当日开盘价买入（计划执行）', account: 'A' },
    { action: 'entryB', ticker: '3690.HK', date: '2026-11-23', priceBasis: 'open', amount: 20000, reason: '满足买入条件后的下一个交易日，按当日开盘价买入', account: 'B' },
    { action: 'earlyExit', ticker: '0857.HK', date: '2026-11-24', priceBasis: 'open', amount: 14325, reason: '持仓期间新出看跌预测 → 下一个交易日按开盘价提前卖出', account: 'A' },
    // pendingCheck 无确定执行日 → 后端只带 checkDate（date 缺省）——前端展示退回 checkDate
    { action: 'pendingCheck', ticker: '3690.HK', checkDate: '2026-11-24', priceBasis: null, amount: null, reason: '未来 3 个交易日每日收盘后检查：收盘价低于 AI 预估的下限价才买入；连续 3 天都不满足 → 信号作废', account: 'B' },
    // 缺陷⑤场景原文：同 ticker 同日两笔 exitDue（A/B 各一）——靠账户徽标区分
    { action: 'exitDue', ticker: '0700.HK', date: '2026-11-25', priceBasis: 'close', amount: 19680, reason: '按计划持有 5 个交易日后，以当日收盘价卖出', account: 'A' },
    { action: 'exitDue', ticker: '0700.HK', date: '2026-11-25', priceBasis: 'close', amount: 18640, reason: '按计划持有 5 个交易日后，以当日收盘价卖出', account: 'B' },
    // 契约补字段前生成的旧行（无 account）→ 诚实展示：虚线「账户?」徽标 + 页顶提示条（不臆断）
    { action: 'earlyExit', ticker: '9866.HK', date: '2026-11-26', priceBasis: 'open', amount: 8900, reason: '持仓期间新出看跌预测 → 下一个交易日按开盘价提前卖出' },
  ],
  attribution: {
    week: { from: '2026-11-13', to: '2026-11-20' },
    accounts: [
      { id: 'A', realized: 67.3, unrealized: 372.7, total: 440,
        rows: [
          { ticker: '2388.HK', name: '中银香港', name_zh: '中银香港', realized: 67.3, unrealized: null },
          { ticker: '0700.HK', name: '腾讯控股', name_zh: '腾讯控股', realized: null, unrealized: 254.8 },
          { ticker: '3690.HK', name: '美团-W', name_zh: '美团-W', realized: null, unrealized: -316.8 },
          { ticker: '0857.HK', name: '中石油', name_zh: '中石油', realized: null, unrealized: 434.7 },
        ] },
      { id: 'B', realized: 0, unrealized: 601.2, total: 601.2, rows: [
        { ticker: '1211.HK', name: '比亚迪股份', name_zh: '比亚迪股份', realized: null, unrealized: 601.2 },
      ] },
    ],
  },
}

/** 稀疏演示态：空仓/首周/单点曲线（AC-6 空仓诚实 / A5 起始周 / AC-13 N=1 样本不足） */
export const MOCK_SPARSE: PortfolioState = {
  status: 'ok',
  market: 'hk',
  gate: MOCK_GATE_PERCENTILE,
  asOf: '2026-09-04',
  accounts: [
    {
      id: 'A', name: '主盘', currency: 'HKD',
      equity: { value: 100000, cash: 100000, positionsValue: 0, barDate: '2026-09-04' },
      weekChange: { pct: 0, amount: 0, basePct: null, sufficient: false },
      vsBenchmarkPct: 0, closedCount: 0, slots: [],
    },
    {
      id: 'B', name: '观察盘', currency: 'HKD',
      equity: { value: 100000, cash: 100000, positionsValue: 0, barDate: '2026-09-04' },
      weekChange: { pct: 0, amount: 0, basePct: null, sufficient: false },
      vsBenchmarkPct: 0, closedCount: 0,
      triggerStats: { candidates: 0, triggered: 0, expired: 0, rate: 0 },
    },
  ],
  benchmark: { name: '恒生指数', baselineDate: '2026-09-04', baselineOpen: 17820.5 },
  curves: [
    { accountId: 'A', points: [] },
    { accountId: 'B', points: [] },
    { accountId: 'BENCH', points: [{ date: '2026-09-04', equity: 100000, public: 1 }] },
  ],
  trades: [],
  gapStats: { A: null, B: null },
  metrics: {
    A: { weeks: { count: 1, geoMeanPct: null, annualizedPct: null, sufficient: false, note: '数据积累中（样本不足）' } },
    B: { weeks: { count: 1, geoMeanPct: null, annualizedPct: null, sufficient: false, note: '数据积累中（样本不足）' } },
  },
  pendingOps: [],
}

/** A股稀疏演示态（已起账零交易；id 带市场缀 = 验证 缀 id 的消费路径——面板缀归一） */
export const MOCK_CN_SPARSE: PortfolioState = {
  status: 'ok',
  market: 'cn',
  gate: MOCK_GATE_PERCENTILE,
  asOf: '2026-09-04',
  accounts: [
    {
      id: 'CN-A', name: '主盘(沪深300)', currency: 'CNY',
      equity: { value: 100000, cash: 100000, positionsValue: 0, barDate: '2026-09-04' },
      weekChange: { pct: 0, amount: 0, basePct: null, sufficient: false },
      vsBenchmarkPct: 0, closedCount: 0, slots: [],
    },
    {
      id: 'CN-B', name: '观察盘(沪深300)', currency: 'CNY',
      equity: { value: 100000, cash: 100000, positionsValue: 0, barDate: '2026-09-04' },
      weekChange: { pct: 0, amount: 0, basePct: null, sufficient: false },
      vsBenchmarkPct: 0, closedCount: 0,
      triggerStats: { candidates: 0, triggered: 0, expired: 0, rate: 0 },
    },
  ],
  benchmark: { name: '沪深300', baselineDate: '2026-09-04', baselineOpen: 3978.5 },
  curves: [
    { accountId: 'CN-A', points: [] },
    { accountId: 'CN-B', points: [] },
    { accountId: 'CN-BENCH', points: [{ date: '2026-09-04', equity: 100000, public: 1 }] },
  ],
  trades: [],
  gapStats: { A: null, B: null },
  metrics: {
    A: { weeks: { count: 1, geoMeanPct: null, annualizedPct: null, sufficient: false, note: '数据积累中（样本不足）' } },
    B: { weeks: { count: 1, geoMeanPct: null, annualizedPct: null, sufficient: false, note: '数据积累中（样本不足）' } },
  },
  pendingOps: [],
}

/** ASX 稀疏演示态（同 CN：已起账零交易、缀 id；基准 = EODHD AXJO.INDX， 零新源） */
export const MOCK_AX_SPARSE: PortfolioState = {
  status: 'ok',
  market: 'ax',
  gate: MOCK_GATE_PERCENTILE,
  asOf: '2026-09-04',
  accounts: [
    {
      id: 'AX-A', name: '主盘(ASX)', currency: 'AUD',
      equity: { value: 100000, cash: 100000, positionsValue: 0, barDate: '2026-09-04' },
      weekChange: { pct: 0, amount: 0, basePct: null, sufficient: false },
      vsBenchmarkPct: 0, closedCount: 0, slots: [],
    },
    {
      id: 'AX-B', name: '观察盘(ASX)', currency: 'AUD',
      equity: { value: 100000, cash: 100000, positionsValue: 0, barDate: '2026-09-04' },
      weekChange: { pct: 0, amount: 0, basePct: null, sufficient: false },
      vsBenchmarkPct: 0, closedCount: 0,
      triggerStats: { candidates: 0, triggered: 0, expired: 0, rate: 0 },
    },
  ],
  benchmark: { name: 'ASX 指数', baselineDate: '2026-09-04', baselineOpen: 8102.3 },
  curves: [
    { accountId: 'AX-A', points: [] },
    { accountId: 'AX-B', points: [] },
    { accountId: 'AX-BENCH', points: [{ date: '2026-09-04', equity: 100000, public: 1 }] },
  ],
  trades: [],
  gapStats: { A: null, B: null },
  metrics: {
    A: { weeks: { count: 1, geoMeanPct: null, annualizedPct: null, sufficient: false, note: '数据积累中（样本不足）' } },
    B: { weeks: { count: 1, geoMeanPct: null, annualizedPct: null, sufficient: false, note: '数据积累中（样本不足）' } },
  },
  pendingOps: [],
}

/**
 * mock 按市场解析（?mock=* 面板演示）：切换 tab + mock 参数 → 对应市场样本。
 * 已知边界：full 演示态仅 hk 存在；cn/ax 只 sparse（新市场首月零笔属预期，不为演示伪造交易/曲线）。 */
export function mockFor(market: PfMarket, kind: 'full' | 'sparse'): PortfolioState {
  if (market === 'cn') return MOCK_CN_SPARSE
  if (market === 'ax') return MOCK_AX_SPARSE
  return kind === 'sparse' ? MOCK_SPARSE : MOCK_FULL
}
