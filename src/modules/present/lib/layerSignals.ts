/**
 * 五层归因前端纯函数与类型。
 *
 * 契约：GET /api/stock/layer-signals?ticker=<yahoo 式 ticker>
 * → { signals: LayerSignal[]（L1→L5 固定序）, mainTension: string|null,
 * maSignal?: MaSignal|null }。
 * maSignal（并购动机信号，ma-prediction-reassessment- 阶段 1）是
 * **可选字段**：backend-dev 并行实现中——缺省/空时前端不渲染任何行（诚实零噪音），
 * 就绪后经同一载荷到达，无前端切换；若后端改走独立端点，切换点仅在
 * LayerAttributionCard.fetchLayerSignals 的合并处（单点注释已标）。
 * 数据获取在组件内 fetch（旁路端点惯例，规则 1：不进 story 视图 / newsStore 状态流），
 * 本文件只放类型 + 静态映射表 + 挑选纯函数（的机检口径）。
 *
 * 挑选规则（机检断言）：
 * eligible(s) = strength ∈ {strong,moderate,weak} 且 direction ∈ {positive,negative,mixed}
 * key(s) = (strengthRank desc, freshnessRank desc, confidenceRank desc, layerIndex asc)
 * 默认态 top-2，方案 叠 L2 席位：L2 eligible 且 strength∈{strong,moderate}
 * 且非 seat1 时必占 seat2（L2 传导路径是站内差异化证据，稀缺即优先）；L2=weak
 * 不占席位，仍可凭基准排序自然入选。同输入同输出（确定性兜底 tie-break）。 */
import { DIRECTION_META } from './direction.ts'

export type LayerKey = 'L1' | 'L2' | 'L3' | 'L4' | 'L5'
export type LayerDirection = 'positive' | 'negative' | 'mixed' | 'unknown'
export type LayerStrength = 'strong' | 'moderate' | 'weak' | 'none'
export type LayerFreshness = '≤7d' | '≤30d' | '>30d'
export type LayerConfidence = 'high' | 'medium' | 'low'

/** 依据引用：ref 形如 event-<id> | er-<from>-<kind> | factor-<code> | quote-<index>。 */
export interface LayerEvidence {
  ref: string
  title: string
  date: string
}

/** 层信号。channel：L2 必填（传导路径），其余层可选；evidence 可空。 */
export interface LayerSignal {
  layer: LayerKey
  label: string
  direction: LayerDirection
  strength: LayerStrength
  freshness: LayerFreshness
  confidence: LayerConfidence
  channel?: string
  evidence?: LayerEvidence[]
}

/**
 * 并购动机信号（ma-prediction-reassessment- 阶段 1）——**状态性信号**，
 * 不进 forecast_events 账本（状态≠事件，不可 hit/miss 裁决；旁路纪律同 company_factors）。
 * 零 LLM、零新数据源：现金跑道/财务健康（company_factors）+ 周期分位 +
 * entity_relations output 边（商品群候选池）纯代码聚合。
 * role：买家/标的判定（board=潜在收购方 / target=潜在并购标的——据此生成 label）。
 * points：动机点句（「现金流强」「周期低谷」「与 XX 同商品链」），渲染时 · 连接。
 * 数据源：**独立端点** GET /api/stock/ma-signals?ticker=（打回 拍实：
 * 字段 asBuyer/asTarget/maHistory → 本结构，映射见 mapMaSignals，纯函数可机检）。 */
export interface MaSignal {
  role: 'board' | 'target'
  label: string
  points: string[]
  evidence?: LayerEvidence[]
}

/** 后端 /api/stock/ma-signals response 契约（仅声明前端消费域，字段以新进程实测为准）。
 * asBuyer —— 本公司作为潜在买家：capability 能力 / timing 窗口 / pool 候选标的池；
 * asTarget —— 本公司作为潜在标的：pressured 被迫出售压力 / pool-buyers 同链买家；
 * maHistory—— GDELT 近 90 天并购报道快照（佐证，非公司全史），caveat 为能力边界声明。
 * 注意：evidence.date 兼容 null（timing/pool 信号无日期）——映射归一为 ''。 */
