/**
 * 四栏终端·第二列（220px）：个股列表——涨跌序 + 顶部搜索框（ticker/中文名过滤）。
 * 列表项 = ticker + 名称 + 收盘涨跌%（红涨绿跌，与排序一致）。
 * 方向中值色块已删（中值只在第三列显示）。
 * 行情收盘价化（用户：只显示收盘价、每天只刷一次，不要实时）：
 * 涨跌改读 /api/stock/snapshot 收盘涨跌（useStockCloses，24h 缓存、限速顺序队列、
 * 无轮询 timer），不再订阅 /api/quotes 实时行情；商品期货/现货不受影响（走 quoteStore/useSpot）。
 * 全市场涨幅榜：涨跌与排序优先读 /api/stock/screener
 * （EODHD screener，全市场真实涨幅、10 分钟进程缓存、客户端模块级缓存兜底）——
 * 跟踪股命中 screener 榜的用真实涨幅（tooltip 注明数据源与数据日）；未上榜
 * （screener 只回全市场涨幅 top 100）fallback 站内快照收盘涨跌。港股无 screener
 * 覆盖（EODHD 交易所清单无港交所）→ 恒走站内快照排序。watch 自选跨市场无 screener。
 * 无收盘数据票排在有数据票之后（按 ticker）。
 * 添加跟踪个股入口已迁至运维面板「个股管理」tab。 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import type { Story } from '@/types/news'
import { useStockCloses } from '@/modules/present/lib/stockCloseStore'
import { MISSING_ABSENT, MISSING_UNAVAILABLE } from '@/modules/present/lib/emptyCopy'
import WatchStar from '@/modules/present/components/WatchStar'
import { stockCategoryOf, stockNameOf } from './terminalData'
import { logoFailed } from './OverviewPane'

/** 全市场涨幅榜条目（/api/stock/screener，ticker 已映射回站内 Yahoo 式）。 */
export type ScreenerRow = {
  ticker: string
  name: string | null
  changePct: number
  close: number | null
  lastDate: string | null
  marketCap: number | null
}
export type ScreenerMovers = { items: ScreenerRow[]; covered: boolean | null; note?: string }

// ── 上次查看的股票（terminal-ux-review 记住上次查看）──────────
// localStorage 单一真源（跨 tab 共享）：用户主动点击股票时写入；进终端无 URL ticker
// 时由 StockTerminal 读回恢复选中（仍存在当前列表才恢复，否则保持默认第一只）。
const LAST_STOCK_KEY = 'blueline:terminal-last-stock'

/** 记录用户主动点选的股票（大写 ticker）。失败静默（隐私模式/配额满等）。 */
export function rememberLastStock(ticker: string): void {
  try {
    localStorage.setItem(LAST_STOCK_KEY, ticker.toUpperCase())
  } catch {
    /* local only */
  }
}

/** 读回上次点选的股票（大写 ticker 或 null）。 */
export function readLastStock(): string | null {
  try {
    const v = localStorage.getItem(LAST_STOCK_KEY)
    return v ? v.trim().toUpperCase() : null
  } catch {
    return null
  }
}

// 客户端模块级缓存（10 分钟，与服务端同款）：三档按需渲染/档位切换重挂会反复发请求，
// 服务端已有进程缓存兜底多端，这里避免单端重复拉取。失败/无覆盖缓存 null 同窗口。
// 冷启动列表（StockListPane）与详情（OverviewPane）同挂载
// 并发调本函数，模块缓存只存 resolved 数据 → 同 market 双发 /api/stock/screener——
// 加 in-flight promise 去重（请求进行中共享同一 promise）。
const screenerClientCache: Record<string, { at: number; data: ScreenerMovers | null }> = {}
const screenerInFlight = new Map<string, Promise<ScreenerMovers | null>>()
export async function fetchScreenerMovers(market: 'hk' | 'ax' | 'cn'): Promise<ScreenerMovers | null> {
  const hit = screenerClientCache[market]
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.data
  const running = screenerInFlight.get(market)
  if (running) return running
  const p = (async () => {
    let out: ScreenerMovers | null = null
    try {
      const res = await fetch(`/api/stock/screener?market=${market}`)
      if (res.ok) {
        const data = (await res.json()) as ScreenerMovers
        out = Array.isArray(data.items) && data.items.length ? data : null
      }
    } catch { /* 网络失败：回退站内快照排序 */ }
    screenerClientCache[market] = { at: Date.now(), data: out }
    return out
  })()
  screenerInFlight.set(market, p)
  p.finally(() => screenerInFlight.delete(market)).catch(() => {})
  return p
}

/** 列表展示名：无中文名（title 即 ticker 本身，如 ELVR.AX）时返回 null——调用方
 * 只显示 ticker 一次，不再出现「ELVR.AX / ELVR.AX」重复（原型说明）。 */
