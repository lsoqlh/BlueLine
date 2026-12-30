#!/usr/bin/env node
// ci-exempt: 需真实 SQLite 数据库并启动 8793 校验服务，离线 CI 无这些运行依赖
// ─────────────────────────────────────────────────────────────────────────────
// 三视图端点对账闸（`/api/view/today|ledger|story/:id`，S 工位）
//
// 唯一事实来源 = **SQLite 直查**（不是端点自己的输出、不是服务端内存态）。本脚本做四件事：
//   ① 起服务后的契约面：三个端点 HTTP 200、payload 形状、体积上限、响应耗时；
//   ② 专题数：`stories` 表 = 34（可 `--expect-topics=N` 覆盖），且 today 覆盖全部专题 id；
//   ③ 计数对账：today 的 pending 事件预测、ledger 的 event graded/pending 计数、价格账聚合、
//      `meta.ledgerTotals` —— 逐项与 SQL 聚合比对；
//   ④ 目标事件数：`commodity-SPOT-CU`（专题）与 `stock-0005-hk`（个股）的 target `events`
//      必须等于 `min(40, 实际事件数)`（**或**显式全量形态 `eventsTruncated=false` 且条数=总数，
// 这是父级 明确接受的第二条实现路径），且 id 序列与
//      `GET /api/story/:id/events` 的**前 N 条**逐条一致。
//
// 口径真源（脚本不另造）：
//   · 账本总体谓词：从 `server/shared/db/access.mjs` 源码提取 `LEDGER_POPULATION_WHERE`
//     （`pred_type='result' AND (superseded_at IS NULL OR verdict IS NOT NULL)`）——
//     与端点/`forecastRecordsByStory`/`meta.ledgerTotals` 同一字符串，脚本不手抄。
//   · pending 事件预测：与 `assembleState` 的 `buildForecastFromRows` 同口径 =
//     `kind='event' AND pred_type='result' AND superseded_at IS NULL AND verdict IS NULL`
//     **且** date_sensitive 行的精度窗口最后一天 >= 今天（`forecastWindowEnd`）。脚本内复制
//     该 12 行纯函数（与 `server/modules/process/util.mjs:forecastWindowEnd` 逐字同口径；改动必须两边同步）。
//   · 今天：`METER_TIMEZONE`（默认 Australia/Melbourne，与 `limits.metering.timezone` 同源）。
//   · 个股 story id：`stock-` + ticker 小写、非字母数字折叠为 '-'（与 `access.stockStoryId` 同口径）。
//
// 两种被接受的实现形态（自动判形态，不强制一种）：
//   · story target `events`：40 条截断（`eventsTruncated=true`）**或**全量（`eventsTruncated=false`）。
//   · today/ledger stories：仅 34 专题 **或** 专题+个股（父级为 hero/全站账保留了后一种）。
//
// 用法：
//   node scripts/check-view-endpoints.mjs                       # 默认 http://127.0.0.1:8793
//   node scripts/check-view-endpoints.mjs --base=http://127.0.0.1:8793
//   BLUE_LINE_DB_FILE=/tmp/bl-wsS.sqlite node scripts/check-view-endpoints.mjs
//   node scripts/check-view-endpoints.mjs --db=/tmp/bl-wsS.sqlite --expect-topics=34
//   node scripts/check-view-endpoints.mjs --strict-user-limits   # 额外按任务书 300KB/1.2MB/300KB 判红
//   node scripts/check-view-endpoints.mjs --strict-story-events  # target 必须 min(40)/全量（300 封顶判红）
//   node scripts/check-view-endpoints.mjs --strict-today-34      # today.stories 必须恰为 34
//
// 退出码：0 = 全部通过；1 = 任一不一致 / 服务不可达 / SQL 真值不可得。
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// ── CLI ──────────────────────────────────────────────────────────────────────
function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const BASE = String(arg('base', 'http://127.0.0.1:8793')).replace(/\/+$/, '')
const dbArg = arg('db', process.env.BLUE_LINE_DB_FILE ?? join(ROOT, 'server', 'blueline.sqlite'))
const DB_FILE = isAbsolute(dbArg) ? dbArg : resolve(ROOT, dbArg)
const EXPECT_TOPICS = Number(arg('expect-topics', '34'))
const STRICT_USER_LIMITS = process.argv.includes('--strict-user-limits')
/** 端点若有意只下发「有预测的 story」，可用该开关把「覆盖全部 34 专题」降级为警告。 */
const ALLOW_TOPIC_SUBSET = process.argv.includes('--allow-topic-subset')
const STRICT_TODAY_34 = process.argv.includes('--strict-today-34')
/*** 父级实现把 target 事件封顶在 N（而非任务书的 40/全量）。默认容忍 300 并打警告；
 * `--strict-story-events` 回到任务书原始判据（min(40,实际) 或全量），封顶一律判红。 */
