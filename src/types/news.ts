// ─── Core data model ────────────────────────────────────────────────────────
// The product is story-centric: a Story is a living entity with a timeline of
// events, an urgency level that drives the AI refresh cadence, source-tiered
// reliability, topic tags, and geolocation.

export type SourceTier =
  | 'official'      // governments, intl bodies, militaries, companies directly involved
  | 'wire'          // Reuters, AP, AFP
  | 'mainstream'    // established outlets with editorial process
  | 'state_media'   // state-affiliated outlets — flagged for editorial bias
  | 'osint'         // open-source intelligence / data trackers
  | 'rumor'         // unverified social posts, anonymous channels

export interface Source {
  id: string
  name: string
  tier: SourceTier
  /** 0–100 credibility score, adjusted by tier plus source/domain heuristics */
  score: number
  note?: string
  /** article URL when the source was registered from a live AI sweep */
  url?: string
}

export interface GeoPoint {
  lat: number
  lon: number
  place: string
  /** 坐标精度分层（设施/矿区精确 → 大洲/海域不可定位）。服务端 placePrecision 算好，前端只消费。 */
  precision?: 'T0' | 'T1' | 'T2' | 'T3' | 'T4'
}

export interface NewsEvent {
  id: string
  /** ISO date string */
  date: string
  title: string
  /** AI-generated key-information summary */
  summary: string
  /** major events are highlighted on the timeline; minor ones condensed */
  major: boolean
  /** 两级事件存储：false = raw 层未富化（商品历史回填，摘要空、零 LLM）；true = 已 AI 富化 */
  enriched?: boolean
  sourceIds: string[]
  tags: string[]
  location?: GeoPoint
  /** hero image URL when the source article provides one */
  imageUrl?: string
  /** 本条动态明确提及的上市公司代码（服务端实体证据标注；渲染为进入个股页的入口） */
  tickers?: string[]
  /** 事件级结构化关键词（LLM 生成，稀疏可选；只用于去重，不挂实体/个股页） */
  keywords?: EventKeywords
  /** 官方更正摘要：如「[已被中期财报更正：归母净利 87.53 亿元]」。
 * 原文数字一律不改（title/summary/keywords.amounts 保持原报道口径）——本字段只承载
 * 「该行已被官方口径更正」的标记与正确值，由事件卡 badge + 更正行 + 金额行展示。
 * 有值才下发（无更正的行两个键都不带，不发明 false）。只读字段、不进签名计算。 */
  correction?: string
  /** 存在性标记：与 correction 同进同出（前端判 badge 不必解析字符串） */
  hasCorrection?: boolean
  /** 个股页派生时间线注入：该事件实际所属的源专题（仅前端派生视图标注，不落库） */
  fromStoryId?: string
  fromStoryTitle?: string
}

// ─── 事件详情页（/api/event/:id）────────────────────────────────────────────

/** 事件所属专题/个股清单条目：forecast JSON 原样携带，活跃提取口径由前端 extractPending 维护 */
export interface EventStorySummary {
  id: string
  kind: 'topic' | 'stock'
  title: string
  urgency: number
  isPrimary: boolean
  /** 专题/个股总事件数 */
  eventTotal: number
  /** 该专题/个股最新一条事件日期（ISO，可能缺失） */
  latestEventDate?: string
  /** 个股视图的 ticker（kind='stock' 时必有；个股链接/名称解析依赖它） */
  tickers?: string[]
  forecast?: StoryForecast
  /** 预测全部被低置信闸门拦截后的 24h 冷却标记（forecast=NULL 但 forecast_at 有值） */
  forecastGatedAt?: string
}

/** 前后文脉切片条目（主专题时间线内前后各 N 条） */
export interface EventContextSummary {
  id: string
  date: string
  title: string
  major: boolean
}

/** GET /api/event/:id 完整响应 */
export interface EventDetail {
  event: NewsEvent
  /** 事件信源直接解析好（前端 sources registry 可能缺新源） */
  sources: Source[]
  stories: EventStorySummary[]
  /** 主专题前后文脉；无任何所属专题时为 null */
  context: {
    storyId: string
    storyTitle: string
    before: EventContextSummary[]
    after: EventContextSummary[]
  } | null
}

