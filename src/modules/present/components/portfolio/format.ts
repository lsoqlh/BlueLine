/**
 * 虚拟盘展示格式化（纯函数，零色彩/零 DOM）。
 * 颜色语义：红涨绿跌硬规则由 pnlCls 单点收口——正值 text-up（朱砂红/a涨）、负值
 * text-down（墨绿/跌）、零 text-ink2 中性（0 口径：0 净变 = 与基准持平，
 * 非「涨」——与跑马灯「≥0 归红」存在局部差异，属于）。
 *
 * ── 方向判定收口──────────────────────────
 * 病根（上一单实测发现、只报未改）：本文件曾**自成第三套方向判定**——`fmtPct` 按 `v >= 0` 加正号、
 * `arrowOf` 按原始值比大小、`pnlCls`/`pnlPhrase` 按**原始值**着色（仅 `v === 0` 给中性），
 * 与 `@/lib/direction` 已收口的三处（StoryPage/MarketsPage/账本 + IndexTape）判据层次不一致：
 * 数字按展示精度四舍五入、方向按原始符号 ⇒ `+0.001` 渲染成 `+0.00%` **却仍着红**（自相矛盾读数）。
 *
 * 现行判据（唯一入口，与 direction.ts 同源同层次，禁任一端各自判方向）：
 * 原始真值 --toDisplayValue(digits)--> **展示值** --directionOfDisplayValue--> up|down|flat
 * 即先按该数字件**实际渲染的小数位**得出展示值，再由展示值决定 正负号 / 箭头 / 颜色。
 * 于是「恰为 0」与「四舍五入后为 0」同档 = flat（复用既有 DIRECTION_META.flat：text-ink2，
 * 无正号、无箭头），不新造 token/颜色，红涨绿跌方向本身未改（正 → text-up、负 → text-down）。
 * ⚠ 调用方纪律：`digits` 必须与同一数字实际渲染用的小数位一致（如与 `fmtPct(share, 1)` 配对
 * 的 `pnlCls(share, 1)`/`arrowOf(share, 1)`）；默认 2 覆盖绝大多数件。 */
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue, type PriceDirection } from '../../lib/direction.ts'
import type { PfGate } from './types'

/** 真值 → 方向（本文件唯一判定入口；digits = 该数字件实际渲染的小数位）。null/非有限 → null（无方向）。 */
function dirOf(v: number | null | undefined, digits: number): PriceDirection | null {
  if (v == null || !Number.isFinite(Number(v))) return null
  return directionOfDisplayValue(toDisplayValue(Number(v), digits))
}

export function fmtNum(v: number | null | undefined, max = 2, min = 0): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: max })
}

/** 币符（市场本币：HKD=HK$/CNY=¥/AUD=A$——与面板 fmtMoneyIn 同口径； 扩市场） */
const CCY_SYMBOL: Record<string, string> = { HKD: 'HK$', CNY: '¥', AUD: 'A$' }

/**
 * 金额展示：本币符号 + 千分位（默认 HK$；AC-12「净值（HKD）」—— 的 ¥ 口误按 修正为 HK$。
 * 多市场账户按 currency 传参：CNY → ¥、AUD → A$；未识别币种退化为「CODE 前缀」）。 */
