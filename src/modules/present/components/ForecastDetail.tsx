import { Link } from 'react-router'
import type { ForecastEvent, NewsEvent } from '@/types/news'
import { CleanText } from '@/modules/present/lib/cleanText'
import { todayLocal } from '@/modules/present/lib/utils'
import { fmtDate } from '@/modules/present/lib/dates'
import { forecastStatus, periodOfForecast } from '@/modules/present/lib/historyPeriods'
import { ReversalTag } from '@/modules/present/components/CorrectionMarks'

const methods = {
  code: '程序按规则核对',
  llm: 'AI 模型核对',
  'llm-recheck': 'AI 模型复核',
  human: '人工核对',
  backfill: '历史记录补录',
}

function References({ ids, events, label }: { ids?: string[]; events?: NewsEvent[]; label: string }) {
  const refs = [...new Set(ids?.filter(Boolean))]
  if (!refs.length) return <span>未记录可查看的事件链接</span>
  return (
    <ul className="space-y-1">
      {refs.map((id, i) => {
        const event = events?.find((e) => e.id === id)
        return (
          <li key={id}>
            <Link className="inline-flex min-h-6 items-center text-blue underline decoration-rule underline-offset-4 hover:decoration-blue"
              to={`/event/${encodeURIComponent(id)}`}>
              {event ? `${fmtDate(event.date)} · ${event.title}${event.hasCorrection ? '（已更正）' : ''}` : `查看${label} ${i + 1} →`}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

export default function ForecastDetail({ event, events }: { event: ForecastEvent; events?: NewsEvent[] }) {
  const { verdict } = event
  return (
    <dl data-forecast-detail className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-l-2 border-blue/40 pl-3 text-[13px] leading-6 text-ink2 [overflow-wrap:anywhere]">
      <dt className="font-semibold text-ink">生成日期</dt>
      <dd className="tabular-nums">{fmtDate(event.created) || '未记录'}</dd>
      <dt className="font-semibold text-ink">预计时间</dt>
      <dd className="tabular-nums">{periodOfForecast(event)}</dd>
      <dt className="font-semibold text-ink">当时依据</dt>
      <dd><CleanText text={event.rationale || '未记录'} /></dd>
      <dt>引用事件</dt>
      <dd><References ids={event.evidenceEventIds} events={events} label="当时引用的事件" /></dd>
      <dt className="font-semibold text-ink">拟核对来源</dt>
      <dd><CleanText text={event.resolutionSource || '未指定'} /></dd>
      <dt className="font-semibold text-ink">证伪条件</dt>
      <dd><CleanText text={event.falsification || '未指定'} /></dd>
      {verdict ? (
        <>
          <dt className="border-t border-rule pt-2 font-semibold text-ink">实际验证</dt>
          <dd className="border-t border-rule pt-2">
            {forecastStatus(event, todayLocal())} · {fmtDate(verdict.gradedAt) || '日期未记录'} · {(verdict.gradedBy && methods[verdict.gradedBy]) || '方式未记录'}
          </dd>
          <dt>结果说明</dt>
          <dd>{verdict.note ? <><ReversalTag note={verdict.note} className="mr-1" /><CleanText text={verdict.note} /></> : '暂无说明'}</dd>
          <dt>验证证据</dt>
          <dd><References ids={verdict.evidenceEventIds} events={events} label="验证引用的事件" /></dd>
        </>
      ) : (
        <>
          <dt className="font-semibold text-ink">验证进度</dt>
          <dd>{event.predType === 'calendar' ? '日程提醒，不参与预测验证' : '待验证，尚无结论'}</dd>
        </>
      )}
    </dl>
  )
}
