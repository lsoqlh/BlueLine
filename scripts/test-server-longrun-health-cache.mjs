#!/usr/bin/env node
// forecastObservabilityProbe 共用缓存原语：null 不缓存，成功值才按 TTL 复用。
import assert from 'node:assert/strict'
import { createSingleFlightTtlCache } from '../server/shared/state-store.mjs'

let calls = 0
const probe = createSingleFlightTtlCache(() => {
  calls++
  return calls === 1 ? null : { price: { total: 7 } }
}, { ttlMs: 10_000, shouldCache: (value) => value !== null })

assert.equal(await probe(), null)
assert.equal(calls, 1)
assert.deepEqual(await probe(), { price: { total: 7 } }, 'null 后第二次调用必须立即重试')
assert.equal(calls, 2)
assert.deepEqual(await probe(), { price: { total: 7 } }, '成功值应命中 TTL 缓存')
assert.equal(calls, 2, '成功缓存命中不得再次执行 probe')
console.log('ok - null 不缓存、下一次立即重试、成功后 TTL 缓存')
console.log('PASS - forecast observability health cache')
