import { currentPendingEvents } from '@/modules/present/lib/signals'
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { Pencil, X } from 'lucide-react'
import type { NewsEvent, Story } from '@/types/news'
import { eventCredibility, getSource, titlesSimilar } from '@/data/mockData'
import { CredibilityBadge, isDataInjectSource, SourceChip, TagChip } from '@/modules/present/components/chips'
import { approvedImageUrl } from '@/modules/present/lib/imagePolicy'
import { CorrectionLine, CorrectionTag, ReversalTag, SOURCE_SCORE_NOTE } from '@/modules/present/components/CorrectionMarks'
import { summaryForDisplay } from '@/modules/present/lib/correction'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { fmtDate, fmtDateMD } from '@/modules/present/lib/dates'
import { stripSrvText } from '@/modules/present/lib/cleanText'

/**
 * B 站式时间线节点（子步 2）：竖线 + 圆点节点，
 * 每节点「日期 + 一句话标题」，点击就地展开详情（AI 摘要/来源/标签/图片）。
 * 已验证事件节点带金/灰章标记（数据：forecast.graded[].date 与事件 date 匹配，
 * 日期粒度近似——预测按日验证，同日期事件即验证对象）。
 * 今日竖线呼吸灯：最新事件早于今日时在时间线顶部亮「现在」位；恰为今日则圈最新节点。
 * 只用于个股页（kind='stock'）；专题页保留原 Timeline（卡片式，无回归面）。 */

/**
 * 节点日期：当年事件显示 MM/DD；**跨年**（事件年 ≠ 当前年，
 * 如跨年条目）显示 YYYY-MM-DD—— 原型说明 的「只看月日会混淆」在
 * 深历史个股页（商品回填把时间线拉长到多年前）被放大：MM/DD 无法区分相邻年份的同月日。
 * 判据 = 事件年 vs 本机今日年（todayLocal，与「今日」呼吸灯同源）；同年保持 MM/DD 紧凑。
 * title 恒给完整日期（YYYY-MM-DD）。 */
function fmtDay(iso: string) {
  const full = fmtDate(iso)
  const y = full.slice(0, 4)
  const curYear = todayLocal().slice(0, 4)
  return { text: y && curYear && y !== curYear ? full : fmtDateMD(iso), title: full }
}

/** 浏览器本地时区的 YYYY-MM-DD（与 fmtDay/todayLocal 同源）——UTC 切片会差一天
 * （utils.todayLocal 注释明文约定）。 */
function localDay(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(+d)) return ''
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

/** 行首日期时刻（review-trader「事件线带时刻」）：date 含非零
 * 时刻才显示 HH:mm（浏览器本地时区，与 fmtDay 同口径）；纯日期精度（YYYY-MM-DD 或
 * T00:00:00）只显示日期——日历注入（srv-cal/srv-div 前缀）与 LLM 日期型事件无时刻，
 * 不硬造。克制：只在时间线行首日期旁加时刻，展开详情不加。 */
