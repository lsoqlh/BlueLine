// 批量最终清理：删除 cutover 后保留的旧 JSON-blob 表与迁移残留。
//
// 运行前确认：
//   1. 新代码已在生产稳定运行至少数日（建议 7 天回滚窗口过后）。
//   2. 已有 blueline.sqlite 的完整备份。
//   3. 已停服（systemctl stop blueline），避免写入竞争。
//
// 删除的表：
//   stories_legacy / sources_legacy  — cutover 时 RENAME 的旧 blob 表
//   stories_v2 / sources_v2          — 若有残留（正常 cutover 后应不存在）
//
// 运行：node scripts/drop-legacy-tables.mjs [--db path] [--yes]
//   不带 --yes 只打印将删除的表与行数，不执行。
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync } from 'node:fs'
import { join, dirname, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const dbIdx = args.indexOf('--db')
const dbPath = resolve(dbIdx >= 0 ? args[dbIdx + 1] : join(__dirname, '../server/blueline.sqlite'))
const yes = args.includes('--yes')

if (!existsSync(dbPath)) {
  console.error(`DB not found: ${dbPath}`)
  process.exit(2)
}
const db = new DatabaseSync(dbPath)

const tables = ['stories_legacy', 'sources_legacy', 'stories_v2', 'sources_v2']
const present = tables.filter((t) => db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(t))

if (!present.length) {
  console.log('没有发现旧表（stories_legacy/sources_legacy/*_v2），无需清理。')
  process.exit(0)
}

console.log('将删除以下旧表：')
for (const t of present) {
  const n = db.prepare(`SELECT count(*) n FROM ${t}`).get().n
  console.log(`  - ${t} (${n} 行)`)
}

if (!yes) {
  console.log('\n这是预览。确认无误且已备份后，加 --yes 执行删除。')
  process.exit(0)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const bak = `${dbPath}.pre-drop-${stamp}`
copyFileSync(dbPath, bak)
console.log(`[backup] ${basename(dbPath)} → ${basename(bak)}`)

db.exec('PRAGMA foreign_keys=OFF;')
for (const t of present) db.exec(`DROP TABLE ${t};`)
db.exec('PRAGMA foreign_keys=ON;')
db.exec('VACUUM;')
console.log(`已删除 ${present.join(', ')} 并 VACUUM。`)
db.close()
