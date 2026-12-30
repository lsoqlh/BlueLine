import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { Sparkles } from 'lucide-react'
import type { EventDetail, EventStorySummary, Source } from '@/types/news'
import { stockStoryIdOfTicker } from '@/modules/present/lib/stateView'
import { CredibilityBadge, isDataInjectSource, safeSourceUrl, TagChip, UrgencyDots } from '@/modules/present/components/chips'
import { CorrectionLine, CorrectionTag, EXTERNAL_LINK_NOTE, SOURCE_SCORE_NOTE, SOURCE_SCORE_TOOLTIP } from '@/modules/present/components/CorrectionMarks'
import { amountCorrectionSuffix, summaryForDisplay } from '@/modules/present/lib/correction'
import WatchStar from '@/modules/present/components/WatchStar'
import SiteFooter from '@/modules/present/components/SiteFooter'
import { eventForecastTopics, dueLabel, dueBadgeTitle, CONF_LABEL, CONF_COLOR, FORECAST_EMPTY_TEXT, forecastEmptyKind, type PendingItem } from '@/modules/present/lib/predictions-ui'
import { TIER_META, timeAgo } from '@/data/mockData'
import { EventImage } from '@/modules/present/components/EventImage'
import ShareLink from '@/modules/present/components/ShareLink'
import ReaderHeader from '@/modules/present/components/ReaderHeader'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateCN, fmtDateCNShort } from '@/modules/present/lib/dates'
import { stripSrvText } from '@/modules/present/lib/cleanText'
import { forecastHistory } from '@/modules/present/lib/signals'
import { periodOfForecast } from '@/modules/present/lib/historyPeriods'
import { terminalStockUrlOf } from '@/modules/present/components/terminal/terminalData'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 词表单一出处：事件页关联预测/空态不再出现「待验证」。
import { fmt, pick, EVENT_EMPTY_TEXT_MACRO, EVENT_FORECAST_COPY } from '../../../../server/modules/present/product-copy.mjs'

/** 事件详情页（一等导航单元）：/api/event/:id 直查 DB 全量，深链可刷新；
 * 预测展示口径复用 lib/predictions-ui 的 extractPending（与服务端零双写）。 */

/** 国家/地区码 → 中文名（Intl.DisplayNames）；不可用或无法映射时回退原始值。 */
let regionNames: Intl.DisplayNames | null | undefined
function regionLabel(raw: string): string {
  const value = String(raw ?? '').trim()
  if (!/^[A-Za-z]{2}$/.test(value)) return raw
  try {
    if (regionNames === undefined) regionNames = new Intl.DisplayNames('zh-CN', { type: 'region' })
    const name = regionNames?.of(value.toUpperCase())
    return name && name !== value.toUpperCase() ? name : raw
  } catch {
    regionNames = null
    return raw
  }
}

/** 小写拉丁实体名首字母大写（仅显示层，不改数据）。 */
function titleLatin(raw: string): string {
  const s = String(raw ?? '')
  return /^[a-z][a-z0-9 .&'’-]*$/.test(s) ? s.charAt(0).toUpperCase() + s.slice(1) : raw
}

// fmtDate 由 @/lib/dates 单点提供（全站统一 YYYY-MM-DD），本地 toLocaleDateString 版本已删除（日期格式统一）。

/** detail.sources as returned by eventDetailFull already carries the event-level URL. */
function eventSourceUrl(s: Source): string | null {
  return safeSourceUrl(s.url)
}

/** 来源 chip：
 * - 事件级外链：eventDetailFull 已下发每源事件级 url（event_sources.url，58.8% 存量有值）——
 * 有 url 渲染 <a target=_blank rel="noopener noreferrer">；无 url 纯文本 chip。
 * -：入口显性化下沉到来源区块（「原始链接：源名 ↗」一行 + 无 url
 * 时的常驻诚实标注）——原实现两态都只写在 title。
 * - srv-data 供应商/数据注入标记（EODHD/datapro/同花顺）不是媒体来源——渲染层过滤。 */
function ResolvedSourceChip({ s }: { s: Source }) {
  if (isDataInjectSource(s)) return null
  const meta = TIER_META[s.tier]
  const metaTitle = `${meta.description}${s.note ? ` — ${s.note}` : ''}`
  const url = eventSourceUrl(s)
  // 来源区三要素（UI/UX 清单）：**source.name + tier + 链接状态**。
  // · tier：原来只在 title（`meta.description`）里，触屏不可达 ⇒ 现在可见小字（两态都加，
  // full 也受益、不改变布局语义）；
  // · 链接：有 url → <a>（悬停提示「点击打开原文」）；无 url → 尾部「无外链」可见标注
  // （原实现只写 title，触屏等于没有）；
  const inner = (
    <>
      <span className={cn('h-1.5 w-1.5 rounded-full', meta.dot)} />
      {s.name}
      <span className="text-ink2">{meta.label}</span>
      <span className="whitespace-nowrap text-ink2">来源评级 {s.score}/100</span>
      {!url && <span className="text-ink2">无外链</span>}
    </>
  )
  const cls = cn('inline-flex min-h-6 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px]', meta.color)
  if (url) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        title={`${metaTitle} · ${SOURCE_SCORE_TOOLTIP} · 点击打开原文（新窗口）· ${EXTERNAL_LINK_NOTE}`}
        className={cn(cls, 'transition hover:border-ink2 hover:brightness-95')}
      >
        {inner}
      </a>
    )
  }
  return <span title={`${metaTitle} · 源未收录 URL（该事件该源暂无原文外链）`} className={cls}>{inner}</span>
}

