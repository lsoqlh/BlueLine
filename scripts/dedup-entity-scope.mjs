#!/usr/bin/env node
// D 路存量清理：实体域去重聚类。
// 对每个实体（公司/商品）的事件集做「现有规则 ∪ 多维指纹自动档」配对判定，union-find
// 全局成簇，把重复事件合并为保留行。零 LLM 成本、纯代码。
//
// 合并口径（B 治本同款）：链接（story_events/event_entities/event_sources/
// event_subject_tags）INSERT OR IGNORE 取并集到保留行（is_primary/mention_count/origin
// 弱→强升级），forecast_events.evidence_event_ids 引用重写，保留行内容字段只填空不覆盖
// （summary/image/坐标 COALESCE，major/enriched 取 OR），然后删除冗余行（CASCADE）。
// 保留行 = 簇内最早事件（date 升序，id 决胜）。
//
// 幂等：合并后重复运行簇为空 → 零操作。dry-run 默认（只读零写库）。
// 配对窗口 ≤45 天（现有规则最大窗口；J1 在运行时虽无窗口限制，历史清理按测量口径限窗，
// 防「。
// 用法：
//   node scripts/dedup-entity-scope.mjs             # dry-run 全量清单
//   node scripts/dedup-entity-scope.mjs --ref=1810.HK   # 只看一个实体域
//   node scripts/dedup-entity-scope.mjs --yes       # 执行合并（备份由操作者负责）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'
import { eventPairDup, buildFingerprintTokenDf } from '../server/modules/process/util.mjs'

