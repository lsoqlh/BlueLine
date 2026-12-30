#!/usr/bin/env node
// 写面遥测单测（模块 = server/shared/write-telemetry.mjs）
//
//   A. 空快照字段形状（字段在、值为 null —— 不静默缺失）
//   B. 边界字节：0 / 1B / 恰好 1MB（不算超）/ 1MB+1 / 恰好 16MB / 16MB+1
//   C. 分位：最近秩（nearest-rank）口径的 p50/p95/p99/max
//   D. 窗口与内存有界：环形缓冲覆盖最旧样本；5000 条样本后 samples<=window、路由 <= MAX_ROUTES、
//      byRoute 截断为前 10（+1 溢出桶）、快照序列化长度有界
//   E. 413 超限：overLimitCount 计数（字节数照记，因为「离上限多近」正是遥测要回答的）
//   F. reset：全部清零
//   G. 方法过滤 / 路由归一：GET/HEAD/DELETE 不记；query 剥掉；超长截断
//   H. >1MB 日志节流：同路由 60s 一条，不同路由各自独立（注入 now/log，不依赖真实时钟）
//   I. 非法输入不抛（NaN/负数/坏 log），遥测绝不影响写路径
//
// 运行：`node scripts/test-write-telemetry.mjs`（exit 0 = 全过；1 = 有断言失败）
// 零网络、零 DB、零文件写、不 import server/index.mjs（那会真的起服务）。
import {
  createWriteTelemetry,
  isWriteMethod,
  normalizeRoute,
  routeKeyOf,
  record,
  snapshot,
  reset,
} from '../server/shared/write-telemetry.mjs'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const KB = 1024
const MB = 1024 * 1024
const silent = () => {} // 静音日志（日志节流另在 H 段用注入 log 断言）

// ── A. 空快照：字段在、值 null（与 stateSize「字段在而值为 null = 今天没采」同款语义）──
console.log('\nA. 空快照字段形状')
{
  const t = createWriteTelemetry()
  const s = t.snapshot()
  check('A1 count/samples = 0', s.count === 0 && s.samples === 0, JSON.stringify(s))
  check('A2 分位为 null（不臆造 0）', s.p50 === null && s.p95 === null && s.p99 === null && s.max === null)
  check('A3 lastBytes/lastAt 为 null', s.lastBytes === null && s.lastAt === null)
  check('A4 超限计数为 0', s.over1mbCount === 0 && s.over16mbCount === 0 && s.overLimitCount === 0)
  check('A5 unit=bytes 且 window>=1', s.unit === 'bytes' && s.window >= 1)
  check('A6 byRoute 空数组、routesRetained=0', Array.isArray(s.byRoute) && s.byRoute.length === 0 && s.routesRetained === 0)
}

// ── B. 边界字节 ──────────────────────────────────────────────────────────────
console.log('\nB. 边界字节（0 / 1B / 1MB / 16MB）')
{
  const t = createWriteTelemetry({ log: silent })
  t.record('/api/state', 0)
  let s = t.snapshot()
  check('B1 0 字节也记（空写同样是事实）', s.count === 1 && s.lastBytes === 0 && s.max === 0 && s.p50 === 0)

  t.reset()
  t.record('/api/state', 1)
  s = t.snapshot()
  check('B2 1B：p50=p95=p99=max=1', s.p50 === 1 && s.p95 === 1 && s.p99 === 1 && s.max === 1)

  t.reset()
  t.record('/api/state', 1 * MB)
  s = t.snapshot()
  check('B3 恰好 1MiB 不算「超 1MB」（严格大于）', s.over1mbCount === 0, `over1mb=${s.over1mbCount}`)

  t.reset()
  t.record('/api/state', 1 * MB + 1)
  s = t.snapshot()
  check('B4 1MiB+1 → over1mbCount=1，字节照记', s.over1mbCount === 1 && s.lastBytes === MB + 1)

  t.reset()
  t.record('/api/state', 16 * MB)
  s = t.snapshot()
  check('B5 恰好 16MiB 不算「超 16MB」', s.over16mbCount === 0, `over16mb=${s.over16mbCount}`)

  t.reset()
  t.record('/api/state', 16 * MB + 1)
  s = t.snapshot()
  check('B6 16MiB+1 → over16mbCount=1', s.over16mbCount === 1)
}