export interface MaSignalsApi {
  ticker?: string
  caveat?: string
  asBuyer: {
    able: boolean
    signals: { kind: string; strength: string; evidence: { ref: string; title: string; date: string | null; url?: string | null }[] }[]
    pool: { ticker: string; label: string; commodityZh?: string }[]
  }
  asTarget: {
    pressured: boolean
    signals: { kind: string; strength: string; evidence: { ref: string; title: string; date: string | null; url?: string | null }[] }[]
    pool: { ticker: string; label: string; commodityZh?: string }[]
  }
  maHistory: {
    status: string
    note?: string
    items?: { title: string; date: string; url?: string | null }[]
  }
}

/**
 * 公司行动定价语境（数据字段 / 前端呈现）：detectCompanyActionContext 的只读
 * 输出，附在 /api/stock/layer-signals 载荷上（可选字段，缺省/null = 无命中/未接线/异常，
 * 前端据此不渲染徽标——诚实零噪音）。
 * 四类固定 kind（服务端 ACTION_KINDS 顺序 = kinds 输出顺序 = 徽标语序）：
 * M&A / cap-action / suspension / ex-dividend；titles 为该类最近事件标题（≤5，日期倒序），
 * count 为真实条数（titles/eventIds 是截断后的数据字段）。
 * 定性语境——不是方向信号：徽标零颜色编码（红涨绿跌纪律不适用，中性 ink2 族）。 */
export type CompanyActionKind = 'M&A' | 'cap-action' | 'suspension' | 'ex-dividend'

export interface CompanyActionContextKind {
  kind: CompanyActionKind | string
  /** 服务端中文长标签（如「并购重组协商期」）——未映射 kind 的兜底文案源。 */
  label: string
  eventIds: string[]
  titles: string[]
  count: number
  latestDate: string | null
  since: number | null
  notes: string[]
}

/**
 * 除息相位状态——
 * 把「无除息」与「除息不可判」分开（服务端 company-action-context.mjs exDividendState
 * 逐字段同源）：
 * active 窗口（回看 10 天 / 前瞻 lookaheadDays）内有除净日历行 → 相位成立，给出
 * exDate/since（since<0 = 未来除净日）；
 * none 窗口内无日历行且近期无分红线索 → 如实「无除息相位」；
 * uncovered 近期有分红线索（近 30 天事件标题命中分红动作词）但日历无记录 →
 * **除净日不可判**（数据源未覆盖或未公布）；不以线索日期充当相位。
 * 只读消费：徽标走 actionContextBadgeText（kinds 侧），价格区诚实降级句走
 * lib/marketAsof 的 exDividendUncoveredLabel/Title（status='uncovered' 才渲染）。 */
export interface ExDividendState {
  status: 'active' | 'none' | 'uncovered'
  /** 近 120 天是否有过除净日历行（数据源覆盖探针；false = 近月无行，可能是不分红股） */
  calendarEver: boolean
  exDate: string | null
  /** 今天 − 除净日（天）：≥0 已过 / <0 尚未发生；仅 active 有值 */
  since: number | null
  clueCount: number
  clueLatestDate: string | null
  clueLatestTitle: string | null
  /** 线索标题自带的除净日（新闻口径，仅供参考——相位仍以日历为准） */
  clueExDate: string | null
  source: 'dividend-calendar' | null
  /** 服务端诚实说明句（渲染层的完整版来源，收进 title） */
  note: string
}

export interface CompanyActionContext {
  ticker: string
  windowDays: number
  lookaheadDays: number
  hit: boolean
  kinds: CompanyActionContextKind[]
  notes: string[]
  /** 除息相位三态（加法字段：旧进程/未接线 → null，消费方按「不渲染」处理，零噪音） */
  exDividend?: ExDividendState | null
}

