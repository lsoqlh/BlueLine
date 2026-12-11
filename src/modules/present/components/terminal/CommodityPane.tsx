/**
 * 四栏终端·商品列：第二列 29 只 SPOT 品种 / 第三列现货价图 + 预测列表 /
 * 第四列事件线——与个股三列同构（复用 PendingList / EventsPane / 共享绘图原语）。
 *
 * 数据源（零新增写回路径，旁路红线同款）：
 * - 品种清单：前端静态 27 只（与服务端 entities type='commodity' 的 SPOT-* 实体同口径；
 * /api/state 不下发无专题的商品实体，故前端持这份清单，后端暴露实体端点后可收敛）
 * - 现货价：/api/spot（quoteStore.useSpot 共享缓存，日更）——label → ref 映射与服务端
 * quotes.mjs CCMN_SPOT_REF_BY_LABEL / COMMODITY_SPOT_SOURCES + pipeline.mjs
 * COMMODITY_ANCHOR_SPOT_NAMES 同口径。 三大新源接入后：ccmn 长江有色（锂/稀土/
 * 锑/铜/铝等）+ Mysteel 焦煤（SPOT-JM）+ 生意社铁矿（SPOT-IO）+ FRED 原油（SPOT-OIL）；
 * 档 1-4 全扩后 27 只均有源（ccmn 六品种映射 + LBMA 贵金属 + FRED 天然气 +
 * 生意社 7 品种 + Yahoo 咖啡/小麦期货锚）；单源失败按 /api/spot down 占位渲染
 * 「数据源暂时故障」
 * - 现货日线：前端 sessionStorage 累积（blueline:spot-history，每自然日一根 {date,price}）——
 * 与后端 commodity_market kind='spot-daily' 同构；后端暴露 spot-daily 读取端点后
 * 此处切换为直读（前端累积是当前唯一零端点方案，首访只有当日一根，文案诚实披露）
 * - 事件预测：选中品种的 commodity-SPOT-* 专题 story（forecast.events，
 * /api/state 已下发）；无专题的品种（W/GA/GE/JM/IO/AL）只显示现货价图 + 空态
 * - 选中态进 URL query（terminal/commodity?ref=SPOT-SB），刷新/分享直达
 *
 *现货涨跌件（列表行 / 概览头 / 第二序列数值行）的「箭头 + 数字 +
 * 颜色 + 正负号」判据同源收口到 src/modules/present/lib/direction.ts——先按展示精度折算展示值，再由展示值
 * 定方向。此前按原始真值 `> 0`/`< 0` 判方向 ⇒ 铁矿石(澳) change=+0.22 显示成 `+0` 却着红。
 * **精度本身**也上提为全站单一
 * 真源 `spotChangeDisplay(change, unit)`（量纲分档 + 极小值升位保底、上限锁死 1 位），本组件
 * 不再自持 `spotDigits`；与 SpotBoard / StoryPage 兜底行三面同数字、同符号、同箭头、同色。
 * 美元类 2 位基准**不变**（Henry Hub change=−0.09 显示 `▼ -0.09` 本就是对的），
 * 元/吨类极小变动改为升 1 位保底（`+0.22 → ▲ +0.2`，不再是红色 `▲ +0`）。
 * （精度口径·价格面，「信息密度更高」）：**价格**位数同样收口到
 * `fmtSpotPrice(price, unit)`（量纲基准档，见 direction.ts「价格展示精度」段）——本组件原私有
 * `spotFmt` 删除、调用点全改共享函数；SpotBoard 不再恒 0 位（`Henry Hub 3 → 2.81`），
 * StoryPage 兜底行不再恒 2 位（`铁矿石 694.22 → 694`）。价格非方向载体，不带颜色/箭头。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import type { StockBar, Story } from '@/types/news'
import { useSpot, type SpotItem, type SpotDownItem } from '@/modules/present/lib/quoteStore'
import { ChartHover, CHART_COLORS, dedupeTicks, fmtAxisDate, fmtTick, priceTicks, tickStepOf } from '@/modules/present/components/chartPrimitives'
import MultiSourcePriceChart, { type MultiPriceSeries } from './MultiSourcePriceChart'
import { DIRECTION_META, fmtSpotPrice, spotChangeDisplay, toDisplayValue } from '@/modules/present/lib/direction'
import { forecastEmptyText } from '@/modules/present/lib/predictions-ui'
import { PendingList } from './OverviewPane'
import EventsPane from './EventsPane'

/** SPOT 商品品种（顺序 = 展示顺序）。与服务端 entities type='commodity' 的 SPOT-* 实体
 * 同口径。 商品错位修复：9 只此前误标 type='company'（进个股列表、无价格）
 * 的品种（AU/AG/NG/PD/SOY/WH/ZN/IN/JT）统一为 commodity 并纳入本列表；其中无
 * spot-daily 源的品种在价格区按「数据源未覆盖」明示（见 COMMODITY_SPOT_REF_LABELS）。 */
