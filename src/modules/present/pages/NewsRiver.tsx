import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChannelTag, DensityStrip, EmptyState, LedgerRow, UrgencyTicks } from '../components/ledger/primitives'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import GlobalTools from '@/modules/present/components/GlobalTools'
import { getSource, tagLabel } from '@/data/mockData'
import { fmtDateTimeCN } from '@/modules/present/lib/dates'

/**
 * `/news` 叙事流水 —— **设计系统样板页**（T-A 模板）。
 *
 * 依据：`` 模板 T-A / 原语 –P3·P9·P10。
 * 本页示范三件事（后续页面照此）：
 * ① **只用原语组合**：不直接写列表单元的布局细节；
 * ② **口径在 DOM 里**（`data-block="chart-provenance"`）：数据来源/窗口/口径/免责齐备；
 * ③ **零外部图片**（合规：不热链媒体图）——thumb 位是重要程度刻度，不是配图。
 * 数据源：`GET /api/feed?window=72h&limit=30`（实测 25KB）；**不引用 store、不拉 /api/state**（见 src/news-main.tsx）。 */

type FeedEvent = { id: string; date: string; title: string; summary?: string; major?: boolean; sourceIds?: string[]; tags?: string[] }
type FeedAnchor = { storyId: string; title: string; kind?: string; urgency?: number; category?: string; tickers?: string[]; url?: string }
type FeedItem = { event: FeedEvent; anchors?: FeedAnchor[]; breaking?: boolean }
type FeedPayload = { window?: { since?: string; until?: string }; total?: number; nextCursor?: string | null; generatedAt?: string; items?: FeedItem[] }

/** 窗口：macro = 7 天（政策/供给类事件频率远低于行情，72h 会显得空）；
 * full（回滚态）= 原 72h。窗口只影响 `/api/feed` 查询与文案，不改渲染结构。 */
const WINDOW = MACRO_MODE ? '7d' : '72h'
const WINDOW_CN = WINDOW === '7d' ? '7 天' : WINDOW === '72h' ? '72 小时' : WINDOW
const PAGE = 30
const CATEGORY_CN: Record<string, string> = { hk: '港股', ax: 'A股', cn: '中国', commodity: '商品', macro: '宏观', index: '指数', stock: '个股' }
const CATEGORY_EN: Record<string, string> = { hk: 'HK', ax: 'A-share', cn: 'China', commodity: 'Commodities', macro: 'Macro', index: 'Indices', stock: 'Single name' }

/** 栏目归一：`/api/feed` 的 `anchor.category` 只覆盖四类个股（`server/v2-api.mjs:38-44` 的
 * `categoryOfStory` 对 `IDX-*`/`MACRO-*` 返回 null），实测 572 条里 38 条（6.6%）因此被兜成「综合」，
 * 而被误标的恰是人民币中间价、美债、美股指数这类**最该有栏目**的内容。
 * 这里按 **storyId 前缀**补判（前缀语义见 CLAUDE文档 的专题 ID 体系），不看服务端改动。 */
const catOf = (a?: FeedAnchor): string => {
  const id = a?.storyId ?? ''
  if (a?.category && CATEGORY_CN[a.category]) return a.category
  if (id.startsWith('IDX-')) return 'index'
  if (id.startsWith('MACRO-')) return 'macro'
  if (id.startsWith('commodity-SPOT-')) return 'commodity'
  // ⚠ 顺序要紧：`stock-spot-*`（现货实体专题）也以 `stock-` 开头，必须先判（复核线索 4）。
  if (id.startsWith('stock-spot-')) return 'commodity'
  if (id.startsWith('stock-')) return 'stock'
  return ''
}

