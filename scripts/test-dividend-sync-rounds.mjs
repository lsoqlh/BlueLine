// 分红轮巡双时点回归（分红日历加收盘后第二轮）。
//
// 背景：旧口径 = 「距上轮完成满 24h 开一轮」，起点随上轮完成时刻漂移，实测整轮落在
// 北京 05:00-06:37（dividend-sync.json 时间戳 21:00-22:37 UTC）——而 EODHD 对港股的
// 除净行「除净当日/之后才发布」（实证 srv-div-0883.HK-：除净日 09-10 的
// 05:58 那轮还没有、09-11 05:58 那轮才有）→ 当日的行永远慢一拍。改为北京/香港时间
// 两个固定时点（默认 **06:00 + 22:30**）各一轮，锚点 = 「最近一个已到达的时点」。
// ⚠ 第二时点 18:00 → 22:30 的修正依据（二次）：实测同厂商**港股日频 bar**
// 上架时刻 21:10–22:01 HKT（10/12 在 21:10 后，见 lastEodCloseProbe 近 12 交易日），
// 18:00 那轮基本空转；22:30 弱支配之。**边界**：bar ≠ /div/ 端点，属同上游推断——
// 轮末「首见分布」日志即为此留的验证仪器。
//
// 本测试锁死两件事（纯函数，零网络、零写库）：
//   A. dividendRoundSlot：时点计算（含边界、跨日/跨月、单时点、非法配置、服务器时区无关）；
//   B. dividendRoundState：开轮判据与锚点——两轮之间不重复处理、改时点/停机不漏整轮、
// 无时点配置时退回旧滚动口径（行为与 前一致）。
// 端到端（真库副本 + 真 EODHD）走 scripts/../ 手动冒烟，不在本文件（见 changelog）。
// 用法：node scripts/test-dividend-sync-rounds.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'

// limits/state-store 在模块加载时读 env → 必须先设再动态 import（同
// test-market-close-probe.mjs 惯例；本测试不碰节假日闸，仅为保持一致）。
process.env.EODHD_LIVE_HOLIDAYS = process.env.EODHD_LIVE_HOLIDAYS || '0'

const HERE = dirname(fileURLToPath(import.meta.url))
const { LIMITS } = await import('../server/shared/limits.mjs')
const { dividendRoundSlot, dividendRoundState } = await import('../server/pipeline.mjs')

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
const at = (iso) => Date.parse(iso)
const SLOTS = [6, 22.5] // = 生产默认（06:00 + 22:30；22:30 见 limits 注释的实测依据）

