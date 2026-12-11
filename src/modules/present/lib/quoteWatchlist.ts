const KEY = 'blueline.quoteWatchlist'

/** 行情收藏（期货 + 现货品种，key 用 symbol 或现货 name）：本地偏好，收藏的置顶。 */
export function loadQuoteWatchlist(): string[] {
  try {
    const raw = localStorage.getItem(KEY)
    const ids = raw ? JSON.parse(raw) : []
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function saveQuoteWatchlist(ids: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...new Set(ids)]))
  } catch {
    /* local preference only */
  }
}

export function toggleQuoteWatch(id: string): string[] {
  const current = loadQuoteWatchlist()
  const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
  saveQuoteWatchlist(next)
  window.dispatchEvent(new CustomEvent('blueline:quote-watch-changed', { detail: next }))
  return next
}

export function isQuoteWatched(id: string): boolean {
  return loadQuoteWatchlist().includes(id)
}