/** /api/stock/layer-signals 响应契约（汇总对象；maSignal/actionContext 可选扩展）。 */
export interface LayerSignalsPayload {
  signals: LayerSignal[]
  mainTension: string | null
  maSignal?: MaSignal | null
  actionContext?: CompanyActionContext | null
}

/**
 * 并购视角综述（阶段 2 LLM 试跑）：
 * GET /api/stock/motive-review?ticker=（游客可读）→ 本契约；review=null 且
 * meta.status='not-generated' 为明确空态；POST ?ticker=&force=1（x-admin-token）
 * → 200 同形 + meta.checksum，502 → {review:null, meta:{status:'failed'}, error,
 * violations, contract}（violations.type ∈ pairing/role-name/external-company/
 * advice/prob-num/evidence-invalid/gap-status/boundary，AC-3 词形摘要）。
 * 旁路叙述面（阶段 1 纪律沿用）：不进 story 视图、不进 forecast_events 账本——
 * 状态性叙述不可裁决。text 为全文（\n\n 分段：title / 概览 / 依据链 / 缺口与边界 /
 * 能力边界句——前端整体展示、保留段内换行），首段恒等于 title（可分离渲染）。 */
export interface MotiveReviewApi {
  ticker?: string
  review: {
    title: string
    text: string
    promptVersion: string
    builtAt: number
    evidenceRefs: string[]
    gaps: { status: string; note: string }[]
    tokenUsage: Record<string, unknown> | null
  } | null
  meta: {
    status: 'generated' | 'not-generated' | 'failed'
    promptVersion?: string
    builtAt?: number
    cached?: boolean
    checksum?: string
    error?: string
  }
  error?: string
  violations?: { type: string; detail: string; snippet?: string }[]
  contract?: Record<string, unknown> | null
}

/** 展开态固定渲染顺序（五行）。 */
export const LAYER_ORDER: LayerKey[] = ['L1', 'L2', 'L3', 'L4', 'L5']

/**
 * 用户可见层名（[技术名→用户词] 单一映射）。
 *
 * 技术键 L1-L5 是载荷契约字段（LayerSignal.layer）与内部排序用词，**不出现在任何
 * 用户可见文案**——实测实拍「L1 公司 弱」被读成内部编号。默认态与展开态统一用本表
 * （原 LAYER_SHORT/LAYER_FULL 两表并存，展开态「直接/间接关联方」过长且与默认态不同词）。
 * 词表来源：L1 取；L3 由「产业」改用户词「同行业」（与服务端
 * 同行业密度口径一致）；其余沿用既有短名。 */
export const LAYER_USER_LABEL: Record<LayerKey, string> = {
  L1: '公司本体',
  L2: '关联方',
  L3: '同行业',
  L4: '大盘',
  L5: '宏观',
}

/**
 * 服务端英文枚举 → 用户词（evidence / channel 文本）。
 *
 * 覆盖三处服务端拼进展示文本的枚举（真源：scripts/build-company-factors.mjs）：
 * - financialHealth.verdict：strong/ok/stretched/weak → 强/一般/承压/弱
 * （stretched 取站内「承压」惯例；实测实拍「财务健康：stretched」）；
 * - cashRunway band 兜底词：warning → 偏紧（runwayMonths 缺失时的边缘分支）；
 * - 层强度档：strong/moderate/weak/none → 强/中/弱/无（L3 channel「密度档：x」）。
 * 只在**已知标签前缀 + 冒号**后替换（服务端拼装形态固定），并限定词尾边界——
 * 不碰公司名/代码/管理层表态原文里的正常英文（如「weak demand」不会被误译）。
 * 前端映射而非改服务端：同一批 evidence 文本还被服务端 buildLayerInjectPrompt
 * 按固定形态解析喂 LLM，改源头会动到解析契约（治本方案见交付说明）。 */
