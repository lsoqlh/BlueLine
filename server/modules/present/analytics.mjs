// BlueLine — analytics pageview/heartbeat + feedback recording and summaries.
// Persists into SQLite via state-store helpers; no import cycles.

import { DAY_MS } from '../process/util.mjs'
import { ensureSqlite, sqliteJson, sqlQuote, ensureSqliteAsync, sqliteExecAsync, sqliteJsonAsync } from '../../shared/state-store.mjs'
import { notifyOpsError } from '../../shared/alerting.mjs'

// analytics/feedback 共用单 worker：每个 sqlite CLI 写都是真正的异步子进程，锁等待不阻塞
// Node 事件循环。pending 包含 active + waiting，满载立即背压，队列与 Promise 均有硬上限。
const SQLITE_WRITE_QUEUE_MAX = Math.max(1, Math.min(1024, Number(process.env.BLUE_LINE_ANALYTICS_WRITE_QUEUE_MAX ?? 64) || 64))
const sqliteWriteQueue = []
let sqliteWritePending = 0
let sqliteWriteDraining = false

export function analyticsWriteQueueStats() {
  return { pending: sqliteWritePending, waiting: sqliteWriteQueue.length, limit: SQLITE_WRITE_QUEUE_MAX, draining: sqliteWriteDraining }
}

function enqueueSqliteWrite(work, kind) {
  if (sqliteWritePending >= SQLITE_WRITE_QUEUE_MAX) {
    return Promise.resolve({ ok: false, status: 503, code: 'WRITE_QUEUE_FULL', error: `${kind} write queue full` })
  }
  sqliteWritePending++
  return new Promise((resolve, reject) => {
    sqliteWriteQueue.push({ work, resolve, reject })
    if (sqliteWriteDraining) return
    sqliteWriteDraining = true
    void (async () => {
      while (sqliteWriteQueue.length) {
        const job = sqliteWriteQueue.shift()
        try { resolveJob(job, await job.work()) }
        catch (err) { job.reject(err) }
        finally { sqliteWritePending-- }
      }
      sqliteWriteDraining = false
    })()
  })
}
function resolveJob(job, value) { job.resolve(value) }

function clampText(value, max = 160) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

