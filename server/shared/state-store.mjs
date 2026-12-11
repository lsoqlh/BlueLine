// Blue Line — state persistence layer.
//
// Extracted verbatim from server/index.mjs. Owns the on-disk state read/write
// paths: the normalized node:sqlite schema (via ./db/access.mjs), the legacy
// sqlite3-CLI JSON-blob tables, the data.json fallback, atomic backups, the
// merge-mode payload reconciler, and the analytics/feedback table DDL that
// shares the same sqlite file. No retrieval, LLM, cron, or HTTP logic lives
// here.

import { execFileSync, execFile } from 'node:child_process'
import { readFileSync, existsSync, writeFileSync, renameSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { openDb, assembleState, assembleStateCached, persistState, stateContentHash, truncateStateForClient, stripStoryDetailForClient } from './db/access.mjs'
import { storyKindOf } from '../modules/process/stock-topics.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── .env loader (tiny, no dependency) ───────────────────────────────────────
// ESM imports evaluate before index.mjs runs loadEnv(); SQLITE_BIN and
// BLUE_LINE_DB_FILE are env-derived, so load a local .env here too (existing
// env vars are never overwritten; systemd-injected values still win).
function loadEnv() {
  const p = join(__dirname, '..', '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadEnv()

const DATA_FILE = join(__dirname, '..', 'data.json')
const SQLITE_BIN = process.env.SQLITE_BIN ?? 'sqlite3'
// BLUE_LINE_DB_FILE 支持绝对路径（把本地开发库放到 OneDrive 同步目录之外，保护活 WAL）
const _dbEnv = process.env.BLUE_LINE_DB_FILE ?? 'blueline.sqlite'
const DB_FILE = _dbEnv.startsWith('/') ? _dbEnv : join(__dirname, '..', _dbEnv)

let sqliteState = { checked: false, ok: false, warned: false, migrationChecked: false, normalized: null }

// 规范化模型下用 node:sqlite 直连，绕过 sqlite3 CLI 的 JSON-blob 路径。
// analytics 等其它表仍走 sqliteExec/sqliteJson CLI，两条连接在 WAL 下共存。
function nodeDb() {
  return openDb(DB_FILE)
}
function usingNormalized() {
  if (sqliteState.normalized !== null) return sqliteState.normalized
  try {
    ensureSqlite()
    const cols = sqliteJson("PRAGMA table_info(stories)")
    sqliteState.normalized = cols.some((c) => c.name === 'data') ? false : true
  } catch {
    sqliteState.normalized = false
  }
  return sqliteState.normalized
}

function sqlQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

// sqlite3 CLI 的默认 busy handler 为 0：主库被 web/worker 的写连接持锁时，CLI 立即返回
// "database is locked" —— analytics/feedback 写路径会**丢行**（SRE 审计：持锁
// 12ms 即触发）。`-cmd '.timeout 15000'` 在打开库之前装 busy handler（等价 PRAGMA
// busy_timeout=15000），锁等待上限 15s，超时才报错。CLI 语句都是短事务（正常 <10ms），
// 等待几乎不会真的用满；零依赖、无重试循环（CLI 侧有原生参数就不自己造轮子）。
const SQLITE_TIMEOUT_ARGS = ['-cmd', '.timeout 15000']
// busy handler 之外还要有进程级上限：CLI 若在 I/O、wrapper 或 stdin 上永久挂起，队列不能跟着挂死。
// 默认 20s > SQLite 的 15s 锁等待；测试可注入更短的内部超时，所有取值有限封顶。
const SQLITE_CLI_TIMEOUT_MS = 20_000
const SQLITE_CLI_TIMEOUT_MAX_MS = 60_000
function sqliteCliTimeout(value) {
  if (value === undefined) return SQLITE_CLI_TIMEOUT_MS
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return SQLITE_CLI_TIMEOUT_MS
  return Math.min(SQLITE_CLI_TIMEOUT_MAX_MS, Math.max(1, Math.floor(n)))
}

function sqliteExec(sql, args = []) {
  return execFileSync(SQLITE_BIN, [...SQLITE_TIMEOUT_ARGS, ...args, DB_FILE], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })
}

function sqliteJson(query) {
  const out = execFileSync(SQLITE_BIN, [...SQLITE_TIMEOUT_ARGS, '-json', DB_FILE, query], {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  }).trim()
  return out ? JSON.parse(out) : []
}

// 请求路径专用异步 CLI：锁等待发生在子进程，不占住 Node 事件循环。
// legacy 同步 helper 保留给既有运维/汇总调用方，不在 analytics/feedback 写路径使用。
function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { input, timeout, ...execOptions } = options
    const child = execFile(file, args, {
      ...execOptions,
      timeout: sqliteCliTimeout(timeout),
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (error) reject(error)
      else resolve({ stdout, stderr })
    })
    // 异步 execFile 不消费 options.input；必须显式写入并 EOF，否则 sqlite 会一直等 stdin。
    child.stdin?.end(input ?? '')
  })
}
async function sqliteExecAsync(sql, args = [], { timeoutMs } = {}) {
  const { stdout } = await execFileAsync(SQLITE_BIN, [...SQLITE_TIMEOUT_ARGS, ...args, DB_FILE], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: timeoutMs,
  })
  return stdout
}
async function sqliteJsonAsync(query, { timeoutMs } = {}) {
  const { stdout } = await execFileAsync(SQLITE_BIN, [...SQLITE_TIMEOUT_ARGS, '-json', DB_FILE, query], {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    timeout: timeoutMs,
  })
  const out = String(stdout ?? '').trim()
  return out ? JSON.parse(out) : []
}

