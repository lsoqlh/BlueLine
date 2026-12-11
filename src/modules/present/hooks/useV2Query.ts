import { useCallback, useEffect, useRef, useState } from 'react'
import { BoundedCache } from '@/modules/present/lib/boundedCache'

export interface SingleFlightContext {
  signal: AbortSignal
  /** 卸载/取消后，或更新的执行已接管时，旧响应不得再写状态。 */
  isCurrent: () => boolean
}

/** 短防抖 + single-flight + trailing-run。等待方会等到最后一次尾随执行结束。 */
export function createTrailingSingleFlight<O>(
  run: (options: O | undefined, context: SingleFlightContext) => Promise<void>,
  debounceMs = 120,
  mergeOptions: (previous: O | undefined, next: O | undefined) => O | undefined = (_previous, next) => next,
) {
  let requested = false
  let running = false
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let controller: AbortController | null = null
  let sequence = 0
  let pendingOptions: O | undefined
  let waiters: (() => void)[] = []

  const finishWaiters = () => {
    const callbacks = waiters
    waiters = []
    for (const resolve of callbacks) resolve()
  }
  const settleIfIdle = () => {
    if (!running && !timer && !requested) finishWaiters()
  }
  const execute = async () => {
    if (cancelled || running || !requested) {
      settleIfIdle()
      return
    }
    requested = false
    running = true
    const options = pendingOptions
    pendingOptions = undefined
    const active = new AbortController()
    controller = active
    const ownSequence = ++sequence
    try {
      await run(options, {
        signal: active.signal,
        isCurrent: () => !cancelled && sequence === ownSequence,
      })
    } catch {
      // 与既有只读刷新一致：失败保留下一轮/显式重试，不制造未处理拒绝。
    } finally {
      running = false
      if (controller === active) controller = null
      if (requested && !cancelled) arm()
      else settleIfIdle()
    }
  }
  const arm = () => {
    if (cancelled || running || timer || !requested) return
    timer = setTimeout(() => {
      timer = null
      void execute()
    }, debounceMs)
  }

  return {
    /** React StrictMode 会 setup→cleanup→setup 重放同一 effect：新 setup 必须能唤醒
 * 同一调度器。cancel 已递增序号，因此重启后旧响应仍不可能重新变为 current。 */
    restart() {
      cancelled = false
    },
    request(options?: O): Promise<void> {
      if (cancelled) return Promise.resolve()
      requested = true
      pendingOptions = mergeOptions(pendingOptions, options)
      const done = new Promise<void>((resolve) => waiters.push(resolve))
      arm()
      return done
    },
    cancel() {
      cancelled = true
      sequence++
      requested = false
      pendingOptions = undefined
      if (timer) clearTimeout(timer)
      timer = null
      controller?.abort()
      finishWaiters()
    },
  }
}

// 轻量服务端查询缓存：按 key 共享同一份数据与 in-flight Promise，
// 避免多个组件同时请求同一资源时重复打后端；LRU 上限防长期浏览无限增长。
// 后续如果引入 TanStack Query，可以在不改调用方的前提下替换本 hook 实现。

interface CacheEntry<T> {
  data: T
  at: number
}

const V2_QUERY_CACHE_LIMIT = 128
const cache = new BoundedCache<string, CacheEntry<unknown>>(V2_QUERY_CACHE_LIMIT)
const inflight = new Map<string, Promise<unknown>>()

export function invalidateV2Query(key: string) {
  cache.delete(key)
}

export function useV2Query<T>(
  key: string,
  fetcher: () => Promise<T>,
  options: { ttl?: number; enabled?: boolean } = {},
) {
  const { ttl = 60_000, enabled = true } = options
  const [data, setData] = useState<T | null>(() => (cache.get(key)?.data as T | undefined) ?? null)
  const [loading, setLoading] = useState(!cache.has(key))
  const [error, setError] = useState<unknown>(null)
  const aliveRef = useRef(true)
  // 「本次加载身份」序号（修复， 全面）：`aliveRef` 只能表达
  // 「组件还活着」，**表达不了「这个响应还属于当前 key」**——而下面的 effect 每次
  // key 变化都会把 aliveRef 重新置 true 并重新 load，于是：
  // 切 A→B 时 A 的请求仍在飞 ⇒ 它 resolve 时 aliveRef 已是 true ⇒ 通过守卫
  // ⇒ 把 **A 的数据**写进 B 的组件状态（B 的标题/脚注配 A 的事件列表；A 后到就长期粘住，
  // 与缓存命中/未命中两条路径都无关，是 in-flight 竞态）。
  // 序号在 effect 里自增，回调只认「自己的号 == 当前号」，A 的迟到响应即被丢弃。
  // 缓存写入不受影响（cache.set 仍在 then 里）——那是按 key 存的，A 的结果对 A 仍有效。
  const loadSeqRef = useRef(0)
  const fetcherRef = useRef(fetcher)
  useEffect(() => {
    fetcherRef.current = fetcher
  }, [fetcher])

  const load = useCallback(async (force = false) => {
    if (!enabled) return
    // 本次加载的身份号：所有 setState 守卫都要求它仍是最新号（见 loadSeqRef 注释）。
    const seq = loadSeqRef.current
    const fresh = () => aliveRef.current && loadSeqRef.current === seq
    // key 变更（如 v2 账本切页签 `v2-forecasts:${filter}`）时先与**新 key** 的缓存对齐：
    // 否则 data 仍是上一个 key 的载荷，页面会先渲染「新标签 + 旧数据」再跳变（跨筛选串数据）。
    // 命中缓存时与下方命中分支取值一致（无行为变化）；未命中则清空 → 走加载态。
    if (!force) {
      const keyed = cache.get(key) as CacheEntry<T> | undefined
      if (keyed && Date.now() - keyed.at < ttl) setData(keyed.data)
      else setData((prev) => (prev === null ? prev : null))
    }
    const hit = cache.get(key) as CacheEntry<T> | undefined
    if (hit && Date.now() - hit.at >= ttl) {
      cache.delete(key)
    }
    if (!force && hit && Date.now() - hit.at < ttl) {
      setData(hit.data)
      setLoading(false)
      setError(null)
      return
    }
    const running = inflight.get(key) as Promise<T> | undefined
    if (running) {
      try {
        const result = await running
        if (fresh()) {
          setData(result)
          setLoading(false)
          setError(null)
        }
      } catch (err) {
        if (fresh()) setError(err)
      }
      return
    }
    const p = fetcherRef.current()
      .then((result) => {
        cache.set(key, { data: result, at: Date.now() })
        if (fresh()) {
          setData(result)
          setLoading(false)
          setError(null)
        }
        return result
      })
      .catch((err) => {
        if (fresh()) setError(err)
        throw err
      })
      .finally(() => {
        inflight.delete(key)
      })
    inflight.set(key, p)
    setLoading(true)
    try {
      await p
    } catch {
      // error state already set
    }
  }, [key, ttl, enabled])

  useEffect(() => {
    aliveRef.current = true
    // 递增身份号 ⇒ 本 effect 之前发出的所有响应（旧 key 的 in-flight）就此失效。
    loadSeqRef.current++
    void load()
    return () => {
      aliveRef.current = false
    }
  }, [load])

  const refetch = useCallback(() => load(true), [load])
  return { data, loading, error, refetch }
}
