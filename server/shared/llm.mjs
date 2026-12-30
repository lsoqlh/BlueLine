// LLM 调用层（从 index.mjs 拆出）。
//
// 设计：
//   - DeepSeek 与 Doubao 两个 provider 各自有独立并发信号量（deepseekSem / doubaoSem），
//     一个 provider 被打满/限流不会挡住另一个。
//   - llmJSON() 把同时发起的 N 个请求**分摊**给两个 provider：用一个模块级轮询计数器，
//     第 1、3、5… 个请求分给 DeepSeek，第 2、4、6… 个分给 Doubao——并发批里大致前一半
//     走 DeepSeek、后一半走 Doubao。每个请求只调一个 provider（不会两个都调），花费不翻倍；
//     两个 provider 的并发闸各自独立，所以两边真正并行跑。某个 provider 请求失败时，才
//     降级到另一个 provider 重试（高可用）。LLM_PARALLEL=0 可退回"DeepSeek 优先、失败才
//     降级 Doubao"的旧串行行为。
//   - 默认已关（limits.parallel=false，DeepSeek 优先、失败才兜底，Doubao 是纯 failover 通道）；
//     LLM_PARALLEL=1 可开回竞速分摊。
//
// 用量统计通过 onUsage(provider, usage) 回调交回 index.mjs（日预算/成本/余额跑道在那边）。

import { LIMITS } from './limits.mjs'

// LLM_DEBUG（被闸price概率观测）：开（=1）时把每个 LLM 请求的
// raw 输出（解析前）打到日志，供校准「模型给的概率 vs 置信闸门」。默认关，不污染正常
// 日志。与 cfg() 同理在调用时读 process.env（惰性），避免 import 求值早于 loadEnv。
function llmDebug() {
  return process.env.LLM_DEBUG === '1'
}

// 配置在调用时读 process.env（惰性）：ES module 的 import 在 index.mjs 的 loadEnv()
// 之前求值，若在模块顶层读 .env 变量会读不到本地 .env。
function cfg() {
  return {
    deepseekKey: process.env.DEEPSEEK_API_KEY ?? '',
    deepseekModel: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
    // 并发闸选择用的模型名真源（见下方 deepseekOnce 的 isPro）。**不在此复制默认值**：
    // `deepseekProModel` 与 `predictionModel` 都直接引用 `LIMITS`（本仓旋钮单一来源），
    // 复制默认值会再造一个会漂移的第二真源。
    deepseekProModel: LIMITS.llm.deepseekProModel,
    predictionModel: LIMITS.llm.predictionModel,
    // 视觉（PDF 扫描件 OCR 兜底）：DeepSeek 视觉仅存为备胎（实测模型不读图，
    // 见 llmVisionJson 头注释）；默认 Doubao，model 名写配置不硬编码（规范）。
    deepseekVisionModel: process.env.DEEPSEEK_VISION_MODEL ?? 'deepseek-v4-flash-vision-exp',
    deepseekBase: (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/$/, ''),
    arkKey: process.env.ARK_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN ?? '',
    // ⚠ 端点路径根因：正确 base = `https://ark.cn-beijing.volces.com/api/plan`
    // （Anthropic 兼容），本链路拼 `${arkBase}/v1/messages`。**旧默认 `/api/compatible` 是错的**：
    // 错误路径实测返回 **401 AuthenticationError（不是 404）**——响应形态与"key 无效"无法区分、
    // 误导性极强，致使 Doubao 兜底自 **此后静默失效整整一个月**（每次兜底都 401、
    // 被误判为 key 失效），直到 `/api/health` 新增 `llmFallback` 字段才首次暴露。
    // 正确地址由实测（`/api/plan/v1/messages` 用 x-api-key + anthropic-version
    // 与现行请求形状一致，实测 200）给出；根因是**路径**而非 key（ARK_API_KEY 与 datapro 同值
    // 属同一 plan 的设计）。**再改此默认值前先实测，勿凭文档直觉回填旧路径。**
    arkBase: (process.env.ARK_BASE_URL ?? 'https://ark.cn-beijing.volces.com/api/plan').replace(/\/$/, ''),
    arkModel: process.env.ARK_MODEL ?? 'doubao-seed-evolving',
    // 视觉走 Ark OpenAI 兼容端点（`${arkVisionBase}/chat/completions`），与文本 Anthropic 兼容
    // `/api/plan/v1/messages` 分端点（视觉 content 数组形态只有 v3 有，规范）。
    // ⚠ 端点路径根因：正确 base = `https://ark.cn-beijing.volces.com/api/plan/v3`
    // （= 文本 plan 前缀 + OpenAI 兼容 `/v3`）；**旧默认 `/api/v3` 是错的**，同样实测返回
    // **401 AuthenticationError（不是 404）**，与文本侧同一个坑（详见上方 arkBase 注释）。
    // 默认模型 = 实测可用的 seed-2.1 turbo；选型 seed-1.6-vision
    // （250815）该 key 下正在停用（404 不可调用），详见 llmVisionJson 头注释。
    arkVisionBase: (process.env.ARK_V3_BASE_URL ?? 'https://ark.cn-beijing.volces.com/api/plan/v3').replace(/\/$/, ''),
    arkVisionModel: process.env.ARK_VISION_MODEL ?? 'doubao-seed-2-1-turbo-260628',
    // 每个 provider 各自的并发闸。旋钮集中在 limits.mjs。
    // DeepSeek 侧 flash/pro 两闸独立（提速：flash 2000 / pro 400）：
    // 预测走 pro 模型不挤占回填/结构化（flash）的并发额度。
    deepseekMax: LIMITS.llm.deepseekMaxConcurrency,
    deepseekProMax: LIMITS.llm.deepseekProMaxConcurrency,
    doubaoMax: LIMITS.llm.doubaoMaxConcurrency,
    // 分摊开关：LLM_PARALLEL=0 时只先跑 DeepSeek，失败才降级 Doubao（旧串行行为）。
    // 默认已关闭（limits.mjs），DeepSeek 优先；LLM_PARALLEL=1 才轮流分给两个 provider。
    parallel: LIMITS.llm.parallel,
  }
}

