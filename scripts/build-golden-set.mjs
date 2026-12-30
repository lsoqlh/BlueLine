#!/usr/bin/env node
// 金样集构建：抽 200 条事件-实体链接，输出标注清单（供人工全量复核）。
// 用途：误挂率<5% 校验 + 金样回归集。没有金样，"误挂率"和"数据质量闭环"
// 都是"用产出数据的启发式评估数据"，不可测。
//
// 抽样策略（分层，重点覆盖风险区）
// llm-unverified（107 条）全抽 —— 这是"无法验证"的风险区
// stock-sweep（10 条）全抽 —— 个股打捞噪声区
// evidence 抽 ~83 条（均匀覆盖 SPOT-* 商品 + 普通 ticker）
// 商品 SPOT-* 链接（evidence）优先全抽 —— 商品误挂率是 Phase 0 目标
//
// 输出：golden-set-<stamp>.json（机器可读）+ golden-set-<stamp>.md（人类标注清单）
// 标注字段：事件标题/摘要 + 链接的实体代码 + linkVerdict 预判定 + 信源 URL（若有）。
// 人工复核时只需对每条标注 "实体链接对不对 ✓/✗" + "信源 URL 对不对 ✓/✗"。
//
// 用法
// node scripts/build-golden-set.mjs # 输出到 backups/
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { buildDynamicEntityTerms, linkVerdict } from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

const TARGET = 200

// 1. 全量链接 + 事件文本
const links = db.prepare(`
  SELECT ee.entity_ref AS ref, ee.origin, e.id AS eventId, e.title, e.summary, e.date
  FROM event_entities ee JOIN events e ON e.id = ee.event_id
  ORDER BY ee.origin, ee.entity_ref, e.date
`).all()

// 2. 动态证据字典（linkVerdict 判定需要）
const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases FROM entities`).all()
const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)

// 3. 分层抽样
const unverified = links.filter((l) => l.origin === 'llm-unverified')
const stockSweep = links.filter((l) => l.origin === 'stock-sweep')
const commodity = links.filter((l) => l.origin === 'evidence' && l.ref.startsWith('SPOT-'))
const evidenceOther = links.filter((l) => l.origin === 'evidence' && !l.ref.startsWith('SPOT-'))

// evidence 其他：均匀抽样
// 商品 SPOT 也抽样（836 条太多，且商品链接是"误挂率"重点——抽足够量即可）
const needFromEvidence = TARGET - unverified.length - stockSweep.length
const commodityTarget = Math.min(commodity.length, Math.floor(needFromEvidence * 0.4)) // 40% 给商品（误挂率重点）
const evidenceTarget = needFromEvidence - commodityTarget

const commodityStep = Math.max(1, Math.floor(commodity.length / Math.max(1, commodityTarget)))
const commoditySampled = commodity.filter((_, i) => i % commodityStep === 0).slice(0, commodityTarget)

const evidenceStep = Math.max(1, Math.floor(evidenceOther.length / Math.max(1, evidenceTarget)))
const evidenceSampled = evidenceOther.filter((_, i) => i % evidenceStep === 0).slice(0, Math.max(0, evidenceTarget))

const sampled = [...unverified, ...stockSweep, ...commoditySampled, ...evidenceSampled]

// 4. 预标注：linkVerdict 判定 + 信源 URL
const golden = sampled.map((l) => {
  const text = `${l.title ?? ''} ${l.summary ?? ''}`
  const verdict = linkVerdict(dict, l.ref, text, { title: l.title })
  const sources = db.prepare(`
    SELECT s.name, s.url FROM event_sources es JOIN sources s ON s.id = es.source_id WHERE es.event_id = ?
  `).all(l.eventId)
  return {
    eventId: l.eventId,
    date: (l.date ?? '').slice(0, 10),
    title: l.title,
    summary: (l.summary ?? '').slice(0, 160),
    entityRef: l.ref,
    origin: l.origin,
    predVerdict: verdict, // linkVerdict 预判定：evidence(应链)/reject(不该链)/unverified(无法验证)
    sources: sources.map((s) => ({ name: s.name, url: s.url ?? null })),
    // 人工复核标注字段（默认空，由你填）
    humanLinkCorrect: null, // true=实体链接正确 / false=错挂（该实体不该链到这个事件）
    humanSourceCorrect: null, // true=信源 URL 正确 / false=错链（URL 对不上信源名）
    humanNote: '',
  }
})

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
const outDir = join(__dirname, '..', 'backups')
mkdirSync(outDir, { recursive: true })

// JSON（机器可读）
writeFileSync(join(outDir, `golden-set-${stamp}.json`), JSON.stringify({ savedAt: new Date().toISOString(), total: golden.length, items: golden }, null, 2))

// Markdown（人工标注清单）
let md = `# 金样标注清单（${golden.length} 条）\n\n`
md += `> 请逐条复核，对每条填「实体链接 ✓/✗」和「信源 URL ✓/✗」。\n`
md += `> predVerdict 是 linkVerdict 的预判定（evidence=应该链接 / reject=不该链接 / unverified=无法验证），供参考。\n`
md += `> 判断标准：\n`
md += `> - 实体链接 ✓ = 事件标题/摘要确实点名了这个公司/商品（ticker 代码或其名称/别名）\n`
md += `> - 实体链接 ✗ = 这个实体不该链到这个事件（如商品页混入 IBM/Intel，或媒体名误当公司）\n`
md += `> - 信源 URL ✓ = URL 点开是信源名的文章（不是张冠李戴/指向首页）\n`
md += `> - 信源 URL ✗ = URL 对不上信源名\n\n`
md += `| # | 日期 | 实体 | origin | predVerdict | 事件标题 | 实体✓/✗ | 信源✓/✗ | 备注 |\n`
md += `|---|---|---|---|---|---|---|---|---|\n`
golden.forEach((g, i) => {
  const src = g.sources.slice(0, 2).map((s) => `${s.name}(${s.url ? s.url.slice(0, 40) : '无URL'})`).join('; ')
  md += `| ${i + 1} | ${g.date} | ${g.entityRef} | ${g.origin} | ${g.predVerdict} | ${g.title.slice(0, 50)} |  |  | ${src} |\n`
})

const mdPath = join(outDir, `golden-set-${stamp}.md`)
writeFileSync(mdPath, md)

console.log(`金样集：${golden.length} 条（unverified ${unverified.length} + stock-sweep ${stockSweep.length} + 商品 SPOT ${commoditySampled.length} + evidence 抽样 ${evidenceSampled.length}）`)
console.log(`JSON: ${join(outDir, `golden-set-${stamp}.json`)}`)
console.log(`Markdown 标注清单: ${mdPath}`)
db.close()
