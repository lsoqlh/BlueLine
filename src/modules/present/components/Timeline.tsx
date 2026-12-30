import { forecastHistory } from '@/modules/present/lib/signals'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Link } from 'react-router'
import { GitBranch, LocateFixed, Pencil, Search, X } from 'lucide-react'
import type { ForecastEvent, NewsEvent, Story } from '@/types/news'
import { eventCredibility, getSource, tagLabel, tagMatches } from '@/data/mockData'
import { searchTokens, textIncludes } from '@/modules/present/lib/search'
import { CredibilityBadge, isDataInjectSource, safeSourceUrl, SourceChip, TagChip } from '@/modules/present/components/chips'
import { CorrectionLine, CorrectionTag } from '@/modules/present/components/CorrectionMarks'
import { summaryForDisplay } from '@/modules/present/lib/correction'
import { EventImage } from '@/modules/present/components/EventImage'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate as libFmtDate, fmtDateCN as libFmtDateCN, fmtDateCNShort as libFmtDateCNShort } from '@/modules/present/lib/dates'
import { articleCoverage, articleSources } from '@/modules/present/lib/articleSources'
import { dayMillis, eventTimeMs, forecastDeadline, historyPeriods, isoDay, type Period } from '@/modules/present/lib/historyPeriods'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

/** 全站日期格式单点：YYYY-MM-DD / 月份分组标签 YYYY-MM。
 * 本地 toLocaleDateString 版本已删除——曾产出「YYYY年M月D日」，属全站 ≥5 种格式之一。 */
const fmtDate = (iso: string) => libFmtDate(iso)
const fmtMonth = (iso: string) => libFmtDate(iso).slice(0, 7)
const fmtDateCN = (iso: string | Date) => libFmtDateCN(iso)
const fmtDateCNShort = (iso: string | Date) => libFmtDateCNShort(iso)
/** 月分组键（YYYY-MM）的读者显示：2026年1月。 */
const fmtMonthCN = (label: string) => {
  const m = /^(\d{4})-(\d{2})$/.exec(label)
  return m ? `${m[1]}年${Number(m[2])}月` : label || '未标日期'
}

function periodLabel(period: Period) {
  const start = isoDay(period.start)
  const end = isoDay(period.end - 1)
  return start === end ? start : `${start} – ${end}`
}

function periodDescription(period: ReturnType<typeof historyPeriods>[number]) {
  return [
    `${period.count} 条事件`,
    `${period.majors} 条关键事件`,
    `${period.corrections} 条已更正`,
    `${period.linked} 条有原文链接`,
    `${period.official} 条有官方来源`,
    `${period.due} 条预测到期`,
  ].join(' · ')
}

/** 滚动到条目：按月折叠后目标可能还没挂上 DOM（在「展开本月」之后），
 * 因此先按帧重试等它出现，再滚。避免树导航/日期轨/深链点进折叠月时静默无反应。 */
