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
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { assertPublicHttpUrl, secureFetchWithRedirects, readResponseText, cancelSecureResponse, responseAbortSignal, readRequestBody, requestBodyRejectsConnection } from './shared/security-fetch.mjs'
import { storyKindOf, isCoreMarketTicker, marketSuffixOfTicker } from './modules/process/stock-topics.mjs'
import {
  nodeDb, usingNormalized, DB_FILE,
  normalizeState,
  readStateFile, readStateFileCached, mergeStatePayload, clientStateProjection,
  createSingleFlightTtlCache, persistenceInfo, stateStats,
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
  DAY_MS,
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
import {
  executeSweep, fillProposalStoryMedia, initStructuring,
} from './modules/process/structuring.mjs'
import { resolveGoogleNewsUrl, decodeEntities, fetchQuotes, fetchCcmnSpot, fetchYahooSummary, CCMN_SPOT_REFS, CCMN_SPOT_REF_BY_LABEL, fetchCommoditySpotExtras, fetchIndexQuotes, COMMODITY_SPOT_SOURCES, SUNSIRS_SPOT_REFS, commodityRefForCcmnItem, AUX_SPOT_SERIES, buildSpotDailyDoc, lruCacheGet, lruCacheSet } from './modules/collect/quotes.mjs'
import { commodityEntryFor } from './modules/collect/commodity-registry.mjs'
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
/** @type {'web' | 'child'} */
let cronOwner = 'web'
/** @type {ReturnType<typeof createCronHost> | null} */
let cronHost = null
const cronBusyNow = () => Boolean(cronBusy) || Boolean(cronHost?.isBusy?.())
const cronMaintenanceNow = () => Boolean(maintenanceMode) || Boolean(cronHost?.status?.().maintenance)
const requestManualCronAny = (reason, opts) => (cronHost ? cronHost.requestManualCron(reason, opts) : enqueueManualCron(reason, opts))
const setMaintenanceAny = (on) => { setMaintenanceMode(on); cronHost?.setMaintenance(on) }
const clearPendingCronAny = () => { clearPendingManualCron(); cronHost?.clearPending() }
const drainPendingCronAny = () => { drainPendingManualCron(); cronHost?.drainPending() }
/** 健康面 cron 块（两处 payload 共用，避免 /api/health 与 /api/state 口径漂移）。 */
function cronHealthBlock() {
  return {
    // enabled = 定时器在跑（语义）：cron 子进程模式下仍按开关如实报。
    enabled: SERVER_CRON_ENABLED,
    llmSegments: SERVER_CRON_ENABLED && Boolean(API_KEY || ARK_API_KEY),
    tickMs: SERVER_CRON_TICK_MS,
    discoverMs: SERVER_CRON_DISCOVER_MS,
    maxSweeps: SERVER_CRON_MAX_SWEEPS,
    busy: cronBusyNow(),
    maintenance: cronMaintenanceNow(),
    // cron 归属与子进程状态（pid/ready/restarts/最近退出）
    // 生产排障时一眼区分「cron 在 web 进程内」与「cron 子进程是否健康」。
    owner: cronOwner,
    host: cronHost?.status?.() ?? null,
  }
}
import { v2StreamStats } from './modules/present/realtime.mjs'
import { COMMODITY_PRIMARY_SERIES } from './modules/process/industry-templates.mjs'
import { computeMaSignals } from './modules/predict/ma-signals.mjs'
import { buildFundamentalsSummary } from './modules/collect/stock-fundamentals.mjs'
import { readMotiveReview, generateMotiveReview } from './modules/predict/ma-motive-review.mjs'
import { macroCalendarEvents } from './modules/collect/macro-calendar.mjs'
import {
  DATAPRO_KEY, dataproStatus,
  fetchBarsDeep, fetchSnapshots, fetchProfiles,
} from './modules/collect/datapro.mjs'
import { EODHD_KEY, eodhdStatus, fetchScreener, fetchLogo } from './modules/collect/eodhd.mjs'
import { delistedStatus } from './modules/collect/delisted.mjs'
import { redactHealthForAnonymous } from './shared/health.mjs'
// 写面遥测（计划书）：readBody 记录 POST/PUT/PATCH 实际请求体字节，
// 经 /api/health.writeTelemetry 外显给 db-doctor 的 payload-write-actual。叶子模块 =
// 纯内存/有界/零 I/O；**不改 HTTP 写语义**，遥测异常全吞。重启清零（读不到即 UNAVAILABLE，不假绿）。
import { recordRequest as recordWriteTelemetry, writeTelemetryHealth } from './shared/write-telemetry.mjs'
import { freshnessOf, readNewestContentRefreshMs } from './shared/freshness.mjs'
import { hitHistoryWithBaseRates, HIT_HISTORY_MARKETS, HIT_HISTORY_BUCKETS, HIT_HISTORY_SMALL_N } from './modules/predict/forecast-history.mjs'
import { readMarket, writeMarket, readCommodityMarket, writeCommodityMarket, invalidateStateCache, stateCacheInfo, stateCacheVersion, stateContentHash, storyDetailFull, storyRecordsAll, storyEventsFull, eventDetailFull, mergeStockHistoryBars, stockStoryId, listRelationEdges, readCompanyFundamentalsRow, feedWindowPage, decodeFeedCursor, FEED_WINDOW_MS, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT } from './shared/db/access.mjs'
import { storyStats } from './modules/process/story-stats.mjs'
import { readProjectProfile, readPeerTable, readSupplyDemand } from './modules/process/project-db.mjs'
import { assemblePortfolio, marketParamToKey, auditPortfolioFreshness } from './modules/present/portfolio.mjs' // AI 预测虚拟盘（virtual-portfolio-arch- 多市场）；auditPortfolioFreshness = 治本 ④ 的只读新鲜度审计（健康面用）
import { queueEntityBackfill, initEntityBackfill, marketFailureBlocksFallback, marketFailurePermanent, noteMarketFailure, clearMarketFailure } from './modules/collect/market-sync.mjs'
import { recordAnalyticsEvent, analyticsSummary, recordFeedback, feedbackSummary } from './modules/present/analytics.mjs'
import { enrichArticleImages, imageForEvent } from './modules/collect/images.mjs'
import {
  mergeTickersServer, tickerRuleCandidates,
} from './modules/process/materialize.mjs'
import { beginTask, finishTask, taskStatus, restoreTasks, startTaskLease } from './shared/task-queue.mjs'
import {
  llmJSON, persistStateWithBackfill, applySweepResult,
  subscribeProgressClient, emitProgress, withSweepLock, sweepingStoryIds,
  cronBusy, maintenanceMode, setMaintenanceMode, clearPendingManualCron,
  enqueueManualCron, drainPendingManualCron, startServerCron,
  setStoryForecast, forecastStoryEvents, analyzeStockEntity, onlineBackupTo,
  SERVER_CRON_ENABLED, SERVER_CRON_TICK_MS, SERVER_CRON_DISCOVER_MS, SERVER_CRON_MAX_SWEEPS,
  FORECAST_MIN_EVENTS,
  eodNewsPrefetchCronHealth,
} from './pipeline.mjs'
import {
  STOCK_SNAPSHOT_TTL_MS, withYahooSummary, stockEntityFor, persistYahooIndustryFallback,
  applyIndustryFirstFill,
  fetchMarketSnapshot, fetchMarketSnapshotDatapro, fetchMarketHistory,
  decorateSnapshotSemantics, decorateSnapshotWithCloseBackfill, joinMarketSnapshotFlight,
} from './modules/collect/market-cache.mjs'
import { loadEnv } from './shared/env.mjs'
// ④ 端点观测面：/api/health 的 llmEndpoints 取 llm.mjs 的只读导出
// ——**同源**即可保证「健康面显示的就是实际生效的路径」（llm.mjs 的 cfg() 是唯一真源）。
// pipeline.mjs 只转发 llmJSON，不走这里；本 import 不改变任何调用逻辑。
import { llmEndpointSnapshot } from './shared/llm.mjs'
import { handleV2, categoryOfStory } from './modules/present/v2-api.mjs'
// O1：`/` 专题总览的轻量只读聚合端点（新端点，不改既有端点语义）。
// 端点实现独立成叶模块：只读 stories/story_events/events/forecast_events，不碰 state 组装。
import { handleStoriesOverview } from './modules/present/overview-api.mjs'
// 产品模式单开关（宏观转向，v0.4）：路由 404 闸、
// health 字段、启动日志都从这里取口径（叶子模块，无环）。
import { isMacro, isHiddenStoryId, PRODUCT_MODE, productModeInfo } from './shared/mode.mjs'

// ── 按页只读视图端点（主会话接管）──────────────────────
// /api/view/today|ledger|story/:id：同一 {stories,sources,meta} 外壳，按页裁剪；
// 三页因此不再拉 15MB /api/state。实现见 server/views-api.mjs 头注释。
import { handleView, warmViews } from './modules/present/views-api.mjs'
// ── 账号/到期提醒/周报（留存闭环）──────────────────────
// accounts-api：账号表读写（只存凭证 SHA-256）；reminders：到期提醒 + 周报（只读 + dry-run 邮件）。
// 两个叶子模块都通过依赖注入拿 db/readBody/send，不反向 import 本文件（防启动入口成环）。
import { handleAccount, ensureAccountsTable } from './modules/present/accounts-api.mjs'
import { handleReminders, handleWeeklyDigest } from './modules/present/reminders.mjs'
import { mailConfigured, sendMail } from './shared/mail.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))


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
// 货源 down 状态共享缓存（C4）：/api/spot 每次响应时写入最新 down 列表，
// /api/spot/daily 复用（10 分钟内），避免两个端点冷启动时各自探测上游。仅状态快照，
// 真源仍是各自 fetch 的返回结果。
let spotDownCache = { at: 0, down: [] }
// 商品现货第二序列字典 AUX_SPOT_SERIES 已迁 quotes.mjs（A 单②：与 spot 源
// 注册表同域，且 buildSpotDailyDoc 单测需要）。本文件只保留 /api/commodity/prices 用的单位表。
// 第二序列单位（与 CommodityPane 的 auxUnit 同口径；本文件的 /api/commodity/prices 用）
const AUX_UNIT = { 'SPOT-OIL': '美元/桶', 'SPOT-AU': '美元/盎司', 'SPOT-AG': '美元/盎司', 'SPOT-PD': '美元/盎司' }
// 国内期货主力连续日频槽位（/api/commodity/prices 第 3 槽 symbol → commodity_market
// kind='quote-daily'）。动力煤实测：郑商所 ZC 无行情（新浪 nf_ZC0 空串、
// 东财 push2delay clist m:115 全系 ZCM/ZCS/ZC701-709/610-612 f2="-"、历史日 K 主机
// push2his 对海外 IP 连接即断）——成交自 2021-10 调控后 <100 手/日，主流行情源均无
// 有效报价。本表保持空（无假数据），未来接入真实源（如郑商所官网结算价）在此登记。
const FUTURES_DAILY_BY_REF = {}
/** /api/commodity/prices 第 1 槽展示名：现货日频源中文短名（图例用；源判定同
 *  quotes.mjs 注册表谱系——生意社/长江有色/其余取 note 首词）。注意
 *  CCMN_SPOT_REF_BY_LABEL 是 label→ref，ref 判定用 Object.values。 */
function spotSourceNameFor(ref) {
  if (SUNSIRS_SPOT_REFS[ref]) return '中国现货（生意社）'
  if (Object.values(CCMN_SPOT_REF_BY_LABEL).includes(ref)) return '中国现货（长江有色）'
  const m = String(COMMODITY_SPOT_SOURCES[ref]?.note ?? '').match(/^([A-Za-z]+)/)
  return m ? `${m[1]} 现货` : '现货'
}
/** Pink Sheet 单位归一（($/mt) → 美元/吨 等；中文惯用，与 commodityPriceAnchorBlock 同口径）。 */
function normalizeMonthlyUnit(raw) {
  const u = String(raw ?? '').trim()
  const map = { '$/mt': '美元/吨', 'US$/mt': '美元/吨', '$/oz': '美元/盎司', 'US$/oz': '美元/盎司', 'US$/troy oz': '美元/盎司', '/t': '美元/吨', '$/bbl': '美元/桶', 'US$/bbl': '美元/桶' }
  const key = u.replace(/[()]/g, '').replace('$', 'US$').replace('/troy oz', '/troy_oz')
  return map[key] ?? u.replace(/[()]/g, '')
}
/** 月频 bar 日期归一：history-monthly 存 'YYYY-MM'（月键），前端 axis/格式化需要整日
 *  （'YYYY-MM-01' 锚定月初——展示/hover 均按该日口径），日频原样透传。 */
function normBarDate(d) {
  const s = String(d ?? '')
  return /^\d{4}-\d{2}$/.test(s) ? `${s}-01` : s
}
function adminOk(req) {
  if (!ADMIN_TOKEN) return BLUE_LINE_DEV_MODE
  return req.headers['x-admin-token'] === ADMIN_TOKEN
}

// 任务队列（收敛-1）：beginTask/finishTask/noteSkippedTask/
// taskStatus/restoreTasks 升级为规范化队列表 task_queue 读写（server/task-queue.mjs）。
// 对外的任务对象形状与旧 meta.tasks JSON 实现一致；调度语义零改动。


// ── 个股行情旁路旋钮（web 懒写侧）──────────────────────────────────────────────
// 行情旁路设计注释与 STOCK_SNAPSHOT_TTL_MS 已迁 market-cache.mjs（web/worker 共用）。
// 以下三者仅 /api/stock/* 与 add-stock 路由使用（web 侧）。
const STOCK_HISTORY_TTL_MS = Number(process.env.STOCK_HISTORY_TTL_MS ?? 24 * 3600_000)
const SITE_TICKER_RE = /^[A-Z0-9.^=-]{1,16}(?:\.[A-Z]{1,4})?$/
// /api/stock/prediction-progress 的进程内响应缓存（at: 时间戳, data: 响应体）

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

// ── 路由 method 声明表（｜统一HTTP语义）────────────────────────
// 为什么建它：本文件此前的路由判据**只比较 pathname、完全不校验 method**（`if (pathname
// === '/api/health')` 一带）——实测 `PUT /api/health` 返回 **200**：只读端点被任意动词打中，
// 语义错且掩盖误用（写请求静默当读请求处理）。本表在**路由分发之前**由 routeMethodsFor()
// 守卫消费：pathname 命中 → method 不在集合即 **405 + `Allow`**；pathname **不命中** →
// 原样继续走既有 if-else（**404 语义不变**，绝不把未声明路径改判 405）。
// `OPTIONS` 单独放行：标准预检动词 → **204 + `Allow`**（不引入任何 CORS 头，保持同源语义）。
//
// 键的形态与路由判据**一一对应**（这是机检的判据基础）：
//   · 精确键 —— 路由写 `pathname === '<键>'`
//   · 前缀键（**以 '/' 结尾**）—— 路由写 `pathname.startsWith('<键>')`：动态段路由
//     （`/api/story/:id/events`、`/api/story/:id/detail`、`/api/event/:id`）；结尾判据在
//     路由体内，本表只声明允许的动词。
// 匹配顺序**先精确、后最长前缀**：`/api/story/forecast`（POST）与 `/api/story/`（GET）同前缀，
// 精确优先才能保证 `POST /api/story/forecast` 不被前缀条目误判成 405。
// 动词集合**按实测调用点声明**（不是按"理应如此"）：每一个端点都 grep 过全仓调用点
// （`src/`、`scripts/`、`server/`、`deploy/`）确认在用的 method ∈ 本集合。
//
// 未纳入本表的路由（**有意，非遗漏**）：
//   · `/api/v2/*`（meta/stories/forecasts/search/markets/indices/terminal/*/events/*/stream）
//     —— 分发在 `server/v2-api.mjs` 的 `handleV2`（该文件逐条自带 `method === 'GET'` 判据），
//     不出现在本文件的 `pathname ===` / `startsWith` 字面量集合里；在 index.mjs 再声明一份
//     等于给同一批路由造第二个真源（漂移风险，且改 v2-api.mjs 时无人会想到同步本表）。
//     v2 的非 GET 请求**维持原行为**（handleV2 落空 → 404），本表不接管。
//   · 表外其它 pathname：维持原流程（if-else 落空 → 404）。
//
// 机检：`node scripts/check-route-methods.mjs`（将接进CI）——抽取本文件的
// `pathname === '...'` / `pathname.startsWith('...')` 字面量与**本表键集**求差，
// 差集非空即 exit 1。⚠ 新增/删除路由**必须同步本表**，否则机检变红（设计意图，不是噪音）。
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

// gzip 响应（-trader 「传输瘦身」）：只在
// Accept-Encoding 含 gzip 时压缩；ETag 按未压缩内容计算（304 前计算，压缩不改变 ETag
// 语义）；Vary: Accept-Encoding 防中间缓存把压缩/未压缩两变体混用。仅 /api/state GET
// 大负载走此路径，其余小 JSON 不压缩（省 CPU）。
//
// ⚠ 体积口径勘误（单，文档漂移纠正）：本处原写「/api/state 全量
// **2.6-3.1MB**，gzip 后 **<500KB**」——**已被实测推翻**（原值系早期小库口径；压缩比本身
// 没错，错的是绝对量级已随库增长翻数倍）。当日实测量级（`%{size_download}`）：
//   · 本地 8787 在跑实例：identity 12,718,154 B（12.13 MiB）；gzip 2,998,394 B（2.86 MiB）
//   · 生产 https://example.com：identity **12,372,437 B**（11.80 MiB）；gzip **2,942,622 B**
//     （2.81 MiB，content-encoding: gzip）；同刻 `-H 'Accept-Encoding: br'` = 2,536,131 B
//     （br 比 gzip **小 13.8%** = gzip 比 br 大 16.0%）——**边车/边缘才产 br，本进程只做
//     gzip/identity 两档**（本地实测：带 br 请求头 → 无 Content-Encoding、原样 12.7MB 下发），
//     两轴读数**不可**混用，详见下方 stateSize 注释。
// ⚠ 这两个数字**必然继续漂移**（随 events/stories 增长上行；同日多次采样已在 12.37-12.73 MB
// 区间浮动）：注释里再写死一遍 = 又造一个会过期的真源。**现行真源 = `/api/health` 的
// `stateSize` 字段**（HTTP 边界实测记账，见下）；本注释只说明「为什么会大 / 压缩比 ≈4:1」，
// 具体字节数一律取自该字段。
// 响应体 gzip 结果缓存（体检「220 ms/请求」项）。
//
// 病：`/api/state` 每次 GET 都 `JSON.stringify`（实测 13 ms）+ `gzipSync`（实测 **220 ms**）
//   一遍 12 MB 载荷 —— 即便内容是同一份（ETag 完全相同的轮询也一样付，因为投影与压缩都在
//   304 判断之前执行）。单核串行 ⇒ 该端点稳态上限约 4–5 req/s，且**无限流**；
//   这几个同步块还把 SSE 心跳、/api/health、cron tick 一起堵在事件循环后面
//   （线上实测同一 ETag 下响应耗时在 0.69–2.11 s 抖动）。
//
// 药：按 `cacheKey`（此处即 **ETag**，其种子已含下发投影的内容哈希 + detail 变体）缓存
//   gzip 结果。内容一变 ⇒ ETag 必变 ⇒ key 不同 ⇒ 自然失效，**无需任何失效通知**；
//   只需**只保留最近一条**（`/api/state` 实际只有缺省与 `detail=omit` 两个变体在轮换，
//   留存 1 条即可覆盖主流；命中不到就现压一次，等价于旧行为）。
//   保守性：`body` 一并存下做**逐字校验**——key 相同但 body 不同（理论上不该发生，
//   例如哈希碰撞或投影口径漂移）时**不返回缓存**，退化为现压。宁可慢一次，不可发错体。
//   ⚠ 该 key 只由内容决定，与 `Accept-Encoding` 无关（identity 分支不压缩），故不存在串味。
//   更进一步：连 `JSON.stringify` 也一并缓存（实测同一 6.4 MB 载荷仍是 ~45 ms/次——
//   stringify 的真实成本随载荷与形状浮动，不能假设它便宜）。故缓存项 = **同一份内容已算好的
//   序列化串 + 其 gzip 缓冲**，命中时两者都不重算。
//   ★ 绝不能用「请求体对象」当 key 去反推缓存：这里 key 是 `cacheKey`（ETag），
//     而 `obj` 是由调用方按 key 对应的内容现构造的 —— 所以**必须**用逐字比对
//     `JSON.stringify(obj) === 缓存串` 来保证「缓存串确实对应本次的 obj」。
//     为免为校验再付一次 stringify，调用方在能拿到 `contentHash` 时**传入 body**
//     （见 `/api/state`：它本来就要算 `stateContentHash`，且投影与哈希同源）；
//     拿不到就不缓存 body、只缓存 gzip（退化为「至少省掉压缩」）。
let respCache = null

/** 查缓存。**命中即返回可直接下发的 body/gzip，调用方连 `JSON.stringify` 都不必做** ——
 *  这是本优化真正的收益点（`cacheKey` = ETag，其种子含下发投影的内容哈希 + detail 变体，
 *  故「内容没变 ⇒ key 相同 ⇒ 体必然逐字相同」，无需再比对串）。
 *  @returns {{ hit: boolean, body: string, gzip: Buffer|null, rawBytes: number }} */
function lookupCachedResponse(cacheKey) {
  if (cacheKey != null && respCache && respCache.key === cacheKey) {
    respCache.hits++
    return { hit: true, body: respCache.body, gzip: respCache.gzip, rawBytes: respCache.rawBytes }
  }
  return { hit: false, body: '', gzip: null, rawBytes: 0 }
}

/** 把本次算出的体存入缓存（只留最近一条：/api/state 实际只有缺省与 detail=omit 两个变体轮换）。 */
function rememberResponseBody(cacheKey, body, rawBytes, gzip) {
  if (cacheKey == null) return
  respCache = { key: cacheKey, body, rawBytes, gzip, hits: 0 }
}

// 响应缓存观测（健康面）：hits 增长说明"同一份内容被反复序列化+压缩"的浪费正被消除。
export function gzipCacheStats() {
  return respCache
    ? { keyed: true, hits: respCache.hits, bodyBytes: respCache.body.length, gzipBytes: respCache.gzip?.length ?? 0 }
    : { keyed: false, hits: 0, bodyBytes: 0, gzipBytes: 0 }
}

function sendJsonMaybeGzip(res, req, code, obj, headers = {}, sampleLabel = null, cacheKey = null) {
  const vary = { Vary: 'Accept-Encoding' }
  // ── HEAD 快路径（method守卫的HEAD派生同单）─────────────────────
  // HEAD = 「与 GET 相同的头、只是不发体」（RFC 9110）。本函数有两个头**依赖响应体**：
  //   · gzip 分支的 `Content-Length` = 压缩后字节数；
  //   · 体积采样（/api/health 的 stateSize 台账）取的就是同一批字节数。
  // 若照 GET 老路走，一次 `HEAD /api/state` 会为「只探头」付一次 12 MB 的 JSON.stringify
  // （协商到 gzip 时再叠加一次 gzipSync）——而 HEAD 的**全部价值**就是「不发体、只探状态」，
  // 例行探针/负载均衡会反复打它，那笔成本不该付。
  // 故 HEAD 分支：**不序列化、不压缩、不采样**，只发与体无关的头。
  // · 采样尤其不能记：HEAD 的真实下发体是 0 字节，记进体积台账 = 灌一个「假回落」信号
  //     （台账的 raw/gzip 两轴是「真实传输体积」的口径，见下方 recordStateSizeSample 注释）。
  // · `Content-Length` / `Content-Encoding` **有意省略**：RFC 9110 明文允许省略
  //     「只有生成内容才知道取值」的头字段——本函数没有持久的体长缓存，与其给一个可能过期的
  //     长度（= 「Content-Length 与实际 body 不符」，比不给更糟），不如不给。
  //   · `ETag`/`Cache-Control`/`Vary`/`Content-Type` 照常：它们与体无关，且正是 HEAD 的语义
  //     价值所在（客户端用 HEAD 取 ETag 判断「要不要真下」）⇒ 必须与 GET 逐字相同。
  if (isHeadRequest(res)) {
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers, ...vary })
    return res.end()
  }
  const wantsGzip = /\bgzip\b/.test(String(req.headers?.['accept-encoding'] ?? ''))
  // 命中缓存 ⇒ body 与 gzip 缓冲都现成，**本条路径不 stringify、不 gzipSync**（两者都省）。
  // ⚠ 只在协商到 gzip 时复用缓存的**压缩**结果：缓存项同时存了 body 与 gzip，
  //   而 identity 请求要的是未压缩串（同一个 body，无需重算）。若上次只存了 gzip=null
  //   （identity 请求建的项），本次要 gzip 就现压一次——代价一次，随后该项即含 gzip。
  const cached = lookupCachedResponse(cacheKey)
  if (cached.hit && (cached.gzip || !wantsGzip)) {
    if (sampleLabel !== null) recordStateSizeSample(sampleLabel, cached.rawBytes, wantsGzip ? cached.gzip.length : null)
    if (wantsGzip) {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': cached.gzip.length, ...headers, ...vary })
      return res.end(cached.gzip)
    }
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers, ...vary })
    return res.end(cached.body)
  }
  const body = JSON.stringify(obj)
  // 未压缩字节数：res.end(body) 按 utf8 写出，Buffer.byteLength 即实际下发字节数
  // （≠ body.length：中文等多字节字符占 3 字节，用 length 会低估）。
  const rawBytes = Buffer.byteLength(body)
  if (wantsGzip) {
    const buf = gzipSync(Buffer.from(body))
    rememberResponseBody(cacheKey, body, rawBytes, buf)
    if (sampleLabel !== null) recordStateSizeSample(sampleLabel, rawBytes, buf.length)
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': buf.length, ...headers, ...vary })
    res.end(buf)
    return
  }
  rememberResponseBody(cacheKey, body, rawBytes, null)
  if (sampleLabel !== null) recordStateSizeSample(sampleLabel, rawBytes, null)
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers, ...vary })
  res.end(body)
}

