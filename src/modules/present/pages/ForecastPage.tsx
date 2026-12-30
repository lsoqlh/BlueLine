import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import TerminalShell from '@/modules/present/components/terminal/TerminalShell'
import ForecastLedger, { type LedgerTab } from '@/modules/present/components/ForecastLedger'
import CategoryRail from '@/modules/present/components/CategoryRail'
import { useNews } from '@/modules/present/store/newsStore'
import { useFollowedStoryIds } from '@/modules/present/lib/useFollowedStoryIds'
import { COMMODITY_CATEGORIES, categoryStoryIds } from '@/data/commodityCategories'
import { useMediaQuery } from '@/modules/present/hooks/useMediaQuery'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import { todayLocal } from '@/modules/present/lib/utils'
import { selectTopPendingClaims } from '@/modules/present/lib/topClaims'
import { forecastDeadline } from '@/modules/present/lib/historyPeriods'
import { fmtDate } from '@/modules/present/lib/dates'


export default function ForecastPage() {
  const { stories, hydrated } = useNews()
  const followedIds = useFollowedStoryIds(stories)
  const [searchParams] = useSearchParams()
  const urlCategory = searchParams.get('category') ?? ''
  const [tab, setTab] = useState<LedgerTab>('all')

  const category = COMMODITY_CATEGORIES.find((c) => c.id === urlCategory) ?? null

  const categoryIds = useMemo(
    () => (category ? categoryStoryIds(category, stories) : new Set<string>()),
    [category, stories],
  )

  const scopedStories = useMemo(() => {
    if (tab === 'all') return stories
    const ids = tab === 'cat' ? categoryIds : followedIds
    return stories.filter((story) => ids.has(story.id))
  }, [stories, categoryIds, followedIds, tab])

  // Active dates only. Overdue and observation-only items remain in the ledger.
  const topClaims = useMemo(() => {
    const today = todayLocal()
    const rows = []
    for (const story of scopedStories) {
      for (const event of story.forecast?.events ?? []) {
        const deadline = forecastDeadline(event)
        if (deadline && deadline >= today) rows.push({ story, event: { ...event, date: deadline } })
      }
    }
    return selectTopPendingClaims(rows, { today, macro: MACRO_MODE, limit: 3 })
  }, [scopedStories])

  useEffect(() => {
    setTab(category ? 'cat' : 'all')
  }, [category])

  const atLeast1024 = useMediaQuery('(min-width: 1024px)')

  return (
    <TerminalShell
      title="预测记录"
      sub="查看 AI 对新闻事件的预测，核对每条预测的依据和后续结果。预测不构成投资建议。"
      rail={atLeast1024 ? <CategoryRail stories={stories} activeId={category?.id} vertical /> : null}
      scrollKey={searchParams.toString()}
    >
      <div className="w-full max-w-3xl px-4 py-4">
        {hydrated && topClaims.length > 0 && (
          <section
            data-block="forecast-top-claims"
            aria-label="近期到期的待验证预测"
            className="mb-4 border border-rule bg-paper2/30 px-3 py-2.5"
          >
            <div className="mb-0.5 flex flex-wrap items-baseline justify-between gap-x-2 border-b border-rule/60 pb-1.5">
              <h2 className="font-serif text-[16px] font-bold text-ink">近期到期</h2>
              <span className="text-[12px] leading-5 text-ink2">按预计时间的最后一天排序</span>
            </div>
            <ul className="divide-y divide-rule/50">
              {topClaims.map(({ story, event }) => (
                <li
                  key={`${story.id}-${event.date}-${event.title}`}
                  data-claim-row
                  className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-baseline sm:gap-3"
                >
                  <span className="flex shrink-0 items-baseline gap-2">
                    <span className="font-mono text-[13px] tabular-nums text-ink2">{fmtDate(event.date) || event.date}</span>
                    <span className="border border-ink2/40 px-1.5 py-0.5 text-[12px] leading-4 text-ink2">待验证</span>
                  </span>
                  <Link
                    data-claim-title
                    to={`/story/${story.id}#forecast`}
                    className="min-w-0 break-words text-[14px] font-semibold leading-[1.55] text-ink hover:underline sm:flex-1"
                  >
                    {event.title}
                  </Link>
                  <span className="min-w-0 text-[13px] leading-5 text-ink2 sm:max-w-[36%] sm:shrink-0 sm:truncate">
                    {story.title}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {/* 商品品类 rail（钻取脊柱，与首页共用同一套字典）。窄屏横向 chips 形态。 */}
        {!atLeast1024 && (
          <div className="mb-2">
            <CategoryRail stories={stories} activeId={category?.id} />
          </div>
        )}
        <p className="mb-3 text-[13px] leading-5 text-ink2">一条预测可归入多个品类，品类数量不可相加。</p>

        {!hydrated ? (
          <LedgerSkeleton />
        ) : stories.length === 0 ? (
          <div data-ledger-state="unavailable" role="status" className="border border-rule bg-paper2/50 px-4 py-10 text-center">
            <p className="text-[14px] font-semibold text-ink">预测数据暂时不可用</p>
            <p className="mt-1 text-[12px] leading-5 text-ink2">暂时拿不到预测数据。刷新重试，或回到「今日」看新闻与更新。</p>
            <button type="button" onClick={() => window.location.reload()} className="mt-3 min-h-11 rounded-none border border-rule px-4 py-2 text-[12px] font-semibold text-ink transition hover:border-ink2 hover:bg-paper2">
              刷新重试
            </button>
          </div>
        ) : (
          <ForecastLedger
            stories={stories}
            scopedStories={scopedStories}
            watchEmpty={tab === 'watch' && followedIds.size === 0}
            categoryLabel={category?.label}
            tab={tab}
            onTabChange={setTab}
          />
        )}
      </div>
    </TerminalShell>
  )
}


function LedgerSkeleton() {
  return (
    <div data-ledger-state="loading" role="status" aria-label="预测记录加载中" className="animate-pulse motion-reduce:animate-none">
      <div className="border-t border-ink pt-3">
        <div className="h-3 w-24 bg-rule/70" />
        <div className="mt-2 h-5 w-2/3 bg-rule/60" />
        <div className="mt-2 h-3 w-1/2 bg-rule/50" />
      </div>
      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        {[0, 1].map((i) => (
          <div key={i} className="border border-rule bg-paper2/30 px-3 py-3">
            <div className="h-3 w-20 bg-rule/60" />
            <div className="mt-2 h-4 w-32 bg-rule/50" />
            <div className="mt-2 h-3 w-full bg-rule/40" />
          </div>
        ))}
      </div>
      <p className="mt-3 text-[13px] leading-5 text-ink2">正在加载预测记录…</p>
    </div>
  )
}