console.log('── A. dividendRoundSlot：北京/香港时间（UTC+8）固定时点的「最近一个已到达」──')
check('09:29 北京 → 当日 06:00（上午轮）', () => {
  const s = dividendRoundSlot(at('2026-09-11T01:29:00Z'), SLOTS) // = 09:29 北京
  assert.equal(s.iso, '2026-09-10T22:00:00.000Z') // = 09-11 06:00+08:00
  assert.equal(s.label, '2026-09-11T06:00+08:00')
  assert.equal(s.hour, 6)
})
check('22:29 北京 → 仍是当日 06:00（22:30 未到）', () => {
  assert.equal(dividendRoundSlot(at('2026-09-11T14:29:59Z'), SLOTS).label, '2026-09-11T06:00+08:00')
})
check('22:30:00 北京整点 → 当日 22:30（半小时刻度边界含，不吃亏）', () => {
  const s = dividendRoundSlot(at('2026-09-11T14:30:00Z'), SLOTS)
  assert.equal(s.label, '2026-09-11T22:30+08:00')
  assert.equal(s.iso, '2026-09-11T14:30:00.000Z')
  assert.equal(s.hour, 22.5)
})
check('23:30 北京 → 当日 22:30（不越到明日）', () => {
  assert.equal(dividendRoundSlot(at('2026-09-11T15:30:00Z'), SLOTS).label, '2026-09-11T22:30+08:00')
})
check('03:00 北京 → 昨日 22:30（当日尚无时点到达）', () => {
  const s = dividendRoundSlot(at('2026-09-10T19:00:00Z'), SLOTS) // = 09-11 03:00 北京
  assert.equal(s.label, '2026-09-10T22:30+08:00')
  assert.equal(s.iso, '2026-09-10T14:30:00.000Z')
})
check('跨月/跨年：2027-01-01 02:00 北京 → 2026-12-31 22:30', () => {
  assert.equal(dividendRoundSlot(at('2026-12-31T18:00:00Z'), SLOTS).label, '2026-12-31T22:30+08:00')
})
check('任意分数小时刻度：22.25 → 22:15；0.5 → 00:30；字符串形态同样吃', () => {
  assert.equal(dividendRoundSlot(at('2026-09-11T14:20:00Z'), [22.25]).label, '2026-09-11T22:15+08:00')
  assert.equal(dividendRoundSlot(at('2026-09-11T14:20:00Z'), ['22.25']).label, '2026-09-11T22:15+08:00')
  assert.equal(dividendRoundSlot(at('2026-09-11T00:40:00Z'), [0.5]).label, '2026-09-11T00:30+08:00')
})
check('单时点配置 [6]：09:29 → 06:00；05:00 → 前一日 06:00', () => {
  assert.equal(dividendRoundSlot(at('2026-09-11T01:29:00Z'), [6]).label, '2026-09-11T06:00+08:00')
  assert.equal(dividendRoundSlot(at('2026-09-10T21:00:00Z'), [6]).label, '2026-09-10T06:00+08:00')
})
check('非法/空配置 → null（调用方退回旧滚动口径，不抛）', () => {
  for (const bad of [[], ['x'], [24], [24.5], [-1], [null], [''], null]) {
    assert.equal(dividendRoundSlot(at('2026-09-11T01:29:00Z'), bad), null)
  }
  assert.equal(dividendRoundSlot(at('2026-09-11T01:29:00Z'), [6, 6, 22.5]).hour, 6) // 去重不炸
  // undefined = 不传 → JS 默认参数生效（取 LIMITS 旋钮），不是「空配置」
  assert.equal(dividendRoundSlot(at('2026-09-11T01:29:00Z'), undefined).hour, 6)
})
check('服务器时区无关（TZ=America/New_York / Asia/Tokyo 子进程同结果）', () => {
  const url = pathToFileURL(resolve(HERE, '../server/pipeline.mjs')).href
  const code = `const { dividendRoundSlot } = await import(${JSON.stringify(url)});
process.stdout.write(JSON.stringify(dividendRoundSlot(Date.parse('2026-09-11T14:35:00Z'), [6,22.5])))`
  const run = (tz) => execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, TZ: tz }, encoding: 'utf8',
  })
  const a = run('America/New_York')
  const b = run('Asia/Tokyo')
  assert.equal(a, b)
  assert.equal(JSON.parse(a).label, '2026-09-11T22:30+08:00') // 14:35Z = 北京 22:35 → 最近时点 22:30
})

