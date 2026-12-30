#!/usr/bin/env node
// 一次性补建商品专题（确认缺口）：6 个商品实体只有实体没有
// commodity-SPOT-* 专题（SPOT-AL / SPOT-W / SPOT-GA / SPOT-GE / SPOT-IO / SPOT-JM）
// → 事件线永远空。已让商品专题进 cron 12h sweep 选题，但「建专题」
// 这步没人做（实体由 backfill-commodity-history.mjs 直写，专题创建在其预算门内，
// 预算耗尽/中断时实体落库而专题漏建）。
//
// 用法：
// node scripts/ensure-commodity-stories.mjs # dry-run 对账输出
//   node scripts/ensure-commodity-stories.mjs --yes     # 执行（幂等）
//
// 幂等：已存在 commodity-{ref} 专题则跳过；重复运行零新增。
// 口径：与 backfill-commodity-history.mjs / 既有商品专题（SB/REE/CU/LI/OIL）完全一致，
//   均走 server/modules/collect/commodity-registry.mjs 的 makeCommodityStory（id/title/dek/tags/query/
//   startedAt/marketPrimary/lastRefreshed=0）。事件由 cron sweep 12h 内回填，本脚本
//   不写事件（种子回填属 backfill-commodity-history 职责）。
//
// ⚠ 停服规则（写库前必读，与 memory「数据操作前先停 cron server」同源）：
//   persistState 会删除 state 快照里不存在的专题行——本脚本直写库若与 server 并发，
//   server 下一次 persist（cron tick/前端保存）会把刚建的新专题当「已删除」清掉。
// 执行前必须：kill 本地 keepalive（tmp/blueline-keepalive.sh 会在 20s 内自动拉起
//   server）→ kill node index.mjs → 快照 → 跑本脚本 --yes → 重启 keepalive。
//   快照：cp server/blueline.sqlite server/blueline.sqlite.bak-<stamp>（停服后 WAL
//   已随连接关闭 checkpoint，cp 主文件即可；保守可连同 -wal/-shm 一起拷）。
//
// 防复发已治本：server/index.mjs cron 每日维护区 ensureCommodityStories 会自动补建
//   缺失的商品专题（12h 节奏检查）。本脚本保留作手动一次性工具/对账用；
//   新商品加入 entities 后无需再手动跑（等一个维护周期即可）。
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { ensureSchemaExtras, assembleState, persistState } from '../server/shared/db/access.mjs'
import { COMMODITIES, commodityEntryFor, makeCommodityStory } from '../server/modules/collect/commodity-registry.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
ensureSchemaExtras(db) // 幂等：补 events.enriched 等增量列

const state = assembleState(db)
const commodityEntities = db
  .prepare(`SELECT ref, ticker, name, name_zh FROM entities WHERE type='commodity' AND tracked=1 AND ticker IS NOT NULL ORDER BY ref`)
  .all()
const have = new Set((state.stories ?? []).map((s) => s.id))

const missing = commodityEntities.filter((row) => !have.has(`commodity-${row.ref}`))
const unknownRefs = missing.filter((row) => !commodityEntryFor(row.ref))

console.log(`商品实体 ${commodityEntities.length} 个 · 已有专题 ${commodityEntities.length - missing.length} 个 · 缺专题 ${missing.length} 个${yes ? '' : '（dry-run，加 --yes 执行）'}`)
if (yes && unknownRefs.length) {
  console.warn(`⚠ 以下实体在注册表无 story 定义，将用最小朴素回退建专题：${unknownRefs.map((r) => r.ref).join(', ')}（新品种请同步补 server/modules/collect/commodity-registry.mjs 条目）`)
}

if (!missing.length) {
  console.log('全部商品实体都已有专题，无需操作。')
  db.close()
  process.exit(0)
}

for (const row of missing) {
  const entry = commodityEntryFor(row.ref) ?? { ref: row.ref, nameZh: row.name_zh || row.name || row.ref }
  const story = makeCommodityStory(entry, { updatedByAgent: 'ensure-commodity-stories' })
  state.stories.push(story)
  have.add(story.id)
  console.log(`${yes ? '[create]' : '[plan]  '} ${story.id}  「${story.title}」${entry?.story ? '' : '（注册表无条目，朴素回退）'}`)
}

if (yes) {
  const { linkStats } = persistState(db, state)
  console.log(`已落库：新增 ${missing.length} 个商品专题（事件/链接裁决不受影响：evidence ${linkStats.evidence} / rejected ${linkStats.rejected} / unverified ${linkStats.unverified}）`)
} else {
  console.log(`dry-run 未执行。确认无误后：先停 server+keepalive、快照库，再 --yes 执行。`)
}
db.close()