// ── 只读端点快照（观测面，`/api/health` 的 `llmEndpoints`）──────────
// 什么需要：→09-16 兜底静默失效一个月的根因是**端点路径写错**，而错误路径
// 返回 **401（不是 404）**——仅凭错误码分不清「路径错」与「key 错」（key 反而是唯一正常
// 的一环）。把**当前生效**的路径摆到健康面上，这类问题日后一眼可见。
// 纪律：取值**只经 cfg()**（本文件唯一真源），**不得在此另写一份默认值常量**——否则又是
// 「两处各写一份」，下次改一处漏一处照样静默失效。
// 形状：只取 URL 的 `host` + `pathname`（username/password/search/hash 一律丢弃 ⇒ 天然
// 不含 query 与凭据）；纯读、无副作用、不发任何请求；不参与、不改变任何现有调用逻辑。
function endpointParts(base, suffix) {
  try {
    const u = new URL(base)
    const path = u.pathname.replace(/\/$/, '')
    return { host: u.host, path: path || '/', requestPath: `${path}${suffix}` }
  } catch {
    // base 非法（env 写坏）时如实报错态，不让健康面凭空消失
    return { host: 'invalid-base', path: null, requestPath: null }
  }
}

/** 当前生效的 Ark 端点快照（供 /api/health 的 llmEndpoints 消费）：host + path + model，无密钥。 */
export function llmEndpointSnapshot() {
  const c = cfg()
  return {
    text: { ...endpointParts(c.arkBase, '/v1/messages'), model: c.arkModel, api: 'anthropic-messages' },
    vision: { ...endpointParts(c.arkVisionBase, '/chat/completions'), model: c.arkVisionModel, api: 'openai-compatible' },
    note: 'host/path 取自 llm.mjs 的 cfg()（唯一真源，不含 query/凭据）；正确 = 文本 /api/plan、视觉 /api/plan/v3——旧路径 /api/compatible、/api/v3 实测返回 401（非 404），与 key 失效无法区分（2026-09-16 根因）',
  }
}

