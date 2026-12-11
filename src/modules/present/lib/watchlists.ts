/**
 * Watchlist（自选股清单）：按"真账号"设计——清单存服务端（watchlists 表），
 * 以本地 bl1_ 凭证的 SHA-256 为账号 key（x-bl-account 头），换设备导入凭证即可同步。
 * 本地 localStorage 作缓存/离线兜底；写操作防抖上传。 */

import { loadAuth } from './auth'

export interface Watchlist {
  id: string
  name: string
  tickers: string[]
}

const CACHE_KEY = 'blueline.watchlists'
const ACTIVE_KEY = 'blueline.watchlists.active'
const CHANGED_EVENT = 'blueline:watchlists-changed'

export function hasAccount(): boolean {
  return Boolean(loadAuth()?.hash)
}

function accountHeaders(): Record<string, string> {
  const hash = loadAuth()?.hash
  return hash ? { 'x-bl-account': hash } : {}
}

export function loadCachedWatchlists(): Watchlist[] {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    const lists = raw ? JSON.parse(raw) : []
    return Array.isArray(lists) ? lists.filter((l) => l?.id && Array.isArray(l.tickers)) : []
  } catch {
    return []
  }
}

function saveCache(lists: Watchlist[]) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(lists))
  } catch {
    /* local only */
  }
}

function emit() {
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT))
}

export function onWatchlistsChanged(cb: () => void): () => void {
  const handler = () => cb()
  window.addEventListener(CHANGED_EVENT, handler)
  return () => window.removeEventListener(CHANGED_EVENT, handler)
}

/** 从服务端拉取（成功则覆盖本地缓存）。未登录/失败返回 null，调用方回退缓存。 */
export async function syncWatchlistsFromServer(): Promise<Watchlist[] | null> {
  if (!hasAccount()) return null
  try {
    const r = await fetch('/api/watchlists', { headers: accountHeaders() })
    if (!r.ok) return null
    const out = await r.json()
    const serverLists = (out.lists ?? []) as Watchlist[]
    // 账号首次登录：服务器是空的、本地游客态已有清单 → 把本地推上去，别让用户觉得"数据丢了"。
    const local = loadCachedWatchlists()
    if (serverLists.length === 0 && local.length > 0) {
      saveCache(local)
      await fetch('/api/watchlists', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...accountHeaders() },
        body: JSON.stringify({ lists: local }),
      }).catch(() => {})
      emit()
      return local
    }
    saveCache(serverLists)
    emit()
    return serverLists
  } catch {
    return null
  }
}

let pushTimer: ReturnType<typeof setTimeout> | null = null
function schedulePush(lists: Watchlist[]) {
  if (!hasAccount()) return
  if (pushTimer) clearTimeout(pushTimer)
  pushTimer = setTimeout(() => {
    fetch('/api/watchlists', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...accountHeaders() },
      body: JSON.stringify({ lists }),
    }).catch(() => {
      /* 下次变更时再试 */
    })
  }, 800)
}

function mutate(fn: (lists: Watchlist[]) => Watchlist[]) {
  const next = fn(loadCachedWatchlists())
  saveCache(next)
  schedulePush(next)
  emit()
}

export const DEFAULT_LIST_NAME = '默认自选'

export function createWatchlist(name: string): Watchlist {
  const list: Watchlist = { id: `wl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name: name.trim().slice(0, 30) || DEFAULT_LIST_NAME, tickers: [] }
  mutate((lists) => [...lists, list])
  setActiveWatchlist(list.id)
  return list
}

export function renameWatchlist(id: string, name: string) {
  mutate((lists) => lists.map((l) => (l.id === id ? { ...l, name: name.trim().slice(0, 30) || l.name } : l)))
}

export function deleteWatchlist(id: string) {
  mutate((lists) => lists.filter((l) => l.id !== id))
  if (getActiveWatchlistId() === id) setActiveWatchlist(loadCachedWatchlists()[0]?.id ?? '')
}

/** 从所有清单移除某 ticker（个股收藏取消的唯一入口：关注列表里的自选个股 ✕ 用这个）。 */
export function removeTickerFromWatchlists(ticker: string): void {
  const t = ticker.toUpperCase()
  mutate((lists) => lists.map((l) => ({ ...l, tickers: l.tickers.filter((x) => x !== t) })))
}

/** 切换某 ticker 在指定清单中的存在性；返回切换后是否在内。 */
export function toggleTickerInWatchlist(ticker: string, listId: string): boolean {
  const t = ticker.toUpperCase()
  let inside = false
  mutate((lists) =>
    lists.map((l) => {
      if (l.id !== listId) return l
      inside = !l.tickers.includes(t)
      return { ...l, tickers: inside ? [...l.tickers, t] : l.tickers.filter((x) => x !== t) }
    }),
  )
  return inside
}

export function getActiveWatchlistId(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY) ?? ''
  } catch {
    return ''
  }
}

export function setActiveWatchlist(id: string) {
  try {
    localStorage.setItem(ACTIVE_KEY, id)
  } catch {
    /* ignore */
  }
  emit()
}

export function getActiveWatchlist(): Watchlist | null {
  const lists = loadCachedWatchlists()
  const active = getActiveWatchlistId()
  return lists.find((l) => l.id === active) ?? lists[0] ?? null
}
