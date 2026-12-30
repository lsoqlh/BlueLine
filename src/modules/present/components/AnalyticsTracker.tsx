import { useEffect, useMemo } from 'react'
import { useLocation } from 'react-router'
import { getAdminToken } from '@/modules/present/lib/api'
import { usePageAnalytics } from './usePageAnalytics'

/**
 * 北极星事件：只埋三类产品漏斗事件，复用 `POST /api/analytics/event`。
 * - `story_open`：进入 `/story/:id`
 * - `evidence_click`：点击站内证据链接 `a[href^="/event/"]` 或 `[data-evidence-link]`
 * - `verdict_view`：进入 `/forecast`
 *
 * 用**全局委托**监听（document 捕获阶段），不改 StoryPage/TodayPage；同一会话同名
 * 事件只发一次（sessionStorage），服务端另有唯一索引挡重放。
 * 上报的 path = `location.pathname`（react-router 给的值本身不含 query/fragment），
 * story_id 由服务端从 pathname 推导 —— 记录里不会出现 URL 参数。 */
type NorthStarEventName = 'story_open' | 'evidence_click' | 'verdict_view'

const NORTH_STAR_SENT_PREFIX = 'blueline.northstar.sent.'

function hasSentNorthStar(name: NorthStarEventName): boolean {
  try {
    return sessionStorage.getItem(`${NORTH_STAR_SENT_PREFIX}${name}`) === '1'
  } catch {
    return false
  }
}

function markNorthStarSent(name: NorthStarEventName) {
  try {
    sessionStorage.setItem(`${NORTH_STAR_SENT_PREFIX}${name}`, '1')
  } catch {
    // sessionStorage 被禁（隐私模式）时退化为「每次都发」，服务端唯一索引仍会去重。
  }
}

function sendNorthStarEvent(name: NorthStarEventName, path: string, sessionId: string) {
  const payload = JSON.stringify({ name, path, sessionId })
  fetch('/api/analytics/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    keepalive: true,
  }).catch(() => null)
}

function sendOncePerSession(name: NorthStarEventName, path: string, sessionId: string) {
  if (hasSentNorthStar(name)) return
  markNorthStarSent(name)
  sendNorthStarEvent(name, path, sessionId)
}

export default function AnalyticsTracker() {
  const path = useLocation().pathname
  const isAdmin = useMemo(() => Boolean(getAdminToken()), [])
  const sessionId = usePageAnalytics(path, isAdmin)

  // 北极星：story_open / verdict_view —— 按路径进入触发，同会话各只发一次。
  useEffect(() => {
    if (!sessionId) return
    if (/^\/story\/[^/]+\/?$/.test(path)) sendOncePerSession('story_open', path, sessionId)
    if (/^\/forecast\/?$/.test(path)) sendOncePerSession('verdict_view', path, sessionId)
  }, [path, sessionId])

  // 北极星：evidence_click —— 全局委托，不依赖页面组件带 data 属性（有 href 即可）。
  useEffect(() => {
    if (!sessionId) return
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const link = target.closest('a[href^="/event/"], [data-evidence-link]')
      if (!link) return
      sendOncePerSession('evidence_click', path, sessionId)
    }
    // 捕获阶段：即使页面 handler 里 stopPropagation 也能看到这次点击。
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [path, sessionId])

  return null
}
