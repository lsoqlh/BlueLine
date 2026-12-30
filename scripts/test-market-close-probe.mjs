// ci-exempt: 需 DB：读 server/blueline.sqlite（readOnly）复盘真实收盘探测状态行；库缺失时按设计打印「跳过」并跳过该段 ⇒ 登记 = 空跑
// R5-1 回归：收盘探测的「市场 ↔ ticker 后缀」映射。
//
// 背景（R2/R4 实锤，运行环境查库确认）：20:00 北京，stock_market 的
// kind='history' 最新 bar —— 0883.HK/0857.HK = 09-10，而 601318.SS/000001.SZ/601728.SS
// = 09-09（A 股日线恒比港股晚一天；601318 当天除净 0.98 CNY，页面因此显示除息前收盘价）。
//
// 根因：probeEodCloseBars 用 `.${m.suffix}` 过滤 ticker，而 m.suffix 是**市场键**
// （closeTimes 的键 CN/HK/AX）。港股/ASX 的键与站内后缀同名（.HK/.AX）所以一直正常，
// CN 键却对应 .SS（上交所）/.SZ（深交所）——全库 0 只 ticker 以 .CN 结尾，299 只
// tracked A 股从未进入收盘探测：当日 bar 只能等次日 ~04:05 的 runMarketSyncDaily。
//
// 本测试锁死修复口径：
//   A. tickersInMarket：市场键 → 后缀集（CN = ss+sz），旧实现（`.CN`）在此必失败；
//   B. 全覆盖不变式：每个 tracked 核心市场 ticker 必须至少被一个 closeTimes 市场键覆盖
//      （真库存在时按其 ticker 集合断言——旧实现下 299 只 A 股全部落空）；
//   C. probeDueMarkets：CN 的收盘判定与窗口长度（16×30min = 收盘+8h，23:00 北京止）。
// 零网络、零写库（真库只读打开）。
// 用法：node scripts/test-market-close-probe.mjs
import assert from 'node:assert/strict'

// limits/state-store 在模块加载时读 env → 必须先设再动态 import（同
// test-market-close-semantics.mjs 惯例；market-cache 的节假日后台刷新据此短路）。
process.env.EODHD_LIVE_HOLIDAYS = process.env.EODHD_LIVE_HOLIDAYS || '0'

const { LIMITS } = await import('../server/shared/limits.mjs')
const { probeDueMarkets, tickersInMarket, nonTradingDayOf } = await import('../server/pipeline.mjs')
const { sessionForMarketKey, isMarketClosedOn } = await import('../server/modules/collect/market-cache.mjs')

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
async function checkAsync(name, fn) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n    ${e.message}`)
  }
}

const SAMPLE = ['601318.SS', '000001.SZ', '601728.SS', '0883.HK', '0857.HK', 'BHP.AX', 'PLS.AX', 'AAPL']

console.log('── A. 市场键 → ticker 后缀（旧实现 CN 命中 0 只：`.CN`）──')
check('CN = .SS + .SZ（上交所 + 深交所）', () => {
  assert.deepEqual(tickersInMarket(SAMPLE, 'CN'), ['601318.SS', '000001.SZ', '601728.SS'])
})
check('HK = .HK；AX = .AX（键与后缀同名，回归不破）', () => {
  assert.deepEqual(tickersInMarket(SAMPLE, 'HK'), ['0883.HK', '0857.HK'])
  assert.deepEqual(tickersInMarket(SAMPLE, 'AX'), ['BHP.AX', 'PLS.AX'])
})
check('小写键容错（cn/hk 小写输入）', () => {
  assert.equal(tickersInMarket(SAMPLE, 'cn').length, 3)
  assert.equal(tickersInMarket(SAMPLE, 'hk').length, 2)
})
check('未知市场键 → 空（不误纳：美股裸代码等）', () => {
  assert.deepEqual(tickersInMarket(SAMPLE, 'US'), [])
  assert.deepEqual(tickersInMarket(SAMPLE, ''), [])
  assert.deepEqual(tickersInMarket(SAMPLE, null), [])
})
check('无后缀/脏输入不炸', () => {
  assert.deepEqual(tickersInMarket(['AAPL', '', null, undefined], 'CN'), [])
  assert.deepEqual(tickersInMarket(null, 'CN'), [])
})
check('CN 不得匹配港股/美股（后缀是完整段，不是子串）', () => {
  const out = tickersInMarket(['600519.SS', '000001.SZ', '0700.HK', 'AAPL', 'BHP.AX', '360.SS'], 'CN')
  assert.deepEqual(out, ['600519.SS', '000001.SZ', '360.SS'])
})

console.log('── B. 全覆盖不变式：每个 closeTimes 市场键都必须能匹配到后缀 ──')
check('每个市场键的 ticker 后缀集非空且互不重叠', () => {
  const keys = Object.keys(LIMITS.marketSync.eodCloseProbe.closeTimes)
  const seen = new Map()
  for (const k of keys) {
    // 用一个「每个市场各来一只」的样本来探测该键的后缀集
    const hit = tickersInMarket(['600519.SS', '000001.SZ', '0700.HK', 'BHP.AX'], k)
    assert.ok(hit.length > 0, `市场键 ${k} 匹配不到任何后缀（探测将恒空转）`)
    for (const t of hit) {
      assert.ok(!seen.has(t), `${t} 同时被 ${seen.get(t)} 与 ${k} 覆盖（重复探测/双写）`)
      seen.set(t, k)
    }
  }
  assert.equal(seen.size, 4)
})

check('真库（存在时）：全部 tracked 核心市场 ticker 都被某个市场键覆盖', async () => {
  const { existsSync } = await import('node:fs')
  const { DatabaseSync } = await import('node:sqlite')
  const dbPath = new URL('../server/blueline.sqlite', import.meta.url)
  if (!existsSync(dbPath)) return console.log('    （跳过：本地无 blueline.sqlite）')
  let tickers = []
  try {
    const db = new DatabaseSync(dbPath.pathname, { readOnly: true })
    tickers = db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`).all().map((r) => r.ticker)
    db.close()
  } catch (err) {
    return console.log(`    （跳过：库打不开 ${err.message}）`)
  }
  assert.ok(tickers.length > 0, 'tracked 清单为空——断言失效，需人工确认库')
  const keys = Object.keys(LIMITS.marketSync.eodCloseProbe.closeTimes)
  const covered = new Set(keys.flatMap((k) => tickersInMarket(tickers, k)))
  const uncovered = tickers.filter((t) => !covered.has(t))
  assert.deepEqual(uncovered, [], `以下 tracked ticker 不被任何收盘探测市场覆盖（当日 bar 只能等次日日刷）：${uncovered.slice(0, 12).join(' ')}${uncovered.length > 12 ? ` … 共 ${uncovered.length}` : ''}`)
})