function createSemaphore(max) {
  let active = 0
  const waiters = []
  const release = () => {
    active--
    const next = waiters.shift()
    if (next) next()
  }
  return async function acquire() {
    if (active < max) { active++; return release }
    await new Promise((resolve) => waiters.push(resolve))
    active++
    return release
  }
}
// 懒加载单例：在第一次调用时（loadEnv 之后）按当时的 env 建信号量，env 在进程生命周期内不变。
let _deepseekSem, _deepseekProSem, _doubaoSem
function deepseekSem() { return (_deepseekSem ??= createSemaphore(cfg().deepseekMax)) }
// pro 闸（预测模型专用）：判定依据是「本次调用的有效 model 是否等于 predictionModel」，
// 与 deepseekOnce 里的 isPro 同口径——两处都要一致，改一处必须改另一处。
function deepseekProSem() { return (_deepseekProSem ??= createSemaphore(cfg().deepseekProMax)) }
function doubaoSem() { return (_doubaoSem ??= createSemaphore(cfg().doubaoMax)) }

/**
 * fetch 超时：上游挂起曾两度让 cron tick 永久阻塞（busy 卡死，需人工重启）。
 * 每轮重试必须新建 AbortSignal.timeout——它是「一次性」signal，超时后保持 aborted，
 * 复用同一个会让后续重试立即失败。
 * 与调用方的外部 abort signal（llmJSON 链路保留的外部取消通道）用 AbortSignal.any 合并（Node 20.3+）：
 *   - 外部 abort：调用方 signal.aborted === true → 现有逻辑直接上抛，不重试；
 *   - 超时：fetch 以合并 signal 的 reason（DOMException 'TimeoutError'）reject →
 *     err.name === 'TimeoutError' → 按 transient 走退避重试。
 */
function withFetchTimeout(signal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs)
  const fetchSignal = signal ? AbortSignal.any([signal, timer]) : timer
  return { fetchSignal, timer }
}

function hostOf(base) {
  try { return new URL(base).host } catch { return 'unknown-host' }
}

// ── DeepSeek (OpenAI-compatible chat completions, JSON mode) ────────────────
const DEEPSEEK_RETRY_DELAYS = [2000, 5000, 12000, 30000]

// DeepSeek v4 系 max_tokens 实测有效区间 [1, 393216]（超上限报 invalid_request_error）。
// 思考 token（reasoning_tokens）计入 completion_tokens——max_tokens 是「思考 + 答案」总预算，
// 给 reasoning_effort 高/最高档留余量时不能把 max_tokens 顶到硬上限。
const DEEPSEEK_MAX_OUTPUT_TOKENS = 393216

