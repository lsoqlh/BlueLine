import {
  applySweepResult, autoForecastDue, generateAutoForecast, persistStateWithBackfill,
  queueForecast, requireStoryRevision, setStoryForecast, storyRevisions, withSweepLock,
} from '../../pipeline.mjs'
import { nodeDb, readStateFile } from '../../shared/state-store.mjs'
import { markEventSupersededIfOrphan } from '../../shared/db/access.mjs'
import { jobsEnabled } from '../../shared/job-requests.mjs'
import { beginTask, finishTask, startTaskLease, withTaskOwner } from '../../shared/task-queue.mjs'
import { autoBudgetGate } from '../../shared/metering.mjs'
import { isHiddenStoryId, isMacro } from '../../shared/mode.mjs'
import { executeSweep } from './structuring.mjs'
import { storyKindOf } from './stock-topics.mjs'

function readTarget(db, key, expected) {
  if (isMacro() && isHiddenStoryId(key)) throw Object.assign(new Error('Disabled in macro mode'), { statusCode: 404 })
  requireStoryRevision(db, key, expected)
  const state = readStateFile()
  const story = state.stories.find(s => s.id === key)
  if (!story) throw Object.assign(new Error('专题已删除'), { statusCode: 409 })
  return { state, story }
}

// No network calls between the revision check and the durable receipt.
function updateStory(key, expected, mutate, afterWrite) {
  let target
  persistStateWithBackfill(db => {
    const { state, story } = readTarget(db, key, expected)
    target = story
    mutate(story, state)
    return { ...state, stories: [story], partialStories: true }
  }, db => afterWrite?.(db, target))
  return target
}

export function commitGeneration(key, expected, result, { analysis = false, complete } = {}) {
  return updateStory(key, expected, story => {
    if (analysis) story.analysis = result
    else setStoryForecast(story, result)
  }, db => complete?.(db, { storyId: key, revision: storyRevisions(db).get(key) }))
}

export function commitSweep({ key, expected, body, complete }, payload) {
  let receipt, changes, followup
  updateStory(key, expected, (story, state) => {
    changes = applySweepResult(state, story, payload, payload)
  }, (db, story) => {
    const { addedIds, superseded, merged, replaced, note, via, articlesChecked } = changes
    for (const oldId of superseded) markEventSupersededIfOrphan(db, oldId)
    const revision = storyRevisions(db).get(key)
    receipt = body.canonical === true
      ? { events: [], note, via, articlesChecked, articlesRetrieved: payload.articlesRetrieved,
          committed: { storyId: key, revision, addedIds, merged, replaced } }
      : payload
    if (receipt.committed && addedIds.length && !body.backfill && !body.skipAutoForecast && autoForecastDue(story)) {
      if (jobsEnabled()) {
        const job = queueForecast(db, key, revision)
        receipt.forecastJobId = job.id
      } else followup = revision
    }
    complete?.(db, receipt)
  })
  if (followup) void forecastInline(key, followup).catch(err => console.error('[forecast]', err.message))
  return receipt
}

export async function runSweep({ key, payload: { body, expected }, task, progress, complete }) {
  const backfill = Boolean(body.backfill)
  const timespan = body.timespan ?? (backfill ? '3m' : '7d')
  const msMode = ['off', 'force'].includes(body.msMode) ? body.msMode : 'auto'
  if (body.canonical === true && !expected) throw Object.assign(new Error('专题尚未同步'), { statusCode: 409 })
  const { story, state } = expected ? readTarget(nodeDb(), key, expected) : { state: readStateFile() }
  if (story) {
    body.story = { ...body.story, stock: storyKindOf(story) === 'stock' }
    if (body.canonical === true) {
      body.existing = (story.events ?? []).map(({ date, title, summary, keywords, tickers }) => ({ date, title, summary, keywords, tickers }))
    }
  }
  if (key.startsWith('commodity-')) body.commodityRef = key.slice('commodity-'.length)
  const sourceTiers = new Map((state.sources ?? []).map(s => [s.id, s.tier]))
  return withSweepLock(key, async () => {
    const result = await executeSweep(body, { backfill, timespan, msMode, progress, sourceTiers, canonical: !!expected })
    if (result.payload?.aborted) throw new Error(result.taskDetail || 'Incomplete backfill')
    if (!expected) return result.payload
    const receipt = commitSweep({ key, expected, body, complete }, result.payload)
    result.afterCommit?.()
    return receipt
  }, { task })
}

async function forecast({ id, key, payload: { expected }, complete }) {
  const { story } = readTarget(nodeDb(), key, expected)
  if (!autoForecastDue(story)) return { skipped: true, reason: 'Not due' }
  const gate = await autoBudgetGate('预测')
  if (!gate.ok) return { skipped: true, reason: gate.reason }
  let result
  try {
    result = await generateAutoForecast(story, id)
  } catch (error) {
    if (error.code === 'BUDGET_CAP') return { skipped: true, reason: error.message }
    throw error
  }
  if (result.skipped) return result
  commitGeneration(key, expected, result, { complete })
  return { storyId: key }
}

// Compatibility for single-process installs. The HTTP connection owns no work.
async function forecastInline(key, expected) {
  const claim = beginTask('forecast', key, '预测：' + key, { source: 'auto' })
  if (!claim.ok) return
  const stop = startTaskLease(claim.task)
  let status = 'failed'
  try {
    const result = await withTaskOwner(claim.task, () => forecast({ key, payload: { expected } }))
    status = result.skipped ? 'skipped' : 'done'
  } finally {
    stop()
    finishTask(claim.task, status)
  }
}

export async function runJob(job) {
  if (job.type === 'sweep') return runSweep(job)
  if (job.type === 'forecast') return forecast(job)
  throw new Error('Unsupported job type')
}
