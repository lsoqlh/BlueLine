// BlueLine — 退市检测手动工具（cron 周批的独立入口）。
// 用途：手动触发退市核查（同 server/modules/collect/delisted.mjs runDelistedCheck 口径），
//       输出疑似退市清单。候选**不自动 untrack**——人工确认（清单文件 status 改
//       'confirmed'）后跑 scripts/untrack-delisted.mjs --yes 执行。
// 用法：
//   node scripts/detect-delisted.mjs             # dry-run：拉名单+匹配，只打印不写清单
//   node scripts/detect-delisted.mjs --write     # 写 server/delisted-candidates.json + 告警
//
// ⚠ 每次运行拉 EODHD 五市场 delisted 名单（US 集合 ~8.5MB、1 call/市场），无 LLM 成本。

import { openDb } from '../server/shared/db/access.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { runDelistedCheck, delistedStatus } from '../server/modules/collect/delisted.mjs'

const write = process.argv.includes('--write')
const db = openDb(DB_FILE)
const r = await runDelistedCheck(db, { persist: write })
console.log('──────────────────────────────────────────────')
console.log(`after: ${JSON.stringify(delistedStatus(), null, 2)}`)
console.log(`summary: checked ${r.checked} entities | new candidates ${r.newCandidates} | pending ${r.pending} | untracked ${r.untracked}`)
if (r.channels) console.log(`channels（渠道体检）: ${JSON.stringify(r.channels)}`)
if (r.skippedSources?.length) console.log(`skippedSources: ${JSON.stringify(r.skippedSources)}`)
if (!r.candidates?.length) console.log('候选：空（本次无疑似退市个股）')
else {
  console.log('candidates（仅 pending 展示）：')
  for (const c of r.candidates.filter((x) => x.status === 'pending')) {
    console.log(`  ${c.ref}  ${c.nameZh ?? ''}${c.nameZh && c.name ? '/' : ''}${c.name ?? ''}`)
    console.log(`    sources=${(c.sources ?? []).join('+')}`)
    for (const e of c.evidence ?? []) {
      console.log(`    evidence: ${e.exchange ? `exchange=${e.exchange} code=${e.code} name=${e.name} type=${e.type} isin=${e.isin}` : `station=${e.note}`}`)
    }
  }
}
console.log(write ? '（已写清单 + 告警；人工确认流程见 scripts/untrack-delisted.mjs 头注释）' : 'dry-run：未写清单。加 --write 落盘。')
