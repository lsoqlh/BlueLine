/**
 * 决策行（trader-first IA 规范，； 案+全部）。
 *
 * 位置：个股概览第三列（OverviewPane）**行情头之后、其余块之前**——是收拢，不是新增堆叠：
 * 替换原「方向行 + 战绩行 + AI 分析 summary 行」三处就地位置。
 *
 * 三块：① 定位（analysis.summary 首句，≤80 字）③ 催化日历 ⑤ 战绩小标。
 *
 * 硬规则：
 * - **纯展示**：只读取 + 过滤 + 排序，零改写 / 零摘要 / 零生成 / 零新计算；
 * 任一件无数据 → 该块不渲染（不留空行）；三件全空 → 决策行整体不渲染；
 * - 催化窗口 = 未来 28 天（口径 14–28 天，取上界——催化 ≠ 历史，超窗不进）；
 * - 零新造色值：颜色 class 全部出自 tailwind.config.js 现有 token；
 * - 口径常驻（`data-lineage`）：⑤命中/未中分子分母——不随任何折叠消失、不 truncate/line-clamp；
 * - 机检锚点：`data-decision-strip` / `data-decision-slot="thesis|catalyst|record"` / `data-lineage`；
 * - 高度预算：375px ≤168px、≥640px ≤104px（本行预算已扣除行情头）。
 *
 * 数据源（全部既有、零新端点）：story.analysis.summary / story.forecast.events[].date /
 * GET /api/macro/calendar?days=30（ticker 命中项 + 全局项）/
 * GET /api/stock/project-profile（license_events 未来项，与深度档案卡共用模块级 TTL 缓存）/
 * recordOf(story)。 */
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import { currentPendingEvents, recordOf } from '@/modules/present/lib/signals'
import { fetchProjectProfileCached, getProjectProfileCached, LICENSE_ACTION_LABELS, type ProjectProfilePayload } from '@/modules/present/lib/projectProfile'
import type { Story } from '@/types/news'

// ── /api/macro/calendar 单项（服务端 macro-calendar.mjs 输出形状，与 MacroCalendarStrip 同）──
type MacroEvent = { date: string; title: string; type: string; note?: string; ticker?: string; source?: string }

/** 催化窗口（日历天）：「未来 14–28 天」取上界 28——超窗不进（催化 ≠ 历史）。 */
const CATALYST_WINDOW_DAYS = 28
/** 催化行展开态最多列出的条数（「≤5 条 + 展开」）。 */
const CATALYST_MAX = 5

const MACRO_TTL_MS = 10 * 60_000
let macroCache: { at: number; data: MacroEvent[] } | null = null
let macroInFlight: Promise<MacroEvent[]> | null = null

/** 宏观日历旁路读取（60s 轮询面在 MacroCalendarStrip；本行只要「未来窗口」，
 * 10 分钟模块级 TTL + in-flight 去重——同屏多票反复切股不重复打端点）。 */
function getMacroCached(): MacroEvent[] | null {
  return macroCache && Date.now() - macroCache.at < MACRO_TTL_MS ? macroCache.data : null
}

async function loadMacroCalendar(): Promise<MacroEvent[]> {
  const hit = getMacroCached()
  if (hit) return hit
  if (macroInFlight) return macroInFlight
  const p = fetch('/api/macro/calendar?days=30', { cache: 'no-store' })
    .then((r) => {
      if (!r.ok) throw new Error(`macro ${r.status}`)
      return r.json() as Promise<{ events?: MacroEvent[] }>
    })
    .then((d) => {
      const events = Array.isArray(d?.events) ? d.events : []
      macroCache = { at: Date.now(), data: events }
      return events
    })
  macroInFlight = p
  p.finally(() => { macroInFlight = null }).catch(() => {})
  return p
}

/** 本地历日 + n 天的 YYYY-MM-DD（催化窗口右界；与 todayLocal 同口径）。 */
function plusDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** 距今天数（本地历日差；跨月/跨年安全，与 MacroCalendarStrip.daysUntil 同口径）。 */
function daysFromToday(dateStr: string, today: string): number {
  const [y, m, d] = dateStr.split('-').map(Number)
  const [ty, tm, td] = today.split('-').map(Number)
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86_400_000)
}

