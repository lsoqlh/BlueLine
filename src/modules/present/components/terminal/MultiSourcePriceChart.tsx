/**
 * 商品多源同图（data-pipeline，配合 /api/commodity/prices）。
 *
 * 三源三色折线（零新色值——全部来自既有账本纸墨体系）：
 * spot = ink2 深墨C5647（中国现货日更——主序列）
 * pink = brass 黄铜金A5E1C（World Bank Pink Sheet 月频——国际基准）
 * futures = blue 钢印蓝E4A6E（国内期货主力连续——预留槽位）
 * 颜色语义 = 源（非红涨绿跌方向色——多源同图时方向语义由 hover 数值行/图例数值承载，
 * 与「up/down 只留给涨跌」全局硬规则不冲突：本图线条是源区分指示器，不是涨跌指示器）。
 *
 * 双 y 轴（任务口径防误导）：日频源（现货/期货，元/吨量纲）→ 左轴；月频源（$/mt）→ 右轴。
 * 图例标注单位（legend 每源带最新值与单位）。
 *
 * 月频稀疏处理：月频序列按「连通」渲染（月度 24 根点与日频 5-30 根点共用日期并集轴，
 * 相邻月点中间的日期缺口对月度序列是合法插值——连续折线是月频标准画法）；
 * 日频序列沿用 SpotTrendChart 的「缺日断线」规则（无值日不跨缺口连线）。 */
import { fmtDateMD } from '@/modules/present/lib/dates'
import { ChartHover, CHART_COLORS, dedupeTicks, fmtAxisDate, fmtTick, priceTicks, tickStepOf } from '@/modules/present/components/chartPrimitives'

export interface MultiPriceSeries {
  key: string
  label: string
  freq: string
  unit: string
  axis: 'left' | 'right'
  points: { date: string; value: number }[]
}

/** 源 → 线色（既有色值：ink2/brass/blue；未登记 key 取 ink2——端点只会发这三类 key）。 */
export const MULTI_SERIES_STROKE: Record<string, string> = {
  spot: '#5C5647',
  pink: '#7A5E1C',
  futures: '#2E4A6E',
}

const W = 320
const H = 122
// 双轴几何：左 42（与 SpotTrendChart 同款 3-4 个刻度区）右 34（月频轴标签区）
const PAD = { t: 8, r: 34, b: 14, l: 42 }

const validPoints = (s: MultiPriceSeries) => s.points.filter((p) => p.date && Number.isFinite(Number(p.value)))
const fmtVal = (v: number, unit?: string) =>
  v.toLocaleString('en-US', { maximumFractionDigits: unit != null && /美元|美分|MMBtu/.test(unit) ? 2 : 0 })

interface PlotSeries extends MultiPriceSeries {
  pts: { date: string; value: number }[]
}

