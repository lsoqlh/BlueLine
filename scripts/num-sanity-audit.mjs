#!/usr/bin/env node
// 财务数字合理性审计——**只读、零 LLM、不改数据**。
//
// 背景：盲测发现同一条事件线里同时存在「五粮液上半年净利 8.75 亿元 / 776 亿元 / 87.53 亿元」
// 三个互斥数字（前两个是转载错报），而分析卡此前看不到任何一个（prompt 只有事件标题）。
// 注入侧的治本修复（pipeline.buildFinancialAnchorBlock 代码消歧）已上线；本脚本负责**回扫
// 存量数据**，产出「供数据治理复核」的排行榜——本批只产清单，不做任何删除/改写（回扫=下一批
// 数据治理做）。口径与注入侧同源：复用 pipeline 的抽取/消歧纯函数，不另写一套判据。
//
// 四类判据（与工单一致）：
//   【违反校验·净利>营收】同一事件内 归母净利 > 营业收入（无「可比口径/调整后/扣非/追溯」上下文）
//   【违反校验·量级离群】同实体同指标同报告期，跨事件数值偏离中枢 >10×（或 <0.1×）
//   【违反校验·量级冲突】同上，偏离 ≥2× 且 ≤10×（五粮液 8.75 vs 87.53 正落在这一档）
//   【可疑·同比异常】|同比| > 500% 且无「扭亏/低基数/并表/重组/一次性」上下文
// 【口径污染·累计序谬】retro-restatement-suspect（C2②）：同一实体同一会计年度
// /H1//FY 累计值倒挂（中报 > 全年 等）。累计口径对同一实体必然单调不减，倒挂即
//     「旧口径行未标『已被重述』」信号（五粮液 2025 中报 194.92 亿 vs 年报 89.54 亿实证）。
//     **独立窗口**（默认近 400 天，--retro-days 可调）：H1 与 FY 事件相隔常逾 90 天，
//     默认窗口抓不到配对；其余三类判据仍按 --days 窗口。只报告不修。
//
// 用法：
//   node scripts/num-sanity-audit.mjs                 # 近 90 天，top 30，文本
//   node scripts/num-sanity-audit.mjs --days=180 --limit=50
//   node scripts/num-sanity-audit.mjs --retro-days=400  # 口径污染检查窗口（独立）
//   node scripts/num-sanity-audit.mjs --json          # 机器可读（给数据治理脚本用）
//   BLUE_LINE_DB_FILE=/tmp/copy.sqlite node scripts/num-sanity-audit.mjs   # 跑副本库
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { extractFinancialQuantities, disambiguateFinancialGroup } from '../server/pipeline.mjs'

const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}
const DAYS = Math.max(1, Number(arg('days', 90)) || 90)
// 口径污染（累计序谬）独立窗口：H1 与 FY 事件相隔常逾 90 天（年报次年 4 月才出），
// 沿用 --days 会永远配不上对——这是 五粮液实证的教训。
const RETRO_DAYS = Math.max(DAYS, Number(arg('retro-days', 400)) || 400)
const LIMIT = Math.max(1, Number(arg('limit', 30)) || 30)
const AS_JSON = process.argv.includes('--json')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const dbFile = dbArg ? dbArg.slice(5) : DB_FILE

const db = new DatabaseSync(dbFile, { readOnly: true })
db.exec('PRAGMA busy_timeout=15000;')
const since = new Date(Date.now() - DAYS * 86400_000).toISOString().slice(0, 10)

// ── 上下文豁免（出现即不算违反：可比口径 / 会计调整 / 同比基数异常说明）──
const COMPARABILITY_RE = /可比口径|调整后|扣非|追溯|重述|并表|口径|剥离|汇率影响/
const BASE_EFFECT_RE = /扭亏|基数|并表|重组|一次性|去年同期为负|由亏|亏损收窄|低基数|新产能|产能爬坡/

