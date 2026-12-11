// 到期提醒 + 周报（留存闭环）。
//
// 目标：把"预测到期 → 回来裁决"这条账本循环闭合。MVP 全部可 dry-run：
//   · GET /api/reminders?account=...  只读，返回未来 7 天待验证的事件预测（不落库）；
//   · GET /api/digest/weekly          只读，返回最近 7 天回顾；
//   · cron 每日本地 08:00 后首个 tick 触发 maybeRunReminders；
//   · cron 每周一本地 09:00 后首个 tick 触发 maybeRunWeeklyDigest。
//
// 账号→专题的桥（重要，且与任务书原文有出入）：
//   服务端 watchlists 表实际存的是「自选个股清单」（tickers JSON），不是 followed story ids
//   （follows 目前只在本机 localStorage）。因此本模块把每个 ticker 映射为个股虚拟专题 id
//   （stockStoryId，与 assembleState 同一函数），同时兼容 ticker 列表里直接放 story id
//   （带 stock-/commodity-/IDX-/topic- 等前缀，或 `story:<id>`）；这样服务端现有数据就能
//   产出到期提醒，未来若把 follows 同步上云也无需改本文件。任务书"watchlists(account PK,
//   payload)"是旧模型描述，以本注释为准。
//
// 邮件通道（必读）：
// server/alerting.mjs 已在移除 SMTP 通道（文件头原话："SMTP 邮件通道已移除，
// 只保留飞书 webhook"），因此**没有可复用的 SMTP helper**。本又是"绝不发真实邮件"的
//   MVP，故这里只实现 dry-run 投递：写 server/reminder-log.json（gitignored）+ console.log，
//   记录 sent:false。即使环境里存在 SMTP 变量，也**不会**发送——这是有意的安全边界，
//   不是 TODO；将来若要真发，必须另行实现经过测试的 SMTP 客户端并显式关掉 dry-run。

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from '../../shared/env.mjs'
import { nodeDb } from '../../shared/state-store.mjs'
import { stockStoryId } from '../../shared/db/access.mjs'
import { STOCK_TOPICS, makeStockTopicStory } from '../process/stock-topics.mjs'
import { accountHashFromAny, ensureAccountsTable, parseFollows, parsePrefs } from './accounts-api.mjs'

loadEnv()

const __dirname = dirname(fileURLToPath(import.meta.url))
const REMINDER_LOG_FILE = () => process.env.BLUE_LINE_REMINDER_LOG ?? join(__dirname, '..', '..', 'reminder-log.json')
const SITE_URL = () => (process.env.BLUE_LINE_SITE_URL ?? 'https://example.com').replace(/\/+$/, '')
const REMINDER_LOG_LIMIT = 200

export const REMINDER_WINDOW_DAYS = 7

// 进程内日期标记（不写 state.meta：避免与 cron tick 尾部的整库写回耦合；进程重启后
// 当日重跑一次是可接受的，反而能补上"重启错过了 08:00 tick"的情况）。
let lastReminderDay = ''
let lastDigestWeek = ''

