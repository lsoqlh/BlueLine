import { useEffect, useState } from 'react'
import { getAdminToken } from '@/modules/present/lib/api'
import { loadAuth, type AuthRecord } from '@/modules/present/lib/auth'

/**
 * 响应式读取本地登录态（管理员令牌 + 本地账号）。
 * 登录/登出/创建账号时由 setAdminToken/createAccount/clearAccount 派发
 * 'blueline:auth-changed'，本 hook 监听后刷新；跨标签页由 storage 事件兜底。
 * 替代各组件 render 里直接读 localStorage（那种写法登录后要 remount 才刷新）。 */
export function useAuth(): { isAdmin: boolean; account: AuthRecord | null } {
  const [isAdmin, setIsAdmin] = useState(() => Boolean(getAdminToken()))
  const [account, setAccount] = useState<AuthRecord | null>(() => loadAuth())

  useEffect(() => {
    const sync = () => {
      setIsAdmin(Boolean(getAdminToken()))
      setAccount(loadAuth())
    }
    window.addEventListener('blueline:auth-changed', sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('blueline:auth-changed', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  return { isAdmin, account }
}
