/**
 * 专题证据页（story/:id）的纯函数层。
 *
 * 目标：五段式证据头（发生了什么 / 为什么现在 / 接下来看什么 / 相关标的 / 账本战绩）
 * **零 LLM、零新请求、零新数据**——一切都从 `/api/view/story/:id` 已下发的
 * `story.events` / `story.forecast` / `story.record` 现算。这里不造任何"看起来像统计"
 * 的读数：样本不足就说不样本不足，信源查不到就单独计数、不并进三档。
 *
 * 口径纪律（与页面其它块同源）：
 * · 日期一律走 `fmtDate`（YYYY-MM-DD 单点），月份键 = `fmtDate(date).slice(0,7)`
 * —— 与 Timeline 的按月分组逐字同源，避免「本月」在时间线里是 10 月、在证据头里是 9 月。
 * · 事件账只读 `record.event`（hit/miss/partial/unverifiable/pending），n = hit + miss
 * （与全站命中率口径一致：partial/unverifiable 不进分母）。 */
import type { ForecastEvent, ForecastRecord, NewsEvent, Story, StoryForecast } from '@/types/news'
import { formatInterval, getSource, refreshSecondsFor } from '@/data/mockData'
import { isDataInjectSource } from '@/modules/present/components/chips'
import { fmtDate } from '@/modules/present/lib/dates'
import { todayLocal } from '@/modules/present/lib/utils'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'

const DAY_MS = 86_400_000

/** 摘要首句：中文句号/问号/叹号、英文句末标点（后接空白或串尾）或换行处截断。
 * 不臆造标点：原句自带什么就保留什么；超长（> maxLen）才截断并加省略号。 */
export function firstSentence(text: string | undefined | null, maxLen = 180): string {
  const s = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const m = /[。！？!?]|\.(?=\s|$)|\n/.exec(s)
  const cut = m ? m.index + 1 : s.length
  let out = s.slice(0, cut).trim()
  if (out.length > maxLen) out = `${out.slice(0, maxLen).trimEnd()}…`
  return out
}

/** 事件时间戳（不可解析 = NaN，调用方过滤）。 */
export function eventTs(ev: NewsEvent): number {
  return +new Date(ev.date)
}

/** 「发生了什么」的事件选择：**最新 major（无则最新）**。
 * 「最新」只看**已发生**的事件（日期 ≤ 现在）——时间线里可能有未来日历事件
 * （如「财报日（预计 10-27）」），把它当「已发生」是事实错误。
 * 全部事件都在未来（罕见）时才回落到「日期最新的一条」。 */
export function headlineEvent(events: NewsEvent[], now = Date.now()): { event: NewsEvent | null; kind: 'major' | 'latest' | null } {
  const valid = events.filter((ev) => Number.isFinite(eventTs(ev)))
  if (!valid.length) return { event: null, kind: null }
  const past = valid.filter((ev) => eventTs(ev) <= now)
  const pool = past.length ? past : valid
  const newestFirst = [...pool].sort((a, b) => eventTs(b) - eventTs(a))
  const major = newestFirst.find((ev) => ev.major)
  if (major) return { event: major, kind: 'major' }
  return { event: newestFirst[0] ?? null, kind: 'latest' }
}

export interface EventDensity {
  /** 最新**已发生**事件的日期（YYYY-MM-DD） */
  latestDate: string | null
  /** 本月（本地历月）已发生事件数 */
  thisMonth: number
  /** 近 30 天（滚动窗口，≤ 现在）已发生事件数 */
  last30: number
  /** 本月在近 12 个自然月中的排名（1 = 最高）；本月 0 条或月份样本 < 2 时为 null */
  rank12: number | null
  /** 近 12 个自然月里有事件的月份数（含本月） */
  monthsWithEvents: number
  /** 密度提示（可选、只在本月有数且可比时给；文案如实写「近 12 个月」） */
  hint: string | null
  /** 本次计算基于的事件窗口（大库裁剪时 < 总数） */
  basedOn: number
  basedOnTotal: number | null
  truncated: boolean
}

