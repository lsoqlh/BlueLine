// V2 resource API typed client.
// 与 server/v2-api.mjs 的读接口一一对应，便于后续页面按资源粒度取数。
import type { Story, NewsEvent, EventDetail } from '@/types/news'

export interface V2Meta {
  savedAt?: string
  stories: number
  stocks: number
  topics: number
  sources: number
  categories: Record<string, number>
}

export interface V2StorySummary {
  id: string
  kind: 'topic' | 'stock'
  title: string
  dek: string
  status: string
  urgency: number
  tags: string[]
  tickers: string[]
  query?: string
  queryEn?: string
  marketPrimary?: boolean
  pinned?: boolean
  startedAt?: string
  imageUrl?: string
  location?: Story['location']
  category: string | null
  eventTotal: number
  latestEventDate?: string | null
  lastRefreshed: number
  nextRefreshIn: number
  pendingForecastCount: number
  hasAnalysis: boolean
  updatedByAgent?: string
  record?: Story['record']
  forecast?: Story['forecast']
  forecastGatedAt?: string
  analysis?: Story['analysis']
  eventsTruncated?: boolean
  events?: NewsEvent[]
}

/** 预测账本口径分档计数（**只有 `/api/v2/forecasts` 下发**；全站真值，不受本次
 * 请求参数/切片影响）。 */
export type V2ForecastCounts = { all: number; event: number; pending: number; graded: number }

/** 大类口径分档计数（`/api/v2/stories` 与 `/api/v2/terminal/*` 下发；**全站真值**，
 * 与本次请求的 kind/category/q 筛选及 limit/offset 切片**无关**）。
 * ⚠ 与 `V2ForecastCounts` **同名不同口径**（服务端同样是两套：v2-api.mjs 的
 * `categoryCounts` vs 账本 counts）——两处 counts 是两个东西，各自挂在自己的返回类型上，
 * **不得互相赋值或共用类型**（同名两口径长在类型契约里，正是本专项要治的病）。
 * watch 恒 0：自选是账号内客户端状态，服务端无账号上下文（`/api/v2/terminal/watch`
 * 400 WATCH_NOT_SERVER_SIDE 是刻意设计）——不发明数字。 */
export type V2CategoryCounts = { hk: number; ax: number; cn: number; commodity: number; watch: number }

export interface V2Paged<T> {
  items: T[]
  /** 当前筛选下的**全量**条数（与 items 同源、与 limit/offset 无关）——显示计数用这个，
 * **不要用 items.length**（那是切片长； `/v2/forecasts` 的 根因正是把切片
 * 当成了真值）。 */
  total: number
  /** 服务端排序键（当前 'activity_desc' = 最近活动倒序；只有 forecasts 下发）。 */
  sort?: string
  offset: number
  limit: number
  nextOffset: number | null
  /** keyset 游标（Phase 1，V2 列表端点新增）：非 null = 用 `cursor=<该值>` 取下一页。
 * 与 `nextOffset` **双轨并存**（offset 路径原样保留）；服务端 `cursor` 与 `offset` 互斥
 * （同时传 = 400 BAD_PARAM）。游标不透明、客户端不得解析（排序口径变更时作废）。 */
  nextCursor?: string | null
}

/** 预测账本条目（/api/v2/forecasts）：服务端把 forecast.events/graded（事件预测）
 * 拍平后各加 storyId/storyTitle/kind 返回。禁止 [key:string]:unknown 松取。 */
export interface V2ForecastItem {
  storyId: string
  storyTitle: string
  kind: 'event'
  /** 事件条目：预计发生日 YYYY-MM-DD */
  date?: string
  /** 事件条目：预测标题 */
  title?: string
  /** 事件条目：预测生成日 YYYY-MM-DD */
  created?: string
  /** 事件条目：置信度 */
  confidence?: 'high' | 'medium' | 'low'
  /** 事件条目：calendar=确认型日历事实（不计入命中率）/ result=前瞻型 */
  predType?: 'calendar' | 'result'
  tickers?: string[]
  rationale?: string
  /** 裁决结论（已复盘条目才有；缺失=待验证）。 */
  verdict?: {
    status: 'hit' | 'partial' | 'miss' | 'unverifiable'
    note?: string
    gradedAt?: string
  }
}

