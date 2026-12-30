/**
 * 管理员令牌（公网部署时服务器要求 x-admin-token 才能调用写操作/LLM 端点）。
 * 令牌保存在 localStorage，仅你自己的浏览器持有；本地开发服务器不设 ADMIN_TOKEN 时无需填写。 */

const KEY = 'blueline.admin'

export function getAdminToken(): string {
  try {
    return localStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

/** 登录态变化时广播，让任意组件通过 useAuth 响应式更新（跨标签页也由 storage 事件覆盖）。 */
export function emitAuthChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent('blueline:auth-changed'))
  } catch { /* ignore */ }
}

export function setAdminToken(token: string): void {
  try {
    if (token.trim()) localStorage.setItem(KEY, token.trim())
    else localStorage.removeItem(KEY)
  } catch { /* ignore */ }
  emitAuthChanged()
}

/** POST JSON 时携带管理员令牌头。 */
export function adminHeaders(): Record<string, string> {
  const t = getAdminToken()
  return t ? { 'x-admin-token': t } : {}
}

/** 只有服务器明确拒绝受理的锁冲突可以重试，版本冲突和未确认的响应不能重发。 */
export function isTaskBusy(status: number, code: unknown): boolean {
  return status === 409 && (code === 'JOB_BUSY' || code === 'TASK_ALREADY_RUNNING' || code === 'DB_BUSY')
}

/** HTTP 错误分类结果（契约核对 Top⑤：401/413 从「各处 return null」收敛到公共分支）。 */
export interface HttpErrorInfo {
  status: number
  /** 面向用户的一句话（含状态码，可直接进活动日志/提示） */
  message: string
  /** 重试是否有意义：网络/429/5xx 可自动重试；401/413 需人工处理后才有意义 */
  retryable: boolean
}

/**
 * HTTP 状态码 → 统一错误分类（契约 Top⑤，立即项）。
 * - 401：管理员令牌无效/缺失——**不清除本地 token**（用户可能只是没填，清掉等于让他重填；
 * 由「账号」弹窗自行处理），只给提示。
 * - 413：请求体超过服务器上限（增量持久化下的本地同步数据量过大）。
 * - 429/5xx：可自动重试；其余 4xx：需人工处理。
 * 成功路径（200/204）不经此处，行为不变。 */
export function classifyHttpError(status: number): HttpErrorInfo {
  if (status === 401) {
    return { status, message: '管理员令牌无效或缺失（HTTP 401）——请在「账号」里重新填写令牌', retryable: false }
  }
  if (status === 413) {
    return { status, message: '请求体过大（HTTP 413）——检查本地同步数据量', retryable: false }
  }
  if (status === 429 || status >= 500) {
    return { status, message: `服务器暂时不可用（HTTP ${status}）`, retryable: true }
  }
  return { status, message: `HTTP ${status}`, retryable: false }
}

// ─── 启动期 `/api/*` 并发闸（性能实施） ──────────────────────────────
// 为什么需要：浏览器对同一 origin 的 **HTTP/1.1 连接上限 = 6**；单线程后端在启动期可能整段
// 阻塞（实测 91 字节的 `/api/live` 0.12~18s、1,152 字节的 `/api/index/quotes` TTFB 14,766ms）。
// 启动期那批 `/api/*` 一旦占满 6 条连接，**懒路由 chunk 只能排在队里等 socket**——实测
// 1,091 字节的 `MacroPage` chunk 排队 5,831ms / 14,748ms（服务端 TTFB 1~2ms、传输 88~170ms），
// 于是「点导航 URL 变了、正文还是上一页」。真因与逐条读数
// `` 与本次说明
// ``。
//
// 做法（最小面）：**只在启动窗口内**，把本站 `/api/*` 的 fetch 并发压到
// `STARTUP_API_MAX_CONCURRENCY`（=2）⇒ 无论后端卡多久，永远有 **4 条**连接留给静态
// chunk / 字体 / 图片。请求一个都不少、接口契约一字不改，只是排队（FIFO）。
//
// 三条边界（都是「宁可不管，也不能管坏」）：
// ① **只gate 启动窗口**：窗口关闭（水合完成 / 上限 12s / 非 App 入口）后完全直通，
// 后续交互式取数（个股页、五层归因等几十笔并发）一律不受影响；
// ② **h2/h3 直通**：生产 Caddy 走 HTTP/2（多路复用没有 6 连接上限），这条闸对 h2 无益
// ⇒ 协商到 h2/h3 时整条闸自动失效，只在 HTTP/1.1 下生效；
// ③ **不吞错、不改语义**：只搬「什么时候发出」，响应/异常/AbortSignal/请求体全部原样穿透。
//
// 一行回退：删掉 `src/modules/present/store/newsStore.tsx` 里的 `installStartupApiGate` 调用即可
// （`endStartupApiGate` 随之变成空操作），无需改回任何调用点。

