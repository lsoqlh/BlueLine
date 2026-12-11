#!/usr/bin/env node
// 数据库推倒重来：清空 LLM 产生的内容数据，重新初始化。
// 根因：存量 7000 事件带历史债务（乱码已清、但错链率 40-50%、实体噪声、旧 prompt 泛句预测、
// 商品"第三棵树"是 topic 树 + 直写实体行等），缝缝补补容易后期出问题，重建最干净。
//
// 清空范围（内容数据，LLM 产生）：events/stories/story_events/entities/event_entities/
//   event_sources/sources/subject_tags/event_subject_tags/stock_market/forecast_events/morning_briefs
// 保留范围（用户数据，干净）：watchlists/feedback/analytics_*/meta/state_info
//
// 幂等：清空后 content 表为空，重跑无副作用。
// 前置：必须先备份（sqlite3 .backup），本脚本不自备份。
// 用法：
//   node scripts/rebuild-database.mjs          # dry-run 看要清多少
//   node scripts/rebuild-database.mjs --yes    # 执行清空
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'
import { seedWhitelistEntities } from '../server/shared/db/access.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')

const CONTENT_TABLES = [
  'stock_market', 'forecast_events', 'event_sources', 'event_entities',
  'event_subject_tags', 'story_events', 'events', 'stories', 'entities',
  'sources', 'subject_tags', 'morning_briefs',
]
const KEEP_TABLES = ['watchlists', 'feedback', 'meta', 'state_info'] // + analytics_*

const counts = {}
for (const t of CONTENT_TABLES) {
  try { counts[t] = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c } catch { counts[t] = 0 }
}
console.log('将清空的内容表：')
for (const [t, c] of Object.entries(counts)) console.log(`  ${t}: ${c} 条`)

if (!yes) {
  console.log(`dry-run：加 --yes 执行。执行后另将重播种白名单实体 ${Object.keys(STOCK_TOPICS).length} 个` +
    `（STOCK_TOPICS → entities 行，last_refreshed=0 等 cron 自然回填，见 access.mjs seedWhitelistEntities）。`)
  db.close()
  process.exit(0)
}

// 清空顺序（外键依赖从叶子到根）
for (const t of CONTENT_TABLES) {
  try { db.exec(`DELETE FROM ${t}`) } catch (e) { console.log(`  ⚠️ ${t} 清空失败: ${e.message}`) }
}

// 重置 meta/state_info（保留表，但清掉旧的 app meta 和 savedAt）
try {
  db.exec(`DELETE FROM meta; DELETE FROM state_info;`)
  db.prepare(`INSERT INTO state_info (key, value) VALUES ('savedAt', ?)`).run(new Date().toISOString())
} catch (e) { console.log(`  ⚠️ meta 重置失败: ${e.message}`) }

const after = {}
for (const t of CONTENT_TABLES) {
  try { after[t] = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c } catch { after[t] = 0 }
}
const remaining = Object.entries(after).filter(([, c]) => c > 0)
console.log(`\n清空完成。剩余内容数据：${remaining.length ? remaining.map(([t, c]) => `${t}=${c}`).join(', ') : '全部为 0 ✅'}`)
console.log(`保留用户数据：watchlists ${db.prepare('SELECT COUNT(*) c FROM watchlists').get().c} 条清单, feedback ${db.prepare('SELECT COUNT(*) c FROM feedback').get().c} 条反馈`)

// 关键表仍存在（schema 未删，只是数据清空）
const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((t) => t.name)
console.log(`表结构保留：${tables.length} 张表（schema 未删，清空后可直接重新回填）`)

// 白名单实体重播种（治本，建议 1）
// 实体恢复路径是纯事件驱动的（buildServerStockTopics 只为被事件提及的 ticker 建实体），
// 清空后「无新事件」的白名单票（NST.AX 消失 12 天的根因）永远不会自动回来。重建尾部按
// STOCK_TOPICS 无条件补建实体行（featured 对齐、metadata 打 seed 标记、last_refreshed=0
// 空时间线等 cron 自然 sweep），口径见 access.mjs seedWhitelistEntities。
const seeded = seedWhitelistEntities(db)
console.log(`白名单实体重播种：${seeded.length} 个新建（${seeded.length ? seeded.join(', ') : '全部已存在'}）`)
db.close()
