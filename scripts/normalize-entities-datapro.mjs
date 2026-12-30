#!/usr/bin/env node
// 实体名归一（datapro 同花顺专业数据集）：把 entities 的 name/name_zh 收敛到
// 数据供应商的规范中英文名，解决存量"中英混杂/期权合约名/代码当名"问题。
// 规范名直接提升证据字典（buildDynamicEntityTerms → linkVerdict）命中率，
// 减少 llm-unverified 积压。同花顺代码/交易所/币种写入 metadata.datapro，
// 供服务端行情查询免猜测直用（见 server/modules/collect/datapro.mjs resolvedCodes）。
//
// 别名卫生规则（防 FFAI/F 类重名污染，只加可靠词、主动删歧义词）：
//   1. 长度门槛：拉丁 < 4 字符、CJK < 2 字的别名一律不进（"F"、"Meta" 类歧义挡门外）
//   2. 跨实体唯一：一个别名被 ≥2 个实体认领 → 从所有实体剔除
//   3. 别名等于任一实体的 ticker（或自身 ticker）→ 剔除
// 旧名不删除，通过上述规则的进入 aliases 兜底。
//
// 幂等；dry-run 预览，--yes 落库。疑似重复实体（同票多代码，如 6757.TW/6757.TWO）
// 只报告不自动合并（ticker 是主键+外键，合并需人工确认）。
//
// 用法：
//   node scripts/normalize-entities-datapro.mjs           # dry-run 预览
//   node scripts/normalize-entities-datapro.mjs --yes     # 执行
import { DatabaseSync } from 'node:sqlite'
import { fetchProfiles } from '../server/modules/collect/datapro.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { applyIndustryFirstFill } from '../server/modules/collect/market-cache.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const now = new Date().toISOString()

const rows = db.prepare(`
  SELECT ref, ticker, name, name_zh, aliases, metadata FROM entities
  WHERE type = 'company' AND ticker IS NOT NULL
  ORDER BY featured DESC, tracked DESC, ticker`).all()
console.log(`共 ${rows.length} 个带 ticker 的实体，3 只/批查询 datapro 基础资料…`)

const hasCjk = (s) => typeof s === 'string' && /[一-鿿]/.test(s)
const keepAlias = (a) => {
  if (typeof a !== 'string' || !a.trim()) return false
  const t = a.trim()
  if (/\b(call|put)\b/i.test(t) || /\d{4,}/.test(t) || t.length > 40) return false // 期权合约名等垃圾
  return hasCjk(t) ? [...t].length >= 2 : t.length >= 4 // 规则 1：长度门槛
}

const stocks = rows.map((r) => {
  let code = null
  try { code = JSON.parse(r.metadata ?? '{}')?.datapro?.code ?? null } catch { /* ignore */ }
  return { ticker: r.ticker, name: r.name_zh ?? r.name ?? undefined, code: code ?? undefined }
})
const profiles = await fetchProfiles(stocks, { concurrency: 10, purpose: 'script' })

// 第二遍：未解析的美股 bare ticker 用显式 .O（NASDAQ）/ .N（NYSE）各探一次。
// 引擎对 bare 美股常歧义（GS/GM/META 的候选列表被截断找不到本体），显式后缀可解。
const firstPass = new Map(profiles)
// 配额熔断：整批全灭且原因是配额 → 直接收工（明天接着跑，幂等），别打 153 行噪音
const firstErrors = [...firstPass.values()].filter((p) => p?.error)
if (firstErrors.length === rows.length && firstErrors.some((p) => /配额/.test(p.error))) {
  console.log('datapro 日配额已用尽，本次未做任何更改（明天配额刷新后重跑，幂等）')
  process.exit(0)
}
const unresolvedUs = rows.filter((r) => {
  const p = firstPass.get(r.ticker)
  return (!p || p.error) && !r.ticker.includes('.')
})
if (unresolvedUs.length) {
  console.log(`美股 bare 未解析 ${unresolvedUs.length} 只，显式 .O/.N 后缀补探…`)
  for (const suffix of ['.O', '.N']) {
    const still = unresolvedUs.filter((r) => !firstPass.get(r.ticker) || firstPass.get(r.ticker)?.error)
    if (!still.length) break
    const probed = await fetchProfiles(stocks.filter((s) => still.some((r) => r.ticker === s.ticker)).map((s) => ({ ...s, code: `${s.ticker}${suffix}` })), { concurrency: 10, purpose: 'script' })
    for (const [ticker, p] of probed) {
      if (p && !p.error) firstPass.set(ticker, p)
    }
  }
}

// 先全量收集变更计划，再统一做跨实体别名去歧（规则 2/3 需要全局视图）
const plans = [] // { row, profile, aliases }
const unresolved = []
for (const row of rows) {
  const p = firstPass.get(row.ticker)
  if (!p || p.error) { unresolved.push(`${row.ticker}（${String(p?.error ?? '无返回').split('，')[0]}）`); continue }
  plans.push({ row, profile: p })
}

