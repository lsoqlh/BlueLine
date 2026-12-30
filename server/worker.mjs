// 独立 Worker 进程：与 web API 分离执行后台任务。
// 当前任务：
//   - 管理层结构化表态旁路同步（从事件流重建 management_statements）
// - 公告原文级管理层表态抽取（交易所公告 → management_statements
//     source_type='announcement'，与事件流 sync 同循环、各自 try/catch 隔离）
// 后续可逐步扩展：行情日刷、预测归档、事件回填等。
import { syncManagementStatementsFromEvents } from './modules/predict/management-statements.mjs'
import { syncAnnouncementStatements, announcementCapStatus } from './modules/predict/announcement-statements.mjs'
import { runDividendLookahead } from './modules/collect/dividend-lookahead.mjs'
import { DB_FILE, nodeDb } from './shared/state-store.mjs'
import { jobsEnabled } from './shared/job-requests.mjs'
import { beginTask, finishTask, startTaskLease, withTaskOwner, assertCurrentWriter } from './shared/task-queue.mjs'
import { recordWorkerRevision } from './modules/present/realtime.mjs'
// 产品模式闸（宏观转向）：macro 下 management/announcement/dividend-lookahead
// 三循环全部跳过（v0.4 「worker三循环」）——进程保留、打印跳过原因，
// full 模式恢复原行为。
import { isMacro, PRODUCT_MODE } from './shared/mode.mjs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 下限 10 分钟：每次 sync 全量 readStateFile（500 视图 ~130ms 组装），
// 间隔过小会周期性阻塞 worker；默认仍 24h，可用 MANAGEMENT_SYNC_INTERVAL_MS 覆盖。
const SYNC_INTERVAL_MS = Math.max(10 * 60_000, Number(process.env.MANAGEMENT_SYNC_INTERVAL_MS ?? 24 * 3600_000))

// 主库守卫：BLUE_LINE_DB_FILE 指向非主库（如副本库）时
// 跳过两类 sync。副本 worker 误启动曾污染共享公告台账（台账路径已另修：随库派生）
// 并向副本库写入 management_statements；本守卫兜底禁掉副本库上的 sync 写入与 LLM 开销。
const MAIN_DB_FILE = join(__dirname, 'blueline.sqlite')
const isMainDb = DB_FILE === MAIN_DB_FILE

let running = false
async function runManagementSync() {
  if (running) return
  running = true
  try {
    const res = syncManagementStatementsFromEvents({ windowDays: 365 })
    console.log(`[worker] management statements synced: ${res.added}`)
  } catch (err) {
    console.error(`[worker] management sync failed:`, err)
    throw err
  } finally {
    running = false
  }
}

// 公告原文级表态抽取：与 management sync 同一循环，独立
// running 闸与 try/catch——任一路失败不影响另一路。轮转与配额在
// announcement-statements.mjs（每日 LLM/请求软配额 + announcement-sync.json 台账）。
let annRunning = false
async function runAnnouncementSync() {
  if (annRunning) return
  annRunning = true
  try {
    const res = await syncAnnouncementStatements()
    console.log(`[worker] announcement statements synced: ${res.processed} tickers, ${res.llmCalls} llm, ${res.statements} rows, ${res.failed} failed${res.capped ? ` (capped:${res.capped})` : ''}`)
    const caps = announcementCapStatus()
    console.log(`[worker] announcement quota: llm ${caps.llm}/${caps.llmCap}, fetch ${caps.fetch}/${caps.fetchCap}`)
  } catch (err) {
    console.error(`[worker] announcement statements sync failed:`, err)
    throw err
  } finally {
    annRunning = false
  }
}