export const COMMODITY_REFS: { ref: string; label: string }[] = [
  { ref: 'SPOT-SB', label: '锑' },
  { ref: 'SPOT-REE', label: '稀土' },
  { ref: 'SPOT-LI', label: '锂' },
  { ref: 'SPOT-CU', label: '铜' },
  { ref: 'SPOT-OIL', label: '原油' },
  { ref: 'SPOT-W', label: '钨' },
  { ref: 'SPOT-GA', label: '镓' },
  { ref: 'SPOT-GE', label: '锗' },
  { ref: 'SPOT-JM', label: '焦煤' },
  { ref: 'SPOT-IO', label: '铁矿' },
  { ref: 'SPOT-AL', label: '铝' },
  { ref: 'SPOT-AU', label: '黄金' },
  { ref: 'SPOT-AG', label: '白银' },
  { ref: 'SPOT-NG', label: '天然气' },
  { ref: 'SPOT-PD', label: '钯金' },
  { ref: 'SPOT-SOY', label: '大豆' },
  { ref: 'SPOT-WH', label: '小麦' },
  { ref: 'SPOT-ZN', label: '锌' },
  { ref: 'SPOT-IN', label: '铟' },
  { ref: 'SPOT-JT', label: '焦炭' },
  // 档 1-4 现货源全扩：新纳入前端列表的品种（注册表 27 个 ref 至此全量展示
  // SI 有 ccmn 553#硅 + 生意社双源，PT 唯一源 LBMA，RB/CORN/SUGAR/COTTON 生意社，
  // COFFEE Yahoo 期货锚）
  { ref: 'SPOT-SI', label: '工业硅' },
  { ref: 'SPOT-PT', label: '铂金' },
  { ref: 'SPOT-RB', label: '螺纹钢' },
  { ref: 'SPOT-CORN', label: '玉米' },
  { ref: 'SPOT-SUGAR', label: '白糖' },
  { ref: 'SPOT-COTTON', label: '棉花' },
  { ref: 'SPOT-COFFEE', label: '咖啡' },
  // data-pipeline：钾盐入册（BHP.AX jansen → SPOT-POTASH；世界银行 Pink Sheet
  // 月频 $/mt。无 spot-daily 源——价格区按「数据源未覆盖」空态，月频不进本面板（面板口径只含
  // spot-daily），可见点为专题预测价格锚与要素分位，如后续要月频图表再。）
  { ref: 'SPOT-POTASH', label: '钾盐' },
  // data-pipeline：动力煤入册（用户问询；零成本路径=Pink Sheet 月频 Coal
  // Australian 与 SPOT-JM 共用序列 + 生意社动力煤现货日更——本品种有现货源，进面板全链）。
  { ref: 'SPOT-THERMAL', label: '动力煤' },
]

/** ref → 现货 label（有映射才有现货价）。与 server COMMODITY_ANCHOR_SPOT_NAMES /
 * CCMN_SPOT_REF_BY_LABEL / COMMODITY_SPOT_SOURCES 同口径（首位 = 该 ref 现货代表 label）。
 * 三大新源接入：JM=Mysteel 低硫主焦煤、IO=生意社铁矿石(澳)、OIL=FRED WTI 现货；
 * 档 1-4 全扩后 27 只均有源；label 未命中且无 down 占位时为「数据源未覆盖」
 * （永久无源空态）。多 label 数组 = 降级链（首个命中即取，ccmn 优先）。 */
const COMMODITY_SPOT_REF_LABELS: Record<string, string[]> = {
  'SPOT-CU': ['1#铜'],
  'SPOT-SB': ['1#锑', '三氧化二锑'],
  // SPOT-LI 严格只取电池级碳酸锂（与服务端 COMMODITY_ANCHOR_SPOT_NAMES
  // 同口径）——金属锂是特种小金属（~100 万元/吨），量级差 7 倍混线造成锯齿图。
  'SPOT-LI': ['电池级碳酸锂'],
  'SPOT-REE': ['氧化钕', '氧化镝', '金属镨'],
  'SPOT-W': ['钨粉'],
  'SPOT-GA': ['镓'],
  'SPOT-GE': ['锗'],
  'SPOT-AL': ['A00铝'],
  'SPOT-JM': ['低硫主焦煤'],
  'SPOT-IO': ['铁矿石(澳)'],
  'SPOT-OIL': ['WTI 现货'],
  // 档 1：ccmn 六品种映射（0#锌/441#硅 为备选口径；LBMA 美元口径作降级链尾）
  'SPOT-ZN': ['1#锌', '0#锌'],
  'SPOT-AG': ['1#白银', 'LBMA 白银'],
  'SPOT-AU': ['黄金', 'LBMA 黄金'],
  'SPOT-PD': ['钯金', 'LBMA 钯金'],
  'SPOT-SI': ['553#硅', '441#硅', '工业硅(市场价)'],
  'SPOT-IN': ['铟'],
  // 档 2：LBMA（PT 唯一源）与 FRED 天然气
  'SPOT-PT': ['LBMA 铂金'],
  'SPOT-NG': ['Henry Hub 现货'],
  // 档 3：生意社组（JT/RB/CORN/SOY/SUGAR/COTTON）
  'SPOT-JT': ['焦炭(市场价)'],
  'SPOT-RB': ['螺纹钢(市场价)'],
  'SPOT-CORN': ['玉米(市场价)'],
  'SPOT-SOY': ['大豆(市场价)'],
  'SPOT-SUGAR': ['白糖(市场价)'],
  'SPOT-COTTON': ['棉花(市场价)'],
  // 档 4：Yahoo 期货锚（咖啡/小麦全宇宙无免费日频现货，期货即故事锚定口径）
  'SPOT-COFFEE': ['咖啡(阿拉比卡期货)'],
  'SPOT-WH': ['小麦(CBOT 期货)'],
  // 动力煤：生意社基准价（uk prodetail-369 Thermal Coal，日更；与服务端
  // SUNSIRS_SPOT_REFS / COMMODITY_SPOT_SOURCES 同口径）
  'SPOT-THERMAL': ['动力煤(市场价)'],
}

/** ccmn 现货列表 → 品种现货项（label 映射，第一个命中即取）。 */
export function spotItemForRef(items: SpotItem[], ref: string): SpotItem | null {
  const labels = COMMODITY_SPOT_REF_LABELS[ref] ?? []
  for (const l of labels) {
    const it = items.find((i) => i.label === l || i.name === l)
    if (it && it.price != null && it.price > 0) return it
  }
  return null
}

/** ref → 熔断/失败占位。 */
export function spotErrorForRef(down: SpotDownItem[], ref: string): SpotDownItem | null {
  return down.find((d) => d?.ref === ref) ?? null
}

/** spot-daily 主序列口径名覆盖：显示价与主序列不同口径的品种，图表标题必须标注序列
 * 真实口径（档 3：SI 显示价 = ccmn 553#硅，主序列 = 生意社工业硅基准价）。 */
const SPOT_CHART_NAME_OVERRIDE: Record<string, string> = { 'SPOT-SI': '工业硅(市场价)' }