/** 月份键：与 Timeline 的按月分组同源（fmtDate 的 YYYY-MM）。 */
export function monthKeyOf(raw: string, fallbackMonthStart?: Date): string {
  const d = fmtDate(raw)
  if (d) return d.slice(0, 7)
  if (fallbackMonthStart) return todayLocal(fallbackMonthStart).slice(0, 7)
  return ''
}

/** 近 N 个自然月的起点（本地历月，按今天的月份往回数）。 */
function monthStarts(now: number, count: number): Date[] {
  const base = new Date(now)
  const out: Date[] = []
  for (let i = 0; i < count; i += 1) {
    const d = new Date(base.getFullYear(), base.getMonth() - i, 1)
    out.push(d)
  }
  return out
}

export function eventDensity(
  events: NewsEvent[],
  opts: { now?: number; total?: number | null; truncated?: boolean } = {},
): EventDensity {
  const now = opts.now ?? Date.now()
  const valid = events.filter((ev) => Number.isFinite(eventTs(ev)))
  const past = valid.filter((ev) => eventTs(ev) <= now)
  const latest = past.length ? [...past].sort((a, b) => eventTs(b) - eventTs(a))[0] : null
  const currentMonth = todayLocal(new Date(now)).slice(0, 7)

  const months = monthStarts(now, 12).map((d) => ({ key: todayLocal(d).slice(0, 7), count: 0 }))
  const byKey = new Map(months.map((m) => [m.key, m]))
  for (const ev of past) {
    const key = monthKeyOf(ev.date)
    const bucket = byKey.get(key)
    if (bucket) bucket.count += 1
  }
  const current = byKey.get(currentMonth)?.count ?? 0
  const monthsWithEvents = months.filter((m) => m.count > 0).length
  // 排名：近 12 个自然月里，比本月高的月份数 + 1。本月 0 条时排名没有解释力，不给。
  const rank12 = current > 0 && monthsWithEvents >= 2
    ? 1 + months.filter((m) => m.key !== currentMonth && m.count > current).length
    : null
  const hint = rank12 == null
    ? null
    : rank12 === 1
      ? `本月 ${current} 条，近 12 个月最高`
      : `本月 ${current} 条，近 12 个月第 ${rank12} 高`

  const last30 = past.filter((ev) => eventTs(ev) >= now - 30 * DAY_MS).length

  return {
    latestDate: latest ? fmtDate(latest.date) : null,
    thisMonth: current,
    last30,
    rank12,
    monthsWithEvents,
    hint,
    basedOn: events.length,
    basedOnTotal: opts.total ?? null,
    truncated: Boolean(opts.truncated),
  }
}

/** 「接下来看什么」：预测里**尚无 verdict** 的条目，按预计日期升序取最近 N 条。
 * 不动 `forecast.graded`（那是已复盘归档），也不把已到期未裁决的行藏起来——
 * pending 的定义就是「还没有 verdict」，到期未裁决仍是待验证。 */
export function pendingForecasts(forecast: StoryForecast | undefined | null, limit = 3): ForecastEvent[] {
  const pending = (forecast?.events ?? []).filter((e) => !e.verdict)
  return [...pending]
    .sort((a, b) => {
      const ta = +new Date(a.date)
      const tb = +new Date(b.date)
      const va = Number.isFinite(ta) ? ta : Infinity
      const vb = Number.isFinite(tb) ? tb : Infinity
      if (va !== vb) return va - vb
      const ca = +new Date(a.created ?? '')
      const cb = +new Date(b.created ?? '')
      return (Number.isFinite(ca) ? ca : 0) - (Number.isFinite(cb) ? cb : 0)
    })
    .slice(0, limit)
}

