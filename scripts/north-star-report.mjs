#!/usr/bin/env node
// 北极星事件周报（可重复）：读 analytics_events，输出最近 7/28 天的产品漏斗读数。
//
// 为什么要它：评估缺陷指出「决策输入是内部 （近 60 天 947 个文件变更）而不是用户
// （28 天外部会话 44 个）」。访客数回答不了「用户有没有真的用产品」——本脚本统计三类
// 命名事件：story_open（打开专题）/ evidence_click（点证据）/ verdict_view（看预测复盘），
// 并给出会话级转化率。
//
// 口径（与写入侧 server/modules/present/analytics.mjs / src/modules/present/components/AnalyticsTracker.tsx 对齐）：
// - 事件只在用户同意分析后上报（同意门），持管理员令牌的浏览器不上报。
// self=1 = localhost/内网/无 Host 头，来自 analytics_sessions.self
//   **外部口径只认 self=0**。事件表本身不存 self，靠 session_id 关联；关联不到
//   （会话行已被 30 天保留期清掉 / 只有事件没有 pageview）记「未区分」，不猜成外部。
// - 日界按 UTC（ts 是 ISO UTC，与 analytics_sessions.day 的 UTC 切片一致）。
// - 转化率 = 同一窗口内「既有 story_open 又有 evidence_click」的去重会话数
//   ÷ 有 story_open 的去重会话数；分母为 0 时输出 n/a（不写 0%）。
//
// 用法：
//   node scripts/north-star-report.mjs                # markdown
//   node scripts/north-star-report.mjs --json         # 机读
//   node scripts/north-star-report.mjs --db=/path.db  # 指定库（默认 server/blueline.sqlite）
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DB_FILE } from '../server/shared/state-store.mjs'

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const help = argv.includes('--help') || argv.includes('-h')
const dbArg = argv.find((a) => a.startsWith('--db='))
const dbPath = dbArg ? resolve(dbArg.slice('--db='.length)) : DB_FILE

const EVENT_NAMES = ['story_open', 'evidence_click', 'verdict_view']
const WINDOWS = [7, 28]

if (help) {
  console.log(`北极星事件周报（只读）
用法: node scripts/north-star-report.mjs [--json] [--db=/abs/path.sqlite]

读数（最近 7 / 28 天）:
  · 三类事件次数与去重会话数
  · story_open → evidence_click 会话级转化率
  · verdict_view 会话数
  · self=0（外部）/ self=1（自测）/ 未区分 分列
默认库: ${DB_FILE}（可用 --db= 或 BLUE_LINE_DB_FILE 覆盖）`)
  process.exit(0)
}

if (!existsSync(dbPath)) {
  console.error(`north-star-report: 数据库不存在: ${dbPath}`)
  process.exit(2)
}

let db
try {
  db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA busy_timeout=15000;')
} catch (err) {
  console.error(`north-star-report: 打不开数据库（只读）: ${err.message}`)
  process.exit(2)
}