function normalizeAnalyticsPath(value) {
  let path = clampText(value || '/', 180)
  try {
    if (/^https?:\/\//i.test(path)) path = new URL(path).pathname
  } catch {
    path = '/'
  }
  path = path.split(/[?#]/)[0] || '/'
  if (!path.startsWith('/')) path = `/${path}`
  path = path.replace(/\/{2,}/g, '/')
  return path || '/'
}

function referrerHost(value) {
  const raw = clampText(value, 240)
  if (!raw) return ''
  try {
    const host = new URL(raw).host
    const siteHost = process.env.BLUE_LINE_SITE_HOST ?? ''
    return siteHost && host === siteHost ? '' : host.slice(0, 120)
  } catch {
    return ''
  }
}

// 口径：host = 请求 Host 头；self = 自测标记。
// 判定 = host 是 localhost / 内网网段 / 本地域——自测一律走这些入口
// 无 Host 头的请求保守记 self=1（宁误标自测、不污染外部分母）。
function hostFromReq(req) {
  return clampText(String(req.headers['host'] ?? ''), 120).toLowerCase()
}
function isSelfHost(host) {
  const h = String(host ?? '').split(':')[0].trim()
  if (!h) return 1
  return (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0'
    || /^192\.168\./.test(h) || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    || h.endsWith('.local') || h.endsWith('.internal')) ? 1 : 0
}

function countryFromReq(req) {
  const raw =
    req.headers['cf-ipcountry'] ??
    req.headers['x-vercel-ip-country'] ??
    req.headers['x-appengine-country'] ??
    req.headers['x-country-code'] ??
    req.headers['x-geo-country'] ??
    'unknown'
  const country = String(Array.isArray(raw) ? raw[0] : raw).trim().toUpperCase()
  return /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : 'unknown'
}

function regionFromReq(req) {
  const raw =
    req.headers['x-vercel-ip-country-region'] ??
    req.headers['x-region'] ??
    req.headers['x-geo-region'] ??
    ''
  return clampText(Array.isArray(raw) ? raw[0] : raw, 80)
}

function deviceFromReq(req, bodyDevice) {
  const explicit = clampText(bodyDevice, 20).toLowerCase()
  if (['mobile', 'tablet', 'desktop'].includes(explicit)) return explicit
  const ua = String(req.headers['user-agent'] ?? '').toLowerCase()
  if (/ipad|tablet/.test(ua)) return 'tablet'
  if (/mobile|android|iphone|ipod/.test(ua)) return 'mobile'
  return 'desktop'
}

function normalizeSessionId(value) {
  const sid = clampText(value, 96)
  return /^[A-Za-z0-9_-]{8,96}$/.test(sid) ? sid : null
}

// ── 北极星事件───────────────────────────────────────────────
// 为什么单独一张表：analytics_* 是「访问量」聚合（pageview/heartbeat），问不了
// 「看过专题的人有没有点证据/看预测」这条产品漏斗；把命名事件塞进 sessions 行会丢
// 次数与顺序。故新增窄表 analytics_events，只存三类白名单事件。
//
// 落库路径：与既有 analytics 表一致（sqlite3 CLI，经 state-store 的 sqliteExec/
// sqliteJson），**DDL 在本模块懒建**——本轮文件边界不含 state-store.mjs，不能把
// 建表语句并进 ensureSqlite 的启动 DDL；建表幂等、失败下次事件重试。
const NORTH_STAR_EVENTS = new Set(['story_open', 'evidence_click', 'verdict_view'])
// body 限长：整包最多 2KB；meta 序列化后最多 400 字符（超限降级为 {}）。字段本身
// 另有 clamp，落库单行上限约 1KB，防「一个大 meta 把表撑爆」。
const NORTH_STAR_BODY_MAX_CHARS = 2000
const NORTH_STAR_META_MAX_CHARS = 400

const ANALYTICS_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS analytics_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  story_id TEXT,
  meta TEXT NOT NULL DEFAULT '{}'
);
-- 防刷口径（与前端 sessionStorage 去重互补）：同一会话 × 同一事件名 × 同一路径只落 1 行。
-- 前端按 name 只在首次发送（sessionStorage），服务端这层挡的是重放/直连脚本。
CREATE UNIQUE INDEX IF NOT EXISTS analytics_events_dedupe
  ON analytics_events (session_id, name, path);
CREATE INDEX IF NOT EXISTS analytics_events_ts ON analytics_events (ts);
`

let analyticsEventsReady = false
let analyticsEventsReadyPromise = null
async function ensureAnalyticsEventsTableAsync() {
  if (analyticsEventsReady) return true
  if (analyticsEventsReadyPromise) return analyticsEventsReadyPromise
  analyticsEventsReadyPromise = (async () => {
    if (!await ensureSqliteAsync()) return false
    try {
      await sqliteExecAsync(ANALYTICS_EVENTS_DDL)
      analyticsEventsReady = true
      return true
    } catch (err) {
      // 锁库/CLI 缺失都只影响命名事件，不影响 pageview；下次事件重试，不拖垮请求。
      console.log(`[analytics] analytics_events unavailable (retry on next event): ${err.message}`)
      return false
    } finally {
      analyticsEventsReadyPromise = null
    }
  })()
  return analyticsEventsReadyPromise
}

// story_id 只从**已归一化的 pathname** 推导，不读 body：query/fragment 在
// normalizeAnalyticsPath 里已被剥掉，避免把带敏感参数的 URL 写进账本。
function storyIdFromPath(path) {
  const m = /^\/story\/([^/]+)\/?$/.exec(path)
  if (!m) return null
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(m[1]) ? m[1] : null
}

// meta 是客户端补充上下文（目前只有 target=被点证据的 event id）。只收白名单形状的
// 标量，字符串里出现 ? / # 直接丢弃——宁可少一个维度，也不落 URL 参数。
function normalizeNorthStarMeta(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '{}'
  const out = {}
  let count = 0
  for (const [key, raw] of Object.entries(value)) {
    if (count >= 8) break
    if (!/^[a-z][a-z0-9_]{0,24}$/.test(key)) continue
    if (typeof raw === 'string') {
      const text = clampText(raw, 120)
      if (!text || /[?#]/.test(text)) continue
      out[key] = text
    } else if (typeof raw === 'boolean') {
      out[key] = raw
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      out[key] = raw
    } else {
      continue
    }
    count += 1
  }
  const json = JSON.stringify(out)
  return json.length > NORTH_STAR_META_MAX_CHARS ? '{}' : json
}

export async function recordNorthStarEvent(body) {
  if (!await ensureAnalyticsEventsTableAsync()) return { ok: false, error: 'analytics storage unavailable' }
  let rawBody = ''
  try {
    rawBody = JSON.stringify(body ?? {})
  } catch {
    return { ok: false, error: 'invalid body' }
  }
  if (rawBody.length > NORTH_STAR_BODY_MAX_CHARS) return { ok: false, error: 'event body too large' }
  const sessionId = normalizeSessionId(body?.sessionId)
  if (!sessionId) return { ok: false, error: 'invalid session' }
  const name = String(body?.name ?? '').trim()
  if (!NORTH_STAR_EVENTS.has(name)) return { ok: false, error: 'invalid event name' }
  const path = normalizeAnalyticsPath(body?.path)
  const storyId = storyIdFromPath(path)
  const ts = new Date().toISOString()
  const meta = normalizeNorthStarMeta(body?.meta)
  // INSERT OR IGNORE + changes() 同一条 CLI 调用：n=0 即命中唯一索引（重复事件），
  // 调用方据此回 deduped=true；不额外查一次库。
  return enqueueSqliteWrite(async () => {
    const rows = await sqliteJsonAsync(`
      INSERT OR IGNORE INTO analytics_events (session_id, ts, name, path, story_id, meta)
        VALUES (${sqlQuote(sessionId)}, ${sqlQuote(ts)}, ${sqlQuote(name)}, ${sqlQuote(path)}, ${storyId ? sqlQuote(storyId) : 'NULL'}, ${sqlQuote(meta)});
      SELECT changes() AS n;
    `)
    return { ok: true, name, path, deduped: Number(rows?.[0]?.n ?? 0) === 0 }
  }, 'analytics')
}

export async function recordAnalyticsEvent(req, body, { timeoutMs } = {}) {
  // 复用既有端点 POST /api/analytics/event（ROUTE_METHODS 已登记，无需改 index.mjs）：
  // 带 name 的 body 走北极星事件，其余保持 pageview/heartbeat 原行为不变。
  if (body && typeof body === 'object' && Object.hasOwn(body, 'name')) return recordNorthStarEvent(body)
  if (!await ensureSqliteAsync()) return { ok: false, storage: 'json' }
  const sessionId = normalizeSessionId(body.sessionId)
  if (!sessionId) return { ok: false, error: 'invalid session' }
  const type = body.type === 'heartbeat' ? 'heartbeat' : 'pageview'
  const now = new Date()
  const iso = now.toISOString()
  const day = iso.slice(0, 10)
  const path = normalizeAnalyticsPath(body.path)
  const country = countryFromReq(req)
  const region = regionFromReq(req)
  const device = deviceFromReq(req, body.device)
  const language = clampText(body.language, 40)
  const timezone = clampText(body.timezone, 80)
  const refHost = referrerHost(body.referrer)
  const host = hostFromReq(req)
  const self = isSelfHost(host)
  const pathVisitorSql = type === 'pageview'
    ? [
        `INSERT OR IGNORE INTO analytics_path_sessions (day, path, session_id) VALUES (${sqlQuote(day)}, ${sqlQuote(path)}, ${sqlQuote(sessionId)});`,
        `INSERT INTO analytics_daily_paths (day, path, pageviews, visitors) VALUES (${sqlQuote(day)}, ${sqlQuote(path)}, 1, 1)
           ON CONFLICT(day, path) DO UPDATE SET pageviews = pageviews + 1,
             visitors = visitors + CASE WHEN changes() = 1 THEN 1 ELSE 0 END;`,
        `INSERT OR IGNORE INTO analytics_country_sessions (day, country, session_id) VALUES (${sqlQuote(day)}, ${sqlQuote(country)}, ${sqlQuote(sessionId)});`,
        `INSERT INTO analytics_daily_countries (day, country, pageviews, visitors) VALUES (${sqlQuote(day)}, ${sqlQuote(country)}, 1, 1)
           ON CONFLICT(day, country) DO UPDATE SET pageviews = pageviews + 1,
             visitors = visitors + CASE WHEN changes() = 1 THEN 1 ELSE 0 END;`,
        `INSERT OR IGNORE INTO analytics_device_sessions (day, device, session_id) VALUES (${sqlQuote(day)}, ${sqlQuote(device)}, ${sqlQuote(sessionId)});`,
        `INSERT INTO analytics_daily_devices (day, device, pageviews, visitors) VALUES (${sqlQuote(day)}, ${sqlQuote(device)}, 1, 1)
           ON CONFLICT(day, device) DO UPDATE SET pageviews = pageviews + 1,
             visitors = visitors + CASE WHEN changes() = 1 THEN 1 ELSE 0 END;`,
      ]
    : []
  const result = await enqueueSqliteWrite(async () => {
    await sqliteExecAsync([
      'BEGIN IMMEDIATE;',
      `INSERT INTO analytics_sessions (session_id, first_seen, last_seen, path, country, region, device, language, timezone, referrer_host, host, self)
         VALUES (${sqlQuote(sessionId)}, ${sqlQuote(iso)}, ${sqlQuote(iso)}, ${sqlQuote(path)}, ${sqlQuote(country)}, ${sqlQuote(region)}, ${sqlQuote(device)}, ${sqlQuote(language)}, ${sqlQuote(timezone)}, ${sqlQuote(refHost)}, ${sqlQuote(host)}, ${self})
         ON CONFLICT(session_id) DO UPDATE SET last_seen = excluded.last_seen, path = excluded.path, country = excluded.country,
           region = excluded.region, device = excluded.device, language = excluded.language, timezone = excluded.timezone,
           referrer_host = COALESCE(NULLIF(excluded.referrer_host, ''), analytics_sessions.referrer_host),
           host = COALESCE(NULLIF(excluded.host, ''), analytics_sessions.host),
           self = MAX(analytics_sessions.self, excluded.self);`,
      `INSERT INTO analytics_daily_sessions (day, session_id, country, device, first_seen, last_seen)
         VALUES (${sqlQuote(day)}, ${sqlQuote(sessionId)}, ${sqlQuote(country)}, ${sqlQuote(device)}, ${sqlQuote(iso)}, ${sqlQuote(iso)})
         ON CONFLICT(day, session_id) DO UPDATE SET last_seen = excluded.last_seen, country = excluded.country, device = excluded.device;`,
      ...pathVisitorSql,
      'COMMIT;',
    ].join('\n'), [], { timeoutMs })
    return { ok: true, type }
  }, 'analytics')
  if (result.ok) scheduleAnalyticsRetention()
  return result
}

// 保留期清理由独立低频任务执行，不再把 8 组 DELETE 塞进每个 pageview 的写事务。
const ANALYTICS_RETENTION_INTERVAL_MS = Math.max(60_000, Number(process.env.BLUE_LINE_ANALYTICS_RETENTION_INTERVAL_MS ?? 6 * 3600_000) || 6 * 3600_000)
let retentionLastAttemptAt = 0
let retentionQueued = false
function scheduleAnalyticsRetention() {
  const now = Date.now()
  if (retentionQueued || now - retentionLastAttemptAt < ANALYTICS_RETENTION_INTERVAL_MS) return
  retentionLastAttemptAt = now
  retentionQueued = true
  void enqueueSqliteWrite(async () => {
    await sqliteExecAsync([
      'BEGIN IMMEDIATE;',
      `DELETE FROM analytics_sessions WHERE julianday(last_seen) < julianday('now', '-30 days');`,
      `DELETE FROM analytics_daily_sessions WHERE day < date('now', '-120 days');`,
      `DELETE FROM analytics_daily_paths WHERE day < date('now', '-120 days');`,
      `DELETE FROM analytics_path_sessions WHERE day < date('now', '-120 days');`,
      `DELETE FROM analytics_daily_countries WHERE day < date('now', '-120 days');`,
      `DELETE FROM analytics_country_sessions WHERE day < date('now', '-120 days');`,
      `DELETE FROM analytics_daily_devices WHERE day < date('now', '-120 days');`,
      `DELETE FROM analytics_device_sessions WHERE day < date('now', '-120 days');`,
      'COMMIT;',
    ].join('\n'))
    return { ok: true }
  }, 'analytics retention').then((result) => {
    if (!result.ok) console.log(`[analytics] retention skipped: ${result.error}`)
  }).catch((err) => {
    console.log(`[analytics] retention failed (non-fatal): ${err?.message ?? err}`)
  }).finally(() => {
    retentionQueued = false
  })
}

export function analyticsSummary(days = 7) {
  if (!ensureSqlite()) return { enabled: false, storage: 'json' }
  const safeDays = Math.max(1, Math.min(90, Number(days) || 7))
  const since = new Date(Date.now() - (safeDays - 1) * DAY_MS).toISOString().slice(0, 10)
  const daily = sqliteJson(`
    SELECT d.day,
      COUNT(DISTINCT d.session_id) AS visitors,
      COALESCE((SELECT SUM(pageviews) FROM analytics_daily_paths p WHERE p.day = d.day), 0) AS pageviews
    FROM analytics_daily_sessions d
    WHERE d.day >= ${sqlQuote(since)}
    GROUP BY d.day
    ORDER BY d.day DESC;
  `)
  const today = new Date().toISOString().slice(0, 10)
  const todayRows = sqliteJson(`
    SELECT
      (SELECT COUNT(DISTINCT session_id) FROM analytics_daily_sessions WHERE day = ${sqlQuote(today)}) AS visitors,
      (SELECT COALESCE(SUM(pageviews), 0) FROM analytics_daily_paths WHERE day = ${sqlQuote(today)}) AS pageviews;
  `)
  return {
    enabled: true,
    onlineNow: Number(sqliteJson("SELECT COUNT(*) AS n FROM analytics_sessions WHERE julianday(last_seen) >= julianday('now', '-3 minutes');")[0]?.n ?? 0),
    onlineCountries: sqliteJson(`
      SELECT country, COUNT(*) AS visitors
      FROM analytics_sessions
      WHERE julianday(last_seen) >= julianday('now', '-3 minutes')
      GROUP BY country
      ORDER BY visitors DESC
      LIMIT 12;
    `).map((r) => ({ country: r.country, visitors: Number(r.visitors ?? 0) })),
    today: {
      visitors: Number(todayRows[0]?.visitors ?? 0),
      pageviews: Number(todayRows[0]?.pageviews ?? 0),
    },
    daily: daily.map((r) => ({ day: r.day, visitors: Number(r.visitors ?? 0), pageviews: Number(r.pageviews ?? 0) })),
    topPages: sqliteJson(`
      SELECT path, SUM(pageviews) AS pageviews, SUM(visitors) AS visitors
      FROM analytics_daily_paths
      WHERE day >= ${sqlQuote(since)}
      GROUP BY path
      ORDER BY pageviews DESC, visitors DESC
      LIMIT 10;
    `).map((r) => ({ path: r.path, pageviews: Number(r.pageviews ?? 0), visitors: Number(r.visitors ?? 0) })),
    countries: sqliteJson(`
      SELECT country, SUM(pageviews) AS pageviews, SUM(visitors) AS visitors
      FROM analytics_daily_countries
      WHERE day >= ${sqlQuote(since)}
      GROUP BY country
      ORDER BY visitors DESC, pageviews DESC
      LIMIT 12;
    `).map((r) => ({ country: r.country, pageviews: Number(r.pageviews ?? 0), visitors: Number(r.visitors ?? 0) })),
    devices: sqliteJson(`
      SELECT device, SUM(pageviews) AS pageviews, SUM(visitors) AS visitors
      FROM analytics_daily_devices
      WHERE day >= ${sqlQuote(since)}
      GROUP BY device
      ORDER BY visitors DESC, pageviews DESC;
    `).map((r) => ({ device: r.device, pageviews: Number(r.pageviews ?? 0), visitors: Number(r.visitors ?? 0) })),
    // 闸门口径：自测流量（localhost / 内网 host 头）与外部流量分列。
    // host/self 列由 state-store 幂等迁移补建，此前的历史行默认 self=0，
    // 因此 external 读数在该日之前上偏、self 下偏，解读时按“口径此后有效”处理。
    g2: (() => {
      const row = sqliteJson(`
        SELECT
          COUNT(DISTINCT CASE WHEN self = 0 THEN session_id END) AS external,
          COUNT(DISTINCT CASE WHEN self = 1 THEN session_id END) AS self
        FROM analytics_sessions
        WHERE last_seen >= ${sqlQuote(since)};
      `)[0] ?? {}
      return { external: Number(row.external ?? 0), self: Number(row.self ?? 0) }
    })(),
  }
}

function cleanFeedbackText(value, maxLen) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

export async function recordFeedback(req, body, { notify = notifyOpsError } = {}) {
  if (!await ensureSqliteAsync()) return { ok: false, error: 'feedback storage unavailable' }
  const message = cleanFeedbackText(body?.message, 3000)
  if (message.length < 2) return { ok: false, status: 400, error: 'feedback message is required' }
  const contact = cleanFeedbackText(body?.contact, 200)
  const page = cleanFeedbackText(body?.page, 500)
  const userAgent = cleanFeedbackText(req.headers['user-agent'], 500)
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim().slice(0, 80)
  const id = `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const createdAt = new Date().toISOString()
  const result = await enqueueSqliteWrite(async () => {
    await sqliteExecAsync([
      'BEGIN IMMEDIATE;',
      `INSERT INTO feedback (id, created_at, message, contact, page, user_agent, ip) VALUES (${sqlQuote(id)}, ${sqlQuote(createdAt)}, ${sqlQuote(message)}, ${sqlQuote(contact)}, ${sqlQuote(page)}, ${sqlQuote(userAgent)}, ${sqlQuote(ip)});`,
      'COMMIT;',
    ].join('\n'))
    return { ok: true, id, createdAt }
  }, 'feedback')
  if (result.ok) void notify(`feedback ${id}`, new Error(message.slice(0, 180)), { contact, page, ip, userAgent })
  return result
}

export function feedbackSummary(limit = 20) {
  if (!ensureSqlite()) return { enabled: false, recent: [], total: 0 }
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20))
  const total = Number(sqliteJson('SELECT COUNT(*) AS n FROM feedback;')[0]?.n ?? 0)
  const recent = sqliteJson(`
    SELECT id, created_at AS createdAt, message, contact, page
    FROM feedback
    ORDER BY created_at DESC
    LIMIT ${safeLimit};
  `)
  return { enabled: true, total, recent }
}
