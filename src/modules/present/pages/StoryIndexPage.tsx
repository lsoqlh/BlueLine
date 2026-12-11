import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import TopNav from '@/modules/present/components/TopNav'
import GlobalTools from '@/modules/present/components/GlobalTools'
import SiteFooter from '@/modules/present/components/SiteFooter'
import { endStartupApiGate } from '@/modules/present/lib/api'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateMD } from '@/modules/present/lib/dates'
import '../../../story-index.css'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import {
  fetchStoriesOverview,
  readStoriesOverviewSeed,
  writeStoriesOverviewSeed,
  type OverviewStory,
  type StoriesOverview,
} from '@/modules/present/lib/storiesOverview'

/**
 * `/` 专题总览。
 *
 * 形态依据：``
 * 「专题纵向总览」——一行一个专题 = 27 个月密度迷你图 + 本周事件数 + 最近重大事件 +
 * 账本战绩；`` A。
 *
 * 三条不可退让的纪律：
 * ① **不依赖 `/api/state`**：本页（以及 App 的 `/` 分支）不挂 `NewsProvider`，
 * 只打 `/api/stories/overview`（实测 ~25KB raw / ~6KB gzip）。见 src/App.tsx 分支注释。
 * ② **不许编造**：一句判断 = 最近重大事件摘要首句，服务端连同来源 event id 一起下发；
 * 无摘要就显示「暂无摘要」。无已裁决预测就显示「暂无样本」，**零 0%**。
 * ③ **只用既有 token**：paper/paper2/ink/ink2/rule/up/down/blue/brass；圆角 0；
 * 密度图 = 手写 SVG（零图表库）；移动端单列、可换行、可缩。 */

const PAGE_TITLE = '专题总览'

const pad2 = (n: number) => String(n).padStart(2, '0')
const stamp = (iso: string | null | undefined) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(+d)) return ''
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function eventLabel(story: OverviewStory): { label: string; event: NonNullable<OverviewStory['latestMajor']> } | null {
  const ev = story.latestMajor ?? story.latestEvent
  if (!ev) return null
  return { label: ev.major ? '最近重大事件' : '最近事件', event: ev }
}

/**
 * 27 个月密度迷你图（SVG，零依赖）。
 * - 负空间/零月 = 1px 规则线（不画成"有事件"）；有事件 = ink2 柱。
 * - `data-density-values` 把数组写进 DOM，可直接与 API/SQL 对照（不必截图读数）。 */
function DensitySpark({ story, from, to }: { story: OverviewStory; from: string; to: string }) {
  const values = story.density
  const max = Math.max(1, ...values)
  const total = values.reduce((s, v) => s + v, 0)
  const peakIdx = values.indexOf(Math.max(...values))
  const peakMonth = peakIdx >= 0 ? monthKeyOf(from, peakIdx) : from
  const W = 270
  const H = 40
  const gap = 2
  const bw = (W - gap * (values.length - 1)) / values.length
  return (
    <div className="min-w-0">
      <p className="font-mono text-[11px] leading-4 text-ink2" title="按事件日期统计的本库检索报道量（滚动 27 个自然月；当前月为本月至今），不是真实世界事件发生总量">
        本库报道量 · 27 个月
      </p>
      <svg
        role="img"
        aria-label={`${story.title}：本库检索到的报道量，27 个月共 ${total} 条，峰值 ${values[peakIdx] ?? 0} 条（${peakMonth}）`}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="mt-0.5 h-10 w-[168px] max-w-full sm:w-[228px]"
        data-density="27"
        data-density-values={values.join(',')}
        data-density-total={total}
      >
        {values.map((v, i) => {
          const h = v > 0 ? Math.max(2, Math.round((v / max) * 32)) : 1
          const y = 38 - h
          return (
            <rect
              key={`${story.id}-${i}`}
              x={i * (bw + gap)}
              y={y}
              width={bw}
              height={h}
              className={v > 0 ? 'fill-ink2' : 'fill-rule'}
            >
              <title>{`${monthKeyOf(from, i)}：${v} 条`}</title>
            </rect>
          )
        })}
      </svg>
      <div className="mt-0.5 flex w-[168px] max-w-full justify-between font-mono text-[11px] tabular-nums leading-4 text-ink2 sm:w-[228px]">
        <span>{from}</span>
        <span>{to}</span>
      </div>
    </div>
  )
}