// ── C. 分位：最近秩（nearest-rank）──────────────────────────────────────────
console.log('\nC. 分位（窗口内最近秩）')
{
  const t = createWriteTelemetry()
  for (let i = 1; i <= 10; i++) t.record('/api/state', i * 100)
  const s = t.snapshot()
  // n=10：p50 rank=ceil(0.5*10)=5 → 第 5 小=500；p95 rank=ceil(9.5)=10 → 1000；p99→10
  check('C1 10 样本 p50=500', s.p50 === 500, `p50=${s.p50}`)
  check('C2 10 样本 p95=1000', s.p95 === 1000, `p95=${s.p95}`)
  check('C3 10 样本 p99=1000、max=1000', s.p99 === 1000 && s.max === 1000, `p99=${s.p99} max=${s.max}`)

  const t2 = createWriteTelemetry()
  for (let i = 1; i <= 100; i++) t2.record('/api/state', i)
  const s2 = t2.snapshot()
  check('C4 100 样本 p50=50/p95=95/p99=99/max=100',
    s2.p50 === 50 && s2.p95 === 95 && s2.p99 === 99 && s2.max === 100,
    JSON.stringify({ p50: s2.p50, p95: s2.p95, p99: s2.p99, max: s2.max }))

  const t3 = createWriteTelemetry()
  t3.record('/api/state', 7)
  check('C5 单样本各分位 = 该样本', [ 'p50', 'p95', 'p99', 'max' ].every((k) => t3.snapshot()[k] === 7))
}

// ── D. 窗口与内存有界 ────────────────────────────────────────────────────────
console.log('\nD. 窗口/内存有界（环形缓冲 + 路由表上限）')
{
  const t = createWriteTelemetry({ window: 8 })
  for (let i = 1; i <= 100; i++) t.record('/api/state', i)
  const s = t.snapshot()
  // 窗口 = 最后 8 条 = 93..100：p50 rank=4 → 96；p95 rank=ceil(7.6)=8 → 100
  check('D1 samples 不超过 window', s.samples === 8, `samples=${s.samples}`)
  check('D2 count 累计不受窗口影响', s.count === 100, `count=${s.count}`)
  check('D3 分位只取窗口（覆盖最旧）', s.p50 === 96 && s.p95 === 100 && s.max === 100,
    JSON.stringify({ p50: s.p50, p95: s.p95, max: s.max }))
  check('D4 lastBytes = 最后一条', s.lastBytes === 100)

  // 5000 条样本 + 100 条不同路由：内存有界的三条断言
  const big = createWriteTelemetry()
  for (let i = 0; i < 5000; i++) big.record(i < 100 ? `/api/route-${i}?x=${i}` : '/api/state', i + 1)
  const bs = big.snapshot()
  check('D5 5000 条后 samples 仍 <= window', bs.samples <= bs.window && bs.samples === 512, `samples=${bs.samples}`)
  check('D6 路由表 <= 64 + 溢出桶', bs.routesRetained <= 65, `routesRetained=${bs.routesRetained}`)
  check('D7 byRoute 截断为前 10（+溢出桶）', bs.byRoute.length <= 11, `byRoute=${bs.byRoute.length}`)
  const json = JSON.stringify(bs)
  check('D8 快照序列化有界（<16KB）', json.length < 16 * 1024, `len=${json.length}`)
  check('D9 溢出桶出现（100 路由 > 64）', bs.byRoute.some((r) => r.route === '(other)'), JSON.stringify(bs.byRoute.map((r) => r.route)))
  check('D10 route 已剥 query', bs.byRoute.every((r) => !String(r.route).includes('?')), JSON.stringify(bs.byRoute.map((r) => r.route)))
}

// ── E. 413 超限（按放行线判，由调用方置 overLimit）──────────────────────────
console.log('\nE. 413 超限记录')
{
  const t = createWriteTelemetry({ window: 4, log: silent })
  t.record('/api/state', 20 * MB + 123, { overLimit: true })
  const s = t.snapshot()
  check('E1 overLimitCount=1 且字节数照记（离上限多近可查）', s.overLimitCount === 1 && s.lastBytes === 20 * MB + 123)
  check('E2 超限同时计入 over1mb/over16mb', s.over1mbCount === 1 && s.over16mbCount === 1)
  const t2 = createWriteTelemetry()
  t2.record('/api/state', 100)
  check('E3 普通成功写不计超限', t2.snapshot().overLimitCount === 0)
}

// ── F. reset ────────────────────────────────────────────────────────────────
console.log('\nF. reset 清零')
{
  const t = createWriteTelemetry({ window: 4, log: silent })
  t.record('/api/state', 2 * MB, { overLimit: true })
  t.record('/api/watchlists', 5)
  t.reset()
  const s = t.snapshot()
  check('F1 reset 后 count/samples/超限/路由全清零',
    s.count === 0 && s.samples === 0 && s.over1mbCount === 0 && s.overLimitCount === 0 &&
    s.routesRetained === 0 && s.byRoute.length === 0 && s.lastBytes === null && s.lastAt === null)
  check('F2 reset 后仍可继续记录', (t.record('/api/state', 9), t.snapshot().count === 1))
}

