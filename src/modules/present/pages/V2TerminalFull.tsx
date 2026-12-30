import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import type { Story } from '@/types/news'
import { useV2Query } from '@/modules/present/hooks/useV2Query'
import { useV2Stream } from '@/modules/present/hooks/useV2Stream'
import { fetchV2Terminal, fetchV2Story, fetchV2Stories, type V2StorySummary } from '@/modules/present/lib/v2Api'
import SearchButton from '@/modules/present/components/SearchButton'
import IndexTape from '@/modules/present/components/terminal/IndexTape'
import CategoryRail from '@/modules/present/components/terminal/CategoryRail'
import StockListPane from '@/modules/present/components/terminal/StockListPane'
import OverviewPane from '@/modules/present/components/terminal/OverviewPane'
import CommodityPane, { COMMODITY_REFS } from '@/modules/present/components/terminal/CommodityPane'
import BilibiliTimeline from '@/modules/present/components/BilibiliTimeline'
import { stockCategoryOf, useWatchTickers, type TerminalCategory } from '@/modules/present/components/terminal/terminalData'

/**
 * 事件列的**分档判据**：与 `BilibiliTimeline` 的三态判据**同源**
 * （`events.length` / `eventsTruncated` / `eventTotal`），不发明第二套口径。
 * · 'has-events' 本地有事件 ⇒ 交给时间线渲染
 * · 'empty' **服务端确认** 0 条（`eventTotal === 0`）⇒ 可以下"暂无事件"的结论
 * · 'not-loaded' 有计数但本视图未携带明细 ⇒ 只说"未加载"（**不写"加载中"**：此刻没有在途请求） */
function eventsStageOf(s: Story): 'has-events' | 'empty' | 'not-loaded' {
  if ((s.events?.length ?? 0) > 0) return 'has-events'
  if (s.eventsTruncated) return 'not-loaded'
  return (s.eventTotal ?? 0) === 0 ? 'empty' : 'not-loaded'
}

function summaryToStory(s: V2StorySummary): Story {
  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    dek: s.dek ?? '',
    status: s.status as Story['status'],
    urgency: s.urgency,
    tags: s.tags ?? [],
    tickers: s.tickers ?? [],
    marketPrimary: s.marketPrimary,
    pinned: s.pinned,
    startedAt: s.startedAt,
    imageUrl: s.imageUrl,
    location: s.location,
    events: s.events ?? [],
    // ★ ②：**透传这两个字段**——它们是 `BilibiliTimeline` 三态判据的输入
    // （`eventsTruncated && events.length === 0` ⇒ 加载态；`eventTotal === 0` ⇒ 真无证据），
    // 不透传则 v2 路径**永远落进"真无证据"分支**，与其它三个渲染点不同口径。
    // 实测（本次，v2 端点原始载荷）：`storySummary` 总是带 `eventTotal`（列表端点首条 = 55）；
    // 而 `eventsTruncated` 只在**列表形态真被裁剪**时才带 ⇒ v2 路径实测**键缺席**
    // （`/api/v2/stories/stock-0700-hk?include=events` = eventTotal **166** / events **166 条** / 无该键）
    // ⇒ 透传**不会**把"有事件的 story"送进加载态，也不会触发补取（有事件 ⇒ 消费面 `eventsUnloaded === false`）。
    eventTotal: s.eventTotal,
    ...(s.eventsTruncated ? { eventsTruncated: true } : {}),
    ...(s.forecast ? { forecast: s.forecast } : {}),
    ...(s.forecastGatedAt ? { forecastGatedAt: s.forecastGatedAt } : {}),
    ...(s.analysis ? { analysis: s.analysis } : {}),
    ...(s.record ? { record: s.record } : {}),
    lastRefreshed: s.lastRefreshed,
    nextRefreshIn: s.nextRefreshIn,
    updatedByAgent: s.updatedByAgent,
  }
}

