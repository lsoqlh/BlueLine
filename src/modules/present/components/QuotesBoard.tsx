import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { DIRECTION_META, directionOfDisplayValue, toDisplayValue } from '@/modules/present/lib/direction'
import { toggleQuoteWatch } from '@/modules/present/lib/quoteWatchlist'
import { useQuoteWatchlist } from '@/modules/present/lib/useQuoteWatchlist'
import { useQuotes, staleLabel } from '@/modules/present/lib/quoteStore'

export interface QuoteItem {
  symbol: string
  label?: string
}

/**
 * 账本右栏「行情带」：垂直报价列表（名称 + 价格 + 涨跌%）。
 * 数据链路与 TickerTape 同源（共享 /api/quotes 缓存，60s 轮询），但形态是账本的
 * 纵向报价栏而非横向跑马灯。红涨绿跌（text-up/text-down）。
 * 收藏：★ 收藏的品种置顶（本地偏好）；limit 默认折叠前 N，其余展开。
 *涨跌件判据同源（同 direction.ts 的展示值→方向一对纯函数）——
 * 先按展示精度（2 位小数）折算展示值，再由展示值定方向/箭头/颜色/正负号；
 * `/api/quotes` 实测会返回 `changePct=0`（如 nf_SR0），旧实现 `>= 0` 把它渲染成红色 `▲ +0.00%`。 */
export default function QuotesBoard({ items, limit = 8, onlyWatched = false, getHref }: { items: QuoteItem[]; limit?: number; onlyWatched?: boolean; getHref?: (symbol: string) => string | null }) {
  const [expanded, setExpanded] = useState(false)
  const watched = useQuoteWatchlist()
  const wantNames = items.some((i) => !i.label)
  const { quotes, fetchedAt, failed } = useQuotes(items.map((i) => i.symbol), { names: wantNames })
  const stale = staleLabel(fetchedAt)

  // 排序：收藏置顶，其余按涨跌活跃度（|涨跌幅| 降序）——大涨大跌的品种优先可见（热度口径）。
  const ordered = useMemo(() => {
    const chg = (s: string) => Math.abs(quotes[s]?.changePct ?? 0)
    // onlyWatched 模式：只保留收藏的品种（关注页「只看收藏」，非全量市场）
    const source = onlyWatched ? items.filter((i) => watched.has(i.symbol)) : items
    return [...source].sort((a, b) => {
      const w = Number(watched.has(b.symbol)) - Number(watched.has(a.symbol))
      if (w !== 0) return w
      return chg(b.symbol) - chg(a.symbol)
    })
  }, [items, watched, quotes, onlyWatched])

  if (!items.length) return null

  if (onlyWatched && !ordered.length) {
    return <p className="py-3 text-center text-[12px] text-ink2">尚未收藏任何期货品种——在市场页或首页行情带点 ★ 收藏。</p>
  }

  const shown = expanded ? ordered : ordered.slice(0, limit)
  const row = (it: QuoteItem) => {
    const q = quotes[it.symbol]
    const chg = q?.changePct
    const hasPrice = q?.price != null
    const hasChg = chg != null
    // 判据同源：展示值与方向同源收口——先按展示精度（下方 toFixed(2)）
    // 折算展示值，再由展示值定方向/箭头/颜色/正负号；0（含四舍五入后为 0）走 flat 中性档。
    const dv = chg == null ? null : toDisplayValue(chg, 2)
    const dir = dv == null ? null : directionOfDisplayValue(dv)
    // 拉取失败（429/超时/网络）且无任何缓存旧值 → 诚实「行情暂不可用」占位，
    // 不再留空白列；60s 轮询成功自动恢复。
    const unavailable = !hasPrice && failed.includes(it.symbol)
    const isWatched = watched.has(it.symbol)
    const href = getHref?.(it.symbol) ?? null
    const label = it.label ?? q?.name ?? it.symbol
    return (
      <div key={it.symbol} className="flex items-baseline gap-2 border-b border-rule py-2 last:border-b-0">
        <button
          type="button"
          onClick={() => toggleQuoteWatch(it.symbol)}
          className={cn('shrink-0 text-[13px] leading-none transition hover:scale-110', isWatched ? 'text-brass' : 'text-ink2/40 hover:text-ink2')}
          title={isWatched ? '取消收藏（取消置顶）' : '收藏（置顶显示）'}
          aria-label={isWatched ? `取消收藏 ${it.label ?? it.symbol}` : `收藏 ${it.label ?? it.symbol}`}
        >
          ★
        </button>
        {href ? (
          <Link to={href} className="min-w-0 flex-1 truncate text-[13px] text-ink hover:underline" title={`查看「${label}」相关专题`}>{label}</Link>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{label}</span>
        )}
        {hasPrice && (
          <span className="font-mono text-[15px] font-semibold tabular-nums text-ink">
            {q.price!.toLocaleString('en-US', { maximumFractionDigits: 2 })}
          </span>
        )}
        {hasChg && dv != null && dir != null && (
          <span className={cn('min-w-[64px] text-right font-mono text-[12px] tabular-nums', DIRECTION_META[dir].color)}>
            {DIRECTION_META[dir].arrow} {dir === 'up' ? '+' : ''}{dv.toFixed(2)}%
          </span>
        )}
        {unavailable && (
          <span
            className="shrink-0 rounded-none border border-ink2/40 px-1 py-px text-[11px] leading-4 text-ink2"
            title="行情服务暂时不可用（请求失败或限流）——约 60 秒后自动重试"
          >
            行情暂不可用
          </span>
        )}
      </div>
    )
  }

  return (
    <div>
      {/* 双价格口径统一（说明）：QuotesBoard 展示的是商品期货（全球品种，非站内个股）
 → 实时行情；陈旧时追加最后更新时间。 */}
      {fetchedAt != null && (
        <div className="mb-1 text-[11px] text-ink2" title="期货实时行情 · 每 60 秒刷新">
          实时{stale ? ` · ${stale}` : ''}
        </div>
      )}
      {shown.map(row)}
      {items.length > limit && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 w-full text-center text-[11px] text-ink2 transition hover:text-ink"
        >
          {expanded ? '收起' : `展开全部 ${items.length} 个品种`}
        </button>
      )}
    </div>
  )
}
