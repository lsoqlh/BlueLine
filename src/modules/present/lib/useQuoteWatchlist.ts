import { useEffect, useState } from 'react'
import { loadQuoteWatchlist } from '@/modules/present/lib/quoteWatchlist'

/** 响应式读取本地收藏的行情品种集合（跟随 blueline:quote-watch-changed / storage 变化）。
 * 替代各组件自己 `useState( => new Set(loadQuoteWatchlist))` 只读一次、不订阅的陈旧写法——
 * 否则在期货板（QuotesBoard）点 ★ 收藏，现货板（SpotBoard）那份拷贝还是旧的，收藏「点了没反应」。 */
export function useQuoteWatchlist(): Set<string> {
  const [watched, setWatched] = useState<Set<string>>(() => new Set(loadQuoteWatchlist()))

  useEffect(() => {
    const refresh = () => setWatched(new Set(loadQuoteWatchlist()))
    window.addEventListener('blueline:quote-watch-changed', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener('blueline:quote-watch-changed', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  return watched
}
