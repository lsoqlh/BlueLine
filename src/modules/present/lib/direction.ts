/**
 * 涨跌方向（up/down/flat）的单一着色与词汇来源。
 *
 * 架构收敛的架构债收敛：此前有三处平行实现——
 * ForecastLedger.PriceDirectionText 的词→类映射、
 * StoryPage 的 DIRECTION_META、
 * MarketsPage 的内联三元，
 * 且 flat 词汇分裂为「横盘」（StoryPage）/「震荡」（记录、市场页）。
 * 现统一为这里的 DIRECTION_META，三处同源；flat 词汇统一为「横盘」——
 * 方向预测 flat = 横盘整理（sideways），「震荡」暗示波动幅度、语义不准。
 * 词汇只在渲染时由 direction 枚举派生，不落库、不进搜索索引，改词无数据迁移成本。
 *
 * 字段语义：
 * label — 中文词汇（看涨/看跌/横盘）
 * cls — 徽章样式（描边 + 文字色），方向/行情文案用
 * 勿加同色低透明底（text-X + bg-X/NN 禁用组合，样式规范）
 * textCls — 文本样式（含 up/down 的 font-semibold 强调），StoryPage/MarketsPage 行内文字用
 * color — 去字重的纯着色类，PriceDirectionText 自行叠加强调字重（semibold/bold）用
 * arrow — 方向箭头（▲/▼），与 color 同源同档；现货/期货行「箭头 + 数字 + 颜色」三件
 * 必须一起派生自同一方向，禁止各自内联三元（见下方「展示值与方向同源」段）
 *
 * 与 tailwind 自定义色 text-up（朱砂红）/text-down（墨绿）同源，全站红涨绿跌一致。 */
export type PriceDirection = 'up' | 'down' | 'flat'

export const DIRECTION_META: Record<PriceDirection, { label: string; cls: string; textCls: string; color: string; arrow: string }> = {
  up: { label: '看涨', cls: 'border-up/50 text-up', textCls: 'font-semibold text-up', color: 'text-up', arrow: '▲' },
  down: { label: '看跌', cls: 'border-down/50 text-down', textCls: 'font-semibold text-down', color: 'text-down', arrow: '▼' },
  flat: { label: '横盘', cls: 'border-ink2 bg-paper2/60 text-ink2', textCls: 'text-ink2', color: 'text-ink2', arrow: '—' },
}

/** direction 枚举 → 中文词汇（替代各处的 `dir === 'up' ? '看涨' : ...` 内联三元）。 */
export function directionLabel(d: PriceDirection): string {
  return DIRECTION_META[d].label
}

// ── 展示值与方向同源──────────────────────
//
// 病根：屏幕上「数字」与「颜色/箭头/正负号」取自**不同来源**——数字按展示精度四舍五入、
// 方向却按**原始符号**判定，于是出现自相矛盾的读数：
// · 现货 铁矿石(澳) change=+0.22 → 数字被截成 `+0`，仍按 +0.22 着红
// · 现货 Henry Hub change=−0.09 → 数字被截成 `−0`，仍按 −0.09 着绿（负零亦缺陷）
// · 预测进度 `+0.00%`（changePct=0）→ 按 `pct >= 0` 着红
//
// 判据层次（唯一入口，两个纯函数串起来用，禁止任一端各自判方向）：
// 原始真值 --toDisplayValue(digits)--> **展示值** --directionOfDisplayValue--> up|down|flat
// 即：先按展示精度得出展示值，**再由展示值**决定方向/颜色/箭头/正负号。
// 于是「恰为 0」与「四舍五入后为 0」走同一档 = flat（中性 DIRECTION_META.flat.color =
// text-ink2，箭头）——与站内既有「0 显示为 — 中性」口径一致（旧实现里恰为 0 的行
// 本来就是中性，缺的只是让四舍五入后为 0 的行走同一判据）。

/** 真值 → 展示值：按**展示小数位**折算（舍入与 toFixed/toLocaleString 同口径），
 * 并把负零归一为 0——「−0」本身即缺陷，`+0` / `−0` 一律落到中性 0。 */
