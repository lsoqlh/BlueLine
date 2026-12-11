/**
 * 虚拟盘端点契约类型（GET /api/portfolio/virtual， 逐字段镜像）。
 * 纯消费方：组件内 fetch，不进 newsStore（旁路规则）。 */

export interface PfSlot {
  slot: number
  ticker: string
  name: string
  /** 中文名（契约演进兜底：服务端 name 已解析为 name_zh ?? name；显式携带时前端 displayName 优先） */
  name_zh?: string | null
  entryPrice: number
  markPrice: number
  pnlPct: number
  earlyDownSignal: boolean
  /** 入场日（YYYY-MM-DD，端并行补字段；缺省 → 端台账 open 仓 entry.barDate 兜底， 两择等价） */
  entryDate?: string
  /** 预测基准：信号生成时的参考价（「预测价」，与台账 signal.baselinePrice 同源）；
 * 后端并行补 baselineClose/baselineDate；缺省 → 前端按台账 signal 兜底（两择等价） */
  baselineClose?: number
  baselineDate?: string
  /** 该仓浮盈额（本币 = shares × (markPrice − entryPrice)），后端同源派生；
 * 未就绪时前端可从开放仓台账按同公式派生（断言两择等价） */
  pnlAmount?: number | null
  /** 买入股数（后端同源；已按市场交易单位取整——港股含每手乘数、AX 整数股，整数股断言）；
 * 缺省 → 前端按台账 open 仓 entry.shares 兜底（两择等价） */
  shares?: number | null
}

export interface PfWeekChange {
  pct: number
  amount: number
  basePct: number | null
  /** false = 尚无上一周基线（首周， 起账当周）→ 显示「起始周 · —」 */
  sufficient: boolean
}

export interface PfEquity {
  value: number
  cash: number
  positionsValue: number
  /** 快照日（引擎已处理日；历史/回看基准） */
  barDate: string
  /** 展示口径 open 持仓 mark 的「最新完整收盘 bar」日期（≤ barDate 边界；null = 无 open 仓） */
  markDate?: string | null
  /** 无完整 bar ≤ barDate、按入场价标记的 ticker 说明（存在才带，诚实态） */
  markNote?: string | null
}

export interface PfTriggerStats {
  candidates: number
  triggered: number
  expired: number
  rate: number
}

export interface PfAccount {
  id: 'A' | 'B' | string
  name: string
  /** 本币（多市场：每账户带 currency；旧响应无此字段时端市场元数据兜底） */
  currency?: string
  equity: PfEquity
  weekChange: PfWeekChange
  vsBenchmarkPct: number | null
  closedCount: number
  /** 槽位：A/B 都带（B 供面板「现在」持仓贡献表 A/B 同表分组）；
 * 顶部 bar 仍只消费 A（B 不入 bar， -⑦） */
  slots?: PfSlot[]
  /** 仅 B；触发率 = 触发数/候选数 */
  triggerStats?: PfTriggerStats
}

export interface PfCurvePoint {
  date: string
  equity: number
  public: number
}
export interface PfCurve {
  accountId: string
  points: PfCurvePoint[]
}

export interface PfVerdict {
  status: 'hit' | 'partial' | 'miss' | null
  gradedAt: string | null
  actualPct: number | null
}

export interface PfTradeSignal {
  id: string
  direction: string
  baselinePrice: number | null
  baselineDate: string | null
  generatedAt: string
  horizonDays: number | null
  verdict: PfVerdict | null
}

export interface PfTrade {
  tradeId: string
  accountId: string
  status: 'waiting' | 'open' | 'closed' | 'expired' | 'skipped' | string
  signal: PfTradeSignal
  ticker: string
  name: string | null
  /** 中文名（契约演进兜底；displayName 优先于 name） */
  name_zh?: string | null
  entry: {
    barDate: string | null
    field: string | null
    price: number | null
    budget: number | null
    shares: number | null
  } | null
  exit: { barDate: string | null; field: string | null; price: number | null; rule: string | null } | null
  /** 仅 B 档：triggerDay 1|2|3；null = 未触发（expired, floor-not-triggered） */
  B: { triggerDay: number | null; entryField: string | null } | null
  pnl: { amount: number | null; pct: number | null } | null
  gap: number | null
  skipReason: string | null
}

export interface PfGapStats {
  count: number
  avg: number
  median: number
}

export interface PfWeekMetrics {
  count: number
  /** 平均周收益率（几何）；null = 不足 2 个周快照 → AC-13「—」 */
  geoMeanPct: number | null
  /** 年化（52 周复利几何）；null → 显示「样本不足」（N<4）或不足 2 周 */
  annualizedPct: number | null
  sufficient: boolean
  note: string
}

