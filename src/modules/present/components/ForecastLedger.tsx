import { useEffect, useId, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useNews } from '@/modules/present/store/newsStore'
import { cn, todayLocal } from '@/modules/present/lib/utils'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import { fmtDate } from '@/modules/present/lib/dates'
import { CleanText } from '@/modules/present/lib/cleanText'
import type { ForecastEvent, Story } from '@/types/news'
import ForecastDetail from './ForecastDetail'
import { forecastDeadline, forecastStatus } from '@/modules/present/lib/historyPeriods'
import { visibleForecastEvents, eventRecord, eventRecordBySensitivity, eventRecordByPrecision, RATE_MIN, verdictCountLabel, type TrackRecord } from '@/modules/present/lib/signals'
import { CONF_COLOR, CONF_LABEL, CONF_TITLE_NOTE, DUE_RULE_NOTE } from '@/modules/present/lib/predictions-ui'
import { ReversalTag } from '@/modules/present/components/CorrectionMarks'
import { feedValueScore, storyUrlOf } from '@/modules/present/lib/feed'

const SAMPLE_LOW = 30
const verifiableOf = (r: TrackRecord) => r.hit + r.miss

function rateWithDenominator(r: TrackRecord): string {
  const done = verifiableOf(r)
  if (done === 0) return '暂无已验证样本'
  if (r.rate == null) return `—（${r.hit}/${done} 可证实，不足 ${RATE_MIN} 笔）`
  const base = `${Math.round(r.rate * 100)}%（${r.hit}/${done} 可证实）`
  return done < SAMPLE_LOW ? `${base} · 样本少` : base
}

const RATE_NOTE = '命中率 = 命中 ÷（命中 + 未中），部分命中与无法验证单独计数、均不计入分母，可证实（命中+未中）满 5 笔才显示。已确认日程（已公告的财报日/政策生效日等，非推测）另栏标注、不计入命中率。预测到期后用实际动态核对：对了盖「命中」、核心进展已发生但未完全达成盖「部分」、错了盖「未中」、查无任何证据盖「无法验证」、未到期显示「待验证」。'

const EVENT_RATE_NOTE = `事件预测命中率 = 命中 ÷（命中 + 未中）。部分命中与无法验证单独计数、均不计入分母；已确认日程（已公告的财报日/政策生效日等，非推测）另栏标注、不计入；可证实（命中+未中）满 ${RATE_MIN} 笔才显示百分比，未满只展示真实计数；低于 ${SAMPLE_LOW} 笔另标「样本少」——小样本百分比波动大，不要当稳定胜率。命中率旁边永远同时给出「命中/可证实」的分子分母。`

export type LedgerTab = 'all' | 'watch' | 'cat'
const tabs: [LedgerTab, string][] = [['all', '全部'], ['watch', '我关注的专题'], ['cat', '当前品类']]

interface LedgerProps {
  stories: Story[]
  scopedStories: Story[]
  categoryLabel?: string
  watchEmpty: boolean
  tab: LedgerTab
  onTabChange: (tab: LedgerTab) => void
}

interface Entry {
  story: Story
  event: ForecastEvent
  at: string
}

function entries(stories: Story[]): Entry[] {
  return stories.flatMap(story => visibleForecastEvents(story.forecast, MACRO_MODE)
    .map(event => ({ story, event, at: event.verdict?.gradedAt ?? event.date ?? '' })))
}

function scenarioDueText(event: ForecastEvent): string {
  if (event.dateSensitivity === 'date_insensitive') return '无固定到期日 · 持续观察'
  const d = forecastDeadline(event)
  return d ? `到期日 ${d}` : '到期日待定'
}

