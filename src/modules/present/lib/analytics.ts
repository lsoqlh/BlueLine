/**
 * 访客统计的**发送侧**（抽出，供 App 与 `/news` 薄壳共用）。
 *
 * 为什么抽出来：App 的 `AnalyticsTracker` 依赖 react-router 的 `useLocation`，而 `/news` 是**独立入口**
 * （无 Router）⇒ 薄壳无法复用它。抽出无路由依赖的发送侧后，两边共用**同一套**会话号口径、设备判定、
 * 上报端点与同意门（`src/modules/present/lib/consent.ts`），避免"两套埋点各写一份"。
 *
 * 同意门纪律（不变）：**未表态或已拒绝 ⇒ 不建会话号（不写 localStorage）、不发任何请求**；
 * 由调用方在 `enabled` 为真时才调用本模块。 */
export const SESSION_KEY = 'blueline.analytics.session'

export function randomSessionId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().replace(/-/g, '')
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
}

export function getSessionId() {
  try {
    const existing = localStorage.getItem(SESSION_KEY)
    if (existing) return existing
    const next = randomSessionId()
    localStorage.setItem(SESSION_KEY, next)
    return next
  } catch {
    return randomSessionId()
  }
}

export function deviceKind() {
  const ua = navigator.userAgent.toLowerCase()
  if (/ipad|tablet/.test(ua)) return 'tablet'
  if (/mobile|android|iphone|ipod/.test(ua)) return 'mobile'
  return 'desktop'
}

export function sendAnalytics(type: 'pageview' | 'heartbeat', path: string, sessionId: string) {
  const payload = JSON.stringify({
    type,
    path,
    sessionId,
    referrer: document.referrer,
    device: deviceKind(),
    language: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
  const blob = new Blob([payload], { type: 'application/json' })
  if (navigator.sendBeacon('/api/analytics/event', blob)) return
  fetch('/api/analytics/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    keepalive: true,
  }).catch(() => null)
}