function timeOf(iso: string): string | null {
  const m = String(iso ?? '').match(/T(\d{2}):(\d{2})/)
  if (!m || (m[1] === '00' && m[2] === '00')) return null
  const d = new Date(iso)
  if (Number.isNaN(+d)) return null
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 已验证章：forecast.graded 里 verdict 已定的条目，按本地日期索引（日期粒度近似）。
 * 防误盖门槛（「改而不砍」口径）：预测与事件无 id 关联，同日期多事件会全盖章；
 * 章只盖在「同日期 + 标题相似（titlesSimilar，站内 bigram Jaccard ≥0.5 / 精确数字同源）」
 * 的事件上——miss 预测的事件本来就没发生，自然盖不上，这是语义正确而非缺章。
 * 治本（预测生成时记录依据事件 id 的显式关联）已排期 forecast-dev，接回后本门槛可退化为校验。 */
function useGradedSeals(story: Story) {
  return useMemo(() => {
    const map = new Map<string, { status: 'hit' | 'partial' | 'miss' | 'unverifiable'; note?: string; title: string; date: string }>()
    for (const g of story.forecast?.graded ?? []) {
      if (!g.verdict) continue
      const day = localDay(g.date)
      if (!day || map.has(day)) continue
      map.set(day, { status: g.verdict.status, note: g.verdict.note, title: g.title, date: g.date })
    }
    return map
  }, [story.forecast])
}

/** 小章（验证）：符号 + 轻标签（定稿，与 .seal 同词法）——✓ 命中 /
 * − 部分 / ✗ 未中；符号是主要语义，颜色降为辅助（hit 黄铜金 / partial 中间灰 / miss 深墨）。
 * 四态：? 无法验证——「无证据」不是「错」，比 miss 更弱一级
 * （ink2 字 + rule 淡边框，与 .seal.unverifiable 同词法）。
 * 视觉变体收敛：三档统一底座——透明底 + 实色 1px 边框（与 .seal 定稿同边框词法），
 * 去掉 partial/miss 的 bg-paper2 填充底与 /50-/60 混用边框；文字对比度全 ≥4.5
 * （brass 5.40 / ink2 6.47 / ink 14.91 on paper），实色边框非文字对比亦 ≥4.5。 */
function SealMark({ status, note }: { status: 'hit' | 'partial' | 'miss' | 'unverifiable'; note?: string }) {
  const cls = status === 'hit'
    ? 'border-brass text-brass'
    : status === 'partial'
      ? 'border-ink2 text-ink2'
      : status === 'miss'
        ? 'border-ink text-ink'
        : 'border-rule text-ink2'
  const sym = status === 'hit' ? '✓' : status === 'partial' ? '−' : status === 'miss' ? '✗' : '?'
  const label = status === 'hit' ? '命中' : status === 'partial' ? '部分' : status === 'miss' ? '未中' : '无法验证'
  return (
    <>
      <span
        className={cn('shrink-0 whitespace-nowrap rounded border px-1 py-px text-[11px] leading-4', cls)}
        title={note ? `复盘：${stripSrvText(note)}` : '已到期验证'}
      >
        <span className="text-[12px] font-bold leading-none">{sym}</span>
        <span className="ml-0.5">{label}</span>
      </span>
      {/* 翻案历史：该验证被服务端翻案重判（note 前缀「[翻案 …]」）——不新色 */}
      <ReversalTag note={note} />
    </>
  )
}

function NodeDetail({
  ev, activeTags, onTagClick, canDelete, onDelete, canEdit, onEdit, onTickerClick,
}: {
  ev: NewsEvent
  activeTags: string[]
  onTagClick: (t: string) => void
  canDelete?: boolean
  onDelete?: (id: string) => void
  canEdit?: boolean
  onEdit?: (id: string) => void
  onTickerClick?: (symbol: string) => void
}) {
  const [broken, setBroken] = useState(false)
  // 来源 label 守卫（例外 4）：srv-data 等供应商伪来源 SourceChip 返回
  // null——只在有可见 chips 时才渲染「来源」label，与 Timeline.SourcesAndTags 同口径。
  const visibleSources = ev.sourceIds.filter((id) => {
    const s = getSource(id)
    return s != null && !isDataInjectSource(s)
  })
  return (
    <div className="mt-2 rounded-none border border-rule bg-paper2/70 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink2">
        {ev.location && <span>{ev.location.place}</span>}
        <CredibilityBadge score={eventCredibility(ev)} />
        {(canEdit || canDelete) && (
          <span className="ml-auto flex gap-2">
            {canEdit && (
              <button
                type="button"
                onClick={() => onEdit?.(ev.id)}
                className="inline-flex items-center gap-1 text-[12px] text-ink hover:text-ink"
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
                className="inline-flex items-center gap-1 text-[12px] text-up hover:text-up"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
                删除
              </button>
            )}
          </span>
        )}
      </div>
      {approvedImageUrl(ev.imageUrl) && (
        <div className="mt-2 flex aspect-[16/7] w-full items-center justify-center overflow-hidden rounded-none border border-rule bg-paper">
          {broken ? null : (
            <img
              src={approvedImageUrl(ev.imageUrl)!}
              alt={ev.title}
              loading="lazy"
              onError={() => setBroken(true)}
              className="block h-full w-full object-cover"
            />
          )}
        </div>
      )}
      {ev.summary && (
        <div className="mt-2 rounded-none border border-rule bg-paper/60 p-2.5">
          <div className="text-[11px] font-bold tracking-wider text-ink2">AI 摘要</div>
          {/* 更正前缀去重：摘要曾被打过更正前缀（临时数据标注），
 correction 列落库后同一串在下方更正行呈现——展示层剥前缀，信息不丢。 */}
          <p className="mt-1 text-sm leading-relaxed text-ink">{summaryForDisplay(ev)}</p>
        </div>
      )}
      {/* 更正贯穿：官方更正摘要一行——原文数字不改，正确值在此呈现 */}
      <CorrectionLine ev={ev} />
      {visibleSources.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <span className="text-[11px] font-bold tracking-wider text-ink2">来源</span>
          {visibleSources.map((id) => <SourceChip key={id} sourceId={id} />)}
        </div>
      )}
      {visibleSources.length > 0 && (
        /* 来源评分口径注：分数是「源本身」的权威分，不因内容被更正而变化 */
        <p className="mt-1 text-[11px] leading-4 text-ink2">{SOURCE_SCORE_NOTE}</p>
      )}
      {ev.tags.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-bold tracking-wider text-ink2">标签</span>
          {ev.tags.map((t) => (
            <TagChip key={t} tag={t} active={activeTags.includes(t)} onClick={() => onTagClick(t)} />
          ))}
        </div>
      )}
      {onTickerClick && (ev.tickers?.length ?? 0) > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-bold tracking-wider text-ink2">股票</span>
          {ev.tickers!.map((sym) => (
            <button
              key={sym}
              type="button"
              title={`${sym} · 进入个股专题`}
              onClick={() => onTickerClick(sym)}
              className="rounded border border-brass/40 bg-brass/10 px-1.5 py-0.5 text-[11px] font-bold text-brass-deep transition hover:border-brass hover:text-brass-deep"
            >
              {sym}
            </button>
          ))}
        </div>
      )}
      {/* 进事件详情页：展开详情后行尾最小入口；?back=当前 URL
 （EventPage 校验站内绝对路径后返回按钮回来源个股四栏，见 EventPage backParam）。 */}
      <div className="mt-2 border-t border-rule pt-1.5 text-right">
        <Link
          to={`/event/${ev.id}?back=${encodeURIComponent(location.pathname + location.search)}`}
          className="text-[11px] text-blue hover:underline"
          title="打开事件详情页（完整来源/摘要/相关标的）；返回按钮回到当前页面"
        >
          进事件详情页 →
        </Link>
      </div>
    </div>
  )
}