export default function ForecastLedger(props: LedgerProps) {
  const { scopedStories, tab, onTabChange, categoryLabel } = props
  const { pending, graded } = useMemo(() => {
    const now = Date.now()
    const rows = entries(scopedStories)
    const graded = rows.filter(({ event }) => event.verdict).sort((a, b) => b.at.localeCompare(a.at))
    // Score each row once with the same rules as the Today feed. Break ties by date.
    const pending = rows.filter(({ event }) => !event.verdict)
      .map(({ event, story, at }) => ({
        event, story, at,
        score: feedValueScore({ ...event, kind: 'event', text: event.title, story, at, sensitivity: event.dateSensitivity ?? 'date_sensitive' }, now),
      }))
      .sort((a, b) => b.score - a.score || b.at.localeCompare(a.at))
    return { pending, graded }
  }, [scopedStories])
  const filters = (
    <div className={cn('flex flex-wrap border-b border-rule', MACRO_MODE ? 'mb-1 mt-3' : 'mb-2')} role="group" aria-label="预测范围">
      {tabs.map(([id, label]) => {
        const disabled = MACRO_MODE && id === 'cat' && !categoryLabel
        return (
          <button key={id} type="button" aria-pressed={tab === id} disabled={disabled}
            title={disabled ? '在品类栏选择品类后查看' : id === 'cat' && categoryLabel ? `当前品类：${categoryLabel}` : undefined}
            onClick={() => onTabChange(id)}
            className={cn('border-b-2 px-3 transition',
              MACRO_MODE ? 'min-h-11 py-1.5 text-[14px] leading-5' : 'py-1 text-[12px] tracking-[0.15em]',
              tab === id ? 'border-ink font-semibold text-ink' : 'border-transparent text-ink2 hover:text-ink',
              disabled && 'cursor-not-allowed text-ink2/50 hover:text-ink2/50')}>
            {label}
          </button>
        )
      })}
    </div>
  )
  const Ledger = MACRO_MODE ? MacroLedger : FullLedger
  return <Ledger {...props} filters={filters} pending={pending} graded={graded} />
}

type LedgerView = LedgerProps & { filters: React.ReactNode; pending: Entry[]; graded: Entry[] }

