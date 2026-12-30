#!/usr/bin/env node
// 补建商品链种子边悬空的 4 只 ASX 矿业股实体
//   SPOT-REE --output--> NTU.AX（Northern Minerals，稀土）
//   SPOT-REE --output--> ILU.AX（Iluka Resources，稀土）
//   SPOT-LI  --output--> IGO.AX（IGO Ltd，锂/镍）
//   SPOT-LI  --output--> CXO.AX（Core Lithium，锂）
// 背景：全库清洗（purge-to-core-universe.mjs）后 entity_relations 种子边里 4 条 to 端
// 无实体行（清洗前这些公司实体被按非核心市场删掉，实为 ASX 核心市场）。补建后
// 商品链图谱两端落地，且 .AX 后缀被 cron 三市场过滤（isCoreMarketTicker）自然纳入
// 个股 sweep/预测选题。
//
// 动作（幂等，dry-run 默认，--yes 执行；与 ensure 002594 流程同款）：
//   1. 实体不存在 → datapro 基础资料（fetchProfiles，每只 1 次 call、配额台账自动记账）
//      建行：type='company'、ticker、tracked=1、featured=0、metadata.datapro；
//      名字优先 datapro nameEn/nameZh，拿不到用英文名兜底（中文名不臆造，null）。
//   2. 实体已存在 → 补 tracked=1（不覆盖名字/元数据）。
//
// 用法：
//   node scripts/ensure-commodity-chain-asx-entities.mjs            # dry-run（不打 API）
//   node scripts/ensure-commodity-chain-asx-entities.mjs --yes      # 执行（4 次 datapro call）
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { fetchProfiles } from '../server/modules/collect/datapro.mjs'

const yes = process.argv.includes('--yes')
const TARGETS = [
  { ticker: 'NTU.AX', nameEn: 'NORTHERN MINERALS' },
  { ticker: 'ILU.AX', nameEn: 'ILUKA RESOURCES' },
  { ticker: 'IGO.AX', nameEn: 'IGO LTD' },
  { ticker: 'CXO.AX', nameEn: 'CORE LITHIUM' },
]

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')
const now = new Date().toISOString()

console.log(`目标 ${TARGETS.length} 只 ASX 矿业股；${yes ? '执行模式（datapro 每只 1 次基础资料 call）' : 'dry-run（不打 API，加 --yes 执行）'}`)
for (const t of TARGETS) {
  const ex = db.prepare(`SELECT ref, ticker, type, tracked, name, name_zh FROM entities WHERE ticker=?`).get(t.ticker)
  const edges = db.prepare(`SELECT from_ref, to_ref, kind, source FROM entity_relations WHERE to_ref=?`).all(t.ticker)
  console.log(`\n${t.ticker}: 实体${ex ? `已存在（type=${ex.type}, tracked=${ex.tracked}）` : '不存在'}`)
  console.log(`  种子入边：${edges.map(e => `${e.from_ref} --[${e.kind}]--> ${e.to_ref} (${e.source})`).join('；') || '无'}`)

  if (ex) {
    if (ex.type !== 'company' || !ex.tracked) {
      if (yes) db.prepare(`UPDATE entities SET type='company', tracked=1, updated_at=? WHERE ticker=?`).run(now, t.ticker)
      console.log(`  → 补 type=company/tracked=1${yes ? '（已写）' : ''}`)
    }
    continue
  }
  if (!yes) { console.log(`  → 将建行（tracked=1, featured=0, 名字 datapro 优先/英文兜底）`); continue }

  let profile = null
  try {
    const pm = await fetchProfiles([{ ticker: t.ticker, name: t.nameEn }], { concurrency: 1, purpose: 'script' })
    profile = pm.get(t.ticker)
    console.log(`  [datapro] 基础资料：${profile?.error ? `失败（${profile.error}）` : `OK nameEn=${profile.nameEn ?? '—'} nameZh=${profile.nameZh ?? '—'} code=${profile.dataproCode ?? '—'}`}`)
  } catch (err) { console.log(`  [datapro] 基础资料异常（非致命）：${err.message}`) }
  const name = profile?.nameEn || t.nameEn
  const nameZh = profile?.nameZh || null
  const metadata = { datapro: profile && !profile.error ? {
    code: profile.dataproCode ?? null,
    exchange: profile.exchange ?? null,
    currency: profile.currency ?? null,
    industry: profile.industry ?? null,
    listDate: profile.listDate ?? null,
  } : null }
  db.prepare(`INSERT INTO entities (ref, type, ticker, name, name_zh, tracked, featured, metadata, updated_at)
    VALUES (?, 'company', ?, ?, ?, 1, 0, ?, ?)`)
    .run(t.ticker, t.ticker, name, nameZh, JSON.stringify(metadata), now)
  console.log(`  → 已建行：${t.ticker} name="${name}" name_zh="${nameZh ?? '—'}" tracked=1 featured=0`)
}

// ── 验证（只读）─────────────────────────────────────────────────────────────
console.log('\n[verify] 四条种子边两端：')
let dangling = 0
for (const t of TARGETS) {
  for (const e of db.prepare(`SELECT from_ref, to_ref FROM entity_relations WHERE to_ref=?`).all(t.ticker)) {
    const f = db.prepare(`SELECT COUNT(*) c FROM entities WHERE ref=?`).get(e.from_ref).c
    const to = db.prepare(`SELECT COUNT(*) c FROM entities WHERE ref=?`).get(e.to_ref).c
    if (f && to) console.log(`  ✓ ${e.from_ref} --[output]--> ${e.to_ref}（两端有实体）`)
    else { dangling++; console.log(`  ✗ ${e.from_ref} --> ${e.to_ref}（from=${f} to=${to}）`) }
  }
}
console.log(`[verify] 悬空边：${dangling}（应为 0）`)
const rows = db.prepare(`SELECT ticker, type, tracked, featured, name, name_zh, metadata IS NOT NULL has_md FROM entities WHERE ticker IN ('NTU.AX','ILU.AX','IGO.AX','CXO.AX') ORDER BY ticker`).all()
console.log('[verify] 实体行明细：')
for (const r of rows) console.log(`  ${r.ticker} type=${r.type} tracked=${r.tracked} featured=${r.featured} name=${r.name} zh=${r.name_zh ?? '—'} metadata=${r.has_md ? 'Y' : 'N'}`)