const rows = db.prepare(
  `SELECT id, date, title, summary FROM events WHERE substr(date, 1, 10) >= ? ORDER BY date DESC`
).all(since)
const entByEvent = new Map()
for (const r of db.prepare(`SELECT event_id, entity_ref FROM event_entities`).all()) {
  if (!entByEvent.has(r.event_id)) entByEvent.set(r.event_id, [])
  entByEvent.get(r.event_id).push(r.entity_ref)
}
const nameByRef = new Map()
for (const r of db.prepare(`SELECT ref, ticker, name, name_zh FROM entities`).all()) {
  nameByRef.set(r.ref, r.name_zh || r.name || r.ticker || r.ref)
}
const labelOfRef = (ref) => `${nameByRef.get(ref) ?? ref}(${ref})`

const findings = []
const push = (kind, score, ref, detail, evId, evTitle) => {
  findings.push({ kind, score, ref: ref ?? '', entity: ref ? labelOfRef(ref) : '', detail, eventId: evId ?? '', title: String(evTitle ?? '').slice(0, 60) })
}

// 单事件文本 → 去重后的财务量（同 base 只留一次）——主循环与口径污染检查共用，判据不漂移。
const readEvent = (ev) => {
  const text = `${String(ev.title ?? '')}。${String(ev.summary ?? '')}`
  const seen = new Set()
  const items = extractFinancialQuantities(text).filter((it) => {
    if (seen.has(it.base)) return false
    seen.add(it.base)
    return true
  })
  return { text, items }
}

// 报告期关键词复用注入侧同款判据（这里只需粗分，跨年由 year 兜底）。
const periodOf = (text, dateStr) => {
  const year = (text.match(/(20\d{2})\s*年/) ?? [])[1] ?? String(dateStr ?? '').slice(0, 4)
  const ptype = /半年报|半年度|中报|上半年|H1/i.test(text) ? 'h1'
    : /一季报|一季度|Q1/i.test(text) ? 'q1'
      : /二季报|二季度|Q2/i.test(text) ? 'q2'
        : /三季报|三季度|Q3/i.test(text) ? 'q3'
          : /四季报|四季度|Q4/i.test(text) ? 'q4'
            : /年报|年度报告|全年|财年|FY/i.test(text) ? 'fy' : 'unknown'
  return { ptype, year }
}

