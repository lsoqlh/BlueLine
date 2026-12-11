// BlueLine — 火山引擎 datapro（同花顺专业数据集）MCP 客户端。
// 提供：股票基础资料 / A股·港股实时行情 / 全球日频历史行情。
// 自包含叶子模块（模式同 quotes.mjs）：不 import 其它 server 模块，无循环依赖；
// DB 读写由调用方（index.mjs / scripts）经 access.mjs 的 stock_market 助手完成。
//
// 关键约定：
//   - 站内统一 Yahoo 式 ticker（600519.SS / 939.HK / NVDA），datapro 用同花顺式
//     （600519.SH / 00939.HK / NVDA.O）。映射只发生在本模块边界，datapro 代码不外泄。
//   - 配额按次计费（每次 call 最多 3 只）：批量入口一律 3 只一批；日调用上限
//     DATAPRO_DAILY_CAP（默认 240，真源 server/limits.mjs）持久化在
//     server/datapro-usage.json（含 purpose 用途分账，见下）。
//   - 美股无实时权限（code 4003）：snapshot 对非 A/港股自动降级为最近日线收盘，
//     标注 realtime:false，调用方与前端据此显示"最近收盘"而非"现价"。

import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { LIMITS } from '../../shared/limits.mjs'
import { loadEnv } from '../../shared/env.mjs'
import { withJsonLedger } from '../../shared/file-lock.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 收敛：ESM import 先于 index.mjs 主体的 loadEnv() 执行，模块级 env 读取
// 需要自带加载（loader 单一实现在 env.mjs；已有环境变量不覆盖）。
loadEnv()

const DATAPRO_URL = process.env.DATAPRO_URL ?? 'https://datapro.hqd.cn-beijing.volces.com/mcp'
export const DATAPRO_KEY = process.env.DATAPRO_API_KEY ?? ''
const DATAPRO_DAILY_CAP = LIMITS.datapro.dailyCap
const DATAPRO_TIMEOUT_MS = LIMITS.datapro.timeoutMs

// ── 配额台账（按自然日滚动，写穿到 JSON 文件，防重启后超量）─────────────────
// 测试/脚本可用 BLUE_LINE_DATAPRO_USAGE_FILE 覆盖台账路径（同名环境变量覆盖惯例）
const USAGE_FILE = process.env.BLUE_LINE_DATAPRO_USAGE_FILE ?? join(__dirname, '..', '..', 'datapro-usage.json')
// purpose 用途分账（补字段，审计要求区分调用用途，口径=「datapro为何被调用」）：
//   fallback 主源 EODHD 失败/无覆盖时的批处理兜底（cron 行情批刷、历史深挖）
//   active   HTTP 请求驱动的懒写补新（浏览触发：快照/历史端点、prediction-progress 冷票）
//   manual   运维面板手动触发（/api/admin/add-stock 建实体拉基础资料）
//   script   scripts/ 下批处理脚本
//   macro    宏观数据集（verifiers V8 macro 裁决）
//   unknown  未标注（存量记录无此字段 / 调用点漏传；审计时应为 0）
// 混合语义调用点选主要用途并在调用处注释。台账形状 { day, calls, purposes:{...}, lastError }：
// purposes 之和可能小于 calls——差值即未标注归属的存量调用（不虚构归属，读取端 optional）。
const PURPOSES = new Set(['fallback', 'active', 'manual', 'script', 'macro', 'unknown'])
const normPurpose = (p) => (PURPOSES.has(String(p)) ? String(p) : 'unknown')
let usage = { day: '', calls: 0, purposes: {}, lastError: null }
// 本进程已落盘的基准（calls + purposes 分账，跨进程合并用，见 noteCall）
let lastWrittenCalls = 0
let lastWrittenPurposes = {}
try {
  if (existsSync(USAGE_FILE)) usage = { ...usage, ...JSON.parse(readFileSync(USAGE_FILE, 'utf8')) }
  // 存量旧结构 { day, calls, lastError } 无 purposes：保持缺失（不虚构归属），读取端 optional
  if (!usage.purposes || typeof usage.purposes !== 'object' || Array.isArray(usage.purposes)) usage.purposes = {}
  usage.calls = Number(usage.calls ?? 0) || 0
  lastWrittenCalls = usage.calls
  lastWrittenPurposes = { ...usage.purposes }
} catch { /* 损坏则从零计 */ }

