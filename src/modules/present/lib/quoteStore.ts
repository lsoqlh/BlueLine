/**
 * 行情数据共享缓存层（期货 / 现货）——独立的轻量数据层，不进 NewsProvider / /api/state。
 *
 * 为什么独立：价格是高频易变字段，塞进 /api/state 会触发前端 storySignature 重算 →
 * 回传循环（既有正确决策，见 server/access.mjs 与 TickerTape 注释）。所以这里照
 * watchlists.ts 的「模块级缓存 + CustomEvent 广播 + hook 订阅」模式自建一层：
 *
 * - 模块级 Map 缓存：不随组件卸载消失，切页/刷新不再重拉、先空白；
 * - sessionStorage 快照：首次成功 fetch 后写 `blueline:quotes-cache` / `blueline:spot-cache`，
 * 模块加载时同步恢复 → 首屏先渲染旧值，后台再拉新；
 * - 全局轮询 timer（订阅者引用计数）：有组件订阅才跑，全部卸载即停。 */

import { useEffect, useState } from 'react'

// ── 类型 ────────────────────────────────────────────────────────────────────

export interface Quote {
  symbol: string
  name?: string | null
  price: number | null
  changePct: number | null
}

export interface SpotItem {
  name: string
  label: string
  price: number | null
  change: number | null
  unit: string | null
  date: string | null
  /** 现货源短名（三大新源接入：Mysteel/生意社/FRED；ccmn 项无此字段） */
  source?: string
  /** 口径标注文案（如「WTI Cushing 现货 · FRED · 滞后数日」；ccmn 项无此字段） */
  note?: string
}

/** /api/spot 的 down 占位项：源熔断/失败且无旧值可显示时，
 * 服务端不再静默缺席，改在 down 数组下发 { ref, source, note }——前端据此渲染
 * 「数据源暂时故障」，与「数据源未覆盖」（永久无源）区分。 */
export interface SpotDownItem {
  ref: string
  source?: string
  note?: string
}

// ── 旋钮 ────────────────────────────────────────────────────────────────────

const QUOTES_POLL_MS = 60_000 // 实时行情 60s 刷新（与服务端 30s TTL 对齐）
const SPOT_POLL_MS = 30 * 60_000 // 现货日更，30 分钟刷一次足够
const QUOTE_STALE_MS = 3 * 60_000 // 超过 3 分钟没刷新即标注「最后更新 X 分钟前」
const SERVER_SYMBOL_CAP = 60 // /api/quotes 单次最多 60 个 symbol（服务端硬截断）
// B5 行情专项（用户报港股/ASX 行情不显示/加载中）：fetch 无超时会让上游（Yahoo）挂起时
// 订阅方永远停在「加载中」——加超时中止，超时保留旧值（快照/上一轮报价），
// 下一轮轮询（60s）自动重试，不再无限转圈。
const QUOTES_FETCH_TIMEOUT_MS = 12_000

// ── 模块级缓存（不随组件卸载消失）─────────────────────────────────────────

interface QuoteEntry {
  quote: Quote
  at: number // epoch ms：抓取时间，用于陈旧标注
}

const quotesCache = new Map<string, QuoteEntry>()
/** 最近一次拉取失败（HTTP 429/5xx、网络错误或超时）的 symbol 集合——与「服务端确实无此品种
 * 报价」区分：前者是「行情暂不可用，稍后重试」，后者是「暂无行情数据」。仅会话内有效，
 * 下一轮轮询（60s）成功即清除。 */
const quoteFailed = new Set<string>()
/** 每 symbol 最近一次尝试拉取时间（成功/失败都记）：失败退避闸——快速切页反复挂载
 * （每次订阅都触发 refreshQuotes）会把失败的品种反复打上游放大限流，这里限制
 * 失败后 60s 内不因重挂载重发（轮询 timer 不受影响，仍按 60s 节奏重试）。
 * trader 「页面内 60s 结果复用」。 */
