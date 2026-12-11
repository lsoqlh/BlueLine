import { useRef, useState } from 'react'
import { priceTicks, fmtTick, fmtAxisDate } from '@/modules/present/components/chartPrimitives'
import { cn } from '@/modules/present/lib/utils'
import { fmtNum } from './format'
import type { PfCurve } from './types'

/**
 * 三线净值曲线（A 主盘 / B 观察盘 / 本市场基准，周粒度 public=1 快照点，AC-9/AC-10 同轴同起）。
 * 基准名读可选 prop `benchLabel`（默认「恒指基准」；面板按市场传：恒指基准/沪深300基准/ASX 基准——AC-15）。
 *
 * 着色决策（dataviz 六项检查实测）：本设计系统（纸墨 token，零新造色值）中，四值色
 * {ink, ink2, rule} 是唯一通过 normal-vision ΔE≥15 + CVD ΔE≥8 的三元组（ink↔ink2 22.3；
 * 含 brass/up/down 的任何组合均 ≤12.2 或 CVD ≤7.3——朱砂红/墨绿是宪法极性色，不作系列身份，
 * 否则「B 线是红的=在涨」误读）。所以：身份编码 = 亮度梯度 + 线型 + 图例 + 端点直接标注
 * （A 主盘 2.2px solid ink / B 观察盘 1.6px solid ink2 / 恒指基准 1.25px dashed rule；
 * 基准 contrast 1.5:1 偏低——按 dataviz "contrast WARN → visible labels" 缓解：直接端点标注
 * 常显 + 图例 + 三线数值 tooltip 表）。红涨绿跌宪法仍在数值层：汇总区累计盈亏/周环比/缺口、
 * 交易行 pnl 全部 text-up/text-down（pnlCls 收口）。
 * 几何/网格/轴线复用共享绘图原语（priceTicks/fmtTick/fmtAxisDate，单一真源零新造色值）。 */
const INK = '#201D16'
const INK2 = '#5C5647'
const RULE = '#D9D0BA'

// dy 经验值：A 上线（20）、B 下线（+16）、BENCH 微上（4）——三条线末端排序 A>BENCH>B 的
// 常见形态下最终 label y ≈ 23/104/144 互不碰撞；换其它形态仅增间距（不重叠的主锚 + clamp）。
const SERIES_DEFS = [
  { id: 'A', label: 'A 主盘', color: INK, width: 2.2, dash: '', dy: -20 },
  { id: 'B', label: 'B 观察盘', color: INK2, width: 1.6, dash: '', dy: 16 },
  { id: 'BENCH', label: '恒指基准', color: RULE, width: 1.25, dash: '5 4', dy: -4 },
] as const

const W = 720
const H = 252
// PAD.r = 端点标注列宽（标注 x = W − PAD.r + 6，需容下「名称 值」）。 实测（9px 字体
// 本设计系统字体栈）：84 装不下——「沪深300基准 97,833.15」=95 单位越界 17（被 viewBox 裁掉末位）、
// 「ASX 基准 100,339.74」=87 越界 9、「B 观察盘 100,339.74」=85 越界 7、「恒指基准 97,185.26」=79
// 越界 1（三市场全中，非 CN 独有）。修法 = 短名（面板传 meta.benchShort，见调用点注）+ 留白 84→96：
// 最长实测组合「沪深300 110,000.25」=82 ≤ 可用 90，六位数值（≤999,999）仍留 8 单位余量。
// 版面影响：绘图区宽 584→572（−2%），三条线的横轴刻度不变。
const PAD = { t: 20, r: 96, b: 26, l: 52 }
const PLOT_W = W - PAD.l - PAD.r
const PLOT_H = H - PAD.t - PAD.b