/** 现货价格的位数与格式化：**真源在 `src/modules/present/lib/direction.ts`**（精度口径）。
 * 涨跌件：量纲分档 + 极小值升位保底只由 `spotChangeDigits` / `spotChangeDisplay` 一处决定；
 * 价格（非方向载体）：量纲**基准档**由 `spotPriceDigits` / `fmtSpotPrice` 一处决定。
 * 本组件**不再自持价格格式化函数**（原私有 `spotFmt` 已删除，调用点全改 `fmtSpotPrice`），
 * 与 SpotBoard / StoryPage 兜底行逐字同源。 */

// ── 现货日线前端累积（与后端 spot-daily 同构；sessionStorage 本地持久化）──────────

// v2：旧 v1 缓存里 SPOT-LI 可能混入金属锂价格（量级 7 倍锯齿），换 key 弃用。
const SPOT_HISTORY_SS = 'blueline:spot-history-v2'
/** 序列 shape 与 StockBar 对齐（date + close），后端 spot-daily 的 price→close 映射同款口径。 */
interface SpotHistory { savedAt: string; series: Record<string, { date: string; close: number }[]> }

function loadSpotHistory(): SpotHistory {
  try {
    const raw = sessionStorage.getItem(SPOT_HISTORY_SS)
    if (raw) {
      const d = JSON.parse(raw) as SpotHistory
      if (d && typeof d.series === 'object' && d.series) return d
    }
  } catch { /* ignore */ }
  return { savedAt: '', series: {} }
}

/** ref → 现货日线 bars（StockBar 形状，price→close 口径与服务端 A4 映射同款）。
 *改读服务端真源 GET /api/spot/daily（commodity_market spot-daily），
 * 不再用 sessionStorage 影子累积（对真实用户几乎永不可见）。会话内本地累积层保留作
 * 「当日新 bar 在服务端尚未落库前」的乐观补充（服务端 bars 优先，同日不覆盖）。
 *第二序列（SPOT-OIL 的 Brent 现货，/api/spot/daily 的 aux 字段）一并透出。 */
