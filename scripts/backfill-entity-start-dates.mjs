#!/usr/bin/env node
// 实体 started_at 回填：用上市日锚定新闻回填窗口起点。
// 数据源 = datapro 基础资料（既定口径 b）：fetchProfiles 的
// 「基本资料/证券资料/上市日期」字段（已购数据集内，~30 批/89 只在日配额 240 内）。
// （EODHD /fundamentals 经七市场探针实测全局 403，套餐不含，弃用。）
// clamp：上市日早于新闻可回溯下限时按下限填充（EODHD 新闻可回溯下限
// limits.eodhd.newsEarliestDate）；datapro 也拉不到日期的一律 clamp
// 不留空——让新闻回填能跑，上市前窗口白搜无害。
// 复用：metadata.datapro.listDate 已有 4 只（2097.HK/JBH.AX/ORA.AX/SNG.AX）直接落，不重复拉。
// 排除：SPOT-*（20 只：11 只 commodity 型不在本查询，9 只 company 型显式跳过）；
// 9 只错后缀幽灵实体（002008.SS/002202.SS/002241.SS/002475.SS/002555.SS/002792.SS/
// 600522.SZ/601615.SZ/688836.SZ——归并另单，本脚本只列出）。
//
// 用法：
//   node scripts/backfill-entity-start-dates.mjs               # dry-run：计划 + 抽样 5 只实测 datapro 覆盖率
//   node scripts/backfill-entity-start-dates.mjs --sample=8    # dry-run 抽样 N 只（跨市场轮转）
//   node scripts/backfill-entity-start-dates.mjs --sample=0    # dry-run 纯计划，零 API 调用
//   node scripts/backfill-entity-start-dates.mjs --yes         # 执行（停服窗口内跑：单事务 + 对账）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { fetchProfiles, dataproStatus } from '../server/modules/collect/datapro.mjs'
import { ENTITY_STARTED_AT_CLAMP } from '../server/modules/process/util.mjs'

const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (!m) return dflt
  const n = Number(m.split('=')[1])
  return Number.isFinite(n) ? n : dflt
}
const SAMPLE = arg('sample', 5) // dry-run 抽样实测数（0 = 不拉）
const CLAMP = ENTITY_STARTED_AT_CLAMP // 单一来源（util.mjs；limits.eodhd.newsEarliestDate 同源同值）

// 归并另单的错后缀幽灵实体（本脚本只列出，不碰）
const GHOSTS = new Set(['002008.SS', '002202.SS', '002241.SS', '002475.SS', '002555.SS',
  '002792.SS', '600522.SZ', '601615.SZ', '688836.SZ'])

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