async function deepseekOnce(system, user, maxTokens, { singleAttempt = false, onRetry, signal, onUsage, model, reasoningEffort } = {}) {
  let lastErr = null
  // Reasoning 模型有时整轮只吐推理、不给最终答案（content 空但 reasoning_content 有值）。
  // 重试时在 user 消息里加一句强制"直接出答案"，把"思考完不答"的概率压下去，
  // 省掉白烧的 reasoning token 和 2/5/12/30s 的等待。
  let userMsg = user
  for (let retry = 0; retry <= (singleAttempt ? 0 : DEEPSEEK_RETRY_DELAYS.length); retry++) {
    if (signal?.aborted) throw new Error('aborted')
    if (retry > 0) {
      const wait = DEEPSEEK_RETRY_DELAYS[retry - 1]
      console.log(`[deepseek] transient failure, retry ${retry}/${DEEPSEEK_RETRY_DELAYS.length} in ${wait}ms: ${lastErr.message.slice(0, 120)}`)
      onRetry?.({ provider: 'deepseek', attempt: retry, max: DEEPSEEK_RETRY_DELAYS.length, waitMs: wait, reason: lastErr.message.slice(0, 120) })
      await new Promise((r) => setTimeout(r, wait))
    }
    const timeoutMs = LIMITS.llm.fetchTimeoutMs
    let timer = null
    let urlHost = 'deepseek'
    try {
      const c = cfg()
      // 并发闸选择 = 按**本次调用的有效 model** 选池，不是按"谁在调"选池。
      //
      // 历史与两处坑（都在中实测）：
      //   ① 原实现 `(model ?? c.deepseekModel) === c.predictionModel` 里的 `c.predictionModel`
      //      当初**不存在**（cfg() 没这个键）⇒ 恒 undefined ⇒ 谓词恒 false ⇒ **pro 闸是死代码**，
      //      `deepseekProSem()` 永不执行。
      //   ② 补上该键之后立刻暴露第二个坑（**按调用方选池**）：本仓 `DEEPSEEK_PREDICTION_MODEL`
      //      与 `DEEPSEEK_MODEL` **同值**（都为 `deepseek-flash`）⇒ 预测类调用（传 predictionModel）
      //      与回填类调用（不传 model）会分别命中 pro 闸与 flash 闸，**各拿一个独立的 400 槽池**，
      //      而 2000 槽的 flash 池一个调用方都没有 —— 两者其实打的是**同一个上游模型**，
      //      容量本该共享，按调用方切池等于凭空把可用并发砍到 400 并制造池间不均。
      //   正确判据 = 「有效 model 是否就是 pro 档那个模型」：同值时二者自然共用 flash 池；
      //   日后若真把 `DEEPSEEK_PREDICTION_MODEL` 换成 pro，预测自动独占 400 槽、回填留在 2000 槽，
      // 「预测走 pro 不挤占回填」的原意**无需再改代码**。
      //   前提：`DEEPSEEK_PRO_MODEL` 旋钮（limits.mjs）必须与 predictionModel 的口径保持一致。
      const effectiveModel = model ?? c.deepseekModel
      const isPro = effectiveModel === LIMITS.llm.deepseekProModel
      const release = await (isPro ? deepseekProSem() : deepseekSem())()
      const url = `${c.deepseekBase}/chat/completions`
      urlHost = hostOf(c.deepseekBase)
      const timed = withFetchTimeout(signal, timeoutMs) // 每轮重试新建超时 signal（含响应体读取）
      timer = timed.timer
      let res
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.deepseekKey}` },
          body: JSON.stringify({
            // model override 只作用于 DeepSeek 侧（预测走 pro 模型）；不传则维持默认 flash。
            model: model ?? c.deepseekModel,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: userMsg },
            ],
            response_format: { type: 'json_object' },
            max_tokens: maxTokens,
            // reasoningEffort（low/high/max）：仅调用方显式要求时才带 thinking 参数——
            // 不传则用 API 默认（thinking enabled + effort high），默认行为完全不变。
            ...(reasoningEffort ? { thinking: { type: 'enabled', reasoning_effort: reasoningEffort } } : {}),
          }),
          signal: timed.fetchSignal,
        })
      } finally {
        release()
      }
      if (signal?.aborted) throw new Error('aborted')
      if (!res.ok) {
        const text = await res.text()
        const err = new Error(`DeepSeek ${res.status}: ${text.slice(0, 300)}`)
        if (res.status === 429 || res.status >= 500) { lastErr = err; continue }
        throw err
      }
      const data = await res.json()
      console.log(`[deepseek] usage=${JSON.stringify(data.usage)} finish=${data.choices?.[0]?.finish_reason}`)
      onUsage?.('deepseek', data.usage)
      const content = data.choices?.[0]?.message?.content
      if (!content) {
        const reasoningOnly = data.choices?.[0]?.message?.reasoning_content
        lastErr = new Error(`DeepSeek returned empty content (finish_reason=${data.choices?.[0]?.finish_reason}${reasoningOnly ? ', reasoning-only' : ''})`)
        // 只在确实"推理完却没答"时补一句强制；若纯空（连推理都没有），保持原样重试。
        if (reasoningOnly) userMsg = user + '\n\n[系统] 上一轮你只输出了推理过程、没有给出最终答案。现在请直接输出最终 JSON 结果，不要再推理。'
        continue
      }
      if (llmDebug()) console.log(`[llm-debug] deepseek raw output (model=${model ?? cfg().deepseekModel}, ${content.length} chars): ${JSON.stringify(content)}`)
      return content
    } catch (err) {
      // 外部 abort（调用方 AbortController 主动取消）：直接上抛，不重试。
      if (signal?.aborted || err.message === 'aborted') throw err
      // 超时（AbortSignal.timeout 的 reason 是 DOMException 'TimeoutError'）：上游挂起，
      // 按 transient 走退避重试；绝不误判成外部取消上抛（那会静默吞掉本次任务）。
      if (err.name === 'TimeoutError' || timer?.aborted) {
        lastErr = new Error(`DeepSeek fetch timeout after ${timeoutMs}ms (${urlHost})`)
        console.log(`[llm] fetch timeout after ${timeoutMs}ms: ${urlHost}`)
        continue
      }
      if (err.name === 'AbortError') throw err
      if (err.message.startsWith('DeepSeek 4')) throw err
      lastErr = err
    }
  }
  throw lastErr ?? new Error('DeepSeek failed after retries')
}

async function deepseekJSON(system, user, { onRetry, signal, onUsage, model, maxTokens, reasoningEffort } = {}) {
  // Reasoning models burn tokens on thinking first; be generous. Both invalid JSON
  // and empty content trigger a retry with a larger budget and brevity instruction.
  // 首轮 48000（原 32000）：大发现提示 35KB 输入 + 推理开销下，给足余量，少触发空 content 重试。
  // 预测等关键路径可经 maxTokens 覆盖为自定义预算序列 [maxTokens, maxTokens*2]（封顶硬上限）。
  const budgets = maxTokens
    ? [maxTokens, Math.min(maxTokens * 2, DEEPSEEK_MAX_OUTPUT_TOKENS)]
    : [48000, 96000]
  for (const [attempt, budget] of budgets.entries()) {
    const extra = attempt > 0 ? '\nIMPORTANT: keep it compact — short summaries, strictly valid JSON, no trailing commas.' : ''
    if (attempt > 0) await new Promise((r) => setTimeout(r, 3000))
    let content
    try {
      content = await deepseekOnce(system, user + extra, budget, { onRetry, signal, onUsage, model, reasoningEffort })
    } catch (err) {
      if (err.message === 'aborted' || err.name === 'AbortError') throw err
      console.log(`[deepseek] attempt ${attempt + 1} failed: ${err.message}`)
      if (attempt === 1) throw err
      continue
    }
    try {
      return JSON.parse(content)
    } catch (err) {
      console.log(`[deepseek] JSON parse failed on attempt ${attempt + 1}: ${err}`)
      if (attempt === 1) {
        console.log('[deepseek] raw content (tail):', content.slice(-400))
        throw new Error('DeepSeek returned invalid JSON twice')
      }
    }
  }
}

// ── Doubao (Volcengine Ark) fallback — Anthropic-compatible Messages API ────
async function doubaoOnce(system, user, maxTokens, { singleAttempt = false, onRetry, signal, onUsage } = {}) {
  const DOUBAO_RETRY_DELAYS = [2000, 5000, 12000]
  let lastErr = null
  for (let retry = 0; retry <= (singleAttempt ? 0 : DOUBAO_RETRY_DELAYS.length); retry++) {
    if (signal?.aborted) throw new Error('aborted')
    if (retry > 0) {
      const wait = DOUBAO_RETRY_DELAYS[retry - 1]
      console.log(`[doubao] transient failure, retry ${retry}/${DOUBAO_RETRY_DELAYS.length} in ${wait}ms: ${lastErr.message.slice(0, 120)}`)
      onRetry?.({ provider: 'doubao', attempt: retry, max: DOUBAO_RETRY_DELAYS.length, waitMs: wait, reason: lastErr.message.slice(0, 120) })
      await new Promise((r) => setTimeout(r, wait))
    }
    const timeoutMs = LIMITS.llm.fetchTimeoutMs
    let timer = null
    let urlHost = 'doubao'
    try {
      const release = await doubaoSem()
      const c = cfg()
      const url = `${c.arkBase}/v1/messages`
      urlHost = hostOf(c.arkBase)
      const timed = withFetchTimeout(signal, timeoutMs) // 每轮重试新建超时 signal（含响应体读取）
      timer = timed.timer
      let res
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': c.arkKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: c.arkModel,
            max_tokens: maxTokens,
            system,
            messages: [{ role: 'user', content: user }],
          }),
          signal: timed.fetchSignal,
        })
      } finally {
        release()
      }
      if (signal?.aborted) throw new Error('aborted')
      if (!res.ok) {
        const text = await res.text()
        const err = new Error(`Doubao ${res.status}: ${text.slice(0, 300)}`)
        if (res.status === 429 || res.status >= 500) { lastErr = err; continue }
        throw err
      }
      const data = await res.json()
      console.log(`[doubao] usage=${JSON.stringify(data.usage)} stop=${data.stop_reason}`)
      onUsage?.('doubao', data.usage)
      const content = data.content?.find((b) => b.type === 'text')?.text
      if (!content) {
        lastErr = new Error(`Doubao returned empty content (stop_reason=${data.stop_reason})`)
        continue
      }
      if (llmDebug()) console.log(`[llm-debug] doubao raw output (model=${cfg().arkModel}, ${content.length} chars): ${JSON.stringify(content)}`)
      return content
    } catch (err) {
      // 外部 abort（调用方 AbortController 主动取消）：直接上抛，不重试。
      if (signal?.aborted || err.message === 'aborted') throw err
      // 超时：上游挂起，按 transient 走退避重试（与 DeepSeek 侧同口径）。
      if (err.name === 'TimeoutError' || timer?.aborted) {
        lastErr = new Error(`Doubao fetch timeout after ${timeoutMs}ms (${urlHost})`)
        console.log(`[llm] fetch timeout after ${timeoutMs}ms: ${urlHost}`)
        continue
      }
      // 其余网络错误维持原行为：直接抛出（doubaoJSON 外层还有一轮重试 + 降级 DeepSeek）。
      throw err
    }
  }
  throw lastErr ?? new Error('Doubao failed after retries')
}

// Automatic forecasts own their retry allowance across generation, review and failover.
export async function forecastRequest(provider, system, user, options) {
  const opts = { ...options, singleAttempt: true }
  const text = provider === 'deepseek'
    ? await deepseekOnce(system, user, opts.maxTokens, opts)
    : await doubaoOnce(system, user, opts.maxTokens, opts)
  return JSON.parse(provider === 'doubao' ? (text.match(/\{[\s\S]*\}/)?.[0] ?? text) : text)
}

async function doubaoJSON(system, user, { onRetry, signal, onUsage } = {}) {
  let lastErr = null
  for (const [attempt, budget] of [16384, 32768].entries()) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 3000))
    try {
      const content = await doubaoOnce(system, user, budget, { onRetry, signal, onUsage })
      const m = content.match(/\{[\s\S]*\}/)
      return JSON.parse(m ? m[0] : content)
    } catch (err) {
      if (err.message === 'aborted' || err.name === 'AbortError') throw err
      console.log(`[doubao] JSON attempt ${attempt + 1} failed: ${err.message}`)
      lastErr = err
    }
  }
  throw lastErr ?? new Error('Doubao returned invalid JSON')
}

// 轮询计数器：每个进入的请求按奇偶分摊给两个 provider。
// 一批 N 个并发请求几乎同时到达（在各自 await 之前就同步取号），因此大致前一半落 DeepSeek、
// 后一半落 Doubao；两个 provider 各自的信号量保证它们真正并行。
let rrCounter = 0

/**
 * LLM 调用入口。默认把请求轮流分摊给 DeepSeek / Doubao（每请求只调一个 provider，
 * 失败才降级另一个）；LLM_PARALLEL=0 时退回"DeepSeek 优先、失败才降级"的串行行为。
 * onRetry 透传重试/通道事件给前端进度展示。onUsage 回传 provider 用量。
 * 可选 override（预测核心路径用）：model（DeepSeek 侧模型 id）、maxTokens（DeepSeek 侧
 * 预算序列 [maxTokens, maxTokens*2]）、reasoningEffort（low/high/max，DeepSeek thinking 参数）。
 * 传了 model 时不再轮询分摊——该模型只存在于 DeepSeek 侧，直接走 DeepSeek 优先；
 * 失败仍按老规矩降级 Doubao（Doubao 忽略这些 override，可用性降级可接受）。
 * 不传 override 时行为与旧版完全一致。
 */
export async function llmJSON(system, user, onRetry, { onUsage, model, maxTokens, reasoningEffort } = {}) {
  const c = cfg()
  const both = c.deepseekKey && c.arkKey
  if (both && c.parallel && !model) {
    // 同步取号：偶数→DeepSeek，奇数→Doubao。
    const idx = rrCounter++
    const primary = idx % 2 === 0 ? 'deepseek' : 'doubao'
    return callWithFailover(primary, system, user, { onRetry, onUsage, model, maxTokens, reasoningEffort })
  }
  return callWithFailover('deepseek', system, user, { onRetry, onUsage, model, maxTokens, reasoningEffort })
}

async function callWithFailover(primary, system, user, { onRetry, onUsage, model, maxTokens, reasoningEffort } = {}) {
  const c = cfg()
  const primaryFn = primary === 'deepseek' ? deepseekJSON : doubaoJSON
  const secondary = primary === 'deepseek' ? 'doubao' : 'deepseek'
  const secondaryFn = primary === 'deepseek' ? doubaoJSON : deepseekJSON
  const opts = { onRetry, onUsage, model, maxTokens, reasoningEffort }
  try {
    const res = await primaryFn(system, user, opts)
    console.log(`[llm] served by ${primary}`)
    return res
  } catch (err) {
    if (err.message === 'aborted' || err.name === 'AbortError') throw err
    const haveSecondary = (secondary === 'doubao' ? c.arkKey : c.deepseekKey)
    if (!haveSecondary) throw err
    console.log(`[llm] ${primary} failed (${err.message.slice(0, 100)}), failing over to ${secondary}`)
    onRetry?.({ provider: secondary, attempt: 1, max: 1, waitMs: 0, reason: `${primary} 不可用，切换到${secondary === 'doubao' ? '豆包' : 'DeepSeek'}通道` })
    return secondaryFn(system, user, opts)
  }
}

// ── 视觉（PDF 扫描件 OCR 兜底）── Doubao 默认（DeepSeek→Doubao）
// 不动 llmJSON（文本主链路零回归）：独立函数 + 独立新函数名。
// 换 Doubao 视觉（GA 生产级，VisualCoT，官方含 PDF/截图/网页 UI）——DeepSeek
// Exp 视觉模型（deepseek-v4-flash-vision-exp）冒烟实测：API 接受图
// （按图计 prompt_tokens）但一律返回 {"text":""}，模型不读图，不可用。
// 模型名明细（实测；型号以当时可用者为准，写配置，不硬编码）：
// - `doubao-seed-1-6-vision-250815`（时选型）→ 本站 ARK key 实测 404
//     InvalidEndpointOrModel.NotFound：/api/v3/models 列表里该模型 status=Retiring
// （发布的1.6系正停用），key 无调用权——不可用；
//   - `doubao-seed-2-1-turbo-260628`（2026-06 最新稳定系，列表 active、含 image
//     输入模态）→ 实测可用，默认用它；换模型/试验 1.6 系一律走 ARK_VISION_MODEL
//     env 覆盖，不开新函数不开新分支。
// 扫描件链路实测闭环：无文本层 PDF（pdftotext 0 字符）→
// pdftoppm 栅格 → 本函数 → 返回 159 字真实中文文本（status='vision'）。
// 注意 Ark 视觉与文本分端点：文本 doubaoJSON 走 Anthropic 兼容
// `/api/compatible/v1/messages`，视觉 content 数组（image_url）形态只在 OpenAI 兼容
// `/api/v3/chat/completions`（规范）。key 沿用 ARK_API_KEY（账号级，不区分模型）。
// 请求形态（实施判断，选栅格PNG数组为默认）：
//   - 默认「栅格 PNG data URI 数组」：pdf-parse.mjs 已 pdftoppm 栅格化，与旧
//     DeepSeek 路径同构、改动最小、零新假设——OpenAI 兼容图输入为官方标准形态；
// - PDF 字节直输（data:application/pdf;base64）为火山官方支持形态（规范），
//     但该规范注明【未证实】/api/v3 对 application/pdf data URI 的最终接受度，
//     故实现为可选 { pdfBase64 } 分支（备测，不占默认路径）。
// 带 provider=['doubao'|'deepseek'] 参数：DeepSeek 视觉代码保留为备胎（模型实测
// 不读图不可用，未来模型迭代后再验；默认 Doubao）。
// 退避/重试：Doubao 走 [2s,5s,12s]（与文本 doubaoOnce 同档）；仅 429/5xx 退避，
// 4xx 确定性错误直接抛（调用方降级，不续烧）。并发走 doubaoSem（与 Ark 文本共用
// 并发闸——视觉是低频窄路径，不单设闸）。
// onUsage 以 ('doubao', usage) 回传（计入 ark provider 台账；metering.mjs 按
// ARK 扁平单价折算，与文本 doubao 同表——doubao vision 输入 ¥0.8/M 与文本同价
// 级，暂无模型级识价表，留维护：若后续加视觉/文本差分计费再补）。
// 输出解析：严格 JSON → 返回对象（抽参/OCR {"text":...} 两用）；非 JSON 输出 →
// 返回 { text: raw }（OCR 不因模型跑偏丢全文）。图片与 PDF 两种输入都过同一
// content 数组；pdfBase64 与 imageBase64s 可同时给（多页时拼如图+PDF 混合，调用方定）。
export async function llmVisionJson(imageBase64s, prompt, { signal, onUsage, maxTokens = 4096, model, provider = 'doubao', pdfBase64 } = {}) {
  if (provider !== 'doubao' && provider !== 'deepseek') throw new Error(`llmVisionJson: unknown provider ${provider}`)
  const isDoubao = provider === 'doubao'
  const imgParts = Array.isArray(imageBase64s) ? imageBase64s.map((b64) => ({
    type: 'image_url',
    image_url: { url: `data:image/png;base64,${b64}` },
  })) : []
  if (pdfBase64) imgParts.push({ type: 'image_url', image_url: { url: `data:application/pdf;base64,${pdfBase64}` } })
  if (!imgParts.length) throw new Error('llmVisionJson: no images/pdf')
  const retryDelays = isDoubao ? [2000, 5000, 12000] : DEEPSEEK_RETRY_DELAYS
  const tag = isDoubao ? 'doubao-vision' : 'deepseek-vision'
  const errPrefix = isDoubao ? 'Doubao vision' : 'DeepSeek vision'
  let lastErr = null
  for (let retry = 0; retry <= retryDelays.length; retry++) {
    if (signal?.aborted) throw new Error('aborted')
    if (retry > 0) {
      const wait = retryDelays[retry - 1]
      console.log(`[${tag}] transient failure, retry ${retry}/${retryDelays.length} in ${wait}ms: ${lastErr?.message?.slice(0, 120)}`)
      await new Promise((r) => setTimeout(r, wait))
    }
    const timeoutMs = LIMITS.llm.fetchTimeoutMs
    let timer = null
    try {
      const c = cfg()
      const release = await (isDoubao ? doubaoSem() : deepseekSem())
      const url = isDoubao ? `${c.arkVisionBase}/chat/completions` : `${c.deepseekBase}/chat/completions`
      const timed = withFetchTimeout(signal, timeoutMs) // 每轮重试新建超时 signal
      timer = timed.timer
      let res
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${isDoubao ? c.arkKey : c.deepseekKey}`,
          },
          body: JSON.stringify({
            model: model ?? (isDoubao ? c.arkVisionModel : c.deepseekVisionModel),
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...imgParts] }],
            max_tokens: maxTokens,
          }),
          signal: timed.fetchSignal,
        })
      } finally {
        release()
      }
      if (signal?.aborted) throw new Error('aborted')
      if (!res.ok) {
        const text = await res.text()
        const err = new Error(`${errPrefix} ${res.status}: ${text.slice(0, 300)}`)
        if (res.status === 429 || res.status >= 500) { lastErr = err; continue }
        throw err // 400（无效图/模型名错/PDF 形态不支持）等确定性错误直接抛——调用方降级，不续烧
      }
      const data = await res.json()
      console.log(`[${tag}] usage=${JSON.stringify(data.usage)} finish=${data.choices?.[0]?.finish_reason}`)
      onUsage?.(isDoubao ? 'doubao' : 'deepseek', data.usage)
      const content = data.choices?.[0]?.message?.content
      if (!content || !String(content).trim()) {
        lastErr = new Error(`${errPrefix} returned empty content (finish_reason=${data.choices?.[0]?.finish_reason})`)
        continue
      }
      if (llmDebug()) console.log(`[llm-debug] ${tag} raw output (${String(content).length} chars): ${JSON.stringify(String(content).slice(0, 400))}`)
      const raw = String(content)
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') return parsed
      } catch { /* 非 JSON 输出：降级为全文文本 */ }
      return { text: raw }
    } catch (err) {
      if (signal?.aborted || err.message === 'aborted') throw err
      if (err.name === 'TimeoutError' || timer?.aborted) {
        lastErr = new Error(`${errPrefix} fetch timeout after ${timeoutMs}ms`)
        console.log(`[llm] vision fetch timeout after ${timeoutMs}ms`)
        continue
      }
      if (err.name === 'AbortError') throw err
      // API 确定性错误（400 无效图/模型名错等）直接抛——调用方降级，不续烧（与
      // deepseekOnce 同口径：仅 429/5xx 走退避重试；实测 400 重试 4 遍白等 49s 教训）。
      if (String(err?.message ?? '').startsWith(errPrefix + ' ')) throw err
      lastErr = err
    }
  }
  throw lastErr ?? new Error(`${errPrefix} failed after retries`)
}
