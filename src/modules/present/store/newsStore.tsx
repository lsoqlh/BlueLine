import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useLocation } from 'react-router'
import { createTrailingSingleFlight, type SingleFlightContext } from '@/modules/present/hooks/useV2Query'
import { BoundedCache } from '@/modules/present/lib/boundedCache'
import { stateViewUrl, type StateViewScope } from '@/modules/present/lib/stateView'
import type { NewsEvent, Story, EventKeywords } from '@/types/news'
import { adminHeaders, classifyHttpError, endStartupApiGate, installStartupApiGate } from '@/modules/present/lib/api'
import { isAdImageHost } from '@/modules/present/lib/images'
// story 变更检测签名：已抽到 src/modules/present/lib/storySignature.ts（单一真源，-a；排除集与
// server/db/access.mjs 的 stripStoryDetailForClient 同构，机检见 scripts/test-story-signature.mjs）
import { storySignature } from '@/modules/present/lib/storySignature'
// 写面切流适配层：能力位 + v2 增量端点映射；不可用/失败/无法无损表达时
// 返回 {mode:'legacy'}，由本文件 persistNow 用**与改造前逐字相同**的 POST /api/state 补发。
import {
  flushWriteFace,
  type WriteFaceChangedStory,
  type WriteFaceMergeHint,
} from '@/modules/present/lib/writeFace'
// story 两段按需补取：判据与贴回是纯函数（src/modules/present/lib/storyDetail.ts），取数编排在本文件
import {
  applyStoryDetailOverrides,
  detailOverridesFromRecords,
  storyNeedsDetail,
  storyNeedsRecord,
  type StoryDetailPayload,
  type StoryRecordsPayload,
} from '@/modules/present/lib/storyDetail'
import { STOCK_TOPICS, storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import { isAcceptedEventTag as isAcceptedEventTagShared } from '../../../../server/modules/process/taxonomy.mjs'
import { normalizeTickerInput as normalizeTicker } from '../../../../server/modules/process/ticker-core.mjs'
import { normalizeKeywords, isDupByKeywords, isDupByFingerprint } from '../../../../server/modules/process/util.mjs'
import {
  refreshSecondsFor,
  STOCK_REFRESH_SECONDS,
  registerSources,
  snapshotSources,
  hydrateSources,
  isDuplicateTitle,
  TAG_TAXONOMY,
  getSource,
} from '@/data/mockData'

// ─── 启动期 `/api/*` 并发闸（装闸点，唯一） ────────────────────────────────────
// 位置必须在**模块求值期**：本模块由 App.tsx 静态 import，求值早于任何组件的 effect 取数
// （`/api/live` `/api/health` `/api/state` `/api/index/quotes` `/api/regime` `/api/sectors`
// `/api/feed` 全部在 mount 后的 effect 里发出）。闸本身的实现与全部依据见 `src/modules/present/lib/api.ts`
// 的「启动期 `/api/*` 并发闸」段；这里只负责「装」与「放」。
// ★ 一行回退：删掉下面这行 `installStartupApiGate`（`endStartupApiGate` 自动变空操作），
// 无需改回任何调用点，也无接口契约影响。
installStartupApiGate()

// ─── Hybrid refresh engine ───────────────────────────────────────────────────
// Live mode talks to the bridge server; offline browsers only show the last
// persisted data and countdowns, without injecting sample/demo events.

/** 按故事开始日期选择回填检索窗口（GDELT 最多回溯 3 个月）。 */
function timespanForStart(start?: string): string {
  const t = start ? +new Date(start) : NaN
  if (!Number.isFinite(t)) return '1m'
  const days = Math.max(1, Math.ceil((Date.now() - t) / 86_400_000))
  if (days <= 7) return '7d'
  if (days <= 30) return '1m'
  if (days <= 60) return '2m'
  return '3m'
}

const TAXONOMY_TAGS = TAG_TAXONOMY.flatMap((g) => g.tags)
const MAX_STORY_TICKERS = 10

// ticker 归一化：与服务端同源单一真源 `server/ticker-core.mjs`（结构核对
// 收敛——此前 access.mjs / materialize.mjs / 本文件三份逐字同口径副本）。本文件历史入参
// 兼容「string | {symbol}」两种形态，故取 `normalizeTickerInput`（= 提取口径 + 核心归一
// 见 ticker-core.mjs 头注释的分工说明），行为与旧本地实现逐样本等价。

function mergeTickers(...lists: (unknown[] | undefined | null)[]): string[] {
  const out: string[] = []
  for (const list of lists) {
    for (const item of list ?? []) {
      const sym = normalizeTicker(item)
      if (sym && !out.includes(sym)) out.push(sym)
      if (out.length >= MAX_STORY_TICKERS) return out
    }
  }
  return out
}

function storyCoverImage(story: Story, incoming: NewsEvent[] = []): string | undefined {
  const list = [...incoming, ...story.events].sort((a, b) => +new Date(b.date) - +new Date(a.date))
  const major = list.find((e) => e.major && e.imageUrl && !isAdImageHost(e.imageUrl))
  const any = list.find((e) => e.imageUrl && !isAdImageHost(e.imageUrl))
  return major?.imageUrl ?? any?.imageUrl ?? story.imageUrl
}

// ── 专题事件本地展开（大库防线配套）────────────────────────────────────────
// /api/state 每个 story 只带最近 N 条事件（eventsTruncated）。用户打开专题页时
// 前端经 /api/story/:id/events 拉全量存到这里；轮询/合并时先应用覆盖再算签名，
// 因此展开不会触发向服务器回传（服务器本就全量），也不会被 60s 轮询"缩回"截断态。
// 合并以 override（全量快照）为底：服务器截断列表里 override 没有的 id（cron 新事件）
// 追加进来按日期排序；override 已有的 id 以本地为准。这样展开后轮询既不会用旧快照吞掉
// cron 新事件，也不会把删除/编辑过的事件用服务器旧版复活（deleteEvent/updateEvent 同步写 override）。
const EVENT_OVERRIDES_LIMIT = 48
// 高于当前全站 records/ledger 的 story 投影规模，正常账本不因容量丢详情；仍有全局硬上限。
const DETAIL_OVERRIDES_LIMIT = 1024
// value = 本地事件覆盖的版本。只有对应版本保存成功后才摘除，容量淘汰绝不碰未保存项。
const dirtyEventStoryIds = new Map<string, number>()
function markEventOverrideDirty(storyId: string): void {
  dirtyEventStoryIds.set(storyId, (dirtyEventStoryIds.get(storyId) ?? 0) + 1)
}
const eventsOverrides = new BoundedCache<string, NewsEvent[]>(EVENT_OVERRIDES_LIMIT, {
  canEvict: (storyId) => !dirtyEventStoryIds.has(storyId),
})
function applyEventOverrides(stories: Story[]): Story[] {
  if (!eventsOverrides.size) return stories
  return stories.map((s) => {
    const full = eventsOverrides.get(s.id)
    if (!full) return s
    const byId = new Map(full.map((e) => [e.id, e]))
    const extras = s.events.filter((e) => !byId.has(e.id))
    const events = extras.length
      ? [...full, ...extras].sort((a, b) => +new Date(a.date) - +new Date(b.date))
      : full
    return { ...s, events, eventsTruncated: false }
  })
}

// ── 专题两段按需补取─────────────────────────────────────
// 与上方 eventsOverrides 同构的第二张覆盖表：`GET /api/state?detail=omit` 会剥掉两段
// （analysis / record，见 access.mjs 的 stripStoryDetailForClient），页面需要时按需补回——
// · 全站战绩 record：打开账本面（ForecastLedger 等）时一次 `GET /api/records`（逐 story map）；
// · 单个 story 的两段：进该 story 页/终端面板时 `GET /api/story/:id/detail`。
// 贴回位置与 applyEventOverrides **同一处、且在算签名之前**（见 applyLocalOverrides）：
// storySignature 已排除这两段，故补回**不可能触发回传**——服务端把同样的字节
// 原样收回去也没有任何变化。
//
// 两道闸（缺一不可，理由见下）：
// ① 服务端下发形态闸：只有 `/api/health` 的 stateSize.defaultVariant === 'omit' 才可能被剥
// （见 stateMayOmitDetail）。full 形态下两段本就随 state 下发 ⇒ 任何补取请求都是纯多余，
// 这一闸就是「full 下零行为变化、零额外请求」这条判据的载体。
// ② 字段缺席闸：storyNeedsDetail / storyNeedsRecord（纯函数，可机检）。
// 光有 ② 不够：专题/商品 story 天然没有 analysis、没落账本的 story 天然没有 record——
// 「天然没有」与「被剥掉」同形不可分，只用 ② 会对 587 个 story 发请求
// （也正是 /api/records 端点注释里实测否决的做法：逐 story 调 detail = 3~4 s 事件循环占用
// + 3.4 MB 响应体）。
// 请求标记与详情读缓存同有界；淘汰详情时同步清标记，之后缺详情可重新补取。
const detailRequestedRef = new BoundedCache<string, true>(DETAIL_OVERRIDES_LIMIT)
const detailInFlight = new Set<string>()
const detailOverrides = new BoundedCache<string, StoryDetailPayload>(DETAIL_OVERRIDES_LIMIT, {
  onEvict: (storyId) => { detailRequestedRef.delete(storyId) },
})

/** 事件侧"取有效列表"的**唯一入口**：本地展开覆盖优先，否则用 story 自带
 * 的（服务端列表形态下恒为空数组——见 applyLocalOverrides 的补齐）。 */
function effectiveEventsOf(story: Story): NewsEvent[] {
  return eventsOverrides.get(story.id) ?? (Array.isArray(story.events) ? story.events : [])
}

/** 单一覆盖应用点：详情覆盖 → 事件覆盖（两者都在算签名之前、与既有唯一注入点同位）。
 * newsStore 内**只应经本函数**把服务器 stories 交给状态层（不要直接调 applyEventOverrides）。
 *
 * ★ -b：`/api/state` 的列表**不再下发 `events` 键**（两种 `?detail` 形态一致，
 * 见 `server/db/access.mjs` 的 `truncateStateForClient`）⇒ 在**唯一入口**补齐空数组，使
 * `Story.events: NewsEvent[]` 这条类型契约在运行时仍然成立（20+ 消费点直接读它，含
 * `storyCoverImage`/`relations.tagWeights`/`Timeline` 的排序与 slice）。
 * ⚠ 顺序有要求：必须在 `applyEventOverrides` **之前**补齐（它读 `s.events.filter`）。
 * ⚠ 这里**只补空数组**、不发明"该 story 没有事件"的语义：有没有事件看 `eventTotal`
 * （服务端逐 story 全量下发），"有没有加载"看 `eventsTruncated`。 */
function applyLocalOverrides(stories: Story[]): Story[] {
  const normalized = stories.map((s) => (Array.isArray(s.events) ? s : { ...s, events: [] }))
  return applyEventOverrides(applyStoryDetailOverrides(normalized, detailOverrides))
}

// ── ★ -b 回归修复：事件补取的**触发判据** ────────────────────────
// 病灶（实测复现，见本次）：`applyEventOverrides` 在覆盖表存在时把该 story 归一切成
// `eventsTruncated: false`（105），而消费面（StoryPage / EventsPane）的自动补取 effect 用的闸是
// `story.eventsTruncated && story.events.length === 0` ⇒ **展开过一次之后该闸恒假**
// ⇒ 60s 轮询即使带来更大的 `eventTotal`，也**没有任何代码路径**去比对"服务端确认的全量计数"
// 与"本地有效条数"并重新取数 ⇒ **时间线停在展开那一刻**（页面顶部计数已更新，时间线却不动）。
//
// 判据（**唯一一条**，两个消费面共用本函数，不各写一份条件）：
// ① **服务端确认的计数增长**：`story.eventTotal > 本地有效条数` —— `eventTotal` 是服务端
// **逐 story 全量下发**的计数位（`truncateStateForClient`，-b 起两种形态一致）
// 而"本地有效条数"走 `effectiveEventsOf`（覆盖表优先）⇒ 差值恒等于"服务端有、本地没有"的那几条。
// ⚠ **不许**改成按时间/按"看起来变了"/按 `eventsTruncated` 猜：只有这个计数是服务端确认的事实，
// 它变才说明真增了事件（同一会话内删除/编辑本地已有时不会误触发重取）。
// ② 兜底（**不是**第二条判据，是①在"计数键缺席"时的退化形态）：列表形态声明"未携带事件全集"
// （`eventsTruncated`，服务端下发）而本地一条都没有 ⇒ 这一档必须取，否则首帧显示假"无事件"。
// 在本仓现行服务端下 ② 恒被 ① 蕴含（`eventsTruncated === (eventTotal > 0)`，见 access.mjs:3009），
// 留着只为旧服务端/异常载荷不会静默空白。
// ★ 与 store 侧 `ensureStoryEvents` 的闸②（`have >= total` ⇒ 直接 return）**同判据**：
// 本函数只决定"消费面要不要去要"，真发不发请求由 store 那道闸定；两处都把稳态（无增长）判为
// "不取" ⇒ **无新事件时一个 `/api/story/:id/events` 请求都不发**（实测见本次）。
export function storyEventsNeedFetch(story: Story): boolean {
  const have = effectiveEventsOf(story).length
  const total = story.eventTotal ?? 0
  if (total > have) return true
  return Boolean(story.eventsTruncated) && have === 0
}

/** 「只增不减」的事件合并（反向臂用，见 storyHasUnsavedLocalChanges 的注释）：
 * 以**本地覆盖为底**（同 id 以本地为准 ⇒ 未保存的编辑/删除不被服务端旧版覆盖回去），
 * 只把**服务端有、本地没有**的那些事件（按 id 差集）追加进来。与 `applyEventOverrides`
 * 服务端列表那一侧的合并**同一口径**（那里是"覆盖表为底、服务器列表补差集"）。
 * 返回新数组（保持纯函数：入参可能是覆盖表里的活数组）。 */
function mergeKeepLocalEvents(local: NewsEvent[], incoming: NewsEvent[]): NewsEvent[] {
  const byId = new Map(local.map((e) => [e.id, e]))
  const extras = incoming.filter((e) => !byId.has(e.id))
  if (!extras.length) return local
  return [...local, ...extras].sort((a, b) => +new Date(a.date) - +new Date(b.date))
}

/** 服务端 `/api/state` 的缺省下发形态是否为 omit —— 取数闸 ①（见上方注释）。
 * 形态标识由 /api/health 的 stateSize.defaultVariant 直供（服务端 LIMITS.state.defaultDetail），
 * 与 /api/state 的判据同源同进程常量 ⇒ 两者不可能不一致。旧服务端无该字段 = 'full' 语义
 * （那时也确实没有 omit 形态），顺带让本次对旧后端零影响。 */
function stateMayOmitDetail(status: LiveStatus | null | undefined): boolean {
  return status?.stateSize?.defaultVariant === 'omit'
}

/** 事件编辑补丁的单一应用点（stories 与展开覆盖表共用，口径不漂移）。 */
function applyEventEdit(e: NewsEvent, patch: EventEditPatch): NewsEvent {
  return {
    ...e,
    ...patch,
    title: patch.title?.trim() || e.title,
    summary: patch.summary?.trim() || e.summary,
    imageUrl: patch.imageUrl?.trim() || undefined,
    tags: patch.tags ? patch.tags.filter(isAcceptedEventTagShared) : e.tags,
  }
}

function persistenceSignature(stories: Story[]): string {
  return stories.map((story) => storySignature(story)).join('\n')
}

interface LiveStatus {
  configured: boolean
  model: string
  retrieval: string
  serverCron?: { enabled: boolean; tickMs: number; discoverMs: number; maxSweeps: number }
  cost?: {
    configured: boolean
    currency?: string
    balanceCny?: number | null
    balanceUsd: number | null
    estimatedDailyCny?: number | null
    estimatedDailyUsd: number | null
    remainingDays: number | null
    remainingHours: number | null
  }
  /** 服务器是否要求管理员令牌；false 时任何浏览器都可驱动自动刷新 */
  adminRequired?: boolean
  /** `/api/state` 缺省下发形态探针（api/health 的 stateSize 段）：'full' | 'omit'。
 * 'omit' ⇒ 两段（analysis/record）不在 /api/state 里，
 * 前端按需补取（b，见 detailOverrides / stateMayOmitDetail）。缺字段=旧服务端=full。 */
  stateSize?: { defaultVariant?: string }
}

interface SweepResult {
  events: {
    date: string
    title: string
    summary: string
    major: boolean
    tags: string[]
    location: { lat: number; lon: number; place: string } | null
    image?: string | null
    sources: { name: string; tier: string; url?: string }[]
    /** 服务端实体证据标注：本事件明确提及的公司代码 */
    tickers?: string[]
    /** 公司名连接锚：LLM 逐字照抄的公司名（name 原文 + 可选 ticker），透传不丢，服务端 writeEvent 精确查表 */
    companies?: { name: string; ticker?: string | null }[]
    /** LLM 结构化关键词（原始，前端归一后用于去重与落库） */
    keywords?: EventKeywords
  }[]
  urgency?: number
  urgencyReason?: string
  relatedTickers?: string[]
  /** LLM 判定：专题本身是否是股市/公司新闻 */
  marketPrimary?: boolean
  /** 回填因 DeepSeek 连续故障被熔断中止时为 true（结果不完整） */
  aborted?: boolean
  note?: string
  articlesChecked?: number
  error?: string
}

interface SweepOpts {
  /** 检索窗口，如 7d / 1m / 3m */
  timespan?: string
  /** 回填模式：为新故事重建从起始日至今的时间线 */
  backfill?: boolean
  /** 手动指定回填起始日，用于深度补全更早历史 */
  startDate?: string
  /** SSE 进度回调（retrieve/structure/retry 等 phase 原样透传，运维面板进度条用） */
  onProgress?: (p: { phase: string } & Record<string, unknown>) => void
  /** 跳过扫后自动预测（运维面板「一键全流程」自带预测步骤，避免双份 LLM 花费） */
  skipAutoForecast?: boolean
}
export interface SweepOutcome {
  ok: boolean
  /** 失败原因（ok=false 时） */
  error?: string
  /** 本次成功合并的新事件数 */
  added?: number
}

type StoryEditPatch = Partial<Pick<Story, 'title' | 'dek' | 'urgency' | 'tags' | 'tickers' | 'imageUrl' | 'startedAt' | 'location' | 'query' | 'queryEn'>>
type EventEditPatch = Partial<Pick<NewsEvent, 'date' | 'title' | 'summary' | 'major' | 'tags' | 'imageUrl' | 'location'>>

/**
 * 混合制个股专题的大票白名单：ensureStockTopic 建空时间线个股专题时读取公司信息；
 * 未列出的中小票仍只以 ticker 形式挂在板块专题上，避免板块新闻被复制进一堆小票专题。 */
const MAJOR_STOCK_TOPICS = STOCK_TOPICS

/** 构造单个个股专题实体（起始日 = min(上市日期, 10 年前)，10 年封顶）。
 * 非白名单小票也能建页：info 缺省时用最小默认，服务端 persistStockEntity 同样按 ticker 建实体。 */
function makeStockTopic(ticker: string, info: (typeof MAJOR_STOCK_TOPICS)[string] | undefined, id: string): Story {
  const urgency = 3
  const name = info?.name ?? ticker
  const nameEn = info?.nameEn ?? ticker
  const ipo = info?.ipo ? +new Date(`${info.ipo}T00:00:00Z`) : NaN
  const startedAtMs = Number.isFinite(ipo)
    ? Math.max(ipo, Date.now() - 10 * 365.25 * 86_400_000)
    : Date.now() - 365 * 86_400_000
  return {
    id,
    kind: 'stock',
    title: `${name}（${ticker}）个股动态`,
    dek: `${nameEn} 个股追踪：公司公告、财报、产量/交付与股价相关动态；板块级新闻见对应资源板块专题。`,
    status: 'active',
    urgency,
    tags: info?.tags ?? ['markets'],
    // 短词化（与服务端 stock-topics.mjs 同口径）：检索 keywords 是短语/AND 语义
    // 「{名} {ticker} 公告 财报 产量」长词汤自我消灭；query 只留公司名。
    query: name,
    queryEn: nameEn,
    tickers: [ticker],
    marketPrimary: true,
    startedAt: new Date(startedAtMs).toISOString(),
    ...(info ? { location: { lat: info.lat, lon: info.lon, place: info.place } } : {}),
    events: [],
    lastRefreshed: Date.now(),
    nextRefreshIn: STOCK_REFRESH_SECONDS, // 个股固定 8h
    updatedByAgent: 'AI 个股专题',
  }
}

interface NewsContextValue {
  stories: Story[]
  /** 全库账本聚合（meta.ledgerTotals）：商品实体无 story 视图，总账计数与账本对账用。 */
  ledgerTotals: { pending: number; hit: number; partial: number; miss: number; unverifiable: number } | null
  hydrated: boolean
  freshEventIds: Set<string>
  /** -b：本会话落了新事件的专题 id（WorldMap 新鲜度环的替换数据源，见 markFreshStory）。 */
  freshStoryIds: Set<string>
  agentLog: string[]
  liveStatus: LiveStatus | null
  sweepingIds: Set<string>
  /** 子集：正在进行“补全时间线”（回填）的专题 */
  backfillingIds: Set<string>
  /** 合并标题高相似的重复专题，返回合并组数 */
  mergeDuplicateStories: () => number
  deleteStory: (id: string) => void
  deleteEvent: (storyId: string, eventId: string) => void
  updateStory: (id: string, patch: StoryEditPatch) => void
  updateEvent: (storyId: string, eventId: string, patch: EventEditPatch) => void
  /** 写入 AI 后续动向预测（不动 lastRefreshed/updatedByAgent，避免干扰刷新节奏） */
  setStoryForecast: (id: string, forecast: Story['forecast']) => void
  backfillMissingImages: (storyId: string) => Promise<number>
  togglePin: (id: string) => void
  sweepStory: (id: string, opts?: SweepOpts) => Promise<SweepOutcome>
  /** 确保某 ticker 有个股专题：已存在返回其 id；在重点股票表内则当场创建并开始回填；不在表内返回 null */
  ensureStockTopic: (ticker: string) => Promise<string | null>
  /** 专题页按需展开：用 /api/story/:id/events 的全量替换本地截断数组（纯本地视图，不触发回传） */
  expandStoryEvents: (id: string, events: NewsEvent[]) => void
  /** -b：按需取该专题的完整事件（列表不下发事件后的统一补取入口）。`force` = 失败后显式重试。 */
  ensureStoryEvents: (id: string, opts?: { force?: boolean }) => Promise<void>
  /** -b：该专题的取数态（loading/loaded/error；未请求过 = undefined）。 */
  storyEventsPhase: Record<string, 'loading' | 'loaded' | 'error'>
  /** 手动拉取服务器全量状态（管理员添加个股等服务器侧变更后立即同步到列表） */
  refreshState: (opts?: { evenIfDirty?: boolean }) => Promise<void>
  /** -b：服务端以 omit 形态下发时，按需补取全站战绩 record（一次 GET /api/records，
 * 账本面挂载时调）。full 形态下是 no-op（零请求）。同一会话只取一次。 */
  ensureStoryRecords: () => Promise<void>
  /** -b：服务端以 omit 形态下发时，按需补取该 story 的两段（GET /api/story/:id/detail，
 * 进 story 页/终端面板时调）。full 形态或两段齐全时是 no-op（零请求）。 */
  ensureStoryDetail: (storyId: string) => Promise<void>
}

const NewsContext = createContext<NewsContextValue | null>(null)

function logTime() {
  return new Date().toLocaleTimeString()
}

const AGENT_LOG_KEY = 'blueline:agent-log'

function loadAgentLog(): string[] {
  try {
    const raw = localStorage.getItem(AGENT_LOG_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string').slice(0, 60) : []
  } catch {
    return []
  }
}

type ServerState = {
  stories?: Story[] | null
  sources?: { id: string }[]
  savedAt?: string | null
  meta?: {
    ledgerTotals?: { pending: number; hit: number; partial: number; miss: number; unverifiable: number }
  }
}

function saveAgentLog(lines: string[]) {
  try {
    localStorage.setItem(AGENT_LOG_KEY, JSON.stringify(lines.slice(0, 60)))
  } catch {
    /* local storage may be unavailable */
  }
}

export function NewsProvider({ children, scope }: { children: ReactNode; scope?: StateViewScope | null }) {
  const location = useLocation()
  const isV2Page = location.pathname.startsWith('/v2')
  /** 按页只读视图。scope 存在时 GET 走 `/api/view/*`，
 * 不再拉 15MB 的 `/api/state`；写路径（POST /api/state merge）保持不变。
 * 视图端点返回同一 `{stories,sources,meta}` 外壳 ⇒ 页面逻辑无需改数据形状。 */
  const stateUrl = scope ? stateViewUrl(scope) : '/api/state'
  const [stories, setStories] = useState<Story[]>([])
  const [freshEventIds, setFreshEventIds] = useState<Set<string>>(new Set())
  /** -b：本会话真的落了新事件的专题 id（供 WorldMap 新鲜度环；见 markFreshStory）。 */
  const [freshStoryIds, setFreshStoryIds] = useState<Set<string>>(new Set())
  /** -b：按需取事件的取数态（`ensureStoryEvents` 写入）——**消费面渲染闸的唯一真源**：
 * · 未在表里 = 未请求过（消费面据事件条数自己判"要不要取"）
 * · `loading` = 请求在飞 ⇒ 消费面显示**加载态**，绝不显示"无事件"（列表无事件 ≠ 该 story 无事件）
 * · `loaded` = 已取回（含"取回 0 条"这种真没有）；`error` = 失败 ⇒ 外显 + 允许显式重试 */
  const [storyEventsPhase, setStoryEventsPhase] = useState<Record<string, 'loading' | 'loaded' | 'error'>>({})
  const storyEventsPhaseRef = useRef(new Map<string, 'loading' | 'loaded' | 'error'>())
  const [agentLog, setAgentLog] = useState<string[]>(() => loadAgentLog())
  const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null)
  /** `/api/view/lite` 恒不下发详情（analysis/record 两段），
 * 与 `/api/state?detail=omit` 同形。`stateMayOmitDetail` 只看 /api/health 的
 * `stateSize.defaultVariant`（当前实例 = full），不足以判断视图页——视图页单独放行
 * 两段按需补取（典型场景：`/terminal/hk?home=1` 的内部选中，URL 不落个股、Provider
 * 停在 lite，需要 `ensureStoryDetail` 把概览的预测/分析补回来）。full scope 不变，
 * 故 /terminal/commodity、事件页等走 /api/state 的页面仍零详情请求。 */
  const viewDetailMayBeMissingRef = useRef(scope?.kind === 'lite')
  viewDetailMayBeMissingRef.current = scope?.kind === 'lite' || stateMayOmitDetail(liveStatus)
  /** lite 视图的「详情」不能只取 `/api/story/:id/detail`：详情回执不含 forecast.events，
 * 而 `?home=1` 的内部选中需要完整事件预测/事件线。lite scope 下改取同源的
 * `/api/view/story/:id`（target 自带 events/forecast/record/analysis），一次补齐。 */
  const liteViewRef = useRef(scope?.kind === 'lite')
  const [sweepingIds, setSweepingIds] = useState<Set<string>>(new Set())
  const [backfillingIds, setBackfillingIds] = useState<Set<string>>(new Set())
  // 发现任务/批量补全/批量补图的 UI 入口与端点已删除
  // discovering/backfillingAll/backfillingImages 及其写入门控随删除；sweep 仍是
  // 唯一的浏览器发起写任务（sweepingIds 保留）。

  const storiesRef = useRef(stories)
  storiesRef.current = stories
  const liveRef = useRef(liveStatus)
  liveRef.current = liveStatus
  // 删除浏览器 auto-drive 兜底驱动（原 canAutoDrive 及其两个调用点——
  // 每秒到期 sweep 调度器 + 30 分钟自动发现）。cron 关闭时浏览器不再自动接管驱动：
  // 激活时机与维护/回填窗口重叠、显式手动按钮已覆盖需求、且该机制屡次引发请求风暴与
  // 宇宙外票误扫。现在浏览器永不自动发起写请求，写操作全部由用户点击手动按钮触发。
  const sweepingRef = useRef(sweepingIds)
  sweepingRef.current = sweepingIds
  const sweepRef = useRef<((id: string, opts?: SweepOpts) => Promise<SweepOutcome>) | undefined>(undefined)
  const storyOpQueuesRef = useRef(new Map<string, Promise<SweepOutcome>>())
  const lastPersistSigRef = useRef('')
  // 浏览器自动持久化走服务端 merge 模式（避免旧副本整库覆盖冲掉 cron/脚本的写入），
  // 显式删除经这两个 ref 随下次推送传达，否则会被服务端的事件并集“复活”。
  const removedStoryIdsRef = useRef<string[]>([])
  const removedEventIdsRef = useRef<Record<string, string[]>>({})
  // 增量持久化：逐专题记录"上次成功保存的签名"，每次只上传变化的专题。全量负载曾随数据
  // 增长超过服务器请求体上限被 413 静默拒收，表现为"发现/刷新的新内容刷新页面后消失"。
  const persistedSigsRef = useRef(new Map<string, string>())
  // 上次持久化是否失败：失败时轮询不得用服务端旧态覆盖本地未保存的变更（防回滚），先重试保存。
  const persistFailedRef = useRef(false)
  // 信源注册表也是增量发送（只增不删，签名= id 列表）。
  const lastSourcesSigRef = useRef('')

  const pushLog = useCallback((line: string) => {
    setAgentLog((prev) => {
      const next = [line, ...prev].slice(0, 60)
      saveAgentLog(next)
      return next
    })
  }, [])

  // Probe the bridge server once on mount
  const scopedView = Boolean(scope)
  useEffect(() => {
    // 终端视图化实测：`/api/health` 冷调用约 6s（DeepSeek 余额外呼）
    // 且会**同步占满**服务端事件循环，把同页 `/api/view/lite|story` 一起拖到 6s。
    // 视图页（today/ledger/lite）的 shapes 是服务端固定全量，不需要 health 的
    // `stateSize.defaultVariant` 判 omit；直接跳过探测，走视图自己的按需补取。
    // 例外：`/story/*` 的 admin 手动 sweep 按钮要读 `liveStatus.configured`，
    // 必须保留 health；`/terminal/.../stock/*` 虽是 story 视图，但终端不需要 admin
    // 按钮，按路径跳过（否则终端又被 6s 外呼拖住）。全量 state 页保持原探测。
    if (scopedView) {
      // `/story/*` 的 admin 按钮需要 health，但**不能让它挡首屏**：视图先取，
      // health 延后 2.5s 再探（6s 外呼期间用户已能读时间线/图表）。
      if (!window.location.pathname.startsWith('/story/')) return
      const t = setTimeout(() => {
        fetch('/api/health')
          .then((r) => r.json())
          .then((s: LiveStatus) => setLiveStatus(s))
          .catch(() => {})
      }, 2500)
      return () => clearTimeout(t)
    }
    fetch('/api/health')
      .then((r) => r.json())
      .then((s: LiveStatus) => {
        setLiveStatus(s)
        if (s.configured) {
          pushLog(`${logTime()} · 实时 AI 已连接 — ${s.model} + ${s.retrieval} 检索`)
        }
      })
      .catch(() => setLiveStatus(null))
  }, [pushLog, scopedView])

  // ── Persistence: restore stories + live sources from the bridge server ────
  const [hydrated, setHydrated] = useState(false)
  const [ledgerTotals, setLedgerTotals] = useState<{ pending: number; hit: number; partial: number; miss: number; unverifiable: number } | null>(null)
  const storageOkRef = useRef(false)
  const stateEtagRef = useRef('')
  const persistNow = useCallback((nextStories: Story[], opts?: { merges?: WriteFaceMergeHint[] }) => {
    if (!storageOkRef.current) return Promise.resolve()
    const nextSig = persistenceSignature(nextStories)
    const removeStoryIds = removedStoryIdsRef.current
    const removeEventIds = removedEventIdsRef.current
    const prevSigs = persistedSigsRef.current
    // 与改造前逐字同一判据，只是同时留一份 prevSig 供写面适配层做「只发变化字段」的 diff。
    const changedInfo: WriteFaceChangedStory[] = []
    for (const s of nextStories) {
      const prevSig = prevSigs.get(s.id) ?? null
      if (prevSig !== storySignature(s)) changedInfo.push({ story: s, prevSig })
    }
    const changed = changedInfo.map((c) => c.story)
    const persistedStoryIds = new Set([...changed.map((s) => s.id), ...removeStoryIds, ...Object.keys(removeEventIds)])
    const persistedOverrideVersions = new Map(
      [...dirtyEventStoryIds].filter(([id]) => persistedStoryIds.has(id)),
    )
    const sourcesNow = snapshotSources()
    const sourcesSig = sourcesNow.map((s) => s.id).join(',')
    const sendSources = sourcesSig !== lastSourcesSigRef.current
    if (!changed.length && !removeStoryIds.length && !Object.keys(removeEventIds).length && !sendSources) {
      lastPersistSigRef.current = nextSig
      persistFailedRef.current = false
      return Promise.resolve()
    }
    // ★ 旧 POST /api/state（mode:merge）载荷：与改造前**逐字节同源**（字段/条件/顺序不变），
    // 作为写面回退路径。在进入任何 await 之前先序列化，保证 refs 在飞行期间被并发修改
    // 也不会改变这一次请求的字节（改造前 fetch 调用是同步构造 body 的）。
    const legacyPayload = JSON.stringify({
      stories: changed,
      ...(sendSources ? { sources: sourcesNow } : {}),
      mode: 'merge',
      ...(removeStoryIds.length ? { removeStoryIds } : {}),
      ...(Object.keys(removeEventIds).length ? { removeEventIds } : {}),
    })
    const onPersisted = (etag: string | null) => {
      for (const s of changed) prevSigs.set(s.id, storySignature(s))
      for (const id of removeStoryIds) prevSigs.delete(id)
      // 保存飞行期间若又发生编辑，版本已推进：旧回执不得把新编辑标成可淘汰。
      for (const [id, version] of persistedOverrideVersions) {
        if (dirtyEventStoryIds.get(id) === version) dirtyEventStoryIds.delete(id)
      }
      eventsOverrides.trim()
      if (sendSources) lastSourcesSigRef.current = sourcesSig
      lastPersistSigRef.current = nextSig
      if (etag) stateEtagRef.current = etag
      removedStoryIdsRef.current = []
      removedEventIdsRef.current = {}
      persistFailedRef.current = false
    }
    const legacyPost = () => fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders() },
      body: legacyPayload,
    })
      .then((r) => {
        if (r.ok) {
          onPersisted(r.headers.get('etag'))
          return
        }
        // 不再静默吞掉：保存失败必须外显（曾经的 413 静默拒收让新专题"保存后消失"），
        // 并标脏——轮询见脏先重试保存，不用服务端旧态回滚本地变更。401/413 走公共分类
        // （src/modules/present/lib/api.ts classifyHttpError，契约核对 Top⑤）——消息单一来源，不在此另写分支。
        persistFailedRef.current = true
        pushLog(`${logTime()} · ⚠ 状态保存失败：${classifyHttpError(r.status).message}（本地变更未写入服务器，将自动重试）`)
      })
      .catch(() => {
        persistFailedRef.current = true
        pushLog(`${logTime()} · ⚠ 状态保存失败（网络错误）：本地变更未写入服务器，将自动重试`)
      })
    // 写面切流：能力位开启且变更可无损映射时走 /api/v2/* 增量端点；否则
    // （默认部署 = `writeFace.enabled=false`）**原样走上面的旧 POST**，行为与改造前一致。
    return flushWriteFace({
      changed: changedInfo,
      removeStoryIds,
      removeEventIds,
      sendSources,
      sources: sourcesNow,
      prevSourcesSig: lastSourcesSigRef.current,
      merges: opts?.merges ?? [],
    }).then((outcome) => {
      if (outcome.mode === 'ok') {
        // v2 端点无 ETag 响应头：保留本地旧 ETag，下一次轮询会自然拉一次全量（一次性，
        // 与「服务端有变更时轮询刷新」同一路径），不额外发请求。
        onPersisted(null)
        return
      }
      // 能力关闭是默认常态（不打扰用户的日志）；能力已开但本次异常/无法表达才记一条，
      // 便于观察窗定位回退原因（回退后仍然完整走旧路径，数据不丢）。
      if (outcome.reason !== 'capability-off') {
        pushLog(`${logTime()} · 状态保存回退旧路径（v2 写面：${outcome.reason}）`)
      }
      return legacyPost()
    })
  }, [pushLog])

  useEffect(() => {
    if (isV2Page) {
      setHydrated(true)
      // /v2 不水合 `/api/state`（见 lib/v2Api.ts），启动闸对本页无意义 ⇒ 立即放闸，
      // 免得该页自己的 `/api/v2/*` 被压到 12s 兜底窗口。
      endStartupApiGate()
      return
    }
    const controller = new AbortController()
    let cancelled = false
    fetch(stateUrl, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok || cancelled) return null
        return { state: await r.json() as ServerState, etag: r.headers.get('etag') }
      })
      .then((payload) => {
        if (!payload || cancelled) return
        const { state: s, etag } = payload
        stateEtagRef.current = etag ?? stateEtagRef.current
        storageOkRef.current = true
        hydrateSources(s.sources as never)
        lastSourcesSigRef.current = snapshotSources().map((x) => x.id).join(',')
        if (Array.isArray(s.stories) && s.stories.length) {
          // 首载与后续同步共用同一覆盖贴回入口，先回来的详情/事件补取不会被冲掉。
          const merged = applyLocalOverrides(s.stories)
          lastPersistSigRef.current = persistenceSignature(merged)
          persistedSigsRef.current = new Map(merged.map((st) => [st.id, storySignature(st)]))
          storiesRef.current = merged
          setStories(merged)
          if (s.meta?.ledgerTotals) setLedgerTotals(s.meta.ledgerTotals)
          pushLog(`${logTime()} · 已从本地存储恢复 ${s.stories.length} 个故事（含 AI 历史发现）`)
        }
      })
      .catch(() => {
        /* bridge offline / scope unmounted — nothing to restore */
      })
      .finally(() => {
        if (!cancelled) setHydrated(true)
        // 即使 scope 已切换也必须释放全局启动闸；旧 provider 不再写自己的状态。
        endStartupApiGate()
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [pushLog, isV2Page, stateUrl])

  type StateSyncOptions = { evenIfDirty?: boolean; manual?: boolean }
  const syncStateRef = useRef<(options: StateSyncOptions | undefined, context: SingleFlightContext) => Promise<void>>(async () => {})
  const stateSync = useMemo(() => createTrailingSingleFlight<StateSyncOptions>(
    (options, context) => syncStateRef.current(options, context),
    120,
    (previous, next) => ({
      evenIfDirty: Boolean(previous?.evenIfDirty || next?.evenIfDirty),
      manual: Boolean(previous?.manual || next?.manual),
    }),
  ), [])
  useEffect(() => {
    // StrictMode 的 cleanup 会 cancel；第二次 setup 必须在同一实例上恢复接收请求。
    // 真正卸载仍走 cancel：abort 在飞请求、清计时器并使旧响应序号失效。
    stateSync.restart()
    return () => stateSync.cancel()
  }, [stateSync])

  syncStateRef.current = async (options, { signal, isCurrent }) => {
    if (!isCurrent()) return
    const evenIfDirty = options?.evenIfDirty === true
    // 默认路径在请求前、响应后各查一次脏：本地编辑先持久化，绝不被旧快照回滚。
    if (persistFailedRef.current || persistenceSignature(storiesRef.current) !== lastPersistSigRef.current) {
      await persistNow(storiesRef.current)
      if (!isCurrent() || (persistFailedRef.current && !evenIfDirty)) return
    }
    const res = await fetch(stateUrl, {
      headers: stateEtagRef.current ? { 'If-None-Match': stateEtagRef.current } : undefined,
      signal,
    })
    if (!isCurrent() || res.status === 304 || !res.ok) return
    const s: ServerState = await res.json()
    if (!isCurrent() || !Array.isArray(s.stories)) return
    if (!evenIfDirty && (persistFailedRef.current || persistenceSignature(storiesRef.current) !== lastPersistSigRef.current)) {
      await persistNow(storiesRef.current)
      return // 不推进 ETag：下一轮必须重取这份尚未应用的快照。
    }
    const merged = applyLocalOverrides(s.stories)
    if (!isCurrent()) return
    const sig = persistenceSignature(merged)
    const responseEtag = res.headers.get('etag')
    // storySignature 刻意排除 analysis/record/价格派生段，因此 sig 相同不代表 200 可跳过。
    // 必须完整应用 stories、sources、meta 后才推进 ETag；否则后续 304 会把未渲染的更新永久钉住。
    hydrateSources(s.sources as never)
    lastSourcesSigRef.current = snapshotSources().map((x) => x.id).join(',')
    lastPersistSigRef.current = sig
    persistedSigsRef.current = new Map(merged.map((st) => [st.id, storySignature(st)]))
    storiesRef.current = merged
    setStories(merged)
    if (s.meta?.ledgerTotals) setLedgerTotals(s.meta.ledgerTotals)
    pushLog(options?.manual ? `${logTime()} · 已同步服务器状态（手动刷新）` : `${logTime()} · 已同步服务器自动任务更新`)
    stateEtagRef.current = responseEtag ?? stateEtagRef.current
  }

  const requestStateSync = useCallback((options?: StateSyncOptions): Promise<void> => {
    if (!hydrated || isV2Page) return Promise.resolve()
    return stateSync.request(options)
  }, [hydrated, isV2Page, stateSync])

  /** 手动、60s 轮询、SSE 共用同一 single-flight；等待方会等到尾随刷新完成。 */
  const refreshState = useCallback((opts?: { evenIfDirty?: boolean }): Promise<void> => {
    return requestStateSync({ ...opts, manual: true })
  }, [requestStateSync])

  // scoped view 与全量页都只要求水合完成；/api/health 成败不再闸住数据同步。
  useEffect(() => {
    if (!hydrated || isV2Page) return
    const timer = setInterval(() => {
      if (sweepingRef.current.size) return
      void requestStateSync()
    }, 60_000)
    return () => clearInterval(timer)
  }, [hydrated, isV2Page, requestStateSync])

  // ── -b：两段按需补取（取数编排；判据/贴回在 src/modules/present/lib/storyDetail.ts）────────────
  // 两个口子都由消费面（账本组件 / story 页与终端面板）在挂载时调；两道闸都不满足即
  // **立刻返回、一个请求都不发**（详见 detailOverrides 上方注释）。
  // ⚠ 闸① 的形态标识来自 `/api/health`，而消费面可能在 health 返回**之前**就挂载了
  // （实测首屏就是这个顺序：先渲染后拿到 health）——所以"想要补取"这件事先记成**意图**
  // （recordsWantedRef / detailWantedRef），形态标识到位后由下面的 provider effect 再驱动
  // 一次。只记意图不记状态：两段是否齐、是否已请求过，仍由 detailRequestedRef 与判据管。
  // 补回的数据经 applyLocalOverrides 贴回 stories，签名字符串不含这两段 ⇒ 不触发回传；
  // 也因此**不刷 persistedSigsRef**（该表记的是"已成功保存的签名"）：万一哪天 -a 的
  // 排除集被改回，这里会让 story 正常判脏被保存，而不是被静默标记成"已保存"。
  const recordsFetchedRef = useRef(false)
  const recordsWantedRef = useRef(false)
  const recordsPayloadRef = useRef<StoryRecordsPayload | null>(null)
  const recordsAppliedRef = useRef(false)
  const detailWantedRef = useRef(new Set<string>())
  /** 把已取回的 records 载荷贴回 stories（幂等）。stories 还没水合时**不置** applied 标志——
 * 首载的 race 就在这里：records（437 KB）常早于 /api/state（8 MB）返回，此刻
 * storiesRef 还是空的；下面的 provider effect 会在 stories 到位后再驱动一次。 */
  const applyRecordsOverrides = useCallback(() => {
    const payload = recordsPayloadRef.current
    if (!payload || recordsAppliedRef.current) return
    if (!storiesRef.current.length) return // 还没水合：等 stories 到位再贴
    // 方向：从 stories 出发取 `records[s.id]`——**绝不遍历 records 的键**（records 有 4 个孤儿
    // story id、state 里没有对应 story，遍历会凭空多渲染幽灵专题），也**绝不读 payload.totals**
    // （全账本口径：与投影求和口径不同、数值不等——实测 pending 1116 vs 1111 差 5；且页面每格
    // 要显示该 story 自己的战绩，用全站聚合填某一行是语义错误）。依据与实测
    // src/modules/present/lib/storyDetail.ts 的 detailOverridesFromRecords 注释。
    const map = detailOverridesFromRecords(payload, storiesRef.current)
    recordsAppliedRef.current = true
    if (!map.size) return
    for (const [id, detail] of map) {
      detailOverrides.set(id, { ...detailOverrides.get(id), ...detail })
    }
    setStories((prev) => applyLocalOverrides(prev))
  }, [])

  const ensureStoryRecords = useCallback(async () => {
    recordsWantedRef.current = true
    if (!stateMayOmitDetail(liveRef.current)) return // 闸①：full 形态下两段本就在 state 里
    if (recordsPayloadRef.current) {
      applyRecordsOverrides() // 已取回过：直接贴（含"当时 stories 还没水合"的重试路径）
      return
    }
    if (recordsFetchedRef.current) return
    // 闸②：本页手里确实有 story 缺 record 才取（全都在=无事可做，不发请求）
    if (!storiesRef.current.some((s) => storyNeedsRecord(s))) return
    recordsFetchedRef.current = true
    try {
      const res = await fetch('/api/records')
      if (!res.ok) {
        recordsFetchedRef.current = false // 失败放行重试（端点未上线/瞬时错误不应永久锁死）
        return
      }
      recordsPayloadRef.current = (await res.json()) as StoryRecordsPayload
      applyRecordsOverrides()
    } catch {
      recordsFetchedRef.current = false
    }
  }, [applyRecordsOverrides])

  const ensureStoryDetail = useCallback(async (storyId: string) => {
    if (!storyId) return
    detailWantedRef.current.add(storyId)
    // 闸①：全量 state 的 omit 形态，或本页 scope=lite（视图恒不带详情）——两者都允许补取。
    if (!viewDetailMayBeMissingRef.current) return
    if (detailRequestedRef.has(storyId) || detailInFlight.has(storyId)) return
    // stories 尚未水合时不置请求标记；意图留在 detailWantedRef，effect 会重试。
    const story = storiesRef.current.find((s) => s.id === storyId)
    if (!story || !storyNeedsDetail(story)) return
    detailRequestedRef.set(storyId, true)
    detailInFlight.add(storyId)
    // lite scope：取 story 视图（target 全量），就地合并该 story；不换列表顺序、不回传。
    if (liteViewRef.current) {
      try {
        const res = await fetch(stateViewUrl({ kind: 'story', id: storyId }))
        if (!res.ok) {
          detailRequestedRef.delete(storyId)
          return
        }
        const payload = (await res.json()) as { stories?: Story[]; sources?: never }
        const target = payload.stories?.find((s) => s.id === storyId)
        if (!target) {
          detailRequestedRef.delete(storyId)
          return
        }
        hydrateSources(payload.sources as never)
        const merged = applyLocalOverrides(
          storiesRef.current.map((s) => (s.id === storyId ? { ...s, ...target } : s)),
        )
        // 这是只读视图补全，不是本地编辑：把补全后的形态记为“已持久化”，
        // 否则 1.5s 防抖会把 target 的 events/forecast 当成本地变更 POST 回服务端。
        lastPersistSigRef.current = persistenceSignature(merged)
        persistedSigsRef.current = new Map(merged.map((st) => [st.id, storySignature(st)]))
        lastSourcesSigRef.current = snapshotSources().map((x) => x.id).join(',')
        storiesRef.current = merged
        setStories(merged)
      } catch {
        detailRequestedRef.delete(storyId)
      } finally {
        detailInFlight.delete(storyId)
      }
      return
    }
    try {
      const res = await fetch(`/api/story/${encodeURIComponent(storyId)}/detail`)
      if (!res.ok) {
        detailRequestedRef.delete(storyId) // 404/瞬时错误放行重试（下次进该 story 再试）
        return
      }
      const payload = (await res.json()) as StoryDetailPayload
      if (!payload || typeof payload !== 'object') return
      detailOverrides.set(storyId, { ...detailOverrides.get(storyId), ...payload })
      setStories((prev) => applyLocalOverrides(prev))
    } catch {
      detailRequestedRef.delete(storyId)
    } finally {
      detailInFlight.delete(storyId)
    }
  }, [])

  // 形态标识（liveStatus）到位 + stories 水合到位后，把"挂载时因闸①未知 / stories 还没水合
  // 而没发出去"的补取补一次。deps 里的 stories.length 只是"数据到位了再试一次"的触发条件：
  // 贴回由 recordsAppliedRef / detailRequestedRef 保证只发生一次，
  // 不会造成 setStories 循环。
  useEffect(() => {
    if (!hydrated) return
    if (!stateMayOmitDetail(liveStatus)) return
    if (recordsWantedRef.current) void ensureStoryRecords()
    for (const id of detailWantedRef.current) void ensureStoryDetail(id)
  }, [hydrated, liveStatus, stories.length, ensureStoryRecords, ensureStoryDetail])

  // v2 SSE 与健康检查解耦；/v2 页面仍由既有 v2 数据面自取，排除语义不变。
  useEffect(() => {
    if (!hydrated || isV2Page) return
    const es = new EventSource('/api/v2/stream')
    const onStateUpdated = () => {
      if (sweepingRef.current.size > 0) return
      void requestStateSync()
    }
    es.addEventListener('state.updated', onStateUpdated)
    return () => {
      es.removeEventListener('state.updated', onStateUpdated)
      es.close()
    }
  }, [hydrated, isV2Page, requestStateSync])


  // Save (debounced) when real story data changes. The 1s countdown mutates
  // nextRefreshIn for display only, so it is ignored in the persistence key.
  const persistSig = useMemo(() => persistenceSignature(stories), [stories])
  useEffect(() => {
    if (!hydrated || !storageOkRef.current) return
    if (persistSig === lastPersistSigRef.current) return
    const t = setTimeout(() => {
      const nextSig = persistenceSignature(storiesRef.current)
      if (nextSig === lastPersistSigRef.current) return
      persistNow(storiesRef.current)
    }, 1500)
    return () => clearTimeout(t)
  }, [hydrated, persistSig, persistNow])

  // 原「到期调度器」已删除——它每秒检查到期专题并自动
  // sweep（canAutoDrive 时），cron 关闭的浏览器因此变成自动司机：与维护/回填窗口
  // 重叠、成批触发请求风暴（health 实测 30+ 同毫秒任务）。到期刷新的 UI 倒计时
  // （<RefreshCountdown>）与手动刷新按钮不受影响，倒计时只是显示。

  const markFresh = useCallback((ids: string[]) => {
    setFreshEventIds((prev) => new Set([...prev, ...ids]))
    setTimeout(() => {
      setFreshEventIds((prev) => {
        const copy = new Set(prev)
        ids.forEach((id) => copy.delete(id))
        return copy
      })
    }, 30_000)
  }, [])

  /** -b：与 `markFresh` 同生命周期（30s 后自清）的**专题级**标记——列表不再带 events 后，
 * 地图的新鲜度脉冲环再也无法用 `s.events.some((e) => freshIds.has(e.id))` 判（WorldMap:148），
 * 改由"这个专题本次会话真的落了新事件"这一处事实直供（判据比原来更直接，不是推测）。 */
  const markFreshStory = useCallback((storyId: string) => {
    setFreshStoryIds((prev) => new Set([...prev, storyId]))
    setTimeout(() => {
      setFreshStoryIds((prev) => {
        const copy = new Set(prev)
        copy.delete(storyId)
        return copy
      })
    }, 30_000)
  }, [])

  // 预测新鲜度：缺失或超过 24h 视为过期（与服务端 cron 的 forecastStale 同款规则）
  const forecastIsStale = (f: Story['forecast']) => !f?.at || Date.now() - +new Date(f.at) > 24 * 3600_000

  // 刷新/补全拿到新事件后自动生成/更新「后续动向预测」（服务端端点读的是已持久化的
  // state，所以调用方需先 await persistNow）。失败静默——预测是增值功能，不影响主流程。
  const requestForecast = useCallback(
    async (id: string, force = false) => {
      const story = storiesRef.current.find((s) => s.id === id)
      if (!story || story.status === 'closed') return
      // 预测门槛：events>=3 才发，除非 force 绕过。
      if (!force && (story.events?.length ?? 0) < 3) return
      try {
        const res = await fetch('/api/story/forecast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...adminHeaders() },
          body: JSON.stringify({ storyId: id, llmCap: true, force }),
        })
        const out = await res.json().catch(() => null)
        if (!res.ok || !out?.forecast) return
        const nextStories = storiesRef.current.map((s) => (s.id === id ? { ...s, forecast: out.forecast } : s))
        setStories(nextStories)
        storiesRef.current = nextStories
        persistNow(nextStories)
        pushLog(`${logTime()} · 「${story.title}」AI 后续动向预测已自动更新：${out.forecast.events?.length ?? 0} 个推测事件`)
      } catch {
        /* 预测失败不影响主流程 */
      }
    },
    [persistNow, pushLog],
  )

  const runSweepStory = useCallback(
    async (id: string, opts?: SweepOpts): Promise<SweepOutcome> => {
      const story = storiesRef.current.find((s) => s.id === id)
      if (!story) return { ok: false, error: '专题不存在（可能已被删除或 state 未同步）' }
      setSweepingIds((prev) => new Set([...prev, id]))
      if (opts?.backfill) setBackfillingIds((prev) => new Set([...prev, id]))
      pushLog(`${logTime()} · DeepSeek 开始${opts?.backfill ? '回填' : '扫描'}「${story.title}」…`)
      const slowTimer = setTimeout(
        () => pushLog(`${logTime()} · 「${story.title}」${opts?.backfill ? '回填跨度较大，正在分段抓取并分批结构化，可能需要几分钟' : '扫描耗时较长'}，请耐心等待…`),
        45_000,
      )
      // 看门狗：请求异常挂死时（如连接中断且无错误回调）15 分钟后自动复位按钮状态，
      // 避免「补全中/刷新中」永久卡住；服务器侧的扫描不受影响，完成后状态由 finally 正常清理。
      const clearState = () => {
        setSweepingIds((prev) => {
          const copy = new Set(prev)
          copy.delete(id)
          return copy
        })
        setBackfillingIds((prev) => {
          const copy = new Set(prev)
          copy.delete(id)
          return copy
        })
      }
      const watchdog = setTimeout(() => {
        if (sweepingRef.current.has(id)) {
          clearState()
          // 只清按钮状态不够：SSE 存活但服务端永不推 result 时，等待方（如运维面板
          // 回填动作）会永久 running。看门狗同时 settle 结果（错误文案），让调用方复位。
          settleResult({ events: [], error: '等待响应超时；服务器仍在后台处理，可稍后刷新查看结果' })
          // 若 /api/sweep 的 fetch 本身挂死（代理按住响应流）
          // settleResult 的 await 方永远等不到、finally 不会执行——SSE 连接常驻泄漏。
          // 看门狗直接关闭（EventSource.close 幂等，与 finally 双保险不冲突）。
          progressSource.close()
          pushLog(`${logTime()} · 「${story.title}」等待响应超时，按钮状态已复位；服务器仍在后台处理，可稍后刷新查看结果`)
        }
      }, 15 * 60_000)
      // Live progress stream (SSE): 检索/结构化各阶段实时反馈
      const progressId = `bp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      // 扫描结果也经 SSE 推送：服务器收到请求后立即 202，后台执行完通过
      // phase:'result' 下发，绕开 Cloudflare 免费版 100 秒代理超时（524 HTML 页）。
      let resolveResult!: (out: SweepResult) => void
      const resultPromise = new Promise<SweepResult>((resolve) => { resolveResult = resolve })
      const progressSource = new EventSource(`/api/progress?id=${progressId}`)
      let progressSettled = false
      const settleResult = (out: SweepResult) => {
        if (progressSettled) return
        progressSettled = true
        resolveResult(out)
      }
      progressSource.onmessage = (m) => {
        try {
          const p = JSON.parse(m.data)
          opts?.onProgress?.(p)
          if (p.phase === 'result') {
            settleResult(p.error ? { events: [], error: String(p.error) } : (p.result as SweepResult))
            return
          }
          if (p.phase === 'retrieve') {
            if (p.window > 0) {
              pushLog(`${logTime()} · 「${story.title}」回填检索 窗口 ${p.window}/${p.total}（${p.range}），累计 ${p.found} 篇`)
            } else {
              pushLog(`${logTime()} · 「${story.title}」正在检索新闻（${p.range}）…`)
            }
          } else if (p.phase === 'retrieve-done') {
            pushLog(`${logTime()} · 「${story.title}」检索完成：${p.found} 篇文章，交给 DeepSeek 提取事件…`)
          } else if (p.phase === 'cache') {
            pushLog(`${logTime()} · 「${story.title}」命中回填缓存：复用 ${p.reused} 篇，仅从 ${p.since} 起增量抓取`)
          } else if (p.phase === 'structure') {
            if (p.chunk > 0) {
              const layer = p.layer ? `第 ${p.layer} 层` : '结构化'
              pushLog(
                p.failed
                  ? `${logTime()} · 「${story.title}」${layer} 批次 ${p.chunk}/${p.total} 失败，已跳过`
                  : `${logTime()} · 「${story.title}」${layer} 批次 ${p.chunk}/${p.total}，新增 ${p.added} 条（累计 ${p.events} 条）`,
              )
            }
          } else if (p.phase === 'retry') {
            pushLog(`${logTime()} · 「${story.title}」DeepSeek 服务繁忙，${Math.round(p.waitMs / 1000)} 秒后自动重试（第 ${p.attempt}/${p.max} 次）…`)
          }
        } catch {
          /* malformed progress event */
        }
      }
      // 进度流中断（代理超时/网络抖动/服务器重启）：EventSource 会自动重连，但长任务下
      // 可能一直重连到 15 分钟看门狗才报错。这里主动关闭并立即返回提示——服务器侧扫描
      // 不受影响，完成后会写库，用户稍后刷新即可看到结果。
      progressSource.onerror = () => {
        progressSource.close()
        settleResult({ events: [], error: '进度连接中断；服务器仍在后台处理，可稍后刷新查看结果' })
      }
      try {
        const res = await fetch('/api/sweep', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...adminHeaders() },
          body: JSON.stringify({
            query: story.query ?? story.title,
            queryEn: story.queryEn ?? null,
            storyId: story.id,
            timespan: opts?.timespan ?? '7d',
            backfill: opts?.backfill ?? false,
            startDate: opts?.backfill ? (opts.startDate ?? story.startedAt ?? null) : undefined,
            progressId,
            story: { title: story.title, dek: story.dek, urgency: story.urgency, tickers: story.tickers ?? [] },
            existing: story.events.map((e) => ({ date: e.date, title: e.title, summary: e.summary, keywords: e.keywords, tickers: e.tickers })),
            taxonomy: TAXONOMY_TAGS,
            // 不再携带 llmCap——手动任务恒不受日预算门控（服务端缺省 false，同旧默认行为）。
          }),
        })
        const out202 = await res.json().catch(() => null)
        if (!res.ok) {
          // 服务端给了文案用服务端的；否则走公共分类（401/413 有专门提示，不再是裸 HTTP 码）
          const err = out202?.error ?? classifyHttpError(res.status).message
          pushLog(`${logTime()} · 扫描失败：${err}`)
          return { ok: false, error: String(err) }
        }
        // 202 Accepted：扫描在服务器后台执行，等待 SSE 推送最终结果
        const out: SweepResult = await resultPromise
        if (out.error) {
          pushLog(`${logTime()} · 扫描失败：${out.error}`)
          return { ok: false, error: out.error }
        }
        // 近似去重：与既有时间线及本已接受标题双向比对 + 结构化关键词四档判据
        // + 多维指纹自动档（与服务端 findDupIn 同源，商品专题页注入域身份）
        const baseEvents = story.events
        const accepted: { date: string; title: string; keywords?: EventKeywords; tickers?: string[] }[] = []
        const dedupCtx = { scopeCommodityRefs: story.id.startsWith('commodity-') ? [story.id.slice('commodity-'.length)] : null }
        const newEvents: NewsEvent[] = (out.events ?? [])
          .map((e) => ({ ...e, keywords: normalizeKeywords(e.keywords) }))
          .filter((e) => {
            if (!e.title || !e.date || Number.isNaN(+new Date(e.date))) return false
            if (isDuplicateTitle(e.title, [...baseEvents.map((x) => ({ title: x.title, date: x.date })), ...accepted.map((x) => ({ title: x.title, date: x.date }))], e.date)) return false
            if (isDupByKeywords(e, [...baseEvents, ...accepted])) return false
            if (isDupByFingerprint(e, [...baseEvents, ...accepted], dedupCtx)) return false
            accepted.push(e)
            return true
          })
          .map((e, i) => ({
            // 掺 story id：并发 sweep 两个专题时 `ai-${Date.now}-${i}` 会撞车，
            // 同 id 事件互串（删除 A 专题事件连带消失 B 专题的、去重误判等）。
            id: `ai-${story.id}-${Date.now()}-${i}`,
            date: e.date,
            title: e.title,
            summary: e.summary,
            major: Boolean(e.major),
            tags: (e.tags ?? []).filter(isAcceptedEventTagShared),
            ...(mergeTickers(e.tickers).length ? { tickers: mergeTickers(e.tickers) } : {}),
            ...(e.keywords ? { keywords: e.keywords } : {}),
            ...(Array.isArray(e.companies) ? { companies: e.companies } : {}),
            location: e.location ?? undefined,
            imageUrl: e.image ?? undefined,
            sourceIds: registerSources(
              (e.sources ?? []).map((s) => ({
                name: s.name,
                tier: (['official', 'wire', 'mainstream', 'state_media', 'osint', 'rumor'].includes(s.tier)
                  ? s.tier
                  : 'mainstream') as Parameters<typeof registerSources>[0][number]['tier'],
                url: s.url,
              })),
            ),
          }))

        // 扫描同时识别的相关股票：保留已有项，并补充本轮新增项。
        const inferredTickers = mergeTickers(out.relatedTickers)

        const nextStories = storiesRef.current.map((s) =>
          s.id !== id
            ? s
            : {
                ...s,
                events: [...s.events, ...newEvents].sort((a, b) => +new Date(a.date) - +new Date(b.date)),
                urgency: out.urgency && out.urgency >= 1 && out.urgency <= 5 ? out.urgency : s.urgency,
                // marketPrimary 粘性化：个股页锁定 true；专题只增不删，防 LLM 判断噪声刷掉标记
                marketPrimary: storyKindOf(s) === 'stock'
                  ? true
                  : s.marketPrimary === true || out.marketPrimary === true
                    ? true
                    : typeof out.marketPrimary === 'boolean'
                      ? out.marketPrimary
                      : s.marketPrimary,
                // 个股页 story 级 ticker 锁定为自身，同行提及只留在事件级
                tickers: storyKindOf(s) === 'stock' && s.tickers?.length ? s.tickers : mergeTickers(s.tickers, inferredTickers),
                imageUrl: storyCoverImage(s, newEvents),
                lastRefreshed: Date.now(),
                nextRefreshIn: refreshSecondsFor(out.urgency ?? s.urgency, storyKindOf(s)),
              },
        )
        setStories(nextStories)
        // 落库后再触发预测（预测端点读服务端 state）
        await persistNow(nextStories)
        // 有新事件且预测缺失/过期（>24h）时，自动生成「后续动向预测」。
        // skipAutoForecast：运维面板「一键全流程」自带预测步骤，此处跳过防双份 LLM 花费。
        if (newEvents.length && forecastIsStale(story.forecast) && !opts?.skipAutoForecast) void requestForecast(id)
        if (newEvents.length) markFresh(newEvents.map((e) => e.id))
        // -b：地图新鲜度标记（WorldMap 的脉冲环）不再能靠 `s.events.some(fresh)` 判
        // （列表已不带事件）⇒ 在**事件真正落到某专题**的这一处顺手记下 storyId，供 WorldMap 用。
        if (newEvents.length) markFreshStory(id)
        // 重大事件浏览器推送（用户已授权时；权限在首页「开启通知」按钮处申请）
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          for (const e of newEvents.filter((ev) => ev.major).slice(0, 2)) {
            try {
              new Notification(`重大事件 · ${story.title}`, { body: e.title, tag: e.id })
            } catch { /* 部分平台不支持无 ServiceWorker 的 Notification */ }
          }
        }
        pushLog(
          `${logTime()} · DeepSeek 扫描「${story.title}」：从 ${out.articlesChecked ?? 0} 篇文章中提取 ${newEvents.length} 条新事件` +
            (inferredTickers.length ? `；识别相关股票：${inferredTickers.join('、')}` : '') +
            (out.urgencyReason ? ` — 紧急度评估：${out.urgencyReason}` : ''),
        )
        if (out.aborted) {
          pushLog(`${logTime()} · ⚠ 「${story.title}」回填被中止：DeepSeek 连续故障，已保留已提取部分，稍后重新补全可续填剩余区间`)
        }
        return { ok: true, added: newEvents.length }
      } catch (err) {
        pushLog(`${logTime()} · 扫描失败：${String(err)}`)
        return { ok: false, error: String(err) }
      } finally {
        clearTimeout(slowTimer)
        clearTimeout(watchdog)
        progressSource.close()
        clearState()
      }
    },
    [pushLog, markFresh, markFreshStory, persistNow, requestForecast],
  )

  const sweepStory = useCallback(async (id: string, opts?: SweepOpts): Promise<SweepOutcome> => {
    const previous = storyOpQueuesRef.current.get(id) ?? Promise.resolve<SweepOutcome>({ ok: true })
    const current = previous
      .catch((): SweepOutcome => ({ ok: false, error: '前一次操作失败' }))
      .then(() => runSweepStory(id, opts))
    storyOpQueuesRef.current.set(id, current)
    try {
      return await current
    } finally {
      if (storyOpQueuesRef.current.get(id) === current) {
        storyOpQueuesRef.current.delete(id)
      }
    }
  }, [runSweepStory])
  sweepRef.current = sweepStory

  /**
 * 确保某 ticker 有个股视图（跑马灯/搜索点击入口用）：
 * 已存在直接返回 id；否则当场建视图并开始回填。任何被事件提及的公司都有页面
 * （含非白名单小票），服务端按 ticker 建实体并 tracked。 */
  const ensureStockTopic = useCallback(
    async (ticker: string): Promise<string | null> => {
      const sym = ticker.trim().toUpperCase()
      if (!sym) return null
      const existing = storiesRef.current.find((s) => storyKindOf(s) === 'stock' && s.tickers?.includes(sym))
      if (existing) return existing.id
      const info = MAJOR_STOCK_TOPICS[sym]
      const id = `stock-${sym.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
      const story = makeStockTopic(sym, info, id)
      const next = [...storiesRef.current, story]
      setStories(next)
      storiesRef.current = next
      persistNow(next)
      pushLog(`${logTime()} · 已为 ${info?.name ?? sym}（${sym}）建立个股专题，开始回填过往动态…`)
      void sweepRef.current?.(id, { timespan: timespanForStart(story.startedAt), backfill: true })
      return id
    },
    [persistNow, pushLog],
  )

  // 批量补全（backfillAllStories/backfillStoriesByTags）与
  // 发现任务（discoverStories）的 UI 入口和端点已删除——浏览器侧不再有全站批量回填
  // 入口（保留的单页补图 backfillMissingImages / 单专题 sweep 不变）。

  /**
 * 合并重复专题：标题高相似（isDuplicateTitle 同款算法）的专题两两合并——
 * 保留事件更多/被置顶的一个，事件按标题去重合并，标签/股票取并集。
 * 返回合并的组数（0 表示没有可合并项）。 */
  const mergeDuplicateStories = useCallback((): number => {
    const list = storiesRef.current
    const removed = new Set<string>()
    const merges: { keep: Story; drop: Story }[] = []
    // ★ -b 护栏：列表不再携带事件 ⇒ **未展开的专题其事件集未知**。
    // 合并要把被并入专题的事件并到保留方，事件集未知时合并会**静默丢事件**（服务端 merge 按
    // 事件 id 取并集，入站空数组合并结果就是保留方原有那批）⇒ 这一族专题一律**跳过**，
    // 并在日志里说清"为什么没合并、怎么才能合并"（绝不静默少做、更绝不静默丢数据）。
    const eventsUnloaded = (s: Story) => (s.eventTotal ?? 0) > 0 && effectiveEventsOf(s).length === 0
    let skippedUnloaded = 0
    for (let i = 0; i < list.length; i++) {
      if (removed.has(list[i].id)) continue
      // 个股页是按 ticker 标识的实体视图，不是按标题聚合的专题：两个标题相似的个股页
      // （或一个个股页与一个专题）绝不能按标题合并，否则会删掉真实个股页。只有 topic 参与判重。
      if (storyKindOf(list[i]) === 'stock') continue
      for (let j = i + 1; j < list.length; j++) {
        if (removed.has(list[j].id)) continue
        if (storyKindOf(list[j]) === 'stock') continue
        if (isDuplicateTitle(list[i].title, [list[j].title]) || isDuplicateTitle(list[j].title, [list[i].title])) {
          const a = list[i]
          const b = list[j]
          if (eventsUnloaded(a) || eventsUnloaded(b)) {
            skippedUnloaded += 1
            continue
          }
          const keep = (a.pinned ? 1 : 0) !== (b.pinned ? 1 : 0) ? (a.pinned ? a : b) : a.events.length >= b.events.length ? a : b
          const drop = keep === a ? b : a
          removed.add(drop.id)
          merges.push({ keep, drop })
        }
      }
    }
    if (skippedUnloaded) {
      pushLog(`${logTime()} · ⚠ 跳过 ${skippedUnloaded} 组重复专题：其事件尚未加载（列表形态不下发事件），先打开该专题页加载完整时间线再合并`)
    }
    if (!merges.length) return 0
    // 被并入的专题必须显式告知服务端删除，否则 POST /api/state 是 merge 模式，
    // 服务端仍保留这些专题行，下次 GET /api/state 它们会重新出现（"合并后刷新又冒出来"）。
    for (const m of merges) {
      if (!removedStoryIdsRef.current.includes(m.drop.id)) removedStoryIdsRef.current.push(m.drop.id)
      delete removedEventIdsRef.current[m.drop.id]
      eventsOverrides.delete(m.drop.id)
      dirtyEventStoryIds.delete(m.drop.id)
    }
    const nextStories = list
      .filter((s) => !removed.has(s.id))
      .map((s) => {
        const m = merges.find((x) => x.keep.id === s.id)
        if (!m) return s
        const accepted = s.events.map((e) => ({ title: e.title, date: e.date }))
        const mergedEvents = [...s.events]
        const dedupCtx = { scopeCommodityRefs: s.id.startsWith('commodity-') ? [s.id.slice('commodity-'.length)] : null }
        for (const ev of m.drop.events) {
          if (!isDuplicateTitle(ev.title, accepted, ev.date) && !isDupByKeywords(ev, mergedEvents) && !isDupByFingerprint(ev, mergedEvents, dedupCtx)) {
            accepted.push({ title: ev.title, date: ev.date })
            mergedEvents.push(ev)
          }
        }
        return {
          ...s,
          events: mergedEvents.sort((x, y) => +new Date(x.date) - +new Date(y.date)),
          tags: [...new Set([...s.tags, ...m.drop.tags])],
          tickers: mergeTickers(s.tickers, m.drop.tickers),
          urgency: Math.max(s.urgency, m.drop.urgency),
          startedAt: [s.startedAt, m.drop.startedAt].filter(Boolean).sort()[0] ?? s.startedAt,
        }
      })
    // 保留方的事件全集也必须进入 override：否则保存失败/在飞时，后续轮询或展开会把
    // 被并入事件当成“服务器没有”而丢掉。先标脏再写 LRU，容量压力下也不能淘汰当前 keep。
    const mergedKeepIds = new Set(merges.map((m) => m.keep.id))
    for (const story of nextStories) {
      if (!mergedKeepIds.has(story.id)) continue
      markEventOverrideDirty(story.id)
      eventsOverrides.set(story.id, story.events)
    }
    setStories(nextStories)
    storiesRef.current = nextStories
    // 写面切流提示：把本次 merge 的 keep/drop 配对交给 persistNow，能力位开启时
    // 走 单事务；关闭/失败时仍是原来那条 POST /api/state（hint 不影响旧载荷）。
    const mergeHints: WriteFaceMergeHint[] = []
    const dropsByKeep = new Map<string, string[]>()
    for (const m of merges) {
      const drops = dropsByKeep.get(m.keep.id) ?? []
      drops.push(m.drop.id)
      dropsByKeep.set(m.keep.id, drops)
    }
    for (const [keepId, dropStoryIds] of dropsByKeep) mergeHints.push({ keepId, dropStoryIds })
    persistNow(nextStories, { merges: mergeHints })
    for (const m of merges) pushLog(`${logTime()} · 合并重复专题：「${m.drop.title}」→「${m.keep.title}」`)
    return merges.length
  }, [persistNow, pushLog])

  const deleteStory = useCallback((id: string) => {
    const story = storiesRef.current.find((s) => s.id === id)
    const nextStories = storiesRef.current.filter((s) => s.id !== id)
    removedStoryIdsRef.current.push(id)
    delete removedEventIdsRef.current[id]
    eventsOverrides.delete(id)
    dirtyEventStoryIds.delete(id)
    setStories(nextStories)
    storiesRef.current = nextStories
    persistNow(nextStories)
    if (story) pushLog(`${logTime()} · 已删除专题：「${story.title}」`)
  }, [pushLog, persistNow])

  const deleteEvent = useCallback((storyId: string, eventId: string) => {
    let title = ''
    removedEventIdsRef.current[storyId] = [...(removedEventIdsRef.current[storyId] ?? []), eventId]
    // 同步展开覆盖表：删除的事件不再被轮询 merge 从 override 带回来（编辑/删除被轮询回滚）
    markEventOverrideDirty(storyId)
    const override = eventsOverrides.get(storyId)
    if (override) eventsOverrides.set(storyId, override.filter((e) => e.id !== eventId))
    const nextStories = storiesRef.current.map((s) => {
        if (s.id !== storyId) return s
        const ev = s.events.find((e) => e.id === eventId)
        title = ev?.title ?? ''
        const next = { ...s, events: s.events.filter((e) => e.id !== eventId) }
        return { ...next, imageUrl: storyCoverImage(next) }
      })
    setStories(nextStories)
    storiesRef.current = nextStories
    persistNow(nextStories)
    if (title) pushLog(`${logTime()} · 已删除事件：「${title}」`)
  }, [pushLog, persistNow])

  const updateStory = useCallback((id: string, patch: StoryEditPatch) => {
    let changedTitle = ''
    const nextStories = storiesRef.current.map((s) => {
      if (s.id !== id) return s
      changedTitle = patch.title?.trim() || s.title
      return {
        ...s,
        ...patch,
        title: patch.title?.trim() || s.title,
        dek: patch.dek?.trim() || s.dek,
        query: patch.query?.trim() || undefined,
        queryEn: patch.queryEn?.trim() || undefined,
        imageUrl: patch.imageUrl?.trim() || undefined,
        tags: patch.tags ? patch.tags.filter((t) => TAXONOMY_TAGS.includes(t)) : s.tags,
        tickers: patch.tickers ? mergeTickers(patch.tickers) : s.tickers,
        urgency: patch.urgency ? Math.min(5, Math.max(1, Math.round(patch.urgency))) : s.urgency,
        lastRefreshed: Date.now(),
        updatedByAgent: '管理员编辑',
      }
    })
    if (!changedTitle) return
    setStories(nextStories)
    storiesRef.current = nextStories
    persistNow(nextStories)
    pushLog(`${logTime()} · 已保存专题编辑：「${changedTitle}」`)
  }, [pushLog, persistNow])

  const setStoryForecast = useCallback((id: string, forecast: Story['forecast']) => {
    const nextStories = storiesRef.current.map((s) => (s.id === id ? { ...s, forecast } : s))
    setStories(nextStories)
    storiesRef.current = nextStories
    persistNow(nextStories)
  }, [persistNow])

  const updateEvent = useCallback((storyId: string, eventId: string, patch: EventEditPatch) => {
    let changedTitle = ''
    const nextStories = storiesRef.current.map((s) => {
      if (s.id !== storyId) return s
      const events = s.events
        .map((e) => {
          if (e.id !== eventId) return e
          changedTitle = patch.title?.trim() || e.title
          return applyEventEdit(e, patch)
        })
        .sort((a, b) => +new Date(a.date) - +new Date(b.date))
      const next = { ...s, events, lastRefreshed: Date.now(), updatedByAgent: '管理员编辑' }
      return { ...next, imageUrl: storyCoverImage(next) }
    })
    // 先确认目标事件确实存在，再标脏、最后写缓存：若 LRU 已处于受保护超容状态，
    // 当前项在标脏前写入会先被当作 clean 淘汰，留下无法应用的 dirty 标记。
    if (!changedTitle) return
    markEventOverrideDirty(storyId)
    // 同步展开覆盖表：编辑后的条目以本地为准，轮询 merge 不会用服务器旧版覆盖它。
    const override = eventsOverrides.get(storyId)
    if (override) {
      eventsOverrides.set(storyId, override
        .map((e) => (e.id === eventId ? applyEventEdit(e, patch) : e))
        .sort((a, b) => +new Date(a.date) - +new Date(b.date)))
    }
    setStories(nextStories)
    storiesRef.current = nextStories
    persistNow(nextStories)
    pushLog(`${logTime()} · 已保存事件编辑：「${changedTitle}」`)
  }, [pushLog, persistNow])

  const backfillMissingImages = useCallback(async (storyId: string): Promise<number> => {
    const story = storiesRef.current.find((s) => s.id === storyId)
    if (!story) return 0
    const missing = story.events
      .filter((e) => !e.imageUrl)
      .sort((a, b) => +new Date(b.date) - +new Date(a.date))
      .slice(0, 40)
    if (!missing.length) return 0
    pushLog(`${logTime()} · 开始为「${story.title}」补旧图：检查 ${missing.length} 条无图事件…`)
    const res = await fetch('/api/images/backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...adminHeaders() },
      body: JSON.stringify({
        query: story.query ?? story.title,
        queryEn: story.queryEn ?? null,
        events: missing.map((e) => ({
          id: e.id,
          title: e.title,
          date: e.date,
          sourceUrls: e.sourceIds.map((sid) => getSource(sid)?.url).filter(Boolean),
        })),
      }),
    })
    const out: { images?: Record<string, string>; filled?: number; error?: string } = await res.json()
    if (out.error) {
      pushLog(`${logTime()} · 补旧图失败：${out.error}`)
      return 0
    }
    const images = out.images ?? {}
    const n = Object.keys(images).length
    if (n) {
      const nextStories = storiesRef.current.map((s) => {
          if (s.id !== storyId) return s
          const events = s.events.map((e) => images[e.id] ? { ...e, imageUrl: images[e.id] } : e)
          const next = { ...s, events }
          return { ...next, imageUrl: storyCoverImage(next) }
        })
      setStories(nextStories)
      persistNow(nextStories)
    }
    pushLog(`${logTime()} · 补旧图完成：「${story.title}」新增 ${n} 张图片`)
    return n
  }, [pushLog, persistNow])

  // 批量补图（backfillAllMissingImages）的 UI 入口与端点
  // /api/admin/images/backfill-missing 已删除；单页补图 backfillMissingImages
  // /api/images/backfill）保留不变。

  /** 置顶/取消置顶专题：置顶的在热门与卡片列表中排最前，随持久化保存。 */
  const togglePin = useCallback((id: string) => {
    setStories((prev) => prev.map((s) => (s.id === id ? { ...s, pinned: !s.pinned } : s)))
  }, [])

  /** 专题页按需展开全量事件（大库防线）：存覆盖表 → 重算签名 → 不触发持久化回传。 */
  const expandStoryEvents = useCallback((id: string, events: NewsEvent[]) => {
    const full = [...events].sort((a, b) => +new Date(a.date) - +new Date(b.date))
    const currentStory = storiesRef.current.find((s) => s.id === id)
    const hasUnsavedChanges = persistFailedRef.current || !currentStory
      || persistedSigsRef.current.get(id) !== storySignature(currentStory)
    if (dirtyEventStoryIds.has(id) || hasUnsavedChanges) {
      // dirty Map 不是完整事实：保存失败/在飞以及合并产生的签名差同样表示未保存。
      // 此时只增不减，且绝不更新“已持久化”签名。
      const local = eventsOverrides.get(id)
        ?? storiesRef.current.find((s) => s.id === id)?.events
        ?? []
      eventsOverrides.set(id, mergeKeepLocalEvents(local, full))
      const next = applyLocalOverrides(storiesRef.current)
      storiesRef.current = next
      setStories(next)
      return
    }
    eventsOverrides.set(id, full)
    const next = applyLocalOverrides(storiesRef.current)
    storiesRef.current = next
    setStories(next)
    // 只对「展开的这一条」更新已持久化签名（单条 set，不用 new Map 全量重建）：
    // 展开不触发回传（服务器本就全量），更不能把其他专题防抖窗口内未保存的编辑 /
    // persistFailed 待重试的新增误记为已持久化（否则那些变更永不落库，数据丢失）。
    const expanded = next.find((st) => st.id === id)
    if (expanded) persistedSigsRef.current.set(id, storySignature(expanded))
    // 整体签名重算时只反映「这条展开」的变化：其余专题沿用各自已持久化签名；尚未持久化
    // 的新专题用哨兵占位，使其当前签名永不等于 lastPersistSig，从而仍被 1.5s 防抖保存兜住。
    lastPersistSigRef.current = next
      .map((st) => persistedSigsRef.current.get(st.id) ?? `__unsaved__:${st.id}`)
      .join('\n')
  }, [])

  // 浏览器侧发现任务（discoverStories → /api/discover）已删除——
  // 端点下线，发现只由服务器 cron 每 30 分钟自动执行（cron 内部发现逻辑不变）。
  // 新专题的落地回填由服务端 materializeServerStories 完成，浏览器不再兜底驱动。

  // ── ★ -b：按需取事件的**统一入口**（"超过 40 才补" → "需要时补"的一般化）──────
  // 依据：迁移方案 -b + 主核对 （同一套已跑一年的机制推广，不是新架构）。
  // 与 -b 两段按需补取（detailOverrides/ensureStoryDetail）**同构**，但多一条关键差异
  // **事件没有"天然没有"这一说**——`eventTotal === 0` 才是真没有（服务端逐 story 下发），
  // `eventTotal > 0 且本地为 0` 恒等于"未加载"⇒ 这两个状态必须分开（否则就是假陈述）。
  // 三道闸（缺一不可）：
  // ① 有事件才取（`eventTotal > 0`；0 条的 story 一个请求都不发）；
  // ② 已全量不取（本地条数 ≥ eventTotal ⇒ 无需再取）；
  // ③ 同一 story 的请求在飞时不重复发（phase === 'loading'），失败后允许显式重试
  // （`force`），不做无限自动重试（失败态外显给消费面，绝不静默当作"没有事件"）。
  // ★ 消费面**何时来要**由 `storyEventsNeedFetch`（本文件顶部，唯一判据）决定：它的判据
  // 与下面闸①②**同源**（服务端确认计数 vs 本地有效条数）⇒ 稳态下消费面根本不调本函数、
  // 调了也在闸②直接返回，**两条路径都不会产生请求**（b 回归修复，见该函数注释）。
  // ── ★★ 「不丢本地未保存编辑」判据（b 回归修复的**硬要求**，不是可选项）──────────
  // 为什么必须有它：`ensureStoryEvents` 取回全量后经 `expandStoryEvents` **整份替换**覆盖表
  // （`eventsOverrides.set(id, full)`）。覆盖表里可能存着**只存在于本地、服务器还不知道**的东西：
  // · `updateEvent` 改过标题/摘要的条目（本地版在覆盖表里以本地为准）；
  // · `deleteEvent` 从覆盖表里摘掉的条目（删除尚未落库时，服务器版会把它带回来）；
  // · `mergeDuplicateStories` 并进来的事件。
  // ⇒ 替换之前必须能证明「**这一刻没有会丢的东西**」。本函数就是那个证明的判据，**两条缺一不可**：
  // ① `persistFailedRef`（全局）：上一次 POST /api/state 失败 ⇒ 本轮所有变更都还没进服务器
  // （失败重试是既有机制，见 persistNow；分母取全局是因为失败集合只有它自己知道）。
  // ② 逐 story 签名差：`persistedSigsRef.get(id) !== storySignature(story)` ⇒ 该 story 的
  // **当前形态**与"上次成功保存的形态"不一致（1.5s 防抖窗口内的编辑、in-flight 的 POST、
  // 新专题都落在这一档）。签名真源 = `src/modules/present/lib/storySignature.ts`（含事件 id 数组 +
  // `eventTotal`；`updateEvent`/`deleteEvent` 都会改动它，故覆盖表里的本地改动必然体现在这里）。
  // ⚠ 判据为真 ⇒ **保留覆盖**，走 `mergeKeepLocalEvents` 的**只增不减**合并（新事件照常出现，
  // 本地版本不被服务端旧版覆盖），并且**不碰 `persistedSigsRef`** —— 该 story 必须继续是"未保存"态，
  // 才会被 1.5s 防抖/轮询的 `persistNow` 继续重试落库（若这里像 `expandStoryEvents` 那样把它标成
  // "已保存"，用户那次编辑就再也不会被上传 = 静默丢失）。
  // ⚠ 判据为假（真没有未保存变更）才允许**丢弃覆盖、整份替换**——那样才能拿到服务端侧的删除与修改。
  // ⚠ 调用点**取数前、写入前各查一次**（见 ensureStoryEvents）：取数在途期间用户照样可能编辑，
  // 只查一次就有窗口把"刚刚产生的编辑"丢在替换里。
  // 反向臂实测（本次，原始读数逐字落盘于该节）：构造"取数在途中用户又做了本地编辑"
  // ⇒ 标记文本仍在 DOM（覆盖未被丢弃）+ 服务端新增的 2 条同时出现（只增不减）。
  const storyHasUnsavedLocalChanges = useCallback((id: string): boolean => {
    if (persistFailedRef.current) return true
    const story = storiesRef.current.find((s) => s.id === id)
    if (!story) return true // 拿不到对象（被并发删除等）⇒ 保守判"有变更"，不替换
    return persistedSigsRef.current.get(id) !== storySignature(story)
  }, [])

  const ensureStoryEvents = useCallback(async (id: string, opts?: { force?: boolean }): Promise<void> => {
    const story = storiesRef.current.find((s) => s.id === id)
    if (!story) return
    const have = effectiveEventsOf(story).length
    const total = story.eventTotal ?? have
    if (!opts?.force && (total <= 0 || have >= total)) return
    if (storyEventsPhaseRef.current.get(id) === 'loading') return
    // 丢弃判据的**第一次**采样（取数前）：见 storyHasUnsavedLocalChanges。
    const localDirtyAtRequest = storyHasUnsavedLocalChanges(id)
    storyEventsPhaseRef.current.set(id, 'loading')
    setStoryEventsPhase((prev) => (prev[id] === 'loading' ? prev : { ...prev, [id]: 'loading' }))
    try {
      const r = await fetch(`/api/story/${encodeURIComponent(id)}/events`)
      const d = (r.ok ? await r.json() : null) as { events?: NewsEvent[] } | null
      if (!r.ok || !d || !Array.isArray(d.events)) {
        throw new Error(`GET /api/story/${id}/events → ${r.status}`)
      }
      // 取回的空列表也算成功（story 真的没有事件）；有事件才展开（expandStoryEvents 内部排序+覆盖）。
      if (d.events.length) {
        // ★★ 不丢编辑：**取数前与写入前各采样一次**，两次都"无未保存变更"才允许整份替换覆盖表。
        // 任一次为真 ⇒ 保留覆盖 + 只增不减合并（新事件出现，本地未保存编辑原样保留）。
        // 为什么两次都要：取数在途期间用户仍可编辑（1.5s 防抖窗口内尤其容易）——
        // 只查取数前那一次，会把"请求期间刚产生的编辑"丢进替换里（正是本次要拦的那种丢失）。
        const localDirtyNow = storyHasUnsavedLocalChanges(id)
        if (!localDirtyAtRequest && !localDirtyNow) {
          expandStoryEvents(id, d.events)
        } else {
          const prevEvents = eventsOverrides.get(id) ?? []
          const merged = mergeKeepLocalEvents(prevEvents, d.events)
          if (merged !== prevEvents) {
            eventsOverrides.set(id, merged)
            setStories((current) => applyLocalOverrides(current))
            pushLog(`${logTime()} · ${id}：已就地合并服务端新增的 ${merged.length - prevEvents.length} 条动态（本地有未保存编辑 ⇒ 保留本地版本，未丢弃覆盖）`)
          } else {
            pushLog(`${logTime()} · ${id}：服务端计数已增长但无新条目可合并（本地有未保存编辑 ⇒ 未丢弃覆盖）`)
          }
          // ⚠ 刻意**不**更新 persistedSigsRef：见 storyHasUnsavedLocalChanges 的注释
          // （把未保存变更标成"已保存"会让那次编辑永不落库）。
        }
      }
      storyEventsPhaseRef.current.set(id, 'loaded')
      setStoryEventsPhase((prev) => ({ ...prev, [id]: 'loaded' }))
    } catch (err) {
      storyEventsPhaseRef.current.set(id, 'error')
      setStoryEventsPhase((prev) => ({ ...prev, [id]: 'error' }))
      pushLog(`${logTime()} · ⚠ 完整时间线加载失败（${id}）：${String((err as Error)?.message ?? err)}`)
    }
  }, [expandStoryEvents, pushLog, storyHasUnsavedLocalChanges])

  // 删除浏览器 auto-drive 的另两条自动链——
  // ① 空库自动 bootstrap（首载即 POST /api/bootstrap，服务端 cron 本身已有空库自动
  // bootstrap，重复且无 UI 入口；函数随唯一调用点一并删除）；
  // ② 每 30 分钟自动 discover（canAutoDrive 时）。空库初始化/发现改由服务器 cron
  // 或管理员手动按钮触发，浏览器永不自动发起写请求。

  const value = useMemo(
    () => ({ stories, ledgerTotals, hydrated, freshEventIds, freshStoryIds, storyEventsPhase, agentLog, liveStatus, sweepingIds, backfillingIds, mergeDuplicateStories, deleteStory, deleteEvent, updateStory, updateEvent, setStoryForecast, backfillMissingImages, togglePin, sweepStory, ensureStockTopic, expandStoryEvents, ensureStoryEvents, refreshState, ensureStoryRecords, ensureStoryDetail }),
    [stories, ledgerTotals, hydrated, freshEventIds, freshStoryIds, storyEventsPhase, agentLog, liveStatus, sweepingIds, backfillingIds, mergeDuplicateStories, deleteStory, deleteEvent, updateStory, updateEvent, setStoryForecast, backfillMissingImages, togglePin, sweepStory, ensureStockTopic, expandStoryEvents, ensureStoryEvents, refreshState, ensureStoryRecords, ensureStoryDetail],
  )

  return <NewsContext.Provider value={value}>{children}</NewsContext.Provider>
}

export function useNews(): NewsContextValue {
  const ctx = useContext(NewsContext)
  if (!ctx) throw new Error('useNews must be used inside NewsProvider')
  return ctx
}