function localDateKey(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function yieldToLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function chunk(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/**
 * 账号哈希 → 候选 story id 集合 = follows（关注专题，服务端新同步）∪ watchlists 推导出的
 * 个股虚拟专题。查询时只保留 forecast_events 里真实存在的 id（不存在的 id 不会产生噪音）。
 *
 * ⚠ follows 目前由前端在登录态下推送到 accounts.follows（见 src/modules/present/pages/WatchlistPage.tsx）。
 * accounts 表不存在/旧版无 follows 列时静默跳过，不影响自选个股提醒。
 */
export function collectStoryIdsForAccount(db, accountHash) {
  const ids = new Set()

  try {
    const account = db.prepare(`SELECT follows FROM accounts WHERE account_hash=?`).get(accountHash)
    for (const id of parseFollows(account?.follows)) ids.add(id)
  } catch { /* accounts 表未建/旧 schema：无 follows 可读 */ }

  let rows = []
  try {
    rows = db.prepare(`SELECT id, name, tickers FROM watchlists WHERE account=?`).all(accountHash)
  } catch {
    rows = []
  }
  for (const row of rows) {
    let tickers = []
    try {
      const parsed = JSON.parse(row.tickers ?? '[]')
      if (Array.isArray(parsed)) tickers = parsed
    } catch { /* 坏 JSON 跳过该清单 */ }
    for (const raw of tickers) {
      const value = String(raw ?? '').trim()
      if (!value) continue
      if (value.startsWith('story:')) {
        const id = value.slice(6).trim()
        if (id) ids.add(id)
        continue
      }
      // 已知 story id 前缀 → 原样收；其余按 ticker 映射成个股虚拟专题 id。
      // 不把 ticker 本身当 story id（否则 storyCount/查询参数会掺入噪音）。
      if (/^(stock|commodity|IDX|topic|macro|index)-/i.test(value)) {
        ids.add(value)
      } else {
        ids.add(stockStoryId(value))
      }
    }
  }
  return ids
}

/** story id → 展示标题（与 assembleState 的个股标题规则逐字同源：STOCK_TOPICS 优先、实体名兜底）。 */
function titlesForStoryIds(db, storyIds) {
  const ids = [...storyIds]
  const titles = new Map()
  if (!ids.length) return titles

  try {
    for (const part of chunk(ids, 400)) {
      const placeholders = part.map(() => '?').join(',')
      const rows = db.prepare(`SELECT id, title FROM stories WHERE id IN (${placeholders})`).all(...part)
      for (const row of rows) titles.set(row.id, row.title)
    }
  } catch { /* stories 不可读时退回 id */ }

  const wantedStock = new Set(ids.filter((id) => id.startsWith('stock-')))
  if (wantedStock.size) {
    try {
      const entities = db.prepare(`SELECT ref, ticker, name, name_zh FROM entities WHERE type='company'`).all()
      for (const ent of entities) {
        const ticker = ent.ticker || ent.ref
        if (!ticker) continue
        const storyId = stockStoryId(ticker)
        if (!wantedStock.has(storyId) || titles.has(storyId)) continue
        const info = STOCK_TOPICS[ticker]
        const base = info ? makeStockTopicStory(ticker, info, storyId) : null
        titles.set(storyId, base?.title ?? `${ent.name_zh || ent.name || ticker}（${ticker}）个股动态`)
      }
    } catch { /* entities 不可读时退回 id */ }
  }
  return titles
}

/**
 * 账号的未来 7 天到期列表（只读）。
 * 口径：
 *   · forecast_events.kind='event' AND pred_type='result'（"事件预测"；价格预测不进来）；
 *   · verdict IS NULL AND superseded_at IS NULL（活跃待验证行；被改口替换的旧行不提醒）；
 *   · 日期窗口 = 本地今天 ~ 本地今天+7 天（双闭，0–7 天）；
 *   · 同一 story 多条预测逐条返回（用户要看到每一条待裁决的预测）。
 */
export function buildDueItems(db, accountHash, now = Date.now()) {
  const ids = collectStoryIdsForAccount(db, accountHash)
  if (!ids.size) return []
  const titleById = titlesForStoryIds(db, ids)
  // 窗口以**传入的 now 的本地日**为准（不是 SQLite 的 date('now')）：
  // 这样 maybeRunReminders({now}) 的 dry-run 自测可用模拟时间，且与 cron 的本地 08:00 口径一致。
  const today = localDateKey(new Date(now))
  const rows = db.prepare(`
    SELECT fe.story_id AS storyId,
           fe.title AS forecastTitle,
           fe.date AS date
    FROM forecast_events fe
    WHERE fe.story_id IN (${[...ids].map(() => '?').join(',')})
      AND fe.kind='event'
      AND fe.pred_type='result'
      AND fe.verdict IS NULL
      AND fe.superseded_at IS NULL
      AND fe.date >= ?
      AND fe.date <= date(?, '+${REMINDER_WINDOW_DAYS} day')
    ORDER BY fe.date ASC, fe.story_id ASC, fe.id ASC
  `).all(...ids, today, today)
  return rows.map((row) => ({
    storyId: row.storyId,
    title: titleById.get(row.storyId) ?? row.storyId,
    date: row.date,
    daysLeft: Math.round((Date.parse(`${row.date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400_000),
    forecastTitle: row.forecastTitle,
  }))
}

/**
 * 最近 7 天回顾（只读）。
 *
 * 口径：
 *   · newEvents = 最近 7 天**入库**的事件（events.created_at），不是新闻发生日期（date）。
 *   · topStories = 最近 7 天入库事件按 story_events 归属计数，Top 5（专题行来自 stories 表；
 *     个股虚拟专题不在 stories 表，故不会出现在榜上——它们走"到期提醒"那条账本线）。
 *   · graded = 最近 7 天 verdict_at 落在窗口内的 hit/miss/partial；pending = 当前活跃待验证。
 *   · storyIds 传入时（账号视图/周报邮件）所有计数都收敛到
 *     follows ∪ watchlists 推导出的 story 集合；不存在的 id 自然不产生行。
 *     传 null = 全站口径（GET /api/digest/weekly 默认行为）。
 */
export function buildWeeklyDigest(db, now = Date.now(), { storyIds = null } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now)
  const sinceIso = new Date(nowMs - 7 * 86400_000).toISOString()
  const scoped = storyIds !== null
  const ids = scoped ? [...new Set([...storyIds].filter((id) => typeof id === 'string' && id))] : []
  const placeholders = ids.map(() => '?').join(',')

  // 账号 story 集合里，专题走 story_events、个股虚拟专题走 event_entities（ticker ref）。
  const topicIds = ids.filter((id) => !id.startsWith('stock-'))
  const stockIds = new Set(ids.filter((id) => id.startsWith('stock-')))
  const stockRefs = []
  if (stockIds.size) {
    try {
      const entities = db.prepare(`SELECT ref, ticker FROM entities WHERE type='company'`).all()
      for (const ent of entities) {
        const ticker = ent.ticker || ent.ref
        if (ticker && stockIds.has(stockStoryId(ticker))) stockRefs.push(ticker)
      }
    } catch { /* entities 不可读时个股事件数按 0 计 */ }
  }

  let newEvents = 0
  if (!scoped) {
    newEvents = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE datetime(created_at) >= datetime(?)`).get(sinceIso).n ?? 0
  } else {
    const parts = []
    const params = []
    if (topicIds.length) {
      parts.push(`SELECT se.event_id AS event_id FROM story_events se JOIN events e ON e.id=se.event_id
        WHERE se.story_id IN (${topicIds.map(() => '?').join(',')}) AND datetime(e.created_at) >= datetime(?)`)
      params.push(...topicIds, sinceIso)
    }
    if (stockRefs.length) {
      parts.push(`SELECT ee.event_id AS event_id FROM event_entities ee JOIN events e ON e.id=ee.event_id
        WHERE ee.entity_ref IN (${stockRefs.map(() => '?').join(',')}) AND datetime(e.created_at) >= datetime(?)`)
      params.push(...stockRefs, sinceIso)
    }
    if (parts.length) {
      newEvents = db.prepare(`SELECT COUNT(*) AS n FROM (${parts.join(' UNION ')})`).get(...params).n ?? 0
    }
  }

  // Top 5 专题（账号视图只统计关注专题；个股虚拟专题不在 stories 表，故排除）
  let topStories = []
  if (!scoped || topicIds.length) {
    const filter = scoped ? `AND se.story_id IN (${topicIds.map(() => '?').join(',')})` : ''
    topStories = db.prepare(`
      SELECT se.story_id AS storyId, s.title AS title, COUNT(DISTINCT se.event_id) AS eventCount
      FROM story_events se
      JOIN events e ON e.id = se.event_id
      JOIN stories s ON s.id = se.story_id
      WHERE datetime(e.created_at) >= datetime(?) ${filter}
      GROUP BY se.story_id
      ORDER BY eventCount DESC, se.story_id ASC
      LIMIT 5
    `).all(sinceIso, ...(scoped ? topicIds : [])).map((row) => ({ storyId: row.storyId, title: row.title, eventCount: Number(row.eventCount ?? 0) }))
  }

  // 已裁决 = 最近 7 天 verdict_at 落在窗口内的 hit/miss/partial（unverifiable 单列，不计入）。
  const scopeFilter = scoped && ids.length ? `AND story_id IN (${placeholders})` : ''
  const scopeParams = scoped && ids.length ? ids : []
  let gradedRows = []
  let unverifiable = 0
  let pending = 0
  if (!scoped || ids.length) {
    gradedRows = db.prepare(`
      SELECT verdict, COUNT(*) AS n
      FROM forecast_events
      WHERE verdict IN ('hit','miss','partial')
        AND datetime(verdict_at) >= datetime(?) ${scopeFilter}
      GROUP BY verdict
    `).all(sinceIso, ...scopeParams)
    unverifiable = db.prepare(`
      SELECT COUNT(*) AS n FROM forecast_events
      WHERE verdict='unverifiable' AND datetime(verdict_at) >= datetime(?) ${scopeFilter}
    `).get(sinceIso, ...scopeParams).n ?? 0
    // 待验证 = 当前账本活跃 pending（不限窗口）；superseded 的旧行不算。
    pending = db.prepare(`SELECT COUNT(*) AS n FROM forecast_events WHERE verdict IS NULL AND superseded_at IS NULL ${scopeFilter}`).get(...scopeParams).n ?? 0
  }

  const graded = { hit: 0, miss: 0, partial: 0, total: 0, unverifiable: 0 }
  for (const row of gradedRows) {
    if (row.verdict in graded) graded[row.verdict] = Number(row.n ?? 0)
  }
  graded.total = graded.hit + graded.miss + graded.partial
  graded.unverifiable = Number(unverifiable)

  return {
    scope: scoped ? 'account' : 'global',
    storyCount: scoped ? ids.length : null,
    window: { days: 7, since: sinceIso, until: new Date(nowMs).toISOString() },
    generatedAt: new Date(nowMs).toISOString(),
    newEvents: Number(newEvents),
    topStories,
    graded,
    pending: Number(pending),
  }
}

function emailTransportInfo() {
  // alerting.mjs 已移除 SMTP 通道：本仓没有可复用的 SMTP helper。
  // 本额外要求"绝不发真实邮件"，因此 helperAvailable 固定 false。
  const helperAvailable = false
  const configured = Boolean(
    (process.env.BLUE_LINE_SMTP_HOST || process.env.SMTP_HOST)
    && (process.env.BLUE_LINE_SMTP_FROM || process.env.SMTP_FROM),
  )
  const forcedDry = process.env.EMAIL_DRY_RUN === '1'
  const reason = forcedDry
    ? 'EMAIL_DRY_RUN=1'
    : !configured
      ? 'smtp-not-configured'
      : !helperAvailable
        ? 'smtp-helper-absent (alerting.mjs SMTP removed 2026-08-15)'
        : 'dry-run'
  return { dryRun: true, configured, helperAvailable, reason }
}

function appendReminderLog(entry) {
  const path = REMINDER_LOG_FILE()
  let entries = []
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (Array.isArray(parsed)) entries = parsed
    }
  } catch { entries = [] }
  entries.push(entry)
  if (entries.length > REMINDER_LOG_LIMIT) entries = entries.slice(-REMINDER_LOG_LIMIT)
  try {
    writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`)
  } catch (err) {
    console.error(`[reminders] 写 ${path} 失败（非致命）：${err?.message ?? err}`)
  }
}

/** dry-run 投递：只写 server/reminder-log.json + console.log，绝不建立 SMTP 连接。 */
function deliverEmail({ kind, accountHash, to, subject, body, now = Date.now() }) {
  const transport = emailTransportInfo()
  const entry = {
    at: new Date(now).toISOString(),
    kind,
    accountHash,
    to,
    subject,
    body,
    sent: false,
    dryRun: true,
    reason: transport.reason,
  }
  appendReminderLog(entry)
  console.log(`[reminders] dry-run email kind=${kind} to=${to} account=${String(accountHash).slice(0, 12)}… sent=false reason=${transport.reason}`)
  console.log(body)
  return entry
}

function buildDueEmail(items) {
  const storyCount = new Set(items.map((item) => item.storyId)).size
  const lines = [
    'BlueLine 到期提醒（未来 7 天）',
    '',
    `你关注的 ${storyCount} 个专题有 ${items.length} 条预测即将到期：`,
    '',
    ...items.map((item, i) => [
      `${i + 1}. ${item.date}（还剩 ${item.daysLeft} 天）${item.title}`,
      `   预测：${item.forecastTitle}`,
      `   到期回来看裁决：${SITE_URL()}/story/${encodeURIComponent(item.storyId)}`,
    ].join('\n')),
    '',
    `统一入口：${SITE_URL()}/watchlist`,
    '— BlueLine（自动提醒；可在「我的 → 账号」里关闭到期提醒）',
  ]
  return {
    subject: `[BlueLine] 未来 7 天有 ${items.length} 条预测到期`,
    body: lines.join('\n'),
  }
}

function buildDigestEmail(digest) {
  const top = digest.topStories.length
    ? digest.topStories.map((s, i) => `${i + 1}. ${s.title} — ${s.eventCount} 条事件`).join('\n')
    : '（最近 7 天没有新增专题事件）'
  const lines = [
    'BlueLine 本周回顾（最近 7 天）',
    '',
    ...(digest.scope === 'account' && digest.storyCount ? [`关注范围：${digest.storyCount} 个专题（关注专题 ∪ 自选个股）`, ''] : []),
    `新增事件：${digest.newEvents}`,
    '',
    'Top 5 专题（按事件数）：',
    top,
    '',
    `已裁决预测：${digest.graded.total} 条（hit ${digest.graded.hit} / miss ${digest.graded.miss} / partial ${digest.graded.partial}）`,
    `待验证预测：${digest.pending} 条`,
    '',
    `查看账本：${SITE_URL()}/watchlist`,
    '— BlueLine（每周回顾）',
  ]
  return {
    subject: '[BlueLine] 本周回顾',
    body: lines.join('\n'),
  }
}

/** 手动/测试用：生成并 dry-run 发送一封周报（storyIds 缺省 = 全站口径）。 */
export function sendWeeklyDigest(db, { accountHash, to, now = Date.now(), storyIds = null }) {
  const digest = buildWeeklyDigest(db, now, storyIds === null ? {} : { storyIds })
  const { subject, body } = buildDigestEmail(digest)
  return deliverEmail({ kind: 'weekly', accountHash, to, subject, body, now })
}

/**
 * 每日本地 08:00 后首个 tick 触发一次到期提醒。
 * force=true 仅供自测（绕过时间与进程内日期标记）。
 */
export async function maybeRunReminders({ now = Date.now(), force = false, db = null } = {}) {
  const date = new Date(now)
  const dayKey = localDateKey(date)
  if (!force) {
    if (date.getHours() < 8) return { ran: false, reason: 'before-08:00' }
    if (lastReminderDay === dayKey) return { ran: false, reason: 'already-ran-today' }
  }
  lastReminderDay = dayKey

  // 让出一次事件循环：本函数大量同步 DB 读 + 文件写，cron 是 fire-and-forget 调用，
  // 必须先返回 Promise 再干活，避免把同步工作算进 tick 的阻塞时间。
  await yieldToLoop()
  const handle = db ?? nodeDb()
  ensureAccountsTable(handle)
  const accounts = handle.prepare(`SELECT account_hash, email, prefs FROM accounts WHERE email IS NOT NULL AND email <> ''`).all()
  const sent = []
  for (const account of accounts) {
    const prefs = parsePrefs(account.prefs)
    if (!prefs.dueReminders) continue
    const items = buildDueItems(handle, account.account_hash, now)
    if (!items.length) continue
    const { subject, body } = buildDueEmail(items)
    sent.push(deliverEmail({ kind: 'due', accountHash: account.account_hash, to: account.email, subject, body, now }))
  }
  if (sent.length) console.log(`[reminders] due reminders dry-run: ${sent.length} account(s)`)
  return { ran: true, dryRun: true, accounts: accounts.length, sent: sent.length }
}

/**
 * 每周一本地 09:00 后首个 tick 触发一次周报。
 * force=true 仅供自测（绕过星期/时间/进程内周标记）。
 */
export async function maybeRunWeeklyDigest({ now = Date.now(), force = false, db = null } = {}) {
  const date = new Date(now)
  const weekKey = localDateKey(date)
  if (!force) {
    if (date.getDay() !== 1) return { ran: false, reason: 'not-monday' }
    if (date.getHours() < 9) return { ran: false, reason: 'before-09:00' }
    if (lastDigestWeek === weekKey) return { ran: false, reason: 'already-ran-this-week' }
  }
  lastDigestWeek = weekKey

  await yieldToLoop()
  const handle = db ?? nodeDb()
  ensureAccountsTable(handle)
  const accounts = handle.prepare(`SELECT account_hash, email, prefs FROM accounts WHERE email IS NOT NULL AND email <> ''`).all()
  const sent = []
  let lastDigest = null
  for (const account of accounts) {
    const prefs = parsePrefs(account.prefs)
    if (!prefs.weeklyDigest) continue
    const storyIds = collectStoryIdsForAccount(handle, account.account_hash)
    // 没有任何关注/自选的账号退回全站口径，避免"开了周报却永远收不到"。
    const digest = buildWeeklyDigest(handle, now, storyIds.size ? { storyIds } : {})
    lastDigest = digest
    const { subject, body } = buildDigestEmail(digest)
    sent.push(deliverEmail({ kind: 'weekly', accountHash: account.account_hash, to: account.email, subject, body, now }))
  }
  if (sent.length) console.log(`[reminders] weekly digest dry-run: ${sent.length} account(s)`)
  return { ran: true, dryRun: true, accounts: accounts.length, sent: sent.length, digest: lastDigest }
}

/** HTTP handler：GET /api/reminders?account=<bl1_...|64hex>（x-bl-account 头兜底）。只读。 */
export async function handleReminders(req, res, url, { db, send }) {
  try {
    if (req.method !== 'GET') {
      return send(res, 405, { error: '请求方法不被允许', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' })
    }
    const header = typeof req.headers['x-bl-account'] === 'string' ? req.headers['x-bl-account'] : ''
    const raw = url.searchParams.get('account') || header
    const accountHash = accountHashFromAny(raw)
    if (!accountHash) {
      return send(res, 401, { error: '需要账号（本地 bl1_ 凭证或 x-bl-account 哈希）', code: 'ACCOUNT_REQUIRED' })
    }
    const items = buildDueItems(db, accountHash)
    return send(res, 200, { items, generatedAt: new Date().toISOString() }, { 'Cache-Control': 'private, no-store' })
  } catch (err) {
    console.error('[reminders] GET /api/reminders failed', err?.message ?? err)
    return send(res, 503, { error: '到期提醒暂不可用', code: 'REMINDERS_UNAVAILABLE' })
  }
}

/** HTTP handler：GET /api/digest/weekly。只读。 */
export async function handleWeeklyDigest(req, res, url, { db, send }) {
  try {
    if (req.method !== 'GET') {
      return send(res, 405, { error: '请求方法不被允许', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' })
    }
    const header = typeof req.headers['x-bl-account'] === 'string' ? req.headers['x-bl-account'] : ''
    const raw = url.searchParams.get('account') ?? header
    if (raw) {
      const accountHash = accountHashFromAny(raw)
      if (!accountHash) return send(res, 401, { error: '账号格式不正确', code: 'ACCOUNT_INVALID' })
      const storyIds = collectStoryIdsForAccount(db, accountHash)
      return send(res, 200, buildWeeklyDigest(db, Date.now(), { storyIds }), { 'Cache-Control': 'private, no-store' })
    }
    return send(res, 200, buildWeeklyDigest(db), { 'Cache-Control': 'private, no-store' })
  } catch (err) {
    console.error('[reminders] GET /api/digest/weekly failed', err?.message ?? err)
    return send(res, 503, { error: '周报暂不可用', code: 'DIGEST_UNAVAILABLE' })
  }
}
