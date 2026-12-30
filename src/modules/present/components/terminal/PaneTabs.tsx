import { cn } from '@/modules/present/lib/utils'

export type Pane = 'list' | 'overview' | 'events'

interface Props {
  active: Pane
  onSelect: (pane: Pane) => void
  hasStory: boolean
  commodity?: boolean
  mobile?: boolean
}

const DETAILS = ['overview', 'events'] as const
const ALL = ['list', ...DETAILS] as const

/** Commodities without a story still have a price overview. */
export default function PaneTabs({ active, onSelect, hasStory, commodity, mobile }: Props) {
  const label = { list: commodity ? '品种' : '列表', overview: '概览', events: '事件线' }
  const disabled = (pane: Pane) => !hasStory && (pane === 'events' || (pane === 'overview' && !commodity))

  if (mobile) {
    return (
      <nav aria-label={commodity ? '商品栏目切换（移动端）' : '栏目切换（移动端）'} className="flex shrink-0 border-t border-rule bg-paper">
        {ALL.map((pane) => (
          <button
            key={pane}
            type="button"
            disabled={disabled(pane)}
            aria-current={active === pane ? 'page' : undefined}
            onClick={() => onSelect(pane)}
            className={cn(
              'flex-1 border-r border-rule px-2 py-2.5 text-center text-[12px] transition last:border-r-0',
              active === pane ? 'bg-paper2 font-semibold text-ink' : 'text-ink2 hover:text-ink',
              disabled(pane) && 'cursor-not-allowed opacity-50',
            )}
          >
            {label[pane]}
          </button>
        ))}
      </nav>
    )
  }

  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-rule px-2 py-1.5" role="tablist" aria-label={commodity ? '商品主区切换' : '主区切换'}>
      {DETAILS.map((pane) => (
        <button
          key={pane}
          type="button"
          role="tab"
          aria-selected={active === pane}
          disabled={disabled(pane)}
          onClick={() => onSelect(pane)}
          className={cn(
            'rounded-none border px-2.5 py-1 text-[11px] transition',
            active === pane ? 'border-brass font-semibold text-brass' : 'border-transparent text-ink2 hover:text-ink',
            disabled(pane) && 'cursor-not-allowed opacity-50',
          )}
        >
          {label[pane]}
        </button>
      ))}
    </div>
  )
}
