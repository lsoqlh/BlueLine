/**
 * 四栏终端·第一列（100px）：四个大类 + 底部「自选行情」入口（命名批：
 * 与顶行入口同一目的地，名字一致）。
 * 选中态进 URL（Link），刷新/分享直达；自选行情点开第二列过滤为自选股。
 * 术语白话：澳股（ASX）按后缀 .AX 归类（本地库无美股，四类口径即阶段一）。
 * 竖向标签 + 计数（stories 实存数）；自选计数为「当前大类内自选股数 / 自选总数」。 */
import { Link } from 'react-router'
import { cn } from '@/modules/present/lib/utils'
import { MARKET_CATEGORIES, stockCategoryOf, type TerminalCategory } from './terminalData'
import { COMMODITY_REFS } from './CommodityPane'
import type { Story } from '@/types/news'

export default function CategoryRail({
  category, stories, watchTickers, byTicker, countsOverride, basePath = '/terminal',
}: {
  category: TerminalCategory
  stories: Story[]
  watchTickers: string[]
  byTicker: Map<string, Story>
  countsOverride?: Record<string, number>
  basePath?: string
}) {
  const derivedCounts: Record<string, number> = {}
  for (const s of stories) {
    const t = s.tickers?.[0]
    const c = stockCategoryOf(t)
    if (c) derivedCounts[c] = (derivedCounts[c] ?? 0) + 1
  }
  const counts = countsOverride ?? derivedCounts
  const watchIn = stories.filter((s) => {
    const t = s.tickers?.[0] ?? ''
    return watchTickers.includes(t.toUpperCase()) && (category === 'watch' || stockCategoryOf(t) === category)
  }).length
  // ④：商品大类下「当前大类内自选 0/N」是股式口径（商品品种
  // 尚不能进自选清单，见 watchlists 服务端正则）——显示「—」并说明不支持，不冒充 0。
  const watchCount = category === 'watch' ? watchIn : category === 'commodity' ? '—' : `${watchIn}/${watchTickers.length}`

  return (
    <nav aria-label="大类" className="flex w-[100px] shrink-0 flex-col border-r border-rule bg-paper2/50">
      {MARKET_CATEGORIES.map((c) => (
        <Link
          key={c.id}
          to={`${basePath}/${c.id}`}
          aria-current={category === c.id ? 'page' : undefined}
          className={cn(
            'relative flex flex-col gap-0.5 border-b border-rule px-1.5 py-2.5 text-center transition',
            category === c.id ? 'bg-paper font-semibold text-brass' : 'text-ink hover:bg-paper2',
          )}
        >
          {category === c.id && <span className="absolute left-0 top-0 h-full w-[3px] bg-brass" aria-hidden />}
          <span className="text-[11px] leading-4">{c.label}</span>
          {/* 复查说明：分类计数 9px→11px（全站辅助信息最小 11px） */}
          <span className={cn('text-[11px] leading-4 tabular-nums', category === c.id ? 'text-ink2' : 'text-ink2')}>
            {c.id === 'commodity' ? `${COMMODITY_REFS.length} 种` : `${counts[c.id] ?? 0} 只`}
          </span>
        </Link>
      ))}
      <Link
        to={`${basePath}/watch`}
        aria-current={category === 'watch' ? 'page' : undefined}
        // 自选语义：「当前大类内自选 / 全部自选」计数 +
        // 悬停说明入口（个股列表行 / 概览头部 ＋ 按钮可加自选）。watch 类下直接显示总数。
        title={category === 'watch'
          ? `自选共 ${watchTickers.length} 只`
          : category === 'commodity'
            ? `商品品种暂不支持加入自选；个股自选共 ${watchTickers.length} 只`
            : `当前大类内自选 ${watchIn} 只 / 全部自选 ${watchTickers.length} 只 · 在个股列表或概览头部点 ＋ 添加`}
        className={cn(
          'relative mt-auto flex flex-col items-center gap-0.5 border-t border-rule px-1.5 py-2.5 text-center transition',
          category === 'watch' ? 'bg-paper font-semibold text-brass' : 'text-ink hover:bg-paper2',
        )}
      >
        {category === 'watch' && <span className="absolute left-0 top-0 h-full w-[3px] bg-brass" aria-hidden />}
        <span className="text-[11px] leading-4">自选行情</span>
        <span className="text-[11px] leading-4 tabular-nums text-ink2">{watchCount}</span>
      </Link>
      <div className="hidden border-t border-rule px-1 py-1.5 text-center text-[11px] leading-4 text-ink2 lg:block">
        {/* ④：商品语境去股式文案——「跟踪股」只用于个股大类。 */}
        {category === 'commodity' ? `共 ${COMMODITY_REFS.length} 种商品` : `共 ${byTicker.size} 只跟踪股`}
      </div>
    </nav>
  )
}
