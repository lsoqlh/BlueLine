// cron 子进程宿主══════════════════════════════════════
// 背景：cron 的同步重活（state 组装/持久化、行情批刷、证据补链…）一直跑在 web 进程，
// 每个 tick 都会占住事件循环，表现为「/api/live 也要等 1~5s」的尾延迟。
// 生产构建 30 轮实测 today P95 3.7s > 3s 预算；隔离 cron 后同构建 P95 471ms）。
//
// 方案：web 进程不再运行 cron，改为 fork 一个专用子进程（server/cron-child.mjs）跑
// startServerCron；web 只通过 IPC 转发三类管理动作（手动 cron / 维护模式 / 清空排队），
// 并从子进程接收 busy/维护状态用于管理员面等待与健康面展示。
//   · 不新增 systemd 单元：子进程是 web 服务进程组的成员，systemd stop/restart 会随之
//     终止；部署脚本无需改（upload.sh 只重启 blueline / blueline-worker）。
//   · 子进程崩溃由本宿主按指数退避自动拉起；web 退出时先发 shutdown，再 SIGTERM 兜底。
//   · 回滚开关：`BLUE_LINE_CRON_IN_WEB=1` → 恢复旧行为（cron 在 web 进程）。
//
// 可测试性：fork/timer 全部可注入，离线单测 scripts/test-cron-host.mjs 不真起子进程。

import { jobsEnabled } from './job-requests.mjs'
import { fork as nodeFork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_CHILD_ENTRY = join(__dirname, 'cron-child.mjs')

// child 等到安全点后自行退出；host 再多留 2s 才发 SIGTERM，web 再多留 2s 收尾。
export function cronShutdownTimeoutMs(env = process.env) {
  const value = Number(env.BLUE_LINE_CRON_SHUTDOWN_TIMEOUT_MS ?? 8_000)
  return Number.isFinite(value) ? Math.max(50, value) : 8_000
}

// 只观察 busy，不取消正在跑的 Promise。cronBusy=false 后的同步 finally 会先跑完，
// 下一个轮询回调才能执行，因此这里是退出安全点，不会截断 finishTask/检查点同步写。
export async function waitForCronIdle({ isBusy, timeoutMs = 8_000, pollMs = 25 } = {}) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (isBusy()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(1, pollMs), Math.max(1, deadline - Date.now()))))
  }
  return true
}

/**
 * cron 归属决策（纯函数）：开关关掉时保持 web 路径（让 startServerCron 打 disabled 日志）；
 * 默认 child；`BLUE_LINE_CRON_IN_WEB=1` 回滚。
 * @returns {'web' | 'child' | 'jobs'}
 */
export function resolveCronOwner(env = process.env, { enabled = true } = {}) {
  if (jobsEnabled(env)) return 'jobs' // 手动请求也交给独立进程
  if (!enabled) return 'web'
  return env.BLUE_LINE_CRON_IN_WEB === '1' ? 'web' : 'child'
}

/**
 * 创建 cron 子进程宿主。
 * @param {object} [opts]
 * @param {Function} [opts.forkImpl] fork 注入（测试用）；默认 node:child_process.fork
 * @param {string} [opts.entry] 子进程入口；默认同目录 cron-child.mjs
 * @param {object} [opts.log] 日志接口（console 风格）
 * @param {object} [opts.env] 子进程环境（默认继承 process.env）
 * @param {number} [opts.respawnDelayMs] 崩溃重启基数（默认 2000ms，指数退避到 max）
 * @param {number} [opts.maxRespawnDelayMs]
 * @param {number} [opts.killTimeoutMs] 发 shutdown 后等待子进程退出的兜底 kill 时限
 */
