import type { Story } from '@/types/news'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import type { Watchlist } from './watchlists'

const FOLLOW_KEY = 'blueline.followedStories'

export function loadFollows(): string[] {
  try {
    const raw = localStorage.getItem(FOLLOW_KEY)
    const ids = raw ? JSON.parse(raw) : []
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function saveFollows(ids: string[]): void {
  try {
    localStorage.setItem(FOLLOW_KEY, JSON.stringify([...new Set(ids)]))
  } catch {
    /* local preference only */
  }
}

export function isFollowedStory(id: string): boolean {
  return loadFollows().includes(id)
}

export function toggleFollowedStory(id: string): string[] {
  const current = loadFollows()
  const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
  saveFollows(next)
  window.dispatchEvent(new CustomEvent('blueline:follows-changed', { detail: next }))
  return next
}

/** ticker → 个股专题 id 的确定性映射（与 newsStore.ensureStockTopic / WatchlistPanel 同口径）。 */
export function stockStoryIdOf(ticker: string): string {
  return `stock-${ticker.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

/**
 * 读时并入：follows 的「关注专题」∪ watchlists 自选个股 → 统一的「我的关注」id 集合。
 * 个股收藏已迁入自选清单、不再进 follows，但「我的关注」「分析账本」仍要看到自选个股的
 * 预测（信息收集效率不倒退），故读时把自选 ticker 反查成个股专题 id 并入。
 * 只读不写：不写回 follows，也不碰 story 状态——绝不进 storySignature 回传循环。 */
export function followedStoryIdsWithWatchlists(stories: Story[], follows: string[], watchlists: Watchlist[]): Set<string> {
  const ids = new Set(follows.filter((id) => !id.startsWith('stock-')))
  const byTicker = new Map<string, string>()
  for (const s of stories) {
    if (storyKindOf(s) === 'stock' && s.tickers?.[0]) byTicker.set(s.tickers[0].toUpperCase(), s.id)
  }
  for (const l of watchlists) {
    for (const t of l.tickers) {
      const key = t.toUpperCase()
      ids.add(byTicker.get(key) ?? stockStoryIdOf(t))
    }
  }
  return ids
}
