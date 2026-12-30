import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateCNShort } from '@/modules/present/lib/dates'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 词表单一出处：宏观模式不再出现「预测命中率」；旧词回潮由 拦。
import { MACRO_CALENDAR_COPY, pick } from '../../../../../server/modules/present/product-copy.mjs'

/** /api/macro/calendar 单项（服务端 macro-calendar.mjs 输出形状）。 */
type MacroEvent = {
  date: string
  title: string
  type: 'fomc' | 'cpi' | 'opec' | 'expiry' | 'earnings'
  note?: string
  ticker?: string
  source?: string
}

const TYPE_LABELS: Record<MacroEvent['type'], string> = {
  fomc: '美联储',
  cpi: 'CPI',
  opec: 'OPEC+',
  expiry: '交割日',
  earnings: '财报',
}

/** 窗口切换：7 天 / 30 天 chips（/api/macro/calendar?days= 服务端钳制 1–30）。 */
const WINDOWS = [
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
] as const
type WindowDays = (typeof WINDOWS)[number]['days']

/** 未来 N 天日期列（本地时区历日）。 */
function localDays(n: number): { date: string; label: string; weekday: string; isToday: boolean }[] {
  const out = []
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const now = new Date()
  for (let i = 0; i < n; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i)
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    out.push({
      date,
      label: fmtDateCNShort(date),
      weekday: weekdays[d.getDay()],
      isToday: i === 0,
    })
  }
  return out
}

/** 事件日期距今天数（本地历日差）：0=今天，1=明天。 */
function daysUntil(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number)
  const target = new Date(y, m - 1, d)
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - today.getTime()) / 86400000)
}

const countdownLabel = (n: number) => (n <= 0 ? '今天' : n === 1 ? '明天' : `${n} 天后`)

/**
 * 临近日程：/api/macro/calendar（游客可读；60s 轮询）。
 * 布局：7/30 天窗口 chips（URL query macroDays 持久化）；有日程的日期列横向滚动；
 * 窗口内没有日程时压成一行（含最近一项的日期），不重复空态句。
 * 首次请求返回前显示加载态，失败明确说明，绝不把未知当「暂无」。
 */
