import { useMemo } from 'react'
import { usePageAnalytics } from '../usePageAnalytics'

export default function IslandAnalytics({ path }: { path: string }) {
  const isAdmin = useMemo(() => {
    try {
      // 与 src/modules/present/lib/api.ts 的存键同源：存在令牌即视为站长本人（App 侧同口径）
      return Object.keys(localStorage).some((k) => k.startsWith('blueline.admin'))
    } catch {
      return false
    }
  }, [])
  usePageAnalytics(path, isAdmin)
  return null
}
