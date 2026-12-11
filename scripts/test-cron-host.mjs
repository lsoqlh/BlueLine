#!/usr/bin/env node
// cron 子进程宿主单测（治本）
// 纯内存、零网络、零库、**不真 fork**：forkImpl/timer/日志全部注入，假子进程用 EventEmitter
// 模拟 IPC。断言覆盖：归属决策、启动/幂等、ready 前消息排队与补发、busy/维护状态、
// 手动 cron 转发、崩溃指数退避重启、stop 优雅退出兜底、killNow 同步兜底。
//
// 运行：node scripts/test-cron-host.mjs   （exit 0 = 全过）

import { EventEmitter } from 'node:events'
import { createCronHost, resolveCronOwner } from '../server/shared/cron-host.mjs'

let checks = 0
let failed = 0
const failures = []
const ok = (cond, label, detail = '') => {
  checks++
  if (!cond) { failed++; failures.push(label); console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 假子进程 ─────────────────────────────────────────────────────────────────
class FakeChild extends EventEmitter {
  constructor(pid) {
    super()
    this.pid = pid
    this.connected = true
    this.exitCode = null
    this.sent = []
    this.signals = []
    this.exitEmitted = false
  }
  send(message) { this.sent.push(message) }
  kill(signal) {
    this.signals.push(signal)
    this.exitCode = 0
    this.connected = false
    this.emitExit(0, signal)
  }
  emitExit(code, signal = null) {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.exitCode = code
    this.connected = false
    this.emit('exit', code, signal)
  }
  /** 模拟子进程 → 宿主的 IPC 消息。 */
  fromChild(message) { this.emit('message', message) }
}

function makeRig(hostOptions = {}) {
  const children = []
  const logs = []
  let pidSeq = 100
  const forkImpl = () => {
    const child = new FakeChild(pidSeq++)
    children.push(child)
    return child
  }
  const host = createCronHost({
    forkImpl,
    log: (...args) => logs.push(args.map(String).join(' ')),
    respawnDelayMs: 5,
    maxRespawnDelayMs: 20,
    killTimeoutMs: 15,
    env: {},
    ...hostOptions,
  })
  return { host, children, logs }
}

console.log('[1] 归属决策（纯函数）')
ok(resolveCronOwner({}, { enabled: true }) === 'child', '默认 child')
ok(resolveCronOwner({ BLUE_LINE_CRON_IN_WEB: '1' }, { enabled: true }) === 'web', 'BLUE_LINE_CRON_IN_WEB=1 回滚 web')
ok(resolveCronOwner({}, { enabled: false }) === 'web', 'cron 关闭时走 web 路径（打 disabled 日志）')
ok(resolveCronOwner({ BLUE_LINE_CRON_IN_WEB: '0' }, { enabled: true }) === 'child', '仅显式 "1" 才回滚')

console.log('[2] 启动 / 幂等 / ready 前消息排队')
{
  const { host, children } = makeRig()
  const st = host.start()
  ok(children.length === 1, 'start 只 fork 一次')
  ok(st.started && !st.ready && st.pid === 100, '启动态：started=true / ready=false / pid', JSON.stringify(st))
  ok(host.start().started && children.length === 1, '重复 start 幂等（不再 fork）')
  const queued = host.requestManualCron('manual', { force: true })
  ok(queued.queued === true && queued.via === 'cron-child', 'ready 前手动 cron 返回排队成功', JSON.stringify(queued))
  ok(children[0].sent.length === 0, 'ready 前不向子进程写消息（先排队）')
  children[0].fromChild({ type: 'ready', pid: 100 })
  const sentTypes = children[0].sent.map((m) => m.type)
  ok(sentTypes.join(',') === 'maintenance,manual-cron', 'ready 后按序补发 maintenance + 排队消息', sentTypes.join(','))
  ok(children[0].sent[1].reason === 'manual', '补发的手动 cron 原样转发', JSON.stringify(children[0].sent[1]))
  ok(host.isReady() && host.status().ready === true, 'ready 状态外显')
  host.killNow()
}

console.log('[3] busy / 维护状态跟踪与转发')
{
  const { host, children } = makeRig()
  host.start()
  children[0].fromChild({ type: 'ready', pid: 100 })
  children[0].fromChild({ type: 'busy', busy: true })
  ok(host.isBusy() === true && host.status().busy === true, '子进程 busy 上报同步到宿主')
  children[0].fromChild({ type: 'busy', busy: false })
  ok(host.isBusy() === false, 'busy=false 回写')
  host.setMaintenance(true)
  ok(host.status().maintenance === true, 'setMaintenance 更新宿主镜像')
  ok(children[0].sent.some((m) => m.type === 'maintenance' && m.on === true), '维护指令下发子进程')
  host.clearPending()
  host.drainPending()
  ok(children[0].sent.some((m) => m.type === 'clear-pending'), 'clearPending 下发')
  ok(children[0].sent.some((m) => m.type === 'drain'), 'drainPending 下发')
  host.killNow()
}

console.log('[4] 崩溃自动重启（指数退避参数可注入）')
{
  const { host, children, logs } = makeRig()
  host.start()
  children[0].fromChild({ type: 'ready', pid: 100 })
  children[0].emitExit(1, null)
  ok(host.status().restarts === 1 && host.status().respawnPending === true, '异常退出后进入重启等待', JSON.stringify(host.status()))
  await sleep(20)
  ok(children.length === 2, '到点后 fork 新子进程（2 个实例）')
  children[1].fromChild({ type: 'ready', pid: 101 })
  ok(host.status().ready === true && host.status().pid === 101, '新子进程接管（pid 更新）')
  ok(logs.some((l) => l.includes('unexpectedly')), '异常退出有可审计日志')
  host.killNow()
}

console.log('[5] stop：shutdown 优先，超时 SIGTERM 兜底')
{
  const { host, children } = makeRig()
  host.start()
  children[0].fromChild({ type: 'ready', pid: 100 })
  const stopped = host.stop()
  ok(stopped === true && host.status().started === false, 'stop 返回已发送并置 started=false')
  ok(children[0].sent.some((m) => m.type === 'shutdown'), '先发 shutdown IPC')
  await sleep(25)
  ok(children[0].signals.includes('SIGTERM'), '子进程未退出时 SIGTERM 兜底', JSON.stringify(children[0].signals))
  ok(host.status().restarts === 0 || children.length === 1, '停止流程不触发重启（仍只有 1 个子进程）')
}

console.log('[6] shutdown 后子进程自行退出：不重启')
{
  const { host, children } = makeRig()
  host.start()
  children[0].fromChild({ type: 'ready', pid: 100 })
  host.stop()
  children[0].emitExit(0, 'SIGTERM')
  await sleep(20)
  ok(children.length === 1, '主动停止后退出不重启')
  ok(host.status().respawnPending === false, '无待重启标记')
}

console.log('[7] killNow：同步 SIGKILL 兜底（孤儿防护）')
{
  const { host, children } = makeRig()
  host.start()
  children[0].fromChild({ type: 'ready', pid: 100 })
  host.killNow()
  ok(children[0].signals.includes('SIGKILL'), 'killNow 直接 SIGKILL')
  ok(host.status().started === false, 'killNow 后 started=false')
}

console.log(failed ? `\nFAILED ${failed} 项` : '\nALL PASS（cron 子进程宿主）')
process.exit(failed ? 1 : 0)
