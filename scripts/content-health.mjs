#!/usr/bin/env node
// 内容体检（可重复）：把「停更/空壳/行情过期/预测逾期」四类读数固化成一条命令。
//
// 背景（评估缺陷）：8 个专题停更 45–135 天、8 个 0 事件空壳、15 只个股日线
// 过期——这些只能靠一次性手查发现，没有可重复的体检。本脚本只读生产库，输出 markdown
// 到 stdout，`--json` 给机读；`--strict` 时把「该红的」判成 exit 1。
//
// 判红口径（与任务书一致）：
//  ② 0 事件专题            > 0  → 红（内容可见性直接坏掉）
//  ③ tracked 个股日线 >7 天 > 0  → 红（行情新鲜度是产品承诺）
//  ④ pending 预测逾期 >7 天 > 0  → 红（待验证列表烂尾）
//  ① 专题停更 >45 天       只警告 —— 内容停更是产品判断（有的专题本就低频），不判红。
//
// ④ 的「pending」= **产品可见的待验证预测**（`stories.forecast.events` 里仍挂着、无 verdict
// 的条目）。`forecast_events` 账本里还有一批 pending 滞留行，但本地阶段预测复盘**只裁决
// 核心市场个股**（pipeline.mjs 既定，topic/非核心市场存量保持 pending
// 不删不裁），把它算进红判据会让 --strict 永远红，故账本滞留只作信息项单列。
//
// 用法：
//   node scripts/content-health.mjs                 # markdown（人读）
//   node scripts/content-health.mjs --json          # 机读
//   node scripts/content-health.mjs --strict        # 红判据命中 → exit 1
//   node scripts/content-health.mjs --db=/path.db   # 指定库（默认 server/blueline.sqlite）
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { LIMITS } from '../server/shared/limits.mjs'

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const strict = argv.includes('--strict')
const help = argv.includes('--help') || argv.includes('-h')
const dbArg = argv.find((a) => a.startsWith('--db='))
const dbPath = dbArg ? resolve(dbArg.slice('--db='.length)) : DB_FILE

const TOPIC_STALE_DAYS = 45
const STOCK_STALE_DAYS = 7
const PENDING_STALE_DAYS = 7

if (help) {
  console.log(`内容体检（只读）
用法: node scripts/content-health.mjs [--json] [--strict] [--db=/abs/path.sqlite]

检查项:
  ① 专题最新事件 >${TOPIC_STALE_DAYS} 天（警告）
  ② 0 事件专题（红）
  ③ tracked 个股 stock_market(kind='history') 最后一根 bar >${STOCK_STALE_DAYS} 天（红）
  ④ 产品可见的 pending 预测 date 逾期 >${PENDING_STALE_DAYS} 天（红）

--strict: ②/③/④ 任一 > 0 时 exit 1；① 只警告。
默认库: ${DB_FILE}（可用 --db= 或 BLUE_LINE_DB_FILE 覆盖）`)
  process.exit(0)
}

if (!existsSync(dbPath)) {
  console.error(`content-health: 数据库不存在: ${dbPath}`)
  process.exit(2)
}

// 日期口径与 pipeline 的 meterToday() 对齐（LIMITS.metering.timezone，默认墨尔本）：
// 预测 date / 内容「今天」都按这个时区的日历日算，避免 UTC 日界把「今天」算成昨天。
const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: LIMITS.metering.timezone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const today = dayFmt.format(new Date())

let db
try {
  db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA busy_timeout=15000;')
} catch (err) {
  console.error(`content-health: 打不开数据库（只读）: ${err.message}`)
  process.exit(2)
}

const q = (sql, ...params) => db.prepare(sql).all(...params)