/** 启动窗口内 `/api/*` 的最大并发（6 条连接里最多占 2 ⇒ 至少 4 条留给静态资源）。 */
export const STARTUP_API_MAX_CONCURRENCY = 2
/** 启动「」窗口：从装闸起算，超过就不再**收新**请求进闸。 */
const STARTUP_BURST_WINDOW_MS = 1_200
/** 硬兜底：任何路径（水合失败/异常/直达非 App 页）都不会让队里的请求等超过这么久。 */
const STARTUP_API_GATE_MAX_MS = 12_000
/** 拿到响应头后，等调用方把 body 读完的最长时间；超时即释放槽位（防死等把闸堵死）。 */
const BODY_SETTLE_FALLBACK_MS = 15_000
/**
 * 运行期开关（运维/排障逃生口，也是 A/B 量测口径）：
 * `localStorage.setItem('blueline.startupApiGate', 'off')` ⇒ 下次加载不装闸，等价于回退；
 * 删掉该键（或设成任何其它值）恢复。**只对下一次页面加载生效**，不需要重新发版。 */
const KILL_SWITCH_KEY = 'blueline.startupApiGate'

type GateWaiter = { resolve: (release: () => void) => void; reject: (err: unknown) => void; cleanup: () => void }

let gateInstalled = false
let gateActive = false
let gateInflight = 0
let gateWaiters: GateWaiter[] = []
const gateStats = { gated: 0, bypassed: 0, maxInflight: 0, queuedEver: 0 }

const noop = (): void => {}

function abortError(): Error {
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

/** 槽位令牌：**幂等**释放（body 读完 / 读失败 / 超时兜底 三条路径可能都想释放）。 */
function takeToken(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    gateInflight = Math.max(0, gateInflight - 1)
    pumpGate()
  }
}

/** FIFO 发牌：闸关闭时不发牌（调用方拿到 noop，保证 acquire/release 对称）。 */
function pumpGate(): void {
  // 注意：条件里**没有** `gateActive`——软放闸后队里的请求仍要按上限排空（见 softCloseGate）。
  // 新请求只有在 `gateActive` 时才会入队，所以这里排空的一定是「内」的请求。
  while (gateInflight < STARTUP_API_MAX_CONCURRENCY && gateWaiters.length) {
    const w = gateWaiters.shift() as GateWaiter
    w.cleanup()
    gateInflight += 1
    if (gateInflight > gateStats.maxInflight) gateStats.maxInflight = gateInflight
    w.resolve(takeToken())
  }
}

