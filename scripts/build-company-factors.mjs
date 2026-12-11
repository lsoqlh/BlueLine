#!/usr/bin/env node
// 要素引擎：company_factors 旁路表构建 —— 通用四要素（现金跑道/财务健康/价格动量/
// 事件密度）+ T01 金属矿业「商品价格分位」+ T01/T04 商品链扩链（entity_relations）。
//
// 数据源全部已在库、纯代码零 LLM 零配额：
//   现金跑道   ← company_fundamentals.financial（totalCash/freeCashflow）
//   财务健康度 ← company_fundamentals.financial（debtToEquity/quickRatio/currentRatio）
//   价格动量   ← stock_market kind='history-5y'（yahoo adjClose：60d/250d 动量 + 52 周位置）
//   事件密度   ← event_entities JOIN events（近 90 天 vs 全量，date(ev.date) 口径）
// 价格分位 ← commodity_market kind='history-monthly'（Pink Sheet 1960+，最近 120 个月分位）
//   扩链       ← server/modules/process/industry-templates.mjs T01_ENTITY_RELATIONS + T04_ENTITY_RELATIONS
// （b：预置边已拆出独立数组，成员判定用 T01_TICKERS/T04_TICKERS）
//
// company_factors 与 company_fundamentals 同构旁路表：不进 assembleState 的 story 视图
// （要素/价格进 story 会触发前端 storySignature → 回传循环，stock_market 同款教训）。
// 幂等：整行重算覆盖（payload 全量重建），失败不写该行；下轮重跑即自愈。
// 与生产 server 进程共存：WAL + busy_timeout 15s，只写旁路新表 + entity_relations 新边
// （不碰 story 视图）。DDL 与 access.mjs ensureSchemaExtras v17/v8 一致——生产磁盘上的
// access.mjs 可能尚未包含 company_factors，脚本自建表后不依赖服务端文件版本。
//
// 用法：
//   node scripts/build-company-factors.mjs                   # dry-run 预览
//   node scripts/build-company-factors.mjs --yes             # 全量 tracked 执行
//   node scripts/build-company-factors.mjs --yes --tickers=BHP,FCX,NEM   # 限数
//   node scripts/build-company-factors.mjs --verify          # 抽样 3 家验要素值合理
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import {
  TEMPLATES, T01_ENTITY_RELATIONS, T04_ENTITY_RELATIONS, T01_TICKERS, T04_TICKERS,
  T12_TICKERS, T13_TICKERS, T05_TICKERS,
  computeCommodityPricePercentile,
} from '../server/modules/process/industry-templates.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const ONLY_TICKERS = tickersArg ? new Set(tickersArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean)) : null

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// 自建表（DDL 与 access.mjs v17 一致）：生产磁盘上的 access.mjs 可能尚未同步。
db.exec(`CREATE TABLE IF NOT EXISTS company_factors (
  ticker     TEXT NOT NULL REFERENCES entities(ticker) ON DELETE CASCADE,
  payload    TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (ticker)
)`)
// entity_relations 生产库已存在（v8）；此处兜底 CREATE + 与启动播种同口径的幂等 upsert。
db.exec(`CREATE TABLE IF NOT EXISTS entity_relations (
  from_ref      TEXT NOT NULL,
  to_ref        TEXT NOT NULL,
  kind          TEXT NOT NULL,
  commodity_ref TEXT,
  note          TEXT,
  evidence_url  TEXT,
  source        TEXT NOT NULL DEFAULT 'seed',
  confidence    TEXT NOT NULL DEFAULT 'high',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (from_ref, to_ref, kind)
)`)
db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_relations_to ON entity_relations(to_ref)`)

const readFund = db.prepare(`SELECT payload, fetched_at FROM company_fundamentals WHERE ticker = ?`)
const readHist = db.prepare(`SELECT payload FROM stock_market WHERE ticker = ? AND kind = 'history-5y'`)
const readFactors = db.prepare(`SELECT payload FROM company_factors WHERE ticker = ?`)
const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
const seedRel = db.prepare(`INSERT INTO entity_relations
  (from_ref, to_ref, kind, commodity_ref, note, evidence_url, source, confidence, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 'seed', ?, ?, ?)
  ON CONFLICT(from_ref, to_ref, kind) DO UPDATE SET
    commodity_ref=excluded.commodity_ref,
    note=excluded.note,
    evidence_url=excluded.evidence_url,
    confidence=excluded.confidence,
    updated_at=excluded.updated_at`)

const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }

// 成员判定单一口径（b 修复）：T01_TICKERS / T04_TICKERS 由
// industry-templates.mjs 导出（预置边已从 数组拆出，不再混入判定）。
// 主营商品 = 每条公司的第一条边（数组顺序=主次），/ 两数组合并取首边。
const t01Tickers = T01_TICKERS
const t04Tickers = T04_TICKERS
const primaryCommodity = new Map()
for (const r of [...T01_ENTITY_RELATIONS, ...T04_ENTITY_RELATIONS]) {
  if (!primaryCommodity.has(r.to_ref)) primaryCommodity.set(r.to_ref, r.from_ref)
}

// ── 通用要素 1：现金跑道（现金 ÷ 月均烧钱）─────────────────────────────────
// 阈值：跑道 <18 月 → critical（未来 2 季内宣布融资概率高）。
function computeCashRunway(fin) {
  if (!fin) return { status: 'insufficient-data' }
  const cash = fin.totalCash
  const fcf = fin.freeCashflow
  if (cash == null || fcf == null) {
    return { status: 'insufficient-data', missing: [cash == null ? 'totalCash' : 'freeCashflow'] }
  }
  if (fcf >= 0) {
    return { status: 'fcf-positive', totalCash: cash, fcf, runwayMonths: null, note: '自由现金流为正：无烧钱压力（具备分红/回购/并购能力）' }
  }
  const burnMonthly = -fcf / 12
  if (!(burnMonthly > 0)) return { status: 'fcf-positive', totalCash: cash, fcf, runwayMonths: null, note: '自由现金流约零' }
  const runwayMonths = Math.round((cash / burnMonthly) * 10) / 10
  const band = runwayMonths < 18 ? 'critical' : runwayMonths < 36 ? 'warning' : 'ok'
  return {
    status: 'burn', totalCash: cash, fcf, burnMonthly: Math.round(burnMonthly), runwayMonths, band,
    note: band === 'critical' ? '跑道 <18 月：未来 2 季内宣布融资/增发概率高' : '',
  }
}

// ── 通用要素 2：财务健康度（debtToEquity/quickRatio/currentRatio 组合分）────
// 三指标各映射 0-100（D/E 越低越好；流动比率越高越好），加权：D/E 0.4 + quick 0.3 + current 0.3，
// 缺失指标权重归一化到已有指标。
const lowerBetter = (v, b) => v == null ? null : v <= b[0] ? 100 : v <= b[1] ? 80 : v <= b[2] ? 60 : v <= b[3] ? 35 : 15
const higherBetter = (v, b) => v == null ? null : v >= b[0] ? 100 : v >= b[1] ? 80 : v >= b[2] ? 60 : v >= b[3] ? 35 : 15

function computeFinancialHealth(fin) {
  if (!fin) return { status: 'insufficient-data' }
  // D/E 单位归一：Yahoo financialData.debtToEquity 是**百分比**
  // （40.928 = 40.9%），而阈值表 [0.5, 1, 2, 4] 与 quick/current 同为**比率**口径——
  // 直接比会把 40.9% 当成 40.9 倍负债，恒落最低档（1208.HK 35 分实锤）。先 /100 归一
  // 到比率再比。值语义：比率 >1（即百分比 >100）意味负债超权益。
  // 注：raw 仍保留数据源原值（百分比）——下游若按比率消费 raw（pipeline 的【原始财务锚】
  // 「负债权益比」行）需自行 /100 归一，本批未改下游。
  const deRatio = fin.debtToEquity == null ? null : fin.debtToEquity / 100
  const subscores = {
    debtToEquity: lowerBetter(deRatio, [0.5, 1, 2, 4]),
    quickRatio: higherBetter(fin.quickRatio, [2, 1.2, 1, 0.5]),
    currentRatio: higherBetter(fin.currentRatio, [2, 1.2, 1, 0.5]),
  }
  const weights = { debtToEquity: 0.4, quickRatio: 0.3, currentRatio: 0.3 }
  const entries = Object.entries(subscores).filter(([, v]) => v != null)
  if (!entries.length) return { status: 'insufficient-data' }
  const wsum = entries.reduce((s, [k]) => s + weights[k], 0)
  const score = Math.round(entries.reduce((s, [k, v]) => s + v * weights[k], 0) / wsum)
  const verdict = score >= 70 ? 'strong' : score >= 50 ? 'ok' : score >= 30 ? 'stretched' : 'weak'
  return {
    status: 'ok', score, verdict, subscores,
    raw: { debtToEquity: fin.debtToEquity, quickRatio: fin.quickRatio, currentRatio: fin.currentRatio },
  }
}

// ── 通用要素 3：价格动量（60d/250d 动量 + 52 周位置）───────────────────────
function computeMomentum(bars) {
  if (!Array.isArray(bars) || bars.length < 60) return { status: 'insufficient-data', bars: bars?.length ?? 0 }
  const n = bars.length
  const px = (b) => Number(b?.adjClose ?? b?.close)
  const lastPx = px(bars[n - 1])
  if (!Number.isFinite(lastPx) || lastPx <= 0) return { status: 'insufficient-data', bars: n }
  const ret = (k) => {
    const ref = px(bars[n - 1 - k])
    return Number.isFinite(ref) && ref > 0 ? lastPx / ref - 1 : null
  }
  const w52 = bars.slice(-252).map(px).filter(Number.isFinite)
  const hi = Math.max(...w52)
  const lo = Math.min(...w52)
  const pos52w = hi > lo ? (lastPx - lo) / (hi - lo) : null
  const round3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000)
  return {
    status: 'ok', lastClose: round3(lastPx), lastDate: bars[n - 1].date, bars: n,
    ret60d: round3(ret(60)), ret250d: round3(n >= 251 ? ret(250) : null), pos52w: round3(pos52w),
  }
}

// ── 通用要素 4：事件密度（近 90 天 vs 全量）────────────────────────────────
// events.date 两种格式（'YYYY-MM-DD' 与 ISO 时间戳），统一 date(ev.date) 归日后再比。
function computeEventDensity(db, ticker) {
  const total = Number(db.prepare(`SELECT COUNT(*) n FROM event_entities ee JOIN events ev ON ev.id = ee.event_id WHERE ee.entity_ref = ?`).get(ticker).n)
  if (!total) return { status: 'no-events', count90d: 0, countTotal: 0, ratio90d: 0, lastEventDate: null }
  const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10)
  const recent = Number(db.prepare(`SELECT COUNT(*) n FROM event_entities ee JOIN events ev ON ev.id = ee.event_id WHERE ee.entity_ref = ? AND date(ev.date) >= ?`).get(ticker, cutoff).n)
  const last = db.prepare(`SELECT MAX(date(ev.date)) d FROM event_entities ee JOIN events ev ON ev.id = ee.event_id WHERE ee.entity_ref = ?`).get(ticker).d
  return { status: 'ok', count90d: recent, countTotal: total, ratio90d: Math.round((recent / total) * 1000) / 1000, lastEventDate: last }
}

// ── 组装单公司 payload ─────────────────────────────────────────────────────
function buildPayload(ticker, existing) {
  const frow = readFund.get(ticker)
  const fin = frow ? jsonParse(frow.payload, null)?.financial : null
  const hrow = readHist.get(ticker)
  const bars = hrow ? jsonParse(hrow.payload, null)?.bars : null
  const isT01 = t01Tickers.has(ticker)
  const isT04 = t04Tickers.has(ticker)
  const isT12 = T12_TICKERS.has(ticker)
  const isT13 = T13_TICKERS.has(ticker)
  const isT05 = T05_TICKERS.has(ticker)
  const payload = {
    ticker,
    // 模板未建：两只石油股只算价格分位、不标 template（v2 已知问题①修复）。
    // /：医药模板已建，成员按 ticker 白名单标 template。
    // 银行模板已建（模板定义先行，数据管道待 token 接线——同 批）。
    template: isT01 ? 'T01' : isT12 ? 'T12' : isT13 ? 'T13' : isT05 ? 'T05' : null,
    general: {
      cashRunway: computeCashRunway(fin),
      financialHealth: computeFinancialHealth(fin),
      priceMomentum: computeMomentum(bars),
      eventDensity: computeEventDensity(db, ticker),
    },
    industry: {},
    builtAt: new Date().toISOString(),
  }
  if (isT01 || isT04) {
    payload.industry.commodityPricePercentile = computeCommodityPricePercentile(db, primaryCommodity.get(ticker))
  }
  // 抽取字段（build-company-factors-4b.mjs 写入）：已有 ok/no-disclosure 结果时
  // 原样保留（防全量重跑把 LLM 抽取结果覆盖回 todo 打桩值）；从未抽取才打桩 todo。
  // 泛化：非 矿业票（ARU/LTR/SFR 等深研项目档案票）也抽 字段
  // 只保留不新打桩（template 仍 null）；的 maHistory 同样只保留不重建。
  const factorStubs = {
    reserveLife: { status: 'todo', note: '批 4b：年报/10-K/JORC 披露 LLM 抽取（储量 ÷ 年产量）' },
    costCurve: { status: 'todo', note: '批 4b：季报 MD&A LLM 抽取（铜 C1 / 金 AISC 成本曲线位置）' },
  }
  for (const field of ['reserveLife', 'costCurve']) {
    const have = existing?.industry?.[field]?.status
    if (have) payload.industry[field] = existing.industry[field]
    else if (isT01) payload.industry[field] = factorStubs[field]
  }
  if (existing?.industry?.maHistory?.status) payload.industry.maHistory = existing.industry.maHistory
  // / 催化日历（由 build-company-factors-clinicaltrials.mjs 写入）
  // 已有结果原样保留（防本重跑把 ClinicalTrials 实时数据覆盖掉）；从未回填才不写。
  if (existing?.industry?.clinicalCatalystCalendar?.status) payload.industry.clinicalCatalystCalendar = existing.industry.clinicalCatalystCalendar
  // 银行要素（由 build-company-factors-banks-ubpr.mjs 写入）：同款只保留不重建。
  if (existing?.industry?.bankFactors?.status) payload.industry.bankFactors = existing.industry.bankFactors
  const hasData = Object.values(payload.general).some((f) => f && f.status !== 'insufficient-data') || isT01 || isT04 || isT12 || isT13 || isT05
  return { payload, hasData }
}

// ── 主体 ────────────────────────────────────────────────────────────────────
const companies = db.prepare(`SELECT ticker FROM entities WHERE type='company' AND tracked = 1 AND ticker IS NOT NULL ORDER BY ticker`).all()
  .map((r) => r.ticker)
const work = ONLY_TICKERS ? companies.filter((t) => ONLY_TICKERS.has(t)) : companies
console.log(`tracked 个股 ${companies.length} 只，本批处理 ${work.length} 只（T01 成员 ${T01_ENTITY_RELATIONS.length ? [...t01Tickers].filter((t) => companies.includes(t)).length : 0} / ${t01Tickers.size}）`)
console.log(`TEMPLATES 注册表：${Object.keys(TEMPLATES).map((k) => `${k} ${TEMPLATES[k].name}（factors ${TEMPLATES[k].factors.filter((f) => f.status === 'live').length} live / ${TEMPLATES[k].factors.filter((f) => f.status === 'todo').length} todo）`).join('；')}`)

const stats = { ok: 0, skipped: 0, t01: 0, t04: 0, t01Percentile: 0, t01NoMonthly: 0 }
const samples = []
const preferredVerify = ['BHP', 'FCX', 'NEM'] // 大宗公司抽样：铜/铁矿石+铜+金各一
const preferredSamples = new Map()
for (const ticker of work) {
  const frow = readFactors.get(ticker)
  const existing = frow ? jsonParse(frow.payload, null) : null
  const { payload, hasData } = buildPayload(ticker, existing)
  if (!hasData) { stats.skipped++; continue }
  if (payload.template === 'T01') {
    stats.t01++
    if (payload.industry.commodityPricePercentile?.status === 'ok') stats.t01Percentile++
    else if (payload.industry.commodityPricePercentile?.status === 'no-monthly-data') stats.t01NoMonthly++
  } else if (t04Tickers.has(ticker)) {
    stats.t04++
  }
  if (yes) writeRow.run(ticker, JSON.stringify(payload), Date.now())
  if (samples.length < 3) samples.push(payload)
  if (verify && preferredVerify.includes(ticker)) preferredSamples.set(ticker, payload)
  stats.ok++
}

// ── entity_relations 扩链 upsert（与 access.mjs 启动播种同口径）─────────────
const beforeRel = db.prepare(`SELECT COUNT(*) n FROM entity_relations`).get().n
let newRel = 0
if (yes) {
  const relNow = new Date().toISOString()
  for (const r of [...T01_ENTITY_RELATIONS, ...T04_ENTITY_RELATIONS]) {
    seedRel.run(r.from_ref, r.to_ref, r.kind, r.commodity_ref ?? null, r.note ?? null, r.evidence_url ?? null, r.confidence ?? 'high', relNow, relNow)
  }
  newRel = db.prepare(`SELECT COUNT(*) n FROM entity_relations`).get().n - beforeRel
}
console.log(`\ncompany_factors：${yes ? '写入' : 'dry-run（加 --yes 执行）'} ${stats.ok} 行（T01 ${stats.t01} / T04 ${stats.t04}，其中价格分位 ok ${stats.t01Percentile} / 无月度序列 ${stats.t01NoMonthly}；跳过无数据 ${stats.skipped}）`)
console.log(`entity_relations：现有 ${beforeRel} 行，T01/T04 扩链候选 ${T01_ENTITY_RELATIONS.length + T04_ENTITY_RELATIONS.length} 条${yes ? `，新增 ${newRel} 行 → ${beforeRel + newRel}` : ''}`)

if (verify) {
  const picked = preferredVerify.filter((t) => preferredSamples.has(t)).map((t) => preferredSamples.get(t))
  const show = (picked.length ? picked : samples).slice(0, 3)
  console.log('\n── 抽样要素（3 家）──────────────────────────────────────────────────')
  for (const p of show) {
    console.log(`\n[${p.ticker}] template=${p.template ?? '-'}`)
    console.log(`  现金跑道  ${JSON.stringify(p.general.cashRunway)}`)
    console.log(`  财务健康  ${JSON.stringify(p.general.financialHealth)}`)
    console.log(`  价格动量  ${JSON.stringify(p.general.priceMomentum)}`)
    console.log(`  事件密度  ${JSON.stringify(p.general.eventDensity)}`)
    if (p.template) console.log(`  商品分位  ${JSON.stringify(p.industry.commodityPricePercentile)}`)
  }
}
