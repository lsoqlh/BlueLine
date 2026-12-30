// 前后端共享的 server/*.mjs 模块（.mjs 在 tsconfig include 的 src/ 之外，这里补类型声明）。
// 注意：本文件必须是「全局声明文件」（无顶层 import/export），否则 `declare module '*/…'`
// 的通配符环境模块声明会失效（见 git 历史——加 import 后 tsc 报 taxonomy.mjs 隐式 any）。
declare module '*/server/modules/process/taxonomy.mjs' {
  export const TAG_GROUPS: { industry: string; label: string; tags: string[] }[]
  export const TAXONOMY: string[]
  export const TAG_LABELS: Record<string, string>
  export const EXTRA_TAG_LABELS: Record<string, string>
  export function isKnownTag(tag: unknown): tag is string
  export function isAcceptedEventTag(tag: unknown): tag is string
  export function parentTag(tag: string): string | null
  export function tagLabel(tag: string): string
  export function storyTagAttributes(story: { tags?: string[]; events?: { tags?: string[] }[] }): Set<string>
  export const NON_FORECASTABLE_ROOTS: Set<string>
  export const COMPANY_INDUSTRY_ROOTS: Set<string>
  export function isNonForecastable(story: { kind?: string; id?: string; tags?: string[]; title?: string; dek?: string; events?: { date?: string; tags?: string[] }[] }): boolean
}

// 结构化关键词（与 src/types/news.ts 的 EventKeywords 结构一致，无法 import 只能内联）。
type KwAmount = { value: number; currency: string; raw?: string }
type KwShape = {
  actions?: string[]
  freeActions?: string[]
  amounts?: KwAmount[]
  countries?: string[]
  entities?: string[]
  commodities?: string[]
}

// ticker 归一化单一真源（零 import 叶子，前端可直接 import；服务端 access/materialize 已收敛到它）。
declare module '*/server/modules/process/ticker-core.mjs' {
  /** 规范 ticker（trim/大写/长度与字符集校验/港股 5→4 位补零）；不可用返回 null。 */
  export function normalizeTickerCore(raw: unknown): string | null
  /** 兼容「string | { symbol }」两种历史入参形态的归一（materialize/newsStore 口径）。 */
  export function normalizeTickerInput(t: unknown): string | null
}

declare module '*/server/modules/process/util.mjs' {
  export function normalizeKeywords(raw: unknown): KwShape | undefined
  export function isDupByKeywords(ev: unknown, others: readonly unknown[]): boolean
  export function isDupByFingerprint(ev: unknown, others: readonly unknown[], opts?: unknown): boolean
}

// 内部 ID 文本清洗单一真源：server + frontend 共用，前端不再维护第二份正则。
declare module '*/server/shared/internal-id-text.mjs' {
  /** 剥除内部 ID（裸 epoch、关键词+编号、srv-/ev-/ai- 前缀 id、残缺括号）并做标点收尾；幂等。 */
  export function stripInternalIdText(raw: unknown): string
  /** 分段：`srv-/ev-/ai-` id 作为锚点候选段（type='srv'），其余内部引用剥除。 */
  export function splitInternalIdTextParts(raw: unknown): { type: 'text' | 'srv'; text: string }[]
  /** 是否含内部 ID / 引用痕迹（检测器口径，不含普通标点归一）。 */
  export function hasInternalIdText(raw: unknown): boolean
  /** 核对用检测器（与说明同口径）。 */
  export const INTERNAL_ID_AUDIT_PATTERNS: {
    brokenCitationComma: RegExp
    generatedEventNumber: RegExp
    internalSrvId: RegExp
  }
}

// 宏观/完整模式用户可见词表单一出处（端经此声明 import server/product-copy.mjs）。
declare module '*/server/modules/present/product-copy.mjs' {
  export type ProductCopyPair = { macro: string; full: string }
  export const PRODUCT_TERMS: Record<
    'ledger' | 'pending' | 'pendingNoun' | 'evidence' | 'verdictScope',
    ProductCopyPair
  >
  export function term(key: string, macro: boolean): string
  export function pick(pair: ProductCopyPair, macro: boolean): string
  export function fmt(template: string, vars?: Record<string, string | number>): string
  export const TODAY_COPY: {
    sub: ProductCopyPair
    heroBadge: ProductCopyPair
    listHintTitle: ProductCopyPair
    listHint: ProductCopyPair
    listHintEmpty: ProductCopyPair
    emptyAll: ProductCopyPair
    emptyOthers: ProductCopyPair
    groupFootnote: ProductCopyPair
    groupFootnoteAll: ProductCopyPair
    footerFeed: ProductCopyPair
    feedEvidenceBadge: ProductCopyPair
    feedEvidenceTitle: ProductCopyPair
  }
  export const MACRO_CALENDAR_COPY: {
    strip: ProductCopyPair
    stripTitle: ProductCopyPair
  }
  export const STORY_EVIDENCE_COPY: {
    nextEmpty: ProductCopyPair
    nextFootnote: ProductCopyPair
    ledgerPendingLabel: ProductCopyPair
  }
  export const EVENT_FORECAST_COPY: {
    primaryCount: ProductCopyPair
    relatedCount: ProductCopyPair
    promotedNote: ProductCopyPair
    restCount: ProductCopyPair
  }
  export const EVENT_EMPTY_TEXT_MACRO: Record<
    'gated' | 'insufficient' | 'not-evaluated' | 'no-pending' | 'no-event',
    string
  >
}

declare module '*/server/modules/process/title-matching.mjs' {
  export function titleSimScore(a: string, b: string): number
  export function extractNumberTokens(title: string): Set<string>
  export function sharedSpecificNumber(a: string, b: string): boolean
  export function shareNonTrivialToken(a: string, b: string): boolean
}

declare module '*/server/modules/process/source-score.mjs' {
  type SourceTier = import('@/types/news').SourceTier
  export const TIER_DEFAULT_SCORE_SERVER: Record<SourceTier, number>
  export function scoreSourceServer(name: string, tier: SourceTier, url?: string): { score: number; note?: string }
}
