// BlueLine — 行情数据管线（治本三件套之一）。
// 解决「行情缺失/加载慢/数据不全」的结构性根因：逐只懒拉 + 无中央管线 + 失败不持久化。
//
// 三块能力（单一模块，脚本与 cron 共用同一口径，ticker 映射只在 eodhd.mjs/datapro.mjs 边界）：
//   1. runMarketSyncDaily  — cron 每日子集：tracked 个股快照批刷。EODHD 主源 1 call/只
//                            （fetchEodSnapshot 近 16 日窗口 + mergeBars 累积 +
//                            snapshotFromBars 推导收盘价快照），保持每日 mergeBars 累积
//                            语义（90 日窗口靠每日累积自然加深）。
//   2. runMarketSyncFull   — scripts/sync-market-data.mjs 全量管线：快照批刷 + 无 history
//                            或 bars<260（slice 上限）的 ticker 历史补齐（EODHD fetchEodBars
//                            1 call/只拉上市以来全历史，merge 后 slice(-260) 截断——
//                            深历史不进 stock_market，防 payload 膨胀）+ 对账输出。
// 预算派生制：管线日预算 = 快照派生
//                            （tracked 数 + 余量）+ historyBudgetFixed，不再手写常数
//                            （EODHD 包月不按量计费，预算=限速节流；120 是 datapro
//                            按次计费时代覆盖 107 只 tracked 的数，宇宙扩容后没跟上）。
//                            超预算顺延明天。深回填门槛 historyMinBars
//                            时代，EODHD 1 call 全历史≈免费，门槛理由消失），显式 >0
//                            仍可收紧。
//   3. queueEntityBackfill — 建实体异步回填队列（治本三件套之二）：落库后排队，不阻塞请求；
//                            in-memory 去重 + 失败清单冷却检查；回填 = 历史 + 快照
//                            （EODHD 主源，与 runMarketSyncFull 同口径）。SPOT-* 商品实体
//                            跳过（走 commodity_market，不通此路径）。
//
// EODHD 迁移兜底（两级，校正）：
//   - EODHD 404/无数据/不支持（上游无覆盖，实测活票 001391.SZ/2249.HK 亦如此）
//     → 该票 datapro 单票兜底：快照批刷与历史补齐都走 bars 路径
//     （fetchRecentBars / fetchBarsDeep 90 日 → mergeBars + snapshotFromBars），
//     **不再用 fetchSnapshots**——它只回快照不回 bars，会让无覆盖票 history 永不累积；
//   - EODHD 网络错误/5xx/429/无 key → 整批降级 datapro 路径（与迁移前同口径，
//     3 只/批 fetchRecentBars/fetchBarsDeep）。
// 本模块全部 datapro 调用记 purpose='fallback'（批处理侧主源兜底）。混合语义注记：
// scripts/sync-market-data.mjs、scripts/backfill-stock-history-eodhd.mjs 复用本模块
// 的批刷函数，其 datapro 消耗同样落 fallback（主用途=兜底，非 script）。
//
// 失败清单持久化：server/market-sync-failures.json（gitignored）——
//   { TICKER: { reason, attempts, lastAttempt, cooldownUntil } }
// 冷却内跳过不重复烧配额；冷却到期自动重试；成功即清除。reason 分类：
//   '4003-无此证券代码'（HST.AX 这类 datapro 无代码的永久失败，清单可查，不再靠人发现）
//   '无数据' / '超时' / 'budget-deferred'（超管线预算或全局配额用尽，顺延明天，冷却 1 天）
//   其他错误原文截 80 字符。
//
// 自包含叶子模块（模式同 datapro.mjs）：不 import index.mjs/state-store.mjs，
// DB 读写经调用方传入的 db handle（access.mjs 的 readMarket/writeMarket）。

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LIMITS } from '../../shared/limits.mjs'
import { DATAPRO_KEY, fetchRecentBars, fetchBarsDeep, snapshotFromBars } from './datapro.mjs'
import { EODHD_KEY, eodhdCallCount, eodhdStatus, fetchEodSnapshot, fetchEodBars } from './eodhd.mjs'
import { readMarket, writeMarket, mergeStockHistoryBars } from '../../shared/db/access.mjs'
import { fetchYahooBarsRecent } from './quotes.mjs'
import { withJsonLedger } from '../../shared/file-lock.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 测试/脚本可用 BLUE_LINE_MARKET_FAILURES_FILE 覆盖台账路径（同名环境变量覆盖惯例）
export const MARKET_FAILURES_FILE = process.env.BLUE_LINE_MARKET_FAILURES_FILE ?? join(__dirname, '..', '..', 'market-sync-failures.json')

// 历史补齐资格线（终局 「删门槛」）：bars < 260（= slice 上限，
// 超过没必要回填）即补全历史。historyMinBars 旋钮废弃，显式 >0 时可收紧。
const HISTORY_FULL_BARS = 260

// EODHD 无覆盖票标记（全量补齐验证时发现）：EODHD 404 但 datapro 兜底
// 成功（90 日 ≈60 bars，永远 <260）的票会每日重选历史补齐候选、白烧 ~2×3 calls/天
// （实测 2475.HK/301421.SZ/373220.KS）。标记后历史补齐不再候选；与失败清单解耦
// （不进失败清单——快照批刷的 datapro 兜底仍每日正常跑，不因标记冻结）。
const NO_COVERAGE_FILE = join(__dirname, '..', '..', 'eodhd-no-coverage.json')
function loadNoCoverage() {
  try {
    return existsSync(NO_COVERAGE_FILE) ? JSON.parse(readFileSync(NO_COVERAGE_FILE, 'utf8')) : {}
  } catch { return {} }
}
export function eodhdNoCoverageSet() {
  return new Set(Object.keys(loadNoCoverage()))
}
/** 打「EODHD 无覆盖」标记（历史补齐不再候选）。导出供 market-cache 懒写路径复用
 * （EODHD 404 且兜底成功后标记，与 syncHistoryBatch 同口径）。 */