// 跨实体唯一性：别名 → 认领它的实体集合（含各自的新旧名称候选）
const claimants = new Map() // alias(lowercased) -> Set<ref>
const allTickers = new Set(rows.map((r) => r.ticker.toUpperCase()))
for (const { row, profile } of plans) {
  const candidates = new Set()
  for (const v of [row.name, row.name_zh, profile.nameZh, profile.nameEn]) if (v?.trim()) candidates.add(v.trim())
  try { for (const a of JSON.parse(row.aliases ?? '[]')) if (a?.trim()) candidates.add(a.trim()) } catch { /* ignore */ }
  for (const c of candidates) {
    if (!keepAlias(c)) continue
    const key = c.toLowerCase()
    if (!claimants.has(key)) claimants.set(key, new Set())
    claimants.get(key).add(row.ref)
  }
}
const ambiguous = new Set([...claimants].filter(([, refs]) => refs.size > 1).map(([k]) => k))
if (ambiguous.size) console.log(`歧义别名剔除 ${ambiguous.size} 个：${[...ambiguous].slice(0, 10).join('、')}${ambiguous.size > 10 ? '…' : ''}`)

const dupByCode = new Map() // datapro code -> [tickers]
let renamed = 0
const upd = db.prepare(`UPDATE entities SET name=?, name_zh=?, aliases=?, metadata=?, updated_at=? WHERE ref=?`)
for (const { row, profile } of plans) {
  const newName = profile.nameEn ?? row.name
  // name_zh 质量护栏（防"归一"反而退化）：
  //  - 剥行情端除权除息前缀（XD京沪高 → 京沪高）
  //  - 新名只剩 ASCII（力拓→Rio Tinto）或等于代码本体（Pilbara→Pls）时保留现有中文名
  //  - 新旧中文名互相包含时取更长的（京沪高 → 保留 京沪高铁）
  let newZh = profile.nameZh?.replace(/^(XD|XR|DR)/i, '') ?? null
  if (newZh && row.name_zh && hasCjk(row.name_zh)) {
    const tickerBase = row.ticker.split('.')[0].toUpperCase()
    if (!hasCjk(newZh) || newZh.toUpperCase() === tickerBase) newZh = row.name_zh
    else if (hasCjk(newZh) && row.name_zh.includes(newZh)) newZh = row.name_zh
  }
  newZh = newZh ?? row.name_zh
  const oldNames = [row.name, row.name_zh].filter((v) => v?.trim())
  const aliases = new Set()
  try { for (const a of JSON.parse(row.aliases ?? '[]')) aliases.add(a.trim()) } catch { /* ignore */ }
  for (const v of oldNames) aliases.add(v.trim())
  // 规则应用：长度/垃圾 → 跨实体歧义/撞 ticker（自身新名豁免——它就是规范名本身）
  const finalAliases = [...aliases].filter((a) => {
    if (!a || a === newName || a === newZh) return false
    if (!keepAlias(a)) return false
    if (ambiguous.has(a.toLowerCase())) return false // 规则 2
    if (allTickers.has(a.toUpperCase())) return false // 规则 3
    return true
  })
  let metadata = {}
  try { metadata = JSON.parse(row.metadata ?? '{}') } catch { /* ignore */ }
  metadata.datapro = {
    code: profile.dataproCode ?? null,
    exchange: profile.exchange ?? null,
    currency: profile.currency ?? null,
    industry: profile.industry ?? null,
    listDate: profile.listDate ?? null,
  }
  // L3 行业双口径统一：datapro profile 写入点即做「industry 先填充」
  // ——metadata.industry（Yahoo GICS）缺失且同花顺有 → 回填并标 industrySource='datapro-fill'；
  // 只填充不覆盖（已有 Yahoo 值不动），两者皆缺保持空态。
  applyIndustryFirstFill(metadata)
  if (profile.dataproCode) {
    const key = profile.dataproCode.toUpperCase()
    if (!dupByCode.has(key)) dupByCode.set(key, [])
    dupByCode.get(key).push(row.ticker)
  }
  const changed = newName !== row.name || newZh !== row.name_zh
  if (changed) {
    renamed++
    console.log(`  ${row.ticker}: name "${row.name ?? '—'}" → "${newName ?? '—'}"；name_zh "${row.name_zh ?? '—'}" → "${newZh ?? '—'}"`)
  }
  if (yes) upd.run(newName ?? null, newZh ?? null, JSON.stringify(finalAliases), JSON.stringify(metadata), now, row.ref)
}

const dups = [...dupByCode].filter(([, tickers]) => tickers.length > 1)
if (dups.length) {
  console.log(`\n⚠ 疑似重复实体（同一 datapro 代码多个 ticker，需人工合并，本脚本不动）：`)
  for (const [code, tickers] of dups) console.log(`  ${code}: ${tickers.join(' / ')}`)
}

console.log(`\n解析 ${plans.length}/${rows.length}，改名 ${renamed}，未解析 ${unresolved.length}`)
if (unresolved.length) console.log(`未解析：${unresolved.slice(0, 20).join('；')}${unresolved.length > 20 ? '…' : ''}`)
console.log(yes ? '已写入' : 'dry-run（加 --yes 执行）')