/** 事件级金额关键词（折成货币 base unit，如 1.5 亿美元 → value=150000000, currency=USD） */
export interface AmountKeyword {
  value: number
  currency: string
  raw?: string
}

/**
 * 事件级结构化关键词（关键词管线）。稀疏可选：LLM 只输出确有把握的字段。
 * - actions：受控动词（server/actions.mjs 词典，normalizeAction 归一）
 * - freeActions：映射不上受控词典的原始动作（只观测、不参与去重）
 * - amounts：结构化金额 {value, currency, raw}
 * - countries：ISO 3166 alpha-2
 * - entities：私有公司/组织/人名（无 ticker，只用于去重，绝不建实体/个股页）
 * - commodities：SPOT-* 键（复用 COMMODITY_ENTITY_TERMS） */
export interface EventKeywords {
  actions?: string[]
  freeActions?: string[]
  amounts?: AmountKeyword[]
  countries?: string[]
  entities?: string[]
  commodities?: string[]
}

export type StoryStatus = 'breaking' | 'active' | 'closed'

/** AI 根据已有动态推测的后续事件（最多 5 个，可为空数组） */
export interface ForecastEvent {
  /** YYYY-MM-DD，预计发生日期（未来） */
  date: string
  /** 预测生成日 YYYY-MM-DD（与预计发生日并置展示；forecast_events.created_at 落定后不变）。
 * 旧 JSON 回退路径/历史数据可能缺失。 */
  created?: string
  title: string
  /** 推测依据 */
  rationale?: string
  /** 裁决来源：到期拿什么判（官方文件/数据发布/法院/交易所公告等）。缺失=未提供。 */
  resolutionSource?: string
  /** 证伪条件：什么情况算这条预测错了。缺失=未提供。 */
  falsification?: string
  confidence?: 'high' | 'medium' | 'low'
  /** 预测类型：calendar=已宣布的日历事实（财报日期/政策生效日，命中率高但零信息量，不计入命中率）；result=结果预测 */
  predType?: 'calendar' | 'result'
  /** 生成时分类：date_sensitive=过了日期性质/市场影响就变（硬日期裁决）；date_insensitive=关键是最终会不会发生（观察期裁决）。可选，向前兼容旧数据（缺失默认 date_sensitive）。 */
  dateSensitivity?: 'date_sensitive' | 'date_insensitive'
  /** 日期精度（date 为精度窗口起点）：day=当天/week=该周 7 天内/month=该日历月内。可选，向前兼容旧数据（缺失默认 day）。 */
  datePrecision?: 'day' | 'week' | 'month'
  /** 该推测事件明确提及的上市公司代码（服务端实体证据标注） */
  tickers?: string[]
  /** 支撑本预测的时间线事件 id（1-6 个，生成时从喂入的事件时间线选取；落库时服务端
 * 白名单钳制：只保留该 story 事件 id 集合中存在的、去重、上限 6）。前端点击预测
 * 过滤时间线用（预测与时间线相辅相成）。旧预测无此字段 = 无依据标注，前端视为空
 * 数组（不做过滤）。 */
  evidenceEventIds?: string[]
  /** 内容价值 0-3（价值闸门过门时锁定；LLM 自评 + 代码校验，只降不升） */
  contentValue?: number
  /** 总价值 = 时间价值 + 内容价值（0-6，生成时锁定，排序/星标用）。旧数据缺失（存量不追诉） */
  valueTotal?: number
  /** 复盘结论（日期过后由服务端 cron 对照实际动态评定）；缺失=待复盘。
 * partial=核心进展已发生但未完全达成预测的具体结果（单独计数，不进命中率分母）。
 * unverifiable=无法证实（窗口已过但查无任何正/负证据，note 记录已查源清单；
 * 与 partial 一样不进命中率分母，只计入 total）。
 * miss 的 note 记录"实际发生了什么/无对应进展"。 */
  verdict?: {
    status: 'hit' | 'partial' | 'miss' | 'unverifiable'
    note?: string
    gradedAt?: string
  }
}

