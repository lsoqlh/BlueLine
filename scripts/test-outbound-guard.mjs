#!/usr/bin/env node
// 出站熔断器离线单测（wedge 根治 ②）
// 纯内存、零网络、零库：now 注入控制时间，host 名按测试组隔离（模块级注册表是单例）。
//
// 断言：
//   ① 闭合 → 连续 3 次 timeout 开路 → 开路期 fail-fast（CircuitOpenError 带 host/retryAfterSec）
//   ② 冷却期满 → 半开只放 1 个探测（在途期间其余调用仍 fail-fast）
//   ③ 半开探测成功（ok）→ 闭合归零；失败（network）→ 再开路一个冷却期
//   ④ 'http'（拿到响应哪怕 500）不计失败、不归零；'ok' 任何时候归零
//   ⑤ host 隔离：一个 host 开路不影响别的 host
import { guardBefore, guardAfter, guardSnapshot, guardResetAll, CircuitOpenError } from '../server/shared/outbound-guard.mjs'
import { LIMITS } from '../server/shared/limits.mjs'

let fails = 0
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else { fails++; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

const T0 = Date.parse('2026-09-23T02:00:00Z')
const THRESH = LIMITS.outboundBreaker.fails
const COOL = LIMITS.outboundBreaker.cooldownMs
const throwsOpen = (host, now) => {
  try { guardBefore(host, { now }); return null } catch (e) { return e instanceof CircuitOpenError ? e : 'wrong-type' }
}

console.log('[0] 旋钮默认值与契约一致')
ok('默认 enabled / fails=3 / cooldown=10min', LIMITS.outboundBreaker.enabled === true && THRESH === 3 && COOL === 600_000, JSON.stringify(LIMITS.outboundBreaker))

console.log('[1] 闭合 → 3 连败开路 → fail-fast')
guardResetAll()
ok('初始直通', throwsOpen('a.test', T0) === null)
guardAfter('a.test', 'timeout', { now: T0 })
guardAfter('a.test', 'network', { now: T0 + 1000 })
ok('2 连败仍直通（未到阈值）', throwsOpen('a.test', T0 + 2000) === null)
guardAfter('a.test', 'timeout', { now: T0 + 2000 })
const e1 = throwsOpen('a.test', T0 + 3000)
ok('3 连败后开路（fail-fast 抛 CircuitOpenError）', e1 instanceof CircuitOpenError, String(e1))
ok('错误带 host 与 retryAfterSec（≈600s）', e1?.host === 'a.test' && e1.retryAfterSec >= 599 && e1.retryAfterSec <= 600, JSON.stringify(e1))
ok('开路期内持续 fail-fast（不打真请求）', throwsOpen('a.test', T0 + COOL - 1000) instanceof CircuitOpenError)

console.log('[2] 冷却期满 → 半开只放 1 个探测')
// 开路时点 = 第 3 次失败记账时刻（T0+2000），冷却期从那一刻算
const openUntil1 = T0 + 2000 + COOL
ok('期满第一个调用放行（半开探测）', throwsOpen('a.test', openUntil1) === null)
ok('探测在途期间其余调用仍 fail-fast', throwsOpen('a.test', openUntil1 + 100) instanceof CircuitOpenError)
ok('快照如实报 half-open 且在探测中', guardSnapshot({ now: openUntil1 + 100 })['a.test']?.state === 'half-open' && guardSnapshot({ now: openUntil1 + 100 })['a.test']?.probing === true)

console.log('[3] 半开探测结局：成功闭合 / 失败再开路')
guardAfter('a.test', 'ok', { now: openUntil1 + 200 })
ok('探测 ok ⇒ 闭合归零', guardSnapshot({ now: openUntil1 + 200 })['a.test']?.state === 'closed' && guardSnapshot({ now: openUntil1 + 200 })['a.test']?.fails === 0)
ok('闭合后正常放行', throwsOpen('a.test', openUntil1 + 300) === null)
// 再打 3 连败开路 → 期满探测失败 ⇒ 再开路
const t1 = openUntil1 + 1000
for (let i = 0; i < 3; i++) guardAfter('a.test', 'network', { now: t1 + i })
const openUntil2 = t1 + 2 + COOL // 第 3 次失败在 t1+2
ok('再开路后 fail-fast', throwsOpen('a.test', t1 + 100) instanceof CircuitOpenError)
ok('期满放行探测', throwsOpen('a.test', openUntil2) === null)
guardAfter('a.test', 'timeout', { now: openUntil2 + 50 }) // 探测失败
const e2 = throwsOpen('a.test', openUntil2 + 100)
ok('探测失败 ⇒ 再开路一个完整冷却期（retryAfter ≈ 600s）', e2 instanceof CircuitOpenError && e2.retryAfterSec >= 599, JSON.stringify(e2))

console.log('[4] 计数口径：http 不算失败也不归零；ok 归零')
guardResetAll()
guardAfter('b.test', 'timeout', { now: T0 })
guardAfter('b.test', 'http', { now: T0 + 10 }) // 500 也照样：主机活着，但不动连败计数
guardAfter('b.test', 'timeout', { now: T0 + 20 })
ok('timeout + http + timeout = 连败 2（http 不累计不截断）', guardSnapshot({ now: T0 + 30 })['b.test']?.fails === 2, JSON.stringify(guardSnapshot({ now: T0 + 30 })['b.test']))
guardAfter('b.test', 'timeout', { now: T0 + 30 })
ok('第 3 次连败后开路', throwsOpen('b.test', T0 + 40) instanceof CircuitOpenError)
// c.test 此前未出现 = 天然干净 host（不必 reset——那会把 b.test 的开路状态也抹掉）
guardAfter('c.test', 'timeout', { now: T0 })
guardAfter('c.test', 'timeout', { now: T0 + 10 })
guardAfter('c.test', 'ok', { now: T0 + 20 }) // ok 任何时候归零
guardAfter('c.test', 'timeout', { now: T0 + 30 })
ok('ok 归零后重新计数（2+ok+1 = 1，不开路）', throwsOpen('c.test', T0 + 40) === null && guardSnapshot({ now: T0 + 40 })['c.test']?.fails === 1)

console.log('[5] host 隔离')
ok('b.test 开路不影响 c.test', throwsOpen('b.test', T0 + 50) instanceof CircuitOpenError && throwsOpen('c.test', T0 + 50) === null)

console.log(fails ? `\nFAILED ${fails} 项` : '\nALL PASS（出站熔断器）')
process.exit(fails ? 1 : 0)