function usageDay() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })
}

function usageLoaded() {
  const day = usageDay()
  if (usage.day !== day) {
    usage = { day, calls: 0, purposes: {}, lastError: null }
    lastWrittenCalls = 0 // 翻新日：落盘基准同步归零
    lastWrittenPurposes = {}
  }
  return usage
}

export function dataproStatus() {
  const u = usageLoaded()
  return { configured: Boolean(DATAPRO_KEY), callsToday: u.calls, dailyCap: DATAPRO_DAILY_CAP, purposes: { ...u.purposes }, lastError: u.lastError }
}

// 跨进程台账合并（web/worker双进程前置）：
// 旧实现直接 writeFileSync 整量覆盖——双进程各自持有内存副本时 last-writer-wins
// 丢调用计数、日配额低估（按次计费=真金白银）。改为锁内读磁盘合并：
//   新 calls = 磁盘 calls（含其它进程增量）+ 本进程未落盘增量（u.calls − lastWrittenCalls）；
//   purposes 逐键同款合并（磁盘值 + 本进程未落盘增量），新增 purpose 键自动出现；
//   磁盘与本进程跨天错位时以本进程日界为准重建（翻新竞争自愈，与旧实现同为 best-effort）。
// 写盘成功后才提交合并值到内存（写失败不提交，下次落盘增量完整重算）。
// 单进程时磁盘=本进程上次落盘值，合并结果与旧实现一致。
function noteCall(errMsg = null, purpose = 'unknown') {
  const u = usageLoaded()
  const p = normPurpose(purpose)
  u.calls += 1
  u.purposes[p] = (Number(u.purposes[p]) || 0) + 1
  if (errMsg) u.lastError = { at: new Date().toISOString(), error: errMsg.slice(0, 200) }
  let mergedCalls = null
  let mergedPurposes = {}
  const wrote = withJsonLedger(USAGE_FILE, (disk) => {
    const sameDay = disk?.day === u.day
    const base = sameDay ? (Number(disk.calls ?? 0) || 0) : 0
    mergedCalls = base + Math.max(0, u.calls - lastWrittenCalls)
    const diskPurposes = sameDay && disk?.purposes && typeof disk.purposes === 'object' ? disk.purposes : {}
    mergedPurposes = {}
    for (const k of new Set([...Object.keys(diskPurposes), ...Object.keys(u.purposes), ...Object.keys(lastWrittenPurposes)])) {
      const v = (Number(diskPurposes[k] ?? 0) || 0)
        + Math.max(0, (Number(u.purposes[k] ?? 0) || 0) - (Number(lastWrittenPurposes[k] ?? 0) || 0))
      if (v > 0) mergedPurposes[k] = v
    }
    return { day: u.day, calls: mergedCalls, purposes: mergedPurposes, lastError: u.lastError ?? disk?.lastError ?? null }
  })
  if (wrote) {
    u.calls = mergedCalls
    u.purposes = mergedPurposes
    lastWrittenCalls = mergedCalls
    lastWrittenPurposes = { ...mergedPurposes }
  }
}

// ── ticker 映射：站内 Yahoo 式 → 同花顺式 ────────────────────────────────────
// 实测同花顺代码与站内代码在 .AX/.T/.DE/.KS/.TW/.TWO 等市场上完全一致。
// 转换规则：.SS→.SH；港股补零到 4 位（939→0939；5 位的 ETF/权证码 03003 原样保留；
// 注意补到 5 位的 00939 反而解析不到）；.US→bare；美股 bare 交给引擎按名称解析，
// 歧义时走候选重试（见 batched）。
export function toDataproCode(ticker) {
  const t = String(ticker ?? '').trim().toUpperCase()
  if (!t) return null
  if (t.endsWith('.SS')) return `${t.slice(0, -3)}.SH`
  if (t.endsWith('.HK')) {
    const base = t.slice(0, -3)
    return /^\d{1,4}$/.test(base) ? `${base.padStart(4, '0')}.HK` : t
  }
  if (t.endsWith('.US')) return t.slice(0, -3) // AAOI.US → AAOI（美股 bare，交给引擎解析 .O/.N）
  return t
}