const LAYER_ENUM_ZH: Record<string, string> = {
  strong: '强', moderate: '中', weak: '弱', none: '无',
  stretched: '承压', ok: '一般', warning: '偏紧',
}
const LAYER_ENUM_RE = /(财务健康|现金跑道|密度档)：(strong|moderate|weak|none|stretched|ok|warning)(?=[）)。，,\s]|$)/g

/** 展示前把服务端英文枚举译成用户词（无命中时原样返回）。 */
export function zhEnumText(text: string): string {
  return String(text ?? '').replace(LAYER_ENUM_RE, (_, label: string, e: string) => `${label}：${LAYER_ENUM_ZH[e]}`)
}

/** 强度档文案：strong→强 / moderate→中 / weak→弱；none 不渲染。 */
export const STRENGTH_LABEL: Record<LayerStrength, string | null> = {
  strong: '强',
  moderate: '中',
  weak: '弱',
  none: null,
}

/**
 * 方向未判定时的强度依据词 + title。
 *
 * 实测实拍「L3 产业 强」被读成强烈看多——裸强度词没有方向语境，读者会把「强」
 * 当方向强度。方向已判定时方向词（利好/利空/交织）是唯一语义色来源，强度只是档位；
 * 方向未判定（direction='unknown'）时强度来自**非方向性证据**，展示为
 * `${依据词}·${强度}`（如「密度·强」），依据词逐层诚实对应服务端强度来源
 * （server/layer-signals.mjs 各层 strength 注释，前端零新数据）：
 * L1 事件 —— score=0 时 strength=weak 的唯一来源是近 90 天事件活跃度；
 * L2 结构 —— 商品方向不可判时强度来自 entity_relations 边/空间邻距结构（传导方向不判）；
 * L3 密度 —— 同行业近 90 天事件密度档（≥20 strong / ≥8 moderate / ≥1 weak）；
 * L4 幅度 —— 指数涨跌幅度档（|pct|<1% → direction=unknown 且 strength=none，不渲染）；
 * L5 事件 —— 近 30 天宏观事件存在性（有 → weak）。
 * title 逐层为「该层方向未判定（仅${依据}）」——L3 与原句「仅事件密度」逐字一致。 */
const STRENGTH_BASIS_META: Record<LayerKey, { word: string; title: string }> = {
  L1: { word: '事件', title: '仅事件活跃度' },
  L2: { word: '结构', title: '仅关联结构' },
  L3: { word: '密度', title: '仅事件密度' },
  L4: { word: '幅度', title: '仅指数幅度' },
  L5: { word: '事件', title: '仅宏观事件' },
}

/**
 * 强度档展示（方向/强度视觉分离）：
 * - direction ≠ unknown（方向已判定）→ 裸强度词「强/中/弱」，无 title；
 * - direction = unknown（方向未判定）→ `${依据词}·${强度}` + title
 * 「该层方向未判定（仅事件密度）」——强度词绝不单独出现冒充方向；
 * - strength = none → null（不渲染，调用方判空）。
 * 触屏等价：可见文字已含依据词（「密度·」），title 仅桌面端悬停补充。
 * 未识别层键（服务端未来扩层）回退裸强度词 + 通用 title，不静默丢语境。 */
export function strengthDisplay(
  s: Pick<LayerSignal, 'layer' | 'direction' | 'strength'>,
): { text: string; title: string | null } | null {
  const label = STRENGTH_LABEL[s.strength]
  if (!label) return null
  if (s.direction !== 'unknown') return { text: label, title: null }
  const meta = STRENGTH_BASIS_META[s.layer]
  return meta
    ? { text: `${meta.word}·${label}`, title: `该层方向未判定（${meta.title}）` }
    : { text: label, title: '该层方向未判定' }
}

/**
 * 层方向徽章：复用 DIRECTION_META 同族样式（cls 直接取
 * DIRECTION_META.up/down/flat——同一样式族），词汇与行情涨跌完全错开：
 * 利好/利空/交织，绝不用「涨/跌」字样（「涨/跌+▲▼」留给行情）。
 * direction=unknown → null（不渲染徽章）。
 * 徽章内禁止 ▲/▼ 字形与 tabular 数字。 */
