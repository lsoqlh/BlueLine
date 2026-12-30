#!/usr/bin/env node
// 个股五层归因 Phase 2：公司↔公司关联关系 LLM 抽取。
//
// 每单元 1 次 llmJSON，固定 to_ref；LLM 不产 URL、不产 confidence；
// 写库前硬校验，URL 不落库；maxCalls=20，并发 ≤2，maxEdgesPerEvent ≤3，日帽 40。
//
// 抽取单元 =（事件, 本公司 to_ref）：同一候选事件对每个 evidence 链接公司各抽一次
// （请求结构固定单一 to_ref）。幂等 = relation_extract_log 台账（单元级跳过：该事件
// 的该 to_ref 已抽过 → 零新增调用）+ entity_relations 只升不降 upsert（双保险）。
//
// 红线（旁路纪律）：抽取结果只写 entity_relations（旁路表）——绝不写 story.events
// （防前端 storySignature→回传循环，stock_market 同款）。
//
// 用法：
//   node scripts/extract-entity-relations.mjs                 # dry-run 预览（零 LLM 零写）
//   node scripts/extract-entity-relations.mjs --yes           # 执行（LLM 抽取 + 落库）
//   node scripts/extract-entity-relations.mjs --yes --ticker=LRV.AX        # 单只
//   node scripts/extract-entity-relations.mjs --yes --window=45 --max-calls=10
//
// 并行依赖（后端 //、交付中，本脚本按规范钉死签名）
// upsertExtractedRelation / listRelationEdges（access.mjs）：未就绪用本地同语义
//     兜底，helper 就绪后零代码切换（下方 const 绑定取 namespace 优先）。
// LIMITS.relationExtract（limits.mjs）：未就绪用下方 DEFAULT_RELATION_EXTRACT
// （= 规范 的值），就绪后自动生效。
// relation_extract_log 幂等建表（access.mjs ensureSchemaExtras）：未就绪由本
// 脚本以同款 DDL 自建（仅 --yes 路径；落地后有幂等 CREATE，无冲突）。
// COMPANY_RELATION_KINDS / COMMODITY_RELATION_KINDS（entity-relations.mjs）
// 未就绪用本地常量（= 规范），就绪后零代码切换。
//
// 日帽台账：scripts/.relation-extract-usage.json（本地/生产磁盘各自独立；scripts/ 不走
// deploy/upload.sh，不会被 --delete 或开发态覆盖——与 server/ 内 runtime json 的隔离
// 问题不同源）。RELATION_EXTRACT_DAILY_CALLS=0（unlimited）禁止生产用，直接拒绝执行。

import { DatabaseSync } from 'node:sqlite'
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { LIMITS } from '../server/shared/limits.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { recordLLMUsage, tokenCostCny, costInfo } from '../server/shared/metering.mjs'
import { buildDynamicEntityTerms, termHit, linkVerdict, COMMODITY_ENTITY_TERMS, buildTickerBaseIndex, normalizeEntity, isShortEntityKey } from '../server/modules/process/ticker-entities.mjs'
import { canonicalTicker } from '../server/modules/process/ticker-canonical.mjs'
import * as dbAccess from '../server/shared/db/access.mjs'
import * as entityRelations from '../server/modules/process/entity-relations.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverDir = join(__dirname, '../server')

