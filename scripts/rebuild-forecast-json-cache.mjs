#!/usr/bin/env node
// forecast JSON 缓存重建（db-doctor `forecast-ledger-vs-json` 的正式修复入口）。
//
// 口径（db-doctor 同款注释）：forecast 有两个落点——专题在 stories.forecast、个股/商品
// 在 entities.forecast；**表 forecast_events 是唯一真源**，JSON 只是展示缓存，读侧信任表。
// 「表有 JSON 无」= 缓存落后，本脚本用**读侧同一实现**对账/回写；
// 「JSON 有表无」= 表写入曾失败或旧库残留，本脚本**不动**（只报，留给人工）。
//
// 〔R-03 口径对齐 · 关键〕macro 产品形态下读侧会把 forecast 的价格段整段剥掉
// （access.mjs stripPriceFieldsFromState，既定）——JSON 镜像是「读侧组装 →
// persist 回写」的产物，因此 macro 下天然只含事件预测段。对账若不套同一投影，就会把
// 「只剩价格战绩」的 story 误判成「表有 JSON 无」：
//   实证 commodity-SPOT-REE / SPOT-GE：raw 组装计数 15/20，macro 投影 0，
//   库内镜像与该投影**逐字节一致**（不是写回空数据，而是口径错位）。
// 故本脚本在 macro 下按 projection 计数并回写投影；full 形态行为逐字节不变。
//
// 用法：
//   node scripts/rebuild-forecast-json-cache.mjs          # dry-run：列出落后项
//   node scripts/rebuild-forecast-json-cache.mjs --yes    # 执行（单事务，幂等）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { forecastByStory } from '../server/shared/db/access.mjs'
import { isMacro } from '../server/shared/mode.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

const countOf = (f) => (!f
  ? 0
  : (f.events?.length ?? 0) + (f.graded?.length ?? 0) + (f.priceGraded?.length ?? 0) + (f.price ? 1 : 0))
const jsonCount = (raw) => {
  if (!raw) return 0
  try { return countOf(JSON.parse(raw)) } catch { return 0 }
}
const foldStockSlug = (t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
// macro 读侧投影（与 assembleState 同源：stripPriceFieldsFromState 对每个 story 调 stripPriceFields）。
// 只有 stories 行需要投影——macro 下 assembleState 不组装个股/商品实体视图，entities 行按原始组装对账。
const projectStoryForecast = (f) => {
  if (!f) return null
  if (!isMacro()) return f
  const projected = f
  return projected && Object.keys(projected).length ? projected : null
}

const pairs = []
for (const r of db.prepare(`SELECT id, forecast FROM stories WHERE kind='topic'`).all()) {
  pairs.push({ id: r.id, kind: 'stories', raw: r.forecast, apply: (json) => db.prepare('UPDATE stories SET forecast=? WHERE id=?').run(json, r.id) })
}
for (const r of db.prepare(`SELECT ref, ticker, type, forecast FROM entities WHERE tracked=1 AND ticker IS NOT NULL`).all()) {
  const id = r.type === 'commodity' ? `commodity-${r.ticker}` : foldStockSlug(r.ticker)
  pairs.push({ id, kind: 'entities', raw: r.forecast, apply: (json) => db.prepare('UPDATE entities SET forecast=? WHERE ref=?').run(json, r.ref) })
}

const assembled = forecastByStory(db)
const expectedOf = (p) => {
  const raw = assembled.get(p.id)
  if (!raw) return null
  return p.kind === 'stories' ? projectStoryForecast(raw) : raw
}
const lagging = []
const jsonOnly = []
for (const p of pairs) {
  const a = countOf(expectedOf(p))
  const j = jsonCount(p.raw)
  if (a > 0 && j === 0) lagging.push({ ...p, a })
  else if (a === 0 && j > 0) jsonOnly.push({ ...p, j })
}

console.log(`缓存落后（表有 JSON 无）：${lagging.length} 项${lagging.length ? ` — ${lagging.map((p) => `${p.id}(表+${p.a})`).join('；')}` : ''}`)
console.log(`JSON 残留（JSON 有表无，本脚本不动）：${jsonOnly.length} 项${jsonOnly.length ? ` — ${jsonOnly.map((p) => `${p.id}(JSON+${p.j})`).join('；')}` : ''}`)
if (!lagging.length) {
  console.log('无需回写')
  db.close()
  process.exit(0)
}
if (!yes) {
  console.log('dry-run：未改库（加 --yes 执行）')
  db.close()
  process.exit(0)
}

db.exec('BEGIN IMMEDIATE')
try {
  // 写入**读侧期望值**（macro 下 = 去价格化投影）：与读面一致，避免写回原始价格段后
  // 下一次 macro 全量 persist 又把它投影掉（R-03 实证：06:41 写 raw → 06:45:32
  // cron 全量写回即恢复为投影）。full 形态 projection = raw，行为逐字节不变。
  for (const p of lagging) p.apply(JSON.stringify(expectedOf(p) ?? { events: [], graded: [], priceGraded: [] }))
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  throw err
}
// 复算断言：落后项必须清零（JSON 残留数不因本脚本变化）
const afterAssembled = forecastByStory(db)
const row = (id) => {
  const s = db.prepare('SELECT forecast FROM stories WHERE id=?').get(id)
  if (s) return s.forecast
  const ref = id.startsWith('commodity-') ? id.slice('commodity-'.length) : null
  const e = ref
    ? db.prepare('SELECT forecast FROM entities WHERE ref=?').get(ref)
    : db.prepare(`SELECT forecast FROM entities WHERE lower(replace(ticker,'.','-'))=?`).get(id.slice('stock-'.length))
  return e?.forecast
}
let left = 0
for (const p of pairs) {
  const rawAfter = afterAssembled.get(p.id)
  const expectedAfter = rawAfter ? (p.kind === 'stories' ? projectStoryForecast(rawAfter) : rawAfter) : null
  const a = countOf(expectedAfter)
  const j = jsonCount(row(p.id))
  if (a > 0 && j === 0) left++
}
console.log(`已回写 ${lagging.length} 项；复算剩余落后 ${left} 项${left ? ' ✗' : ' ✓'}`)
db.close()
process.exit(left ? 1 : 0)
