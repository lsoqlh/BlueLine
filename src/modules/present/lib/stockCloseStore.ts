/**
 * Shared closing prices for the terminal. Show cached values while refreshing.
 * List prefetch always uses the batch endpoint. Single retries share a request
 * with the overview pane. The queue handles missed subscriptions and 429s.
 * Keep the TTL aligned with intraday server updates and persist on page hide.
 */
import { useEffect, useState } from 'react'
import { BoundedCache, createDebouncedDirtyWriter } from '@/modules/present/lib/boundedCache'
import type { StockSnapshot } from '@/types/news'

export interface StockClose {
  symbol: string
  /** 最近收盘价；null = 服务端确认无此标的行情 */
  price: number | null
  /** 收盘涨跌%（相对前一收盘） */
  changePct: number | null
  /** 收盘价 as-of 日期（ISO 缀，如）； 起盘中快照为市场本地带偏移 ISO
 * （如 +08:00，切 slice(11,16) 即本地时分） */
  asof?: string | null
  realtime?: boolean
  /** 该 asof 是否已确认为当日最终收盘（契约 additive 字段）：false → 标签「盘中 HH:mm」
 * （口径单一真源 lib/marketAsof.ts）；缺省（旧进程/旧缓存）按未确认收盘处理。 */
  isFinalClose?: boolean | null
  /** 收市待确认（契约 additive 字段）：市场已收市但当日 bars 未回填 → 标签
 * 「收市待确认 · MM/DD」（优先于 isFinalClose）；缺省（旧进程/旧缓存）→ 现逻辑不变。 */
  dailyPending?: boolean | null
}

// ── 旋钮 ────────────────────────────────────────────────────────────────────

/** 条目新鲜度 TTL（15 分钟）：与 eodLive 写库粒度同频——
 * 交易时段服务端每 15min 写一次快照，前端过期即重拉（批量端点整列一次，服务端
 * 快照 24h TTL 内缓存命中零上游调用）；盘后自然回落最近收盘（TTL 逻辑不变）。 */
const CLOSE_TTL_MS = 15 * 60_000
/** 轮询检查节奏（借用 CLOSE_TTL_MS 做实际拉取门控）：60s 一查，条目超 15min 才发请求——
 * 打开页面期间每约 15 分钟一轮，未过期条目零网络（quoteStore 引用计数 timer 同款）。 */
const CLOSE_POLL_MS = 60_000
const RETRY_MS = 30 * 60_000 // 失败后 30 分钟内不重试（同会话内）
const PACE_MS = 1100 // 限流冷却内的逐只拉取间隔（服务端 60 次/分钟限流内）
const RATE_COOLDOWN_MS = 60_000 // 429 后恢复逐只间隔的冷却时长
const FETCH_TIMEOUT_MS = 15_000 // 与 useStockSnapshot 同款 15s 超时
// 批量端点超时放宽：一个请求覆盖整列（≤60 只），服务端未命中要跑 datapro 3 只/批 +
// 逐票重试（冷列实测 ~15-25s）；15s 超时会把整列误标「行情暂不可用」30 分钟。
// 45s 给足余量（Cloudflare 100s 上限内），首屏靠 localStorage 旧值 +「更新中」微标兜底。
const BATCH_FETCH_TIMEOUT_MS = 45_000
// 版本戳：未来收盘价口径变更（如复权切换）时 bump 到 v3 让旧值
// 一键作废——旧 key 不再读取。v1→v2 迁移（同 schema）：读 v1 时一次性搬入 v2 再删
// v1，老用户不因版本戳吃一次冷首帧（收盘价公开数据、TTL 判重仍在，无口径风险）。
const CACHE_KEY = 'blueline:stock-close-cache:v2'
const CACHE_KEY_V1 = 'blueline:stock-close-cache'
const CLOSE_CHANGED = 'blueline:stock-close-changed'
/** 批量分块并行上限：见 fetchBatch 注释。 */
const PARALLEL_CHUNKS = 3
const CLOSE_HISTORY_LIMIT = 1000 // 高于现有 500 只订阅上限；所有历史 ticker 容器同有界。
const CLOSE_PERSIST_DEBOUNCE_MS = 600
const CLOSE_PERSIST_RETRY_LIMIT = 3 // 1s、2s、4s；用尽后停住，下一次变更/pagehide 仍可显式再试。
const CLOSE_PERSIST_RETRY_BASE_MS = 1000
const CLOSE_PERSIST_RETRY_MAX_MS = 4000

