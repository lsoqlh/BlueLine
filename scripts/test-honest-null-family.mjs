// ci-exempt: 需 DB：读 server/blueline.sqlite（readOnly）取真实「诚实空态」样本；库缺失时按设计 db=null ⇒ 样本断言段整体不执行（登记 = 空跑）
// 「空值冒充 0」同族修复回归（诚实类一并修完再推）。
//
// 同族谱系（Number(null) === 0 且 Number.isFinite(0) 为真 → 哨兵永不触发）：
// ① stock-fundamentals.numOrNull（已修）② 「0 冒充缺失」（已修）
//   ③ prompts 价格校准块 num（已修，见 test-forecast-calibration-annotation）
//   ④ v2-api num()（已修，见 test-v2-api 的「省略 limit」组）
//   ⑤ prompts earningsTrendsPrompt fmt()    —— null → 「低 0」
//   ⑥ prompts earningsTrendsPrompt fmtPct() —— null → 「预期同比 +0.0%」且 if(g) 判真照常注入
//   ⑦ industry-templates mapUbprDataToFactors val() + 两处算术 —— null → 0% / **-100% 假增长率**
//   ⑧ company-action-context numOr() —— null → Math.max(min,0) 得 min 而非 fb（窗口 90 天→1 天）
// 本测试锁死 ⑤⑥⑦⑧ 四处（纯函数、零网络、零写库；⑦ 用合成 record，不碰真库）。
// 用法：node scripts/test-honest-null-family.mjs
import assert from 'node:assert/strict'

const { earningsTrendsPrompt } = await import('../server/modules/predict/prompts.mjs')
const { mapUbprDataToFactors, mapXbrlDataToFactors, mapFdicDataToFactors } = await import('../server/modules/process/industry-templates.mjs')
const { detectCompanyActionContext } = await import('../server/modules/process/company-action-context.mjs')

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
const line = (items) => earningsTrendsPrompt(items, '2026-09-11').split('\n').find((l) => l.startsWith('- ')) ?? '（整块不注入）'

console.log('── ⑤⑥ earningsTrendsPrompt：缺字段不得渲染成 0 ──')
check('⑤ estimateLow/High 为 null → 渲染「低 — / 高 —」（修复前：「低 0 / 高 0」）', () => {
  const l = line([{ period: '+1y', date: '2027-06-30', estimateAvg: 0.59, estimateLow: null, estimateHigh: null, analysts: 14, growth: 1.4 }])
  assert.ok(l.includes('低 —') && l.includes('高 —'), l)
  assert.ok(!l.includes('低 0') && !l.includes('高 0'), l)
})
check('⑥ growth 为 null → 整节不注入（修复前：「预期同比 +0.0%」）', () => {
  const l = line([{ period: '+1y', date: '2027-06-30', estimateAvg: 0.59, estimateLow: 0.41, estimateHigh: 0.83, analysts: 14, growth: null }])
  assert.ok(!l.includes('预期同比'), l)
})
check('⑥ growth 为 undefined/空串 → 同样不注入', () => {
  for (const g of [undefined, '']) {
    const l = line([{ period: '+1y', date: '2027-06-30', estimateAvg: 0.59, estimateLow: 0.41, estimateHigh: 0.83, analysts: 14, growth: g }])
    assert.ok(!l.includes('预期同比'), `${JSON.stringify(g)} → ${l}`)
  }
})
check('真 0 不得被吞：growth=0 → 照常注入「预期同比 +0.0%」；estimateLow=0 → 「低 0」', () => {
  const l = line([{ period: '+1y', date: '2027-06-30', estimateAvg: 0.59, estimateLow: 0, estimateHigh: 0.83, analysts: 14, growth: 0 }])
  assert.ok(l.includes('预期同比 +0.0%'), l)
  assert.ok(l.includes('低 0'), l)
})
check('全字段在场：数字一个不少（回归对照）', () => {
  const l = line([{ period: '+1y', date: '2027-06-30', estimateAvg: 0.59, estimateLow: 0.41, estimateHigh: 0.83, analysts: 14, growth: 1.4 }])
  assert.ok(l.includes('低 0.41') && l.includes('高 0.83') && l.includes('预期同比 +140.0%'), l)
})