export function markEodhdNoCoverage(ticker) {
  withJsonLedger(NO_COVERAGE_FILE, (f) => {
    f = f ?? {}
    f[String(ticker).toUpperCase()] = { at: new Date().toISOString() }
    return f
  })
}

// ── 失败清单（market-sync-failures.json，gitignored）────────────────────────
// 读路径（marketFailures/marketFailureShouldSkip）无锁 best-effort：写侧 tmp+rename
// 原子，读只会看到完整旧版或新版。写路径经 withJsonLedger 锁内读改写（Step 3
// web/worker 双进程前置，旧实现 cron 与脚本并发整量写
// last-writer-wins，丢 attempts/冷却记录）。写失败静默不阻断（下次重试）。
//
// 永久失败（「死票治理」，治本收窄）：**只认人工**——
// PERMANENT_DEAD（人工核实退市/收购）或人工置 permanent。永久 = 冷却永不到期
// （cooldownUntil 钉 far future），页面由 marketFailurePermanent 给出「已退市或查无
// 此票」明确文案而非误导的「冷却中」。若标的复牌/补码，运维删 ledger 条目即可自愈。
// 「EODHD NOT_FOUND 连续 ≥3 次自动永久」已于删除——实测该码
// 只是上游覆盖缺口（001391.SZ/2249.HK/9630.HK/1081.HK 四只活票因 3 次浏览被冻结，
// 见 marketFailureBlocksFallback 注释），退市判据归 delisted.mjs（外证+人工）。
//
// 条目新增 source 字段（'eodhd'|'datapro'，写侧见 noteMarketFailure）：区分失败来自
// 哪一侧，决定「只跳同源重试」还是「整只跳过」。成本边界：
// 放行 EODHD 侧失败的兜底后，增量 = 清单里 reason=EODHD NOT_FOUND 的票（当日 19 只）
// ×1 EODHD call/天（包月不计次）+ datapro 3 只/批 ≈ 7 calls/天（当日台账 21/240）。
// 复核方法：grep marketFailureBlocksFallback 的调用点 + 数 ledger 里 source==='eodhd' 的行。
export const PERMANENT_DEAD = {
  'SYD.AX': '悉尼机场 2022 年私有化退市',
  'CIV.AX': 'Civmec 已退市（上游无数据）',
}
function loadFailures() {
  try {
    return existsSync(MARKET_FAILURES_FILE) ? JSON.parse(readFileSync(MARKET_FAILURES_FILE, 'utf8')) : {}
  } catch { return {} } // 损坏则从空清单重来（下次运行重建）
}
export function marketFailures() { return loadFailures() }
/** 该 ticker 当前是否不应再尝试「这个源」的补新（任意条目：永久或冷却中）。
 * 语义 = 跳过同源重试；**不等于**跳过兜底——是否能走另一源的兜底看
 * marketFailureBlocksFallback。EODHD-only 路径（收盘探测/eodLive/懒写 EODHD 段）
 * 用本谓词正确：对已知无覆盖的票不再白打 EODHD call。
 * pipeline.mjs 两处消费点（收盘探测 5286 / eodLive 5428）均为 EODHD-only 路径，语义不变。 */
export function marketFailureShouldSkip(ticker) {
  const f = loadFailures()[String(ticker).toUpperCase()]
  return !!f && (f.permanent || Date.now() < Number(f.cooldownUntil))
}
/** 兜底（datapro）是否也被阻断——决定「这条失败要不要整只票跳过」。
 * 治本：EODHD 的 NOT_FOUND/UNSUPPORTED 是**上游覆盖缺口**
 * （404 或 200+[] 都归此码，见 eodhd.mjs:145/186/203 实测 001391.SHE 200+[]、
 * 2249.HK 404，两者 datapro 今日仍有行情），不是退市证据、更不是「两个源都没有」。
 * 所以：
 *   - source==='eodhd' 的条目 → 只跳 EODHD 重试，**放行 datapro 兜底**（对照票
 *     2475.HK：EODHD 无覆盖但 datapro 兜底每日正常刷，历史打 eodhd-no-coverage）；
 *   - 其余（source 缺失=存量旧条目 / 'datapro' / permanent）→ 维持整只跳过。
 * 存量旧条目无 source 字段 → 走保守分支（阻断），清洗见。 */
export function marketFailureBlocksFallback(ticker) {
  const f = loadFailures()[String(ticker).toUpperCase()]
  if (!f) return false
  if (f.permanent) return true
  // 冷却到期即放行兜底（治本，与 classifyFailure 的注释口径对齐：
  // 「4003 无代码 → 7 天冷却，**到期仍自动重试**，若 datapro 后补代码可自愈」）。
  // 旧实现在非 permanent 分支只看 `source !== 'eodhd'`、**不看 cooldownUntil** ⇒
  // 一次瞬时网络失败（classifyFailure 默认分支，reason='fetch failed'，source='datapro'）
  // 就把该票**永久**挡在所有补新路径之外；而 clearMarketFailure 只在成功路径调用，
  // 那些路径又被本谓词挡住 ⇒ 条目永不自清（自锁死循环）。实测台账 69 条中
  // 45 条冷却已过期却仍在阻断：32 只 tracked 票被整只跳过，其中 1081/2249/2475/2676.HK
  // 历史行情冻结在 （9 天）并触发「缓存已超 7 天」告警。
  // 冷却窗口内的「整只跳过」语义保持不变（防单只 ~4s 必败重试把整列拖到客户端超时）。
  // 存量旧条目无 cooldownUntil 字段 → 维持保守阻断（清洗见）。
  const until = Number(f.cooldownUntil)
  if (!Number.isFinite(until)) return f.source !== 'eodhd'
  return Date.now() < until
}
/** 该 ticker 是否已被判永久失败（已退市/查无此票）。前端据此显示明确文案。
 * 永久失败也视为「应跳过」（见 marketFailureShouldSkip）。 */