/** 倒计时文案（「今天」「明天」「N 天后」；已过/无效返回空串——催化不写过去时）。 */
function countdownOf(dateStr: string, today: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return ''
  const n = daysFromToday(dateStr, today)
  if (n < 0) return ''
  return n === 0 ? '今天' : n === 1 ? '明天' : `${n} 天后`
}

/** 催化日期展示：日粒度 MM/DD；月粒度（license_events）「YYYY/MM」。 */
function catalystDateLabel(dateStr: string): string {
  return dateStr.length === 7 ? dateStr.replace('-', '/') : fmtDateMD(dateStr)
}

// ── ① 定位（纯展示抽取）────────────────────────────────────────────────────

/** 「值钱在哪」判据词表（展示层语义判据，不改写原文；命中即原句直出）。 */
const VALUE_POINT_RE = /值钱|价值|低估|高估|估值|成长|盈利|利润|业绩|分红|股息|回报|储量|订单|营收|毛利|现金流|资产|管线|份额|定价权|受益|提价|放量|增量|拐点|看点|护城河|龙头|领先|优势|韧性|想象空间/

/** 摘要首句（≤max 字；按句末标点切，无标点整句；纯抽取零改写）。 */
export function firstSentenceOf(text: string, max = 80): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return ''
  const m = t.match(/^[^。！？；]*[。！？；]?/)
  const s = (m ? m[0] : t).replace(/[。！？；]\s*$/, '').trim()
  return s.length > max ? s.slice(0, max) : s
}

/** ① 定位行（槽①）：summary 首句含「值钱在哪」→ 直出；不含 → 原句 +
 * 「查看更多分析」（hint=true，由调用方给展开入口）。 */
export function thesisLineOf(summary: string): { text: string; hint: boolean } {
  const s = firstSentenceOf(summary)
  if (!s) return { text: '', hint: false }
  return VALUE_POINT_RE.test(s) ? { text: s, hint: false } : { text: s, hint: true }
}

// ── ③ 催化日历（本股事件预测日 + 宏观日历 ticker 命中/全局项 + 许可时间线未来项）──

interface CatalystItem {
  date: string
  label: string
  kind: 'pred' | 'macro' | 'license'
}

function useCatalysts(story: Story, ticker: string): CatalystItem[] {
  const [macro, setMacro] = useState<MacroEvent[]>(() => getMacroCached() ?? [])
  const [profile, setProfile] = useState<ProjectProfilePayload | null>(() => (ticker ? getProjectProfileCached(ticker) : null))
  useEffect(() => {
    if (!ticker) return
    let stop = false
    void loadMacroCalendar().then((d) => { if (!stop) setMacro(d) }).catch(() => { /* 旁路失败：催化行只用本股预测日 */ })
    void fetchProjectProfileCached(ticker).then((d) => { if (!stop) setProfile(d) }).catch(() => { /* 同上 */ })
    return () => { stop = true }
  }, [ticker])

  return useMemo(() => {
    const today = todayLocal()
    const hi = plusDays(today, CATALYST_WINDOW_DAYS)
    const out: CatalystItem[] = []
    // 本股事件预测（待验证 + 窗口内）
    for (const e of currentPendingEvents(story.forecast)) {
      const d = String(e.date ?? '').slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue
      if (d < today || d > hi) continue
      out.push({ date: d, label: e.title, kind: 'pred' })
    }
    // 宏观日历：ticker 命中项 + 全局项（无 ticker 字段）
    const up = ticker.toUpperCase()
    for (const e of macro) {
      const d = String(e.date ?? '').slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d < today || d > hi) continue
      if (e.ticker && String(e.ticker).toUpperCase() !== up) continue
      out.push({ date: d, label: e.title, kind: 'macro' })
    }
    // 许可时间线未来项（月粒度；YYYY-MM ≥ 本月即未来）
    for (const p of profile?.projects ?? []) {
      for (const ev of p.license_events ?? []) {
        const d = String(ev.date ?? '')
        if (!/^\d{4}-\d{2}/.test(d) || d.slice(0, 7) < today.slice(0, 7)) continue
        out.push({
          date: d.length === 7 ? d : d.slice(0, 10),
          label: `${p.asset_name} · ${LICENSE_ACTION_LABELS[ev.action] ?? ev.action}`,
          kind: 'license',
        })
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date))
  }, [story, ticker, macro, profile])
}

