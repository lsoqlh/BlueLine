#!/usr/bin/env node
// 重复 ticker 合并（用户点名「BYD 五个页」后的地基治理，跑完可删）
//
// 根因：datapro 港股是 5 位（01211.HK），Yahoo/站内是 4 位（1211.HK）。旧 normalizeTicker
// 不剥前导零，导致同一只票在库内出现两个 ticker → 两个实体页 → 同一公司的事件拆成两半。
// 已修：access.mjs/materialize.mjs/newsStore.tsx 的 normalizeTicker 现在把 >4 位数字基的
// HK 剥前导零归一。本脚本只合并存量已分裂的重复实体。
//
// 合并动作（幂等，dry-run 默认，--yes 落库，默认先备份）
//   1. event_entities 的 entity_ref 从「旧 ticker」改指向「规范 ticker」（INSERT OR IGNORE 防重）
//   2. name/name_zh/aliases 取并集补空缺（已有名不覆盖）
//   3. 旧 ticker 的 entities 行删除
// 只处理「同票不同前导零」这类确定性重复，绝不做跨交易所（A/H/ADR/OTC）的语义合并——
// 那是 company-group 架构问题，需另行设计。
//
// 用法
// node scripts/merge-duplicate-tickers.mjs # dry-run 预览
// node scripts/merge-duplicate-tickers.mjs --yes # 执行
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync } from 'node:fs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const noBackup = process.argv.includes('--no-backup')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const now = new Date().toISOString()

// 确定性重复对：old → canonical（同票不同前导零，仅此一类）
const MERGE_PAIRS = [
  { old: '01211.HK', canonical: '1211.HK' }, // BYD 港股：datapro 5 位 vs Yahoo 4 位
]

if (yes && !noBackup) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-merge-${stamp}`
  copyFileSync(DB_FILE, bak)
  console.log(`[backup] blueline.sqlite → ${bak.split('/').pop()}`)
}

for (const { old, canonical } of MERGE_PAIRS) {
  const oldEnt = db.prepare('SELECT ref, name, name_zh, aliases FROM entities WHERE ref=?').get(old)
  const newEnt = db.prepare('SELECT ref, name, name_zh, aliases FROM entities WHERE ref=?').get(canonical)
  if (!oldEnt) { console.log(`跳过 ${old}→${canonical}：旧实体不存在`); continue }
  if (!newEnt) { console.log(`跳过 ${old}→${canonical}：规范实体 ${canonical} 不存在`); continue }

  const oldEvents = db.prepare('SELECT COUNT(*) c FROM event_entities WHERE entity_ref=?').get(old).c
  console.log(`${old} → ${canonical}：旧实体 ${oldEvents} 条事件，规范实体名 "${newEnt.name ?? '—'}" / 中文 "${newEnt.name_zh ?? '—'}"`)

  // 1. 事件关联改指（重名 event 用 INSERT OR IGNORE 去重）
  if (yes) {
    const dup = db.prepare('SELECT event_id FROM event_entities WHERE entity_ref=?').all(old).map((r) => r.event_id)
    const ins = db.prepare('INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 0, ?)')
    for (const evid of dup) ins.run(evid, canonical, 'ticker-merge')
    db.prepare('DELETE FROM event_entities WHERE entity_ref=?').run(old)
  }

  // 1b. forecast_events 落表的 story_id 同步迁移（stock-<old> → stock-<canonical>）
  // 否则合并后旧 story_id 的预测裁决变孤儿、不进命中率账本。
  const stockIdOf = (t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
  const oldSid = stockIdOf(old)
  const newSid = stockIdOf(canonical)
  const orphanFe = db.prepare('SELECT COUNT(*) c FROM forecast_events WHERE story_id=?').get(oldSid).c
  if (orphanFe) {
    console.log(`  迁移 forecast_events.story_id：${oldSid} → ${newSid}（${orphanFe} 行）`)
    if (yes) db.prepare('UPDATE forecast_events SET story_id=? WHERE story_id=?').run(newSid, oldSid)
  }

  // 2. 名称并集补空缺
  let oldAliases = []
  try { oldAliases = JSON.parse(oldEnt.aliases ?? '[]') } catch { oldAliases = [] }
  let newAliases = []
  try { newAliases = JSON.parse(newEnt.aliases ?? '[]') } catch { newAliases = [] }
  const mergedAliases = [...new Set([...newAliases, ...oldAliases].filter(Boolean))]
  const name = newEnt.name || oldEnt.name || null
  const nameZh = newEnt.name_zh || oldEnt.name_zh || null
  if (oldEnt.name_zh && !newEnt.name_zh) console.log(`  补中文名：${canonical}.name_zh ← "${oldEnt.name_zh}"`)
  if (yes) {
    db.prepare('UPDATE entities SET name=?, name_zh=?, aliases=?, updated_at=? WHERE ref=?')
      .run(name, nameZh, JSON.stringify(mergedAliases), now, canonical)
    // 3. 删旧实体
    db.prepare('DELETE FROM entities WHERE ref=?').run(old)
    console.log(`  已合并并删除 ${old}`)
  }
}

console.log(`\n${yes ? '已写入' : 'dry-run（加 --yes 执行）'}`)
