/**
 * 事件 × 现货图——**只给 `commodity-SPOT-*` 专题**。
 *
 * 图 = 现货日频收盘折线（`GET /api/spot/daily?refs=SPOT-XX`，与侧栏「现货行情」同一个
 * 只读端点，ref 由 story id 推得）+ 站内事件日期的散点（散点 y = 该事件日当天或之前
 * 最近一根收盘）。手写 SVG、零图表库、~200px 高。
 *
 * 硬约束：
 * · 非商品专题 / 端点无 bars / 请求失败 ⇒ **整块不渲染**（不留空框、不留占位）；
 * · 不复制侧栏「现货行情」大块（那里是现货报价表 + 本品种最新收盘；这里是
 * 时间轴上的收盘走势与事件分布，二者不重叠）；
 * · 统计口径写进 DOM：bars 数、散点数、抽样与否、数据来源与「日期对齐最近前收盘」
 * 的口径都可见（DS-P3），不依赖 hover。
 * · 散点默认只画**关键事件（major）**；窗口内 major 少于 3 条时退回全部事件
 * （超过 60 条按等距抽样并在图注写明「抽样」——不假装画了全部）。 */
import { useEffect, useMemo, useState } from 'react'
import type { Story } from '@/types/news'
import { fmtDate } from '@/modules/present/lib/dates'

interface SpotBar {
  date: string
  close: number
}

const W = 800
const H = 200
const PAD = { l: 52, r: 12, t: 12, b: 26 }
const PLOT_W = W - PAD.l - PAD.r
const PLOT_H = H - PAD.t - PAD.b
/** 折线最多保留的交易日数（再长也只画最近这么多，图注写明窗口） */
const MAX_BARS = 240
/** 散点上限（超过则等距抽样，图注写明） */
const MAX_DOTS = 60

function dayMs(d: string): number {
  const t = +new Date(`${d}T00:00:00Z`)
  return Number.isFinite(t) ? t : NaN
}

/** 事件日当天或之前最近一根 bar 的下标（无则 -1）。bars 按日期升序。 */
function barIndexAtOrBefore(bars: SpotBar[], day: string): number {
  const target = dayMs(day)
  if (!Number.isFinite(target)) return -1
  let lo = 0
  let hi = bars.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (dayMs(bars[mid].date) <= target) { hit = mid; lo = mid + 1 } else { hi = mid - 1 }
  }
  return hit
}

function fmtAxis(v: number): string {
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
}

