// LLM 并发闸选择的回归测试（全面体检 两个坑）。
//
// 被测行为（真实模块 + 真实 HTTP，非单测桩）：
//   `deepseekOnce` 选并发池的判据必须是「**本次调用的有效 model** 是不是 pro 档那个模型」，
//   而不是「谁在调」（预测类传 model / 回填类不传 model）。
//
// 为什么必须锁（两个坑都已在体检中实测）：
//   ① 原判据引用了 `cfg()` 里**不存在**的键 ⇒ 右侧恒 undefined ⇒ 谓词恒 false
//      ⇒ **pro 闸是死代码**，`deepseekProSem()` 永不执行。
//   ② 只补键、仍按调用方选池 ⇒ 本仓 `DEEPSEEK_MODEL` 与 `DEEPSEEK_PREDICTION_MODEL`
// **同值**（维护 确定：预测与回填都只用 flash），于是两条路径分别命中
//      pro 闸与 flash 闸，**各拿一个独立的 400 槽池**、而 2000 槽的 flash 池无人使用 ——
//      两者打的是同一个上游模型，容量本该共享，按调用方切池等于凭空把可用并发砍到 400。
//
// 断言方式：把 `DEEPSEEK_MAX_CONCURRENCY` 与 `DEEPSEEK_PRO_MAX_CONCURRENCY` 设成**互不相同**
//   的小值（2 与 7），对假上游并发发 6 个请求，读回「上游侧观测到的最大同时在飞数」：
//     · 共用一个池 → 观测值 = 该池上限
//     · 各自一池   → 观测值 = 两池之和（> 任一池上限）
//   这比断言内部符号存在与否强得多：测的是线上真正生效的容量。
//
// 运行：node scripts/test-llm-gate-selection.mjs
process.env.DEEPSEEK_API_KEY = 'test-key'
process.env.ARK_API_KEY = ''            // 关掉 Doubao 兜底，避免重试路径污染计数
process.env.LLM_PARALLEL = '0'          // 关掉轮询分摊，全部走 DeepSeek
process.env.DEEPSEEK_MAX_CONCURRENCY = '2'
process.env.DEEPSEEK_PRO_MAX_CONCURRENCY = '7'
process.env.DEEPSEEK_MODEL = 'fake-flash'          // 默认模型（回填类不传 model 时用它）
process.env.DEEPSEEK_PREDICTION_MODEL = 'fake-flash' // 与上面同值 = 「都只用 flash」的现状
delete process.env.DEEPSEEK_BASE_URL

import { createServer } from 'node:http'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── 假 DeepSeek：统计同时在飞峰值，并记录每次请求带来的 model ──────────────────
let inFlight = 0
let peak = 0
const seenModels = []
const server = createServer((req, res) => {
  if (req.method !== 'POST') { res.writeHead(405).end(); return }
  let body = ''
  req.on('data', (d) => { body += d })
  req.on('end', () => {
    try { seenModels.push(JSON.parse(body).model) } catch { seenModels.push(null) }
    inFlight++
    if (inFlight > peak) peak = inFlight
    setTimeout(() => {
      inFlight--
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    }, 250)
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}`

// env 全部就位后再 import（llm.mjs 顶层调 loadEnv()，且闸是懒加载单例）
const { llmJSON } = await import('../server/shared/llm.mjs')
const { LIMITS } = await import('../server/shared/limits.mjs')

console.log('配置：DEEPSEEK_MODEL = DEEPSEEK_PREDICTION_MODEL = "fake-flash"')
console.log(`      flash 池上限 = ${LIMITS.llm.deepseekMaxConcurrency} · pro 池上限 = ${LIMITS.llm.deepseekProMaxConcurrency}`)
console.log(`      pro 档判据模型 = ${JSON.stringify(LIMITS.llm.deepseekProModel)}\n`)

// ── 场景 A：同值模型 ⇒ 两条路径必须共用 flash 池（上限 2）────────────────────
const N = 6
const jobs = []
for (let i = 0; i < N; i++) {
  // 奇数走「预测类」（显式传 predictionModel），偶数走「回填类」（不传 model）
  const asPrediction = i % 2 === 1
  jobs.push(llmJSON('sys', `u${i}`, null, asPrediction ? { model: LIMITS.llm.predictionModel } : {}))
}
await Promise.allSettled(jobs)

check('两条路径都真的打到了上游', seenModels.length === N, `实际 ${seenModels.length} 次`)
check('上游只见到 flash 模型（无 pro 流量）',
  seenModels.every((m) => m === 'fake-flash'), JSON.stringify([...new Set(seenModels)]))
check(`★ 同值模型下**共用一个池**：峰值同时在飞 = flash 池上限 ${LIMITS.llm.deepseekMaxConcurrency}`,
  peak === LIMITS.llm.deepseekMaxConcurrency,
  `实测峰值 ${peak}（各自一池会是 ${LIMITS.llm.deepseekMaxConcurrency + LIMITS.llm.deepseekProMaxConcurrency}，按调用方误选 pro 池则是 ${LIMITS.llm.deepseekProMaxConcurrency}）`)

// ── 场景 B：换成真 pro 名 ⇒ 预测类应独占 pro 池（上限 7），回填类留在 flash 池 ──
// 直接改 process.env 不生效（limits 已求值），改用调度标记：把「预测模型」指向 pro 档名，
// 通过显式传 model 模拟「predictionModel 已改成 pro」的那一天。
peak = 0
inFlight = 0
seenModels.length = 0
const proName = LIMITS.llm.deepseekProModel
const jobsB = []
for (let i = 0; i < 8; i++) jobsB.push(llmJSON('sys', `p${i}`, null, { model: proName }))
await Promise.allSettled(jobsB)

check('传 pro 档模型名时，上游确实收到该模型',
  seenModels.every((m) => m === proName), JSON.stringify([...new Set(seenModels)]))
check(`★ 传 pro 档模型名时走 **pro 池**：峰值 = pro 池上限 ${LIMITS.llm.deepseekProMaxConcurrency}`,
  peak === LIMITS.llm.deepseekProMaxConcurrency,
  `实测峰值 ${peak}`)

server.close()
console.log(failures ? `\nFAIL ❌  ${failures} 条断言未过` : '\nPASS ✅  全部断言通过')
process.exit(failures ? 1 : 0)
