import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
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

/**
 * 窗口切换（trader 可发现性）：7 天 / 30 天 chips。
 * 契约：/api/macro/calendar?days= 服务端钳制 1-30（index.mjs Math.min(30, …)），
 * 90 天窗口契约不支持（窗口恒从今天起算、无 from 参数）——本组件按 30 天上限实现，
 * 90 天档待服务端放宽 days 钳制后补（后端岗），前端零阻塞。
 * 前端恒拉 days=30（额定限流 60/分，60s 轮询 + 切页首拉足够）：窗口切换零等待，
 * 且「下一事件」常驻行能在 7 天默认窗下提前看到 09-11 CPI / 09-16 FOMC。 */

const WINDOWS = [
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
] as const
type WindowDays = (typeof WINDOWS)[number]['days']

/** 未来 N 天日期列（本地时区历日：MM/DD + 周几 + 是否今天）。 */
function localDays(n: number): { date: string; label: string; weekday: string; isToday: boolean }[] {
  const out = []
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const now = new Date()
  for (let i = 0; i < n; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i)
    out.push({
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      label: `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`,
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
 * 宏观日历条：
 * 数据：GET /api/macro/calendar?days=30（游客可读；FOMC 公开源 24h 探测 +
 * 种子表、矿商财报日读 events 表日历事实）。60s 轮询。
 * 日历事实纪律：与预测账本 pred_type='calendar' 同口径——只展示、不参与命中率
 * 裁决，条头明示「日历事实 · 不参与预测命中率」。
 * 布局：7/30 天窗口 chips（URL query macroDays 持久化）；
 * 「下一事件」常驻行（7 天默认窗看不到 09-11 CPI/09-16 FOMC 的可发现性修复）；
 * 无事件日不再铺满 N 格——只渲染有事件的日期列，非连续日期之间以「…」间隔
 * 标记合并（title 注明日期范围）；窗口内零事件给一行诚实空态。
 * 375px 横向滚动不破布局（既有行为保留）。 */
export default function MacroCalendarStrip() {
  // 窗口 chips 走 URL query 持久化（与 markets 页 exchange 过滤同款范式；
  // 7 天 = 默认，不带 query 参数）。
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

  useEffect(() => {
    let stop = false
    const load = async () => {
      try {
        // 恒拉 30 天上限窗（服务端钳制 days≤30）：窗口切换零等待 +「下一事件」
        // 行有 30 天视野。按本地日期过滤窗口外事件（边界修剪在渲染层做，见 byDate）。
        const r = await fetch('/api/macro/calendar?days=30', { cache: 'no-store' })
        const d = await r.json().catch(() => null)
        if (stop) return
        if (r.ok && Array.isArray(d?.events)) {
          setEvents(d.events)
          setFailed(false)
        } else if (!r.ok) {
          setFailed(true)
        }
      } catch {
        if (!stop) setFailed(true)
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

  // 下一事件常驻行：全部已拉取事件（30 天视野，与当前窗口 chips 无关）里最近的未来一条。
  const nextEvent = useMemo(() => {
    const today = days[0]?.date ?? ''
    const upcoming = events.filter((e) => e.date >= today).sort((a, b) => a.date.localeCompare(b.date))
    return upcoming[0] ?? null
  }, [events, days])

  // 只渲染有事件的日期列（无事件日合并：不铺满 N 格）；相邻缺口以「…」间隔标记。
  const eventDays = useMemo(
    () => days.map((d, idx) => ({ d, idx, evs: byDate.get(d.date) ?? [] })).filter((x) => x.evs.length > 0),
    [days, byDate],
  )

  return (
    <section className="border border-rule bg-paper2/30">
      {/* 窄屏允许标题行换行，避免「7 天/30 天」与说明文字被挤成逐字折行；
 chips 提高到 44px 触控高度。 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-3 py-1.5">
        <h2 className="whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">宏 观 日 历</h2>
        <div className="flex gap-1" role="group" aria-label="日历窗口切换">
          {WINDOWS.map((w) => (
            <button
              key={w.days}
              type="button"
              aria-pressed={windowDays === w.days}
              onClick={() => setWindow(w.days)}
              title={`显示未来 ${w.days} 天宏观日历`}
              className={cn(
                'min-h-11 whitespace-nowrap border px-2 text-[11px] transition',
                windowDays === w.days ? 'border-brass bg-brass/20 font-semibold text-ink' : 'border-rule text-ink2 hover:text-ink',
              )}
            >
              {w.label}
            </button>
          ))}
        </div>
        <span className="w-full text-[11px] leading-4 text-ink2 sm:ml-auto sm:w-auto sm:shrink-0" title={pick(MACRO_CALENDAR_COPY.stripTitle, MACRO_MODE)}>
          {pick(MACRO_CALENDAR_COPY.strip, MACRO_MODE)}
        </span>
      </div>
      {!failed && (
        <div className="flex items-center gap-2 border-b border-rule px-3 py-1.5">
          <span className="shrink-0 text-[11px] font-bold tracking-wider text-brass">下一事件</span>
          {nextEvent ? (
            <>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{fmtDateMD(nextEvent.date)}</span>
              <span className="min-w-0 truncate text-[12px] text-ink" title={[nextEvent.title, nextEvent.note, nextEvent.ticker, nextEvent.source].filter(Boolean).join(' · ')}>
                {nextEvent.title}
              </span>
              <span className="ml-auto shrink-0 text-[11px] text-ink2">{countdownLabel(daysUntil(nextEvent.date))}</span>
            </>
          ) : (
            <span className="text-[11px] text-ink2">未来 30 天暂无宏观日历事件</span>
          )}
        </div>
      )}
      {eventDays.length > 0 ? (
        <div className="flex overflow-x-auto" role="list" aria-label={`未来 ${windowDays} 天宏观日历`}>
          {/* UG-05：原先用 <Fragment key>（每个日期组一个）——dev 期
 kimi-plugin-inspect-react 会往具名 Fragment 上注入 code-path 调试属性，
 React 报「Invalid prop code-path supplied to React.Fragment」。改 flatMap
 返回带 key 的元素数组（间隙格与日期格各自 key），语义/布局完全不变，零 Fragment。 */}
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
                  aria-label={`${prev!.d.label} 至 ${d.label} 无宏观日历事件`}
                  title={`${prev!.d.label} ~ ${d.label} 无宏观日历事件（无事件日已合并）`}
                  className="flex min-w-[36px] items-center justify-center self-stretch border-r border-rule px-1 text-[11px] text-ink2"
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
                  'min-w-[104px] flex-1 border-r border-rule px-2 py-1.5 last:border-r-0',
                  d.isToday && 'bg-paper',
                )}
              >
                <div className={cn('flex items-baseline gap-1 whitespace-nowrap text-[11px]', d.isToday ? 'font-semibold text-ink' : 'text-ink2')}>
                  <span className="font-mono tabular-nums">{d.label}</span>
                  <span className={cn(d.isToday && 'text-brass')}>{d.weekday}</span>
                </div>
                <ul className="mt-1 space-y-1">
                  {x.evs.map((e, j) => (
                    <li key={`${e.date}-${e.type}-${j}`} className="flex items-start gap-1" title={[e.title, e.note, e.ticker, e.source].filter(Boolean).join(' · ')}>
                      <span className="mt-px shrink-0 border border-rule px-1 font-mono text-[11px] leading-4 text-ink2">
                        {TYPE_LABELS[e.type]}
                      </span>
                      <span className="min-w-0 truncate text-[11px] text-ink">{e.title}</span>
                    </li>
                  ))}
                </ul>
              </div>,
            )
            return nodes
          })}
        </div>
      ) : (
        <p className="px-3 py-4 text-[11px] text-ink2">
          {failed
            ? '宏观日历暂时不可用，稍后自动重试。'
            : nextEvent
              ? `未来 ${windowDays} 天暂无宏观日历事件——下一事件：${nextEvent.title}（${countdownLabel(daysUntil(nextEvent.date))}）`
              : '未来 30 天暂无已公布的宏观日历日程。'}
        </p>
      )}
      {failed && eventDays.length > 0 && (
        <p className="border-t border-rule px-3 py-1 text-[11px] text-ink2">宏观日历暂时不可用，稍后自动重试。</p>
      )}
    </section>
  )
}
