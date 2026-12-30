#!/usr/bin/env node
// 一次性幂等存量清理：market-sync-failures.json 按新口径重整。
//
// 背景：旧判据「attempts>=3 && /NOT_FOUND/ → permanent」把
// EODHD 的**上游覆盖缺口**（404 或 200+[]，实测活票 001391.SZ 200+[]、2249.HK 404，
// 两者当日 datapro 均有行情）错判成「查无此票/已退市」，且 permanent 会连同
// datapro 兜底一起冻结。判据已在 server/modules/collect/market-sync.mjs 删除（只认人工）；本脚本
// 清存量，让新代码生效。三类动作：
//
//   A) 删条目（4 只活票）：permanent 自动判定产物 + 兜底数据源可用 → 删掉让管线
//      重新取数（下一轮 cron/浏览即回填，无需人工）。
//   B) 去 permanent（HST.AX 类）：保留条目本体，仅摘掉永久标记——permanent 文案
//      「已退市或查无此票」是给人工核实过的死票的；错 ticker/待治理的票不该占用它。
//   C) 保 permanent（真死票）：PERMANENT_DEAD（人工常量）+ 已外证核实但未走完
// untrack 流程的票（0011.HK 恒生银行 退市 / LLL.AX Leo Lithium）。
//      解冻它们会让 datapro 的僵尸结转价（0011.HK 实测 154.3 平价挂单）冒充活价。
//   D) 补 source='eodhd'（非永久行里 reason 是 EODHD 侧覆盖缺口的）：新谓词
//      marketFailureBlocksFallback 按 source 区分「只跳同源重试」与「整只跳过」；
//      存量行无 source → 走保守分支（阻断兜底）→ 不清洗的话新代码对这些票不生效。
//      budget-deferred / datapro 侧错误行**不动**（前者是安全阀、后者语义正确）。
//
// 幂等：重跑第二次 0 改动（A 类删掉了、B/D 类已是目标态）。
// 备份：--yes 前先把原文件复制为 <file>.bak-<ts>（与 withJsonLedger 同目录惯例）。
//
// 用法：
//   node scripts/cleanup-market-failure-ledger.mjs            # dry-run：逐条 现值→改后值 + 依据
//   node scripts/cleanup-market-failure-ledger.mjs --yes      # 执行（写盘前自动备份）
import { readFileSync, writeFileSync, existsSync, copyFileSync, renameSync } from 'node:fs'
import { MARKET_FAILURES_FILE, PERMANENT_DEAD } from '../server/modules/collect/market-sync.mjs'

const yes = process.argv.includes('--yes')
const file = MARKET_FAILURES_FILE
if (!existsSync(file)) { console.error(`[cleanup] 台账不存在：${file}`); process.exit(1) }
const ledger = JSON.parse(readFileSync(file, 'utf8'))

// A 类：活票（上游无覆盖但两源之一有真数据；实测 datapro 全有当日行情）
const LIVE_DELETE = new Set(['001391.SZ', '2249.HK', '9630.HK', '1081.HK'])
// C 类：真死票保 permanent（外证已核实；untrack 由 delisted 人工流程走）
const KEEP_PERMANENT = new Set(['0011.HK', 'LLL.AX'])
// D 类：EODHD 侧覆盖缺口的 reason 模式（写侧现在会带 source，存量行没有）
const EODHD_SIDE_RE = /^EODHD (NOT_FOUND|UNSUPPORTED|无有效日线)/

const rows = []
const next = { ...ledger }
for (const [ticker, entry] of Object.entries(ledger)) {
  const cur = {
    permanent: Boolean(entry.permanent),
    source: entry.source ?? '(缺失)',
    reason: entry.reason ?? '',
    attempts: entry.attempts ?? 0,
  }
  let action = null, why = null
  if (PERMANENT_DEAD[ticker]) {
    action = 'keep'; why = `PERMANENT_DEAD 人工常量（${PERMANENT_DEAD[ticker]}）——非自动判定，不动`
  } else if (KEEP_PERMANENT.has(ticker)) {
    action = 'keep'; why = '真死票（外证已核实，待 delisted 人工流程 untrack）；解冻会让 datapro 僵尸价冒充活价'
  } else if (entry.permanent && LIVE_DELETE.has(ticker)) {
    action = 'delete'; why = '自动 permanent 误判（EODHD 覆盖缺口）；datapro 兜底实测可用 → 删条目重新取数'
  } else if (entry.permanent) {
    action = 'clear-permanent'; why = '自动 permanent 误判；条目保留（冷却到期自然重试），仅摘永久标记'
  } else if (!entry.source && EODHD_SIDE_RE.test(String(entry.reason ?? ''))) {
    action = 'set-source-eodhd'; why = 'EODHD 侧覆盖缺口：按新口径只跳同源重试、不阻断 datapro 兜底'
  }
  if (!action) continue
  rows.push({ ticker, action, why, cur, after: action === 'delete' ? '(删除)' : action === 'keep' ? '(不变)' : action === 'clear-permanent' ? 'permanent=false（进 7 天冷却）' : "source='eodhd'" })
  if (action === 'delete') delete next[ticker]
  else if (action === 'clear-permanent') { next[ticker] = { ...entry, permanent: undefined, cooldownUntil: Date.now() + 7 * 24 * 3600_000, source: entry.source ?? 'eodhd' } }
  else if (action === 'set-source-eodhd') { next[ticker] = { ...entry, source: 'eodhd' } }
}

const order = { 'delete': 0, 'clear-permanent': 1, 'set-source-eodhd': 2, 'keep': 3 }
rows.sort((a, b) => order[a.action] - order[b.action] || a.ticker.localeCompare(b.ticker))
console.log(`[cleanup] 台账 ${file}（${Object.keys(ledger).length} 行）→ 待改 ${rows.length} 行${yes ? '' : '（dry-run，不写盘）'}`)
for (const r of rows) {
  console.log(`  ${r.action.padEnd(19)} ${r.ticker.padEnd(11)} 现值{permanent:${r.cur.permanent}, source:${r.cur.source}, attempts:${r.cur.attempts}, reason:"${String(r.cur.reason).slice(0, 40)}"}`)
  console.log(`  ${''.padEnd(19)} ${''.padEnd(11)} → ${r.after}`)
  console.log(`  ${''.padEnd(19)} ${''.padEnd(11)} 依据：${r.why}`)
}
console.log(`[cleanup] 汇总：删条目 ${rows.filter((r) => r.action === 'delete').length} / 摘永久 ${rows.filter((r) => r.action === 'clear-permanent').length} / 补 source ${rows.filter((r) => r.action === 'set-source-eodhd').length} / 保留 ${rows.filter((r) => r.action === 'keep').length}`)

if (!yes) { console.log('[cleanup] dry-run：未写盘。加 --yes 执行（写盘前自动备份 .bak-<ts>）。'); process.exit(0) }
if (!rows.length) { console.log('[cleanup] 已是目标态，无改动。'); process.exit(0) }
const bak = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(file, bak)
const tmp = `${file}.tmp-${process.pid}`
writeFileSync(tmp, JSON.stringify(next, null, 1))
renameSync(tmp, file)
console.log(`[cleanup] 完成：${rows.length} 行已改；备份 ${bak}`)
