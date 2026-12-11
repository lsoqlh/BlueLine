/**
 * 个股财务摘要（第二层数字块）· 展示层契约与读取缓存（5 端）。
 *
 * 数据源（旁路端点，组件内 fetch，不进 newsStore / 不碰 /api/state 消费链——同
 * LayerAttributionCard / ProjectProfileCard 惯例）：
 * GET /api/stock/fundamentals?ticker= → { ticker, fundamentals, error? }
 * fundamentals = { source:'yahoo-quoteSummary', fetchedAt, years:[{year,revenue,netIncome}], ttm }
 * 无行（ETF/未覆盖/未回填）→ fundamentals:null（诚实空态，不发明零值）。
 *
 * 口径（与 server/stock-fundamentals.mjs 逐字一致，展示层只格式化不改数）：
 * · years 只有 收入/净利 两列（Yahoo 免费模块不提供逐年毛利率/现金流/负债率——缺列不补零）；
 * · ttm 白名单 14 键（含 currency；-3 增速两键移出——见下），**null 键不显示**；
 * · 金额原样（亿/万亿缩写由展示层做）；比率类为小数（0.8592 = 85.92%）；
 * 例外 debtToEquity 为**百分数**（50.473 = 50.47%，Yahoo financialData 口径，不 ×100）；
 * · freeCashflow 是自由现金流、**非经营现金流 OCF**——行内如实标注。
 *
 * -3两条降级字段的展示契约（真源 server/stock-fundamentals.mjs）：
 * · `unverifiedTtm` = 口径不可核的源字段（营收/盈利增速——比较基期源端未标注、与同屏
 * 逐年表符号相反）。**默认不渲染**：它不在 ttm 白名单内，TTM_ROWS 也无对应行；
 * 切勿把它并进 ttm 或加回 TTM_ROWS（三票复现的「增速与逐年表相反」即此）。
 * · `suppressed` = key → 原因短语（金融业毛利率/流动比率/速动比率无语义；ROA 与
 * ROE/有息负债率不闭合）。语义 = **建议整行隐藏**；原因短语进行内 title（可发现、
 * 不占版面），不换写成可见长句。
 *
 * 缓存：模块级 TTL + in-flight 去重（同 fetchProjectProfileCached 惯例）；命中零闪烁。
 * 失败**不写缓存**（错误不固化，下次切回仍会重拉）；「无行」写缓存（空盒税防线：
 * ETF/未覆盖票反复切股不重复打端点）。组件卸载后 fetch 结果丢弃（调用方 stop 标志）。 */

export interface FundamentalsYear {
  year: string
  revenue: number | null
  netIncome: number | null
}

/** TTM 白名单键值（数值或 currency 字符串；未透出的键 = 源字段缺失，不显示）。 */
export type FundamentalsTtm = Record<string, number | string>

export interface FundamentalsSummary {
  source: string
  fetchedAt: string | null
  years: FundamentalsYear[]
  /** 逐年档里「源值 0 被判上游空洞」的年份（服务端同判据已把这些年的 revenue 置 null；
 * 本字段是展示层纵深防御的锚 + 说明 title 的依据）。判据只作用于 revenue（净利 0 = 真实
 * 盈亏平衡，不得误杀）——见 server/stock-fundamentals.mjs 的 revenueZeroIsUpstreamHole。 */
  zeroAsMissingYears?: string[] | null
  ttm: FundamentalsTtm | null
  /** -3：口径不可核的源字段（增速）——值原样保留、默认不渲染（不在 ttm 白名单内）。 */
  unverifiedTtm?: Record<string, number> | null
  /** -3：建议整行隐藏的键 → 原因短语（展示层按 key 过滤 TTM_ROWS，原因进 title）。 */
  suppressed?: Record<string, string> | null
  /** -3：行业（GICS industry，抑制判据来源；仅用于核对，不单独展示）。 */
  industry?: string | null
}

/** 端点原始响应（error 为服务端诚实空态说明，展示层不直接渲染——空态用固定句）。 */
export interface FundamentalsApi {
  ticker: string | null
  fundamentals: FundamentalsSummary | null
  error?: string
}

/** 读取结果三态：ok=有数据 / empty=服务端确认无行（诚实空态）/ error=请求失败（静默）。 */
export type FundamentalsResult =
  | { state: 'ok'; data: FundamentalsSummary }
  | { state: 'empty' }
  | { state: 'error' }

const FUNDAMENTALS_TTL_MS = 10 * 60_000
const fundamentalsCache = new Map<string, { at: number; data: FundamentalsSummary | null }>()
const fundamentalsInFlight = new Map<string, Promise<FundamentalsResult>>()

/** TTL 内缓存命中（同步；含「无行」缓存——命中即零占位零闪烁）。 */
export function getFundamentalsCached(ticker: string): FundamentalsResult | null {
  const hit = fundamentalsCache.get(ticker)
  if (!hit || Date.now() - hit.at >= FUNDAMENTALS_TTL_MS) return null
  return hit.data ? { state: 'ok', data: hit.data } : { state: 'empty' }
}

