// 并购动机信号单测（ma-signals.mjs，阶段 1 零 LLM）
// 纯函数部分直接构造 payload 验证信号生成/阈值边界/缺要素空态；
// 候选池部分用内存 SQLite 最小表构造验证（node:sqlite，零依赖）。
// 用法：node scripts/test-ma-signals.mjs
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  scoreBuyerCapability, scoreCycleTiming, scoreForcedSale, scoreTargetAttractiveness,
  computeMaSignals, buyerAbilityOf, contractingOf,
} from '../server/modules/predict/ma-signals.mjs'

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n    ${e.message}`)
  }
}

// 深合并 payload 构造器：默认要素 + over 覆盖（general/industry 整段替换，与 buildPayload 语义近似）
const P = (over) => {
  const base = {
    ticker: 'T.AX', builtAt: '2026-09-04T00:00:00.000Z',
    general: {
      cashRunway: { status: 'fcf-positive', totalCash: 1e9, fcf: 1e8, note: '自由现金流为正：无烧钱压力（具备分红/回购/并购能力）' },
      financialHealth: { verdict: 'strong', score: 80, status: 'ok' },
    },
    industry: { commodityPricePercentile: { status: 'ok', commodityRef: 'SPOT-CU', seriesName: 'Copper', latestDate: '2026-07', latestValue: 9000, windowMonths: 120, percentile10y: 20 } },
  }
  return { ...base, ...(over ?? {}) }
}

console.log('── ① 买家能力（capability）──')
check('fcf-positive + 财务健康 strong → strong（2 依据）', () => {
  const s = scoreBuyerCapability(P())
  assert.equal(s.kind, 'capability'); assert.equal(s.strength, 'strong'); assert.equal(s.evidence.length, 2)
})
check('仅 fcf-positive（健康 ok）→ moderate', () => {
  const s = scoreBuyerCapability(P({ general: { cashRunway: { status: 'fcf-positive' }, financialHealth: { verdict: 'ok', score: 60 } } }))
  assert.equal(s.strength, 'moderate'); assert.equal(s.evidence.length, 1)
})
// 修订（盲测修订）判据分层：不再是「fcf-positive 或健康 strong」二选一
// 而是——现金流能力（fcf-positive）/ 现金储备能力（burn+band ok）/ 其余不出。旧断言「仅健康
// strong（burn）→ moderate」对应的是**合并口径**（健康 strong 单独成 capability → 前端渲染
// 「现金流强」，即 SVL/康方 矛盾文案的根因），故按新口径改写并补回归断言。
check('burn + 跑道充足（band ok）+ 健康 strong → kind=reserves（现金储备能力，非现金流能力）', () => {
  const s = scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'ok', runwayMonths: 100 }, financialHealth: { verdict: 'strong', score: 72 } } }))
  assert.equal(s.kind, 'reserves'); assert.equal(s.strength, 'strong'); assert.equal(s.evidence.length, 2)
  assert.match(s.evidence[0].title, /自由现金流为负/, `reserves 依据须写明现金流为负：${s.evidence[0].title}`)
})
check('P1-1 回归：SVL/康方 型（自由现金流为负 + 健康 strong）不再出 kind=capability', () => {
  // SVL.AX 实库值（快照）：fcf −460 万、跑道 105.4 月、band ok、健康 100 strong
  const svl = scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'ok', runwayMonths: 105.4, fcf: -4609810 }, financialHealth: { verdict: 'strong', score: 100 } } }))
  assert.equal(svl.kind, 'reserves')
  assert.notEqual(svl.kind, 'capability')
  assert.ok(!svl.evidence.some((e) => /自由现金流为正/.test(e.title)), '不得出现「自由现金流为正」文案')
  // 康方 9926.HK：fcf −12.5 亿、跑道 87.9 月、band ok、健康 92
  const ako = scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'ok', runwayMonths: 87.9, fcf: -1250892160 }, financialHealth: { verdict: 'strong', score: 92 } } }))
  assert.equal(ako.kind, 'reserves')
})
check('burn + 跑道吃紧（warning/critical）→ 不出能力信号（与 forced-sale 侧自相矛盾）', () => {
  assert.equal(scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'critical', runwayMonths: 10 }, financialHealth: { verdict: 'strong', score: 90 } } })), null)
  assert.equal(scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'warning', runwayMonths: 30 }, financialHealth: { verdict: 'strong', score: 80 } } })), null)
})
check('现金数据缺失（insufficient-data）→ 不出能力信号（缺数据不猜）', () => {
  assert.equal(scoreBuyerCapability(P({ general: { cashRunway: { status: 'insufficient-data', missing: ['freeCashflow'] }, financialHealth: { verdict: 'strong', score: 94 } } })), null)
})
check('不扩容（回归）：burn+band ok 但健康非 strong → null（资格集合与旧口径一致，只改分层）', () => {
  // 通威 600438.SS 实库值：跑道 36.7 月 / band ok / 健康 stretched(43) —— 旧口径 null，新口径必须仍为 null
  assert.equal(scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'ok', runwayMonths: 36.7 }, financialHealth: { verdict: 'stretched', score: 43 } } })), null)
})
check('无能力证据 → null（缺要素空态）', () => {
  assert.equal(scoreBuyerCapability(null), null)
  assert.equal(scoreBuyerCapability(P({ general: { cashRunway: { status: 'burn', band: 'critical', runwayMonths: 10 }, financialHealth: { verdict: 'weak', score: 20 } } })), null)
})

console.log('── ② 时机窗口（timing）──')
check('分位 20（<30）→ strong', () => {
  const s = scoreCycleTiming({ status: 'ok', percentile10y: 20 })
  assert.equal(s.strength, 'strong')
})
check('阈值边界 29.9 → strong / 30 → moderate', () => {
  assert.equal(scoreCycleTiming({ status: 'ok', percentile10y: 29.9 }).strength, 'strong')
  assert.equal(scoreCycleTiming({ status: 'ok', percentile10y: 30 }).strength, 'moderate')
})
check('阈值边界 49.9 → moderate / 50 → weak', () => {
  assert.equal(scoreCycleTiming({ status: 'ok', percentile10y: 49.9 }).strength, 'moderate')
  assert.equal(scoreCycleTiming({ status: 'ok', percentile10y: 50 }).strength, 'weak')
})
check('高位 70 → weak（窗口一般）', () => {
  const s = scoreCycleTiming({ status: 'ok', percentile10y: 70 })
  assert.equal(s.strength, 'weak')
  assert.match(s.evidence[0].title, /70%/)
})
check('status no-monthly-data / 分位缺失 / null → null（诚实空态）', () => {
  assert.equal(scoreCycleTiming({ status: 'no-monthly-data' }), null)
  assert.equal(scoreCycleTiming({ status: 'ok', percentile10y: null }), null)
  assert.equal(scoreCycleTiming(null), null)
})

console.log('── ③ 被迫出售（asTarget·forced-sale）──')
check('burn + band critical → strong', () => {
  assert.equal(scoreForcedSale({ status: 'burn', band: 'critical', runwayMonths: 17.2 }).strength, 'strong')
})
check('burn + band warning → moderate', () => {
  assert.equal(scoreForcedSale({ status: 'burn', band: 'warning', runwayMonths: 30 }).strength, 'moderate')
})
check('burn + band ok（跑道充足）→ null（无压力）', () => {
  assert.equal(scoreForcedSale({ status: 'burn', band: 'ok', runwayMonths: 141.5 }), null)
})
check('fcf-positive / null → null', () => {
  assert.equal(scoreForcedSale({ status: 'fcf-positive' }), null)
  assert.equal(scoreForcedSale(null), null)
})

console.log('── ④ 标的吸引力（asTarget·attractive-asset）──')
check('分位 20 → strong / 49.9 → moderate / 50 → null（≥50 不算便宜）', () => {
  assert.equal(scoreTargetAttractiveness({ status: 'ok', percentile10y: 20 }).strength, 'strong')
  assert.equal(scoreTargetAttractiveness({ status: 'ok', percentile10y: 49.9 }).strength, 'moderate')
  assert.equal(scoreTargetAttractiveness({ status: 'ok', percentile10y: 50 }), null)
})
check('status no-monthly-data → null', () => {
  assert.equal(scoreTargetAttractiveness({ status: 'no-monthly-data' }), null)
})

console.log('── ⑤ 候选池（内存 SQLite 最小表）──')
function memoryDb(seed) {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE entities (ticker TEXT PRIMARY KEY, type TEXT, name TEXT, name_zh TEXT, metadata TEXT);
    CREATE TABLE entity_relations (from_ref TEXT, to_ref TEXT, kind TEXT, commodity_ref TEXT, note TEXT, evidence_url TEXT, confidence TEXT, PRIMARY KEY (from_ref, to_ref, kind));
    CREATE TABLE company_factors (ticker TEXT PRIMARY KEY, payload TEXT, fetched_at INTEGER);
    CREATE TABLE company_fundamentals (ticker TEXT PRIMARY KEY, payload TEXT, fetched_at INTEGER);
  `)
  for (const s of seed.entities ?? []) db.prepare(`INSERT INTO entities VALUES (?,?,?,?,?)`).run(...s)
  for (const s of seed.relations ?? []) db.prepare(`INSERT INTO entity_relations VALUES (?,?,?,?,?,?,?)`).run(...s)
  for (const s of seed.factors ?? []) db.prepare(`INSERT INTO company_factors VALUES (?,?,?)`).run(s[0], JSON.stringify(s[1]), Date.now())
  // B-6：company_fundamentals（financial.revenueGrowth/earningsGrowth）——收缩闸输入
  for (const s of seed.fundamentals ?? []) db.prepare(`INSERT INTO company_fundamentals VALUES (?,?,?)`).run(s[0], JSON.stringify(s[1]), Date.now())
  return db
}

