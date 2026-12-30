#!/usr/bin/env node
// forecast 表对账（只读 verify，删除功能已停用）。
//
// 历史背景：曾用于删除「表里 pending 但 JSON forecast 里已无对应」的孤儿预测。
// 根因是 LLM 重新生成预测时 title 措辞微调，upsert id（sha1(storyId|event|date|title)）
// 随之变化，旧行残留成永久 pending 孤儿（写路径已在 index.mjs setStoryForecast 修复）。
//
// 裁决口径修复后：表里 pending 但 JSON 无对应的「孤儿」= 真实预测待裁决——架构根治后
// 裁决以 forecast_events 表为源，JSON 的 forecast.graded 只是回写展示、可能落后于表
// 所以「JSON 里没有」不代表「该删」，反而正是待裁决的真实预测。若删除会误删真实预测
// 故本脚本不再 DELETE 任何行，只打印孤儿清单供人工核对。
//
// 用法
// node scripts/reconcile-forecast-table.mjs # 只读核对，打印孤儿清单
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

if (yes) {
  console.error('本脚本已停用删除功能（孤儿=真实预测待裁决，勿删）。仅做只读核对，拒绝执行 --yes。')
}

// 表里所有 pending event 预测（result 类）
const pendingRows = db.prepare(`
  SELECT fe.id, fe.story_id, fe.date, fe.title FROM forecast_events fe
  WHERE fe.kind='event' AND fe.pred_type='result' AND fe.verdict IS NULL`).all()

// 每个 story 的 JSON 待验证键集合（events + graded）。
// forecast 存两处：topic 在 stories.forecast；个股（stock-<ticker>）在 entities.forecast。
const stockIdOf = (t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
const storyForecast = new Map(db.prepare('SELECT id, forecast FROM stories WHERE forecast IS NOT NULL').all().map((r) => [r.id, r.forecast]))
const entityForecastByStockId = new Map(
  db.prepare(`SELECT ticker, forecast FROM entities WHERE type='company' AND forecast IS NOT NULL AND forecast != ''`).all()
    .map((r) => [stockIdOf(r.ticker), r.forecast]),
)
const jsonKeyCache = new Map()
function jsonKeys(storyId) {
  if (jsonKeyCache.has(storyId)) return jsonKeyCache.get(storyId)
  const forecastStr = storyForecast.get(storyId) ?? entityForecastByStockId.get(storyId) ?? null
  const keys = new Set()
  if (forecastStr) {
    let f = {}
    try { f = JSON.parse(forecastStr) || {} } catch { /* ignore */ }
    for (const e of [...(f.events ?? []), ...(f.graded ?? [])]) {
      if (e.verdict) continue
      keys.add(`${String(e.date ?? '').slice(0, 10)}|${e.title}`)
    }
  }
  jsonKeyCache.set(storyId, keys)
  return keys
}

const orphans = []
for (const r of pendingRows) {
  const keys = jsonKeys(r.story_id)
  if (!keys.has(`${String(r.date ?? '').slice(0, 10)}|${r.title}`)) orphans.push(r)
}

console.log(`待验证 event 预测表行 ${pendingRows.length} 条，孤儿（JSON 无对应）${orphans.length} 条`)
console.log('注意：这些「孤儿」是真实预测待裁决（裁决以表为源，JSON graded 只作展示、可能落后于表），勿删。')
for (const o of orphans) {
  console.log(`  ${o.story_id} | ${o.date} | ${o.title.slice(0, 48)}`)
}

db.close()
