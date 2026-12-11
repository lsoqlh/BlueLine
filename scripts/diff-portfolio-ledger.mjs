// 虚拟盘账本逐笔 diff（最小有效仓位闸配套工具）。
//
// 用途：两个库（或同库两次重放产物）的 pf_trades / pf_equity_snapshots 按主键对齐，输出
// 语义（与 scripts/replay-virtual-portfolio.mjs 的 ledgerDigest 同口径）：
//   · 挥发字段剔除（created_at/updated_at/entry_time/exit_time/fetched_at）——wall-clock 戳不参与决策；
//   · 差异分四类：仅 before 有（变更后消失的行）/ 仅 after 有（新增行）/ 同 trade_id 字段变化 / 快照变化；
//   · **只读**（node:sqlite readOnly）——零写库、零网络、零 LLM。
// 用法：
//   node scripts/diff-portfolio-ledger.mjs <before.sqlite> <after.sqlite>
//   sqlite3 "file:server/blueline.sqlite?mode=ro" "VACUUM INTO '/tmp/pf-base.sqlite'"
//   cp /tmp/pf-base.sqlite /tmp/pf-before.sqlite
// PORTFOLIO_MIN_SLEEVE_FRACTION=0 node scripts/replay-virtual-portfolio.mjs --db=/tmp/pf-before.sqlite --yes --force --now=:00:00+08:00
//   cp /tmp/pf-base.sqlite /tmp/pf-after.sqlite
// node scripts/replay-virtual-portfolio.mjs --db=/tmp/pf-after.sqlite --yes --force --now=:00:00+08:00
//   node scripts/diff-portfolio-ledger.mjs /tmp/pf-before.sqlite /tmp/pf-after.sqlite
import { DatabaseSync } from 'node:sqlite'

const [beforePath, afterPath] = process.argv.slice(2)
if (!beforePath || !afterPath) {
  console.error('用法：node scripts/diff-portfolio-ledger.mjs <before.sqlite> <after.sqlite>')
  process.exit(2)
}

// 与 replay-virtual-portfolio.mjs 的 ledgerDigest 同款挥发字段（wall-clock 戳，不参与决策）
const VOLATILE = new Set(['created_at', 'updated_at', 'entry_time', 'exit_time', 'fetched_at'])
const canon = (v) => {
  if (Array.isArray(v)) return v.map(canon)
  if (v && typeof v === 'object') {
    const o = {}
    for (const k of Object.keys(v).sort()) { if (VOLATILE.has(k)) continue; o[k] = canon(v[k]) }
    return o
  }
  return v
}
const read = (path) => {
  const db = new DatabaseSync(path, { readOnly: true })
  const trades = db.prepare('SELECT * FROM pf_trades ORDER BY trade_id').all()
  const snaps = db.prepare('SELECT * FROM pf_equity_snapshots ORDER BY account_id, bar_date').all()
  db.close()
  return { trades, snaps }
}
const shortId = (id) => String(id).slice(0, 8)
const fmt = (r) => `${r.account_id} ${r.ticker} ${r.name ?? ''} status=${r.status} sig=${r.signal_at ?? '-'} `
  + `entry=${r.entry_bar_date ?? '-'} budget=${r.budget ?? '-'} shares=${r.shares ?? '-'} invested=${r.invested ?? '-'} `
  + `exit=${r.exit_bar_date ?? '-'} pnl=${r.pnl ?? '-'} skip=${r.skip_reason ?? '-'}`

const A = read(beforePath)
const B = read(afterPath)
const mapA = new Map(A.trades.map((r) => [r.trade_id, r]))
const mapB = new Map(B.trades.map((r) => [r.trade_id, r]))

console.log(`before=${beforePath}\nafter =${afterPath}`)
console.log(`trades: before=${A.trades.length} after=${B.trades.length}；snapshots: before=${A.snaps.length} after=${B.snaps.length}`)
const onlyA = [...mapA.keys()].filter((k) => !mapB.has(k))
const onlyB = [...mapB.keys()].filter((k) => !mapA.has(k))
console.log(`\n── 只在 before（变更后消失的行，${onlyA.length}）──`)
for (const k of onlyA) console.log(`  - ${shortId(k)} ${fmt(mapA.get(k))}`)
console.log(`\n── 只在 after（变更后新增的行，${onlyB.length}）──`)
for (const k of onlyB) console.log(`  + ${shortId(k)} ${fmt(mapB.get(k))}`)

console.log('\n── 同 trade_id 字段变化 ──')
let changed = 0
for (const k of [...mapA.keys()].filter((k) => mapB.has(k))) {
  const a = mapA.get(k); const b = mapB.get(k)
  const fields = new Set([...Object.keys(a), ...Object.keys(b)])
  const diffs = []
  for (const f of [...fields].sort()) {
    if (VOLATILE.has(f)) continue
    if (JSON.stringify(canon(a[f] ?? null)) !== JSON.stringify(canon(b[f] ?? null))) diffs.push(`${f}: ${a[f] ?? 'null'} → ${b[f] ?? 'null'}`)
  }
  if (diffs.length) { changed += 1; console.log(`  ~ ${shortId(k)} ${b.account_id} ${b.ticker} ${b.name ?? ''}\n      ${diffs.join('\n      ')}`) }
}
console.log(`（字段变化行数：${changed}）`)

// 语义级兜底：同 account|ticker|signal_at 但 trade_id 不同（重放若换了 id 生成口径）
const sigKey = (r) => `${r.account_id}|${r.ticker}|${r.signal_at ?? ''}`
const bySigA = new Map(A.trades.map((r) => [sigKey(r), r]))
const bySigB = new Map(B.trades.map((r) => [sigKey(r), r]))
const sigOnlyA = [...bySigA.keys()].filter((k) => !bySigB.has(k))
const sigOnlyB = [...bySigB.keys()].filter((k) => !bySigA.has(k))
if (sigOnlyA.length || sigOnlyB.length) {
  console.log('\n── 语义（account|ticker|signal_at）独有 ──')
  for (const k of sigOnlyA) console.log(`  - ${fmt(bySigA.get(k))}`)
  for (const k of sigOnlyB) console.log(`  + ${fmt(bySigB.get(k))}`)
}

console.log('\n── 快照 diff ──')
const snapKey = (r) => `${r.account_id}|${r.bar_date}`
const sA = new Map(A.snaps.map((r) => [snapKey(r), r]))
const sB = new Map(B.snaps.map((r) => [snapKey(r), r]))
let snapChanged = 0
for (const k of new Set([...sA.keys(), ...sB.keys()])) {
  const a = sA.get(k); const b = sB.get(k)
  if (!a || !b) { snapChanged += 1; console.log(`  ${a ? '-' : '+'} ${k} equity=${(a ?? b).equity} cash=${(a ?? b).cash} pv=${(a ?? b).positions_value}`); continue }
  if (Number(a.equity) !== Number(b.equity) || Number(a.cash ?? 0) !== Number(b.cash ?? 0)
      || Number(a.positions_value ?? 0) !== Number(b.positions_value ?? 0) || String(a.public) !== String(b.public)) {
    snapChanged += 1
    console.log(`  ~ ${k} equity ${a.equity} → ${b.equity} | cash ${a.cash} → ${b.cash} | pv ${a.positions_value} → ${b.positions_value} | public ${a.public} → ${b.public}`)
  }
}
console.log(`（快照变化行数：${snapChanged}）`)
const total = onlyA.length + onlyB.length + changed + snapChanged
console.log(`\n[diff] 差异合计 ${total} 处${total === 0 ? '（逐笔一致）' : ''}`)
process.exit(0)
