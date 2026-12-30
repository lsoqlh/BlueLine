#!/usr/bin/env node
// 公司级唯一：给 entities 加 canonical_ref 标记。
// 用 name/aliases 精确相等（normalizeEntity 同源）自动聚出重复组——同一公司的多上市
// 代码（BYD 的 1211.HK/BYDDY/BYDFF）共享名称/别名，聚为一组，canonical_ref 统一指向
// 该组主 ref。不自动合并实体行（ref 是 PK+FK，只写 canonical_ref 标记）。
//
// 主 ref 选取（确定性）：featured 白名单 > 交易所后缀（.HK/.AX/.SH…，排除 BRK.A 单字母
// 股本类）> tracked > 有名称 > 链接数多 > ref 短/字典序。
//
// 用法：
//   node scripts/backfill-canonical-ref.mjs           # dry-run 预览分组
//   node scripts/backfill-canonical-ref.mjs --yes     # 执行
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeEntity, isShortEntityKey, COMMODITY_ENTITY_TERMS } from '../server/modules/process/ticker-entities.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const yes = process.argv.includes('--yes')

// 与 server/shared/state-store.mjs 同款 .env 加载（不覆盖已有环境变量）
const envPath = join(__dirname, '../server/.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

// 幂等 ALTER（权威版在 server/shared/db/access.mjs 的 ensureSchemaExtras；脚本直连 DB 不走 openDb，
// 故此处自保一份，两者同构幂等）
{
  const cols = db.prepare(`PRAGMA table_info(entities)`).all().map((c) => c.name)
  if (!cols.includes('canonical_ref')) db.exec(`ALTER TABLE entities ADD COLUMN canonical_ref TEXT`)
}

const parseAliases = (raw) => { try { const a = JSON.parse(raw ?? '[]'); return Array.isArray(a) ? a : [] } catch { return [] } }

// ── 1. 读公司实体 + 链接计数 ──────────────────────────────────────────────
// 排除商品实体（SPOT-*）：少数 SPOT-GA/GE/W 早期误建成 type='company'，共用一个
// "SPOT" 垃圾别名，会按「别名精确相等」被错误聚成一组。商品实体由 COMMODITY_ENTITY_TERMS
// 键识别，一律不参与公司级唯一分组。
const COMMODITY_REFS = new Set(Object.keys(COMMODITY_ENTITY_TERMS))
const ents = db.prepare(`SELECT ref, ticker, name, name_zh, aliases, featured, tracked, canonical_ref FROM entities WHERE type='company'`).all()
  .filter((e) => !COMMODITY_REFS.has(e.ticker || e.ref))
const linkCounts = new Map(
  db.prepare(`SELECT entity_ref, COUNT(*) c FROM event_entities GROUP BY entity_ref`).all().map((r) => [r.entity_ref, r.c])
)
const byRef = new Map(ents.map((e) => [e.ticker || e.ref, e]))

// ── 2. 精确相等聚组：normalizeEntity(name/name_zh/alias) 相同的实体归一组 ──
const keyToRefs = new Map()
for (const e of ents) {
  const ref = e.ticker || e.ref
  if (!ref) continue
  const aliases = parseAliases(e.aliases)
  for (const n of [e.name, e.name_zh, ...aliases]) {
    if (typeof n !== 'string' || !n.trim()) continue
    const key = normalizeEntity(n)
    if (!key || isShortEntityKey(key)) continue
    const arr = keyToRefs.get(key) ?? []
    if (!arr.includes(ref)) arr.push(ref)
    keyToRefs.set(key, arr)
  }
}

// union-find（共享任一 key 的实体连通）
const parent = new Map(ents.map((e) => [(e.ticker || e.ref), e.ticker || e.ref]).filter(([r]) => r))
const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n } return r }
const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb) }
for (const refs of keyToRefs.values()) for (let i = 1; i < refs.length; i++) union(refs[0], refs[i])

const groups = new Map()
for (const ref of parent.keys()) {
  const root = find(ref)
  const g = groups.get(root) ?? []
  g.push(ref)
  groups.set(root, g)
}

// ── 3. 选主 ref ───────────────────────────────────────────────────────────
// 带点后缀（交易所 .HK/.AX/.L/.T 或股本类 .A/.B）优先于裸 ADR：同一公司若既有裸美股 ADR
// 又有本土上市代码（BYD 的 1211.HK vs BYDDY/BYDDF、丰田 7203.T vs TM），本土代码才是主 ref。
const hasExchange = (r) => /\./.test(r)
function pickPrimary(refs) {
  const score = (r) => {
    const e = byRef.get(r)
    let s = 0
    if (e?.featured) s += 10000
    if (hasExchange(r)) s += 1000
    if (e?.tracked) s += 100
    if ((e?.name && e.name.trim()) || (e?.name_zh && e.name_zh.trim())) s += 10
    s += Math.min(linkCounts.get(r) ?? 0, 999)
    return s
  }
  return [...refs].sort((a, b) => {
    const d = score(b) - score(a)
    if (d) return d
    if (a.length !== b.length) return a.length - b.length
    return a < b ? -1 : a > b ? 1 : 0
  })[0]
}

// ── 4. 计算变更（幂等：只写变化行） ───────────────────────────────────────
const assignments = [] // { ref, canonical }
const dupGroups = []
let singletons = 0
for (const refs of groups.values()) {
  if (refs.length < 2) {
    singletons++
    // 单例若残留旧 canonical_ref（历史分组被拆散）→ 归 NULL
    const cur = byRef.get(refs[0])?.canonical_ref
    if (cur) assignments.push({ ref: refs[0], canonical: null })
    continue
  }
  const primary = pickPrimary(refs)
  dupGroups.push({ primary, refs: [...refs].sort() })
  for (const ref of refs) {
    const cur = byRef.get(ref)?.canonical_ref
    if (cur !== primary) assignments.push({ ref, canonical: primary })
  }
}

// ── 5. 输出 ───────────────────────────────────────────────────────────────
console.log(`公司实体 ${ents.length} 个，重复组 ${dupGroups.length} 个，单例 ${singletons} 个`)
for (const g of dupGroups) {
  console.log(`\n组（主 ref=${g.primary}）:`)
  for (const ref of g.refs) {
    const e = byRef.get(ref)
    const mark = ref === g.primary ? ' ← primary' : ''
    console.log(`  ${ref}  name="${e?.name ?? ''}" name_zh="${e?.name_zh ?? ''}" aliases=${e?.aliases ?? '[]'} links=${linkCounts.get(ref) ?? 0}${mark}`)
  }
}

if (yes && assignments.length) {
  db.exec('BEGIN;')
  try {
    const upd = db.prepare(`UPDATE entities SET canonical_ref=? WHERE ref=?`)
    for (const a of assignments) upd.run(a.canonical, a.ref)
    db.exec('COMMIT;')
  } catch (err) {
    db.exec('ROLLBACK;')
    throw err
  }
}
console.log(`\n${yes ? '已写入' : 'dry-run（未写入，加 --yes 执行）'}：${assignments.length} 行 canonical_ref 待更新`)
