/**
 * `/api/stories/overview` 的前端取数层。
 *
 * 纪律（任务书硬要求）：
 * · **不 import `newsStore`**、不读 `NewsProvider` 的 state、不触发 `/api/state` 水合；
 * · 只打一个轻量聚合端点（实测 ~25KB raw / ~6KB gzip）；
 * · 响应形状以服务端 `server/overview-api.mjs` 为单一真源，本文件只做类型镜像。
 *
 * 预渲染兜底（与 `/news` 同一模式）：`#root[data-seed]` 里若有上一轮产物写入的
 * JSON，首帧直接渲染它；网络回包后覆盖。`createRoot` 场景下这只是"先有内容，
 * 再校正"，不涉及 hydration 形状。 */

export interface OverviewLedgerSide {
  hit: number
  miss: number
  partial: number
  unverifiable: number
  pending: number
}

export interface OverviewLedger {
  /** 可证实样本 = hit + miss（与记录同分母）；0 ⇒ rate=null ⇒ 页面写「暂无样本」 */
  n: number
  hits: number
  misses: number
  /** 0..1；n=0 恒 null（不得用 0 冒充） */
  rate: number | null
  partial: number
  unverifiable: number
  pending: number
  event: OverviewLedgerSide
  price: OverviewLedgerSide
}

export interface OverviewLatestEvent {
  id: string
  date: string
  title: string
  major: boolean
}

export interface OverviewStory {
  id: string
  title: string
  category: 'commodity' | 'index' | 'macro' | 'topic'
  categoryLabel: string
  /** 最近重大事件摘要首句；null = 无摘要（页面显示「暂无摘要」，绝不编造） */
  judgment: string | null
  judgmentFrom: 'latest_major_summary' | 'latest_event_summary' | null
  judgmentEventId: string | null
  judgmentDate: string | null
  /** 27 个月，升序（最左 = 最早月）；当前月为「本月至今」 */
  density: number[]
  weekCount: number
  recentCount90: number
  latestEventDate: string | null
  /** 严格 major=1 的最近事件；无则 null */
  latestMajor: OverviewLatestEvent | null
  /** 最近事件（可能 non-major）；无则 null */
  latestEvent: OverviewLatestEvent | null
  /** 最近 5 条已发生事件（首页 lead 的“近期主线”证据，点回 /event/:id）。 */
  briefs?: OverviewLatestEvent[]
  tickers: string[]
  ledger: OverviewLedger
}

export interface StoriesOverview {
  latestCollectedAt?: string | null
  generatedAt: string
  window: {
    densityFrom: string
    densityTo: string
    densityMonths: number
    densityAsOf: string
    activeDays: number
    activeSince: string
    weekFrom: string
    weekTo: string
    timezone: string
  }
  totals: {
    stories: number
    active: number
    displayed: number
    limit: number
    /** 以下为增量字段（服务端新增，旧 seed 可能没有） */
    offset?: number
    /** 当前分类筛选下的活跃总数（用于「已显示 X / 共 Y」） */
    matched?: number
    /** 全部活跃专题的分领域计数（不受当前筛选影响） */
    byCategory?: Record<'commodity' | 'index' | 'macro' | 'topic', number>
  }
  sort: string[]
  stories: OverviewStory[]
}

export type OverviewSort = 'week' | 'recent'
export type OverviewCategory = 'all' | 'commodity' | 'index' | 'macro' | 'topic'

export interface StoriesOverviewQuery {
  limit?: number
  offset?: number
  sort?: OverviewSort
  category?: OverviewCategory
  signal?: AbortSignal
}

const SEED_ATTR = 'data-seed'
const SEED_KEY = 'storiesOverview'
const SEED_VERSION = 1

function isOverview(value: unknown): value is StoriesOverview {
  const dto = value as Partial<StoriesOverview> | null
  return Boolean(dto?.totals && dto.window && Array.isArray(dto.stories) && typeof dto.generatedAt === 'string')
}

/** 读产物内嵌的首屏数据（`#root` 的 `data-seed`）。失败/无 seed → null。 */
export function readStoriesOverviewSeed(sort: OverviewSort = 'week', category: OverviewCategory = 'all'): StoriesOverview | null {
  if (typeof document === 'undefined') return null
  try {
    const raw = document.getElementById('root')?.getAttribute(SEED_ATTR)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed?.version != null && parsed.version !== SEED_VERSION) return null
    // Older prerenders contain only the unfiltered landing page.
    if ((parsed?.category ?? 'all') !== category || (parsed?.sortBy ?? 'week') !== sort) return null
    const data = parsed?.[SEED_KEY] ?? parsed?.['stories-overview'] ?? parsed
    return isOverview(data) ? data : null
  } catch {
    return null
  }
}

/** 把首屏数据写回 `#root[data-seed]`（每次成功后替换旧快照）。 */
export function writeStoriesOverviewSeed(data: StoriesOverview, sortBy: OverviewSort = 'week', category: OverviewCategory = 'all'): void {
  if (typeof document === 'undefined') return
  try {
    const el = document.getElementById('root')
    if (!el) return
    el.setAttribute(SEED_ATTR, JSON.stringify({ version: SEED_VERSION, sortBy, category, [SEED_KEY]: data }))
  } catch {
    /* 属性写入失败不影响渲染（只是少了兜底） */
  }
}

/** 取总览。非 2xx / 形状不对 → throw（页面据此进 error 态，不静默空屏）。
 *  支持 limit/offset/sort/category 增量参数：默认 sort='week'（本周新进展）、
 *  category='all'。旧调用 `fetchStoriesOverview(signal)` 仍可用。 */
export async function fetchStoriesOverview(
  input?: AbortSignal | StoriesOverviewQuery,
): Promise<StoriesOverview> {
  const isAbortSignal = (v: unknown): v is AbortSignal =>
    typeof v === 'object' && v !== null && 'aborted' in v && typeof (v as AbortSignal).addEventListener === 'function'
  const opts: StoriesOverviewQuery =
    isAbortSignal(input) ? { signal: input } : (input ?? {})
  const qs = new URLSearchParams()
  qs.set('limit', String(opts.limit ?? 20))
  if (opts.offset) qs.set('offset', String(opts.offset))
  qs.set('sort', opts.sort ?? 'week')
  if (opts.category && opts.category !== 'all') qs.set('category', opts.category)
  const res = await fetch(`/api/stories/overview?${qs.toString()}`, {
    signal: opts.signal,
    headers: { Accept: 'application/json' },
    cache: 'no-cache',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as StoriesOverview
  if (!isOverview(data)) throw new Error('BAD_PAYLOAD')
  return data
}
