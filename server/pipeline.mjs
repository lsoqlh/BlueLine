// server/pipeline.mjs — 管线与 cron 编排（web/worker拆分从index.mjs原样搬移）
// 行为零变化：全部函数体/注释与 index.mjs 搬移时版本逐行一致（build 脚本逐块逐字节校验）；
// 本步 cron 仍运行在 index 进程（startServerCron 由 index.mjs 调用）。Step 3 起本模块
// 整体迁移至 worker 进程。
//
// 依赖约束：绝不 import index.mjs（防环）；与 index 共用的写路径小函数
// （persistStateWithBackfill/llmJSON 等）归本模块，index.mjs 反向 import。

import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readJsonLedger, writeJsonLedgerAtomic } from './shared/atomic-json.mjs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { STOCK_TOPICS, storyKindOf, makeStockTopicStory, isCoreMarketStock, isCoreMarketTicker, marketSuffixOfTicker } from './modules/process/stock-topics.mjs'
import { commodityEntryFor, makeCommodityStory } from './modules/collect/commodity-registry.mjs'
import { buildDynamicEntityTerms, linkVerdict, evidenceTickersWith, COMMODITY_ENTITY_TERMS } from './modules/process/ticker-entities.mjs'
import { COMMODITY_PRIMARY_SERIES } from './modules/process/industry-templates.mjs'
import { resolveIndustryProfile, buildIndustryProfilePrompt } from './modules/process/industry-forecast-profiles.mjs' // 行业驱动框架注入
import { detectCompanyActionContext, buildActionContextPrompt, sameFactConflicts } from './modules/process/company-action-context.mjs' // 公司行动定价语境+ # 同事实互斥探测
import { buildMgmtGateCtx, mgmtIntermediaryVerdict } from './modules/predict/management-statements.mjs' // 管理表态中介角色偏移过滤
import { TAXONOMY as SERVER_TAXONOMY, isNonForecastable } from './modules/process/taxonomy.mjs'
import { runDelistedCheck } from './modules/collect/delisted.mjs'
import {
  nodeDb, usingNormalized, normalizeState,
  readStateFile, writeStateFile,
} from './shared/state-store.mjs'
import { LIMITS } from './shared/limits.mjs'
import { v2Publish } from './modules/present/realtime.mjs'
import { llmJSON as llmJSONProvider } from './shared/llm.mjs'
import {
  dedupeEventsDetailed,
  preferredStoryImage,
  stripInternalIds,
  forecastWindowEnd,
  relatedStoriesForForecast,
  valueGateForecastEvents,
  fmtDay, DAY_MS,
  clampSourceQuote, normalizeQuantities, formatQuantityAnchor,
  formatDividendValue,
  // 可见文本长度收口（全站唯一实现）：预测正文三处 + 分析卡两处 +
  // 晨报摘要 + 裁决 note 三处，原为静默 slice，现统一走它（见 util.mjs 函数注释）。
  clampVisibleText,
  // 裁决 note 的头部标记判据（`[翻案 …]` / `[复评 partial→X]` 等前缀整段保留）。
  VERDICT_NOTE_PREFIX_RE,
  // 去重合并的来源并集（不变量D）：结构层与本文件共用同一实现。
  mergeSourceLists,
} from './modules/process/util.mjs'
import {
  API_KEY, ARK_API_KEY,
  meterToday,
  recordLLMUsage,
  tokenCostCny,
  autoBudgetGate,
  paramExtractStatus,
} from './shared/metering.mjs'
import { notifyOpsError } from './shared/alerting.mjs'
import { runHeartbeatCheck, maybeDailySummary } from './shared/heartbeat.mjs'
// 留存闭环：到期提醒 + 周报。只读 DB + dry-run 邮件（零 LLM），
// 调用点在下方「非 LLM 每日维护」区；模块内日期标记防重，异常自行吞掉不阻塞 tick。
import { maybeRunReminders, maybeRunWeeklyDigest } from './modules/present/reminders.mjs'
// 港股资金与筹码：HKEX 每日报告读库 + 一行锚
import { syncHkexDaily } from './modules/collect/hkex-daily.mjs'
// 贴现率锚：与 regime 面板共用同一份 60s 缓存载荷
// 板块归一映射（同向簇监控用；sectors.mjs 反向 import 本模块的 trendOfBars
// 构成 2-循环——两侧绑定均为 export function 提升声明且只在函数调用期解引用，ESM 安全）。
import { sectorOfIndustry } from './modules/collect/sectors.mjs'
import { cnMarketHolidayOf, cnHolidayTableStaleness } from './shared/cn-market-holidays.mjs' // 单 A：CN 权威休市表（EODHD 日历的补充源）
import {
  retrieveMulti, eodhdNewsForTickers, cnZhNewsForSweep,
  exchangeAnnouncementsForTickers, secFilingsForTickers,
  discoveryHeadlines, macroDiscoveryHeadlines, worldHeadlines, prefetchEodhdNewsCache,
} from './modules/collect/retrieval.mjs'
import {
  SYS, DISCOVER_SYS, BOOTSTRAP_SYS,
  sweepPrompt, discoverPrompt, bootstrapPrompt,
  GRADE_SYS, gradePrompt,
  REVIEW_SYS, forecastReviewPrompt,
  ANALYSIS_SYS, ANALYSIS_SECTIONS, analysisPrompt,
  BRIEF_SYS, briefPrompt,
  factorsPrompt, relatedStoriesPrompt,
  calibrationPrompt,
  earningsTrendsPrompt, managementStatementsPrompt,
} from './modules/predict/prompts.mjs'
import {
  fillSourceUrls, fillProposalStoryMedia,
} from './modules/process/structuring.mjs'
import { yahooShortName, fetchQuotes, fetchCcmnSpot, commodityRefForCcmnItem, commoditySpotLabelForRef, fetchCommoditySpotExtras, fetchFredOilSpot, fetchIndexQuotes } from './modules/collect/quotes.mjs'
import { macroCalendarEvents } from './modules/collect/macro-calendar.mjs'
import { MACRO_INDEX_STORIES, macroEntryFor, makeMacroStory, isMacroIndexStoryId } from './modules/collect/macro-index-registry.mjs'
import {
  DATAPRO_KEY, mergeBars, snapshotFromBars,
} from './modules/collect/datapro.mjs'
import { EODHD_KEY, eodhdCallCount, fetchEodBars, fetchEarningsTrends, siteToEod, fetchDividends, fetchUpcomingEarningsBatch, fetchUpcomingDividends, fetchSplitsWindow, fetchExchangeDetails } from './modules/collect/eodhd.mjs'
import { invalidateStateCache, assembleStateChunked, upsertForecastEvent, readUpstreamSignals, readCompanyFactors, readCompanyFundamentals, stockStoryId, forecastForStory, readMarket, readCommodityMarket, writeMarket, mergeSpotDailyBars, writeCommodityMarket, takeNewEntityTickers, readManagementStatements, forecastRecordsByStory, markEventOriginSuperseded } from './shared/db/access.mjs'
import { verifyRow, evidenceBlock, macroSnapshotLineCn } from './modules/predict/verifiers.mjs'
import { runMarketSyncDaily, queueEntityBackfill, marketFailureShouldSkip, eodhdNoCoverageSet } from './modules/collect/market-sync.mjs'
import { buildUpstreamPrompt } from './modules/process/entity-relations.mjs'
import { computeLayerSignals, buildLayerInjectPrompt } from './modules/process/layer-signals.mjs' // Phase 2：注入与显示同函数同源
import { enrichArticleImages } from './modules/collect/images.mjs'
import {
  mergeTickersServer, tickerRuleCandidates, eventFromLLM, materializeServerStories,
  registerStateSources, refreshSecondsForServer,
  planStoryLifecycle,
} from './modules/process/materialize.mjs'
import { beginTask, finishTask, noteSkippedTask, reclaimStaleTasks, startTaskLease } from './shared/task-queue.mjs'
import { isCommodityRef } from './modules/collect/market-cache.mjs'
// 产品模式闸（宏观转向，v0.4）：cron 的
// 个股/行情/价格预测/公告类管线全部由 isMacro() 单开关 gate（不删代码，full 即回滚）。
import { isMacro, isHiddenStoryId, isMacroRedlineText } from './shared/mode.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── .env loader（与 index.mjs 同款复制）──────────────────────────────────────
// 必须复制而非共用：本模块在 index.mjs 的 loadEnv() 之前就被 import 求值，
// 模块级 env 读取（SERVER_CRON_EVIDENCE_LINK_BATCH / STOCK_SNAPSHOT_TTL_MS）
// 需要 .env 先加载。已有环境变量不覆盖（幂等，两处各跑一次无副作用）。
function loadEnv() {
  const p = join(__dirname, '.env')
  if (!existsSync(p)) return
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
loadEnv()

// 建实体必触发回填（治本三件套之二）：persistState 过程中新建的
// 实体（access.mjs 的 ensureCompanyEntity/persistStockEntity 记入 _newEntityTickers）
// 落库后异步排队回填快照+90 日历史（queueEntityBackfill：in-memory 去重 + 失败清单冷却，
// 不阻塞请求）。所有写状态路径统一走这里（替代裸 writeStateFile 调用，共 10 处）。
function persistStateWithBackfill(state) {
  const persisted = writeStateFile(state)
  v2Publish('state.updated', { mode: 'server', count: state?.stories?.length ?? 0 })
  // macro（宏观转向，parent点名项）：新实体已不再创建（access.writeEvent 闸），
  // 但 `takeNewEntityTickers()` 是**进程级 Set**，不 drain 会残留到切换回 full 后突然补刷；
  // 故 macro 下**照常取空队列、只是不入队**（零 EODHD/datapro 请求）。
  const newTickers = takeNewEntityTickers()
  if (isMacro()) {
    if (newTickers.length) console.log(`[persist] macro mode: drained ${newTickers.length} new entity ticker(s) without enqueue (${newTickers.slice(0, 5).join(', ')})`)
  } else {
    for (const t of newTickers) queueEntityBackfill(t)
  }
  return persisted
}

// ── 让出事件循环（ROI单）────────────────────────────────
// 背景：cron tick 里若干段同步工作**紧挨着**跑（读全量 state → 合并 → 写回；
// 写回 → 补链写库），单线程上它们合成一段连续冻结，长度 = 各段之和（实测 tick 尾部
// 读+写 = 1,841.4~1,914.8ms）。
// 每一段之间让出一次事件循环，就把「一次 tick 的合计」切成「单段」：排队中的
// HTTP 响应/SSE 帧在**段与段之间**就能 flush 出去（实测 max 冻结 1,914.8 → 1,116.0ms，
// 同目录 -tail-after*.json）。
// 为什么是 setTimeout(0) 而不是 setImmediate（**实测结论，不是口味**）：
//   · Promise.resolve() 只是微任务，不让出到 poll 阶段，对已排队的 socket 写入完全无效；
//   · setImmediate 只跑到 check 阶段：调用点本身常常就在某个 I/O 回调里（inspector/
//     socket 回调），此时 check 阶段紧跟着当前 poll 阶段 ⇒ 客户端刚发来的那条请求
//     还没被 poll 到就进入下一次同步段。实测 7 次里有 **2 次**没让出成功
//     （pollMax 1,829.7 / 1,896.7ms，与不让出的 1,841.4ms 几乎一样，over100ms=1 而非 2）。
//   · setTimeout(0) 走 timers → poll → check 的**完整下一轮**，实测 12 次全部让出成功
//     （pollMax 1,116.0~1,224.9ms，over100ms=2 = 一段读 + 一段写）。代价是 ≥1ms 计时器
//     延迟，cron 每分钟一次、每 tick 调用几次，可忽略。
// 语义影响：只让出、不改任何数据流；调用点都在 async 上下文里，且都在「取快照之后、
// 写库之前」——期间没有其他同步代码能改 state（写库仍是单次同步事务、原子快照）。
const yieldToLoop = () => new Promise((resolve) => setTimeout(resolve, 0))

// ── tick 起始的全量组装：分段落让出（单）──────────
// 结论先说：这次组装**不能省**（sweep/forecast/analysis/晨报/tick 尾部全量写回都读
// 完整 stories 含 events；persistState 还会按 story.events 反向 reconcile，传半套会把
// 未带到的关联当"已删除"解链）。能做的是把它从「一整段 663~2,361ms 的连续冻结」拆成
// 「≤~150ms 的多段」：access.mjs 的 assembleState 已改成生成器（同步驱动对既有调用方
// 逐字节等价），这里走异步驱动，每个 yield 点让出一次 setTimeout(0)。
// 返回对象与 readStateFile() 完全同形（同一 normalizeState 口径），调用方零改动。
const readStateFileChunked = async () => {
  if (!usingNormalized()) throw new Error('数据库未迁移到规范化 schema（需先跑 migrate-normalize + cutover）')
  return normalizeState(await assembleStateChunked(nodeDb(), yieldToLoop))
}

// 裁决层重建：预测账本落表用的确定性 id（与迁移脚本同口径）
const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')
const SERVER_CRON_ENABLED = LIMITS.cron.enabled
const SERVER_CRON_TICK_MS = LIMITS.cron.tickMs
const SERVER_CRON_DISCOVER_MS = LIMITS.cron.discoverMs
const SERVER_CRON_MAX_SWEEPS = LIMITS.cron.maxSweeps
// 「补齐全部个股」每轮最多处理几只。过去一次要顺序刷完全部个股（64 只 × 1–3 分钟），
// 会霸占 cron 几十分钟、挤掉自动任务。改为增量批次：每轮只处理最需要补的若干只，
// 跨周期推进。需要补的判据：已到刷新期 / 事件数 <3 / 还没有预测。
const SERVER_CRON_STOCK_BATCH = LIMITS.cron.stockBatch
// 证据补链（每日低配额）：对最近一批事件跑 linkVerdict 证据裁决，补上事件文本明确点名
// 却未链接的实体（只加 evidence、不删不改）。纯代码无 LLM 成本，配额 = 事件数封顶 + 24h 一次。
const SERVER_CRON_EVIDENCE_LINK_BATCH = Math.max(1, Number(process.env.SERVER_CRON_EVIDENCE_LINK_BATCH ?? 200))
// 预测门槛（所有路径统一守，含手动端点与 cron；force=true 可绕过）：
//  - events 预测：事件数 >= 3（与基本面分析 ≥3 口径对齐）
//  - 个股 price 涨跌预测：事件数 >= 5（样本太少 LLM 只能抛硬币）
const FORECAST_MIN_EVENTS = 3
// LLM 入口：实现在 llm.mjs（DeepSeek/Doubao 并行竞速，各自独立并发闸）。
// 这里统一把用量回调接到本地 recordLLMUsage（日预算/成本/余额跑道），调用方照旧传 onRetry。
// opts 透传 llm.mjs 的 override（model/maxTokens/reasoningEffort）——预测路径用它走 pro 模型。
async function llmJSON(system, user, onRetry, opts = {}) {
  return llmJSONProvider(system, user, onRetry, { onUsage: (provider, usage) => recordLLMUsage(provider, usage), ...opts })
}
// ── Legacy progress hub (SSE) ──────────────────────────────────────────────
// 与 realtime.mjs 的 v2 通道完全分账。所有回收都走同一个幂等函数，避免 req/res
// close/error、心跳和背压各自删一半状态而留下定时器或空 ID。
const progressClients = new Map() // id -> Set<http.ServerResponse>
const progressResponses = new Set()
const progressIps = new Map() // ip -> active connection count
const progressMeta = new Map() // res -> { id, ip, req, heartbeat, listeners }
const progressCounters = { rejectedGlobal: 0, rejectedIp: 0, rejectedId: 0, reapedBackpressure: 0, writeErrors: 0 }

function cleanupProgressClient(res, { destroy = false } = {}) {
  const meta = progressMeta.get(res)
  if (!meta) return
  progressMeta.delete(res)
  progressResponses.delete(res)
  clearInterval(meta.heartbeat)
  meta.req.off('close', meta.onRequestClose)
  res.off('close', meta.onResponseClose)
  res.off('error', meta.onResponseError)
  const clients = progressClients.get(meta.id)
  clients?.delete(res)
  if (clients && !clients.size) progressClients.delete(meta.id)
  const ipCount = (progressIps.get(meta.ip) ?? 1) - 1
  if (ipCount > 0) progressIps.set(meta.ip, ipCount)
  else progressIps.delete(meta.ip)
  if (destroy && !res.destroyed) {
    try { res.destroy() } catch { /* already closed */ }
  }
}

function writeProgressFrame(res, line) {
  const meta = progressMeta.get(res)
  if (!meta) return false
  if (res.destroyed || res.writableEnded) {
    cleanupProgressClient(res)
    return false
  }
  try {
    res.write(line)
  } catch {
    progressCounters.writeErrors++
    cleanupProgressClient(res, { destroy: true })
    return false
  }
  // write() 的返回值只说明本次是否进入内核缓冲；真正的内存水位是 writableLength。
  if (Number(res.writableLength || 0) > LIMITS.sse.maxBufferedBytes) {
    progressCounters.reapedBackpressure++
    cleanupProgressClient(res, { destroy: true })
    return false
  }
  return true
}

function subscribeProgressClient(req, res, id, ip, { head = false } = {}) {
  if (progressResponses.size >= LIMITS.sse.globalMax) {
    progressCounters.rejectedGlobal++
    return { ok: false, status: 429, error: 'too many progress streams globally' }
  }
  const normalizedIp = String(ip || 'unknown')
  if ((progressIps.get(normalizedIp) ?? 0) >= LIMITS.sse.perIpMax) {
    progressCounters.rejectedIp++
    return { ok: false, status: 429, error: 'too many progress streams for this ip' }
  }
  const existing = progressClients.get(id)
  if (existing && existing.size >= LIMITS.sse.maxClientsPerId) {
    progressCounters.rejectedId++
    return { ok: false, status: 429, error: 'too many clients for this progress id' }
  }
  // HEAD 与 GET 共用全部准入判据，但不占连接槽、不写无限响应体、不起心跳。
  if (head) return { ok: true, head: true }
  const meta = { id, ip: normalizedIp, req, heartbeat: null }
  meta.onRequestClose = () => cleanupProgressClient(res)
  meta.onResponseClose = () => cleanupProgressClient(res)
  meta.onResponseError = () => cleanupProgressClient(res, { destroy: true })
  progressMeta.set(res, meta)
  progressResponses.add(res)
  progressIps.set(normalizedIp, (progressIps.get(normalizedIp) ?? 0) + 1)
  if (existing) existing.add(res)
  else progressClients.set(id, new Set([res]))
  req.once('close', meta.onRequestClose)
  res.once('close', meta.onResponseClose)
  res.on('error', meta.onResponseError)
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
  } catch {
    progressCounters.writeErrors++
    cleanupProgressClient(res, { destroy: true })
    return { ok: true }
  }
  if (writeProgressFrame(res, ': connected\n\n')) {
    meta.heartbeat = setInterval(() => writeProgressFrame(res, ': hb\n\n'), LIMITS.sse.heartbeatMs)
    meta.heartbeat.unref?.()
  }
  return { ok: true }
}

function progressStats() {
  let heartbeats = 0
  for (const meta of progressMeta.values()) if (meta.heartbeat) heartbeats++
  return {
    clients: progressResponses.size,
    ids: progressClients.size,
    ips: progressIps.size,
    heartbeats,
    ...progressCounters,
  }
}

function emitProgress(id, payload) {
  const clients = progressClients.get(id)
  if (!clients?.size) return
  const line = `data: ${JSON.stringify(payload)}\n\n`
  // writeProgressFrame 可能当场从 Set 删除；JS Set 迭代对此是安全的。
  for (const res of clients) writeProgressFrame(res, line)
  if (!clients.size) progressClients.delete(id)
}

// 离线安全回归直测同一个实现，不复制一套 SSE 状态机；emitProgress 在文件尾部统一导出。
export { subscribeProgressClient, progressStats }
// 在 per-story 锁下运行 sweep：同一专题已在刷（cron 或手动）则直接跳过，不重复消耗 LLM。
async function withSweepLock(storyId, fn) {
  if (!storyId || sweepingStoryIds.has(storyId)) return { skipped: true }
  sweepingStoryIds.add(storyId)
  try {
    return await fn()
  } finally {
    sweepingStoryIds.delete(storyId)
  }
}
async function serverSweepStory(state, story, { skipGdelt = false } = {}) {
  const query = story.query ?? story.title
  const queryEn = story.queryEn ?? null
  // ── 信源优先级三层（executeSweep / 同口径）──
  // 抓取顺序「公告→SEC→EODHD→中文源→RSS/GDELT」：公告（交易所+SEC EDGAR）与
  // EODHD/中文源先抓先拼装（官方一手/高价值源优先占 LLM 上下文与 URL 去重名额），
  // 基础检索 retrieveMulti（mediastack/Google/Bing RSS → GDELT 降级链）最后追加兜底。
  // 缓存语义不变：优先级源每轮现抓（拼装顺序在本层决定）；公告/EDGAR 文章的事件
  // 经 fillSourceUrls 的 isAnnouncementArticle 判定升格 official、去重保留最高 tier
  // 由 applySweepResult 的 sourceTiers 映射收口——两条收口与手动路径共用。
  const prioArticles = []
  const prioVias = []
  const seenPrio = new Set()
  const appendPrio = (added, tag) => {
    const fresh = added.filter((a) => !a.url || !seenPrio.has(a.url))
    for (const a of fresh) if (a.url) seenPrio.add(a.url)
    if (fresh.length) { prioArticles.push(...fresh); prioVias.push(tag) }
    return fresh.length
  }
  // ── macro 源闸（v0.4 「采集」）────────────────────────────
  // 宏观形态下这四类源整段跳过（不删代码，full 逐字节恢复；与 executeSweep 同一口径）：
  //   ① 交易所公告（ASX/cninfo/HKEX/东财/NSE）＝个股一手公告，宏观形态不采集；
  //   ② SEC EDGAR filing；③ EODHD news（付费源，零请求）；④ 东财/新浪个股搜索。
  // 基础检索（mediastack/GDELT/Google/Bing RSS）保留——宏观内容的主来源。
  if (!isMacro()) {
  // 1) 交易所公告源（ASX + cninfo 巨潮 + 东财公告 + HKEX 披露易 + NSE）：个股动态
  // 第一手来源，免费无 quota。.AX 路由 ASX、.SS/.SZ 路由 cninfo、.HK 路由 HKEX、
  // .NS 路由 NSE；刷新看最近 30 天窗口（与 executeSweep 同口径；无 tickers 的专题
  // 空转返回 []）。
  try {
    const anns = await exchangeAnnouncementsForTickers(story.tickers, {
      startDate: fmtDay(new Date(Date.now() - 30 * DAY_MS)),
      endDate: fmtDay(new Date()),
    })
    if (anns.length) {
      const annSources = [...new Set(anns.map((a) => a.source).filter(Boolean))]
      const n = appendPrio(anns, annSources.join('+'))
      if (n) console.log(`[cron] exchange announcements: +${n} (${annSources.join(', ')}; ${(story.tickers ?? []).join(', ') || 'n/a'})`)
    }
  } catch (err) {
    console.log(`[cron] exchange announcements fetch failed (non-fatal): ${err.message}`)
  }
  // 2) SEC EDGAR 官方公告（免费）：专题带美股代码（含 BHP/RIO 等 ADR）时并入近期
  // filing，作为媒体报道之外的官方层；刷新看最近 30 天。
  try {
    const filings = await secFilingsForTickers(story.tickers, {
      sinceMs: Date.now() - 30 * DAY_MS,
    })
    if (filings.length) {
      const n = appendPrio(filings, 'sec-edgar')
      if (n) console.log(`[cron] SEC EDGAR: +${n} filings (${(story.tickers ?? []).join(', ') || 'n/a'})`)
    }
  } catch (err) {
    console.log(`[cron] SEC EDGAR fetch failed (non-fatal): ${err.message}`)
  }
  // 3) EODHD 英文新闻（个股sweep追加源，接入）：cron 常规刷新同样并入
  // （刷新窗口最近 30 天）。只对个股（kind='stock'）——专题多 ticker 会放大 EODHD
  if (storyKindOf(story) === 'stock' && (story.tickers ?? []).length) {
    try {
      const eod = await eodhdNewsForTickers(story.tickers, {
        from: fmtDay(new Date(Date.now() - 30 * DAY_MS)),
        to: fmtDay(new Date()),
      })
      if (eod.length) {
        const n = appendPrio(eod, 'eodhd-news')
        if (n) console.log(`[cron] EODHD news: +${n} articles (${story.tickers.join(', ')})`)
      }
    } catch (err) {
      console.log(`[cron] EODHD news fetch failed (non-fatal): ${err.message}`)
    }
  }
  // 4) 中文免费源（东财搜索 + 新浪搜索 + 东财公告，接入，retrieval岗）：
  // cron 常规刷新的 .SS/.SZ 个股中文主源（窗口最近 30 天）。英文查询/ASX 在
  // cnZhNewsForSweep 内跳过（benchmark）。
  if (storyKindOf(story) === 'stock' && (story.tickers ?? []).some((t) => /\.(SS|SZ)$/i.test(t))) {
    try {
      const cn = await cnZhNewsForSweep(query, story.tickers, {
        startDate: fmtDay(new Date(Date.now() - 30 * DAY_MS)),
        endDate: fmtDay(new Date()),
      })
      if (cn.length) {
        const n = appendPrio(cn, 'eastmoney-sina')
        if (n) console.log(`[cron] CN zh sources: +${n} articles (${story.tickers.join(', ')})`)
      }
    } catch (err) {
      console.log(`[cron] CN zh sources fetch failed (non-fatal): ${err.message}`)
    }
  }
  } // ← if (!isMacro()) 个股专属源段结束
  // 5) 基础检索（mediastack/Google/Bing RSS → GDELT 降级链，兜底层）：URL 与优先级源
  // 去重后拼装在最后。cron 并行路径 skipGdelt（GDELT 全域共享配额 + 6s 限速，并发
  // 会瞬间撞限），此口径不变。
  const base = await retrieveMulti(query, queryEn, { timespan: '7d', skipGdelt })
  const baseArticles = base.articles ?? []
  const baseAdded = baseArticles.filter((a) => !a.url || !seenPrio.has(a.url))
  const articles = [...prioArticles, ...baseAdded]
  const via = [...prioVias, base.via ?? 'none'].filter(Boolean).join(' + ')
  if (!articles.length) {
    // 无文章也算「尝试过刷新」：推进 lastRefreshed/nextRefreshIn 让本 story 退出到期窗口。
    // 否则绝望个股（检索永远空手）每 tick 都被 longTail/到期队列重选，48h 被刷 142 次；
    // 同时给 empty_streak 生命周期提供「本轮 sweep 过」的轮次信号（persistStockEntity
    // 以 lastRefreshed 前进判定 sweep 轮）。
    story.lastRefreshed = Date.now()
    story.nextRefreshIn = refreshSecondsForServer(story.urgency, sweepKindFor(story), LIMITS.cron.commoditySweepSeconds)
    return { added: 0, via, note: 'no articles' }
  }
  await enrichArticleImages(articles, { max: 24 })
  const out = await llmJSON(SYS, sweepPrompt({
    query,
    queryEn,
    timespan: '7d',
    backfill: false,
    story: { title: story.title, dek: story.dek, urgency: story.urgency, stock: storyKindOf(story) === 'stock' },
    existing: (story.events ?? []).map((e) => ({ date: e.date, title: e.title })),
    articles,
    taxonomy: SERVER_TAXONOMY,
  }))
  fillSourceUrls(out?.events, articles)
  return applySweepResult(state, story, out, { via, articlesChecked: articles.length })
}

// ── stock-sweep 误归因治本（trader-）────────────────────────
// 标题主体裁决：动态实体字典命中「其他公司名/别名/代码」（商品 SPOT-* 种子键与
// commodity 类型实体行排除）时返回首个命中键；空 = 无他司主体证据。口径与
// linkVerdict / 审计脚本 scripts/audit-stock-sweep-attribution.mjs 同源
// （termHit/baseHit 语义经 linkVerdict 复用）。与 management-statements.mjs 的
// 同名辅助双写（口径以 ticker-entities.mjs 为源，改动需两边同步）。
function firstOtherCompanyEvidence(dict, ownSym, text, commodityRefs) {
  const ownUpper = String(ownSym ?? '').toUpperCase()
  for (const sym of Object.keys(dict ?? {})) {
    if (sym.toUpperCase() === ownUpper) continue
    if (Object.prototype.hasOwnProperty.call(COMMODITY_ENTITY_TERMS, sym)) continue
    if (commodityRefs?.has(sym)) continue
    if (linkVerdict(dict, sym, text) === 'evidence') return sym
  }
  return null
}

// 个股 sweep 事件的属主链接裁决（纯函数，供 applySweepResult 与离线单测共用）：
//   null        —— 放行（本公司被文本点名，或没有任何他司主体证据）
//   otherSym    —— 拦截（本公司未被点名且事件主体是他司 otherSym）
// 只拦「明确他司主体」。宏观/板块/研报稿（审计「无任何公司证据」桶，如「钢厂利润
// 薄弱」）没有他司名，放行——全拒会重演 002460.SZ 零链接 → 个股视图不可见 → 去重
export function stockSweepAttributionWithheld(dict, ticker, text, commodityRefs) {
  if (!dict || !ticker || !text) return null
  if (linkVerdict(dict, ticker, text) === 'evidence') return null
  return firstOtherCompanyEvidence(dict, ticker, text, commodityRefs)
}

// 误归因拦截批处理（纯函数，供applySweepResult与离线单测共用）：
// 对每条事件做属主裁决，返回 { events: 放行集, withheld: 拦截审计项 }。
// withheld 项含 title/date/eventKey（sha1(date|title) 前 12 位，事件此刻尚无 id——
// id 由下方 fresh 映射的 eventFromLLM 才分配）/evidence（证据实体键）/evidenceName
// （实体显示名）/ownerTracked。ownerTracked=false（证据实体在 entities 表中不存在或
// tracked=0）是「永久静默丢弃」风险子集：真身公司不在任何 sweep 选题中，事件无人
// 重新捞回——调用方必须在日志中 owner-untracked 标记，供治理侧人工复核恢复。
export function withholdMisattributedEvents(dict, ticker, events, entityRowMap, commodityRefs) {
  const kept = []
  const withheld = []
  for (const ev of events ?? []) {
    if (!ev?.title) { kept.push(ev); continue }
    const text = `${ev.title ?? ''} ${ev.summary ?? ''}`
    const other = stockSweepAttributionWithheld(dict, ticker, text, commodityRefs)
    if (!other) { kept.push(ev); continue }
    const owner = entityRowMap?.get(other)
    withheld.push({
      title: String(ev.title).slice(0, 120),
      date: ev.date ?? null,
      eventId: typeof ev.id === 'string' && ev.id ? ev.id : null,
      eventKey: sha1(`${ev.date ?? ''}|${ev.title ?? ''}`).slice(0, 12),
      evidence: other,
      evidenceName: owner?.name_zh ?? owner?.name ?? other,
      ownerTracked: Boolean(owner) && Number(owner?.tracked ?? 1) === 1,
    })
  }
  return { events: kept, withheld }
}

// 把一次 sweep/回填的 LLM 结构化结果应用到 story（events 合并去重 / 紧急度 /
// marketPrimary 粘性 / 专题级 ticker / 封面 / 刷新节奏）。serverSweepStory 与
// 手动 /api/sweep 的服务端落库共用（前还有 runBulkBackfill 深回填，
// 已随 /api/admin/backfill-all 删除），口径与 cron 完全一致。
function applySweepResult(state, story, out, { via, articlesChecked = 0 } = {}) {
  // 误归因裁决闸（trader-，审计化）：个股 sweep 的 LLM 事件
  // 在进去重/落库前过主体裁决——事件点名他司且未点名本公司 → 从 out.events 移除
  // （落库与回传浏览器的 payload 同源移除，浏览器不会回灌重挂）。本闸只治新建，
  // 存量老链接不动。每条被拦事件出审计日志 `[sweep] withheld`（title/本股 ticker/
  // 证据实体名/eventKey/owner-untracked 标记）：证据实体 tracked 时会由它自己的 sweep
  // 以 query（公司名锚定）重新捞回写入；证据实体不存在或 untracked 时无人捞回 → 属
  // 永久丢弃风险子集，日志打 owner-untracked 供治理侧复核恢复。
  if (usingNormalized() && storyKindOf(story) === 'stock') {
    const gateTicker = String(story?.tickers?.[0] ?? '')
    if (gateTicker && Array.isArray(out?.events) && out.events.length) {
      try {
        const gateRows = nodeDb().prepare(`SELECT ref, ticker, name, name_zh, aliases, tracked, type FROM entities`).all()
        const gateDict = buildDynamicEntityTerms(gateRows, STOCK_TOPICS)
        const gateCommodityRefs = new Set(gateRows.filter((r) => r.type === 'commodity').map((r) => r.ref))
        const gateRowMap = new Map(gateRows.map((r) => [(r.ticker ?? r.ref), r]))
        const gated = withholdMisattributedEvents(gateDict, gateTicker, out.events, gateRowMap, gateCommodityRefs)
        for (const w of gated.withheld) {
          console.log(`[sweep] withheld title="${w.title}" stock=${gateTicker} evidence=${w.evidenceName}(${w.evidence}) eventId=${w.eventId ?? 'null(未落库)'} eventKey=${w.eventKey} date=${w.date ?? '-'}${w.ownerTracked ? '' : ' owner-untracked'}`)
        }
        out.events = gated.events
        if (gated.withheld.length) {
          const untracked = gated.withheld.filter((w) => !w.ownerTracked).length
          console.log(`[sweep] 误归因拦截 ${story.id}: 本轮移除 ${gated.withheld.length} 条他司主体事件（其中 owner-untracked ${untracked} 条，永久丢弃风险，需治理复核）`)
        }
      } catch (err) {
        console.log(`[sweep] 误归因裁决闸失败（静默放行本轮事件）: ${err?.message ?? err}`)
      }
    }
  }
  // B 治本：去重命中时把新副本的 tickers/companies 并入旧行
  // （写库时 writeEvent 的链接 INSERT OR IGNORE 取并集），不再整体丢弃——旧行因此
  // 获得新副本携带的实体链接（曾致：清洗删除非核心链接后旧副本零链接，新副本被去重
  // 丢弃，链接永不补回）。去重判据本身不变（kept 与 dedupeEvents 同源同序）。
  // D 路多维指纹：商品专题页把域身份（SPOT-* ref）注入去重——
  // C1b 自动档（同商品+量级数值）只在商品页 sweep 内生效，与实体域聚类同口径。
  const scopeCommodityRefs = typeof story?.id === 'string' && story.id.startsWith('commodity-')
    ? [story.id.slice('commodity-'.length)]
    : null
  // 保留最高 tier：存量行只有 sourceIds，用 sources 注册表
  // 映射回 tier 才能比较「official>wire>mainstream>其余」。
  const sourceTiers = new Map((state.sources ?? []).map((s) => [s.id, s.tier]))
  const { kept, merged, replaced } = dedupeEventsDetailed(out?.events ?? [], story.events ?? [], { scopeCommodityRefs, sourceTiers })
  for (const m of merged) {
    if (!m?.into || !m?.event) continue
    if (Array.isArray(m.event.tickers) && m.event.tickers.length) {
      m.into.tickers = mergeTickersServer(m.into.tickers ?? [], m.event.tickers)
    }
    if (Array.isArray(m.event.companies) && m.event.companies.length) {
      const seen = new Set((m.into.companies ?? []).map((c) => c?.name))
      const adds = m.event.companies.filter((c) => c?.name && !seen.has(c.name))
      if (adds.length) m.into.companies = [...(m.into.companies ?? []), ...adds]
    }
    // D：sources 取并集，不丢证据。新副本的源先经注册表拿 id
    // （registerStateSources 幂等、保序），再并进旧行的 sources/sourceIds——
    // 主源由 mergeSourceLists 按 tier 重排为最高者，前端展示与 event_sources 落库同源。
    if (Array.isArray(m.event.sources) && m.event.sources.length) {
      const ids = registerStateSources(state, m.event.sources)
      const withIds = m.event.sources.map((s, i) => ({ ...s, id: ids[i] }))
      m.into.sources = mergeSourceLists(m.into.sources ?? [], withIds)
      m.into.sourceIds = [...new Set([...(m.into.sourceIds ?? []), ...ids])]
    }
  }
  // replaced：新副本 tier 更高 → story.events 旧行槽位原位换新胜者（旧行对象引用在
  // body.existing 与库内同源时靠 identity 命中；换上的新事件走 eventFromLLM 分配 id，
  // 旧行随 persistState 解除 story_events 链接）。找不到旧行（如浏览器 body 与库内
  // 状态不同源）时回落为普通追加，不吞事件。
  const consumed = new Set()
  for (const r of replaced ?? []) {
    const i = (story.events ?? []).indexOf(r.into)
    if (i < 0) continue
    const prev = story.events[i]
    const next = eventFromLLM(state, r.event, story.id, i)
    // 防复发（根因）：旧行被新胜者原位替换后，下一笔 persistState
    // 会解除它的 story_events 链接；这里先把「被替换」落成一等标记 origin='superseded'
    // （幂等、只补空 origin），避免它以无标记孤儿形态被 db-doctor 持续计数。物理删除/归档否决
    // ——账本 evidence_event_ids 仍引用这些事件 id（实测349事件/605行）。标记失败只告警。
    if (prev?.id && prev.id !== next.id) {
      try { markEventOriginSuperseded(nodeDb(), prev.id) } catch (err) { console.log(`[p2-2] mark superseded failed ${prev.id}: ${err?.message ?? err}`) }
    }
    // D：替换胜者时把**旧行的来源并集**带过去——换主源不等于丢证据
    // （旧行可能挂着新副本没有的官方链接）。主源仍由 mergeSourceLists 按 tier 取最高。
    if (Array.isArray(prev?.sources) && prev.sources.length) {
      next.sources = mergeSourceLists(next.sources ?? [], prev.sources)
      next.sourceIds = [...new Set([...(next.sourceIds ?? []), ...(prev.sourceIds ?? [])])]
    }
    story.events[i] = next
    consumed.add(r.event)
  }
  const freshRaw = kept
    .filter((e) => !consumed.has(e))
    .filter((e) => e?.title && e?.date && !Number.isNaN(+new Date(e.date)))
    .map((e, i) => eventFromLLM(state, e, story.id, i))
  // ── 跨专题「同日同题」去重（防复发）────────────────────────────
  // 根因（final- - - 实锤第4组）：dedupeEventsDetailed 只有**本 story**
  // 的事件视图，两个不同专题各自 sweep 到同一篇稿时各由 eventFromLLM 分配新 srv-* id ⇒ 库里
  // 出现同 (date,title) 两行（exact-duplicates 49→3 后又 3→4）。判据与 db-doctor
  // `exact-duplicates`（GROUP BY title,date）同源：date 取 YYYY-MM-DD、title 仅 trim 全等
  // （近重复仍归 dedupeEventsDetailed 的 Jaccard 族，不另立模糊判据）。
  // 处置：零 DDL、零删除——命中既有行则**复用其 event id 建链接**（同一事件可挂多个专题），
  // 新副本的 tickers/sources 并入既有行（证据不丢），不新建行。跨 tick 的第二笔必然能在
  // state 里看到第一笔（persist 后才进下一次组装）；同 tick 内 state 已原地追加，故亦可见。
  const crossStoryIndex = new Map()
  const crossKeyOf = (e) => `${String(e?.date ?? '').slice(0, 10)}\u0000${String(e?.title ?? '').trim()}`
  for (const st of state?.stories ?? []) {
    for (const ev of st?.events ?? []) {
      if (!ev?.id || !ev?.date || !ev?.title) continue
      const k = crossKeyOf(ev)
      if (!crossStoryIndex.has(k)) crossStoryIndex.set(k, ev)
    }
  }
  const idsInStory = new Set((story.events ?? []).map((e) => e?.id))
  const crossLinked = []
  const fresh = []
  for (const e of freshRaw) {
    const hit = crossStoryIndex.get(crossKeyOf(e))
    if (!hit || hit.id === e.id) { fresh.push(e); continue }
    if (idsInStory.has(hit.id)) continue // 同一 story 已有该行（正常应被批内去重吸收）：丢弃新副本，不重复挂链接
    const mergedEvent = { ...hit }
    if (Array.isArray(e.tickers) && e.tickers.length) mergedEvent.tickers = mergeTickersServer(hit.tickers ?? [], e.tickers)
    if (Array.isArray(e.companies) && e.companies.length) {
      const seen = new Set((hit.companies ?? []).map((c) => c?.name))
      const adds = e.companies.filter((c) => c?.name && !seen.has(c.name))
      if (adds.length) mergedEvent.companies = [...(hit.companies ?? []), ...adds]
    }
    if (Array.isArray(e.sources) && e.sources.length) {
      try {
        const ids = registerStateSources(state, e.sources)
        const withIds = e.sources.map((sv, i) => ({ ...sv, id: ids[i] }))
        mergedEvent.sources = mergeSourceLists(hit.sources ?? [], withIds)
        mergedEvent.sourceIds = [...new Set([...(hit.sourceIds ?? []), ...ids])]
      } catch { /* 源并集失败不阻断：保留既有行原件（链接仍复用） */ }
    }
    crossLinked.push({ title: String(e.title).slice(0, 40), date: String(e.date).slice(0, 10), reuseId: hit.id })
    fresh.push(mergedEvent)
  }
  if (crossLinked.length) {
    console.log(`[dedupe-cross-story] ${story.id}: ${crossLinked.length} 条同日同题事件复用既有 event id（未新建行）：${crossLinked.slice(0, 5).map((x) => `${x.date}|${x.title}→${x.reuseId}`).join('；')}`)
  }
  // 同事实互斥告警：本轮新增事件（已过标题去重）与 story 既有
  // 事件逐条做同事实探测——「同实体 + 同事实主题（分红/可行性研究）+ 近邻日期 + 数值/日期冲突
  // 或强标题相似」，命中即告警。标题相似度去重覆盖不到「38 天间隔 + 改写标题」的同事实
  // （SVL DFS 实锤：07-21 成果 / 08-28 二次报道），故此闸补的是**主题+时间邻域**维度。
  // **只告警不处置**：合并/改写/删除是数据治理动作，需确认（红线）。
  if (fresh.length && Array.isArray(story.events) && story.events.length) {
    const hits = []
    for (const e of fresh) {
      for (const c of sameFactConflicts(e, story.events)) {
        hits.push(`"${String(e.title).slice(0, 28)}…"(${String(e.date).slice(0, 10)}) ↔ "${c.title.slice(0, 28)}…"(${c.date}) ${c.theme}/${c.reason} 相隔 ${c.days} 天`)
      }
    }
    if (hits.length) {
      console.log(`[same-fact] ${story.id} 本轮新增 ${fresh.length} 条，疑似同事实互斥 ${hits.length} 对：`)
      for (const h of hits.slice(0, 5)) console.log(`  · ${h}`)
    }
  }
  story.events = [...(story.events ?? []), ...fresh].sort((a, b) => +new Date(a.date) - +new Date(b.date))
  story.urgency = out.urgency && out.urgency >= 1 && out.urgency <= 5 ? out.urgency : story.urgency
  // marketPrimary 粘性化：LLM 每次 sweep 的判断有噪声，曾把已标记的股市专题反复刷掉。
  // 个股页锁定 true；专题允许 false→true 与初始化，不允许 true→false（要改走人工编辑）。
  if (storyKindOf(story) === 'stock') story.marketPrimary = true
  else if (out.marketPrimary === true) story.marketPrimary = true
  else if (typeof out.marketPrimary === 'boolean' && story.marketPrimary == null) story.marketPrimary = out.marketPrimary
  // 个股专题（kind:'stock'）的 story 级 ticker 锁定为自身——动态里提到同行公司
  // （力拓动态提必和必拓）只保留在事件级 tickers，不能长到专题身份上
  story.tickers = storyKindOf(story) === 'stock' && story.tickers?.length
    ? [story.tickers.find((t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}` === story.id) ?? story.tickers[0]]
    : mergeTickersServer(story.tickers, out.relatedTickers, tickerRuleCandidates({ ...story, events: [...(story.events ?? []), ...fresh] }))
  story.imageUrl = preferredStoryImage([...fresh, ...(story.events ?? [])], story.imageUrl)
  story.lastRefreshed = Date.now()
  story.nextRefreshIn = refreshSecondsForServer(story.urgency, sweepKindFor(story), LIMITS.cron.commoditySweepSeconds)
  story.updatedByAgent = '服务器自动任务'
  // crossLinked（加性字段）：本轮「同题同日复用既有 event id」条数——added 仍
  // 表示本轮并入 story 的事件数（含复用），二者差值 = 实际新建行数，便于日志/巡检区分。
  return { added: fresh.length, crossLinked: crossLinked.length, via, note: out.note ?? '', articlesChecked }
}

// deepBackfillStory（90 天深回填，原 runBulkBackfill 专用）
// 已随 /api/admin/backfill-all 删除。90 天深回填能力等价于 /api/sweep 的
// backfill + timespan='3m'（前端 timespanForStart 按专题起始日选择，上限 3m）。

async function serverDiscoverStories(state) {
  // macro：发现输入换宏观 headlines（Google News WORLD/BUSINESS 中英各一次，
  // Bing 兜底），并受护栏约束——新增专题 ≤12/日、活跃总量 ≤80（达限只暂停新建，
  // 不删/不归档）。full 模式走原 discoveryHeadlines，零改动。
  const macro = isMacro()
  // 活跃总量闸（先判，省一次检索/LLM）
  const activeTopics = (state.stories ?? []).filter((s) => storyKindOf(s) === 'topic' && s?.status !== 'closed').length
  if (macro && activeTopics >= LIMITS.macro.maxActiveTopics) {
    console.log(`[cron] discover skipped: active topics ${activeTopics} >= maxActiveTopics ${LIMITS.macro.maxActiveTopics}`)
    return 0
  }
  // 每日新建闸（简单计数：meta.macroDiscover = { day, created }，随 state 持久化）
  const dayKey = meterToday()
  const counter = state.meta?.macroDiscover ?? { day: dayKey, created: 0 }
  if (macro && counter.day !== dayKey) { counter.day = dayKey; counter.created = 0 }
  const remainingToday = macro ? Math.max(0, LIMITS.macro.maxNewTopicsPerDay - Number(counter.created ?? 0)) : Infinity
  const remainingActive = macro ? Math.max(0, LIMITS.macro.maxActiveTopics - activeTopics) : Infinity
  const remaining = Math.min(remainingToday, remainingActive)
  if (macro && remaining <= 0) {
    console.log(`[cron] discover skipped: daily new-topic cap reached (${counter.created}/${LIMITS.macro.maxNewTopicsPerDay})`)
    return 0
  }
  const headlines = macro ? await macroDiscoveryHeadlines(90) : await discoveryHeadlines(90)
  if (!headlines.length) return 0
  await enrichArticleImages(headlines, { max: 20 })
  const out = await llmJSON(DISCOVER_SYS, discoverPrompt({
    existingTitles: (state.stories ?? []).map((s) => s.title),
    headlines,
    taxonomy: SERVER_TAXONOMY,
    focus: null,
  }))
  fillProposalStoryMedia(out?.stories, headlines)
  const proposals = Array.isArray(out?.stories) ? out.stories : []
  const added = materializeServerStories(state, macro ? proposals.slice(0, remaining) : proposals)
  if (added.length) state.stories.push(...added)
  if (macro) {
    counter.day = dayKey
    counter.created = Number(counter.created ?? 0) + added.length
    state.meta.macroDiscover = counter
    if (added.length) console.log(`[cron] macro discover: +${added.length} topics (${counter.created}/${LIMITS.macro.maxNewTopicsPerDay} today, ${activeTopics + added.length}/${LIMITS.macro.maxActiveTopics} active)`)
  }
  return added.length
}

async function serverBootstrapStories(state) {
  const headlines = await worldHeadlines()
  if (!headlines.length) return 0
  await enrichArticleImages(headlines, { max: 30 })
  const out = await llmJSON(BOOTSTRAP_SYS, bootstrapPrompt({ headlines, taxonomy: SERVER_TAXONOMY }))
  fillProposalStoryMedia(out?.stories, headlines)
  const added = materializeServerStories(state, out?.stories ?? [])
  if (added.length) state.stories.push(...added)
  return added.length
}
let cronBusy = false
// 高峰暂停日志降噪：模块级 flag，只在进入/离开高峰时各打一行，不每分钟刷屏。
// （服务重启后 flag 归零，下一个高峰 tick 重新打 begin，符合预期。）
let cronPeakActive = false
// TASK_ALREADY_RUNNING 挡回的观测状态。事故里这个分支
// **既不写日志也不告警**：僵尸行挡回了 3 天，每分钟一次、全部无声。
// 计数器语义：连续被挡的 tick 数（成功起跑即归零）；首次挡回记一行日志，
// 之后按 LIMITS.taskQueue.blockedLogMs 节流；累计时长超 blockedAlertMs 告警一次。
let cronBlockedSince = null
let cronBlockedTicks = 0
let cronBlockedLastLogAt = 0
let cronBlockedAlerted = false
/** LLM key 可用（= 有 DeepSeek 或 Doubao 任一 key）：只挡需要 LLM 的段，非 LLM 每日维护
 * 照常跑（此前runServerCron/startServerCron两处都是「无key整停」）。
 *  进程内一次性日志 flag（无 key 是持久状态，不每 tick 刷屏）。 */
const llmAvailable = Boolean(API_KEY || ARK_API_KEY)
let noLlmKeyLogged = false
let maintenanceMode = false
// 手动触发的 cron 在自动任务运行期间排队（而不是直接 409）：自动 cron 几乎每分钟都在跑，
// 若每次都拒绝，运维面板的"运行后台任务/补齐个股"几乎永远点不了。重复点击合并为一次待执行。
let pendingManualCron = null
function enqueueManualCron(reason, opts = {}) {
  if (cronBusy || maintenanceMode) {
    pendingManualCron = { reason, opts }
    return { queued: true }
  }
  pendingManualCron = null
  void runServerCron(reason, { ...opts, force: true })
    .catch((err) => console.log(`[admin] ${reason} failed: ${err?.message ?? err}`))
  return { started: true }
}
function drainPendingManualCron() {
  const pending = pendingManualCron
  if (!pending) return
  pendingManualCron = null
  void runServerCron(pending.reason, { ...pending.opts, force: true })
    .catch((err) => console.log(`[admin] ${pending.reason} failed: ${err?.message ?? err}`))
}
// 正在被 sweep 的专题 id（cron 与手动 /api/sweep 共用）。避免同一专题被 cron 和管理员
// 浏览器并发重复刷新（过去 cron 不注册 sweep:<id> 任务键，会和手动刷新撞车、重复消耗 LLM）。
const sweepingStoryIds = new Set()
/**
 * 服务器侧自动建个股实体（与前端 ensureStockTopic 同一套语义）：
 * 扫描专题级与事件级 tickers，任何被事件提及的公司（不限白名单）若尚无 tracked 实体，
 * 建一个空时间线个股视图（lastRefreshed=0）。写入时 persistStockEntity 把它落为 entities
 * 行（tracked=1），下轮 cron 选题会 sweep 该公司 query 并生成预测。
 * 纯本地操作，不消耗 LLM。
 *
 * 残余收口：人工确认下线的实体（metadata.untrackedAt
 * scripts/untrack-delisted.mjs 写入）**不建新壳**。persistStockEntity 的新壳分支虽已挡住
 * 「建壳即复活 tracked=1」（access.mjs），但壳仍会进 state.stories，被 sweep 选题
 * （下方 due/longTail 的 stock 过滤只认 kind==='stock'，且未刷过的壳排最前）捞走——
 * 死票继续烧检索/LLM 配额。判据边界（与 access.mjs 同款）：**只跳显式人工标记**，
 * 「从未 tracked」的行行为逐字不变；运维删标记即恢复。db 可注入（测试用；生产走 nodeDb()）。
 */
export async function buildServerStockTopics(state, { db = null } = {}) {
  const covered = new Set(
    state.stories
      .filter((s) => storyKindOf(s) === 'stock')
      .flatMap((s) => s.tickers ?? []),
  )
  const existingIds = new Set(state.stories.map((s) => s.id))
  const added = []
  // 人工下线实体集合（ref 与 ticker 两种写法都收）。取不到（表缺/库未就绪）→ 空集，
  // 行为退回旧口径（绝不因查询失败误伤任何票）。
  const untrackedRefs = new Set()
  try {
    const handle = db ?? nodeDb()
    for (const r of handle.prepare(
      `SELECT ref, ticker FROM entities
       WHERE type='company' AND metadata IS NOT NULL AND json_valid(metadata)
         AND json_extract(metadata,'$.untrackedAt') IS NOT NULL`,
    ).all()) {
      if (r.ref) untrackedRefs.add(String(r.ref).toUpperCase())
      if (r.ticker) untrackedRefs.add(String(r.ticker).toUpperCase())
    }
  } catch { /* 保守：不跳过 */ }
  // 同时扫描 story.tickers 与事件级 tickers：只挂在事件上的公司也要建实体。
  // 个股优先模式：只为核心市场 ticker 自动建实体——非核心实体建了也永远不会被
  // cron sweep（选题过滤），只会留下空壳个股页；存量非核心实体的清理归数据治理岗。
  const seenTickers = new Set()
  for (const story of state.stories) {
    for (const t of story.tickers ?? []) if (isCoreMarketTicker(t)) seenTickers.add(t)
    for (const ev of story.events ?? []) {
      for (const t of ev.tickers ?? []) if (isCoreMarketTicker(t)) seenTickers.add(t)
    }
  }
  for (const ticker of seenTickers) {
    if (untrackedRefs.has(String(ticker).toUpperCase())) continue // 人工下线：不建壳（见函数头注释）
    if (covered.has(ticker)) continue
    covered.add(ticker)
    const id = `stock-${ticker.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
    if (existingIds.has(id)) continue
    existingIds.add(id)
    let info = STOCK_TOPICS[ticker]
    // 非白名单小票（如 NYSE:F、单字母代码）：只靠裸代码检索会匹配大量无关新闻
    // （"F 公告" 命中任何含 f 的词）。用 Yahoo Finance 解析全名，把「全名+代码」一起
    // 作为检索 query，显著提准；解析出的名字同时进实体行（persistStockEntity 从标题回收），
    // 让事件↔实体链接的证据裁决有名称可用。解析失败回退到仅代码。结果有缓存。
    if (!info) {
      const fullName = await yahooShortName(ticker).catch(() => null)
      if (fullName) info = { name: fullName, nameEn: fullName, tags: ['markets'] }
    }
    added.push(makeStockTopicStory(ticker, info, id))
  }
  return added
}
// 商品专题判定：id=commodity-SPOT-* 的 kind='topic'
// 专题（四类宇宙之一，现货 ref 无市场概念）。与个股同款进入 cron sweep 选题。
const isCommodityStory = (s) => typeof s?.id === 'string' && s.id.startsWith('commodity-') && storyKindOf(s) === 'topic'
// 宏观指数故事（IDX-*/MACRO-*）：kind='topic'
// 注册表固定 id，与商品同款进入 cron sweep 选题（12h 固定节奏）。
const isMacroIndexStory = (s) => typeof s?.id === 'string' && isMacroIndexStoryId(s.id) && storyKindOf(s) === 'topic'
// 刷新节奏 kind 映射：storyKindOf 只认 stock/topic，商品/宏观专题在
// refreshSecondsForServer 里要走固定 12h 分支（LIMITS.cron.commoditySweepSeconds /
// macroSweepSeconds）。选题过滤与 nextRefreshIn 推进的调用点统一走这里（服务端唯一口径）。
const sweepKindFor = (s) => (isCommodityStory(s) ? 'commodity' : isMacroIndexStory(s) ? 'macro' : storyKindOf(s))

// ── 专题生命周期：IO 与落盘（T1，B保守自动完结）─────────
// 判定逻辑是**纯函数**（materialize.mjs 的 planStoryLifecycle / storyLifecycleVerdict），
// 这里只负责「取事实 → 调纯函数 → 按结果改 state」三件事，机检 dry-run 复用同一个
// readStoryLifecycleInputs（同一份 SQL）+ 同一个 planStoryLifecycle，口径不可能漂移。
//
// 取事实（只读；四条聚合查询，现有规模 ms 级）：
// · 关联事件最新 date（完结判据「连续N天无新事件」的基准，按口径用date最大值）；
//   · 关联事件最新 created_at（重开判据：归档后 events 行入库即视为「出现新事件」，
//     ISO UTC 串可直接字典序/时间戳比较）；
//   · 账本 pending：record/ledger **既有口径** = forecastRecordsByStory 的 event/price
//     pending（同一 LEDGER_POPULATION_WHERE，含 macro 可见性谓词，不另写一套 SQL）；
//   · closedAt：state.meta.topicArchive.closed[id]（见 applyStoryLifecyclePlan 的落点说明）。
export function readStoryLifecycleInputs(db, meta = {}) {
  const closedById = meta?.topicArchive?.closed && typeof meta.topicArchive.closed === 'object'
    ? meta.topicArchive.closed
    : {}
  const rows = db.prepare(`SELECT id, status, urgency FROM stories WHERE kind='topic'`).all()
  const latest = new Map()
  for (const r of db.prepare(`
    SELECT se.story_id AS storyId,
           MAX(e.date) AS latestEventDate,
           MAX(e.created_at) AS latestEventCreatedAt
    FROM story_events se
    JOIN events e ON e.id = se.event_id
    GROUP BY se.story_id`).all()) {
    latest.set(r.storyId, r)
  }
  const records = forecastRecordsByStory(db)
  return rows.map((r) => {
    const l = latest.get(r.id)
    const rec = records.get(r.id)
    return {
      id: r.id,
      kind: 'topic',
      status: r.status,
      urgency: r.urgency,
      sweepKind: sweepKindFor({ id: r.id, kind: 'topic' }),
      latestEventDate: l?.latestEventDate ?? null,
      latestEventCreatedAt: l?.latestEventCreatedAt ?? null,
      pendingEvent: Number(rec?.event?.pending ?? 0),
      pendingPrice: Number(rec?.price?.pending ?? 0),
      closedAt: closedById?.[r.id]?.closedAt ?? null,
    }
  })
}

/**
 * 把 planStoryLifecycle 的规划落到 state（就地改，随本 tick 既有 persistState 写回）。
 * 落点（不新增 schema）：
 *   · 完结 = story.status='closed'（stories.status 列既有合法值；due 选题/发现早已按
 *     `status !== 'closed'` 过滤）；
 *   · closedAt/判据快照 = state.meta.topicArchive.closed[id]（meta 表 key='app' 持久化，
 *     重启不丢；条目在重开/专题被删时清除，不会无限增长）；
 *   · 重开 = story.status='active' + 删除归档条目。
 * 返回 { touched: string[], decayed, closed, reopened }，调用方据此补 touched/changed。
 */
export function applyStoryLifecyclePlan(state, plan, now = Date.now()) {
  const byId = new Map((state.stories ?? []).map((s) => [s.id, s]))
  state.meta ??= {}
  const archive = (state.meta.topicArchive ??= { version: 1, closed: {} })
  archive.closed ??= {}
  const closed = archive.closed
  const touchedIds = new Set()
  for (const v of plan.decay) {
    const s = byId.get(v.id)
    if (!s) continue
    s.urgency = v.decay.after
    s.nextRefreshIn = v.decay.nextRefreshIn
    touchedIds.add(v.id)
  }
  for (const v of plan.close) {
    const s = byId.get(v.id)
    if (!s) continue
    s.status = 'closed'
    closed[v.id] = {
      closedAt: new Date(now).toISOString(),
      lastEventDate: v.latestEventDate ?? null,
      pendingAtClose: { event: v.pending.event, price: v.pending.price },
      staleDays: LIMITS.topicArchive?.staleDays ?? 30,
    }
    touchedIds.add(v.id)
  }
  for (const v of plan.reopen) {
    const s = byId.get(v.id)
    if (!s) continue
    s.status = 'active'
    delete closed[v.id]
    touchedIds.add(v.id)
  }
  // 专题被显式删除后清掉归档条目（meta 不随已删专题无限增长）
  const liveIds = new Set((state.stories ?? []).map((s) => s.id))
  for (const id of Object.keys(closed)) if (!liveIds.has(id)) delete closed[id]
  archive.lastScanAt = now
  archive.totals = {
    scanned: plan.summary.scanned,
    decayed: plan.summary.decay,
    closed: plan.summary.close,
    reopened: plan.summary.reopen,
  }
  return { touched: [...touchedIds], decayed: plan.decay.length, closed: plan.close.length, reopened: plan.reopen.length }
}

// DeepSeek 分时定价高峰判断：北京时间 9:00-12:00、14:00-18:00 为高峰（2 倍价），
// 其余 17 小时空闲（半价）。服务器时区无关：手动按 UTC+8 换算北京时间的小时数。
// 窗口定义在 limits.mjs 的 llm.peakHoursBj。
function isDeepseekPeakHours(ts = Date.now()) {
  const bj = new Date(ts + 8 * 3600_000)
  // 周末豁免：周六/周日北京 0-6 点（UTC+8 的 getUTCDay 即北京星期）
  const day = bj.getUTCDay()
  if (day === 6 || day === 0) return false
  const h = bj.getUTCHours() + bj.getUTCMinutes() / 60
  return LIMITS.llm.peakHoursBj.some(([a, b]) => h >= a && h < b)
}

// 当前所处高峰窗口的结束时刻（"下一个低谷"），用于高峰暂停日志；非高峰返回 null。
function nextValleyAfterPeak(ts = Date.now()) {
  const bj = new Date(ts + 8 * 3600_000)
  const h = bj.getUTCHours() + bj.getUTCMinutes() / 60
  let end = 0
  for (const [a, b] of LIMITS.llm.peakHoursBj) {
    if (h >= a && h < b) end = Math.max(end, b)
  }
  if (!end) return null
  const t = new Date(bj)
  t.setUTCHours(end, 0, 0, 0)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())} 北京时间`
}

// ── 项目参数抽取自动轮转（尾项）────────────────────────
// subprocess 直调 scripts/extract-project-params.mjs --cron：脚本自持 DB 连接/
// 配额台账/门控（每次 LLM 调用前 autoBudgetGate + paramExtract 跨日帽），
// cron 侧只做选票轮转 + 进度台账。脚本路径相对 server/ 解析。
const PARAM_EXTRACT_SCRIPT = join(__dirname, '..', 'scripts', 'extract-project-params.mjs')
const PARAM_EXTRACT_TIMEOUT_MS = 20 * 60_000 // 单轮 wall-clock 上限（kill 重试）

// ── tick 中检查点（治本扩展）─────────────────────────────
// 进程被外部杀死时（keepalive 兜底重启，实测 19:06 CST 一次 kill 丢
// 当轮 ~30 只 sweep 的全部增量：歌尔+3、三七+4、阿里+7……），整 tick 内存态全丢。
// 检查点把「最多丢整轮」变成「最多丢 ~10 只 + 在飞的部分」。与 tick 末尾合并
// 写回完全同口径：外部整库写入竞态安全（savedAt 变 → 按 touched 粒度合并）。
// 注意：不替换 state.stories 数组——applySweepResult 会整组替换 story.events，
// 在飞的 worker 持有旧对象引用；替换数组会让它们的改动在下一次检查点/末尾合并
// 中被 fresh 版本覆盖丢弃（JS 单线程保证 persistState 的同步事务是原子快照，
// 同对象图在检查点后继续被 worker 原地改动，下一次检查点照常捕获）。
// ★★ （后端阻塞诊断单 -stall）：**先花 ~0.1ms 只读 savedAt，不再无条件全量组装**。
// 原实现 `const fresh = readStateFile()` 是**一次性全量组装**（实测 663~2361ms，22k 事件 + 696 专题）。
// 而 `fresh` 只在 **savedAt 变了** 的
// 分支里被用到 —— savedAt 没变的常见分支（实测日志 `checkpoint (due-end): full state persisted`）
// 白付了一次组装，且这段是**同步**的：跑在 web 进程的同一个 event loop 上 ⇒ 期间所有 HTTP 请求排队
// （实测 /api/live 在 cron 检查点窗口内 p50 1,474ms / max 45,673ms，见
// backendstall-attrib.mjs 的 T02:11Z 记录）。savedAt 的真源是 `state_info` 单行
// （access.mjs:2394），改读它即等价：变了才组装，组装时机比原来**更晚**（不会更旧）。
const readSavedAtNow = () => {
  try {
    return nodeDb().prepare(`SELECT value FROM state_info WHERE key='savedAt'`).get()?.value ?? null
  } catch {
    // 读失败 ⇒ 返回 undefined（≠ 任何 savedAt）⇒ 走「变了」分支，退回原来的全量组装语义，
    // 绝不因为省一次组装而漏掉一次外部写。
    return undefined
  }
}
// 导出仅为「进程内可测量/可直调」（同 access.mjs 纯函数导出先例）：行为零变化，
// 让 能在真实服务进程里调用**同一个**
// 函数来量冻结，而不是另写一段"等价代码"去猜它的成本。
//
// ★★ （后端阻塞 ROI 单）：**载荷从「全量 state」改成「本 tick 动过的专题」**。
// 旧实现（不论哪个分支）都把 696 个专题 / 22k 事件全量重写一遍，实测同步占住 event loop
// 1,141.9~1,166.1ms（未变分支）/ 1,870.4~1,918.5ms（已变分支 = 额外一次全量组装），

// 现在只写 touched 专题（部分写语义见 access.mjs persistState 的 partialStories 注释），
// savedAt 单行读仍保留，但只用于**日志**（把"期间发生过外部写"这个观测事实留下）：
// 部分写本来就不碰未触及的专题，天然不会覆盖外部写入的那部分，不需要再组装 fresh state。
export function buildCheckpointPayload(state, touched) {
  // 「库里还没有的 id」= 本 tick 新建、尚未落库的专题（ensureCommodityStories /
  // ensureMacroStories 这类纯代码补建**不经过 touched.add**，只靠 touched 会漏掉它们，
  // 于是"进程被 kill 时最多丢一轮"的承诺会退化成"丢新专题"）。
  // 一次 `SELECT id FROM stories`（~34 行）+ 一次 entities 列表，比全量 assembleState 便宜 3 个数量级。
  const db = nodeDb()
  const knownIds = new Set(db.prepare(`SELECT id FROM stories`).all().map((r) => r.id))
  // ⚠ 个股是**实体视图**，不在 stories 表里（assembleState 由 entities 现拼 kind='stock'
  // 虚拟 story，id = stockStoryId(ref)）。已知集合若不把这条算进来，"库里没见过"会把
  // 600+ 个个股视图全判成新专题带进载荷 —— 实测这正是第一次改动后的读数：
  // `668 stories written (10 touched)`、一次检查点仍 1,105.2~1,384.9ms
  
  // 判据用 type='company' 全量（不按 tracked 过滤）：下线个股的实体仍在，它的 story id
  // 也算"已知"，免得被当成新专题反复插入。
  for (const r of db.prepare(`SELECT ref FROM entities WHERE type='company'`).all()) knownIds.add(stockStoryId(r.ref))
  const stories = []
  for (const s of state.stories ?? []) {
    if (!s?.id) continue
    if (touched.has(s.id) || !knownIds.has(s.id)) stories.push(s)
  }
  // sources 仍带全量注册表：upsertSource 是 last-write-wins 的纯追加语义（不删行），
  // 全量带过来只是幂等重写，留着可以把"本 tick 新信源"这条路原样保住。
  // 代价实测 ≈27ms/次（10 专题时 128.9ms vs sources 空 102.0ms，见
  // backendstall-roi-write-shape.mjs）——刻意保留：收窄 sources 会打开"事件引用了
  // 未注册信源"的窗口（event_sources.source_id 指向不存在的注册表行 ⇒ 前端信源名空白）。
  return { stories, sources: state.sources, meta: state.meta, partialStories: true }
}
export function checkpointCronState(state, touched, baseline, label) {
  // checkpoint 自己也会 bump savedAt，不能把这次写误判成下一轮的外部写。
  // 但一旦见过真实差值，必须留下 externalWrite：轮尾仍需把 untouched 专题与最新库合并。
  if (readSavedAtNow() !== baseline.savedAt) baseline.externalWrite = true
  const externalWrite = baseline.externalWrite
  const payload = buildCheckpointPayload(state, touched)
  const persisted = persistStateWithBackfill(payload)
  // 只记录**成功落库**的专题。此后若它们从 fresh 消失，是外部删除，轮尾不得复活。
  baseline.checkpointStoryIds ??= new Set()
  for (const s of payload.stories) if (s?.id) baseline.checkpointStoryIds.add(s.id)
  // 只推进到本次实际落库的 savedAt；此后发生的外部写仍会在轮尾被差值捕获。
  baseline.savedAt = persisted.savedAt
  console.log(`[cron] checkpoint (${label}): ${payload.stories.length} stories written (${touched.size} touched${externalWrite ? ', external write seen' : ''})`)
  return persisted
}

// 与 runServerCron 轮尾同一份合并/写回实现，供离线临时库验证 touched/partialStories 语义。
export function persistCronStateFinal(state, touched, baseline) {
  if (baseline.externalWrite || readSavedAtNow() !== baseline.savedAt) {
    const fresh = readStateFile()
    const cronById = new Map(state.stories.map((s) => [s.id, s]))
    const freshById = new Map(fresh.stories.map((s) => [s.id, s]))
    // 兼容只构造 savedAt 的旧离线调用：保守地把开始合并时的内存专题视为初始集合，
    // 不为缺失 id 发明“新建”身份。真实 runServerCron 必在读取 state 时固定初始集合。
    const initialStoryIds = baseline.initialStoryIds ?? new Set(state.stories.map((s) => s.id))
    const checkpointStoryIds = baseline.checkpointStoryIds ?? new Set()
    const mergedStories = fresh.stories.map((s) => (touched.has(s.id) && cronById.has(s.id) ? cronById.get(s.id) : s))
    for (const s of state.stories) {
      if (freshById.has(s.id)) continue
      // 初始已有、或已经成功 checkpoint 后又从 fresh 消失 ⇒ 外部删除，不复活。
      // 只有本轮新建且从未 checkpoint 的专题才补回；它可能尚未被 touched 标记。
      if (!initialStoryIds.has(s.id) && !checkpointStoryIds.has(s.id)) mergedStories.push(s)
    }
    const sourceIds = new Set((fresh.sources ?? []).map((s) => s.id))
    const mergedSources = [...(fresh.sources ?? []), ...(state.sources ?? []).filter((s) => !sourceIds.has(s.id))]
    // cron 只拥有 serverCron 中自己更新的字段；fresh 顶层 meta 与 serverCron 的外部字段均优先保留。
    const meta = {
      ...(fresh.meta ?? {}),
      serverCron: {
        ...(fresh.meta?.serverCron ?? {}),
        ...(state.meta?.serverCron ?? {}),
      },
    }
    console.log(`[cron] state changed externally during run; merging ${touched.size} touched stories into fresh state`)
    return { ...persistStateWithBackfill({ stories: mergedStories, sources: mergedSources, meta }), merged: true }
  }
  return { ...persistStateWithBackfill(state), merged: false }
}
// ── 健康面观测：EODHD 新闻预取批次失败 + LLM provider 级错误──
// 背景（体检实锤）：① eodhd 新闻预取批次（下方 cron 非 LLM 维护区）的 catch 原先只
// console.log、不回写任何字段 → 线上 `eodhd.newsPrefetch.at` 停在 8.3 天前而 /api/health
// 看不出异常（该批次失败在健康面上完全不可见）；② 兜底（豆包）401 鉴权失败 4 周，
// 证据只在 state.meta.serverCron.lastError 的单槽里，/api/health 顶层无任何错误字段
// （顶层仍输出 fallback:"Volcano Ark" = 假绿）。
// 口径（本次只做观测面，不改任何批次的成功/失败语义）：
//   · 失败照旧非致命（不 rethrow、不影响 tick 返回、不进门控）；
//   · 新字段只写「事实」：时刻 + 结构化错误（provider/status/code）+ 连续失败数；
//   · 单槽 lastError 会被下一个任意 provider 的失败覆盖 → 另立按 provider 分槽的
//     llmProviderErrors（只存三个结构化字段，绝不留原文）。
// 密钥纪律：任何写入健康面的字符串都过 sanitizeHealthError（剥 api_token/token/Bearer/
// 绝对路径），避免上游错误原文带 key 或 filesystem 路径（health.mjs 的匿名脱敏白名单
// 不含本次新增字段，故在写入侧就洗净，不回显、不外传任何密钥值）。
const _eodNewsPrefetchHealth = {
  lastAttemptAt: null,
  consecutiveFailures: null,
  lastError: null,
}
/** 上游错误原文 → 健康面安全串：剥密钥型参数/令牌 + 绝对路径，截断 200 字。 */
function sanitizeHealthError(raw) {
  let s = String(raw ?? '')
  if (!s) return null
  s = s.replace(/\b(api[_-]?token|api[_-]?key|access[_-]?key|token|key)=[^&\s"'`]+/gi, '$1=<redacted>')
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/g, '$1 <redacted>')
  s = s.replace(/\b(sk|ark|bl1)[-_][A-Za-z0-9_-]{12,}/g, '<redacted>')
  s = s.replace(/\/(?:Users|home|var|etc|opt|root|tmp|private)\/[^\s"',;)]*/g, '<path>')
  return s.slice(0, 200)
}
/** 批次开跑（intervalMs 门通过后立即记）：区分「从未尝试」（cron 关/前置条件不成立）与「尝试后抛错」。 */
function noteEodNewsPrefetchAttempt(nowMs) {
  _eodNewsPrefetchHealth.lastAttemptAt = new Date(nowMs).toISOString()
}
/** 批次成功：清空失败痕迹（含持久态）。 */
function noteEodNewsPrefetchSuccess(state, nowMs) {
  _eodNewsPrefetchHealth.lastAttemptAt = new Date(nowMs).toISOString()
  _eodNewsPrefetchHealth.consecutiveFailures = 0
  _eodNewsPrefetchHealth.lastError = null
  try {
    const sc = state?.meta?.serverCron
    if (sc) {
      delete sc.eodNewsPrefetchError
      sc.eodNewsPrefetchConsecutiveFailures = 0
    }
  } catch { /* 观测面写失败不影响批次成功语义 */ }
}
/** 批次抛错：回写失败事实（内存 + 随本 tick 既有 changed 落 state.meta，跨重启可见）。
 *  导出 = 便于失败路径被独立复现/告警接线复用（便于「构造一次失败路径实测」）；
 *  与 catch 路径调用的是同一实现，不是第二份逻辑。 */
export function noteEodNewsPrefetchFailure(state, err, nowMs) {
  const at = new Date(nowMs).toISOString()
  const error = sanitizeHealthError(err?.message ?? err) ?? 'unknown error'
  const prev = Number(_eodNewsPrefetchHealth.consecutiveFailures
    ?? state?.meta?.serverCron?.eodNewsPrefetchConsecutiveFailures ?? 0)
  _eodNewsPrefetchHealth.lastAttemptAt = at
  _eodNewsPrefetchHealth.consecutiveFailures = prev + 1
  _eodNewsPrefetchHealth.lastError = { at, error }
  try {
    const sc = state?.meta?.serverCron
    if (sc) {
      sc.eodNewsPrefetchError = { at, error }
      sc.eodNewsPrefetchConsecutiveFailures = _eodNewsPrefetchHealth.consecutiveFailures
    }
  } catch { /* 观测面写失败不影响批次非致命语义 */ }
}
/** /api/health 合并用（index.mjs 读）：本进程内存态（可能比持久态新，或持久失败时仍可见）。 */
export function eodNewsPrefetchCronHealth() {
  return { ..._eodNewsPrefetchHealth }
}

/** 按 provider 分槽记最近一次错误（只存 provider/status/code + 时刻，不留原文）。 */
function noteLlmProviderError(state, message) {
  const m = String(message ?? '').match(/(Doubao|DeepSeek)\s+(\d{3})/)
  if (!m) return
  const provider = m[1] === 'Doubao' ? 'doubao' : 'deepseek'
  const code = String(message).match(/"code"\s*:\s*"([A-Za-z_]{2,40})"/)?.[1] ?? null
  try {
    const sc = state?.meta?.serverCron
    if (!sc) return
    sc.llmProviderErrors = {
      ...(sc.llmProviderErrors ?? {}),
      [provider]: { at: new Date().toISOString(), status: Number(m[2]), code },
    }
  } catch { /* 观测面写失败不影响 cron 语义 */ }
}

async function runServerCron(reason = 'tick', { force = false, onlyKind = null, ignoreBudget = false, label = null, progressId = null } = {}) {
  if (maintenanceMode) return { ran: false, reason: 'maintenance mode' }
  if (!SERVER_CRON_ENABLED && !force) return { ran: false, reason: 'server cron disabled' }
  // 盘中 live 快照不被长 tick 阻塞（升级）：cronBusy 的 tick（40 sweep 积压）
  // 可持续数分钟，15min 级 live 刷新不能排在它的维护区末尾。轻量独立钩子：busy
  // 早退前先 fire-and-forget 一轮（_liveLastAt 间隔门控防重复；_liveRefreshing 防并发）。
  // 非 busy 时由 tick 内维护区照常驱动，此处不额外打钩。
  // macro（「eodLive」）：cronBusy 早退前的 live 快照钩子也必须停——
  // 否则它绕过 tick 维护区的 `!isMacro()` 闸，在长 tick 期间照常打 EODHD。
  if (!isMacro() && cronBusy && LIMITS.marketSync.eodLive.enabled && EODHD_KEY && !_liveRefreshing) {
    _liveRefreshing = true
    refreshEodLiveSnapshots().catch((err) => console.log(`[cron] eod live refresh failed (non-fatal): ${err.message}`)).finally(() => { _liveRefreshing = false })
  }
  if (cronBusy) return { ran: false, reason: 'server cron already running' }
  // 僵尸 running 行回收：认领之前先看有没有「租约过期」的
  // running 行——那是认领进程已死/收尾失败留下的（事故本体）。原来只有**重启进程**
  // 才会清（restoreTasks），于是的僵尸行把管线挡了 72 小时。
  // 放在 beginTask 之前是有意的：此刻本进程尚未持锁，回收几乎不可能撞锁。
  // 不另包 try/catch：reclaimStaleTasks 内部逐语句吞掉写失败（只记日志、下个 tick 再试），
  // 本函数**不为它增加异常面**（且 runServerCron 顶层的 try 是作用域探针的锚点，
  // 见 scripts/test-pipeline-scope-probe.mjs —— 别在它之前另起一个顶层 try）。
  reclaimStaleTasks()
  // ⚠ 无 LLM key **不再整 tick 早退**：门控下沉到 LLM 段入口
  // （下方 `else if (!llmAvailable)` 分支），非 LLM 每日维护区照常跑。此前本行
  // return 会把行情同步/收盘探测/价格裁决/分红轮巡/日历注入/CN 休市哨兵一起挡掉——
  // 那些一行 LLM 都不需要，却是可用性底线（无 key 部署 = 整站数据静默停摆）。
  const started = beginTask('cron', 'global', label ?? (force ? '手动运行后台任务' : '服务器自动任务'), { source: force ? 'manual' : 'auto' })
  if (!started.ok) {
    // 写库繁忙 ≠ 被同名任务挡回：beginTask 内部已做遇锁重试 + 告警
    // （task-queue.mjs），这里只如实记一行、**不动 blocked 计数器**——把「锁竞争」记成
    // 「僵尸行挡回」会让运维按错误的假设排查（两种故障的处置完全不同）。
    if (started.code === 'DB_BUSY') {
      console.log(`[cron] tick 未启动：${started.error}`)
      return { ran: false, reason: started.error, dbBusy: true }
    }
    // 挡回不再静默：落日志（节流）+ 挡回超时告警，并在返回体里
    // 带上挡回信息（调用方/调试者一眼看到「谁挡的、挡了多久」）。
    const nowMs = Date.now()
    if (cronBlockedSince == null) cronBlockedSince = nowMs
    cronBlockedTicks += 1
    const blockedMs = nowMs - cronBlockedSince
    const blocker = started.task ?? null
    if (cronBlockedTicks === 1 || nowMs - cronBlockedLastLogAt >= LIMITS.taskQueue.blockedLogMs) {
      cronBlockedLastLogAt = nowMs
      console.log(`[cron] tick 被同名 running 任务挡回（连续 ${cronBlockedTicks} 次，已 ${Math.round(blockedMs / 60000)}min）：${blocker?.label ?? started.error}`
        + `${blocker?.startedAt ? `（起于 ${new Date(blocker.startedAt).toISOString()}）` : ''}`)
    }
    if (!cronBlockedAlerted && blockedMs >= LIMITS.taskQueue.blockedAlertMs) {
      cronBlockedAlerted = true
      void notifyOpsError('cron tick 被挡回', new Error('定时任务持续被同名 running 任务挡回：数据管线停摆（该行若为僵尸行，等租约到期后由 reclaimStaleTasks 回收自愈）'), {
        blockedTicks: cronBlockedTicks,
        blockedMinutes: Math.round(blockedMs / 60000),
        blocker: blocker ? { id: blocker.id, key: blocker.key, label: blocker.label, startedAt: new Date(blocker.startedAt).toISOString(), ageMs: blocker.ageMs ?? null } : null,
        reason: started.error,
      })
    }
    return {
      ran: false,
      reason: started.error,
      blocked: true,
      blockedTicks: cronBlockedTicks,
      blockedMs,
      blockedBy: blocker ? { key: blocker.key, label: blocker.label, startedAt: blocker.startedAt } : null,
    }
  }
  cronBlockedSince = null
  cronBlockedTicks = 0
  cronBlockedAlerted = false
  cronBusy = true
  // 长任务保活：本 tick 可能跑几十分钟（40 sweep 积压实测 ~30min+），
  // 心跳按时续租，避免被下个 tick 的 reclaimStaleTasks 当成「失联」回收（那会导致双跑）。
  const stopCronLease = startTaskLease(started.task)
  const budgetGate = ignoreBudget ? async () => ({ ok: true }) : autoBudgetGate
  const progressForRun = progressId ? (p) => emitProgress(progressId, p) : null
  const skipped = []
  let shouldRepairEvidenceLinks = false
  // 本批已处理的 sweep 计数。**必须声明在函数作用域**（try 之前），不得下沉到下方选题
  // 分派链的 else 块：收尾 finally（:1934 stock-done）与那个 else 块是**兄弟作用域**，
  // 块内声明会让 finally 解析不到 ⇒ 条件成立时（progressForRun && onlyKind==='stock'，
  // 即「带 progressId 的 stock-only 运行」）抛 ReferenceError，且抛点排在
  // drainPendingManualCron() 之前 ⇒ ① stock-done 进度永不到达；② 排队手动 cron 不排空；
  // ③ 异常冒到调用方被记成「手动 cron 失败」。定时器路径不传 progressId 故一直未爆。
  
  let doneInBatch = 0
  let runError = null
  try {
    // ★ （单）：原来这里是 `readStateFile()`（一次 663~2,361ms 的
    // **连续**同步组装，web 进程同 event loop）。组装本身是必需的（见上方 readStateFileChunked
    // 注释的结论），改为分段组装 + 段间让出：总工作量不变，最长连续冻结降到百毫秒级。
    //
    // 合并基线（readSavedAt）必须在组装**之前**取：分段组装会让出事件循环，期间本进程的
    // POST /api/state 可能提交（persistState 会 bump savedAt）。如果用组装末尾读到的
    // savedAt 当基线，就会漏判「组装期间的外部写」→ tick 尾部全量写回可能覆盖它。
    // 提前取只多一次单行读（~0.002ms），保证"有并发写"一定走尾部合并分支。
    const writeBaseline = { savedAt: readSavedAtNow(), externalWrite: false }
    const state = await readStateFileChunked()
    // 初始存在 / 已成功 checkpoint 是两个不同集合：轮尾据此区分“本轮新建”与“外部删除”。
    writeBaseline.initialStoryIds = new Set(state.stories.map((s) => s.id))
    writeBaseline.checkpointStoryIds = new Set()
    const touched = new Set()
    state.meta ??= {}
    state.meta.serverCron ??= {}
    let changed = false
    const now = Date.now()
    // WAL/shm 路径守卫已迁出 cron（SRE）：唯一调用者 =
    // deploy/blueline-maintenance.timer → scripts/run-maintenance.mjs——**不受
    // SERVER_CRON_ENABLED 门控**（维护是可用性底线，不是产品功能）。cron 内不再
    // 重复调用，防双份 checkpoint/告警；守卫本体见 server/maintenance.mjs。
    // 高峰全停（含 sweep）：产品决策——时效性拼不过媒体，晚 1-2 小时无碍，宁可低谷批量消化
    // 也不烧 2 倍价。整轮 tick 早退：sweep/长尾个股回填/预测生成（piggyback + forecastBatch）/
    // 复盘裁决/基本面分析/自动发现/实体名回填/bootstrap 全部等到低谷（低谷 17h ≈ 1020 tick，
    // 每 tick 40 sweep × 5 路并行 ≈ 14min/轮 → 每晚 ~2800 次 sweep，到期积压一晚清空无压力）。
    // 只作用于自动 cron；手动后台操作（force：run-cron）不受影响。
    // 不耗 LLM 的每日维护照常跑（见下方「非 LLM 每日维护」段：doctor-lite/备份/行情预刷/
    // 证据补链/涨跌复盘）；晨报的事实挑选是纯代码、但措辞压缩调 LLM，推迟到低谷
    // （独立 lastBriefAt 节流，与 doctor-lite 的 lastMaintenanceAt 解耦，不整日丢失）。
    const peakPaused = !force && LIMITS.llm.peakHoursDefer && isDeepseekPeakHours(now)
    // flag 只由自动 tick 翻转：force 手动运行不触碰（否则高峰中的一次手动运行会误打
    // 「ended」并重置 flag，下一个自动 tick 又重复打「begin」）。
    if (!force && !peakPaused && cronPeakActive) {
      cronPeakActive = false
      console.log('[cron] peak hours ended, resuming')
    }
    if (peakPaused) {
      if (!cronPeakActive) {
        cronPeakActive = true
        console.log(`[cron] peak hours begin, all LLM work paused until ${nextValleyAfterPeak(now) ?? 'next valley'}`)
      }
    } else if (!llmAvailable) {
      // 无 LLM key：**只跳过需要 LLM 的段**——下方大段（选题 sweep /
      // 个股长尾回填 / 预测生成（piggyback + forecastBatch）/ 商品·宏观价格预测 / 自动发现 /
      // 复盘裁决（事件 LLM 裁决）/ 基本面分析 / 晨报 / 实体名回填 / 参数抽取）与空库 bootstrap
      // 全部不进入；**非 LLM 每日维护区（本函数下方，与 peakPaused 同级）照常跑**：日历事实
      // 注入 / 退市核查 / 行情预刷（EODHD/datapro）/ EODHD 新闻暖缓存 / CN 休市表哨兵 /
      // 分红轮巡（/div/ 时间线注入）/ 收盘探测 / 证据补链 / 涨跌预测复盘（纯代码）/
      // 商品现货日频合并 / 虚拟盘记账。
      // 逐段依据（LLM 调用点实证）：pipeline 全库 `llmJSON` 仅 7 处调用点 + gradeStoryPredictions
      // 的 gradeLLM，全部落在上方 LLM 段与 bootstrap 内（审计见 depts changelog 本次）。
      // 只打一次日志（进程内 flag），避免每 tick 刷屏。
      if (!noLlmKeyLogged) {
        noLlmKeyLogged = true
        console.log('[cron] no LLM key configured — 仅跳过 LLM 段（sweep/长尾回填/预测生成/发现/复盘裁决/基本面分析/晨报/实体名回填/参数抽取/bootstrap）；非 LLM 每日维护（行情/裁决/分红/日历/哨兵）照常跑')
      }
    } else if (!state.stories.length) {
      // 空库 bootstrap（本地个股优先模式：库非空不会走到这里，逻辑不动）。
      // 留待后续：若未来本地库清空后重新启用 bootstrap，这里也应只建核心市场
      // （.SS/.SZ/.AX/.HK）个股而非头条专题自动建库（helper：stock-topics.mjs
      // 的 isCoreMarketTicker，与选题过滤同口径）。
      const lastBootstrapAt = Number(state.meta.serverCron.lastBootstrapAt ?? 0)
      if (now - lastBootstrapAt >= SERVER_CRON_DISCOVER_MS) {
        state.meta.serverCron.lastBootstrapAt = now
        changed = true
        const gate = await autoBudgetGate('bootstrap')
        if (!gate.ok) {
          skipped.push(gate.reason)
          state.meta.serverCron.lastSkippedAt = Date.now()
          state.meta.serverCron.lastSkipped = gate.reason
          noteSkippedTask('bootstrap', 'global', '初始化专题', gate.reason)
        } else {
        try {
          const beforeCount = state.stories.length
          const added = await serverBootstrapStories(state)
          state.stories.slice(beforeCount).forEach((s) => s?.id && touched.add(s.id))
          if (added) console.log(`[cron] bootstrap added ${added} stories`)
        } catch (err) {
          state.meta.serverCron.lastErrorAt = Date.now()
          state.meta.serverCron.lastError = `bootstrap: ${err.message}`
          noteLlmProviderError(state, err.message)
          void notifyOpsError('cron bootstrap failed', err)
          console.log(`[cron] bootstrap failed: ${err.message}`)
        }
        }
      }
    } else {
      // 选题：
      //  - 普通 cron：已到刷新期的专题，按紧急度取 SERVER_CRON_MAX_SWEEPS 个。
      //  - 补齐个股（onlyKind='stock'）：增量批次，只挑真正需要补的个股（事件稀疏 <3、
      //    无预测、或已到刷新期），按"稀疏/无预测优先、紧急度次之"排序，每轮封顶
      //    SERVER_CRON_STOCK_BATCH 只，跨周期推进，不再一次刷完几十只霸占 cron。
      let due
      if (isMacro() && onlyKind === 'stock') {
        // macro：个股「补齐」批次整段跳过（个股已软下线；full 恢复原路径）。
        due = []
        console.log('[cron] macro mode: skip stock backfill batch (onlyKind=stock)')
      } else if (onlyKind === 'stock') {
        // 手动「补齐个股」（此后走个股管理 tab 多股全流程，经 /api/sweep 逐只；
        // onlyKind='stock' 分支保留供 cron 内部复用）与自动 cron 同口径收口到核心市场
        // 只补齐 .SS/.SZ/.AX/.HK 个股——
        // 否则会连美股/日股一起补齐并重新生成预测，让数据治理已删的美日股 pending 死灰复燃。
        due = state.stories
          .filter((s) => s?.status !== 'closed' && storyKindOf(s) === 'stock' && isCoreMarketStock(s))
          .filter((s) => {
            const dueForRefresh = now - Number(s.lastRefreshed ?? 0) >= refreshSecondsForServer(s.urgency, storyKindOf(s)) * 1000
            const sparse = (s.events?.length ?? 0) < 3
            const noForecast = !s.forecast?.at
            return dueForRefresh || sparse || noForecast
          })
          .sort((a, b) => {
            const aNeed = ((a.events?.length ?? 0) < 3 ? 2 : 0) + (!a.forecast?.at ? 1 : 0)
            const bNeed = ((b.events?.length ?? 0) < 3 ? 2 : 0) + (!b.forecast?.at ? 1 : 0)
            if (bNeed !== aNeed) return bNeed - aNeed
            return Number(b.urgency ?? 0) - Number(a.urgency ?? 0)
          })
          .slice(0, SERVER_CRON_STOCK_BATCH)
      } else {
        // 本地「个股优先」模式：自动 cron 只 sweep 核心市场个股
        // （isCoreMarketStock：默认 .SS/.SZ/.AX/.HK，旋钮 BLUE_LINE_CORE_MARKETS）。
        // 商品专题：commodity-SPOT-* 是四类宇宙之一，
        // 此前只收 kind='stock' 被误伤排除——现在与核心市场个股同条件（status
        // !=='closed' + 到期）加回；现货 ref 无市场概念，不做核心市场过滤；节奏走
        // refreshSecondsForServer 的 commodity 分支（固定 12h）。
        // 其余 topic 专题与其他市场（美股/日股等）个股在选题处直接过滤——不 sweep、
        // 不推进 lastRefreshed（避免每 tick 重选空耗；过滤解除后这些 story 仍按
        // 各自既有到期节奏恢复）。onlyKind='stock' 分支是管理员手动「补齐个股」
        // （此后走个股管理 tab 多股全流程），不受此过滤。
        // 宏观指数故事：与商品同款四类宇宙之一，加回选题
        // （IDX-*/MACRO-* 无市场概念不做核心市场过滤；12h 节奏走 sweepKindFor macro 分支）。
        due = state.stories
          // macro：**所有可见 topic 专题**都进选题（发现的 ai-* 新专题
          // 必须能被回填/刷新——否则发现出来的题永远没有时间线）；个股不选题，
          // 8 个下线 IDX 不收新事件。full 模式保持原四类宇宙口径（逐字节不变）。
          .filter((s) => s?.status !== 'closed'
            && (isMacro()
              ? (storyKindOf(s) === 'topic' && !isHiddenStoryId(s.id))
              : (isCoreMarketStock(s) || isCommodityStory(s) || isMacroIndexStory(s))))
          .filter((s) => now - Number(s.lastRefreshed ?? 0) >= refreshSecondsForServer(s.urgency, sweepKindFor(s), LIMITS.cron.commoditySweepSeconds) * 1000)
          // 修复：从未回填的个股（lastRefreshed=0）不占 due 队列——它们是
          // 长尾队列（动态并发）的专属对象；due 先 touched 它们会让长尾永远轮空、
          // 动态并发形同虚设（实测 0 条 long-tail 日志、积压靠 40/tick 慢刷）。
          // 治本：**该排除只适用于个股**。专题（commodity/macro/index）的
          // lastRefreshed=0 = 新建（materialize/ensure-macro-stories 均以 0 落库）或被运维
          // 脚本重置，语义是「立即到期、下一个 tick 即回填」（本文件 5175/5198 行的既有契约）。
          // 一刀切的 !==0 把 fix-commodity-type-20260831 重置的 9 个商品专题与
          // ensure-macro-stories 建的 7 个 IDX 专题永久踢出选题——事件流静默停更
          // 45~135 天（而它们的行情旁路一直在更，专题页呈"半死"态）。
          .filter((s) => Number(s.lastRefreshed ?? 0) !== 0 || storyKindOf(s) !== 'stock')
          .sort((a, b) => Number(b.urgency ?? 0) - Number(a.urgency ?? 0))
          .slice(0, SERVER_CRON_MAX_SWEEPS)
      }
      const totalDue = due.length
      // ⚠ doneInBatch 已在函数作用域声明（本函数 try 之前），**不得**在此 else 块内重新声明：
      // 收尾 finally 的 stock-done 语句读的就是它，块内声明会重新引入作用域错（见函数顶部注释）。
      if (progressForRun && onlyKind === 'stock') {
        progressForRun({ phase: 'stock-start', total: totalDue })
      }
      // 并行 sweep（有限并发，默认 SERVER_CRON_SWEEP_CONCURRENCY=5 路）：
      // 并行路径只走 mediastack + Google/Bing RSS（skipGdelt——GDELT 全域共享 250/天
      // 配额 + 6s 限速，并发会瞬间撞限）；串行路径（手动 /api/sweep 深回填等）仍可走 GDELT。
      // 预算门控失败 = budgetBlocked：停止派发新任务，在飞任务收尾即止——与旧串行
      // break 同语义（未开始的到期专题不记账，留待下个 tick）。withSweepLock 防重照旧：
      // 同一专题不被 cron/手动并发重复刷（doneInBatch 只在真正拿到锁时递增，口径不变）。
      let cursor = 0
      let budgetBlocked = false
      // 治本扩展：每完成 10 只 sweep 落盘一次（tick 内检查点）。
      // 同步计数 + 同步写库（persistState 事务是 JS 单线程原子快照，见 checkpointCronState
      // 注释）——两个 worker 池（due / 长尾）共享同一计数器，谁完成第 10 只谁触发。
      let completedSweeps = 0
      // ★ （ROI单）：每 10 只之间**先让出一次事件循环**再写库。
      // 两个作用：① 把「N 只 sweep 的连续同步段」切成单段，排队中的请求在段间 flush；
      // ② 让即将被写回的检查点先看到更新的库状态（yield 期间别的请求可能已写库）。
      // 语义不变：tick 的顺序/租约/计数口径一个字节都没动，只是多了一个 await 点；
      // 计数与触发条件仍在调用者的同步路径上（completedSweeps++ 不跨 await）。
      const maybeCheckpoint = async (label) => {
        completedSweeps++
        if (completedSweeps % 10 === 0) {
          try {
            await yieldToLoop()
            checkpointCronState(state, touched, writeBaseline, `${label}-${completedSweeps}`)
          } catch (err) {
            console.log(`[cron] checkpoint failed (non-fatal): ${err?.message ?? err}`)
          }
        }
      }
      const sweepOne = async (story) => {
        await withSweepLock(story.id, async () => {
          doneInBatch++
          if (onlyKind === 'stock' && progressForRun) {
            progressForRun({ phase: 'stock', index: doneInBatch, total: totalDue, ticker: story.tickers?.[0] ?? story.title })
          }
          const gate = await budgetGate(`sweep "${story.title}"`)
          if (!gate.ok) {
            budgetBlocked = true
            skipped.push(gate.reason)
            state.meta.serverCron.lastSkippedAt = Date.now()
            state.meta.serverCron.lastSkipped = gate.reason
            noteSkippedTask('sweep', story.id, `刷新：${story.title}`, gate.reason)
            changed = true
            return
          }
          try {
            touched.add(story.id)
            const r = await serverSweepStory(state, story, { skipGdelt: true })
            changed = true
            console.log(`[cron] sweep "${story.title}": +${r.added} events via ${r.via} (${doneInBatch}/${totalDue}${onlyKind ? ' stock-batch' : ''})`)
            // 预测自动化：有新动态且预测缺失或超过 24h 未更新时，顺带重新生成；
            // onlyKind（一键补齐）模式下该类别专题无条件补预测
            const forecastStale = !story.forecast?.at || Date.now() - +new Date(story.forecast.at) > 24 * 3600_000
            // 预测门槛：事件数 <3 不生成事件预测；个股 price 另要求 >=5（在 forecastStoryEvents 内部统一守）。
            if ((r.added > 0 || onlyKind) && forecastStale && (story.events?.length ?? 0) >= FORECAST_MIN_EVENTS && !isNonForecastable(story)) {
              try {
                const fGate = await budgetGate(`预测 "${story.title}"`)
                if (fGate.ok) {
                  setStoryForecast(story, await forecastStoryEvents(story, { allStories: state.stories }))
                  console.log(`[cron] forecast "${story.title}": ${story.forecast?.events?.length ?? 0} predictions`)
                }
              } catch (err) {
                console.log(`[cron] forecast "${story.title}" failed (non-fatal): ${err.message}`)
              }
            }
            await maybeCheckpoint('due')
          } catch (err) {
            story.lastRefreshed = Date.now()
            story.nextRefreshIn = refreshSecondsForServer(story.urgency, sweepKindFor(story), LIMITS.cron.commoditySweepSeconds)
            state.meta.serverCron.lastErrorAt = Date.now()
            state.meta.serverCron.lastError = `sweep "${story.title}": ${err.message}`
            noteLlmProviderError(state, err.message)
            changed = true
            void notifyOpsError('cron sweep failed', err, { storyId: story.id, title: story.title })
            console.log(`[cron] sweep "${story.title}" failed: ${err.message}`)
          }
        })
      }
      await Promise.all(
        Array.from({ length: Math.min(LIMITS.cron.sweepConcurrency, due.length) }, async () => {
          while (!budgetBlocked) {
            const story = due[cursor++]
            if (!story) return
            await sweepOne(story)
          }
        }),
      )
      // due 段收尾检查点（余数 <10 只的批次也落盘；进程被杀最多丢 <10 只 + 在飞部分）
      if (completedSweeps > 0 && completedSweeps % 10 !== 0) {
        try { checkpointCronState(state, touched, writeBaseline, 'due-end') } catch (err) { console.log(`[cron] checkpoint failed (non-fatal): ${err?.message ?? err}`) }
      }
      // 个股长尾回填自动化：常规 tick 自动补几只「从未回填（lastRefreshed=0）或事件稀疏」
      // 的个股，优先从未回填的、其次事件少的（管理员多股全流程经 /api/sweep 走 UI 路径）。
      // 每 tick 封顶 LIMITS.cron.stockBackfillPerTick（默认 10），受预算门控；与 due sweep 分开走
      // withSweepLock 防并发；本 tick due 循环已刷过的（touched）跳过，避免重复耗 LLM。
      // 串行 for 已改有限并发 worker pool（LIMITS.cron.stockBackfillConcurrency 默认 3 路，
      // 与 due 循环同款 cursor 派发模式）：并行路径同样 skipGdelt（GDELT 全域共享 250/天
      // 配额 + 6s 限速，并发会瞬间撞限）。预算门控失败 = ltBudgetBlocked：停止派发新任务、
      // 在飞任务收尾即止（未开始的长尾股不记账，留待下个 tick；autoBudgetGate 每次现查快照，
      // 预算见顶后逐只校验与一次性停派发等价）。withSweepLock 防重照旧：被 cron/手动刷着的
      // 个股直接跳过，不重复消耗 LLM。
      // 到期门槛：只挑「已到期」（nextRefreshIn 已过）的薄个股；未到期的
      // 跳过——此前不查到期就按事件数排序取前 10，绝望个股每 tick 都被重选（48h 刷 142 次）。
      // serverSweepStory 无文章时也会推进 lastRefreshed/nextRefreshIn，空手个股每轮空窗
      // 后退出队列 8h，配合 empty_streak 三轮空窗自动下线。
      // 个股优先模式：与 due 主循环同口径，长尾只补核心市场（.SS/.SZ/.AX/.HK）个股，
      // 非核心市场长尾不耗 LLM/检索配额。
      const stockBackfillPerTick = LIMITS.cron.stockBackfillPerTick
      // macro：个股长尾回填整段跳过（「个股sweep/回填」）。
      if (!onlyKind && !isMacro() && stockBackfillPerTick > 0) {
        const longTail = state.stories
          .filter((s) => s?.status !== 'closed' && storyKindOf(s) === 'stock' && isCoreMarketStock(s) && !touched.has(s.id))
          .filter((s) => now - Number(s.lastRefreshed ?? 0) >= (Number(s.nextRefreshIn ?? 0) || 0) * 1000)
          .sort((a, b) => {
            const aNever = Number(a.lastRefreshed ?? 0) === 0 ? 1 : 0
            const bNever = Number(b.lastRefreshed ?? 0) === 0 ? 1 : 0
            if (bNever !== aNever) return bNever - aNever
            return (a.events?.length ?? 0) - (b.events?.length ?? 0)
          })
          .slice(0, stockBackfillPerTick)
        // 动态派发/并发（「20分钟清空积压」——第二次提速，从2小时目标改20分钟）：
        // 实测单只回填 ~90s（分层 ~17 次串行 LLM 调用 + 检索/去重）。公式：
        // 派发 = 全部积压（喂饱并发池；预算闸 autoBudgetGate 管总量——预算耗尽即停派发，
        // 既有 ltBudgetBlocked 机制，多派不会超烧）。
        // 并发 = clamp(ceil(积压 × 90s / 1200s), 3, 16)——74 只 → 6 路 ≈ 18 分钟清空；
        // 230 只（全宇宙）→ 18 路 → clamp 16 路 ≈ 22 分钟。上限 16：flash 闸 2000 容纳
        // 16 只并发 sweep 的在飞请求（每只内部层串行，实际在飞 ≤~32），DeepSeek 服务端
        // 是吞吐上限；与 due 主循环共享 LLM 池，预算闸共同节流。
        const dynConcurrency = Math.max(3, Math.min(16, Math.ceil((longTail.length * 90) / 1200)))
        let ltCursor = 0
        let ltBudgetBlocked = false
        let longTailDone = 0
        const backfillOne = async (story) => {
          await withSweepLock(story.id, async () => {
            const gate = await budgetGate(`个股长尾回填 "${story.title}"`)
            if (!gate.ok) {
              ltBudgetBlocked = true
              skipped.push(gate.reason)
              noteSkippedTask('sweep', story.id, `长尾回填：${story.title}`, gate.reason)
              return
            }
            try {
              touched.add(story.id)
              const r = await serverSweepStory(state, story, { skipGdelt: true })
              changed = true
              longTailDone++
              // lastRefreshed/nextRefreshIn 的推进已统一收口在 serverSweepStory（无文章早退、
              // applySweepResult 成功、catch 失败三条路径都会推进）——空手个股每轮空窗后退
              // 出到期队列 8h，配合 empty_streak 三轮空窗自动下线。
              console.log(`[cron] stock backfill "${story.title}": +${r.added} events via ${r.via} (long-tail)`)
              await maybeCheckpoint('long-tail')
            } catch (err) {
              story.lastRefreshed = Date.now()
              story.nextRefreshIn = refreshSecondsForServer(story.urgency, sweepKindFor(story), LIMITS.cron.commoditySweepSeconds)
              state.meta.serverCron.lastErrorAt = Date.now()
              state.meta.serverCron.lastError = `stock backfill "${story.title}": ${err.message}`
              noteLlmProviderError(state, err.message)
              changed = true
              void notifyOpsError('cron stock backfill failed', err, { storyId: story.id, title: story.title })
              console.log(`[cron] stock backfill "${story.title}" failed: ${err.message}`)
            }
          })
        }
        await Promise.all(
          Array.from({ length: Math.min(dynConcurrency, longTail.length) }, async () => {
            while (!ltBudgetBlocked) {
              const story = longTail[ltCursor++]
              if (!story) return
              await backfillOne(story)
            }
          }),
        )
        // 长尾段收尾检查点（与 due 段同款语义：共享计数器余数 <10 的批次也落盘）
        if (longTailDone > 0 && completedSweeps % 10 !== 0) {
          try { checkpointCronState(state, touched, writeBaseline, 'long-tail-end') } catch (err) { console.log(`[cron] checkpoint failed (non-fatal): ${err?.message ?? err}`) }
        }
      }
      // 识别到白名单股票后自动建个股专题（纯本地，不耗 LLM）；
      // 新专题 lastRefreshed=0，后续 cron 周期自动回填历史并生成 AI 预测。
      // 个股页是查询视图，events 留空，时间线由前端从全站事件派生。
      // macro：不再自动建个股专题（新事件也不建实体，见 access.writeEvent 的闸）。
      if (!onlyKind && !isMacro()) {
        const stockTopics = await buildServerStockTopics(state)
        if (stockTopics.length) {
          state.stories.push(...stockTopics)
          for (const s of stockTopics) touched.add(s.id)
          changed = true
          console.log(`[cron] auto-built ${stockTopics.length} stock topics: ${stockTopics.map((s) => s.tickers?.[0]).join(', ')}`)
        }
      }
      const lastDiscoverAt = Number(state.meta.serverCron.lastDiscoverAt ?? 0)
      // 个股优先模式：自动发现默认停（LIMITS.cron.autoDiscover）——
      // 头条/新专题全部停更。此后发现只由本 cron 块执行（手动 /api/discover
      // 已删除）。线上恢复时把 autoDiscover 置回 true。
      if (!onlyKind && LIMITS.cron.autoDiscover && now - lastDiscoverAt >= SERVER_CRON_DISCOVER_MS) {
        state.meta.serverCron.lastDiscoverAt = now
        changed = true
        const gate = await autoBudgetGate('discover')
        if (!gate.ok) {
          skipped.push(gate.reason)
          state.meta.serverCron.lastSkippedAt = Date.now()
          state.meta.serverCron.lastSkipped = gate.reason
          noteSkippedTask('discover', 'global', '发现新专题', gate.reason)
        } else {
        try {
          const beforeCount = state.stories.length
          const added = await serverDiscoverStories(state)
          state.stories.slice(beforeCount).forEach((s) => s?.id && touched.add(s.id))
          changed = changed || added > 0
          console.log(`[cron] discover added ${added} stories`)
        } catch (err) {
          state.meta.serverCron.lastErrorAt = Date.now()
          state.meta.serverCron.lastError = `discover: ${err.message}`
          noteLlmProviderError(state, err.message)
          void notifyOpsError('cron discover failed', err)
          console.log(`[cron] discover failed: ${err.message}`)
        }
        }
      }
      // 预测冷启动：每个 cron 周期为还没有预测的活跃专题/个股补生成，每批最多
      // SERVER_CRON_FORECAST_BATCH（默认 2）个，分摊 LLM 成本。原先只挂在 30 分钟一次的
      // 发现分支里，导致时间线已完整、sweep 又没有新动态的个股（如 NVDA）长期拿不到预测。
      const forecastBatch = LIMITS.cron.forecastBatch
      if (forecastBatch > 0) {
        // 冷却排除：全部预测被置信闸门闸掉（forecast=NULL）的 story 带 forecastGatedAt 冷却标记，
        // 24h 内不再重试——否则每 tick 重复烧 pro 模型（setStoryForecast 闸门处打标）。
        const gatedCooldownMs = 24 * 3600_000
        // 个股优先模式：预测冷启动只补核心市场个股（topic/非核心市场的预测生成
        // 留给生产恢复后；存量 pending 预测的处置归数据治理/forecast 岗）。
        // macro（「事件预测保留」）：冷启动对象从"核心市场个股"换成**全部可见 topic**
        // （含发现新建的 ai-*——它们没有个股页，只能靠这条补事件预测）；个股不再补。
        const needForecast = (isMacro()
          ? state.stories.filter((s) => storyKindOf(s) === 'topic' && s?.status !== 'closed'
              && !isHiddenStoryId(s.id) && !s.forecast?.at
              && (s.events?.length ?? 0) >= FORECAST_MIN_EVENTS && !isNonForecastable(s))
          : state.stories.filter((s) => isCoreMarketStock(s) && s?.status !== 'closed' && !s.forecast?.at && (s.events?.length ?? 0) >= FORECAST_MIN_EVENTS && !isStockNonForecastable(s)))
          .filter((s) => !s.forecastGatedAt || now - +new Date(s.forecastGatedAt) >= gatedCooldownMs)
          .sort((a, b) => Number(b.urgency ?? 0) - Number(a.urgency ?? 0))
          .slice(0, forecastBatch)
        for (const story of needForecast) {
          const fGate = await budgetGate(`预测 "${story.title}"`)
          if (!fGate.ok) {
            skipped.push(fGate.reason)
            break
          }
          try {
            touched.add(story.id)
            setStoryForecast(story, await forecastStoryEvents(story, { allStories: state.stories }))
            changed = true
            console.log(`[cron] forecast catch-up "${story.title}": ${story.forecast?.events?.length ?? 0} predictions`)
          } catch (err) {
            console.log(`[cron] forecast catch-up "${story.title}" failed (non-fatal): ${err.message}`)
          }
        }
      }
      // 宏观指数故事预测生成：IDX-* 出事件预测 + 三档价格
      // 预测（事件 ≥5 时，forecastStoryEvents 内部 askPrices 门槛）；MACRO-CN/FED 只出
      // 事件预测（priceSymbol=null 禁价格）。24h 新鲜度节流 + 全闸冷却与个股
      // 同口径；每 tick 最多 macroForecastBatch 只，受 budgetGate 门控。sweep piggyback
      // 已覆盖「有新事件顺带预测」路径，本批次是「无新事件但预测过期」的冷启动兜底。
      const macroForecastBatch = LIMITS.cron.macroForecastBatch
      if (!onlyKind && macroForecastBatch > 0) {
        const macroCandidates = state.stories
          // macro：8 个下线 IDX 不再生成新预测（4 个改写 IDX 与 MACRO-* 保留事件预测）。
          .filter((s) => isMacroIndexStory(s) && s?.status !== 'closed' && !(isMacro() && isHiddenStoryId(s.id)))
          .filter((s) => (s.events?.length ?? 0) >= FORECAST_MIN_EVENTS)
          .filter((s) => !s.forecast?.at || now - +new Date(s.forecast.at) > 24 * 3600_000)
          .filter((s) => !s.forecastGatedAt || now - +new Date(s.forecastGatedAt) >= 24 * 3600_000)
          .sort((a, b) => (b.events?.length ?? 0) - (a.events?.length ?? 0))
          .slice(0, macroForecastBatch)
        for (const story of macroCandidates) {
          const fGate = await budgetGate(`宏观预测 "${story.title}"`)
          if (!fGate.ok) {
            skipped.push(fGate.reason)
            break
          }
          try {
            touched.add(story.id)
            setStoryForecast(story, await forecastStoryEvents(story, { allStories: state.stories }))
            changed = true
            console.log(`[cron] macro forecast "${story.title}": ${story.forecast?.events?.length ?? 0} predictions${story.forecastGatedAt ? ' (gated — cooldown 24h)' : ''}`)
          } catch (err) {
            console.log(`[cron] macro forecast "${story.title}" failed (non-fatal): ${err.message}`)
          }
        }
      }
      // 预测复盘：把日期已过的预测交给 LLM 对照实际动态评分（命中/未中 + 实际发生了什么），
      // 移入 forecast.graded 归档。每个 cron tick 评一小批（最早到期优先），直到积压清空——
      // 曾经 24h 才评 4 个专题，数百条历史预测永远轮不到，全挂在"待验证"上。
      // 没有待评条目时零 LLM 调用；预算门控照常。
      const gradeBatch = LIMITS.cron.gradeBatch
      if (!onlyKind && gradeBatch > 0) {
        // 预测复盘：裁决以 forecast_events 表为源（架构根治，见 gradeStoryPredictions）。
        // 不再从 JSON forecast.graded 找 pending——表里 pending 而 JSON 无对应的孤儿预测
        // 同样要被裁决（JSON 只是前端展示镜像，命中率真源是表）。时区用 meterToday()（墨尔本），
        // 与 archiveExpiredPredictions / 表 date 语义对齐（旧 toISOString 的 UTC 慢 10 小时，
        // date < today 恒 false，裁决链从未启动）。
        const todayStr = meterToday()
        // 先给过期太久的 pending 结账，避免它们永远占着「待验证」。
        try {
          backfillStaleEventPredictions(nodeDb(), { today: todayStr })
        } catch (err) {
          console.log(`[backfill] stale predictions failed (non-fatal): ${err.message}`)
        }
        const needGrade = []
        if (usingNormalized()) {
          const byId = new Map(state.stories.map((s) => [s.id, s]))
          // 裁决分叉：date_sensitive 用硬日期（精度窗口最后一天 < today：day=当天/week=该周
          // 7 天内/month=该日历月内，date_precision 三支）；date_insensitive 用观察期
          // （created_at 距今 > N 天）。两组任一命中即选题，由 gradeStoryPredictions 内部分叉裁决。
          const observeCutoff = new Date(now - LIMITS.cron.forecastInsensitiveObserveDays * 24 * 3600_000).toISOString()
          const rows = nodeDb().prepare(`
            SELECT DISTINCT story_id FROM forecast_events
            WHERE kind='event' AND pred_type='result' AND verdict IS NULL AND superseded_at IS NULL AND (
              (date_sensitivity='date_sensitive' AND (
                (date_precision='day' AND date < ?)
                OR (date_precision='week' AND date < date(?, '-6 days'))
                OR (date_precision='month' AND date < date(?, 'start of month'))
              ))
              OR (date_sensitivity='date_insensitive' AND created_at < ?)
            )
          `).all(todayStr, todayStr, todayStr, observeCutoff)
          // 孤儿诊断：有待评预测但 story_id 在 state 的 stories 视图里找不到（实体被删/合并/退市或
          // 未 tracked、ticker 后缀订正后旧 story_id 失效，留下的账本行）。
          // ⚠ 口径刻意 = **只认 state story**（登记表 C6 的「强级」孤儿），**不查 entities 表**：
          //   `byId`（见上）以 story id 为键；若改成"也查实体"，行为**零变化**（byId 没有 → 该行照样
          // 到不了裁决），只多一个日志分支 ⇒ 零收益、多一处逻辑（审计：改文案不改实现）。
          // 会被下面 .filter(Boolean) 静默丢弃、永不到裁决。这里至少记日志让问题可见。
          const missingIds = [...new Set(rows.filter((r) => !byId.has(r.story_id)).map((r) => r.story_id))]
          // 宏观模式刻意软下线的个股/IDX 不是未知孤儿，历史预测保留但不再每分钟刷屏。
          // 其它缺失 ID 仍按原口径告警，不能用模式开关掩盖真实数据断裂。
          const orphanIds = missingIds.filter((id) => !isMacro() || !isHiddenStoryId(id))
          if (orphanIds.length) {
            console.log(`[cron] grade: ${orphanIds.length} 个 story_id 有待评预测但在 state 的 stories 视图里无对应 story（孤儿，被跳过）: ${orphanIds.slice(0, 5).join(', ')}`)
          }
          // 裁决队列排序：代码注释承诺「最早到期优先」、非规范化
          // 回退分支也按最早到期日排序，但此分支曾按 urgency 降序取批——高 urgency 个股
          // 持续产生新到期行时，低 urgency story 的到期预测会被无限挤掉（实锤：2142.HK
          // urgency=1，若到期行落在大批高 urgency story 后面则永远轮不到 gradeBatch）。
          // 改为按「到期锚」升序（date_sensitive 用 date、date_insensitive 用 created_at
          // 折算，week/month 的窗口尾偏移属粗排代理、不影响公平性），urgency 仅作并列
          // tiebreak。到期锚只统计本 tick 实际到期的行（与上方选题 SQL 同过滤）。
          const anchors = new Map(nodeDb().prepare(`
            SELECT story_id, MIN(CASE WHEN date_sensitivity='date_insensitive' THEN substr(created_at,1,10) ELSE date END) AS anchor
            FROM forecast_events
            WHERE kind='event' AND pred_type='result' AND verdict IS NULL AND superseded_at IS NULL AND (
              (date_sensitivity='date_sensitive' AND (
                (date_precision='day' AND date < ?)
                OR (date_precision='week' AND date < date(?, '-6 days'))
                OR (date_precision='month' AND date < date(?, 'start of month'))
              ))
              OR (date_sensitivity='date_insensitive' AND created_at < ?)
            )
            GROUP BY story_id`).all(todayStr, todayStr, todayStr, observeCutoff)
            .map((r) => [r.story_id, String(r.anchor ?? '9999-99-99')]))
          needGrade.push(...rows
            .map((r) => byId.get(r.story_id))
            .filter(Boolean)
            // 本地阶段预测复盘只裁决核心市场个股：
            // 存量 topic/非核心市场的到期预测保持 pending 不裁决（数据不动、不删），
            // 它们的裁决留到生产恢复后（避免对未来没有意义的噪音裁决）。
            // macro：可见 topic 的到期事件预测也要进入裁决；个股口径仅 full 保留。
            .filter((s) => isMacro() || isCoreMarketStock(s))
            .sort((a, b) =>
              (anchors.get(a.id) ?? '9999-99-99').localeCompare(anchors.get(b.id) ?? '9999-99-99')
              || (Number(b.urgency ?? 0) - Number(a.urgency ?? 0)))
            .slice(0, gradeBatch))
        } else {
          // 未迁移旧库回退：从 JSON 找 pending（原逻辑，最早到期优先）。
          const oldestPending = (s) => {
            const dates = [
              ...(s.forecast?.events ?? []).filter((e) => e.date && e.date < todayStr).map((e) => e.date),
              ...(s.forecast?.graded ?? []).filter((g) => !g.verdict).map((g) => g.date),
            ]
            return dates.length ? dates.sort()[0] : null
          }
          needGrade.push(...state.stories
            .map((s) => ({ s, oldest: oldestPending(s) }))
            // 与规范化分支同口径：本地阶段只裁决核心市场个股的到期预测
            .filter((x) => x.oldest && (isMacro() || isCoreMarketStock(x.s)))
            .sort((a, b) => a.oldest.localeCompare(b.oldest))
            .slice(0, gradeBatch)
            .map((x) => x.s))
        }
        if (needGrade.length) {
          state.meta.serverCron.lastForecastGradeAt = now
          changed = true
        }
        for (const story of needGrade) {
          const gGate = await budgetGate(`复盘 "${story.title}"`)
          if (!gGate.ok) {
            skipped.push(gGate.reason)
            break
          }
          try {
            touched.add(story.id)
            const n = await gradeStoryPredictions(story)
            if (n) {
              changed = true
              console.log(`[cron] graded "${story.title}": ${n} predictions`)
            }
          } catch (err) {
            console.log(`[cron] grade "${story.title}" failed (non-fatal): ${err.message}`)
            void notifyOpsError('预测复盘裁决失败', err, { storyId: story.id, title: story.title })
          }
        }
      }
      // 个股基本面分析：每周一轮，每 tick 最多 SERVER_CRON_ANALYSIS_BATCH（默认 2）只。
      // 只覆盖有足够材料的个股（≥3 条事件）；预算门控照常。
      const analysisBatch = LIMITS.cron.analysisBatch
      if (analysisBatch > 0) {
        const ANALYSIS_TTL_MS = 7 * 24 * 3600_000
        // 个股优先模式：基本面分析只覆盖核心市场个股（与 sweep/预测同口径）。
        const needAnalysis = (isMacro() ? [] : state.stories
          .filter((s) => isCoreMarketStock(s) && s?.status !== 'closed' && (s.events?.length ?? 0) >= 3))
          .filter((s) => !s.analysis?.at || now - +new Date(s.analysis.at) > ANALYSIS_TTL_MS)
          .sort((a, b) => Number(a.analysis?.at ?? 0) - Number(b.analysis?.at ?? 0))
          .slice(0, analysisBatch)
        for (const story of needAnalysis) {
          const aGate = await budgetGate(`基本面分析 "${story.title}"`)
          if (!aGate.ok) {
            skipped.push(aGate.reason)
            break
          }
          try {
            touched.add(story.id)
            story.analysis = await analyzeStockEntity(story)
            changed = true
            console.log(`[cron] analysis "${story.title}": ${story.analysis.sections.length} sections`)
          } catch (err) {
            console.log(`[cron] analysis "${story.title}" failed (non-fatal): ${err.message}`)
          }
        }
      }
      // 晨间简报（watchlist 异动摘要）：事实挑选纯代码、措辞压缩调 LLM → 只走非高峰路径。
      // 独立 24h 节流 lastBriefAt（与维护节流解耦）：维护边界落在高峰时，简报仍能在随后
      // 首个低谷 tick 补上，不整日丢失。doctor-lite+备份已于迁出 cron
      // （scripts/run-maintenance.mjs systemd timer，每日 03:30）。
      const lastBriefAt = Number(state.meta.serverCron.lastBriefAt ?? 0)
      if (!onlyKind && now - lastBriefAt >= 24 * 3600_000) {
        state.meta.serverCron.lastBriefAt = now
        changed = true
        const bGate = await budgetGate('晨间简报')
        if (bGate.ok) {
          try {
            const r = await generateMorningBrief(state)
            if (r.tickers) console.log(`[cron] morning brief: ${r.items} tickers with items (of ${r.tickers} watched)`)
          } catch (err) {
            console.log(`[cron] morning brief failed (non-fatal): ${err.message}`)
          }
        }
      }
      // 无名实体名回填（每日低配额）：对「name 空且 name_zh 空」的 company 实体，
      // Yahoo 补英文名 + DeepSeek 补中文名。Yahoo 轮不耗 LLM；DeepSeek 轮一次批量调用，
      // 受预算门控。写库直连 nodeDb（绕过 state），只失效组装缓存、不整库写回。
      // 它内部没有自己的时间门，由下方 lastEntityNameZhBackfillAt 独立时间戳收口，
      // 且只在真实执行（预算闸放行）后才推进。
      const entityNamePerTick = LIMITS.cron.entityNameBackfillPerTick
      if (!onlyKind && entityNamePerTick > 0) {
        const lastEntityNameAt = Number(state.meta.serverCron.lastEntityNameBackfillAt ?? 0)
        if (now - lastEntityNameAt >= 6 * 3600_000) {
          state.meta.serverCron.lastEntityNameBackfillAt = now
          changed = true
          const gate = await budgetGate('实体名回填')
          const lastZhAt = Number(state.meta.serverCron.lastEntityNameZhBackfillAt ?? 0)
          const zhDue = now - lastZhAt >= 24 * 3600_000
          const allowZh = gate.ok && zhDue
          try {
            const r = await backfillEntityNamesCron(nodeDb(), entityNamePerTick, { allowZh })
            if (allowZh) state.meta.serverCron.lastEntityNameZhBackfillAt = now
            if (!gate.ok) {
              skipped.push(gate.reason)
              noteSkippedTask('entity-name', 'global', '实体名回填（中文名）', gate.reason)
            }
            if (r.filledEn || r.filledZh) invalidateStateCache()
            console.log(`[cron] entity name backfill: EN ${r.filledEn}/${r.tried}, ZH ${r.filledZh}${gate.ok ? '' : ` (中文名跳过：${gate.reason})`}${gate.ok && !zhDue ? ' (中文轮 24h 未到)' : ''}`)
          } catch (err) {
            console.log(`[cron] entity name backfill failed (non-fatal): ${err.message}`)
          }
        }
      }
      // ── 项目参数抽取自动轮转（尾项，授权）──────────
      // 每日一批（lastParamExtractAt 24h 网关）低峰批：本段位于高峰早退的 else 路径内，
      // peakPaused 整 tick 早退时不会走到（与 sweep/实体名回填同域，LLM 高价时段不烧）。
      // 宇宙 = project_assets 去重 company_ref（实测11只 / 15行），按
      // 「最久未查」切片 cronBatch 只/轮、每票 cronRefreshMs（24h）一次；执行 =
      // subprocess node scripts/extract-project-params.mjs --cron --tickers=…（脚本
      // 自持 DB/配额，每次 LLM 前过 autoBudgetGate + paramExtract 跨日帽；手动 --yes
      // 恒不受门控为脚本既有纪律，与本批无涉）。进度持久化
      // server/param-extract-sync.json（checked 表，同 dividend-sync 模式）；
      // 门控挂账/子进程失败非致命（noteSkippedTask + 下轮重试）；成功轮标记
      // checked、失败轮不标（次日重试），lastParamExtractAt 无论成败均推进
      // （每日一批语义：当天无效重发也是新一轮——子进程有 20 分钟上限兜底）。
      const paramCfg = LIMITS.paramExtract
      if (!onlyKind && paramCfg.cronEnabled && usingNormalized()) {
        const lastParamExtractAt = Number(state.meta.serverCron.lastParamExtractAt ?? 0)
        if (now - lastParamExtractAt >= 24 * 3600_000) {
          state.meta.serverCron.lastParamExtractAt = now
          changed = true
          const pGate = await budgetGate('paramExtract 自动轮转')
          if (!pGate.ok) {
            skipped.push(pGate.reason)
            state.meta.serverCron.lastSkippedAt = Date.now()
            state.meta.serverCron.lastSkipped = pGate.reason
            noteSkippedTask('param-extract', 'global', '项目参数抽取自动轮转', pGate.reason)
          } else {
            try {
              const pStatus = paramExtractStatus()
              if (pStatus.callsToday >= pStatus.dailyLlmCap) {
                console.log(`[cron] paramExtract rotation skip: callsToday ${pStatus.callsToday}/${pStatus.dailyLlmCap}（手动/自动同域共帽，明日再续）`)
              } else {
                const paramSyncPath = process.env.BLUE_LINE_PARAM_EXTRACT_SYNC_FILE ?? join(__dirname, 'param-extract-sync.json')
                // 读取失败由外层 catch 记录并非致命跳过；绝不把损坏台账当作零进度重扫。
                const paramSync = readJsonLedger(paramSyncPath, { checked: {} })
                const cutoff = new Date(now - paramCfg.cronRefreshMs).toISOString()
                const universe = nodeDb().prepare(`SELECT DISTINCT company_ref AS ticker FROM project_assets WHERE company_ref IS NOT NULL ORDER BY company_ref`).all()
                  .map((r) => r.ticker)
                const pending = universe
                  .filter((t) => !paramSync.checked[t] || paramSync.checked[t] < cutoff)
                  .sort((a, b) => String(paramSync.checked?.[a] ?? '').localeCompare(String(paramSync.checked?.[b] ?? '')))
                  .slice(0, paramCfg.cronBatch)
                if (pending.length) {
                  const code = await new Promise((resolve) => {
                    const child = spawn(process.execPath, [PARAM_EXTRACT_SCRIPT, '--cron', `--tickers=${pending.join(',')}`], { cwd: join(__dirname, '..'), stdio: 'inherit' })
                    const timer = setTimeout(() => {
                      console.log(`[cron] paramExtract rotation timed out after ${PARAM_EXTRACT_TIMEOUT_MS}ms, killing`)
                      child.kill('SIGKILL')
                    }, PARAM_EXTRACT_TIMEOUT_MS)
                    child.on('close', (c) => { clearTimeout(timer); resolve(c ?? -1) })
                    child.on('error', (err) => { clearTimeout(timer); console.log(`[cron] paramExtract rotation spawn failed (non-fatal): ${err.message}`); resolve(-1) })
                  })
                  if (code === 0) {
                    for (const t of pending) paramSync.checked[t] = new Date().toISOString()
                    try { writeJsonLedgerAtomic(paramSyncPath, paramSync) } catch (err) { console.log(`[cron] paramExtract rotation 进度写盘失败（非致命）：${err.message}`) }
                    console.log(`[cron] paramExtract rotation: ${pending.length} tickers done (${pending.join(',')})`)
                  } else {
                    console.log(`[cron] paramExtract rotation: subprocess exit=${code}, tickers left unmarked for retry (${pending.join(',')})`)
                  }
                } else {
                  console.log(`[cron] paramExtract rotation: no due tickers (all fresh within ${paramCfg.cronRefreshMs / 3600_000}h)`)
                }
              }
            } catch (err) {
              console.log(`[cron] paramExtract rotation failed (non-fatal): ${err.message}`)
            }
          }
        }
      }
    }
    // ── 非 LLM 每日维护（高峰 tick 也照常跑）──────────────────────────────
    // 产品决策：不调 DeepSeek/Doubao 的活不受高峰全停影响。包含：datapro 个股行情预刷、
    // 新浪/ccmn 商品收盘价预刷、证据补链（纯代码，实际 DB 写放在 writeStateFile 之后的
    // shouldRepairEvidenceLinks 块——避免本 tick 末尾 persistState 的个股 detach 把刚补的
    // 链接当「不在 events 数组」清掉）、涨跌预测复盘（纯代码读 stock_market 日频缓存，
    // 不过 LLM 预算门控）。空库（bootstrap 前）跳过——无专题/个股可维护；入库后时间戳
    // 为 0 的首个 tick 即触发。
    // ⚠ doctor-lite + 轮换备份已迁出本块（SRE）：唯一调用者 =
    // scripts/run-maintenance.mjs（systemd timer，不受 SERVER_CRON_ENABLED 门控）。
    // 下方 lastMaintenanceAt 仍只节流本块剩余的存在性保障/日历注入（cron 关闭时不跑）。
    if (state.stories.length) {
      const lastMaintAt = Number(state.meta.serverCron.lastMaintenanceAt ?? 0)
      if (!onlyKind && now - lastMaintAt >= 12 * 3600_000) {
        state.meta.serverCron.lastMaintenanceAt = now
        changed = true
        // 商品专题存在性保障（防复发，见函数注释）：纯代码，12h 维护窗口内跑一次。
        // 建出的新专题随本 tick 的 writeStateFile 落库，下一个 tick 进 sweep 选题。
        try {
          const ensured = ensureCommodityStories(state)
          if (ensured) console.log(`[maintenance] commodity story ensure: ${ensured} missing story(ies) created`)
        } catch (err) {
          console.log(`[maintenance] commodity story ensure failed (non-fatal): ${err.message}`)
        }
        // 商品专题停更检查：停更的专题 = 该商品的上游注入通道
        // 整条失效。实证：黄金 SPOT-AU 专题事件流停在、白银 SPOT-AG 停在
        // ——正是金价见顶回落那两周，金矿股的「上游信号」因此空转（预测输入里
        // 连一条金价新闻都没有）。纯代码零成本，超阈值即打日志 + 告警（内部按日节流）。
        // 港股资金与筹码日频同步：港交所每日市场报告（单页 ~25MB，
        // 实测 ~6s/日）。补最近 5 个交易日（幂等：已有行跳过）。失败非致命——端点会如实
        // 显示旧数据日期，预测侧缺数据即整段不注入（不编数字）。
        // macro：港股资金/筹码日频同步停（/api/market/flows 已 404，抓 25MB/日无消费方）。
        if (!isMacro()) {
          try {
            // maxDays=2（降载）：单页 ~25MB，5 天=125MB/轮抓取既慢又压内存；
            // 幂等补齐只差最近 1-2 天，历史缺口用 scripts/sync-hkex-daily.mjs --days=N 手动补。
            const r = await syncHkexDaily(nodeDb(), { maxDays: 2 })
            if (r.added) console.log(`[maintenance] hkex daily synced: +${r.added}（跳过 ${r.skipped}）`)
          } catch (err) {
            console.log(`[maintenance] hkex daily 同步失败（非致命）：${err.message}`)
          }
        }
        try {
          const stale = await checkCommodityStoryFreshness()
          if (stale.length) console.log(`[maintenance] commodity story 停更：${stale.map((s) => `${s.ref}=${s.days}天`).join('、')}`)
        } catch (err) {
          console.log(`[maintenance] commodity story 新鲜度检查失败（非致命）：${err.message}`)
        }
        // 宏观指数故事存在性保障：注册表驱动补建，防误删复发。
        try {
          const ensured = ensureMacroStories(state)
          if (ensured) console.log(`[maintenance] macro story ensure: ${ensured} missing story(ies) created`)
        } catch (err) {
          console.log(`[maintenance] macro story ensure failed (non-fatal): ${err.message}`)
        }
        // 宏观日历注入：FOMC/CPI/OPEC 未来 30 天日历事实进宏观故事
        // 时间线（幂等 srv-macro-*，旁路直写；与 srv-cal 同款不参与命中率裁决）。
        if (usingNormalized()) {
          try {
            const inserted = await injectMacroCalendarEvents(nodeDb())
            if (inserted > 0) {
              invalidateStateCache()
              console.log(`[maintenance] macro calendar: +${inserted} calendar event link(s) injected`)
            }
          } catch (err) {
            console.log(`[maintenance] macro calendar inject failed (non-fatal): ${err.message}`)
          }
        }
      }
      // ── 专题生命周期：热度阶梯降频 + 保守自动完结/重开（T1）──
      // 位置：非 LLM 每日维护区（高峰全停 / 无 LLM key 照常跑；零 LLM 成本、不过预算门控）。
      // 频率：每日一次（LIMITS.topicArchive.scanIntervalMs，默认 24h）——热度阶梯最小档是
      //   「≥3 天」、完结判据以天为粒度，1 天扫描不可能漏档；全表扫描只有 ms 级，也没必要
      //   每 tick 与 sweep 抢 SQLite 写锁。
      // 纪律（不可自行放宽）：**绝不因活跃数达上限归档任何活跃专题**——本段
      //   完全不读 LIMITS.macro.maxActiveTopics；达限只由 serverDiscoverStories 暂停新建。
      // 判定口径与机检 dry-run 共用同一套纯函数（materialize.mjs planStoryLifecycle），
      // 本段只做「取事实 → 判 → 按结果改 state」，末尾随本 tick 既有 persistState 写回。
      // 例外：只有当状态里「没有该 story」时才跳过（组装快照与库不同步的极端情形），
      // 判定本身仍以库事实为准。
      const lastTopicArchiveAt = Number(state.meta.serverCron.lastTopicArchiveAt ?? 0)
      // 防御式读旋钮（混合版本部署窗口：limits.mjs 未被同步时 undefined 不得把 tick 打崩）
      const archiveCfg = LIMITS.topicArchive ?? {}
      if (!onlyKind && archiveCfg.enabled !== false && now - lastTopicArchiveAt >= (archiveCfg.scanIntervalMs ?? 24 * 3600_000)) {
        state.meta.serverCron.lastTopicArchiveAt = now
        changed = true
        try {
          const inputs = readStoryLifecycleInputs(nodeDb(), state.meta)
          const plan = planStoryLifecycle(inputs, {
            now,
            staleDays: archiveCfg.staleDays ?? 30,
            evergreenPrefixes: archiveCfg.evergreenPrefixes ?? ['commodity-', 'IDX-', 'MACRO-'],
            // 与 sweep 选题同源的两档固定秒数（商品 4h / 宏观 12h，env 可覆盖）——
            // nextRefreshIn 重算必须与 refreshSecondsForServer 的实际调用点同口径。
            commoditySweepSeconds: LIMITS.cron.commoditySweepSeconds,
            macroSweepSeconds: LIMITS.cron.macroSweepSeconds,
          })
          const applied = applyStoryLifecyclePlan(state, plan, now)
          for (const id of applied.touched) touched.add(id)
          if (applied.touched.length) changed = true
          // 一条摘要日志（可机检）：扫描/降频/完结/重开 + 未完结原因直方图。
          console.log(`[maintenance] topic lifecycle: scanned ${plan.summary.scanned}, decayed ${applied.decayed}, closed ${applied.closed}, reopened ${applied.reopened} (not closed: ${JSON.stringify(plan.summary.notClosed)})`)
          if (applied.closed || applied.reopened) {
            const closedIds = plan.close.map((v) => v.id).join(', ')
            const reopenedIds = plan.reopen.map((v) => v.id).join(', ')
            console.log(`[maintenance] topic lifecycle detail: closed=[${closedIds}] reopened=[${reopenedIds}]`)
          }
        } catch (err) {
          console.log(`[maintenance] topic lifecycle scan failed (non-fatal): ${err.message}`)
        }
      }
      // 退市核查周批（下线唯一原则 = 交易所退市）：空窗自动下线
      // 停用，判据迁 server/delisted.mjs —— EODHD delisted 名单（US/AU/HK/SHG/SHE 五
      // 市场 1 call/市场，与收盘探测同级纯网络+DB 读、无 LLM 成本，高峰 tick 照跑）。
      // 候选只写 delisted-candidates.json + 告警，**不自动 untrack**；人工确认后跑
      // scripts/untrack-delisted.mjs --yes。低频周批：enabled &&（weekday=0 不限 ||
      // 服务器本地日=weekday）&& 距上次检查 ≥ intervalDays 天。
      // macro：退市核查停（个股已软下线，EODHD 零请求）。
      if (!onlyKind && !isMacro() && LIMITS.cron.delistedCheckEnabled) {
        const lastDelistedAt = Number(state.meta.serverCron.lastDelistedCheckAt ?? 0)
        const dnow = new Date(now)
        const weekdayNow = ((dnow.getDay() + 6) % 7) + 1 // 1=周一..7=周日（服务器本地日）
        const weekdayOk = !LIMITS.cron.delistedCheckWeekday || LIMITS.cron.delistedCheckWeekday === weekdayNow
        if (weekdayOk && now - lastDelistedAt >= LIMITS.cron.delistedCheckIntervalDays * 86400_000) {
          state.meta.serverCron.lastDelistedCheckAt = now
          changed = true
          try {
            const r = await runDelistedCheck(nodeDb())
            console.log(`[cron] delisted check: ${r.checked ?? 0} entities checked, ${r.newCandidates ?? 0} new candidates, ${r.pending ?? 0} pending`)
          } catch (err) {
            console.log(`[cron] delisted check failed (non-fatal): ${err.message}`)
          }
        }
      }
      // 信源/管线心跳：每 15min 一轮，告警未恢复前每天重报
      // （last_alert_ms 落 source_heartbeat 表，重启不丢）；每日健康摘要到点首发一条。
      // 另有独立入口 `node server/heartbeat.mjs`（timer 拉起）——cron 关闭时照样能发现
      // cron 停了（与 freshness.mjs 的观测盲区注释同款哲学）。心跳自己不能成为故障源。
      const lastHeartbeatAt = Number(state.meta.serverCron.lastHeartbeatAt ?? 0)
      if (!onlyKind && LIMITS.heartbeat?.enabled !== false && now - lastHeartbeatAt >= (LIMITS.heartbeat?.checkIntervalMs ?? 15 * 60_000)) {
        state.meta.serverCron.lastHeartbeatAt = now
        changed = true
        try {
          const hb = runHeartbeatCheck(nodeDb(), { cronEnabled: true, alert: true })
          if (hb.stale.length) console.log(`[heartbeat] stale=${hb.stale.length}: ${hb.stale.map((s) => s.source).join(', ')}`)
          if (maybeDailySummary(nodeDb(), { alert: true })) console.log('[heartbeat] 每日健康摘要已推送')
        } catch (err) {
          console.log(`[heartbeat] check failed (non-fatal): ${err.message}`)
        }
      }
      const lastMarketAt = Number(state.meta.serverCron.lastMarketRefreshAt ?? 0)
      // EODHD 主源（datapro 兜底在 market-sync 内部），任一 key 在即可跑。
      // 升级：盘中 live 刷新接管快照后，EOD 快照批刷
      // （'eodhd-daily'）只在核心市场全部收盘后跑（北京时间 ~16:10 后）——否则
      // 盘中批刷会用昨日 EOD close 反复覆盖 15min 级 live 快照，前端「收盘/15 分钟
      // 延迟」标签来回翻转。EOD bar 一天一根，收盘后合并一天一次足矣。
      // macro：个股行情批刷（runMarketSyncDaily）停—— 「EODHD 全部调用/行情 cron」。
      if (!onlyKind && !isMacro() && (EODHD_KEY || DATAPRO_KEY) && now - lastMarketAt >= 6 * 3600_000
        && !anyCoreMarketInSession(new Date(now))) {
        state.meta.serverCron.lastMarketRefreshAt = now
        changed = true
        try {
          const r = await refreshStockMarketDaily()
          console.log(`[cron] stock market refresh: ${r?.snapshots ?? 0}/${r?.total ?? 0} snapshots, ${r?.histories ?? 0} histories`)
        } catch (err) {
          console.log(`[cron] stock market refresh failed (non-fatal): ${err.message}`)
        }
      }
      const lastCommodityAt = Number(state.meta.serverCron.lastCommodityMarketRefreshAt ?? 0)
      // macro：商品行情/现货日频合并（mergeSpotDailyBars）停——价格面全部下线。
      if (!onlyKind && !isMacro() && now - lastCommodityAt >= 6 * 3600_000) {
        state.meta.serverCron.lastCommodityMarketRefreshAt = now
        changed = true
        try {
          const r = await refreshCommodityMarketDaily()
          console.log(`[cron] commodity market refresh: ${r?.futures ?? 0} futures, ${r?.spotDaily ?? 0} spot-daily written`)
        } catch (err) {
          console.log(`[cron] commodity market refresh failed (non-fatal): ${err.message}`)
        }
      }
      // EODHD 新闻日刷暖缓存（检索/LLM解耦）：全部
      // tracked 个股的 EODHD 英文新闻按固定节奏拉进持久缓存（eodhd-news-cache.json，
      // 纯检索、无 LLM），sweep 的 EODHD 分支命中暖缓存后零 API 请求；结构化仍走
      // 低谷 + 既有 structuredUntil 增量过滤。不受高峰全停/LLM 预算门控影响（与
      // 行情预刷同级）；单只失败非致命、幂等整窗替换；消耗计入 eodhd-usage.json
      // （eodhd.mjs 台账）+ 软日配额，批次统计经 /api/health 的 eodhd.newsPrefetch
      // 可见。宇宙口径 = 全部 tracked 公司（不限于核心市场；商品实体 type='commodity'
      // 不在本查询内）；eodhd-no-coverage.json 的 EOD 无覆盖票跳过。
      // macro：EODHD 新闻预取停（付费源零请求）。
      if (!onlyKind && !isMacro() && EODHD_KEY && usingNormalized() && LIMITS.eodhd.newsPrefetch.enabled) {
        const lastEodNewsPrefetchAt = Number(state.meta.serverCron.lastEodNewsPrefetchAt ?? 0)
        if (now - lastEodNewsPrefetchAt >= LIMITS.eodhd.newsPrefetch.intervalMs) {
          state.meta.serverCron.lastEodNewsPrefetchAt = now
          changed = true
          // 健康面（体检）：开跑即记 lastAttemptAt，成功清空失败痕迹、
          // 抛错回写 {lastError, consecutiveFailures}（详见本文件顶部区块注释）。
          // 失败仍非致命：本段不 rethrow、不影响 tick 返回/门控。
          noteEodNewsPrefetchAttempt(now)
          try {
            const noCoverage = eodhdNoCoverageSet()
            // 排除 SPOT-*：商品实体（type='commodity'）本就不在 company 查询内，
            // 但库内有 9 行历史误标为 company 的 SPOT-* 行（名字为空）——
            // siteToEod 拒绝其映射，逐轮白记 failed 日志，此处在查询处挡掉。
            const tracked = nodeDb().prepare(`SELECT ref, ticker FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL AND ticker NOT LIKE 'SPOT-%'`).all()
              .map((r) => String(r.ticker))
              .filter((t) => !noCoverage.has(String(t).toUpperCase()))
            const r = await prefetchEodhdNewsCache(tracked)
            console.log(`[cron] eod news prefetch: ${r.fetched}/${r.tried} fetched (${r.skipped} skipped, ${r.failed} failed), +${r.newArticles} new articles, ${r.requests} requests${r.stoppedEarly ? ', stopped early' : ''}`)
            noteEodNewsPrefetchSuccess(state, Date.now())
          } catch (err) {
            console.log(`[cron] eod news prefetch failed (non-fatal): ${err.message}`)
            noteEodNewsPrefetchFailure(state, err, Date.now())
          }
        }
      }
      // ── CN 休市表过期哨兵（防静默）────────────────────
      // fail-open 的设计会让「表过期」无任何症状地持续一整年：CN 缺 2027 表 = 次年每个
      // 假日都白烧 ~10k calls（2026 缺中秋/国庆实测就是这个量级），且没有任何报错。
      // 判据 = 市场本地日 ≥12-15 且次年表缺失（cnHolidayTableStaleness）；12-15 起
      // 每天一行日志 + 一次告警（alerting 同类 15min 去重，实际每天最多一条），直到补表。
      try {
        const stale = cnHolidayTableStaleness(new Date(now))
        const day = marketLocalDay(new Date(now), 'Asia/Shanghai')
        if (stale && _cnHolidayWarnDay !== day) {
          _cnHolidayWarnDay = day
          console.log(`[cron] ${stale}`)
          void notifyOpsError('CN 休市表过期', new Error(stale))
        }
      } catch (err) {
        console.log(`[cron] cn holiday staleness check failed (non-fatal): ${err.message}`)
      }
      // ── 除权除息时间线注入 · 双时点轮巡（「分红日历加收盘后」）────────
      // 轮巡核心市场 tracked 个股的 EODHD /div/，除净日在 [-3d, +30d] 窗口内的分红以
      // 事件注入时间线（events + event_entities，origin='corporate-action'）——
      // 轻量旁路：直写表 + 缓存失效，不走 assembleState/persistState；幂等 = 事件 id
      // 由 ticker+除净日派生（INSERT OR IGNORE）。
      // 时点（改造）：原先「距上轮完成满 24h 开一轮」——起点随上轮完成时刻
      // 漂移，实测整轮落在北京 05:00-06:37（dividend-sync.json 时间戳 21:00-22:37 UTC），
      // 而 EODHD 对港股的除净行「除净当日/之后才发布」（实证 srv-div-0883.HK-
      // 除净日 09-10 的 05:58 那轮还没有、09-11 05:58 那轮才有）→ 当日的行永远慢一拍。
      // 改为**北京/香港时间（UTC+8）两个固定时点各一轮**（时点见 limits cron.
      // dividendSyncSlotHoursBj）：06:00 隔夜行开市前落库；**22:30** 让除净当日发布的
      // 行当日落库。⚠ 22:30 的依据与诚实边界（二次修正，取代原18:00）：
      //   · 原设 18:00 的理由是「HK 收盘 16:00 / A 收盘 15:00 之后 2~3h 发布延迟余量」
      //     ——**该假设已被实测推翻**：`state.meta.serverCron.lastEodCloseProbe` 近 12 个
      //     交易日「港股当日新 bar 出现即停」时刻为 **21:10–22:01 HKT**（10/12 在 21:10
      //     后）→ 18:00 那轮几乎每轮空转（白烧 ~544 calls/轮且抓不到之后上架的行）。
      //   · 22:30 对 18:00 是**弱支配**（18:00 能抓的 22:30 都能抓，反之不然），代价只是
      //     行晚 4.5h 落库——市场早已收盘，无用户价值损失。
      //   · **边界**：实测的是同厂商「港股日频 bar」的上架时刻，**不是 /div/ 端点本身**
      //     （同一上游推断，未直接测过）。故轮末留「首见分布」仪器（见 runDividendSync），
      //     部署后看两周新行落在几点即可定案。
      // 判据（幂等）、成本（整轮 ~544 calls × 2 轮/天 ≈ 1088 calls/天；每 tick 至多
      // DIVIDEND_SYNC_BATCH 只防 tick 阻塞 → 整轮 ~28-38 分钟）、限流实测（瞬时
      // ~132-242 rpm ≪ EODHD 1200 rpm）与日志格式见 runDividendSync / dividendRoundState。
      // 无 LLM 成本、不进 budgetGate——此后本段位于「非 LLM 每日维护」区，与
      // 行情预刷/收盘探测同级；此前它误置在 LLM 高峰早退的 else 分支内（高峰全停会连它
      // 一起停：两个时点本身都在低谷/边界外不触发，但**补跑**场景会——例如停机到次日
      // 09:00-12:00 高峰才恢复时，轮次会被整段跳过数小时；未来把某个时点调进高峰窗口
      // 也会静默失效）。挪出后「时点」与「LLM 高峰」两个概念解耦。
      // macro（「srv-div/srv-cal」）：除权除息时间线注入停（个股日历事实）。
      // full 模式保持原条件（该项原本不受 onlyKind 门控，是非 LLM 每日维护）。
      if (!isMacro()) {
        try {
          await runDividendSync({ now })
        } catch (err) {
          console.log(`[cron] dividend sync failed (non-fatal): ${err.message}`)
        }
      }

      // ── 留存闭环：到期提醒 / 周报 ─────────────────────
      // 产品缺口：预测到期没有通知，账本"到期回来看裁决"的循环不闭合。
      // 口径：每日本地 08:00 后首个 tick → 到期提醒；每周一本地 09:00 后首个 tick → 周报。
      // 边界：纯 DB 读 + **dry-run 邮件**（写 server/reminder-log.json，绝不发真实邮件），
      // 零 LLM、不进 budgetGate；不 await（fire-and-forget），单账号失败只记日志，不阻塞 tick。
      // 防重 = reminders.mjs 模块内日期标记（不写 state.meta，避免与 tick 尾部整库写回耦合）。
      if (!onlyKind) {
        void maybeRunReminders({ now }).catch((err) => console.log(`[cron] reminders failed (non-fatal): ${err.message}`))
        void maybeRunWeeklyDigest({ now }).catch((err) => console.log(`[cron] weekly digest failed (non-fatal): ${err.message}`))
      }

      // 未来日历注入（EODHD增量B件）：每日维护区（高峰照常，
      // 无 LLM 成本）——对核心市场 tracked 个股，未来 [0,+60d] 的已宣布日历事实
      // （财报日/除净日/拆股）以事件注入时间线（events + event_entities，
      // origin='calendar'——日历事实标记：不参与命中率裁决，与预测账本的
      // pred_type='calendar' 同款口径；裁决三态落地时按此 origin 过滤证据）。
      // 写入路径与分红注入（srv-div-*）同款：旁路直写 + invalidateStateCache，
      // 幂等 id srv-cal-{ticker}-{type}-{date}（INSERT OR IGNORE）。进度持久化
      // server/calendar-sync.json。调用量：earnings 逗号批量
      // 30 只/批 ≈ 7 批/24h + splits 全市场窗口 1 call/24h；dividends 端点实测
      // 不支持批量（逗号合查 total=0）→ 逐只轮巡，每只 5 天一轮（每天 ~43 只，
      // 日历事实提前 60 天窗口充足）。除净日只收 (+30d,+60d]：[-3d,+30d] 已由
      // srv-div-* 分红注入覆盖（含金额），避免同一事实双写。合计日均 ~60 calls。
      // macro（「srv-cal」）：财报表/拆股/除净日日程注入停（个股日历事实；
      // 宏观日历走上方 injectMacroCalendarEvents，保留）。
      if (!onlyKind && !isMacro() && usingNormalized() && EODHD_KEY) {
        const CAL_SYNC_BATCH = Math.max(1, Number(process.env.CAL_SYNC_BATCH ?? 25))
        const calSyncPath = process.env.BLUE_LINE_CALENDAR_SYNC_FILE ?? join(__dirname, 'calendar-sync.json')
        let calSync = null
        try {
          calSync = readJsonLedger(calSyncPath, { checked: {}, lastEarningsAt: null, lastSplitsAt: null, lastRoundAt: null })
        } catch (err) {
          console.log(`[cron] calendar sync 台账损坏，本轮跳过（非致命）：${err.message}`)
        }
        if (calSync) {
        const tNow = Date.now()
        const lo = new Date(tNow).toISOString().slice(0, 10)
        const hi = new Date(tNow + 60 * 86400000).toISOString().slice(0, 10)
        let calInserted = 0
        const ins = nodeDb().prepare(`INSERT OR IGNORE INTO events (id, date, title, summary, major, image_url, lat, lon, place, from_story_id, from_story_title, created_at, updated_at, enriched, keywords) VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?, 1, NULL)`)
        const link = nodeDb().prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'calendar')`)
        const putEvent = (ticker, name, type, date, title, summary) => {
          const eid = `srv-cal-${ticker}-${type}-${date}`
          const insRes = ins.run(eid, date, title, summary, stockStoryId(ticker), `${name}个股动态`, new Date().toISOString(), new Date().toISOString())
          if (insRes.changes > 0) ensureDataEventSource(nodeDb(), eid)
          if (link.run(eid, ticker).changes > 0) calInserted++
        }
        const tracked = nodeDb().prepare(`SELECT ref, ticker, name, name_zh FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`).all()
          .filter((r) => isCoreMarketTicker(r.ticker))
        const byTicker = new Map(tracked.map((r) => [r.ticker, r]))
        const nameOf = (r) => (r.name_zh || r.name || r.ticker).trim()
        const future = (d) => d >= lo && d <= hi
        // 1) 财报日：全量批量（30 只/批，1 轮/24h）
        if (!(calSync.lastEarningsAt && tNow - +new Date(calSync.lastEarningsAt) < 24 * 3600_000)) {
          calSync.lastEarningsAt = new Date(tNow).toISOString()
          try {
            const e = await fetchUpcomingEarningsBatch(tracked.map((r) => r.ticker), { from: lo, to: hi })
            if (e.ok) {
              for (const it of e.entries) {
                const ent = byTicker.get(it.ticker)
                if (!ent || !future(it.reportDate)) continue
                const name = nameOf(ent)
                putEvent(ent.ticker, name, 'earnings', it.reportDate,
                  `${name}财报日（预计 ${it.reportDate.slice(5)}）`,
                  `${name}（${ent.ticker}）已宣布财报公告日 ${it.reportDate}（来源 EODHD 财报日历）${it.estimate != null ? `，市场预估 EPS ${it.estimate}` : ''}。`)
              }
            }
          } catch (err) {
            console.log(`[cron] calendar sync earnings failed (non-fatal): ${err.message}`)
          }
        }
        // 2) 拆股：全市场窗口 1 call（1 轮/24h），按 tracked EODHD 代码集过滤
        if (!(calSync.lastSplitsAt && tNow - +new Date(calSync.lastSplitsAt) < 24 * 3600_000)) {
          calSync.lastSplitsAt = new Date(tNow).toISOString()
          try {
            const codeMap = new Map(tracked.map((r) => [siteToEod(r.ticker), r.ticker]).filter(([c]) => c))
            const s = await fetchSplitsWindow({ from: lo, to: hi }, codeMap)
            if (s.ok) {
              for (const it of s.items) {
                const ent = byTicker.get(it.ticker)
                if (!ent || !future(it.date)) continue
                const name = nameOf(ent)
                putEvent(it.ticker, name, 'split', it.date,
                  `${name}拆股 ${it.ratio}`,
                  `${name}（${it.ticker}）${it.date} 实施拆股，比例 ${it.ratio}（来源 EODHD 拆股日历）。`)
              }
            }
          } catch (err) {
            console.log(`[cron] calendar sync splits failed (non-fatal): ${err.message}`)
          }
        }
        // 3) 除净日：逐只轮巡（(+30d,+60d] 窗口避开 srv-div-* 的 [-3d,+30d]；
        //    每只 5 天一轮 ≈ 每天 ~43 只，日历事实提前 60 天窗口充足）
        const divLo = new Date(tNow + 31 * 86400000).toISOString().slice(0, 10)
        if (!calSync.lastRoundAt || tNow - +new Date(calSync.lastRoundAt) > 24 * 3600_000) {
          const checked = calSync.checked ?? {}
          const cutoff = new Date(tNow - 5 * 24 * 3600_000).toISOString()
          const pending = tracked.filter((r) => !checked[r.ticker] || checked[r.ticker] < cutoff).slice(0, CAL_SYNC_BATCH)
          for (const ent of pending) {
            try {
              const d = await fetchUpcomingDividends(ent.ticker, { from: divLo, to: hi })
              if (d.ok) {
                const name = nameOf(ent)
                for (const date of d.dates) {
                  putEvent(ent.ticker, name, 'dividend', date,
                    `${name}除净日 ${date.slice(5)}`,
                    `${name}（${ent.ticker}）${date} 除净（来源 EODHD 分红日历；金额待披露）。`)
                }
              }
            } catch (err) {
              console.log(`[cron] calendar sync dividends "${ent.ticker}" failed (non-fatal): ${err.message}`)
            }
            checked[ent.ticker] = new Date(tNow).toISOString()
          }
          if (pending.length === 0) calSync.lastRoundAt = new Date(tNow).toISOString()
          calSync.checked = checked
        }
        try { writeJsonLedgerAtomic(calSyncPath, calSync) } catch (err) { console.log(`[cron] calendar sync 进度写盘失败（非致命）：${err.message}`) }
        if (calInserted > 0) {
          invalidateStateCache()
          console.log(`[cron] calendar sync: +${calInserted} 未来日历事件注入时间线（日历事实，不参与命中率裁决）`)
        }
        }
      }
      // 盘中 live 快照（升级）：每 tick 检查，核心市场交易
      // 时段内每 intervalMinutes（默认 15）刷新 live 快照（source='eodhd-live'）。
      // 写 stock_market 旁路不置 changed（不触发整库 persist）；节流在
      // refreshEodLiveSnapshots 内部（进程内 _liveLastAt + 每 tick 封顶 maxPerTick）。
      // 节假日跳过（EODHD增量C件）：当日是该市场 holiday
      // 则跳过 live 拉取（省白拉）——节假日数据经 refreshEodLiveSnapshots 内部的
      // /exchange-details 7 天缓存（1 call/市场/天）；fetch 失败降级放行（按会话表
      // 原口径跑，宁可多拉不误停）。
      // macro：盘中 live 行情刷新停（「eodLive」）。
      if (!onlyKind && !isMacro() && LIMITS.marketSync.eodLive.enabled && EODHD_KEY) {
        try {
          if (!_liveRefreshing) {
            _liveRefreshing = true
            try {
              await refreshEodLiveSnapshots(new Date(now)) // 内部自带 fetched 日志
            } finally { _liveRefreshing = false }
          }
        } catch (err) {
          console.log(`[cron] eod live refresh failed (non-fatal): ${err.message}`)
        }
      }
      // 收盘探测：每 tick 检查，各市场收盘后每 30min
      // 探测当日新 bar（纯代码无 LLM，与 stock/commodity 预刷同级不受高峰暂停影响）。
      // 探测游标 lastEodCloseProbe 由 probeEodCloseBars 内部写入 state.meta 并随
      // 本 tick 持久化；当日 bar 全部落库后自然无候选、零调用。
      // macro：收盘探测（probeEodCloseBars）停—— 「probeDueMarkets」。
      if (!onlyKind && !isMacro() && LIMITS.marketSync.eodCloseProbe.enabled && EODHD_KEY) {
        try {
          const r = await probeEodCloseBars(state, new Date(now))
          if (r.probed) {
            changed = true
            console.log(`[cron] eod close probe [${r.markets ?? '?'}]: probed ${r.probed}, new bars ${r.found} (EODHD calls ${eodhdCallCount()} process-cumulative)`)
          }
        } catch (err) {
          console.log(`[cron] eod close probe failed (non-fatal): ${err.message}`)
        }
      }
      const lastEvidenceLinkAt = Number(state.meta.serverCron.lastEvidenceLinkRepairAt ?? 0)
      // macro：证据补链会**建实体 + 排回填（EODHD/datapro）**——与「新事件不再建/链实体」
      // 同一口径，整段跳过（full 恢复原行为）。
      if (!onlyKind && !isMacro() && SERVER_CRON_EVIDENCE_LINK_BATCH > 0 && now - lastEvidenceLinkAt >= 6 * 3600_000) {
        state.meta.serverCron.lastEvidenceLinkRepairAt = now
        changed = true
        shouldRepairEvidenceLinks = true
      }
    }
    state.meta.serverCron.lastRunAt = Date.now()
    state.meta.serverCron.lastReason = reason
    if (changed) {
      // 与外部整库写入（push_local_state / POST /api/state）竞态合并：
      // cron 拿着开始时的快照跑了几分钟，期间外部可能整库写入；直接整库写回会覆盖外部变更。
      // 若快照已过期，按专题粒度合并：cron 实际动过的专题以 cron 版为准，其余保留最新库里的版本。
      //
      // ★ （ROI 单）：同 checkpointCronState 的修法——`fresh` 只在
      // 「savedAt 已变」分支里被用到，未变时白付一次全量组装（实测 0.7~2.4s 同步冻结，
      // 每 tick 必付一次，是 backend-stall 诊断里 tick 尾那两行）。改为先读单行
      // savedAt（~0.002ms），只有真的变了才组装。分支选择与载荷**完全不变**（同一份
      // mergedStories/state），所以这里不是"优化语义"，只是"别白干"。
      // 另外在组装与写回之间让出一次事件循环：这两段原来首尾相接，
      // 合成一段 ≈ 1.9s 的连续冻结（读 0.7~2.4s + 写 1.1~1.5s），切开后上限=单段。
      await yieldToLoop()
      // yield 之后才检查 savedAt：等待窗口内的外部写也必须进入 touched 合并分支。
      persistCronStateFinal(state, touched, writeBaseline)
    }
    // 证据补链实际写库（放在 writeStateFile 之后）：纯代码、直连 nodeDb，只失效组装缓存。
    if (shouldRepairEvidenceLinks) {
      try {
        // 又一次写库，接着上面那段写回跑 ⇒ 再让出一次，别把两段写合并成一段冻结。
        await yieldToLoop()
        const r = repairEvidenceLinksCron(nodeDb(), SERVER_CRON_EVIDENCE_LINK_BATCH)
        if (r.added) invalidateStateCache()
        console.log(`[cron] evidence link repair: +${r.added} links over ${r.events} recent events`)
      } catch (err) {
        console.log(`[cron] evidence link repair failed (non-fatal): ${err.message}`)
      }
    }
    return { ran: true, changed, skipped }
  } catch (err) {
    runError = err
    if (progressForRun) progressForRun({ phase: 'result', error: String(err?.message ?? err).slice(0, 300) })
    throw err
  } finally {
    cronBusy = false
    // 心跳先停再收尾（顺序有意）：finishTask 之后本行已终态，续租只认 running 行本来
    // 也不会命中，但先停表能让「收尾失败 ⇒ 租约到期 ⇒ 下个 tick 回收」这条自愈链
    // 的计时从此刻开始，不被心跳意外延长。
    try { stopCronLease?.() } catch { /* 停表失败不影响收尾 */ }
    // finishTask 内部已做「遇锁退避重试 + 绝不抛」：旧实现在这里
    // 直接抛 'database is locked' ⇒ 僵尸 running 行 + 后续 tick 被静默挡回（事故本体）。
    // 致命异常必须留下 failed，不能被 finally 的 done/skipped 粉饰为成功。
    const terminalStatus = runError ? 'failed' : skipped.length ? 'skipped' : 'done'
    const terminalDetail = runError ? String(runError?.message ?? runError).slice(0, 300) : skipped.join(' · ')
    finishTask(started.task, terminalStatus, terminalDetail)
    if (progressForRun && onlyKind === 'stock') progressForRun({ phase: 'stock-done', processed: doneInBatch ?? 0 })
    drainPendingManualCron()
  }
}
function startServerCron() {
  if (!SERVER_CRON_ENABLED) {
    console.log('server cron: disabled (SERVER_CRON_ENABLED=0)')
    return
  }
  // ⚠ 无 LLM key **不再整停定时器**（runServerCron的 :640同批）：
  // 定时器照常起，LLM 段在 runServerCron 内按 llmAvailable 跳过——非 LLM 每日维护
  // （行情同步/收盘探测/涨跌裁决/分红轮巡/日历注入/哨兵）是可用性底线，无 key 也必须跑。
  // 此前本行 return = 没有 key 连 cron 都不启动（且不会自愈：后补 key 需重启进程）。
  if (!llmAvailable) {
    console.log('server cron: ⚠ no LLM key — LLM 段（sweep/预测/发现/裁决/分析/晨报/实体名/参数抽取）将跳过；非 LLM 每日维护照常（key 后补需重启进程）')
  }
  // runServerCron 的 catch 分支会 rethrow，未处理 rejection 在
  // Node 默认 --unhandled-rejections=throw 下直接杀死进程（持久化失败 → 当轮数据全丢）。
  // 定时器路径补 .catch + 告警（notifyOpsError 自带间隔去重），与 enqueueManualCron 对齐。
  setTimeout(() => runServerCron('startup').catch((err) => {
    console.error('[cron] startup tick failed', err)
    void notifyOpsError('cron startup tick failed', err)
  }), 60_000)
  setInterval(() => runServerCron('interval').catch((err) => {
    console.error('[cron] interval tick failed', err)
    void notifyOpsError('cron interval tick failed', err)
  }), SERVER_CRON_TICK_MS)
  console.log(`server cron: enabled (tick=${SERVER_CRON_TICK_MS}ms, discover=${SERVER_CRON_DISCOVER_MS}ms, maxSweeps=${SERVER_CRON_MAX_SWEEPS})`)
}
// 手动全量回填/批量预测已删除——runBulkBackfill/runBatchForecast
// 与写库 helper mergePersistStories 随 /api/admin/backfill-all|batch-forecast 端点一并删除；
// cron 自己的合并写回在 runServerCron 末尾（与这些旧函数同口径防覆盖）。
// 个股长尾回填走 cron 的 serverSweepStory 路径；多股批量化走 UI 逐只 /api/sweep。
// 90 天深回填能力由 /api/sweep 的 timespan（前端 timespanForStart 最长 3m）覆盖。

// 个股非预测判定放宽：taxonomy.isNonForecastable 的个股钝化把
// culture 根（games/music/media 是媒体/科技公司的**主营业务**）当消费内容封禁——
// 腾讯 7 条游戏/音乐业务事件（含「腾讯音乐 24 亿美元收购喜马拉雅」）触发 ≥2 条判据，
// 整只核心港股从批量预测/手动预测/冷启动全部剔除（实锤 batch-forecast 220 只漏掉
// 0700.HK，而 STLA/F/GM 等非核心美股照常被处理）。个股场景 culture 根不算封禁
// （sports/lifestyle/entertainment 与灾害叶子判据不变）：剥掉 culture 标签后重跑同源
// 判据。TODO 收敛：taxonomy.mjs 判据后续统一（已知悉，本簇文件域不含taxonomy.mjs）。
function isStockNonForecastable(story) {
  if (storyKindOf(story) !== 'stock') return isNonForecastable(story)
  if (!isNonForecastable(story)) return false
  const stripped = {
    ...story,
    events: (story.events ?? []).map((ev) => ({
      ...ev,
      tags: (ev.tags ?? []).filter((t) => String(t ?? '').split('.')[0] !== 'culture'),
    })),
  }
  return isNonForecastable(stripped)
}

// runBatchForecast（批量预测，原 /api/admin/batch-forecast 专用）
// 已随端点删除。cron 的预测批次（forecastBatch）走 forecastStoryEvents 路径不变；
// 多股批量预测走 UI 逐只 /api/story/forecast。
// ── 专题后续动向预测：根据已有动态让 LLM 推测未来事件（最多 5 个，可为空）────
// 预测复盘（accountability）：forecast.events 只放"未来/待验证"的推测；日期一过，
// cron 每天把到期条目交给 LLM 对照实际时间线评 命中/部分/未中，然后移入 forecast.graded
// 归档（永不删除，首页"预测复盘"与专题页命中率读它）。重新生成预测只替换 events，
// graded 归档完整保留——这是预测可信度可累积、可审计的关键。
function archiveExpiredPredictions(story, todayStr) {
  const f = story.forecast
  if (!f?.events) return
  // date_insensitive 不按 date 归档（留在 events 直到观察期裁决）；归档只看 date_sensitive。
  const isInsensitive = (e) => (e?.dateSensitivity ?? 'date_sensitive') === 'date_insensitive'
  // 日期精度（v14）：date 是精度窗口起点，窗口最后一天 < 今天才算过期——
  // day=当天、week=该周 7 天内、month=该日历月内（与 gradeStoryPredictions 的 forecastWindowEnd 同口径）。
  const windowEnd = (e) => forecastWindowEnd(e?.date, e?.datePrecision ?? 'day')
  const expired = f.events.filter((e) => !isInsensitive(e) && e.date && windowEnd(e) < todayStr)
  if (!expired.length) return
  const graded = Array.isArray(f.graded) ? [...f.graded] : []
  const seen = new Set(graded.map((g) => `${g.date}|${g.title}`))
  for (const e of expired) {
    const key = `${e.date}|${e.title}`
    if (!seen.has(key)) { graded.push(e); seen.add(key) }
  }
  // 归档封顶 20 条（防 JSON 无限膨胀），但未裁决的过期预测绝不丢弃——它们还欠着裁决，
  // forecast_events 表里是 pending，一旦被 slice 丢掉就成永久「待验证」孤儿，且再也轮不到
  // gradeStoryPredictions 裁决。已裁决的可安全封顶（表里已有 hit/miss，JSON 只作印章展示）。
  graded.sort((a, b) => String(b.verdict?.gradedAt ?? b.date).localeCompare(String(a.verdict?.gradedAt ?? a.date)))
  const pendingGraded = graded.filter((g) => !g.verdict)
  const decidedGraded = graded.filter((g) => g.verdict)
  // 未裁决全保留，已裁决补足到 20 条（若未裁决已超 20 则全部保留，等裁决后下轮再封顶）
  const kept = [...pendingGraded, ...decidedGraded.slice(0, Math.max(0, 20 - pendingGraded.length))]
  story.forecast = { ...f, events: f.events.filter((e) => isInsensitive(e) || !e.date || windowEnd(e) >= todayStr), graded: kept }
}
// 依据事件钳制（纯函数）：LLM 输出的 evidenceEventIds 白名单校验——
// 只保留生成时喂给模型的时间线事件 id（validIds = story.events 的 id 集合），
// 去重、上限 6。空数组合法（kept 为空 = 无明确依据，落库省略该字段）。校验失败的
// id 计 dropped 供调用方日志（防 LLM 编造 id 污染前端时间线过滤）。收口在
// setStoryForecast（预测落库单一收口，全路径同口径）；裁决路径不读此字段。
export function clampEvidenceIds(raw, validIds) {
  const kept = []
  const dropped = []
  if (Array.isArray(raw)) {
    const seen = new Set()
    for (const v of raw.slice(0, 24)) { // 输入扫描上限（模型不会给超长数组，防极端拖慢）
      const id = typeof v === 'string' && v ? v : ''
      if (!id || !validIds.has(id)) {
        if (id) dropped.push(id)
        continue
      }
      if (seen.has(id)) continue
      seen.add(id)
      kept.push(id)
      if (kept.length >= 6) break
    }
  }
  return { kept, dropped }
}
function setStoryForecast(story, result) {
  // result 兼容两种形态：事件数组（旧调用），或 { events }。
  const rawEvents = Array.isArray(result) ? result : (result?.events ?? [])
  const today = meterToday()
  archiveExpiredPredictions(story, today)
  const prev = story.forecast

  // ── 低置信预测闸门（治本·单一收口，预测核心升级）──────────────────────
  // 所有预测落库路径（cron piggyback / 手动 /api/story/forecast / 批量预测）都经过这里：
  // event confidence=low 丢弃。
  const events = rawEvents.filter((e) => e?.confidence !== 'low')
  const dropped = rawEvents.length - events.length
  if (dropped > 0) console.log(`[forecast] gated: dropped ${dropped} low-confidence predictions for "${story.title}"`)

  // ── 依据事件钳制（evidenceEventIds）────────────────────────────────
  // 每条预测落库前对其 evidenceEventIds 做白名单校验（只保留生成时喂给模型的时间线
  // 事件 id，即本 story.events 的 id 集合——所有生成路径传的都是同一个 story 对象）、
  // 去重、上限 6；空数组合法（落库省略该字段，语义同空数组：无明确依据，前端不做
  // 时间线过滤）。校验失败的 id 丢弃并计数日志。
  const validEvidenceIds = new Set((story.events ?? []).map((ev) => String(ev?.id ?? '')).filter(Boolean))
  let evidenceDroppedTotal = 0
  // ── 依据闸门（「有据才出预测」）────────────────────────
  // 时间线事件数 ≥3 时，预测必须带 ≥1 条有效依据，否则拒收（不落库、不落表）；
  // 时间线 <3 条（事件极稀）时允许空依据落库（前端弱化态「依据未记录」兜底）。
  const evidenceRequired = (story.events ?? []).length >= 3
  let rejectedForEvidence = 0
  const eventKept = []
  for (const e of events) {
    const { kept, dropped: evDropped } = clampEvidenceIds(e?.evidenceEventIds, validEvidenceIds)
    evidenceDroppedTotal += evDropped.length
    if (evidenceRequired && kept.length === 0) {
      rejectedForEvidence++
      continue // 无依据拒收
    }
    if (kept.length) e.evidenceEventIds = kept
    else delete e.evidenceEventIds
    eventKept.push(e)
  }
  events.length = 0
  events.push(...eventKept)
  if (evidenceDroppedTotal > 0) {
    console.log(`[forecast] evidence clamp "${story.title}": dropped ${evidenceDroppedTotal} invalid/unknown evidence event id(s)`)
  }
  if (rejectedForEvidence > 0) {
    console.log(`[forecast] evidence gate "${story.title}": rejected ${rejectedForEvidence} prediction(s) without evidence (timeline >= 3)`)
  }

  // ── 价值闸门（加法模型）──────────
  // 与置信闸门同一收口、AND 关系：先有价值（值不值得看）再有把握（准不准）。
  // 总价值 = 时间价值 + 内容价值；content=0 单独否决；总价值 < 阈值丢弃。
  // 生成时锁定：过门条目带 contentValue/valueTotal（随 JSON 落库 + 落表，审计口径）。
  // 价值闸门计算是纯函数（util.valueGateForecastEvents），所有落库路径同口径。
  const gate = valueGateForecastEvents(events, {
    today,
    threshold: LIMITS.forecast.valueThreshold,
    strict: LIMITS.forecast.valueTimeStrict,
    insensitiveTime: LIMITS.forecast.valueTimeInsensitive,
  })
  if (gate.dropped.length) {
    for (const d of gate.dropped) {
      const g = d.valueGate
      const reasonZh = g.reason === 'calendar' ? '日历事实无价值'
        : g.reason === 'content-zero' ? '内容价值 0'
        : g.reason === 'below-threshold:value3-unverified' ? '词典降档后总价值不足（value=3 无 ticker/数字锚 → 降 2）'
        : g.reason === 'value3-unverified' ? 'value=3 无外部锚已降档'
        : '算术拦截（总价值低于门槛）'
      console.log(`[forecast] value-gate: "${d.title}" dropped (time ${g.time}+content ${g.content}=${g.total} < ${LIMITS.forecast.valueThreshold}，${reasonZh})`)
    }
  }
  const valueKept = gate.kept
  const valueDropped = gate.dropped.length

  // 入库侧双保险（生成侧泄漏根治）：生成文本剥内部 id（prompt 侧负面约束
  // 之外的数据路径兜底——模型即便在 rationale/reviewNote/title 里回引 srv-*/ev-*，
  // JSON 与表都只存干净文本；valueKept 是 JSON 与表落库共用的同一对象，
  // 原位一次剥除双写都干净；title 剥除在 id 派生（storyId|event|date|title）之前，
  // 改口同题行 id 稳定）。evidenceEventIds 字段保留（内部字段，白名单已钳制）。
  for (const e of valueKept) {
    e.title = stripInternalIds(e.title)
    e.rationale = stripInternalIds(e.rationale)
  }

  if (valueKept.length === 0) {
    // 全部被闸掉（置信闸门 + 价值闸门，或模型一条都没给）→ 整体不落库：forecast 置 NULL
    // （= 无预测，与 reset-forecasts 同口径），不写空 events 数组。forecastGatedAt 是冷却标记
    // （24h 内 cron 冷启动不重试，防每 tick 重复烧 pro 模型）；pending 表行照常软删（与正常
    // 替换同口径），已过期待裁决的 date_sensitive 行不受影响、继续走复盘。
    story.forecast = null
    story.forecastGatedAt = new Date().toISOString()
    console.log(dropped + valueDropped > 0
      ? `[forecast] gated: all predictions dropped for "${story.title}" — forecast cleared (NULL)`
      : `[forecast] gated: no confident predictions for "${story.title}" — forecast cleared (NULL)`)
  } else {
    story.forecast = {
      at: new Date().toISOString(),
      events: valueKept,
      ...(prev?.graded?.length ? { graded: prev.graded } : {}),
    }
    delete story.forecastGatedAt
  }
  // 裁决层重建：同步落表（forecast_events），历史无上限、可 SQL 聚合命中率。
  // 双写策略：表是唯一真源；JSON 列仍写但只是缓存——
  // 读侧（assembleState/eventDetailFull）不再信任 JSON，双写分叉结构性消失。
  // 账本生成版本：本函数是**生成侧唯一落库点**（forecastStoryEvents
  // 的产物经此写表）——每个 upsert 都带当时的 LIMITS.forecast.generationVersion，
  // 使「口径缺陷只连坐对应版本行」（旧行 NULL=legacy，不回溯回填）。
  if (usingNormalized()) {
    try {
      const db = nodeDb()
      const storyId = story.id ?? `stock-${story.tickers?.[0] ?? ''}`
      // 活跃预测是全量替换（events 数组完全覆盖旧的未来预测）。先把该 story 旧的「未来待验证」
      // event 预测软删（superseded）再 upsert 新的——否则 LLM 重新生成时 title 措辞微调会换 id，
      // 旧行残留成永久 pending 孤儿。
      // 软删（v11 治本）：不再硬 DELETE，改成标记 superseded_at，留住「AI 改口」信号——旧预测的
      // title/date/rationale/date_sensitivity 原样归档，即使无 verdict 也记录「AI 曾这么预测过」。
      // 只软删活跃行（superseded_at IS NULL），不碰已 superseded 的历史改口记录。
      // 软删分叉（date_sensitivity 双轴）：
      //   date_sensitive：只软删「精度窗口尚未过期」的待验证行（窗口最后一天 >= today；
      //     day=date/week=date+6/month=当月末——date_precision 三支，与 forecastWindowEnd 同口径）。
      //     过期待验证在 graded 等裁决、已裁决历史不动。
      //   date_insensitive：无日期锚，本就该被新一批预测整体替换——软删全部 pending。
      // superseded_by：批量替换无 1:1 新 id 可关联，留 NULL（回溯改口靠 superseded_at 时间戳 + 原字段）。
      const supersedeAt = new Date().toISOString()
      db.prepare(`UPDATE forecast_events SET superseded_at=?, superseded_by=NULL WHERE story_id=? AND kind='event' AND pred_type='result' AND verdict IS NULL AND superseded_at IS NULL AND ((date_sensitivity='date_sensitive' AND ((date_precision='day' AND date >= ?) OR (date_precision='week' AND date >= date(?, '-6 days')) OR (date_precision='month' AND date >= date(?, 'start of month')))) OR date_sensitivity='date_insensitive')`).run(supersedeAt, storyId, today, today, today)
      for (const e of valueKept) {
        if (!e?.date || !e?.title) continue
        upsertForecastEvent(db, {
          id: sha1(`${storyId}|event|${e.date}|${e.title}`),
          storyId, kind: 'event', predType: e.predType ?? 'result',
          dateSensitivity: e.dateSensitivity ?? 'date_sensitive',
          datePrecision: e.datePrecision ?? 'day',
          date: String(e.date).slice(0, 10), title: e.title, rationale: e.rationale ?? null,
          resolutionSource: e.resolutionSource ?? null, falsification: e.falsification ?? null,
          confidence: e.confidence ?? null, probability: null, baselinePrice: null,
          evidenceEventIds: e.evidenceEventIds,
          tickers: e.tickers,
          contentValue: e.contentValue, valueTotal: e.valueTotal,
          generationVersion: LIMITS.forecast.generationVersion,
        })
      }
    } catch (err) {
      console.log(`[forecast-table] setStoryForecast 落表失败（非致命）：${err.message}`)
    }
  }
}
// 给单个专题的到期预测评分：命中/部分/未中 + 一句依据。一次 LLM 调用评完该专题全部待评条目。
// 裁决以 forecast_events 表为源（架构根治）：pending 从表查（含 JSON 无对应的孤儿预测），
// LLM 裁决后 UPDATE 表 verdict（真源，graded_by='llm'），JSON forecast.graded 仅回写作前端展示。
// 证据升级：裁决证据带 title+summary（摘要截 120 字符控 token），
// 条数上限 LIMITS.cron.gradeEvidenceMaxEvents（默认 60，环境变量可覆盖）。

// 裁决证据行：日期 + 标题 + 摘要节选（摘要截 120 字符，控 token；无摘要的存量行只有标题）。
function gradeEvidenceLines(events, maxEvents) {
  const summaryOf = (ev) => String(ev?.summary ?? '').trim()
  // 每行行首方括号是行序号 [i]（生成侧泄漏根治：不再暴露内部事件 id——
  // 旧设计「LLM note 引用实际动态 id + verdict_note 白名单校验保锚点」随 prompt 负面
  // 约束与写入侧 stripInternalIds 一并停用，note 指代实际动态只用日期+标题）。
  // 日历事实隔离：origin='calendar' 的注入事件（srv-cal-*，已宣布的
  // 财报日/拆股日/除净日）是前瞻性日历事实、不是「实际发生」的动态——混入裁决证据线会
  // 让 Tier 1 LLM 把「宣布了日期」误读成「事件已发生」成伪依据（裁决三态落地时承诺的
  // 「按 origin 过滤证据」在此兑现）。srv-div-*（corporate-action）保留：分红除净日
  // srv-macro-*（FOMC/CPI/OPEC日历事实）同款过滤：日历注入
  // 不是「实际发生」的动态，混入裁决证据线会让 LLM 把「到了日程日」误读成「事件兑现」。
  // 生成侧不受影响：模型仍可在 evidenceEventIds 引用日历事实作为预测依据（已宣布
  // 日期是真事实），裁决侧不信时间线日历事件、只信权威源（V1 走 EODHD calendar 直查）。
  return [...(events ?? [])]
    .filter((ev) => !String(ev?.id ?? '').startsWith('srv-cal-'))
    .filter((ev) => !String(ev?.id ?? '').startsWith('srv-macro-'))
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .slice(0, Math.max(1, Number(maxEvents) || 60))
    .map((ev, i) => {
      const summary = summaryOf(ev).slice(0, 120)
      return `- [${i}] ${String(ev.date).slice(0, 10)} ${ev.title}${summary ? `｜${summary}` : ''}`
    })
    .join('\n')
}
// 实体共享事件组：同公司多 ticker（A/H 对、多市场页）是同一家公司的
// 多棵视图树，事件常只挂其中一页（实锤：江西铜业「上半年净利润 86.32 亿元 +106.77%」
// 只挂 0358.HK 的 event_entities，600362.SS 页没有）。裁决证据只读本 story 时间线会把
// 「实际已发生」判成 miss。分组依据按优先级：canonical_ref（显式同组）→ 共享别名
// （aliases JSON，如 0358.HK 与 600362.SS 共享 "JIANGXI COPPER"）→ 归一化公司名
// （英/中去公司后缀）。仅 exact 归一匹配（不做子串/模糊），防误并。返回含自身的
// entity ref 列表；查不到实体时返回 [ticker]（调用方退化为原逻辑）。
// export 供离线单测 / 试跑样本预筛直测（同 dedupeManagementStatements 惯例）。
export function entityGroupTickers(db, ticker) {
  const t = String(ticker ?? '').trim()
  if (!t) return []
  const rows = db.prepare(`SELECT ref, canonical_ref, name, name_zh, aliases FROM entities WHERE type='company'`).all()
  const self = rows.find((r) => r.ref === t)
  if (!self) return [t]
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '')
  const strip = (s) => norm(s).replace(/(股份|集团|控股|有限公司|公司|co|ltd|limited|inc|corp|corporation|holdings|holding|plc|group)$/i, '')
  const parseAliases = (a) => {
    try { return (JSON.parse(a ?? '[]') ?? []).filter((x) => typeof x === 'string') } catch { return [] }
  }
  const keysOf = (r) => new Set([
    norm(r.name), norm(r.name_zh), strip(r.name), strip(r.name_zh),
    ...parseAliases(r.aliases).flatMap((x) => [norm(x), strip(x)]),
  ].filter(Boolean))
  const selfKeys = keysOf(self)
  const group = new Set([t])
  for (const r of rows) {
    if (r.ref === t) continue
    if (r.canonical_ref && (r.canonical_ref === self.ref || r.canonical_ref === self.canonical_ref)) { group.add(r.ref); continue }
    if (self.canonical_ref && r.ref === self.canonical_ref) { group.add(r.ref); continue }
    for (const k of keysOf(r)) {
      if (selfKeys.has(k)) { group.add(r.ref); break }
    }
  }
  return [...group]
}
// ── 预测 prompt 注入块：第三方分析师框架吸收 A1/A2/（默认全关）──

// （噪声带宽自检）/ （跨市场代理注入）/ （α-β 分离表达）；实验设计
// （变量/对照/指标/写死的采纳判据）见

// 三个 builder 都是纯函数（输入=算好的数据，输出=字符串）：flag 关时调用方传空串，
// 预测 prompt 逐字节不变（离线断言 scripts/test-forecast-injection-flags.mjs）。
const PROXY_MAX_PEERS = 3                // 同组外部标的注入上限（防组内长名单膨胀 prompt）

/** 日线/现货序列的近期趋势（纯函数，export 供离线单测）。
 *  priceKey 指定取值字段（商品 spot-daily 用 'price'）；缺省走个股口径 adjustedClose||close。
 *  返回 null = 有效 bar 不足 2 根；d5/d20 = 最近 bar 相对 5/20 根之前的涨跌幅（%）。 */
export function trendOfBars(bars, { short = 5, long = 20, priceKey = null } = {}) {
  const val = (b) => {
    const v = priceKey ? Number(b?.[priceKey]) : Number(b?.adjustedClose ?? b?.close)
    return Number.isFinite(v) && v > 0 ? v : null
  }
  const valid = (Array.isArray(bars) ? bars : [])
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), v: val(b) }))
    .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && x.v != null)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (valid.length < 2) return null
  const last = valid.at(-1)
  const back = (k) => (valid.length > k ? valid[valid.length - 1 - k].v : null)
  const pct = (v) => (v == null || v <= 0 ? null : ((last.v - v) / v) * 100)
  return { last: last.v, lastDate: last.date, n: valid.length, d5: pct(back(short)), d20: pct(back(long)) }
}

/** 中位数（null 安全；空数组 → null）。 */
function medianOf(list) {
  const xs = (Array.isArray(list) ? list : []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!xs.length) return null
  const mid = Math.floor(xs.length / 2)
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2
}

/** 同组外部标的近期表现的数据装配（A2）：复用裁决侧 entityGroupTickers 的同一分组
 *  （canonical_ref → 共享别名 → 归一化公司名，与 gradeStoryPredictions 证据合并同源，
 *  不重复实现），读 stock_market history 旁路表——零新增网络调用、零 LLM 成本。
 *  只返回「组内其他上市实体」且窗口内有行情的行；无则空数组（调用方静默降级）。
 *  export 供离线单测 / 试跑样本预筛直测（同 dedupeManagementStatements 惯例）。 */
export function proxyPeerRows(db, ticker) {
  const self = String(ticker ?? '').trim()
  if (!self) return []
  const peers = entityGroupTickers(db, self).filter((r) => r && r !== self).slice(0, PROXY_MAX_PEERS)
  if (!peers.length) return []
  const nameOf = new Map(
    db.prepare(`SELECT ref, name, name_zh FROM entities WHERE type='company'`).all()
      .map((r) => [r.ref, String(r.name_zh || r.name || '')]),
  )
  const rows = []
  for (const ref of peers) {
    let bars = null
    try { bars = readMarket(db, ref, 'history', 7 * 24 * 3600_000)?.bars ?? null } catch { bars = null }
    const valid = (bars ?? [])
      .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(String(b?.date ?? '')) && Number.isFinite(Number(b?.close)) && Number(b.close) > 0)
      .slice()
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    if (valid.length < 2) continue
    const last = lastCompletedBar(valid, ref) ?? valid.at(-1)
    const idx = valid.findIndex((b) => b.date === last.date)
    if (idx < 1) continue
    const closeAt = (i) => Number(valid[i].adjustedClose ?? valid[i].close)
    const chg = (n) => {
      const j = idx - n
      const base = j >= 0 ? closeAt(j) : NaN
      return Number.isFinite(base) && base > 0 ? (closeAt(idx) - base) / base : null
    }
    rows.push({ ref, name: nameOf.get(ref) ?? '', date: last.date, close: closeAt(idx), d2: chg(2), d5: chg(5), d20: chg(20) })
  }
  return rows
}

/** 同组外部标的注入块（A2，03:62 吸收：SMMT 两日 +20.6% 未回吐 vs 康方回吐 → 判为港股 β
 *  而非数据否定）。只给事实 + 一句「背离时说明可能解释」，不引导结论（不写「若背离则看空/
 *  看多」这类方向暗示）；与其它注入块同款纪律：不构成事件、不得作为依据事件。 */
export function buildProxyPrompt(rows) {
  const list = (rows ?? []).slice(0, PROXY_MAX_PEERS)
  if (!list.length) return ''
  const pct = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`)
  const lines = list.map((r) => `- ${r.ref}${r.name ? ` ${r.name}` : ''}：最近收盘 ${r.close}（${r.date}），2日 ${pct(r.d2)}、5日 ${pct(r.d5)}、20日 ${pct(r.d20)}`)
  return `同组外部标的近期表现（同一公司在其他上市地/关联上市实体的行情，仅作对照参考，不构成事件、不得作为依据事件）：\n${lines.join('\n')}\n若其近期走势与本公司显著背离，请在 rationale 中说明差异的可能解释（β/流动性/基本面）。\n`
}

/** α/β 分离表达行（A3，03:106 吸收：「宏观事件作为独立 β 因子叠加，不混进 α」）。
 * 只要求表达分离，不引入宏观情景概率引擎（成本不可控，见吸收清单判定）。 */
export function buildAlphaSplitPrompt() {
  return `- 【α/β 分离】rationale 须把「个股自身驱动（α）」与「市场/宏观驱动（β）」分开表述：点明哪些因素是本公司/本行业特有、哪些是大盘/宏观/板块共同的；不得把市场 β 当作个股 α 来表述。没有可识别的市场/宏观因素时写「无明显市场 β 因素」。\n`
}

// ── 预测 prompt 注入块：信息密度注入（三开关默认关）────
// 依据（summary 长度不是瓶颈；真缺口 = 已抽到的结构化数字没进 prompt）：
// 三个 builder 均为纯函数：flag 关时调用方传空串/不调用，预测 prompt 逐字节不变

const QUANT_LINE_MAX = 4 // 每行注入的量化锚上限（超出截断 + 省略号）

/** 主时间线单行的密度后缀（+）：`｜原句：…` / `｜锚：…，…`。
 *  两 flag 全关 → 返回 ''（逐字节零变化）。空数据不追加（该行保持原样）。 */
export function buildInputDensitySuffix(ev) {
  const wantQuote = LIMITS.forecast.sourceQuote
  const wantQuant = LIMITS.forecast.quantInject
  if (!wantQuote && !wantQuant) return ''
  let out = ''
  if (wantQuote) {
    const q = clampSourceQuote(ev?.sourceQuote)
    if (q) out += `｜原句：${q}`
  }
  if (wantQuant) {
    const qs = normalizeQuantities(ev?.quantities)
    if (qs) {
      const shown = qs.slice(0, QUANT_LINE_MAX).map(formatQuantityAnchor).filter(Boolean)
      if (shown.length) out += `｜锚：${shown.join('，')}${qs.length > QUANT_LINE_MAX ? '…' : ''}`
    }
  }
  return out
}

const TIMELINE_RECENT_N = 3 // 「最近 3 条」档的分界（主时间线按日期倒序，idx < 3）

/** is_primary 事件集合：该专题在 story_events 里 is_primary=1 的事件 id 集。
 *  单次索引查询（IN 列表无关）；读失败返回 null（该档不命中，其余两档照常）。 */
export function primaryEventIdsForStory(db, storyId) {
  if (!storyId) return null
  try {
    return new Set(
      db.prepare(`SELECT event_id FROM story_events WHERE story_id = ? AND is_primary = 1`).all(storyId)
        .map((r) => r.event_id),
    )
  } catch {
    return null
  }
}

/** 事件分级预算（子配置，CEO批「预算分级」）：返回该事件叙述段
 *  （summary）的字符预算。等级优先级：is_primary（该专题拥有的事件）> 最近 3 条 > 其余。
 *  primaryIds 由调用方一次性查出（story_events.is_primary=1，零 N+1）；个股页无
 *  story_events 行 → 该档恒不命中（边界见 limits.mjs 注记）。 */
export function timelineTierBudgetOf(ev, idx, primaryIds = null) {
  const f = LIMITS.forecast
  if (primaryIds && primaryIds.has?.(ev?.id)) return f.tierBudgetPrimary
  if (Number(idx) < TIMELINE_RECENT_N) return f.tierBudgetRecent
  return f.tierBudgetRest
}

/** 主时间线单行（统一收口，含三种注入）。off 形态（三个 flag 全关）
 *  `- [id] date 标题：summary.slice(0,160)` —— 与改动前逐字节一致。
 *  · ①/② 开（tierBudget 关）：行尾追加 `｜原句：…` / `｜锚：…`（纯追加，不改前段）。
 *  · ④ 开：叙述预算改按等级 800/400/160，且**锚/引句全量前置**——
 *    `- [id] date｜原句：…｜锚：…｜标题：summary.slice(0,预算)`（锚/引句永不截断，
 *    与预算无关；tierBudget 关时保持旧顺序以维持「on = off + 连续插入」的可证性）。
 * · dayTag（事件日行情锚，FORECAST_EVENTDAY_GUARD=1才非空）：紧贴事件日期
 *    （`- [id] date（事件日收盘 +9.61%） 标题：…`）——涨跌必须与日期相邻，模型
 *    引用时不会把它错挂到别的日期上。默认 '' → 逐字节等于改动前。 */
export function buildTimelineLine(ev, idx, primaryIds = null, dayTag = '') {
  const id = String(ev?.id ?? '')
  const date = String(ev?.date ?? '').slice(0, 10)
  const title = String(ev?.title ?? '')
  const summary = String(ev?.summary ?? '').replace(/\s+/g, ' ')
  const suffix = buildInputDensitySuffix(ev)
  const tag = typeof dayTag === 'string' ? dayTag : ''
  if (!LIMITS.forecast.tierBudget) {
    return `- [${id}] ${date}${tag} ${title}：${summary.slice(0, 160)}${suffix}`
  }
  const budget = timelineTierBudgetOf(ev, idx, primaryIds)
  return `- [${id}] ${date}${tag}${suffix}｜${title}：${summary.slice(0, budget)}`
}

/** 【原始财务锚】注入块：company_fundamentals TTM 汇总 + company_factors
 *  原始比率 + 行业名。只渲染 payload 里实际存在的字段（缺 → 该行省略，绝不补零/编造）；
 *  三个来源全空 → 返回 ''（静默降级）。数据不构成事件，块尾带同款纪律句。
 *  export 供离线单测直调（同 factorsPrompt 惯例）。 */
export function buildFundamentalsInjectPrompt({ fund = null, factors = null, industry = null, asof = null } = {}) {
  const fin = fund?.financial ?? null
  const val = fund?.valuation ?? null
  const cur = fin?.currency ?? val?.currency ?? ''
  const money = (v) => (v == null ? null : `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}${cur ? ` ${cur}` : ''}`)
  const lines = []
  if (fin) {
    const cells = [
      ['营收(TTM)', money(fin.totalRevenue)],
      ['EBITDA', money(fin.ebitda)],
      ['自由现金流', money(fin.freeCashflow)],
    ].filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`)
    if (cells.length) lines.push(`- TTM：${cells.join('，')}`)
  }
  if (val) {
    const cells = [
      ['市值', val.marketCap == null ? null : `${(Number(val.marketCap) / 1e8).toFixed(0)} 亿${cur ? ` ${cur}` : ''}`],
      ['PE', val.trailingPE == null ? null : Number(val.trailingPE).toFixed(1)],
      ['PB', val.priceToBook == null ? null : Number(val.priceToBook).toFixed(2)],
    ].filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`)
    if (cells.length) lines.push(`- 估值：${cells.join('，')}`)
  }
  const lastYear = Array.isArray(fund?.incomeHistory) ? fund.incomeHistory.filter((y) => y && (y.revenue != null || y.netIncome != null)).at(-1) : null
  if (lastYear) {
    const cells = [
      ['营收', money(lastYear.revenue)],
      ['净利', money(lastYear.netIncome)],
    ].filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`)
    if (cells.length) lines.push(`- 最近财年（${lastYear.year ?? '年份未标'}）：${cells.join('，')}`)
  }
  // factors 原始比率（只取 financialHealth.raw 的 ≤3 个键；构建侧缺失则退回 fundamentals
  // 同名字段——两者同源，口径以 build-company-factors 的打分为准）。
  const raw = factors?.general?.financialHealth?.raw ?? null
  const ratioSrc = raw && Object.values(raw).some((v) => v != null) ? raw : (fin ?? {})
  const ratios = [
    ['负债权益比', ratioSrc.debtToEquity],
    ['流动比率', ratioSrc.currentRatio],
    ['速动比率', ratioSrc.quickRatio],
  ].filter(([, v]) => Number.isFinite(Number(v)) && v != null).slice(0, 3)
  if (ratios.length || industry) {
    const parts = ratios.map(([k, v]) => `${k} ${Number(v).toFixed(3)}`)
    lines.push(`- 财务比率：${parts.length ? parts.join(' / ') : '—'}${industry ? `；行业：${industry}` : ''}`)
  }
  if (!lines.length) return ''
  const dateTag = String(asof ?? fund?.fetchedAt ?? '').slice(0, 10)
  return `\n【原始财务锚】公司公开财务数据缓存${dateTag ? `（截至 ${dateTag}）` : ''}，仅供基本盘判断；数据不构成事件，严禁据此虚构动态。\n${lines.join('\n')}\n`
}
// 观察期裁决 prompt（date_insensitive）：判断"最终会不会发生"而非"是否按日期发生"。
// 参考日期只作最早可能发生日、不参与到期判定；hit=观察期内实际动态明确发生了该事件

// partial=核心进展已发生但未完全达成；miss=观察期结束仍未发生且无实质进展
// （必须有负证据）；unverifiable=无任何正负证据（三态裁决 + 权威事实源）。
function gradePromptInsensitive({ title, list, actual, count }) {
  return (
    `专题：${title}\n\n待评预测（均为"日期不敏感"，参考日期只作最早可能发生日，不参与到期判定；行内「权威证据/源覆盖」为程序化权威源核验结果，优先采信）：\n${list}\n\n该专题观察期内的自家语料实际后续动态（新→旧，每条格式为「日期 标题｜摘要」；仅供参考，不得作为负证据的唯一依据）：\n${actual || '（此后无任何新动态）'}\n\n` +
    `逐条判定预测是否兑现（四选一）：\n- hit：观察期内权威证据或实际动态明确发生了该事件（早于/晚于参考日期都算命中，不因日期差惩罚）。权威源证实优先，note 点名权威证据；仅自家语料证实时 note 结尾标 [源:语料]。\n- partial：事件的核心进展已发生，但未完全达成预测的具体结果（如预测"起诉 300 人"，实际"已拘留 300 人但尚未起诉"）\n- miss：观察期结束仍未发生且无实质进展——必须有负证据（权威源有覆盖但观察期内缺席 / 权威源明确反证 / 语料明确反证）；「语料没提及」不构成负证据。\n- unverifiable：观察期结束，所有已查权威源均无覆盖或查询失败、自家语料也无任何正负证据。note 固定格式：无法证实（已查：{源清单与结果}；自家语料无证据）。终端状态，不重试。\n` +
    `note 用一句中文说明，结尾标注证据等级 [源:权威] 或 [源:语料]（unverifiable 用固定格式，末尾可标 [源:无]）。严禁在 note 中引用内部事件 id/编号（srv-/ev- 前缀，如 [ev-xxx]——系统内部标识，不得写入用户可见文本）；指代实际动态只用日期+标题，例如「…（实际动态：8 月 30 日《标题》）」，绝不编造 id。\n` +
    `输出 JSON：{"verdicts":[{"i":0,"status":"hit|partial|miss|unverifiable","note":"..."}]}，覆盖全部 ${count} 条。`
  )
}
// ── Tier-1 裁决档位─────────────────────────────────────────
// 空旋钮 = 不传 override（与历史行为逐字节一致：model 落到 DEEPSEEK_MODEL flash 档）。
// 设了才生效。三处 Tier-1 裁决调用点与 partial 复评共用本 helper（判官口径单一收口）。
function tier1GradeOpts() {
  const opts = {}
  if (LIMITS.forecast.tier1Model) opts.model = LIMITS.forecast.tier1Model
  if (LIMITS.forecast.tier1ReasoningEffort) opts.reasoningEffort = LIMITS.forecast.tier1ReasoningEffort
  return opts
}
// partial 复评 prompt（默认关，FORECAST_REVIEW_PARTIAL=1才触发）：
// 对初判 partial 的行做一次严格重判，把模糊档收敛为终态。三态只给 hit/partial/miss——
// 不提供 unverifiable 出口（partial 已表示「有实质进展但未完全达成」，退回「无证据」是
// 降信息量；解析到 unverifiable/非法值一律维持原判，不写库）。判据与主裁决同源：
// hit 需完全达成（权威证据优先）；miss 必须有负证据；拿不准维持 partial。
function gradeRecheckPrompt({ title, list, actual, count }) {
  return (
    `专题：${title}\n\n待复评预测（此前初判为 partial = 核心进展已发生但未完全达成；行内「权威证据/源覆盖」为程序化权威源核验结果，优先采信）：\n${list}\n\n该专题的自家语料实际后续动态（新→旧，每条格式为「日期 标题｜摘要」；仅供参考，不得作为负证据的唯一依据）：\n${actual || '（此后无任何新动态）'}\n\n` +
    `逐条重新严格判定（三选一，不给 unverifiable——拿不准就维持 partial）：\n` +
    `- hit：权威证据或实际动态已明确、完整地达成预测的具体结果（含结果已全部兑现、或权威源证实事件在窗口内发生）。权威源证实优先，note 点名权威证据并注明实际日期；仅自家语料证实时 note 结尾标 [源:语料]。\n` +
    `- partial：确有实质进展，但预测的具体结果仍未完全达成——维持初判，note 写清「已达成到哪一步、还差哪一步」。\n` +
    `- miss：窗口已过且无实质进展——必须有负证据（权威源有覆盖但窗口内缺席 / 权威源明确反证 / 语料明确反证）；「语料没提及」不构成负证据。仅措辞相近、不构成实质进展的，才可判 miss。\n` +
    `note 用一句中文说明，结尾标注证据等级 [源:权威] 或 [源:语料]。严禁在 note 中引用内部事件 id/编号（srv-/ev- 前缀，如 [ev-xxx]——系统内部标识，不得写入用户可见文本）；指代实际动态只用日期+标题，例如「…（实际动态：8 月 30 日《标题》）」，绝不编造 id。\n` +
    `输出 JSON：{"verdicts":[{"i":0,"status":"hit|partial|miss","note":"..."}]}，覆盖全部 ${count} 条。`
  )
}
/**
 * 把「到期超过 N 天仍无裁决」的事件预测显式归档为 unverifiable。
 * 目的：不让过期条目永久挂「待验证」——账本必须能结账，而不是靠读者猜。
 * 范围：macro 下所有可见 topic（跳过 8 个下线 IDX / 个股）；full 模式不调用。
 * 口径：date_sensitive 用精度窗口尾；date_insensitive 用 created_at + 观察期；两者
 *      都再宽限 N 天（默认 7）仍无裁决才归档。注记写明「到期超过 N 天未裁决」，不冒充
 *      “查无证据”——是否无证据由裁决环节判断。
 */
export function backfillStaleEventPredictions(db, { today = meterToday(), days = 7 } = {}) {
  if (!isMacro()) return 0
  const cutoff = new Date(+new Date(`${today}T00:00:00Z`) - days * 86400_000).toISOString().slice(0, 10)
  const rows = db.prepare(`
    SELECT f.id, f.story_id, f.date, f.date_precision, f.date_sensitivity, f.created_at, s.kind
    FROM forecast_events f JOIN stories s ON s.id = f.story_id
    WHERE f.kind='event' AND f.pred_type='result' AND f.verdict IS NULL AND f.superseded_at IS NULL
      AND s.kind='topic'
  `).all()
  const stale = []
  for (const r of rows) {
    if (isHiddenStoryId(r.story_id)) continue
    const due = r.date_sensitivity === 'date_insensitive'
      ? (() => {
          const d = String(r.created_at ?? '').slice(0, 10)
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null
          return new Date(+new Date(`${d}T00:00:00Z`) + LIMITS.cron.forecastInsensitiveObserveDays * 86400_000).toISOString().slice(0, 10)
        })()
      : (/^\d{4}-\d{2}-\d{2}/.test(String(r.date ?? '')) ? forecastWindowEnd(r.date, r.date_precision ?? 'day') : null)
    if (due && due < cutoff) stale.push(r.id)
  }
  if (!stale.length) return 0
  const nowIso = new Date().toISOString()
  const note = `到期超过 ${days} 天仍未裁决，按无法证实归档（P0-2 backfill）`
  const up = db.prepare(`UPDATE forecast_events SET verdict='unverifiable', verdict_at=?, verdict_note=?, graded_by='backfill' WHERE id=? AND verdict IS NULL`)
  let n = 0
  for (const id of stale) n += Number(up.run(nowIso, note, id).changes ?? 0)
  if (n) {
    console.log(`[backfill] stale event predictions → unverifiable: ${n}`)
    invalidateStateCache()
  }
  return n
}

export async function gradeStoryPredictions(story, { _llmJSON } = {}) {
  // _llmJSON 仅为测试注入缝（生产调用不传，行为不变）——与 forecastStoryEvents /
  // reviewForecastEvents 同款；离线测试用它验证复评写回，不触真实 LLM。
  const gradeLLM = _llmJSON ?? llmJSON
  const today = meterToday()
  archiveExpiredPredictions(story, today)
  if (!usingNormalized()) {
    // 未迁移旧库回退：裁决走 JSON forecast.graded（原逻辑，无表）。
    const pending = (story.forecast?.graded ?? []).filter((g) => !g.verdict)
    if (!pending.length) return 0
    const actual = gradeEvidenceLines(story.events, LIMITS.cron.gradeEvidenceMaxEvents)
    const list = pending.map((p, i) => `${i}. [预计 ${p.date}] ${p.title}${p.rationale ? `（依据：${p.rationale}）` : ''}`).join('\n')
    const out = await gradeLLM(GRADE_SYS, gradePrompt({ title: story.title, list, actual, count: pending.length }), undefined, tier1GradeOpts())
    const verdicts = Array.isArray(out?.verdicts) ? out.verdicts : []
    const byIndex = new Map()
    for (const v of verdicts) {
      const i = Number(v?.i)
      if (!Number.isInteger(i) || i < 0 || i >= pending.length) continue
      if (!['hit', 'partial', 'miss', 'unverifiable'].includes(v?.status)) continue
      // 裁决 note：先剥内部 id、后可见截断（顺序不可换——先截会把 id 截成残片绕过剥除）；
      // preservePrefix 保住「[翻案 …]」等读侧判据前缀（见 util.clampVisibleText 注释）。
      byIndex.set(i, { status: v.status, note: clampVisibleText(stripInternalIds(v?.note), 120, { preservePrefix: VERDICT_NOTE_PREFIX_RE }), gradedAt: new Date().toISOString() })
    }
    let n = 0
    const graded = (story.forecast.graded ?? []).map((g) => {
      const idx = pending.indexOf(g)
      const verdict = idx >= 0 ? byIndex.get(idx) : null
      if (verdict) { n++; return { ...g, verdict } }
      return g
    })
    story.forecast = { ...story.forecast, graded }
    return n
  }
  const db = nodeDb()
  const storyId = story.id ?? `stock-${story.tickers?.[0] ?? ''}`
  // 裁决分叉：date_sensitive 用硬日期（按 date_precision 精度窗口最后一天 < today——
  // day=当天/week=该周 7 天内/month=该日历月内）；date_insensitive 用观察期
  // （created_at 距今 > N 天）。两组一并查回，再按各自语义分 prompt 裁决。
  const observeCutoff = new Date(Date.now() - LIMITS.cron.forecastInsensitiveObserveDays * 24 * 3600_000).toISOString()
  const rows = db.prepare(`
    SELECT id, date, date_precision, date_sensitivity, title, rationale, confidence, created_at, tickers FROM forecast_events
    WHERE story_id=? AND kind='event' AND pred_type='result' AND verdict IS NULL AND superseded_at IS NULL AND (
      (date_sensitivity='date_sensitive' AND date <= ?)
      OR (date_sensitivity='date_insensitive' AND created_at < ?)
    )
    ORDER BY date ASC`).all(storyId, today, observeCutoff)
  // 精度窗口到期过滤（SQL 只能做粗筛 date<=today，窗口尾判定在 JS 与 forecastWindowEnd 同源）：
  // 窗口最后一天 < 今天才真正到期——week/month 窗口未走完的行本轮不评，留待下个 tick。
  const due = rows.filter((r) =>
    r.date_sensitivity !== 'date_insensitive'
      ? forecastWindowEnd(r.date, r.date_precision) < today
      : true)
  if (!due.length) return 0
  // 裁决证据源：扩展到实体共享事件——同公司多 ticker（A/H 对、
  // 多市场页）的事件并集。事件只挂其中一页时（江西铜业中报只挂 0358.HK），只看本 story
  // 时间线的 grader 会把「实际已发生」判成 miss。story.events 与同组其他 ticker 的
  // event_entities 事件按 id 去重合并，新→旧取最近 N 条（gradeEvidenceLines 内部再排序）。
  let evidenceEvents = story.events ?? []
  if (storyKindOf(story) === 'stock' && story.tickers?.[0]) {
    try {
      const group = entityGroupTickers(db, story.tickers[0])
      if (group.length > 1) {
        const extra = db.prepare(`
          SELECT e.id, e.date, e.title, e.summary FROM events e
          JOIN event_entities ee ON ee.event_id = e.id
          WHERE ee.entity_ref IN (${group.map(() => '?').join(',')})
          ORDER BY e.date DESC LIMIT ?`).all(...group, LIMITS.cron.gradeEvidenceMaxEvents)
        const seen = new Set((story.events ?? []).map((ev) => String(ev?.id ?? '')).filter(Boolean))
        const merged = [...(story.events ?? [])]
        for (const ev of extra) {
          if (!ev?.id || seen.has(String(ev.id))) continue
          seen.add(String(ev.id))
          merged.push({ id: ev.id, date: ev.date, title: ev.title, summary: ev.summary })
        }
        evidenceEvents = merged
      }
    } catch (err) {
      console.log(`[forecast] grade 共享事件查询失败（回退本 story 时间线）：${err.message}`)
    }
  }
  const actual = gradeEvidenceLines(evidenceEvents, LIMITS.cron.gradeEvidenceMaxEvents)
  const byId = new Map()
  // 裁决 note 剥除（生成侧泄漏根治·入库双保险）：「（实际动态:[ev-xxx]）」
  // 式引用不再保留——prompt 侧已改负面约束（prompts.mjs gradePrompt），这里的
  // 白名单保锚点旧设计与生成侧指令一并停用（新文本不再带内部 id，存量由渲染层遮罩）。
  // 与前端 src/modules/present/lib/cleanText.tsx splitSrvText 同口径（srv-/ev- 前缀，含配对包裹符）。
  // 顺序：先剥内部 id（同上）、后可见截断；preservePrefix 保住读侧判据前缀（翻案/复评）。
  const sanitizeVerdictNote = (raw) => clampVisibleText(stripInternalIds(raw), 120, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
  // ── Tier 0 程序化验证（三态裁决 + 权威事实源）──
  // 权威源核验先行：确定性 hit/partial/miss 由代码裁决（graded_by='code'）直接落表，
  // 跳过 LLM；未 settled 的行把「权威证据行 + 源覆盖状态」注入 Tier 1 prompt，
  // 自家语料降为参考。skip 行（如行情 bar 数据未到位）本轮不交 LLM、留 pending 下轮。
  // no-coverage/源失败 → 代码绝不判 miss（没有证据 ≠ 未发生），只能 LLM 判 unverifiable。
  const verifierByRow = new Map()
  const skipIds = new Set()
  let vSettled = 0
  let vSkip = 0
  const vFamilies = {}
  const vCoverage = { calendar: { absent: 0, none: 0 }, market: { absent: 0, none: 0 } }
  try {
    for (const r of due) {
      const res = await verifyRow(r, { db, story, today })
      verifierByRow.set(r.id, res)
      vFamilies[res.family] = (vFamilies[res.family] ?? 0) + 1
      if (res.settled) {
        byId.set(r.id, { status: res.status, note: res.note, gradedAt: new Date().toISOString(), by: 'code' })
        vSettled++
      } else if (res.skip) {
        skipIds.add(r.id)
        vSkip++
      }
      for (const [name, v] of Object.entries(res.coverage ?? {})) {
        if (name === 'calendar' || name === 'market' || name === 'commodity') {
          if (v.status === 'no-coverage' || v.status === 'failed' || v.status === 'no-anchor') vCoverage[`${name === 'commodity' ? 'market' : name}`].none++
        }
      }
    }
    if (vSettled || vSkip) {
      console.log(`[forecast] verifier-stats story="${story.title}" due:${due.length} settled:${vSettled} skip:${vSkip} families:{${Object.entries(vFamilies).map(([k, n]) => `${k}:${n}`).join(',')}} coverage:{calendar:{none:${vCoverage.calendar.none}},market:{none:${vCoverage.market.none}}}`)
    }
  } catch (err) {
    console.log(`[forecast] verifier 执行失败（非致命，全量交 LLM）：${err.message}`)
  }
  // Tier 0 已 settled 行先落表（graded_by='code'，真源）
  try {
    const updCode = db.prepare(`UPDATE forecast_events SET verdict=?, verdict_at=?, verdict_note=?, graded_by='code', updated_at=? WHERE id=?`)
    for (const r of due) {
      const verdict = byId.get(r.id)
      if (verdict?.by !== 'code') continue
      updCode.run(verdict.status, verdict.gradedAt, verdict.note != null ? stripInternalIds(verdict.note) : null, new Date().toISOString(), r.id)
    }
  } catch (err) {
    console.log(`[forecast-table] verifier 落表失败（非致命）：${err.message}`)
  }
  // 剩余行才进 LLM 裁决（Tier 1）：skip 行（数据未到位）不交，留 pending 下轮重试。
  const llmDue = due.filter((r) => !byId.has(r.id) && !skipIds.has(r.id))
  // 分叉裁决：date_sensitive 用 gradePrompt（精度窗口语义），date_insensitive 用
  // gradePromptInsensitive（观察期语义），避免两种语义混进同一 prompt 被 LLM 误判。
  const sensitive = llmDue.filter((r) => r.date_sensitivity !== 'date_insensitive')
  const insensitive = llmDue.filter((r) => r.date_sensitivity === 'date_insensitive')
  // 标签带日期精度（day=当天/week=当周/month=当月），与 gradePrompt 的窗口判定口径一致。
  const precisionZh = { day: '当天', week: '当周', month: '当月' }
  const labelOf = (r) => r.date_sensitivity === 'date_insensitive' ? `[持续观察/预期最早 ${r.date}]` : `[预计 ${r.date}（${precisionZh[r.date_precision] ?? '当天'}）]`
  // Tier 0 未 settled 行的查源结果 → 行内证据（权威证据行 + 源覆盖状态；查源只做一次，Tier 0/1 共享）。
  const evidenceLineOf = (r) => {
    const block = evidenceBlock(verifierByRow.get(r.id))
    return block.length ? `\n${block.map((l) => `    ${l}`).join('\n')}` : ''
  }
  const parseVerdicts = (list, out) => {
    const verdicts = Array.isArray(out?.verdicts) ? out.verdicts : []
    const m = new Map()
    for (const v of verdicts) {
      const i = Number(v?.i)
      if (!Number.isInteger(i) || i < 0 || i >= list.length) continue
      if (!['hit', 'partial', 'miss', 'unverifiable'].includes(v?.status)) continue
      m.set(list[i].id, { status: v.status, note: sanitizeVerdictNote(v?.note), gradedAt: new Date().toISOString(), by: 'llm' })
    }
    return m
  }
  let llmResolved = 0
  if (sensitive.length) {
    const list = sensitive.map((p, i) => `${i}. ${labelOf(p)} ${p.title}${p.rationale ? `（依据：${p.rationale}）` : ''}${evidenceLineOf(p)}`).join('\n')
    const out = await gradeLLM(GRADE_SYS, gradePrompt({ title: story.title, list, actual, count: sensitive.length }), undefined, tier1GradeOpts())
    const parsed = parseVerdicts(sensitive, out)
    llmResolved += parsed.size
    for (const [id, v] of parsed) byId.set(id, v)
  }
  if (insensitive.length) {
    const list = insensitive.map((p, i) => `${i}. ${labelOf(p)} ${p.title}${p.rationale ? `（依据：${p.rationale}）` : ''}${evidenceLineOf(p)}`).join('\n')
    const out = await gradeLLM(GRADE_SYS, gradePromptInsensitive({ title: story.title, list, actual, count: insensitive.length }), undefined, tier1GradeOpts())
    const parsed = parseVerdicts(insensitive, out)
    llmResolved += parsed.size
    for (const [id, v] of parsed) byId.set(id, v)
  }
  let n = 0
  // 1) 表 verdict 落库（真源，按主键 id 精确定位，避免 date+title 撞车误判）
  try {
    const update = db.prepare(`UPDATE forecast_events SET verdict=?, verdict_at=?, verdict_note=?, graded_by=?, updated_at=? WHERE id=?`)
    for (const r of due) {
      const verdict = byId.get(r.id)
      if (!verdict) continue
      update.run(verdict.status, verdict.gradedAt, verdict.note != null ? stripInternalIds(verdict.note) : null, verdict.by ?? 'llm', new Date().toISOString(), r.id)
      n++
    }
  } catch (err) {
    console.log(`[forecast-table] gradeStoryPredictions 落表失败（非致命）：${err.message}`)
  }
  // ── partial 自动复评（默认关FORECAST_REVIEW_PARTIAL=1）────────────
  // 范围：本轮【新判为 partial 的 LLM 裁决行】——hit/miss 既有裁决一律不碰；Tier-0 代码
  // 裁决（by='code'）也不碰（确定性优先，verifiers.mjs 的 no-coverage 不判 miss 同精神：
  // 程序化权威源结论不该被 LLM 意见翻案）。每行只复评一次（只在本轮新判 partial 时触发，
  // 不扫历史库，无重复成本）。一次 LLM 调用评完本 story 全部待复评行（与主裁决同批模式），
  // 档位走 tier1GradeOpts()（与 Tier-1 同档；只开本项不设 FORECAST_TIER1_MODEL 等于用
  // flash 重判——运行时打日志提醒）。三态只认 hit/partial/miss：解析到 unverifiable/非法值
  // 一律维持原判不写库（partial 退回「无证据」是降信息量）。复评结果写 forecast_events：
  // verdict 覆盖 + graded_by='llm-recheck'（origin 区分，无需新列）+ verdict_note 前缀
  // 「[复评 partial→X]」（原判恒为 partial，无信息损失）；仍判 partial 也落库=终态标记。
  // 失败非致命：catch 后维持原判，不阻断裁决主流程。
  if (LIMITS.forecast.reviewPartial) {
    try {
      const recheckRows = due.filter((r) => byId.get(r.id)?.status === 'partial' && byId.get(r.id)?.by !== 'code')
      if (recheckRows.length) {
        if (!LIMITS.forecast.tier1Model) {
          console.log('[forecast-recheck] FORECAST_REVIEW_PARTIAL=1 但 FORECAST_TIER1_MODEL 未设——复评沿用默认 flash 档，收益存疑（见 limits.mjs 注释）')
        }
        const rList = recheckRows.map((p, i) => `${i}. ${labelOf(p)} ${p.title}${p.rationale ? `（依据：${p.rationale}）` : ''}${evidenceLineOf(p)}`).join('\n')
        const out = await gradeLLM(GRADE_SYS, gradeRecheckPrompt({ title: story.title, list: rList, actual, count: recheckRows.length }), undefined, tier1GradeOpts())
        const parsed = parseVerdicts(recheckRows, out)
        const changed = []
        for (const r of recheckRows) {
          const v = parsed.get(r.id)
          if (!v || !['hit', 'partial', 'miss'].includes(v.status)) continue // 非法/unverifiable → 维持原判
          // 复评前缀「[复评 partial→X]」是读侧判据（与翻案徽标同族）——preservePrefix 保其
          // 整段完整，只截其后正文（本前缀由代码拼装，占位后仍留足正文额度）。
          const note = clampVisibleText(`[复评 partial→${v.status}] ${v.note ?? ''}`, 120, { preservePrefix: VERDICT_NOTE_PREFIX_RE })
          byId.set(r.id, { status: v.status, note, gradedAt: new Date().toISOString(), by: 'llm-recheck' })
          changed.push(`${String(r.id).slice(0, 8)}:partial→${v.status}`)
        }
        if (changed.length) {
          const updRecheck = db.prepare(`UPDATE forecast_events SET verdict=?, verdict_at=?, verdict_note=?, graded_by='llm-recheck', updated_at=? WHERE id=?`)
          for (const r of recheckRows) {
            const v = byId.get(r.id)
            if (v?.by !== 'llm-recheck') continue
            updRecheck.run(v.status, v.gradedAt, v.note, new Date().toISOString(), r.id)
          }
          console.log(`[forecast-recheck] "${story.title}" 复评 ${changed.length}/${recheckRows.length}：${changed.join(', ')}`)
        } else {
          console.log(`[forecast-recheck] "${story.title}" ${recheckRows.length} 条 partial 复评后维持原判`)
        }
      }
    } catch (err) {
      console.log(`[forecast-recheck] 复评失败（非致命，维持原判）：${err.message}`)
    }
  }
  // 裁决统计打桩（价值门的门制定反馈）：按 date_precision × verdict 分组
  // 打日志，价值门分桶校准（n≥30 生效）直接消费这个日志/聚合。
  // ins 桶 = date_insensitive 观察期裁决行（生成时 date_precision 恒为 day，单独记账
  // 避免污染 day 桶的时间价值校准信号）。
  // u 桶（三态裁决）：unverifiable（无法证实，不进分母）单独记账，
  // 供 observability 领域 4 观察「伪 0」修复后 unverifiable 占比。
  if (n > 0) {
    const stats = { day: { h: 0, p: 0, m: 0, u: 0 }, week: { h: 0, p: 0, m: 0, u: 0 }, month: { h: 0, p: 0, m: 0, u: 0 }, ins: { h: 0, p: 0, m: 0, u: 0 } }
    for (const r of due) {
      const verdict = byId.get(r.id)
      if (!verdict) continue
      const key = r.date_sensitivity === 'date_insensitive' ? 'ins' : (['day', 'week', 'month'].includes(r.date_precision) ? r.date_precision : 'day')
      const b = stats[key]
      if (verdict.status === 'hit') b.h++
      else if (verdict.status === 'partial') b.p++
      else if (verdict.status === 'miss') b.m++
      else b.u++
    }
    const fmt = (b) => `h:${b.h},p:${b.p},m:${b.m}${b.u ? `,u:${b.u}` : ''}`
    const ins = stats.ins
    const insTotal = ins.h + ins.p + ins.m + ins.u
    console.log(`[forecast] graded-stats day:{${fmt(stats.day)}} week:{${fmt(stats.week)}} month:{${fmt(stats.month)}}${insTotal > 0 ? ` ins:{${fmt(ins)}}` : ''}`)
  }
  // LLM 裁决失败诊断：LLM 批次有 pending 但 0 条评上，说明 LLM 返回了空/非法 verdicts
  // （合法 JSON 但 verdicts 缺失或空数组——llmJSON 不会抛错，此前完全静默：每 tick 重试
  // 同一批、白烧预算却零进展、零告警）。这里记日志 + 走告警通道（notifyOpsError 自带去重）。
  // Tier 0 已解决全部行的场景（llmDue=0）不触发本诊断。
  if (llmDue.length > 0 && llmResolved === 0) {
    const warn = `预测复盘裁决失败（空裁决）："${story.title}" ${llmDue.length} 条待评预测 0 条命中 verdict（疑似 LLM 输出空 verdicts）`
    console.log(`[cron] ${warn}`)
    void notifyOpsError('预测复盘裁决失败（空裁决）', new Error(warn), { storyId, title: story.title, pending: llmDue.length })
  } else if (n > 0 && n < due.length - skipIds.size) {
    console.log(`[cron] grade "${story.title}": 部分裁决 ${n}/${due.length}（${due.length - n} 条未命中 verdict，下轮重试${skipIds.size ? `；${skipIds.size} 条数据未到位本轮跳过` : ''}）`)
  }
  // 2) 回写 JSON forecast.graded（仅缓存—— 后读侧组装不再信任JSON，命中率真源是表）。
  //    直接以账本表重建 graded（与读侧组装 forecastForStory 同口径、含全部字段），
  //    表有 JSON 无的孤儿条目自然补进。重建失败回退旧逐条合并逻辑（非致命）。
  if (n) {
    let rebuilt = null
    try {
      rebuilt = forecastForStory(db, storyId)?.graded ?? null
    } catch (err) {
      console.log(`[forecast-table] gradeStoryPredictions 读表重建 graded 失败（回退逐条合并）：${err.message}`)
    }
    if (rebuilt) {
      story.forecast = { ...story.forecast, graded: rebuilt }
    } else {
      const existing = Array.isArray(story.forecast?.graded) ? story.forecast.graded : []
      const keyed = new Map(existing.map((g) => [`${String(g.date ?? '').slice(0, 10)}|${g.title}`, g]))
      for (const r of due) {
        const verdict = byId.get(r.id)
        if (!verdict) continue
        const key = `${String(r.date ?? '').slice(0, 10)}|${r.title}`
        const entry = keyed.get(key) ?? {
          date: String(r.date ?? '').slice(0, 10),
          title: r.title,
          ...(r.rationale ? { rationale: r.rationale } : {}),
          // 非 day 精度带回 datePrecision，前端复盘展示口径与裁决窗口一致
          ...(r.date_precision && r.date_precision !== 'day' ? { datePrecision: r.date_precision } : {}),
        }
        // by 是裁决内部标记（code/llm 落表用），不进 JSON 镜像（前端 verdict 形状 status/note/gradedAt）
        const { by: _by, ...mirrorVerdict } = verdict
        entry.verdict = mirrorVerdict
        keyed.set(key, entry)
      }
      const graded = [...keyed.values()].sort((a, b) =>
        String(b.verdict?.gradedAt ?? b.date).localeCompare(String(a.verdict?.gradedAt ?? a.date)))
      story.forecast = { ...story.forecast, graded }
    }
  }
  return n
}
// ── 商品专题预测价格锚（试跑缺陷修复）──────────────────────────
// 商品专题（id=commodity-SPOT-*）的预测 prompt 没有个股的「行情快照」块，模型会
// 抓着事件流里的旧价格数字外推——试跑实锤「LME 铜突破 12000」而 World Bank 月频
// 现价 13,543（已实现、零信息量，未来只会拉出 trivial hit）。与个股 marketBlock
// 同款只读旁路：读 commodity_market（history-monthly World Bank 月频 + nf_ 期货
// /ccmn 现货 quote），绝不写 story.events（防签名→回传循环）。
// quote 映射与前端 src/data/commodityLinks.ts 的 COMMODITY_REF_BY_QUOTE_SYMBOL /
// COMMODITY_REF_BY_SPOT_NAME 同口径（只列 cron 实际落库的品种）。
const COMMODITY_ANCHOR_QUOTE_BY_REF = {
  'SPOT-JM': { symbol: 'nf_JM0', label: '焦煤期货' },
  'SPOT-JT': { symbol: 'nf_J0', label: '焦炭期货' },
  'SPOT-IO': { symbol: 'nf_I0', label: '铁矿石期货' },
  'SPOT-RB': { symbol: 'nf_RB0', label: '螺纹钢期货' },
  'SPOT-LI': { symbol: 'nf_LC0', label: '碳酸锂期货' },
  'SPOT-SI': { symbol: 'nf_SI0', label: '工业硅期货' },
  'SPOT-ZN': { symbol: 'nf_ZN0', label: '沪锌期货' },
}
// quotes.mjs CCMN_SPOT_REF_BY_LABEL 同口径（全扩后）：每个 ref 的
// 首位是该 ref 的现货代表 label（铜/锑/锂/稀土），其余为备选展示项。
// 三大品种（新源接入）：JM/IO/OIL 锚名称对齐新源口径（Mysteel 低硫主焦煤 /
// 生意社铁矿石(澳) / FRED WTI 现货），不在 ccmn spot 列表里——commodityPriceAnchorBlock
// 对 ccmn 未命中项回退读该 ref 的 spot-daily 最新 bar。
const COMMODITY_ANCHOR_SPOT_NAMES = {
  'SPOT-CU': ['1#铜'],
  // SPOT-LI 严格只取电池级碳酸锂——金属锂（~100 万元/吨）是
  // 特种小金属，与碳酸锂（电池主材，~15 万元/吨）量级差 7 倍，混线造成锯齿图
  // 且无区分语义。金属锂要独立展示需另建商品实体（未做）。
  'SPOT-LI': ['电池级碳酸锂'],
  'SPOT-REE': ['氧化钕', '氧化镝', '金属镨'],
  'SPOT-SB': ['1#锑', '三氧化二锑'],
  'SPOT-JM': ['低硫主焦煤'],
  'SPOT-IO': ['铁矿石(澳)'],
  'SPOT-OIL': ['WTI 现货'],
  // 货映射全扩（档 1-4）
  // ccmn 六品种（锌/白银/黄金/钯金/工业硅/铟）+ 档 2-4 新源（NG/PT/生意社组/期货锚）。
  // ccmn 命中即取；非 ccmn 源自动回落读该 ref spot-daily 最新 bar（下方 3) 分支）。
  'SPOT-ZN': ['1#锌', '0#锌'],
  'SPOT-AG': ['1#白银'],
  'SPOT-AU': ['黄金'],
  'SPOT-PD': ['钯金'],
  'SPOT-SI': ['553#硅', '441#硅'],
  'SPOT-IN': ['铟'],
  'SPOT-NG': ['Henry Hub 现货'],
  'SPOT-PT': ['LBMA 铂金'],
  'SPOT-JT': ['焦炭(市场价)'],
  'SPOT-RB': ['螺纹钢(市场价)'],
  'SPOT-CORN': ['玉米(市场价)'],
  'SPOT-SOY': ['大豆(市场价)'],
  'SPOT-SUGAR': ['白糖(市场价)'],
  'SPOT-COTTON': ['棉花(市场价)'],
  'SPOT-COFFEE': ['咖啡(阿拉比卡期货)'],
  'SPOT-WH': ['小麦(CBOT 期货)'],
  // 动力煤：生意社基准价（ccmn 无煤源，回落读 spot-daily 分支；同 quotes.mjs 口径）
  'SPOT-THERMAL': ['动力煤(市场价)'],
  // 既有有源但缺锚的补齐（AL/W/GA/GE 现货早有源，预测价格锚此前漏配）
  'SPOT-AL': ['A00铝'],
  'SPOT-W': ['钨粉'],
  'SPOT-GA': ['镓'],
  'SPOT-GE': ['锗'],
}
/**
 * 商品专题预测 prompt 价格锚：读 commodity_market 旁路缓存，返回一行
 * 「当前参考价：铜 ≈ $13,543/t（World Bank月度）」或 ''（无任何可用行情）。
 * label：商品中文名（取专题标题第一段，如「铜：供给扰动…」→ 铜）。
 * 顺序：World Bank 月频主锚（带单位/日期）→ nf_ 期货 quote → ccmn 现货（日更）；
 * 全部有则同行分号并列，模型自取最新。
 */
function commodityPriceAnchorBlock(db, ref, label) {
  if (!db || !ref) return ''
  const fmt = (v) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })
  const read = (symbol, kind) => {
    try {
      const row = db.prepare(`SELECT payload, fetched_at FROM commodity_market WHERE symbol = ? AND kind = ?`).get(symbol, kind)
      if (!row) return null
      return { doc: JSON.parse(row.payload), fetchedAt: Number(row.fetched_at) }
    } catch { return null }
  }
  const parts = []
  // 1) World Bank 月频：主序列最新非空 bar（主锚，带单位与日期）
  try {
    const got = read(ref, 'history-monthly')
    const series = (got?.doc?.series ?? []).find((s) => s.name === COMMODITY_PRIMARY_SERIES[ref]) ?? (got?.doc?.series ?? [])[0]
    const last = (series?.bars ?? []).filter((b) => b?.date && Number.isFinite(Number(b?.value))).at(-1)
    if (last) {
      const unit = String(series.unit ?? '')
        .replace(/[()$]/g, '')
        .replace('/mt', '/t') // ($/mt) → /t（中文惯用「美元/吨」，$ 前缀统一由下方拼装）
      parts.push(`${label} ≈ $${fmt(last.value)}${unit}（World Bank 月度，${String(last.date).slice(0, 7)}）`)
    }
  } catch { /* 月频缺失不阻塞（锂/稀土/锑等无 Pink Sheet 序列） */ }
  // 2) nf_ 期货 quote（新浪主力连续，cron 每日收盘后落库）
  const q = COMMODITY_ANCHOR_QUOTE_BY_REF[ref]
  if (q) {
    const got = read(q.symbol, 'quote')
    const price = Number(got?.doc?.price)
    if (got && Number.isFinite(price) && price > 0) {
      const day = new Date(got.fetchedAt).toISOString().slice(0, 10)
      parts.push(`${got.doc.name || q.label} ${fmt(price)}（${day}）`)
    }
  }
  // 3) 现货（ccmn 长江有色，日更）；三大新源（Mysteel 焦煤/生意社铁矿/
  // FRED 原油）不在 ccmn 列表——ccmn 未命中时回退读该 ref 的 spot-daily 最新 bar。
  const spotNames = COMMODITY_ANCHOR_SPOT_NAMES[ref]
  if (spotNames?.length) {
    const got = read('ccmn', 'spot')
    const hit = (got?.doc ?? []).find((i) => spotNames.includes(i?.name) || spotNames.includes(i?.label))
    if (hit && Number.isFinite(Number(hit.price))) {
      parts.push(`${hit.label ?? hit.name} ${fmt(hit.price)} ${hit.unit ?? ''}（${String(hit.date ?? '').slice(0, 10)}）`)
    } else {
      const sd = read(ref, 'spot-daily')
      const last = (sd?.bars ?? []).filter((b) => b?.date && Number.isFinite(Number(b?.price))).at(-1)
      if (last) parts.push(`${spotNames[0]} ${fmt(last.price)}（现货 · ${String(last.date).slice(0, 10)}）`)
    }
  }
  return parts.length ? `当前参考价：${parts.join('；')}。\n` : ''
}
// ── 价格预测基期收盘 bar 选择（预测基线统一为「最近已完成收盘」）──
// 生成侧 baselinePrice/baselineDate 统一读日频 bar（不再读 snapshot——盘中 eodhd-live
// 盘中午跑时抓到）。「已完成」判定：当日 bar 只有在该市场当日**已收盘**后才算完成
// （EODHD /eod 与 Yahoo 日线盘中都可能带进行中的当日蜡烛——含午休窗口，Yahoo 午休
// 也在更新；核心市场（CN/HK/AX）history 写路径本身收盘门控，美股 batch 刷可在美盘
// 时段跑、无门控，故需收盘判定）。收盘时间复用 limits.marketSync.eodCloseProbe.closeTimes；
// 基线回写）。
const FORECAST_BASELINE_CLOSES = {
  CN: { iana: LIMITS.marketSync.eodCloseProbe.closeTimes.CN.iana, closeMin: LIMITS.marketSync.eodCloseProbe.closeTimes.CN.closeHour * 60 + LIMITS.marketSync.eodCloseProbe.closeTimes.CN.closeMinute },
  HK: { iana: LIMITS.marketSync.eodCloseProbe.closeTimes.HK.iana, closeMin: LIMITS.marketSync.eodCloseProbe.closeTimes.HK.closeHour * 60 + LIMITS.marketSync.eodCloseProbe.closeTimes.HK.closeMinute },
  AX: { iana: LIMITS.marketSync.eodCloseProbe.closeTimes.AX.iana, closeMin: LIMITS.marketSync.eodCloseProbe.closeTimes.AX.closeHour * 60 + LIMITS.marketSync.eodCloseProbe.closeTimes.AX.closeMinute },
  US: { iana: 'America/New_York', closeMin: 16 * 60 }, // 16:00 ET（DST 自动）
}
// 指数 symbol → 市场收盘键（000001.SS/000300.SS 后缀命中 CN；^IXIC/DX-Y.NYB 走 US）
const INDEX_SYMBOL_MARKET = { '^HSI': 'HK', '000001.SS': 'CN', '000300.SS': 'CN', '^IXIC': 'US', 'DX-Y.NYB': 'US' }
function baselineCloseFor(ref) {
  const sfx = marketSuffixOfTicker(ref)
  if (sfx) return FORECAST_BASELINE_CLOSES[LIVE_MARKET_BY_SUFFIX[sfx]] ?? null
  const m = INDEX_SYMBOL_MARKET[String(ref ?? '').toUpperCase()]
  if (m) return FORECAST_BASELINE_CLOSES[m] ?? null
  return /^[A-Z][A-Z0-9.-]*$/.test(String(ref ?? '').toUpperCase()) ? FORECAST_BASELINE_CLOSES.US : null // bare 美股（AAPL 等）
}
/** 单根 bar 合法性（日期 + 正收盘价）：基期选择与裁决收盘守卫共用同一判据。 */
const validBarOf = (b) => /^\d{4}-\d{2}-\d{2}$/.test(String(b?.date ?? ''))
  && Number.isFinite(Number(b?.close)) && Number(b.close) > 0

/** 「t 时刻该市场是否已过本地日 day 的收盘时刻」——纯时间比较，不做时区偏移算术：
 *   t 的市场本地日 > day → 必然已过；< day → 尚未到；= day → 本地分钟 ≥ closeMin。
 *   收盘时刻表 = limits.marketSync.eodCloseProbe.closeTimes（美股静态 16:00 ET，DST 自动）。
 *   与 market-cache.isMarketClosedOn 同精神（那侧按市场键，此处按 ref→close 配置）。 */
function marketClosedBy(close, day, t) {
  const localDay = marketLocalDay(t, close.iana)
  if (localDay > day) return true
  if (localDay < day) return false
  return marketLocalMinutes(t, close.iana) >= close.closeMin
}

/** 最后一根 bar 是否为「尚未收盘的当日 bar」（进行中）。判据与 lastCompletedBar 逐字同源
 *  （同一 closeTimes 表、同一 marketLocal* 口径）。未识别市场（baselineCloseFor → null）
 *  → false（保守放行，调用方如实标注，不得据此断言收盘）。 */
function lastBarInProgress(bars, ref, now = new Date()) {
  const valid = (bars ?? []).filter(validBarOf)
  if (!valid.length) return false
  const close = baselineCloseFor(ref)
  if (!close) return false
  return !marketClosedBy(close, valid.at(-1).date, now)
}

/** 最后一根「已完成」日频 bar：当日 bar 在该市场当日收盘前视为进行中，跳过取上一根。
 *  全序列无完成 bar 返回 null（保守：基线宁可缺失走裁决兜底，不拿盘中价充数）。 */
function lastCompletedBar(bars, ref, now = new Date()) {
  const valid = (bars ?? []).filter(validBarOf)
  if (!valid.length) return null
  if (lastBarInProgress(valid, ref, now)) return valid.at(-2) ?? null // 当日尚未收盘：最后一根进行中，上一根必然已完成
  return valid.at(-1)
}

/** 指数裁决 bars 的收盘守卫：**未完成收盘的 bar 不得作为到期 bar**。
 *
 *  缺陷：指数 bars 是裁决现场从上游拉的（Yahoo chart 5y / EODHD 指数
 *  bar 数（after[horizon-1]），于是 6 条 5 日档在北京 10:30 / 12:07（港股/A股盘中）被裁，
 * note 却写「（收盘）」——断言一个不存在的收盘价 = 账本假陈述。个股读
 *  stock_market 的日频 bar（核心市场收盘门控），天然无此问题；本守卫只护指数路径。
 *
 *  判据（两条合取，缺一不可）：
 *   ① bar 日期须是「该市场已收盘」的日（marketClosedBy，时钟口径）；
 *   ② **取数时刻 fetchedAt 也须已过该 bar 的收盘时刻**——6h 进程缓存会让 10:30 取的盘中
 *      当日 bar 活过 15:00 收盘，单看时钟会在 15:05 把盘中价当收盘价用（陈旧数据假陈述）。
 *      故 fetchedAt 早于收盘的当日 bar 一律剔除，并回报 stale=true（调用方据此强制重取一次）。
 *  未识别市场（baselineCloseFor → null，如 DX-Y.NYB 后缀 'nyb' 不在 LIVE_MARKET_BY_SUFFIX）
 *  → gated=false 原样放行（不设闸，调用方打日志如实标注；不猜收盘时刻）。
 *  @returns {{ bars: Array, dropped: number, gated: boolean, stale: boolean }}
 *    stale = 剔掉的是一根「数据取于收盘前、而 bar 所在日现已收盘」的陈旧当日 bar。
 */
export function eventDayChangeMap(bars, ref, now = new Date()) {
  const valid = (bars ?? []).filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(String(b?.date ?? ''))
    && Number.isFinite(Number(b?.close)) && Number(b.close) > 0)
  const map = new Map()
  if (valid.length < 2) return map
  const last = lastCompletedBar(valid, ref, now)
  if (!last) return map
  for (let i = 1; i < valid.length; i++) {
    const b = valid[i]
    if (String(b.date).slice(0, 10) > String(last.date).slice(0, 10)) break
    const close = Number(b.adjustedClose ?? b.close)
    const prevClose = Number(valid[i - 1].adjustedClose ?? valid[i - 1].close)
    if (!Number.isFinite(close) || !Number.isFinite(prevClose) || prevClose <= 0) continue
    map.set(String(b.date).slice(0, 10), ((close - prevClose) / prevClose) * 100)
  }
  return map
}
/** 事件行「事件日收盘涨跌」标注：`（事件日收盘 +9.61%）`；无值/非法 → ''（不标注）。 */
export function eventDayTag(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) return ''
  const n = Number(pct)
  return `（事件日收盘 ${n >= 0 ? '+' : ''}${n.toFixed(2)}%）`
}
// 管理层表态类事件关键词：标题/summary 命中即算表态类。公告/披露/发布/宣布
// 「财报」（过宽）与「计划」（过泛）。
const MGMT_STATEMENT_RE = /管理层|CEO|首席执行官|首席财务官|董事长|董事局|董事会|总裁|业绩会|电话会|业绩发布会|分析师会|公告|披露|宣布|发布|指引|展望|表示|表态|回购计划|资本配置|资产处置|战略|分红|派息|增持|减持|收购|并购|重组|产能|扩张|投资|将继续|将保留|将退出|将剥离|将出售/
// 跨公告去重（读侧最小实现）：同一 ticker + 同一 actions 集合 + 日期相邻
// （≤3 天，date 缺失视为同日）的多行——同一管理层意图在分红方案公告 / 半年报摘要 /
// 业绩公告各出一行——在注入 prompt 前收敛为最新一条（rows 已按 date DESC, updated_at
// DESC 排序，首见即最新）。纯函数、零 LLM、不改写表：表内行全部保留，只收敛读侧
// 注入。简化签名（不做 quote bigram，任务明确允许）：3 天外的同动作行视为独立表态
// （如年中/年度两次分红），不误删。export 供离线单测直测（同 withholdMisattributedEvents）。
export function dedupeManagementStatements(rows, withinDays = 3) {
  const kept = []
  const meta = [] // 与 kept 同索引的 {key, ts}
  const windowMs = withinDays * DAY_MS
  for (const r of rows ?? []) {
    const key = `${String(r?.ticker ?? '').toUpperCase()}|${(Array.isArray(r?.actions) ? r.actions : []).slice().sort().join(',')}`
    const d = String(r?.date ?? '').slice(0, 10)
    const ts = /^\d{4}-\d{2}-\d{2}$/.test(d) ? +new Date(`${d}T00:00:00Z`) : null
    const finiteTs = Number.isFinite(ts) ? ts : null
    const dup = kept.some((_, i) => meta[i].key === key
      && (meta[i].ts == null || finiteTs == null || Math.abs(meta[i].ts - finiteTs) <= windowMs))
    if (dup) continue
    kept.push(r)
    meta.push({ key, ts: finiteTs })
  }
  return kept
}
// ASX 标题级降权（续任务L）：announcement-statements.mjs
// 落库的 ASX 行 url 为 www.asx.com.au 公司公告页（retrieval.mjs fetchAsxAnnouncements
// 的 pageUrl，L1714-1717）；ASX 公告正文是 PDF、站内不可解析 → 抽取只有标题级信息，
// 但此前与 A/H 正文级行同权重注入 managementBlock。识别：source_type='announcement'
// 且 url host 为 asx.com.au 或 *.asx.com.au（host 小写、全等/子域后缀）。url 缺失/
// 非法 → 保守按正文级（不降权——宁可多给权重也不误降；ASX 行恒带 url，此分支仅
// 防御其他源）。事件流行（source_type='event'）无公告 url，按正文级。
// 降权实现（读侧，prompts.mjs 禁碰）：
//   ① 排序降权：正文级行优先、标题级行排后，slice(0,3) 时正文级占满则标题级自然
//      不进 prompt（未来若同票出现混级行即生效）；
//   ② 行对象带 sourceGrade='title-only' + title 前缀「[标题级]」——managementStatementsPrompt
//      （prompts.mjs:619，本区域不可改）只消费 date/title/summary，标记随 title 字段
//      直接进入 prompt 行文，模型可见降权信号（同票行按市场路由天然同质、纯排序在
//      同质集合内不生效，前缀标记才是实际生效的降权，两条一起上）。
// 与去重的关系：dedupeManagementStatements 输入顺序/行为不变（「降权不破坏去重」），
// 降权排序在其后（dedupe 保留的「首见最新」仍是同组内 date 最新行）。
const ASX_HOST_RE = /(^|\.)asx\.com\.au$/i
export function mgmtRowGrade(r) {
  if (r?.sourceType !== 'announcement') return 'full'
  const u = String(r?.url ?? '')
  if (!u) return 'full'
  try { return ASX_HOST_RE.test(new URL(u).hostname) ? 'title-only' : 'full' } catch { return 'full' }
}
// 纯函数：读侧行 → 排序降权 + 标注 + 截断（供 pickManagementStatements 与离线单测）。
// 稳定排序：同级内保持输入顺序（即 dedupe 输出的 date DESC 序）。
export function gradeAndRankManagementRows(rows, max = 3) {
  return (rows ?? [])
    .map((r) => ({ r, grade: mgmtRowGrade(r) }))
    .sort((a, b) => (a.grade === 'title-only' ? 1 : 0) - (b.grade === 'title-only' ? 1 : 0))
    .slice(0, max)
    .map(({ r, grade }) => ({
      date: r?.date ?? '',
      title: `${grade === 'title-only' ? '[标题级] ' : ''}${r?.quote || r?.summary || ''}`.slice(0, 160),
      summary: r?.summary ?? '',
      sourceGrade: grade,
    }))
}
// 管理层表态：优先读 management_statements 旁路表（结构化），无表项时回退事件流关键词。
// export 供离线单测直测（scripts/test-management-filter.mjs 的 off/on 两臂）。
export function pickManagementStatements(events, today, ticker = null, windowDays = 180) {
  const todayStr = String(today ?? '').slice(0, 10)
  // 与 management-statements.mjs 的 NOISE_RE 同口径（收窄：去掉派息|除净|除权
  // 并补上 美股|商品日报 对齐抽取侧；派息/除净/除权是 dividend 动作词不是噪声）。
  const isNoise = (text) => /财报日|预计|日历|日报|周报|宏观|指数|加息交易|美元指数|美股|商品日报|发运|到港|行情/.test(String(text ?? ''))
  // 中介角色偏移过滤（FORECAST_MGMT_FILTER，默认关）：3908.HK 实拍——
  // 券商类公司的表态旁路把中介/投行业务（中金任聚辰保荐人/东兴证券公告/中邮证券覆盖宏桥）
  // 当管理层表态注入。只作用于本读侧（预测注入），story.events 与 management_statements
  // 表都不动（事件流展示照旧）。flag 关 → filterCtx 恒 null、分类器零调用，两条路径输出
  // 与改动前逐字节一致（离线断言 scripts/test-management-filter.mjs 的 off 臂 golden sha256）。
  let filterCtx = null
  if (LIMITS.forecast.mgmtFilter && ticker) {
    try {
      filterCtx = buildMgmtGateCtx(nodeDb())
    } catch (err) {
      console.log(`[mgmt-filter] 过滤字典构建失败（本次不过滤）：${err?.message ?? err}`)
    }
  }
  const isIntermediaryRow = (title, summary) => {
    if (!filterCtx) return false
    const v = mgmtIntermediaryVerdict({ ticker, title, summary, ...filterCtx })
    if (v.exclude) console.log(`[mgmt-filter] 中介稿剔除（${v.reason}${v.detail ? `:${v.detail}` : ''}）${ticker}：${String(title ?? '').slice(0, 60)}`)
    return v.exclude
  }
  if (ticker) {
    try {
      const rows = gradeAndRankManagementRows(
        dedupeManagementStatements(
          readManagementStatements(nodeDb(), ticker, 8)
            .filter((r) => (!r.date || r.date <= todayStr) && !isNoise(`${r.quote ?? ''} ${r.summary ?? ''}`))
            .filter((r) => !isIntermediaryRow(r.quote ?? '', r.summary ?? '')),
          3,
        ),
        3,
      )
      if (rows.length) return rows
    } catch { /* 旁路表不可用则回退事件流 */ }
  }
  const cutoff = +new Date(`${todayStr}T00:00:00Z`) - windowDays * DAY_MS
  return [...events]
    .filter((ev) => {
      const text = `${ev?.title ?? ''} ${ev?.summary ?? ''}`
      const d = String(ev?.date ?? '').slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false
      const t = +new Date(`${d}T00:00:00Z`)
      if (!Number.isFinite(t) || t < cutoff || t > +new Date(`${todayStr}T00:00:00Z`)) return false
      if (!MGMT_STATEMENT_RE.test(text) || isNoise(text)) return false
      return !isIntermediaryRow(ev?.title ?? '', ev?.summary ?? '')
    })
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .slice(0, 3)
}
// ── 预测日期精度收敛（纯函数，B-3）──────────────────────────
// 口径：calendar（已宣布日程）代码强约束 day——已宣布日期必然精确；其余保留模型给的
// week/month（date 语义 = 精度窗口起点，见 forecast_events.date_precision 注释），非法/缺失
// 回落 day。**date_insensitive 不再强约束成 day**：持续观察类预测的 date 只作「预期最早」
// 参考、不参与裁决（到期判据走 created_at），但精度是它唯一诚实的时间承诺——推理原文
// 「9月」「9月下旬」被写成 day 后，展示层（催化条）按日倒计「5 天后」，与预测卡
// 「持续观察→无固定日期不裁决」自相矛盾（盲测601728实锤「两套时间承诺」）。
// 生成侧与复核降级侧共用本函数（口径不分叉）。导出供单测（scripts/test-layer-signals.mjs）。
export function normalizeDatePrecision(predType, raw) {
  if (predType === 'calendar') return 'day'
  return raw === 'week' || raw === 'month' ? raw : 'day'
}

// ── 语义级反幻觉复核（四件套之一）────────────────────────
// 生成输出后、setStoryForecast 落库前：一次额外 LLM 调用，六问逐条 keep/downgrade/remove。
// 只保留 keep；downgrade 降置信度（high→medium）或改 date_insensitive（敏感度降级，
// 精度按 normalizeDatePrecision 保留 week/month，不再抹成 day——B-3）；remove 直接删除。
// 未知 verdict/漏评保守保留
// （复核不确定不误杀）。复核调用失败或结构化 JSON 解析失败 → 保守降级：仍落库但打日志
// 标记（不因复核失败丢预测）。模型默认跟随预测 pro 模型（信任支柱质量优先），
// reasoning=low 控思考成本；reviewEnabled=0 时整层跳过。
async function reviewForecastEvents({ story, today, recent, managementBlock, candidates, _llmJSON = llmJSON }) {
  const startedAt = Date.now()
  const apply = (kept, meta) => ({ events: kept, applied: true, meta: { ...meta, ms: Date.now() - startedAt } })
  let out = null
  try {
    // review* 旋钮真源在 LIMITS.forecast（修）——原读 llm 段的同名键
    // （不存在，恒 undefined）：maxTokens 落 llm 默认、reasoningEffort 不传 thinking 参数（API 默认高思考档）。
    out = await _llmJSON(REVIEW_SYS, forecastReviewPrompt({ story, today, timeline: recent, managementBlock, candidates }), undefined, {
      model: LIMITS.forecast.reviewModel ?? LIMITS.llm.predictionModel,
      maxTokens: LIMITS.forecast.reviewMaxTokens,
      reasoningEffort: LIMITS.forecast.reviewReasoningEffort,
      onUsage: (provider, usage) => {
        recordLLMUsage(provider, usage)
        const input = Number(usage?.prompt_tokens ?? 0)
        const output = Number(usage?.completion_tokens ?? 0)
        const cny = tokenCostCny(provider, usage, input, output)
        console.log(`[forecast-review] usage ${provider} in=${input} out=${output} ≈¥${cny.toFixed(3)}`)
      },
    })
  } catch (err) {
    console.log(`[forecast-review] 复核调用失败（保守降级：不拦截任何预测）：${err?.message ?? err}`)
    return { events: candidates, applied: false, meta: { reason: 'llm-failed', ms: Date.now() - startedAt } }
  }
  if (!Array.isArray(out?.reviews)) {
    console.log(`[forecast-review] 复核结构化 JSON 解析失败（保守降级：原样落库）`)
    return { events: candidates, applied: false, meta: { reason: 'parse-failed', ms: Date.now() - startedAt } }
  }
  const reviews = out.reviews
  if (process.env.LLM_DEBUG === '1') {
    console.log(`[forecast-debug] review raw: ${JSON.stringify(out)}`)
  }
  const byIndex = new Map()
  for (const r of reviews) {
    const idx = Number(r?.index)
    if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) byIndex.set(idx, r)
  }
  const kept = []
  let removed = 0
  let downgraded = 0
  let keptCount = 0
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]
    const r = byIndex.get(i)
    // 漏评（模型没给该 index 的裁决）保守保留
    if (!r || !['keep', 'downgrade', 'remove'].includes(r?.verdict)) {
      kept.push(c)
      continue
    }
    const reason = String(r?.reason ?? '').slice(0, 120)
    if (r.verdict === 'remove') {
      removed++
      console.log(`[forecast-review] remove "${c.title}"：${reason}`)
      continue
    }
    if (r.verdict === 'downgrade') {
      downgraded++
      if (r.change === 'date_insensitive') {
        c.dateSensitivity = 'date_insensitive'
        // date_insensitive 保留模型精度（B-3）：降级只改敏感度，不得把 week/month 抹成 day
        // （抹掉后展示层只能按日粒度读，持续观察类预测被定格成具体日）。
        c.datePrecision = normalizeDatePrecision(c.predType ?? 'result', c.datePrecision)
        console.log(`[forecast-review] downgrade→date_insensitive "${c.title}"：${reason}`)
      } else {
        // 降置信度只许 high→medium（medium 已是合法最低档，不再降）
        if (c.confidence === 'high') c.confidence = 'medium'
        console.log(`[forecast-review] downgrade→confidence "${c.title}"：${reason}`)
      }
      kept.push(c)
      continue
    }
    keptCount++
    kept.push(c)
  }

  console.log(`[forecast-review] ${story.title}：keep ${keptCount} / downgrade ${downgraded} / remove ${removed}（候选 ${candidates.length}）`)
  return apply(kept, { reason: 'applied', ms: Date.now() - startedAt, removed, downgraded })
}

async function forecastStoryEvents(story, { force = false, allStories, _llmJSON } = {}) {
  const isStock = storyKindOf(story) === 'stock'
  // ── 定位边界：只做「新闻专题的事件预测」，不做公司/个股预测 ──────────
  // 个股视图（kind='stock'）一律不出预测，force=true 也不放行——这是产品边界，不是闸门。
  if (isStock) {
    return { events: [], skipped: 'out-of-scope', reason: '公司/个股预测不在范围内（定位：只做专题事件预测）' }
  }
  // 宏观指数故事：IDX-* 与 MACRO-* 只出事件预测。
  const isMacroStory = isMacroIndexStory(story)
  const indexEntry = isMacroStory && typeof story.id === 'string' && story.id.startsWith('IDX-') ? macroEntryFor(story.id) : null
  const evCount = (story.events ?? []).length
  // 预测闸门：体育/娱乐文化/生活方式类消费内容与自然灾害类专题不预测（纯代码判断，不花 LLM）。
  // force=true（管理员显式，突发事件场景）仍可绕过，与下方事件数门槛同口径。
  if (!force && isStockNonForecastable(story)) {
    return { events: [], skipped: 'non-forecastable', reason: '体育/娱乐文化/生活方式或自然灾害类专题不生成预测' }
  }
  // 门槛下沉（所有路径守，不再只挂在 cron 调用点）：events 预测 >= 3 条。
  // force=true（管理员显式，突发事件场景）才允许绕过。
  if (!force && evCount < FORECAST_MIN_EVENTS) {
    return { events: [], skipped: 'threshold', reason: `事件数 ${evCount} < ${FORECAST_MIN_EVENTS}，不足以生成预测` }
  }
  // 时间线行首方括号内是事件 id——供模型在 evidenceEventIds 里引用（依据纪律，
  // 见下方 prompt），预测落库时按此白名单钳制（setStoryForecast）。
  // 主时间线（统一收口）：每行经 buildTimelineLine——①sourceQuote
  // 原句（≤120 字）/②quantities 量化锚（≤4 个）的行尾追加、④分级预算（800/400/160）
  // 与「锚/引句在首」顺序都在该函数内。三 flag 全关时逐字节等于改动前。
  const storyId = story.id ?? `stock-${story.tickers?.[0] ?? ''}`
  // ④ 的 is_primary 集合：单次索引查询（flag 关不查；失败静默降级 null → 该档不命中，
  // 事件仍按最近 3 条/其余两档裁剪）。
  let primaryEventIds = null
  if (LIMITS.forecast.tierBudget && usingNormalized()) {
    primaryEventIds = primaryEventIdsForStory(nodeDb(), storyId)
    if (!primaryEventIds) console.log('[forecast] is_primary 集合读取失败（非致命，该档不命中）')
  }
  // 事件日行情锚（FORECAST_EVENTDAY_GUARD=1才读，flag关 → 零IO，时间线逐字节不变）：
  // 该股 stock_market history 日频 bar → Map<日期, 收盘涨跌%>（eventDayChangeMap，与裁决/
  // 基期同源复权口径），供时间线每行标注「（事件日收盘 ±X%）」。只读旁路、绝不写
  // story.events（防前端签名→回传循环，stock_market 同款红线）。读取失败/无行情 →
  // 空 Map（时间线退回无标注形态，诚实降级；模型侧仍受【日期锚定纪律】约束）。
  let eventDayChanges = null
  if (LIMITS.forecast.eventDayGuard && isStock && story.tickers?.[0] && usingNormalized()) {
    try {
      const hist = readMarket(nodeDb(), story.tickers[0], 'history', 7 * 24 * 3600_000)
      eventDayChanges = eventDayChangeMap(hist?.bars, story.tickers[0])
    } catch (err) {
      console.log(`[forecast] 事件日行情锚读取失败（非致命，不标注）：${err?.message ?? err}`)
    }
  }
  const recent = [...(story.events ?? [])]
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .slice(0, 20)
    .map((ev, i) => buildTimelineLine(ev, i, primaryEventIds,
      eventDayChanges ? eventDayTag(eventDayChanges.get(String(ev?.date ?? '').slice(0, 10))) : ''))
    .join('\n')
  const today = meterToday()
  // 历史预测入 prompt：进行中的（保持连续性，避免每次重生成全套翻新）+ 已裁决的
  // 校准信号（裁决反馈闭环）。已裁决历史以 forecast_events 表为源
  // （verdict 非空、最近 ≤FORECAST_CALIBRATION_MAX_ROWS 条，经 calibrationPrompt
  // 注入「历史裁决复盘」校准块——让模型识别该专题近期系统性偏差并据此校准）；
  // 未迁移旧库回退 JSON graded。校准块覆盖了旧「JSON graded 8 条」的复盘功能，
  // 注入后 pastBlock 只保留进行中 + 未中勿重复的纪律指令（避免同一批复盘重复列出）。
  const pastLines = []
  for (const e of (story.forecast?.events ?? []).slice(0, 5)) {
    pastLines.push(`- [进行中] 预计 ${e.date}：${e.title}`)
  }
  let calibrationBlock = ''
  const calMax = LIMITS.forecast.calibrationMaxRows
  if (calMax > 0) {
    let calRows = []
    if (usingNormalized()) {
      try {
        calRows = nodeDb().prepare(`
          SELECT date_precision, pred_type, verdict, verdict_note, date, title, rationale, evidence_event_ids, content_value FROM forecast_events
          WHERE story_id=? AND kind='event' AND verdict IN ('hit','partial','miss')
          ORDER BY COALESCE(verdict_at, updated_at) DESC LIMIT ?`).all(storyId, Math.max(1, Math.min(50, calMax)))
      } catch (err) {
        console.log(`[forecast] 校准块读表失败（非致命，回退 JSON）：${err.message}`)
      }
    }
    if (!calRows.length) {
      // 回退：未迁移旧库 / 表无已裁决历史 → JSON forecast.graded（同构构造完整案例
      // 对象：rationale/evidenceEventIds/contentValue 一并带上，字段缺失时静默降级）。
      calRows = [...(story.forecast?.graded ?? [])]
        .filter((g) => g.verdict && g.verdict.status !== 'unverifiable')
        .sort((a, b) => String(b.verdict?.gradedAt ?? '').localeCompare(String(a.verdict?.gradedAt ?? '')))
        .slice(0, calMax)
        .map((g) => ({ date_precision: g.datePrecision ?? 'day', pred_type: g.predType ?? 'result', verdict: g.verdict.status, verdict_note: g.verdict.note, date: g.date, title: g.title, rationale: g.rationale, evidence_event_ids: g.evidenceEventIds, content_value: g.contentValue }))
    }
    calibrationBlock = calibrationPrompt(calRows)
  }
  const pastBlock = pastLines.length
    ? `\n此前已做过的预测：\n${pastLines.join('\n')}\n要求：仍合理且未到期的可以继续保留（可修正日期/措辞）；已判未中的不要再做同类推测，除非实际动态给出了新的现实依据。\n`
    : ''
  // 个股页附加：行情快照（datapro 缓存，放在 prompt 前部稳定区吃 DeepSeek 上下文缓存）。
  // 快照缺失时静默降级为纯事件预测。
  // 产业链上游信号：读 entity_relations 静态边 + 上游商品近期事件，注入 prompt。
  // 只读旁路、绝不写 story.events（防前端签名→回传循环）。无信号时静默降级为纯事件预测。
  let upstreamBlock = ''
  let proxyBlock = ''
  // 实体行业（Yahoo/EODHD GICS 字符串或中文粗标签，entities.metadata.industry）。
  // 读取失败/无值 → null（行业 profile 不注入）。
  let entityIndustry = null
  if (isStock && story.tickers?.[0] && usingNormalized()) {
    try {
      const entRow = nodeDb().prepare(`SELECT metadata FROM entities WHERE ticker=?`).get(story.tickers[0])
      if (entRow?.metadata) {
        let m = null
        try { m = JSON.parse(entRow.metadata) } catch { /* 损坏行忽略 */ }
        if (typeof m?.industry === 'string' && m.industry) entityIndustry = m.industry
      }
    } catch { /* 预取失败 → 行业未知（profile 不注入） */ }
  }
  // 行业驱动框架注入（吸收 7 位分析师共同框架 「先定钱从哪来」+ C5 催化表）
  // flag 关 → 恒为空串，prompt 逐字节不变（离线断言 scripts/test-forecast-industry-profile.mjs）。
  // 只读 entities 元数据（上方已读的 entityIndustry）+ ticker 级白名单（industry-templates.mjs）
  // + 已核实误标覆盖（industry-forecast-profiles.mjs）；行业不可判定 → 不注入（诚实，不猜）。
  // 红线：profile 只写驱动变量与观察锚，无任何方向先验。
  let industryProfileBlock = ''
  if (LIMITS.forecast.industryProfile && isStock && story.tickers?.[0]) {
    try {
      const prof = resolveIndustryProfile({ ticker: story.tickers[0], industry: entityIndustry })
      industryProfileBlock = buildIndustryProfilePrompt(story.tickers[0], prof)
      if (industryProfileBlock) console.log(`[forecast] 行业驱动框架注入（${story.tickers[0]}）：${prof.label}`)
    } catch (err) {
      console.log(`[forecast] 行业驱动框架注入失败（非致命，不注入）：${err?.message ?? err}`)
    }
  }
  // 公司行动定价语境（FORECAST_ACTION_CONTEXT=1才注入）：检测该股
  // event_entities 上近 90 天是否处于特殊定价机制期（并购重组协商期/股本除权类/停牌复牌/
  // 除净机械调整——server/company-action-context.mjs 纯代码检测，零 LLM 零网络只读旁路）。
  // 只给语境不给方向（禁词扫描见离线断言）；无命中 → 空串（prompt 逐字节不变）。
  // 仅个股路径（语境对象是个股价格形成机制；商品/宏观专题不适用）。只读、绝不写
  // story.events（防前端签名→回传循环，stock_market/layer-signals 同款红线）。
  let actionContextBlock = ''
  if (LIMITS.forecast.actionContext && isStock && story.tickers?.[0] && usingNormalized()) {
    try {
      const actx = detectCompanyActionContext(nodeDb(), story.tickers[0], { today })
      actionContextBlock = buildActionContextPrompt(actx)
      if (actionContextBlock) console.log(`[forecast] 公司行动定价语境注入（${story.tickers[0]}）：${actx.kinds.map((k) => k.kind).join('+')}`)
    } catch (err) {
      console.log(`[forecast] 公司行动定价语境注入失败（非致命，不注入）：${err?.message ?? err}`)
    }
  }
  if (isStock && story.tickers?.[0] && usingNormalized()) {
    const sigs = readUpstreamSignals(nodeDb(), story.tickers[0], LIMITS.forecast)
    if (sigs.length) upstreamBlock = buildUpstreamPrompt(sigs, LIMITS.forecast)
  }
  // 管理层最新表态注入（四件套之一）：代码从该股近 180 天
  // 事件流中按关键词挑出管理层表态类事件（零新增 LLM 调用），最晚 ≤3 条注入；
  // 无表态时如实标「近 180 天无管理层公开表态」。只读 story.events、绝不写回
  // （防前端签名→回传循环）。仅个股路径——商品/宏观专题无单一管理层，不适用。
  let managementBlock = ''
  if (isStock && (story.events ?? []).length) {
    const mgmtItems = pickManagementStatements(story.events ?? [], today, story.tickers?.[0] ?? null)
    managementBlock = managementStatementsPrompt(mgmtItems, story.tickers?.[0] ?? story.title)
    if (process.env.LLM_DEBUG === '1') {
      console.log(`[forecast-debug] ${story.tickers?.[0] ?? story.title} managementBlock（${mgmtItems.length}/3 条）:\n${managementBlock}`)
    } else {
      console.log(`[forecast] management statements: ${mgmtItems.length}/3 injected for ${story.tickers?.[0] ?? story.title}`)
    }
  }
  // 传导信号（多级关联第一版）：① 相关专题最近动态（服务端 relations 同款 Jaccard 口径
  // 算 top N）② 公司要素摘要（company_factors：商品价格分位/现金跑道/价格动量一行式）。
  // 两类都只读旁路、绝不写 story.events（防前端签名→回传循环）；无数据静默降级。
  // 克制预算：相关专题 ≤LIMITS.forecast.relatedStoriesMax 个 × 各 ≤3 条动态标题，
  // 要素每类 1 行，总量目标 ≤~500 token（防 prompt 膨胀）。
  let relatedBlock = ''
  // 宏观故事不注入相关专题传导（宏观预测不带个股上游信号，entity-relations
  // 传导链不适用；改注入宏观数据锚，见下方 macroAnchor）。
  if (Array.isArray(allStories) && allStories.length && !isMacro) {
    relatedBlock = relatedStoriesPrompt(
      relatedStoriesForForecast(story, allStories, LIMITS.forecast.relatedStoriesMax),
      LIMITS.forecast,
    )
  }
  let factorsBlock = ''
  if (isStock && story.tickers?.[0] && usingNormalized() && LIMITS.forecast.factorInjectEnabled) {
    const factors = readCompanyFactors(nodeDb(), story.tickers[0])
    if (factors) factorsBlock = factorsPrompt(factors)
  }
  // 原始财务锚注入：company_fundamentals 的 TTM/估值/
  // 最近财年数字 + company_factors 的原始比率（financialHealth.raw，渲染成「脆弱 27 分」
  // 时被摘要掉的负债权益比/流动比率）+ 行业名。此前 company_fundamentals 只注入了
  // earningsDate 一个字段（审计）。只读旁路表，零网络零 LLM 成本；flag 关 → 恒空串
  // （prompt 逐字节不变）。新鲜度 30 天：TTM 财务变化慢，与 factors 快照同节奏；
  // earningsDate 块仍走自己的 7 天口径，两者独立（一处过期不影响另一处）。
  let fundamentalsBlock = ''
  if (LIMITS.forecast.fundamentalsInject && isStock && story.tickers?.[0] && usingNormalized()) {
    try {
      const ticker0 = story.tickers[0]
      const fund = readCompanyFundamentals(nodeDb(), ticker0, 30 * 24 * 3600_000)
      const factorsRaw = readCompanyFactors(nodeDb(), ticker0)
      fundamentalsBlock = buildFundamentalsInjectPrompt({
        fund,
        factors: factorsRaw,
        industry: fund?.profile?.industry ?? fund?.profile?.sector ?? entityIndustry ?? null,
      })
    } catch (err) {
      console.log(`[forecast] 原始财务锚注入失败（非致命，不注入）：${err?.message ?? err}`)
    }
  }
  // 五层归因层信号：computeLayerSignals 与
  // /api/stock/layer-signals 同一函数（显示与注入口径分叉结构性消除）。只读旁路、
  // 零新增 LLM 调用（纯代码映射 + Yahoo 5y 免费源 6h 缓存）、绝不写 story.events
  // （防前端签名→回传循环，stock_market 同款红线）。仅个股路径；空层由
  // buildLayerInjectPrompt 省略；无信号返回空串 → 静默降级为纯事件预测；
  // 失败（指数源超时等）非致命：降级无层信号。
  let layerBlock = ''
  if (isStock && story.tickers?.[0] && usingNormalized() && LIMITS.forecast.layerInjectEnabled) {
    try {
      const layerSignals = await computeLayerSignals(nodeDb(), story.tickers[0], { today })
      layerBlock = buildLayerInjectPrompt(layerSignals?.signals, LIMITS.forecast)
    } catch (err) {
      console.log(`[forecast] 层信号注入失败（非致命，降级无层信号）：${err?.message ?? err}`)
    }
  }
  let marketBlock = ''
  let snap = null
  if (isStock && story.tickers?.[0] && usingNormalized()) {
    if (isCommodityRef(story.tickers[0])) {
      const sd = readCommodityMarket(nodeDb(), story.tickers[0], 'spot-daily', null)
      const last = (sd?.bars ?? [])
        .filter((b) => b?.date && Number.isFinite(Number(b.price)) && Number(b.price) > 0)
        .at(-1)
      snap = last
        ? { price: Number(last.price), asof: String(last.date).slice(0, 10), realtime: false }
        : null
    } else {
      snap = readMarket(nodeDb(), story.tickers[0], 'snapshot', 7 * 24 * 3600_000)
    }
    if (snap?.price != null) {
      const pct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
      const parts = [`现价 ${snap.price}${snap.realtime ? '' : '（最近收盘）'}`]
      if (snap.changePct != null) parts.push(`当日 ${pct(snap.changePct)}`)
      if (snap.d5 != null) parts.push(`5日 ${pct(snap.d5)}`)
      if (snap.d20 != null) parts.push(`20日 ${pct(snap.d20)}`)
      if (snap.d60 != null) parts.push(`60日 ${pct(snap.d60)}`)
      if (snap.pe != null) parts.push(`PE TTM ${snap.pe.toFixed(1)}`)
      if (snap.marketCap != null) parts.push(`总市值 ${(snap.marketCap / 1e8).toFixed(0)}亿`)
      marketBlock = `行情快照（${String(snap.asof ?? '').slice(0, 10)}）：${parts.join('，')}。\n`
    }
    // 财报日历注入：company_fundamentals 旁路表的 earningsDate（EODHD
    // calendar/earnings 主源 + Yahoo calendarEvents 兜底，scripts/backfill-company-
    // fundamentals.mjs 写入）。实证：BHP 系 4-5 条 miss 是「财报日期猜错一天」——
    // 生成时若已知官方财报日，calendar 类预测照抄即可翻案。只读旁路、绝不写
    // story.events；7 天新鲜度 + 日期须在未来（已过期的旧缓存值不注入，等回填脚本
    // 刷新）；标注预估的仅作参考、不强制。
    const fundRow = nodeDb().prepare(`SELECT payload, fetched_at FROM company_fundamentals WHERE ticker = ?`).get(story.tickers[0])
    if (fundRow && Date.now() - Number(fundRow.fetched_at) < 7 * 24 * 3600_000) {
      let fund = null
      try { fund = JSON.parse(fundRow.payload) } catch { /* 损坏行忽略 */ }
      const ed = fund?.earningsDate ? String(fund.earningsDate).slice(0, 10) : null
      if (ed && /^\d{4}-\d{2}-\d{2}$/.test(ed) && ed > today) {
        // 失效校验（LTR案治本c）：财报日「还在未来」≠「还没发布」——
        // LTR 的 FY26 财报 8-26 已发布，日历却仍标「官方 9-24」（EODHD 小 ASX 票
        // 日历陈旧），官方句把模型钉死在错误日期。注入前查时间线最近 10 条是否已有
        // 财报/业绩【发布】类事件：命中且事件日期晚于本行 fetched_at（日历快照抓取
        // 之后发布的）→ 视为日历过期，整块不注入（防钉死）。关键词刻意不含裸「财报/
        // 业绩」（srv-cal-*「XX财报日（预计 …）」日历事实事件带这些词但只是宣布日、
        // 不是实际发布），再叠加同款 id 前缀过滤双保险。
        const fetchedDay = new Date(Number(fundRow.fetched_at)).toISOString().slice(0, 10)
        const releaseRe = /年度报告|全年业绩|全年财报|年报|annual report|full year|full-year|final report|annual results/i
        const recent10 = [...(story.events ?? [])]
          .filter((ev) => !String(ev?.id ?? '').startsWith('srv-cal-'))
          .sort((a, b) => +new Date(b.date) - +new Date(a.date))
          .slice(0, 10)
        const dayOf = (ev) => {
          const d = String(ev?.date ?? '').slice(0, 10)
          return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null
        }
        const releasedAfterFetch = recent10.some((ev) => {
          const d = dayOf(ev)
          return d && d > fetchedDay && releaseRe.test(String(ev?.title ?? ''))
        })
        if (releasedAfterFetch) {
          console.log(`[forecast] 财报日历注入跳过（${story.tickers[0]}）：时间线已见发布类事件晚于日历抓取日 ${fetchedDay}，日历 ${ed} 疑似过期（LTR 案治本 c）`)
        } else {
          // 治本 b（LTR案）：日历未触发失效校验但时间线已有发布类事件且
          // 日期 ≥ 日历日时，附一句提醒——日历可能过期，以时间线为准。措辞不强制：
          // 给模型判断权（校准纪律）。
          const releasedAtOrAfterEd = recent10.some((ev) => {
            const d = dayOf(ev)
            return d && d >= ed && releaseRe.test(String(ev?.title ?? ''))
          })
          const official = fund.earningsDateIsEstimate === false
          marketBlock += official
            ? `财报日历：已宣布财报日期 ${ed}（官方日历）。财报/业绩类预测（pred_type="calendar"）的日期必须与已宣布日期一致，不得自行猜测或推算。${releasedAtOrAfterEd ? `但时间线已有财报/业绩发布类动态且日期不早于 ${ed}——日历可能过期，应以时间线实际发布为准；两者冲突时按时间线修正日期，拿不准就不输出日期钉死的预测。` : ''}\n`
            : `财报日历：财报日期预估 ${ed}（推算、非官方宣布，仅供参考，不作强制日期）。\n`
        }
      }
    }
    // 分析师一致预期注入：EODHD /calendar/trends 未来 1-2 期
    // 一致预期 EPS 区间（earningsTrendsPrompt 组装，单行 ≤80 字），并入「有据才出预测」
    // 证据体系——盈利预期是财报/业绩类预测最硬的催化剂锚。只读旁路、绝不写
    // story.events；无数据（覆盖缺失/退市票，实测 CIV.AX 空）静默降级为纯事件预测。
    // 1 次上游调用/次生成，预测有 24h 冷却，成本可忽略。
    try {
      const trends = await fetchEarningsTrends(story.tickers[0])
      if (trends.ok && trends.items?.length) {
        marketBlock += earningsTrendsPrompt(trends.items, today)
      }
    } catch (err) {
      console.log(`[forecast] 分析师一致预期注入失败（非致命，降级纯事件预测）：${err.message}`)
    }
    // 同组外部标的（FORECAST_PROXY_INJECT=1才注入）：复用裁决侧 entityGroupTickers 分组
    // （A/H 对等），读 stock_market history 旁路表——零新增网络调用、零 LLM。组内无其他
    // 实体/无行情 → 空串（静默降级）。只读，绝不写 story.events。
    if (LIMITS.forecast.proxyInject) {
      try {
        proxyBlock = buildProxyPrompt(proxyPeerRows(nodeDb(), story.tickers[0]))
      } catch (err) {
        console.log(`[forecast] 同组外部标的注入失败（非致命，不注入）：${err?.message ?? err}`)
      }
    }
  }
  // 商品专题价格锚（试跑缺陷修复）：商品专题（kind='topic'、id=commodity-SPOT-*）
  // 注入 commodity_market 最新可得价格一行，防止模型抓着旧头条价格外推（「突破 12000」
  // 而现价 13,543）。与个股 marketBlock 同款只读旁路，无数据静默降级；
  // 旋钮 FORECAST_COMMODITY_PRICE_ANCHOR（0=关）。
  let commodityAnchor = ''
  if (!isStock && LIMITS.forecast.commodityPriceAnchor && usingNormalized()
    && typeof story.id === 'string' && story.id.startsWith('commodity-')) {
    const ref = story.id.slice('commodity-'.length)
    const label = String(story.title ?? '').split('：')[0].trim() || ref
    commodityAnchor = commodityPriceAnchorBlock(nodeDb(), ref, label)
  }
  // 宏观锚注入（design）：宏观故事预测 prompt 不带个股上游信号
  // 改注入对应宏观数据快照——MACRO-CN 最近 CPI/财新 PMI（datapro macro，24h 缓存）、
  // MACRO-FED 已宣布 FOMC 日历（macro-calendar 公开源）、IDX-* 指数行情快照
  // （fetchIndexQuotes 60s 缓存，免费）——防模型抓着旧头条价格外推。只读旁路、
  // 绝不写 story.events；无数据静默降级。
  let macroAnchor = ''
  let indexSnap = null
  if (isMacro && usingNormalized()) {
    try {
      if (story.id === 'MACRO-CN') {
        macroAnchor = await macroSnapshotLineCn()
      } else if (story.id === 'MACRO-FED') {
        const cal = await macroCalendarEvents({ db: nodeDb(), days: 90 })
        const fomc = (cal?.events ?? []).filter((e) => e.type === 'fomc' && e.date >= today).slice(0, 2)
        if (fomc.length) {
          macroAnchor = `美联储政策日历（已宣布，非预测）：${fomc.map((e) => `${e.date} FOMC 决议`).join('；')}。\n`
        }
      } else if (indexEntry?.priceSymbol) {
        const qs = await fetchIndexQuotes()
        const q = qs.find((x) => x.symbol === indexEntry.priceSymbol)
        if (q?.price != null) {
          indexSnap = { price: Number(q.price), asof: String(q.asof ?? '').slice(0, 10) || today, realtime: false }
          macroAnchor = `指数行情快照（${indexSnap.asof}）：${indexEntry.priceName} ${indexSnap.price}${q.changePct != null ? `，当日 ${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}%` : ''}。\n`
        }
      }
    } catch (err) {
      console.log(`[forecast] 宏观锚注入失败（非致命，降级无锚）：${err.message}`)
    }
  }
  // α/β 分离表达（姊妹项，吸收清3，FORECAST_ALPHA_SPLIT=1才注入）：只加一行
  // 表达要求，不加建模（宏观情景概率引擎成本不可控）。仅个股 price 段——α/β 分离的对象
  // 是「股价方向判断」，事件 rationale 不注入（避免与 注入纪律面混淆）。
  // 预测 system prompt（四件套之一）：最高优先级事实边界
  // 提到 system 级——你没有联网、训练记忆旧闻禁作当前催化剂、只能使用时间线中
  // 日期≤今天的公开信息、空数组合法且更优（ORA.AX「2024 年 PE 旧闻重生为 2026 年
  // 9 月催化剂」的治本红线）。
  const system = '你是财经与产业新闻分析师。\n最高优先级事实边界（违反即弃用该条预测）：你没有联网，不得把训练记忆中的旧闻——历史并购、历史收购要约、公司传闻、行业八卦——当作当前正在发生或即将发生的催化剂；只能使用下文「已有动态」中出现的、日期不晚于今天的公开信息；历史事件只能作为背景知识，不能作为当前催化剂；若没有任何当前公开信息支持某个未来事件，就不要预测。\n预测贵在精不在多：没有真实把握就不输出，宁可少给甚至给空数组——返回空数组是合法且更优的结果。只输出 JSON。'
  // calendar 预测默认不生成（价值模型 v2：日历事实内容价值恒 0，必然被价值闸门否决；
  // 日期锚定纪律（FORECAST_EVENTDAY_GUARD=1 才注入；默认关 → 恒空串，prompt 逐字节
  // 不变）：治 1093.HK 盲测缺陷——rationale 把事件写成「当日下跌 2.69%」
  // （2.69% 实为生成日 09-08 行情快照的当日跌幅，08-20 该股收涨 9.61%）。与时间线
  // 「（事件日收盘 ±X%）」标注（buildTimelineLine 的 dayTag）双保险：一条给纪律，
  // 一条给事实锚。flag 关 → 零字节变化（离线断言 test-forecast-eventday-guard.mjs）。
  const eventDayGuardBlock = LIMITS.forecast.eventDayGuard
    ? `- 【日期锚定纪律】引用任何行情数字（涨跌幅/收盘价/价格）时必须锚定到所引用事件自身的日期：「当日」「最新」的指代必须与所在句子的事件日期一致，不是指今天；「行情快照（日期）」里的「当日」只属于快照标注的那一天，禁止挪用到更早的历史事件描述上。时间线每行若带「（事件日收盘 ±X%）」标注，那就是该事件当天的真实涨跌，直接引用它；该行没有标注 = 那天没有可用的收盘行情，禁止用其他日期的涨跌代替。例：某股 8 月 20 日公告股东减持，若写成「当日下跌 2.69%」即错——2.69% 是行情快照日（9 月 8 日）的跌幅，8 月 20 日该股实际收涨 9.61%（以事件行标注为准）。事件 rationale 与 price rationale 同守本条。\n`
    : ''
  const calendarBranch = LIMITS.forecast.allowCalendar
    ? `- pred_type 二选一：\n` +
      `  "calendar" = 日历事实（已宣布的财报日期、政策生效日、庭审/发射时间表等——会发生，但不是你的判断，命中率高但零信息量）\n` +
      `  "result" = 结果预测（方向/幅度/结果判断，如"财报预增""突破某价位""选举某方胜"——这才是真正的预测）\n` +
      `- 优先做 result 预测；calendar 只在有明确已宣布日期时附带，且每条单独标注 pred_type\n` +
      `- calendar（已宣布日历事实）一律 date_sensitive。\n`
    : `- pred_type 只允许 "result"（结果预测：方向/幅度/结果判断，如"财报预增""突破某价位""选举某方胜"）。已宣布的日历事实（财报日期/政策生效日/庭审时间表等）不要输出为预测——它必然发生，不是你的判断，零信息量，新闻事件流里已有。\n`
  const user =
    `专题：${story.title}\n副标题：${story.dek ?? ''}\n` +
    `标签：${(story.tags ?? []).join('、') || '无'}\n相关股票：${(story.tickers ?? []).join(', ') || '无'}\n${marketBlock}${proxyBlock}${industryProfileBlock}${actionContextBlock}${commodityAnchor}${macroAnchor}` +
    `今天是 ${today}。\n\n已有动态（新→旧）：\n${recent || '（暂无动态）'}\n${managementBlock}${upstreamBlock}${relatedBlock}${factorsBlock}${fundamentalsBlock}${layerBlock}${pastBlock}${calibrationBlock}\n` +
    `基于以上动态，推测该专题后续最可能发生的具体事件（最多 5 个，可以更少；没有可合理推测的事件就返回空数组）。要求：\n` +
    `- 全部用简体中文输出（title/rationale 均为中文；公司名用中文惯用译名，如 洛克希德·马丁 而非 Lockheed Martin）\n` +
    `- 每个事件给出预计发生日期（YYYY-MM-DD，为精度窗口起点且必须晚于 ${today}）、一句话标题、一句推测依据（rationale，三段式格式见【依据呈现纪律】）、置信度、预测类型（pred_type）、日期精度（date_precision）、内容价值（value）\n` +
    `- 【价值纪律·先于置信度判断】先问"这条预测值不值得看"（value），再问"我有没有把握"（confidence）。value 分四档（0-3 整数），判定树四问：可操作性（读者能否据此做投资/产业决策——方向明确且有标的或幅度）→ 影响面（大公司/大宗商品/主要政策 vs 冷门小票）→ 信息增益（是否超出市场共识的直接外推）→ 反事实性（预测错了读者会惊讶/受损 vs 错了也无所谓）。\n` +
    `  value=3（高价值）：可操作 AND（影响面大 OR 信息增益高），如"氧化镝两周内突破 210 万/吨""X 公司 Q3 财报预增""A 宣布扩产 30%"\n` +
    `  value=2（中价值）：可操作但影响面中；或影响面大且信息增益高但不可直接操作，如"CEO 将辞职""新产品下月发布"\n` +
    `  value=1（低价值）：可裁决但不可操作且影响面小，如流程性进展"谈判将继续"、冷门小票事件、泛政治叙事\n` +
    `  value=0（无价值）：现状陈述/不可证伪/无任何决策意义。value=0 的条目会被直接丢弃，宁可少给。\n` +
    `  如实标注、禁止虚高：value=3 必须能指向事件中明确点名的公司/代码或量化数字（%/价格/幅度）；拿不准就降档。\n` +
    `- 【时间价值纪律】时间价值由代码按到期距离计算并在生成时锁定：≤7 天=3、8-30 天=2、31-90 天=1、>90 天=0（week 精度封顶 2、month 封顶 1；date_insensitive 固定 2）。总价值 = 时间价值 + 内容价值，需 ≥${LIMITS.forecast.valueThreshold} 才进账本——31-90 天的预测只有 value=3（且有 ticker/数字锚）才可能过门；>90 天除非极重要否则不要输出（时间价值 0，几乎必然被拦，别浪费）。\n` +
    `- 置信度只允许 high/medium：没有把握的条目直接不输出，禁止用 low 凑数——宁可只给 2 条高把握的，也不要 5 条掺 low 的\n` +
    calendarBranch +
    `- 每个事件额外标注 date_sensitivity（二选一）：\n` +
    `  "date_sensitive"（日期敏感）= 过了那个日期再发生，性质/市场影响就变了。\n` +
    `  "date_insensitive"（日期不敏感）= 早几天晚几天发生都一样，关键是"最终会不会发生"。\n` +
    `- 判定标准（30 天推后测试）：把这条预测的日期往后推 30 天——\n` +
    `  推后 30 天这条预测就没意义/不成立了 → date_sensitive；\n` +
    `  推后 30 天仍然成立、仍然值得报 → date_insensitive。\n` +
    `- 例子：date_sensitive=「8/15 议息是否降息」「9/30 前是否停火」「财报是否预增」；\n` +
    `  date_insensitive=「最终是否发布产品」「最终是否胜诉」「CEO 最终是否下台」。\n` +
    `- date_insensitive 的 date 填"最早可能发生日/预期窗口起点"（只作参考，不参与到期裁决）。\n` +
    `- 每个事件标注 date_precision（日期精度，三选一）：\n` +
    `  "day" = 事件性质可精确到天：财报发布/听证会/到期日/已宣布日程等。\n` +
    `  "week" = 有节奏但不定点：政策流程节点/选举结果周/谈判窗口等，date 填该周起点（周一）。\n` +
    `  "month" = 只能精确到月：立法周期/审批流程/选举月等，date 填该月起点（1 日）。\n` +
    `- 精度由事件性质决定，不要一味给 day；但禁止对随机事件（枪击/事故/突发灾害）给高精度日期——这类事件应归 date_insensitive。\n` +
    `- date_insensitive 一律 date_precision="day"（date 只作参考，不参与到期裁决）；calendar 一律 date_precision="day"（已宣布日期必然精确）。\n` +
    `- 【可证伪纪律】每条 result 预测必须具体到能被"发生/未发生"二选一裁决：写"氧化镝两周内突破 210 万/吨"而非"稀土延续强势"，写"XX 公司 Q3 财报预增"而非"XX 板块向好"。没有可量化的具体落点，宁可返回空数组。\n` +
    `- 【思考纪律】先想清楚因果链再落笔：每条预测都要能说清「催化剂 → 传导路径 → 预期时点」三个环节；链条想不清楚的条目不要输出。\n` +
    `- 【券商反应时序先验】当预测对象是券商/投行/分析师对某公司的评级、目标价或盈利预测调整时，先自查反应时差（校准基准：站内 142 对真实「催化→券商反应」对账，63% 在催化后 7 天内发生、44% 在 3 天内、29% 在当天-次日）——默认给 0-7 天窗口；若给 7 天以上，须有明确延迟机制（调研/结案/会议日程等）并在 rationale 写明「为什么这次的券商反应不在 1 周内」；并购、私有化、监管审批类长链路（审批/交割本身耗时数月）是例外，不适用上述分布。时差是概率分布不是硬约束——按分布与本次具体机制自评，拿不准时宁可给 0-7 天保守窗口。\n` +
    `- 【可裁决 rubric 纪律】每条事件预测尽量带两个字段：resolutionSource（到期拿什么判：官方文件/数据发布/法院或选举委员会公告/交易所公告/公司公告，一句中文，≤80 字）与 falsification（什么情况算这条错了，一句中文，≤100 字）。没有可指认的公开裁决来源时，不要把它写成预测——宁可不输出；确实只能给情景的，把 resolutionSource 留空并在 rationale 用「情景：」开头。\n` +
    `- 【依据呈现纪律】rationale 必须写成一整句「根据 X，通常 Y，所以 Z」三段式因果链：根据＝催化剂事实（上文已有动态里真实发生的事），通常＝传导机制（这类事实通常如何推动事态或市场），所以＝预期落点（即本条 title 指向的结果）。依据可以少，但必须能说服人——宁可用一句话把因果链讲透，也不要罗列事实却看不出「所以」为什么成立；禁止「可能会」「不排除」「值得关注」这类没有传导链的空洞表述（与校准纪律一致：写不出因果链的条目就不输出）。例：「根据双方已进入最后阶段谈判，通常谈判收尾意味着协议大概率在数周内签署，所以预计 9 月中旬达成协议」。\n` +
    `- 【传导纪律】若依据了「产业链上游信号」「相关专题传导」或「公司要素摘要」，催化剂必须回到本专题自身可观察的事件落点（相关专题的动态不是本专题的事实，只能用作方向参考）。\n` +
    `- 【校准纪律】事件预测的长期命中率基线约 50%：只有当已有动态里存在明确催化剂信号（已宣布的时间表、进行中的谈判/诉讼/审批、可核验的日程）时才给出对应预测。仅凭"可能会""不排除"的泛化直觉，宁可返回空数组。\n` +
    `- 【依据纪律】每条预测必须带 evidenceEventIds 数组：从上文「已有动态」列表里选出支撑这条预测的事件 id（1-6 个）。只能选动态行首方括号 [..] 里出现过的事件 id，不得编造、改写或凭空推测；多条预测可以引用同一条事件（重叠合法）。动态列表非空时**没有明确依据就不输出这条预测**（服务端会拒收无依据条目，别浪费输出）；动态列表为空或只有 1-2 条时才可以输出空依据条目（会以「依据未记录」弱化展示）。\n` +
    (commodityAnchor
      ? `- 【价格锚纪律】价格类预测（突破/跌破某价位、价差扩大缩小等）必须以当前参考价为锚，预测目标不得与已知现状矛盾（当前价已高于目标价则预测已实现，不得输出；"跌破"同理不得把目标定在当前价之上）。\n`
      : '') +
    `- 【管理层优先纪律】若已有动态中包含公司管理层公开表态（战略、指引、资本配置、资产处置计划），该表态是最高优先级事实：凡与管理层公开表态相悖的预测一律不输出；不得用模型推测（如「通常巨额减值后管理层会剥离资产」）推翻管理层明确意图。无管理层表态时此条不适用。\n` +
    `- 【时间线纪律】依据事件分两类：\n` +
    `  ① 事实锚（财报/业绩预告/指引/合同/公告/监管决定等已发生的硬事实）——可作为依据引用，无 90 天限制；引用了超过 90 天的事实锚时，rationale 中标注「（历史事实锚）」。\n` +
    `  ② 事件类催化剂（进行中的谈判/诉讼/审批、传闻、市场动态）——只能引用近 90 天内的；更早的只能作「历史背景」写入传导段，不得作为 evidenceEventIds 的唯一依据。\n` +
    `  新旧无法区分时，宁可不出该预测。\n` +
    eventDayGuardBlock +
    `- 【历史催化剂禁区】历史并购要约、历史收购传闻、历史诉讼、历史合同、历史重组计划，即使出现在上文动态中，也只能作为背景写入传导段，不得作为当前催化剂的唯一依据。只有出现「当前已重启」「当前正在谈判」「当前收到新要约」「当前公司确认推进」等明确、日期晚于该历史事件且属于当前进行中状态的公开信息时，才允许作为催化剂；禁止从「以前被收购过/以前有过 PE 接触」推导「现在会再被收购」。\n` +
    `- 【事实/推断/预测三级分离】rationale 中「根据 X」的 X 必须是已有动态中的真实事件（附 id）；传导机制写「通常 Y」时必须显式写出该推断成立的关键假设；「所以 Z」是本条预测本身。三层混写、无法分辨哪层是事实哪层是推断的条目不输出。\n` +
    `- 【反面证据纪律】每条事件的 rationale 必须内嵌「反面证据：」段——一句话说明目前有哪些公开信息与该预测方向相反、或构成主要风险；确实没有就写「无明显反向信号」。四件套 = 支持证据（根据 X）+ 关键假设（通常 Y 成立的前提）+ 反面证据 + 主要风险，缺了反面证据段的条目不输出。\n` +
    // 篇幅纪律：与上一条 price 段同口径——prompt 目标字数必须 ≤ 服务端
    // 兜底上限（LIMITS.forecast.rationaleMaxChars 插值同一真源）。四件套完整性优先于篇幅。
    `- 【篇幅纪律】rationale 目标 ≤350 字（服务端按 ${LIMITS.forecast.rationaleMaxChars} 字兜底，超出部分截断并留「…」）——四件套齐全优先于篇幅：超长时压缩「通常 Y」的机制描述与修饰语，禁止删掉反面证据或关键假设来缩篇幅。\n` +
    `- 【自查清单】输出前对每条预测逐项自查：① 依据事件 id 是否有效且类别合规（事实锚可超 90 天，但须在 rationale 标注「（历史事实锚）」；事件催化剂须在近 90 天内）？② 是否把超 90 天的旧催化剂（谈判/诉讼/传闻/市场动态）当成了当前催化剂？③ 日期是否有已宣布日程/公告支撑，还是拍脑袋？④ 是否把推测写成了确定事实？⑤ 概率是否有据（还是挤 0.5/0.65 凑数）？⑥ 是否违背管理层公开表态？任一不过 → 该条不输出。证据不足且拿不准的条目，不输出比输出 low 更好（置信度只许 high/medium 的纪律不变）。\n` +
    `输出 JSON：{"events":[{"date":"YYYY-MM-DD","title":"...","rationale":"...","resolutionSource":"官方文件/数据发布/法院公告等或空串","falsification":"什么情况算错或空串","value":3,"confidence":"high|medium|low","pred_type":"calendar|result","date_sensitivity":"date_sensitive|date_insensitive","date_precision":"day|week|month","evidenceEventIds":["事件id"]}]}`
  // 预测核心升级：全站信任支柱单独走 DeepSeek pro 模型 + 大思考预算（旋钮在 limits.mjs；
  // model override 只作用于 DeepSeek 侧，Doubao 兜底维持现状）。其余调用点仍走 flash 控成本。
  // _llmJSON 仅为测试注入缝（生产调用不传，行为不变）。
  const out = await (_llmJSON ?? llmJSON)(system, user, undefined, {
    model: LIMITS.llm.predictionModel,
    maxTokens: LIMITS.llm.predictionMaxTokens,
    reasoningEffort: LIMITS.llm.predictionReasoningEffort,
  })
  const list = Array.isArray(out?.events) ? out.events : []
  const todayMs = +new Date(`${today}T00:00:00Z`)
  // 价值门 value=3 外部锚的 ticker 证据补查（试跑缺陷修复）：
  // tickerRuleCandidates 走静态种子（TICKER_RULES × TICKER_ENTITY_TERMS），FCX 等
  // 非白名单但已建实体的公司永远无法命中（实锤：「自由港麦克莫兰 Q3 财报预增」
  // 被 3→2 降档误杀，而它正是价值模型文档自己的锚例）。与全站链接裁决
  // （linkVerdict/buildDynamicEntityTerms）同口径补查动态词典：entities 表
  // name/name_zh/aliases（cron 每日回填，持续扩字典）。allSymbols 限定为 company
  // ticker——商品实体（SPOT-*）不参与 ticker 锚（防「氧化镝突破」靠商品词拿锚）。
  // 构建失败静默退回静态种子口径。
  let dynTickerDict = null
  let dynTickerSymbols = null
  if (usingNormalized()) {
    try {
      const entityRows = nodeDb().prepare(`SELECT ticker, name, name_zh, aliases FROM entities WHERE type = 'company' AND ticker IS NOT NULL`).all()
      dynTickerDict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
      dynTickerSymbols = entityRows.map((r) => r.ticker).filter(Boolean)
    } catch { /* 动态词典构建失败：value=3 锚退回静态种子口径 */ }
  }
  const clean = []
  for (const e of list) {
    const date = typeof e?.date === 'string' ? e.date.slice(0, 10) : ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+new Date(date))) continue
    if (+new Date(`${date}T00:00:00Z`) <= todayMs) continue // 只保留未来日期
    const title = String(e?.title ?? '').trim().slice(0, 80)
    if (!title) continue
    // 写路径硬闸：macro 下预测 claim 也不得带价格/涨跌语言（LLM 偶尔仍会出）。
    // 这里在候选归一化阶段丢弃；upsertForecastEvent 仍有落库防御（未来写路径）。
    if (isMacro() && isMacroRedlineText(title, e?.rationale, e?.resolutionSource)) {
      console.log(`[macro-gate] drop redline forecast claim: ${title.slice(0, 50)}`)
      continue
    }
    const predType = e?.pred_type === 'calendar' ? 'calendar' : 'result'
    // date_sensitivity 白名单收敛：默认 date_sensitive 容错；calendar 代码强约束兜底。
    const dateSensitivity = predType === 'calendar' ? 'date_sensitive' : (e?.date_sensitivity === 'date_insensitive' ? 'date_insensitive' : 'date_sensitive')
    // date_precision 白名单收敛（B-3）：calendar 代码强约束 day
    // （已宣布日期必然精确）；其余保留模型给的 week/month、非法值回落 day。
    // 修正前 date_insensitive 被一并强约束成 day——持续观察类预测的日期只作「预期最早」
    // 参考、不参与裁决，但**精度**是唯一诚实的时间承诺（推理原文「9月」「9月下旬」被写成
    // 具体日后，催化条按日倒计「5 天后」，与预测卡「持续观察→无固定日期不裁决」自相矛盾，
    // 盲测实锤 601728），故不再抹掉 week/month。
    const datePrecision = normalizeDatePrecision(predType, e?.date_precision)
    // 事件级 ticker 锚：静态种子（TICKER_RULES × TICKER_ENTITY_TERMS）∪ 动态词典
    // （entities name/name_zh/aliases）∪ 个股自身兜底（试跑缺陷修复）。
    // 兜底：普查显示 29%（97 家）tracked 公司无任何中文证据词（name_zh 空且静态种子
    // 无 CJK 词条），中文标题的财报/公司类预测永远拿不到 ticker 锚被 3→2 降档误杀——
    // 而个股页预测标题几乎必然涉及本公司，无需文本命中即可认定 story.tickers[0] 是
    // 有效锚（本轮 MRNA/CVX 4 条误杀实锤）。商品专题 kind='topic' 天然不适用。
    const evTickers = mergeTickersServer(
      tickerRuleCandidates({ title, summary: e?.rationale }),
      dynTickerDict ? evidenceTickersWith({ title, summary: e?.rationale }, dynTickerDict, dynTickerSymbols) : [],
      isStock && story.tickers?.[0] ? [story.tickers[0]] : [],
    ).slice(0, 5)
    // 内容价值 raw 字段透传给价值闸门（setStoryForecast 里 forecastContentValue 白名单
    // 收敛 + value=3 外部锚硬校验，只降不升；过门后锁定 contentValue/valueTotal）。
    const rawValue = Number(e?.value)
    clean.push({
      date,
      title,
      rationale: clampVisibleText(e?.rationale, LIMITS.forecast.rationaleMaxChars),
      // 可裁决 rubric——裁决来源 / 证伪条件；缺失留空，页面降级为情景。
      resolutionSource: clampVisibleText(e?.resolutionSource, 160),
      falsification: clampVisibleText(e?.falsification, 200),
      confidence: ['high', 'medium', 'low'].includes(e?.confidence) ? e.confidence : 'medium',
      predType, // 日历事实 vs 结果预测分流
      dateSensitivity,
      datePrecision,
      ...(Number.isInteger(rawValue) && rawValue >= 0 && rawValue <= 3 ? { value: rawValue } : {}),
      ...(evTickers.length ? { tickers: evTickers } : {}),
      // 依据事件透传（原样字符串化，白名单钳制在落库收口 setStoryForecast 统一做）
      ...(Array.isArray(e?.evidenceEventIds) && e.evidenceEventIds.length
        ? { evidenceEventIds: e.evidenceEventIds.slice(0, 6).map(String) }
        : {}),
    })
    if (clean.length >= 5) break
  }
  clean.sort((a, b) => a.date.localeCompare(b.date))
  // ── 语义级反幻觉复核──────────────────────────────────────────────
  // 生成输出后、落库前：六问逐条 keep/downgrade/remove（见 reviewForecastEvents）。
  // 空候选（模型没给事件）跳过，不烧复核调用。
  if (clean.length && LIMITS.forecast.reviewEnabled) {
    const reviewed = await reviewForecastEvents({ story, today, recent, managementBlock, candidates: clean, _llmJSON })
    if (reviewed.applied) {
      clean.length = 0
      clean.push(...reviewed.events)
    }
  }
  return { events: clean }
}
// ── 商品专题存在性保障（防复发，「商品实体必须有专题」）────────
// 根因：商品实体由 backfill-commodity-history.mjs 直写 entities，专题创建却在该脚本
// 预算门/中断保护之外——预算耗尽或进程中断时实体落库、专题漏建（曾致 SPOT-AL/W/GA/
// GE/IO/JM 六个实体事件线永远空；只让商品专题进 12h sweep 选题，建专题这步没人做）。
// 此处每日维护区内纯代码检查（不耗 LLM、不过预算门控）：每个 type='commodity' 且
// tracked=1 的实体都有 commodity-{ref} 专题，缺失即按 server/commodity-registry.mjs
// 建（无注册表条目的新品种用最小朴素回退）；新专题 lastRefreshed=0，下一个 tick 即
// 进 12h sweep 选题回填事件。对账/一次性补建可用 scripts/ensure-commodity-stories.mjs。
function ensureCommodityStories(state) {
  if (!usingNormalized()) return 0
  const db = nodeDb()
  const rows = db.prepare(`SELECT ref, name, name_zh FROM entities WHERE type='commodity' AND tracked=1 AND ticker IS NOT NULL`).all()
  const have = new Set((state.stories ?? []).map((s) => s.id))
  let created = 0
  for (const row of rows) {
    const id = `commodity-${row.ref}`
    if (have.has(id)) continue
    const entry = commodityEntryFor(row.ref) ?? { ref: row.ref, nameZh: row.name_zh || row.name || row.ref }
    const story = makeCommodityStory(entry)
    state.stories.push(story)
    have.add(story.id)
    created++
    console.log(`[maintenance] commodity story ensure: created "${story.title}" (${story.id}${entry?.story ? '' : '，注册表无条目·朴素回退'})`)
  }
  return created
}
// ── 宏观指数故事存在性保障（防复发）──────────────────
// 与 ensureCommodityStories 同模式：注册表驱动，「注册表有故事但库里没有」就补建。
// 纯代码（不耗 LLM、不过预算门控），12h 维护窗口内跑一次；建出的新专题
// lastRefreshed=0，下一个 tick 进 12h sweep 选题回填事件（macro 分支节奏）。
//
// ★ 判定一致性修复：macro 形态下软隐藏的 8 个 IDX（mode.mjs
//   HIDDEN_STORY_IDS）本来就被 assembleState 在读路径过滤掉，
//   `state.stories` 里永远没有它们 ⇒ 旧的 ensure 把「读面本来就不该有」当成「库里缺」，
//   每 12h 维护窗口把 8 个隐藏 IDX 补进内存并逐条打 created 日志（+1 条汇总）。
//   历史上这实际不落库（end-of-tick 外部写合并按 fresh 读面重建，未触及的补建项被丢弃；
//   即便某次整库写回落下，隐藏行也不在任何读面），纯日志噪音。
//   修复口径 = 修判定而非压日志：macro 下 ensure 的语义是「保障**当前读面可见**的专题存在」，
//   隐藏 IDX 在 macro 下不可见 ⇒ 不属于保障对象，直接跳过（无逐条日志、无内存注入）。
//   非 macro（full）行为逐字节不变：照旧补建隐藏 IDX，否则 full 形态读面会缺专题。
//   导出仅为进程内可直调验证（同 buildCheckpointPayload 先例）：行为零变化。
export function ensureMacroStories(state) {
  if (!usingNormalized()) return 0
  const have = new Set((state.stories ?? []).map((s) => s.id))
  const macroMode = isMacro()
  let created = 0
  for (const entry of MACRO_INDEX_STORIES) {
    if (!entry?.id || have.has(entry.id)) continue
    // macro 下隐藏 IDX 不参与 ensure（详见上方注释）。
    if (macroMode && isHiddenStoryId(entry.id)) continue
    const story = makeMacroStory(entry)
    state.stories.push(story)
    have.add(story.id)
    created++
    console.log(`[maintenance] macro story ensure: created "${story.title}" (${story.id}${entry.priceSymbol ? `, priceSymbol=${entry.priceSymbol}` : ', 无价格锚（不出价格预测）'})`)
  }
  return created
}
// ── 商品专题停更检查─────────────────────────────
// 为什么单列一项：商品专题停更的代价不是「少了几条新闻」，而是**该商品的上游注入通道
// 整条失效**——个股价格预测里那条「驱动资产·真价格」和上游信号都会退化成空/陈旧。
// 实证：黄金 SPOT-AU 专题事件流停在、白银 SPOT-AG 停在，正是金价
// 见顶回落、金矿股集体下挫的那两周，金矿股的预测输入里连一条金价新闻都没有。
// 纯代码零成本；只在 12h 维护窗口调用。告警按日节流（避免每次维护都发）。
const COMMODITY_STALE_ALERT_MS = 24 * 3600_000
let _lastCommodityStaleAlertAt = 0

/** @returns {Promise<Array<{ref:string, latest:string|null, days:number}>>} 停更清单（日志/告警用） */
export async function checkCommodityStoryFreshness({ maxAgeDays = 7 } = {}) {
  if (!usingNormalized()) return []
  let rows = []
  try {
    rows = nodeDb().prepare(`
      SELECT en.ref AS ref, MAX(substr(ev.date, 1, 10)) AS latest
      FROM entities en
      LEFT JOIN story_events se ON se.story_id = 'commodity-' || en.ref
      LEFT JOIN events ev ON ev.id = se.event_id
      WHERE en.type = 'commodity' AND en.tracked = 1
      GROUP BY en.ref
    `).all()
  } catch { return [] }
  const todayMs = Date.parse(`${meterToday()}T00:00:00Z`)
  const stale = []
  for (const r of rows) {
    const latest = /^\d{4}-\d{2}-\d{2}$/.test(String(r.latest ?? '')) ? String(r.latest) : null
    const days = latest ? Math.floor((todayMs - Date.parse(`${latest}T00:00:00Z`)) / 86400000) : 9999
    if (days >= maxAgeDays) stale.push({ ref: String(r.ref), latest, days })
  }
  stale.sort((a, b) => b.days - a.days)
  if (stale.length && Date.now() - _lastCommodityStaleAlertAt > COMMODITY_STALE_ALERT_MS) {
    _lastCommodityStaleAlertAt = Date.now()
    void notifyOpsError(
      'commodity story stale',
      new Error(`${stale.length} 个商品专题事件流停更 ≥${maxAgeDays} 天：${stale.slice(0, 6).map((s) => `${s.ref}=${s.days === 9999 ? '无事件' : `${s.days}天`}`).join('、')}`),
      { hint: '停更商品的上游注入通道失效：相关个股价格预测会失去「驱动资产·真价格」与上游信号，请检查该商品的 sweep 选题/检索源' },
    )
  }
  return stale
}

// ── 数据端点事件信源占位（缺URL闸）──────────────
// srv-div/srv-cal/srv-macro 三处旁路直写注入的事件来自 EODHD/日历公式数据端点，
// 没有新闻文章 URL（本应无，宁缺勿错）。新插入事件补一行 url='' 的数据源信源——
// 不产生 url IS NULL 行、也不留下「完全无 event_sources 行」的事件，db-doctor
// events-missing-url 指标（只计 NULL/无行）不再因 cron 注入而增长。
// 只对「本次真正插入」的事件补行（changes>0）：既有事件（含存量 87 条无行债）
// 不顺手改——存量归 -② 分批补抓，写路径闸不越界。
// sources 注册表行与 event_sources 行均 INSERT OR IGNORE 幂等（首写胜不覆盖）。
function ensureDataEventSource(db, eventId) {
  db.prepare(`INSERT OR IGNORE INTO sources (id, name, tier, score, note) VALUES (?, ?, ?, ?, ?)`)
    .run('srv-data', '数据同步（EODHD/同花顺 datapro）', 'official', 50, '行情/日历数据端点注入事件（除权除息/财股日历/宏观日历），非新闻文章，无独立文章 URL')
  db.prepare(`INSERT OR IGNORE INTO event_sources (event_id, source_id, url) VALUES (?, 'srv-data', '')`).run(eventId)
}
// ── 宏观日历注入───────────────────────────────
// FOMC/CPI/OPEC 日历事实进宏观故事时间线（design）
//   - 事件 id `srv-macro-{type}-{date}` INSERT OR IGNORE 幂等（fomc/cpi/opec；expiry
//     交割日不注入——纯规则日每 28 天一条会稀释叙事，只进 /api/macro/calendar）；
//   - story_events 链接：fomc→MACRO-FED；cpi/opec→MACRO-FED 与 MACRO-CN 各一份
//     （多对多允许一事件挂多故事，is_primary=1）；
//   - 窗口：未来 30 天（比 srv-cal 的 60 天短——宏观日历改期更常见，留出 FOMC 公开源
//     24h 探测刷新纠错空间）；
//   - origin 语义：与 srv-cal 同款「日历事实不参与命中率裁决」——裁决证据线按 id 前缀
//     srv-macro- 过滤（gradeEvidenceLines），generation 侧不受影响（模型仍可引用为依据）。
//   - 防 detach 与 srv-div/srv-cal 同款：旁路直写 + invalidateStateCache + 不置 changed；
//     同 tick 若因其他变更触发整库 persistState，其「重读库按专题合并」机制保留注入。
async function injectMacroCalendarEvents(db) {
  const todayStr = new Date().toISOString().slice(0, 10)
  const hiStr = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)
  const cal = await macroCalendarEvents({ db, days: 30 }).catch(() => null)
  if (!cal?.events?.length) return 0
  // fomc/cpi/opec 三类注入；expiry 排除（见函数头注释）
  const targets = cal.events.filter((e) => ['fomc', 'cpi', 'opec'].includes(e.type) && e.date >= todayStr && e.date <= hiStr)
  if (!targets.length) return 0
  const storyIdsFor = { fomc: ['MACRO-FED'], cpi: ['MACRO-FED', 'MACRO-CN'], opec: ['MACRO-FED', 'MACRO-CN'] }
  // ── 治本（FK时序bug）：link 前先保证父故事行在 DB ──────────────
  // 根因：同 tick 维护块 ①ensureMacroStories 只在内存 state.stories 补建 MACRO-*
  // 父故事，②本函数直写 story_events 时父行尚未落库（落库在 tick 末尾 persistState）
  // → FOREIGN KEY constraint failed（下 tick 自愈，但污染日志）。
  // 修复：不再依赖 tick 顺序——按注入目标查 stories 表，缺行旁路直写父行
  // （与 ensureMacroStories 同参：makeMacroStory 产物，仅 updatedByAgent 区分来源），
  // 落库后再 link。INSERT OR IGNORE 幂等；已有行跳过。注：tick 尾 persistState 会删
  // 不在 state.stories 的 DB 行，而 ensureMacroStories 同 tick 先补进内存，行径闭合。
  const needStoryIds = [...new Set(targets.flatMap((e) => storyIdsFor[e.type] ?? []))]
  const haveStoryIds = new Set(db.prepare(`SELECT id FROM stories`).all().map((r) => r.id))
  const insStory = db.prepare(`INSERT OR IGNORE INTO stories (id, kind, title, dek, status, urgency, position, pinned, tags, tickers, query, query_en, market_primary, started_at, last_refreshed_ms, next_refresh_in, updated_by_agent, created_at, updated_at) VALUES (?, 'topic', ?, ?, 'active', 3, 0, 0, ?, '[]', ?, ?, ?, ?, 0, 0, 'macro-calendar-inject', ?, ?)`)
  const nowIso = new Date().toISOString()
  let createdStories = 0
  for (const sid of needStoryIds) {
    if (haveStoryIds.has(sid)) continue
    const entry = macroEntryFor(sid)
    if (!entry) {
      console.log(`[maintenance] macro calendar inject: 父故事 "${sid}" 无注册表条目，跳过其 link（FK 风险已封闭）`)
      continue
    }
    const story = makeMacroStory(entry, { updatedByAgent: 'macro-calendar-inject' })
    insStory.run(sid, story.title, story.dek, JSON.stringify(story.tags), story.query ?? null, story.queryEn ?? null, story.marketPrimary ? 1 : 0, story.startedAt ?? null, nowIso, nowIso)
    createdStories++
  }
  if (createdStories > 0) console.log(`[maintenance] macro calendar inject: 父故事缺行旁路补建 ${createdStories} 个（目标 ${needStoryIds.join(', ')}）`)
  const ins = db.prepare(`INSERT OR IGNORE INTO events (id, date, title, summary, major, image_url, lat, lon, place, from_story_id, from_story_title, created_at, updated_at, enriched, keywords) VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, 1, NULL)`)
  const link = db.prepare(`INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at) VALUES (?, ?, 1, 'macro-calendar', ?)`)
  let inserted = 0
  for (const e of targets) {
    const eid = `srv-macro-${e.type}-${e.date}`
    const sourceLabel = e.source ? `（来源 ${e.source}）` : ''
    const title = e.title
    const summary = `日历事实：${e.title}（${e.date}${e.note ? `，${e.note}` : ''}）${sourceLabel}——确定性日程，非新闻事件，不参与预测命中率裁决。`
    const insRes = ins.run(eid, e.date, title, summary, new Date().toISOString(), new Date().toISOString())
    if (insRes.changes > 0) ensureDataEventSource(db, eid)
    for (const sid of storyIdsFor[e.type] ?? []) {
      if (link.run(sid, eid, new Date().toISOString()).changes > 0) inserted++
    }
  }
  return inserted
}
// ── 分析卡「已核实财务锚」块（forecast岗）────────────────────
// 盲测缺陷：基本面分析卡「财务状况」自述数据不足/信息冲突，而同一页面事件线里就有硬数字
// （五粮液 2026 中报归母净利 87.53 亿元；时间线另有 8.75 亿 / 776 亿两条错报把模型带偏）。
// 根因：分析 prompt 只喂最近 12 条事件的**标题**（无摘要、无数字）——中报数字根本没进 prompt。
// 治本：从该股事件线聚合含财务数字的公告/财报类事件 → 代码消歧 → 注入「已核实财务锚」块。
// 口径边界（务必保持）：纯代码零 LLM、只读不写、不改原事件；**不进预测 prompt**
// （预测走 forecastStoryEvents 的 golden 集，本块与预测/裁决/闸门口径无关）；抽不到数字 →
// 返回 ''，prompt 逐字节回到现状（诚实空态=分析自然写「数据不足」，不补任何误导句）。
// 财务事件门（事件级）：标题/摘要命中其一才进候选池（净利/营收/同比/分红/每股 + 同族词）。
const FIN_EVENT_RE = /净利|净利润|归母|营收|营业收入|营业额|同比|分红|派息|股息|每股|毛利率|现金流/
// 财务数字单位。顺序敏感：长单位必须排在短单位前（否则「亿元」被截成「亿」、「亿美元」被截成「亿」）。
// factor = 换算到「元/股」的倍率，只用于同组量级比较（不落库、不改展示单位）。
const FIN_UNIT_DEFS = [
  { re: '万亿元', unit: '万亿元', factor: 1e12, kind: 'money' },
  { re: '亿元', unit: '亿元', factor: 1e8, kind: 'money' },
  { re: '万元', unit: '万元', factor: 1e4, kind: 'money' },
  { re: '亿美元', unit: '亿美元', factor: 1e8, kind: 'money' },
  { re: '亿港元', unit: '亿港元', factor: 1e8, kind: 'money' },
  { re: '亿股', unit: '亿股', factor: 1e8, kind: 'shares' },
  { re: '万股', unit: '万股', factor: 1e4, kind: 'shares' },
  { re: '亿', unit: '亿元', factor: 1e8, kind: 'money' },
  { re: '万', unit: '万元', factor: 1e4, kind: 'money' },
  { re: '元', unit: '元', factor: 1, kind: 'money' },
  { re: '%', unit: '%', factor: 1, kind: 'percent' },
  { re: '股', unit: '股', factor: 1, kind: 'shares' },
]
// 裸「亿/万」后接汉字说明它是更长单位（万头/万吨/亿千瓦时/万份），不是「亿元/万元」——
// 否则「销售商品猪 703.0 万头」会被抽成 703 万元（实测审计误报源）。
// 货币/股数单位不在 QUANTITY_UNIT_ALLOWLIST（那是商品量化锚白名单）——本块用
// normalizeQuantities 的 extraUnits 参数按调用追加，不污染写路径白名单。
const FIN_EXTRA_UNITS = FIN_UNIT_DEFS.filter((d) => d.unit !== '%').map((d) => d.unit)
const FIN_QUANT_UNIT_ALT = FIN_UNIT_DEFS
  .map((d) => (d.re === '亿' || d.re === '万' ? `${d.re}(?![\\u4e00-\\u9fa5])` : d.re))
  .join('|')
const FIN_QUANT_RE = new RegExp(`(\\d[\\d,，]*(?:\\.\\d+)?)\\s*(${FIN_QUANT_UNIT_ALT})`, 'g')
const FIN_CLAUSE_SEP = /[，,；;。！？!?\n]/
const FIN_SENT_SEP = /[。！？!?\n]/
// 主体词（决定数字属于哪个指标组）：顺序敏感，profit 在前（「归母净利润」不能被收入族截走）。
const FIN_SUBJECT_RULES = [
  ['profit', /归母|净利润|净利|纯利|利润总额|亏损/],
  ['revenue', /营业收入|营收|营业额|销售收入|总收入|收入/],
  ['cashflow', /现金流/],
  ['eps', /每股收益|每股/],
  ['dividend', /分红|派息|股息/],
]
const FIN_YOY_RE = /同比|环比|增长|增|上升|上涨|涨|提升|下降|下滑|减少|降低|降|跌|回落/
// 方向（只对百分比有意义）：降向词优先（「同比下降 44%」不能被「增」类词截走）。
const FIN_DIR_DOWN_RE = /下降|下滑|减少|降低|降|跌|回落/
const FIN_DIR_UP_RE = /增长|增|上升|上涨|涨|提升/
// 亏损口径（货币值取负，否则「净亏损 156.2 亿元」会被读成盈利 156.2 亿元）
const FIN_LOSS_RE = /亏损|净亏|减亏|由盈转亏/
// 报告期（同指标不同报告期不能互判冲突：2026 中报 vs 2026 一季报 vs 2025 年报）。
const FIN_PERIOD_RULES = [
  ['h1', /半年报|半年度|中报|上半年|H1/i],
  ['q1', /一季报|一季度|Q1/i],
  ['q3', /三季报|三季度|Q3/i],
  ['q2', /二季报|二季度|Q2/i],
  ['q4', /四季报|四季度|Q4/i],
  ['fy', /年报|年度报告|全年|财年|FY/i],
]
const FIN_SUBJECT_LABEL = { profit: '净利润', revenue: '营业收入', cashflow: '经营现金流', eps: '每股收益', dividend: '分红' }
const FIN_PERIOD_LABEL = { h1: '中报', q1: '一季报', q2: '二季报', q3: '三季报', q4: '四季报', fy: '年报' }
// 信源 tier 序（公告/财报源 > 一般源）：official=官方/交易所公告，wire=通讯社，余为一般源。
const SOURCE_TIER_RANK = { official: 4, wire: 3, state_media: 2, mainstream: 1, osint: 0, rumor: -1 }

/** 标点从句切分（返回 [start, end) 区间数组）。 */
function finClauseSpans(text) {
  const spans = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (FIN_CLAUSE_SEP.test(text[i])) {
      if (i > start) spans.push([start, i])
      start = i + 1
    }
  }
  if (start < text.length) spans.push([start, text.length])
  return spans
}

/** 句子切分（句号/换行为界；主体继承的作用域）。 */
function finSentenceSpans(text) {
  const spans = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (FIN_SENT_SEP.test(text[i])) {
      if (i > start) spans.push([start, i])
      start = i + 1
    }
  }
  if (start < text.length) spans.push([start, text.length])
  return spans
}

/** 从一段文本抽取财务数字锚（零 LLM 纯函数，export 供离线单测/审计脚本同口径复用）。
 *  subject 判定：从句内取「数字前最近的主体词」（一句里并排多个指标时不会张冠李戴，
 *  实测「营业收入440.8亿元，开发物业营业额423.6亿元，净亏损156.2亿元」）；
 *  从句内无主体词时百分比继承前句主体（中文财报「同比增长X%」省略主语是常态），
 *  **货币/股数必须本从句显式出现主体词**（防「净利…，批价830元」把价格并进利润组）。
 *  返回 [{ value, unit, kind, factor, subject, yoy, raw, clause, base }]；base = value × factor。 */
export function extractFinancialQuantities(text) {
  const s = String(text ?? '')
  if (!s) return []
  const out = []
  // 主体继承只在**同一句**内生效（句号/换行为界）：跨句继承会把标题的「收入」带到
  // 下一句的销量增速上（实测「销量 703.0 万头、收入 92.54 亿元。当月销售…同比增长 0.42%」）。
  for (const [sa, sb] of finSentenceSpans(s)) {
    const sentence = s.slice(sa, sb)
    let lastSubject = null
    for (const [a, b] of finClauseSpans(sentence)) {
      const clause = sentence.slice(a, b)
    // 主体词位置表：数字取「最近的在前主体词」；从句无主体词则整体为 null。
    const kws = []
    for (const [subject, re] of FIN_SUBJECT_RULES) {
      const g = new RegExp(re.source, 'g')
      let mm
      while ((mm = g.exec(clause))) kws.push({ idx: mm.index, subject })
    }
    kws.sort((x, y) => x.idx - y.idx)
    // 主体词必须紧邻数字（≤14 字）：隔太远说明中间换了话题——实测「扣非净利润同比下滑25%
    // 应收账款半年增加215亿元」会把 215 亿元并进利润组（一句里两个不同科目）。
    const subjectAt = (pos) => {
      let best = null
      for (const k of kws) if (k.idx <= pos && pos - k.idx <= 14) best = k.subject
      return best ?? (kws.length && pos - kws[0].idx <= 14 ? kws[0].subject : null)
    }
    if (kws.length) lastSubject = kws[0].subject
    const isYoy = FIN_YOY_RE.test(clause)
    const isLoss = FIN_LOSS_RE.test(clause)
    FIN_QUANT_RE.lastIndex = 0
    let m
    while ((m = FIN_QUANT_RE.exec(clause))) {
      const value = Number(m[1].replace(/[,，]/g, ''))
      if (!Number.isFinite(value)) continue
      const def = FIN_UNIT_DEFS.find((d) => d.re === m[2])
      if (!def) continue
      const own = subjectAt(m.index)
      const subj = def.kind === 'percent' ? (own ?? lastSubject) : own
      if (!subj) continue // 无主体（价格/份数/融资金额等）不注入，防噪音
      // 「每 10 股派 4.15 元」是每股口径，脱离「10 股」上下文会误导（分红 4.15 元 ≠ 分红 4.15 亿）；
      // 分红组只收总额类货币值，股数类一律不收。
      if (/每\s*\d+\s*股/.test(clause)) continue
      if (subj === 'dividend' && def.kind !== 'money') continue
      // 百分比只收带方向/同比语境的（否则「营业收入 35%」会被读成营收=35%，实为占比/比率）。
      if (def.kind === 'percent' && !isYoy) continue
      // 方向进数值（不靠标签措辞）：降向百分比取负（「同比下降 44%」→ -44%）；
      // 亏损类货币取负（「净亏损 156.2 亿元」→ -156.2 亿元，否则会被读成盈利）。
      const negate = (def.kind === 'percent' && FIN_DIR_DOWN_RE.test(clause))
        || (def.kind === 'money' && subj === 'profit' && isLoss)
      const signed = negate ? -value : value
      // 值/单位过既有归一化闸（normalizeQuantities 契约：有限数、量级上限、单位白名单、
      // raw 截断）。货币/股数单位不在默认白名单，用 extraUnits 追加（**只对本调用生效**，
      // 写路径 events.quantities 的白名单不受影响）。
      const norm = normalizeQuantities([{ value: signed, unit: def.unit, raw: m[0] }], { max: 1, extraUnits: FIN_EXTRA_UNITS })
      if (!norm) continue
      out.push({
        value: norm[0].value, unit: norm[0].unit, kind: def.kind, factor: def.factor,
        subject: subj, yoy: def.kind === 'percent' && isYoy, raw: norm[0].raw, clause: clause.trim().slice(0, 40),
        dir: def.kind === 'percent' ? (FIN_DIR_DOWN_RE.test(clause) ? 'down' : FIN_DIR_UP_RE.test(clause) ? 'up' : '') : '',
        base: norm[0].value * def.factor,
      })
      }
    }
  }
  return out
}

/** 保留两位有效数字（吸收四舍五入误差：8.75 / 87.53 = 0.09997 → 0.10，仍算 0.1× 带内）。 */
function round2sig(x) {
  if (!Number.isFinite(x) || x <= 0) return x
  const f = Math.pow(10, Math.ceil(Math.log10(x)) - 2)
  return Math.round(x / f) * f
}

/** 组内消歧（零 LLM 纯函数，export 供离线单测/审计脚本同口径复用）。
 *  数值比较一律用绝对值（百分比可为负=降向，符号只进展示）：中枢取「同值出现 ≥2 次」的
 *  互证值，无互证则取中位数；带内 = round2sig(|值|/中枢) ∈ [0.1, 10]，带外判量级离群剔除。
 *  anchor = 带内离中枢最近者；并列依次比：该事件抽取到的锚数（信息完整度）→ 信源 tier →
 *  日期新者 → 值大者（确定性，无随机）。conflicts = 带内且偏离 ≥2×/≤0.5× 的其余值。 */
export function disambiguateFinancialGroup(items) {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return { anchor: null, conflicts: [], outliers: [] }
  const magOf = (x) => Math.abs(x)
  // 同值合并容差 1.5%：跨报道的舍入差异（81.77% vs 82%、87.53 vs 87.5）是同一个数，
  // 不能算「两个来源冲突」，也不能让它们各自 count=1 而破坏互证计数。符号不同不合并
  // （增 15% 与 降 42% 是两回事）。
  const uniq = []
  for (const it of list) {
    const hit = uniq.find((u) => Math.sign(u.base) === Math.sign(it.base)
      && Math.abs(u.base - it.base) <= Math.max(magOf(u.base), magOf(it.base)) * 0.015)
    if (hit) { hit.count++; hit.items.push(it) } else uniq.push({ base: it.base, count: 1, items: [it] })
  }
  const mags = uniq.map((u) => magOf(u.base)).sort((a, b) => a - b)
  const mid = mags.length % 2
    ? mags[(mags.length - 1) / 2]
    : (mags[mags.length / 2 - 1] + mags[mags.length / 2]) / 2
  const modes = uniq.filter((u) => u.count >= 2)
  let center = mid
  if (modes.length) {
    modes.sort((a, b) => b.count - a.count || Math.abs(Math.log10(magOf(a.base) / mid)) - Math.abs(Math.log10(magOf(b.base) / mid)))
    center = magOf(modes[0].base)
  }
  const dist = (base) => Math.abs(Math.log10(magOf(base) / center))
  const inBand = (base) => {
    const r = round2sig(magOf(base) / center)
    return r >= 0.1 - 1e-9 && r <= 10 + 1e-9
  }
  // 代表值：先取精度更高者（「81.77%」优于「82%」，「87.53亿元」优于「87.5亿元」），
  // 再按信息完整度/信源 tier/日期/值大者（确定性，无随机）。每条 uniq 都挂 rep 供展示。
  const rep = (u) => u.items.reduce((best, it) => {
    const score = (x) => [
      String(x.value).split('.')[1]?.length ?? 0,
      x.anchorCount ?? 0, x.tierRank ?? 0, x.evDate ?? '', magOf(x.base),
    ]
    const a = score(it); const b = score(best)
    for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] > b[i] ? it : best
    return a[4] >= b[4] ? it : best
  })
  for (const u of uniq) u.rep = rep(u)
  const band = uniq.filter((u) => inBand(u.base))
  const sorted = [...band].sort((x, y) => {
    if (Math.abs(dist(x.base) - dist(y.base)) > 1e-9) return dist(x.base) - dist(y.base)
    const rx = x.rep; const ry = y.rep
    if ((rx.anchorCount ?? 0) !== (ry.anchorCount ?? 0)) return (ry.anchorCount ?? 0) - (rx.anchorCount ?? 0)
    if ((rx.tierRank ?? 0) !== (ry.tierRank ?? 0)) return (ry.tierRank ?? 0) - (rx.tierRank ?? 0)
    if (rx.evDate !== ry.evDate) return String(ry.evDate ?? '').localeCompare(String(rx.evDate ?? ''))
    return magOf(y.base) - magOf(x.base)
  })
  const anchor = sorted[0] ?? null
  // 冲突=与锚值差 ≥2× 或 ≤0.5×（「量级不符」才有资格叫冲突；0.87× / 1.0× 这类同量级
  // 差异多为扣非口径/舍入，标成冲突是噪音）。偏离度降序，最离谱的排前面。
  const isConflict = (u) => {
    const r = round2sig(magOf(u.base) / (anchor ? magOf(anchor.base) : 1))
    return r < 0.5 || r > 2
  }
  const conflicts = sorted.slice(1).filter(isConflict).reverse()
  const outliers = uniq.filter((u) => !inBand(u.base))
  return { anchor, conflicts, outliers, center }
}

/** 「已核实财务锚」注入块。输入=该股事件线（story.events），输出=prompt 块字符串。
 *  抽不到数字 / 无认可主体 / 未规范化 → 返回 ''（调用方原样省略，prompt 逐字节不变）。
 *  tierRankOf: 可选 (eventId) => number，信源 tier 序（公告/财报源优先，仅用于并列裁决）。 */
export function buildFinancialAnchorBlock(events, { tierRankOf = null, maxAnchors = 5, maxConflicts = 3 } = {}) {
  const list = Array.isArray(events) ? events : []
  const cands = []
  for (const ev of list) {
    const text = `${String(ev?.title ?? '')}。${String(ev?.summary ?? '')}`
    if (!FIN_EVENT_RE.test(text)) continue
    // 同一事件内按值去重：标题与摘要常复述同一个数字，不去重会把「同值 ≥2」误判成
    // 跨事件互证（实测：8.75/776 各因标题+摘要重复被当成众数，把中枢顶到错值上）。
    const seen = new Set()
    const items = extractFinancialQuantities(text).filter((it) => {
      if (seen.has(it.base)) return false
      seen.add(it.base)
      return true
    })
    if (!items.length) continue
    const evDate = String(ev?.date ?? '').slice(0, 10)
    // 报告期：优先文本里的「20XX 年」，缺省用事件年份（跨年比较不串组）。
    const year = (text.match(/(20\d{2})\s*年/) ?? [])[1] ?? evDate.slice(0, 4)
    const period = (FIN_PERIOD_RULES.find(([, re]) => re.test(text))?.[0] ?? 'unknown') + '|' + year
    // 来源标注优先用报告名（「2026年半年度报告」），无则回退标题前缀——比裸标题可读且不会
    // 把数字截断（「…营收284.17亿元，同比增」）。
    const reportName = (text.match(/(20\d{2}\s*年\s*)?(半年度报告|半年报|中报|年度报告|年报|一季报|三季度报告|三季报|季度报告)/) ?? [])[0] ?? ''
    cands.push({ ev, evDate, period, items, reportName })
  }
  if (!cands.length) return ''
  // 分组：主体 × 类别 × 报告期；组内只保留「最近 7 天」的同一批披露（防跨季混判冲突）。
  const groups = new Map()
  for (const c of cands) {
    for (const it of c.items) {
      const key = `${it.subject}::${it.kind}::${c.period}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({
        ...it,
        evId: c.ev?.id ?? '', evTitle: String(c.ev?.title ?? ''), evDate: c.evDate, evReport: c.reportName,
        anchorCount: c.items.length,
        tierRank: tierRankOf ? Number(tierRankOf(c.ev?.id) ?? 0) : 0,
      })
    }
  }
  const rows = []
  for (const [key, items] of groups) {
    const [subject, kind, period] = key.split('::')
    const latest = Math.max(...items.map((it) => +new Date(it.evDate) || 0))
    const kept = items.filter((it) => latest - (+new Date(it.evDate) || 0) <= 7 * DAY_MS)
    const { anchor, conflicts, outliers } = disambiguateFinancialGroup(kept)
    if (!anchor) continue
    rows.push({ key, subject, kind, period, dir: kept[0]?.dir ?? '', latest, anchor, conflicts, outliers })
  }
  if (!rows.length) return ''
  // 同一指标（主体）只留最新报告期——「一季报净利 30 亿元 + 二季报同比 +57%」并列会让模型
  // 把两个报告期的数字混着用（跨期混算是财务分析最典型的错）。不同指标（净利/营收/分红）照常并存。
  const newestPeriodBySubject = new Map()
  for (const row of rows) {
    const prev = newestPeriodBySubject.get(row.subject)
    if (!prev || row.latest > prev.latest) newestPeriodBySubject.set(row.subject, row)
  }
  const keptRows = rows.filter((r) => r.period === newestPeriodBySubject.get(r.subject)?.period)
  const subjOrder = ['profit', 'revenue', 'cashflow', 'eps', 'dividend']
  const kindOrder = { money: 0, shares: 1, percent: 2 }
  keptRows.sort((a, b) => {
    const oa = subjOrder.indexOf(a.subject); const ob = subjOrder.indexOf(b.subject)
    if (oa !== ob) return (oa < 0 ? 99 : oa) - (ob < 0 ? 99 : ob)
    if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind]
    return String(b.anchor.rep?.evDate ?? '').localeCompare(String(a.anchor.rep?.evDate ?? ''))
  })
  const shown = keptRows.slice(0, Math.max(1, maxAnchors))
  const fmtNum = (v) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100))
  const labelOf = (row) => {
    const base = FIN_SUBJECT_LABEL[row.subject] ?? row.subject
    const period = row.period.split('|')[1] ?? ''
    const pLabel = period + (FIN_PERIOD_LABEL[row.period.split('|')[0]] ?? '')
    const pct = row.kind === 'percent' ? `${base}${row.anchor.rep?.yoy ? '同比' : ''}` : base
    return `${pct}${pLabel ? `（${pLabel}）` : ''}`
  }
  const shortTitle = (title) => {
    const t = String(title ?? '').replace(/\s+/g, ' ').trim()
    if (t.length <= 24) return t
    const cut = t.slice(0, 24)
    const at = Math.max(cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf('；'), cut.lastIndexOf(' '))
    return (at >= 12 ? cut.slice(0, at) : cut) + '…'
  }
  const sourceOf = (u) => {
    const rep = u.rep
    const date = String(rep?.evDate ?? '').slice(5)
    if (u.count >= 2) return `${date} 等 ${u.count} 条`
    return `${date} ${rep?.evReport || shortTitle(rep?.clause || rep?.evTitle)}`
  }
  const lines = shown.map((row) => `- ${labelOf(row)}：${fmtNum(row.anchor.rep.value)}${row.anchor.rep.unit}（来源：${sourceOf(row.anchor)}）`)
  const conflicts = []
  for (const row of shown) {
    for (const c of row.conflicts.slice(0, Math.max(0, maxConflicts - conflicts.length))) {
      const ratio = Number(round2sig(Math.abs(c.base) / Math.abs(row.anchor.base)).toFixed(2))
      conflicts.push(`「${labelOf(row)} ${fmtNum(c.rep.value)}${c.rep.unit}」（${ratio}×）`)
    }
    if (conflicts.length >= maxConflicts) break
  }
  const head = '【已核实财务锚】以下数字来自站内时间线（公告/财报类事件），经代码聚合与量级校验，可直接引用：'
  const tail = conflicts.length
    ? `\n冲突提示：另有报道${conflicts.join('、')}，与已核实值量级不符——多个来源数字冲突时，以量级/单位校验后择一为准并注明；引用财务数字一律以上面「已核实」行为准，不得据本块推算未列出的数字。`
    : '\n本块数字仅来自站内时间线，不得据其推算未列出的数字。'
  return `${head}\n${lines.join('\n')}${tail}`
}

/** 事件 id → 信源 tier 序（公告/财报源优先，仅用于并列裁决；读失败返回 null=不参与裁决）。 */
function sourceTierRankOf(db, eventIds) {
  const ids = (eventIds ?? []).filter(Boolean)
  if (!ids.length) return null
  try {
    const rows = db.prepare(
      `SELECT es.event_id, s.tier FROM event_sources es JOIN sources s ON s.id = es.source_id
       WHERE es.event_id IN (${ids.map(() => '?').join(',')})`
    ).all(...ids)
    const rank = new Map()
    for (const r of rows) rank.set(r.event_id, Math.max(rank.get(r.event_id) ?? -99, SOURCE_TIER_RANK[r.tier] ?? 0))
    return (id) => rank.get(id) ?? 0
  } catch { return null }
}

// ── 个股基本面分析（贝莱德式）：行业现状 / 竞争格局 / 上下游利润池 / 核心资产风险 /
// 财务状况 / 地缘与市场敏感性。cron 每周刷新一轮，展示在个股页预测框顶部。
// prompt 与各节定义集中在 prompts.mjs（ANALYSIS_SECTIONS / analysisPrompt）。
async function analyzeStockEntity(story, { _llmJSON } = {}) {
  const ticker = story.tickers?.[0] ?? ''
  const company = String(story.title ?? '').replace(/（.*?）个股动态$/, '') || ticker
  const recent = [...(story.events ?? [])]
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .slice(0, 12)
    .map((ev) => `- ${String(ev.date).slice(0, 10)} ${ev.title}`)
    .join('\n')
  // 公司要素摘要注入（延伸）：与 forecast 路径同源同渲染（factorsPrompt），
  // 只改组装不改渲染逻辑；无要素票 / factorInjectEnabled 关 / 未规范化库时静默省略（降级不报错）。
  // 分析是长文场景，要素块 token 预算放宽（≤600，见 prompts.mjs factorsPrompt 单类一行式）。
  let factors = null
  if (ticker && usingNormalized() && LIMITS.forecast.factorInjectEnabled) {
    factors = readCompanyFactors(nodeDb(), ticker)
  }
  // 核实财务锚：把该股事件线里已有的财务数字聚合消歧后注入分析 prompt
  // （此前 prompt 只有事件标题，中报数字进不去 → 「财务状况」自述数据不足/被错报带偏）。
  // 只读、零 LLM、不改 story.events；抽不到数字返回 ''（prompt 逐字节不变）。信源 tier 序
  // 只为并列裁决服务，查库失败静默降级（不参与裁决，主路径照常）。
  let anchors = ''
  try {
    anchors = buildFinancialAnchorBlock(story.events ?? [], {
      tierRankOf: usingNormalized() ? sourceTierRankOf(nodeDb(), (story.events ?? []).map((e) => e?.id)) : null,
    })
  } catch (err) {
    anchors = ''
    console.log(`[analysis] financial anchors 构建失败（非致命，跳过注入）：${err.message}`)
  }
  // _llmJSON 仅为测试注入缝（生产调用不传，行为不变）——与 forecastStoryEvents / gradeStoryPredictions 同款。
  const out = await (_llmJSON ?? llmJSON)(ANALYSIS_SYS, analysisPrompt({ company, ticker, tags: story.tags, recent, factors: factors ?? null, anchors }))
  const sec = out?.sections ?? {}
  const sections = []
  for (const [key, title] of ANALYSIS_SECTIONS) {
    // 上限是病态输出兜底（prompt 要求「每节 60-120 字」，生产实测最长 191 字 → 300 不裁
    // 合规输出）；超限留可见「…」（原为静默 slice）。
    const text = clampVisibleText(sec[key], LIMITS.analysis.sectionMaxChars)
    if (text) sections.push({ key, title, text })
  }
  if (!sections.length) throw new Error('analysis returned no sections')
  return {
    at: new Date().toISOString(),
    // summary prompt 要求 ≤80 字；生产实测最长 121 字 → 200 不裁合规输出（同上，超限留「…」）。
    summary: clampVisibleText(out?.summary, LIMITS.analysis.summaryMaxChars),
    sections,
  }
}
// ── 晨间简报：为被收藏的票生成每日异动摘要 ──────────────────────────────────
// 挑选规则全部代码化（major 新事件 / 7 日内催化剂 / 新复盘结论 / 行情 ±3%），LLM 只负责
// 把事实压缩成中文短句——规则可测、措辞好看、不会因 LLM 自由发挥产生噪音条目。
// 邮件推送预留接口（BRIEF_EMAIL_* 未接线），当前只做网页端展示 + 浏览器通知。
async function generateMorningBrief(state) {
  const watched = new Set()
  for (const r of nodeDb().prepare(`SELECT tickers FROM watchlists`).all()) {
    for (const t of JSON.parse(r.tickers ?? '[]')) watched.add(t)
  }
  if (!watched.size) return { tickers: 0, items: 0 }
  const today = meterToday()
  const nowMs = Date.now()
  const in7d = new Date(nowMs + 7 * 24 * 3600_000).toISOString().slice(0, 10)
  const items = {}
  const quotes = await fetchQuotes([...watched], { names: false }).catch(() => [])
  const quoteBy = new Map((quotes ?? []).map((q) => [q.symbol, q]))
  for (const story of state.stories ?? []) {
    if (storyKindOf(story) !== 'stock') continue
    const ticker = story.tickers?.[0]
    if (!ticker || !watched.has(ticker)) continue
    const facts = []
    for (const ev of story.events ?? []) {
      if (ev.major && nowMs - +new Date(ev.date) < 24 * 3600_000) facts.push(`重大动态：${ev.title}`)
    }
    for (const e of story.forecast?.events ?? []) {
      if (e.date && e.date >= today && e.date <= in7d) facts.push(`临近催化剂：${e.date} ${e.title}`)
    }
    for (const g of story.forecast?.graded ?? []) {
      if (g.verdict?.gradedAt && nowMs - +new Date(g.verdict.gradedAt) < 48 * 3600_000) {
        facts.push(`预测复盘：曾预计 ${g.date}「${g.title}」—— ${g.verdict.status === 'hit' ? '命中' : '未中'}（${g.verdict.note ?? ''}）`)
      }
    }
    const q = quoteBy.get(ticker)
    if (q?.changePct != null && Math.abs(q.changePct) >= 3) facts.push(`行情异动：${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}%`)
    if (facts.length) items[ticker] = { facts: facts.slice(0, 5), quote: q?.price != null ? { price: q.price, changePct: q.changePct } : null }
  }
  // LLM 只压缩措辞（无事实时可跳过——没有异动的日子简报就为空）
  const entries = Object.entries(items)
  if (entries.length) {
    const input = entries.map(([t, it]) => `${t}:\n${it.facts.map((f) => `- ${f}`).join('\n')}`).join('\n')
    try {
      const out = await llmJSON(BRIEF_SYS, briefPrompt({ input }))
      for (const [t, v] of Object.entries(out?.items ?? {})) {
        if (items[t] && typeof v?.summary === 'string' && v.summary.trim()) {
          // 晨报摘要用户可见（WatchlistPanel ← /api/brief/morning）：上限 120 字是「一两句话」
          // 预算，超限留可见「…」（原为静默slice）。
          items[t].summary = clampVisibleText(v.summary, 120)
          items[t].level = v.level === 'high' ? 'high' : 'normal'
        }
      }
    } catch (err) {
      console.log(`[brief] LLM 压缩失败（保留原始事实）: ${err.message}`)
    }
  }
  const day = today
  nodeDb().prepare(`INSERT INTO morning_briefs (day, payload, created_at) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET payload=excluded.payload, created_at=excluded.created_at`)
    .run(day, JSON.stringify({ items }), new Date().toISOString())
  return { tickers: watched.size, items: entries.length }
}
// 国内商品期货主力连续（新浪 hq.sinajs.cn，nf_ 前缀）。与前端 src/data/quotes.ts 的
// COMMODITY_QUOTES 里 nf_ 项同口径；cron 每日收盘后抓一次落 commodity_market（旁路，
// 不耗 LLM、不过预算门控）。国际期货（GC=F 等）走 Yahoo，不落库（任务范围仅 nf_ 国内）。
const COMMODITY_FUTURE_SYMBOLS = ['nf_JM0', 'nf_J0', 'nf_I0', 'nf_RB0', 'nf_LC0', 'nf_SI0', 'nf_ZN0']
// cron 每日行情预刷（治本三件套之一）：改为行情管线
// server/market-sync.mjs 的快照批刷子集 runMarketSyncDaily——与
// scripts/sync-market-data.mjs 同源同口径：tracked 个股 3 只/批 fetchRecentBars +
// mergeBars 累积 + snapshotFromBars 推导收盘价快照（每日 mergeBars 累积语义不变，
// 90 日窗口靠每日累积自然加深）。EODHD 主源 1 call/只（datapro 两级兜底在
// market-sync.mjs 内部）。失败进持久化清单（market-sync-failures.json，7 天冷却
// 自动重试，HST.AX 这类 4003 永久失败可查、不再每日烧配额、不再靠人发现）；
// 预算派生制：快照份额 = tracked 数 + 余量（market-sync.mjs
// 的 snapshotBudgetFor），每日全覆盖；env 显式 >0 仍可收紧，收紧时超预算顺延明天。
// 全量管线（快照 + 无历史个股全历史补齐）由 scripts/sync-market-data.mjs 承担。
async function refreshStockMarketDaily() {
  if ((!EODHD_KEY && !DATAPRO_KEY) || !usingNormalized()) return null
  return runMarketSyncDaily(nodeDb())
}
// ── 分红轮巡双时点（「分红日历加收盘后」）──────────────
// 时点 = limits.cron.dividendSyncSlotHoursBj（北京/香港时间的小时数，默认 [6, 22.5]；
// **支持半小时刻度**——小数按「当日分钟数」参与比较，22.5 → 22:30）。
// **与服务器时区无关**：用 Intl 取 UTC+8 墙钟（沪/深/港同区、无 DST），再经本文件既有
// 的 tzOffsetMs 换算回 UTC 瞬时（不新增第二套时区工具）。
// dividendRoundSlot 返回最近一个【已到达】的时点 { at, iso, hour, label }；无配置或
// 配置非法 → null（调用方退回旧的「距上轮完成满 24h 开一轮」滚动口径）。
const DIVIDEND_SLOT_IANA = 'Asia/Shanghai'
export function dividendRoundSlot(now = Date.now(), hours = LIMITS.cron.dividendSyncSlotHoursBj) {
  const mins = [...new Set((hours ?? [])
    .map((h) => (typeof h === 'string' ? h.trim() : h))
    .filter((h) => h !== '' && h != null) // '' / null 不是「0 点」，是「没配」——别静默变午夜轮
    .map((h) => Number(h))
    .filter((h) => Number.isFinite(h) && h >= 0 && h < 24)
    .map((h) => Math.round(h * 60)))] // 小数小时 → 当日分钟数（22.5 → 1350）；取整防浮点
    .sort((a, b) => a - b)
  if (!mins.length) return null
  const t = new Date(now)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DIVIDEND_SLOT_IANA, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(t)
  const g = (k) => Number(parts.find((x) => x.type === k)?.value ?? 0)
  const y = g('year'); const mo = g('month'); const d = g('day')
  const nowMin = g('hour') * 60 + g('minute')
  let dayMs = Date.UTC(y, mo - 1, d)
  let m = null
  for (const cand of mins) if (cand <= nowMin) m = cand
  if (m == null) { m = mins[mins.length - 1]; dayMs -= 86400000 } // 当日尚无时点到达 → 取昨日最后一个
  const at = dayMs - tzOffsetMs(DIVIDEND_SLOT_IANA, t) + m * 60_000
  const iso = new Date(at).toISOString()
  // label 用北京本地日（≠ iso 的 UTC 日：06:00+08 = 前一日 22:00Z）——日志/台账的「哪一轮」锚
  const dayD = new Date(dayMs)
  const ymd = `${dayD.getUTCFullYear()}-${String(dayD.getUTCMonth() + 1).padStart(2, '0')}-${String(dayD.getUTCDate()).padStart(2, '0')}`
  const pad = (n) => String(n).padStart(2, '0')
  return { at, iso, hour: m / 60, label: `${ymd}T${pad(Math.floor(m / 60))}:${pad(m % 60)}+08:00` }
}

// 轮次判据（纯函数，单测锚）：due = 是否该开轮；anchorIso = 本轮锚点——`checked[ticker]
// < 锚点` 即本轮的待查票（同一轮内每 tick 同一锚点 → 已查过的票天然不再入选，轮内幂等）。
//   · 有固定时点：锚点 = 最近时点；`lastRoundAt >= 锚点` 即本轮已跑完 → 同一时点不重开；
//     停机错过时点/改时点后，锚点自然前移（既不漏整轮，也不重复跑已完成的轮）。
// · 无时点配置（[]）：退回前的滚动口径——距上轮完成满 24h 开轮，
//     锚点 = now-24h（与旧 cutoff 完全一致，行为零变化）。
export function dividendRoundState(ledger = {}, now = Date.now(), hours = LIMITS.cron.dividendSyncSlotHoursBj) {
  const last = ledger.lastRoundAt ? +new Date(ledger.lastRoundAt) : null
  const slot = dividendRoundSlot(now, hours)
  if (slot) return { due: last == null || last < slot.at, anchorIso: slot.iso, slot }
  return { due: last == null || now - last > 24 * 3600_000, anchorIso: new Date(now - 24 * 3600_000).toISOString(), slot: null }
}

// 轮次日志/统计（进程内，**不参与判据**——判据全在 dividend-sync.json）：slotKey →
// { inserted, ticks, beganAt }。重启后同一轮重开一行 start（日志层去重的代价，无妨）。
const _divSyncRoundOpen = new Map()

// CN 休市表过期告警「每天一次」的进程内标记（市场本地日；重启后重打一行，无妨）
let _cnHolidayWarnDay = null

// 分红轮巡一轮（runServerCron 的「非 LLM 每日维护」区每 tick 调一次）。判据/锚点见
// dividendRoundState：**同一轮内每 tick 同一锚点** → 已查过的票不再入选（轮内幂等）；
// 全库查完写 lastRoundAt（> 锚点）关轮 → 同一时点不重开；改时点/停机跨轮时锚点自然
// 前移（不漏整轮、不重复跑）。时点、成本、实证与设计理由见调用点注释（限流实测：
// 瞬时 ~132-242 rpm，远低于 EODHD 1200 rpm；整轮 ~544 calls × 2 轮/天）。
// 返回 null = 未开轮/不在管辖（旧口径/磁盘损坏等）；否则 { slot, due, checked, inserted,
// universe, remaining }——供日志与测试断言（无副作用除 events/event_entities 写入 +
// dividend-sync.json 落盘 + invalidateStateCache）。
export async function runDividendSync({ now = Date.now(), onlyKind = null } = {}) {
  if (onlyKind || !usingNormalized()) return null
  const DIVIDEND_SYNC_BATCH = LIMITS.cron.dividendSyncBatch
  const divSyncPath = process.env.BLUE_LINE_DIVIDEND_SYNC_FILE ?? join(__dirname, 'dividend-sync.json')
  let divSync
  try {
    divSync = readJsonLedger(divSyncPath, { checked: {}, lastRoundAt: null })
  } catch (err) {
    console.log(`[cron] dividend sync 台账损坏，本轮跳过（非致命）：${err.message}`)
    return null
  }
  const round = dividendRoundState(divSync, now)
  if (!round.due) return null
  const anchorIso = round.anchorIso
  const slotKey = round.slot ? round.slot.label : null // null = 旧滚动口径（无时点配置）
  const slotTag = slotKey ?? 'rolling-24h'
  const checked = divSync.checked ?? {}
  const universe = nodeDb().prepare(`SELECT ref, ticker, name, name_zh FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`).all()
    .filter((r) => isCoreMarketTicker(r.ticker))
  const dueAll = universe.filter((r) => !checked[r.ticker] || checked[r.ticker] < anchorIso)
  const pending = dueAll.slice(0, DIVIDEND_SYNC_BATCH)
  const lo = new Date(now - 3 * 86400000).toISOString().slice(0, 10)
  const hi = new Date(now + 30 * 86400000).toISOString().slice(0, 10)
  const ins = nodeDb().prepare(`INSERT OR IGNORE INTO events (id, date, title, summary, major, image_url, lat, lon, place, from_story_id, from_story_title, created_at, updated_at, enriched, keywords) VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?, 1, NULL)`)
  const link = nodeDb().prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'corporate-action')`)
  let inserted = 0
  if (pending.length === 0) {
    // 全库查完：关轮（lastRoundAt > 锚点 → 同一时点不再开轮）。
    divSync.lastRoundAt = new Date(now).toISOString() // 用 tick 的 now（与锚点同钟，可测）
    const st = _divSyncRoundOpen.get(slotKey)
    if (st) {
      _divSyncRoundOpen.delete(slotKey)
      console.log(`[cron] dividend sync: round done slot=${slotTag} checked=${universe.length}/${universe.length} (+${st.inserted} events) elapsed=${((now - st.beganAt) / 60000).toFixed(1)}min ticks=${st.ticks}`)
      // 首见分布仪器：22:30 时点的依据是「港股日频 bar 21:10-22:01 上架」
      // 的**同厂商推断**（不是 /div/ 端点实测）。这条日志把推断变成可观测：列出本轮新写入的
      // srv-div 行的写入时刻（= 首次见到该行的时刻，北京时）——部署后看两周：若新行集中
      // 落在 22:3x（22:30 轮），说明源端确实在 18:00 之后上架、22:30 赚到了；若新行几乎只落在
      // 06:0x（06:00 轮），说明上架在 22:30 之后、时点还该再往后（或合并成一轮）。零额外调用。
      // 计数取自轮内内存账（st.newRowTimes，逐行按写入时刻采集）——不用 SQL 时间窗，
      // 免掉「tick 的 now 与 created_at 不同钟」的边界漏计。
      if (st.newRowTimes.length) {
        const hmOf = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso))
        const byHour = {}
        for (const iso of st.newRowTimes) { const h = hmOf(iso).slice(0, 2); byHour[h] = (byHour[h] ?? 0) + 1 }
        const dist = Object.entries(byHour).sort().map(([h, n]) => `${h} 时 ${n} 条`).join('，')
        const sorted = [...st.newRowTimes].sort()
        console.log(`[cron] dividend sync: 首见分布（本轮新增 ${st.newRowTimes.length} 条 srv-div 行，北京时 ${hmOf(sorted[0])}–${hmOf(sorted.at(-1))}）：${dist}`)
      }
    }
  } else {
    let st = _divSyncRoundOpen.get(slotKey)
    if (!st) {
      st = { inserted: 0, ticks: 0, beganAt: round.slot ? round.slot.at : now, newRowTimes: [] }
      _divSyncRoundOpen.set(slotKey, st)
      console.log(`[cron] dividend sync: round start slot=${slotTag} due=${dueAll.length}/${universe.length} anchor=${anchorIso} batch=${DIVIDEND_SYNC_BATCH}/tick`)
    }
    st.ticks++
    // 进度行：每跨过一个 100 只刻度打一行（无状态推导，重启不重复计数）
    const doneBefore = universe.length - dueAll.length
    const doneAfter = doneBefore + pending.length
    if (Math.floor(doneAfter / 100) > Math.floor(doneBefore / 100)) {
      console.log(`[cron] dividend sync: slot=${slotTag} progress ${doneAfter}/${universe.length}`)
    }
    for (const ent of pending) {
      try {
        const d = await fetchDividends(ent.ticker)
        if (d.ok) {
          const recents = (d.dividends ?? []).filter((x) => x.exDate >= lo && x.exDate <= hi)
          if (recents.length) {
            const name = (ent.name_zh || ent.name || ent.ticker).trim()
            const storyId = stockStoryId(ent.ticker)
            for (const x of recents) {
              const eid = `srv-div-${ent.ticker}-${x.exDate}`
              // 金额走展示口径 formatDividendValue——
              // ≥1 的派息四舍五入到 2 位小数（provider 高精度值如 1.3798871 → 1.38；
              // 旧行为直接拼原始值），<1 的保留至多 4 位（0.1223 HKD 不被压成 0.12）。
              // 口径修正（provider 两位近似 vs 官方最终）在数据行由更正脚本落实，
              // 本处只统一显示形。
              const amt = formatDividendValue(x.value) || String(x.value)
              const title = `${name}派息：每股 ${amt} ${x.currency}，除净日 ${x.exDate.slice(5)}`
              const summary = `${name}（${ent.ticker}）${x.exDate} 除净，每股派息 ${amt} ${x.currency}${x.paymentDate ? `，支付日 ${x.paymentDate}` : '，支付日待定'}。`
              const writeIso = new Date().toISOString() // 写入时刻（= 首见时刻）；下面 log 仪器按它统计
              const insRes = ins.run(eid, x.exDate, title, summary, storyId, `${name}个股动态`, writeIso, writeIso)
              if (insRes.changes > 0) {
                ensureDataEventSource(nodeDb(), eid)
                st.newRowTimes.push(writeIso) // 首见分布仪器：只记真正新写入的行
              }
              if (link.run(eid, ent.ticker).changes > 0) inserted++
              // 同事实互斥告警：日历行入库前对该票近
              // ±45 天既有事件做同事实探测（分红/研报类主题 + 数值或日期冲突）。
              // **只告警不处置**（合并/改写需确认）——BHP 实锤：08/25 新闻
              // 「9月4日除息 1.98 USD」与 09-03 官方日历行并存互斥，此前无人发现。
              if (insRes.changes > 0) {
                try {
                  const winLo = new Date(+new Date(`${x.exDate}T00:00:00Z`) - 45 * 86400000).toISOString().slice(0, 10)
                  const winHi = new Date(+new Date(`${x.exDate}T00:00:00Z`) + 45 * 86400000).toISOString().slice(0, 10)
                  const nearRows = nodeDb().prepare(`
                    SELECT e.id, e.date, e.title, e.summary FROM event_entities ee JOIN events e ON e.id = ee.event_id
                    WHERE ee.entity_ref = ? AND e.date >= ? AND e.date <= ? AND e.id <> ?`).all(ent.ticker, winLo, winHi, eid)
                  const conflicts = sameFactConflicts({ id: eid, date: x.exDate, title, summary }, nearRows)
                  for (const c of conflicts) {
                    console.log(`[same-fact] ${ent.ticker} 日历行 ${eid} 与既有事件疑似同事实互斥（${c.theme}/${c.reason}，相隔 ${c.days} 天）：${c.date} "${c.title}"`)
                  }
                } catch (err) {
                  console.log(`[same-fact] 探测失败（非致命）：${err?.message ?? err}`)
                }
              }
            }
          }
        }
      } catch (err) {
        console.log(`[cron] dividend sync "${ent.ticker}" failed (non-fatal): ${err.message}`)
      }
      checked[ent.ticker] = new Date(now).toISOString() // 查询失败也记（下一轮重试），与锚点同钟
    }
    st.inserted += inserted
  }
  divSync.checked = checked
  try { writeJsonLedgerAtomic(divSyncPath, divSync) } catch (err) { console.log(`[cron] dividend sync 进度写盘失败（非致命）：${err.message}`) }
  if (inserted > 0) {
    invalidateStateCache()
    console.log(`[cron] dividend sync: +${inserted} 分红事件注入时间线`)
  }
  return { slot: slotKey, due: true, checked: Object.keys(checked).length, inserted, universe: universe.length, remaining: dueAll.length - pending.length }
}

// ── 收盘探测：每日维护区的纯代码收盘 bar 探测 ──────
// EOD 数据一天一根 bar，高频重拉无意义——各市场收盘后每 30min 探测当日新 bar，
// 出现即 mergeBars + 快照落库（无 LLM、不过预算门控），全部出现后当日窗口停止。
// 调用点：runServerCron 每日维护区（非 onlyKind，且不受 LLM 高峰全停影响——
// 与 stock/commodity 预刷同级）。探测游标按「市场|IANA 本地日」记入
// state.meta.serverCron.lastEodCloseProbe（随 state 持久化，重启不丢）。
// 目标只覆盖核心市场（CN/HK/AX 三窗）；每窗口每票封顶 maxProbesPerWindow 次
// （市场级 maxProbes 可覆写单个市场的窗口长度，见 limits 的 CN 条注释）。
export function probeDueMarkets(now) {
  const cfg = LIMITS.marketSync.eodCloseProbe
  const due = []
  for (const [suffix, m] of Object.entries(cfg.closeTimes)) {
    const closedAfter = marketLocalMinutes(now, m.iana) >= m.closeHour * 60 + m.closeMinute
    const day = marketLocalDay(now, m.iana)
    if (!closedAfter) continue // 未收盘：不探测
    const closeAtUtc = Date.UTC(
      Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)),
      m.closeHour, m.closeMinute,
    ) - tzOffsetMs(m.iana, now)
    const maxProbes = Math.max(1, Number(m.maxProbes ?? cfg.maxProbesPerWindow))
    const deadlineUtc = closeAtUtc + maxProbes * cfg.intervalMinutes * 60_000
    if (now.getTime() > deadlineUtc) continue // 窗口超时（收盘后 maxProbes×间隔）：当日探测停止
    due.push({ suffix, ...m, day })
  }
  return due
}

// ── 非交易日闸（收敛循环余项）────────────────────────
// 背景：探测此前只判「已收盘 + 未超窗」，不判周末/节假日——非交易日上游永远不会有当日
// bar，三个市场把整个窗口轮空（每市场每天 ~maxProbes+1 轮 × 该市场 tracked 数，实测
// 合计 ~7.9k calls/天，见 probeEodCloseBars 实测表），纯白烧配额。
// 判据全部复用既有来源，**不新造第二套日历**（多一套就一定漂移）：
//   · 周末 = 该市场 IANA 本地星期（与 market-cache.mjs marketStateFor 的周末判定同口径）；
//   · 节假日 = marketIsOnHoliday（EODHD /exchange-details，7 天缓存）——即 eodLive 盘中
// 刷新此后已在用的那一份日历与缓存，两处同源；holidaysEnabled=0 时一并
//     停用（一个开关管「用不用 EODHD 交易日历」，避免半开状态）；
// · **CN 补充源**：cnMarketHolidayOf（server/cn-market-holidays.mjs，
// 真源 = 沪深北年度休市公告）——EODHD 的 CN 日历实测只到 +
//     （中秋/国庆全缺），故 CN 加这一路**OR 语义**（任一命中即休市，日志区分来源）；
//     独立开关 LIMITS.marketSync.cnHolidayTable（与 holidaysEnabled 各自可关）。
// ⚠ 失效方向 = **fail-open（取不到就照常探测）**，逐条写死：
//   - 节假日 fetch 失败 / 上游空数据 / 无该市场交易所码 → marketIsOnHoliday 返回 false → 放行；
//   - 本地表无该年数据 / 开关关 / 非 CN 市场 → 不命中 → 放行；
//   - 市场键无会话表（未知市场）→ 放行；
//   - 只有【确证】非交易日（周六/周日，或任一日历明确命中）才跳过。
// 理由：宁可多打几个 call，也不要漏补当日收盘 bar—— 刚证明「漏补」的代价是
//   日线（含除息当日）恒晚一天，而多打几轮只是包月订阅下的冗余请求。
// 返回 'weekend' | 'holiday:cn-table' | 'holiday:eodhd' | null（null = 交易日 / 无法判定 → 照常探测）。
export async function nonTradingDayOf(marketKey, now = new Date()) {
  const iana = LIMITS.marketSync.eodCloseProbe.closeTimes?.[marketKey]?.iana
    ?? LIMITS.marketSync.eodLive.sessions?.[marketKey]?.iana
  if (!iana) return null // 市场未知 → fail-open（照常探测）
  const wd = marketLocalWeekday(now, iana)
  if (wd === 0 || wd === 6) return 'weekend'
  // ① 本地权威表（仅 CN）：只认表里明确列出的工作日；缺年/开关关 → 不命中（fail-open）
  if (LIMITS.marketSync.cnHolidayTable !== false && cnMarketHolidayOf(marketKey, marketLocalDay(now, iana))) {
    return 'holiday:cn-table'
  }
  // ② EODHD 日历（既有；HK/AX 主要靠它）
  if (LIMITS.marketSync.eodLive.holidaysEnabled === false) return null // 日历闸关 → fail-open
  return (await marketIsOnHoliday(marketKey, now)) ? 'holiday:eodhd' : null
}

// 非交易日判定「每 市场|日 只算一次」：节假日状态是当日事实、窗口内不会变；同时把日历
// fetch 失败的重试压到「每市场每天一次」（失败时 marketIsOnHoliday 不缓存、会逐 tick
// 重试——探测窗口 30min 一轮、tick 每分钟，最坏 2 个交易所码 × 30s 超时 × 重试 = 分钟级
// 拖尾）。null（交易日）同样入表：fail-open 语义下这就是当日结论。
const _eodProbeNonTradingMemo = new Map() // `市场|日` → 'weekend'|'holiday:cn-table'|'holiday:eodhd'|null
async function nonTradingDayOfMemo(m, now) {
  const k = `${m.suffix}|${m.day}`
  if (!_eodProbeNonTradingMemo.has(k)) _eodProbeNonTradingMemo.set(k, await nonTradingDayOf(m.suffix, now))
  return _eodProbeNonTradingMemo.get(k)
}

// 非交易日跳过日志（可审计：原因 + 市场 + 市场本地日）：每「市场|日|原因」只打一行——
// tick 每分钟一次，不去重会刷 1440 行/天/市场。进程内 Set，重启后重打一行（无妨）。
const _eodProbeSkipLogged = new Set()
// eodLive 的休市跳过日志去重（`市场|市场本地日`）：此前每 tick 都打（节假日一天 240 行/市场）
const _eodLiveSkipLogged = new Set()
// 原因 → 中文（日志按来源区分——是本地权威表命中，还是EODHD日历命中）
const NON_TRADING_REASON_CN = {
  weekend: '周末',
  'holiday:cn-table': '节假日（CN 休市表）',
  'holiday:eodhd': '节假日（EODHD 日历）',
}
function logNonTradingSkip(skipped) {
  for (const s of skipped) {
    const k = `${s.market}|${s.day}|${s.reason}`
    if (_eodProbeSkipLogged.has(k)) continue
    _eodProbeSkipLogged.add(k)
    console.log(`[cron] eod close probe: skip ${s.market} ${s.day} —— ${NON_TRADING_REASON_CN[s.reason] ?? `节假日（${s.reason}）`}（非交易日不发探测，EODHD calls 0）`)
  }
}

// 市场键（= closeTimes 的键 CN/HK/AX）→ 该市场的站内 ticker 后缀集。
// 真源 = LIVE_MARKET_BY_SUFFIX（下方「ticker 后缀 → 会话键」表，eodLive 盘中刷新与
// 预测基期口径同用），此处取其逆——**单一来源，不新增第三份映射**（本文件另一处
// 逐字同值的表在 market-cache.mjs:215，属快照会话口径，本次不动）。CN 是唯一
// 「一键对多后缀」的市场：.SS（上交所）/ .SZ（深交所）；其余市场键与后缀同名。
// ⚠ 修：probeEodCloseBars 此前直接用 `.${m.suffix}` 过滤 ticker，
// CN 键 ⇒ 只认 `.CN` 后缀 ⇒ 命中 0 只（全库 0 只 ticker 以 .CN 结尾，299 只 tracked
// A 股从未被收盘探测覆盖）——当日 bar 只能等次日 ~04:05 的 runMarketSyncDaily，表现为
// 「A 股日线（含除息当日）比港股晚一天」。港股/ASX 因键与后缀同名（HK/AX）一直正常。
export function tickersInMarket(tickers, marketKey) {
  const k = String(marketKey ?? '').toUpperCase()
  const suffixes = Object.entries(LIVE_MARKET_BY_SUFFIX)
    .filter(([, key]) => key === k)
    .map(([sfx]) => sfx)
  if (!suffixes.length) return []
  return (tickers ?? []).filter((t) => suffixes.includes(marketSuffixOfTicker(t) ?? ''))
}

// IANA 时区的本地「小时*60+分钟」（DST 自动；Node 全 ICU）。
function marketLocalMinutes(t, iana) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: iana, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t)
  const get = (type) => Number(p.find((x) => x.type === type)?.value ?? 0)
  return get('hour') * 60 + get('minute')
}
// IANA 时区的本地日历日（'YYYY-MM-DD'；en-CA 恰好 ISO 序）。
function marketLocalDay(t, iana) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: iana, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t)
}
// IANA 时区的本地星期（0=周日 … 6=周六；与 market-cache.mjs marketWeekdayIn 同表同口径）。
function marketLocalWeekday(t, iana) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: iana, weekday: 'short' }).format(t)
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd)
}
// IANA 时区在时刻 t 的 UTC 偏移毫秒（GMT±h[:mm]；用于收盘瞬间的近似换算，DST 变更是小时级边界，对探测截止无实质影响）。
function tzOffsetMs(iana, t) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: iana, timeZoneName: 'shortOffset' }).formatToParts(t)
  const o = p.find((x) => x.type === 'timeZoneName')?.value ?? 'GMT+0'
  const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(o)
  if (!m) return 0
  const h = Number(m[2]); const min = Number(m[3] ?? 0)
  return (m[1] === '-' ? -1 : 1) * (h * 60 + min) * 60000
}

// 探测一轮：对每个已收盘且未超窗口的市场，找出「当日 bar 尚未落库」的 tracked
// 个股（**按市场键→ticker 后缀逆查**，见 tickersInMarket——CN 键对应 .SS/.SZ），
// 满足探测间隔的逐只 fetchEodBars（当日窗口 1 call）→ 出现新 bar 即 mergeBars +
// 快照落库。全部出现后自然停止（下轮无候选）。
// 返回 { probed, found, markets, skipped, skipReason }；每票每个窗口最多 maxProbes 次
// （markets = 本轮实际探测的市场键，调用方日志据此可确认 CN 是否在探测范围内）。
// 非交易日闸（余项）：周末/节假日整市场跳过（判据与 fail-open 方向见
// nonTradingDayOf）。**实测（模拟自然周逐 tick + 真库候选票数）**：非交易日每天
// CN 17轮×294 + HK 13轮×137 + AX 13轮×88 = 4,998 + 1,781 + 1,144 = **7,923 calls**
// （周末 2 天 = 15,846 calls；一年 ~104 个周末日 ≈ 82 万 calls 全空转）；改后 = 0
// （不发探测，只留一行跳过日志）。节假日同样跳过——但注意 EODHD 的 CN 交易日历实测
// 只覆盖到与 （缺中秋/国庆），故 CN 的节假日闸多数时候不命中
// 而 fail-open 照常探测；HK/AX 日历覆盖良好（见本批实测报告）。
export async function probeEodCloseBars(state, now = new Date()) {
  const cfg = LIMITS.marketSync.eodCloseProbe
  if (!cfg.enabled || !EODHD_KEY || !usingNormalized()) return { probed: 0, found: 0 }
  const due = probeDueMarkets(now)
  if (!due.length) return { probed: 0, found: 0, skipReason: 'no-market-closed' }
  // 非交易日闸（fail-open，见 nonTradingDayOf）：整市场跳过、不占用探测游标。
  const tradeable = []
  const skipped = []
  for (const m of due) {
    const nt = await nonTradingDayOfMemo(m, now)
    if (nt) { skipped.push({ market: m.suffix, day: m.day, reason: nt }); continue }
    tradeable.push(m)
  }
  if (skipped.length) logNonTradingSkip(skipped)
  if (!tradeable.length) return { probed: 0, found: 0, skipped, skipReason: 'non-trading-day' }
  const db = nodeDb()
  const prev = state.meta.serverCron.lastEodCloseProbe ?? {}
  const probedMarkets = []
  let probed = 0, found = 0, updatedMeta = false
  // tracked 清单一次查询（各市场共用；原先每市场重复 SQL）
  const allTickers = db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`).all()
    .map((r) => r.ticker)
  for (const m of tradeable) {
    const key = `${m.suffix}|${m.day}`
    if (now.getTime() - Number(prev[key] ?? 0) < cfg.intervalMinutes * 60_000) continue
    prev[key] = now.getTime()
    updatedMeta = true
    probedMarkets.push(m.suffix)
    const stocks = tickersInMarket(allTickers, m.suffix)
      .filter((t) => !marketFailureShouldSkip(t))
    for (const t of stocks) {
      const existing = readMarket(db, t, 'history', null)?.bars ?? []
      if ((existing.at(-1)?.date ?? '') >= m.day) continue // 当日 bar 已落库
      probed++
      const d = await fetchEodBars(t, { from: m.day })
      if (d.ok && d.bars.length) {
        // 加长序列守卫（「5 年历史升格」原文：「>260 根时保长不截」，
        // 与 access.mjs mergeStockHistoryBars 同口径）：存量或入参是深历史（>260）时
        // 不截断——否则 5 年升格结果会被本路径（每日收盘探针）打回 90 日窗口。
        const merged = mergeBars(existing, d.bars)
        const capped = merged.length > 260 && (existing.length > 260 || d.bars.length > 260)
          ? merged
          : merged.slice(-260)
        writeMarket(db, t, 'history', { bars: capped })
        const snap = snapshotFromBars(merged, 'eodhd-daily')
        if (snap && !snap.error && snap.price != null && snap.price > 0) writeMarket(db, t, 'snapshot', snap)
        found++
      }
    }
  }
  if (updatedMeta) state.meta.serverCron.lastEodCloseProbe = prev
  return { probed, found, markets: probedMarkets, skipped }
}
// ── 盘中 live 快照（升级）：EODHD /real-time ───────────
// 15-20min 延迟快照（A股/港股/ASX 覆盖，审计 A2 + 今日实测：1 call/ticker，与 EOD
// 同计费）。cron 每 tick 检查：核心市场 tracked 个股在交易时段（limits 会话表，含
// 午休拆分——审计实测午休 timestamp 冻结，午休窗口内不白刷）内每 intervalMinutes
// 刷新一次快照（source='eodhd-live'、realtime=true、asof=上游 timestamp）；盘外由
// probeEodCloseBars + 每日 market-sync 回落到 EOD 收盘价（'eodhd-daily'）。
// 批量：s= 参数一次 HTTP 往返带 batchSize 只（计费 1 call/ticker 不变，wall time
// 从 164 个往返压到 ~11 个）。节流：进程内 _liveLastAt（成功失败都记，失败按
// interval 重试不风暴）；每 tick 封顶 maxPerTick 只，重启积压跨 tick 摊薄。
// HTTP 自管（eodhd.mjs 的 eodGet 未导出且该文件有并发 agent 在改）：礼貌限流/
// 超时/瞬时重试与 eodhd.mjs 同款口径，ticker 映射复用 siteToEod。
let _eodLiveLastReqAt = 0
let _eodLiveCallCount = 0
const _liveLastAt = new Map() // ticker → 上次 live 刷新尝试 ms（成功失败都记）
let _liveRefreshing = false // 轻量并发锁（cronBusy 早退钩子与 tick 内维护区共用）
async function eodLiveGet(codes) {
  const q = codes.join(',')
  const url = `https://eodhistoricaldata.com/api/real-time/${codes[0]}?s=${encodeURIComponent(q)}&fmt=json&api_token=${encodeURIComponent(EODHD_KEY)}`
  for (let attempt = 0; ; attempt++) {
    const wait = _eodLiveLastReqAt + LIMITS.eodhd.minIntervalMs - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    _eodLiveLastReqAt = Date.now()
    _eodLiveCallCount += codes.length // 计费 1 call/ticker（实测确认）
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), LIMITS.eodhd.timeoutMs)
    try {
      const res = await fetch(url, { signal: ctrl.signal })
      if (!res.ok) {
        if (attempt < LIMITS.eodhd.retries && (res.status >= 500 || res.status === 429)) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
          continue
        }
        return { ok: false, code: `HTTP_${res.status}` }
      }
      try {
        const json = await res.json()
        return { ok: true, rows: Array.isArray(json) ? json : [json] }
      } catch { return { ok: false, code: 'BAD_JSON' } }
    } catch (err) {
      if (attempt < LIMITS.eodhd.retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)))
        continue
      }
      return { ok: false, code: 'NETWORK', error: String(err?.message ?? err).slice(0, 120) }
    } finally { clearTimeout(timer) }
  }
}

// ticker 市场后缀 → 会话键（与 limits eodLive.sessions 对齐；只覆盖核心市场）。
const LIVE_MARKET_BY_SUFFIX = { ss: 'CN', sz: 'CN', hk: 'HK', ax: 'AX' }
function marketInSession(now, sess) {
  const mins = marketLocalMinutes(now, sess.iana)
  return sess.windows.some(([a, b]) => mins >= a && mins < b)
}
function anyCoreMarketInSession(now) {
  return Object.entries(LIMITS.marketSync.eodLive.sessions).some(([, s]) => marketInSession(now, s))
}

// 节假日判定（EODHD增量C件）：当日是该市场 holiday 则跳过
// live 拉取（省白拉）。节假日数据经 fetchExchangeDetails（eodhd.mjs）7 天缓存，
// 1 call/市场/天；fetch 失败降级放行（按会话表原口径跑，宁可多拉不误停）。
const _holidayCache = new Map() // sessions 键（CN/HK/AX）→ { at, dates:Set }
async function marketIsOnHoliday(sessKey, now) {
  const cfg = LIMITS.marketSync.eodLive
  const hit = _holidayCache.get(sessKey)
  if (hit && Date.now() - hit.at < cfg.holidaysCacheMs) {
    return hit.dates.has(marketLocalDay(now, cfg.sessions[sessKey].iana))
  }
  const codes = cfg.holidaysExchanges?.[sessKey] ?? []
  if (!codes.length) return false
  let dates = new Set()
  try {
    for (const code of codes) {
      const r = await fetchExchangeDetails(code)
      if (r.ok) for (const d of r.holidays) dates.add(d)
    }
  } catch (err) {
    // 上游/网络异常：不缓存、降级放行（宁可按会话表多拉一次，不误停）
    console.log(`[cron] eod live holiday check "${sessKey}" failed (non-fatal): ${err.message}`)
    return false
  }
  if (!dates.size) return false // 空数据不缓存：下轮重试；本轮回退会话表口径
  _holidayCache.set(sessKey, { at: Date.now(), dates })
  return dates.has(marketLocalDay(now, cfg.sessions[sessKey].iana))
}

// 「今日盘中休市的市场」判定（抽出，供测试直呼）：**与收盘探测同一道
// 闸**（nonTradingDayOf，不造第二套判据），于是 CN 自动吃到本地休市表——EODHD 的 CN
// 日历缺中秋/国庆，此前 CN 在假日照拉 ~4.8k calls/日。周末分支在本处天然不触发
// （会话窗口只在工作日）。日志每「市场|本地日」一行（此前每 tick 都打）。
export async function liveHolidaySkipFor(now = new Date()) {
  const cfg = LIMITS.marketSync.eodLive
  const skip = new Set()
  for (const key of Object.keys(cfg.sessions)) {
    if (!marketInSession(now, cfg.sessions[key])) continue
    const nt = await nonTradingDayOf(key, now)
    if (!nt) continue
    skip.add(key)
    const k = `${key}|${marketLocalDay(now, cfg.sessions[key].iana)}`
    if (!_eodLiveSkipLogged.has(k)) {
      _eodLiveSkipLogged.add(k)
      console.log(`[cron] eod live: skip ${k} —— ${NON_TRADING_REASON_CN[nt] ?? nt}（当日不拉取快照）`)
    }
  }
  return skip
}

// 一轮 live 刷新：写 stock_market 快照（旁路，不进 story 视图、不改 state.meta，
// 调用方不置 changed——live 高频写库不触发整库 persist）。返回 { fetched }。
async function refreshEodLiveSnapshots(now = new Date()) {
  const cfg = LIMITS.marketSync.eodLive
  if (!cfg.enabled || !EODHD_KEY || !usingNormalized()) return { fetched: 0 }
  const db = nodeDb()
  // 先算「今日休市的市场」（节假日检查）：整个市场跳过，不做 ticker 级重复判定。
  const holidaySkip = await liveHolidaySkipFor(now)
  const due = db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked=1 AND ticker IS NOT NULL`).all()
    .map((r) => r.ticker)
    .filter((t) => {
      if (!isCoreMarketTicker(t) || marketFailureShouldSkip(t)) return false
      const market = LIVE_MARKET_BY_SUFFIX[marketSuffixOfTicker(t)]
      if (holidaySkip.has(market)) return false
      const sess = cfg.sessions[market]
      if (!sess || !marketInSession(now, sess)) return false
      return now.getTime() - (_liveLastAt.get(t) ?? 0) >= cfg.intervalMinutes * 60_000
    })
    .sort((a, b) => (_liveLastAt.get(a) ?? 0) - (_liveLastAt.get(b) ?? 0))
    .slice(0, cfg.maxPerTick)
  if (!due.length) return { fetched: 0 }
  let fetched = 0
  for (let i = 0; i < due.length; i += cfg.batchSize) {
    const batch = due.slice(i, i + cfg.batchSize)
    const codes = [...new Set(batch.map(siteToEod).filter(Boolean))]
    for (const t of batch) _liveLastAt.set(t, now.getTime()) // 成功失败都记：失败按 interval 重试，不逐 tick 风暴
    if (!codes.length) continue
    const r = await eodLiveGet(codes)
    if (!r.ok) {
      console.log(`[cron] eod live fetch failed (${r.code}${r.error ? `: ${r.error}` : ''})`)
      continue
    }
    for (const row of r.rows ?? []) {
      const t = batch.find((x) => siteToEod(x) === String(row?.code ?? ''))
      if (!t) continue
      const close = Number(row.close)
      if (!Number.isFinite(close) || close <= 0) continue
      const ts = Number(row.timestamp)
      const prev = readMarket(db, t, 'snapshot', null) // 保留 d5/d20/pe 等既有字段
      const snap = {
        ...(prev ?? {}),
        price: close,
        prevClose: Number.isFinite(Number(row.previousClose)) ? Number(row.previousClose) : null,
        changePct: Number.isFinite(Number(row.change_p)) ? Number(row.change_p) : null,
        volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : null,
        asof: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : now.toISOString(),
        realtime: true,
        source: 'eodhd-live',
      }
      writeMarket(db, t, 'snapshot', snap)
      fetched++
    }
  }
  if (fetched) console.log(`[cron] eod live refresh: ${fetched} snapshots (live calls ${_eodLiveCallCount} process-cumulative)`)
  return { fetched }
}
// 商品实体价格预测的伪 story 视图（启用商品price生成+裁决闭环）：
// commodity 实体（type='commodity'）没有个股 story 视图（assembleState 只组装
// type='company'，商品专题 kind='topic' 走故事视图），而 forecastStoryEvents（生成）
// 关联事件构造最小兼容视图。id='commodity-{ref}' 与 kind='topic' 的 commodity-SPOT-*
// 专题 id 命名空间一致（现有专题 SB/REE/CU/LI/OIL，与 W/AL/GA/GE 无碰撞），价格账本
// 更新，两处同源）。title 用 ccmn 现货 label（钨粉/锗/镓/A00铝），无映射回退 ref。
// kind='stock' + tickers=[ref]：storyKindOf/price 生成与裁决的个股分支照常命中，
// 基期价与裁决读源经 isCommodityRef 路由到 commodity_market（A4.2/A4.1）。
function commodityPseudoStory(row, events) {
  const ref = row?.ticker ?? row?.ref
  const label = commoditySpotLabelForRef(ref) ?? ref // ccmn + 三大新源统一 label
  // 三大新源 label 已含「现货」（WTI 现货），不再追加（防「WTI 现货现货」）
  const titleLabel = label.endsWith('现货') ? label : `${label}现货`
  let forecast = null
  try { forecast = JSON.parse(row?.forecast ?? 'null') } catch { forecast = null }
  return {
    id: `commodity-${ref}`,
    kind: 'stock',
    title: `${titleLabel}（${ref}）`,
    dek: `${titleLabel}价格追踪：现货报价与影响价格的供给/需求/政策动态。`,
    status: 'active',
    urgency: 3,
    tags: ['markets'],
    tickers: [ref],
    marketPrimary: true,
    events: events ?? [],
    forecast,
  }
}
// 货发布日历闸（data-pipeline治本次）：生意社（sunsirs.com/uk）产品页按
// 「最近约 6 个自然日」出显式日期行，非发布日（周六/周日）用前一根的值顺延占位——cron
// 逐日 merge 会把这种「周末伪 bar」写进 spot-daily。它不影响价格值，但会**顶替裁决的
// bar）定到期日，多出的周末 bar 让到期日整体前移（普查实测：36 根伪 bar 已
// 造成 4 行已裁决行 actual_date/幅度错误，其中 1 行结论翻案）。
// 判据依据（实证，非推测）：生意社按日归档页 sdetail-day-YYYY-MMDD.html 在周末返回 0 行

// → 周末上游没有任何品种发布。
// 只滤周末、不滤假日：（端午，周五）归档页有 409 行
// ——假日是发布日，把中国法定假日纳入会误杀。其余源（ccmn publishDate / Mysteel 全量日线 /
// FRED / LBMA）序列本身 0 周末 bar，此闸对它们无副作用，同时防未来源行为变化。
const isSpotPublishDay = (date) => {
  const w = new Date(`${String(date ?? '').slice(0, 10)}T00:00:00Z`).getUTCDay()
  return w !== 0 && w !== 6 // 0=周日，6=周六；非法日期得 NaN 不拦（由 mergeSpotDailyBars 的日期校验兜底）
}

// cron 每日商品行情预刷：ccmn 现货（长江综合）+ 国内期货（nf_ 新浪）。不耗 LLM、
// 不过预算门控；成功落库 commodity_market，供 /api/quotes、/api/spot 上游失败时兜底。
async function refreshCommodityMarketDaily() {
  if (!usingNormalized()) return null
  const db = nodeDb()
  let futures = 0
  let spotDaily = 0
  // 现货：fetchCcmnSpot 内部 30 分钟 in-memory 缓存，日更品种重写一次 fetched_at 即可。
  try {
    const spot = await fetchCcmnSpot()
    if (spot.length) writeCommodityMarket(db, 'ccmn', 'spot', spot)
    // A3：有品种映射的现货按日累积 spot-daily（{bars:[{date, price}]}），与 stock_market
    // 的 mergeBars 同款幂等（同日重复跑不追加；mergeSpotDailyBars 在 access.mjs）。
    // 无映射品种（如 SPOT-GE）不累积。
    for (const item of spot) {
      const ref = commodityRefForCcmnItem(item)
      if (!ref) continue
      const incoming = [{ date: item.date, price: item.price }].filter((b) => isSpotPublishDay(b.date))
      if (!incoming.length) continue
      const existing = readCommodityMarket(db, ref, 'spot-daily', null)?.bars ?? []
      const bars = mergeSpotDailyBars(existing, incoming)
      writeCommodityMarket(db, ref, 'spot-daily', { bars })
      spotDaily++
    }
  } catch (err) {
    console.log(`[cron] commodity spot refresh failed (non-fatal): ${err.message}`)
  }
  // 三大品种新现货源（接入）：Mysteel 焦煤 / 生意社铁矿 / FRED 原油。
  // 与 ccmn 同路径落 spot-daily（幂等 mergeSpotDailyBars）。每源独立缓存/熔断：单源失败
  // 只跳过该项，不拖累其余（fetchCommoditySpotExtras 内部已逐源容错）。
  try {
    const extras = await fetchCommoditySpotExtras()
    for (const it of extras) {
      if (!it?.ref || !it?.date || it?.price == null) continue
      // 档 2：LBMA 美元口径第二序列（AU/AG/PD）落 kind='spot-daily-usd'，
      // 与主序列 spot-daily（人民币口径）分列，不混线（SPOT-OIL brent 第二序列先例）
      const kind = it.kind === 'spot-daily-usd' ? 'spot-daily-usd' : 'spot-daily'
      const incoming = (it.bars ?? [{ date: it.date, price: it.price }])
        .map((b) => ({ date: b.date, price: b.price }))
        .filter((b) => isSpotPublishDay(b.date)) // 周末伪 bar 闸（判据与依据见 isSpotPublishDay）
      if (!incoming.length) continue
      const existing = readCommodityMarket(db, it.ref, kind, null)?.bars ?? []
      const bars = mergeSpotDailyBars(existing, incoming)
      if (bars.length > existing.length || bars.at(-1)?.date !== existing.at(-1)?.date) {
        writeCommodityMarket(db, it.ref, kind, { bars })
        spotDaily++
      }
    }
  } catch (err) {
    console.log(`[cron] commodity extra spot refresh failed (non-fatal): ${err.message}`)
  }
  // SPOT-OIL 第二序列：Brent 现货（FRED DCOILBRENTEU，与主序列同滞后口径）——
  // kind='spot-daily-brent' 独立行，与主序列同构（{bars:[{date, price}]}），
  // /api/spot/daily 以 aux 字段并出供图表并列展示。fetchFredOilSpot 24h 缓存，
  // 与上一步 extras 共用同一次抓取（无额外上游请求）。
  try {
    const oil = await fetchFredOilSpot()
    if (oil.brent.length) {
      const existing = readCommodityMarket(db, 'SPOT-OIL', 'spot-daily-brent', null)?.bars ?? []
      const incoming = oil.brent.slice(-10).map((b) => ({ date: b.date, price: b.value })).filter((b) => isSpotPublishDay(b.date))
      const bars = mergeSpotDailyBars(existing, incoming)
      if (bars.length > existing.length || bars.at(-1)?.date !== existing.at(-1)?.date) {
        writeCommodityMarket(db, 'SPOT-OIL', 'spot-daily-brent', { bars })
      }
    }
  } catch (err) {
    console.log(`[cron] commodity brent spot refresh failed (non-fatal): ${err.message}`)
  }
  // 期货：nf_ 主力连续整批抓一次（/api/quotes 同款 fetchQuotes），成功逐只落库。
  try {
    const quotes = await fetchQuotes(COMMODITY_FUTURE_SYMBOLS, { names: false })
    for (const q of quotes) {
      if (q?.price != null) { writeCommodityMarket(db, q.symbol, 'quote', q); futures++ }
    }
  } catch (err) {
    console.log(`[cron] commodity futures refresh failed (non-fatal): ${err.message}`)
  }
  return { futures, spotDaily }
}
// cron 每日低配额实体名回填：对「name 空且 name_zh 空」的 company 实体逐只 Yahoo search
// 补英文名（name），再批量 DeepSeek 补中文名（name_zh + aliases）。与
// scripts/backfill-entity-names.mjs 同口径（期权合约名过滤 + CJK 判据 + 温和限速）。
// Yahoo 不耗 LLM；DeepSeek 一次批量调用，由调用方预算门控（allowZh=false 时跳过）。
async function backfillEntityNamesCron(db, limit, { allowZh = true } = {}) {
  const nowIso = new Date().toISOString()
  const nowMs = Date.now()
  const hasCjk = (s) => typeof s === 'string' && /[一-鿿]/.test(s)

  // 失败跳过 / 最久没试优先：把「尝试过但没补上名」的实体时间戳记到 meta 表独立 key
  // （persistState 只写 key='app'，不会覆写这里）。下一轮按「未试过最优先 → 上次尝试最久
  // 优先 → ref 字典序」排序——修掉 ORDER BY ref ASC 永远卡在最前几只冷门 ticker
  // （ANFGY/AREE/BARR…）导致后面实体永远轮不到的缺陷。
  const metaRow = db.prepare(`SELECT value FROM meta WHERE key='entity-name-backfill'`).get()
  let lastTried = {}
  try { lastTried = metaRow?.value ? JSON.parse(metaRow.value) : {} } catch { lastTried = {} }
  const triedAt = (e) => Number(lastTried[e.ref] ?? 0)
  const byPriority = (a, b) => (b.tracked - a.tracked) || (triedAt(a) - triedAt(b)) || a.ref.localeCompare(b.ref)

  // Yahoo 英文名（250ms 温和限速，避免触发 Yahoo 风控）
  const namelessAll = db.prepare(`
    SELECT ref, ticker, tracked FROM entities
    WHERE type='company' AND (name IS NULL OR name='') AND (name_zh IS NULL OR name_zh='')
  `).all()
  const nameless = [...namelessAll].sort(byPriority).slice(0, limit)
  const updName = db.prepare(`UPDATE entities SET name=?, updated_at=? WHERE ref=? AND (name IS NULL OR name='')`)
  let filledEn = 0
  for (const e of nameless) {
    const sym = e.ticker || e.ref
    let name = await yahooShortName(sym).catch(() => null)
    // Yahoo search 对 BRK.B 这类会返回期权合约名（"BRK.B Sep 2026 425.000 call"），过滤
    if (name && (/\b(call|put)\b/i.test(name) || /\d{4,}/.test(name) || name.length > 40)) name = null
    if (name) { filledEn++; updName.run(name, nowIso, e.ref) }
    else lastTried[e.ref] = nowMs
    await new Promise((r) => setTimeout(r, 250))
  }

  // DeepSeek 中文名（批量一次调用）。判据同脚本：名称+别名里没有任何 CJK 词——
  // 既覆盖补上英文名的实体，也覆盖白名单里只有英文名、缺中文名的实体（中文事件
  // 对这类实体永远无法通过证据裁决）。同样按「最久没试优先」排序；LLM 给不出中文名的
  // 实体也记入 lastTried，避免冷门实体永远占住前 limit 名。
  let filledZh = 0
  const rows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases, tracked FROM entities`).all()
  const needZh = rows.filter((e) => {
    let aliases = []
    try { aliases = JSON.parse(e.aliases ?? '[]') } catch { aliases = [] }
    return !hasCjk(e.name) && !hasCjk(e.name_zh) && !aliases.some(hasCjk)
  }).sort(byPriority)
  if (allowZh) {
    const zhBatch = needZh.slice(0, limit)
    if (zhBatch.length) {
      const list = zhBatch.map((e) => `${e.ticker || e.ref}${e.name ? ` (${e.name})` : ''}`).join('\n')
      const out = await llmJSON('你是金融数据助手。只输出 JSON。',
        `以下是股票代码（括号内为英文名，如有）。给出每个公司在中国大陆财经媒体里最常用的中文简称（2-6 字，如 Berkshire Hathaway→伯克希尔、Lockheed Martin→洛克希德·马丁、Paladin Energy→帕拉丁能源；不要带"A类/B类"等股本结构后缀；ETF/基金给中文全称；实在没有通行中文名就给公司英文简称，绝不要只回代码）。输出 JSON：{"names": {"代码": "名称", ...}}，覆盖全部输入代码。\n\n${list}`)
      const names = out?.names ?? {}
      const getAliases = db.prepare(`SELECT aliases FROM entities WHERE ref=?`)
      const updZh = db.prepare(`UPDATE entities SET aliases=?, name_zh=CASE WHEN name_zh IS NULL OR name_zh='' OR name_zh=ref THEN ? ELSE name_zh END, updated_at=? WHERE ref=?`)
      for (const e of zhBatch) {
        const zh = names[e.ticker || e.ref]
        if (typeof zh !== 'string' || !zh.trim() || zh.trim() === (e.ticker || e.ref)) {
          lastTried[e.ref] = nowMs
          continue
        }
        const cur = JSON.parse(getAliases.get(e.ref)?.aliases ?? '[]')
        if (!cur.includes(zh.trim())) cur.push(zh.trim())
        filledZh++
        updZh.run(JSON.stringify(cur), hasCjk(zh) ? zh.trim() : null, nowIso, e.ref)
      }
    }
  }

  // 持久化尝试标记：剪掉已补上名（既不在 nameless 也不在 needZh）的陈旧记录，防 map 无限增长。
  const stillNeeds = new Set([...namelessAll.map((e) => e.ref), ...needZh.map((e) => e.ref)])
  for (const ref of Object.keys(lastTried)) if (!stillNeeds.has(ref)) delete lastTried[ref]
  db.prepare(`INSERT INTO meta (key, value) VALUES ('entity-name-backfill', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(JSON.stringify(lastTried))

  return { tried: nameless.length, filledEn, filledZh }
}
// ── cron 证据补链（每日低配额、只加不删）────────────────────────────────────
// 写路径漏链（LLM 未打标但事件文本明确点名某公司）随新事件持续累积，此前靠手动
// scripts/rebuild-derived-state.mjs 的 toAdd 循环一次性补。本函数把同一口径
// （linkVerdict === 'evidence' 才补）常态化进 cron：只扫最近 eventLimit 条事件、
// 只 INSERT OR IGNORE 新增 evidence 链接、不删不改存量。纯代码无 LLM 成本。
// 写库直连 nodeDb（绕过 state 快照），调用方负责 invalidateStateCache。
function repairEvidenceLinksCron(db, eventLimit) {
  const nowIso = new Date().toISOString()
  const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases FROM entities`).all()
  const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
  // 个股 id 撞车拦截（与 access.mjs 同口径）：种子 ticker（如 TICKER_ENTITY_TERMS 的
  // BRK.B）证据命中但库里只有 BRK-A 时，本函数曾会新建同 slug 实体——现在把
  // 链接重定向到已有实体的 ref（slugOwner），绝不建第二行。
  const slugIndex = new Map(entityRows.map((r) => [stockStoryId(r.ref), r.ref]))
  const slugWarned = new Set()
  const entityRefs = new Set(entityRows.map((r) => r.ref))
  // 最近一批事件（新事件是漏链主战场；历史存量已由 rebuild 一次性收敛过）
  const events = db.prepare(`SELECT id, title, summary FROM events ORDER BY created_at DESC, id DESC LIMIT ?`).all(eventLimit)
  // 已存在的 (event, ref) 链接，避免重复补
  const existing = new Set()
  for (const r of db.prepare(`SELECT event_id, entity_ref FROM event_entities`).all()) {
    existing.add(`${r.event_id}|${r.entity_ref}`)
  }
  const insEntity = db.prepare(`
    INSERT INTO entities (ref, type, name, name_zh, ticker, featured, tracked, updated_at)
    VALUES (?, 'company', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ref) DO UPDATE SET name=COALESCE(excluded.name, entities.name), name_zh=COALESCE(excluded.name_zh, entities.name_zh), updated_at=excluded.updated_at`)
  const insLink = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 1, 'evidence')`)
  let added = 0
  for (const ev of events) {
    const text = `${ev.title ?? ''} ${ev.summary ?? ''}`
    for (const ref of Object.keys(dict)) {
      if (linkVerdict(dict, ref, text, { title: ev.title }) !== 'evidence') continue
      // 四类宇宙收口（口径）：非四类公司 ref 建实体但 tracked=0 +
      // 事件链接照挂（被动提及不主动花资源）；四类市场（.SS/.SZ/.AX/.HK）tracked=1。
      // SPOT-* 商品 ref 维持商品管线语义：已有实体补链，未建行跳过（由商品历史回填
      // 脚本直写 type='commodity'）。此前本函数无任何市场过滤且 tracked 恒 1，是清洗
      // 后出宇宙实体（TSLA/HON/TM/SQM 等 12 只）以 tracked=1 重新长回来的根因写路径。
      // slug 撞车重定向：ref 折叠后已有其他实体 → 链接挂到已有实体的 ref，不新建
      // 第二行（LLM 输出连字符写法 BRK-A 而库里规范是 BRK.A 的场景）。同 slug 同 ref
      // 的正常补链不受影响。
      const slug = stockStoryId(ref)
      const slugOwner = slugIndex.get(slug)
      let target = ref
      if (slugOwner && slugOwner !== ref) {
        target = slugOwner
        const wkey = `${ref}>${slugOwner}`
        if (!slugWarned.has(wkey)) {
          slugWarned.add(wkey)
          console.warn(`[entities] slug collision redirect: ${ref} -> ${slugOwner} (${slug})`)
        }
      } else if (!slugOwner) {
        slugIndex.set(slug, ref)
      }
      const key = `${ev.id}|${target}`
      if (existing.has(key)) continue
      existing.add(key)
      // 商品 ref（SPOT-*）：只补链、不建实体——商品实体由回填脚本直写 type='commodity'，
      // insEntity 硬编码 type='company' 会把 seed 里尚无实体的 SPOT 品种（SPOT-IN/JT/RB/
      // AU/AG/PT/NG/CORN…）误建成 type='company' 的假个股页。库中已有商品实体正常补链，
      // 未建的跳过（等商品历史回填建行后再由后续轮次补链）。
      if (isCommodityRef(target)) {
        if (!entityRefs.has(target)) continue
      } else {
        const info = STOCK_TOPICS[target]
        // 非四类市场 → tracked=0（被动提及）；四类市场 → tracked=1。冲突路径不动
        // tracked（只补名）——已被 writeEvent 建为 tracked=0 的实体不会被这里翻转。
        const isNew = !entityRefs.has(target)
        insEntity.run(target, info?.nameEn ?? null, info?.name ?? null, target, info ? 1 : 0, isCoreMarketTicker(target) ? 1 : 0, nowIso)
        // 建实体必触发回填（治本三件套之二）：本 cron 路径新建的四类市场实体
        // （tracked=1）落库后异步排队回填（queueEntityBackfill，不阻塞 cron tick）
        if (isNew && isCoreMarketTicker(target)) {
          entityRefs.add(target)
          queueEntityBackfill(target)
        }
      }
      insLink.run(ev.id, target)
      added++
    }
  }
  return { events: events.length, added }
}
// 涨跌预测复盘（纯代码裁决，无 LLM 成本）：用 stock_market 日频缓存对照基期价算实际涨跌。
// 方向命中口径：up = 区间涨幅 ≥ +1%，down = ≤ -1%，flat = 介于其间。到期（积累够
// 读源切换：待裁决 price 以账本表 pending 行为准（JSON 只是缓存）——
// 价格孤儿行（表有 JSON 无，双写窗口遗留）从此可裁决；JSON price 仅在表无行时兜底，
// 兜底裁决同时补写表行（含 verdict，战绩进命中率聚合不丢）。
// ── 接线（index.mjs 路由侧需要）──────────────────────────────────────────────
// ESM 导入绑定不可赋值：restore/reset-forecasts 路由原先直接写 maintenanceMode /
// pendingManualCron 模块变量，改经 setter（原 6 处赋值一一对应，语义不变）。
export function setMaintenanceMode(v) { maintenanceMode = v }
export function clearPendingManualCron() { pendingManualCron = null }

export {
  persistStateWithBackfill, llmJSON,
  progressClients, emitProgress, withSweepLock, sweepingStoryIds,
  applySweepResult,
  cronBusy, maintenanceMode, enqueueManualCron, drainPendingManualCron,
  runServerCron, startServerCron,
  setStoryForecast, forecastStoryEvents, analyzeStockEntity,
  SERVER_CRON_ENABLED, SERVER_CRON_TICK_MS, SERVER_CRON_DISCOVER_MS, SERVER_CRON_MAX_SWEEPS,
  FORECAST_MIN_EVENTS,
}

// 备份原语已迁 server/maintenance.mjs（SRE：维护段从 cron 解绑，唯一调用者 =
// scripts/run-maintenance.mjs）。此处转发导出——index.mjs 的
// `import { onlineBackupTo } from './pipeline.mjs'`（reset-forecasts 清空前备份）保持不变。
export { onlineBackupTo } from './shared/maintenance.mjs'