export function marketFailurePermanent(ticker) {
  return !!loadFailures()[String(ticker).toUpperCase()]?.permanent
}
/** 记录一次失败。source：失败来自哪一侧（'eodhd'|'datapro'，默认 'datapro'=保守——
 * 漏传时按「整只跳过」处理，不会误放行兜底）。EODHD 侧条目只跳同源重试，
 * datapro 侧条目整只跳过（见 marketFailureBlocksFallback）。 */
export function noteMarketFailure(ticker, reason, cooldownMs = LIMITS.marketSync.failureCooldownMs, { source = 'datapro' } = {}) {
  const t = String(ticker).toUpperCase()
  const reasonText = String(reason ?? '未知错误').slice(0, 80)
  withJsonLedger(MARKET_FAILURES_FILE, (f) => {
    f = f ?? {}
    const cur = f[t] ?? { attempts: 0 }
    const attempts = Number(cur.attempts ?? 0) + 1
    // 永久只认人工（PERMANENT_DEAD 常量或已置 permanent）；自动判定已于删除
    const permanent = Boolean(PERMANENT_DEAD[t]) || Boolean(cur.permanent)
    f[t] = {
      reason: reasonText,
      attempts,
      lastAttempt: new Date().toISOString(),
      cooldownUntil: permanent ? Number.MAX_SAFE_INTEGER : Date.now() + cooldownMs,
      permanent: permanent || undefined,
      source,
    }
    return f
  })
}
export function clearMarketFailure(ticker) {
  const t = String(ticker).toUpperCase()
  withJsonLedger(MARKET_FAILURES_FILE, (f) => {
    if (!f?.[t]) return null // 本来就没有，无需写盘
    delete f[t]
    return f
  })
}
// 失败归因：全局配额/管线预算 → 顺延明天（1 天冷却）；4003 无代码 → 永久性失败（7 天冷却，
// 到期仍自动重试，若 datapro 后补代码可自愈）；其余 7 天冷却。
function classifyFailure(err) {
  const msg = String(err ?? '')
  if (/配额|QUOTA/i.test(msg)) return { reason: 'budget-deferred', cooldownMs: 24 * 3600_000 }
  if (/4003|无此证券|无权限|证券代码/.test(msg)) return { reason: '4003-无此证券代码', cooldownMs: LIMITS.marketSync.failureCooldownMs }
  if (/无日频数据|无数据|未返回该标的/.test(msg)) return { reason: '无数据', cooldownMs: LIMITS.marketSync.failureCooldownMs }
  if (/timeout|abort|超时/i.test(msg)) return { reason: '超时', cooldownMs: LIMITS.marketSync.failureCooldownMs }
  return { reason: msg.slice(0, 80), cooldownMs: LIMITS.marketSync.failureCooldownMs }
}

// ── Yahoo 备用来源（第三级，「把yahoo加入备用来源」）──────
// 什么需要：1081/2249/2475/2676.HK 四只**活票**（Yahoo 当日仍有
// 报价与日线，15:23 有成交）在 EODHD **既不在 active 也不在 delisted 名单**
// （纯覆盖缺口，见 eodhd-no-coverage.json），datapro 的日线又停在 ⇒
//
// ⚠ 触发判据是**数据陈旧**，不是「前两级报错」：datapro 对这批票会「成功」返回陈旧
// bars（正是上面的停更形态），只按错误回退永远轮不到第三级——旧链路里它们表现为
// 「天天空中，但数据不动」。
//
// 语义边界（三条，避免把末级兜底做成新的故障源）：
//   ① **不写失败台账**：Yahoo 是最后一道，若把它的失败 noteMarketFailure 进去
//      （source≠'eodhd' → 冷却内整只跳过），兜底失败反而会把票冻住 7 天。失败只记日志。
//   ② 只在「Yahoo 末根 bar 严格新于本地末根 bar」时才落库（自校验，不需要交易日历/
//      节假日表——周末与休市日 Yahoo 也不会给更新的一根，天然不误判）。
//   ③ 进程内 cooldown（默认 10 分钟/票）+ 只在陈旧时发起，请求驱动路径也不会打爆 Yahoo。
// 成功即 clearMarketFailure：数据已新鲜，让 EODHD/datapro 的正常链路在下一轮恢复接管。
const _yahooFallbackAt = new Map()
export async function yahooFallbackForTicker(db, ticker, { log = () => {}, force = false } = {}) {
  const cfg = LIMITS.yahooFallback
  if (!cfg?.enabled) return { used: false, reason: 'disabled' }
  const t = String(ticker).toUpperCase()
  const nowMs = Date.now()
  if (!force && nowMs - (_yahooFallbackAt.get(t) ?? 0) < cfg.cooldownMs) return { used: false, reason: 'cooldown' }
  const ours = readMarket(db, t, 'history', null)?.bars ?? []
  const lastDate = String(ours.at(-1)?.date ?? '')
  // 陈旧判据：无历史视为陈旧（冷票也要能靠 Yahoo 起量）；末根 bar 距今 < staleAfterDays 则不打扰 Yahoo
  const ageDays = lastDate ? (nowMs - Date.parse(`${lastDate}T00:00:00Z`)) / 86_400_000 : Infinity
  if (!force && ageDays < cfg.staleAfterDays) return { used: false, reason: 'fresh' }
  _yahooFallbackAt.set(t, nowMs)
  let bars = null
  try {
    bars = (await fetchYahooBarsRecent(t, { range: cfg.range })).bars
  } catch (err) {
    log(`[yahoo-fallback] ${t} 拉取失败（跳过，不记失败台账）：${err?.message ?? err}`)
    return { used: false, reason: 'error' }
  }
  const yLast = String(bars?.at(-1)?.date ?? '')
  if (!bars.length || !(yLast > lastDate)) return { used: false, reason: 'no-newer', lastDate, yLast }
  const merged = mergeStockHistoryBars(db, t, bars)
  const snap = snapshotFromBars(merged, 'yahoo-daily')
  let snapWritten = null
  if (snap && !snap.error && snap.price != null && snap.price > 0) {
    writeMarket(db, t, 'snapshot', snap)
    snapWritten = snap
  }
  clearMarketFailure(t)
  log(`[yahoo-fallback] ${t} 已用 Yahoo 补齐：${lastDate || '(无历史)'} → ${yLast}（拉 ${bars.length} 根，merge 后 ${merged.length} 根；快照 source=yahoo-daily）`)
  return { used: true, bars: merged, snap: snapWritten, from: lastDate, to: yLast }
}

