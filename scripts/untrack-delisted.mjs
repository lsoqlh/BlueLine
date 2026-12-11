// BlueLine — 退市确认后 untrack 工具。
// 人工确认流程（退市是重要事件，一律人工把关，不自动 untrack）：
//   1. 退市核查周批（server/modules/collect/delisted.mjs runDelistedCheck）把疑似退市候选写入
//      server/delisted-candidates.json（gitignored）+ 飞书告警（新检出才告）——
//      候选 status='pending'，**无任何自动 untrack**。
//   2. 人工核实候选（对照 evidence 里的 exchange/code/name/isin，或交易所官方公告）。
//   3. 核实为真：编辑清单文件把该行 status 改为 "confirmed"（可加 note 注明依据）；
//      核实有误：改为 "dismissed"（后续轮次不再重复检出）。
//   4. 本脚本只认 status='confirmed' 的行：--yes 时执行
//      UPDATE entities SET tracked=0（保留行与全部历史，不删数据），
//      并把行状态置 'untracked' 防重复。未确认行绝不动。
//
// 用法：
//   node scripts/untrack-delisted.mjs            # dry-run：打印清单状态分布与确认行明细
//   node scripts/untrack-delisted.mjs --yes      # 确认执行 untrack（只动 confirmed 行）
//
// ⚠ 数据操作纪律：对生产库执行前先停 server/worker 进程（防 persist 竞态），改库本身
// 零 LLM 成本；建议先跑 db-doctor 备份（backup 端点或 deploy 文档备份脚本）。
// dry-run 默认，未加 --yes 不写库不写清单。

import { existsSync, readFileSync } from 'node:fs'
import { openDb } from '../server/shared/db/access.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { DELISTED_CANDIDATES_FILE } from '../server/modules/collect/delisted.mjs'
import { withJsonLedger } from '../server/shared/file-lock.mjs'

const yes = process.argv.includes('--yes')
const file = DELISTED_CANDIDATES_FILE

function fail(msg) { console.error(`[untrack-delisted] ${msg}`); process.exit(1) }

if (!existsSync(file)) fail(`清单文件不存在：${file}（先跑退市核查，见 scripts/detect-delisted.mjs 或 cron 周批）`)

const list = JSON.parse(readFileSync(file, 'utf8'))
const cands = Array.isArray(list.candidates) ? list.candidates : []
const byStatus = (s) => cands.filter((c) => c.status === s)
const confirmed = byStatus('confirmed')
const pending = byStatus('pending')
const dismissed = byStatus('dismissed')
const untracked = byStatus('untracked')

console.log(`[untrack-delisted] 清单 ${file}`)
console.log(`  状态分布：pending=${pending.length} confirmed=${confirmed.length} dismissed=${dismissed.length} untracked=${untracked.length}`)
if (!confirmed.length) {
  console.log('[untrack-delisted] 无 confirmed 候选（人工确认 = 编辑清单把 pending 行 status 改 "confirmed"）')
  process.exit(0)
}
console.log('[untrack-delisted] confirmed 待执行：')
for (const c of confirmed) {
  console.log(`  ${c.ref}  ${c.nameZh ?? ''}${c.nameZh && c.name ? '/' : ''}${c.name ?? ''}  sources=${(c.sources ?? []).join('+')}  note=${c.note ?? '-'}`)
}

if (!yes) {
  console.log('[untrack-delisted] dry-run：未执行 untrack。加 --yes 执行（只动 confirmed 行）。')
  process.exit(0)
}

const db = openDb(DB_FILE)
const stmt = db.prepare(`UPDATE entities SET tracked=0 WHERE ref=?`)
const getTracked = db.prepare(`SELECT tracked, metadata FROM entities WHERE ref=?`)
// untrack 时写人工下线标记 metadata.untrackedAt——persistStockEntity 的
// 新壳分支（access.mjs「人工确认下线的实体不复活」）据此拒绝 buildServerStockTopics 每 tick
// 重建新壳造成的复活（实证：09-07 只 untrack 有 10 只被该环复活）。只挡人工 untrack
// 「从未 tracked」的无标记行不受影响。运维复活：删 metadata.untrackedAt 即可。
const setMeta = db.prepare(`UPDATE entities SET metadata=? WHERE ref=?`)
const markUntrackedMeta = (ref, reason) => {
  const cur = getTracked.get(ref)
  let md = {}
  try { md = JSON.parse(cur?.metadata ?? '{}') ?? {} } catch { md = {} }
  md.untrackedAt = new Date().toISOString()
  md.untrackReason = reason ?? 'delisted-confirmed'
  md.untrackSource = 'untrack-delisted.mjs'
  setMeta.run(JSON.stringify(md), ref)
}
let affected = 0
for (const c of confirmed) {
  const row = getTracked.get(c.ref)
  if (!row) { console.log(`  ${c.ref}: 实体行不存在（跳过，保留 confirmed）`); continue }
  if (Number(row.tracked) === 0) { console.log(`  ${c.ref}: 已是 tracked=0（状态置 untracked）`) }
  else {
    stmt.run(c.ref)
    affected++
    console.log(`  ${c.ref}: tracked 1→0`)
  }
  markUntrackedMeta(c.ref, c.note ?? (c.sources ?? []).join('+'))
  console.log(`  ${c.ref}: 已写 metadata.untrackedAt（P0-2 复活环闸门）`)
  const key = c.ref
  const ok = withJsonLedger(file, (disk) => {
    disk = disk ?? { version: 1, candidates: [] }
    const arr = Array.isArray(disk.candidates) ? disk.candidates : []
    const it = arr.find((x) => x.ref === key)
    if (it) { it.status = 'untracked'; it.untrackedAt = new Date().toISOString() }
    return disk
  })
  if (!ok) console.log(`  ${c.ref}: 清单状态回写失败（仅本次 untrack 未记录，可重跑幂等）`)
}
console.log(`[untrack-delisted] 完成：${affected} 只 untrack（tracked=0），状态已更新为 untracked`)
