// 运维告警（从 index.mjs 拆出）：飞书 webhook，按 scope+message 节流。
// SMTP 邮件通道已移除，只保留飞书 webhook。
import { loadEnv } from './env.mjs'
import { LIMITS } from './limits.mjs'

// 收敛：ESM 的 import 在 index.mjs 主体的 loadEnv() 之前求值；这里同样加载
// 一次本地 .env，保证顶层 env 读取能拿到本地配置（线上由 systemd 注入，loader 的
// "已有环境变量不覆盖" 守卫保证两边行为一致）。
loadEnv()

const ALERT_WEBHOOK_URL = process.env.BLUE_LINE_ALERT_WEBHOOK_URL ?? process.env.ALERT_WEBHOOK_URL ?? ''
const ALERT_MIN_INTERVAL_MS = LIMITS.alerting.minIntervalMs
// webhook fetch 超时：告警不能卡住调用方（cron tick 内联调用）。
// 10s 足够（正常 <1s，业务失败也走飞书 HTTP 200 + code 判定）。
const ALERT_FETCH_TIMEOUT_MS = LIMITS.misc.alertFetchTimeoutMs

const alertLastSent = new Map() // throttle key → last sent ms；Map 顺序即最近发送顺序
const ALERT_THROTTLE_MAX = LIMITS.alerting.throttleMax
// TTL 绝不短于两倍节流窗，容量/清扫不得让稳定键在最小间隔内重新发信。
const ALERT_THROTTLE_TTL_MS = Math.max(LIMITS.alerting.throttleTtlMs, ALERT_MIN_INTERVAL_MS * 2)
let alertThrottleOps = 0
let alertThrottleLastSweepAt = 0

function sweepAlertThrottle(now, force = false) {
  if (!force && now - alertThrottleLastSweepAt < ALERT_THROTTLE_TTL_MS && alertThrottleOps < 64) return
  alertThrottleOps = 0
  alertThrottleLastSweepAt = now
  for (const [key, at] of alertLastSent) if (now - at >= ALERT_THROTTLE_TTL_MS) alertLastSent.delete(key)
}

/** false = 仍在节流窗，或极端容量压力下全部为活跃键（宁可少一条新告警，不重置旧节流）。 */
function claimAlertSend(key, now) {
  alertThrottleOps++
  sweepAlertThrottle(now)
  const previous = alertLastSent.get(key)
  if (previous != null && now - previous < ALERT_MIN_INTERVAL_MS) return false
  if (previous == null && alertLastSent.size >= ALERT_THROTTLE_MAX) {
    // 仅淘汰已经越过最小间隔的键；活跃节流键受保护。
    for (const [candidate, at] of alertLastSent) {
      if (now - at >= ALERT_MIN_INTERVAL_MS) { alertLastSent.delete(candidate); break }
    }
    if (alertLastSent.size >= ALERT_THROTTLE_MAX) return false
  }
  alertLastSent.delete(key)
  alertLastSent.set(key, now)
  return true
}

export function alertThrottleInfo() {
  return { size: alertLastSent.size, capacity: ALERT_THROTTLE_MAX, ttlMs: ALERT_THROTTLE_TTL_MS }
}

const alertDelivery = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastFailureAt: null,
  consecutiveFailures: 0,
  lastError: null,
}

/** 告警通道健康度：配置态与最近实际投递结果分开呈现，不包含 webhook 地址或密钥。 */
export function alertHealth() {
  return {
    webhookConfigured: Boolean(ALERT_WEBHOOK_URL),
    ...alertDelivery,
  }
}