// ① 专题最新事件 >45 天。events.date 兼容 'YYYY-MM-DD' / ISO 带时区两种写法：
// 统一取前 10 位做日历日比较（与 pipeline 的 date 字符串比较同口径）。
const staleTopics = q(
  `
  WITH latest AS (
    SELECT s.id, s.title, MAX(substr(e.date, 1, 10)) AS latest, COUNT(e.id) AS events
    FROM stories s
    LEFT JOIN story_events se ON se.story_id = s.id
    LEFT JOIN events e ON e.id = se.event_id
    WHERE s.kind = 'topic'
    GROUP BY s.id
  )
  SELECT id, title, latest,
         CAST(julianday(?) - julianday(latest) AS INTEGER) AS days,
         events
  FROM latest
  WHERE latest IS NOT NULL AND julianday(?) - julianday(latest) > ?
  ORDER BY days DESC, id ASC
  `,
  today,
  today,
  TOPIC_STALE_DAYS,
)

// ② 0 事件专题：topic 在 story_events 里一条关联都没有（不是「事件都被删」，
// 而是这个专题从建出来就没挂过事件——典型空壳）。
const emptyTopics = q(`
  SELECT s.id, s.title, s.created_at AS createdAt, s.last_refreshed_ms AS lastRefreshedMs
  FROM stories s
  WHERE s.kind = 'topic'
    AND NOT EXISTS (SELECT 1 FROM story_events se WHERE se.story_id = s.id)
  ORDER BY s.created_at ASC, s.id ASC
`)

// ③ tracked 个股日线：最后一根 bar 的日期（payload.bars[].date 的最大值）。
// 排除 SPOT-*/IDX-*：它们虽在 entities 里 type='company' 且 tracked，但行情走
// commodity_market / 指数路径，用 stock_market 判会误报「无行情」。
const staleStocks = q(
  `
  WITH valid AS (
    -- 先过滤再展开：json_each 对坏 JSON 会直接报错，不能让一条脏 payload 拖垮全表体检。
    SELECT ticker, payload FROM stock_market WHERE kind = 'history' AND json_valid(payload)
  ), h AS (
    SELECT valid.ticker AS ticker, MAX(substr(json_extract(j.value, '$.date'), 1, 10)) AS last
    FROM valid, json_each(valid.payload, '$.bars') j
    GROUP BY valid.ticker
  )
  SELECT e.ticker,
         COALESCE(NULLIF(e.name_zh, ''), e.name, e.ticker) AS name,
         h.last,
         CAST(julianday(?) - julianday(h.last) AS INTEGER) AS days
  FROM entities e
  LEFT JOIN h ON h.ticker = e.ticker
  WHERE e.tracked = 1 AND e.type = 'company' AND e.ticker IS NOT NULL
    AND e.ticker NOT LIKE 'SPOT-%' AND e.ticker NOT LIKE 'IDX-%'
    AND (h.last IS NULL OR julianday(?) - julianday(h.last) > ?)
  ORDER BY (h.last IS NULL) DESC, days DESC, e.ticker ASC
  `,
  today,
  today,
  STOCK_STALE_DAYS,
)

// ④ 产品可见的 pending 预测：stories.forecast.events 里无 verdict 的条目。
// 到期日按 datePrecision 折算（与 pipeline 裁决窗口一致）：
//   day=当日 / week=该周最后一天（date+6）/ month=该月最后一天。
// date_insensitive 的观察期口径不在本检查内（其 date 不是到期日），故排除。
const pendingOverdue = q(
  `
  SELECT s.id AS storyId, s.kind, s.title,
         COUNT(*) AS pending,
         MIN(substr(json_extract(j.value, '$.date'), 1, 10)) AS oldest
  FROM (SELECT id, kind, title, forecast FROM stories
        WHERE forecast IS NOT NULL AND json_valid(forecast)
          AND json_type(forecast, '$.events') = 'array') s,
       json_each(s.forecast, '$.events') j
  WHERE json_extract(j.value, '$.date') IS NOT NULL
    AND COALESCE(json_extract(j.value, '$.dateSensitivity'), 'date_sensitive') != 'date_insensitive'
    AND COALESCE(json_extract(j.value, '$.verdict'), '') = ''
    AND CASE COALESCE(json_extract(j.value, '$.datePrecision'), 'day')
          WHEN 'week' THEN date(json_extract(j.value, '$.date'), '+6 days')
          WHEN 'month' THEN date(json_extract(j.value, '$.date'), 'start of month', '+1 month', '-1 day')
          ELSE date(json_extract(j.value, '$.date'))
        END < date(?, '-${PENDING_STALE_DAYS} days')
  GROUP BY s.id
  ORDER BY oldest ASC, s.id ASC
  `,
  today,
)

