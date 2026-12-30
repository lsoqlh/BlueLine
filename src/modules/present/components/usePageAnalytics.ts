import { useEffect, useMemo, useState } from 'react'
import { getConsent, onConsentChange, type ConsentState } from '@/modules/present/lib/consent'
import { getSessionId, sendAnalytics } from '@/modules/present/lib/analytics'

// The news island has no router or store. Each entry point supplies its own admin check.
export function usePageAnalytics(path: string, isAdmin: boolean) {
  const [consent, setConsentState] = useState<ConsentState>(() => getConsent())
  useEffect(() => onConsentChange(setConsentState), [])
  const enabled = consent === 'granted' && !isAdmin
  const sessionId = useMemo(() => (enabled ? getSessionId() : null), [enabled])

  useEffect(() => {
    if (!sessionId) return
    sendAnalytics('pageview', path, sessionId)
  }, [path, sessionId])

  useEffect(() => {
    if (!sessionId) return
    const ping = () => {
      if (document.visibilityState === 'visible') sendAnalytics('heartbeat', path, sessionId)
    }
    const timer = window.setInterval(ping, 60_000)
    document.addEventListener('visibilitychange', ping)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', ping)
    }
  }, [path, sessionId])

  return sessionId
}