export const LAYER_DIRECTION_META: Record<LayerDirection, { label: string; cls: string } | null> = {
  positive: { label: '利好', cls: DIRECTION_META.up.cls },
  negative: { label: '利空', cls: DIRECTION_META.down.cls },
  mixed: { label: '交织', cls: DIRECTION_META.flat.cls },
  unknown: null,
}

/** 基准排序 key 的档位（机检口径）。 */
export const STRENGTH_RANK: Record<LayerStrength, number> = { strong: 3, moderate: 2, weak: 1, none: 0 }
export const FRESHNESS_RANK: Record<LayerFreshness, number> = { '≤7d': 3, '≤30d': 2, '>30d': 1 }
export const CONFIDENCE_RANK: Record<LayerConfidence, number> = { high: 3, medium: 2, low: 1 }
export const LAYER_INDEX: Record<LayerKey, number> = { L1: 1, L2: 2, L3: 3, L4: 4, L5: 5 }

/** 入选资格：strength=none 或 direction=unknown 的层不进默认态
 * （无方向不可谓「最影响」；它们保留在展开态）。 */
export function isEligible(s: LayerSignal): boolean {
  return (
    (s.strength === 'strong' || s.strength === 'moderate' || s.strength === 'weak')
    && (s.direction === 'positive' || s.direction === 'negative' || s.direction === 'mixed')
  )
}

/** 基准排序：eligible 过滤后按 key 降序，layerIndex 升序确定性兜底。 */
export function rankEligible(signals: LayerSignal[]): LayerSignal[] {
  return signals.filter(isEligible).sort((a, b) =>
    (STRENGTH_RANK[b.strength] - STRENGTH_RANK[a.strength])
    || (FRESHNESS_RANK[b.freshness] - FRESHNESS_RANK[a.freshness])
    || (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence])
    || (LAYER_INDEX[a.layer] - LAYER_INDEX[b.layer]))
}

/**
 * 默认态挑选（C，机检断言）：
 * seat1 = 基准排序第 1 名
 * seat2 = L2 若 eligible 且 strength∈{strong,moderate} 且非 seat1，否则排序第 2 名
 * 入选不足 2 层显示实际条数，禁止空行凑 N。 */
export function pickTop2(signals: LayerSignal[]): LayerSignal[] {
  const ranked = rankEligible(signals)
  if (ranked.length === 0) return []
  const seat1 = ranked[0]
  const l2 = signals.find((s) => s.layer === 'L2')
  const l2Seat =
    l2 && isEligible(l2) && (l2.strength === 'strong' || l2.strength === 'moderate') && l2 !== seat1
      ? l2
      : null
  const seat2 = l2Seat ?? ranked[1] ?? null
  return seat2 ? [seat1, seat2] : [seat1]
}

/** 头行计数 N 口径：strength ≠ none 的层数（含 direction=unknown 的层——
 * 它们展开态有依据可看，诚实计入）。 */
export function basisCount(signals: LayerSignal[]): number {
  return signals.filter((s) => s.strength !== 'none').length
}

/** 依据摘要源（机检断言）：L2 行取 channel（传导路径是 L2 的信息核心），
 * 其余层取 evidence[0].title；L2 channel 缺失时防御性回退 evidence[0].title。 */
export function evidenceSummaryOf(s: LayerSignal): string {
  const first = s.evidence?.[0]?.title ?? ''
  const src = s.layer === 'L2' ? (s.channel ?? '') : first
  return src || first || ''
}

/** 内容侧截断 ≤24 全角字符（按码点截断；不带省略号——
 * 视觉截断由渲染侧 line-clamp/truncate 的 CSS 省略号负责，避免双省略号）。 */
export function clip24(text: string): string {
  return Array.from(text.trim()).slice(0, 24).join('')
}

