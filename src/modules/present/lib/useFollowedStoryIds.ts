import { useEffect, useMemo, useState } from 'react'
import type { Story } from '@/types/news'
import { loadFollows, followedStoryIdsWithWatchlists } from '@/modules/present/lib/follows'
import { loadCachedWatchlists, onWatchlistsChanged, type Watchlist } from '@/modules/present/lib/watchlists'

/** 响应式「我的关注」id 集合：follows 关注专题 ∪ watchlists 自选个股（读时并入）。
 * 订阅 follows / watchlists / storage 三路变化，替代各组件只读一次 loadFollows 的陈旧写法。 */
export function useFollowedStoryIds(stories: Story[]): Set<string> {
  const [follows, setFollows] = useState<string[]>(() => loadFollows())
  const [watchlists, setWatchlists] = useState<Watchlist[]>(() => loadCachedWatchlists())

  useEffect(() => {
    const refresh = () => {
      setFollows(loadFollows())
      setWatchlists(loadCachedWatchlists())
    }
    window.addEventListener('blueline:follows-changed', refresh)
    const offWatch = onWatchlistsChanged(refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener('blueline:follows-changed', refresh)
      offWatch()
      window.removeEventListener('storage', refresh)
    }
  }, [])

  return useMemo(() => followedStoryIdsWithWatchlists(stories, follows, watchlists), [stories, follows, watchlists])
}