// ── /api/state 下发体积采样 → /api/health 的 stateSize 字段───────────
// 依据：「与 /api/health 观测面的关系」建议——触发记录由运维在 /api/health 观察；
// 取数**复用 HTTP 边界上本来就
// 算出来的两个值**（上面 body 与 buf.length）：零新增请求、零额外 CPU——**尤其不做**现场
// gzipSync(12MB)（明文「不建议」，健康面「轻量」定位冲突且与真实传输口径无关）。
//
// 编码语义（**必须钉死**，否则读数会被误读成「体积回落」这条假信号）：
//   · raw  = **identity（未压缩）**编码下的响应体字节数；每次都记。
//   · gzip = **Content-Encoding: gzip** 下的响应体字节数；只在客户端协商到 gzip 时才有
//            **真实测量值**（未协商 = 该次没有 gzip 字节数可记：宁可保留上一次读数并带上
//            它自己的采样时刻，也不臆造/不外推）。
//   · ⚠ **本服务不产 br**（sendJsonMaybeGzip 只做 gzip/identity）。同刻实测 br 比 gzip 小
//     13.8%（2,536,131 vs 2,942,622 B）：若把 br 读数当 gzip 记入台账，会被读成「回到线下」。
//     故字段名/子字段显式带编码（rawEncoding / gzipEncoding），消费方按编码对齐取数。
//   · **只把缺省下发形态记进 raw/gzip**（`?detail` 未指定或 = LIMITS.state.defaultDetail）；
//     非缺省变体（如 `?detail=omit`，少三段、体积本就更小一档）另档分记在 otherVariants——
//     混进主档同样是「假回落」。
// · ⚠ **HEAD 请求不采样**：HEAD 的真实下发体是 0 字节，而本台账记的是
//     「GET 形态下的真实传输体积」⇒ 记进去就是一个**假回落**信号（见 sendJsonMaybeGzip
//     的 HEAD 快路径：该分支直接 return，走不到 recordStateSizeSample）。
// 用途：O1 观察窗 （state-size-ledger-）的每日采样从此改读本字段，降低漏记概率
// 判据式照 原文（`raw > 8000000` 或 `gzip > 1200000`），故 raw/gzip 保持**顶层
// 数字**形态（不套子对象，便于机械消费）。未采样过 = null（**不省略字段**：静默缺失正是
// 漏记的成因——字段在而值为 null = 「今天没采」，字段不在 = 「没人知道」，语义必须分开）。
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

// ① EODHD 新闻预取批次的失败观测面。
// 现象：线上 `eodhd.newsPrefetch.at`（= 最近一轮**成功完成**时刻）停在 8.3 天前，而
// /api/health 看不出任何异常——该批次 catch 原先只 console.log、不回写任何字段。
// 本探针把三件事分开说清（都是事实，不做推断）：
//   · at             = 最近成功完成（沿用 retrieval.mjs 的 lastRun，本函数不改）
//   · lastAttemptAt  = 最近一次**开跑**（intervalMs 门通过即记；失败也记）
//     → at 旧而 lastAttemptAt 新 = 批次在跑但一直失败；两者都旧 = 批次根本没被尝试
//       （cron 关 / EODHD_KEY 缺 / 库未规范化 / newsPrefetch.enabled=false 等前置条件）
//   · lastError {at, error} + consecutiveFailures → 失败事实与累计轮数（degraded=true 即可告警）
// 两个事实源：内存态（本进程最近一轮，pipeline.mjs 导出）优先——它可能比持久态新，
// 或持久写失败时仍然可见；持久态 state.meta.serverCron.eodNewsPrefetch*（跨重启保留）。
// 读法与 /api/admin/ops 的 cron 字段同源（readStateFileCached）。error 串已在写入侧
// 过 sanitizeHealthError（剥密钥型参数/绝对路径），故匿名视图原样透出也安全。
// ── 轻量读 `state.meta.serverCron`────────────────────────
// 病：`/api/health` 有两处只要 `meta.serverCron` 里的几个字段（EODHD 新闻预取台账、
//   doubao 失败态），却各自走 `readStateFileCached()` —— 那是**整站组装**路径，
//   实测一次 ~400 ms / 15.4 MB 常驻对象；而本函数实测**每次 0.03 ms**（差 4 个数量级）。
//   `/api/health` 是被探针/运维/前端反复打的端点，这笔开销纯属浪费，也正是
//   「11 处读路径都经过 assembleState」这一架构锁定的最小可切面（先切最便宜的）。
//
// ★ 缓存一致性（这里最容易写错）：**只在组装缓存确实存在时**才用它的 meta ——
//   `stateCacheInfo()` 在缓存被失效（任何写路径结束）或尚未组装过时返回 null，
//   而 `meta.app` 与 `stories` 是同一次 `persistState` 写入的 ⇒ 缓存存在即与库同源、
//   用它零成本且不比重建更旧。缓存不在就**直接读那一行**（0.03 ms），
//   **绝不**为了取一个字段去触发整站组装（那正是要治的病）。
//   ⚠ 不要改成「无脑读库」虽也对、但没必要；更不要改成「无脑用缓存」——那会漏掉
//   组装之后发生的 meta 写入（`stateCacheInfo() === null` 正是那种情形的信号）。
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

