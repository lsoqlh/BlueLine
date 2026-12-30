// Durable operation receipts live longer than the 30 most recent task leases.
// A transaction may enqueue follow-up work and finish its own receipt atomically.
import { createHash, randomUUID } from 'node:crypto'

export const jobsEnabled = (env = process.env) => env.BLUE_LINE_JOBS === '1'
export const WORKER_LEASE_MS = 45_000
const initialized = new WeakSet()

export function ensureJobStore(db) {
  if (initialized.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_requests (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
      type TEXT NOT NULL, target TEXT NOT NULL, payload TEXT,
      status TEXT NOT NULL, task_id TEXT, progress TEXT, result TEXT, error TEXT,
      recovered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_by_status ON job_requests(status, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_sweep ON job_requests(target)
      WHERE type='sweep' AND status IN ('queued','running');
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending_cron ON job_requests(type)
      WHERE type='cron' AND status='queued';
    CREATE TABLE IF NOT EXISTS job_worker (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner TEXT NOT NULL, last_seen INTEGER NOT NULL
    );
  `)
  // A first enqueue may be rolled back with its enclosing story commit, including DDL.
  if (!db.isTransaction) initialized.add(db)
}

function hasTasks(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_queue'").get())
}

function receipt(row) {
  if (!row) return null
  return {
    id: row.id, requestId: row.request_id, type: row.type, key: row.target, status: row.status,
    progress: JSON.parse(row.progress), result: JSON.parse(row.result), error: row.error,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

export function getJob(db, id) {
  ensureJobStore(db)
  return receipt(db.prepare('SELECT * FROM job_requests WHERE id=?').get(id))
}

export function getJobByRequestId(db, requestId) {
  ensureJobStore(db)
  return receipt(db.prepare('SELECT * FROM job_requests WHERE request_id=?').get(requestId))
}

function canonical(_key, value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
    : value
}

export function enqueueJob(db, { type, key, requestId, payload = {}, identity = payload }) {
  if (!['sweep', 'forecast', 'cron'].includes(type) || typeof key !== 'string' || !key ||
      typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256) {
    throw Object.assign(new Error('Invalid job request'), { statusCode: 400, code: 'INVALID_JOB' })
  }
  ensureJobStore(db)
  const fingerprint = createHash('sha256').update(JSON.stringify([type, key, identity], canonical)).digest('hex')
  const now = Date.now()
  // Recheck maintenance inside the insert, including requests that were
  // already awaiting their HTTP body when maintenance began.
  const gate = hasTasks(db) ? `WHERE NOT EXISTS (SELECT 1 FROM task_queue
    WHERE key='maintenance:global' AND status='running' AND lease_until>?)` : ''
  db.prepare(`INSERT INTO job_requests(id,request_id,fingerprint,type,target,payload,status,created_at,updated_at)
    SELECT ?,?,?,?,?,?,'queued',?,? ${gate} ON CONFLICT DO NOTHING`)
    .run(randomUUID(), requestId, fingerprint, type, key, JSON.stringify(payload), now, now, ...(gate ? [now] : []))
  const row = db.prepare('SELECT * FROM job_requests WHERE request_id=?').get(requestId)
  if (!row) {
    throw Object.assign(new Error('Target busy or maintenance in progress'), { statusCode: 409, code: 'JOB_BUSY' })
  }
  if (row.fingerprint !== fingerprint) {
    throw Object.assign(new Error('Request ID was used for a different operation'), {
      statusCode: 409, code: 'REQUEST_ID_CONFLICT',
    })
  }
  return receipt(row)
}

export function jobWorkerStatus(db) {
  ensureJobStore(db)
  const lastSeenAt = db.prepare('SELECT last_seen FROM job_worker WHERE singleton=1').get()?.last_seen ?? null
  const counts = db.prepare(`SELECT COUNT(*) FILTER (WHERE status='queued') queued,
    COUNT(*) FILTER (WHERE status='running') running FROM job_requests WHERE status IN ('queued','running')`).get()
  const cronBusy = hasTasks(db) && Boolean(db.prepare("SELECT 1 FROM task_queue WHERE key='cron:global' AND status='running' AND lease_until>?").get(Date.now()))
  return { ready: lastSeenAt != null && Date.now() - lastSeenAt < WORKER_LEASE_MS, lastSeenAt, ...counts, cronBusy }
}