/**
 * B 站式时间线：竖线 + 圆点节点。默认最新优先（与站内信息流同口径），可切正序。
 * 第三档「预测优先」（W-A 二元置顶）：
 * 待验证预测的依据事件组置顶、组内仍时间倒序、其余时间倒序；无依据时降级为纯时间序
 * （下方一次性状态标注）。仅重排索引，零新请求、零行情值（storySignature 红线）。
 * 每个节点一行「日期 + 一句话标题」（+ 已验证章），点击就地展开详情。
 * 事件提及其他专题时标注来源（个股页派生时间线注入，与现有 Timeline 同口径）。 */
export default function BilibiliTimeline({
  story, freshIds, activeTags, onTagClick, canDelete, onDeleteEvent, canEdit, onEditEvent, onTickerClick,
  filterIds, rowChips,
}: {
  story: Story
  freshIds: Set<string>
  activeTags: string[]
  onTagClick: (t: string) => void
  canDelete?: boolean
  onDeleteEvent?: (id: string) => void
  canEdit?: boolean
  onEditEvent?: (id: string) => void
  onTickerClick?: (symbol: string) => void
  /** 预测依据过滤（任务）：只渲染 evidenceEventIds 命中的事件；null/undefined = 不过滤。
 * 由 PredictionFilterBar 选中态驱动，与标签筛选是叠加关系（先标签后依据）。 */
  filterIds?: Set<string> | null
  /** 四栏 4A：每行标题右侧的跨股 ticker chip（返回 [] = 该行不渲染）。
 * 调用方（terminal/EventsPane）做核心市场过滤与排除本股；本组件保持哑渲染。 */
  rowChips?: (ev: NewsEvent) => string[]
}) {
  const [order, setOrder] = useState<'newest' | 'oldest' | 'prediction'>('newest')
  const [openId, setOpenId] = useState<string | null>(null)
  const seals = useGradedSeals(story)

  // 待验证事件预测（与 PredictionFilterBar 同口径：forecast.events 里待验证的；
  // graded 不进）。「预测优先」档只认它。
  const pendingPreds = useMemo(() => currentPendingEvents(story.forecast), [story.forecast])

  // 待验证预测的依据事件 id 并集（evidenceEventIds 生成时白名单钳制、1-6 条）。
  // 空集 = 无依据可置顶（无 pending，或旧预测未记录依据）→ 该档降级纯时间序。
  const evidenceIds = useMemo(() => {
    const set = new Set<string>()
    for (const e of pendingPreds) for (const id of e.evidenceEventIds ?? []) set.add(id)
    return set
  }, [pendingPreds])

  const events = useMemo(() => {
    if (!story.events.length) return []
    // 排序：newest = 最新在顶（默认）；oldest = 正序叙事；
    // prediction（W-A 二元置顶）＝ 依据事件组置顶、组内仍时间倒序（旧稿 B 案口径）
    // 其余时间倒序；evidenceIds 为空时即纯时间序（与 newest 等价，降级标注另渲染）。
    let evs = [...story.events].sort((a, b) =>
      order === 'oldest' ? +new Date(a.date) - +new Date(b.date) : +new Date(b.date) - +new Date(a.date),
    )
    if (order === 'prediction') {
      const pin: NewsEvent[] = []
      const rest: NewsEvent[] = []
      for (const e of evs) (evidenceIds.has(e.id) ? pin : rest).push(e)
      evs = [...pin, ...rest]
    }
    // 标签筛选
    if (activeTags.length) {
      const tagged = evs.filter((e) => e.tags.some((t) => activeTags.some((f) => t === f || t.startsWith(`${f}.`) || t.startsWith(f))))
      // 预测依据过滤与标签筛选叠加
      return filterIds ? tagged.filter((e) => filterIds.has(e.id)) : tagged
    }
    // 预测依据过滤（evidenceEventIds 白名单，仅个股页预测条选中时传入）
    return filterIds ? evs.filter((e) => filterIds.has(e.id)) : evs
  }, [story.events, order, activeTags, filterIds, evidenceIds])

  if (!events.length) {
    // 区分三种空（★ -b 起是三种，不是两种）
    // ① 筛选后为空（误报「证据积累中」）→ 「没有符合筛选的动态。」
    // ② 真无证据（story.events.length === 0 且 eventTotal 也为 0）→ 返回 null，由调用方占位
    // （StoryPage TimelineSection「证据积累中」/ EventsPane「暂无事件」；双占位）
    // ③ **未加载**（列表形态不下发事件：eventsTruncated=true 且本地 0 条）→ 明确的加载态。
    // 绝不返回 null 让调用方去显示"暂无事件"——列表无事件 ≠ 该 story 无事件。
    if (story.events.length === 0) {
      if (story.eventsTruncated) {
        return (
          <p role="status" className="rounded-none border border-rule bg-paper/70 px-4 py-6 text-center text-[13px] text-ink2">
            正在加载完整时间线（共 {story.eventTotal ?? '若干'} 条）…
          </p>
        )
      }
      return null
    }
    return (
      <p className="rounded-none border border-rule bg-paper/70 px-4 py-6 text-center text-[13px] text-ink2">
        没有符合筛选的动态。
      </p>
    )
  }

  // 今日呼吸灯：本地日期（todayLocal，——UTC 切片会在 UTC+8 每天 0-8 点错标）
  const todayStr = todayLocal()
  const newestDate = localDay(events[0].date)
  const todayOnNewest = newestDate === todayStr

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[11px] text-ink2">{events.length} 条动态</span>
        <div className="flex shrink-0 rounded-none border border-rule p-0.5">
          {(['newest', 'oldest', 'prediction'] as const).map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setOrder(o)}
              className={cn(
                'rounded-md px-2 py-0.5 text-[11px] transition',
                order === o ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:text-ink',
              )}
            >
              {o === 'newest' ? '最新优先' : o === 'oldest' ? '最早优先' : '预测优先'}
            </button>
          ))}
        </div>
      </div>

      {/* 降级标注：仅主动切「预测优先」档且无依据可置顶时渲染，
 切回其他档消失；有 pending 但旧预测未记录依据时换诚实文案（不硬说「无预测」）。 */}
      {order === 'prediction' && evidenceIds.size === 0 && (
        <p role="status" className="mb-2 rounded-none border border-rule bg-paper2/60 px-2.5 py-1.5 text-[11px] text-ink2">
          {pendingPreds.length === 0 ? '无待验证预测，已按最新优先' : '预测暂无可定位依据，已按最新优先'}
        </p>
      )}

      <div className="relative">
        {/* 竖线 */}
        <div className="absolute bottom-2 left-[5px] top-2 w-px bg-rule" aria-hidden />
        {/* 今日呼吸灯：最新事件不是今天时，时间线顶部亮「现在」（未到期不盖棺）。
 HTML 定位（NarrativeAxis 同款，motion-safe:animate-ping + motion-reduce 降级） */}
        {!todayOnNewest && (
          <div className="relative mb-2 flex h-6 items-center pl-6" aria-hidden>
            <span
              className="absolute left-0 flex h-3 w-3 -translate-x-1/2 items-center justify-center"
              style={{ left: '5px' }}
              title="今日"
            >
              <span className="absolute inline-flex h-full w-full rounded-full bg-ink opacity-40 motion-safe:animate-ping motion-reduce:hidden" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-ink" />
            </span>
            <span className="text-[11px] text-ink2">今日 · 尚无新动态</span>
          </div>
        )}

        <ol className="space-y-1.5">
          {events.map((ev) => {
            const injected = Boolean(ev.fromStoryId && ev.fromStoryId !== story.id)
            const chips = rowChips ? rowChips(ev) : []
            const dayFmt = fmtDay(ev.date)
            const tm = timeOf(ev.date)
            // 章匹配：同本地日期 + 标题相似（titlesSimilar）双门槛——同日期多事件防误盖
            const sealHit = seals.get(localDay(ev.date))
            const seal = sealHit && titlesSimilar(sealHit.title, ev.title, sealHit.date, ev.date) ? sealHit : null
            const open = openId === ev.id
            const isToday = localDay(ev.date) === todayStr
            return (
              <li key={ev.id} id={`ev-${ev.id}`} className="relative pl-6">
                {/* 圆点：major 朱砂红 / 普通淡墨 / 新事件黄铜；今日节点加呼吸灯环 */}
                <span
                  className={cn(
                    'absolute top-[7px] h-2.5 w-2.5 -translate-x-1/2 rounded-full border-2 border-paper',
                    ev.major ? 'bg-up' : 'bg-ink2',
                    freshIds.has(ev.id) && 'bg-brass',
                  )}
                  style={{ left: '5px' }}
                  aria-hidden
                />
                {isToday && (
                  <span
                    className="absolute top-[7px] h-3.5 w-3.5 -translate-x-1/2 rounded-full border border-ink/30 motion-safe:animate-ping motion-reduce:hidden"
                    style={{ left: '5px' }}
                    aria-hidden
                  />
                )}
                <button
                  type="button"
                  onClick={() => setOpenId(open ? null : ev.id)}
                  aria-expanded={open}
                  className="block w-full rounded-md px-1 py-1.5 text-left transition hover:bg-paper2/60"
                >
                  {injected && (
                    /* 实测：本条在行展开 button 内、不可点——去尾部箭头
 （箭头暗示「可跳转」），保留纯文本标注。 */
                    <span className="mb-0.5 block text-[11px] text-blue" title="该动态来自其他专题，按 ticker 自动关联到本页">
                      来自专题：「{ev.fromStoryTitle ?? ev.fromStoryId}」
                    </span>
                  )}
                  <span className="flex items-start gap-2">
                    <time className="shrink-0 pt-px font-mono text-[11px] tabular-nums text-ink2" title={tm ? `${dayFmt.title} ${tm}` : dayFmt.title}>
                      {dayFmt.text}{tm ? ` ${tm}` : ''}
                    </time>
                    <span className={cn('min-w-0 flex-1 text-[13px] leading-snug text-ink', open ? '' : 'line-clamp-1')}>
                      {ev.title}
                    </span>
                    {/* 更正贯穿：标题行尾「已更正」徽标——中性 ink2，无颜色语义 */}
                    <CorrectionTag ev={ev} />
                    {chips.length > 0 && onTickerClick && (
                      /* 4A 跨股 chip：事件标题右侧；stopPropagation 防触发行展开。
 注意：外层是行展开 button，chip 不能再是 button（nested button
 水合错误）——用 role="button" span + 键盘可达保持可点语义。 */
                      <span className="flex shrink-0 flex-wrap gap-1" onClick={(e) => e.stopPropagation()}>
                        {chips.map((sym) => (
                          <span
                            key={sym}
                            role="button"
                            tabIndex={0}
                            title={`${sym} · 切到该股终端视图`}
                            onClick={() => onTickerClick(sym)}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onTickerClick(sym) } }}
                            className="cursor-pointer rounded border border-brass/40 bg-brass/10 px-1 py-px font-mono text-[11px] font-bold leading-4 text-brass-deep transition hover:border-brass"
                          >
                            {sym}
                          </span>
                        ))}
                      </span>
                    )}
                    {seal && <SealMark status={seal.status} note={seal.note} />}
                    {freshIds.has(ev.id) && !seal && (
                      /* brass on bg-brass/20 仅 3.83:1 → 去底加边框（纯纸底 4.99:1） */
                      <span className="shrink-0 rounded border border-brass/60 px-1 py-px text-[11px] leading-4 font-bold text-brass">新</span>
                    )}
                    <span className="shrink-0 text-[11px] font-bold text-blue">{open ? '▾' : '▸'}</span>
                  </span>
                </button>
                {open && (
                  <NodeDetail
                    ev={ev}
                    activeTags={activeTags}
                    onTagClick={onTagClick}
                    canDelete={canDelete && !injected}
                    onDelete={onDeleteEvent}
                    canEdit={canEdit && !injected}
                    onEdit={onEditEvent}
                    onTickerClick={onTickerClick}
                  />
                )}
              </li>
            )
          })}
        </ol>
      </div>
    </div>
  )
}