const quoteAttemptAt = new Map<string, number>()
let spotCache: { items: SpotItem[]; down: SpotDownItem[]; at: number } | null = null
/** 现货最近一次尝试拉取时间（同上款失败退避闸：/api/spot 失败且无旧值时快速切页
 * 不再反复打上游，60s 后才重发）。 */
let spotAttemptAt = 0

// ── sessionStorage 快照 ─────────────────────────────────────────────────────

const QUOTES_SS_KEY = 'blueline:quotes-cache'
const SPOT_SS_KEY = 'blueline:spot-cache'

function restoreQuotes(): void {
  try {
    const raw = sessionStorage.getItem(QUOTES_SS_KEY)
    if (!raw) return
    const data = JSON.parse(raw) as { entries?: Record<string, { q: Quote; at?: number }> }
    for (const [sym, e] of Object.entries(data?.entries ?? {})) {
      if (!e?.q) continue
      quotesCache.set(sym, { quote: e.q, at: typeof e.at === 'number' ? e.at : 0 })
    }
  } catch {
    /* ignore */
  }
}

function restoreSpot(): void {
  try {
    const raw = sessionStorage.getItem(SPOT_SS_KEY)
    if (!raw) return
    const data = JSON.parse(raw) as { items?: SpotItem[]; down?: SpotDownItem[]; at?: number }
    if (Array.isArray(data?.items)) spotCache = { items: data.items, down: Array.isArray(data?.down) ? data.down : [], at: typeof data.at === 'number' ? data.at : 0 }
  } catch {
    /* ignore */
  }
}

function persistQuotes(): void {
  try {
    const entries: Record<string, { q: Quote; at: number }> = {}
    for (const [sym, e] of quotesCache) entries[sym] = { q: e.quote, at: e.at }
    sessionStorage.setItem(QUOTES_SS_KEY, JSON.stringify({ savedAt: Date.now(), entries }))
  } catch {
    /* local only */
  }
}

function persistSpot(): void {
  try {
    if (spotCache) sessionStorage.setItem(SPOT_SS_KEY, JSON.stringify({ items: spotCache.items, down: spotCache.down, at: spotCache.at }))
  } catch {
    /* local only */
  }
}

// 模块加载时同步恢复旧值（首屏立即有数据，不空白等待）
if (typeof window !== 'undefined') {
  restoreQuotes()
  restoreSpot()
}

// ── 广播 ────────────────────────────────────────────────────────────────────

const QUOTES_CHANGED = 'blueline:quotes-changed'
const SPOT_CHANGED = 'blueline:spot-changed'

function emitQuotes(): void {
  window.dispatchEvent(new CustomEvent(QUOTES_CHANGED))
}
function emitSpot(): void {
  window.dispatchEvent(new CustomEvent(SPOT_CHANGED))
}

// ── 订阅注册表 + 引用计数轮询 ────────────────────────────────────────────────

interface QuoteSub {
  symbols: string[]
  wantNames: boolean
}
const quoteSubs = new Set<QuoteSub>()
let spotSubs = 0

let quoteTimer: ReturnType<typeof setInterval> | null = null
let spotTimer: ReturnType<typeof setInterval> | null = null

let quoteInflight = false
let quoteRerun = false
let spotInflight = false
let lastQuoteFetchAt = 0

function quoteUnion(): { symbols: string[]; wantNames: boolean } {
  const set = new Set<string>()
  let wantNames = false
  for (const s of quoteSubs) {
    for (const sym of s.symbols) set.add(sym)
    if (s.wantNames) wantNames = true
  }
  return { symbols: [...set], wantNames }
}

function chunked<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

