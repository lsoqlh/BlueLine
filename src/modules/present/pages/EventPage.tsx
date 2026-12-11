import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { ArrowLeft, Sparkles } from 'lucide-react'
import type { EventDetail, EventStorySummary, Source } from '@/types/news'
import { useNews } from '@/modules/present/store/newsStore'
import { CredibilityBadge, isDataInjectSource, TagChip, UrgencyDots } from '@/modules/present/components/chips'
import { CorrectionLine, CorrectionTag, EXTERNAL_LINK_NOTE, SOURCE_SCORE_NOTE, SOURCE_SCORE_TOOLTIP } from '@/modules/present/components/CorrectionMarks'
import { amountCorrectionSuffix, summaryForDisplay } from '@/modules/present/lib/correction'
import WatchStar from '@/modules/present/components/WatchStar'
import SiteFooter from '@/modules/present/components/SiteFooter'
import { extractPending, heroConfidence as itemConfidence, dueLabel, dueBadgeTitle, CONF_LABEL, CONF_COLOR, FORECAST_EMPTY_TEXT, forecastEmptyKind, type PendingItem } from '@/modules/present/lib/predictions-ui'
import { TIER_META, timeAgo } from '@/data/mockData'
import { EventImage } from '@/modules/present/components/EventImage'
import ShareLink from '@/modules/present/components/ShareLink'
import TopNav from '@/modules/present/components/TopNav'
import GlobalTools from '@/modules/present/components/GlobalTools'
import logoUrl from '@/modules/present/lib/logo'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'
import { CleanText } from '@/modules/present/lib/cleanText'
import { terminalStockUrlOf } from '@/modules/present/components/terminal/terminalData'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 词表单一出处：事件页关联预测/空态不再出现「待验证」。
import { fmt, pick, EVENT_EMPTY_TEXT_MACRO, EVENT_FORECAST_COPY } from '../../../../server/modules/present/product-copy.mjs'

/** 事件详情页（一等导航单元）：/api/event/:id 直查 DB 全量，深链可刷新；
 * 预测展示口径复用 lib/predictions-ui 的 extractPending（与服务端零双写）。 */

// fmtDate 由 @/lib/dates 单点提供（全站统一 YYYY-MM-DD），本地 toLocaleDateString 版本已删除（日期格式统一）。

/** 事件级外链 URL 校验（单点）：http(s) 协议才作外链，
 * 防协议相对/伪协议（javascript:/data）。绝不用注册表 s.url（源头级首见 URL，
 * 实测「林甸事件挂锑旧文」——禁用）。 */
function eventSourceUrl(s: Source): string | null {
  return typeof s.url === 'string' && /^https?:\/\//i.test(s.url) ? s.url : null
}

