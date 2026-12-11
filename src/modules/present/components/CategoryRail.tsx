import { Link } from 'react-router'
import type { Story } from '@/types/news'
import { COMMODITY_CATEGORIES, categoryRecord } from '@/data/commodityCategories'
import { cn } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

/** 品类分析 rail（战略商品钻取脊柱，全局常驻）：横向商品品类 chips，每项带「待验证数 + 命中率」徽章。
 * 点击跳 /forecast?category=id 钻取该品类分析。与 CategoryNav（首页左栏新闻频道树）是不同粒度——
 * 本 rail 专注目标用户的商品品类，是「主力用户一次点击钻进自己品种」的入口。
 * 每个 chip 带 → 箭头，明确是「跳转到分析账本（可选）」而非就地筛选（与首页「内容」筛选按钮区分）。
 * vertical（分析账本（可选）左栏，批⑤）：四栏终端同款竖排 rail——
 * 纸色底 / border-r 边线 / 选中 brass 左侧条 + bg-paper，去掉「→」（本页即落点，就地筛选）；
 * 徽章字号按终端最小 11px（说明 同口径，不再 9px）。
 *横版 chips 的徽章/箭头 9px→11px（forecast 窄屏 <1024 形态，
 * 全站「字号 ≥11px」承诺——verify-ui 有对应断言防回归）。 */
export default function CategoryRail({ stories, activeId, vertical = false }: { stories: Story[]; activeId?: string; vertical?: boolean }) {
  const ledgerTitle = MACRO_MODE ? '情景账本' : '分析账本（可选）'
  const groupLabel = MACRO_MODE ? '品类情景' : '品类分析（可选）'
  if (vertical) {
    return (
      <nav aria-label={groupLabel} className="flex w-[100px] shrink-0 flex-col overflow-y-auto border-r border-rule bg-paper2/50">
        <Link
          to="/forecast"
          title={`${ledgerTitle}：全部品类`}
          className={cn(
            'relative flex flex-col gap-0.5 border-b border-rule px-1.5 py-2.5 text-center transition',
            !activeId ? 'bg-paper font-semibold text-brass' : 'text-ink hover:bg-paper2',
          )}
        >
          {!activeId && <span className="absolute left-0 top-0 h-full w-[3px] bg-brass" aria-hidden />}
          <span className="text-[11px] leading-4">全部</span>
          <span className="text-[11px] leading-4 tabular-nums text-ink2">{COMMODITY_CATEGORIES.length} 类</span>
        </Link>
        <span className="px-1.5 py-1 text-center text-[10px] leading-4 text-ink2" title="品类可重叠，各品类数字不可相加为总数">分类可重叠</span>
        {COMMODITY_CATEGORIES.map((c) => {
          const rec = categoryRecord(c, stories)
          return (
            <Link
              key={c.id}
              to={`/forecast?category=${c.id}`}
              title={`${ledgerTitle}：${c.label}`}
              className={cn(
                'relative flex flex-col gap-0.5 border-b border-rule px-1.5 py-2.5 text-center transition',
                activeId === c.id ? 'bg-paper font-semibold text-brass' : 'text-ink hover:bg-paper2',
              )}
            >
              {activeId === c.id && <span className="absolute left-0 top-0 h-full w-[3px] bg-brass" aria-hidden />}
              <span className="text-[11px] leading-4">{c.label}</span>
              <span className="text-[11px] leading-4 tabular-nums text-ink2">
                {MACRO_MODE
                  ? (rec.pending > 0 ? `${rec.pending} 情景` : '—')
                  : rec.total > 0
                    ? `${rec.pending > 0 ? `${rec.pending}待` : ''}${rec.rate != null ? `${rec.pending > 0 ? '·' : ''}${Math.round(rec.rate * 100)}%` : ''}`
                    : '—'}
              </span>
            </Link>
          )
        })}
      </nav>
    )
  }

  return (
    <nav className="flex items-center gap-0 overflow-x-auto border-b border-rule" aria-label={groupLabel}>
      <Link
        to="/forecast"
        title={`跳转到${ledgerTitle}：全部品类`}
        className={cn(
          'shrink-0 border-r border-rule px-3 py-1.5 text-[12px] transition',
          !activeId ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:bg-paper2 hover:text-ink',
        )}
      >
        全部
        <span className={cn('ml-1 text-[11px]', !activeId ? 'text-paper/70' : 'text-ink2/70')} aria-hidden>→</span>
      </Link>
      <span className="shrink-0 px-2 text-[10px] text-ink2" title="品类可重叠，各品类数字不可相加为总数">分类可重叠</span>
      {COMMODITY_CATEGORIES.map((c) => {
        const rec = categoryRecord(c, stories)
        return (
          <Link
            key={c.id}
            to={`/forecast?category=${c.id}`}
            title={`跳转到${ledgerTitle}：${c.label}`}
            className={cn(
              'shrink-0 border-r border-rule px-3 py-1.5 text-[12px] transition',
              activeId === c.id ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:bg-paper2 hover:text-ink',
            )}
          >
            {c.label}
            {MACRO_MODE ? rec.pending > 0 && (
              <span className={cn('ml-1.5 font-mono text-[11px] tabular-nums', activeId === c.id ? 'text-paper/80' : 'text-ink2')}>
                {rec.pending} 情景
              </span>
            ) : rec.total > 0 && (
              <span className={cn('ml-1.5 font-mono text-[11px] tabular-nums', activeId === c.id ? 'text-paper/80' : 'text-ink2')}>
                {rec.pending > 0 ? `${rec.pending}待` : ''}
                {rec.rate != null ? `${rec.pending > 0 ? '·' : ''}${Math.round(rec.rate * 100)}%` : ''}
              </span>
            )}
            <span className={cn('ml-1 text-[11px]', activeId === c.id ? 'text-paper/70' : 'text-ink2/70')} aria-hidden>→</span>
          </Link>
        )
      })}
    </nav>
  )
}
