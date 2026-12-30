// 计量 / 预算 / 配额 / 限流（从 index.mjs 拆出）。
// 持有进程级单例状态：LLM 日用量与成本、mediastack 软日配额、DeepSeek 余额缓存、
// IP 窗口限流桶。loadUsageMeters() 在模块加载时执行一次。
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DAY_MS } from '../modules/process/util.mjs'
import { LIMITS } from './limits.mjs'
import { loadEnv } from './env.mjs'
import { withJsonLedger } from './file-lock.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 收敛：ESM 的 import 在 index.mjs 主体的 loadEnv() 之前求值；这里同样加载
// 一次本地 .env，保证下面的顶层 env 读取能拿到本地配置（线上由 systemd 注入，
// loader 的 "已有环境变量不覆盖" 守卫保证两边行为一致）。
loadEnv()

// 测试/脚本可用 BLUE_LINE_USAGE_METER_FILE 覆盖台账路径（同名环境变量覆盖惯例）
const USAGE_METER_FILE = process.env.BLUE_LINE_USAGE_METER_FILE ?? join(__dirname, '..', 'usage-meter.json')

const API_KEY = process.env.DEEPSEEK_API_KEY ?? ''
const MODEL = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'
const BASE_URL = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/$/, '')
// Doubao (Volcengine Ark)：仅用于配置展示与"是否配置"判断；实际调用在 llm.mjs。
const ARK_API_KEY = process.env.ARK_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN ?? ''
const ARK_MODEL = process.env.ARK_MODEL ?? 'doubao-seed-evolving'

const AUTO_DAILY_LLM_CALL_CAP = LIMITS.llm.autoDailyCallCap
const AUTO_DAILY_VARIABLE_CNY_CAP = LIMITS.llm.autoDailyVariableCnyCap
const AUTO_MIN_RUNWAY_DAYS = LIMITS.llm.autoMinRunwayDays
const USD_CNY = LIMITS.metering.usdCny
const SERVER_MONTHLY_CNY = LIMITS.metering.serverMonthlyCny
const MEDIASTACK_MONTHLY_USD = LIMITS.metering.mediastackMonthlyUsd
const MS_PER_CALL_USD = LIMITS.mediastack.perCallUsd
const DOMAIN_YEARLY_CNY = LIMITS.metering.domainYearlyCny
const MANUAL_BALANCE_CNY = Number(process.env.BLUE_LINE_BALANCE_CNY ?? NaN)
const LEGACY_BALANCE_USD = Number(process.env.BLUE_LINE_BALANCE_USD ?? process.env.BL_SERVER_BALANCE_USD ?? NaN)
const ARK_BALANCE_CNY = Number(process.env.ARK_BALANCE_CNY ?? NaN)
// 余额查询 fetch 超时：getDeepSeekBalanceCny 在 cron 预算门控
// 与 /api/health 链路，上游挂起会阻塞 cron tick（有 10 分钟缓存 + try/catch，但挂起时
// catch 到不了）。30s 上限足够（正常 <1s）；超时走 catch 记入 10 分钟缓存（error 字段）。
const METERING_FETCH_TIMEOUT_MS = LIMITS.misc.meteringFetchTimeoutMs
const deepseekIsPro = /pro/i.test(MODEL)
const DEEPSEEK_INPUT_HIT_USD_PER_1M = Number(process.env.DEEPSEEK_INPUT_HIT_USD_PER_1M ?? (deepseekIsPro ? 0.003625 : 0.0028))
const DEEPSEEK_INPUT_MISS_USD_PER_1M = Number(process.env.DEEPSEEK_INPUT_MISS_USD_PER_1M ?? process.env.DEEPSEEK_INPUT_USD_PER_1M ?? (deepseekIsPro ? 0.435 : 0.14))
const DEEPSEEK_OUTPUT_USD_PER_1M = Number(process.env.DEEPSEEK_OUTPUT_USD_PER_1M ?? (deepseekIsPro ? 0.87 : 0.28))
const ARK_INPUT_CNY_PER_1M = Number(process.env.ARK_INPUT_CNY_PER_1M ?? 6)
const ARK_OUTPUT_CNY_PER_1M = Number(process.env.ARK_OUTPUT_CNY_PER_1M ?? 30)

