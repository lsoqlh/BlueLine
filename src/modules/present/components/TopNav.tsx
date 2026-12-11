import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { fetchReminders, getStoredAccountHash } from '@/modules/present/lib/api'
import { cn } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import NewsEntryLink from '@/modules/present/components/NewsEntryLink'

/** 顶部一级导航（全站共享，TerminalHeader 单点实现）。
 *
 * 两套词表由 `MACRO_MODE` 单点切换（`src/modules/present/lib/productMode.ts`；回滚 = `VITE_PRODUCT_MODE=full`）：
 *
 * · **macro（默认）4 项**：专题 `/` · 今日 `/today` · 情景账本 `/forecast` + 文件末尾
 * `/news` 整页跳转（快讯）。依据 ``
 * 与：删「我的」（`/watchlist` 软下线）与「市场」（`/markets` 软下线）。
 * · **full（回滚态）5 项**（冻结版）：今日 / 我的 / 分析账本（可选） / 市场 / 快讯；
 * 落地形态 = `FULL_LINKS` 4 项 `NavLink` + `/news` 整页跳转。
 *
 * 两态共同约束（历史，继续有效）：
 * · **词表是唯一真源**：首页、内页、快讯页头的一级导航词都只认当前这一套，
 * 不另造「证据页 / 终端」这类与目标页不符的标签；`/news` 是独立入口
 * （`dist/news.html`，App 内无该路由）⇒ 必须整页跳转、不能用 `NavLink`。
 * · `/map`、`/macro` 不占一级导航（路由保留、深链可深达）。
 *
 * 桌面横排；移动端横向滚动不折行（`overflow-x-auto` + 每项 `shrink-0`，既有约束不动）。
 * 当前页高亮（墨底反白）。 */
/** 完整终端形态（回滚态，`VITE_PRODUCT_MODE=full`）的 4 条 NavLink。 */
const FULL_LINKS = [
  // 外壳收口：`/` 已从终端重定向改为专题总览，必须回到一级导航
  // 否则搜索/分享落到 story/event 的读者只能靠 logo 猜新首页。
  { to: '/', label: '专题', end: true },
  // 「今日」保留为站级动态入口（锚点 4 A 方案）
  // 375px 首视口可达性契约由「专题」首位天然满足。
  { to: '/today', label: '今日', end: false },
  { to: '/watchlist', label: '我的', end: false },
  { to: '/forecast', label: '预测账本', end: false },
  { to: '/markets', label: '市场', end: false },
]

/**
 * 宏观形态（默认，``）：
 * 「专题 / 今日 / 情景账本」3 条 NavLink + 文件末尾 `/news` 整页跳转（快讯）= 4 项。
 * 删「我的」（`/watchlist` 已软下线、`/` 是落点）与「市场」（`/markets` 同上）。
 * 词表仍是唯一真源：页面/内页/快讯页头的非首页入口沿用同一套词。 */
const MACRO_LINKS = [
  { to: '/', label: '专题', end: true },
  { to: '/today', label: '今日', end: false },
  { to: '/forecast', label: '情景账本', end: false },
]

const LINKS = MACRO_MODE ? MACRO_LINKS : FULL_LINKS

export default function TopNav({ className }: { className?: string }) {
  const { pathname } = useLocation()
  const topicDetail = pathname.startsWith('/story/') || pathname.startsWith('/event/')
  // 站内未读（未来 7 天到期提醒）在「我的」上露一个数字，避免只有进 /watchlist 才看得到。
  const [dueCount, setDueCount] = useState(0)
  useEffect(() => {
    // macro 下没有「我的」项（`/watchlist` 已软下线）⇒ 不打这个到期提醒请求；
    // 回滚到 full 时恢复原行为（代码保留，不删）。
    if (MACRO_MODE) return
    if (!getStoredAccountHash()) return
    let alive = true
    fetchReminders().then((r) => { if (alive) setDueCount(r.items?.length ?? 0) }).catch(() => { /* 未登录/网络失败不显示 */ })
    return () => { alive = false }
  }, [])
  return (
    <nav className={cn('flex items-center gap-0 overflow-x-auto', className)} aria-label="主导航">
      {LINKS.map((l) => {
        const isActive = l.to === '/'
          ? pathname === '/' || topicDetail
          : pathname === l.to || pathname.startsWith(`${l.to}/`)
        return (
          <Link
            key={l.to}
            to={l.to}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm transition',
              isActive ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:bg-paper2 hover:text-ink',
            )}
          >
            {l.label}
            {l.to === '/watchlist' && dueCount > 0 && (
              <span data-due-count={dueCount} className="ml-1 rounded-none bg-brass px-1 py-0.5 font-mono text-[11px] leading-none text-paper">
                {dueCount > 99 ? '99+' : dueCount}
              </span>
            )}
          </Link>
        )
      })}
      {/* `/news` 叙事流水是**独立入口**（`dist/news.html`，不吃 /api/state，见 src/news-main.tsx）
 ⇒ 必须整页跳转，**不能用 NavLink**（App 内无该路由，会落到 NotFound）。
 位置按 保持末尾（「专题/快讯入口按其现状保留」）。
 样式与其余项同款（`shrink-0` 已在用，故新增一条不会挤压既有项）。 */}
      <NewsEntryLink className="inline-flex min-h-[44px] shrink-0 items-center border-r border-rule px-4 py-2 text-sm text-ink2 transition hover:bg-paper2 hover:text-ink">
        快讯
      </NewsEntryLink>
    </nav>
  )
}
