// Blue Line — local AI bridge server (no external deps, node >= 20)
// Holds the DeepSeek API key server-side, retrieves news from GDELT (free, no
// key), and asks DeepSeek to convert raw articles into the app's Story/Event
// JSON schema. The Vite dev server proxies /api → this server.
//
// Run:  npm run server
// Env:  .env → DEEPSEEK_API_KEY=...  (DEEPSEEK_MODEL, DEEPSEEK_BASE_URL optional)

import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { assertPublicHttpUrl, secureFetchWithRedirects, readResponseText, cancelSecureResponse, responseAbortSignal, readRequestBody, requestBodyRejectsConnection } from './shared/security-fetch.mjs'
import { storyKindOf, isCoreMarketTicker } from './modules/process/stock-topics.mjs'
import {
  nodeDb, usingNormalized, DB_FILE,
  normalizeState,
  readStateFile, readStateFileCached, mergeStatePayload, clientStateProjection,
  persistenceInfo, stateStats,
} from './shared/state-store.mjs'
// stateEtag 已抽到叶子模块：本文件顶层会起服务器，测试脚本无法
// import 它 ⇒ 抽模块后 index.mjs 与 `scripts/test-state-cache-freshness.mjs` **import 同一个
// 函数**，ETag 变体不变式才有机检在守。函数体/注释在 state-etag.mjs 内逐字节未改。
import { stateEtag } from './shared/state-etag.mjs'
import { LIMITS } from './shared/limits.mjs'
import {
  findDupIn,
  usableImage,
  clampStartDate, ENTITY_STARTED_AT_CLAMP,
} from './modules/process/util.mjs'
import {
  API_KEY, MODEL, ARK_API_KEY, ARK_MODEL,
  MS_REALTIME_ENABLED,
  processStartedAt, autoBudgetGate, costInfo, rateLimitOk, paramExtractStatus, motiveReviewStatus, clientIp,
} from './shared/metering.mjs'
import { notifyOpsError, alertHealth, ALERT_WEBHOOK_URL, ALERT_MIN_INTERVAL_MS } from './shared/alerting.mjs'
import {
  MEDIASTACK_KEY,
  worldHeadlines,
  mediastackStatus,
  eodhdNewsPrefetchStatus,
} from './modules/collect/retrieval.mjs'
import {
  BOOTSTRAP_SYS, bootstrapPrompt,
  TICKER_SYS,
} from './modules/predict/prompts.mjs'
import { fillProposalStoryMedia } from './modules/process/structuring.mjs'
import { commitGeneration, runSweep } from './modules/process/job-handlers.mjs'
import { enqueueJob, getJob, getJobByRequestId, jobsEnabled, jobWorkerStatus } from './shared/job-requests.mjs'
import { resolveGoogleNewsUrl, decodeEntities, lruCacheGet, lruCacheSet } from './modules/collect/quotes.mjs'
import { computeLayerSignals, layerSignalStats, emptyLayerSignals } from './modules/process/layer-signals.mjs'
// 板块层（宏观内容补强）：纯只读聚合 + 进程内 5 分钟缓存
import { buildSectorPayloadCached, publicSectorPayload } from './modules/collect/sectors.mjs'
// 港股资金与筹码：HKEX 每日报告读库（只读端点）
import { readMarketFlowsCached } from './modules/collect/hkex-daily.mjs'
// 今日市场环境：利率/美元汇率/商品/风险偏好四条腿 + 60s 缓存
import { getRegimePayloadCached } from './modules/collect/regime.mjs'
import { startWatchdog } from './shared/watchdog.mjs'
// 治本：cron 默认 fork 到专用子进程（server/cron-child.mjs）
// web 事件循环不再被 cron 同步重活占住；BLUE_LINE_CRON_IN_WEB=1 回滚旧行为。
import { createCronHost, resolveCronOwner, cronShutdownTimeoutMs, waitForCronIdle } from './shared/cron-host.mjs'

// 事件循环延迟统计句柄（startWatchdog 返回）。DR-
// /api/live /api/health 外显 last/worst p99/max，用来区分「handler 内构建慢」
// （Server-Timing）与「请求在等被同步重活占住的事件循环」（本 stats）。
let watchdogStatsHandle = null

// ── cron 宿主───────────────────────────────────────
// web 默认不再运行 cron：由 cronHost fork 的子进程承担（见 cron-host.mjs 注释）。
// 下列 Any 包装让「cron 在 web / cron 在子进程」两种模式共用同一套管理端点行为。
/** @type {'web' | 'child' | 'jobs'} */
let cronOwner = 'web'
/** @type {ReturnType<typeof createCronHost> | null} */
let cronHost = null
const cronBusyNow = () => Boolean(cronBusy) || Boolean(cronHost?.isBusy?.())
const cronMaintenanceNow = () => Boolean(maintenanceMode) || Boolean(cronHost?.status?.().maintenance)
const requestManualCronAny = (reason, opts) => (cronHost ? cronHost.requestManualCron(reason, opts) : enqueueManualCron(reason, opts))
const setMaintenanceAny = (on, id) => { setMaintenanceMode(on); cronHost?.setMaintenance(on, id) }
function maintain(change) {
  return withMaintenance({
    pause(id) { setMaintenanceAny(true, id); clearPendingCronAny() },
    drained(id) {
      if (cronHost && !cronHost.maintenanceConfirmed(id)) return 'cron:ack'
      return cronBusyNow() ? 'cron:busy' : null
    },
    resume(id) {
      resetViewCaches()
      invalidateStateCache()
      setMaintenanceAny(false, id)
      drainPendingCronAny()
    },
  }, change)
}
const clearPendingCronAny = () => { clearPendingManualCron(); cronHost?.clearPending() }
const drainPendingCronAny = () => { drainPendingManualCron(); cronHost?.drainPending() }
/** 健康面 cron 块（两处 payload 共用，避免 /api/health 与 /api/state 口径漂移）。 */
function cronHealthBlock() {
  const worker = jobsEnabled() ? jobWorkerStatus(nodeDb()) : null
  return {
    // enabled = 定时器在跑（语义）：cron 子进程模式下仍按开关如实报。
    enabled: SERVER_CRON_ENABLED,
    llmSegments: SERVER_CRON_ENABLED && Boolean(API_KEY || ARK_API_KEY),
    tickMs: SERVER_CRON_TICK_MS,
    discoverMs: SERVER_CRON_DISCOVER_MS,
    maxSweeps: SERVER_CRON_MAX_SWEEPS,
    busy: worker?.cronBusy ?? cronBusyNow(),
    maintenance: cronMaintenanceNow(),
    // cron 归属与子进程状态（pid/ready/restarts/最近退出）
    // 生产排障时一眼区分「cron 在 web 进程内」与「cron 子进程是否健康」。
    owner: cronOwner,
    host: cronHost?.status?.() ?? null,
    ...(worker && { worker }),
  }
}
import { startRevisionFeed, v2StreamStats } from './modules/present/realtime.mjs'
import { computeMaSignals } from './modules/predict/ma-signals.mjs'
import { buildFundamentalsSummary } from './modules/collect/stock-fundamentals.mjs'
import { readMotiveReview, generateMotiveReview } from './modules/predict/ma-motive-review.mjs'
import { macroCalendarEvents } from './modules/collect/macro-calendar.mjs'
import { DATAPRO_KEY, dataproStatus, fetchProfiles } from './modules/collect/datapro.mjs'
import { EODHD_KEY, eodhdStatus, fetchScreener, fetchLogo } from './modules/collect/eodhd.mjs'
import { delistedStatus } from './modules/collect/delisted.mjs'
import { redactHealthForAnonymous } from './shared/health.mjs'
// 写面遥测（计划书）：readBody 记录 POST/PUT/PATCH 实际请求体字节，
// 经 /api/health.writeTelemetry 外显给 db-doctor 的 payload-write-actual。叶子模块 =
// 纯内存/有界/零 I/O；**不改 HTTP 写语义**，遥测异常全吞。重启清零（读不到即 UNAVAILABLE，不假绿）。
import { recordRequest as recordWriteTelemetry, writeTelemetryHealth } from './shared/write-telemetry.mjs'
import { freshnessOf, readNewestContentRefreshMs } from './shared/freshness.mjs'
import { hitHistoryWithBaseRates, HIT_HISTORY_MARKETS, HIT_HISTORY_BUCKETS, HIT_HISTORY_SMALL_N } from './modules/predict/forecast-history.mjs'
import {
  invalidateStateCache, stateCacheInfo, stateCacheVersion, stateContentHash, storyDetailFull,
  storyRecordsAll, storyEventsFull, eventDetailFull, listRelationEdges, readCompanyFundamentalsRow,
  feedWindowPage,
} from './shared/db/access.mjs'
import { storyStats } from './modules/process/story-stats.mjs'
import { readProjectProfile, readPeerTable, readSupplyDemand } from './modules/process/project-db.mjs'
import { assemblePortfolio, marketParamToKey, auditPortfolioFreshness } from './modules/present/portfolio.mjs' // AI 预测虚拟盘（virtual-portfolio-arch- 多市场）；auditPortfolioFreshness = 治本 ④ 的只读新鲜度审计（健康面用）
import { queueEntityBackfill, initEntityBackfill } from './modules/collect/market-sync.mjs'
import { recordAnalyticsEvent, analyticsSummary, recordFeedback, feedbackSummary } from './modules/present/analytics.mjs'
import { enrichArticleImages, imageForEvent } from './modules/collect/images.mjs'
import {
  mergeTickersServer, tickerRuleCandidates,
} from './modules/process/materialize.mjs'
import { beginTask, finishTask, taskStatus, restoreTasks, startTaskLease, withMaintenance, withTaskOwner, activeMaintenance } from './shared/task-queue.mjs'
import {
  llmJSON, persistStateWithBackfill, storyRevisions,
  subscribeProgressClient, emitProgress,
  cronBusy, maintenanceMode, setMaintenanceMode, clearPendingManualCron,
  enqueueManualCron, drainPendingManualCron, startServerCron,
  forecastStoryEvents, analyzeStockEntity, onlineBackupTo,
  SERVER_CRON_ENABLED, SERVER_CRON_TICK_MS, SERVER_CRON_DISCOVER_MS, SERVER_CRON_MAX_SWEEPS,
  FORECAST_MIN_EVENTS,
  eodNewsPrefetchCronHealth,
} from './pipeline.mjs'
import { stockEntityFor, applyIndustryFirstFill } from './modules/collect/market-cache.mjs'
import { stockSnapshot, stockSnapshots, stockHistory } from './modules/present/stock-prices.mjs'
import { spotPrices, spotDaily, commodityPrices, listedQuotes, indexQuotes } from './modules/present/commodity-prices.mjs'
import { loadEnv } from './shared/env.mjs'
// ④ 端点观测面：/api/health 的 llmEndpoints 取 llm.mjs 的只读导出
// ——**同源**即可保证「健康面显示的就是实际生效的路径」（llm.mjs 的 cfg() 是唯一真源）。
// pipeline.mjs 只转发 llmJSON，不走这里；本 import 不改变任何调用逻辑。
import { llmEndpointSnapshot } from './shared/llm.mjs'
import { parseFeedParams, feedResponse } from './modules/present/feed-api.mjs'
import { handleV2 } from './modules/present/v2-api.mjs'
// O1：`/` 专题总览的轻量只读聚合端点（新端点，不改既有端点语义）。
// 端点实现独立成叶模块：只读 stories/story_events/events/forecast_events，不碰 state 组装。
import { handleStoriesOverview } from './modules/present/overview-api.mjs'
// 产品模式单开关（宏观转向，v0.4）：路由 404 闸、
// health 字段、启动日志都从这里取口径（叶子模块，无环）。
import { isMacro, isHiddenStoryId, PRODUCT_MODE, productModeInfo } from './shared/mode.mjs'

// ── 按页只读视图端点（主会话接管）──────────────────────
// /api/view/today|ledger|story/:id：同一 {stories,sources,meta} 外壳，按页裁剪；
// 三页因此不再拉 15MB /api/state。实现见 server/views-api.mjs 头注释。
import { handleView, warmViews, resetViewCaches } from './modules/present/views-api.mjs'
// ── 账号/到期提醒/周报（留存闭环）──────────────────────
// accounts-api：账号表读写（只存凭证 SHA-256）；reminders：到期提醒 + 周报（只读 + dry-run 邮件）。
// 两个叶子模块都通过依赖注入拿 db/readBody/send，不反向 import 本文件（防启动入口成环）。
import { handleAccount, ensureAccountsTable } from './modules/present/accounts-api.mjs'
import { handleReminders, handleWeeklyDigest } from './modules/present/reminders.mjs'
import { siteOrigin } from './shared/site-origin.mjs'
import { mailConfigured, sendMail } from './shared/mail.mjs'

// ── .env loader（收敛：单一实现在server/env.mjs，各模块顶层各调一次）─────
// 本地开发读 server/.env（与线上 systemd EnvironmentFile 同一份）。
// 已有环境变量不覆盖，线上由 systemd 注入的值始终优先。
loadEnv()

// 全部可调旋钮集中在 server/limits.mjs（可手动编辑；同名环境变量仍可覆盖）
const PORT = LIMITS.port
// 管理员令牌：设置后，写操作与 LLM 端点（state POST / sweep / discover / bootstrap /
// tickers）必须携带 x-admin-token 头。本地开发不设置即开放；公网部署务必设置。
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? ''

// mediastack (paid news API, ~quota-limited): supplements Google News RSS with
// real article URLs (no google redirect wrapper) and cover images. Env var is
// named access_key per the provider's docs.

// 生产安全底线：ADMIN_TOKEN 为空时默认**拒绝**所有写/管理端点，不再裸奔。
// 本地开发需显式 BLUE_LINE_DEV_MODE=1 才放行（历史行为是空 token 即全站开放，公网漏配 = 灾难）。
//
// ⚠ fail-open 修复：原判据 `!== '0'` 让**任何非 "0" 值**都
// 开启 dev 模式，实测：`""`（.env 里留一行空的）、`"false"`、`"no"` 全部 → devMode=true。
// 配合下面 adminOk 的 `if (!ADMIN_TOKEN) return BLUE_LINE_DEV_MODE`，等于
// **「空 ADMIN_TOKEN + 手滑写了个非 0 值」= 全站写端点无鉴权开放**。
// 语义反过来写：只有**显式 `1`** 才放行，其余（含空串、false、no、拼错的值）一律关闭。
const BLUE_LINE_DEV_MODE = process.env.BLUE_LINE_DEV_MODE === '1'

function marketDb() {
  return usingNormalized() ? nodeDb() : null
}

function adminOk(req) {
  if (!ADMIN_TOKEN) return BLUE_LINE_DEV_MODE
  return req.headers['x-admin-token'] === ADMIN_TOKEN
}

const SITE_TICKER_RE = /^[A-Z0-9.^=-]{1,16}(?:\.[A-Z]{1,4})?$/

// magic/digest 冷却键只存 SHA-256，不额外保存邮箱 PII；容量与 TTL 双重有界。
// 满载时拒绝新键，不逐出活跃键：否则攻击者可挤掉受害者的冷却并诱发重复邮件。
const requestCooldowns = new Map()
function cooldownOk(kind, rawKey, windowMs) {
  const now = Date.now()
  const key = `${kind}:${createHash('sha256').update(String(rawKey)).digest('hex')}`
  const previous = requestCooldowns.get(key)
  if (previous && now < previous.expiresAt) return false
  for (const [k, entry] of requestCooldowns) if (now >= entry.expiresAt) requestCooldowns.delete(k)
  if (requestCooldowns.size >= LIMITS.readGovernance.cooldownMax) return false
  requestCooldowns.set(key, { at: now, expiresAt: now + windowMs })
  return true
}

function cleanupMagicTokens(db) {
  db.prepare(`DELETE FROM account_magic_tokens WHERE used_at IS NOT NULL OR expires_at < ?`).run(Date.now())
}

// ── HTTP plumbing ───────────────────────────────────────────────────────────
function send(res, code, obj, headers = {}) {
  const rejectConnection = requestBodyRejectsConnection(res.req)
  if (rejectConnection) res.once('finish', () => { if (!res.destroyed) res.destroy() })
  res.writeHead(code, {
    'Content-Type': 'application/json', ...headers,
    ...(rejectConnection ? { Connection: 'close' } : {}),
  })
  res.end(JSON.stringify(obj))
}

// ── HEAD 请求标记 ──────────────
// 为什么需要它：HEAD 在**守卫处**被派生放行（声明含 GET 的路由同时允许 HEAD，见 RFC 9110），
// 随后**分发前**把 `req.method` 归一成 'GET'——HEAD 的处理器就是 GET 的处理器
// （除「不发体」外一切相同：状态码/头/ETag 全由同一条代码路径算出）。归一之后，响应层
// (`sendJsonMaybeGzip`) 与 SSE 分支**已经看不出原始动词**，本标记就是这条信息唯一的携带者。
// 放在 res 上而不是 req 上：req 会被 handler 传阅、res 才是「这次响应」的身份。
// 「仓内 grep 无 HEAD 调用者」不足以担保对外协议语义变更；HEAD 的消费者在仓外。
const HEAD_REQUEST = Symbol('blueline.headRequest')
function isHeadRequest(res) {
  return res[HEAD_REQUEST] === true
}

