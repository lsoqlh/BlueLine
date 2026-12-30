// Run the dispatcher with a disposable DB. No checkout credentials or outbound providers.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, cpSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function exercise() {
  globalThis.fetch = async () => { throw Error('No live providers allowed') }
  const { default: assert } = await import('node:assert/strict')
  const { nodeDb } = await import('./server/shared/state-store.mjs')
  const { enqueueJob, getJob, getJobByRequestId, jobWorkerStatus, WORKER_LEASE_MS } = await import('./server/shared/job-requests.mjs')
  const { renewWorker, runJobOnce, recoverJobs } = await import('./server/shared/job-processor.mjs')
  const { restoreTasks, withMaintenance, beginTask, finishTask } = await import('./server/shared/task-queue.mjs')
  const { resolveCronOwner } = await import('./server/shared/cron-host.mjs')
  const db = nodeDb()
  const request = { requestId: 'sweep-1', type: 'sweep', key: 'one', payload: { query: 'Q', days: 7 } }
  assert.equal(resolveCronOwner({ BLUE_LINE_JOBS: '1', BLUE_LINE_CRON_IN_WEB: '1' }), 'jobs')
  db.exec('BEGIN')
  enqueueJob(db, request)
  db.exec('ROLLBACK')
  assert.equal(getJobByRequestId(db, request.requestId), null)
  restoreTasks()
  const now = Date.now()
  assert.ok(renewWorker(db, 'a', now))
  assert.equal(renewWorker(db, 'b', now + 1), false)
  assert.equal(renewWorker(db, 'b', now + WORKER_LEASE_MS), true)
  const first = enqueueJob(db, request)
  assert.equal(jobWorkerStatus(db).queued, 1)
  assert.equal(enqueueJob(db, { ...request, payload: { days: 7, query: 'Q' } }).id, first.id)
  assert.throws(() => enqueueJob(db, { ...request, key: 'two' }), { statusCode: 409 })
  assert.throws(() => enqueueJob(db, { ...request, payload: {} }), { statusCode: 409 })
  assert.throws(() => enqueueJob(db, { ...request, requestId: 'another' }), { statusCode: 409 })
  const follow = { type: 'forecast', key: 'one', requestId: 'forecast-1' }
  // A running forecast may delay a follow-up. It must never roll back the sweep.
  const inFlight = beginTask('forecast', 'one', 'already generating')
  const done = await runJobOnce(async ({ payload, progress, complete }) => {
    assert.deepEqual(payload, request.payload)
    progress({ phase: 'collect' })
    assert.equal(getJob(db, first.id).progress.phase, 'collect')
    assert.equal(await runJobOnce(assert.fail), null)
    db.exec('BEGIN IMMEDIATE')
    enqueueJob(db, follow)
    complete(db, { added: 2 })
    db.exec('COMMIT')
    throw Error('after commit')
  })
  assert.equal(done.status, 'done')
  assert.deepEqual(enqueueJob(db, request).result, { added: 2 })
  assert.equal(getJobByRequestId(db, follow.requestId).status, 'queued')
  assert.equal(await runJobOnce(assert.fail), null)
  finishTask(inFlight.task)
  assert.equal((await runJobOnce(() => ({ skipped: 'threshold' }))).status, 'skipped')

  enqueueJob(db, { ...request, requestId: 'sweep-2' })
  const failed = await runJobOnce(({ complete }) => {
    db.exec('BEGIN IMMEDIATE')
    enqueueJob(db, { ...follow, requestId: 'not-committed' })
    complete(db, { added: 3 })
    db.exec('ROLLBACK')
    throw Error('Rejected')
  })
  assert.equal(failed.status, 'failed')
  assert.equal(getJobByRequestId(db, 'not-committed'), null)

  const expired = { ...request, requestId: 'sweep-3' }
  enqueueJob(db, expired)
  const recovered = await runJobOnce(({ task, complete }) => {
    db.prepare('UPDATE task_queue SET lease_until=0 WHERE id=?').run(task.id)
    restoreTasks()
    assert.equal(recoverJobs(db), 1)
    assert.throws(() => complete(db, { added: 4 }), { code: 'LEASE_LOST' })
  })
  assert.equal(recovered.status, 'interrupted')
  assert.equal(enqueueJob(db, expired).status, 'interrupted')
  assert.equal(await runJobOnce(assert.fail), null)

  // Simulate loss of a separate worker immediately after an external attempt.
  const { spawnSync } = await import('node:child_process')
  const crash = enqueueJob(db, { ...request, requestId: 'lost-process' })
  const worker = spawnSync(process.execPath, ['--input-type=module', '-e', `
    globalThis.fetch = async () => { throw Error('No external requests') }
    const { runJobOnce } = await import('./server/shared/job-processor.mjs')
    await runJobOnce(({ progress }) => {
      progress({ phase: 'started' })
      process.exit(21)
    })
  `], { timeout: 10000 })
  assert.equal(worker.status, 21, String(worker.stderr))
  assert.equal(getJob(db, crash.id).progress.phase, 'started')
  assert.equal(recoverJobs(db), 0)
  assert.equal(await runJobOnce(assert.fail), null)
  db.exec("UPDATE task_queue SET lease_until=0 WHERE status='running'")
  restoreTasks()
  assert.equal(recoverJobs(db), 1)
  assert.equal(getJob(db, crash.id).status, 'interrupted')

  // Eligibility depends on durable provider attempts, not a process-local counter.
  const { createForecastCaller } = await import('./server/shared/forecast-budget.mjs')
  const config = {
    providers: ['first', 'second'], review: true, price: () => 1, record: () => true,
    snapshot: () => ({ day: 'fixture', autoDailyLlmCallCap: 3, autoDailyVariableCnyCap: 3,
      variableCostCnyToday: 0, llmCallsToday: 0 }),
  }
  const unknown = enqueueJob(db, { ...follow, requestId: 'crash-after-dispatch' })
  const dispatches = []
  await runJobOnce(async ({ id, task }) => {
    const request = async provider => {
      dispatches.push(provider)
      db.prepare('UPDATE task_queue SET lease_until=0 WHERE id=?').run(task.id)
      restoreTasks()
      assert.equal(recoverJobs(db), 1)
      throw Object.assign(new Error('worker stopped'), { name: 'AbortError' })
    }
    await createForecastCaller(db, id, { ...config, request })('system', 'user')
  })
  assert.equal(getJob(db, unknown.id).status, 'queued')
  const resumed = await runJobOnce(async ({ id }) => {
    const request = async (provider, _s, _u, opts) => {
      dispatches.push(provider)
      opts.onUsage(provider, { prompt_tokens: 1, completion_tokens: 1 })
      return { events: [] }
    }
    const call = createForecastCaller(db, id, { ...config, request })
    const result = await call('system', 'user')
    call.releasePlan()
    return result
  })
  assert.equal(resumed.status, 'done')
  assert.equal(resumed.id, unknown.id)
  assert.deepEqual(dispatches, ['first', 'second'])
  assert.deepEqual(db.prepare('SELECT state FROM forecast_attempts WHERE operation=? ORDER BY attempt')
    .all(unknown.id).map(row => row.state), ['pending', 'settled'])
  const crashDuring = async (id, steps) => {
    await runJobOnce(({ task }) => {
      for (const [step, attempt, state] of steps) {
        db.prepare("INSERT INTO forecast_attempts VALUES (?,?,?,'fixture','first',1,?)").run(id, step, attempt, state)
      }
      db.prepare('UPDATE task_queue SET lease_until=0 WHERE id=?').run(task.id)
      restoreTasks()
      assert.equal(recoverJobs(db), 1)
    })
    return getJob(db, id).status
  }
  const pending = ['generate', 1, 'pending']
  for (const [label, steps, retry] of [
    ['unstarted', [], true], ['planned', [['generate', 1, 'planned']], true],
    ['ambiguous', [pending], true], ['charged', [['generate', 1, 'settled']], false],
    ['review', [pending, ['review', 1, 'pending']], false],
    ['second', [pending, ['generate', 2, 'pending']], false],
  ]) {
    const job = enqueueJob(db, { ...follow, requestId: label })
    assert.equal(await crashDuring(job.id, steps), retry ? 'queued' : 'interrupted', label)
    if (retry) assert.equal(await crashDuring(job.id, []), 'interrupted', label)
  }
  enqueueJob(db, { ...follow, requestId: 'blocked-budget' })
  assert.equal((await runJobOnce(() => ({ skipped: 'budget' }))).status, 'skipped')
  assert.equal(recoverJobs(db), 0)

  const manual = { type: 'cron', key: 'global', requestId: 'force' }
  assert.equal(enqueueJob(db, manual).id, enqueueJob(db, manual).id)
  assert.throws(() => enqueueJob(db, { ...manual, requestId: 'force-2' }), { statusCode: 409 })
  assert.equal((await runJobOnce(() => ({ ran: true }))).result.ran, true)
  const held = beginTask('sweep', 'one', 'busy')
  const waiting = enqueueJob(db, { ...request, requestId: 'sweep-4' })
  enqueueJob(db, { ...follow, key: 'another', requestId: 'another-forecast' })
  assert.equal((await runJobOnce(() => ({ added: 1 }))).key, 'another')
  finishTask(held.task)
  await withMaintenance({ pause() {}, drained() {}, resume() {} }, () => {
    assert.throws(() => enqueueJob(db, { ...follow, requestId: 'blocked' }), { statusCode: 409 })
  })
  assert.equal(getJob(db, waiting.id).status, 'interrupted')
  assert.equal(jobWorkerStatus(db).running, 0)
  assert.equal(jobWorkerStatus(db).queued, 0)
  console.log('PASS durable job receipts, concurrency, lease loss, rollback and maintenance')
}

const work = mkdtempSync(join(tmpdir(), 'blueline-job-test-'))
try {
  for (const name of ['shared', 'modules', 'caliber-words.json', 'source-domains.json']) {
    cpSync(join(import.meta.dirname, '../server', name), join(work, 'server', name), { recursive: true })
  }
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', 'await (' + exercise.toString() + ')()'], {
    cwd: work, timeout: 30000, stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: work, TMPDIR: work, BLUE_LINE_DB_FILE: join(work, 'fixture.sqlite'),
      BLUE_LINE_PRODUCT_MODE: 'macro', EODHD_LIVE_HOLIDAYS: '0', SERVER_CRON_ENABLED: '0' },
  })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 2
} finally {
  rmSync(work, { recursive: true, force: true })
}