// ── G. 方法过滤 / 路由归一 ──────────────────────────────────────────────────
console.log('\nG. 方法过滤 / 路由归一')
{
  check('G1 isWriteMethod 只认 POST/PUT/PATCH',
    isWriteMethod('POST') && isWriteMethod('put') && isWriteMethod('Patch') &&
    !isWriteMethod('GET') && !isWriteMethod('HEAD') && !isWriteMethod('DELETE') && !isWriteMethod(undefined))
  check('G2 GET 返回 null（不记录）', routeKeyOf({ method: 'GET', url: '/api/health?x=1' }) === null)
  check('G3 POST 剥 query', routeKeyOf({ method: 'POST', url: '/api/state?foo=1&bar=2' }) === '/api/state')
  check('G4 PUT/PATCH 认', routeKeyOf({ method: 'PUT', url: '/api/watchlists' }) === '/api/watchlists' &&
    routeKeyOf({ method: 'PATCH', url: '/api/x' }) === '/api/x')
  check('G5 无 url → (unknown)', routeKeyOf({ method: 'POST' }) === '(unknown)')
  check('G6 超长路由截断到 200', normalizeRoute('/' + 'a'.repeat(500)).length === 200)
  check('G7 normalizeRoute 去 fragment', normalizeRoute('/api/x#frag') === '/api/x')

  // recordRequest：GET 不记、POST 记 + 剥 query
  const t = createWriteTelemetry()
  check('G8 recordRequest(GET) 返回 null 且不计数',
    t.recordRequest({ method: 'GET', url: '/api/health' }, 999) === null && t.snapshot().count === 0)
  const r = t.recordRequest({ method: 'POST', url: '/api/state?debug=1' }, 42)
  check('G9 recordRequest(POST) 记录且路由剥 query',
    r && r.route === '/api/state' && t.snapshot().lastBytes === 42, JSON.stringify(r))
}

// ── H. >1MB 日志节流（注入 now/log，不依赖真实时钟）──────────────────────────
console.log('\nH. >1MB 日志节流（同路由 60s 一条）')
{
  let nowMs = 1_000_000
  const lines = []
  const t = createWriteTelemetry({ now: () => nowMs, log: (l) => lines.push(l) })
  const r1 = t.record('/api/state', 2 * MB)
  check('H1 首次 >1MB 打一条日志', r1.logged === true && lines.length === 1, JSON.stringify(lines))
  check('H2 日志格式 route/bytes 可机读', /^\[write-telemetry\] route=\/api\/state bytes=2097152/.test(lines[0]), lines[0])

  nowMs += 10_000
  const r2 = t.record('/api/state', 3 * MB)
  check('H3 同路由 60s 内不再打（防刷屏）', r2.logged === false && lines.length === 1)

  nowMs += 51_000 // 累计 61s
  const r3 = t.record('/api/state', 4 * MB)
  check('H4 同路由 60s 后再打', r3.logged === true && lines.length === 2)

  const r4 = t.record('/api/watchlists', 2 * MB)
  check('H5 不同路由独立节流（立即打）', r4.logged === true && lines.length === 3)
  check('H6 413 日志带 overLimit=1', (() => {
    nowMs += 61_000
    t.record('/api/state', 20 * MB, { overLimit: true })
    return lines.at(-1).includes('overLimit=1')
  })(), lines.at(-1))

  const t2 = createWriteTelemetry({ now: () => 0, log: () => {} })
  const small = t2.record('/api/state', 900 * KB)
  check('H7 <1MB 不打日志', small.logged === false)
}

// ── I. 非法输入不抛（遥测是旁路，绝不影响写路径）─────────────────────────────
console.log('\nI. 非法输入不抛')
{
  const t = createWriteTelemetry({ log: () => { throw new Error('logger boom') } })
  let threw = false
  try {
    check('I1 NaN 字节归一为 0', t.record('/api/state', NaN).bytes === 0)
    check('I2 负数归一为 0', t.record('/api/state', -5).bytes === 0)
    check('I3 非字符串路由归一为 (unknown)', t.record(undefined, 1).route === '(unknown)')
    check('I4 logger 抛错被吞（record 正常返回）', t.record('/api/state', 2 * MB).logged === true)
  } catch { threw = true }
  check('I5 上述调用全程未抛到调用方', threw === false)
}

// ── J. 进程内单例导出面：record/snapshot/reset 可用（index.mjs 用同一实例）──
console.log('\nJ. 单例导出面')
{
  reset()
  record('/api/state', 123)
  const s = snapshot()
  check('J1 单例 record→snapshot 生效', s.count === 1 && s.lastBytes === 123)
  reset()
  check('J2 单例 reset 生效', snapshot().count === 0)
}

console.log(`\n${failures ? `FAIL: ${failures} 条断言未过` : 'PASS: 写面遥测单测全部通过（边界/分位/窗口有界/413/日志节流/reset/过滤）'}`)
process.exitCode = failures ? 1 : 0
