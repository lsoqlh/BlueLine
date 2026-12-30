import { useMemo, useState } from 'react'
import { Sparkles } from 'lucide-react'
import type { Story } from '@/types/news'
import { storyKindOf } from '../../../../server/modules/process/stock-topics.mjs'
import { adminHeaders } from '@/modules/present/lib/api'
import { fmtDate, fmtDateCN } from '@/modules/present/lib/dates'
import { visibleForecastEvents, eventRecord } from '@/modules/present/lib/signals'
import { CONF_COLOR, CONF_LABEL, forecastEmptyText } from '@/modules/present/lib/predictions-ui'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { forecastStatus, periodOfForecast } from '@/modules/present/lib/historyPeriods'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import ForecastDetail from './ForecastDetail'

/** AI 预测卡片：管理员可生成/重新推测，结果持久化后所有人可。 */
export default function ForecastCard({
  story, isAdmin, llmReady, onGenerated, onTickerClick,
}: {
  story: Story
  isAdmin: boolean
  llmReady: boolean
  onGenerated: () => Promise<void>
  /** 点击预测事件里标注的股票代码：进入/创建个股专题 */
  onTickerClick?: (symbol: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const today = todayLocal()
  const forecast = story.forecast
  const entries = visibleForecastEvents(forecast, MACRO_MODE)
  const pending = entries.filter((event) => !event.verdict)
  const decided = entries.filter((event) => event.verdict)
  const rec = useMemo(() => (!MACRO_MODE && forecast ? eventRecord([story]) : null), [forecast, story])
  const stock = storyKindOf(story) === 'stock'
  if (stock && !forecast && !story.analysis) return null

  const generate = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await fetch('/api/story/forecast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ storyId: story.id }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok) throw new Error(out?.error ?? `HTTP ${res.status}`)
      await onGenerated()
    } catch (err) {
      setError(String((err as Error)?.message ?? err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section id="forecast" className="mt-6 scroll-mt-20 border-t-2 border-blue bg-paper2/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="inline-flex items-center gap-1.5 font-serif text-[18px] font-bold text-blue">
          <Sparkles className="h-4 w-4" aria-hidden />
          {stock ? (forecast ? '历史预测与分析' : '公司研究') : 'AI 预测'}
        </h2>
        {!stock && <span className="text-[12px] text-ink2">AI 根据已有动态推测，不构成投资建议</span>}
        {rec && (
          <span className="text-[12px] tabular-nums text-ink2">
            {rec.rate == null
              ? (rec.hit + rec.miss >= 5 ? '本专题命中率 —' : '本专题样本不足')
              : `本专题命中率 ${Math.round(rec.rate * 100)}%`}
            {(rec.hit + rec.partial + rec.miss > 0) && `（命中 ${rec.hit} · 部分 ${rec.partial} · 未中 ${rec.miss}）`}
          </span>
        )}
        {rec && stock && (
          <span className="w-full text-[12px] leading-5 text-ink2">
            仅计个股直接关联的事件预测（本股共 {rec.total} 笔）；跨专题（如恒指）另计——见预测记录
          </span>
        )}
        {isAdmin && !stock && (
          <button
            type="button"
            disabled={!llmReady || busy}
            onClick={generate}
            className={cn(
              'ml-auto rounded-none border px-2.5 py-1 text-[12px] transition active:scale-95',
              llmReady
                ? 'border-blue/50 bg-blue/10 text-blue hover:bg-blue/20'
                : 'cursor-not-allowed border-rule text-ink2',
            )}
            title={llmReady ? '让 DeepSeek 根据时间线已有动态推测后续可能发生的事件与日期' : '需要配置 DeepSeek 密钥的 AI 桥接服务器'}
          >
            {busy ? '推测中...' : forecast ? '重新推测' : '生成预测'}
          </button>
        )}
      </div>
      {error && <p className="mt-2 text-xs text-up">{error}</p>}
      {!MACRO_MODE && story.analysis && (
        <div className="mt-3 rounded-none border border-blue/25 bg-paper/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-blue">基本面分析</span>
            <span className="text-[12px] text-ink2">更新于 {fmtDateCN(story.analysis.at)}</span>
          </div>
          {story.analysis.summary && (
            <p className="mt-1.5 text-[13px] leading-relaxed text-ink">{story.analysis.summary}</p>
          )}
          <dl className="mt-2 space-y-1.5">
            {story.analysis.sections.map((sec) => (
              <div key={sec.key} className="flex gap-2 text-[12px] leading-relaxed">
                <dt className="shrink-0 font-medium text-blue/80">{sec.title}</dt>
                <dd className="min-w-0 text-ink2">{sec.text}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {!stock && !pending.length && (
        <p className="mt-3 text-[13px] leading-6 text-ink2">{forecast ? '暂无待验证预测。' : forecastEmptyText(story).long}</p>
      )}
      {pending.map((event, i) => (
        <details key={`${event.created}-${event.date}-${event.title}`} open={i === 0} className="mt-3 border-t border-rule">
          <summary className="min-h-11 cursor-pointer py-2 text-[14px] leading-6">
            <span className="text-blue">{forecastStatus(event, today)} · {periodOfForecast(event)}</span>
            {event.confidence && (
              <span className={cn('ml-2 whitespace-nowrap border px-1 text-[12px]', CONF_COLOR[event.confidence])}>
                {CONF_LABEL[event.confidence]}
              </span>
            )}
            <span className="mt-1 block text-[15px] font-semibold">{event.title}</span>
          </summary>
          <ForecastDetail event={event} events={story.events} />
          {!MACRO_MODE && onTickerClick && event.tickers?.map((symbol) => (
            <button key={symbol} type="button" className="mr-2 min-h-11 text-blue" onClick={() => onTickerClick(symbol)}>{symbol}</button>
          ))}
        </details>
      ))}
      {decided.length > 0 && (
        <div className="mt-4 border-t border-ink pt-3">
          <h3 className="font-serif text-[16px] font-bold">近期验证记录</h3>
          <p className="mt-1 text-[12px] leading-5 text-ink2">本专题最多展示最近 20 条验证记录。展开可查看当时依据和验证结果。</p>
          {decided.map((event) => (
            <details key={`${event.created}-${event.date}-${event.title}`} data-history-item className="border-b border-rule">
              <summary className="min-h-11 cursor-pointer py-2 text-[14px] leading-6">
                <span className="font-semibold">{forecastStatus(event, today)}</span>
                <span className="ml-2 text-[13px] tabular-nums text-ink2">{fmtDate(event.verdict?.gradedAt) || '验证日期未记录'}</span>
                <span className="mt-0.5 block">{event.title}</span>
              </summary>
              <div className="pb-3"><ForecastDetail event={event} events={story.events} /></div>
            </details>
          ))}
        </div>
      )}
    </section>
  )
}