{
  const db = memoryDb({
    entities: [
      ['TEST.AX', 'company', 'Test Miner', '测试矿业', '{}'],
      ['OTHER.AX', 'company', 'Other Miner', '邻家矿业', '{}'],
      ['POOR.AX', 'company', 'Poor Miner', '小矿', '{}'],
    ],
    relations: [
      ['SPOT-CU', 'TEST.AX', 'output', null, '铜矿', 'https://example.com/test', 'high'],
      ['SPOT-CU', 'OTHER.AX', 'output', null, '铜矿', 'https://example.com/other', 'high'],
      ['SPOT-CU', 'POOR.AX', 'output', null, '铜矿', null, 'medium'],
    ],
    factors: [
      ['TEST.AX', P({ general: { cashRunway: { status: 'burn', band: 'critical', runwayMonths: 17.2 }, financialHealth: { verdict: 'weak', score: 20 } } })],
      ['OTHER.AX', P({ general: { cashRunway: { status: 'fcf-positive' }, financialHealth: { verdict: 'ok', score: 55 } } })],
      ['POOR.AX', P({ general: { cashRunway: { status: 'burn', band: 'critical', runwayMonths: 8 }, financialHealth: { verdict: 'weak', score: 15 } } })],
    ],
  })
  const out = computeMaSignals(db, 'TEST.AX')
  check('池 = 同商品链 output 共边公司（排除自身，2 家 → moderate）', () => {
    assert.deepEqual(out.asBuyer.pool.map((m) => m.ticker), ['OTHER.AX', 'POOR.AX'].sort())
    const ps = out.asBuyer.signals.find((s) => s.kind === 'pool')
    assert.equal(ps.strength, 'moderate')
    assert.equal(ps.evidence[0].url, 'https://example.com/other') // 带边 evidence_url
  })
  check('asTarget·pool-buyers = 候选池中能力者（OTHER 有现金，1/2 → moderate）', () => {
    const ps = out.asTarget.signals.find((s) => s.kind === 'pool-buyers')
    assert.equal(ps.strength, 'moderate')
    assert.deepEqual(out.asTarget.pool.map((m) => m.ticker), ['OTHER.AX'])
  })
  check('asTarget·forced-sale：TEST burn critical → strong + pressured=true', () => {
    assert.equal(out.asTarget.pressured, true)
    assert.equal(out.asTarget.signals.find((s) => s.kind === 'forced-sale').strength, 'strong')
  })
  check('能力成员标注（capable/hasCash/healthy/factorsOk）', () => {
    const other = out.asBuyer.pool.find((m) => m.ticker === 'OTHER.AX')
    assert.equal(other.capable, true); assert.equal(other.hasCash, true); assert.equal(other.healthy, false); assert.equal(other.factorsOk, true)
  })
}