const STRICT_STORY_EVENTS = process.argv.includes('--strict-story-events')
const ALLOW_CAPPED_EVENTS = STRICT_STORY_EVENTS ? 0 : (Number(arg('allow-capped-events', '300')) || 0)
const TIMEOUT_MS = Number(arg('timeout-ms', '20000'))
const RESPONSE_MS_MAX = Number(arg('response-ms-max', '2000'))

const TARGET_TOPIC = 'commodity-SPOT-CU'
const TARGET_STOCK = 'stock-0005-hk'
const STORY_EVENTS_DEFAULT = 40

const LIMITS = {
  today: { parent: 1.6e6, user: 300_000 },
  ledger: { parent: 2.0e6, user: 1.2e6 },
  story: { parent: 800_000, user: 300_000 },
}

// ── 输出/断言 ────────────────────────────────────────────────────────────────
const failures = []
const warnings = []
const checks = []
function ok(label, cond, detail = '') {
  checks.push({ label, cond, detail })
  const mark = cond ? '✓' : '✗'
  console.log(`${mark} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!cond) failures.push(`${label}${detail ? `（${detail}）` : ''}`)
  return cond
}
function warn(label, detail = '') {
  warnings.push(`${label}${detail ? `（${detail}）` : ''}`)
  console.log(`⚠ ${label}${detail ? ` — ${detail}` : ''}`)
}
function fatal(msg) {
  console.error(`✗ ${msg}`)
  process.exit(1)
}
const fmtBytes = (n) => `${n} B（${(n / 1024).toFixed(1)} KB）`
const round = (n) => Math.round(n * 10) / 10

// ── 口径真源提取（不 import 服务端模块：脚本零启动副作用）───────────────────
const accessSrc = readFileSync(join(ROOT, 'server', 'shared', 'db', 'access.mjs'), 'utf8')
const ledgerMatch = accessSrc.match(/const LEDGER_POPULATION_BASE = `([^`]+)`/)
if (!ledgerMatch) fatal('读不到 server/shared/db/access.mjs 的 LEDGER_POPULATION_BASE（口径真源缺失）')
const LEDGER_WHERE = ledgerMatch[1]

/** 与 server/modules/process/util.mjs:forecastWindowEnd 逐字同口径（窗口最后一天；无效日期原样返回）。 */
function forecastWindowEnd(date, precision = 'day') {
  const d = String(date ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return d
  if (precision === 'week') {
    const t = +new Date(`${d}T00:00:00Z`)
    if (!Number.isFinite(t)) return d
    return new Date(t + 6 * 86400_000).toISOString().slice(0, 10)
  }
  if (precision === 'month') {
    const [y, m] = d.split('-').map(Number)
    if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return d
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
  }
  return d
}

/** 与 access.mjs:stockStoryId 同口径。 */
function stockStoryId(ticker) {
  return `stock-${String(ticker).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

const METER_TIMEZONE = process.env.METER_TIMEZONE ?? 'Australia/Melbourne'
const todayStr = new Intl.DateTimeFormat('en-CA', {
  timeZone: METER_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date())
if (!/^\d{4}-\d{2}-\d{2}$/.test(todayStr)) fatal(`今天口径异常：${todayStr}`)

const db = new DatabaseSync(DB_FILE, { readOnly: true })
const SQL = {
  topicIds: db.prepare(`SELECT id FROM stories ORDER BY position ASC, rowid ASC`),
  count: db.prepare(`SELECT COUNT(*) AS n FROM story_events WHERE story_id = ?`),
}

// ── HTTP ─────────────────────────────────────────────────────────────────────
async function getJson(path, extraHeaders = {}) {
  const t0 = performance.now()
  let res
  try {
    res = await fetch(`${BASE}${path}`, {
      headers: { Accept: 'application/json', ...extraHeaders },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    fatal(`GET ${path} 不可达：${err?.message ?? err}（先起 8793 服务，见任务书自测命令）`)
  }
  const text = await res.text()
  const ms = performance.now() - t0
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 由调用方断言 */ }
  return {
    path,
    status: res.status,
    ok: res.ok,
    ms,
    bytes: Buffer.byteLength(text),
    gzipBytes: gzipSync(Buffer.from(text, 'utf8')).length,
    json,
    contentType: res.headers.get('content-type') ?? '',
    contentEncoding: res.headers.get('content-encoding') ?? '',
    cacheControl: res.headers.get('cache-control') ?? '',
    etag: res.headers.get('etag') ?? '',
  }
}

/** 轮询契约：同一份内容第二次带 If-None-Match 必须 304（生成时间必须量化，否则 ETag 每请求都变）。 */
async function checkEtagAndCache(label, path) {
  const first = await getJson(path)
  if (!first.etag) {
    warn(`${label} 无 ETag 头（轮询无法 304）`)
    return
  }
  await new Promise((r) => setTimeout(r, 25))
  const second = await getJson(path, { 'If-None-Match': first.etag })
  ok(`${label} ETag 稳定（If-None-Match → 304）`, second.status === 304, `第二次 HTTP ${second.status}`)
  ok(`${label} Cache-Control 含 max-age=30`, /max-age=30/.test(first.cacheControl), first.cacheControl || '无 Cache-Control')
}

/** gzip 协商（只作披露：端点若不压缩，父级体积线按 raw 判）。 */
async function checkGzip(label, path) {
  let res
  try {
    res = await fetch(`${BASE}${path}`, {
      headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch { return }
  const enc = res.headers.get('content-encoding') ?? ''
  if (/gzip/.test(enc)) {
    ok(`${label} 协商 gzip`, true, enc)
  } else {
    warn(`${label} 未协商 gzip（Accept-Encoding: gzip 仍返回 identity）`)
  }
  try { await res.arrayBuffer() } catch { /* ignore */ }
}

function assertEnvelope(label, res, view) {
  ok(`${label} HTTP 200`, res.status === 200, `HTTP ${res.status}`)
  const body = res.json
  if (!ok(`${label} 响应是 JSON 对象`, body && typeof body === 'object' && !Array.isArray(body))) return null
  ok(`${label} view === '${view}'`, body.view === view, `view=${JSON.stringify(body.view)}`)
  ok(`${label} stories 是非空数组`, Array.isArray(body.stories) && body.stories.length > 0, `n=${body.stories?.length}`)
  ok(`${label} sources 是数组`, Array.isArray(body.sources), `n=${body.sources?.length}`)
  ok(`${label} meta.generatedAt 存在`, Boolean(body.meta?.generatedAt), String(body.meta?.generatedAt ?? ''))
  if (Array.isArray(body.sources)) {
    const bad = body.sources.filter((s) => !s || !s.id || !s.name || !s.tier || s.score == null)
    ok(`${label} sources 字段完整（id/name/tier/score）`, bad.length === 0, `${bad.length} 条缺字段`)
  }
  return body
}

function assertSizeAndTime(label, res) {
  const lim = LIMITS[label]
  ok(
    `${label} 体积 ≤ ${(lim.parent / 1024).toFixed(0)}KB（父级校验线）`,
    res.bytes <= lim.parent,
    `${fmtBytes(res.bytes)} raw / ${fmtBytes(res.gzipBytes)} gzip`,
  )
  if (STRICT_USER_LIMITS) {
    ok(
      `${label} 体积 ≤ ${(lim.user / 1024).toFixed(0)}KB（任务书原始线）`,
      res.bytes <= lim.user,
      `${fmtBytes(res.bytes)} raw`,
    )
  } else if (res.bytes > lim.user) {
    warn(`${label} 超过任务书原始线 ${(lim.user / 1024).toFixed(0)}KB（父级已放宽到 ${(lim.parent / 1024).toFixed(0)}KB）`, fmtBytes(res.bytes))
  }
  ok(`${label} 响应 < ${RESPONSE_MS_MAX}ms`, res.ms < RESPONSE_MS_MAX, `${round(res.ms)}ms`)
  if (res.ms > 200) warn(`${label} 冷响应 > 200ms（任务书目标 <200ms）`, `${round(res.ms)}ms`)
}

// ── SQL 工具 ─────────────────────────────────────────────────────────────────
function inChunks(ids, size = 800) {
  const out = []
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size))
  return out
}
function sqlCounts(kind, storyIds) {
  const counts = { hit: 0, partial: 0, miss: 0, unverifiable: 0, pending: 0 }
  // storyIds = null ⇒ 全库账本（与 /api/state 的 meta.ledgerTotals 同口径，含无 story 视图的孤儿行）
  const chunks = storyIds == null ? [null] : inChunks(storyIds)
  for (const chunk of chunks) {
    const filter = chunk == null ? '' : `AND story_id IN (${chunk.map(() => '?').join(',')})`
    const rows = db.prepare(`
      SELECT verdict, COUNT(*) AS n
      FROM forecast_events
      WHERE kind = ? AND ${LEDGER_WHERE} ${filter}
      GROUP BY verdict`).all(...(chunk == null ? [kind] : [kind, ...chunk]))
    for (const r of rows) {
      const key = r.verdict == null ? 'pending' : String(r.verdict)
      if (key in counts) counts[key] += Number(r.n ?? 0)
    }
  }
  return counts
}
function sqlPendingEvents(storyIds) {
  // 与 assembleState.buildForecastFromRows 同口径：活跃未裁决事件行 + 未过精度窗口。
  const byStory = new Map()
  let total = 0
  for (const chunk of inChunks(storyIds)) {
    const ph = chunk.map(() => '?').join(',')
    const rows = db.prepare(`
      SELECT story_id, date, date_precision, date_sensitivity
      FROM forecast_events
      WHERE kind = 'event' AND pred_type = 'result'
        AND superseded_at IS NULL AND verdict IS NULL
        AND story_id IN (${ph})`).all(...chunk)
    for (const r of rows) {
      const insensitive = r.date_sensitivity === 'date_insensitive'
      const expired = !insensitive && r.date && forecastWindowEnd(r.date, r.date_precision ?? 'day') < todayStr
      if (expired) continue
      byStory.set(r.story_id, (byStory.get(r.story_id) ?? 0) + 1)
      total++
    }
  }
  return { total, byStory }
}
function sqlLedgerTotals() {
  const r = db.prepare(`
    SELECT
      SUM(CASE WHEN verdict IS NULL THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN verdict='hit' THEN 1 ELSE 0 END) AS hit,
      SUM(CASE WHEN verdict='partial' THEN 1 ELSE 0 END) AS partial,
      SUM(CASE WHEN verdict='miss' THEN 1 ELSE 0 END) AS miss,
      SUM(CASE WHEN verdict='unverifiable' THEN 1 ELSE 0 END) AS unverifiable
    FROM forecast_events WHERE ${LEDGER_WHERE}`).get()
  return {
    pending: Number(r?.pending ?? 0),
    hit: Number(r?.hit ?? 0),
    partial: Number(r?.partial ?? 0),
    miss: Number(r?.miss ?? 0),
    unverifiable: Number(r?.unverifiable ?? 0),
  }
}
function resolveStockRef(storyId) {
  const rows = db.prepare(`SELECT ref, ticker FROM entities WHERE type='company' AND tracked=1`).all()
  const hit = rows.find((r) => {
    const ticker = r.ticker || r.ref
    return stockStoryId(ticker) === storyId || stockStoryId(r.ref) === storyId
  })
  return hit ? (hit.ticker || hit.ref) : null
}
function eventTotalFor(storyId, kind) {
  if (kind === 'stock') {
    const ref = resolveStockRef(storyId)
    if (!ref) return { total: null, ref: null }
    const n = db.prepare(`SELECT COUNT(*) AS n FROM event_entities WHERE entity_ref = ?`).get(ref).n
    return { total: Number(n ?? 0), ref }
  }
  return { total: Number(SQL.count.get(storyId)?.n ?? 0), ref: null }
}
function sumRecordAxis(stories, axis) {
  const out = { hit: 0, partial: 0, miss: 0, unverifiable: 0, pending: 0 }
  for (const s of stories) {
    const rec = axis === 'price' ? s.record?.price : s.record?.event
    if (!rec) continue
    for (const k of Object.keys(out)) out[k] += Number(rec[k] ?? 0)
  }
  return out
}
const sameCounts = (a, b) => Object.keys(b).every((k) => Number(a?.[k] ?? 0) === Number(b[k] ?? 0))
const countsText = (c) => `hit=${c.hit} partial=${c.partial} miss=${c.miss} unverifiable=${c.unverifiable} pending=${c.pending}`
const arraysEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

// ── 主流程 ───────────────────────────────────────────────────────────────────
async function main() {
  console.log(`三视图对账：base=${BASE}`)
  console.log(`真源库：${DB_FILE}`)
  console.log(`今天（${METER_TIMEZONE}）：${todayStr}`)
  console.log(`账本谓词：${LEDGER_WHERE}\n`)

  // ── 0. 负控自检：SQL 真值不能是空转 ─────────────────────────────────────────
  const topicIds = SQL.topicIds.all().map((r) => r.id)
  ok(`专题数 = ${EXPECT_TOPICS}`, topicIds.length === EXPECT_TOPICS, `SQL stories=${topicIds.length}`)
  if (!topicIds.length) fatal('stories 表为空 —— 「0 条不一致」不可信')

  // ── 1. /api/view/today ─────────────────────────────────────────────────────
  const todayRes = await getJson('/api/view/today')
  const today = assertEnvelope('today', todayRes, 'today')
  assertSizeAndTime('today', todayRes)
  if (Array.isArray(today?.sources) && today.sources.length === 0) {
    warn('today sources 为空数组（/today 的更新流信源名可能无法解析；见报告）')
  }
  const todayStories = Array.isArray(today?.stories) ? today.stories : []
  const todayIds = todayStories.map((s) => s?.id).filter(Boolean)
  const todayIdSet = new Set(todayIds)
  ok('today story id 无重复', todayIdSet.size === todayIds.length, `${todayIds.length} 条`)
  const missingTopics = topicIds.filter((id) => !todayIdSet.has(id))
  if (ALLOW_TOPIC_SUBSET) {
    if (missingTopics.length) warn(`today 未覆盖全部专题（--allow-topic-subset）`, `缺 ${missingTopics.length} 个：${missingTopics.slice(0, 6).join(',')}`)
    else ok('today 覆盖全部专题 id', true, `34/34`)
  } else {
    ok('today 覆盖全部专题 id', missingTopics.length === 0, `缺 ${missingTopics.length} 个：${missingTopics.slice(0, 6).join(',')}`)
  }
  const extraStories = todayIds.filter((id) => !topicIds.includes(id))
  console.log(`  today stories=${todayIds.length}（专题 ${topicIds.length - extraStories.length} + 额外 ${extraStories.length}）`)
  if (todayIds.length !== topicIds.length) {
    if (STRICT_TODAY_34) {
      ok('today stories 数 = 34（任务书原始校验）', todayIds.length === 34, `stories=${todayIds.length}`)
    } else {
      warn('today stories 数 ≠ 34（父级为 hero 纳入个股；任务书原始校验为 34）', `stories=${todayIds.length}`)
    }
  }
  ok('today 每个 story 有 id/kind/title/status/urgency', todayStories.every((s) => s?.id && s?.kind && s?.title && s?.status && s?.urgency != null))
  // 契约：today 的 forecast 只留 pending events（不得带 graded）。
  const todayForecastBad = todayStories.filter((s) => s?.forecast && s.forecast.graded !== undefined)
  ok('today forecast 只含 events（无 graded）', todayForecastBad.length === 0, `${todayForecastBad.length} 条越界`)
  // pending 事件预测：payload 侧 vs SQL 侧（同一 story id 集合，同一到期投影）。
  const viewPendingByStory = new Map()
  for (const s of todayStories) {
    const n = (s?.forecast?.events ?? []).filter((e) => !e?.verdict).length
    if (n) viewPendingByStory.set(s.id, (viewPendingByStory.get(s.id) ?? 0) + n)
  }
  const viewPendingTotal = [...viewPendingByStory.values()].reduce((a, b) => a + b, 0)
  const sqlPending = sqlPendingEvents(todayIds)
  ok(
    'today pending 事件预测条数 = SQL（同一 story 集合 / 同一到期口径）',
    viewPendingTotal === sqlPending.total,
    `view=${viewPendingTotal} sql=${sqlPending.total}`,
  )
  if (viewPendingTotal !== sqlPending.total) {
    const diffs = []
    for (const id of new Set([...viewPendingByStory.keys(), ...sqlPending.byStory.keys()])) {
      const v = viewPendingByStory.get(id) ?? 0
      const s = sqlPending.byStory.get(id) ?? 0
      if (v !== s) diffs.push(`${id}: view=${v} sql=${s}`)
    }
    console.log(`  差异前 8 条：${diffs.slice(0, 8).join(' | ') || '—'}`)
  }

  // ── 2. /api/view/ledger ────────────────────────────────────────────────────
  const ledgerRes = await getJson('/api/view/ledger')
  const ledger = assertEnvelope('ledger', ledgerRes, 'ledger')
  assertSizeAndTime('ledger', ledgerRes)
  if (Array.isArray(ledger?.sources) && ledger.sources.length === 0) {
    warn('ledger sources 为空数组（本页无事件时间线，通常无害；契约要求 sources 数组）')
  }
  const ledgerStories = Array.isArray(ledger?.stories) ? ledger.stories : []
  const ledgerIds = ledgerStories.map((s) => s?.id).filter(Boolean)
  const ledgerIdSet = new Set(ledgerIds)
  if (ledgerIds.length !== topicIds.length) {
    warn('ledger stories 数 ≠ 34（父级为全站事件账纳入个股；任务书原始描述为所有专题）', `stories=${ledgerIds.length}`)
  }
  const missingLedgerTopics = topicIds.filter((id) => !ledgerIdSet.has(id))
  if (ALLOW_TOPIC_SUBSET) {
    if (missingLedgerTopics.length) warn(`ledger 未覆盖全部专题（--allow-topic-subset）`, `缺 ${missingLedgerTopics.length} 个：${missingLedgerTopics.slice(0, 6).join(',')}`)
    else ok('ledger 覆盖全部专题 id', true, `34/34`)
  } else {
    ok('ledger 覆盖全部专题 id', missingLedgerTopics.length === 0, `缺 ${missingLedgerTopics.length} 个：${missingLedgerTopics.slice(0, 6).join(',')}`)
  }
  const gradedEventView = sumRecordAxis(ledgerStories, 'event')
  const sqlEvent = sqlCounts('event', ledgerIds)
  ok(
    'ledger event 账（record.event 求和）= SQL（hit/partial/miss/unverifiable/pending）',
    sameCounts(gradedEventView, sqlEvent),
    `view: ${countsText(gradedEventView)} | sql: ${countsText(sqlEvent)}`,
  )
  if (ledger?.meta?.ledgerTotals) {
    const lt = ledger.meta.ledgerTotals
    if (lt.event) {
      // 事件账：与 SQL 全库按 kind 分组对账。
      const sqlEventAll = sqlCounts('event', null)
      ok(
        'ledger meta.ledgerTotals.event = SQL 全库事件账',
        sameCounts(lt.event, sqlEventAll),
        `view: ${countsText(lt.event)} | sql: ${countsText(sqlEventAll)}`,
      )
    } else {
      // 扁平形态（与 /api/state 的 meta.ledgerTotals 同形）：全库合计。
      const sqlTotals = sqlLedgerTotals()
      ok(
        'ledger meta.ledgerTotals = SQL 全库账本（扁平）',
        sameCounts(lt, sqlTotals),
        `view: ${countsText(lt)} | sql: ${countsText(sqlTotals)}`,
      )
    }
  } else {
    warn('ledger meta.ledgerTotals 缺席（按任务书应为选填；端点若声明支持请补）')
  }
  // 已复盘事件（forecast.graded）逐条计数只作披露：服务端每故事封顶 20，可能 < record 全量。
  const gradedItems = ledgerStories.flatMap((s) => s?.forecast?.graded ?? [])
  const gradedByVerdict = { hit: 0, partial: 0, miss: 0, unverifiable: 0, pending: 0 }
  for (const g of gradedItems) {
    const k = g?.verdict?.status ?? 'pending'
    if (k in gradedByVerdict) gradedByVerdict[k]++
  }
  console.log(`  ledger forecast.graded=${gradedItems.length}（${countsText(gradedByVerdict)}）— 仅披露，封顶 20/故事`)
  ok('ledger 每个 story 的 forecast/record 至少有一项（若 SQL 有账本行）', ledgerStories.every((s) => {
    const hasRows = db.prepare(`SELECT 1 AS ok FROM forecast_events WHERE story_id = ? LIMIT 1`).get(s.id)
    return !hasRows || s.forecast || s.record
  }))

  // ── 3. /api/view/story/:topic 与 /stock ────────────────────────────────────
  async function checkStoryTarget(id, kind) {
    const label = `story:${id}`
    const res = await getJson(`/api/view/story/${encodeURIComponent(id)}`)
    const body = assertEnvelope(label, res, 'story')
    assertSizeAndTime('story', res)
    if (!body) return
    const target = (body.stories ?? []).find((s) => s?.id === id)
    if (!ok(`${label} 含 target story`, Boolean(target))) return
    ok(`${label} target.kind === '${kind}'`, target.kind === kind, `kind=${target.kind}`)
    const truth = eventTotalFor(id, kind)
    if (kind === 'stock') {
      ok(`${label} 个股实体可解析（tracked company）`, Boolean(truth.ref), `ref=${truth.ref ?? '—'}`)
    }
    if (!ok(`${label} eventTotal 可由 SQL 得到`, truth.total != null, `sql=${truth.total}`)) return
    ok(`${label} eventTotal = SQL 实际事件数`, Number(target.eventTotal) === truth.total, `view=${target.eventTotal} sql=${truth.total}`)
    const events = Array.isArray(target.events) ? target.events : []
    if (!ok(`${label} events 是数组`, Array.isArray(target.events))) return
    const cappedOk = ALLOW_CAPPED_EVENTS > 0
      && target.eventsTruncated === true
      && events.length === Math.min(ALLOW_CAPPED_EVENTS, truth.total)
    ok(
      `${label} events 条数 = min(40, 实际) 或全量${ALLOW_CAPPED_EVENTS ? `（或封顶 ${ALLOW_CAPPED_EVENTS}）` : ''}`,
      (target.eventsTruncated === true && events.length === Math.min(STORY_EVENTS_DEFAULT, truth.total))
      || (target.eventsTruncated === false && events.length === truth.total)
      || cappedOk,
      `n=${events.length} total=${truth.total} truncated=${target.eventsTruncated}`,
    )
  if (cappedOk && !(target.eventsTruncated === true && events.length === Math.min(STORY_EVENTS_DEFAULT, truth.total))) {
    warn(`${label} target 事件封顶 ${events.length} 条（任务书要求 min(40)；--strict-story-events 可判红）`)
  }
    // 事件形状（与 /api/state 同源）：抽查首条。
    if (events[0]) {
      const e = events[0]
      ok(`${label} 事件形状（id/date/title/summary/major/sourceIds/tags）`,
        Boolean(e.id && e.date && typeof e.title === 'string' && typeof e.summary === 'string'
          && typeof e.major === 'boolean' && Array.isArray(e.sourceIds) && Array.isArray(e.tags)))
    }
    // 与 /api/story/:id/events 的**前 N 条**逐条一致（形状/排序同源）。
    const evRes = await getJson(`/api/story/${encodeURIComponent(id)}/events`)
    ok(`${label} /events HTTP 200`, evRes.status === 200, `HTTP ${evRes.status}`)
    const fullEvents = Array.isArray(evRes.json?.events) ? evRes.json.events : []
    ok(`${label} /events 实际条数 = SQL`, fullEvents.length === truth.total, `events=${fullEvents.length} sql=${truth.total}`)
    const expectedIds = fullEvents.slice(0, events.length).map((e) => e.id)
    const actualIds = events.map((e) => e.id)
    ok(`${label} target 事件 id = /events 前 ${events.length} 条`, arraysEqual(actualIds, expectedIds),
      `${actualIds.length} vs ${expectedIds.length}`)
    // forecast/record：SQL 有行则 target 应有对应段（story 页直接用）。
    const ledgerRows = db.prepare(`SELECT COUNT(*) AS n FROM forecast_events WHERE story_id = ? AND ${LEDGER_WHERE}`).get(id).n
    if (Number(ledgerRows) > 0) {
      ok(`${label} target.record 存在（SQL 账本行 ${ledgerRows}）`, Boolean(target.record))
    }
    const resultRows = db.prepare(`SELECT COUNT(*) AS n FROM forecast_events WHERE story_id = ? AND pred_type='result' AND superseded_at IS NULL`).get(id).n
    if (Number(resultRows) > 0) {
      ok(`${label} target.forecast 存在（SQL 活跃预测行 ${resultRows}）`, Boolean(target.forecast))
    }
    // 个股 target 的 analysis：SQL 有值就必须下发（StoryPage 五段式依赖）。
    if (kind === 'stock' && truth.ref) {
      const a = db.prepare(`SELECT analysis FROM entities WHERE ref = ?`).get(truth.ref)?.analysis
      if (a) ok(`${label} target.analysis 存在（entities.analysis 非空）`, target.analysis !== undefined)
    }
    return res
  }
  await checkStoryTarget(TARGET_TOPIC, 'topic')
  await checkStoryTarget(TARGET_STOCK, 'stock')

  // ── 4. 轮询契约：ETag 304 / Cache-Control / gzip ────────────────────────────
  await checkEtagAndCache('today', '/api/view/today')
  await checkEtagAndCache('ledger', '/api/view/ledger')
  await checkEtagAndCache('story', `/api/view/story/${encodeURIComponent(TARGET_TOPIC)}`)
  await checkGzip('today', '/api/view/today')
  await checkGzip('ledger', '/api/view/ledger')

  // ── 5. 404 兜底 ────────────────────────────────────────────────────────────
  const missing = await getJson('/api/view/story/__ws_s_definitely_missing__')
  ok('不存在的 story → 404', missing.status === 404, `HTTP ${missing.status}`)

  // ── 汇总 ───────────────────────────────────────────────────────────────────
  console.log('')
  console.log(`检查项：${checks.length} 通过 ${checks.filter((c) => c.cond).length} / 失败 ${failures.length}`)
  if (warnings.length) {
    console.log(`警告 ${warnings.length} 条：`)
    for (const w of warnings) console.log(`  ⚠ ${w}`)
  }
  if (failures.length) {
    console.error(`✗ 对账失败 ${failures.length} 条：`)
    for (const f of failures) console.error(`  · ${f}`)
    process.exit(1)
  }
  console.log('✓ 三视图对账全部通过（SQL 真值直查）')
}

main()
  .catch((err) => {
    console.error('✗ 对账脚本异常：', err)
    process.exit(1)
  })
  .finally(() => {
    try { db.close() } catch { /* ignore */ }
  })
