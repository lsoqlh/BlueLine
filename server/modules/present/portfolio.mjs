// server/portfolio.mjs — AI 预测虚拟盘（记账引擎）
//
// 唯一事实源
// 记账引擎 8 纯函数签名与规则（含 B 档「最谨慎的做多」：前收 < 区间下沿 → 次日开盘买入）
// cron 挂钩（runPortfolioTick 逐日事务推进，本地模型：本地 cron 跑）
// 读组装 assemblePortfolio（GET /api/portfolio/virtual 契约）
//
// 纪律（规则核对）：
//   - 纯函数（filterSignals/t0Of/firstBarAfter/nthBarAfter/planEntry/planExit/dayOutcome/
//     computeWeekRates/freezeOutput）内禁 Date.now()/new Date()/随机/网络——时间一律 asOf 注入，
//     Y/M/D 一律整数运算（分纯辅助，无时区库）；round2 固定精度；排序键字符串/数字唯一。
//   - runPortfolioTick（IO 边界）负责读输入、逐市场（HK→CN→AX 固定序）逐日推进、事务写账本+快照+基准 bar；
//     网络调用每市场 1 处：基准日线（PF_BENCHMARK_SOURCES：HK=^HSI→Yahoo chart v8（失败回落 EODHD
//     同源路由，6h 进程缓存）。
// - 零 LLM、零写 forecast_events/entities.forecast/stories.forecast（零耦合声明）。
// - pf_* 全旁路：不进 /api/state、不进 story 视图。

import { createHash } from 'node:crypto'
import { readMarket, stockStoryId } from '../../shared/db/access.mjs'
import { LIMITS } from '../../shared/limits.mjs'
import { fetchYahooChart5y } from '../collect/quotes.mjs'
import { fetchEodIndexBars } from '../collect/eodhd.mjs'
// 港股每手（HKEX 官方 xlsx 落地→JSON 缓存；重放只读文件零网络）
import { hkexBoardLotOf, hkexBoardLotCacheAgeMs, refreshHkexBoardLots } from '../collect/hkex-lots.mjs'
// 收盘确认闸：会话表 + 收盘时刻判定，与 /api/stock/snapshot 的
// marketStateFor/finalCloseFromBars 同源（不另造市场日历）。
import { isMarketClosedOn, sessionForMarketKey } from '../collect/market-cache.mjs'
// 治本 ④：行情源连续失败与账本滞后要能喊出来（alerting 是叶子模块：只依赖
// env/limits，无环——portfolio.mjs 原本是「零告警面」，正是事故里 3 天无人知的一环）。
import { notifyOpsError } from '../../shared/alerting.mjs'
// CN 权威休市表（新鲜度审计里把国庆/春节这类长假从「轴停在旧日期」里扣掉，不误报）。
import { cnMarketHolidayOf } from '../../shared/cn-market-holidays.mjs'

// ── 纯日期/数值工具（全部整数或固定偏移运算，无 Date.now/new Date）──────────────

const DAY_MS = 86_400_000
const HKT_OFFSET_MS = 8 * 3600_000 // 固定 UTC+8，无时区库

