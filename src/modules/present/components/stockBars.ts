import { useEffect, useState } from 'react'
import type { StockBar } from '@/types/news'

// ── 个股日频 bars（行情数据，供终端走势图使用）────────────────────────────────
// 大库防线（压测教训）：只拉前 MAX_BARS_TICKERS 只（按调用方传入顺序）
// 并发闸 BARS_CONCURRENCY 分批 await 防请求风暴；模块级缓存 10 分钟 + in-flight
// 去重共享同一 promise。bars 绝不进 /api/state story 视图（旁路同款红线）。

const BARS_TTL_MS = 10 * 60_000
const MAX_BARS_TICKERS = 8
const BARS_CONCURRENCY = 3
let barsCache: { at: number; data: Record<string, StockBar[]> } | null = null
const barsInflight = new Map<string, Promise<StockBar[]>>()
/** 最近一次拉取失败（HTTP 429/5xx、网络错误或超时）的 ticker 集合——与「服务端确认
 * 无此标的 bars」（200 + history:null）区分：前者是「行情暂不可用，稍后重试」。 */
const barsFailed = new Set<string>()
/** bars 手动重试事件名（复查说明）：retryStockBars 清标记后广播，已挂载的
 * useStockBars 立即重跑（缓存已删 → 强制重拉，其他 ticker 命中 TTL 缓存零网络）。 */
const BARS_RETRY_EVENT = 'blueline:bars-retry'

/** 手动重试（复查说明「行情暂不可用」重试按钮）：清除失败标记与 10min 缓存
 * （强制重拉），广播让已挂载的 useStockBars 立即重跑。 */
export function retryStockBars(tickers: string[]): void {
  if (!tickers.length) return
  for (const t of tickers) {
    barsFailed.delete(t)
    if (barsCache) delete barsCache.data[t]
  }
  window.dispatchEvent(new CustomEvent(BARS_RETRY_EVENT))
}

async function loadBarsOne(ticker: string): Promise<StockBar[]> {
  // B5 行情专项：datapro 慢失败曾让第三列走势图无限「加载中」——15s 超时中止，
  // 失败/超时返回空数组（降级 TrendChart「暂无行情数据」诚实空态），10min 缓存 TTL 后重试。
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 15_000)
  try {
    const r = await fetch(`/api/stock/history?symbol=${encodeURIComponent(ticker)}`, { signal: ac.signal })
    const d = await r.json().catch(() => null)
    if (!r.ok) {
      barsFailed.add(ticker) // 429 限流等：标记暂不可用
      return []
    }
    barsFailed.delete(ticker)
    return Array.isArray(d?.history?.bars) ? (d.history.bars as StockBar[]) : []
  } catch {
    barsFailed.add(ticker)
    return [] // 行情失败静默：行降级三锚点 PriceAxis
  } finally {
    clearTimeout(timer)
    barsInflight.delete(ticker)
  }
}

export interface StockBarsResult {
  /** ticker → 日频 bars（失败/无数据的 ticker 不回 key） */
  bars: Record<string, StockBar[]>
  /** 最近一次拉取失败（429/超时）的 ticker 集合——「行情暂不可用」诚实态用 */
  failed: Set<string>
}

/** 全站 ticker → 日频 bars map。只拉前 MAX_BARS_TICKERS 个（调用方传 tickers 数组，
 * 按调用方传入顺序），其余不回 key → 行降级三锚点 PriceAxis。
 * 失败缓存空数组 10 分钟（TTL 后再重试）。 */
export function useStockBars(tickers: string[]): StockBarsResult {
  const [data, setData] = useState<Record<string, StockBar[]>>(barsCache?.data ?? {})
  const [failedSet, setFailedSet] = useState<Set<string>>(() => new Set(barsFailed))
  // 手动重试（复查说明）：retryStockBars 广播后清本地失败态 + 重跑拉取。
  // 所有实例都会收到事件：非重试 ticker 命中 TTL 缓存直接复用，零额外网络。
  const [retryTick, setRetryTick] = useState(0)
  useEffect(() => {
    const onRetry = () => {
      setFailedSet(new Set(barsFailed)) // 失败标记已被 retryStockBars 清除
      setRetryTick((n) => n + 1)
    }
    window.addEventListener(BARS_RETRY_EVENT, onRetry)
    return () => window.removeEventListener(BARS_RETRY_EVENT, onRetry)
  }, [])
  useEffect(() => {
    let stop = false
    const requested = tickers.slice(0, MAX_BARS_TICKERS)
    const results: Record<string, StockBar[]> = {}
    ;(async () => {
      // 命中冷却缓存直接取值；其余分批拉
      const cacheFresh = barsCache && Date.now() - barsCache.at < BARS_TTL_MS ? barsCache.data : {}
      const toFetch: string[] = []
      for (const t of requested) {
        const cached = cacheFresh[t]
        if (cached) results[t] = cached
        else toFetch.push(t)
      }
      for (let i = 0; i < toFetch.length; i += BARS_CONCURRENCY) {
        if (stop) return
        const batch = toFetch.slice(i, i + BARS_CONCURRENCY)
        await Promise.all(batch.map(async (t) => {
          if (!barsInflight.has(t)) barsInflight.set(t, loadBarsOne(t))
          results[t] = await barsInflight.get(t)!
        }))
      }
      if (stop) return
      barsCache = { at: Date.now(), data: { ...(barsCache?.data ?? {}), ...results } }
      setData((prev) => ({ ...prev, ...results }))
      setFailedSet(new Set(barsFailed))
    })()
    return () => { stop = true }
  }, [tickers.join('|'), retryTick]) // eslint-disable-line react-hooks/exhaustive-deps
  return { bars: data, failed: failedSet }
}
