// 模拟盘账本新鲜度审计的机检（治本 ④）。
//
// 为什么需要它：的 cron 被僵尸 running 行挡死后，portfolio tick 一次都没跑
// 模拟盘 asOf 停在 10-06 三天，而 /api/health 全绿、页面照常渲染——「账本过期」此前
// **没有任何可机检判据**。本测试钉住审计的四个边界（都在本事故与其反面用例上取过值）：
//   ① 盘中正常态**不误报**：轴里有今天（指数源盘中就给当日 bar）而引擎按 S4 闸不推进，
//      未入账交易日 =1 是每天的常态 ⇒ 阈值 2 才判 stale（这条是防误报的负控）；
// ② 引擎停摆（**本事故的真实形态**）**必报**：轴与账本一起冻结在停摆日（管线停了
//      轴也不长——ensureBenchmarkBars 只在 tick 里跑）⇒ 账本落后日历 2 个交易日。
//      ⚠ 这条是「只看轴上未入账日数」会**漏掉**的形态（真库快照实测 unprocessed=0），
//      所以判据里必须有 ledgerAgeWeekdays；
// ③ 行情源停摆**必报**：轴自身冻结（轴龄 ≥4 交易日）⇒ staleAxis
//      的 Yahoo 429 即此类）；
//   ④ CN 长假**不误报**：轴与账本都停在 09-30、今天是 10-09 国庆长假后首个交易日——
//      CN 权威休市表把 10-01/02/05/06/07 扣掉后账本龄/轴龄只剩 1 个交易日（不扣就是 6 ⇒ 误报）。
// 另断言 reportPortfolioFreshness 的告警面（stale 才 notify，ok 不打扰）。
//
// 隔离：:memory: 合成库（自建 pf_benchmark_bars / pf_equity_snapshots 两张表），
// 零生产库、零网络、零写盘。now 固定注入（15:00 AEDT）——判据确定性。
//
// 运行：node scripts/test-portfolio-freshness.mjs
import { DatabaseSync } from 'node:sqlite'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

const { auditPortfolioFreshness, reportPortfolioFreshness, accountIdsOf, PF_BENCHMARK_SOURCES } =
  await import('../server/modules/present/portfolio.mjs')
const { LIMITS } = await import('../server/shared/limits.mjs')
const TH = { ledger: LIMITS.portfolio.staleLedgerDays, axis: LIMITS.portfolio.staleAxisWeekdays }

// （周五）15:00 悉尼 = 12:00 香港/上海 —— 三市场本地日同为
const NOW = new Date('2026-10-09T15:00:00+11:00')

function freshDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE pf_benchmark_bars (
    index_id TEXT NOT NULL, bar_date TEXT NOT NULL, open REAL, close REAL,
    source TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (index_id, bar_date))`)
  db.exec(`CREATE TABLE pf_equity_snapshots (
    account_id TEXT NOT NULL, bar_date TEXT NOT NULL, equity REAL NOT NULL, cash REAL,
    positions_value REAL, public INTEGER NOT NULL DEFAULT 0, note TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY (account_id, bar_date))`)
  return db
}
const seedAxis = (db, market, dates) => {
  const ins = db.prepare(`INSERT INTO pf_benchmark_bars (index_id, bar_date, open, close, source, fetched_at) VALUES (?, ?, 100, 101, 'test', 0)`)
  for (const d of dates) ins.run(PF_BENCHMARK_SOURCES[market].indexId, d)
}
const seedLedger = (db, market, date) => {
  const ins = db.prepare(`INSERT INTO pf_equity_snapshots (account_id, bar_date, equity, cash, positions_value, public, note, created_at) VALUES (?, ?, 100000, 100000, 0, 0, NULL, '2026-10-09T00:00:00Z')`)
  for (const a of accountIdsOf(market)) ins.run(a, date)
}
const marketOf = (audit, m) => audit.markets.find((x) => x.market === m)

// ── ① 盘中正常态：轴有今天、账本停昨天 ⇒ 1 个未入账交易日 = 正常，不报 ──────────
console.log(`\n① 盘中正常态不误报（阈值：未入账 ≥${TH.ledger} 日 / 轴龄 ≥${TH.axis} 交易日）`)
{
  const db = freshDb()
  seedAxis(db, 'HK', ['2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09'])
  seedLedger(db, 'HK', '2026-10-08')
  const a = auditPortfolioFreshness(db, { now: NOW })
  const hk = marketOf(a, 'HK')
  check('HK 未入账交易日 = 1（今日 bar 盘中已在轴里）', hk.unprocessedSessions === 1, JSON.stringify(hk))
  check('HK 账本龄 = 0（当日未收盘不算落后）', hk.ledgerAgeWeekdays === 0, JSON.stringify(hk))
  check('★ level=ok（阈值 2 才判 stale —— 防每天盘中误报）', a.level === 'ok', JSON.stringify(a.staleMarkets))
  check('空账本市场（CN/AX 无行）如实标 empty 且不参与判定', marketOf(a, 'CN').empty === true && marketOf(a, 'AX').staleLedger === false)
  db.close()
}

// ── ② 引擎停摆：两种形态 —— (a) 轴在长、账本没动；(b) 轴与账本一起冻住 ────────
console.log('\n② 记账引擎停摆必报（(a) 轴在长 / (b) 轴与账本一起冻 = 2026-10-06 事故真形态）')
{
  const db = freshDb()
  seedAxis(db, 'HK', ['2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09'])
  seedLedger(db, 'HK', '2026-10-06')
  const a = auditPortfolioFreshness(db, { now: NOW })
  const hk = marketOf(a, 'HK')
  check('(a) HK 未入账交易日 = 3（10-07/08/09）', hk.unprocessedSessions === 3, JSON.stringify(hk))
  check('★ (a) staleLedger=true 且整体 level=stale', hk.staleLedger === true && a.level === 'stale', JSON.stringify(a.staleMarkets))
  check('staleMarkets 列出 HK', a.staleMarkets.includes('HK'), JSON.stringify(a.staleMarkets))

  // 告警面：stale ⇒ notify 一次，文案固定（节流键稳定 = 不会按数字分键刷屏）
  const sent = []
  await reportPortfolioFreshness(db, { now: NOW, notify: (scope, err, ctx) => sent.push({ scope, msg: String(err?.message ?? err), ctx }) })
  check('★ stale ⇒ 发一次告警（scope=portfolio 账本过期）', sent.length === 1 && sent[0].scope === 'portfolio 账本过期', JSON.stringify(sent.map((s) => s.scope)))
  check('告警文案固定、明细走 context（含市场与两个计数）',
    !/\d{4}-\d{2}-\d{2}/.test(sent[0].msg) && sent[0].ctx?.markets?.[0]?.market === 'HK' && sent[0].ctx.markets[0].unprocessedSessions === 3,
    JSON.stringify(sent[0]))
  db.close()

  // (b) 本事故的真形态：cron 停摆 ⇒ ensureBenchmarkBars 也不跑 ⇒ 轴与账本**同步冻结**。
  //     此时 unprocessedSessions 恒 0（只看它就会漏报），靠账本龄（对日历）才抓得到。
  const db2 = freshDb()
  seedAxis(db2, 'HK', ['2026-10-05', '2026-10-06'])
  seedLedger(db2, 'HK', '2026-10-06')
  const b = auditPortfolioFreshness(db2, { now: NOW })
  const hk2 = marketOf(b, 'HK')
  check('(b) 轴上未入账日数 = 0（轴没长，这条判据失效）', hk2.unprocessedSessions === 0, JSON.stringify(hk2))
  check('(b) 账本龄 = 2 个交易日（10-07/10-08 都没入账）', hk2.ledgerAgeWeekdays === 2, JSON.stringify(hk2))
  check('★ (b) 仍然 staleLedger=true —— 「轴与账本一起冻」不会漏报', hk2.staleLedger === true && b.level === 'stale', JSON.stringify({ hk2, level: b.level }))
  db2.close()
}

// ── ③ 行情源停摆：轴自身冻结（未入账 0，但轴龄超阈）──────────────────────────
console.log('\n③ 行情源停摆必报（= 2026-10-06 的 Yahoo 429：轴不涨、账本不动）')
{
  const db = freshDb()
  seedAxis(db, 'HK', ['2026-09-29', '2026-09-30', '2026-10-01'])
  seedLedger(db, 'HK', '2026-10-01')
  const a = auditPortfolioFreshness(db, { now: NOW })
  const hk = marketOf(a, 'HK')
  check('未入账交易日 = 0（两者同步冻结 ⇒ 该判据抓不到）', hk.unprocessedSessions === 0, JSON.stringify(hk))
  check('轴龄 = 5 个工作日（10-02/05/06/07/08）', hk.axisAgeWeekdays === 5, JSON.stringify(hk))
  check('★ staleAxis=true 且 level=stale（这条专抓行情源）', hk.staleAxis === true && a.level === 'stale', JSON.stringify(hk))
  db.close()
}

// ── ④ CN 长假不误报（权威休市表把国庆扣掉）──────────────────────────────────
console.log('\n④ CN 长假不误报（国庆 10-01/02/05/06/07 休市）')
{
  const db = freshDb()
  seedAxis(db, 'CN', ['2026-09-29', '2026-09-30'])
  seedLedger(db, 'CN', '2026-09-30')
  const a = auditPortfolioFreshness(db, { now: NOW })
  const cn = marketOf(a, 'CN')
  check('轴龄按休市表折算 = 1（只剩 10-08 一个交易日；不折算会是 6）', cn.axisAgeWeekdays === 1, JSON.stringify(cn))
  check('★ 账本龄同样按休市表折算 = 1（新判据在长假里也不误报）', cn.ledgerAgeWeekdays === 1 && cn.staleLedger === false, JSON.stringify(cn))
  check('★ level=ok（长假不被误判成引擎/行情源故障）', a.level === 'ok', JSON.stringify(a.staleMarkets))
  db.close()
}

// ── ⑤ 告警只在 stale 时发（ok 不打扰）──────────────────────────────────────
console.log('\n⑤ 告警节流面：ok 不发')
{
  const db = freshDb()
  seedAxis(db, 'HK', ['2026-10-08', '2026-10-09'])
  seedLedger(db, 'HK', '2026-10-09')
  const sent = []
  const a = await reportPortfolioFreshness(db, { now: NOW, notify: () => sent.push(1) })
  check('level=ok 时 notify 零调用', a.level === 'ok' && sent.length === 0)
  check('审计**不抛**：缺表库也返回结构完整的结果', (() => {
    const bare = new DatabaseSync(':memory:')
    try {
      const r = auditPortfolioFreshness(bare)
      return r.level === 'ok' && r.markets.length === 3 && r.markets.every((m) => m.error)
    } catch { return false } finally { bare.close() }
  })())
  db.close()
}

console.log(failures ? `\nFAIL ❌  ${failures} 条断言未过` : '\nPASS ✅  全部断言通过')
process.exit(failures ? 1 : 0)
