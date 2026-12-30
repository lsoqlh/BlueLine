import { useEffect, useRef, useState } from 'react'
import type { StockBar } from '@/types/news'

/**
 * 共享绘图原语（终端图表抽出的通用部分）：
 * 容器量宽、图表色板、日期/价格刻度、最近邻 hover 层，以及走势图复用的日历日窗口工具。
 * 单一真源——各消费方（MultiSourcePriceChart / EquityCurveChart /
 * OverviewPane 等）从这里取，不再各自双写。 */

// ── 常量：全部与 tailwind token 同值（零新造色值）──────────────────────────
const INK = '#201D16' // --ink
const INK2 = '#5C5647' // --ink-2（次级文字/价签）
const PAPER = '#F6F1E4' // --paper（描边底色）
const RULE = '#D9D0BA' // --rule（水平 gridline）
const UP = '#B93526' // --up（涨；红涨绿跌）
const DOWN = '#16725A' // --down（跌）

/** 共享绘图常量与刻度工具（零新造色值）。 */
export const CHART_COLORS = { INK, INK2, PAPER, RULE, UP, DOWN } as const

/** 走势图窗口宽度（日历天）：90 天 ≈ 3 个月。 */
export const WINDOW_DAYS = 90

/** 容器宽度测量（首页嵌入渲染用：viewBox 宽度 = 容器实测宽——坐标轴尺寸不变、
 * 绘图区横向拉伸）。
 *
 * ⚠ 修复（实报；**可达状态实测复现**）：原实现 = `useRef` +
 * `useEffect(…, [])`——effect 只在挂载跑一次，若那一刻被观察节点尚未挂载（ref.current
 * == null）就永久放弃观测，宽度恒 0。可达路径：`/forecast?exchange=us`
 * （分版对照块与时间轴整块不渲染 → 节点不存在）→ 再点掉「美股」chip 恢复不过滤 →
 * 节点此刻才挂载，而 effect 不会重跑 → 分版块拿到 maxBuckets=null，**永久停在「读取中…」**
 * （实测复现；时间轴因自身有量宽兜底而幸免，分版块没有）。
 * 改法 = **回调 ref + 以节点为 effect 依赖**：节点何时出现何时开始观测；节点被替换或
 * 卸载时 React 以 null 回调（cleanup 自动断开观察器），换节点也能跟到新节点上。
 * 各消费方原本都有 w=0 的兜底渲染逻辑，行为不变，只是多一层「迟挂载/换节点也能量到」的兜底。 */
export function useBoxWidth<T extends HTMLElement>(): { ref: (el: T | null) => void; w: number } {
  const [el, setEl] = useState<T | null>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    if (!el) return
    const update = () => setW(el.clientWidth)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [el])
  return { ref: setEl, w }
}

