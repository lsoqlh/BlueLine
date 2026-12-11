// 写面遥测（依据计划书）
//
// 目的：回答一个此前**不可观测**的问题——「最近实际发出的写请求体到底多大」。
//   旧口径只有 db-doctor 的静态上界估算（payload-write-estimate：全量 merge 负载最坏情况
//   ≈16MB），它随数据单调增长，但**浏览器真实写包**自增量持久化后通常在 KB 级——两者
// 口径不同，不能互相替代（计划 「413 日志 0 是『无记录』而非绝对证明」）。
//   本模块在 HTTP 边界记录 POST/PUT/PATCH 的**实际读取字节**，经 `/api/health.writeTelemetry`
//   暴露，供 db-doctor 的 payload-write-actual 读数。
//
// 硬约束（有界性 / 隐私 / 不改写面语义）：
//   · **纯内存、零 I/O**：不落库、不写文件、不引入第三方依赖；重启清零（快照文件由后续
// 单独立项，本次不做）。进程退出不 flush——如实回 UNAVAILABLE，不假绿。
//   · **有界内存**：
//       ① 分位样本 = **定长环形缓冲**（默认 512 条），内存 O(window)，与请求总量无关。
//          分位 = 窗口内**排序后最近秩（nearest-rank）**：p50/p95/p99/max 均为「最近
//          window 次写请求」口径，快照里显式给 `samples`/`window`，消费方不得当成全时段分位。
//       ② 累计计数器（count/over1mb/over16mb/overLimit）= O(1) 整数，不随样本增长。
//       ③ 路由聚合表上限 MAX_ROUTES=64，超出的新路由归入 '(other)' 桶（防异常/恶意路径撑爆内存）；
//          >1MB 日志节流表同样以路由为键、复用同一上限。
//   · **不记 body 内容、不记 token、不记 query**：只记「路由路径（剥掉 query）+ 字节数 + 时刻」。
//   · **绝不改变请求处理语义**：record 内部全程 try/catch；调用方（index.mjs readBody）再包一层。
//     413 也记录（overLimit 计数 + 字节数），因为「离上限多近」正是本遥测要回答的问题。
//
// 计划的差异（本次按收窄，留档以免误读）：
//   · 本次只做落地在该模块的最小面：record/snapshot/reset + 窗口分位 + 路由聚合；
// 快照文件、`legacyMergeCount`/`busyErrors` 等字段待 / 单再补，**当前不出现**（不写假字段）。
//   · `stateSize` 不复制进本模块：`/api/health.stateSize` 已有真源（index.mjs stateSizeSample），
//     db-doctor payload-read 直接读它。

/** 默认窗口大小：只影响「最近 N 次」分位口径，不增加内存（环形缓冲定长）。 */
const DEFAULT_WINDOW = 512
/** 路由聚合表上限（内存有界的关键之一）。 */
const MAX_ROUTES = 64
/** 同一路由的 >1MB 日志最小间隔（避免刷屏）。 */
const LOG_THROTTLE_MS = 60_000
/** 单条路由键最大长度（防御异常 URL）。 */
const ROUTE_MAX_LEN = 200
const OTHER_ROUTE = '(other)'
const OVER_1MB_BYTES = 1024 * 1024
const OVER_16MB_BYTES = 16 * 1024 * 1024

/** 只统计有请求体的写方法（GET/HEAD/DELETE/OPTIONS 不记）。 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH'])

/** 字节数归一：非法/负数 → 0，小数取整，超安全整数截断（防御性，不抛错）。 */
function normalizeBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(Math.round(n), Number.MAX_SAFE_INTEGER)
}

/** 路由键归一：剥 query/fragment，截断长度；空值给 '(unknown)'（不抛错）。 */
export function normalizeRoute(route) {
  const s = String(route ?? '').split('?')[0].split('#')[0].trim()
  return (s || '(unknown)').slice(0, ROUTE_MAX_LEN)
}

/** 是否统计该方法（导出供单测与接线共用同一判据，避免两处漂移）。 */
export function isWriteMethod(method) {
  return WRITE_METHODS.has(String(method ?? '').toUpperCase())
}

