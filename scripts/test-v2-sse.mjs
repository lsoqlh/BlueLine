// ci-exempt: 需本机 8787 活服务（SSE 长连接）；无服务时由 npm run test:sse 单独执行
// V2 SSE smoke test: verifies the stream endpoint opens and sends the initial retry.
import http from 'node:http'

const PORT = Number(process.env.BLUE_LINE_V2_PORT ?? 8787)
const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/v2/stream' }, (res) => {
  if (res.statusCode !== 200) {
    console.error('FAIL expected 200, got ' + res.statusCode)
    process.exit(1)
  }
  let text = ''
  res.on('data', (chunk) => {
    text += chunk.toString()
    if (text.includes('retry: 5000')) {
      console.log('  ok  v2 sse stream opened and sent retry')
      req.destroy()
      process.exit(0)
    }
  })
  res.on('end', () => {
    console.error('FAIL stream ended before retry')
    process.exit(1)
  })
})
req.on('error', (err) => {
  console.error('V2 SSE test error:', err)
  process.exit(1)
})
setTimeout(() => {
  console.error('FAIL stream did not send retry within 10s')
  process.exit(1)
}, 10000).unref()
