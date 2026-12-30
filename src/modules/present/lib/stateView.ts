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

// 仅显式的详情路由需要额外内容。未知路径和非法编码也只读轻量视图。
export function scopeForPath(pathname: string): StateViewScope {
  const p = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (p === '/today' || p === '/feed') return { kind: 'today' }
  if (p === '/forecast') return { kind: 'ledger' }
  const stock = TERMINAL_STOCK_PATH.exec(p)
  const story = /^\/story\/([^/]+)$/.exec(p)
  try {
    const id = decodeURIComponent(stock?.[2] ?? story?.[1] ?? '')
    if (stock && SAFE_TICKER.test(id)) return { kind: 'story', id: stockStoryIdOfTicker(id) }
    if (story && SAFE_STORY_ID.test(id)) return { kind: 'story', id }
  } catch { /* 非法编码交给路由的未找到页。 */ }
  return { kind: 'lite' }
}
