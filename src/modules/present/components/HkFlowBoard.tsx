/**
 * 港股资金与沽空（① 的端面板）：
 * 把港交所每日市场说明里的 **量能（主板成交额）· 空头强度（沽空占成交）· 市场宽度（涨/跌家数）
 * · 逐股沽空榜**摆成一块。分析结论是「模型与读者都看不见分母端」——跌势里最常被问的两件事
 * （成交是放是缩、空头在加还是在回补）此前站内一个数据源都没有，本面板就是这两问的读数。
 *
 * 数据源：GET /api/market/flows?days=30（游客可读；港交所每日市场说明，日频，T+0 收盘后更新）。
 * 取数器照抄 RegimeBoard 的既有范式：模块级 60s TTL + in-flight 去重
 * （同屏/同页挂两块只打一次端点，TTL 内拿到同一个对象引用）；**失败不缓存**——一次网络抖动
 * 不该被钉死 60s。本面板只有一个消费方，故缓存留在文件内、不新开 lib（并行改动期少碰共享文件）。
 *
 * 口径（**本面板最容易读错的地方，逐条写清**）：
 * · 沽空占成交 = 沽空金额 ÷ 当日**全市场**成交额（港交所/研报口径，0~1）——头条、图中曲线、
 * 近 5 日均值全部用这一口径；
 * · shortRatioCovered = 沽空金额 ÷ **有沽空数据的股票成交额之和**（可沽空池口径：分母剔除了
 * 不可沽空标的，实测同日 19.50% vs 21.58%）。两个百分比**不可互换**，故本面板**不把它们
 * 并排裸摆**：可沽空池口径只出现在头条 title 与脚注里，且每次出现都带自己的分母定义；
 * 逐股榜的「占该股成交」是第三种口径（个股），行内以「该股」二字区分。
 * · hsi / hscei 是**收盘点位**（说明 MARKET HIGHLIGHTS 段），不是涨跌幅——故不着红绿，
 * 也绝不与涨跌家数混读。
 *
 * 诚实态（沿用 RegimeBoard 的约定）：
 * · 端点不可用 / 响应形状不对 → 「港股资金数据暂时不可用」，**不写**「暂无数据」
 * （那等于说接口通了、只是没内容，是假话）；
 * · 200 但确实没有行 → 「暂无港股资金数据。」（与失败态分开说，两种状态不混用）；
 * · latest 为 null 但 rows 非空 → 头条用序列最后一行兜底，并在日期旁标「（历史值）」
 * （值是真的，但它不是最新一日载荷，不标出来会被当成当日值读）；
 * · 单个数为 null → 「—」（不摆 0、不猜一个数出来）。
 *
 * 375px：头条格 grid-cols-1（≥sm 两列、≥lg 四列），图 viewBox 宽度 = 实测容器宽 + w-full
 * （恒零横向溢出），沽空榜行内代码 min-w-0 + truncate、金额/占比 shrink-0。
 * 两幅迷你图**上下叠**而非并排：并排时每幅只剩 ~150px，日期轴与柱宽都读不了；上下叠 + 两图
 * 共用同一套 x 几何（同一组竖线、日期标只写一份）既保住两条序列，也保住窄屏可读性。 */
import { useEffect, useState, type ReactNode } from 'react'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate, fmtDateMD } from '@/modules/present/lib/dates'
import { toDisplayValue } from '@/modules/present/lib/direction'
import { CHART_COLORS, useBoxWidth } from '@/modules/present/components/chartPrimitives'

const { INK, INK2, PAPER, RULE } = CHART_COLORS

// ── 契约类型（**本文件局部定义**：与 /api/sectors、/api/regime 同批并行接入，不进共享 type
// 文件，免得两个工程师改同一处；字段名/可空性逐字对齐服务端下发形状）────────────────────
interface FlowRow {
  day: string
  turnover: number | null
  /** 沽空金额 / 当日**全市场**成交额（0~1）——不是可沽空池口径，见文件头「口径」段 */
  shortRatio: number | null
  adv: number | null
  dec: number | null
  /** 南向资金净买入（港元；正=净买入，负=净卖出）。 补：东财 RPT_MUTUAL_DEAL_HISTORY
 * （MUTUAL_TYPE=006 南向合计），与港交所字段同日合并——**接口原始单位是百万元，服务端已换算成港元**。 */
  sbNetBuy?: number | null
  /** 南向成交额（港元） */
  sbTurnover?: number | null
  /** 南向成交 / 主板成交额（0~1，研报口径：9/22 = 44.5%） */
  sbShare?: number | null
}

/** 逐股沽空（`shortByCode` 的值）：ratio = 该股沽空金额 / 该股当日成交额。 */
interface FlowCode {
  shortTurnover: number
  turnover: number
  ratio: number | null
}

/** 最新一日载荷（只有它有逐股明细；历史行只有市场级四项）。 */
interface FlowLatest extends FlowRow {
  /** 沽空金额（港元） */
  shortTurnover: number | null
  /** 沽空 / **可沽空池**成交（与 shortRatio 口径不同，别混用——见文件头） */
  shortRatioCovered: number | null
  unchanged: number | null
  /** 恒生指数**收盘点位**（非涨跌幅） */
  hsi: number | null
  /** 恒生中国企业指数**收盘点位**（非涨跌幅） */
  hscei: number | null
  shortByCode: Record<string, FlowCode>
}

interface FlowsPayload {
  rows: FlowRow[]
  latest: FlowLatest | null
}