// ── 三块槽 ────────────────────────────────────────────────────────────────

/** ① 一句话定位：默认 375 两行 / ≥640 一行（clamp-2/clamp-1），**点击展开全文**。
 *
 * 实测 （A-2）：本行原为纯 clamp + title——「综合金融与科技生态领先，
 * 大模…」「华熙生物基本面喜忧参半，原料…」三页一致，全页最该读完的一句只存在于 hover
 * title（触屏零可达），且 hint 为 false 时连「查看更多分析」入口都没有。R1 已定规矩：
 * line-clamp 位必须带点击展开=完整可复核（OverviewPane RationalePreview / EventsPane
 * FilterRationaleCard 同款）。此处补上同一交互：点整行展开/收起，title 仅作悬停补充。
 * 高度：默认态不变（预算首访默认态测）；展开态由用户主动触发。 */
function ThesisSlot({ text, hint, onMore }: { text: string; hint: boolean; onMore?: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <div data-decision-slot="thesis" className="min-w-0 px-2.5 py-0.5 sm:py-px">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? '点击收起定位' : '点击展开定位全文'}
        className="block w-full text-left"
      >
        <p className={cn('text-[12px] leading-4 text-ink', !open && 'line-clamp-2 sm:line-clamp-1')} title={text}>{text}</p>
      </button>
      {hint && onMore && (
        <button type="button" onClick={onMore} className="text-[11px] leading-4 text-blue transition hover:underline">
          查看更多分析
        </button>
      )}
    </div>
  )
}

/** ③ 催化日历：默认只显最近一条 + `+N`（整行可点展开）；展开态最多 5 条。
 * 口径：窗口未来 28 天；倒计时「N 天后」；月粒度项（许可）标 YYYY/MM。
 * `+N` 语义（A-5）：未列出的其余条数——说明进 title，触屏等价 = 点开即。 */
function CatalystSlot({ items }: { items: CatalystItem[] }) {
  const [open, setOpen] = useState(false)
  const today = todayLocal()
  if (!items.length) return null
  const first = items[0]
  const rest = items.length - 1
  return (
    <div data-decision-slot="catalyst" className="min-w-0 border-t border-rule px-2.5 py-0.5 sm:col-span-2 sm:row-start-3 sm:py-0">
      <button
        type="button"
        aria-expanded={open}
        disabled={rest === 0}
        onClick={() => setOpen((v) => !v)}
        title={rest > 0 ? (open ? '收起催化' : `展开全部催化（${items.length} 条，未来 ${CATALYST_WINDOW_DAYS} 天）`) : first.label}
        className="flex w-full min-w-0 items-baseline gap-1.5 text-left leading-4 sm:leading-[15px] disabled:cursor-default"
      >
        <span className="shrink-0 text-[11px] font-bold text-ink2">催化</span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{catalystDateLabel(first.date)}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink">{first.label}</span>
        <span className="shrink-0 text-[11px] text-ink2">{countdownOf(first.date, today)}</span>
        {/* 计数徽标（A-5）：`+N` 原无任何说明。数字本义
 = 本行未列出的其余催化条数（窗口内共 items.length 条）；语义进 title，触屏等价 =
 点本行即展开全部。可见字面保持 `+N ▾`（375px 行宽预算）。 */}
        {rest > 0 && (
          <span
            className="shrink-0 text-[11px] font-bold text-ink2"
            title={`另有 ${rest} 条催化（未来 ${CATALYST_WINDOW_DAYS} 天内的日程，共 ${items.length} 条）——点击本行展开`}
          >
            {`+${rest}`}{open ? ' ▴' : ' ▾'}
          </span>
        )}
      </button>
      {open && rest > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {items.slice(1, CATALYST_MAX).map((c, i) => (
            <li key={`${c.date}-${i}`} className="flex min-w-0 items-baseline gap-1.5">
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{catalystDateLabel(c.date)}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-ink" title={c.label}>{c.label}</span>
              <span className="shrink-0 text-[11px] text-ink2">{countdownOf(c.date, today)}</span>
            </li>
          ))}
          {items.length > CATALYST_MAX && (
            <li className="text-[11px] text-ink2">另有 {items.length - CATALYST_MAX} 条未列出</li>
          )}
        </ul>
      )}
    </div>
  )
}