// 判断 datapro 返回的同花顺代码与站内 ticker 是否同一只票（用于把批量响应对号回请求方）。
// 比较口径：交易所归一组（SS≈SH、US bare≈.O/.N），代码段去前导零后相等（939 ≈ 00939）。
export function sameListing(siteTicker, dataproCode) {
  const norm = (s) => {
    const t = String(s ?? '').trim().toUpperCase()
    const dot = t.lastIndexOf('.')
    const base = (dot >= 0 ? t.slice(0, dot) : t).replace(/^0+(?=\d)/, '')
    let ex = dot >= 0 ? t.slice(dot + 1) : 'US'
    if (ex === 'SS') ex = 'SH'
    if (ex === 'US') ex = 'US'
    if (ex === 'O' || ex === 'N' || ex === 'A' || ex === 'B') ex = 'US' // 同花顺美股后缀 + 站内 BRK.A 类股
    return `${base}.${ex}`
  }
  return norm(siteTicker) === norm(dataproCode)
}

// ── MCP 调用（无状态 streamable HTTP：实测无需 initialize/session）────────────
async function mcpCall(toolName, args, { signal } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DATAPRO_TIMEOUT_MS)
  const fetchSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  try {
    const res = await fetch(DATAPRO_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'X-Agent-Plan-Key': DATAPRO_KEY,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
      signal: fetchSignal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    // 兼容 SSE 包裹（data: 行）与裸 JSON 两种返回
    const jsonLine = text.startsWith('event:') || text.startsWith('data:')
      ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')
      : text
    const rpc = JSON.parse(jsonLine)
    if (rpc.error) throw new Error(`MCP ${rpc.error.code}: ${rpc.error.message}`)
    const content = rpc.result?.content?.[0]
    if (content?.type !== 'text') throw new Error('empty MCP result')
    return JSON.parse(content.text) // { code, msg, dataset_type, items, hint }
  } finally {
    clearTimeout(timer)
  }
}

// 单次检索入口：记账 + 上限门控 + 错误规整。code=0 且有 items 才算成功；
// 4003（无权限/标的歧义）等业务错误作为结构化失败返回，不抛异常（调用方按票降级）。
// 歧义时 msg 里带候选列表（"- [海外普通股] 英伟达：NVDA.O"），解析出来供重试。
function parseCandidates(msg) {
  const out = []
  for (const m of String(msg ?? '').matchAll(/\[([^\]]+)\]\s*[^：\n]*：([A-Z0-9]+(?:\.[A-Z]{1,4})?)/g)) {
    out.push({ kind: m[1], code: m[2] })
  }
  return out
}

async function search(query, purpose = 'unknown', signal = null) {
  if (signal?.aborted) return { ok: false, error: 'request aborted', code: 'ABORTED', items: [] }
  if (!DATAPRO_KEY) return { ok: false, error: 'DATAPRO_API_KEY 未配置', items: [] }
  if (usageLoaded().calls >= DATAPRO_DAILY_CAP) return { ok: false, error: 'datapro 日配额已用尽', code: 'QUOTA_CAP', items: [] }
  try {
    const out = await mcpCall('dataPro_search', { query }, { signal })
    noteCall(out?.code === 0 ? null : `code ${out?.code}: ${String(out?.msg ?? '').slice(0, 120)}`, purpose)
    if (out?.code !== 0) {
      return { ok: false, error: out.msg ?? `code ${out?.code}`, code: out?.code, candidates: parseCandidates(out?.msg), items: [] }
    }
    return { ok: true, items: Array.isArray(out.items) ? out.items : [] }
  } catch (err) {
    noteCall(String(err?.message ?? err), purpose)
    return { ok: false, error: signal?.aborted ? 'request aborted' : String(err?.message ?? err), code: signal?.aborted ? 'ABORTED' : undefined, items: [] }
  }
}

