// 命中率时间轴：GET /api/forecast/hit-history?market=&bucket=
//
// 数据源 forecast_events（账本次一真源）：只取已裁决的 hit|miss 行——命中率口径与站内
// 账本（src/modules/present/components/ForecastLedger.tsx / server/db/access.mjs forecastRecordsByStory）
// 完全一致：
//   · pred_type='result'（calendar 日历事实零 alpha 不进账本；review_remove 档案行同样排除）
// · 被替换（superseded）行**计入**（被替换的预测也算战绩）——
// 被替换行到期仍裁决（口径，pipeline.gradeSupersededPriceRows），其 verdict 与活跃行
//     同权进命中率。此前按 superseded_at IS NULL 排除，导致「AI 改口之前的预测」整批
//     不进账本、用户看到的战绩恒空（命中 0 · 未中 0）。
//     ⚠ 口径含入的只是**已裁决**的被替换行：本查询 `verdict IN ('hit','miss')` 天然只取
//     已裁决行——未裁决的被替换行（软删 ≠ 待验证）不产生条目，故放开过滤不改时间轴分母
//     以外的任何语义。**事件类被替换行不裁决**（走 LLM 裁决，成本另议，本次范围外）：
//     它们 verdict 恒 NULL → 同样不进本端点。
//   · 命中率 = hit ÷（hit + miss）；partial / unverifiable 不进分母（因此不在本端点出现）
//   · 全站口径 n = hit + miss（可证实数），与账本页「31/56」同分母定义
//
// 时间轴口径：按预测的**真实到期日**分桶——回答「预测何时见分晓」，与裁决时间（verdict_at）
// 解耦（裁决有滞后，按裁决时间分桶会把同一批到期预测摊到多周）。
// 锚 = `forecast_events.actual_date`（v31）= 该行裁决**实际锚定的那根到期 bar**
// 的 actualDate，且该 bar 必须已收盘——pipeline.closedIndexBars 守卫）。此列落地前只能退用
// `date`，而 price 行的 date 是**生成日**——本注释曾写「按到期日（forecast_events.date）分桶」，
// 实现从未一致（勘误：7ddd78d 收 kind='price' 后从「事件/价格混口径」变成
// 「纯生成日」，尾部由此瘪掉—— 仅 6 条，按真实到期日为 270 条）。
// 回落：actual_date 为 NULL（存量未回填 / note 不可解析 / 未来新写路径漏写）→ 按 date 入桶，
// 并计入响应 `undated` 如实透出（不静默换口径，也不把该行丢出分母——分母必须与同屏涨跌账本
// 表头恒等）。库无 actual_date 列时 `undated` 字段整体缺席（未迁移库形状与迁移前逐字一致）。
//
// 市场映射（story_id → 桶）：个股 story id 由 stockStoryId 生成（`stock-<slug>-<后缀>`，
// 后缀 = 原 ticker 的市场后缀小写去点），故取末段即可：
//   ss/sz → cn，hk → hk，ax → ax
// commodity-*（商品）/ IDX-*（指数）/ MACRO-*（宏观）与无市场后缀的美股（如 stock-aapl）
// 一律归 'other'——只在 market=all 出现，**不细分**（细分市场只含个股，与前端
// v2 categoryOfStory 的 hk/ax/cn/commodity 四分类口径同源但更窄：这里只切三地个股）。
//
// 只读、零 LLM、零写库；行数 = 已裁决预测数（当前量级 10¹-10²，JS 分组足够）。
//
// 基率对照（baseRate）：命中率是「便宜的」——单边行情里喊 up 自然命中率高，
// 所以每个桶另给同期市场基准（本市场指数）的累计涨跌幅做参照（「本周 my call 60%，
// 同期沪深300 +4%」）。口径：
//   · 窗口 = 桶覆盖的日期区间（bucket=week 取 ISO 周周一~周日；bucket=day 取当日）。
//   · baseRate = 窗口起点**前一交易日**收盘 → 窗口终点（区间内最后一个交易日）收盘的
//     累计涨跌幅。锚点取严格早于窗口起点的最后一根 bar——若取「≤窗口起点」，日桶
//     （start=end）会拿到与终点同一根 bar，涨跌幅恒 0（无信息）；周桶则漏掉周一当天。
//   · market=all 恒 null：混合了 other（美股/商品/指数/宏观），凑一个基准是假对照，
//     诚实优先（前端打「—」）；other 桶同理。
//   · 基准查询失败 → 该桶 null + console.warn，绝不让端点 500。
// · 基准指数路由与站内既有单一真源同源（portfolio.mjs PF_BENCHMARK_SOURCES、
//     hk=Yahoo ^HSI（注册表 priceSymbol）、cn=EODHD CSI300.INDX（Yahoo 000300.SS 无历史，
// 实测全 range 1 根 bar）、ax=EODHD AXJO.INDX。
//     零新增数据源、零新增依赖；6h 进程缓存（同裁决/layer-signals 的 indexBarsCache 精神），
//     失败另设 5min 短冷却防匿名轮询把上游打穿。

