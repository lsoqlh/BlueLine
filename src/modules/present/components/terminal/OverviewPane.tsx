/**
 * 四栏终端·第三列（460px）·个股概览：
 * 1) 行情头：ticker + 名称 + 现价涨跌
 * 2) 价格图：历史收盘走势（TrendChart，近 90 天 + 量能；图上不加现价点，现价只在行情头）
 * 3) 决策行（定位 / 催化 / 战绩）
 * 4) 基本面卡·概况块（默认收起，入口行 =「概况 · 行业/市值/PE 摘要 + 展开 ▾」，
 * data-block="fundamentals"）：展开态 = Part A 静态行（行业/市值/PE/52 周
 * 高低/现价——行业行先渲染，真源 snap.industry 缺失才降级）
 * 事件标签（只取最具体一个）；Part B LLM 分析（summary 顶行 + 6 sections 标题左/文本右截断
 * 2 行可展开）——事实行与 AI 分析内容一字不减（折叠 ≠ 删除）
 * 5) 待验证预测列表：只含事件预测
 * 6) 相关个股块（共引次数排序 + 共同动态标题 1-2 条，点击切股） */
import { useEffect, useMemo, useState } from 'react'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { fmtDate, fmtDateMD } from '@/modules/present/lib/dates'
import { exDividendNoteLabel, exDividendNoteTitle, exDividendUncoveredLabel, exDividendUncoveredTitle, latestPastExDividendDate, snapshotAsofState, snapshotAsOfLabel, snapshotAsOfTitle } from '@/modules/present/lib/marketAsof'
import type { StockBar, Story } from '@/types/news'
import { retryStockBars, useStockBars } from '@/modules/present/components/stockBars'
import { addCalendarDays, barUpDown, ChartHover, CHART_COLORS, dedupeTicks, fmtAxisDate, fmtTick, fmtVol, priceTicks, tickStepOf, WINDOW_DAYS } from '@/modules/present/components/chartPrimitives'
import { retryStockCloses, useStockCloses } from '@/modules/present/lib/stockCloseStore'
import { PRED_KEY } from '@/modules/present/components/PredictionFilterBar'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue } from '@/modules/present/lib/direction'
import { CONF_COLOR, CONF_LABEL, dueBadgeTitle, DUE_RULE_NOTE, forecastEmptyText, isTruncatedRationale, RATIONALE_COLLAPSE_TITLE, RATIONALE_EXPAND_TITLE, RATIONALE_EXPAND_TITLE_TRUNCATED, RATIONALE_TRUNCATED_MARK } from '@/modules/present/lib/predictions-ui'
import { CleanText, stripSrvText } from '@/modules/present/lib/cleanText'
import { MISSING_ABSENT, MISSING_UNAVAILABLE } from '@/modules/present/lib/emptyCopy'
import { tagLabel } from '@/data/mockData'
import WatchStar from '@/modules/present/components/WatchStar'
import { useIaOpen } from '@/modules/present/lib/iaOpen'
import { useNews } from '@/modules/present/store/newsStore'
import { stockCategoryOf, stockNameOf, useStockSnapshot } from './terminalData'
import { withCurrency } from '@/modules/present/lib/exchange'
import { fetchScreenerMovers, type ScreenerMovers } from './StockListPane'
import LayerAttributionCard from './LayerAttributionCard'
import { useLayerSignals } from '@/modules/present/lib/layerSignalsFeed'
import ProjectProfileCard from './ProjectProfileCard'
import FinancialTable from './FinancialTable'
import DecisionStrip from './DecisionStrip'
import { fmtPrice } from '@/modules/present/components/portfolio/format'

/** 涨跌幅零近邻处理（0.04% 曾被 toFixed 显示成「-0.0%」）：
 * |pct| < 0.05 视为 0，避免负零观感；再按 digits 位折算（负零归一 0），返回**展示值**
 * ——即「屏幕上将要显示的那个数」。
 *零近邻归零 + 精度折算都在本函数，**着色判据必须同源**——
 * 调用方一律 `displayPctValue` → `directionOfDisplayValue` 定方向/箭头/颜色，
 * 禁止再拿原始真值判 up/down（原 `headUp = (headPct ?? 0) >= 0`: -0.03 显示 `+0.00%`
 * 却着绿 ▼；+0.001 显示 `+0.00%` 却着红 ▲）。 */
export function displayPctValue(pct: number, digits: 1 | 2): number {
  const v = Math.abs(pct) < 0.05 ? 0 : pct
  return toDisplayValue(v, digits)
}