// ── 宏观数据集检索───────────────────────────────
// verifiers 的 V8 macro 家族裁决源（CPI/PMI/LPR/社融/M2 月度数据）与预测生成侧的
// 「宏观锚」注入共用。与 search 同款：记账 + 上限门控 + 错误规整；仅当
// dataset_type='macro' 才视为成功（防查询词误入股票数据集返回脏数据）。
// 月度数据发布频率低——调用方（verifiers/macro anchor）应自行 24h 进程缓存，绝不
// 逐裁决重复拉（1 call/次按次计费）。
export async function searchDataproMacro(query) {
  if (!DATAPRO_KEY) return { ok: false, error: 'DATAPRO_API_KEY 未配置', items: [] }
  if (usageLoaded().calls >= DATAPRO_DAILY_CAP) return { ok: false, error: 'datapro 日配额已用尽', code: 'QUOTA_CAP', items: [] }
  try {
    const out = await mcpCall('dataPro_search', { query })
    noteCall(out?.code === 0 ? null : `code ${out?.code}: ${String(out?.msg ?? '').slice(0, 120)}`, 'macro')
    if (out?.code !== 0) {
      return { ok: false, error: out.msg ?? `code ${out?.code}`, code: out?.code, items: [] }
    }
    if (out?.dataset_type !== 'macro') {
      return { ok: false, error: `dataset_type=${out?.dataset_type ?? 'none'}（非宏观数据集）`, items: [] }
    }
    return { ok: true, items: Array.isArray(out.items) ? out.items : [] }
  } catch (err) {
    noteCall(String(err?.message ?? err), 'macro')
    return { ok: false, error: String(err?.message ?? err), items: [] }
  }
}

// 引擎已解析出的同花顺代码缓存（美股 bare → NVDA.O 等），进程内复用；
// 持久化由 scripts/normalize-entities-datapro.mjs 写进 entities.metadata.datapro。
const resolvedCodes = new Map() // site ticker -> datapro code

// 歧义/未命中时的单票重试候选：只接受"代码段与 ticker 相同"的普通股候选
// （英伟达→NVDA.O ✓；美光 MU 的候选列表全是马来/日股同名公司，base 不匹配 → 拒收，
// 宁可标记未解析也绝不把别家公司资料写进来）。指数/DR/ETF 类候选一律排除。
function pickCandidate(candidates, siteTicker) {
  const usable = (candidates ?? []).filter((c) => /普通股|A股|港股/.test(c.kind))
  // 治本：候选必须与站内 ticker **同市场同代码段**（sameListing），
  // 不能只比代码段——实测 HST.AX 的候选列表是 [HST.O 美国豪斯特酒店, HST.VI Hutter&Schranz]，
  // 只按 base 'HST' 匹配会选中 HST.O，随后重试查询 `(HST.O) 最新行情` 命中并**把豪斯特
  // 酒店的股价写进 HST.AX 的 stock_market 行**（页面照此展示）。市场对不上 → 返回 null，
  // 调用方落到「datapro 未返回该标的」诚实失败（错误代码只该得到查无此票，不该得到别家数据）。
  return usable.find((c) => sameListing(siteTicker, c.code))?.code ?? null
}

// item 携带股票代码的列名随响应形状漂移：列式=证券代码、HK 扁平=股票代码、
// HK 嵌套=股票信息.股票代码 或 股票信息.代码。匹配/缓存统一从这里取，避免形状差异导致条目被误判漏回。
function itemCode(it) {
  const c = it?.['同花顺代码'] ?? it?.['证券代码'] ?? it?.['股票代码'] ?? it?.['股票信息']?.['股票代码'] ?? it?.['股票信息']?.['代码']
  return c == null ? null : String(c).toUpperCase()
}