console.log('── C. 收盘探测窗口（probeDueMarkets；CN 16×30min = 收盘+8h）──')
const at = (iso) => new Date(iso)
const dueKeys = (iso) => probeDueMarkets(at(iso)).map((m) => m.suffix)
const CN_DAY_0930 = (iso) => probeDueMarkets(at(iso)).find((m) => m.suffix === 'CN')?.day

check('配置：CN closeTimes 15:00 北京 + maxProbes 16（其余市场走默认 12）', () => {
  const ct = LIMITS.marketSync.eodCloseProbe.closeTimes
  assert.equal(ct.CN.closeHour, 15)
  assert.equal(ct.CN.closeMinute, 0)
  assert.equal(ct.CN.maxProbes, 16)
  assert.equal(ct.HK.maxProbes, undefined)
  assert.equal(LIMITS.marketSync.eodCloseProbe.maxProbesPerWindow, 12)
})

check('CN 收盘前（14:00 北京）不探测', () => {
  assert.ok(!dueKeys('2026-09-10T06:00:00Z').includes('CN'))
})
check('CN 收盘后（15:30 北京）探测，day = 北京本地日', () => {
  assert.ok(dueKeys('2026-09-10T07:30:00Z').includes('CN'))
  assert.equal(CN_DAY_0930('2026-09-10T07:30:00Z'), '2026-09-10')
})
check('CN 20:00 北京（R5-1 观测时刻）在窗内', () => {
  assert.ok(dueKeys('2026-09-10T12:00:00Z').includes('CN'))
})
check('CN 22:30 北京仍在窗内（旧预算 12 此刻已关窗 → 晚发布的当日 bar 探不到）', () => {
  assert.ok(dueKeys('2026-09-10T14:30:00Z').includes('CN'))
  // 同时验证 HK 的 12 次预算在 22:30 已关窗（22:10 截止）——两市场差异是有意的
  assert.ok(!dueKeys('2026-09-10T14:30:00Z').includes('HK'))
})
check('CN 23:30 北京 → 窗口关闭（不无限探测）', () => {
  assert.ok(!dueKeys('2026-09-10T15:30:00Z').includes('CN'))
})
check('AX 窗口按悉尼本地时间（16:10 + 6h → 22:10 悉尼止）', () => {
  assert.ok(dueKeys('2026-09-10T12:00:00Z').includes('AX')) // 22:00 悉尼
  assert.ok(!dueKeys('2026-09-10T12:20:00Z').includes('AX')) // 22:20 悉尼
})
check('跨日：北京 09-11 00:30 仍是 09-10 的窗口（day 不变、不误记新日）', () => {
  assert.ok(!dueKeys('2026-09-10T16:30:00Z').includes('CN')) // 00:30 北京（窗口已关，且不是新交易日）
})