/**
 * 从 `{method,url}` 形状取遥测路由键：非 POST/PUT/PATCH 返回 null（不记录）。
 * 纯函数、无副作用，便于单测；不读 headers/body（**不碰 token**）。
 */
export function routeKeyOf(req) {
  if (!req || !isWriteMethod(req.method)) return null
  return normalizeRoute(req.url)
}

/** 窗口内最近秩分位（sorted 升序、非空）：rank=ceil(p/100*n)，1-based，夹到 [1,n]。 */
function nearestRank(sorted, p) {
  const n = sorted.length
  if (!n) return null
  const rank = Math.ceil((p / 100) * n)
  return sorted[Math.min(n, Math.max(1, rank)) - 1]
}

/**
 * 写面遥测实例。默认进程内单例见文件尾部导出；单测用 `createWriteTelemetry()`
 * 造隔离实例（可注入 window/now/log，测试不依赖真实时钟与 console）。
 */
export class WriteTelemetry {
  constructor({ window = DEFAULT_WINDOW, now = () => Date.now(), log = (line) => console.warn(line) } = {}) {
    this.window = Math.max(1, Math.floor(Number(window) || DEFAULT_WINDOW))
    this._now = typeof now === 'function' ? now : () => Date.now()
    this._log = typeof log === 'function' ? log : () => {}
    this.reset()
  }

  /** 清空全部状态（测试用；进程内生产路径**不调用**——重启即清零是如实语义）。 */
  reset() {
    this._samples = new Float64Array(this.window) // 定长环形缓冲
    this._cursor = 0
    this._sampleCount = 0
    this._count = 0
    this._over1mbCount = 0
    this._over16mbCount = 0
    this._overLimitCount = 0
    this._lastBytes = null
    this._lastAt = null
    this._routes = new Map() // route → { count, lastBytes, lastAt, max }；<= MAX_ROUTES
    this._other = { count: 0, lastBytes: null, lastAt: null, max: null } // 溢出桶
    this._lastLogAt = new Map() // route → ms（节流表；<= MAX_ROUTES）
    return this
  }

  /** 取/建路由槽：超过 MAX_ROUTES 后新路由并入 '(other)'（内存有界）。 */
  _routeSlot(route, { create = false } = {}) {
    const existing = this._routes.get(route)
    if (existing) return existing
    if (!create) return null
    if (this._routes.size < MAX_ROUTES) {
      const slot = { count: 0, lastBytes: null, lastAt: null, max: null }
      this._routes.set(route, slot)
      return slot
    }
    return this._other
  }

  /**
   * 记录一次写请求体字节。
   * @param {string} route 路由路径（已剥 query；调用方可用 routeKeyOf 取）
   * @param {number} bytes 实际请求体字节数（0 也记——「空写」同样是事实）
   * @param {{overLimit?: boolean}} [opts] overLimit=true 表示该次因超过放行线被 413
   * @returns {{route: string, bytes: number, logged: boolean}} 记录结果（logged=是否打了 >1MB 日志）
   */
  record(route, bytes, { overLimit = false } = {}) {
    try {
      const size = normalizeBytes(bytes)
      const key = normalizeRoute(route)
      const atMs = this._now()
      const atIso = new Date(atMs).toISOString()

      // ① 环形缓冲（覆盖最旧样本；累计计数不受影响）
      this._samples[this._cursor] = size
      this._cursor = (this._cursor + 1) % this.window
      if (this._sampleCount < this.window) this._sampleCount++

      // ② O(1) 累计计数
      this._count++
      this._lastBytes = size
      this._lastAt = atIso
      if (size > OVER_1MB_BYTES) this._over1mbCount++
      if (size > OVER_16MB_BYTES) this._over16mbCount++
      if (overLimit) this._overLimitCount++

      // ③ 路由聚合（有界）
      const slot = this._routeSlot(key, { create: true })
      slot.count++
      slot.lastBytes = size
      slot.lastAt = atIso
      if (slot.max == null || size > slot.max) slot.max = size

      // ④ >1MB 单行日志：同路由 60s 一条（不同路由各自独立；节流表有界）
      let logged = false
      if (size > OVER_1MB_BYTES) {
        const throttleKey = this._routes.has(key) ? key : OTHER_ROUTE
        const lastAt = this._lastLogAt.get(throttleKey) ?? 0
        if (atMs - lastAt >= LOG_THROTTLE_MS) {
          this._lastLogAt.set(throttleKey, atMs)
          logged = true
          try {
            this._log(`[write-telemetry] route=${key} bytes=${size}${overLimit ? ' overLimit=1' : ''}`)
          } catch { /* 日志失败绝不影响写路径 */ }
        }
      }
      return { route: key, bytes: size, logged }
    } catch {
      // 遥测是旁路：任何异常都吞掉并返回空结果（调用方另有兜底）
      return { route: '(error)', bytes: 0, logged: false }
    }
  }