let mediastackUsed = 0 // requests this process, logged for quota awareness
// 软日配额：例行刷新（倒计时 sweep）中的 mediastack 调用受此限制，防止
// 高频自动刷新耗尽月配额；回填与头条（有缓存）不受此限。旋钮集中在 limits.mjs。
const MS_DAILY_SOFT_CAP = LIMITS.mediastack.dailySoftCap
const MS_REALTIME_ENABLED = LIMITS.mediastack.realtimeEnabled
const MS_BACKFILL_ENABLED = LIMITS.mediastack.backfillEnabled
const MS_HEADLINES_ENABLED = LIMITS.mediastack.headlinesEnabled
const MS_FOCUS_ENABLED = LIMITS.mediastack.focusEnabled
const MS_IMAGE_BACKFILL_ENABLED = LIMITS.mediastack.imageBackfillEnabled
const MS_HEADLINES_CACHE_MS = LIMITS.mediastack.headlinesCacheMs
const MS_REQUEST_CACHE_MS = LIMITS.mediastack.requestCacheMs
// 用量计数器（LLM 日预算、mediastack 软日配额）按该时区的本地日期归零，
// 默认墨尔本；之前用 UTC（toISOString），导致限额要到本地上午 10/11 点才刷新。
const METER_TIMEZONE = LIMITS.metering.timezone
const meterDayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: METER_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
function meterToday() {
  return meterDayFmt.format(new Date())
}

let msDay = { day: '', count: 0 }
function msUnderSoftCap() {
  const today = meterToday()
  if (msDay.day !== today) msDay = { day: today, count: 0 }
  return msDay.count < MS_DAILY_SOFT_CAP
}

// mediastack 请求级响应缓存（TTL 由 MS_REQUEST_CACHE_MS 控制）：costInfo 读取其
// 大小/命中数做诊断，故状态归本模块；index.mjs 里的 pruneMsRequestCache 直接操作此 Map。
const msRequestCache = new Map()
let msRequestCacheHits = 0

// ESM 导入绑定在导入侧不可重赋值。index.mjs 里原为 `mediastackUsed++` /
// `msRequestCacheHits++` / `if (msDay.day !== today) msDay = {...}`，逐字逻辑保留，
// 仅以最小 mutator 暴露，使导入侧能更新本模块拥有的单例状态。
function bumpMediastackUsed() { mediastackUsed++ }
function bumpMsRequestCacheHits() { msRequestCacheHits++ }
function rollMsDayToDate(today) { if (msDay.day !== today) msDay = { day: today, count: 0 } }

const processStartedAt = Date.now()
let meterDay = meterToday()
let meterWindowStartedAt = Date.now()
const usageMeter = {
  deepseek: { calls: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, costCny: 0 },
  doubao: { calls: 0, inputTokens: 0, outputTokens: 0, costCny: 0 },
  mediastack: { requests: 0, costCny: 0 },
  // paramExtract 独立计数：脚本内轮上限 dailyLlmCap 之外，
  // 另立跨日账本计数——/api/health 的 paramExtract 段读它；自动轮转立项时在此接线
  // autoBudgetGate（当前手动模式，最小实现=health 观察）。LLM 成本/用量仍并入
  // deepseek/doubao（scripts 两路都记）。
  paramExtract: { calls: 0 },
  // motiveReview 独立计数（台账）：
  // 并购动机综述生成请求计数（bumpMotiveReviewCalls 在 ma-motive-review.mjs 生成路径
  // 埋点）；LLM 成本/用量仍并入 deepseek/doubao（recordLLMUsage），本计数器供
  // /api/health motiveReview 段观察当日生成数（试跑成本可审计）。
  motiveReview: { calls: 0 },
}

function resetMeter(meter) {
  if ('calls' in meter) meter.calls = 0
  if ('inputTokens' in meter) meter.inputTokens = 0
  if ('outputTokens' in meter) meter.outputTokens = 0
  meter.costCny = 0
  if ('cacheHitTokens' in meter) meter.cacheHitTokens = 0
  if ('cacheMissTokens' in meter) meter.cacheMissTokens = 0
  if ('requests' in meter) meter.requests = 0
}

function copyMeter(target, source) {
  for (const key of Object.keys(target)) {
    const value = Number(source?.[key] ?? 0)
    target[key] = Number.isFinite(value) ? value : 0
  }
}