function listNameOf(story: Story): string | null {
  const ticker = (story.tickers?.[0] ?? '').toUpperCase()
  const name = stockNameOf(story).trim()
  if (!name || name.toUpperCase() === ticker) return null
  return name
}

/** 行首公司 logo（18px 圆角方图；契约 GET /api/stock/logo?symbol=XXX，返回 PNG 或 404）。
 * IntersectionObserver 门控：只对进入视口（rootMargin 120px）的行挂载 img——55+ 行
 * 全量挂载时 Chrome 在滚动容器内的 lazy 预取余量极大（实测 55 并发把端点 60/分
 * IP 限流打爆出 429、10 行失败）；门控后只有近首屏行发请求，滚到哪行加载哪行。
 * 404/429/加载失败静默降级为无图（onError 卸载 img），失败 ticker 进 logoFailed
 * 会话级负缓存（OverviewPane 单一真源，同 ticker 本会话不重发）。alt="" 纯装饰
 * （ticker 在旁）；18px 槽位常驻（对齐 ticker 列 + 图片到达零布局偏移）。 */
function RowLogo({ ticker }: { ticker: string }) {
  const wrapRef = useRef<HTMLSpanElement>(null)
  const [inView, setInView] = useState(false)
  const [ok, setOk] = useState(!logoFailed.has(ticker))
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (es) => { if (es.some((e) => e.isIntersecting)) { setInView(true); io.disconnect() } },
      { rootMargin: '120px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return (
    <span ref={wrapRef} className="h-[18px] w-[18px] shrink-0" aria-hidden="true">
      {ticker && ok && inView && (
        <img
          src={`/api/stock/logo?symbol=${encodeURIComponent(ticker)}`}
          alt=""
          width={18}
          height={18}
          loading="lazy"
          onError={() => { logoFailed.add(ticker); setOk(false) }}
          className="h-[18px] w-[18px] rounded object-contain"
        />
      )}
    </span>
  )
}