export interface V2StorySearchHit extends V2StorySummary {
  type: 'story'
}

export interface V2EventSearchHit {
  type: 'event'
  id: string
  storyId: string
  storyTitle: string
  date?: string
  title: string
  summary?: string
  tickers?: string[]
}

export type V2SearchHit = V2StorySearchHit | V2EventSearchHit

export interface V2Terminal {
  category: string | null
  /** 全站真值分档计数（与本次 category/切片无关）。 */
  counts: V2CategoryCounts
  total: number
  offset?: number
  limit?: number
  nextOffset?: number | null
  items: V2StorySummary[]
}

async function v2Get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `HTTP ${res.status}`)
  }
  return res.json() as Promise<T>
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  return parts.length ? `?${parts.join('&')}` : ''
}

export function fetchV2Meta(signal?: AbortSignal) {
  return v2Get<V2Meta>('/api/v2/meta', signal)
}

/** `/api/v2/stories`：`counts` 为**大类口径**全站真值（V2CategoryCounts）。
 * `limit` 服务端上限 1000；`items.length` 是切片长，取全与否一律以 `total` 对账。 */
export function fetchV2Stories(params: {
  kind?: string
  category?: string
  q?: string
  sort?: string
  offset?: number
  limit?: number
  /** keyset 游标：传上一页的 `nextCursor` 取下一页；
 * 与 `offset` **互斥**（服务端同时收到 = 400 BAD_PARAM）。 */
  cursor?: string
  /** `'lean'` ⇒ 服务端省略列表项里的 forecast/analysis/record。
 * 只给**确认不读这三个字段**的调用方开（`/v2/markets` 已开；`V2TerminalFull` 会读，故不用）。 */
  fields?: 'lean'
}, signal?: AbortSignal) {
  return v2Get<V2Paged<V2StorySummary> & { counts: V2CategoryCounts }>(`/api/v2/stories${qs(params)}`, signal)
}

export function fetchV2Story(id: string, opts?: { includeEvents?: boolean; signal?: AbortSignal }) {
  const query = opts?.includeEvents ? '?include=events' : ''
  return v2Get<V2StorySummary>(`/api/v2/stories/${encodeURIComponent(id)}${query}`, opts?.signal)
}

export function fetchV2StoryEvents(id: string, params?: { offset?: number; limit?: number }, signal?: AbortSignal) {
  return v2Get<V2Paged<NewsEvent>>(`/api/v2/stories/${encodeURIComponent(id)}/events${qs(params ?? {})}`, signal)
}

/** `/api/v2/forecasts`：`counts` 为**账本口径**全站真值（V2ForecastCounts，与 V2CategoryCounts
 * 同名不同口径）。`limit` 服务端上限 500。 */
export function fetchV2Forecasts(params?: { kind?: string; status?: string; offset?: number; limit?: number }, signal?: AbortSignal) {
  return v2Get<V2Paged<V2ForecastItem> & { counts?: V2ForecastCounts }>(`/api/v2/forecasts${qs(params ?? {})}`, signal)
}

export function fetchV2Search(q: string, params?: { offset?: number; limit?: number }, signal?: AbortSignal) {
  return v2Get<{ items: V2SearchHit[]; collected: number; offset?: number; limit?: number; nextOffset?: number | null; truncated?: boolean }>(`/api/v2/search${qs({ q, ...(params ?? {}) })}`, signal)
}

export function fetchV2Terminal(
  category: string,
  // `fields: 'lean'` 让服务端省略列表项里的 forecast/analysis/record
  // （服务端实现见 server/v2-api.mjs 的 storySummary lean 分支；V2Page 已显式请求）
  params?: { offset?: number; limit?: number; fields?: 'lean' },
  signal?: AbortSignal,
) {
  return v2Get<V2Terminal>(`/api/v2/terminal/${encodeURIComponent(category)}${qs(params ?? {})}`, signal)
}

export function fetchV2Indices(signal?: AbortSignal) {
  return v2Get<{ quotes: unknown[]; asof?: string }>('/api/v2/markets/indices', signal)
}

export function fetchV2Event(id: string, signal?: AbortSignal) {
  return v2Get<EventDetail>(`/api/v2/events/${encodeURIComponent(id)}`, signal)
}