// 附：预测账本滞留（信息项，不判红）。见文件头注释：本地阶段只裁决核心市场个股。
const ledgerRows = q(
  `
  SELECT COUNT(*) AS pending,
         MIN(date) AS oldest
  FROM forecast_events
  WHERE kind = 'event'
    AND verdict IS NULL
    AND superseded_at IS NULL
    AND date < date(?, '-${PENDING_STALE_DAYS} days')
`,
  today,
)
const ledger = ledgerRows[0] ?? { pending: 0, eventRows: 0, oldest: null }

db.close()

const counts = {
  staleTopics: staleTopics.length,
  emptyTopics: emptyTopics.length,
  staleStocks: staleStocks.length,
  pendingOverdue: pendingOverdue.length,
}
const redCount = counts.emptyTopics + counts.staleStocks + counts.pendingOverdue
const ok = redCount === 0

const report = {
  generatedAt: new Date().toISOString(),
  today,
  timezone: LIMITS.metering.timezone,
  db: dbPath,
  thresholds: {
    topicStaleDays: TOPIC_STALE_DAYS,
    stockStaleDays: STOCK_STALE_DAYS,
    pendingOverdueDays: PENDING_STALE_DAYS,
  },
  counts,
  staleTopics: staleTopics.map((r) => ({
    id: r.id,
    title: r.title,
    latest: r.latest,
    days: Number(r.days),
    events: Number(r.events),
  })),
  emptyTopics: emptyTopics.map((r) => ({
    id: r.id,
    title: r.title,
    createdAt: r.createdAt,
    lastRefreshedMs: Number(r.lastRefreshedMs ?? 0),
  })),
  staleStocks: staleStocks.map((r) => ({
    ticker: r.ticker,
    name: r.name,
    last: r.last ?? null,
    days: r.days == null ? null : Number(r.days),
  })),
  pendingOverdue: pendingOverdue.map((r) => ({
    storyId: r.storyId,
    kind: r.kind,
    title: r.title,
    pending: Number(r.pending),
    oldest: r.oldest,
  })),
  ledger: {
    pendingOverdue: Number(ledger.pending ?? 0),
    eventRows: Number(ledger.eventRows ?? 0),
    oldest: ledger.oldest ?? null,
    countsAsRed: false,
    note: 'forecast_events 账本滞留；本地阶段只裁决核心市场个股，故不判红',
  },
  strict,
  ok,
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(strict && !ok ? 1 : 0)
}

