#!/usr/bin/env node
// 一次性清理：对商品专题的事件跑 LLM 相关性判定，把 irrelevant 的从 story_events 摘除。
// 背景：回填用宽关键词检索，混入「标题命中关键词但语义无关」的噪音（电商/生活/电池火灾/盘面综述）。
// 之前的富化 prompt 已加 relevant 否决，但旧数据在否决上线前就入库了，需要补跑一次。
// 幂等：判定结果不落库（每次重跑都重判），只摘除 story_events 里 irrelevant 的事件（events 表保留）。
// 用法：node scripts/scrub-commodity-noise.mjs [--yes] [--commodities=SPOT-LI,SPOT-CU,SPOT-OIL]
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { SYS } from '../server/modules/predict/prompts.mjs'
import { commodityRelevancePrompt } from '../server/modules/predict/prompts.mjs'
import { COMMODITY_ENTITY_TERMS } from '../server/modules/process/ticker-entities.mjs'
import { isNegativeHit } from '../server/modules/collect/commodity-terms.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  return m.split('=')[1]
}
const COMMODITIES = {
  'SPOT-LI': { nameZh: '锂', nameEn: 'Lithium', storyId: 'commodity-SPOT-LI' },
  'SPOT-CU': { nameZh: '铜', nameEn: 'Copper', storyId: 'commodity-SPOT-CU' },
  'SPOT-OIL': { nameZh: '原油', nameEn: 'Crude oil', storyId: 'commodity-SPOT-OIL' },
  'SPOT-SB': { nameZh: '锑', nameEn: 'Antimony', storyId: 'commodity-SPOT-SB' },
  'SPOT-REE': { nameZh: '稀土', nameEn: 'Rare-earth element', storyId: 'commodity-SPOT-REE' },
}
const picks = String(arg('commodities', Object.keys(COMMODITIES).join(','))).split(',').map((s) => s.trim().toUpperCase())
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, (i + 1) * n))

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

let removedTotal = 0
for (const ref of picks) {
  const c = COMMODITIES[ref]
  if (!c) { console.error(`未知品种：${ref}`); continue }
  // 该商品专题的所有事件（含富化 + raw），带 title/summary 供判定
  const events = db.prepare(`
    SELECT e.id, e.date, e.title, e.summary
    FROM story_events se JOIN events e ON e.id = se.event_id
    WHERE se.story_id = ?
    ORDER BY e.date DESC
  `).all(c.storyId)
  if (!events.length) { console.log(`${ref} ${c.nameZh}: 专题无事件，跳过`); continue }

  console.log(`\n── ${ref} ${c.nameZh} ── 共 ${events.length} 条，逐批相关性判定`)
  const irrelevant = []
  // 硬前置：确定性负向词命中直接判无关（不依赖 LLM 对混合标题的判断，如「印度股市高开…原油跌81.5」）
  const preFiltered = []
  for (const e of events) {
    if (isNegativeHit(ref, e.title)) irrelevant.push(e.id)
    else preFiltered.push(e)
  }
  if (preFiltered.length < events.length) console.log(`  [硬前置] 负向词命中 ${events.length - preFiltered.length} 条，直接判无关`)

  let batchIdx = 0
  for (const batch of chunk(preFiltered, 24)) {
    batchIdx++
    const res = await llmJSON(SYS, commodityRelevancePrompt({ nameZh: c.nameZh, nameEn: c.nameEn, events: batch }))
    const rows = Array.isArray(res?.events) ? res.events : []
    // 索引对齐守卫：prompt 回传无 id、纯按输入顺序一一对应
    // 条数不齐即位置不可信，整批跳过（不部分采信，防错位误摘）。
    if (rows.length !== batch.length) {
      console.log(`  [batch ${batchIdx}] 返回 ${rows.length} 条 ≠ 输入 ${batch.length} 条，整批跳过（不部分采信）`)
      continue
    }
    // 判定对齐：prompt 回传按输入 events 索引对齐（无 id 字段），byId 恒空已废——
    // 改用索引直取 batch[i]（定位）
    let hit = 0
    rows.forEach((row, i) => {
      if (row?.relevant === false && batch[i]) { irrelevant.push(batch[i].id); hit++ }
    })
    console.log(`  [batch ${batchIdx}] 判定 ${batch.length} 条 → 无关 ${hit} 条`)
  }
  console.log(`${ref} ${c.nameZh}: 无关事件 ${irrelevant.length}/${events.length} 条`)

  if (yes && irrelevant.length) {
    const placeholders = irrelevant.map(() => '?').join(',')
    const del = db.prepare(`DELETE FROM story_events WHERE story_id = ? AND event_id IN (${placeholders})`)
    del.run(c.storyId, ...irrelevant)
    removedTotal += irrelevant.length
    console.log(`  [done] 已从专题摘除 ${irrelevant.length} 条（events 表保留）`)
  } else if (!yes) {
    console.log(`  （dry-run，加 --yes 执行摘除）`)
  }
}
db.close()
console.log(`\n${yes ? `已摘除 ${removedTotal} 条无关事件` : 'dry-run 未执行（加 --yes）'}`)