/** 信源 chip：
 * - 事件级外链：eventDetailFull 已下发每源事件级 url（event_sources.url，58.8% 存量有值）——
 * 有 url 渲染 <a target=_blank rel="noopener noreferrer">；无 url 纯文本 chip。
 * -：入口显性化下沉到信源区块（「原始链接：源名 ↗」一行 + 无 url
 * 时的常驻诚实标注）——原实现两态都只写在 title。
 * - srv-data 供应商/数据注入标记（EODHD/datapro/同花顺）不是媒体信源——渲染层过滤。 */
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
  // · quote：**当前拿不到**——`/api/event/:id` 只下发 id/name/tier/score/note/url，
  // 事件级 `source_quote` 列虽在库（events.source_quote）但未进这条响应；
  // 前端不伪造引文（等端契约加字段再显示逐源引文）。
  const inner = (
    <>
      <span className={cn('h-1.5 w-1.5 rounded-full', meta.dot)} />
      {s.name}
      <span className="text-ink2">{meta.label}</span>
      <span className="whitespace-nowrap text-ink2">可信度 {s.score}/100</span>
      {!url && <span className="text-ink2">无外链</span>}
    </>
  )
  const cls = cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px]', meta.color)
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
  const conf = itemConfidence(p)
  return (
    <Link
      to={`/story/${p.story.id}#forecast`}
      className={cn('block transition', hero ? 'mt-2 border border-rule bg-paper p-3 hover:border-ink2 sm:p-4' : 'border-b border-rule py-1.5 last:border-b-0 hover:bg-paper2/60')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="border border-rule px-1.5 py-0.5 text-[11px] text-ink2">事件</span>
          <span className={cn('border px-1.5 py-0.5 text-[11px] font-semibold', CONF_COLOR[conf])}>{CONF_LABEL[conf]}</span>
          <span className="text-[11px] text-ink2">{p.story.title.length > 12 ? `${p.story.title.slice(0, 12)}…` : p.story.title}</span>
        </div>
        {/* 期限裁决规则：事件预测到期文案挂同款 title */}
        <span
          className="shrink-0 pt-0.5 font-mono text-[11px] text-ink2"
          title={dueBadgeTitle({ at: p.at, sensitivity: p.sensitivity ?? 'date_sensitive' })}
        >
          {dueLabel(p)}
        </span>
      </div>
      <h3 className={cn('mt-1.5 font-serif font-bold leading-snug text-ink', hero ? 'text-xl sm:text-2xl' : 'text-[13px] font-semibold')}>
        {p.text}
      </h3>
      {p.rationale && (
        <blockquote className={cn('border-l-2 border-brass pl-3 leading-6 text-ink', hero ? 'mt-2.5 text-[13px]' : 'mt-1 text-[11px] leading-5 text-ink2')}>
          <span className="font-semibold text-brass">依据 </span><CleanText text={p.rationale} />
        </blockquote>
      )}
      {(p.resolutionSource || p.falsification) && (
        <div className={cn('mt-1 space-y-0.5 text-[11px] leading-5 text-ink2')}>
          {p.resolutionSource && <p><span className="font-semibold text-ink2">裁决来源 </span>{p.resolutionSource}</p>}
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
      <h2 className="text-sm font-semibold tracking-wide text-ink">相关标的</h2>
      <div className="mt-2 space-y-2">
        {tickers.map((sym) => (
          <div key={sym} className="border border-rule bg-paper2/40 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                title={`${sym} · 进入个股页（四栏终端）`}
                onClick={() => onTickerClick(sym)}
                className="rounded border border-brass/40 bg-brass/10 px-2 py-0.5 text-[11px] font-bold text-brass-deep transition hover:border-brass hover:text-brass-deep"
              >
                {sym}
              </button>
              <WatchStar tickers={[sym]} />
              <button
                type="button"
                onClick={() => onTickerClick(sym)}
                className="ml-auto text-[11px] text-blue hover:underline"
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
function ForecastSection({ detail }: { detail: EventDetail }) {
  const topics = useMemo(() => detail.stories.filter((s) => s.kind === 'topic'), [detail.stories])
  const pendingAll = useMemo(() => extractPending(topics), [topics])
  // .2 弃权外显：区块级空态按关联专题的整体状态给原因——全弃权/全输入不足/
  // 全未评估各自成句；混合（部分已评估但无待验证）退到「均已到期裁决」句。裸「暂无预测」停用。
  const emptyText = useMemo(() => {
    const kinds = topics.map((s) => forecastEmptyKind({ forecast: s.forecast, forecastGatedAt: s.forecastGatedAt, kind: 'topic', eventTotal: s.eventTotal }))
    const kind = kinds.every((k) => k === 'gated') ? 'gated'
      : kinds.every((k) => k === 'insufficient') ? 'insufficient'
        : kinds.every((k) => k === 'not-evaluated') ? 'not-evaluated'
          : kinds.includes('no-event') ? 'no-event'
            : 'no-pending'
    // macro：空态措辞统一为「情景/未裁决」（EVENT_EMPTY_TEXT_MACRO）
    // full 回滚态逐字沿用 predictions-ui 的历史文案。
    return MACRO_MODE ? EVENT_EMPTY_TEXT_MACRO[kind] : FORECAST_EMPTY_TEXT[kind].long
  }, [topics])
  if (!topics.length) return null // 事件不属任何专题（如仅 stock-sweep）：无预测可挂，区块不渲染
  const primary = topics.find((s) => s.isPrimary) ?? topics[0]
  const primaryPending = extractPending([primary])
  // 主专题空、非主专题有 pending：提升第一个有内容的关联专题到主展示位
  const promoted = primaryPending.length === 0
    ? topics.find((s) => s.id !== primary.id && extractPending([s]).length > 0)
    : undefined
  const display = promoted ?? primary
  const displayPending = promoted ? extractPending([promoted]) : primaryPending
  const rest = topics.filter((s) => s.id !== display.id)

  return (
    <section id="forecast" className="mt-8 scroll-mt-16 border border-blue/30 bg-blue/5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="inline-flex items-center gap-1.5 text-sm font-semibold text-blue">
          <Sparkles className="h-4 w-4" aria-hidden />
          关联预测
        </h2>
        <span className="text-[11px] text-ink2">AI 根据专题时间线推测，仅供参考 · 到期后如实裁决</span>
      </div>

      {pendingAll.length === 0 ? (
        <p className="mt-2.5 text-[13px] leading-6 text-ink2">{emptyText}</p>
      ) : (
        <>
          {/* 主展示位：主专题；主专题被闸时提升第一个有内容的关联专题 */}
          <div className="mt-1">
            <div className="mt-2 flex flex-wrap items-baseline gap-2 text-[12px] text-ink">
              <span className="font-semibold">{display.title}</span>
              <span className="text-[11px] text-ink2">
                {fmt(pick(promoted ? EVENT_FORECAST_COPY.relatedCount : EVENT_FORECAST_COPY.primaryCount, MACRO_MODE), { n: displayPending.length })}
              </span>
            </div>
            {promoted && (
              <p className="mt-1 text-[11px] text-ink2">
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
          {rest.map((s) => {
            const items = extractPending([s]).slice(0, 3)
            if (!items.length) return null
            return (
              <details key={s.id} className="mt-3 border-t border-blue/20 pt-2">
                <summary className="cursor-pointer text-[12px] text-ink2 transition hover:text-ink">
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
      className="flex items-start gap-2.5 border-b border-rule/60 py-1.5 text-[13px] leading-5 text-ink2 transition last:border-b-0 hover:text-ink"
    >
      <span className="mt-0.5 w-[52px] shrink-0 font-mono text-[11px] tabular-nums text-ink2">{c.date.slice(0, 10)}</span>
      {c.major && <span className="mt-0.5 shrink-0 border border-up/50 px-1 py-px text-[11px] font-bold text-up">重大</span>}
      <span className="min-w-0 flex-1">{c.title}</span>
    </Link>
  )
  return (
    <section className="mt-8">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-sm font-semibold tracking-wide text-ink">前后文脉</h2>
        <Link to={`/story/${ctx.storyId}`} className="text-[11px] text-ink2 hover:text-ink" title="去该专题时间线">
          {ctx.storyTitle.length > 16 ? `${ctx.storyTitle.slice(0, 16)}…` : ctx.storyTitle}
        </Link>
      </div>
      <div className="mt-2 border border-rule bg-paper2/40 p-3">
        <div>
          {ctx.before.length > 0 ? (
            ctx.before.map((c) => row(c, `b-${c.id}`))
          ) : (
            <p className="py-1 text-[12px] text-ink2">这是该专题时间线的首条动态</p>
          )}
        </div>
        <div className="my-1.5 border-l-2 border-brass bg-paper2/60 py-1.5 pl-3">
          <span className="text-[11px] font-bold tracking-wider text-brass">本条动态</span>
          <p className="mt-0.5 text-[13px] font-semibold leading-5 text-ink">{detail.event.title}</p>
        </div>
        <div>
          {ctx.after.length > 0 ? (
            ctx.after.map((c) => row(c, `a-${c.id}`))
          ) : (
            <p className="py-1 text-[12px] text-ink2">暂无后续动态</p>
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
      <h2 className="text-sm font-semibold tracking-wide text-ink">所属专题</h2>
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
              <div className="mt-1.5 flex items-center gap-2.5 text-[11px] text-ink2">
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

export default function EventPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  // 来源视图（八条反馈）：四栏终端链入时带 ?back=/terminal/...，返回按钮回来源个股四栏
  // 校验只收站内绝对路径（/ 开头、非 // 协议相对），防止开放跳转。
  const [searchParams] = useSearchParams()
  const backRaw = (searchParams.get('back') ?? '').trim()
  const backTarget = /^\/(?!\/)/.test(backRaw) ? backRaw : null
  const { ensureStockTopic } = useNews()
  const [detail, setDetail] = useState<EventDetail | null>(null)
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

  // 股票入口：点击进入/创建个股专题。
  // 用户：个股入口改四栏终端（terminalStockUrlOf）——核心市场个股
  // 直达 /terminal/<大类>/stock/<TICKER>；非核心市场/无法定位大类时回落旧个股页 /story/:id。
  const openTicker = (symbol: string) => {
    void ensureStockTopic(symbol).then((targetId) => {
      if (!targetId) return
      const summary = detail?.stories.find(
        (s) => s.kind === 'stock' && (s.tickers?.[0] ?? '').toUpperCase() === symbol.toUpperCase(),
      )
      const terminalUrl = summary ? terminalStockUrlOf(summary) : null
      navigate(terminalUrl ?? `/story/${targetId}`)
    })
  }

  if (status === 'loading') {
    return <div className="mx-auto max-w-3xl px-4 py-20 text-center text-ink2">正在加载动态...</div>
  }

  if (status === 'notfound') {
    return (
      <div className="mx-auto max-w-3xl px-4 py-20 text-center">
        <p className="text-lg font-semibold text-ink">该动态已不存在或已下线</p>
        <Link to={backTarget ?? '/'} className="mt-3 inline-block text-sm text-blue underline">返回专题总览</Link>
      </div>
    )
  }

  if (status === 'error' || !detail) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-20 text-center text-ink2">
        动态加载失败，请稍后重试。 <Link to={backTarget ?? '/'} className="text-blue underline">返回专题总览</Link>
      </div>
    )
  }

  const ev = detail.event
  const topics = detail.stories.filter((s) => s.kind === 'topic')
  const primary = topics.find((s) => s.isPrimary) ?? topics[0]
  const otherTopics = topics.filter((s) => s.id !== primary?.id)
  const eventScore = detail.sources.length
    ? Math.round(detail.sources.reduce((a, s) => a + s.score, 0) / detail.sources.length)
    : 0
  // 重大事件至少要有 1 个可解析原文外链；没有就降级为“单一来源”
  // 不把“无原文可核对”的条目继续标成重大。
  const hasExternal = detail.sources.some((s) => eventSourceUrl(s))
  // srv-data 供应商/数据注入标记不进信源区（展示层过滤，数据不动）
  const visibleSources = detail.sources.filter((s) => !isDataInjectSource(s))
  // 有事件级 url 的可见源（「原始链接」行数据源；空 → 常驻诚实标注）
  const linkSources = visibleSources.filter((s) => eventSourceUrl(s) != null)
  // 逐字原文引句（「每条事件保留 sourceQuote」/ UI/UX 清单 「来源区显示 quote」）。
  // ⚠ 当前 `/api/event/:id` 的响应**不含**该字段（eventDetailFull 只组 id/date/title/summary/…
  // + 每源 id/name/tier/score/note/url；库里的 `events.source_quote` 未进这条响应，见后端单）。
  // 前端不伪造引文：字段缺失即整块不渲染；后端契约一旦补上（事件级 `sourceQuote`）自动显示，
  // 本行零改动。full / macro 两态同一条判据。
  const sourceQuote = (ev as typeof ev & { sourceQuote?: string }).sourceQuote?.trim()
  const kw = ev.keywords

  return (
    <div data-shell="event" className="mx-auto min-w-0 max-w-4xl px-4 pb-16">
      <TopNav className="-mx-4 mb-3 border-b border-rule px-4 sm:-mx-0 sm:px-0" />

      {/* 单一返回出口 + 主专题面包屑；全局操作在小屏完整换到下一行，不再删减账号/关于。 */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-rule py-3 text-sm">
        <div className="flex w-full min-w-0 items-center gap-3 sm:w-auto">
          <Link to="/" className="shrink-0" aria-label="Blue Line 专题总览" title="专题总览">
            <img src={logoUrl} alt="Blue Line 标志" className="h-7 w-7 rounded-md" />
          </Link>
          <button
            type="button"
            onClick={goBack}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-none border border-rule px-3 py-2 text-xs font-semibold text-ink transition active:scale-95 hover:border-ink2 hover:bg-paper2"
            title={backTarget ? '返回来源页' : '返回上一页'}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            返回
          </button>
          {primary && (
            <Link to={`/story/${primary.id}`} className="min-w-0 flex-1 truncate text-xs text-ink2 hover:text-ink sm:max-w-60 sm:flex-none" title={`主专题：${primary.title}`}>
              {primary.title}
            </Link>
          )}
        </div>
        <GlobalTools />
      </div>

      {/* 详情页唯一主内容地标。 */}
      <main id="main-content" tabIndex={-1}>

      {/* ① 事件主体 */}
      <article className="mt-6">
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink2">
          <time className="font-medium text-ink2">{fmtDate(ev.date)}</time>
          {ev.major && hasExternal ? (
            <span className="border border-up/50 px-1 py-px text-[11px] font-bold text-up" title="重大事件：显著改变专题走向，且有可核对原文">重大</span>
          ) : ev.major ? (
            <span className="border border-rule px-1 py-px text-[11px] font-bold text-ink2" title="原标重大，但没有可解析的原文外链——降级为单一来源，请谨慎引用">单一来源</span>
          ) : null}
          {ev.location?.place && <span>{ev.location.place}</span>}
          {detail.sources.length > 0 && <CredibilityBadge score={eventScore} />}
          <ShareLink title={ev.title} url={typeof window !== 'undefined' ? `${window.location.origin}/event/${ev.id}` : undefined} />
        </div>
        <h1 className="mt-2 font-serif text-2xl font-bold leading-snug tracking-tight text-ink sm:text-3xl">
          {ev.title}
          {/* 更正贯穿：标题行尾「已更正」徽标（中性 ink2，无颜色语义） */}
          <CorrectionTag ev={ev} className="ml-2 align-middle" />
        </h1>
        <EventImage ev={ev} />

        {ev.summary && (
          <div className="mt-4 rounded-none border border-rule bg-paper/60 p-3.5">
            <div className="text-[11px] font-bold tracking-wider text-ink2">AI 摘要</div>
            <p className="mt-1.5 text-[15px] leading-relaxed text-ink">{summaryForDisplay(ev)}</p>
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
          <dl className="mt-3 space-y-1 border-t border-rule/70 pt-2.5 text-[12px] leading-5">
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
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">国家</dt>
                <dd className="text-ink">{kw.countries.join(' · ')}</dd></div>
            ) : null}
            {kw.commodities?.length ? (
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">商品</dt>
                <dd className="text-ink">{kw.commodities.join(' · ')}</dd></div>
            ) : null}
            {kw.entities?.length ? (
              <div className="flex gap-2"><dt className="shrink-0 font-semibold text-ink2">相关方</dt>
                <dd className="text-ink">{kw.entities.join(' · ')}</dd></div>
            ) : null}
          </dl>
        ) : null}
      </article>

      {/* ② 信源 + 原文外链入口（服务端已解析；srv-data 供应商标记过滤后无可见源时整节不渲染）。
：入口/欠账从 title 提到可见层——有 url → 常驻「原始链接」
 一行（每源一个 ↗ 链接，新窗口）；无 url → 常驻诚实标注「源未收录 URL（该事件暂无
 原文外链）」（触屏可达；原实现只在 chip title 里，移动端等于没有）。 */}
      {visibleSources.length > 0 && (
        <section className="mt-6 border-t border-rule pt-3">
          {/* 原文引句（有则显示；无则整块不渲染——不写「暂无引文」占位，避免把缺失说成事实） */}
          {sourceQuote && (
            <blockquote data-block="source-quote" className="mb-2 border-l-2 border-brass pl-3 text-[13px] leading-6 text-ink">
              <span className="font-semibold text-brass">原文引句 </span>
              {sourceQuote}
            </blockquote>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold tracking-wider text-ink2">信源</span>
            {visibleSources.map((s) => <ResolvedSourceChip key={s.id} s={s} />)}
          </div>
          {linkSources.length > 0 ? (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-ink2">
              <span className="shrink-0 font-bold tracking-wider">原始链接</span>
              {linkSources.map((s) => (
                <a
                  key={s.id}
                  href={eventSourceUrl(s)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`打开${s.name}原文（新窗口）· ${EXTERNAL_LINK_NOTE}`}
                  className="text-blue hover:underline"
                >
                  {s.name} ↗
                </a>
              ))}
            </p>
          ) : (
            <p className="mt-1.5 text-[11px] leading-4 text-ink2">源未收录 URL（该事件暂无原文外链）</p>
          )}
          {/* 信源评分口径注：分数 = 该源自身的权威分 */}
          <p className="mt-1.5 text-[11px] leading-4 text-ink2">{SOURCE_SCORE_NOTE}</p>
        </section>
      )}

      {/* ③ 相关标的（ticker chip + 个股页入口；无 ticker 整体不渲染）。
 macro：整节不渲染——它是个股面，与「只讲事件与快讯」的宏观红线一致。 */}
      {!MACRO_MODE && <TickerSection detail={detail} onTickerClick={openTicker} />}

      {/* ④ 关联预测（核心区块） */}
      <ForecastSection detail={detail} />

      {/* ⑤ 前后文脉（主专题时间线切片，可横向穿行） */}
      <ContextSection detail={detail} backParam={backTarget} />

      {/* ⑥ 所属专题入口 */}
      <MemberStoriesSection primary={primary} others={otherTopics} />
      </main>

      <SiteFooter />
    </div>
  )
}
