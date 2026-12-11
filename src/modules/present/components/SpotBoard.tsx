import { useMemo } from 'react'
import { Link } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'
import { DIRECTION_META, fmtSpotPrice, spotChangeDisplay } from '@/modules/present/lib/direction'
import { toggleQuoteWatch } from '@/modules/present/lib/quoteWatchlist'
import { useQuoteWatchlist } from '@/modules/present/lib/useQuoteWatchlist'
import { useSpot } from '@/modules/present/lib/quoteStore'

/**
 * 账本右栏「现货价」：长江有色网（ccmn）现货报价，日更（每个工作日更新一次）。
 * 与 QuotesBoard 的实时行情不同——现货价按绝对涨跌（元/吨、元/千克），不是百分比；
 * 红涨绿跌（change>0 朱砂红 ▲ / <0 墨绿 ▼ / =0 中性）。
 * 收藏：★ 收藏的品种置顶（本地偏好，key 用现货 name）。
 * 数据走共享 /api/spot 缓存（quoteStore.useSpot），组件自身不再 fetch/计时。
 *涨跌行的「数字/箭头/颜色/正负号」判据同源收口到
 * src/modules/present/lib/direction.ts 的两个纯函数——先按展示精度折算展示值，再由展示值定方向。
 * （精度口径）：**精度本身**也收口到同一真源
 * `spotChangeDisplay(change, unit)`（量纲分档 + 极小值升位保底，上限锁死 1 位）——
 * 此前本组件恒 0 位、`CommodityPane` 按量纲 0/2 位，同一 `change=+0.22` 在 /markets
 * 显示中性 `—`、在 /terminal/commodity 显示红色 `▲ +0`（同一品种两种读数）。
 * 现在三面（本组件 / CommodityPane / StoryPage 兜底行）逐字同源：`—` 只表真 0。
 * （精度口径·价格面）：**价格**的位数也收口到同一真源 `fmtSpotPrice(price, unit)`
 * （量纲基准档）——此前本组件恒 0 位（`Henry Hub` 显示 `3`），与 CommodityPane/StoryPage 的
 * `2.81` 不一致（同一品种两个数字）；「信息密度更高」统一到量纲档，不再恒 0 位。 */
export default function SpotBoard({ onlyWatched = false, getHref }: { onlyWatched?: boolean; getHref?: (name: string) => string | null }) {
  const { items, fetchedAt } = useSpot()
  const date = items[0]?.date ?? null
  const watched = useQuoteWatchlist()

  // 排序：收藏置顶，其余按涨跌活跃度（|涨跌额| 降序）——大涨大跌的现货品种优先可。
  const ordered = useMemo(() => {
    const chg = (n: string) => Math.abs(items.find((i) => i.name === n)?.change ?? 0)
    const source = onlyWatched ? items.filter((i) => watched.has(i.name)) : items
    return [...source].sort((a, b) => {
      const w = Number(watched.has(b.name)) - Number(watched.has(a.name))
      if (w !== 0) return w
      return chg(b.name) - chg(a.name)
    })
  }, [items, watched, onlyWatched])

  // 消除静默空白：没有数据时不再整块消失，而是给「加载中/暂不可用」占位。
  if (!items.length) {
    return <p className="py-3 text-center text-[12px] text-ink2">{fetchedAt == null ? '现货报价加载中…' : '现货报价暂不可用'}</p>
  }

  if (!ordered.length) {
    return onlyWatched
      ? <p className="py-3 text-center text-[12px] text-ink2">尚未收藏任何现货品种——在市场页或首页现货栏点 ★ 收藏。</p>
      : <p className="py-3 text-center text-[12px] text-ink2">暂无可显示的现货品种。</p>
  }

  return (
    <div className="mt-3">
      <div className="mb-1 flex items-baseline justify-between">
        <span className="font-serif text-[12px] font-bold tracking-[0.2em] text-ink2">现 货</span>
        <span className="font-mono text-[11px] tracking-wide text-ink2">日更 · {fmtDate(date)}</span>
      </div>
      {ordered.map((it) => {
        // 判据同源（精度口径）：真值 + 单位 → 展示位（量纲分档+升位保底）→
        // 展示值 → 方向/箭头/颜色/正负号，全部由 spotChangeDisplay 一次派生（三面逐字同源）。
        const chg = it.change == null ? null : spotChangeDisplay(it.change, it.unit)
        const isWatched = watched.has(it.name)
        const href = getHref?.(it.name) ?? null
        return (
          <div key={it.name} className="flex items-baseline gap-2 border-b border-rule py-1.5 last:border-b-0">
            <button
              type="button"
              onClick={() => toggleQuoteWatch(it.name)}
              className={cn('shrink-0 text-[13px] leading-none transition hover:scale-110', isWatched ? 'text-brass' : 'text-ink2/40 hover:text-ink2')}
              title={isWatched ? '取消收藏（取消置顶）' : '收藏（置顶显示）'}
              aria-label={isWatched ? `取消收藏 ${it.label}` : `收藏 ${it.label}`}
            >
              ★
            </button>
            {href ? (
              <Link to={href} className="min-w-0 flex-1 truncate text-[13px] text-ink hover:underline" title={`查看「${it.label}」相关专题`}>{it.label}</Link>
            ) : (
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{it.label}</span>
            )}
            {it.price != null && (
              <span className="font-mono text-[14px] font-semibold tabular-nums text-ink">
                {fmtSpotPrice(it.price, it.unit)}
                <span className="ml-0.5 text-[11px] font-normal text-ink2">{it.unit ?? ''}</span>
              </span>
            )}
            {chg && (
              <span className={cn('min-w-[56px] text-right font-mono text-[12px] tabular-nums', DIRECTION_META[chg.direction].color)}>
                {chg.text}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
