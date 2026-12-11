#!/usr/bin/env node
// 数据存储体检（供 LLM 审查）：产出结构化数据画像，覆盖 db-doctor 没查的维度——
// 引用完整性（所有关联表的孤儿）、坐标/日期合法性、ticker 规范化残留、forecast 双写一致性、
// 重复检测、存储设计观察。只读，不改数据。输出 markdown 到 stdout（或 --json）。
//
// 用法：node scripts/db-audit.mjs            # markdown 报告
//       node scripts/db-audit.mjs --json     # 机器可读
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { titleSimScore } from '../server/modules/process/util.mjs'
import { sameFactConflicts } from '../server/modules/process/company-action-context.mjs' // 同事实互斥探测（写路径同源）

const asJson = process.argv.includes('--json')
const db = new DatabaseSync(DB_FILE, { readOnly: true })
db.exec('PRAGMA busy_timeout=15000;')

const q = (sql, ...args) => db.prepare(sql).all(...args)
const q1 = (sql, ...args) => db.prepare(sql).get(...args)
const n = (sql, ...args) => Number(q1(sql, ...args)?.c ?? 0)

const report = { sections: [] }
function sec(title) {
  const s = { title, items: [] }
  report.sections.push(s)
  return s
}
function item(s, name, detail) { s.items.push({ name, detail }) }

// ── 1. 引用完整性（每张关联表的孤儿）──────────────────────────────────────
const ref = sec('1. 引用完整性（孤儿记录）')
const integrity = [
  ['event_entities.event_id → events', 'SELECT COUNT(*) c FROM event_entities ee WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id=ee.event_id)'],
  ['event_entities.entity_ref → entities', 'SELECT COUNT(*) c FROM event_entities ee WHERE NOT EXISTS (SELECT 1 FROM entities en WHERE en.ref=ee.entity_ref)'],
  ['story_events.story_id → stories', 'SELECT COUNT(*) c FROM story_events se WHERE NOT EXISTS (SELECT 1 FROM stories s WHERE s.id=se.story_id)'],
  ['story_events.event_id → events', 'SELECT COUNT(*) c FROM story_events se WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id=se.event_id)'],
  ['event_subject_tags.event_id → events', 'SELECT COUNT(*) c FROM event_subject_tags t WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id=t.event_id)'],
  ['event_subject_tags.tag → subject_tags', 'SELECT COUNT(*) c FROM event_subject_tags t WHERE NOT EXISTS (SELECT 1 FROM subject_tags st WHERE st.path=t.tag)'],
  ['event_sources.event_id → events', 'SELECT COUNT(*) c FROM event_sources es WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id=es.event_id)'],
  ['event_sources.source_id → sources', 'SELECT COUNT(*) c FROM event_sources es WHERE NOT EXISTS (SELECT 1 FROM sources s WHERE s.id=es.source_id)'],
  ['stock_market.ticker → entities.ticker', 'SELECT COUNT(*) c FROM stock_market sm WHERE NOT EXISTS (SELECT 1 FROM entities en WHERE en.ticker=sm.ticker)'],
]
for (const [name, sql] of integrity) item(ref, name, `${n(sql)} 条孤儿`)

// forecast_events.story_id 指向 topic story 或 stock-<ticker>（虚拟视图，无 story 行）
const feOrphans = q(`SELECT DISTINCT fe.story_id FROM forecast_events fe
  WHERE NOT EXISTS (SELECT 1 FROM stories s WHERE s.id=fe.story_id)
    AND NOT EXISTS (SELECT 1 FROM entities e WHERE fe.story_id = 'stock-' || lower(replace(e.ticker, '.', '-')))`)
item(ref, 'forecast_events.story_id → story/entity', `${feOrphans.length} 个悬空（${feOrphans.map((r) => r.story_id).join('、') || '无'}）`)

// entity_relations 两端
const relOrphans = [
  ['entity_relations.from_ref → entities', 'SELECT COUNT(*) c FROM entity_relations r WHERE NOT EXISTS (SELECT 1 FROM entities en WHERE en.ref=r.from_ref)'],
  ['entity_relations.to_ref → entities', 'SELECT COUNT(*) c FROM entity_relations r WHERE NOT EXISTS (SELECT 1 FROM entities en WHERE en.ref=r.to_ref)'],
]
for (const [name, sql] of relOrphans) item(ref, name, `${n(sql)} 条孤儿`)

