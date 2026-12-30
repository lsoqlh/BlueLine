import { lazy, Suspense, useEffect, useLayoutEffect, type ComponentType, type ReactElement } from 'react'
import { Navigate, Routes, Route, useLocation } from 'react-router'
import { NewsProvider } from './modules/present/store/newsStore'
import { scopeForPath } from './modules/present/lib/stateView'
import { syncWatchlistsFromServer, cancelWatchlistSync } from './modules/present/lib/watchlists'
import { syncFollows, cancelFollowSync } from './modules/present/lib/follows'
import AnalyticsTracker from './modules/present/components/AnalyticsTracker'
import ConsentBanner from './modules/present/components/ConsentBanner'
import AppUpdateWatcher from './modules/present/components/AppUpdateWatcher'
import RouteLoadIndicator from './modules/present/components/RouteLoadIndicator'
import { beginRouteLoad, endRouteLoad } from './modules/present/lib/routeLoad'
import { ErrorBoundary } from './modules/present/components/ErrorBoundary'
import { MACRO_MODE } from './modules/present/lib/productMode'
import NotFound from './modules/present/pages/NotFound'
// `/` = 专题总览。**静态 import**（不是 lazy）——
// 首屏只需 main chunk 里这一个小页面，少一次 chunk 往返；本页不 import newsStore。
import StoryIndexPage from './modules/present/pages/StoryIndexPage'

/**
 * 懒路由工厂。 用户实报修复（「关于」→「终端预览」→ URL /v2 但内容不变）：
 * react-router v7 的导航在 startTransition 内——chunk 未就绪时 React 保留旧页面、不显示
 * fallback，慢网/挂起时用户看到「点了没反应」。每次在途加载登记到 lib/routeLoad，
 * RouteLoadIndicator 据此渲染顶部进度条与超时重试横幅（详见接口件注释）。
 * 失败路径保留既有 chunk-reload 兜底（部署换版后旧 chunk 404 → 整页刷新一次）。 */
function lazyPage<T extends { default: ComponentType<unknown> }>(loader: () => Promise<T>) {
  return lazy(() => {
    beginRouteLoad()
    return loader()
      .then((m) => {
        endRouteLoad()
        // 只有真实拿到新 chunk 才允许下一次失败再自动刷新。标记若留在 App mount
        // 清理，重载后的第二个坏 chunk 会再次 reload，形成整页刷新循环。
        try {
          sessionStorage.removeItem('blueline:chunk-reload')
        } catch {
          /* session storage may be unavailable */
        }
        return m
      })
      .catch((err) => {
        endRouteLoad()
        let shouldReload = false
        try {
          if (!sessionStorage.getItem('blueline:chunk-reload')) {
            sessionStorage.setItem('blueline:chunk-reload', '1')
            shouldReload = true
          }
        } catch {
          // 无法持久化“一次性”标记时宁可交给错误边界/手动重试，也不能冒险循环刷新。
        }
        if (shouldReload) window.location.reload()
        throw err
      })
  })
}

/**
 * 终端落地重定向（`/terminal` → `/terminal/hk?home=1`）：顺带在本次会话打「落地」标记，
 * FirstVisitGuide 据此只在**首访落地路径**上出现——直达个股/列表深链（分享链接、
 * 书签）不弹引导，用户带着目的来，不需要「这是什么站」。
 * 用 useLayoutEffect：先于 <Navigate> 的 useEffect 落标记（StrictMode 双跑幂等）。
 * 首访引导须不与现有布局冲突——首屏压缩闸（#forecast 顶 ≤800、stock 深链）在
 * verify-ui 里是硬断言，引导不能出现在深链上。
 *
 * `/` 不再走本重定向（改「专题总览」）；`/terminal` 保留概览落地，
 * `/terminal/hk` 及更深的选中态 URL 仍可直接深链（终端不删）。 */