function acquireSlot(signal?: AbortSignal | null): Promise<() => void> {
  if (!gateActive) return Promise.resolve(noop)
  if (signal?.aborted) return Promise.reject(abortError())
  if (gateInflight < STARTUP_API_MAX_CONCURRENCY) {
    gateInflight += 1
    if (gateInflight > gateStats.maxInflight) gateStats.maxInflight = gateInflight
    return Promise.resolve(takeToken())
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: GateWaiter = { resolve, reject, cleanup: noop }
    if (signal) {
      const onAbort = () => {
        const i = gateWaiters.indexOf(waiter)
        if (i >= 0) gateWaiters.splice(i, 1)
        waiter.cleanup()
        reject(abortError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    gateWaiters.push(waiter)
    gateStats.queuedEver = Math.max(gateStats.queuedEver, gateWaiters.length)
  })
}

/**
 * 槽位要占**到 body 读完**为止，不能只看响应头：浏览器在响应头到达时就 resolve `fetch`，
 * 而 socket 要到 body 收完才归还（`/api/state` 实测 2.7MB gzip）。所以这里包一层 body 读取
 * 方法，读毕即释放；另设 `BODY_SETTLE_FALLBACK_MS` 兜底（调用方不读 body 时不会把闸堵死）。 */
function holdSlotUntilBodySettled(res: Response, release: () => void): void {
  if (res.body == null) {
    // 204/304 等无 body 的响应：socket 此刻已归还，立刻释放。
    release()
    return
  }
  let settled = false
  // `timer` 用属性持有而不是 `let` 变量：`settle` 可能被同步调用（理论上的非 Promise body
  // 读取方法），属性写法没有 TDZ 风险，且不触发 prefer-const。
  const timerRef: { id?: ReturnType<typeof setTimeout> } = {}
  const settle = (): void => {
    if (settled) return
    settled = true
    if (timerRef.id !== undefined) clearTimeout(timerRef.id)
    release()
  }
  const methods = ['json', 'text', 'arrayBuffer', 'blob', 'formData'] as const
  for (const method of methods) {
    const own = (res as unknown as Record<string, unknown>)[method]
    if (typeof own !== 'function') continue
    Object.defineProperty(res, method, {
      configurable: true,
      writable: true,
      value: function patched(this: Response, ...args: unknown[]) {
        const out = (own as (...a: unknown[]) => unknown).apply(this, args)
        if (out && typeof (out as Promise<unknown>).then === 'function') {
          Promise.resolve(out).then(settle, settle)
        } else {
          settle()
        }
        return out
      },
    })
  }
  timerRef.id = setTimeout(settle, BODY_SETTLE_FALLBACK_MS)
}

/** 只认「同源 + 路径以 /api/ 开头」的 fetch；其余（跨域、静态、`<img>`、EventSource）一律不动。 */
function apiUrlOf(input: RequestInfo | URL): string | null {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, window.location.href)
    if (url.origin !== window.location.origin) return null
    return url.pathname.startsWith('/api/') ? url.href : null
  } catch {
    return null
  }
}

/** 协商协议：h2/h3 没有 6 连接上限 ⇒ 这条闸没有意义，直接不生效。 */
function negotiatedMultiplexed(): boolean {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    const proto = nav?.nextHopProtocol ?? ''
    return proto === 'h2' || proto === 'h3' || proto.startsWith('h3-')
  } catch {
    return false
  }
}

/**
 * 软放闸（默认）：**不再收新请求**，但队里那批继续按 ≤2 排空。
 * ★ 为什么必须「排空」而不是「一次性全放」：一次性全放会让启动的 5~6 笔同时在途
 * ⇒ 连接池立刻又被占满，闸等于白装（这一点是实测踩到的：`/terminal/hk` 首屏从 1.1s 退化到
 * 5.5s，而点击导航的 chunk 保护仍在——只有软放闸能同时满足两头）。 */
function softCloseGate(): void {
  gateActive = false
  pumpGate()
}

/** 硬放闸（仅兜底用）：清空队列、立即放行所有排队请求。 */
function hardCloseGate(): void {
  const pending = gateWaiters
  gateWaiters = []
  gateActive = false
  gateInflight = 0
  for (const w of pending) {
    w.cleanup()
    w.resolve(noop)
  }
}

/**
 * 装上启动期闸。**只应调用一次**（`newsStore` 模块求值期调用，早于任何组件 effect 的取数）；
 * 重复调用幂等。测试/调试如需提前放闸，调 `endStartupApiGate`。 */
