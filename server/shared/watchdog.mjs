// 事件循环看门狗（wedge根治）—— 纯旁路监测，对端点行为零改变。
// ════════════════════════════════════════════════════════════════════════════
// 事故背景（一行引用）：重启后 cron 补涨风暴批量抓 news.google.com，某条到
// Google/CloudFront 的 TLS 连接进入 HTTP/2 send 自旋（sample 显示主线程全部样本在
// nghttp2 mem_send 路径），事件循环被永久独占、全端点无响应，必须人工重启。
// 本模块是那类故障的**兜底保险丝**：持续独占 ≈15s+ ⇒ 打取证 dump ⇒ exit(1)，
// 交 launchd KeepAlive（ThrottleInterval=10s）自动拉起——把「永久 wedge」降级为
// 「秒级断窗 + 留下现场」。
//
// 判定（冻结口径）：perf_hooks.monitorEventLoopDelay 采集，每 5s 检查窗口 p99；
// p99 > WATCHDOG_LAG_MS（默认 8s）**连续** WATCHDOG_WINDOWS（默认 3）个窗口才判 wedge
// （单尖峰是合法重活，不判）。启动宽限 WATCHDOG_GRACE_MS（默认 120s，冷启动有合法
// 重活：state 构建、regime 预热）内不判。
//
// wedge 时的取证 dump（下次定位 H2 来源的关键）：process.getActiveResourcesInfo()
// （能暴露活跃的 Http2Session/TLSSocket）+ outbound-guard 熔断器注册表快照。
//
// 可测试性：判定核 createWedgeJudge 是纯函数（喂 p99 序列 → 是否触发）；
// startWatchdog 的 now/exit/logger/dump/snapshot 全部可注入，exit 默认值才是
// process.exit——离线单测不真 exit、不真等窗口。

import { monitorEventLoopDelay } from 'node:perf_hooks'
import { LIMITS } from './limits.mjs'
import { guardSnapshot } from './outbound-guard.mjs'

/**
 * wedge 判定核（纯函数工厂）：返回 judge(p99Ms) → boolean。
 * 连续 windows 个窗口 p99 > lagMs ⇒ true（触发）；任何不超阈的窗口把连续计数归零。
 */
export function createWedgeJudge({ lagMs = LIMITS.watchdog.lagMs, windows = LIMITS.watchdog.windows } = {}) {
  let streak = 0
  return (p99Ms) => {
    if (!Number.isFinite(p99Ms)) return false
    streak = p99Ms > lagMs ? streak + 1 : 0
    return streak >= windows
  }
}

/**
 * 识别系统休眠／进程整体挂起造成的时钟不连续。
 *
 * 只看 p99 无法区分「主线程自旋」与「电脑睡了 15 分钟」：后者醒来后也会留下
 * 一个超大延迟窗口。这里只豁免 ≥60s 且进程 CPU 占比 <10% 的长窗口；真实 H2
 * 自旋会消耗 CPU，仍由原有三窗判据触发。短暂低 CPU 阻塞不在豁免范围内。
 */
export function isLikelySystemSuspend({ wallMs = 0, cpuMs = 0, intervalMs = 5_000 } = {}) {
  const longGapMs = Math.max(60_000, intervalMs * 6)
  return Number.isFinite(wallMs) && wallMs >= longGapMs
    && Number.isFinite(cpuMs) && cpuMs >= 0 && cpuMs / wallMs < 0.1
}

/**
 * 启动看门狗（server.listen 成功后由 index.mjs 调用一次）。
 * @returns 句柄 { stop, check }（check 供测试直接喂样本，不必等真实 5s 窗口）；
 *          enabled=false 时打一行日志并返回 null。
 */