/** 每个订阅者持有独立释放函数；同 symbol 只有计数归零才退出 wanted 并集。 */
export function createSymbolRefCounts() {
  const counts = new Map<string, number>()
  const wanted = new Set<string>()
  return {
    wanted,
    subscribe(symbols: string[]): () => void {
      const unique = [...new Set(symbols)]
      for (const symbol of unique) {
        counts.set(symbol, (counts.get(symbol) ?? 0) + 1)
        wanted.add(symbol)
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        for (const symbol of unique) {
          const next = (counts.get(symbol) ?? 0) - 1
          if (next > 0) counts.set(symbol, next)
          else {
            counts.delete(symbol)
            wanted.delete(symbol)
          }
        }
      }
    },
  }
}

// ── 模块级缓存 ──────────────────────────────────────────────────────────────

interface CloseEntry {
  close: StockClose
  at: number
}

const closeCache = new BoundedCache<string, CloseEntry>(CLOSE_HISTORY_LIMIT)
/** 最近一次拉取失败（429/超时/网络）的 symbol——与「服务端确认无此标的」区分，仅会话内有效 */
const closeFailed = new BoundedCache<string, true>(CLOSE_HISTORY_LIMIT)
/** 每个 symbol 最近一次尝试拉取时间：失败退避 + 避免重挂载立即重拉 */
const lastAttemptAt = new BoundedCache<string, number>(CLOSE_HISTORY_LIMIT)
/** 当前全部订阅者需要的 symbol 并集（引用计数派生，不保留已卸载历史）。 */
const { wanted: wantedSyms, subscribe: subscribeSymbols } = createSymbolRefCounts()
/** 正在拉取的 symbol（队列中/请求中）：UI 显示缓存旧值 +「更新中」微标 */
const refreshingSet = new Set<string>()
let queueRunning = false
/** 限流冷却截止时间：429 后 60s 内逐只间隔拉取（限流未触发时零等待、2 路并发） */
let rateLimitUntil = 0
/** 冷却到期广播 timer：订阅者据 cooldownUntil 显示「排队更新」徽标，到期广播一次重渲染
 * 让徽标回落「更新中」/完成态（说明 排队语义） */
let cooldownTimer: ReturnType<typeof setTimeout> | null = null
function enterCooldown(): void {
  rateLimitUntil = Date.now() + RATE_COOLDOWN_MS
  emit() // 徽标立即切换为「排队更新」
  if (cooldownTimer) clearTimeout(cooldownTimer)
  cooldownTimer = setTimeout(() => emit(), RATE_COOLDOWN_MS + 100)
}
/** 限流冷却内的串行闸：冷却期所有请求排队逐个 PACE_MS 间隔发出 */
let paceChain: Promise<void> = Promise.resolve()
/** 429 的票冷却后重试一轮的清单（限流是暂时的：服务端 60s 固定窗口会重置，
 * 直接 failed 会让密集浏览会话下大片「行情暂不可用」30 分钟——旧串行队列从未 429） */
let retryAfterCooldown: string[] = []

// ── localStorage 快照────────────────────

function restoreCloses(): void {
  try {
    let raw = localStorage.getItem(CACHE_KEY)
    if (!raw) {
      // v1 一次性迁移（同 schema）：搬入 v2 并删旧 key，避免版本戳让存量用户吃冷首帧
      raw = localStorage.getItem(CACHE_KEY_V1)
      if (raw) {
        localStorage.setItem(CACHE_KEY, raw)
        localStorage.removeItem(CACHE_KEY_V1)
      }
    }
    if (!raw) return
    const data = JSON.parse(raw) as { entries?: Record<string, { c: StockClose; at: number }> }
    for (const [sym, e] of Object.entries(data?.entries ?? {})) {
      if (!e?.c) continue
      closeCache.set(sym, { close: e.c, at: typeof e.at === 'number' ? e.at : 0 })
    }
  } catch {
    /* ignore */
  }
}

const closePersistWriter = createDebouncedDirtyWriter(() => {
  const entries: Record<string, { c: StockClose; at: number }> = {}
  for (const [sym, e] of closeCache) entries[sym] = { c: e.close, at: e.at }
  localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), entries }))
}, CLOSE_PERSIST_DEBOUNCE_MS, {
  maxRetries: CLOSE_PERSIST_RETRY_LIMIT,
  retryBaseMs: CLOSE_PERSIST_RETRY_BASE_MS,
  retryMaxMs: CLOSE_PERSIST_RETRY_MAX_MS,
})

/** 只在成功写缓存后调用；真正的 localStorage 写入由 dirty/debounce writer 执行。 */
function persistCloses(): void {
  closePersistWriter.markDirty()
}

