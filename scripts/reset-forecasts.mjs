#!/usr/bin/env node
// 清空全部预测（stories.forecast / entities.forecast），重新按新策略生成、重新评估命中率。
// 背景：旧 prompt 无"可证伪纪律"，生成的泛句预测（"XX 板块延续强势"）复盘时必然 miss，
// 拉低了命中率（13% = 命中18/未中126）。已加可证伪 prompt + 预测门槛≥5
// 清空后新预测质量高得多，命中率从零开始累积更诚实。
//
// 安全：清空前把全部 forecast 备份到 backups/forecast-backup-<时间戳>.json；
// 幂等：已清空（forecast 全 NULL）时直接退出。
// 用法：
//   node scripts/reset-forecasts.mjs          # dry-run 看要清多少
//   node scripts/reset-forecasts.mjs --yes    # 备份 + 清空
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const yes = process.argv.includes('--yes')

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

const storiesForecast = db.prepare(`SELECT id, title, forecast FROM stories WHERE forecast IS NOT NULL AND forecast != 'null'`).all()
const entitiesForecast = db.prepare(`SELECT ref, name, name_zh, forecast FROM entities WHERE forecast IS NOT NULL AND forecast != 'null'`).all()
const total = storiesForecast.length + entitiesForecast.length

console.log(`待清空：stories ${storiesForecast.length} 条预测 · entities ${entitiesForecast.length} 条预测（共 ${total}）`)

if (!total) {
  console.log('已无预测，退出。')
  db.close()
  process.exit(0)
}

if (!yes) {
  console.log('dry-run：加 --yes 执行（先备份到 backups/ 再清空）。')
  db.close()
  process.exit(0)
}

// 备份（含完整 forecast JSON，可人工回滚）
const backupDir = join(__dirname, '..', 'backups')
mkdirSync(backupDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupFile = join(backupDir, `forecast-backup-${stamp}.json`)
writeFileSync(backupFile, JSON.stringify({
  savedAt: new Date().toISOString(),
  stories: storiesForecast.map((r) => ({ id: r.id, title: r.title, forecast: JSON.parse(r.forecast ?? 'null') })),
  entities: entitiesForecast.map((r) => ({ ref: r.ref, name: r.name_zh ?? r.name, forecast: JSON.parse(r.forecast ?? 'null') })),
}, null, 2))
console.log(`已备份 ${total} 条预测 → ${backupFile}`)

// 清空（forecast 与 forecast_at 一并置 NULL，让 cron 按新策略重新生成）
db.exec(`UPDATE stories SET forecast = NULL, forecast_at = NULL WHERE forecast IS NOT NULL;
         UPDATE entities SET forecast = NULL, forecast_at = NULL WHERE forecast IS NOT NULL;`)
// 更新 savedAt 让 ETag 失效（否则前端 If-None-Match 304 会继续用旧 state 缓存）
try {
  db.prepare(`UPDATE state_info SET value = ? WHERE key = 'savedAt'`).run(new Date().toISOString())
} catch { /* state_info 表缺失时忽略——ETag 失效靠重启即可 */ }

const after = db.prepare(`SELECT (SELECT COUNT(*) FROM stories WHERE forecast IS NOT NULL) + (SELECT COUNT(*) FROM entities WHERE forecast IS NOT NULL) AS n`).get().n
console.log(`已清空。剩余预测：${after} 条（savedAt 已更新，ETag 失效）`)
db.close()
