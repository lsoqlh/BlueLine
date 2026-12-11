import { useEffect, useRef, useState } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue, type PriceDirection } from '@/modules/present/lib/direction'
import { snapshotAsOfLabel, snapshotAsOfTitle } from '@/modules/present/lib/marketAsof'
import type { StockBar, StockSnapshot } from '@/types/news'
import { fmtPrice } from '@/modules/present/components/portfolio/format'
import { withCurrency } from '@/modules/present/lib/exchange'

/**
 * 个股行情面板（仅个股页）：datapro 专业数据集的快照格子 + 90 日走势图。
 * 数据走 /api/stock/snapshot|history 旁路端点 + 组件内 state——不进 Story 对象、
 * 不进 /api/state（高频价格字段会触发 storySignature → 回传循环，见 TickerTape 同模式）。
 * 走势图为手写 SVG（代码库无图表库依赖），涨跌配色与 TickerTape 一致（emerald/rose）。
 * 行情面板恒渲染历史收盘走势图，与预测数据解耦。
 * onSnapshot 把快照回传给 StoryPage（个股头部现价/涨跌 + 侧栏元信息卡市值/PE 用），
 * 数据只此一份 fetch，不重复请求。 */
export default function StockMarketPanel({ symbol, onSnapshot }: {
  symbol: string
  onSnapshot?: (s: StockSnapshot) => void
}) {
  const [snapshot, setSnapshot] = useState<StockSnapshot | null>(null)
  const [bars, setBars] = useState<StockBar[]>([])
  const [loaded, setLoaded] = useState(false)
  // 服务端失败原因（死票治理：已退市/查无此票 vs 已知失败冷却中 vs 暂无行情）
  const [error, setError] = useState<string | null>(null)
  // 回调走 ref：StoryPage 传内联箭头时不能进依赖（每渲染变化会重跑 fetch 循环）
  const onSnapRef = useRef(onSnapshot)
  onSnapRef.current = onSnapshot

  useEffect(() => {
    if (!symbol) return
    let stop = false
    setLoaded(false)
    setError(null)
    const load = async () => {
      try {
        const r = await fetch(`/api/stock/snapshot?symbol=${encodeURIComponent(symbol)}`)
        const d = await r.json()
        if (!stop && d?.snapshot) {
          setSnapshot(d.snapshot)
          setError(null)
          onSnapRef.current?.(d.snapshot)
        } else if (!stop && d?.error) {
          setError(d.error)
        }
      } catch { /* 行情失败静默，保留旧数据 */ } finally {
        if (!stop) setLoaded(true)
      }
    }
    load()
    const timer = setInterval(load, 5 * 60_000) // 服务端缓存 6h，前端 5min 轮询只是兜底
    return () => { stop = true; clearInterval(timer) }
  }, [symbol])

  useEffect(() => {
    if (!symbol) return
    let stop = false
    ;(async () => {
      try {
        const r = await fetch(`/api/stock/history?symbol=${encodeURIComponent(symbol)}`)
        const d = await r.json()
        if (!stop && Array.isArray(d?.history?.bars)) setBars(d.history.bars)
      } catch { /* 同上 */ }
    })()
    return () => { stop = true }
  }, [symbol])

  // 消除静默空白：快照与历史都还没回来时给「加载中/暂不可用」占位，不再整块消失。
  if (!snapshot && !bars.length) {
    return (
      <section className="mt-6 rounded-none border border-rule bg-paper2/40 p-4">
        <p className="text-center text-[12px] text-ink2">{loaded ? (error ?? '暂无行情数据') : '行情加载中…'}</p>
      </section>
    )
  }

  // 涨跌百分数：文案与着色**单函数收口**。此前 pct（文案按 `>= 0`
  // 加正号）与 pctCls（配色按 `>= 0` 着红）是两个各自判方向的平行实现，且判据取**原始真值**
  // ⇒ `+0.001%` 显示 `+0.00%` 却是红色、`-0.001%` 显示 `-0.00%` 却是绿色（负零）。
  // 现先按展示精度（2 位）折算展示值，再由展示值定方向/正负号/着色；0（含四舍五入成 0）
  // 走 DIRECTION_META.flat 中性档（text-ink2）。
  const pctOf = (v?: number | null): { text: string; cls: string; dir: PriceDirection } | null => {
    if (v == null || !Number.isFinite(v)) return null
    const dv = toDisplayValue(v, 2)
    const dir = directionOfDisplayValue(dv)
    return { text: `${dir === 'up' ? '+' : ''}${dv.toFixed(2)}%`, cls: DIRECTION_META[dir].color, dir }
  }
  const fmt = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const fmtBig = (v?: number | null) => {
    if (v == null || !Number.isFinite(v)) return null
    const abs = Math.abs(v)
    if (abs >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
    if (abs >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
    return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
  }

  // 第 1 档：90日高低/振幅/成交量/成交额 全部由 /api/stock/history 的日频 bars 现算（零后端改动）。
  const highs = bars.map((b) => b.high).filter((v): v is number => v != null && Number.isFinite(v))
  const lows = bars.map((b) => b.low).filter((v): v is number => v != null && Number.isFinite(v))
  const dayHigh90 = highs.length ? Math.max(...highs) : null
  const dayLow90 = lows.length ? Math.min(...lows) : null
  // 振幅 = 90 日区间振幅（(90日高 - 90日低) / 90日低），与「90日高低」同窗口同源
  const amplitude = dayHigh90 != null && dayLow90 != null && dayLow90 > 0 ? ((dayHigh90 - dayLow90) / dayLow90) * 100 : null
  const lastBar = bars.at(-1)
  const volume = lastBar?.volume ?? null
  const amount = lastBar?.amount ?? null

  const dayPct = pctOf(snapshot?.changePct)
  const d5 = pctOf(snapshot?.d5)
  const d20 = pctOf(snapshot?.d20)
  const d60 = pctOf(snapshot?.d60)
  const cells: { label: string; value: string | null; cls?: string }[] = [
    { label: snapshot?.realtime === false ? '当日（最近收盘）' : '当日', value: dayPct?.text ?? null, cls: dayPct?.cls },
    { label: '90日高低', value: dayHigh90 != null && dayLow90 != null ? `${fmt(dayLow90)} ~ ${fmt(dayHigh90)}` : null },
    { label: '52周高低', value: snapshot?.fiftyTwoWeekHigh != null && snapshot?.fiftyTwoWeekLow != null ? `${fmt(snapshot.fiftyTwoWeekLow)} ~ ${fmt(snapshot.fiftyTwoWeekHigh)}` : null },
    { label: '振幅', value: amplitude != null ? `${amplitude.toFixed(2)}%` : null },
    { label: '成交量', value: fmtBig(volume) },
    { label: '成交额', value: fmtBig(amount) },
    { label: '5 日', value: d5?.text ?? null, cls: d5?.cls },
    { label: '20 日', value: d20?.text ?? null, cls: d20?.cls },
    { label: '60 日', value: d60?.text ?? null, cls: d60?.cls },
    { label: 'PE TTM', value: snapshot?.pe != null ? snapshot.pe.toFixed(1) : null },
    { label: 'PB', value: snapshot?.pb != null ? snapshot.pb.toFixed(2) : null },
    {
      label: '总市值',
      // 市值按市场标币种（.SS/.SZ→CNY、.HK→HKD、.AX→AUD、裸码→USD）
      value: withCurrency(
        snapshot?.marketCap != null
          ? snapshot.marketCap >= 1e12 ? `${(snapshot.marketCap / 1e12).toFixed(2)} 万亿` : `${(snapshot.marketCap / 1e8).toFixed(0)} 亿`
          : null,
        symbol,
      ),
    },
  ].filter((c) => c.value != null)

  return (
    <section className="mt-6 rounded-none border border-rule bg-paper2/40 p-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-sm font-semibold text-ink">行情</h2>
        {snapshot?.price != null && (
          <span className="tabular-nums text-xl font-bold text-ink">
            {fmtPrice(snapshot.price)}
          </span>
        )}
        {dayPct && (
          <span className={cn('tabular-nums text-sm font-semibold', dayPct.cls)}>
            {DIRECTION_META[dayPct.dir].arrow} {dayPct.text}
          </span>
        )}
        {/* 收盘标签口径（收市待确认）：收盘/盘中/待确认
 由快照 isFinalClose/dailyPending 判定（单一真源 lib/marketAsof.ts）——旧口径把
 盘中/延迟快照按日期标成「收盘 MM/DD」。title 带时区标注（可见文字不变）。 */}
        <span
          className="ml-auto text-[11px] text-ink2"
          title={snapshotAsOfTitle(snapshot?.asof, snapshot?.isFinalClose, snapshot?.dailyPending, symbol) ?? undefined}
        >
          {[snapshotAsOfLabel(snapshot?.asof, snapshot?.isFinalClose, snapshot?.dailyPending), '同花顺数据'].filter(Boolean).join(' · ')}
        </span>
      </div>
      {cells.length > 0 && (
        <dl className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-6">
          {cells.map((c) => (
            <div key={c.label} className="rounded-none border border-rule/80 bg-paper/60 px-2.5 py-1.5">
              <dt className="text-[11px] text-ink2">{c.label}</dt>
              <dd className={cn('tabular-nums text-[13px] font-semibold text-ink', c.cls)}>{c.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {bars.length > 1 && <PriceChart bars={bars} />}
    </section>
  )
}

/** 收盘价折线（手写 SVG，无图表库依赖）：面积渐变 + 末点标注 + 首末/最高最低价签。
 * 数据由服务端每日累积（引擎单次只回 ~11 根 bar），窗口随运行时间自动加深。 */
function PriceChart({ bars }: { bars: StockBar[] }) {
  const W = 640
  const H = 160
  const PAD = { t: 14, r: 8, b: 18, l: 8 }
  const closes = bars.map((b) => b.close)
  const min = Math.min(...closes)
  const max = Math.max(...closes)
  const span = max - min || 1
  const x = (i: number) => PAD.l + (i / (bars.length - 1)) * (W - PAD.l - PAD.r)
  const y = (v: number) => PAD.t + (1 - (v - min) / span) * (H - PAD.t - PAD.b)
  const points = closes.map((c, i) => `${x(i).toFixed(1)},${y(c).toFixed(1)}`)
  const line = points.join(' ')
  const area = `${PAD.l},${y(min)} ${line} ${x(bars.length - 1).toFixed(1)},${y(min)}`
  const last = bars.at(-1)!
  const first = bars[0]
  // 折线/面积色按首末收盘**原始值**比较（图表几何：线本身确实上行/下行），不属「展示值与方向
  // 同源」面——本次只收口**带符号数字件**（区间涨跌、单元格百分数、头部涨跌），故此处不动。
  const trendUp = last.close >= first.close
  const stroke = trendUp ? '#B93526' : '#16725A' // up 朱砂红 / down 墨绿（红涨绿跌规则；与 tailwind up token 同值）
  const hi = bars.reduce((a, b) => (b.close > a.close ? b : a), bars[0])
  const lo = bars.reduce((a, b) => (b.close < a.close ? b : a), bars[0])
  const fmt = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const pctTotal = ((last.close - first.close) / first.close) * 100
  // 区间涨跌件判据同源：原内联 `pctTotal >= 0 ? '+' : ''` 是第三处
  // 各自判方向——`+0.001%` 显示 `+0.00%` 仍着红。改按展示值（2 位）定方向/正负号/着色。
  const pctTotalDv = toDisplayValue(pctTotal, 2)
  const pctTotalDir = directionOfDisplayValue(pctTotalDv)

  return (
    <div className="mt-3">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`走势：${first.date} ${fmt(first.close)} → ${last.date} ${fmt(last.close)}`}>
        <defs>
          <linearGradient id="pm-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.25" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <polygon points={area} fill="url(#pm-fill)" />
        <polyline points={line} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
        {/* 最高/最低/末点 */}
        <circle cx={x(closes.indexOf(hi.close))} cy={y(hi.close)} r="2" fill="#5C5647" />
        <text x={x(closes.indexOf(hi.close))} y={y(hi.close) - 4} textAnchor="middle" className="fill-ink2" fontSize="9">{fmt(hi.close)}</text>
        <circle cx={x(closes.indexOf(lo.close))} cy={y(lo.close)} r="2" fill="#5C5647" />
        <text x={x(closes.indexOf(lo.close))} y={y(lo.close) + 10} textAnchor="middle" className="fill-ink2" fontSize="9">{fmt(lo.close)}</text>
        <circle cx={x(bars.length - 1)} cy={y(last.close)} r="2.5" fill={stroke} />
        <text x={PAD.l} y={H - 5} className="fill-ink2" fontSize="9">{fmtDateMD(first.date)}</text>
        <text x={W - PAD.r} y={H - 5} textAnchor="end" className="fill-ink2" fontSize="9">{fmtDateMD(last.date)}</text>
      </svg>
      <div className="mt-1 flex items-center justify-between text-[11px] text-ink2">
        <span>{bars.length} 个交易日走势（收盘价）</span>
        <span className={cn('tabular-nums font-semibold', DIRECTION_META[pctTotalDir].color)}>
          区间 {pctTotalDir === 'up' ? '+' : ''}{pctTotalDv.toFixed(2)}%
        </span>
      </div>
    </div>
  )
}
