import { useEffect, useState } from 'react'
import {
  getActiveWatchlist,
  createWatchlist,
  toggleTickerInWatchlist,
  onWatchlistsChanged,
  DEFAULT_LIST_NAME,
} from '@/modules/present/lib/watchlists'
import { cn } from '@/modules/present/lib/utils'

/** ＋/✓ 自选按钮：把给定 tickers 加入/移出当前 watchlist（无清单时自动建"默认自选"）。
 * 符号用 ＋（加入）/ ✓（已加）而非 ★——★ 唯一保留给「行情收藏」（QuotesBoard/SpotBoard），
 * 「关注专题」是文字按钮、置顶是 📌，三个收藏概念视觉严格分开。
 * 全部在内 → ✓（点击全部移出）；否则 ＋（点击补齐）。就地阻止冒泡，可嵌在 Link 里。
 * ✓ 状态 = 已加入自选，此时点击是「移出」——悬停提示 + 「已自选」文案点明，避免误当只读状态。 */
export default function WatchStar({ tickers, className, size = 'sm' }: {
  tickers: string[]
  className?: string
  size?: 'sm' | 'md'
}) {
  const [, setTick] = useState(0)
  useEffect(() => onWatchlistsChanged(() => setTick((n) => n + 1)), [])
  const list = getActiveWatchlist()
  const wanted = tickers.map((t) => t.toUpperCase()).slice(0, 5)
  if (!wanted.length) return null
  const allIn = Boolean(list) && wanted.every((t) => list!.tickers.includes(t))
  return (
    <button
      type="button"
      // ✓ = 已自选，点击即整体移出（破坏性）——title/aria-label 明示
      // 「点击取消自选」，sm 形态无条件可读（hover/读屏双路径），不再只靠 ✓ 字形反推
      title={allIn
        ? `已加入自选清单「${list?.name}」· 点击取消自选（全部移出）`
        : `加入自选清单「${list?.name ?? DEFAULT_LIST_NAME}」`}
      aria-label={allIn ? '已自选 · 点击取消自选' : '加入自选'}
      aria-pressed={allIn}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        const target = getActiveWatchlist() ?? createWatchlist(DEFAULT_LIST_NAME)
        for (const t of wanted) {
          const has = target.tickers.includes(t)
          // 目标状态：allIn → 全部移出；否则全部加入
          if (allIn ? has : !has) toggleTickerInWatchlist(t, target.id)
        }
      }}
      className={cn(
        'shrink-0 transition active:scale-125',
        size === 'sm' ? 'text-[13px]' : 'text-base',
        allIn ? 'font-bold text-up' : 'text-ink2 hover:text-blue',
        className,
      )}
    >
      {allIn ? '✓' : '＋'}
      {/* sm 形态不放可见文字（不放大终端列表行缩线）：sr-only 保住读屏语义提示——
 md 形态可见「已自选/自选」文案不变 */}
      {size === 'sm' && <span className="sr-only">{allIn ? '已自选' : '未自选'}</span>}
      {size === 'md' && <span className="ml-0.5 text-[11px] font-normal text-ink2">{allIn ? '已自选' : '自选'}</span>}
    </button>
  )
}