export default function StockListPane({
  stories, watchTickers, category, selectedTicker, mobile, basePath = '/terminal', totalCount, fetchedCount,
}: {
  stories: Story[]
  watchTickers: string[]
  category: 'hk' | 'ax' | 'cn' | 'watch'
  selectedTicker?: string
  /** C8 移动端单栏：去 220px 固定宽、占满整段 */
  mobile?: boolean
  /** 路由前缀，V2 完整终端传 /v2/terminal */
  basePath?: string
  /** 服务端真值总数 / 本次取回条数——仅当取回 < 总数时尾注「已显示 N / 共 M 只」
 * （**不静默截断**：`/api/v2/terminal/*` 单次上限 500）。两者都给才判定；
 * 取回数**不由 stories.length 推断**（watch 模式下 stories 已被上层按自选过滤过，
 * 会假报截断）。未传 = 不标注（如 legacy /terminal 走全量 state，不切片）。 */
  totalCount?: number
  fetchedCount?: number
}) {
  const [q, setQ] = useState('')
  // 切分类清空搜索词——搜索词归属当前分类。组件不随分类重挂
  // 旧词会继续过滤新分类列表（实测实锤：港股搜「腾讯」→ 切自选列表仍只显示腾讯 1 只，
  // 且无任何提示）。清空后用户在新分类看到的是完整列表，搜索意图不跨类残留。
  useEffect(() => { setQ('') }, [category])
  const base = useMemo(
    () => stories.filter((s) => {
      const t = s.tickers?.[0] ?? ''
      if (category === 'watch') return watchTickers.includes(t.toUpperCase())
      return stockCategoryOf(t) === category
    }),
    [stories, category, watchTickers],
  )
  const { closes, failed, refreshing, cooldownUntil } = useStockCloses(base.map((s) => s.tickers?.[0] ?? '').filter(Boolean))
  // 排队语义（说明）：冷却期内 refreshing 的票 = 在排队（限流）
  // 显示「排队更新」而非「更新中」；冷却到期时 store 会广播一次让这里回落。
  const rateLimited = Date.now() < cooldownUntil
  // 全市场涨幅榜：hk/ax/cn 有 screener（watch 跨市场无）；hk 无覆盖 → null 回退站内快照
  const screenerMarket = category === 'watch' ? null : category
  const [screener, setScreener] = useState<ScreenerMovers | null>(null)
  useEffect(() => {
    if (!screenerMarket) { setScreener(null); return }
    let alive = true
    void fetchScreenerMovers(screenerMarket).then((m) => { if (alive) setScreener(m) })
    return () => { alive = false }
  }, [screenerMarket])
  const screenerByTicker = useMemo(() => {
    const m = new Map<string, ScreenerRow>()
    for (const r of screener?.items ?? []) m.set(r.ticker.toUpperCase(), r)
    return m
  }, [screener])
  const rows = useMemo(() => {
    const list = base.map((s) => {
      const ticker = s.tickers?.[0] ?? ''
      const sc = screenerByTicker.get(ticker.toUpperCase())
      return {
        story: s,
        ticker,
        // 真实涨幅优先（EODHD screener），未上榜/无覆盖 fallback 站内快照收盘涨跌
        pct: sc ? sc.changePct : (closes[ticker]?.changePct ?? null),
        fromScreener: Boolean(sc),
        screenerLastDate: sc?.lastDate ?? null,
      }
    })
    list.sort((a, b) => {
      if (a.pct == null && b.pct == null) return a.ticker.localeCompare(b.ticker)
      if (a.pct == null) return 1
      if (b.pct == null) return -1
      return b.pct - a.pct
    })
    return list
  }, [base, closes, screenerByTicker])
  const kw = q.trim().toLowerCase()
  const filtered = kw
    ? rows.filter((r) => r.ticker.toLowerCase().includes(kw) || stockNameOf(r.story).toLowerCase().includes(kw))
    : rows

  /** 当前分类搜不到时跨全市场找匹配（港股搜「茅台」→ 提示 A 股有贵州茅台）。
 * 谓词与上方过滤同口径（ticker/中文名）；跨市场结果给直达链接，只列前 5 只。 */
  const kwMatches = (s: Story) =>
    (s.tickers?.[0] ?? '').toLowerCase().includes(kw) || stockNameOf(s).toLowerCase().includes(kw)
  const crossMarket = useMemo(() => {
    if (!kw || filtered.length > 0) return []
    return stories
      .filter((s) => stockCategoryOf(s.tickers?.[0]) !== category && kwMatches(s))
      .slice(0, 5)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kw, filtered.length, stories, category])

  /** 大类短名（搜索跨市场提示用；watch 分类下「当前分类」= 自选清单——
 命名批与终端分类 chip 同款「自选行情」） */
  const MARKET_SHORT_LABELS: Record<string, string> = { hk: '港股', ax: 'ASX', cn: 'A股', watch: '自选行情' }

  return (
    <section
      aria-label="个股列表"
      className={cn('flex h-full min-h-0 flex-col border-r border-rule bg-paper', !mobile && 'w-[220px] shrink-0')}
    >
      <div className="border-b border-rule p-2">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜代码或名称"
          aria-label="搜索个股（代码或名称）"
          className="w-full rounded-none border border-rule bg-paper px-2 py-1 text-[12px] text-ink outline-none transition placeholder:text-ink2/70 focus:border-blue/60"
        />
      </div>
      {/* pb-4：移动端滚动链——列表滚动区底留白（页签栏上方 16px），末行不被遮 */}
      <ul className="min-h-0 flex-1 overflow-y-auto pb-4">
        {filtered.map((r) => {
          const sel = selectedTicker === r.ticker
          // C8b：服务端明确回了该 symbol 但 snapshot null/price=null（数据源未收录，如 SYD.AX）→
          // 类①「暂无行情数据」而非「—」——不把死页票伪装成无报价的普通票；未拉到的仍显示「—」。
          // screener 命中（全市场涨幅榜 top 100 内有该票）即视为有行情，不判类①。
          const hasCloseEntry = closes[r.ticker] != null
          const noMarket = r.pct == null && hasCloseEntry && !r.fromScreener
          // 八条反馈：请求失败（429/超时/网络）→当前无重试入口，用类②短式「行情暂不可用」（lib/emptyCopy）
          // 有旧值仍显示数字（陈旧收盘优于空白）。noMarket（已确认未收录）优先：
          // 失败不抹掉已确认的。（useStockCloses 的 failed 已排除有缓存条目的 symbol）
          const failedNow = failed.includes(r.ticker) && r.pct == null && !noMarket
          // 批③：拉取中的票有缓存旧值先显示旧值 +「更新中」微标，新值到达即替换
          // 无旧值则「更新中…」代替「—」（首拉从一片「—」变成长短明确的进度感）
          const refreshingNow = refreshing.includes(r.ticker)
          return (
            <li key={r.story.id} style={{ contentVisibility: 'auto', containIntrinsicSize: '44px' }} className="relative border-b border-rule/60 last:border-b-0">
              <Link
                to={`${basePath}/${category}/stock/${r.ticker}`}
                aria-current={sel ? 'page' : undefined}
                onClick={() => rememberLastStock(r.ticker)}
                className={cn(
                  'relative flex items-center gap-1.5 px-2 py-1.5 pr-7 transition hover:bg-paper2/70',
                  sel && 'bg-paper2 font-semibold',
                )}
              >
                {sel && <span className="absolute left-0 top-0 h-full w-[3px] bg-up" aria-hidden />}
                <RowLogo ticker={r.ticker} />
                <span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums text-ink">{r.ticker}</span>
                {(() => {
                  const name = listNameOf(r.story)
                  if (!name) return null
                  return (
                    <span className="min-w-0 flex-1 truncate text-[11px] text-ink2" title={name}>
                      {name}
                    </span>
                  )
                })()}
                {failedNow ? (
                  <span className="shrink-0 rounded-none border border-ink2/40 px-1 py-px text-[11px] leading-4 text-ink2" title="行情服务暂时不可用（请求失败或超时）——进个股概览点「重试」可重新拉取">{MISSING_UNAVAILABLE.quoteShort}</span>
                ) : noMarket ? (
                  <span className="shrink-0 rounded-none border border-ink2/40 px-1 py-px text-[11px] leading-4 text-ink2" title="行情数据源暂未收录此标的">{MISSING_ABSENT.quote}</span>
                ) : (
                  <span className="flex shrink-0 items-center gap-1">
                    <span
                      className={cn(
                        'font-mono text-[11px] tabular-nums',
                        r.pct == null ? 'text-ink2' : r.pct >= 0 ? 'font-semibold text-up' : 'font-semibold text-down',
                      )}
                      title={r.fromScreener ? `全市场真实涨幅（screener${r.screenerLastDate ? `，${r.screenerLastDate}` : ''}）` : undefined}
                    >
                      {r.pct == null ? (refreshingNow ? (rateLimited ? '排队中…' : '更新中…') : '—') : `${Math.abs(r.pct) < 0.05 ? '0.0' : (r.pct >= 0 ? '+' : '') + r.pct.toFixed(1)}%`}
                    </span>
                    {refreshingNow && r.pct != null && (
                      <span
                        className="rounded-none border border-rule px-1 py-px text-[11px] leading-4 text-ink2"
                        title={rateLimited ? '行情请求已排队：限流冷却中逐个发出，稍后自动更新' : '显示上次缓存的收盘价，正在拉取最新值'}
                      >
                        {rateLimited ? '排队更新' : '更新中'}
                      </span>
                    )}
                  </span>
                )}
              </Link>
              {/* 自选按钮移出 Link（a 内不再嵌 button，交互元素互不嵌套）；
 绝对定位行尾，点行进个股 / 点＋加自选两个语义各自独立。
 pr-7 给行尾按钮留位，避免与涨跌/名称文本重叠。 */}
              <span className="absolute right-1.5 top-1/2 -translate-y-1/2">
                <WatchStar tickers={[r.ticker]} size="sm" className="-m-1 block p-1 text-[12px] leading-none" />
              </span>
            </li>
          )
        })}
        {filtered.length === 0 && (
          <li className="px-3 py-5 text-center">
            <p className="text-[12px] text-ink2">{kw ? '没有匹配的个股' : '暂无个股'}</p>
            {kw && crossMarket.length > 0 && (
              <div className="mt-2 text-left">
                <p className="text-[11px] text-ink2">
                  {MARKET_SHORT_LABELS[category] ?? '当前分类'}无结果，其他分类中有 {crossMarket.length} 只匹配：
                </p>
                <ul className="mt-1 space-y-1">
                  {crossMarket.map((s) => {
                    const t = s.tickers?.[0] ?? ''
                    const c = stockCategoryOf(t)
                    const nm = stockNameOf(s)
                    return (
                      <li key={s.id}>
                        <Link
                          to={c ? `${basePath}/${c}/stock/${t}` : `/story/${s.id}`}
                          className="break-words text-[11px] text-blue transition hover:underline"
                        >
                          {nm}{nm !== t ? `（${t}）` : ''} · {MARKET_SHORT_LABELS[c ?? ''] ?? '其他'}
                        </Link>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </li>
        )}
      </ul>
      {/* 实测：空列表补因——「0 只 · 按收盘涨跌排序」曾被读成页面坏了；
 区分「全库未加载/加载失败」「关键词无匹配」「自选为空」「分类无票」四种现实。 */}
      <div className="border-t border-rule px-2 py-1 text-[11px] text-ink2">
        {filtered.length > 0
          ? `${filtered.length} 只 · ${screener ? '全市场真实涨幅（EODHD screener），未上榜按站内收盘' : '按收盘涨跌排序'}`
          : `0 只 · ${stories.length === 0 ? '个股数据尚未加载或加载失败' : kw ? '无匹配个股' : category === 'watch' ? '自选清单为空' : '当前分类暂无个股'}`}
        {/* 切片对账：取回 < 服务端真值总数时如实标注（同上「切片长 ≠ 真值」教训） */}
        {totalCount != null && fetchedCount != null && totalCount > fetchedCount && (
          <span className="block">已显示 {fetchedCount} / 共 {totalCount} 只</span>
        )}
      </div>
    </section>
  )
}