// ── .env 加载（与 scripts/backfill-entity-names.mjs 同款，不覆盖已有环境变量）──
const envPath = join(serverDir, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

// ── 常量（未就绪回退；switch point = server/modules/process/entity-relations.mjs 新增导出）──
const COMPANY_RELATION_KINDS = entityRelations.COMPANY_RELATION_KINDS ?? ['supplier', 'customer', 'competitor', 'partner', 'indirect']
const COMMODITY_RELATION_KINDS = entityRelations.COMMODITY_RELATION_KINDS ?? ['input', 'output', 'substitute', 'complement']
const RELATION_KIND_ZH = {
  ...(entityRelations.RELATION_KIND_ZH ?? {}),
  supplier: '上游供应商', customer: '下游客户', competitor: '竞争对手', partner: '合作方', indirect: '间接传导',
}

// ── 旋钮（未就绪回退 = 规范 / 默认值；switch point = LIMITS.relationExtract）──
const DEFAULT_RELATION_EXTRACT = {
  windowDays: 60,                                  // 候选事件窗口 [today−N, today]
  maxEvents: 20,                                   // 每轮最多处理事件数
  maxCalls: 20,                                    // 每轮 LLM 调用上限
  concurrency: 2,                                  // LLM 并发 ≤2
  maxEdgesPerEvent: 3,                             // 每事件最多落 3 条边
  maxNoteChars: 120,                               // note 上限（规范 ≤120 字）
  dailyCallCap: 40,                                // 日帽（env RELATION_EXTRACT_DAILY_CALLS 可覆盖；0=unlimited 禁生产）
}
// 已落地（server/shared/limits.mjs:298）：旋钮以 LIMITS.relationExtract 为准
// （windowDays/maxEvents/concurrency/maxEdgesPerEvent/maxNoteChars 语义
// maxCalls 的口径 = 日帽 RELATION_EXTRACT_DAILY_CALLS，默认 40。
// 未就绪（旧 checkout）时回退规范默认值。
const RELATION_EXTRACT = LIMITS.relationExtract ?? DEFAULT_RELATION_EXTRACT
// 日帽（0=unlimited 禁止生产用）
const RELATION_DAILY_CALL_CAP = (() => {
  const env = Number(process.env.RELATION_EXTRACT_DAILY_CALLS)
  if (Number.isFinite(env)) {
    if (env <= 0) {
      console.error('[fatal] RELATION_EXTRACT_DAILY_CALLS=0（unlimited）禁止生产用——未执行。')
      process.exit(1)
    }
    return env
  }
  const knob = Number(LIMITS.relationExtract?.maxCalls ?? DEFAULT_RELATION_EXTRACT.dailyCallCap)
  if (!Number.isFinite(knob) || knob <= 0) {
    console.error(`[fatal] LIMITS.relationExtract.maxCalls=${knob}（0=unlimited 禁止生产用）——未执行。`)
    process.exit(1)
  }
  return knob
})()

// ── 日帽台账（scripts 侧，本地/生产各自独立）────────────────────────────────
const USAGE_LEDGER_FILE = join(__dirname, '.relation-extract-usage.json')
function readUsageLedger() {
  try { return JSON.parse(readFileSync(USAGE_LEDGER_FILE, 'utf8')) } catch { return { day: '', calls: 0 } }
}
function meterDay() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function writeUsageLedger(ledger) {
  const tmp = `${USAGE_LEDGER_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(ledger))
  renameSync(tmp, USAGE_LEDGER_FILE)
}

// ── 规范 体裁关键词预筛（命中才进 LLM，无关事件零成本跳过）────────────
const GENRE_KEYWORDS = [
  '合同', '签约', '中标', '供货', '采购', '客户', '合作', '合资', '入股', '收购',
  '竞品', '竞争', '对手', '起诉', '诉讼', '关联', '子公司', '母公司', '供应链',
  '停产', '扩产', '减产', '断供',
]
export function applyGenrePrescreen(title, summary) {
  const raw = `${title ?? ''}\n${summary ?? ''}`
  const lower = raw.toLowerCase()
  return GENRE_KEYWORDS.some((kw) => termHit(kw, raw, lower))
}

// ── 规范 明确结构关系词（high 档条件之三，note 含其一）──────────────────
const STRUCTURAL_RE = /收入|成本|股权|合同|合资|市场份额/

// ── 规范 indirect 三要素的 code 可判部分：中间环节名 + 传导机制词 ────
const INDIRECT_CONDUCTION_RE = /经由|通过|传导|链/
const MARKET_NOUNS = ['市场', '期货', '现货', '价格', '指数', '商品', '行业', '板块']
const COMMODITY_TERMS_FLAT = Object.values(COMMODITY_ENTITY_TERMS).flat()

// ── 实体索引（公司宇宙只读构建一次）──────────────────────────────────────────
export function buildEntityIndex(companyRows) {
  const byTicker = new Map()   // TICKER(大写) → ref
  const byRef = new Set()      // ref 集合（entities 存在性）
  for (const r of companyRows) {
    const ref = r?.ref ?? r?.ticker
    if (!ref) continue
    byRef.add(ref)
    if (r?.ticker) byTicker.set(String(r.ticker).toUpperCase(), ref)
    byTicker.set(String(ref).toUpperCase(), ref)
  }
  const base = buildTickerBaseIndex(companyRows) // base(大写) → ref（歧义已剔除）
  return { byTicker, byRef, base }
}

// ── 同主体（双上市）判别：ref → Set<ref>（含自身）─────────────────────────────
// 试跑 （缺陷，约定 C3 采纳"抽取侧加过滤"）：双上市对在 entities 各占
// 一行（002594.SZ↔1211.HK、300476.SZ↔2476.HK），字符串 ref 不同但同一公司。判定依据
// （修复建议原文）：name/name_zh/aliases 的 normalizeEntity 词集相交（与
// buildNameIndex 同款词表语义：去法律后缀 + 超短键过滤，防止 "F"/"壳" 类泛词误并）
// 或 ticker base（去交易所后缀）相交；canonicalTicker（幽灵归并映射）在 isSameEntityRef 兜底。
export function buildSameEntityMap(companyRows) {
  const buckets = new Map() // identity key → Set<ref>
  const bucket = (key, ref) => {
    const k = String(key ?? '').trim()
    if (!k) return
    let s = buckets.get(k)
    if (!s) buckets.set(k, (s = new Set()))
    s.add(ref)
  }
  for (const r of companyRows) {
    const ref = r?.ref ?? r?.ticker
    if (!ref) continue
    let aliases = []
    try { aliases = typeof r.aliases === 'string' ? JSON.parse(r.aliases) : (Array.isArray(r.aliases) ? r.aliases : []) } catch { aliases = [] }
    for (const n of [r.name, r.name_zh, ...aliases]) {
      const norm = normalizeEntity(n)
      if (!norm || isShortEntityKey(norm)) continue // 超短键（单字中文/≤2 ASCII）不作同主体依据
      bucket(`n:${norm}`, ref)
    }
    const base = String(r.ticker ?? ref).split('.')[0].toUpperCase()
    if (base) bucket(`b:${base}`, ref)
    // 原始 ref/ticker/别名字面键（r）：别名直指另一上市行（JD 别名含 "9618.HK"
    // 1211.HK 别名含 "byd"）即文档化的同主体互指，与 canonical 同源同义——补上这层
    // 才能配对 name/name_zh 不完全相同但别名互指的双上市对（JD↔9618.HK）。
    bucket(`r:${ref.toUpperCase()}`, ref)
    bucket(`r:${String(r?.ticker ?? ref).toUpperCase()}`, ref)
    for (const a of aliases) {
      const raw = String(a ?? '').trim().toUpperCase()
      if (raw) bucket(`r:${raw}`, ref)
    }
  }
  const map = new Map()
  for (const refs of buckets.values()) {
    if (refs.size < 2) continue
    for (const a of refs) {
      let s = map.get(a)
      if (!s) map.set(a, (s = new Set([a])))
      for (const b of refs) s.add(b)
    }
  }
  return map
}

// 同主体判定：同 ref / 词集相交 / canonical 同源（幽灵归并映射后同 ref）。
export function isSameEntityRef(sameEntityMap, a, b) {
  if (!a || !b) return false
  if (a === b) return true
  if (sameEntityMap?.get(a)?.has(b)) return true
  return canonicalTicker(a) === canonicalTicker(b)
}

// 候选（LLM 输出的 from_ticker）→ 真身 ref：canonical 重定向 → ticker/ref 精确 →
// 池内 base 唯一 → 全宇宙 base 唯一；不可解析返回 null（从属公司不存在）。
export function resolveFromRef(candidate, poolRefs, index) {
  if (typeof candidate !== 'string') return null
  const sym = candidate.trim()
  if (!sym) return null
  const canon = canonicalTicker(sym)
  const upper = canon.toUpperCase()
  const poolSet = new Set(poolRefs)
  if (poolSet.has(upper)) return upper                       // 池内 ref 本身是大写
  if (index.byTicker.get(upper) && poolSet.has(index.byTicker.get(upper))) return index.byTicker.get(upper)
  if (index.byTicker.get(upper)) return index.byTicker.get(upper) // 精确命中实体（池外 → 调用方再判池）
  const bare = upper.split('.')[0]
  if (index.base.get(bare) && poolSet.has(index.base.get(bare))) return index.base.get(bare)
  if (index.base.get(bare)) return index.base.get(bare)
  return null
}

// 文本命中（linkVerdict 同款机制：动态证据词 termHit + base 规则）。
// 返回 { titleHit, textHit }：titleHit 供 high 档判定；textHit 是落库底线。
export function textHitFor(dict, ref, eventTitle, eventSummary) {
  const title = String(eventTitle ?? '')
  const fullText = `${title} ${String(eventSummary ?? '')}`
  const titleHit = linkVerdict(dict, ref, title) === 'evidence'
  const textHit = titleHit || linkVerdict(dict, ref, fullText) === 'evidence'
  return { titleHit, textHit }
}

// 存在中间环节名（第三方公司名/商品词/市场名词，+ 三要素之"中间环节"）
// 对 note 在「除 from/to 外的全部公司词 + 商品词 + 市场名词」上做 termHit。
// 试跑 （双上市同主体）：from/to 的同主体行（如 002594.SZ↔1211.HK 各带
// 「比亚迪」字典项）不算合法中间环节——双上市对击穿 indirect 三要素的漏洞兜底。
export function noteHasMiddleNode(note, fromRef, toRef, dict, sameEntityMap) {
  const n = String(note ?? '')
  const lower = n.toLowerCase()
  for (const [ref, terms] of Object.entries(dict)) {
    if (ref === fromRef || ref === toRef) continue
    if (sameEntityMap && (isSameEntityRef(sameEntityMap, ref, fromRef) || isSameEntityRef(sameEntityMap, ref, toRef))) continue
    if (terms.some((t) => termHit(t, n, lower))) return true
  }
  if (COMMODITY_TERMS_FLAT.some((t) => termHit(t, n, lower))) return true
  return MARKET_NOUNS.some((t) => termHit(t, n, lower))
}

// ── 规范 七条硬校验 + confidence 分档（纯函数，自测入口）───────────
// ctx = { event:{title,summary,url}, toRef, poolRefs, index, dict }
export function validateEdge(edge, ctx) {
  const kind = String(edge?.kind ?? '').trim()
  const note = String(edge?.note ?? '').trim()
  // 1. kind ∈ COMPANY_RELATION_KINDS 且 ∉ COMMODITY_RELATION_KINDS（两套白名单互斥，判别唯一依据）
  if (!COMPANY_RELATION_KINDS.includes(kind) || COMMODITY_RELATION_KINDS.includes(kind)) return { ok: false, reason: 'kind-invalid' }
  // 2. from_ref ≠ to_ref
  const fromRef = resolveFromRef(edge?.from_ticker, ctx.poolRefs, ctx.index)
  if (!fromRef) return { ok: false, reason: 'from-not-entity' }
  if (fromRef === ctx.toRef) return { ok: false, reason: 'from-eq-to' }
  // 2.5 同主体硬校验（双上市：from_ref/to_ref 字符串不同但同一公司——池预过滤的兜底层，
  // 防 LLM 偶尔产出同主体边即全链放行，缺陷）
  if (ctx.sameEntityMap && isSameEntityRef(ctx.sameEntityMap, fromRef, ctx.toRef)) {
    return { ok: false, reason: 'same-entity' }
  }
  // 3. from_ref 已存在于 entities(type='company')（resolveFromRef 已保证）——
  // from_ref 池：仅取同一事件内的其他公司（防 LLM 发散/幻觉）
  if (!ctx.poolRefs.includes(fromRef)) return { ok: false, reason: 'from-not-in-pool' }
  // 4. 文本命中（linkVerdict 同款；title 或 title+summary；未命中 → 丢弃，无暂收档）
  const { titleHit, textHit } = textHitFor(ctx.dict, fromRef, ctx.event?.title, ctx.event?.summary)
  if (!textHit) return { ok: false, reason: 'text-not-hit' }
  // 5. evidence_url 非空（事件 v18 主信源 URL；无 URL 不落库，从严默认为准）
  if (!ctx.event?.url) return { ok: false, reason: 'no-url' }
  // 6. note 非空且 ≤ maxNoteChars
  if (!note) return { ok: false, reason: 'note-empty' }
  if (note.length > RELATION_EXTRACT.maxNoteChars) return { ok: false, reason: 'note-too-long' }
  // 7. indirect 额外：中间环节 + 传导机制词（可验证路径要求）
  if (kind === 'indirect') {
    if (!INDIRECT_CONDUCTION_RE.test(note)) return { ok: false, reason: 'indirect-no-conduction' }
    if (!noteHasMiddleNode(note, fromRef, ctx.toRef, ctx.dict, ctx.sameEntityMap)) return { ok: false, reason: 'indirect-no-middle' }
  }
  // 分档：high = 标题命中 + 结构关系词；其余 medium；indirect 恒 ≤ medium
  const confidence = (titleHit && STRUCTURAL_RE.test(note) && kind !== 'indirect') ? 'high' : 'medium'
  return { ok: true, confidence, fromRef, note, kind }
}

const CONF_RANK = { high: 2, medium: 1 }

// ── helper 本地兜底（同语义：白名单校验 / 只升不降 / 无 URL 拒写；switch point 见文件头）──
function localListRelationEdges(db, toRef) {
  return db.prepare(`
    SELECT from_ref, to_ref, kind, note, evidence_url, source, confidence
    FROM entity_relations
    WHERE to_ref = ? AND from_ref NOT LIKE 'SPOT-%'
    ORDER BY confidence DESC, updated_at DESC
  `).all(toRef)
}
function localUpsertExtractedRelation(db, edge) {
  if (!COMPANY_RELATION_KINDS.includes(edge?.kind)) return 'reject-kind'
  if (!edge?.evidence_url) return 'reject-no-url' // 无 URL 不落库
  const nowIso = new Date().toISOString()
  const res = db.prepare(`
    INSERT INTO entity_relations
      (from_ref, to_ref, kind, commodity_ref, note, evidence_url, source, confidence, created_at, updated_at)
    VALUES (?, ?, ?, NULL, ?, ?, 'llm-extract', ?, ?, ?)
    ON CONFLICT(from_ref, to_ref, kind) DO UPDATE SET
      note=excluded.note,
      evidence_url=excluded.evidence_url,
      confidence=excluded.confidence,
      updated_at=excluded.updated_at
    WHERE entity_relations.source <> 'seed'
      AND (CASE excluded.confidence WHEN 'high' THEN 2 WHEN 'medium' THEN 1 ELSE 0 END)
        > (CASE entity_relations.confidence WHEN 'high' THEN 2 WHEN 'medium' THEN 1 ELSE 0 END)
  `).run(edge.from_ref, edge.to_ref, edge.kind, edge.note ?? null, edge.evidence_url ?? null, edge.confidence ?? 'medium', nowIso, nowIso)
  if (Number(res.changes) > 0) return 'written'
  const existing = db.prepare(`
    SELECT source, confidence FROM entity_relations
    WHERE from_ref = ? AND to_ref = ? AND kind = ?
  `).get(edge.from_ref, edge.to_ref, edge.kind)
  if (existing?.source === 'seed') return 'skipped-seed'
  return 'skipped-keep'
}
const upsertExtractedRelation = dbAccess.upsertExtractedRelation ?? localUpsertExtractedRelation
const listRelationEdges = dbAccess.listRelationEdges ?? localListRelationEdges

// 两种返回形态归一（已落地：{ok,action:'inserted'|'updated'|'unchanged',reason?}
// 未就绪的本地兜底返回字符串），供统计与日志统一消费。
function upsertOutcome(res) {
  if (typeof res === 'string') {
    if (res === 'written') return { ok: true, action: 'inserted', reason: null }
    if (res === 'upgraded') return { ok: true, action: 'updated', reason: null }
    if (res === 'skipped-seed') return { ok: true, action: 'unchanged', reason: 'seed' }
    if (res === 'skipped-keep') return { ok: true, action: 'unchanged', reason: 'confidence-not-higher' }
    return { ok: false, action: 'rejected', reason: res.replace(/^reject-/, '') }
  }
  if (res?.ok) return res
  return { ok: false, action: 'rejected', reason: res?.reason ?? 'invalid-edge' }
}

// ── relation_extract_log（幂等 DDL 同款；仅 --yes 路径自建/读写）──────────
const LOG_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS relation_extract_log (
    event_id   TEXT PRIMARY KEY,
    edges      TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`
// 台账 edges JSON 条目形态：{to_ref, from_ref, kind, note, confidence}。
// 规范 只列（from_ref,kind,note,confidence）——抽取单元是（事件,to_ref）而台账
// 按事件记一行，为支持同一事件多 to_ref 的重复抽取判断，条目加 to_ref 判别字段；
// 零边单元写 {to_ref, from_ref:null,...} 标记「该 to_ref 已抽过」。
// 未落地时 dry-run 也要能跑：台账表不存在 → 一律视为未抽过（零写库约束不变）
function logTableExists(db) {
  return db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='relation_extract_log'`).get() != null
}
function unitExtractionLogged(db, eventId, toRef) {
  if (!logTableExists(db)) return false
  const row = db.prepare(`SELECT edges FROM relation_extract_log WHERE event_id = ?`).get(eventId)
  if (!row) return false
  try {
    const entries = JSON.parse(row.edges)
    return Array.isArray(entries) && entries.some((e) => e && e.to_ref === toRef)
  } catch { return false }
}
function recordUnitExtraction(db, eventId, toRef, acceptedEdges) {
  const nowIso = new Date().toISOString()
  const entries = acceptedEdges.length
    ? acceptedEdges.map((e) => ({ to_ref: e.toRef, from_ref: e.fromRef, kind: e.kind, note: e.note, confidence: e.confidence }))
    : [{ to_ref: toRef, from_ref: null, kind: null, note: null, confidence: null }]
  const existingRow = db.prepare(`SELECT edges FROM relation_extract_log WHERE event_id = ?`).get(eventId)
  let merged = []
  if (existingRow) {
    try { merged = JSON.parse(existingRow.edges) } catch { merged = [] }
    if (!Array.isArray(merged)) merged = []
  }
  const seen = new Set(merged.map((e) => `${e?.to_ref}|${e?.from_ref}|${e?.kind}`))
  for (const e of entries) {
    const key = `${e.to_ref}|${e.from_ref}|${e.kind}`
    if (!seen.has(key)) { merged.push(e); seen.add(key) }
  }
  db.prepare(`
    INSERT INTO relation_extract_log (event_id, edges, created_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(event_id) DO UPDATE SET edges=excluded.edges, updated_at=excluded.updated_at
  `).run(eventId, JSON.stringify(merged), nowIso, nowIso)
}

// ── LLM 抽取（请求结构：固定 to_ref + 事件文本 → {edges:[{from_ticker,kind,note}]}）─
const EXTRACT_SYS = `你是财经新闻产业链关系抽取器。任务：从事件文本中抽取「候选关联方公司 → 目标公司」的关系边，只输出 JSON。
规则：
1. from（变化源）只能是给定的候选关联方池中的公司，from_ticker 必须原样照抄池中的 ticker；禁止发明池外公司。
2. kind 只能取其一：supplier（上游供应商：from 是 to 的供应商）、customer（下游客户：from 是 to 的客户）、competitor（竞争对手：from 与 to 同业竞争）、partner（合作方：合资/长期合同/联合项目）、indirect（间接传导：from 经明确中间环节如第三方公司/商品价格/市场变化传导到 to）。
3. note 用一句话说明具体关系或传导路径（含数字、事实更佳），必须 ≤120 字；间接传导的 note 必须写明中间环节与传导机制（经由/通过/传导/链）。
4. 最多 3 条；文本中无明确关系时输出空数组。
5. 输出字段只有 from_ticker / kind / note；不输出 URL、不输出 confidence、不加解释。
输出格式：{"edges":[{"from_ticker":"…","kind":"…","note":"…"}]}`

export function buildExtractUser({ event, toRef, toRefName, pool }) {
  const poolLines = pool.map((p) => `- ${p.ticker}（${p.name}）`).join('\n')
  return `【待抽取事件】
- 日期：${String(event.date ?? '').slice(0, 10)}
- 标题：${String(event.title ?? '')}
- 摘要：${String(event.summary ?? '').slice(0, 800)}
- 来源：${event.sourceName ? `${event.sourceName}` : ''}${event.url ? `（${event.url}）` : ''}

【目标公司 to_ref】（受传导主体）
- ${toRef}（${toRefName}）

【候选关联方池】（from 只准在这批里选）
${poolLines}

任务：抽取候选池中公司与目标公司（${toRef}）的关系边（from = 变化源 = 关联方 → to = 受传导主体 = ${toRef}）。输出 JSON。`
}

// ── 简单信号量（并发 ≤2，规范）────────────────────────────────────
// 试跑 修复（缺陷 阻断）：acquire 必须解析为 release 函数
// 原实现 resolve() 无参解析，调用方 `const release = await sem.acquire()` 恒得 undefined，
// 单元 finally 里的 release 即抛 TypeError，本轮剩余单元全弃（每轮只能完成 1 单元）。
export function semaphore(n) {
  let count = 0
  const queue = []
  const acquire = () => new Promise((resolve) => {
    const releaseFn = () => {
      count--
      const next = queue.shift()
      if (next) { count++; next() }
    }
    if (count < n) { count++; resolve(releaseFn) }
    else queue.push(() => resolve(releaseFn))
  })
  return { acquire }
}
// 同事件多 to_ref 单元串行（日志/落库的读-改-写原子性；不同事件并行）
const eventLocks = new Map()
async function withEventLock(eventId, fn) {
  while (eventLocks.get(eventId)) await eventLocks.get(eventId)
  let done
  const ticket = new Promise((r) => { done = r })
  eventLocks.set(eventId, ticket)
  try { return await fn() }
  finally { eventLocks.delete(eventId); done() }
}

// ── CLI ─────────────────────────────────────────────────────────────────────
const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  const v = m.split('=')[1]
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
}
const WINDOW = Math.max(1, arg('window', RELATION_EXTRACT.windowDays))
// per-run 预算（规范 20 次调用；日帽并入 callBudget 的第二道闸）
const PER_RUN_MAX_CALLS = Math.min(20, Math.max(1, RELATION_EXTRACT.maxCalls))
const MAX_CALLS = Math.min(20, Math.max(1, arg('max-calls', PER_RUN_MAX_CALLS)))
const TICKER_FILTER = [...new Set(
  (process.argv.find((a) => a.startsWith('--ticker='))?.split('=')[1] ?? '')
    .split(',').map((t) => t.trim().toUpperCase()).filter(Boolean))]

const fmtDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const trunc = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' '); return t.length > n ? `${t.slice(0, n)}…` : t }

async function main() {
  const db = new DatabaseSync(DB_FILE)
  db.exec('PRAGMA busy_timeout=15000;')

  // ── 公司宇宙（动态证据字典 + 实体索引，一次构建）────────────────────────────
  const companyRows = db.prepare(`
    SELECT ref, ticker, name, name_zh, aliases FROM entities WHERE type='company'
  `).all()
  const dict = buildDynamicEntityTerms(companyRows.map((r) => ({
    ticker: r.ticker ?? r.ref, ref: r.ref, name: r.name, name_zh: r.name_zh, aliases: r.aliases,
  })))
  // 字典按 ref 同键一份（buildDynamicEntityTerms 以 ticker||ref 为键，公司与 ticker 相等为主）
  for (const r of companyRows) {
    if (r.ticker && r.ticker !== r.ref) dict[r.ref] = dict[r.ticker] ?? []
  }
  const index = buildEntityIndex(companyRows)
  // 同主体（双上市）映射：池预过滤 / validateEdge 兜底 / noteHasMiddleNode 共用
  const sameEntityMap = buildSameEntityMap(companyRows)
  const tickerFilterRefs = TICKER_FILTER.length
    ? TICKER_FILTER.map((t) => index.byTicker.get(t)).filter(Boolean)
    : null
  if (TICKER_FILTER.length && !tickerFilterRefs.length) {
    console.error(`[fatal] --ticker=${TICKER_FILTER.join(',')} 在 entities(type='company') 中不存在`)
    process.exit(1)
  }

  // ── 候选事件（code 预筛，零 LLM）──────────────────────────────────────
  const today = fmtDay(new Date())
  const start = fmtDay(new Date(Date.now() - WINDOW * 86400_000))
  const where = `
    e.enriched = 1 AND e.date BETWEEN ? AND ?
    AND e.id NOT LIKE 'srv-cal%'
    AND EXISTS (SELECT 1 FROM event_entities x
                JOIN entities ent ON ent.ref = x.entity_ref
                WHERE x.event_id = e.id AND x.origin = 'evidence' AND ent.type='company')`
  const rows = db.prepare(`
    SELECT DISTINCT e.id, e.date, e.title, e.summary
    FROM events e
    WHERE ${where}
    ORDER BY e.date DESC, e.id ASC
  `).all(start, today)
  let genrePassed = 0
  const candidates = []
  for (const r of rows) {
    if (!applyGenrePrescreen(r.title, r.summary)) continue
    genrePassed++
    candidates.push(r)
  }
  const events = candidates.slice(0, RELATION_EXTRACT.maxEvents)

  // ── 事件级批量取 pool / URL ────────────────────────────────────────────────
  const eventIds = events.map((e) => e.id)
  const poolByEvent = new Map()
  if (eventIds.length) {
    const ph = eventIds.map(() => '?').join(',')
    const poolRows = db.prepare(`
      SELECT ee.event_id, ee.entity_ref, ee.origin, ent.ticker, ent.name, ent.name_zh,
             ent.tracked, ent.featured
      FROM event_entities ee JOIN entities ent ON ent.ref = ee.entity_ref
      WHERE ent.type='company' AND ee.event_id IN (${ph})
      ORDER BY ent.tracked DESC, ent.featured DESC, ent.ref ASC
    `).all(...eventIds)
    for (const p of poolRows) {
      const list = poolByEvent.get(p.event_id) ?? []
      list.push({ ref: p.entity_ref, ticker: p.ticker ?? p.entity_ref, name: p.name_zh || p.name || p.entity_ref, origin: p.origin })
      poolByEvent.set(p.event_id, list)
    }
    const urlRows = db.prepare(`
      SELECT es.event_id, es.url, s.name, s.score
      FROM event_sources es JOIN sources s ON s.id = es.source_id
      WHERE es.event_id IN (${ph}) AND es.url IS NOT NULL AND es.url != ''
      ORDER BY s.score DESC
    `).all(...eventIds)
    const urlByEvent = new Map()
    for (const u of urlRows) if (!urlByEvent.has(u.event_id)) urlByEvent.set(u.event_id, u)
    poolByEvent.url = urlByEvent
  } else {
    poolByEvent.url = new Map()
  }

  // ── 单元化：（事件, evidence 链接公司 to_ref）───────────────────────────────
  // 试跑 （缺陷）：from 池预过滤——与 to_ref 同主体（双上市）的候选
  // 不进池；池被全部滤空（othersRaw 非空 → 滤后空）→ 零 LLM 调用跳过（建议 ①）。
  const units = []
  let eventsNoAnchor = 0
  for (const ev of events) {
    const pool = poolByEvent.get(ev.id) ?? []
    const anchors = pool.filter((p) => p.origin === 'evidence').map((p) => p.ref)
    if (!anchors.length) { eventsNoAnchor++; continue }
    if (tickerFilterRefs) {
      const kept = anchors.filter((a) => tickerFilterRefs.includes(a))
      if (!kept.length) continue
      anchors.length = 0; anchors.push(...kept)
    }
    for (const toRef of anchors) {
      const othersRaw = pool.filter((p) => p.ref !== toRef)
      const others = othersRaw.filter((p) => !isSameEntityRef(sameEntityMap, p.ref, toRef))
      units.push({ event: ev, toRef, pool: others, url: (poolByEvent.url.get(ev.id) ?? null), sameEntityEmpty: othersRaw.length > 0 && others.length === 0 })
    }
  }
  // 台账已覆盖单元集（dry-run/--yes 共用口径：无 URL 预筛只统计「有池且未抽过」的单元——
  // 已抽过的无论 URL 与否都走台账跳过，不重复计入预筛）
  const loggedSet = new Set(units.filter((u) => u.pool.length && unitExtractionLogged(db, u.event.id, u.toRef)).map((u) => `${u.event.id}|${u.toRef}`))
  const unitsNoUrl = units.filter((u) => u.pool.length && !u.url?.url && !loggedSet.has(`${u.event.id}|${u.toRef}`)).length
  const stats = {
    eventsInWindow: rows.length,
    eventsGenreRejected: rows.length - genrePassed,
    eventsSelected: events.length,
    eventsNoAnchor: eventsNoAnchor,
    unitsTotal: units.length,
    unitsPoolEmpty: units.filter((u) => !u.pool.length && !u.sameEntityEmpty).length,
    unitsSameEntityEmpty: units.filter((u) => u.sameEntityEmpty).length,
    // 试跑建议（缺陷，成本）：无 URL 事件不调 LLM（的自然前置）。
    // 计入拒绝原因统计（url-missing-skipped），dry-run/--yes 共用。
    unitsNoUrl,
    alreadyLogged: 0, calls: 0, llmErrors: 0,
    edgesFromLlm: 0,
    rejects: {}, accepted: 0, written: 0, skippedSeed: 0, skippedKeep: 0,
    spendCny: 0,
  }
  if (unitsNoUrl) stats.rejects['url-missing-skipped'] = unitsNoUrl

  const printHeader = () => {
    console.log(`[extract-entity-relations] ${yes ? '执行' : 'dry-run 预览（零 LLM 零写库，--yes 执行）'}`)
    console.log(`  窗口 ${WINDOW} 天（${start} ~ ${today}）| maxEvents ${RELATION_EXTRACT.maxEvents} | per-run maxCalls ${PER_RUN_MAX_CALLS}（上限 20，--max-calls 可改）| 并发 ${RELATION_EXTRACT.concurrency} | 每事件边 ≤${RELATION_EXTRACT.maxEdgesPerEvent} | 日帽 ${RELATION_DAILY_CALL_CAP}`)
    console.log(`  事件级预筛：窗口内候选 ${stats.eventsInWindow} | 体裁关键词未命中 ${stats.eventsGenreRejected} | 选中 ${stats.eventsSelected}（无 evidence 公司锚 ${eventsNoAnchor}）`)
    console.log(`  单元数 ${stats.unitsTotal}（纯单公司事件 ${stats.unitsPoolEmpty} + 同主体池清空 ${stats.unitsSameEntityEmpty}——均跳过不调 LLM；无 URL 预筛跳过 ${stats.unitsNoUrl}）`)
  }

  if (!yes) {
    printHeader()
    console.log('\n  ── 将处理单元（最多打印 30 条）──')
    const shown = units.filter((u) => u.pool.length).slice(0, 30)
    for (const u of shown) {
      const toName = poolByEvent.get(u.event.id)?.find((p) => p.ref === u.toRef)
      const existing = listRelationEdges(db, u.toRef).filter((e) => COMPANY_RELATION_KINDS.includes(e.kind))
      console.log(`  [候选] ${String(u.event.date).slice(0, 10)} ${u.event.id} 本公司=${u.toRef}（${trunc(toName?.name, 24)}）from 池 [${u.pool.map((p) => p.ticker).join(', ')}]${u.url ? ' ✓URL' : ' ✗无URL'}${existing.length ? ` 已有公司边 ${existing.length} 条` : ''}`)
    }
    console.log(`\n  ── 抽取后将执行的落库校验（ 七条）──`)
    console.log(`  ①kind∈五枚举 ✓ ②from_ref≠to_ref ✓ ③from∈entities ✓ ④文本命中（linkVerdict 词边界）⑤url 非空 ⑥note ≤${RELATION_EXTRACT.maxNoteChars}字 ⑦indirect 含中间环节+传导机制词`)
    const poolUnits = units.filter((u) => u.pool.length)
    console.log(`  台账已覆盖（将跳过）：${loggedSet.size} 单元；无 URL 预筛跳过（不调 LLM，url-missing-skipped）${unitsNoUrl} 单元；实际将各调 1 次 llmJSON 的单元 ${poolUnits.length - loggedSet.size - unitsNoUrl} 个`)
    console.log('\ndry-run 结束：零 LLM 调用、零写库。加 --yes 执行。')
    return
  }

  // ── --yes：预算门 → 日帽 → 抽取 → 校验 → 落库 ──────────────────────────────
  printHeader()
  // 余额跑道 <3 天 → 仅 dry-run；fetchedAt 缓存 10min，成本一次网络查询
  try {
    const cost = await costInfo()
    const runway = Number(cost?.remainingDays ?? Infinity)
    if (cost?.configured && Number.isFinite(runway) && runway < 3) {
      console.error(`[fatal] 余额跑道 ¥${Number(cost.balanceCny ?? 0).toFixed(2)} / ${runway.toFixed(1)} 天 < 3 天——仅允许 dry-run，未执行。（设 BLUE_LINE_BALANCE_CNY 等手工账户或充值后再试）`)
      process.exit(1)
    }
  } catch (e) {
    console.log(`[warn] 余额查询失败，绕过跑道检查：${String(e?.message ?? e).slice(0, 80)}`)
  }
  const ledger = readUsageLedger()
  if (ledger.day !== meterDay()) { ledger.day = meterDay(); ledger.calls = 0 }
  const remainingDaily = Math.max(0, RELATION_DAILY_CALL_CAP - Number(ledger.calls))
  if (remainingDaily <= 0) {
    console.error(`[fatal] 今日已用 ${ledger.calls}/${RELATION_DAILY_CALL_CAP}（RELATION_EXTRACT_DAILY_CALLS）——未执行。`)
    process.exit(1)
  }
  // 未落地则本脚本自建台账表（幂等 DDL 同款；落地后此句为 no-op）
  db.exec(LOG_TABLE_DDL)

  let runSpendCny = 0
  function onUsage(provider, usage) {
    recordLLMUsage(provider, usage) // 复用既有计量（provider 计价折算 CNY，/api/health 可见）
    const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 0)
    const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? 0)
    runSpendCny += tokenCostCny(provider, usage, input, output)
    stats.calls++
    ledger.calls++
    writeUsageLedger(ledger)
  }
  const sem = semaphore(Math.max(1, Math.min(2, RELATION_EXTRACT.concurrency)))
  const callBudget = Math.max(1, Math.min(MAX_CALLS, RELATION_EXTRACT.maxCalls, remainingDaily))
  let callsMade = 0

  const workList = units.filter((u) => u.pool.length)
  for (const u of workList) {
    if (unitExtractionLogged(db, u.event.id, u.toRef)) { stats.alreadyLogged++; continue }
    // 试跑建议（缺陷）：无 URL 事件不调 LLM（无 URL 不落库的前置）
    // 计数见 stats.rejects['url-missing-skipped']（已预置），不调 LLM、不记台账（事件后续
    // 补 URL 后可重试——自愈，不误判已抽过）。
    if (!u.url?.url) {
      console.log(`[预筛] 无 URL 跳过 ${String(u.event.date).slice(0, 10)} ${u.event.id} 本公司=${u.toRef}（url-missing-skipped，不调 LLM）`)
      continue
    }
    // 抽取 + 校验 + 落库放进同事件锁：日志/表读-改-写与单元级幂等判断互相原子
    await withEventLock(u.event.id, async () => {
      const release = await sem.acquire()
      try {
        if (callsMade >= callBudget) { stats.budgetSkipped = (stats.budgetSkipped ?? 0) + 1; return }
        const toName = poolByEvent.get(u.event.id)?.find((p) => p.ref === u.toRef)
        const pool = u.pool.map((p) => ({ ticker: p.ticker, name: p.name }))
        console.log(`[抽取] ${String(u.event.date).slice(0, 10)} ${u.event.id} 本公司=${u.toRef} 池=[${pool.map((p) => p.ticker).join(', ')}]`)
        let out
        try {
          out = await llmJSON(EXTRACT_SYS, buildExtractUser({
            event: { date: u.event.date, title: u.event.title, summary: u.event.summary, sourceName: u.url?.name, url: u.url?.url },
            toRef: u.toRef, toRefName: toName ? (toName.name ?? u.toRef) : u.toRef, pool,
          }), undefined, { onUsage })
          callsMade++
        } catch (e) {
          stats.llmErrors++
          console.log(`[LLM 失败] ${u.event.id} ${u.toRef}：${String(e?.message ?? e).slice(0, 120)}（不记台账，下次重试重调——受日帽兜底）`)
          return
        }
        const edges = Array.isArray(out?.edges) ? out.edges : []
        stats.edgesFromLlm += edges.length
        const validated = []
        for (const edge of edges) {
          const verdict = validateEdge(
            { from_ticker: edge?.from_ticker, kind: edge?.kind, note: edge?.note },
            { event: { title: u.event.title, summary: u.event.summary, url: u.url?.url ?? null }, toRef: u.toRef, poolRefs: u.pool.map((p) => p.ref), index, dict, sameEntityMap },
          )
          if (!verdict.ok) { stats.rejects[verdict.reason] = (stats.rejects[verdict.reason] ?? 0) + 1; continue }
          validated.push({ fromRef: verdict.fromRef, kind: verdict.kind, note: verdict.note, confidence: verdict.confidence, toRef: u.toRef, evidenceUrl: u.url.url })
        }
        // 每事件最多落 maxEdgesPerEvent 条（confidence 优先，后序按 LLM 返回序）
        validated.sort((a, b) => (CONF_RANK[b.confidence] ?? 0) - (CONF_RANK[a.confidence] ?? 0))
        if (validated.length > RELATION_EXTRACT.maxEdgesPerEvent) {
          stats.rejects['edge-cap-truncated'] = (stats.rejects['edge-cap-truncated'] ?? 0) + (validated.length - RELATION_EXTRACT.maxEdgesPerEvent)
        }
        const keep = validated.slice(0, RELATION_EXTRACT.maxEdgesPerEvent)
        for (const e of keep) {
          const outcome = upsertOutcome(upsertExtractedRelation(db, {
            from_ref: e.fromRef, to_ref: e.toRef, kind: e.kind, note: e.note,
            confidence: e.confidence, evidence_url: e.evidenceUrl,
          }))
          if (outcome.action === 'inserted' || outcome.action === 'written') stats.written++
          else if (outcome.action === 'updated' || outcome.action === 'upgraded') stats.updated = (stats.updated ?? 0) + 1
          else if (outcome.reason === 'seed') stats.skippedSeed++
          else stats.skippedKeep++
          if (!outcome.ok) stats.rejects[`upsert:${outcome.reason}`] = (stats.rejects[`upsert:${outcome.reason}`] ?? 0) + 1
          console.log(`  [${outcome.action}${outcome.reason ? `/${outcome.reason}` : ''}] ${e.fromRef} --${e.kind}--> ${e.toRef} [${e.confidence}] ${trunc(e.note, 80)}`)
          stats.accepted++
        }
        // 台账记账（单元完成即记：零边也记，重跑零新增调用）
        recordUnitExtraction(db, u.event.id, u.toRef, keep.map((e) => ({ fromRef: e.fromRef, kind: e.kind, note: e.note, confidence: e.confidence, toRef: e.toRef })))
      } finally {
        release()
      }
    })
  }

  console.log('\n── 抽取本轮汇总 ──')
  console.log(`  候选事件 ${stats.eventsInWindow}（体裁未命中 ${stats.eventsGenreRejected}）→ 选中 ${events.length}（无锚 ${eventsNoAnchor}）→ 单元 ${unitsTotalText(units)}（纯单公司跳过 ${stats.unitsPoolEmpty} + 同主体池清空跳过 ${stats.unitsSameEntityEmpty} + 无 URL 预筛跳过 ${stats.unitsNoUrl}）`)
  console.log(`  台账跳过 ${stats.alreadyLogged} 单元；LLM 调用 ${stats.calls} 次（失败 ${stats.llmErrors}）；LLM 输出边 ${stats.edgesFromLlm} 条；通过校验 ${stats.accepted} 条`)
  console.log(`  落库：新写入 ${stats.written} | confidence 升级 ${stats.updated ?? 0} | 种子权威跳过 ${stats.skippedSeed} | 只升不降跳过 ${stats.skippedKeep} | 本次花费 ≈ ¥${runSpendCny.toFixed(3)}`)
  if (Object.keys(stats.rejects).length) {
    console.log(`  拒绝原因计数（供 db-doctor 抽检 / Phase 3 判据）：`)
    for (const [k, v] of Object.entries(stats.rejects).sort((a, b) => b[1] - a[1])) console.log(`    ${k}: ${v}`)
  }
  console.log(`  日帽：${ledger.calls}/${RELATION_DAILY_CALL_CAP}（RELATION_EXTRACT_DAILY_CALLS）`)
  // 抽检点：间接边是人工抽检重点，打一条提示
  console.log('  提示：indirect 边已按可验证路径代码最低线放行，人工抽检由 db-doctor 抽样审计（规范  长效观测项）。')
}
function unitsTotalText(units) { return String(units.length) }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('[fatal]', e); process.exit(1) })
}
