/**
 * 四栏终端式布局（IBKR 形式）：站级主入口（路由 /terminal/*）。
 * 桌面优先（≥1280 四栏 100/220/460/剩余，列间 hairline 分割，整体撑满视口、列内各自滚动）。
 *
 * 路由方案（选中态全部进 URL，刷新/分享直达）：
 * /terminal/hk|ax|cn|commodity|watch → 第二列列表（默认自动选中第一名）
 * /terminal/hk|ax|cn|watch/stock/:ticker → 第三列概览 + 第四列事件线
 * /stock/:id 兼容别名 → 反查 ticker 后跳转规范路径（个股页 /story/:id 不动、不停用）
 *
 * 断点（修复， + 原型说明）：
 * ≥1280px：四栏并排（完整形态只保证这个区间，前三列合计 780，四栏在 1280 仍有 500px 事件线）
 * 1024-1279px：三栏 rail/列表/主区，主区概览/事件线 tab 切换（点预测自动切事件线）
 * <1024px：移动端单栏（列表→概览→事件线三段切换，底部 tab；见 MobileTerminal 段）
 * 复查说明（性能重构）：三档从「同时挂载 + CSS 隐藏」改为 useMediaQuery 按需渲染，
 * 只挂当前档位（修复前 3 个概览 + 2 个事件线 + 3 个列表同时挂 DOM）。
 * 档位切换（窗口缩放/旋转）会重挂当前档：URL 驱动状态（category/ticker）与父级
 * state（selectedPredKey/activePane）自然保留；各 Pane 内部展开态（分析展开/加载全部/
 * 滚动位置）会重置——可接受（数据都有模块级缓存，不会重复拉取）。
 *
 * 大类选中（第一列）/个股选中（第二列）由 URL 驱动；第三/四列联动（预测 filter）是
 * 页内 state（与 StoryPage TimelineSection 同口径——forecast 重生成键失配自动回落全量）。
 * 结构：CategoryRail + StockListPane + OverviewPane + EventsPane。 */
import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { useNews } from '@/modules/present/store/newsStore'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import type { Story } from '@/types/news'
import { cn } from '@/modules/present/lib/utils'
import { scopeForPath } from '@/modules/present/lib/stateView'
import { useMediaQuery } from '@/modules/present/hooks/useMediaQuery'
import CategoryRail from '@/modules/present/components/terminal/CategoryRail'
import StockListPane, { fetchScreenerMovers, readLastStock, rememberLastStock } from '@/modules/present/components/terminal/StockListPane'
import OverviewPane from '@/modules/present/components/terminal/OverviewPane'
import EventsPane from '@/modules/present/components/terminal/EventsPane'
import CommodityPane, { COMMODITY_REFS } from '@/modules/present/components/terminal/CommodityPane'
import TerminalHeader from '@/modules/present/components/terminal/TerminalHeader'
import FirstVisitGuide from '@/modules/present/components/FirstVisitGuide'
import VirtualPortfolioBar from '@/modules/present/components/portfolio/VirtualPortfolioBar'
import { stockCategoryOf, useWatchTickers, type TerminalCategory } from '@/modules/present/components/terminal/terminalData'

const CATEGORY_IDS = ['hk', 'ax', 'cn', 'commodity', 'watch'] as const
// 命名批：终端分类「自选」→「自选行情」（与顶行入口同一目的地，名字一致）
const CATEGORY_LABELS: Record<TerminalCategory, string> = {
  hk: '港股',
  ax: '澳股 ASX',
  cn: 'A股',
  commodity: '大宗商品',
  watch: '自选行情',
}

/** 无效 ticker 提示：URL 诚实保留原样，页面明说「未找到」，给回列表入口——
 * 不再静默显示无选中列表让用户以为链接出错了。
 * 实测：补「检查代码或稍后重试」——库已加载仍解析不到 ≠ 链接一定
 * 失效（可能是刚建档/拼写近似），别让用户只看到一句断言。 */
function NotFoundStock({ ticker, category }: { ticker: string; category: TerminalCategory }) {
  return (
    <div className="px-6 text-center">
      <p className="text-[14px] font-semibold text-ink2">未找到该股票 {ticker}</p>
      <p className="mt-1.5 text-[12px] leading-4 text-ink2">链接里的代码可能已停止跟踪或有误——检查代码或稍后重试，也可回列表搜索确认。</p>
      <Link
        to={`/terminal/${category}`}
        className="mt-2.5 inline-block rounded-none border border-rule bg-paper px-2.5 py-1 text-[12px] text-ink transition hover:border-ink2"
      >
        返回{CATEGORY_LABELS[category]}列表
      </Link>
    </div>
  )
}

/** 数据未就绪态：hydrate 完成但整库为空（接口失败/空库）时，
 * 直链 ticker 必然解析不到——这不是「该股不存在」，报「未找到」是文案滥用（实测实拍：
 * 库中确有 0857.HK 的个股页，直链却被报 404）。此处给加载/失败态 + 手动重试，
 * 「未找到」只保留给库已加载、该 ticker 真的解析不到的场景（NotFoundStock）。 */