// tracked company 实体清单（含 metadata.datapro.code 已知代码，提升美股 bare 解析率）。
// 输入口径 = 全部 tracked company 实体（tracked=1 已是四类宇宙收口后的主动资源集合）。
function trackedStocks(db, tickerFilter = []) {
  const where = tickerFilter.length ? `AND ticker IN (${tickerFilter.map(() => '?').join(',')})` : ''
  return db.prepare(`
    SELECT ticker, name, name_zh, metadata FROM entities
    WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL ${where}
    ORDER BY featured DESC, ticker`).all(...tickerFilter)
    .map((r) => {
      let code = null
      try { code = JSON.parse(r.metadata ?? '{}')?.datapro?.code ?? null } catch { /* ignore */ }
      return { ticker: r.ticker, name: r.name_zh ?? r.name ?? undefined, code: code ?? undefined }
    })
}

// 快照批刷 + mergeBars 累积（cron 每日子集 / 全量管线第一步 / 建实体回填同口径）。
// EODHD 主源（1 call/只）：一只成功即清失败清单；失败按两级兜底（见 refreshBatchDatapro）。
// 合并后的存量历史推导快照（d20/d60 随累积有值），推导无效（price<=0）不落快照——
// 脏值治本闸门与 refreshStockMarketDaily 原逻辑同口径。
async function refreshBatch(db, chunk, { log }) {
  if (!EODHD_KEY) return refreshBatchDatapro(db, chunk, { log }) // EODHD 未配置：整批走 datapro（与迁移前一致）
  let ok = 0, failed = 0, histories = 0, snapshots = 0
  const eodDone = new Set()
  const notFound = [] // EODHD 404/无数据/不支持 → 单票 datapro 兜底
  for (const s of chunk) {
    const d = await fetchEodSnapshot(s.ticker) // 永不抛异常（eodhd.mjs 内部已重试）
    if (!d.ok) {
      if (d.code === 'NOT_FOUND' || d.code === 'UNSUPPORTED') { notFound.push(s); continue }
      // 网络错误/5xx/429/403：整批降级 datapro 路径（含尚未处理与 notFound 的票）
      log(`[market-sync] EODHD 快照失败（${d.code}：${d.error}）→ 整批降级 datapro：${chunk.map((x) => x.ticker).join(' ')}`)
      notFound.length = 0
      const rest = chunk.filter((x) => !eodDone.has(x.ticker))
      const r = await refreshBatchDatapro(db, rest, { log })
      return { ok: ok + r.ok, failed: failed + r.failed, histories: histories + r.histories, snapshots: snapshots + r.snapshots }
    }
    const merged = mergeStockHistoryBars(db, s.ticker, d.bars) // 事务内合并写（slice(-260) 截断同口径）
    histories++
    const snap = snapshotFromBars(merged, 'eodhd-daily')
    if (snap && !snap.error && snap.price != null && snap.price > 0) {
      writeMarket(db, s.ticker, 'snapshot', snap)
      snapshots++
    }
    clearMarketFailure(s.ticker)
    eodDone.add(s.ticker)
    ok++
  }
  // EODHD 404/无覆盖的票（退市/改代码/上游未收录）→ datapro 单票兜底。
  // 修正：改用 fetchRecentBars（refreshBatchDatapro 同口径：bars →
  // merge 进 history + snapshotFromBars 派生快照），**旧实现用 fetchSnapshots 只写快照、
  // 不落 bars**——于是 EODHD 无覆盖的活票（001391.SZ/2249.HK/9630.HK/1081.HK）快照天天
  // 刷而 history 永远 0 根（实证：兜底成功但 histories 计数不增），90 日窗口永不累积。
  // 调用数与 fetchSnapshots 相同（3只/ call），不增加成本。失败归 datapro 侧
  // （source 默认 'datapro' → 整只跳过，符合「两个源都没有」的成本边界）。
  if (notFound.length) {
    const r = await refreshBatchDatapro(db, notFound, { log })
    return { ok: ok + r.ok, failed: failed + r.failed, histories: histories + r.histories, snapshots: snapshots + r.snapshots }
  }
  return { ok, failed, histories, snapshots }
}

