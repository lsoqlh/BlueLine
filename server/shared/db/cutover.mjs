// 一次性切换脚本：在停服窗口运行。
//
//   1. 备份 blueline.sqlite
//   2. 跑规范化迁移（重建 stories_v2/sources_v2/events/... 镜像）
//   3. RENAME 旧 stories/sources → *_legacy，提升镜像表为正式表
//   4. 校验：用 access.assembleState 读一遍，打印专题/事件/个股数
//
// 运行：node server/db/cutover.mjs [--db path] [--no-backup]
// 幂等：已 cutover（stories 无 data 列）则直接退出。

import { DatabaseSync } from 'node:sqlite'
import { existsSync, copyFileSync } from 'node:fs'
import { dirname, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runNormalizeMigration } from './migrate-normalize.mjs'
import { cutoverToNormalized, normalizedSchemaReady, assembleState, openDb } from './access.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const idx = args.indexOf('--db')
const dbPath = resolve(idx >= 0 ? args[idx + 1] : resolve(__dirname, '../../blueline.sqlite'))
const doBackup = !args.includes('--no-backup')

if (!existsSync(dbPath)) {
  console.error(`DB not found: ${dbPath}`)
  process.exit(2)
}

const preDb = new DatabaseSync(dbPath)
if (normalizedSchemaReady(preDb)) {
  console.log('[cutover] 已切换到规范化表，跳过。')
  process.exit(0)
}
preDb.close()

if (doBackup) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${dbPath}.precutover-${stamp}`
  copyFileSync(dbPath, bak)
  console.log(`[backup] ${basename(dbPath)} → ${basename(bak)}`)
}

console.log('[cutover] 1/3 运行规范化迁移…')
runNormalizeMigration(dbPath, { doBackup: false })

console.log('[cutover] 2/3 切换表名…')
const db = new DatabaseSync(dbPath)
const did = cutoverToNormalized(db)
console.log(did ? '[cutover] 已 RENAME stories/sources → *_legacy，stories_v2/sources_v2 → stories/sources。' : '[cutover] 无需切换（已就绪）。')

console.log('[cutover] 3/3 校验读取…')
const state = assembleState(db)
const stockCount = state.stories.filter((s) => s.kind === 'stock').length
const topicCount = state.stories.length - stockCount
const totalEvents = state.stories.reduce((n, s) => n + (s.events?.length ?? 0), 0)
console.log(`  专题: ${topicCount}，个股视图: ${stockCount}，信源: ${state.sources.length}`)
console.log(`  事件引用总数（专题+个股，含跨视图复用）: ${totalEvents}`)
const podd = state.stories.find((s) => s.id === 'stock-podd')
console.log(`  抽查 PODD 个股视图事件数: ${podd?.events?.length ?? 'MISSING'}`)
db.close()
console.log('✅ cutover 完成。旧表保留为 stories_legacy / sources_legacy，批次 E 清理。')