const yes = process.argv.includes('--yes')
const refFilter = process.argv.find((a) => a.startsWith('--ref='))?.split('=')[1] ?? null
// 审计用：跳过指定规则族（如 K=结构化关键词四档）。K 依赖 LLM keywords 的
// actions/amounts/entities，个股页同 ticker + 高频非泛化动作（investigate/warn…）
// 或上下文金额（8.05亿 计划 vs 1.5亿 执行共用同一金额字典）会把不同进展链式合并
// （悉尼机场弧线 9 事件实测），A/J/F（文本+数字证据）是安全自动档。
const skipRules = new Set((process.argv.find((a) => a.startsWith('--skip-rules='))?.split('=')[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean))
const DAY_MS = 86_400_000
const MAX_PAIR_DAYS = 45

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
ensureSchemaExtras(db)

// ── 装载 ─────────────────────────────────────────────────────────────
const eventRows = db.prepare(
  `SELECT id, date, title, summary, major, image_url, lat, lon, place, from_story_id, from_story_title, enriched, keywords, updated_at FROM events`,
).all()
const entityRows = db.prepare(`SELECT ref, type, ticker, name, name_zh, aliases FROM entities`).all()
const eeRows = db.prepare(`SELECT event_id, entity_ref, mention_count, origin FROM event_entities`).all()
const seRows = db.prepare(`SELECT story_id, event_id, is_primary, added_by, added_at FROM story_events`).all()
const esRows = db.prepare(`SELECT event_id, source_id, url FROM event_sources`).all()
const stRows = db.prepare(`SELECT event_id, tag, is_primary FROM event_subject_tags`).all()
const feRows = db.prepare(`SELECT id, evidence_event_ids FROM forecast_events WHERE evidence_event_ids IS NOT NULL`).all()

const refMeta = new Map(entityRows.map((e) => [e.ref, e]))
const refsOf = new Map()
for (const r of eeRows) {
  if (!refsOf.has(r.event_id)) refsOf.set(r.event_id, [])
  refsOf.get(r.event_id).push(r.entity_ref)
}

// 生产口径事件对象（tickers=公司型实体、commodityRefs=商品型实体、companies=名称供指纹剔除）
const evCache = new Map()
const rawById = new Map(eventRows.map((e) => [e.id, e]))
function evObj(id) {
  if (evCache.has(id)) return evCache.get(id)
  const raw = rawById.get(id)
  if (!raw) return null
  const tickers = []
  const commodityRefs = []
  const names = []
  for (const ref of refsOf.get(id) ?? []) {
    const meta = refMeta.get(ref)
    if (!meta) continue
    if (meta.type === 'company' && meta.ticker) tickers.push(meta.ticker)
    else if (meta.type === 'commodity') commodityRefs.push(ref)
    if (meta.name) names.push(meta.name)
    if (meta.name_zh) names.push(meta.name_zh)
    if (meta.aliases) {
      try {
        for (const al of JSON.parse(meta.aliases)) if (al) names.push(String(al))
      } catch {
        /* aliases 非 JSON 忽略 */
      }
    }
  }
  let keywords
  try {
    keywords = raw.keywords ? JSON.parse(raw.keywords) : undefined
  } catch {
    keywords = undefined
  }
  const obj = {
    id: raw.id,
    date: raw.date,
    title: raw.title,
    summary: raw.summary,
    tickers: [...new Set(tickers)],
    commodityRefs: [...new Set(commodityRefs)],
    companies: names.length ? [...new Set(names)].map((n) => ({ name: n })) : undefined,
    keywords,
  }
  evCache.set(id, obj)
  return obj
}

// ── 实体域聚类（全局 union-find，跨域链式合并）─────────────────────────
const scopes = new Map()
for (const [eid, refs] of refsOf) {
  for (const ref of refs) {
    if (refFilter && ref !== refFilter) continue
    if (!scopes.has(ref)) scopes.set(ref, [])
    scopes.get(ref).push(eid)
  }
}

const parent = new Map(eventRows.map((e) => [e.id, e.id]))
const find = (x) => {
  let r = x
  while (parent.get(r) !== r) r = parent.get(r)
  while (parent.get(x) !== x) {
    const n = parent.get(x)
    parent.set(x, r)
    x = n
  }
  return r
}
const union = (a, b) => {
  const ra = find(a)
  const rb = find(b)
  if (ra !== rb) parent.set(ra, rb)
}

const ruleCounts = new Map()
const pairRules = new Map() // "a|b" -> rule（供簇清单归因）
for (const [ref, ids] of scopes) {
  const evs = ids.map(evObj).filter(Boolean).sort((x, y) => (+new Date(x.date) - +new Date(y.date)) || (x.id < y.id ? -1 : 1))
  if (evs.length < 2) continue
  const tokenDf = buildFingerprintTokenDf(evs)
  const opts = { tokenDf, tokenDfTotal: evs.length }
  const t = (e) => +new Date(e.date)
  for (let i = 0; i < evs.length; i++) {
    for (let j = i + 1; j < evs.length; j++) {
      const days = (t(evs[j]) - t(evs[i])) / DAY_MS
      if (days > MAX_PAIR_DAYS) break // 事件按时间排序，超窗即停
      const rule = eventPairDup(evs[i], evs[j], skipRules.size ? { ...opts, skipRules } : opts)
      if (rule) {
        union(evs[i].id, evs[j].id)
        ruleCounts.set(rule, (ruleCounts.get(rule) ?? 0) + 1)
        pairRules.set(`${evs[i].id}|${evs[j].id}`, rule)
      }
    }
  }
}

// 成簇（≥2 才是重复簇）
const clustersByRoot = new Map()
for (const e of eventRows) {
  const root = find(e.id)
  if (!clustersByRoot.has(root)) clustersByRoot.set(root, [])
  clustersByRoot.get(root).push(e)
}
const clusters = [...clustersByRoot.values()].filter((c) => c.length >= 2).map((c) =>
  c.sort((x, y) => (+new Date(x.date) - +new Date(y.date)) || (x.id < y.id ? -1 : 1)),
)

const deletedTotal = clusters.reduce((n, c) => n + c.length - 1, 0)
console.log(`实体域去重 ${yes ? '执行' : 'dry-run'}（零 LLM 成本）`)
console.log(`事件总数: ${eventRows.length}  实体域数: ${scopes.size}  将合并簇: ${clusters.length}  删除事件: ${deletedTotal}  → 合并后 ${eventRows.length - deletedTotal}`)
console.log(`配对规则分布: ${JSON.stringify(Object.fromEntries([...ruleCounts.entries()].sort()))}`)
console.log()
for (const c of clusters) {
  const [kept, ...deleted] = c
  const refs = [...new Set((refsOf.get(kept.id) ?? []).filter((r) => refMeta.has(r)))]
  const rules = {}
  for (const d of deleted) {
    const rule = pairRules.get(`${d.id}|${kept.id}`) ?? pairRules.get(`${kept.id}|${d.id}`) ?? '(经链式传递)'
    rules[rule] = (rules[rule] ?? 0) + 1
  }
  console.log(`[${refs.join(',') || '?'}] size=${c.length} 规则:${JSON.stringify(rules)}`)
  console.log(`  保留: ${kept.id} ${kept.date} ${kept.title.slice(0, 64)}`)
  for (const d of deleted) {
    console.log(`  删除: ${d.id} ${d.date} ${d.title.slice(0, 64)}`)
  }
}

if (!clusters.length) {
  console.log('（无重复簇——幂等重跑零操作）')
  db.close()
  process.exit(0)
}
if (!yes) {
  console.log(`\ndry-run 完成，未写库。加 --yes 执行合并（先行备份由操作者负责）。`)
  db.close()
  process.exit(0)
}

// ── 执行合并（单事务）────────────────────────────────────────────────
const now = new Date().toISOString()
const insertSE = db.prepare(
  `INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at)
   SELECT story_id, ?, is_primary, added_by, added_at FROM story_events WHERE event_id = ?
   ON CONFLICT(story_id, event_id) DO UPDATE SET is_primary = MAX(story_events.is_primary, excluded.is_primary)`,
)
const insertEE = db.prepare(
  `INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin)
   SELECT ?, entity_ref, mention_count, origin FROM event_entities WHERE event_id = ?
   ON CONFLICT(event_id, entity_ref) DO UPDATE SET
     mention_count = MAX(event_entities.mention_count, excluded.mention_count),
     origin = CASE
       WHEN event_entities.origin IS NULL OR (event_entities.origin = 'llm-unverified' AND excluded.origin IS NOT NULL AND excluded.origin != 'llm-unverified')
       THEN excluded.origin ELSE event_entities.origin END`,
)
const insertES = db.prepare(
  `INSERT OR IGNORE INTO event_sources (event_id, source_id, url)
   SELECT ?, source_id, url FROM event_sources WHERE event_id = ?
   ON CONFLICT(event_id, source_id) DO UPDATE SET url = COALESCE(event_sources.url, excluded.url)`,
)
const insertST = db.prepare(
  `INSERT OR IGNORE INTO event_subject_tags (event_id, tag, is_primary)
   SELECT ?, tag, is_primary FROM event_subject_tags WHERE event_id = ?
   ON CONFLICT(event_id, tag) DO UPDATE SET is_primary = MAX(event_subject_tags.is_primary, excluded.is_primary)`,
)
const mergeEventRow = db.prepare(
  `UPDATE events SET
     major = MAX(major, ?), enriched = MAX(enriched, ?),
     summary = CASE WHEN summary IS NULL OR summary = '' THEN ? ELSE summary END,
     image_url = COALESCE(image_url, ?),
     lat = COALESCE(lat, ?), lon = COALESCE(lon, ?), place = COALESCE(place, ?),
     updated_at = ?
   WHERE id = ?`,
)
const deleteEvent = db.prepare(`DELETE FROM events WHERE id = ?`)
const feRowsByEvidence = new Map()
for (const r of feRows) feRowsByEvidence.set(r.id, r.evidence_event_ids)
const updateEvidence = db.prepare(`UPDATE forecast_events SET evidence_event_ids = ? WHERE id = ?`)

db.exec('BEGIN IMMEDIATE')
try {
  for (const c of clusters) {
    const [kept, ...deleted] = c
    for (const d of deleted) {
      insertSE.run(kept.id, d.id)
      insertEE.run(kept.id, d.id)
      insertES.run(kept.id, d.id)
      insertST.run(kept.id, d.id)
      // 预测依据事件引用重写：被删 id → 保留 id（JSON 数组去重）
      for (const [feId, evidence] of feRowsByEvidence) {
        if (!evidence.includes(d.id)) continue
        let ids
        try {
          ids = JSON.parse(evidence)
          if (!Array.isArray(ids)) continue
        } catch {
          continue
        }
        const next = [...new Set(ids.map((x) => (x === d.id ? kept.id : x)))]
        const nextStr = JSON.stringify(next)
        if (nextStr !== evidence) {
          updateEvidence.run(nextStr, feId)
          feRowsByEvidence.set(feId, nextStr)
        }
      }
    }
    // 内容填空：跨全部删除行取最优（summary/image/坐标取首个非空，major/enriched 取 OR）
    // 全空时 fallback ''（events.summary NOT NULL 约束；语义无损——原文缺失留空串）
    const bestSummary = deleted.map((d) => d.summary).find((s) => s) ?? ''
    const bestImage = deleted.map((d) => d.image_url).find((s) => s) ?? null
    const bestLat = deleted.map((d) => d.lat).find((s) => s != null) ?? null
    const bestLon = deleted.map((d) => d.lon).find((s) => s != null) ?? null
    const bestPlace = deleted.map((d) => d.place).find((s) => s) ?? null
    mergeEventRow.run(
      Math.max(...deleted.map((d) => d.major ?? 0)), Math.max(...deleted.map((d) => d.enriched ?? 0)),
      bestSummary, bestImage, bestLat, bestLon, bestPlace, now, kept.id,
    )
    for (const d of deleted) deleteEvent.run(d.id)
  }
  db.exec('COMMIT')
  console.log(`\n已执行：合并 ${clusters.length} 簇，删除 ${deletedTotal} 条冗余事件。`)
} catch (err) {
  db.exec('ROLLBACK')
  db.close()
  console.error('执行失败，已回滚：', err)
  process.exit(1)
}

// ── 对账（执行后重扫 + 外键孤儿检查）──────────────────────────────────
const eventIds = new Set(db.prepare(`SELECT id FROM events`).all().map((r) => r.id))
const orphans = {}
for (const [label, q] of [
  ['story_events', `SELECT COUNT(*) AS n FROM story_events WHERE event_id NOT IN (SELECT id FROM events)`],
  ['event_entities', `SELECT COUNT(*) AS n FROM event_entities WHERE event_id NOT IN (SELECT id FROM events)`],
  ['event_sources', `SELECT COUNT(*) AS n FROM event_sources WHERE event_id NOT IN (SELECT id FROM events)`],
  ['event_subject_tags', `SELECT COUNT(*) AS n FROM event_subject_tags WHERE event_id NOT IN (SELECT id FROM events)`],
]) {
  orphans[label] = db.prepare(q).get().n
}
let orphanEvidence = 0
for (const r of db.prepare(`SELECT id, evidence_event_ids FROM forecast_events WHERE evidence_event_ids IS NOT NULL`).all()) {
  try {
    for (const x of JSON.parse(r.evidence_event_ids)) if (typeof x === 'string' && x && !eventIds.has(x)) orphanEvidence++
  } catch {
    /* 非法 JSON 不判 */
  }
}
const countNow = eventIds.size
console.log(`对账：事件数 ${eventRows.length} → ${countNow}；外键孤儿 ${JSON.stringify(orphans)}；预测依据悬空引用 ${orphanEvidence}`)
db.close()