/** 未来操作（AC-14）：记账引擎按规则排定的计划队列（非建议） */
export type PfPendingAction = 'entryA' | 'exitDue' | 'earlyExit' | 'entryB' | 'expireB' | 'pendingCheck'

export interface PfPendingOp {
  action: PfPendingAction
  ticker: string
  /** 计划执行日；pendingCheck（待判定）无确定执行日 → 由后端置 null/缺省，展示退回 checkDate */
  date?: string | null
  /** 待判定的检查日（pendingCheck 的确定性日期，：端 pendingCheck 只带 checkDate）
 * 展示与分组统一 `date ?? checkDate` 兜底；两者皆空才显示 --/--（异常态） */
  checkDate?: string | null
  /** 执行价格口径（只展示口径，不展示数值） */
  priceBasis: 'open' | 'close' | null
  /** 计划金额（HKD）；pendingCheck/exit 可空 */
  amount: number | null
  /** 依据/依赖条件（pendingCheck 必带） */
  reason: string | null
  /** 账户归属（entryA 天然 A、entryB 天然 B；exitDue/earlyExit/expireB/pendingCheck
 * 由引擎按持仓/信号所属账户写）。旧行无此字段 → 前端不臆断：账户位虚线框「账户?」+ 页顶提示 */
  account?: 'A' | 'B'
}

// ── 收益归因（纯函数零 LLM；前端禁止用现有字段近似推算周分解）──

export interface PfAttributionRow {
  ticker: string
  name: string | null
  /** 中文名（契约演进兜底；displayName 优先于 name） */
  name_zh?: string | null
  /** 本周已实现盈亏（本周平仓笔 pnl 按 ticker 分组）；无 → null 显示「—」 */
  realized: number | null
  /** 本周未实现盈亏（持仓浮动变动；无 → null 显示「—」） */
  unrealized: number | null
}

export interface PfAttributionAccount {
  /** 账户 id（可能带市场前缀，前端按 acctSuffix 匹配） */
  id: string
  realized: number
  unrealized: number
  total: number
  rows: PfAttributionRow[]
}

export interface PfAttribution {
  /** 本周窗口 (W_prev, W_now] */
  week: { from: string; to: string }
  accounts: PfAttributionAccount[]
}

/**
 * 候选闸配置（契约新增 `gate`， 服务端半边；真源 server/portfolio.mjs `gateConfigOf`，
 * 后者取自 `buildProbabilityGate([], LIMITS.portfolio)` 的分支判定——契约声明的模式 ≡ 引擎执行的模式）。
 * · `percentile`（默认）：`candidatePercentile` = 真源旋钮值（0~1）；`topPercent` = round((1−p)×100)
 * **由服务端算好**（前端只渲染，**禁**在前端重算）；`confidenceMin` 为 null。
 * · `absolute`（设 PORTFOLIO_CONFIDENCE_MIN 的一键回滚档）：`confidenceMin` = 生效阈值；
 * `candidatePercentile`/`topPercent` **恒为 null**（服务端刻意不给数 → 前端不可能照旧渲染「排名前 N%」）。
 * 消费纪律见 `format.ts gateClauseOf`：**字段缺省 ⇒ 不渲染任何口径数字**（服务端 catch 分支的 init
 * 响应不含本字段），绝不回落到历史那串写死的分位字面量。 */
export interface PfGate {
  mode: 'percentile' | 'absolute' | string
  candidatePercentile: number | null
  topPercent: number | null
  confidenceMin: number | null
}

export interface PortfolioState {
  status: 'ok' | 'init'
  /** 回显请求市场（hk|cn|ax；旧响应无此字段） */
  market?: string
  asOf: string
  accounts: PfAccount[]
  /** 候选闸配置（契约新增；缺省 = 旧响应/init 响应 → 口径数字不渲染，见 PfGate 注释） */
  gate?: PfGate
  /** 基准（服务端 市场路由 PF_BENCHMARK_SOURCES）；契约演进兜底：旧响应无 indexId/current */
  benchmark: {
    name: string
    /** 基准指数 id（HSI/CSI300/AXJO）——服务端一直在发， 补类型缺口（此前无消费方） */
    indexId?: string
    baselineDate: string
    baselineOpen: number
    /** 基准「当前锚点」（契约新增，纯增量；端 2db610f）：BENCH 曲线末点 / vs 基准的基准腿
 * 实际用的那个值。`live=false` = 当前日无可用折算 → 回退【冻结末点】（该点当日写入值）——
 * 此时任何标注不得说成「读时重算/读时折算」。 */
    current?: { value: number | null; date: string | null; live: boolean }
  } | null
  curves: PfCurve[]
  trades: PfTrade[]
  gapStats: { A: PfGapStats | null; B: PfGapStats | null }
  metrics: { A: { weeks: PfWeekMetrics }; B: { weeks: PfWeekMetrics } }
  /** 未来操作队列（后端并行加字段；未就绪时前端按 [] 诚实空态） */
  pendingOps?: PfPendingOp[]
  /** 收益归因（后端派生；缺失 → 归因表显「归因数据生成中」，B11 无假数） */
  attribution?: PfAttribution | null
}

