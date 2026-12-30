// 全站实时事件总线（v2 SSE）。
// 保存当前连接的 EventSource 客户端，并以 text/event-stream 推送增量事件。
// 事件本身很轻：客户端收到后按需重新拉取对应资源，不做全量状态推送。
//
// ── 准入与观测（tech-debt后端半边）──────────────────────
// 原状：全局上限硬编码 50（本文件 L6，违反「旋钮集中在 limits.mjs」）、无每 IP 约束、
// 无任何计数与日志——实测第 51 个并发订阅者吃 429（EventSource 对非 200 是**永久失败
// 不自动重连**，v2 页随后静默停更；前端 - 已补轮询兜底），死客户端只靠心跳写失败
// 回收、槽位被占也不可见。
// 现为**双闸**（并发维度；与 rate.v2Stream 的「握手频率」正交互补，见 limits 注释）：
//   · 全局 v2StreamClients.globalMax（200，原 50 的 4×）；
//   · 每 IP v2StreamClients.perIpMax（24，宽松档——国内 CGNAT 下多用户共出口 IP）。
// 三条回收路径都计数并记日志：心跳写失败 / 背压超限（客户端不读、帧堆积）/ 客户端 close。
// v2StreamStats() 供 /api/health 暴露（死客户端占槽此前完全不可见）。
import { LIMITS } from '../../shared/limits.mjs'
import { clientIp } from '../../shared/metering.mjs'

const cfg = LIMITS.v2StreamClients
const clients = new Set()
const ipCounts = new Map() // ip → 当前并发连接数（关闭即回收；Map 大小 ≤ 连接数）
const stats = {
  accepted: 0,
  rejectedGlobal: 0,
  rejectedPerIp: 0,
  reapedHeartbeat: 0,
  reapedBackpressure: 0,
  closedByClient: 0,
  peakClients: 0,
  lastRejectAt: null,
  lastRejectReason: null,
}

function release(res) {
  if (!clients.delete(res)) return false
  const ip = res.__v2Ip
  const n = (ipCounts.get(ip) ?? 1) - 1
  if (n <= 0) ipCounts.delete(ip)
  else ipCounts.set(ip, n)
  return true
}

// 背压回收（共用）：客户端不读时帧堆在 socket 缓冲——不等 TCP 超时，直接判死回收。
function reapIfStalled(res) {
  if (res.writableLength <= cfg.maxBufferedBytes) return false
  stats.reapedBackpressure++
  console.log(`[v2 stream] reap stalled client (buffered ${res.writableLength}B > ${cfg.maxBufferedBytes}B), clients=${clients.size - 1}`)
  res.destroy?.()
  release(res)
  return true
}

// web、cron 和 worker 共享 SQLite，不共享 clients。只在有人订阅时读取一行版本。
// 内容写者在事务内更新 savedAt；worker 的旁路同步单独推进 workerRevision。
let readRevision = null
export function startRevisionFeed(getDb, intervalMs = 1000) {
  readRevision = () => {
    try {
      const row = getDb().prepare(`SELECT
        (SELECT value FROM state_info WHERE key='savedAt') AS saved,
        (SELECT value FROM state_info WHERE key='workerRevision') AS worker`).get()
      return encodeURIComponent(JSON.stringify([row.saved, row.worker]))
    } catch { return null } // 锁竞争时保留原版本，下轮重试
  }
  const timer = setInterval(() => {
    if (clients.size) v2Publish('state.updated', { mode: 'sync' })
  }, intervalMs)
  timer.unref()
  return () => { clearInterval(timer); readRevision = null }
}

export function recordWorkerRevision(db) {
  db.exec(`INSERT INTO state_info (key,value) VALUES ('workerRevision',hex(randomblob(12)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
}

function deliver(res, frame, revision) {
  if (revision && res.__v2Revision === revision) return
  try {
    res.write((revision ? 'id: ' + revision + '\n' : '') + frame)
    if (revision) res.__v2Revision = revision
    reapIfStalled(res)
  } catch {
    release(res)
  }
}

export function v2Publish(event, payload) {
  if (!clients.size) return
  const revision = event === 'state.updated' ? readRevision?.() : null
  if (!revision && payload?.mode === 'sync') return
  const data = JSON.stringify({ event, ...payload, at: Date.now() })
  const frame = `event: ${event}\ndata: ${data}\n\n`
  for (const res of clients) deliver(res, frame, revision)
}

/** 订阅。返回 { ok:true } | { ok:false, reason:'global'|'perIp' }（调用方据此回 429）。 */
export function v2Subscribe(req, res) {
  const ip = clientIp(req)
  const reason = clients.size >= cfg.globalMax
    ? 'global'
    : (ipCounts.get(ip) ?? 0) >= cfg.perIpMax ? 'perIp' : null
  if (reason) {
    if (reason === 'global') stats.rejectedGlobal++
    else stats.rejectedPerIp++
    stats.lastRejectAt = new Date().toISOString()
    stats.lastRejectReason = reason
    console.log(`[v2 stream] reject ip=${ip} reason=${reason} (clients=${clients.size}/${cfg.globalMax}, ipConns=${ipCounts.get(ip) ?? 0}/${cfg.perIpMax})`)
    return { ok: false, reason }
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write('retry: 5000\n\n')
  res.__v2Ip = ip
  clients.add(res)
  ipCounts.set(ip, (ipCounts.get(ip) ?? 0) + 1)
  stats.accepted++
  if (clients.size > stats.peakClients) stats.peakClients = clients.size

  const revision = readRevision?.()
  if (revision) {
    const previous = req.headers?.['last-event-id']
    if (previous && previous !== revision) {
      deliver(res, 'event: state.updated\ndata: {"event":"state.updated","mode":"catchup"}\n\n', revision)
    } else {
      res.__v2Revision = revision
      res.write('id: ' + revision + '\n\n')
    }
  }

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n')
      reapIfStalled(res)
    } catch {
      stats.reapedHeartbeat++
      console.log(`[v2 stream] reap dead client (heartbeat write failed), clients=${clients.size - 1}`)
      release(res)
    } finally {
      if (!clients.has(res)) clearInterval(heartbeat)
    }
  }, cfg.heartbeatMs)

  res.on('close', () => {
    clearInterval(heartbeat)
    if (release(res)) stats.closedByClient++
  })
  return { ok: true }
}

/** 观测面（/api/health 的 v2Stream 字段）：连接数/峰值/准入与回收计数/上限现值。 */
export function v2StreamStats() {
  return {
    clients: clients.size,
    distinctIps: ipCounts.size,
    peakClients: stats.peakClients,
    accepted: stats.accepted,
    rejected: { global: stats.rejectedGlobal, perIp: stats.rejectedPerIp },
    reaped: { heartbeat: stats.reapedHeartbeat, backpressure: stats.reapedBackpressure, clientClosed: stats.closedByClient },
    limits: { globalMax: cfg.globalMax, perIpMax: cfg.perIpMax, heartbeatMs: cfg.heartbeatMs, maxBufferedBytes: cfg.maxBufferedBytes },
    lastRejectAt: stats.lastRejectAt,
    lastRejectReason: stats.lastRejectReason,
  }
}