export default function MacroCalendarStrip() {
  const [searchParams, setSearchParams] = useSearchParams()
  const windowDays: WindowDays = Number(searchParams.get('macroDays')) === 30 ? 30 : 7
  const setWindow = (d: WindowDays) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (d === 30) next.set('macroDays', '30')
      else next.delete('macroDays')
      return next
    })
  }

  const [events, setEvents] = useState<MacroEvent[]>([])
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let stop = false
    const load = async () => {
      try {
        // 恒拉 30 天上限窗（服务端钳制 days≤30）：窗口切换零等待 + 最近一项有 30 天视野。
        const r = await fetch('/api/macro/calendar?days=30', { cache: 'no-store' })
        const d = await r.json().catch(() => null)
        if (stop) return
        if (r.ok && Array.isArray(d?.events)) {
          setEvents(d.events)
          setFailed(false)
        } else {
          setFailed(true)
        }
      } catch {
        if (!stop) setFailed(true)
      } finally {
        if (!stop) setLoaded(true)
      }
    }
    void load()
    const timer = setInterval(load, 60_000)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [])

  const days = useMemo(() => localDays(windowDays), [windowDays])
  const byDate = useMemo(() => {
    const m = new Map<string, MacroEvent[]>()
    const lo = days[0]?.date
    const hi = days[days.length - 1]?.date
    for (const e of events) {
      if (!lo || !hi || e.date < lo || e.date > hi) continue // 窗口边界修剪
      const list = m.get(e.date) ?? []
      list.push(e)
      m.set(e.date, list)
    }
    return m
  }, [events, days])

  // 最近一项（30 天视野，与当前窗口无关）：用于窗口内无日程时的一行提示。
  const nextEvent = useMemo(() => {
    const today = days[0]?.date ?? ''
    const upcoming = events.filter((e) => e.date >= today).sort((a, b) => a.date.localeCompare(b.date))
    return upcoming[0] ?? null
  }, [events, days])

  // 只渲染有日程的日期列；相邻缺口以「…」标记合并（不铺满 N 格）。
  const eventDays = useMemo(
    () => days.map((d, idx) => ({ d, idx, evs: byDate.get(d.date) ?? [] })).filter((x) => x.evs.length > 0),
    [days, byDate],
  )

  // 窗口内没有任何日程 —— 压成一行（带最近一项的日期），不再重复两句空态。
  const emptyLine = nextEvent
    ? `未来 ${windowDays} 天暂无日程 · 下一项：${nextEvent.title}（${fmtDateCNShort(nextEvent.date)}，${countdownLabel(daysUntil(nextEvent.date))}）`
    : windowDays === 30
      ? '未来 30 天暂无已公布的日程。'
      : '未来 7 天暂无已公布的日程。'

  return (
    <section className="border border-rule bg-paper2/30" aria-label="临近日程">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-3 py-1.5">
        <h2 className="whitespace-nowrap font-serif text-[18px] font-bold text-ink">临近日程</h2>
        <div className="flex gap-1" role="group" aria-label="日程窗口切换">
          {WINDOWS.map((w) => (
            <button
              key={w.days}
              type="button"
              aria-pressed={windowDays === w.days}
              onClick={() => setWindow(w.days)}
              className={cn(
                'min-h-11 whitespace-nowrap border px-3 text-[13px] transition',
                windowDays === w.days
                  ? 'border-brass bg-brass/20 font-semibold text-ink'
                  : 'border-rule text-ink2 hover:text-ink',
              )}
            >
              {w.label}
            </button>
          ))}
        </div>
        <span
          className="w-full text-[12px] leading-5 text-ink2 sm:ml-auto sm:w-auto sm:shrink-0"
          title={pick(MACRO_CALENDAR_COPY.stripTitle, MACRO_MODE)}
        >
          {pick(MACRO_CALENDAR_COPY.strip, MACRO_MODE).replace(/^临近日程\s*·\s*/, '')}
        </span>
      </div>

      {!loaded ? (
        <p className="px-3 py-3 text-[13px] leading-5 text-ink2" role="status">
          正在读取日程…
        </p>
      ) : failed && eventDays.length === 0 ? (
        <p className="px-3 py-3 text-[13px] leading-5 text-ink2">日程暂时不可用，稍后会自动重试。</p>
      ) : eventDays.length > 0 ? (
        <div
          className="flex overflow-x-auto"
          role="list"
          aria-label={`未来 ${windowDays} 天日程`}
        >
          {eventDays.flatMap((x, i) => {
            const prev = eventDays[i - 1]
            const gap = prev && x.idx - prev.idx > 1
            const { d } = x
            const nodes = []
            if (gap) {
              nodes.push(
                <div
                  key={`gap-${d.date}`}
                  role="listitem"
                  aria-label={`${prev!.d.label} 至 ${d.label} 无日程`}
                  className="flex min-w-[32px] items-center justify-center self-stretch border-r border-rule px-1 text-[13px] text-ink2"
                >
                  …
                </div>,
              )
            }
            nodes.push(
              <div
                key={d.date}
                role="listitem"
                className={cn(
                  'min-w-[132px] flex-1 border-r border-rule px-2.5 py-2 last:border-r-0',
                  d.isToday && 'bg-paper',
                )}
              >
                <div
                  className={cn(
                    'flex items-baseline gap-1 whitespace-nowrap text-[13px]',
                    d.isToday ? 'font-semibold text-ink' : 'text-ink2',
                  )}
                >
                  <span className="tabular-nums">{d.label}</span>
                  <span className={cn(d.isToday && 'text-brass')}>{d.weekday}</span>
                </div>
                <ul className="mt-1 space-y-1">
                  {x.evs.map((e, j) => (
                    <li
                      key={`${e.date}-${e.type}-${j}`}
                      className="flex items-start gap-1"
                      title={[e.title, e.note, e.ticker, e.source].filter(Boolean).join(' · ')}
                    >
                      <span className="mt-px shrink-0 border border-rule px-1 text-[12px] leading-5 text-ink2">
                        {TYPE_LABELS[e.type]}
                      </span>
                      <span className="min-w-0 break-words text-[13px] leading-5 text-ink">{e.title}</span>
                    </li>
                  ))}
                </ul>
              </div>,
            )
            return nodes
          })}
        </div>
      ) : (
        <p className="px-3 py-2.5 text-[13px] leading-5 text-ink2">{emptyLine}</p>
      )}

      {failed && loaded && eventDays.length > 0 ? (
        <p className="border-t border-rule px-3 py-1.5 text-[12px] leading-5 text-ink2">
          日程刷新暂时失败，显示的是上次结果，稍后会自动重试。
        </p>
      ) : null}
    </section>
  )
}