/** 默认态行摘要：证据源截断到 ≤24 全角字符（title 全文由调用方单独保留）。
 * 实测：先过 zhEnumText（英文枚举中文化）再截断——截断口径与
 * verify-ui 的期望副本同源（那边同步 zhEnumText 再 clip24）。 */
export function clippedSummary(s: LayerSignal): string {
  return clip24(zhEnumText(evidenceSummaryOf(s)))
}

/**
 * 公司行动徽标短文案表（映射，kind → 徽标词）。ex-dividend 单独成词
 * 「除息期」而非并入 cap-action：两者语义不同类——cap-action 是「权益结构真的变了」
 * （增发/回购注销/拆合股/供配股），ex-dividend 是「除净日前后价格的机械调整」
 * （含未来日期，lookahead 30 天）；合并成「公司行动期」会同时丢信息（股本变动没了）
 * 和误标（纯除息票会被写成股本交易）。成本仅 3 字，375px 由 truncate+title 兜底。 */
const ACTION_KIND_BADGE: Record<string, string> = {
  'M&A': '重组/并购期',
  'cap-action': '股本交易期',
  suspension: '停复牌期',
  'ex-dividend': '除息期',
}

/**
 * 徽标文案：多 kind 以 · 连接，语序 = 服务端传入序（= ACTION_KINDS 序）。
 * 未知 kind（服务端未来扩展）回退服务端中文 label，再回退原始 kind——不静默丢弃语境；
 * 全空/无命中 → 空串（调用方据此不渲染徽标）。 */
export function actionContextBadgeText(ctx: CompanyActionContext | null | undefined): string {
  return (ctx?.kinds ?? [])
    .map((k) => ACTION_KIND_BADGE[k.kind] ?? (String(k.label ?? '').trim() || String(k.kind ?? '').trim()))
    .filter(Boolean)
    .join('·')
}

/**
 * 徽标 title 说明：「近 N 天检测到公司行动类事件（前 2 条标题…）」。
 * N 取载荷 windowDays（服务端口径，默认 90）；标题按 kinds 序取前 2 条（与徽标词序同源），
 * 无标题时只留前半句。触屏等价 = 徽标字面本身在卡头可见，title 仅为桌面端悬停补充。 */
export function actionContextTitle(ctx: CompanyActionContext | null | undefined): string {
  const kinds = ctx?.kinds ?? []
  if (!kinds.length) return ''
  const days = Number.isFinite(Number(ctx?.windowDays)) ? Number(ctx?.windowDays) : 90
  const titles = kinds.flatMap((k) => k.titles ?? []).filter(Boolean).slice(0, 2)
  const head = `近 ${days} 天检测到公司行动类事件`
  return titles.length ? `${head}（${titles.join('；')}…）` : head
}

/** 并购动机标签行的判定文案（样例：「潜在并购标的：现金流强·周期低谷·与 XX 同商品链」）。
 * 无 label/points 时返回空串（调用方据此不渲染行——诚实零噪音）。 */
export function maLineText(ma: MaSignal | null | undefined): string {
  if (!ma) return ''
  const pts = (ma.points ?? []).filter(Boolean).join('·')
  const label = (ma.label ?? '').trim()
  if (!label && !pts) return ''
  return label && pts ? `${label}：${pts}` : label || pts
}

/** 动机点句固定表（kind → 短句；与后端信号 kind 一一对应，纯前端词典不改后端）。 */
const MA_KIND_POINT: Record<string, string> = {
  capability: '现金流强，具备收购能力',
  // timing 的窗口强弱由 strength 分档：降档短句（低位=好窗）强/中 → 低谷好窗；弱 → 窗口一般
  'timing-good': '周期低谷，收购窗口好',
  'timing-soso': '周期窗口一般',
  'forced-sale': '资金承压（短跑道），有出售压力',
}