// datapro 旧路径（3 只/批 fetchRecentBars + mergeBars + snapshotFromBars）：
// 迁移前原样保留，作 EODHD 整批降级与无 EODHD key 环境的完整路径。
async function refreshBatchDatapro(db, chunk, { log }) {
  let part
  try {
    part = await fetchRecentBars(chunk, { concurrency: 2, purpose: 'fallback' })
  } catch (err) {
    log(`[market-sync] 快照批刷网络异常（non-fatal）：${err?.message ?? err}`)
    for (const s of chunk) {
      const c = classifyFailure(err)
      noteMarketFailure(s.ticker, c.reason, c.cooldownMs)
    }
    return { ok: 0, failed: chunk.length, histories: 0, snapshots: 0 }
  }
  let ok = 0, failed = 0, histories = 0, snapshots = 0
  for (const s of chunk) {
    const d = part.get(s.ticker)
    if (!d?.bars?.length) {
      // 第三级兜底（Yahoo）先试：datapro 没数据/停更的活票（EODHD 亦无覆盖）靠它续命。
      // 命中则**不记失败台账**（否则该票会被冻结 7 天），也不计 failed。
      const y = await yahooFallbackForTicker(db, s.ticker, { log })
      if (y.used) { ok++; histories++; if (y.snap) snapshots++; continue }
      const c = classifyFailure(d?.error ?? 'datapro 未返回数据')
      noteMarketFailure(s.ticker, c.reason, c.cooldownMs)
      failed++
      continue
    }
    const merged = mergeStockHistoryBars(db, s.ticker, d.bars) // 事务内合并写（slice(-260) 截断同口径）
    histories++
    const snap = snapshotFromBars(merged)
    if (snap && !snap.error && snap.price != null && snap.price > 0) {
      writeMarket(db, s.ticker, 'snapshot', snap)
      snapshots++
    }
    clearMarketFailure(s.ticker)
    // 第三级兜底：datapro「成功」但**数据陈旧**（活票停更形态，实测 4 只 HK 停在 09-11）
    // 时再问一次 Yahoo——只按报错回退永远轮不到第三级。函数内部自带陈旧/新于本地判据。
    const y = await yahooFallbackForTicker(db, s.ticker, { log })
    if (y.used && y.snap) snapshots++
    ok++
  }
  return { ok, failed, histories, snapshots }
}

// ── 历史补齐批刷（runMarketSyncFull / 建实体回填共用）──────────────────────
// EODHD 主源：1 call/只拉上市以来全历史（fetchEodBars 不传 from），merge 后
// slice(-260) 截断——90 日窗口口径不变，深历史不进 stock_market（防 payload 膨胀）。
// 兜底与快照批刷同款两级：EODHD 404 → 单票 datapro fetchBarsDeep 90 日；
// EODHD 网络错误 → 整批降级 datapro 路径。返回 { ok, failed, calls, quotaExhausted }。
// 导出供 runMarketSyncFull/drainEntityBackfill 共用（调用方负责冷却检查与预算）。
export async function syncHistoryBatch(db, batch, { log }) {
  if (!EODHD_KEY) return syncHistoryBatchDatapro(db, batch, { log })
  let ok = 0, failed = 0, calls = 0
  const eodDone = new Set()
  const notFound = []
  for (const s of batch) {
    const d = await fetchEodBars(s.ticker, {}) // 全历史（不传 from）
    calls++
    if (!d.ok) {
      if (d.code === 'NOT_FOUND' || d.code === 'UNSUPPORTED') { notFound.push(s); continue }
      log(`[market-sync] EODHD 历史失败（${d.code}：${d.error}）→ 整批降级 datapro：${batch.map((x) => x.ticker).join(' ')}`)
      notFound.length = 0
      const rest = batch.filter((x) => !eodDone.has(x.ticker))
      const r = await syncHistoryBatchDatapro(db, rest, { log })
      return { ok: ok + r.ok, failed: failed + r.failed, calls: calls + r.calls, quotaExhausted: r.quotaExhausted }
    }
    const merged = mergeStockHistoryBars(db, s.ticker, d.bars) // 事务内合并写（slice(-260) 截断同口径）
    const snap = snapshotFromBars(merged, 'eodhd-daily')
    if (snap && !snap.error && snap.price != null && snap.price > 0) writeMarket(db, s.ticker, 'snapshot', snap)
    clearMarketFailure(s.ticker)
    eodDone.add(s.ticker)
    ok++
  }
  if (notFound.length) {
    // EODHD 404 兜底后打「无覆盖」标记：datapro 兜底成功（历史有 bars 且未进失败
    // 清单）→ EODHD 无覆盖实锤，历史补齐不再候选（防每日白烧 ~2×3 calls/天）；
    // 兜底失败（进失败清单冷却）不标记，冷却后重试。
    const r = await syncHistoryBatchDatapro(db, notFound, { log })
    for (const s of notFound) {
      if (marketFailureShouldSkip(s.ticker)) continue
      const bars = readMarket(db, s.ticker, 'history', null)?.bars?.length ?? 0
      if (bars > 0) {
        markEodhdNoCoverage(s.ticker)
        log(`[market-sync] EODHD 无覆盖（404）已标记，历史补齐不再候选：${s.ticker}`)
      }
    }
    return { ok: ok + r.ok, failed: failed + r.failed, calls: calls + r.calls, quotaExhausted: r.quotaExhausted }
  }
  return { ok, failed, calls, quotaExhausted: false }
}