console.log('── B. dividendRoundState：开轮判据 + 锚点（幂等核心）──')
// 09-11 09:30 北京 = 09-11T01:30Z；最近时点 = 当日 06:00（09-10T22:00Z）
const NOW_AM = at('2026-09-11T01:30:00Z')
const AM = '2026-09-10T22:00:00.000Z'
const PM = '2026-09-11T14:30:00.000Z' // 当日 22:30 北京（= 第二时点）
check('空台账 → 开轮，锚点 = 当日 06:00 时点（非 now）', () => {
  const r = dividendRoundState({}, NOW_AM, SLOTS)
  assert.equal(r.due, true)
  assert.equal(r.anchorIso, AM)
  assert.equal(r.slot.label, '2026-09-11T06:00+08:00')
})
check('上午轮跑完（lastRoundAt=06:35）→ 同一时点不再开轮', () => {
  assert.equal(dividendRoundState({ lastRoundAt: '2026-09-10T22:35:00.000Z' }, NOW_AM, SLOTS).due, false)
})
check('lastRoundAt 恰在时点整（边界）→ 视为已跑，不开轮', () => {
  assert.equal(dividendRoundState({ lastRoundAt: AM }, NOW_AM, SLOTS).due, false)
})
check('lastRoundAt 早于时点 1 分钟 → 开轮（改时点/首启的补齐路径）', () => {
  const r = dividendRoundState({ lastRoundAt: '2026-09-10T21:59:00.000Z' }, NOW_AM, SLOTS)
  assert.equal(r.due, true)
  assert.equal(r.anchorIso, AM)
})
check('两轮之间不重复处理：上午 06:35 跑完 → 22:30 前不开轮；22:30 到点开新轮且锚点前移', () => {
  const led = { lastRoundAt: '2026-09-10T22:35:00.000Z' } // 上午轮完成于 06:35 北京
  assert.equal(dividendRoundState(led, at('2026-09-11T13:00:00Z'), SLOTS).due, false) // 21:00 北京
  const pm = dividendRoundState(led, at('2026-09-11T14:35:00Z'), SLOTS) // 22:35 北京
  assert.equal(pm.due, true)
  assert.equal(pm.anchorIso, PM)
  // 锚点前移 → 上午查过的票（checked=06:00-06:35 之间）全部重新入选（一天两查的语义）
  const checkedAll = { '601318.SS': '2026-09-10T22:35:00.000Z' }
  assert.equal(checkedAll['601318.SS'] < pm.anchorIso, true)
  assert.equal(checkedAll['601318.SS'] < AM, false) // 上午轮内则不会再入选（轮内幂等）
})
check('轮内幂等：同一锚点下刚查过的票不再入选', () => {
  const r = dividendRoundState({ lastRoundAt: '2026-09-10T21:00:00.000Z' }, NOW_AM, SLOTS)
  const checked = { 'A.HK': '2026-09-10T22:10:00.000Z' } // 本轮（06:00 锚点后）刚查过
  assert.equal(r.anchorIso, AM)
  assert.equal(checked['A.HK'] < r.anchorIso, false)
})
check('停机跨轮：整日未跑（lastRoundAt=昨日 06:35）→ 次日 09:30 开轮，锚点 = 次日 06:00', () => {
  const r = dividendRoundState({ lastRoundAt: '2026-09-09T22:35:00.000Z' }, NOW_AM, SLOTS)
  assert.equal(r.due, true)
  assert.equal(r.anchorIso, AM)
})
check('改时点不漏整轮：[6,18] → [7,19] 后，旧 18:35 完成日在 19:30 仍开轮（19:00 锚点 > 18:35）', () => {
  const r = dividendRoundState({ lastRoundAt: '2026-09-11T10:35:00.000Z' }, at('2026-09-11T11:30:00Z'), [7, 19]) // 19:30 北京
  assert.equal(r.due, true)
  assert.equal(r.slot.label, '2026-09-11T19:00+08:00')
})
check('无时点配置（[]）→ 退回旧滚动口径：距上轮 23h 不开、25h 开，锚点 = now-24h', () => {
  const led23 = { lastRoundAt: new Date(NOW_AM - 23 * 3600_000).toISOString() }
  const led25 = { lastRoundAt: new Date(NOW_AM - 25 * 3600_000).toISOString() }
  assert.equal(dividendRoundState(led23, NOW_AM, []).due, false)
  const r = dividendRoundState(led25, NOW_AM, []).due ? dividendRoundState(led25, NOW_AM, []) : null
  assert.equal(r.due, true)
  assert.equal(r.slot, null)
  assert.equal(r.anchorIso, new Date(NOW_AM - 24 * 3600_000).toISOString())
  assert.equal(dividendRoundState({}, NOW_AM, []).due, true)
})

console.log('── C. 旋钮（limits cron.dividendSyncSlotHoursBj）──')
check('默认 = [6, 22.5]（未设 DIVIDEND_SYNC_SLOT_HOURS 时）；元素均为 [0,24) 有限数（允许半小时刻度）', () => {
  const hs = LIMITS.cron.dividendSyncSlotHoursBj
  assert.ok(Array.isArray(hs) && hs.length >= 1, `expect non-empty array, got ${JSON.stringify(hs)}`)
  for (const h of hs) assert.ok(Number.isFinite(h) && h >= 0 && h < 24, `bad hour ${h}`)
  if (process.env.DIVIDEND_SYNC_SLOT_HOURS == null) {
    assert.deepEqual(hs, [6, 22.5])
  } else {
    console.log(`    （env DIVIDEND_SYNC_SLOT_HOURS=${process.env.DIVIDEND_SYNC_SLOT_HOURS} 已覆盖默认，跳过 [6,22.5] 断言）`)
  }
})
check('第二时点必须是半小时刻度（22.5=22:30）——整数 18/22 会丢失实测落点（21:10-22:01）余量', () => {
  // 回归锚：防止有人把默认改回整数小时（22:00 只剩 ~0 分钟余量、18:00 已知空转）
  assert.equal(LIMITS.cron.dividendSyncSlotHoursBj[1], 22.5)
})
check('批次旋钮仍是正整数（每 tick 上限，防 tick 阻塞）', () => {
  assert.ok(Number.isInteger(LIMITS.cron.dividendSyncBatch) && LIMITS.cron.dividendSyncBatch >= 1)
})

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过（分红轮巡双时点）')
