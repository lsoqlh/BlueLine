import { useEffect, useMemo, useState } from 'react'
import { getConsent, onConsentChange, type ConsentState } from '@/modules/present/lib/consent'
import { getSessionId, sendAnalytics } from '@/modules/present/lib/analytics'

/**
 * 薄壳页的访客统计。
 *
 * 背景：`/news` 原先零埋点 ⇒ 对 `产品指标` 的 ** 触达闸门零贡献**，
 * "上线 4 周后仍测不出可区分于自测的回访"。本组件让该入口可测。
 *
 * 纪律（与 App 的 `AnalyticsTracker` 同一口径，代码共用 `src/modules/present/lib/analytics.ts`）：
 * ① **同意门前置**：未表态/已拒绝 ⇒ 不建会话号、不发请求；点「接受」后**当次会话立即生效**；
 * ② 无路由依赖（薄壳无 Router）⇒ path 由调用方传入（本页恒为 `/news`）；
 * ③ 管理员令牌持有者不计入（与 App 同口径，此处不引 `@/lib/api` 以免把 store 依赖带进薄壳——
 * 薄壳没有 store，判定改用 localStorage 里是否存在管理员令牌，语义等价）。 */
export default function IslandAnalytics({ path }: { path: string }) {
  const [consent, setConsentState] = useState<ConsentState>(() => getConsent())
  useEffect(() => onConsentChange(setConsentState), [])
  const isAdmin = useMemo(() => {
    try {
      // 与 src/modules/present/lib/api.ts 的存键同源：存在令牌即视为站长本人（App 侧同口径）
      return Object.keys(localStorage).some((k) => k.startsWith('blueline.admin'))
    } catch {
      return false
    }
  }, [])
  const enabled = consent === 'granted' && !isAdmin
  const sessionId = useMemo(() => (enabled ? getSessionId() : null), [enabled])

  useEffect(() => {
    if (!enabled || !sessionId) return
    sendAnalytics('pageview', path, sessionId)
  }, [enabled, path, sessionId])

  useEffect(() => {
    if (!enabled || !sessionId) return
    const ping = () => {
      if (document.visibilityState === 'visible') sendAnalytics('heartbeat', path, sessionId)
    }
    const timer = window.setInterval(ping, 60_000)
    document.addEventListener('visibilitychange', ping)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', ping)
    }
  }, [enabled, path, sessionId])

  return null
}