export function createCronHost({
  forkImpl = nodeFork,
  entry = DEFAULT_CHILD_ENTRY,
  log = console.log,
  env = process.env,
  respawnDelayMs = 2_000,
  maxRespawnDelayMs = 30_000,
  killTimeoutMs = cronShutdownTimeoutMs(env) + 2_000,
} = {}) {
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null
  let started = false
  let stopping = false
  let ready = false
  let busy = false
  let maintenance = false
  let requestedId = null
  let acknowledgedId = null
  let pid = null
  let restarts = 0
  let lastExitCode = null
  let lastExitAt = null
  let respawnTimer = null
  let killTimer = null
  /** ready 前积压的消息（manual-cron 等），ready 后按序补发。 */
  const pendingMessages = []

  const status = () => ({
    owner: 'child',
    started,
    ready,
    pid,
    busy,
    maintenance,
    restarts,
    lastExitCode,
    lastExitAt,
    respawnPending: Boolean(respawnTimer),
  })

  const sendNow = (message) => {
    if (!child || !child.connected) return false
    try {
      child.send(message)
      return true
    } catch (err) {
      log(`[cron-host] send failed: ${err?.message ?? err}`)
      return false
    }
  }

  /** 对外发送：子进程已 ready 才真正写 IPC；否则排队，ready 时补发（避免 startup 丢消息）。 */
  const send = (message) => {
    if (!started) return false
    if (!ready) {
      pendingMessages.push(message)
      return true
    }
    return sendNow(message)
  }

  const flushPending = () => {
    if (!ready) return
    for (const message of pendingMessages.splice(0)) sendNow(message)
  }

  const attach = (proc) => {
    child = proc
    pid = proc.pid ?? null
    ready = false
    busy = false
    proc.on('message', (message) => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'ready') {
        ready = true
        pid = message.pid ?? pid
        log(`[cron-host] cron child ready (pid=${pid})`)
        // ready 后补发最新维护状态，再补发积压的手动指令。
        sendNow({ type: 'maintenance', on: maintenance, id: requestedId })
        flushPending()
      } else if (message.type === 'busy') {
        busy = Boolean(message.busy)
      } else if (message.type === 'maintenance-ack' && message.id === requestedId && message.on === maintenance) {
        busy = Boolean(message.busy)
        acknowledgedId = message.id
      }
    })
    proc.on('error', (err) => {
      log(`[cron-host] cron child error: ${err?.message ?? err}`)
    })
    proc.on('exit', (code, signal) => {
      lastExitCode = code
      lastExitAt = new Date().toISOString()
      if (child === proc) child = null
      ready = false
      acknowledgedId = null
      busy = false
      pid = null
      if (stopping || !started) {
        log(`[cron-host] cron child exited (code=${code}, signal=${signal ?? '-'}) — host stopping`)
        return
      }
      restarts += 1
      const delay = Math.min(maxRespawnDelayMs, respawnDelayMs * 2 ** Math.min(restarts - 1, 4))
      log(`[cron-host] ⚠ cron child exited unexpectedly (code=${code}, signal=${signal ?? '-'}) — respawn in ${delay}ms (restart #${restarts})`)
      respawnTimer = setTimeout(() => {
        respawnTimer = null
        if (!started || stopping) return
        try { spawn(); } catch (err) { log(`[cron-host] respawn failed: ${err?.message ?? err}`) }
      }, delay)
      respawnTimer.unref?.()
    })
  }

  const spawn = () => {
    const proc = forkImpl(entry, [], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env,
    })
    attach(proc)
  }

  return {
    /** 启动子进程（幂等）。 */
    start() {
      if (started) return status()
      started = true
      stopping = false
      try {
        spawn()
      } catch (err) {
        started = false
        throw err
      }
      return status()
    },
    /** 手动触发一轮 cron（管理员「运行后台任务」）。 */
    requestManualCron(reason = 'manual', opts = {}) {
      const sent = send({ type: 'manual-cron', reason, opts })
      return sent ? { queued: true, via: 'cron-child' } : { queued: false, via: 'cron-child', error: 'cron-child unavailable' }
    },
    /** 维护模式（reset/restore 期间暂停 cron；与 web 本地 maintenanceMode 同步设置）。 */
    setMaintenance(on, id = null) {
      maintenance = Boolean(on)
      requestedId = id
      acknowledgedId = null
      // ready 路径已补发最新指令，不重放旧维护请求。
      if (ready) sendNow({ type: 'maintenance', on: maintenance, id })
    },
    maintenanceConfirmed(id) { return ready && maintenance && acknowledgedId === id },
    clearPending() { send({ type: 'clear-pending' }) },
    drainPending() { send({ type: 'drain' }) },
    isBusy() { return busy },
    /** 子进程只报告 ready 前的 busy=false；等待方应把「未 ready」也视为可能未就绪。 */
    isReady() { return ready },
    status,
    /** 停止：先发 shutdown，超时 SIGTERM 兜底；返回是否已发送停止指令。 */
    stop() {
      stopping = true
      started = false
      if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null }
      const proc = child
      if (!proc) return false
      const asked = sendNow({ type: 'shutdown' })
      if (!asked) {
        try { proc.kill('SIGTERM') } catch { /* already gone */ }
        return true
      }
      killTimer = setTimeout(() => {
        killTimer = null
        try { if (proc.exitCode === null) proc.kill('SIGTERM') } catch { /* already gone */ }
      }, killTimeoutMs)
      killTimer.unref?.()
      return true
    },
    /** 进程退出兜底（同步路径，只能 SIGKILL，避免残留子进程）。 */
    killNow() {
      stopping = true
      started = false
      if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null }
      if (killTimer) { clearTimeout(killTimer); killTimer = null }
      const proc = child
      child = null
      if (proc) {
        try { proc.kill('SIGKILL') } catch { /* already gone */ }
      }
    },
  }
}