import { fetchYahooChart5y } from '../collect/quotes.mjs'
import { fetchEodIndexBars } from '../collect/eodhd.mjs'
import { LIMITS } from '../../shared/limits.mjs'

export const HIT_HISTORY_MARKETS = ['all', 'cn', 'hk', 'ax']
export const HIT_HISTORY_BUCKETS = ['week', 'day']
/** 小样本阈值：n < 该值的桶仍给 rate，但打 small 标记（前端「样本少」标注用）。 */
export const HIT_HISTORY_SMALL_N = 5

const MARKET_BY_SUFFIX = { ss: 'cn', sz: 'cn', hk: 'hk', ax: 'ax' }

/** story_id → 市场桶（'cn' | 'hk' | 'ax' | 'other'）。 */
export function marketOfStoryId(storyId) {
  const m = /^stock-.+-([a-z0-9]+)$/.exec(String(storyId ?? ''))
  return (m && MARKET_BY_SUFFIX[m[1]]) || 'other'
}

/** ISO 8601 周键（周一起算、含该周周四的年为周年）：'' → '2026-'。
 *  非日期串返回 null（调用方跳过，不产脏桶）。 */
export function isoWeekKey(dateStr) {
  const s = String(dateStr ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const d = new Date(`${s}T00:00:00Z`)
  if (!Number.isFinite(d.getTime())) return null
  const dow = d.getUTCDay() || 7 // 周一=1 … 周日=7
  d.setUTCDate(d.getUTCDate() + 4 - dow) // 移到本周四
  const isoYear = d.getUTCFullYear()
  const yearStart = Date.UTC(isoYear, 0, 1)
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7)
  return `${isoYear}-W${String(week).padStart(2, '0')}`
}

const round4 = (x) => Math.round(x * 10_000) / 10_000

/** 桶数上限归一：调用方可按视口传 maxBuckets（= 渲染策略，前端知道
 *  自己的宽度），未传/非法 → 用 LIMITS.forecast.hitHistoryMaxBuckets（= payload 安全网）。
 *  钳 [2, 5000]：下限防「maxBuckets=0/1 → 空响应」这类静默失效（真触发也只是回落周桶，
 *  不丢数据）；上限防误传天文数字让回落永不触发。 */
function normalizeMaxBuckets(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return LIMITS.forecast.hitHistoryMaxBuckets
  return Math.max(2, Math.min(5000, Math.round(n)))
}

/** 生成版本列探测：未迁移库/内存夹具没有 generation_version
 *  列 → 响应形状与迁移前**逐字节一致**（老调用方/老测试零感知）。 */
function hasGenerationVersion(db) {
  try {
    return db.prepare(`PRAGMA table_info(forecast_events)`).all().some((c) => c.name === 'generation_version')
  } catch { return false }
}

/** 真实到期日列探测（v31）：未迁移库/内存夹具没有 actual_date 列 →
 *  行行回落 date（生成日，迁移前口径）且响应不含 undated 字段（形状与迁移前一致）。 */
function hasActualDate(db) {
  try {
    return db.prepare(`PRAGMA table_info(forecast_events)`).all().some((c) => c.name === 'actual_date')
  } catch { return false }
}