// 事件表是懒建的（首个命名事件到达时才 CREATE），没表 = 还没有任何事件，不是错误。
const tableExists =
  Number(
    db
      .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'analytics_events';`)
      .get().n ?? 0,
  ) > 0

const todayUtc = new Date().toISOString().slice(0, 10)
const dayMs = 86_400_000
const todayMs = Date.parse(`${todayUtc}T00:00:00Z`)
const windowStart = (days) => new Date(todayMs - (days - 1) * dayMs).toISOString().slice(0, 10)

let rows = []
if (tableExists) {
  rows = db
    .prepare(`
      SELECT e.session_id AS sessionId,
             e.ts AS ts,
             e.name AS name,
             e.path AS path,
             e.story_id AS storyId,
             s.self AS self
      FROM analytics_events e
      LEFT JOIN analytics_sessions s ON s.session_id = e.session_id
      WHERE substr(e.ts, 1, 10) >= date(?, '-27 days')
      ORDER BY e.ts ASC
    `)
    .all(todayUtc)
}
db.close()

function newBucket() {
  return {
    events: 0,
    sessions: new Set(),
    self0: new Set(),
    self1: new Set(),
    unknown: new Set(),
  }
}

function summarize(list) {
  const byName = Object.fromEntries(EVENT_NAMES.map((name) => [name, newBucket()]))
  const daily = new Map()
  const allSessions = new Set()
  const externalSessions = new Set()
  const selfSessions = new Set()
  const unknownSessions = new Set()
  let externalEvents = 0
  let selfEvents = 0
  let unknownEvents = 0

  for (const row of list) {
    const name = String(row.name)
    if (!byName[name]) continue
    const bucket = byName[name]
    const sid = String(row.sessionId)
    bucket.events += 1
    bucket.sessions.add(sid)
    if (row.self === 0) {
      bucket.self0.add(sid)
      externalEvents += 1
    } else if (row.self === 1) {
      bucket.self1.add(sid)
      selfEvents += 1
    } else {
      bucket.unknown.add(sid)
      unknownEvents += 1
    }
    allSessions.add(sid)
    if (row.self === 0) externalSessions.add(sid)
    else if (row.self === 1) selfSessions.add(sid)
    else unknownSessions.add(sid)

    const day = String(row.ts).slice(0, 10)
    if (!daily.has(day)) {
      daily.set(day, { day, counts: Object.fromEntries(EVENT_NAMES.map((n) => [n, 0])), sessions: new Set(), externalEvents: 0 })
    }
    const d = daily.get(day)
    d.counts[name] += 1
    d.sessions.add(sid)
    if (row.self === 0) d.externalEvents += 1
  }

  const funnel = (openSet, clickSet) => {
    const denominator = openSet.size
    if (!denominator) return { rate: null, numerator: 0, denominator: 0 }
    let numerator = 0
    for (const sid of clickSet) if (openSet.has(sid)) numerator += 1
    return { rate: numerator / denominator, numerator, denominator }
  }

  const open = byName.story_open
  const click = byName.evidence_click
  return {
    events: Object.fromEntries(EVENT_NAMES.map((n) => [n, byName[n].events])),
    sessions: Object.fromEntries(EVENT_NAMES.map((n) => [n, byName[n].sessions.size])),
    sessionsExternal: Object.fromEntries(EVENT_NAMES.map((n) => [n, byName[n].self0.size])),
    sessionsSelf: Object.fromEntries(EVENT_NAMES.map((n) => [n, byName[n].self1.size])),
    sessionsUnknown: Object.fromEntries(EVENT_NAMES.map((n) => [n, byName[n].unknown.size])),
    conversion: funnel(open.sessions, click.sessions),
    conversionExternal: funnel(open.self0, click.self0),
    sessionsTotal: allSessions.size,
    externalSessions: externalSessions.size,
    selfSessions: selfSessions.size,
    unknownSessions: unknownSessions.size,
    externalEvents,
    selfEvents,
    unknownEvents,
    daily: [...daily.values()]
      .map((d) => ({
        day: d.day,
        counts: d.counts,
        sessions: d.sessions.size,
        externalEvents: d.externalEvents,
      }))
      .sort((a, b) => a.day.localeCompare(b.day)),
  }
}

const windows = {}
for (const days of WINDOWS) {
  const start = windowStart(days)
  windows[`d${days}`] = {
    days,
    start,
    end: todayUtc,
    ...summarize(rows.filter((r) => String(r.ts).slice(0, 10) >= start)),
  }
}

const d28 = windows.d28
const sampleStatus = rows.length === 0 ? 'no-events' : d28.externalSessions === 0 ? 'self-only' : 'has-external'
const report = {
  generatedAt: new Date().toISOString(),
  today: todayUtc,
  timezone: 'UTC',
  db: dbPath,
  tableExists,
  windows,
  daily: d28.daily,
  sampleStatus,
  externalSessions28d: d28.externalSessions,
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

const pct = (conv) => (conv.rate == null ? 'n/a（无分母）' : `${(conv.rate * 100).toFixed(1)}%（${conv.numerator}/${conv.denominator} 会话）`)
const num = (v) => String(v)
const sampleLine =
  sampleStatus === 'no-events'
    ? '**尚无外部样本。** `analytics_events` 还没有任何记录（命名事件表也可能尚未创建）——本报告不伪造样本，先按 0 记。'
    : sampleStatus === 'self-only'
      ? `**尚无外部样本。** 当前 ${rows.length} 条事件全部为 self=1（localhost/内网自测）流量，外部 self=0 会话 = 0——不把内部 QA/自测算成用户。`
      : `外部样本存在：最近 28 天 self=0 会话 ${d28.externalSessions} 个（自测会话 ${d28.selfSessions} 个，未区分 ${d28.unknownSessions} 个）。`

const lines = []
lines.push(`# 北极星事件周报 · ${todayUtc}`)
lines.push('')
lines.push(`- 数据源：\`${dbPath}\` 的 \`analytics_events\`（只读${tableExists ? '' : '；表尚不存在'}）`)
lines.push(`- 窗口：7 天 = ${windows.d7.start} ~ ${windows.d7.end}；28 天 = ${windows.d28.start} ~ ${windows.d28.end}（UTC 日界）`)
lines.push('- self 口径：`self=1` = localhost/内网/无 Host 头；**外部只认 `self=0`**；关联不到 session 的记「未区分」')
lines.push('- self 是**会话级粘性**标记（analytics_sessions 取 MAX）：同一会话只要碰过 localhost，整体记 self=1（宁少算外部）')
lines.push('- 转化率是**会话级**漏斗：同窗口内既 `story_open` 又 `evidence_click` 的会话 ÷ 有 `story_open` 的会话')
lines.push('')
lines.push('## 结论')
lines.push('')
lines.push(sampleLine)
lines.push('')
lines.push('## 7 / 28 天读数')
lines.push('')
lines.push('| 指标 | 最近 7 天 | 最近 28 天 |')
lines.push('| --- | --- | --- |')
for (const name of EVENT_NAMES) {
  lines.push(`| ${name} 事件数 | ${num(windows.d7.events[name])} | ${num(windows.d28.events[name])} |`)
  lines.push(`| ${name} 去重会话数 | ${num(windows.d7.sessions[name])} | ${num(windows.d28.sessions[name])} |`)
}
lines.push(`| story_open → evidence_click 转化率 | ${pct(windows.d7.conversion)} | ${pct(windows.d28.conversion)} |`)
lines.push(`| 同上（仅外部 self=0） | ${pct(windows.d7.conversionExternal)} | ${pct(windows.d28.conversionExternal)} |`)
lines.push(`| 外部会话数（self=0） | ${num(windows.d7.externalSessions)} | ${num(windows.d28.externalSessions)} |`)
lines.push(`| 自测会话数（self=1） | ${num(windows.d7.selfSessions)} | ${num(windows.d28.selfSessions)} |`)
lines.push(`| 未区分会话数 | ${num(windows.d7.unknownSessions)} | ${num(windows.d28.unknownSessions)} |`)
lines.push(`| 外部事件数（self=0） | ${num(windows.d7.externalEvents)} | ${num(windows.d28.externalEvents)} |`)
lines.push(`| 自测事件数（self=1） | ${num(windows.d7.selfEvents)} | ${num(windows.d28.selfEvents)} |`)
lines.push('')

lines.push('## 按天（最近 28 天，仅列有事件的天）')
lines.push('')
if (!d28.daily.length) {
  lines.push('（28 天内无任何事件）')
} else {
  lines.push('| 日期 | story_open | evidence_click | verdict_view | 会话数 | 其中 self=0 事件 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const d of d28.daily) {
    lines.push(`| ${d.day} | ${d.counts.story_open} | ${d.counts.evidence_click} | ${d.counts.verdict_view} | ${d.sessions} | ${d.externalEvents} |`)
  }
}
lines.push('')
lines.push('---')
lines.push('')
lines.push(`生成：\`node scripts/north-star-report.mjs\` · ${report.generatedAt}`)
lines.push('')

console.log(lines.join('\n'))
process.exit(0)
