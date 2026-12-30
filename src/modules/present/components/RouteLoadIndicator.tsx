/**
 * 路由加载指示器（见 lib/routeLoad.ts）：
 * - 懒路由 chunk 在途 → 顶部 2px 进度条 + 一句平静的「正在打开页面…」；
 *   旧页面被保留时，这是读者能看到的「点击生效了」信号。
 * - 超过 10 秒仍未就绪 → 底部恢复提示条：可以继续等待，或重新加载当前页
 *   （不自动刷新，避免打断只是慢的加载）。
 * 只在有在途加载时挂 DOM（零加载零节点，不影响页面布局）。
 * 可见文案不暴露路径、秒数或内部请求细节；语义交给 role/aria-live。
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { routeLoadSnapshot, subscribeRouteLoad } from '@/modules/present/lib/routeLoad'

/** 超时阈值：正常加载（含慢网）远快于此；到点说明请求很可能挂起 */
const STUCK_MS = 10_000

export default function RouteLoadIndicator() {
  const snap = useSyncExternalStore(subscribeRouteLoad, routeLoadSnapshot, routeLoadSnapshot)
  const active = snap.active > 0
  const [now, setNow] = useState(0)
  // 「继续等待」只收本次加载的提示条（键 = 本次加载起点）：下一次导航重新计。
  const [waivedSince, setWaivedSince] = useState(0)

  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])

  if (!active) return null
  const elapsedMs = now > 0 ? now - snap.since : 0
  const stuck = now > 0 && elapsedMs > STUCK_MS && waivedSince !== snap.since

  return (
    <>
      <div
        role="progressbar"
        aria-label="页面加载中"
        className="pointer-events-none fixed inset-x-0 top-0 z-[90] h-[3px] overflow-hidden bg-ink/15"
      >
        <div className="h-full w-1/3 animate-route-load bg-ink" />
      </div>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-route-loading
        className="pointer-events-none fixed left-1/2 top-2 z-[90] -translate-x-1/2 whitespace-nowrap border border-rule bg-paper2 px-3 py-1 text-[12px] text-ink shadow-lg"
      >
        正在打开页面…
      </div>
      {stuck && (
        <div
          role="alert"
          className="fixed inset-x-3 bottom-3 z-[90] mx-auto flex max-w-md flex-col gap-3 border border-rule bg-paper2 p-4 text-[13px] leading-[1.65] text-ink shadow-2xl sm:flex-row sm:items-center"
        >
          <div className="min-w-0 flex-1">
            <div className="font-semibold">页面打开得比平时久</div>
            <div className="mt-1 text-ink2">
              可能是网络较慢或服务正忙。可以再等一会儿，或重新加载页面。
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setWaivedSince(snap.since)}
              className="min-h-11 border border-rule bg-paper px-3 py-1.5 font-semibold text-ink transition hover:bg-paper2"
            >
              继续等待
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="min-h-11 border border-ink bg-paper px-3 py-1.5 font-semibold text-ink transition hover:bg-paper2"
            >
              重新加载
            </button>
          </div>
        </div>
      )}
    </>
  )
}