export function installStartupApiGate(): void {
  if (gateInstalled || typeof window === 'undefined' || typeof window.fetch !== 'function') return
  gateInstalled = true
  const native = window.fetch
  let killed = false
  try {
    killed = localStorage.getItem(KILL_SWITCH_KEY) === 'off'
  } catch { /* 隐私模式：按未关闭处理 */ }
  if (killed || negotiatedMultiplexed()) {
    const reason = killed ? 'killed' : 'multiplexed'
    // h2/h3 或运行期开关关闭：整条闸不生效（见上「边界 ②」与 KILL_SWITCH_KEY）。
    window.__bluelineStartupGate = () => ({ active: false, reason, ...gateStats, limit: STARTUP_API_MAX_CONCURRENCY })
    return
  }
  gateActive = true
  window.fetch = function gatedFetch(this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const apiUrl = apiUrlOf(input)
    // （终端视图化暴露）：启动闸不应把**页面唯一内容请求**排在
    // 健康/存活探针后面——`/terminal/hk` 在 1280 实测被 gate 卡住 15s，两个 slot
    // 被未读 body 的 health/live 占着，`/api/view/lite` 一直 queued，页面停在三段骨架。
    // 视图端点、health、live 一律直通；只闸 `/api/state` 等重载荷/可延后请求。
    if (apiUrl) {
      try {
        const p = new URL(apiUrl).pathname
        if (p.startsWith('/api/view/') || p === '/api/health' || p === '/api/live') {
          gateStats.bypassed += 1
          return native.call(window, input, init)
        }
      } catch { /* URL 已由 apiUrlOf 解析成功，理论上不会走到这里 */ }
    }
    if (!apiUrl || !gateActive) {
      if (apiUrl) gateStats.bypassed += 1
      return native.call(window, input, init)
    }
    const signal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null)
    return acquireSlot(signal).then((release) => {
      if (signal?.aborted) {
        release()
        return Promise.reject(abortError())
      }
      gateStats.gated += 1
      return native.call(window, input, init).then(
        (res) => {
          holdSlotUntilBodySettled(res, release)
          return res
        },
        (err: unknown) => {
          release()
          throw err
        },
      )
    })
  } as typeof window.fetch
  // 窗口到点即「不再收新请求」；12s 硬兜底清空队列。
  // 水合完成（`endStartupApiGate`）也是一次软放闸——正常情况下它比定时器更早发生。
  setTimeout(softCloseGate, STARTUP_BURST_WINDOW_MS)
  setTimeout(hardCloseGate, STARTUP_API_GATE_MAX_MS)
  // 只读自检快照（机检脚本 `scripts/check-startup-gate.mjs` 读它做交叉校验；不参与业务逻辑）。
  window.__bluelineStartupGate = () => ({
    active: gateActive,
    reason: gateActive ? 'http1.1' : gateWaiters.length ? 'draining' : 'closed',
    limit: STARTUP_API_MAX_CONCURRENCY,
    ...gateStats,
  })
}

/**
 * 停止收新请求（水合完成 / 非 App 入口时调用）。
 * 语义：**此后新发出的 `/api/*` 完全直通**（页面自己的面板取数不再排队），
 * 已经排队的那一批启动请求仍按 ≤2 排空（保住「任意时刻至少 4 条连接空闲」）。 */
export function endStartupApiGate(): void {
  if (gateActive) softCloseGate()
}

declare global {
  interface Window {
    /** 启动期 `/api/*` 并发闸的只读自检快照（见 `installStartupApiGate`）。 */
    __bluelineStartupGate?: () => {
      active: boolean
      reason: string
      limit: number
      gated: number
      bypassed: number
      maxInflight: number
      queuedEver: number
    }
  }
}

export async function verifyAdminToken(token: string): Promise<boolean> {
  const t = token.trim()
  if (!t) return false
  const res = await fetch('/api/admin/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: t }),
  })
  const out = await res.json().catch(() => null)
  return Boolean(res.ok && out?.ok)
}

// llmCap 覆盖已删除——手动任务恒不受 LLM 日预算门控（请求体不再
// 携带 llmCap，服务端缺省 false 与旧默认行为等价；服务端 llmCap 分支保留备未来复用）。
// （mediastack 的 msMode 覆盖随退订删除。）

// ─── 账号设置 / 到期提醒 / 周报────────────────
//
// 安全口径：**明文凭证永不落任何 storage**（localStorage/sessionStorage 都不写）。
// 浏览器持久登录态仍是 src/modules/present/lib/auth.ts 的 SHA-256 哈希；读端点（账号设置/到期提醒/周报）
// 一律用哈希。只有 PUT /api/account（改邮箱/偏好）需要明文，且只存在于 AccountModal 的
// 组件 state（本次创建/解锁的那一次），页面刷新后回到"解锁设置"输入框。
export interface AccountPrefs {
  dueReminders: boolean
  weeklyDigest: boolean
}

