/**
 * 「今日」feed 页（文档，已批四锚点：A 复用 /api/state 前端聚合 /
 * 单列三组 / hero 值全序 / TopNav「今日」入口）的纯函数聚合层。
 *
 * 数据面：NewsProvider 已水合的 /api/state 派生视图——零新请求、零新写；
 * 本文件全部只读，永不触发 persist/回传（storySignature 红线：聚合展示不改变 state）。
 * 口径全部沿用既有单源（predictions-ui extractPending + 展示函数；终端 URL 规则
 * terminalStockUrlOf；本地日 todayLocal），此处只做排序/去重/分组，不产生新口径。
 *
 * 排序口径：het? heroValueScore v2 价值池序——
 * pickHero/heroValueScore 已于 随 删除（零消费者孤儿，git 历史可查）；
 * 本文件按 保留口径重建纯比较器 feedValueScore（feed 前缀命名以示与历史实现区分，
 * 不复活死函数）：价值池（valueTotal≥6 +10M 压过池外）→ 置信（high 2M > medium 1M > low 0）
 * → 到期近度（date_sensitive 距今 0-100k，观察期=0）→ 可投资 tickers（+10k）
 * → valueTotal tiebreak（≤6k）。价值分只定次序，不改展示（展示走 predictions-ui 既有口径）。
 *
 * verify-ui 断言脚本对排序/证据集持同口径纯函数副本（改口径必须两边同步——既有惯例）。 */
import type { Story } from '@/types/news'
import {
  dueCountdownLabel,
  heroConfidence,
  type PendingItem,
} from '@/modules/present/lib/predictions-ui'
import { todayLocal } from '@/modules/present/lib/utils'
import { stockNameOf, terminalStockUrlOf } from '@/modules/present/components/terminal/terminalData'

/** 前端常量（limits.mjs 是服务端旋钮，端页级常量放口径源旁）：
 * 预测组首屏 N / 增量展开步长 / 内存分页硬顶（top-N + 需「查看更多」）——
 * 首屏实取 5：AC-7 首屏闸（1280 视口 900px 内「今日主预测」首卡 +「今日动态」组头可见）
 * 实测约束——8 卡会把 ③组头压到 1200px、6 卡也在 970px（各组头 17px + 查看更多按钮
 * ~36px 挤占）；5 卡 + 紧凑按钮实测组头 ≤860px 过闸；后续每批增 FEED_PRED_PAGE。
 * qa C2：FEED_PRED_MAX=24 是组②（hero 之外的第 2-25 名）的「按需加载
 * 最多 X」上限，**不是**「展示窗口」的可信声明（全站 pending 数量随日变化，诚实口径=
 * 页面组头「展示 {已加载}/{总额}」+ 超顶边注「已全部展示 · 共 N 条」）。verify-ui 的
 * checkTodayFeed 副本持同口径（排序/组头计数/行标签断言——改口径必须两边同步，既有惯例）。 */
export const FEED_PRED_PAGE = 5
export const FEED_PRED_MAX = 24
/** 更新流窗口：近 48h（+ 今日/昨日日分段）。 */
export const FEED_WINDOW_MS = 48 * 60 * 60 * 1000
/** 渲染硬顶（≤200 行，超限由页面截断）。 */
export const FEED_UPDATES_MAX = 200

/** 浏览器本地时区 YYYY-MM-DD（与 BilibiliTimeline.localDay / utils.todayLocal 同口径）。
 * 分段/日界一律本地日——UTC 切片在 UTC+8/+10 每天凌晨错标一天（同款教训）。 */
export function feedLocalDay(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(+d)) return ''
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