/** epoch 毫秒（UTC）→ YYYY-MM-DD（整数历法，免 Date 构造）。 */
function ymdFromEpochMs(ms) {
  return daysToYmd(Math.floor(ms / DAY_MS))
}
/** epoch 日（=0）→ YYYY-MM-DD（civil_from_days，Howard Hinnant 算法）。 */
function daysToYmd(z) {
  const zz = z + 719468
  const era = Math.floor(zz / 146097)
  const doe = zz - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const y = yoe + era * 400
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1
  const m = mp < 10 ? mp + 3 : mp - 9
  const yy = y + (m <= 2 ? 1 : 0)
  return `${yy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}
/** YYYY-MM-DD → epoch 日（civil_to_days）。 */
function epochDaysOf(ymd) {
  const [y, m, d] = String(ymd).split('-').map((x) => Number(x))
  const yy = y - (m <= 2 ? 1 : 0)
  const era = Math.floor(yy / 400)
  const yoe = yy - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}
/** ISO 周键（周一起）：'2026-'。整型运算（ISO 8601 标准算法）。 */
export function isoWeekOf(ymd) {
  const z = epochDaysOf(ymd)
  const dow = 1 + (((z % 7) + 3) % 7) // 1=Mon..7=Sun（周四 → z%7=0 → 4）
  const thursday = z + 4 - dow
  const ty = Number(daysToYmd(thursday).slice(0, 4))
  const jan4 = epochDaysOf(`${ty}-01-04`)
  const dowJan4 = 1 + (((jan4 % 7) + 3) % 7)
  const week1 = jan4 - (dowJan4 - 1)
  const week = Math.floor((z - week1) / 7) + 1
  return `${ty}-W${String(week).padStart(2, '0')}`
}
/** ISO 日期字符串加/减 N 天（纯字符串运算）。 */
export function addDays(ymd, n) {
  return daysToYmd(epochDaysOf(ymd) + n)
}
/** 星期几（1=Mon..7=Sun；纯整数运算）。 */
function dowOf(ymd) {
  const z = epochDaysOf(ymd)
  return 1 + (((z % 7) + 3) % 7)
}
/** ymd 后第 n 个交易日（n 可负=向前；周末跳日投影；节假日未知——与前端 addWorkingDays 同档口径，仅 pendingOps 展示用）。 */
function addWeekdays(ymd, n) {
  let d = ymd
  let k = Number(n)
  const dir = k >= 0 ? 1 : -1
  while (k !== 0) { d = addDays(d, dir); if (dowOf(d) <= 5) k -= dir }
  return d
}
/** 下一交易日（= addWeekdays(ymd,1)；pendingOps 的「次日」口径）。 */
export function nextTradingDayOf(ymd) {
  return addWeekdays(ymd, 1)
}
/** UTC ISO 时间戳 → HKT 日期（YYYY-MM-DD，固定 +8h；非法输入 → null）。 */
export function hktDate(iso) {
  const t = Date.parse(String(iso ?? ''))
  if (!Number.isFinite(t)) return null
  return ymdFromEpochMs(t + HKT_OFFSET_MS)
}
/** round2：四舍五入到 2 位小数；非有限数 → null；-0 归 0。 */
export function round2(x) {
  if (!Number.isFinite(Number(x))) return null
  const r = Math.round(Number(x) * 100) / 100
  return Object.is(r, -0) ? 0 : r
}
/**
 * roundPrice：价格展示精度（低价股精度根治——FEX 0.265/HMX 0.086 被 round2
 * 抹成 0.27/0.09，与 pnlPct -1.85%/-4.44% 不自洽；与前端虚拟盘 fmtPrice 同规则）：
 *   |x| < 1 → 精确到 4 位（0.265、0.086）；其余 → 保留 round2（91.40 / 7,650.00）。
 * 用于 slotOf 服务端组装的纯价格字段；金额（pnlAmount/equity/invested 等）仍走 round2。
 * 非有限数 → null；-0 归 0。
 */
export function roundPrice(x) {
  if (!Number.isFinite(Number(x))) return null
  const d = Math.abs(Number(x)) < 1 ? 4 : 2
  const k = 10 ** d
  const r = Math.round(Number(x) * k) / k
  return Object.is(r, -0) ? 0 : r
}
/** 确定性 trade_id：sha1(account_id|signal_id)。 */
export function tradeIdOf(accountId, signalId) {
  return createHash('sha1').update(`${accountId}|${signalId}`).digest('hex')
}

// ── 市场常量（多市场扩展，单一真源）──────────────

/** 市场集合（固定序 HK→CN→AX，引擎逐市场推进；重放一致）。 */
export const PF_MARKETS = ['HK', 'CN', 'AX']
/** 展示/市场域元数据（本币 + ticker 后缀集合；标签/描述走前端文案，此处只给结构性映射）。 */
export const PF_MARKET_META = {
  HK: { currency: 'HKD', tickerSuffixes: ['.HK'] },
  CN: { currency: 'CNY', tickerSuffixes: ['.SS', '.SZ'] },
  AX: { currency: 'AUD', tickerSuffixes: ['.AX'] },
}
/**
 * 基准路由（只读核实，与注册表同源同码）：
 *   HK  = Yahoo ^HSI（现状）；CN = EODHD CSI300.INDX（IDX-CSI300 注册条目 eodhdSymbol；
 * Yahoo 000300.SS 无历史不用）；AX = EODHD AXJO.INDX（零新增源）。
 *
 * HK 兜底路由（停摆事故补）：Yahoo 对本机连日 429/超时（outbound-guard
 *   连续开路），^HSI 取不到 ⇒ fetchBenchbarData 抛错 ⇒ runPortfolioTick 整个 HK 市场
 * "本轮未推进"（模拟盘港股快照卡在）。兜底走 EODHD HSI.INDX（本站已订阅
 * 同一指数端点；实测基期与 Yahoo 逐位一致：open 25515.7402 /
 *   close 25650.8691，故换源不动 HK-BENCH 基线）。
 *   收敛口径：兜底只**补缺**不改写既有行（既有行是主路由口径，且其收盘已写进已落库的
 *   HK-BENCH 快照，改写会让曲线与快照对不上）；Yahoo 恢复后主路由照旧 DO UPDATE，把
 *   缺口日收敛回主路由口径——`source` 列逐行可查是哪条路由落的。
 */
export const PF_BENCHMARK_SOURCES = {
  HK: {
    indexId: 'HSI', route: 'yahoo', symbol: '^HSI', name: '恒生指数',
    fallback: { route: 'eodhd', symbol: 'HSI.INDX' },
  },
  CN: { indexId: 'CSI300', route: 'eodhd', symbol: 'CSI300.INDX', name: '沪深300' },
  AX: { indexId: 'AXJO', route: 'eodhd', symbol: 'AXJO.INDX', name: 'S&P/ASX 200' },
}
/** 账户市场：'HK-A'→'HK'（纯函数推导，零 market 列、零双真相；PK 单列外键链零改动）。 */
export const marketOfAccount = (id) => String(id ?? '').split('-')[0]
/** 账户角色：'HK-A'→'A'、'HK-BENCH'→'BENCH'。 */
export const roleOfAccount = (id) => String(id ?? '').split('-')[1] ?? ''
/** 合法市场校验（filterSignals/assemblePortfolio 入参守卫）。 */
export function isPfMarket(m) {
  return PF_MARKETS.includes(m)
}
/** market 小写（端点查询参数形态）→ 大写市场键；非法 → null。 */
export function marketParamToKey(param) {
  const p = String(param ?? '').trim().toLowerCase()
  if (!p) return null
  if (p === 'hk') return 'HK'
  if (p === 'cn') return 'CN'
  if (p === 'ax') return 'AX'
  return null
}
/** 市场账户集（每市场三账户编码）。 */
export function accountIdsOf(market) {
  return [`${market}-A`, `${market}-B`, `${market}-BENCH`]
}

// ── 纯函数 1-2：过滤与信号时点 ─────────────────────────────────────────

/** 信号 T0 = hktDate(created_at)（盘中生成时 T0=生成日，F1/F2 严格满足；全市场统一 HKT 截日期）。 */
export function t0Of(signal) {
  return hktDate(signal?.created_at ?? signal?.createdAt)
}

/**
 * 方向闸（纯；**全仓唯一实现**——filterSignals 与账本侧悬置判定 hasPendingDown 共用
 * 禁复制算式）。入参 rows = 该方向该市场【通过全部前置过滤】的候选行（/宇宙/市场域/bars/
 * t0/F1/ 之后、概率闸之前），up/down 各自成池、各自算入选集。
 *   ① 一键回滚（cfg.confidenceMin 显式给出——env PORTFOLIO_CONFIDENCE_MIN）：绝对阈值，
 * probability ≥ confidenceMin（前旧口径，原样保留）。
 * ② 默认（分位，**同日晚二次：阈值式 → 严格前k**）：按
 *      generation_version 分层（COALESCE(...,'legacy') 同值才同池——跨版本混池会拿旧刻度比新刻度），
 *      层内按 probability 降序取前 k = max(1, ceil((1−cfg.candidatePercentile)×层大小)) 名，
 * **排名式**：并列按 (created_at 升序, id 升序) 破（首版「probability ≥ 第 k 名
 *      的阈值」并列全收，实测把放行率从 28% 目标抬到 48–65%，故改排名式——尺度的并列形状不再放大入选）。
 *      **非有限 probability 行不入池**：不参与排序、也不计入 k 的分母（不可比较值不进分位；
 *      与旧闸 `NaN >= x` 恒 false 同结果——两口径都不放行它们）。
 * 返回纯数据 { mode, min, percentile, admitted: Map<version, Set<rowId>>, kByVersion: Map<version, k> }
 * （经 gateAdmits 消费；入选按**行 id** 判定，禁按概率二次比较——否则并列又会漏回来）。
 */
export function buildProbabilityGate(rows, cfg) {
  const cmin = cfg?.confidenceMin
  if (cmin != null && Number.isFinite(Number(cmin))) {
    return { mode: 'absolute', min: Number(cmin), percentile: null, admitted: new Map(), kByVersion: new Map() }
  }
  const percentile = Math.max(0, Math.min(1, Number(cfg?.candidatePercentile ?? 0.72)))
  const byVersion = new Map()
  for (const r of rows ?? []) {
    if (!Number.isFinite(Number(r.probability))) continue // 非有限概率不入池（不占 k 的名额）
    const v = String(r.generation_version ?? 'legacy')
    if (!byVersion.has(v)) byVersion.set(v, [])
    byVersion.get(v).push(r)
  }
  const admitted = new Map()
  const kByVersion = new Map()
  for (const [v, layer] of byVersion) {
    const k = Math.max(1, Math.ceil((1 - percentile) * layer.length))
    kByVersion.set(v, k)
    const ranked = [...layer].sort((a, b) =>
      Number(b.probability) - Number(a.probability) // 降序（并列破法见下两键——确定性）
      || String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
      || String(a.id ?? '').localeCompare(String(b.id ?? '')))
    admitted.set(v, new Set(ranked.slice(0, k).map((r) => String(r.id))))
  }
  return { mode: 'percentile', min: null, percentile, admitted, kByVersion }
}

/**
 * 闸判定（纯）：绝对模式比 confidenceMin；分位模式按 row 的 id 判是否在当日入选集内
 * （**按 id 判成员，禁按概率二次比较**——那是首版并列全收的语义，会把并列漏回来）。
 */
export function gateAdmits(gate, row) {
  if (!gate) throw new Error('gateAdmits: 缺 gate（S2 闸必须由 buildProbabilityGate 算出后传入，禁静默放行/另算）')
  if (gate.mode === 'absolute') return Number(row?.probability) >= gate.min
  const set = gate.admitted.get(String(row?.generation_version ?? 'legacy'))
  return set != null && set.has(String(row?.id))
}

/**
 * 候选过滤 -（纯）。
 * rows：forecast_events 行（kind='price' 且 pred_type='result' 且 verdict/superseded 为空，
 * 由调用方 SQL 先滤——本函数防御性复验）。
 * ctx：{ asOfDate: 'YYYY-MM-DD', cfg, storyToTicker: Map(story_id→ticker), barsByTicker: Map(ticker→bars),
 * market: 'HK'|'CN'|'AX'（必填，市场域 = ticker 后缀集合过滤，零新增行情源）}
 * 返回 { ups, downs, upGate, downGate }：ups = direction='up' 准入（入场候选）；downs = direction='down'
 * - 同阈（提前平仓触发源，闸对象随返回值外带——账本侧同源复用，见buildProbabilityGate）。
 * 宇宙命中 = ticker 在 storyToTicker 且 bars 非空。输出按 (created_at, id) 升序——确定性。
 */
export function filterSignals(rows, ctx) {
  const { asOfDate, cfg, storyToTicker, barsByTicker, market } = ctx
  if (!isPfMarket(market)) throw new Error(`filterSignals: 非法 market（${market}）`)
  const suffixes = PF_MARKET_META[market].tickerSuffixes
  const inMarket = (ticker) => suffixes.some((s) => String(ticker ?? '').endsWith(s))
  const minFresh = addDays(asOfDate, -cfg.freshnessDays)
  const sorted = [...rows].sort(
    (a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || String(a.id ?? '').localeCompare(String(b.id ?? '')),
  )
  // 合格池（之前全部过滤： /宇宙/市场域/bars/t0/F1）——分位池的母集（含 flat 行，
  // 但 flat 不进任何方向池：direction 非 up/down 即无方向语义，与旧行为一致）
  const pool = []
  for (const r of sorted) {
    // 非复核移除（pred_type='result'）、未裁决（verdict NULL 由 SQL 滤）、未撤单（superseded_at NULL）
    if (r.pred_type != null && r.pred_type !== 'result') continue
    if (r.verdict != null || r.superseded_at != null) continue
    const ticker = storyToTicker.get(String(r.story_id ?? ''))
    if (!ticker) continue // 非宇宙（entities type=company & tracked=1）
    if (!inMarket(ticker)) continue // 市场域过滤（.HK / .SS+.SZ / .AX；机检 P14 兜底）
    const bars = barsByTicker.get(ticker)
    if (!Array.isArray(bars) || !bars.length) continue // 宇宙要求有日频 bars
    const t0 = t0Of(r)
    if (!t0) continue // created_at 非法 → 无法定 T0，退场
    if (t0 > String(asOfDate)) continue // F1 上界：信号时点晚于 asOf 的候选在该时点尚不存在
    if (t0 < minFresh) continue // freshness 窗口
    pool.push({ ...r, ticker, t0 })
  }
  // 方向闸（绝对阈值回滚 or 当日相对分位，见 buildProbabilityGate）
  const upPool = pool.filter((r) => r.direction === 'up')
  const downPool = pool.filter((r) => r.direction === 'down')
  const upGate = buildProbabilityGate(upPool, cfg)
  const downGate = buildProbabilityGate(downPool, cfg)
  return {
    ups: upPool.filter((r) => gateAdmits(upGate, r)),
    downs: downPool.filter((r) => gateAdmits(downGate, r)),
    upGate,
    downGate,
  }
}

// ── 纯函数 3-4：bar 定位 ──────────────────────────────────────────────

/**
 * fromDate（不含）后第一个「可用 bar」——含顺延语义（pick 字段非空）。
 * pick=null 时只按日期取（B 档判定日序列用）。
 */
export function firstBarAfter(bars, date, pick) {
  for (const b of bars ?? []) {
    if (String(b.date) > date && (pick == null || b[pick] != null)) return b
  }
  return null
}
/** fromDate（不含）后第 n 根「有数据 bar」（pick字段非空，出场锚）。 */
export function nthBarAfter(bars, fromDate, n, pick) {
  let k = 0
  for (const b of bars ?? []) {
    if (String(b.date) <= fromDate) continue
    if (pick != null && b[pick] == null) continue
    k += 1
    if (k === n) return b
  }
  return null
}

/**
 * 超窗上限（自然日，裁决）：cfg.dataGapMaxDays 优先（新名，语义=自然日）
 * 回落旧名 dataGapMaxBars（同值，同按自然日解释——存量测试 cfg 形状兼容）。
 * 背景（框架重析 -）：原判据按 bar 计数 ⇒ 停牌票无新 bar 永不超窗（僵尸 waiting 无限续）。
 */
function dataGapDaysOf(cfg) {
  const n = Number(cfg?.dataGapMaxDays ?? cfg?.dataGapMaxBars)
  return Number.isFinite(n) && n > 0 ? n : 21
}
/** fromDate（不含）→ barDate 的自然日差 > 上限 → 超窗（expire data-gap）。 */
function overGapWindow(fromDate, barDate, gapDays) {
  return epochDaysOf(String(barDate)) - epochDaysOf(String(fromDate)) > gapDays
}

// ── 市场规则四件套（纯函数；HKEX 每手/A股涨跌停/复权入口/科创板 200 股）────
// 复权同口径（entry/exit与mark同为复权口径，消除跨除权虚盈亏）：
// adjOpen ≈ open × adjClose/close（同一 bar 上 adjClose 即「当前复权基准」折算，零新数据源）。
/**
 * 复权启用判定（裁决）：**全序列皆带有效 adjustedClose 才启用复权**。
 * 背景（框架重析 -）：原判据「任一 bar 有 adj 即全序列启用」+ 逐 bar 回退 raw close ⇒
 * 混合序列（datapro段无adj / EODHD段有adj，边界）内同一笔的 entry/mark 跨两种
 * 口径，虚盈亏。改「全序列皆 adj」后：全 adj（entry/exit/mark 同基准）或全 raw（同基准），
 * 单笔内口径自洽；混段序列整体退为 raw（不做大规模 rebase——诚实优先，见局限）。
 * 全仓唯一判定点：adjOpenOf/adjCloseOfBar/planExit/dayOutcome 快照/归因 markAt/
 * lastCompleteMarkBar 一律调本函数（禁止各写一份 some()）。
 */
export function useAdjustedOf(bars) {
  const arr = bars ?? []
  if (!arr.length) return false
  return arr.every((b) => b?.adjustedClose != null
    && Number.isFinite(Number(b.adjustedClose)) && Number(b.adjustedClose) > 0)
}
function adjOpenOf(bars, b) {
  if (!b || b.open == null) return NaN
  const open = Number(b.open)
  if (useAdjustedOf(bars) && b.adjustedClose != null && Number(b.close) > 0) {
    return (open * Number(b.adjustedClose)) / Number(b.close)
  }
  return open
}

/**
 * A股涨跌停幅度（纯前缀判定 + ST名称近似）：
 *   创业板（300/301/302/303 SZ）与科创板（688 SS）→ ±20%；ST/*ST 名称（主板新规）→ ±5%；主板其余 → ±10%。
 * HK/AX → null（本引擎不适用，无板价限制）。
 * ST 说明：前缀无法判 ST，按名称 'ST'/'*ST' 前缀近似（entities name_zh/name）；非 ST 主板票一律 10%。
 */
export function limitPctOf(market, ticker, name) {
  if (market !== 'CN') return null
  const tk = String(ticker ?? '').replace(/\.(SS|SZ)$/, '')
  if (/^(300|301|302|303)/.test(tk) || /^688/.test(tk)) return 0.2
  const nm = String(name ?? '').trim().toUpperCase()
  if (/^\*?ST/.test(nm)) return 0.05
  return 0.1
}

/**
 * 手数配置（纯函数）：HK = HKEX 官方 Board Lot（**无表票不猜**——收尾修批 ⑦
 *   原「回落 1000」按未知手数成交，属猜测执行；改为 `{ unknown:true }` → planEntry 判
 *   `skip data-gap`（诚实跳过、可审计；一手价超预算仍走 finalizePlan 的 insufficient-cash
 *   真实约束）。覆盖率事实：HKEX 表 17,919 行，站内 tracked HK 票 145 只中缺 2 只
 *   （00011.HK / 01207.HK）——缺表即跳过，不拿 1000 顶替）；CN = 100 股一手，
 *   科创板（688 段）≥200 股、1 股递增（{ min:200, step:1 }）；AX = 整数股（{ lot:1 }）。
 */
export function lotConfigOf(market, ticker) {
  if (market === 'HK') {
    const code5 = String(ticker ?? '').replace(/\.HK$/, '').padStart(5, '0')
    const lot = hkexBoardLotOf(code5)
    if (lot == null) return { unknown: true } // 每手未知 → skip data-gap（不猜 1000）
    return { lot }
  }
  if (market === 'CN') {
    if (/^688/.test(String(ticker ?? '').replace(/\.(SS|SZ)$/, ''))) return { min: 200, step: 1 }
    return { lot: 100 }
  }
  return { lot: 1 }
}

// A股涨跌停封板判定（对 RAW 价格；执行价仍为复权口径——限价规则基于交易所原始价，两者同一事件）。
// 盘中价波动 ±0.01 撮合档位，用 ±0.02 容差吸收 API 舍入，隔夜涨停价精确等于 cap（两箱一致）。
const prevRawCloseOf = (bars, b) => {
  const idx = (bars ?? []).findIndex((x) => String(x.date) === String(b.date ?? ''))
  if (idx <= 0) return null
  const prev = bars[idx - 1]
  return prev?.close != null ? Number(prev.close) : null
}
function sealedUpOpen(bars, b, pct) { // 开盘涨停（买入方向封板 → 入场不可成交）
  const pc = prevRawCloseOf(bars, b)
  if (!pc) return false
  const cap = Math.round(pc * (1 + pct) * 100) / 100
  return Number(b.open) >= cap - 0.02
}
function sealedDownOpen(bars, b, pct) { // 开盘跌停（卖出方向封板 → 出场不可成交）
  const pc = prevRawCloseOf(bars, b)
  if (!pc) return false
  const floor = Math.round(pc * (1 - pct) * 100) / 100
  return Number(b.open) <= floor + 0.02
}
function sealedDownClose(bars, b, pct) { // 收盘跌停（T+5 收盘卖出不可成交）
  const pc = prevRawCloseOf(bars, b)
  if (!pc || b.close == null) return false
  const floor = Math.round(pc * (1 - pct) * 100) / 100
  return Number(b.close) <= floor + 0.02
}

/**
 * 入场扫描（顺延 + 涨停封板顺延）：open 非空且非涨停开盘才可成交；封板日计入进度（k）。
 * 超窗判据 = 自然日：从 fromDate 起 > dataGapMaxDays 自然日 → 超窗 expire；
 * asOfDate（处理日）用于停牌僵尸行——bar 序列耗尽但处理日已越过窗口 → 同样 expire
 * （修复前按 bar 计数，无新 bar 的停牌票永不超窗 → waiting 无限续）。
 */
function entryBarScanLimit(bars, fromDate, cfg, limitPct, asOfDate = null) {
  const gapDays = dataGapDaysOf(cfg)
  let k = 0
  for (const b of bars ?? []) {
    if (String(b.date) <= fromDate) continue
    k += 1
    if (overGapWindow(fromDate, b.date, gapDays)) return { k, bar: null, exhausted: false } // 该 bar 已超窗
    if (b.open != null && (limitPct == null || !sealedUpOpen(bars, b, limitPct))) return { k, bar: b, exhausted: false }
  }
  if (asOfDate && overGapWindow(fromDate, asOfDate, gapDays)) return { k, bar: null, exhausted: false } // 停牌僵尸
  return { k, bar: null, exhausted: true }
}

/** 卖出方向首个可成交 bar：跳过开盘跌停封板日（出场顺延到能成交日）。 */
function firstSellableOpenBar(bars, fromDate, limitPct) {
  for (const b of bars ?? []) {
    if (String(b.date) <= fromDate) continue
    if (b.open == null) continue
    if (limitPct != null && sealedDownOpen(bars, b, limitPct)) continue
    return b
  }
  return null
}


/**
 * 信号级基线：baseline_price 有限且 >0 且 baseline_date 非空，否则 null
 * （引擎不补算、不兜底——与裁决兜底口径不同，诚实 skip data-gap）。
 */
export function baselineOf(signal) {
  const price = Number(signal.baseline_price)
  const date = String(signal.baseline_date ?? '')
  if (!Number.isFinite(price) || price <= 0 || !date) return null
  return { baselinePrice: price, baselineDate: date }
}
/**
 * B2 喇叭口下沿（钉死）：
 *        否则 expected_pct_lo（旧区间字段，clampPriceQuantiles 收口与 price10 同值）；
 *        两者皆缺/非法 → null → 该信号 skipped data-gap（不走顺延）。
 * 返回 { loPct, floorLower } | null。
 */
export function floorLowerOf(signal) {
  const base = baselineOf(signal)
  if (!base) return null
  const n = (v) => (v == null || v === '' ? null : Number(v))
  const p10 = n(signal.price10)
  const p50 = n(signal.price50)
  const p90 = n(signal.price90)
  const lo = n(signal.expected_pct_lo)
  const hi = n(signal.expected_pct_hi)
  const finiteN = (v) => (v == null || !Number.isFinite(v) ? null : v)
  const p10f = finiteN(p10); const p50f = finiteN(p50); const p90f = finiteN(p90)
  const lof = finiteN(lo); const hif = finiteN(hi)
  const hasThree = p10f != null && p50f != null && p90f != null && p10f <= p50f && p50f <= p90f && p90f > p10f
  const hasLegacy = lof != null && hif != null && hif > lof
  const loPct = hasThree ? p10f : hasLegacy ? lof : null
  if (loPct == null) return null
  return { loPct, floorLower: base.baselinePrice * (1 + loPct / 100) }
}

// ── 纯函数 5-6：单信号入场/出场计划 ────────────────────────────────────

/**
 * 单信号入场决策（一次，不排队——）。
 * bars 已由调用方裁剪为「≤ 当日」视图（防前视 F1/F2 由裁剪保证）。
 * 返回：
 *   { action:'enter', bar, price, triggerDay, budget, shares, invested, gap }
 *   { action:'wait' }                                  —— 入场 bar 尚未出现/窗口未完全可用
 *   { action:'skip', reason }                          —— position-exists|max-positions|partial-sleeve-cash|insufficient-cash|data-gap
 * { action:'expire', reason } —— data-gap（超窗）| floor-not-triggered（B 三天未触发）
 */
export function planEntry(account, signal, bars, cash, openTickers, cfg, mkt = null) {
  const cash2 = Number(cash)
  if (!Number.isFinite(cash2)) return { action: 'skip', reason: 'insufficient-cash' }
  // 0. 信号级前置：基线缺失/无效 → 不补算，直接 skip data-gap（A/B 同）
  //    （基线缺失的 skip 仓不受锚点修复影响——它们本就无入场）
  const base = baselineOf(signal)
  if (!base) return { action: 'skip', reason: 'data-gap' }
  // 入场锚（off-by-one修复，抓）：基线日后第一根 bar——
  // 原锚 = hktDate(created_at)，晚间信号跨 UTC/HKT 午夜漂移一天（8/31 18:16 UTC = 9/1 02:16 HKT：
  // 基线 8/31 收盘为真、9/1 开盘即可入场，原逻辑却推到 9/2 开盘）；/ 出场锚本来就是
  // baseline_date，入场对称化。baseline 缺失 → 上方已 skip（无入场）。
  // 防前视守卫（F1/F2）：基线滞后（batch 时刻基线非「昨日收盘」）时基线日次一 bar 会早于
  // 信号时点——002241.SZ 例（信号 9/4 08:15 HKT、基线 9/2）：纯基线锚会以 9/3 开盘「幽灵入场」。
  // 此后分档：B 沿用 max(baseline_date, T0−1)；A 用 max(baseline_date, T0)（同日锚顺延T0+1）。
  const anchorDate = base.baselineDate
  // 共享锚（B档沿用口径）：effFrom = max(基线日, T0−1)——B 入场 ≥ D_n+1 ≥ T0+1，天然免疫同日锚。
  const effFrom = String(signal.t0) > anchorDate ? addDays(String(signal.t0), -1) : anchorDate
  // A 档锚（裁决）：同日锚一律顺延 T0+1——effFromA = max(基线日, T0)。
  // 实证 2 笔（002739.SZ / 300207.SZ：信号 09-04 19:27 / 19:57 HKT，旧锚以 09-04 开盘价成交，
  // 早于信号 ~10h）；与 B 档「判定日次一 bar」同构：入场 bar 严格 > T0（bar 日历上即 ≥ T0+1）。
  const effFromA = String(signal.t0) > anchorDate ? String(signal.t0) : anchorDate
  const lotCfg = mkt?.lotCfg ?? { lot: 1 }
  // HK 无表票（每手未知）：不猜 1000 股/手 → skip data-gap（不补算不兜底，
  // 同精神）；先于 A/B 分支早退，避免用未知手数走完顺延/触发扫描。
  if (lotCfg.unknown) return { action: 'skip', reason: 'data-gap' }
  const limitPct = mkt?.limitPct ?? null
  const asOfDay = mkt?.dayDate ?? null // 处理日（停牌僵尸行的超窗判定基准）
  if (account === 'B') {
    // B2：区间下沿字段缺失/非法 → skip data-gap，不走顺延；floorLower 供触发比较
    const fl = floorLowerOf(signal)
    if (!fl) return { action: 'skip', reason: 'data-gap' }
    // B1 判定：D_n = 有效锚后第 n 根 bar（n=1..bTriggerWindow）；前收 = D_n 前一根 bar 的复权收盘
    
    let triggerDay = null
    let dnDate = null
    for (let n = 1; n <= Number(cfg.bTriggerWindow); n++) {
      const barsAfter = (bars ?? []).filter((b) => String(b.date) > effFrom)
      const dn = barsAfter[n - 1]
      if (!dn) {
        // 判定日尚未入库 + 处理日已越过自然日窗口 → 超窗 expire（停牌僵尸行）
        if (asOfDay && overGapWindow(effFrom, asOfDay, dataGapDaysOf(cfg))) return { action: 'expire', reason: 'data-gap' }
        return { action: 'wait' } // 窗口未完整入库 → 次日再评（确定性：首次满足即触发）
      }
      const idx = bars.findIndex((b) => String(b.date) === String(dn.date))
      const prev = idx > 0 ? bars[idx - 1] : null
      const prevClose = prev?.close != null ? adjCloseOfBar(bars, prev) : null
      const hit = prevClose != null && prevClose < fl.floorLower
      if (hit) { triggerDay = n; dnDate = String(dn.date); break }
    }
    if (triggerDay == null) return { action: 'expire', reason: 'floor-not-triggered' } // - 均未满足 → 作废不追
    const scan = entryBarScanLimit(bars, dnDate, cfg, limitPct, asOfDay) // 判定日次一 bar 开盘（顺延 + 涨停顺延）
    if (!scan.bar) return scan.exhausted ? { action: 'wait' } : { action: 'expire', reason: 'data-gap' }
    return finalizePlan(account, signal, bars, scan.bar, scan.k, triggerDay, cash2, openTickers, cfg, lotCfg)
  }
  // A：入场 = 有效锚后首个可用 bar 开盘（复权口径，涨停封板日顺延，同日锚顺延T0+1）
  const scanA = entryBarScanLimit(bars, effFromA, cfg, limitPct, asOfDay)
  if (!scanA.bar) return scanA.exhausted ? { action: 'wait' } : { action: 'expire', reason: 'data-gap' }
  return finalizePlan(account, signal, bars, scanA.bar, scanA.k, null, cash2, openTickers, cfg, lotCfg)
}

/**
 * 最小有效仓位闸：当日共享现金池剩余
 * cash < minSleeveFraction × BUDGET（默认 0.5 × 20000 = 10,000）→ 该笔入场 skip
 * partial-sleeve-cash（诚实跳过、不建残仓；与 insufficient-cash 分桶——「买不起 1 手」
 * vs「填不满袖套」审计可区分）。
 * **引擎（finalizePlan）与队列投影（buildPendingOps）共用的唯一判定实现**——两处都只
 * 调本函数、禁止复制 if（复制必漂移：投影会列出引擎终将跳过的入场，队列与台账打架）。
 * 阈值基数 = cfg.budget（袖套名义额），刻意**不用** min(BUDGET, cash)：后者在
 * cash < BUDGET 时退化为 cash < f×cash（恒 false）、闸门永不触发。
 * minSleeveFraction=0 → 闸关（隔离测试/回滚）；cash ≥ BUDGET（满额池）恒不受影响。
 */
export function belowMinSleeveCash(cash, cfg) {
  const minSleeveCash = Number(cfg?.minSleeveFraction ?? 0.5) * Number(cfg?.budget)
  return minSleeveCash > 0 && Number(cash) < minSleeveCash
}

function finalizePlan(account, signal, bars, bar, scanK, triggerDay, cash, openTickers, cfg, lotCfg = { lot: 1 }) {
  // 入场同口径复权：entryPrice = roundPrice(adjOpenOf)（open×adjClose/close；mark=p0 同基准，虚盈亏消除）。
  // 精度根治（A-2）：round2 → roundPrice——低价股 adjOpen <1（如 0.145）
  // 被 round2 变为 0.14（JS 浮点 0.145×100=14.4999…），第 4 位丢失、盈亏率不自洽；
  // roundPrice：|x|<1 → 4 位、其余 2 位（与前端 fmtPrice 同规则）。
  const entryPrice = roundPrice(adjOpenOf(bars, bar))
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return { action: 'wait' }
  // P4 同票活跃仓 → skipped；P7 满仓 → skipped（决策顺序固定）
  if (openTickers.has(signal.ticker)) return { action: 'skip', reason: 'position-exists' }
  if (openTickers.size >= Number(cfg.maxPositions)) return { action: 'skip', reason: 'max-positions' }
  // /：budget = min(BUDGET, cash)；买不起 1 股 → insufficient-cash
  const budget = Math.min(Number(cfg.budget), cash)
  // A-3c 最小有效仓位闸（判定体 = 与投影共用的 belowMinSleeveCash，单一实现）：
  // 【填不满半个袖套】→ skip partial-sleeve-cash（诚实跳过、不建残仓）。
  // 决策顺序固定：P4 同票 → P7 满仓 → 本闸 → 手数规则（CN 100 整手 / 科创 200 / HK 每手 / AX 整数，一律不动）。
  if (belowMinSleeveCash(cash, cfg)) return { action: 'skip', reason: 'partial-sleeve-cash' }
  if (budget < entryPrice) return { action: 'skip', reason: 'insufficient-cash' }
  // D-6（打回）：floor 前 epsilon 校正（浮点除法黑区：20000/4.795=4171.0114… 二进近似
  // 可能算出 4170.99999… 少买 1 股或算出刚好 4171.00000… 但 shares×entryPrice 微超 budget）。
  // invested ≤ budget 断言兜底：超则降 1 手重算（单点确定性补偿，不改数值口径）。
  // 手数四件套
  //   - CN 主板/创业板 100 股一手：floor(预算/价/100)×100；
  //   - CN 科创板（688 段）≥200 股、1 股递增（整数股，整手不足 200 股预算 → insufficient-cash 诚实跳过）；
  //   - HK：HKEX 官方 Board Lot（xlsx→JSON；无表票保守回落 1000；一手价超预算 → insufficient-cash 真实约束）；
  //   - AX：整数股。
  let shares
  if (lotCfg.min != null) { // 科创板：1 股递增，下限 min
    shares = Math.floor(budget / entryPrice + 1e-7)
    if (shares < lotCfg.min) return { action: 'skip', reason: 'insufficient-cash' } // 一手（min 股）价超预算
  } else if (lotCfg.lot > 1) {
    shares = Math.floor((budget / entryPrice + 1e-7) / lotCfg.lot) * lotCfg.lot
  } else {
    shares = Math.floor(budget / entryPrice + 1e-7)
  }
  if (shares <= 0) return { action: 'skip', reason: 'insufficient-cash' } // P5（含：一手超预算）
  let invested = round2(shares * entryPrice)
  if (invested > budget) {
    const step = lotCfg.min != null ? 1 : lotCfg.lot > 1 ? lotCfg.lot : 1
    shares -= step
    invested = round2(shares * entryPrice)
  }
  if (shares <= 0 || invested > budget) return { action: 'skip', reason: 'insufficient-cash' } // 断言兜底
  // D-4（打回）：gap 用【落库口径】复算——入场价按 roundPrice(entryPrice)（与 entry_price 列一致），
  // 否则 0386.HK 类（未舍入 4.795 → 落库 4.8）会出 gap 0.74 vs 复算 0.84 的舍入漂移。
  const base = baselineOf(signal)
  const gap = base ? round2(((entryPrice - base.baselinePrice) / base.baselinePrice) * 100) : null 
  return { action: 'enter', bar, price: entryPrice, triggerDay, budget: round2(budget), shares, invested, gap, scanK }
}

/** 复权收盘（口径同 slotOf/planExit 的 adjCloseOf：系列复权时 adjClose 优先，否则 raw close）。 */
function adjCloseOfBar(bars, b) {
  if (!b || b.close == null) return NaN
  if (useAdjustedOf(bars) && b.adjustedClose != null) return Number(b.adjustedClose)
  return Number(b.close)
}

/**
 * 出场计划（持仓期间每日评一次，同日双到期提前平仓优先）。
 * downSignals：- 同阈的 down 信号（含 t0），按 (created_at,id) 升序。
 * 返回 { rule:'early-down'|'t5-close', bar, price, signalId } | null（null=继续持有）。
 * 守卫：exitBar 必须 > entry_bar_date（单次决策，仓位未开/已平不适用）。
 */
export function planExit(trade, bars, downSignals, cfg, limitPct = null) {
  const tb = bars ?? []
  const useAdjusted = useAdjustedOf(tb) // 全序列皆 adj 才启用（复权口径）
  const adjCloseOf = (b) => (useAdjusted && b?.adjustedClose != null ? b.adjustedClose : b.close)
  // 最早的合格 down 信号（同票）→ 其 T0 后首个可成交 bar 的开盘（复权口径
  // 开盘跌停封板日不可成交 → 自动顺延到其后的未封板开盘日）
  let cand = null
  for (const ds of downSignals ?? []) {
    if (ds.ticker !== trade.ticker) continue
    const exitBar = firstSellableOpenBar(tb, String(ds.t0), limitPct)
    if (!exitBar) continue
    if (String(exitBar.date) <= String(trade.entry_bar_date)) continue // 信号时点先于持仓 → 不适用
    if (!cand || String(exitBar.date) < String(cand.bar.date)
        || (String(exitBar.date) === String(cand.bar.date) && String(ds.id) < String(cand.signalId))) {
      cand = { signalId: ds.id, bar: exitBar, ds }
    }
  }
  // 出场锚 = 基线 bar 日期；第 cfg.exitHorizon 根 bar 收盘（复权口径）。
  // 该日收于跌停封板（卖单无法成交）→ 顺延到其后第一个未封板收盘日（t5eff）。
  const t5 = nthBarAfter(tb, String(trade.baseline_date ?? ''), Number(cfg.exitHorizon), 'close')
  let t5eff = t5
  if (t5 && limitPct != null && sealedDownClose(tb, t5, limitPct)) {
    const tIdx = tb.findIndex((x) => String(x.date) === String(t5.date))
    t5eff = null
    for (let i = tIdx + 1; i < tb.length; i++) {
      if (tb[i].close != null && !sealedDownClose(tb, tb[i], limitPct)) { t5eff = tb[i]; break }
    }
    // 窗口内持续封跌停 → t5eff=null：继续持有（后续日再评；贴栏数据到齐后仍可顺延成交）
  }
  // 不短于 5 日守卫（EX-4）：入场因顺延越过 T+5 到期日时
  // （连续停牌/涨停 ≥5 bar），到期 bar 日期会 ≤ entry_bar_date——F1 顺序破坏（出场早于入场）。
  // 处置（精神顺延）：t5eff 必须严格 > entry_bar_date；否则取 entry 后第一个「收盘非空且未封跌停
  // 收盘」bar（最短真实持仓）；仍无 → null 继续持有（后续日再评）。
  if (t5eff && String(t5eff.date) <= String(trade.entry_bar_date ?? '')) {
    const eIdx = tb.findIndex((x) => String(x.date) === String(trade.entry_bar_date ?? ''))
    t5eff = null
    for (let i = eIdx + 1; i < tb.length; i++) {
      if (tb[i].close != null
          && (limitPct == null || !sealedDownClose(tb, tb[i], limitPct))) { t5eff = tb[i]; break }
    }
  }
  if (cand && (!t5eff || String(cand.bar.date) <= String(t5eff.date))) {
    const px = adjOpenOf(tb, cand.bar)
    // 精度对齐（X-2）：round2 → roundPrice（低价股 early-down 开盘价同规则）
    if (Number.isFinite(px) && px > 0) return { rule: 'early-down', bar: cand.bar, price: roundPrice(px), signalId: cand.signalId }
    return null
  }
  if (t5eff) {
    const px = Number(adjCloseOf(t5eff))
    if (Number.isFinite(px) && px > 0) return { rule: 't5-close', bar: t5eff, price: px, signalId: null }
  }
  return null
}

/**
 * C-3 BENCH 折算（**唯一实现**——写路径 dayOutcome 与读时重算 benchAnchorOf 共用，禁复制算式）：
 * equity = round2(100000 × close / baselineOpen)；`100000` = 账户期初本金（与 pf_accounts.initial_cash 同值）。
 * close/baselineOpen 非有限或 ≤0 → null（调用方各自决定跳过 or 回退冻结值）。
 */
export function benchEquityOf(benchClose, baselineOpen) {
  const close = Number(benchClose)
  const open = Number(baselineOpen)
  if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(open) || open <= 0) return null
  return round2((100000 * close) / open)
}

// ── 纯函数 7：单日 outcome（先出场后入场）─────────────────────────────

/**
 * 单日推进（纯）：当日所有出场/入场 + 三账户权益快照。
 * ledger：{ accounts: { 'HK-A':{cash}, 'HK-B':{cash} }, trades: Map(trade_id→row) }（row 为 DB 行，非复制）
 * inputs：{ market: 'HK'|'CN'|'AX', signals: Map(signal_id→signal), downSignals: [...],
 *          barsByTicker: Map(ticker→bars 全量), benchCloseByDate: Map(bar_date→close),
 *          baselineOpen: REAL, startDate: 'YYYY-MM-DD',
 * finalizedSignals?: Map(signal_id→{reason})（终态信号 → waiting行定案expired，可选）
 *          dayNote?: string（当日口径标注，并入 A/B 快照 note；BENCH 不写——基准线不过候选闸）}
 * dayDate：处理日（该市场指数 bar 日历日；市场间独立事务、零耦合——本函数只处理一个市场）。
 * 返回 { accounts, trades, snapshots }——runner 单事务落库（created_at/updated_at/entry_time 由 runner 戳）。
 * 确定性：出场 trade_id 升序 → 入场 signal_id 升序 → 快照 A/B/BENCH 固定序（每市场独立同款规则，不进市场分支）。
 */
export function dayOutcome(ledger, inputs, dayDate, cfg) {
  const market = inputs.market
  if (!isPfMarket(market)) throw new Error(`dayOutcome: 非法 market（${market}）`)
  const dayBars = new Map()
  for (const [t, bars] of inputs.barsByTicker) {
    dayBars.set(t, (bars ?? []).filter((b) => String(b.date) <= dayDate))
  }
  const accounts = {
    [`${market}-A`]: { cash: Number(ledger.accounts[`${market}-A`].cash) },
    [`${market}-B`]: { cash: Number(ledger.accounts[`${market}-B`].cash) },
  }
  // 严格现金时序（裁决）：**入场可用资金 = 当日开盘前现金**（不含当日卖出回款）。
  // 回款到账时点 = 当日收盘（回款在出场阶段加回accounts.cash），故当日开盘入场不得动用
  // 同日回款——「次日可用」。当日多笔入场共享该资金池（逐笔扣减 availAtOpen），budget =
  // min(BUDGET, availAtOpen)、A-3c 最小有效仓位闸（partial-sleeve-cash）、insufficient-cash
  // 判定与 P7 满仓（按持仓数）同用该口径；
  // 实际扣减仍落 accounts.cash（≥ availAtOpen，恒不为负）。
  // 实证动机：09-07 AX 出场 3 笔 + 同日 4 笔入场，旧口径用「当日回款供资」买入（幻影成交）。
  const availAtOpen = {
    [`${market}-A`]: Number(ledger.accounts[`${market}-A`].cash),
    [`${market}-B`]: Number(ledger.accounts[`${market}-B`].cash),
  }
  const trades = new Map(ledger.trades)
  // P4 同票/ P7 满仓按【账户】独立判定（A 主盘与 B 观察盘为两个独立五仓账户，互不挤占）
  const openTickers = { [`${market}-A`]: new Set(), [`${market}-B`]: new Set() }
  for (const row of trades.values()) if (row.status === 'open') openTickers[row.account_id]?.add(row.ticker)

  // ① 出场（先于，同日双到期优先，trade_id升序）
  const openRows = [...trades.values()].filter((r) => r.status === 'open')
    .sort((a, b) => String(a.trade_id).localeCompare(String(b.trade_id)))
  for (const row of openRows) {
    const bars = dayBars.get(row.ticker) ?? []
    // A股涨跌停（±10/±20/ST5）封板日出场不可成交 → planExit 内顺延（HK/AX limitPct=null 原逻辑）
    const plan = planExit(row, bars, inputs.downSignals, cfg, limitPctOf(market, row.ticker, row.name))
    if (!plan) continue
    // 精度对齐（X-1/X-3）：exitPrice 统一 roundPrice（<1→4 位、其余 2 位——
    // 与 entry_price/mark 同规则）；pnl 用【落库价同源】复算后单点 round2——
    // 用户以面板展示价（=落库价）复算 pnl 逐字节一致（B4），无「显示 exit 与 pnl 两套精度」。
    const exitPrice = roundPrice(Number(plan.price))
    const entryPrice = Number(row.entry_price)
    const shares = Number(row.shares)
    const invested = Number(row.invested)
    if (!Number.isFinite(exitPrice) || exitPrice <= 0 || !Number.isFinite(entryPrice) || !Number.isFinite(invested)) continue
    const pnl = round2((exitPrice - entryPrice) * shares) // 单点 round2（pb 账单真值，deriveCash/归因同源）
    const pnlPct = round2(invested > 0 ? (pnl / invested) * 100 : null)
    accounts[row.account_id].cash += invested + pnl // 出场回收 = 投入 + 盈亏
    openTickers[row.account_id]?.delete(row.ticker)
    const after = {
      ...row,
      status: 'closed',
      exit_rule: plan.rule,
      exit_field: plan.rule === 'early-down' ? 'open' : 'close',
      exit_bar_date: String(plan.bar.date),
      exit_price: exitPrice,
      exit_signal_id: plan.signalId ?? null,
      pnl,
      pnl_pct: pnlPct,
      _dirty: true,
    }
    trades.set(row.trade_id, after)
  }

  // ② 入场（同票只开一仓；多信号 signal_id 升序；B 档 trigger 判定同序）
  // 四件套：手数按市场+票（HKEX 官方每手 / CN 100 一手 / 688 段 ≥200 股递增 / AX 整数股）、
  // A股涨跌停封板日不可成交、入场价复权口径（adjOpen）——均按 mkt 规则在 planEntry 内处理。
  const waiting = [...trades.values()].filter((r) => r.status === 'waiting')
    .sort((a, b) => String(a.signal_id).localeCompare(String(b.signal_id)))
  for (const row of waiting) {
    const sig = inputs.signals.get(row.signal_id)
    if (!sig) {
      // （a）：信号已终态（forecast_events verdict/superseded_at 非空
      // 由 readUniverseInputs 放 finalizedSignals）→ 该 waiting 行定案 expired/superseded-signal
      // （终态不可交易，防幽灵入场；其他缺行情形仍保持 waiting 留待下轮——防御）。
      const fin = inputs.finalizedSignals?.get?.(String(row.signal_id))
      if (fin) trades.set(row.trade_id, { ...row, status: 'expired', skip_reason: fin.reason, _dirty: true })
      continue
    }
    const bars = dayBars.get(row.ticker) ?? []
    const plan = planEntry(roleOfAccount(row.account_id), sig, bars, availAtOpen[row.account_id], openTickers[row.account_id] ?? new Set(), cfg,
      { lotCfg: lotConfigOf(market, row.ticker), limitPct: limitPctOf(market, row.ticker, row.name), dayDate })
    if (!plan || plan.action === 'wait') continue
    if (plan.action === 'enter') {
      const invested = Number(plan.invested)
      accounts[row.account_id].cash -= invested
      availAtOpen[row.account_id] -= invested // 同日入场共享开盘前资金池（逐笔扣减）
      openTickers[row.account_id]?.add(row.ticker)
      const baseSig = baselineOf(sig)
      trades.set(row.trade_id, {
        ...row,
        status: 'open',
        entry_mode: roleOfAccount(row.account_id) === 'B' ? 'floor-open' : 't1-open',
        trigger_day: plan.triggerDay ?? null,
        entry_field: 'open',
        entry_bar_date: String(plan.bar.date),
        // 精度对齐（A-2）：round2 → roundPrice——低价股 0.145 类写库即丢精度
        // （0.14）；roundPrice 与 finalizePlan 的 plan.price 同规则（幂等），pb 账单一致。
        entry_price: roundPrice(plan.price),
        budget: plan.budget,
        shares: plan.shares,
        invested,
        gap: plan.gap ?? null,
        name: sig.enName ?? row.name ?? null,
        // remark 与真实口径一致——全 adj 序列注明除息回建在价内（不另计分红）；raw 序列分红不计。
        remark: extendRemark(plan.scanK, useAdjustedOf(bars) ? 'adj' : 'raw'),
        _dirty: true,
      })
    } else {
      const status = plan.action === 'expire' ? 'expired' : 'skipped'
      trades.set(row.trade_id, {
        ...row,
        status,
        skip_reason: plan.reason,
        budget: plan.budget ?? round2(Math.min(Number(cfg.budget), availAtOpen[row.account_id])),
        _dirty: true,
      })
    }
  }

  // ③ 权益快照（该市场指数 bar 日历日；BENCH 折算 + A/B mark）
  const snapshots = []
  // BENCH 折算走 benchEquityOf（与读时重算同一实现；原内联式 round2(100000×close/baselineOpen) 已收口）
  const benchEquity = benchEquityOf(inputs.benchCloseByDate.get(dayDate), inputs.baselineOpen)
  if (benchEquity != null) {
    snapshots.push({
      accountId: `${market}-BENCH`,
      barDate: dayDate,
      equity: benchEquity,
      cash: null,
      positionsValue: null,
      note: null,
    })
  }
  for (const accId of [`${market}-A`, `${market}-B`]) {
    const acc = accounts[accId]
    let positionsValue = 0
    const fallbackTickers = []
    const openNow = [...trades.values()].filter((r) => r.status === 'open' && r.account_id === accId)
    for (const row of openNow) {
      const bars = dayBars.get(row.ticker) ?? []
      // H-1 例外（收尾修批）：mark = 最新【有效】完整收盘 bar（≤dayDate，
      // 复权优先，与展示口径 lastCompleteMarkBar 同源）——末根 close≤0/非有限（坏数据）时回退
      // 【上一有效 bar】的 close，全序列无有效 bar 才回退 entry_price 并记 note。
      // 旧实现取 bars.at(-1) 的 close：close=0 只记 note 不换值（死分支）→ 该仓市值记成 0。
      const lastValid = lastCompleteMarkBar(bars, dayDate)
      if (!lastValid) fallbackTickers.push(String(row.ticker))
      const mark = lastValid ? lastValid.price : Number(row.entry_price)
      positionsValue += Number(row.shares) * mark
    }
    // 注记两来源合并：mark 回退注记（H-1 例外）+ 当日口径标注（inputs.dayNote，
    // 如候选闸口径切换日）；无任一项 → null（原行为）
    const fallbackNote = fallbackTickers.length
      ? `无完整收盘 bar（≤${dayDate}），按入场价标记：${fallbackTickers.join(' / ')}`
      : null
    const note = [fallbackNote, inputs.dayNote ?? null].filter(Boolean).join('；') || null
    const equity = round2(acc.cash + positionsValue)
    snapshots.push({
      accountId: accId,
      barDate: dayDate,
      equity: round2(equity),
      cash: round2(acc.cash),
      positionsValue: round2(positionsValue),
      note,
    })
  }
  return { accounts, trades, snapshots }
}

// 口径声明文案：与 useAdjustedOf 的「全 adj 或全 raw」一致——
// adj 序列的除息回建已含在复权价内（不另计分红）；raw 序列分红不计（「忽略分红」同）。
const REMARK_ADJ = '忽略手续费/印花税；除息回建在复权价内（不另计分红）'
const REMARK_RAW = '忽略手续费/印花税/分红'
function extendRemark(scanK, basis = 'raw') {
  const base = basis === 'adj' ? REMARK_ADJ : REMARK_RAW
  if (scanK > 1) return `${base}；入场顺延 ${scanK - 1} 根`
  return base
}

// ── 未来操作队列（pendingOps，追加已批准，三问题修复）──
// 语义：以 asOf（最近处理日，含当晚新信号）为时点，列出【已确定】的未来操作（引擎同口径的
// 确定性推演：planEntry/planExit 的纯投影——不写库、零状态、零 LLM；进 freezeOutput 重放 diff）。
// 用户实报三问题（按此修）：
//   ① P4/P7 投影感知——entry 类按每账户剩余槽位（maxPositions − 已开仓数）生成，同票/已计划不重复，
//      与 dayOutcome 执行同序（signal_id 升序）；静默省略进 meta.skippedByCapacity 审计（修复前
//      只挡「已满」，不扣除剩余槽位 → 「持仓 1 + 计划 5」超五仓投影）。
//   ② 用户要求后续计划只写买入/卖出两种——ops 只含 entryA|entryB|exitDue|earlyExit；
//      pendingCheck/expireB 原样移入 observations（信息不丢失，前端不渲染）。
//   ③ 顺延诚实化——exitDue/earlyExit 当日无 bar、entry 类停牌/数据缺口，reason 注明
//      「以代码判定为准」（修复前日期投影表现为确定执行，9888「计划 09-07 收盘卖、实际顺延」）。
// 诚实边界：价格只出口径不出数值（次日开盘价未知）；B 档窗口未定 → pendingCheck
// （dependsOn: 'close of <前收日>'），不列具体动作（原文）。
// 引擎真实决策始终以真实 bar 序列为准（节假日 bar 现场跳过），队列为展示投影。

/**
 * inputs: { asOfDate, signals: Map(signal_id→sig 含 ticker/t0), downSignals: [...],
 *           barsByTicker: Map(ticker→bars), ledgerTrades: pf_trades 行数组,
 *           accounts: {A:{cash}, B:{cash}}, cfg }
 * 返回 { ops, observations, meta }（确定性，三问题修复重构）：
 *   - ops：已确定的【买/卖计划】——action ∈ entryA|entryB|exitDue|earlyExit，
 *     按 (date asc, action asc, ticker asc, signalId asc) 排序（前端「后续计划」只渲染它）。
 *   - observations：非买卖类信息项——pendingCheck|expireB 原样保留（action/字段零改写，避免信息丢失；
 *     前端不渲染）。
 *   - meta.skippedByCapacity：{ account_id: { count, tickers, reasons } }——P4 同票/P7 容量在投影层的
 *     静默省略审计（不生成条目但如实留痕，供面板审计/回测比对）。
 * P4/P7 投影与 dayOutcome 同序同阈：
 *   - P4 同票：该账户该票已开仓（open），或本投影已为其生成入场（同序防双计划——引擎下个处理日
 *     同样 skip position-exists）→ 不生成。
 *   - P7 容量：每账户候选按 signal_id 升序（= dayOutcome 执行同序）仅取前 (maxPositions − 已开仓数
 * + 入场日 ≤ D 的投影出场数) 个生成 entry 类（先出后进，③；释放口径见
 *     projectedExitDateOf）；其余不生成（不再出现「持仓 1 + 计划 5」超五仓投影）。
 * - A-3c 资金闸（增补）：entry 类生成前套 belowMinSleeveCash（与引擎
 *     finalizePlan 同一函数）——池填不满半个袖套 → 引擎必 skip partial-sleeve-cash，投影
 *     同样不列出（此前只模拟 insufficient-cash 这半档近似，队列会列出引擎终将跳过的入场）。
 * **只碰资金侧**：槽位口径（P7 同日先出后进）与资金口径是两套既定设计、不要统一（注记）。
 * 顺延诚实化：exitDue 当日无 bar/封板、entry 类停牌/数据缺口——reason 注明「以代码判定为准」，
 * 不再让周末跳日投影表现为确定执行（真实顺延由引擎以真实bar序列判定）。
 */
export function buildPendingOps({ asOfDate, signals, downSignals, barsByTicker, ledgerTrades, accounts, cfg, confirmedAsOf = null }) {
  const ops = []
  const observations = []
  const meta = { skippedByCapacity: {} }
  const nextDay = nextTradingDayOf(asOfDate)
  const openTickers = { A: new Set(), B: new Set() } // 按角色聚合（A 盘 / B 盘独立五仓；跨市场不挤占——本市场信号池内）
  for (const r of ledgerTrades) if (r.status === 'open') openTickers[roleOfAccount(r.account_id)]?.add(String(r.ticker))
  const plannedTickers = { A: new Set(), B: new Set() } // 本投影已生成入场的同票（P4 与 dayOutcome 同序防双计划）
  const plannedDates = { A: [], B: [] } // 本投影已生成入场的日期（按日计容量——先出后进）
  const capOpen = { A: openTickers.A.size, B: openTickers.B.size } // P7 已开仓数（asOf 时点）
  // 同日「先出后进」（收尾修批，**反转D-1「投影保守不改」**）：
  // 投影层释放【入场日 ≤ D】到期的出场槽位——CN-A 600105.SS 实证：09-10 002739.SZ 到期
  // 出场（同账户同日），旧口径 capRemaining = 5−5 = 0 → 队列不列 600105.SS 入场，与台账不一致
  // （观察手册已知缺口）。投影出场日为日历口径（周末跳日，节假日/停牌/封板未知——
  // 与 exitDue/earlyExit 投影同档，真实执行以 bar 序列为准）；仅 > asOf 的出场参与释放
  // （≤ asOf 仍未平 = 引擎未执行，不承诺槽位）。P4 同票守卫仍保守（不因出场放行同票再入场）。
  const freedAt = { A: [], B: [] } // [{ date, ticker }]
  /**
   * 投影出场日（日历口径，与 exitDue/earlyExit 投影同档：周末跳日、节假日/停牌/封板未知）：
   * （该票最早合格 down 信号 T0 后首个交易日，且严格晚于入场日）优先，否则
   * （基线后第 exitHorizon 个交易日；EX-4 守卫：不早于入场次日）。仅供槽位释放容量投影，
   * 不生成 ops（ops 的 exitDue/earlyExit 仍按 nextDay 判定）。
   */
  function projectedExitDateOf(row) {
    const ticker = String(row.ticker)
    const entryD = String(row.entry_bar_date ?? '')
    let e4 = null
    for (const d of downSignals ?? []) {
      if (String(d?.ticker) !== ticker) continue
      const t0 = String(d?.t0 ?? '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t0)) continue
      const xd = nextTradingDayOf(t0)
      if (String(xd) <= entryD) continue
      if (!e4 || xd < e4) e4 = xd
    }
    const baseDate = String(row.baseline_date ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) return e4 // 基线缺失：只可能走
    const t5 = addWeekdays(baseDate, Number(cfg.exitHorizon))
    const e3 = String(t5) <= entryD ? addWeekdays(entryD, 1) : t5
    return e4 && String(e4) <= String(e3) ? e4 : e3
  }
  for (const r of ledgerTrades) {
    if (r.status !== 'open') continue
    const role = roleOfAccount(String(r.account_id))
    if (!freedAt[role]) continue
    const d = projectedExitDateOf(r)
    if (d && String(d) > String(asOfDate)) freedAt[role].push({ date: String(d), ticker: String(r.ticker) })
  }
  const freedCountUpTo = (role, date) => freedAt[role].filter((x) => x.date <= String(date)).length
  /** 投影时点 D 的预计开仓数 = 已开仓 − 已释放出场 + 本投影已计划（同日先出后进）。 */
  const projectedOpenAt = (role, date) => capOpen[role] - freedCountUpTo(role, date)
    + plannedDates[role].filter((d) => d <= String(date)).length
  const skipAudit = (row, reason) => {
    const key = String(row.account_id ?? '?')
    const bucket = meta.skippedByCapacity[key]
      ?? (meta.skippedByCapacity[key] = { count: 0, tickers: [], reasons: { 'position-exists': [], 'max-positions': [] } })
    bucket.count += 1
    bucket.tickers.push(String(row.ticker))
    bucket.reasons[reason].push(String(row.ticker))
  }
  const cashOf = (acct) => Number(accounts?.[acct]?.cash ?? 0)
  const sameDay = (a, b) => String(a) === String(b)
  /** 真实 bar 收盘（仅 date ≤ asOf 且 bar 存在才可信）；否则 null（未知）。 */
  const knownClose = (ticker, date) => {
    if (String(date) > asOfDate) return null
    const b = (barsByTicker.get(ticker) ?? []).find((x) => String(x.date) === String(date))
    return b && b.close != null ? Number(b.close) : null
  }
  const byKey = (a, b) => String(a).localeCompare(String(b))
  const push = (item) => ops.push(item)
  const pushObs = (item) => observations.push(item)
  /** ≤ asOf 的 bars（F1/F2 防前视：顺延判定只以时点已知数据为准）。 */
  const barsAsOf = (ticker) => (barsByTicker.get(ticker) ?? []).filter((b) => String(b.date) <= asOfDate)
  /**
   * entry 类顺延诚实注：ticker 最新 bar 停在【该市场已收盘确认日】之前 → 停牌/数据缺口
   * （基准从 asOfDate 改为 confirmedAsOf——盘中未收盘日的 bar 不作新鲜基准
   *  confirmedAsOf 由 IO 边界注入，缺省回落 asOfDate，纯函数性不变）。
   */
  const freshBase = String(confirmedAsOf ?? asOfDate)
  const stalenessNote = (ticker) => {
    const last = barsAsOf(ticker).at(-1)
    if (!last || String(last.date) >= freshBase) return '' // 正常（bar 新鲜）→ 不注
    return `（该股最新 bar 停在 ${String(last.date)}——停牌/数据缺口——实际入场顺延至首个可成交开盘 bar，以代码判定为准）`
  }
  /** exitDue 顺延诚实注（planExit同判：真实第N根收盘bar / 封板顺延）。 */
  const exitDueNote = (row) => {
    const n = Number(cfg.exitHorizon)
    const bars = barsAsOf(String(row.ticker ?? ''))
    const limitPct = limitPctOf(marketOfAccount(String(row.account_id ?? '')), String(row.ticker ?? ''), row.name ?? null)
    const realT5 = nthBarAfter(bars, String(row.baseline_date ?? ''), n, 'close')
    if (!realT5) return `（若 ${nextDay} 无收盘 bar——休市/停牌/数据缺失——自动顺延至下一可成交日，以代码判定为准）`
    if (limitPct != null && sealedDownClose(bars, realT5, limitPct)) {
      const idx = bars.findIndex((b) => String(b.date) === String(realT5.date))
      for (let i = idx + 1; i < bars.length; i++) {
        if (bars[i].close != null && !sealedDownClose(bars, bars[i], limitPct)) {
          return `（第 ${n} 根收盘 bar 为 ${String(realT5.date)}，当日收盘跌停封板无法成交 → 顺延至 ${String(bars[i].date)}，以代码判定为准）`
        }
      }
      return `（第 ${n} 根收盘 bar 为 ${String(realT5.date)}，收盘跌停封板未解 → 顺延至下一可成交收盘日，以代码判定为准）`
    }
    return `（第 ${n} 根收盘 bar 已现于 ${String(realT5.date)} 而引擎未执行——实际已顺延，以代码判定为准）`
  }

  /**
   * 投影入场日（容量判定用；与主循环同式）：A = 有效锚次一交易日；B = 触发日次一交易日
   * （未定/已作废/入场日已过 → null，不占容量）。**容量必须按引擎执行序判定**——逐日推进
   * （同日先出后进、同日内 signal_id 升序），否则跨日候选互相看不见（09-09 的 A 与 09-10 的 B
   * 同时放行 → 超五仓投影）。
   */
  function projectedEntryDateOf(row) {
    const sig = signals.get(String(row.signal_id))
    if (!sig) return null
    const base = baselineOf(sig)
    if (!base) return null
    const ticker = String(row.ticker)
    if (roleOfAccount(String(row.account_id)) === 'A') {
      const effFromA = String(sig.t0) > base.baselineDate ? String(sig.t0) : base.baselineDate
      const d = addWeekdays(effFromA, 1)
      return d > asOfDate ? d : null
    }
    const fl = floorLowerOf(sig)
    if (!fl) return null
    const effFrom = String(sig.t0) > base.baselineDate ? addDays(String(sig.t0), -1) : base.baselineDate
    for (let n = 1; n <= Number(cfg.bTriggerWindow); n++) {
      const prevClose = knownClose(ticker, addWeekdays(addWeekdays(effFrom, n), -1))
      if (prevClose == null) return null // 待判定（无确定入场日）
      if (prevClose < fl.floorLower) {
        const d = addWeekdays(addWeekdays(effFrom, n), 1)
        return d > asOfDate ? d : null
      }
    }
    return null // 三日未触发 → expireB
  }
  // —— A 盘入场 / B 盘触发·作废·待查：按【投影入场日 → signal_id】排序（= 引擎逐日执行序）——
  const waiting = ledgerTrades.filter((r) => r.status === 'waiting')
    .map((row) => ({ row, d: projectedEntryDateOf(row) }))
    .sort((a, b) => byKey(a.d ?? '9999-12-31', b.d ?? '9999-12-31') || byKey(a.row.signal_id, b.row.signal_id))
    .map((x) => x.row)
  for (const row of waiting) {
    const sig = signals.get(String(row.signal_id))
    if (!sig) continue
    const ticker = String(row.ticker)
    const base = baselineOf(sig)
    if (!base) continue // 将 skip data-gap，非队列（诚实：不列注定作废）
    // planEntry 同锚同守卫：B 档有效锚 = max(基线日, t0-1)；
    // A 档有效锚 = max(基线日, t0)（同日锚顺延 T0+1，与 planEntry 同式）。
    const effFrom = String(sig.t0) > base.baselineDate ? addDays(String(sig.t0), -1) : base.baselineDate
    const effFromA = String(sig.t0) > base.baselineDate ? String(sig.t0) : base.baselineDate
    if (roleOfAccount(row.account_id) === 'A') {
      const entryD = addWeekdays(effFromA, 1) // A 档有效锚次一 bar（投影）
      if (entryD <= asOfDate) continue // 过去/当日——引擎已处理或在途，非「未来队列」
      // P4 同票（已开仓或本投影已计划）→ 不生成（dayOutcome 同日同序 skip position-exists）
      if (openTickers.A.has(ticker) || plannedTickers.A.has(ticker)) { skipAudit(row, 'position-exists'); continue }
      // P7 容量：按 signal_id 升序仅取前 (max − 已开仓 + 入场日 ≤ D 的投影出场) 个
      
      if (projectedOpenAt('A', entryD) >= Number(cfg.maxPositions)) { skipAudit(row, 'max-positions'); continue }
      const cash = cashOf('A')
      if (cash <= 0) continue 
      // A-3c 最小有效仓位闸（引擎finalizePlan同源belowMinSleeveCash）：
      // 池填不满半个袖套 → 引擎必 skip partial-sleeve-cash，投影不再列出该笔（此前只模拟
      // insufficient-cash，队列会列出引擎终将跳过的入场）。**只碰资金侧**：槽位口径
      // （P7 同日先出后进）与资金口径是两套既定设计、不统一，见规范注记。
      if (belowMinSleeveCash(cash, cfg)) continue
      push({
        action: 'entryA', ticker, date: entryD, priceBasis: 'open', signalId: String(row.signal_id),
        account: roleOfAccount(String(row.account_id)),
        amount: round2(Math.min(Number(cfg.budget), cash)),
        reason: `次一交易日（${entryD}）开盘买入${stalenessNote(ticker)}；成交价以实际开盘价为准（金额为计划投入）`,
      })
      plannedTickers.A.add(ticker)
      plannedDates.A.push(entryD)
      continue
    }
    // B 档：引擎同口径投影（D_n = 有效锚后第n个交易日，前收 = D_n前一交易日收盘—— 与planEntry同锚）
    const fl = floorLowerOf(sig)
    if (!fl) continue // B2 字段缺 → 将 skip data-gap（非队列）
    let decide = null // {kind:'trigger', n, dn} | {kind:'pending', n, dn, prevD} | {kind:'expire'}
    for (let n = 1; n <= Number(cfg.bTriggerWindow); n++) {
      const dn = addWeekdays(effFrom, n)
      const prevD = addWeekdays(dn, -1)
      const prevClose = knownClose(ticker, prevD)
      if (prevClose == null) { decide = { kind: 'pending', n, dn, prevD }; break }
      if (prevClose < fl.floorLower) { decide = { kind: 'trigger', n, dn }; break }
    }
    if (!decide) decide = { kind: 'expire' }
    if (decide.kind === 'trigger') {
      const entryD = addWeekdays(decide.dn, 1)
      if (entryD <= asOfDate) continue
      // P4/P7 同 A 档：B 观察盘为独立五仓账户，已开仓数与同票守卫同序（修复；
      // ③：容量再释放入场日 ≤ D 的投影出场槽位——先出后进）
      if (openTickers.B.has(ticker) || plannedTickers.B.has(ticker)) { skipAudit(row, 'position-exists'); continue }
      if (projectedOpenAt('B', entryD) >= Number(cfg.maxPositions)) { skipAudit(row, 'max-positions'); continue }
      // A-3c 最小有效仓位闸（同 A 档；与引擎 finalizePlan 共用 belowMinSleeveCash——
      // 引擎对该笔的判定用的是同一账户现金池，故投影同一把尺子）。
      const cashB = cashOf('B')
      if (belowMinSleeveCash(cashB, cfg)) continue
      push({
        action: 'entryB', ticker, date: entryD, priceBasis: 'open', signalId: String(row.signal_id),
        account: roleOfAccount(String(row.account_id)),
        triggerDay: decide.n, amount: round2(Math.min(Number(cfg.budget), cashB)),
        reason: `第 ${decide.n} 个观察日收盘价低于 AI 预估区间下限 → 预计于 ${entryD} 开盘买入${stalenessNote(ticker)}（金额为计划投入）`,
      })
      plannedTickers.B.add(ticker)
      plannedDates.B.push(entryD)
    } else if (decide.kind === 'pending') {
      pushObs({
        action: 'pendingCheck', ticker, checkDate: decide.dn, signalId: String(row.signal_id),
        account: roleOfAccount(String(row.account_id)),
        date: decide.dn, // QA：契约缺 date（前端类型必填、mock 带 date）→ 补；与 checkDate 同值，排序键不变
        dependsOn: `close of ${decide.prevD}`, checkDay: decide.n,
        reason: `第 ${decide.n} 个观察日尚未收盘 → 需待当日收盘价确认后才判断是否触发（暂无确定动作）`,
      })
    } else {
      const d3 = addWeekdays(effFrom, Number(cfg.bTriggerWindow))
      pushObs({
        action: 'expireB', ticker, date: String(d3) > asOfDate ? d3 : asOfDate, priceBasis: null,
        account: roleOfAccount(String(row.account_id)),
        signalId: String(row.signal_id), amount: null,
        reason: `今日判定作废：连续 3 个观察日收盘价均未低于 AI 预估区间下限，不再跟进`,
      })
    }
  }

  // —— 出场（优先于，open行trade_id升序）——
  const openRows = ledgerTrades.filter((r) => r.status === 'open')
    .sort((a, b) => byKey(a.trade_id, b.trade_id))
  for (const row of openRows) {
    const ticker = String(row.ticker)
    // ③ 提前平仓：明日即到期的 down 信号（- 同阈已由downSignals过滤）
    const down = downSignals
      .filter((d) => d.ticker === ticker && sameDay(nextTradingDayOf(String(d.t0)), nextDay) && nextDay > String(row.entry_bar_date))
      .sort((a, b) => byKey(a.created_at, b.created_at) || byKey(a.id, b.id))[0]
    if (down) {
      push({ action: 'earlyExit', ticker, date: nextDay, priceBasis: 'open', signalId: String(down.id), account: roleOfAccount(String(row.account_id)), amount: null, reason: `今晚出现看跌信号（AI 预测向下）→ 预计于 ${nextDay} 开盘提前卖出${sameDayCaveat()}，不再等待观察期届满` })
      continue
    }
    // ② 到期出场：T+5 恰好次日 → 次日收盘（D-2：amount = 今日收盘市值估算，标注估算）
    const t5d = addWeekdays(String(row.baseline_date ?? ''), Number(cfg.exitHorizon))
    if (sameDay(t5d, nextDay)) {
      const bars = barsAsOf(ticker)
      const useAdjusted = bars.some((b) => b?.adjustedClose != null)
      const adjCloseOf = (b) => (useAdjusted && b?.adjustedClose != null ? b.adjustedClose : b.close)
      const last = bars.at(-1)
      const mark = last ? Number(adjCloseOf(last)) : null
      const estAmount = Number.isFinite(mark) && mark > 0 && Number(row.shares) > 0 ? round2(Number(row.shares) * mark) : null
      push({
        action: 'exitDue', ticker, date: nextDay, priceBasis: 'close', signalId: String(row.signal_id),
        account: roleOfAccount(String(row.account_id)),
        amount: estAmount,
        reason: `预测观察期届满（第 ${Number(cfg.exitHorizon)} 个交易日）→ 预计于 ${nextDay} 收盘卖出${exitDueNote(row)}；金额为估算值（按今日收盘市值）`,
      })
    }
  }

  /** 通用顺延注：无 bar 日（休市/停牌）真实执行顺延——日期投影非确定执行。 */
  function sameDayCaveat() {
    return `（若 ${nextDay} 无开盘 bar——休市/停牌——顺延至下一可成交日，以代码判定为准）`
  }

  // 确定性排序：date asc → action asc → ticker asc → signalId asc（ops 与 observations 同一比较器）
  const cmp = (a, b) =>
    byKey(a.date ?? a.checkDate ?? '', b.date ?? b.checkDate ?? '')
    || byKey(a.action, b.action)
    || byKey(a.ticker, b.ticker)
    || byKey(a.signalId, b.signalId)
  ops.sort(cmp)
  observations.sort(cmp)
  return { ops, observations, meta }
}

// ── 收益归因（设计稿：本周已实现/未实现按股分解，后端派生纯函数，零 LLM）────
// 窗口 (W_prev, W_now]：W_prev/W_now = 该账户最近两个 public=1 周锚点（与 weekPair/weekChange 同轴；
// finalizeWeekAnchors 保证每账户每周最新处理日 public=1，故 W_now = asOf 一致）。
// 每账户独立分解（B5 机检核心：Σ已实现 + Σ未实现 = 该账户 weekChange.amount ± 0.01（舍入））：
//   已实现（exit.barDate ∈ 窗口）按 ticker 分组：
//     - entry ≤ W_prev（窗口前建仓）：窗口归属已实现 = (invested + pnl) − shares × mark(W_prev)
// —— 即整笔 pnl 扣掉窗口前已计入上周权益的浮动盈亏（设计稿 「= 该笔 pnl.amount」
//            仅对窗口内建仓成立；跨窗口平仓按整笔 pnl 会双计、恒等式破裂——以 B5 恒等式为准）。
//     - entry > W_prev（窗口内建仓）：已实现 = pnl.amount（整笔盈亏均属窗口）。
//   未实现（窗口结束时仍持仓）按 ticker 分组：
//     - entry ≤ W_prev：shares × (mark(W_now) − mark(W_prev))
//     - entry > W_prev：shares × mark(W_now) − invested（用台账 invested——round2(股数×原始开盘价)，
//       与展示 entry_price 略有差；台账值为动账真值，保恒等式零漂移）。
//   mark(d) = 该票 bar ≤ d 的最后一根 close；复权开关与 dayOutcome 同（该时点 bars 含 adjustedClose 即用）。
//   诚实边界（B11）：任一「entry ≤ W_prev」的参与仓缺 mark(W_prev) → 整体冻结返回 null
//   （面板显「归因数据生成中」，不假数）；周锚点不足 2 个 → null。mark(W_now) 缺失时按台账口径
//   回退 entry_price（dayOutcome 快照同款 fallback，欠账有 note）。
//   随 freezeOutput 重放 diff=0：纯 DB 派生，无时间/随机/网络。
export function computeWeeklyAttribution({ market, snapByAcct, tradesRaw, barsByTicker, nameByTicker }) {
  const accIds = [`${market}-A`, `${market}-B`]
  const weekOf = (id) => {
    const pts = (snapByAcct.get(id) ?? []).filter((r) => Number(r.public) === 1)
    if (pts.length < 2) return null
    return { from: String(pts[pts.length - 2].bar_date), to: String(pts[pts.length - 1].bar_date) }
  }
  const win = weekOf(accIds[0])
  if (!win) return null // 首周/样本不足 → 归因数据生成中（B11）
  const accounts = []
  for (const accId of accIds) {
    const rowsMap = new Map() // ticker → { name, realized, unrealized }
    let frozen = false
    const markAt = (ticker, date, fallbackEntry) => {
      const bars = barsByTicker.get(ticker) ?? []
      const dayBars = bars.filter((b) => String(b.date) <= date)
      const useAdjusted = useAdjustedOf(dayBars) // 全序列皆 adj 才启用
      const adjCloseOf = (b) => (useAdjusted && b?.adjustedClose != null ? b.adjustedClose : b.close)
      const last = dayBars[dayBars.length - 1]
      // 与 dayOutcome 快照 mark 语义逐字同源：无 bar → entry fallback；有 bar → 有限值即用
      // （零/负收盘也照用——快照就是这么记的，防恒等式漂移）；非有限 → entry fallback。
      if (!last) return fallbackEntry ?? null
      const v = Number(adjCloseOf(last))
      return Number.isFinite(v) ? v : (fallbackEntry ?? null)
    }
    // 账户周窗（同市场 A/B 同轴，防御性取自身锚点——缺则整体 B11 冻结）
    const winSelf = weekOf(accId)
    if (!winSelf) return null
    const touch = (ticker, name) => {
      if (!rowsMap.has(ticker)) rowsMap.set(ticker, { name: name ?? null, realized: 0, unrealized: 0, hasRealized: false, hasUnrealized: false })
      return rowsMap.get(ticker)
    }
    for (const r of tradesRaw) {
      if (String(r.account_id) !== accId) continue
      const ticker = String(r.ticker)
      const name = nameByTicker.get(ticker) ?? r.name ?? null
      const entryD = String(r.entry_bar_date ?? '')
      const shares = Number(r.shares)
      if (!Number.isFinite(shares) || shares <= 0) continue
      if (r.status === 'closed') {
        const exitD = String(r.exit_bar_date ?? '')
        if (exitD <= winSelf.from || exitD > winSelf.to) continue // 窗口外平仓 → 无本周归属
        if (entryD <= winSelf.from) {
          const mPrev = markAt(ticker, winSelf.from, null)
          if (mPrev == null) { frozen = true; break } // 缺周前每股收盘价 → 不假数（B11）
          const row = touch(ticker, name)
          row.realized += (Number(r.invested) + Number(r.pnl)) - shares * mPrev
          row.hasRealized = true
        } else {
          const row = touch(ticker, name)
          row.realized += Number(r.pnl)
          row.hasRealized = true
        }
      } else if (r.status === 'open') {
        const mNow = markAt(ticker, winSelf.to, Number(r.entry_price))
        if (entryD <= winSelf.from) {
          const mPrev = markAt(ticker, winSelf.from, null)
          if (mPrev == null) { frozen = true; break } // B11
          const row = touch(ticker, name)
          row.unrealized += shares * (mNow - mPrev)
          row.hasUnrealized = true
        } else {
          const row = touch(ticker, name)
          row.unrealized += shares * mNow - Number(r.invested)
          row.hasUnrealized = true
        }
      }
    }
    if (frozen) return null // 整体冻结 → 归因数据生成中（B11 无假数）
    const rows = []
    let realizedRaw = 0
    let unrealizedRaw = 0
    for (const [ticker, r] of [...rowsMap.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
      if (!r.hasRealized && !r.hasUnrealized) continue // 零贡献行不占版面
      realizedRaw += r.realized
      unrealizedRaw += r.unrealized
      rows.push({
        ticker,
        name: r.name,
        realized: r.hasRealized ? round2(r.realized) : null,
        unrealized: r.hasUnrealized ? round2(r.unrealized) : null,
      })
    }
    const realized = round2(realizedRaw)
    const unrealized = round2(unrealizedRaw)
    accounts.push({ id: accId, realized, unrealized, total: round2(realizedRaw + unrealizedRaw), rows })
  }
  return { week: win, accounts }
}

// ── 纯函数 8：AC-13 周指标（几何口径）+ 重放规范化序列化 ────────────────

/**
 * 周指标：输入 = 单账户 public=1 快照行（升序）。
 * r_i = E_i/E_{i-1}−1；geoMeanPct = ((Π(1+r_i))^(1/n) − 1)×100；annualizedPct = (Π(1+r_i))^(52/n) − 1 百分数。
 * 四段口径（核对：周均 N≥2 即显示、N=1 才是「—」；annual=8 =「年化正常显示」阈值
 * 外推带 = 4≤N<8（带下界4为固定口径））：
 *   n < metricMinWeeksMean(2)          → 「数据积累中（样本不足）」（geoMeanPct=null, sufficient=false）
 *   2 ≤ n < 4                          → 显示几何（extrapolated=false；样本过少不标外推）
 *   4 ≤ n < metricMinWeeksAnnual(8)    → 显示几何 + 「外推自 N 周」(extrapolated:true；年化不显示)
 *   n ≥ 8                              → 显示年化（extrapolated:false）
 */
export function computeWeekRates(snapRows, cfg) {
  const rows = (snapRows ?? []).filter((r) => Number.isFinite(Number(r.equity)) && Number(r.equity) > 0)
  const n = Math.max(0, rows.length - 1)
  if (n < Number(cfg.metricMinWeeksMean)) {
    return { count: n, geoMeanPct: null, annualizedPct: null, sufficient: false, extrapolated: false, note: '数据积累中（样本不足）' }
  }
  let prod = 1
  for (let i = 1; i < rows.length; i++) {
    prod *= Number(rows[i].equity) / Number(rows[i - 1].equity)
  }
  const geo = (Math.pow(prod, 1 / n) - 1) * 100
  if (n < Number(cfg.metricMinWeeksAnnual)) {
    // 外推带 = 4 ≤ N < 8；N=2/3 显示几何、不标外推
    const extrapolated = n >= 4
    return {
      count: n, geoMeanPct: round2(geo), annualizedPct: null, sufficient: true, extrapolated,
      note: extrapolated ? `外推自 ${n} 周（结论按月读）` : `样本 ${n} 周 · 结论按月读`,
    }
  }
  const annual = (Math.pow(prod, 52 / n) - 1) * 100
  return { count: n, geoMeanPct: round2(geo), annualizedPct: round2(annual), sufficient: true, extrapolated: false, note: `样本 ${n} 周` }
}

/** 重放比对用规范化序列化：固定键序（ASCII）+ round2 + 剔除挥发性时间戳。 */
const VOLATILE_FIELDS = new Set(['created_at', 'updated_at', 'entry_time', 'exit_time', 'fetched_at', '_dirty'])
export function freezeOutput(bundle) {
  return JSON.stringify(canonicalize(bundle))
}
function canonicalize(v) {
  if (Array.isArray(v)) return v.map((x) => canonicalize(x))
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) {
      if (VOLATILE_FIELDS.has(k)) continue
      out[k] = canonicalize(v[k])
    }
    return out
  }
  if (typeof v === 'number' && Number.isFinite(v)) return round2(v)
  return v === undefined ? null : v
}

/**
 * 账本现金确定性推导（根因修复，** 公式更正 **，防回归）。
 * 根因（09-07）：advanceMarket 曾以 `cash = initial_cash` 初始化 ledger——首跑（cursor 空）恰好正确，
 * 但【多日重跑】（cursor 非空、days>1）时 pf_trades 已含历史动账，再以初始值起步会把已扣的 open
 * 投入重复计入，快照 cash=100000、equity=100000+positionsValue。
 * **公式更正（框架重析 - 判决）**：原式 closed 项写 `+ (invested + pnl)` 多计了
 * 已平仓本金 Σclosed invested（入场时已扣、平仓时只回 invested+pnl，净效应 = +pnl）。正确式：
 *   cash(acct) = initial_cash − Σ invested(status='open') + Σ pnl(status='closed')
 *   —— open 投入已扣；closed 只计盈亏（本金回流与入场扣减相抵）；waiting/expired/skipped 零动账
 *   （fees=0 设计无费用项）；与 dayOutcome 单日动账逐笔同口径；首跑零动账推导 ≡ initial_cash（恒等）。
 * 实证：AX-A 09-09 快照 equity 159,864.50 / cash 62,126.31，差额 59,977.78 = Σclosed invested
 * （ILU+NAB+NHC），真值 99,886.72 / 2,148.53。
 * **恒等式断言（逐日累加 ≡ 推导，探针）**：Σ 每笔动账（open −invested / closed +pnl）= 上式；
 * 且 `deriveCashFromTrades(initial, trades, acct) === 最后一根快照 cash`（无费用/无外部出入金时）。
 * 测试锚：test-portfolio-cash-derive.mjs「逐日累加 ≡ 日快照 cash」/ scripts/audit-portfolio-daily.mjs ③。
 * 纯函数：trades 为 Map(trade_id→row) 或行数组；无 Date.now/随机/网络；可导出供测试。
 * 注：Σ 分项顺序与逐日动账的浮点累加或差 1e-12 级，快照/展示均经 round2 吸收。
 */
export function deriveCashFromTrades(initialCash, trades, accountId) {
  let cash = Number(initialCash)
  if (!Number.isFinite(cash)) return 0 // 防御：非法初值 → 0（宁少不多，走 insufficient-cash 诚实跳过）
  const rows = trades instanceof Map ? trades.values() : trades
  for (const r of rows ?? []) {
    if (String(r.account_id) !== String(accountId)) continue
    const invested = Number.isFinite(Number(r.invested)) ? Number(r.invested) : 0
    if (r.status === 'open') cash -= invested
    else if (r.status === 'closed') cash += Number.isFinite(Number(r.pnl)) ? Number(r.pnl) : 0 // 只回盈亏
  }
  return cash
}

// ── cron 入口（IO 边界）────────────────────────────────────────────────

const benchCacheByIndex = new Map()

/** 单路由基准日线取数：route='yahoo' → 5y chart；route='eodhd' → 指数日线（from 缺省=不带上限）。
 *  与 pipeline 的 fetchBenchmarkBars 共用同一实现（兜底路由只有一处，防两份口径漂移）。 */
export async function fetchBenchbarByRoute({ route, symbol, indexId }, { from } = {}) {
  if (route === 'yahoo') {
    const r = await fetchYahooChart5y(symbol)
    const bars = (r?.bars ?? [])
      .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), open: Number(b?.open), close: Number(b?.close) }))
      .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close) && b.close > 0)
      .sort((a, b) => a.date.localeCompare(b.date))
    if (!bars.length) throw new Error(`${symbol} daily bars empty`)
    return bars.map((b) => ({ ...b, indexId, source: 'yahoo-chart-v8' }))
  }
  // EODHD 指数端点按 1 年窗口拉（1 call/日/市场，持久化"日线全量"足够覆盖起算日与重放窗口——轴取 ≥ start_date）
  const r = await fetchEodIndexBars(symbol, from ? { from } : {})
  if (!r.ok) throw new Error(`EODHD ${symbol} 无日线（${r.code ?? r.error}）`)
  const bars = (r.bars ?? [])
    .map((b) => ({ date: String(b?.date ?? '').slice(0, 10), open: Number(b?.open), close: Number(b?.close) }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close) && b.close > 0 && b.open != null && b.open > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
  if (!bars.length) throw new Error(`${symbol} 无有效日线（open/close 均需>0）`)
  return bars.map((b) => ({ ...b, indexId, source: 'eodhd-index' }))
}

/** 主路由 + 兜底路由取数（src.fallback，主路由失败才回落；两者皆失败抛错）。
 *  返回 { bars, via, viaFallback }：viaFallback=true 时调用方**只补缺不改写既有行**（见 HK 注释）。 */
export async function fetchBenchbarWithFallback(src, { from, fallbackFrom = '2025-09-01' } = {}) {
  if (!src) throw new Error('benchmark source missing')
  try {
    return { bars: await fetchBenchbarByRoute(src, { from }), via: src.route, viaFallback: false }
  } catch (err) {
    if (!src.fallback) throw err
    console.log(`[benchmark] ${src.indexId} 主路由 ${src.route}:${src.symbol} 取数失败（${err?.message ?? err}）→ 回落 ${src.fallback.route}:${src.fallback.symbol}`)
    const bars = await fetchBenchbarByRoute({ ...src, ...src.fallback }, { from: fallbackFrom })
    return { bars, via: src.fallback.route, viaFallback: true }
  }
}

/** 依路由拉取市场基准日线（PF_BENCHMARK_SOURCES：HK=Yahoo ^HSI（失败回落 EODHD HSI.INDX）
 *  / CN=EODHD CSI300.INDX / AX=EODHD AXJO.INDX）。 */
async function fetchBenchbarData(market) {
  const src = PF_BENCHMARK_SOURCES[market]
  if (!src) throw new Error(`unknown market ${market}`)
  return fetchBenchbarWithFallback(src, { from: '2025-09-01' })
}

/**
 * 市场基准日线落地 pf_benchmark_bars（幂等 upsert，复合 PK (index_id, bar_date)；与裁决同源路由）。
 * 注意 from 起点：CN/AX 只用近期窗（EODHD 一次拉 09-01 起，够轴；重放/折算锚点只读 ≥ start_date 的行）。
 * 兜底路由（viaFallback）改走 DO NOTHING：只补缺失日，不改写既有行——理由见 PF_BENCHMARK_SOURCES.HK 注释。
 */
async function ensureBenchmarkBars(db, market) {
  const src = PF_BENCHMARK_SOURCES[market]
  const now = Date.now()
  const cached = benchCacheByIndex.get(src?.indexId)
  if (!cached?.bars || now - cached.at >= 6 * 3600_000) {
    const { bars, viaFallback } = await fetchBenchbarData(market)
    benchCacheByIndex.set(src.indexId, { at: now, bars, viaFallback })
  }
  const { bars, viaFallback } = benchCacheByIndex.get(src.indexId)
  const upsert = db.prepare(viaFallback
    ? `INSERT INTO pf_benchmark_bars (index_id, bar_date, open, close, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(index_id, bar_date) DO NOTHING`
    : `INSERT INTO pf_benchmark_bars (index_id, bar_date, open, close, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(index_id, bar_date) DO UPDATE SET open=excluded.open, close=excluded.close, source=excluded.source, fetched_at=excluded.fetched_at`)
  for (const b of bars) upsert.run(b.indexId, b.date, b.open, b.close, b.source, Date.now())
  return bars
}

/**
 * 候选闸口径切换标注（绝对概率0.65 → 当日相对分位P72，）。
 * 由 advanceMarket 写在【首个以分位闸推进的交易日】的 A/B 快照 note 上——曲线在该日的跳变可在数据里
 * 被解释；幂等（本市场已有该标注即不再写；绝对阈值回滚模式不写）。改口径才改此常量，勿随手改文案
 * （LIKE 匹配依赖本串）。
 */
export const CANDIDATE_GATE_SWITCH_NOTE = '候选闸口径切换：绝对概率 0.65 → 当日 P72 分位'

/** 各市场「连续推进失败」计数（进程内）。进程重启即清零——本计数
 *  只用于「别为一次网络抖动打扰人」，跨重启的长期停摆由 auditPortfolioFreshness 抓。 */
const advanceFailStreak = new Map()

/**
 * cron 入口：逐市场推进，固定序 HK→CN→AX（市场间零耦合、独立事务——一市场就绪先走不阻塞他市场）。
 * 每市场：先 upsert 当日基准 bar（路由 PF_BENCHMARK_SOURCES[market]）→ 读输入 → 逐日推进（数据驱动游标）→
 * 事务写账本+快照。幂等：无新 bar 日即零写早退；崩溃重跑安全（游标 = max(pf_equity_snapshots.bar_date) 按市场分桶）。
 * opts.fetchBenchmark=false：离线重放用（基准 bars 由调用方预置）。
 * opts.now：收盘确认闸的「现在」时刻（Date | ms | ISO；默认墙钟）——重放注入固定值即确定性。
 */
export async function runPortfolioTick(db, asOfIso, opts = {}) {
  const cfg = LIMITS.portfolio
  const asOfDate = hktDate(asOfIso)
  if (!asOfDate) return { advanced: 0, reason: 'bad-asof' }
  const total = { advanced: 0, lastDay: null, perMarket: {} }
  for (const market of PF_MARKETS) {
    try {
      if (opts.fetchBenchmark !== false) await ensureBenchmarkBars(db, market)
      const r = advanceMarket(db, market, asOfDate, cfg, opts)
      total.advanced += r.advanced
      total.perMarket[market] = r
      if (r.lastDay && (!total.lastDay || String(r.lastDay) > String(total.lastDay))) total.lastDay = r.lastDay
      advanceFailStreak.delete(market)
    } catch (err) {
      const msg = String(err?.message ?? err)
      console.log(`[portfolio] ${market} 市场本轮未推进（非致命，他市场不阻塞）：${msg}`)
      // 连续失败告警：行情源故障（Yahoo 429即此类）
      // 会让该市场**每一 tick**都抛在这里——旧实现只打一行日志，站点与健康面全绿，
      // 直到几天后用户发现"数据过期"。计入连续次数：≥ advanceFailAlertTicks（默认 3，
      // 即 ~3 个 tick）才告警，单次网络抖动不打扰；恢复即清零。节流键固定（scope+固定
      // message），反复失败在 minIntervalMs 内只提醒一次；明细走 context。
      const streak = (advanceFailStreak.get(market) ?? 0) + 1
      advanceFailStreak.set(market, streak)
      if (streak >= Math.max(1, cfg.advanceFailAlertTicks)) {
        void notifyOpsError('portfolio 市场推进失败', new Error('基准行情取数/推进连续失败：该市场账本不会前进（行情源故障，先查基准序列取数路径）'), {
          market, consecutiveTicks: streak, error: msg.slice(0, 300),
        })
      }
      total.perMarket[market] = { advanced: 0, reason: 'skipped', error: msg, failStreak: streak }
    }
  }
  // 周锚点判定（回补修正：当周新 bar 入轴后，旧行 public 翻 0/1——每账户每周至多一行 public=1；
  // weekLast 按市场分桶：各市场指数日历独立，P9「每市场内三账户同轴」）
  finalizeWeekAnchors(db)
  return total
}

/** 单市场推进（runPortfolioTick 内部；与 v26 首版单市场逻辑等价——只是信号池与基准轴换成该市场）。 */
function advanceMarket(db, market, asOfDate, cfg, opts = {}) {
  const accIds = accountIdsOf(market)
  const accRows = db.prepare(`SELECT account_id, initial_cash, start_date FROM pf_accounts WHERE account_id IN (?, ?, ?) ORDER BY account_id`).all(...accIds)
  const startA = accRows.find((r) => r.account_id === `${market}-A`)
  if (!startA) return { advanced: 0, reason: 'no-accounts' }
  const startDate = String(startA.start_date)
  const benchRows = db.prepare(`SELECT bar_date, open, close FROM pf_benchmark_bars WHERE index_id=? AND bar_date >= ? AND close IS NOT NULL AND close > 0 ORDER BY bar_date`)
    .all(PF_BENCHMARK_SOURCES[market].indexId, startDate)
  if (!benchRows.length) return { advanced: 0, reason: 'no-axis' }
  const baselineOpen = Number(benchRows[0].open)
  if (!Number.isFinite(baselineOpen) || baselineOpen <= 0) return { advanced: 0, reason: 'bad-baseline' }
  const axisAll = benchRows.map((r) => String(r.bar_date)).filter((d) => d <= asOfDate)
  if (!axisAll.length) return { advanced: 0, reason: 'no-days-yet' }
  // 收盘确认闸（裁决）：指数源在盘中就返回「当日」bar——未收盘日不得推进
  // （否则快照吃前一日 mark、BENCH 吃盘中指数价，且游标一过永不回补）。判定复用
  // market-cache.isMarketClosedOn（会话表 + eodCloseProbe.closeTimes，与 /api/stock/snapshot 同源）；
  // 市场未知（null）→ 放行（诚实不设闸，不猜市场日）。opts.now 供重放注入（默认墙钟）。
  const now = opts.now instanceof Date ? opts.now : (opts.now != null ? new Date(opts.now) : new Date())
  const axis = axisAll.filter((d) => isMarketClosedOn(market, d, now) !== false)
  const gatedOut = axisAll.length - axis.length
  if (!axis.length) return { advanced: 0, reason: 'not-closed-yet', gatedOut }
  const benchCloseByDate = new Map(benchRows.map((r) => [String(r.bar_date), Number(r.close)]))

  // 输入面（F4 明列）：该市场宇宙实体 → 信号（pending up/down）→ 各票 bar（asOf 时刻）
  const { ups, downs, signals, nameByTicker, storyToTicker, barsByTicker, signalRows, finalizedSignals, downGate } =
    readUniverseInputs(db, { asOfDate, cfg, includeLedgerSignals: true, market })

  // 口径切换日标注（候选闸绝对概率0.65 → 当日P72分位）：
  // 首个以分位闸推进的交易日的 A/B 快照 note 写入口径说明——曲线跳变可在数据里被解释（BENCH 不写：
  // 基准线不过候选闸）。幂等：写前查本市场是否已有该标注（写成了 → 后续 tick/重跑永不重复；
  // 没写成 → 下个 tick 补写）；回滚模式（绝对阈值）不写。
  let needSwitchNote = false
  if (downGate.mode === 'percentile') {
    const noted = db.prepare(`SELECT 1 AS x FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?) AND note LIKE ? LIMIT 1`)
      .get(...accIds, `%${CANDIDATE_GATE_SWITCH_NOTE}%`)
    needSwitchNote = !noted
  }

  // 账本游标（按市场分桶）：processedBarDate = max(bar_date)；首跑 = 轴首日（全程逐日顺推，无跳日）
  const cursorRow = db.prepare(`SELECT MAX(bar_date) AS m FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?)`).get(...accIds)
  const cursor = cursorRow?.m ?? null
  const days = axis.filter((d) => (cursor == null || d > cursor))

  // 候选信号落账（fresh 准入）→ waiting；已过期未决策（pending 但超窗）→ expired/freshness-expired（审计完整）
  const nowIso = new Date().toISOString()
  const freshMin = addDays(asOfDate, -cfg.freshnessDays)
  const seedStmt = seedTradeStmt(db)
  for (const s of ups) {
    seedCandidateRow(seedStmt, `${market}-A`, s, nameByTicker, nowIso, false)
    seedCandidateRow(seedStmt, `${market}-B`, s, nameByTicker, nowIso, false)
  }
  // 审计完整（「每个信号都被决策」）：已过期且未入账的 pending up 信号 → expired/freshness-expired。
  // filterSignals 的会滤掉它们（非候选），故在独补一审阅路径。
  // ⚠ 修复：signalRows 是 RAW 行（无 ticker/t0 富化）——seedCandidateRow 读 s.ticker
  // 会把 String(undefined) 写进 ticker 列（88 行 'undefined' 审计行根因）。此处必须与 filterSignals
  // 同款富化：{ ...s, ticker, t0 }（ticker/t0 均已在上方解析）。
  for (const s of signalRows) {
    if (s.direction !== 'up') continue
    const ticker = storyToTicker.get(String(s.story_id ?? ''))
    if (!ticker) continue
    if (!(barsByTicker.get(ticker) ?? []).length) continue
    const t0 = t0Of(s)
    if (!t0 || t0 >= freshMin) continue
    if (t0 > asOfDate) continue // F1 上界（同 filterSignals）：未来信号不入账（重放确定性）
    const enriched = { ...s, ticker, t0 }
    seedCandidateRow(seedStmt, `${market}-A`, enriched, nameByTicker, nowIso, true)
    seedCandidateRow(seedStmt, `${market}-B`, enriched, nameByTicker, nowIso, true)
  }

  // 逐日推进（每处理日一个事务；先出场后入场；快照三账户）
  // 根因修复（防回归）：cash 不再从 initial_cash 重置——多日重跑（cursor 非空）时
  // pf_trades 已含历史动账，重置会把首跑已扣的 open 投入重复计入（快照 cash=100000 重复计数）。
  // 现经 deriveCashFromTrades 从 initial_cash + 账本确定性推导（open 扣 invested、closed 回
  // invested+pnl、waiting/expired/skipped 零动账），与 dayOutcome 动账逐笔同口径；首跑零动账恒等。
  // collectTrades 只取一次——同结果复用于推导与 ledger.trades（原顺序为：先初始化再另调）。
  const tradesNow = collectTrades(db, market)
  let ledger = {
    accounts: {
      [`${market}-A`]: { cash: deriveCashFromTrades(accRows.find((r) => r.account_id === `${market}-A`)?.initial_cash ?? 0, tradesNow, `${market}-A`) },
      [`${market}-B`]: { cash: deriveCashFromTrades(accRows.find((r) => r.account_id === `${market}-B`)?.initial_cash ?? 0, tradesNow, `${market}-B`) },
    },
    trades: tradesNow,
  }
  let processed = 0
  let lastDay = cursor
  let switchNoted = false
  for (const dayDate of days) {
    // 首个推进成功的交易日才落口径切换标注（当日写库失败 → 下一日重试；标注与 dayDate 绑定，
    // 重跑同一天结果逐字节一致——幂等）
    const dayNote = needSwitchNote && !switchNoted ? CANDIDATE_GATE_SWITCH_NOTE : null
    const out = dayOutcome(ledger, { market, signals, downSignals: downs, barsByTicker, benchCloseByDate, baselineOpen, startDate, finalizedSignals, dayNote }, dayDate, cfg)
    const r = applyDay(db, out, dayDate, nowIso)
    if (r) {
      ledger = { accounts: out.accounts, trades: collectTrades(db, market) }
      processed += 1
      lastDay = dayDate
      if (dayNote) switchNoted = true
    }
  }
  return { advanced: processed, lastDay, gatedOut }
}

/**
 * 共享输入面（F4 明列）：runPortfolioTick 与 assemblePortfolio（pendingOps）同源同口径。
 * market 必填（'HK'|'CN'|'AX'）：实体宇宙按 ticker 后缀过滤（.HK / .SS+.SZ / .AX——零新增行情源）。
 * includeLedgerSignals=true 时把已在账本（waiting 行）的信号并入 inputs.signals——
 * 只拦【新候选】，已入账的 B 档判定窗口与 A 档顺延在信号过期后仍要完成决策（不写账本、不改语义）。
 * 返回值带 upGate/downGate（闸对象，filterSignals唯一算出）：downGate 供账本侧悬置判定
 * （hasPendingDown）同源复用——禁在消费端另算一份阈值。
 */
export function readUniverseInputs(db, { asOfDate, cfg, includeLedgerSignals, market }) {
  if (!isPfMarket(market)) throw new Error(`readUniverseInputs: 非法 market（${market}）`)
  const suffixes = PF_MARKET_META[market].tickerSuffixes
  const liveLike = suffixes.map((s) => `ticker LIKE ?`).join(' OR ')
  const entities = db.prepare(`
    SELECT ref, ticker, name, name_zh FROM entities
    WHERE type='company' AND tracked=1 AND ticker IS NOT NULL AND (${liveLike})
    ORDER BY ref`).all(...suffixes.map((s) => `%${s}`))
  const storyToTicker = new Map()
  const barsByTicker = new Map()
  const nameByTicker = new Map()
  for (const e of entities) {
    storyToTicker.set(stockStoryId(e.ticker), e.ticker)
    const bars = readMarket(db, e.ticker, 'history', null)?.bars ?? []
    barsByTicker.set(e.ticker, bars)
    nameByTicker.set(e.ticker, e.name_zh ?? e.name ?? null)
  }
  const signalRows = []
  const { ups, downs, upGate, downGate } = filterSignals(signalRows, { asOfDate, cfg, storyToTicker, barsByTicker, market })
  const signals = new Map(ups.map((s) => [s.id, { ...s, enName: nameByTicker.get(s.ticker) ?? null }]))
  const finalizedSignals = new Map() // signal_id → { reason }
  return { entities, storyToTicker, barsByTicker, nameByTicker, signalRows, ups, downs, upGate, downGate, signals, finalizedSignals }
}

function seedTradeStmt(db) {
  // INSERT OR IGNORE（确定性 trade_id 幂等；候选初始行一次性写入）
  return db.prepare(`INSERT OR IGNORE INTO pf_trades
    (trade_id, account_id, signal_id, ticker, name, signal_at, direction, probability, horizon_days,
     baseline_date, baseline_close, entry_mode, trigger_day, entry_field, entry_bar_date, entry_time,
     entry_price, budget, shares, invested, exit_rule, exit_field, exit_bar_date, exit_time, exit_price,
     pnl, pnl_pct, gap, status, skip_reason, exit_signal_id, remark, created_at, updated_at)
    VALUES (@trade_id, @account_id, @signal_id, @ticker, @name, @signal_at, @direction, @probability, @horizon_days,
     @baseline_date, @baseline_close, @entry_mode, @trigger_day, @entry_field, @entry_bar_date, @entry_time,
     @entry_price, @budget, @shares, @invested, @exit_rule, @exit_field, @exit_bar_date, @exit_time, @exit_price,
     @pnl, @pnl_pct, @gap, @status, @skip_reason, @exit_signal_id, @remark, @created_at, @updated_at)`)
}
/** 候选信号初始行（waiting=新鲜准入；expired/freshness-expired=审计）。 */
function seedCandidateRow(stmt, accountId, s, nameByTicker, nowIso, stale) {
  const base = {
    trade_id: tradeIdOf(accountId, s.id),
    account_id: accountId,
    signal_id: String(s.id),
    ticker: String(s.ticker),
    name: nameByTicker.get(s.ticker) ?? null,
    signal_at: String(s.created_at ?? ''),
    direction: 'up',
    probability: Number.isFinite(Number(s.probability)) ? Number(s.probability) : null,
    horizon_days: Number.isFinite(Number(s.horizon_days)) ? Number(s.horizon_days) : null,
    baseline_date: String(s.baseline_date ?? ''),
    baseline_close: Number.isFinite(Number(s.baseline_price)) ? Number(s.baseline_price) : null,
    status: stale ? 'expired' : 'waiting',
    skip_reason: stale ? 'freshness-expired' : null,
    remark: '忽略手续费/印花税/分红',
    created_at: nowIso,
    updated_at: nowIso,
  }
  stmt.run(base)
}
/** 该市场账本行（每市场独立推进——只取本市场三账户行，杜绝跨市场行混入逐日迭代）。 */
function collectTrades(db, market) {
  const rows = db.prepare(`SELECT * FROM pf_trades WHERE account_id IN (?, ?, ?)`).all(...accountIdsOf(market))
  return new Map(rows.map((r) => [String(r.trade_id), r]))
}
function applyDay(db, out, dayDate, nowIso) {
  const upsert = db.prepare(`
    INSERT INTO pf_trades (trade_id, account_id, signal_id, ticker, name, signal_at, direction, probability, horizon_days,
      baseline_date, baseline_close, entry_mode, trigger_day, entry_field, entry_bar_date, entry_time,
      entry_price, budget, shares, invested, exit_rule, exit_field, exit_bar_date, exit_time, exit_price,
      pnl, pnl_pct, gap, status, skip_reason, exit_signal_id, remark, created_at, updated_at)
    VALUES (@trade_id, @account_id, @signal_id, @ticker, @name, @signal_at, @direction, @probability, @horizon_days,
      @baseline_date, @baseline_close, @entry_mode, @trigger_day, @entry_field, @entry_bar_date, @entry_time,
      @entry_price, @budget, @shares, @invested, @exit_rule, @exit_field, @exit_bar_date, @exit_time, @exit_price,
      @pnl, @pnl_pct, @gap, @status, @skip_reason, @exit_signal_id, @remark, @created_at, @updated_at)
    ON CONFLICT(trade_id) DO UPDATE SET
      status=excluded.status, skip_reason=excluded.skip_reason, name=excluded.name,
      entry_mode=excluded.entry_mode, trigger_day=excluded.trigger_day, entry_field=excluded.entry_field,
      entry_bar_date=excluded.entry_bar_date, entry_time=excluded.entry_time, entry_price=excluded.entry_price,
      budget=excluded.budget, shares=excluded.shares, invested=excluded.invested, gap=excluded.gap,
      exit_rule=excluded.exit_rule, exit_field=excluded.exit_field, exit_bar_date=excluded.exit_bar_date,
      exit_time=excluded.exit_time, exit_price=excluded.exit_price, pnl=excluded.pnl, pnl_pct=excluded.pnl_pct,
      exit_signal_id=excluded.exit_signal_id, remark=excluded.remark, updated_at=excluded.updated_at`)
  const insSnap = db.prepare(`INSERT INTO pf_equity_snapshots (account_id, bar_date, equity, cash, positions_value, public, note, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT(account_id, bar_date) DO UPDATE SET
      equity=excluded.equity, cash=excluded.cash, positions_value=excluded.positions_value, note=excluded.note`)
  try {
    db.exec('BEGIN IMMEDIATE')
    for (const row of out.trades.values()) {
      if (!row._dirty) continue
      if (row.status === 'open' && !row.entry_time) row.entry_time = nowIso
      if (row.status === 'closed' && !row.exit_time) row.exit_time = nowIso
      const { _dirty, ...clean } = row
      upsert.run({ ...clean, updated_at: nowIso })
    }
    for (const s of out.snapshots) insSnap.run(s.accountId, s.barDate, s.equity, s.cash, s.positionsValue, s.note, nowIso)
    db.exec('COMMIT')
    return true
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* noop */ }
    console.log(`[portfolio] 当日 ${dayDate} 事务失败（跳过，下次 tick 重试）：${err.message}`)
    return false
  }
}

/**
 * 周锚点回补：每账户每周（ISO 周一起）【该市场】指数 bar 日历最后一日 = public=1，其余 0。
 * 多市场：weekLast 按市场分桶（市场 = marketOfAccount(account_id)）——各市场指数日历/节假日
 * 不同，周末判定独立（P9：每市场内三账户同轴，跨市场不同轴、各随己市场指数日历）。
 */
export function finalizeWeekAnchors(db) {
  const rows = db.prepare(`SELECT account_id, bar_date FROM pf_equity_snapshots`).all()
  if (!rows.length) return
  const weekLast = new Map() // `${market}|${week}` → last bar_date（回补修正：当周新 bar 出现会更新）
  for (const r of rows) {
    const key = `${marketOfAccount(r.account_id)}|${isoWeekOf(String(r.bar_date))}`
    const prev = weekLast.get(key)
    if (!prev || String(r.bar_date) > prev) weekLast.set(key, String(r.bar_date))
  }
  const upd = db.prepare(`UPDATE pf_equity_snapshots SET public=? WHERE account_id=? AND bar_date=?`)
  try {
    db.exec('BEGIN IMMEDIATE')
    for (const r of rows) {
      const p = weekLast.get(`${marketOfAccount(r.account_id)}|${isoWeekOf(String(r.bar_date))}`)
      upd.run(p === String(r.bar_date) ? 1 : 0, r.account_id, r.bar_date)
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* noop */ }
    console.log(`[portfolio] 周锚点回补失败（非致命）：${err.message}`)
  }
}

// ── 读组装（GET /api/portfolio/virtual 契约）────────────────────────────

const EMPTY_BUNDLE = { status: 'init', asOf: null, accounts: [], benchmark: null, curves: [], trades: [], gapStats: {}, metrics: {}, pendingOps: [], observations: [], meta: { skippedByCapacity: {} }, attribution: null }

/**
 * 闸配置子对象（合约新增字段 `gate`，技术债台账 **C1-b** 的服务端半边，单独做）。
 *
 * 要解决的问题（C1-b 原文）：闸的展示口径（`candidatePercentile` 及其派生串「前 N%」）**两端各写一份**——
 * 真源是 `LIMITS.portfolio.candidatePercentile`（server/limits.mjs），而其派生值「排名前 28%」以字面量
 * 硬编码在两处用户可见文案里（VirtualPortfolioBar.tsx 的 A 主盘 tooltip / VirtualPortfolioPanel.tsx 的
 * 「口径说明」折叠项）。改旋钮忘改文案 = UI 静默变假陈述（已既遂过一次：3ec3dfc 同日发现线上 A 主盘
 * tooltip 长期挂着 B 盘规则）。本字段让该口径**随契约到达前端**，前端不再持有那个数字。
 *
 * 取值纪律（单一真源，禁复制常量/禁重算）：
 *   - `mode` 直接来自 **buildProbabilityGate 的返回**（`buildProbabilityGate([], LIMITS.portfolio)`——
 *     本调用只用它的分支判定与派生值，空池下 `admitted`/`kByVersion` 皆空、零副作用）：引擎实际用的闸
 *     由同一函数算出，故「契约声明的模式」与「引擎执行的模式」**同源同分支，不可能漂移**（禁另写
 *     `if (confidenceMin != null)` 复制判据——那是同一事实的第二份）。
 *   - `percentile` 模式：`candidatePercentile` 逐字取自 `LIMITS.portfolio.candidatePercentile`；
 *     `topPercent` = `round((1 − p) × 100)` = 名义「前 N%」（与 scripts/verify-ui.mjs 的 C1-a 断言同式；
 *     **必须 round**——1 − 0.72 = 28.000000000000004 是浮点尾巴）。
 *   - `absolute` 模式（显式设了 PORTFOLIO_CONFIDENCE_MIN = 一键回滚档，见 limits.mjs 注释）：
 *     `candidatePercentile`/`topPercent` **恒为 null**，`confidenceMin` 为生效阈值。刻意不给「旋钮当前值
 *     但仍不生效」的数——前端拿不到那个数字就不可能照旧渲染「排名前 N%」（C1-c 的假陈述根源），
 *     必须按 `mode` 分支改用阈值口径。
 * 读法（消费方约定，前端消费是后续单）：`mode==='percentile'` 才可渲染「排名前 topPercent%」；
 * `mode==='absolute'` 只可渲染「方向概率 ≥ confidenceMin」。**词形纪律**：绝对口径下用「排名前」即第二重
 * 假陈述（server/caliber-words.json 的 selection.relative_rank 定义与「过了某条绝对线」相对立）。
 * 无状态：每次调用返回新对象（不做进程级共享，免被调用方改写）。
 */
function gateConfigOf() {
  const g = buildProbabilityGate([], LIMITS.portfolio) // mode/percentile 的分支判定唯一实现（禁另写 if）
  const absolute = g.mode === 'absolute'
  const p = absolute ? null : LIMITS.portfolio.candidatePercentile
  return {
    mode: g.mode,                                              // 'percentile'（默认，当日相对分位）| 'absolute'（回滚档，绝对阈值）
    candidatePercentile: p,                                    // 仅分位模式：真源旋钮值（0~1）；绝对模式 null
    topPercent: p == null ? null : Math.round((1 - Number(p)) * 100), // 仅分位模式：名义「前 N%」（round 吸收浮点尾巴）；绝对模式 null
    confidenceMin: absolute ? LIMITS.portfolio.confidenceMin : null,  // 仅绝对模式：生效阈值；分位模式 null
  }
}

// D-8（打回）：进程级组装缓存 60s——全量组装（三线曲线+交易清单+pendingOps 投影）
// 实测可达 7-120s，端点高频轮询会把它放大；60s TTL 与页面「日更无轮询」语义匹配。
// 多市场：缓存按 market 分键——面板切市场 = 各自取一次（前端无轮询），
// 多市场不加重（每次面板切换 refetch 同端点同配额，rate.portfolio 60/分档不变）。
const assembleCache = { market: null, at: 0, value: null }
/** 最新完整收盘 bar（≤asOf；优先复权 close——展示/槽位均价与裁决同口径）。
 *  asOf 边界 = 引擎已处理日（pf_equity_snapshots 最近 bar_date）——天然挡盘中未完 bar：
 *  eodLive 盘中只写 kind='snapshot'，history 仅 EOD 收盘 bar 经 mergeBars 累积；若 history
 *  出现 date>asOf 的 bar（引擎未处理的新日线），展示口径按 asOf 冻结，不前视。
 *  返回 { date, price } 或 null（asOf 前无有效 bar——调用方按入场价回退并注明）。 */
export function lastCompleteMarkBar(bars, asOf) {
  const useAdjusted = useAdjustedOf(bars) // 全序列皆 adj 才启用
  const adjCloseOf = (b) => (useAdjusted && b?.adjustedClose != null ? b.adjustedClose : b.close)
  let last = null
  for (const b of bars ?? []) {
    if (String(b.date) > String(asOf)) continue
    const px = Number(adjCloseOf(b))
    if (!Number.isFinite(px) || px <= 0) continue
    last = { date: String(b.date), price: px }
  }
  return last
}

/** 读组装：market 必填（'HK'|'CN'|'AX'，缺省 'HK'=现状后向兼容）；响应只含该市场三账户+曲线+清单。 */
export function assemblePortfolio(db, market = 'HK') {
  if (!isPfMarket(market)) market = 'HK' // 防御：端点已归一（marketParamToKey）
  const now = Date.now()
  if (assembleCache.market === market && assembleCache.value && now - assembleCache.at < 60_000) return assembleCache.value
  const out = assemblePortfolioInner(db, market)
  assembleCache.at = now
  assembleCache.value = out
  assembleCache.market = market
  return out
}

function assemblePortfolioInner(db, market) {
  // HKEX 每手缓存保鲜：缓存龄 >24h 触发单飞重拉（fire-and-forget，不阻塞组装/响应；
  // 失败静默保留旧文件——缓存文件即重放真源；F3 重放客户端设 BLUE_LINE_PORTFOLIO_NO_REFRESH=1 跳过，
  // diff=0 以「文件固定输入」为准，进程内绝不因网络抖动漂移）。
  if (!process.env.BLUE_LINE_PORTFOLIO_NO_REFRESH && hkexBoardLotCacheAgeMs() > 24 * 3600 * 1000) {
    void refreshHkexBoardLots().catch((e) => console.log(`[hkex-lots] refresh failed（保留旧文件）: ${e?.message ?? e}`))
  }
  const accIds = accountIdsOf(market)
  // 账本 0 行（该市场） = init：线上 schema 刚建、本地账本尚未同步——不显示伪造曲线（精神）
  const snapCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?)`).get(...accIds).n)
  const tradeCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM pf_trades WHERE account_id IN (?, ?, ?)`).get(...accIds).n)
  // gate 两条出口都带（C1-b）：init 态面板同样要如实说当前闸口径，契约形状不随 status 变（缺 gate 会让
  // 消费方被迫写「有就渲染、没有就算了」的双分支——正是本次要消灭的那类静默失真）。
  if (snapCount === 0 && tradeCount === 0) return { market: market.toLowerCase(), ...EMPTY_BUNDLE, asOf: null, gate: gateConfigOf() }
  const accRows = db.prepare(`SELECT * FROM pf_accounts WHERE account_id IN (?, ?, ?) ORDER BY account_id`).all(...accIds)
  const accA = accRows.find((r) => r.account_id === `${market}-A`)
  const startDate = String(accA?.start_date ?? '')
  const lastDayRow = db.prepare(`SELECT MAX(bar_date) AS m FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?)`).get(...accIds)
  const asOf = String(lastDayRow?.m ?? startDate)
  // 修复（mark 滞后）：展示口径的 open 持仓 mark 一律按「最新完整收盘 bar（≤asOf，
  // 复权优先）」重算——09-07 快照写入时 9888.HK 当日 bar 未入库 → 快照 positions_value 使用 09-04
  // mark（95.9），展示 100,420（用户实算 99,520）；快照仅保留为历史/回看（曲线/周变更不动）。
  // 成本：每 open ticker 1 次 DB 读（≤5/市场），memo 供 slot/equity 共用。
  const markBarCache = new Map()
  const markBarOf = (ticker) => {
    if (!markBarCache.has(ticker)) {
      markBarCache.set(ticker, lastCompleteMarkBar(readMarket(db, ticker, 'history', null)?.bars ?? [], asOf))
    }
    return markBarCache.get(ticker)
  }
  const currencyByAccount = new Map(accRows.map((r) => [String(r.account_id), r.currency]))
  const nameByAccount = new Map(accRows.map((r) => [String(r.account_id), r.name]))

  // 基准（该市场路由 PF_BENCHMARK_SOURCES，HK=恒指现况 / CN=沪深300 / AX=S&P/ASX 200）
  const src = PF_BENCHMARK_SOURCES[market]
  const bench0Row = db.prepare(`SELECT bar_date, open FROM pf_benchmark_bars WHERE index_id=? AND bar_date >= ? AND open IS NOT NULL AND open > 0 ORDER BY bar_date LIMIT 1`).get(src.indexId, startDate)
  const baselineOpen = bench0Row ? Number(bench0Row.open) : null

  const snapAll = db.prepare(`SELECT account_id, bar_date, equity, cash, positions_value, public FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?) ORDER BY bar_date ASC, account_id ASC`).all(...accIds)
  const snapByAcct = new Map()
  for (const r of snapAll) {
    if (!snapByAcct.has(r.account_id)) snapByAcct.set(r.account_id, [])
    snapByAcct.get(r.account_id).push(r)
  }
  // BENCH 当前锚点（「BENCH末点读时重算」）：读时取该市场指数在 asOf 的 close 现表值
  // 重算（pf_benchmark_bars 每 tick upsert，源收盘后才落定的值随后收敛进来 → 漂移自愈；与 A/B 的
  // currentAnchorOf 同一条「末点代表现在」规则）。冻结历史点不动（审计链），故只作用于末点。
  const benchCurRow = db.prepare(`SELECT close FROM pf_benchmark_bars WHERE index_id=? AND bar_date=? AND close IS NOT NULL AND close > 0`).get(src.indexId, asOf)
  const benchCur = benchAnchorOf(`${market}-BENCH`, snapByAcct, { asOf, benchClose: benchCurRow?.close, baselineOpen })
  const benchmark = baselineOpen != null
    ? {
        name: src.name, indexId: src.indexId, baselineDate: String(bench0Row.bar_date), baselineOpen,
        // 契约新增：BENCH 当前锚点——曲线末点/vs 基准腿实际用的值；live=false = 回退冻结末点
        current: { value: benchCur.value, date: benchCur.date, live: benchCur.live },
      }
    : null
  const curves = ['A', 'B', 'BENCH'].map((id) => {
    const accId = `${market}-${id}`
    let points = (snapByAcct.get(accId) ?? []).filter((r) => Number(r.public) === 1)
      .map((r) => ({ date: String(r.bar_date), equity: Number(r.equity), public: 1 }))
    // BENCH 末点读时重算（A/B 线的同款由前端 curvesForChart 用账户卡 equity.value 搬值；BENCH 无账户卡
    // → 服务端直接产出，前端零算术）。仅当末点即「当前已处理日」时替换；历史点保持冻结值。
    if (id === 'BENCH' && benchCur.live && points.length && points[points.length - 1].date === benchCur.date) {
      points = [...points.slice(0, -1), { ...points[points.length - 1], equity: benchCur.value }]
    }
    return { accountId: accId, points }
  })

  const tradesRaw = db.prepare(`
    SELECT t.*, f.verdict AS f_verdict, f.verdict_at AS f_verdict_at, f.actual_pct AS f_actual_pct,
           f.created_at AS f_created_at, f.direction AS f_direction,
           f.baseline_price AS f_baseline_price, f.baseline_date AS f_baseline_date,
           f.horizon_days AS f_horizon_days
    FROM pf_trades t LEFT JOIN forecast_events f ON f.id = t.signal_id
    WHERE t.account_id IN (?, ?, ?)
    ORDER BY t.created_at ASC, t.trade_id ASC`).all(...accIds)
  // 反馈：expired/skipped 审计行对用户是无效信息 → 响应排除（DB 保留，重放/审计不受影响
  // gapStats/triggerStats/归因等仍读 tradesRaw 全量）。「每个信号都被决策」可审计性由 DB 行与 B 盘 triggerStats 保持。
  const trades = tradesRaw.filter((t) => t.status !== 'expired' && t.status !== 'skipped').map(mapTradeRow)

  // 指标（几何口径 + 样本诚实标注，按市场独立计算——同市场A/B/BENCH同轴，跨市场不比较）
  const metrics = {
    A: { weeks: computeWeekRates((snapByAcct.get(`${market}-A`) ?? []).filter((r) => Number(r.public) === 1), LIMITS.portfolio) },
    B: { weeks: computeWeekRates((snapByAcct.get(`${market}-B`) ?? []).filter((r) => Number(r.public) === 1), LIMITS.portfolio) },
  }

  // 展示口径「当前锚点」注入包（四处同源收口）：账户卡净值（equityOf）/ 曲线末点 /
  // 周环比当前锚点（weekPairOf）/ 累计盈亏 共用同一份；benchCur 同款服务基准腿（曲线末点/vs）。
  // 只此一处组装，杜绝各算各的。
  const eqCtx = { snapByAcct, tradesRaw, markBarOf, asOf, benchCur }
  // 周变更与基准对照（最近两个周锚点；同市场 BENCH 同轴——vsBenchmarkPct 仅市场内口径，无 FX）
  const wkA = weekPairOf(`${market}-A`, snapByAcct, market, eqCtx)
  const wkB = weekPairOf(`${market}-B`, snapByAcct, market, eqCtx)
  const vsBench = (wk) => (wk.basePct != null ? round2(wk.pct - wk.basePct) : null)

  const slotOf = (id) => slotsOfAccount(id, {
    tradesRaw, markBarOf,
    // 悬置判定用【同一份】当日 down 池闸（uni.downGate——由 filterSignals 唯一算出，见 hasPendingDown）。
    // uni 在下方 `const uni = readUniverseInputs(...)` 才赋值；本箭头只在 return 组装（赋值之后）被调用，闭包捕获安全。
    earlyDownOf: (ticker, entryBarDate) => hasPendingDown(db, ticker, entryBarDate, asOf, uni.downGate),
  })

  const gapStatsFor = (id) => {
    const rows = tradesRaw.filter((r) => r.account_id === id && r.gap != null && r.entry_price != null)
    if (!rows.length) return { count: 0, avg: null, median: null }
    const vals = rows.map((r) => Number(r.gap)).sort((a, b) => a - b)
    const mid = Math.floor(vals.length / 2)
    const median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2
    return { count: vals.length, avg: round2(vals.reduce((a, b) => a + b, 0) / vals.length), median: round2(median) }
  }

  // 未来操作队列（pendingOps，追加已批准）：以 asOf 为时点的确定性投影——
  // 与记账引擎同口径（buildPendingOps 纯函数），零新状态、零 LLM；进 freezeOutput 重放 diff。
  // 多市场：按该市场信号池投影（ledgerTrades 已按市场过滤；账户现金按角色取该市场最近快照）。
  // 修复（buildPendingOps 契约形状）：契约（:692 JSDoc）为 { A:{cash}, B:{cash} }，
  // 此前误传扁平数值 { A:number, B:number }——cashOf 的 `?.cash` 读 undefined → 全 0：
  // entryA 分支被 `cash<=0` 守卫静默吞掉（未来操作整段缺失），entryB 分支无守卫 → amount 恒 0
  // （600105.SS entryB amount=0 根因；与 cash 重置 bug 无关）。现按契约形状传值。
  const acctCash = {
    A: { cash: Number((snapByAcct.get(`${market}-A`) ?? []).at(-1)?.cash ?? accRows.find((r) => r.account_id === `${market}-A`)?.initial_cash ?? 100000) },
    B: { cash: Number((snapByAcct.get(`${market}-B`) ?? []).at(-1)?.cash ?? accRows.find((r) => r.account_id === `${market}-B`)?.initial_cash ?? 100000) },
  }
  // 该市场【已收盘确认日】= pendingOps 停牌/数据缺口基准（stalenessNote）。
  // 取 pf_benchmark_bars 中 ≤asOf 的最新 bar_date 且经收盘闸确认（引擎已处理日通常即确认日；
  // 盘中未确认的轴尾日回落到前一确认日——只影响文案基准，不动数值口径）。
  const confirmedAsOf = (() => {
    const rows = db.prepare(`SELECT bar_date FROM pf_benchmark_bars WHERE index_id=? AND bar_date <= ? ORDER BY bar_date DESC LIMIT 8`).all(src.indexId, asOf)
    const now = new Date()
    for (const r of rows) if (isMarketClosedOn(market, String(r.bar_date), now) !== false) return String(r.bar_date)
    return asOf
  })()
  const uni = readUniverseInputs(db, { asOfDate: asOf, cfg: LIMITS.portfolio, includeLedgerSignals: true, market })
  // 三问题修复：buildPendingOps 返回 { ops, observations, meta }——
  // pendingOps = ops（买卖计划 only）；observations = pendingCheck/expireB 原样；meta.skippedByCapacity 审计。
  const { ops: pendingOps, observations, meta: pfMeta } = buildPendingOps({
    asOfDate: asOf, signals: uni.signals, downSignals: uni.downs, barsByTicker: uni.barsByTicker,
    ledgerTrades: tradesRaw, accounts: acctCash, cfg: LIMITS.portfolio, confirmedAsOf,
  })

  // 收益归因（设计稿：本周已实现/未实现按股分解；后端派生纯函数，零 LLM；
  // B5 守恒恒等式 Σ已实现+Σ未实现 = weekChange.amount（±0.01）。
  // B11 诚实空态：周前每股收盘价缺失/周锚点不足 → null（面板显「归因数据生成中」，不假数）。
  // bars 面：promote/untracked 边界防御——trade ticker 不在 universe bars 时补 readMarket 直读。
  const attrBars = new Map(uni.barsByTicker)
  for (const r of tradesRaw) {
    const tk = String(r.ticker ?? '')
    if (tk && !attrBars.has(tk)) attrBars.set(tk, (readMarket(db, tk, 'history', null)?.bars ?? []))
  }
  const attribution = computeWeeklyAttribution({
    market, snapByAcct, tradesRaw, barsByTicker: attrBars, nameByTicker: uni.nameByTicker,
  })

  return {
    market: market.toLowerCase(),
    status: 'ok',
    asOf,
    accounts: [
      {
        id: `${market}-A`,
        name: nameByAccount.get(`${market}-A`) ?? '主盘',
        currency: currencyByAccount.get(`${market}-A`) ?? null,
        equity: equityOf(`${market}-A`),
        weekChange: wkA,
        vsBenchmarkPct: vsBench(wkA),
        closedCount: tradesRaw.filter((r) => r.account_id === `${market}-A` && r.status === 'closed').length,
        slots: slotOf(`${market}-A`),
      },
      {
        id: `${market}-B`,
        name: nameByAccount.get(`${market}-B`) ?? '观察盘',
        currency: currencyByAccount.get(`${market}-B`) ?? null,
        equity: equityOf(`${market}-B`),
        weekChange: wkB,
        vsBenchmarkPct: vsBench(wkB),
        closedCount: tradesRaw.filter((r) => r.account_id === `${market}-B` && r.status === 'closed').length,
        // 三阶段设计稿：B 盘同构缩略（每仓行 A/B 各表）——QA 打回
        // 9888.HK B 盘 open 213 股无槽位 → B 账户也挂 slots（结构同 A；前端按账户上下文区分，无需名称前缀）
        slots: slotOf(`${market}-B`),
        triggerStats: (() => {
          // D-5（打回）：candidates 分母 = 真实候选（排除 freshness-expired 审计行——非概率预测窗口信号），
          // 审计行单独分列 freshnessExpired 保持可审计。
          const bs = tradesRaw.filter((r) => r.account_id === `${market}-B`)
          const real = bs.filter((r) => r.skip_reason !== 'freshness-expired')
          const triggered = bs.filter((r) => r.trigger_day != null).length
          const expired = real.filter((r) => r.status === 'expired').length
          const freshnessExpired = bs.length - real.length
          return {
            candidates: real.length,
            triggered,
            expired,
            rate: real.length ? round2(triggered / real.length) : null,
            freshnessExpired,
          }
        })(),
      },
    ],
    benchmark,
    curves,
    trades,
    gapStats: { A: gapStatsFor(`${market}-A`), B: gapStatsFor(`${market}-B`) },
    metrics,
    pendingOps,
    observations,
    meta: pfMeta,
    attribution,
    // 契约新增（C1-b，additive——既有字段逐字未动，见gateConfigOf注释）：
    // 当前生效的候选闸配置（分位/绝对两态如实表达），供前端渲染口径文案、不再硬编码「28%」。
    gate: gateConfigOf(),
  }

  function equityOf(id) { // 函数声明（提升）——return 之后定义，勿改 const（TDZ）
    return equityOfAccount(id, eqCtx) // 与 weekPairOf 的当前锚点同一注入包（同源）
  }
}

/**
 * C-4 展示口径重算（导出为纯函数，供单测锚定）：open 持仓 mark 一律按注入的
 * markBarOf(ticker)（IO 边界 = lastCompleteMarkBar，≤asOf 复权优先）重算，不用快照
 * positions_value（快照可能滞后：09-07 写入时 9888.HK 当日 bar 未入库 → mark 停在 09-04 的
 * 95.9，展示 100,420 而实算 99,520）；cash 沿用最近快照（cash 只随交易变）。
 * 返回 { value, cash, positionsValue, barDate, markDate, markNote? }；无快照 → null。
 * 恒等式（C-4 断言）：value ≡ round2(cash + positionsValue)。
 */
export function equityOfAccount(id, { snapByAcct, tradesRaw, markBarOf, asOf }) {
  const last = (snapByAcct.get(id) ?? []).at(-1)
  if (!last) return null
  let positionsValue = 0
  let markDate = null
  const fallbackTickers = []
  for (const r of tradesRaw.filter((x) => x.account_id === id && x.status === 'open')) {
    const m = markBarOf(String(r.ticker))
    const px = m ? m.price : Number(r.entry_price)
    const shares = Number(r.shares ?? 0)
    if (!Number.isFinite(px) || px <= 0) { fallbackTickers.push(String(r.ticker)); continue }
    positionsValue += shares * px
    if (m && (markDate == null || m.date > markDate)) markDate = m.date
  }
  const cash = last.cash != null ? Number(last.cash) : null
  const pv = round2(positionsValue)
  const value = cash != null ? round2(cash + pv) : (last.equity != null ? Number(last.equity) : null)
  const fallbackNote = fallbackTickers.length
    ? `无完整收盘 bar（≤${asOf}），按入场价标记：${fallbackTickers.join(' / ')}`
    : null
  return {
    value,
    cash,
    positionsValue: pv,
    barDate: String(last.bar_date),
    markDate,
    ...(fallbackNote ? { markNote: fallbackNote } : {}),
  }
}

/**
 * 展示口径「当前锚点」单一收口（「曲线末点读时重算」收口，四处同源）。
 * 消费方：三线净值图末点 / 周环比当前锚点（weekPairOf）/ vs 基准账户腿 / 累计盈亏——四个数
 * 必须取自同一处，禁各写一份算式（本项目第一号 bug 类）。本函数 = 唯一实现：
 *   - 该账户最后一个 public=1 周锚点的日期 === equityOfAccount.barDate（= 引擎已处理日）
 * → 该点「本来就代表现在，不是历史」→ 返回 C-4 读时重算值
 *   - 否则该点是更早的周快照（历史）→ 原样返回冻结值（审计链不回溯）；
 *   - 读时值缺失/非有限（无快照权益可退）→ 同样回退冻结值（与前端同一守卫）。
 * 冻结的历史锚点（prev，见 weekPairOf）永不走本函数——只作用于「当前」锚点。
 * 返回 { value, date, live }；live=true 表示 value 为读时重算而非冻结快照；无 public 锚点 → null 值。
 */
export function currentAnchorOf(id, { snapByAcct, tradesRaw, markBarOf, asOf }) {
  const pts = (snapByAcct.get(id) ?? []).filter((r) => Number(r.public) === 1)
  const last = pts.at(-1)
  if (!last) return { value: null, date: null, live: false }
  const eq = equityOfAccount(id, { snapByAcct, tradesRaw, markBarOf, asOf })
  const v = eq?.value
  if (eq && eq.barDate === String(last.bar_date) && Number.isFinite(v)) {
    return { value: Number(v), date: String(last.bar_date), live: true }
  }
  return { value: Number(last.equity), date: String(last.bar_date), live: false }
}

/**
 * BENCH 展示口径「当前锚点」（currentAnchorOf同一条规则，「BENCH末点读时重算」）。
 * 用途三处同源：BENCH 曲线末点 / weekPairOf.basePct 的基准腿 / 契约 benchmark.current。
 *   - 末点 public 锚点日期 === asOf（引擎已处理日）且读时 close/baselineOpen 合法
 *     → benchEquityOf（**与写路径同一折算实现**，读时取 pf_benchmark_bars 现表值：该表每 tick
 *       upsert，指数源收盘后才落定的值随后收敛进来 → 漂移自愈；实证 09-11 CN 快照吃的是 11:30
 *       上午收盘价 4,476.18 而非收盘 4,510.16）；
 *   - 否则该点是历史 → 回退冻结快照值（审计链不回溯）。
 * 修的是「漂移源头」不在写路径：收盘确认闸判的是「市场已收盘」，不是「数据源已落定」
 * 故写入瞬间的 close 仍可能是盘中值（HK 09-11 快照隐含 24,797.54 = 13:36 价，写票时刻现价 24,805.63）。
 * 返回 { value, date, live }（live=true 表示读时折算值）。
 */
export function benchAnchorOf(id, snapByAcct, { asOf, benchClose, baselineOpen } = {}) {
  const pts = (snapByAcct.get(id) ?? []).filter((r) => Number(r.public) === 1)
  const last = pts.at(-1)
  if (!last) return { value: null, date: null, live: false }
  const v = benchEquityOf(benchClose, baselineOpen)
  if (v != null && asOf != null && String(last.bar_date) === String(asOf)) {
    return { value: v, date: String(last.bar_date), live: true }
  }
  return { value: Number(last.equity), date: String(last.bar_date), live: false }
}

/**
 * C-4 槽位表（导出为纯函数）：open 持仓按 entry_bar_date/trade_id 升序编号，
 * mark 走注入的 markBarOf（与 equityOfAccount 同源 memo，口径强制一致）；
 * earlyDownOf(ticker, entryBarDate) 注入悬置判定（IO 边界 = hasPendingDown）。
 * 价格字段 roundPrice、盈亏额 round2（H-1/H-2/H-3/B4）。
 */
export function slotsOfAccount(id, { tradesRaw, markBarOf, earlyDownOf = () => false }) {
  const open = tradesRaw.filter((r) => r.account_id === id && r.status === 'open')
    .sort((a, b) => String(a.entry_bar_date).localeCompare(String(b.entry_bar_date)) || String(a.trade_id).localeCompare(String(b.trade_id)))
  return open.map((r, i) => {
    const markBar = markBarOf(String(r.ticker))
    const mark = markBar ? markBar.price : Number(r.entry_price)
    const entry = Number(r.entry_price)
    const pnlPct = Number.isFinite(mark) && Number.isFinite(entry) && entry > 0 ? round2(((mark - entry) / entry) * 100) : null
    // 低价股精度：round2 会把 0.265/0.086 抹成 0.27/0.09（与 -1.85%/-4.44% 不自洽）→
    // 纯价格字段改 roundPrice（<1 留 4 位；与写路径 entry_price roundPrice 幂等——A-2/H-1）；
    // pnlAmount 仍 round2（金额）但按同值算仍 B4 等价。
    const entryPrice = roundPrice(entry)
    const markPrice = Number.isFinite(mark) ? roundPrice(mark) : null
    const shares = Number(r.shares)
    const pnlAmount = Number.isFinite(shares) && shares > 0 && markPrice != null
      ? round2(shares * (markPrice - entryPrice))
      : null
    return {
      slot: i + 1,
      ticker: String(r.ticker),
      name: r.name ?? null,
      entryDate: r.entry_bar_date ? String(r.entry_bar_date) : null,
      baselineClose: r.baseline_close != null && Number.isFinite(Number(r.baseline_close)) ? roundPrice(Number(r.baseline_close)) : null,
      baselineDate: r.baseline_date ? String(r.baseline_date) : null,
      entryPrice,
      markPrice,
      pnlPct,
      pnlAmount,
      shares: r.shares != null ? Number(r.shares) : null,
      earlyDownSignal: Boolean(earlyDownOf(String(r.ticker), r.entry_bar_date)),
    }
  })
}

/**
 * C-5 周环比 / 基准对照（导出为纯函数）：最近两个 public=1 周锚点；
 * pct = round2((cur/prev − 1)×100)、amount = round2(cur − prev)、
 * basePct = round2((BENCHcur/BENCHprev − 1)×100)（同市场同轴）；周锚点 <2 → sufficient:false。
 * **当前锚点（cur）此后走 currentAnchorOf（读时重算，与账户卡/曲线末点/累计盈亏同源）**：
 * prev 是冻结历史锚点（审计链不动），cur 是「现在」——冻结快照里的 cur 用的是写入时刻的 mark
 * （当日个股 bar 未入库/指数未落定），事后必然与展示口径不同（盲测：港股卡 −2.02% vs 曲线末段
 * −2.63%）。**基准腿同理（BENCH末点读时重算）**：basePct 的当前基准值取
 * anchorCtx.benchCur（= benchAnchorOf 注入，与曲线末点/契约 benchmark.current 同一份）。
 * anchorCtx = { tradesRaw, markBarOf, asOf, benchCur }（调用方一次组装处见 assemblePortfolioInner）；
 * 缺任一键即抛（拒绝静默退回旧口径——benchCur 缺失会让基准腿悄悄吃回冻结值，正是本变更要修的 bug）。
 * 附带修复 B5：amount 改用读时值后 Σ归因 ≡ weekChange.amount（改前 6 账户 5 个对不上——
 * CN-B 无 open 持仓，冻结值 ≡ 读时值，本就一致）。
 */
export function weekPairOf(id, snapByAcct, market, anchorCtx) {
  const pts = (snapByAcct.get(id) ?? []).filter((r) => Number(r.public) === 1)
  if (pts.length < 2) return { pct: null, amount: null, basePct: null, sufficient: false }
  if (!anchorCtx || !('benchCur' in anchorCtx) || anchorCtx.tradesRaw === undefined || anchorCtx.markBarOf === undefined || anchorCtx.asOf === undefined) {
    throw new Error('weekPairOf: anchorCtx 不完整（需 { tradesRaw, markBarOf, asOf, benchCur }——缺项会让当前锚点静默退回冻结口径）')
  }
  const prev = Number(pts[pts.length - 2].equity)
  const cur = Number(currentAnchorOf(id, { snapByAcct, ...anchorCtx }).value)
  const benPts = (snapByAcct.get(`${market}-BENCH`) ?? []).filter((r) => Number(r.public) === 1)
  const bp = (d) => benPts.find((r) => String(r.bar_date) === d)
  const bpPrev = bp(String(pts[pts.length - 2].bar_date))
  const bpCur = bp(String(pts[pts.length - 1].bar_date))
  // 基准腿当前值：benchCur 仅当它就是本对锚点的当前锚点（日期一致且 live）才用，否则回退该行冻结值
  const bc = anchorCtx.benchCur
  const curBench = bc?.live && bpCur && String(bc.date) === String(bpCur.bar_date)
    ? Number(bc.value)
    : (bpCur ? Number(bpCur.equity) : null)
  const basePct = bpPrev && curBench != null ? round2(((curBench / Number(bpPrev.equity)) - 1) * 100) : null
  return { pct: round2(((cur / prev) - 1) * 100), amount: round2(cur - prev), basePct, sufficient: true }
}

function mapTradeRow(t) {
  const entry = t.entry_price != null
    ? { barDate: String(t.entry_bar_date ?? ''), field: t.entry_field ?? 'open', price: Number(t.entry_price), budget: t.budget != null ? Number(t.budget) : null, shares: t.shares != null ? Number(t.shares) : null }
    : null
  const exit = t.exit_price != null
    ? { barDate: String(t.exit_bar_date ?? ''), field: t.exit_field ?? 'close', price: Number(t.exit_price), rule: t.exit_rule ?? null }
    : null
  const verdict = t.f_verdict != null
    ? { status: String(t.f_verdict), gradedAt: t.f_verdict_at ?? null, actualPct: t.f_actual_pct != null ? Number(t.f_actual_pct) : null }
    : null
  const sig = {
    id: String(t.signal_id),
    direction: String(t.f_direction ?? t.direction ?? 'up'),
    baselinePrice: t.f_baseline_price != null ? Number(t.f_baseline_price) : null,
    baselineDate: t.f_baseline_date ?? null,
    generatedAt: t.f_created_at ?? String(t.signal_at ?? ''),
    horizonDays: t.f_horizon_days != null ? Number(t.f_horizon_days) : (t.horizon_days != null ? Number(t.horizon_days) : null),
    verdict,
  }
  return {
    tradeId: String(t.trade_id),
    accountId: String(t.account_id),
    status: String(t.status),
    signal: sig,
    ticker: String(t.ticker),
    name: t.name ?? null,
    entry,
    exit,
    ...(roleOfAccount(t.account_id) === 'B' ? { B: { triggerDay: t.trigger_day != null ? Number(t.trigger_day) : null, entryField: t.entry_field ?? null } } : {}),
    pnl: t.pnl != null ? { amount: Number(t.pnl), pct: t.pnl_pct != null ? Number(t.pnl_pct) : null } : null,
    gap: t.gap != null ? Number(t.gap) : null,
    skipReason: t.skip_reason ?? null,
  }
}

/**
 * 悬置检出：该票存在 - 同阈 pending down 且其出场 bar 尚在未来（顶部 bar earlyDownSignal 标记用）。
 * 闸 = 调用方传入的 gate（**当日 down 池闸**，由 readUniverseInputs→filterSignals 唯一算出）——
 * 与实际出场用的 downs 同源同闸（严格前 k 下按行 id 判入选）；**禁在本函数里另读旋钮另算一份**
 * （本仓库头号 bug 类）。
 */
function hasPendingDown(db, ticker, entryBarDate, asOf, gate) {
  // 价格预测已整套删除：不再从 forecast_events 读取 down 信号。
  return false
}

// ════════════════════════════════════════════════════════════════════════════
// 账本新鲜度审计 / 告警
// ════════════════════════════════════════════════════════════════════════════
// 事故：模拟盘 asOf 停在、页面照常渲染，用户是唯一发现者。此前本模块
// **零告警面**：cron 停摆（僵尸 running 行挡回）与行情源故障（Yahoo 429 ⇒ HK 市场
// 每 tick 抛错）都只各打一行 stdout 日志。本节给两条腿各配一个可机检判据，**只读、
// 零 LLM、零网络**（判据真源 = pf_benchmark_bars 与 pf_equity_snapshots 本身）：
//   ① 引擎是否在推进（两个正交读数，任一超阈即 staleLedger）：
//      a. unprocessedSessions：基准轴上「已入库却未被记账引擎处理」的交易日数
//         （> ledgerLast 且 ≤ axisLast）——轴 = 真实交易日序列 ⇒ **不需要市场日历**，
//         判据精确：轴有数据而账本没走，引擎一定停了。
//      b. ledgerAgeWeekdays：账本末日到「该市场本地今天」之间过去的交易日数（工作日
//         近似，CN 扣权威休市表）——**这条才是本事故的主判据**。为什么必须有它：
//         基准轴只在 runPortfolioTick 里增长（ensureBenchmarkBars），管线一停，
//         轴与账本**同步冻结**，a 恒读 0（真库快照实测：HK 10-06/10-06、AX 10-06/10-06）
//         ——只看 a 就会漏掉「大家一起停」这个最常见形态。
// 阈值 = LIMITS.portfolio.staleLedgerDays（默认2 = 口径「落后 >1个交易日」）：
//      当日未收盘/当天收盘后本 tick 尚未跑到时读数恒为 0–1，判 2 才不误报。
//      ⚠ 已知的假阳性面（如实记录）：HK/AX 连续 3 天以上的长假（如 HK 春节初二~初四）
//      会让 b 在第 3 天触线——届时会收到一条「账本落后」提醒，属预期噪声，人工一眼可辨
//      （CN 有权威休市表，不在此列）。
//   ② axisAgeWeekdays：轴末之后到「该市场本地今天」之间过去的交易日数 —— **行情源
// 没在供数**（Yahoo 429即此类）。≥ staleAxisWeekdays（默认 4，容忍
//      HK/AX 的连续假期）⇒ staleAxis；宁可晚一天喊，也不把长假喊成故障。
// 调用点（两处，**刻意都要**，理由同 alerting.mjs notifyStaleData 的头注释）：
//   · pipeline.mjs runPortfolioTick 之后 —— 引擎侧当场发现；
//   · scripts/run-maintenance.mjs —— 与 cron 解耦（cron 自己停摆时，cron 里的检查
//     永远不会执行，这正是事故里 72 小时无人知的结构性原因）。
// 告警文案**固定**（节流键 = scope:message），数字/市场明细走 context——文案里带数字
// 会让每次都是新键、节流失效（notifyStaleData 的头注释记着同一个教训）。

/** 市场本地日（YYYY-MM-DD）。时区取会话表（market-cache）；无会话表 → HKT 兜底，
 *  与 bar_date/start_date 的历史口径一致。 */
function marketLocalDay(now, market) {
  const iana = sessionForMarketKey(market)?.iana
  if (!iana) return hktDate(now)
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: iana, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  } catch {
    return hktDate(now)
  }
}

/** (from, to) 开区间内过去的「交易日」数：工作日近似，CN 扣权威休市表（cn-market-holidays）。
 *  guard 90 天上界——异常输入（轴末在很久以前）不构造长循环。 */
function tradingDaysBetweenExclusive(from, to, market) {
  let d = addDays(String(from), 1)
  let n = 0
  let guard = 0
  while (String(d) < String(to) && guard++ < 90) {
    const dow = dowOf(d)
    if (dow >= 1 && dow <= 5 && !cnMarketHolidayOf(market, d)) n += 1
    d = addDays(d, 1)
  }
  return n
}

/**
 * 账本新鲜度审计（见本节头注释）。返回：
 *   { level:'ok'|'stale', markets:[{ market, localToday, axisLast, ledgerLast,
 *     unprocessedSessions, ledgerAgeWeekdays, axisAgeWeekdays, staleLedger, staleAxis, empty }],
 *     staleMarkets:[...], thresholds:{...} }
 * `empty:true` = 该市场账本还是 0 行（init 态）——不算故障，不参与判定。
 * **不抛**：任何市场读失败都如实记进该市场的 error 字段（审计不能成为 cron 的异常源）。
 */
export function auditPortfolioFreshness(db, { now = new Date() } = {}) {
  const cfg = LIMITS.portfolio
  const markets = []
  for (const market of PF_MARKETS) {
    const src = PF_BENCHMARK_SOURCES[market]
    const accIds = accountIdsOf(market)
    const localToday = marketLocalDay(now, market)
    const m = {
      market, localToday, axisLast: null, ledgerLast: null,
      unprocessedSessions: 0, ledgerAgeWeekdays: 0, axisAgeWeekdays: 0,
      staleLedger: false, staleAxis: false, empty: false, error: null,
    }
    try {
      m.axisLast = db.prepare(`SELECT MAX(bar_date) AS m FROM pf_benchmark_bars WHERE index_id=? AND close IS NOT NULL AND close > 0`).get(src.indexId)?.m ?? null
      m.ledgerLast = db.prepare(`SELECT MAX(bar_date) AS m FROM pf_equity_snapshots WHERE account_id IN (?, ?, ?)`).get(...accIds)?.m ?? null
      m.empty = !m.ledgerLast
      if (m.axisLast && m.ledgerLast) {
        m.unprocessedSessions = Number(db.prepare(`SELECT COUNT(*) AS n FROM pf_benchmark_bars
          WHERE index_id=? AND close IS NOT NULL AND close > 0 AND bar_date > ? AND bar_date <= ?`)
          .get(src.indexId, m.ledgerLast, m.axisLast)?.n ?? 0)
      }
      if (m.axisLast) m.axisAgeWeekdays = tradingDaysBetweenExclusive(m.axisLast, localToday, market)
      if (m.ledgerLast) m.ledgerAgeWeekdays = tradingDaysBetweenExclusive(m.ledgerLast, localToday, market)
      if (!m.empty) {
        // 引擎停摆 = 轴上还有没入账的日子 **或** 账本落后日历超过阈值（后者覆盖
        // 「轴与账本一起冻结」——管线整体停摆时轴也不长，只靠前者会漏）。
        m.staleLedger = m.unprocessedSessions >= cfg.staleLedgerDays || m.ledgerAgeWeekdays >= cfg.staleLedgerDays
        m.staleAxis = m.axisAgeWeekdays >= cfg.staleAxisWeekdays
      }
    } catch (err) {
      m.error = String(err?.message ?? err).slice(0, 200)
    }
    markets.push(m)
  }
  const staleMarkets = markets.filter((m) => m.staleLedger || m.staleAxis).map((m) => m.market)
  return {
    level: staleMarkets.length ? 'stale' : 'ok',
    markets,
    staleMarkets,
    thresholds: { staleLedgerDays: cfg.staleLedgerDays, staleAxisWeekdays: cfg.staleAxisWeekdays },
  }
}

/** 审计 + 告警 + （stale 时）一行日志。调用方：pipeline cron 的 portfolio 段、
 *  scripts/run-maintenance.mjs（与 cron 解耦的那条腿）。返回审计结果（供调用方另用）。 */
export async function reportPortfolioFreshness(db, { now = new Date(), notify = notifyOpsError } = {}) {
  const audit = auditPortfolioFreshness(db, { now })
  if (audit.level !== 'stale') return audit
  const detail = audit.markets.filter((m) => m.staleLedger || m.staleAxis).map((m) => ({
    market: m.market,
    ledgerLast: m.ledgerLast,
    axisLast: m.axisLast,
    unprocessedSessions: m.unprocessedSessions,
    ledgerAgeWeekdays: m.ledgerAgeWeekdays,
    axisAgeWeekdays: m.axisAgeWeekdays,
    verdict: [
      m.staleLedger ? `账本落后日历 ${m.ledgerAgeWeekdays} 个交易日` : null,
      m.unprocessedSessions ? `轴上另有 ${m.unprocessedSessions} 日未入账` : null,
      m.staleAxis ? `基准轴本身停更（行情源）` : null,
    ].filter(Boolean).join(' + '),
  }))
  console.log(`[portfolio] 账本新鲜度告警：${detail.map((d) => `${d.market}（${d.verdict}：ledger=${d.ledgerLast} axis=${d.axisLast} 未入账 ${d.unprocessedSessions} 日/账本龄 ${d.ledgerAgeWeekdays} 交易日/轴龄 ${d.axisAgeWeekdays} 交易日）`).join('；')}`)
  void notify('portfolio 账本过期', new Error('模拟盘账本落后于已入库的基准行情轴（或基准轴本身停更）——虚拟盘数据已过期，需检查记账引擎与行情源'), {
    markets: detail,
    thresholds: audit.thresholds,
  })
  return audit
}