export default function EquityCurveChart({ curves, benchLabel, className }: { curves: PfCurve[]; benchLabel?: string; className?: string }) {
  const bench = benchLabel || '恒指基准'
  // BENCH 系列名随市场（labelOf 单点收口：端点标注/hover 表/aria 三处一致）
  const labelOf = (def: (typeof SERIES_DEFS)[number]) => (def.id === 'BENCH' ? bench : def.label)
  const byId = new Map(curves.map((c) => [c.accountId, c]))
  const series = SERIES_DEFS.map((def) => ({
    def,
    pts: (byId.get(def.id)?.points ?? [])
      .filter((p) => Number.isFinite(p.equity))
      .map((p) => ({ date: p.date, value: p.equity })),
  }))

  // 排序日期并集 = 时间轴（同轴）；单系列缺日即空缺（点对齐 x 索引）
  const dates = [...new Set(series.flatMap((s) => s.pts.map((p) => p.date)))].sort()
  const dateIdx = new Map(dates.map((d, i) => [d, i]))

  const values = series.flatMap((s) => s.pts.map((p) => p.value))
  const rawMin = values.length ? Math.min(...values) : 0
  const rawMax = values.length ? Math.max(...values) : 1
  const span = rawMax - rawMin || 1
  const min = rawMin - span * 0.05
  const max = rawMax + span * 0.05
  const x = (i: number) => (dates.length <= 1 ? PAD.l + PLOT_W / 2 : PAD.l + (i / (dates.length - 1)) * PLOT_W)
  const y = (v: number) => PAD.t + (1 - (v - min) / (max - min)) * PLOT_H

  const yTicks = priceTicks(min, max)
  const showYear = dates.length >= 2 && dates[0].slice(0, 4) !== dates.at(-1)!.slice(0, 4)
  // 去重（UG-05：dates.length=2 时中位索引 Math.round(0.5)=1 与末位索引 1
  // 重合 → 同一个 key 渲染两个 <text>，React 报「Encountered two children with the same key」）
  const xIdxTicks = dates.length > 1
    ? [...new Set([0, Math.round((dates.length - 1) / 2), dates.length - 1])]
    : [0]

  // ── hover：最近日期吸附 + 三线数值小表（点击/平移同效，触屏 pointerdown 即可）──
  const wrapRef = useRef<HTMLDivElement>(null)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const snap = (clientX: number) => {
    const el = wrapRef.current
    if (!el || dates.length === 0) return
    const r = el.getBoundingClientRect()
    if (!r.width) return
    const vx = ((clientX - r.left) / r.width) * W
    let best = 0
    let bd = Infinity
    dates.forEach((_, i) => {
      const d = Math.abs(x(i) - vx)
      if (d < bd) { bd = d; best = i }
    })
    if (bd > (PLOT_W / Math.max(1, dates.length - 1)) * 0.5) setHoverIdx(null)
    else setHoverIdx(best)
  }
  const hd = hoverIdx != null ? dates[hoverIdx] : null
  const hoverRows = hd ? series.map((s) => ({ ...s, pt: s.pts.find((p) => p.date === hd) })) : []

  if (!dates.length) {
    return (
      <div className="flex items-center justify-center border border-rule bg-paper2/50 px-4 py-10 text-center">
        <p className="max-w-md text-[12px] leading-5 text-ink2">
          数据积累中：账户 2026-09-04 起账，每周最后一个交易日收盘产生一个周快照点；首笔
          快照产生后此处显示 A / B / {bench}三线。
        </p>
      </div>
    )
  }

  const aria = `A 主盘、B 观察盘与${bench}三线权益曲线（周粒度，起于 2026-09-04，共 ${dates.length} 个周快照点）`

  return (
    <div className={cn('relative', className)}>
      {/* h-full + meet：容器与左列等高时图形按宽缩放、垂直居中（不拉伸变形；hover x 映射仍精确） */}
      <svg viewBox={`0 0 ${W} ${H}`} className="h-full w-full" preserveAspectRatio="xMidYMid meet" role="img" aria-label={aria}>
        {/* 水平 gridline + 左侧价格轴（与共享绘图原语同款几何） */}
        {yTicks.map((t) => (
          <line key={t} x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke={RULE} strokeWidth="0.5" opacity="0.6" />
        ))}
        {yTicks.map((t) => (
          <text key={`t-${t}`} x={PAD.l - 6} y={y(t) + 3} textAnchor="end" className="fill-ink2" fontSize="9">
            {fmtTick(t)}
          </text>
        ))}
        {/* 三线：双点以上连线，单点画点（诚实不编造线性） */}
        {series.map((s) => {
          if (!s.pts.length) return null
          const pts = s.pts.map((p) => `${x(dateIdx.get(p.date)!).toFixed(1)},${y(p.value).toFixed(1)}`)
          return (
            <g key={s.def.id}>
              {pts.length >= 2 ? (
                <polyline points={pts.join(' ')} fill="none" stroke={s.def.color} strokeWidth={s.def.width}
                  strokeDasharray={s.def.dash || undefined} strokeLinejoin="round" strokeLinecap="round" />
              ) : (
                <circle cx={x(dateIdx.get(s.pts[0].date)!)} cy={y(s.pts[0].value)} r="3" fill={s.def.color} />
              )}
            </g>
          )
        })}
        {/* 端点直接标注（dataviz：≤4 系列 direct-labeled；恒指基准线 rule 偏浅的标签缓解） */}
        {series.map((s) => {
          const last = s.pts.at(-1)
          if (!last) return null
          const fy = Math.min(Math.max(y(last.value) + s.def.dy, PAD.t), H - PAD.b)
          return (
            <text key={`l-${s.def.id}`} x={W - PAD.r + 6} y={fy + 3} textAnchor="start" className="fill-ink2" fontSize="9"
              stroke={undefined}>
              {`${labelOf(s.def)} ${fmtNum(last.value)}`}
            </text>
          )
        })}
        {/* 日期轴：起/中/末 3 tick（周粒度；跨年带年份） */}
        {xIdxTicks.map((i) => (
          <text key={dates[i]} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === dates.length - 1 ? 'end' : 'middle'}
            className="fill-ink2" fontSize="9">
            {fmtAxisDate(dates[i], showYear)}
          </text>
        ))}
        {/* hover 竖参考线 */}
        {hd && (
          <line x1={x(hoverIdx!)} x2={x(hoverIdx!)} y1={PAD.t} y2={H - PAD.b} stroke={INK2} strokeWidth="0.5" opacity="0.5" />
        )}
      </svg>

      {/* hover 层（跨线数值小表：3 行，swatch=线色标记，文字 ink2——文字不穿系列色） */}
      <div ref={wrapRef} aria-hidden="true"
        className="absolute inset-0 cursor-crosshair"
        style={{ touchAction: 'pan-y' }}
        onPointerMove={(e) => snap(e.clientX)}
        onPointerDown={(e) => snap(e.clientX)}
        onPointerLeave={() => setHoverIdx(null)}
        onPointerCancel={() => setHoverIdx(null)}
        onPointerUp={(e) => { if (e.pointerType === 'touch') setHoverIdx(null) }}
      >
        {hd && (
          <div className="pointer-events-none absolute z-10 whitespace-nowrap border border-rule bg-paper px-2 py-1 font-mono text-[11px] leading-[16px] tabular-nums"
            style={{
              left: `${((x(hoverIdx!)) / W) * 100}%`,
              top: `${(PAD.t / H) * 100}%`,
              transform: `translate(${hoverIdx != null && x(hoverIdx!) > W * 0.8 ? '-100%' : '0'}, 0)`,
            }}>
            <div className="text-ink">{fmtAxisDate(hd, showYear)}</div>
            {hoverRows.map((r) => (
              <div key={r.def.id} className="flex items-center gap-1.5">
                <span className="inline-block h-[3px] w-3" style={{ background: r.def.color }} />
                <span className="text-ink2">{labelOf(r.def)}</span>
                <span className="ml-auto pl-3 text-ink">{r.pt ? fmtNum(r.pt.value) : '—'}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