/** 分桶锚日 = 该行裁决真正锚定的到期 bar 日期（actual_date）。
 *  缺失/非法（存量未回填、note 不可解析、事件行列概念恒空）→ 回落 date（生成日，旧口径）
 *  并标记 fellBack（调用方计入 undated 如实透出，不静默换口径、也不把行丢出分母）。
 *  两种来源都不可用（date 非法，理论不可达：列 NOT NULL）→ null（该行不进桶）。 */
function bucketDayOf(row, withActualDate) {
  if (withActualDate) {
    const a = String(row.actual_date ?? '').slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(a)) return { day: a, fellBack: false }
  }
  const d = String(row.date ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? { day: d, fellBack: true } : null
}

/**
 * 按到期日分桶的命中率时间轴。
 *
 * 版本分层透出（「账本可复算」三件套）：**不默认分层**——
 * buckets/total 的口径与形状完全不变（命中率仍是 hit ÷ (hit+miss)，跨版本合计）；
 * 另给 versions 汇总字段（按 forecast_events.generation_version 分组的 n/hits/rate，
 * NULL → null = legacy），供前端后续「按版本看命中率」与审计分层，前端当前不消费。
 * 列不存在（未迁移库）→ 该字段整体缺席，响应形状与迁移前一致。
 * @param db node:sqlite DatabaseSync（规范化库；调用方保证 usingNormalized）
 * 分桶锚（v31，见头注释）：actual_date 优先、缺失回落 date 并计入 undated。
 * 桶粒度自适应：日桶数 > maxBuckets 时回落周桶 + 透出 bucketFallback
 * （不静默截断，见函数内注释）。
 * 版本分层：versions[].pending = 该版本已生成未裁决条数（n 仍只含
 * 已裁决 → Σ n ≡ total.n 不破）；顶层 currentVersion = LIMITS.forecast.generationVersion。
 * @param {{ market?: 'all'|'cn'|'hk'|'ax', bucket?: 'week'|'day', maxBuckets?: number }} opts
 * @returns {{ market, bucket, smallThreshold, buckets: Array, total: { n, hits, rate },
 *            undated?: number, bucketRequested?: string, bucketFallback?: object,
 *            versions?: Array<{version, n, hits, rate, pending}>, currentVersion?: string }}
 */
