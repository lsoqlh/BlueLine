import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import TopNav from '@/modules/present/components/TopNav'
import GlobalTools from '@/modules/present/components/GlobalTools'
import SiteFooter from '@/modules/present/components/SiteFooter'
import { endStartupApiGate } from '@/modules/present/lib/api'
import { cn } from '@/modules/present/lib/utils'
import { fmtDateCNShort, fmtDateTimeCN } from '@/modules/present/lib/dates'
import '../../../story-index.css'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import {
  fetchStoriesOverview,
  readStoriesOverviewSeed,
  writeStoriesOverviewSeed,
  type OverviewCategory,
  type OverviewSort,
  type OverviewStory,
  type StoriesOverview,
} from '@/modules/present/lib/storiesOverview'

// The landing page uses the overview endpoint only. Evidence comes from event links.
const PAGE_TITLE = '专题总览'
const PAGE_SIZE = 20

const SORT_OPTIONS: { value: OverviewSort; label: string }[] = [
  { value: 'week', label: '本周新进展' },
  { value: 'recent', label: '最近更新' },
]

const CATEGORY_CHIPS: { value: OverviewCategory; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'commodity', label: '商品' },
  { value: 'index', label: '指数' },
  { value: 'macro', label: '宏观' },
  { value: 'topic', label: '综合' },
]

const isOverviewSort = (v: string | null): v is OverviewSort => v === 'week' || v === 'recent'
const isCategoryFilter = (v: string | null): v is OverviewCategory =>
  v === 'all' || v === 'commodity' || v === 'index' || v === 'macro' || v === 'topic'

/** 按自然月汇总事件，当前月用不同颜色标出。。 */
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
      <p className="text-[12px] leading-5 text-ink2">近 27 个月 · 共 {total} 条事件</p>
      <svg
        role="img"
        aria-label={`${story.title}：本库检索到的事件量，27 个月共 ${total} 条，峰值 ${values[peakIdx] ?? 0} 条（${peakMonth}）`}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="mt-1 h-14 w-full"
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
              className={v === 0 ? 'fill-rule' : i === values.length - 1 ? 'fill-brass' : 'fill-blue'}
            >
              <title>{`${monthKeyOf(from, i)}：${v} 条`}</title>
            </rect>
          )
        })}
      </svg>
      <div className="mt-0.5 flex w-full justify-between text-[12px] tabular-nums leading-5 text-ink2">
        <span>{from}</span>
        <span>{to}</span>
      </div>
    </div>
  )
}

