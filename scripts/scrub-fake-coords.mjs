#!/usr/bin/env node
// 清存量假坐标（数据审计 止血）：LLM 猜坐标历史上有三类假坐标
//   Null Island（lat=0,lon=0）、Global 兜底（lat=20,lon=0，materialize 旧兜底）、
//   抽象地名质心（place=全球/欧洲/亚洲/中东/未知 等，坐标是猜的质心）。
// 这些假坐标会在地图上钉出「非洲海岸/大西洋神秘事件」。本脚本把它们的 lat/lon 置 NULL，
// place 保留（抽象地名作未定位信息仍可读），events/entities/stories 三表都清。
//
// 用法：
//   node scripts/scrub-fake-coords.mjs            # dry-run 预览
//   node scripts/scrub-fake-coords.mjs --yes      # 执行（先备份）
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync } from 'node:fs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { isValidCoord } from '../server/modules/process/util.mjs'

const yes = process.argv.includes('--yes')
const noBackup = process.argv.includes('--no-backup')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

if (yes && !noBackup) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-coords-${stamp}`
  copyFileSync(DB_FILE, bak)
  console.log(`[backup] blueline.sqlite → ${bak.split('/').pop()}`)
}

const targets = ['events', 'entities', 'stories']
const now = new Date().toISOString()
let total = 0
for (const t of targets) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
  if (!cols.includes('lat') || !cols.includes('lon')) continue
  const rows = db.prepare(`SELECT * FROM ${t} WHERE lat IS NOT NULL OR lon IS NOT NULL`).all()
  const fake = rows.filter((r) => !isValidCoord(r.lat, r.lon, r.place))
  if (!fake.length) { console.log(`${t}: 无假坐标`); continue }
  total += fake.length
  console.log(`${t}: ${fake.length} 条假坐标（共 ${rows.length} 条有坐标）`)
  for (const r of fake) {
    // 主键列：events/stories 用 id，entities 用 ref
    const pk = t === 'entities' ? 'ref' : 'id'
    const key = r[pk]
    const loc = `lat=${r.lat}, lon=${r.lon}, place=${r.place ?? '—'}`
    console.log(`  ${String(key).slice(0, 30)} | ${loc}`)
    if (yes) db.prepare(`UPDATE ${t} SET lat=NULL, lon=NULL, updated_at=? WHERE ${pk}=?`).run(now, key)
  }
}

console.log(yes ? `\n已清 ${total} 条假坐标` : `\ndry-run：共 ${total} 条假坐标（加 --yes 执行）`)