function TerminalLandingRedirect() {
  useLayoutEffect(() => {
    try {
      sessionStorage.setItem('blueline:landed', '1')
    } catch {
      /* 隐私模式下不可写：引导条本次不出现（可接受的降级） */
    }
  }, [])
  // 「打开首页直接落到 /terminal/hk/stock/0005.HK」修正
  // `/terminal` 落地改为**类别概览**（`?home=1` = StockTerminal 的 home 态：
  // **URL 不进个股、但内部选中列表第一只把四栏渲染全**，见 StockTerminal 的 homePick 注释）。
  // 顶栏「终端」入口仍走 `/terminal/hk`（保留「恢复上次查看/取涨幅榜首只」行为），
  // 只有**终端入口**改为概览。
  return <Navigate to="/terminal/hk?home=1" replace />
}

const StoryPage = lazyPage(() => import('./modules/present/pages/StoryPage'))
const EventPage = lazyPage(() => import('./modules/present/pages/EventPage'))
const TodayPage = lazyPage(() => import('./modules/present/pages/TodayPage'))
const ForecastPage = lazyPage(() => import('./modules/present/pages/ForecastPage'))
const MarketsPage = lazyPage(() => import('./modules/present/pages/MarketsPage'))
const MacroPage = lazyPage(() => import('./modules/present/pages/MacroPage'))
const WatchlistPage = lazyPage(() => import('./modules/present/pages/WatchlistPage'))
const MapPage = lazyPage(() => import('./modules/present/pages/MapPage'))
const About = lazyPage(() => import('./modules/present/pages/About'))
const Methodology = lazyPage(() => import('./modules/present/pages/Methodology'))
const Legal = lazyPage(() => import('./modules/present/pages/Legal'))
const MagicLinkPage = lazyPage(() => import('./modules/present/pages/MagicLinkPage'))
const V2Page = lazyPage(() => import('./modules/present/pages/V2Page'))
const VirtualPortfolioPage = lazyPage(() => import('./modules/present/pages/VirtualPortfolioPage'))
const V2ForecastPage = lazyPage(() => import('./modules/present/pages/V2ForecastPage'))
const V2MarketsPage = lazyPage(() => import('./modules/present/pages/V2MarketsPage'))
const V2TerminalFullPage = lazyPage(() => import('./modules/present/pages/V2TerminalFull'))
// 四栏终端（阶段一新入口）：default 导出主框架；named StockAliasRedirect 是 /stock/:id 兼容别名
const StockTerminalPage = lazyPage(() => import('./modules/present/pages/StockTerminal'))
const StockAlias = lazy(() => import('./modules/present/pages/StockTerminal').then((m) => ({ default: m.StockAliasRedirect })))

/**
 * macro 形态的软下线落点。
 *
 * 这些路由**不删**（回滚到 `VITE_PRODUCT_MODE=full` 即原样复活），macro 下只把
 * 目标组件换成 `<Navigate replace to="/" />`：`replace` 保证浏览器后退栈里不留
 * 被下线页（旧链接/分享链接打开**最终 URL = `/`**，判据）；
 * 懒加载的页面组件在 macro 下因此根本不会被 import（chunk 不下载）。
 *
 * 覆盖：`/terminal/*`、`/v2/terminal/*`、`/v2/markets`、`/markets`、`/watchlist`、
 * `/portfolio/virtual`、`/stock/:id`。保留：`/`、`/today`、`/news`（独立入口
 * `dist/news.html`，不在本路由表内）、`/story/:id`、`/event/:id`、`/forecast`
 * （**可选预测**：路由不变、仍可直接深链，但不再作为默认入口/卖点）、
 * `/about`、`/methodology`、`/macro`（深链）、`/map`（深链）。 */
const macroOff = <Navigate replace to="/" />
const pageOrOff = (page: ReactElement) => (MACRO_MODE ? macroOff : page)