function loadUsageMeters() {
  try {
    if (!existsSync(USAGE_METER_FILE)) return
    const raw = JSON.parse(readFileSync(USAGE_METER_FILE, 'utf8'))
    const today = meterToday()
    if (raw?.day !== today) return
    meterDay = today
    meterWindowStartedAt = Number(raw.meterWindowStartedAt ?? Date.now())
    copyMeter(usageMeter.deepseek, raw.usage?.deepseek)
    copyMeter(usageMeter.doubao, raw.usage?.doubao)
    copyMeter(usageMeter.mediastack, raw.usage?.mediastack)
    copyMeter(usageMeter.paramExtract, raw.usage?.paramExtract)
    copyMeter(usageMeter.motiveReview, raw.usage?.motiveReview)
    msDay = { day: today, count: Number(raw.mediastackRequestsToday ?? usageMeter.mediastack.requests ?? 0) || 0 }
  } catch {
    /* usage persistence is best-effort */
  }
}

// ── 跨进程台账合并（web/worker双进程前置）────────
// 旧实现把进程内存整量落盘：双进程各自持有内存副本时 last-writer-wins 丢对方
// 增量、日预算低估。改为增量合并：
//   - lastSaved* 记录本进程上次成功落盘的内存快照；
//   - 每次落盘经 withJsonLedger 持文件锁重读磁盘，把「磁盘 − lastSaved」的其它
//     进程增量并入待写载荷（计数器只加不减）；
//   - 磁盘 day 与本进程 meterDay 不一致（跨天错位/另一进程已翻新日）时不合并，
//     以本进程日界为准整量重建（翻新竞争自愈，与旧实现同为 best-effort）；
//   - 写盘成功后才提交合并结果到内存（写失败不提交，下次落盘增量完整重算）。
// 单进程时磁盘与 lastSaved 恒等、增量为 0，落盘内容与旧实现一致（savedAt 除外）。
let lastSavedMeter = { day: meterDay, usage: structuredClone(usageMeter) }
let lastSavedMsCount = msDay.count

// 同构计数器合并：target[key] += disk[key] − lastSaved[key]（其它进程净增量，≥0 才并）
function mergeMeterDelta(target, diskVal, lastSavedVal) {
  for (const key of Object.keys(target)) {
    const d = Number(diskVal?.[key] ?? 0)
    const l = Number(lastSavedVal?.[key] ?? 0)
    const other = Number.isFinite(d) && Number.isFinite(l) ? d - l : 0
    if (other > 0) target[key] = Number(target[key] ?? 0) + other
  }
}

function saveUsageMeters() {
  let merged = null
  const wrote = withJsonLedger(USAGE_METER_FILE, (disk) => {
    const next = {
      day: meterDay,
      meterWindowStartedAt,
      mediastackRequestsToday: msDay.count,
      usage: structuredClone(usageMeter),
    }
    if (disk?.day === meterDay && lastSavedMeter?.day === meterDay) {
      mergeMeterDelta(next.usage.deepseek, disk?.usage?.deepseek, lastSavedMeter.usage?.deepseek)
      mergeMeterDelta(next.usage.doubao, disk?.usage?.doubao, lastSavedMeter.usage?.doubao)
      mergeMeterDelta(next.usage.mediastack, disk?.usage?.mediastack, lastSavedMeter.usage?.mediastack)
      mergeMeterDelta(next.usage.paramExtract, disk?.usage?.paramExtract, lastSavedMeter.usage?.paramExtract)
      mergeMeterDelta(next.usage.motiveReview, disk?.usage?.motiveReview, lastSavedMeter.usage?.motiveReview)
      const otherMs = Number(disk?.mediastackRequestsToday ?? 0) - lastSavedMsCount
      if (otherMs > 0) next.mediastackRequestsToday += otherMs
      if (Number.isFinite(Number(disk?.meterWindowStartedAt))) {
        // 双进程各自 window 起点不同：取更早者，估算日耗更贴近真实窗口
        next.meterWindowStartedAt = Math.min(next.meterWindowStartedAt, Number(disk.meterWindowStartedAt))
      }
    }
    next.savedAt = new Date().toISOString()
    merged = next
    return next
  })
  if (wrote && merged) {
    // 提交合并结果（与落盘内容一致；下次落盘 delta 以它为基准）
    usageMeter.deepseek = merged.usage.deepseek
    usageMeter.doubao = merged.usage.doubao
    usageMeter.mediastack = merged.usage.mediastack
    usageMeter.paramExtract = merged.usage.paramExtract
    usageMeter.motiveReview = merged.usage.motiveReview
    msDay.count = merged.mediastackRequestsToday
    meterWindowStartedAt = merged.meterWindowStartedAt
    lastSavedMeter = { day: merged.day, usage: structuredClone(usageMeter) }
    lastSavedMsCount = msDay.count
  }
  return !!wrote
}

