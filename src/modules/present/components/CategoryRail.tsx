import { Link } from 'react-router'
import type { Story } from '@/types/news'
import { COMMODITY_CATEGORIES, categoryRecord } from '@/data/commodityCategories'
import { cn } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

/** 品类 rail（商品品类钻取脊柱）：横向商品品类 chips，每项带待验证预测数。
 * 点击跳 /forecast?category=id 钻取该品类。vertical 形态是预测记录页左栏（≥1024）：
 * 纸色底 / border-r 边线 / 选中 brass 左侧条 + bg-paper；横向形态用于窄屏。
 * 读者词统一为「品类」，文字 ≥12px，可点区域 ≥44px 高。 */
export default function CategoryRail({ stories, activeId, vertical = false }: { stories: Story[]; activeId?: string; vertical?: boolean }) {
  const ledgerTitle = MACRO_MODE ? '预测记录' : '预测记录（可选）'
  const groupLabel = MACRO_MODE ? '品类预测' : '品类分析（可选）'
  if (vertical) {
    return (
      <nav aria-label={groupLabel} className="flex w-[112px] shrink-0 flex-col overflow-y-auto border-r border-rule bg-paper2/50">
        <Link
          to="/forecast"
          title={`${ledgerTitle}：全部品类`}
          className={cn(
            'relative flex min-h-11 flex-col items-center justify-center gap-0.5 border-b border-rule px-1.5 py-2.5 text-center transition',
            !activeId ? 'bg-paper font-semibold text-brass' : 'text-ink hover:bg-paper2',
          )}
        >
          {!activeId && <span className="absolute left-0 top-0 h-full w-[3px] bg-brass" aria-hidden />}
          <span className="text-[13px] leading-5">全部</span>
          <span className="text-[12px] leading-4 tabular-nums text-ink2">{COMMODITY_CATEGORIES.length} 类</span>
        </Link>
        <span className="px-1.5 py-1.5 text-center text-[12px] leading-4 text-ink2" title="一条预测可归入多个品类，品类数量不可相加">品类</span>
        {COMMODITY_CATEGORIES.map((c) => {
          const rec = categoryRecord(c, stories)
          return (
            <Link
              key={c.id}
              to={`/forecast?category=${c.id}`}
              title={`${ledgerTitle}：${c.label}`}
              className={cn(
                'relative flex min-h-11 flex-col items-center justify-center gap-0.5 border-b border-rule px-1.5 py-2.5 text-center transition',
                activeId === c.id ? 'bg-paper font-semibold text-brass' : 'text-ink hover:bg-paper2',
              )}
            >
              {activeId === c.id && <span className="absolute left-0 top-0 h-full w-[3px] bg-brass" aria-hidden />}
              <span className="text-[13px] leading-5">{c.label}</span>
              <span className="text-[12px] leading-4 tabular-nums text-ink2">
                {MACRO_MODE
                  ? (rec.pending > 0 ? `${rec.pending} 预测` : '—')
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
          'inline-flex min-h-11 shrink-0 items-center border-r border-rule px-3 py-2 text-[13px] transition',
          !activeId ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:bg-paper2 hover:text-ink',
        )}
      >
        全部
        <span className={cn('ml-1 text-[12px]', !activeId ? 'text-paper/70' : 'text-ink2/70')} aria-hidden>→</span>
      </Link>
      <span className="shrink-0 px-2 text-[12px] text-ink2" title="一条预测可归入多个品类，品类数量不可相加">品类</span>
      {COMMODITY_CATEGORIES.map((c) => {
        const rec = categoryRecord(c, stories)
        return (
          <Link
            key={c.id}
            to={`/forecast?category=${c.id}`}
            title={`跳转到${ledgerTitle}：${c.label}`}
            className={cn(
              'inline-flex min-h-11 shrink-0 items-center border-r border-rule px-3 py-2 text-[13px] transition',
              activeId === c.id ? 'bg-ink font-semibold text-paper' : 'text-ink2 hover:bg-paper2 hover:text-ink',
            )}
          >
            {c.label}
            {MACRO_MODE ? rec.pending > 0 && (
              <span className={cn('ml-1.5 font-mono text-[12px] tabular-nums', activeId === c.id ? 'text-paper/80' : 'text-ink2')}>
                {rec.pending} 预测
              </span>
            ) : rec.total > 0 && (
              <span className={cn('ml-1.5 font-mono text-[12px] tabular-nums', activeId === c.id ? 'text-paper/80' : 'text-ink2')}>
                {rec.pending > 0 ? `${rec.pending}待` : ''}
                {rec.rate != null ? `${rec.pending > 0 ? '·' : ''}${Math.round(rec.rate * 100)}%` : ''}
              </span>
            )}
            <span className={cn('ml-1 text-[12px]', activeId === c.id ? 'text-paper/70' : 'text-ink2/70')} aria-hidden>→</span>
          </Link>
        )
      })}
    </nav>
  )
}