/** macro 软下线在 Provider 外短路，目标与下方 Routes 逐项一致；只改导航时机，不改路由口径。 */
function macroRedirectForPath(pathname: string): string | null {
  if (!MACRO_MODE) return null
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (path === '/macro') return '/today'
  if (path === '/v2/forecasts') return '/forecast'
  if (['/v2', '/markets', '/v2/markets', '/watchlist', '/portfolio/virtual'].includes(path)) return '/'
  if (
    path === '/terminal' || path.startsWith('/terminal/')
    || path === '/v2/terminal' || path.startsWith('/v2/terminal/')
    || /^\/stock\/[^/]+$/.test(path)
  ) return '/'
  return null
}

export default function App() {
  const location = useLocation()
  useEffect(() => {
    function reset() {
      cancelWatchlistSync()
      cancelFollowSync()
      void syncWatchlistsFromServer()
      void syncFollows()
    }
    const storage = (e: StorageEvent) => {
      if (e.key === 'blueline.auth' || e.key === null) reset()
    }
    reset()
    window.addEventListener('blueline:auth-changed', reset)
    window.addEventListener('online', reset)
    window.addEventListener('storage', storage)
    return () => {
      window.removeEventListener('blueline:auth-changed', reset)
      window.removeEventListener('online', reset)
      window.removeEventListener('storage', storage)
      cancelWatchlistSync()
      cancelFollowSync()
    }
  }, [])

  // 软下线页不做 full/lite 水合：先完成与原 Routes 相同的 replace 导航。
  const macroRedirect = macroRedirectForPath(location.pathname)
  if (macroRedirect) return <Navigate to={macroRedirect} replace />

  // ── `/` = 专题总览──────────────────────────────
  // **不挂 NewsProvider** 是本页「零 /api/state」的结构性保证：NewsProvider 挂载即
  // `fetch('/api/state')`（15MB raw），而新首页只需要 ~25KB 的 /api/stories/overview。
  // 这里在 Provider 之外单独渲染同一个壳（AnalyticsTracker/ConsentBanner/AppUpdateWatcher/
  // RouteLoadIndicator/ErrorBoundary），两棵树的全局组件集合一致，只是少了 store 水合。
  // 从 `/` 点任意 <Link> 进入其他路由时，location 变化 → 本分支切走 → NewsProvider 挂载，
  // 与既有点击/深链行为一致；返回 `/` 时 Provider 卸载（它只有只读轮询，无副作用需保留）。
  if (location.pathname === '/') {
    return (
      <div className="min-h-screen w-full overflow-x-clip bg-paper text-ink antialiased">
        <AnalyticsTracker />
        <ConsentBanner />
        <AppUpdateWatcher />
        <RouteLoadIndicator />
        <ErrorBoundary>
          <StoryIndexPage />
        </ErrorBoundary>
      </div>
    )
  }

  // 预览页自带查询；切回普通页面时重挂，避免继承空的 hydrated 状态。
  const scope = scopeForPath(location.pathname)
  const scopeKey = location.pathname.startsWith('/v2') ? 'v2' : scope.kind === 'story' ? `story:${scope.id}` : scope.kind

  return (
    <NewsProvider key={scopeKey} scope={scope}>
      <AnalyticsTracker />
      {/* 可选分析同意横幅：未表态时显示；同意前 AnalyticsTracker 不写存储、不发请求 */}
      <ConsentBanner />
      <AppUpdateWatcher />
      {/* overflow-x-clip 而非 hidden：hidden 会把本层变成滚动容器，杀死全站 position:sticky
 （事件页/专题页移动返回条吸顶因此失效）；clip 同样裁剪横向溢出且不建滚动容器 */}
      <div className="min-h-screen w-full overflow-x-clip bg-paper text-ink antialiased">
        {/* 懒路由在途反馈（顶部进度条 + 超时重试；无在途加载时零 DOM） */}
        <RouteLoadIndicator />
        <ErrorBoundary>
          <Suspense fallback={<div className="px-4 py-6 text-sm text-ink2">加载中...</div>}>
            <Routes>
              {/* `/` 专题总览（App 顶部已短路，不挂 NewsProvider；此处保留路由定义，
 供未来若移除短路分支时仍有正确落点）。 */}
              <Route path="/" element={<StoryIndexPage />} />
              {/* 终端主路径不带分类（用户手输 /terminal 很常见）→ 落到港股列表而非 404 */}
              <Route path="/terminal" element={pageOrOff(<TerminalLandingRedirect />)} />
              {/* 今日（锚点 4）：/ 落地终端不动，本页为旁置一级页 */}
              <Route path="/today" element={<TodayPage />} />
              {/* /AC-1 定稿路径 /feed；实施采用 /today（页面名=入口词，URL 即分享锚点
 仍在 /today 兑现），/feed 作兼容别名重定向不落 404 */}
              <Route path="/feed" element={<Navigate to="/today" replace />} />
              {/* 可选预测（原「预测复盘」）：定位降级为可选模块，路由与页面均不删；
 默认导航不把它当主入口。 */}
              <Route path="/forecast" element={<ForecastPage />} />
              <Route path="/markets" element={pageOrOff(<MarketsPage />)} />
              {/* 宏观聚合页：日历/环境/板块/港股资金/宏观专题，一级导航「市场」后 */}
              <Route path="/macro" element={MACRO_MODE ? <Navigate to="/today" replace /> : <MacroPage />} />
              <Route path="/watchlist" element={pageOrOff(<WatchlistPage />)} />
              <Route path="/map" element={<MapPage />} />
              <Route path="/about" element={<About />} />
              <Route path="/methodology" element={<Methodology />} />
              <Route path="/privacy" element={<Legal />} />
              <Route path="/account/magic" element={<MagicLinkPage />} />
              {/* macro：/v2 是旧终端索引（四类个股 + 完整终端/市场入口），整页软下线到 `/`；
 /v2/forecasts 是「预测复盘（可选）」——价格+事件混合记录，落到已去价格的 /forecast。
 路由不变，仅定位降级。 */}
              <Route path="/v2" element={MACRO_MODE ? macroOff : <V2Page />} />
              {/* AI 虚拟盘公开面板（游客可读 URL 即状态） */}
              <Route path="/portfolio/virtual" element={pageOrOff(<VirtualPortfolioPage />)} />
              <Route path="/v2/forecasts" element={MACRO_MODE ? <Navigate to="/forecast" replace /> : <V2ForecastPage />} />
              <Route path="/v2/markets" element={pageOrOff(<V2MarketsPage />)} />
              {/* macro 下连同 `/v2/terminal` 一起落到 `/`（否则 `/v2/terminal` 会先
 重定向到 `/v2/terminal/hk` 再落 `/`，两次跳转、后退栈多一条） */}
              <Route path="/v2/terminal" element={MACRO_MODE ? macroOff : <Navigate to="/v2/terminal/hk" replace />} />
              <Route path="/v2/terminal/:category" element={pageOrOff(<V2TerminalFullPage />)} />
              <Route path="/v2/terminal/:category/stock/:ticker" element={pageOrOff(<V2TerminalFullPage />)} />
              <Route path="/story/:id" element={<StoryPage />} />
              <Route path="/event/:id" element={<EventPage />} />
              {/* 四栏终端（阶段一新入口）：选中态进 URL，刷新/分享直达 */}
              <Route path="/terminal/:category" element={pageOrOff(<StockTerminalPage />)} />
              <Route path="/terminal/:category/stock/:ticker" element={pageOrOff(<StockTerminalPage />)} />
              {/* /stock/:id 兼容别名（旧链接可落）：反查 ticker 跳规范路径；个股页 /story/:id 不动 */}
              <Route path="/stock/:id" element={pageOrOff(<StockAlias />)} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </ErrorBoundary>
      </div>
    </NewsProvider>
  )
}