// 反向：events 无任何关联（db-doctor 已有 orphan-events，这里补「有 story_events 但 story 缺失」等方向）
item(ref, '无专题也无实体的孤儿事件', `${n(`SELECT COUNT(*) c FROM events e WHERE NOT EXISTS (SELECT 1 FROM story_events se WHERE se.event_id=e.id) AND NOT EXISTS (SELECT 1 FROM event_entities ee WHERE ee.event_id=e.id)`)} 条`)

// ── 2. 坐标与日期合法性 ───────────────────────────────────────────────────
const geo = sec('2. 坐标/日期合法性')
item(geo, 'events.lat 超出 ±90', `${n('SELECT COUNT(*) c FROM events WHERE lat IS NOT NULL AND (lat < -90 OR lat > 90)')} 条`)
item(geo, 'events.lon 超出 ±180', `${n('SELECT COUNT(*) c FROM events WHERE lon IS NOT NULL AND (lon < -180 OR lon > 180)')} 条`)
item(geo, 'entities.lat/lon 超出范围', `${n('SELECT COUNT(*) c FROM entities WHERE (lat < -90 OR lat > 90 OR lon < -180 OR lon > 180)')} 条`)
item(geo, 'events.date 非 ISO（YYYY-MM-DD*）', `${n("SELECT COUNT(*) c FROM events WHERE date IS NOT NULL AND date NOT GLOB '????-??-??*'")} 条`)
item(geo, 'events 缺 date', `${n("SELECT COUNT(*) c FROM events WHERE date IS NULL OR date = ''")} 条`)
item(geo, 'events 缺 title', `${n("SELECT COUNT(*) c FROM events WHERE title IS NULL OR title = ''")} 条`)
item(geo, 'events 空 summary（未富化 raw 层）', `${n("SELECT COUNT(*) c FROM events WHERE summary IS NULL OR summary=''")} 条（enriched=0 应占多数）`)

// ── 3. ticker 规范化残留（normalizeTicker 之后仍存在的异常）──────────────
const tick = sec('3. ticker 规范化残留')
const badTicker = q(`SELECT ref, ticker FROM entities WHERE ticker IS NOT NULL
  AND (ticker GLOB '* *' OR ticker GLOB '*[^A-Za-z0-9.^=-]*')`)
item(tick, '含非法字符的 ticker', `${badTicker.length} 个（${badTicker.slice(0, 8).map((r) => r.ticker).join('、') || '无'}）`)
const hk5 = q(`SELECT ticker FROM entities WHERE ticker GLOB '?????.HK'`).map((r) => r.ticker)
item(tick, '.HK 前导零（>4 位）残留', `${hk5.length} 个（${hk5.join('、') || '无'}）`)
// 同名同 ref 冲突：ref 是主键，ticker 理论应唯一（同一票多代码属跨交易所，单独看）
const dupTicker = q(`SELECT ticker, COUNT(*) c FROM entities WHERE ticker IS NOT NULL GROUP BY ticker HAVING c > 1`)
item(tick, '同 ticker 多实体行', `${dupTicker.length} 组（${dupTicker.map((r) => r.ticker).join('、') || '无'}）`)
// 商品实体 SPOT-* 应是 type='commodity'，检查是否有漏成 company 的
const spotCompany = q(`SELECT ref, ticker, type FROM entities WHERE type='company' AND (ref GLOB 'SPOT-*' OR ticker GLOB 'SPOT-*')`)
item(tick, 'SPOT-* 商品实体误标 company', `${spotCompany.length} 个（${spotCompany.map((r) => r.ref).join('、') || '无'}）`)