// ── 宏观垂直筛选（macro， 宏观切换）─────────────────────────────────
// 依据 ``
// 撤掉 hk/ax/cn/commodity 的交易所分类，改为**宏观垂直**「政策 / 矿产 / 地缘 / 能源 / 贸易 / 其他」。
// 判据优先用 feed item 的 `event.tags`（`server/taxonomy.mjs` 的点路径标签）；
// **没有 tags 时**用本页既有 anchor 映射 `catOf` 兜底（commodity→矿产、macro/index→政策、其余→其他）。
// 只做分类筛选；**不做重要性排序**（major/urgency 排序是，本次不加）。
type MacroVertical = 'policy' | 'minerals' | 'geopolitics' | 'energy' | 'trade' | 'other'
const MACRO_VERTICALS: { id: MacroVertical; zh: string }[] = [
  { id: 'policy', zh: '政策' },
  { id: 'minerals', zh: '矿产' },
  { id: 'geopolitics', zh: '地缘' },
  { id: 'energy', zh: '能源' },
  { id: 'trade', zh: '贸易' },
  { id: 'other', zh: '其他' },
]
const MACRO_VERTICAL_ZH = Object.fromEntries(MACRO_VERTICALS.map((v) => [v.id, v.zh])) as Record<MacroVertical, string>
/** 每个垂直认的标签根（按此顺序定优先级：一条事件命中多个垂直时取靠前者）。 */
const VERTICAL_TAG_ROOTS: Record<Exclude<MacroVertical, 'other'>, string[]> = {
  policy: ['politics', 'finance.macro', 'finance.banking', 'finance', 'scope.macro'],
  minerals: ['markets.resources', 'manufacturing.supply-chain', 'agriculture.commodities'],
  geopolitics: ['security', 'diplomacy', 'middle-east', 'europe', 'humanitarian'],
  energy: ['energy', 'fuels'],
  trade: ['trade', 'shipping', 'aviation'],
}
const verticalOfTags = (tags: string[]): MacroVertical | null => {
  for (const v of MACRO_VERTICALS) {
    if (v.id === 'other') continue
    const roots = VERTICAL_TAG_ROOTS[v.id]
    if (tags.some((t) => roots.some((r) => t === r || t.startsWith(`${r}.`)))) return v.id
  }
  return null
}
const verticalOf = (it: FeedItem): MacroVertical => {
  const byTag = verticalOfTags(it.event.tags ?? [])
  if (byTag) return byTag
  // 无 tags 兜底：沿用既有 anchor 分类（catOf），不新造一套映射
  const cat = catOf(it.anchors?.[0])
  if (cat === 'commodity') return 'minerals'
  if (cat === 'macro' || cat === 'index') return 'policy'
  return 'other'
}

/** 数据日历（除净/财报/股东会/派息）识别：这些条目是“日程”，不是突发快讯。
 * 时间倒序会把它们顶到首屏（评估点名）；现在排序时压到最后，版面不变。 */
const CALENDAR_RE = /(财报日|业绩会|业绩发布|业绩说明|除净|除息|派息|股息|分红|股东会|股东大会|投资者日|投资者更新|网络研讨会|财报电话会|电话会|年度业绩|中期业绩|季度更新|运营更新)/
const isCalendarEvent = (it: FeedItem) => CALENDAR_RE.test(it.event.title ?? '')
const priorityOf = (it: FeedItem) => (it.breaking ? 3 : it.event.major ? 2 : isCalendarEvent(it) ? 0 : 1)
const byPriority = (a: FeedItem, b: FeedItem) =>
  priorityOf(b) - priorityOf(a) || String(b.event.date).localeCompare(String(a.event.date))