function rollDailyMeters() {
  const today = meterToday()
  if (meterDay === today) return
  meterDay = today
  meterWindowStartedAt = Date.now()
  resetMeter(usageMeter.deepseek)
  resetMeter(usageMeter.doubao)
  resetMeter(usageMeter.mediastack)
  msDay = { day: today, count: 0 }
  // The other process may have recorded the first calls after midnight.
  lastSavedMeter = { day: today, usage: structuredClone(usageMeter) }
  lastSavedMsCount = 0
  saveUsageMeters()
}

loadUsageMeters()
// 一次性计价修复（按量计费上线）：旧月费模型（MONTHLY_USD=0）把今日已计费
// 调用记为 costCny=0。台账中存在 requests>0 且 cost=0 的存量时，按当前 per-call 单价
// 重建（修复结果计入下方 lastSavedMeter 基线，避免落盘合并将其误判为其它进程增量）。
if (MEDIASTACK_MONTHLY_USD <= 0 && usageMeter.mediastack.requests > 0 && usageMeter.mediastack.costCny === 0) {
  usageMeter.mediastack.costCny = usageMeter.mediastack.requests * MS_PER_CALL_USD * USD_CNY
}
// 加载磁盘基线后重建合并基准（与内存一致——启动时磁盘=本进程基线，其它进程
// 尚未介入；此后每次落盘 delta = 磁盘 − 本基准）
lastSavedMeter = { day: meterDay, usage: structuredClone(usageMeter) }
lastSavedMsCount = msDay.count

function todayVariableCostCny() {
  rollDailyMeters()
  return usageMeter.deepseek.costCny + usageMeter.doubao.costCny + usageMeter.mediastack.costCny
}

export function budgetSnapshot() {
  rollDailyMeters()
  let calls = usageMeter.deepseek.calls + usageMeter.doubao.calls
  let cost = todayVariableCostCny()
  // Include usage written by the other process without disturbing our delta basis.
  let available = true
  try {
    const disk = JSON.parse(readFileSync(USAGE_METER_FILE, 'utf8'))
    if (disk.day === meterDay) {
      const { deepseek, doubao, mediastack } = disk.usage
      calls = Math.max(calls, Number(deepseek?.calls ?? 0) + Number(doubao?.calls ?? 0))
      cost = Math.max(cost, Number(deepseek?.costCny ?? 0) + Number(doubao?.costCny ?? 0) + Number(mediastack?.costCny ?? 0))
      available = Number.isFinite(calls) && Number.isFinite(cost)
    }
  } catch (error) {
    // Keep health readable, but never interpret a broken ledger as spare budget.
    available = error.code === 'ENOENT'
  }
  return {
    available,
    day: meterDay,
    timezone: METER_TIMEZONE,
    autoDailyLlmCallCap: AUTO_DAILY_LLM_CALL_CAP,
    autoDailyVariableCnyCap: AUTO_DAILY_VARIABLE_CNY_CAP,
    autoMinRunwayDays: AUTO_MIN_RUNWAY_DAYS,
    llmCallsToday: calls,
    variableCostCnyToday: cost,
    mediastackRequestsToday: msDay.count,
    mediastackDailySoftCap: MS_DAILY_SOFT_CAP,
  }
}

async function autoBudgetGate(label, { force = false } = {}) {
  if (force) return { ok: true, reason: 'forced' }
  const snap = budgetSnapshot()
  if (!snap.available) return { ok: false, reason: '用量台账暂不可读，暂停自动任务' }
  if (Number.isFinite(snap.autoDailyLlmCallCap) && snap.llmCallsToday >= snap.autoDailyLlmCallCap) {
    return { ok: false, reason: `${label} 已跳过：今日 LLM 调用 ${snap.llmCallsToday}/${snap.autoDailyLlmCallCap} 已达上限` }
  }
  if (Number.isFinite(snap.autoDailyVariableCnyCap) && snap.variableCostCnyToday >= snap.autoDailyVariableCnyCap) {
    return { ok: false, reason: `${label} 已跳过：今日变量成本 ¥${snap.variableCostCnyToday.toFixed(2)}/¥${snap.autoDailyVariableCnyCap.toFixed(2)} 已达上限` }
  }
  if (Number.isFinite(AUTO_MIN_RUNWAY_DAYS) && AUTO_MIN_RUNWAY_DAYS > 0) {
    const cost = await costInfo()
    if (cost.configured && Number.isFinite(cost.remainingDays) && cost.remainingDays < AUTO_MIN_RUNWAY_DAYS) {
      return { ok: false, reason: `${label} 已跳过：剩余运营时长 ${cost.remainingDays.toFixed(1)} 天，低于 ${AUTO_MIN_RUNWAY_DAYS} 天保护线` }
    }
  }
  return { ok: true, reason: 'ok' }
}