// ── 4. forecast 双写一致性（JSON 列 vs forecast_events 表）───────────────
const fc = sec('4. forecast 双写一致性（JSON vs 表）')
// 表里 pending（含 calendar 与 result），按 story 对比 JSON 侧 pending
const storiesWithFc = q(`SELECT id, forecast FROM stories WHERE forecast IS NOT NULL AND forecast != ''`)
let jsonPendingTotal = 0, tablePendingTotal = 0, gapCount = 0
const gaps = []
const fePendingByStory = new Map(q(`SELECT story_id, COUNT(*) c FROM forecast_events WHERE kind='event' AND verdict IS NULL AND pred_type='result' GROUP BY story_id`).map((r) => [r.story_id, Number(r.c)]))
for (const s of storiesWithFc) {
  let f = {}
  try { f = JSON.parse(s.forecast) || {} } catch { continue }
  const jp = (f.events ?? []).filter((e) => !e.verdict && e.predType !== 'calendar').length
    + (f.graded ?? []).filter((g) => !g.verdict).length
  const tp = fePendingByStory.get(s.id) ?? 0
  jsonPendingTotal += jp
  tablePendingTotal += tp
  if (jp !== tp) { gapCount++; gaps.push(`${s.id}(json ${jp}/table ${tp})`) }
}
item(fc, 'JSON 待验证 vs 表待验证', `JSON ${jsonPendingTotal} / 表 ${tablePendingTotal}，${gapCount} 个专题不一致`)
if (gaps.length) item(fc, '不一致明细', gaps.slice(0, 12).join('；') + (gaps.length > 12 ? ` …共 ${gaps.length}` : ''))
// forecast_events 里 story 完全无对应（含 stock-<ticker> 虚设）
item(fc, 'forecast_events 悬空 story_id', `${feOrphans.length} 个`)
// 表里 calendar 类（应不计入命中率，只作信息）
item(fc, '表 calendar 预测', `${n("SELECT COUNT(*) c FROM forecast_events WHERE pred_type='calendar'")} 条`)
// 表里已裁决（hit/partial/miss）计数
item(fc, '表已裁决', `hit ${n("SELECT COUNT(*) c FROM forecast_events WHERE verdict='hit'")} / partial ${n("SELECT COUNT(*) c FROM forecast_events WHERE verdict='partial'")} / miss ${n("SELECT COUNT(*) c FROM forecast_events WHERE verdict='miss'")}`)
// 表里永久待验证但 JSON 已封顶丢弃的（关键卫生问题）
item(fc, '表 pending 但 JSON 无对应（可能被 20 条封顶丢弃）', `约 ${Math.max(0, tablePendingTotal - jsonPendingTotal)} 条`)

// ── 5. 重复检测 ──────────────────────────────────────────────────────────
const dup = sec('5. 重复检测')
item(dup, '精确重复事件（同 title+date）', `${n('SELECT COUNT(*) c FROM (SELECT title, date, COUNT(*) n FROM events GROUP BY title, date HAVING n>1)')} 组`)
const dupEntityName = q(`SELECT COALESCE(NULLIF(name_zh,''), NULLIF(name,'')) k, COUNT(*) c FROM entities GROUP BY k HAVING c > 1 AND k != ''`)
item(dup, '同公司名多实体（跨交易所/ADR 等）', `${dupEntityName.length} 组（${dupEntityName.map((r) => r.k).join('、') || '无'}）`)

