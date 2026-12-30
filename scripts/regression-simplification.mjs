import assert from 'node:assert/strict'
import {
  eventRecord, eventRecordByPrecision, eventRecordBySensitivity, globalRecord, recordOf, verdictCountLabel,
  predictionSelection, PRED_KEY, visibleForecastEvents,
} from '../src/modules/present/lib/signals.ts'
import { scoreSourceServer as score } from '../server/modules/process/source-score.mjs'
import { guardedNetworkFetch } from '../server/shared/outbound-guard.mjs'

const hit = { verdict: { status: 'hit' } }
const miss = { verdict: { status: 'miss' } }
const legacy = {
  forecast: {
    events: [hit, hit, { ...hit, predType: 'calendar' }, { verdict: { status: 'partial' } }, {}],
    graded: [hit, miss, { verdict: { status: 'unverifiable' } }, {}],
  },
}
const counts = { pending: 2, hit: 3, partial: 1, miss: 1, unverifiable: 1 }
const four = { ...counts, total: 8, rate: null }
assert.deepEqual(recordOf(legacy), four)
assert.deepEqual(eventRecordBySensitivity([legacy], 'date_sensitive'), four)
assert.deepEqual(eventRecordByPrecision([legacy], 'day'), four)
assert.equal(verdictCountLabel(four), '命中 3 · 未中 1 · 部分 1 · 无法验证 1')

// A complete record supersedes the capped event lists, even when a breakdown is missing.
const one = { pending: 0, hit: 0, partial: 0, miss: 1, unverifiable: 0 }
const persisted = { ...legacy, record: { event: one, eventByPrecision: { month: one } } }
const mixed = [legacy, persisted, {}]
const five = { ...counts, total: 9, miss: 2, rate: 3 / 5 }
assert.deepEqual(eventRecord(mixed), five)
assert.deepEqual(globalRecord(mixed), five)
assert.deepEqual(eventRecordBySensitivity(mixed, 'date_sensitive'), four)
assert.deepEqual(eventRecordByPrecision(mixed, 'day'), four)
assert.deepEqual(eventRecordByPrecision(mixed, 'month'), { ...one, total: 1, rate: null })
assert.equal(eventRecordByPrecision(mixed, 'week').total, 0)

const weekly = { forecast: { events: [{ ...hit, datePrecision: 'week', dateSensitivity: 'date_insensitive' }] } }
assert.equal(eventRecordBySensitivity([weekly], 'date_insensitive').hit, 1)
assert.equal(eventRecordByPrecision([weekly], 'week').hit, 1)
assert.equal(eventRecordByPrecision([weekly], 'day').total, 0)

// A pending archived forecast still appears in history, but can't filter the current timeline.
const current = { date: '2026-12-31', title: 'Decision', evidenceEventIds: ['a', 'a', 'b'] }
const missing = { date: current.date, title: 'No references' }
const older = { ...current, date: '2026-12-01' }
const calendar = { ...hit, predType: 'calendar' }
const forecast = { events: [current, hit, missing, calendar], graded: [older, miss] }
assert.deepEqual(visibleForecastEvents(forecast, false), [current, hit, missing, calendar, older, miss])
assert.deepEqual(visibleForecastEvents(forecast, true), [current, hit, missing, older, miss])
const select = event => predictionSelection(forecast, PRED_KEY(event.date, event.title))
assert.deepEqual(select(current), {
  pendingPreds: [current, missing], selectedPred: current, filterIds: new Set(['a', 'b']),
})
assert.equal(select(older).selectedPred, undefined)
assert.equal(select(older).filterIds, null)
assert.equal(select(missing).filterIds, null)
assert.deepEqual(predictionSelection(null, null), { pendingPreds: [], selectedPred: undefined, filterIds: null })

// A Google News wrapper must not reclassify the named original publisher.
assert.equal(score('Reuters', 'wire', 'https://news.google.com/articles/fda.gov').score, 89)
assert.equal(score('FDA', 'mainstream').score, 94)
assert.equal(score('Reuters', 'rumor').score, 20)
assert.equal(score('Telegram', 'official').score, 92)
assert.deepEqual(score('Local paper', 'unknown'), { score: 50 })

// Simulate upstream responses without making network requests.
const url = 'https://fixture.example/one'
const failed = new Error('upstream')
failed.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' }
const fail = async () => { throw failed }
const code = error => error.cause?.code
await assert.rejects(guardedNetworkFetch(fail, url, {}, 1000, 'quotes'), err => err === failed)
await assert.rejects(guardedNetworkFetch(fail, url, {}, 1000, 'retrieval', code), {
  code: failed.cause.code,
  message: 'connect failure (UND_ERR_CONNECT_TIMEOUT) to fixture.example: upstream',
})
const options = { signal: AbortSignal.abort(), headers: { Accept: 'application/json' } }
const probe = async (target, init) => {
  assert.equal(target, url)
  assert.equal(init.signal.aborted, true)
  assert.deepEqual(init.headers, options.headers)
  return { ok: false, status: 429 }
}
assert.equal((await guardedNetworkFetch(probe, url, options, 1000, 'quotes')).status, 429)
console.log('Forecast, source scoring and request checks passed')