// datapro 旧路径（3 只/批 fetchBarsDeep 90 日分段深挖）：迁移前原样保留，作 EODHD
// 兜底与无 EODHD key 环境的完整路径。整批都是配额错误返回 quotaExhausted（调用方熔断）。
async function syncHistoryBatchDatapro(db, batch, { log }) {
  let ok = 0, failed = 0
  let part
  try {
    part = await fetchBarsDeep(batch, LIMITS.marketSync.historyBackfillDays, { concurrency: 2, purpose: 'fallback' })
  } catch (err) {
    log(`[market-sync] 历史深挖网络异常（non-fatal）：${err?.message ?? err}`)
    for (const s of batch) {
      const c = classifyFailure(err)
      noteMarketFailure(s.ticker, c.reason, c.cooldownMs)
      failed++
    }
    return { ok, failed, calls: batch.length, quotaExhausted: /配额/.test(String(err?.message ?? '')) }
  }
  for (const s of batch) {
    const d = part.get(s.ticker)
    if (!d?.bars?.length) {
      // 第三级兜底（Yahoo）：见 refreshBatchDatapro 同款注释——命中不记失败台账
      const y = await yahooFallbackForTicker(db, s.ticker, { log })
      if (y.used) { ok++; continue }
      const c = classifyFailure(d?.error ?? 'datapro 未返回数据')
      noteMarketFailure(s.ticker, c.reason, c.cooldownMs)
      failed++
      continue
    }
    const merged = mergeStockHistoryBars(db, s.ticker, d.bars) // 事务内合并写（slice(-260) 截断同口径）
    const snap = snapshotFromBars(merged)
    if (snap && !snap.error && snap.price != null && snap.price > 0) writeMarket(db, s.ticker, 'snapshot', snap)
    clearMarketFailure(s.ticker)
    // 第三级兜底：datapro 成功但数据陈旧（活票停更）→ Yahoo 续新（内部自带陈旧/新于本地判据）
    const y = await yahooFallbackForTicker(db, s.ticker, { log })
    if (y.used) log(`[market-sync] ${s.ticker} 历史由 Yahoo 备用来源续新至 ${y.to}`)
    ok++
  }
  // 配额熔断：整批都是配额错误就别再空转（明天接着跑，幂等）
  const errs = batch.map((s) => part.get(s.ticker)?.error).filter(Boolean)
  const quotaExhausted = errs.length === batch.length && errs.some((e) => /配额/.test(e))
  if (quotaExhausted) log('[market-sync] datapro 日配额已用尽，剩余顺延明天（幂等）')
  return { ok, failed, calls: batch.length, quotaExhausted }
}

// ── 预算派生（不再手写常数）───────────────────────────
// 事实：EODHD 包月订阅（100k calls/天、1200 rpm）不按量计费——预算=限速节流不是省配额。
// 旧手写常数 120（「覆盖 107 只 tracked + 余量」的 datapro 时代数）在宇宙扩容到 ~329
// tracked 后没跟上，且下方批刷无轮转游标（每次从头 slice），尾部 ticker 永久饿死。
// 派生后快照份额 = tracked 数 + 余量 → 每日全覆盖，宇宙再扩容自动跟上，饿死不复存在；
// 显式 env（>0）或 opts.budget 仍可手动收紧（收紧时顺延机制作安全阀，语义不变）。
export function snapshotBudgetFor(trackedCount) {
  const explicit = LIMITS.marketSync.snapshotCallBudget
  if (explicit > 0) return explicit
  return Math.max(1, trackedCount + LIMITS.marketSync.snapshotBudgetMargin)
}
export function dailyBudgetFor(trackedCount) {
  const explicit = LIMITS.marketSync.dailyCallBudget
  if (explicit > 0) return explicit
  return snapshotBudgetFor(trackedCount) + LIMITS.marketSync.historyBudgetFixed
}

// ── cron 每日子集：快照批刷（保持每日 mergeBars 语义不变）──────────────────
// 预算默认派生（snapshotBudgetFor：tracked 数 + 余量，每日全覆盖）；env 显式 >0 或
// opts.budget 手动收紧时，超预算的顺延明天（budget-deferred，作安全阀而非常态）。
// 失败清单冷却中的跳过（HST.AX 这类 4003 不再每日烧配额），到期自动重试。
// chunk 仍按 3 只分组（仅 datapro 兜底路径的批量口径，EODHD 逐只调用）。
export async function runMarketSyncDaily(db, opts = {}) {
  const yes = opts.yes !== false
  const tickerFilter = opts.tickerFilter ?? []
  const log = opts.log ?? console.log
  const all = trackedStocks(db, tickerFilter)
  const budget = Math.max(1, opts.budget ?? snapshotBudgetFor(all.length))
  const skippedCooldown = []
  const stocks = all.filter((s) => {
    // 整只跳过的判据 = 兜底也被阻断（permanent / datapro 侧失败）；
    // EODHD 侧失败（上游无覆盖）不挡兜底——本批 EODHD 404 后会走单票 datapro 兜底。
    if (marketFailureBlocksFallback(s.ticker)) { skippedCooldown.push(s.ticker); return false }
    return true
  })
  const processable = stocks.slice(0, budget) // EODHD 1 只 = 1 次 call
  const deferred = stocks.slice(budget)
  const chunks = []
  for (let i = 0; i < processable.length; i += 3) chunks.push(processable.slice(i, i + 3))
  const summary = {
    total: stocks.length, snapshots: 0, histories: 0,
    calls: processable.length, failed: 0, ok: 0,
    skippedCooldown: skippedCooldown.length, deferred: deferred.length,
    dryRun: !yes,
  }
  if (deferred.length && yes) {
    for (const s of deferred) noteMarketFailure(s.ticker, 'budget-deferred', 24 * 3600_000)
    log(`[market-sync] 快照批刷超出预算：${deferred.length} 只顺延明天（${deferred.slice(0, 8).map((s) => s.ticker).join(' ')}${deferred.length > 8 ? ' …' : ''}）`)
  }
  if (!yes) {
    log(`[market-sync] daily 子集 dry-run：${stocks.length} 只 tracked（冷却跳过 ${skippedCooldown.length}），预算 ${budget} call（EODHD 1 只 = 1 call），执行 ${processable.length} 只${deferred.length ? `，顺延 ${deferred.length} 只` : ''}`)
    return summary
  }
  if (!EODHD_KEY && !DATAPRO_KEY) {
    log('[market-sync] EODHD / DATAPRO_API_KEY 均未配置，跳过')
    return summary
  }
  for (const chunk of chunks) {
    const r = await refreshBatch(db, chunk, { log })
    summary.ok += r.ok
    summary.failed += r.failed
    summary.histories += r.histories
    summary.snapshots += r.snapshots
  }
  // ── 第三级备用来源（Yahoo）兜「冷却跳过」的票───────────────────
  // 上面 stocks 过滤器把 marketFailureBlocksFallback 为真的票整个剔出主批（skippedCooldown），
  // 主链路（含我挂在 datapro 段里的 Yahoo 钩子）**根本碰不到它们**——而它们恰恰是最需要
  // 一个独立备用源的一群（实测 30 只，含 MOR.AX/ESS.AX/688563.SS 等已停更
  // 十余天的活票）。Yahoo 与主源无因果关系，能救一只是一只：命中即写 history/snapshot
  // 并 clearMarketFailure，下一轮主链自动恢复接管（不再需要人工清台账）。
  // 成本边界：每票每 yahooFallback.cooldownMs 至多 1 次免费请求，且只在本地末根 bar
  // 已陈旧时才发起（函数内部两道闸）；失败不写失败台账，不会把冷却期越滚越长。
  if (skippedCooldown.length) {
    let rescued = 0
    for (const t of skippedCooldown) {
      const y = await yahooFallbackForTicker(db, t, { log })
      if (!y.used) continue
      rescued++
      summary.ok += 1
      summary.histories += 1
      if (y.snap) summary.snapshots += 1
    }
    log(`[market-sync] Yahoo 备用来源：冷却跳过 ${skippedCooldown.length} 只 → 兜回 ${rescued} 只（命中即清失败台账，下一轮主链接管）`)
  }
  const es = eodhdStatus()
  log(`[market-sync] daily 快照批刷完成：EODHD 今日 ${es.callsToday} 次（日额度 ${es.dailyCap}），进程累计 ${eodhdCallCount()} 次`)
  return summary
}

