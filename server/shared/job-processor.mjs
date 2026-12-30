import { randomUUID } from 'node:crypto'
import { nodeDb } from './state-store.mjs'
import { ensureJobStore, getJob, WORKER_LEASE_MS } from './job-requests.mjs'
import {
  assertCurrentWriter, beginTask, finishTask, reclaimStaleTasks, restoreTasks, startTaskLease, withTaskOwner,
} from './task-queue.mjs'

// A crashed forecast can re-enter its budget gate once, with the original
// operation ID. A known charge or a dispatched review rules out another run.
function recoverableForecast(db, job) {
  if (job.type !== 'forecast' || job.recovered) return false
  if (job.terminal && job.terminal !== 'interrupted') return false
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='forecast_attempts'").get()) return true
  const calls = db.prepare(`SELECT step, attempt, state FROM forecast_attempts
    WHERE operation=? AND state IS NOT 'planned'`).all(job.id)
  return !calls.length || (calls.length === 1 && calls[0].step === 'generate'
    && calls[0].attempt === 1 && calls[0].state === 'pending')
}

export function recoverJobs(db) {
  ensureJobStore(db)
  reclaimStaleTasks()
  const lost = db.prepare(`SELECT j.id,j.type,j.recovered,t.status AS terminal
    FROM job_requests j LEFT JOIN task_queue t ON j.task_id=t.id
    WHERE j.status='running' AND (t.id IS NULL OR t.status!='running' OR t.lease_until<=?)`)
  if (!lost.get(Date.now())) return 0
  db.exec('BEGIN IMMEDIATE')
  try {
    const now = Date.now()
    const jobs = lost.all(now)
    for (const job of jobs) {
      if (recoverableForecast(db, job)) {
        db.prepare(`UPDATE job_requests SET status='queued', task_id=NULL, progress=NULL,
          recovered=1, updated_at=? WHERE id=?`).run(now, job.id)
      } else {
        db.prepare(`UPDATE job_requests SET status='interrupted', updated_at=?, payload=NULL,
          error='Worker lost its lease. Review before submitting a new operation.' WHERE id=?`).run(now, job.id)
      }
    }
    db.exec('COMMIT')
    return jobs.length
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function claim(db) {
  // No idle write transaction. Skip busy targets to avoid blocking unrelated work.
  const next = db.prepare(`SELECT * FROM job_requests j WHERE status='queued'
    AND NOT EXISTS (SELECT 1 FROM task_queue WHERE status='running'
      AND key IN ('maintenance:global', j.type || ':' || j.target))
    ORDER BY created_at,rowid LIMIT 1`)
  if (!next.get()) return null
  db.exec('BEGIN IMMEDIATE')
  try {
    const row = next.get()
    // runServerCron claims cron:global itself, including when invoked manually.
    const started = row && beginTask(row.type === 'cron' ? 'manual-cron' : row.type,
      row.target, `${row.type}:${row.target}`, { source: row.type === 'forecast' ? 'auto' : 'manual' })
    if (!started?.ok) {
      db.exec('ROLLBACK')
      return null
    }
    db.prepare(`UPDATE job_requests SET status='running', task_id=?, updated_at=? WHERE id=?`)
      .run(started.task.id, Date.now(), row.id)
    db.exec('COMMIT')
    return { row, task: started.task }
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function finish(db, row, status, result, error = null) {
  assertCurrentWriter(db)
  const updated = db.prepare(`UPDATE job_requests
    SET status=?, result=?, error=?, payload=NULL, updated_at=?
    WHERE id=? AND task_id=? AND status='running'`)
    .run(status, JSON.stringify(result ?? null), error, Date.now(), row.id, row.task_id)
  if (!updated.changes) throw new Error('Job no longer running')
}

// runJob may call complete(db, summary) inside its own commit. If that write
// rolls back, the receipt rolls back as well. The persisted state wins even
// when the handler throws in an after-commit hook.
export async function runJobOnce(runJob) {
  const db = nodeDb()
  ensureJobStore(db)
  const claimed = claim(db)
  if (!claimed) return null
  const { row, task } = claimed
  row.task_id = task.id
  const stop = startTaskLease(task)
  try {
    return await withTaskOwner(task, async () => {
      const complete = (writer, result) => {
        if (writer !== db) throw new Error('Wrong job database')
        finish(db, row, result?.skipped ? 'skipped' : 'done', result)
      }
      const progress = value => {
        assertCurrentWriter(db)
        db.prepare(`UPDATE job_requests SET progress=?, updated_at=?
          WHERE id=? AND task_id=? AND status='running'`)
          .run(JSON.stringify(value), Date.now(), row.id, task.id)
      }
      try {
        const result = await runJob({
          id: row.id, requestId: row.request_id, type: row.type, key: row.target,
          payload: JSON.parse(row.payload), task, progress, complete,
        })
        if (getJob(db, row.id).status === 'running') complete(db, result)
      } catch (error) {
        if (getJob(db, row.id).status === 'running') {
          finish(db, row, 'failed', null, String(error.message || 'Job failed').slice(0, 300))
        }
      }
      return getJob(db, row.id)
    })
  } finally {
    stop()
    const job = getJob(db, row.id)
    finishTask(task, ['queued', 'running'].includes(job.status) ? 'interrupted' : job.status, job.error)
  }
}

// Only one supervised process runs the scheduler. The task queue still provides
// the final per-target fence across web, worker and the compatibility path.
export function renewWorker(db, owner, now = Date.now()) {
  return db.prepare(`INSERT INTO job_worker(singleton,owner,last_seen) VALUES (1,?,?)
    ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,last_seen=excluded.last_seen
    WHERE job_worker.owner=excluded.owner OR job_worker.last_seen<=?`)
    .run(owner, now, now - WORKER_LEASE_MS).changes === 1
}

export async function startJobWorker() {
  const { runJob } = await import('../modules/process/job-handlers.mjs')
  const { runServerCron, startServerCron } = await import('../pipeline.mjs')
  const { initEntityBackfill } = await import('../modules/collect/market-sync.mjs')
  initEntityBackfill({ getDb: nodeDb })
  const db = nodeDb()
  restoreTasks()
  ensureJobStore(db)
  const owner = randomUUID()
  let lastRenewal = 0
  let processing = null
  const scheduled = new Set()
  const dispatch = async job => {
    if (job.type !== 'cron') return runJob(job)
    const result = await runServerCron('manual', { force: true })
    return result.ran ? result : { skipped: true, reason: result.reason }
  }
  function poll() {
    const now = Date.now()
    try {
      if (now - lastRenewal >= WORKER_LEASE_MS / 3) {
        if (!renewWorker(db, owner, now)) {
          lastRenewal = 0
          return
        }
        lastRenewal = now
        recoverJobs(db)
      }
      if (!processing) {
        processing = runJobOnce(dispatch)
          .catch(err => console.error('[jobs] dispatch failed', err.message))
          .finally(() => { processing = null })
      }
    } catch (error) {
      console.error('[jobs] poll failed', error.message)
    }
  }
  poll()
  const timer = setInterval(poll, 1000)
  // Reuse the pipeline's startup tick, busy-tick hooks and alert handling.
  const stopCron = startServerCron(async reason => {
    if (Date.now() - lastRenewal >= WORKER_LEASE_MS) return
    const tick = runServerCron(reason)
    scheduled.add(tick)
    try { await tick } finally { scheduled.delete(tick) }
  })
  return async () => {
    clearInterval(timer)
    stopCron?.()
    await Promise.allSettled([processing, ...scheduled])
    db.prepare('DELETE FROM job_worker WHERE owner=?').run(owner)
  }
}