// ── 批量骨架：3 只一批组查询句，响应按 sameListing 对号回站点 ticker ──────────
// stocks: [{ ticker, name?, code? }]。name（中文简称优先）显著提升美股 bare ticker 的
// 解析率；code 为已知同花顺代码（实体 metadata.datapro.code）时直接使用，跳过猜测。
// opts.concurrency：批次并发度（worker pool）。默认 1（串行，服务端 cron/懒加载保持
// 礼貌）；一次性脚本可开到 10——总 call 数不变，只是墙钟时间缩短。
// opts.purpose：台账用途分账（枚举见文件头 PURPOSES）；调用方按语义显式传，
// 漏传落 unknown（审计时可据此发现漏标调用点）。
async function batched(stocks, intent, parseItem, { concurrency = 1, purpose = 'unknown', signal } = {}) {
  const out = new Map() // site ticker -> parsed | { error }
  const chunks = []
  for (let i = 0; i < stocks.length; i += 3) chunks.push(stocks.slice(i, i + 3))
  const subjectOf = (s, overrideCode = null) => {
    const code = overrideCode ?? s.code ?? resolvedCodes.get(s.ticker.toUpperCase()) ?? toDataproCode(s.ticker)
    return s.name ? `${s.name}(${code ?? s.ticker})` : `(${code ?? s.ticker})`
  }
  const processChunk = async (chunk) => {
    if (signal?.aborted) return
    const r = await search(`${chunk.map((s) => subjectOf(s)).join('、')} ${intent}`, purpose, signal)
    if (signal?.aborted) return
    if (!r.ok && !r.candidates?.length) {
      for (const s of chunk) out.set(s.ticker, { error: r.error })
      return
    }
    const pending = []
    if (r.ok) {
      for (const s of chunk) {
        const item = r.items.find((it) => sameListing(s.ticker, itemCode(it)))
        if (item) {
          const code = itemCode(item)
          if (code) resolvedCodes.set(s.ticker.toUpperCase(), code)
          out.set(s.ticker, parseItem(item))
        } else {
          pending.push(s)
        }
      }
    } else {
      pending.push(...chunk)
    }
    // 歧义（引擎返回候选）或批内静默漏回（实测 939.HK 混批被丢、单查正常）：
    // 逐票用显式代码单查重试一次（多花 1 次 call，换解析成功率）。
    // 整批失败（!r.ok）且重试代码与本批相同 → 注定同样失败，跳过不浪费配额。
    for (const s of pending) {
      if (signal?.aborted) return
      const tried = s.code ?? resolvedCodes.get(s.ticker.toUpperCase()) ?? toDataproCode(s.ticker)
      const explicit = pickCandidate(r.candidates, s.ticker) ?? tried
      if (!explicit || (!r.ok && explicit === tried)) {
        out.set(s.ticker, { error: r.ok ? 'datapro 未返回该标的' : r.error })
        continue
      }
      const retry = await search(`${subjectOf(s, explicit)} ${intent}`, purpose, signal)
      if (signal?.aborted) return
      // 接受口径（单一不变量）：**所有接受分支都必须过 sameListing**
      // （回包标的与站内 ticker 同市场同代码段）。旧实现分支只比「回包代码 ==
      // 我方显式猜测码」，而猜测码本身来自歧义候选（可跨市场），于是 sameListing 被绕过
      // ——HST.AX 的兜底因此静默接受 HST.O 的价格。现在：explicit 由 pickCandidate 保证
      // 同市场；即便显式码回包一致，仍要过 sameListing 才接受。
      // 不能无校验回退 items[0]——短代码（FF→马来 FFB.KL）会被引擎错配到别家公司。
      const item = retry.ok
        ? retry.items.find((it) => itemCode(it) === explicit.toUpperCase() && sameListing(s.ticker, itemCode(it)))
          ?? retry.items.find((it) => sameListing(s.ticker, itemCode(it)))
        : null
      if (item) {
        const code = itemCode(item) ?? explicit
        resolvedCodes.set(s.ticker.toUpperCase(), code)
        out.set(s.ticker, parseItem(item))
      } else {
        out.set(s.ticker, { error: retry.error ?? 'datapro 未返回该标的' })
      }
    }
  }
  // worker pool：concurrency 个 worker 从队列取批次，直到取完（JS 单线程，写 out 无竞争）
  let next = 0
  const worker = async () => {
    while (!signal?.aborted && next < chunks.length) {
      const chunk = chunks[next++]
      await processChunk(chunk)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, chunks.length)) }, worker))
  return out
}

// datapro 的 table 是柱状格式（列名 → 数组），取某列第 row 行的标量
function col(item, key, row = 0) {
  const v = item?.table?.[key]
  return Array.isArray(v) ? (v[row] ?? null) : null
}

// 多候选列名取第一个非空（A股/海外股的字段路径不同，如 A股简称在"股票简称（行情端）"）
function colAny(item, keys, row = 0) {
  for (const k of keys) {
    const v = col(item, k, row)
    if (v != null && v !== '') return v
  }
  return null
}

function num(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const round2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : n)

// 收盘价化：个股行情只显示收盘价、每天只刷一次，实时行情
// （A股/港股按盘价，datapro 按次计费的配额大头）整体停拉。原 fetchRealtimeQuotes/
// parseQuoteItem 及实时字段路径表已删除——如需恢复从 git 历史取回。

// ── 日频历史行情（全球可用）：近 n 自然日 OHLCV ─────────────────────────────
// 治本（三处全修）：接口在查询窗口含周末时会对周末日期返回
// 「复制污染」bar——OHLC/volume 完全照抄上一根交易日、只有 close 被错位替换