// ② LLM 兜底（豆包/火山方舟）可用性观测面。
// 现象：兜底 401 鉴权失败约 4 周（state.meta.serverCron.lastError 里写着
// `Doubao 401: AuthenticationError`），而 /api/health 顶层只有 fallback:"Volcano Ark"
// ——即 DeepSeek 一挂就没有兜底，界面上却看不出来（本项目所谓"假绿"）。
// 判据（事实，非推断）：401/403 鉴权失败是确定性失败 ⇒ healthy:false / state:'auth_error'，
// 绝不允许显示成正常；「上一次兜底错误之后本计费窗口内又成功过」才判 ok。
// 事实源：llmProviderErrors.doubao（新埋点，按 provider 分槽，pipeline.mjs 写）
// 优先，回退存量单槽 lastError（覆盖那次的401证据）+ 本窗口成功计数。
// 密钥纪律：本段只回结构化字段（provider/status/code/时刻），不读 key 值、不回显原文。
//
// ⚠ 语义缺口与修正（第二单，端点路径修好之后暴露）：
//   原判据只有「有错误 ⇒ 报错」，于是「本窗口 0 次成功调用 + 一条**早于本窗口起点**的旧错误」
//   这一支被判成 `auth_error`——端点已修好、只是兜底**还没被真实触发过**，该字段却会
//   长期说「鉴权错」= **方向相反的第二种假陈述**（原来是假绿，改完变假红）。
//   修正：新增 `state:'stale'`——「窗口内无成功调用（calls=0）」且「最后一条错误早于本
//   窗口起点」⇒ 旧证据已过期，**healthy=null**（既不能判绿也不能判红），lastError /
//   lastErrorAgeMs 照旧如实回传、并附 `errorOlderThanWindow`/`meterWindowStartedAt` 自证。
//   **这不是放宽**：判据只对「**早于窗口起点**的错误」生效；本窗口内发生的任何错误
//   （无论 calls 是多少）仍判 auth_error / error——优先级在 stale 之上（见下方分支顺序）。
//   无法证明「早于窗口起点」时不降级：窗口起点未知（meterWindowStartedAt=0）或错误无
//   时刻（at 缺失/不可解析）⇒ 仍按 error/auth_error 报，宁可保守报红。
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
function sendRecordsResponse(res, req, built) {
  const headers = { ETag: built.etag, Vary: 'Accept-Encoding' }
  if (req.headers['if-none-match'] === built.etag) return sendStatus(res, 304, headers)
  if (isHeadRequest(res)) {
    res.writeHead(200, { 'Content-Type': 'application/json', ...headers })
    return res.end()
  }
  if (/\bgzip\b/.test(String(req.headers?.['accept-encoding'] ?? ''))) {
    res.writeHead(200, {
      'Content-Type': 'application/json', 'Content-Encoding': 'gzip',
      'Content-Length': built.gzip.length, ...headers,
    })
    return res.end(built.gzip)
  }
  res.writeHead(200, { 'Content-Type': 'application/json', ...headers })
  return res.end(built.body)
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

// ── GET /api/feed 的 HTTP 层（.5-a）───────────────────────────────
// 取数在 `db/access.mjs` 的 `feedWindowPage`（集合式 SQL + keyset 游标，设计依据见该处注释）；
// 本段只做**参数校验 / 展示字段补全（category·url）/ ETag 与 304**。
//
// ★ 为什么不把校验逻辑放进可 import 的叶子模块（那会更容易机检）：本次的文件边界只允许改
//   `index.mjs` / `db/access.mjs` / `v2-api.mjs`，不允许新建模块（`server/` 下新文件越界）
//   ⇒ 纯参数解析暂居本文件（`index.mjs` 顶层会起服务、测试脚本**不能** import 它 ⇒ 参数面
//   只在机检脚本的 `--live` 组覆盖，**CI 默认不跑联机组 ⇒ 该面在 CI 里未覆盖**，如实声明）。

/** `window` 白名单（参数表：48h 缺省 / 24h / 72h）。**白名单而非任意 `Nh`**：
 *  「非法值 400、不静默退回」的判据要可机检，自由格式会把判据变成"看运气"。
 * ★ （.5-c，审计的密度处置）**追加 `7d` / `30d`** —— 理由不是"档位好看"：
 *  `/map` 换源到本口后，点密度被窗口射程吃掉了 99%（旧页有 30 天档 = 438 个原始点，新页最宽
 * 72h 只 28 个），而的长期偏好是"信息密度高、少展示无效信息"。实测（生产库只读）
 *  带 `location` 的事件 24h 4 · 48h 15 · 72h 26 · 7d 56 · **30d 356**（本口候选集口径）。
 *  **白名单仍是白名单**：`90d` 一类一律 400，不自由解析 `Nd`（同一纪律：非法值不静默退回）。 */
const FEED_WINDOWS = {
  '24h': 24 * 60 * 60 * 1000,
  '48h': FEED_WINDOW_MS,
  '72h': 72 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

/** 「请求时刻」的量化粒度（60s）。**本口唯一一处刻意偏离的设计**（那里写「`until`
 *  默认 = 请求时刻」），理由是 ETag/304 要件与本条的**硬张力**：
 *   · 若 `until`/`generatedAt` 取毫秒级 `now`，则**每次请求的响应体都不同** ⇒ 按内容算的
 *     ETag 每次必变 ⇒ **304 永不命中**，等于每次请求都全量重传
 *     （稳态轮询实测 ≈ 4.06 MB/分 ≈ 5.85 GB/天/标签页）；
 *   · 量化到分钟是该张力下的**最小让步**：同参两次请求（同一分钟内）⇒ 响应体逐字节相同
 *     ⇒ ETag 相同 ⇒ 304（`size_download=0`）；跨分钟边界 ⇒ ETag 变（**是内容的诚实变化**，不是抖动）。
 *   · **向下取整**（不是四舍五入）：保证 `until ≤ 真实 now` ⇒ 「未来日期事件恒被排除」这条
 * **端点语义**（那 56 个日历预告事件、`feed.ts:200` 的守卫）在结构上不可能被破坏。
 *   ⚠ 如需更细/更粗的粒度（或改回毫秒级 + 另设 ETag 种子），改这一行即可——这是刻意的取舍点。 */
const FEED_TIME_QUANTUM_MS = 60_000

/**
 * 参数解析（纯函数）。**合法性与语义逐条对齐的参数表**；非法值一律 400、
 * **不静默退回缺省**（照 `/api/state?detail` 的既有纪律：调用方以为拿到 A 形态、实际拿到 B
 * 形态是反方向危险）。
 */
function parseFeedParams(searchParams) {
  const bad = (code, error) => ({ ok: false, code, error })

  const windowRaw = searchParams.get('window')
  if (windowRaw !== null && !Object.prototype.hasOwnProperty.call(FEED_WINDOWS, windowRaw)) {
    return bad('BAD_WINDOW', `window must be one of ${Object.keys(FEED_WINDOWS).join('|')}`)
  }
  const windowMs = FEED_WINDOWS[windowRaw ?? '48h']

  // since / until：ISO8601。**同传 `window` 时以 since/until 为准**（「互斥」的落法：
  // 显式窗口优先，不报错——两个参数表达的是同一件事，报错会逼调用方二选一而无收益）。
  const sinceRaw = searchParams.get('since')
  const untilRaw = searchParams.get('until')
  for (const [k, v] of [['since', sinceRaw], ['until', untilRaw]]) {
    if (v !== null && !Number.isFinite(Date.parse(v))) {
      return bad(k === 'since' ? 'BAD_SINCE' : 'BAD_UNTIL', `${k} must be an ISO8601 timestamp`)
    }
  }
  const nowMs = Math.floor(Date.now() / FEED_TIME_QUANTUM_MS) * FEED_TIME_QUANTUM_MS
  // 显式 `until` 晚于请求时刻 ⇒ **夹到请求时刻**：本口的语义是「动态（已发生的事）」，
  // 不该有"请求一个未来窗口、把日历预告当动态发出来"的用法（那正是 feed.ts:200 防的事）。
  const untilMs = Math.min(untilRaw !== null ? Date.parse(untilRaw) : nowMs, nowMs)
  const sinceMs = sinceRaw !== null ? Date.parse(sinceRaw) : untilMs - windowMs
  if (sinceMs > untilMs) return bad('BAD_WINDOW_ORDER', 'since must not be later than until')

  // limit：1..FEED_MAX_LIMIT，**越界即 400、绝不静默截断**（实测：`limit=500` 必 400）。
  // 不钳位是刻意的：静默钳位会让调用方以为自己拿到了 500 条（v2 的 `num()` 就是钳位语义）。
  let limit = FEED_DEFAULT_LIMIT
  const limitRaw = searchParams.get('limit')
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) return bad('BAD_LIMIT', `limit must be an integer in 1..${FEED_MAX_LIMIT}`)
    limit = Number(limitRaw)
    if (limit < 1 || limit > FEED_MAX_LIMIT) {
      return bad('LIMIT_OUT_OF_RANGE', `limit must be in 1..${FEED_MAX_LIMIT} (got ${limit})`)
    }
  }

  // cursor：非法游标 **400**，绝不静默当成"首页"——静默重头 = 第 2 页悄悄变成第 1 页，
  // 客户端拿到重复行而不自知（正是 offset 语义的病，见）。
  const cursorRaw = searchParams.get('cursor')
  let cursor = null
  if (cursorRaw !== null) {
    cursor = decodeFeedCursor(cursorRaw)
    if (!cursor) return bad('BAD_CURSOR', 'cursor is not a valid feed cursor')
  }

  // kind：本口只实现 `event`（表：`event` 缺省 / `all` 预留）。`all` 不假装支持：
  // forecast 那半**不走本口**（(c)：预测组由 /api/v2/stories 的 forecast 承担）。
  const kindRaw = searchParams.get('kind')
  if (kindRaw !== null && kindRaw !== 'event') {
    return bad('BAD_KIND', "kind must be 'event' ('all' 为预留位、尚未实现；forecast 那半不走本口)")
  }
  // tz：预留参数——**日分段在客户端**（浏览器本地时区，feed.ts:47-53 的 QA
  // 教训），服务端没有请求方时区上下文，故本参数当前**不参与任何计算**，静默忽略是刻意的。

  // located（.5-c，审计处置）：`1` = 只回**带有效坐标**的事件
  // （坐标判据 = `isValidCoord`，见 `db/access.mjs` 的 FEED_LOCATED_PREDICATE），`0` = 不过滤。
  // ★ **缺省 = 不过滤** ⇒ 不传本参数时响应体逐字节等于改动前（这条是硬要求：同参数、同响应、
  //   同 ETag；机检见 `scripts/test-feed-endpoint.mjs` 的 located 组）。
  // ★ **为什么 `0` 合法而 `yes` 400**：本参数的两个取值都是**显式**语义（`0` 就是"我不要过滤"，
  //   与缺省同义、不是"退回缺省"）⇒ 不违"非法值不静默退回"；而 `yes`/`true`/`2`/空串是
  //   调用方以为表达了一件事、服务端理解成另一件事，照 `/api/state?detail` 的纪律一律 400。
  // ★ 本参数**不进响应体**：不加字段 ⇒ 响应形状不变（additive = 只加"查询模式"，不加"形状"），
  //   且默认路径的哈希种子不受任何影响。
  const locatedRaw = searchParams.get('located')
  let located = false
  if (locatedRaw !== null) {
    if (locatedRaw !== '1' && locatedRaw !== '0') return bad('BAD_LOCATED', "located must be '1' or '0'")
    located = locatedRaw === '1'
  }

  return {
    ok: true,
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    generatedAt: new Date(nowMs).toISOString(),
    limit,
    located,
    cursor,
  }
}

/** anchor → 落地 URL。规则**镜像** `src/modules/present/lib/feed.ts:64` 的 `storyUrlOf`
 *  （= `terminalStockUrlOf(story) ?? /story/:id`，口径源 `src/modules/present/components/terminal/terminalData.ts:37-49`
 *  与 `src/modules/present/lib/exchange.ts:exchangeOf`）：个股且属核心市场 ⇒ 四栏终端规范路径；其余 ⇒ `/story/:id`。
 *  后缀集合用**服务端自己的单源** `isCoreMarketTicker`（`server/stock-topics.mjs:120`，旋钮
 *  `limits.coreMarkets` 默认 `ss,sz,ax,hk`——CLAUDE.md 明载它与前端 `exchangeOf` 同口径）
 *  ⇒ **不另立映射表**；未在四类内的后缀（美股/日股/其他）一律回落 `/story/:id`，与前端逐字同结果。 */
function feedAnchorUrl(anchor) {
  const t = anchor.kind === 'stock' ? anchor.tickers?.[0] : null
  if (t && isCoreMarketTicker(t)) {
    const sfx = marketSuffixOfTicker(t)
    const cat = sfx === 'hk' ? 'hk' : sfx === 'ax' ? 'ax' : (sfx === 'ss' || sfx === 'sz') ? 'cn' : null
    if (cat) return `/terminal/${cat}/stock/${t}`
  }
  return `/story/${anchor.storyId}`
}

/** feed 响应 ETag：**按响应体的内容哈希算**（不是时间、不是计数投影）。语义与 `stateEtag`
 *  的不变式一致（「同 ETag ⇒ 同内容」）：种子 = 序列化后的响应体本身 ⇒ 用不着"排除某字段"
 *  这种例外（`generatedAt` 与窗口都已被 60s 量化 ⇒ 同一分钟内两次请求体逐字节相同）。
 *  为什么这条对本口是**要件**而不是优化：前端 60s 轮询靠 304 才便宜，每次全量重传的
 *  实测代价 ≈ 5.85 GB/天/标签页 ⇒ **端点从第一天就要有 304**。 */
function feedEtag(body) {
  return `W/"feed-${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`
}

// 请求体读取与解析的**唯一入口**（所有路由都经此取 body）。
// 两处收口
//   ① 解析失败 = **客户端错误 400**，不再是 500（实测旧行为：`POST /api/feedback` 带 `{`
//      → `500 {"error":"Unexpected end of JSON input"}`——状态码错、且把解析器原文回显出去）。
//   ② **绝不回显解析器原文**（`Unexpected end of JSON input` / `JSON.parse` / `SyntaxError`
//      一律不出现在响应体里）——对外只有固定中文文案，原因见下。
// 内部仍记一条 warn（排障需要），但**只记事实**：method + 路径（已剥 query）+ 字节数。
// **不记 token、不记 body 原文**（规则 6；body 可能带 x-admin-token 类凭据或用户内容）。
//
// 写面遥测接线：在**请求体读取的唯一入口**记一次实际字节，不改任何处理语义。
//   · 只记 POST/PUT/PATCH（过滤在 write-telemetry.mjs 的 routeKeyOf 内），只记「路由路径
//     （已剥 query）+ 字节数 + 时刻」——不记 body/token；
//   · **413 也记**（overLimit=1）：遥测要回答的就是「离放行线多近」，拒收不能是盲区；
//   · 遥测异常一律吞掉（旁路绝不影响写路径）；读不到该字段的旧进程里本函数不存在，
//     由消费方（db-doctor.payload-write-actual）如实报 UNAVAILABLE，不假绿。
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

