#!/usr/bin/env node
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = mkdtempSync(join(REPO, '.tmp-security-core-'))
process.env.BLUE_LINE_DB_FILE = join(TMP, 'unused.sqlite')
process.env.BLUE_LINE_PROGRESS_GLOBAL_MAX = '2'
process.env.BLUE_LINE_PROGRESS_PER_IP_MAX = '1'
process.env.BLUE_LINE_PROGRESS_MAX_BUFFERED_BYTES = '1024'
process.env.BLUE_LINE_PROGRESS_HEARTBEAT_MS = '100'
process.env.SERVER_CRON_ENABLED = '0'

let failures = 0
let checks = 0
function check(name, condition, detail = '') {
  checks++
  if (condition) console.log(`  OK   ${name}`)
  else { failures++; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
function section(name) { console.log(`\n── ${name}`) }
const tick = () => new Promise((resolve) => setImmediate(resolve))

const {
  secureFetch, secureFetchWithRedirects, resolvePublicHttpUrl, readResponseText,
  readRequestBody, responseAbortSignal, requestBodyRejectsConnection,
} = await import('../server/shared/security-fetch.mjs')
const { subscribeProgressClient, emitProgress, progressStats } = await import('../server/pipeline.mjs')
const { joinMarketSnapshotFlight, marketSnapshotFlightStats } = await import('../server/modules/collect/market-cache.mjs')

class FakeRes extends EventEmitter {
  constructor() {
    super()
    this.writableLength = 0
    this.writableEnded = false
    this.destroyed = false
    this.frames = []
  }
  writeHead() { return this }
  write(chunk) { this.frames.push(String(chunk)); this.writableLength += Buffer.byteLength(chunk); return true }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close') } }
}
function fakeReq(ip = '203.0.113.10') { const req = new EventEmitter(); req.headers = { 'x-forwarded-for': ip }; return req }

let mock
let largeThird = false
try {
  section('SSE：多 ID 全局/每 IP 准入、背压与断连清理')
  const r1 = new FakeRes(), r2 = new FakeRes(), rSameIp = new FakeRes(), rGlobal = new FakeRes()
  const q1 = fakeReq('198.51.100.1'), q2 = fakeReq('198.51.100.2')
  const id1 = 'job-core-0001', id2 = 'job-core-0002'
  check('第一条旧 SSE 准入', subscribeProgressClient(q1, r1, id1, '198.51.100.1').ok)
  const perIp = subscribeProgressClient(fakeReq(), rSameIp, 'job-core-other', '198.51.100.1')
  check('负控：同 IP 第二条被拒且不注册', !perIp.ok && perIp.status === 429 && progressStats().clients === 1)
  check('不同 ID/IP 第二条准入', subscribeProgressClient(q2, r2, id2, '198.51.100.2').ok)
  const globalReject = subscribeProgressClient(fakeReq(), rGlobal, 'job-core-third', '198.51.100.3')
  check('多 ID 打满全局后第三条被拒', !globalReject.ok && globalReject.status === 429 && progressStats().clients === 2)
  check('连接与心跳均有独立计数', progressStats().ids === 2 && progressStats().heartbeats === 2)
  r1.writableLength = 1025
  emitProgress(id1, { phase: 'overflow' })
  check('writableLength 超限立即回收并销毁', r1.destroyed && progressStats().clients === 1 && progressStats().heartbeats === 1)
  check('空 ID/定时器无残留，负控其他 ID 存活', progressStats().ids === 1 && !r2.destroyed && r1.listenerCount('close') === 0 && q1.listenerCount('close') === 0)
  q2.emit('close')
  check('req close 与 res close 共用幂等清理', progressStats().clients === 0 && progressStats().ids === 0 && progressStats().ips === 0 && progressStats().heartbeats === 0)
  r2.emit('close')
  check('负控：重复 close 不产生负计数', progressStats().clients === 0 && progressStats().ips === 0)

  section('安全 HTTP：DNS、pin IP、Host/SNI 与重定向')
  await assert.rejects(() => resolvePublicHttpUrl('http://127.0.0.1/'), (e) => e.code === 'PRIVATE_ADDRESS')
  check('直挂 loopback 在发起请求前拒绝', true)
  await assert.rejects(() => resolvePublicHttpUrl('http://public.example:8080/'), (e) => e.code === 'DISALLOWED_PORT')
  check('生产默认拒绝非标端口', true)
  let requestCalled = false
  await assert.rejects(() => secureFetch('http://mixed.example/', {
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
    requestFn: () => { requestCalled = true; throw new Error('must not connect') },
  }), (e) => e.code === 'PRIVATE_ADDRESS')
  check('DNS 全结果含私网即拒绝且零连接', !requestCalled)

  const hits = []
  mock = http.createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/redirect-private') {
      res.writeHead(302, { Location: `http://127.0.0.1:${mock.address().port}/secret` })
      res.end(); return
    }
    if (req.url === '/redirect-relative') { res.writeHead(302, { Location: '/ok' }); res.end(); return }
    if (req.url === '/large') {
      largeThird = false
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('1234')
      const timers = []
      res.on('finish', () => { largeThird = true })
      timers.push(setTimeout(() => {
        res.write('56789')
        timers.push(setTimeout(() => { res.end('9') }, 60))
      }, 10))
      res.on('close', () => timers.forEach(clearTimeout))
      return
    }
    if (req.url === '/declared') { res.writeHead(200, { 'Content-Length': '100' }); res.end('short'); return }
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok')
  })
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
  const port = mock.address().port
  let captured
  let dnsCalls = 0
  const lookupFn = async () => {
    dnsCalls++
    if (dnsCalls > 1) return [{ address: '127.0.0.1', family: 4 }]
    return [{ address: '93.184.216.34', family: 4 }]
  }
  const requestFn = (_protocol, opts) => {
    captured = opts
    return http.request({ ...opts, protocol: 'http:', hostname: '127.0.0.1', lookup: undefined, servername: '' })
  }
  const pinned = await secureFetch(`https://public.example:${port}/ok`, { allowNonStandardPorts: true, lookupFn, requestFn })
  check('pin 后读取公网域名的受控 loopback 响应', await readResponseText(pinned, { maxBytes: 2 }) === 'ok')
  check('实际 hostname 固定已验证 IP，DNS 不二次解析', captured.hostname === '93.184.216.34' && dnsCalls === 1)
  check('Host 与 SNI 保留原 hostname', captured.headers.host === `public.example:${port}` && captured.servername === 'public.example')
  const pinnedLookup = await new Promise((resolve, reject) => captured.lookup('rebind.example', {}, (e, address, family) => e ? reject(e) : resolve({ address, family })))
  check('lookup 回调仍返回已验证 IP', pinnedLookup.address === '93.184.216.34' && pinnedLookup.family === 4)
  await assert.rejects(() => secureFetchWithRedirects(`http://public.example:${port}/redirect-private`, {
    allowNonStandardPorts: true,
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    requestFn,
  }), (e) => e.code === 'PRIVATE_ADDRESS')
  await tick()
  check('重定向 loopback 拒绝且 secret 未执行', !hits.includes('/secret'))
  const relative = await secureFetchWithRedirects(`http://public.example:${port}/redirect-relative`, {
    allowNonStandardPorts: true,
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    requestFn,
  })
  check('负控：相对重定向到公网原 host 正常', await readResponseText(relative, { maxBytes: 2 }) === 'ok')

  section('响应流：Content-Length 预检与 chunk 硬上限')
  await assert.rejects(async () => readResponseText(await secureFetch(`http://public.example:${port}/declared`, {
    allowNonStandardPorts: true, lookupFn: async () => [{ address: '93.184.216.34', family: 4 }], requestFn,
  }), { maxBytes: 8 }), (e) => e.code === 'RESPONSE_TOO_LARGE')
  check('声明长度超限立即取消响应', true)
  await assert.rejects(async () => readResponseText(await secureFetch(`http://public.example:${port}/large`, {
    allowNonStandardPorts: true, lookupFn: async () => [{ address: '93.184.216.34', family: 4 }], requestFn,
  }), { maxBytes: 8 }), (e) => e.code === 'RESPONSE_TOO_LARGE')
  await new Promise((resolve) => setTimeout(resolve, 100))
  check('chunk 合计超限立即中止，未等待第三 chunk/完整响应', !largeThird)

  section('请求体：非法/虚报长度、chunked 超限与精确边界')
  function bodyReq(chunks, length) {
    let read = false
    const req = new Readable({ read() { read = true; for (const c of chunks) this.push(c); this.push(null) } })
    req.headers = length === undefined ? {} : { 'content-length': length }
    return { req, wasRead: () => read }
  }
  let item = bodyReq(['{}'], 'x')
  await assert.rejects(() => readRequestBody(item.req, { maxBytes: 8 }), (e) => e.statusCode === 400 && e.code === 'INVALID_CONTENT_LENGTH')
  check('非法 Content-Length = 400 且读取前拒绝', !item.wasRead())
  check('非法 Content-Length 标记拒收并禁用 keep-alive', requestBodyRejectsConnection(item.req) && item.req.shouldKeepAlive === false)
  item = bodyReq(['{}'], '9')
  await assert.rejects(() => readRequestBody(item.req, { maxBytes: 8 }), (e) => e.statusCode === 413 && e.code === 'BODY_TOO_LARGE')
  check('虚报大 Content-Length = 413 且读取前拒绝', !item.wasRead())
  check('预检超限标记拒收并禁用 keep-alive', requestBodyRejectsConnection(item.req) && item.req.shouldKeepAlive === false)
  item = bodyReq(['1234', '56789'])
  await assert.rejects(() => readRequestBody(item.req, { maxBytes: 8 }), (e) => e.statusCode === 413 && e.bytes === 9)
  check('chunked 实际累计超限 = 413', true)
  check('chunked 超限标记拒收并禁用 keep-alive', requestBodyRejectsConnection(item.req) && item.req.shouldKeepAlive === false)
  item = bodyReq(['1234', '5678'], '8')
  const exact = await readRequestBody(item.req, { maxBytes: 8 })
  check('负控：精确等于上限可读且内容不变', exact.raw === '12345678' && exact.bytes === 8)
  check('负控：正常请求体无拒收标记且保留 keep-alive', !requestBodyRejectsConnection(item.req) && item.req.shouldKeepAlive !== false)

  section('snapshots：共享 flight 与正常 res.end 负控')
  let calls = 0, upstreamSignal, release
  const pending = new Promise((resolve) => { release = resolve })
  const c1 = new AbortController(), c2 = new AbortController()
  const task = (signal) => { calls++; upstreamSignal = signal; return pending }
  const p1 = joinMarketSnapshotFlight('ZZTEST1.AX', c1.signal, task)
  const p2 = joinMarketSnapshotFlight('ZZTEST1.AX', c2.signal, task)
  await tick()
  check('同 symbol 只创建一个上游 flight', calls === 1 && marketSnapshotFlightStats().waiters === 2)
  c1.abort()
  const first = await p1
  check('首个等待者断连只退出自己，不误 abort 共享上游', first.aborted && !upstreamSignal.aborted && marketSnapshotFlightStats().waiters === 1)
  release({ ok: true, snap: { price: 42 } })
  const second = await p2
  await tick()
  check('负控：另一等待者仍收到结果，flight 最终清空', second.ok && second.snap.price === 42 && marketSnapshotFlightStats().active === 0)
  const c3 = new AbortController()
  let lastSignal
  const p3 = joinMarketSnapshotFlight('ZZTEST2.AX', c3.signal, (signal) => {
    lastSignal = signal
    return new Promise(() => {})
  })
  await tick(); c3.abort()
  await p3
  check('最后等待者断连才取消共享上游', lastSignal.aborted)
  await tick()
  class EndRes extends EventEmitter { constructor() { super(); this.writableEnded = false } }
  const normalRes = new EndRes()
  const normal = responseAbortSignal(normalRes)
  normalRes.writableEnded = true
  normalRes.emit('finish'); normalRes.emit('close')
  check('负控：正常 res.end/finish 后 close 不 abort', !normal.signal.aborted)
  const earlyRes = new EndRes()
  const early = responseAbortSignal(earlyRes)
  earlyRes.emit('close')
  check('提前 close 且未 writableEnded 会 abort', early.signal.aborted)
} catch (err) {
  failures++
  console.error('  FAIL 未捕获测试异常：', err?.stack ?? err)
} finally {
  if (mock) {
    mock.closeAllConnections?.()
    await new Promise((resolve) => mock.close(resolve))
  }
  rmSync(TMP, { recursive: true, force: true })
}
console.log(`\ncore security checks=${checks} failures=${failures}`)
process.exitCode = failures ? 1 : 0
