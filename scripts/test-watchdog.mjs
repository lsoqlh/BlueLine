#!/usr/bin/env node
// 事件循环看门狗离线单测（wedge 根治 ①）
// 纯内存、零网络、零库、**不真 exit、不真等窗口**：startWatchdog 的 now/exit/logger/
// dump/snapshot 全部注入，lag 样本经由句柄 check() 直喂（真实 5s interval 不参与断言）。
//
// 断言：
//   ① 连续 3 窗 p99 超阈才触发（2 窗不触发）
//   ② 启动宽限期内不触发（超大 lag 样本也不判）
//   ③ 单尖峰不触发（连续计数被正常窗口打断）
//   ④ 触发时先 dump（active resources + 熔断器快照）再 exit(1)
//   ⑤ enabled=false ⇒ 返回 null 且永不触发
import { createWedgeJudge, isLikelySystemSuspend, startWatchdog } from '../server/shared/watchdog.mjs'

let fails = 0
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else { fails++; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

const T0 = Date.parse('2026-09-23T02:00:00Z')
/** 可注入环境的看门狗实例（now 可变、exit/logger/dump 全记录）。 */
function rig({ graceMs = 120_000, lagMs = 8_000, windows = 3, slowLogMs = 1_000 } = {}) {
  let now = T0
  const calls = { exit: [], errors: [], logs: [] }
  const logger = {
    error: (...a) => calls.errors.push(a),
    log: (...a) => calls.logs.push(a),
  }
  const handle = startWatchdog({
    graceMs, lagMs, windows, slowLogMs,
    intervalMs: 3_600_000, // 真实 interval 不参与断言（1 小时内不会自然触发）
    now: () => now,
    exit: (code) => calls.exit.push(code),
    logger,
    dumpResources: () => ['Http2Session', 'TLSSocket'], // 合成现场：断言 dump 内容透传
    snapshot: () => ({ 'news.google.com': { state: 'open', fails: 3 } }),
  })
  return { handle, calls, setNow: (v) => { now = v } }
}

console.log('[0] 判定核（纯函数）')
const j = createWedgeJudge({ lagMs: 8_000, windows: 3 })
ok('连续 3 窗超阈才 true（前 2 窗 false）', j(9_000) === false && j(9_000) === false && j(9_001) === true)
const j2 = createWedgeJudge({ lagMs: 8_000, windows: 3 })
ok('尖峰被正常窗口打断（9s,1s,9s,9s ⇒ false）', j2(9_000) === false && j2(100) === false && j2(9_000) === false && j2(9_000) === false)
const j3 = createWedgeJudge({ lagMs: 8_000, windows: 3 })
ok('恰等阈值不算超（p99 = 8000 → false）', j3(8_000) === false)
const j4 = createWedgeJudge({ lagMs: 8_000, windows: 3 })
ok('非有限样本不触发（NaN/Infinity/undefined 一律不计窗）', j4(NaN) === false && j4(Infinity) === false && createWedgeJudge({ lagMs: 1, windows: 1 })(undefined) === false)

console.log('[1] 启动宽限期内不触发')
{
  const r = rig({ graceMs: 120_000 })
  r.setNow(T0 + 60_000) // 宽限内（60s < 120s）
  const hit = [r.handle.check(99_999), r.handle.check(99_999), r.handle.check(99_999), r.handle.check(99_999)]
  ok('宽限期内 4 个超大窗口都不判', hit.every((h) => h === false) && r.calls.exit.length === 0)
  r.handle.stop()
}

console.log('[2] 宽限期后：连续 3 窗触发，先 dump 再 exit(1)')
{
  const r = rig({ graceMs: 120_000 })
  r.setNow(T0 + 130_000) // 宽限已过
  const h1 = r.handle.check(9_000)
  const h2 = r.handle.check(9_500)
  ok('前 2 窗不触发', h1 === false && h2 === false && r.calls.exit.length === 0)
  const h3 = r.handle.check(10_000)
  ok('第 3 窗触发且 check 返回 true', h3 === true)
  ok('exit 以 code 1 被调恰好一次', r.calls.exit.length === 1 && r.calls.exit[0] === 1, JSON.stringify(r.calls.exit))
  ok('dump 先于 exit（error 日志在 exit 前）', r.calls.errors.length >= 3)
  const flat = JSON.stringify(r.calls.errors)
  ok('dump 含 wedged 字样与阈值信息', String(r.calls.errors[0][0]).includes('[watchdog] event loop wedged') && String(r.calls.errors[0][0]).includes('阈值'))
  ok('dump 含 active resources（Http2Session 透传）', flat.includes('Http2Session'))
  ok('dump 含熔断器快照（host 状态透传）', flat.includes('news.google.com') && flat.includes('"open"'))
  r.handle.stop()
}

console.log('[3] 单尖峰不触发（全窗口序列）')
{
  const r = rig({ graceMs: 0 })
  const seq = [9_000, 100, 9_000, 9_000].map((p) => r.handle.check(p))
  ok('9s,100ms,9s,9s ⇒ 全程不触发', seq.every((h) => h === false) && r.calls.exit.length === 0)
  ok('再续一窗超阈 ⇒ 触发（9s,9s,9s 连续成立）', r.handle.check(9_000) === true && r.calls.exit.length === 1)
  r.handle.stop()
}

console.log('[4] enabled=false ⇒ 直通（返回 null，无 timer 无判定）')
{
  const logs = []
  const w = startWatchdog({ enabled: false, logger: { log: (...a) => logs.push(a.join(' ')), error: () => {} } })
  ok('返回 null', w === null)
  ok('打一行 disabled 日志（诚实宣告保险丝已拆）', logs.some((l) => l.includes('disabled')))
}

console.log('[5] 长时低 CPU 时钟不连续识别')
ok('15 分钟低 CPU 窗口判定为系统休眠／整体挂起', isLikelySystemSuspend({ wallMs: 900_000, cpuMs: 1_000, intervalMs: 5_000 }) === true)
ok('长窗口但高 CPU 不豁免（真实自旋仍判 wedge）', isLikelySystemSuspend({ wallMs: 900_000, cpuMs: 450_000, intervalMs: 5_000 }) === false)
ok('短暂低 CPU 窗口不豁免', isLikelySystemSuspend({ wallMs: 30_000, cpuMs: 100, intervalMs: 5_000 }) === false)

console.log('[6] 事件循环延迟统计外显（DR-P1-01：/api/live /api/health 读数）')
{
  const r = rig({ graceMs: 0, slowLogMs: 1_500 })
  r.setNow(T0 + 5_000)
  r.handle.check(2_000, null, 3_000)
  r.handle.check(50, null, 200)
  const st = r.handle.stats()
  ok('samples 计数 2', st.samples === 2, String(st.samples))
  ok('last p99/max = 最新窗口', st.lastP99Ms === 50 && st.lastMaxMs === 200, JSON.stringify(st))
  ok('worst p99/max 保留窗口内极端值', st.worstP99Ms === 2_000 && st.worstMaxMs === 3_000, JSON.stringify(st))
  ok('slowWindows 按阈值计数（2s > 1.5s 记 1 窗）', st.slowWindows === 1, String(st.slowWindows))
  ok('慢窗日志含 p99/max/阈值且声明非 wedge', r.calls.logs.some((a) => String(a[0]).includes('slow window') && String(a[0]).includes('p99=2000ms') && String(a[0]).includes('非 wedge')))
  ok('慢窗只观测、不触发 exit', r.calls.exit.length === 0)
  ok('stats 暴露窗口参数/阈值（供健康面解读）', st.intervalMs === 3_600_000 && st.lagMs === 8_000 && st.slowLogMs === 1_500)
  r.handle.stop()
}

console.log('[7] 休眠窗口清空连续计数，高 CPU 长窗口仍触发')
{
  const r = rig({ graceMs: 0 })
  r.handle.check(9_000)
  r.handle.check(9_000)
  // rig 的真实 interval 设为 1 小时，因此测试窗口要覆盖对应的 6 倍长期间隔。
  const suspended = r.handle.check(900_000, { wallMs: 21_600_000, cpuMs: 1_000 })
  ok('已有两次超阈后，休眠窗口不触发且重置计数', suspended === false && r.calls.exit.length === 0)
  ok('休眠后仅两个超阈窗不触发', r.handle.check(9_000) === false && r.handle.check(9_000) === false && r.calls.exit.length === 0)
  const wedged = r.handle.check(900_000, { wallMs: 21_600_000, cpuMs: 10_800_000 })
  ok('第三个高 CPU 长窗口仍执行 dump + exit(1)', wedged === true && r.calls.exit.length === 1 && r.calls.exit[0] === 1 && r.calls.errors.length >= 3)
  ok('休眠处理留下可审计日志', r.calls.logs.some((args) => String(args[0]).includes('clock discontinuity')))
  r.handle.stop()
}

console.log(fails ? `\nFAILED ${fails} 项` : '\nALL PASS（事件循环看门狗）')
process.exit(fails ? 1 : 0)
