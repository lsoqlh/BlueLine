/**
 * 四栏终端（terminal）数据 helper：大类映射 / 单只快照 / 自选集合。
 * - 分类用前端既有后缀映射 exchangeOf（src/modules/present/lib/exchange.ts）——.HK→港股 / .AX→ASX /
 * .SS/.SZ→A股 / 其余（含裸美股）不进核心大类。与服务端 isCoreMarketTicker
 * （BLUE_LINE_CORE_MARKETS 默认 ss,sz,ax,hk）对核心市场同口径；美股本地库本就没有，
 * 四类口径即阶段一。
 * - 快照单只 fetch（第三列仅当前选中一只），5min 轮询与 StockMarketPanel 同款；
 * 行情旁路红线同款：价格绝不进 story / api/state。
 * - 自选集合 = watchlists 默认清单（WatchStar 唯一收藏入口），变更事件驱动刷新。 */
import { useEffect, useMemo, useState } from 'react'
import type { StockSnapshot, Story } from '@/types/news'
import { exchangeOf } from '@/modules/present/lib/exchange'
import { getActiveWatchlist, onWatchlistsChanged } from '@/modules/present/lib/watchlists'
import { fetchStockSnapshot } from '@/modules/present/lib/stockCloseStore'

// 同一会话中列表和详情共享加载失败的公司标志。
export const logoFailed = new Set<string>()

export type TerminalCategory = 'hk' | 'ax' | 'cn' | 'commodity' | 'watch'

/** 第一列大类（顺序即展示顺序）。大宗商品品种列表阶段二上线（本阶段占位）。 */
export const MARKET_CATEGORIES: { id: TerminalCategory; label: string; title: string }[] = [
  { id: 'hk', label: '港股', title: '港股（.HK）' },
  { id: 'ax', label: 'ASX', title: '澳股（.AX）' },
  { id: 'cn', label: 'A股', title: 'A股（.SS / .SZ）' },
  { id: 'commodity', label: '大宗商品', title: '大宗商品品种列表阶段二上线' },
]

/** ticker → 大类（前端既有后缀映射：.HK 港股 / .AX ASX / .SS/.SZ A股；其余 null，不进任何大类）。 */
export function stockCategoryOf(ticker: string | null | undefined): 'hk' | 'ax' | 'cn' | null {
  const ex = exchangeOf(ticker)
  if (ex === 'hk') return 'hk'
  if (ex === 'au') return 'ax'
  if (ex === 'cn') return 'cn'
  return null
}

/** 个股 story 展示名：标题去掉「（TICKER）个股动态」后缀。 */
export function stockNameOf(story: Story): string {
  return story.title.replace(/（[^（）]*）个股动态$/, '').replace(/个股动态$/, '').trim() || (story.tickers?.[0] ?? story.title)
}

/** 个股 story → 四栏终端规范路径（terminal/<大类>/stock/<TICKER>）；
 * 非个股或非核心市场（无大类，如裸美股/其他后缀）返回 null——调用方回落旧个股页 /story/:id。
 * 形参只依赖 kind/tickers 两字段（EventPage 的 EventStorySummary 同形复用）。 */
export function terminalStockUrlOf(story: { kind?: 'topic' | 'stock'; tickers?: string[] }): string | null {
  const t = story.kind === 'stock' ? story.tickers?.[0] : null
  if (!t) return null
  const c = stockCategoryOf(t)
  return c ? `/terminal/${c}/stock/${t}` : null
}

/** 单只快照 fetch + 5min 兜底轮询（第三列当前选中一只；服务端快照 TTL 24h 收盘价化，
 * 轮询只是拉同一份缓存，兜底服务端夜间日刷后浏览器长驻不刷新）。
 * loaded：至少一次请求已结束（区分「加载中」与「服务端确实无此标的/失败」——
 * C8b 类①「本来就没有」判定依赖它，不能用 snap=null 冒充临时态）。
 * failed：最近一次请求因限流/超时/网络失败且当前无可用快照——与「服务端确认无此标的」
 * （200 + snapshot:null）区分：前者是类②「暂时取不到」（`行情暂不可用，稍后重试`），
 * 后者才是类①「本来就没有」（`暂无行情数据`）。行业行也据此拒绝事件标签冒充
 * （0857.HK「中东」泄漏修复）。两类的统一措辞见 lib/emptyCopy.ts（A-3 收敛）。
 * B5 行情专项：快照上游（datapro）慢失败曾致第三列转圈 ~25s——加 15s 超时中止
 * （起超时在共享 fetchStockSnapshot 内），超时即 loaded=true 落
 * 类①诚实空态（`暂无行情数据`），5min 后轮询自动重试。
 *与 useStockCloses 共享同 ticker 单飞（fetchStockSnapshot）——
 * 第三列概览与第二列列表并发首拉同一 symbol 只发一次 /api/stock/snapshot 请求。 */
export function useStockSnapshot(symbol: string | null | undefined): {
  snap: StockSnapshot | null
  loaded: boolean
  failed: boolean
  /** 手动重试（复查说明「行情暂不可用」重试按钮）：立即重拉，不等 5min 轮询 */
  retry: () => void
} {
  const [snap, setSnap] = useState<StockSnapshot | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!symbol) {
      setSnap(null)
      setLoaded(false)
      setFailed(false)
      return
    }
    let stop = false
    setLoaded(false)
    setFailed(false) // 切股重置
    const load = async () => {
      try {
        const r = await fetchStockSnapshot(symbol)
        if (stop) return
        const d = r.body
        if (d?.snapshot) {
          setSnap(d.snapshot)
          setFailed(false)
        } else if (!r.ok) {
          setFailed(true) // 429/5xx：限流或服务端错误 → 暂不可用（200 无 snapshot = 行情未覆盖）
        }
      } catch {
        if (!stop) setFailed(true) // 防御：共享 fetch 不抛，保留兜底
      } finally {
        if (!stop) setLoaded(true)
      }
    }
    void load()
    const timer = setInterval(load, 5 * 60_000) // 服务端缓存 6h，前端 5min 轮询只是兜底
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [symbol, nonce])
  // 重试 = bump nonce 重跑 effect（effect 开头会清 loaded/failed 回加载态并重拉）
  return { snap, loaded, failed, retry: () => setNonce((n) => n + 1) }
}

/** 自选 ticker 集合（大写），watchlists 变更时自动刷新。 */
export function useWatchTickers(): string[] {
  const [, setTick] = useState(0)
  useEffect(() => onWatchlistsChanged(() => setTick((n) => n + 1)), [])
  // `getActiveWatchlist` 每次渲染都从 localStorage 重新解析
  // （返回新对象/新数组）。若直接返回 `.tickers`，StockTerminal 的默认选中 effect
  // 依赖 `watchTickers` 会**每次渲染都重跑并 cleanup**——在 Lite 列表加载期（行情
  // 快照/收盘价频繁 setState）会把 screener→navigate 的异步 pick 反复取消，
  // 表现为「列表已出、三四栏迟迟不选股」。按内容序列缓存数组身份，只有在自选
  // 内容真正变化时才换引用（自选计数/过滤语义不变）。
  const tickers = getActiveWatchlist()?.tickers ?? []
  const key = tickers.join('\u0001')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- key 已覆盖 tickers 内容
  return useMemo(() => tickers, [key])
}