export function toDisplayValue(value: number, digits: number): number {
  const rounded = Number(value.toFixed(digits))
  return rounded === 0 ? 0 : rounded // −0 === 0 为真：负零在此归一为 +0
}

/** 展示值 → 方向。入参必须是 toDisplayValue 的产物（**展示值**），不是原始真值。 */
export function directionOfDisplayValue(displayValue: number): PriceDirection {
  return displayValue > 0 ? 'up' : displayValue < 0 ? 'down' : 'flat'
}

// ── 现货涨跌「展示精度（digits）」单一真源────────────────────
//
// 病根：同一份 /api/spot 数据在站内有三种读数——SpotBoard 恒 0 位、CommodityPane 按量纲
// 0/2 位、StoryPage 现货兜底行 0 位——三处各自论精度、各自判方向，于是 `change=+0.22`
// 在 /markets 是中性 `—`、在 /terminal/commodity 是红色 `▲ +0`（同一品种两种互相矛盾的读数）。
//
// 判据（`` 方案，
// 全批； 跨面一致 + 单一精度真源）
// ① **量纲分档**：`美元 / 美分 / MMBtu` 计价 → 2 位（日涨跌常 <1）；其余（元/吨、元/千克…）→ 0 位。
// ② **升位保底**：按本档四舍五入后展示值为 0、而**真值非 0** ⇒ 升 1 位显示（0 位档 → 1 位）。
// **上限锁死 1 位**（`SPOT_CHANGE_DIGITS_MAX`）——不做无限精度，`<0.05` 的变动仍归 `—` 中性。
// **真 0（含 −0）不升**：0 是合法零值，不是「小于分辨率」。
// ③ 方向仍由**升位后的展示值**决定 —— 判据链一字不动
// `spotChangeDisplay` 内部就是 `toDisplayValue(digits) → directionOfDisplayValue`。
//
// 消费点：`SpotBoard`（/markets 等 4 个宿主）、
// `CommodityPane`（/terminal/commodity）、`StoryPage` 现货兜底行。
// 非方向载体（图表轴标签/价格文本，位数可不同、不得用于方向）不属本真源。

/** 升位保底的上限：**最多 1 位小数**（升位只从 0 位档升到 1 位档，绝不出 ≥2 位的升位路径）。 */
export const SPOT_CHANGE_DIGITS_MAX = 1 as const

/** 量纲分档：该单位的**基准**展示小数位。美元/美分/MMBtu 计价 → 2 位，其余 → 0 位。 */
export function spotBaseDigits(unit?: string | null): 0 | 2 {
  return unit != null && /美元|美分|MMBtu/.test(unit) ? 2 : 0
}

/** 该行实际展示小数位 = 量纲档 + 升位保底（上限锁死 1 位）。
 * 返回类型 `0 | 1 | 2` 即编译期证据：升位路径恒返回 1（`SPOT_CHANGE_DIGITS_MAX`），
 * 2 只可能来自基准档（美元/美分/MMBtu），不存在「升到 2 位以上」的路径。 */
export function spotChangeDigits(change: number, unit?: string | null): 0 | 1 | 2 {
  const base = spotBaseDigits(unit)
  // 升位保底：本档四舍五入为 0 而真值非 0（−0 归一后同样命中）⇒ 升到上限档；
  // 真 0（`change === 0`，含 −0）不满足前件，保持本档 ⇒ 仍走 flat 中性 `—`。
  if (base < SPOT_CHANGE_DIGITS_MAX && change !== 0 && toDisplayValue(change, base) === 0) {
    return SPOT_CHANGE_DIGITS_MAX
  }
  return base
}

/** 按**展示小数位**格式化数值（数字面格式化也单一真源，三面同字串）。 */
export function fmtSpotDigits(value: number, digits: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: digits })
}