export function hitHistoryBuckets(db, { market = 'all', bucket = 'week', maxBuckets } = {}) {
  // macro（v0.4 `/api/forecast/hit-history` 只返回kind='event'）：
  // 口径切换由调用方传 kind 决定，**默认仍是 'price'**——full 模式/既有测试逐字节不变。
  // 事件行的 date 语义是"预计发生日"（不写 actual_date），分桶天然按 date 走，
  // market 归属多为 other/all；baseRate（市场基准涨跌）对事件账本无意义，见 withBaseRates。
  const kindFilter = 'event'
  const withVersion = hasGenerationVersion(db)
  const withActual = hasActualDate(db)
  // 被替换行计入：不再过滤 superseded_at——`verdict IN ('hit','miss')`
  // 已保证只取已裁决行，未裁决的被替换行（软删 ≠ 待验证）天然不在内。放开当天实测
  // 「被替换 AND 已裁决」= 0 行（存量回溯裁决是随本次另行执行的一次性脚本），故本次
  // 数值面零变化；此后被替换行到期裁决即自然计入（时间轴按真实到期日 actual_date 分桶——
  // 被替换行与活跃行同写该列，见 pipeline.writeSupersededVerdict）。
  // kind='price'：**本端点只出涨跌预测时间轴**——与前端标题
  // （ForecastLedger.tsx 硬编码「涨跌预测 · 命中率时间轴」）与其挂载位置（涨跌预测半栏、
  // 紧贴涨跌表头）对齐。此前 WHERE 只有 pred_type='result'、**没有 kind 过滤** → 事件类
  // 已裁决行（LLM/代码裁决的 hit/miss）混进分母，与正上方的涨跌表头同屏两个命中率
  // （QA 实测：cn 表头 65/183 vs 时间轴 65/185、hk 57/161 vs 59/167、au 39/103 vs 41/106、
  // all 177/496 vs 182/508）。选 (a) 加 kind 过滤而非 (b) 改标题为「综合（事件+涨跌）」：
  // · 消费者普查：`hitHistoryBuckets` 的**生产消费点只有一处**——
  //     `/api/forecast/hit-history`（index.mjs:1503，经 hitHistoryWithBaseRates）；前端只有
  //     HitRateTimeline 一个组件读它，且被摆在涨跌半栏、标题写死「涨跌预测」；另有 2 个测试
  //     import 它（本文件同目录的 test-forecast-hit-history / test-hit-history-norm）。
  //     `versions` 字段仅本端点透出、前端未消费（grep：src/ 无 versions 读取）。故收紧口径
  //     **不牵连任何其他消费点的数字**（审计脚本只按注释引用本函数，不调用）。
  //   · 表头（`meta.ledgerTotals`/`record.price`，见 access.LEDGER_POPULATION_WHERE）本就按
  //     kind 拆账；时间轴是「涨跌半栏」的趋势视图，混入事件行既与标题矛盾、也让同屏两数打架。
  //   · (b) 要动 src/（禁改）+ 会把「综合」图搬出涨跌栏，属信息架构变更，非本次可裁。
  // 收紧后：时间轴 total 恒等于同市场涨跌账本（hit+miss）——回归锚见 test-forecast-hit-history。
  //
  // 分桶口径修正（v31 actual_date）：此前按 `date` 分桶——但 price 行的 date
  // 是**生成日**（角色文档「已知债务：price 行 date=生成日（不是到期日）」），头注释却写
  // 「按到期日分桶」：文档与实现从未一致（7ddd78d 收 kind='price' 后从「事件/价格混口径」
  // 变成「纯生成日」，尾巴因此瘪—— 只剩 6 条，而按真实到期日是 270 条）。
  // 现按 actual_date（裁决实际锚定的那根到期 bar 日期）分桶，与头注释口径终于一致。
  const rows = db.prepare(`
    SELECT story_id, date, verdict${withActual ? ', actual_date' : ''}${withVersion ? ', generation_version' : ''}
    FROM forecast_events
    WHERE pred_type = 'result' AND kind = ?
      AND verdict IN ('hit','miss') AND date IS NOT NULL AND date <> ''`).all(kindFilter)
  // 生成未裁决：`versions[].pending` 的数据源 = **该版本下
  // `verdict IS NULL` 的全部 price 行**（口径按字面：未裁决，**含被替换未裁决行**——
  // 口径③ 下被替换行到期仍裁，此刻它们确实是「已生成、还没出成绩」）。
  // ⚠ 与账本表头「待验证」的口径**不同**（表头 = access.LEDGER_POPULATION_WHERE 的活跃未裁决，
  // 排除被替换未裁决行）——本字段的标签是「· 已生成 N 条」（生成侧事实），不是「待验证」；
  // 两处数不可直接比，注释在此写明，防日后有人拿它去对表头。
  // market 过滤与已裁决侧同款（在 JS 里按 story_id 归属过滤，两边同一份过滤）。
  // 此前 versions 只由已裁决行分组得出 → 「现行机制尚无成绩」时 pending 不可见（库里 154 条
  // 非空 generation_version 的未裁决 price 行在块内完全隐身），前端的「· 已生成 N 条」不可达。
  const pendingRows = withVersion
    ? db.prepare(`
        SELECT story_id, generation_version FROM forecast_events
        WHERE pred_type = 'result' AND kind = ? AND verdict IS NULL`).all(kindFilter)
    : []
  // 单次遍历：版本累计（已裁决 n/hits + 未裁决 pending）+ 分桶（按 effective bucket）。
  const vAcc = new Map()
  const pAcc = new Map()
  const acc = new Map()
  let undated = 0 // 无 actual_date → 回落 date（生成日）的行数：如实透出，不静默换口径
  const marketOk = (sid) => market === 'all' || marketOfStoryId(sid) === market
  const tally = (bucketKey) => (r, day) => {
    const period = bucketKey === 'day' ? day : isoWeekKey(day)
    if (!period) return
    const b = acc.get(period) ?? { n: 0, hits: 0 }
    b.n += 1
    if (r.verdict === 'hit') b.hits += 1
    acc.set(period, b)
  }
  const fillBuckets = (bucketKey) => {
    acc.clear()
    let und = 0
    const add = tally(bucketKey)
    for (const r of rows) {
      if (!marketOk(r.story_id)) continue
      const day = bucketDayOf(r, withActual)
      if (!day) continue
      if (day.fellBack) und += 1
      add(r, day.day)
    }
    return { undated: und, count: acc.size }
  }
  for (const r of rows) {
    if (!marketOk(r.story_id)) continue
    if (withVersion) {
      const key = r.generation_version ?? null
      const v = vAcc.get(key) ?? { version: key, n: 0, hits: 0 }
      v.n += 1
      if (r.verdict === 'hit') v.hits += 1
      vAcc.set(key, v)
    }
  }
  for (const r of pendingRows) {
    if (!marketOk(r.story_id)) continue
    const key = r.generation_version ?? null
    pAcc.set(key, (pAcc.get(key) ?? 0) + 1)
  }
  // 分桶 = 请求的粒度；桶数超上限（且请求的是日桶）→ **自适应回落周桶**并在响应里如实标注
  // 日桶无界（每交易日一桶）会永久增长，散点终将挤成一片（QA 实测点距
  // 跌破散点直径临界：375px ≈ 70 桶 / 1280px ≈ 127）。回落**不丢任何行**（同一份 rows、同一
  // 份过滤，只是粒度变粗）→ 两条恒等式（Σn ≡ total.n、total ≡ 账本涨跌半数）在回落前后都成立。
  // 上限来源：调用方按视口传 maxBuckets（渲染策略），未传则用 LIMITS.forecast.hitHistoryMaxBuckets
  // 安全网（只防无界）。绝不静默：回落时透出 bucketRequested + bucketFallback。
  const limit = normalizeMaxBuckets(maxBuckets)
  let effectiveBucket = bucket
  let bucketFallback = null
  if (bucket === 'day') {
    const dayPass = fillBuckets('day')
    if (dayPass.count > limit) {
      const weekPass = fillBuckets('week')
      effectiveBucket = 'week'
      bucketFallback = { reason: 'bucket-count-exceeds-max', requested: 'day', buckets: dayPass.count, maxBuckets: limit, effective: 'week', bucketsAfter: weekPass.count }
    }
    undated = dayPass.undated
  } else {
    undated = fillBuckets('week').undated
  }
  let cumN = 0
  let cumHits = 0
  const buckets = [...acc.keys()].sort().map((period) => {
    const { n, hits } = acc.get(period)
    cumN += n
    cumHits += hits
    return {
      period,
      n,
      hits,
      rate: n ? round4(hits / n) : null,
      cumN,
      cumHits,
      cumRate: cumN ? round4(cumHits / cumN) : null,
      small: n < HIT_HISTORY_SMALL_N,
      // 本函数是纯同步分组（无 IO）：baseRate 恒 null，由 hitHistoryWithBaseRates 填真值。
      // 字段恒在场，保证两种调用方拿到的桶形状一致（前端无需区分）。回落周桶后 baseRate
      // 语义自动切到「窗口 = 该 ISO 周」（bucketWindow 按周期形态解析，无需另改）。
      baseRate: null,
    }
  })
  // versions 汇总：已裁决（n/hits/rate）+ 已生成未裁决（pending）两个口径**分开**，
  // 绝不并入 n（Σ n ≡ total.n是前端的分版守卫恒等式，实测过）。
  // 键 = 两个累计表的并集（**pending-only 版本也出**——现行机制刚换号、尚无到期裁决时
  // 前端要显示「现行机制 · 已生成 N 条」，此前该形态不可达）。
  const versionKeys = new Set([...vAcc.keys(), ...pAcc.keys()])
  return {
    market,
    bucket: effectiveBucket,
    smallThreshold: HIT_HISTORY_SMALL_N,
    buckets,
    total: { n: cumN, hits: cumHits, rate: cumN ? round4(cumHits / cumN) : null },
    // 回落计数（v31）：无 actual_date → 按 date（生成日）入桶的行数。列不存在
    // （未迁移库）时本字段整体缺席（形状与迁移前一致，老测试/老调用方零感知）；
    // 正常库回填后应为 0，非 0 = 有行没锚到真实到期日（前端可不消费，审计/巡检看）。
    ...(withActual ? { undated } : {}),
    // 桶粒度回落：仅在真回落时出现（未回落时响应形状与迁移前逐字一致）。
    ...(bucketFallback ? { bucketRequested: bucket, bucketFallback } : {}),
    // 版本汇总（不默认分层，仅透出）：按 n 降序、同 n 按 version 名稳定排序。
    // pending = 该版本下**已生成未裁决**条数（账本 pending 同口径）；n 恒为已裁决口径。
    ...(withVersion
      ? {
          versions: [...versionKeys]
            .map((k) => {
              const v = vAcc.get(k) ?? { n: 0, hits: 0 }
              return { version: k, n: v.n, hits: v.hits, rate: v.n ? round4(v.hits / v.n) : null, pending: pAcc.get(k) ?? 0 }
            })
            .sort((a, b) => b.n - a.n || b.pending - a.pending || String(a.version).localeCompare(String(b.version))),
          // 现行生成口径版本号（真源 = LIMITS.forecast.generationVersion，与生成侧写入口径
          // 同一个常量）：前端据此精确标注「现行机制」行，不再靠「日期最新」猜。
          currentVersion: LIMITS.forecast.generationVersion,
        }
      : {}),
  }
}