// 拦截发生在入库前唯一闸门 parseBarsItem（mergeBars 覆盖语义不变）：
//   1) 周末过滤：A股/港股/ASX/美股等全部权益市场周末休市，接口周末返回的 bar
//      一律是填充数据。date 是 'YYYY-MM-DD' 本地日历日期语义，统一用 UTC 解析
//      （`T00:00:00Z` + getUTCDay）避免本机时区翻转。
//   2) 复制污染检测：与前一 bar 比 OHLC+volume 四字段全等且 close 不等 → 跳过
//      （真实交易日数据绝无可能四字段逐一完全相同；首 bar 无前序不检测）。
// 判据抽成 barPollutionFlag 导出，存量清理脚本 scripts/purge-datapro-polluted-bars.mjs
// 共用同一口径，保证「同判据」不漂移。
export function barPollutionFlag(date, bar, prev) {
  const d = String(date ?? '').replace(/\//g, '-').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return 'bad-date' // 脏日期无法做周末判断，同样不积入历史
  if (prev && bar.open === prev.open && bar.high === prev.high && bar.low === prev.low
    && bar.volume === prev.volume && bar.close !== prev.close) return 'pollution'
  const day = new Date(`${d}T00:00:00Z`).getUTCDay()
  if (day === 0 || day === 6) return 'weekend'
  return null
}

function parseBarsItem(item) {
  const dates = Array.isArray(item?.time) ? item.time : []
  const closes = item?.table?.['收盘价'] ?? []
  if (!dates.length || !closes.length) return { error: '无日频数据' }
  const bars = []
  let skippedWeekend = 0
  let skippedPollution = 0
  let skippedBadDate = 0
  let prev = null // 前一根 bar（含被跳过的）：复制污染逐根相邻比较，跳过不打断前序
  for (let i = 0; i < dates.length; i++) {
    const close = num(closes[i])
    if (close == null || close <= 0) continue // 休市日批量预刷偶发返回 0 价 bar（脏值），不积入历史
    const bar = {
      date: String(dates[i]).replace(/\//g, '-').slice(0, 10),
      open: num(item.table['开盘价']?.[i]),
      high: num(item.table['最高价']?.[i]),
      low: num(item.table['最低价']?.[i]),
      close,
      volume: num(item.table['成交量']?.[i]),
      amount: num(item.table['成交额']?.[i]),
    }
    const flag = barPollutionFlag(bar.date, bar, prev)
    prev = bar
    if (flag === 'weekend') { skippedWeekend++; continue }
    if (flag === 'pollution') { skippedPollution++; continue }
    if (flag === 'bad-date') { skippedBadDate++; continue }
    bars.push(bar)
  }
  if (skippedWeekend || skippedPollution || skippedBadDate) {
    console.warn(`[datapro] parseBarsItem 跳过脏 bar：周末 ${skippedWeekend} / 复制污染 ${skippedPollution} / 日期无法解析 ${skippedBadDate}（${bars.length} 根有效）`)
  }
  return bars.length ? { bars } : { error: '无日频数据' }
}

// opts 透传 batched（concurrency / purpose）；purpose 只影响台账分账，不改变调用逻辑。
export async function fetchBarsRange(stocks, fromDate, toDate, opts) {
  const fmt = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))
  return batched(stocks, `${fmt(fromDate)}至${fmt(toDate)}的日频行情`, parseBarsItem, opts)
}

// 最近一次调用拿最近 ~11 根 bar（2 个交易周）：cron 日刷与快照降级的主力入口。
export async function fetchRecentBars(stocks, opts) {
  return fetchBarsRange(stocks, new Date(Date.now() - 16 * 24 * 3600_000), new Date(), opts)
}

// 深挖历史：按 15 自然日一段（≈11 交易日，正好是引擎单次上限）从近往远逐段拼接，
// 直到覆盖 days 自然日。每段每 3 只 = 1 次 call——90 天 × 3 只 ≈ 6 次 call，
// 只在冷启动/回填脚本里用（日常 cron 走 fetchRecentBars + mergeBars 累积，1 次/批）。
export async function fetchBarsDeep(stocks, days = 90, opts) {
  const merged = new Map() // site ticker -> bars[]
  const chunks = Math.max(1, Math.ceil(days / 15))
  for (let i = 0; i < chunks && !opts?.signal?.aborted; i++) {
    const to = new Date(Date.now() - i * 15 * 24 * 3600_000)
    const from = new Date(Date.now() - (i + 1) * 15 * 24 * 3600_000)
    const part = await fetchBarsRange(stocks, from, to, opts)
    for (const s of stocks) {
      const d = part.get(s.ticker)
      if (d?.bars?.length) merged.set(s.ticker, mergeBars(merged.get(s.ticker) ?? [], d.bars))
    }
  }
  const out = new Map()
  for (const s of stocks) {
    const bars = merged.get(s.ticker)
    out.set(s.ticker, bars?.length ? { bars } : { error: '无日频数据' })
  }
  return out
}

