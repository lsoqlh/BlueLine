// 信源/管线心跳（= 第一交付，「停更类故障仍靠人发现」的治本）。
//
// 设计纪律（全部来自事故复盘，不是想象）：
//   ① SPOT-AU 事件流停更 45 天只响过一次 —— 所以**告警未恢复前每天重报**（last_alert_ms 落表，
//      进程重启不丢； alerting.mjs 的进程内节流 Map 做不到这一点）。
//   ② 10-10 僵尸行静默停摆 72h —— 所以心跳检查**既要挂在 cron 里，也要能脱离 cron 独立跑**
//      （`node server/heartbeat.mjs`，launchd/systemd timer 拉起；cron 停了照样能发现 cron 停了，
//      与 notifyStaleData 的"观测盲区"注释同款哲学）。
//   ③ 阈值不为低产品种误报 —— 专题事件流的期望频率是**自适应**的：取该专题历史事件间隔的
//      中位数 ×2（夹在 3~30 天），NG 这种两月 7 条的不会被天天报，AU 这种 5 条/月的停 12 天就报。
//
// 监控对象（v1）：
//   管线：cron-tick / sweep 推进 / 预测裁决 / 商品 spot-daily / 公告同步 / EODHD / LLM 台账
//   专题：34 个 topic 的事件流（自适应阈值）
//
// 本文件是唯一写 source_heartbeat 表的地方；其余读写路径不感知此表。
// 独立运行：`node server/heartbeat.mjs`（检查 + 告警 + 摘要，退出码恒 0——心跳自己不能成为故障源）。

import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { notifyOpsError, ALERT_WEBHOOK_URL } from './alerting.mjs'
import { LIMITS } from './limits.mjs'
// 产品模式闸（宏观转向）：macro 下不再监控商品/EODHD/公告三类（这些管线已停，
// 继续监控只会天天误报）；新增 discovery 心跳（v0.4 「心跳」）。
import { isMacro, isHiddenStoryId } from './mode.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DB_PATH = path.join(HERE, 'blueline.sqlite')
const DAY_MS = 86_400_000
const RE_ALERT_MS = 24 * 3600_000 // 未恢复前每天重报

const HB = {
  enabled: LIMITS.heartbeat?.enabled !== false,
  cronTickStaleMs: 10 * 60_000,       // cron tick 每分钟一次；10 分钟无 tick = 停摆（僵尸行同类）
  sweepStaleMs: 24 * 3600_000,        // 全站 24h 无任何 sweep 推进 = 选题/检索死
  gradingStaleMs: 48 * 3600_000,      // 裁决每日跑
  spotDailyStaleMs: 3 * DAY_MS,       // 跨周末余量
  ledgerDayStaleMs: 36 * 3600_000,    // 台账 json 的 day 字段（公告/EODHD/LLM）
  topicMinGapMs: 5 * DAY_MS,          // 自适应阈值夹取区间（下限 5 天： sweeps-but-zero-yield 的短噪不报警）
  topicMaxGapMs: 30 * DAY_MS,
}