const pad = (n: number) => String(n).padStart(2, '0')
const dayKey = (iso: string) => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const clock = (iso: string) => {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
type Seed = { items?: FeedItem[]; total?: number; generatedAt?: string; cursor?: string | null }

/**
 * 读**产物内嵌的首屏数据**（`#root` 的 `data-seed` 属性， 产物兜底）。
 *
 * 为什么用属性而不是内联 `<script>`：判据 `DS-P4` 要求产物零内联脚本/样式（CSP Enforce 前置），
 * 内联 JSON script 会把它判红。
 *
 * 它一次解决三个已实测的问题：
 * ① **空窗**：预渲染产物本来有 30 条，但 `createRoot` 会把整树抹掉重画（DOM 时间线实测
 * `t=2ms 30 → t=60ms 0 → t=168ms 30`；feed 回包慢时空白 3.17s）⇒ 有 seed 时首帧直接可用；
 * ② **不 hydration**：初始 render 与产物一致 ⇒ 可用 `hydrateRoot`，不再整树重建；
 * ③ **数据面故障归零**：拦掉 `/api/feed` 时终态 `clusters=0` ⇒ 有 seed 时静态条目仍在（改显示"静态快照"）。 */
function readSeed(): Seed | null {
  try {
    const raw = document.getElementById('root')?.getAttribute('data-seed')
    return raw ? (JSON.parse(raw) as Seed) : null
  } catch {
    return null
  }
}
const SEED: Seed | null = typeof document === 'undefined' ? null : readSeed()
const SEEDED = Boolean(SEED?.items?.length)

export default function NewsRiver() {
  const [items, setItems] = useState<FeedItem[]>(SEED?.items ?? [])
  const [meta, setMeta] = useState<{ total?: number; generatedAt?: string }>({ total: SEED?.total, generatedAt: SEED?.generatedAt })
  const [cursor, setCursor] = useState<string | null>(SEED?.cursor ?? null)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>(SEEDED ? 'ready' : 'loading')
  /** 数据面读不到、但静态快照仍在 ⇒ 不抹掉内容，只加一条说明（诚实且不空屏） */
  const [stale, setStale] = useState(false)
  const [more, setMore] = useState<'idle' | 'loading' | 'error'>('idle')
  const [reloadKey, setReloadKey] = useState(0)
  /** 宏观垂直筛选：'all' = 不筛（全站快讯默认视图，与现状一致）。 */
  const [vertical, setVertical] = useState<'all' | MacroVertical>('all')

  const load = useCallback(async (next?: string | null) => {
    const url = `/api/feed?window=${WINDOW}&limit=${PAGE}${next ? `&cursor=${encodeURIComponent(next)}` : ''}`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as FeedPayload
  }, [])

  useEffect(() => {
    let alive = true
    load()
      .then((d) => {
        if (!alive) return
        setItems(d.items ?? [])
        setMeta({ total: d.total, generatedAt: d.generatedAt })
        setCursor(d.nextCursor ?? null)
        setState('ready')
        setStale(false)
        // 把首屏数据写回 `#root` 的 data-seed：预渲染快照因此自带"可兜底的首屏"。
        // 只在**还没有 seed** 时写（产物取值一次；后续翻页不再改属性，避免 DOM 膨胀）。
        try {
          const el = document.getElementById('root')
          if (el && !el.getAttribute('data-seed')) {
            el.setAttribute('data-seed', JSON.stringify({ items: d.items ?? [], total: d.total, generatedAt: d.generatedAt, cursor: d.nextCursor ?? null }))
          }
        } catch {
          /* 属性写入失败不影响渲染（只是少了兜底） */
        }
      })
      .catch(() => {
        if (!alive) return
        // 有静态快照 ⇒ 保留内容 + 标明是快照；没有 ⇒ 才落到可重试的错误态。
        if (SEEDED) setStale(true)
        else setState('error')
      })
    return () => {
      alive = false
    }
  }, [load, reloadKey])

  const onMore = async () => {
    if (!cursor) return
    setMore('loading')
    try {
      const d = await load(cursor)
      setItems((prev) => [...prev, ...(d.items ?? [])])
      setCursor(d.nextCursor ?? null)
      setMore('idle')
    } catch {
      setMore('error')
    }
  }

  // 快讯/主线置顶、数据日历置后；日历仍可见，只是不再霸占首屏。
  const orderedItems = useMemo(() => [...items].sort(byPriority), [items])
  // macro：先按宏观垂直筛，再交给渲染与计数（计数与列表同源，避免「日历 N 条」与实际行数不符）。
  const visibleItems = useMemo(
    () => (vertical === 'all' ? orderedItems : orderedItems.filter((it) => verticalOf(it) === vertical)),
    [orderedItems, vertical],
  )
  const calendarCount = useMemo(() => visibleItems.filter(isCalendarEvent).length, [visibleItems])
  const days = useMemo(() => {
    const now = Date.now()
    const todayKey = dayKey(new Date(now).toISOString())
    const yKey = dayKey(new Date(now - 86400000).toISOString())
    const counts = new Map<string, number>()
    for (const it of orderedItems) counts.set(dayKey(it.event.date), (counts.get(dayKey(it.event.date)) ?? 0) + 1)
    const keys: string[] = []
    for (let i = 6; i >= 0; i--) keys.push(dayKey(new Date(now - i * 86400000).toISOString()))
    return { keys, counts, peak: Math.max(1, ...keys.map((k) => counts.get(k) ?? 0)), todayKey, yKey }
  }, [orderedItems])

  return (
    <div className="news-shell min-h-screen bg-paper text-ink">
      <header className="border-b-2 border-ink">
        {/* / DS-：报头 165→135px（30）；配合 main 顶距 -8、筛选条间距 -4，
 1280×800 首条 top 213→171、第 6 条 top 763→721（露出的部分 37→79px，判据转绿并留余量）。
 改动只有版式：不删导航/全局工具/日期分布，也不动列表与筛选逻辑。 */}
        <div className="mx-auto max-w-5xl px-4 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <a href="/" className="bl-wordmark min-h-11">Blue Line</a>
              <h1 className="font-serif text-[26px] font-bold leading-[1.35]">快讯</h1>
            </div>
            {/* 独立薄壳也保留同一组全局操作；搜索命中后整页跳入 App。 */}
            <GlobalTools documentNavigation />
          </div>
          {/* 本页是独立入口，导航保持整页跳转；位置、尺寸和当前页态与 TopNav 对齐。 */}
          <nav aria-label="主导航" className="-mx-4 mt-2 flex items-center overflow-x-auto border-t border-rule">
            {MACRO_MODE ? (
              <>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/">专题</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/today">今日</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/forecast">预测记录</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule bg-ink px-4 py-2 text-sm font-semibold text-paper" aria-current="page" href="/news">快讯</a>
              </>
            ) : (
              <>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/">专题</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/today">今日</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/watchlist">我的</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/forecast">预测记录</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink" href="/markets">市场</a>
                <a className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule bg-ink px-4 py-2 text-sm font-semibold text-paper" aria-current="page" href="/news">快讯</a>
              </>
            )}
          </nav>
          {/* 命名收敛（+ 用词实测）：中文金融站对"按时间的消息流"只用
 电报/快讯/7×24/直播/动态/最新/要闻（财联社电报、金十快讯、华尔街见闻 7×24、财新 Latest…），
 **无一家用"流水/账目"**（那是本站自造词）⇒ 统一为「快讯」，自造词「事件账目流水」删除。
 本页是**快照**（每 6 小时重建），故不用"电报/7×24/直播"这类过度承诺时效的词。 */}
          {/* 口径行（T-A 报头第三要素）+ 密度条折叠入口。
 / DS-：原先「口径行」与「查看已读条目按天分布」各占一行
 （20 + 22px），且后者在所有视口默认收起；现合并为**同一个**默认收起的
 <details>——摘要 = 口径行（事件数/数据截至 + 「按天分布」入口），展开 = 七日密度条。
 ⇒ 报头省 22px（165→143，再叠 py-3→py-2 见上 = 135），密度条不删、不藏，
 仍在报头内并可展开（延续 「非交互图表不占首屏」的既有口径）。 */}
          <p className="mt-1 text-[13px] leading-5 tabular-nums text-ink2">
            近 {WINDOW_CN}
            {(meta.total ?? items.length) > 0 ? ` · ${meta.total ?? items.length} 条快讯` : ''}
            {meta.generatedAt ? ` · 更新于 ${fmtDateTimeCN(meta.generatedAt)}` : ''}
          </p>
          <details className="mt-0.5">
            <summary
              className="inline-flex min-h-11 cursor-pointer items-center text-[13px] leading-5 text-ink2 underline decoration-dotted underline-offset-2 sm:min-h-6"
              title="展开或收起当前已加载快讯的按天分布（示意，非筛选器）"
            >
              按天分布
            </summary>
            <DensityStrip keys={days.keys} counts={days.counts} peak={days.peak} labelOf={(k) => (k === days.todayKey ? '今天' : k === days.yKey ? '昨天' : k.slice(5))} />
          </details>
        </div>
      </header>

      {/* / DS-：main 顶部内边距 16→8（8px），列表更早进入首屏；底部留白不变。 */}
      <main className="mx-auto max-w-5xl px-4 pt-2 pb-4">
        {state === 'loading' && (
          <section data-empty="loading" aria-label="快讯加载中" aria-busy="true" className="py-2">
            <p role="status" className="mb-3 text-[13px] leading-5 text-ink2">正在加载近 {WINDOW_CN}快讯…</p>
            <ol aria-hidden className="space-y-3">
              {[0, 1, 2].map((row) => (
                <li key={row} className="space-y-2 border-b border-rule pb-4">
                  <span className="block h-5 w-4/5 animate-pulse bg-paper2 motion-reduce:animate-none" />
                  <span className="block h-4 w-full animate-pulse bg-paper2 motion-reduce:animate-none" />
                  <span className="block h-3 w-2/5 animate-pulse bg-paper2 motion-reduce:animate-none" />
                </li>
              ))}
            </ol>
          </section>
        )}
        {state === 'error' && (
          <EmptyState
            tone="error"
            hint="网络或服务暂时不可用，这不是“没有新闻”。"
            action={(
              <button
                type="button"
                onClick={() => { setState('loading'); setReloadKey((key) => key + 1) }}
                className="min-h-11 rounded-none border border-ink px-4 py-2 text-[12px] font-semibold text-ink hover:bg-paper2"
              >
                重新加载
              </button>
            )}
          />
        )}
        {state === 'ready' && items.length === 0 && (
          <EmptyState tone="empty" hint={`近 ${WINDOW_CN}内暂未收录快讯，稍后刷新再看看。`} />
        )}
        {/* 数据面故障但产物快照仍在：不抹内容，只如实标注，并允许手动重试。 */}
        {stale && (
          <div data-empty="stale" className="mb-2 flex flex-wrap items-center gap-2 border border-rule bg-paper2 px-3 py-2 text-[12px] leading-5 text-ink2">
            <p className="min-w-0 flex-1">
              快讯暂时无法更新——以下为本页静态快照
              {meta.generatedAt ? `（更新于 ${fmtDateTimeCN(meta.generatedAt)}）` : ''}。
            </p>
            <button type="button" onClick={() => setReloadKey((key) => key + 1)} className="min-h-11 border border-rule px-3 text-ink hover:bg-paper">重试更新</button>
          </div>
        )}

        {/* macro：宏观垂直筛选（替代原 hk/ax/cn/commodity 交易所分类）。
 按钮可换行（移动端不产生横向滚动）；计数与下方列表同源。
 分页统一由列表底部承担，顶部不重复放「加载更多」推高首屏。
 / DS-：筛选条与列表间距 8→4px（4px），按钮尺寸不变（触控面不动）。 */}
        {MACRO_MODE && state === 'ready' && items.length > 0 && (
          <div data-block="macro-verticals" className="mb-2">
            <p className="mb-1.5 text-[13px] leading-5 tabular-nums text-ink2">
              筛选当前已加载的 {items.length} 条
              {vertical !== 'all' ? ` · 当前主题显示 ${visibleItems.length} 条` : ''}
            </p>
            <nav aria-label="按主题筛选当前已加载快讯" className="flex flex-wrap items-center gap-1.5">
              {[{ id: 'all' as const, zh: '全部' }, ...MACRO_VERTICALS].map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => setVertical(v.id)}
                  aria-pressed={vertical === v.id}
                  className={`inline-flex min-h-11 items-center rounded-none border px-3.5 text-[14px] leading-5 transition ${
                    vertical === v.id
                      ? 'border-ink bg-ink font-semibold text-paper'
                      : 'border-rule text-ink2 hover:border-ink2 hover:text-ink'
                  }`}
                >
                  {v.zh}
                </button>
              ))}
            </nav>
          </div>
        )}

        {/* 筛选只覆盖已加载条目；空态明确作用域，不把 30 条说成窗口总量。 */}
        {state === 'ready' && items.length > 0 && visibleItems.length === 0 && (
          <p data-empty="filtered" className="py-8 text-center text-[14px] leading-[1.7] text-ink2">
            当前已加载的 {items.length} 条快讯里，没有符合这个主题的条目。
            <button type="button" onClick={() => setVertical('all')} className="ml-1 min-h-11 text-blue underline">切回「全部」</button>
          </p>
        )}

        {state === 'ready' && items.length > 0 && (
          <ol className="divide-y divide-rule">
            {visibleItems.map((it) => {
              // 一个事件可挂多个专题（实测 572 条里 148 条有多 anchor）。
              // 重要程度取**全部 anchor 的最大值**：与服务端「快讯」章的判定口径一致（`server/index.mjs:1342`
              // 由任一 anchor≥4 决定）——复核批判第 5 条实测存在「显示紧迫 3/5 却挂快讯」的自相矛盾条。
              const anchors = it.anchors ?? []
              const a = anchors[0]
              const urgMax = anchors.reduce((m, x) => Math.max(m, Number(x.urgency ?? 3)), 1)
              const catKey = catOf(a)
              const tickers = (a?.tickers ?? []).slice(0, 4)
              const sourceIds = it.event.sourceIds ?? []
              const sourceNames = sourceIds
                .map((id) => getSource(id)?.name)
                .filter((name): name is string => Boolean(name))
              const sourceText = sourceNames.length > 0
                ? `${sourceNames.slice(0, 2).join('、')}${sourceIds.length > 2 ? ` 等 ${sourceIds.length} 家来源` : ''}`
                : sourceIds.length > 0
                  ? `${sourceIds.length} 家来源`
                  : '来源待补'
              return (
                <li key={it.event.id}>
                  <LedgerRow
                    major={it.event.major}
                    href={`/event/${encodeURIComponent(it.event.id)}`}
                    title={it.event.title}
                    thumb={
                      <>
                        <UrgencyTicks value={urgMax} />
                        {it.breaking ? <span className="border border-ink bg-ink px-1.5 py-0.5 text-[12px] font-semibold leading-4 text-paper">突发</span> : null}
                        {it.event.major ? <span className="border border-ink px-1.5 py-0.5 text-[12px] font-semibold leading-4 text-ink">置顶</span> : null}
                      </>
                    }
                    channel={MACRO_MODE
                      /* macro：栏目 = 宏观垂直（政策/矿产/地缘/能源/贸易/其他），不再出现
 港股/A股/商品这类交易所分类；保留前两个原始标签做细分线索。 */
                      ? <ChannelTag zh={MACRO_VERTICAL_ZH[verticalOf(it)]} extra={(it.event.tags ?? []).slice(0, 2).map(tagLabel)} />
                      : <ChannelTag zh={CATEGORY_CN[catKey] ?? '综合'} en={CATEGORY_EN[catKey]} extra={(it.event.tags ?? []).slice(0, 2).map(tagLabel)} />}
                    dek={it.event.summary}
                    byline={
                      <>
                        <span className="font-mono tabular-nums">{clock(it.event.date)}</span>
                        <span> · {sourceText}</span>
                        {!MACRO_MODE && tickers.length ? <span className="hidden sm:inline">{` · ${tickers.join(' ')}`}</span> : null}
                      </>
                    }
                  />
                </li>
              )
            })}
          </ol>
        )}

        {state === 'ready' && items.length > 0 && (
          <div className="flex flex-col items-center gap-1 py-5">
            {cursor && (
              <button
                type="button"
                onClick={onMore}
                disabled={more === 'loading'}
                className="min-h-11 rounded-none border border-ink bg-transparent px-4 py-2 text-[13px] font-semibold text-ink transition hover:bg-paper2 disabled:opacity-40"
              >
                {more === 'loading'
                  ? '正在加载…'
                  : more === 'error'
                    ? '加载失败——重试'
                    : `加载更多（还有 ${Math.max(0, (meta.total ?? items.length) - items.length)} 条）`}
              </button>
            )}
            <p className="text-[13px] leading-5 tabular-nums text-ink2">
              已加载 {items.length}
              {meta.total != null ? ` / 共 ${meta.total} 条` : ' 条'}
            </p>
            {more === 'error' && <p role="alert" className="text-[13px] leading-5 text-ink">加载失败，请重试。</p>}
          </div>
        )}

        {state === 'ready' && items.length > 0 && (
          <p data-block="news-priority" className="mt-4 flex flex-wrap items-baseline gap-x-2 text-[13px] leading-5 text-ink2">
            <span>排序：突发与置顶在前，已公布的日程（如财报、除息）在后</span>
            <span className="tabular-nums">· 日程 {calendarCount} 条</span>
          </p>
        )}

        <footer data-block="chart-provenance" className="mt-6 border-t border-rule pt-2 text-[13px] leading-6 text-ink2">
          <p>数据来源：公开报道与站内快讯；每条均可回查原始链接。</p>
          <details className="mt-1">
            <summary className="inline-flex min-h-11 cursor-pointer items-center text-[13px] leading-5 text-ink2 underline decoration-dotted underline-offset-2 sm:min-h-6">
              说明：排序与重要程度
            </summary>
            <div className="mt-2 space-y-1.5">
              <p>排序：突发与置顶在前，已公布的日程（如财报、除息）置后；同一优先级按时间倒序。</p>
              <p>要闻：仅当重要程度达到 4–5 时显示。重要程度 = 全部关联专题最高 urgency（最高重要程度，1–5），不是涨跌方向，也不构成投资建议。</p>
              <p>{MACRO_MODE ? '本页只收录公开事实与原始链接。' : '本页不含实时行情。'}</p>
            </div>
          </details>
        </footer>
      </main>
    </div>
  )
}
