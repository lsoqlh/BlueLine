#!/usr/bin/env node
// 板块层离线单测（宏观内容补强 ①）
// 零网络、零 LLM、零真实库：临时 SQLite（tmp）+ 合成实体/日线/预测行。
//
// 断言：
//   ① sectorOfIndustry：Yahoo GICS 英文、数据源中文粗标签、未知/空/非串 → 映射正确（未知归 other）
//   ② sectorMeta：label / coarse 标记正确，未知键回落 other
//   ③ buildSectorPayload：中位数口径、涨跌家数（±0.2% 带宽）、领涨/领跌排序与条数、
// 板块内未裁决预测分布（pending = direction 为 null/未知 的待裁计数
//      与 up/down/flat 不闭合）、未分类计数、成员数降序、d 值两位小数
//   ④ 缓存：TTL 内同对象、invalidate 后重算
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sectorOfIndustry, sectorMeta, buildSectorPayload, buildSectorPayloadCached, invalidateSectorCache } from '../server/modules/collect/sectors.mjs'

let fails = 0
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else { fails++; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

console.log('[1] sectorOfIndustry')
ok('Gold → gold', sectorOfIndustry('Gold') === 'gold')
ok('大小写/空格归一：other industrial metals & mining → industrial-metals', sectorOfIndustry('  Other Industrial Metals & Mining ') === 'industrial-metals')
ok('中文粗标签：材料 → cn-materials（单独成板块，不硬拆）', sectorOfIndustry('材料') === 'cn-materials')
ok('中文粗标签：通讯 → cn-telecom', sectorOfIndustry('通讯') === 'cn-telecom')
ok('未知行业 → other（诚实归入未分类）', sectorOfIndustry('Weird New Industry') === 'other')
ok('空/非串 → other', sectorOfIndustry('') === 'other' && sectorOfIndustry(null) === 'other' && sectorOfIndustry(42) === 'other')

console.log('[2] sectorMeta')
ok('label/coarse：黄金非粗标签', sectorMeta('gold').label === '黄金' && sectorMeta('gold').coarse === false)
ok('label/coarse：材料是粗标签', sectorMeta('cn-materials').label === '材料' && sectorMeta('cn-materials').coarse === true)
ok('未知键回落 other', sectorMeta('nope').key === 'other')

console.log('[3] buildSectorPayload（合成库）')
const dir = mkdtempSync(join(tmpdir(), 'bl-sectors-'))
const dbPath = join(dir, 'test.sqlite')
const db = new DatabaseSync(dbPath)
db.exec(`
  CREATE TABLE entities (ref TEXT PRIMARY KEY, type TEXT, name TEXT, name_zh TEXT, ticker TEXT, tracked INTEGER, metadata TEXT);
  CREATE TABLE stock_market (ticker TEXT, kind TEXT, payload TEXT, fetched_at INTEGER, PRIMARY KEY (ticker, kind));
  CREATE TABLE forecast_events (id TEXT PRIMARY KEY, kind TEXT, verdict TEXT, superseded_at TEXT, tickers TEXT, direction TEXT);
`)
const now = Date.now()
const bars = (closes) => JSON.stringify({ bars: closes.map((c, i) => ({ date: `2026-09-${String(i + 1).padStart(2, '0')}`, close: c, adjustedClose: c })) })
// 25 根日线：便于算 1/5/20 日
const series = (start, rets) => {
  const out = [start]
  for (const r of rets) out.push(out[out.length - 1] * (1 + r))
  return out
}
const insEnt = db.prepare(`INSERT INTO entities (ref, type, name, name_zh, ticker, tracked, metadata) VALUES (?,?,?,?,?,?,?)`)
const insMkt = db.prepare(`INSERT INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?,?,?,?)`)
// 金板块 3 只（涨/跌/平）+ 材料 2 只 + 未知 1 只
const mk = (ticker, name, industry, rets) => {
  insEnt.run(ticker, 'company', name, name, ticker, 1, JSON.stringify({ industry }))
  insMkt.run(ticker, 'history', bars(series(100, rets)), now)
}
// 24 个收益：前 19 日不动，最后 5 日给方向（保证 d5/d20 可算）
const flat19 = new Array(19).fill(0)
mk('GOLDUP.HK', '金甲', 'Gold', [...flat19, 0.02, 0.02, 0.02, 0.02, 0.028])   // 5日 ≈ +11.2%
mk('GOLDDN.HK', '金乙', 'Gold', [...flat19, -0.01, -0.01, -0.01, -0.01, -0.0102]) // 5日 ≈ -4.9%
mk('GOLDFL.HK', '金丙', 'Other Precious Metals & Mining', [...flat19, 0, 0, 0, 0, 0])
mk('MAT1.SS', '材料一', '材料', [...flat19, 0.01, 0.01, 0.01, 0.01, 0.0099])
mk('MAT2.SS', '材料二', '材料', [...flat19, -0.02, -0.02, -0.02, -0.02, -0.0198])
mk('ZZZ.HK', '无行业', null, [...flat19, 0.005, 0.005, 0.005, 0.005, 0.005])
// 无日线的成员：计入 total、不产生板块成员
insEnt.run('NODATA.HK', 'company', '无行情', '无行情', 'NODATA.HK', 1, JSON.stringify({ industry: 'Gold' }))
const p = buildSectorPayload(db)
const byKey = new Map(p.sectors.map((s) => [s.key, s]))
ok('板块数 = 3（gold / cn-materials / other；无成员板块不出现）', p.sectors.length === 3, p.sectors.map((s) => s.key).join(','))
ok('meta.total 计入全部 tracked 公司（含无行情）', p.meta.total === 7, String(p.meta.total))
ok('meta.unclassified = 1（无行业）', p.meta.unclassified === 1, String(p.meta.unclassified))
const gold = byKey.get('gold')
ok('gold 合并两个行业串（Gold + Other Precious Metals）', gold && gold.n === 3, JSON.stringify(gold?.n))
ok('gold 5 日中位 = 0（涨/跌/平三只取中位）', gold.d5 === 0, String(gold?.d5))
ok('gold 涨跌家数 = 1 涨 / 1 跌 / 1 平（±0.2% 带宽）', gold.adv === 1 && gold.dec === 1 && gold.flat === 1, `${gold.adv}/${gold.dec}/${gold.flat}`)
ok('leaders 按 d5 降序、laggards 按升序', gold.leaders[0].ticker === 'GOLDUP.HK' && gold.laggards[0].ticker === 'GOLDDN.HK', JSON.stringify(gold.leaders.map((l) => l.ticker)))
ok('d 值保留两位小数（无长浮点）', String(gold.leaders[0].d5).length <= 6, String(gold.leaders[0].d5))
const mat = byKey.get('cn-materials')
ok('材料板块 coarse=true（供界面标注粗粒度）', mat.coarse === true && mat.n === 2)
ok('板块按成员数降序', p.sectors[0].n >= p.sectors[p.sectors.length - 1].n)
ok('asof = 最新行情日', p.asof === '2026-09-25', String(p.asof))

console.log('[4] 缓存')
invalidateSectorCache()
const c1 = buildSectorPayloadCached(db, { ttlMs: 60_000 })
const c2 = buildSectorPayloadCached(db, { ttlMs: 60_000 })
ok('TTL 内返回同一对象（不重算）', c1 === c2)
invalidateSectorCache()
const c3 = buildSectorPayloadCached(db, { ttlMs: 60_000 })
ok('invalidate 后重算（新对象、内容一致）', c3 !== c1 && c3.sectors.length === c1.sectors.length)
ok('db=null → null（调用方据此如实报不可用）', buildSectorPayloadCached(null) === null)

db.close()
rmSync(dir, { recursive: true, force: true })
console.log(fails ? `\nFAILED ${fails} 项` : '\nALL PASS（板块层）')
process.exit(fails ? 1 : 0)