// ── 基率对照（baseRate）：市场 → 基准指数 ────────────────────────────────────
// 与站内单一真源同码（见头注释）：hk=Yahoo ^HSI / cn=EODHD CSI300.INDX /
// ax=EODHD AXJO.INDX。market='all' 不在表内 → 恒 null（不取数、不打上游）。
export const BASE_INDEX_SOURCES = {
  hk: { name: '恒生指数', route: 'yahoo', symbol: '^HSI' },
  cn: { name: '沪深300', route: 'eodhd', symbol: 'CSI300.INDX' },
  ax: { name: 'S&P/ASX 200', route: 'eodhd', symbol: 'AXJO.INDX' },
}

const BASE_BARS_TTL_MS = 6 * 3600_000 // 成功缓存（指数日线一天一根，6h 足够）
const BASE_BARS_FAIL_TTL_MS = 5 * 60_000 // 失败短冷却（匿名轮询下别把上游打穿）
const baseBarsCache = new Map() // market → { at, bars: Array|null }

/** 清空基准日线进程缓存（测试注入缝；生产不调用）。 */
export function clearBaseBarsCache() {
  baseBarsCache.clear()
}

/**
 * 桶窗口 → 日期区间（含端点）。bucket='week' 按 ISO 周键（'2026- '）算周一~周日；
 * bucket='day' 即当日。非法 period 返回 null（调用方跳过，不产脏基率）。
 */
