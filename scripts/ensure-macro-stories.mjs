#!/usr/bin/env node
// 一次性补建汇率/利率宏观专题。
//
// 背景：`server/modules/collect/macro-index-registry.mjs` 新增了 IDX-US10Y(^TNX) / IDX-USDCNY(CNY=X) /
// IDX-USDJPY(JPY=X) 三条登记（利率与汇率此前在站点**零内容源**——本轮下跌的第一性变量
// 就是贴现率冲击）。日常补建由 cron 每日维护区的 `ensureMacroStories` 负责（12h 节奏），
// 本脚本用于**立即**补建并对账，幂等（已存在的 id 跳过，重复运行零新增）。
//
// ⚠ 停服规则（与 ensure-commodity-stories.mjs 同源）：persistState 会删除
//   state 快照里不存在的专题行——本脚本直写库若与 server 并发，server 下一次 persist
//   会把刚建的专题当「已删除」清掉。执行前先停 server，跑完再拉起：
//     launchctl kill SIGTERM gui/$UID/com.blueline.server   # 或 kill <pid>
//     node scripts/ensure-macro-stories.mjs --yes
//     launchctl kickstart -k gui/$UID/com.blueline.server
//   快照：cp server/blueline.sqlite server/blueline.sqlite.bak-macro-$(date +%Y%m%dT%H%M%S)
//
// 用法：
// node scripts/ensure-macro-stories.mjs # dry-run 对账
//   node scripts/ensure-macro-stories.mjs --yes    # 执行（幂等）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { ensureSchemaExtras, assembleState, persistState } from '../server/shared/db/access.mjs'
import { MACRO_INDEX_STORIES, makeMacroStory } from '../server/modules/collect/macro-index-registry.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
ensureSchemaExtras(db) // 幂等：补增量列

const state = assembleState(db)
const have = new Set((state.stories ?? []).map((s) => s.id))
const missing = MACRO_INDEX_STORIES.filter((e) => e?.id && !have.has(e.id))

console.log(`注册表宏观/指数专题 ${MACRO_INDEX_STORIES.length} 个 · 已有 ${MACRO_INDEX_STORIES.length - missing.length} 个 · 缺 ${missing.length} 个${yes ? '' : '（dry-run，加 --yes 执行）'}`)
for (const e of missing) console.log(`${yes ? '[create]' : '[plan]  '} ${e.id}  「${e.story?.title ?? e.id}」  价格锚=${e.priceSymbol ?? '无'}`)

if (!missing.length) {
  console.log('全部宏观/指数专题都已存在，无需操作。')
  db.close()
  process.exit(0)
}
if (yes) {
  for (const entry of missing) state.stories.push(makeMacroStory(entry, { updatedByAgent: 'ensure-macro-stories' }))
  const { linkStats } = persistState(db, state)
  console.log(`已落库：新增 ${missing.length} 个专题（事件由 cron sweep 回填：lastRefreshed=0 → 下一个 tick 进选题；链接裁决 ${linkStats.evidence}/${linkStats.rejected}/${linkStats.unverified}）`)
} else {
  console.log('dry-run 未执行。确认无误后：先停 server、快照库，再 --yes 执行。')
}
db.close()
