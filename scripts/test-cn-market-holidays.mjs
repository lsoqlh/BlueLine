// CN 休市表回归。
//
// 锁死四件事（零网络：EODHD 日历闸在测试里关掉，只测本地表那一路）：
//   A. 表结构：日期合法/升序/无重复/**只含周一至周五**（周末由 IANA 星期判据管，两级不重叠）；
//   B. 2026 逐日：19 天全列 + 指定的 6 天（中秋 + 国庆 5 天）必须在表内；
//   C. 闸语义（nonTradingDayOf）：CN 命中本地表 → 'holiday:cn-table'；HK/AX **不吃**本表；
//      交易日不误杀；周末优先级；表外年份 fail-open；开关关（CN_HOLIDAY_TABLE=0）→ 放行；
//   D. 防静默：12-15 后缺次年表 → cnHolidayTableStaleness 返回告警文案（这条是真红线——
//      今天（9 月）断言为空，12-15 之后自动变红直到把次年表补上）。
// 用法：node scripts/test-cn-market-holidays.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'

// EODHD 日历闸关掉（同 test-market-close-probe 惯例）：本测试只测本地表那一路，
// 表不命中时的 fall-through 就必须是 null（否则会真去 EODHD 拉日历）。
process.env.EODHD_LIVE_HOLIDAYS = '0'

const HERE = dirname(fileURLToPath(import.meta.url))
const { LIMITS } = await import('../server/shared/limits.mjs')
const { nonTradingDayOf, liveHolidaySkipFor } = await import('../server/pipeline.mjs')
const { CN_MARKET_HOLIDAY_TABLE, CN_MARKET_HOLIDAY_SOURCES, cnMarketHolidayFor, cnMarketHolidayOf, cnHolidayTableStaleness } =
  await import('../server/shared/cn-market-holidays.mjs')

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
const at = (iso) => new Date(iso)

