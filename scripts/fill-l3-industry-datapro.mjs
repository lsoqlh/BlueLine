#!/usr/bin/env node
// L3 产业层行业口径统一——存量数据回填。
//
// 规则与写路径同一 source（server/modules/collect/market-cache.mjs applyIndustryFirstFill）：
//   metadata.industry（Yahoo GICS / EODHD 权威行业，L3 单一日读字段）缺失且
//   metadata.datapro.industry（同花顺，互为补充源）有 → 回填 metadata.industry，
//   并标 metadata.industrySource='datapro-fill'；只填充不覆盖（已有 Yahoo 值一律不动）；
//   两者皆缺 → 保持空（L3 诚实空态）。
// 幂等：industry 非空行一律跳过，重复执行 0 变更。零 LLM 零网络（纯库内搬运）。
//
// 范围：type='company' 且 ticker 非空（SPOT-*/IDX-* 为非 company 实体，不在本表；
// 另加前缀守卫防未来误植）。
//
// 用法：
//   node scripts/fill-l3-industry-datapro.mjs           # dry-run：清单+统计（零写）
//   node scripts/fill-l3-industry-datapro.mjs --yes     # VACUUM INTO 备份 → 事务回填 → 校验
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { applyIndustryFirstFill } from '../server/modules/collect/market-cache.mjs'

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server')

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000')
const now = new Date().toISOString()

const rows = db.prepare(`
  SELECT ref, ticker, name, name_zh, metadata FROM entities
  WHERE type = 'company' AND ticker IS NOT NULL
  ORDER BY ticker`).all()

const parsed = rows.map((r) => {
  let md = {}
  try { md = JSON.parse(r.metadata ?? '{}') ?? {} } catch { md = {} }
  const y = typeof md?.industry === 'string' && md.industry.trim() ? md.industry.trim() : null
  const d = typeof md?.datapro?.industry === 'string' && md.datapro.industry.trim() ? md.datapro.industry.trim() : null
  return { ...r, md, yInd: y, dInd: d }
})

const stat = { total: parsed.length, withIndustry: 0, yahooOnly: 0, dataproOnly: 0, both: 0, neither: 0, badMeta: 0 }
const fills = []
const exclude = []
for (const p of parsed) {
  const prefixed = /^(SPOT-|IDX-)/.test(String(p.ticker ?? '').toUpperCase())
  if (prefixed) { exclude.push(p.ticker); continue }
  if (!p.yInd && !p.dInd) { stat.neither++; continue }
  if (p.yInd && p.dInd) { stat.both++; stat.withIndustry++; continue }
  if (p.yInd) { stat.yahooOnly++; stat.withIndustry++; continue }
  stat.dataproOnly++; stat.withIndustry++
  fills.push(p) // datapro 有、industry 无 → 回填候选
}

console.log(`\n== L3 行业双口径统一：dry-run ${yes ? '（--yes 将执行）' : ''} ==`)
console.log(`公司行（type=company, ticker 非空）合计 ${stat.total}${exclude.length ? `，SPOT/IDX 前缀守卫剔除 ${exclude.join('、')}` : ''}`)
console.log(`有行业数据（Yahoo 或同花顺任一非空）${stat.withIndustry}`)
console.log(`  metadata.industry（Yahoo）非空：${stat.yahooOnly + stat.both}（仅 Yahoo ${stat.yahooOnly} / 双源 ${stat.both}）`)
console.log(`  datapro.industry 非空但 industry 空（=回填候选）：${stat.dataproOnly}`)
console.log(`  两者皆空（保持空态）：${stat.neither}`)

if (fills.length) {
  console.log(`\n== 回填清单（共 ${fills.length} 条，将写入 metadata.industry + industrySource='datapro-fill'）==`)
  for (const p of fills) {
    console.log(`  ${p.ticker} | ${p.name_zh ?? p.name ?? '—'} | industry(空) → ${p.dInd}`)
  }
} else {
  console.log('\n无回填候选（幂等：库已处于一致态）')
}

if (yes) {
  // 备份：在线 VACUUM INTO（WAL 安全；backup 文件物理落到 server/ 与既有备份同目录）
  const ts = now.replace(/[-:T]/g, '').slice(0, 14)
  const backupPath = path.join(SERVER_DIR, `blueline.sqlite.backup-${ts}-l3fill`)
  try {
    db.exec(`VACUUM INTO '${backupPath}'`)
    console.log(`\n[backup] 已备份 → ${backupPath}`)
  } catch (err) {
    console.log(`[backup] VACUUM INTO 失败，终止（不写库）：${err.message}`)
    process.exit(1)
  }
  const upd = db.prepare(`UPDATE entities SET metadata = ?, updated_at = ? WHERE ref = ?`)
  let done = 0
  db.exec('BEGIN')
  try {
    for (const p of fills) {
      const md = applyIndustryFirstFill(p.md)
      upd.run(JSON.stringify(md), now, p.ref)
      done++
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    console.log(`[fill] 事务回滚：${err.message}（未写库）`)
    process.exit(1)
  }
  console.log(`[fill] 事务提交，回填 ${done} 行`)
  // 校验：industrySource 标记与回填值落库确认
  const check = db.prepare(`
    SELECT ticker, json_extract(metadata, '$.industry') AS industry,
           json_extract(metadata, '$.industrySource') AS src
    FROM entities WHERE json_extract(metadata, '$.industrySource') = 'datapro-fill'
    ORDER BY ticker`).all()
  console.log(`[verify] industrySource='datapro-fill' 行数：${check.length}`)
  for (const c of check.slice(0, 10)) console.log(`    ${c.ticker} → industry=${c.industry} src=${c.src}`)
  const leftover = db.prepare(`
    SELECT COUNT(*) c FROM entities WHERE type='company' AND ticker IS NOT NULL
    AND (json_extract(metadata,'$.industry') IS NULL OR json_extract(metadata,'$.industry')='')
    AND (json_extract(metadata,'$.datapro.industry') IS NOT NULL AND json_extract(metadata,'$.datapro.industry')!='')`).get().c
  console.log(`[verify] 剩余未回填候选（应为 0）：${leftover}`)
}
db.close()
