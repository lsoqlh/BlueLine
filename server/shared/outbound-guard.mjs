// 出站熔断器（wedge根治）—— 按 host 维度的连续失败熔断。
// ════════════════════════════════════════════════════════════════════════════
// 背景：重启后 cron 补涨风暴批量抓 news.google.com，某条到 Google/CloudFront 的
// TLS 连接进入 HTTP/2 send 自旋（nghttp2 mem_send 路径），事件循环被永久独占、
// 全端点无响应。在 H2 来源定位前，先给「同一主机连续超时/连接失败」装熔断：
// 连续 N 次 timeout/network ⇒ 开路 10 分钟，期间 fail-fast（不再真打该主机），
// 既止血（不再堆 TLS 会话）又降噪（每请求白烧 15s 超时变即时失败）。
//
// 口径纪律（冻结，勿松勿紧）：
//   · 只数 'timeout' / 'network' —— 主机**不应答/接不上**才算失败信号；
//   · 'http'（拿到响应，哪怕 4xx/5xx）**不计失败也不归零**——主机活着，但一次
//     500 不能证明 TLS/H2 路径健康（半开探测见下）；
//   · 'ok' 任何时候归零闭合；
//   · 开路期满允许 **1 个**半开探测（在途期间其余调用仍 fail-fast）：
//     'ok'/'http'（主机活了）⇒ 闭合归零；'timeout'/'network' ⇒ 再开路 10 分钟。
//
// 纯进程内状态（与 market-cache 同款纪律：单进程单例，重启即清零——熔断本就是
// 运行时事实，不该持久化）。now 可注入（离线单测用），生产默认 Date.now。

import { LIMITS } from './limits.mjs'

/** 开路时 fail-fast 抛出的错误（调用方 catch 后走既有诚实失败路径）。 */
export class CircuitOpenError extends Error {
  constructor(host, retryAfterSec) {
    super(`circuit open for ${host} (retry after ${retryAfterSec}s)`)
    this.name = 'CircuitOpenError'
    this.host = host
    this.retryAfterSec = retryAfterSec
  }
}

// host → { fails, openUntil, probing, touchedAt }。开路/半开状态受保护：容量压力只淘汰
// 闭路项，绝不借清理把正常熔断重置或绕过正在进行的半开探测。
const _hosts = new Map()
let _guardOps = 0
let _lastSweepAt = 0

function sweepHosts(now, force = false) {
  const { registryTtlMs } = LIMITS.outboundBreaker
  if (!force && now - _lastSweepAt < registryTtlMs && _guardOps < 64) return
  _guardOps = 0
  _lastSweepAt = now
  for (const [host, s] of _hosts) {
    if (s.openUntil == null && !s.probing && now - s.touchedAt >= registryTtlMs) _hosts.delete(host)
  }
}

function setHost(host, state, now) {
  const capacity = LIMITS.outboundBreaker.registryMax
  if (!_hosts.has(host) && _hosts.size >= capacity) {
    // 先淘汰最久未触达的闭路项（Map 顺序即 LRU）；开路/半开项一律不淘汰。
    for (const [candidate, s] of _hosts) {
      if (s.openUntil == null && !s.probing) { _hosts.delete(candidate); break }
    }
    // 极端情况下容量全由活跃熔断占据：不为新 host 重置任何既有熔断。
    if (_hosts.size >= capacity) return false
  }
  _hosts.delete(host)
  _hosts.set(host, { ...state, touchedAt: now })
  return true
}

function stateOf(host, now) {
  const s = _hosts.get(host)
  if (!s) return { fails: 0, openUntil: null, probing: false, touchedAt: now }
  // 读命中刷新闭路 LRU；不改变 openUntil/probing/fails 的任何语义。
  if (s.openUntil == null) setHost(host, s, now)
  return _hosts.get(host) ?? s
}

function guardTick(now) {
  _guardOps++
  sweepHosts(now)
}

/**
 * 调用前闸。闭路/半开探测放行；开路（或探测在途）抛 CircuitOpenError（fail-fast）。
 * enabled=false 时直通（熔断器整体关闭，行为等同接线前）。
 */