// Wire the structuring pipeline to index-local implementations. Must run before
// the server starts serving (and before cron). Keeps structuring.mjs free of an
// import cycle (it never imports index.mjs).
initStructuring({ llmJSON, enrichArticleImages, mergeTickersServer, tickerRuleCandidates })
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

    // ── /api/live：极轻存活探测 + 版本标识────────────────────────
    // 为什么单开：`src/modules/present/components/AppUpdateWatcher.tsx` **每客户端每 60s** 打一次
    // `GET /api/health`，而它**只读 `version.startedAt` 一个字段**（该文件 `:19-20`），
    // 却背上 30 KB 级全量健康面（cost/usage/tasks.recent 30 条/forecastObservability
    // 上百条长文本…）＋ 30 KB/次的 JSON 解析。依据：
    // 收益量化：
    // 传输量降约 300×；范围切分：`src/modules/present/store/newsStore.tsx` 那次**一次性**
    // `/api/health` 调用**不在本次范围**，不要顺手改；前端首屏不打重健康检查。
    //
    // ⚠ **零重活是本 handler 的契约，不是优化建议**：此处**不得**出现 `assembleState` /
    // `readStateFile` / `nodeDb()` 查询 / `dataHealthProbe` / 任何行情或 LLM 探测——
    // 全部取值都在进程内存里（一个模块级常量 + 一次 Date 格式化），无 I/O、无 DB、无网络。
    // 若将来有人要往这里"顺手加一个字段"，先问一句：那个字段值得让每个客户端每 60s 付一次
    // 它的取数成本吗？——要加就加**常量级**字段，或改打 /api/ready。
    //
    // ⚠ **同源约束（最容易犯的错，写死在此）**：`version.startedAt` **必须**与
    // `/api/health` 的同名字段取自**同一个变量**——即 `metering.mjs:89` 的模块级
    // `processStartedAt`（`const processStartedAt = Date.now()`，进程启动时刻，唯一真源；
    // `/api/health` 在 `:892` 读同一个绑定）。**绝不**换成「首个请求时刻」「DB 里的
    // 时间戳」「state 内容里的 startedAt」等第二个来源：前端 `AppUpdateWatcher` 的
    // 重启检测就是拿这个值做前后比较（`:24` `version !== initialVersionRef.current`），
    // 一旦两端口径不同源，探测要么永远不触发（恒等于旧值），要么每次都触发（假重启）。
    //
    // 限流：本轻量存活口仍**不限流**；`/api/health` 则由上方独立 120/分/IP 宽松桶保护。
    // 理由：本端点无 I/O、无 DB、无计算，是最廉价的端点；客户端从重型 health 换到 live 后，
    // 不应为只读 startedAt 再引入 429 风险。若日后确需限流，额度应 ≥ `LIMITS.rate.quotes`
    // （80/分）量级并单独成桶，绝不能复用紧桶。
    //
    // 缓存：**`Cache-Control: no-store`**，与"版本探测"语义绑定——中间层（Caddy/边缘/CDN）
    // 或浏览器一旦缓存住，重启后仍读到旧 `startedAt` ⇒ **探测恒不触发**（正是本端点唯一的
    // 用途失效）。前端 fetch 另带 `cache:'no-store'`，但那只管浏览器侧，管不住反代/边缘，
    // 故响应头显式声明。实测体积 ~90 B（目标 ≤200 B）。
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

    // ── /api/ready：就绪探测（重；**给探针/运维用，前端不打**）────────────────────────
    // /api/live 的分工（报告 「`/api/live` 与 `/api/ready` 分离」）：
    //   · /api/live  = **liveness**：进程还在吗（零 I/O）→ 决定"要不要重启"
    //   · /api/ready = **readiness**：进程现在能对外服务吗（读库）→ 决定"要不要接流量"
    // 两者语义不可互换：把 liveness 做成重检查会让"还活着但库卡住"的实例被反复重启；
    // 把 readiness 做成零 I/O 则永远返回 true（探针失去意义）。
    //
    // 本 handler 只做就绪判据**确实需要**的取数，全部**只读**：
    //   ① `persistenceInfo()`（复用 `ensureSqlite()` 的进程内缓存结果，不重复 exec）
    //      ——取 `storage` 枚举值判定"是否已 cutover 到 sqlite"（规范化读写是唯一路径）。
    //      ⚠ 只回 `storage` 枚举，**不回** `dbFile`/`sqliteBin`/`fallbackFile`：那些是
    // filesystem 文件名/路径，属 QA 第三方评测钉死的匿名不外吐项
    //      （`server/health.mjs` 的 `redactHealthForAnonymous` 正是把它们置 null）；本端点
    //      游客可读，**直接不构造**比"构造完再脱敏"更难写错。
    //   ② `dataHealthProbe()`（`server/index.mjs:408`）——单次 GROUP BY + 两个 COUNT，
    //      不组装全量 state（**绝不**在此调用 `assembleState()`：那是 12 MB 级操作，
    //      就绪探测不需要它，且会把探针变成第二个重健康检查——正是本次要拆掉的东西）。
    // 判据（写死，避免被读成"恒 true 的假绿"）：`storage==='sqlite'` 且探针读得到库
    //   ⇒ 200 `{ready:true}`；任一不成立 ⇒ **503 `{ready:false}`**（让探针按语义把实例
    //   摘出流量，而不是 200 假绿）。`checks` 里带上原始读数，供运维一眼看到是哪一项不成立。
    //
    // 消费者（本次同时接上，**防"零消费孤儿端点"**——本项目已有 `/api/records`、
    // `/api/ogimage` 实测零消费的先例，加一个没人打的端点就是再造一个孤儿）：
    // `deploy/run_production_checks.sh` 的 Public HTTP checks 段（存活判 /api/live、
    // 就绪判 /api/ready）。限流/缓存口径同 /api/live（不限流 + `no-store`）。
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
      if (!rateLimitOk(req, 'magic-request', { limit: LIMITS.rate.magic[0], windowMs: LIMITS.rate.magic[1] })) return send(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' })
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
          const site = (process.env.BLUE_LINE_SITE_URL ?? 'https://example.com').replace(/\/+$/, '')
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
      if (!rateLimitOk(req, 'magic-consume', { limit: LIMITS.rate.magic[0], windowMs: LIMITS.rate.magic[1] })) return send(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' })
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
      if (!rateLimitOk(req, 'digest-send', { limit: LIMITS.rate.digest[0], windowMs: LIMITS.rate.digest[1] })) return send(res, 429, { ok: false, error: '发送过于频繁，请稍后再试' })
      const hash = String(req.headers['x-bl-account'] ?? '').trim()
      if (!hash) return send(res, 401, { ok: false, error: '缺少账号头' })
      await readBody(req, { maxBytes: LIMITS.bodyBytes.digest })
      let row = null
      try {
        row = nodeDb().prepare(`SELECT email, prefs FROM accounts WHERE account_hash=?`).get(hash)
      } catch { /* accounts 未建 */ }
      const email = row?.email ? String(row.email) : ''
      if (!email) return send(res, 400, { ok: false, error: '请先在账号设置里填写邮箱' })
      if (!mailConfigured()) return send(res, 503, { ok: false, configured: false, error: '邮件通道未配置（需 RESEND_API_KEY + BLUE_LINE_MAIL_FROM）' })
      if (!cooldownOk('digest-account', hash, LIMITS.readGovernance.digestCooldownMs)) return send(res, 429, { ok: false, error: '发送过于频繁，请稍后再试' })
      const site = (process.env.BLUE_LINE_SITE_URL ?? 'https://example.com').replace(/\/+$/, '')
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

    // ── /api/feed：跨 story + 时间窗的事件流（.5-a，**迁移第一交付物**）──────
    // 设计全部落在 ****
    // （参数表 :146-155 / 响应形状 :157-178 / 与 feed.ts 的对接 :183-197 / 游标选型 :222-232），
    // 硬约束出处 ****。
    // 语义 = `/today` 的「近 48h、跨全站、上限 200 条」更新流（`src/modules/present/lib/feed.ts:41/43/194`）——
    // **今天由 v1 `/api/state` 满足**（列表把每个 story 的 events 一起发下来、前端内存里筛），
    // 而 v2 **没有**跨 story 的事件查询口（穷举证据见表第 2 行：`searchParams.get()` 全部
    // 17 次取值里零 `since`/`window`/`from`/`until`）⇒ 本口是「列表去 events」与「删 v1」的双重硬前置。
    //
    // ★★ 落址（**不要再选型**）：实现**已批 ** 的 `GET /api/feed`
    // **不是** `/api/v2/events`
    
    //    **`/api/feed` 是本仓唯一一处刻意不落 `/api/v2/*` 的端点**：它是**组合视图（cross-resource
    //    view）**、不是 v2 资源族（meta/stories/events/forecasts/search/markets/terminal/stream）里
    //    某个既有资源的第二实现。**后人若发现它没落在 v2 下，那是有意的；不得因此新建
    //    `/api/v2/events`（那就是两个端点并存 = 真正的"同一语义两套实现"）。** 若日后产品要求
    //    统一命名 ⇒ 正确动作 = **把唯一实现重命名进 v2**，绝不是新增第二个。
    //    ⚠ 因此本路由**有意不进** `handleV2`（`server/v2-api.mjs`）——它在本文件的 if-else 串里，
    //    与 `/api/state` 同级；`ROUTE_METHODS` 里它也必须有一条（漏登记 ⇒ 不受 method 守卫覆盖
    //    ⇒ 任意动词放行，`scripts/check-route-methods.mjs` 会判红）。
    //
    // ★ 三条易错点（逐条点名，实施时照做）：
    //   ① **未来日期必须排除**：窗口 = `[until- window, until]` **双闭**，且缺省 `until` = 请求时刻
    //      （60s 向下取整，见 `FEED_TIME_QUANTUM_MS` 注释）。48h 窗内实测另有 **56 个未来日期**
    //      预告事件（日历注入），`feed.ts:200` 的守卫明确排除它们——**这是最容易做错的一条**。
    //   ② **游标 = keyset，不是 limit/offset**：窗口在滑动 + cron 每 30 分钟往时间倒序的头部插行
    // ⇒ offset 必漏行/重复行（三条理由）。实现与排序键逐项对应，见 `feedWindowPage`。
    //   ③ **`isEvidence` 与日分段刻意不放服务端**：前者客户端用 `/api/v2/stories` 已下发的
    //      `forecast` 现算（服务端再算一遍 = 同一语义两套实现）；后者是浏览器本地时区口径。
    //
    // ★ ETag/304（本仓 v2 全端点此前缺此项）：**按响应体内容哈希**
    //   算（`feedEtag`），带 `If-None-Match` 命中即 **304 + 零字节体**。这是**本端点从第一天就有**的
    //   能力，**不是**"以后补"——前端 60s 轮询全靠它才便宜。
    //
    // ★★ （.5-c）本口 **additive** 加两项查询能力（**同一个端点，不是第二个端点**
    // ——落址见与本段开头，尤其**不得**新建 `/api/v2/events`）
    //   ① `window` 白名单追加 **`7d` / `30d`**（射程：`/map` 换源后点密度被窗口吃掉 99%）；
    //   ② `located=1` 投影过滤（只回带有效坐标的事件；`0`/缺省 = 不过滤 ⇒ **默认行为逐字不变**）。
    //   两项都不改响应形状、不改 ETag 语义（哈希仍取即将下发的那份体）：
    //   `located` 不进响应体 ⇒ 不传它时**响应体逐字节相同**（机检：同参 sha256 对照）；
    //   传它时内容本就不同 ⇒ ETag 自然不同，304 语义不受影响。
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
      const payload = {
        window: { since: p.since, until: p.until },
        total: page.total, // 窗口内去重行数（一次 COUNT，**不承诺翻页期间稳定**）
        limit: p.limit,
        nextCursor: page.nextCursor, // null = 到底
        generatedAt: p.generatedAt,
        items: page.items.map((it) => ({
          event: it.event,
          // macro：item 级 tags（= 事件标签并集）随行下发，供 /news 宏观垂直筛选
          // （政策/矿产/地缘/能源/贸易）。full 模式该字段不出现（响应形状零变化）。
          ...(it.tags ? { tags: it.tags } : {}),
          // anchors：url/category 是展示字段（storyId/title/kind/tickers/urgency 来自读口）
          anchors: it.anchors.map((a) => ({
            ...a,
            category: categoryOfStory({ id: a.storyId, tickers: a.tickers }),
            url: feedAnchorUrl(a),
          })),
          breaking: it.breaking, // 任一 anchor.urgency >= 4（行级「突发」徽章，feed.ts:204/209同口径）
        })),
      }
      // ETag 的种子 = **与即将下发的体逐字节相同**的序列化结果（同一对象、同一 JSON.stringify
      // 语义）。下面 sendJsonMaybeGzip 会再序列化一次（40 KB 级，可忽略）——刻意不为了省这一次
      // 而让"哈希的体"与"下发的体"变成两处推导（那正是「同 ETag ⇒ 同内容」最容易被破坏的地方）。
      const etag = feedEtag(JSON.stringify(payload))
      const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' }
      // 304：命中即零字节体（要求 `size_download=0`）。比较口径与 /api/state 逐字相同
      // （严格字符串相等），不引入弱比较——发送端与接收端都是本仓的 ETag 字面量。
      if (req.headers['if-none-match'] === etag) {
        return sendStatus(res, 304, { ...headers, Vary: 'Accept-Encoding' })
      }
      // HEAD 无需特判：method 守卫已把 HEAD 归一成 GET（并打上 HEAD_REQUEST 标记），
      // Node 对 HEAD 请求会丢弃 `res.write/end` 的载荷 ⇒ **头（含 ETag）与 GET 逐字相同**、
      // 体为空。⚠ 与 /api/state 的 HEAD 快路径（不序列化、不压缩）**有意不同**：那条快路径
      // 是为了免掉 12 MB 的 stringify，而本口一页 ≈ 40 KB，取"头必须与 GET 相同"这个更强的
      // 保证更要紧（RFC 9110，那次HEAD→405回归的教训见规则13）。
      return sendJsonMaybeGzip(res, req, 200, payload, headers)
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
      if (!rateLimitOk(req, 'admin-check', { limit: LIMITS.rate.adminCheck[0], windowMs: LIMITS.rate.adminCheck[1] })) return send(res, 429, { ok: false, error: 'Too many login attempts' })
      const body = await readBody(req)
      const token = String(body.token ?? '')
      return send(res, 200, { ok: Boolean(ADMIN_TOKEN && token === ADMIN_TOKEN), adminRequired: Boolean(ADMIN_TOKEN) })
    }

    if (pathname === '/api/analytics/event' && req.method === 'POST') {
      if (!rateLimitOk(req, 'analytics', { limit: LIMITS.rate.analytics[0], windowMs: LIMITS.rate.analytics[1] })) return send(res, 429, { ok: false, error: 'Too many analytics events' })
      const body = await readBody(req, { maxBytes: LIMITS.bodyBytes.analytics })
      const result = await recordAnalyticsEvent(req, body)
      return send(res, result.status ?? 200, result)
    }

    if (pathname === '/api/feedback' && req.method === 'POST') {
      if (!rateLimitOk(req, 'feedback', { limit: LIMITS.rate.feedback[0], windowMs: LIMITS.rate.feedback[1] })) return send(res, 429, { ok: false, error: 'Too many feedback submissions' })
      const body = await readBody(req, { maxBytes: LIMITS.bodyBytes.feedback })
      const result = await recordFeedback(req, body)
      return send(res, result.ok ? 200 : (result.status ?? 500), result)
    }

    // ── Watchlist（按本地账号凭证哈希隔离；凭证即账号，无需注册）─────────────
    if (pathname === '/api/watchlists' && req.method === 'GET') {
      const account = String(req.headers['x-bl-account'] ?? '')
      if (!/^[a-f0-9]{64}$/.test(account)) return send(res, 401, { error: '需要账号（x-bl-account）', code: 'ACCOUNT_REQUIRED' })
      const rows = nodeDb().prepare(`SELECT id, name, tickers FROM watchlists WHERE account=? ORDER BY position ASC`).all(account)
      return send(res, 200, { lists: rows.map((r) => ({ id: r.id, name: r.name, tickers: JSON.parse(r.tickers ?? '[]') })) })
    }
    if (pathname === '/api/watchlists' && req.method === 'PUT') {
      if (!rateLimitOk(req, 'watchlists', { limit: LIMITS.rate.watchlists[0], windowMs: LIMITS.rate.watchlists[1] })) return send(res, 429, { error: 'Too many watchlist writes' })
      const account = String(req.headers['x-bl-account'] ?? '')
      if (!/^[a-f0-9]{64}$/.test(account)) return send(res, 401, { error: '需要账号（x-bl-account）', code: 'ACCOUNT_REQUIRED' })
      const body = await readBody(req)
      const lists = (Array.isArray(body?.lists) ? body.lists : [])
        .filter((l) => l?.id && typeof l.name === 'string')
        .slice(0, 20)
        .map((l) => ({
          id: String(l.id).slice(0, 40),
          name: l.name.slice(0, 30),
          tickers: [...new Set((Array.isArray(l.tickers) ? l.tickers : []).map((t) => String(t).toUpperCase()).filter((t) => /^[A-Z0-9]+(?:\.[A-Z]{1,4})?$/.test(t)))].slice(0, 50),
        }))
      const db = nodeDb()
      const nowIso = new Date().toISOString()
      db.exec('BEGIN')
      try {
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
      if (!rateLimitOk(req, 'brief', { limit: LIMITS.rate.brief[0], windowMs: LIMITS.rate.brief[1] })) return send(res, 429, { error: 'Too many brief requests' })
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

    if (pathname === '/api/admin/restore' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      const body = await readBody(req)
      if (body?.confirm !== 'RESTORE') return send(res, 400, { error: 'restore confirm required' })
      const restored = normalizeState(body)
      if (!Array.isArray(body?.stories)) return send(res, 400, { error: 'backup stories must be an array' })
      if (!Array.isArray(body?.sources)) return send(res, 400, { error: 'backup sources must be an array' })
      // 恢复是整库覆盖：先进入维护模式让自动 cron 跳过，再等当前轮次跑完，
      // 否则 cron 拿着旧快照在末尾写回会把刚恢复的数据覆盖掉。
      setMaintenanceAny(true)
      clearPendingCronAny()
      if (cronBusyNow()) {
        await new Promise((resolve) => {
          const start = Date.now()
          const timer = setInterval(() => {
            if (!cronBusyNow() || Date.now() - start > 60_000) {
              clearInterval(timer)
              resolve()
            }
          }, 200)
        })
      }
      try {
        const next = {
          stories: restored.stories,
          sources: restored.sources,
          meta: {
            ...(restored.meta ?? {}),
            restoredAt: Date.now(),
            restoredBy: 'admin-json',
          },
        }
        persistStateWithBackfill(next)
      } finally {
        setMaintenanceAny(false)
        drainPendingCronAny()
      }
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
      setMaintenanceAny(true)
      clearPendingCronAny()
      if (cronBusyNow()) {
        await new Promise((resolve) => {
          const start = Date.now()
          const timer = setInterval(() => {
            if (!cronBusyNow() || Date.now() - start > 60_000) { clearInterval(timer); resolve() }
          }, 200)
        })
      }
      try {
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
      } finally {
        setMaintenanceAny(false)
        drainPendingCronAny()
      }
    }

    if (pathname === '/api/admin/run-cron' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      // 自动任务几乎常驻运行：不再 409，而是排队（当前轮结束后执行一次），重复点击合并。
      const r = requestManualCronAny('manual', { force: true })
      return send(res, 202, { accepted: true, ...r })
    }

    // /api/admin/backfill-stocks 已删除（运维面板 UI 入口删除；
    // 个股补齐改走「个股管理」tab 多股一键全流程，逐只走 /api/sweep + forecast + analysis）。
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
      if (!rateLimitOk(req, 'progress', { limit: LIMITS.rate.progress[0], windowMs: LIMITS.rate.progress[1] })) return send(res, 429, { error: 'Too many progress streams' })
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
      const timespan = body.timespan ?? (backfill ? '3m' : '7d')
      // 手动任务的可选覆盖：msMode 控制 mediastack（auto/off/force），llmCap=true 时受日预算门控
      const msMode = ['off', 'force'].includes(body.msMode) ? body.msMode : 'auto'
      // 个股实质事实口径：浏览器上传的 body.story 不带 kind，从服务端 state 反查 storyId
      // 打 stock 标记（sweepPrompt 据此注入 STOCK STORY RULES）；cron 路径 serverSweepStory
      // 自己带标记，不受影响。
      if (!body.story?.stock && typeof body.storyId === 'string' && body.storyId) {
        const stateSnap = readStateFileCached()
        const target = (stateSnap.stories ?? []).find((s) => s?.id === body.storyId)
        if (target) body.story = { ...(body.story ?? {}), stock: storyKindOf(target) === 'stock' }
      }
      // 保留最高 tier：手动 sweep 同样从 sources 注册表映射
      // 存量行 tier（浏览器上传的 body.existing 不带 sourceIds，映射空转无害）。
      const sweepStateSnap = readStateFileCached()
      const sweepSourceTiers = new Map(((sweepStateSnap?.sources) ?? []).map((s) => [s.id, s.tier]))
      // 商品专题页域身份（D 路多维指纹 C1b）：手动 sweep 同样注入
      if (typeof body.storyId === 'string' && body.storyId.startsWith('commodity-')) {
        body.commodityRef = body.storyId.slice('commodity-'.length)
      }
      if (body.llmCap === true) {
        const gate = await autoBudgetGate(backfill ? '手动补全' : '手动刷新')
        if (!gate.ok) return send(res, 429, { error: gate.reason, code: 'BUDGET_CAP' })
      }
      const pid = typeof body.progressId === 'string' && body.progressId ? body.progressId : null
      const progress = pid ? (p) => emitProgress(pid, p) : null
      const started = beginTask('sweep', body.storyId ?? body.query ?? body.story?.title ?? 'unknown', `${backfill ? '补全' : '刷新'}：${body.story?.title ?? body.query ?? '未命名专题'}`)
      if (!started.ok) return send(res, 409, { error: started.error, code: started.code, task: started.task })
      const storyLockKey = body.storyId ?? body.query ?? body.story?.title ?? 'unknown'
      // per-story 锁：cron 正在刷同一专题时，手动刷新直接 409（而不是并发重复刷、抢 LLM 配额）。
      if (sweepingStoryIds.has(storyLockKey)) {
        finishTask(started.task, 'skipped', '同一专题正在被后台任务刷新')
        return send(res, 409, { error: '该专题正在被后台任务刷新，请稍后再试', code: 'STORY_SWEEPING' })
      }
      // 长任务保活：手动 sweep 可能跑十几分钟、超过
      // LIMITS.taskQueue.leaseMs；心跳按时续租，免被 cron 的 reclaimStaleTasks 当
      // 「失联」回收（回收后同名任务可并发再起 = 双跑烧配额）。本行放在全部早退
      // 分支（409 STORY_SWEEPING 等）之后，不留悬空心跳。
      const stopLease = startTaskLease(started.task)
      const run = async () => {
        let taskStatus = 'done'
        let taskDetail = ''
        try {
          const r = await withSweepLock(storyLockKey, () => executeSweep(body, { backfill, timespan, msMode, progress, sourceTiers: sweepSourceTiers }))
          if (r?.skipped) { taskStatus = 'skipped'; taskDetail = 'per-story lock skipped'; return { skipped: true } }
          taskDetail = r.taskDetail
          // 手动 sweep 服务端落库（追加）：此前结果只回浏览器、由浏览器
          // POST /api/state 落库——服务器重启或 SSE 中断窗口内结果丢失（BGL.AX 实证：
          // 「done · 3 events from 13 articles」但 DB 零落库）。现在服务端同步应用+落库
          // （与 cron 的 serverSweepStory 同口径 applySweepResult），
          // 单 story 完成后立即 persist（无需每 10 只检查点——只处理一条）。浏览器随后
          // merge 回传的重复副本由 /api/state 合并路径的入站标题去重吸收（见该路由）。
          // JS 单线程：readStateFile→applySweepResult→persist 之间无 await，原子快照，
          // 与在飞的 cron 检查点不打架（checkpointCronState 的 savedAt/touched 合并兜底）。
          // 失败静默降级回浏览器路径（非致命——本修复是加固，不是唯一依赖）。
          try {
            const payload = r?.payload
            if (payload && typeof body.storyId === 'string' && body.storyId) {
              const fresh = readStateFile()
              const story = (fresh.stories ?? []).find((s) => s?.id === body.storyId)
              if (story) {
                const applied = applySweepResult(fresh, story, payload, { via: payload.via, articlesChecked: payload.articlesChecked ?? 0 })
                persistStateWithBackfill(fresh)
                console.log(`[sweep] manual sweep persisted server-side: "${story.title}" +${applied.added} events`)
              } else {
                console.log(`[sweep] story not found in server state (${body.storyId}); 依赖浏览器合并落库`)
              }
            }
          } catch (err) {
            console.log(`[sweep] server-side persist failed (non-fatal, browser path fallback): ${err?.message ?? err}`)
          }
          return r.payload
        } catch (err) {
          taskStatus = 'failed'
          taskDetail = String(err?.message ?? err)
          throw err
        } finally {
          try { stopLease() } catch { /* 停表失败不影响收尾 */ }
          finishTask(started.task, taskStatus, taskDetail)
        }
      }
      // Cloudflare 免费版 100 秒代理超时：带进度通道的请求立即 202 接受，
      // 扫描在后台执行，最终结果经 SSE（phase:'result'）推送给浏览器。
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

    // ── 专题后续动向预测（管理员触发，结果写入 state 持久化，访客可见）─────
    if (pathname === '/api/story/forecast' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
      const body = await readBody(req)
      const storyId = typeof body.storyId === 'string' ? body.storyId : ''
      if (isMacro() && storyId && isHiddenStoryId(storyId)) return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
      const state = readStateFile()
      const story = (state.stories ?? []).find((s) => s?.id === storyId)
      if (!story) return send(res, 404, { error: '专题不存在或 state 尚未同步' })
      if (body.llmCap === true) {
        const gate = await autoBudgetGate('生成预测')
        if (!gate.ok) return send(res, 429, { error: gate.reason, code: 'BUDGET_CAP' })
      }
      // force 开关：管理员显式传 force:true 才允许绕过门槛（突发事件场景）；默认守门槛。
      const force = body.force === true
      const started = beginTask('forecast', storyId, `预测：${story.title}`)
      if (!started.ok) return send(res, 409, { error: started.error, code: started.code, task: started.task })
      const stopLease = startTaskLease(started.task) // 治本 ②：长任务续租，防被误判失联回收
      let taskStatus = 'done'
      let taskDetail = ''
      try {
        const result = await forecastStoryEvents(story, { force, allStories: state.stories })
        if (result.skipped) {
          taskStatus = 'skipped'
          taskDetail = result.reason ?? 'below threshold'
          return send(res, 400, {
            error: result.reason,
            code: 'FORECAST_THRESHOLD',
            events: (story.events ?? []).length,
            minEvents: FORECAST_MIN_EVENTS,
            hint: '如需强行生成请传 force:true',
          })
        }
        setStoryForecast(story, result)
        // LLM 调用耗时数秒到数十秒，期间 state 可能被 cron 写回；重新读库，只更新本专题的 forecast，避免整库快照覆写
        const fresh = readStateFile()
        const freshStory = (fresh.stories ?? []).find((s) => s?.id === storyId)
        if (freshStory) {
          freshStory.forecast = story.forecast
          // GAP-2：全闸路径（forecast=NULL）的 24h 冷却标记同步透传——
          // setStoryForecast 把 forecastGatedAt 打在内存 story 上，这里只复制 .forecast
          // 会丢掉冷却标记，手动端点每次全闸后都可无限重烧 pro 模型。cron 冷启动读的
          // 就是 state 里的 forecastGatedAt（persistState 经 entities.forecast_at 持久化，
          // set/delete 语义与 setStoryForecast 同款）。
          if (story.forecastGatedAt) freshStory.forecastGatedAt = story.forecastGatedAt
          else delete freshStory.forecastGatedAt
          persistStateWithBackfill(fresh)
        } else {
          persistStateWithBackfill(state)
        }
        taskDetail = `${result.events.length} predictions`
        return send(res, 200, { forecast: story.forecast })
      } catch (err) {
        taskStatus = 'failed'
        taskDetail = String(err?.message ?? err)
        throw err
      } finally {
        try { stopLease() } catch { /* 停表失败不影响收尾 */ }
        finishTask(started.task, taskStatus, taskDetail)
      }
    }

    // ── 个股基本面分析（管理员触发，结果写入 state 持久化，访客可见）─────
    if (pathname === '/api/story/analysis' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
      const body = await readBody(req)
      const storyId = typeof body.storyId === 'string' ? body.storyId : ''
      if (isMacro() && storyId && isHiddenStoryId(storyId)) return send(res, 404, { error: 'disabled', code: 'DISABLED_IN_MACRO_MODE', mode: PRODUCT_MODE })
      const state = readStateFile()
      const story = (state.stories ?? []).find((s) => s?.id === storyId)
      if (!story) return send(res, 404, { error: '专题不存在或 state 尚未同步' })
      if (storyKindOf(story) !== 'stock') return send(res, 400, { error: '基本面分析仅适用于个股页' })
      if (body.llmCap === true) {
        const gate = await autoBudgetGate('基本面分析')
        if (!gate.ok) return send(res, 429, { error: gate.reason, code: 'BUDGET_CAP' })
      }
      const started = beginTask('analysis', storyId, `基本面分析：${story.title}`)
      if (!started.ok) return send(res, 409, { error: started.error, code: started.code, task: started.task })
      const stopLease = startTaskLease(started.task) // 治本 ②：长任务续租，防被误判失联回收
      let taskStatus = 'done'
      let taskDetail = ''
      try {
        const analysis = await analyzeStockEntity(story)
        // 与 forecast 端点同款竞态保护：只回写本专题的 analysis，不用旧快照整库覆写
        const fresh = readStateFile()
        const freshStory = (fresh.stories ?? []).find((s) => s?.id === storyId)
        if (freshStory) {
          freshStory.analysis = analysis
          persistStateWithBackfill(fresh)
        } else {
          story.analysis = analysis
          persistStateWithBackfill(state)
        }
        taskDetail = `${analysis.sections.length} sections`
        return send(res, 200, { analysis })
      } catch (err) {
        taskStatus = 'failed'
        taskDetail = String(err?.message ?? err)
        throw err
      } finally {
        try { stopLease() } catch { /* 停表失败不影响收尾 */ }
        finishTask(started.task, taskStatus, taskDetail)
      }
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

    // 单个专题/个股的完整事件时间线（读端点，游客可用；截断 state 的按需补全）
    // ★ 同口径化：**不存在的 story 由「200 + 空数组」改为 404**，与同级
    //   `/api/story/:id/detail` 用**同一个存在性判据**（storyDetailFull 非 null ⇔ /detail 会回 200）。
    //   起因：storyEventsFull 对不存在的 story **不抛异常、只返回空**（stock 分支 `: []`、topic 分支
    //   查不到行即空集），故下面这个 catch 对"不存在的 story"形同虚设 ⇒ 同一个不存在的 id，
    // `/events` 给 200+空、`/detail` 给 404，两个同级读口口径不一致（审计四条基线实测）。
    //   ⚠ **这是对外协议表面变更（规则 13：消费者集合 = 仓内 ∪ 仓外未知方）**——记明理由：
    //   判据按"协议应当如何"定，不按"仓内谁在用"定：**404 才是"资源不存在"的 RFC 期望语义**
    // （RFC 9110），且同类读口 `/api/story/:id/detail`、`/api/event/:id` 均已取 404。
    //   仓内消费者已实测（`src/modules/present/pages/StoryPage.tsx:1342`、`src/modules/present/components/terminal/EventsPane.tsx:275/322`
    //   三处 fetch 全是 `r.ok ? r.json() : null` + `events.length` 守卫 ⇒ 404 与空数组**行为同一**：
    //   不展开、不置已展开、不重试、无"加载失败"文案；与 `/detail` 的 404 处理同款）；
    //   **仓外未知方 grep 不到**，故按协议期望定，并在此记下本次变更的理由。
    //   **两种形态必须区分（不许一刀切成 404）**：story 存在但确实无事件 ⇒ **仍为 200 +
    //   `{eventTotal:0,events:[]}`**（合法形态）；故只在载荷为空时才做存在性判定 ⇒ 有事件的
    //   热路径零新增开销（不付 storyDetailFull 的组装成本）。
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
        return send(res, 200, payload)
      } catch {
        return send(res, 404, { error: 'story not found', code: 'STORY_NOT_FOUND' })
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
        return sendRecordsResponse(res, req, await recordsResponse(nodeDb()))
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
      const state = readStateFile()
      if (body.mode === 'merge') {
        // 追加：手动 sweep 已服务端落库（/api/sweep 内 applySweepResult
        // + 立即 persist）。浏览器随后按 SSE 载荷二次应用生成的 ai-* 事件与库内 srv-*
        // 事件 id 不同、标题相同——按 id 并集会双写重复事件。此处对入站事件做「vs 库内
        // 现有事件」的标题去重（findDupIn，与 sweep 去重同源同阈值），只跳过浏览器新 id
        // 的标题重复副本：库内已有 → 入站副本跳过；库内没有 → 照常入库。不做批内去重
        // （入站列表内两条相似标题的合法存量行都要保留 id 并集）。
        // 修复（双实锤）：去重对象必须排除与入站事件
        // 同 id 的库内旧版本——否则编辑事件（小改标题/改错字/仅改日期）会与它自己
        // 的旧版本相似命中、被当重复副本静默丢弃，编辑永远到不了 persistState（前端
        // 已记 persistedSigs 以为保存成功，刷新后编辑「消失」）。同 id = 同一事件的
        // 更新，不参与去重；去重只针对新 id 副本（语义保持）。
        // 边界（披露）：编辑后与「另一条不同 id」库内事件高度相似仍会被去重
        // （真实业务上罕见且合法，属可接受边界）。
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
        persistStateWithBackfill(merged)
        // 此处 state 来自 readStateFile()（新鲜组装、**不经过**组装缓存）⇒ **不传第三参**
        // 由 stateCacheHeaders 用同一个 stateContentHash 现算——与 GET 用的「缓存条目里的
        // 哈希」同函数、同投影口径，故同一内容必得同一 ETag（POST 返回的 ETag 与随后
        // GET /api/state 的 ETag 一致）。代价 = 一次全量 JSON + sha256（与本次 assemble + persist 同量级）。
        return send(res, 200, { ok: true, count: merged.stories.length, merged: true }, stateCacheHeaders(readStateFile()))
      }
      persistStateWithBackfill({ stories: body.stories, sources: body.sources ?? [], meta: state.meta ?? {} })
      // 同上——新鲜组装路径不传 contentHash，走兜底现算。
      return send(res, 200, { ok: true, count: body.stories.length }, stateCacheHeaders(readStateFile()))
    }

    // /api/discover 已删除（运维面板「通用采集/关键词定向/
    // 定向频道」UI 入口删除）。发现只由服务器 cron 的 serverDiscoverStories 执行
    // （每 30 分钟，受 LIMITS.cron.autoDiscover 与预算门控）；FOCUS_PROFILES /
    // keywordHeadlines / focusSearchHeadlines / globalHistoricalHeadlines 等检索 helper
    // 仍留在 retrieval.mjs（导出保留，供未来复用）。

    // ── Initialization: harvest hundreds of headlines, cluster into stories ──
    if (pathname === '/api/bootstrap' && req.method === 'POST') {
      if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
      if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
      const body = await readBody(req)
      const started = beginTask('bootstrap', 'global', '初始化全站专题')
      if (!started.ok) return send(res, 409, { error: started.error, code: started.code, task: started.task })
      const stopLease = startTaskLease(started.task) // 治本 ②：长任务续租，防被误判失联回收
      let taskStatus = 'done'
      let taskDetail = ''
      try {
      const headlines = await worldHeadlines()
      if (!headlines.length) {
        taskDetail = 'no headlines'
        return send(res, 200, { stories: [], note: 'No headlines retrieved.', headlinesChecked: 0 })
      }
      await enrichArticleImages(headlines, { max: 30 })
      const out = await llmJSON(BOOTSTRAP_SYS, bootstrapPrompt({ headlines, taxonomy: body.taxonomy ?? [] }))
      fillProposalStoryMedia(out?.stories, headlines)
      taskDetail = `${out?.stories?.length ?? 0} stories from ${headlines.length} headlines`
      return send(res, 200, { ...out, headlinesChecked: headlines.length })
      } catch (err) {
        taskStatus = 'failed'
        taskDetail = String(err?.message ?? err)
        throw err
      } finally {
        try { stopLease() } catch { /* 停表失败不影响收尾 */ }
        finishTask(started.task, taskStatus, taskDetail)
      }
    }

    // ── OG image lookup for hero visuals missing an image ───────────────────
    if (pathname === '/api/ogimage' && req.method === 'GET') {
      if (!rateLimitOk(req, 'ogimage', { limit: LIMITS.rate.ogimage[0], windowMs: LIMITS.rate.ogimage[1] })) return send(res, 429, { error: 'Too many image requests' })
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

    // ── Stock quotes (stooq) ────────────────────────────────────────────────
    if (pathname === '/api/spot' && req.method === 'GET') {
      // 货价（ccmn 长江有色 + 三大新源 Mysteel 焦煤/生意社铁矿/FRED 原油，
      // 日更）——独立于 /api/quotes（实时期货/股票）。成功落库 commodity_market；
      // 上游失败（fetchCcmnSpot 返回空）或抛错时回退最近一次落库；新源各自缓存/熔断，
      // 单源失败只缺席该项。
      // down（C4）：熔断/失败且无旧值可显示的品种不再静默缺席，改在
      // down 数组带 { ref, source, note } 占位——前端据此渲染「数据源暂时故障」，
      // 与「数据源未覆盖」（永久无源）区分，不再说谎「不是故障」。
      if (!rateLimitOk(req, 'quotes', { limit: LIMITS.rate.quotes[0], windowMs: LIMITS.rate.quotes[1] })) return send(res, 429, { spot: [], down: [], error: 'Too many spot requests' })
      const db = usingNormalized() ? nodeDb() : null
      const ccmnDown = () => CCMN_SPOT_REFS.map((ref) => ({ ref, source: '长江有色', note: '长江有色现货 · 日更' }))
      const splitDown = (extras) => {
        const ok = []
        const down = []
        for (const e of extras) (e?.error === 'source_down' ? down : ok).push(e?.error ? { ref: e.ref, source: e.source, note: e.note } : e)
        return { ok, down }
      }
      // 品种语义注记（A单）：能映射到 registry ref 的现货项附 spec（旁路元数据，
      // 不改变数值/单位；无 ref 映射的展示项如 1#钴/磷酸铁锂/氧化镝 不附）。前端次月接入。
      const withSpec = (it) => {
        const ref = it?.ref ?? commodityRefForCcmnItem(it)
        const spec = ref ? (commodityEntryFor(ref)?.spec ?? null) : null
        return spec ? { ...it, spec } : it
      }
      try {
        // 并发化：ccmn（长江有色，单次请求）与 extras
        // （Mysteel/生意社 9 品种/FRED 双序列/LBMA/Yahoo 期货）两组互不依赖、各自
        // 独立缓存与熔断，串行白等（冷启实测 ccmn 1545ms 完全排在 extras 之后）。
        // 改 Promise.all 并发；两组**各自的内部**节流不变（生意社组仍是有界并发，
        // 见 quotes.mjs mapWithLimit），此处只并行两个源组，不放宽任何上游并发。
        // 结果取值与失败语义逐字不变：extras 抛错仍按空数组兜底（`.catch(() => [])`）。
        const [items, extras] = await Promise.all([fetchCcmnSpot(), fetchCommoditySpotExtras().catch(() => [])])
        const { ok: extrasOk, down: extrasDown } = splitDown(extras)
        const spot = [...items, ...extrasOk].map(withSpec)
        let down = items.length ? extrasDown : [...ccmnDown(), ...extrasDown]
        if (items.length) {
          if (db) writeCommodityMarket(db, 'ccmn', 'spot', items)
          spotDownCache = { at: Date.now(), down }
          return send(res, 200, { spot, down })
        }
        const stale = db ? readCommodityMarket(db, 'ccmn', 'spot', null) : null
        if (stale) {
          // 有 DB 兜底旧值可显示：不标 down（价格照常展示，日期自带滞后信息）
          down = extrasDown
          spotDownCache = { at: Date.now(), down }
          return send(res, 200, { spot: [...stale, ...extrasOk].map(withSpec), down })
        }
        spotDownCache = { at: Date.now(), down }
        return send(res, 200, { spot: extrasOk.map(withSpec), down })
      } catch (err) {
        const stale = db ? readCommodityMarket(db, 'ccmn', 'spot', null) : null
        if (stale) return send(res, 200, { spot: stale.map(withSpec), down: [] })
        const down = ccmnDown()
        spotDownCache = { at: Date.now(), down }
        return send(res, 200, { spot: [], down, error: String(err?.message ?? err) })
      }
    }

    // ── 商品现货日频历史（spot-daily真源）──────────────
    // commodity_market kind='spot-daily' 是后端逐日累积的真源（mergeSpotDailyBars）；
    // 前端商品喇叭口此前用 sessionStorage 影子累积（对真实用户几乎永不可见）。
    // 本端点直读真源：?refs=SPOT-W,SPOT-AL → { daily: { 'SPOT-W': {bars:[...]}, ... } }
    // 第二序列：SPOT-OIL 的 Brent 现货存 kind='spot-daily-brent'，
    // 以 aux 字段并出（{bars, aux:{name,bars}}），供前端图表并列展示。
    // 档 2 扩展：AU/AG/PD 的 LBMA 美元口径存 kind='spot-daily-usd'，
    // 同 aux 机制并出（AUX_SPOT_SERIES 字典，ref → [kind, 展示名]，已迁 quotes.mjs）。
    // A 单②新增（均为旁路元数据，不改数值/单位）：每 ref 文档加 spec
    // （registry 品种语义注记），每根 bar 加 contextCandidates（该日 ±2 天相关事件，
    // 上限 3，零匹配不附字段）；?context=0 关闭候选（图表消费方省流量）。
    if (pathname === '/api/spot/daily' && req.method === 'GET') {
      if (!rateLimitOk(req, 'quotes', { limit: LIMITS.rate.quotes[0], windowMs: LIMITS.rate.quotes[1] })) return send(res, 429, { daily: {}, down: [], error: 'Too many spot requests' })
      const db = usingNormalized() ? nodeDb() : null
      if (!db) return send(res, 200, { daily: {}, down: [] })
      const refs = (url.searchParams.get('refs') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      if (!refs.length) return send(res, 200, { daily: {}, down: [] })
      // 变因对齐开关（A单）：默认附 contextCandidates（逐 bar ±2 天相关事件），
      // ?context=0 关闭（图表消费方省流量；spec 与 aux 不受影响）。
      const withContext = url.searchParams.get('context') !== '0'
      const daily = {}
      for (const ref of refs) {
        if (!ref.startsWith('SPOT-')) continue // 白名单：只允许商品 ref
        // 组装迁 quotes.mjs buildSpotDailyDoc（主序列 + aux 第二序列 + spec + 变因候选），
        // 单测 scripts/test-commodity-context.mjs 直调同一函数。
        // 主序列为空但第二序列有值（AU/AG/PD 的 ccmn 主序列尚未累积、LBMA 美元
        // 序列已回填）也要下发 aux——否则前端漏掉美元口径数值行（档2）
        const doc = buildSpotDailyDoc(db, ref, { withContext })
        if (doc) daily[ref] = doc
      }
      // down 状态（C4）：优先复用 /api/spot 刚写入的共享快照（10 分钟内）；
      // 超时则用上游各源 in-memory 缓存（30 分钟/24h）轻量探测一次——正常路径几乎
      // 全是缓存命中，不会新增上游请求量。
      let down = spotDownCache.at && Date.now() - spotDownCache.at < 10 * 60_000 ? spotDownCache.down : []
      if (!spotDownCache.at || Date.now() - spotDownCache.at >= 10 * 60_000) {
        try {
          down = []
          const ccmn = await fetchCcmnSpot()
          if (!ccmn.length) for (const ref of CCMN_SPOT_REFS) down.push({ ref, source: '长江有色', note: '长江有色现货 · 日更' })
          const extras = await fetchCommoditySpotExtras().catch(() => [])
          for (const e of extras) if (e?.error === 'source_down') down.push({ ref: e.ref, source: e.source, note: e.note })
          spotDownCache = { at: Date.now(), down }
        } catch {
          /* 探测自身失败：down 留空，DB 兜底数据照常下发 */
        }
      }
      return send(res, 200, { daily, down })
    }

    // ── 商品多源价格聚合（data-pipeline：多源同图后端）──────────────
    // 只读聚合 commodity_market 三槽位（旁路红线：绝不进 story 视图，防签名→回传循环）：
    //   1) spot-daily（中国现货日频：生意社/长江有色/Mysteel/FRED/LBMA，左轴）
    //   2) history-monthly（World Bank Pink Sheet 月频，$ 口径，右轴——月频与日频
    //      量纲不同（$/mt vs 元/吨），同图必须双 y 轴，任务口径：日频左轴、月频右轴）
    //   3) quote-daily（国内期货主力连续日频，预留槽位：郑商所动力煤 ZC 无行情——见
    // 数据源实测报告（新浪 nf_ZC0 空串/东财 ZC 全系 f2="-"（成交枯竭自
    //      2021-10 调控后 <100 手/日）/push2his 海外 IP 被 WAF 掐断）——FUTURES_DAILY_BY_REF
    //      保持空表，无假数据入图；未来接入真实源在此登记即可。
    // 月频窗口化：?months=（默认 24，6-60）——Pink 800 根全量下发会把日频线压成竖线
    // （日频源才 5-30 根），切片比前端裁合理（端点即真源契约）。
    // 第二序列（OIL brent / AU/AG/PD LBMA 美元）：仅当与主序列同货币口径时并入
    // 第 1 槽（AU/AG/PD 主=人民币 vs 辅=美元，混进同图双线会制造量纲混淆——保持
    // /api/spot/daily 的 aux 路径不动，本端点只并"同口径"双线，如 OIL 双美元）。
    if (pathname === '/api/commodity/prices' && req.method === 'GET') {
      if (!rateLimitOk(req, 'quotes', { limit: LIMITS.rate.quotes[0], windowMs: LIMITS.rate.quotes[1] })) return send(res, 429, { ref: null, series: [], error: 'Too many commodity price requests' })
      const db = usingNormalized() ? nodeDb() : null
      if (!db) return send(res, 200, { ref: null, series: [] })
      const ref = String(url.searchParams.get('ref') ?? '').trim().toUpperCase()
      if (!/^SPOT-[A-Z]+$/.test(ref)) return send(res, 200, { ref, series: [] })
      const months = Math.min(60, Math.max(6, Number(url.searchParams.get('months') ?? 24) || 24))
      const read = (symbol, kind) => {
        try {
          const row = db.prepare(`SELECT payload FROM commodity_market WHERE symbol = ? AND kind = ?`).get(symbol, kind)
          return row ? JSON.parse(row.payload) : null
        } catch { return null }
      }
      const series = []
      // 1) 中国现货日频（spot-daily 主序列）
      const sd = read(ref, 'spot-daily')
      const sdBars = (sd?.bars ?? []).filter((b) => b?.date && Number.isFinite(Number(b?.price)))
      if (sdBars.length) {
        series.push({
          key: 'spot',
          label: spotSourceNameFor(ref),
          freq: 'daily',
          // 单位以 registry spec 为真源（修冲突表）：GA/GE/IN 实为元/千克
          // （原回退「元/吨」错 1000 倍）；AU/AG/PD 主序列是 ccmn 人民币（元/克、元/千克），
          // COMMODITY_SPOT_SOURCES 的口径是 LBMA 美元第二序列（取它会与 bars 币种不符）。
          // spec 缺失（未登记品种）才回退 元/吨。
          unit: commodityEntryFor(ref)?.spec?.unit ?? '元/吨',
          axis: 'left',
          points: sdBars.map((b) => ({ date: b.date, value: Number(b.price) })),
        })
      }
      // 1b) 同货币口径第二序列（仅 OIL 两美元源现况；AU/AG/PD 主=RMB 辅=USD 不并——
      // 显式判定：主序列单位含「元」时跳过美元辅序列，防量纲混线）
      const auxDef = AUX_SPOT_SERIES[ref]
      if (auxDef && !/元/.test(series[0]?.unit ?? '元/吨')) {
        const ax = read(ref, auxDef[0])
        const axBars = (ax?.bars ?? []).filter((b) => b?.date && Number.isFinite(Number(b?.price)))
        if (axBars.length) {
          series.push({
            key: 'aux',
            label: auxDef[1],
            freq: 'daily',
            unit: AUX_UNIT[ref] ?? '美元/桶',
            axis: 'left',
            points: axBars.map((b) => ({ date: b.date, value: Number(b.price) })),
          })
        }
      }
      // 2) World Bank Pink Sheet 月频（history-monthly 主序列）
      const wb = read(ref, 'history-monthly')
      const wbName = COMMODITY_PRIMARY_SERIES[ref]
      const wbSeries = (wb?.series ?? []).find((s) => s.name === wbName) ?? (wb?.series ?? [])[0]
      const wbBars = (wbSeries?.bars ?? []).filter((b) => b?.date && Number.isFinite(Number(b?.value)))
      if (wbBars.length) {
        series.push({
          key: 'pink',
          label: 'Pink Sheet（月频）',
          freq: 'monthly',
          unit: normalizeMonthlyUnit(wbSeries?.unit),
          axis: 'right',
          points: wbBars.slice(-months).map((b) => ({ date: normBarDate(b.date), value: Number(b.value) })),
        })
      }
      // 3) 国内期货主力连续日频（预留槽位；无登记源则省略该槽）
      const futDef = FUTURES_DAILY_BY_REF[ref]
      if (futDef) {
        const fd = read(futDef.symbol, 'quote-daily')
        const bars = (fd?.bars ?? []).filter((b) => b?.date && Number.isFinite(Number(b?.price)))
        if (bars.length) {
          series.push({
            key: 'futures',
            label: futDef.label,
            freq: 'daily',
            unit: futDef.unit ?? '元/吨',
            axis: 'left',
            points: bars.map((b) => ({ date: b.date, value: Number(b.price) })),
          })
        }
      }
      return send(res, 200, { ref, months, series, asof: Date.now() })
    }

    if (pathname === '/api/quotes' && req.method === 'GET') {
      if (!rateLimitOk(req, 'quotes', { limit: LIMITS.rate.quotes[0], windowMs: LIMITS.rate.quotes[1] })) return send(res, 429, { quotes: [], error: 'Too many quote requests' })
      const symbols = (url.searchParams.get('symbols') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      const names = url.searchParams.get('names') !== '0'
      if (!symbols.length) return send(res, 200, { quotes: [] })
      const db = usingNormalized() ? nodeDb() : null
      try {
        const quotes = await fetchQuotes(symbols, { names })
        // 国内期货（nf_）：成功逐只落库；失败（price=null）回退最近一次落库兜底。
        // 个股/国际期货（Yahoo 符号）已有 stock_market 或不在本任务范围，不落 commodity_market。
        if (db) {
          for (const q of quotes) {
            if (!q?.symbol?.startsWith('nf_')) continue
            if (q.price != null) {
              writeCommodityMarket(db, q.symbol, 'quote', q)
            } else {
              const stale = readCommodityMarket(db, q.symbol, 'quote', null)
              if (stale) Object.assign(q, stale)
            }
          }
        }
        return send(res, 200, { quotes })
      } catch (err) {
        return send(res, 200, { quotes: [], error: String(err?.message ?? err) })
      }
    }

    // ── 宏观指数条──────────────────────────────────
    // 游客可读；60s 进程缓存（fetchIndexQuotes 内部，不写库）；与 /api/quotes
    // 共用限流桶（同一 Yahoo 上游、同一调用形态）。返回固定 8 指数（symbol/name/
    // price/changePct/currency/asof），前端终端顶栏常驻渲染。上游失败单只
    // price:null 不拖整批（与 fetchQuotes 同款降级），整源失败回空数组带 error。
    if (pathname === '/api/index/quotes' && req.method === 'GET') {
      if (!rateLimitOk(req, 'quotes', { limit: LIMITS.rate.quotes[0], windowMs: LIMITS.rate.quotes[1] })) return send(res, 429, { quotes: [], error: 'Too many quote requests' })
      try {
        const quotes = await fetchIndexQuotes()
        return send(res, 200, { quotes, asof: new Date().toISOString() })
      } catch (err) {
        return send(res, 200, { quotes: [], asof: new Date().toISOString(), error: String(err?.message ?? err) })
      }
    }

    // ── 宏观日历────────────────────────────────────
    // 游客可读；未来 N 天（?days=，1-30，默认 7）宏观日历事件：FOMC 利率决议（公开源
    // 24h 探测 + 种子表兜底）/ 美国 CPI 发布 / OPEC+ 会议（种子表）/ 交割日（每月
    // 第三个周五，代码计算）/ 矿商财报日（events 表 srv-cal 日历事实直读）。
    // 日历事实纪律：与 pred_type='calendar'、origin='calendar' 同口径——只展示，
    // 不参与预测命中率裁决。无 LLM 无写库，纯只读端点。
    if (pathname === '/api/macro/calendar' && req.method === 'GET') {
      if (!rateLimitOk(req, 'macro', { limit: LIMITS.rate.macro[0], windowMs: LIMITS.rate.macro[1] })) return send(res, 429, { events: [], error: 'Too many macro calendar requests' })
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
      if (!rateLimitOk(req, 'forecastHitHistory', { limit: LIMITS.rate.forecastHitHistory[0], windowMs: LIMITS.rate.forecastHitHistory[1] })) return send(res, 429, { error: 'Too many requests', code: 'RATE_LIMIT' })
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
      if (!rateLimitOk(req, 'sectors', { limit: LIMITS.rate.sectors[0], windowMs: LIMITS.rate.sectors[1] })) {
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
      if (!rateLimitOk(req, 'sectors', { limit: LIMITS.rate.sectors[0], windowMs: LIMITS.rate.sectors[1] })) {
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
      if (!rateLimitOk(req, 'regime', { limit: LIMITS.rate.regime[0], windowMs: LIMITS.rate.regime[1] })) {
        return send(res, 429, { rows: [], summary: '', meta: null, error: 'Too many requests' })
      }
      const db = usingNormalized() ? nodeDb() : null
      const payload = await getRegimePayloadCached(db, { ttlMs: LIMITS.regime.cacheTtlMs })
      if (!payload) return send(res, 503, { rows: [], summary: '', meta: null, error: 'regime unavailable' })
      return send(res, 200, payload)
    }
    if (pathname === '/api/stock/layer-signals' && req.method === 'GET') {
      if (!rateLimitOk(req, 'layerSignals', { limit: LIMITS.rate.layerSignals[0], windowMs: LIMITS.rate.layerSignals[1] })) return send(res, 429, { signals: [], mainTension: null, actionContext: null, error: 'Too many requests' })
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
      if (!rateLimitOk(req, 'stock-market', { limit: LIMITS.rate.stockMarket[0], windowMs: LIMITS.rate.stockMarket[1] })) return send(res, 429, { ticker: null, fundamentals: null, error: 'Too many requests' })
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
      if (!rateLimitOk(req, 'maSignals', { limit: LIMITS.rate.maSignals[0], windowMs: LIMITS.rate.maSignals[1] })) return send(res, 429, { ticker: null, error: 'Too many requests' })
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
        if (!rateLimitOk(req, 'maSignals', { limit: LIMITS.rate.maSignals[0], windowMs: LIMITS.rate.maSignals[1] })) return send(res, 429, { ticker: null, error: 'Too many requests' })
      } else {
        if (!adminOk(req)) return send(res, 401, { error: '需要管理员令牌（x-admin-token）', code: 'ADMIN_REQUIRED' })
        if (!API_KEY && !ARK_API_KEY) return send(res, 400, { error: 'No LLM key configured (DEEPSEEK_API_KEY or ARK_API_KEY)' })
        if (!rateLimitOk(req, 'motiveReview', { limit: LIMITS.rate.motiveReview[0], windowMs: LIMITS.rate.motiveReview[1] })) return send(res, 429, { error: 'Too many requests' })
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
      if (!rateLimitOk(req, 'project-profile', { limit: LIMITS.rate.projectProfile[0], windowMs: LIMITS.rate.projectProfile[1] })) return send(res, 429, { error: 'Too many requests' })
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
      if (!rateLimitOk(req, 'peer-table', { limit: LIMITS.rate.peerTable[0], windowMs: LIMITS.rate.peerTable[1] })) return send(res, 429, { error: 'Too many requests' })
      const ticker = String(url.searchParams.get('ticker') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(ticker)) return send(res, 400, { error: 'invalid ticker' })
      try {
        return send(res, 200, readPeerTable(nodeDb(), ticker))
      } catch (err) {
        return send(res, 200, { subject: { company_ref: ticker, asset_name: null }, rows: [], error: String(err?.message ?? err) })
      }
    }
    if (pathname === '/api/industry/supply-demand' && req.method === 'GET') {
      if (!rateLimitOk(req, 'supply-demand', { limit: LIMITS.rate.supplyDemand[0], windowMs: LIMITS.rate.supplyDemand[1] })) return send(res, 429, { error: 'Too many requests' })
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
      if (!rateLimitOk(req, 'portfolio', { limit: LIMITS.rate.portfolio[0], windowMs: LIMITS.rate.portfolio[1] })) return send(res, 429, { error: 'Too many requests' })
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

    // ── 个股行情快照/90日历史（EODHD 主源 + datapro 兜底，stock_market 缓存）───
    // 公开只读；依附实体（未知 ticker 直接拒）；缓存过期/缺失时懒查一次落库。
    // 懒写补新切 EODHD（1 call/只近 16 日 bars → 快照
    // + mergeBars 进历史），datapro 只作单票兜底；死票（失败清单冷却中）直接回退
    // 陈旧快照，不再每次浏览白烧配额（批量端点同款marketFailureBlocksFallback）。
    // 死票治理：永久失败（已退市/查无此票）给明确文案而非「冷却中」。
    const marketFailureErrorFor = (symbol) =>
      marketFailurePermanent(symbol) ? '已退市或查无此票（永久无数据）' : '已知失败冷却中'
    if (pathname === '/api/stock/snapshot' && req.method === 'GET') {
      if (!rateLimitOk(req, 'stock-market', { limit: LIMITS.rate.stockMarket[0], windowMs: LIMITS.rate.stockMarket[1] })) return send(res, 429, { error: 'Too many requests' })
      const symbol = String(url.searchParams.get('symbol') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(symbol)) return send(res, 400, { error: 'invalid symbol' })
      const stock = stockEntityFor(symbol)
      if (!stock) return send(res, 200, { snapshot: null, error: '未知个股' })
      const db = nodeDb()
      // 缓存命中且价格有效才用；0 价快照是历史脏值，视为未命中触发懒写覆盖（治本闸门同口径）
      const cached = readMarket(db, symbol, 'snapshot', STOCK_SNAPSHOT_TTL_MS)
      let snap = cached && cached.price != null && cached.price > 0 ? cached : null
      if (!snap && marketFailureBlocksFallback(symbol)) {
        // 兜底也被阻断（permanent / datapro 侧失败）：不进补新（单只重试必败白烧配额），
        // 回退陈旧快照兜底；冷却到期自动恢复尝试。EODHD 侧失败（上游无覆盖）不放行至此——
        // 它仍走下方补新（EODHD 跳过 → datapro 兜底）。
        const stale = readMarket(db, symbol, 'snapshot', null)
        if (stale && stale.price != null && stale.price > 0) snap = stale
        else return send(res, 200, { snapshot: null, error: marketFailureErrorFor(symbol) })
      }
      if (!snap) {
        const r = await fetchMarketSnapshot(db, stock, symbol)
        if (r.ok && r.snap) {
          snap = r.snap
        } else if (r.viaDatapro) {
          const fetched = await fetchMarketSnapshotDatapro(db, stock, symbol)
          if (fetched) snap = fetched
        }
        if (!snap) {
          // 补新失败：回退陈旧快照兜底（上游挂了价格也不消失）。
          // 快照自带 asof（最近交易日），前端据此标注「X 收盘，暂未刷新」。
          const stale = readMarket(db, symbol, 'snapshot', null)
          if (!stale || stale.price == null || stale.price <= 0) return send(res, 200, { snapshot: null, error: r?.error ?? '暂无行情数据' })
          snap = stale
        }
      }
      // Yahoo 摘要富集（52周高低/PE/PB/市值）：旁路 in-memory 缓存，不进 stock_market，
      // 也不写 story 视图——避免高频/摘要字段污染 datapro 快照缓存与前端 storySignature 回传。
      const sum = await fetchYahooSummary(symbol)
      // 行业真源：datapro（entities.metadata，快照期稳定）优先注入快照，Yahoo 兜底在 withYahooSummary 内收口
      const base = stock.industry != null ? { ...snap, industry: stock.industry } : snap
      let snapshot = withYahooSummary(base, sum)
      // Yahoo quoteSummary 对部分 ASX 小票不返回 marketCap（SVL.AX 实测 null），
      // 但 company_fundamentals.valuation.marketCap 有值。详情页主角行市值以基本面兜底，
      // 不因上游摘要缺失显示「—」；只在快照无值时补，不覆盖行情源字段。
      if (snapshot.marketCap == null) {
        try {
          const frow = readCompanyFundamentalsRow(db, symbol)
          const payload = typeof frow?.payload === 'string' ? JSON.parse(frow.payload) : frow?.payload
          const mc = payload?.valuation?.marketCap
          if (Number.isFinite(mc) && mc > 0) snapshot = { ...snapshot, marketCap: mc }
        } catch { /* 基本面缺失/坏 JSON：保持 — */ }
      }
      // 行业兜底持久化（八条之一「ASX行业兜底」）：datapro 行业缺失
      // （ASX 29 只全空）时把 Yahoo quoteSummary 的 GICS 行业写入 entities.metadata.industry。
      // 值不变不写；Yahoo 404（已退市/改名：CIV/ELVR/SW1/SYD）静默留空，下次浏览重试。
      if (snapshot.industry != null && !stock.industryFromDatapro && stock.industry !== snapshot.industry) {
        persistYahooIndustryFallback(db, symbol, snapshot.industry)
      }
      // 收盘标签治本：响应边界补 asof/marketState/isFinalClose
      // 盘后本地日线已有当日完成 bar 时以该 bar 覆盖 price/changePct（与 /api/stock/history
      // 同源）。纯读装饰，不写 stock_market、不进 story 视图——见 market-cache.mjs 注释。
      // GPT 案：收市但本地缺当日 bar → 请求驱动补一次日线（10 分钟/只冷却，
      // 失败/未出 → dailyPending:true 诚实标注），见 market-cache.mjs 该函数注释。
      return send(res, 200, { snapshot: await decorateSnapshotWithCloseBackfill(db, symbol, snapshot) })
    }
    // ── 个股行情批量快照（列表场景429治本）────────────
    // 一次请求拉整列（≤60 只）只占一个 stock-market 限流单位（与单点同 key 同窗口单次
    // check）；缓存命中直接回。未命中改走 EODHD 主源
    // 逐只补新（与单点同款 fetchMarketSnapshot，EODHD 内置 50ms 礼貌间隔），只有
    // EODHD 404/网络错误或未配置时汇入 datapro fetchSnapshots（3 只/批 1 call +
    // 日配额台账自控）。逐只语义与单点 /api/stock/snapshot 一致：补新失败回退陈旧
    // 快照兜底；未知/格式错误 ticker 在结果里给 null（附 errors 说明），不整体 4xx。
    // Yahoo 摘要富集与行业兜底持久化同单点口径（6 条车道防冷缓存请求风暴）。
    if (pathname === '/api/stock/snapshots' && req.method === 'GET') {
      if (!rateLimitOk(req, 'stock-market', { limit: LIMITS.rate.stockMarket[0], windowMs: LIMITS.rate.stockMarket[1] })) return send(res, 429, { error: 'Too many requests' })
      const raw = String(url.searchParams.get('tickers') ?? '')
      if (raw.length > 1200) return send(res, 400, { error: 'invalid ticker list' })
      const tickers = [...new Set(raw.split(',').map((t) => String(t).trim().toUpperCase()).filter(Boolean))]
      if (!tickers.length) return send(res, 400, { error: 'missing tickers' })
      if (tickers.length > 60) return send(res, 400, { error: `too many tickers (max 60, got ${tickers.length})` })
      const invalid = tickers.find((t) => !SITE_TICKER_RE.test(t))
      if (invalid) return send(res, 400, { error: `invalid ticker: ${invalid}` })
      const { signal } = responseAbortSignal(res)
      const db = nodeDb()
      const stocks = new Map() // ticker -> 实体（stockEntityFor 结果；null = 未知/格式错误）
      const snapshots = {}
      const errors = {}
      const misses = [] // 缓存未命中（或 0 价脏值）的票：EODHD 主源逐只补新
      const dataproMisses = [] // EODHD 404/无数据/未配置的票：汇入一次 datapro 批量兜底
      for (const t of tickers) {
        if (!SITE_TICKER_RE.test(t)) { snapshots[t] = null; errors[t] = '格式错误'; stocks.set(t, null); continue }
        const stock = stockEntityFor(t)
        stocks.set(t, stock)
        if (!stock) { snapshots[t] = null; errors[t] = '未知个股'; continue }
        // 缓存命中且价格有效才用；0 价快照是历史脏值，视为未命中触发懒写覆盖（单点同口径）
        const cached = readMarket(db, t, 'snapshot', STOCK_SNAPSHOT_TTL_MS)
        if (cached && cached.price != null && cached.price > 0) snapshots[t] = cached
        else if (marketFailureBlocksFallback(t)) {
          // 兜底也被阻断的票（market-sync-failures.json：permanent / datapro 侧 4003 无代码/
          // 无数据等，7 天冷却）不进任何补新——单只重试 ~4s 且必败，会把整列拖到客户端
          // 超时；与 cron 日刷同一跳过口径（冷却到期自动恢复尝试）。回退陈旧快照兜底仍生效。
          // EODHD 侧失败（上游无覆盖）不放行至此：落入下方 misses → EODHD 跳过 → datapro 兜底。
          const stale = readMarket(db, t, 'snapshot', null)
          if (stale && stale.price != null && stale.price > 0) snapshots[t] = stale
          else { snapshots[t] = null; errors[t] = marketFailureErrorFor(t) }
        }
        else misses.push(stock)
      }
      if (misses.length) {
        // EODHD 主源逐只补新（fetchMarketSnapshot 内部已做冷却/配置检查 + 快照与
        // 历史一并落库）；404/无数据/网络错误/未配置 → dataproMisses 批量兜底。
        for (const s of misses) {
          if (signal.aborted) return
          const r = await joinMarketSnapshotFlight(s.ticker, signal, (upstreamSignal) => fetchMarketSnapshot(db, s, s.ticker, { signal: upstreamSignal }))
          if (signal.aborted) return
          if (r.ok && r.snap) {
            snapshots[s.ticker] = r.snap
          } else if (r.viaDatapro) {
            dataproMisses.push(s)
          } else {
            const stale = readMarket(db, s.ticker, 'snapshot', null)
            if (stale && stale.price != null && stale.price > 0) snapshots[s.ticker] = stale
            else { snapshots[s.ticker] = null; errors[s.ticker] = r.error ?? '暂无行情数据' }
          }
        }
      }
      if (dataproMisses.length && !signal.aborted) {
        const got = await fetchSnapshots(dataproMisses, { concurrency: 2, purpose: 'active', signal })
        if (signal.aborted) return
        for (const s of dataproMisses) {
          if (signal.aborted) return
          const fetched = got.get(s.ticker)
          if (fetched && !fetched.error && fetched.price != null && fetched.price > 0) {
            writeMarket(db, s.ticker, 'snapshot', fetched)
            snapshots[s.ticker] = fetched
          } else {
            // 补新失败：回退陈旧快照兜底（datapro 挂了价格也不消失，单点同口径）
            const stale = readMarket(db, s.ticker, 'snapshot', null)
            if (stale && stale.price != null && stale.price > 0) snapshots[s.ticker] = stale
            else { snapshots[s.ticker] = null; errors[s.ticker] = fetched?.error ?? '暂无行情数据' }
          }
        }
      }
      // 行业注入（本地 entities.metadata，零外部调用）+ 收盘语义装饰（纯读 +
      // 盘后最多补一次当日日线）。**Yahoo 摘要富集（52周/PE/PB/市值）默认不在本列表
      // 端点做**（性能治本）：实测 20 只「库内快照热 / Yahoo 冷」批请求
      // 3.90s → 紧接第二次 0.035s（111×），60 只批 ≈5s（每只 2 个 Yahoo 调用 × 6 车道）；
      // 终端页冷首屏一次发 3 批（180 只）→ 首屏被拖到 12~30s，且同步段阻塞事件循环
      // （并发重批时 5ms 的 logo 请求要等 3.19s）。而本端点唯一消费方
      // src/modules/present/lib/stockCloseStore.ts 只取 price/changePct/asof/realtime/isFinalClose/
      // dailyPending——Yahoo 字段全部丢弃；详情面板 OverviewPane/ProjectProfileCard 走
      // 单点 /api/stock/snapshot（单点仍做全套富集 + 行业兜底持久化，口径不变）。
      // 库内快照本就不含 pe/marketCap（实测 586/586 为空），故移除不影响预测 prompt 取数
      // （scripts/backfill-stock-forecasts.mjs 读的是库，不是本响应）。
      // 需要富集的调用方显式带 ?enrich=1（上限 LIMITS.quotes.batchEnrichMax，默认 0=关）。
      const enrichMax = url.searchParams.get('enrich') === '1'
        ? Math.max(0, Number(LIMITS.quotes.batchEnrichMax) || 0)
        : 0
      if (enrichMax) {
        for (const t of tickers.slice(0, enrichMax)) {
          if (signal.aborted) return
          const snap = snapshots[t]
          if (!snap) continue
          const stock = stocks.get(t)
          const sum = await fetchYahooSummary(t, { signal })
          if (signal.aborted) return
          const base = stock?.industry != null ? { ...snap, industry: stock.industry } : snap
          snapshots[t] = withYahooSummary(base, sum)
          if (snapshots[t].industry != null && !stock?.industryFromDatapro && stock?.industry !== snapshots[t].industry) {
            persistYahooIndustryFallback(db, t, snapshots[t].industry)
          }
        }
      } else {
        // 关富集时行业仍按单点口径从本地实体注入（零网络，行为与旧实现一致）
        for (const t of tickers) {
          const snap = snapshots[t]
          if (!snap) continue
          const industry = stocks.get(t)?.industry
          if (industry != null && snap.industry !== industry) snapshots[t] = { ...snap, industry }
        }
      }
      let next = 0
      await Promise.all(Array.from({ length: Math.min(6, tickers.length) }, async () => {
        while (!signal.aborted && next < tickers.length) {
          const t = tickers[next++]
          if (!snapshots[t]) continue
          // 收盘标签治本：批量与单点同口径补语义字段/盘后覆盖
          // GPT 案：收市缺当日 bar → 请求驱动补一次日线（同单点，10 分钟/只冷却）
          snapshots[t] = await decorateSnapshotWithCloseBackfill(db, t, snapshots[t], new Date(), { signal })
        }
      }))
      if (signal.aborted) return
      return send(res, 200, { snapshots, errors })
    }
    if (pathname === '/api/stock/history' && req.method === 'GET') {
      if (!rateLimitOk(req, 'stock-market', { limit: LIMITS.rate.stockMarket[0], windowMs: LIMITS.rate.stockMarket[1] })) return send(res, 429, { error: 'Too many requests' })
      const symbol = String(url.searchParams.get('symbol') ?? '').trim().toUpperCase()
      if (!SITE_TICKER_RE.test(symbol)) return send(res, 400, { error: 'invalid symbol' })
      const stock = stockEntityFor(symbol)
      if (!stock) return send(res, 200, { history: null, error: '未知个股' })
      const db = nodeDb()
      const cached = readMarket(db, symbol, 'history', STOCK_HISTORY_TTL_MS)
      if (cached) return send(res, 200, { history: cached })
      const existing = readMarket(db, symbol, 'history', null)?.bars
      // 兜底也被阻断的票（六链trace，收窄）：补段与
      // 冷启动都不进补新（单只重试必败白烧配额，与批量端点同口径）；存量兜底仍生效。
      // EODHD 侧失败（上游无覆盖）不放行至此：下方 fetchMarketHistory 内部跳过 EODHD、
      // 走 datapro 单票兜底（这正是 2475.HK 走通的那条路）。
      if (marketFailureBlocksFallback(symbol)) {
        if (existing?.length) return send(res, 200, { history: { bars: existing } })
        return send(res, 200, { history: null, error: marketFailureErrorFor(symbol) })
      }
      if (existing?.length) {
        // 有存量但过期：只补最近一段合并（1 次 call），深挖交给 cron/回填脚本。
        // EODHD 主源 fetchEodBars（from=最后一根 bar 日期）；404/网络错误 → datapro
        // fetchRecentBars 单票兜底（fetchMarketHistory 内部收口）。
        // 合并写走 mergeStockHistoryBars 的 SQLite 写事务（事务内重读最新 bars）
        // await 期间 cron/并发请求合入的新 bar 不会被陈旧 existing 覆盖丢。
        const from = String(existing.at(-1)?.date ?? '').slice(0, 10)
        const d = await fetchMarketHistory(db, symbol, from ? { from } : {})
        if (d.ok && d.bars?.length) {
          const merged = mergeStockHistoryBars(db, symbol, d.bars)
          return send(res, 200, { history: { bars: merged } })
        }
        return send(res, 200, { history: { bars: existing } }) // 补新失败先用存量
      }
      // 冷启动：EODHD 1 call 全历史；merge 后按 90 日窗口截断（mergeStockHistoryBars
      // 内部 slice(-cap)——加长序列守卫见 access.mjs：存量/入参已是长序列（>260 根，
      // 5 年历史升格后）时保长不截，正常浅历史仍按窗口截断）。
      // EODHD 404/网络错误 → datapro fetchBarsDeep 45 天兜底（与迁移前深挖同口径）。
      // 同样走事务合并（冷启动期间 cron 可能已为该票写入首段历史）。
      const eod = await fetchMarketHistory(db, symbol, {})
      if (eod.ok && eod.bars?.length) {
        const merged = mergeStockHistoryBars(db, symbol, eod.bars)
        return send(res, 200, { history: { bars: merged } })
      }
      let d = null
      try { d = (await fetchBarsDeep([stock], 45, { purpose: 'active' })).get(symbol) } catch (err) {
        noteMarketFailure(symbol, String(err?.message ?? err))
      }
      if (d?.bars?.length) {
        clearMarketFailure(symbol)
        const merged = mergeStockHistoryBars(db, symbol, d.bars)
        return send(res, 200, { history: { bars: merged } })
      }
      return send(res, 200, { history: null, error: d?.error ?? eod?.error ?? '暂无历史行情' })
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
      if (!rateLimitOk(req, 'logo', { limit: LIMITS.rate.logo[0], windowMs: LIMITS.rate.logo[1] })) return send(res, 429, { error: 'Too many requests' })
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
      return send(res, err.statusCode, { error: msg, code: err.code ?? 'REQUEST_ERROR' })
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
  } else {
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
