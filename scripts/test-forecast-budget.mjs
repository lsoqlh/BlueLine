// Exercise the real transport retry loops against a stub, with no provider traffic.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createForecastCaller } from '../server/shared/forecast-budget.mjs'

const db = new DatabaseSync(':memory:')
let calls = 0
const snapshot = (cost = 4, cap = 2) => () => ({
  day: 'fixture', llmCallsToday: 0, variableCostCnyToday: 0,
  autoDailyLlmCallCap: cap, autoDailyVariableCnyCap: cost,
})
const config = {
  providers: ['deepseek', 'doubao'], review: false, price: () => 2, snapshot: snapshot(),
  record: () => true,
}
function caller(overrides = {}, id = 'operation') {
  return createForecastCaller(db, id, { ...config, ...overrides })
}
const original = globalThis.fetch
const clear = () => { db.exec('DELETE FROM forecast_attempts'); calls = 0 }
try {
  const timeout = async () => { calls++; throw new Error('connection lost') }
  globalThis.fetch = timeout
  await assert.rejects(caller()('s', 'u'), /connection lost/)
  assert.equal(calls, 2)
  assert.deepEqual(db.prepare('SELECT provider FROM forecast_attempts ORDER BY attempt').all().map(x => x.provider), ['deepseek', 'doubao'])
  await assert.rejects(caller()('s', 'u'), { code: 'BUDGET_CAP' })
  assert.equal(calls, 2)
  for (const limits of [snapshot(3), snapshot(4, 1)]) {
    clear()
    await assert.rejects(caller({ snapshot: limits })('s', 'u'), { code: 'BUDGET_CAP' })
    assert.equal(calls, 1)
    assert.equal(db.prepare("SELECT count(*) n FROM forecast_attempts WHERE state='pending'").get().n, 1)
    await assert.rejects(caller({ snapshot: limits }, 'other')('s', 'u'), { code: 'BUDGET_CAP' })
    assert.equal(calls, 1)
  }
  clear()
  await assert.rejects(caller({ review: true, snapshot: snapshot(3) })('s', 'u'), { code: 'BUDGET_CAP' })
  assert.equal(calls, 0)
  await assert.rejects(caller({ snapshot: () => ({ ...snapshot()(), available: false }) })('s', 'u'), { code: 'BUDGET_CAP' })
  assert.equal(calls, 0)
  const request = async (provider, _s, _u, opts) => {
    calls++
    if (calls !== 2) throw Error('lost')
    opts.onUsage(provider, { prompt_tokens: 15, completion_tokens: 1 })
    return { events: [] }
  }
  const attempt = caller({ review: true, request, snapshot: snapshot(6, 3) })
  assert.deepEqual(await attempt('s', 'u'), { events: [] })
  await assert.rejects(attempt('review', 'u'), { code: 'BUDGET_CAP' })
  attempt.releasePlan()
  assert.equal(calls, 3)
  assert.deepEqual(db.prepare('SELECT state FROM forecast_attempts ORDER BY rowid').all().map(x => x.state),
    ['pending', 'settled', 'pending'])
  clear()
  await assert.rejects(caller({ request: async () => ({}) })('s', 'u'), /Malformed/)
  clear()
  // A second worker competes for the last call while the first is still pending.
  let release
  const hold = new Promise(resolve => { release = resolve })
  const first = caller({ request: () => hold })('s', 'u')
  await assert.rejects(caller({ snapshot: snapshot(4, 1) }, 'other')('s', 'u'), { code: 'BUDGET_CAP' })
  release({ events: [] })
  await first
  console.log('PASS automatic forecast budget, single retry, failover, review and concurrent admission')
} finally {
  globalThis.fetch = original
  db.close()
}