console.log('── D. 收盘判定与会话表同源（S4 闸 / 懒补 / 探测三方一致）──')
check('CN 会话：Asia/Shanghai + 收盘 15:00（closeMin=900，与 isMarketClosedOn 同源）', () => {
  const s = sessionForMarketKey('CN')
  assert.equal(s.iana, 'Asia/Shanghai')
  assert.equal(s.closeMin, 15 * 60)
})
check('CN 收盘前 14:00 → 未确认收盘；收盘后 15:30 → 已确认（北京）', () => {
  assert.equal(isMarketClosedOn('CN', '2026-09-10', at('2026-09-10T06:00:00Z')), false)
  assert.equal(isMarketClosedOn('CN', '2026-09-10', at('2026-09-10T07:30:00Z')), true)
})

console.log('── E. 非交易日闸（2026-09-11 R4 余项：周末/节假日不发探测）──')
check('闸拦的正是旧空跑那批：周六 20:00 北京 probeDueMarkets 说 CN/HK/AX 全 due（窗口逻辑不动）', () => {
  const now = at('2026-09-12T12:00:00Z') // 周六 20:00 北京 = 22:00 悉尼
  assert.equal(probeDueMarkets(now).find((m) => m.suffix === 'CN')?.day, '2026-09-12')
})
await checkAsync('周末（市场 IANA 本地日）：CN/HK 周六、AX 周日 → weekend', async () => {
  assert.equal(await nonTradingDayOf('CN', at('2026-09-12T08:00:00Z')), 'weekend') // 周六 16:00 北京
  assert.equal(await nonTradingDayOf('HK', at('2026-09-13T04:00:00Z')), 'weekend') // 周日 12:00 北京
  assert.equal(await nonTradingDayOf('AX', at('2026-09-13T06:00:00Z')), 'weekend') // 周日 16:00 悉尼
})
await checkAsync('交易日窗口不误杀：周四 20:00 北京 → null（照常探测）', async () => {
  assert.equal(await nonTradingDayOf('CN', at('2026-09-10T12:00:00Z')), null)
  assert.equal(await nonTradingDayOf('HK', at('2026-09-10T12:00:00Z')), null)
  assert.equal(await nonTradingDayOf('AX', at('2026-09-10T12:00:00Z')), null)
})
await checkAsync('fail-open：市场键未知（无会话表）→ null（照常探测，绝不因缺数据漏补 bar）', async () => {
  assert.equal(await nonTradingDayOf('US', at('2026-09-12T08:00:00Z')), null) // 未知市场即使周六也放行
  assert.equal(await nonTradingDayOf('', at('2026-09-12T08:00:00Z')), null)
  assert.equal(await nonTradingDayOf(null, at('2026-09-12T08:00:00Z')), null)
})
await checkAsync('fail-open：EODHD_LIVE_HOLIDAYS=0（本测试环境）→ EODHD 日历那一路放行、不查日历', async () => {
  // 测试文件顶部把 EODHD_LIVE_HOLIDAYS 置 0 → 日历闸关；不置 0 时下面这行会真去 EODHD 取日历。
  assert.equal(LIMITS.marketSync.eodLive.holidaysEnabled, false)
  assert.equal(await nonTradingDayOf('HK', at('2026-10-01T06:00:00Z')), null) // 日历关 → HK 放行（HK 无本地表）
  assert.equal(await nonTradingDayOf('AX', at('2026-10-01T06:00:00Z')), null)
})
// 背景：CN 补了权威休市表（沪深北年度公告）→ 国庆不再是 fail-open 空跑。
// 本条即「旧断言 null」被有意改写的锚点（原因：本地表命中），CN 的归属判据见
// scripts/test-cn-market-holidays.mjs。
await checkAsync('CN 休市表命中：10-01 国庆 → holiday:cn-table（本地表那一路，与 EODHD 日历无关）', async () => {
  assert.equal(await nonTradingDayOf('CN', at('2026-10-01T06:00:00Z')), 'holiday:cn-table')
  assert.equal(await nonTradingDayOf('CN', at('2026-09-25T06:00:00Z')), 'holiday:cn-table') // 中秋
})
check('闸门是「探测入口」而非窗口函数：非交易日 due 仍为 true、由 probeEodCloseBars 在用前过滤', () => {
  // 两层正交的回归锚：未来若有人把闸塞回 probeDueMarkets，本断言会红。
  const dueSat = probeDueMarkets(at('2026-09-12T12:00:00Z')).map((m) => m.suffix)
  assert.deepEqual(dueSat.sort(), ['AX', 'CN', 'HK'])
  // 同一时刻三分支闸都命中（周末），但窗口函数照旧报 due——旧口径的空跑来源即此。
})

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
