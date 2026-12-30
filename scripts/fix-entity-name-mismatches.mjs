#!/usr/bin/env node
// 实体名错配修复（用户点名 HES=禾赛 后的一次性治理，跑完可删）
//
// 根因：yahooShortName 旧实现用 finance/search 盲目取 quotes[0]，对已退市/歧义代码
// 把 HES（赫斯 Hess，2024 被雪佛龙收购后停牌）模糊匹配成 HSAI（Hesai Group 禾赛）。
// 错名进入证据字典（buildDynamicEntityTerms → linkVerdict），让「禾赛拟香港上市」事件
// 误链到 HES。quotes.mjs 的 yahooShortName 已改为精确符号匹配（无精确匹配返回 null）
// 本脚本只修复既有错数据。
//
// 三个动作（都幂等，dry-run 默认，--yes 落库）
//   1. 策展名修正：HES → Hess Corporation / 赫斯（附别名，供证据字典）
//   2. 误链清理：标题/正文含「禾赛/Hesai」却链到 HES 的 event_entities 行删除
//      （那些事件属于 HSAI=禾赛，不是赫斯）
//   3. 通用卫生：name_zh = name（纯 ASCII 英文污染进中文名，如 PLS.AX=Pilbara Minerals）
//      → 置 NULL，交 backfill-entity-names.mjs 的 DeepSeek 轮重补中文名
//
// 用法
// node scripts/fix-entity-name-mismatches.mjs # dry-run 预览
// node scripts/fix-entity-name-mismatches.mjs --yes # 执行
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync } from 'node:fs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const noBackup = process.argv.includes('--no-backup')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const now = new Date().toISOString()

// 破坏性写前先备份（与 migrate-normalize/cutover 同款），gold-standard 库任何 DELETE/UPDATE 都留回滚
if (yes && !noBackup) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-fixentity-${stamp}`
  copyFileSync(DB_FILE, bak)
  console.log(`[backup] blueline.sqlite → ${bak.split('/').pop()}`)
}

// ── 1. 策展名修正（只有经确认的错名才进这张表）──
const CURATED = [
  { ticker: 'HES', name: 'Hess Corporation', nameZh: '赫斯', aliases: ['Hess', '赫斯公司'] },
]

for (const c of CURATED) {
  const row = db.prepare('SELECT ref, ticker, name, name_zh FROM entities WHERE ticker=?').get(c.ticker)
  if (!row) { console.log(`跳过 ${c.ticker}：实体不存在`); continue }
  const changed = row.name !== c.name || row.name_zh !== c.nameZh
  console.log(`${row.ticker}: name "${row.name ?? '—'}" → "${c.name}"；name_zh "${row.name_zh ?? '—'}" → "${c.nameZh}"`)
  if (yes && changed) {
    db.prepare('UPDATE entities SET name=?, name_zh=?, aliases=?, updated_at=? WHERE ticker=?')
      .run(c.name, c.nameZh, JSON.stringify(c.aliases), now, c.ticker)
  }

  // ── 2. 误链清理：该实体链到的事件若提及「禾赛/Hesai」则是错链（属 HSAI）──
  const wrongLinks = db.prepare(`
    SELECT ee.event_id, e.title FROM event_entities ee
    JOIN events e ON e.id = ee.event_id
    WHERE ee.entity_ref = ? AND (e.title LIKE '%禾赛%' OR e.summary LIKE '%禾赛%'
      OR e.title LIKE '%Hesai%' OR e.summary LIKE '%Hesai%')`).all(row.ref)
  for (const w of wrongLinks) {
    console.log(`  误链清理 ${c.ticker} ← "${w.title.slice(0, 36)}"`)
    if (yes) db.prepare('DELETE FROM event_entities WHERE event_id=? AND entity_ref=?').run(w.event_id, row.ref)
  }
  if (!wrongLinks.length) console.log(`  （无禾赛误链）`)
}

// ── 3. 通用卫生：name_zh = name（纯 ASCII 英文污染进中文名）──
const zhEqName = db.prepare("SELECT ref, ticker, name_zh FROM entities WHERE name_zh IS NOT NULL AND name_zh = name").all()
for (const r of zhEqName) {
  console.log(`name_zh 英文污染 ${r.ticker}: "${r.name_zh}" → NULL（交 DeepSeek 重补）`)
  if (yes) db.prepare('UPDATE entities SET name_zh=NULL, updated_at=? WHERE ref=?').run(now, r.ref)
}
if (!zhEqName.length) console.log('（无 name_zh 英文污染）')

console.log(`\n${yes ? '已写入' : 'dry-run（加 --yes 执行）'}`)