/**
 * 后端 /api/stock/ma-signals 归一 → 前端 MaSignal / null（打回口径：
 * asBuyer/asTarget/maHistory → {role,label,points,evidence}）。纯函数可机检。
 * 规则（诚实优先，不编造）：
 * - role/label：asBuyer.able → board「潜在收购方」；asTarget.pressured → target
 * 「潜在并购标的」；两者皆真由 able 优先（label 不回退——接口容忍型既定）。
 * 两者皆假 → 返回 null（无信号行，零噪音）。
 * - points：按信号 kind 固定词典映射（capability/timing/forced-sale），pool 类取
 * 候选池前 2 名公司名拼接「与 XX、YY 同商品链」；timing 按 strength 分档
 * （strong/moderate=低谷好窗，weak=窗口一般）。被收购侧（asTarget）点句仅在
 * pressured=true 时纳入——pressured=false 时后端仍无条件下发 pool-buyers
 * （候选池上下文），纳入会造成「非标的却被标标的」且与买家侧 pool 点重复
 * （实测 0857.HK 双重「中国石油」）；honest 规则：标的事件未激活不渲染点句。
 * 重复点去重。
 * - evidence：两侧 signals 的 evidence 展平（不受 pressured 门控——依据本身
 * 是真实上下文，仅点句做叙事门控）+ maHistory.status=ok 时补一条佐证
 * （title=note，date 空串——组件侧防御已支持）；证据 date 为 null 归一为 ''。 */
export function mapMaSignals(api: MaSignalsApi | null | undefined): MaSignal | null {
  if (!api) return null
  const buyer = api.asBuyer ?? { able: false, signals: [], pool: [] }
  const target = api.asTarget ?? { pressured: false, signals: [], pool: [] }
  if (!buyer.able && !target.pressured) return null

  const points: string[] = []
  const seen = new Set<string>()
  const pushPt = (pt: string) => {
    if (pt && !seen.has(pt)) { seen.add(pt); points.push(pt) }
  }
  for (const s of buyer.signals ?? []) {
    if (s.kind === 'capability' || s.kind === 'forced-sale') pushPt(MA_KIND_POINT[s.kind])
    else if (s.kind === 'pool') pushPt(maPoolPoint(buyer.pool, '与'))
    else if (s.kind === 'timing') pushPt(s.strength === 'weak' ? MA_KIND_POINT['timing-soso'] : MA_KIND_POINT['timing-good'])
  }
  if (target.pressured) {
    for (const s of target.signals ?? []) {
      if (s.kind === 'forced-sale') pushPt(MA_KIND_POINT['forced-sale'])
      else if (s.kind === 'pool-buyers') pushPt(maPoolPoint(target.pool, '候选买家'))
    }
  }

  const evidence: LayerEvidence[] = []
  const evSeen = new Set<string>()
  for (const s of [...(buyer.signals ?? []), ...(target.signals ?? [])]) {
    for (const e of s.evidence ?? []) {
      if (!e?.ref || evSeen.has(e.ref)) continue
      evSeen.add(e.ref)
      evidence.push({ ref: e.ref, title: e.title ?? '', date: e.date ?? '' })
    }
  }
  const mh = api.maHistory ?? { status: 'missing' }
  if (mh.status === 'ok' && mh.note) {
    evidence.push({ ref: 'ma-history', title: mh.note, date: '' })
  }

  const role: MaSignal['role'] = buyer.able ? 'board' : 'target'
  const label = role === 'board' ? '潜在收购方' : '潜在并购标的'
  return { role, label, points, evidence }
}

/** pool 点句：候选池前 2 名公司名 → 「与 A、B 同商品链」/「候选买家 A、B」（同链=候选池语义）。 */
function maPoolPoint(pool: { label: string }[] | undefined, prefix: string): string {
  const names = (pool ?? []).slice(0, 2).map((m) => m.label).filter(Boolean)
  if (names.length === 0) return prefix === '与' ? '有同商品链候选' : '有候选池'
  return prefix === '与' ? `与 ${names.join('、')} 同商品链` : `候选买家 ${names.join('、')}`
}
