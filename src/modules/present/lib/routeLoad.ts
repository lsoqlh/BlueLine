/**
 * 路由懒加载在途状态（用户实报「点『终端预览』→ URL 变 /v2 但内容不变」修复）。
 *
 * 根因：react-router v7 的导航状态更新包在 startTransition 里（v7 默认行为）——懒路由的
 * chunk 未就绪时 React 保留旧页面（按设计不显示 Suspense fallback，避免闪烁）。慢网/
 * 请求挂起时，URL 已经变了而画面纹丝不动，用户读作「点了没反应」；请求若一直挂起，
 * 这个状态可以无限持续。CDP Slow 3G 实测复现：/about 点「终端预览」后 3 秒内仍是
 * 关于页内容，URL 已是 /v2。
 *
 * 修复：lazyPage 的每次在途加载登记在这里，RouteLoadIndicator 订阅后渲染顶部进度条
 * （即时反馈「点击生效了，正在加载」）+ 超时重试横幅（挂起逃生）。store 极小、
 * 只读订阅（useSyncExternalStore），不进 newsStore、不引入新的全局状态层。 */
type RouteLoadSnapshot = { active: number; since: number }

const listeners = new Set<() => void>()
let active = 0
let since = 0
let snapshot: RouteLoadSnapshot = { active: 0, since: 0 }

function emit(): void {
  snapshot = { active, since }
  for (const l of listeners) l()
}

/** 懒路由模块开始加载（同一时刻多个 chunk 并发时只记首个的时间戳）。 */
export function beginRouteLoad(): void {
  if (active === 0) since = Date.now()
  active++
  emit()
}

/** 懒路由模块加载结束（成功/失败都要调，计数归零即隐藏进度条）。 */
export function endRouteLoad(): void {
  active = Math.max(0, active - 1)
  emit()
}

export function subscribeRouteLoad(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function routeLoadSnapshot(): RouteLoadSnapshot {
  return snapshot
}