export default function V2TerminalFull() {
  const params = useParams()
  const navigate = useNavigate()
  const rawCat = params.category ?? 'hk'
  const category = (['hk', 'ax', 'cn', 'commodity', 'watch'] as const).includes(rawCat as never) ? rawCat as 'hk' | 'ax' | 'cn' | 'commodity' | 'watch' : 'hk'
  const rawTicker = (params.ticker ?? '').trim().toUpperCase()
  const watchTickers = useWatchTickers()
  const [searchParams] = useSearchParams()
  const [selectedPredKey, setSelectedPredKey] = useState<string | null>(null)
  const isWatch = category === 'watch'
  const isCommodity = category === 'commodity'

  const terminal = useV2Query(
    isWatch ? 'v2-full-all-stocks' : `v2-full-terminal-${category}`,
    () => {
      if (isWatch) {
        // 取全：全站个股 554 只 < `/api/v2/stories` 上限 1000 → 单次取全
        // （不用翻页：SSE refetch 期间排序窗口会挪，跨页可能重/漏）。旧值 limit=500
        // 切掉尾部 54 只（全 .AX）——自选清单里的同批澳股静默消失。
        return fetchV2Stories({ kind: 'stock', limit: 1000 }).then((p) => ({
          category: 'watch',
          // 全站真值大类计数（`/api/v2/stories` 的 counts，与 terminal/* 同源同算法）。
          // 旧值 `{}` 是客户端字面量：`countsOverride ?? derivedCounts` 里 `{}` 是真值 →
          // `counts[c.id] ?? 0` → 左栏四类计数恒 0（真值 151/100/306）。
          counts: p.counts,
          total: p.total,
          items: p.items,
        }))
      }
      // limit 500 = `/api/v2/terminal/*` 接口上限（服务端钳位，单次取不全）——取回条数 < total
      // 时由列表尾注如实标注「已显示 N / 共 M 只」。当前最大类 A股 306 < 500 未触发。
      // `fields: 'lean'`（列表不取 forecast/analysis/record；选中项仍由 detail 另取）。
      // 曾经因为 `真实页·v2 375 详情前置` 正控转红而回退过，但随后对照发现**该臂本身 flaky**：
      // 同一份代码在不同轮次 红→绿→红（无相关代码变化），而 lean 让页面从 4.6MB 降到 114KB、
      // 详情列更容易在等待窗口内渲染 ⇒ 恢复 lean。该臂需要更长的等待/重试（已登记）。
      return fetchV2Terminal(category, { limit: 500, fields: 'lean' })
    },
  )
  const summaries = useMemo(() => {
    const items = terminal.data?.items ?? []
    if (isWatch) {
      const set = new Set(watchTickers.map((t) => t.toUpperCase()))
      return items.filter((s) => s.tickers?.some((t) => set.has(t.toUpperCase())))
    }
    return items
  }, [terminal.data, isWatch, watchTickers])

  const byTicker = useMemo(() => {
    const m = new Map<string, Story>()
    for (const s of summaries) {
      const t = s.tickers?.[0]?.toUpperCase()
      if (t && !m.has(t)) m.set(t, summaryToStory(s))
    }
    return m
  }, [summaries])

  const selectedSummary = rawTicker ? summaries.find((s) => s.tickers?.[0]?.toUpperCase() === rawTicker) ?? null : null
  const firstSummary = selectedSummary ?? summaries[0] ?? null
  const commodityRef = isCommodity
    ? (searchParams.get('ref') ?? summaries.find((s) => s.id.startsWith('commodity-'))?.id.slice('commodity-'.length) ?? COMMODITY_REFS[0]?.ref ?? '')
    : ''


  const detail = useV2Query(
    firstSummary ? `v2-full-detail-${firstSummary.id}` : 'v2-full-detail-none',
    () => fetchV2Story(firstSummary!.id, { includeEvents: true }),
    { enabled: Boolean(firstSummary) },
  )

  const commodityDetail = useV2Query(
    isCommodity && commodityRef ? `v2-full-commodity-${commodityRef}` : 'v2-full-commodity-none',
    () => fetchV2Story(`commodity-${commodityRef}`, { includeEvents: true }),
    { enabled: isCommodity && Boolean(commodityRef) },
  )


  useV2Stream(() => {
    void terminal.refetch()
    void detail.refetch()
    void commodityDetail.refetch()
  })


  const selectedStory = detail.data ? summaryToStory(detail.data) : null
  const selectedTicker = selectedStory?.tickers?.[0] ?? firstSummary?.tickers?.[0] ?? null

  useEffect(() => {
    if (selectedTicker && !rawTicker) {
      navigate(`/v2/terminal/${category}/stock/${selectedTicker}`, { replace: true })
    }
  }, [category, selectedTicker, rawTicker, navigate])

  useEffect(() => {
    const name = selectedStory?.title?.replace(/（[^）]*）个股动态$/, '').replace(/个股动态$/, '').trim() ?? ''
    document.title = name ? `${name}（${selectedTicker ?? ''}）· Blue Line` : `${category} · Blue Line`
    return () => { document.title = 'Blue Line' }
  }, [category, selectedStory?.title, selectedTicker])


  const listStories = useMemo(() => summaries.map(summaryToStory), [summaries])
  const commodityStories = useMemo(() => {
    const base = listStories.filter((s) => s.id.startsWith('commodity-'))
    if (isCommodity && commodityDetail.data) {
      const full = summaryToStory(commodityDetail.data)
      return [...base.filter((s) => s.id !== full.id), full]
    }
    return base
  }, [listStories, isCommodity, commodityDetail.data])


  if (rawCat !== category) return <Navigate to={`/v2/terminal/${category}`} replace />

  return (
    <div className="flex h-[100dvh] w-full flex-col overflow-hidden bg-paper text-ink">
      <header className="flex h-11 shrink-0 items-center gap-3 border-b border-rule px-3">
        <Link to="/v2/terminal/hk" className="font-serif text-sm font-bold text-blue">Blue Line</Link>
        <span className="text-[11px] text-ink2">旧版只读预览</span>
        <div className="ml-auto flex items-center gap-2">
          <SearchButton />
          <Link to="/terminal/hk" className="text-[11px] text-blue hover:underline">返回新版终端</Link>
          <Link to="/" className="text-[11px] text-blue hover:underline">专题总览</Link>
        </div>
      </header>
      <IndexTape />

      {/* ── 桌面专属说明────────────────────────────────────────
 本页是**四栏桌面终端**（rail/列表/概览/事件线）；<1024 不提供移动形态——375 实测四栏
 仍在但概览/事件列被压到 28/27px（裁切 6 处），**且此前没有任何解释**。 = 声明桌面
 专属 + 窄屏给出处，**不隐藏四栏、不重定向**（桌面端行为逐像素不变；想看桌面版的人
 仍可以横屏/放大看）。依据 `历史记录`
 「网页收缩为证据落地页」：移动端主路径是 /news 与 /story/:id。
 机检：scripts/verify-ui.mjs 的 `DESKTOP_ONLY_SCOPE` / `checkDesktopOnlyScope`
 · `data-block="desktop-only-notice"` = 锚点（<1024 缺/不可见/无 /news 链接 → 判红）
 · `lg:hidden` = Tailwind lg(1024) ⇒ <1024 显示、≥1024 `display:none`（零布局影响）
 · `/news` 用**原生 <a>**：它是独立入口（dist/news.html，src/news-main.tsx），不在本 App
 的 react-router 路由表里 —— 用 <Link> 会命中 `*` 兜底渲成 404（实测）。
 · 只复用既有 token（paper2/rule/ink2/blue），圆角 0（设计规范）。 */}
      <div
        data-block="desktop-only-notice"
        className="shrink-0 border-b border-rule bg-paper2 px-3 py-2 text-[11px] leading-relaxed text-ink2 lg:hidden"
      >
        本页为<strong className="font-semibold text-ink">桌面终端视图（四栏）</strong>。手机请用{' '}
        <a href="/news" className="font-semibold text-blue underline underline-offset-2">快讯</a>
        {selectedStory ? (
          <>
            {' '}或{' '}
            <Link
              to={`/story/${selectedStory.id}`}
              className="font-semibold text-blue underline underline-offset-2"
            >
              专题页
            </Link>
          </>
        ) : null}
        。
      </div>

      <div className="flex min-h-0 flex-1">
        <CategoryRail
          category={category as TerminalCategory}
          stories={listStories}
          watchTickers={watchTickers}
          byTicker={byTicker}
          countsOverride={terminal.data?.counts}
          basePath="/v2/terminal"
        />

        {isCommodity ? (
          <div className="flex min-w-0 flex-1">
            <CommodityPane
              stories={commodityStories}
              freshIds={new Set()}
              selectedPredKey={selectedPredKey}
              onSelectPred={setSelectedPredKey}
              onTickerClick={(sym) => {
                const t = sym.toUpperCase()
                const c = stockCategoryOf(t) ?? category
                navigate(`/v2/terminal/${c}/stock/${t}`)
              }}
            />
          </div>
        ) : (
          <>
            <StockListPane
              stories={listStories}
              watchTickers={watchTickers}
              category={category as 'hk' | 'ax' | 'cn' | 'watch'}
              selectedTicker={selectedTicker ?? undefined}
              basePath="/v2/terminal"
              totalCount={terminal.data?.total}
              fetchedCount={terminal.data?.items?.length}
            />
            <div className="min-w-0 flex-1 overflow-y-auto border-r border-rule">
              {selectedStory ? (
                <OverviewPane
                  key={selectedStory.id}
                  story={selectedStory}
                  stories={listStories}
                  selectedPredKey={selectedPredKey}
                  onSelectPred={setSelectedPredKey}
                  onPickTicker={(sym) => {
                    const t = sym.toUpperCase()
                    const c = stockCategoryOf(t) ?? category
                    navigate(`/v2/terminal/${c}/stock/${t}`)
                  }}
                />
              ) : (
                <div className="p-6 text-center text-sm text-ink2">加载中…</div>
              )}
            </div>
            <div className="min-w-0 flex-1 overflow-y-auto">
              {selectedStory ? (
                <div className="p-3">
                  <h2 className="mb-2 text-[13px] font-bold">事件时间线</h2>
                  {/* ★ ①：本渲染点**补占位**。`BilibiliTimeline` 对"真无证据"按既有
 约定**返回 null**（由调用方占位），而本处此前没有占位 ⇒ 一列空白（空白会被读成"没有"）。
 占位**按档分说，绝不用同一句话覆盖两档**（判据与 BilibiliTimeline 的三态**同源**：
 `eventTotal` / `eventsTruncated`，不发明第二套口径）：
 · eventsStage === 'empty' ⇒ `eventTotal === 0`（服务端确认过的**真结论**）⇒「该标的/该专题暂无事件」
 · eventsStage === 'not-loaded' ⇒ 有计数但本视图未携带明细 ⇒ **只说"未加载"**
 （⚠ 不写"加载中"：v2 路径 story 自带事件，此刻**没有任何在途请求**——
 写"在取"就是另一种假陈述；首载/刷新中的在途态由下方 `detail.loading` 分支承担）
 · 其余 ⇒ 正常渲染时间线 */}
                  {eventsStageOf(selectedStory) === 'empty' ? (
                    <p className="rounded-none border border-rule bg-paper/70 px-4 py-6 text-center text-[13px] text-ink2">
                      {selectedStory.kind === 'stock' ? '该标的暂无事件。' : '该专题暂无事件。'}
                      <span className="mt-1 block text-[11px]">时间线有新动态会自动出现在这里。</span>
                    </p>
                  ) : eventsStageOf(selectedStory) === 'not-loaded' ? (
                    <p role="status" className="rounded-none border border-rule bg-paper/70 px-4 py-6 text-center text-[13px] text-ink2">
                      事件未加载（共 {selectedStory.eventTotal ?? 0} 条）
                    </p>
                  ) : (
                    <BilibiliTimeline
                      story={selectedStory}
                      freshIds={new Set()}
                      activeTags={[]}
                      onTagClick={() => {}}
                      onTickerClick={(sym) => {
                        const t = sym.toUpperCase()
                        const c = stockCategoryOf(t) ?? category
                        navigate(`/v2/terminal/${c}/stock/${t}`)
                      }}
                    />
                  )}
                </div>
              ) : (
                /* 首载/刷新中：`detail.loading` 为真 ⇒ 这个"加载中"由**在途的 story 详情请求**背书 */
                <div className="p-6 text-center text-sm text-ink2">{detail.loading ? '加载中…' : '未找到该标的的事件时间线'}</div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