function normalizeState(raw) {
  return {
    stories: Array.isArray(raw?.stories) ? raw.stories : [],
    sources: Array.isArray(raw?.sources) ? raw.sources : [],
    meta: raw?.meta && typeof raw.meta === 'object' ? raw.meta : {},
    savedAt: typeof raw?.savedAt === 'string' ? raw.savedAt : null,
  }
}

const SQLITE_BOOTSTRAP_SQL = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS state_info (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS analytics_sessions (
  session_id TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  path TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'unknown',
  region TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT 'desktop',
  language TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT '',
  referrer_host TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS analytics_daily_sessions (
  day TEXT NOT NULL,
  session_id TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'unknown',
  device TEXT NOT NULL DEFAULT 'desktop',
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  PRIMARY KEY (day, session_id)
);
CREATE TABLE IF NOT EXISTS analytics_daily_paths (
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  pageviews INTEGER NOT NULL DEFAULT 0,
  visitors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, path)
);
CREATE TABLE IF NOT EXISTS analytics_path_sessions (
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (day, path, session_id)
);
CREATE TABLE IF NOT EXISTS analytics_daily_countries (
  day TEXT NOT NULL,
  country TEXT NOT NULL,
  pageviews INTEGER NOT NULL DEFAULT 0,
  visitors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, country)
);
CREATE TABLE IF NOT EXISTS analytics_country_sessions (
  day TEXT NOT NULL,
  country TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (day, country, session_id)
);
CREATE TABLE IF NOT EXISTS analytics_daily_devices (
  day TEXT NOT NULL,
  device TEXT NOT NULL,
  pageviews INTEGER NOT NULL DEFAULT 0,
  visitors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, device)
);
CREATE TABLE IF NOT EXISTS analytics_device_sessions (
  day TEXT NOT NULL,
  device TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (day, device, session_id)
);
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  message TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  page TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT ''
);
`

function ensureSqlite() {
  if (sqliteState.checked) return sqliteState.ok
  sqliteState.checked = true
  try {
    execFileSync(SQLITE_BIN, ['--version'], { stdio: 'ignore' })
    sqliteExec(SQLITE_BOOTSTRAP_SQL)
    // 口径迁移：analytics_sessions
    // 补 host / self 两列——自测一律走 localhost/内网 IP，域名流量才算外部
    // 没有这两列，触达闸门与的 4 周对照永远测不出（分析表无法区分自测与外部）。
    // SQLite 没有 ADD COLUMN IF NOT EXISTS，先 PRAGMA 查再补；幂等，失败下次启动重试。
    try {
      const cols = sqliteJson(`PRAGMA table_info(analytics_sessions);`).map((c) => c.name)
      if (!cols.includes('host')) sqliteExec(`ALTER TABLE analytics_sessions ADD COLUMN host TEXT NOT NULL DEFAULT '';`)
      if (!cols.includes('self')) sqliteExec(`ALTER TABLE analytics_sessions ADD COLUMN self INTEGER NOT NULL DEFAULT 0;`)
    } catch (migErr) {
      console.log(`[sqlite] analytics host/self migration failed (retry next boot): ${migErr.message}`)
    }
    sqliteState.ok = true
  } catch (err) {
    sqliteState.ok = false
    if (!sqliteState.warned) {
      sqliteState.warned = true
      console.log(`[sqlite] unavailable (${err.message}); falling back to data.json`)
    }
    return false
  }
  return true
}

let sqliteReadyPromise = null
function ensureSqliteAsync() {
  if (sqliteReadyPromise) return sqliteReadyPromise
  if (sqliteState.checked) return Promise.resolve(sqliteState.ok)
  sqliteReadyPromise = (async () => {
    try {
      await execFileAsync(SQLITE_BIN, ['--version'], { stdio: 'ignore' })
      await sqliteExecAsync(SQLITE_BOOTSTRAP_SQL)
      try {
        const cols = (await sqliteJsonAsync(`PRAGMA table_info(analytics_sessions);`)).map((c) => c.name)
        if (!cols.includes('host')) await sqliteExecAsync(`ALTER TABLE analytics_sessions ADD COLUMN host TEXT NOT NULL DEFAULT '';`)
        if (!cols.includes('self')) await sqliteExecAsync(`ALTER TABLE analytics_sessions ADD COLUMN self INTEGER NOT NULL DEFAULT 0;`)
      } catch (migErr) {
        console.log(`[sqlite] analytics host/self migration failed (retry next boot): ${migErr.message}`)
      }
      sqliteState.ok = true
      sqliteState.checked = true
      return true
    } catch (err) {
      sqliteState.ok = false
      // 初始化失败不是永久能力判定；下一请求必须能重试（CLI 恢复后无需重启进程）。
      sqliteState.checked = false
      if (!sqliteState.warned) {
        sqliteState.warned = true
        console.log(`[sqlite] unavailable (${err.message}); falling back to data.json`)
      }
      return false
    } finally {
      sqliteReadyPromise = null
    }
  })()
  return sqliteReadyPromise
}

// 通用短 TTL + single-flight：只有 shouldCache 通过的成功值才进入缓存；null/异常均在
// finally 释放 flight，下一次调用可立即重试。setImmediate 仅用于并发共享 flight，并非 worker 化。
export function createSingleFlightTtlCache(probe, { ttlMs, shouldCache = () => true } = {}) {
  let cached = { at: 0, value: undefined }
  let flight = null
  return async function cachedProbe() {
    const now = Date.now()
    if (cached.at && now - cached.at < ttlMs) return cached.value
    if (flight) return flight
    flight = (async () => {
      await new Promise((resolve) => setImmediate(resolve))
      const value = await probe()
      if (shouldCache(value)) cached = { at: Date.now(), value }
      return value
    })().finally(() => {
      flight = null
    })
    return flight
  }
}

function readStateFile() {
  // 规范化表是唯一路径（blob/data.json旧路径已随清理删除）。
  if (!usingNormalized()) throw new Error('数据库未迁移到规范化 schema（需先跑 migrate-normalize + cutover）')
  return normalizeState(assembleState(nodeDb()))
}

// 只读路径（GET /api/state、/api/admin/ops）用的代际门控缓存读：同代际复用组装结果，
// 避免每次请求都全表 JOIN。TTL 只决定是否检查 PRAGMA data_version，外部代际变化仍同步重建；
// 同步重活没有 worker 化。⚠ 返回共享对象，调用方绝不能原地修改；会改 state 的
// 路径（cron/forecast/merge/sweep）必须用 readStateFile() 拿全新副本。
function readStateFileCached() {
  if (usingNormalized()) {
    return normalizeState(assembleStateCached(nodeDb(), { staleWhileRevalidate: true }))
  }
  return readStateFile()
}

// /api/state 最终客户端投影：key = 完整内容哈希 + detail variant。命中后直接复用
// 响应体对象，条件 304 不再重复 truncate/strip；写后 hash/代际变化自然 miss。
const CLIENT_PROJECTION_CACHE_MAX = 4
const clientProjectionCache = new Map()
let clientProjectionCacheHits = 0
function clientStateProjection(state, contentHash, { maxStoryEvents, omitDetail = false } = {}) {
  const hash = contentHash ?? stateContentHash(state)
  const variant = omitDetail ? 'detail=omit' : ''
  const key = `${hash}:${variant}`
  const cached = clientProjectionCache.get(key)
  if (cached) {
    clientProjectionCache.delete(key)
    clientProjectionCache.set(key, cached)
    clientProjectionCacheHits++
    return cached.value
  }
  let projected = truncateStateForClient(state, maxStoryEvents)
  if (omitDetail) projected = stripStoryDetailForClient(projected)
  const value = {
    contentHash: hash,
    variant,
    body: {
      stories: projected.stories.length ? projected.stories : null,
      sources: projected.sources,
      meta: projected.meta,
      savedAt: projected.savedAt,
    },
  }
  clientProjectionCache.set(key, { value })
  while (clientProjectionCache.size > CLIENT_PROJECTION_CACHE_MAX) {
    clientProjectionCache.delete(clientProjectionCache.keys().next().value)
  }
  return value
}
function clientProjectionCacheStats() {
  return { entries: clientProjectionCache.size, hits: clientProjectionCacheHits, limit: CLIENT_PROJECTION_CACHE_MAX }
}

function writeStateFile(state) {
  // 规范化表是唯一写入目标。失败直接抛出（调用方有 cron 合并/看门狗保护）。
  if (!usingNormalized()) throw new Error('数据库未迁移到规范化 schema（需先跑 migrate-normalize + cutover）')
  return persistState(nodeDb(), state)
}

function pickDefined(obj) {
  const out = {}
  for (const [k, v] of Object.entries(obj ?? {})) if (v !== undefined) out[k] = v
  return out
}

/**
 * 合并模式的 state 推送（浏览器自动持久化用）：管理页常驻标签页可能拿着较旧的
 * 本地副本，整库覆盖会冲掉 cron/脚本在此期间写入的内容（曾多次发生 tickers 丢失）。
 * 逐专题合并：双方事件按 id 取并集（同 id 时浏览器已定义的字段优先，未定义的保留
 * 服务端值），标签/股票取并集，预测取较新的一份；显式删除经 removeStoryIds /
 * removeEventIds 传达，避免被并集"复活"。
 * 顺序：保持服务端既有专题顺序，浏览器新发现的专题追加在后。前端已改增量持久化
 * （只上报变化的专题），若以来报顺序为准会把变化专题挤到队首、打乱 position。
 * 信源注册表只增不删。
 */
function mergeStatePayload(current, incoming) {
  const removeStories = new Set(Array.isArray(incoming.removeStoryIds) ? incoming.removeStoryIds : [])
  const removeEvents = incoming.removeEventIds && typeof incoming.removeEventIds === 'object' ? incoming.removeEventIds : {}
  const curById = new Map((current.stories ?? []).map((s) => [s.id, s]))
  const mergedById = new Map()
  // 配套：同 id 编辑的入站版本权威化。事件被多个专题共享
  // （story_events 多对多，同一条事件挂在多个专题的 events 数组里）。浏览器编辑事件
  // 后只上报它所在专题的入站数组——若只合并本专题副本，persistState 遍历全部专题时，
  // 另一个专题持有的同 id 旧副本会在本专题之后把旧标题写回（共享事件旧副本覆写编辑，
  // HTTP 往返实测复现：POST 200 但 GET 复核标题未变）。收集「cur 已有同 id」的入站
  // 事件（= 存量事件的编辑）为权威版本，合并结束后应用到所有专题副本上。字段级合并
  // （后出现的入站版本按字段覆盖），与单专题合并语义（{...curEv, ...pickDefined(ev)}）
  // 同口径。新 id 事件不受影响（其他专题不可能持有，无需传播）。
  const editedById = new Map() // event id -> 权威版本（仅含入站 defined 字段）
  for (const inc of incoming.stories ?? []) {
    if (!inc?.id) continue
    if (removeStories.has(inc.id)) continue
    const cur = curById.get(inc.id)
    if (!cur) {
      mergedById.set(inc.id, inc)
      continue
    }
    const dropEv = new Set(Array.isArray(removeEvents[inc.id]) ? removeEvents[inc.id] : [])
    const curEvById = new Map((cur.events ?? []).map((e) => [e.id, e]))
    const events = []
    const evSeen = new Set()
    for (const ev of inc.events ?? []) {
      if (!ev?.id || dropEv.has(ev.id)) continue
      evSeen.add(ev.id)
      const curEv = curEvById.get(ev.id)
      if (curEv) {
        const defined = pickDefined(ev)
        editedById.set(ev.id, { ...(editedById.get(ev.id) ?? {}), ...defined })
        events.push({ ...curEv, ...defined })
      } else {
        events.push(ev)
      }
    }
    for (const ev of cur.events ?? []) {
      if (!ev?.id || evSeen.has(ev.id) || dropEv.has(ev.id)) continue
      events.push(ev)
    }
    // 预测取较新的一份；但服务端置信闸门（forecast=NULL + forecastGatedAt 冷却标记）晚于浏览器
    // 旧副本的 forecast.at 时保留 null——被闸掉的低置信预测绝不被管理员浏览器旧态复活
    // （否则闸门形同虚设：旧预测经 merge 又回到 forecast 列，且 forecastGatedAt 被旧态冲掉）。
    const incAt = inc.forecast?.at ? +new Date(inc.forecast.at) : 0
    const gatedAt = !cur.forecast?.at && cur.forecastGatedAt ? +new Date(cur.forecastGatedAt) : 0
    let mergedForecast
    if (gatedAt > 0 && gatedAt > incAt) {
      mergedForecast = undefined // 闸门优先：保留 null（forecastGatedAt 经 ...cur 透传，冷却不被破坏）
    } else {
      const forecasts = [cur.forecast, inc.forecast].filter((f) => f?.at)
      forecasts.sort((a, b) => +new Date(b.at) - +new Date(a.at))
      mergedForecast = forecasts[0]
    }
    // 分析卡取较新的一份：个股 analysis 由服务端 /api/story/analysis
    // 生成落 entities.analysis，浏览器本地副本只会**搬运**它（从不本地生成）。此前 analysis 随
    // pickDefined(inc) 无条件采用入站版本——而前端 requestForecast/runSweepStory 拿到新预测/新
    // 事件后会 persistNow 回传整条 story（newsStore.tsx「调用方需先 await persistNow」），
    // 携带的是浏览器**上次同步时**的旧 analysis → 服务端刚生成的新卡被旧卡顶回，表现为
    // 「POST 200 生成新卡但 /api/state 仍旧 at=旧值」（分析卡持久化失效）。
    // 口径与 forecast 同族：双侧有值取 .at 较新者；仅一侧有值取有值的一侧（无删除语义，
    // 前端没有清空 analysis 的入口）。绝不因旧副本回传而回退新卡。
    const curAnalysisAt = cur.analysis?.at ? +new Date(cur.analysis.at) : 0
    const incAnalysisAt = inc.analysis?.at ? +new Date(inc.analysis.at) : 0
    const mergedAnalysis = incAnalysisAt > curAnalysisAt ? inc.analysis : (cur.analysis ?? inc.analysis)
    mergedById.set(inc.id, {
      ...cur,
      ...pickDefined(inc),
      tags: [...new Set([...(cur.tags ?? []), ...(inc.tags ?? [])])],
      tickers: [...new Set([...(cur.tickers ?? []), ...(inc.tickers ?? [])])],
      events,
      forecast: mergedForecast,
      // 仅在有值时落键（双侧皆无 → 不发明 analysis 字段，合并结果形状与改动前逐键一致）
      ...(mergedAnalysis ? { analysis: mergedAnalysis } : {}),
    })
  }
  const stories = []
  for (const cur of current.stories ?? []) {
    if (removeStories.has(cur.id)) continue
    stories.push(mergedById.get(cur.id) ?? cur)
    mergedById.delete(cur.id)
  }
  for (const s of mergedById.values()) stories.push(s)
  // 配套第二遍：把权威编辑版本应用到所有专题副本（含未出现在入站里的专题）。
  // 单专题合并里已用过的副本无需再并（内容相同，重复应用幂等无害）。
  if (editedById.size) {
    for (const s of stories) {
      if (!Array.isArray(s.events)) continue
      for (let i = 0; i < s.events.length; i++) {
        const ev = s.events[i]
        if (ev?.id && editedById.has(ev.id)) s.events[i] = { ...ev, ...editedById.get(ev.id) }
      }
    }
  }
  const sourceIds = new Set((current.sources ?? []).map((s) => s.id))
  const sources = [...(current.sources ?? []), ...(incoming.sources ?? []).filter((s) => s?.id && !sourceIds.has(s.id))]
  // removeStoryIds 透传给 persistState：个股页不是 story 行（entities.tracked 控制可见性），
  // 仅靠 stories 数组缺席无法让它下线——persistState 据此把 stock-* 命中的实体 tracked 置 0。
  // removeEventIds 同样透传（Top）：上面的数组剔除只解决"合并结果"，
  // story_events/event_entities 的解除还需要「这是显式删除」这个信号——persistState 对声明
  // 命中的关联无条件解除，不受 lastRefreshed>0 门槛约束（该门槛只用于常规 reconcile 缺项，
  // 防空壳误删迁移关联，两种语义互不破坏）。
  const removeEventIdsOut = {}
  for (const [storyId, ids] of Object.entries(removeEvents)) {
    if (typeof storyId !== 'string' || !storyId) continue
    const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id))]
    if (list.length) removeEventIdsOut[storyId] = list
  }
  // ★ 删专题的「比对基线」：`current` 就是本函数
  //   读到的**读时快照**，把它当时存在的专题 id 一并透传给 persistState。
  //   为什么必须传：persistState 的删除循环是「凡不在入站 stories 数组里的专题一律 DELETE」
  //   （连带 story_events 的 ON DELETE CASCADE 把时间线关联一并销毁，且**不可重建**）。
  //   而本函数到写入之间隔着一次 read-modify-write：`POST /api/state` 先 readStateFile()
  //   再 persistState（实测 assembleState 一次 385–410 ms）。这个窗口内 cron 新建/发现出来的
  //   专题不在读时快照里、也不在浏览器入站数组里 ⇒ 会被当成「用户要删的」误删。
  //   传入基线后，persistState 只删「读的时候确实存在、但入站数组里没有」的专题——
  //   真正的用户删除照常生效，而窗口期内新增的专题（读时还不存在）**天然免于误删**。
  //   本仓没有版本号前置校验（未加 If-Match），基线是当前可得的最小充分信息。
  const observedStoryIds = (current.stories ?? []).map((s) => s?.id).filter((id) => typeof id === 'string' && id)
  return {
    stories,
    sources,
    meta: current.meta ?? {},
    removeStoryIds: [...removeStories],
    removeEventIds: removeEventIdsOut,
    observedStoryIds,
  }
}

function fileBytes(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function persistenceInfo() {
  const sqlite = ensureSqlite()
  return {
    storage: sqlite ? 'sqlite' : 'json',
    dbFile: sqlite ? DB_FILE.split('/').at(-1) : null,
    sqliteBin: sqlite ? SQLITE_BIN : null,
    fallbackFile: sqlite ? null : DATA_FILE.split('/').at(-1),
  }
}

function stateStats(state) {
  const stories = state.stories ?? []
  const events = stories.flatMap((s) => s.events ?? [])
  const images = events.filter((e) => e.imageUrl).length
  const tickers = new Set(stories.flatMap((s) => s.tickers ?? []))
  const stockStories = stories.filter((s) => storyKindOf(s) === 'stock').length
  const sqlite = ensureSqlite()
  const sqliteBytes = fileBytes(DB_FILE) + fileBytes(`${DB_FILE}-wal`) + fileBytes(`${DB_FILE}-shm`)
  return {
    stories: stories.length,
    events: events.length,
    majorEvents: events.filter((e) => e.major).length,
    imageEvents: images,
    imageCoveragePct: events.length ? Math.round((images / events.length) * 100) : 0,
    sources: (state.sources ?? []).length,
    tickers: tickers.size,
    stockStories,
    savedAt: state.savedAt ?? null,
    storage: sqlite ? 'sqlite' : 'json',
    bytes: sqlite ? sqliteBytes : fileBytes(DATA_FILE),
  }
}

export {
  SQLITE_BIN,
  DB_FILE,
  DATA_FILE,
  sqliteState,
  nodeDb,
  usingNormalized,
  sqlQuote,
  sqliteExec,
  sqliteJson,
  sqliteExecAsync,
  sqliteJsonAsync,
  normalizeState,
  ensureSqlite,
  ensureSqliteAsync,
  readStateFile,
  readStateFileCached,
  clientStateProjection,
  clientProjectionCacheStats,
  writeStateFile,
  pickDefined,
  mergeStatePayload,
  fileBytes,
  persistenceInfo,
  stateStats,
}