// ── 展示常量与格式化（词与色全部取现有 token / CHART_COLORS，零新造色值）──────────────
/** 回看天数：与后端默认值一致（服务端上限 120；本面板的序列对照与迷你图按 30 个交易日设计）。 */
const DAYS = 30

/** 总额与占比的小数位：市场级金额（亿）取 0 位——249214259580 → 「2492 亿」（与
 * server/hkex-daily.mjs buildHkFlowPrompt 的 yi 同款，模型看到的数与本面板逐字一致）；
 * 个股金额（亿）取 2 位（3367000000 → 「33.67 亿」）；占比恒 1 位（0.195 → 「19.5%」，
 * 0.543 → 「54.3%」——与后端 prompt 的 pct 同款）。 */
const YI_MARKET_DIGITS = 0
const YI_STOCK_DIGITS = 2
const PCT_DIGITS = 1

/** 港元金额 → 「x 亿」。null / 非有限值 → 「—」（不美化、不猜）。 */
function fmtYi(v: number | null, digits: number): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${(v / 1e8).toFixed(digits)} 亿`
}

/** 0~1 比率 → 百分数；null → 「—」。**不做 v > 1 折叠**（rate 类那套）；此处入参口径固定。 */
function fmtPct(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${(v * 100).toFixed(PCT_DIGITS)}%`
}

