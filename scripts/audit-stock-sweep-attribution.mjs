#!/usr/bin/env node
// 只读审计（可重复运行，不改代码/不写库/不删数据）：origin='stock-sweep' 的 event_entities
// 链接误归因 + management_statements 跨主体噪声。
//
// 用法：node scripts/audit-stock-sweep-attribution.mjs [--json] [--top 50] [--cleanup-sql]
//   --json        输出机器可读 JSON（含全部疑似实例清单，供清理清单生成）
//   --top N       top 实例条数（默认 50）
//   --cleanup-sql 打印只读清理草案 SQL（只打印不执行）：
//                 stock-sweep 仅含「同事件已有 evidence 链到真身实体」的可安全解挂子集，
//                 其余疑似与 mgmt 疑似以注释形式列出待人工复核。
//   BLUE_LINE_DB 环境变量可覆盖库路径（默认 ../server/blueline.sqlite）
//
// 证据口径与写路径同源：persistState 的 tickerDict = buildDynamicEntityTerms(entities 表,
// STOCK_TOPICS)；linkVerdict 的 termHit（ASCII 词边界 i 匹配 / CJK 子串）与 baseHit
// （≥3 字符代码、常见英文词代码大小写敏感、纯数字 base 屏蔽）在此处原样复制预编译，
// 只把「逐条调用 linkVerdict」改为「逐实体预编译正则」——语义一致，仅提速。
//
// 判定规则（公司实体，text = title + summary，与 writeEvent 的 linkVerdict 同 span）：
//   - own     = 链接实体自身的名称/别名/代码命中文本
//   - others  = 其他公司实体的名称/别名/代码命中文本（排除商品 SPOT-* 键与自身键）
//   - 疑似误挂 = !own && others.length > 0；others 同时给出证据实体与命中词。
//   - 附注：!own && others.length === 0 的计入「无任何公司证据」桶（结构性挂链，宏观/板块噪声）。
// management_statements 同口径：text = source_title + quote + summary，own 键 = 行 ticker。
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  buildDynamicEntityTerms,
  COMMODITY_ENTITY_TERMS,
  // 守卫同步（本批）：复制版匹配器必须与生产 linkVerdict/termHit/baseHit 同口径
  // 否则审计报的「疑似误挂」与写路径裁决不一致。三件套 = R3 裸代码屏蔽（P）/ R3 场所降级
  // （venue，命中即通道非主体）/ 2 字中文别名子串守卫（港铁⊂黑德兰港铁矿石）。
  ENTITY_BARE_CODE_BLOCKLIST,
  cjkShortAliasGuard,
  venueContextReject,
} from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_PATH = process.env.BLUE_LINE_DB ?? join(__dirname, '../server/blueline.sqlite')

// ── 与 ticker-entities.mjs 同口径的匹配器（baseHit/termHit 未导出，此处复制语义）──
const COMMON_WORD_TICKERS = new Set(['GOLD', 'NOW', 'COST', 'ALL', 'SPY', 'YORK'])
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function compileBase(key) {
  const base = key.split('.')[0]
  if (!base || base.length < 3) return null
  // R3 裸代码屏蔽（与 baseHit 同口径）：纯数字 base 与 ENTITY_BARE_CODE_BLOCKLIST 实体
  // 只认带交易所后缀的全写代码，裸代码不参与词边界匹配。
  if (/^\d+$/.test(base) || ENTITY_BARE_CODE_BLOCKLIST.has(key)) {
    if (!key.includes('.')) return null
    return new RegExp(`\\b${escapeRegExp(key.toUpperCase())}\\b`, 'i')
  }
  const upper = base.toUpperCase()
  const esc = escapeRegExp(upper)
  return COMMON_WORD_TICKERS.has(upper)
    ? new RegExp(`\\b${esc}\\b`)
    : new RegExp(`\\b${esc}\\b`, 'i')
}

function compileTerms(terms) {
  const compiled = []
  for (const t of terms ?? []) {
    const s = String(t)
    if (/^[\x20-\x7e]+$/.test(s)) {
      compiled.push({ kind: 're', label: s, re: new RegExp(`\\b${escapeRegExp(s)}\\b`, 'i') })
    } else {
      compiled.push({ kind: 'cjk', label: s, lower: s.toLowerCase() })
    }
  }
  return compiled
}

function compileKey(key, terms) {
  return { key, terms: compileTerms(terms), baseRe: compileBase(key) }
}

