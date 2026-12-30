// Report uncached in-process latency including SQLite reads, projection, JSON and gzip.
// Wall time is informational. Query count, page size and repeatability are CI gates.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { buildStoriesOverview } from '../server/modules/present/overview-api.mjs'
import { overviewFixture, referenceTime as now } from './lib/overview-fixture.mjs'

for (const [topics, events] of [[12, 30], [100, 100]]) {
  const db = overviewFixture(topics, events)
  try {
    let reads = 0
    const counted = {
      function: db.function.bind(db),
      prepare(sql) { reads++; return db.prepare(sql) },
    }
    const measure = () => buildStoriesOverview(counted, { now, limit: 24 })
    const ref = measure()
    assert.equal(ref.payload.stories.length, Math.min(topics, 24))
    assert.equal(ref.payload.totals.active, topics)
    const times = []
    for (let run = 0; run < 20; run++) {
      reads = 0
      const start = performance.now()
      const result = measure()
      times.push(performance.now() - start)
      assert.equal(result.etag, ref.etag)
      assert.ok(reads <= 4, 'Overview must use batched queries')
    }
    times.sort((a,b) => a-b)
    console.log(JSON.stringify({ topics, events: topics * events, runs: times.length,
      reads, p50Ms: +times[9].toFixed(2), p95Ms: +times[18].toFixed(2),
      bytes: Buffer.byteLength(ref.body), gzipBytes: ref.gzip.length }))
  } finally {
    db.close()
  }
}