  /**
   * 便捷入口：从 `{method,url}` 取路由并按方法过滤（非 POST/PUT/PATCH 直接忽略）。
   * 返回 null 表示「未记录（非写方法）」。
   */
  recordRequest(req, bytes, opts) {
    const route = routeKeyOf(req)
    if (route == null) return null
    return this.record(route, bytes, opts)
  }

  /**
   * 只读快照（`/api/health.writeTelemetry` 的载荷本体）。
   * 字段口径：
   *   · count = 进程内累计采样数（含 0 字节）；samples = 当前窗口样本数（<= window）。
   *   · p50/p95/p99/max = **窗口内**最近秩分位（不是全时段分位；样本不足时如实为 null）。
   *   · over1mbCount/over16mbCount = 累计「字节数严格大于」阈值次数（=1MiB 不算超）;
   *     overLimitCount = 累计 413（按放行线 maxBodyBytes 判，记录时由调用方置位）。
   *   · byRoute = 按 count 降序的前 10 条（`route` 已剥 query；路由数上限 MAX_ROUTES，溢出见 '(other)'）。
   */
  snapshot() {
    const n = this._sampleCount
    let sorted = []
    if (n > 0) {
      sorted = Array.from(this._samples.slice(0, n)).sort((a, b) => a - b)
    }
    const byRoute = [...this._routes.entries()]
      .map(([route, s]) => ({ route, ...s }))
      .sort((a, b) => b.count - a.count || (b.max ?? 0) - (a.max ?? 0))
      .slice(0, 10)
    const other = this._other.count > 0 ? { route: OTHER_ROUTE, ...this._other } : null
    return {
      unit: 'bytes',
      window: this.window,
      samples: n,
      count: this._count,
      p50: nearestRank(sorted, 50),
      p95: nearestRank(sorted, 95),
      p99: nearestRank(sorted, 99),
      max: n ? sorted[n - 1] : null,
      lastBytes: this._lastBytes,
      lastAt: this._lastAt,
      over1mbCount: this._over1mbCount,
      over16mbCount: this._over16mbCount,
      overLimitCount: this._overLimitCount,
      routesRetained: this._routes.size + (other ? 1 : 0),
      byRoute: other ? [...byRoute, other] : byRoute,
    }
  }
}

/** 造隔离实例（单测用；生产用下方进程内单例）。 */
export function createWriteTelemetry(opts) {
  return new WriteTelemetry(opts)
}

// ── 进程内单例（唯一生产写入点 = server/index.mjs 的 readBody）────────────────
const singleton = new WriteTelemetry()

/** 记录一次写请求体字节（单例）。 */
export const record = (route, bytes, opts) => singleton.record(route, bytes, opts)
/** 便捷入口：按 `{method,url}` 过滤/取路由后记录（单例）。 */
export const recordRequest = (req, bytes, opts) => singleton.recordRequest(req, bytes, opts)
/** 只读快照（单例）——`/api/health.writeTelemetry` 直接用它。 */
export const snapshot = () => singleton.snapshot()
/** 清空单例（**仅测试**；生产不清零）。 */
export const reset = () => singleton.reset()
/** 计划的命名别名，便于按计划书检索（与 snapshot/record 同一实现）。 */
export const writeTelemetryHealth = snapshot
export const recordWrite = record
