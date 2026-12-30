import { useEffect, useState } from 'react'
import { loadFollows } from '@/modules/present/lib/follows'

/** 响应式读取本地关注的专题 id 集合（跟随 blueline:follows-changed / storage 变化）。
 * 替代各组件自己 `useState( => new Set(loadFollows))` 只读一次、不订阅的陈旧写法。 */
export function useFollows(): Set<string> {
  const [followedIds, setFollowedIds] = useState<Set<string>>(() => new Set(loadFollows()))

  useEffect(() => {
    const refresh = () => setFollowedIds(new Set(loadFollows()))
    window.addEventListener('blueline:follows-changed', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener('blueline:follows-changed', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  return followedIds
}