/** 多源折线（图例上角右对齐 + 双轴 + 全点 hover 三值）。 */
export default function MultiSourcePriceChart({ series }: { series: MultiPriceSeries[] }) {
  const plot: PlotSeries[] = series.map((s) => ({ ...s, pts: validPoints(s) })).filter((s) => s.pts.length > 0)
  if (!plot.length) return null
  const left = plot.filter((s) => s.axis === 'left')
  const right = plot.filter((s) => s.axis === 'right')
  // 共享日期轴：全序列日期并集升序（index 定位——SpotTrendChart 同款防错位）
  const axisDates = [...new Set(plot.flatMap((s) => s.pts.map((p) => p.date)))].sort()
  const axisIdx = new Map(axisDates.map((d, i) => [d, i]))
  const x = (date: string) => axisDates.length > 1
    ? PAD.l + (axisIdx.get(date)! / (axisDates.length - 1)) * (W - PAD.l - PAD.r)
    : PAD.l + (W - PAD.l - PAD.r) / 2
  const scaleOf = (items: PlotSeries[]) => {
    if (!items.length) return null
    const vs = items.flatMap((s) => s.pts.map((p) => Number(p.value)))
    const min = Math.min(...vs)
    const max = Math.max(...vs)
    const span = max - min || 1
    return { min, max, y: (v: number) => PAD.t + (1 - (v - min) / span) * (H - PAD.t - PAD.b) }
  }
  const L = scaleOf(left)
  const R = scaleOf(right)
  const yOf = (s: PlotSeries) => (s.axis === 'right' && R ? R.y : L ? L.y : () => PAD.t)
  // 折线：日频在缺日期处断开（axisIdx 不相邻）；月频连通（稀疏点=合法插值连续画法）
  const pathFrom = (s: PlotSeries): string[] => {
    const yf = yOf(s)
    const segs: string[] = []
    let pts: { d: string; x: number; y: number }[] = []
    const push = () => {
      if (pts.length > 1) segs.push(pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' '))
    }
    for (const p of s.pts) {
      const gap = pts.length && axisIdx.get(p.date)! !== axisIdx.get(pts.at(-1)!.d)! + 1
      if (gap && s.freq !== 'monthly') {
        push()
        pts = []
      }
      pts.push({ d: p.date, x: x(p.date), y: yf(Number(p.value)) })
    }
    push()
    return segs
  }
  // 左轴刻度（主）→ 水平 gridline；右轴刻度仅标签（双轴主次）
  const lTicks = L ? priceTicks(L.min, L.max) : []
  const lStep = tickStepOf(lTicks)
  const shown = dedupeTicks(lTicks, lStep)
  const rTicks = R ? dedupeTicks(priceTicks(R.min, R.max), tickStepOf(priceTicks(R.min, R.max))) : []
  const showYear = axisDates[0].slice(0, 4) !== axisDates.at(-1)!.slice(0, 4)
  // hover 全点：每日期一根（日期-各源值，缺失源跳过）
  const hoverPts = axisDates.map((d) => {
    const parts = [fmtAxisDate(d, showYear)]
    let py = 0
    for (const s of plot) {
      const p = s.pts.find((q) => q.date === d)
      if (p) {
        parts.push(`${s.label} ${fmtVal(Number(p.value), s.unit)}${s.unit ? ` ${s.unit}` : ''}`)
        py = yOf(s)(Number(p.value))
      }
    }
    return { x: x(d), y: py, title: parts.join(' · ') }
  })
  return (
    <div className="relative mt-2">
      {/* 图例（上角右对齐）：源色 + 名 + 最新值 + 单位（单位防量纲误导） */}
      <div className="mb-0.5 flex flex-wrap justify-end gap-x-3 gap-y-0.5 text-[11px] text-ink2">
        {plot.map((s) => {
          const last = s.pts.at(-1)!
          return (
            <span key={s.key} className="flex items-center gap-1">
              <span className="inline-block h-px w-4" style={{ backgroundColor: MULTI_SERIES_STROKE[s.key] ?? '#5C5647' }} aria-hidden />
              {s.label}
              <span className="tabular-nums text-ink">
                {fmtVal(Number(last.value), s.unit)}{s.unit ? ` ${s.unit}` : ''}
              </span>
            </span>
          )
        })}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`多源价格走势：${plot.map((s) => `${s.label}（${fmtVal(Number(s.pts.at(-1)!.value), s.unit)}${s.unit ? ` ${s.unit}` : ''}）`).join('，')}，日期 ${axisDates[0]} 至 ${axisDates.at(-1)}`}>
        {shown.map((t) => (
          <line key={t} x1={PAD.l} x2={W - PAD.r} y1={L!.y(t)} y2={L!.y(t)} stroke={CHART_COLORS.RULE} strokeWidth="0.5" opacity="0.6" />
        ))}
        {/* 左轴刻度（日频主刻度） */}
        {shown.map((t) => (
          <text key={`lt-${t}`} x={PAD.l - 6} y={L!.y(t) + 3} textAnchor="end" className="fill-ink2" fontSize="9">
            {fmtTick(t, lStep)}
          </text>
        ))}
        {/* 右轴刻度（月频；无 gridline 防与左轴网线打架） */}
        {rTicks.map((t) => (
          <text key={`rt-${t}`} x={W - PAD.r + 5} y={R!.y(t) + 3} textAnchor="start" className="fill-ink2" fontSize="9">
            {fmtTick(t)}
          </text>
        ))}
        {plot.map((s) => (
          <path
            key={s.key}
            d={pathFrom(s).map((seg) => `M${seg.split(' ').map((pt, i) => `${i === 0 ? '' : 'L'}${pt}`).join(' ')}`).join(' ')}
            fill="none"
            stroke={MULTI_SERIES_STROKE[s.key] ?? '#5C5647'}
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {/* 最新点墨点（纸色描边）——每源一点 */}
        {plot.map((s) => {
          const last = s.pts.at(-1)!
          return (
            <circle key={`dot-${s.key}`} cx={x(last.date)} cy={yOf(s)(Number(last.value))} r="2.5" fill={MULTI_SERIES_STROKE[s.key] ?? '#5C5647'} stroke={CHART_COLORS.PAPER} strokeWidth="1" />
          )
        })}
      </svg>
      <ChartHover points={hoverPts} viewW={W} viewH={H} lineTop={PAD.t} lineBottom={H - PAD.b} />
      <div className="mt-1 flex justify-between text-[11px] text-ink2">
        <span>{fmtDateMD(axisDates[0])}</span>
        <span>{fmtDateMD(axisDates.at(-1)!)}</span>
      </div>
      <p className="mt-0.5 text-right text-[11px] leading-4 text-ink2">
        {plot.map((s) => `${s.label} ${s.freq === 'monthly' ? '月频' : '日频'}${s.freq === 'monthly' ? ' · 右轴' : ''}`).join('；')}
      </p>
    </div>
  )
}