// 新增路由时同步维护此表，scripts/check-route-methods.mjs 会检查遗漏。
// 只列实际支持的动词。HEAD 由 GET 自动派生，未允许的方法在读请求体前返回 405。
const ROUTE_METHODS = {
  // ── 读端点（游客可读）─────────────────────────────────────────────────────
  '/api/health': ['GET'],
  // 存活/就绪分离。两者都必须在此登记——漏登记的后果是
  // **不受 method 守卫覆盖**（任意动词放行、不 405），正是本表存在的理由；
  // 机检 `node scripts/check-route-methods.mjs` 会以 exit 1 抓住漏登记。
  '/api/live': ['GET'],   // 极轻存活 + 版本标识（AppUpdateWatcher 每 60s 打它，零 I/O）
  '/api/ready': ['GET'],  // 就绪探测（读库；探针/运维用，前端不打）
  '/api/state': ['GET', 'POST'], // GET 读组装态 / POST 持久化（merge 或全量）
  // O1：`/` 专题总览首屏聚合（只读；20–30 行，~25KB raw / ~6KB gzip）。
  // /api/state 解耦是硬要求：新首页**零** `/api/state` 请求（见任务书）。
  '/api/stories/overview': ['GET'],
  // ── 按页只读视图（/api/view/today|ledger|story/:id）─────────────────────────
  // 前缀登记：三个端点共用一条（check-route-methods 按 startsWith 前缀对齐）。
  '/api/view/': ['GET'],
  // ── 账号 / 到期提醒 / 周报─────────────────────────────
  // 账号：GET 读设置 / PUT upsert（前端 AccountModal 两处调用）。
  // 提醒：GET 只读到期列表（前端 WatchlistPage）；周报：GET 只读回顾。
  // 三条都必须登记——漏登记 = 不受 method 守卫覆盖（任意动词放行），
  // `node scripts/check-route-methods.mjs` 会以 exit 1 抓住（见本表头注释）。
  '/api/account': ['GET', 'PUT'],
  '/api/account/digest/send': ['POST'],
  '/api/account/magic/request': ['POST'],
  '/api/account/magic/consume': ['POST'],
  '/api/reminders': ['GET'],
  '/api/digest/weekly': ['GET'],
  // .5-a：跨 story 时间窗事件流（迁移第一交付物，设计见）。**登记的理由与
  // 其余条目同**：不登记 ⇒ 不受 method 守卫覆盖（任意动词放行、不 405），而机检
  // `scripts/check-route-methods.mjs` 会以 exit 1 抓住漏登记（"忘了同步"是设计上要变红的）。
  // ⚠ 它**有意不落** `/api/v2/*`（组合视图 ≠ v2资源族实例），故必须在这里出现——
  // 见本文件 `/api/feed` 路由块顶部的落址说明。
  '/api/feed': ['GET'],
  '/api/records': ['GET'],
  '/api/brief/morning': ['GET'],
  '/api/progress': ['GET'], // SSE 长连接（EventSource，只发 GET）
  '/api/spot': ['GET'],
  '/api/spot/daily': ['GET'],
  '/api/commodity/prices': ['GET'],
  '/api/quotes': ['GET'],
  '/api/index/quotes': ['GET'],
  '/api/macro/calendar': ['GET'],
  '/api/forecast/hit-history': ['GET'],
  '/api/portfolio/virtual': ['GET'],
  '/api/industry/supply-demand': ['GET'],
  '/api/ogimage': ['GET'],
  '/api/watchlists': ['GET', 'PUT'], // 读清单 / 覆盖写（前端 watchlists.ts 两处调用）
  // 个股旁路（不进 story 视图，前端组件内直读）
  '/api/stock/snapshot': ['GET'],
  '/api/stock/snapshots': ['GET'],
  '/api/stock/history': ['GET'],
  '/api/stock/prediction-progress': ['GET'],
  '/api/stock/screener': ['GET'],
  '/api/stock/logo': ['GET'],
  '/api/stock/fundamentals': ['GET'],
  '/api/stock/layer-signals': ['GET'],
  '/api/sectors': ['GET'], // 板块层（宏观内容补强，游客可读，进程内5分钟缓存）
  '/api/regime': ['GET'], // 今日市场环境（游客可读，60s缓存）
  '/api/market/flows': ['GET'], // 港股资金与筹码（HKEX每日报告，只读）
  '/api/stock/ma-signals': ['GET'],
  '/api/stock/project-profile': ['GET'],
  '/api/stock/peer-table': ['GET'],
  '/api/stock/motive-review': ['GET', 'POST'], // GET 读缓存 / POST 生成（前端两态都在用）
  // ── 写端点（adminOk 门控）────────────────────────────────────────────────
  '/api/admin/check': ['POST'],
  '/api/admin/ops': ['GET'],
  '/api/admin/test-alert': ['POST'],
  '/api/admin/backup': ['GET'],
  '/api/admin/restore': ['POST'],
  '/api/admin/reset-forecasts': ['POST'],
  '/api/admin/run-cron': ['POST'],
  '/api/admin/jobs/': ['GET'],
  '/api/admin/add-stock': ['POST'],
  '/api/images/backfill': ['POST'],
  '/api/sweep': ['POST'],
  '/api/story/forecast': ['POST'],
  '/api/story/analysis': ['POST'],
  '/api/bootstrap': ['POST'],
  '/api/tickers': ['POST'],
  // ── 游客写端点（限流；无需令牌）──────────────────────────────────────────
  '/api/analytics/event': ['POST'], // sendBeacon（POST）+ fetch 兜底，两处都是 POST
  '/api/feedback': ['POST'],
  // ── 前缀键（动态段；以 '/' 结尾，**必须排在精确键之后匹配**）──────────────
  '/api/story/': ['GET'], // /api/story/:id/events、/api/story/:id/detail
  '/api/event/': ['GET'], // /api/event/:id
}

/**
 * 表内命中判定。返回 `{ key, methods }`（命中）或 `null`（未声明 → 原流程）。
 * 先精确匹配，再取**最长**前缀键（前缀键以 '/' 结尾；保证 `/api/story/forecast` 这类
 * 精确路由不被同前缀的动态段条目吞掉）。
 */
function routeMethodsFor(pathname) {
  const exact = ROUTE_METHODS[pathname]
  if (exact) return { key: pathname, methods: exact }
  let best = null
  for (const key of Object.keys(ROUTE_METHODS)) {
    if (!key.endsWith('/')) continue
    if (key.length <= (best?.length ?? 0)) continue
    if (pathname.startsWith(key)) best = key
  }
  return best ? { key: best, methods: ROUTE_METHODS[best] } : null
}

// 按包含投影与 detail 变体的 ETag 复用序列化串和 gzip，只缓存最近一项。
// 压缩不改变 ETag。用 Vary: Accept-Encoding 区分传输编码。
// 实际载荷大小随数据量变化，见 /api/health 中的体积采样。
let respCache = null

// 响应缓存观测（健康面）：hits 增长说明"同一份内容被反复序列化+压缩"的浪费正被消除。
export function gzipCacheStats() {
  return respCache
    ? { keyed: true, hits: respCache.hits, bodyBytes: respCache.body.length, gzipBytes: respCache.gzip?.length ?? 0 }
    : { keyed: false, hits: 0, bodyBytes: 0, gzipBytes: 0 }
}

const wantsGzip = req => /\bgzip\b/.test(String(req.headers?.['accept-encoding'] ?? ''))

function sendJsonBytes(res, code, headers, body, gzip) {
  const meta = { 'Content-Type': 'application/json', ...headers, Vary: 'Accept-Encoding' }
  if (gzip) {
    meta['Content-Encoding'] = 'gzip'
    meta['Content-Length'] = gzip.length
  }
  res.writeHead(code, meta)
  return res.end(gzip ?? body)
}

// State projection hashes include the detail variant. A matching hash lets us skip
// serialization. HEAD requests never populate the cache or the size samples.
function sendJsonMaybeGzip(res, req, code, obj, headers, sampleLabel, cacheKey) {
  if (isHeadRequest(res)) return sendJsonBytes(res, code, headers)
  const compress = wantsGzip(req)
  let entry = cacheKey != null && respCache?.key === cacheKey ? respCache : null
  if (entry) entry.hits++
  if (!entry || (compress && !entry.gzip)) {
    const body = entry?.body ?? JSON.stringify(obj)
    const rawBytes = entry?.rawBytes ?? Buffer.byteLength(body)
    const gzip = compress ? gzipSync(Buffer.from(body)) : null
    entry = { key: cacheKey, body, rawBytes, gzip, hits: 0 }
    if (cacheKey != null) respCache = entry
  }
  const gzip = compress ? entry.gzip : null
  recordStateSizeSample(sampleLabel, entry.rawBytes, gzip?.length ?? null)
  return sendJsonBytes(res, code, headers, entry.body, gzip)
}

// Feed and records already have serialized bodies. Records also cache their compressed bytes.
function sendConditionalJson(res, req, { body, etag, gzip }, extra = {}) {
  const headers = { ETag: etag, ...extra, Vary: 'Accept-Encoding' }
  if (req.headers['if-none-match'] === etag) return sendStatus(res, 304, headers)
  if (isHeadRequest(res)) return sendJsonBytes(res, 200, headers)
  const compressed = wantsGzip(req) ? gzip ?? gzipSync(Buffer.from(body)) : null
  return sendJsonBytes(res, 200, headers, body, compressed)
}

// 只统计默认 /api/state 变体，原始与 gzip 字节分别记录。
// null 表示还没有样本，不能当成零字节。
const stateSizeSample = {
  default: { raw: null, rawAt: null, gzip: null, gzipAt: null },
  otherVariants: {}, // label（如 'detail=omit'）→ { raw, rawAt, gzip, gzipAt }
}
function recordStateSizeSample(label, rawBytes, gzipBytes) {
  const at = new Date().toISOString()
  const slot = label === ''
    ? stateSizeSample.default
    : (stateSizeSample.otherVariants[label] ??= { raw: null, rawAt: null, gzip: null, gzipAt: null })
  slot.raw = rawBytes
  slot.rawAt = at
  if (gzipBytes != null) {
    slot.gzip = gzipBytes
    slot.gzipAt = at
  }
}
function stateSizeHealth() {
  const d = stateSizeSample.default
  const other = {}
  for (const [label, s] of Object.entries(stateSizeSample.otherVariants)) other[label] = { ...s }
  return {
    unit: 'bytes',
    // 缺省下发形态两轴（台账消费的就是这一档）
    raw: d.raw,
    rawEncoding: 'identity',        // 未压缩
    rawAt: d.rawAt,                 // raw 的采样时刻（该形态最近一次下发）
    gzip: d.gzip,
    gzipEncoding: 'gzip',           // Content-Encoding: gzip（**非 br**；本服务不产 br）
    gzipAt: d.gzipAt,               // gzip 轴的采样时刻（可能早于 rawAt：该次未协商 gzip）
    sampledAt: [d.rawAt, d.gzipAt].filter(Boolean).sort().at(-1) ?? null,
    defaultVariant: LIMITS.state.defaultDetail, // 缺省形态标识（当前 'full'）
    // 非缺省变体（?detail=omit 等）单独记账，绝不与主档混算（体积差一档 = 假回落）
    otherVariants: Object.keys(other).length ? other : null,
  }
}

function sendStatus(res, code, headers = {}) {
  res.writeHead(code, headers)
  res.end()
}

// /api/health 的轻量数据健康探针：单次 GROUP BY + 两个 COUNT，不组装全量 state。
function dataHealthProbe() {
  try {
    if (!usingNormalized()) return null
    const db = nodeDb()
    const origins = {}
    for (const r of db.prepare(`SELECT COALESCE(origin, 'legacy') AS o, COUNT(*) AS c FROM event_entities GROUP BY o`).all()) origins[r.o] = r.c
    return {
      linkOrigins: origins,
      emptyTrackedEntities: db.prepare(`SELECT COUNT(*) AS c FROM entities en WHERE tracked=1 AND NOT EXISTS (SELECT 1 FROM event_entities ee WHERE ee.entity_ref=en.ref)`).get().c,
      events: db.prepare(`SELECT COUNT(*) AS c FROM events`).get().c,
    }
  } catch {
    return null
  }
}

// 直接读取 serverCron 元数据。预取任务可能只更新 meta，
// 此时缓存快照里的时间和错误会落后于实际状态。
function readServerCronMeta() {
  try {
    if (stateCacheInfo()) {
      const cached = readStateFileCached()
      if (cached) return cached.meta?.serverCron ?? {}
    }
    const row = nodeDb().prepare(`SELECT value FROM meta WHERE key='app'`).get()
    if (!row?.value) return {}
    return JSON.parse(row.value)?.serverCron ?? {}
  } catch {
    return {}
  }
}

function eodNewsPrefetchHealthProbe() {
  const mem = eodNewsPrefetchCronHealth()
  let persistedLastAttemptAt = null
  let persistedFailures = 0
  let persistedError = null
  try {
    const sc = readServerCronMeta()
    const attemptMs = Number(sc.lastEodNewsPrefetchAt ?? 0)
    persistedLastAttemptAt = attemptMs > 0 ? new Date(attemptMs).toISOString() : null
    persistedFailures = Number(sc.eodNewsPrefetchConsecutiveFailures ?? 0) || 0
    persistedError = sc.eodNewsPrefetchError ?? null
  } catch { /* 读不到持久态就只报内存态 */ }
  const lastError = mem.lastError ?? persistedError ?? null
  const consecutiveFailures = Number(mem.consecutiveFailures ?? persistedFailures ?? 0) || 0
  return {
    lastAttemptAt: mem.lastAttemptAt ?? persistedLastAttemptAt ?? null,
    consecutiveFailures,
    lastError,
    degraded: consecutiveFailures > 0 || Boolean(lastError),
    judge: 'at=最近成功完成；lastAttemptAt=最近开跑（失败也记）；degraded=true ⇒ 有连续失败或未清除的错误记录（批次仍在跑，失败非致命）',
  }
}

// LLM 兜底的可用性按观测窗口计算。旧失败不能代表当前鉴权状态，
// 但没有可靠时间戳的失败仍须上报。
const LLM_ERR_PROVIDER_RE = /(Doubao|DeepSeek)\s+(\d{3})/
const LLM_ERR_CODE_RE = /"code"\s*:\s*"([A-Za-z_]{2,40})"/
function llmFallbackHealth(costSnapshot) {
  const judge = 'healthy：本窗口内有成功调用且最后一条错误早于窗口起点 ⇒ true(state=ok)；本窗口内发生的错误 ⇒ false(401/403→auth_error，其它→error)，优先级高于"错误很旧"；窗口内 0 次成功调用且最后一条错误早于窗口起点 ⇒ null(state=stale：旧证据已过期，既不能判绿也不能判红，lastError/lastErrorAgeMs 仍如实回传；窗口起点或错误时刻不可知时不降级、仍报 error)；无成功也无错误记录 ⇒ null(state=unknown)'
  const configured = Boolean(ARK_API_KEY)
  const calls = Number(costSnapshot?.usage?.doubao?.calls ?? 0) || 0
  if (!configured) {
    return { configured: false, healthy: false, state: 'not_configured', successfulCallsInWindow: calls, lastError: null, lastErrorAgeMs: null, judge }
  }
  let sc = {}
  try { sc = readServerCronMeta() } catch { sc = {} }
  const structured = sc.llmProviderErrors?.doubao ?? null
  let legacy = null
  const m = String(sc.lastError ?? '').match(LLM_ERR_PROVIDER_RE)
  if (m && m[1] === 'Doubao') {
    const atMs = Number(sc.lastErrorAt ?? 0)
    legacy = {
      at: atMs > 0 ? new Date(atMs).toISOString() : null,
      status: Number(m[2]),
      code: String(sc.lastError ?? '').match(LLM_ERR_CODE_RE)?.[1] ?? null,
    }
  }
  const lastError = structured ?? legacy
  const windowStart = Number(costSnapshot?.meterWindowStartedAt ?? 0) || 0
  const errAtMs = lastError?.at ? Date.parse(lastError.at) : NaN
  // 「错误早于本窗口起点」= 可证明的旧证据（错误时刻与窗口起点都可得）
  const errorOlderThanWindow = Boolean(lastError) && Number.isFinite(errAtMs) && windowStart > 0 && errAtMs < windowStart
  const successAfterError = calls > 0 && errorOlderThanWindow
  // stale = 窗口内无成功调用（0 次 ⇒ 本窗口内既无成功也无失败证据）且仅有过期旧错误
  const staleEvidence = calls === 0 && errorOlderThanWindow
  const isAuth = Boolean(lastError) && (lastError.status === 401 || lastError.status === 403)
  let healthy
  let state
  if (successAfterError) { healthy = true; state = 'ok' }
  else if (staleEvidence) { healthy = null; state = 'stale' }
  else if (lastError) { healthy = false; state = isAuth ? 'auth_error' : 'error' }
  else if (calls > 0) { healthy = true; state = 'ok' }
  else { healthy = null; state = 'unknown' }
  return {
    configured: true,
    healthy,
    state,
    successfulCallsInWindow: calls,
    meterDay: costSnapshot?.meterDay ?? null,
    meterWindowStartedAt: windowStart > 0 ? new Date(windowStart).toISOString() : null,
    // 自证字段：state='stale' 的依据（错误是否可证明早于本窗口起点；null=不可知）
    errorOlderThanWindow: lastError ? errorOlderThanWindow : null,
    lastError: lastError
      ? { at: lastError.at ?? null, provider: 'doubao', status: lastError.status ?? null, code: lastError.code ?? null }
      : null,
    lastErrorAgeMs: Number.isFinite(errAtMs) ? Math.max(0, Date.now() - errAtMs) : null,
    judge,
  }
}