export function startWatchdog({
  enabled = LIMITS.watchdog.enabled,
  intervalMs = 5_000,
  graceMs = LIMITS.watchdog.graceMs,
  lagMs = LIMITS.watchdog.lagMs,
  windows = LIMITS.watchdog.windows,
  slowLogMs = LIMITS.watchdog.slowLogMs,
  judge = createWedgeJudge({ lagMs, windows }),
  now = () => Date.now(),
  cpuUsage = () => process.cpuUsage(),
  exit = (code) => process.exit(code),
  logger = console,
  dumpResources = () => process.getActiveResourcesInfo(),
  snapshot = () => guardSnapshot(),
} = {}) {
  if (!enabled) {
    logger.log('[watchdog] disabled（WATCHDOG_ENABLED=0）——事件循环独占将不再有兜底保险丝')
    return null
  }
  const startedAt = now()
  // 把每个窗口的延迟样本留下来，经 /api/live /api/health 外显。
  // 这样「API 慢」能区分「handler 内 build 慢」（Server-Timing）与「请求在等事件循环」
  // （本 stats 与 `[watchdog] slow window` 日志）——生产尾延迟定位不再靠猜。
  const stats = {
    enabled: true,
    intervalMs,
    graceMs,
    lagMs,
    windows,
    slowLogMs,
    samples: 0,
    lastP99Ms: null,
    lastMaxMs: null,
    lastAt: null,
    worstP99Ms: 0,
    worstMaxMs: 0,
    slowWindows: 0,
  }
  const record = (p99Ms, maxMs) => {
    stats.samples += 1
    stats.lastP99Ms = Math.round(p99Ms)
    stats.lastMaxMs = Math.round(maxMs)
    stats.lastAt = new Date(now()).toISOString()
    if (p99Ms > stats.worstP99Ms) stats.worstP99Ms = Math.round(p99Ms)
    if (maxMs > stats.worstMaxMs) stats.worstMaxMs = Math.round(maxMs)
    if (p99Ms > slowLogMs) stats.slowWindows += 1
  }

  /** 单个窗口检查（interval tick 与测试共用）：宽限期内不判；触发则 dump + exit(1)。 */
  const check = (p99Ms, clock = null, maxMs = p99Ms) => {
    record(p99Ms, maxMs)
    if (now() - startedAt < graceMs) return false // 启动宽限：冷启动重活不判
    if (p99Ms > slowLogMs) {
      logger.log(`[watchdog] slow window p99=${Math.round(p99Ms)}ms max=${Math.round(maxMs)}ms（阈值 ${slowLogMs}ms；非 wedge，不 exit）`)
    }
    if (clock && isLikelySystemSuspend({ ...clock, intervalMs })) {
      judge(0) // 时钟不连续窗口不得保留此前的连续超阈计数。
      logger.log(`[watchdog] clock discontinuity（wall=${Math.round(clock.wallMs)}ms / cpu=${Math.round(clock.cpuMs)}ms）——按系统休眠或进程挂起处理，重置延迟窗口`)
      return false
    }
    if (!judge(p99Ms)) return false
    const lagNote = `p99=${Math.round(p99Ms)}ms 连续 ${windows} 个窗口（阈值 ${lagMs}ms）`
    logger.error(`[watchdog] event loop wedged（${lagNote}）——持续独占判定成立，dump 现场后 exit(1) 交 launchd 重启`)
    try { logger.error('[watchdog] active resources:', dumpResources()) } catch { /* dump 失败不挡 exit */ }
    try { logger.error('[watchdog] breaker snapshot:', snapshot()) } catch { /* 同上 */ }
    exit(1)
    return true
  }

  const hist = monitorEventLoopDelay()
  hist.enable()
  let previousWallMs = now()
  let previousCpu = cpuUsage()
  const timer = setInterval(() => {
    const wallNow = now()
    const cpuNow = cpuUsage()
    const wallMs = Math.max(0, wallNow - previousWallMs)
    const cpuMs = Math.max(0, ((cpuNow.user - previousCpu.user) + (cpuNow.system - previousCpu.system)) / 1000)
    previousWallMs = wallNow
    previousCpu = cpuNow
    const p99 = hist.percentile(99) / 1e6 // ns → ms
    const max = hist.max / 1e6
    hist.reset()
    check(p99, { wallMs, cpuMs }, max)
  }, intervalMs)
  timer.unref?.() // 看门狗不该成为进程唯一存活理由

  logger.log(`[watchdog] armed（窗口 ${intervalMs / 1000}s / 阈值 p99>${lagMs}ms × ${windows} 窗 / 宽限 ${Math.round(graceMs / 1000)}s / 慢窗日志 >${slowLogMs}ms / 长时低 CPU 时钟不连续豁免）`)
  return { stop: () => { clearInterval(timer); hist.disable() }, check, stats: () => ({ ...stats }) }
}