// 近义重复事件报告（near-dupe，修订）：精确重复（同 title+date）之外
// 标题改写型重复（实测漏网：必和必拓与 Wabtec 4400 马力机车两条同日事件，bigram
// Jaccard 0.683 已过 isDupEvent 的 J1 阈值 0.48，但两条来自不同结构化批量、去重池
// 未相遇 → 双入库）。**仅报告、不清理**——清理是数据治理批的事。
// 口径：同/邻日（date 或 date+1）两两比，titleSimScore（server/modules/process/util.mjs 单一真源，
// 与写路径 isDupEvent 同函数）≥ NEAR_DUPE_MIN 即入对；srv-cal/srv-div 机器注入行
// 不参与（结构化 id 派生，同事实双写由注入窗口纪律管）。
// 分档（可行动性）：**同实体**（两事件共享 ≥1 event_entities 实体——同一条时间线上
// 的重复，清理候选）/ **跨实体**（多实体视图/不同故事的同一事实，多为设计使然）。
const NEAR_DUPE_MIN = 0.6
const nearDupe = (() => {
  const rows = q(`SELECT id, date, title FROM events
    WHERE id NOT LIKE 'srv-cal%' AND id NOT LIKE 'srv-div%' AND date IS NOT NULL
    ORDER BY date ASC`)
  const entOf = new Map()
  for (const r of q(`SELECT event_id, entity_ref FROM event_entities`)) {
    if (!entOf.has(r.event_id)) entOf.set(r.event_id, new Set())
    entOf.get(r.event_id).add(r.entity_ref)
  }
  const byDate = new Map()
  for (const r of rows) {
    const d = String(r.date).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue
    if (!byDate.has(d)) byDate.set(d, [])
    byDate.get(d).push(r)
  }
  const dates = [...byDate.keys()].sort()
  const nextOf = new Map(dates.map((d, i) => [d, dates[i + 1] ?? null]))
  const same = [], cross = []
  for (const d of dates) {
    const pool = [...byDate.get(d), ...(nextOf.get(d) ? byDate.get(nextOf.get(d)) : [])]
    for (const a of byDate.get(d)) {
      for (const b of pool) {
        if (a.id >= b.id) continue // 每对只算一次（同日互比 + 跨到次日）
        const sim = titleSimScore(a.title, b.title)
        if (sim < NEAR_DUPE_MIN) continue
        const ea = entOf.get(a.id) ?? new Set(), eb = entOf.get(b.id) ?? new Set()
        const shared = [...ea].some((x) => eb.has(x))
        ;(shared ? same : cross).push({ sim: Number(sim.toFixed(3)), a: a.id, b: b.id, date: d, title: a.title })
      }
    }
  }
  same.sort((x, y) => y.sim - x.sim)
  const rewritten = same.filter((g) => g.sim < 1)
  return { same, cross, exact: same.length - rewritten.length, rewritten }
})()
item(dup, '近义重复事件（同/邻日标题相似度 ≥0.6，仅报告）',
  `同实体 ${nearDupe.same.length} 对 = 标题完全相同 ${nearDupe.exact} 对（跨市场视图多为设计使然）+ 改写型 ${nearDupe.rewritten.length} 对（真 near-dupe，清理候选）；跨实体 ${nearDupe.cross.length} 对（多实体视图/不同故事）` +
  (nearDupe.rewritten.length ? `；改写型 top：${nearDupe.rewritten.slice(0, 5).map((g) => `${g.date}「${String(g.title).slice(0, 22)}…」sim=${g.sim}（${g.a} ↔ ${g.b}）`).join(' | ')}` : ''))

// 同事实多版本并存（修订，**仅报告**）——标题相似度去重覆盖不到
// 「同实体 + 同事实主题 + 近邻日期 + 数值/日期冲突」的同事实（实锤：BHP 派息 08/25 新闻
// 1.98 USD/09-04 vs 09-03 官方日历行 1.38 AUD；SVL DFS 07-21 成果 vs 08-28 二次报道，
// 相隔 38 天）。判据真源 = server/modules/process/company-action-context.mjs sameFactConflicts（写路径
// pipeline.mjs 同函数告警，口径不分叉）。窗口 45 天 / 近 180 天事件 / srv-cal 行不参与。
const sameFact = (() => {
  const rows = q(`SELECT id, date, title, summary FROM events
    WHERE date IS NOT NULL AND date >= date('now', '-180 day') ORDER BY date ASC`)
  const entOf = new Map()
  for (const r of q(`SELECT event_id, entity_ref FROM event_entities`)) {
    if (!entOf.has(r.event_id)) entOf.set(r.event_id, new Set())
    entOf.get(r.event_id).add(r.entity_ref)
  }
  const byEntity = new Map()
  for (const r of rows) {
    for (const ref of entOf.get(r.id) ?? []) {
      if (!byEntity.has(ref)) byEntity.set(ref, [])
      byEntity.get(ref).push(r)
    }
  }
  const hits = []
  for (const [ref, list] of byEntity) {
    if (list.length < 2) continue
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j]
        const days = Math.abs(+new Date(a.date) - +new Date(b.date)) / 86400000
        if (days > 45) continue
        for (const c of sameFactConflicts({ id: a.id, date: a.date, title: a.title, summary: a.summary }, [b])) {
          hits.push({ ref, theme: c.theme, reason: c.reason, days: c.days, a, b })
        }
      }
    }
  }
  // 分档（可行动性）：**冲突型**（exdate-conflict/amount-conflict——事实面直接互斥，如 BHP
  // 08/25「9月4日除息 1.98 USD」vs 09-03 官方日历行 1.38 AUD）vs **同主题型**
  // （same-subject——同事实的二次报道/改写，清理候选但可能是有意并存的进展条目）。
  const conflict = hits.filter((h) => h.reason === 'exdate-conflict' || h.reason === 'amount-conflict')
  const fxVariant = hits.filter((h) => h.reason === 'fx-variant')
  const sameSubject = hits.filter((h) => h.reason === 'same-subject')
  conflict.sort((x, y) => y.days - x.days)
  fxVariant.sort((x, y) => y.days - x.days)
  sameSubject.sort((x, y) => y.days - x.days)
  return { hits, conflict, fxVariant, sameSubject }
})()
const factPairTxt = (h) => `${h.ref} ${h.theme}/${h.reason} 相隔 ${h.days} 天「${String(h.a.title).slice(0, 24)}…」(${String(h.a.date).slice(0, 10)}) ↔ 「${String(h.b.title).slice(0, 24)}…」(${String(h.b.date).slice(0, 10)})`
item(dup, '同事实互斥（数值/日期冲突型，同实体 ≤45 天，仅报告）',
  sameFact.conflict.length
    ? `${sameFact.conflict.length} 对（清理/合并需人工确认，脚本不自动处置）；top：` + sameFact.conflict.slice(0, 5).map(factPairTxt).join(' | ')
    : '0 对')