{
  // SOLO 无同商品链共边公司 → 池为空（规则 ③「相邻公司」无 → 无 pool 信号，诚实空态）
  const db = memoryDb({ entities: [['SOLO.AX', 'company', 'Solo Miner', '孤矿', '{}']], relations: [['SPOT-LI', 'SOLO.AX', 'output', null, '锂', null, 'medium']], factors: [] })
  const out = computeMaSignals(db, 'SOLO.AX')
  check('同商品链无相邻公司 → 无 pool 信号（诚实空态）', () => {
    assert.equal(out.asBuyer.pool.length, 0)
    assert.ok(!out.asBuyer.signals.some((s) => s.kind === 'pool'))
    assert.ok(!out.asTarget.signals.some((s) => s.kind === 'pool-buyers'))
  })
  // 池 >0 但成员零能力数据 → pool-buyers weak 诚实标注「暂无能力买家」
  const db2 = memoryDb({ entities: [['SOLO.AX', 'company', 'Solo Miner', '孤矿', '{}'], ['FRIEND.AX', 'company', 'Friend Miner', '友矿', '{}']], relations: [['SPOT-LI', 'SOLO.AX', 'output', null, '锂', null, 'medium'], ['SPOT-LI', 'FRIEND.AX', 'output', null, '锂', null, 'medium']], factors: [] })
  const out2 = computeMaSignals(db2, 'SOLO.AX')
  check('池 1 家（无池成员能力数据）→ pool weak + pool-buyers weak 诚实标注', () => {
    assert.equal(out2.asBuyer.signals.find((s) => s.kind === 'pool').strength, 'weak')
    const ps = out2.asTarget.signals.find((s) => s.kind === 'pool-buyers')
    assert.equal(ps.strength, 'weak')
    assert.match(ps.evidence[0].title, /暂无能力买家/)
  })
  check('无要素票 → asBuyer 只有 pool 信号（capability/timing 缺要素空态）', () => {
    assert.ok(!out.asBuyer.signals.some((s) => s.kind === 'capability'))
    assert.ok(!out.asBuyer.signals.some((s) => s.kind === 'timing'))
    assert.equal(out.maHistory.status, 'missing')
  })
}

