/**
 * 路由加载指示器（用户实报「URL 变了但内容不变」修复，见 lib/routeLoad.ts）：
 * - 有懒路由 chunk 在途 → 顶部 2px 进度条（墨色，非语义色；导航反馈不是核对/链接语义，
 * 不占 blue）。React Router v7 的 transition 语义下旧页面会一直保留，这条细线是用户
 * 唯一能看到的「点击生效了」信号；
 * - 超过 10 秒仍未就绪 → 底部重试横幅（请求挂起/网络异常的逃生口，点击整页刷新到当前
 * URL；不自动刷新——自动刷新会打断可能只是慢的加载）。
 * 只在有在途加载时挂 DOM（零加载零节点，不影响任何页面的布局断言）。
 *
 * 导航停摆分析批（``）：
 * 实测（生产构建 + 500KB/s 限速）点「宏观」后 URL 在 **9ms** 内变 /macro，而正文在
 * **6,271ms** 后才换成宏观页——期间唯一反馈是这条 3px 细线（实测 t+30ms 出现）。根因是
 * 懒路由 chunk 请求排在启动期那批大请求后面等 socket（实测 MacroPage chunk 本体仅 1,091B，
 * 排队 5,831ms / 服务端 TTFB 2ms / 传输 88ms）⇒ 停顿时长由**排队**决定，与 chunk 大小无关。
 * 因此本批只改**反馈与语义**，不改加载时序（改时序要动 store/请求编排，风险另评）：
 * ① 顶部细线之外，增加一个**带目标页名的计时胶囊**（「正在打开「宏观」… 已 6 秒」）——
 * 旧页面被保留时，用户至少知道「点生效了、正在打开哪一页、等了多久」；
 * ② 10 秒横幅的措辞不再断言「可能是网络问题」（实测主因是本站在途请求排队，不是用户网络），
 * 并把动作从单一「整页刷新」改成「继续等待」为主、「重新加载整页」为显式逃生口——
 * 实测该停摆是**会自己结束的排队**，而整页刷新会丢掉已下的 /api/state 再排一次队。 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { routeLoadSnapshot, subscribeRouteLoad } from '@/modules/present/lib/routeLoad'

/** 超时阈值：正常 chunk 加载（含慢网）远快于此；到点说明请求很可能挂起 */
const STUCK_MS = 10_000

/** 在途导航的目标页名：直接读仍留在 DOM 里的顶部导航（旧页面被保留时导航还在），
 * 避免再维护一份 route→label 映射表（会与 TopNav.LINKS 双写）。取不到则回落到路径。
 *
 * ⚠ 目标路径必须读 `window.location`，**不能用 `useLocation`**：实测
 * react-router v7 把 location 状态更新包在 transition 里 ⇒ 懒路由 chunk 在途期间
 * `useLocation` 仍返回**旧**路径（首版实现因此把「宏观」显示成「今日」），而浏览器
 * 地址栏早已是新路径。地址栏才是用户此刻看到的东西，故以它为准。 */
function pendingLabel(): string {
  const pathname = typeof window === 'undefined' ? '/' : window.location.pathname
  try {
    const a = document.querySelector(`nav[aria-label="主导航"] a[href="${pathname}"]`)
    const t = a?.textContent?.trim()
    if (t) return t
  } catch {
    /* DOM 不可用（测试环境）：回落到路径 */
  }
  return pathname
}

export default function RouteLoadIndicator() {
  const snap = useSyncExternalStore(subscribeRouteLoad, routeLoadSnapshot, routeLoadSnapshot)
  const active = snap.active > 0
  const [now, setNow] = useState(0)
  // 「继续等待」只收本次加载的横幅（键 = 本次加载起点）：下一次导航重新计。
  const [waivedSince, setWaivedSince] = useState(0)

  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    // 500ms 而非 1000ms：计时胶囊上的秒数不该跳字，慢网下这条是用户唯一的进度感来源
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [active])

  if (!active) return null
  const elapsedMs = now > 0 ? now - snap.since : 0
  const elapsedS = Math.max(0, Math.round(elapsedMs / 1000))
  const stuck = now > 0 && elapsedMs > STUCK_MS && waivedSince !== snap.since
  const label = pendingLabel()

  return (
    <>
      <div
        role="progressbar"
        aria-label="页面加载中"
        className="pointer-events-none fixed inset-x-0 top-0 z-[90] h-[3px] overflow-hidden bg-ink/15"
      >
        <div className="h-full w-1/3 animate-route-load bg-ink" />
      </div>
      {/* 带页名与秒数的在途胶囊：旧页面被保留期间，这是「点了哪一页、等了多久」的唯一可读信号 */}
      <div
        role="status"
        aria-live="polite"
        data-route-loading
        className="pointer-events-none fixed left-1/2 top-2 z-[90] -translate-x-1/2 whitespace-nowrap border border-rule bg-paper2 px-3 py-1 text-[11px] text-ink shadow-lg"
      >
        正在打开「{label}」…
        <span className="ml-1 tabular-nums text-ink2">已 {elapsedS} 秒</span>
      </div>
      {stuck && (
        <div className="fixed inset-x-3 bottom-3 z-[90] mx-auto flex max-w-md items-center gap-3 border border-rule bg-paper2 p-3 text-[11px] text-ink shadow-2xl">
          <div className="min-w-0 flex-1">
            <div className="font-semibold">「{label}」仍未就绪（已 {elapsedS} 秒）</div>
            <div className="mt-0.5 text-ink2">
              目标页面的脚本或数据仍在下载；本站其它请求排队时会更慢，通常等下去就会到。
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setWaivedSince(snap.since)}
              className="border border-rule bg-paper px-3 py-1.5 font-semibold text-ink transition hover:bg-paper2"
            >
              继续等待
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="border border-ink bg-paper px-3 py-1.5 font-semibold text-ink transition hover:bg-paper2"
            >
              重新加载整页
            </button>
          </div>
        </div>
      )}
    </>
  )
}