async function refreshQuotes(): Promise<void> {
  // 有请求正在飞：标记「需要重跑」，待其结束再拉一次最新 union（多个订阅者在同一
  // commit 内先后注册，首个 fetch 抓到的 union 可能偏小，不能漏掉后注册者的品种）。
  if (quoteInflight) {
    quoteRerun = true
    return
  }
  const { symbols, wantNames } = quoteUnion()
  if (!symbols.length) return
  quoteInflight = true
  try {
    const at = Date.now()
    const names = wantNames ? '1' : '0'
    for (const chunk of chunked(symbols, SERVER_SYMBOL_CAP)) {
      for (const s of chunk) quoteAttemptAt.set(s, at)
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), QUOTES_FETCH_TIMEOUT_MS)
      try {
        const r = await fetch(`/api/quotes?symbols=${encodeURIComponent(chunk.join(','))}&names=${names}`, { signal: ac.signal })
        const d = await r.json().catch(() => null)
        if (!r.ok) {
          // 429 限流/5xx：这批 symbol 标记「暂不可用」（与「无此品种报价」区分），下轮轮询重试
          for (const s of chunk) quoteFailed.add(s)
          continue
        }
        for (const q of (d?.quotes ?? []) as Quote[]) {
          if (q?.symbol) {
            quotesCache.set(q.symbol, { quote: q, at })
            quoteFailed.delete(q.symbol)
          }
        }
      } catch {
        /* 行情失败/超时静默，保留旧数据（snapshot 兜底 + 下轮轮询重试） */
        for (const s of chunk) quoteFailed.add(s)
      } finally {
        clearTimeout(timer)
      }
    }
    lastQuoteFetchAt = at
    persistQuotes()
    emitQuotes()
  } catch {
    /* 行情失败静默，保留旧数据 */
  } finally {
    quoteInflight = false
    if (quoteRerun) {
      quoteRerun = false
      void refreshQuotes()
    }
  }
}

async function refreshSpot(): Promise<void> {
  if (spotInflight) return
  spotInflight = true
  try {
    const r = await fetch('/api/spot')
    const d = await r.json()
    spotCache = {
      items: (d?.spot ?? []) as SpotItem[],
      down: (Array.isArray(d?.down) ? d.down : []) as SpotDownItem[],
      at: Date.now(),
    }
    persistSpot()
    emitSpot()
  } catch {
    /* 现货失败静默，保留旧数据 */
  } finally {
    spotAttemptAt = Date.now()
    spotInflight = false
  }
}

function ensureQuoteTimer(): void {
  const active = quoteSubs.size > 0
  if (active && quoteTimer == null) {
    quoteTimer = setInterval(() => {
      void refreshQuotes()
    }, QUOTES_POLL_MS)
  } else if (!active && quoteTimer != null) {
    clearInterval(quoteTimer)
    quoteTimer = null
  }
}

function ensureSpotTimer(): void {
  if (spotSubs > 0 && spotTimer == null) {
    spotTimer = setInterval(() => {
      void refreshSpot()
    }, SPOT_POLL_MS)
  } else if (spotSubs <= 0 && spotTimer != null) {
    clearInterval(spotTimer)
    spotTimer = null
  }
}

// ── hooks ───────────────────────────────────────────────────────────────────

export interface UseQuotesResult {
  /** symbol → 报价（可能来自模块缓存/sessionStorage 快照，后台仍在拉新） */
  quotes: Record<string, Quote>
  /** 所请求品种中最新一条的抓取时间（epoch ms）；从未命中过为 null */
  fetchedAt: number | null
  /** 本次订阅品种中最近一次拉取失败（429/超时）的 symbol——用于「行情暂不可用」诚实态 */
  failed: string[]
}

/** 订阅一组 symbol 的实时报价。组件只读缓存 + 触发共享拉取，自身不再 fetch/计时。
 * `names`：是否要服务端回填品种短名称（某组件所有 item 都自带 label 时为 false，省一次名称解析）。 */