/** 指数收盘点位（千分位 + 2 位）；null → 「—」。点位不是涨跌，故不着红绿。 */
function fmtLevel(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** 带符号百分数：**先按展示精度（1 位）折算、再由展示值定正负号**——站内硬规则（src/modules/present/lib/direction.ts）：
 * 「数字四舍五入后与符号打架」（`+0.04%` 印成 `+0.0%`）是已修事故，不在这里重犯；
 * 折算后为 0 不带号（`+0.0%` 是假方向）。 */
function signedPct(v: number): string {
  const d = toDisplayValue(v, PCT_DIGITS)
  const body = Math.abs(d).toFixed(PCT_DIGITS)
  return d > 0 ? `+${body}%` : d < 0 ? `-${body}%` : `${body}%`
}

// ── 取数（模块级 60s 缓存 + in-flight 去重；形态照抄 RegimeBoard）──
/** 缓存 TTL：60s（与 /api/regime、/api/index/quotes 的刷新节奏及服务端读缓存同档）。 */
const TTL_MS = 60_000

let cache: { at: number; payload: FlowsPayload } | null = null
let inflight: Promise<FlowsPayload | null> | null = null

/** 响应 → 前端载荷；形状不对（非对象 / rows 不是数组）→ null = 取数失败（渲染诚实不可用态）。
 * 宽容只做在**可空性与脏行**上：缺 day 的行丢掉（归不了属）、金额缺失的逐股行丢掉（排不了榜），
 * 绝不用默认值顶替——顶替出来的 0 会让「无数据」变成「沽空为零」这种反向假话。 */
function normPayload(body: unknown): FlowsPayload | null {
  if (!body || typeof body !== 'object') return null
  const o = body as Record<string, unknown>
  if (!Array.isArray(o.rows)) return null
  const num = (v: unknown): number | null => {
    if (v == null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const rowOf = (v: unknown): FlowRow | null => {
    if (!v || typeof v !== 'object') return null
    const r = v as Record<string, unknown>
    const day = str(r.day).trim()
    if (!day) return null // 认不出是哪一天的行不进序列（日期轴/对照日都靠它）
    return {
      day, turnover: num(r.turnover), shortRatio: num(r.shortRatio), adv: num(r.adv), dec: num(r.dec),
      // 南向资金：白名单必须显式带上，否则归一化会把新字段静默丢掉
      // （该组件此前已因同类原因吞过服务端新字段；契约加字段时**这里要同步**）
      sbNetBuy: num(r.sbNetBuy), sbTurnover: num(r.sbTurnover), sbShare: num(r.sbShare),
    }
  }
  const rows = (o.rows as unknown[]).flatMap((raw) => {
    const r = rowOf(raw)
    return r ? [r] : []
  })
  // 升序是渲染前提（x 轴方向、5 行前对照、末行兜底全按序列方向读）。服务端已按 day 升序下发
  // （server/hkex-daily.mjs readHkFlowRows 末尾显式 sort），这里再排一次是**防契约漂移**：
  // 倒序/乱序进来会让折线来回折返、把「区间首日」认成最新一天——那是图在说假话，比多一次排序贵得多。
  rows.sort((a, b) => a.day.localeCompare(b.day))
  const latest = ((): FlowLatest | null => {
    const raw = o.latest
    if (!raw || typeof raw !== 'object') return null
    const m = raw as Record<string, unknown>
    const r = rowOf(raw)
    if (!r) return null
    const codes = (m.shortByCode && typeof m.shortByCode === 'object' ? m.shortByCode : {}) as Record<string, unknown>
    const shortByCode: Record<string, FlowCode> = {}
    for (const [code, v] of Object.entries(codes)) {
      if (!v || typeof v !== 'object') continue
      const c = v as Record<string, unknown>
      const shortTurnover = num(c.shortTurnover)
      const turnover = num(c.turnover)
      // 缺金额的行进不了榜（榜单按金额降序，缺金额没有位置；不拿 0 补一个假名次）
      if (shortTurnover == null || turnover == null) continue
      shortByCode[code] = { shortTurnover, turnover, ratio: num(c.ratio) }
    }
    return {
      ...r, // r 来自 rowOf，已含 sbNetBuy/sbTurnover/sbShare
      shortTurnover: num(m.shortTurnover),
      shortRatioCovered: num(m.shortRatioCovered),
      unchanged: num(m.unchanged),
      hsi: num(m.hsi),
      hscei: num(m.hscei),
      shortByCode,
    }
  })()
  return { rows, latest }
}

/** 同步读缓存（TTL 内）——首帧就渲染，不留「加载中」闪跳；未命中/过期 → null。 */
function cachedFlows(): FlowsPayload | null {
  return cache && Date.now() - cache.at < TTL_MS ? cache.payload : null
}

/** 取数（TTL 内先读缓存 + in-flight 去重）。失败/非 200/形状不对 → null；**失败不入缓存**。 */
function loadFlows(): Promise<FlowsPayload | null> {
  const c = cachedFlows()
  if (c) return Promise.resolve(c)
  if (inflight) return inflight
  const p = fetch(`/api/market/flows?days=${DAYS}`)
    .then(async (r) => {
      if (!r.ok) return null
      const body = await r.json().catch(() => null)
      const payload = normPayload(body)
      if (payload) cache = { at: Date.now(), payload }
      return payload
    })
    .catch(() => null)
    .finally(() => { inflight = null })
  inflight = p
  return p
}

/** 三态（payload 只在 ok 态存在——判别联合让渲染层免掉非空断言）。 */
type LoadState =
  | { status: 'loading'; payload: null }
  | { status: 'error'; payload: null }
  | { status: 'ok'; payload: FlowsPayload }

// ── 头条派生（口径与对照日全部在这里定，渲染层只读结果）────────────────────────────
/** 头条数据源 + 是否历史值。latest = market_flows 里 day 最大的那行（与 rows 末行恒同日，
 * 服务端同读一张表），故两者口径一致、可以互相兜底；但兜底**必须留痕**（stale）。 */
interface Headline {
  latest: FlowLatest
  /** true = 没有 latest 载荷、值来自序列最后一行 → 渲染侧标「（历史值）」 */
  stale: boolean
}

function headlineOf(p: FlowsPayload): Headline | null {
  if (p.latest) return { latest: p.latest, stale: false }
  const last = p.rows.at(-1)
  if (!last) return null
  // 序列行没有逐股明细/可沽空池口径（契约如此）→ 补 null（补的是**缺席**，不是 0）
  return {
    latest: { ...last, shortTurnover: null, shortRatioCovered: null, unchanged: null, hsi: null, hscei: null, shortByCode: {} },
    stale: true,
  }
}

/** 成交额对照：与 **5 行前**（≈5 个交易日前）比，取法与 server/hkex-daily.mjs buildHkFlowPrompt
 * 逐字一致（`list[len-6]`）——本面板与注入模型的锚点用同一个对照日，两处不会各说各话。
 * 序列不足 6 行时退到**序列首日**（仍是「另一天」；否则会算出「较 0 日前 +0%」这种噪音）。
 * 对照日缺成交额 / 成交额为 0 → null（不编一个变化率出来）。 */
function turnoverChange(rows: FlowRow[]): { pct: number; back: number; ref: FlowRow } | null {
  const last = rows.at(-1)
  if (!last || last.turnover == null || !(last.turnover > 0)) return null
  const idx = rows.length >= 6 ? rows.length - 6 : 0
  const ref = rows[idx]
  if (!ref || ref.day === last.day || ref.turnover == null || !(ref.turnover > 0)) return null
  return { pct: ((last.turnover - ref.turnover) / ref.turnover) * 100, back: rows.length - 1 - idx, ref }
}

/** 与**序列首日**的对照（仅在 title 里给，供读者看更长基期的量能变化）；不足两天 / 首日缺额 → null。 */
function firstVs(rows: FlowRow[]): { pct: number; ref: FlowRow } | null {
  const last = rows.at(-1)
  const first = rows[0]
  if (!last || !first || rows.length < 2 || first.day === last.day) return null
  if (first.turnover == null || !(first.turnover > 0) || last.turnover == null || !(last.turnover > 0)) return null
  return { pct: ((last.turnover - first.turnover) / first.turnover) * 100, ref: first }
}

/** 近 5 日沽空占比均值（窗口 = 末 5 行，只计有值的日，**含最新一日**——与 server 的
 * `list.slice(-5).filter(Number.isFinite)` 同口径）。无值 → null（不写「近 0 日均」）。 */
function shortAvg(rows: FlowRow[]): { avg: number; n: number } | null {
  const vals = rows
    .slice(-5)
    .map((r) => r.shortRatio)
    .filter((v): v is number => v != null && Number.isFinite(v))
  if (!vals.length) return null
  return { avg: vals.reduce((s, v) => s + v, 0) / vals.length, n: vals.length }
}

// ── 迷你图几何（自绘 SVG，零依赖；画法照站内既有迷你图：viewBox 宽 = 实测容器宽）────────
/** 两图共用一套纵向几何（同 plot 高 + 同 x 比例）→ 竖线在两图间纵向对齐，日期标只写一份。 */
const CHART_H = 64
const CHART_PAD = { t: 8, r: 6, b: 13, l: 28 }
/** 未量到容器宽时的兜底 viewBox 宽（首帧；量到后立刻按实宽重画，与站内既有迷你图同款）。 */
const MIN_VIEW_W = 300

/** 一行日期 → 毫秒（UTC）。契约里 day 恒为 YYYY-MM-DD，解析不了返回 null。 */
function dayMs(day: string): number | null {
  const t = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(t) ? t : null
}

/**
 * x 轴定位：按**日期比例**（同站内既有迷你图的理由——缺口 = 几何空白，不把「跳了一个交易日 /
 * 少了一天」画成「相邻两天」）。日期不可解析 / 只有一天（零跨度）→ 退回等距（不猜）。
 * 契约里 day 恒可解析，这条回退只是防御，故不额外加提示（渲染结果对单点/等距同样成立）。 */
function xsOf(rows: FlowRow[], plotL: number, plotW: number): number[] {
  const n = rows.length
  if (n === 0) return []
  const ms = rows.map((r) => dayMs(r.day))
  const t0 = ms[0]
  const tLast = ms[n - 1]
  if (n > 1 && t0 != null && tLast != null && tLast > t0 && ms.every((v) => v != null)) {
    const span = tLast - t0
    const out: number[] = []
    for (let i = 0; i < n; i++) {
      const t = ms[i]
      out.push(t == null ? plotL : plotL + ((t - t0) / span) * plotW)
    }
    return out
  }
  if (n === 1) return [plotL + plotW / 2]
  return rows.map((_, i) => plotL + (i / (n - 1)) * plotW)
}

/** 轴刻度下标：按可用宽度取 2–5 个、恒含首末，相邻像素间距 < 34px 时丢弃靠前者（宁少勿叠字；
 * 判据与站内既有迷你图同款）。这组下标同时是两图的**竖线位置**——轴与网格单一来源。 */
function labelIdxOf(rows: FlowRow[], xs: number[], plotW: number): number[] {
  const n = rows.length
  if (n === 0) return []
  if (n === 1) return [0]
  const want = Math.max(2, Math.min(5, Math.floor(plotW / 80) + 1))
  const picked = [...new Set(Array.from({ length: want }, (_, k) => Math.round((k * (n - 1)) / (want - 1))))]
  const kept: number[] = []
  for (const i of picked) {
    if (!kept.length || xs[i] - xs[kept[kept.length - 1]] >= 34) kept.push(i)
  }
  // 末位恒在：轴右端没有日期，读者会把区间读错（同站内既有迷你图的收尾判据）
  const lastKept = kept[kept.length - 1]
  if (lastKept !== n - 1) {
    if (xs[n - 1] - xs[lastKept] >= 34) kept.push(n - 1)
    else if (kept.length > 1) kept[kept.length - 1] = n - 1
  }
  return kept
}

interface ChartGeom {
  viewW: number
  plotW: number
  plotH: number
  xs: number[]
  labelIdx: number[]
}

/** 区间内该序列一天都没有 → 不画空轴，说明白「这一段没有数据」（与失败态仍是两回事）。 */
function ChartGap({ label, note }: { label: string; note: string }) {
  return (
    <p className="mt-1 text-[11px] leading-4 text-ink2">
      {label}：{note}
    </p>
  )
}

/** 两图共用的竖线刻度（同一组 x；两幅图各画一遍，纵向对齐成一条轴）。 */
function GridLines({ rows, geom }: { rows: FlowRow[]; geom: ChartGeom }) {
  return (
    <>
      {geom.labelIdx.map((i) => (
        <line
          key={`g-${rows[i].day}`}
          x1={geom.xs[i]}
          x2={geom.xs[i]}
          y1={CHART_PAD.t - 3}
          y2={CHART_H - CHART_PAD.b}
          stroke={RULE}
          strokeWidth="1"
        />
      ))}
    </>
  )
}

/** 主板成交额：迷你条形（自绘 rect）。深色柱 = 最新一个有数据的日子——与头条「最新一日」同指。 */
function TurnoverBars({ rows, geom }: { rows: FlowRow[]; geom: ChartGeom }) {
  const vals = rows.map((r) => r.turnover).filter((v): v is number => v != null && Number.isFinite(v) && v > 0)
  if (!vals.length) return <ChartGap label="主板成交额（亿港元）" note="本区间无成交额数据" />
  const max = Math.max(...vals)
  const min = Math.min(...vals)
  const base = CHART_PAD.t + geom.plotH
  const yOf = (v: number) => CHART_PAD.t + (1 - v / max) * geom.plotH
  // 柱宽：槽宽 × 0.7，且不超过「最小相邻间距」× 0.85（按日期比例定位时，缺口两侧的柱也不会叠）；
  // 宽屏上限 9px——30 根柱铺满整幅宽会变成粗色块，失去「迷你条形」的读法。
  let minGap = geom.plotW
  for (let i = 1; i < geom.xs.length; i++) minGap = Math.min(minGap, geom.xs[i] - geom.xs[i - 1])
  const barW = Math.max(1, Math.min(9, (geom.plotW / Math.max(1, rows.length)) * 0.7, minGap * 0.85))
  const lastIdx = rows.reduce((acc, r, i) => (r.turnover != null && r.turnover > 0 ? i : acc), -1)
  const lastVal = lastIdx >= 0 ? rows[lastIdx].turnover : null
  const aria = `主板成交额（亿港元）：${vals.length} 个交易日有数据，区间 ${fmtYi(min, YI_MARKET_DIGITS)} 至 ${fmtYi(max, YI_MARKET_DIGITS)}${lastVal == null ? '' : `，最新 ${fmtYi(lastVal, YI_MARKET_DIGITS)}`}`
  return (
    <div>
      {/* 图题即量纲（轴刻度只写数字，单位写在这里，免得每个刻度重复「亿」） */}
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] leading-4 text-ink2">主板成交额（亿港元）</span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">
          区间 {Math.round(min / 1e8)}–{Math.round(max / 1e8)}
        </span>
      </div>
      <svg viewBox={`0 0 ${geom.viewW} ${CHART_H}`} className="w-full" role="img" aria-label={aria}>
        <GridLines rows={rows} geom={geom} />
        <line x1={CHART_PAD.l} x2={geom.viewW - CHART_PAD.r} y1={base} y2={base} stroke={RULE} strokeWidth="1" />
        {/* y 轴只给上限与 0 两个刻度：迷你图摆密刻度只会挤掉柱子 */}
        <text x={CHART_PAD.l - 4} y={CHART_PAD.t + 3} textAnchor="end" className="fill-ink2" fontSize="9">
          {Math.round(max / 1e8)}
        </text>
        <text x={CHART_PAD.l - 4} y={base + 3} textAnchor="end" className="fill-ink2" fontSize="9">0</text>
        {rows.map((r, i) =>
          r.turnover == null || !(r.turnover > 0) ? null : (
            <rect
              key={r.day}
              x={geom.xs[i] - barW / 2}
              y={yOf(r.turnover)}
              width={barW}
              height={Math.max(0.6, base - yOf(r.turnover))}
              fill={i === lastIdx ? INK : INK2}
              fillOpacity={i === lastIdx ? 0.9 : 0.3}
            >
              <title>
                {`${fmtDate(r.day)} · 主板成交额 ${fmtYi(r.turnover, YI_MARKET_DIGITS)}港元${
                  r.adv == null || r.dec == null ? '' : ` · 涨/跌 ${r.adv}/${r.dec}`
                }`}
              </title>
            </rect>
          ),
        )}
      </svg>
    </div>
  )
}

/** 沽空占成交：迷你折线（自绘 polyline）。**缺数据的日留空、不连线**——跨缺口连一条线等于
 * 声称中间有数据；散点仍逐日画，读者能看出是「那天没数」而不是「那天是 0」。 */
function ShortRatioLine({ rows, geom }: { rows: FlowRow[]; geom: ChartGeom }) {
  // 0 是沽空占比的**合法值**（当日一股未沽空），故下界用 >= 0 收进来——把它当「无数据」扔掉，
  // 图会说「这段没有数据」，而事实是「这段沽空为零」，两句不是一回事。
  const vals = rows.map((r) => r.shortRatio).filter((v): v is number => v != null && Number.isFinite(v) && v >= 0)
  if (!vals.length) return <ChartGap label="沽空占成交（全市场口径）" note="本区间无沽空占比数据" />
  const max = Math.max(...vals)
  const min = Math.min(...vals)
  // 轴上限 = 最大值向上取到**最近的 5 个百分点**（0.1951 → 20%）：整轴刻度是个整数百分比，
  // 最高点也不会顶格；下界恒 0——沽空占比是「占成交的比例」，截断下界会把波动放大成假信号。
  const top = Math.max(0.05, (Math.ceil((max * 100) / 5) * 5) / 100)
  const yOf = (v: number) => CHART_PAD.t + (1 - Math.min(v, top) / top) * geom.plotH
  const base = CHART_PAD.t + geom.plotH
  const segs: { x: number; y: number }[][] = []
  let cur: { x: number; y: number }[] = []
  rows.forEach((r, i) => {
    if (r.shortRatio == null || !Number.isFinite(r.shortRatio)) {
      if (cur.length) segs.push(cur)
      cur = []
      return
    }
    cur.push({ x: geom.xs[i], y: yOf(r.shortRatio) })
  })
  if (cur.length) segs.push(cur)
  const lastIdx = rows.reduce((acc, r, i) => (r.shortRatio != null && Number.isFinite(r.shortRatio) ? i : acc), -1)
  const lastVal = lastIdx >= 0 ? rows[lastIdx].shortRatio : null
  const aria = `沽空占成交（全市场口径）：${vals.length} 个交易日有数据，区间 ${fmtPct(min)} 至 ${fmtPct(max)}${lastVal == null ? '' : `，最新 ${fmtPct(lastVal)}`}`
  return (
    <div className="mt-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] leading-4 text-ink2">沽空占成交（全市场口径）</span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">
          区间 {fmtPct(min)}–{fmtPct(max)}
        </span>
      </div>
      <svg viewBox={`0 0 ${geom.viewW} ${CHART_H}`} className="w-full" role="img" aria-label={aria}>
        <GridLines rows={rows} geom={geom} />
        <line x1={CHART_PAD.l} x2={geom.viewW - CHART_PAD.r} y1={base} y2={base} stroke={RULE} strokeWidth="1" />
        <text x={CHART_PAD.l - 4} y={CHART_PAD.t + 3} textAnchor="end" className="fill-ink2" fontSize="9">
          {fmtPct(top)}
        </text>
        <text x={CHART_PAD.l - 4} y={base + 3} textAnchor="end" className="fill-ink2" fontSize="9">0%</text>
        {segs.map((seg) =>
          seg.length < 2 ? null : (
            <polyline
              key={`s-${seg[0].x}-${seg[seg.length - 1].x}`}
              points={seg.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
              fill="none"
              stroke={INK}
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ),
        )}
        {rows.map((r, i) =>
          r.shortRatio == null || !Number.isFinite(r.shortRatio) ? null : (
            <circle
              key={`p-${r.day}`}
              cx={geom.xs[i]}
              cy={yOf(r.shortRatio)}
              r={i === lastIdx ? 2.4 : 1.5}
              fill={INK}
              stroke={i === lastIdx ? PAPER : 'none'}
              strokeWidth={i === lastIdx ? 1 : 0}
            >
              <title>{`${fmtDate(r.day)} · 沽空占成交 ${fmtPct(r.shortRatio)}（沽空金额 ÷ 当日全市场成交额）`}</title>
            </circle>
          ),
        )}
        {/* 日期标只在下面这幅写一份（两图共用同一套 x 几何，竖线已经把上下两幅对齐） */}
        {geom.labelIdx.map((i) => (
          <text
            key={`t-${rows[i].day}`}
            x={geom.xs[i]}
            y={CHART_H - 3}
            textAnchor={i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}
            className="fill-ink2"
            fontSize="9"
          >
            {fmtDateMD(rows[i].day)}
          </text>
        ))}
      </svg>
    </div>
  )
}

// ── 渲染件 ────────────────────────────────────────────────────────────────────
/** 头条一格（名称 / 值 / 小字补充）。title 挂在整格上——口径说明随数字一起到达鼠标与读屏。 */
function Stat({
  label,
  value,
  sub,
  title,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  title?: string
}) {
  return (
    <div className="min-w-0" title={title}>
      <div className="text-[11px] leading-4 text-ink2">{label}</div>
      <div className="font-mono text-[15px] leading-5 tabular-nums text-ink">{value}</div>
      {sub != null && <div className="mt-0.5 text-[11px] leading-4 text-ink2">{sub}</div>}
    </div>
  )
}

/** 沽空榜 Top 5（按 shortByCode[].shortTurnover 降序；ratio 为 null 显示「—」）。 */
function ShortBoard({ latest }: { latest: FlowLatest }) {
  const top = Object.entries(latest.shortByCode)
    .filter(([, v]) => Number.isFinite(v.shortTurnover) && v.shortTurnover > 0)
    .sort((a, b) => b[1].shortTurnover - a[1].shortTurnover)
    .slice(0, 5)
  return (
    <div className="border-b border-rule px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="font-serif text-[12px] font-bold tracking-[0.2em] text-ink">沽 空 榜 Top 5</h3>
        <span className="text-[11px] leading-4 text-ink2" title="沽空金额（亿港元）与「沽空占该股成交」均为个股口径，与上面的全市场口径不同。">
          按沽空金额降序 · 金额（亿港元）· 占该股成交
        </span>
      </div>
      {top.length === 0 ? (
        <p className="mt-1 text-[11px] leading-4 text-ink2">当日无逐股沽空明细（市场级数据仍在上方）。</p>
      ) : (
        <ol className="mt-1">
          {top.map(([code, v], i) => {
            const ratioTitle =
              v.ratio == null
                ? `${code} · 沽空占该股成交：无数据（该股当日成交额缺失或为 0）`
                : `${code} · 沽空占该股成交 ${fmtPct(v.ratio)} = 该股沽空 ${fmtYi(v.shortTurnover, YI_STOCK_DIGITS)} ÷ 该股当日成交 ${fmtYi(v.turnover, YI_STOCK_DIGITS)}（个股口径，与全市场口径不同）`
            return (
              <li key={code} className="flex items-baseline gap-2 border-t border-rule/60 py-0.5 first:border-t-0">
                <span className="w-3 shrink-0 font-mono text-[11px] tabular-nums text-ink2">{i + 1}</span>
                <span className="min-w-0 truncate font-mono text-[12px] tabular-nums text-ink" title={ratioTitle}>
                  {code}
                </span>
                <span className="ml-auto shrink-0 font-mono text-[12px] tabular-nums text-ink">
                  {fmtYi(v.shortTurnover, YI_STOCK_DIGITS)}
                </span>
                <span className="w-14 shrink-0 text-right font-mono text-[12px] tabular-nums text-ink" title={ratioTitle}>
                  {fmtPct(v.ratio)}
                </span>
              </li>
            )
          })}
        </ol>
      )}
      {/* 名称：本接口不下发（契约只有 shortTurnover / turnover / ratio 三个字段），故只列代码——
 要补名称得再打一个端点，那是另一个决定，不在这里拿代码猜名字。 */}
      <p className="mt-1 text-[11px] leading-4 text-ink2">代码 = 港交所报告代码（补零 4 位 + .HK）；本接口不下发名称，故不显示名称。</p>
    </div>
  )
}

function BoardView({ payload, head, boxRef, viewW }: {
  payload: FlowsPayload
  head: Headline
  boxRef: (el: HTMLDivElement | null) => void
  viewW: number
}) {
  const { latest: l, stale } = head
  const chg = turnoverChange(payload.rows)
  const vsFirst = firstVs(payload.rows)
  const avg = shortAvg(payload.rows)
  // 南向连续同向天数 + 累计（与 server/hkex-daily.mjs buildHkFlowPrompt 同一口径
  // 从最后一天往前数，遇到符号不同或缺失即停——「连续 N 日净买入」是研报的核心论据形态）
  const sb = (() => {
    const last = payload.rows[payload.rows.length - 1]?.sbNetBuy
    if (last == null || !Number.isFinite(last) || last === 0) return { streak: 0, cum: 0 }
    let streak = 0
    let cum = 0
    for (let i = payload.rows.length - 1; i >= 0; i--) {
      const v = payload.rows[i].sbNetBuy
      if (v == null || !Number.isFinite(v) || Math.sign(v) !== Math.sign(last)) break
      streak++
      cum += v
    }
    return { streak, cum }
  })()
  const sbStreak = sb.streak
  const sbCum = sb.cum
  const plotW = Math.max(60, viewW - CHART_PAD.l - CHART_PAD.r)
  const plotH = CHART_H - CHART_PAD.t - CHART_PAD.b
  const hasBars = payload.rows.some((r) => r.turnover != null && r.turnover > 0)
  const hasLine = payload.rows.some((r) => r.shortRatio != null && Number.isFinite(r.shortRatio))
  // x 几何只算一次：两幅图共用同一组 xs 与刻度下标（同一横轴、竖线对齐）
  const xs = xsOf(payload.rows, CHART_PAD.l, plotW)
  const geom: ChartGeom = { viewW, plotW, plotH, xs, labelIdx: labelIdxOf(payload.rows, xs, plotW) }
  // 成交额对照：**短基期（5 行前）与区间基期（序列首日）都给**——同一笔成交额在两种基期下可以
  // 读成「放量」或「缩量」，只给一个基期等于替读者选了一个结论（对照日的具体日期与金额在 title 里）。
  const cmpParts = [
    chg == null ? null : `较 ${chg.back} 日前 ${signedPct(chg.pct)}`,
    vsFirst == null ? null : `较首日 ${signedPct(vsFirst.pct)}`,
  ].filter((s): s is string => s != null)
  // 成交额 title：把「对照日是谁、序列首日是多少」讲全（基期不写清 = 让读者猜）
  const turnoverTitle = [
    '主板成交额 = 当日港股主板成交总额（港交所每日市场报告），全市场口径。',
    chg == null
      ? null
      : `较 ${chg.back} 行前（${fmtDate(chg.ref.day)} ${fmtYi(chg.ref.turnover, YI_MARKET_DIGITS)}）${signedPct(chg.pct)}；对照日取法与模型锚点（server/hkex-daily.mjs buildHkFlowPrompt）一致。`,
    vsFirst == null
      ? null
      : `较序列首日（${fmtDate(vsFirst.ref.day)} ${fmtYi(vsFirst.ref.turnover, YI_MARKET_DIGITS)}）${signedPct(vsFirst.pct)}。`,
    stale ? '最新一日载荷缺失，此处为序列最后一行（历史值）。' : null,
  ].filter((s): s is string => s != null).join('')
  // 沽空占比 title：两个口径在这里**逐字区分**（同屏并列两个百分比而不解释 = 让读者误读）
  const ratioTitle = [
    '沽空占成交（全市场口径）= 当日沽空金额 ÷ 当日全市场成交额（港交所口径），本面板头条与图中曲线都用这一口径。',
    l.shortTurnover == null || l.turnover == null
      ? null
      : `本日 ${fmtYi(l.shortTurnover, YI_STOCK_DIGITS)} ÷ ${fmtYi(l.turnover, YI_MARKET_DIGITS)} = ${fmtPct(l.shortRatio)}。`,
    l.shortRatioCovered == null
      ? null
      : `另有「可沽空池」口径 ${fmtPct(l.shortRatioCovered)} = 沽空金额 ÷ 有沽空数据的股票成交额之和（分母剔除了不可沽空标的，比全市场成交额小）——两个百分比口径不同，不可互换。`,
  ].filter((s): s is string => s != null).join('')
  return (
    <>
      {/* ① 最新一日头条：量能 / 空头强度 / 市场宽度（+ 指数收盘，有则显） */}
      <div className="grid grid-cols-1 gap-x-4 gap-y-2 border-b border-rule px-3 py-2 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="主板成交额（亿港元）"
          value={fmtYi(l.turnover, YI_MARKET_DIGITS)}
          sub={cmpParts.length ? cmpParts.join(' · ') : null}
          title={turnoverTitle}
        />
        <Stat
          label="沽空占成交（全市场口径）"
          value={fmtPct(l.shortRatio)}
          // 近 5 日均值：窗口内只有 n 天有值就写 n（不把 3 天说成 5 天）
          sub={avg == null ? null : `近 ${avg.n} 日均 ${fmtPct(avg.avg)}`}
          title={ratioTitle}
        />
        <Stat
          label="涨 / 跌家数"
          // 这一格是本面板唯一用红涨绿跌的地方（家数本身就是涨跌）；成交额变化与沽空占比**不着色**
          // ——它们不是涨跌，借用红绿会读成「成交涨了=利好」这类没有依据的暗示。
          value={
            l.adv == null && l.dec == null ? (
              '—'
            ) : (
              <>
                <span className="text-up">{l.adv == null ? '—' : l.adv.toLocaleString('en-US')}</span>
                <span className="text-ink2"> / </span>
                <span className="text-down">{l.dec == null ? '—' : l.dec.toLocaleString('en-US')}</span>
              </>
            )
          }
          sub={l.unchanged == null ? null : `平盘 ${l.unchanged.toLocaleString('en-US')}`}
          title="当日港股上涨 / 下跌家数（港交所每日市场报告）；红 = 涨、绿 = 跌（全站红涨绿跌）。平盘家数单列在小字里。"
        />
        {/* 南向资金：定价权维度。连续同向天数比单日数值更能说明问题——
 研报的核心论证就是「连续 12 个交易日净买入、累计 488.78 亿」。
 着色规则：这一格用红/绿表达**净买入/净卖出**（它是资金方向，等同涨跌语义），
 与「成交额变化」「沽空占比」刻意不着色区分开。 */}
        {l.sbNetBuy != null && (
          <Stat
            label="南向资金净买入"
            value={
              <span className={l.sbNetBuy >= 0 ? 'text-up' : 'text-down'}>
                {l.sbNetBuy >= 0 ? '+' : '−'}{fmtYi(Math.abs(l.sbNetBuy), 0)}
              </span>
            }
            sub={sbStreak >= 2 ? `连续 ${sbStreak} 日净${l.sbNetBuy >= 0 ? '买入' : '卖出'} · 累计 ${fmtYi(Math.abs(sbCum), 0)}` : null}
            title={`港股通（沪+深）南向资金当日净买入，数据源：东方财富沪深港通历史（MUTUAL_TYPE=006）。${l.sbShare != null ? `南向成交 ${fmtYi(l.sbTurnover ?? null, 0)}、占主板成交 ${fmtPct(l.sbShare)}。` : ''}红=净买入、绿=净卖出。`}
          />
        )}
        {(l.hsi != null || l.hscei != null) && (
          <Stat
            label="指数收盘"
            value={
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span>恒指 {fmtLevel(l.hsi)}</span>
                <span>国指 {fmtLevel(l.hscei)}</span>
              </span>
            }
            title="恒生指数 / 恒生中国企业指数收盘点位（非涨跌幅，故不着红绿）。"
          />
        )}
      </div>

      {/* ② 近 N 日迷你图（上下叠，共用同一套 x 几何）：量能与空头强度各一条序列 */}
      <div className="border-b border-rule px-3 pb-1 pt-2">
        <div ref={boxRef}>
          <TurnoverBars rows={payload.rows} geom={geom} />
          <ShortRatioLine rows={payload.rows} geom={geom} />
        </div>
        {(hasBars || hasLine) && (
          <p className="mt-0.5 text-[11px] leading-4 text-ink2">
            {hasBars && '柱 = 每日主板成交额（深色 = 最新一日）；'}
            {hasLine && '线 = 每日沽空占成交（全市场口径，缺数据的日留空、不连线）；'}
            竖线 = 日期刻度，两图共用同一横轴。
          </p>
        )}
      </div>

      {/* ③ 沽空榜 Top 5 */}
      <ShortBoard latest={l} />

      {/* ④ 口径脚注（**必须写全**：不写清，上面每个百分比都会被误读） */}
      <p className="px-3 py-1.5 text-[11px] leading-4 text-ink2">
        <span className="text-ink">口径：</span>
        沽空占成交 = 沽空金额 ÷ 当日<span className="font-semibold text-ink">全市场</span>成交额（港交所口径），本面板头条与图中曲线都用这一口径
        {l.shortRatioCovered != null && (
          <>
            ；另有「可沽空池」口径 {fmtPct(l.shortRatioCovered)} = 沽空金额 ÷ 有沽空数据的股票成交额之和（分母剔除了不可沽空标的），与全市场口径不可互换——两个百分比分母不同，不能互算
          </>
        )}
        。沽空榜的「占该股成交」= 该股沽空金额 ÷ 该股当日成交额，是<span className="font-semibold text-ink">个股</span>口径，既不等于全市场口径、也不等于可沽空池口径。
        数据源：港交所每日市场报告，日频，T+0 收盘后更新。
        {stale && ' 最新一日载荷缺失，头条为序列最后一行（历史值）。'}
      </p>
    </>
  )
}

export default function HkFlowBoard({ className }: { className?: string }) {
  const [state, setState] = useState<LoadState>(() => {
    const c = cachedFlows()
    return c ? { status: 'ok', payload: c } : { status: 'loading', payload: null }
  })
  // 量宽（首帧 0 → 量到后重渲染）；ref 落在**ok 态才挂载**的图上也没问题：回调 ref 换节点
  // 会重跑 effect（useBoxWidth 的既有行为），375px 与宽屏各按实宽画，恒零横向溢出。
  const { ref: boxRef, w: boxW } = useBoxWidth<HTMLDivElement>()
  const viewW = Math.max(MIN_VIEW_W, boxW)

  useEffect(() => {
    let alive = true
    const c = cachedFlows()
    if (c) {
      setState({ status: 'ok', payload: c })
      return () => { alive = false }
    }
    setState({ status: 'loading', payload: null })
    void loadFlows().then((payload) => {
      if (!alive) return
      setState(payload ? { status: 'ok', payload } : { status: 'error', payload: null })
    })
    return () => { alive = false }
  }, [])

  // 头条（含 asof）：只在 ok 态派生一次；空载荷（rows 与 latest 都没有）→ head 为 null = 空态
  const head = state.status === 'ok' ? headlineOf(state.payload) : null
  const asof = head ? fmtDate(head.latest.day) : ''

  return (
    <section className={cn('border border-rule bg-paper2/30', className)} aria-label="港股资金与沽空">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-3 py-1.5">
        <h2 className="whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">港 股 资 金 与 沽 空</h2>
        {asof && (
          <span
            className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-ink2"
            title={head?.stale
              ? '最新一日载荷缺失，头条值取自序列最后一行（历史值）。数据源：港交所每日市场报告，日频，T+0 收盘后更新。'
              : '数据截至日。数据源：港交所每日市场报告，日频，T+0 收盘后更新。'}
          >
            {asof}
            {head?.stale && '（历史值）'}
          </span>
        )}
      </div>
      {state.status === 'ok' ? (
        head ? (
          <BoardView payload={state.payload} head={head} boxRef={boxRef} viewW={viewW} />
        ) : (
          // 200 但没有行：与「暂时不可用」分开说（接口通了、确实没有内容）
          <p className="px-3 py-3 text-[11px] leading-4 text-ink2">暂无港股资金数据。</p>
        )
      ) : (
        // 失败不写「暂无数据」：那是在假装接口通了（前端约定，同 RegimeBoard）
        <p className="px-3 py-3 text-[11px] leading-4 text-ink2">
          {state.status === 'loading' ? '加载中…' : '港股资金数据暂时不可用。'}
        </p>
      )}
    </section>
  )
}