function tokenCostCny(provider, usage, inputTokens, outputTokens) {
  if (provider === 'deepseek') {
    const hit = Number(usage?.prompt_cache_hit_tokens ?? 0)
    const missRaw = Number(usage?.prompt_cache_miss_tokens ?? NaN)
    const miss = Number.isFinite(missRaw) ? missRaw : Math.max(0, inputTokens - (Number.isFinite(hit) ? hit : 0))
    const usd =
      ((Number.isFinite(hit) ? hit : 0) / 1_000_000) * DEEPSEEK_INPUT_HIT_USD_PER_1M +
      ((Number.isFinite(miss) ? miss : 0) / 1_000_000) * DEEPSEEK_INPUT_MISS_USD_PER_1M +
      (outputTokens / 1_000_000) * DEEPSEEK_OUTPUT_USD_PER_1M
    return usd * USD_CNY
  }
  return (inputTokens / 1_000_000) * ARK_INPUT_CNY_PER_1M + (outputTokens / 1_000_000) * ARK_OUTPUT_CNY_PER_1M
}

function recordLLMUsage(provider, usage) {
  rollDailyMeters()
  const inputTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 0)
  const outputTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? 0)
  const meter = provider === 'deepseek' ? usageMeter.deepseek : usageMeter.doubao
  meter.calls += 1
  if (Number.isFinite(inputTokens)) meter.inputTokens += inputTokens
  if (Number.isFinite(outputTokens)) meter.outputTokens += outputTokens
  if (provider === 'deepseek') {
    const hit = Number(usage?.prompt_cache_hit_tokens ?? 0)
    const miss = Number(usage?.prompt_cache_miss_tokens ?? Math.max(0, inputTokens - hit))
    if (Number.isFinite(hit)) meter.cacheHitTokens += hit
    if (Number.isFinite(miss)) meter.cacheMissTokens += miss
  }
  meter.costCny += tokenCostCny(provider, usage, Number.isFinite(inputTokens) ? inputTokens : 0, Number.isFinite(outputTokens) ? outputTokens : 0)
  return saveUsageMeters()
}

function recordMediastackUsage() {
  rollDailyMeters()
  usageMeter.mediastack.requests += 1
  // 计价模型：MEDIASTACK_MONTHLY_USD > 0 → 月费摊销（未来 Standard 档）；
  // = 0 → 按量计费（perCallUsd USD/call × USD_CNY）。单价旋钮在 limits.mediastack.perCallUsd。
  usageMeter.mediastack.costCny += MEDIASTACK_MONTHLY_USD > 0
    ? (MEDIASTACK_MONTHLY_USD * USD_CNY) / 30 / Math.max(1, MS_DAILY_SOFT_CAP)
    : MS_PER_CALL_USD * USD_CNY
}

// paramExtract 独立计数：extract-project-params.mjs 每次 LLM
// 抽取（参数变体 + license 变体）记一发。与 recordLLMUsage 并行调用（后者并入全局
// 日计数/花费台账）；本计数器跨日翻新（rollDailyMeters）供 /api/health 观察当日用量。
function bumpParamExtractCalls() {
  rollDailyMeters()
  usageMeter.paramExtract.calls += 1
  saveUsageMeters()
}

function paramExtractStatus() {
  rollDailyMeters()
  return {
    callsToday: usageMeter.paramExtract.calls,
    dailyLlmCap: LIMITS.paramExtract.dailyLlmCap,
    maxDocsPerTicker: LIMITS.paramExtract.maxDocsPerTicker,
    // 口径（+ 同日记账收口，只澄清不改闸）：callsToday 与
    // dailyLlmCap **同域**——callsToday 是跨进程日账本（本计数器，按 METER_TIMEZONE
    // 翻日，手动 --yes 与 --cron 都计），dailyLlmCap 就是这条账本上的日帽；两条路径
    // **都复核**：--cron 走 scripts/extract-project-params.mjs 的 autoGateFor()，
    // 手动 --yes 走同脚本 :576-585 的启动前置复核（不过即报错 exit 3，零 LLM 零写库）
    // + :501 / :529 的循环内复核；三处共用**唯一**判据 paramExtractCapBlocked()
    // （= callsToday >= dailyLlmCap），脚本内零另写阈值、零另读 LIMITS。
    // 脚本内 nParamCalls / nLicenseCalls / callsThisRun() 此后只作**本轮
    // 报告计数**（非判据）⇒ 本字段已不含任何 per-invocation / per-ticker 的闸语义。
    // 字段名保留（capScope / dailyCapEnforcedOn 全仓无按值判断的消费方；dailyLlmCap
    // 另有 scripts/ 7 处按名读取，勿改）。
    capScope: 'cross-process-daily-ledger',
    dailyCapEnforcedOn: 'cron-and-manual-yes',
  }
}