/** ⑤ 战绩小标（原 RecordMini 上提）：命中/未中分子分母常驻（data-lineage，不折叠）；
 * 无已验证但有待验证 → 「命中 0 · 未中 0 · 待验证 N」（真实计数，不藏）；整块点进预测记录。 */
function RecordSlot({ story }: { story: Story }) {
  const rec = useMemo(() => recordOf(story), [story])
  const done = rec.hit + rec.miss
  if (done === 0 && rec.pending === 0) return null
  const parts = done > 0
    ? [
        `命中 ${rec.hit}`,
        `未中 ${rec.miss}`,
        ...(rec.partial > 0 ? [`部分 ${rec.partial}`] : []),
        ...(rec.rate != null ? [`命中率 ${(rec.rate * 100).toFixed(0)}%`] : []),
      ]
    : [`命中 0`, `未中 0`, `待验证 ${rec.pending}`]
  return (
    <div data-decision-slot="record" className="min-w-0 border-t border-rule px-2.5 py-0.5 sm:border-t-0 sm:col-start-2 sm:row-start-1 sm:py-px">
      <Link
        to="/forecast"
        className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 leading-4"
        title={`进预测记录看全部预测 · 本块仅计该股直接关联的事件预测（共 ${rec.total} 笔）；跨专题（如恒指）另计——见预测记录`}
      >
        {/* 范围可见标注：本处 = 事件预测口径（已验证 + 待验证）。
 范围词内联在标签后（10px）——两档都常驻：<sm 记录槽是整行
 宽（375px 实测一排放得下 战绩+范围词+计数+→，不涨行高）；≥sm 记录槽半宽，计数行
 本来就折第二行（生产同款 37px； 收敛 34px，加范围词不新增行）。 */}
        <span className="shrink-0 text-[11px] font-bold text-ink2">战绩</span>
        <span className="shrink-0 text-[11px] text-ink2">事件</span>
        <span data-lineage className="inline-block text-[11px] text-ink2">{parts.join(' · ')}</span>
        <span className="shrink-0 text-[11px] text-blue">→</span>
      </Link>
      {/* 跨专题战绩说明：本块 = 该股直接关联事件预测（recordOf(story)）；
 跨专题（如恒指）不进本块、并入预测记录。
 可见性口径：<sm 常驻一行（触屏无 hover，口径必须可。375px 实测 ≤168 内），
 ≥sm 收进 Link title—— 高度预算在 ≥640 很紧（收敛后 ARU.AX 实测
 99/104；此前 113/104），任何新增行都会破闸；桌面悬停等价可读。 */}
      <p className="text-[12px] leading-4 text-ink2 sm:hidden">仅计该股直接关联预测；跨专题（如恒指）另计——见预测记录</p>
    </div>
  )
}

/** 决策行（三块）。
 * 空态口径：①③⑤ 任一件无数据 → 该块不渲染；三块全空 → 决策行整体不渲染。 */
export default function DecisionStrip({
  story, onMoreAnalysis,
}: {
  story: Story
  /** 「查看更多分析」→ 展开 AI 分析全文（受控 + 记忆，见 lib/iaOpen） */
  onMoreAnalysis?: () => void
}) {
  const ticker = story.tickers?.[0] ?? ''
  const thesis = useMemo(() => thesisLineOf(story.analysis?.summary ?? ''), [story.analysis])
  const catalysts = useCatalysts(story, ticker)
  const rec = useMemo(() => recordOf(story), [story])
  const hasRecord = rec.hit + rec.miss > 0 || rec.pending > 0

  return (
    <section data-decision-strip aria-label="决策行" className="mt-1.5 border border-rule bg-paper2/40">
      <div className="grid grid-cols-1 sm:grid-cols-2">
        {thesis.text && <ThesisSlot text={thesis.text} hint={thesis.hint} onMore={onMoreAnalysis} />}
        {hasRecord && <RecordSlot story={story} />}
        <CatalystSlot items={catalysts} />
      </div>
    </section>
  )
}