function LoadingStock({ ticker, category, onRetry }: { ticker: string; category: TerminalCategory; onRetry: () => void }) {
  return (
    <div className="px-6 text-center">
      <p className="text-[14px] font-semibold text-ink2">{ticker} 数据加载中…</p>
      <p className="mt-1.5 text-[12px] leading-4 text-ink2">个股数据尚未加载完成或加载失败——可重试，或先回列表。</p>
      <div className="mt-2.5 flex items-center justify-center gap-2">
        <button
          type="button"
          onClick={onRetry}
          className="rounded-none border border-blue/50 bg-blue/5 px-2.5 py-1 text-[12px] font-semibold text-blue transition hover:bg-blue/10"
        >
          重试
        </button>
        <Link
          to={`/terminal/${category}`}
          className="rounded-none border border-rule bg-paper px-2.5 py-1 text-[12px] text-ink transition hover:border-ink2"
        >
          返回{CATEGORY_LABELS[category]}列表
        </Link>
      </div>
    </div>
  )
}

export default function StockTerminal() {
  const params = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { stories, hydrated, freshEventIds, refreshState, ensureStoryDetail } = useNews()
  const watchTickers = useWatchTickers()
  const [selectedPredKey, setSelectedPredKey] = useState<string | null>(null)
  // 1024-1279 主区 tab + 移动端三段切换共用当前段
  const [activePane, setActivePane] = useState<'list' | 'overview' | 'events'>('overview')
  // 站根落地（`/` → `/terminal/hk?home=1`）的**内部选中**（页面缺陷 ①）
  // `?home=1` 的语义是「URL 不落到个股」（「打开首页不要落到个股」）
  // 但原实现让自动选股 effect 直接 return，第三/四列没有 story ⇒ 只渲外壳（46 叶
  // 缺概览/决策行/五层归因/财务数字四段）。现把 effect 的 **navigate 与 selection 解耦**：
  // home 态只写本 state（不改 URL），story/ticker 由 rawTicker（URL 优先）|| homePick 派生。
  // 这样 `/` 与直连 `/terminal/hk` 渲染同一套四栏内容，URL 仍停在 `/terminal/hk`。
  const [homePick, setHomePick] = useState<string | null>(null)

  // 三档按需渲染（复查说明）：matchMedia 实时判档，只挂当前档位。
  // 两段查询与 Tailwind min-[1280px]/min-[1024px] 同语义，无中间飘移档。
  const atLeast1024 = useMediaQuery('(min-width: 1024px)')
  const atLeast1280 = useMediaQuery('(min-width: 1280px)')
  const tier: 'wide' | 'mid' | 'narrow' = atLeast1280 ? 'wide' : atLeast1024 ? 'mid' : 'narrow'

  // ── 路由归一：category / ticker ────────────────────────────────────────────
  const rawCat = params.category ?? 'hk'
  const category = (CATEGORY_IDS as readonly string[]).includes(rawCat) ? (rawCat as TerminalCategory) : null
  const rawTicker = (params.ticker ?? '').trim().toUpperCase()

  const stockStories = useMemo(() => stories.filter((s) => storyKindOf(s) === 'stock'), [stories])
  const commodityStories = useMemo(
    () => stories.filter((s) => s.kind !== 'stock' && (s.id.startsWith('commodity-SPOT-') || s.id.startsWith('commodity-'))),
    [stories],
  )
  const byTicker = useMemo(() => {
    const m = new Map<string, Story>()
    for (const s of stockStories) {
      const t = s.tickers?.[0]?.toUpperCase()
      if (t && !m.has(t)) m.set(t, s)
    }
    return m
  }, [stockStories])

  // 选中 ticker 的合法性：该类别内不存在（如从别的类别 URL 改参）→ 类别列表页
  // URL 里的 ticker 永远优先（深链/分享/点列表都走它）；`?home=1` 且 URL 无 ticker 时
  // 才用内部选中（homePick）——**不改 URL**，只补内容（缺陷 ① 修法）。
  const isHome = searchParams.get('home') === '1'
  const urlStory = rawTicker ? (byTicker.get(rawTicker) ?? null) : null
  const homeStory = !rawTicker && homePick ? (byTicker.get(homePick) ?? null) : null
  const story = urlStory ?? homeStory
  const ticker = story?.tickers?.[0] ?? null
  // URL 带了 /stock/XXX 但库中无此票 → 显式「未找到」而非静默列表。
  // 实测：先分流「数据未就绪」——hydrate 完成但整库为空（接口失败/
  // 空库）时任何 ticker 都解析不到，报「未找到」即文案滥用（直链 0857.HK 实拍）。
  // 注：这两项只看 **URL 的** rawTicker（home 的内部选中解析不到时回空态，不冒充深链错误）。
  const stateEmpty = stories.length === 0
  // 深链走 `/api/view/story/:id` 时，404 会让 stories 为空（没有列表可兜底）——
  // 此时是服务端确认「该 story 不存在」，不是「整库未就绪」，必须报 NotFoundStock，不能
  // 永远转「数据加载中」。全量 state 的页面（商品/管理面）仍是原来的 LoadingStock 分流。
  const storyViewScope = scopeForPath(location.pathname)?.kind === 'story'
  const notFoundTicker = rawTicker && !urlStory && (!stateEmpty || storyViewScope) ? rawTicker : null
  const loadingTicker = rawTicker && !urlStory && stateEmpty && !storyViewScope ? rawTicker : null

  // 列表路由走 `/api/view/lite`，选中股由下面的默认选中 effect
  // 以 `navigate(..., { replace: true })` 落到 stock 深链（Provider 随 scope 重挂到
  // `/api/view/story/:id`）。在「Lite 已水合、深链尚未落定」的一两帧里 `story` 仍是 null，
  // 不能画「选择一只股票查看概览」——那会被用户看成列表有股票、三四栏却是空白。
  // 这里只给**会自动选中的类别**（hk/ax/cn，以及非空 watch；`?home=1` 同档，内部选中
  // 由 homePick 补内容）画「正在载入所选股票…」；watch 空清单/非法 ticker 不在此列。
  const autoSelecting = hydrated && !rawTicker && category !== 'commodity' && !story
    && (category !== 'watch' || watchTickers.length > 0)

  // 列表内部选中：lite 只有元数据，target 的 events/forecast/record/analysis 由
  // `ensureStoryDetail` 走 `/api/view/story/:id` 补回（store 内已做 scope=lite 分支）。
  // 已带 events/forecast 的深链视图不重复请求。
  useEffect(() => {
    if (!hydrated || !story) return
    if ((story.events?.length ?? 0) > 0 || story.forecast !== undefined) return
    void ensureStoryDetail(story.id)
  }, [hydrated, story, ensureStoryDetail])

  // 切股重置预测 filter + 主区回概览（第三/四列联动状态；与 StoryPage 同口径）
  // 无效 ticker 时移动端回列表段（列表顶有「未找到」提示条）
  const hasInvalidTicker = Boolean(rawTicker && !story)
  useEffect(() => {
    setSelectedPredKey(null)
    setActivePane(hasInvalidTicker ? 'list' : 'overview')
  }, [story?.id, category, hasInvalidTicker])

  // 默认选中（原型说明：进 /terminal/hk 不再大面积空白； 升级
  // 有 screener 数据时按「全市场真实涨幅榜 ∩ 跟踪股」第一名选中，fallback 现逻辑）。
  // terminal-ux-review （「记住上次查看的股票」）：localStorage 有上次
  // 点选的 ticker 且仍存在于当前列表 → 优先恢复它（navigate replace 同步 URL，URL
  // 即状态不变）；否则按既有默认（screener 第一 / 列表第一）。
  // 仅当 URL 未带 ticker；watch 类无自选时不跳（保持空态引导）；watch 无 screener。
  //
  // ?home=1（站根 `/` 落地 / logo 点击回首页）：**URL 不落个股**
  // 「打开首页不要落到个股」——若本 effect 直接 return，第三/四列无 story，页面只剩外壳，
  // 实测 46 叶 vs 直连 126 叶）。现改为「选中但不 navigate」
  // 把选中结果写进 homePick 供内容派生，URL 保持 /terminal/hk。home 态取**服务端列表第一只**
  // （同步，不等 screener）：home 是确定的默认展示态，首屏不该被一次可选网络请求拖成外壳；
  // **刻意不恢复 lastStock**：上一只票原样留在列里会让 logo 点击看起来没反应（实测
  // 「点 logo 纹丝不动」的动机）。直连 /terminal/hk 的默认逻辑（screener 榜首 → 列表第一、
  // 恢复 lastStock）保持不变。
  useEffect(() => {
    if (!hydrated || rawTicker || category === 'commodity') return
    const inCat = stockStories.filter((s) => {
      const t = (s.tickers?.[0] ?? '').toUpperCase()
      if (category === 'watch') return watchTickers.includes(t)
      return stockCategoryOf(s.tickers?.[0]) === category
    })
    const tracked = new Set(inCat.map((s) => (s.tickers?.[0] ?? '').toUpperCase()))
    let alive = true
    const pick = (first: string | undefined) => {
      if (!alive || !first) return
      // 列表路由（含 ?home=1）一律走内部选中，不 navigate 到个股深链。
      // 终端视图化后深链会触发 Provider scope 重挂 + 目标视图请求；在 1920 实测
      // 与 lite 水合/快照批竞争时三/四栏会卡在骨架。内部选中保留 URL，由
      // `ensureStoryDetail` 用同源 `/api/view/story/:id` 补齐 target 的 events/forecast。
      setHomePick((prev) => (prev === first ? prev : first))
    }
    if (isHome) {
      pick(inCat[0]?.tickers?.[0])
      return () => { alive = false }
    }
    // 上次查看的股票恢复：仍在该类别列表内 → 立即选中（不等 screener，少一次网络等待）
    const lastStock = readLastStock()
    const lastInCat = lastStock && tracked.has(lastStock) ? lastStock : null
    // 默认选中优先全市场真实涨幅榜（EODHD screener，与 StockListPane 共享模块级缓存）
    // 里被跟踪的第一只；无 screener（港股无覆盖/失败）fallback 服务端顺序第一（现逻辑）。
    // watch/null 分类无 screener 语义，直接同步 fallback。
    if (category === 'watch' || category === null) {
      pick(lastInCat ?? inCat[0]?.tickers?.[0])
      return () => { alive = false }
    }
    if (lastInCat) {
      pick(lastInCat)
      return () => { alive = false }
    }
    // （终端视图化实测）：screener 是**可选**增强，不能把默认选中无限挂住——
    // 1280/1440 实测 screener 慢时 URL 停在 /terminal/hk、三/四栏只有骨架。
    // 1.5s 内拿到 screener 就按真实涨幅榜选；拿不到就回退服务端列表第一只。
    const fallback = inCat[0]?.tickers?.[0]
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true }, 1500)
    void fetchScreenerMovers(category).then((m) => {
      if (!alive || timedOut) return
      pick(m?.items.find((r) => tracked.has(r.ticker.toUpperCase()))?.ticker ?? fallback)
    }).catch(() => { if (alive && !timedOut) pick(fallback) })
    // 兜底不受 screener promise 影响：到点还没选就立即用列表第一只。
    const fallbackTimer = setTimeout(() => { if (alive) pick(fallback) }, 1500)
    return () => { alive = false; clearTimeout(timer); clearTimeout(fallbackTimer) }
  }, [hydrated, rawTicker, category, stockStories, watchTickers, navigate, searchParams, isHome])

  // 4A/4B 切股：点跨股 chip 或相关个股 → 同 tab 内跳那只股的 /terminal 视图（保留当前类别）。
  // 同时记住本次点选（terminal-ux-review，与列表行点击同款写入）
  const switchTicker = (sym: string) => {
    const t = sym.toUpperCase()
    if (!byTicker.has(t)) return
    rememberLastStock(t)
    const c = stockCategoryOf(t) ?? category
    navigate(`/terminal/${c}/stock/${t}`)
  }

  // 预测选中：四栏下只联动 filter；中宽/移动端下同时切主区到事件线
  const handleSelectPred = (k: string) => {
    setSelectedPredKey(k || null)
    if (k) setActivePane('events')
  }

  // 动态标签页标题（原型说明）：分类/个股 · Blue Line；卸载恢复站名。
  // 无中文名的票（title 即 ticker）只写 ticker 一次，不重复。
  // 商品列带品种名（多标签页下可区分「锑（SPOT-SB）· Blue Line」）。
  useEffect(() => {
    if (category === 'commodity') {
      const refParam = searchParams.get('ref') ?? ''
      const commodity = COMMODITY_REFS.find((c) => c.ref === refParam)
      document.title = commodity ? `${commodity.label}（${commodity.ref}）· Blue Line` : `${CATEGORY_LABELS[category]} · Blue Line`
      return () => { document.title = 'Blue Line' }
    }
    const name = story?.title.replace(/（[^（）]*）个股动态$/, '').replace(/个股动态$/, '').trim() ?? ''
    if (story && ticker) {
      document.title = name && name.toUpperCase() !== ticker ? `${name}（${ticker}）· Blue Line` : `${ticker} · Blue Line`
    } else if (category) {
      document.title = `${CATEGORY_LABELS[category]} · Blue Line`
    }
    return () => { document.title = 'Blue Line' }
  }, [category, story, ticker, searchParams])

  // 未识别类别（不存在的 path）→ 回 hk（早退必须排在全部 hooks 之后：rules-of-hooks）
  if (category === null) return <Navigate to="/terminal/hk" replace />

  // 设计（「/terminal 仍有全屏空白加载屏」）：水合前不再只渲一行
  // 「正在加载终端…」，而是渐进壳=真实顶栏 + 第一列大类 + 列表/概览/事件线三段骨架。
  // 这样即使 /api/view/lite 或全量 state 在拥塞时慢到数秒，用户第一眼也有页面结构
  // 与明确的加载位置（不是白屏）；数据到达后同一位置的 content 分支接管。
  if (!hydrated) {
    return (
      <div data-shell="terminal" className="flex h-[100dvh] w-full flex-col overflow-hidden bg-paper text-ink" data-terminal-loading="1">
        <h1 className="sr-only">Blue Line · 终端</h1>
        <TerminalHeader />
        <div className="flex min-h-0 flex-1" aria-busy="true" aria-label="终端加载中">
          <nav aria-label="大类" className="flex w-[100px] shrink-0 flex-col border-r border-rule bg-paper2/50">
            {(Object.keys(CATEGORY_LABELS) as TerminalCategory[]).map((c) => (
              <div
                key={c}
                className={cn(
                  'flex flex-col gap-0.5 border-b border-rule px-1.5 py-2.5 text-center text-[11px] leading-4',
                  category === c ? 'bg-paper font-semibold text-brass' : 'text-ink2',
                )}
              >
                <span>{CATEGORY_LABELS[c]}</span>
                <span className="tabular-nums text-ink2/70">—</span>
              </div>
            ))}
          </nav>
          <section className="flex w-[220px] shrink-0 flex-col items-center justify-center border-r border-rule bg-paper px-3 text-center">
            <p className="text-[12px] text-ink2">正在加载列表…</p>
            <p className="mt-1 text-[11px] leading-4 text-ink2">分类与搜索随后可用</p>
          </section>
          <section className="hidden w-[460px] shrink-0 flex-col items-center justify-center border-r border-rule bg-paper px-6 text-center min-[1024px]:flex">
            <p className="text-[14px] font-semibold text-ink2">正在加载概览…</p>
            <p className="mt-1.5 text-[12px] text-ink2">价格走势、预测与基本面随后显示</p>
          </section>
          <section className="flex min-w-0 flex-1 items-center justify-center bg-paper px-6 text-center">
            <p className="text-[14px] font-semibold text-ink2">正在加载事件线…</p>
            <p className="mt-1.5 text-[12px] text-ink2">选中个股后，依据动态按时间排开</p>
          </section>
        </div>
      </div>
    )
  }

  const isCommodity = category === 'commodity'
  // 页面就绪锚点（check-page-api 用）：四栏内容已可渲染才置位——列表路由在默认选中
  // 导航到 stock 深链、目标视图水合后才算就绪，避免把「Lite 列表已到、三四栏还空」
  // 误判成 ready。watch 空清单/直链未找到属于确定的终态，也算就绪。
  // lite 列表的场景（`/terminal/hk` 自动选中、`?home=1` 内部选中）在目标 story 的
  // forecast/events 按需补回之前只有元数据——不能算 ready。深链 story 视图的 target
  // 天生带这两段；无事件且无预测的合法空态用 eventTotal===0 判。
  const storyContentReady = Boolean(story && ticker && (
    (story.events?.length ?? 0) > 0
    || story.forecast !== undefined
    || (story.eventTotal ?? 0) === 0
  ))
  const terminalReady = Boolean(
    isCommodity
    || storyContentReady
    || loadingTicker
    || notFoundTicker
    || (category === 'watch' && watchTickers.length === 0),
  )

  return (
    // h-[100dvh] 而非 h-screen：iOS Safari 上 100vh 大于可视区
    // 底部 tab 会被工具栏遮挡；dvh 跟随真实可视高度。
    <div
      data-shell="terminal"
      className="flex h-[100dvh] w-full flex-col overflow-hidden bg-paper text-ink"
      data-terminal-ready={terminalReady ? '1' : undefined}
    >
      {/* 顶栏：TerminalHeader 单一实现——logo/三入口/披露 +
 HeaderActions + TopNav（关注/市场/地图），与 /forecast//about 同源。
 用户：移除「事件详情」（最近一条）全局入口——选中股的事件
 从第四列事件线进事件详情（EventsPane 自带 ?back 返回），顶栏全局入口无用。 */}
      <h1 className="sr-only">Blue Line · 终端</h1>
      <TerminalHeader />
      {/* 首次访问引导：`/` 落地即终端，新访客第一眼缺一句「这是什么站」
 ——每 session 一次、可关闭，占自身一行不遮内容（见 FirstVisitGuide 注释）。 */}
      <FirstVisitGuide />
      {/* 虚拟盘成绩条（B：TopNav 之下内容区之上，独立单行 ≤36px；
 移动端 <1024 为方案 收合态 28px tap 展开；端点不可达整条不渲染）
 bar 随终端市场 tab 切换（港股/A股/ASX → 对应市场 A 主盘）；
 商品/自选无单一市场映射 → 回落 hk（维持既有行为，后端默认 hk 兼容）。 */}
      <VirtualPortfolioBar market={category === 'cn' ? 'cn' : category === 'ax' ? 'ax' : 'hk'} />

      {/* ≥1280：桌面四栏（100 / 220 / 460 / 剩余）。按需渲染：tier='wide' 才挂载
 （断点同款语义；1280 视口第四列仍有 500px，可用）。 */}
      {tier === 'wide' && (
      <div className="flex min-h-0 flex-1">
        <CategoryRail category={category} stories={stockStories} watchTickers={watchTickers} byTicker={byTicker} />
        {isCommodity ? (
          <CommodityPane
            stories={commodityStories}
            freshIds={freshEventIds}
            selectedPredKey={selectedPredKey}
            onSelectPred={handleSelectPred}
            onTickerClick={switchTicker}
          />
        ) : (
          <>
            <StockListPane
              stories={stockStories}
              watchTickers={watchTickers}
              category={category as 'hk' | 'ax' | 'cn' | 'watch'}
              selectedTicker={ticker ?? undefined}
            />
            {story && ticker ? (
              <>
                <div className="min-h-0 w-[460px] shrink-0 border-r border-rule bg-paper">
                  <OverviewPane
                    key={story.id}
                    story={story}
                    stories={stockStories}
                    selectedPredKey={selectedPredKey}
                    onSelectPred={handleSelectPred}
                    onPickTicker={switchTicker}
                  />
                </div>
                <EventsPane
                  key={`ev-${story.id}`}
                  story={story}
                  freshIds={freshEventIds}
                  selectedPredKey={selectedPredKey}
                  onSelectPred={handleSelectPred}
                  onTickerClick={switchTicker}
                />
              </>
            ) : loadingTicker || notFoundTicker ? (
              /* 直链 ticker 解析不到：整库为空 → 数据未就绪（可重试）；库已加载 → 真「未找到」 */
              <>
                <section className="flex w-[460px] shrink-0 items-center justify-center border-r border-rule bg-paper">
                  {loadingTicker ? (
                    <LoadingStock ticker={loadingTicker} category={category} onRetry={() => void refreshState()} />
                  ) : (
                    <NotFoundStock ticker={notFoundTicker!} category={category} />
                  )}
                </section>
                <section className="flex min-w-0 flex-1 items-center justify-center bg-paper">
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">事件线将在这里显示</p>
                    <p className="mt-1.5 text-[12px] text-ink2">选中个股后，依据动态按时间排开</p>
                  </div>
                </section>
              </>
            ) : autoSelecting ? (
              /* Lite 列表已水合、默认选中的深链尚未落定：别画「未选个股」空白 */
              <>
                <section className="flex w-[460px] shrink-0 items-center justify-center border-r border-rule bg-paper">
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">正在载入所选股票…</p>
                    <p className="mt-1.5 text-[12px] text-ink2">列表已就绪，概览与预测随后显示</p>
                  </div>
                </section>
                <section className="flex min-w-0 flex-1 items-center justify-center bg-paper">
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">正在载入事件线…</p>
                    <p className="mt-1.5 text-[12px] text-ink2">选中个股后，依据动态按时间排开</p>
                  </div>
                </section>
              </>
            ) : (
              /* 空态：未选个股（watch 无自选等）→ 第三/四列占位（白话提示） */
              <>
                <section className="flex w-[460px] shrink-0 items-center justify-center border-r border-rule bg-paper">
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">选择一只股票查看概览</p>
                    <p className="mt-1.5 text-[12px] text-ink2">行情头、历史收盘走势与基本面都会显示在这里</p>
                  </div>
                </section>
                <section className="flex min-w-0 flex-1 items-center justify-center bg-paper">
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">事件线将在这里显示</p>
                    <p className="mt-1.5 text-[12px] text-ink2">选中个股后，依据动态按时间排开</p>
                  </div>
                </section>
              </>
            )}
          </>
        )}
      </div>
      )}

      {/* 1024-1279：三栏 rail/列表/主区，主区概览↔事件线 tab 切换（点预测自动切事件线）。
 按需渲染：tier='mid' 才挂载。 */}
      {tier === 'mid' && (
      <div className="flex min-h-0 flex-1">
        <CategoryRail category={category} stories={stockStories} watchTickers={watchTickers} byTicker={byTicker} />
        {isCommodity ? (
          <CommodityPane
            stories={commodityStories}
            freshIds={freshEventIds}
            selectedPredKey={selectedPredKey}
            onSelectPred={handleSelectPred}
            onTickerClick={switchTicker}
            tabs
          />
        ) : (
          <>
            <StockListPane
              stories={stockStories}
              watchTickers={watchTickers}
              category={category as 'hk' | 'ax' | 'cn' | 'watch'}
              selectedTicker={ticker ?? undefined}
            />
            {story && ticker ? (
              <div className="flex min-h-0 flex-1 flex-col border-r border-rule bg-paper">
                <div className="flex shrink-0 items-center gap-1 border-b border-rule px-2 py-1.5" role="tablist" aria-label="主区切换">
                  {(['overview', 'events'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      role="tab"
                      aria-selected={activePane === p}
                      onClick={() => setActivePane(p)}
                      className={cn(
                        'rounded-none border px-2.5 py-1 text-[11px] transition',
                        activePane === p ? 'border-brass font-semibold text-brass' : 'border-transparent text-ink2 hover:text-ink',
                      )}
                    >
                      {p === 'overview' ? '概览' : '事件线'}
                    </button>
                  ))}
                </div>
                {activePane === 'overview' ? (
                  <OverviewPane
                    key={story.id}
                    story={story}
                    stories={stockStories}
                    selectedPredKey={selectedPredKey}
                    onSelectPred={handleSelectPred}
                    onPickTicker={switchTicker}
                  />
                ) : (
                  <EventsPane
                    key={`ev-${story.id}`}
                    story={story}
                    freshIds={freshEventIds}
                    selectedPredKey={selectedPredKey}
                    onSelectPred={handleSelectPred}
                    onTickerClick={switchTicker}
                  />
                )}
              </div>
            ) : (
              <section className="flex min-w-0 flex-1 items-center justify-center bg-paper">
                {loadingTicker ? (
                  <LoadingStock ticker={loadingTicker} category={category} onRetry={() => void refreshState()} />
                ) : notFoundTicker ? (
                  <NotFoundStock ticker={notFoundTicker} category={category} />
                ) : autoSelecting ? (
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">正在载入所选股票…</p>
                    <p className="mt-1.5 text-[12px] text-ink2">列表已就绪，概览与事件线随后显示</p>
                  </div>
                ) : (
                  <div className="px-6 text-center">
                    <p className="text-[14px] font-semibold text-ink2">选择一只股票查看概览</p>
                    <p className="mt-1.5 text-[12px] text-ink2">行情头、历史收盘走势与事件线都会显示在这里</p>
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
      )}

      {/* <1024：移动端单栏——列表→概览→事件线三段切换，底部 tab 导航。
 按需渲染：tier='narrow' 才挂载。 */}
      {tier === 'narrow' && (
      <MobileTerminal
        category={category}
        stockStories={stockStories}
        commodityStories={commodityStories}
        watchTickers={watchTickers}
        story={story}
        ticker={ticker}
        notFoundTicker={notFoundTicker}
        loadingTicker={loadingTicker}
        freshIds={freshEventIds}
        selectedPredKey={selectedPredKey}
        activePane={activePane}
        setActivePane={setActivePane}
        onSelectPred={handleSelectPred}
        switchTicker={switchTicker}
        navigate={navigate}
      />
      )}
    </div>
  )
}

/** 移动端单栏：顶栏精简 + 底部三段 tab（列表/概览/事件线），
 * 支持搜索（列表段自带）与自选（概览头部/列表行 ＋）。三段各自占满、互不并排。 */
function MobileTerminal(props: {
  category: TerminalCategory
  stockStories: Story[]
  commodityStories: Story[]
  watchTickers: string[]
  story: Story | null
  ticker: string | null
  notFoundTicker: string | null
  /** 整库为空（数据未就绪）时的直链 ticker——与 notFoundTicker 互斥 */
  loadingTicker: string | null
  freshIds: Set<string>
  selectedPredKey: string | null
  activePane: 'list' | 'overview' | 'events'
  setActivePane: (p: 'list' | 'overview' | 'events') => void
  onSelectPred: (k: string) => void
  switchTicker: (sym: string) => void
  navigate: (to: string) => void
}) {
  const {
    category, stockStories, commodityStories, watchTickers, story, ticker,
    notFoundTicker, loadingTicker, freshIds, selectedPredKey, activePane, setActivePane, onSelectPred, switchTicker,
    navigate,
  } = props
  const isCommodity = category === 'commodity'
  // 无选中股时强制回列表段（watch 空态/非法 ticker）
  const hasStock = Boolean(story && ticker)
  // 数据未就绪提示条的重试：直接用 store 的 refreshState
  const { refreshState } = useNews()

  const tabDefs = [
    { id: 'list' as const, label: '列表' },
    { id: 'overview' as const, label: '概览', disabled: !hasStock },
    { id: 'events' as const, label: '事件线', disabled: !hasStock },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 移动端顶行：分类横向滚条（第一列大类 → 第二列选中态）+ 自选快捷 */}
      <nav aria-label="大类（移动端）" className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-rule bg-paper2/50 px-2 py-1.5">
        {(['hk', 'ax', 'cn', 'commodity', 'watch'] as const).map((c) => (
          <button
            key={c}
            type="button"
            aria-current={category === c ? 'page' : undefined}
            onClick={() => navigate(`/terminal/${c}`)}
            className={cn(
              'shrink-0 rounded-none border px-2.5 py-1 text-[11px] transition',
              category === c ? 'border-brass font-semibold text-brass' : 'border-rule text-ink2 hover:border-ink2 hover:text-ink',
            )}
          >
            {CATEGORY_LABELS[c]}
          </button>
        ))}
      </nav>

      {/* 无效 ticker 提示条：常驻列表段上方，URL 保持原样 + 明说未找到。
 商品类无 /stock/ 语义，不显示（桌面分支同口径只挂在个股类）。 */}
      {loadingTicker && !isCommodity && (
        <div className="flex shrink-0 items-center gap-2 border-b border-rule bg-paper2/50 px-3 py-2 text-[12px] text-ink2">
          <span className="min-w-0 truncate">{loadingTicker} 数据加载中…</span>
          <button type="button" onClick={() => void refreshState()} className="ml-auto shrink-0 font-semibold text-blue hover:underline">
            重试
          </button>
          <Link to={`/terminal/${category}`} className="shrink-0 font-semibold text-blue hover:underline">
            返回列表
          </Link>
        </div>
      )}
      {notFoundTicker && !isCommodity && (
        <div className="flex shrink-0 items-center gap-2 border-b border-rule bg-paper2/50 px-3 py-2 text-[12px] text-ink2">
          <span className="min-w-0 truncate">未找到该股票 {notFoundTicker}</span>
          <Link to={`/terminal/${category}`} className="ml-auto shrink-0 font-semibold text-blue hover:underline">
            返回列表
          </Link>
        </div>
      )}

      {/* 内容段：只显示当前段（列表/概览/事件线互斥）；商品段由 CommodityPane 自管三段。
hidden 切换改条件渲染（与 mid 档 tab 同款）——隐藏实例此前
 照样挂载、照样轮询（实测 375px 三 pane 同挂）。切段会重挂当前段：Pane 内部
 展开态重置、列表搜索词清空（数据都有模块级缓存，不重复拉取——与档位切换重挂同口径）。
 （滚动链）：本层 + 各 pane 包装改为 flex-col，
 pane 根部 min-h-0 flex-1 overflow-y-auto 的「受限内部滚动」链条才成立——修复前
 h-full 非 flex 链条断裂，内容撑高被外层 overflow-hidden 裁掉、底部约 8 条
 事件落在页签栏之下不可滚达（加 padding 是治标，滚动链没恢复前 padding 无意义）。 */}
      <div className="flex min-h-0 flex-1 flex-col">
        {isCommodity ? (
          <div className="flex h-full flex-col">
            <CommodityPane
              stories={commodityStories}
              freshIds={freshIds}
              selectedPredKey={selectedPredKey}
              onSelectPred={onSelectPred}
              onTickerClick={switchTicker}
              mobile
            />
          </div>
        ) : (
          <>
            {activePane === 'list' && (
              <div className="flex h-full flex-col">
                <StockListPane
                  stories={stockStories}
                  watchTickers={watchTickers}
                  category={category as 'hk' | 'ax' | 'cn' | 'watch'}
                  selectedTicker={ticker ?? undefined}
                  mobile
                />
              </div>
            )}
            {story && ticker && activePane === 'overview' && (
              <div className="flex h-full flex-col">
                <OverviewPane
                  key={story.id}
                  story={story}
                  stories={stockStories}
                  selectedPredKey={selectedPredKey}
                  onSelectPred={onSelectPred}
                  onPickTicker={switchTicker}
                />
              </div>
            )}
            {story && ticker && activePane === 'events' && (
              <div className="flex h-full flex-col">
                <EventsPane
                  key={`ev-${story.id}`}
                  story={story}
                  freshIds={freshIds}
                  selectedPredKey={selectedPredKey}
                  onSelectPred={onSelectPred}
                  onTickerClick={switchTicker}
                />
              </div>
            )}
            {!hasStock && activePane !== 'list' && (
              <div className="flex h-full items-center justify-center px-6 text-center">
                {!notFoundTicker && !loadingTicker && (category !== 'watch' || watchTickers.length > 0) ? (
                  <p className="text-[13px] text-ink2">正在载入所选股票…概览与事件线随后显示。</p>
                ) : (
                  <p className="text-[13px] text-ink2">先在「列表」段选一只股票，概览与事件线会显示在这里。</p>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* 底部三段 tab（非商品类别；商品由 CommodityPane 自带） */}
      {!isCommodity && (
        <nav aria-label="栏目切换（移动端）" className="flex shrink-0 border-t border-rule bg-paper">
          {tabDefs.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={t.disabled}
              aria-current={activePane === t.id ? 'page' : undefined}
              onClick={() => { if (!t.disabled) setActivePane(t.id) }}
              className={cn(
                'flex-1 border-r border-rule px-2 py-2.5 text-center text-[12px] transition last:border-r-0',
                activePane === t.id ? 'bg-paper2 font-semibold text-ink' : 'text-ink2 hover:text-ink',
                t.disabled && 'cursor-not-allowed opacity-50',
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>
      )}
    </div>
  )
}

// 兼容别名：/stock/:id → 反查 ticker → 规范 /terminal/<cat>/stock/<TICKER>（原个股页 /story/:id 不动）
export function StockAliasRedirect() {
  const { id } = useParams()
  const { stories, hydrated } = useNews()
  // 竞态：/api/state 尚未 hydrate 时 stories 为空，此时若直接落 /terminal/hk
  // 会把有效别名误重定向——先渲染加载占位等 state 就绪再判。
  if (!hydrated) {
    return (
      <div className="flex h-[100dvh] items-center justify-center bg-paper text-ink2">
        正在加载…
      </div>
    )
  }
  const story = stories.find((s) => storyKindOf(s) === 'stock' && s.id === id)
  const ticker = story?.tickers?.[0]
  if (!ticker) return <Navigate to="/terminal/hk" replace />
  const c = stockCategoryOf(ticker) ?? 'hk'
  return <Navigate to={`/terminal/${c}/stock/${ticker}`} replace />
}