export interface AccountSettings {
  accountHash: string
  email: string | null
  prefs: AccountPrefs
  /** 关注专题 id 的服务端副本（补闭环；服务端上限 200 个）。 */
  follows: string[]
  hasEmail: boolean
  exists: boolean
  updatedAt: string | null
}

export interface ReminderItem {
  storyId: string
  title: string
  date: string
  daysLeft: number
  forecastTitle: string
}

export interface WeeklyDigest {
  scope?: 'global' | 'account'
  storyCount?: number | null
  window: { days: number; since: string; until: string }
  generatedAt: string
  newEvents: number
  topStories: { storyId: string; title: string; eventCount: number }[]
  graded: { hit: number; miss: number; partial: number; total: number; unverifiable: number }
  pending: number
}

/** 读本地持久登录态的哈希（只读；与 src/modules/present/lib/auth.ts 的 STORAGE_KEY 同源，避免循环 import）。 */
export function getStoredAccountHash(): string {
  try {
    const raw = localStorage.getItem('blueline.auth')
    const rec = raw ? JSON.parse(raw) : null
    return typeof rec?.hash === 'string' ? rec.hash : ''
  } catch {
    return ''
  }
}

/** 现有服务端 watchlists 同款账号头（SHA-256；不是凭证明文）。 */
export function accountHeaders(): Record<string, string> {
  const hash = getStoredAccountHash()
  return hash ? { 'x-bl-account': hash } : {}
}

export async function fetchAccountSettings(hash = getStoredAccountHash(), signal?: AbortSignal): Promise<AccountSettings> {
  if (!hash) throw new Error('未登录：缺少本地账号哈希')
  const res = await fetch('/api/account', {
    headers: { 'x-bl-account': hash }, signal, cache: 'no-store',
  })
  const out = await res.json().catch(() => null)
  if (!res.ok) throw new Error(out?.error ?? `账号设置读取失败（HTTP ${res.status}）`)
  return out as AccountSettings
}

export async function saveAccountSettings(
  credential: string,
  email: string | null,
  prefs: AccountPrefs,
): Promise<AccountSettings> {
  const res = await fetch('/api/account', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...accountHeaders() },
    body: JSON.stringify({ account: credential, email, prefs }),
  })
  const out = await res.json().catch(() => null)
  if (!res.ok) throw new Error(out?.error ?? `账号设置保存失败（HTTP ${res.status}）`)
  return out as AccountSettings
}

export async function saveAccountFollows(
  hash: string, follows: string[], expectedUpdatedAt: string | null, signal: AbortSignal,
): Promise<AccountSettings | null> {
  const res = await fetch('/api/account', {
    method: 'PUT', signal,
    headers: { 'Content-Type': 'application/json', 'x-bl-account': hash },
    body: JSON.stringify({ account: hash, follows, expectedUpdatedAt }),
  })
  if (res.status === 409) return null
  const out = await res.json().catch(() => null)
  if (!res.ok) throw new Error(out?.error ?? `关注专题同步失败（HTTP ${res.status}）`)
  return out as AccountSettings
}

export async function fetchReminders(): Promise<{ items: ReminderItem[]; generatedAt: string }> {
  const account = getStoredAccountHash()
  if (!account) throw new Error('未登录')
  const res = await fetch(`/api/reminders?account=${encodeURIComponent(account)}`, {
    headers: { ...accountHeaders() },
  })
  const out = await res.json().catch(() => null)
  if (!res.ok) throw new Error(out?.error ?? `到期提醒读取失败（HTTP ${res.status}）`)
  return out as { items: ReminderItem[]; generatedAt: string }
}

export async function fetchWeeklyDigest(account?: string): Promise<WeeklyDigest> {
  const qs = account ? `?account=${encodeURIComponent(account)}` : ''
  // 不传 account = 全站口径；此时不能带 x-bl-account 头，否则服务端会按登录账号 scope
  // 让"账号无 follows 时回退全站"的兜底永远拿不到全站数据。
  const res = await fetch(`/api/digest/weekly${qs}`, { headers: account ? accountHeaders() : {} })
  const out = await res.json().catch(() => null)
  if (!res.ok) throw new Error(out?.error ?? `周报读取失败（HTTP ${res.status}）`)
  return out as WeeklyDigest
}
