// cron 子进程入口───────────────────────────────────────
// 由 web 宿主 server/cron-host.mjs fork 拉起；本进程唯一职责 = 跑 startServerCron
// 并响应宿主的 IPC（手动 cron / 维护模式 / 清空排队 / 优雅退出）。
//   · 同步重活全部留在本进程事件循环，web 的 HTTP 端点不再排队；
//   · 管理动作经 IPC 转发，管理员面板行为与旧实现一致（手动 cron 排队语义不变）；
//   · 父进程消失（IPC disconnect）即退出，避免孤儿进程继续写库。
// 独立运行（排障用）：`node server/cron-child.mjs`（无宿主时也会跑 cron，Ctrl+C 退出）。

import { loadEnv } from './env.mjs'
import { jobsEnabled } from './job-requests.mjs'
import { cronShutdownTimeoutMs, waitForCronIdle } from './cron-host.mjs'

loadEnv()
if (jobsEnabled()) throw new Error('BLUE_LINE_JOBS=1 assigns cron to server/worker.mjs')
const taskQueue = await import('./task-queue.mjs')
const pipeline = await import('../pipeline.mjs')
const {
  startServerCron,
  enqueueManualCron,
  drainPendingManualCron,
  clearPendingManualCron,
  setMaintenanceMode,
  // ⚠ cronBusy / maintenanceMode 是 pipeline 的模块级 let：**不能解构**（解构是取值快照，
  // 永远停在 import 时刻的 false）。必须经 pipeline.cronBusy 每次读取实时值。
} = pipeline

const send = (message) => {
  try {
    if (process.connected) process.send?.(message)
  } catch { /* 父进程已消失：下面 disconnect 会退出 */ }
}

let lastBusy = null
let lastMaintenance = null
const reportState = () => {
  const busy = Boolean(pipeline.cronBusy)
  const maintenance = Boolean(pipeline.maintenanceMode)
  if (busy !== lastBusy) { lastBusy = busy; send({ type: 'busy', busy }) }
  if (maintenance !== lastMaintenance) { lastMaintenance = maintenance; send({ type: 'maintenance', on: maintenance }) }
}

// busy/维护状态变更轮询：pipeline 的 cronBusy/maintenanceMode 是模块级 let，
// 没有事件总线；500ms 轮询只读两个布尔，对事件循环无压力（本进程本来就是重活进程）。
const stateTimer = setInterval(reportState, 500)
stateTimer.unref?.()

let shuttingDown = false
async function shutdownCronChild(reason) {
  // disconnect/SIGTERM/SIGINT/shutdown 共用一次有限等待，重复信号不重置计时。
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(stateTimer)
  setMaintenanceMode(true)
  clearPendingManualCron()
  send({ type: 'stopping' })
  console.log(`[cron-child] ${reason} — waiting for cron safe point`)
  const idle = await waitForCronIdle({
    isBusy: () => Boolean(pipeline.cronBusy),
    timeoutMs: cronShutdownTimeoutMs(),
  })
  if (!idle) console.log(`[cron-child] shutdown wait timed out after ${cronShutdownTimeoutMs()}ms`)
  process.exit(idle ? 0 : 1)
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object' || shuttingDown) return
  try {
    if (message.type === 'manual-cron') {
      const result = enqueueManualCron(message.reason ?? 'manual', message.opts ?? {})
      send({ type: 'ack', id: message.id ?? null, result })
    } else if (message.type === 'maintenance') {
      setMaintenanceMode(Boolean(message.on))
      reportState()
      send({ type: 'maintenance-ack', on: Boolean(message.on), id: message.id, busy: pipeline.cronBusy })
    } else if (message.type === 'clear-pending') {
      clearPendingManualCron()
    } else if (message.type === 'drain') {
      drainPendingManualCron()
    } else if (message.type === 'shutdown') {
      void shutdownCronChild('host shutdown')
    }
  } catch (err) {
    console.log(`[cron-child] message ${message.type} failed: ${err?.message ?? err}`)
    send({ type: 'error', message: message.type, error: String(err?.message ?? err).slice(0, 300) })
  }
})

process.on('disconnect', () => { void shutdownCronChild('host disconnected') })
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => { void shutdownCronChild(`${signal} received`) })
}

console.log(`[cron-child] pid=${process.pid} — cron owner process starting`)
// 启动只清已过期的 cron 租约，不能假设其它实例已退出。
try {
  const reclaimed = taskQueue.reclaimCronRunningTasks('cron owner restart')
  if (reclaimed) console.log(`[cron-child] reclaimed ${reclaimed} stale cron task row(s)`)
} catch (err) {
  console.log(`[cron-child] stale cron task reclaim failed (non-fatal): ${err?.message ?? err}`)
}
startServerCron()
reportState()
send({ type: 'ready', pid: process.pid })