if (typeof window !== 'undefined') {
  restoreCloses()
  // pagehide 不等待 600ms 防抖；localStorage 同步写能保住最后一份完整快照。
  window.addEventListener('pagehide', () => { closePersistWriter.flush() })
}

// ── 限速并发队列 ────────────────────────────────────────────────────────────

function emit(): void {
  window.dispatchEvent(new CustomEvent(CLOSE_CHANGED))
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

interface SnapshotFetch<T> {
  ok: boolean
  status: number // HTTP status, or zero for timeouts and network errors.
  body: T | null
}

type SingleSnapshot = { snapshot?: StockSnapshot | null }
type BatchSnapshots = { snapshots?: Record<string, StockSnapshot | null> }
export type StockSnapshotFetch = SnapshotFetch<SingleSnapshot>
export type StockSnapshotsFetch = SnapshotFetch<BatchSnapshots>

// Share pending requests across subscribers, keeping separate keys and timeouts per endpoint.
function snapshotLoader<T>(timeout: number) {
  const inFlight = new Map<string, Promise<SnapshotFetch<T>>>()
  async function load(url: string): Promise<SnapshotFetch<T>> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const response = await fetch(url, { signal: controller.signal })
      const body = await response.json().catch(() => null)
      return { ok: response.ok, status: response.status, body }
    } catch {
      return { ok: false, status: 0, body: null }
    } finally {
      clearTimeout(timer)
    }
  }
  return (key: string, url: string) => {
    const pending = inFlight.get(key)
    if (pending) return pending
    const request = load(url).finally(() => inFlight.delete(key))
    inFlight.set(key, request)
    return request
  }
}

const loadSingle = snapshotLoader<SingleSnapshot>(FETCH_TIMEOUT_MS)
const loadBatch = snapshotLoader<BatchSnapshots>(BATCH_FETCH_TIMEOUT_MS)

export function fetchStockSnapshot(symbol: string): Promise<StockSnapshotFetch> {
  return loadSingle(symbol.toUpperCase(), `/api/stock/snapshot?symbol=${encodeURIComponent(symbol)}`)
}

export function fetchStockSnapshotsBatch(symbols: string[]): Promise<StockSnapshotsFetch> {
  const key = [...new Set(symbols.map((s) => s.toUpperCase()))].sort().join(',')
  return loadBatch(key, `/api/stock/snapshots?tickers=${encodeURIComponent(key)}`)
}

/** 限流冷却内的串行闸：429 触发后每个请求前等 PACE_MS（约 54 次/分钟，60 次/分钟限流内）；
 * 冷却未激活时立即放行——3 路小并发，首拉不再逐个 ≥1.1s。 */
function paceIfNeeded(): Promise<void> {
  if (Date.now() < rateLimitUntil) {
    const next = paceChain.then(() => sleep(PACE_MS))
    paceChain = next.catch(() => {})
    return next
  }
  return Promise.resolve()
}

function cacheClose(sym: string, snap: StockSnapshot | null): void {
  closeCache.set(sym, {
    close: {
      symbol: sym,
      price: snap?.price != null && snap.price > 0 ? snap.price : null,
      changePct: snap?.changePct ?? null,
      asof: snap?.asof ?? null,
      realtime: snap?.realtime,
      isFinalClose: snap?.isFinalClose ?? null,
      dailyPending: snap?.dailyPending ?? null,
    },
    at: Date.now(),
  })
  closeFailed.delete(sym)
}

