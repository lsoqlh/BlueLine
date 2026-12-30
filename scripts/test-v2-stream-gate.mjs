// v2 SSE 长连接闸回归（后端半边）。
//
// 锁死三件事（纯进程内、零网络、零写库）：
//   A. 双闸：每 IP 并发上限（perIp）与全局上限（global）各自生效、拒绝原因正确；
//   B. 槽位回收：客户端 close → 计数回退（曾被「死客户端占槽不可见」坑过）；
//   C. 观测面：v2StreamStats() 的计数与 /api/health 字段同源（拒绝/回收/峰值）。
// 上限用 env 覆盖成小值（limits 在模块加载时读 env → 必须先设再动态 import）。
// 用法：node scripts/test-v2-stream-gate.mjs
process.env.V2_STREAM_GLOBAL_MAX = process.env.V2_STREAM_GLOBAL_MAX ?? '3'
process.env.V2_STREAM_PER_IP_MAX = process.env.V2_STREAM_PER_IP_MAX ?? '2'

const assert = (await import('node:assert/strict')).default
const { LIMITS } = await import('../server/shared/limits.mjs')
const { v2Subscribe, v2Publish, v2StreamStats } = await import('../server/modules/present/realtime.mjs')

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

const reqOf = (ip) => ({ headers: { 'x-forwarded-for': ip }, socket: {} })
class FakeRes {
  constructor() { this.chunks = []; this.writableLength = 0; this.destroyed = false; this._h = {} }
  writeHead() {}
  write(s) { this.chunks.push(s); return true }
  on(ev, fn) { (this._h[ev] ??= []).push(fn) }
  destroy() { this.destroyed = true }
  emitClose() { for (const fn of this._h.close ?? []) fn() }
}
const open = (ip) => { const res = new FakeRes(); const r = v2Subscribe(reqOf(ip), res); return { res, r } }

console.log(`── 上限现值（env 覆盖后）：global=${LIMITS.v2StreamClients.globalMax} perIp=${LIMITS.v2StreamClients.perIpMax} ──`)

console.log('── A. 双闸（每 IP + 全局）──')
check('钳位与默认：global 由 env 覆盖为 3、perIp 为 2；heartbeat/maxBuffered 有下限保护', () => {
  assert.equal(LIMITS.v2StreamClients.globalMax, 3)
  assert.equal(LIMITS.v2StreamClients.perIpMax, 2)
  assert.ok(LIMITS.v2StreamClients.heartbeatMs >= 5_000)
  assert.ok(LIMITS.v2StreamClients.maxBufferedBytes >= 64 * 1024)
})
const a1 = open('1.1.1.1')
const a2 = open('1.1.1.1')
check('同一 IP 前 2 条接受（= perIp 上限）', () => {
  assert.deepEqual(a1.r, { ok: true })
  assert.deepEqual(a2.r, { ok: true })
})
const a3 = open('1.1.1.1')
check('同一 IP 第 3 条被拒，reason=perIp（不是 global——全局还剩 1 个槽）', () => {
  assert.deepEqual(a3.r, { ok: false, reason: 'perIp' })
  assert.equal(v2StreamStats().clients, 2)
})
const b1 = open('2.2.2.2')
check('另一 IP 照常接受（全局第 3 条）', () => {
  assert.deepEqual(b1.r, { ok: true })
  assert.equal(v2StreamStats().clients, 3)
})
const c1 = open('3.3.3.3')
check('全局满 → 被拒 reason=global', () => {
  assert.deepEqual(c1.r, { ok: false, reason: 'global' })
})

console.log('── B. 槽位回收 ──')
check('客户端 close → 计数回退、槽位可再分配', () => {
  a1.res.emitClose()
  assert.equal(v2StreamStats().clients, 2)
  const again = open('3.3.3.3')
  assert.deepEqual(again.r, { ok: true })
  again.res.emitClose()
})
check('重复 close 不重复扣减（幂等）', () => {
  const before = v2StreamStats().clients
  a2.res.emitClose()
  a2.res.emitClose()
  assert.equal(v2StreamStats().clients, before - 1)
})

console.log('── C. 推送与背压回收 ──')
check('v2Publish 把帧写进所有在线客户端', () => {
  const live = open('4.4.4.4')
  v2Publish('state.updated', { rev: 1 })
  assert.ok(live.res.chunks.some((c) => c.includes('event: state.updated') && c.includes('"rev":1')))
  live.res.emitClose()
})
check('背压超限：帧堆到 maxBufferedBytes 之上 → 判死回收（不靠 TCP 超时）', () => {
  const stuck = open('5.5.5.5')
  const n0 = v2StreamStats().clients
  stuck.res.writableLength = LIMITS.v2StreamClients.maxBufferedBytes + 1
  v2Publish('state.updated', { rev: 2 })
  const st = v2StreamStats()
  assert.equal(st.clients, n0 - 1, '客户端已回收')
  assert.equal(st.reaped.backpressure, 1)
  assert.equal(stuck.res.destroyed, true)
})
check('已回收的客户端不再收到后续帧', () => {
  const stale = new FakeRes()
  stale.writableLength = LIMITS.v2StreamClients.maxBufferedBytes + 1
  const r = v2Subscribe(reqOf('6.6.6.6'), stale)
  assert.deepEqual(r, { ok: true })
  v2Publish('state.updated', { rev: 3 })
  const n = stale.chunks.length
  v2Publish('state.updated', { rev: 4 })
  assert.equal(stale.chunks.length, n, '回收后不再写入')
})

console.log('── D. 观测面（/api/health 的 v2Stream 字段同源）──')
check('计数齐备：accepted / rejected.{global,perIp} / reaped / peak / lastReject', () => {
  const st = v2StreamStats()
  assert.equal(st.accepted, 7, `accepted=${st.accepted}`) // a1 a2 b1 again live stuck stale
  assert.deepEqual(st.rejected, { global: 1, perIp: 1 }) // a3(perIp) + c1(global)
  assert.ok(st.reaped.backpressure >= 2)
  assert.ok(st.reaped.clientClosed >= 4)
  assert.ok(st.peakClients >= 3)
  assert.equal(st.lastRejectReason, 'global') // 最后一次被拒 = c1（全局满）
  assert.ok(st.limits.globalMax === 3 && st.limits.perIpMax === 2)
  assert.ok(typeof st.clients === 'number' && typeof st.distinctIps === 'number')
})

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过（v2 SSE 双闸）')
process.exit(0)
