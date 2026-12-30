#!/usr/bin/env node
// 地理编码存量回填：把 place 非空但坐标无效的事件，用 Nominatim + geoEntities 种子反查补真实坐标。
// 分两层
// T0 种子（零网络、零风险）：geoEntities 手写节点（矿区/港口/海峡）灌进 place_cache
//       中文名精确匹配到的事件直接补坐标——这些正是 Nominatim 覆盖差的 domain 核心地名。
//   T1 网络（1/s 限速）：其余中文地名调 Nominatim，靠「与已有 LLM 坐标对撞 <100km」兜底防错。
// 幂等 + 断点续跑（place_cache 落表，重启不丢）。dry-run 默认，--yes 执行（先备份）。
//
// 用法
// node scripts/geocode-backfill.mjs # dry-run 预览（含种子层，不写库）
// node scripts/geocode-backfill.mjs --yes # 执行（先备份 + 种子 + 网络）
//   node scripts/geocode-backfill.mjs --yes --no-network # 只跑种子层（零网络）
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync } from 'node:fs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'
import { seedGeoEntitiesCache, geocodeUnresolvedEvents } from '../server/modules/collect/geocode.mjs'

const yes = process.argv.includes('--yes')
const noNetwork = process.argv.includes('--no-network')
const noBackup = process.argv.includes('--no-backup')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// 脚本直连 DB（不走 openDb），place_cache 等增量表要自己确保存在
ensureSchemaExtras(db)

if (yes && !noBackup) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-geocode-${stamp}`
  copyFileSync(DB_FILE, bak)
  console.log(`[backup] blueline.sqlite → ${bak.split('/').pop()}`)
}

// 盘点：place 非空但坐标无效的事件
const pending = db.prepare(`SELECT COUNT(*) c FROM events WHERE place IS NOT NULL AND place != '' AND (lat IS NULL OR lon IS NULL OR lat=0 OR lon=0)`).get().c
const totalWithPlace = db.prepare(`SELECT COUNT(*) c FROM events WHERE place IS NOT NULL AND place != ''`).get().c
console.log(`事件盘点：${totalWithPlace} 条有 place，其中 ${pending} 条坐标无效待补`)

// T0 种子层（幂等，每次都 re-assert）
if (yes) {
  const seeded = seedGeoEntitiesCache(db)
  console.log(`T0 种子：灌入 ${seeded} 个 geoEntities 节点键`)
} else {
  console.log('T0 种子：dry-run（加 --yes 灌入 geoEntities 节点）')
}

// 先跑种子层命中（不耗网络）：geoEntities 手写节点（矿区/港口/海峡）精确覆盖——
// 这些正是 Nominatim 覆盖差的 domain 核心地名，手写坐标比 LLM 猜的准，纯收益零风险。
// 覆盖所有精确命中的事件（不管原来有没有坐标）。
const seedMatches = db.prepare(`
  SELECT DISTINCT e.id, e.place, e.lat, e.lon, pc.lat AS plat, pc.lon AS plon
  FROM events e JOIN place_cache pc ON pc.place_zh = e.place
  WHERE e.place IS NOT NULL AND e.place != ''
  LIMIT 300`).all()
console.log(`T0 种子命中：${seedMatches.length} 条事件（place 精确命中 geoEntities 手写节点，坐标用种子覆盖）`)
for (const m of seedMatches.slice(0, 10)) {
  console.log(`  ${m.id.slice(0, 28)} | ${m.place} → (${m.plat}, ${m.plon})`)
  if (yes) db.prepare(`UPDATE events SET lat=?, lon=?, updated_at=? WHERE id=?`).run(m.plat, m.plon, new Date().toISOString(), m.id)
}

// T1 网络层：剩余中文地名调 Nominatim，对撞校验兜底
if (noNetwork) {
  console.log('T1 网络：跳过（--no-network）')
} else if (!yes) {
  console.log('T1 网络：dry-run 跳过（加 --yes 执行 Nominatim 反查，1/s 限速）')
} else {
  const r = await geocodeUnresolvedEvents(db, { limit: 200 })
  console.log(`T1 网络：反查 ${r.checked} 条，补坐标 ${r.filled} 条`)
}

console.log(yes ? '\n已写入' : '\ndry-run（加 --yes 执行）')