/** 旁路读取（缓存 + in-flight 去重；失败不写缓存）。 */
export function loadFundamentals(ticker: string): Promise<FundamentalsResult> {
  const hit = getFundamentalsCached(ticker)
  if (hit) return Promise.resolve(hit)
  const running = fundamentalsInFlight.get(ticker)
  if (running) return running
  const p = fetch(`/api/stock/fundamentals?ticker=${encodeURIComponent(ticker)}`)
    .then((r) => {
      if (!r.ok) throw new Error(`fundamentals ${r.status}`)
      return r.json() as Promise<FundamentalsApi>
    })
    .then((d): FundamentalsResult => {
      if (d?.fundamentals) {
        fundamentalsCache.set(ticker, { at: Date.now(), data: d.fundamentals })
        return { state: 'ok', data: d.fundamentals }
      }
      fundamentalsCache.set(ticker, { at: Date.now(), data: null }) // 无行：缓存，避免空盒税
      return { state: 'empty' }
    })
  fundamentalsInFlight.set(ticker, p)
  p.finally(() => fundamentalsInFlight.delete(ticker)).catch(() => {})
  return p
}

// ── 展示层格式化 ───────────────────────────────────────────────────────────

/** 财务大数（亿/万亿/万；**负值照显**——净利/现金流可为负，与行情 fmtBig 的「非正值视为缺失」不同）。 */
export function fmtFinBig(v: number | null | undefined): string | null {
  if (v == null || !Number.isFinite(v)) return null
  const abs = Math.abs(v)
  const sign = v < 0 ? '-' : ''
  if (abs >= 1e12) return `${sign}${(abs / 1e12).toFixed(2)} 万亿`
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)} 亿`
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(2)} 万`
  return `${sign}${abs.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
}

/** 比率（源字段为小数，0.8592 → 「85.92%」）。 */
export function fmtFinRatio(v: number | null | undefined): string | null {
  if (v == null || !Number.isFinite(v)) return null
  return `${(v * 100).toFixed(2)}%`
}

/** 百分数源字段（debtToEquity：源即百分数，50.473 → 「50.47%」，不 ×100）。 */
export function fmtFinPercent(v: number | null | undefined): string | null {
  if (v == null || !Number.isFinite(v)) return null
  return `${v.toFixed(2)}%`
}

/** 无单位数值（流动比率/速动比率）。 */
export function fmtFinPlain(v: number | null | undefined): string | null {
  if (v == null || !Number.isFinite(v)) return null
  return v.toFixed(2)
}

export type TtmRowKind = 'amount' | 'ratio' | 'percent' | 'plain'

export interface TtmRowDef {
  key: string
  label: string
  kind: TtmRowKind
  /** 行内小注（如 freeCashflow 的「非经营现金流」） */
  note?: string
}

/** TTM 行定义（顺序 = 服务端白名单 FUNDAMENTALS_TTM_KEYS 序；currency 不占行——它是单位）。 */
export const TTM_ROWS: TtmRowDef[] = [
  { key: 'totalRevenue', label: '收入', kind: 'amount' },
  { key: 'grossMargins', label: '毛利率', kind: 'ratio' },
  { key: 'operatingMargins', label: '营业利润率', kind: 'ratio' },
  { key: 'profitMargins', label: '净利率', kind: 'ratio' },
  { key: 'ebitda', label: 'EBITDA', kind: 'amount' },
  { key: 'freeCashflow', label: '自由现金流', kind: 'amount', note: '经营现金流 − 资本开支' },
  { key: 'totalCash', label: '现金及等价物', kind: 'amount' },
  // 实测实锤：Yahoo `totalDebt` = 有息负债，**不是**总负债。
  // 旧标签「总负债」误导用户做资产负债表推算——601318 页实测：用户按「总负债 1.74 万亿」
  // +「负债权益比 119.52%」推得总资产 ≈3.2 万亿，与同表「现金及等价物 3.32 万亿」矛盾
  // （现金比总资产还大，常识上不成立）。真值：平安总资产 ≈11.7 万亿，差额是保单负债等
  // **非有息负债**。数字本身没错，错的是标签。 F5（石药「总负债 6.52 亿」实为有息负债）
  // 已提出过同源问题，本处为治本落地。
  { key: 'totalDebt', label: '有息负债', kind: 'amount' },
  { key: 'debtToEquity', label: '有息负债/权益', kind: 'percent' },
  { key: 'currentRatio', label: '流动比率', kind: 'plain' },
  { key: 'quickRatio', label: '速动比率', kind: 'plain' },
  { key: 'returnOnEquity', label: '净资产收益率', kind: 'ratio' },
  { key: 'returnOnAssets', label: '总资产收益率', kind: 'ratio' },
  // -3：`revenueGrowth` / `earningsGrowth` 两行**已移出**本表。
  // 服务端把这两键移出 TTM 白名单（进 unverifiedTtm），理由是源字段的比较基期不可核、
  // 与同屏逐年表**符号相反**（0883/0857/601318 三票全复现）。
  // 本表与服务端白名单同序同集合——此处删除即「默认不渲染」的落点，勿加回。
]

/** 单键格式化（null/缺失 → null，调用方据此不渲染该行）。 */
export function fmtTtmValue(def: TtmRowDef, v: number | string | null | undefined): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  switch (def.kind) {
    case 'amount': return fmtFinBig(v)
    case 'ratio': return fmtFinRatio(v)
    case 'percent': return fmtFinPercent(v)
    default: return fmtFinPlain(v)
  }
}

/** 币种（源字段 ttm.currency）；缺失 → null（表头退「币种按市场」）。 */
export function ttmCurrency(ttm: FundamentalsTtm | null | undefined): string | null {
  const c = ttm?.currency
  return typeof c === 'string' && c.trim() ? c.trim() : null
}