/** 单条事件预测：日期块 + 置信度 + rationale + 点击进所属专题 #forecast。
 * 置信度/到期日口径统一收拢在 src/modules/present/lib/predictions-ui.ts。 */
function ForecastItem({ p, hero = false }: { p: PendingItem; hero?: boolean }) {
  const conf = p.confidence
  const stored = forecastHistory(p.story.forecast)
    .find((item) => !item.verdict && item.date === p.at && item.title === p.text)
  return (
    <Link
      to={`/story/${p.story.id}#forecast`}
      className={cn('block transition', hero ? 'mt-2 border border-rule bg-paper p-3 hover:border-ink2 sm:p-4' : 'border-b border-rule py-1.5 last:border-b-0 hover:bg-paper2/60')}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="border border-rule px-1.5 py-0.5 text-[12px] text-ink2">事件</span>
          {conf && <span className={cn('border px-1.5 py-0.5 text-[12px] font-semibold', CONF_COLOR[conf])}>{CONF_LABEL[conf]}</span>}
          <span className="text-[12px] text-ink2">{p.story.title.length > 12 ? `${p.story.title.slice(0, 12)}…` : p.story.title}</span>
        </div>
        {/* 期限验证规则：事件预测到期文案挂同款 title */}
        <span
          className="shrink-0 pt-0.5 text-[12px] tabular-nums text-ink2"
          title={dueBadgeTitle({ at: p.at, sensitivity: p.sensitivity ?? 'date_sensitive' })}
        >
          {stored ? periodOfForecast(stored) : dueLabel(p)}
        </span>
      </div>
      <h3 className={cn('mt-1.5 font-serif font-bold leading-snug text-ink', hero ? 'text-xl sm:text-2xl' : 'text-[14px] font-semibold')}>
        {p.text}
      </h3>
      {p.rationale && (
        <blockquote className={cn('border-l-2 border-brass pl-3 leading-6 text-ink', hero ? 'mt-2.5 text-[14px] leading-[1.65]' : 'mt-1 text-[13px] leading-6 text-ink2')}>
          <span className="font-semibold text-brass">依据 </span>{stripSrvText(p.rationale)}
        </blockquote>
      )}
      {(p.resolutionSource || p.falsification) && (
        <div className={cn('mt-1 space-y-0.5 text-[12px] leading-5 text-ink2')}>
          {p.resolutionSource && <p><span className="font-semibold text-ink2">拟核对来源 </span>{p.resolutionSource}</p>}
          {p.falsification && <p><span className="font-semibold text-ink2">证伪条件 </span>{p.falsification}</p>}
        </div>
      )}
    </Link>
  )
}