// 按 date 去重合并（升序）：日刷把新 bar 累积进存量历史，走势图窗口随时间自动加深。
export function mergeBars(existing, incoming) {
  const byDate = new Map()
  for (const b of [...(existing ?? []), ...(incoming ?? [])]) {
    if (b?.date && b.close != null) byDate.set(b.date, b)
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

// ── 基础资料（名归一/实体元数据用）───────────────────────────────────────────
function parseProfileItem(item) {
  const nameZh = colAny(item, [
    '基本资料/证券资料/股票简称',
    '基本资料/证券资料/股票简称（行情端）',
    '基本资料/公司资料/公司简称',
    '基本资料/公司资料/公司中文名称',
  ])
  const nameEn = colAny(item, ['基本资料/公司资料/公司英文名称'])
  if (!nameZh && !nameEn) return { error: '无名称资料' }
  return {
    dataproCode: item['同花顺代码'] ?? null,
    nameZh: nameZh || null,
    nameEn: nameEn || null,
    fullName: col(item, '基本资料/公司资料/公司中文名称') || null,
    exchange: col(item, '基本资料/证券资料/上市地点') || null,
    currency: colAny(item, ['基本资料/证券资料/交易币种', '基本资料/证券资料/交易货币']) || null,
    industry: colAny(item, ['基本资料/公司资料/所属同花顺全球行业', '基本资料/公司资料/所属同花顺行业']) || null,
    listDate: col(item, '基本资料/证券资料/上市日期') || null,
    site: col(item, '基本资料/公司资料/公司网站') || null,
  }
}

export async function fetchProfiles(stocks, opts) {
  return batched(stocks, '股票基础信息', parseProfileItem, opts)
}

// ── 组合：快照 = 最近日频推导（收盘价化后全市场统一路径，realtime 恒 false）────
// 返回 Map(siteTicker -> snapshot)。snapshot 统一形状见 index.mjs 的 /api/stock/snapshot。

// 从日频 bars 推导快照（cron 日刷与 /api/stock/snapshot 懒写统一复用它，避免
// "快照一次 call + 历史又一次 call"的双重计费）。
// 只取最后一根 close>0 的 bar：存量库里可能有休市日 0 价 bar（脏值），推导必须跳过，
// 否则快照价格被污染为 0（d5:-100 同源）。
// source 参数：EODHD 迁入后 market-sync 的 EODHD 主路径传入 'eodhd-daily' 标注来源
// （默认 'datapro-daily' 不变，既有调用方无感）。
export function snapshotFromBars(bars, source = 'datapro-daily') {
  const valid = (bars ?? []).filter((b) => b?.date && Number(b.close) > 0)
  const last = valid.at(-1)
  if (!last) return { error: '无有效日频数据' }
  const pctFrom = (n) => {
    const base = valid.length > n ? valid[valid.length - 1 - n].close : null
    return base ? ((last.close - base) / base) * 100 : null
  }
  return {
    price: last.close,
    prevClose: valid.length > 1 ? valid.at(-2).close : null,
    changePct: valid.length > 1 ? ((last.close - valid.at(-2).close) / valid.at(-2).close) * 100 : null,
    pe: null, marketCap: null, turnover: null,
    volume: last.volume, amount: last.amount,
    d5: pctFrom(5), d20: pctFrom(20), d60: pctFrom(60),
    asof: last.date,
    realtime: false, // 收盘价化：恒 false，前端据此标注「最近收盘」（d20/d60 在存量历史累积起来之前为 null）
    source,
  }
}

export async function fetchSnapshots(stocks, opts) {
  const daily = await fetchRecentBars(stocks, opts)
  const out = new Map()
  for (const [ticker, d] of daily) {
    out.set(ticker, d?.error || !d?.bars?.length ? (d ?? { error: '无数据' }) : snapshotFromBars(d.bars))
  }
  return out
}