/** 从窗口起始月开始推算第 i 个月的键（避免在页面里再引一份 27 个月数组）。 */
function monthKeyOf(from: string, i: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(from)
  if (!m) return from
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + i, 1))
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`
}

/** 一行可读的事件账摘要（lead/紧凑行共用）。 */
function ledgerSummary(story: OverviewStory): string {
  const { event } = story.ledger
  if (MACRO_MODE) return `证据 ${story.recentCount90} 条 · 未裁决情景 ${event.pending} 条`
  const n = event.hit + event.miss
  if (n <= 0) {
    return `证据 ${story.recentCount90} 条 · 待验证 ${event.pending} · 账本样本不足`
  }
  if (n < 5) {
    return `证据 ${story.recentCount90} 条 · 待验证 ${event.pending} · 样本 n=${n}（<5，不报率）`
  }
  return `事件账 ${Math.round((event.hit / n) * 100)}%（${event.hit}/${n}）· n=${n}`
}

/** 首页文字 lead（UI/UX）：无图，靠 32px 衬线标题 + 判断 +
 * 本周/密度/最近事件建立层级；不热链媒体图，不引入新色值。 */
function LeadPackage({ story, current }: { story: OverviewStory; current: StoriesOverview }) {
  const latest = eventLabel(story)
  const tickers = story.tickers.slice(0, 8)
  const extraTickers = story.tickers.length - tickers.length
  return (
    <article
      data-lead-package
      data-story-id={story.id}
      data-week-count={story.weekCount}
      data-evidence-count={story.recentCount90}
      data-category-label={story.categoryLabel}
      data-latest-event-date={story.latestEventDate ?? ''}
      className="border-t-2 border-ink pb-5 pt-4"
    >
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_270px] md:items-start">
        <div className="min-w-0">
          <p className="font-mono text-[11px] leading-4 tracking-wide text-brass">
            {story.recentCount90 === 0 ? '停更专题' : '今天为什么值得看'} · {story.categoryLabel} · 本周 {story.weekCount} 条
          </p>
          <h2 className="mt-1.5 font-serif text-[30px] font-bold leading-[1.25] tracking-[-0.01em] sm:text-[34px]">
            <Link
              to={`/story/${encodeURIComponent(story.id)}`}
              data-lead-title
              className="inline-block min-h-11 break-words py-1 text-balance text-ink hover:underline hover:decoration-rule hover:underline-offset-4"
            >
              {story.title}
            </Link>
          </h2>
          {story.judgment ? (
            <p
              data-judgment={story.judgmentFrom ?? 'summary'}
              data-judgment-event-id={story.judgmentEventId ?? ''}
              className="mt-2.5 max-w-[62ch] text-[15px] leading-[1.75] text-ink"
              title={story.judgmentDate ? `摘要来源：${story.judgmentDate} 的事件 ${story.judgmentEventId ?? ''}` : undefined}
            >
              <span className="text-ink2">「</span>
              {story.judgment}
              <span className="text-ink2">」</span>
            </p>
          ) : (
            <p data-judgment="empty" className="mt-2.5 text-[13px] leading-[1.7] text-ink2">
              暂无摘要——该专题最近事件未附摘要，不代拟判断。
            </p>
          )}
          {story.briefs && story.briefs.length > 1 ? (
            <div data-block="lead-briefs" className="mt-2.5 border-l border-rule pl-3">
              <p className="font-mono text-[11px] leading-4 text-ink2">近期主线 · 事件依据</p>
              <ul className="mt-1 space-y-0.5">
                {story.briefs.slice(0, 4).map((b, i) => (
                  /* 移动端只留一条关键证据（其余 sm 起显示），把首屏让给下一条专题。 */
                  <li
                    key={b.id}
                    className={cn('min-w-0 items-baseline gap-2 text-[12px] leading-[1.55]', i === 0 ? 'flex' : 'hidden sm:flex')}
                  >
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{fmtDateMD(b.date)}</span>
                    <Link
                      to={`/event/${encodeURIComponent(b.id)}`}
                      data-brief-event-id={b.id}
                      className="block min-h-6 min-w-0 truncate py-0.5 text-ink hover:text-blue hover:underline hover:decoration-rule hover:underline-offset-2"
                      title={b.title}
                    >
                      {b.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {latest ? (
            <p className="mt-2.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] leading-[1.7]">
              <span className="shrink-0 font-mono text-[11px] text-ink2">{latest.label}</span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{fmtDateMD(latest.event.date)}</span>
              <Link
                to={`/event/${encodeURIComponent(latest.event.id)}`}
                data-latest-event-link
                className="inline-block min-h-6 min-w-0 break-words py-0.5 text-blue hover:underline hover:decoration-rule hover:underline-offset-2"
              >
                {latest.event.title}
              </Link>
            </p>
          ) : null}
          {/* macro：首页不展示个股 ticker；相关标的只留在 /story 内部证据。
 API 侧 overview 也已把 macro tickers 置空，这里是双保险。 */}
          {!MACRO_MODE && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1">
              {tickers.map((t) => (
                <span key={t} className="border border-rule px-1.5 py-0.5 font-mono text-[11px] leading-4 text-ink2">
                  {t}
                </span>
              ))}
              {extraTickers > 0 ? <span className="font-mono text-[11px] text-ink2">+{extraTickers}</span> : null}
            </div>
          )}
          <p className="mt-2 font-mono text-[11px] leading-[1.7] text-ink2" data-ledger-summary>
            {ledgerSummary(story)}
          </p>
        </div>

        {/* 移动端把「本周事件 + 最近事件」并排成一条紧凑信息带；
 27 个月密度图在 <md 不展开（它是浏览辅助，不是首屏必读），
 让 390×844 首屏能露出下一条专题入口。桌面/平板维持原完整形态。 */}
        <div className="grid min-w-0 grid-cols-2 items-end gap-3 border-t border-rule pt-3 md:flex md:flex-col md:items-stretch md:border-l md:border-t-0 md:pl-4 md:pt-0">
          <div data-week-block title="本周 = ISO 周（周一 00:00 UTC 起）至数据生成时刻；未来日期事件不计入。">
            <p className="font-mono text-[11px] leading-4 text-ink2">本周事件</p>
            <p className={`font-mono text-[40px] leading-none tabular-nums ${story.weekCount > 0 ? 'text-ink' : 'text-ink2'}`}>
              {story.weekCount}
            </p>
          </div>
          <div className="hidden md:block">
            <DensitySpark story={story} from={current.window.densityFrom} to={current.window.densityTo} />
          </div>
          <p className="font-mono text-[11px] leading-5 text-ink2 md:mt-0" data-latest-block>
            最近事件 {story.latestEventDate ? fmtDateMD(story.latestEventDate) : '—'}
          </p>
        </div>
      </div>
    </article>
  )
}

/** 紧凑行（UI/UX）：一行标题 + 一行判断 + 右侧本周/最近/账本。
 *标题允许两行、摘要两行（桌面一行），标题链接用
 * `after:absolute after:inset-0` 把整张卡片变成点击区（主链接实测 23px → 整卡可点），
 * 同时弱化重复出现的通用「专题」标签，把空间让给分类/时间/状态。 */
function StoryRow({ story }: { story: OverviewStory }) {
  const latest = eventLabel(story)
  const { event } = story.ledger
  const n = event.hit + event.miss
  return (
    <article
      data-story-row
      data-story-id={story.id}
      data-week-count={story.weekCount}
      data-evidence-count={story.recentCount90}
      data-category-label={story.categoryLabel}
      data-latest-event-date={story.latestEventDate ?? ''}
      data-ledger-n={n}
      className="relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 border-t border-rule py-2.5"
    >
      <span className="flex items-center gap-1">
        {/* category='topic' 时 categoryLabel 恒为「专题」，逐行重复且不提供
 区分信息；只在商品/宏观/指数等真实分类上显示。 */}
        {story.category !== 'topic' && (
          <span className="border border-rule px-1.5 py-0.5 font-mono text-[11px] leading-4 text-ink2">
            {story.categoryLabel}
          </span>
        )}
        {story.recentCount90 === 0 && (
          <span data-stale="1" className="border border-brass/50 px-1 py-0.5 font-mono text-[11px] leading-4 text-brass">
            停更
          </span>
        )}
      </span>
      <div className="min-w-0">
        <h3 className="min-w-0 font-serif text-[16px] font-bold leading-[1.45]">
          <Link
            to={`/story/${encodeURIComponent(story.id)}`}
            className="line-clamp-2 inline-block min-h-11 break-words text-ink after:absolute after:inset-0 hover:underline hover:decoration-rule hover:underline-offset-2"
          >
            {story.title}
          </Link>
        </h3>
        {story.judgment ? (
          <p
            data-judgment={story.judgmentFrom ?? 'summary'}
            data-judgment-event-id={story.judgmentEventId ?? ''}
            className="mt-0.5 line-clamp-2 text-[13px] leading-[1.5] text-ink2 lg:line-clamp-1"
            title={story.judgment}
          >
            {story.judgment}
          </p>
        ) : (
          <p data-judgment="empty" className="mt-0.5 text-[13px] leading-[1.5] text-ink2">暂无摘要</p>
        )}
      </div>
      <div className="flex flex-col items-end gap-0.5 font-mono text-[11px] leading-4 tabular-nums text-ink2">
        <span data-week-block title="本周事件数">{story.weekCount} 本周</span>
        <span>{latest ? fmtDateMD(latest.event.date) : '—'}</span>
        <span data-ledger-summary>{n >= 5 ? `${Math.round((event.hit / n) * 100)}% · n=${n}` : n > 0 ? `样本 n=${n}` : `证据 ${story.recentCount90}`}</span>
      </div>
    </article>
  )
}

export default function StoryIndexPage() {
  const initialSeed = useMemo(() => readStoriesOverviewSeed(), [])
  const [data, setData] = useState<StoriesOverview | null>(initialSeed)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(initialSeed ? 'ready' : 'loading')
  const [stale, setStale] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  // 首访标记（与 App.TerminalLandingRedirect 同键）：从 `/` 进入终端的首访引导仍只在本 session 弹一次。
  // 本页不依赖 newsStore，只用 sessionStorage，不产生任何 `/api/state` 请求。
  // 本页不挂 NewsProvider ⇒ 永远不会有人调 endStartupApiGate；而 newsStore 在模块求值期
  // 已装好启动期 `/api/*` 并发闸（limit=2，12s 硬兜底）。首页只有 overview + live 两条
  // 请求，本可立即通过；显式放闸是为了不把「下次点进专题页」也压在旧闸的 2s 窗口里。
  useEffect(() => {
    endStartupApiGate()
    document.title = '专题总览 · Blue Line'
    return () => {
      document.title = 'Blue Line'
    }
  }, [])

  useLayoutEffect(() => {
    try {
      sessionStorage.setItem('blueline:landed', '1')
    } catch {
      /* 隐私模式不可写：引导条本次不出现（可接受的降级） */
    }
  }, [])

  useEffect(() => {
    let alive = true
    fetchStoriesOverview()
      .then((d) => {
        if (!alive) return
        setData(d)
        writeStoriesOverviewSeed(d)
        setPhase('ready')
        setStale(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        // 有 seed/旧数据 ⇒ 保留内容 + 标明是快照；没有 ⇒ 才落到错误态（不空屏、不伪造）
        if (readStoriesOverviewSeed()) setStale(true)
        else setPhase('error')
      })
    return () => {
      alive = false
    }
  }, [reloadKey])

  const reload = useCallback(() => {
    setReloadKey((k) => k + 1)
  }, [])

  const [sortBy, setSortBy] = useState<'week' | 'recent' | 'evidence'>('week')
  const [categoryFilter, setCategoryFilter] = useState<'all' | string>('all')

  // 轻量排序/分类筛选（只作用于已加载的专题，不新增请求、不改链接结构）。
  const categories = useMemo(() => {
    const m = new Map<string, number>()
    for (const s of data?.stories ?? []) m.set(s.categoryLabel, (m.get(s.categoryLabel) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [data])
  const visibleStories = useMemo(() => {
    const rows = (data?.stories ?? []).filter(
      (s) => categoryFilter === 'all' || s.categoryLabel === categoryFilter,
    )
    return [...rows].sort((a, b) => {
      if (sortBy === 'recent') {
        return (
          String(b.latestEventDate ?? '').localeCompare(String(a.latestEventDate ?? '')) ||
          b.weekCount - a.weekCount
        )
      }
      if (sortBy === 'evidence') return b.recentCount90 - a.recentCount90 || b.weekCount - a.weekCount
      return b.weekCount - a.weekCount || String(b.latestEventDate ?? '').localeCompare(String(a.latestEventDate ?? ''))
    })
  }, [data, sortBy, categoryFilter])

  const first = visibleStories[0]
  const groupedRest = useMemo(() => {
    // 不得在后续列表再次按分类分组，否则前 7 条排序、后续又按分类重排
    // 「最近事件 / 证据数」就不是全列表排序。分类缩小范围由上方筛选器负责。
    return visibleStories.length > 7 ? [['其余专题', visibleStories.slice(7)] as [string, OverviewStory[]]] : []
  }, [visibleStories])
  const headerMeta = useMemo(() => {
    if (!data) return null
    return {
      stories: data.totals.stories,
      active: data.totals.active,
      displayed: data.totals.displayed,
      generated: stamp(data.generatedAt),
    }
  }, [data])

  return (
    <div data-shell="home" data-page="story-index" className="story-index-page min-h-screen bg-paper text-ink">
      <header className="border-b-2 border-ink">
        <div className="mx-auto max-w-5xl px-4 pb-2 pt-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="font-serif text-[20px] font-bold tracking-[0.02em]">Blue Line</span>
              <h1 className="font-serif text-[24px] font-bold leading-[1.35]">{PAGE_TITLE}</h1>
            </div>
            <GlobalTools />
          </div>
          {/* 品牌与全局操作之后立即是一级导航，位置与终端壳一致。 */}
          <div className="-mx-4 mt-2 border-t border-rule">
            <TopNav />
          </div>
          <p className="mt-1 max-w-[72ch] text-[13px] leading-[1.7] text-ink2">
            一个专题一行：27 个月事件密度、本周更新、最近一件大事与账本战绩（仅事件账）。先看「今天为什么值得看」，再下钻到证据页。
          </p>
          {headerMeta ? (
            <p
              className="mt-1 font-mono text-[11px] tabular-nums leading-5 text-ink2"
              data-overview-totals
              data-stories={headerMeta.stories}
              data-active={headerMeta.active}
              data-displayed={headerMeta.displayed}
            >
              {/* 收敛重复统计——「共 60 / 60 个有更新 / 显示前 60」不再三连。 */}
              共 {headerMeta.stories} 个专题
              {headerMeta.active < headerMeta.stories ? ` · 近 90 天有更新 ${headerMeta.active} 个` : ''}
              {headerMeta.displayed < headerMeta.stories ? ` · 当前显示 ${headerMeta.displayed} 个` : ''}
              {headerMeta.generated ? ` · 数据截至 ${headerMeta.generated}` : ''}
            </p>
          ) : null}
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 pb-6 pt-1">
        {stale ? (
          <p data-empty="stale" className="mt-3 border border-rule bg-paper2 px-3 py-2 text-[12px] leading-5 text-ink2">
            数据面暂时读不到新聚合——以下是本页上一次成功后保存的静态快照，恢复后自动更新。
          </p>
        ) : null}

        {phase === 'loading' && !data ? (
          <p data-empty="loading" className="py-10 text-center text-[14px] leading-[1.7] text-ink2">
            正在读账本…
          </p>
        ) : null}

        {phase === 'error' && !data ? (
          <div data-empty="error" className="py-10 text-center text-[14px] leading-[1.7] text-ink2">
            <p>账本暂时读不到——稍后重试。</p>
            <button
              type="button"
              onClick={reload}
              className="mt-2 border border-ink bg-transparent px-3 py-1.5 text-[12px] font-semibold text-ink transition hover:bg-paper2"
            >
              重试
            </button>
          </div>
        ) : null}

        {data && data.stories.length === 0 ? (
          <p data-empty="empty" className="py-10 text-center text-[14px] leading-[1.7] text-ink2">
            本账暂无活跃专题——近 90 天没有事件。已排队回填。
          </p>
        ) : null}

        {data && data.stories.length > 0 ? (
          <section aria-label="活跃专题列表" data-overview-list>
            {first ? <LeadPackage story={first} current={data} /> : null}
            {visibleStories.length > 1 ? (
              <div data-overview-compact>
                {/* 普通专题有自己的分组标题，不再作为推荐专题 h2 的 h3 子项。
排序/分类放在列表自己的标题行（轻量两个下拉，不做筛选面板），
 移动端只占一行，不把首屏下一条专题推出视口。 */}
                <div data-block="overview-controls" className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 border-t-2 border-ink pt-2">
                  <h2 className="font-serif text-[15px] font-bold text-ink">更多专题</h2>
                  <span className="font-mono text-[11px] font-normal text-ink2" data-visible-count>
                    {visibleStories.length} 个 · 按当前排序
                  </span>
                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    <label className="flex items-center gap-1 font-mono text-[11px] text-ink2">
                      排序
                      <select
                        aria-label="专题排序"
                        value={sortBy}
                        onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
                        className="min-h-11 rounded-none border border-rule bg-paper px-1.5 text-[12px] text-ink"
                      >
                        <option value="week">本周更新</option>
                        <option value="recent">最近事件</option>
                        <option value="evidence">证据数</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-1 font-mono text-[11px] text-ink2">
                      分类
                      <select
                        aria-label="专题分类"
                        value={categoryFilter}
                        onChange={(e) => setCategoryFilter(e.target.value)}
                        className="min-h-11 rounded-none border border-rule bg-paper px-1.5 text-[12px] text-ink"
                      >
                        <option value="all">全部（{data.stories.length}）</option>
                        {categories.map(([label, count]) => (
                          <option key={label} value={label}>
                            {label}（{count}）
                          </option>
                        ))}
                      </select>
                    </label>
                    {(sortBy !== 'week' || categoryFilter !== 'all') && (
                      <button
                        type="button"
                        onClick={() => {
                          setSortBy('week')
                          setCategoryFilter('all')
                        }}
                        className="min-h-11 rounded-none border border-blue/50 px-2 text-[12px] text-blue transition hover:bg-blue/10"
                      >
                        重置
                      </button>
                    )}
                  </div>
                </div>
                {visibleStories.slice(1, 7).map((s) => (
                  <StoryRow key={s.id} story={s} />
                ))}
              </div>
            ) : null}
            {groupedRest.map(([label, rows]) => (
              <section key={label} data-category-group={label} className="mt-5">
                <h2 className="flex items-baseline gap-2 border-t-2 border-ink pt-2 font-serif text-[15px] font-bold text-ink">
                  {label}
                  <span className="font-mono text-[11px] font-normal text-ink2">{rows.length} 个专题</span>
                </h2>
                {rows.map((s) => (
                  <StoryRow key={s.id} story={s} />
                ))}
              </section>
            ))}
          </section>
        ) : null}

        {first && data ? (
          <p className="mt-3 font-mono text-[11px] leading-4 text-ink2">
            {MACRO_MODE
              ? '排序/分类只作用于本页已加载的专题；默认本周事件 ↓，近 90 天零事件的专题不进榜；情景均为未裁决，不发布战绩或胜率。'
              : '排序/分类只作用于本页已加载的专题；默认本周事件 ↓，近 90 天零事件的专题不进榜，无已裁决预测的专题显式标「暂无样本」。'}
          </p>
        ) : null}

        <footer data-block="overview-provenance" className="mt-6 border-t-2 border-ink pt-3 text-[11px] leading-5 text-ink2">
          <p>
            <strong className="font-semibold text-ink">密度口径</strong>：按事件日期统计本库检索到的报道量（滚动 27 个自然月；当前月为「本月至今」），
            <strong className="font-semibold text-ink">不是真实世界事件发生总量</strong>——曲线形状取决于检索与回填深度。
          </p>
          {MACRO_MODE ? (
            <p>
              <strong className="font-semibold text-ink">本周口径</strong>：ISO 周（周一 00:00 UTC 起）至数据生成时刻；未来日期事件（日历预告）不计入。
              <strong className="ml-2 font-semibold text-ink">情景口径</strong>：只列当前未裁决事件情景的数量，不发布战绩或胜率，不含任何价格面口径。
            </p>
          ) : (
            <p>
              <strong className="font-semibold text-ink">本周口径</strong>：ISO 周（周一 00:00 UTC 起）至数据生成时刻；未来日期事件（日历预告）不计入。
              <strong className="ml-2 font-semibold text-ink">账本口径</strong>：仅事件账——命中率 = 命中 ÷（命中 + 未中），部分 / 无法证实 / 待裁决不进分母；
              n&lt;5 标「样本少」，n=0 显式写「暂无样本」（不显示 0%）。
            </p>
          )}
          <p className="mt-1 font-mono tabular-nums">
            数据只读聚合 · {data?.generatedAt ? `生成于 ${stamp(data.generatedAt)}` : '—'} · 端点
            <code className="ml-1 border border-rule px-1 py-0.5 text-[11px] text-ink">GET /api/stories/overview</code>
          </p>
        </footer>
        <SiteFooter />
      </main>
    </div>
  )
}