function useSpotHistory(): { primary: Record<string, StockBar[]>; aux: Record<string, { name: string; bars: StockBar[] }> } {
  const { items } = useSpot()
  const [server, setServer] = useState<Record<string, { bars: StockBar[]; aux?: { name: string; bars: StockBar[] } }>>({})
  const [hist, setHist] = useState<SpotHistory>(() => loadSpotHistory())
  // 服务端真源一次性拉取（仅需一次：商品列页面生命周期内 refs 固定）。
  // 失败/限流时 1.5s 后重试一次——与行情轮询共用 quotes 限流窗口，首拉偶发被限，
  // 静默失败会漏掉服务端历史、退回本地单根层，用户看到「刚开始累积」的错误文案。
  useEffect(() => {
    let stop = false
    const refs = COMMODITY_REFS.map((c) => c.ref).join(',')
    const load = (attempt: number) => {
      fetch(`/api/spot/daily?refs=${refs}`)
        .then(async (r) => {
          if (!r.ok) {
            if (!stop && attempt < 1) setTimeout(() => load(attempt + 1), 1500)
            return
          }
          const d = await r.json() as { daily?: Record<string, { bars?: { date: string; price: number }[]; aux?: { name?: string; bars?: { date: string; price: number }[] } }> }
          const map: Record<string, { bars: StockBar[]; aux?: { name: string; bars: StockBar[] } }> = {}
          for (const [ref, v] of Object.entries(d.daily ?? {})) {
            const bars = (v.bars ?? []).map((b) => ({ date: b.date, close: b.price }))
            const auxBars = (v.aux?.bars ?? []).map((b) => ({ date: b.date, close: b.price }))
            map[ref] = auxBars.length > 0 ? { bars, aux: { name: v.aux?.name ?? 'Brent 现货', bars: auxBars } } : { bars }
          }
          if (!stop) setServer(map)
        })
        .catch(() => {
          /* 服务端不可达时退回本地累积层 */
          if (!stop && attempt < 1) setTimeout(() => load(attempt + 1), 1500)
        })
    }
    load(0)
    return () => { stop = true }
  }, [])
  useEffect(() => {
    if (!items.length) return
    const next: SpotHistory = { ...hist, series: { ...hist.series } }
    let changed = false
    for (const { ref } of COMMODITY_REFS) {
      const it = spotItemForRef(items, ref)
      const price = it?.price ?? null
      const date = String(it?.date ?? '').slice(0, 10)
      if (price == null || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
      // 各品种用各自 item 的日期（多源化后不再统一用 items[0].date——
      // 原油 FRED 滞后 4 个工作日，用 ccmn 的当日日期会把滞后值错标成今日价）
      const bars = next.series[ref] ?? []
      const last = bars.at(-1)
      if (last?.date === date) {
        if (last.close !== price) { last.close = price; changed = true }
      } else if (!last || date > last.date) {
        bars.push({ date, close: price })
        changed = true
      }
      next.series[ref] = bars
    }
    if (changed) {
      next.savedAt = new Date().toISOString()
      setHist(next)
      try { sessionStorage.setItem(SPOT_HISTORY_SS, JSON.stringify(next)) } catch { /* local only */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items])
  const out: Record<string, StockBar[]> = {}
  const auxOut: Record<string, { name: string; bars: StockBar[] }> = {}
  for (const { ref } of COMMODITY_REFS) {
    const s = server[ref]
    const l = hist.series[ref] ?? []
    if (s?.bars?.length) {
      // 服务端优先；本地仅补「服务端尚无的当日 bar」
      const sLast = s.bars.at(-1)?.date
      const extra = l.filter((b) => b.date > (sLast ?? ''))
      out[ref] = [...s.bars, ...extra]
    } else {
      out[ref] = l
    }
    if (s?.aux) auxOut[ref] = s.aux
  }
  return { primary: out, aux: auxOut }
}

/** 现货折线兜底图（TrendChart 同款：零新色值，红涨绿跌按首末价方向）。
 *支持第二序列（Brent 现货）并列——共享 y 域与日期 x 轴；
 *Brent 改点线（1.5 3，与喇叭口中值长虚线 3 3 视觉区分）+ 价格轴刻度
 * gridline（priceTicks/fmtTick/RULE 与个股喇叭口同款）。
 * C1 修复：此前两序列各自按索引铺满全宽，WTI 59 bars vs Brent 61 bars
 * （EIA 缺失日被过滤）→ 41 个索引位错日、价差视觉全是错日比较。现按 date 映射
 * 像素：两序列合成同一日期轴，序列在无值日断开（分段 polyline，不跨缺口连线）。 */
function SpotTrendChart({ bars, aux, name, unit }: { bars: StockBar[]; aux?: { name: string; bars: StockBar[] } | null; name?: string | null; unit?: string | null }) {
  const W = 320
  const H = 120
  // PAD.l 扩到 44（与共享绘图原语价格轴标签区同款几何）：左侧 3-4 个价格刻度
  // （最长「250,000」约 35px + 余量），图宽 320 不变、绘图区横向相应收窄
  const PAD = { t: 8, r: 4, b: 14, l: 44 }
  const auxBars = aux?.bars?.length ? aux.bars : []
  const closes = [...bars.map((b) => b.close), ...auxBars.map((b) => b.close)]
  if (!closes.length) return null
  const min = Math.min(...closes)
  const max = Math.max(...closes)
  const span = max - min || 1
  const y = (v: number) => PAD.t + (1 - (v - min) / span) * (H - PAD.t - PAD.b)
  // 价格轴刻度（3-4 个自适应）+ 水平 gridline（priceTicks/fmtTick/RULE 与个股喇叭口
  // 同款单一真源——同站两套图口径统一，商品图也能读出数值水平）。
  // 小数位随步长自适 + 撞串剔除（共享绘图原语同款）
  const ticks = priceTicks(min, max)
  const tickStep = tickStepOf(ticks)
  const shownTicks = dedupeTicks(ticks, tickStep)
  // 共享日期轴：两序列日期的并集升序，x 由日期在轴上的下标决定（长度差不再错位）
  const axis = [...new Set([...bars.map((b) => b.date), ...auxBars.map((b) => b.date)])].sort()
  const axisIdx = new Map(axis.map((d, i) => [d, i]))
  const x = (date: string) => axis.length > 1
    ? PAD.l + (axisIdx.get(date)! / (axis.length - 1)) * (W - PAD.l - PAD.r)
    : PAD.l + (W - PAD.l - PAD.r) / 2
  // 序列分段：在共享轴上日期不连续的相邻点之间断开（无值日不连线）
  const segments = (series: StockBar[]): StockBar[][] => {
    const segs: StockBar[][] = []
    let cur: StockBar[] = []
    for (const b of series) {
      if (cur.length && axisIdx.get(b.date)! !== axisIdx.get(cur.at(-1)!.date)! + 1) {
        segs.push(cur)
        cur = []
      }
      cur.push(b)
    }
    if (cur.length) segs.push(cur)
    return segs
  }
  const line = (seg: StockBar[]) => seg.map((b) => `${x(b.date).toFixed(1)},${y(b.close).toFixed(1)}`).join(' ')
  const first = bars[0]
  const last = bars.at(-1)!
  const up = last.close >= first.close
  const hasAux = auxBars.length > 1
  const auxLast = auxBars.at(-1)
  // hover 吸附点（ChartHover 同款范式）：共享日期轴每根日期一个点，tooltip 同时读出
  // 双序列当日各自的值（缺失序列跳过）——多序列图 hover 不再只报一条线。
  const showYear = axis[0].slice(0, 4) !== axis.at(-1)!.slice(0, 4)
  const primByDate = new Map(bars.map((b) => [b.date, b.close]))
  const auxByDate = new Map(auxBars.map((b) => [b.date, b.close]))
  const hoverPts = axis.map((d) => {
    const pv = primByDate.get(d)
    const av = auxByDate.get(d)
    const parts = [fmtAxisDate(d, showYear)]
    if (pv != null) parts.push(`${name ?? '现货'} ${fmtSpotPrice(pv, unit)}${unit ? ` ${unit}` : ''}`)
    if (av != null) parts.push(`${aux!.name} ${fmtSpotPrice(av, unit)}${unit ? ` ${unit}` : ''}`)
    return { x: x(d), y: y(pv ?? av!), title: parts.join(' · ') }
  })
  // 最新点标注：主序列墨点 + 值签右对齐（与共享绘图原语
  // 最高/最低价签同款几何）；第二序列 brass 点 + 「Brent 95.29」式值签，两签贴太近错开。
  const lastLabelY = y(last.close) - 4 < 12 ? y(last.close) + 12 : y(last.close) - 4
  const auxLabelY = hasAux && auxLast ? (y(auxLast.close) + 10 < lastLabelY + 11 ? lastLabelY + 11 : y(auxLast.close) + 10) : null
  const auxShort = hasAux ? aux!.name.replace(/\s*现货\s*$/, '') : ''
  return (
    <div className="relative mt-2">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`现货价走势：${name ?? '现货'} ${fmtSpotPrice(last.close, unit)}${unit ? ` ${unit}` : ''}${hasAux && auxLast ? `，${aux!.name} ${fmtSpotPrice(auxLast.close, unit)}${unit ? ` ${unit}` : ''}` : ''}，日期 ${axis[0]} 至 ${axis.at(-1)}`}>
        {/* 水平 gridline（rule 细线，与价格轴刻度对齐；与个股喇叭口同款——gridline 在
 价格线之前画，价格线盖在网格之上不抢线） */}
        {shownTicks.map((t) => (
          <line
            key={t}
            x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)}
            stroke={CHART_COLORS.RULE} strokeWidth="0.5" opacity="0.6"
          />
        ))}
        {/* 价格轴刻度（左侧，与个股喇叭口同款 fmtTick 自适应量级） */}
        {shownTicks.map((t) => (
          <text key={`tick-${t}`} x={PAD.l - 6} y={y(t) + 3} textAnchor="end" className="fill-ink2" fontSize="9">
            {fmtTick(t, tickStep)}
          </text>
        ))}
        {segments(bars).map((seg, i) => (
          <polyline key={`w-${i}`} points={line(seg)} fill="none" stroke={up ? '#B93526' : '#16725A'} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {hasAux && segments(auxBars).map((seg, i) => (
          <polyline key={`b-${i}`} points={line(seg)} fill="none" stroke="#7A5E1C" strokeWidth="1" strokeDasharray="1.5 3" strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {/* 最新点标注：主序列墨点 / 第二序列 brass 点（纸色描边，与生成日黑点同款） */}
        <circle cx={x(last.date)} cy={y(last.close)} r="2.5" fill={CHART_COLORS.INK} stroke={CHART_COLORS.PAPER} strokeWidth="1" />
        {hasAux && auxLast && (
          <circle cx={x(auxLast.date)} cy={y(auxLast.close)} r="2.5" fill="#7A5E1C" stroke={CHART_COLORS.PAPER} strokeWidth="1" />
        )}
        <text x={W - PAD.r} y={lastLabelY} textAnchor="end" className="fill-ink" fontSize="9" fontWeight="600">
          {fmtSpotPrice(last.close, unit)}
        </text>
        {hasAux && auxLast && auxLabelY != null && (
          <text x={W - PAD.r} y={auxLabelY} textAnchor="end" className="fill-ink2" fontSize="9">
            {auxShort} {fmtSpotPrice(auxLast.close, unit)}
          </text>
        )}
      </svg>
      {/* 全点 hover（双序列当日值 + 日期）：最近邻吸附 + 即时 tooltip + 竖参考线，
 共享 ChartHover 层（触屏可拖读） */}
      <ChartHover points={hoverPts} viewW={W} viewH={H} lineTop={PAD.t} lineBottom={H - PAD.b} />
      {hasAux && (
        <div className="mt-0.5 flex justify-end gap-3 text-[11px] text-ink2">
          <span className="flex items-center gap-1">
            <span className={cn('inline-block h-px w-4', up ? 'bg-up' : 'bg-down')} aria-hidden />{name ?? '现货'} {fmtSpotPrice(last.close, unit)}
          </span>
          <span className="flex items-center gap-1">
            {/* Brent 点线图例（border-dotted 与图中 1.5 3 点线同款；中值=长虚线 3 3，
 视觉可区分） */}
            <span className="inline-block h-px w-4 border-t border-dotted border-brass" aria-hidden />
            {aux!.name}{auxLast ? ` ${fmtSpotPrice(auxLast.close, unit)}${unit ? ` ${unit}` : ''}` : ''}
          </span>
        </div>
      )}
      <div className="mt-1 flex justify-between text-[11px] text-ink2">
        <span>{fmtDateMD(axis[0])}</span>
        <span>{fmtDateMD(axis.at(-1)!)}</span>
      </div>
      <p className="mt-0.5 text-right text-[11px] tabular-nums text-ink2">
        {fmtSpotPrice(first.close, unit)} → {fmtSpotPrice(last.close, unit)}{unit ? ` ${unit}` : ''}
      </p>
    </div>
  )
}

export default function CommodityPane({
  stories, mobile, tabs, freshIds, selectedPredKey, onSelectPred, onTickerClick,
}: {
  /** 全部 commodity-SPOT-* 专题 story（/api/state 下发；无专题的品种只有实体无 story） */
  stories: Story[]
  /** 移动端单栏模式（内部三段切换 + 底部 tab） */
  mobile?: boolean
  /** 1024-1279 中宽：列表 + 主区（概览/事件线顶部 tab 切换，与个股中宽同款） */
  tabs?: boolean
  freshIds: Set<string>
  selectedPredKey: string | null
  onSelectPred: (k: string) => void
  onTickerClick: (ticker: string) => void
}) {
  const [sp, setSp] = useSearchParams()
  const { items, down, fetchedAt } = useSpot()
  const { primary: barsMap, aux: auxMap } = useSpotHistory()
  const [q, setQ] = useState('')
  const [mobilePane, setMobilePane] = useState<'list' | 'overview' | 'events'>('list')

  // 品种行：现货有价按 |涨跌额| 降序，无现货排后（ref 字母序）
  const rows = useMemo(() => {
    const list = COMMODITY_REFS.map((c) => ({ ...c, item: spotItemForRef(items, c.ref) }))
    list.sort((a, b) => {
      if (!a.item && !b.item) return a.ref.localeCompare(b.ref)
      if (!a.item) return 1
      if (!b.item) return -1
      return Math.abs(b.item.change ?? 0) - Math.abs(a.item.change ?? 0)
    })
    const kw = q.trim().toLowerCase()
    return kw ? list.filter((r) => r.label.toLowerCase().includes(kw) || r.ref.toLowerCase().includes(kw)) : list
  }, [items, q])

  // 选中态：URL ?ref= 优先（刷新/分享直达）；缺失时默认选列表第一行（涨跌序，与个股
  // 默认选中同口径）——rows 就绪后写入 URL 一次（此后 URL 为真源，不再漂移）。
  const refParam = sp.get('ref')
  // 默认 ref 只写一次 URL：StrictMode/价格刷新会让 effect 再跑，旧实现连续 replace
  // 同一 query，1024 下被 verify 视为「execution context destroyed by navigation」。
  const defaultRefWritten = useRef<string | null>(null)
  const ref = useMemo(() => {
    if (refParam && COMMODITY_REFS.some((c) => c.ref === refParam)) return refParam
    return rows[0]?.ref ?? COMMODITY_REFS[0].ref
  }, [refParam, rows])
  useEffect(() => {
    // 缺失或无效 ref 一律自动修正为默认品种并更新 URL
    // 分享 ?ref=BAD 的链接不再「URL 是 BAD、打开却是默认品种」的错位。
    if (rows.length > 0) {
      const valid = Boolean(refParam) && COMMODITY_REFS.some((c) => c.ref === refParam)
      // **缺省 ref 不写 URL**（保持 /terminal/commodity 稳定，避免首屏
      // navigation 打断 verify/宿主滚动）；只有显式传入非法 ?ref=BAD 才 replace 修正。
      // 默认品种仍按 rows[0] 选中，标题落「大宗商品」；点选后 URL 才带 ref。
      if (refParam && !valid) {
        const target = rows[0].ref
        if (defaultRefWritten.current === target) return
        defaultRefWritten.current = target
        setSp({ ref: target }, { replace: true })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refParam, rows.length])

  // 选中品种故事（id 形态 commodity-SPOT-*；无专题 → null）
  const story = useMemo(() => stories.find((s) => s.id === `commodity-${ref}`) ?? null, [stories, ref])
  const item = spotItemForRef(items, ref)
  // 概览头涨跌件判据（同源，见文件头 注）：展示位（量纲档+升位保底）→ 展示值 →
  // 方向，与列表行 / SpotBoard / StoryPage 兜底行共用 spotChangeDisplay 一次派生。
  const chg = item?.change == null ? null : spotChangeDisplay(item.change, item.unit)
  const spotErr = spotErrorForRef(down, ref)
  const bars = useMemo(() => barsMap[ref] ?? [], [barsMap, ref])
  // 第二序列（原油 Brent，/api/spot/daily 的 aux）：常显数值行在走势图各路径下都渲染
  // （①——此前有预测走独立图表时整页无 Brent 文本
  // 图例只存在于无预测的折线兜底路径）。
  const auxSeries = auxMap[ref] ?? null
  const auxLastBar = auxSeries?.bars?.at(-1) ?? null
  const auxPrevBar = auxSeries && auxSeries.bars.length > 1 ? auxSeries.bars.at(-2)! : null
  // 第二序列单位：AU/AG/PD 的 LBMA 美元口径不能沿用主序列 ccmn 人民币单位（档 2）
  const auxUnit = { 'SPOT-OIL': '美元/桶', 'SPOT-AU': '美元/盎司', 'SPOT-AG': '美元/盎司', 'SPOT-PD': '美元/盎司' }[ref] ?? item?.unit ?? null
  // 第二序列（Brent 等）涨跌件同样判据同源（+ 精度口径）：差额按 auxUnit
  // 的展示位（量纲档 + 升位保底）折算展示值 → 方向；括号内百分数按 1 位各自折算（两者精度
  // 不同，各按自己的展示值定正负号，% 类口径不在本次范围）。
  const auxDiff = auxLastBar && auxPrevBar ? auxLastBar.close - auxPrevBar.close : null
  const auxChg = auxDiff == null ? null : spotChangeDisplay(auxDiff, auxUnit)
  const auxPctDv = auxPrevBar && auxPrevBar.close > 0 && auxDiff != null
    ? toDisplayValue((auxDiff / auxPrevBar.close) * 100, 1)
    : null
  // .2 弃权外显：终端密集列短版 + 完整句进 title。
  // 无专题品种（story=null）没有判据可算——按「该品种暂无动态」如实说，不冒充「没把握」。
  const forecastEmpty = useMemo(
    () => (story ? forecastEmptyText(story) : { short: '暂无预测（该品种暂无动态）', long: '该品种暂无专题动态，暂不生成预测。' }),
    [story],
  )

  // 多源同图（data-pipeline）：选中 ref 时聚合拉取 /api/commodity/prices
  // （只读、本地内存缓存 5 分钟）。返回 ≥2 条有值序列 → MultiSourcePriceChart（日频左轴/
  // 月频右轴双轴 + legend）；否则回退既有 SpotTrendChart（单/双日频）——端点不可达或
  // 未聚合品种（仅 spot-daily、无月频/期货源）自动走回退，不阻塞原路径。
  const multiCache = useRef<Record<string, { at: number; series: MultiPriceSeries[] }>>({})
  const [multiSeries, setMultiSeries] = useState<MultiPriceSeries[] | null>(null)
  useEffect(() => {
    let stop = false
    const hit = multiCache.current[ref]
    if (hit && Date.now() - hit.at < 5 * 60_000) {
      setMultiSeries(hit.series)
      return
    }
    setMultiSeries(null)
    fetch(`/api/commodity/prices?ref=${ref}`)
      .then(async (r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (stop) return
        const s = Array.isArray(d?.series) ? d.series : []
        multiCache.current[ref] = { at: Date.now(), series: s }
        setMultiSeries(s)
      })
      .catch(() => { /* 端点不可达：回退既有图路径 */ })
    return () => { stop = true }
  }, [ref])

  const pick = (r: string) => {
    setSp({ ref: r }, { replace: false })
    setMobilePane('overview')
  }

  // ── 第二列：品种列表 ──────────────────────────────────────────────────────
  const listPane = (
    <div className={cn('flex h-full min-h-0 flex-col border-r border-rule bg-paper', !mobile && 'w-[220px] shrink-0')}>
      <div className="border-b border-rule p-2">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜品种名"
          aria-label="搜索商品品种"
          className="w-full rounded-none border border-rule bg-paper px-2 py-1 text-[12px] text-ink outline-none transition placeholder:text-ink2/70 focus:border-blue/60"
        />
      </div>
      {/* pb-4：移动端滚动链——列表滚动区底留白（页签栏上方 16px） */}
      <ul className="min-h-0 flex-1 overflow-y-auto pb-4">
        {rows.map((r) => {
          const sel = r.ref === ref
          // 判据同源（+ 精度口径）：按该品种展示位（量纲档 + 极小值
          // 升位保底，上限锁死 1 位）折算展示值 → 方向/箭头/颜色/正负号，全部由
          // spotChangeDisplay 一次派生——与 SpotBoard / StoryPage 兜底行逐字同源。
          const chg = r.item?.change == null ? null : spotChangeDisplay(r.item.change, r.item.unit)
          const err = spotErrorForRef(down, r.ref)
          return (
            <li key={r.ref} className="border-b border-rule/60 last:border-b-0">
              <button
                type="button"
                onClick={() => pick(r.ref)}
                aria-current={sel ? 'page' : undefined}
                className={cn(
                  'relative flex w-full items-center gap-1.5 px-2 py-1.5 text-left transition hover:bg-paper2/70',
                  sel && 'bg-paper2 font-semibold',
                )}
              >
                {sel && <span className="absolute left-0 top-0 h-full w-[3px] bg-up" aria-hidden />}
                <span className="shrink-0 text-[12px] font-semibold text-ink">{r.label}</span>
                <span className="shrink-0 font-mono text-[11px] text-ink2">{r.ref.replace('SPOT-', '')}</span>
                <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums">
                  {r.item ? (
                    <span
                      className={cn(chg ? DIRECTION_META[chg.direction].textCls : 'text-ink2', 'tabular-nums')}
                      title={`${fmtSpotPrice(r.item.price ?? 0, r.item.unit)} ${r.item.unit ?? ''}（${r.item.date}）`}
                    >
                      {chg ? chg.text : '—'}{chg && chg.number !== '' && r.item.unit ? ` ${r.item.unit}` : ''}
                    </span>
                  ) : err ? (
                    /* C4：源熔断/失败（服务端 down 占位）——诚实
 三态之一「数据源暂时故障」，与「未覆盖」分家，不再说「不是故障」 */
                    <span className="text-ink2" title={`${err.source ?? '现货源'}暂时故障，稍后自动重试`}>数据源暂时故障</span>
                  ) : (
                    <span className="text-ink2" title="现货数据源暂未收录该品种报价">数据源未覆盖</span>
                  )}
                </span>
              </button>
            </li>
          )
        })}
        {rows.length === 0 && (
          <li className="px-3 py-5 text-center text-[12px] text-ink2">没有匹配的品种</li>
        )}
      </ul>
      <div className="border-t border-rule px-2 py-1 text-[11px] text-ink2">
        {/* 原「现货日更 · {items[0].date}」单一日期与滞后品种
 （原油 FRED 滞后数日）同屏自相矛盾——去单一日期，各品种日期见行内口径注行 */}
        {COMMODITY_REFS.length} 种 · 现货报价
      </div>
    </div>
  )

  // ── 第三列：现货价头 + 图 + 喇叭口 + 预测 ────────────────────────────────────
  const cur = COMMODITY_REFS.find((c) => c.ref === ref)
  const overviewPane = (
    /* 桌面固定 460px；中宽 tab 模式去固定宽铺满主区（1024 下原右侧 244px 空白），
 边框只给桌面并排形态（tab 模式外层已带 border-r，避免双线）。 */
    /* pt-3 pb-4：滚动链——概览滚动区底留白，移动端末块不被底部 tab 遮 */
    <div className={cn('h-full min-h-0 overflow-y-auto bg-paper px-3 pt-3 pb-4', !mobile && !tabs && 'w-[460px] shrink-0 border-r border-rule')}>
      <header className="flex items-baseline gap-2">
        <span className="rounded-none border border-brass/40 bg-brass/10 px-1.5 py-0.5 font-mono text-[12px] font-bold text-brass-deep">{ref}</span>
        <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink" title={cur?.label}>{cur?.label}</h2>
        {item ? (
          <>
            <span className="shrink-0 tabular-nums text-[14px] font-bold text-ink">
              {fmtSpotPrice(item.price ?? 0, item.unit)}
              <span className="ml-0.5 text-[11px] font-normal text-ink2">{item.unit ?? ''}</span>
            </span>
            {chg && (
              <span className={cn('shrink-0 tabular-nums text-[12px] font-semibold', DIRECTION_META[chg.direction].color)}>
                {chg.text}
              </span>
            )}
          </>
        ) : (
          /* C4 三态：正常价 / 数据源暂时故障（服务端 down 占位）/
 数据源未覆盖（永久无源）——原「不是故障」文案删除 */
          <span className="shrink-0 text-[12px] text-ink2" title={spotErr ? `${spotErr.source ?? '现货源'}暂时故障，稍后自动重试` : '现货数据源暂未收录该品种报价'}>
            {fetchedAt == null && !spotErr ? '现货加载中…' : spotErr ? '数据源暂时故障' : '数据源未覆盖'}
          </span>
        )}
      </header>
      {item && (
        <p className="mt-1 text-[11px] text-ink2">{(item.note ?? '长江有色现货 · 日更')} · {item.date ?? ''}</p>
      )}
      {/* ①：Brent 数值可读性——双序列品种常显第二序列名称+最新值
 +日期+涨跌（红涨绿跌），喇叭口与走势图路径下都渲染（无障碍同样可读）。 */}
      {auxSeries && auxLastBar && (
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4">
          <span className="flex items-center gap-1 font-semibold text-ink">
            <span className="inline-block h-px w-4 border-t border-dashed border-brass" aria-hidden />
            {auxSeries.name}
          </span>
          <span className="tabular-nums text-ink">
            {fmtSpotPrice(auxLastBar.close, auxUnit)}{auxUnit ? ` ${auxUnit}` : ''}
          </span>
          <span className="tabular-nums text-ink2">{fmtDateMD(auxLastBar.date)}</span>
          {auxChg && auxPrevBar && auxLastBar.close !== auxPrevBar.close && (
            <span className={cn('tabular-nums font-semibold', DIRECTION_META[auxChg.direction].color)}>
              {auxChg.text}
              {auxPctDv != null && `（${auxPctDv > 0 ? '+' : ''}${auxPctDv.toFixed(1)}%）`}
            </span>
          )}
        </p>
      )}

      {/* 现货价图：纯日线折线（多序列并列 / 第二序列补位 / 单序列兜底）。
 bars 长度动态显示：>1 有历史→走势图；=1 只有一根→不渲染图区
 （诚实标注 删累积文案）；=0→未收录/加载中。
 第二序列（原油 Brent）经 aux 点线并列，图例标注口径。
 档 2：AU/AG/PD 主序列（ccmn 人民币）从接入日起才累积、尚无图，
 而 LBMA 美元序列已回填 5 年——主序列 <2 根时以 aux 序列代为主图（名称/单位
 随 aux 口径，诚实标注），主序列成形后自动切回双序列并列。 */}
      {multiSeries && multiSeries.filter((s) => s.points.length > 1).length >= 2 ? (
        <MultiSourcePriceChart series={multiSeries} />
      ) : bars.length > 1 ? (
        <SpotTrendChart bars={bars} aux={auxMap[ref]} name={SPOT_CHART_NAME_OVERRIDE[ref] ?? item?.label} unit={item?.unit} />
      ) : auxSeries && auxSeries.bars.length > 1 ? (
        <SpotTrendChart bars={auxSeries.bars} aux={null} name={auxSeries.name} unit={auxUnit} />
      ) : bars.length > 0 ? null : (
        <div className="mt-2 rounded-none border border-rule bg-paper2/40 px-3 py-6 text-center">
          {/* C4 三态：无 bars 且源故障 → 暂时故障（诚实），否则未收录 */}
          <p className="text-[12px] text-ink2">{spotErr ? '数据源暂时故障 · 稍后重试' : fetchedAt == null ? '现货价加载中…' : '该品种现货数据暂未收录'}</p>
        </div>
      )}

      {story ? (
        <PendingList story={story} selectedKey={selectedPredKey} onSelect={onSelectPred} />
      ) : (
        <div className="mt-4 border-t border-rule pt-3">
          <h3 className="text-[11px] font-bold tracking-wider text-ink2">待验证预测</h3>
          {/* .2 弃权外显：无专题品种没有判据可算——短版如实说「该品种暂无动态」，
 完整句进 title；不写伪动作/概率数字/内部黑话 */}
          <p className="mt-2 text-[11px] leading-4 text-ink2" title={forecastEmpty.long}>{forecastEmpty.short}</p>
        </div>
      )}
    </div>
  )

  // ── 第四列：事件线（无专题品种 → 空态） ──────────────────────────────────────
  const eventsPane = story ? (
    <EventsPane
      key={`ev-${story.id}`}
      story={story}
      freshIds={freshIds}
      selectedPredKey={selectedPredKey}
      onSelectPred={onSelectPred}
      onTickerClick={onTickerClick}
      kindLabel="该品种"
    />
  ) : (
    <div className={cn('h-full min-h-0 overflow-y-auto bg-paper px-3 pt-3 pb-4', !mobile && 'flex-1')}>
      <p className="rounded-none border border-rule bg-paper/70 px-4 py-8 text-center text-[12px] text-ink2">
        该品种暂无专题事件。品种价格历史与商品新闻正在积累中。
      </p>
    </div>
  )

  // 移动端：内部三段切换 + 底部 tab
  if (mobile) {
    const tabsDef = [
      { id: 'list' as const, label: '品种', disabled: false },
      { id: 'overview' as const, label: '概览', disabled: false },
      { id: 'events' as const, label: '事件线', disabled: !story },
    ]
    return (
      /* 移动端滚动链（与 StockTerminal MobileTerminal 同款）：内容
 区 + 各 pane 包装改 flex-col，否则 pane 根部 min-h-0 overflow-y-auto 链条断裂、
 内容撑高被外层裁掉（底部 tab 下的内容滚不到） */
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex min-h-0 flex-1 flex-col">
          <div className={cn('flex h-full flex-col', mobilePane !== 'list' && 'hidden')}>{listPane}</div>
          <div className={cn('flex h-full flex-col', mobilePane !== 'overview' && 'hidden')}>{overviewPane}</div>
          <div className={cn('flex h-full flex-col', mobilePane !== 'events' && 'hidden')}>{eventsPane}</div>
        </div>
        <nav aria-label="商品栏目切换（移动端）" className="flex shrink-0 border-t border-rule bg-paper">
          {tabsDef.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={t.disabled}
              aria-current={mobilePane === t.id ? 'page' : undefined}
              onClick={() => { if (!t.disabled) setMobilePane(t.id) }}
              className={cn(
                'flex-1 border-r border-rule px-2 py-2.5 text-center text-[12px] transition last:border-r-0',
                mobilePane === t.id ? 'bg-paper2 font-semibold text-ink' : 'text-ink2 hover:text-ink',
                t.disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </div>
    )
  }

  // 中宽（1024-1279）：列表 + 主区顶部 tab（概览/事件线）。
  // pane 只区分 events/非 events（初始 'list' 视为概览——品种行点击后已切 overview）。
  if (tabs) {
    const tabPane = mobilePane === 'events' ? 'events' : 'overview'
    return (
      <section aria-label="大宗商品" className="flex min-h-0 flex-1 bg-paper">
        {listPane}
        <div className="flex min-h-0 flex-1 flex-col border-r border-rule bg-paper">
          <div className="flex shrink-0 items-center gap-1 border-b border-rule px-2 py-1.5" role="tablist" aria-label="商品主区切换">
            {(['overview', 'events'] as const).map((p) => (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={tabPane === p}
                disabled={p === 'events' && !story}
                onClick={() => { if (!(p === 'events' && !story)) setMobilePane(p) }}
                className={cn(
                  'rounded-none border px-2.5 py-1 text-[11px] transition',
                  tabPane === p ? 'border-brass font-semibold text-brass' : 'border-transparent text-ink2 hover:text-ink',
                  p === 'events' && !story && 'cursor-not-allowed opacity-50',
                )}
              >
                {p === 'overview' ? '概览' : '事件线'}
              </button>
            ))}
          </div>
          {tabPane === 'overview' ? overviewPane : eventsPane}
        </div>
      </section>
    )
  }

  // 桌面：220 / 460 / flex-1 三段并排
  return (
    <section aria-label="大宗商品" className="flex min-h-0 flex-1 bg-paper">
      {listPane}
      {overviewPane}
      {eventsPane}
    </section>
  )
}