const esc = (v) => String(v ?? '').replace(/\|/g, '\\|')
const rowsTable = (rows, header, cells) => {
  if (!rows.length) return '无\n'
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${cells(r).map(esc).join(' | ')} |`),
  ].join('\n') + '\n'
}

const lines = []
lines.push(`# 内容体检 · ${today}`)
lines.push('')
lines.push(`- 数据库：\`${dbPath}\`（只读）`)
lines.push(`- 日期口径：${LIMITS.metering.timezone} 日历日（与 pipeline meterToday 一致）`)
lines.push(`- 阈值：专题停更 >${TOPIC_STALE_DAYS} 天（警告） / 个股日线 >${STOCK_STALE_DAYS} 天 / pending 预测逾期 >${PENDING_STALE_DAYS} 天`)
lines.push('')
lines.push(
  ok
    ? `**红判据（--strict 口径）：PASS** —— 红判据 0 项（① 停更 ${counts.staleTopics} 个专题仅警告）。`
    : `**红判据（--strict 口径）：FAIL** —— 命中 ${redCount} 项（空壳 ${counts.emptyTopics} / 行情过期 ${counts.staleStocks} / 预测逾期 ${counts.pendingOverdue}）；非 --strict 运行仍 exit 0。`,
)
lines.push('')
lines.push('## 计数')
lines.push('')
lines.push('| 检查 | 计数 | 判据 |')
lines.push('| --- | --- | --- |')
lines.push(`| ① 专题最新事件 >${TOPIC_STALE_DAYS} 天 | ${counts.staleTopics} | 警告（不判红） |`)
lines.push(`| ② 0 事件专题 | ${counts.emptyTopics} | 红（--strict 下 >0 → exit 1） |`)
lines.push(`| ③ tracked 个股日线 >${STOCK_STALE_DAYS} 天 | ${counts.staleStocks} | 红（--strict 下 >0 → exit 1） |`)
lines.push(`| ④ pending 预测逾期 >${PENDING_STALE_DAYS} 天 | ${counts.pendingOverdue} | 红（--strict 下 >0 → exit 1） |`)
lines.push('')

lines.push(`## ① 专题最新事件 >${TOPIC_STALE_DAYS} 天（警告）`)
lines.push('')
lines.push(rowsTable(staleTopics, ['id', 'title', 'latest', 'days', 'events'], (r) => [r.id, r.title, r.latest, r.days, r.events]))
lines.push(`## ② 0 事件专题（红）`)
lines.push('')
lines.push(rowsTable(emptyTopics, ['id', 'title', 'created_at', 'lastRefreshedMs'], (r) => [r.id, r.title, r.createdAt, r.lastRefreshedMs]))
lines.push(`## ③ tracked 个股日线 >${STOCK_STALE_DAYS} 天（红）`)
lines.push('')
lines.push(rowsTable(staleStocks, ['ticker', 'name', 'last', 'days'], (r) => [r.ticker, r.name, r.last ?? '（无 history）', r.days ?? '—']))
lines.push(`## ④ pending 预测逾期 >${PENDING_STALE_DAYS} 天（红）`)
lines.push('')
lines.push(
  '口径：`stories.forecast.events` 里仍挂着、无 verdict 的**产品可见**待验证项；到期日按 `datePrecision` 折算（day=当日 / week=该周末 / month=该月末），' +
    '`date_insensitive` 不在此口径（其 `date` 不是到期日）。账本里的 pending 滞留见下方附项。',
)
lines.push('')
lines.push(
  rowsTable(pendingOverdue, ['storyId', 'kind', 'title', 'pending', 'oldest'], (r) => [r.storyId, r.kind, r.title, r.pending, r.oldest]),
)
lines.push(`## 附：预测账本滞留（信息项，不判红）`)
lines.push('')
lines.push(
  `\`forecast_events\` 中 pending 且 ` +
    `\`date < ${today} - ${PENDING_STALE_DAYS} 天\`（未 superseded）：**${report.ledger.pendingOverdue}** 条` +
    `（event ${report.ledger.eventRows}，最早 ${report.ledger.oldest ?? '—'}）。`,
)
lines.push('')
lines.push(
  '本地阶段预测复盘只裁决**核心市场个股**（pipeline.mjs 2026-08-20 产品决定），topic/非核心市场存量保持 pending、不删不裁；' +
    '因此这笔滞留是已知策略结果，**不进 --strict 红判据**，仅防「账本烂尾没人看」。',
)
lines.push('')
lines.push('---')
lines.push('')
lines.push(`生成：\`node scripts/content-health.mjs${strict ? ' --strict' : ''}\` · ${report.generatedAt}`)
lines.push('')

console.log(lines.join('\n'))
process.exit(strict && !ok ? 1 : 0)
