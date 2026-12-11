/**
 * 按页只读视图。
 *
 * 背景：`/api/state` 是 15MB / 6–9s 的全站大包裹，`/today`、`/forecast`、`/story/:id`
 * 三页各拉一次。服务端新增三个只读视图端点（`server/views-api.mjs`）返回**同一外壳**
 * `{stories,sources,meta}`，只是 stories 的深度按页裁剪：
 *
 * /api/view/today → 34 个故事 Lite（含 pending forecast），无 events
 * /api/view/ledger → 34 个故事 Lite + forecast/record（事件预测账只给聚合），无 events
 * /api/view/story/:id → 目标故事（events≤40 + detail）+ 其余 Lite（供相关专题计算）
 *
 * `NewsProvider` 拿到 scope 后只把 **GET** 换成视图 URL；POST 仍写 `/api/state`
 * （持久化语义不变，服务端 merge 只认 story id）。 */

export type StateViewScope =
  | { kind: 'today' }
  | { kind: 'ledger' }
  | { kind: 'lite' }
  | { kind: 'story'; id: string }

const SAFE_STORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** 终端选中股 URL 里的 ticker（0005.HK / BHP.AX / 600519.SS / BRK-B …）。 */
const SAFE_TICKER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** `/terminal/hk|ax|cn|watch/stock/<ticker>`；与 `server/stock-topics.mjs` / `access.stockStoryId`
 * 同一 story id 规则（ticker 小写，非字母数字串压成单个 `-`）：`0005.HK` → `stock-0005-hk`。 */
const TERMINAL_STOCK_PATH = /^\/terminal\/(hk|ax|cn|watch)\/stock\/([^/]+)$/

export function stockStoryIdOfTicker(ticker: string): string {
  return `stock-${ticker.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

export function stateViewUrl(scope: StateViewScope): string {
  if (scope.kind === 'story') return `/api/view/story/${encodeURIComponent(scope.id)}`
  return `/api/view/${scope.kind}`
}

/** 路径 → 视图；null = 走全量 `/api/state`（商品终端/市场/管理面等）。 */
export function scopeForPath(pathname: string): StateViewScope | null {
  // 带尾斜的同一路由（/today/、/forecast/）也吃同一份视图，别退回 15MB。
  const p = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (p === '/today' || p === '/feed') return { kind: 'today' }
  if (p === '/forecast') return { kind: 'ledger' }
  // 第二批：/watchlist 与 /event/:id 只需全站 Lite 元数据（关注标题/实体查找）
  // 不拉 15MB state；事件正文仍由 /api/event/:id 直查。
  if (p === '/watchlist' || p.startsWith('/event/')) return { kind: 'lite' }
  // 静态说明页不消费 stories；以前仍随 App 拉 15MB state（/about 全跑实测触发服务端
  // 重启 + 500，见 完整 verify-ui）。给 Lite 只为让 Provider 有合法外壳
  // 页面本身不读 stories；不再为三页付 15MB。
  if (p === '/about' || p === '/methodology' || p === '/privacy' || p === '/markets' || p === '/map') return { kind: 'lite' }
  // V2 终端/虚拟盘自身不消费全量 state（走 /api/v2、/api/portfolio）
  // 给 Lite 只为 StockTerminalView 的列表元数据；不再为此类旧壳付 15MB。
  if (p === '/v2' || p.startsWith('/v2/')) return { kind: 'lite' }
  if (p === '/portfolio/virtual') return { kind: 'lite' }
  // 兼容别名 /stock/:id 只做重定向；不必为它拉 15MB。
  if (p.startsWith('/stock/')) return { kind: 'lite' }
  // ──：终端列表/选中股改走视图 ───────────────────────────────
  // 深链 `/terminal/:category/stock/:ticker` 用 story 视图：target 自带全量
  // events/forecast/record/analysis，三/四栏（概览/事件线）无需再补 15MB state。
  // 列表 `/terminal/:category` 只要全站 Lite 元数据（第二列列表/分类/搜索）；
  // 第一只票由 StockTerminal 以 replace 导航落到 stock 深链，Provider 随 scope 重挂。
  const stock = TERMINAL_STOCK_PATH.exec(p)
  if (stock) {
    let ticker = stock[2]
    try {
      ticker = decodeURIComponent(ticker)
    } catch {
      return null // 非法百分号编码：交回全量 state / NotFound
    }
    if (SAFE_TICKER.test(ticker)) return { kind: 'story', id: stockStoryIdOfTicker(ticker) }
    return null
  }
  // `/terminal` 自身也先给 Lite：它只做 `/terminal/hk?home=1` 重定向，重定向前后 scope
  // 相同（lite ⇒ lite）⇒ Provider 不重挂、不多拉一次；返回 null 会在重定向前白拉 15MB。
  if (p === '/terminal' || p.startsWith('/terminal/')) return { kind: 'lite' }
  const m = /^\/story\/([^/]+)$/.exec(p)
  if (m) {
    let id = m[1]
    try {
      id = decodeURIComponent(id)
    } catch {
      return null // 非法百分号编码：交回全量 state / NotFound，不让 decode 抛进 App
    }
    if (SAFE_STORY_ID.test(id)) return { kind: 'story', id }
  }
  return null
}