export function bucketWindow(period, bucket) {
  const s = String(period ?? '')
  if (bucket === 'day') {
    const d = s.slice(0, 10)
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? { start: d, end: d } : null
  }
  const m = /^(\d{4})-W(\d{2})$/.exec(s)
  if (!m) return null
  const year = Number(m[1])
  const week = Number(m[2])
  if (!(week >= 1 && week <= 53)) return null
  // ISO 周锚点：的周一 = 含 1 月 4 日那一周的周一（与 isoWeekKey 同口径，跨年可算）
  const jan4 = new Date(Date.UTC(year, 0, 4))
  const dow = jan4.getUTCDay() || 7 // 周一=1 … 周日=7
  const mondayW1 = jan4.getTime() - (dow - 1) * 86_400_000
  const startMs = mondayW1 + (week - 1) * 7 * 86_400_000
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10)
  return { start: ymd(startMs), end: ymd(startMs + 6 * 86_400_000) }
}

/**
 * 纯函数：窗口 [start, end] 的基准涨跌幅。
 * 锚点 = 严格早于 start 的最后一根 bar（窗口前一交易日收盘）；
 * 终点 = 不晚于 end 的最后一根 bar（窗口内最后一个交易日，当前周则截至最新可得）。
 * 任一缺失 / 锚点与终点同日（无区间）/ 收盘价非法 → null（诚实空态，不是 0）。
 * bars 需按日期升序（fetchBaseBars 已排序）。
 */