// 飞书机器人 webhook：必须用 msg_type + content 标准格式，且飞书业务失败仍返回 HTTP 200，
// 要解析 body.code（0=成功）判断是否真正送达。瞬时网络失败做有界退避重试，不无限阻塞 cron。
async function postWebhook(text) {
  if (!ALERT_WEBHOOK_URL) return false
  let webhookHost = 'unknown-host'
  try { webhookHost = new URL(ALERT_WEBHOOK_URL).host } catch { /* keep unknown-host */ }
  const maxAttempts = 3
  alertDelivery.lastAttemptAt = new Date().toISOString()
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let failure = ''
    try {
      const res = await fetch(ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text } }),
        signal: AbortSignal.timeout(ALERT_FETCH_TIMEOUT_MS),
      })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.code === 0) {
        alertDelivery.lastSuccessAt = new Date().toISOString()
        alertDelivery.consecutiveFailures = 0
        alertDelivery.lastError = null
        return true
      }
      failure = `HTTP ${res.status} code=${data?.code ?? 'unparsed'}`
    } catch (alertErr) {
      failure = alertErr?.name === 'TimeoutError'
        ? `fetch timeout after ${ALERT_FETCH_TIMEOUT_MS}ms: ${webhookHost}`
        : String(alertErr?.message ?? alertErr).slice(0, 200)
    }
    console.log(`[alert] webhook attempt ${attempt}/${maxAttempts} failed: ${failure}`)
    if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, 250 * (2 ** (attempt - 1))))
  }
  alertDelivery.lastFailureAt = new Date().toISOString()
  alertDelivery.consecutiveFailures++
  alertDelivery.lastError = '最近三次投递均未确认成功（详见服务日志）'
  return false
}

async function notifyOpsError(scope, err, context = {}, { throttleKey = '' } = {}) {
  if (!ALERT_WEBHOOK_URL) return
  const message = String(err?.message ?? err ?? 'unknown error').slice(0, 500)
  // 默认保留既有 scope+message 语义；监控类调用方可传稳定键，避免动态读数绕过节流。
  const key = `${scope}:${throttleKey || message}`
  const now = Date.now()
  if (!claimAlertSend(key, now)) return

  await postWebhook(
    `[Blue Line] ${scope}: ${message}\n` +
    `Time: ${new Date(now).toISOString()}\n` +
    (Object.keys(context ?? {}).length ? `Context: ${JSON.stringify(context, null, 2)}` : ''),
  )
}

/** 数据新鲜度告警。
 *
 *  本告警的 message 含**具体停摆小时数**（每次都不同），若沿用默认 `scope:message`
 *  节流键就会每次维护都发一条。因此这里固定为 `scope:level`：同一严重程度在最小间隔内
 *  只提醒一次，程度升级（stale → critical）会立即再提醒一次。`notifyOpsError` 现在
 *  也支持显式 throttleKey；保留本函数是为维持既有告警文案与 level 语义。
 *
 *  调用方应在**与 cron 解耦**的路径上调用（`scripts/run-maintenance.mjs` 由 systemd timer
 *  每日拉起）——正是因为线上 `SERVER_CRON_ENABLED=0` 会让任何挂在 cron 里的检查永不执行，
 *  而"cron 关了导致内容停更"这件事恰恰必须由 cron 之外的路径来发现（否则形成观测盲区）。 */
async function notifyStaleData({ level, ageHours, newestRefreshIso, hint = '' }) {
  if (!ALERT_WEBHOOK_URL) return
  if (level !== 'stale' && level !== 'critical') return
  const key = `data-stale:${level}`
  const now = Date.now()
  if (!claimAlertSend(key, now)) return

  const tag = level === 'critical' ? '🔴 严重' : '⚠ 警戒'
  await postWebhook(
    `[Blue Line] 数据新鲜度${tag}：内容已 ${Number(ageHours).toFixed(1)} 小时无更新\n` +
    `Time: ${new Date(now).toISOString()}\n` +
    `最近一次内容刷新：${newestRefreshIso ?? '未知'}（口径 = stories/entities.last_refreshed_ms，**不是** savedAt）\n` +
    (hint ? `提示：${hint}` : ''),
  )
}

export { notifyOpsError, notifyStaleData, ALERT_WEBHOOK_URL, ALERT_MIN_INTERVAL_MS }