/** 从窗口起始月开始推算第 i 个月的键。 */
function monthKeyOf(from: string, i: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(from)
  if (!m) return from
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + i, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** 列表行/焦点卡共用的读者状态行：事件量 + 预测状态（不出现「证据数」「待验证」裸词）。 */
function readStateLine(story: OverviewStory, includeWeek = true): string {
  const parts = [`近 90 天 ${story.recentCount90} 条事件`]
  if (story.recentCount90 === 0) parts.push('近期无更新')
  if (includeWeek && story.weekCount > 0) parts.push(`本周 ${story.weekCount} 条新进展`)
  parts.push(story.ledger.pending > 0 ? `${story.ledger.pending} 条预测待验证` : '暂无待验证预测')
  return parts.join(' · ')
}

/** 首屏焦点（只保留必要信息）：标题 / AI 摘要 / 关键进展 / 最新动态 / 报道与预测状态。
 * 27 个月密度图与口径说明折进 <details>；不再放 40px 的大号「本周事件」数字。 */
function LeadPackage({ story, current }: { story: OverviewStory; current: StoriesOverview }) {
  const latest = story.latestEvent ?? story.latestMajor
  const latestId = latest?.id ?? null
  const judgmentId = story.judgmentEventId ?? null
  const major = story.latestMajor?.id !== latestId ? story.latestMajor : null
  // 关键进展：去掉与「最新动态」或摘要来源重复的那条，最多 3 条，避免同一事件说两遍。
  const progress = (story.briefs ?? [])
    .filter((b) => b.id !== latestId && b.id !== judgmentId && b.id !== major?.id)
    .slice(0, 3)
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
      className="lead-story grid items-start gap-5 pb-3 pt-5 md:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] md:gap-8"
    >
      <div className="min-w-0">
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] font-semibold text-brass">
          <span>焦点专题</span>
          {story.category !== 'topic' ? (
            <span className="font-normal text-ink2">{story.categoryLabel}</span>
          ) : null}
          {story.recentCount90 === 0 ? (
            <span data-stale="1" className="border border-brass/50 px-1 text-[12px] font-normal leading-5">
              近期无更新
            </span>
          ) : null}
        </p>
        <h2 className="mt-2 max-w-[26em] font-serif text-[28px] font-bold leading-[1.35] tracking-[-0.01em] sm:text-[36px]">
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
            className="mt-2 max-w-[68ch] text-[15px] leading-[1.75] text-ink"
          >
            <span className="mr-1 text-[13px] font-semibold text-ink2">AI 摘要{story.judgmentDate ? ` · ${fmtDateCNShort(story.judgmentDate)}` : ''}</span>
            {story.judgment}
          </p>
        ) : (
          <p data-judgment="empty" className="mt-2 max-w-[68ch] text-[14px] leading-[1.7] text-ink2">
            暂无摘要——该专题最近事件未附摘要。
          </p>
        )}

        {latest ? (
          <p data-latest-block className="mt-4 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-[14px] leading-[1.7]">
            <span className="shrink-0 text-[13px] font-semibold text-blue">最新动态</span>
            <span className="shrink-0 text-[13px] tabular-nums text-ink2">{fmtDateCNShort(latest.date)}</span>
            <Link
              to={`/event/${encodeURIComponent(latest.id)}`}
              data-latest-event-link
              className="inline-block min-h-6 min-w-0 break-words py-0.5 text-blue hover:underline hover:decoration-rule hover:underline-offset-2"
            >
              {latest.title}
            </Link>
          </p>
        ) : null}

        {major ? (
          <p data-major-block className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[14px] leading-[1.7]">
            <span className="text-[13px] font-semibold text-ink2">最近重大事件</span>
            <span className="text-[13px] tabular-nums text-ink2">{fmtDateCNShort(major.date)}</span>
            <Link to={`/event/${encodeURIComponent(major.id)}`} className="min-h-6 min-w-0 break-words text-blue hover:underline">
              {major.title}
            </Link>
          </p>
        ) : null}

        {!MACRO_MODE && tickers.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            {tickers.map((t) => (
              <span key={t} className="border border-rule px-1.5 text-[12px] leading-5 text-ink2">
                {t}
              </span>
            ))}
            {extraTickers > 0 ? <span className="text-[12px] text-ink2">+{extraTickers}</span> : null}
          </div>
        ) : null}

        <p className="mt-2 text-[13px] leading-[1.7] text-ink2" data-ledger-summary>
          {readStateLine(story)}
        </p>
        <Link to={`/story/${encodeURIComponent(story.id)}#timeline`} className="mt-2 inline-flex min-h-11 items-center text-[14px] font-semibold text-blue hover:underline">
          探索时间线 →
        </Link>
      </div>
      <aside className="min-w-0 border-t border-rule pt-4 md:border-l md:border-t-0 md:pl-6 md:pt-0" aria-label="焦点专题历史">
        {progress.length > 0 ? (
          <div data-block="lead-briefs" className="mb-4">
            <p className="font-serif text-[16px] font-bold text-ink">此前进展</p>
            <ul className="mt-1 space-y-0.5">
              {progress.map((b) => (
                <li key={b.id} className="flex min-w-0 items-baseline gap-2 text-[14px] leading-[1.6]">
                  <span className="shrink-0 text-[13px] tabular-nums text-ink2">{fmtDateCNShort(b.date)}</span>
                  <Link
                    to={`/event/${encodeURIComponent(b.id)}`}
                    data-brief-event-id={b.id}
                    className="block min-h-6 min-w-0 break-words py-0.5 text-ink hover:text-blue hover:underline hover:decoration-rule hover:underline-offset-2"
                  >
                    {b.title}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <DensitySpark story={story} from={current.window.densityFrom} to={current.window.densityTo} />
      </aside>
    </article>
  )
}

/** 专题行：标题是主链接（整卡可点），下方一行摘录 + 读者状态行。 */
function StoryRow({ story }: { story: OverviewStory }) {
  const latest = story.latestEvent ?? story.latestMajor
  const n = story.ledger.event.hit + story.ledger.event.miss
  return (
    <article
      data-story-row
      data-story-id={story.id}
      data-week-count={story.weekCount}
      data-evidence-count={story.recentCount90}
      data-category-label={story.categoryLabel}
      data-latest-event-date={story.latestEventDate ?? ''}
      data-ledger-n={n}
      className="relative border-t border-rule py-4 transition-colors hover:bg-paper2/60 focus-within:bg-paper2/60"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] leading-5 text-ink2">
        {story.category !== 'topic' ? (
          <span className="border border-rule px-1.5 text-[12px] leading-5 text-ink2">{story.categoryLabel}</span>
        ) : null}
        {story.recentCount90 === 0 ? (
          <span data-stale="1" className="border border-brass/50 px-1 text-[12px] leading-5 text-brass">
            停更
          </span>
        ) : null}
        <span data-week-block>本周 {story.weekCount} 条</span>
        {latest ? <span className="tabular-nums">{fmtDateCNShort(latest.date)}</span> : null}
      </div>
      <h3 className="mt-0.5 min-w-0 font-serif text-[17px] font-bold leading-[1.45]">
        <Link
          to={`/story/${encodeURIComponent(story.id)}`}
          className="line-clamp-2 inline-block min-h-11 break-words py-0.5 text-ink after:absolute after:inset-0 hover:underline hover:decoration-rule hover:underline-offset-2"
        >
          {story.title}
        </Link>
      </h3>
      {story.judgment ? (
        <p
          data-judgment={story.judgmentFrom ?? 'summary'}
          data-judgment-event-id={story.judgmentEventId ?? ''}
          className="mt-0.5 line-clamp-2 max-w-[68ch] text-[14px] leading-[1.65] text-ink2"
        >
          <span className="mr-1.5 text-[12px] font-semibold text-brass">AI 摘要</span>{story.judgment}
        </p>
      ) : (
        <p data-judgment="empty" className="mt-0.5 text-[14px] leading-[1.65] text-ink2">
          暂无摘要
        </p>
      )}
      <p className="mt-1 text-[13px] leading-[1.6] text-ink2" data-ledger-summary>
        {readStateLine(story, false)}
      </p>
    </article>
  )
}

export default function StoryIndexPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const sortParam = searchParams.get('sort')
  const categoryParam = searchParams.get('category')
  const sortBy: OverviewSort = isOverviewSort(sortParam) ? sortParam : 'week'
  const categoryFilter: OverviewCategory = isCategoryFilter(categoryParam) ? categoryParam : 'all'

  const [initialSeed] = useState(() => readStoriesOverviewSeed(sortBy, categoryFilter))
  const [data, setData] = useState<StoriesOverview | null>(initialSeed)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(initialSeed ? 'ready' : 'loading')
  const [stale, setStale] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState(false)
  const requestSeq = useRef(0)

  // 首访标记：从 `/` 进入终端的首访引导仍只在本 session 弹一次。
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

  // 排序 / 领域变化 → 重置到第一页。重新取数（offset 0），成功后替换列表。
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const seq = ++requestSeq.current
    setLoadingMore(false)
    setMoreError(false)
    fetchStoriesOverview({
      limit: PAGE_SIZE,
      offset: 0,
      sort: sortBy,
      category: categoryFilter,
      signal: controller.signal,
    })
      .then((d) => {
        if (!alive || seq !== requestSeq.current) return
        setData(d)
        writeStoriesOverviewSeed(d, sortBy, categoryFilter)
        setPhase('ready')
        setStale(false)
      })
      .catch((err: unknown) => {
        if (!alive || seq !== requestSeq.current) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        const seed = readStoriesOverviewSeed(sortBy, categoryFilter)
        if (seed) {
          // 有上一次成功的快照 ⇒ 保留内容 + 标明是快照；没有 ⇒ 才落到错误态。
          setData(seed)
          setStale(true)
          setPhase('ready')
        } else {
          setPhase('error')
        }
      })
    return () => {
      alive = false
      controller.abort()
    }
  }, [reloadKey, sortBy, categoryFilter])

  const reload = useCallback(() => {
    setPhase('loading')
    setReloadKey((k) => k + 1)
  }, [])

  useEffect(() => {
    if (phase === 'loading' || (!stale && phase !== 'error')) return
    window.addEventListener('online', reload, { once: true })
    return () => window.removeEventListener('online', reload)
  }, [phase, stale, reload])

  const updateQuery = useCallback(
    (patch: { sort?: OverviewSort; category?: OverviewCategory }) => {
      const nextSort = patch.sort ?? sortBy
      const nextCategory = patch.category ?? categoryFilter
      if (nextSort === sortBy && nextCategory === categoryFilter) return
      // 换排序/领域即换一份列表：先清空并进入加载态，避免旧筛选结果短暂错配。
      setData(null)
      setPhase('loading')
      setStale(false)
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (nextSort === 'week') next.delete('sort')
          else next.set('sort', nextSort)
          if (nextCategory === 'all') next.delete('category')
          else next.set('category', nextCategory)
          return next
        },
        { replace: true },
      )
    },
    [sortBy, categoryFilter, setSearchParams],
  )

  const loadMore = useCallback(async () => {
    if (!data || loadingMore) return
    const seq = requestSeq.current
    setLoadingMore(true)
    setMoreError(false)
    try {
      const next = await fetchStoriesOverview({
        limit: PAGE_SIZE,
        offset: data.stories.length,
        sort: sortBy,
        category: categoryFilter,
      })
      if (seq !== requestSeq.current) return
      setData((prev) => {
        if (!prev) return next
        const seen = new Set(prev.stories.map((s) => s.id))
        const extra = next.stories.filter((s) => !seen.has(s.id))
        return { ...next, stories: [...prev.stories, ...extra] }
      })
    } catch {
      if (seq === requestSeq.current) setMoreError(true)
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false)
    }
  }, [data, loadingMore, sortBy, categoryFilter])

  const matchedTotal = data ? (data.totals.matched ?? data.totals.active) : 0
  const shownCount = data?.stories.length ?? 0
  const hasMore = Boolean(data) && shownCount < matchedTotal
  const featured = sortBy === 'week' && categoryFilter === 'all' ? (data?.stories[0] ?? null) : null
  const listRows = data ? (featured ? data.stories.slice(1) : data.stories) : []
  const categoryCounts = data?.totals.byCategory
  const headerMeta = useMemo(() => {
    if (!data) return null
    return {
      stories: data.totals.stories,
      active: data.totals.active,
      displayed: data.stories.length,
      collected: data.latestCollectedAt ? fmtDateTimeCN(data.latestCollectedAt) : null,
    }
  }, [data])

  return (
    <div data-shell="home" data-page="story-index" className="story-index-page min-h-screen bg-paper text-ink">
      <header className="border-b-2 border-ink">
        <div className="mx-auto max-w-5xl px-4 pb-2 pt-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="bl-wordmark">Blue Line</span>
              <h1 className="border-l border-rule pl-3 font-serif text-[21px] font-bold leading-[1.3] sm:text-[24px]">{PAGE_TITLE}</h1>
            </div>
            <GlobalTools />
          </div>
          {/* 品牌与全局操作之后立即是一级导航，位置与终端壳一致。 */}
          <div className="-mx-4 mt-2 border-t border-rule">
            <TopNav />
          </div>
          <p className="mt-2 max-w-[68ch] text-[16px] leading-[1.7] text-ink">
            沿时间线追踪全球财经事件，查看报道来源，回顾此前的判断。
          </p>
          {headerMeta ? (
            <p
              className="mt-1 text-[13px] tabular-nums leading-5 text-ink2"
              data-overview-totals
              data-stories={headerMeta.stories}
              data-active={headerMeta.active}
              data-displayed={headerMeta.displayed}
            >
              {headerMeta.active} 个专题近期有更新
              {headerMeta.collected ? ` · 最近收录 ${headerMeta.collected}` : ''}
            </p>
          ) : null}
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 pb-6 pt-2">
        {stale ? (
          <p data-empty="stale" className="mt-3 border border-rule bg-paper2 px-3 py-2 text-[13px] leading-5 text-ink2">
            <span role="status">
              暂时无法更新，当前显示的是上次的页面快照（{data?.generatedAt ? fmtDateTimeCN(data.generatedAt) : '未知时间'}）。恢复联网后会自动重试。
            </span>
            <button type="button" className="ml-2 min-h-11 px-2 text-blue underline" disabled={phase === 'loading'} onClick={reload}>
              {phase === 'loading' ? '正在更新…' : '重试'}
            </button>
          </p>
        ) : null}

        {phase === 'loading' ? (
          <p data-empty="loading" className="py-10 text-center text-[14px] leading-[1.7] text-ink2">
            正在整理专题…
          </p>
        ) : null}

        {phase === 'error' ? (
          <div data-empty="error" className="py-10 text-center text-[14px] leading-[1.7] text-ink2">
            <p>专题列表暂时读不到，请稍后重试。</p>
            <button
              type="button"
              onClick={reload}
              className="mt-2 min-h-11 border border-ink bg-transparent px-4 text-[14px] font-semibold text-ink transition hover:bg-paper2"
            >
              重试
            </button>
            {categoryFilter !== 'all' && <button type="button" className="ml-3 min-h-11 text-blue underline" onClick={() => updateQuery({ category: 'all' })}>返回全部专题</button>}
          </div>
        ) : null}

        {phase === 'ready' && data ? (
          <section aria-label="专题列表" data-overview-list>
            {featured ? <LeadPackage story={featured} current={data} /> : null}

            <div data-overview-compact className="mt-4 border-t-2 border-ink pt-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <h2 className="font-serif text-[18px] font-bold text-ink">{featured && matchedTotal > 1 ? '更多专题' : '专题列表'}</h2>
                <span className="text-[13px] tabular-nums leading-5 text-ink2" data-visible-count>
                  已显示 {shownCount} / 共 {matchedTotal}
                </span>
              </div>

              <div data-block="overview-controls" className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="领域筛选">
                  {CATEGORY_CHIPS.map((c) => {
                    const active = categoryFilter === c.value
                    const count =
                      c.value === 'all'
                        ? data.totals.active
                        : categoryCounts?.[c.value]
                    return (
                      <button
                        key={c.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => updateQuery({ category: c.value })}
                        className={cn(
                          'min-h-11 whitespace-nowrap border px-3 text-[14px] transition',
                          active
                            ? 'border-ink bg-paper2 font-semibold text-ink'
                            : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                        )}
                      >
                        {c.label}
                        {typeof count === 'number' ? (
                          <span className="ml-1 text-[12px] tabular-nums text-ink2">{count}</span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto" role="group" aria-label="排序">
                  <span className="text-[13px] text-ink2">排序</span>
                  {SORT_OPTIONS.map((s) => {
                    const active = sortBy === s.value
                    return (
                      <button
                        key={s.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => updateQuery({ sort: s.value })}
                        className={cn(
                          'min-h-11 whitespace-nowrap border px-3 text-[14px] transition',
                          active
                            ? 'border-ink bg-paper2 font-semibold text-ink'
                            : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
                        )}
                      >
                        {s.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {!data.stories.length && (
                <div data-empty="empty" role="status" className="my-6 border-y border-rule py-8 text-center text-[15px] leading-7 text-ink2">
                  {categoryFilter !== 'all' ? (
                    <>
                      <p>这个领域近 90 天没有新事件。</p>
                      <button type="button" className="min-h-11 font-semibold text-blue underline" onClick={() => updateQuery({ category: 'all' })}>查看全部专题</button>
                    </>
                  ) : data.totals.stories ? <p>近 90 天没有活跃专题。</p> : (
                    <><p>这里还没有收录专题。首次采集后，事件将按时间排列。</p>
                      <Link className="inline-flex min-h-11 items-center text-blue underline" to="/about">了解 Blue Line</Link></>
                  )}
                </div>
              )}
              {listRows.length > 0 ? (
                <div data-block="overview-list-rows" className="mt-2">
                  {listRows.map((s) => (
                    <StoryRow key={s.id} story={s} />
                  ))}
                </div>
              ) : null}

              <div className="mt-3 flex flex-col items-start gap-1.5">
                {hasMore ? (
                  <button
                    type="button"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                    className="min-h-11 w-full border border-ink px-4 text-[14px] font-semibold text-ink transition hover:bg-paper2 disabled:opacity-60 sm:w-auto"
                  >
                    {loadingMore ? '正在加载…' : '加载更多专题'}
                  </button>
                ) : (
                  null
                )}
                {moreError ? (
                  <p role="status" className="text-[13px] text-ink2">
                    加载失败，请再试一次。
                  </p>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}

        <details data-block="overview-provenance" className="mt-6 border-t-2 border-ink pt-2 text-[13px] leading-[1.7] text-ink2">
          <summary className="inline-flex min-h-11 cursor-pointer items-center font-semibold text-ink">
            关于这些数字
          </summary>
          <div className="pb-1">
            <p>
              <strong className="font-semibold text-ink">事件量</strong>：按事件日期统计本库收录的事件量（滚动 27 个自然月；当前月为「本月至今」），
              不是真实世界事件发生总量——曲线形状取决于检索与回填深度。
            </p>
            <p>
              <strong className="font-semibold text-ink">本周</strong>：ISO 周（周一 00:00 UTC 起）至数据生成时刻；未来日期事件不计入。
              <strong className="ml-2 font-semibold text-ink">预测</strong>：只列当前待验证事件预测的数量，不发布战绩或胜率。
            </p>
            <p>
              <strong className="font-semibold text-ink">列表</strong>：按本周事件数或最近事件日期排序。综合包含没有细分领域的专题。
              计数按专题内的事件去重，同一事件的多篇报道只算一次。最近收录指可见事件的入库时间。
            </p>
            {!MACRO_MODE ? (
              <p>
                判断摘要取自最近事件摘要首句（AI 生成），无摘要时明确写「暂无摘要」；记录统计仅用于内部核对时的命中/未中口径。
              </p>
            ) : null}
            <p className="mt-1 tabular-nums">
              页面快照 · {data?.generatedAt ? `${fmtDateTimeCN(data.generatedAt)}` : '—'}
            </p>
          </div>
        </details>
        <SiteFooter />
      </main>
    </div>
  )
}