// ── 全量管线（scripts/sync-market-data.mjs）：快照批刷 + 历史补齐 + 对账 ─────
// 预算派生制：管线日预算 = 快照派生份额（snapshotBudgetFor）
// ＋ historyBudgetFixed（EODHD 1 call/只全历史）。超预算顺延明天
// （reason='budget-deferred'）；幂等可重跑：有历史且 bars≥260 跳过、
// 冷却中跳过、成功清失败记录。dry-run（yes=false）只算计划不烧配额。
export async function runMarketSyncFull(db, opts = {}) {
  const yes = opts.yes !== false
  const tickerFilter = opts.tickerFilter ?? []
  const log = opts.log ?? console.log
  const all = trackedStocks(db, tickerFilter)
  const budget = Math.max(1, opts.budget ?? dailyBudgetFor(all.length))
  // 门槛已删（终局）：默认资格线 = HISTORY_FULL_BARS（260）；
  // historyMinBars 显式 >0 时仍可收紧（向后兼容 env 覆盖）。
  const minBars = opts.minBars ?? (LIMITS.marketSync.historyMinBars > 0 ? LIMITS.marketSync.historyMinBars : HISTORY_FULL_BARS)

  const daily = await runMarketSyncDaily(db, { yes, budget: Math.min(snapshotBudgetFor(all.length), budget), tickerFilter, log })
  const historyBudget = Math.max(0, budget - daily.calls)

  // 历史补齐候选：无 history 行或 bars < minBars（默认 260），冷却中跳过，
  // EODHD 无覆盖票（datapro 90 日兜底永远 <260）跳过（标记见 NO_COVERAGE_FILE）。
  const noCoverage = eodhdNoCoverageSet()
  const need = trackedStocks(db, tickerFilter).filter((s) => {
    if (marketFailureBlocksFallback(s.ticker)) return false // 同上：EODHD 侧失败仍走兜底
    if (noCoverage.has(s.ticker)) return false
    const bars = readMarket(db, s.ticker, 'history', null)?.bars ?? []
    return bars.length < minBars
  })
  const doTickers = need.slice(0, historyBudget) // EODHD 1 只 = 1 call
  const deferred = need.slice(historyBudget)
  const batches = []
  for (let i = 0; i < doTickers.length; i += 3) batches.push(doTickers.slice(i, i + 3))

  log(`[market-sync] 历史补齐：${need.length} 只缺历史（bars<${minBars}）→ EODHD 1 call/只全历史；预算余 ${historyBudget} call → 本轮 ${doTickers.length} 只${deferred.length ? `，顺延 ${deferred.length} 只` : ''}`)
  if (!yes) {
    for (const s of doTickers) log(`  候选：${s.ticker}`)
    if (deferred.length) log(`  顺延：${deferred.slice(0, 16).map((s) => s.ticker).join(' ')}${deferred.length > 16 ? ` 等 ${deferred.length} 只` : ''}`)
  }
  if (yes && deferred.length) {
    for (const s of deferred) noteMarketFailure(s.ticker, 'budget-deferred', 24 * 3600_000)
  }

  let historyFilled = 0, historyFailed = 0, historyCalls = 0
  if (yes) {
    for (const batch of batches) {
      const r = await syncHistoryBatch(db, batch, { log })
      historyFilled += r.ok
      historyFailed += r.failed
      historyCalls += r.calls
      if (r.quotaExhausted) break // datapro 兜底路径整批配额错误：剩余顺延明天（幂等）
    }
  }
  return {
    ...daily,
    historyCandidates: need.length,
    historyFilled,
    historyFailed,
    historyCalls,
    deferred: daily.deferred + deferred.length,
  }
}

// ── 建实体异步回填队列（治本三件套之二：建实体必触发回填）──────────────────
// 不阻塞请求：setTimeout 延后执行；防重复排队：in-memory set + 失败清单冷却检查。
// 回填 = 历史补齐（EODHD 1 call/只全历史，datapro 兜底）+ 快照（合并后 bars 推导，
// 与 daily 同口径）。SPOT-* 商品实体在入口跳过（走 commodity_market，不通此路径）。
// drain 时复核：实体仍 tracked 且历史 bars < HISTORY_FULL_BARS（260）才真正回填
// （已满数据的重复排队不烧配额）。
let _backfillQueue = new Set()
let _backfillScheduled = false
let _backfillCtx = null
const _backfillTry = new Map() // 整批级异常的重试计数（防 60s 无限重试风暴）

