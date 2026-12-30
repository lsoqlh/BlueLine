// 「收盘标签」数据层回归：/api/stock/snapshot 的语义字段
// asof / marketState / isFinalClose 与「盘后强覆盖」。
//
// 盲测 5/5 铁证复现的口径：快照缓存里躺着盘中/延迟值（eodLive source='eodhd-live'，
// asof=上游 ISO 时戳）时，前端只按 asof 切日期 → 把盘中价标成「收盘 MM/DD」。
// 修复 = market-cache.mjs 的 decorateSnapshotSemantics（响应边界装饰 + 盘后覆盖），
// 本测试直接打该函数（显式 now 注入，零网络、零真实上游）。
//
// 场景（HK=Asia/Shanghai 为主，另测 AX 时区与美股裸代码）：
//   1. 上午盘中快照 → 价格原样、marketState=open、isFinalClose=false、asof 带 +08:00
//   2. 收盘后本地日线已有当日 bar → 覆盖为该 bar 的 close/change、isFinalClose=true
//   3. 无当日 bar（停牌）→ 保持快照、isFinalClose=false（live 快照）
//   3b. 无当日 bar + 陈旧日线快照 → isFinalClose=true（该 asof 那天仍是已确认收盘）
//   4. 盘前（上一交易日日线快照）→ isFinalClose=true、marketState=premarket
//   5. 午休 → marketState=closed；6. 周末 → closed
//   7. 美股裸代码（无会话表）→ marketState=null、盘后覆盖不生效
//   8. AX 时区（DST 无关的 +10:00 偏移）盘后覆盖生效
//
// 运行：node scripts/test-market-close-semantics.mjs
//
// 网络隔离：EODHD_LIVE_HOLIDAYS=0（limits.on('EODHD_LIVE_HOLIDAYS') → false）使
// market-cache 的节假日后台刷新直接短路，测试全程零上游请求。
// ⚠ 必须在 import market-cache.mjs 之前设置（ESM 静态 import 会先于模块体求值 →
// 用动态 import）。
process.env.EODHD_LIVE_HOLIDAYS = '0'
// 收盘态补当日日线（段）需要 EODHD_KEY 非空才会走到注入的 _fetchBars 桩
// 无 .env 的环境补一个假 key（桩替换真实 fetch，仍零出网）。
process.env.EODHD = 'test-key'
let unexpectedRequests = 0
globalThis.fetch = async () => {
  unexpectedRequests++
  throw new Error('Market tests must remain offline')
}

import { DatabaseSync } from 'node:sqlite'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { existsSync, unlinkSync } from 'node:fs'
// DB access also imports limits. Load it only after disabling calendar requests.
const { openDb, readMarket, writeMarket } = await import('../server/shared/db/access.mjs')

const { decorateSnapshotSemantics, marketStateFor, fiftyTwoWeekRange, needsDailyCloseBackfill, decorateSnapshotWithCloseBackfill } = await import('../server/modules/collect/market-cache.mjs')

const DBPATH = '/tmp/bl-market-close-semantics-test.sqlite'
if (existsSync(DBPATH)) unlinkSync(DBPATH)

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const eq = (a, b, eps = 1e-9) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= eps : a === b)