/** 有限并发 map：limit 路 worker 顺序取号，结果按原索引归位。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

type FetchStatus = 'ok' | 'failed' | 'retry'

// A missing single snapshot is a valid empty close. A missing batch map is a failed request.
async function fetchSingleClose(symbol: string): Promise<StockSnapshotsFetch> {
  const { ok, status, body } = await fetchStockSnapshot(symbol)
  return { ok, status, body: { snapshots: { [symbol]: body?.snapshot ?? null } } }
}

async function fetchChunk(chunk: string[], allowRetry: boolean, single = false): Promise<FetchStatus> {
  await paceIfNeeded()
  for (const sym of chunk) lastAttemptAt.set(sym, Date.now())
  const response = single ? await fetchSingleClose(chunk[0]) : await fetchStockSnapshotsBatch(chunk)
  if (!response.ok && response.status === 429) {
    enterCooldown()
    if (allowRetry) return 'retry' // Keep refreshing until the cooldown expires.
  }
  const snapshots = response.body?.snapshots
  const success = response.ok && snapshots != null && typeof snapshots === 'object'
  for (const sym of chunk) {
    if (success) cacheClose(sym, snapshots[sym] ?? null)
    else closeFailed.set(sym, true)
    refreshingSet.delete(sym)
  }
  if (success) persistCloses()
  emit()
  return success ? 'ok' : 'failed'
}

// A final chunk of one must still use the batch endpoint.
async function fetchBatch(list: string[], allowRetry: boolean): Promise<FetchStatus> {
  const chunks: string[][] = []
  for (let i = 0; i < list.length; i += 60) chunks.push(list.slice(i, i + 60))
  const results = await mapLimit(chunks, PARALLEL_CHUNKS, chunk => fetchChunk(chunk, allowRetry))
  if (results.includes('retry')) return 'retry'
  return results.every(s => s === 'ok') ? 'ok' : 'failed'
}

async function fetchRound(list: string[], allowRetry: boolean): Promise<void> {
  if (!list.length) return
  const status = list.length === 1 ? await fetchChunk(list, allowRetry, true) : await fetchBatch(list, allowRetry)
  if (status === 'retry') retryAfterCooldown.push(...list)
}

// ── 订阅引用计数检查轮询──────────────────────────────
// 与 quoteStore ensureQuoteTimer 同款：有订阅（wantedSyms 非空）才跑 60s 检查，
// 全部卸载立即停（页面关掉不空烧）。每次清点只调 runQueue——真实请求由 CLOSE_TTL_MS
// 门控（条目 <15min 时 runQueue 空转零请求）；多面板/多 tab 同秒并发被 wantedSyms
// 并集 + in-flight 单飞去重吸收（fetchStockSnapshot / fetchStockSnapshotsBatch
// 同 symbol 共享一个 Promise），请求侧无需额外节流。
let closeTimer: ReturnType<typeof setInterval> | null = null
function ensureCloseTimer(): void {
  const active = wantedSyms.size > 0
  if (active && closeTimer == null) {
    closeTimer = setInterval(() => { void runQueue() }, CLOSE_POLL_MS)
  } else if (!active && closeTimer != null) {
    clearInterval(closeTimer)
    closeTimer = null
  }
}

async function runQueue(): Promise<void> {
  if (queueRunning) return
  queueRunning = true
  try {
    // 循环直到无待拉（队列运行中新订阅的 symbol 在下一圈接住——切分类挂载不会落空）；
    // 每圈只处理「无新鲜缓存 + 无失败退避」的票，处理过的票都会进缓存或退避，必终止。
    for (;;) {
      const now = Date.now()
      const list = [...wantedSyms].filter((s) => {
        const e = closeCache.get(s)
        if (e && now - e.at < CLOSE_TTL_MS) return false // TTL 内已缓存（含确认空条目）：不重拉
        if (now - (lastAttemptAt.get(s) ?? 0) < RETRY_MS) return false // 失败退避
        return true
      })
      if (!list.length) {
        // 预取（prefetchStockCloses，trader-r2）在队列外跑批，429 的票同样会进
        // retryAfterCooldown——无常规待拉票时也要排干冷却重试清单，别让「排队更新」
        // 徽标永远挂着（重试轮不再进清单，再 429 记为 failed，不会无限循环）。
        const retry = retryAfterCooldown
        retryAfterCooldown = []
        if (retry.length) {
          const wait = rateLimitUntil - Date.now()
          if (wait > 0) await sleep(wait + 200)
          await fetchRound(retry, false)
          continue // 重试轮后重查主清单（睡眠期间手动重试/新订阅的票下一圈接住，与旧 in-loop 重试同语义）
        }
        break
      }
      for (const s of list) refreshingSet.add(s)
      emit() // 入队即广播：订阅者立即显示缓存旧值 +「更新中」微标
      // 列表批量端点（一次请求一个限流单位）；单只走单点 worker 池。限流未触发时零等待
      // （PACE_MS 只在冷却期生效）
      await fetchRound(list, true)
      // 429 的票冷却后重试一轮：等客户端冷却窗口过（≥ 服务端 60s 固定窗口重置点）再发；
      // 重试轮不再进冷却清单（再 429 记为 failed，不无限循环）
      const retry = retryAfterCooldown
      retryAfterCooldown = []
      if (retry.length) {
        const wait = rateLimitUntil - Date.now()
        if (wait > 0) await sleep(wait + 200)
        await fetchRound(retry, false)
      }
    }
  } finally {
    queueRunning = false
    // 空轮询不写 localStorage；成功写缓存的路径已自行标脏并防抖。
    if (refreshingSet.size) {
      refreshingSet.clear()
      emit()
    }
  }
}

/** 手动重试（复查说明「行情暂不可用」重试按钮）：清除指定 symbol 的失败标记与
 * 30min 退避（lastAttemptAt），立即重跑限速队列。已确认未收录的缓存空条目不进
 * closeFailed（failed 列表已排除），不会被误清。emit 让订阅者立即重渲染退出失败态。 */
