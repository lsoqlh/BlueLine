#!/usr/bin/env node
// BlueLine review • 24 Dec 2026 • reference commit 026bc614933b05dbcbdeeb621fb41051c052c9ad
// Run: node scripts/regression-integrity.mjs
// Node 26+ and sqlite3 CLI. Use a trusted local checkout. No dependency install.
// Exit 0 = invariants pass, 1 = regression observed, 2 = harness/setup failure.
// The runner copies only source modules and two public dictionaries. All writes
// and simulated failures take place in a fresh temporary directory, never the checkout.
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve, relative, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
const root = resolve(process.argv[2] || '.')
if (Number(process.versions.node.split('.')[0]) < 26 || !existsSync(join(root, 'server/pipeline.mjs')) ||
    spawnSync('sqlite3', ['-version']).status !== 0) {
  console.error('Supply a BlueLine checkout, Node 26+ and sqlite3 on PATH.')
  process.exit(2)
}
const work = mkdtempSync(join(tmpdir(), 'blueline-review-'))
try {
  const src = join(root, 'server')
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const rel = relative(src, join(entry.parentPath, entry.name))
    if (!(/^(?:(?:modules|shared)\/.*|pipeline)\.mjs$/.test(rel) ||
        ['caliber-words.json', 'source-domains.json'].includes(rel))) continue
    const dst = join(work, 'server', rel)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(join(src, rel), dst)
  }
  let result = 0
  for (const mode of ['macro', 'full']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', '(' + checks.toString() + ')().catch(e=>{console.error(e);process.exitCode=2})'], {
      cwd: work, timeout: 60000, stdio: 'inherit',
      env: { PATH: process.env.PATH, HOME: work, TMPDIR: work, BLUE_LINE_PRODUCT_MODE: mode,
        BLUE_LINE_DB_FILE: join(work, mode + '.sqlite'), SERVER_CRON_ENABLED: '0' }
    })
    if (child.error) console.error(child.error)
    result = Math.max(result, child.status ?? 2)
  }
  process.exitCode = result
} finally {
  rmSync(work, { recursive: true, force: true })
}