{
  const db = memoryDb({
    entities: [['ACH.AX', 'company', 'Acquirer', '收购方', '{}']],
    relations: [['SPOT-AU', 'ACH.AX', 'output', null, '金', null, 'high']],
    factors: [['ACH.AX', P({ industry: { maHistory: { status: 'ok', asOf: '2026-09-04T00:00:00Z', windowDays: 90, note: 'GDELT 近 90 天并购/收购相关报道 6 条', items: [1, 2, 3, 4, 5, 6].map((i) => ({ title: `并购报道 ${i}`, url: `https://example.com/${i}`, seendate: `2026090${i}T000000Z` })) } } })]],
  })
  const out = computeMaSignals(db, 'ACH.AX')
  check('maHistory ok → 佐证列带 top5 条目 + 日期解析', () => {
    assert.equal(out.maHistory.status, 'ok')
    assert.equal(out.maHistory.items.length, 5)
    assert.equal(out.maHistory.items[0].date, '2026-09-01')
    assert.equal(out.maHistory.items[0].url, 'https://example.com/1')
  })
}

{
  const db = memoryDb({
    entities: [['ERR.AX', 'company', 'Failed', '失败', '{}']],
    relations: [],
    factors: [['ERR.AX', P({ industry: { maHistory: { status: 'error', asOf: '2026-09-04T00:00:00Z', error: 'fetch failed' } } })]],
  })
  const out = computeMaSignals(db, 'ERR.AX')
  check('maHistory error → 只标注「检索未完成」非「无数据」', () => {
    assert.equal(out.maHistory.status, 'error')
    assert.match(out.maHistory.note, /检索未完成/)
    assert.equal(out.maHistory.items.length, 0)
  })
}

// ── B-2③（R2 盲测修订）：候选池剔除本公司同名双上市（A/H 孪生）───────────
// 实锤：0857.HK 页点句「与中国石油同商品链」，而 601857.SS 就是它自己的 A 股。
console.log('── ⑤b B-2：候选池自身/同名双上市剔除 ──')
{
  const db = memoryDb({
    entities: [
      ['PETRO.HK', 'company', 'PETROCHINA', '中国石油', '[]'],
      ['PETRO.SS', 'company', 'PETROCHINA CO', '中国石油', '[]'], // 同名双上市（同一公司 A 股）
      ['OTHER.HK', 'company', 'Other Oil', '其他石油', '[]'],
    ],
    relations: [
      ['SPOT-OIL', 'PETRO.HK', 'output', null, '油价', 'https://example.com/a', 'high'],
      ['SPOT-OIL', 'PETRO.SS', 'output', null, '油价', 'https://example.com/b', 'high'],
      ['SPOT-OIL', 'OTHER.HK', 'output', null, '油价', 'https://example.com/c', 'high'],
    ],
    factors: [],
  })
  const out = computeMaSignals(db, 'PETRO.HK')
  check('B-2③：池内剔除同名双上市（PETRO.SS 不得出现在任何一侧池）', () => {
    const buyer = out.asBuyer.pool.map((m) => m.ticker)
    assert.ok(!buyer.includes('PETRO.SS'), `asBuyer 池含自身 A 股：${buyer.join(',')}`)
    assert.deepEqual(buyer, ['OTHER.HK'])
    assert.ok(!out.asTarget.pool.some((m) => m.ticker === 'PETRO.SS'))
  })
  check('B-2③：点句不再出现本公司自己的名字（未剔除时会写「与中国石油同商品链」）', () => {
    const poolSig = out.asBuyer.signals.find((s) => s.kind === 'pool')
    assert.ok(poolSig, '应仍有 pool 信号（OTHER.HK）')
    for (const e of poolSig.evidence) assert.ok(!/中国石油|PETRO\.SS/.test(String(e.title)), `点句含本公司：${e.title}`)
  })
  check('B-2③ 回归：无关同业不被误剔（OTHER.HK 保留）', () => {
    assert.ok(out.asBuyer.pool.some((m) => m.ticker === 'OTHER.HK'))
  })
}