export function guardBefore(host, { now = Date.now() } = {}) {
  if (!LIMITS.outboundBreaker.enabled) return
  guardTick(now)
  const s = stateOf(host, now)
  if (s.openUntil == null) return // 闭路
  if (now < s.openUntil) {
    throw new CircuitOpenError(host, Math.max(1, Math.ceil((s.openUntil - now) / 1000)))
  }
  // 开路期满 → 半开：只放 1 个探测；探测在途期间其余调用继续 fail-fast
  if (s.probing) throw new CircuitOpenError(host, 1)
  setHost(host, { ...s, probing: true }, now)
}

/**
 * 调用后记账。outcome ∈ 'ok' | 'timeout' | 'network' | 'http'（口径见文件头）。
 */
export function guardAfter(host, outcome, { now = Date.now() } = {}) {
  if (!LIMITS.outboundBreaker.enabled) return
  guardTick(now)
  const { fails: threshold, cooldownMs } = LIMITS.outboundBreaker
  const s = stateOf(host, now)
  if (outcome === 'ok') {
    setHost(host, { fails: 0, openUntil: null, probing: false }, now)
    return
  }
  if (outcome === 'http') {
    // 主机活着：闭路下不动计数；半开探测下视为恢复 ⇒ 闭合归零
    if (s.probing) setHost(host, { fails: 0, openUntil: null, probing: false }, now)
    return
  }
  // 'timeout' / 'network'
  if (s.probing || s.openUntil != null) {
    // 半开探测失败 → 再开路一个冷却期
    setHost(host, { fails: Math.max(s.fails, threshold), openUntil: now + cooldownMs, probing: false }, now)
    return
  }
  s.fails += 1
  if (s.fails >= threshold) {
    setHost(host, { fails: s.fails, openUntil: now + cooldownMs, probing: false }, now)
    console.log(`[outbound-guard] ${host} 连续 ${s.fails} 次 timeout/network ⇒ 开路 ${Math.round(cooldownMs / 60000)} 分钟（fail-fast）`)
  } else {
    setHost(host, s, now)
  }
}

/** 熔断器注册表快照（看门狗 wedge dump / 诊断用）：host → { state, fails, openInSec }。 */
export function guardSnapshot({ now = Date.now() } = {}) {
  const out = {}
  for (const [host, s] of _hosts) {
    out[host] = {
      state: s.openUntil == null ? 'closed' : now < s.openUntil ? 'open' : 'half-open',
      fails: s.fails,
      openInSec: s.openUntil == null ? 0 : Math.max(0, Math.ceil((s.openUntil - now) / 1000)),
      probing: s.probing,
    }
  }
  return out
}

/** 测试/维护用：清空全部 host 状态。 */
export function guardResetAll() {
  _hosts.clear()
  _guardOps = 0
  _lastSweepAt = 0
}

// The caller selects the transport. Public article URLs still require secureFetchWithRedirects.
// Retrieval also distinguishes upstream connection failures from timeouts when choosing retries.
export function guardedNetworkFetch(transport, url, options, timeoutMs, source, connectionCode) {
  const timer = AbortSignal.timeout(timeoutMs)
  const { signal, ...rest } = options ?? {}
  let host = null
  try { host = new URL(url).hostname } catch { /* 非法 URL：transport 原样报错 */ }
  if (host) {
    try {
      guardBefore(host)
    } catch (err) {
      if (err instanceof CircuitOpenError) console.log(`[${source}] circuit open: ${host}（${err.retryAfterSec}s 后恢复）`)
      return Promise.reject(err)
    }
  }
  return transport(url, { ...rest, signal: signal ? AbortSignal.any([signal, timer]) : timer })
    .then((res) => {
      if (host) guardAfter(host, res.ok ? 'ok' : 'http')
      return res
    })
    .catch((err) => {
      if (host) guardAfter(host, err?.name === 'TimeoutError' ? 'timeout' : 'network')
      const timedOut = err?.name === 'TimeoutError'
      const code = timedOut ? null : connectionCode?.(err)
      if (timedOut || code) {
        let logHost = 'unknown-host'
        try { logHost = new URL(url).host } catch { /* keep unknown-host */ }
        if (code) {
          const wrapped = new Error(`connect failure (${code}) to ${logHost}: ${err?.message ?? ''}`)
          wrapped.code = code
          throw wrapped
        }
        console.log(`[${source}] fetch timeout after ${timeoutMs}ms: ${logHost}`)
        throw new Error(`fetch timeout after ${timeoutMs}ms (${logHost})`)
      }
      throw err
    })
}