/** 服务端由 forecast_events 账本表组装（B 方案：entities/stories.forecast JSON
 * 列退化为缓存、读侧不再信任）。组装形状与旧 JSON 契约一致，前端零改动。 */
export interface StoryForecast {
  /** ISO 时间戳：本次预测生成时间 */
  at: string
  /** 未来/待验证的推测 */
  events: ForecastEvent[]
  /** 已到期归档（含复盘结论），按 gradedAt 倒序，服务端最多保留 20 条 */
  graded?: ForecastEvent[]
}

/** 全量战绩原始计数（命中/部分/未中/无法证实/待验证），命中率真源。rate 阈值由 signals.ts 统一裁决。
 * partial（核心进展已发生但未完全达成）与 unverifiable（无法证实，查无任何证据）
 * 单独计数、不进命中率分母（分母=hit+miss），但均计入 total（已裁决总数）。 */
export interface ForecastRecord {
  event: { hit: number; partial: number; miss: number; unverifiable: number; pending: number }
  /** 事件预测按 date_sensitivity 拆账：date_sensitive/date_insensitive 各自原始计数。
 * 与 event 聚合同源（两者相加 = event），服务端只回原始数、不设率/门槛。 */
  eventBySensitivity?: {
    date_sensitive: { hit: number; partial: number; miss: number; unverifiable: number; pending: number }
    date_insensitive: { hit: number; partial: number; miss: number; unverifiable: number; pending: number }
  }
  /** 事件预测按 date_precision 拆账（价值模型）：day/week/month 各自原始计数，
 * 公共命中率拆分展示用。服务端只回原始数、不设率/门槛（前端 signals.ts 统一裁决）。 */
  eventByPrecision?: {
    day: { hit: number; partial: number; miss: number; unverifiable: number; pending: number }
    week: { hit: number; partial: number; miss: number; unverifiable: number; pending: number }
    month: { hit: number; partial: number; miss: number; unverifiable: number; pending: number }
  }
}

/** 个股行情快照（/api/stock/snapshot；datapro 数据集 + Yahoo 摘要富集，依附实体旁路下发，不进 story） */
export interface StockSnapshot {
  price: number | null
  changePct?: number | null
  /** 市盈率 TTM（datapro）；美股无实时权限时由 Yahoo trailingPE（price/trailingEps）补缺 */
  pe?: number | null
  /** 总市值（datapro 同花顺口径；美股由 Yahoo price.marketCap 补缺） */
  marketCap?: number | null
  /** 市净率 PB（Yahoo defaultKeyStatistics.priceToBook；datapro 无此字段） */
  pb?: number | null
  /** 预期市盈率 forward PE（Yahoo defaultKeyStatistics.forwardPE，仅供参考未展示） */
  forwardPe?: number | null
  /** 行业（快照契约 additive 字段：datapro metadata 优先 → Yahoo assetProfile sector/industry 兜底；
 * 四栏第三列基本面卡行业真源，缺失时前端降级事件标签聚合） */
  industry?: string | null
  /** 52 周最高/最低（Yahoo chart meta range=1y） */
  fiftyTwoWeekHigh?: number | null
  fiftyTwoWeekLow?: number | null
  turnover?: number | null
  /** 当日成交量/成交额（datapro 实时快照有；美股降级快照取自最近日线） */
  volume?: number | null
  amount?: number | null
  /** 当日最高/最低（datapro 实时快照；美股降级快照无） */
  high?: number | null
  low?: number | null
  d5?: number | null
  d20?: number | null
  d60?: number | null
  asof?: string | null
  /** false = 无实时权限市场（美股等）的最近收盘价 */
  realtime?: boolean
  /** 市场状态（契约 additive 字段）：open/closed/premarket/afterhours；
 * 市场未知（美股裸代码等）或日历取不到 → null（诚实未知）。**不决定收盘/盘中标签**
 * （标签口径见 lib/marketAsof.ts，由 isFinalClose 判定）——只作契约保留字段。 */
  marketState?: 'open' | 'closed' | 'premarket' | 'afterhours' | null
  /** 该 asof 是否已确认为当日最终收盘（契约 additive 字段）：
 * true → 前端标「收盘 MM/DD」；false → 标「盘中 HH:mm」（asof 为市场本地带偏移 ISO）。 */
  isFinalClose?: boolean | null
  /** 收市待确认（契约 additive 字段）：市场已收市但当日 bars 尚未回填——
 * 快照为最近可用（通常上一交易日），将自动补拉/次日确认。true → 前端标
 * 「收市待确认 · MM/DD」并优先于 isFinalClose（口径单一真源 lib/marketAsof.ts）；
 * 缺省（旧进程/旧缓存）→ 现逻辑不变。 */
  dailyPending?: boolean | null
}