// 预置 entities（openDb 的 ensureSchemaExtras 在 entities 存在时才建 stock_market，
// 且 stock_market.ticker 外键引用 entities——与 test-history-merge-tx.mjs 同款）
const pre = new DatabaseSync(DBPATH)
pre.exec(`CREATE TABLE IF NOT EXISTS entities (
  ref TEXT PRIMARY KEY, ticker TEXT UNIQUE, name TEXT, name_zh TEXT, metadata TEXT,
  type TEXT NOT NULL DEFAULT 'company', tracked INTEGER NOT NULL DEFAULT 0,
  featured INTEGER NOT NULL DEFAULT 0
)`)
for (const [ref, ticker] of [['cicc-hk', '3908.HK'], ['bhp-ax', 'BHP.AX'], ['halted-hk', '0005.HK'], ['apple-us', 'AAPL'], ['inprog-hk', 'INPROG.HK']]) {
  pre.prepare(`INSERT INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run(ref, ticker, ticker)
}
pre.close()

const db = openDb(DBPATH)
const bar = (date, close, prevClose = null) => ({ date, open: prevClose ?? close, high: close, low: close, close, volume: 1000 })
// 中金 3908.HK：09-04 收 21.90 → 09-07 收 21.46 → 09-08 收 19.86（盲测铁证的票）
writeMarket(db, '3908.HK', 'history', { bars: [bar('2026-09-04', 21.90), bar('2026-09-07', 21.46), bar('2026-09-08', 19.86)] })
// 停牌票 0005.HK：最后一根 09-04
writeMarket(db, '0005.HK', 'history', { bars: [bar('2026-09-03', 9.62), bar('2026-09-04', 9.47)] })
// AX：BHP 09-08 收 62.55 / 前收 62.93（盲测铁证 +0.22% vs -0.60% 的票）
writeMarket(db, 'BHP.AX', 'history', { bars: [bar('2026-09-07', 62.93), bar('2026-09-08', 62.55)] })
// 美股裸代码：日线快照
writeMarket(db, 'AAPL', 'history', { bars: [bar('2026-09-08', 200)] })

const liveSnap = () => ({
  price: 21.28, prevClose: 21.46, changePct: -0.838,
  pe: null, marketCap: null, volume: 39658875, d5: -11.65, d20: -7.37, d60: 1.22,
  asof: '2026-09-08T02:10:00.000Z', realtime: true, source: 'eodhd-live',
})

// ── 1. 上午盘中快照（10:15 北京时间 = 02:15Z）─────────────────────────────
console.log('场景 1：上午盘中 live 快照（HK 09:15 会话内）')
{
  const snap = liveSnap()
  const out = decorateSnapshotSemantics(db, '3908.HK', snap, new Date('2026-09-08T02:15:00Z'))
  check('价格保持盘中值 21.28（未被覆盖）', eq(out.price, 21.28), String(out.price))
  check('marketState=open', out.marketState === 'open', String(out.marketState))
  check('isFinalClose=false', out.isFinalClose === false, String(out.isFinalClose))
  check('asof 归一为市场本地带偏移 ISO', out.asof === '2026-09-08T10:10:00+08:00', String(out.asof))
  check('原对象未被修改（纯读装饰）', snap.asof === '2026-09-08T02:10:00.000Z' && snap.isFinalClose === undefined)
  check('既有字段（d5/volume/pe）保留', out.d5 === -11.65 && out.volume === 39658875 && out.pe === null)
}

// ── 2. 收盘后本地日线已有当日 bar（21:30 北京时间，HK bar 已发布）──────────
console.log('场景 2：收盘后 history 已有当日 bar → 盘后强覆盖')
{
  const out = decorateSnapshotSemantics(db, '3908.HK', liveSnap(), new Date('2026-09-08T13:30:00Z'))
  check('price=当日收盘 19.86', eq(out.price, 19.86), String(out.price))
  check('prevClose=21.46', eq(out.prevClose, 21.46), String(out.prevClose))
  check('changePct=(19.86-21.46)/21.46', eq(out.changePct, ((19.86 - 21.46) / 21.46) * 100, 1e-9), String(out.changePct))
  check('asof=当日日期 2026-09-08', out.asof === '2026-09-08', String(out.asof))
  check('isFinalClose=true', out.isFinalClose === true, String(out.isFinalClose))
  check('marketState=afterhours', out.marketState === 'afterhours', String(out.marketState))
  check('realtime=false / source=daily-close', out.realtime === false && out.source === 'daily-close')
  check('与 /api/stock/history 同源（= 最后一根 bar.close）',
    eq(out.price, readMarket(db, '3908.HK', 'history', null).bars.at(-1).close))
}

// ── 3. 无当日 bar（停牌）：live 快照保持 + false ───────────────────────────
console.log('场景 3：无当日 bar（停牌）+ live 快照 → 保持快照 + false')
{
  const out = decorateSnapshotSemantics(db, '0005.HK',
    { price: 9.47, prevClose: 9.62, changePct: -1.56, asof: '2026-09-08T02:50:00.000Z', realtime: true, source: 'eodhd-live' },
    new Date('2026-09-08T03:00:00Z')) // 11:00 北京时间，会话内
  check('价格保持 9.47', eq(out.price, 9.47), String(out.price))
  check('isFinalClose=false', out.isFinalClose === false, String(out.isFinalClose))
  check('marketState=open', out.marketState === 'open', String(out.marketState))
}
console.log('场景 3b：无当日 bar + 陈旧日线快照（真收盘，非当日）')
{
  const out = decorateSnapshotSemantics(db, '0005.HK',
    { price: 9.47, prevClose: 9.62, changePct: -1.56, asof: '2026-09-04', realtime: false, source: 'eodhd-daily' },
    new Date('2026-09-08T03:00:00Z'))
  check('价格保持 9.47', eq(out.price, 9.47), String(out.price))
  check('isFinalClose=true（asof 那天是已确认收盘）', out.isFinalClose === true, String(out.isFinalClose))
  check('asof 保持日期串（日线快照不动）', out.asof === '2026-09-04', String(out.asof))
}

// ── 4. 盘前：上一交易日日线快照 ──────────────────────────────────────────
console.log('场景 4：盘前（08:30 北京时间）日线快照')
{
  const out = decorateSnapshotSemantics(db, '3908.HK',
    { price: 19.86, prevClose: 21.46, changePct: -7.456, asof: '2026-09-08', realtime: false, source: 'eodhd-daily' },
    new Date('2026-09-09T00:30:00Z'))
  check('价格保持 19.86（无当日 bar，不覆盖）', eq(out.price, 19.86), String(out.price))
  check('isFinalClose=true（09-08 是已确认收盘）', out.isFinalClose === true, String(out.isFinalClose))
  check('marketState=premarket', out.marketState === 'premarket', String(out.marketState))
}

// ── 5/6. 午休 / 周末 ────────────────────────────────────────────────────
console.log('场景 5/6：午休与周末的 marketState')
{
  check('午休（12:30 北京）=closed', marketStateFor('3908.HK', new Date('2026-09-08T04:30:00Z')) === 'closed')
  check('周末（周六 12:00 北京）=closed', marketStateFor('3908.HK', new Date('2026-09-12T04:00:00Z')) === 'closed')
  check('CN 收盘后（15:05 北京）=afterhours', marketStateFor('600519.SS', new Date('2026-09-08T07:05:00Z')) === 'afterhours')
}

// ── 7. 美股裸代码：无会话表 → null，盘后覆盖不生效 ─────────────────────────
console.log('场景 7：美股裸代码（无会话表）')
{
  const out = decorateSnapshotSemantics(db, 'AAPL',
    { price: 200, prevClose: 199, changePct: 0.5, asof: '2026-09-08', realtime: false, source: 'eodhd-daily' },
    new Date('2026-09-08T13:30:00Z'))
  check('marketState=null（诚实未知）', out.marketState === null, String(out.marketState))
  check('isFinalClose=true（日线 bar 与 asof 同日同价）', out.isFinalClose === true, String(out.isFinalClose))
  check('价格未被覆盖', eq(out.price, 200), String(out.price))
}

// ── 8. AX 时区（+10:00）盘后覆盖 ─────────────────────────────────────────
console.log('场景 8：AX（Australia/Sydney）收盘后强覆盖')
{
  const out = decorateSnapshotSemantics(db, 'BHP.AX',
    { price: 62.69, prevClose: 62.55, changePct: 0.22, asof: '2026-09-08T05:10:00.000Z', realtime: true, source: 'eodhd-live' },
    new Date('2026-09-08T06:30:00Z')) // 16:30 悉尼（AEST +10）
  check('price=62.55（当日 AX 收盘）', eq(out.price, 62.55), String(out.price))
  check('changePct=-0.60%（方向纠正）', eq(out.changePct, ((62.55 - 62.93) / 62.93) * 100, 1e-9), String(out.changePct))
  check('isFinalClose=true', out.isFinalClose === true, String(out.isFinalClose))
  check('marketState=afterhours', out.marketState === 'afterhours', String(out.marketState))
}

// ── 10. 进行中蜡烛防御（EODHD /eod 盘中带当日蜡烛被懒写合入 history）──────
console.log('场景 10：history 最后一根是当日进行中蜡烛（盘中）')
{
  writeMarket(db, 'INPROG.HK', 'history', { bars: [bar('2026-09-07', 21.46), bar('2026-09-08', 21.28)] })
  const out = decorateSnapshotSemantics(db, 'INPROG.HK',
    { price: 21.28, prevClose: 21.46, changePct: -0.84, asof: '2026-09-08', realtime: false, source: 'eodhd-daily' },
    new Date('2026-09-08T02:15:00Z')) // 10:15 北京：当日未收盘
  check('盘中不覆盖（closeMin 闸门）', eq(out.price, 21.28), String(out.price))
  check('isFinalClose=false（进行中蜡烛不算收盘）', out.isFinalClose === false, String(out.isFinalClose))
  check('marketState=open', out.marketState === 'open', String(out.marketState))
  // 收盘后探测把同一根 bar 更新为最终值（19.86）→ 覆盖为最终收盘
  writeMarket(db, 'INPROG.HK', 'history', { bars: [bar('2026-09-07', 21.46), bar('2026-09-08', 19.86)] })
  const after = decorateSnapshotSemantics(db, 'INPROG.HK',
    { price: 21.28, prevClose: 21.46, changePct: -0.84, asof: '2026-09-08', realtime: false, source: 'eodhd-daily' },
    new Date('2026-09-08T09:00:00Z')) // 17:00 北京：已收盘
  check('收盘后覆盖为完成 bar 的 19.86', eq(after.price, 19.86) && after.isFinalClose === true, String(after.price))
}

// ── 9. 边界：无快照 / 无历史 / 脏 asof 不抛异常 ───────────────────────────
console.log('场景 9：边界（null 快照 / 无历史 / 脏 asof）')
{
  check('null 快照原样返回', decorateSnapshotSemantics(db, '3908.HK', null, new Date()) === null)
  const noHist = decorateSnapshotSemantics(db, '9999.HK',
    { price: 1.23, asof: 'not-a-date', realtime: true }, new Date('2026-09-08T02:15:00Z'))
  check('脏 asof 不抛异常且 isFinalClose=false', noHist.isFinalClose === false && noHist.asof === 'not-a-date')
  const noAsof = decorateSnapshotSemantics(db, '3908.HK', { price: 1.23 }, new Date('2026-09-08T02:15:00Z'))
  check('缺 asof → isFinalClose=false', noAsof.isFinalClose === false && noAsof.asof === null)
}

// ── 10. 52 周高低（盲测批）：严格 365 日滚动窗口自算 ────────────
// 盲测实锤：Yahoo chart meta range=1y 的窗口起点比严格 365 日窗口晚 1-2 天，1093.HK
// 的 11.63 高值被漏掉、页面显示次高值 11.36。修法 = 本地日线自算覆盖。
console.log('场景 10：52 周高低严格 365 日窗口')
{
  // 合成 365 个自然日内的交易日序列（跳过周末）
  // 最高点刻意放在窗口起点当天（早 1 天就漏），次高放次日——正是 1093.HK 的形态。
  const bars = []
  for (let t = Date.parse('2025-09-09T00:00:00Z'); t <= Date.parse('2026-09-08T00:00:00Z'); t += 86_400_000) {
    const d = new Date(t)
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue
    bars.push({ date: d.toISOString().slice(0, 10), open: 10, high: 10, low: 9.5, close: 10, volume: 1 })
  }
  bars[0].high = 11.63   //
  bars[1].high = 11.36   // （Yahoo 窗口的起点）
  const r = fiftyTwoWeekRange(bars)
  check('起点当天的高点计入（11.63，非次高 11.36）', eq(r?.high, 11.63), JSON.stringify(r))
  check('窗口 = [末端−364 天, 末端]（365 个自然日）', r?.from === '2025-09-09' && r?.to === '2026-09-08', JSON.stringify(r))
  check('低点取窗口内最小 low', eq(r?.low, 9.5), JSON.stringify(r))
  check('覆盖不足（<300 天/60 根）→ null（回退 Yahoo meta）', fiftyTwoWeekRange(bars.slice(-30)) === null)
  check('空/非法输入 → null', fiftyTwoWeekRange([]) === null && fiftyTwoWeekRange(null) === null)
  // 集成：decorateSnapshotSemantics 用自算值覆盖快照上的 Yahoo 值
  db.prepare(`INSERT OR IGNORE INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run('cspc-hk', '1093.HK', '1093.HK')
  writeMarket(db, '1093.HK', 'history', { bars })
  const out = decorateSnapshotSemantics(db, '1093.HK',
    { price: 9.42, fiftyTwoWeekHigh: 11.36, fiftyTwoWeekLow: 9.5, asof: '2026-09-08' },
    new Date('2026-09-09T02:00:00Z'))
  check('decorate 覆盖 Yahoo 的 11.36 → 11.63', eq(out.fiftyTwoWeekHigh, 11.63) && eq(out.fiftyTwoWeekLow, 9.5), JSON.stringify(out.fiftyTwoWeekHigh))
}

// ── 11. 收盘态请求驱动补当日日线（GPT 案）────────────────────────
// 场景：HK 已收盘（17:00 北京）+ 本地 history 只到 09-08 → 装饰 isFinalClose=false；
// 补一次日线（_fetchBars 注入桩）后重新装饰 → 当日收盘 isFinalClose=true。
// 失败 → isFinalClose=false + dailyPending:true；10 分钟冷却内不重复打上游。
console.log('场景 11：收市无当日 bar → 请求驱动补一次日线')
{
  const today = '2026-09-09'
  const now = new Date('2026-09-09T09:00:00Z') // 17:00 北京（HK 16:10 收盘后）
  db.prepare(`INSERT OR IGNORE INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run('tencent-hk', '0700.HK', '0700.HK')
  writeMarket(db, '0700.HK', 'history', { bars: [bar('2026-09-07', 610), bar('2026-09-08', 620)] })
  // 盘中 live 快照（asof=今日 10:00 北京）——收市后 isFinalClose=false（当日无 bar），
  // 正是「市场已收市却标盘中」的待补场景（asof=昨日的陈旧日线快照 isFinalClose 已 true，
  // 不在本闸范围：前端按 asof 显示「收盘 09/08」，诚实不误导）。
  const live = { price: 625, prevClose: 620, changePct: 0.81, asof: '2026-09-09T02:00:00.000Z', realtime: true, source: 'eodhd-live' }

  // 纯函数四态
  const m = { key: 'HK', iana: 'Asia/Shanghai' }
  check('11a needs：收市 + 无当日 bar + 冷却已过 → true',
    needsDailyCloseBackfill({ market: m, bars: [bar('2026-09-08', 620)], now }) === true)
  check('11b needs：已有当日 bar → false',
    needsDailyCloseBackfill({ market: m, bars: [bar('2026-09-08', 620), bar(today, 631)], now }) === false)
  check('11c needs：盘中（未收市）→ false',
    needsDailyCloseBackfill({ market: m, bars: [bar('2026-09-08', 620)], now: new Date('2026-09-09T02:00:00Z') }) === false)
  check('11d needs：10 分钟冷却内 → false',
    needsDailyCloseBackfill({ market: m, bars: [bar('2026-09-08', 620)], now, lastAttemptMs: now.getTime() - 60_000 }) === false)

  // 成功路径：1 次 fetch → 当日收盘
  let calls = 0
  const okStub = async () => { calls++; return { ok: true, bars: [bar(today, 631, 620)] } }
  const out1 = await decorateSnapshotWithCloseBackfill(db, '0700.HK', live, now, { _fetchBars: okStub })
  check('11e 补拉 1 次', calls === 1, `calls=${calls}`)
  check('11f isFinalClose=true + price=当日收盘 631', out1.isFinalClose === true && eq(out1.price, 631), JSON.stringify({ p: out1.price, f: out1.isFinalClose }))
  check('11g asof=当日 + source=daily-close', out1.asof === today && out1.source === 'daily-close', `${out1.asof}/${out1.source}`)
  check('11h 当日 bar 已落 history（与 /api/stock/history 同源）',
    readMarket(db, '0700.HK', 'history', null).bars.at(-1).date === today)

  // 失败路径：另一只票（无当日 bar）→ 补拉失败 → dailyPending
  // （用 0005.HK：不在 market-sync 失败清单里——0011.HK 在，会被冷却闸提前跳过）
  writeMarket(db, '0005.HK', 'history', { bars: [bar('2026-09-08', 100)] })
  let failCalls = 0
  const failStub = async () => { failCalls++; return { ok: false, code: 'NOT_FOUND', error: 'EODHD 无日线数据' } }
  const out2 = await decorateSnapshotWithCloseBackfill(db, '0005.HK',
    { price: 101, prevClose: 100, changePct: 1, asof: '2026-09-09T02:00:00.000Z', realtime: true, source: 'eodhd-live' }, now,
    { _fetchBars: failStub })
  check('11i 补拉失败 1 次 + isFinalClose=false', failCalls === 1 && out2.isFinalClose === false, `calls=${failCalls} fc=${out2.isFinalClose}`)
  check('11j dailyPending=true（诚实标注，不谎报收盘）', out2.dailyPending === true)
  // 冷却：同一只票立刻再请求 → 不再打上游
  const out3 = await decorateSnapshotWithCloseBackfill(db, '0005.HK',
    { price: 101, prevClose: 100, changePct: 1, asof: '2026-09-09T02:00:00.000Z', realtime: true, source: 'eodhd-live' }, now,
    { _fetchBars: failStub })
  check('11k 10 分钟冷却内不重复 fetch', failCalls === 1 && out3.dailyPending === true, `calls=${failCalls}`)
}

// ── 12. A 股（.SS/.SZ）同一条懒补路径（R5-1）─────────────────────
// R2/R4 实锤：A 股当日 bar 迟到导致除息日显示除息前价格。个股页兜底 = 本懒补路径，
// 前提是 .SS/.SZ 后缀能映射到 CN 会话（market-cache 的 SNAPSHOT_MARKET_BY_SUFFIX）。
// 本场景钉死两件事：① 两个 A 股后缀都进 CN 会话（收盘确认 + 补拉）；② 补拉调用形状
// 与实测通过的上游查询一致（from=to=当日，对 601318.SHG/000001.SHE 实查
// 均返回当日 bar）——桩断言参数，防日后改成 from 单边/to 缺失导致 CN 拿不到当日 bar。
console.log('场景 12：A 股（.SS/.SZ）收盘态懒补当日日线')
{
  const today = '2026-09-10'
  const now = new Date('2026-09-10T12:00:00Z') // 20:00 北京（A 股 15:00 收盘后）
  const mCN = { key: 'CN', iana: 'Asia/Shanghai' }
  db.prepare(`INSERT OR IGNORE INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run('pingan-ss', '601318.SS', '601318.SS')
  db.prepare(`INSERT OR IGNORE INTO entities (ref, ticker, name) VALUES (?, ?, ?)`).run('pab-sz', '000001.SZ', '000001.SZ')

  check('12a needs：A 股收市 + 无当日 bar → true（两个后缀同口径）',
    needsDailyCloseBackfill({ market: mCN, bars: [bar('2026-09-09', 56.26)], now }) === true)
  check('12b needs：A 股盘中（14:00 北京）→ false',
    needsDailyCloseBackfill({ market: mCN, bars: [bar('2026-09-09', 56.26)], now: new Date('2026-09-10T06:00:00Z') }) === false)

  // .SS：live 快照（asof=当日盘中）→ 装饰 isFinalClose=false → 补拉 → 当日收盘覆盖
  writeMarket(db, '601318.SS', 'history', { bars: [bar('2026-09-09', 56.26)] })
  let seen = null
  const okSs = async (ticker, opts) => { seen = { ticker, opts }; return { ok: true, bars: [bar(today, 55.52)] } }
  const outSs = await decorateSnapshotWithCloseBackfill(db, '601318.SS',
    { price: 56.26, prevClose: 55.7, changePct: 1.01, asof: '2026-09-10T07:00:00.000Z', realtime: true, source: 'eodhd-live' }, now,
    { _fetchBars: okSs })
  check('12c .SS 补拉后 isFinalClose=true + price=当日收盘 55.52', outSs.isFinalClose === true && eq(outSs.price, 55.52), JSON.stringify({ p: outSs.price, f: outSs.isFinalClose }))
  check('12d .SS 补拉调用形状 = from=to=当日（实测上游可返回当日 bar）',
    seen?.ticker === '601318.SS' && seen?.opts?.from === today && seen?.opts?.to === today, JSON.stringify(seen))
  check('12e .SS 当日 bar 落 history', readMarket(db, '601318.SS', 'history', null).bars.at(-1).date === today)

  // .SZ：同一路径（后缀→CN 会话映射逐后缀生效，非只 .SS）
  writeMarket(db, '000001.SZ', 'history', { bars: [bar('2026-09-09', 11.7)] })
  const okSz = async () => ({ ok: true, bars: [bar(today, 11.85)] })
  const outSz = await decorateSnapshotWithCloseBackfill(db, '000001.SZ',
    { price: 11.7, prevClose: 11.6, changePct: 0.86, asof: '2026-09-10T07:00:00.000Z', realtime: true, source: 'eodhd-live' }, now,
    { _fetchBars: okSz })
  check('12f .SZ 补拉后 isFinalClose=true + price=11.85', outSz.isFinalClose === true && eq(outSz.price, 11.85), JSON.stringify({ p: outSz.price }))
}

// A ticker miss followed by an outage must retry every unfinished ticker,
// without marking a coverage gap. Use real history merges on the fixture DB.
{
  const target = new URL('../server/modules/collect/market-sync.mjs?mixed-outage', import.meta.url).href
  const fixture = 'data:text/javascript,' + encodeURIComponent(`
    export { snapshotFromBars } from '${new URL('../server/modules/collect/datapro.mjs', import.meta.url)}'
    export const EODHD_KEY = 'offline', DATAPRO_KEY = 'offline', eodhdStatus = null, eodhdCallCount = null
    export const fetchEodSnapshot = null, fetchRecentBars = null, fetchYahooBarsRecent = null
    export const primary = [], fallback = [], ledgers = []
    export const withJsonLedger = path => ledgers.push(path)
    export function fetchEodBars(ticker) {
      primary.push(ticker)
      if (ticker === 'AAPL') return { ok: true, bars: [{ date: '2099-01-01', close: 10 }] }
      return { ok: false, code: ticker === 'BHP.AX' ? 'NOT_FOUND' : 'NETWORK' }
    }
    export function fetchBarsDeep(stocks) {
      fallback.push(...stocks.map(s => s.ticker))
      return new Map(stocks.map(s => [s.ticker, { bars: [{ date: '2099-01-01', close: 20 }] }]))
    }
  `)
  const mocks = new Set(['./datapro.mjs', './eodhd.mjs', './quotes.mjs', '../../shared/file-lock.mjs'])
  const bound = new Set()
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === target && mocks.has(specifier)) {
        bound.add(specifier)
        return { url: fixture, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  try {
    const { syncHistoryBatch } = await import(target)
    assert.deepEqual(bound, mocks)
    const { primary, fallback, ledgers } = await import(fixture)
    const tickers = ['AAPL', 'BHP.AX', '3908.HK', '0005.HK']
    const result = await syncHistoryBatch(db, tickers.map(ticker => ({ ticker })), { log: () => {} })
    assert.deepEqual(primary, tickers.slice(0, 3))
    assert.deepEqual(fallback, tickers.slice(1))
    assert.deepEqual(result, { ok: 4, failed: 0, calls: 6, quotaExhausted: false })
    assert.equal(ledgers.some(path => path.endsWith('eodhd-no-coverage.json')), false)
    assert.deepEqual(tickers.map(t => readMarket(db, t, 'snapshot', null).price), [10, 20, 20, 20])
  } finally {
    hooks.deregister()
  }
}

assert.equal(unexpectedRequests, 0)
if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