function scrollToEventWhenReady(id: string) {
  let tries = 0
  const tick = () => {
    const el = document.getElementById(`ev-${id}`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    if (tries++ < 90) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

/** 光晕/阴影的 rgba 三元组一律取同色相 token（up/blue），非新造色值—— 白名单口径。 */
function Spine({ major, fresh }: { major: boolean; fresh: boolean }) {
  return (
    <>
      <span
        className={cn(
          'absolute -left-5 top-4 flex h-4 w-4 items-center justify-center rounded-full border-2 border-paper sm:-left-8',
          major ? 'bg-up shadow-[0_0_12px_rgba(185,53,38,0.9)]' : 'bg-ink2',
          fresh && 'bg-brass',
        )}
      />
      <span className="absolute -left-[14px] top-[23px] h-px w-2 bg-ink2 sm:-left-[22px] sm:w-[14px]" />
    </>
  )
}

// 只允许该事件自己的文章地址。即使注册表中有网站地址也不能代替原文链接。
function eventSourceHref(ev: NewsEvent, sourceId: string): string | null {
  return safeSourceUrl(ev.sources?.find((s) => s.id === sourceId)?.url)
}

/** 来源列表区：`原文标题(外链)` + **换行** `来源名`（多来源 `/` 连接）。
 *
 * 体例抄 Readhub 话题页的来源列表（原文标题 → 外链 + 独立一行的来源名），结构**复用**
 * `EventPage.tsx:596` 的「原始链接」块（同 label 写法 / 同 `flex-wrap` / 同 ink2 11px 行高），
 * **不另造第二套样式**；无事件级 URL 时按 EventPage 同款诚实标注降级（标题留在原位、不可点），
 * `data-block="event-sources"` 两态都在 —— DOM 契约不随数据面变化。 */
function EventSourceList({ ev }: { ev: NewsEvent }) {
  const sources = articleSources(ev)
  if (!sources.length) return <p className="mt-2 text-[13px] text-ink2">暂无可展示的报道来源或原文链接。</p>
  const linked = sources.find((source) => source.url)
  return (
    <div data-block="event-sources" className="mt-1.5 border-t border-rule/70 pt-1.5">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] leading-5 text-ink2">
        <span className="shrink-0 font-semibold">原始链接</span>
        {/* data-unit="source-link" = 的「原文标题」槽位：**有事件级 URL 就是外链、没有就是纯文本**
 ——两态槽位都在（DOM 契约不随数据面变化），机检按槽位取、不按标签名取。 */}
        {linked?.url ? (
          <a
            data-unit="source-link"
            href={linked.url}
            target="_blank"
            rel="noopener noreferrer"
            title={`打开${linked.name}原文（新窗口）`}
            className="inline-flex min-h-6 min-w-0 items-center text-blue hover:underline"
          >
            {ev.title} ↗
          </a>
        ) : (
          <span data-unit="source-link" className="min-w-0 text-ink2">{ev.title}</span>
        )}
      </p>
      {/* 的第二行：来源名，多来源 `/` 连接。此处**不加「来源」label**——紧随其下的 chips 行
 已经有一个「来源」label，同卡两枚同样的 label 是噪音；本行按 Readhub 体例靠缩进归属上行。 */}
      <p data-unit="source-names" className="mt-0.5 text-[12px] leading-5 text-ink2">
        {sources.map((s) => `${s.name}${s.tier === 'official' ? '（官方）' : ''}${!s.url ? '（无原文链接）' : ''}`).join('/')}
      </p>
      {!linked?.url && <p className="text-[12px] leading-5 text-ink2">未收录这条事件的原文链接。</p>}
    </div>
  )
}

/** 来源区与标签区明确分隔：来源在上（可点击链接），标签在下；事件提及的股票在最下（进入个股页入口）。 */
function SourcesAndTags({
  ev, activeTags, onTagClick, linkable = true, onTickerClick,
}: {
  ev: NewsEvent
  activeTags: string[]
  onTagClick: (t: string) => void
  linkable?: boolean
  onTickerClick?: (symbol: string) => void
}) {
  // 来源 label 守卫（例外 4）：srv-data 等供应商伪来源 SourceChip 返回
  // null——只在有可见 chips 时才渲染「来源」label，否则 srv-data-only 事件会出现孤行 label。
  const visibleSources = ev.sourceIds.filter((id) => {
    const s = getSource(id)
    return s != null && !isDataInjectSource(s)
  })
  return (
    <div className="mt-3 space-y-2 border-t border-rule/70 pt-2.5" onClick={(e) => e.stopPropagation()}>
      {visibleSources.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12px] font-semibold text-ink2">来源</span>
          {visibleSources.map((id) => (
            <SourceChip key={id} sourceId={id} url={eventSourceHref(ev, id)} linkable={linkable} />
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[12px] font-semibold text-ink2">标签</span>
        {ev.tags.map((t) => (
          <TagChip key={t} tag={t} active={activeTags.includes(t)} onClick={() => onTagClick(t)} />
        ))}
      </div>
      {!MACRO_MODE && onTickerClick && (ev.tickers?.length ?? 0) > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12px] font-semibold text-ink2">股票</span>
          {ev.tickers!.map((sym) => (
            <button
              key={sym}
              type="button"
              title={`${sym} · 进入个股专题`}
              onClick={() => onTickerClick(sym)}
              className="inline-flex min-h-6 items-center rounded border border-brass/40 bg-brass/10 px-1.5 py-0.5 text-[12px] font-bold text-brass-deep transition hover:border-brass hover:text-brass-deep"
            >
              {sym}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** 事件详情区：摘要 / 更正行 / 来源列表区 / 标签与股票。
 * 条目本体只承载「日期 + 标题」——本2 站实测没有一家把「摘要 + 来源 + 标签」同时塞进条目
 * （财新 deepview 给摘要不给来源、Readhub 给来源但来源在时间线之外），二选一后我们统一走详情区。 */
function EventDetailBody({
  ev, activeTags, onTagClick, onTickerClick, density,
}: {
  ev: NewsEvent
  activeTags: string[]
  onTagClick: (t: string) => void
  onTickerClick?: (symbol: string) => void
  density: DensityMode
}) {
  return (
    <>
      <div
        data-unit="event-summary"
        className={cn('mt-2 rounded-none border border-rule bg-paper/60', density === 'compact' ? 'p-2.5 sm:p-3' : 'p-3')}
      >
        <div className="text-[12px] font-semibold text-ink2">{ev.summary ? 'AI 摘要' : '暂无摘要'}</div>
        {/* 更正前缀去重：摘要若带更正前缀，剥掉（更正行紧随其后呈现） */}
        <p className={cn('mt-1 max-w-[68ch] text-[15px] leading-[1.65] text-ink', density === 'compact' && 'line-clamp-3 sm:line-clamp-none')}>
          {summaryForDisplay(ev)}
        </p>
      </div>
      <CorrectionLine ev={ev} />
      <EventSourceList ev={ev} />
      <Link to={`/event/${encodeURIComponent(ev.id)}`} className="inline-flex min-h-11 items-center text-[13px] font-semibold text-blue hover:underline">
        查看事件详情与前后进展 →
      </Link>
      <SourcesAndTags ev={ev} activeTags={activeTags} onTagClick={onTagClick} onTickerClick={onTickerClick} />
    </>
  )
}

/** 条目做瘦后的**唯一**条目形态：`日期 + 标题(链接)`；
 * 摘要、来源、标签、图、股票一律下沉到展开态（= 来源列表区所在处）。
 *
 * 与旧实现的两点差别，都有实测依据：
 * ① 主事件（major）不再默认摊开成整卡——旧实现里 major 是常驻大卡（本页实测 310px/条，
 * 同页普通条目 37px），与 「条目 = 日期 + 标题」直接冲突。现在 major 与普通条目**同为
 * 折叠行**，「关键节点」的强调改由朱砂红圆点 + 加粗标题 + `border-up/40` 保留。
 * ② 折叠态不再预览摘要（旧实现在 compact 档的手机端 `sm:hidden` 里塞了一行摘要）——
 * 摘要只有一个归属地：详情区。 */
function EventItem({
  ev, fresh, activeTags, onTagClick, density, forceOpen = false, defaultOpen = false,
  canDelete, onDelete, canEdit, onEdit, onTickerClick,
}: {
  ev: NewsEvent
  fresh: boolean
  activeTags: string[]
  onTagClick: (t: string) => void
  density: DensityMode
  forceOpen?: boolean
  /** 首次渲染即展开（由父级指定"当前排序档下的第一条"）——仍可手动收起。 */
  defaultOpen?: boolean
  canDelete?: boolean
  onDelete?: (id: string) => void
  canEdit?: boolean
  onEdit?: (id: string) => void
  onTickerClick?: (symbol: string) => void
}) {
  const [expanded, setExpanded] = useState(defaultOpen)
  const open = forceOpen || expanded || density === 'detailed'
  const major = Boolean(ev.major)
  const sources = articleSources(ev)

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-expanded={false}
        className={cn(
          'relative ml-5 min-h-11 w-[calc(100%-1.25rem)] text-left transition sm:ml-8 sm:w-[calc(100%-2rem)]',
          density === 'compact'
            ? 'grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1 rounded-none border-0 border-b border-rule/70 bg-transparent px-0 py-2.5 hover:bg-paper2/30 sm:flex sm:items-center sm:gap-3 sm:rounded-none sm:border sm:bg-paper2/35 sm:px-3 sm:py-2'
            : 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 rounded-none border border-rule/70 bg-paper2/40 px-3 py-2 hover:border-rule hover:bg-paper2/80 sm:flex sm:gap-3',
          fresh && 'border-brass/50',
          major && 'sm:border-up/40',
        )}
      >
        <Spine major={major} fresh={fresh} />
        <time className={cn('shrink-0 text-[12px] tabular-nums text-ink2', density === 'compact' && 'pt-0.5')} title={fmtDate(ev.date)}>{fmtDateCNShort(ev.date)}</time>
        <span className="min-w-0 sm:flex-1">
          <span
            data-unit="event-title"
            className={cn(
              'block min-w-0 text-ink',
              major && 'font-semibold',
              density === 'compact' ? 'line-clamp-2 text-[14px] leading-snug' : 'line-clamp-2 text-[14px] leading-snug sm:line-clamp-1',
            )}
          >
            {ev.title}
          </span>
          {/* 更正贯穿：折叠行也带徽标——不展开也能看到「已更正」 */}
          <CorrectionTag ev={ev} className="mt-0.5 inline-block" />
        </span>
        <span className="col-start-2 flex min-w-0 flex-wrap items-center gap-2 sm:col-auto sm:ml-auto sm:flex-nowrap">
          {fresh && (
            <span className="shrink-0 rounded border border-brass/60 px-1.5 py-0.5 text-[12px] font-bold text-brass">新</span>
          )}
          {density === 'compact' && sources.length > 0 && (
            <span className="shrink-0 text-[12px] font-semibold text-ink2">{sources.length} 源</span>
          )}
          {sources.length > 0 && <CredibilityBadge score={eventCredibility(ev)} />}
          <span className="shrink-0 text-[12px] font-bold text-blue">▸ 展开</span>
        </span>
      </button>
    )
  }

  return (
    <div
      className={cn(
        'relative ml-5 rounded-none border bg-paper2/70 transition sm:ml-8',
        density === 'compact' ? 'p-3' : 'p-4',
        major ? 'border-up/40 shadow-[0_0_30px_-12px_rgba(185,53,38,0.4)]' : 'border-rule',
        fresh && 'border-brass/60',
      )}
    >
      <Spine major={major} fresh={fresh} />
      {/* 要素行（同口径：label ink2 / value ink）：时间 / 地点 */}
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink2">
        <time className="font-medium tabular-nums text-ink2" title={fmtDate(ev.date)}>{fmtDateCNShort(ev.date)}</time>
        {major && <span className="border border-up/50 px-1 font-bold text-up">关键事件</span>}
        <span>{sources.length} 家来源 · {sources.filter((source) => source.url).length} 家有原文链接</span>
        {sources.some((source) => source.tier === 'official') && <span>含官方来源</span>}
        {fresh && (
          <span className="rounded border border-brass/60 px-1.5 py-0.5 text-[12px] font-bold text-brass">
            AI 代理添加
          </span>
        )}
        {ev.location && <span className="text-ink2">地点 {ev.location.place}</span>}
        {sources.length > 0 && <span className="ml-auto"><CredibilityBadge score={eventCredibility(ev)} /></span>}
      </div>
      {/* 语义层级：故事时间线节标题是 h2，事件标题必须紧随 h3（原 h4 属无原因跳级，
 已实测 h2→h4）。 */}
      <h3 data-unit="event-title" className={cn('mt-1.5 font-semibold leading-snug text-ink', major ? 'text-[17px]' : 'text-[15px]')}>
        {ev.title}
        <CorrectionTag ev={ev} className="ml-1.5 align-middle" />
      </h3>
      <EventImage ev={ev} />

      <EventDetailBody
        ev={ev}
        activeTags={activeTags}
        onTagClick={onTagClick}
        onTickerClick={onTickerClick}
        density={density}
      />

      {!forceOpen && density !== 'detailed' && (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="mt-2 text-[12px] text-blue hover:text-blue"
        >
          ▾ 收起
        </button>
      )}
      {(canEdit || canDelete) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {canEdit && (
            <button
              type="button"
              onClick={() => onEdit?.(ev.id)}
              className="inline-flex items-center gap-1.5 rounded-none border border-rule px-2.5 py-1 text-[12px] text-ink transition active:scale-95 hover:border-ink2 hover:text-ink"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden />
              编辑
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`删除事件「${ev.title}」？`)) onDelete?.(ev.id)
              }}
              className="rounded-none border border-up/40 px-2.5 py-1 text-[12px] text-up transition active:scale-95 hover:bg-up/10"
            >
              删除事件
            </button>
          )}
        </div>
      )}
    </div>
  )
}

type SortOrder = 'newest' | 'oldest'
type DensityMode = 'compact' | 'standard' | 'detailed'

/** 阶段一：每组默认渲染条数。产品口径 = 3 条/月，
 * 「展开本月」后显示该月全部（UI 折叠，非请求级分页）。 */
const MONTH_PREVIEW = 3

interface SpineNavNode {
  ev: NewsEvent
  nearby: number
}

function buildCoreNodes(events: NewsEvent[]): SpineNavNode[] {
  const chronological = [...events].sort((a, b) => eventTimeMs(a) - eventTimeMs(b))
  const majors = chronological.filter((e) => e.major)
  let core = majors

  if (core.length < 3 && chronological.length > 0) {
    const wanted = Math.min(12, Math.max(3, Math.ceil(chronological.length / 6)))
    const step = chronological.length / wanted
    const sampled = Array.from({ length: wanted }, (_, i) => chronological[Math.floor(i * step)])
    core = Array.from(new Map([...majors, ...sampled].map((e) => [e.id, e])).values())
      .sort((a, b) => eventTimeMs(a) - eventTimeMs(b))
  }

  if (core.length > 18) {
    const mustKeep = core.filter((e) => e.major)
    const step = mustKeep.length / 18
    core = Array.from({ length: 18 }, (_, i) => mustKeep[Math.floor(i * step)])
  }

  return core.map((ev, idx) => {
    const start = eventTimeMs(ev)
    const end = idx < core.length - 1 ? eventTimeMs(core[idx + 1]) : Infinity
    const nearby = chronological.filter((e) => e.id !== ev.id && eventTimeMs(e) >= start && eventTimeMs(e) < end).length
    return { ev, nearby }
  })
}

function TimelineTreeNav({
  events, filteredCount, activeId, focusCore, onFocusCoreChange, onClearView, onJump,
}: {
  events: NewsEvent[]
  filteredCount: number
  activeId: string | null
  focusCore: boolean
  onFocusCoreChange: (value: boolean) => void
  onClearView: () => void
  onJump: (ev: NewsEvent) => void
}) {
  const [navOrder, setNavOrder] = useState<SortOrder>('oldest')
  const [mobileOpen, setMobileOpen] = useState(false)
  const nodes = useMemo(() => buildCoreNodes(events), [events])
  const orderedNodes = useMemo(
    () => [...nodes].sort((a, b) => navOrder === 'newest' ? eventTimeMs(b.ev) - eventTimeMs(a.ev) : eventTimeMs(a.ev) - eventTimeMs(b.ev)),
    [nodes, navOrder],
  )
  const groups = useMemo(() => {
    const out: { label: string; nodes: SpineNavNode[] }[] = []
    for (const node of orderedNodes) {
      const label = fmtMonth(node.ev.date)
      const last = out[out.length - 1]
      if (last?.label === label) last.nodes.push(node)
      else out.push({ label, nodes: [node] })
    }
    return out
  }, [orderedNodes])

  if (events.length < 10 || nodes.length < 3) return null
  const activeNodeId = nodes.find((n) => n.ev.id === activeId)?.ev.id

  return (
    <aside className="min-w-0 xl:sticky xl:top-4 xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto">
      <div className="rounded-none border border-rule bg-paper/80 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <GitBranch className="h-4 w-4 shrink-0 text-blue" aria-hidden />
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-ink">主干导航</div>
              <div className="text-[12px] text-ink2">{filteredCount}/{events.length} 条事件</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onFocusCoreChange(!focusCore)}
            className={cn(
              'min-h-9 rounded-md border px-2 py-1 text-[12px] font-semibold transition active:scale-95',
              focusCore
                ? 'border-blue/60 bg-blue/15 text-blue'
                : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
            )}
            title={focusCore ? '显示全部动态' : '只显示主干动态'}
          >
            {focusCore ? '全部' : '主干'}
          </button>
          <button
            type="button"
            onClick={() => setMobileOpen((v) => !v)}
            className="min-h-9 rounded-md border border-rule px-2 py-1 text-[12px] font-semibold text-ink2 transition active:scale-95 hover:border-ink2 hover:text-ink xl:hidden"
            aria-expanded={mobileOpen}
          >
            {mobileOpen ? '收起目录' : '展开目录'}
          </button>
        </div>

        <div className={cn('mt-3 rounded-md border border-rule p-0.5 text-[12px]', mobileOpen ? 'flex' : 'hidden xl:flex')}>
          {(['oldest', 'newest'] as SortOrder[]).map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setNavOrder(o)}
              className={cn(
                'flex-1 rounded px-2 py-1 transition active:scale-95',
                navOrder === o ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:text-ink',
              )}
              title={o === 'oldest' ? '主干导航按历史正序显示' : '主干导航按最新倒序显示'}
            >
              {o === 'oldest' ? '正序' : '倒序'}
            </button>
          ))}
        </div>

        <div className={cn('mt-3 space-y-3', mobileOpen ? 'block max-h-[45vh] overflow-y-auto pr-1' : 'hidden xl:block')}>
          {groups.map((group) => (
            <div key={group.label}>
              <div className="mb-1.5 text-[12px] font-semibold text-ink2">{fmtMonthCN(group.label)}</div>
              <div className="relative space-y-1.5 pl-3 before:absolute before:bottom-2 before:left-[3px] before:top-2 before:w-px before:bg-paper2">
                {group.nodes.map(({ ev, nearby }) => {
                  const active = ev.id === activeNodeId
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => onJump(ev)}
                      className={cn(
                        'group relative block w-full rounded-md px-2 py-1.5 text-left transition',
                        active ? 'bg-blue/15 ring-1 ring-blue/35' : 'hover:bg-paper2',
                      )}
                      title={`${fmtDate(ev.date)} · ${ev.title}`}
                    >
                      <span
                        className={cn(
                          'absolute -left-[13px] top-3 h-2 w-2 rounded-full border border-paper',
                          active ? 'bg-blue shadow-[0_0_8px_rgba(46,74,110,0.8)]' : ev.major ? 'bg-up' : 'bg-ink2',
                        )}
                      />
                      <div className="flex items-center gap-2 text-[12px] tabular-nums text-ink2">
                        <time title={fmtDate(ev.date)}>{fmtDateCNShort(ev.date)}</time>
                        {nearby > 0 && <span className="rounded bg-paper2 px-1 text-ink2">+{nearby}</span>}
                      </div>
                      <div className={cn('mt-0.5 line-clamp-2 text-[12px] leading-snug', active ? 'text-ink' : 'text-ink group-hover:text-ink')}>
                        {ev.title}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={onClearView}
          className={cn('mt-3 w-full items-center justify-center gap-1.5 rounded-md border border-rule px-2 py-1.5 text-[12px] text-ink2 transition hover:border-ink2 hover:text-ink', mobileOpen ? 'flex' : 'hidden xl:flex')}
          title="清除搜索、标签和时间聚焦"
        >
          <LocateFixed className="h-3.5 w-3.5" aria-hidden />
          重置视图
        </button>
      </div>
    </aside>
  )
}

/** 全景缩放条：按实际可用宽度减少时间分桶，保证每段都有完整的大目标命中区。
 * 所有分段共用一个 Tab 停靠点；方向键移动，Enter／Space 通过原生按钮执行缩放与取消。 */
function OverviewBar({
  events, forecasts, zoom, onZoom,
}: {
  events: NewsEvent[]
  forecasts: ForecastEvent[]
  zoom: Period | null
  onZoom: (z: Period | null) => void
}) {
  const keyboardHelpId = useId()
  const statusId = useId()
  const trackRef = useRef<HTMLDivElement>(null)
  const segmentRefs = useRef<Array<HTMLButtonElement | null>>([])
  const focusWithinRef = useRef(false)
  const [trackWidth, setTrackWidth] = useState(0)
  // 记录时间而非旧序号：宽度变化/事件补全导致重新分桶后，焦点仍落在原时间位置。
  const [focusTime, setFocusTime] = useState<number | null>(null)

  const buckets = useMemo(() => {
    const desiredCount = Math.min(12, Math.max(4, events.length * 2))
    const fitCount = trackWidth > 0 ? Math.max(1, Math.floor((trackWidth + 4) / 48)) : 4
    return historyPeriods(events, forecasts, Math.min(desiredCount, fitCount), articleCoverage)
  }, [events, forecasts, trackWidth])
  const hasBuckets = buckets.length > 0

  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    const update = () => {
      const width = track.getBoundingClientRect().width
      setTrackWidth((current) => Math.abs(current - width) > 0.1 ? width : current)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(track)
    return () => observer.disconnect()
  }, [hasBuckets])

  const activeIndex = zoom
    ? buckets.findIndex((b) => zoom.start >= b.start && zoom.start < b.end)
    : -1
  // Resizing changes the day boundaries. Keep the selected bar and the event filter in sync.
  useLayoutEffect(() => {
    if (!zoom) return
    const selected = buckets[activeIndex]
    if (!selected) onZoom(null)
    else if (selected.start !== zoom.start || selected.end !== zoom.end) onZoom({ start: selected.start, end: selected.end })
  }, [activeIndex, buckets, onZoom, zoom])
  const currentTime = focusTime ?? zoom?.start ?? buckets[0]?.start ?? 0
  const currentIndex = hasBuckets
    ? Math.max(0, buckets.findIndex((b) => currentTime >= b.start && currentTime < b.end))
    : -1

  // 重新分桶时的焦点协调。
  // 旧实现：只要 activeElement 的段号 ≠ 重算后的 currentIndex 就强制 focus 到 currentIndex。
  // 病灶：用户按一次 ArrowRight 后若恰逢完整事件历史到达（buckets 上界/边界全变），
  // 刚移到的目标段在新分桶里被重算成另一个序号 ⇒ 布局效应把焦点覆盖过去，
  // 表现为「一次按键跨 3 段」（分析样本 1→4）与 等待目标段超时。
  // 新口径：焦点仍在**有效分段**上时绝不抢焦点——以用户实际停靠的分段为准，把它的新
  // 时间同步进 focusTime（roving tabindex / 状态文案随之对齐 =「一次按键一段」）；
  // 只有焦点真的丢失（按钮被重分桶移除）或越界时，才恢复到 currentIndex 兜底。
  useLayoutEffect(() => {
    if (!focusWithinRef.current || currentIndex < 0) return
    const track = trackRef.current
    const active = document.activeElement as HTMLElement | null
    const activeRaw = active && track?.contains(active) ? active.getAttribute('data-overview-segment') : null
    const activeSegment = activeRaw == null ? null : Number(activeRaw)
    if (activeSegment != null && Number.isInteger(activeSegment) && activeSegment >= 0 && activeSegment < buckets.length) {
      if (activeSegment !== currentIndex) setFocusTime(buckets[activeSegment].start)
      return
    }
    segmentRefs.current[currentIndex]?.focus({ preventScroll: true })
  }, [buckets, currentIndex])

  if (!hasBuckets) return null
  const maxCount = Math.max(1, ...buckets.map((b) => b.count))
  const first = buckets[0].start
  const last = buckets[buckets.length - 1].end
  const upcoming = forecasts.filter((event) => !event.verdict && event.predType !== 'calendar')
  const dueDates = [...new Set(upcoming.map(forecastDeadline).filter((date): date is string => date != null && dayMillis(date) >= last))].sort()
  const currentBucket = buckets[currentIndex]

  const focusSegment = (index: number) => {
    const next = (index + buckets.length) % buckets.length
    setFocusTime(buckets[next].start)
    segmentRefs.current[next]?.focus({ preventScroll: true })
  }
  const onSegmentKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = index + 1
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = index - 1
    if (event.key === 'Home') nextIndex = 0
    if (event.key === 'End') nextIndex = buckets.length - 1
    if (nextIndex !== null) {
      event.preventDefault()
      focusSegment(nextIndex)
    }
  }

  return (
    <div className="mb-4 border-y border-ink bg-paper2/40 p-3" data-history-strip>
      <div className="mb-2 flex flex-col gap-1 text-[12px] text-ink2 sm:flex-row sm:items-center sm:justify-between">
        <span data-overview-title className="text-balance">事件分布 · 选择时段</span>
        <span data-overview-range className="whitespace-nowrap tabular-nums">
          {periodLabel({ start: first, end: last })}
        </span>
      </div>
      <p className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-5 text-ink2">
        <span><span aria-hidden className="mr-1 inline-block h-2 w-2 bg-blue" />有原文链接</span>
        <span><span aria-hidden className="mr-1 inline-block h-2 w-2 bg-ink2/40" />无原文链接</span>
        <span className="text-up">◆ 关键事件</span><span><b>更</b> 有更正</span><span className="text-brass-deep">◇ 预测到期</span>
      </p>
      <p id={keyboardHelpId} className="sr-only">
        全景时间段共用一个 Tab 停靠点。使用方向键切换分段，Home 和 End 移到首尾，Enter 或空格放大；再次操作当前聚焦区间可取消。
      </p>
      <div
        ref={trackRef}
        data-overview-toolbar
        role="toolbar"
        aria-label="专题全景时间段"
        aria-orientation="horizontal"
        aria-describedby={`${keyboardHelpId} ${statusId}`}
        className="flex items-stretch gap-1 border-b border-rule"
        onFocusCapture={() => { focusWithinRef.current = true }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget as Node | null
          if (!next || !event.currentTarget.contains(next)) focusWithinRef.current = false
        }}
      >
        {buckets.map((b, i) => {
          const active = i === activeIndex
          const label = `${periodLabel(b)} · ${periodDescription(b)}${active ? ' · 当前聚焦' : ''}`
          return (
            <button
              key={i}
              ref={(node) => { segmentRefs.current[i] = node }}
              type="button"
              data-overview-segment={i}
              data-overview-active={active ? 'true' : 'false'}
              data-overview-count={b.count}
              data-period-start={isoDay(b.start)}
              data-period-end={isoDay(b.end - 1)}
              data-linked={b.linked}
              data-official={b.official}
              data-corrections={b.corrections}
              data-forecast-due={b.due}
              tabIndex={i === currentIndex ? 0 : -1}
              aria-pressed={active}
              aria-label={label}
              title={label}
              onFocus={() => setFocusTime(b.start)}
              onKeyDown={(event) => onSegmentKeyDown(event, i)}
              onClick={() => {
                setFocusTime(b.start)
                onZoom(active ? null : { start: b.start, end: b.end })
              }}
              className={cn(
                'flex h-11 min-w-0 flex-1 items-end relative mt-11 justify-center outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue',
                active ? 'bg-blue/10 ring-2 ring-ink' : 'hover:bg-blue/10',
              )}
            >
              <span aria-hidden className="absolute -top-11 w-full text-center text-[12px] leading-5">
                <span className="block h-5 whitespace-nowrap font-bold">
                  {b.majors > 0 && <span className="text-up">◆</span>}
                  {b.corrections > 0 && '更'}
                  {b.due > 0 && <span className="text-brass-deep">◇</span>}
                </span>
                <span className="font-mono tabular-nums">{b.count}</span>
              </span>
              <span aria-hidden className="flex w-full items-end bg-ink2/40"
                style={{ height: b.count ? `${Math.max(3, b.count / maxCount * 100)}%` : '0%' }}>
                <span className="w-full bg-blue" style={{ height: `${b.linked / (b.count || 1) * 100}%` }} />
              </span>
            </button>
          )
        })}
      </div>
      <div aria-hidden className="mt-1 flex justify-between text-[12px] tabular-nums text-ink2">
        <span>{isoDay(first)}</span>
        {buckets.length > 6 && <span>{isoDay(buckets[Math.floor(buckets.length / 2)].start)}</span>}
        {last - first > 86_400_000 && <span>{isoDay(last - 1)}</span>}
      </div>
      <p id={statusId} data-overview-status aria-live="polite" aria-atomic="true" className="mt-2 border-t border-rule pt-2 text-[12px] leading-5 text-ink2">
        <span className="block font-semibold text-ink">
          {zoom ? `已聚焦 ${periodLabel(zoom)} · 再次选择可取消` : '尚未聚焦 · 选择柱形查看这段时间的事件'}
        </span>
        {`第 ${currentIndex + 1}/${buckets.length} 段 · ${periodLabel(currentBucket)}`}
        <span className="block">{periodDescription(currentBucket)}</span>
      </p>
      {upcoming.length > 0 && (
        <a href="#forecast" className="mt-2 flex min-h-11 flex-wrap items-center gap-x-2 border-t border-dashed border-brass/60 text-[13px] text-blue hover:underline">
          <span className="font-semibold">待验证预测 →</span>
          {dueDates.length > 0 && <span className="tabular-nums">时间线之后到期 · {dueDates.slice(0, 3).join(' / ')}</span>}
          {upcoming.some((event) => event.dateSensitivity === 'date_insensitive') && <span>含持续观察项</span>}
        </a>
      )}
    </div>
  )
}

/**
 * 日期轨：时间线左侧的垂直滚动导航，随页面滚动 sticky 居中。
 * 滚动到某个事件时对应节点高亮放大；点击节点平滑滚动到事件。 */
function DateRail({ events, activeId, onJump }: { events: NewsEvent[]; activeId: string | null; onJump: (ev: NewsEvent) => void }) {
  // 节点过多时均匀抽样，保持可读
  const nodes = useMemo(() => {
    if (events.length <= 28) return events
    const step = events.length / 28
    return Array.from({ length: 28 }, (_, i) => events[Math.floor(i * step)])
  }, [events])
  if (!nodes.length) return null

  return (
    <div className="pointer-events-none absolute inset-y-0 -left-28 hidden w-24 lg:block">
      <div className="sticky top-[42vh] flex max-h-[50vh] flex-col items-end justify-center gap-1 overflow-hidden pr-3">
        {nodes.map((ev, idx) => {
          const active = ev.id === activeId
          const d = new Date(ev.date)
          const y = d.getFullYear()
          const m = d.getMonth() + 1
          const prev = idx > 0 ? new Date(nodes[idx - 1].date) : null
          const monthChanged = !prev || prev.getFullYear() !== y || prev.getMonth() + 1 !== m
          const yearChanged = !prev || prev.getFullYear() !== y
          // 标签：当前查看 → YYYY-MM-DD；月份首节点 → YYYY-MM（同月内跨年必为新年首节点）；其余 → 日（零填充）
          const label = active
            ? fmtDateCN(ev.date)
            : monthChanged
              ? yearChanged && idx > 0 ? `${y}年${m}月` : `${m}月`
              : `${d.getDate()}日`
          return (
            <button
              key={ev.id}
              type="button"
              title={`${fmtDateCN(ev.date)} · ${ev.title}`}
              onClick={() => onJump(ev)}
              className="pointer-events-auto flex items-center justify-end gap-1.5 transition"
            >
              <span
                className={cn(
                  'whitespace-nowrap text-[12px] tabular-nums transition-all',
                  active
                    ? 'font-bold text-blue opacity-100'
                    : monthChanged
                      ? 'font-semibold text-ink2 opacity-90'
                      : 'text-ink2 opacity-60 hover:opacity-100',
                )}
              >
                {label}
              </span>
              <span
                className={cn(
                  'shrink-0 rounded-full transition-all duration-300',
                  active
                    ? 'h-2.5 w-2.5 bg-blue shadow-[0_0_8px_rgba(46,74,110,0.8)]'
                    : ev.major
                      ? 'h-1.5 w-1.5 bg-up/80'
                      : 'h-1.5 w-1.5 bg-ink2 hover:bg-ink2',
                )}
              />
            </button>
          )
        })}
      </div>
    </div>
  )
}

export default function Timeline({
  story, freshIds, activeTags, onTagClick, onClearTags, canDelete, onDeleteEvent, canEdit, onEditEvent, onTickerClick,
}: {
  story: Story
  freshIds: Set<string>
  activeTags: string[]
  onTagClick: (t: string) => void
  onClearTags?: () => void
  canDelete?: boolean
  onDeleteEvent?: (id: string) => void
  canEdit?: boolean
  onEditEvent?: (id: string) => void
  /** 点击事件里标注的股票代码：进入/创建个股专题（由 StoryPage 提供） */
  onTickerClick?: (symbol: string) => void
}) {
  const forecasts = useMemo(() => forecastHistory(story.forecast), [story.forecast])
  const [order, setOrder] = useState<SortOrder>('newest')
  const [density, setDensity] = useState<DensityMode>('compact')
  const [minorsExpanded, setMinorsExpanded] = useState(false)
  const [search, setSearch] = useState('')
  const [zoom, setZoom] = useState<{ start: number; end: number } | null>(null)
  const [activeEventId, setActiveEventId] = useState<string | null>(null)
  const [focusCore, setFocusCore] = useState(false)
  // 阶段一：按月折叠。默认每组只渲染 MONTH_PREVIEW 条
  // 组头按钮展开该月全部；**这是 UI 折叠，不是请求级分页**——eventsTruncated/eventTotal
  // 与 /api/story/:id/events 的语义一个字节都不动。
  const [expandedMonths, setExpandedMonths] = useState<Set<string>>(new Set())
  // 默认只展示最近 3 个月；更早月份先折叠成组头。
  const [olderMonthsOpen, setOlderMonthsOpen] = useState(false)
  const [hashTargetId, setHashTargetId] = useState<string | null>(null)
  const coreIds = useMemo(() => new Set(buildCoreNodes(story.events).map((n) => n.ev.id)), [story.events])
  const hasTreeNav = story.events.length >= 10 && coreIds.size >= 3

  // 切专题（A→B 导航）时折叠态复位——否则会把上一个专题展开的月份带过来。
  useEffect(() => { setExpandedMonths(new Set()); setOlderMonthsOpen(false) }, [story.id])

  const filtered = useMemo(() => {
    let evs = [...story.events].sort((a, b) =>
      order === 'newest' ? eventTimeMs(b) - eventTimeMs(a) : eventTimeMs(a) - eventTimeMs(b),
    )
    if (zoom) {
      evs = evs.filter((e) => {
        const t = eventTimeMs(e)
        return t >= zoom.start && t < zoom.end
      })
    }
    if (activeTags.length) {
      evs = evs.filter((e) => e.tags.some((t) => activeTags.some((f) => tagMatches(f, t))))
    }
    if (focusCore) evs = evs.filter((e) => coreIds.has(e.id))
    // 与首页搜索同源：分词 + ASCII 词边界匹配（见 @/lib/search）
    const tokens = searchTokens(search)
    if (tokens.length) evs = evs.filter((e) => textIncludes([e.title, e.summary], tokens))
    return evs
  }, [story.events, activeTags, order, zoom, focusCore, coreIds, search])

  // 「展开其余 N 条」/「详细」= 全月展开；筛选态（标签/搜索/时间聚焦/只看主干）也全展开——
  // 用户已经主动把范围收窄，再把结果藏在「展开本月」后面会让筛选看起来像丢数据。
  const expandAll = minorsExpanded || density === 'detailed'
  const filtersActive = activeTags.length > 0 || search.trim().length > 0 || Boolean(zoom) || focusCore
  const isMonthOpen = (label: string) => expandAll || filtersActive || expandedMonths.has(label)

  const toggleMonth = useCallback((label: string) => {
    setExpandedMonths((prev) => {
      const next = new Set(prev)
      if (next.has(label)) next.delete(label)
      else next.add(label)
      return next
    })
  }, [])

  // 从「最新动态」/跨专题事件链接点入：hash 目标可能在折叠月的第 4 条以后 ⇒ 先展开所属月，
  // 再等它挂上 DOM 后滚动 + 呼吸高亮（原来固定 400ms 的做法在折叠后必然找不到元素）。
  // 同时监听 hashchange：站内 SPA 跳到同一专题的另一条事件时不会重挂组件，只改 hash。
  useEffect(() => {
    const applyHash = () => {
      const hash = window.location.hash
      if (!hash.startsWith('#ev-')) return
      const id = hash.slice(1)
      setHashTargetId(id)
      const target = story.events.find((e) => `ev-${e.id}` === id)
      if (!target) return
      const label = fmtMonth(target.date)
      if (!label) return
      setExpandedMonths((prev) => (prev.has(label) ? prev : new Set(prev).add(label)))
    }
    applyHash()
    window.addEventListener('hashchange', applyHash)
    return () => window.removeEventListener('hashchange', applyHash)
  }, [story.events])

  useEffect(() => {
    if (!hashTargetId) return
    let tries = 0
    let raf = 0
    let pulse = 0
    const tick = () => {
      const el = document.getElementById(hashTargetId)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('animate-ring-pulse', 'rounded-none')
        pulse = window.setTimeout(() => el.classList.remove('animate-ring-pulse'), 5200)
        return
      }
      if (tries++ < 120) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      if (pulse) window.clearTimeout(pulse)
    }
  }, [hashTargetId, expandedMonths])

  const jumpToEvent = useCallback((ev: NewsEvent) => {
    const label = fmtMonth(ev.date)
    if (label) {
      setExpandedMonths((prev) => (prev.has(label) ? prev : new Set(prev).add(label)))
    }
    // The side navigation covers the whole timeline, including periods outside the active filter.
    if (!filtered.some((item) => item.id === ev.id)) {
      setZoom(null)
      setSearch('')
      setFocusCore(false)
      onClearTags?.()
    }
    scrollToEventWhenReady(ev.id)
  }, [filtered, onClearTags])

  // 滚动监听：视口中央附近的事件作为日期轨高亮项
  useEffect(() => {
    const obs = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (en.isIntersecting) setActiveEventId(en.target.id.replace(/^ev-/, ''))
        }
      },
      { rootMargin: '-40% 0px -50% 0px' },
    )
    for (const ev of filtered) {
      const el = document.getElementById(`ev-${ev.id}`)
      if (el) obs.observe(el)
    }
    return () => obs.disconnect()
  }, [filtered, expandedMonths, expandAll, filtersActive])

  const minorCount = filtered.filter((e) => !e.major).length

  // 可见性：把**当前排序档下的第一条**默认摊开。理由：专题页是证据落地页
  // 全站 354 行只有「日期+标题」时， 来源列表区（原文标题/来源名）在 DOM 里一次都不出现
  // ——证据被藏进点击里等于没有。默认摊开最新（或最早）一条，进页第一眼就能看到完整条目形态，
  // 其余条目仍保持瘦身；该条仍可手动收起，不构成强制展开。
  const defaultOpenId = filtered.length ? filtered[0].id : null
  const clearView = () => {
    setZoom(null)
    setSearch('')
    setFocusCore(false)
    onClearTags?.()
  }

  // 按月份分组，保持所选排序；组头另给该月最早/最新日期（仍是 fmtDate 的日粒度，不造时分）。
  const groups = useMemo(() => {
    const out: { label: string; events: NewsEvent[]; firstDate: string; lastDate: string }[] = []
    for (const ev of filtered) {
      const label = fmtMonth(ev.date)
      const last = out[out.length - 1]
      if (last && last.label === label) last.events.push(ev)
      else out.push({ label, events: [ev], firstDate: fmtDate(ev.date), lastDate: fmtDate(ev.date) })
    }
    for (const g of out) {
      let minT = Infinity
      let maxT = -Infinity
      let minD = ''
      let maxD = ''
      for (const ev of g.events) {
        const t = eventTimeMs(ev)
        if (t < minT) { minT = t; minD = fmtDate(ev.date) }
        if (t > maxT) { maxT = t; maxD = fmtDate(ev.date) }
      }
      g.firstDate = minD
      g.lastDate = maxD
    }
    return out
  }, [filtered])

  const recentLabels = useMemo(() => new Set(groups.slice(0, 3).map((g) => g.label)), [groups])
  const olderGroupCount = Math.max(0, groups.length - 3)

  return (
    <div className={cn(hasTreeNav && 'grid gap-5 xl:grid-cols-[240px_minmax(0,1fr)]')}>
      {hasTreeNav && (
        <TimelineTreeNav
          events={story.events}
          filteredCount={filtered.length}
          activeId={activeEventId}
          focusCore={focusCore}
          onFocusCoreChange={setFocusCore}
          onClearView={clearView}
          onJump={jumpToEvent}
        />
      )}

      <div className="min-w-0">
      {/* 控制区 */}
      {(activeTags.length > 0 || search.trim() || zoom || focusCore) && (
        <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-none border border-rule bg-paper/70 px-3 py-2 text-[12px] text-ink2">
          <span className="font-bold text-ink2">时间线筛选</span>
          {activeTags.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => onTagClick(t)}
              className="rounded-full border border-blue/40 bg-blue/10 px-2 py-0.5 text-blue"
            >
              #{tagLabel(t)}
            </button>
          ))}
          {search.trim() && <span className="rounded-full border border-rule px-2 py-0.5 text-ink">搜索：{search.trim()}</span>}
          {zoom && <span className="rounded-full border border-blue/40 px-2 py-0.5 text-blue">时间聚焦</span>}
          {focusCore && <span className="rounded-full border border-up/40 px-2 py-0.5 text-up">只看主干</span>}
          <button type="button" onClick={clearView} className="ml-auto rounded-md border border-rule px-2 py-0.5 text-ink2 hover:border-ink2 hover:text-ink">
            重置
          </button>
        </div>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2 text-[12px]">
        <div className="flex rounded-none border border-rule p-0.5">
          {(['newest', 'oldest'] as SortOrder[]).map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setOrder(o)}
              className={cn(
                'min-h-11 rounded-md px-2.5 py-1 transition',
                order === o ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:text-ink',
              )}
            >
              {o === 'newest' ? '↓ 最新优先' : '↑ 最早优先'}
            </button>
          ))}
        </div>
        <div className="flex rounded-none border border-rule p-0.5">
          {(['compact', 'standard', 'detailed'] as DensityMode[]).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => {
                setDensity(mode)
                if (mode === 'detailed') setMinorsExpanded(true)
              }}
              className={cn(
                'min-h-11 rounded-md px-2.5 py-1 transition',
                density === mode ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:text-ink',
              )}
              title={mode === 'compact' ? '手机端更高信息密度' : mode === 'standard' ? '保留摘要和普通行卡片' : '展开全部次要动态'}
            >
              {mode === 'compact' ? '紧凑' : mode === 'standard' ? '标准' : '详细'}
            </button>
          ))}
        </div>
        {minorCount > 0 && (
          <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-ink2">
            <input
              type="checkbox"
              checked={minorsExpanded || density === 'detailed'}
              onChange={(e) => {
                setMinorsExpanded(e.target.checked)
                if (!e.target.checked && density === 'detailed') setDensity('standard')
              }}
              className="accent-blue"
            />
            展开其余 {minorCount} 条事件
          </label>
        )}
        {zoom && (
          <button
            type="button"
            data-overview-clear
            onClick={() => setZoom(null)}
            className="flex min-h-11 items-center gap-1.5 rounded-md border border-blue/50 bg-blue/10 px-2.5 py-1 text-blue hover:bg-blue/20"
          >
            聚焦 {periodLabel(zoom)}
            <X className="h-3 w-3" aria-hidden />
          </button>
        )}
        <label className="ml-auto flex min-h-11 w-full max-w-64 items-center gap-2 rounded-none border border-rule bg-paper2 px-2.5 py-1 text-ink2 focus-within:border-blue/60 sm:w-64">
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索事件关键词"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder-ink2 focus:outline-none"
          />
        </label>
      </div>

      <OverviewBar events={story.events} forecasts={forecasts} zoom={zoom} onZoom={setZoom} />

      <div className="relative">
        {!hasTreeNav && <DateRail events={filtered} activeId={activeEventId} onJump={jumpToEvent} />}
        <div className="absolute bottom-0 left-[7px] top-0 w-px bg-gradient-to-b from-up/60 via-ink2 to-ink2" />
        {groups.map((g, gi) => {
          const groupKey = `${g.label || 'unknown'}-${gi}`
          const open = isMonthOpen(g.label)
          const older = !recentLabels.has(g.label)
          const olderCollapsed = older && !olderMonthsOpen && !expandedMonths.has(g.label) && !filtersActive
          const visibleEvents = olderCollapsed ? [] : open ? g.events : g.events.slice(0, MONTH_PREVIEW)
          const hiddenCount = g.events.length - visibleEvents.length
          const canToggle = g.events.length > MONTH_PREVIEW && !expandAll && !filtersActive
          return (
          <section
            key={groupKey}
            data-month-group={g.label || 'unknown'}
            data-month-count={g.events.length}
            data-month-first={g.firstDate}
            data-month-last={g.lastDate}
            data-month-expanded={open ? 'true' : 'false'}
            data-month-visible={visibleEvents.length}
            className="mb-6"
          >
            {/* 组头（阶段一）：月份 + 该月事件数 + 该月最早/最新日期（均为 fmtDate 日粒度）。
 默认每组只渲染 3 条；按钮只做 UI 折叠，不发任何请求、不改 eventTotal/eventsTruncated。 */}
            <div
              data-unit="month-header"
              role="group"
              aria-label={`${fmtMonthCN(g.label)}，${g.events.length} 条事件，${g.firstDate === g.lastDate ? g.firstDate : `${g.firstDate} 至 ${g.lastDate}`}`}
              className="sticky top-12 z-10 -mx-1 bg-paper/90 px-1 py-1.5 backdrop-blur sm:top-0 lg:top-11"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-[15px] font-semibold text-ink">{fmtMonthCN(g.label)}</span>
                <span className="text-[12px] tabular-nums text-ink2">{g.events.length} 条</span>
                <span className="text-[12px] tabular-nums text-ink2">
                  {g.firstDate && g.lastDate
                    ? (g.firstDate === g.lastDate ? fmtDateCNShort(g.firstDate) : `${fmtDateCNShort(g.firstDate)} — ${fmtDateCNShort(g.lastDate)}`)
                    : '日期缺失'}
                </span>
                {canToggle && (
                  <button
                    type="button"
                    data-action={open ? 'collapse-month' : 'expand-month'}
                    aria-expanded={open}
                    aria-controls={`month-panel-${groupKey}`}
                    onClick={() => toggleMonth(g.label)}
                    className="ml-auto min-h-11 rounded-md border border-rule px-2.5 py-1 text-[12px] font-semibold text-blue transition active:scale-95 hover:border-blue/60 hover:bg-blue/5"
                  >
                    {open ? '收起本月' : `展开本月（共 ${g.events.length} 条）`}
                  </button>
                )}
              </div>
            </div>
            {visibleEvents.length > 0 && (
            <div id={`month-panel-${groupKey}`} className="space-y-3 pt-2">
              {visibleEvents.map((ev, i) => {
                // 个股页派生时间线注入的跨专题事件：标注来源专题，且编辑/删除只认源专题页面
                const injected = Boolean(ev.fromStoryId && ev.fromStoryId !== story.id)
                const cardProps = {
                  fresh: freshIds.has(ev.id),
                  activeTags,
                  onTagClick,
                  density,
                  canDelete: canDelete && !injected,
                  onDelete: onDeleteEvent,
                  canEdit: canEdit && !injected,
                  onEdit: onEditEvent,
                  onTickerClick,
                }
                return (
                <div
                  key={ev.id}
                  id={`ev-${ev.id}`}
                  className="animate-fade-up scroll-mt-24"
                  style={{ animationDelay: `${Math.min(i * 45, 360)}ms` }}
                >
                  {/* 实测：去尾部箭头（易被读成静态标注），改
 常驻下划线 + 文案「点击进入该专题」——可点链接不被误认为纯文本。 */}
                  {injected && (
                    <Link
                      to={`/story/${ev.fromStoryId}#ev-${ev.id}`}
                      className="mb-1 ml-8 inline-block text-[12px] text-blue underline decoration-rule underline-offset-2 transition hover:decoration-blue"
                      title="该动态来自其他专题——点击进入该专题；按 ticker 自动关联到本页"
                    >
                      来自专题：「{ev.fromStoryTitle ?? ev.fromStoryId}」
                    </Link>
                  )}
                  {/*主事件与普通事件**同一个条目形态**（日期 + 标题），
 差异只在强调（朱砂红圆点 / 加粗标题 / border-up），摘要与来源一律进展开态。 */}
                  <EventItem
                    ev={ev}
                    {...cardProps}
                    forceOpen={expandAll}
                    defaultOpen={ev.id === defaultOpenId}
                  />
                </div>
                )
              })}
            </div>
            )}
            {hiddenCount > 0 && (
              <p data-unit="month-hidden-hint" className="ml-5 mt-2 text-[12px] text-ink2 sm:ml-8">
                本月另有 {hiddenCount} 条未显示 · 点上方「展开本月（共 {g.events.length} 条）」
              </p>
            )}
          </section>
          )
        })}
        {olderGroupCount > 0 && (
          <button
            type="button"
            data-action={olderMonthsOpen ? 'collapse-older-months' : 'expand-older-months'}
            onClick={() => setOlderMonthsOpen((v) => !v)}
            className="mt-2 min-h-11 w-full rounded-none border border-rule bg-paper2/60 px-3 py-2 text-[12px] text-ink2 transition hover:border-ink2 hover:text-ink"
          >
            {olderMonthsOpen ? '收起更早月份' : `展开更早月份（${olderGroupCount} 个月）`}
          </button>
        )}
        {filtered.length === 0 && (
          // ★ -b：列表形态不下发事件 ⇒ "一条都还没有"是**未加载**，不是"没有事件"
          // 更不是"筛选没匹配上"。判据只用服务端下发的 eventsTruncated/eventTotal（不做时间推断）。
          story.events.length === 0 && story.eventsTruncated ? (
            <div role="status" className="ml-8 rounded-none border border-rule bg-paper/70 px-4 py-8 text-sm text-ink2">
              <p>正在加载完整时间线（共 {story.eventTotal ?? '若干'} 条）…</p>
            </div>
          ) : (
            <div className="ml-8 rounded-none border border-rule bg-paper/70 px-4 py-8 text-sm text-ink2">
              <p>没有匹配当前时间线筛选的事件。</p>
              <button
                type="button"
                onClick={clearView}
                className="mt-3 inline-flex min-h-11 items-center rounded-none border border-blue/50 bg-blue/10 px-3 py-1.5 text-xs font-semibold text-blue hover:bg-blue/20"
              >
                重置时间线
              </button>
            </div>
          )
        )}
      </div>
      </div>
    </div>
  )
}