// 命中返回词标签（base 代码命中返回 `code:KEY`），未命中返回 null。
function matchKey(c, raw, lower) {
  if (!c) return null
  for (const t of c.terms) {
    if (t.kind === 're') {
      if (t.re.test(raw)) return t.label
    } else if (lower.includes(t.lower)) {
      // 守卫（与 termHit 同口径）：2 字中文别名落在排除短语跨度内 → 该次出现不算命中
      if (!cjkShortAliasGuard(t.label, raw)) continue
      return t.label
    }
  }
  if (c.baseRe && c.baseRe.test(raw)) return `code:${c.key}`
  return null
}

const truncate = (s, n = 96) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const asCleanupSql = args.includes('--cleanup-sql')
  const topN = Number(args[args.indexOf('--top') + 1] ?? 50) || 50

  const db = new DatabaseSync(DB_PATH, { readOnly: true })
  const report = { db: DB_PATH }

  // ── 证据字典（与 persistState tickerDict 同源）────────────────────────────
  const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases, type FROM entities`).all()
  const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
  const comp = new Map()
  for (const [key, terms] of Object.entries(dict)) comp.set(key, compileKey(key, terms))
  // ref → 预编译键（company 的 ref == ticker；此处兜底个别 ref≠ticker 的行）
  const refToComp = new Map()
  for (const r of entityRows) {
    const c = comp.get(r.ticker) || comp.get(r.ref) || (r.ticker || r.ref ? compileKey(r.ticker || r.ref, []) : null)
    refToComp.set(r.ref, c)
  }
  const display = new Map()
  for (const r of entityRows) display.set(r.ref, r.name_zh || r.name || r.ref)
  const commodityByRow = new Set(entityRows.filter((r) => r.type === 'commodity').map((r) => r.ref))
  const isCommodity = (k) => Object.hasOwn(COMMODITY_ENTITY_TERMS, k) || commodityByRow.has(k)
  const companyKeys = [...comp.keys()].filter((k) => !isCommodity(k))

  // ── origin 分布（全表）─────────────────────────────────────────────────────
  const originDist = {}
  for (const r of db.prepare(`SELECT COALESCE(origin,'(null)') AS o, COUNT(*) AS c FROM event_entities GROUP BY o ORDER BY c DESC`).all()) {
    originDist[r.o] = r.c
  }
  report.originDistribution = originDist

  // ── stock-sweep 链接审计 ────────────────────────────────────────────────────
  const links = db.prepare(`
    SELECT ee.event_id, ee.entity_ref, e.date, e.title, e.summary
    FROM event_entities ee JOIN events e ON e.id = ee.event_id
    WHERE ee.origin = 'stock-sweep'
    ORDER BY e.date DESC`).all()
  // 同事件其他链接（判断事件是否已正确挂在真身实体上）
  const eventLinkMap = new Map()
  for (const r of db.prepare(`
    SELECT event_id, entity_ref, origin FROM event_entities
    WHERE event_id IN (SELECT event_id FROM event_entities WHERE origin='stock-sweep')`).all()) {
    if (!eventLinkMap.has(r.event_id)) eventLinkMap.set(r.event_id, [])
    eventLinkMap.get(r.event_id).push({ ref: r.entity_ref, origin: r.origin })
  }

  const sweep = { total: links.length, ownHit: 0, suspected: [], noEvidence: 0, byTicker: new Map() }
  for (const L of links) {
    const text = `${L.title ?? ''} ${L.summary ?? ''}`
    const lower = text.toLowerCase()
    const ownC = refToComp.get(L.entity_ref)
    const ownMatched = matchKey(ownC, text, lower)
    const others = []
    for (const k of companyKeys) {
      if (k.toLowerCase() === String(L.entity_ref).toLowerCase()) continue
      const hit = matchKey(comp.get(k), text, lower)
      // R3 场所降级（与 linkVerdict 同口径）：披露语境里的场所提及是通道不是主体，
      // 写路径已 reject —— 不计入「他司证据」，否则审计会报出不存在的「疑似误挂」。
      if (hit && venueContextReject(dict, k, text)) continue
      if (hit) others.push({ key: k, term: hit, name: display.get(k) ?? k })
    }
    const record = {
      eventId: L.event_id,
      date: L.date,
      title: L.title,
      ref: L.entity_ref,
      refName: display.get(L.entity_ref) ?? L.entity_ref,
      others,
      otherLinks: eventLinkMap.get(L.event_id) ?? [],
      ownUnverifiable: !ownC || ownC.terms.length === 0,
    }
    if (ownMatched) {
      sweep.ownHit++
    } else if (others.length > 0) {
      sweep.suspected.push(record)
      sweep.byTicker.set(L.entity_ref, (sweep.byTicker.get(L.entity_ref) ?? 0) + 1)
    } else {
      sweep.noEvidence++
    }
  }
  sweep.suspected.sort((a, b) => b.others.length - a.others.length || String(b.date ?? '').localeCompare(String(a.date ?? '')))
  sweep.byTickerSorted = [...sweep.byTicker.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([ref, n]) => ({ ref, name: display.get(ref) ?? ref, count: n }))
  sweep.unverifiableAmongSuspected = sweep.suspected.filter((r) => r.ownUnverifiable).length
  report.stockSweep = {
    totalLinks: sweep.total,
    ownHit: sweep.ownHit,
    suspected: sweep.suspected.length,
    suspectedUnverifiableEntity: sweep.unverifiableAmongSuspected,
    noEvidence: sweep.noEvidence,
    topInstances: sweep.suspected.slice(0, topN),
    byTickerTop20: sweep.byTickerSorted,
  }

  // ── management_statements 跨主体噪声 ────────────────────────────────────────
  const mgmtRows = db.prepare(`
    SELECT id, ticker, date, source_type, source_title, quote, summary
    FROM management_statements ORDER BY date DESC`).all()
  const mgmt = { total: mgmtRows.length, ownHit: 0, suspected: [], noEvidence: 0, byTicker: new Map() }
  for (const M of mgmtRows) {
    const text = [M.source_title, M.quote, M.summary].filter(Boolean).join(' ')
    const lower = text.toLowerCase()
    const ownC = comp.get(M.ticker) || (M.ticker ? compileKey(M.ticker, []) : null)
    const ownMatched = matchKey(ownC, text, lower)
    const others = []
    for (const k of companyKeys) {
      if (k.toLowerCase() === String(M.ticker).toLowerCase()) continue
      const hit = matchKey(comp.get(k), text, lower)
      if (hit) others.push({ key: k, term: hit, name: display.get(k) ?? k })
    }
    const record = {
      id: M.id,
      ticker: M.ticker,
      name: display.get(M.ticker) ?? M.ticker,
      date: M.date,
      sourceType: M.source_type,
      sourceTitle: M.source_title,
      quote: M.quote,
      others,
      ownUnverifiable: !ownC || ownC.terms.length === 0,
    }
    if (ownMatched) mgmt.ownHit++
    else if (others.length > 0) {
      mgmt.suspected.push(record)
      mgmt.byTicker.set(M.ticker, (mgmt.byTicker.get(M.ticker) ?? 0) + 1)
    } else {
      mgmt.noEvidence++
    }
  }
  mgmt.suspected.sort((a, b) => b.others.length - a.others.length || String(b.date ?? '').localeCompare(String(a.date ?? '')))
  mgmt.byTickerSorted = [...mgmt.byTicker.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([t, n]) => ({ ticker: t, name: display.get(t) ?? t, count: n }))
  report.mgmt = {
    total: mgmt.total,
    ownHit: mgmt.ownHit,
    suspected: mgmt.suspected.length,
    noEvidence: mgmt.noEvidence,
    topInstances: mgmt.suspected.slice(0, topN),
    byTickerTop20: mgmt.byTickerSorted,
  }

  db.close()

  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  if (asCleanupSql) {
    // ── 只读清理草案（只打印，不执行、不写库）──────────────────────────────
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`
    const safeDetach = []
    const needsReview = []
    for (const r of sweep.suspected) {
      const otherRefs = new Set(r.others.map((o) => o.key))
      const ev = r.otherLinks.filter((l) => l.ref !== r.ref && otherRefs.has(l.ref) && l.origin === 'evidence')
      if (ev.length > 0) safeDetach.push(r)
      else needsReview.push(r)
    }
    console.log(`-- 只读清理草案（由 audit-stock-sweep-attribution.mjs 生成；未执行；执行前先备份并停 cron）`)
    console.log(`-- 依据：同事件已有 origin='evidence' 链到事件真身实体 → 本条 stock-sweep 冗余，解挂不丢事件`)
    console.log(`-- stock-sweep 可安全解挂 ${safeDetach.length} 条：`)
    console.log(`BEGIN;`)
    console.log(`DELETE FROM event_entities WHERE origin='stock-sweep' AND (event_id, entity_ref) IN (`)
    console.log(safeDetach.map((r) => `  (${q(r.eventId)}, ${q(r.ref)})`).join(',\n'))
    console.log(`);`)
    console.log(`COMMIT;`)
    console.log(`--`)
    console.log(`-- 需人工复核 ${needsReview.length} 条（同事件无 evidence 他链；含孪生/别名缺口，删前逐条核对）：`)
    for (const r of needsReview) {
      console.log(`--   ${r.ref} | ${r.eventId} | ${truncate(r.title, 60)}`)
    }
    console.log(`--`)
    console.log(`-- management_statements 疑似跨主体 ${mgmt.suspected.length} 行（删前复核：可能含正当同业点名）：`)
    console.log(`-- DELETE FROM management_statements WHERE id IN (${mgmt.suspected.map((r) => q(r.id)).join(',')});`)
    console.log(`-- 无公司证据 ${mgmt.noEvidence} 行（华宝期货挂 BHP.AX 类，需逐行复核，不列入批量草案）`)
    return
  }

  // ── 人类可读输出 ────────────────────────────────────────────────────────────
  console.log(`只读审计：stock-sweep 误归因 / management_statements 跨主体噪声`)
  console.log(`库：${DB_PATH}`)
  console.log(`\n== origin 分布（event_entities 全表）==`)
  for (const [o, c] of Object.entries(originDist)) console.log(`  ${String(o).padEnd(16)} ${c}`)

  console.log(`\n== 1. stock-sweep 链接（共 ${sweep.total} 条）==`)
  console.log(`  本公司证据命中：${sweep.ownHit}`)
  console.log(`  疑似误挂（有他公司证据、无本公司证据）：${sweep.suspected.length}` +
    (sweep.unverifiableAmongSuspected ? `（其中 ${sweep.unverifiableAmongSuspected} 条实体无名、无法验证）` : ''))
  console.log(`  无任何公司证据（结构性挂链/宏观板块噪声）：${sweep.noEvidence}`)
  console.log(`\n  top ${Math.min(topN, sweep.suspected.length)} 疑似误挂实例（按证据实体数降序）：`)
  sweep.suspected.slice(0, topN).forEach((r, i) => {
    const ev = r.others.slice(0, 3).map((o) => `${o.name}(${o.term})`).join(', ') + (r.others.length > 3 ? ` +${r.others.length - 3}` : '')
    const otherLinkStr = r.otherLinks.filter((l) => l.ref !== r.ref).map((l) => `${l.ref}:${l.origin}`).slice(0, 3).join(' ') || '无'
    console.log(`  ${String(i + 1).padStart(2)}. [${r.date}] ${r.ref}(${r.refName}) ← ${ev}\n       ${truncate(r.title)}\n       同事件他链: ${otherLinkStr}`)
  })
  console.log(`\n  按 ticker 聚合 top 20：`)
  sweep.byTickerSorted.forEach((t, i) => console.log(`  ${String(i + 1).padStart(2)}. ${t.ref}(${t.name}) ${t.count} 条`))

  console.log(`\n== 2. management_statements 跨主体噪声（共 ${mgmt.total} 行）==`)
  console.log(`  本行 ticker 证据命中：${mgmt.ownHit}`)
  console.log(`  疑似跨主体（含其他实体名、不含本行实体名）：${mgmt.suspected.length}`)
  console.log(`  无任何公司证据（研报式点评/宏观/板块，如华宝期货挂 BHP.AX 类）：${mgmt.noEvidence}`)
  console.log(`\n  top ${Math.min(topN, mgmt.suspected.length)} 疑似实例：`)
  mgmt.suspected.slice(0, topN).forEach((r, i) => {
    const ev = r.others.slice(0, 3).map((o) => `${o.name}(${o.term})`).join(', ') + (r.others.length > 3 ? ` +${r.others.length - 3}` : '')
    console.log(`  ${String(i + 1).padStart(2)}. [${r.date}] ${r.ticker}(${r.name}) ← ${ev} [${r.sourceType}]`)
    console.log(`       ${truncate(r.quote || r.sourceTitle)}`)
  })
  console.log(`\n  按 ticker 聚合 top 20：`)
  mgmt.byTickerSorted.forEach((t, i) => console.log(`  ${String(i + 1).padStart(2)}. ${t.ticker}(${t.name}) ${t.count} 行`))

  console.log(`\n（--json 输出全量疑似清单，供只读清理清单生成；本脚本不执行任何写操作）`)
}

main()