/** 行首时刻（与 BilibiliTimeline.timeOf 同口径）：纯日期精度（T00:00:00 或无时间）不硬造 HH:mm。 */
export function feedTimeOf(iso: string): string | null {
  const m = String(iso ?? '').match(/T(\d{2}):(\d{2})/)
  if (!m || (m[1] === '00' && m[2] === '00')) return null
  const d = new Date(iso)
  if (Number.isNaN(+d)) return null
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 故事/个股锚点链接（同一目的地只留一个主名）：个股→四栏终端规范路径（core 市场），
 * 其余 → /story/:id。与 EventPage/ForecastLedger 的 sealLinkOf 同规则。 */
export function storyUrlOf(story: Pick<Story, 'id' | 'kind' | 'tickers'>): string {
  return terminalStockUrlOf(story) ?? `/story/${story.id}`
}

/** 个股 ticker chip 链接（跨股跳转）：core 市场走终端规范路径，否则走 /stock/:id 兼容别名
 * （StockAliasRedirect 反查 state 后 302 到规范路径）。 */
export function tickerUrlOf(ticker: string): string {
  return terminalStockUrlOf({ kind: 'stock', tickers: [ticker] }) ?? `/stock/${encodeURIComponent(ticker)}`
}

/** 展示名：个股去「（TICKER）个股动态」后缀，专题原名（stockNameOf 形参宽 Story，
 * 实际只读 title/tickers——窄形参只读值，放宽型断言安全且与调用侧同契约）。 */
export function storyDisplayName(story: { kind?: 'topic' | 'stock'; title: string; tickers?: string[] }): string {
  return story.kind === 'stock' ? stockNameOf(story as unknown as Story) : story.title
}

/** 「今日」页到期文案：事件卡走 dueCountdownLabel（观察期=「持续观察」不硬造倒计时）。 */
export function feedDueText(p: PendingItem, now = Date.now()): string {
  return dueCountdownLabel(p, now)
}

/** feed 价值分（重建自已删除的 heroValueScore； 口径，分毫语义一致——只判次序不展示）。 */
export function feedValueScore(p: PendingItem, now = Date.now()): number {
  const conf = heroConfidence(p)
  let score = conf === 'high' ? 2_000_000 : conf === 'medium' ? 1_000_000 : 0
  if (p.sensitivity === 'date_sensitive') {
    const due = Date.parse(`${(p.at ?? '').slice(0, 10)}T00:00:00Z`)
    if (Number.isFinite(due)) {
      const daysAhead = Math.max(0, Math.ceil((due - now) / 86_400_000))
      score += Math.max(0, 100_000 - daysAhead * 1_000)
    }
  }
  if (p.tickers?.length) score += 10_000
  if (p.valueTotal != null) {
    score += Math.min(6, Math.max(0, p.valueTotal)) * 1_000 // 次级 tiebreak（≤6_000）
    if (p.valueTotal >= 6) score += 10_000_000 // 价值池整体压过池外（双门槛第一道）
  }
  return score
}

/** 价值池全序（全站预测组排序）：稳定降序——同分保持 extractPending 既有把握序
 * （事件按置信），作为价值 tiebreak 的自然延续（诚实排序不伪装）。 */
export function sortFeedPredictions(pending: PendingItem[], now = Date.now()): PendingItem[] {
  return pending
    .map((item, i) => ({ item, i, s: feedValueScore(item, now) }))
    .sort((a, b) => b.s - a.s)
    .map((e) => e.item)
}

/** 全站 pending 预测证据集（更新流 W-A）：事件预测（events + graded 无 verdict）
 * 的 evidenceEventIds 并集。
 * 与 个股事件线同口径延伸。 */
export function collectEvidenceIds(stories: Story[]): Set<string> {
  const set = new Set<string>()
  for (const s of stories) {
    // `/api/view/today` 只下发 pending 事件；证据集由端点额外给 `evidenceEventIds`。
    for (const id of s.evidenceEventIds ?? []) set.add(id)
    const f = s.forecast
    if (!f) continue
    for (const e of [...(f.events ?? []), ...(f.graded ?? [])]) {
      if (!e.verdict) for (const id of e.evidenceEventIds ?? []) set.add(id)
    }
  }
  return set
}

export interface FeedAnchor {
  story: Story
  /** 故事/个股锚点（topic→/story/:id；stock→终端规范路径或 /story/:id 兜底） */
  url: string
}

export interface FeedUpdateRow {
  event: Story['events'][number]
  /** 该事件的所有所属故事（同 id 双视图只渲一次，行挂多 chip）——去重后多锚点 */
  anchors: FeedAnchor[]
  /** 任一所属 story.urgency ≥4（AC-5 行级「突发」徽章） */
  breaking: boolean
  /** 事件 id ∈ 全站 pending 证据集：行挂「预测依据」徽章 + 同日段内置顶（W-A） */
  isEvidence: boolean
}

export interface FeedUpdateDay {
  key: 'today' | 'yesterday'
  label: string
  rows: FeedUpdateRow[]
}

/** 近 48h 跨专题更新流：按事件 id 去重（同 id 双视图只渲一次、行挂多 chip）；
 * 窗口 [now-48h, now]——未来日期事件（日历注入预告，实测存在 10/11 月日期）不进「动态」；
 * 按本地日分段：今日 / 昨日（48h 窗口内早于昨日的余数并入昨日段）；
 * 段内 W-A 二元置顶：证据集成员段内置顶、组内时间倒序；其余时间倒序。不跨日段翻页。
 * 不可解析日期事件丢弃；渲染硬顶（≤200 行）由页面承担。 */
export function collectFeedUpdates(stories: Story[], evidenceIds: Set<string>, now = Date.now()): FeedUpdateDay[] {
  const byId = new Map<string, FeedUpdateRow>()
  for (const s of stories) {
    for (const ev of s.events ?? []) {
      if (!ev.id || !ev.date || Number.isNaN(+new Date(ev.date))) continue
      const t = +new Date(ev.date)
      if (t > now || t < now - FEED_WINDOW_MS) continue
      const row = byId.get(ev.id)
      if (row) {
        row.anchors.push({ story: s, url: storyUrlOf(s) })
        if (!row.breaking && s.urgency >= 4) row.breaking = true
      } else {
        byId.set(ev.id, {
          event: ev,
          anchors: [{ story: s, url: storyUrlOf(s) }],
          breaking: s.urgency >= 4,
          isEvidence: evidenceIds.has(ev.id),
        })
      }
    }
  }
  return groupFeedRows(byId.values(), now)
}

/** 事件 id 去重 → 本地日分段（今日/昨日）→ 段内 W-A 二元置顶（证据在前、组内时间倒序）。
 * **单一实现**：`collectFeedUpdates`（旧：扫列表 events）与 `collectFeedUpdatesFromApi`
 * （b 起：吃 `/api/feed` 的服务端行）共用，口径不可能漂移。 */
function groupFeedRows(rows: Iterable<FeedUpdateRow>, now: number): FeedUpdateDay[] {
  const todayStr = todayLocal(new Date(now))
  const yesterdayStr = todayLocal(new Date(now - 86_400_000))
  const desc = (a: FeedUpdateRow, b: FeedUpdateRow) => +new Date(b.event.date) - +new Date(a.event.date)
  const groups: FeedUpdateDay[] = [
    { key: 'today', label: '今日', rows: [] },
    { key: 'yesterday', label: '昨日', rows: [] },
  ]
  for (const row of rows) {
    const day = feedLocalDay(row.event.date)
    const g = day === todayStr ? groups[0] : day === yesterdayStr ? groups[1] : groups[1] // 48h 窗口内的更早日期并入昨日段
    g.rows.push(row)
  }
  for (const g of groups) {
    g.rows.sort((a, b) => (b.isEvidence ? 1 : 0) - (a.isEvidence ? 1 : 0) || desc(a, b))
  }
  return groups.filter((g) => g.rows.length > 0)
}

// ── ★ -b：更新流改走服务端 `GET /api/feed` ─────────────────────
// 为什么必须换源：`/api/state` 的列表**不再下发 `stories[].events`**⇒
// `collectFeedUpdates` 扫全站 events 的实现会恒返回空 ⇒ `/today` 组③ 变成假陈述
// 「近 48 小时暂无新动态」。服务端口（a， 收）语义与本地口径**同源**
// window `[now-48h, now]` 双闭（排除未来日期）、按事件 id 去重、一行挂多 anchors、
// breaking = max(urgency) ≥ 4、排序 `date DESC, id DESC`。
// ⇒ 客户端只保留服务端**没有**的两件事：
// ① `isEvidence` 置顶（证据集来自 `/api/state` 的 `forecast.*evidenceEventIds`，
// `collectEvidenceIds`——不依赖 events，故留在客户端；与 (c) 第 2 条同口径）
// ② **日分段**（`feedLocalDay` 是**浏览器本地时区**口径；服务端没有请求方时区上下文
// 上移即改变已修好的行为，与 (c) 第 3 条同口径）。
export interface FeedApiAnchor {
  storyId: string
  title: string
  kind?: string
  tickers?: string[]
  urgency?: number
  category?: string
  url?: string
}

export interface FeedApiItem {
  event: Story['events'][number]
  anchors?: FeedApiAnchor[]
  breaking?: boolean
}

/** 服务端 `FeedApiItem[]` → 页面行（`FeedUpdateRow[]`）。**不做**窗口/去重判断的"再实现"：
 * 服务端已做；此处的守卫只是双保险（同一判据，不是第二套口径）。 */
export function collectFeedUpdatesFromApi(
  items: FeedApiItem[],
  evidenceIds: Set<string>,
  now = Date.now(),
): FeedUpdateDay[] {
  const byId = new Map<string, FeedUpdateRow>()
  for (const it of items) {
    const ev = it?.event
    if (!ev?.id || !ev.date || Number.isNaN(+new Date(ev.date))) continue
    const t = +new Date(ev.date)
    if (t > now || t < now - FEED_WINDOW_MS) continue
    const anchors: FeedAnchor[] = (it.anchors ?? []).map((a) => {
      // 行只渲染 title/url 与 story.urgency（见 TodayPage 的 FeedRow）；这里按服务端给的
      // anchors 字段构造**仅供渲染**的最小 Story 视图（不虚构未下发的字段）。
      const story = {
        id: a.storyId,
        title: a.title,
        kind: a.kind === 'stock' ? 'stock' : 'topic',
        tickers: a.tickers ?? [],
        urgency: a.urgency ?? 0,
        tags: [],
        events: [],
      } as unknown as Story
      return { story, url: a.url ?? storyUrlOf(story) }
    })
    const row: FeedUpdateRow = {
      event: ev,
      anchors,
      breaking: it.breaking ?? anchors.some((a) => (a.story.urgency ?? 0) >= 4),
      isEvidence: evidenceIds.has(ev.id),
    }
    if (!byId.has(ev.id)) byId.set(ev.id, row)
  }
  return groupFeedRows(byId.values(), now)
}
