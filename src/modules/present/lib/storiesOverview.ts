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
  /** 可证实样本 = hit + miss（与账本同分母）；0 ⇒ rate=null ⇒ 页面写「暂无样本」 */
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
  }
  sort: string[]
  stories: OverviewStory[]
}

const SEED_ATTR = 'data-seed'
const SEED_KEY = 'stories-overview'

/** 读产物内嵌的首屏数据（`#root` 的 `data-seed`）。失败/无 seed → null。 */
export function readStoriesOverviewSeed(): StoriesOverview | null {
  if (typeof document === 'undefined') return null
  try {
    const raw = document.getElementById('root')?.getAttribute(SEED_ATTR)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { storiesOverview?: StoriesOverview } & StoriesOverview
    const data = parsed.storiesOverview ?? parsed
    return data && Array.isArray(data.stories) ? data : null
  } catch {
    return null
  }
}

/** 把首屏数据写回 `#root[data-seed]`（只在还没有 seed 时写；供预渲染/静态产物兜底）。 */
export function writeStoriesOverviewSeed(data: StoriesOverview): void {
  if (typeof document === 'undefined') return
  try {
    const el = document.getElementById('root')
    if (!el || el.getAttribute(SEED_ATTR)) return
    el.setAttribute(SEED_ATTR, JSON.stringify({ [SEED_KEY]: data }))
  } catch {
    /* 属性写入失败不影响渲染（只是少了兜底） */
  }
}

/** 取总览。非 2xx / 形状不对 → throw（页面据此进 error 态，不静默空屏）。 */
export async function fetchStoriesOverview(signal?: AbortSignal): Promise<StoriesOverview> {
  // 首页不再只给 24 条；34 个专题全量返回（服务端 MAX_LIMIT=40，仍只读 25–35KB）。
  const res = await fetch('/api/stories/overview?limit=80', {
    signal,
    headers: { Accept: 'application/json' },
    cache: 'no-cache',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as StoriesOverview
  if (!data || !Array.isArray(data.stories) || !data.totals) throw new Error('BAD_PAYLOAD')
  return data
}