// /api/records：公开数据共享短 TTL 响应缓存；storyRecordsAll、JSON 与 gzip 同属一个 flight。
// stateCacheVersion 覆盖本进程写后的主动失效，PRAGMA data_version 覆盖其他连接/进程写入。
// 代际在 flight 中途变化时排队重建，而不是并发重算或把写前结果当写后新值返回。
let recordsResponseCache = null
let recordsResponseFlight = null
function recordsGeneration(db) {
  const row = db.prepare('PRAGMA data_version').get()
  const dataVersion = Number(row?.data_version)
  if (!Number.isFinite(dataVersion)) throw new Error('records data_version unavailable')
  return `${stateCacheVersion}:${dataVersion}`
}
async function recordsResponse(db) {
  const generation = recordsGeneration(db)
  const now = Date.now()
  if (recordsResponseCache
      && recordsResponseCache.generation === generation
      && now - recordsResponseCache.at < LIMITS.readGovernance.recordsTtlMs) {
    return recordsResponseCache
  }
  if (recordsResponseFlight) {
    if (recordsResponseFlight.generation === generation) return recordsResponseFlight.promise
    return recordsResponseFlight.promise.catch(() => null).then(() => recordsResponse(db))
  }
  const flight = {}
  flight.generation = generation
  flight.promise = (async () => {
    await new Promise((resolve) => setImmediate(resolve))
    for (;;) {
      const builtGeneration = recordsGeneration(db)
      const payload = storyRecordsAll(db, { snapshotDbPath: DB_FILE })
      const body = JSON.stringify(payload)
      const gzip = gzipSync(Buffer.from(body))
      const etag = `W/"records-${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`
      // 中途有提交则丢弃本次产物；在同一 flight 内串行重建，不能递归等待自身。
      if (recordsGeneration(db) !== builtGeneration) {
        await new Promise((resolve) => setImmediate(resolve))
        continue
      }
      const built = { generation: builtGeneration, at: Date.now(), body, gzip, etag }
      recordsResponseCache = built // 只在代际稳定且构建/序列化/压缩成功后更新；错误绝不缓存。
      return built
    }
  })().finally(() => {
    if (recordsResponseFlight === flight) recordsResponseFlight = null
  })
  recordsResponseFlight = flight
  return flight.promise
}
// ETag 取数：哈希一律来自**内容**，不是进程内计数——
//   · `contentHash` 显式传入（GET /api/state 传缓存条目里的 hash——**不每请求重算**）。
//   · 缺省兜底：按当前 state 现算（POST /api/state 的 state 走 readStateFile() 新鲜组装、
//     不经组装缓存，故由调用点不传第三参、落到这里；同一内容与 GET 必得同一 ETag）。
//     宁可多算一次，也绝不发出「无内容种子」的 ETag——那会静默破坏「同 ETag ⇒ 同内容」。
function stateCacheHeaders(state, variant = '', contentHash = null) {
  return {
    'Cache-Control': 'private, no-cache',
    ETag: stateEtag(contentHash ?? stateContentHash(state), variant),
  }
}

// 写请求遥测仅记录方法、去掉查询串的路径、时间和字节数，包含 413。
// 不要记录正文或凭据，遥测异常不得中断写入。
// JSON 解析失败统一返回 400，不回显解析器原文。
function noteWriteTelemetry(req, bytes, opts) {
  try { recordWriteTelemetry(req, bytes, opts) } catch { /* 遥测绝不影响写路径 */ }
}
async function readBody(req, { maxBytes = Math.max(1024, LIMITS.maxBodyBytes) } = {}) {
  // state/restore 不传选项，保持原大上限；小 JSON 路由显式传端点级小上限。
  let result
  try {
    result = await readRequestBody(req, { maxBytes })
  } catch (err) {
    noteWriteTelemetry(req, Number(err.bytes ?? 0), { overLimit: err.code === 'BODY_TOO_LARGE' })
    throw err
  }
  const { raw, bytes } = result
  noteWriteTelemetry(req, bytes) // 成功读取（含空 body=0B）都记；非写方法在此被过滤
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    console.warn(`[http] 请求体不是合法 JSON：${req.method} ${String(req.url ?? '').split('?')[0]}（${bytes} B）`)
    const err = new Error('请求体不是合法 JSON')
    err.statusCode = 400
    err.code = 'INVALID_JSON'
    throw err
  }
}