/** 带符号百分比串：正号只给**展示值 > 0** 的档（0/四舍五入成 0 → `0.00%`，不带 +/−）。 */
export function fmtPctSigned(pct: number, digits: 1 | 2): string {
  const v = displayPctValue(pct, digits)
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`
}

/** 公司 logo 404 降级负缓存（会话级，模块级 Set）：后端 /api/stock/logo 端点落地前
 * 全部请求 404，浏览器默认不缓存 404——同 ticker 每挂载一次就重发一次会放大请求
 * （列表 55 行 × 切分类）。同 ticker 失败一次本会话不再请求；后端端点落地 + 页面刷新后
 * 即自然恢复。export 供 StockListPane 行 logo 同缓存共用（同口径单一真源）。 */
export const logoFailed = new Set<string>()

/** 公司 logo（契约 GET /api/stock/logo?symbol=XXX，后端批同发；返回 PNG 或 404）。
 * 加载失败/404 静默降级为无图（onError 卸载、不留占位——ticker 章本身承载识别）。
 * alt="" 纯装饰（ticker 文字就在旁边，不重复读屏）。 */
function StockLogo({ ticker, size, className }: { ticker: string; size: number; className?: string }) {
  const [ok, setOk] = useState(!logoFailed.has(ticker))
  if (!ticker || !ok) return null
  return (
    <img
      src={`/api/stock/logo?symbol=${encodeURIComponent(ticker)}`}
      alt=""
      width={size}
      height={size}
      onError={() => { logoFailed.add(ticker); setOk(false) }}
      className={cn('shrink-0 rounded object-contain', className)}
      style={{ width: size, height: size }}
    />
  )
}

/** 大数缩写（亿/万，与 StoryPage fmtBig 同口径）；非正值（0/脏值）视为缺失。 */
function fmtBig(v?: number | null): string | null {
  if (v == null || !Number.isFinite(v) || v <= 0) return null
  const abs = Math.abs(v)
  if (abs >= 1e12) return `${(v / 1e12).toFixed(2)} 万亿`
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  return v.toLocaleString('en-US', { maximumFractionDigits: 0 })
}

/** 历史收盘折线（无锚点/缺口时的行情兜底图）。
 *「价格图统一」：共享绘图原语同款网格 + 左侧价格轴
 * （niceStep/priceTicks/fmtTick 同源单一真源）+ ChartHover 全点 hover 日期价格。
 * caption 为中性走势说明。 */
function TrendChart({ bars, caption }: { bars: StockBar[]; caption: string }) {
  const W = 320
  const H = 120
  // PAD.l = 44：左侧价格轴标签区（最长刻度「950,000」约 35px + 余量）
  const PAD = { t: 8, r: 4, b: 14, l: 44 }
  // 窗口口径与共享绘图原语同常量（3 个月）：兜底图只画最近
  // WINDOW_DAYS 日历日的 bars；窗口内不足 2 根（稀疏旧史）退回全量
  const windowed = bars.filter((b) => b.date >= addCalendarDays(bars.at(-1)!.date, -WINDOW_DAYS))
  const winBars = windowed.length >= 2 ? windowed : bars
  // 量能带（与共享绘图原语同款口径：有成交量才撑高 +VOL_H
  // 无 volume 的 bars 保持原 120 几何；着色 barUpDown 同源）
  const VOL_H = 30
  const volMax = winBars.reduce((mx, b) => {
    const v = Number(b.volume)
    return Number.isFinite(v) && v > 0 ? Math.max(mx, v) : mx
  }, 0)
  const hasVolume = volMax > 0
  const viewH = hasVolume ? H + VOL_H : H
  const closes = winBars.map((b) => b.close)
  const rawMin = Math.min(...closes)
  const rawMax = Math.max(...closes)
  const span = rawMax - rawMin || 1
  // 两侧各留 5% 呼吸（与全站走势图同口径）
  const min = rawMin - span * 0.05
  const max = rawMax + span * 0.05
  const x = (i: number) => PAD.l + (i / (winBars.length - 1)) * (W - PAD.l - PAD.r)
  // 价格区几何恒按 H（120）算——量能带只在 viewBox 底部多撑一截
  const y = (v: number) => PAD.t + (1 - (v - min) / (max - min)) * (H - PAD.t - PAD.b)
  const pts = closes.map((c, i) => `${x(i).toFixed(1)},${y(c).toFixed(1)}`).join(' ')
  const first = winBars[0]
  const last = winBars.at(-1)!
  const up = last.close >= first.close
  // 刻度小数位随步长自适 + 撞串剔除兜底（共享绘图原语同款单一真源）
  const ticks = priceTicks(min, max)
  const tickStep = tickStepOf(ticks)
  const shownTicks = dedupeTicks(ticks, tickStep)
  const axisShowYear = first.date.slice(0, 4) !== last.date.slice(0, 4)
  const fmt = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 })
  // hover 吸附点（共享 ChartHover 层）；有量能带时 title 追加当日成交量
  const hoverPts = winBars.map((b, i) => ({
    x: x(i),
    y: y(b.close),
    title: `${fmtAxisDate(b.date, axisShowYear)} · 收盘 ${fmt(b.close)}${fmtVol(b.volume) ? ` · 量 ${fmtVol(b.volume)}` : ''}`,
  }))
  return (
    <div className="relative mt-2">
      <svg viewBox={`0 0 ${W} ${viewH}`} className="w-full" role="img" aria-label={`走势：${first.date} → ${last.date}（近 90 天收盘）${hasVolume ? '，附当日成交量柱' : ''}`}>
        {/* 水平 gridline + 左侧价格轴（共享绘图原语同款 rule 细线 / ink2 刻度文字） */}
        {shownTicks.map((t) => (
          <line key={`g-${t}`} x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke={CHART_COLORS.RULE} strokeWidth="0.5" opacity="0.6" />
        ))}
        {shownTicks.map((t) => (
          <text key={`t-${t}`} x={PAD.l - 6} y={y(t) + 3} textAnchor="end" className="fill-ink2" fontSize="9">
            {fmtTick(t, tickStep)}
          </text>
        ))}
        <polyline points={pts} fill="none" stroke={up ? CHART_COLORS.UP : CHART_COLORS.DOWN} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
        {/* 量能条（薄柱条，与共享绘图原语同款着色/透明度；基线 viewH-6、最大柱高 VOL_H-8） */}
        {hasVolume && winBars.map((b, i) => {
          const vol = Number(b.volume)
          if (!(vol > 0)) return null
          const upDown = barUpDown(winBars, i)
          const bh = Math.max(1, (vol / volMax) * (VOL_H - 8))
          const spacing = (W - PAD.l - PAD.r) / Math.max(1, winBars.length - 1)
          const bw = Math.max(1, Math.min(6, spacing * 0.6))
          return (
            <rect
              key={`vol-${b.date}`}
              x={x(i) - bw / 2}
              y={viewH - 6 - bh}
              width={bw}
              height={bh}
              fill={upDown === null ? CHART_COLORS.INK : upDown ? CHART_COLORS.UP : CHART_COLORS.DOWN}
              fillOpacity={upDown === null ? 0.3 : 0.55}
            />
          )
        })}
      </svg>
      {/* 全点 hover（日期+价格+量）：共享 ChartHover 最近邻吸附 + 即时 tooltip + 竖参考线 */}
      <ChartHover points={hoverPts} viewW={W} viewH={viewH} lineTop={PAD.t} lineBottom={H - PAD.b} />
      <div className="mt-1 flex justify-between text-[11px] text-ink2">
        <span>{fmtDateMD(first.date)}</span>
        <span>{fmtDateMD(last.date)}</span>
      </div>
      {/* 折线颜色说明——走势线颜色 = 窗口（近 90 天）整体涨跌，
 与行情头当日涨跌徽章不同源；文案与实现逻辑一字不差（见 trendUp 计算） */}
      <p className="mt-0.5 text-[11px] text-ink2">
        走势线颜色 = 近 90 天涨跌（红涨绿跌）{caption ? ` · ${caption}` : ''}
      </p>
    </div>
  )
}

/** 行业降级：事件标签里最具体的一个（排除纯通用根），不带并列长串。 */
const GENERIC_TAG_ROOTS = new Set(['markets', 'business', 'finance'])
function industryFromTags(tags: string[]): string | null {
  const specific = tags.filter((t) => !GENERIC_TAG_ROOTS.has(t.split('.')[0]))
  const pool = specific.length ? specific : tags
  if (!pool.length) return null
  const pick = pool.reduce((a, b) => (b.length > a.length ? b : a), pool[0])
  return tagLabel(pick)
}

/** 行业单语 guard：行业行只显示一个值，datapro 中文优先、
 * Yahoo 英文兜底、再降级事件标签中文；若数据源自身返回中英混串（如「铜 Copper」）
 * 只取 CJK 段——同一股票绝不并排混显两种语言。 */
function monoIndustry(value: string | null): string | null {
  if (!value) return null
  const hasCjk = /[一-鿿]/.test(value)
  const hasLatin = /[A-Za-z]/.test(value)
  if (!hasCjk) return value
  if (!hasLatin) return value
  // 中英混串：优先 CJK 连续段（datapro 中文行业为主值，英文多为其后缀）
  const cjkRun = value.match(/[一-鿿·、（）()\s-]+/)?.[0]?.trim()
  return cjkRun || value.split(/[A-Za-z]/)[0].trim() || value
}

/** 基本面卡·概况块：
 * label 左、value 右，紧凑终端风。
 * Part A 静态行；行业行真源链：快照 industry（datapro→Yahoo 兜底）到位前显示
 * 「…」，绝不让事件标签抢跑冒充（0857.HK 曾显示「中东」——事件标签里最具体的是地理标签）；
 * 快照加载完成且确无 industry 字段才降级事件标签；快照请求失败（429/超时）→「—」不冒充。
 * 其余行异步数据到位再填（未到位显示「…」）。「现价」行已去（去重：行情头已有现价）。
 * 折叠形态：头行常驻「概况 · 行业/市值/PE 摘要 + 展开 ▾」（min-h 36px 命中区），
 * data-block="fundamentals" 机检锚点；事实行（行业/总市值/PE TTM/52 周高低）只在展开态渲染，
 * 行情头不动、内容一字不减（折叠 ≠ 删除，1 次点击可达）。 */
function FundamentalsCard({
  story, snap, snapLoaded, snapFailed, analysisOpen, onToggleAnalysis,
}: {
  story: Story
  snap: ReturnType<typeof useStockSnapshot>['snap']
  snapLoaded: boolean
  snapFailed: boolean
  /** AI 分析全文展开态（受控 + 记忆：lib/iaOpen） */
  analysisOpen: boolean
  onToggleAnalysis: () => void
}) {
  // 概况块折叠态：单块、无跨块联动、无需跨刷新记忆 → 受控 state 每次回默认态
  const [open, setOpen] = useState(false)
  const industryTag = useMemo(() => industryFromTags(story.tags ?? []), [story.tags])
  const industry = useMemo(() => {
    if (snap?.industry) return monoIndustry(snap.industry) // 真源：datapro 行业（快照契约 additive 字段）
    if (!snapLoaded) return null // 加载中 → 「…」
    if (snapFailed) return null // 快照拿不到（429/超时）→ 「—」，不用标签冒充
    return industryTag // 快照成功且确无行业 → 事件标签兜底（无行业时兜底）
  }, [snap, snapLoaded, snapFailed, industryTag])

  const rows: { label: string; value: string | null; loading: boolean }[] = [
    { label: '行业', value: industry, loading: !snapLoaded },
    // 市值按市场标币种（`.SS/.SZ→CNY、.HK→HKD、.AX→AUD
    // 裸码→USD`，见 lib/exchange.currencyOf）；未知市场不标（诚实）。
    { label: '总市值', value: withCurrency(fmtBig(snap?.marketCap), story.tickers?.[0]), loading: !snapLoaded },
    { label: 'PE TTM', value: snap?.pe != null && snap.pe > 0 ? snap.pe.toFixed(1) : null, loading: !snapLoaded },
    {
      label: '52 周高低',
      value: snap?.fiftyTwoWeekHigh != null && snap?.fiftyTwoWeekLow != null
        ? `${snap.fiftyTwoWeekLow.toLocaleString('en-US', { maximumFractionDigits: 2 })} ~ ${snap.fiftyTwoWeekHigh.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
        : null,
      loading: !snapLoaded,
    },
  ]

  // 摘要行（折叠态常驻口径，：非空、无 truncate、折叠↔展开逐字相等）：行业 · 市值 · PE。
  // 三值均缺 → 两个诚实空态**分开**（A-3 措辞收敛）：请求成功但确无字段 = 类①「本来就没有」；
  // 快照请求失败（429/超时）= 类②「暂时取不到，稍后重试」——原实现一律「暂无基本面数据」，
  // 把「取不到」说成「没有」。加载中 → 「…」（按钮同时禁用，见下）。
  const mcap = withCurrency(fmtBig(snap?.marketCap), story.tickers?.[0])
  const peText = snap?.pe != null && snap.pe > 0 ? `PE ${snap.pe.toFixed(1)}` : null
  const summary = [industry, mcap, peText].filter((v): v is string => Boolean(v)).join(' · ')
    || (!snapLoaded ? '…' : snapFailed ? MISSING_UNAVAILABLE.fundamentals : MISSING_ABSENT.fundamentals)

  return (
    /* 首屏压缩 A2：卡头行/列表行行距 py-1 → py-0.5（27 → 23 行高，
 形状/字号/顺序不动，仅密度） */
    <div className="mt-2 border border-rule bg-paper2/40">
      {/* 概况块：头行整行可点；快照未落地前禁用（同深档卡先例，机检等待非失败）
 ——防「…」→ 真值在折叠↔展开比对窗口内翻字（逐字相等）。 */}
      <div data-block="fundamentals" data-state={open ? 'expanded' : 'collapsed'}>
        <button
          type="button"
          aria-expanded={open}
          disabled={!snapLoaded}
          onClick={() => setOpen((v) => !v)}
          title={open ? '收起概况：行业/市值/PE 等事实行收起' : '展开概况：行业/市值/PE/52 周高低事实行'}
          className={cn(
            'flex min-h-[36px] w-full items-center gap-2 px-2.5 text-left disabled:cursor-default',
            open && 'border-b border-rule',
          )}
        >
          <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">概况</span>
          {/* 摘要行不 truncate（硬规则）：装不下换行，不截断（break-words 兜底长英文行业名） */}
          <span data-lineage className="inline-block min-w-0 flex-1 break-words text-[11px] text-ink2">{summary}</span>
          {snapLoaded && <span className="shrink-0 text-[11px] text-ink2">{open ? '收起 ▴' : '展开 ▾'}</span>}
        </button>
        {open && (
          <dl className="px-2.5 py-1">
            {rows.map((r) => (
              <div key={r.label} className="flex items-baseline justify-between gap-3 border-b border-rule/40 py-0.5 last:border-b-0">
                <dt className="shrink-0 text-[11px] text-ink2">{r.label}</dt>
                <dd
                  className={cn(
                    'min-w-0 truncate text-right text-[12px]',
                    r.value != null ? 'font-semibold text-ink' : 'text-ink2',
                  )}
                  title={r.value ?? undefined}
                >
                  {r.value ?? (r.loading ? '…' : '—')}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      {/* Part B：AI 分析（entities.analysis 下发）。
：summary 已上提决策行槽①，本块默认态只留
 「AI 分析 + N 项分析要点 · 更新日 + 展开分析（N 项）▾」一行（min-h 36px 命中区）；
 展开态 = summary 全文 + 6 sections（每行仍可单独展开全文，AnalysisRow 交互不变）。
 受控 state + 记忆（blueline:ia-open:v1）——解释型内容会反复回看。
 收尾：分析块是概况块的兄弟节点（始终渲染）——决策行「查看更多分析」直达入口不因
 概况折叠失效，M12 两块各自独立可点。 */}
      {story.analysis && (
        <AnalysisSection story={story} open={analysisOpen} onToggle={onToggleAnalysis} />
      )}
    </div>
  )
}

/** AI 分析区块。机检锚点：data-block="analysis"
 * data-state="collapsed|expanded"；口径（N 项分析要点）挂 data-lineage 常驻不折叠
 * （折叠态与展开态逐字相等——同一元素同文本，不随折叠改变）。 */
function AnalysisSection({ story, open, onToggle }: {
  story: Story
  open: boolean
  onToggle: () => void
}) {
  const n = story.analysis!.sections.length
  return (
    <div data-block="analysis" data-state={open ? 'expanded' : 'collapsed'} className="border-t border-rule px-2.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        title={open ? '收起分析：摘要全文与 N 项要点收起' : `展开分析：摘要全文 + ${n} 项分析要点`}
        className="flex min-h-[36px] w-full items-center gap-2 text-left"
      >
        <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">AI 分析</span>
        <span data-lineage className="inline-block min-w-0 flex-1 text-[11px] text-ink2">
          {n} 项分析要点 · {fmtDate(story.analysis!.at)} 更新
        </span>
        <span className="shrink-0 text-[11px] text-blue">{open ? '收起分析 ▴' : `展开分析（${n} 项）▾`}</span>
      </button>
      {open && (
        <div className="pb-1.5">
          <p className="text-[12px] leading-5 text-ink">
            <CleanText text={story.analysis!.summary} />
          </p>
          <ul className="mt-2 space-y-1.5">
            {story.analysis!.sections.map((s) => (
              <AnalysisRow key={s.key} title={s.title} text={s.text} />
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/** 分析 section 行：标题左、文本右截断 2 行，点击展开/收起。 */
function AnalysisRow({ title, text }: { title: string; text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-start gap-2 text-left"
        title={open ? '点击收起' : '点击展开全文'}
      >
        <span className="shrink-0 pt-px text-[11px] font-semibold text-ink2">{title}</span>
        {/* UI-15 防御性防线：行文本过 stripSrvText——本行是展开按钮（嵌套交互禁
 CleanText 锚点），id 整剥；实测分析段 0 泄漏，纯防御。 */}
        <span className={cn('min-w-0 flex-1 text-[11px] leading-4 text-ink', !open && 'line-clamp-2')}>{stripSrvText(text)}</span>
        <span className="shrink-0 pt-px text-[11px] font-bold text-blue">{open ? '▴' : '▾'}</span>
      </button>
    </li>
  )
}

/** 推理预览（「预测说服力可见」）：line-clamp-2 + 点击展开全文。
 * rationale 已含「根据 X，通常 Y，所以 Z」推理链，用户一眼能看到预测为什么。
 *前缀「依据：」改「推理：」——同一张卡上「依据未记录」徽章
 * （指支撑动态 evidenceEventIds 没记录）与「依据：<推理文本>」语义互撞（实测：
 * 天齐锂业两条预测先「依据未记录」紧接着完整「依据：…」，读起来矛盾）。
 * 「依据」一词只留给支撑动态，rationale 一律叫「推理」（brass 小标签 + ink2 正文）。 */
function RationalePreview({ rationale }: { rationale?: string }) {
  const [open, setOpen] = useState(false)
  if (!rationale) return null
  // 存量截断行（旧管线硬切在 160/200，原文未入库、取不回）**不承诺「全文」**：
  // 入口 title 改述「此处为截断版」，展开后尾注同一句（可见、触屏可达）——空承诺的
  // 可核验依据。判据与误判取舍见 lib/predictions-ui.isTruncatedRationale。
  const truncated = isTruncatedRationale(rationale)
  return (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      aria-expanded={open}
      title={open ? RATIONALE_COLLAPSE_TITLE : (truncated ? RATIONALE_EXPAND_TITLE_TRUNCATED : RATIONALE_EXPAND_TITLE)}
      className="block w-full px-2 pb-1.5 pt-0.5 text-left"
    >
      {/* UI-15 主漏点：rationale 原样渲染泄漏 srv-stock-* 内部 id。
 CleanText 变废为宝（id 转「相关事件」锚点跳 /event/:id）；锚点在展开按钮内，
 点击锚点触发跳转（onClick 随之无效切换——导航后组件重置，无实际影响）。 */}
      <p className={cn('text-[11px] leading-4 text-ink2', !open && 'line-clamp-2')}>
        <span className="font-semibold text-brass">判断依据：</span>
        <CleanText text={rationale} />
        {open && truncated && <span className="text-ink2">{RATIONALE_TRUNCATED_MARK}</span>}
      </p>
    </button>
  )
}

/** pending 预测列表：事件预测（点击 → 第四列 filter 选中；无 evidence 弱化不可点）。
 * 每条预测标题+日期下方挂 rationale 预览（line-clamp-2 可展开）；事件条目预计发生日旁
 * 并置「生成 MM/DD」。
 * 类型标签（UX-15）：事件行挂「事件」徽章。
 * export 供商品列（CommodityPane）同构复用——商品专题的预测列表口径与个股一致。 */
export function PendingList({ story, selectedKey, onSelect }: {
  story: Story
  selectedKey: string | null
  onSelect: (key: string) => void
}) {
  const preds = useMemo(() => (story.forecast?.events ?? []).filter((e) => !e.verdict), [story.forecast])
  // .2 弃权外显：终端 11px 密集列用短版 + 完整句进 title——
  // 短版不得单独用于整页空态（那里用长版）。判据见 predictions-ui.forecastEmptyText。
  const eventEmpty = useMemo(() => forecastEmptyText(story), [story])
  return (
    /* id="forecast"：首页 hero/预测复盘/叙事组件带 #forecast 的 6 处
 Link 锚点与 StoryPage 的 hash 滚动 handler 都找这个区块——个股页（含美股新形态）
 挂在这里后死锚复活；旧 ForecastCard 只在专题页渲染，两者不同时存在，无重复 id。
 scroll-mt-16 防 sticky 顶栏盖住。文案「事件线」三上下文通吃：
 终端四列（第四列即事件线）/ 美股两列页 / 商品列。 */
    /* 首屏压缩：档案卡→#forecast mt-4 → mt-3（16 → 12）；
 C2：mt-3 → mt-2（12 → 8，A1 链式 gap 口径 [12,20] → [8,20]） */
    <div id="forecast" className="mt-2 scroll-mt-16 border-t border-rule pt-3">
      <div className="flex items-baseline justify-between">
        <h3 className="text-[11px] font-bold tracking-wider text-ink2">待验证预测</h3>
        {preds.length > 0 && <span className="text-[11px] text-ink2">点击事件预测在事件线看依据</span>}
      </div>
      {preds.length === 0 ? (
        <p className="mt-2 text-[11px] leading-4 text-ink2" title={eventEmpty.long}>{eventEmpty.short}</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {preds.map((e) => {
            const key = PRED_KEY(e.date, e.title)
            const hasEvidence = (e.evidenceEventIds?.length ?? 0) > 0
            const selected = selectedKey === key
            const conf = e.confidence ?? 'low'
            const inner = (
              <>
                {/* 观察期预测（date_insensitive）不显示预计日期——
 date 只是「最早可能发生日/窗口起点」参考，显示 MM/DD 会与预测复盘
 「无固定日期 · 持续观察」矛盾（1093.HK 实测：这里 09/28、总账说无固定日期）。
 真源 = forecast_events.date_sensitivity（服务端下发 dateSensitivity），
 两处同口径：无固定日期 → 都显示「持续观察」；有日期 → 都显示日期。 */}
                {e.dateSensitivity === 'date_insensitive' ? (
                  /* 期限验证规则：徽标 title 统一走 dueBadgeTitle（两态同款口径） */
                  <span className="shrink-0 text-[11px] text-ink2" title={dueBadgeTitle({ at: e.date, sensitivity: 'date_insensitive' })}>持续观察</span>
                ) : (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2" title={dueBadgeTitle({ at: e.date, sensitivity: 'date_sensitive' })}>{fmtDateMD(e.date)}</span>
                )}
                {/* 预计发生日旁并置生成日（服务端 created 缺失时不显，旧数据不追诉） */}
                {e.created && (
                  <span className="shrink-0 text-[11px] text-ink2">生成 {fmtDateMD(e.created)}</span>
                )}
                {/* UX-15：事件显式类型徽章 */}
                <span className="shrink-0 rounded-none border border-rule px-1 py-px text-[11px] font-semibold text-ink2">
                  事件
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px]" title={e.title}>{e.title}</span>
                <span className={cn('shrink-0 rounded-none border px-1 py-px text-[11px] font-semibold', CONF_COLOR[conf])}>
                  {CONF_LABEL[conf]}
                </span>
              </>
            )
            // 卡片 = li（border+bg）；行首（date+title+置信）= 过滤按钮或只读 span；
            // 下方 rationale 预览 = 独立展开按钮——两层交互是兄弟元素，无嵌套按钮。
            return (
              <li
                key={key}
                className={cn(
                  'border transition',
                  selected
                    ? 'border-brass bg-paper'
                    : hasEvidence
                      ? 'border-rule bg-paper/50 hover:border-ink2'
                      : 'border-rule/70 bg-paper/50 opacity-70',
                )}
              >
                {hasEvidence ? (
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onSelect(selected ? '' : key)}
                    title={`依据 ${e.evidenceEventIds!.length} 条动态${selected ? ' · 点击取消过滤' : ' · 点击在第四列只看这些动态'}`}
                    className={cn(
                      'flex w-full items-center gap-1.5 px-2 pt-1.5 text-left transition',
                      !e.rationale && 'pb-1.5',
                      selected ? 'font-semibold text-brass' : 'text-ink',
                    )}
                  >
                    {inner}
                  </button>
                ) : (
                  <span
                    className={cn('flex w-full items-center gap-1.5 px-2 pt-1.5 text-ink2', !e.rationale && 'pb-1.5')}
                    title="这条预测生成时没有记录支撑它的动态，无法用于过滤时间线"
                  >
                    {inner}
                    <span className="shrink-0 rounded-none border border-ink2/40 px-1 py-px text-[11px] leading-4">依据未记录</span>
                  </span>
                )}
                <RationalePreview rationale={e.rationale} />
              </li>
            )
          })}
        </ul>
      )}
      {/* 期限验证规则脚注：仅事件预测行存在时出现——
 触屏等价 = 常驻可见（不靠 hover）；口径与 dueBadgeTitle/记录子账同源。 */}
      {preds.length > 0 && (
        <p className="mt-1.5 border-t border-rule pt-1 text-[11px] leading-4 text-ink2">{DUE_RULE_NOTE}</p>
      )}
    </div>
  )
}

/** 4B 相关个股：共引次数排序（本股事件里共同提及的其他核心市场个股）+ 共同动态标题 1-2 条。
 * 默认收起（默认态矩阵 L3「导航延伸，不改当标的动作」），
 * 保留一行计数入口（data-lineage 常驻口径：N 只相关个股）——`<details>` 语义的受控实现
 * （无跨刷新记忆：每次回默认态）。
 *
 * 实测 6（两条）：
 * · **空态恒显**：原实现 related 为空 → 整个模块消失，模块存在与否不可预期（1208.HK/SVL.AX
 * 实测；同页别的块都在）。现恒显一行「相关个股 · 暂无（…）」——空态行**不挂 data-block**：
 * 它不是可折叠块（无可点入口），挂了会让 M12「每个 data-block 入口 ≥36×36 且点击后
 * expanded」在无数据票上必失败；data-lineage 保留（口径无截断照查）。
 * · **示例动态主体校验**：共现 ≠ 本主体被提及——文章正文提到 A 公司会把标题是 B 公司的动态
 * 挂到 A 名下（实测通威页 002459 条目示例写「晶科能源锁定某期组件出货前五」）。现只把
 * **标题里真的出现该主体**（公司名，或代码含/不含市场后缀）的动态当示例；无命中 → 不显示
 * 示例行（条目与「N 条共同动态」计数不受影响——宁缺不误导）。
 *
 * 实测 （追加单；端边界外的端计算）——三条口径修正：
 * ① **剔除本票自身（含同名 A/H 孪生）**：原实现只比 `t === own`，0857.HK 页第 1 位是
 * 601857.SS 中国石油（自己的 A 股，20 条）、0883.HK 页第 1 位是 600938.SS（自己）、
 * 601318 页把 2318.HK（自己的 H 股）算成 12 条相关——「把自己列成自己的相关个股」。
 * ② **A/H 双上市按公司归并计数**：601728 页「5 只」实为 3 家（中国移动 ×2、中国联通 ×2、
 * 自己 ×1）。现按公司归并成一行、计数=家数，双上市在行内并列两个代码并标「N 个上市地」。
 * 归一键 = **公司名完全相同**（去空白 + 去尾部「股份有限公司/有限公司/集团/控股/股份」），
 * **不做子串/简称推断**——「中国石油 ⊂ 中国石油化工股份」正是 -CJK 误链的形态，
 * 前端不做这种猜测（失效边界见下方注释与交付说明）。
 * ③ **研报/争议类共现不入本模块**：共现 ≠ 业务相关。券商研报（601318 页「招商证券（香港）
 * 维持中国平安"买入"评级」把 600999.SS/6099.HK 算成相关个股）与对抗性动态（688363 页
 * 「华熙生物举报九家券商」把 601059.SS 算成相关个股）一律剔除——判据见三个常量注释。
 * 剔除发生在**计数与入选两层**：只被研报/争议提到的公司整条不出现（零噪音），
 * 同时有业务共现的在行内标注被剔除条数（口径可见、不静默丢信息）。 */
const RESEARCH_TITLE_RE = /评级|研报|研究报告|目标价|首次覆盖|分析师|买入|增持|减持|卖出/
/** 券商/投行类主体：在本模块里几乎只以研究身份出现（对方是券商 = 它在写研报，不是在和本票做生意）。
 * 601318 页实锤（招商证券/招商证券（香港））。判为「不作为相关个股」——宁缺不误导。 */
const BROKER_NAME_RE = /证券|投行|投资银行|Securities|Capital/
/** 争议类动态（举报/诉讼/仲裁/索赔/指控/立案/处罚/纠纷/维权）：对抗性共现不是业务关系
 * （688363 页「华熙生物举报九家券商 信达证券在列」实锤）。 */
const DISPUTE_TITLE_RE = /举报|起诉|诉讼|仲裁|索赔|指控|立案|处罚|纠纷|维权/
/** 公司归一键（保守）：去空白 + 去尾部公司形式后缀，循环 ≤3 次（「中国石油化工股份」→「中国石油化工」）。
 * **只做「同名」判定**，绝不做子串/简称推断——「中国石油」是「中国石油化工股份」的子串但两家公司
 * （CJK 误链同款），前端不做这种猜测。保守判据的失效边界：同一家公司两个上市地若**中文名不同**
 * （0883.HK「中海油」vs 600938.SS「中国海油」、0386.HK「中国石油化工股份」vs 600028.SS「中国石化」）
 * 归并不上——需服务端按实体名归一（ticker-entities.mjs normalizeEntity / ma-signals ownNameKeys）暴露
 * 公司键（追加单已记：如需新端点由后端出，前端不硬编码 A/H 映射表）。 */
const COMPANY_SUFFIX_RE = /(股份有限公司|有限责任公司|有限公司|集团|控股|股份)$/
function companyKeyOf(name: string): string {
  let s = String(name ?? '').replace(/\s+/g, '')
  for (let i = 0; i < 3; i++) {
    const t = s.replace(COMPANY_SUFFIX_RE, '')
    if (t === s) break
    s = t
  }
  return s
}

interface RelatedRow {
  key: string
  /** 该公司名下出现的核心市场代码（同公司两个上市地 → 多个；展示序 = 事件出现序） */
  listings: string[]
  /** 展示名（取名下最短名——「平安银行」优先于「平安银行股份有限公司」） */
  name: string
  /** 业务类共同动态数（研报/争议类不计） */
  n: number
  /** 被剔除的研报/争议类条数（>0 时行内标注，口径可见） */
  skipped: number
  titles: string[]
}

function RelatedStocks({ story, stories, onPickTicker, eventsUnloaded, eventsPhase }: {
  story: Story
  stories: Story[]
  onPickTicker: (ticker: string) => void
  /** ★ -b′ 补令第 2 批 (2)：该 story 的事件**尚未加载**（列表形态不下发 events、补取还没回来）。
 * 此时 `related` 必然为空，但**不能说"暂无（本股动态未共同提及）"**——那是把"未加载"说成"没有"。
 * 同时**也不许把"没有任何请求在途"说成"统计中"**⇒ 空态文案必须按 `eventsPhase` 分流（见下）。 */
  eventsUnloaded: boolean
  /** store 里该 story 的事件取数相位（本面板自己发起，见父组件 effect）。 */
  eventsPhase?: 'loading' | 'loaded' | 'error'
}) {
  const [open, setOpen] = useState(false)
  /** 相关主体名/公司键反查表（个股 story 标题去「（TICKER）个股动态」后缀）——归并、示例校验、
 * 渲染同名同源。只收个股 story：专题 story 的 tickers 是「涉及的公司」，拿它当公司名会串。 */
  const nameByTicker = useMemo(() => {
    const m = new Map<string, string>()
    for (const s of stories) {
      if (s.kind !== 'stock') continue
      const t = s.tickers?.[0]
      if (t) m.set(t.toUpperCase(), stockNameOf(s))
    }
    return m
  }, [stories])
  const related = useMemo(() => {
    const own = story.tickers?.[0] ?? ''
    const ownKey = companyKeyOf(stockNameOf(story))
    const ownCat = stockCategoryOf(own)
    /** 示例动态主体校验：标题含公司名（≥2 字，归一键同源）或含代码（含/不含市场后缀）才算「本主体的动态」。 */
    const mentions = (title: string, name: string, ticker: string): boolean => {
      const key = companyKeyOf(name)
      const code = String(ticker).split('.')[0] ?? ''
      if (key.length >= 2 && title.includes(key)) return true
      return code.length >= 3 && (title.includes(ticker) || title.includes(code))
    }
    const m = new Map<string, RelatedRow>()
    for (const ev of story.events) {
      const title = String(ev.title ?? '')
      const kind: 'business' | 'research' | 'dispute' =
        DISPUTE_TITLE_RE.test(title) ? 'dispute' : RESEARCH_TITLE_RE.test(title) ? 'research' : 'business'
      const seen = new Set<string>() // 同一公司两个上市地：本条事件只计一次（但两个代码都要登记）
      for (const t of ev.tickers ?? []) {
        if (t === own || stockCategoryOf(t) == null) continue
        const name = nameByTicker.get(t.toUpperCase()) ?? ''
        if (name && BROKER_NAME_RE.test(name)) continue
        const key = name ? companyKeyOf(name) : t
        if (key && key === ownKey) continue // 本票自身（含同名 A/H 孪生）
        const row = m.get(key) ?? { key, listings: [], name: name || t, n: 0, skipped: 0, titles: [] }
        if (!row.listings.includes(t)) row.listings.push(t) // 孪生的第二个代码先登记（不被下面的去重跳过）
        if (name && name.length < row.name.length) row.name = name
        if (seen.has(key)) { m.set(key, row); continue }
        seen.add(key)
        if (kind === 'business') {
          row.n++
          if (title && row.titles.length < 2 && mentions(title, name || t, t)) row.titles.push(title)
        } else row.skipped++
        m.set(key, row)
      }
    }
    return [...m.values()]
      .filter((r) => r.n > 0)
      .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key))
      .map((r) => ({
        ...r,
        /** 点击目标：优先本票同市场上市地（A 股页点 A 股代码），否则首个 */
        pick: r.listings.find((t) => stockCategoryOf(t) === ownCat) ?? r.listings[0],
      }))
  }, [story, nameByTicker])
  const multiMarket = (r: RelatedRow) => r.listings.length > 1
  if (!related.length) {
    return (
      <div className="mt-4 border-t border-rule pt-2">
        <div className="flex items-center gap-2 py-1">
          <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">相关个股</span>
          {/* 三态，每态都有可证伪的背书（补令判词："加载中/未加载"必须由真实在途请求背书）：
 · phase==='loading' ⇒ 本条时间线**正在途** ⇒ 才允许说"统计中"
 · phase==='error' ⇒ 外显失败 + 指明可重试的位置（切到「事件线」段）
 · 其余（未发起/已入队）⇒ 只说"未加载"，**不冒充"在取"** */}
          <span data-lineage className="inline-block min-w-0 flex-1 text-[11px] text-ink2">
            {!eventsUnloaded
              ? '暂无（本股动态未共同提及其他公司）'
              : eventsPhase === 'loading'
                ? `统计中（本股动态加载中，共 ${story.eventTotal ?? '若干'} 条）…`
                : eventsPhase === 'error'
                  ? '统计失败（本股动态加载失败）· 切到「事件线」段可重试'
                  : '本股动态未加载（进入本面板会自动补取）'}
          </span>
        </div>
      </div>
    )
  }
  return (
    <div data-block="related" data-state={open ? 'expanded' : 'collapsed'} className="mt-4 border-t border-rule pt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? '收起相关个股' : `展开相关个股（${related.length} 家，按共同动态数排序；研报/评级类与争议类提及不计）`}
        className="flex min-h-[36px] w-full items-center gap-2 text-left"
      >
        <span className="shrink-0 text-[11px] font-bold tracking-wider text-ink2">相关个股</span>
        {/* 计数=**家数**（同一公司两个上市地算一家，副标题说明归并口径） */}
        <span data-lineage className="inline-block min-w-0 flex-1 text-[11px] text-ink2">{related.length} 家（按共同动态数排序）</span>
        <span className="shrink-0 text-[11px] text-ink2">{open ? '收起 ▴' : '展开 ▾'}</span>
      </button>
      {open && (
        <ul className="mt-1 space-y-1.5">
          {related.map((r) => (
            <li key={r.key}>
              <button
                type="button"
                onClick={() => onPickTicker(r.pick)}
                title={[
                  r.titles.length ? `共同动态：${r.titles.join('；')}` : '',
                  multiMarket(r) ? `同一公司两个上市地（${r.listings.join(' / ')}）——点击进入 ${r.pick}` : '',
                  r.skipped > 0 ? `另有 ${r.skipped} 条研报/评级或争议类提及未计入` : '',
                ].filter(Boolean).join(' · ') || undefined}
                className="w-full border border-rule bg-paper/50 px-2 py-1.5 text-left transition hover:border-ink2"
              >
                <div className="flex items-baseline gap-2">
                  {/* 列表识别类一律 ink2：相关个股 ticker 是中性标识，
 无命中章/强调语义（同 StoryPage 相关个股列表收口）。双上市并列两个代码。 */}
                  <span className="shrink-0 font-mono text-[11px] font-bold text-ink2">{r.listings.join(' · ')}</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{r.name}</span>
                  {multiMarket(r) && <span className="shrink-0 text-[11px] text-ink2">{r.listings.length} 个上市地</span>}
                  <span className="shrink-0 text-[11px] text-ink2">{r.n} 条共同动态</span>
                </div>
                {r.titles[0] && <p className="mt-0.5 truncate text-[11px] text-ink2">如：{r.titles[0]}</p>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function OverviewPane({
  story, stories, selectedPredKey, onSelectPred, onPickTicker,
}: {
  story: Story
  /** 全部个股 story（相关个股名称反查用） */
  stories: Story[]
  /** 当前第四列过滤选中的预测键（PRED_KEY），null = 未过滤。与第四列 PredictionFilterBar 双向联动。 */
  selectedPredKey: string | null
  onSelectPred: (key: string) => void
  /** 相关个股点击 → 切股 */
  onPickTicker: (ticker: string) => void
}) {
  const ticker = story.tickers?.[0] ?? ''
  const name = stockNameOf(story)
  // -b：本面板读 story.analysis（AI 分析块）与 story.record（决策行战绩槽），服务端
  // `?detail=omit` 形态下这两段不在 v1 状态载荷里 → 进本面板时按需补取该 story 的详情
  // （GET /api/story/:id/detail，每 story 一次；store 内另有会话级"已请求过不再发"去重）。
  // defaultDetail='full' 或四段齐全时该调用是 no-op（一个请求都不发）。
  const { ensureStoryDetail, ensureStoryEvents, storyEventsPhase } = useNews()
  useEffect(() => {
    void ensureStoryDetail(story.id)
  }, [story.id, ensureStoryDetail])
  // ★ -b′补令第 2 批 (2)：列表不再下发 `stories[].events` ⇒ 本面板两处依赖事件流
  // 的派生结论（「相关个股」共现统计、除息相位注记）在**补取回来之前**必须显示取数态/不出结论，
  // 不得先给"暂无/不可判"（第 3 处）。判据与 newsStore `eventsUnloaded` 同源
  // 服务端确认「真的没有」= `eventTotal === 0`；`eventTotal > 0` 且本地为空 = 未加载。
  //
  // ★★ 自愈前提**必须写成可证伪的逐宿主表述**（首版我写成"本页 EventsPane 会自动补取 ⇒ 自愈"，
  // 那是**没量过的宿主前提**，且**在移动布局为假**）。实测（逐宿主读码）
  // · `StockTerminal` **宽档**（≥1280，`:283/:294`）：`OverviewPane` 与 `EventsPane` **同挂** ⇒
  // EventsPane 的 effect 会补取 ⇒ 本面板自愈（但**不能依赖**它——用户切段会把它卸载）。
  // · `StockTerminal` **移动档**（`:561/:573`）：`activePane === 'overview' | 'events'` 是**互斥
  // 条件渲染**（接口件 `:526` 注释逐字："内容段：只显示当前段（列表/概览/事件线互斥）…隐藏实例
  // 此前照样挂载、照样轮询"已改为条件渲染）⇒ 用户在「概览」段时 `EventsPane` **未挂载** ⇒
  // **没有任何东西在取** ⇒ 首版实现下这两块会**永久**停在"统计中"（= 另一种假陈述："在取"）。
  // · `V2TerminalFull`（`:201` 挂本面板、`:221` 挂 `BilibiliTimeline`、**不挂 EventsPane**）：
  // `selectedStory` 来自 `fetchV2Story(id, { includeEvents: true })`（`:103/:109`）⇒ **自带事件**
  // ⇒ `eventsUnloaded === false`，本面板不进入取数态（**该宿主不需要本 effect**，但本 effect 对它
  // 也是 no-op，因为 store 的判据是"本地已有 vs eventTotal"）。
  // ⇒ 收口 = **本面板自持 fetch**（下面这个 effect）：不依赖"用户此刻在哪个段/哪个档"。
  // `ensureStoryEvents` 在 store 内按 id 去重（phase==='loading' 直接返回）+ 已全量不重取
  // ⇒ 宽档与 EventsPane 同挂时**不会产生第二个请求**；失败后 `phase==='error'`、`eventsUnloaded`
  // 仍为 true 但依赖未变 ⇒ 本 effect **不会自动重试**（不打请求风暴），失败态交给消费面文案。
  const eventsTotal = story.eventTotal ?? (story.events?.length ?? 0)
  const eventsUnloaded = eventsTotal > 0 && (story.events?.length ?? 0) === 0 && storyEventsPhase[story.id] !== 'loaded'
  const eventsPhase = storyEventsPhase[story.id]
  useEffect(() => {
    if (eventsUnloaded) void ensureStoryEvents(story.id)
  }, [eventsUnloaded, story.id, ensureStoryEvents])
  const { snap, loaded: snapLoaded, failed: snapFailed, retry: retrySnapshot } = useStockSnapshot(ticker)
  const { bars: barsMap, failed: barsFailedSet } = useStockBars(ticker ? [ticker] : [])
  const bars = useMemo(() => barsMap[ticker] ?? [], [barsMap, ticker])
  const barsFailed = ticker ? barsFailedSet.has(ticker) : false
  // 受控折叠态 + 记忆）
  // ——解释型内容会反复回看，relaunch 后状态不变；其余块每次回默认态（防陈旧展开态撑开首屏）。
  const [analysisOpen, setAnalysisOpen] = useIaOpen('analysis')
  const [profileOpen, setProfileOpen] = useIaOpen('profile')
  // 「查看更多分析」（决策行槽① 兜底入口）：展开 AI 分析全文并滚到位
  const openAnalysis = () => {
    setAnalysisOpen(true)
    window.setTimeout(() => {
      document.querySelector('[data-block="analysis"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 80)
  }

  // 行情收盘价化（用户：只显示收盘价、每天只刷一次，不要实时）
  // 行情头只显示最近收盘价与收盘涨跌（与第二列同一缓存同一数字——useStockCloses，
  // /api/stock/snapshot 24h 缓存、无轮询），不再读 /api/quotes 实时行情。
  // snapshot 兜底语义保留：store 首拉尚未返回时用本组件 useStockSnapshot 已到手的快照填一次
  // （同一端点、同一份数据，随后 store 命中缓存后即同源一致）。
  // trader：列表（StockListPane）命中
  // EODHD screener 榜时显示全市场真实涨幅，详情 pane 此前仍吃陈旧 daily 缓存——
  // 同股列表/详情两个数。这里沿用列表同一模块级 screener 缓存（10 分钟，同 ticker
  // 零额外请求）：榜单已有该股实时值时详情行情头沿用同数，asof 标注数据源与数据日。
  const [screener, setScreener] = useState<ScreenerMovers | null>(null)
  useEffect(() => {
    const c = stockCategoryOf(ticker)
    if (!c) { setScreener(null); return }
    let alive = true
    void fetchScreenerMovers(c).then((m) => { if (alive) setScreener(m) })
    return () => { alive = false }
  }, [ticker])
  const scRow = useMemo(
    () => (ticker && screener ? (screener.items.find((r) => r.ticker.toUpperCase() === ticker.toUpperCase()) ?? null) : null),
    [screener, ticker],
  )
  const { closes: qmap, failed: closeFailedList } = useStockCloses(ticker ? [ticker] : [])
  const quote = ticker ? qmap[ticker] : undefined
  const quoteFailed = ticker ? closeFailedList.includes(ticker) : false
  // 数值优先级：screener（与列表同源同数）> 收盘缓存 > 快照兜底（首拉竞态窗口）。
  const headPct = scRow ? scRow.changePct : (quote?.changePct ?? snap?.changePct ?? null)
  // 判据同源：头部涨跌件方向取**展示值**（displayPctValue：<0.05 归零 +
  // 2 位折算），与右侧 fmtPctSigned 同一真源——原 `headUp = 原始 pct >= 0` 会给出
  // `▼ +0.00%`（0.03 归零后显示 +0.00% 却按跌着绿）这类自相矛盾读数。
  const headPctDv = headPct == null || !Number.isFinite(headPct) ? null : displayPctValue(headPct, 2)
  const headDir = headPctDv == null ? null : directionOfDisplayValue(headPctDv)
  const headPrice = scRow && scRow.close != null && scRow.close > 0
    ? scRow.close
    : quote?.price != null && quote.price > 0
      ? quote.price
      : snap?.price != null && snap.price > 0
        ? snap.price
        : null

  // 价格图空态三分类（429 伪影）：暂不可用（请求 429/超时失败，服务端正常也有数据）>
  // 行情未覆盖（服务端确认无此标的）> 暂无行情数据（部分源缺失的真实空态）/ 加载中。
  const chartUnavailable = bars.length <= 1 && (
    (snapFailed && snap === null)
    || (barsFailed && bars.length === 0)
    || (quoteFailed && snap === null && bars.length === 0)
  )
  const chartUncovered = snapLoaded && snap === null && bars.length === 0 && (quote == null || quote.price == null)

  // 复查说明：手动重试——三源（收盘缓存 / 日频 bars / 快照）清失败退避后立即重拉。
  // 失败标记清除后 chartUnavailable/头部失败行即刻消失，UI 自然回落「行情加载中…」，
  // 拉到数据或再次失败后由各源自行更新；未收录（缓存空条目）不在 failed 里，不重拉。
  const retryQuotes = () => {
    if (!ticker) return
    retryStockCloses([ticker])
    retryStockBars([ticker])
    retrySnapshot()
  }

  // 收盘价化后只剩一条数据链路（snapshot）；quote 未返回时 snap 兜底只是首拉竞态窗口。
  // asof 披露：快照时点为准（「收盘 MM/DD」/「盘中 HH:mm」，口径见 lib/marketAsof.ts）。
  // screener 命中时披露数据源与数据日（与列表 tooltip 同口径），不混用收盘缓存 asof。
  const usingScreener = Boolean(scRow)
  const screenerDate = scRow?.lastDate ? String(scRow.lastDate).slice(5, 10).replace('-', '/') : null
  // 收盘标签口径（收市待确认）：收盘/盘中/待确认由快照
  // isFinalClose/dailyPending 判定（单一真源 lib/marketAsof.ts）——旧口径把盘中/延迟快照按
  // asof 日期标成「收盘 MM/DD」。标签与数值同源：用哪个源的 asof 就用
  // 哪个源的判别字段（quote=useStockCloses 缓存 / snap=单只快照兜底）。
  const asofSrc = quote?.asof ? quote : snap
  const asofState = snapshotAsofState(asofSrc?.asof, asofSrc?.isFinalClose, asofSrc?.dailyPending)
  const asofLabel = usingScreener
    ? (screenerDate ? `数据 ${screenerDate} · 全市场真实涨幅` : '全市场真实涨幅')
    : (snapshotAsOfLabel(asofSrc?.asof, asofSrc?.isFinalClose, asofSrc?.dailyPending) ?? '最近收盘价')
  // C4 （条件 2）：screener 命中路径 <sm 短化——全文「数据 MM/DD · 全市场
  // 真实涨幅」134px 会让 375px 头行（固定件 374 > 336 可用）把名称 min-w-0 压成 0；<sm 只
  // 显示「数据 MM/DD」（DOM 实测 ≈52px，与「收盘 09/04」同宽；canvas 估 70px 更保守
  // 均 ≤ 336 余量）、sm 及以上维持全文，title 保全文。quote 路径「收盘 MM/DD」（53px）
  // 不触发，行为不变。
  // 收市待确认：同款容量处理——全文「收市待确认 · MM/DD」实测 90.7px
  // 375px 头行下名称被压到 20px（「石…」）；<sm 用「待确认 MM/DD」（≈61px）保住名称，
  // sm 及以上与其余三处消费点一致用全文。
  const asofLabelShort = usingScreener && screenerDate
    ? `数据 ${screenerDate}`
    : (asofState === 'pending' ? `待确认 ${fmtDateMD(asofSrc?.asof)}` : asofLabel)

  // 除息注记：除息日价格含机械调整成分（现金分红除净）
  // 与基期/均线的比较会被它抹平（0883.HK 09-10 除净 0.94：25.82 − 0.94 = 24.88 = 站点基线，
  // 页面零标注时读者无从判断「跌」是真跌还是机械下移）。事实源 = 事件流里的分红日历注入行
  // （lib/marketAsof 的 latestPastExDividendDate，与后端公司行动语境同源同窗口），
  // 不猜、不补、不涉方向（除息是机械调整，不是涨跌信号——注记中性 ink2 族）。
  // 位置：行情头正下方独立一行（375px 硬约束：头行固定件已近满，见 C4 的 asof 短化注释；
  // 且与「行情暂不可用/行情未覆盖」两行同族同源）。
  // 属主过滤：日历行 id 内嵌属主 ticker，A/H 双上市的兄弟上市地行
  // 经实体链接同时挂在两个页面——不过滤则 2318.HK/0728.HK 页把 A 股的除净日（09-10）当成
  // 自己的（本上市地各为 09-02）。传本页 ticker（story.tickers[0]，规范化形态）。
  const today = todayLocal()
  const exDivDate = useMemo(() => latestPastExDividendDate(story.events, today, ticker), [story, today, ticker])
  const exDivLabel = exDivDate ? exDividendNoteLabel(exDivDate, today) : null
  const exDivTitle = exDivDate ? exDividendNoteTitle(exDivDate, today) : null
  // 除息相位不可判（uncovered 诚实降级）：上面那组的事实源是**事件流里的日历
  // 注入行**——EODHD /div/ 未收录该股（0883.HK 09-10 真除息 HKD 0.94 实锤）时事件流里
  // 没有行，旧行为整行不渲染，读者把 −3.10% 的机械下移读成动能转弱。该档只能从旁路载荷
  // actionContext.exDividend 读（同一 ticker 与五层卡通一份缓存，见 lib/layerSignalsFeed）。
  // 两行互斥：有日历行 → 服务端 status 必为 active → 本行 null（不重复标注）；none 不渲染。
  // ★ -b′：**事件未加载时不得把该档当判据**——
  // 事实源（事件流里的日历注入行）没到位时 `latestPastExDividendDate([])` 恒 null ⇒ 会被误判成
  // "uncovered ⇒ 除息不可判"，而真相是"日历行还没取回来"（"最弱的那个状态"当结论 = 假陈述）。
  // ⇒ 未加载期间本行**不出结论**（整行不渲染，也不显示 uncovered 话术）；同页 EventsPane
  // 自动补取到达后 `eventsUnloaded` 变 false，该档按真实事件流重新判定（自愈）。
  const { payload: layerSignals } = useLayerSignals(ticker)
  const exDiv = layerSignals?.actionContext?.exDividend ?? null
  const exDivUnknownLabel = exDivLabel || eventsUnloaded ? null : exDividendUncoveredLabel(exDiv)
  const exDivUnknownTitle = exDivLabel || eventsUnloaded ? null : exDividendUncoveredTitle(exDiv)

  return (
    /* px-3 pt-1 pb-4：滚动链——概览滚动区底留白，移动端末块不被底部
 tab 遮；首屏压缩 A4顶距 pt-3 → pt-1（纯滚动区 padding） */
    <section aria-label={`${ticker} 概览`} className="h-full min-h-0 w-full overflow-y-auto bg-paper px-3 pt-1 pb-4">
      {/* 1) 行情头（quotes 同源；quote 失败/未回时 snapshot 兜底 + asof 披露）。
无中文名的票（title 即 ticker）只显示 ticker 一次，不重复。 */}
      <header className="flex items-baseline gap-2">
        <StockLogo ticker={ticker} size={24} className="self-center" />
        <span className="rounded-none border border-brass/40 bg-brass/10 px-1.5 py-0.5 font-mono text-[13px] font-bold text-brass-deep">{ticker}</span>
        {name !== ticker && (
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink" title={name}>{name}</h2>
        )}
        {headPrice != null && (
          <span className="shrink-0 tabular-nums text-[14px] font-bold text-ink">
            {fmtPrice(headPrice)}
          </span>
        )}
        {headPct != null && headPctDv != null && headDir != null && (
          <span className={cn('shrink-0 tabular-nums text-[12px] font-semibold', DIRECTION_META[headDir].color)}>
            {DIRECTION_META[headDir].arrow} {fmtPctSigned(headPct, 2)}
          </span>
        )}
        {/* 自选入口：概览头部常驻 ＋/✓（WatchStar 与旧个股页同款交互）。
 C4（清单）：asof 数据日期披露并入行情头——原独立行
 （mt-1 + 16.5px）回收 20.5px；标题（title）保全文说明，信息只换位置不丢失。
 有价格时恒显（含 screener/收盘/快照三源），无价格（失败/未覆盖）分行仍往下。 */}
        <WatchStar tickers={ticker ? [ticker] : []} className="shrink-0" />
        {headPrice != null && (
          <span
            className="shrink-0 whitespace-nowrap text-[11px] leading-4 text-ink2"
            title={usingScreener
              ? `${asofLabel} · EODHD screener，与个股列表同源同数`
              // tooltip 与可见标签同源（lib/marketAsof.ts snapshotAsOfTitle）——
              // 盘中如实说 15min 写库、收市待确认说未回填；asof 带市场本地偏移时时区只进 title。
              : (snapshotAsOfTitle(asofSrc?.asof, asofSrc?.isFinalClose, asofSrc?.dailyPending, ticker) ?? '行情数据每日刷新')}
          >
            {/* screener/收市待确认路径 <sm 短化（asofLabelShort，如「数据 09/04」/「待确认 09/08」），
 sm 及以上用全文；其余路径不拆分支，DOM 与改前一致。 */}
            {usingScreener || asofState === 'pending' ? (
              <>
                <span className="sm:hidden">{asofLabelShort}</span>
                <span className="hidden sm:inline">{asofLabel}</span>
              </>
            ) : (
              asofLabel
            )}
          </span>
        )}
      </header>
      {/* 除息注记：行情头正下方一行——「今日除息」/「N 日前除息」，
 括号内为这行注记存在的理由（机械调整，非涨跌）。无除息事实 → 整行不渲染（零噪音）。 */}
      {exDivLabel && (
        <p className="mt-1 text-[11px] leading-4 text-ink2" title={exDivTitle ?? undefined}>
          {exDivLabel}
          <span className="ml-1">（价格含机械调整成分）</span>
        </p>
      )}
      {/* 除息相位不可判：与上行同为价格区时点标注、同族中性 ink2——「除净日历
 未收录该股但近期确有分红线索」时**明说不可判**（沉默会被读成「无除息」）。
 零金额（线索里没有可核验的每股派息数就不写）、零方向（除息是机械调整非涨跌）。
 可见文字自足（触屏等价），服务端完整说明句 + 最近线索标题进 title。 */}
      {exDivUnknownLabel && (
        <p className="mt-1 text-[11px] leading-4 text-ink2" title={exDivUnknownTitle ?? undefined}>
          {exDivUnknownLabel}
        </p>
      )}
      {/* 八条反馈：行情头空态诚实标注——收盘缓存与快照都拿不到且任一源明确失败
 （429/超时/网络）→ 类②「暂时取不到」；服务端 200 确认无数据（未收录）→
 类①「本来就没有」。两类措辞的唯一真源 = lib/emptyCopy（A-3 收敛，
 旧「行情暂缺/未覆盖」两种说法已并入类①）。
 图区已显示同款大空态框时（chartUnavailable）头部不重复同文案（复核 重复项）。
 复查说明：失败态带「重试」手动重拉；未收录（下一行）不挂重试。 */}
      {headPrice == null && (quoteFailed || snapFailed) && !chartUnavailable && (
        <p className="mt-1 flex items-center gap-2 text-[11px] text-ink2">
          <span>{MISSING_UNAVAILABLE.quote}</span>
          <button type="button" onClick={retryQuotes} className="font-semibold text-blue transition hover:underline">
            重试
          </button>
        </p>
      )}
      {/* A-3 措辞收敛：原「行情未覆盖」并入类①「暂无行情数据」（本来就没有），
 「数据源暂未收录」留 title——同一屏不再两种说法指同一件事。 */}
      {headPrice == null && !quoteFailed && !snapFailed && chartUncovered && (
        <p className="mt-1 text-[11px] text-ink2" title="数据源暂未收录此标的">{MISSING_ABSENT.quote}</p>
      )}

      {/* 1.5) 决策行：行情头之后、其余块之前
 ——收拢原「方向行 + 战绩行 + 分析 summary 行」三处就地位置，四块五件（定位/预测
 含反面/催化/战绩）。喇叭口常驻（A 案）：本行高度预算扣其 ~200px（≤104@≥640）。 */}
      <DecisionStrip story={story} onMoreAnalysis={openAnalysis} />

      {/* 2) 价格图（历史收盘走势；行情缺失降级走势/未覆盖说明；图上无现价点——现价只在行情头）。
 空态三分：请求失败 429/超时 → 「行情暂不可用，稍后重试」（与服务端确认无此标的区分） */}
      {bars.length > 1 ? (
        <TrendChart bars={bars} caption="收盘走势" />
      ) : chartUnavailable ? (
        <div className="mt-2 rounded-none border border-rule bg-paper2/40 px-3 py-8 text-center">
          <p className="text-[12px] font-semibold text-ink2">{MISSING_UNAVAILABLE.quote}</p>
          {/* 复查说明：失败态「重试」手动重拉（清退避后立即重跑三源）；未收录分支无重试 */}
          <button
            type="button"
            onClick={retryQuotes}
            className="mt-2.5 rounded-none border border-blue/50 bg-blue/5 px-2.5 py-1 text-[11px] font-semibold text-blue transition hover:bg-blue/10"
          >
            重试
          </button>
        </div>
      ) : (
        <div className="mt-2 rounded-none border border-rule bg-paper2/40 px-3 py-8 text-center">
          {chartUncovered ? (
            <p
              className="text-[12px] font-semibold text-ink2"
              title="行情数据源暂未收录此标的"
            >
              {MISSING_ABSENT.quote}
            </p>
          ) : (
            <p className="text-[12px] text-ink2">{snapLoaded || bars.length > 0 || quote != null ? MISSING_ABSENT.quote : '行情加载中…'}</p>
          )}
        </div>
      )}

      {/* 3) 方向/中值/到期价格行已随该面停用删除；决策行不再有价格槽。 */}

      {/* 4) 基本面卡（Part A 行式 + Part B LLM 分析折叠；AI 分析全文 = data-block 受控折叠） */}
      <FundamentalsCard
        story={story}
        snap={snap}
        snapLoaded={snapLoaded}
        snapFailed={snapFailed}
        analysisOpen={analysisOpen}
        onToggleAnalysis={() => setAnalysisOpen(!analysisOpen)}
      />

      {/* 4.5) 五层归因卡（AI 分析之后、待验证预测之前）；
 旁路端点 /api/stock/layer-signals 组件内 fetch，不进 newsStore 状态流（规则 1）。
 默认收起（data-block="layers"），保留「展开全部五层（n/5）▾」入口行。 */}
      <LayerAttributionCard ticker={ticker} />

      {/* 4.7) 深度档案卡（默认精选档 + 展开态全参数/许可时间线/可比表段；
 旁路端点 project-profile/peer-table 组件内 fetch）。
 受控折叠 + 记忆（blueline:ia-open:v1），data-block="profile"。 */}
      <ProjectProfileCard ticker={ticker} open={profileOpen} onToggle={setProfileOpen} />

      {/* 5) pending 事件预测列表（点 → 第四列 filter） */}
      <PendingList story={story} selectedKey={selectedPredKey} onSelect={onSelectPred} />

      {/* 5.5) 财务数字（5 端）：逐年 收入/净利 + TTM 白名单行，
 默认收起（第二层）。位置在 #forecast 之后—— 首屏闸（#forecast.top ≤800）
 实测余量仅 ~24px（SVL.AX 776），任何插在 #forecast 之前的折叠件都会破闸；
 本块在 #forecast 之后对 A1 链式/ 零影响（0 新失败口径）。 */}
      <FinancialTable ticker={ticker} />

      {/* 6) 相关个股（4B 共引；：默认收起 + 计数入口，data-block="related"） */}
      <RelatedStocks story={story} stories={stories} onPickTicker={onPickTicker} eventsUnloaded={eventsUnloaded} eventsPhase={eventsPhase} />

      {/* 7) 迷你战绩行已上提决策行槽⑤（RecordSlot）——原底部平铺位已移除，避免同信息两块。 */}
    </section>
  )
}