// 官方公告前瞻除净日（阶段1影子模式）：与 announcement sync 同进程、
// 同循环、各自 running 闸 + try/catch（任一路失败不影响另两路）。**不受 cron 门控**
// （与 worker 其余任务同款）；阶段 1 只写 srv-ann-div-* 行 + 台账对账，**不参与相位**。
// 预算/轮转/对账全在 dividend-lookahead.mjs（含独立台账 dividend-lookahead-sync.json）。
let divLookRunning = false
async function runDividendLookaheadSync() {
  if (divLookRunning) return
  divLookRunning = true
  try {
    const res = await runDividendLookahead()
    const r = res.report ?? {}
    console.log(`[worker] dividend lookahead: scanned ${res.scanned}/${res.universe} tickers, facts ${res.facts}, rows +${res.written} (superseded ${res.superseded}, retracted ${res.retracted}, blocked ${res.blockedCalendar}, out-of-window ${res.outOfWindow}, ambiguous ${res.ambiguous}), fetch ${res.fetchUsed}${res.capped ? ' (capped)' : ''}`)
    console.log(`[worker] dividend lookahead reconcile: match ${res.reconcile?.matched ?? 0}, conflict ${res.reconcile?.conflicted ?? 0}, pending ${res.reconcile?.pending ?? 0}, calendar-missing ${res.reconcile?.missing ?? 0}, rows removed ${res.reconcile?.removed ?? 0}；一致率 ${r.agreement == null ? 'n/a' : `${(r.agreement * 100).toFixed(1)}%`}（${r.matched}/${r.crossChecked}）`)
  } catch (err) {
    console.error(`[worker] dividend lookahead sync failed:`, err)
    throw err
  } finally {
    divLookRunning = false
  }
}

// 先登记再启动写入，跨进程维护期间不接新工作。完成（含局部成功）后推进 SSE 版本。
async function runWorkerJob(job) {
  const claim = beginTask('worker', job.name, job.name, { source: 'auto' })
  if (!claim.ok) {
    console.warn('[worker] deferred', job.name, claim.code)
    return
  }
  const stop = startTaskLease(claim.task)
  let status = 'failed'
  try {
    await withTaskOwner(claim.task, async () => {
      await job()
      assertCurrentWriter(nodeDb())
      recordWorkerRevision(nodeDb())
    })
    status = 'done'
  } catch (err) {
    console.error('[worker] failed', job.name, err)
  } finally {
    stop()
    finishTask(claim.task, status)
  }
}

// Opt-in ownership uses the existing separately supervised worker. Stock jobs
// retain their product-mode and primary-database guards below.
let stopping = false
const stockTimers = []
if (jobsEnabled()) {
  const { startJobWorker } = await import('./shared/job-processor.mjs')
  const stop = await startJobWorker()
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    for (const timer of stockTimers) clearInterval(timer)
    const timeout = setTimeout(() => process.exit(1), 45_000)
    await stop()
    while (running || annRunning || divLookRunning) await new Promise(resolve => setTimeout(resolve, 100))
    clearTimeout(timeout)
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, shutdown)
  console.log('[worker] job processing enabled')
}

const intervalLabel = SYNC_INTERVAL_MS % 3600_000 === 0
  ? `${Math.round(SYNC_INTERVAL_MS / 3600_000)}h`
  : `${Math.round(SYNC_INTERVAL_MS / 60_000)}m`
// 宏观形态：三循环全部是个股/公告语料，macro 下不启动（进程保留，systemd 单元无需改）。
const MACRO_SKIP_WORKER = isMacro()
console.log(`[worker] product mode: ${PRODUCT_MODE}${MACRO_SKIP_WORKER ? '（宏观形态：management/announcement/dividend-lookahead 三循环跳过）' : ''}`)
if (MACRO_SKIP_WORKER) {
  console.log('[worker] macro mode: management / announcement / dividend-lookahead sync skipped (individual-stock data is soft-offline; BLUE_LINE_PRODUCT_MODE=full to restore)')
  console.log(`[worker] no stock sync loops in macro mode (interval ${intervalLabel} unused)`)
  // launchd 以 KeepAlive 托管本进程；没有句柄会立即退出并被反复拉起。
  // 保留一个有引用的空闲定时器，宏观模式下不启动任何个股同步任务。
  if (!jobsEnabled()) setInterval(() => {}, 24 * 3600_000)
} else {
  console.log(`[worker] started, management + announcement + dividend-lookahead sync every ${intervalLabel}`)
  if (!isMainDb) {
    console.log(`[worker] db is not the main db (${DB_FILE}); management + announcement + dividend-lookahead sync disabled (shared ledger / copy-db pollution guard)`)
  } else {
    for (const job of [runManagementSync, runAnnouncementSync, runDividendLookaheadSync]) {
      void runWorkerJob(job)
      stockTimers.push(setInterval(() => { void runWorkerJob(job) }, SYNC_INTERVAL_MS))
    }
  }
}