// 指标组 key：主体::类别::报告期（含年份）——跨报告期（2026 中报 vs 2025 中报）不是冲突。
const groups = new Map() // `${ref}::${subject}::${kind}::${period}` → items[]
let scanned = 0
for (const ev of rows) {
  const { text, items } = readEvent(ev)
  if (!items.length) continue
  scanned++
  const refs = entByEvent.get(ev.id) ?? []
  const { ptype, year } = periodOf(text, ev.date)
  const period = ptype + '|' + year

  // ── 判据 1：同一事件内 净利 > 营收（无可比口径上下文）──
  if (!COMPARABILITY_RE.test(text)) {
    const profits = items.filter((i) => i.subject === 'profit' && i.kind === 'money')
    const revenues = items.filter((i) => i.subject === 'revenue' && i.kind === 'money')
    for (const p of profits) {
      for (const r of revenues) {
        if (p.base > r.base) {
          push('净利>营收', 100 + Math.min(20, Math.log10(p.base / r.base) * 10),
            refs[0], `净利 ${p.value}${p.unit} > 营收 ${r.value}${r.unit}`, ev.id, ev.title)
        }
      }
    }
  }
  // ── 判据 2：|同比| > 500% 且无基数异常上下文 ──
  for (const y of items.filter((i) => i.kind === 'percent' && i.yoy && Math.abs(i.value) > 500)) {
    if (!BASE_EFFECT_RE.test(text)) {
      push('同比异常', 60, refs[0], `同比 ${y.value}%（>500% 无基数说明）`, ev.id, ev.title)
    }
  }
  // ── 判据 3 数据准备：按 实体×指标×类别×单位×报告期 归组 ──
  // 单位进 key：亿元 vs 元 是两个量纲（每股 -1.49 元 vs 净亏损 -15 亿元），同组比较会出
  // 1e9× 的假离群。同单位（亿元 vs 亿元）才是「同源可比」。
  for (const ref of refs) {
    for (const it of items) {
      const key = `${ref}::${it.subject}::${it.kind}::${it.unit}::${period}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ ...it, evId: ev.id, evTitle: String(ev.title ?? ''), evDate: String(ev.date ?? '').slice(0, 10) })
    }
  }
}

// ── 判据 3：跨事件同源量级比对（复用注入侧消歧函数，判据同源不漂移）──
const round2sig = (x) => {
  if (!Number.isFinite(x) || x <= 0) return x
  const f = Math.pow(10, Math.ceil(Math.log10(x)) - 2)
  return Math.round(x / f) * f
}
for (const [key, items] of groups) {
  if (new Set(items.map((i) => i.evId)).size < 2) continue // 单事件无跨源比对
  const [ref] = key.split('::')
  const { anchor, conflicts, outliers } = disambiguateFinancialGroup(items)
  if (!anchor) continue
  for (const o of outliers) {
    const ratio = Number(round2sig(Math.abs(o.base) / Math.abs(anchor.base)).toFixed(2))
    push('量级离群', 90, ref,
      `${o.rep?.value}${o.rep?.unit} vs 已核实 ${anchor.rep?.value}${anchor.rep?.unit}（${ratio}×）`,
      o.rep?.evId, o.rep?.evTitle)
  }
  for (const c of conflicts) {
    const ratio = Number(round2sig(Math.abs(c.base) / Math.abs(anchor.base)).toFixed(2))
    push('量级冲突', 70, ref,
      `${c.rep?.value}${c.rep?.unit} vs 已核实 ${anchor.rep?.value}${anchor.rep?.unit}（${ratio}×）`,
      c.rep?.evId, c.rep?.evTitle)
  }
}

// ── 判据 4：口径污染（累计序谬）→ retro-restatement-suspect（C2②）──
// 独立窗口（RETRO_DAYS，默认 400 天）：H1 与 FY 事件相隔常逾 90 天（年报次年 4 月才出），
// 沿用 --days 窗口会永远配不上对——五粮液实证：中报事件、年报事件。
// 只收 kind='money' 且两值均 > 0 的相邻累计期：利润为负时累计本就不单调（H1 -50 亿 →
// FY -10 亿是修复不是倒挂）。子公司事件挂母公司页仍可能误报（存量已知问题，见文件头）。
const PERIOD_CHAIN = ['q1', 'h1', 'q3', 'fy']
const PERIOD_CN = { q1: '一季报', h1: '中报', q3: '三季报', fy: '年报' }
const retroSince = new Date(Date.now() - RETRO_DAYS * 86400_000).toISOString().slice(0, 10)
// 更正/重述类公告是「解释」不是报告期口径行——其数字跨期混合（五粮液更正公告同时含
// 一季报/半年报/三季报的原值与重述值），且标题含「半年报」会被 periodOf 误判为 H1，
// 入桶即污染代表值（实证：补录 ev-restate-000858sz-20260430 后代表值被顶成 148.6 亿）。
const RESTATEMENT_EVENT_RE = /会计差错更正|前期差错|追溯调整|追溯重述|重新表述|重述/
const retroRows = db.prepare(
  `SELECT id, date, title, summary FROM events WHERE substr(date, 1, 10) >= ? ORDER BY date DESC`
).all(retroSince)
const yearGroups = new Map() // `${ref}::${subject}::${unit}::${year}` → Map(period → items[])
for (const ev of retroRows) {
  if (RESTATEMENT_EVENT_RE.test(String(ev.title ?? ''))) continue
  const { text, items } = readEvent(ev)
  if (!items.length) continue
  const refs = entByEvent.get(ev.id) ?? []
  if (!refs.length) continue
  const { ptype, year } = periodOf(text, ev.date)
  if (!PERIOD_CHAIN.includes(ptype) || !/^20\d{2}$/.test(year)) continue
  for (const ref of refs) {
    for (const it of items) {
      if (it.kind !== 'money') continue
      const yk = `${ref}::${it.subject}::${it.unit}::${year}`
      if (!yearGroups.has(yk)) yearGroups.set(yk, new Map())
      const byPeriod = yearGroups.get(yk)
      if (!byPeriod.has(ptype)) byPeriod.set(ptype, [])
      byPeriod.get(ptype).push({ ...it, evId: ev.id, evTitle: String(ev.title ?? ''), evDate: String(ev.date ?? '').slice(0, 10) })
    }
  }
}
const inversions = []
for (const [yk, byPeriod] of yearGroups) {
  const [ref, subject, , year] = yk.split('::')
  // 每期代表值：同值最多者优先（跨源转载同口径），并列取最新事件
  const rep = new Map()
  for (const [ptype, items] of byPeriod) {
    const byBase = new Map()
    for (const it of items) {
      const k = String(it.base)
      if (!byBase.has(k)) byBase.set(k, [])
      byBase.get(k).push(it)
    }
    let best = null
    for (const arr of byBase.values()) {
      const pick = arr.slice().sort((a, b) => String(b.evDate).localeCompare(String(a.evDate)))[0]
      if (!best || arr.length > best.n || (arr.length === best.n && String(pick.evDate) > String(best.pick.evDate))) best = { n: arr.length, pick }
    }
    if (best) rep.set(ptype, best.pick)
  }
  const chain = PERIOD_CHAIN.filter((p) => rep.has(p))
  for (let i = 0; i + 1 < chain.length; i++) {
    const a = rep.get(chain[i])
    const b = rep.get(chain[i + 1])
    if (!(a && b) || !(a.base > 0 && b.base > 0)) continue
    if (!(a.base > b.base * 1.001)) continue
    inversions.push({ ref, subject, year, shortP: chain[i], longP: chain[i + 1], a, b })
  }
}
// 营收倒挂集：营收累计恒单调不减，倒挂即口径问题。利润倒挂则可能是 / 单季亏损
// （9.15 亿前三季 → 6.19 亿全年 = 亏 2.96 亿，旗滨集团实证）——但站内未必有营收对照
//   营收同年也倒挂 → 强信号（口径污染，五粮液收入 527.71→235.10 与利润同步倒挂）；
//   有营收且未倒挂 → 疑单季亏损，降分（45）交人工辨；
//   完全无营收数据 → 无从判别，保分（80）但标注需人工辨。
const revYears = new Set()
for (const yk of yearGroups.keys()) {
  const [r, s, , y] = yk.split('::')
  if (s === 'revenue') revYears.add(`${r}::${y}`)
}
const revInverted = new Set(inversions.filter((x) => x.subject === 'revenue').map((x) => `${x.ref}::${x.year}`))
for (const inv of inversions) {
  const { ref, subject, year, a, b } = inv
  const ctx = COMPARABILITY_RE.test(`${a.evTitle}。${b.evTitle}`) ? '；标题含追溯/重述口径词' : ''
  const revCase = subject === 'profit'
    ? (revInverted.has(`${ref}::${year}`) ? 'sync' : revYears.has(`${ref}::${year}`) ? 'quarter' : 'norev')
    : 'na'
  const note = revCase === 'quarter' ? '；营收未倒挂，疑单季亏损'
    : revCase === 'norev' ? '；无营收对照，需人工辨' : ''
  push('retro-restatement-suspect', revCase === 'quarter' ? 45 : (ctx ? 55 : 80), ref,
    `${year}年${PERIOD_CN[inv.shortP]} ${a.value}${a.unit} > ${PERIOD_CN[inv.longP]} ${b.value}${b.unit}（累计倒挂，对照 ${b.evId}${ctx}${note}）`,
    a.evId, a.evTitle)
}

findings.sort((a, b) => b.score - a.score || a.kind.localeCompare(b.kind))
const top = findings.slice(0, LIMIT)
const byKind = {}
for (const f of findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1

if (AS_JSON) {
  console.log(JSON.stringify({ db: dbFile.split('/').at(-1), days: DAYS, retroDays: RETRO_DAYS, eventsScanned: scanned, total: findings.length, byKind, top }, null, 2))
} else {
  console.log(`财务数字合理性审计（只读）｜库 ${dbFile.split('/').at(-1)}｜近 ${DAYS} 天｜口径污染窗口 ${RETRO_DAYS} 天｜含财务数字事件 ${scanned} 条｜命中 ${findings.length} 条`)
  console.log(`分类：${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join('｜') || '无'}\n`)
  for (const f of top) {
    console.log(`[${f.kind}] ${f.entity || '（无实体）'} — ${f.detail}`)
    if (f.eventId) console.log(`    ${f.eventId}  ${f.title}`)
  }
  if (findings.length > top.length) console.log(`\n…另有 ${findings.length - top.length} 条（--limit=N 可调）`)
  console.log('\n注：本清单只作数据治理复核输入，不改任何数据；回扫修复由下一批数据治理执行。')
}