export interface SpotChangeDisplay {
  /** 本行展示小数位（量纲档 + 升位保底） */
  digits: 0 | 1 | 2
  /** 展示值 = `toDisplayValue(真值, digits)`（方向与数字的共同上游） */
  displayValue: number
  direction: PriceDirection
  /** 箭头（▲/▼/），与 direction 同源（DIRECTION_META.arrow） */
  arrow: string
  /** 数字面（含正负号；真 0 时为空串——此时不出数字，只出中性箭头） */
  number: string
  /** 涨跌件文本次一真源：`▲ +0.2` / `▼ -0.09` / `—`——三面逐字共用，禁各自拼串 */
  text: string
}

/** 现货涨跌件的**唯一入口**：真值 + 单位 → 展示位/展示值/方向/箭头/数字/文本，一次派生。
 * 三面（SpotBoard / CommodityPane / StoryPage 兜底行）一律消费本函数，不得再各自定精度、
 * 各自判方向、各自拼串——这是 跨面一致（同数字、同符号、同箭头、同色）的结构保证。 */
export function spotChangeDisplay(change: number, unit?: string | null): SpotChangeDisplay {
  const digits = spotChangeDigits(change, unit)
  const displayValue = toDisplayValue(change, digits)
  const direction = directionOfDisplayValue(displayValue)
  // 真 0（含四舍五入后为 0）不出数字也不出正负号 ⇒ 负零不产生「-0」/「-0.0」。
  const number = displayValue === 0 ? '' : `${direction === 'up' ? '+' : ''}${fmtSpotDigits(displayValue, digits)}`
  const arrow = DIRECTION_META[direction].arrow
  return { digits, displayValue, direction, arrow, number, text: number === '' ? arrow : `${arrow} ${number}` }
}

// ── 现货「价格」展示精度：同一真源（精度口径·价格面）─────────────────
//
// 病根（与涨跌列同源，只是载体不同）：同一份 /api/spot 的 `price` 在站内有**三种读数**——
// · `SpotBoard` 恒 0 位（`maximumFractionDigits: 0`）⇒ /markets `Henry Hub 3`
// · `StoryPage` 兜底行恒 2 位（`fmtDaily`）⇒ /story/commodity-SPOT-NG `2.81`（同日频行 `694.22`）
// · `CommodityPane` 按量纲基准档 ⇒ /terminal/commodity `2.81` / `694`
// 同一品种价格在两个面读数不同 = `样式规范` A 类「同一名词两个数字」。
// （`` 已登记该项
// 按「信息密度更高」偏好：**统一到量纲档**——让用户看到 2.81 而不是 3
// 不得反向把 CommodityPane 压成 0 位。）
//
// 判据（与涨跌列**同一支分档函数**，不另造第四套）：
// 价格展示位 = **量纲基准档** `spotBaseDigits(unit)`（美元/美分/MMBtu → 2 位，其余元/吨、
// 元/千克、元/克… → 0 位）。价格**不含升位保底**（`spotChangeDigits` 的「极小值升位」是
// 涨跌列专用判据：价格不存在「被截成 0」的失真场景，0 位档的价格量级恒 ≫ 1）。
//
// 边界：**价格不是方向载体**——不参与 up/down/flat 判定、不带颜色/箭头；本真源只出数字面。
// 消费点（三面逐字同源）：`SpotBoard`（/markets 等 4 个宿主）、`CommodityPane`（列表行 /
// 概览头 / 走势图与 hover / 图例——替换其原私有 `spotFmt`）、`StoryPage` 兜底行与日频收盘行。

/** 价格展示小数位 = 量纲基准档（与涨跌列共用 `spotBaseDigits`；价格不含升位保底）。 */
export function spotPriceDigits(unit?: string | null): 0 | 2 {
  return spotBaseDigits(unit)
}

/** 现货**价格**数字面的单一格式化入口（三面价格逐字同源；不参与方向判定）。 */
export function fmtSpotPrice(value: number, unit?: string | null): string {
  return fmtSpotDigits(value, spotPriceDigits(unit))
}

/** 行情总量（含零值），按亿或万缩写。 */
export function fmtMarketAmount(v?: number | null) {
  if (v == null || !Number.isFinite(v)) return null
  const abs = Math.abs(v)
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  if (abs >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
}