// ── B-6（R2 盲测修订）：收缩期公司不出「现金流强，具备收购能力」──────────
// 实锤：华熙生物 688363.SS（FCF +3.55 亿被判「现金流强」，同页净利 −30.82%、营收连跌四年）。
console.log('── ⑤c B-6：财务收缩闸（现金符号 ≠ 收购能力）──')
{
  const contracting = { revenueGrowth: -0.216, earningsGrowth: -0.286 } // 688363.SS 实库值
  check('B-6 判据：营收负增长 且 盈利 ≤ −20% → 收缩', () => {
    assert.equal(contractingOf(contracting), true)
    assert.equal(contractingOf({ revenueGrowth: 0.05, earningsGrowth: -0.28 }), false, '营收正增长不算双降（非收缩）')
    assert.equal(contractingOf({ revenueGrowth: -0.05, earningsGrowth: -0.28 }), true, '营收小幅下降 + 盈利显著下降 = 收缩')
    assert.equal(contractingOf({ revenueGrowth: -0.2, earningsGrowth: -0.05 }), false, '盈利降幅不足不算显著收缩')
    assert.equal(contractingOf(null), false, '缺数据不猜（不因缺数据删既有信号）')
    assert.equal(contractingOf({ revenueGrowth: null, earningsGrowth: -0.3 }), false)
  })
  check('B-6：fcf-positive + 收缩 → 不出能力信号（abilityOf 与 scoreBuyerCapability 同源）', () => {
    const g = { cashRunway: { status: 'fcf-positive', fcf: 355255584, note: '自由现金流为正' }, financialHealth: { verdict: 'strong', score: 94 } }
    assert.equal(buyerAbilityOf(g, contracting), null)
    assert.equal(scoreBuyerCapability({ general: g }, contracting), null)
    assert.equal(scoreBuyerCapability({ general: g }, { revenueGrowth: 0.05, earningsGrowth: 0.1 })?.kind, 'capability')
    assert.equal(scoreBuyerCapability({ general: g })?.kind, 'capability', '缺省 quality（旧调用口径）行为不变')
  })
  const db = memoryDb({
    entities: [['BLOOM.SS', 'company', 'BLOOMAGE', '华熙测试', '[]']],
    relations: [],
    factors: [['BLOOM.SS', P({ general: { cashRunway: { status: 'fcf-positive', fcf: 355255584, note: '自由现金流为正' }, financialHealth: { verdict: 'strong', score: 94 } } })]],
    fundamentals: [['BLOOM.SS', { financial: contracting }]],
  })
  const out = computeMaSignals(db, 'BLOOM.SS')
  check('B-6 集成：华熙型（fcf-positive + 双降）→ 前端不再收到「现金流强，具备收购能力」', () => {
    assert.equal(out.asBuyer.able, false)
    assert.ok(!out.asBuyer.signals.some((s) => s.kind === 'capability'), '不得出 capability 信号')
    assert.equal(out.source.signals.capability.gate, 'earnings-contraction')
  })
  const db2 = memoryDb({
    entities: [['OK.SS', 'company', 'OK Corp', '正常公司', '[]']],
    relations: [],
    factors: [['OK.SS', P({ general: { cashRunway: { status: 'fcf-positive', fcf: 1000, note: '自由现金流为正' } } })]],
    fundamentals: [['OK.SS', { financial: { revenueGrowth: 0.05, earningsGrowth: 0.12 } }]],
  })
  const out2 = computeMaSignals(db2, 'OK.SS')
  check('B-6 回归：非收缩公司能力信号不受影响', () => {
    assert.equal(out2.asBuyer.able, true)
    assert.equal(out2.source.signals.capability.gate, undefined)
  })
}

console.log(failures ? `\n✗ ${failures} 项失败` : '\n✓ 全部通过')
process.exit(failures ? 1 : 0)