export function initEntityBackfill(ctx = {}) { _backfillCtx = ctx }
export function queueEntityBackfill(ticker) {
  const t = String(ticker ?? '').trim().toUpperCase()
  if (!t || t.startsWith('SPOT-')) return // 商品实体走 commodity_market，不通此路径
  if (_backfillQueue.has(t)) return // in-memory 去重
  if (marketFailureBlocksFallback(t)) {
    console.log(`[market-sync] 建实体回填跳过（失败清单冷却中）：${t}`)
    return
  }
  _backfillQueue.add(t)
  if (!_backfillScheduled) {
    _backfillScheduled = true
    scheduleDrain(100)
  }
}

/** 定时器驱动 `drainEntityBackfill`。
 *
 *  为什么必须有这个 wrapper：`drainEntityBackfill` 是 async，直接交给 `setTimeout`
 *  时其返回的 promise **无人认领**；而它的队列复核循环（`db.prepare(...).get()` /
 *  `readMarket(...)`）不在任何 try 内，SQLITE_BUSY 超 busy_timeout、IOError、
 *  "database disk image is malformed"（maintenance.mjs 记载过该事故真实发生过）都会抛。
 *  全仓无 `process.on('unhandledRejection')` ⇒ Node ≥15 默认 `--unhandled-rejections=throw`
 *  ⇒ **整个 web 进程退出**（systemd 3 秒后拉起，在飞请求与 cron tick 内存态全丢）。
 *  触发路径是常态：每次 persistStateWithBackfill 写库、每次 /api/admin/add-stock 都会入队。
 *
 *  失败语义：回填是**旁路增强**（历史 bar 深挖），失败绝不该拖垮主进程 ⇒ 只记日志。 */
function scheduleDrain(delayMs) {
  const timer = setTimeout(() => {
    drainEntityBackfill().catch((err) => {
      console.log(`[market-sync] 建实体回填 drain 未捕获异常（non-fatal）：${err?.message ?? err}`)
    })
  }, delayMs)
  timer.unref?.()
}

async function drainEntityBackfill() {
  _backfillScheduled = false
  const ctx = _backfillCtx
  if (!ctx?.getDb || !_backfillQueue.size) return
  const queue = [..._backfillQueue]
  _backfillQueue.clear()
  const log = ctx.log ?? console.log
  if (!EODHD_KEY && !DATAPRO_KEY) return
  let db = null
  try { db = ctx.getDb() } catch (err) {
    log(`[market-sync] 建实体回填 db 获取失败（non-fatal）：${err?.message ?? err}`)
    return
  }
  // drain 时复核：仍 tracked、company 类型、冷却未触发、历史未满
  const stocks = []
  try {
    for (const t of queue) {
      if (marketFailureBlocksFallback(t)) continue
      const row = db.prepare(`SELECT ticker, name, name_zh, metadata FROM entities WHERE type='company' AND tracked=1 AND ticker=?`).get(t)
      if (!row) continue
      const bars = readMarket(db, t, 'history', null)?.bars ?? []
      if (bars.length >= HISTORY_FULL_BARS) continue // 已有足够历史（≥260 slice 上限），无需回填
      let code = null
      try { code = JSON.parse(row.metadata ?? '{}')?.datapro?.code ?? null } catch { /* ignore */ }
      stocks.push({ ticker: row.ticker, name: row.name_zh ?? row.name ?? undefined, code: code ?? undefined })
    }
  } catch (err) {
    // 复核阶段整体失败（SQLITE_BUSY / IOError / 库损坏）：本批全部放回队列，
    // 计一次 _backfillTry 后交给 60s 重试；绝不向上抛（上抛 = 进程退出，见 scheduleDrain 注释）。
    log(`[market-sync] 建实体回填队列复核失败（non-fatal）：${err?.message ?? err}`)
    requeueForRetry(queue, log)
    return
  }
  if (!stocks.length) return
  let ok = 0, failed = 0
  const done = new Set()
  try {
    for (let i = 0; i < stocks.length; i += 3) {
      const batch = stocks.slice(i, i + 3)
      const r = await syncHistoryBatch(db, batch, { log })
      ok += r.ok
      failed += r.failed
      for (const s of batch) {
        if (readMarket(db, s.ticker, 'history', null)?.bars?.length) _backfillTry.delete(s.ticker)
        done.add(s.ticker)
      }
    }
    log(`[market-sync] 建实体回填：${ok}/${stocks.length} 成功（历史 + 快照落库）${failed ? `，${failed} 失败（进失败清单，冷却后自动重试）` : ''}`)
  } catch (err) {
    // 整批级异常（db/网络）：未处理的回队列 60s 后重试，最多 2 次，之后交给每日管线
    log(`[market-sync] 建实体回填异常（non-fatal）：${err?.message ?? err}`)
    requeueForRetry(stocks.filter((s) => !done.has(s.ticker)).map((s) => s.ticker), log)
  }
}

/** 未完成的 ticker 回队列（60s 后重试，最多 2 次）。`_backfillTry` 是**整批级异常**的
 *  重试计数（防 60s 无限重试风暴），达 3 次即放弃、交给每日管线。 */
function requeueForRetry(tickers, log) {
  let requeued = 0
  for (const t of tickers) {
    const tries = (_backfillTry.get(t) ?? 0) + 1
    if (tries >= 3) continue
    _backfillTry.set(t, tries)
    _backfillQueue.add(t)
    requeued++
  }
  if (!requeued) return
  scheduleDrain(60_000)
  log(`[market-sync] 建实体回填重试排队：${requeued} 只（60s 后）`)
}