/** 日频 K 线一根（/api/stock/history） */
export interface StockBar {
  date: string
  open?: number | null
  high?: number | null
  low?: number | null
  close: number
  volume?: number | null
  /** 成交额（datapro 日频带；美股/港股/A股均有，单位随币种） */
  amount?: number | null
}

/** 个股基本面分析（贝莱德式备忘录）：cron 每周刷新，展示在个股页预测框顶部 */
export interface StockAnalysis {
  at: string
  /** 一段话总评（含明确倾向） */
  summary: string
  sections: { key: string; title: string; text: string }[]
}

export interface Story {
  id: string
  /** 该 story 全部待验证预测引用的证据事件 id（`/api/view/today` 下发）。
 * `/today` 的更新流用它判断「预测依据」徽章/段内置顶；全量 state 路径不填（页面自算）。 */
  evidenceEventIds?: string[]
  /** 专题身份：'topic' 一般专题 / 'stock' 个股页。唯一判据，见 server/stock-topics.mjs storyKindOf */
  kind?: 'topic' | 'stock'
  /** 全量事件窗口（服务端 storyEventsFull 的第一/最后事件日；不是已加载 300 条窗口）。 */
  firstEventDate?: string
  lastEventDate?: string
  /** 全量去重信源数（service storyEventsFull 的所有事件 sourceIds 并集）。 */
  sourceTotal?: number
  title: string
  dek: string
  status: StoryStatus
  /** 1 (low) – 5 (breaking): drives adaptive AI refresh interval */
  urgency: number
  /** 用户置顶：排在列表最前 */
  pinned?: boolean
  tags: string[]
  /** news-search query used by the retrieval layer for AI sweeps */
  query?: string
  /** English variant of the query — retrieved in parallel for source diversity */
  queryEn?: string
  /** stock tickers (Yahoo format) of listed companies explicitly named in this story */
  tickers?: string[]
  /** LLM 判定：专题本身是否是股市/公司新闻（vs 只是提到公司的一般新闻）；股票版分区依据 */
  marketPrimary?: boolean
  /** cover image for the story, usually copied from the latest image-bearing event */
  imageUrl?: string
  /** ISO date when the story roughly began (estimated at discovery, drives backfill) */
  startedAt?: string
  /** 专题/实体的地理锚点；新建或无坐标实体（非白名单小票）可缺省 */
  location?: GeoPoint
  events: NewsEvent[]
  /** /api/state 裁剪标记：events 只含最近 N 条；完整时间线经 GET /api/story/:id/events 拉取（前端本地展开覆盖） */
  eventsTruncated?: boolean
  eventTotal?: number
  /** AI 推测的后续动向（服务器生成并持久化，可缺省） */
  forecast?: StoryForecast
  /** 预测全部被低置信闸门拦截后的 24h 冷却标记（forecast=NULL 但 forecast_at 有值，服务端组装下发） */
  forecastGatedAt?: string
  /** 全量战绩（forecast_events 落表，历史无上限）：服务端计算、只读，命中率真源。
 * 区别于 forecast.graded（JSON 列、每专题封顶 20 条，只作印章展示用）。
 * 前端只读展示，不进 storySignature（见 newsStore.storySignature 剔除），不回传。 */
  record?: ForecastRecord
  /** 个股页：基本面分析备忘录（kind:'stock' 时由服务端组装） */
  analysis?: StockAnalysis
  lastRefreshed: number // epoch ms
  /** seconds until the AI agent's next refresh (ticks down in real time) */
  nextRefreshIn: number
  updatedByAgent?: string
}