export interface EventLedger {
  hit: number; miss: number; partial: number; unverifiable: number; pending: number
  /** 命中率分母（与全站口径一致 = hit + miss；partial/unverifiable 不进分母） */
  n: number
  /** 命中率 0–100，n=0 时为 null（**不发明 0%**） */
  rate: number | null
  empty: boolean
  sparse: boolean
}

/** 只读事件账（`record.event`）。 */
export function eventLedger(record: ForecastRecord | undefined | null): EventLedger {
  const c = record?.event
  const hit = Number(c?.hit ?? 0)
  const miss = Number(c?.miss ?? 0)
  const partial = Number(c?.partial ?? 0)
  const unverifiable = Number(c?.unverifiable ?? 0)
  const pending = Number(c?.pending ?? 0)
  const n = hit + miss
  return {
    hit, miss, partial, unverifiable, pending, n,
    rate: n > 0 ? Math.round((hit / n) * 100) : null,
    empty: n === 0,
    sparse: n > 0 && n < 5,
  }
}

export interface SourceTierCounts {
  /** 去重后的信源家数（含未评级） */
  total: number
  high: number
  mid: number
  low: number
  /** 不在前端信源注册表里的 id（该源可能已下线/新源尚未 hydrate）——单独计数，不硬塞进三档 */
  unresolved: number
}

/** 信源分层：高 ≥70 / 中 ≥50 / 低 <50（分档阈值来自需求，不来自 tier 名义）。
 * 与信源 chip 同口径地排除供应商/数据注入伪信源（srv-data 不是媒体信源）。 */
export function sourceTierCounts(events: NewsEvent[]): SourceTierCounts {
  const ids = new Set<string>()
  for (const ev of events) for (const id of ev.sourceIds ?? []) ids.add(id)
  let high = 0
  let mid = 0
  let low = 0
  let unresolved = 0
  for (const id of ids) {
    const s = getSource(id)
    if (!s || isDataInjectSource(s)) { if (!s) unresolved += 1; continue }
    if (s.score >= 70) high += 1
    else if (s.score >= 50) mid += 1
    else low += 1
  }
  const total = high + mid + low + unresolved
  return { total, high, mid, low, unresolved }
}

/** 信源分层读数（不含「信源」前缀）：`12 家（高 5 / 中 6 / 低 1）`；无信源 null。
 * 用于 dt 已是「信源」的元信息行，避免同屏出现「信源 信源 12 家」。 */
export function sourceTierSummary(counts: SourceTierCounts): string | null {
  if (!counts.total) return null
  return `${counts.total} 家（高 ${counts.high} / 中 ${counts.mid} / 低 ${counts.low}）`
}

/** 一句话信源口径：`信源 12 家（高 5 / 中 6 / 低 1）`；无信源 `信源 —`。 */
export function sourceSummary(counts: SourceTierCounts): string {
  const body = sourceTierSummary(counts)
  return body ? `信源 ${body}` : '信源 —'
}

/** 更新优先级文案（替换旧「紧急度 3/5」）：保留扫描间隔，标题写明它只决定后台刷新频率。 */
export const REFRESH_PRIORITY_TITLE = '决定后台刷新频率，不代表看涨/看跌'

export function refreshPriorityText(story: Story): string {
  const interval = formatInterval(refreshSecondsFor(story.urgency, storyKindOf(story)))
  return `更新优先级 ${story.urgency}/5 · 每 ${interval}扫描`
}

/** 封面图守卫：只有**像图片 URL** 的地址才渲染封面块。
 * 判据（需求给定）：路径含图片扩展名，或站内 /assets/ 资源。空/坏地址整块不渲染，
 * 不再留 176px 空框 + 24px logo（旧 StoryCover 的占位形态）。 */
export function isLikelyImageUrl(url: string | undefined | null): boolean {
  const u = (url ?? '').trim()
  if (!u) return false
  if (!/^(https?:\/\/|\/)/i.test(u)) return false
  return /\.(png|jpe?g|webp|avif|gif)(?:[?#]|$)/i.test(u) || /\/assets\//i.test(u)
}