function MacroLedger({ tab: activeTab, watchEmpty, categoryLabel, filters, pending, graded }: LedgerView) {
  const todayStr = todayLocal()
  const [visiblePending, setVisiblePending] = useState(20)
  const [reviewing, setReviewing] = useState(false)
  const [scenarioQuery, setScenarioQuery] = useState('')
  const [scenarioSort, setScenarioSort] = useState<'focus' | 'due'>('focus')
  const [expandedScenarios, setExpandedScenarios] = useState<Set<string>>(() => new Set())
  const searchId = useId()
  const sortId = useId()
  const listId = useId()
  useEffect(() => { setVisiblePending(20) }, [activeTab, scenarioQuery, scenarioSort, categoryLabel, reviewing])
  const scenarios = reviewing ? graded : pending
  const heading = reviewing ? '近期验证记录' : '待验证预测'
  const q = scenarioQuery.trim().toLowerCase()
  const searched = q
    ? scenarios.filter((s) => s.event.title.toLowerCase().includes(q) || s.story.title.toLowerCase().includes(q))
    : scenarios
  const sorted = !reviewing && scenarioSort === 'due'
    ? [...searched].sort((a, b) => {
        const ad = forecastDeadline(a.event)
        const bd = forecastDeadline(b.event)
        if (ad && bd) return ad.localeCompare(bd)
        if (ad) return -1
        if (bd) return 1
        return 0
      })
    : searched
  const shown = sorted.slice(0, visiblePending)
  const toggleScenario = (key: string) => {
    setExpandedScenarios((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  return (
    <section data-ledger-mode="scenario" data-scenario-count={scenarios.length} aria-label={heading} className="border-t border-ink pt-4">
      <div className="mb-3 flex gap-1" role="group" aria-label="验证进度">
        {([false, true] as const).map((review) => (
          <button key={String(review)} type="button" data-forecast-view={review ? 'history' : 'pending'}
            aria-pressed={review === reviewing}
            onClick={() => setReviewing(review)}
            className={cn('min-h-11 border px-3 text-[14px] font-semibold', reviewing === review ? 'border-ink bg-ink text-paper' : 'border-rule text-ink2 hover:bg-paper2')}>
            {review ? '验证记录' : '待验证'}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="font-serif text-[20px] font-bold leading-snug text-ink">{heading}</h2>
        <span className="text-[13px] leading-5 tabular-nums text-ink2" role="status" aria-live="polite">
          {watchEmpty
            ? '尚未关注专题'
            : q
              ? `找到 ${searched.length} 条（共 ${scenarios.length} 条）`
              : `共 ${scenarios.length} 条`}
        </span>
      </div>
      <p className="mt-1 max-w-[68ch] text-[14px] leading-[1.65] text-ink2">
        {reviewing
          ? '每个专题最多展示近期 20 条验证记录。展开可核对原预测、验证方式和实际引用的事件。'
          : '展开可查看生成日期、当时依据、拟核对的来源和证伪条件。已到期但尚无结论的预测也列在这里。'}
      </p>
      {filters}
      {!categoryLabel && (
        <p className="mt-1.5 text-[13px] leading-5 text-ink2">在品类栏选择一个品类后，可查看该品类的预测。</p>
      )}
      {categoryLabel && activeTab === 'cat' && (
        <p className="mt-1.5 text-[13px] leading-5 text-ink2">当前品类：{categoryLabel}</p>
      )}
      {scenarios.length > 0 && (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <label htmlFor={searchId} className="block text-[13px] leading-5 text-ink2">
              搜索预测（标题或专题）
            </label>
            <input
              id={searchId}
              data-scenario-search
              type="search"
              value={scenarioQuery}
              onChange={(e) => setScenarioQuery(e.target.value)}
              placeholder="输入关键词"
              className="mt-1 min-h-11 w-full rounded-none border border-rule bg-paper px-3 text-[15px] leading-6 text-ink placeholder:text-ink2/60 focus:border-ink focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
            />
          </div>
          {!reviewing && <div className="shrink-0">
            <label htmlFor={sortId} className="block text-[13px] leading-5 text-ink2">排序</label>
            <select
              id={sortId}
              data-scenario-sort
              value={scenarioSort}
              onChange={(e) => setScenarioSort(e.target.value === 'due' ? 'due' : 'focus')}
              className="mt-1 min-h-11 w-full rounded-none border border-rule bg-paper px-2.5 text-[14px] leading-6 text-ink focus:border-ink focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink sm:w-auto"
            >
              <option value="focus">最受关注</option>
              <option value="due">最快到期</option>
            </select>
          </div>}
        </div>
      )}
      {q && !watchEmpty && (
        <p className="mt-2 text-[13px] leading-5 text-ink2">
          正在搜索“{scenarioQuery.trim()}”。
          <button
            type="button"
            onClick={() => setScenarioQuery('')}
            className="ml-1 min-h-6 text-blue underline decoration-rule underline-offset-2 hover:decoration-ink"
          >
            清除搜索
          </button>
        </p>
      )}
      {watchEmpty ? (
        <div data-scenario-empty className="mt-3 border border-rule bg-paper2/30 px-4 py-8 text-center">
          <p className="text-[15px] font-semibold leading-6 text-ink">还没有关注的专题</p>
          <p className="mt-1 text-[13px] leading-6 text-ink2">到专题总览逛逛，关注后在「我关注的专题」里查看相关预测。</p>
          <Link
            to="/"
            className="mt-3 inline-flex min-h-11 items-center border border-ink px-4 text-[13px] font-semibold text-ink transition hover:bg-paper2"
          >
            去专题总览
          </Link>
        </div>
      ) : sorted.length === 0 ? (
        <p data-scenario-empty className="mt-3 border-t border-rule pt-3 text-[14px] leading-6 text-ink2">
          {q
            ? `没有找到与“${scenarioQuery.trim()}”匹配的预测。换个关键词，或清除搜索查看全部。`
            : reviewing ? '此范围暂无可展示的验证记录。'
            : activeTab === 'watch'
              ? '你关注的专题目前没有待验证预测。'
              : activeTab === 'cat'
                ? '当前品类暂无待验证预测。'
                : '目前没有待验证预测。'}
        </p>
      ) : (
        <ol id={listId} className="mt-2 border-t border-rule">
          {shown.map((s, i) => {
            const conf = s.event.confidence
            const key = `${s.story.id}|${s.at}|${s.event.title}`
            const open = expandedScenarios.has(key)
            const detailId = `${listId}-detail-${i}`
            const previewText = s.event.rationale || s.event.falsification || s.event.resolutionSource || ''
            const previewKind = s.event.rationale ? '依据' : s.event.falsification ? '什么情况下算错' : '验证来源'
            return (
              <li key={`scenario-${key}-${i}`} data-scenario-item data-history-item={reviewing || undefined} className="border-b border-rule py-4 last:border-b-0">
                <span className="inline-block border border-ink2/40 px-1.5 py-0.5 text-[12px] leading-4 text-ink2">{forecastStatus(s.event, todayStr)}</span>
                <h3 className="mt-1.5 max-w-[68ch] text-[15px] font-semibold leading-[1.6] text-ink">
                  <Link
                    to={`/story/${s.story.id}#forecast`}
                    className="block min-h-11 py-1 text-ink underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
                  >
                    {s.event.title}
                  </Link>
                </h3>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-5 text-ink2">
                  {conf && !reviewing && <span
                    className={cn('border px-1.5 py-0.5 text-[12px] font-semibold leading-4', CONF_COLOR[conf])}
                    title={CONF_TITLE_NOTE}
                  >
                    {CONF_LABEL[conf]}
                  </span>}
                  <span>{reviewing ? `验证日期 ${fmtDate(s.event.verdict?.gradedAt) || '未记录'}` : scenarioDueText(s.event)}</span>
                  <span aria-hidden>·</span>
                  <Link
                    to={`/story/${s.story.id}#forecast`}
                    className="min-h-6 min-w-0 break-words text-blue underline decoration-rule underline-offset-2 hover:decoration-ink"
                  >
                    {s.story.title}
                  </Link>
                </div>
                {previewText && !open && !reviewing && (
                  <p className="mt-2 line-clamp-2 max-w-[68ch] text-[15px] leading-[1.65] text-ink2">
                    <span className="font-semibold text-ink">{previewKind}：</span>
                    <CleanText text={previewText} />
                  </p>
                )}
                {open && (
                  <div id={detailId}>
                    <ForecastDetail event={s.event} events={s.story.events} />
                  </div>
                )}
                <button
                  type="button"
                  data-scenario-expand
                  aria-expanded={open}
                  aria-controls={open ? detailId : undefined}
                  onClick={() => toggleScenario(key)}
                  className="mt-1 inline-flex min-h-11 items-center text-[13px] font-semibold leading-5 text-brass underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
                >
                  {open ? '收起依据 ▴' : reviewing ? '展开依据与验证结果 ▾' : '展开依据 ▾'}
                </button>
              </li>
            )
          })}
        </ol>
      )}
      {sorted.length > visiblePending && (
        <button
          type="button"
          data-scenario-load-more
          onClick={() => setVisiblePending((n) => n + 40)}
          className="mt-3 min-h-11 w-full rounded-none border border-rule px-3 py-2 text-[13px] leading-5 text-ink transition hover:border-ink2 hover:bg-paper2"
        >
          加载更多预测（已显示 {shown.length} / 共 {sorted.length} 条）
        </button>
      )}
    </section>
  )
}

function peerGroup({ story, event }: Entry) {
  return `${(story.tags ?? []).slice(0, 2).sort().join('|')}|${event.dateSensitivity ?? 'date_sensitive'}`
}

function Basis({ event }: { event: ForecastEvent }) {
  return (
    <>
      {event.rationale && <p className="mt-0.5 text-[12px] leading-5 text-ink2">
        <span className="font-semibold text-brass">依据：</span><CleanText text={event.rationale} />
      </p>}
      {event.resolutionSource && <p className="mt-0.5 text-[12px] leading-5 text-ink2"><strong>验证来源：</strong>{event.resolutionSource}</p>}
      {event.falsification && <p className="mt-0.5 text-[12px] leading-5 text-ink2"><strong>证伪条件：</strong>{event.falsification}</p>}
    </>
  )
}

function CalendarTag() {
  return <span className="rounded-none border border-ink2/40 px-1 py-px text-[12px] leading-4" title="已公告的日程不计入命中率">已确认日程</span>
}

function FullLedger({ stories, scopedStories, filters, pending, graded, tab, categoryLabel }: LedgerView) {
  const [showGraded, setShowGraded] = useState(false)
  const [visiblePending, setVisiblePending] = useState(20)
  useEffect(() => { setVisiblePending(20) }, [tab, categoryLabel])
  const { ensureStoryRecords } = useNews()
  useEffect(() => { void ensureStoryRecords() }, [ensureStoryRecords])

  // Compare with the same tags and date sensitivity across all stories.
  const all = useMemo(() => entries(stories), [stories])
  const historyByKey = useMemo(() => {
    const out = new Map<string, { hit: number; n: number }>()
    for (const row of all) {
      const status = row.event.verdict?.status
      if (status !== 'hit' && status !== 'miss') continue
      const key = peerGroup(row)
      const cur = out.get(key) ?? { hit: 0, n: 0 }
      if (status === 'hit') cur.hit++
      cur.n++
      out.set(key, cur)
    }
    return out
  }, [all])

  // Headline rates use all stored outcomes. Group totals count only visible rows.
  const eventRec = useMemo(() => eventRecord(scopedStories), [scopedStories])
  const breakdown = useMemo(() => [
    ['日期敏感', eventRecordBySensitivity(scopedStories, 'date_sensitive')],
    ['持续观察', eventRecordBySensitivity(scopedStories, 'date_insensitive')],
    ['精度·当日', eventRecordByPrecision(scopedStories, 'day')],
    ['精度·当周', eventRecordByPrecision(scopedStories, 'week')],
    ['精度·当月', eventRecordByPrecision(scopedStories, 'month')],
  ] as const, [scopedStories])
  const counts = { hit: 0, miss: 0, partial: 0, unverifiable: 0 }
  for (const { event } of graded) if (event.verdict) counts[event.verdict.status]++
  const confirmPending = pending.filter(({ event }) => event.predType === 'calendar').length
  const eventDone = verifiableOf(eventRec)
  const today = todayLocal()
  const expiredCalendar = ({ event, at }: Entry) => event.predType === 'calendar' && at.slice(0, 10) <= today
  const earliestDue = pending.map(({ event }) => forecastDeadline(event)).filter(Boolean).sort()[0] ?? '待定'
  const now = Date.now()
  const dueSoon = pending.filter(({ at }) => {
    const date = Date.parse(at)
    return date >= now - 86400000 && date <= now + 7 * 86400000
  }).length

  if (!all.length) {
    return (
      <div className="border border-ink px-3 py-3">
        <div className="flex items-baseline gap-3" title={RATE_NOTE}>
          <span className="font-mono text-[20px] font-semibold tabular-nums text-ink">—</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">命中 0</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">未中 0</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">部分 0</span>
          <span className="font-mono text-[12px] tabular-nums text-ink2">无法验证 0</span>
          <span className="ml-auto font-mono text-[12px] tracking-[0.2em] text-ink2">待验证 0</span>
        </div>
      </div>
    )
  }

  return (
    <div>
      {showGraded && graded.length > 0 && (
        <div className="sticky top-0 z-10 flex items-center justify-end border-b border-rule bg-paper/95 px-1 py-1 backdrop-blur">
          <button
            type="button"
            onClick={() => setShowGraded(false)}
            className="rounded-none border border-ink px-2.5 py-0.5 text-[12px] font-semibold text-ink transition hover:border-ink2 hover:bg-paper2"
            title={`收起已复盘明细（已复盘 ${graded.length} 笔展开中，滑到哪里都能收）`}
          >
            收起已复盘 ▴
          </button>
        </div>
      )}
      {filters}
      <div className="mb-3 border border-ink px-3 py-2">
        <div className="grid grid-cols-1 gap-3">
          <div>
            <div className="text-[12px] tracking-wide text-ink2">事件预测</div>
            <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-1 font-mono tabular-nums text-ink">
              <span className="text-[12px] text-ink2">命中率</span>
              {eventDone === 0 ? (
                <span className="text-[15px] font-semibold">样本不足 · 暂无已验证样本</span>
              ) : eventDone < SAMPLE_LOW ? (
                <>
                  <span
                    className="rounded-none border border-ink2/40 px-1 py-px text-[12px] font-semibold leading-4 text-ink"
                    title={`可证实样本 ${eventDone} 笔 < ${SAMPLE_LOW} 笔：命中率波动大，请当小样本读数，不要当稳定胜率`}
                  >
                    样本不足
                  </span>
                  <span className="whitespace-nowrap text-[13px] font-semibold text-ink">
                    {eventRec.rate == null ? `暂不计命中率（${eventRec.hit}/${eventDone} 可证实）` : `${Math.round(eventRec.rate * 100)}%（${eventRec.hit}/${eventDone} 可证实 · 小样本）`}
                  </span>
                </>
              ) : (
                <span className="whitespace-nowrap">
                  <span className="text-[20px] font-semibold">{eventRec.rate == null ? '—' : `${Math.round(eventRec.rate * 100)}%`}</span>
                  <span className="text-[12px] text-ink2">（{eventRec.hit}/{eventDone} 可证实）</span>
                </span>
              )}
              <span className="cursor-help text-[12px] text-ink2 underline decoration-rule underline-offset-2" title={EVENT_RATE_NOTE}>?</span>
            </div>
            <p className="mt-0.5 text-[12px] leading-5 text-ink2" data-ledger-headline>
              已复盘 {graded.length} 笔 · 可证实 {eventDone} 笔
              {eventDone < SAMPLE_LOW ? ` · 满 ${SAMPLE_LOW} 笔才谈稳定命中率` : ''}
              {eventRec.partial + eventRec.unverifiable > 0 ? ` · 部分/无法验证 ${eventRec.partial + eventRec.unverifiable} 笔不计入分母` : ''}
            </p>
            <details data-block="ledger-breakdown" className="mt-1 border-t border-rule pt-1">
              <summary className="min-h-11 cursor-pointer list-inside text-[12px] leading-4 text-ink2">
                分项与口径（日期敏感 / 精度 / 已确认日程）
              </summary>
              <div className="mt-1">
                {breakdown.map(([label, record]) => (
                  <div key={label} className="mt-1 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 border-t border-rule pt-1 font-mono text-[12px] tabular-nums text-ink2">
                    <span className="shrink-0 tracking-wide text-ink2">{label}</span>
                    <span className="text-ink">命中率 {rateWithDenominator(record)}</span>
                    <span>{verdictCountLabel(record)}</span>
                  </div>
                ))}
                <div
                  className="mt-1 flex flex-wrap items-baseline gap-1.5 border-t border-rule pt-1 font-mono text-[12px] tabular-nums text-ink2"
                  title="已确认日程=已公告的日历日程（财报日/政策生效日/回购计划等，非推测），命中率高但零信息量——单独标注、不计入命中率；已确认日程到期后不作验证。主行「事件预测」即前瞻型（未发生前瞻）。计数为本页记录列表可见条目，非全库记录真源。"
                >
                  <span className="shrink-0 cursor-help tracking-wide text-ink2 underline decoration-rule underline-offset-2">已确认的日程（非推测）</span>
                  <span className="text-ink">待验证 {confirmPending}</span>
                  <span>不计入命中率</span>
                </div>
              </div>
            </details>
          </div>
        </div>
        <div className="mt-2 flex items-baseline gap-2 border-t border-rule pt-2 text-[12px] text-ink2">
          <span className="ml-auto whitespace-nowrap font-mono tracking-[0.2em]">待验证 {pending.length}</span>
          <span className="font-normal tracking-normal tabular-nums text-ink2">
            · 本页可见待验证（事件预测）
          </span>
        </div>
        <p
          className="mt-1 cursor-help border-t border-rule pt-1 text-[12px] leading-4 text-ink2 underline decoration-rule underline-offset-2"
          title="命中率只含事实锚定型前瞻预测：命中 ÷（命中+未中），部分命中与无法验证单独计数、均不计入分母，可证实满 5 笔才显示。已确认日程到期后不作验证（日历日程已过，无需预测对错）。"
        >
          口径：命中率只含事实锚定型前瞻预测——已确认日程（已公告的日历日程，非推测）另栏标注、不计入；部分 / 无法验证不计入分母。
        </p>
      </div>
      {eventDone === 0 && pending.length > 0 && (
        <div className="mb-3 border border-rule bg-paper2/30 px-3 py-2 text-[12px] leading-5 text-ink2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-ink">命中率尚未产生</span>
            <span className="font-mono tabular-nums text-ink">最早到期：{earliestDue}</span>
          </div>
        </div>
      )}

      <div>
        {graded.length > 0 && (
          <>
            <button
              type="button"
              aria-expanded={showGraded}
              onClick={() => setShowGraded((v) => !v)}
              className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-rule py-1.5 text-[12px] tracking-[0.2em] text-ink2 transition hover:text-ink"
            >
              <span className="shrink-0">已复盘 {graded.length} 笔</span>
              <span className="font-normal tracking-normal tabular-nums">
                {verdictCountLabel(counts)}
              </span>
              <span className="ml-auto shrink-0 font-normal tracking-normal">{showGraded ? '收起 ▴' : '展开 ▾'}</span>
            </button>
            {showGraded && (
              <div className="relative">
                {([['hit', '命中'], ['partial', '部分'], ['miss', '未中'], ['unverifiable', '无法验证']] as const).map(([key, label]) => {
                  const rows = graded.filter((s) => s.event.verdict?.status === key)
                  if (rows.length === 0) return null
                  return (
                    <div key={key}>
                      <div className="flex items-baseline gap-2 px-3 pb-1 pt-2 text-[12px] font-bold tracking-wider text-ink2">
                        <span className="shrink-0">{label}</span>
                        <span className="font-normal tracking-normal tabular-nums">{rows.length} 笔</span>
                      </div>
                      {rows.map((s, i) => (
                        <div key={`g-${s.story.id}-${s.at}-${i}`} className="seal-item flex items-start gap-3 border-b border-rule py-2.5 last:border-b-0">
                          <span className={cn('seal', key, 'press')}>
                            {label}
                          </span>
                          <div className="min-w-0 flex-1">
                            <Link to={storyUrlOf(s.story)} className="block text-[13px] leading-6 text-ink hover:underline">
                              {s.event.title}
                            </Link>
                            <Basis event={s.event} />
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-ink2">
                              <span>事件预测 · {fmtDate(s.at)}
                                {s.event.verdict?.note ? <> · <ReversalTag note={s.event.verdict?.note} className="align-middle" /> <CleanText text={s.event.verdict?.note} /></> : ''}
                              </span>
                              {s.event.predType === 'calendar' && <CalendarTag />}
                            </div>
                            <div className="mt-0.5 truncate text-[12px] tracking-wide text-brass" title={`品类 · ${s.story.title}`}>品类 · {/^(IDX-|MACRO-)/.test(s.story.id) && '宏观 · '}{s.story.title}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
        {pending.length > 0 && (
          <div className="mt-2 border-t border-rule pt-1.5">
            <div className="mb-1 flex items-center gap-2 text-[12px] tracking-[0.2em] text-ink2">
              待验证 {pending.length}
              {confirmPending > 0 && (
                <span className="font-normal tracking-normal text-ink2">· 另有已确认日程 {confirmPending} 条（不计入）</span>
              )}
              <span className="font-normal tracking-normal text-ink2" title="待验证按重要度排序（专题价值/置信/到期近度/可投资标的）；只定次序，不是胜率指标">· 按重要度排序</span>
              {dueSoon > 0 && <a href="/watchlist" className="font-normal tracking-normal text-blue underline decoration-rule underline-offset-2">· 未来 7 天到期 {dueSoon} →</a>}
            </div>
            {pending.slice(0, visiblePending).map((s, i) => (
              <div key={`p-${s.story.id}-${s.at}-${i}`} className="seal-item flex items-start gap-3 border-b border-rule py-1.5 last:border-b-0">
                {expiredCalendar(s) ? (
                  <span className="seal-pending" title="已确认日程已到期——不作预测验证、不计入命中率">事实已到期</span>
                ) : (
                  <span className="seal-pending">待验证</span>
                )}
                <div className="min-w-0 flex-1">
                  <Link to={storyUrlOf(s.story)} className="block text-[12px] leading-[1.75] text-ink hover:underline">{s.event.title}</Link>
                  {!s.event.resolutionSource && (
                    <span className="ml-1 inline-block rounded-none border border-ink2/40 px-1 py-px text-[12px] leading-4 text-ink2" title="未提供验证来源/证伪条件，按预测展示；不冒充可验证预测">预测</span>
                  )}
                  <Basis event={s.event} />
                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[12px] text-ink2">
                    <span title={!expiredCalendar(s) ? DUE_RULE_NOTE : undefined}>
                      {expiredCalendar(s) ? `事件预测 · 已确认日程 ${fmtDate(s.at)} 已到期（不验证）` : s.event.dateSensitivity === 'date_insensitive' ? '事件预测 · 无固定日期 · 持续观察' : `事件预测 · 预计 ${fmtDate(s.at)} 发生`}
                      {(() => {
                        const h = historyByKey.get(peerGroup(s))
                        return h && h.n >= 5 ? (
                          <span className="ml-2 text-[12px] text-ink2" title="同专题标签 + 同期限的已验证样本；仅作参照，不是本条胜率">
                            · 同类 {h.hit}/{h.n}
                          </span>
                        ) : null
                      })()}
                    </span>
                    {s.event.predType === 'calendar' && <CalendarTag />}
                  </div>
                </div>
              </div>
            ))}
            {pending.length > visiblePending && (
              <button
                type="button"
                onClick={() => setVisiblePending((n) => n + 40)}
                className="mt-2 w-full rounded-none border border-rule px-3 py-2 text-[12px] text-ink2 transition hover:border-ink2 hover:text-ink"
              >
                显示更多（剩余 {pending.length - visiblePending} 条）
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
