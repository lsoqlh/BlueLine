import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import EventMap, { type MapEventPoint } from '@/modules/present/components/EventMap'
import type { FeedApiItem } from '@/modules/present/lib/feed'
import { shortTitle, tagMatches } from '@/data/mockData'
import { COMMODITY_CATEGORIES } from '@/data/commodityCategories'
import { cn } from '@/modules/present/lib/utils'

/**
 * 地图（一级页）：事件级打点 + 时间窗 + 品类筛选。事件为树干——一条事件一个点，
 * 多地点叙事不再被压成单点。默认「仅商品」过滤掉体育/娱乐/凶杀等非商品噪音
 * （战略商品情报的地图不该混入 WNBA/UFC 新闻）。
 *
 * ★★ 数据源变更——**本页从「全站事件地图」
 * 变为「窗口内（24h/48h/72h）事件地图」**，这是**对用户可见的口径变更**，已登记进
 * 口径登记表。
 *
 * 为什么必须换源：-b 让 `GET /api/state` 的列表**不再下发 `stories[].events`**
 * （主：events 一个字段占 omit 载荷 75.8%）⇒ 原来"展平全站 story.events 打点"
 * 的实现恒得 `points=[]`，页面上会显示**假陈述**「当前筛选下没有有坐标的事件」（真相是
 * "事件没加载"，不是"没有"—— 列为上线阻断项）。
 *
 * 新源 = 服务端 `GET /api/feed`（跨 story + 时间窗事件流，-a 收； 定的第四条路）：
 * · **零新端点、零 592 次请求、不碰 `/api/state`**；
 * · 坐标字段**服务端本来就带**：feed 的 event 投影里有
 * `location: { lat, lon, place, precision }`（口径与 `assembleState` 的 `story.events`
 * 同源：同一个 `isValidCoord` + `placePrecision`，假坐标不输出——
 * `server/db/access.mjs` 的 feed 段注释）。**实测**（本次，72h 窗 3 页 500 条）：
 * 其中 **28 条**带 `location`；无坐标的事件**不带该键**（不是给个 null 冒充）——
 * 记的"没有 lat/lon/place"来自一页 5 条且**恰好 0 条有坐标**的采样，
 * 故 event 顶层键列表里看不到它。⇒ 服务端**无需**再加一层扁平 `lat/lon/place`
 * （那会是同一份数据的第二个表示，且绕开 `isValidCoord` 的假坐标闸）。
 * · ⚠ 代价（明写不藏）：`/api/feed` 是**窗口化**的（`window=24h|48h|72h|7d|30d`，缺省 48h）⇒
 * 本页原来的「全部 / 30 天 / 7 天」三档**不再有意义**，本页时间窗改为与服务端白名单同档；
 * 页面文案同步改写（页头副标题 + 计数行都写明"近 N"）。
 * 若产品要求恢复"全站"口径 ⇒ 那要给 `/api/feed` 加更大的 window 档（产品裁决，不在本次）。
 *
 * ★★ 射程与密度（c，； 的处置落地）：换源修好了**假陈述**，但把这一页的
 * **有效信息密度吃掉了 99%**（旧基线 854 个点 → 48h 窗 8 个点），而"诚实但几乎空白"**不等于修好**。
 * 两处 additive 改动（服务端同端点，非第二端点）：
 * · 窗口白名单扩到 **7d / 30d**（生产库只读实测带坐标事件：24h 4 · 48h 15 · 72h 26 · 7d 56 · **30d 356**）；
 * · 取数带 **`located=1`**（只回带有效坐标的事件）⇒ 本页**不再拉"没有坐标的事件"**
 * （30d 窗内全部事件 6129 条、带坐标仅 356 条 ⇒ 不带上这个参数，5 页护栏只够取回最新 1000 条
 * 且计数行会写"仅示前 N 条"，点反而更少）。这是**省**的做法：`window=30d&located=1&limit=200`
 * 实测字节数见本次汇报（旧全站 state full ≈ 6.79 MB / omit ≈ 2.02 MB，本口单页 ≈ 0.2 MB 级）。
 * ⚠ 口径随之收紧且更精确：`total` = **窗口内带坐标事件的条数**（不再是窗口内全部事件数）⇒
 * 计数行写「共 N 条**带坐标**事件」；未定位一档只剩**国家级/区域级** 两种成因
 * （"无坐标"那一成因已被服务端过滤掉，不可达）。
 *
 * 分页：`/api/feed` 单页上限 200（= 渲染硬顶同值）；带 `located=1` 后 30d 档实测 2 页
 * （游标 keyset，`nextCursor` 到底为 null）。不翻页 = 静默少画点，而计数行会跟着一起少 ⇒
 * 页面自己说不清"少了多少"。护栏 `FEED_MAX_PAGES`，触到护栏即如实标注"仅示前 N 条"。 */