/** ③ 相关标的：ticker chip + 个股页入口（导航，不含预测面） */
function TickerSection({
  detail, onTickerClick,
}: {
  detail: EventDetail
  onTickerClick: (symbol: string) => void
}) {
  const tickers = detail.event.tickers ?? []
  if (!tickers.length) return null // 事件无 ticker：区块整体不渲染（不硬凑）
  return (
    <section className="mt-8">
      <h2 className="font-serif text-[18px] font-bold text-ink">相关标的</h2>
      <div className="mt-2 space-y-2">
        {tickers.map((sym) => (
          <div key={sym} className="border border-rule bg-paper2/40 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                title={`${sym} · 进入个股页（四栏终端）`}
                onClick={() => onTickerClick(sym)}
                className="inline-flex min-h-6 items-center rounded border border-brass/40 bg-brass/10 px-2 py-0.5 text-[12px] font-bold text-brass-deep transition hover:border-brass hover:text-brass-deep"
              >
                {sym}
              </button>
              <WatchStar tickers={[sym]} />
              <button
                type="button"
                onClick={() => onTickerClick(sym)}
                className="ml-auto inline-flex min-h-11 items-center text-[12px] text-blue hover:underline"
              >
                个股页 →
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

/** ④ 关联预测：主专题完整展示（hero 1 条大字 + 其余紧凑行），非主专题折叠（每专题 ≤3 条）。
 * 主专题暂无待验证预测（被低置信闸门拦截/未生成）而其他专题有预测时，把第一个有内容的
 * 关联专题提升到主展示位并注明，避免区块首屏空。 */
function ForecastSection({ groups }: { groups: NonNullable<ReturnType<typeof eventForecastTopics>> }) {
  const { topics, primary, promoted, display, displayPending, hasPending, rest } = groups
  // .2 弃权外显：区块级空态按关联专题的整体状态给原因——全弃权/全输入不足/
  // 全未评估各自成句；混合（部分已评估但无待验证）退到「均已到期验证」句。裸「暂无预测」停用。
  const emptyText = useMemo(() => {
    const kinds = topics.map(forecastEmptyKind)
    const kind = kinds.every((k) => k === 'gated') ? 'gated'
      : kinds.every((k) => k === 'insufficient') ? 'insufficient'
        : kinds.every((k) => k === 'not-evaluated') ? 'not-evaluated'
          : kinds.includes('no-event') ? 'no-event'
            : 'no-pending'
    // macro：空态措辞统一为「预测/待验证」（EVENT_EMPTY_TEXT_MACRO）
    // full 回滚态逐字沿用 predictions-ui 的历史文案。
    return MACRO_MODE ? EVENT_EMPTY_TEXT_MACRO[kind] : FORECAST_EMPTY_TEXT[kind].long
  }, [topics])

  return (
    <section id="forecast" className="mt-8 scroll-mt-16 border border-blue/30 bg-blue/5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="inline-flex items-center gap-1.5 font-serif text-[18px] font-bold text-blue">
          <Sparkles className="h-4 w-4" aria-hidden />
          AI 预测 · 尚未验证
        </h2>
        <span className="text-[12px] text-ink2">下列预测来自关联专题。是否引用了本次事件，可在专题中查看。</span>
      </div>

      {!hasPending ? (
        <p className="mt-2.5 text-[13px] leading-6 text-ink2">{emptyText}</p>
      ) : (
        <>
          {/* 主展示位：主专题；主专题被闸时提升第一个有内容的关联专题 */}
          <div className="mt-1">
            <div className="mt-2 flex flex-wrap items-baseline gap-2 text-[13px] text-ink">
              <span className="font-semibold">{display.title}</span>
              <span className="text-[12px] text-ink2">
                {fmt(pick(promoted ? EVENT_FORECAST_COPY.relatedCount : EVENT_FORECAST_COPY.primaryCount, MACRO_MODE), { n: displayPending.length })}
              </span>
            </div>
            {promoted && (
              <p className="mt-1 text-[12px] leading-5 text-ink2">
                {fmt(pick(EVENT_FORECAST_COPY.promotedNote, MACRO_MODE), { title: primary.title })}
              </p>
            )}
            {displayPending.length > 0 && (
              <>
                <ForecastItem p={displayPending[0]} hero />
                {displayPending.length > 1 && (
                  <div className="mt-1.5">
                    {displayPending.slice(1).map((p, i) => (
                      <ForecastItem key={`${p.story.id}-${p.kind}-${p.at}-${i}`} p={p} />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
          {/* 其余专题：折叠，每专题 ≤3 条（提升后真正的主专题无待验证条目时不占位，缘由已在上方注明） */}
          {rest.map(({ story: s, pending }) => {
            const items = pending.slice(0, 3)
            return (
              <details key={s.id} className="mt-3 border-t border-blue/20 pt-2">
                <summary className="inline-flex min-h-6 cursor-pointer items-center text-[12px] text-ink2 transition hover:text-ink">
                  {fmt(pick(EVENT_FORECAST_COPY.restCount, MACRO_MODE), { title: s.title, n: items.length })}
                </summary>
                <div className="mt-1">
                  {items.map((p, i) => (
                    <ForecastItem key={`${p.story.id}-${p.kind}-${p.at}-${i}`} p={p} />
                  ))}
                </div>
              </details>
            )
          })}
        </>
      )}
    </section>
  )
}

/** ⑤ 前后文脉：主专题时间线切片（前 3 ← 本条 → 后 3，条目可横向穿行到各自事件详情）。
 * backParam：四栏终端来源 ?back 透传——穿行到相邻事件后返回仍回来源个股。 */
function ContextSection({ detail, backParam }: { detail: EventDetail; backParam: string | null }) {
  const ctx = detail.context
  if (!ctx) return null // 无任何所属专题：无叙事线可依
  const row = (c: { id: string; date: string; title: string; major: boolean }, key: string) => (
    <Link
      key={key}
      to={`/event/${c.id}${backParam ? `?back=${encodeURIComponent(backParam)}` : ''}`}
      className="flex min-h-11 items-center gap-2.5 border-b border-rule/60 py-1.5 text-[14px] leading-6 text-ink2 transition last:border-b-0 hover:text-ink"
    >
      <span className="w-[64px] shrink-0 text-[12px] tabular-nums text-ink2" title={fmtDateCN(c.date)}>{fmtDateCNShort(c.date)}</span>
      {c.major && <span className="shrink-0 border border-up/50 px-1 py-px text-[12px] font-bold text-up">重大</span>}
      <span className="min-w-0 flex-1">{c.title}</span>
    </Link>
  )
  return (
    <section className="mt-8">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="font-serif text-[18px] font-bold text-ink">前后文脉</h2>
        <Link to={`/story/${ctx.storyId}`} className="inline-flex min-h-6 items-center text-[12px] text-ink2 hover:text-ink" title="去该专题时间线">
          {ctx.storyTitle.length > 16 ? `${ctx.storyTitle.slice(0, 16)}…` : ctx.storyTitle}
        </Link>
      </div>
      <div className="mt-2 border border-rule bg-paper2/40 p-3">
        <div>
          {ctx.before.length > 0 ? (
            ctx.before.map((c) => row(c, `b-${c.id}`))
          ) : (
            <p className="py-1 text-[12px] text-ink2">这是该专题时间线的首条事件</p>
          )}
        </div>
        <div className="my-1.5 border-l-2 border-brass bg-paper2/60 py-1.5 pl-3">
          <span className="text-[12px] font-semibold text-brass">本条事件</span>
          <p className="mt-0.5 text-[15px] font-semibold leading-6 text-ink">{detail.event.title}</p>
        </div>
        <div>
          {ctx.after.length > 0 ? (
            ctx.after.map((c) => row(c, `a-${c.id}`))
          ) : (
            <p className="py-1 text-[12px] text-ink2">暂无后续事件</p>
          )}
        </div>
      </div>
    </section>
  )
}

/** ⑥ 所属专题入口：「看完整专题」主 CTA + 其余专题并列卡片（个股入口已在 ③ 相关标的） */
function MemberStoriesSection({
  primary, others,
}: {
  primary: EventStorySummary | undefined
  others: EventStorySummary[]
}) {
  if (!primary) return null // 无专题成员：无入口可放（ticker 个股入口在 ③）
  return (
    <section className="mt-8">
      <h2 className="font-serif text-[18px] font-bold text-ink">所属专题</h2>
      <Link
        to={`/story/${primary.id}`}
        className="mt-2 flex w-full items-center justify-between border border-ink bg-ink px-4 py-3 text-sm font-bold text-paper transition hover:bg-ink/90"
      >
        <span className="min-w-0 truncate">看完整专题：{primary.title}</span>
        <span className="ml-2 shrink-0">→</span>
      </Link>
      {others.length > 0 && (
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {others.map((s) => (
            <Link key={s.id} to={`/story/${s.id}`} className="block rounded-none border border-rule bg-paper2/50 p-3 transition hover:border-ink2">
              <div className="truncate text-[13px] font-medium text-ink">{s.title}</div>
              <div className="mt-1.5 flex items-center gap-2.5 text-[12px] text-ink2">
                <UrgencyDots level={s.urgency} />
                <span>{s.eventTotal} 条事件</span>
                {s.latestEventDate && <span className="ml-auto">{timeAgo(s.latestEventDate)}</span>}
              </div>
            </Link>
          ))}
        </div>
      )}
    </section>
  )
}

/** 事件页统一外壳：品牌/返回/主专题 → 全局工具 → 一级导航 → 正文 → 页脚。
 * 加载/失败/未找到与正文共用，不再出现只有一行文字的无壳页面。 */
function EventChrome({
  onBack, backTitle, primary, children,
}: {
  onBack: () => void
  backTitle: string
  primary?: EventStorySummary
  children: ReactNode
}) {
  return (
    <div data-shell="event" className="mx-auto min-w-0 max-w-5xl px-4 pb-16">
      <ReaderHeader onBack={onBack} backTitle={backTitle} primary={primary} />
      <main id="main-content" tabIndex={-1}>
        {children}
      </main>
      <SiteFooter />
    </div>
  )
}

export default function EventPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  // 来源视图（八条反馈）：四栏终端链入时带 ?back=/terminal/...，返回按钮回来源个股四栏
  // 校验只收站内绝对路径（/ 开头、非 // 协议相对），防止开放跳转。
  const [searchParams] = useSearchParams()
  const backRaw = (searchParams.get('back') ?? '').trim()
  const backTarget = /^\/(?!\/)/.test(backRaw) ? backRaw : null
  const [detail, setDetail] = useState<EventDetail | null>(null)
  const groups = useMemo(() => eventForecastTopics(detail?.stories ?? []), [detail?.stories])
  const [status, setStatus] = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading')

  useEffect(() => {
    let stop = false
    setStatus('loading')
    setDetail(null)
    fetch(`/api/event/${encodeURIComponent(id ?? '')}`)
      .then(async (r) => {
        if (r.status === 404) { if (!stop) setStatus('notfound'); return }
        const d = (await r.json().catch(() => null)) as EventDetail | null
        if (!d?.event) { if (!stop) setStatus('error'); return }
        if (!stop) { setDetail(d); setStatus('ready') }
      })
      .catch(() => { if (!stop) setStatus('error') })
    return () => { stop = true }
  }, [id])

  // per-page title（SEO 单点）：与预渲染产物 `<title>` **逐字同串**——`scripts/lib/seo.mjs`
  // 的 `eventSeo` 就是 `${event.title} · Blue Line`，**不截断**（原 40 字截断会让
  // 长标题的事件页标签与静态 HTML 各说一套；库内 >40 字的事件有 1204 条）。
  useEffect(() => {
    const t = detail?.event.title ?? ''
    if (status === 'ready' && t.trim()) document.title = `${t} · Blue Line`
    return () => { document.title = 'Blue Line' }
  }, [status, detail])

  const goBack = () => {
    // 有 ?back 来源（四栏终端链入）→ 替换回来源视图（replace 不堆历史，避免 terminal↔event 退乒乓）
    // 否则与 StoryPage 同口径：有站内上一页就回上一页；直达链接进入兜底「返回专题总览」。
    if (backTarget) { navigate(backTarget, { replace: true }); return }
    if (location.key !== 'default') navigate(-1)
    else navigate('/')
  }

  // 导航只读。新增跟踪由管理员显式操作。
  const openTicker = (symbol: string) => {
    const summary = detail?.stories.find(s => s.kind === 'stock' && s.tickers?.[0]?.toUpperCase() === symbol.toUpperCase())
    const terminal = summary && terminalStockUrlOf(summary)
    navigate(terminal ?? `/story/${summary?.id ?? stockStoryIdOfTicker(symbol)}`)
  }

  if (status === 'loading') {
    return (
      <EventChrome onBack={goBack} backTitle={backTarget ? '返回来源页' : '返回上一页'}>
        <div className="mx-auto w-full max-w-3xl py-8" aria-busy="true">
          <div className="animate-pulse space-y-3" aria-hidden>
            <div className="h-3 w-24 rounded bg-paper2" />
            <div className="h-9 w-4/5 rounded bg-paper2" />
            <div className="h-4 w-full max-w-xl rounded bg-paper2" />
            <div className="h-24 rounded-none border border-rule bg-paper2/60" />
          </div>
          <p role="status" className="mt-4 text-[14px] text-ink2">正在加载事件…</p>
        </div>
      </EventChrome>
    )
  }

  if (status === 'notfound') {
    return (
      <EventChrome onBack={goBack} backTitle={backTarget ? '返回来源页' : '返回上一页'}>
        <div className="mx-auto w-full max-w-3xl py-20 text-center">
          <h1 className="font-serif text-2xl font-bold text-ink">该事件已不存在或已下线</h1>
          <p className="mt-2 text-[14px] leading-6 text-ink2">链接可能已失效，或这条事件已被移除。</p>
          <Link to={backTarget ?? '/'} className="mt-4 inline-flex min-h-11 items-center text-blue underline">返回专题总览</Link>
        </div>
      </EventChrome>
    )
  }

  if (status === 'error' || !detail) {
    return (
      <EventChrome onBack={goBack} backTitle={backTarget ? '返回来源页' : '返回上一页'}>
        <div className="mx-auto w-full max-w-3xl py-20 text-center text-ink2">
          <h1 className="font-serif text-2xl font-bold text-ink">事件加载失败</h1>
          <p className="mt-2 text-[14px] leading-6">请稍后重试，或返回专题总览继续浏览。</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex min-h-11 items-center rounded-none border border-blue/50 bg-blue/10 px-3 py-1.5 text-[13px] font-semibold text-blue hover:bg-blue/20"
            >
              重试
            </button>
            <Link to={backTarget ?? '/'} className="inline-flex min-h-11 items-center text-blue underline">返回专题总览</Link>
          </div>
        </div>
      </EventChrome>
    )
  }

  const ev = detail.event
  const primary = groups?.primary
  const otherTopics = groups?.otherTopics ?? []
  const visibleSources = detail.sources.filter((source) => !isDataInjectSource(source))
  const eventScore = visibleSources.length
    ? Math.round(visibleSources.reduce((sum, source) => sum + source.score, 0) / visibleSources.length)
    : 0
  const linkSources = visibleSources.filter((s) => eventSourceUrl(s) != null)
  const officials = visibleSources.filter((s) => s.tier === 'official')
  const sourceQuote = ev.sourceQuote?.trim()
  const kw = ev.keywords

  return (
    <EventChrome onBack={goBack} backTitle={backTarget ? '返回来源页' : '返回上一页'} primary={primary}>
      <div className="mx-auto w-full max-w-3xl">

      {/* ① 事件主体 */}
      <article className="mt-6">
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink2">
          <time className="font-medium tabular-nums text-ink2">{fmtDateCN(ev.date)}</time>
          {ev.major && (
            <span className="border border-up/50 px-1 py-px text-[12px] font-bold text-up">关键事件</span>
          )}
          <a href="#sources" className="inline-flex min-h-6 items-center text-blue hover:underline">
            {visibleSources.length} 家来源 · {linkSources.length} 家有原文链接
          </a>
          {ev.location?.place && <span>{ev.location.place}</span>}
          {visibleSources.length > 0 && <CredibilityBadge score={eventScore} />}
          <ShareLink title={ev.title} url={typeof window !== 'undefined' ? `${window.location.origin}/event/${ev.id}` : undefined} />
        </div>
        <h1 className="mt-2 text-balance font-serif text-2xl font-bold leading-snug tracking-tight text-ink sm:text-3xl">
          {ev.title}
          {/* 更正贯穿：标题行尾「已更正」徽标（中性 ink2，无颜色语义） */}
          <CorrectionTag ev={ev} className="ml-2 align-middle" />
        </h1>
        <EventImage ev={ev} />

        {ev.summary && (
          <div className="mt-4 rounded-none border border-rule bg-paper/60 p-3.5">
            <div className="text-[13px] font-semibold text-ink2">AI 摘要</div>
            <p className="mt-1.5 max-w-[68ch] text-[15px] leading-[1.65] text-ink">{summaryForDisplay(ev)}</p>
          </div>
        )}
        {/* 更正贯穿：官方更正摘要一行（原文数字不改，正确值在此呈现） */}
        <CorrectionLine ev={ev} />
        {ev.enriched === false && (
          <div className="mt-3 border border-brass/40 bg-brass/10 px-3 py-2 text-[12px] leading-5 text-brass-deep">
            该条目为原始历史回填数据，尚未 AI 富化，暂无摘要
          </div>
        )}

        {ev.tags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {ev.tags.map((t) => <TagChip key={t} tag={t} />)}
          </div>
        )}

        {kw && (kw.amounts?.length || kw.countries?.length || kw.commodities?.length || kw.entities?.length) ? (
          <dl className="mt-3 space-y-1 border-t border-rule/70 pt-2.5 text-[13px] leading-6">
            {kw.amounts?.length ? (
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">金额</dt>
                {/* 更正贯穿：该事件已被更正且本行是原报道值时，行尾挂
 「（已更正为 X）」——原文数字照录不删改（事实记录 + 更正标记并列）。 */}
                <dd className="text-ink">{kw.amounts.map((a, i) => (
                  <span key={`${a.raw ?? a.value}-${i}`}>
                    {i > 0 ? ' · ' : ''}
                    {a.raw ?? `${a.value} ${a.currency}`}
                    {amountCorrectionSuffix(a, kw.amounts, ev) && (
                      <span className="text-ink2">{amountCorrectionSuffix(a, kw.amounts, ev)}</span>
                    )}
                  </span>
                ))}</dd></div>
            ) : null}
            {kw.countries?.length ? (
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">国家/地区</dt>
                <dd className="text-ink">{kw.countries.map(regionLabel).join(' · ')}</dd></div>
            ) : null}
            {kw.commodities?.length ? (
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">商品</dt>
                <dd className="text-ink">{kw.commodities.join(' · ')}</dd></div>
            ) : null}
            {kw.entities?.length ? (
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">相关方</dt>
                <dd className="text-ink">{kw.entities.map(titleLatin).join(' · ')}</dd></div>
            ) : null}
          </dl>
        ) : null}
      </article>

      <section id="sources" className="mt-6 scroll-mt-20 border-t border-rule pt-3">
          <h2 className="mb-2 font-serif text-[18px] font-bold text-ink">来源与原文</h2>
          <p className="mb-2 text-[13px] leading-6 text-ink2" data-source-coverage>
            {visibleSources.length
              ? `收录 ${visibleSources.length} 家来源，其中官方来源 ${officials.length} 家，有原文链接 ${linkSources.length} 家。`
              : '暂无可展示的报道来源。'}
            {visibleSources.length > 1 && '多家媒体可能转载同一篇报道，来源数量不能说明彼此独立。'}
          </p>
          {sourceQuote && (
            <blockquote data-block="source-quote" className="mb-2 border-l-2 border-brass pl-3 text-[13px] leading-6 text-ink">
              <span className="font-semibold text-brass">原文引句 </span>
              {sourceQuote}
            </blockquote>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleSources.map((s) => <ResolvedSourceChip key={s.id} s={s} />)}
          </div>
          {linkSources.length > 0 ? (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] leading-5 text-ink2">
              <span className="shrink-0 font-semibold">原始链接</span>
              {linkSources.map((s) => (
                <a
                  key={s.id}
                  href={eventSourceUrl(s)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`打开${s.name}原文（新窗口）· ${EXTERNAL_LINK_NOTE}`}
                  className="inline-flex min-h-6 items-center text-blue hover:underline"
                >
                  {s.name} ↗
                </a>
              ))}
            </p>
          ) : (
            <p className="mt-1.5 text-[12px] leading-4 text-ink2">该事件暂无可核对的原文链接。</p>
          )}
          {/* 来源评分口径注：分数 = 该源自身的权威分 */}
          {visibleSources.length > 0 && <p className="mt-1.5 text-[12px] leading-4 text-ink2">{SOURCE_SCORE_NOTE}</p>}
      </section>

      {/* ③ 相关标的（ticker chip + 个股页入口；无 ticker 整体不渲染）。
 macro：整节不渲染——它是个股面，与「只讲事件与快讯」的宏观红线一致。 */}
      {!MACRO_MODE && <TickerSection detail={detail} onTickerClick={openTicker} />}

      {/* ④ 关联预测（核心区块） */}
      {groups && <ForecastSection groups={groups} />}

      {/* ⑤ 前后文脉（主专题时间线切片，可横向穿行） */}
      <ContextSection detail={detail} backParam={backTarget} />

      {/* ⑥ 所属专题入口 */}
      <MemberStoriesSection primary={primary} others={otherTopics} />
      </div>
    </EventChrome>
  )
}
