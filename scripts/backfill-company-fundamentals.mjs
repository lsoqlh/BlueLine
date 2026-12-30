#!/usr/bin/env node
// 公司基本面批量回填：Yahoo quoteSummary 免费模块（financialData TTM 财务 + assetProfile
// GICS 行业 + earnings.financialsChart 4 年年度/季度营收利润序列），免费无 key 无配额，
// 低并发（默认 6）一天内可拉完全站 tracked 个股、零成本。
// v3 财报日历（EODHD 迁移）：earningsDate 主源换 EODHD calendar/earnings
// （1 call/只，三市场实测可用：report_date 公告日 + actual/estimate EPS；A股有季度历史
// ——Yahoo 对 A股无日历数据，EODHD 补齐），Yahoo calendarEvents 降为兜底（fetchYahooFinancials
// 内含解析，EODHD 失败/无数据时沿用）。写入口径不变：earningsDate 'YYYY-MM-DD'|null +
// earningsDateIsEstimate（EODHD 官方日历= false；Yahoo 推算= true）。
// 存储：company_fundamentals 旁路表（ticker PK + payload JSON + fetched_at），不进
// assembleState 的 story 视图——TTM 日频易变，与 stock_market 同构旁路模式。
// 幂等：fetched_at 新鲜（<24h）自动跳过；失败不落库、下次运行重试（Yahoo 免费无日配额；
// EODHD 1 call/只 ≈ 107 calls/轮，占 10 万日额度 0.1%）。
// v2 财报日历：payload 缺 earningsDate 键的存量行视为需升级、无视 fetched_at 新鲜度重拉
// 一次（升级后键存在——无日历数据时值为 null——不再重复拉）。
// v4（深研批 A ③）：payload 新增 incomeHistory（4 财年营收/净利序列化）
//   valuation（marketCap/shares/PE/EV/52w——Yahoo 免费模块）与 analyst（Yahoo financialData
//   内置分析师段）——存量行缺任一键视为需升级、无视新鲜度重拉一次（升级后不再重复）。
// 诚实注：EODHD /fundamentals 的 Highlights/AnalystRatings 段当前套餐实测 403
//   MCP 验证）——「零新源」路径走 Yahoo quoteSummary 免费模块，analyst 段只覆盖
//   Yahoo 聚合口径（分析师计数/目标价均值/推荐均值），评级枚举为 recommendationKey。
// 与生产 server 进程共存：WAL + busy_timeout 15s，只写旁路新表（backfill-stock-history 同款）。
//
// 用法：
//   node scripts/backfill-company-fundamentals.mjs                    # dry-run 看缺多少
//   node scripts/backfill-company-fundamentals.mjs --yes              # 全量执行
//   node scripts/backfill-company-fundamentals.mjs --yes --max=20     # 限数（幂等，可跨天分批）
//   node scripts/backfill-company-fundamentals.mjs --yes --ticker=0700.HK,BHP.AX  # 定向（重试单只）
//   node scripts/backfill-company-fundamentals.mjs --verify           # 抽样 5 只验字段齐全
//   node scripts/backfill-company-fundamentals.mjs --yes --concurrency=8
import { DatabaseSync } from 'node:sqlite'
import { fetchYahooFinancials } from '../server/modules/collect/quotes.mjs'
import { fetchEarningsCalendar, nextEarningsDate, eodhdCallCount } from '../server/modules/collect/eodhd.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  const v = m.split('=')[1]
  return /^\d+$/.test(v) ? Number(v) : dflt
}
const MAX = arg('max', Infinity)
const CONCURRENCY = Math.min(8, Math.max(1, arg('concurrency', 6)))
// 注意：arg() 是纯数字解析（非数字回退默认值），ticker 过滤要走原始 argv
const TICKER_FILTER = [...new Set(((process.argv.find((a) => a.startsWith('--ticker=')) ?? '=').split('=')[1] ?? '')
  .split(',').map((t) => t.trim().toUpperCase()).filter(Boolean))]
const FRESH_MS = 24 * 3600_000
const RETRIES = 2
const RETRY_BACKOFF_MS = [800, 2000]

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// 脚本直连 DB 自建表（DDL 与 access.mjs ensureSchemaExtras v16 一致）：生产磁盘上的
// access.mjs 可能尚未包含本表（存量部署未同步），自确保后脚本不依赖服务端文件版本。
db.exec(`CREATE TABLE IF NOT EXISTS company_fundamentals (
  ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
  payload    TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ticker)
)`)