type TimeWindow = '24h' | '48h' | '72h' | '7d' | '30d'

const TIME_WINDOWS: { id: TimeWindow; label: string; short: string }[] = [
  { id: '24h', label: '24 小时', short: '24 小时' },
  { id: '48h', label: '48 小时', short: '48 小时' },
  { id: '72h', label: '72 小时', short: '72 小时' },
  { id: '7d', label: '7 天', short: '7 天' },
  { id: '30d', label: '30 天', short: '30 天' },
]

/** 单页请求条数 = 服务端 `FEED_MAX_LIMIT`（`server/db/access.mjs`）同值：取满一页少一次往返。 */
const FEED_PAGE_LIMIT = 200
/** 翻页护栏（200×5 = 1000 条事件）；触到即标注截断，绝不静默少画。 */
const FEED_MAX_PAGES = 5

export default function MapPage() {
  const [window, setWindow] = useState<TimeWindow>('48h')
  const [onlyMajor, setOnlyMajor] = useState(false)
  const [category, setCategory] = useState<string>('')
  const [onlyCommodity, setOnlyCommodity] = useState(true)

  // ── 取数：GET /api/feed（窗口内、跨全站、`located=1` 只回带坐标、keyset 翻页到底）──────
  const [items, setItems] = useState<FeedApiItem[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  /** 服务端自报的**窗口内带坐标事件**条数（`located=1` 口径；用于把"窗口内没有"与"被筛选/精度挡下"分开说）。 */
  const [feedTotal, setFeedTotal] = useState<number | null>(null)
  /** 触到翻页护栏（还有下一页没取）——计数行必须如实标注。 */
  const [truncated, setTruncated] = useState(false)
  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    setPhase('loading')
    setFeedTotal(null)
    setTruncated(false)
    const load = async () => {
      try {
        const acc: FeedApiItem[] = []
        let cursor: string | null = null
        let pages = 0
        let total: number | null = null
        do {
          // `located=1`：本页只打点，**不拉没有坐标的事件**（服务端按 `isValidCoord` 过滤；
          // 少了这一项，30d 档会在 5 页护栏上先被"无坐标事件"吃满 ⇒ 点更少、还必须自报截断）。
          const qs = new URLSearchParams({ window, limit: String(FEED_PAGE_LIMIT), located: '1' })
          if (cursor) qs.set('cursor', cursor)
          const res = await fetch(`/api/feed?${qs.toString()}`, { signal: ac.signal })
          if (!res.ok) throw new Error(`GET /api/feed → ${res.status}`)
          const body = (await res.json()) as { items?: FeedApiItem[]; nextCursor?: string | null; total?: number }
          if (cancelled) return
          if (Array.isArray(body.items)) acc.push(...body.items)
          if (total == null && typeof body.total === 'number') total = body.total
          cursor = body.nextCursor ?? null
          pages++
        } while (cursor && pages < FEED_MAX_PAGES)
        if (cancelled) return
        setItems(acc)
        setFeedTotal(total)
        setTruncated(Boolean(cursor))
        setPhase('ready')
      } catch {
        if (!cancelled) setPhase('error') // 外显失败态；绝不静默显示"没有有坐标的事件"
      }
    }
    void load()
    return () => { cancelled = true; ac.abort() }
  }, [window])

  const winDef = TIME_WINDOWS.find((w) => w.id === window) ?? TIME_WINDOWS[1]

  // 事件标签是否命中任一商品品类（复用全局 COMMODITY_CATEGORIES 字典）。
  // ⚠ -b′：改前这里还把「所属 story 的 tags」并进来算（`story.tags` 服务端聚合列）
  // 换源后 anchors 不带 tags（feed 的 anchor 只有 storyId/title/kind/tickers/urgency/category/url）
  // ⇒ 商品判据 = **事件自身 tags** ∪ **任一锚点的 `category === 'commodity'`**（feed 由
  // `categoryOfStory` 补，等价于"该 story 是 commodity-* 专题"）。口径同样登记在 C9。
  const isCommodityEvent = (ev: { tags?: string[] }, anchors: FeedApiItem['anchors']) => {
    if ((anchors ?? []).some((a) => a.category === 'commodity')) return true
    const tags = ev.tags ?? []
    return COMMODITY_CATEGORIES.some((c) => tags.some((t) => c.tags.some((f) => tagMatches(f, t))))
  }

  // 展平 feed 行 → 打点/未定位两条流。有「可信坐标」的上地图打点
  // 国家级/ 大洲海域不假造坐标——单独进「区域级·未定位」列表（数据干净优先）。
  // ⚠ -c：取数带 `located=1` ⇒ 没有坐标的事件**根本不会到达这里**（服务端按 `isValidCoord`
  // 先行过滤）⇒ `precision === 'none'` 那一档在当前取数下**不可达**，保留它只是防御性兜底
  // （若哪天取数改成默认模式，这里仍不会把"无坐标"错标成"区域级"）。
  const { points, unpositioned } = useMemo(() => {
    const out: MapEventPoint[] = []
    const unpos: (Omit<MapEventPoint, 'lat' | 'lon' | 'precision'> & { precision?: 'T3' | 'T4' | 'none' })[] = []
    const seen = new Set<string>()
    for (const it of items) {
      const ev = it?.event
      if (!ev?.id || seen.has(ev.id)) continue
      if (onlyMajor && !ev.major) continue
      if (onlyCommodity && !isCommodityEvent(ev, it.anchors)) continue
      if (category) {
        const tags = ev.tags ?? []
        if (!tags.some((t) => tagMatches(category, t))) continue
      }
      seen.add(ev.id)
      const anchors = it.anchors ?? []
      const urgency = anchors.reduce((mx, a) => Math.max(mx, a.urgency ?? 0), 0) || 3
      const base = {
        id: ev.id,
        date: ev.date,
        title: ev.title,
        major: ev.major,
        urgency,
        storyId: anchors[0]?.storyId ?? '',
        storyTitle: anchors[0]?.title ?? '',
      }
      const location = (ev as { location?: { lat?: number; lon?: number; precision?: string } }).location
      const precision = location?.precision ?? (location ? 'T1' : 'T4')
      // 只打 -（可信点）； 国家（质心不稳定）/ 大洲海域（不可定位）进列表
      if (!location || location.lat == null || location.lon == null || precision === 'T3' || precision === 'T4') {
        unpos.push({ ...base, precision: precision === 'T3' ? 'T3' : precision === 'T4' ? 'T4' : 'none' })
        continue
      }
      out.push({ ...base, lat: location.lat, lon: location.lon, precision: precision as 'T0' | 'T1' | 'T2' })
    }
    const byDate = (a: { date: string }, b: { date: string }) => +new Date(b.date) - +new Date(a.date)
    return { points: out.sort(byDate), unpositioned: unpos.sort(byDate) }
  }, [items, onlyMajor, category, onlyCommodity])

  const windowLabel = `近 ${winDef.short}`
  /** 窗口**真的**是空集（服务端确认过：`located=1` 口径下窗口内 0 条带坐标事件）——只有这一种
 * 情况才允许说"窗口内没有"；否则空态必须**归因到筛选/精度**，不得冒充绝对空集（纪律）。 */
  const windowTrulyEmpty = items.length === 0

  return (
    <PageShell title="地图" sub={`事件地理分布 · ${windowLabel}（跨专题去重）`}>
      <div className="mx-auto max-w-6xl">
        {/* 时间窗 + 品类 + 重大事件筛选。
 ⚠ 时间窗五档 = **服务端 /api/feed 的 window 白名单**（24h/48h/72h/7d/30d，缺省 48h）——
 它们是"请求哪个窗口"，不再是纯客户端过滤（原「全部/30 天/7 天」在窗口化数据源下
 会给出"选了 30 天却只有 48 小时"的假口径）。7d/30d 是 -c 为"恢复点密度"加的档。 */}
        <div className="mb-2 flex flex-wrap items-center gap-3 text-[11px] text-ink2">
          <div className="flex gap-0 border border-rule">
            {TIME_WINDOWS.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => setWindow(w.id)}
                title={`只显示最近 ${w.short}的事件（数据源窗口，只打有坐标的点）`}
                className={cn('px-3 py-1 text-xs transition', window === w.id ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:text-ink')}
              >
                {w.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setOnlyMajor((v) => !v)}
            aria-pressed={onlyMajor}
            className={cn('border px-3 py-1 text-xs transition', onlyMajor ? 'border-ink bg-ink font-semibold text-paper' : 'border-rule text-ink2 hover:text-ink')}
          >
            只看重大
          </button>
          <button
            type="button"
            onClick={() => setOnlyCommodity((v) => !v)}
            aria-pressed={onlyCommodity}
            title="仅显示与战略商品（能源/金属/农产品等）相关的事件，过滤体育/娱乐/社会新闻"
            className={cn('border px-3 py-1 text-xs transition', onlyCommodity ? 'border-ink bg-ink font-semibold text-paper' : 'border-rule text-ink2 hover:text-ink')}
          >
            仅商品
          </button>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setCategory('')}
              className={cn('border px-2.5 py-1 text-xs transition', !category ? 'border-ink bg-ink font-semibold text-paper' : 'border-rule text-ink2 hover:text-ink')}
            >
              全部品类
            </button>
            {COMMODITY_CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCategory(category === c.id ? '' : c.id)}
                className={cn('border px-2.5 py-1 text-xs transition', category === c.id ? 'border-ink bg-ink font-semibold text-paper' : 'border-rule text-ink2 hover:text-ink')}
              >
                {c.label}
              </button>
            ))}
          </div>
          {/* 计数行：只在**取回之后**给结论（加载中/失败时不给数字，也不说"没有"）。
 ⚠ -c 口径：取数带 `located=1` ⇒ `total` 是**带坐标事件**的条数（不是窗口内全部事件数）
 ⇒ 这里必须写"带坐标事件"，否则就是把一个更小的数说成"窗口共 N 条事件"（假口径）。 */}
          {phase === 'ready' ? (
            <span className="ml-auto">
              {windowLabel}窗口共 {feedTotal ?? items.length} 条带坐标事件 · 当前筛选下 {points.length} 个有坐标点
              {unpositioned.length > 0 ? ` · ${unpositioned.length} 条未定位` : ''}
              {truncated ? ` · ⚠ 仅示前 ${items.length} 条（还有更多）` : ''}
              <span className="text-ink2">（地图只打点，不带坐标的事件不在本页取数范围内）</span>
            </span>
          ) : (
            <span className="ml-auto">{phase === 'loading' ? `正在加载${windowLabel}事件…` : '事件加载失败'}</span>
          )}
        </div>

        <div className="overflow-hidden border border-rule">
          {phase === 'loading' ? (
            /* ★ 加载态（b′ 第 1 处）：取回之前**不得**说"没有有坐标的事件"——
 那是把"事件没加载"说成"没有"（假陈述）。 */
            <div role="status" className="py-16 text-center text-sm text-ink2">正在加载{windowLabel}事件…</div>
          ) : phase === 'error' ? (
            <div role="status" className="py-16 text-center text-sm text-ink2">
              {windowLabel}事件加载失败（/api/feed 未成功）· 刷新页面重试
            </div>
          ) : points.length ? (
            <EventMap points={points} />
          ) : (
            /* 只有**服务端确认过**（取回成功）才允许说"没有"；且**绝对空集**与"被筛选/精度挡下"
 必须分成两句——把后者说成前者就是假陈述（c 加固：5 档窗口都能看到这一分岔）。 */
            <div className="py-16 text-center text-sm text-ink2">
              {windowTrulyEmpty
                ? `${windowLabel}窗口内没有带坐标的事件（服务端已确认取的 ${items.length} 条即空）。`
                : `${windowLabel}窗口内有 ${items.length} 条带坐标事件，当前筛选下没有可打点的`
                  + (unpositioned.length > 0
                    ? `：其中 ${unpositioned.length} 条为国家级/区域级精度（不打点防误导），其余被「仅商品/只看重大/品类」排除。`
                    : `（全部被「仅商品/只看重大/品类」筛选排除）。`)}
            </div>
          )}
        </div>

        {/* 点选列表：当前筛选下的事件，点击进事件详情。
 base 轨必须显式 minmax(0,1fr)——grid 默认 auto 轨按 max-content 定宽，375 下整列被撑到
 431px（行内固定件 = 圆点 8 + 专题名 ≤8 字 ≈90 + 内距 16 + 间隙 16），24 行右侧被根 clip
 裁掉。同款配方见 V2MarketsPage.tsx:146。 */}
        <div className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {points.slice(0, 30).map((p) => (
            <Link
              key={p.id}
              to={`/event/${p.id}`}
              className="flex items-center gap-2 border border-rule bg-paper2/40 px-2 py-1.5 transition hover:bg-paper2/80"
            >
              <span className={cn('h-2 w-2 shrink-0 rounded-full', p.urgency >= 4 ? 'bg-up' : p.urgency === 3 ? 'bg-brass' : 'bg-blue')} />
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={p.title}>{p.title}</span>
              <span className="shrink-0 text-[11px] text-ink2">{shortTitle(p.storyTitle, 8)}</span>
            </Link>
          ))}
        </div>

        {/* 未定位事件：不丢弃、不假造坐标（数据干净优先），单列可点进事件详情。
 ⚠ -c：取数带 `located=1` ⇒ 本档只剩 ** 国家级 / 大洲海域** 两种成因
 （"无坐标"已被服务端过滤，不再出现——所以档位说明里不再列它）。 */}
        {unpositioned.length > 0 && (
          <div className="mt-4">
            <h2 className="mb-1.5 flex items-center gap-2 text-[11px] tracking-[0.2em] text-ink2">
              区域级 · 未定位事件
              <span className="font-normal tracking-normal text-ink2">{unpositioned.length} 条（国家级/大洲/海域，不打点防误导，仍可点进事件详情）</span>
            </h2>
            {/* 同 点选列表：base 轨显式 minmax(0,1fr)（auto 轨 375 下把整列撑到 514px，
 60 行右侧被裁——本列表的「国家级/区域级」档位词就在被裁段里）。 */}
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1 sm:grid-cols-2 lg:grid-cols-3">
              {unpositioned.slice(0, 30).map((p) => (
                <Link
                  key={p.id}
                  to={`/event/${p.id}`}
                  className="flex items-center gap-2 border border-rule bg-paper2/20 px-2 py-1.5 transition hover:bg-paper2/80"
                >
                  <span className={cn('h-2 w-2 shrink-0 rounded-full', p.urgency >= 4 ? 'bg-up' : p.urgency === 3 ? 'bg-brass' : 'bg-blue')} />
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink" title={p.title}>{p.title}</span>
                  <span className="shrink-0 text-[11px] text-ink2">{p.precision === 'T3' ? '国家级' : p.precision === 'T4' ? '区域级' : '无坐标'}</span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </div>
    </PageShell>
  )
}