// Executed as an independent process per product mode. Do not share globals between runs.
async function checks() {
  globalThis.fetch = async () => { throw Error('External requests disabled for this fixture') }
  const { default: assert } = await import('node:assert/strict')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { nodeDb, readStateFile, usingNormalized } = await import('./server/shared/state-store.mjs')
  const { persistState, storyEventsFull, eventDetailFull, writeMarket, writeCommodityMarket } = await import('./server/shared/db/access.mjs')
  const { persistCronStateFinal, checkpointCronState, storyRevisions, setStoryForecast, gradeStoryPredictions, forecastStoryEvents, forecastBatchCandidates } = await import('./server/pipeline.mjs')
  const { verifyRow } = await import('./server/modules/predict/verifiers.mjs')
  const mode = process.env.BLUE_LINE_PRODUCT_MODE
  console.log('\n' + mode.toUpperCase() + ' / ' + process.version)
  let failed = 0, total = 0
  function check(id, label, ok, observed) {
    total++
    if (!ok) failed++
    console.log((ok ? 'PASS ' : 'FAIL ') + id + ' ' + label, JSON.stringify(observed))
  }
  const db = nodeDb()
  if (!usingNormalized()) throw Error('Normalized SQLite setup failed')
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
  const event = id => ({ id, title: 'Regional meeting ' + id, summary: 'Minutes published', date: date(-2) })
  const story = id => ({ id, title: id, tags: [], events: [event('evt-' + id)] })
  const seed = ids => persistState(db, { stories: ids.map(story), sources: [], meta: {} })
  const ids = () => db.prepare('SELECT id FROM stories ORDER BY id').all().map(x => x.id)
  const baseline = snap => ({ savedAt: snap.savedAt, externalWrite: false, revisions: storyRevisions(db),
    initialStoryIds: new Set(snap.stories.map(s => s.id)), checkpointStoryIds: new Set() })
  const { HIDDEN_STORY_IDS: hidden } = await import('./server/shared/mode.mjs')
  seed([...hidden, 'X', 'Y'])
  db.prepare('UPDATE stories SET tickers = ?').run(JSON.stringify(['AAPL.US']))
  const saved = () => db.prepare(`SELECT s.id,s.tickers,l.event_id FROM stories s
    LEFT JOIN story_events l ON l.story_id=s.id ORDER BY s.id,l.event_id`).all()
  const original = saved()
  for (const external of [false, true]) {
    const snap = readStateFile(), before = baseline(snap)
    const target = snap.stories.find(s => s.id === 'Y')
    delete target.tickers
    target.title = external ? 'Concurrent save Y' : 'Updated Y'
    if (external) persistState(db, { stories: [], sources: [], meta: {}, partialStories: true })
    persistCronStateFinal(snap, new Set(['Y']), before)
    check('D01', 'Preserve hidden topics, links and omitted tickers after ' + (external ? 'a competing write' : 'an ordinary save'),
      hidden.length === 8 && original.length === 10 && JSON.stringify(saved()) === JSON.stringify(original) &&
      before.externalWrite === external && db.prepare("SELECT title FROM stories WHERE id='Y'").get().title === target.title,
      { hidden: hidden.length, links: saved().length, external: before.externalWrite })
  }

  seed(['X', 'Y'])
  const old = readStateFile(), base = baseline(old)
  await delay(10)
  const newer = story('Y')
  newer.title = 'newer edit'
  persistState(db, { stories: [newer, story('Z')], sources: [], meta: {}, removeStoryIds: ['X'] })
  checkpointCronState(old, new Set(['X','Y']), base, 'isolated check')
  persistCronStateFinal(old, new Set(['X','Y']), base)
  check('D02', 'A concurrent deletion survives checkpoint and final save', ids().join() === [...hidden,'Y','Z'].sort().join() && db.prepare("SELECT title FROM stories WHERE id='Y'").get().title === 'newer edit', ids())

  db.prepare("UPDATE events SET correction='Official correction' WHERE id='evt-Y'").run()
  const one = eventDetailFull(db, 'evt-Y')?.event
  const inStory = storyEventsFull(db, 'Y').events.find(e => e.id === 'evt-Y')
  check('E01', 'Correction is consistent on detail and story', !!one?.hasCorrection && !!inStory?.hasCorrection &&
    inStory.correction === one.correction, { detail: one?.correction, timeline: inStory?.correction ?? null })

  const doc = { ...event('article-1'), sourceIds: ['writer'] }
  const publish = ev => persistState(db, { stories: [{...story('report'), events: [ev]}], sources: [], meta: {}, partialStories: true })
  publish(doc)
  const url = 'https://example.org/articles/1'
  publish({ ...doc, sources: [{ id: 'writer', url }] })
  const stored = db.prepare("SELECT url FROM event_sources WHERE event_id='article-1' AND source_id='writer'").get()
  check('E02', 'A later article URL fills an empty link', stored?.url === url, stored ?? null)

  const item = { ...story('ledger'), events: [event('ev1'), event('ev2'), event('ev3')] }
  persistState(db, { stories: [item], sources: [], meta: {}, partialStories: true })
  const claim = title => ({ date: date(4), title, value: 2, confidence: 'high', evidenceEventIds: ['ev1'] })
  setStoryForecast(item, [claim('First')])
  const active = () => db.prepare("SELECT title FROM forecast_events WHERE story_id='ledger' AND superseded_at IS NULL ORDER BY rowid").all().map(r=>r.title)
  if (active().join() !== 'First') throw Error('Expected a valid initial forecast')
  db.exec("CREATE TEMP TRIGGER review_abort BEFORE INSERT ON forecast_events WHEN new.title='Third' BEGIN SELECT RAISE(ABORT,'intentional test fault'); END;")
  let reported = false
  try { setStoryForecast(item, [claim('Second'), claim('Third')]) } catch { reported = true }
  db.exec('DROP TRIGGER review_abort')
  check('F01', 'A failed forecast replacement keeps the previous active set and signals failure',
    reported && active().join() === 'First', { reported, active: active() })

  {
    // Skips keep both the reader snapshot and the active SQLite rows. An actual
    // generation with no usable candidates deliberately starts a cooldown instead.
    const stock = { ...item, kind: 'stock', tickers: ['DEMO.AX'] }
    const thin = { ...item, events: item.events.slice(0, 2) }
    const excluded = { ...item, tags: ['sports'] }
    let modelCalls = 0
    const _llmJSON = async () => { modelCalls++; return { events: [] } }
    const first = structuredClone(item.forecast)
    for (const [input, force, expected] of [
      [stock, true, 'out-of-scope'], [{ ...stock, id: 'stock-demo-ax', kind: undefined }, false, 'out-of-scope'],
      [thin, false, 'threshold'], [excluded, false, 'non-forecastable'],
    ]) {
      const result = await forecastStoryEvents(input, { force, _llmJSON })
      assert.equal(result.skipped, expected)
      setStoryForecast(item, result)
      assert.deepEqual(item.forecast, first)
      assert.equal(item.forecastGatedAt, undefined)
      assert.deepEqual(active(), ['First'])
    }
    assert.equal(modelCalls, 0)
    const empty = await forecastStoryEvents(thin, { force: true, _llmJSON })
    assert.equal(modelCalls, 1)
    setStoryForecast(item, empty)
    assert.equal(item.forecast, null)
    assert.ok(item.forecastGatedAt)
    assert.deepEqual(active(), [])

    const now = Date.parse('2026-12-20T12:00:00Z')
    const dayAgo = new Date(now - 86400000).toISOString()
    const eligible = { ...story('local'), events: stock.events }
    const fresh = { ...eligible, id: 'MACRO-CN', forecast: { at: dayAgo } }
    const stale = { ...eligible, id: 'MACRO-FED', forecast: { at: new Date(now - 86400001).toISOString() }, events: [...eligible.events, event('ev4')] }
    const ready = { ...eligible, id: 'MACRO-READY', forecastGatedAt: dayAgo, urgency: 2 }
    const hidden = { ...eligible, id: 'IDX-HSI', urgency: 1 }
    const pool = [stock, thin, excluded, fresh, stale, ready, hidden, eligible,
      { ...eligible, id: 'closed', status: 'closed' }, { ...eligible, id: 'MACRO-WAIT', forecastGatedAt: new Date(now - 1).toISOString() }]
    const batch = (macroOnly, limit = 10) => forecastBatchCandidates(pool, now, limit, { macroOnly }).map(s => s.id)
    const visible = mode === 'macro' ? [] : ['IDX-HSI']
    assert.deepEqual(batch(false), mode === 'macro' ? ['MACRO-READY', 'local'] : [])
    assert.deepEqual(batch(true), ['MACRO-FED', 'MACRO-READY', ...visible])
    check('F04', 'Scope, forced generation and scheduler cooldowns agree', batch(true, 1)[0] === 'MACRO-FED', batch(true))
  }

  const oldDate = date(-5)
  db.prepare("INSERT INTO forecast_events (id, story_id, kind, date, title, resolution_source, falsification, created_at, updated_at) VALUES ('test-grade','review','event',?, 'Regional meeting convenes', 'SOURCE_SENTINEL','RULE_SENTINEL',?,?)").run(oldDate,date(-8),date(-6))
  const requests = []
  await gradeStoryPredictions({ id:'review', title:'Diplomacy', events:[event('example')] }, {
    _llmJSON: async (sys, user) => {
      requests.push(sys + '\n' + user)
      return {verdicts:[{i:0, status:'unverifiable', note:'Synthetic test'}]}
    }
  })
  if (!requests.length) throw Error('No grading request captured')
  const prompt = requests.join(' ')
  const included = ['SOURCE_SENTINEL','RULE_SENTINEL'].map(k=>prompt.includes(k))
  check('F02', 'Grading sees the promised resolution source and falsification rule', included.every(Boolean), included)

  if (mode === 'full') {
    db.exec("INSERT INTO entities(ref,ticker,type,name,updated_at) VALUES ('DEMO.AX','DEMO.AX','company','Example','2026-01-01')")
    writeMarket(db,'DEMO.AX','history',{bars:[{date:date(-6),close:100},{date:oldDate,close:115}]})
    const { stockHistory, stockSnapshots } = await import('./server/modules/present/stock-prices.mjs')
    const { commodityPrices } = await import('./server/modules/present/commodity-prices.mjs')
    const { history } = await stockHistory(db, 'DEMO.AX', { ticker: 'DEMO.AX' })
    assert.deepEqual(history.bars.map(b => b.close), [100, 115])
    const { snapshots, errors } = await stockSnapshots(db, ['UNKNOWN.AX'], 0, new AbortController().signal)
    assert.deepEqual(snapshots, { 'UNKNOWN.AX': null })
    assert.equal(errors['UNKNOWN.AX'], '未知个股')
    assert.equal(await stockSnapshots(db, ['UNKNOWN.AX'], 0, AbortSignal.abort()), undefined)

    const ref = 'SPOT-CU'
    writeCommodityMarket(db, ref, 'spot-daily', { bars: [
      { date: '2026-06-01', price: '300' }, { date: '2026-06-02', price: 'bad' },
    ] })
    const bars = Array.from({ length: 8 }, (_, i) => ({ date: '2026-0' + (i + 1), value: i + 1 }))
    writeCommodityMarket(db, ref, 'history-monthly', { series: [{ name: 'fixture', unit: '$/mt', bars }] })
    const prices = commodityPrices(db, new URLSearchParams({ ref: 'spot-cu', months: '2' }))
    assert.equal(prices.ref, ref)
    assert.equal(prices.months, 6)
    assert.deepEqual(prices.series.map(s => [s.key, s.axis]), [['spot', 'left'], ['pink', 'right']])
    assert.deepEqual(prices.series[0].points, [{ date: '2026-06-01', value: 300 }])
    assert.deepEqual(prices.series[1].points[0], { date: '2026-03-01', value: 3 })
    assert.equal(prices.series[1].points.length, 6)

    const verdict = await verifyRow({ title:'公司营收同比上涨10%', date:oldDate, date_precision:'day', date_sensitivity:'date_sensitive' },
      { db, today:date(0), story:{ id:'stock-demo-ax', kind:'stock', tickers:['DEMO.AX'] } })
    check('F03','Price movements alone cannot prove revenue growth', !(verdict.family === 'V2' && verdict.settled),
      {family:verdict.family, status:verdict.status})
  }

  if (mode === 'full') {
    const ctx = { db, today:date(0), story:{ id:'stock-demo-ax', kind:'stock', tickers:['DEMO.AX'] } }
    const verify = (title, precision='day') => verifyRow({title,date:oldDate,date_precision:precision,date_sensitivity:'date_sensitive'},ctx)
    for (const title of ['Revenue rose 10%', 'Production rose 10%', '公司产量上涨10%']) {
      assert.notEqual((await verify(title)).family,'V2')
    }
    for (const title of ['股价上涨10%', 'Share price rose 10%']) assert.equal((await verify(title)).status,'hit')
    writeMarket(db,'DEMO.AX','history',{bars:[{date:date(-6),close:100},{date:oldDate,close:106},{date:date(-4),close:112}]})
    assert.equal((await verify('股价累计上涨10%', 'week')).status,'hit')
    assert.notEqual((await verify('股价上涨10%', 'week')).status,'hit')
  }
  const savedDecision = db.prepare("SELECT inputs FROM forecast_decisions WHERE forecast_id='test-grade'").get()
  assert.equal(JSON.parse(savedDecision.inputs).rule.falsification,'RULE_SENTINEL')
  const fresh = { ...event('new-event'), sourceIds:['new-source'] }
  db.exec("CREATE TEMP TRIGGER fail_save BEFORE INSERT ON state_info BEGIN SELECT RAISE(ABORT,'intentional save failure'); END;")
  let fault
  try { publish(fresh) } catch(e) { fault = e.message }
  db.exec('DROP TRIGGER fail_save')
  if (!fault?.includes('intentional save failure')) throw Error('Save fault did not fire')
  let retry = 'ok'
  try { publish(fresh) } catch(e) { retry = e.message }
  check('D03', 'A rolled-back source can be inserted on retry', retry === 'ok', retry)

  const { putAccount, handleAccount } = await import('./server/modules/present/accounts-api.mjs')
  const current = putAccount(db, { account: 'bl1_abcdefghijklmnop', follows: ['Y'] }).value
  const newerSettings = putAccount(db, { account: current.accountHash, follows: ['Y','Z'], expectedUpdatedAt: current.updatedAt })
  assert.ok(newerSettings.ok && newerSettings.value.updatedAt > current.updatedAt)
  const stale = putAccount(db, { account: current.accountHash, follows: [], expectedUpdatedAt: current.updatedAt })
  assert.equal(stale.status, 409)
  assert.equal(putAccount(db, { account: current.accountHash, email: 'bad@example.org' }).status, 400)
  const response = await handleAccount({ method:'GET', headers:{'x-bl-account':current.accountHash} }, {}, new URL('https://fixture.invalid/api/account'),
    { db, send: (_, status, data) => ({status, data}) })
  assert.deepEqual(response.data.follows, ['Y','Z'])
  check('U03/U04', 'Registered account and revision preconditions survive an empty second device', response.status === 200, stale.code)

  const topic = story('Long')
  topic.events = Array.from({length: 650}, (_, i) => ({ ...event('row-' + String(i).padStart(4, '0')), sourceIds:['writer'] }))
  persistState(db, { partialStories:true, stories:[topic], sources:[] })
  let count = 0
  const counting = new Proxy(db, { get(d, key) {
    if (key === 'prepare') return sql => { count++; return d.prepare(sql) }
    if (key === 'function') return d.function.bind(d)
    if (key === 'exec') return d.exec.bind(d)
    return d[key]
  } })
  const latest = storyEventsFull(counting,'Long',{limit:300})
  assert.equal(latest.eventTotal,650)
  assert.equal(latest.sourceTotal,1)
  assert.equal(latest.events.length,300)
  assert.ok(count < 16)
  const prev = storyEventsFull(db, 'Long', { limit:300, before: latest.before })
  const first = storyEventsFull(db, 'Long', { limit:300, before: prev.before })
  const complete = [...first.events, ...prev.events, ...latest.events]
  assert.deepEqual(complete.map(e=>e.id),topic.events.map(e=>e.id))
  db.exec("UPDATE events SET correction='Revised' WHERE id='row-0001'")
  const revision = storyEventsFull(db,'Long',{limit:300}).eventRevision
  assert.notEqual(revision,latest.eventRevision)
  db.exec("DELETE FROM story_events WHERE story_id='Long' AND event_id='row-0002'")
  const reduced = storyEventsFull(db,'Long')
  assert.equal(reduced.events.length,649)
  assert.notEqual(revision,reduced.eventRevision)
  check('P01/U01', 'Bounded SQL and chronological pages survive edits and deletions', reduced.events[1].hasCorrection, {count})

  const { completeRetrieval, cachedRetrieveBackfill, backfillStructureMark } = await import('./server/modules/collect/retrieval.mjs')
  let tries = 0
  await assert.rejects(completeRetrieval(async () => {
    tries++
    return { windows:[{status:'ok'}, {status:'failed', id:'middle', failures:['rss']}, {status:'empty'}] }
  }, async () => {}), /middle/)
  assert.equal(tries, 2)
  const query = 'fixture-' + mode
  const retrieve = async () => ({ windows: [{status:'empty', id:'one'}], articles:[], via:'test' })
  const fetchBatch = () => cachedRetrieveBackfill(query,null,date(-7),{retrieve})
  const uncommitted = await fetchBatch()
  assert.equal(backfillStructureMark(query,null),null)
  assert.equal(uncommitted.structuredUntil,null)
  const second = await fetchBatch()
  assert.equal(second.structuredUntil,null)
  second.afterCommit()
  check('E04', 'Failed batches retain their previous checkpoint', Boolean(backfillStructureMark(query,null)), tries)

  const { verifyEventQuotes } = await import('./server/modules/process/structuring.mjs')
  const { eventFromLLM } = await import('./server/modules/process/materialize.mjs')
  const candidate = { ...event('doc'), sourceQuote:'Minutes published by the commission', __sourceArticle:{
    url:'https://example.org/minutes', domain:'fixture', content:'Minutes published by the commission yesterday' } }
  const audit = await verifyEventQuotes([candidate],[])
  assert.equal(audit.coverage.fixture.verified,1)
  const record = eventFromLLM({sources:[]},candidate,'doc',0)
  assert.equal(record.sourceQuote,undefined)
  publish(record)
  const docAudit = db.prepare("SELECT * FROM event_documents WHERE source='fixture'").get()
  assert.ok(!JSON.stringify(docAudit).includes('Minutes'))
  check('E03','Quote verification is recorded independently of article text',docAudit.outcome === 'verified', docAudit.outcome)

  const queue = await import('./server/shared/task-queue.mjs')
  const held = queue.beginTask('sweep','Y','manual')
  assert.ok(held.ok)
  const { spawnSync } = await import('node:child_process')
  const other = spawnSync(process.execPath, ['--input-type=module','-e', `
    import { restoreTasks, beginTask } from './server/shared/task-queue.mjs'
    restoreTasks()
    if (beginTask('sweep','Y','cron',{source:'auto'}).code !== 'TASK_ALREADY_RUNNING') process.exit(1)
  `], {encoding:'utf8'})
  assert.equal(other.status,0,other.stderr)
  let resumed = false
  await assert.rejects(queue.withMaintenance({ pause(){}, drained:()=>null, resume(){resumed=true}, timeoutMs:1, pollMs:1 },
    () => assert.fail('maintenance crossed a live lease')), { code:'MAINTENANCE_BUSY' })
  assert.ok(resumed)
  db.prepare('UPDATE task_queue SET lease_until=0 WHERE id=?').run(held.task.id)
  queue.restoreTasks()
  const replacement = queue.beginTask('sweep','Y','retry')
  assert.ok(replacement.ok)
  assert.throws(() => queue.withTaskOwner(held.task, () => queue.assertCurrentWriter(db)), { code:'LEASE_LOST' })
  queue.finishTask(replacement.task)
  check('B01/B02/B04','Live leases block competing work and expired writers lose ownership',true,held.task.key)

  const { startRevisionFeed, v2Subscribe } = await import('./server/modules/present/realtime.mjs')
  const { EventEmitter } = await import('node:events')
  const stop = startRevisionFeed(() => db, 10)
  const req = Object.assign(new EventEmitter(), {headers:{},socket:{remoteAddress:'127.0.0.1'}})
  const frames = []
  const res = Object.assign(new EventEmitter(), {writableLength:0,writeHead(){},write(line){frames.push(line)}})
  v2Subscribe(req,res)
  const writer = spawnSync(process.execPath,['--input-type=module','-e', `
    import { nodeDb } from './server/shared/state-store.mjs'
    import { recordWorkerRevision } from './server/modules/present/realtime.mjs'
    recordWorkerRevision(nodeDb())
  `],{encoding:'utf8'})
  assert.equal(writer.status,0,writer.stderr)
  await delay(80)
  stop()
  res.emit('close')
  check('B03', 'Another process triggers a single state update',frames.filter(x => x.includes('event: state.updated')).length === 1,frames.length)
  db.close()
  console.log(mode + ' / ' + failed + ' failing invariants out of ' + total)
  process.exitCode = failed ? 1 : 0
}