item(dup, '同事实币种/口径差异（fx-variant，同实体 ≤45 天，需人工判读，仅报告）',
  sameFact.fxVariant.length
    ? `${sameFact.fxVariant.length} 对（含双上市同次分派的两种币种披露＝正常，也含 BHP 类数值错讹案例，须逐对判读）；top：` + sameFact.fxVariant.slice(0, 4).map(factPairTxt).join(' | ')
    : '0 对')
item(dup, '同事实并存（同主题二次报道型，同实体 ≤45 天，仅报告）',
  sameFact.sameSubject.length
    ? `${sameFact.sameSubject.length} 对（其中相隔 >3 天的 ${sameFact.sameSubject.filter((h) => h.days > 3).length} 对与近义重复报告不重叠，是标题改写去重的漏网面，清理候选）；top：` + sameFact.sameSubject.slice(0, 4).map(factPairTxt).join(' | ')
    : '0 对')

// ── 6. 存储设计观察（供 LLM 判断）───────────────────────────────────────
const design = sec('6. 存储设计观察')
item(design, 'events 冗余列 from_story_id/from_story_title', '事件主树干上有「来源专题」冗余列，与 story_events 关系表并存（为前端兼容）。检查是否双源漂移。')
item(design, 'events.enriched 两态存储', `enriched=0 ${n('SELECT COUNT(*) c FROM events WHERE enriched=0')} / enriched=1 ${n('SELECT COUNT(*) c FROM events WHERE enriched=1')}（raw 层零 LLM vs 富化层）`)
item(design, 'forecast 双写', 'stories.forecast JSON 列（封顶 20）+ forecast_events 全量表并存，读路径已切表，JSON 仅供印章展示。')
item(design, 'stock_market 旁路', `224 行旁路行情缓存，ticker 键控，不进 assembleState。kind 分布：${q('SELECT kind, COUNT(*) c FROM stock_market GROUP BY kind').map((r) => `${r.kind}=${r.c}`).join('、')}`)
item(design, 'meta 表单行 JSON', 'meta(key=app) 存整个应用元数据 JSON，非规范化。')
item(design, 'entities 宽表', 'entities 26 列混存「实体定义」与「个股运行时」（query/forecast/last_refreshed/empty_streak），即 story 的实体镜像。')
item(design, 'watchlists/morning_briefs 空', 'watchlists 0 行、morning_briefs 0 行（功能未启用或未回填）')

// ── 输出 ─────────────────────────────────────────────────────────────────
if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log('# 数据存储体检报告\n')
  for (const s of report.sections) {
    console.log(`\n## ${s.title}\n`)
    for (const it of s.items) console.log(`- **${it.name}**：${it.detail}`)
  }
}
