// Blue Line — 全部可调旋钮集中文件（配额 / 限流 / 并发 / 缓存 TTL / cron 批次）。
//
// 想改哪个，直接改这里的默认值并重新部署即可（server/ 会随 upload.sh 上传）。
// 每个值仍可用同名环境变量覆盖（.env / systemd EnvironmentFile 优先于本文件），
// 所以线上临时调参可以不改代码：在服务器 .env 里加一行同名变量 + 重启。
//
// 密钥（DEEPSEEK_API_KEY 等）不在这里——永远只放 server/.env（不上传、不进 git）。

import { loadEnv } from './env.mjs'
import { ENTITY_STARTED_AT_CLAMP } from '../modules/process/util.mjs'
import { MACRO_REDLINE_TERMS } from './mode.mjs'

// 收敛：.env 加载单一实现在 env.mjs。本文件可能早于 index.mjs 主体的 loadEnv
// 被 import 求值，自己先加载一遍（已有环境变量不覆盖，systemd 注入的值始终优先）。
loadEnv()

const num = (name, dflt) => {
  const v = process.env[name]
  if (v === undefined || v === '') return dflt
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}
const on = (name, dflt) => (process.env[name] === undefined ? dflt : process.env[name] !== '0')

export const LIMITS = {
  // ── 服务 ──────────────────────────────────────────────────────────────
  port: num('BLUE_LINE_PORT', 8787),                    // 监听端口
  // 用户批准的应急缓冲：16MB → 20MB。仅缓解 413 风险，payload 写面估算仍 ~15.98MB 且继续增长； 才是根治。BLUE_LINE_MAX_BODY_BYTES 仍可覆盖。
  maxBodyBytes: num('BLUE_LINE_MAX_BODY_BYTES', 20 * 1024 * 1024), // POST 请求体上限（全量 merge 曾撞 2MB 旧默认）
  externalFetch: {
    ogImageBytes: Math.max(1024, num('BLUE_LINE_OG_HTML_MAX_BYTES', 1024 * 1024)),
    articleBytes: Math.max(1024, num('BLUE_LINE_ARTICLE_HTML_MAX_BYTES', 1024 * 1024)),
    googlePageBytes: Math.max(1024, num('BLUE_LINE_GOOGLE_PAGE_MAX_BYTES', 512 * 1024)),
    googleRpcBytes: Math.max(1024, num('BLUE_LINE_GOOGLE_RPC_MAX_BYTES', 512 * 1024)),
  },
  bodyBytes: {
    analytics: Math.max(256, num('BLUE_LINE_ANALYTICS_BODY_BYTES', 2048)),
    feedback: Math.max(256, num('BLUE_LINE_FEEDBACK_BODY_BYTES', 8192)),
    magic: Math.max(256, num('BLUE_LINE_MAGIC_BODY_BYTES', 4096)),
    digest: Math.max(256, num('BLUE_LINE_DIGEST_BODY_BYTES', 4096)),
    account: Math.max(1024, num('BLUE_LINE_ACCOUNT_BODY_BYTES', 32 * 1024)),
  },
  readGovernance: {
    recordsTtlMs: Math.max(100, num('BLUE_LINE_RECORDS_CACHE_TTL_MS', 5000)),
    cooldownMax: Math.max(128, num('BLUE_LINE_COOLDOWN_MAX', 4096)),
    magicCooldownMs: Math.max(1000, num('BLUE_LINE_MAGIC_COOLDOWN_MS', 60_000)),
    digestCooldownMs: Math.max(1000, num('BLUE_LINE_DIGEST_COOLDOWN_MS', 60_000)),
  },
  state: {
    // /api/state 每个 story 携带的最大事件数（取最近 N 条；完整时间线走 /api/story/:id/events）。
    // 压测实证：83k 事件全量 = 54.5 MB state，前端渲染卡死；截断后按需拉取。
    // 默认 40 → 30，
    // 收紧读边界裁剪；完整时间线仍经 /api/story/:id/events 按需展开，写路径（persistState/merge/
    // cron）永远全量、不受影响。同名环境变量 BLUE_LINE_STATE_MAX_STORY_EVENTS 仍可覆盖。
    // ⚠ 同日实测（必须如实记，勿误读为已止血）：
    // ① .5-b起 `access.mjs` 的 `DETACH_LIST_EVENTS = true` ⇒ 列表**完全
    //      不下发 events**，本旋钮当前**不再生效**，只在回滚到「最近 N 条」旧形态时才被消费；
    //   ② `scripts/db-doctor.mjs` 的 payload-size 是**写侧全量 merge 估算**
    //      （events 字节 × 复制系数），与本读边界旋钮**无关**——改动本值不会让该检查转 PASS；
    //   ③ 本机实测 GET /api/state = 1,699,844 B raw / 522,975 B gzip，热请求 26–45 ms
    
    // 保留 30 作为回滚形态的默认上限；本值不参与任何写路径/持久化口径。
    maxStoryEvents: Math.max(10, num('BLUE_LINE_STATE_MAX_STORY_EVENTS', 30)),
    // ── 按需段双下发窗口───────────────────────────────
    // 方案 D 表 :262
    // 与风险段 :280「移除字段不是 additive，需前端同批上线——建议保留一个 window 的双下发」。
    // 缺省下发形态（两个取值，别写别的）：
    //   'full' = 四段照旧下发（当前缺省，旧前端零影响——**本次红线：缺省必须是它**）；
    //            **record**），由 `GET /api/story/:id/detail`（单 story）与
    // `GET /api/records`（站级批量，record新增）按需取。
    // record 的迁出 = 「按原四段执行」：上一步只算
    //            gzip 边际（26,556 B）而**漏算 raw 425,811 B**（见 changelog 同条目实测）。
    // 请求级显式覆盖优先于本旋钮：`GET /api/state?detail=full|omit`（非法值 400，不静默退回）。
    // ⚠ 何时可以把缺省翻成 'omit'（三条全满足，且属契约变更 → 走架构部，不许工程部自翻）：
    // ① 前端同批已上线并改读 /api/story/:id/detail（src/ 侧改完 + 协议过）；
    //   ② 线上观测满一个 window（≥7 天）无三段落缺失/命中率异常告警；
    // ③ 确认回滚窗口关闭（本次只开双下发窗口，不预设翻面日期）。
    defaultDetail: (process.env.BLUE_LINE_STATE_DETAIL_DEFAULT ?? 'full'),
    // ── 组装缓存 TTL 兜底 ──────────────
    // assembleStateCached 的重建条件有**三条**（全在 access.mjs，以那里为准）：
    //   ① invalidateStateCache()（本进程自己的写路径，既有机制不变）
    //   ② `PRAGMA data_version` ≠ 建缓存时记录的值（跨进程/跨连接写 → 免费检测）
    // ③ 本 TTL 兜底（防语义之外的漏网：库文件被整体替换，连接基线不可信等）
    // 缺省 10s ∈ 裁决给定的 5–15s 区间（取中值）。代价实测（真库形态副本
    // 12.7MB body / 587 stories、下发投影 10.19 MiB）：单次重建 = assembleState **401.8 ms**
    // + stateContentHash **70.8 ms** = **472.6 ms**；且重建是**惰性**的——只在有请求进来时
    // 比较 TTL（access.mjs 全文件零 setInterval/setTimeout）⇒ 空闲**不耗 CPU**，稳态最坏
    // ≈ 一个核的 4.7%（每 10s 至多一次），换来「新鲜度上限确定」。
    // 下调 = 更实时但 CPU 更贵；上调 = 更省但「无 data_version 信号」的漏网更久。
    assemblyTtlMs: Math.max(1000, num('BLUE_LINE_STATE_ASSEMBLY_TTL_MS', 10_000)),
  },
  // ── 板块层 / 市场环境（宏观内容补强）─────────────────────────
  // 板块载荷要逐票解析 ~590 份日线 JSON（实测 ~290ms）→ 必须缓存，不能每请求现算；
  // 板块读数是日频量，5 分钟足够新。市场环境（regime）聚合多源（EODHD 利率/汇率/指数 +
  // Yahoo 回落 + 商品现货旁路表），读数是日频量，TTL 取 5 分钟（见下）。
  sectors: {
    cacheTtlMs: Math.max(1000, num('SECTORS_CACHE_TTL_MS', 5 * 60_000)),
  },
  regime: {
    // 60s → 5 分钟：底稿是**日频**宏观/商品读数，60s 只会把 Yahoo 打到 429
    // （实测：ticker 条 60s 轮询 + 本面板 + 指数日线共用一个源）。5 分钟足够新且显著降载。
    cacheTtlMs: Math.max(1000, num('REGIME_CACHE_TTL_MS', 5 * 60_000)),
    // 序列增改入口 = regime.mjs 常量表（REGIME_SERIES / REGIME_UST / REGIME_COMMODITIES），
    // 不在本文件配 env——此处曾有 ratesSymbols/fxSymbols/commodityRefs/riskSymbols 四组
    // env 序列配置，无人消费（collectRegime 只认常量表），已删。
  },
  mediastack: {
    // 复订（按量计费0.008 USD/call，均衡档）：realtime/backfill
    // 默认打开；headlines/focus/imageBackfill 保持关闭（发现/头条未复订，不开）。
    // 免费链（GDELT + Google/Bing News RSS）仍作超软帽兜底；管理员手动任务
    // msMode='force' 不受开关限制。历史（退订期默认全关）见 git 记录。
    dailySoftCap: num('MEDIASTACK_DAILY_CAP', NaN) || num('MEDIASTACK_DAILY_SOFT_CAP', 300), // 软日配额：均衡档日均 ≈287 的软帽（300/日 ≈ 月 9,000 calls ≈ $72），超限自动退回免费 RSS 链
    perCallUsd: num('MEDIASTACK_PER_CALL_USD', 0.008), // 量计费单价（0.008 USD/call，复订期）：MEDIASTACK_MONTHLY_USD<=0 时 metering 用它计 costCny；未来恢复月费档显式设 MEDIASTACK_MONTHLY_USD 即切回摊销
    realtimeEnabled: on('MEDIASTACK_REALTIME_ENABLED', true),   // 例行刷新用 mediastack（复订开）
    backfillEnabled: on('MEDIASTACK_BACKFILL_ENABLED', true),  // 回填用 mediastack（费配额，复订开）
    headlinesEnabled: on('MEDIASTACK_HEADLINES_ENABLED', false), // 发现/头条用 mediastack（已退订，默认关）
    focusEnabled: on('MEDIASTACK_FOCUS_ENABLED', false),        // 聚焦发现用 mediastack
    imageBackfillEnabled: on('MEDIASTACK_IMAGE_BACKFILL_ENABLED', false), // 补图用 mediastack
    headlinesCacheMs: num('MEDIASTACK_HEADLINES_CACHE_MS', 6 * 60 * 60_000), // 头条缓存 6h
    requestCacheMs: num('MEDIASTACK_REQUEST_CACHE_MS', 30 * 60_000),         // 请求级缓存 30min
  },

  // ── LLM（DeepSeek 主 + Doubao 兜底）───────────────────────────────────
  llm: {
    // 提速：DeepSeek 账号实测上限 flash 2500 / pro 500，按 80% 定并发闸
    // （flash 2000 / pro 400）。此前 150 的口径已废除——回填类任务被并发闸卡成小时级。
    // 两闸独立：flash 与 pro 各自信号量，预测（pro）不会挤占回填（flash）的并发额度。
    // 429 由 llm.mjs 指数退避消化。clamp 上限：flash 2500 / pro 500。
    deepseekMaxConcurrency: Math.max(1, Math.min(2500, num('DEEPSEEK_MAX_CONCURRENCY', 2000))),
    deepseekProMaxConcurrency: Math.max(1, Math.min(500, num('DEEPSEEK_PRO_MAX_CONCURRENCY', 400))),
    // 50：火山方舟 500 RPM（官方口径）÷ 60s × 实测平均耗时 3.97s × 0.3 安全系数 ≈ 10 → 取整 10 → clamp 下限 50。
    // 实测（v1/messages顺序单发，模拟站内尺寸分布）：small 3.45s / medium 3.09s / large 5.38s。
    // 0.3 = LLM_PARALLEL=1 轮询让 Ark 吃 ~50% 全站流量 + DeepSeek 故障浪涌余量；clamp 上限 500 与 DeepSeek 同款。
    doubaoMaxConcurrency: Math.max(1, Math.min(500, num('DOUBAO_MAX_CONCURRENCY', 50))),
    // 默认 false（DeepSeek 优先、失败才兜底）：成本不对称——Doubao 单次 ~11 倍贵（¥0.167 vs ¥0.014），
    // 轮询分摊让它吃一半流量却烧九成钱（观察期实测 ~48% 调用 / ~92% 成本）。LLM_PARALLEL=1 可切回竞速分摊。
    parallel: on('LLM_PARALLEL', false),
    // 自动任务日预算（cron 触发的一切 LLM 调用）：超任一即跳过并记录
    autoDailyCallCap: num('BLUE_LINE_AUTO_DAILY_LLM_CALL_CAP', 2000), // 1200→2000：长尾回填 74 只×17 次≈1258 恰卡 1200，提至 2000 让「2 小时清积压」在预算内可行
    autoDailyVariableCnyCap: num('BLUE_LINE_AUTO_DAILY_VARIABLE_CNY_CAP', 200), // ¥80→¥200：积压清空约需 ¥90-130（flash 为主），¥200 留预测/复盘余量。原 ¥1000 为 08-15 建库阶段授权值
    autoMinRunwayDays: num('BLUE_LINE_AUTO_MIN_RUNWAY_DAYS', 3), // 余额跑道低于 N 天停自动任务
    // ── 预测核心升级──
    // 预测是全站信任支柱（公开复盘账本），单独走 DeepSeek pro 模型 + 大思考预算；
    // 其余调用点（sweep/discover/复盘/晨报/基本面/实体名）保持 flash 控成本。
    // model override 只作用于 DeepSeek 侧，Doubao 兜底维持现状（可用性降级可接受）。
    // max_tokens 实测上限 393216（API 报错区间 [1,393216]），思考 token 计入
    // completion_tokens（max_tokens = 思考 + 答案总预算）。重试序列为 [值, 值×2]（封顶 393216）。
    // total 5.3-8.0k、全部 finish=stop 一次成功）；重试轮自动为 64000。
    predictionModel: process.env.DEEPSEEK_PREDICTION_MODEL ?? 'deepseek-v4-pro',
    // ★ 「pro 档」的**模型名**判据（配合llm.mjs的并发闸选择）：
    //   llm.mjs 按「本次调用的有效 model === deepseekProModel」决定走 pro 闸（400 槽）
    //   还是 flash 闸（2000 槽）。之所以用「模型名」而不是「是不是预测调用」：
    //   本仓 DEEPSEEK_MODEL 与 DEEPSEEK_PREDICTION_MODEL **当前同值**
    
    //   · 同值时：两者都命中 flash 池 ⇒ 容量**共享**（符合"打的是同一个上游模型"的事实）；
    //   · 若日后把 predictionModel 换成真 pro：预测自动独占 400 槽、回填留在 2000 槽，
    // 「预测走 pro 不挤占回填」的原意**无需改代码**即可恢复。
    //   ⚠ 改本键或改 predictionModel 时要一起想：两值相等 = 共池，不等 = 分池。
    //   ⚠ 另见 llm.mjs 同处注释记载的两个坑：原实现引用 cfg() 里不存在的键（谓词恒 false、
    //     pro 闸成死代码）；补键后若仍按调用方选池，则同值时会切出两个各 400 槽的池、
    //     2000 槽的 flash 池无人使用，等于凭空把可用并发砍到 400。
    deepseekProModel: process.env.DEEPSEEK_PRO_MODEL ?? 'deepseek-v4-pro',
    predictionMaxTokens: Math.min(393216, Math.max(8000, num('DEEPSEEK_PREDICTION_MAX_TOKENS', 32000))),
    // max = 预测思考档位开满：思考更长、质量优先，token 预算见 predictionMaxTokens；
    predictionReasoningEffort: ['low', 'high', 'max'].includes(process.env.DEEPSEEK_PREDICTION_REASONING_EFFORT)
      ? process.env.DEEPSEEK_PREDICTION_REASONING_EFFORT : 'max',
    // ── 分时定价调度（DeepSeek 北京时间 9-12 / 14-18 为高峰 2 倍价，其余 17 小时空闲半价）──
    // 高峰全停（含 sweep）：产品决策——时效性拼不过媒体，晚 1-2 小时无碍，宁可低谷批量消化
    // 也不烧 2 倍价。高峰 tick 只做不耗 LLM 的每日维护（doctor-lite/备份/行情预刷/证据补链/
    // 涨跌复盘）；sweep/长尾个股回填/预测/复盘/基本面/发现/实体名/晨报压缩/bootstrap 一律
    // 等低谷（低谷 17h ≈ 1020 tick，每 tick 40 sweep ≈ 2800 次/天，积压一晚清空无压力）。
    // 手动后台操作（force：run-cron/backfill-all/批量预测等）不受影响。
    peakHoursDefer: on('DEFER_LLM_PEAK_HOURS', true),
    peakHoursBj: [[9, 12], [14, 18]],                   // 北京时间高峰窗口 [起, 止) 小时（判定在 index.mjs isDeepseekPeakHours）
    // 单次 fetch 超时（含响应体读取）：上游挂起曾两度让 cron tick 永久阻塞。
    // 300000 = 5min：预测 max 档实测最长 98.9s，5 分钟覆盖思考 + 退避重试余量；
    // 超时按 transient 走指数退避重试（外部 abort 仍直接上抛，两者在 llm.mjs 区分）。
    fetchTimeoutMs: Math.max(30_000, num('LLM_FETCH_TIMEOUT_MS', 300_000)),
  },

  // ── 检索层 ────────────────────────────────────────────────────────────
  retrieval: {
    // 单次对外 fetch 超时：上游挂起会永久阻塞 cron tick。
    // 30000 = 30s：新闻检索源正常 <3s（GDELT 限速页 ~8s），30s 上限足够；比 LLM 的 5min
    // 短得多——检索失败有免费兜底源，不值得久等。超时走现有失败路径（gnews 熔断 / 上层 catch）。
    fetchTimeoutMs: Math.max(5_000, num('RETRIEVAL_FETCH_TIMEOUT_MS', 30_000)),
    // Google News RSS 熔断冷却：基础档 30min。连续失败按指数退避走
    // gnewsCooldownStepsMs（30m→1h→2h→4h→8h 封顶，成功一次归零）。
    gnewsCooldownMs: Math.max(60_000, num('GNEWS_COOLDOWN_MS', 30 * 60_000)),
    gnewsCooldownStepsMs: (() => {
      const base = Math.max(60_000, num('GNEWS_COOLDOWN_MS', 30 * 60_000))
      const max = Math.max(base, num('GNEWS_MAX_COOLDOWN_MS', 8 * 3600_000)) // 封顶 8h
      const steps = []
      let s = base
      while (s <= max && steps.length < 6) { steps.push(s); s *= 2 }
      return steps
    })(),
    gnewsMinIntervalMs: Math.max(1000, num('GNEWS_MIN_INTERVAL_MS', 3000)), // Google 请求最小间隔（另加 0-2s 抖动：回填多窗口削峰）
    bingCooldownMs: Math.max(60_000, num('BING_COOLDOWN_MS', 30 * 60_000)), // Bing News RSS 熔断冷却（与 Google 对称，防白打循环）
    focusHistoryDays: Math.min(1825, Math.max(30, num('FOCUS_HISTORY_DAYS', 730))),   // 历史发现回溯窗口
    focusHistoryQueryLimit: Math.min(4, Math.max(1, num('FOCUS_HISTORY_QUERY_LIMIT', 2))),
    backfillLayerConcurrency: Math.max(1, Math.min(50, num('BACKFILL_LAYER_CONCURRENCY', 16))), // 回填分块并发
    // 商品历史回填（scripts/backfill-commodity-history.mjs）：GDELT DOC 免费档日请求
    // 全域共享 ~250/天，留余量；实测每请求 ≥5s 限速、突发即封
    gdeltDocDailyCap: Math.max(1, num('GDELT_DOC_DAILY_CAP', 150)),
    gdeltDocMinIntervalMs: Math.min(300_000, Math.max(6000, num('GDELT_DOC_MIN_INTERVAL_MS', 6000))),
    waybackCdxRps: Math.min(5, Math.max(1, num('WAYBACK_CDX_RPS', 1))), // Wayback CDX 礼貌限速
    // ── 中文免费源（benchmark实测接入：东财搜索/公告 + 新浪搜索）──
    // 大陆站点反爬风险（benchmark）：请求级缓存 30min（同 mediastack 模式）
    // + 进程内日软配额 + 翻页礼貌间隔。配额按实际网络请求计（缓存命中不计数）。
    // ⚠ 生产 IP 可达性未验证（benchmark 本机通过，香港 ECS→大陆 CDN 需上线后探针）。
    eastmoney: {
      dailySoftCap: num('EASTMONEY_DAILY_CAP', 300),              // 东财搜索+公告共享日软配额
      requestCacheMs: num('EASTMONEY_REQUEST_CACHE_MS', 30 * 60_000),
      searchMaxPages: Math.max(1, num('EASTMONEY_SEARCH_MAX_PAGES', 3)), // 30 天窗口 ≈ 3 页 × 50（benchmark）
      annMaxPages: Math.max(1, num('EASTMONEY_ANN_MAX_PAGES', 5)),
    },
    sina: {
      dailySoftCap: num('SINA_SEARCH_DAILY_CAP', 200),
      requestCacheMs: num('SINA_REQUEST_CACHE_MS', 30 * 60_000),
      searchMaxPages: Math.max(1, num('SINA_SEARCH_MAX_PAGES', 2)),
    },
    // 地域/产业带检索词：**默认关**。关时 retrieval 的
    // regionQueriesFor() 恒返回 [] ⇒ 检索路径与改动前完全一致（不放宽默认路径）。
    // 置 1（env `REGION_QUERIES_ENABLED=1`）后，商品专题 sweep 的 cnZhNewsForSweep 会按
    // taxonomy 的 COMMODITY_REGIONS 追加各产地的东财搜索（每词 1 次请求，试点 5 品种、
    // 13 个产地节点 × 3 词）。启用前先确认东财日软配额（eastmoney.dailySoftCap）扛得住。
    regionQueriesEnabled: on('REGION_QUERIES_ENABLED', false),
  },

  // ── 公告原文级管理层表态抽取（上线）────────────────
  // server/announcement-statements.mjs + worker.mjs 每日轮转：按 ticker 拉最近 N 天
  // 交易所公告（A股=东财全文+巨潮标题级、港股=东财H全文+披露易标题级、澳股=ASX 标题级），
  // 标题关键词本地过滤后 LLM 抽取表态落 management_statements（source_type='announcement'）。
  // 请求与 LLM 调用各自日软配额（进程内计数，worker 重启归零——软配额可接受）；
  // 轮转进度持久化 server/announcement-sync.json（checked 表，同 dividend-sync 模式）。
  // 成本口径：1 只票 = 1 次 LLM 调用（flash 为主）+ ≤maxWithText 次正文分页请求。
  announcements: {
    windowDays: Math.max(3, Math.min(60, num('ANNOUNCEMENT_WINDOW_DAYS', 14))),   // 每票公告列表窗口
    dailyLlmCap: Math.max(1, num('ANNOUNCEMENT_DAILY_CAP', 30)),                  // LLM 抽取日配额（1 只票 1 次）
    fetchDailyCap: Math.max(1, num('ANNOUNCEMENT_FETCH_DAILY_CAP', 200)),         // 正文分页请求日配额（东财列表走 retrieval 既有 EM_DAILY_CAP）
    syncBatch: Math.max(1, num('ANNOUNCEMENT_SYNC_BATCH', 30)),                   // 每轮同步最多几只票（对齐 dailyLlmCap，让每日一轮吃满预算；调大 dailyLlmCap 时同步调大）
    maxCandidates: Math.max(1, num('ANNOUNCEMENT_MAX_CANDIDATES', 12)),           // 每票喂 LLM 的候选公告上限
    maxWithText: Math.max(0, num('ANNOUNCEMENT_MAX_WITH_TEXT', 6)),               // 每票拉正文的公告数上限（0=全标题级）
    contentMaxPages: Math.max(1, num('ANNOUNCEMENT_CONTENT_MAX_PAGES', 4)),       // 单公告正文分页封顶
    contentMaxChars: Math.max(500, num('ANNOUNCEMENT_CONTENT_MAX_CHARS', 2500)),  // 单公告正文截断（喂 LLM 的节选）
    tickerRefreshMs: Math.max(6 * 3600_000, num('ANNOUNCEMENT_TICKER_REFRESH_MS', 24 * 3600_000)), // 每票刷新间隔（≤ 间隔内不重跑）
  },

  // ── 项目参数抽取（深度研究数据底座）────────────────────────
  // data-pipeline scripts/extract-project-params.mjs 用：按 ticker 轮转交易所公告
  // （复用 announcement-statements.mjs 候选轮转，零新检索面），LLM schema 抽取
  // 项目参数落 project_asset_params（字段级引用台账）+ license_events。自动轮转受
  // autoBudgetGate 门控（手动触发恒不受门控——现有手动任务纪律）；LLM 用量并入
  // 既有日计数/花费台账（/api/health 可观察）。
  // 自动轮转（尾项，授权）：
  //   cronEnabled=true（默认开）：cron 低峰批每日一批（pipeline.mjs runServerCron，
  //   高峰全停提前早退段内——LLM 活 2 倍价时段不烧）；宇宙 = project_assets 去重
  // company_ref（实测11只，15个项目行），按「最久未查」切片
  //   cronBatch 只/轮、每票 cronRefreshMs 一次，进度持久化
  //   server/param-extract-sync.json（checked 表，同 dividend-sync 模式）。
  //   旋钮 0=关（PARAM_EXTRACT_CRON_ENABLED=0）即仅保留手动 --yes 路径。
  paramExtract: {
    // ⚠ 口径勘误（只改注释不改默认值）：本旋钮的历史语义
    // 曾被误读为「单票单次调用池帽」而**不是**跨进程日配额——该读法已废。实况：
    // 本值就是 metering 的跨进程日账本（paramExtract.callsToday，按 METER_TIMEZONE
    // 翻日）上的日帽，callsToday >= 本值即拦；**两条路径都复核**：--cron 走
    // scripts/extract-project-params.mjs 的 autoGateFor()，手动 --yes 走同脚本
    // :576-585 的启动前置复核（不过即报错 exit 3，零 LLM 零写库）+ :501 / :529 的
    // 循环内复核；三处共用唯一判据 paramExtractCapBlocked()，脚本内零另写阈值。
    // （旧结论句「跨进程日帽只在 --cron 路径复核，手动 --yes 恒不复核 → /api/health
    // callsToday 可以大于本值（正常记账，非闸漏）」系收口前语义，已废。
    //   现状：callsToday 被本值拦住，若仍见 callsToday > 本值，按并发竞态/闸漏查，
    //   不得再当「正常记账」放过。）
    dailyLlmCap: Math.max(0, num('PARAM_EXTRACT_DAILY_CAP', 10)),                  // 跨进程日账本日帽（参数+license 同池）；--cron 与手动 --yes 都复核，见上
    maxDocsPerTicker: Math.max(1, num('PARAM_EXTRACT_MAX_DOCS_PER_TICKER', 8)),    // 每 ticker 每轮喂 LLM 的候选文档上限
    // ── 自动轮转（尾项）──
    cronEnabled: on('PARAM_EXTRACT_CRON_ENABLED', true),                      // 自动轮转总开关（默认开：低峰批每日一批，≤dailyLlmCap，手动 --yes 不受影响）
    cronBatch: Math.max(1, num('PARAM_EXTRACT_CRON_BATCH', 8)),               // 每轮 ticker 数（11 只宇宙约 2 轮清一遍；日帽 10 兜底 LLM 量）
    cronRefreshMs: Math.max(3600_000, num('PARAM_EXTRACT_CRON_REFRESH_MS', 24 * 3600_000)), // 每票轮转间隔（默认 24h 一次）
  },

  // ── 并购动机综述（成本门）──
  // 手动按票生成（POST /api/stock/motive- ?ticker=&force=1），adminOk 门控，
  // 恒不受日预算门控（手动任务既有纪律）；结果缓存于 company_factors.payload.aiMotiveReview
  // （promptVersion 未变 + 非 force → 零新增调用回读）。试跑总量 5-10 票是实验选择约束
  // （形态矩阵，人工选样），代码不做总量硬帽；此处只给 per-request 预算。
  maMotive: {
    promptVersion: 'ma-motive-v4', // v4：（四项中三项）—— 缺口枚举新增 window-limited（maHistory status=ok 但近 90 天窗口=源边界非缺失，转述=输入 note 原文+「（近 90 天窗口）」后缀）+ note/caveat 逐字转述纪律（不篡改不归纳、跨票一致）+ C3 AC-1 超时口径 90s→360s（本段无timeoutMs定义：生成超时仍走llm.fetchTimeoutMs 300s/每次，是端到端校验口径）；缓存键 bump 防回读 v3 旧文本
    maxOutputTokens: Math.max(256, num('MA_MOTIVE_MAX_OUTPUT_TOKENS', 1200)), // 单票输出 ≤1.2k token（超限压缩重试）
    // maxTextChars：超时防御上限，非内容预算（内容预算=prompt 400-700 字）；收紧需同步 test-ma-motive-review.mjs 超长用例
    maxTextChars: Math.max(400, num('MA_MOTIVE_MAX_TEXT_CHARS', 2600)),       // 综述正文+依据链字符上限（中文 ≈字级）
    retryMax: Math.max(0, num('MA_MOTIVE_RETRY_MAX', 1)),                     // 超限/契约违规后的压缩重试次数（每票 1-2 次调用）
  },

  // ── 杂项 fetch 超时（余额 / webhook / 地理编码 / 行情）──
  // 与 llm/retrieval 超时同目标：上游挂起会永久阻塞调用方（cron tick、/api/health、
  // /api/quotes）。按链路特性各自取值：
  //   - meteringFetchTimeoutMs 30s：DeepSeek 余额查询在 cron 预算门控与 health 链路，
  //     正常 <1s、结果缓 10 分钟，30s 上限足够；
  //   - alertFetchTimeoutMs 10s：告警 webhook 不能卡住调用方（业务失败也走飞书 HTTP 200，
  //     正常 <1s）；
  //   - geocodeFetchTimeoutMs 10s：Nominatim 单次地理编码查询，失败/超时保留 LLM 坐标兜底；
  //   - quotesFetchTimeoutMs 15s：行情链路有 30s 缓存 + 免费源多级兜底（新浪→东财、
  //     Yahoo 失败降级 price:null），不值得久等。
  misc: {
    meteringFetchTimeoutMs: Math.max(1_500, num('METERING_FETCH_TIMEOUT_MS', 3_000)),
    alertFetchTimeoutMs: Math.max(5_000, num('ALERT_FETCH_TIMEOUT_MS', 10_000)),
    geocodeFetchTimeoutMs: Math.max(5_000, num('GEOCODE_FETCH_TIMEOUT_MS', 10_000)),
    quotesFetchTimeoutMs: Math.max(5_000, num('QUOTES_FETCH_TIMEOUT_MS', 15_000)),
  },

  // ── 出站熔断器 + 事件循环看门狗（wedge根治）─────────────────────
  // 事故：Google 抓取链路的 H2 会话把主线程锁死在 nghttp2 mem_send 自旋，全端点无响应。
  // outboundBreaker：同一 host 连续 fails 次 timeout/network ⇒ 开路 cooldownMs（fail-fast，
  // 止血 + 降噪）；期满 1 个半开探测，成功闭合、失败再开路。watchdog：事件循环窗口 p99
  // 超 lagMs 连续 windows 窗 ⇒ dump 现场 + exit(1)，交 launchd KeepAlive 拉起。
  outboundBreaker: {
    enabled: on('OUTBOUND_BREAKER_ENABLED', true),
    fails: Math.max(1, num('OUTBOUND_BREAKER_FAILS', 3)),
    cooldownMs: Math.max(1000, num('OUTBOUND_BREAKER_COOLDOWN_MS', 600_000)),
    registryMax: Math.max(16, num('OUTBOUND_BREAKER_REGISTRY_MAX', 1024)),
    registryTtlMs: Math.max(1000, num('OUTBOUND_BREAKER_REGISTRY_TTL_MS', 6 * 3600_000)),
  },
  watchdog: {
    enabled: on('WATCHDOG_ENABLED', true),
    lagMs: Math.max(1000, num('WATCHDOG_LAG_MS', 8_000)),
    windows: Math.max(1, num('WATCHDOG_WINDOWS', 3)),
    graceMs: Math.max(0, num('WATCHDOG_GRACE_MS', 120_000)),
    // 单窗口 p99 超过本值即打一行 `[watchdog] slow window`
    // 作为「尾延迟 = 事件循环被同步重活占用」的现场证据（不触发 wedge/exit，纯观测）。
    slowLogMs: Math.max(100, num('WATCHDOG_SLOW_LOG_MS', 1_000)),
  },

  // ── 分析卡（个股基本面备忘录）文本长度上限─────────────
  // 原为 analyzeStockEntity 里的静默 slice(0, 300)（各节）/ slice(0, 200)（总评）——与预测
  // 正文同类问题：超限不留省略号，读者以为模型话说一半。现统一走 util.clampVisibleText。
  // 上限值不动（经生产实测核对：sections 实测最长 191 字、summary 最长 121 字，均远低于上限，
  // 即上限本就是"病态输出兜底"而非裁剪线；prompt 要求「每节 60-120 字 / 总评 ≤80 字」）。
  analysis: {
    summaryMaxChars: Math.max(80, num('ANALYSIS_SUMMARY_MAX_CHARS', 200)),   // 总评（prompt ≤80 字）
    sectionMaxChars: Math.max(120, num('ANALYSIS_SECTION_MAX_CHARS', 300)), // 单节正文（prompt 60-120 字）
  },

  // ── 宏观形态护栏（v0.4）────────────────────
  // 只被 server/mode.mjs 为 macro 时的发现/写路径读取；full 模式不消费。
  macro: {
    // 新增专题：每日 ≤10（达限暂停新建，不自动删/归档——）。
    // CAP 复核、确认：12 → 10（依据实测复核；降低成长期
    // 降低成长期新增噪声专题与写面日增，延长容量呼吸期；同日 maxActiveTopics 240→280）。
    maxNewTopicsPerDay: Math.max(1, num('BLUE_LINE_MACRO_MAX_NEW_TOPICS_PER_DAY', 10)),
    // 活跃专题总量：**80 → 240**（本地体检：专题发现已冻结
    // 20 天——近 15 天 759 次 `discover skipped: active topics 80 >= maxActiveTopics 80`，
    // 最后一个新专题 10/25 23:44Z）。语义不变：达限只**暂停新建**，绝不因达限删/归档
    // 任何活跃专题；旧专题的去留走 topicArchive 段（连续 N 天无新事件 + 账本无待裁决
    // 的保守自动完结）。同名 env `BLUE_LINE_MACRO_MAX_ACTIVE_TOPICS` 仍可覆盖。
    // CAP 复核、确认：**240 → 280**（依据实测复核；
    // 240 时 active 230/240、按 12/日约 2 日冻结；280+10/日 → 约 AEDT 12-02 触顶；读面
    // ~+0.2MB、成本 +¥1/日、写面 16MB 破线日仅差 1–2 天 ⇒ payload 非分档依据，300 留待
    // /21。详见证据）。
    maxActiveTopics: Math.max(1, num('BLUE_LINE_MACRO_MAX_ACTIVE_TOPICS', 280)),
    // prompt 与读写硬闸共享 mode.mjs 的当前词表，不再复制一份会逐渐漂移的清单。
    redLine: [...MACRO_REDLINE_TERMS],
  },

  // ── 专题生命周期：保守自动完结 + 热度阶梯降频（T1）──
  // 判定是**纯函数**（server/materialize.mjs 的 planStoryLifecycle / storyLifecycleVerdict，
  // 可机检直调）；落库走既有写路径 persistState（stories.status 列本就存在 'closed' 值，
  // 不加 schema）；closedAt 落 state.meta.topicArchive.closed（meta 表 key='app' 持久化，
  // 重启不丢）。纪律：归档**只**由「完结判据」触发，绝不因活跃数达上限归档任何活跃专题。
  topicArchive: {
    enabled: on('BLUE_LINE_TOPIC_ARCHIVE_ENABLED', true),
    // 完结判据 ①：连续 N 天无新事件（以该 story 关联事件的 date 最大值为准）。
    staleDays: Math.max(1, num('BLUE_LINE_TOPIC_ARCHIVE_STALE_DAYS', 30)),
    // 扫描间隔：每日一次。热度阶梯最小档是「≥3 天」、完结判据以天为粒度，1 天扫描
    // 不可能漏档；全表扫描虽只有 ms 级，也没必要每 tick 与 sweep 抢 SQLite 写锁。
    scanIntervalMs: Math.max(60_000, num('BLUE_LINE_TOPIC_ARCHIVE_SCAN_INTERVAL_MS', 24 * 3600_000)),
    // 常青专题（商品现货/宏观指数）：只降频、不自动完结（常青语义）。
    evergreenPrefixes: ['commodity-', 'IDX-', 'MACRO-'],
  },

  // ── 服务器 cron（每 tick 一分钟）──────────────────────────────────────
  cron: {
    enabled: on('SERVER_CRON_ENABLED', true),
    tickMs: num('SERVER_CRON_TICK_MS', 60_000),
    discoverMs: num('SERVER_CRON_DISCOVER_MS', 30 * 60_000), // 自动发现间隔
    maxSweeps: num('SERVER_CRON_MAX_SWEEPS', 40),            // 每 tick 最多刷几个到期专题（此前 5 太低，专题+个股长尾积压，提至 40 加速）
    sweepConcurrency: Math.max(1, Math.min(8, num('SERVER_CRON_SWEEP_CONCURRENCY', 5))), // 并行 sweep 路数（并行路径只走 mediastack+RSS，跳过 GDELT 6s 限速）
    stockBatch: num('SERVER_CRON_STOCK_BATCH', 15),          // 「补齐个股」每轮只数（管理员手动触发）
    stockBackfillPerTick: num('SERVER_CRON_STOCK_BACKFILL_PER_TICK', 60), // 长尾回填每 tick 上限：10→60——原「1→10」是建库初期
    // LLM 并发低时的节流（过时成本闸）；现 flash 并发 2000、真正的闸是 autoBudgetGate
    // 日预算（1200 次/¥80），积压 73 只未回填被 10/tick 卡成 30-40 分钟。60 让积压一波清空，
    // 预算门控照管总量。
    // 长尾回填并行路数（与 sweepConcurrency 同款 worker pool 模式，并行路径 skipGdelt）：
    // 3→6：配合 60/tick 提吞吐；6 路与 due 主循环同处一个 cron tick、共享
    // LLM/检索预算——预算门控失败即停派发（既有 ltBudgetBlocked 机制），不会超烧。
    stockBackfillConcurrency: Math.max(1, Math.min(8, num('SERVER_CRON_STOCK_BACKFILL_CONCURRENCY', 6))),
    forecastBatch: num('SERVER_CRON_FORECAST_BATCH', 10),     // 每 tick 补预测数
    macroForecastBatch: num('SERVER_CRON_MACRO_FORECAST_BATCH', 2), // 每 tick 补宏观指数故事预测数
 // 分红轮巡（#92，）：每 tick 最多查几只核心市场 tracked 个股的 EODHD /div/
    // （防 tick 阻塞）；进度持久化 server/dividend-sync.json。
    dividendSyncBatch: Math.max(1, num('DIVIDEND_SYNC_BATCH', 20)),
    // 分红轮巡时点（北京/香港时间 UTC+8）的固定时点数，每个时点各开一轮（默认 06:00 + 22:30）。
    // 支持半小时刻度（写小数，如 22.5 = 22:30）。置空（DIVIDEND_SYNC_SLOT_HOURS=）→
    // 退回旧的「距上轮完成满 24h 开一轮」滚动口径。
    dividendSyncSlotHoursBj: (process.env.DIVIDEND_SYNC_SLOT_HOURS ?? '6,22.5')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map(Number)
      .filter((n) => Number.isFinite(n) && n >= 0 && n < 24),
    // 裁决产能旋钮（深度研究）：10 → 30/tick——价格裁决纯代码零成本、
    // 事件裁决走 LLM（自动任务受 autoBudgetGate 门控，高峰全停不受影响——裁决在 tick 尾）。
    // 报告建议 30-40；30 已足够消化存量积压（57 已裁决 + 涨跌行 899 条 pending 跑在窗口前）。
    gradeBatch: num('SERVER_CRON_GRADE_BATCH', 30),           // 每 tick 复盘评分数
    // 裁决证据条数上限：grader 看该专题最近 N 条动态（标题+摘要）来对照预测兑现。
    // 此前硬编码 40 且只带标题，信息量不足容易误判 miss；提至 60 且带摘要（截 120 字符）。
    gradeEvidenceMaxEvents: Math.max(1, num('SERVER_CRON_GRADE_EVIDENCE_MAX_EVENTS', 60)),
    analysisBatch: num('SERVER_CRON_ANALYSIS_BATCH', 10),     // 每 tick 基本面分析数
    entityNameBackfillPerTick: num('SERVER_CRON_ENTITY_NAME_BACKFILL_PER_TICK', 20), // 无名实体名回填：每天（24h 一次）补几只「name/name_zh 都空」的公司实体（Yahoo 英文名 + DeepSeek 中文名）。Yahoo 轮免费、DeepSeek 轮一天一次批量调用受预算门控，20/天可几轮清空积压（存量约 25-42 只）
    // 日期不敏感预测（date_insensitive）的观察期天数：created_at 距今超过 N 天才进入裁决。
    forecastInsensitiveObserveDays: num('FORECAST_INSENSITIVE_OBSERVE_DAYS', 60),
    // ── 本地「个股优先」模式 ──
    // cron 只更新核心市场个股：默认 A股 .SS/.SZ + ASX .AX + 港股 .HK；topic 专题与
    // 其他市场（美股/日股等）个股在选题处跳过、不推进 lastRefreshed（防过滤解除后
    // 到期风暴）。判定 helper 在 stock-topics.mjs（isCoreMarketStock/isCoreMarketTicker），
    // 后缀逗号分隔、不含点，BLUE_LINE_CORE_MARKETS 可覆盖。
    // ⚠ 共享模块不能 import 本文件：stock-topics.mjs 被前端 src/ 10 处直接 import，
    // 而本文件顶部有 node:fs/node:url/node:path（.env 加载），拖进前端构建图会让
    // build/dev 双炸（见commit修复）。stock-topics.mjs 改为直接读
    // BLUE_LINE_CORE_MARKETS 环境变量（惰性读取，等 .env 加载完成）。本条目因此只是
    // 文档登记（服务端无其他消费方），默认值须与 stock-topics.mjs 内默认值同源同步。
    coreMarkets: (process.env.BLUE_LINE_CORE_MARKETS ?? 'ss,sz,ax,hk').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    // 每 30 分钟自动发现。宏观转向（v0.4）：默认**开**——
    // 宏观形态靠发现持续补题（个股优先阶段的 false 已废止）。手动 /api/discover 端点
    // 早已删除，发现只由 cron 这一个入口执行。
    autoDiscover: on('SERVER_CRON_AUTO_DISCOVER', true),
    // ── 退市核查周批（下线唯一原则 = 交易所退市）──────
    // 空窗自动下线（empty_streak>=3 → tracked=0）已停用；下线判据迁「退市检测」：
    // server/delisted.mjs runDelistedCheck —— EODHD delisted 名单（US/AU/HK/SHG/SHE
    // 五市场，1 call/市场，无 LLM 成本，高峰/低谷 tick 都跑）+ 站内人工核实死票清单
    // （PERMANENT_DEAD / market-sync-failures permanent）双源；候选只写
    // server/delisted-candidates.json（gitignored）+ 告警，**不自动 untrack**——
    // 人工确认清单后再跑 scripts/untrack-delisted.mjs --yes。
    // 触发条件：enabled && (weekday=0 不限 || 服务器本地日=weekday) && 距上次检查
    // ≥ intervalDays 天（游标 state.meta.serverCron.lastDelistedCheckAt 持久化）。
    delistedCheckEnabled: on('DELISTED_CHECK_ENABLED', true),
    delistedCheckWeekday: Math.max(0, Math.min(7, num('DELISTED_CHECK_WEEKDAY', 0))), // 1=周一..7=周日；0=不限（配合 intervalDays 周批）
    delistedCheckIntervalDays: Math.max(1, num('DELISTED_CHECK_INTERVAL_DAYS', 7)),    // 周批间隔（默认 7 天）
  },

  // ── 手动全量回填 / 批量预测（管理员触发，独立于 cron 批次）──────────────
  // 并发闸：LLM 双 provider（DeepSeek + Doubao）并发闸合计 150，回填并发超了也只是排队，
  // 反而压垮检索源（mediastack/GDELT/RSS）；批量预测只耗 LLM 可略低。
  // manualBackfillConcurrency/manualForecastConcurrency 已删除——
  // 随 /api/admin/backfill-all|batch-forecast 端点（runBulkBackfill/runBatchForecast）下线；
  // 多股批量并发由前端 Promise.all 全并行控制，无服务端旋钮。

  // ── 个股预测·产业链上游信号────────────────────────────────
  forecast: {
    // ── 账本生成版本（「账本可复算」三件套）───────────────
    // 语义：本常量是**预测口径的版本号**。每次 prompts.mjs 预测段 / 闸门（setStoryForecast
    // 价值门·置信门）/ 锚块 / 裁决口径变更时递增一档，生成侧（setStoryForecast 落库点）
    // 把当时的值写进 forecast_events.generation_version。
    // 目的：日后发现某版口径有缺陷时，只影响对应版本行、**不连坐全账本**——统计层
    // （/api/forecast/hit-history 的 versions 字段、ledger-integrity-audit 报告）按需分层，
    // 默认不分组。旧行 NULL = legacy（本列引入前的存量，不回溯回填）。
    // 格式：e<日期>-<短标签>；现值 e-calib-annotated+honest-null =
    //   ① 价格校准块补「被替换/同窗口」标注（被替换行也算战绩后，409 条回溯裁决行抢占列表
    //      顶部且没有标注告诉模型这些是改口过的）+ 方向解析单一真源 + horizon 缺省对齐；
    //   ② 一致预期/公司行动/银行要素三处的「空值冒充 0」修复（Number(null)===0 同族：
    //      「低 0」→「低 —」、「预期同比 +0.0%」→ 该节不注入、UBPR 假 0%/假 -100% → missing、
    //      公司行动窗口 null→90 天）。
    // **同一档覆盖两件事是刻意的**：两次改动之间未部署（线上无只带的行走过生成），
    //   且两件都是「模型输入变」——按边界判据必须换号，但不能让同一批行混着两套输入。
    // 历史：e-anchors = 锚块（anchorOf修正）+ A/B flag 时代。
    // 历史：e-driver-assets+gates（命中率诊断）= ① 驱动资产·真价格
    //   锚注入（commodity_market spot-daily 的 5/20 日涨跌 + 同行业中位收益）+ 宏观/政策传导
    //   一行锚（MACRO-FED/IDX-DXY，仅 HK/CN）+ 上游信号治理（日期归一化/剔日历行/新鲜度/
    //   价格类优先，改变了 upstreamBlock 内容）+ 区间噪声带宽下限（改变落库分位）；
    // ② 逆势闸门（driverRegimeGate）与概率校准（展示层）——闸门改变**哪些行进账本**，
    //   按「模型输入/口径变即换号」的既有判据同批换号（同一档内不混两套口径）。
    //   **本条是分层的关键**：`/api/forecast/hit-history` 的 versions 字段与
    //   scripts/test-forecast-hit-history.mjs 会按此把新旧两代分开统计，避免用户继续拿
    // 旧账本的 35% 评价新口径（统计分层）。
    // 值 e-momentum-guard（诊断）= 动量护栏：
    //   个股价格预测 prompt 在 marketBlock 追加「动量护栏」硬约束行（20 日动量 |d20|≥15pp
    //   时：极端正动量附账本实证「此类 call 看涨命中率仅 22-33%」，喊涨/喊跌须引用具体
    //   催化证据，否则 honest-null 弃权）——prompt 文本变 = 模型输入变，按判据换号。
    // 同批 （同向簇监控）是生成后只读统计 + notifyOpsError 告警，不改模型输入
    //   不改哪些行进账本，按判据**不**单独换号。
    // 只增不改：不要为了「对齐现状」回改历史值——那会让分层失去意义。
    // ⚠ **递增边界**
    //   · **统计口径变 → 不递增**（改的是分母/列表口径/展示口径，例如「被替换行计入战绩」
    //     这类统计放开——它不改变模型在生成时看到的东西）；
    //   · **模型输入变 → 递增**（prompt 文本/注入块/字段口径/闸门阈值——同一版本号的行
    //     必须由同一套输入长出来，否则分层失去意义）。
    //   一句话判据：**这份改动会不会改变模型生成时看到的内容**——会，就递增。
    generationVersion: process.env.FORECAST_GENERATION_VERSION || 'e2026-09-24-momentum-guard',
    // 命中率时间轴桶数上限：`/api/forecast/hit-history` 的日桶无界
    // （每个有裁决的交易日一桶，永久增长）→ 散点会挤成一片（QA 实测点距跌破散点直径的
    // 临界：375px ≈ 70 桶 / 1280px ≈ 127 桶）。超过本上限时**自适应回落周桶**并在响应
    // 里如实标注（`bucketFallback` + 生效 `bucket`），绝不静默截断（不丢桶、不丢分母——
    // Σn ≡ total.n 与「时间轴 total ≡ 账本涨跌半数」两条恒等式在回落前后都成立）。
    // 默认 260 ≈ 一年日桶 = **payload 安全网**（只防无界增长），不是渲染策略：渲染策略
    // 应由客户端按视口传 `maxBuckets`（375px→70 / 1280px→127）——客户端未传时
    // 才用本默认值兜底。
    hitHistoryMaxBuckets: Math.max(10, num('HIT_HISTORY_MAX_BUCKETS', 260)),
    upstreamMaxEvents: Math.max(1, num('FORECAST_UPSTREAM_MAX_EVENTS', 6)),   // 注入 prompt 的上游事件总数上限
    upstreamMaxPerEdge: Math.max(1, num('FORECAST_UPSTREAM_MAX_PER_EDGE', 2)), // 每条关系边各取最近几条（防某边淹没其他边）
    upstreamMaxChars: Math.max(40, num('FORECAST_UPSTREAM_MAX_CHARS', 120)),  // 单条上游事件摘要截断长度
    // 传导信号（多级关联第一版）：相关专题 + 公司要素摘要，注入预测 prompt。克制预算：
    // 相关专题 ≤4 个 × 各 ≤3 条动态标题；要素摘要每类 1 行。总量目标 ≤~500 token。
    relatedStoriesMax: Math.max(0, num('FORECAST_RELATED_STORIES_MAX', 4)),   // 注入的相关专题数上限（0=关）
    relatedStoryEvents: Math.max(1, num('FORECAST_RELATED_STORY_EVENTS', 3)), // 每个相关专题取最近几条动态标题
    relatedTitleChars: Math.max(20, num('FORECAST_RELATED_TITLE_CHARS', 90)), // 相关专题单条动态标题截断
    factorInjectEnabled: on('FORECAST_FACTOR_INJECT_ENABLED', true),          // 公司要素摘要注入开关（0=关→回退纯事件预测，要素含T01储量/成本，T12/T13管线催化日历，通用四要素）
    // ── 价值闸门（加法模型）──
    // 总价值 = 时间价值 + 内容价值（各 0-3）；content=0 单独否决；总价值 ≥ 阈值进账本。
    // 初值 4 上线前须用真实数据模拟过门率再定（设计文档）。
    valueThreshold: Math.max(1, num('TIME_VALUE_THRESHOLD', 4)),         // 总价值门阈值
    valueTimeStrict: on('TIME_VALUE_STRICT', false),                     // 严档（用户 sketch）：day≤7=3 否则 0；week≤14=2 否则 0；month≤60=1 否则 0
    valueTimeInsensitive: Math.min(3, Math.max(0, num('TIME_VALUE_INSENSITIVE', 2))), // date_insensitive 时间价值固定档（v2：1→2，不再全杀）
    allowCalendar: on('FORECAST_ALLOW_CALENDAR', false),                 // calendar 预测默认不生成（保留旋钮，定夺）
    commodityPriceAnchor: on('FORECAST_COMMODITY_PRICE_ANCHOR', true),   // 商品专题预测注入当前价格锚（0=关；防「突破 12000」而现价 13543 的已实现预测）
    // ── 预测正文（rationale）长度上限────────────────────────────
    // 背景：三条写库路径原为硬编码 slice(0,200)（事件）/ slice(0,160)（个股 price、指数
    //   prices 三档），且**静默**砍断无省略号——上限低于 prompt 自身的要求（事件四件套 =
    //   三段式因果链 + 关键假设 + 反面证据 + 主要风险，约 250-350 字；price = 三段式 +
    //   反面证据，约 180-250 字）：越守规矩写足反面证据的条目，越被砍掉后半段。账本实证
    //   event 2166 行中 149 行恰为 200、price 1531 行中 140 行恰为 160（约 7-9% 残缺）。
    // 语义：本值是**病态输出兜底**而非常规裁剪线——prompt 侧已写明「目标 ≤350 字」的
    //   【篇幅纪律】（见 pipeline.mjs forecastStoryEvents），正常输出不触顶；一旦触顶，
    //   clampForecastRationale 在截断处留「…」可见标记，绝不静默砍断。
    // 下限 200 = 防误配回旧口径（200/160 正是被本次修掉的截断线）；调低不得超过 prompt
    //   自己写明的目标字数（350）——有 test-forecast-rationale-length.mjs 断言守这条不变式。
    rationaleMaxChars: Math.max(200, num('FORECAST_RATIONALE_MAX_CHARS', 400)),
    // ── 裁决校准反馈闭环──
    calibrationMaxRows: Math.max(0, num('FORECAST_CALIBRATION_MAX_ROWS', 10)),        // 事件预测历史裁决校准块行数（0=关；完整案例复盘后 token 预算 ≤~1200）
    // ── 语义级反幻觉复核（四件套之一）──
    // 生成输出后、落库前一次额外 LLM 调用，六问逐条 keep/downgrade/remove。
    // 模型默认跟随预测 pro 模型（信任支柱质量优先），reasoning=low 控思考成本；
    // 解析失败保守降级（仍落库但打日志标记）。0=关（生成直通，仅调试用）。
    reviewEnabled: on('FORECAST_REVIEW_ENABLED', true),
    reviewModel: process.env.FORECAST_REVIEW_MODEL,                                // 默认 undefined → 跟随 predictionModel
    reviewReasoningEffort: ['low', 'high', 'max'].includes(process.env.FORECAST_REVIEW_REASONING_EFFORT)
      ? process.env.FORECAST_REVIEW_REASONING_EFFORT : 'low',
    reviewMaxTokens: Math.min(393216, Math.max(4000, num('FORECAST_REVIEW_MAX_TOKENS', 8000))),
    // ── Tier-1 裁决模型档位 + partial 自动复评（默认零行为变化）──
    // 信任不对称：生成侧跑 predictionModel（pro + max），
    // 而 Tier-1 LLM 裁决（gradeStoryPredictions 的三处 llmJSON 调用）不传 model override
    // → 落到 DEEPSEEK_MODEL（flash 档）——「账本判官比选手弱」。两个旋钮都是「空=现状」：
    //   · tier1Model 空 → 不传 model（跟随 DEEPSEEK_MODEL，flash）；设了才把裁决升到该档。
    //     设成 predictionModel（deepseek-v4-pro）即判官与选手同档；并发走 llm.mjs 的 pro 闸
    //     （isPro 按「有效 model === predictionModel」判定，名字不一致会落 flash 闸，注意同步）。
    //   · tier1ReasoningEffort 空 → 不传 thinking 参数（API 默认）；设了才显式指定 low/high/max。
    // 成本：每 story 每日 1-2 次调用（Tier-0 已 settled 的行不进 LLM），档位级增量。
    // 纪律：默认必须保持空；开启前先按 试跑
    
    tier1Model: process.env.FORECAST_TIER1_MODEL || undefined,
    tier1ReasoningEffort: ['low', 'high', 'max'].includes(process.env.FORECAST_TIER1_REASONING_EFFORT)
      ? process.env.FORECAST_TIER1_REASONING_EFFORT : undefined,
    // partial 自动复评（默认关）：本轮 Tier-1 新判为 partial 的 LLM 裁决行，再用同一档位
    // 重判一次（hit/miss/partial），把模糊档收敛为终态。范围纪律：只复核 partial——hit/miss
    // 既有裁决一律不碰；Tier-0 代码裁决（graded_by='code'，确定性优先）也不碰。每行只复评
    // 一次（只在本轮新判 partial 时触发，不扫历史库，无重复成本）。复评结果写 forecast_events：
    // graded_by='llm-recheck' 区分 origin，verdict_note 前缀「[复评 partial→X]」留痕（原判恒为
    // partial，无信息损失）。开启方式 FORECAST_REVIEW_PARTIAL=1；只开本项而不设 tier1Model
    // 等于用 flash 重判（代码不拦，运行时打日志提醒）。
    reviewPartial: on('FORECAST_REVIEW_PARTIAL', false),
    // ── 五层归因层信号注入──
    // computeLayerSignals（端点同函数）→ buildLayerInjectPrompt → forecastStoryEvents
    // layerBlock。0 新增 LLM 调用（纯代码映射 + Yahoo 5y 免费源）；prompt 增量预算
    // ≤350 token（L2 ≤150 / L4 ≤100 / L5 ≤100，截断后）。
    layerInjectEnabled: on('FORECAST_LAYER_INJECT_ENABLED', true),                 // 0=关（整体回退纯上游信号时代）
    layerInjectLayers: process.env.FORECAST_LAYER_INJECT_LAYERS ?? 'L2,L4,L5',     // 注入层白名单（空=关）
    layerInjectMaxChars: Math.max(40, num('FORECAST_LAYER_INJECT_MAX_CHARS', 90)), // 单行截断
    layerInjectEvidenceMax: Math.max(1, num('FORECAST_LAYER_INJECT_EVIDENCE_MAX', 1)), // 每层依据行数上限
    // ── 第三方分析师框架吸收（A1/A2/A3，默认全关，试跑用）──────
    
    
    // 实验设计（写死的采纳判据/样本门槛）见
    
    // 纪律：三项默认必须保持关——flag 全关时预测 prompt 与现状逐字节一致（离线断言
    // scripts/test-forecast-injection-flags.mjs，含改动前 golden sha256）。三项相互独立、
    // 可单开也可同开（A/B 每臂只动一个变量）；试跑通过前不改默认值
    
    //   · noiseBand：个股 price 段注入近 20 日日收益 σ 与 σ√h 带宽参考值（纯代码计算，
    //     可核验）——让模型自判「预期幅度是否显著超过噪声」，不写死任何概率指令。
    //   · proxyInject：注入同组外部标的（复用裁决侧 entityGroupTickers 分组，A/H 对等）
    //     近期表现，要求显著背离时在 rationale 说明可能解释（β/流动性/基本面）——不引导结论。
    //   · alphaSplit：个股 price rationale 增加「个股驱动 α vs 市场/宏观驱动 β 分离」一行。
    proxyInject: on('FORECAST_PROXY_INJECT', false),  // 0/未设=不注入（默认）
    // ── 上游信号治理（**默认开**）──────────────────────────
    // 诊断实证：readUpstreamSignals 每条边取「最近 2 条」按 ev.date 字符串降序，而
    // events.date 格式混用（日历行纯日期 / 新闻T04:29:06Z），
    // 未来日期的 srv-cal-* 日历行恒排最前 ⇒ 实测 80 个信号槽位里 25 个（31%）被日历行
    // 占满；紫金矿业黄金边的两个槽位全是「Bellevue Gold财报日（预计 09-22）」，把
    // 「金价跌至 4310 美元」挤出。三条修复：日期归一化排序 / 剔除日历行 / 新鲜度门槛。
    // ── 港股资金与筹码锚（港股信息补强，**默认开**）─────────────────
    // 第三方研报对港股这轮反弹的核心论证是「沽空比率从 23.85% 回落到 16.94% + 成交额放量」，
    // 而站点此前一条都没有——模型在「谁在做空、量能是否配合」上完全失明（诊断结论正是它在
    // 9/17 前看涨、9/18 反弹前看跌）。数据来自港交所每日市场报告（免费官方，见 hkex-daily.mjs），
    // 只注入**港股**个股；缺数据整段省略（不编数字）。置 0 回旧行为。
    // ── 贴现率锚（**默认开**）────────────────────────────────────
    // 诊断与第三方研报的共同结论：这轮杀估值杀的是**分母端**（美联储 9/16 加息、10y 破 5%、
    // 实际利率上行）。站点此前只有 10 年名义收益率，短端（2Y，政策路径）与**实际利率（TIPS）**
    // 都没有——而估值对实际利率最敏感。数据来自 EODHD `/ust/yield-rates` 与 `/ust/real-yield-rates`
    // （本站已订阅），与 regime 面板共用同一份 60s 缓存。缺数据整段省略（不编数字）。
    upstreamExcludeCalendar: on('FORECAST_UPSTREAM_EXCLUDE_CALENDAR', true),
    upstreamMaxAgeDays: Math.max(0, num('FORECAST_UPSTREAM_MAX_AGE_DAYS', 45)),
    upstreamPreferPrice: on('FORECAST_UPSTREAM_PREFER_PRICE', true),
    // ── 行业驱动框架注入（吸收 「先定钱从哪来」+ C5 催化表；默认关）──────────
    
    // （C1/C5 各 7/7 具备）→ 吸收方案「通用预测 prompt + 行业 profile 段」；
    // 实验设计（写死的采纳判据/样本门槛）见
    
    // 机制：个股 prompt 在 marketBlock/proxyBlock 之后注入【行业驱动框架·X】块
    // （server/industry-forecast-profiles.mjs：8 桶 × 19-20 条锚/日历/证据/分歧，
    //  判定 = ticker 覆盖 > industry-templates 白名单 > entities.metadata.industry；
    //  行业不可判定 → 不注入，诚实不猜）。红线：profile 只写驱动变量与观察锚，
    // 无任何方向先验（禁词全量扫描见离线断言）。
    // 纪律：默认必须保持关——flag 关时预测 prompt 与现状逐字节一致（离线断言
    // scripts/test-forecast-industry-profile.mjs，复用改动前的 golden sha256）；
    // 试跑通过前不改默认值（预测体系变更必跑）。
    industryProfile: on('FORECAST_INDUSTRY_PROFILE', false),  // 0/未设=不注入（默认）
    // ── 信息密度注入包（三开关相互独立，可任意组合）─────────
    // 结论：summary 长度不是瓶颈；真缺口是「已抽到的结构化数字没进 prompt」。
    // 实验设计（样本门槛/指标/写死的采纳与否决判据）：
    //   · sourceQuote：主时间线每行末追加「｜原句：{quote}」（events.source_quote，
    //     结构化时校验留用、截断 ≤120 字；存量行 NULL → 该行无追加）。
    //   · quantInject：每行末追加「｜锚：{value}{unit}，…」（events.quantities，
    //     非货币量化锚 ≤4 个，白名单单位；keywords.amounts 不参与、去重口径不动）。
    //   · fundamentalsInject：注入【原始财务锚】块——company_fundamentals TTM
    //     （营收/EBITDA/自由现金流/市值/PE/PB + 最近财年营收净利）+ company_factors
    //     financialHealth.raw 原始比率（负债权益比/流动比率/速动比率 ≤3）+ 行业名。
    // 成本/纪律：三块均零新增 LLM 调用、零新增网络（只读本地旁路表 / 事件字段），
    // 增量只有 prompt token（单行 ≤~180 字符）。flag 关时预测 prompt 与现状逐字节一致
    // （离线断言 scripts/test-forecast-input-density.mjs，复用改动前的 golden
    // sha256）；试跑通过前不改默认值。
    sourceQuote: on('FORECAST_SOURCE_QUOTE', false),            // ①：0/未设=不注入（默认）
    quantInject: on('FORECAST_QUANT_INJECT', false),            // ②：0/未设=不注入（默认）
    fundamentalsInject: on('FORECAST_FUNDAMENTALS_INJECT', false), // ③：0/未设=不注入（默认）
    // · tierBudget（子配置，CEO批「预算分级」）：主时间线按事件
    //     等级给叙述（summary 段）分级字符预算——is_primary（story_events.is_primary=1，
    //     该专题拥有的事件）800 字 / 最近 3 条 400 字 / 其余 160 字（=现状值）。量化锚与
    //     源引句**永不截断**：组装顺序改为「锚/引句全量在首，叙述按预算裁剪」。
    //     边界（诚实注）：个股页无 story_events 行（个股是实体视图），故 is_primary 档
    //     对个股恒不命中，个股样本只体现 400/160 两档；专题页三档齐全。
    //     三档数值可调（env 同名覆盖），默认即 800/400/160。
    tierBudget: on('FORECAST_TIMELINE_TIER_BUDGET', false),        // ④：0/未设=全部 160（默认）
    tierBudgetPrimary: Math.max(160, num('FORECAST_TIER_BUDGET_PRIMARY', 800)), // is_primary 档
    tierBudgetRecent: Math.max(160, num('FORECAST_TIER_BUDGET_RECENT', 400)),   // 最近 3 条档
    tierBudgetRest: Math.max(160, num('FORECAST_TIER_BUDGET_REST', 160)),       // 其余档（=现状 160）
    // ── 公司行动定价语境（forecast-dev，默认关）────────────────────
    // 来源：用户实例「中金换股吸收合并」（换股谈判期价格由交易结构生成而非利润函数）
    // + 分析师 06 的除净剥离（同母题）。检测 = server/company-action-context.mjs
    // （纯代码、零 LLM、零网络、只读旁路；event_entities 上该股事件 + EODHD 日历注入
    //  srv-div-*/srv-cal-*-dividend|split-*）。on 时个股 prompt 注入「公司行动定价语境」段
    // （并购重组协商期 / 股本除权类 / 停牌复牌 / 除净机械调整四类，只给语境不给方向——
    // 静态文案与标题样例过禁词扫描）。
    // 实验设计（样本门槛/指标/写死的采纳与否决判据）见
    
    // 成本/纪律：零新增 LLM 调用与网络（单次一条 SQL + 关键词分类），prompt 增量
    // ≤~300 字符；flag 关时预测 prompt 与现状逐字节一致（离线断言
    // scripts/test-company-action-context.mjs 复用改动前的 golden sha256）；
    // 试跑通过前不改默认值（预测体系变更必跑）。
    actionContext: on('FORECAST_ACTION_CONTEXT', false),  // 0/未设=不注入（默认）
    // ── 管理表态中介角色偏移过滤（默认关）──────────────
    // 来源：3908.HK（中金公司）预测 prompt 实拍——券商类公司的表态旁路把中介/投行业务
    // 当成「管理层表态」注入（聚辰 IPO 中金任保荐人 / 东兴证券公告 / 中邮证券覆盖宏桥）。
    // 机制（零 LLM、零网络、只读旁路；判据实现在 server/management-statements.mjs）：
    // 读侧（pipeline.pickManagementStatements）对「本公司=券商/投行类（bank-broker 白名单
    // ∪ metadata.industry 含 Capital Markets/Securities/Investment）+ 中介角色词（保荐/
    // 承销/财务顾问/研报/IPO…）+ 无本公司管理层签名」的行剔除出预测注入；反向判据（有意
    // 自身真实表态仍注入。事件流展示不动（story.events 原样，仅影响 managementBlock）。
    // flag 关 → 注入面与现状逐字节一致（离线断言 scripts/test-management-filter.mjs 的
    // off 臂 golden sha256）。
    // 实验设计（一页结论表；与行业 profile 注入同注入面、独立小开关）。
    // 试跑通过前不改默认值（预测体系变更必跑）。
    mgmtFilter: on('FORECAST_MGMT_FILTER', false),  // 0/未设=不过滤（默认）
    // ── 事件日行情锚（盲测1093.HK批，默认关）────────────────────
    // 来源：1093.HK 盲测可证伪缺陷——price rationale 把的股东减持事件
    // 写成「当日股价下跌 2.69%」，而 2.69% 是生成日（09-08）行情快照的当日跌幅；
    // 08-20 该股实际收涨 9.61%（事件日数据）。根因：prompt 只给了「快照日」的当日
    // 涨跌，历史事件行没有任何事件日行情锚，「当日/最新」的指代自由漂移。
    // 机制（双保险，同一 flag 门控）：
    //   ① 主时间线每行附「（事件日收盘 ±X%）」——按事件 date 查该股 stock_market
    //      history，仅取已收盘确认的 bar（lastCompletedBar 同口径），未确认不标注；
    //   ② prompt 增加【日期锚定纪律】——「当日/最新」的指代必须与所在句子的事件日期
    //      一致；行情快照的「当日」只属于快照日，禁止挪用给更早的历史事件。
    // 成本/纪律：零新增 LLM 调用与网络（flag 开时一次 SQLite 读 + 一次 map）；
    // flag 关 → 时间线与 prompt 逐字节不变（离线断言 scripts/test-forecast-eventday-guard.mjs
    // 的 off 臂，另由 scripts/test-forecast-injection-flags.mjs 的改动前 golden sha256 兜底）。
    // 试跑通过前不改默认值（预测体系变更必跑）。
    eventDayGuard: on('FORECAST_EVENTDAY_GUARD', false),
  },

  // ── 关系边抽取（五层归因）──────────────────
  // 站内富化事件 → LLM 抽公司间关系边（supplier/customer/competitor/partner/indirect），
  // 落 entity_relations（source='llm-extract'）。手动脚本优先（scripts/extract-entity-
  // relations.mjs，默认 dry-run），不发 server cron——自动任务与用户高峰天然不冲突。
  // 记账复用 llm.mjs（provider 计价折算 CNY）；日帽 0=unlimited 禁止生产用。
  relationExtract: {
    windowDays: Math.min(365, Math.max(1, num('RELATION_EXTRACT_WINDOW_DAYS', 60))),           // 候选事件窗口 [today-Nd, today]
    maxEvents: Math.max(1, num('RELATION_EXTRACT_MAX_EVENTS', 20)),                           // 每轮最多处理 N 个候选事件（per-run）
    maxCalls: Math.min(200, Math.max(0, num('RELATION_EXTRACT_DAILY_CALLS', 40))),             // 日帽 LLM 调用（0=unlimited 禁止生产用）
    concurrency: Math.max(1, Math.min(2, num('RELATION_EXTRACT_CONCURRENCY', 2))),             // 抽取并发闸 ≤2
    maxEdgesPerEvent: Math.max(1, Math.min(3, num('RELATION_EXTRACT_MAX_EDGES_PER_EVENT', 3))), // 每事件最多落 3 条边（防 LLM 过度发散）
    maxNoteChars: Math.min(500, Math.max(1, num('RELATION_EXTRACT_MAX_NOTE_CHARS', 120))),     // note 一句话 ≤120 字
  },

  // ── 裁决验证器（Tier 0 权威源核验）──
  verifiers: {
    // EODHD 财报日历裁决缓存 TTL：同一 ticker 的多行/多 story 裁决共享进程内缓存，
    // 不重复计费（1 call/只/次裁决的日均开销 ≈ 0.3% 日额度）。
    calendarCacheMs: Math.max(60_000, num('VERIFIER_CALENDAR_CACHE_MS', 12 * 3600_000)),
    // 宏观数据裁决缓存 TTL（V8 macro家族）：datapro macro
    // 月度数据 24h 缓存（发布频率低，绝不逐裁决重复拉——按次计费）。
    macroCacheMs: Math.max(60_000, num('VERIFIER_MACRO_CACHE_MS', 24 * 3600_000)),
    // 日期宽限：day 精度预测的权威源命中日期落在窗口外 ±N 天内 → partial（2）。
    dayGraceDays: Math.max(0, num('VERIFIER_DAY_GRACE_DAYS', 2)),
  },

  // ── 行情 / 数据服务 ───────────────────────────────────────────────────
  quotes: {
    cacheTtlMs: num('QUOTE_CACHE_TTL_MS', 30_000),           // Yahoo 行情缓存
    summaryTtlMs: num('YAHOO_SUMMARY_TTL_MS', 5 * 60_000),   // Yahoo quoteSummary 个股摘要缓存（52周高低/PE/PB/市值）
    // 批量快照端点（/api/stock/snapshots）的 Yahoo 摘要富集只数上限：**默认 0 = 不富集**。
    // 实测：20 只「库内快照热 / Yahoo 冷」批请求 3.90s，紧接第二次 0.035s（111×），
    // 60 只批 ≈5s——终端页冷首屏发 3 批（180 只）即被拖到 12~30s。本端点唯一消费方
    // src/modules/present/lib/stockCloseStore.ts 只取 price/changePct/asof/realtime/isFinalClose/dailyPending，
    // Yahoo 字段全部丢弃；详情面板走单点 /api/stock/snapshot（仍全套富集 + 行业兜底持久化）。
    // 需要富集的调用方带 ?enrich=1，富集只数取本上限（成本有界）。
    batchEnrichMax: num('STOCK_SNAPSHOTS_ENRICH_MAX', 0),
    crumbTtlMs: num('YAHOO_CRUMB_TTL_MS', 24 * 3600_000),    // crumb+cookie 缓存（实测约 1 年有效，可跨 symbol 复用）
    summaryBackoffMs: num('YAHOO_SUMMARY_BACKOFF_MS', 1500),  // 401/429 退避后重取 crumb 的等待
  },
  datapro: {                                                // 火山 datapro（宏观 + profiles + EODHD 兜底）
    // EODHD 迁移后收紧为 50；同日放宽到 240——懒写四路径（snapshot/
    // history/prediction-progress 补新）尚未切 EODHD（排队），浏览行为仍在烧 datapro，
    // 50 太小导致宏观/profiles/兜底被浏览挤占拒服（当日实测 71 次即超）。240 覆盖：
    // 懒写 ~100 次 + macro 20-50 次 + profiles/兜底余量；落地后懒写迁出，届时可再收紧。
    dailyCap: num('DATAPRO_DAILY_CAP', 240),
    timeoutMs: num('DATAPRO_TIMEOUT_MS', 45_000),
  },
  eodhd: {                                                  // EODHD（eodhistoricaldata.com，100k calls/天、1200 rpm）
    timeoutMs: num('EODHD_TIMEOUT_MS', 30_000),
    minIntervalMs: Math.max(1, num('EODHD_MIN_INTERVAL_MS', 50)), // 进程内连续请求最小间隔（礼貌限流，默认 50ms ≈ ≤1200 rpm）
    retries: 1,                                             // 瞬时失败（网络/5xx/429）重试 1 次；404/403 不重试
    // 日额度（包月订阅口径，记账用）：100k calls/天（$29.99/月 All World Extended）。
    // 仅用于 /api/health 的 eodhd 字段与台账对照展示，不设实际硬闸（订阅不按量计费）。
    dailyCap: num('EODHD_DAILY_CAP', 100_000),
    // 新闻端点（接入个股sweep英文补充源）：docs 计费 5 calls/请求 + 5/ticker
    // （≈10 calls/只），107 只全量回填 ≈ 1070 calls ≈ 1% 日额度，软配额设 200 请求/日足够。
    // 提频：缓存 TTL 30min→2h——sweep 仍 4h 一轮（LLM 成本不变）
    // 但 4h 内两次 sweep 命中同一 30 天窗口缓存，EODHD news 请求从 6 轮/天降为
    // 约 3 轮/天（~300 请求 ≈ 3k calls）；文章本身已按 4h sweep 节奏每轮重结构化，
    // 缓存只影响英文稿抓取新鲜度（可接受）。
    newsDailyCap: Math.max(0, num('EODHD_NEWS_DAILY_CAP', 1500)), // 软日配额（按请求数计，进程内计数，提频：配套4h sweep 102只×6轮≈612/天留余量）
    newsCacheTtlMs: num('EODHD_NEWS_CACHE_TTL_MS', 2 * 3600_000), // 个股新闻请求缓存（30min→2h，请求量减半，结构化仍跟4h sweep节奏）
    // 全历史回填（后端岗，实测NST.AU /news 102条自）：
    // EODHD 新闻可回溯 2021（GuruFocus/SeekingAlpha 系英文稿），深回填窗口不守
    // 92 天 clamp（GDELT 时代闸），从 started_at 放宽到此下限；分页与收录上限见下。
    newsEarliestDate: ENTITY_STARTED_AT_CLAMP,                    // EODHD /news 可回溯下限（单一来源 util.ENTITY_STARTED_AT_CLAMP）
    newsPageSize: Math.max(100, Math.min(1000, num('EODHD_NEWS_PAGE_SIZE', 1000))), // offset 分页每页条数（/news limit 上限 1000）
    newsSweepMaxArticles: Math.max(10, Math.min(1000, num('EODHD_NEWS_SWEEP_MAX_ARTICLES', 200))), // executeSweep 深回填收录上限（cron 常规刷新仍 40）
    // ── 全站新闻日刷暖缓存（检索/LLM解耦）──────────────
    // 用闲置 EODHD 包月额度（100k calls/天、1200 rpm、不按量计费）把全部 tracked
    // 个股的 EODHD 英文新闻按固定节奏整窗拉进持久缓存（eodhd-news-cache.json），
    // 使 sweep 的 EODHD 分支命中暖缓存后零 API 请求；LLM 结构化仍走低谷 + 既有
    // structuredUntil 增量过滤（日刷纯检索、不触 LLM，不受高峰全停/预算门控）。
    // 成本实测（自测全宇宙一轮）：326 只 = 326 次请求 ≈ +318 台账 calls
    // ——eodhd.mjs 台账按 HTTP 请求计（~1 call/请求），docs 口径 5+5/ticker 未在
    // 台账体现（上游计费侧真实口径待 /user apiRequests 核对）。按 1 call/请求计，
    // 一轮 ≈ 0.32% 日额度；间隔 12h 一天两轮 ≈ 0.65%（闲置容量内）。30 天窗口内
    // 每只 1 请求（无分页）；速率逐只串行 + tickerGapMs 只间间隔 + eodhd.mjs 内置
    // 50ms 节流 ≈ ≤7 req/s ≪ 1200 rpm，实测全宇宙一轮 ~150s。
    // 窗口 30 天 = cron 刷新窗口：缓存覆盖即全量命中；深回填（2021 起）不覆盖 →
    // 自动降级 live（历史完整不回归）。
    newsPrefetch: {
      enabled: on('EODHD_NEWS_PREFETCH', true),
      intervalMs: num('EODHD_NEWS_PREFETCH_INTERVAL_MS', 12 * 3600_000),  // cron 批次间隔（12h = 一天两轮）
      staleMs: num('EODHD_NEWS_PREFETCH_STALE_MS', 26 * 3600_000),        // 暖缓存条目失效阈值（覆盖一次轮空/失败，超期自动降级 live）
      windowDays: Math.max(7, Math.min(60, num('EODHD_NEWS_PREFETCH_WINDOW_DAYS', 30))), // 每只拉取窗口（= cron 刷新 30d 窗口）
      maxArticles: Math.max(40, Math.min(1000, num('EODHD_NEWS_PREFETCH_MAX_ARTICLES', 400))), // 每只缓存保留上限（分页早停于此；超密集票完整覆盖退化为 newest-400）
      tickerGapMs: Math.max(0, num('EODHD_NEWS_PREFETCH_TICKER_GAP_MS', 100)), // 只间礼貌间隔（叠加 eodhd 内置 50ms 节流）
      maxRunMs: Math.max(60_000, num('EODHD_NEWS_PREFETCH_MAX_RUN_MS', 10 * 60_000)), // 单轮 wall-clock 上限（超时早停，下轮间隔后接续）
    },
  },

  // ── 行情管线（scripts/sync-market-data.mjs 全量 + cron 每日快照子集 + 建实体回填）──
  // 治本三件套：管线自有日预算，超预算顺延明天（失败清单
  // reason='budget-deferred'）；全局日配额仍由 datapro.dailyCap 台账兜底（仅兜底路径用）。
  // EODHD 迁移：预算口径从 datapro「3 只/批 = 1 call」改为 EODHD「1 只 = 1 call」——
  // snapshotCallBudget 30（≈90 只）→ 120（覆盖全站 tracked 107 只 + 余量）；历史补齐从
  // 3 只/批 × 6 call（90 日分段）降为 1 call/只全历史，dailyCallBudget 200 → 250（快照 120 + 历史 130）。
  // EODHD 侧日成本 ≈ 120-250 calls / 100,000 = 0.12-0.25% 额度（审计口径）。
  // ── Yahoo 备用来源（「把yahoo加入备用来源」）──────────────
  // 定位 = **第三级兜底**：EODHD 主源无覆盖（不在其 active 名单，404）且 datapro 兜底
  // 也停更/失败时，用 Yahoo chart 日线补齐 stock_market 的 history/snapshot
  // （新 source 标注 'yahoo-daily'，与 'eodhd-daily'/'datapro-daily' 并列）。
  // 什么需要它：1081/2249/2475/2676.HK 四只活票（Yahoo 当日仍有
  // 报价与日线）在 EODHD 既不在 active 也不在 delisted 名单（覆盖缺口），datapro 的
  // 日线停在 ⇒ 价格预测窗口永远攒不满、无法裁决。
  // 关键设计：触发判据是**数据陈旧**而不是「前两级报错」——datapro 对这批票会「成功」
  // 返回陈旧 bars，只按错误回退永远轮不到第三级（所以旧链路里它们一直是「成功但停更」）。
  yahooFallback: {
    enabled: on('YAHOO_FALLBACK', true),
    staleAfterDays: num('YAHOO_FALLBACK_STALE_DAYS', 3),         // 本地 history 末根 bar 超过该天数才尝试（含周末余量）
    cooldownMs: num('YAHOO_FALLBACK_COOLDOWN_MS', 10 * 60_000), // 同票两次尝试的最小间隔（进程内，防请求风暴）
    range: process.env.YAHOO_FALLBACK_RANGE ?? '1y',             // chart 窗口（1y ≈ 250 根日线）
  },
  marketSync: {
    // ── 管线预算（不再手写常数，改派生制）─────────────────
    // 事实：EODHD 是包月订阅（$29.99/月，100k calls/天，响应头 x-ratelimit-limit:
    //   1200 rpm），不按量计费——预算的意义是限速节流，不是省配额。手写常数 120 的
    //   来历（本注释自述）：「30（≈90 只）→ 120（覆盖全站 tracked 107 只 + 余量）」
    //   ——datapro 按次计费时代的数，宇宙扩容到 ~329 tracked 后没跟上（成本闸活过它
    //   的源），且快照批刷无轮转游标、每次从头 slice → 尾部 ticker 永久饿死
    //   （08-25「21 只卡住」与 08-28「46 只顺延」同根因，见 market-sync.mjs 查证注释）。
    // 派生口径（默认 0 = 自动派生，逻辑在 market-sync.mjs snapshotBudgetFor/dailyBudgetFor）：
    //   快照份额 = 当日 tracked 数 + snapshotBudgetMargin（宇宙再扩容预算自动跟上，
    //   每日全覆盖）；全量管线 = 快照派生 + historyBudgetFixed（历史补齐资格线
    //   bars<260 幂等，补满不再候选，固定额只是防一次性大量新实体的余量，沿用
    //   迁移后默认 130 的语义）。显式 >0 的 env 覆盖（MARKET_SYNC_SNAPSHOT_CALL_BUDGET /
    //   MARKET_SYNC_DAILY_CALL_BUDGET）仍生效（手动收紧用，语义不变）。
    dailyCallBudget: num('MARKET_SYNC_DAILY_CALL_BUDGET', 0),        // 全量管线日预算：0=自动派生（快照派生 + historyBudgetFixed）
    snapshotCallBudget: num('MARKET_SYNC_SNAPSHOT_CALL_BUDGET', 0),  // 快照批刷份额：0=自动派生（tracked 数 + snapshotBudgetMargin）
    snapshotBudgetMargin: num('MARKET_SYNC_SNAPSHOT_BUDGET_MARGIN', 30), // 快照派生余量（两次运行间新建实体的缓冲）
    historyBudgetFixed: num('MARKET_SYNC_HISTORY_BUDGET_FIXED', 130), // 历史补齐固定份额（沿用迁移后默认；bars<260 幂等，常态消耗趋零）
    // 深回填门槛已废弃（终局）：10 来自 datapro 按次计费时代
    // （90 日深挖 6 calls/只），EODHD 迁移后 1 call/只全历史≈免费，门槛理由消失。
    // 默认 0 = 无门槛（market-sync 以 260 根 slice 上限为资格线）；显式 >0 仍可收紧。
    historyMinBars: Math.max(0, num('MARKET_SYNC_HISTORY_MIN_BARS', 0)), // 废弃：0=无门槛（历史补齐资格线 = bars<260）
    historyBackfillDays: num('MARKET_SYNC_HISTORY_BACKFILL_DAYS', 90), // 深挖窗口（自然日，仅 datapro 兜底路径用）
    failureCooldownMs: num('MARKET_SYNC_FAILURE_COOLDOWN_MS', 7 * 24 * 3600_000), // 失败冷却：冷却内不重试不烧配额，到期自动重试
    // 盘中 live 快照（升级）：行情实时化走 EODHD /real-time
    // 15-20min 延迟快照（A股/港股/ASX；实测 1 call/ticker，与 EOD 同计费）。cron
    // 每 tick 检查：核心市场 tracked 个股在交易时段（含午休拆分，午休 timestamp
    // 冻结不白刷）内每 intervalMinutes 刷新一次快照，source='eodhd-live'、
    // realtime=true；盘外回落 EOD 收盘价（eodCloseProbe + 每日 market-sync）。
    // 用量：核心市场 tracked ~164 只 × 交易时段每 15min 一次（CN 16 / HK 22 /
    // AX 24 次/日）≈ 3.2k calls/天（交易日），约 3.2% 日额度。
    eodLive: {
      enabled: on('EODHD_LIVE_REFRESH', true),
      intervalMinutes: Math.max(5, num('EODHD_LIVE_INTERVAL_MIN', 15)),
      maxPerTick: Math.max(1, num('EODHD_LIVE_MAX_PER_TICK', 15)),   // 每 tick 封顶（重启积压跨 tick 摊薄）
      batchSize: Math.max(1, Math.min(20, num('EODHD_LIVE_BATCH_SIZE', 15))), // /real-time s= 参数批量（1 call/ticker 计费不变，压 wall time）
      // 交易时段：IANA 时区的本地 [起,止) 分钟（含午休拆分）。CN 9:30-11:30/13:00-15:00；
      // HK 9:30-12:00/13:00-16:00（16:00 后为收盘竞价，由 eodCloseProbe 收 EOD bar）；
      // AX 10:00-16:00 悉尼（无午休）。ticker 后缀 → 市场映射在 index.mjs。
      sessions: {
        CN: { iana: 'Asia/Shanghai', windows: [[570, 690], [780, 900]] },
        HK: { iana: 'Asia/Shanghai', windows: [[570, 720], [780, 960]] },
        AX: { iana: 'Australia/Sydney', windows: [[600, 960]] },
      },
      // 节假日判定（EODHD增量C件）：当日是该市场 holiday
      // 则跳过 live 拉取（省白拉）。节假日数据经 /exchange-details 7 天缓存
      // （1 call/市场/天），fetch 失败降级放行（按会话表原口径跑，宁可多拉不误停）。
      holidaysEnabled: on('EODHD_LIVE_HOLIDAYS', true),
      holidaysCacheMs: num('EODHD_LIVE_HOLIDAYS_CACHE_MS', 7 * 24 * 3600_000),
      // 市场（sessions 键）→ EODHD 交易所代码（HK 会话含 CN/HK 两所，取任一即可）
      holidaysExchanges: { CN: ['SHG', 'SHE'], HK: ['HK'], AX: ['AU'] },
    },
    // CN 权威休市表：server/cn-market-holidays.mjs 的本地表
    // （真源 = 沪深北年度休市公告）作为 **EODHD 日历的补充源**——EODHD 的 CN 日历实测
    // 只到 + （中秋/国庆全缺），故 CN 的节假日闸加这一路 OR 语义
    // （任一命中即休市）。**独立开关**：关掉只停本地表，EODHD 日历闸（EODHD_LIVE_HOLIDAYS）
    // 不受影响；缺当年数据同样 fail-open（照常探测，绝不用猜的日期兜底）。
    // 消费点：pipeline.mjs nonTradingDayOf（收盘探测 + eodLive 盘中刷新共用同一道闸）。
    cnHolidayTable: on('CN_HOLIDAY_TABLE', true),
    // 收盘探测：cron 每日维护区的纯代码收盘 bar 探测——
    // 各市场收盘后每 30min 探测当日新 bar，出现即 mergeBars + 快照落库（无 LLM）。
    // 每窗口每票封顶 maxProbesPerWindow（默认 12 = 收盘后 ~6h）次探测；成本 =
    // 「缺当日 bar 的 ticker 数 × 该市场收盘后到发布时刻的轮数」——bar 落库即不再是
    // 候选、零调用。**非交易日（周末/节假日）不发探测**（此后，闸门见
    // pipeline.mjs nonTradingDayOf；此前周末/节假日会照轮空跑 ~7.9k calls/天）。
    // 旋钮可关（0）/可调。
    eodCloseProbe: {
      enabled: on('EODHD_CLOSE_PROBE', true),               // 总开关
      intervalMinutes: Math.max(15, num('EODHD_CLOSE_PROBE_INTERVAL_MIN', 30)),
      // 港股滞后核对：EODHD 港交所日频 bar 收盘后 ~4.5-5h 才发布
      // （1810.HK 08-26 bar 在 18:52 尚无、~21:10 已有）。原 8×30min = 收盘+4h 窗口
      // （HK 到 20:10）在发布前耗尽 → 当日探不到、次日 market-sync 才补 → 复测见港股
      // asof 恒滞后一天。扩到 12×30min = 收盘+6h（HK 到 22:10）覆盖实测发布时刻；
      // bar 出现即停。CN 08-26 当日实测「18:52 前即已发布」，但 20:00 北京时
      // 本地库仍缺 A 股当日 bar——该次观测分不清「上游没出」与「我们没取」，因 CN 当时
      // 根本没进探测（见下方 closeTimes.CN 注释）；修复后即可实测 CN 的发布时刻。
      maxProbesPerWindow: Math.max(1, Math.min(20, num('EODHD_CLOSE_PROBE_MAX_PROBES', 12))),
      // 市场收盘时间（IANA 时区的本地时间，DST 由 Intl 自动换算）：
      // A股 15:00 / 港股 16:10 北京时间（Asia/Shanghai，服务器同 UTC+8）、
      // ASX 16:10 悉尼时间（Australia/Sydney，夏冬令时自动）。收盘判定与「当日 bar
      // 日期」都用对应 IANA 时区的本地日历日。商品现货不进探测（spot-daily 走商品刷新）。
      // 市场键 ≠ ticker 后缀时须由 pipeline.mjs 的 tickersInMarket 逆查覆盖（CN = .SS/.SZ）。
      // 市场级 maxProbes 可覆写该市场的窗口长度（缺省用 maxProbesPerWindow）。
      closeTimes: {
        // CN 窗口 = 16×30min = 收盘 +8h（15:00 → 23:00 北京）。比默认 12 长的理由：
        // ① A 股收盘比港股早 1h10m，同预算下窗口结束也早 1h10m（21:00 vs 22:10）——
        //    没有理由让 A 股的探测覆盖比港股短；
        // ② CN 的发布时刻**从未被本站实测**（前该市场从未被探测覆盖，见
        //    pipeline.mjs tickersInMarket 注释），而港股实测晚至 ~5h 才发布；在拿到
        //    CN 实测发布时刻前，宁可多留余量（bar 出现即停，早发布的轮次零调用）。
        // 成本：CN 缺当日 bar 时每轮最多 299 calls（EODHD 包月不按量计费）；实测发布
        // 时刻可从部署后日志 `eod close probe [CN …]` 行的 new bars 跳变读出，届时若
        // 确认早于 21:00 可把 maxProbes 收紧回 12。
        CN: { iana: 'Asia/Shanghai', closeHour: 15, closeMinute: 0, maxProbes: 16 },
        HK: { iana: 'Asia/Shanghai', closeHour: 16, closeMinute: 10 },
        AX: { iana: 'Australia/Sydney', closeHour: 16, closeMinute: 10 },
      },
    },
  },

  // ── 商品现货新源（档 2-4：LBMA 贵金属 / FRED 天然气 / Yahoo 期货锚 /
  //    生意社扩展）——全部免费源，台账（server/commodity-spot-usage.json）仅作限速
  //    节流不省配额（模式同 eodhd 台账），上限是失控熔断器而非配额。
  //    用量口径：一次 extras 全量拉取 = 17 次上游请求（Mysteel 1 + 生意社 8 + FRED 2
  //    + 天然气 1 + LBMA 4 + Yahoo 2），各源 30min/24h 缓存；连续流量下缓存每 30min
  //    过期一轮 ≈ 820 请求/天（/api/spot 与 /api/spot/daily down 探测共用同一批
  //    fetcher 与缓存）——默认 2000 留 2.4 倍余量，正常运营永不触顶。回填脚本用
  //    bypassBudget 不设闸（一次性，手动任务不受预算门控同款语义）。
  commoditySpot: {
    dailyCallCap: Math.max(1, num('COMMODITY_SPOT_DAILY_CAP', 2000)),
    // 生意社并发上限（实施：/api/spot冷启串行 → 并发化）。
    // 口径：**硬上限**，只用于免费爬取源（生意社 uk prodetail 页，反爬二步握手）——
    // 9 品种串行冷启实测 9.6s（708–3042ms/品种），是 /api/spot 冷启 17.8s 的主项。
    // 一次全放（9 并发）违反「对上游礼貌节流」红线，故默认 3、并在旋钮层封顶 4
    // （env 覆盖也不能超过 4：这是本次划的红线，不是待调优的默认值）。
    sunsirsConcurrency: Math.max(1, Math.min(4, num('COMMODITY_SPOT_SUNSIRS_CONCURRENCY', 3))),
  },

  // ── SSE 进度通道 ──────────────────────────────────────────────────────
  sse: {
    maxClientsPerId: Math.max(1, num('BLUE_LINE_PROGRESS_CLIENTS_PER_ID', 3)),
    // 旧 /api/progress 与 v2 的 realtime.mjs 完全分账：这些旋钮只约束旧任务进度流。
    globalMax: Math.max(1, num('BLUE_LINE_PROGRESS_GLOBAL_MAX', 100)),
    perIpMax: Math.max(1, num('BLUE_LINE_PROGRESS_PER_IP_MAX', 12)),
    heartbeatMs: Math.max(100, num('BLUE_LINE_PROGRESS_HEARTBEAT_MS', 15_000)),
    maxBufferedBytes: Math.max(1024, num('BLUE_LINE_PROGRESS_MAX_BUFFERED_BYTES', 1_000_000)),
  },

  // ── AI 预测虚拟盘──
  // server/portfolio.mjs 记账引擎规则常量集中处；纯代码、零 LLM、零随机，
  // 高峰照常（不受 autoBudgetGate / isDeepseekPeakHours 影响——非 LLM 维护区语义）。
  // enabled=false 即停（cron 挂钩早退， 回滚路径）；存量账本保留可查。
  // 派生约束：maxPositions × budget = initial_cash（P7 五仓上限显式化）；改一个需同步另一个。
  portfolio: {
    enabled: on('PORTFOLIO_ENABLED', true),
    // 方向闸（硬编码绝对概率 0.65 → **当日相对分位 P72**；同日晚二次
    // **并列全收 → 严格前 k**。语义 = 当日每市场每方向每 generation_version 层
    // **取前 (1−P) 名**：候选池 = 通过全部前置过滤（宇宙/市场域/bars/t0/F1）且 probability
    // 有限的行；层内按 probability 降序取前 k = max(1, ceil((1−P)×层大小)) 名，并列按
    // (created_at 升序, id 升序) 破（**排名式**——首版「probability ≥ 第 k 名」阈值式并列全收，
    // 实测放行率 48–65%，故改）。分位按池内相对位置取值：模型概率刻度整体漂移（旧 0.65 闸达标率
    // 09-10 起跌到 1~3 条/日）不再把候选池冻死；P72 ≈ 复刻 legacy 口径 28.2% 的放行率，
    // 但不依赖任何绝对刻度。
    // 实现单一真源：server/portfolio.mjs buildProbabilityGate（filterSignals与悬置判定共用）。
    // ⚠ **跨端耦合（记，产品规划部复核发现）**：本旋钮的派生值 `1 − candidatePercentile`
    // 以百分比形式**硬编码在两句用户可见文案里**（两句都只写数字「排名前 28%」、不引用本常量）：
    //   ① src/modules/present/components/portfolio/VirtualPortfolioBar.tsx:168（A 主盘 tooltip）
    //   ② src/modules/present/components/portfolio/VirtualPortfolioPanel.tsx:1007（「口径说明」折叠项）
    
    // **改本值必须同步改那两处**，否则 UI 立刻变成假陈述（旋钮改成 0.5 而页面仍写 28%），
    // 且**没有任何机检能发现**（前端不消费本值、verify-ui 无从比对）。这正是「同一事实多处、
    // 改一处另一处静默失真」的形态，故此处显式标注同步点；更强解法（该数字随契约到达前端、
    // UI 渲染之，而非两端各写一份）已记技术债
    // ——与「根因 1｜口径入契约」同源，合并排期，本处只做注释式兜底。
    candidatePercentile: Math.max(0, Math.min(1, num('PORTFOLIO_CANDIDATE_PERCENTILE', 0.72))),
    // 一键回滚（原口径）：设了 PORTFOLIO_CONFIDENCE_MIN 环境变量 → 本值非 null →
    // buildProbabilityGate 走绝对阈值分支（probability ≥ confidenceMin），candidatePercentile 被忽略；
    // 未设（默认 null）→ 走上面的当日分位。判据 = 本值是否显式给出（两条路径互斥，改端口径不变）。
    // ⚠ 走本分支（回滚）前先读
    // ——届时两句 UI 文案（VirtualPortfolioBar.tsx:168 / VirtualPortfolioPanel.tsx:1007 的「排名前 28%」）即成假陈述，须同步改。
    confidenceMin: num('PORTFOLIO_CONFIDENCE_MIN', null),
    freshnessDays: Math.max(1, num('PORTFOLIO_FRESHNESS_DAYS', 3)),    // 候选新鲜窗口（T0 ≥ asOf − N 天）
    budget: Math.max(1, num('PORTFOLIO_BUDGET', 20000)),    // 每笔计划投入
    maxPositions: Math.max(1, num('PORTFOLIO_MAX_POSITIONS', 5)),      // P7 最大持仓数（= 五仓）
    // 最小有效仓位闸：当日共享现金池剩余
    // cash < minSleeveFraction × budget → skip partial-sleeve-cash（诚实跳过、不建残仓）。
    // 阈值基数 = budget（袖套名义额），不是 min(BUDGET, cash)——后者在 cash < BUDGET 时
    // 阈值随 cash 缩水（cash < 0.5×cash 恒 false，闸门退化永不触发）。0.5 = 半个袖套
    // （默认 20000 → 10,000）；设 0 即关闭本闸（仅用于隔离测试/回滚）。
    minSleeveFraction: Math.max(0, Math.min(1, num('PORTFOLIO_MIN_SLEEVE_FRACTION', 0.5))),
    exitHorizon: Math.max(1, num('PORTFOLIO_EXIT_HORIZON', 5)),        // 出场 = 基线 bar 后第 N 根
    bTriggerWindow: Math.max(1, num('PORTFOLIO_B_TRIGGER_WINDOW', 3)), // B1 观察窗口 T1-T3
    // 顺延滑窗上限（= 最大 horizonDays）。**口径变更**：判据从「bar 计数」
    // 改为「自然日」——停牌票无新 bar 时旧口径永不超窗（僵尸 waiting 无限续）。
    // dataGapMaxDays = 新真源；dataGapMaxBars 保留为兼容回落（同值，同按自然日解释）。
    dataGapMaxDays: Math.max(1, num('PORTFOLIO_DATA_GAP_MAX_DAYS', 21)),
    dataGapMaxBars: Math.max(1, num('PORTFOLIO_DATA_GAP_MAX_BARS', 21)),
    // AC-13 周指标三档（已批准口径，核对 —— 周均N≥2即显示，N=1才是「—」）：
    //   metricMinWeeksMean = 显示下界（N<2 → 「数据积累中（样本不足）」null；N≥2 显示几何均值）
    //   metricMinWeeksAnnual = 年化【正常显示】阈值（N≥8 显示年化；4≤N<8 为「外推带」——
    //     显示几何 + extrapolated:true + note「外推自 N 周」，见 computeWeekRates 注释）。
    metricMinWeeksMean: Math.max(1, num('PORTFOLIO_METRIC_MIN_WEEKS_MEAN', 2)),
    metricMinWeeksAnnual: Math.max(3, num('PORTFOLIO_METRIC_MIN_WEEKS_ANNUAL', 8)),
    // ── 账本新鲜度告警阈值─────────────────────────────
    // 背景：模拟盘 asOf 停在 10-06 三天而页面照常渲染（无任何「数据过期」提示），用户
    // 是唯一发现者。判据见 portfolio.mjs auditPortfolioFreshness（**只读、零 LLM**）：
    //   staleLedgerDays = 基准轴上有 N 个已收盘交易日未入账 ⇒ **记账引擎停了**
    // （cron 被僵尸行挡死 / portfolio tick 抛错）。默认 2：轴上有今天（未收盘，闸
    //     正常拦下）时滞后恒为 ≤1，判 2 才不会把每天的正常盘中状态当故障。
    //   staleAxisDays = 轴自身 N 个自然周内没有新 bar ⇒ **行情源没在供数**
    // （Yahoo 429即此类）。默认 4：容忍单市场长假（CN 国庆/春节、
    //     HK 春节连着周末），CN 另走权威休市表折算，不误报。
    staleLedgerDays: Math.max(1, num('PORTFOLIO_STALE_LEDGER_DAYS', 2)),
    staleAxisWeekdays: Math.max(2, num('PORTFOLIO_STALE_AXIS_WEEKDAYS', 4)),
    // 市场推进**连续**失败几个 tick 才告警（默认 3 ≈ 3 分钟）：单次网络抖动不打扰，
    // 真故障（行情源 429/断供）在几分钟内就喊出来——港股正是每 tick 抛
    // 一次却只写日志，三天无人知。
    advanceFailAlertTicks: Math.max(1, num('PORTFOLIO_ADVANCE_FAIL_ALERT_TICKS', 3)),
  },

  // ── 读端点 IP 窗口限流（[次数, 窗口毫秒]）─────────────────────────────
  rate: {
    adminCheck: [num('RATE_ADMIN_CHECK', 20), 60_000],       // 管理员令牌校验（防爆破）
    analytics: [num('RATE_ANALYTICS', 90), 60_000],          // 访客埋点
    feedback: [num('RATE_FEEDBACK', 5), 10 * 60_000],        // 反馈提交
    magic: [num('RATE_MAGIC', 10), 10 * 60_000],             // magic request/consume 各自独立 IP 桶
    digest: [num('RATE_DIGEST', 3), 10 * 60_000],            // 手动周报（IP + 账号双闸）
    health: [num('RATE_HEALTH', 120), 60_000],               // 健康面（含轮询，宽松）
    records: [num('RATE_RECORDS', 60), 60_000],              // 裁决总账本（另有短 TTL）
    storyRead: [num('RATE_STORY_READ', 120), 60_000],        // story events/stats 各 IP 桶
    watchlists: [num('RATE_WATCHLISTS', 60), 60_000],        // watchlist 写入
    brief: [num('RATE_BRIEF', 30), 60_000],                  // 晨报读取
    progress: [num('RATE_PROGRESS', 20), 60_000],            // SSE 进度流
    ogimage: [num('RATE_OGIMAGE', 45), 60_000],              // og:image 抓取
    quotes: [num('RATE_QUOTES', 80), 60_000],                // 行情
    macro: [num('RATE_MACRO', 60), 60_000],                  // 宏观日历（只读DB + 24h缓存，60/分宽松）
    stockMarket: [num('RATE_STOCK_MARKET', 60), 60_000],     // 个股日线数据
    layerSignals: [num('RATE_LAYER_SIGNALS', 60), 60_000],   // 个股五层归因信号（纯 DB 只读 + 指数日线 6h 缓存，60/分宽松）
    sectors: [num('RATE_SECTORS', 30), 60_000],              // 板块层（宏观内容补强，进程内5分钟缓存，30/分足够）
    regime: [num('RATE_REGIME', 30), 60_000],                // 今日市场环境（多源聚合 + 60s缓存，30/分）
    maSignals: [num('RATE_MA_SIGNALS', 60), 60_000],         // 并购动机信号（纯 DB 只读，零 LLM，60/分宽松）
    motiveReview: [num('RATE_MOTIVE_REVIEW', 20), 60_000],   // 并购动机综述（GET 复用 maSignals 桶；POST 生成一行一次 LLM，20/分）
    projectProfile: [num('RATE_PROJECT_PROFILE', 60), 60_000], // 项目档案（深研底座，纯 DB 只读，60/分宽松）
    peerTable: [num('RATE_PEER_TABLE', 60), 60_000],          // 可比公司表（同款纯读）
    supplyDemand: [num('RATE_SUPPLY_DEMAND', 60), 60_000],    // 行业供需面板（同款纯读）
    // logo 静态小图独立桶（追加）：前端 IO 门控后单列表突发仍可能超
    // 60/分（实测 55 并发出 10×429）——logo 是 30 天缓存的静态小图，突发量大但无害。
    logo: [num('RATE_LOGO', 300), 60_000],                   // 公司 logo
    v2: [num('RATE_V2', 180), 60_000],                       // v2 资源化读接口（宽松）
    // /api/state 独立桶：本端点是全站最贵的响应，
    // 而**此前完全没有限流**（全站唯一漏网的重量级读口）——单核下每次 GET 要付
    // 序列化 + gzip（缓存后已从 ~596ms 降到 ~20ms，见 index.mjs 的 respCache），
    // 但无限流仍意味着几个匿名并发就能把 SSE 心跳/健康面/cron tick 堵在事件循环后面。
    // 60/分/IP：正常访客是「首屏一次 + 每 60s 轮询一次」≈ 2/分，留足 30× 余量；
    // 带 If-None-Match 的 304 轮询同样计入（它虽不序列化体，但仍要走投影与哈希）。
    state: [num('RATE_STATE', 60), 60_000],
    v2Stream: [num('RATE_V2_STREAM', 120), 60_000],          // v2 SSE 长连接（握手低频，放宽避免多标签误限）
    portfolio: [num('RATE_PORTFOLIO', 60), 60_000],          // 虚拟盘读端点（纯 DB 只读组装，同含 60/分档）
    forecastHitHistory: [num('RATE_FORECAST_HIT_HISTORY', 60), 60_000], // 命中率时间轴（纯 DB 只读聚合，60/分宽松）
  },

  // ── 任务队列租约 / 僵尸行回收（静默停摆治本）─────────────────
  // 事故：22:31 的 cron tick 在 finally 里 finishTask 撞 SQLITE_BUSY
  // （worker 大批量写库争锁），UPDATE 没落地 ⇒ task_queue 留下一行**永久 running**；
  // 之后每分钟的 tick 都在 beginTask 处被 TASK_ALREADY_RUNNING 静默挡回（不写日志、
  // 不告警），整条数据管线停摆 ~72 小时而站点 200、健康面全绿。
  // 三件套治本（本组是旋钮；语义与调用点见 server/task-queue.mjs 头注释）：
  //   ① finishTask 遇锁**退避重试且绝不抛**（finally 里抛会连累调用方 + 吞掉真实结果）；
  //   ② 长任务**续租**（startTaskLease 心跳），租约过期即视为认领者已死 ⇒ 下个 tick 前
  //      reclaimStaleTasks 把僵尸行判 interrupted，管线自愈（原来只有重启进程才清）；
  //   ③ 挡回**落日志 + 超时告警**，不再静默。
  // leaseMs 必须 > heartbeatMs（否则正常长 tick 会被自己回收——renewTaskLease 里有断言）。
  taskQueue: {
    leaseMs: Math.max(60_000, num('TASK_QUEUE_LEASE_MS', 10 * 60_000)),          // 每次认领/续租的有效期
    heartbeatMs: Math.max(30_000, num('TASK_QUEUE_HEARTBEAT_MS', 3 * 60_000)),   // 续租间隔（≈ leaseMs/3）
    legacyStaleMs: Math.max(60_000, num('TASK_QUEUE_LEGACY_STALE_MS', 6 * 3600_000)), // 无租约老行（本机制上线前的存量）的兜底回收阈值
    blockedLogMs: Math.max(10_000, num('TASK_QUEUE_BLOCKED_LOG_MS', 10 * 60_000)),    // 被同名任务挡回时的日志节流
    blockedAlertMs: Math.max(60_000, num('TASK_QUEUE_BLOCKED_ALERT_MS', 30 * 60_000)), // 连续被挡超过此时长 ⇒ 告警
    // finishTask 遇 SQLITE_BUSY 的重试间隔（首项 0 = 立即重试）。**注意**：单次 UPDATE 自身
    // 还有 busy_timeout=15s 的锁等待，故本序列是「同步阻塞事件循环」的上界，别调太长。
    finishRetryDelaysMs: [0, 1000, 4000],
  },

  // ── 告警 ──────────────────────────────────────────────────────────────
  alerting: {
    minIntervalMs: num('BLUE_LINE_ALERT_MIN_INTERVAL_MS', 15 * 60_000), // 同类告警最小间隔（防轰炸）
    throttleMax: Math.max(16, num('BLUE_LINE_ALERT_THROTTLE_MAX', 2048)),
    throttleTtlMs: Math.max(1000, num('BLUE_LINE_ALERT_THROTTLE_TTL_MS', 24 * 3600_000)),
  },

  // ── 信源/管线心跳────────────────────────────
  // 监控真源 = server/heartbeat.mjs（cron 内调用 + `node server/heartbeat.mjs` 独立 timer
  // 双路径）。告警未恢复前每天重报（SPOT-AU 停更 45 天只响一次的根因修复）；
  // 专题事件流阈值自适应（历史中位间隔 ×2，夹 3~30 天）——低产品种不误报。
  heartbeat: {
    enabled: on('HEARTBEAT_ENABLED', true),
    checkIntervalMs: Math.max(60_000, num('HEARTBEAT_CHECK_INTERVAL_MS', 15 * 60_000)), // cron 内调用节流
    summaryHour: Math.min(23, Math.max(0, num('HEARTBEAT_SUMMARY_HOUR', 8))),           // 每日健康摘要本地小时
  },

  // ── 数据新鲜度────────────────────────
  // 线上 cron 永久关闭是**刻意的工作流**（生产数据由本地验证后上传），但停摆一度
  // 61 小时完全不可见。本组是「把停摆变成告警」的阈值，按 `last_refreshed_ms`
  // （真实内容刷新）而非 `savedAt`（任何写库都刷新，会永远报绿）判定 —— 见 freshness.mjs 头注释。
  // 36h：跨一个昼夜仍无更新即提醒（保守）。72h：首页已会出现明显过期内容。
  freshness: {
    warnAfterHours: num('BLUE_LINE_FRESHNESS_WARN_HOURS', 36),
    criticalAfterHours: num('BLUE_LINE_FRESHNESS_CRITICAL_HOURS', 72),
  },

  // ── 计量/计价（余额跑道展示用，非限流）────────────────────────────────
  metering: {
    usdCny: num('BLUE_LINE_USD_CNY', 7.2),
    serverMonthlyCny: num('BLUE_LINE_SERVER_MONTHLY_CNY', 56),
    // mediastack 已退订（确认）：默认 0 = 不计入固定日成本/余额跑道（幻影成本
    // 曾让预算门控比真实成本更紧、跑道天数被低估 ~¥5.8/天）。若未来复订，显式设
    // MEDIASTACK_MONTHLY_USD=<月费> 即恢复计入（metering.mjs 按 >0 判断）。
    mediastackMonthlyUsd: num('MEDIASTACK_MONTHLY_USD', 0),
    domainYearlyCny: num('BLUE_LINE_DOMAIN_YEARLY_CNY', 18),
    timezone: process.env.METER_TIMEZONE ?? 'Australia/Melbourne', // 用量按该时区本地日期归零
  },

  // ── v2 SSE 长连接准入（并发闸）─────────────────────────
  // 与 rate.v2Stream（120/min/IP）**正交**：那个管「握手多快」（IP 窗口计数），这个管
  // 「同时占几条连接」——单 IP 可以 30 秒握手 120 次然后长期持有，频率闸拦不住。
  // 全局上限原为 realtime.mjs 硬编码 50（违反旋钮集中纪律 + 实测第 51 个订阅者吃 429
  // 后 v2 页静默停更，见 tech-debt）；其实测回收只靠心跳写失败，且拒绝/回收全程无日志。
  // 选「双闸 + 抬高」：全局 4×（200）留余量，每 IP 24 是宽松档——国内移动网 CGNAT
  // 常见（一个出口 IP 背后是多用户），per-IP 设小会误伤真实用户；24 同时把单 IP
  // 独占压到全局的 12%。两数皆旋钮，按线上实测再调。
  v2StreamClients: {
    globalMax: Math.max(1, num('V2_STREAM_GLOBAL_MAX', 200)),      // 全局并发连接上限
    perIpMax: Math.max(1, num('V2_STREAM_PER_IP_MAX', 24)),        // 每 IP 并发连接上限
    heartbeatMs: Math.max(5_000, num('V2_STREAM_HEARTBEAT_MS', 15_000)), // 心跳间隔（回收死客户端的唯一探针）
    // 背压回收：客户端不读、帧在 socket 缓冲里堆到该字节数 → 判死并回收（防「半死」
    // 连接靠 TCP 超时才释放，槽位被占数分钟）。1MB 对 SSE 帧量级 = 客户端已严重卡死。
    maxBufferedBytes: Math.max(64 * 1024, num('V2_STREAM_MAX_BUFFERED_BYTES', 1_000_000)),
  },
}