console.log('── A. 表结构（每年：合法日期 / 升序 / 无重复 / 只含周一至周五 / 年份与键一致）──')
const YEARS = Object.keys(CN_MARKET_HOLIDAY_TABLE)
check(`每年日期合法、升序、无重复、全部为周一至周五（当前年份：${YEARS.join(', ')}）`, () => {
  assert.ok(YEARS.length >= 1)
  for (const y of YEARS) {
    const list = CN_MARKET_HOLIDAY_TABLE[y]
    assert.ok(Array.isArray(list) && list.length, `${y} 表非空`)
    const sorted = [...list].sort()
    assert.deepEqual(list, sorted, `${y} 升序`)
    assert.equal(new Set(list).size, list.length, `${y} 无重复`)
    for (const d of list) {
      assert.match(d, /^\d{4}-\d{2}-\d{2}$/, `${y} 日期格式：${d}`)
      assert.equal(d.slice(0, 4), y, `${y} 表内日期属于该年：${d}`)
      const wd = new Date(`${d}T00:00:00Z`).getUTCDay()
      assert.ok(wd >= 1 && wd <= 5, `${d} 必须是工作日（周一至周五），实际 wd=${wd}（周末归 IANA 星期判据管）`)
    }
  }
})
check('来源标注齐全：每年都有 id/url/publishedAt/excerptedAt/issuer', () => {
  for (const y of YEARS) {
    const s = CN_MARKET_HOLIDAY_SOURCES[y]
    assert.ok(s, `${y} 有来源标注`)
    for (const k of ['id', 'title', 'url', 'issuer', 'publishedAt', 'excerptedAt']) {
      assert.ok(s[k] && String(s[k]).trim(), `${y}.${k} 非空`)
    }
    assert.match(s.url, /^https?:\/\//, `${y}.url 是链接`)
  }
})

console.log('── B. 2026 逐日（19 天；单 A 点名的 6 天必须在内）──')
const Y2026 = CN_MARKET_HOLIDAY_TABLE['2026'] ?? []
check('2026 共 19 个工作日休市日（元旦2 + 春节6 + 清明1 + 劳动3 + 端午1 + 中秋1 + 国庆5）', () => {
  assert.equal(Y2026.length, 19, JSON.stringify(Y2026))
})
check('单 A 点名 6 天全在表内：09-25 / 10-01 / 10-02 / 10-05 / 10-06 / 10-07', () => {
  for (const d of ['2026-09-25', '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07']) {
    assert.ok(Y2026.includes(d), `缺 ${d}`)
  }
})
check('春节/劳动节/国庆的长段完整（02-16..02-20 + 02-23 / 05-01 + 05-04 + 05-05）', () => {
  for (const d of ['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23', '2026-05-01', '2026-05-04', '2026-05-05']) {
    assert.ok(Y2026.includes(d), `缺 ${d}`)
  }
})
check('调休上班的周末不录（01-04/02-14/02-28/05-09/09-20/10-10）——A 股周末恒休市', () => {
  for (const d of ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10']) {
    assert.ok(!Y2026.includes(d), `不应收录周末 ${d}`)
  }
})
check('cnMarketHolidayFor：有年 → Set + 来源；无年 → null（fail-open，绝不回退别的年份）', () => {
  const t = cnMarketHolidayFor('2026')
  assert.ok(t.dates instanceof Set && t.dates.has('2026-10-01'))
  assert.equal(t.source.id, CN_MARKET_HOLIDAY_SOURCES['2026'].id)
  assert.equal(cnMarketHolidayFor('2027').dates.size, 18)
  assert.equal(cnMarketHolidayOf('CN', '2027-02-12'), 'cn-table')
  assert.equal(cnMarketHolidayFor('2025'), null) // 无数据年份 → null（不猜、不回退）
})
check('cnMarketHolidayOf：只认 CN（HK/AX 即便日期相同也不命中）', () => {
  assert.equal(cnMarketHolidayOf('CN', '2026-10-01'), 'cn-table')
  assert.equal(cnMarketHolidayOf('cn', '2026-10-01'), 'cn-table')
  assert.equal(cnMarketHolidayOf('HK', '2026-10-01'), null)
  assert.equal(cnMarketHolidayOf('AX', '2026-10-01'), null)
  assert.equal(cnMarketHolidayOf('CN', '2026-09-11'), null) // 普通周五
})

console.log('── C. 闸语义（nonTradingDayOf；EODHD 日历闸在本测试里关着）──')
check('CN 命中本地表 → holiday:cn-table（09-25 中秋、10-01..10-07 国庆）', async () => {
  for (const d of ['2026-09-25', '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07']) {
    const r = await nonTradingDayOf('CN', at(`${d}T06:00:00Z`)) // 北京 14:00
    assert.equal(r, 'holiday:cn-table', `${d} → ${r}`)
  }
})
check('交易日不误杀：2026-09-11（周五）→ null；周末仍走 weekend 分支（优先级不变）', async () => {
  assert.equal(await nonTradingDayOf('CN', at('2026-09-11T06:00:00Z')), null)
  assert.equal(await nonTradingDayOf('CN', at('2026-09-12T06:00:00Z')), 'weekend') // 周六
})
check('HK/AX 不吃 CN 表：同一时刻不为 holiday:cn-table', async () => {
  assert.notEqual(await nonTradingDayOf('HK', at('2026-10-01T06:00:00Z')), 'holiday:cn-table')
  assert.notEqual(await nonTradingDayOf('AX', at('2026-10-01T06:00:00Z')), 'holiday:cn-table')
})
check('2027-03-01（周一，正常交易）→ null（照常探测）', async () => {
  assert.equal(await nonTradingDayOf('CN', at('2027-03-01T06:00:00Z')), null)
})
check('市场键未知 → null（既有 fail-open 不破）', async () => {
  assert.equal(await nonTradingDayOf('US', at('2026-10-01T06:00:00Z')), null)
  assert.equal(await nonTradingDayOf('', at('2026-10-01T06:00:00Z')), null)
})
check('同一道闸也管 eodLive：国庆盘中（北京 11:00）→ liveHolidaySkipFor 含 CN、不含 HK/AX', async () => {
  // EODHD 日历闸在本测试里关着 → HK/AX 不被跳（CN 靠本地表命中）；生产里 HK 由日历命中。
  const skip = await liveHolidaySkipFor(at('2026-10-01T03:00:00Z')) // 北京 11:00 盘中
  assert.ok(skip.has('CN'), `skip=${[...skip]}`)
  assert.ok(!skip.has('HK') && !skip.has('AX'), `skip=${[...skip]}`)
  // 周六盘中（会话窗口按「当日时刻」判定，不含星期）→ 同一道闸的 weekend 分支命中：
  // 旧口径只判 EODHD 日历（普通周末不在日历里）→ 周末照拉；新口径整市场跳过。
  const weekend = await liveHolidaySkipFor(at('2026-09-12T03:00:00Z')) // 周六 北京 11:00
  assert.ok(weekend.has('CN') && weekend.has('HK'), `周末 skip=${[...weekend]}`)
})
check('开关 CN_HOLIDAY_TABLE=0 → 本地表整路放行（子进程验证；EODHD 日历闸同时关）', () => {
  const url = pathToFileURL(resolve(HERE, '../server/pipeline.mjs')).href
  const code = `const { nonTradingDayOf } = await import(${JSON.stringify(url)});
process.stdout.write(JSON.stringify(await nonTradingDayOf('CN', new Date('2026-10-01T06:00:00Z'))))`
  const run = (env) => execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, EODHD_LIVE_HOLIDAYS: '0', ...env }, encoding: 'utf8',
  })
  assert.equal(run({ CN_HOLIDAY_TABLE: '1' }), '"holiday:cn-table"')
  assert.equal(run({ CN_HOLIDAY_TABLE: '0' }), 'null')
  assert.equal(LIMITS.marketSync.cnHolidayTable, true) // 本进程默认开
})

console.log('── D. 防静默：表过期哨兵（12-15 起缺次年表 → 告警文案；这条是真红线）──')
check('12-14 不告警；12-15 缺次年 → 告警文案（含次年号与补表指引）', () => {
  const missing = { lookup: year => year === 2026 }
  assert.equal(cnHolidayTableStaleness(at('2026-12-14T15:59:59Z'), missing), null)
  assert.match(cnHolidayTableStaleness(at('2026-12-31T16:00:00Z'), missing), /2027/)
  assert.equal(cnHolidayTableStaleness(at('2026-12-15T00:00:00Z')), null)
  const msg = cnHolidayTableStaleness(at('2026-12-14T16:00:00Z'), missing)
  assert.ok(msg && msg.includes('2027'), String(msg))
  assert.ok(msg.includes('cn-market-holidays.mjs'), msg)
})
check('次年表存在时不告警（用假 now 验证判据不是写死的）', () => {
  // 表一旦补上，的告警对象就变成 2028 —— 判据按「次年」而非固定年份
  const msg = cnHolidayTableStaleness(at('2027-12-16T04:00:00Z'))
  assert.ok(msg === null || msg.includes('2028'), String(msg))
})
check('真红线：当前时刻若已过 12-15，则次年表必须已补（否则本条红）', () => {
  const s = cnHolidayTableStaleness(new Date())
  assert.equal(s, null, s ?? '')
  assert.equal(LIMITS.marketSync.cnHolidayTable, true, 'CN 休市表开关默认必须开（否则整条链路静默失效）')
})

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过（CN 休市表）')
