// 公网取数的 SSRF 边界：DNS 全结果校验、连接 IP 固定、逐跳重定向、流式字节上限。
// lookupFn/requestFn/allowNonStandardPorts 仅供隔离测试注入；生产调用均使用默认值。
import http from 'node:http'
import https from 'node:https'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

function ipv4Bytes(ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) return null
  const bytes = parts.map(Number)
  if (bytes.some((n) => !Number.isInteger(n) || n < 0 || n > 255) || parts.some((p) => !/^\d{1,3}$/.test(p))) return null
  return bytes
}

function inV4(bytes, base, prefix) {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const value = bytes.reduce((n, b) => ((n << 8) | b) >>> 0, 0)
  return (value & mask) >>> 0 === (base & mask) >>> 0
}

export function isPublicIpv4(ip) {
  const b = ipv4Bytes(ip)
  if (!b) return false
  const blocked = [
    [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8],
    [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24],
    [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
    [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
  ]
  return !blocked.some(([base, prefix]) => inV4(b, base, prefix))
}

function ipv6Groups(ip) {
  let value = String(ip).toLowerCase().split('%')[0]
  if (!value || (value.match(/::/g) ?? []).length > 1) return null
  if (value.includes('.')) {
    const at = value.lastIndexOf(':')
    const v4 = ipv4Bytes(value.slice(at + 1))
    if (!v4) return null
    value = `${value.slice(0, at)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const compressed = value.includes('::')
  const [head = '', tail = ''] = value.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  if ([...left, ...right].some((g) => !/^[\da-f]{1,4}$/.test(g))) return null
  const missing = 8 - left.length - right.length
  if ((!compressed && missing !== 0) || (compressed && missing < 1)) return null
  return [...left, ...Array(compressed ? missing : 0).fill('0'), ...right].map((g) => parseInt(g, 16))
}

export function isPublicIpv6(ip) {
  const g = ipv6Groups(ip)
  if (!g || g.length !== 8) return false
  // 保守只放 global unicast 2000::/3；环回、ULA、链路本地、NAT64、组播均不在此范围。
  if ((g[0] & 0xe000) !== 0x2000) return false
  // mapped IPv4、Teredo、6to4、documentation、benchmark、ORCHID 显式拒绝。
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return false
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 2 || g[1] === 0x0db8)) return false
  if (g[0] === 0x2001 && ((g[1] >= 0x10 && g[1] <= 0x1f) || (g[1] >= 0x20 && g[1] <= 0x2f))) return false
  if (g[0] === 0x2002 || g[0] === 0x3fff) return false
  return true
}

export function isPublicIp(ip, family = isIP(ip)) {
  return Number(family) === 6 ? isPublicIpv6(ip) : Number(family) === 4 ? isPublicIpv4(ip) : false
}

function securityError(message, code = 'UNSAFE_URL') {
  const err = new Error(message)
  err.code = code
  return err
}

function abortError() {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  err.code = 'ABORT_ERR'
  return err
}

export async function resolvePublicHttpUrl(rawUrl, { lookupFn = dnsLookup, allowNonStandardPorts = false } = {}) {
  let url
  try { url = new URL(rawUrl) } catch { throw securityError('invalid url', 'INVALID_URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw securityError(`disallowed scheme: ${url.protocol}`, 'DISALLOWED_SCHEME')
  if (url.username || url.password) throw securityError('URL credentials are not allowed', 'URL_CREDENTIALS')
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  if (!allowNonStandardPorts && ((url.protocol === 'http:' && port !== 80) || (url.protocol === 'https:' && port !== 443))) {
    throw securityError(`disallowed port: ${port}`, 'DISALLOWED_PORT')
  }
  let addresses
  if (isIP(hostname)) addresses = [{ address: hostname, family: isIP(hostname) }]
  else {
    try { addresses = await lookupFn(hostname, { all: true, verbatim: true }) }
    catch { throw securityError(`dns lookup failed: ${hostname}`, 'DNS_FAILED') }
  }
  if (!Array.isArray(addresses) || !addresses.length) throw securityError(`dns lookup empty: ${hostname}`, 'DNS_FAILED')
  for (const item of addresses) {
    if (!item || !isPublicIp(item.address, item.family)) throw securityError(`blocked private/reserved host: ${hostname}`, 'PRIVATE_ADDRESS')
  }
  url.hash = ''
  return { url, hostname, port, addresses, address: addresses[0].address, family: Number(addresses[0].family) }
}

export async function assertPublicHttpUrl(rawUrl, options) {
  return (await resolvePublicHttpUrl(rawUrl, options)).url
}

function requestPinned(validated, options = {}) {
  const { signal, body = null } = options
  if (signal?.aborted) return Promise.reject(signal.reason ?? abortError())
  const { url, hostname, port, address, family } = validated
  const headers = Object.fromEntries(new Headers(options.headers ?? {}).entries())
  headers.host = url.host
  if (body != null && !headers['content-length']) headers['content-length'] = Buffer.byteLength(body)
  const requestOptions = {
    protocol: url.protocol,
    method: options.method ?? 'GET',
    // hostname 是已经验证的 IP；lookup 再固定一次，覆盖自定义 agent/解析器也不能触发第二次 DNS。
    hostname: address,
    address,
    family,
    port,
    path: `${url.pathname}${url.search}`,
    headers,
    servername: isIP(hostname) ? '' : hostname,
    agent: false,
    lookup: (_host, _options, callback) => callback(null, address, family),
  }
  return new Promise((resolve, reject) => {
    let request
    let incoming = null
    let settled = false
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const onAbort = () => {
      const reason = signal.reason ?? abortError()
      incoming?.destroy(reason)
      request?.destroy(reason)
      if (!settled) { settled = true; reject(reason); cleanup() }
    }
    try {
      const transport = options.requestFn ?? ((protocol, opts) => (protocol === 'https:' ? https : http).request(opts))
      request = transport(url.protocol, requestOptions)
    } catch (err) { reject(err); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.once('error', (err) => {
      if (!settled) { settled = true; reject(err) }
      cleanup()
    })
    request.once('response', (res) => {
      incoming = res
      settled = true
      const response = {
        status: res.statusCode ?? 0,
        statusText: res.statusMessage ?? '',
        ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
        headers: new Headers(res.headers),
        body: res,
        url: url.toString(),
      }
      res.once('end', cleanup)
      res.once('close', cleanup)
      resolve(response)
    })
    if (body != null) request.write(body)
    request.end()
  })
}

// 单次请求：返回值故意不实现无界 text()/json()，调用方必须走 readResponseText。
export async function secureFetch(rawUrl, options = {}) {
  const validated = await resolvePublicHttpUrl(rawUrl, options)
  if (options.signal?.aborted) throw options.signal.reason ?? abortError()
  return requestPinned(validated, options)
}

export function cancelSecureResponse(response) {
  try { response?.body?.destroy() } catch { /* already closed */ }
}

export async function secureFetchWithRedirects(rawUrl, options = {}) {
  const { maxRedirects = 5, ...requestOptions } = options
  let current = rawUrl
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await secureFetch(current, requestOptions)
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    const location = response.headers.get('location')
    if (!location) return response
    cancelSecureResponse(response)
    try { current = new URL(location, current).toString() }
    catch { throw securityError('invalid redirect location', 'INVALID_URL') }
    if (hop === maxRedirects) throw securityError('too many redirects', 'TOO_MANY_REDIRECTS')
    if (response.status === 303) {
      requestOptions.method = 'GET'
      requestOptions.body = null
    }
  }
  throw securityError('too many redirects', 'TOO_MANY_REDIRECTS')
}

export async function readResponseText(response, { maxBytes = 1024 * 1024, signal } = {}) {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 1))
  const length = response?.headers?.get?.('content-length')
  if (length != null && /^\d+$/.test(length.trim()) && Number(length) > limit) {
    cancelSecureResponse(response)
    throw securityError(`response body too large; max ${limit} bytes`, 'RESPONSE_TOO_LARGE')
  }
  if (signal?.aborted) { cancelSecureResponse(response); throw signal.reason ?? abortError() }
  const body = response?.body
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') throw new TypeError('response body is not a stream')
  const onAbort = () => body.destroy(signal.reason ?? abortError())
  signal?.addEventListener('abort', onAbort, { once: true })
  const chunks = []
  let bytes = 0
  try {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > limit) {
        body.destroy() // 不继续等完整响应，也不在内存保留超限 chunk。
        throw securityError(`response body too large; max ${limit} bytes`, 'RESPONSE_TOO_LARGE')
      }
      chunks.push(buffer)
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

// GET 的正常 req.close 不等于断连，因此只观察 res。finish/end 后清理；提前 close
// 且尚未 writableEnded 才 abort。返回 dispose 供同步拒绝路径主动解除监听。
export function responseAbortSignal(res) {
  const controller = new AbortController()
  const dispose = () => {
    res.off('close', onClose)
    res.off('error', onError)
    res.off('finish', dispose)
  }
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    dispose()
  }
  const onError = () => {
    if (!res.writableEnded) controller.abort(new Error('response failed'))
    dispose()
  }
  res.once('close', onClose)
  res.once('error', onError)
  res.once('finish', dispose)
  return { signal: controller.signal, dispose }
}

const BODY_REJECTS_CONNECTION = Symbol('blueline.bodyRejectsConnection')

// 读取前拒绝时请求体仍未消费；统一 send 据此前加 Connection: close 并在 finish 后收尾。
export function requestBodyRejectsConnection(req) {
  return req?.[BODY_REJECTS_CONNECTION] === true
}

function bodyRejection(req, message, statusCode, code, bytes) {
  req.shouldKeepAlive = false
  req[BODY_REJECTS_CONNECTION] = true
  const err = new Error(message)
  err.statusCode = statusCode
  err.code = code
  if (bytes !== undefined) err.bytes = bytes
  return err
}

export async function readRequestBody(req, { maxBytes }) {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 1))
  const declared = req?.headers?.['content-length']
  if (declared !== undefined) {
    const text = Array.isArray(declared) ? '' : String(declared).trim()
    if (!/^\d+$/.test(text)) throw bodyRejection(req, 'invalid Content-Length', 400, 'INVALID_CONTENT_LENGTH')
    if (BigInt(text) > BigInt(limit)) {
      throw bodyRejection(req, `Request body too large; max ${limit} bytes`, 413, 'BODY_TOO_LARGE')
    }
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > limit) throw bodyRejection(req, `Request body too large; max ${limit} bytes`, 413, 'BODY_TOO_LARGE', bytes)
    chunks.push(buffer)
  }
  return { raw: Buffer.concat(chunks, bytes).toString('utf8'), bytes }
}