export function useQuotes(symbols: string[], opts?: { names?: boolean }): UseQuotesResult {
  const symbolsKey = symbols.join(',')
  const wantNames = opts?.names ?? true
  const [, setTick] = useState(0)

  useEffect(() => {
    const syms = symbolsKey ? symbolsKey.split(',').filter(Boolean) : []
    if (!syms.length) return
    const sub: QuoteSub = { symbols: syms, wantNames }
    quoteSubs.add(sub)
    ensureQuoteTimer()
    // 后台拉新：有未命中缓存的品种，或上次成功抓取已超过一个轮询周期（含 sessionStorage 恢复后首拉）。
    // 失败退避：刚尝试过（60s 内）且仍无缓存的品种不因重挂载重发——
    // 快速切页不再把限流/失败的品种反复打上游（轮询 timer 按 60s 节奏重试不受影响）。
    const needFetch = syms.some((s) => !quotesCache.has(s) && Date.now() - (quoteAttemptAt.get(s) ?? 0) > QUOTES_POLL_MS)
    if (needFetch || Date.now() - lastQuoteFetchAt > QUOTES_POLL_MS) {
      void refreshQuotes()
    }
    const onChange = () => setTick((n) => n + 1)
    window.addEventListener(QUOTES_CHANGED, onChange)
    return () => {
      window.removeEventListener(QUOTES_CHANGED, onChange)
      quoteSubs.delete(sub)
      ensureQuoteTimer()
    }
  }, [symbolsKey, wantNames])

  const quotes: Record<string, Quote> = {}
  let fetchedAt: number | null = null
  for (const s of symbols) {
    const e = quotesCache.get(s)
    if (e) {
      quotes[s] = e.quote
      if (e.at > (fetchedAt ?? 0)) fetchedAt = e.at
    }
  }
  const failed = symbols.filter((s) => quoteFailed.has(s))
  return { quotes, fetchedAt, failed }
}

export interface UseSpotResult {
  items: SpotItem[]
  /** 熔断/失败品种占位（{ref, source, note}）——「数据源暂时故障」诚实态 */
  down: SpotDownItem[]
  /** 抓取时间（epoch ms）；从未成功抓取过为 null */
  fetchedAt: number | null
}

/** 订阅现货价（长江有色，日更）。单个端点整批返回，无 symbol 维度。 */
export function useSpot(): UseSpotResult {
  const [, setTick] = useState(0)

  useEffect(() => {
    spotSubs++
    ensureSpotTimer()
    // 失败退避：刚尝试过（60s 内）且无缓存时不因重挂载重发（快速切页
    // 不再反复打上游）；30 分钟轮询 timer 不受影响。
    const stale = !spotCache || Date.now() - spotCache.at > SPOT_POLL_MS
    if (stale && Date.now() - spotAttemptAt > QUOTES_POLL_MS) void refreshSpot()
    const onChange = () => setTick((n) => n + 1)
    window.addEventListener(SPOT_CHANGED, onChange)
    return () => {
      window.removeEventListener(SPOT_CHANGED, onChange)
      spotSubs--
      ensureSpotTimer()
    }
  }, [])

  return { items: spotCache?.items ?? [], down: spotCache?.down ?? [], fetchedAt: spotCache?.at ?? null }
}

// ── 陈旧标注 ────────────────────────────────────────────────────────────────

/** 「X 分钟前」人类可读年龄（1 分钟内=刚刚，<1 小时=分钟，<24 小时=小时，否则=天）。 */
export function ageLabel(at: number, now = Date.now()): string {
  const mins = Math.max(0, Math.floor((now - at) / 60_000))
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs} 小时前`
  return `${Math.floor(hrs / 24)} 天前`
}

/** 若抓取时间已超过阈值（可能是 sessionStorage 恢复的旧值 / 收盘后的最后成交价），
 * 返回「最后更新 X 分钟前」标注，否则 null。避免把旧值误当实时。 */
export function staleLabel(at: number | null, now = Date.now()): string | null {
  if (at == null || now - at <= QUOTE_STALE_MS) return null
  return `最后更新 ${ageLabel(at, now)}`
}