/** 期初本金（100,000 HKD，A/B 同值；年度/累计收益复算锚） */
export const INITIAL_CASH = 100000

export const ACCOUNT_LABELS: Record<string, string> = {
  A: 'A 主盘',
  B: 'B 观察盘',
  BENCH: '恒指基准',
}

// ── 市场元数据（扩市场：HK 现状 + CN/ASX 新增；默认 hk；账户间零汇率换算）──

export type PfMarket = 'hk' | 'cn' | 'ax'

export interface PfMarketMeta {
  id: PfMarket
  /** tab 名：港股 / A股 / 澳股 */
  label: string
  /** 本币：HKD / CNY / AUD（各市场独立本币账户， 扩市场） */
  ccy: string
  /** 基准全名（与后端 benchmark.name 同义）：恒生指数 / 沪深300 / ASX 指数 */
  bench: string
  /** 「vs 恒指」类短名 */
  benchShort: string
  /** 图例/曲线基准线名（面板内与后端 benchmark.name 同源） */
  benchLabel: string
}

export const PF_MARKETS: PfMarketMeta[] = [
  { id: 'hk', label: '港股', ccy: 'HKD', bench: '恒生指数', benchShort: '恒指', benchLabel: '恒指基准' },
  { id: 'cn', label: 'A股', ccy: 'CNY', bench: '沪深300', benchShort: '沪深300', benchLabel: '沪深300基准' },
  { id: 'ax', label: '澳股', ccy: 'AUD', bench: 'ASX 指数', benchShort: 'ASX', benchLabel: 'ASX 基准' },
]

/** URL ?market= → 市场元数据；未知/缺省一律回默认 hk（默认 hk 向兼容） */
export function marketOf(id: string | null | undefined): PfMarketMeta {
  return PF_MARKETS.find((m) => m.id === id) ?? PF_MARKETS[0]
}

/**
 * 账户 id 后缀归一：'HK-A' → 'A'；'A' → 'A'；'HK-BENCH' → 'BENCH'。
 * 兼容旧裸 id（v26 现状）与 市场前缀 id（backend-dev 落章后生效）——前端两侧一致消费。 */
export function acctSuffix(id: string): string {
  const i = id.lastIndexOf('-')
  return i > 0 && i < id.length - 1 ? id.slice(i + 1) : id
}

/** 按后缀查 keyed record（metrics/gapStats 等后端以 'A'|'B'|'BENCH' 为键，账户 id 带市场前缀时透传映射） */
export function bySuffix<T>(rec: Record<string, T> | null | undefined, id: string): T | undefined {
  if (!rec) return undefined
  return rec[id] ?? rec[acctSuffix(id)]
}

/** 槽位入场日 = contract slot.entryDate（后端并行补）?? 台账 open 仓 entry.barDate（补字段前前端兜底，与 slotPnlAmount 同源同账） */
export function slotEntryDate(s: PfSlot, trades: PfTrade[], accountId: string): string | null {
  if (s.entryDate) return s.entryDate
  const t = trades.find(
    (x) => acctSuffix(x.accountId) === acctSuffix(accountId) && x.status === 'open' && x.ticker === s.ticker,
  )
  return t?.entry?.barDate ?? null
}

/** 槽位股数 = contract slot.shares（后端同源，已含每手乘数）?? 台账 open 仓 entry.shares（契约演进兜底， 两择等价） */
export function slotShares(s: PfSlot, trades: PfTrade[], accountId: string): number | null {
  if (s.shares != null && Number.isFinite(s.shares)) return s.shares
  const t = trades.find(
    (x) => acctSuffix(x.accountId) === acctSuffix(accountId) && x.status === 'open' && x.ticker === s.ticker,
  )
  return t?.entry?.shares ?? null
}

/** 槽位预测基准 = contract slot.baselineClose/baselineDate ?? 台账 open 仓 signal.baselinePrice/baselineDate（同源兜底） */
export function slotBaseline(
  s: PfSlot, trades: PfTrade[], accountId: string,
): { close: number | null; date: string | null } {
  if (s.baselineClose != null) return { close: s.baselineClose, date: s.baselineDate ?? null }
  const t = trades.find(
    (x) => acctSuffix(x.accountId) === acctSuffix(accountId) && x.status === 'open' && x.ticker === s.ticker,
  )
  return { close: t?.signal?.baselinePrice ?? null, date: t?.signal?.baselineDate ?? null }
}
