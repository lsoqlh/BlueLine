/**
 * 五层归因旁路载荷读取（GET /api/stock/layer-signals + GET /api/stock/ma-signals 合并）
 * ——模块级 TTL 缓存 + in-flight 去重 + React hook（单一真源）。
 *
 * 由来：原实现内联在 LayerAttributionCard，
 * 只有五层卡一个消费方。除息诚实降级（载荷 actionContext.exDividend.status='uncovered'
 * → 价格区诚实降级句）要在**行情头下方**同屏渲染，遂提取为共享 feed：概览与五层卡
 * 读同一份载荷、同一缓存、同一切股重拉语义——同一 ticker 不得发两发请求。
 *
 * 纪律（规则 1）：旁路端点，不进 newsStore、不碰 /api/state 消费链；失败不写缓存
 * （错误不固化，下次切回仍会重拉）；promise 去重只存进行中请求。服务端 layer-signals
 * 已有 6h 进程缓存，这里 10 分钟窗口只兜同一标签页反复切股。
 *
 * 契约（打回 拍实）：ma-signals 是独立端点，返回 {asBuyer, asTarget,
 * maHistory}（见 layerSignals.ts MaSignalsApi）→ 纯函数 mapMaSignals 归一为 MaSignal
 * 挂 payload.maSignal。端点幂等旁路：失败（网络/非 2xx）视为无信号（null），
 * 不阻塞五层归因主载荷（主端点仍先 throw，保持「信号暂不可用」失败态既有语义）。 */
import { useEffect, useState } from 'react'
import { mapMaSignals } from '@/modules/present/lib/layerSignals'
import type { LayerSignalsPayload, MaSignalsApi } from '@/modules/present/lib/layerSignals'

async function fetchLayerSignals(ticker: string): Promise<LayerSignalsPayload> {
  const enc = encodeURIComponent(ticker)
  const res = await fetch(`/api/stock/layer-signals?ticker=${enc}`)
  if (!res.ok) throw new Error(`layer-signals ${res.status}`)
  const payload = (await res.json()) as LayerSignalsPayload
  const ma = await fetch(`/api/stock/ma-signals?ticker=${enc}`)
    .then((r) => (r.ok ? (r.json() as Promise<MaSignalsApi>) : Promise.resolve(null)))
    .catch(() => null)
  payload.maSignal = mapMaSignals(ma)
  return payload
}

// ── C9 客户端模块级 TTL 缓存：层信号零客户端缓存、逐次切股重拉
// → 仿 screener（StockListPane.fetchScreenerMovers 同款）模块级 TTL + in-flight 去重。
const LAYER_SIGNALS_TTL_MS = 10 * 60_000
const layerSignalsCache = new Map<string, { at: number; data: LayerSignalsPayload }>()
const layerSignalsInFlight = new Map<string, Promise<LayerSignalsPayload>>()

/** TTL 内缓存命中（同步，供组件在 effect 内先落地本地态——命中即零占位零闪烁）。 */
export function getLayerSignalsCached(ticker: string): LayerSignalsPayload | null {
  const hit = layerSignalsCache.get(ticker)
  return hit && Date.now() - hit.at < LAYER_SIGNALS_TTL_MS ? hit.data : null
}

export async function loadLayerSignals(ticker: string): Promise<LayerSignalsPayload> {
  const hit = getLayerSignalsCached(ticker)
  if (hit) return hit
  const running = layerSignalsInFlight.get(ticker)
  if (running) return running
  const p = fetchLayerSignals(ticker).then((data) => {
    layerSignalsCache.set(ticker, { at: Date.now(), data })
    return data
  })
  layerSignalsInFlight.set(ticker, p)
  p.finally(() => layerSignalsInFlight.delete(ticker)).catch(() => {})
  return p
}

export interface LayerSignalsFeed {
  payload: LayerSignalsPayload | null
  /** 至少一次请求已结束（区分「加载中」与「失败」——原 C8 占位/失败态判据） */
  loaded: boolean
  failed: boolean
  /** 手动重试：清失败/加载态并重拉 */
  retry: () => void
}

/** 订阅某 ticker 的载荷（切股重拉；TTL 内命中零闪烁；失败回 failed 由调用方渲染重试）。 */
export function useLayerSignals(ticker: string): LayerSignalsFeed {
  const [payload, setPayload] = useState<LayerSignalsPayload | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0) // 失败态「重试」：+1 触发 effect 重拉

  useEffect(() => {
    if (!ticker) {
      setPayload(null); setLoaded(false); setFailed(false)
      return
    }
    let stop = false
    // 切股重置；C9 缓存命中（TTL 内）直接落地——零占位闪烁、不重拉。
    const cached = getLayerSignalsCached(ticker)
    if (cached) {
      setPayload(cached); setLoaded(true); setFailed(false)
      return () => { stop = true }
    }
    setPayload(null); setLoaded(false); setFailed(false)
    void loadLayerSignals(ticker)
      .then((p) => { if (!stop) setPayload(p) })
      .catch(() => { if (!stop) setFailed(true) })
      .finally(() => { if (!stop) setLoaded(true) })
    return () => { stop = true }
  }, [ticker, attempt])

  return { payload, loaded, failed, retry: () => { setFailed(false); setLoaded(false); setAttempt((a) => a + 1) } }
}