// ── SSRF-safe og:image ──────────────────────────────────────────────────────
// security-fetch 在每跳同时完成 DNS 全结果校验和已验证 IP 固定连接；这里只保留
// OG 业务判据、12s 总超时与 HTML 硬上限。外部 signal 用于客户端断连立即取消。
async function fetchOgImageSafe(target, { signal } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12_000)
  const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  try {
    const res = await secureFetchWithRedirects(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36' },
      signal: combined,
      maxRedirects: 4,
    })
    if (!res.ok) { cancelSecureResponse(res); return null }
    const ctype = res.headers.get('content-type') ?? ''
    if (!/^(text\/html|application\/xhtml\+xml)/i.test(ctype)) { cancelSecureResponse(res); return null }
    const html = await readResponseText(res, { maxBytes: LIMITS.externalFetch.ogImageBytes, signal: combined })
    const rawImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i)?.[1] ?? null
    if (!rawImage) return null
    try { return usableImage(new URL(decodeEntities(rawImage).trim(), res.url).toString()) }
    catch { return usableImage(decodeEntities(rawImage).trim()) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

const PROGRESS_ID_RE = /^[a-zA-Z0-9:_-]{8,120}$/

// 建实体必触发回填（治本三件套之二）：排队器需要 nodeDb 句柄
// （drain 时才取，与 openDb 生命周期解耦）。SPOT-* 商品实体在队列入口跳过。
initEntityBackfill({ getDb: () => nodeDb() })

// ── 宏观形态停用路径表（v0.4）─────────────────────────────
// ⚠ 写成**表 + 判据函数**，不写 `pathname === '/api/...'` 字面量：
//   `scripts/check-route-methods.mjs` 会把源码里所有 `pathname === '<路径>'` /
//   `pathname.startsWith('<路径>')` 抽出来与 ROUTE_METHODS 求差，而这些不是路由
//   （是"已有的路由在 macro 下一律 404"），写成字面量会让机检误判为漏登记。
// 停用清单：/api/stock/*（含 snapshot/history/...）、/api/regime、/api/sectors、
//   /api/market/flows、/api/v2/markets*（含 indices）、/api/spot、/api/spot/daily、
//   以及管理端 add-stock（会建 entity + 排回填 = EODHD/datapro 请求）。
const MACRO_DISABLED_EXACT = new Set([
  '/api/regime', '/api/sectors', '/api/market/flows',
  '/api/v2/markets', '/api/spot', '/api/admin/add-stock',
  // 行情读口补充（「行情全部下线」）：前端已不调用，但公开 API 也不应继续回价格。
  '/api/quotes', '/api/index/quotes', '/api/commodity/prices',
])
const MACRO_DISABLED_PREFIXES = ['/api/stock/', '/api/v2/markets/', '/api/spot/']
function isMacroDisabledPath(pathname) {
  return MACRO_DISABLED_EXACT.has(pathname) || MACRO_DISABLED_PREFIXES.some((p) => pathname.startsWith(p))
}

// Endpoints can have separate counters while sharing a configured budget.
function withinRateLimit(req, bucket, [limit, windowMs] = LIMITS.rate[bucket]) {
  return rateLimitOk(req, bucket, { limit, windowMs })
}

// Keep a lease through the final write. A rejected task never acquires a lease.
async function runAdminTask(res, started, work) {
  if (!started.ok) return send(res, 409, { error: started.error, code: started.code, task: started.task })
  const stopLease = startTaskLease(started.task)
  const outcome = { status: 'done', detail: '' }
  try {
    return await work(started.task, outcome)
  } catch (err) {
    outcome.status = 'failed'
    outcome.detail = String(err?.message ?? err)
    throw err
  } finally {
    try { stopLease() } catch { /* Still record the task outcome. */ }
    finishTask(started.task, outcome.status, outcome.detail)
  }
}

async function generateStoryResult(req, res, kind) {
  if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
  if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
  const body = await readBody(req)
  const storyId = typeof body.storyId === 'string' ? body.storyId : ''
  if (isMacro() && storyId && isHiddenStoryId(storyId)) return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
  const expected = storyRevisions().get(storyId)
  const state = readStateFile()
  const story = (state.stories ?? []).find(s => s?.id === storyId)
  if (!story) return send(res, 404, { error: '专题不存在或 state 尚未同步' })
  const analysis = kind === 'analysis'
  if (analysis && storyKindOf(story) !== 'stock') return send(res, 400, { error: '基本面分析仅适用于个股页' })
  if (body.llmCap === true) {
    const gate = await autoBudgetGate(analysis ? '基本面分析' : '生成预测')
    if (!gate.ok) return send(res, 429, { error: gate.reason, code: 'BUDGET_CAP' })
  }

  const started = beginTask(kind, storyId, `${analysis ? '基本面分析' : '预测'}：${story.title}`)
  return runAdminTask(res, started, async (task, outcome) => {
    const result = analysis
      ? await analyzeStockEntity(story)
      : await forecastStoryEvents(story, { force: body.force === true })
    if (!analysis && result.skipped) {
      outcome.status = 'skipped'
      outcome.detail = result.reason ?? 'below threshold'
      return send(res, 400, {
        error: result.reason,
        code: 'FORECAST_THRESHOLD',
        events: (story.events ?? []).length,
        minEvents: FORECAST_MIN_EVENTS,
        hint: result.skipped === 'out-of-scope' ? '个股仅支持基本面分析' : '如需强行生成请传 force:true',
      })
    }

    // Reload inside the write transaction so inference cannot overwrite a concurrent edit.
    const committed = withTaskOwner(task, () => commitGeneration(storyId, expected, result, { analysis }))
    outcome.detail = analysis ? `${result.sections.length} sections` : `${result.events.length} predictions`
    return send(res, 200, analysis ? { analysis: result } : { forecast: committed.forecast })
  })
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const { pathname } = url

    // ── method 守卫（｜必须先于一切路由分发）──────────────────────────────
    // 表内命中才判：pathname 未声明 → routeHit=null → **原样落到下面的既有 if-else**
    // （404 语义不变；绝不把未声明路径改判 405）。
    // OPTIONS：标准预检动词 → 204 + Allow（无 CORS 头，同源语义不变），不适用 405 规则。
    // 405 响应的 `Allow` 列**实际被允许**的动词（形如 `Allow: GET, HEAD`；声明了 GET 才派生出
    // HEAD，见下），与 RFC 9110 语义一致。
    // ⚠ 未声明路径的 404 语义**不得**被 HEAD 派生波及：`HEAD /api/not-a-route` 仍走
    // if-else 落空 → 404（回归判据之一，实测覆盖）。
    const routeHit = routeMethodsFor(pathname)
    if (routeHit) {
      const allowed = routeHit.methods
      // ── HEAD 派生：声明集合含 GET ⇒ 同时允许 HEAD ──────────────────
      // **在判定处派生，不改上面 ROUTE_METHODS 的字面声明值**（表是机检
      // `scripts/check-route-methods.mjs` 的口径真源，动词集合仍如实写「实际在用的动词」；
      // 派生只是守卫的判定规则）。依据 RFC 9110：HEAD「与 GET 相同，只是服务端
      // **不得**发送内容」⇒ 支持 GET 的服务**应当**同时支持 HEAD。
      // 为什么必须修（对外回归，非「更严格」）：`/api/health` 是最典型的存活探针端点，
      // 而**绝大多数监控/拨测工具默认用 HEAD**（`curl -I` 是最自然的写法）⇒ 外部拨测会从
      // 「健康」翻成「405 = 站点故障」；且 CDN/负载均衡的健康检查、运维习惯用法**都不在仓里**，
      // 永远 grep 不到—— 当初的安全论证「全仓无 HEAD 调用」是**仓内范围**的，不足以担保
      // 对外语义变更。
      const headAllowed = allowed.includes('GET')
      // `Allow` 如实列出**实际被允许**的动词 = 声明集合 ∪（声明了 GET 时）HEAD。
      // 去重是防御性写法：若日后有人把 'HEAD' 直接写进 ROUTE_METHODS，Allow 不该出现两份。
      const allowList = headAllowed && !allowed.includes('HEAD') ? [...allowed, 'HEAD'] : allowed
      if (req.method === 'OPTIONS') {
        return sendStatus(res, 204, { Allow: [...allowList, 'OPTIONS'].join(', ') })
      }
      if (!allowed.includes(req.method) && !(req.method === 'HEAD' && headAllowed)) {
        return send(res, 405, {
          error: '请求方法不被允许',
          code: 'METHOD_NOT_ALLOWED',
          allow: allowList,
        }, { Allow: allowList.join(', ') })
      }
    }

    // ── HEAD 分发归一（同单）：HEAD 走 GET 的处理器 ─────────────────────────────
    // 动词已被守卫放过。HEAD 与 GET 的**唯一**差别是「不发体」，其余（状态码、全部头、
    // ETag/Cache-Control/Vary、命中哪条路由分支）必须逐字相同 ⇒ 就地归一成 'GET'，
    // 让下面**一条都不改**的 if-else 路由串按 GET 跑（否则每条路由的 `req.method === 'GET'`
    // 判据都会落空 → 404，那正是修的这半边）。「不发体」由两层保证：
    //   ① Node 对 HEAD 请求把 ServerResponse 的 `_hasBody` 置 false，`res.write/end` 的载荷
    //      一律丢弃（实测：连 `Transfer-Encoding: chunked` 都不发）；
    //   ② 大响应（`sendJsonMaybeGzip`）另有 HEAD 快路径，免得「只为发头」付 12 MB 序列化。
    // 副作用纪律：归一后 `req.method` 在**日志**里也会显示 GET，故错误日志改读
    // `isHeadRequest(res)` 还原真实动词（见下方 catch）；`HEAD_REQUEST` 标记随 res 走完全程。
    if (req.method === 'HEAD') {
      res[HEAD_REQUEST] = true
      req.method = 'GET'
    }

    // ── 宏观形态路由闸（v0.4）──────────────────────────────
    // macro 下个股/行情族端点整族 404（{ code:'DISABLED_IN_MACRO_MODE', mode:'macro' }），
    // 而不是返回空数据：空数据会被前端读成"暂无"（与故障不可区分），404 才是"该能力已停"。
    // 放在 method 守卫之后：非法动词仍先按 405 语义处理，HTTP 语义不被模式闸改写。
    // ⚠ 原文写 `{ error: 'disabled', mode: 'macro' }`，本实现在此基础上加
    // `code` 字段（机检/前端可按code精确判别，error字段保留原词以兼容文案）。
    // 停用清单（表）：/api/stock/* /api/regime /api/sectors /api/market/flows
    //   /api/v2/markets* /api/spot /api/spot/daily。
    if (isMacro() && isMacroDisabledPath(pathname)) {
      return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
    }

    // 昂贵公开读口独立每 IP 桶；默认值远高于既有轮询/详情访问频率，HEAD 与 GET 同闸。
    let expensiveRead = null
    if (pathname === '/api/health') expensiveRead = { bucket: 'health', rate: LIMITS.rate.health }
    else if (pathname === '/api/records') expensiveRead = { bucket: 'records', rate: LIMITS.rate.records }
    else if (pathname.startsWith('/api/story/') && (pathname.endsWith('/events') || pathname.endsWith('/stats'))) {
      expensiveRead = { bucket: 'story-read', rate: LIMITS.rate.storyRead }
    }
    if (expensiveRead) {
      const [limit, windowMs] = expensiveRead.rate
      if (!rateLimitOk(req, expensiveRead.bucket, { limit, windowMs })) {
        return send(res, 429, { error: 'Too many requests', code: 'RATE_LIMITED' }, { 'Cache-Control': 'no-store' })
      }
    }

    // 存活探针供前端轮询，零数据库和文件 I/O。进程标识用于发现重启。
    // 禁止缓存，避免中间层用旧响应掩盖服务中断。
    if (pathname === '/api/live') {
      return send(res, 200, {
        ok: true,
        version: {
          startedAt: processStartedAt,
          startedAtIso: new Date(processStartedAt).toISOString(),
        },
        // 事件循环延迟读数（纯内存，不破坏 liveness 的零 I/O 语义）：
        // 若本端点自身耗时高而 lastP99Ms 也高 ⇒ 请求在排队等 loop，不是端点慢。
        eventLoop: watchdogStatsHandle?.stats?.() ?? null,
      }, { 'Cache-Control': 'no-store' })
    }

    // 就绪探针只读检查持久化和数据库，供运维判断能否接流量。
    // 公开响应不含路径和内部错误。数据库异常不应触发存活探针失败。
    if (pathname === '/api/ready') {
      const storage = persistenceInfo().storage
      const dataHealth = dataHealthProbe()
      const ready = storage === 'sqlite' && dataHealth !== null
      return send(res, ready ? 200 : 503, {
        ok: ready,
        ready,
        version: {
          startedAt: processStartedAt,
          startedAtIso: new Date(processStartedAt).toISOString(),
        },
        checks: { storage, dataHealth },
      }, { 'Cache-Control': 'no-store' })
    }

    // ── /api/stories/overview：`/` 专题总览首屏聚合──────────────
    // 设计/口径全部在 `server/overview-api.mjs` 头注释（单一真源）。本处只做两件事：
    //   ① 路由判据（显式 GET；HEAD 已在上方归一成 GET，由 handler 照常回头）；
    //   ② 传 `nodeDb()` 句柄——handler 纯读，不写库、不组装 state、不触碰 cron。
    // ⚠ 不得在这里顺手 `assembleState()`：那正是本端点要替代的 15MB 首屏依赖。
    if (pathname === '/api/stories/overview' && req.method === 'GET') {
      return handleStoriesOverview(req, res, url, { db: nodeDb() })
    }

    // ── 按页只读视图────────────────────────────────────
    // 判据保留 `pathname.startsWith('/api/view/')` 字面量（check-route-methods 依赖）。
    if (pathname.startsWith('/api/view/') && req.method === 'GET') {
      return handleView(req, res, url, { db: nodeDb() })
    }
    // ── 账号 / 到期提醒 / 周报（留存闭环）───────────────
    // 判据刻意保留 `pathname === '/api/account'` 等字面量：`scripts/check-route-methods.mjs`
    // 按字面量抽取路由并与 ROUTE_METHODS 求差，改成变量/正则会让机检判红。
    // 三个 handler 都是纯读或按凭证明文 upsert：不触 LLM、不组装 state、不写内容表。
    if (pathname === '/api/account') {
      return handleAccount(req, res, url, { db: nodeDb(), readBody: (request) => readBody(request, { maxBytes: LIMITS.bodyBytes.account }), send })
    }
    // magic-link 登录/找回：账号只存哈希，无法回显旧凭证；
    // 做法是验证邮箱一次性令牌后**签发新凭证、替换 account_hash**，关注/偏好随行保留。
    // 请求端永不泄露邮箱是否存在，统一返回 ok。
    if (pathname === '/api/account/magic/request' && req.method === 'POST') {
      if (!withinRateLimit(req, 'magic-request', LIMITS.rate.magic)) return send(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' })
      const body = await readBody(req, { maxBytes: LIMITS.bodyBytes.magic })
      const email = String(body?.email ?? '').trim().toLowerCase()
      if (!email || email.length > 254 || !email.includes('@')) return send(res, 400, { ok: false, error: '邮箱格式不正确' })
      if (!cooldownOk('magic-email', email, LIMITS.readGovernance.magicCooldownMs)) return send(res, 200, { ok: true, configured: mailConfigured() })
      const db = nodeDb()
      try {
        ensureAccountsTable(db)
        cleanupMagicTokens(db)
        if (mailConfigured()) {
          const rows = db.prepare(`SELECT account_hash FROM accounts WHERE lower(email)=? LIMIT 3`).all(email)
          const site = siteOrigin()
          for (const row of rows) {
            const token = randomBytes(24).toString('base64url')
            const hash = createHash('sha256').update(token).digest('hex')
            db.exec('BEGIN IMMEDIATE')
            try {
              db.prepare(`DELETE FROM account_magic_tokens WHERE account_hash=?`).run(row.account_hash)
              db.prepare(`INSERT INTO account_magic_tokens (token_hash, account_hash, expires_at, created_at) VALUES (?,?,?,?)`)
                .run(hash, row.account_hash, Date.now() + 15 * 60_000, new Date().toISOString())
              db.exec('COMMIT')
            } catch (err) {
              try { db.exec('ROLLBACK') } catch { /* ignore */ }
              throw err
            }
            await sendMail({
              to: email,
              subject: 'Blue Line 登录/找回链接（15 分钟有效）',
              text: `打开以下链接登录并获取新的账号凭证：\n${site}/account/magic?token=${token}\n\n15 分钟内有效；如果不是你发起的，请忽略。`,
              html: `<p>打开以下链接登录并获取新的账号凭证：</p><p><a href="${site}/account/magic?token=${token}">${site}/account/magic?token=…</a></p><p>15 分钟内有效；如果不是你发起的，请忽略。</p>`,
            })
          }
        }
      } catch { /* 统一不暴露账号是否存在/邮件失败 */ }
      return send(res, 200, { ok: true, configured: mailConfigured() })
    }
    if (pathname === '/api/account/magic/consume' && req.method === 'POST') {
      if (!withinRateLimit(req, 'magic-consume', LIMITS.rate.magic)) return send(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' })
      const body = await readBody(req, { maxBytes: LIMITS.bodyBytes.magic })
      const token = String(body?.token ?? '').trim()
      if (!token || token.length > 200) return send(res, 400, { ok: false, error: '令牌无效' })
      const db = nodeDb()
      ensureAccountsTable(db)
      cleanupMagicTokens(db)
      const hash = createHash('sha256').update(token).digest('hex')
      const row = db.prepare(`SELECT account_hash, expires_at, used_at FROM account_magic_tokens WHERE token_hash=?`).get(hash)
      if (!row || row.used_at || Number(row.expires_at) < Date.now()) return send(res, 400, { ok: false, error: '链接已失效，请重新获取' })
      const credential = `bl1_${randomBytes(24).toString('base64url')}`
      const newHash = createHash('sha256').update(credential).digest('hex')
      const now = new Date().toISOString()
      // node:sqlite 的 DatabaseSync 没有 better-sqlite3 的 db.transaction()；显式事务。
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare(`UPDATE accounts SET account_hash=?, updated_at=? WHERE account_hash=?`).run(newHash, now, row.account_hash)
        try { db.prepare(`UPDATE watchlists SET account=? WHERE account=?`).run(newHash, row.account_hash) } catch { /* 表未建 */ }
        db.prepare(`DELETE FROM account_magic_tokens WHERE account_hash=? OR token_hash=?`).run(row.account_hash, hash)
        db.exec('COMMIT')
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw err
      }
      return send(res, 200, { ok: true, credential, accountHash: newHash })
    }
    // 手动发送周报：只认账号哈希 + accounts.email；未配置通道时明确返回 503。
    if (pathname === '/api/account/digest/send' && req.method === 'POST') {
      if (!withinRateLimit(req, 'digest-send', LIMITS.rate.digest)) return send(res, 429, { ok: false, error: '发送过于频繁，请稍后再试' })
      const hash = String(req.headers['x-bl-account'] ?? '').trim()
      if (!hash) return send(res, 401, { ok: false, error: '缺少账号头' })
      await readBody(req, { maxBytes: LIMITS.bodyBytes.digest })
      let row = null
      try {
        row = nodeDb().prepare(`SELECT email, prefs FROM accounts WHERE account_hash=?`).get(hash)
      } catch { /* accounts 未建 */ }
      const email = row?.email ? String(row.email) : ''
      if (!email) return send(res, 400, { ok: false, error: '请先在账号设置里填写邮箱' })
      if (!mailConfigured()) return send(res, 503, { ok: false, configured: false, error: '邮件服务尚未启用，请通过站内反馈联系维护者。' })
      if (!cooldownOk('digest-account', hash, LIMITS.readGovernance.digestCooldownMs)) return send(res, 429, { ok: false, error: '发送过于频繁，请稍后再试' })
      const site = siteOrigin()
      const out = await sendMail({
        to: email,
        subject: 'Blue Line 周报 · 到期预测与最近裁决',
        text: `你的 Blue Line 周报已就绪：${site}/watchlist\n\n打开「我的」查看到期提醒、最近裁决与关注专题。`,
        html: `<p>你的 Blue Line 周报已就绪。</p><p><a href="${site}/watchlist">打开「我的」</a>查看到期提醒、最近裁决与关注专题。</p>`,
      })
      return send(res, out.ok ? 200 : 502, { ...out, email })
    }
    if (pathname === '/api/reminders' && req.method === 'GET') {
      return handleReminders(req, res, url, { db: nodeDb(), send })
    }
    if (pathname === '/api/digest/weekly' && req.method === 'GET') {
      return handleWeeklyDigest(req, res, url, { db: nodeDb(), send })
    }

    if (pathname === '/api/feed') {
      const p = parseFeedParams(url.searchParams)
      if (!p.ok) return send(res, 400, { error: p.error, code: p.code })
      let page
      try {
        page = feedWindowPage(nodeDb(), { since: p.since, until: p.until, limit: p.limit, cursor: p.cursor, located: p.located })
      } catch (err) {
        // /api/state 同款纪律：读库失败**绝不**静默回 200 空列表——那会让页面
        // 永远显示"今天没有动态"。记日志 + 告警 + 503，客户端据状态码区分「空窗」与「故障」。
        console.error('[feed] GET /api/feed failed', err)
        void notifyOpsError('feed query failed', err)
        return send(res, 503, { error: 'feed unavailable', code: 'FEED_UNAVAILABLE' }, { 'Cache-Control': 'private, no-cache' })
      }
      return sendConditionalJson(res, req, feedResponse(page, p), { 'Cache-Control': 'private, no-cache' })
    }

    if (pathname === '/api/health') {
      const costSnapshot = await costInfo()
      const health = {
        configured: Boolean(API_KEY || ARK_API_KEY),
        model: API_KEY ? MODEL : ARK_MODEL,
        fallback: ARK_API_KEY ? ARK_MODEL : null,
        // 产品模式（宏观转向）：mode + macro + 隐藏清单，运维一眼可见
        // "现在是不是宏观形态、哪些 story 被软隐藏"。不含密钥/路径，匿名视图也保留。
        productMode: productModeInfo(),
        // 事件循环延迟窗口统计（last/worst p99/max、慢窗计数）——
        // 生产上「API 慢但 Server-Timing build 很快」即可定位为 loop 排队。
        eventLoop: watchdogStatsHandle?.stats?.() ?? null,
        retrieval: MEDIASTACK_KEY && MS_REALTIME_ENABLED ? 'mediastack + gdelt + google-news-rss' : 'gdelt + google-news-rss',
        mediastack: mediastackStatus(),
        datapro: dataproStatus(),
        // 项目参数抽取当日账本：独立于 LLM 全局日计数的
        // paramExtract 调用计数（bumpParamExtractCalls 经 scripts/extract-project-params.mjs
        // 埋点），跨日翻新；自动轮转立项时在此接线 autoBudgetGate。
        paramExtract: paramExtractStatus(),
        // 并购动机综述当日生成数（台账）：
        // 独立计数器（bumpMotiveReviewCalls 埋点）；LLM 成本并入上方 llm 全局日计数。
        motiveReview: motiveReviewStatus(),
        // EODHD 用量 + 新闻预取批次观测（① 体检：newsPrefetch 增补
        // lastAttemptAt/consecutiveFailures/lastError/degraded——失败在健康面可见）。
        eodhd: { ...eodhdStatus(), newsPrefetch: { ...eodhdNewsPrefetchStatus(), ...eodNewsPrefetchHealthProbe() } },
        // 退市核查积压（「下线唯一原则 = 交易所退市」）：候选不自动
        // untrack，pending 存量经此字段可见（告警只打新检出）；人工确认流程见
        // server/delisted-candidates.json 与 scripts/untrack-delisted.mjs。
        delisted: delistedStatus(),
        serverCron: cronHealthBlock(),
        tasks: taskStatus(),
        cost: costSnapshot,
        // ② 兜底（豆包）可用性显式字段（体检）：此前顶层只有
        // fallback:"Volcano Ark"（配置态），401 鉴权失败 4 周也无任何错误字段 = 假绿。
        // 本节按事实判 healthy（详见 llmFallbackHealth 注释），只回结构化字段。
        llmFallback: llmFallbackHealth(costSnapshot),
        // ④ 当前生效的 Ark 端点（本次）：暴露 **实际生效** 的文本/视觉 base
        // （host + path，**不含 query/凭据**）+ model 名。取值经 llm.mjs 的 cfg()（唯一真源，
        // 见 llmEndpointSnapshot 注释），**不另写常量**。
        // 什么需要：→09-16 兜底静默失效一个月的根因是路径写错，而旧路径返回
        // **401（不是 404）**——仅凭 401 分不清「路径错」与「key 错」；本字段让路径一眼可见。
        llmEndpoints: llmEndpointSnapshot(),
        persistence: persistenceInfo(),
        // /api/state 下发体积实测记账：raw/gzip 是
        // HTTP 边界上**实际下发**的字节数（非现场重算、非协商结果外推），两轴各自带采样
        // 时刻与**编码**子字段（rawEncoding=identity / gzipEncoding=gzip，本服务不产 br）。
        // 未采样过 = null 且字段仍在（台账把「今天没采」变成可机检事实）。取数入口见
        // 上方 stateSizeSample / stateSizeHealth 注释（含「只记缺省下发形态、变体另档」口径）。
        stateSize: stateSizeHealth(),
        // 写面遥测（计划）：POST/PUT/PATCH **实际请求体字节**的窗口分位
        // （最近 512 次窗口的 p50/p95/p99/max）+ 累计超 1MB/16MB/413 计数 + 有界路由聚合。
        // 与 stateSize 是两回事：stateSize=读面下发体积（下行），本字段=写面上行体积。
        // 纯内存、零 DB 写入；重启清零 ⇒ 字段在而 samples=0 = 「新代码已加载、尚无写请求」，
        // 字段整体缺失 = 「旧进程未加载」。消费方 = scripts/db-doctor.mjs 的 payload-write-actual
        // （读不到即 INFO/UNAVAILABLE，**不得假绿**）。不记 body/token，匿名视图无需脱敏。
        writeTelemetry: writeTelemetryHealth(),
        // gzip 结果缓存命中：`/api/state` 每次 GET 原都要付
        // 一次 220 ms 的 gzipSync；按 ETag 缓存后同内容只压一次。hits 增长即证明该开销
        // 正被消除（keyed=false 表示尚未有带 cacheKey 的响应经过）。
        gzipCache: gzipCacheStats(),
        // 数据新鲜度：线上 cron 永久关闭是刻意工作流，
        // 但"停摆"此前完全不可见（实测停更 61 小时、首页已展示过期预测，而健康面全绿）。
        // 口径 = stories/entities(tracked).last_refreshed_ms 的最大值 —— **不是 savedAt**
        // （部署重建/浏览器回传/行情旁路写都会刷新 savedAt，用它判会永远报绿）。详见 freshness.mjs。
        freshness: (() => {
          try {
            const f = freshnessOf({ newestRefreshMs: readNewestContentRefreshMs(nodeDb()) })
            return {
              level: f.level,
              ageHours: f.ageHours == null ? null : Number(f.ageHours.toFixed(1)),
              newestRefreshIso: f.newestRefreshIso,
              warnAfterHours: LIMITS.freshness.warnAfterHours,
              criticalAfterHours: LIMITS.freshness.criticalAfterHours,
            }
          } catch (err) {
            return { level: 'unknown', error: String(err?.message ?? err).slice(0, 120) }
          }
        })(),
        // 模拟盘账本新鲜度：asOf 停在三天前而健康面全绿，是本次
        // 「用户先发现数据过期」的直接原因。只读审计（pf_benchmark_bars/pf_equity_snapshots
        // 上的几个 MAX/COUNT），字段 = level + 各市场 axisLast/ledgerLast/未入账交易日数。
        portfolio: (() => {
          try {
            if (!LIMITS.portfolio.enabled || !usingNormalized()) return { enabled: false }
            const a = auditPortfolioFreshness(nodeDb())
            return {
              enabled: true,
              level: a.level,
              staleMarkets: a.staleMarkets,
              thresholds: a.thresholds,
              markets: a.markets.map((m) => ({
                market: m.market, axisLast: m.axisLast, ledgerLast: m.ledgerLast,
                unprocessedSessions: m.unprocessedSessions, axisAgeWeekdays: m.axisAgeWeekdays,
                staleLedger: m.staleLedger, staleAxis: m.staleAxis, empty: m.empty, error: m.error,
              })),
            }
          } catch (err) {
            return { level: 'unknown', error: String(err?.message ?? err).slice(0, 120) }
          }
        })(),
        // 数据健康轻量探针（完整版见 scripts/db-doctor.mjs）：链接来源分布 + 空个股页计数，
        // 让 OpsPanel/告警能看到污染回归（原值异常波动）与空壳堆积。
        dataHealth: dataHealthProbe(),
        // 五层归因打桩：各层「有信号/
        // 无信号」计数（tracked 公司口径，批量 SQL 近似，10 分钟缓存），供 Phase 3
        // 启动判据（空态率数据）。只读计数，无新数据落库、无 LLM。
        layerSignals: layerSignalStats(usingNormalized() ? nodeDb() : null),
        // v2 SSE 长连接观测（tech-debt）：连接数/峰值/准入拒绝计数/
        // 三条回收路径计数/上限现值。此前完全静默——第 51 个订阅者被拒、死客户端占槽
        // 都无处可见（只能靠前端表现推断）。字段在匿名脱敏路径下保留（无 IP、无路径）。
        v2Stream: v2StreamStats(),
        alerting: {
          ...alertHealth(),
          minIntervalMs: ALERT_MIN_INTERVAL_MS,
        },
        version: {
          startedAt: processStartedAt,
          startedAtIso: new Date(processStartedAt).toISOString(),
        },
        adminRequired: Boolean(ADMIN_TOKEN) || !BLUE_LINE_DEV_MODE,
      }
      // 匿名脱敏（第三方评测）：游客只拿健康概要——无 filesystem
      // 路径、无模型 id（降为 provider 级）、无上游报错原文；用量/成本字段按保留
      // （公共 HeaderActions 的余额/跑道徽标依赖）。管理员带 x-admin-token 仍拿全量。
      if (adminOk(req)) return send(res, 200, health)
      const anon = redactHealthForAnonymous(health, {
        modelLabel: API_KEY ? 'DeepSeek' : 'Volcano Ark',
        fallbackLabel: ARK_API_KEY ? 'Volcano Ark' : null,
      })
      // ④ 端点字段的匿名视图：host/path 保留（它是诊断「路径写错」的唯一线索，且不含凭据
      // 与 query——llm.mjs 只取 URL 的 host + pathname），**model 名降为 provider 级标签**
      // ——与 health.mjs 对 model/fallback 的既有口径一致（QA：上游模型 id
      // 不外泄；health.mjs 是敏感字段白名单，本字段的脱敏就地在此完成，未越界改 health.mjs）。
      const anonEndpoints = anon.llmEndpoints
      if (anonEndpoints) {
        const label = ARK_API_KEY ? 'Volcano Ark' : null
        anon.llmEndpoints = {
          ...anonEndpoints,
          text: { ...anonEndpoints.text, model: label },
          vision: { ...anonEndpoints.vision, model: label },
        }
      }
      return send(res, 200, anon)
    }

    if (pathname === '/api/admin/check' && req.method === 'POST') {
      if (!withinRateLimit(req, 'admin-check', LIMITS.rate.adminCheck)) return send(res, 429, { ok: false, error: 'Too many login attempts' })
      const body = await readBody(req)
      const token = String(body.token ?? '')
      return send(res, 200, { ok: Boolean(ADMIN_TOKEN && token === ADMIN_TOKEN), adminRequired: Boolean(ADMIN_TOKEN) })
    }

    if (pathname === '/api/analytics/event' && req.method === 'POST') {
      if (!withinRateLimit(req, 'analytics')) return send(res, 429, { ok: false, error: 'Too many analytics events' })
      const body = await readBody(req, { maxBytes: LIMITS.bodyBytes.analytics })
      const result = await recordAnalyticsEvent(req, body)
      return send(res, result.status ?? 200, result)
    }

    if (pathname === '/api/feedback' && req.method === 'POST') {
      if (!withinRateLimit(req, 'feedback')) return send(res, 429, { ok: false, error: 'Too many feedback submissions' })
      const body = await readBody(req, { maxBytes: LIMITS.bodyBytes.feedback })
      const result = await recordFeedback(req, body)
      return send(res, result.ok ? 200 : (result.status ?? 500), result)
    }

    // ── Watchlist（按本地账号凭证哈希隔离；凭证即账号，无需注册）─────────────
    if (pathname === '/api/watchlists' && req.method === 'GET') {
      const account = String(req.headers['x-bl-account'] ?? '')
      if (!/^[a-f0-9]{64}$/.test(account)) return send(res, 401, { error: '需要账号（x-bl-account）', code: 'ACCOUNT_REQUIRED' })
      const rows = nodeDb().prepare(`SELECT id, name, tickers FROM watchlists WHERE account=? ORDER BY position ASC`).all(account)
      return send(res, 200, { lists: rows.map((r) => ({ id: r.id, name: r.name, tickers: JSON.parse(r.tickers ?? '[]') })) },
        { 'Cache-Control': 'private, no-store' })
    }
    if (pathname === '/api/watchlists' && req.method === 'PUT') {
      if (!withinRateLimit(req, 'watchlists')) return send(res, 429, { error: 'Too many watchlist writes' })
      const account = String(req.headers['x-bl-account'] ?? '')
      if (!/^[a-f0-9]{64}$/.test(account)) return send(res, 401, { error: '需要账号（x-bl-account）', code: 'ACCOUNT_REQUIRED' })
      const body = await readBody(req)
      if (!Array.isArray(body?.lists)) return send(res, 400, { error: 'lists array required' })
      const lists = body.lists
        .filter((l) => l?.id && typeof l.name === 'string')
        .slice(0, 20)
        .map((l) => ({
          id: String(l.id).slice(0, 40),
          name: l.name.slice(0, 30),
          tickers: [...new Set((Array.isArray(l.tickers) ? l.tickers : []).map((t) => String(t).toUpperCase()).filter((t) => /^[A-Z0-9]+(?:\.[A-Z]{1,4})?$/.test(t)))].slice(0, 50),
        }))
      if (lists.length !== body.lists.length) return send(res, 400, { error: 'Invalid or excessive watchlists' })
      const db = nodeDb()
      const nowIso = new Date().toISOString()
      db.exec('BEGIN IMMEDIATE')
      try {
        if (Object.hasOwn(body, 'expectedLists')) {
          const latest = db.prepare('SELECT id, name, tickers FROM watchlists WHERE account=? ORDER BY position ASC').all(account)
            .map(r => ({ id: r.id, name: r.name, tickers: JSON.parse(r.tickers ?? '[]') }))
          if (JSON.stringify(latest) !== JSON.stringify(body.expectedLists)) {
            db.exec('ROLLBACK')
            return send(res, 409, { error: '自选已更新，请重试', code: 'WATCHLIST_CONFLICT' })
          }
        }
        db.prepare(`DELETE FROM watchlists WHERE account=?`).run(account)
        const ins = db.prepare(`INSERT INTO watchlists (account, id, name, tickers, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        lists.forEach((l, i) => ins.run(account, l.id, l.name, JSON.stringify(l.tickers), i, nowIso))
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return send(res, 200, { ok: true, count: lists.length })
    }

    // ── 晨间简报：最近一次生成的按 ticker 异动摘要（前端按当前 watchlist 过滤）─────
    if (pathname === '/api/brief/morning' && req.method === 'GET') {
      if (!withinRateLimit(req, 'brief')) return send(res, 429, { error: 'Too many brief requests' })
      const row = nodeDb().prepare(`SELECT day, payload FROM morning_briefs ORDER BY day DESC LIMIT 1`).get()
      if (!row) return send(res, 200, { day: null, items: {} })
      const payload = JSON.parse(row.payload ?? '{}')
      return send(res, 200, { day: row.day, ...payload })
    }

    if (pathname === '/api/admin/ops' && req.method === 'GET') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const state = readStateFileCached()
      return send(res, 200, {
        stats: stateStats(state),
        analytics: analyticsSummary(Number(url.searchParams.get('days') ?? 7)),
        feedback: feedbackSummary(20),
        cron: state.meta?.serverCron ?? {},
        tasks: taskStatus(),
        live: {
          configured: Boolean(API_KEY || ARK_API_KEY),
          model: API_KEY ? MODEL : ARK_MODEL,
          fallback: ARK_API_KEY ? ARK_MODEL : null,
          alerting: {
            ...alertHealth(),
            minIntervalMs: ALERT_MIN_INTERVAL_MS,
          },
          serverCron: cronHealthBlock(),
          mediastack: mediastackStatus(),
          cost: await costInfo(),
        },
      })
    }

    if (pathname === '/api/admin/test-alert' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      await notifyOpsError(`admin test alert ${Date.now()}`, new Error('This is a Blue Line test alert'), {
        path: pathname,
        configured: {
          webhook: Boolean(ALERT_WEBHOOK_URL),
        },
      })
      return send(res, 200, {
        ok: true,
        alerting: {
          ...alertHealth(),
          minIntervalMs: ALERT_MIN_INTERVAL_MS,
        },
      })
    }

    if (pathname === '/api/admin/backup' && req.method === 'GET') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const state = readStateFile()
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="blueline-backup-${new Date().toISOString().slice(0, 10)}.json"`,
      })
      res.end(JSON.stringify({ ...state, exportedAt: new Date().toISOString() }, null, 2))
      return
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && activeMaintenance()) {
      return send(res, 409, { error: '维护期间暂停写入', code: 'MAINTENANCE_BUSY' })
    }
    if (pathname === '/api/admin/restore' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const body = await readBody(req)
      if (body?.confirm !== 'RESTORE') return send(res, 400, { error: 'restore confirm required' })
      const restored = normalizeState(body)
      if (!Array.isArray(body?.stories)) return send(res, 400, { error: 'backup stories must be an array' })
      if (!Array.isArray(body?.sources)) return send(res, 400, { error: 'backup sources must be an array' })
      // 恢复是整库覆盖：先进入维护模式让自动 cron 跳过，再等当前轮次跑完，
      // 否则 cron 拿着旧快照在末尾写回会把刚恢复的数据覆盖掉。
      const ids = new Set(body.stories.map(story => story?.id))
      if (!ids.size || ids.size !== body.stories.length || restored.stories.length !== ids.size ||
          body.stories.some(story => typeof story?.id !== 'string' || !story.id.trim() ||
            !Array.isArray(story.events) || story.eventsTruncated || story.eventTotal > story.events.length)) {
        return send(res, 400, { error: 'A complete, non-empty backup with unique story IDs is required' })
      }
      await maintain(() => {
        const backup = join(dirname(DB_FILE), 'backups', `blueline-${Date.now()}-prerestore.sqlite`)
        onlineBackupTo(backup)
        const next = {
          replaceTopics: true,
          stories: restored.stories,
          sources: restored.sources,
          meta: {
            ...(restored.meta ?? {}),
            restoredAt: Date.now(),
            restoredBy: 'admin-json',
          },
        }
        persistStateWithBackfill(next)
      })
      const state = readStateFile()
      return send(res, 200, { ok: true, stats: stateStats(state), savedAt: state.savedAt })
    }

    // 清空全部预测（推倒重来）：删 forecast_events 表 + 清 stories/entities 的
    // forecast/forecast_at JSON 列。清空前先全量备份（跟随 runDailyMaintenance 的备份
    // 目录/命名 + 追加 JSON 导出）。清空后失效进程组装缓存，否则 /api/state 仍返回旧缓存、
    // 预测会「复活」。与 restore 同款维护模式守卫：等当前 cron 轮跑完再动，防并发写回。
    if (pathname === '/api/admin/reset-forecasts' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const body = await readBody(req)
      if (body?.confirm !== 'RESET-FORECASTS') return send(res, 400, { error: 'confirm required' })
      return await maintain(() => {
        const dir = join(dirname(DB_FILE), 'backups')
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
        const backupDb = join(dir, `blueline-${stamp}-prereset.sqlite`)
        onlineBackupTo(backupDb)
        try {
          const snapshot = readStateFile()
          writeFileSync(join(dir, `blueline-${stamp}-prereset.json`), JSON.stringify({ ...snapshot, exportedAt: new Date().toISOString() }, null, 2))
        } catch (err) {
          console.log(`[reset-forecasts] JSON export failed (non-fatal): ${err.message}`)
        }
        const db = nodeDb()
        const removed = db.prepare(`SELECT COUNT(*) AS c FROM forecast_events`).get().c
        db.exec('BEGIN')
        try {
          db.exec(`
            DELETE FROM forecast_events;
            UPDATE stories SET forecast = NULL, forecast_at = NULL WHERE forecast IS NOT NULL OR forecast_at IS NOT NULL;
            UPDATE entities SET forecast = NULL, forecast_at = NULL WHERE forecast IS NOT NULL OR forecast_at IS NOT NULL;
          `)
          db.prepare(`INSERT INTO state_info (key, value) VALUES ('savedAt', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(new Date().toISOString())
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
        invalidateStateCache()
        return send(res, 200, { ok: true, removedForecastEvents: removed, backup: backupDb })
      })
    }

    if (pathname.startsWith('/api/admin/jobs/') && req.method === 'GET') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌', code: 'ADMIN_REQUIRED' })
      const id = decodeURIComponent(pathname.slice('/api/admin/jobs/'.length))
      const job = id.startsWith('sweep:') || id.startsWith('cron:')
        ? getJobByRequestId(nodeDb(), id) : getJob(nodeDb(), id)
      if (!job) return send(res, 404, { error: 'Unknown job' })
      return send(res, 200, job, { 'Cache-Control': 'no-store' })
    }

    if (pathname === '/api/admin/run-cron' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (jobsEnabled()) {
        const requestId = 'cron:' + (req.headers['idempotency-key'] || randomBytes(16).toString('hex'))
        const job = enqueueJob(nodeDb(), { type: 'cron', key: 'global', requestId, payload: { reason: 'manual', opts: { force: true } } })
        return send(res, 202, { accepted: true, jobId: job.id })
      }
      const r = requestManualCronAny('manual', { force: true })
      return send(res, 202, { accepted: true, ...r })
    }

    // /api/admin/backfill-stocks 已删除（运维面板 UI 入口删除；
    // 个股补齐改走「个股管理」tab 多股一键全流程，逐只走 /api/sweep + analysis）。
    // 服务器 cron 的个股长尾回填自动化（stockBackfillPerTick）不受影响。

    // 管理员手动添加个股实体（四栏终端第二列搜索空态入口）：
    // 仅核心市场 ticker（.SS/.SZ/.AX/.HK）；建行 type='company'/tracked=1/featured=0，
    // 名字/中文名/行业从 datapro 基础资料拉（fetchProfiles，配额台账自动记账），
    // datapro 拿不到时 ticker 兜底名 + dataproError 提示。幂等：已有实体直接返回
    // 现有信息（alreadyExists:true），不覆盖、不重复建。与 scripts/
    // ensure-commodity-chain-asx-entities.mjs 建行口径一致（metadata.datapro 同形）。
    if (pathname === '/api/admin/add-stock' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!usingNormalized()) return send(res, 500, { error: '库未迁移规范化模型，无法添加个股' })
      const body = await readBody(req)
      const ticker = String(body?.ticker ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker) || !isCoreMarketTicker(ticker)) {
        return send(res, 400, { error: '仅支持核心市场 ticker（.SS/.SZ/.AX/.HK）', code: 'TICKER_NOT_CORE_MARKET' })
      }
      const db = nodeDb()
      const existing = db.prepare(`SELECT ticker, name, name_zh, metadata FROM entities WHERE ticker=?`).get(ticker)
      if (existing) {
        let md = {}
        try { md = JSON.parse(existing.metadata ?? '{}') ?? {} } catch { /* metadata 损坏时忽略 */ }
        return send(res, 200, {
          ticker: existing.ticker,
          name: existing.name ?? existing.ticker,
          name_zh: existing.name_zh ?? null,
          industry: md?.datapro?.industry ?? null,
          alreadyExists: true,
        })
      }
      let profile = null
      let dataproError = null
      if (DATAPRO_KEY) {
        try {
          // purpose=manual：运维面板手动建实体（人工触发，非行情兜底）
          profile = (await fetchProfiles([{ ticker }], { concurrency: 1, purpose: 'manual' })).get(ticker)
          if (profile?.error) dataproError = String(profile.error)
        } catch (err) {
          dataproError = String(err?.message ?? err)
        }
      } else {
        dataproError = 'DATAPRO_API_KEY 未配置'
      }
      const name = profile?.nameEn || ticker
      const nameZh = profile?.nameZh || null
      const industry = profile?.industry || null
      // b1（b1+a'' 治本）：started_at 锚定上市日——fetchProfiles 已花
      // 1 call 拿到 listDate，零额外成本；拿不到/早于下限则 clamp（与
      // scripts/backfill-entity-start-dates.mjs 同口径，clampStartDate 单一来源）。
      // metadata 打 startedAt 占位标记（source 区分 clamp-default/listDate）。
      const startedAt = clampStartDate(profile?.listDate)
      // L3 行业双口径统一：建实体即按 applyIndustryFirstFill
      // 先填充——metadata.industry（Yahoo GICS）缺失时用同花顺行业回填并标
      // industrySource='datapro-fill'（只填充不覆盖；L3 层从 datapro 知识即刻可算）。
      const metadata = JSON.stringify(applyIndustryFirstFill({
        ...(profile && !profile.error ? { datapro: {
          code: profile.dataproCode ?? null,
          exchange: profile.exchange ?? null,
          currency: profile.currency ?? null,
          industry: profile.industry ?? null,
          listDate: profile.listDate ?? null,
        } } : {}),
        startedAt: { source: startedAt === ENTITY_STARTED_AT_CLAMP ? 'clamp-default' : 'listDate' },
      }))
      db.prepare(`INSERT INTO entities (ref, type, ticker, name, name_zh, tracked, featured, started_at, metadata, updated_at)
        VALUES (?, 'company', ?, ?, ?, 1, 0, ?, ?, ?) ON CONFLICT(ticker) DO NOTHING`)
        .run(ticker, ticker, name, nameZh, startedAt, metadata, new Date().toISOString())
      // 建实体必触发回填（治本三件套之二）：新建与已存在都异步排队回填快照+90 日历史
      // （不阻塞请求；in-memory 去重 + 失败清单冷却）。已有实体的空壳补数据，drain 时
      // 历史已满（bars≥minBars）会跳过，不烧配额。
      queueEntityBackfill(ticker)
      invalidateStateCache()
      return send(res, 200, {
        ticker,
        name,
        name_zh: nameZh,
        industry,
        alreadyExists: false,
        ...(dataproError ? { dataproError } : {}),
      })
    }

    // /api/admin/backfill-all 与 /api/admin/batch-forecast 已删除
    // （「预测重建」UI 删除）；runBulkBackfill/runBatchForecast/deepBackfillStory 三个
    // 端点专用函数随之一并删除。cron 的回填（serverSweepStory）与预测批次
    // （forecastStoryEvents）走各自内部路径，不经这些端点。

    if (pathname === '/api/images/backfill' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const body = await readBody(req)
      const events = Array.isArray(body.events) ? body.events.slice(0, 40) : []
      const images = {}
      let checked = 0
      for (const ev of events) {
        if (!ev?.id || !ev?.title) continue
        checked++
        const image = await imageForEvent({
          title: ev.title,
          date: ev.date,
          sourceUrls: Array.isArray(ev.sourceUrls) ? ev.sourceUrls : [],
          query: body.query,
          queryEn: body.queryEn,
        })
        if (image) images[ev.id] = image
      }
      return send(res, 200, { images, checked, filled: Object.keys(images).length })
    }

    // /api/admin/images/backfill-missing 已删除（批量补图 UI 入口
    // 删除）。单页补图 /api/images/backfill 保留（StoryPage 在用）。

    // ── Live progress stream (SSE) for long backfills ───────────────────────
    if (pathname === '/api/progress' && req.method === 'GET') {
      if (!withinRateLimit(req, 'progress')) return send(res, 429, { error: 'Too many progress streams' })
      const id = url.searchParams.get('id')
      if (!id) return send(res, 400, { error: 'id required' })
      if (!PROGRESS_ID_RE.test(id)) return send(res, 400, { error: 'invalid progress id' })
      // HEAD 与 GET 共用全局限流、每 IP、每 ID 准入，但不注册长连接。
      const head = isHeadRequest(res)
      const admission = subscribeProgressClient(req, res, id, clientIp(req), { head })
      if (!admission.ok) return send(res, admission.status, { error: admission.error })
      if (head) return sendStatus(res, 200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      return
    }

    if (pathname === '/api/sweep' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
      const body = await readBody(req)
      // macro（「8个IDX下线：停止新事件」）：隐藏专题/个股不接受手动 sweep。
      // 前端已无入口（路由跳转），这里守的是直连 API 的写路径——拒绝比静默采集成新事件好。
      const sweepTargetId = typeof body.storyId === 'string' ? body.storyId : ''
      if (isMacro() && sweepTargetId && isHiddenStoryId(sweepTargetId)) {
        return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
      }
      const backfill = Boolean(body.backfill)
      const pid = typeof body.progressId === 'string' && body.progressId ? body.progressId : null
      if (pid && !PROGRESS_ID_RE.test(pid)) return send(res, 400, { error: 'invalid progress id' })
      const expected = storyRevisions().get(sweepTargetId)
      const queued = pid && body.canonical === true && jobsEnabled()
      const requestId = 'sweep:' + pid
      const replay = queued && getJobByRequestId(nodeDb(), requestId)
      if (body.canonical === true && !expected && !replay) {
        return send(res, 409, { error: '专题尚未同步', code: 'STALE_STORY' })
      }
      if (body.llmCap === true && !replay) {
        const gate = await autoBudgetGate(backfill ? '手动补全' : '手动刷新')
        if (!gate.ok) return send(res, 429, { error: gate.reason, code: 'BUDGET_CAP' })
      }
      if (queued) {
        // Rebuild evidence from the authoritative revision in the worker.
        const command = { ...body }
        delete command.existing
        const job = enqueueJob(nodeDb(), {
          type: 'sweep', key: sweepTargetId, requestId, identity: command, payload: { body: command, expected },
        })
        return send(res, 202, { accepted: true, progressId: pid, jobId: job.id })
      }
      const key = String(body.storyId ?? body.query ?? body.story?.title ?? 'unknown')
      const started = beginTask('sweep', key, `${backfill ? '补全' : '刷新'}：${body.story?.title ?? body.query ?? '未命名专题'}`)
      if (!started.ok) return send(res, 409, { error: started.error, code: started.code, task: started.task })
      const run = () => runAdminTask(res, started, async (task, outcome) => {
        const progress = pid ? p => emitProgress(pid, p) : null
        const result = await runSweep({ key, task, progress, payload: { body, expected } })
        if (result.skipped) outcome.status = 'skipped'
        outcome.detail = result.note ?? ''
        return result
      })
      if (pid) {
        send(res, 202, { accepted: true, progressId: pid })
        run()
          .then((payload) => emitProgress(pid, { phase: 'result', result: payload }))
          .catch((err) => {
            console.log(`[sweep] background sweep failed: ${err?.message ?? err}\n${err?.stack ?? '(no stack)'}`)
            emitProgress(pid, { phase: 'result', error: String(err?.message ?? err).slice(0, 300) })
          })
        return
      }
      const payload = await run()
      return send(res, 200, payload)
    }

    if (pathname === '/api/story/forecast' && req.method === 'POST') {
      return await generateStoryResult(req, res, 'forecast')
    }
    if (pathname === '/api/story/analysis' && req.method === 'POST') {
      return await generateStoryResult(req, res, 'analysis')
    }

    // ── Persistence: stories + live sources survive restarts ────────────────
    // GET 走客户端裁剪（大库防线）：每个 story 只带最近 N 条事件，完整时间线
    // 由 /api/story/:id/events 按需拉取。ETag 按裁剪后的 state 计算，304 语义不变。
    // / 双下发窗口：`?detail=full|omit` 显式覆盖缺省下发形态
    // 缺省走 LIMITS.state.defaultDetail（当前 'full' = 四段照旧下发，旧前端零影响；
    // 'omit' = analysis/价格两段/record 四段不下发，按需走 /api/story/:id/detail 与 /api/records）。
    if (pathname === '/api/state' && req.method === 'GET') {
      // 限流：本端点是全站最贵的响应，此前是**唯一**
      // 没有限流的重量级读口。正常访客 ≈ 2 次/分（首屏 + 60s 轮询），60/分留 30× 余量。
      {
        const [limit, windowMs] = LIMITS.rate.state
        if (!rateLimitOk(req, 'state', { limit, windowMs })) {
          return send(res, 429, { error: 'Too many state requests', code: 'RATE_LIMITED' }, { 'Cache-Control': 'no-store' })
        }
      }
      // 非法值 400，不静默退回缺省：调用方以为拿到 omit 形态、实际拿到 full 是反方向危险
      // （体积预算判定失真）；反之多拿数据无害但也必须显式暴露笔误。
      const detailParam = url.searchParams.get('detail')
      if (detailParam !== null && detailParam !== 'full' && detailParam !== 'omit') {
        return send(res, 400, { error: "detail must be 'full' or 'omit'", code: 'BAD_DETAIL_MODE' })
      }
      const omitDetail = (detailParam ?? LIMITS.state.defaultDetail) === 'omit'
      try {
        const state = readStateFileCached()
        // 最终客户端投影按 contentHash + detail variant 缓存。304 在这里即返回，
        // 不重复 truncate/strip，也尚未进入 JSON.stringify/gzip。
        const contentHash = stateCacheInfo()?.hash ?? null
        const projection = clientStateProjection(state, contentHash, {
          maxStoryEvents: LIMITS.state.maxStoryEvents,
          omitDetail,
        })
        const cacheHeaders = stateCacheHeaders(projection.body, projection.variant, projection.contentHash)
        const etag = cacheHeaders.ETag
        if (req.headers['if-none-match'] === etag) return sendStatus(res, 304, { ...cacheHeaders, Vary: 'Accept-Encoding' })
        // 体积采样标签：'' = 缺省下发形态（未指定 ?detail，或显式 = LIMITS.state.defaultDetail）
        // → 记进 health.stateSize 主档；显式覆盖成另一形态时按 'detail=xxx' 另档分记（防假回落）。
        const sizeLabel = (detailParam === null || detailParam === LIMITS.state.defaultDetail) ? '' : `detail=${detailParam}`
        return sendJsonMaybeGzip(res, req, 200, projection.body, cacheHeaders, sizeLabel, etag)
      } catch (err) {
        // DB 挂掉/组装崩溃时绝不静默返回 200 空态——那会让客户端
        // 永远看到「没有数据」。记日志 + 告警 + 503，客户端据状态码区分「空库」与「故障」。
        console.error('[state] GET /api/state assemble failed', err)
        void notifyOpsError('state assemble failed', err)
        return send(res, 503, { error: 'state unavailable', code: 'STATE_UNAVAILABLE' }, { 'Cache-Control': 'private, no-cache' })
      }
    }

    // 完整时间线可能合法为空。只有查不到事件时才额外确认专题是否存在，
    // 以区分空时间线（200）和不存在的专题（404）。
    if (pathname.startsWith('/api/story/') && pathname.endsWith('/events') && req.method === 'GET') {
      const storyId = decodeURIComponent(pathname.slice('/api/story/'.length, -'/events'.length))
      // macro：8 个下线 IDX / 个股 story 的读口一律 404（与路由闸同 code，防直连绕过软隐藏）。
      if (isMacro() && isHiddenStoryId(storyId)) return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
      try {
        const payload = storyEventsFull(nodeDb(), storyId)
        // 空载荷有两种来源：「story 不存在」与「story 存在但无事件」——用与 /detail 完全同一个
        // 判据区分（storyDetailFull 返回 null 的那一类 ⇔ /detail 回 404）。口径来源同源、
        // 不新造第二套存在性定义（避免两个读口日后漂移）。
        if (payload.eventTotal === 0 && !storyDetailFull(nodeDb(), storyId)) {
          return send(res, 404, { error: 'story not found', code: 'STORY_NOT_FOUND' })
        }
        return send(res, 200, payload, { 'Cache-Control': 'no-cache' })
      } catch (err) {
        console.error('[story-events]', err.message)
        return send(res, 500, { error: 'timeline unavailable', code: 'TIMELINE_UNAVAILABLE' })
      }
    }

    // 单个 story 的按需详情（读端点，游客可用，与 /api/state、/api/story/:id/events 同级：
    // 不进签名链（见 db/access.mjs storyDetailFull 的口径注释与剪枝口径）。story 不存在 → 404。
    if (pathname.startsWith('/api/story/') && pathname.endsWith('/detail') && req.method === 'GET') {
      const storyId = decodeURIComponent(pathname.slice('/api/story/'.length, -'/detail'.length))
      if (isMacro() && isHiddenStoryId(storyId)) return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
      const detail = storyDetailFull(nodeDb(), storyId)
      if (!detail) return send(res, 404, { error: 'story not found', code: 'STORY_NOT_FOUND' })
      return send(res, 200, detail)
    }

    // 专题历史事件统计（读端点，游客可用，无 adminOk；与 /events 共用宽松 IP 桶）——
    // 前台「专题事件统计」模块（月密度 + major 叠加 + 来源/标签构成）的**唯一取数口**。
    // 实现与全部口径注释见 `server/story-stats.mjs`（纯只读聚合：4 条 SELECT，零 LLM 零网络零写库）。
    // 归属口径与上面 `storyEventsFull` 同款（`stock-*` → event_entities、其余 → story_events）；
    // 404 判据与上面 `/events` **逐字同款**（`storyDetailFull` 非 null ⇔ 存在），
    // 且同样**只在无事件时才做存在性判定** ⇒ 有事件的熟路径零新增开销。
    // ⚠ 错误路径有意不照抄 `/events` 的 `catch → 404`：DB 故障不是「story 不存在」，
    // 让它冒泡到外层 catch（500 + 日志 + 告警）——与 `/detail` 同款，避免把故障谎报成 404。
    if (pathname.startsWith('/api/story/') && pathname.endsWith('/stats') && req.method === 'GET') {
      const storyId = decodeURIComponent(pathname.slice('/api/story/'.length, -'/stats'.length))
      if (isMacro() && isHiddenStoryId(storyId)) return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
      const payload = storyStats(nodeDb(), storyId, { months: url.searchParams.get('months') })
      if (payload.totals.events === 0 && !storyDetailFull(nodeDb(), storyId)) {
        return send(res, 404, { error: 'story not found', code: 'STORY_NOT_FOUND' })
      }
      return send(res, 200, payload)
    }

    // 站级批量战绩（读端点，游客可用；独立 IP 限流 + 短 TTL/single-flight）——/ 补齐单
    // `record` 迁出配套的**一次取数**通道：`src/modules/present/lib/signals.ts` 的
    // globalRecord/eventRecord/priceRecord/… 都要遍历全部 story 求和，逐 story 调 /detail
    // 实测 589 次 = 4.3 s 事件循环占用 + 3.46 MB（见 db/access.mjs storyRecordsAll 注释），
    // 判定不可接受。返回 { records: {storyId: record}, totals（同 map 求和）, storyCount }。
    // 真源 = assembleState 用的同一个 forecastRecordsByStory；**不并入 meta.ledgerTotals**
    // （口径不同，见同注释）、**不改 meta**（改 meta = 改缺省 /api/state 响应 = 红线）。
    if (pathname === '/api/records' && req.method === 'GET') {
      try {
        // 响应体与 gzip 由 recordsResponse 单 flight 构建；不写 stateSize（那是 /api/state 专用台账）。
        return sendConditionalJson(res, req, await recordsResponse(nodeDb()))
      } catch (err) {
        console.error('[records] GET /api/records failed', err)
        return send(res, 503, { error: 'records unavailable', code: 'RECORDS_UNAVAILABLE' })
      }
    }

    // 事件详情页（读端点，游客可用）：单事件 + 所属专题清单（含各自 forecast JSON）+ 信源解析
    // + 主专题前后文脉 ±3。深链直开 /event/:id 不需要先拉 /api/state——裁剪后深专题的老事件
    // 可能根本不在 state 里，端点直查 DB 全量（与 storyEventsFull 同模式，无 adminOk/无限流）。
    if (pathname.startsWith('/api/event/') && req.method === 'GET') {
      const eventId = decodeURIComponent(pathname.slice('/api/event/'.length))
      const detail = eventDetailFull(nodeDb(), eventId)
      if (!detail) return send(res, 404, { error: 'event not found', code: 'EVENT_NOT_FOUND' })
      return send(res, 200, detail)
    }

    if (pathname === '/api/state' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const body = await readBody(req)
      if (!Array.isArray(body.stories)) return send(res, 400, { error: 'stories must be an array' })
      let count
      persistStateWithBackfill(() => {
        const state = readStateFile()
        if (body.mode !== 'merge') {
          count = body.stories.length
          return { stories: body.stories, sources: body.sources ?? [], meta: state.meta ?? {} }
        }
        // 手动刷新已在服务端写入，浏览器可能再提交同一条事件的新 ID。
        // 仅与库中其他 ID 比较，相同 ID 是编辑。保留入站批次中原有的不同 ID。
        for (const inc of body.stories) {
          if (!inc?.id || !Array.isArray(inc.events) || !inc.events.length) continue
          const cur = (state.stories ?? []).find((s) => s?.id === inc.id)
          if (!cur?.events?.length) continue
          const prior = cur.events.filter((e) => e?.title && e?.date)
          const kept = []
          let dropped = 0
          for (const e of inc.events) {
            if (!e?.title || !e?.date) { kept.push(e); continue }
            if (findDupIn(e, prior.filter((p) => p.id !== e.id))) { dropped++; continue }
            kept.push(e)
          }
          if (dropped > 0) {
            console.log(`[state-merge] ${inc.id}: 入站事件 ${inc.events.length} → ${kept.length}（${dropped} 条标题与库内重复，跳过）`)
            inc.events = kept
          }
        }
        const merged = mergeStatePayload(state, body)
        count = merged.stories.length
        return merged
      })
      return send(res, 200, { ok: true, count, ...(body.mode === 'merge' && { merged: true }) }, stateCacheHeaders(readStateFile()))
    }

    // ── Initialization: harvest hundreds of headlines, cluster into stories ──
    if (pathname === '/api/bootstrap' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
      const body = await readBody(req)
      const started = beginTask('bootstrap', 'global', '初始化全站专题')
      return await runAdminTask(res, started, async (_task, outcome) => {
        const headlines = await worldHeadlines()
        if (!headlines.length) {
          outcome.detail = 'no headlines'
          return send(res, 200, { stories: [], note: 'No headlines retrieved.', headlinesChecked: 0 })
        }
        await enrichArticleImages(headlines, { max: 30 })
        const out = await llmJSON(BOOTSTRAP_SYS, bootstrapPrompt({ headlines, taxonomy: body.taxonomy ?? [] }))
        fillProposalStoryMedia(out?.stories, headlines)
        outcome.detail = `${out?.stories?.length ?? 0} stories from ${headlines.length} headlines`
        return send(res, 200, { ...out, headlinesChecked: headlines.length })
      })
    }

    if (pathname === '/api/ogimage' && req.method === 'GET') {
      if (!withinRateLimit(req, 'ogimage')) return send(res, 429, { error: 'Too many image requests' })
      let target = url.searchParams.get('url')
      if (!target) return send(res, 400, { error: 'url required' })
      try {
        await assertPublicHttpUrl(target) // 先挡明显的非法 scheme / 内网目标
      } catch (err) {
        return send(res, 400, { error: String(err?.message ?? err) })
      }
      const { signal } = responseAbortSignal(res)
      try {
        target = await resolveGoogleNewsUrl(target, { signal })
        if (signal.aborted) return
        const image = await fetchOgImageSafe(target, { signal })
        if (signal.aborted) return
        return send(res, 200, { image })
      } catch {
        if (!signal.aborted) return send(res, 200, { image: null })
      }
    }

    if (pathname === '/api/spot' && req.method === 'GET') {
      if (!withinRateLimit(req, 'quotes')) return send(res, 429, { spot: [], down: [], error: 'Too many spot requests' })
      return send(res, 200, await spotPrices(marketDb()))
    }
    if (pathname === '/api/spot/daily' && req.method === 'GET') {
      if (!withinRateLimit(req, 'quotes')) return send(res, 429, { daily: {}, down: [], error: 'Too many spot requests' })
      return send(res, 200, await spotDaily(marketDb(), url.searchParams))
    }
    if (pathname === '/api/commodity/prices' && req.method === 'GET') {
      if (!withinRateLimit(req, 'quotes')) return send(res, 429, { ref: null, series: [], error: 'Too many commodity price requests' })
      return send(res, 200, commodityPrices(marketDb(), url.searchParams))
    }
    if (pathname === '/api/quotes' && req.method === 'GET') {
      if (!withinRateLimit(req, 'quotes')) return send(res, 429, { quotes: [], error: 'Too many quote requests' })
      const symbols = (url.searchParams.get('symbols') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      const names = url.searchParams.get('names') !== '0'
      if (!symbols.length) return send(res, 200, { quotes: [] })
      return send(res, 200, await listedQuotes(marketDb(), symbols, names))
    }
    if (pathname === '/api/index/quotes' && req.method === 'GET') {
      if (!withinRateLimit(req, 'quotes')) return send(res, 429, { quotes: [], error: 'Too many quote requests' })
      return send(res, 200, await indexQuotes())
    }

    // ── 宏观日历────────────────────────────────────
    // 游客可读；未来 N 天（?days=，1-30，默认 7）宏观日历事件：FOMC 利率决议（公开源
    // 24h 探测 + 种子表兜底）/ 美国 CPI 发布 / OPEC+ 会议（种子表）/ 交割日（每月
    // 第三个周五，代码计算）/ 矿商财报日（events 表 srv-cal 日历事实直读）。
    // 日历事实纪律：与 pred_type='calendar'、origin='calendar' 同口径——只展示，
    // 不参与预测命中率裁决。无 LLM 无写库，纯只读端点。
    if (pathname === '/api/macro/calendar' && req.method === 'GET') {
      if (!withinRateLimit(req, 'macro')) return send(res, 429, { events: [], error: 'Too many macro calendar requests' })
      const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') ?? 7) || 7))
      const db = usingNormalized() ? nodeDb() : null
      try {
        const out = await macroCalendarEvents({ db, days })
        return send(res, 200, out)
      } catch (err) {
        return send(res, 200, { events: [], asof: new Date().toISOString(), days, error: String(err?.message ?? err) })
      }
    }

    // ── 命中率时间轴──────────────────────────────────
    // 游客可读；按预测**到期日**分桶的命中率曲线（全站 / A股 / 港股 / 澳股）。
    // 命中率 = hit ÷（hit + miss），partial/无法证实不进分母）——详见
    // server/forecast-history.mjs 头注释。纯只读 SQL 聚合，零 LLM、零写库。
    if (pathname === '/api/forecast/hit-history' && req.method === 'GET') {
      if (!withinRateLimit(req, 'forecastHitHistory')) return send(res, 429, { error: 'Too many requests', code: 'RATE_LIMIT' })
      const market = String(url.searchParams.get('market') ?? 'all').trim().toLowerCase()
      const bucket = String(url.searchParams.get('bucket') ?? 'week').trim().toLowerCase()
      if (!HIT_HISTORY_MARKETS.includes(market)) return send(res, 400, { error: `market 只支持 ${HIT_HISTORY_MARKETS.join('|')}`, code: 'BAD_MARKET' })
      if (!HIT_HISTORY_BUCKETS.includes(bucket)) return send(res, 400, { error: `bucket 只支持 ${HIT_HISTORY_BUCKETS.join('|')}`, code: 'BAD_BUCKET' })
      // 桶数上限：客户端按视口传自己的渲染容量（375px≈70 / 1280px≈127，
      // QA 实测）；未传 → 用 LIMITS.forecast.hitHistoryMaxBuckets 安全网。超限时服务端
      // 自适应回落周桶并在响应里如实标注（bucketRequested/bucketFallback），不静默截断。
      const maxBucketsRaw = url.searchParams.get('maxBuckets')
      const maxBuckets = maxBucketsRaw == null ? undefined : Number(maxBucketsRaw)
      // 未 cutover 旧库（无规范化表）：诚实空态，不静默回退 data.json。
      if (!usingNormalized()) return send(res, 200, { market, bucket, smallThreshold: HIT_HISTORY_SMALL_N, buckets: [], total: { n: 0, hits: 0, rate: null } })
      try {
        // 每个桶补市场基准涨跌幅 baseRate（同期沪深300/恒指/ASX 200，market=all 恒 null）；
        // 基准取数在 forecast-history.mjs 内 6h 进程缓存 + 失败降级 null，绝不因上游 500。
        // 本端点只返回事件预测账（价格预测已整套删除）。
        return send(res, 200, await hitHistoryWithBaseRates(nodeDb(), { market, bucket, maxBuckets }))
      } catch (err) {
        return send(res, 200, { market, bucket, smallThreshold: HIT_HISTORY_SMALL_N, buckets: [], total: { n: 0, hits: 0, rate: null }, error: String(err?.message ?? err) })
      }
    }

    // ── 个股五层归因层信号────
    // 游客可读；纯代码映射现有数据（company_factors/entity_relations/行业密度/
    // 指数日线/宏观故事），零 LLM、零写库。旁路数据——绝不进 /api/state 的 story
    // 视图（防前端签名→回传循环，stock_market同款红线）。指数日线按需
    // 未知/未跟踪 ticker 返回五条空占位（契约要求固定 L1→L5），前端渲染「暂无足够依据」。
    // 载荷追加 actionContext（公司行动定价语境，只读字段
    // 与 computeLayerSignals 返回同源同名单；null=无命中/未接线/异常——前端据此不渲染
    // 徽标）。与 signals/mainTension 同形同分支：429/空路径/catch 三分支一律带 null，
    // 只有成功分支透传实值（字段名/可空性对齐 layerSignals.ts LayerSignalsPayload）。
    // ── 板块层（宏观内容补强）───────────────────────────────────
    // 为什么要有这个端点：网站此前是「个股 + 商品 + 指数 + 宏观」四层，缺中间那一层；
    // 命中率诊断里 20 笔最差 miss 有 13 笔是「同周 + 同板块 + 同方向」的簇——板块级信息
    // 缺失让读者与模型都看不见「整个板块在系统性下跌」。
    // 纯只读（entities + stock_market + forecast_events），零网络零 LLM；载荷由
    // sectors.mjs 进程内 5 分钟缓存（590 份日线 JSON 解析实测 ~290ms，不能每请求现算）。
    if (pathname === '/api/sectors' && req.method === 'GET') {
      if (!withinRateLimit(req, 'sectors')) {
        return send(res, 429, { sectors: [], meta: null, error: 'Too many requests' })
      }
      const db = usingNormalized() ? nodeDb() : null
      const payload = buildSectorPayloadCached(db, { ttlMs: LIMITS.sectors?.cacheTtlMs ?? 5 * 60_000 })
      // 库不可用 → 404 语义上的「不可用」由 payload=null 表达（前端据此显示「暂时不可用」，
      // 而不是「暂无数据」——两者语义不同，见 macro-panels-spec.md）。
      if (!payload) return send(res, 503, { sectors: [], meta: null, error: 'sectors unavailable' })
      // 下发前剥掉内部成员明细（publicSectorPayload；契约里没有该字段，省 ~50KB）
      return send(res, 200, publicSectorPayload(payload))
    }
    // ── 港股资金与筹码──────────────────────────────────
    // 港交所每日市场报告的解析结果（市场成交额/涨跌家数/沽空金额与比率 + 逐股沽空）。
    // 只读旁路表 market_flows（写路径＝每日维护 + scripts/sync-hkex-daily.mjs），
    // 端点零网络、零 LLM；?days=N 控制回看天数（默认 30，上限 120）。
    if (pathname === '/api/market/flows' && req.method === 'GET') {
      if (!withinRateLimit(req, 'sectors')) {
        return send(res, 429, { rows: [], latest: null, error: 'Too many requests' })
      }
      const db = usingNormalized() ? nodeDb() : null
      if (!db) return send(res, 503, { rows: [], latest: null, error: 'flows unavailable' })
      const days = Math.max(1, Math.min(120, Number(url.searchParams.get('days') ?? 30) || 30))
      // 载荷走进程内 5 分钟缓存（冷启动首次实测 9.4s → 之后 0.03s；日频数据不必每请求现算）
      const payload = readMarketFlowsCached(db, { days, ttlMs: (LIMITS.sectors?.cacheTtlMs ?? 5 * 60_000) })
      if (!payload) return send(res, 503, { rows: [], latest: null, error: 'flows unavailable' })
      return send(res, 200, payload)
    }
    // ── 今日市场环境（宏观内容补强）─────────────────────────────
    // 为什么要有这个端点：诊断结论是「模型与读者都看不见分母端」——这轮下跌的第一性变量
    // 是贴现率冲击（9/16 加息、10y 破 5%、美元破 100），而站点此前**利率零数据源**、
    // 汇率只有跑马灯报价（无日线、无专题、未进预测）。
    // 数据源（现状）：利率 = EODHD `/ust/*` 三序列（10Y/2Y/TIPS 实利，无 Yahoo 回落）；
    // 汇率/指数 = EODHD 优先 + Yahoo 近端日线回落（DXY 仅 Yahoo）+ 站内 pf_benchmark_bars 兜底；
    // 商品 = 站内 commodity_market 现货日频（96h 新鲜度上限）。单序列失败只丢该条
    
    // 全失败 → 仍 200 下发（rows 恒 4 行、items 空、summary/note 如实说明）；503 仅限
    // 采集超时/异常且**无旧载荷可兜底**（getRegimePayloadCached 返回 null）。
    if (pathname === '/api/regime' && req.method === 'GET') {
      if (!withinRateLimit(req, 'regime')) {
        return send(res, 429, { rows: [], summary: '', meta: null, error: 'Too many requests' })
      }
      const db = usingNormalized() ? nodeDb() : null
      const payload = await getRegimePayloadCached(db, { ttlMs: LIMITS.regime.cacheTtlMs })
      if (!payload) return send(res, 503, { rows: [], summary: '', meta: null, error: 'regime unavailable' })
      return send(res, 200, payload)
    }
    if (pathname === '/api/stock/layer-signals' && req.method === 'GET') {
      if (!withinRateLimit(req, 'layerSignals')) return send(res, 429, { signals: [], mainTension: null, actionContext: null, error: 'Too many requests' })
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      if (!usingNormalized() || !stockEntityFor(ticker)) return send(res, 200, { signals: emptyLayerSignals(), mainTension: null, actionContext: null })
      try {
        const { signals, mainTension, actionContext } = await computeLayerSignals(nodeDb(), ticker)
        // er-* 证据条目带 url（来自边 evidence_url
        // 「依据可查看出处」）。层信号证据的 url 字段由 layer-signals.mjs
        // evidence 构造时填充；此处对仍未带 url 的 er-*
        // 引用兜底直读（同源：entity_relations 表本身），已带值时跳过不双写。
        // event/factor/quote 引用按约定保持 null。读限流/鉴权零变化。
        const edgeUrl = new Map(listRelationEdges(nodeDb(), ticker).map((e) => [`${e.from_ref}|${e.kind}`, e.evidence_url ?? null]))
        for (const sig of signals ?? []) {
          for (const ev of sig.evidence ?? []) {
            if (ev.url != null || typeof ev.ref !== 'string' || !ev.ref.startsWith('er-')) continue
            const m = /^er-(.+)-([a-z][a-z-]*)$/.exec(ev.ref)
            if (m) ev.url = edgeUrl.get(`${m[1]}|${m[2]}`) ?? null
          }
        }
        return send(res, 200, { signals, mainTension, actionContext })
      } catch (err) {
        return send(res, 200, { signals: emptyLayerSignals(), mainTension: null, actionContext: null, error: String(err?.message ?? err) })
      }
    }

    // ── 个股财务数据─────────────────────
    // 游客可读；company_fundamentals 旁路表摘要（Yahoo quoteSummary 回填：4 财年收入/
    // 净利序列 + TTM 财务白名单键），供前端财务表消费。只读、零 LLM、零写库、零网络。
    // 旁路纪律：不进 /api/state 的 story 视图（防前端 storySignature→回传循环，
    // stock_market/layer-signals 同款红线）。无行（ETF/未覆盖/未回填）→ fundamentals:null
    // 诚实空态（不发明零值；形状见 stock-fundamentals.mjs 头注释——years 只有收入/净利两列，
    // 毛利率/现金流/负债率在 TTM 档，Yahoo 免费模块不提供逐年口径）。
    // 限流 = 既有 stock-market 桶（与 /api/stock/snapshot|snapshots|history 同桶同窗口）。
    if (pathname === '/api/stock/fundamentals' && req.method === 'GET') {
      if (!withinRateLimit(req, 'stock-market', LIMITS.rate.stockMarket)) return send(res, 429, { ticker: null, fundamentals: null, error: 'Too many requests' })
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      if (!usingNormalized()) return send(res, 200, { ticker, fundamentals: null, error: '库未迁移（normalized 不可用）' })
      try {
        const row = readCompanyFundamentalsRow(nodeDb(), ticker)
        const summary = row ? buildFundamentalsSummary(row.payload, row.fetchedAt) : null
        // 空态形状与 /api/stock/snapshot 同族（{ snapshot: null, error }）：fundamentals:null
        if (!summary) return send(res, 200, { ticker, fundamentals: null, error: '暂无财务数据（未覆盖/ETF）' })
        return send(res, 200, { ticker, fundamentals: summary })
      } catch (err) {
        return send(res, 200, { ticker, fundamentals: null, error: String(err?.message ?? err) })
      }
    }

    // ── 并购动机信号（阶段1零LLM，ma-phase1-readiness-）───────
    // 游客可读；纯代码聚合 company_factors（现金跑道/财务健康/周期分位/并购史佐证）
    // + entity_relations（同商品链 output 边候选池），零 LLM、零写库。旁路纪律：
    // 状态性信号（能力+窗口）不进 forecast_events 账本、不进 /api/state story 视图
    
    // 未知/未跟踪 ticker 返回诚实空态（signals 空 + maHistory missing 标注）。
    if (pathname === '/api/stock/ma-signals' && req.method === 'GET') {
      if (!withinRateLimit(req, 'maSignals')) return send(res, 429, { ticker: null, error: 'Too many requests' })
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      if (!usingNormalized() || !stockEntityFor(ticker)) return send(res, 200, computeMaSignals(null, ticker))
      try {
        return send(res, 200, computeMaSignals(nodeDb(), ticker))
      } catch (err) {
        return send(res, 200, { ...computeMaSignals(null, ticker), error: String(err?.message ?? err) })
      }
    }

    // ── 并购动机综述────────
    // GET 游客可读：回读 company_factors.payload.aiMotiveReview 旁路 JSON（零 schema
    // 变更、不进 story 视图/forecast_events 账本；旁路纪律同 ma-signals.mjs 头注释）；
    // 无数据 → meta.status='not-generated' 明确空态（前端折叠区据此渲染）。
    // POST 管理员门控（与 sweep/forecast 同权）：?ticker=&force=1 强制重生成；手动任务
    // 恒不受日预算门控（既有纪律）；同票缓存命中（promptVersion 未变）零 LLM 秒回。
    // 生成走 llmJSON（DeepSeek 主/Doubao 兜底）；写库前经 checkMotiveContract 契约检查
    // （正则扫描：A→B配对断言0命/买卖建议词0处/数字概率0处），违规不落库，
    // 2 次生成仍违规 → 502 附违规明细（抽检可复现）。
    if (pathname === '/api/stock/motive-review' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') {
        if (!withinRateLimit(req, 'maSignals')) return send(res, 429, { ticker: null, error: 'Too many requests' })
      } else {
        if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
        if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
        if (!withinRateLimit(req, 'motiveReview')) return send(res, 429, { error: 'Too many requests' })
      }
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      if (!usingNormalized() || !stockEntityFor(ticker)) {
        return req.method === 'POST'
          ? send(res, 404, { error: '未跟踪个股或 state 尚未同步（先经个股管理添加）' })
          : send(res, 200, { ticker, review: null, meta: { status: 'not-generated', promptVersion: LIMITS.maMotive.promptVersion } })
      }
      try {
        if (req.method === 'GET') return send(res, 200, readMotiveReview(nodeDb(), ticker))
        const force = String(url.searchParams.get('force') ?? '') === '1'
        const out = await generateMotiveReview(nodeDb(), ticker, { force })
        if (!out.ok) {
          return send(res, 502, {
            ticker, review: null,
            meta: { status: 'failed', promptVersion: LIMITS.maMotive.promptVersion },
            error: out.error, violations: out.violations ?? [], contract: out.contract ?? null,
          })
        }
        return send(res, 200, {
          ticker,
          review: out.review,
          meta: {
            status: 'generated',
            cached: Boolean(out.meta?.cached),
            promptVersion: out.review.promptVersion,
            builtAt: out.review.builtAt,
            checksum: out.checksum,
          },
          contract: out.contract,
        })
      } catch (err) {
        return send(res, 500, { ticker, review: null, meta: { status: 'failed', promptVersion: LIMITS.maMotive.promptVersion }, error: String(err?.message ?? err) })
      }
    }

    // ── 深度研究数据底座读端点（arch-）────────────────
    // 全 GET、游客可读；纯 DB 只读（project-db.mjs read 组装），零 LLM、零写库。
    // 旁路硬约束：直读本批新表，绝不经 assembleState/mergeStatePayload——
    // /api/state 输出与 ETag 计算零变化；响应体不含 story/events/forecast 字段，
    // 数据形状与 state 完全隔离（前端组件内 fetch，不进 newsStore context）。
    if (pathname === '/api/stock/project-profile' && req.method === 'GET') {
      if (!withinRateLimit(req, 'project-profile', LIMITS.rate.projectProfile)) return send(res, 429, { error: 'Too many requests' })
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      const db = nodeDb()
      try {
        return send(res, 200, readProjectProfile(db, ticker))
      } catch (err) {
        return send(res, 200, { ticker, company_ref: ticker, projects: [], dynamic_views: { cash: { source: 'company_fundamentals', ticker } }, error: String(err?.message ?? err) })
      }
    }
    if (pathname === '/api/stock/peer-table' && req.method === 'GET') {
      if (!withinRateLimit(req, 'peer-table', LIMITS.rate.peerTable)) return send(res, 429, { error: 'Too many requests' })
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      try {
        return send(res, 200, readPeerTable(nodeDb(), ticker))
      } catch (err) {
        return send(res, 200, { subject: { company_ref: ticker, asset_name: null }, rows: [], error: String(err?.message ?? err) })
      }
    }
    if (pathname === '/api/industry/supply-demand' && req.method === 'GET') {
      if (!withinRateLimit(req, 'supply-demand', LIMITS.rate.supplyDemand)) return send(res, 429, { error: 'Too many requests' })
      const commodity = String(url.searchParams.get('commodity') ?? '').trim().toUpperCase()
      if (!/^[A-Z0-9-]{2,24}$/.test(commodity)) return send(res, 400, { error: 'invalid commodity' })
      try {
        return send(res, 200, readSupplyDemand(nodeDb(), commodity))
      } catch (err) {
        return send(res, 200, { commodity_ref: commodity, facts: [], external_views: [], ratio: { implemented: false, note: 'T2 调研后定（派生旁路序列/现算）' }, error: String(err?.message ?? err) })
      }
    }

    // ── AI 预测虚拟盘（多市场）──
    // 游客可读；pf_* 独立账本旁路（不进 /api/state、不进 story 视图）；纯 DB 只读组装。
    // ?market=hk|cn|ax（默认 hk=现状后向兼容）：响应只含该市场三账户+曲线+清单+本币（零 FX 字段）。
    // 线上首次亮相（schema 已建、账本未同步）= status:'init'（不显示伪造曲线，精神）。
    if (pathname === '/api/portfolio/virtual' && req.method === 'GET') {
      if (!withinRateLimit(req, 'portfolio')) return send(res, 429, { error: 'Too many requests' })
      const marketParam = String(url.searchParams.get('market') ?? '').trim()
      const marketKey = marketParamToKey(marketParam || 'hk') // 未传/空串 → hk（默认，后向兼容）
      if (!marketKey) return send(res, 400, { error: 'invalid market（应为 hk|cn|ax）' })
      try {
        return send(res, 200, assemblePortfolio(nodeDb(), marketKey))
      } catch (err) {
        // 表未建（异常路径）→ 按 init 语义返回（status:'init'）
        return send(res, 200, { market: marketKey.toLowerCase(), status: 'init', asOf: null, accounts: [], benchmark: null, curves: [], trades: [], gapStats: {}, metrics: {}, error: String(err?.message ?? err) })
      }
    }

    if ((pathname === '/api/stock/snapshot' || pathname === '/api/stock/history') && req.method === 'GET') {
      if (!withinRateLimit(req, 'stock-market', LIMITS.rate.stockMarket)) return send(res, 429, { error: 'Too many requests' })
      const symbol = (url.searchParams.get('symbol') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(symbol)) return send(res, 400, { error: 'invalid symbol' })
      const stock = stockEntityFor(symbol)
      const history = pathname === '/api/stock/history'
      if (!stock) return send(res, 200, { [history ? 'history' : 'snapshot']: null, error: '未知个股' })
      const read = history ? stockHistory : stockSnapshot
      return send(res, 200, await read(nodeDb(), symbol, stock))
    }

    if (pathname === '/api/stock/snapshots' && req.method === 'GET') {
      if (!withinRateLimit(req, 'stock-market', LIMITS.rate.stockMarket)) return send(res, 429, { error: 'Too many requests' })
      const raw = String(url.searchParams.get('tickers') ?? '')
      if (raw.length > 1200) return send(res, 400, { error: 'invalid ticker list' })
      const tickers = [...new Set(raw.split(',').map((t) => String(t).trim().toUpperCase()).filter(Boolean))]
      if (!tickers.length) return send(res, 400, { error: 'missing tickers' })
      if (tickers.length > 60) return send(res, 400, { error: `too many tickers (max 60, got ${tickers.length})` })
      const invalid = tickers.find((t) => !SITE_TICKER_RE.test(t))
      if (invalid) return send(res, 400, { error: `invalid ticker: ${invalid}` })
      const { signal } = responseAbortSignal(res)
      const enrichMax = url.searchParams.get('enrich') === '1'
        ? Math.max(0, Number(LIMITS.quotes.batchEnrichMax) || 0)
        : 0
      const result = await stockSnapshots(nodeDb(), tickers, enrichMax, signal)
      if (!signal.aborted && result) return send(res, 200, result)
      return
    }

    // ── 全市场涨幅榜（EODHD screener，游客可读）──────────────────────────
    // GET /api/stock/screener?market=hk|ax|cn[&limit=1-100]：返回该市场当日涨幅榜
    // （全市场、不限站内跟踪股，ticker 已映射回站内 Yahoo 式）。进程缓存
    // SCREENER_CACHE_MS（10 分钟）/市场；上游 ≤1 call/市场——cn（A股）为沪+深两所
    // 各 1 call 合并（screener 多 filter 为 AND 语义，无法一次取，实测）。港股无覆盖
    // （EODHD 交易所清单无港交所，实测 exchange=HK 恒空）→ 不烧上游、直接返回
    // covered:false，前端回退站内快照排序。上游失败同样回退（items 空 + error）。
    if (pathname === '/api/stock/screener' && req.method === 'GET') {
      if (!rateLimitOk(req, 'screener', { limit: 12, windowMs: 60_000 })) return send(res, 429, { error: 'Too many requests' })
      const market = String(url.searchParams.get('market') ?? '').toLowerCase()
      const cfg = SCREENER_MARKETS[market]
      if (!cfg) return send(res, 400, { error: 'invalid market (hk|ax|cn)' })
      const lim = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 30))
      const cached = screenerCache[market]
      if (cached && Date.now() - cached.at < SCREENER_CACHE_MS) return send(res, 200, cached.data)
      let data
      if (!cfg.exchanges.length) {
        data = { market, items: [], covered: false, note: cfg.note, asof: Date.now(), source: 'eodhd-screener' }
      } else {
        const batches = await Promise.all(cfg.exchanges.map((ex) => fetchScreener(ex, { limit: 100 })))
        const items = []
        let error = null
        for (const b of batches) {
          if (!b.ok) { error = error ?? b.error; continue }
          for (const it of b.items) items.push(it)
        }
        // 去重（双所理论无重叠，防御）+ 按涨幅降序 + 截断 limit
        const seen = new Set()
        const uniq = items.filter((it) => !seen.has(it.ticker) && (seen.add(it.ticker), true))
        uniq.sort((a, b) => b.changePct - a.changePct)
        data = {
          market,
          items: uniq.slice(0, lim),
          covered: !error || uniq.length > 0,
          ...(error ? { error } : {}),
          asof: Date.now(),
          source: 'eodhd-screener',
        }
      }
      screenerCache[market] = { at: Date.now(), data }
      return send(res, 200, data)
    }

    // ── 公司 logo（EODHD增量A件）────────────────────
    // GET /api/stock/logo?symbol=XXX：游客可读，返回 EODHD 公共图床 200x200 PNG
    // （eodhd.com/img/logos，零 API 计费）。进程内 30 天缓存（内存 buffer，
    // 单图 0.8-38KB、全站 ~214 只全缓存 ~3MB）；404/不支持 → 200 + 1×1 透明
    // 占位 PNG（负缓存同 30 天防重复白拉）；Content-Type image/png + Cache-Control 1 天。
    // symbol 经 SITE_TICKER_RE 校验 + siteToEod 映射（logoUrlFor 内部收口）。
    if (pathname === '/api/stock/logo' && req.method === 'GET') {
      if (!withinRateLimit(req, 'logo')) return send(res, 429, { error: 'Too many requests' })
      const symbol = String(url.searchParams.get('symbol') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(symbol)) return send(res, 400, { error: 'invalid symbol' })
      const hit = lruCacheGet(logoCache, symbol)
      if (hit && Date.now() - hit.at < LOGO_CACHE_TTL_MS) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' })
        return res.end(hit.buffer ?? EMPTY_LOGO_PNG)
      }
      logoCache.delete(symbol)
      const r = await fetchLogo(symbol)
      if (!r.ok) {
        lruCacheSet(logoCache, symbol, { at: Date.now(), buffer: null }, LOGO_CACHE_MAX) // 负缓存（404/不支持/网络失败）→ 200 透明占位
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' })
        return res.end(EMPTY_LOGO_PNG)
      }
      lruCacheSet(logoCache, symbol, { at: Date.now(), buffer: r.buffer }, LOGO_CACHE_MAX)
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' })
      return res.end(r.buffer)
    }

    // ── Infer related tickers for a story via LLM ───────────────────────────
    if (pathname === '/api/tickers' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
      const body = await readBody(req)
      const out = await llmJSON(TICKER_SYS, `STORY: ${body.title}\nDESCRIPTION: ${body.dek ?? ''}`)
      const tickers = mergeTickersServer(Array.isArray(out?.tickers) ? out.tickers : [], tickerRuleCandidates(body))
      return send(res, 200, { tickers })
    }

    if (await handleV2(req, res, url, { send })) {
      // HEAD 兜底（同单）：v2 的 `/api/v2/stream` 是**无限流**（server/realtime.mjs
      // 起心跳、注册客户端），HEAD 下必须就地收尾——理由与上面 /api/progress 的 HEAD 分支同款
      // （Node 丢弃 HEAD 的 write ⇒ 连接永不自结束，客户端挂到超时）。
      // 兜底落在这里的原因：v2 路由**有意不在 ROUTE_METHODS 表内**（见该表注释），拿不到
      // 路由级分支；而 v2 归一后 method 已是 GET，handleV2 会照常处理并保持连接。
      // 收尾后 realtime.mjs 的 `res.on('close')` 照常释放客户端/清心跳，无泄漏。
      if (isHeadRequest(res) && !res.writableEnded) res.end()
      return
    }

    send(res, 404, { error: 'unknown endpoint' })
  } catch (err) {
    const msg = String(err?.message ?? err)
    // HEAD 归一（见守卫段的 HEAD 派生）会把 `req.method` 改成 'GET'，日志要还原**真实动词**
    // ——否则一条 HEAD 的 500 在日志里记成 GET，排障时按 curl -I 复现不出来。
    const wireMethod = isHeadRequest(res) ? 'HEAD' : req.method
    // 4xx（本文件自产的客户端错误：413 body 过大、400 非法 JSON 等）= 可对外文案，原样回。
    if (err?.statusCode && err.statusCode < 500) {
      return send(res, err.statusCode, { error: msg, code: err.code ?? 'REQUEST_ERROR', ...(err.owner ? { owner: err.owner } : {}) })
    }
    // 5xx（含带 statusCode 的 5xx，防御性覆盖）= 对外**通用文案**，内部 message 只进日志。
    // 旧实现 `send(res, 500, { error: msg })` 把内部异常原文（SQL/路径/
    // 上游报错/栈内片段）直接回给调用方——信息泄露面 + 响应体不可机检（同因不同文）。
    // 注意 notifyOpsError 在**未配置 ALERT_WEBHOOK_URL 时直接 early return、什么都不打**，
    // 故这里必须自己 console.error 一条，否则「只进日志」在默认部署下等于「哪儿都没进」。
    if (err?.statusCode && err.statusCode >= 500) {
      console.error(`[http] ${err.statusCode} ${wireMethod} ${String(req.url ?? '').split('?')[0]}:`, err)
      void notifyOpsError(`http ${err.statusCode}`, err, { path: req.url })
      return send(res, err.statusCode, { error: '服务器内部错误', code: err.code ?? 'INTERNAL_ERROR' })
    }
    // DeepSeek 过载/限流：明确返回 503 与友好文案，前端据此外显"服务繁忙"状态
    // （**有意保留具体文案**：它不是内部异常原文，而是给用户看的、前端按 code 消费的
    //   契约文案 `DEEPSEEK_BUSY`，收窄成通用文案会让前端失去"服务繁忙"外显。
    // 已按此口径保留、不收窄。）
    if (/DeepSeek (429|5\d\d)/.test(msg) || /too busy|service_unavailable/i.test(msg)) {
      void notifyOpsError('llm busy', err, { path: req.url })
      return send(res, 503, { error: 'DeepSeek 服务繁忙（503），自动重试后仍不可用，请稍后重试', code: 'DEEPSEEK_BUSY' })
    }
    console.error(`[http] 500 ${wireMethod} ${String(req.url ?? '').split('?')[0]}:`, err)
    void notifyOpsError('http 500', err, { path: req.url })
    send(res, 500, { error: '服务器内部错误', code: 'INTERNAL_ERROR' })
  }
})

// 长连接竞态修复：Node 默认 keepAliveTimeout=5s，短于 Caddy/Cloudflare 的空闲复用窗口。
// 代理在 Node 刚好关闭空闲连接的同一瞬间复用它发请求 → TCP RST → 客户端看到 502
// （日志表现为 connection reset by peer，进程本身不崩）。把它调大到代理空闲超时之上即可。
server.keepAliveTimeout = 75_000
server.headersTimeout = 80_000

// 只绑 127.0.0.1——8787 无直连需求（Caddy 反代 127.0.0.1:8787
// deploy/Caddyfile），绑全部网卡 = 安全组放开即可被直连打（限流键也可被 XFF 伪造绕过）。
// restoreTasks() 会开库并复原任务表，SQLITE_BUSY 曾是**未捕获异常**——
// 进程在 'listening' 回调里被打死（server.err.log 实证：openDb→ensureSchemaExtras
// 抛 'database is locked' 后紧跟 'Node.js v26.7.0' 崩溃头）。HTTP 服务此刻已就绪，
// 任务表复原失败不该陪葬：捕获 + 有限退避重试；仍失败只降级告警（任务表状态陈旧，
// cron 下一 tick 会自行建表/认领），不再让进程退出。
const restoreTasksResilient = (attempt = 0) => {
  try {
    restoreTasks()
  } catch (err) {
    const delays = [500, 1500, 4000, 10_000]
    if (attempt < delays.length && /database is locked|SQLITE_BUSY/i.test(String(err?.message ?? err))) {
      console.warn(`[db] restoreTasks 遇锁，${delays[attempt]}ms 后重试（第 ${attempt + 1}/${delays.length} 次）：${err?.message ?? err}`)
      setTimeout(() => restoreTasksResilient(attempt + 1), delays[attempt])
      return
    }
    console.error('[db] restoreTasks 失败（已降级，不影响 HTTP 服务与只读路径）：', err)
    void notifyOpsError('restoreTasks failed', err)
  }
}
server.listen(PORT, '127.0.0.1', () => {
  // 视图端点预热：首击冷建 forecast 约 1.4s；listen 后 1.5s 后台跑一次，
  // 不阻塞启动/第一个请求，失败静默（下个请求会再建）。
  setTimeout(() => { try { warmViews(nodeDb()) } catch { /* 预热失败不影响服务 */ } }, 1500)
  // 事件循环看门狗（wedge 事故：news.google.com 抓取链路的 H2 会话把主线程
  // 锁死在 nghttp2 mem_send 自旋，全端点无响应）。纯旁路监测事件循环延迟，持续独占
  // ≈15s+ ⇒ dump 现场（active resources + 熔断器快照）⇒ exit(1) 交 launchd KeepAlive
  // 拉起（ThrottleInterval=10s）。对端点行为零改变；启动宽限 120s（冷启动重活不判）。
  watchdogStatsHandle = startWatchdog()
  restoreTasksResilient()
  startRevisionFeed(nodeDb)
  console.log(`Blue Line AI bridge → http://localhost:${PORT}`)
  // 启动日志打印模式（「部署30分钟：日志有discover」的对账锚点之一）：
  // macro 下个股/行情/价格预测/公告类管线整段停，回滚只需改环境变量 + 重启。
  console.log(`product mode: ${PRODUCT_MODE}${isMacro() ? '（宏观形态：个股/行情/价格预测/商品-公告管线软下线；BLUE_LINE_PRODUCT_MODE=full 回滚）' : '（完整形态）'}`)
  console.log(`DeepSeek: ${API_KEY ? `key configured ✓ (model: ${MODEL})` : 'NO KEY — set DEEPSEEK_API_KEY in .env'}`)
  // 此后全部路径默认关（已退订，免费链 GDELT/RSS 兜底）；文案随开关实况展示，
  // 不再写死「quota-limited / cached 20min」旧口径（旧文案与6h缓存实况也不符）。
  console.log(`mediastack: ${MEDIASTACK_KEY ? (['realtime', 'backfill', 'headlines', 'focus', 'imageBackfill'].some((k) => Boolean(mediastackStatus().modes?.[k])) ? 'key configured ✓ (有路径开启)' : 'key configured but 已退订冻结（全路径默认关，免费链兜底）') : 'no key — set access_key in .env to enable'}`)
  console.log(`Doubao fallback: ${ARK_API_KEY ? `key configured ✓ (model: ${ARK_MODEL})` : 'not configured'}`)
  console.log(`EODHD: ${EODHD_KEY ? 'key configured ✓ (个股快照/历史/财报日历主源，datapro 兜底)' : 'not configured — 个股行情走 datapro 旧路径'}`)
  console.log(`datapro: ${DATAPRO_KEY ? 'key configured ✓ (宏观/profiles/兜底)' : 'not configured'}`)
  // cron 归属：默认子进程；SERVER_CRON_ENABLED=0 或 BLUE_LINE_CRON_IN_WEB=1 时留在 web。
  cronOwner = resolveCronOwner(process.env, { enabled: SERVER_CRON_ENABLED })
  if (cronOwner === 'child') {
    cronHost = createCronHost({ log: console.log })
    try {
      const st = cronHost.start()
      console.log(`server cron: owner=child（web 不跑 cron；child pid=${st.pid ?? '-'}，崩溃自动重启，BLUE_LINE_CRON_IN_WEB=1 可回滚）`)
    } catch (err) {
      // fork 失败不静默降级：如实告警并回退 web 内运行（可用性优先）。
      cronOwner = 'web'
      cronHost = null
      console.error(`[cron] 子进程启动失败，回退 web 内 cron：${err?.message ?? err}`)
      startServerCron()
    }
  } else if (cronOwner !== 'jobs') {
    startServerCron()
  }
  // 市场环境预热：冷采集要打 ~8 个外部请求（Yahoo 近端日线 / EODHD 美债 /
  // 站内商品），首个用户请求若撞上冷路径会被拖到十几秒（实测 15.6s 后被限时兜底 503）。
  // 启动后异步预热一次（缓存 5 分钟）；失败非致命（端点侧仍有限时 + 旧值兜底）。
  // macro（「EODHD全部调用」）：市场环境预热会打 EODHD 美债 + Yahoo + 站内商品，
  // 而 `/api/regime` 在 macro 下已 404 —— 不预热（否则启动即产生付费源请求）。
  if (usingNormalized() && !isMacro()) {
    void getRegimePayloadCached(nodeDb(), { force: true }).catch(() => null)
  }
})

// 进程退出：先让 cron 子进程收尾（shutdown IPC），超时由 host SIGTERM/SIGKILL 兜底；
// SIGKILL 路径（process 'exit'）直接同步 kill，避免孤儿进程继续写库。
let shuttingDown = false
async function shutdownCronHost(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[shutdown] ${signal} → stopping cron host (owner=${cronOwner})`)
  // 阻止新 tick/手动排队；当前轮先等 busy=false 的安全点，重复信号不重置等待窗口。
  try { setMaintenanceAny(true); clearPendingCronAny() } catch { /* best effort */ }
  try { cronHost?.stop() } catch (err) { console.log(`[shutdown] cron host stop failed: ${err?.message ?? err}`) }
  const idle = await waitForCronIdle({
    isBusy: () => Boolean(cronBusy) || Boolean(cronHost?.isBusy?.()),
    timeoutMs: cronShutdownTimeoutMs() + 4_000,
  })
  if (!idle) console.log('[shutdown] cron wait timed out; exiting with host SIGTERM/SIGKILL fallback armed')
  process.exit(0)
}
process.on('SIGTERM', () => shutdownCronHost('SIGTERM'))
process.on('SIGINT', () => shutdownCronHost('SIGINT'))
process.on('exit', () => { try { cronHost?.killNow() } catch { /* best effort */ } })

// ── 全市场涨幅榜进程缓存（api/stock/screener）──────────────
// 10 分钟/市场；上游 EODHD screener 1 call/市场（cn=SHG+SHE 两所各 1，合并排序）。
// hk 无覆盖（EODHD 交易所清单无港交所，实测 exchange=HK 恒空）→ exchanges 空、
// 不发上游请求，直接回 covered:false 让前端回退站内快照排序。
const SCREENER_CACHE_MS = Number(process.env.SCREENER_CACHE_MS ?? 10 * 60_000)
const SCREENER_MARKETS = {
  hk: { exchanges: [], note: 'EODHD screener 无港股覆盖（交易所清单无港交所）' },
  ax: { exchanges: ['AU'] },
  cn: { exchanges: ['SHG', 'SHE'] },
}
const screenerCache = {}

// ── 公司 logo 进程内缓存（api/stock/logo，EODHD增量A件）──────
// 30 天内存 buffer（含负缓存 buffer:null）——图床免 key 免计费，唯一成本是内存
// （全站 ~214 只 × ~20KB ≈ 3MB，任务预算内）。
const LOGO_CACHE_TTL_MS = Number(process.env.LOGO_CACHE_TTL_MS ?? 30 * 24 * 3600_000)
const LOGO_CACHE_MAX = Math.max(1, Number(process.env.LOGO_CACHE_MAX ?? 512) || 512)
const logoCache = new Map() // symbol → { at, buffer }（buffer null = 404/不支持负缓存；有界 LRU）
// 1×1 透明 PNG（68B）：无图时返回 200 占位图而非 404——「无图」是内容层语义，
// <img> 的 404 会把每次终端页渲染记成控制台错误（verify-ui 控制台断言判红）。
const EMPTY_LOGO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