export function retryStockCloses(symbols: string[]): void {
  if (!symbols.length) return
  for (const s of symbols) {
    closeFailed.delete(s)
    lastAttemptAt.delete(s)
  }
  emit()
  void runQueue()
}

/** Start independent batches immediately. The polling queue handles cooldown retries. */
export function prefetchStockCloses(symbols: string[]): void {
  const now = Date.now()
  const list = [...new Set(symbols.map((s) => s.toUpperCase()))].filter((s) => {
    if (refreshingSet.has(s)) return false // 已在拉（队列/上次预取），不重复入列
    const e = closeCache.get(s)
    if (e && now - e.at < CLOSE_TTL_MS) return false // TTL 内已缓存：跳过（暖路径）
    if (now - (lastAttemptAt.get(s) ?? 0) < RETRY_MS) return false // 失败退避
    return true
  })
  if (!list.length) return
  for (const s of list) {
    refreshingSet.add(s)
    lastAttemptAt.set(s, now)
  }
  emit() // 「更新中」微标立即可见（与队列同款语义）
  void fetchBatch(list, true).then((status) => {
    if (status === 'retry') retryAfterCooldown.push(...list)
    // 预取收尾交给队列兜底：429 重试清单 / 期间新订阅的漏网票由 runQueue 排干。
    // 完成瞬间队列若仍在跑（别的订阅触发的长轮次），本调用是 no-op——补一次
    // 下一宏任务的延迟重跑：正在跑的队列在其轮次结束后的空清单检查会排干清单，
    // 即使 push 恰落在最后一次检查之后，延迟重跑也能兜住（runQueue 幂等）。
    void runQueue()
    setTimeout(() => { void runQueue() }, 0)
  })
}

// ── hook ────────────────────────────────────────────────────────────────────

export interface UseStockClosesResult {
  /** symbol → 收盘条目（可能来自模块缓存/sessionStorage 快照，后台仍在补新） */
  closes: Record<string, StockClose>
  /** 最近一次拉取失败且当前无任何缓存条目的 symbol——UI 显示「行情暂不可用」 */
  failed: string[]
  /** 正在拉取中的 symbol——有缓存旧值先显示旧值 +「更新中」微标，新值到达即替换 */
  refreshing: string[]
  /** 限流冷却截止时间（epoch ms；0 = 冷却未激活）。冷却期内 refreshing 的票应显示
 * 「排队更新」而非「更新中」（说明）——冷却到期时会广播一次让徽标回落 */
  cooldownUntil: number
}

/** 订阅一组 symbol 的最近收盘价。组件只读缓存 + 触发共享拉取，自身不 fetch/计时/轮询。 */
export function useStockCloses(symbols: string[]): UseStockClosesResult {
  const symbolsKey = symbols.join(',')
  const [, setTick] = useState(0)

  useEffect(() => {
    const syms = symbolsKey ? symbolsKey.split(',').filter(Boolean).map((s) => s.toUpperCase()) : []
    if (!syms.length) return
    const release = subscribeSymbols(syms)
    ensureCloseTimer()
    // trader-r2：订阅即预取，队列兜底漏网/429 重试。
    // 预取先标记 lastAttemptAt，队列同 tick 启动时看到「已尝试」自然让位。
    prefetchStockCloses(syms)
    void runQueue()
    // prefetch/runQueue 的同步段（把待拉 symbol 写入 refreshingSet + emit）先于本
    // effect 完成——那次 emit 发生时 onChange 尚未注册，必须补一次渲染让「更新中」
    // 立即可见（否则只有第一只完成时才重渲染，单只刷新时徽标永远看不到）
    setTick((n) => n + 1)
    const onChange = () => setTick((n) => n + 1)
    window.addEventListener(CLOSE_CHANGED, onChange)
    return () => {
      window.removeEventListener(CLOSE_CHANGED, onChange)
      release()
      ensureCloseTimer()
    }
  }, [symbolsKey])

  const closes: Record<string, StockClose> = {}
  for (const s of symbols) {
    const e = closeCache.get(s)
    if (e) closes[s] = e.close
  }
  const failed = symbols.filter((s) => closeFailed.has(s) && !closeCache.has(s))
  const refreshing = symbols.filter((s) => refreshingSet.has(s))
  return { closes, failed, refreshing, cooldownUntil: rateLimitUntil }
}