const readRow = db.prepare(`SELECT payload, fetched_at FROM company_fundamentals WHERE ticker = ?`)
const writeRow = db.prepare(`INSERT INTO company_fundamentals (ticker, payload, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)

// ── 抽样验证：5 只随机 ticker 的 payload 字段覆盖率 + 全表行数 ─────────────────
if (verify) {
  const total = db.prepare(`SELECT COUNT(*) AS n FROM company_fundamentals`).get().n
  const newest = db.prepare(`SELECT MAX(fetched_at) AS m FROM company_fundamentals`).get().m
  console.log(`company_fundamentals 共 ${total} 行，最新 fetched ${newest ? new Date(Number(newest)).toISOString() : '-'}`)
  const rows = db.prepare(`SELECT ticker, payload, fetched_at FROM company_fundamentals ORDER BY random() LIMIT 5`).all()
  for (const r of rows) {
    const p = JSON.parse(r.payload)
    const nf = Object.values(p.financial ?? {}).filter((v) => v != null).length
    const np = Object.values(p.profile ?? {}).filter((v) => v != null).length
    console.log(
      `${r.ticker}: financial ${nf}/17, profile ${np}/4（sector=${p.profile?.sector ?? '-'}, industry=${p.profile?.industry ?? '-'}）, ` +
      `yearly ${p.earnings?.yearly?.length ?? 0} 条, quarterly ${p.earnings?.quarterly?.length ?? 0} 条, ` +
      `earningsDate=${p.earningsDate ?? '-'}${p.earningsDateIsEstimate === true ? '（预估）' : p.earningsDateIsEstimate === false ? '（官方宣布）' : ''}, ` +
      `currency=${p.financial?.currency ?? '-'}, fetched ${new Date(Number(r.fetched_at)).toISOString()}`,
    )
    // v4 段：incomeHistory/valuation/analyst 覆盖展示
    console.log(`  v4: incomeHistory ${p.incomeHistory?.length ?? 0} 年（${p.incomeHistory?.map((y) => `${y.year}:${y.revenue ?? '-'}/${y.netIncome ?? '-'}`).join(' | ') ?? '-'}）` +
      `, valuation mcap=${p.valuation?.marketCap ?? '-'} shares=${p.valuation?.sharesOutstanding ?? '-'} pe=${p.valuation?.trailingPE ?? '-'}, ` +
      `analyst n=${p.analyst?.numberOfAnalystOpinions ?? '-'} rec=${p.analyst?.recommendationKey ?? '-'} tgt=${p.analyst?.targetMeanPrice ?? '-'}`)
  }
}

const stocks = db.prepare(`
  SELECT ticker, name, name_zh FROM entities
  WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL ORDER BY featured DESC, ticker`).all()
  .map((r) => ({ ticker: r.ticker, name: r.name_zh ?? r.name ?? r.ticker }))
  .filter((s) => !TICKER_FILTER.length || TICKER_FILTER.includes(s.ticker))

// 存量行缺键（v1 回填产物：earningsDate；v4 段：incomeHistory/valuation/analyst）不视为
// 新鲜：升级重拉一次，键存在后不再重复拉（与 v2 earningsDate 同款升级纪律）。
const hasKey = (payload, key) => {
  try { return Object.prototype.hasOwnProperty.call(JSON.parse(payload), key) } catch { return false }
}
const hasEarningsDateKey = (payload) => hasKey(payload, 'earningsDate')
const needsV4Upgrade = (payload) =>
  !hasKey(payload, 'incomeHistory') || !hasKey(payload, 'valuation') || !hasKey(payload, 'analyst')
const isFresh = (ticker) => {
  const row = readRow.get(ticker)
  return !!row && Date.now() - Number(row.fetched_at) < FRESH_MS && hasEarningsDateKey(row.payload) && !needsV4Upgrade(row.payload)
}
// 数据有效性：至少一个模块有实质内容才算成功（Yahoo 对部分标的返回空模块，
// 空壳不落库、留待下次重试，避免脏行占位阻断重拉）
const hasData = (p) => {
  const f = Object.values(p.financial ?? {}).filter((v) => v != null).length
  const pr = Object.values(p.profile ?? {}).filter((v) => v != null).length
  return f + pr + (p.earnings?.yearly?.length ?? 0) + (p.earnings?.quarterly?.length ?? 0) + (p.earningsDate != null ? 1 : 0) > 0
}

const work = stocks.filter((s) => !isFresh(s.ticker)).slice(0, MAX)
console.log(`${stocks.length} 只 tracked 个股，${work.length} 只需要回填（fetched_at 新鲜 <${FRESH_MS / 3600_000}h 跳过）`)
if (!yes) {
  for (const s of work.slice(0, 30)) console.log(`  待回填：${s.ticker}${s.name !== s.ticker ? `（${s.name}）` : ''}`)
  if (work.length > 30) console.log(`  …等 ${work.length - 30} 只`)
  console.log('dry-run（加 --yes 执行）')
  process.exit(0)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let done = 0, ok = 0
const failed = [] // { ticker, err }

// 财报日历（v3）：EODHD calendar/earnings 主源覆盖 payload.earningsDate——有未来公告日
// 取最近未来日、全过期取最后一条（历史参考，与 Yahoo 取数口径一致）；EODHD 失败/无数据
// 时保留 fetchYahooFinancials 的 Yahoo calendarEvents 兜底值（A股 Yahoo 恒 null，EODHD 有）。
// EODHD 数据为官方日历（exchange 公告），earningsDateIsEstimate 记 false。
// LTR 案治本 a：EODHD 失败/无数据返回 payload 前，若 earningsDate 是
// Yahoo 兜底值，必须把 earningsDateIsEstimate 置 true——不能让它带着旧行的
// false（官方）标记落库。实锤：LTR.AX 早前某轮 EODHD 成功写过 official，
// 之后 EODHD 日历对小 ASX 票返回陈旧值 被误标官方、Yahoo 推算的
// 9-24 兜底也继承旧 official 标记——预测注入「官方日历」句把模型钉死在错误日期。
async function withEodEarningsDate(payload, ticker) {
  const cal = await fetchEarningsCalendar(ticker)
  if (!cal.ok || !cal.earnings?.length) {
    // Yahoo 兜底值一律是推算口径（Yahoo 无官方宣布渠道），与旧行标记无关——重置为 true，
    // 防「Yahoo 推算值 + 旧 official 标记」的错标组合落库。Yahoo 无日历数据时
    // earningsDate 为 null，按 fetchYahooFinancials 口径 isEstimate 也应为 null。
    if (payload?.earningsDate != null) payload.earningsDateIsEstimate = true
    return payload
  }
  const next = nextEarningsDate(cal.earnings)
  if (!next) {
    // 同失败分支：无可用公告日时 payload.earningsDate 仍是 Yahoo 兜底值（推算口径），
    // 同样重置 isEstimate=true，防旧 official 标记错标落库（LTR 案治本 a 同款）。
    if (payload?.earningsDate != null) payload.earningsDateIsEstimate = true
    return payload
  }
  payload.earningsDate = next
  payload.earningsDateIsEstimate = false // EODHD 官方日历（非推算）
  return payload
}

async function fetchOne(s) {
  let lastErr = null
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      let payload = await fetchYahooFinancials(s.ticker)
      payload = await withEodEarningsDate(payload, s.ticker) // EODHD 财报日历主源（失败静默保留 Yahoo 兜底）
      if (!hasData(payload)) throw new Error('empty payload (all modules empty)')
      writeRow.run(s.ticker, JSON.stringify(payload), Date.now())
      ok++
      return
    } catch (err) {
      lastErr = err
      if (attempt < RETRIES) await sleep(RETRY_BACKOFF_MS[attempt])
    }
  }
  failed.push({ ticker: s.ticker, err: lastErr?.message ?? String(lastErr) })
}

const queue = [...work]
const worker = async () => {
  while (queue.length) {
    const s = queue.shift()
    await fetchOne(s)
    done++
    if (done % 25 === 0) console.log(`  进度 ${done}/${work.length}（成功 ${ok}，失败 ${failed.length}）`)
    await sleep(150) // 礼貌间隔：免费接口无配额，也避免连打触发 429
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, work.length) }, worker))

console.log(`完成：${work.length} 只中成功 ${ok}、失败 ${failed.length}；EODHD 财报日历调用 ${eodhdCallCount()} 次（进程累计）`)
if (failed.length) {
  console.log(`失败清单（${failed.length}）：`)
  const list = failed.length <= 50 ? failed : failed.slice(0, 20)
  for (const f of list) console.log(`  ${f.ticker} — ${f.err}`)
  if (failed.length > 50) console.log(`  …等 ${failed.length - 20} 只`)
}
