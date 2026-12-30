import type { ForecastRecord, Story, StoryForecast } from '@/types/news'

type Forecast = StoryForecast | null | undefined

/** Readers and ledgers include the archive. Older graded rows can still lack a verdict. */
export function forecastHistory(forecast: Forecast) {
  return [...(forecast?.events ?? []), ...(forecast?.graded ?? [])]
}

/** The macro ledger and forecast card omit calendar facts. Full readers keep them. */
export function visibleForecastEvents(forecast: Forecast, macro: boolean) {
  const history = forecastHistory(forecast)
  return macro ? history.filter(event => event.predType !== 'calendar') : history
}

/** Timeline filters only offer unresolved predictions from the current generation. */
export function currentPendingEvents(forecast: Forecast) {
  return (forecast?.events ?? []).filter(event => !event.verdict)
}

export const PRED_KEY = (date: string, title: string) => `${date}::${title}`

/** After regeneration, a stale key or missing evidence must leave the timeline unfiltered. */
export function predictionSelection(forecast: Forecast, key: string | null) {
  const pendingPreds = currentPendingEvents(forecast)
  const selectedPred = key ? pendingPreds.find(e => PRED_KEY(e.date, e.title) === key) : undefined
  const ids = selectedPred?.evidenceEventIds
  return { pendingPreds, selectedPred, filterIds: ids?.length ? new Set(ids) : null }
}

export type TrackRecord = ForecastRecord['event'] & { total: number; rate: number | null }
type Sensitivity = keyof NonNullable<ForecastRecord['eventBySensitivity']>
type Precision = keyof NonNullable<ForecastRecord['eventByPrecision']>
type Scope = { sensitivity: Sensitivity } | { precision: Precision }

// Only definite outcomes count towards the minimum sample size and the rate.
export const RATE_MIN = 5

function countsFor(record: ForecastRecord, scope?: Scope) {
  if (!scope) return record.event
  return 'sensitivity' in scope
    ? record.eventBySensitivity?.[scope.sensitivity]
    : record.eventByPrecision?.[scope.precision]
}

/** Server records cover all history. Fall back to the bounded event lists only for older stories. */
function summarize(stories: Story[], scope?: Scope): TrackRecord {
  const counts = { pending: 0, hit: 0, partial: 0, miss: 0, unverifiable: 0 }
  for (const { record, forecast } of stories) {
    if (record) {
      const row = countsFor(record, scope)
      if (!row) continue
      counts.pending += row.pending
      counts.hit += row.hit
      counts.partial += row.partial
      counts.miss += row.miss
      counts.unverifiable += row.unverifiable
      continue
    }
    if (!forecast) continue
    for (const group of [forecast.events, forecast.graded]) {
      for (const event of group ?? []) {
        if (event.predType === 'calendar') continue
        if (scope && 'sensitivity' in scope && (event.dateSensitivity ?? 'date_sensitive') !== scope.sensitivity) continue
        if (scope && 'precision' in scope && (event.datePrecision ?? 'day') !== scope.precision) continue
        const status = event.verdict?.status
        if (!event.verdict) counts.pending++
        else if (status === 'hit' || status === 'partial' || status === 'unverifiable') counts[status]++
        else counts.miss++
      }
    }
  }
  const done = counts.hit + counts.miss
  const total = done + counts.pending + counts.partial + counts.unverifiable
  return { total, ...counts, rate: done >= RATE_MIN ? counts.hit / done : null }
}

export function recordOf(story: Story) {
  return summarize([story])
}

export function eventRecord(stories: Story[]) {
  return summarize(stories)
}

export const globalRecord = eventRecord

export function eventRecordBySensitivity(stories: Story[], sensitivity: Sensitivity) {
  return summarize(stories, { sensitivity })
}

export function eventRecordByPrecision(stories: Story[], precision: Precision) {
  return summarize(stories, { precision })
}

export function verdictCountLabel(rec: Pick<TrackRecord, 'hit' | 'partial' | 'miss' | 'unverifiable'>): string {
  const seg = [`命中 ${rec.hit}`, `未中 ${rec.miss}`]
  if (rec.partial > 0) seg.push(`部分 ${rec.partial}`)
  if (rec.unverifiable > 0) seg.push(`无法验证 ${rec.unverifiable}`)
  return seg.join(' · ')
}
