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

/** 分析账本（一级页）：全站事件预测凭证 + 命中率账本。预测是一等公民，不再是右栏边栏。
 * 商品品类 rail 钻取 + 命中率账本。
 * 批⑤：壳从 PageShell（居中 max-w）改为四栏终端同款
 * （TerminalShell 顶栏 + 左品类 rail），与终端观感一致、不再割裂；
 * 功能与数据口径零改动（品类 URL 钻取/账本 tab 逻辑原样）。 */

export default function ForecastPage() {
  const { stories, hydrated } = useNews()
  const followedIds = useFollowedStoryIds(stories)
  const [searchParams] = useSearchParams()
  const urlCategory = searchParams.get('category') ?? ''
  const [tab, setTab] = useState<LedgerTab>('all')

  // 品类从 URL 参数来（CategoryRail 钻取）；未知 category 视为「全部」。
  const category = COMMODITY_CATEGORIES.find((c) => c.id === urlCategory) ?? null

  // 该品类命中的专题/个股 id 集合（分析账本的「当前筛选」tab 消费）。
  const categoryIds = useMemo(
    () => (category ? categoryStoryIds(category, stories) : new Set<string>()),
    [category, stories],
  )

  // /forecast 首屏先给 3 条 claim，而不是统计墙。
  // DR-L-01：「近期事件情景」原来按日期升序取前 3 ⇒ 首屏可能是更早日期。
  // 现在未来日期优先（最近的先看），仍未裁决的过期/长期观察情景排在其后，不隐藏积压；
  // 口径单一实现在 src/modules/present/lib/topClaims.ts（纯函数，scripts/test-top-claims.mjs 机检）。
  const topClaims = useMemo(() => {
    const rows = []
    for (const s of stories) {
      for (const e of s.forecast?.events ?? []) rows.push({ story: s, event: e })
    }
    return selectTopPendingClaims(rows, { today: todayLocal(), macro: MACRO_MODE, limit: 3 })
  }, [stories])

  // 品类 URL 变化（点 CategoryRail）时，账本 tab 同步切到「当前筛选」；点「全部」则回「全部」。
  useEffect(() => {
    setTab(category ? 'cat' : 'all')
  }, [category])

  // 反馈批⑤：≥1024 用四栏终端同款左 rail（竖排品类），窄屏回退横向 chips（终端
  // <1024 单栏同语义）——同一 CategoryRail 组件两形态，字典/徽章单一来源。
  const atLeast1024 = useMediaQuery('(min-width: 1024px)')

  return (
    <TerminalShell
      title={MACRO_MODE ? '分析层（可选）· 情景账本' : '分析层（可选）· 分析账本'}
      sub="本站是新闻数据收集器：本页为可选分析层，记录历史判断的留痕与裁决，用于演示「可裁决」设计 · 不构成投资建议"
      rail={atLeast1024 ? <CategoryRail stories={stories} activeId={category?.id} vertical /> : null}
      scrollKey={searchParams.toString()}
    >
      <div className="px-4 py-3">
        {hydrated && topClaims.length > 0 && (
          <section
            data-block="forecast-top-claims"
            aria-label={MACRO_MODE ? '近期未裁决事件情景（未来日期优先）' : '最近待验证预测（未来日期优先）'}
            title="按到期日排序：未来日期优先；仍未裁决的过期情景排在后面（不隐藏积压）"
            className="mb-3 border border-rule bg-paper2/30 px-3 py-2"
          >
            <div className="mb-1 flex items-baseline justify-between border-b border-rule/60 pb-1">
              <h2 className="font-serif text-[13px] font-bold tracking-[0.18em] text-ink">{MACRO_MODE ? '近期事件情景' : '最近待验证'}</h2>
              <span className="text-[11px] text-ink2">历史判断留痕 · 不构成投资建议</span>
            </div>
            {/* 390/320 下三列横排会把 claim 标题压成逐字竖排。
 小屏改纵向卡片（第一行日期+状态、第二行整宽标题、第三行所属专题），
 sm 起恢复紧凑多列；标题不再被 shrink 挤压。 */}
            <ul className="divide-y divide-rule/50">
              {topClaims.map(({ story, event }) => (
                <li
                  key={`${story.id}-${event.date}-${event.title}`}
                  data-claim-row
                  className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-baseline sm:gap-2 sm:py-1.5"
                >
                  <span className="flex shrink-0 items-baseline gap-1.5">
                    <span className="font-mono text-[11px] tabular-nums text-ink2">{event.date.slice(5)}</span>
                    <span className="border border-rule px-1 font-mono text-[10px] leading-4 text-ink2">{MACRO_MODE ? '未裁决' : '待验证'}</span>
                  </span>
                  <Link
                    data-claim-title
                    to={`/story/${story.id}#forecast`}
                    className="min-w-0 break-words text-[13px] font-semibold leading-snug text-ink hover:underline sm:flex-1 sm:text-[12px]"
                  >
                    {event.title}
                  </Link>
                  <span className="min-w-0 text-[11px] leading-4 text-ink2 sm:max-w-[40%] sm:shrink-0 sm:truncate">
                    {story.title}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {/* 商品品类 rail（钻取脊柱，与首页共用同一套字典）。窄屏横向 chips 形态。 */}
        {!atLeast1024 && (
          <div className="mb-3">
            <CategoryRail stories={stories} activeId={category?.id} />
          </div>
        )}

        {!hydrated ? (
          <LedgerSkeleton />
        ) : stories.length === 0 ? (
          <div data-ledger-state="unavailable" role="status" className="border border-rule bg-paper2/50 px-4 py-10 text-center">
            <p className="text-[14px] font-semibold text-ink">账本数据暂时不可用</p>
            <p className="mt-1 text-[12px] leading-5 text-ink2">没有拿到专题/账本数据——数据未回前不显示 0 计数。刷新页面重试，或回「今日」看事件与更新流。</p>
            <button type="button" onClick={() => window.location.reload()} className="mt-3 min-h-11 rounded-none border border-rule px-4 py-2 text-[12px] font-semibold text-ink transition hover:border-ink2 hover:bg-paper2">
              刷新重试
            </button>
          </div>
        ) : (
          <ForecastLedger
            stories={stories}
            followedIds={followedIds}
            categoryIds={categoryIds}
            tab={tab}
            onTabChange={setTab}
          />
        )}
      </div>
    </TerminalShell>
  )
}


/** 账本首帧骨架：`/api/view/ledger` 未回前绝不渲染
 * 「命中 0 / 未中 0 / 待验证 0」——那会被读成「全站没有预测」。只给结构骨架，
 * 不显示任何数字；`data-ledger-state=loading` 供机检。 */
function LedgerSkeleton() {
  return (
    <div data-ledger-state="loading" role="status" aria-label="账本加载中" className="animate-pulse motion-reduce:animate-none">
      <div className="border border-rule bg-paper2/40 px-3 py-3">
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
      <p className="mt-3 text-[12px] leading-5 text-ink2">正在加载事件账本…（未回前不显示 0 计数）</p>
    </div>
  )
}
