// Offline transaction and read consistency checks. Each product mode gets its
// own SQLite database and isolated server modules. Exit 2 means setup failed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'

function main() {
  const root = resolve(process.argv[2] ?? '.')
  if (Number(process.versions.node.split('.')[0]) < 26) throw Error('Use Node 26 or newer')
  const source = join(root, 'server')
  assert.ok(statSync(join(source, 'pipeline.mjs')).isFile(), 'Expected the BlueLine checkout')
  const work = mkdtempSync(join(tmpdir(), 'blueline-architecture-'))
  try {
    // Use only the trusted source modules and two public dictionaries.
    for (const file of readdirSync(source, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue
      const abs = join(file.parentPath, file.name)
      const name = relative(source, abs).replaceAll('\\', '/')
      if (!/^(?:(?:modules|shared)\/.*|pipeline|index)\.mjs$/.test(name)
        && !['caliber-words.json', 'source-domains.json'].includes(name)) continue
      const dest = join(work, 'server', name)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(abs, dest)
    }
    let status = 0
    for (const mode of ['macro', 'full']) {
      console.log('\n' + mode.toUpperCase() + ' · ' + process.version)
      const program = '(' + checkMode.toString() + ')().catch(e => { console.error(e); process.exitCode = 2 })'
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
        cwd: work, stdio: 'inherit', timeout: 60000,
        env: {
          PATH: process.env.PATH, HOME: work, TMPDIR: work, BLUE_LINE_PRODUCT_MODE: mode,
          BLUE_LINE_DB_FILE: join(work, mode + '.sqlite'), SERVER_CRON_ENABLED: '0',
          EODHD_LIVE_HOLIDAYS: '0', BLUE_LINE_V2_WRITE: '1', ADMIN_TOKEN: 'fixture', DEEPSEEK_API_KEY: 'offline-fixture',
        },
      })
      if (child.error) console.error(child.error)
      status = Math.max(status, child.status ?? 2)
    }
    return status
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function checkMode() {
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls++
    throw Error('Network calls disabled for this fixture')
  }
  const { default: assert } = await import('node:assert/strict')
  const { DatabaseSync } = await import('node:sqlite')
  const { nodeDb, readStateFile, usingNormalized } = await import('./server/shared/state-store.mjs')
  const {
    persistState, storyEventsFull, readEventForWrite, assembleStateCached, assembleState, invalidateStateCache,
  } = await import('./server/shared/db/access.mjs')
  const {
    checkpointCronState, stageCronForecast, storyRevisions, setStoryForecast, requireStoryRevision, persistStateWithBackfill,
  } = await import('./server/pipeline.mjs')
  const { handleV2 } = await import('./server/modules/present/v2-api.mjs')
  const db = nodeDb()
  assert.ok(usingNormalized())
  const other = new DatabaseSync(process.env.BLUE_LINE_DB_FILE)
  const date = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
  const event = id => ({ id, title: 'Meeting ' + id, summary: 'Minutes published', date: date(-2) })
  const story = id => ({ id, title: id, tags: [], events: [event('evt-' + id)] })
  const seed = (...stories) => persistState(db, { stories, sources: [], meta: {}, partialStories: true })
  let failed = 0
  function report(label, ok, observed) {
    console.log(ok ? 'PASS' : 'FAIL', label, JSON.stringify(observed))
    if (!ok) failed++
  }

  // Capture the exact commit order of the manual and scheduled forecast helpers.
  // The external title edit changes the revision without invoking any model.
  function forecastConflict() {
    const item = { ...story('ledger'), events: [event('ev1'), event('ev2'), event('ev3')] }
    const claim = title => ({ date: date(4), title, value: 2, confidence: 'high', evidenceEventIds: ['ev1'] })
    seed(item)
    setStoryForecast(item, [claim('Prior')])
    const active = () => other.prepare("SELECT title FROM forecast_events WHERE story_id='ledger' AND superseded_at IS NULL ORDER BY rowid").all().map(r => r.title)
    const decisions = () => other.prepare('SELECT count(*) AS n FROM forecast_decisions').get().n
    assert.deepEqual(active(), ['Prior'])
    const count = decisions()
    const snap = readStateFile()
    const input = snap.stories.find(s => s.id === 'ledger')
    const base = {
      savedAt: snap.savedAt, externalWrite: false, revisions: storyRevisions(db),
      initialStoryIds: new Set(snap.stories.map(s => s.id)), checkpointStoryIds: new Set(),
    }
    const expected = base.revisions.get('ledger')
    other.prepare("UPDATE stories SET title=?,updated_at=? WHERE id='ledger'").run('New edit', date(1))
    assert.notEqual(storyRevisions(db).get('ledger'), expected)
    assert.throws(() => persistStateWithBackfill(cx => {
      requireStoryRevision(cx, 'ledger', expected)
      setStoryForecast(input, [claim('Manual')])
      return { ...snap, stories: [input], partialStories: true }
    }), { code: 'STALE_STORY' })
    assert.deepEqual(active(), ['Prior'])
    stageCronForecast(base, input, [claim('From old snapshot')])
    const before = active()
    const res = checkpointCronState(snap, new Set(['ledger']), base, 'review')
    assert.ok(res.conflicts.includes('ledger'))
    const after = active()
    const title = other.prepare("SELECT title FROM stories WHERE id='ledger'").get().title
    report('A · stale checkpoint leaves the ledger unchanged',
      title === 'New edit' && before.join() === 'Prior' && after.join() === 'Prior' && decisions() === count,
      { conflicts: res.conflicts, title, before, after, addedDecisions: decisions() - count })
  }

  function commitAndRollback() {
    const snap = readStateFile()
    const story = snap.stories.find(s => s.id === 'ledger')
    const base = { savedAt: snap.savedAt, revisions: storyRevisions(db) }
    const touched = new Set([story.id])
    stageCronForecast(base, story, [{ title: 'New forecast', date: date(4), evidenceEventIds: ['ev1'], value: 2, confidence: 'high' }])
    const active = () => other.prepare("SELECT title FROM forecast_events WHERE story_id='ledger' AND superseded_at IS NULL").all().map(r => r.title)
    const before = active()
    const original = structuredClone(story.forecast)
    db.exec("CREATE TEMP TRIGGER rollback_checkpoint BEFORE UPDATE ON stories BEGIN SELECT RAISE(ABORT,'checkpoint fault'); END")
    assert.throws(() => checkpointCronState(snap, touched, base, 'rollback'), /checkpoint fault/)
    db.exec('DROP TRIGGER rollback_checkpoint')
    assert.deepEqual(active(), before)
    assert.deepEqual(story.forecast, original)
    checkpointCronState(snap, touched, base, 'commit')
    assert.deepEqual(active(), ['New forecast'])
    assert.equal(story.forecast.events[0].title, 'New forecast')
    const decisions = () => db.prepare('SELECT count(*) AS n FROM forecast_decisions').get().n
    const first = decisions()
    checkpointCronState(snap, touched, base, 'repeat')
    assert.equal(decisions(), first)
  }

  // Use the actual handler with a synthetic request stream. No socket is opened.
  async function patchConflict() {
    seed(story('A'))
    const original = readEventForWrite(db, 'evt-A')
    assert.equal(typeof original.updatedAt, 'string')
    const latest = new Date(Date.now() + 1000).toISOString()
    const body = JSON.stringify({ patch: { summary: 'Edited summary' }, expectedUpdatedAt: original.updatedAt })
    const edit = () => other.prepare("UPDATE events SET title=?,updated_at=? WHERE id='evt-A'").run('Concurrent title', latest)
    async function run(during) {
      if (!during) edit()
      const req = {
        method: 'PATCH', headers: { 'x-admin-token': 'fixture' },
        async *[Symbol.asyncIterator]() {
          if (during) edit()
          yield body
        },
      }
      const res = {}
      await handleV2(req, res, new URL('http://fixture.invalid/api/v2/stories/A/events/evt-A'), {
        send: (_, status, data) => Object.assign(res, { status, code: data.code }),
      })
      return { ...res, ...other.prepare("SELECT title,summary FROM events WHERE id='evt-A'").get() }
    }
    assert.equal((await run(false)).status, 409, 'The stale control request should fail')
    other.prepare("UPDATE events SET title=?,updated_at=? WHERE id='evt-A'").run(original.title, original.updatedAt)
    const result = await run(true)
    report('B · concurrent title survives a stale summary patch',
      result.status === 409 && result.title === 'Concurrent title' && result.summary === original.summary, result)
  }

  // Force one real external commit after the event rows and before the story rows.
  // The proxy observes a specific SQL boundary. Revisit it if the query plan changes.
  function snapshotConsistency() {
    seed(story('Cache'))
    invalidateStateCache()
    let fired = false
    const observedDb = new Proxy(db, { get(d, key) {
      if (key === 'prepare') return sql => {
        if (!fired && sql.includes('SELECT event_id, tag FROM event_subject_tags')) {
          fired = true
          other.exec("BEGIN IMMEDIATE; UPDATE stories SET title='New story' WHERE id='Cache'; UPDATE events SET title='New event' WHERE id='evt-Cache'; COMMIT")
        }
        return d.prepare(sql)
      }
      return typeof d[key] === 'function' ? d[key].bind(d) : d[key]
    } })
    function pair(state) {
      const row = state.stories.find(s => s.id === 'Cache')
      return [row.title, row.events.find(e => e.id === 'evt-Cache').title]
    }
    const before = pair(assembleState(db))
    const first = pair(assembleStateCached(observedDb))
    assert.ok(fired, 'The interleaving point changed')
    const second = pair(assembleStateCached(observedDb))
    const after = pair(assembleState(db))
    assert.deepEqual(after, ['New story', 'New event'])
    report('C · cache serves one coherent snapshot and detects the edit',
      [before, after].some(p => p.join() === first.join()) && second.join() === after.join(),
      { before, first, second, after })
  }

  async function changes() {
    const get = async (cursor, limit = 1) => {
      let body, code
      const req = { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } }
      const res = { writeHead(c) { code = c }, end(b) { body = JSON.parse(b.toString()) } }
      const url = new URL('http://fixture.invalid/api/v2/changes')
      url.searchParams.set('limit', String(limit))
      if (cursor) url.searchParams.set('since', cursor)
      await handleV2(req, res, url, { send: (_, c, b) => { code = c; body = b } })
      assert.equal(code, 200)
      return body
    }
    const cursor = (await get()).cursor
    const a = story('ai-story')
    a.events.push(event('hidden'))
    seed(a, story('MACRO-CN'))
    const timestamp = new Date(Date.now() + 86400000).toISOString()
    db.prepare("UPDATE events SET macro_hidden=1 WHERE id='hidden'").run()
    db.prepare("UPDATE stories SET updated_at=? WHERE id IN ('ai-story','MACRO-CN')").run(timestamp)
    const all = await get(cursor, 50)
    const first = await get(cursor)
    const second = await get(first.cursor)
    const ids = page => page.items.map(x => x.id)
    assert.deepEqual(ids(all).sort(), ['MACRO-CN', 'ai-story'])
    const paged = [...ids(first), ...ids(second)]
    report('D · equal timestamps preserve both stories across pages',
      ids(all).join() === paged.join(), { all: ids(all), paged, hasMore: first.hasMore })
    const count = all.items.find(x => x.id === 'ai-story').eventCount
    const visible = storyEventsFull(db, 'ai-story').eventTotal
    assert.equal(visible, process.env.BLUE_LINE_PRODUCT_MODE === 'macro' ? 1 : 2)
    report('E · changes count matches the visible timeline', count === visible, { count, visible })
  }

  async function newsReceipt() {
    const { commitSweep, runJob } = await import('./server/modules/process/job-handlers.mjs')
    const { getJob } = await import('./server/shared/job-requests.mjs')
    const { autoForecastDue } = await import('./server/pipeline.mjs')
    process.env.BLUE_LINE_JOBS = '1'
    const key = 'central-bank'
    seed({ ...story(key), events: [] })
    const refresh = (events, options = {}) => commitSweep({
      key, expected: storyRevisions().get(key), body: { canonical: true, ...options },
    }, { events })
    const article = (name, tier = 'wire') => ({
      date: date(-1), title: 'Central bank holds the policy rate at four percent',
      summary: 'Central bank decision', sources: [{ name, tier, url: 'https://example.org/' + name }],
    })
    const urls = id => db.prepare('SELECT url FROM event_sources WHERE event_id=? ORDER BY url').all(id).map(row => row.url)
    const [first] = refresh([article('alpha')]).committed.addedIds
    assert.ok(first)
    const second = refresh([article('beta')])
    assert.equal(second.committed.merged, 1)
    assert.deepEqual(second.committed.addedIds, [])
    assert.equal(second.forecastJobId, undefined)
    refresh([article('beta')])
    assert.deepEqual(urls(first), ['https://example.org/alpha', 'https://example.org/beta'])
    const upgraded = refresh([article('bank', 'official')])
    assert.equal(upgraded.committed.replaced, 1)
    const current = () => readStateFile().stories.find(s => s.id === key)
    assert.equal(current().events.length, 1)
    assert.equal(urls(current().events[0].id).length, 3)
    assert.notEqual(db.prepare('SELECT origin FROM events WHERE id=?').get(current().events[0].id).origin, 'superseded')
    const related = 'trade-policy'
    seed({ ...story(related), events: [] })
    const linked = commitSweep({ key: related, expected: storyRevisions().get(related), body: { canonical: true } },
      { events: [article('gamma')] })
    assert.deepEqual(linked.committed.addedIds, [current().events[0].id])
    assert.equal(urls(current().events[0].id).length, 4)
    const expected = storyRevisions().get(key)
    assert.throws(() => commitSweep({ key, expected, body: { canonical: true }, complete() { throw Error('receipt rollback') } },
      { events: [event('extra')] }), /receipt rollback/)
    assert.equal(storyRevisions().get(key), expected)
    const result = refresh([
      { ...event('rates'), title: 'Consumer inflation declines', date: date(-8) },
      { ...event('trade'), title: 'New trade treaty signed', date: date(-14) },
    ])
    assert.equal(result.committed.addedIds.length, 2)
    assert.ok(result.committed.addedIds.every(id => current().events.some(e => e.id === id)))
    assert.equal(getJob(other, result.forecastJobId)?.status, 'queued')
    const now = Date.now()
    const yesterday = new Date(now - 86400000).toISOString()
    assert.ok(!autoForecastDue({ ...current(), forecast: { at: yesterday } }, now))
    assert.ok(autoForecastDue({ ...current(), forecastGatedAt: yesterday }, now))
    assert.ok(!autoForecastDue({ ...current(), status: 'closed' }, now))
    assert.ok(!autoForecastDue({ ...current(), kind: 'stock', id: 'stock-test' }, now))
    assert.equal(refresh([{ ...event('weather'), date: date(-18) }], { backfill: true }).forecastJobId, undefined)
    await assert.rejects(runJob({ type: 'forecast', key, payload: { expected: result.committed.revision } }),
      { code: 'STALE_STORY' })
    report('F · committed evidence, rollback and durable follow-up', true, { sources: 4, queued: 1 })
  }

  function scheduledReceipt() {
    const key = 'scheduled'
    seed({ ...story(key), events: [event('sa'), event('sb'), event('sc')] })
    const snap = readStateFile()
    const touched = new Set([key])
    const baseline = { savedAt: snap.savedAt, revisions: storyRevisions(), followups: new Set([key]) }
    const requests = () => db.prepare("SELECT payload FROM job_requests WHERE type='forecast' AND target=?").all(key)
    checkpointCronState(snap, touched, baseline, 'intermediate')
    assert.equal(requests().length, 0)
    checkpointCronState(snap, touched, baseline, 'final')
    assert.equal(requests().length, 1)
    assert.equal(JSON.parse(requests()[0].payload).expected, storyRevisions().get(key))
    other.prepare("UPDATE stories SET updated_at=? WHERE id=?").run(date(2), key)
    assert.deepEqual(checkpointCronState(snap, touched, baseline, 'final').conflicts, [key])
    assert.equal(requests().length, 1)
    report('H · scheduled jobs reference only the final committed revision', true, { queued: 1 })
  }

  async function webReceipt() {
    // Capture the real HTTP handler without opening a listener or starting timers.
    const { default: http } = await import('node:http')
    const { Readable } = await import('node:stream')
    const original = http.Server.prototype.listen
    let handle
    http.Server.prototype.listen = function () { handle = this.listeners('request')[0]; return this }
    try { await import('./server/index.mjs') } finally { http.Server.prototype.listen = original }
    async function request(url, body, status, token = 'fixture') {
      const req = Readable.from(body ? [JSON.stringify(body)] : [])
      Object.assign(req, { url, method: body ? 'POST' : 'GET', headers: { host: 'localhost', 'x-admin-token': token } })
      const res = { req, writeHead(code) { this.status = code }, end(data) { this.body = JSON.parse(data) } }
      await handle(req, res)
      assert.equal(res.status, status, JSON.stringify(res.body))
      return res.body
    }
    const params = { storyId: 'central-bank', progressId: 'test-refresh-10', query: 'rates', canonical: true }
    const posted = await request('/api/sweep', params, 202)
    const lookup = '/api/admin/jobs/' + posted.jobId
    await request(lookup, null, 401, 'wrong')
    assert.equal((await request(lookup, null, 200)).status, 'queued')
    assert.equal((await request('/api/admin/jobs/sweep%3Atest-refresh-10', null, 200)).id, posted.jobId)
    assert.equal((await request('/api/sweep', params, 202)).jobId, posted.jobId)
    assert.equal((await request('/api/sweep', { ...params, query: 'different' }, 409)).code, 'REQUEST_ID_CONFLICT')
    assert.equal((await request('/api/sweep', { ...params, storyId: 'unknown', progressId: 'test-unknown' }, 409)).code, 'STALE_STORY')
    report('G · authorised job lookup, replay and unknown target', true, { attempts: 1 })
  }

  try {
    await changes()
    forecastConflict()
    commitAndRollback()
    await patchConflict()
    snapshotConsistency()
    await newsReceipt()
    await webReceipt()
    scheduledReceipt()
    assert.equal(fetchCalls, 0)
    console.log(failed + ' of 8 checks failed · fetch calls ' + fetchCalls)
    process.exitCode = failed ? 1 : 0
  } finally {
    other.close()
    db.close()
  }
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(error)
  process.exitCode = 2
}