// motiveReview 独立计数（台账）：每次生成请求记一发（与 recordLLMUsage 并行，
// 后者并入全局日计数/花费台账；本计数器跨日经 usage-meter.json 落盘、重启/翻日归零）。
function bumpMotiveReviewCalls() {
  rollDailyMeters()
  usageMeter.motiveReview.calls += 1
  saveUsageMeters()
}

function motiveReviewStatus() {
  rollDailyMeters()
  return { callsToday: usageMeter.motiveReview.calls }
}

let deepseekBalanceCache = { at: 0, data: null }
async function getDeepSeekBalanceCny() {
  if (!API_KEY) return null
  if (Date.now() - deepseekBalanceCache.at < 10 * 60_000) return deepseekBalanceCache.data
  try {
    let host = 'unknown-host'
    try { host = new URL(BASE_URL).host } catch { /* keep unknown-host */ }
    // AbortSignal.timeout 覆盖响应体读取；每次调用新建（一次性 signal）。
    const res = await fetch(`${BASE_URL}/user/balance`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${API_KEY}` },
      signal: AbortSignal.timeout(METERING_FETCH_TIMEOUT_MS),
    }).catch((err) => {
      if (err?.name === 'TimeoutError') {
        console.log(`[metering] fetch timeout after ${METERING_FETCH_TIMEOUT_MS}ms: ${host}`)
        throw new Error(`fetch timeout after ${METERING_FETCH_TIMEOUT_MS}ms (${host})`)
      }
      throw err
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    let totalCny = 0
    for (const b of body?.balance_infos ?? []) {
      const amount = Number(b?.total_balance ?? 0)
      if (!Number.isFinite(amount)) continue
      totalCny += b.currency === 'USD' ? amount * USD_CNY : amount
    }
    deepseekBalanceCache = { at: Date.now(), data: { available: Boolean(body?.is_available), totalCny, raw: body?.balance_infos ?? [] } }
    return deepseekBalanceCache.data
  } catch (err) {
    deepseekBalanceCache = { at: Date.now(), data: { available: false, totalCny: 0, error: String(err?.message ?? err), raw: [] } }
    return deepseekBalanceCache.data
  }
}

async function costInfo() {
  rollDailyMeters()
  const deepseekBalance = await getDeepSeekBalanceCny()
  const manualBalanceCny = (Number.isFinite(MANUAL_BALANCE_CNY) ? MANUAL_BALANCE_CNY : 0) + (Number.isFinite(LEGACY_BALANCE_USD) ? LEGACY_BALANCE_USD * USD_CNY : 0)
  const arkBalanceCny = Number.isFinite(ARK_BALANCE_CNY) ? ARK_BALANCE_CNY : 0
  const balanceCny = manualBalanceCny + arkBalanceCny + (deepseekBalance?.totalCny ?? 0)
  const llmCostCny = usageMeter.deepseek.costCny + usageMeter.doubao.costCny
  const variableCostCny = llmCostCny + usageMeter.mediastack.costCny
  const llmCalls = usageMeter.deepseek.calls + usageMeter.doubao.calls
  const deepseekInputTokens = usageMeter.deepseek.inputTokens || 0
  const deepseekCacheHitTokens = usageMeter.deepseek.cacheHitTokens || 0
  const deepseekCacheMissTokens = usageMeter.deepseek.cacheMissTokens || 0
  const deepseekCacheTotal = deepseekCacheHitTokens + deepseekCacheMissTokens || deepseekInputTokens
  const meterWindowDays = Math.max(1 / 24, (Date.now() - meterWindowStartedAt) / DAY_MS)
  const variableDailyCny = variableCostCny / meterWindowDays
  // mediastack 项：已退订（确认），limits 默认 MEDIASTACK_MONTHLY_USD=0
  // → 该项为 0 不再计固定成本（此前 25USD ≈ ¥5.8/天 的幻影成本让预算门控偏紧）；
  // 复订时显式设 MEDIASTACK_MONTHLY_USD 即恢复计入。
  const fixedDailyCny = SERVER_MONTHLY_CNY / 30 + (MEDIASTACK_MONTHLY_USD * USD_CNY) / 30 + DOMAIN_YEARLY_CNY / 365
  const estimatedDailyCny = fixedDailyCny + variableDailyCny
  const remainingDays =
    balanceCny > 0 && estimatedDailyCny > 0
      ? balanceCny / estimatedDailyCny
      : null
  return {
    configured: balanceCny > 0,
    currency: 'CNY',
    balanceCny,
    balanceUsd: balanceCny / USD_CNY,
    balanceSources: {
      deepseekCny: deepseekBalance?.totalCny ?? 0,
      deepseekAvailable: deepseekBalance?.available ?? false,
      deepseekError: deepseekBalance?.error ?? null,
      arkManualCny: arkBalanceCny,
      manualCny: manualBalanceCny,
    },
    fixedDailyCny,
    serverMonthlyCny: SERVER_MONTHLY_CNY,
    mediastackMonthlyUsd: MEDIASTACK_MONTHLY_USD,
    domainYearlyCny: DOMAIN_YEARLY_CNY,
    estimatedVariableDailyCny: variableDailyCny,
    estimatedDailyCny,
    estimatedDailyUsd: estimatedDailyCny / USD_CNY,
    remainingDays,
    remainingHours: remainingDays == null ? null : remainingDays * 24,
    processStartedAt,
    meterDay,
    meterWindowStartedAt,
    budget: budgetSnapshot(),
    today: {
      llmCostCny,
      mediastackCostCny: usageMeter.mediastack.costCny,
      totalVariableCostCny: variableCostCny,
    },
    usage: usageMeter,
    usageDiagnostics: {
      llm: {
        calls: llmCalls,
        costCny: llmCostCny,
        avgCostCnyPerCall: llmCalls > 0 ? llmCostCny / llmCalls : 0,
        capRemaining: Number.isFinite(AUTO_DAILY_LLM_CALL_CAP) ? Math.max(0, AUTO_DAILY_LLM_CALL_CAP - llmCalls) : null,
        variableBudgetRemainingCny: Number.isFinite(AUTO_DAILY_VARIABLE_CNY_CAP) ? Math.max(0, AUTO_DAILY_VARIABLE_CNY_CAP - variableCostCny) : null,
      },
      deepseek: {
        cacheHitRate: deepseekCacheTotal > 0 ? deepseekCacheHitTokens / deepseekCacheTotal : null,
        cacheHitTokens: deepseekCacheHitTokens,
        cacheMissTokens: deepseekCacheMissTokens,
        avgCostCnyPerCall: usageMeter.deepseek.calls > 0 ? usageMeter.deepseek.costCny / usageMeter.deepseek.calls : 0,
      },
      doubao: {
        enabled: Boolean(ARK_API_KEY),
        model: ARK_MODEL,
        // 本计费窗口（meterWindowStartedAt 起，按 METER_TIMEZONE 翻日）内的**成功**调用数
        // （recordLLMUsage 在响应成功后才记）——② 兜底健康面的正向证据。
        calls: usageMeter.doubao.calls,
        avgCostCnyPerCall: usageMeter.doubao.calls > 0 ? usageMeter.doubao.costCny / usageMeter.doubao.calls : 0,
      },
      mediastack: {
        requests: msDay.count,
        costCny: usageMeter.mediastack.costCny,
        softCap: MS_DAILY_SOFT_CAP,
        remaining: Math.max(0, MS_DAILY_SOFT_CAP - msDay.count),
        utilization: MS_DAILY_SOFT_CAP > 0 ? msDay.count / MS_DAILY_SOFT_CAP : null,
        cacheHits: msRequestCacheHits,
        cacheSize: msRequestCache.size,
        avgCostCnyPerRequest: usageMeter.mediastack.requests > 0
          ? usageMeter.mediastack.costCny / usageMeter.mediastack.requests
          : (MEDIASTACK_MONTHLY_USD > 0 ? (MEDIASTACK_MONTHLY_USD * USD_CNY) / 30 / Math.max(1, MS_DAILY_SOFT_CAP) : MS_PER_CALL_USD * USD_CNY),
      },
    },
    ratesConfigured: {
      // 此后按「是否真的在计费」判断：月费旋钮默认 0 且按量单价 0 → false；
      // 月费 > 0（复订 Standard 档）或按量单价 > 0（当前 0.008 USD/call）均视为已计费（运维面板展示用）。
      mediastack: MEDIASTACK_MONTHLY_USD > 0 || MS_PER_CALL_USD > 0,
      deepseek: true,
      doubao: true,
    },
  }
}

// Public read endpoints can burn third-party quota. Keep the guard lightweight
// and process-local; Caddy-level limits can still sit in front later.
//
// **单实例假设（显式标注，并入，仅注释，零逻辑改动）**：
// 限流为**进程内内存态**——桶就存在本进程的 `rateBuckets` Map 里（`rateLimitOk`），
// 因此 ① 进程重启即清零（无跨重启累积）；② **不跨实例**——同一 IP 打到两个进程
// 就是两个互不知情的桶。**当前部署假定单实例**（`deploy/blueline.service` 起一份 web
// 进程，`Type=simple`、无副本/无多机），所以这两条都不构成缺陷，只是**部署假设**。
// 若将来横向扩实例（多副本 / 多机 / systemd 模板起多份），同一 IP 会被负载均衡
// 分散到各自的内存桶，**实际放行量按实例数倍增**——届时此处需改为共享存储
// （Redis / DB 计数器）或把限流前移到 Caddy / 网关层统一做，两条路择一。
// 注：`clientIp()` 的口径（只信任 XFF 最右端）已按同一"单入口"假设设计，扩实例时同批复核。
const rateBuckets = new Map()
let bucketSweepCounter = 0
// 客户端 IP 单一来源：只信任代理链最右端——Caddy 反代在 XFF 末尾
// 追加真实对端地址，最左值可被客户端任意伪造（实测伪造 X-Forwarded-For 首值即可绕过
// 限流桶）。服务端只绑 127.0.0.1（见 index.mjs server.listen），无 XFF 的直连即本机 Caddy。
// 抽成导出——realtime.mjs 的 v2 SSE 并发闸要按同一口径数每 IP 连接，
// **不允许第二份 XFF 解析**（口径漂移会让「限流认的 IP」与「并发闸认的 IP」不是同一个）。
export function clientIp(req) {
  const parts = String(req?.headers?.['x-forwarded-for'] ?? '').split(',')
  return parts[parts.length - 1]?.trim() || req?.socket?.remoteAddress || 'unknown'
}
function clientKey(req, bucket) {
  return `${bucket}:${clientIp(req)}`
}
function rateLimitOk(req, bucket, { limit, windowMs }) {
  const now = Date.now()
  const key = clientKey(req, bucket)
  const hit = rateBuckets.get(key)
  if (!hit || now >= hit.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs })
    // 惰性过期清理：每 1000 次新建/翻新桶扫描一次并删除过期项，
    // 防唯一 IP 数增长导致 Map 无界膨胀（旧实现永不清理）。
    if (++bucketSweepCounter >= 1000) {
      bucketSweepCounter = 0
      for (const [k, v] of rateBuckets) if (now >= v.resetAt) rateBuckets.delete(k)
    }
    return true
  }
  hit.count += 1
  return hit.count <= limit
}

export {
  // LLM 配置（index.mjs 与本模块共用，单向依赖，避免循环 import）
  API_KEY, MODEL, ARK_API_KEY, ARK_MODEL,
  // mediastack 配额/特性开关与缓存 TTL（retrieval 代码仍在 index.mjs）
  mediastackUsed, bumpMediastackUsed,
  MS_DAILY_SOFT_CAP, MS_REALTIME_ENABLED, MS_BACKFILL_ENABLED, MS_HEADLINES_ENABLED,
  MS_FOCUS_ENABLED, MS_IMAGE_BACKFILL_ENABLED, MS_HEADLINES_CACHE_MS, MS_REQUEST_CACHE_MS,
  // 计量时区/状态与 mutator
  meterToday, msDay, msUnderSoftCap, rollMsDayToDate,
  msRequestCache, msRequestCacheHits, bumpMsRequestCacheHits,
  saveUsageMeters, recordMediastackUsage, recordLLMUsage, bumpParamExtractCalls, paramExtractStatus,
  bumpMotiveReviewCalls, motiveReviewStatus,
  processStartedAt, autoBudgetGate, costInfo, rateLimitOk, todayVariableCostCny, tokenCostCny,
}