console.log('── ⑦ mapUbprDataToFactors：缺字段 → missing，且算术先判输入在场 ──')
const U_ok = { quarter: '2026Q2', netInterestMarginPct: 2.5, depositsCurrent: 2500000, depositsYoyAgo: 2400000, netLoansAndLeases: 1300000, totalDeposits: 2500000 }
const cell = (rec, k) => mapUbprDataToFactors(rec, '2026-09-11').ratios[k]
check('⑦ 净息差 null → status=missing（修复前：valuePct 0 / status ok）', () => {
  const r = cell({ ...U_ok, netInterestMarginPct: null }, 'netInterestMargin')
  assert.equal(r.status, 'missing')
  assert.equal(r.valuePct, undefined)
})
check('⑦ 存款期末 null → 存款增速 missing（修复前：算术出 **-100%** 假增长率）', () => {
  const r = cell({ ...U_ok, depositsCurrent: null }, 'depositGrowthYoy')
  assert.equal(r.status, 'missing')
  assert.equal(r.valuePct, undefined)
})
check('⑦ 贷款 null → 贷存比 missing（修复前：0%）', () => {
  const r = cell({ ...U_ok, netLoansAndLeases: null }, 'loanToDepositRatio')
  assert.equal(r.status, 'missing')
  assert.equal(r.valuePct, undefined)
})
check('⑦ 真 0 不得被吞：净息差 0 → 0%；存款同比恰 0 增长 → 0%', () => {
  assert.equal(cell({ ...U_ok, netInterestMarginPct: 0 }, 'netInterestMargin').valuePct, 0)
  assert.equal(cell({ ...U_ok, depositsCurrent: 2400000 }, 'depositGrowthYoy').valuePct, 0)
})
check('⑦ 全字段在场：数值与修复前逐字相同（回归对照）', () => {
  const f = mapUbprDataToFactors(U_ok, '2026-09-11')
  assert.equal(f.ratios.netInterestMargin.valuePct, 2.5)
  assert.equal(f.ratios.depositGrowthYoy.valuePct, 4.17)
  assert.equal(f.ratios.loanToDepositRatio.valuePct, 52)
})
check('⑦ 同契约的另两份实现（XBRL/FDIC）缺字段同样 missing（既有守卫不破）', () => {
  const x = mapXbrlDataToFactors({ quarter: '2026Q2', depositsCurrent: null, depositsYoyAgo: 100, netLoansAndLeases: null, totalDeposits: 100 }, '2026-09-11')
  assert.equal(x.ratios.depositGrowthYoy.status, 'missing')
  assert.equal(x.ratios.loanToDepositRatio.status, 'missing')
  const d = mapFdicDataToFactors({ quarter: '2026Q2', depositGrowthYoyPct: null, loansToDepositPct: null }, '2026-09-11')
  assert.equal(d.ratios.depositGrowthYoy.status, 'missing')
  assert.equal(d.ratios.loanToDepositRatio.status, 'missing')
})

console.log('── ⑧ detectCompanyActionContext.numOr：null → 缺省值而非 min ──')
// 零 IO 断言：用一个最小假 db（本函数只读 DB——不传真 db 也能测参数分支吗？不能，故用真库副本只读）
// 这里只测「参数归一」的可见产物 windowDays（真库只读打开；无写入）
{
  const { DatabaseSync } = await import('node:sqlite')
  const fs = await import('node:fs')
  const dbPath = new URL('../server/blueline.sqlite', import.meta.url).pathname
  const db = fs.existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : null
  if (!db) {
    console.log('  skip（无本地库）⑧ 需要真库只读打开')
  } else {
    check('⑧ {days: null} → 窗口 90 天（修复前：1 天）；{days: 0} 显式 → 钳到 1 天', () => {
      const a = detectCompanyActionContext(db, '0857.HK', { today: '2026-09-11', days: null })
      assert.equal(a.windowDays, 90, `got ${a.windowDays}`)
      const b = detectCompanyActionContext(db, '0857.HK', { today: '2026-09-11', days: 0 })
      assert.equal(b.windowDays, 1)
      const c = detectCompanyActionContext(db, '0857.HK', { today: '2026-09-11', days: 30 })
      assert.equal(c.windowDays, 30)
    })
    check('⑧ {lookaheadDays: null} → 30 天（修复前：0 = 不前瞻）', () => {
      const a = detectCompanyActionContext(db, '0857.HK', { today: '2026-09-11', lookaheadDays: null })
      assert.equal(a.lookaheadDays, 30, `got ${a.lookaheadDays}`)
      const b = detectCompanyActionContext(db, '0857.HK', { today: '2026-09-11', lookaheadDays: 0 })
      assert.equal(b.lookaheadDays, 0, '显式 0（不前瞻）必须保留')
    })
    db.close()
  }
}

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过（诚实类同族修复 ⑤⑥⑦⑧）')