const fmtAge = (ms) => (ms < 2 * 3600_000 ? `${(ms / 60_000).toFixed(0)} 分钟` : `${(ms / 3600_000).toFixed(1)} 小时`)

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS source_heartbeat (
    source TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    last_success_ms INTEGER,
    expected_interval_ms INTEGER,
    last_alert_ms INTEGER,
    last_status TEXT NOT NULL DEFAULT 'ok',
    detail TEXT
  )`)
}

const tailLastBarDate = (payload) => {
  const tail = String(payload ?? '').slice(-400)
  const m = [...tail.matchAll(/"date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/g)]
  return m.length ? m[m.length - 1][1] : null
}

const median = (arr) => {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** 收集全部心跳样本：[{source, kind, lastSuccessMs, expectedMs, detail}] */
function collect(db, { cronEnabled }) {
  const items = []
  const g = (sql, ...p) => { try { return db.prepare(sql).get(...p) } catch { return null } }
  const ga = (sql, ...p) => { try { return db.prepare(sql).all(...p) } catch { return [] } }

  if (cronEnabled) {
    const t = g(`select max(started_at) m from task_queue where type='cron'`)
    if (t?.m) items.push({ source: 'pipeline:cron-tick', kind: 'pipeline', lastSuccessMs: Number(t.m), expectedMs: HB.cronTickStaleMs, detail: 'cron 每分钟 tick' })
  }
  const s1 = g(`select max(last_refreshed_ms) m from stories`)
  const s2 = g(`select max(last_refreshed_ms) m from entities`)
  const sweepMs = Math.max(Number(s1?.m ?? 0), Number(s2?.m ?? 0))
  if (sweepMs) items.push({ source: 'pipeline:sweep', kind: 'pipeline', lastSuccessMs: sweepMs, expectedMs: HB.sweepStaleMs, detail: '任一专题/个股的 sweep 推进' })

  const v = g(`select max(verdict_at) m from forecast_events where verdict_at is not null`)
  const vMs = v?.m ? Date.parse(v.m) : 0
  if (vMs) items.push({ source: 'pipeline:grading', kind: 'pipeline', lastSuccessMs: vMs, expectedMs: HB.gradingStaleMs, detail: '预测裁决' })

  const macro = isMacro()
  // macro：商品现货合并已停，不再监控——否则每天都报 stale。
  if (!macro) {
    const bars = ga(`select substr(payload,-400) tail from commodity_market where kind like 'spot-daily%'`)
    let spotMax = 0
    for (const r of bars) { const d = tailLastBarDate(r.tail); if (d) spotMax = Math.max(spotMax, Date.parse(d + 'T00:00:00Z')) }
    if (spotMax) items.push({ source: 'pipeline:spot-daily', kind: 'pipeline', lastSuccessMs: spotMax, expectedMs: HB.spotDailyStaleMs, detail: '商品现货日线合并' })
  }

  // macro：新增 discovery 心跳（cron 每 30min 一轮；stale 阈值 = 2h，容忍一次错过 + 高峰延迟）。
  // 数据源 = meta.app 里的 serverCron.lastDiscoverAt（与 pipeline 同一持久化字段，不新增表/列）。
  if (macro) {
    let lastDiscoverAt = 0
    try {
      const row = g(`select value from meta where key='app'`)
      const m = row?.value ? JSON.parse(row.value) : null
      lastDiscoverAt = Number(m?.serverCron?.lastDiscoverAt ?? 0)
    } catch { /* 解析失败 = 无样本，只缺席不报警 */ }
    if (lastDiscoverAt) items.push({ source: 'pipeline:discover', kind: 'pipeline', lastSuccessMs: lastDiscoverAt, expectedMs: 2 * 3600_000, detail: '专题发现（cron autoDiscover，30 分钟一轮）' })
  }

  // macro：公告同步 / EODHD 台账两类管线已停，不再监控（LLM 台账保留）。
  const ledgerItems = macro
    ? [['usage-meter.json', 'pipeline:llm', 'LLM 用量台账']]
    : [
        ['announcement-sync.json', 'pipeline:announcements', '公告同步台账'],
        ['eodhd-usage.json', 'pipeline:eodhd', 'EODHD 行情台账'],
        ['usage-meter.json', 'pipeline:llm', 'LLM 用量台账'],
      ]
  for (const [file, source, detail] of ledgerItems) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(HERE, file), 'utf8'))
      const dayMs = j?.day ? Date.parse(j.day + 'T00:00:00Z') : 0
      if (dayMs) items.push({ source, kind: 'pipeline', lastSuccessMs: dayMs + DAY_MS - 1, expectedMs: HB.ledgerDayStaleMs, detail })
    } catch { /* 台账缺失不报警（可能未启用），只缺席 */ }
  }

  // 专题管线心跳：last_refreshed_ms 表示最近成功检索，事件日期只用于估计历史频率。
  // 零新增是合法结果，不能把「最近一条事件的日期」冒充「管线最后成功时间」。
  const rows = ga(`select se.story_id id, substr(e.date,1,10) d from story_events se join events e on e.id=se.event_id order by se.story_id, d`)
  const refreshedByStory = new Map(ga(`select id, last_refreshed_ms from stories where kind='topic'`).map((r) => [r.id, Number(r.last_refreshed_ms ?? 0)]))
  const byStory = new Map()
  for (const r of rows) {
    if (!byStory.has(r.id)) byStory.set(r.id, [])
    byStory.get(r.id).push(r.d)
  }
  for (const [id, dates] of byStory) {
    // macro：隐藏 IDX（8 个下线）不再收新事件，事件流必然"停更"——不进心跳，防每天误报。
    if (macro && isHiddenStoryId(id)) continue
    const lastRefreshMs = refreshedByStory.get(id) ?? 0
    if (!lastRefreshMs) continue // 从未检索是空专题覆盖问题，不能伪造成一次成功心跳。
    const uniq = [...new Set(dates)].sort()
    if (uniq.length < 5) continue // 事件日太少， cadence 不可估，不监控（空壳专题是另一个既有问题）
    const gaps = []
    for (let i = 1; i < uniq.length; i++) gaps.push((Date.parse(uniq[i]) - Date.parse(uniq[i - 1])) / DAY_MS)
    const med = median(gaps)
    if (!med) continue
    const expectedMs = Math.min(HB.topicMaxGapMs, Math.max(HB.topicMinGapMs, med * 2 * DAY_MS))
    const lastEventDay = uniq[uniq.length - 1]
    items.push({ source: `topic:${id}`, kind: 'topic', lastSuccessMs: lastRefreshMs, expectedMs, detail: `检索管线（期望 ≈${(expectedMs / DAY_MS).toFixed(0)} 天；最近事件日 ${lastEventDay}；历史中位间隔 ${med.toFixed(1)} 天；零新增不算停摆）` })
  }
  return items
}

/** 跑一轮心跳检查：告警（每天重报至恢复）+ 落表。返回 {stale, recovered, checked}。 */
export function runHeartbeatCheck(db, { cronEnabled = true, alert = true } = {}) {
  if (!HB.enabled) return { checked: 0, stale: [], recovered: [] }
  ensureTable(db)
  const now = Date.now()
  const items = collect(db, { cronEnabled })
  const up = db.prepare(`INSERT INTO source_heartbeat (source, kind, last_success_ms, expected_interval_ms, last_alert_ms, last_status, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET last_success_ms=excluded.last_success_ms,
      expected_interval_ms=excluded.expected_interval_ms, last_alert_ms=excluded.last_alert_ms,
      last_status=excluded.last_status, detail=excluded.detail`)
  const prev = new Map(db.prepare(`select source, last_status, last_alert_ms from source_heartbeat`).all().map((r) => [r.source, r]))
  const stale = []
  const recovered = []
  for (const it of items) {
    const ageMs = now - it.lastSuccessMs
    const isStale = ageMs > it.expectedMs
    const p = prev.get(it.source)
    let lastAlertMs = Number(p?.last_alert_ms ?? 0)
    if (isStale) {
      stale.push({ ...it, ageMs })
      // 每天重报（未恢复前）；告警失败不阻塞落表
      if (alert && ALERT_WEBHOOK_URL && now - lastAlertMs >= RE_ALERT_MS) {
        void notifyOpsError('心跳告警', new Error(`${it.source} 已 ${fmtAge(ageMs)}未更新（期望 ≤${fmtAge(it.expectedMs)}）——${it.detail}；未恢复前每天重报`), { source: it.source })
        lastAlertMs = now
      }
      up.run(it.source, it.kind, it.lastSuccessMs, it.expectedMs, lastAlertMs, 'stale', it.detail)
    } else {
      if (p?.last_status === 'stale') {
        recovered.push(it)
        if (alert && ALERT_WEBHOOK_URL) void notifyOpsError('心跳恢复', new Error(`${it.source} 已恢复更新——${it.detail}`), { source: it.source })
      }
      up.run(it.source, it.kind, it.lastSuccessMs, it.expectedMs, lastAlertMs, 'ok', it.detail)
    }
  }
  return { checked: items.length, stale, recovered }
}

/** 每日健康摘要：昨日事件/预测/裁决 + 心跳异常清单。到点首发、每天一条。 */
export function maybeDailySummary(db, { alert = true } = {}) {
  if (!HB.enabled || !alert || !ALERT_WEBHOOK_URL) return false
  ensureTable(db) // 先建表再读——独立入口若摘要先于检查执行，空库会 no such table
  const hour = Number(LIMITS.heartbeat?.summaryHour ?? 8)
  const now = new Date()
  if (now.getHours() < hour) return false
  const today = now.toLocaleDateString('sv-SE')
  const row = db.prepare(`select last_alert_ms from source_heartbeat where source='meta:daily-summary'`).get()
  const last = Number(row?.last_alert_ms ?? 0)
  if (new Date(last).toLocaleDateString('sv-SE') === today) return false // 今日已发
  const y = new Date(now.getTime() - DAY_MS).toLocaleDateString('sv-SE')
  const g1 = (sql, ...p) => db.prepare(sql).get(...p) ?? {}
  const ev = g1(`select count(*) n from events where substr(date,1,10)=?`, y).n ?? 0
  const fc = g1(`select count(*) n from forecast_events where substr(created_at,1,10)=?`, y).n ?? 0
  const gd = g1(`select count(*) n from forecast_events where substr(verdict_at,1,10)=?`, y).n ?? 0
  const pend = g1(`select count(*) n from forecast_events where verdict is null and superseded_at is null`).n ?? 0
  const stale = db.prepare(`select source, last_success_ms from source_heartbeat where last_status='stale' order by source`).all()
  const text =
    `[Blue Line] 每日健康摘要 ${today}\n` +
    `昨日（${y}）：事件 +${ev} · 预测 +${fc} · 裁决 ${gd} · 在途积压 ${pend}\n` +
    (stale.length
      ? `⚠ 心跳异常 ${stale.length} 项：\n` + stale.map((s) => `· ${s.source}（${fmtAge(now - s.last_success_ms)}未更新）`).join('\n')
      : `✓ 心跳全部正常`)
  void notifyOpsError('每日健康摘要', new Error(text), { date: today })
  db.prepare(`INSERT INTO source_heartbeat (source, kind, last_success_ms, expected_interval_ms, last_alert_ms, last_status, detail)
    VALUES ('meta:daily-summary','meta',?, ?, ?, 'ok', '每日健康摘要发送记录')
    ON CONFLICT(source) DO UPDATE SET last_success_ms=excluded.last_success_ms, last_alert_ms=excluded.last_alert_ms`)
    .run(Date.now(), DAY_MS, Date.now())
  return true
}

// ── 独立运行入口（launchd/systemd timer：覆盖 cron 关闭时的观测盲区）──────────────
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const db = new DatabaseSync(DB_PATH)
    db.exec('PRAGMA busy_timeout = 10000')
    const cronEnabled = process.env.SERVER_CRON_ENABLED !== '0'
    const r = runHeartbeatCheck(db, { cronEnabled, alert: true })
    const sent = maybeDailySummary(db, { alert: true })
    console.log(`[heartbeat] checked=${r.checked} stale=${r.stale.length} recovered=${r.recovered.length} summary=${sent ? 'sent' : 'not-due'}`)
    for (const s of r.stale) console.log(`  ⚠ ${s.source}: ${fmtAge(s.ageMs)} > ${fmtAge(s.expectedMs)}`)
    db.close()
  } catch (err) {
    // 心跳自己不能成为故障源：打日志、正常退出
    console.log(`[heartbeat] self-check failed (non-fatal): ${err?.message ?? err}`)
  }
  process.exit(0)
}
