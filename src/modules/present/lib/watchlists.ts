/**
 * Watchlist（自选股清单）：按"真账号"设计——清单存服务端（watchlists 表），
 * 以本地 bl1_ 凭证的 SHA-256 为账号 key（x-bl-account 头），换设备导入凭证即可同步。
 * 本地 localStorage 作缓存/离线兜底；写操作防抖上传。 */

import { getStoredAccountHash } from './api.ts'

export interface Watchlist {
  id: string
  name: string
  tickers: string[]
}

const CHANGED_EVENT = 'blueline:watchlists-changed'
const cacheKey = (owner: string) => 'blueline.watchlists.' + (owner.slice(0, 24) || 'guest')
const activeKey = () => cacheKey(getStoredAccountHash()) + '.active'
type Snapshot = { lists: Watchlist[]; base?: Watchlist[] }

export function hasAccount(): boolean {
  return Boolean(getStoredAccountHash())
}

function read(owner: string): Snapshot {
  try {
    const data = JSON.parse(localStorage.getItem(cacheKey(owner)) ?? 'null')
    if (Array.isArray(data?.lists)) return data
  } catch { /* 离线兜底 */ }
  return { lists: [] }
}
export function loadCachedWatchlists(): Watchlist[] {
  return read(getStoredAccountHash()).lists
}

function saveCache(owner: string, state: Snapshot) {
  try { localStorage.setItem(cacheKey(owner), JSON.stringify(state)) } catch { return }
  emit()
}

function emit() {
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT))
}

export function onWatchlistsChanged(cb: () => void): () => void {
  const handler = () => cb()
  const storage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith('blueline.watchlists.') || event.key === 'blueline.auth') cb()
  }
  window.addEventListener(CHANGED_EVENT, handler)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(CHANGED_EVENT, handler)
    window.removeEventListener('storage', storage)
  }
}

let pushTimer: ReturnType<typeof setTimeout> | undefined
let active: AbortController | undefined
export function cancelWatchlistSync() {
  clearTimeout(pushTimer)
  active?.abort()
  active = undefined
  emit()
}

// 只把离线改动应用到当前账号的最新内容。保留同期在其他设备上增加的清单和股票。
function merge(remote: Watchlist[], base: Watchlist[], local: Watchlist[]): Watchlist[] {
  const lists = new Map(remote.map((l) => [l.id, l]))
  for (const b of base) if (!local.some((l) => l.id === b.id)) lists.delete(b.id)
  for (const l of local) {
    const before = base.find((b) => b.id === l.id)
    if (!before) { lists.set(l.id, l); continue }
    const current = lists.get(l.id)
    if (!current) continue
    const tickers = new Set(current.tickers)
    for (const t of before.tickers) if (!l.tickers.includes(t)) tickers.delete(t)
    for (const t of l.tickers) if (!before.tickers.includes(t)) tickers.add(t)
    lists.set(l.id, { ...current, name: l.name === before.name ? current.name : l.name, tickers: [...tickers] })
  }
  return [...lists.values()]
}

export async function syncWatchlistsFromServer(retry = true): Promise<Watchlist[] | null> {
  const owner = getStoredAccountHash()
  if (!owner) return null
  active?.abort()
  const controller = new AbortController()
  active = controller
  const { signal } = controller
  const current = () => !signal.aborted && getStoredAccountHash() === owner
  const headers = { 'x-bl-account': owner }
  try {
    const r = await fetch('/api/watchlists', { headers, signal, cache: 'no-store' })
    if (!r.ok || !current()) return null
    const data = await r.json()
    if (!current() || !Array.isArray(data?.lists)) return null
    const local = read(owner)
    let lists: Watchlist[] = data.lists
    if (local.base) {
      lists = merge(lists, local.base, local.lists)
      if (lists.length > 20 || lists.some((l) => l.tickers.length > 50)) return null
      const put = await fetch('/api/watchlists', {
        method: 'PUT', signal, headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lists, expectedLists: data.lists }),
      })
      if (current() && retry && put.status === 409) return syncWatchlistsFromServer(false)
      if (!current() || !put.ok) return null
      const after = read(owner)
      if (JSON.stringify(after) !== JSON.stringify(local)) {
        // 保存中发生新编辑，已提交版本成为下一次合并的基准。
        if (after.base) saveCache(owner, { lists: after.lists, base: local.lists })
        return null
      }
    }
    saveCache(owner, { lists })
    return lists
  } catch {
    return null // 保留本账号的离线改动，恢复网络时重试。
  }
}

function mutate(fn: (lists: Watchlist[]) => Watchlist[]) {
  const owner = getStoredAccountHash()
  const { lists, base } = read(owner)
  const next = fn(lists)
  saveCache(owner, owner ? { lists: next, base: base ?? lists } : { lists: next })
  if (owner) {
    clearTimeout(pushTimer)
    pushTimer = setTimeout(() => { if (getStoredAccountHash() === owner) void syncWatchlistsFromServer() }, 800)
  }
}

// 游客和升级前无法识别归属的记录必须由用户明确选择导入。
export function importGuestWatchlists(): boolean {
  if (!hasAccount()) return false
  const guest = [...read('').lists]
  try {
    const old = JSON.parse(localStorage.getItem('blueline.watchlists') ?? '[]')
    if (Array.isArray(old)) {
      for (const l of old) {
        if (typeof l?.id === 'string' && typeof l.name === 'string' && Array.isArray(l.tickers)
          && l.tickers.every((t: unknown) => typeof t === 'string') && !guest.some(g => g.id === l.id)) guest.push(l)
      }
    }
  } catch { /* 忽略损坏的旧缓存 */ }
  if (!guest.length || !window.confirm('确认将本机的游客和旧版自选清单添加到当前账号？共享设备的旧清单可能属于其他人。')) return false
  mutate((lists) => [...lists, ...guest.filter((g) => !lists.some((l) => l.id === g.id))])
  return true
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
    return localStorage.getItem(activeKey()) ?? ''
  } catch {
    return ''
  }
}

export function setActiveWatchlist(id: string) {
  try {
    localStorage.setItem(activeKey(), id)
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