export function baseRateFromBars(bars, start, end) {
  if (!Array.isArray(bars) || !bars.length || !start || !end) return null
  let base = null
  let last = null
  for (const b of bars) {
    if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date ?? '')) || !Number.isFinite(b.close) || b.close <= 0) continue
    if (b.date < start) base = b
    if (b.date <= end) last = b
  }
  if (!base || !last || base.date >= last.date) return null
  return round4(last.close / base.close - 1)
}

/** 上游取数（route 分派；失败抛错，由 fetchBaseBars 统一降级）。 */
async function upstreamBaseBars(src) {
  if (src.route === 'yahoo') {
    const r = await fetchYahooChart5y(src.symbol)
    return r?.bars ?? []
  }
  const r = await fetchEodIndexBars(src.symbol)
  if (!r?.ok) throw new Error(r?.error ?? `EODHD 指数 ${src.symbol} 拉取失败`)
  return r?.bars ?? []
}

/**
 * 基准指数日线（升序 {date, close}）；6h 进程缓存，失败缓存 5min。
 * 任何上游/解析失败 → null + console.warn（端点据此把该市场所有桶的 baseRate 置 null）。
 * @param {string} market 'hk'|'cn'|'ax'（其余返回 null）
 * @param {{ _fetchBars?: (src: object) => Promise<Array> }} [opts] 测试注入缝
 */
export async function fetchBaseBars(market, { _fetchBars = upstreamBaseBars } = {}) {
  const src = BASE_INDEX_SOURCES[market]
  if (!src) return null
  const cached = baseBarsCache.get(market)
  const ttl = cached?.bars ? BASE_BARS_TTL_MS : BASE_BARS_FAIL_TTL_MS
  if (cached && Date.now() - cached.at < ttl) return cached.bars
  let bars = null
  try {
    const raw = await _fetchBars(src)
    bars = (Array.isArray(raw) ? raw : [])
      .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), close: Number(b?.close) }))
      .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close) && b.close > 0)
      .sort((a, b) => a.date.localeCompare(b.date))
    if (!bars.length) {
      bars = null
      console.warn(`[forecast-history] 基准指数日线为空（${market} ${src.symbol}）— baseRate 置 null`)
    }
  } catch (err) {
    bars = null
    console.warn(`[forecast-history] 基准指数日线拉取失败（${market} ${src.symbol}）：${err?.message ?? err} — baseRate 置 null`)
  }
  baseBarsCache.set(market, { at: Date.now(), bars })
  return bars
}

/** 桶周期列表 → Map(period → baseRate|null)。market 无基准（all/other）或周期空 → 空 Map。 */
export async function baseRatesForBuckets(market, periods, bucket, opts = {}) {
  const out = new Map()
  if (!BASE_INDEX_SOURCES[market] || !Array.isArray(periods) || !periods.length) return out
  const bars = await fetchBaseBars(market, opts)
  if (!bars?.length) return out
  for (const period of periods) {
    const win = bucketWindow(period, bucket)
    out.set(period, win ? baseRateFromBars(bars, win.start, win.end) : null)
  }
  return out
}

/**
 * 端点用入口：同步分桶 + 异步补基率。market='all' 或空桶直接返回（不碰网络）；
 * 基准失败时各桶 baseRate 保持 null（响应形状不变，绝不 500）。
 * @param {{ _fetchBars?: (src: object) => Promise<Array> }} [opts] 测试注入缝
 */
export async function hitHistoryWithBaseRates(db, { market = 'all', bucket = 'week', maxBuckets } = {}, { _fetchBars } = {}) {
  const out = hitHistoryBuckets(db, { market, bucket, maxBuckets })
  // 本端点只出事件账本；kind 随包下发供前端切文案。
  out.kind = 'event'
  // baseRate 的窗口解析按**生效**粒度走（out.bucket，回落周桶时即 ISO 周窗口）——
  // bucketWindow 按周期形态自解析，故此处无需分支。
  if (out.market === 'all' || !out.buckets.length) return out
  const rates = await baseRatesForBuckets(out.market, out.buckets.map((b) => b.period), out.bucket, _fetchBars ? { _fetchBars } : {})
  out.buckets = out.buckets.map((b) => ({ ...b, baseRate: rates.get(b.period) ?? null }))
  return out
}
