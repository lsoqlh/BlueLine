#!/usr/bin/env node
// cron checkpoint 基线、轮尾 touched 合并、有限优雅退出；只使用临时库，不启动服务/cron。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-cron-'))
const dbPath = join(workdir, 'cron.sqlite')
process.env.BLUE_LINE_DB_FILE = dbPath
process.env.SERVER_CRON_ENABLED = '0'
process.env.BLUE_LINE_PRODUCT_MODE = 'full'
const migration = readFileSync(join(ROOT, 'server/shared/db/schema.mjs'), 'utf8')
const db = new DatabaseSync(dbPath)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;')
for (const match of migration.matchAll(/CREATE TABLE (?!IF NOT EXISTS meta|IF NOT EXISTS state_info)[\s\S]*?\);/g)) db.exec(match[0])
db.exec(`
  ALTER TABLE stories_v2 RENAME TO stories;
  ALTER TABLE sources_v2 RENAME TO sources;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)

const { persistState, ensureSchemaExtras } = await import('../server/shared/db/access.mjs')
const { readStateFile, nodeDb } = await import('../server/shared/state-store.mjs')
const { checkpointCronState, persistCronStateFinal, buildCheckpointPayload, runServerCron } = await import('../server/pipeline.mjs')
const { waitForCronIdle, cronShutdownTimeoutMs } = await import('../server/shared/cron-host.mjs')
ensureSchemaExtras(db)
const story = (id, title) => ({
  id, kind: 'topic', title, dek: '', status: 'active', urgency: 3,
  tags: [], tickers: [], lastRefreshed: 1, nextRefreshIn: 0, events: [],
})
const stateOf = (a, b) => ({ stories: [story('topic-a', a), story('topic-b', b)], sources: [], meta: { fixture: true } })
const titles = () => Object.fromEntries(readStateFile().stories.map((s) => [s.id, s.title]))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let cronDb = null
try {
  // 臂 1：只有自己的 checkpoint，轮尾不得误判外部写，也不得丢未 touched 专题。
  const seeded = persistState(db, stateOf('初始 A', '初始 B'))
  const baseline = { savedAt: seeded.savedAt, externalWrite: false }
  const state = readStateFile()
  state.stories[0].title = 'cron A'
  const touched = new Set(['topic-a'])
  const partial = buildCheckpointPayload(state, touched)
  assert.equal(partial.partialStories, true)
  assert.deepEqual(partial.stories.map((s) => s.id), ['topic-a'])
  checkpointCronState(state, touched, baseline, 'self-only')
  assert.equal(baseline.externalWrite, false)
  assert.deepEqual(titles(), { 'topic-a': 'cron A', 'topic-b': '初始 B' }, 'partial checkpoint 不得覆盖未 touched 专题')
  const ownFinal = persistCronStateFinal(state, touched, baseline)
  assert.equal(ownFinal.merged, false, '自身 checkpoint 的 savedAt 不得触发轮尾全量合并')
  assert.deepEqual(titles(), { 'topic-a': 'cron A', 'topic-b': '初始 B' })
  console.log('ok - 仅自身 checkpoint：基线推进，partialStories 保留未 touched 专题')

  // 臂 2：checkpoint 前的真实外部写必须留下标志；轮尾 touched 用 cron，其余用最新库。
  const beforeExternal = readStateFile()
  const externalBaseline = { savedAt: beforeExternal.savedAt, externalWrite: false }
  externalBaseline.savedAt = db.prepare(`SELECT value FROM state_info WHERE key='savedAt'`).get().value
  const externalState = readStateFile()
  externalState.stories[0].title = 'cron touched A'
  externalState.stories[1].title = 'cron stale B'
  const externallyWritten = readStateFile()
  externallyWritten.stories[1].title = 'external B'
  persistState(db, externallyWritten)
  checkpointCronState(externalState, touched, externalBaseline, 'external-before')
  assert.equal(externalBaseline.externalWrite, true)
  assert.equal(titles()['topic-b'], 'external B', '即使见过外部写，checkpoint 仍只写 touched')
  const externalFinal = persistCronStateFinal(externalState, touched, externalBaseline)
  assert.equal(externalFinal.merged, true)
  assert.deepEqual(titles(), { 'topic-a': 'cron touched A', 'topic-b': 'external B' })
  console.log('ok - 真实外部写：轮尾 touched 合并，保留外部未 touched 内容')

  // 自身 checkpoint 之后的外来写也不得被新基线吞掉。
  const afterBaseline = { savedAt: db.prepare(`SELECT value FROM state_info WHERE key='savedAt'`).get().value, externalWrite: false }
  const afterState = readStateFile()
  afterState.stories[0].title = 'cron after A'
  checkpointCronState(afterState, touched, afterBaseline, 'external-after-checkpoint')
  const afterExternal = readStateFile()
  afterExternal.stories[1].title = 'external after B'
  persistState(db, afterExternal)
  assert.equal(persistCronStateFinal(afterState, touched, afterBaseline).merged, true)
  assert.deepEqual(titles(), { 'topic-a': 'cron after A', 'topic-b': 'external after B' })
  console.log('ok - checkpoint 后发生外部写：轮尾差值仍能捕获')

  // fresh 已删除初始专题时，即使 cron touched 了旧快照，也不得把它复活。
  // 同臂钉住 meta：fresh 顶层字段保留，serverCron 双方各自拥有的字段都保留。
  const deletionState = readStateFile()
  const deletionBaseline = {
    savedAt: deletionState.savedAt,
    externalWrite: false,
    initialStoryIds: new Set(deletionState.stories.map((s) => s.id)),
    checkpointStoryIds: new Set(),
  }
  deletionState.stories.find((s) => s.id === 'topic-a').title = 'cron deletion merge A'
  deletionState.meta = { fixture: 'stale cron', serverCron: { cronOwned: 'kept', shared: 'cron wins' } }
  const deletionFresh = readStateFile()
  deletionFresh.stories = deletionFresh.stories.filter((s) => s.id !== 'topic-b')
  deletionFresh.meta = { fixture: 'fresh external', externalTop: 'kept', serverCron: { externalOwned: 'kept', shared: 'external loses only this owned field' } }
  persistState(db, { ...deletionFresh, removeStoryIds: ['topic-b'] })
  assert.equal(persistCronStateFinal(deletionState, new Set(['topic-a', 'topic-b']), deletionBaseline).merged, true)
  assert.deepEqual(titles(), { 'topic-a': 'cron deletion merge A' }, '外部删除的初始 touched 专题不得复活')
  const mergedMeta = readStateFile().meta
  assert.equal(mergedMeta.fixture, 'fresh external')
  assert.equal(mergedMeta.externalTop, 'kept')
  assert.deepEqual(mergedMeta.serverCron, {
    externalOwned: 'kept', shared: 'cron wins', cronOwned: 'kept',
  })
  console.log('ok - 外部删除不复活；顶层 meta 与 serverCron 外部字段均保留')

  // 最后一次 checkpoint 之后才由 cron 新建、且尚未 touched 的专题必须补回。
  const newState = readStateFile()
  const newBaseline = {
    savedAt: newState.savedAt,
    externalWrite: false,
    initialStoryIds: new Set(newState.stories.map((s) => s.id)),
    checkpointStoryIds: new Set(),
  }
  checkpointCronState(newState, new Set(), newBaseline, 'before-new-story')
  newState.stories.push(story('topic-c', 'new after last checkpoint'))
  const newExternal = readStateFile()
  newExternal.meta.externalAfterCheckpoint = true
  persistState(db, newExternal)
  assert.equal(persistCronStateFinal(newState, new Set(), newBaseline).merged, true)
  assert.equal(titles()['topic-c'], 'new after last checkpoint', '未 touched 的新专题也不能漏')
  console.log('ok - 最后 checkpoint 后新建且未 touched 的专题不丢失')

  // 新专题一旦成功 checkpoint，之后被外部删除就与初始专题同口径：不复活。
  const checkpointedState = readStateFile()
  const checkpointedBaseline = {
    savedAt: checkpointedState.savedAt,
    externalWrite: false,
    initialStoryIds: new Set(checkpointedState.stories.map((s) => s.id)),
    checkpointStoryIds: new Set(),
  }
  checkpointedState.stories.push(story('topic-d', 'checkpointed new story'))
  checkpointCronState(checkpointedState, new Set(['topic-d']), checkpointedBaseline, 'new-story-persisted')
  assert.ok(checkpointedBaseline.checkpointStoryIds.has('topic-d'))
  const checkpointedFresh = readStateFile()
  checkpointedFresh.stories = checkpointedFresh.stories.filter((s) => s.id !== 'topic-d')
  persistState(db, { ...checkpointedFresh, removeStoryIds: ['topic-d'] })
  persistCronStateFinal(checkpointedState, new Set(['topic-d']), checkpointedBaseline)
  assert.equal(titles()['topic-d'], undefined, 'checkpoint 后的外部删除不得复活')
  console.log('ok - 已成功 checkpoint 的新专题被外部删除后不复活')

  // 真实 runServerCron：读取 state 中途遭遇致命缺表，任务队列必须落 failed 而非 done。
  db.exec('DROP TABLE sources')
  await assert.rejects(
    runServerCron('fatal-test', { force: true, label: 'fatal-terminal-test' }),
    /no such table: sources/,
  )
  const fatalTasks = db.prepare(`SELECT status, detail FROM task_queue WHERE label='fatal-terminal-test'`).all()
  assert.equal(fatalTasks.length, 1)
  assert.equal(fatalTasks[0].status, 'failed')
  assert.match(fatalTasks[0].detail, /sources/)
  console.log('ok - 真实 cron 致命异常落 task_queue.failed，且不伪装 done/skipped')

  let busy = true
  const pendingIdle = waitForCronIdle({ isBusy: () => busy, timeoutMs: 500, pollMs: 5 })
  await sleep(30)
  busy = false
  assert.equal(await pendingIdle, true, 'busy → idle 应在安全点放行')
  const started = Date.now()
  assert.equal(await waitForCronIdle({ isBusy: () => true, timeoutMs: 50, pollMs: 5 }), false)
  assert.ok(Date.now() - started >= 40, '持续 busy 必须受有限窗口约束')
  assert.equal(cronShutdownTimeoutMs({ BLUE_LINE_CRON_SHUTDOWN_TIMEOUT_MS: '125' }), 125)
  assert.ok(cronShutdownTimeoutMs({}) >= 50)
  console.log('ok - 优雅退出：busy→idle 放行、永久 busy 有限超时')

  console.log('PASS - cron 写回基线 / touched 合并 / 优雅退出')
} finally {
  if (db.isTransaction) db.exec('ROLLBACK')
  db.close()
  try { cronDb = nodeDb(); cronDb.close() } catch { /* 未打开或已关闭 */ }
  rmSync(workdir, { recursive: true, force: true })
}