function normListDate(v) {
  const s = String(v ?? '').replace(/\//g, '-').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  return null
}
const clampOr = (d) => (d ? (d <= CLAMP ? CLAMP : d) : CLAMP) // null/空 → clamp（既定：拉不到日期也填 2021 下限）

// ── 候选：tracked=1、started_at 空、非 SPOT、非幽灵 ─────────────────────────
const rows = db.prepare(`
  SELECT ticker, name, name_zh, started_at, metadata FROM entities
  WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL
  ORDER BY ticker`).all()
const ghosts = rows.filter((r) => GHOSTS.has(r.ticker))
const spots = rows.filter((r) => r.ticker.startsWith('SPOT-'))
const empty = rows.filter((r) => !r.started_at && !r.ticker.startsWith('SPOT-') && !GHOSTS.has(r.ticker))
const toFetch = [] // 需要 datapro 拉取的：{ ticker, name, code }
const reuse = [] // metadata.datapro.listDate 直接复用
for (const r of empty) {
  let listDate = null, code = null
  try {
    const m = JSON.parse(r.metadata ?? '{}')
    listDate = normListDate(m?.datapro?.listDate)
    code = m?.datapro?.code ?? null
  } catch { /* ignore */ }
  if (listDate) reuse.push({ ticker: r.ticker, ipo: listDate })
  else toFetch.push({ ticker: r.ticker, name: r.name_zh ?? r.name ?? undefined, code: code ?? undefined })
}
console.log(`tracked company ${rows.length} 只：SPOT 跳过 ${spots.length}（另有 commodity 型 SPOT 11 只不在本查询）、幽灵实体 ${ghosts.length}（归并另单：${ghosts.map((g) => g.ticker).join(' ')}）`)
console.log(`started_at 空：${empty.length} 只 = datapro listDate 复用 ${reuse.length} + datapro 拉取 ${toFetch.length}`)
console.log(`复用清单：${reuse.map((r) => `${r.ticker}(${r.ipo}→填 ${clampOr(r.ipo)})`).join(' ') || '无'}`)

// 跨市场抽样：按后缀分组轮转，保证样本覆盖各市场
const suffixOf = (t) => (/\.(SS|SZ|HK|AX)$/.exec(t)?.[1] ?? (t.includes('.') ? 'OTHER' : 'US'))
const groups = new Map()
for (const c of toFetch) {
  const k = suffixOf(c.ticker)
  if (!groups.has(k)) groups.set(k, [])
  groups.get(k).push(c)
}
const sample = []
const keys = [...groups.keys()]
for (let i = 0; sample.length < Math.min(SAMPLE, toFetch.length); i++) {
  let added = false
  for (const k of keys) {
    const g = groups.get(k)
    if (i < g.length) { sample.push(g[i]); added = true }
  }
  if (!added) break
}
sample.length = Math.min(SAMPLE, toFetch.length, sample.length)

if (!yes && SAMPLE === 0) {
  console.log('dry-run 纯计划（--sample=0，零 API 调用）；加 --yes 执行（等停服窗口）')
  process.exit(0)
}
if (yes && !toFetch.length && !reuse.length) { console.log('无待回填候选'); process.exit(0) }

// ── dry-run 抽样拉取（只读探针，不写库）────────────────────────────────────
if (!yes) {
  console.log(`\n抽样 ${sample.length} 只实测 datapro 基础资料上市日期覆盖率（${keys.join('/')} 轮转）：`)
  const dsBefore = dataproStatus()
  const part = await fetchProfiles(sample, { concurrency: 1, purpose: 'script' })
  const dsAfter = dataproStatus()
  let got = 0
  for (const s of sample) {
    const d = part.get(s.ticker)
    const raw = d && !d.error ? normListDate(d.listDate) : null
    if (raw) { got++; console.log(`  ${s.ticker}  → listDate ${raw}（填 ${clampOr(raw)}）`) }
    else console.log(`  ${s.ticker}  → ✗ ${d?.error ?? '无上市日期字段'}（执行时 clamp ${CLAMP}）`)
  }
  console.log(`\n抽样覆盖率：${got}/${sample.length}（datapro 消耗 ${dsAfter.callsToday - dsBefore.callsToday} 次 call，今日 ${dsAfter.callsToday}/${dsAfter.dailyCap}）`)
  console.log(`预计执行：${toFetch.length} 只 ÷ 3 只/批 = ${Math.ceil(toFetch.length / 3)} 次基础 call（+ 歧义票单查重试）；无日期一律 clamp ${CLAMP}。dry-run（加 --yes 执行，须在停服窗口内）`)
  process.exit(0)
}

// ── 执行（停服窗口内跑）：全量拉取 → 单事务落库 → 对账 ─────────────────────
const dsBefore = dataproStatus()
const part = await fetchProfiles(toFetch, { concurrency: 6, purpose: 'script' })
const dsAfter = dataproStatus()
const fills = [] // { ticker, ipo, from: 'real'|'clamp' }
let noDateN = 0 // datapro 拉不到日期（clamp 兜底）
for (const s of toFetch) {
  const d = part.get(s.ticker)
  const raw = d && !d.error ? normListDate(d.listDate) : null
  if (!raw) noDateN++
  fills.push({ ticker: s.ticker, ipo: clampOr(raw), from: raw && raw > CLAMP ? 'real' : 'clamp' })
  console.log(`  ${s.ticker}  → ${raw ? `listDate ${raw}（填 ${clampOr(raw)}）` : `✗ ${d?.error ?? '无上市日期字段'}（clamp ${CLAMP}）`}`)
}
for (const r of reuse) fills.push({ ticker: r.ticker, ipo: clampOr(r.ipo), from: r.ipo > CLAMP ? 'real' : 'clamp' })

db.exec('BEGIN')
try {
  const up = db.prepare('UPDATE entities SET started_at = ? WHERE ticker = ?')
  for (const f of fills) up.run(f.ipo, f.ticker)
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  throw err
}
const after = db.prepare(`SELECT COUNT(*) n FROM entities WHERE started_at IS NOT NULL AND type='company' AND tracked=1`).get().n
const realN = fills.filter((f) => f.from === 'real').length
const clampN = fills.length - realN
console.log(`\n执行完成：写 started_at ${fills.length} 只 = 真实日期 ${realN} + clamp ${CLAMP} ${clampN}（其中 datapro 无日期 ${noDateN}、老票/复用 clamp ${clampN - noDateN}）`)
console.log(`对账：tracked 且有 started_at ${after} 只（此前 ${rows.filter((r) => r.started_at).length} 只，本轮 +${fills.length}）；datapro 消耗 ${dsAfter.callsToday - dsBefore.callsToday} 次 call（今日 ${dsAfter.callsToday}/${dsAfter.dailyCap}）`)
