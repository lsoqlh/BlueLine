import type { ForecastEvent, NewsEvent } from '@/types/news'
import { hasCorrection } from './correction.ts'

const DAY = 86_400_000
export function isoDay(time: number) {
  return new Date(time).toISOString().slice(0, 10)
}

/** Keep the written calendar day even when an event's ISO timestamp carries an offset. */
export function dayMillis(raw?: string) {
  const day = raw?.slice(0, 10)
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN
  const time = Date.parse(day + 'T00:00:00Z')
  return Number.isFinite(time) && isoDay(time) === day ? time : NaN
}

/** Mirrors forecastWindowEnd in the grader. An observation has no fixed due date. */
export function forecastDeadline(event: ForecastEvent): string | null {
  const time = dayMillis(event.date)
  if (!Number.isFinite(time) || event.dateSensitivity === 'date_insensitive') return null
  if (event.datePrecision === 'week') return isoDay(time + 6 * DAY)
  if (event.datePrecision === 'month') {
    const date = new Date(time)
    date.setUTCMonth(date.getUTCMonth() + 1, 0)
    return isoDay(+date)
  }
  return isoDay(time)
}

export function periodOfForecast(event: ForecastEvent) {
  if (event.dateSensitivity === 'date_insensitive') return '持续观察，无固定到期日'
  const end = forecastDeadline(event)
  if (!end) return '日期未记录'
  if (event.datePrecision === 'week') return event.date.slice(0, 10) + ' 至 ' + end
  if (event.datePrecision === 'month') return end.slice(0, 7) + '-01 至 ' + end
  return end
}

export function forecastStatus(event: ForecastEvent, today: string) {
  if (event.predType === 'calendar') return '已确认日程'
  if (event.verdict) return ({ hit: '命中', partial: '部分命中', miss: '未命中', unverifiable: '无法验证' })[event.verdict.status]
  const end = forecastDeadline(event)
  return end && end < today ? '已到期，待验证' : '待验证'
}

export function eventTimeMs(ev: NewsEvent) {
  const day = dayMillis(ev.date)
  if (Number.isFinite(day)) return day
  if (/^\d{4}-\d{2}-\d{2}/.test(ev.date)) return NaN
  const time = Date.parse(ev.date)
  return Math.floor(time / DAY) * DAY
}

export interface Period { start: number; end: number }

/** Whole-day half-open intervals. At most one button per day, including single-day stories. */
export function historyPeriods(
  events: NewsEvent[],
  forecasts: ForecastEvent[],
  limit: number,
  sources: (event: NewsEvent) => { linked: boolean; official: boolean },
) {
  const dates = events.map(eventTimeMs).filter(Number.isFinite)
  if (!dates.length) return []
  const first = Math.min(...dates)
  const days = 1 + (Math.max(...dates) - first) / DAY
  const count = Math.min(days, Math.max(1, Math.floor(limit)))
  const boundary = (index: number) => first + Math.ceil(index * days / count) * DAY
  const periods = Array.from({ length: count }, (_, index) => ({
    start: boundary(index), end: boundary(index + 1),
    count: 0, majors: 0, corrections: 0, linked: 0, official: 0, due: 0,
  }))
  const at = (time: number) => periods[Math.floor((time - first) / DAY * count / days)]
  for (const event of events) {
    const period = at(eventTimeMs(event))
    if (!period) continue
    period.count++
    if (event.major) period.majors++
    if (hasCorrection(event)) period.corrections++
    const source = sources(event)
    if (source.linked) period.linked++
    if (source.official) period.official++
  }
  for (const forecast of forecasts) {
    if (forecast.predType === 'calendar') continue
    const due = forecastDeadline(forecast)
    const period = due && at(dayMillis(due))
    if (period) period.due++
  }
  return periods
}