export function fmtMoney(v: number | null | undefined, ccy = 'HKD'): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${CCY_SYMBOL[ccy] ?? `${ccy} `}${fmtNum(v, 2)}`
}

/**
 * 价格/净值数（不带币符，轴线与行情同款）：低价股自适应（用户实报——
 * FEX.AX 0.27/HMX.AX 0.09 固定 2 位把 0.265/0.086 四舍五入抹平，与 -1.85%/-4.44%
 * 盈亏额不自洽；服务端同口径 roundPrice 保留 4 位（portfolio.mjs））：
 * |v| < 1 → 4 位小数（0.0860 / 0.2650）；
 * ≥1 → 2 位小数（91.40；≥1000 自动千分位 11,700.00——toLocaleString en-US 原生分组）。 */
export function fmtPrice(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return Math.abs(v) < 1 ? fmtNum(v, 4, 4) : fmtNum(v, 2, 2)
}

/** 带符号百分比：+0.44% / -1.66%（A4：>0 前缀 +；<0 前缀 -；0 → 0.00%）。
 * 符号取自**展示值**（与 pnlCls/arrowOf 同一档）：`+0.001`（digits=2）→ `0.00%`——旧实现
 * 输出 `+0.00%` 却着红/绿，字面与颜色互相打架（同一行数字与方向不同源）。 */
export function fmtPct(v: number | null | undefined, digits = 2, suffix = '%'): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const dv = toDisplayValue(Number(v), digits)
  const s = dv.toFixed(digits)
  return `${directionOfDisplayValue(dv) === 'up' ? '+' : ''}${s}${suffix}`
}

/** 带符号金额（无币符部分）：+440 / -966；展示值为 0 → 不带号（`0`，不再出现 `+0`/`-0`）。
 * max/min 与 fmtNum 同义（默认 2/0；面板合计行用 2/2 恒两位小数）。 */
export function fmtSignedAmt(v: number | null | undefined, max = 2, min = 0): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const dv = toDisplayValue(Number(v), max)
  return `${directionOfDisplayValue(dv) === 'up' ? '+' : ''}${fmtNum(dv, max, min)}`
}

/** A4 断言：>0 → ▲；<0 → ▼；=0 → 无箭头（ink2 中性）。箭头字形复用 DIRECTION_META（up/down 同源，
 * 不另立字形表）；flat 沿用 A4 既有「空箭头」形态（不改字形）。digits 同 fmtPct——箭头与数字必须同源。 */
export function arrowOf(v: number, digits = 2): string {
  if (!Number.isFinite(Number(v))) return ''
  const d = directionOfDisplayValue(toDisplayValue(Number(v), digits))
  return d === 'flat' ? '' : DIRECTION_META[d].arrow
}

/**
 * 股票名显示口径（零 LLM）：
 * market=cn|hk → name_zh ?? name ?? ticker（A股/港股显示中文名，无中文名回退英文名/代码）；
 * market=ax → ticker（ASX 只显股票代码——NAB.AX 曾显错误中文名「澳大利亚国际银行」、
 * NHC.AX/ILU.AX 显英文名，混显即回退代码口径）。
 * 兼容入参形状：slot（PfSlot）/ trade（PfTrade）/ 归因行 / 待办行（无 name 字段天然回退 ticker）。
 * 契约 name 字段服务端已解析为 name_zh ?? name（portfolio.mjs nameByTicker）；name_zh 入参为
 * 契约演进兜底（实例对象可直接透传，缺省按 name 走）。 */
export function displayName(x: { ticker: string; name?: string | null; name_zh?: string | null }, market: string): string {
  if (market === 'ax') return x.ticker
  const n = x.name_zh ?? x.name
  return n != null && String(n).trim() ? String(n).trim() : x.ticker
}

/** A4 断言：盈亏/环比/vs恒指 着色单点收口（红涨绿跌）。
 * 着色判据同取**展示值**（digits 与同行数字一致）：四舍五入后为 0 的行落 flat 中性 text-ink2
 * （与 fmtPct/arrowOf 同档），旧实现按原始值着色会把 `+0.001` 着成红（绿同理）。 */
export function pnlCls(v: number | null | undefined, digits = 2): string {
  const d = dirOf(v, digits)
  return d == null ? 'text-ink2' : DIRECTION_META[d].color
}

/** 完整涨跌短语：「▲ +0.44%」/「▼ -1.66%」/「0.00%」（箭头/符号/着色三件同源同档） */
export function pnlPhrase(v: number | null | undefined, digits = 2): { text: string; cls: string } {
  if (v == null || !Number.isFinite(v)) return { text: '—', cls: 'text-ink2' }
  return { text: `${arrowOf(Number(v), digits)} ${fmtPct(v, digits)}`, cls: pnlCls(v, digits) }
}

/**
 * 卖出「回收」金额（总表 v1 X-3）：
 * 回收 = 实际投入 + 已实现盈亏；实际投入 = round2(股数 × 入场价)——与落库 invested 同源单点
 * （契约无 invested 字段，由 entry.shares × entry.price 复算，两值均为落库展示值）。
 * 旧实现用 entry.budget（= min(20,000, 当日开盘前现金) 的【计划上限】，通常 ≥ 实际投入）→ 回收虚高
 * （用户实报「投入 HK$80,000」类）。缺股数/入场价 → 退 shares × exit.price；两者皆缺 → 0（不猜）。
 * 纯函数、零 DOM——单测锚：scripts/test-portfolio-edge-surge.mjs「」。 */
export function recoverAmountOf(t: {
  entry?: { price?: number | null; shares?: number | null } | null
  exit?: { price?: number | null } | null
  pnl?: { amount?: number | null } | null
}): number {
  const sh = Number(t.entry?.shares)
  const ep = Number(t.entry?.price)
  const p = Number(t.pnl?.amount)
  if (Number.isFinite(sh) && Number.isFinite(ep) && Number.isFinite(p)) {
    return Math.round(sh * ep * 100) / 100 + p
  }
  const xp = Number(t.exit?.price)
  return Number.isFinite(sh) && Number.isFinite(xp) ? sh * xp : 0
}

/** 'YYYY-MM-DD'(或含 T 时间戳) → 'MM/DD'（bar 时点标「收盘 · 09/04」，裁决 gradedAt 等） */
export function fmtDateMD(iso: string | null | undefined): string {
  if (!iso) return '--/--'
  return `${iso.slice(5, 7)}/${iso.slice(8, 10)}`
}

/**
 * C：净值快照日 vs 持仓定价日并标。
 * 契约 `equity.markDate` = open 持仓所用各股「最近完整收盘价」的最大日（≤ barDate）；引擎按指数
 * 收盘推进快照、不要求当日个股 bar，个股行情未到时 markDate < barDate —— 只标「收盘 · 09/11」
 * 会让读者以为持仓也按 09/11 定价。markDate 缺省/null/不早于 barDate → 不标（不造标注）。
 * 顺带接出 `equity.markNote`（与 C 同源、此前 src/ 零渲染者）：该账户有持仓
 * 无任何有效收盘 bar（≤asOf）→ 服务端按**入场价**回退标记，净值含未按市价的部分 →
 * 可见标「部分按入场价」（ticker 明细进 title）。
 * 文案单点收口（bar 与面板卡同源，防两处措辞漂移）；纯展示，零数值计算。 */
export function markLagOf(
  eq: { barDate?: string | null; markDate?: string | null; markNote?: string | null },
): { suffix: string; title: string } {
  const bar = eq?.barDate ?? null
  const mk = eq?.markDate ?? null
  const note = eq?.markNote ?? null
  const lag = bar != null && mk != null && mk < bar
  if (!lag && !note) return { suffix: '', title: '每天收盘后记录一次的净值快照' }
  const chips: string[] = []
  if (lag) chips.push(`持仓价 ${fmtDateMD(mk)}`)
  if (note) chips.push('部分按入场价')
  const title = [
    bar ? `净值快照日 ${bar}` : null,
    lag ? `持仓市值按各股最近一个完整收盘价 ${mk} 计算——净值按指数收盘推进，个股当日行情未到时两者可相差一个交易日` : null,
    note,
  ].filter(Boolean).join('；')
  return { suffix: `（${chips.join(' · ')}）`, title }
}

/**
 * A 主盘候选闸口径短语（①，；两处可见载体共用本函数，杜绝「同一事实两份说法」）。
 *
 * 背景：闸的展示口径（`candidatePercentile` 的派生串「排名前 N%」）原以**字面量**写死在
 * 两处用户可见文案里（Bar 的 A 主盘 tooltip / Panel 的「口径说明」折叠项）⇒ 改旋钮忘改文案即 UI 静默
 * 变假陈述，且无机检能发现。现改由**契约**下发的 `gate` 渲染：前端不再持有那个数字，**也不重算**
 * （`topPercent` 服务端已算好，含 round 吸收 1−0.72 = 28.000000000000004 的浮点尾巴）。
 *
 * 三态纪律（与 server/portfolio.mjs `gateConfigOf` 的消费约定逐条对齐）：
 * ① `mode === 'percentile'`（默认）：渲染「当日方向概率排名前 {topPercent}% 的看涨信号」——
 * 「排名前」是词表登记词（server/caliber-words.json `selection.relative_rank`，池内相对位次）。
 * ② `mode === 'absolute'`（一键回滚档）：`candidatePercentile`/`topPercent` 服务端**恒为 null**，
 * 故**不得**再渲染「排名前 N%」（那会成为第二重假陈述——与「过了某条绝对线」对立），
 * 改用绝对阈值口径「当日方向概率 ≥ {confidenceMin} 的看涨信号」：数值逐字取契约、前端零算术
 * （不 ×100、不 round——概率轴在契约里本就是 0-1，见 src/modules/present/lib/v2Api.ts「涨跌条目：方向概率 0-1」）。
 * ③ `gate` 缺省／`mode` 未知／该模式的数缺失（服务端 catch 分支的 init 响应不含 `gate`，属他单边界）：
 * **不渲染任何口径数字**，退为不宣称选取口径的中性说法——绝不回落到历史硬编码。 */
export function gateClauseOf(gate: PfGate | null | undefined): string {
  const neutral = '当日按方向概率筛选的看涨信号'
  if (!gate) return neutral
  if (gate.mode === 'percentile') {
    const n = gate.topPercent
    return n != null && Number.isFinite(Number(n)) ? `当日方向概率排名前 ${Number(n)}% 的看涨信号` : neutral
  }
  if (gate.mode === 'absolute') {
    const c = gate.confidenceMin
    return c != null && Number.isFinite(Number(c)) ? `当日方向概率 ≥ ${Number(c)} 的看涨信号` : neutral
  }
  return neutral
}

/** 内部理由码（复权/前收/次一 bar/次一交易日等）按序映射成用户语言；
 * 已是用户语言的字符串各规则不命中即原样返回（no-op）。 */
const REASON_WHITEN: [RegExp, string][] = [
  [/floor-lower|floor_?lower|floor_?price/gi, 'AI 预估下限价'],
  [/floor-not-triggered|floor_?(not)?-?(triggered)?/gi, '连续 3 个交易日未满足买入条件'],
  // 现金池填不满半个袖套 → 诚实跳过；与「现金不足」分桶（排序无依赖
  // 两码互不包含，就近对照放置）。
  [/partial-sleeve-cash/gi, '当日现金池余额不足半个仓位'],
  [/insufficient-cash/gi, '现金不足'],
  [/position-exists/gi, '已有持仓'],
  [/max-positions/gi, '持仓达到上限'],
  [/freshness-expired/gi, '信号超过 3 天'],
  // -B：账本 waiting 行信号被裁决/撤单 → 定案 expired 的 reason
  [/superseded-signal/gi, '信号已作废'],
  [/data-gap/gi, '当日数据缺失'],
  [/T\+5\b/gi, '持有第 5 个交易日'],
  [/\bT0\s*(后|之后|过后)?/gi, '信号出现后'],
  [/(D[123]\s*[-–]\s*D[123]|T1[-–]\s*T3|T1-T3|D_[123])/gi, '3 个交易日'],
  [/\bD[123]\b/gi, '第 1-3 个交易日'],
  [/\bE4\b/gi, '提前平仓'],
  [/\bE5\b/gi, '数据顺延'],
  [/\bP4\b/gi, '同票不重复加仓'],
  [/\bP7\b/gi, '五仓上限'],
  [/\bS3\b/gi, '信号新鲜度'],
  [/前收/gi, '前一交易日收盘价'],
  // 次一交易日（补词：buildPendingOps entry 类 reason 用它，旧规则只覆盖「次一 bar/次一根」
  // 致展开层裸显；与同区块日分组标签「下一交易日」同义收敛）
  [/次一 bar|次一根|次一交易日/gi, '下一个交易日'],
  [/基线/gi, '参考价'],
  [/复权/gi, '除权调整后'],
  [/buy-and-hold/gi, '买入持有'],
  // 收紧（n 个交易日等内部码全量白化——默认行零常驻）
  [/观察日/g, '检查日'],
  [/观察期[^。；]*?届满|预测观察期届满|届满(了)?/g, '到期'],
  [/观察期/g, '检查期'],
  [/尚未收盘/g, '当日收盘前'],
  [/尚未(满足|达到)/g, '未满足'],
  [/条件满足时|条件满足/g, '触发条件成立'],
  [/不再参与/g, '不执行'],
  [/判定依据：?/g, '依据：'],
]

export function whitenReason(raw: string | null | undefined): string | null {
  if (!raw) return null
  let r = String(raw)
  for (const [re, to] of REASON_WHITEN) r = r.replace(re, to)
  return r
}