export default function EventPriceChart({ story, className }: { story: Story; className?: string }) {
  const ref = story.id.startsWith('commodity-SPOT-') ? story.id.slice('commodity-'.length) : null
  const [bars, setBars] = useState<SpotBar[] | null>(null)

  useEffect(() => {
    if (!ref) return
    let stop = false
    setBars(null)
    fetch(`/api/spot/daily?refs=${encodeURIComponent(ref)}`)
      .then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
      .then((d: { daily?: Record<string, { bars?: { date?: unknown; price?: unknown }[] }> }) => {
        if (stop) return
        const raw = d?.daily?.[ref]?.bars
        const map = new Map<string, number>()
        if (Array.isArray(raw)) {
          for (const b of raw) {
            const date = String(b?.date ?? '').slice(0, 10)
            const close = Number(b?.price)
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || close <= 0) continue
            map.set(date, close)
          }
        }
        const sorted = [...map.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .slice(-MAX_BARS)
          .map(([date, close]) => ({ date, close }))
        setBars(sorted)
      })
      .catch(() => { if (!stop) setBars([]) })
    return () => { stop = true }
  }, [ref])

  const scatter = useMemo(() => {
    if (!bars || bars.length < 2) return { dots: [], mode: 'none' as const, pool: 0, sampled: false }
    const first = bars[0].date
    const last = bars[bars.length - 1].date
    const inWindow = story.events.filter((ev) => {
      const d = fmtDate(ev.date)
      return Boolean(d) && d >= first && d <= last
    })
    const majors = inWindow.filter((ev) => ev.major)
    // 窗口内关键事件太少时，退回全部事件（否则图上只有 1–2 个点，读不出"事件与价格的关系"）
    const majorMode = majors.length >= 3
    const pool = majorMode ? majors : inWindow
    const step = pool.length > MAX_DOTS ? Math.ceil(pool.length / MAX_DOTS) : 1
    const picked = step > 1 ? pool.filter((_, i) => i % step === 0) : pool
    const dots = picked.flatMap((ev) => {
      const d = fmtDate(ev.date)
      const idx = barIndexAtOrBefore(bars, d)
      if (idx < 0) return []
      return [{ ev, date: d, close: bars[idx].close }]
    })
    return { dots, mode: majorMode ? 'major' as const : 'all' as const, pool: pool.length, sampled: step > 1 }
  }, [bars, story.events])

  // 非商品专题 / 无数据 / 失败：整块不渲染（含加载中——避免空框与布局抖动）
  if (!ref || !bars || bars.length < 2 || scatter.dots.length === 0) return null

  const closes = bars.map((b) => b.close)
  const min = Math.min(...closes)
  const max = Math.max(...closes)
  const span = max - min
  const pad = span > 0 ? span * 0.08 : Math.max(Math.abs(max) * 0.01, 1)
  const lo = min - pad
  const hi = max + pad
  const t0 = dayMs(bars[0].date)
  const t1 = dayMs(bars[bars.length - 1].date)
  const xOf = (ms: number) => (t1 === t0 ? PAD.l + PLOT_W / 2 : PAD.l + ((ms - t0) / (t1 - t0)) * PLOT_W)
  const yOf = (price: number) => PAD.t + (1 - (price - lo) / (hi - lo)) * PLOT_H
  const line = bars.map((b) => `${xOf(dayMs(b.date)).toFixed(1)},${yOf(b.close).toFixed(1)}`).join(' ')
  const midTick = (hi + lo) / 2
  const dotLabel = scatter.mode === 'major' ? '关键事件' : '事件'
  const aria = `${story.title} 现货收盘与事件日期散点：${bars.length} 个交易日、${scatter.dots.length} 个${dotLabel}${scatter.sampled ? '（抽样）' : ''}`

  return (
    <figure
      data-chart="event-spot"
      data-chart-bars={bars.length}
      data-chart-events={scatter.dots.length}
      className={className ?? 'mt-4 overflow-hidden rounded-none border border-rule bg-paper2/40 p-3'}
    >
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-[11px] font-bold uppercase tracking-widest text-ink2">事件 × 现货</span>
        <span className="text-[11px] text-ink2">
          {ref} 收盘 · {bars.length} 个交易日 · {dotLabel} {scatter.dots.length} 个
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-2 block w-full"
        role="img"
        aria-label={aria}
      >
        <title>{aria}</title>
        {/* 网格与纵轴刻度（三档：hi / mid / lo；金额按千分位、不造小数位） */}
        <g className="text-rule">
          {[hi, midTick, lo].map((v, i) => (
            <line
              key={`g-${i}`}
              x1={PAD.l} x2={W - PAD.r} y1={yOf(v)} y2={yOf(v)}
              stroke="currentColor" strokeWidth="1" strokeDasharray="2 3"
            />
          ))}
        </g>
        <g className="text-ink2" fontSize={9}>
          {[hi, midTick, lo].map((v, i) => (
            <text key={`t-${i}`} x={PAD.l - 4} y={yOf(v) + 3} textAnchor="end" fill="currentColor">
              {fmtAxis(v)}
            </text>
          ))}
          <text x={PAD.l} y={H - 8} fill="currentColor">{bars[0].date}</text>
          <text x={W - PAD.r} y={H - 8} textAnchor="end" fill="currentColor">{bars[bars.length - 1].date}</text>
        </g>
        {/* 现货收盘折线 */}
        <g className="text-blue">
          <polyline fill="none" stroke="currentColor" strokeWidth="1.6" points={line} />
        </g>
        {/* 事件日期散点（y = 当天或之前最近收盘） */}
        <g className="text-up">
          {scatter.dots.map(({ ev, date, close }) => (
            <circle
              key={ev.id}
              cx={xOf(dayMs(date))}
              cy={yOf(close)}
              r={2.6}
              fill="currentColor"
              fillOpacity={0.85}
            >
              <title>{`${date} · ${ev.title}`}</title>
            </circle>
          ))}
        </g>
      </svg>
      <p data-unit="chart-source" className="mt-1 text-[11px] leading-4 text-ink2">
        数据来源：/api/spot/daily（现货日频收盘，{bars.length} 个交易日，最近窗口
        {bars.length >= MAX_BARS ? ` ≤${MAX_BARS} 根` : ''}）；散点=站内事件账里的
        {dotLabel}{scatter.pool > scatter.dots.length ? `（${scatter.dots.length}/${scatter.pool} 抽样）` : ''}，
        日期对齐到当天或之前最近一根收盘。纵轴=现货报价（数据源单位），横轴=日期。非投资建议。
      </p>
    </figure>
  )
}
