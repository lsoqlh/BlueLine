import { Link } from 'react-router'
import type { NewsEvent } from '@/types/news'
import { getSource } from '@/data/mockData'
import { fmtDateMD } from '@/modules/present/lib/dates'
import { eventConfidence } from '@/modules/present/lib/confidence'

/** 未经证实事件隔离区：不混入主时间线，默认折叠，明确“不是已确认事实”。 */
export default function RumorWatch({ events }: { events: NewsEvent[] }) {
  if (!events.length) return null
  return (
    <details data-block="rumor-watch" className="mt-4 border border-brass/40 bg-brass/5 px-3 py-2">
      <summary className="cursor-pointer text-[12px] font-semibold text-ink">
        未经证实 · Rumor Watch
        <span className="ml-2 font-mono text-[11px] font-normal text-ink2">{events.length} 条 · 单一社媒/匿名来源</span>
      </summary>
      <p className="mt-1.5 text-[11px] leading-4 text-ink2">
        以下条目只来自 OSINT/传闻级来源，未达到“已确认/报道中”门槛；仅作线索保留，不作为事实引用，也不进入主时间线。
      </p>
      <ul className="mt-2 divide-y divide-rule/60">
        {events.map((ev) => {
          const sources = ev.sourceIds.map((id) => getSource(id)?.name).filter(Boolean).slice(0, 3)
          return (
            <li key={ev.id} className="py-2">
              <div className="flex items-baseline gap-2">
                <span className="shrink-0 border border-brass/50 px-1 py-px text-[11px] text-brass">
                  {eventConfidence(ev) === 'unverified' ? '未经证实' : '待核'}
                </span>
                <Link to={`/event/${encodeURIComponent(ev.id)}`} className="min-w-0 text-[12px] leading-[1.7] text-ink hover:underline">
                  {ev.title}
                </Link>
              </div>
              <p className="mt-0.5 text-[11px] leading-4 text-ink2">
                {fmtDateMD(ev.date)} · {sources.length ? sources.join('/') : '无信源'} · 仅线索
              </p>
            </li>
          )
        })}
      </ul>
    </details>
  )
}
