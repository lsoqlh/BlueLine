/** 可选分析同意状态。
 *
 * 口径（实现单）：**同意前不写任何分析用 localStorage、不发任何 /api/analytics 请求**。
 * 本键自身属"功能性存储"（用于记住用户选择），不是追踪数据；拒绝态同样要持久化，
 * 否则每次刷新都会重复弹出。 */
export type ConsentState = 'granted' | 'denied' | 'unset'

export const CONSENT_KEY = 'blueline.consent.analytics'
const EVT = 'blueline:consent-changed'

export function getConsent(): ConsentState {
  try {
    const v = localStorage.getItem(CONSENT_KEY)
    return v === 'granted' || v === 'denied' ? v : 'unset'
  } catch {
    // 隐私模式 / 存储被禁：按未表态处理（不追踪）
    return 'unset'
  }
}

export function setConsent(v: 'granted' | 'denied'): void {
  try {
    localStorage.setItem(CONSENT_KEY, v)
  } catch {
    /* 存储不可用：本次会话内仍生效（横幅收起、埋点按当前态执行） */
  }
  window.dispatchEvent(new CustomEvent<ConsentState>(EVT, { detail: v }))
}

export function onConsentChange(cb: (v: ConsentState) => void): () => void {
  const handler = (e: Event) => cb((e as CustomEvent<ConsentState>).detail)
  window.addEventListener(EVT, handler)
  return () => window.removeEventListener(EVT, handler)
}