/** 日历日偏移（走势图窗口按日历日） */
export function addCalendarDays(from: string, n: number): string {
  const d = new Date(`${from}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** 日期轴标签：MM/DD；窗口跨年时带年份（YY/MM/DD）。纯日期单行。
 * export 供走势图 hover/日期轴复用（同款格式单一真源）。 */
export function fmtAxisDate(iso: string, showYear: boolean): string {
  const d = new Date(`${iso}T00:00:00Z`)
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return showYear ? `${d.getUTCFullYear()}-${mm}-${dd}` : `${mm}/${dd}`
}

/** 价格刻度格式化（自适应量级）：≥1000 无小数千分位（950,000）；其余两位小数（0.80 / 16.36）。
 * 低价股 0.005 步长刻度（0.035/0.045）被 toFixed(2) 四舍五入
 * 撞串（「0.05」「0.05」）——传入步长且 <0.1 时小数位随步长自适：
 * d = ceil(−log10(step))（0.005 → 3 位「0.045」），封顶 4；无 step / ≥0.1 维持两位兜底。
 * export 供 TrendChart/SpotTrendChart/EquityCurveChart 左侧价格轴复用（同款格式单一真源）。 */
export function fmtTick(v: number, step?: number): string {
  if (Math.abs(v) >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
  if (step != null && Number.isFinite(step) && step > 0 && step < 0.1) {
    return v.toFixed(Math.min(4, Math.ceil(-Math.log10(step))))
  }
  return v.toFixed(2)
}

/** 相邻刻度的最小间隔（步长）——fmtTick 小数位随步长自适的输入；单刻度/无正间隔返回 undefined。 */
export function tickStepOf(ticks: number[]): number | undefined {
  let gap = Infinity
  for (let i = 1; i < ticks.length; i++) {
    const g = ticks[i] - ticks[i - 1]
    if (g > 0 && g < gap) gap = g
  }
  return Number.isFinite(gap) ? gap : undefined
}

/** 渲染前刻度去重兜底：四舍五入后仍撞串（极端价位）的刻度剔除——
 * 宁可 3 个刻度也不重复（与画图处 3-4 个的既有容忍一致）。 */
export function dedupeTicks(ticks: number[], step?: number): number[] {
  const seen = new Set<string>()
  const out: number[] = []
  for (const t of ticks) {
    const s = fmtTick(t, step)
    if (seen.has(s)) continue
    seen.add(s)
    out.push(t)
  }
  return out
}

/** 成交量缩写（万/亿）——量能条 tooltip 用。非正值/脏值视为缺失（返回 null）。
 * export 供 OverviewPane TrendChart 同口径复用（单一真源，不双写）。 */
export function fmtVol(v?: number | null): string | null {
  if (v == null || !Number.isFinite(v) || v <= 0) return null
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
}

/** 量能条着色（红涨绿跌口径）：当日涨跌 = 收盘对比前收；首根无前收退当日 open；
 * 再退 null（中性 → 墨色低透明）。export 供 OverviewPane TrendChart 同口径复用。 */
export function barUpDown(bars: StockBar[], i: number): boolean | null {
  const b = bars[i]
  if (!b) return null
  const ref = i > 0 ? bars[i - 1]?.close : b.open
  if (ref == null || !Number.isFinite(ref)) return null
  return b.close >= ref
}

/** 1/2/5 × 10^n 的「好看」刻度步长（priceTicks 的依赖）。 */
function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / mag
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return step * mag
}

/** 价格轴刻度：目标 3-4 个，落在 [min, max] 内；太少减半步长、超过 4 个加倍重算
 * （4 封顶：图要干净，刻度不超过 4 个）。export 供 TrendChart 复用。 */
export function priceTicks(min: number, max: number): number[] {
  const span = max - min
  if (!(span > 0)) return [min]
  const step = niceStep(span / 3)
  const build = (s: number) => {
    const out: number[] = []
    for (let v = Math.ceil(min / s) * s; v <= max + s * 1e-6; v += s) out.push(v)
    return out
  }
  let out = build(step)
  if (out.length < 3) out = build(step / 2)
  else if (out.length > 4) out = build(step * 2)
  // 加倍后仍超 4（跨度极大）的兜底：首尾 + 两个中间值，绝不超 4
  if (out.length > 4) out = [out[0], out[Math.round((out.length - 1) / 3)], out[Math.round(((out.length - 1) * 2) / 3)], out[out.length - 1]]
  return out.length ? out : [min, (min + max) / 2, max]
}

/**
 * 轻 tooltip hover 层（「全点 hover 显示日期+价格」，+定案）：
 * mousemove 最近邻吸附 + 即时自绘 tooltip。SVG <title> 方案被否决——原生 tooltip
 * 约 1s 延迟、无可见线索、触屏不可达；逐点透明圆
 * 在相邻工作日点距 8.2px 时互相重叠错报邻点日期。本层：盖在 svg 上的绝对定位透明 div
 * 捕鼠，找 ≤snap viewBox 单位内的最近点（空白区不显示），渲染竖参考线（rule 色）
 * + 贴点上方 tooltip（纸色底 ink 文字，零新色值）；HTML 定位按百分比，任何容器缩放都
 * 不放大文字；无逐点 DOM 节点。
 * points 顺序即吸附优先级（同 x 时靠前者胜）——调用方把锚点/高低标记放最前，与旧
 * <title> 视觉语义一致。 */
export function ChartHover({
  points, viewW, viewH, snap = 12, lineTop = 0, lineBottom = viewH,
}: {
  points: { x: number; y: number; title: string }[]
  viewW: number
  viewH: number
  /** 吸附阈值（viewBox 单位） */
  snap?: number
  /** 竖参考线 y 范围（默认整图高） */
  lineTop?: number
  lineBottom?: number
}) {
  const [idx, setIdx] = useState<number | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const p = idx != null ? points[idx] : null
  const leftPct = p ? (p.x / viewW) * 100 : 0
  const topPct = p ? (p.y / viewH) * 100 : 0
  /** 最近邻吸附（pointermove/pointerdown 共用）：把 clientX 换算成 viewBox x 再找
 * ≤snap 内的最近点（空白区无点时不显示）。 */
  const snapTo = (clientX: number) => {
    const el = wrapRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (!r.width) return
    const vx = ((clientX - r.left) / r.width) * viewW
    let best = -1
    let bestD = snap + 1
    for (let i = 0; i < points.length; i++) {
      const d = Math.abs(points[i].x - vx)
      if (d < bestD) { bestD = d; best = i }
    }
    setIdx(best)
  }
  return (
    <div
      ref={wrapRef}
      aria-hidden="true"
      className="absolute inset-0 cursor-crosshair"
      /* touch-action pan-y：纵向滚页照常，横向手势留给图表拖读（触屏可用，
 ②）——pointer 事件统一鼠标/触屏，行为与原 mousemove 一致。
 tap 等价交互（terminal-ux-review）：触屏 tap 没有 pointermove
 （只有 down/up），此前 tap 全程无 tooltip——pointerdown 即时吸附让点按即显
 （按住即读、松手即收）；pointercancel（浏览器接管为纵向滚页等）收起防残留。 */
      style={{ touchAction: 'pan-y' }}
      onPointerMove={(ev) => snapTo(ev.clientX)}
      onPointerDown={(ev) => snapTo(ev.clientX)}
      onPointerLeave={() => setIdx(null)}
      onPointerCancel={() => setIdx(null)}
      onPointerUp={(ev) => { if (ev.pointerType === 'touch') setIdx(null) }}
    >
      {p && (
        <>
          {/* 竖参考线（rule 色）：帮眼睛把 tooltip 对上日期轴 */}
          <div
            className="pointer-events-none absolute w-px bg-rule/80"
            style={{ left: `${leftPct}%`, top: lineTop, height: lineBottom - lineTop }}
          />
          {/* 即时 tooltip：贴点上方；左右防溢出（近左缘右对齐、近右缘左对齐，其余居中） */}
          <div
            className="pointer-events-none absolute z-10 whitespace-nowrap rounded-none border border-rule bg-paper px-1.5 py-0.5 font-mono text-[11px] leading-4 tabular-nums text-ink"
            style={{
              left: `${leftPct}%`,
              top: `${topPct}%`,
              transform: `translate(${leftPct < 15 ? '0' : leftPct > 85 ? '-100%' : '-50%'}, -130%)`,
            }}
          >
            {p.title}
          </div>
        </>
      )}
    </div>
  )
}
