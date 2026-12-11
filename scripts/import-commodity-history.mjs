#!/usr/bin/env node
// 要素引擎：商品长历史导入（World Bank Pink Sheet 月度 + USGS MCS 年报 + 新浪期货日线）。
// 三个源全部免费零配额，一次性为主 + 可重跑幂等（UPSERT 整段覆盖，历史数据不变覆盖无害）。
//
// 落库设计：commodity_market 旁路表新增三种 kind（复用现有 (symbol, kind) 主键，无需 DDL）：
//   history-monthly  symbol=SPOT-*  payload={source:'worldbank', meta:{url, updated},
//                    series:[{name, unit, note?, bars:[{date:'YYYY-MM', value}]}]}
//   history-annual   symbol=SPOT-*  payload={source:'usgs', commodity:'ANTIMONY',
//                    critical2025:true, rows:[{chapter, year, statistics, detail, unit,
//                    value, valueRaw, notes}]}   # USGS 各商品字段不一，原始行 JSON 保存
//   history-daily    symbol=SPOT-*  payload={source:'sina'|'eastmoney', futuresSymbol:'JM0',
//                    bars:[{date:'YYYY-MM-DD', o, h, l, c, v}]}
// 与既有 kind 不冲突：quote（nf_* 实时，index.mjs 每日收盘后写）/ spot（ccmn 现货）。按源分
// kind 便于独立刷新（Pink 月度更新、USGS 年度、新浪日线互不干扰）。symbol 用实体 ref（SPOT-*），
// 与 entities.ref 同键——历史属于商品实体而非期货合约，源合约代码放 payload 内。
//
// 源：
//   1. Pink Sheet 月度（1960M01-2026M07，nominal US$）：从 worldbank.org 商品页解析现行
//      xlsx 链接（不写死——thedocs 历史 URL 2025-01 已停更）；xlsx 用纯 Node 解析
//      （ZIP+sharedStrings+sheet XML，零依赖——生产 ECS 无 openpyxl，不引入 npm 依赖）。
//      品种映射：铜/铝/锌/铁矿石/金/银/铂→LME 系、原油 Brent+WTI、天然气 HH+TTF、
//      玉米/大豆/小麦/白糖/棉花/咖啡；焦煤→澳洲动力煤代理（注记在 series.note）。
//   2. USGS MCS2026 年报（127 章，本站取 13 章→14 个 SPOT ref）：从 sciencebase catalog API
//      查「Mineral Commodity Summaries 2026 Data Release」item 取 Commodities_Data.csv
//      （3.19MB，cp1252 编码）；年份 2021-2025 + 2021–24 进口来源；含 critical mineral 标记。
//      站内映射：锑/稀土(含 Heavy 子章)/锂/铜/铁矿石/锌/金/银/铂族(→铂+钯)/铝/钨/镓/锗。
// 3. 新浪期货日线（InnerFuturesNewService.getDailyKLine，生产 ECS 实测可达
//      hq.sinajs.cn 实时行情被地域阻断但 stock2 历史 K 线接口畅通）：焦煤 JM0/焦炭 J0/
//      铁矿石 I0/螺纹钢 RB0/工业硅 SI0/锌 ZN0/碳酸锂 LC0。失败兜底东方财富 push2his
//      （secid 映射与 quotes.mjs EAST_MONEY_FUTURES_SECID 同口径，注意 f52=open f53=close
//      f54=high f55=low 的字段顺序），再失败该 ref 跳过不落库（幂等下次重跑）。
//
// 与生产 server 进程共存：WAL + busy_timeout 15s，只写 commodity_market 旁路表
// （batch 1/2 同款）；DDL 内联自建，不依赖生产磁盘 access.mjs 版本。
// 幂等：写路径 UPSERT 整段覆盖；24h 内已导入的源跳过重复拉取（--force 强制全拉）。
//
// 用法：
//   node scripts/import-commodity-history.mjs                  # dry-run：只拉取解析并报告，不写库
//   node scripts/import-commodity-history.mjs --yes            # 执行导入
//   node scripts/import-commodity-history.mjs --source=sina    # 只导一个源（pink|usgs|sina）
//   node scripts/import-commodity-history.mjs --verify         # 抽样验证已入库行 + 与实时 quote 对照
//   node scripts/import-commodity-history.mjs --yes --force    # 忽略 24h 幂等护栏强制重拉
//   node scripts/import-commodity-history.mjs --commodities=SPOT-AU,SPOT-CU   # 只做指定品种
import { DatabaseSync } from 'node:sqlite'
import { inflateRawSync } from 'node:zlib'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const force = process.argv.includes('--force')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (m == null) return dflt
  return m.split('=')[1]
}
const SOURCE = String(arg('source', 'all')) // pink | usgs | sina | all
const USGS_YEAR = Number(arg('usgs-year', 2026))
const COMMODITY_FILTER = String(arg('commodities', '')).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
const FRESH_MS = 24 * 3600_000
const RETRIES = 2
const RETRY_BACKOFF_MS = [800, 2000]
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchWithRetry(url, opts = {}, retries = RETRIES) {
  let lastErr = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 60_000)
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, ...(opts.headers ?? {}) }, signal: ctrl.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res
    } catch (err) {
      lastErr = err
      if (attempt < retries) await sleep(RETRY_BACKOFF_MS[attempt])
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr
}

// ── 品种注册表（28 个 SPOT ref，nameZh 与 backfill-commodity-history.mjs COMMODITIES 同口径）──
const COMMODITY_NAMES = {
  'SPOT-SB': '锑', 'SPOT-REE': '稀土', 'SPOT-LI': '锂', 'SPOT-CU': '铜', 'SPOT-OIL': '原油',
  'SPOT-JM': '焦煤', 'SPOT-JT': '焦炭', 'SPOT-IO': '铁矿石', 'SPOT-RB': '螺纹钢', 'SPOT-SI': '工业硅',
  'SPOT-ZN': '锌', 'SPOT-AU': '黄金', 'SPOT-AG': '白银', 'SPOT-PT': '铂金', 'SPOT-PD': '钯金',
  'SPOT-AL': '铝', 'SPOT-NG': '天然气', 'SPOT-CORN': '玉米', 'SPOT-SOY': '大豆', 'SPOT-WH': '小麦',
  'SPOT-SUGAR': '白糖', 'SPOT-COTTON': '棉花', 'SPOT-COFFEE': '咖啡', 'SPOT-W': '钨',
  'SPOT-GA': '镓', 'SPOT-GE': '锗', 'SPOT-POTASH': '钾盐', 'SPOT-THERMAL': '动力煤',
}

// Pink Sheet 映射：SPOT ref → 系列名列表（按名称精确匹配 sheet 表头，表头改名会告警跳过该系列）
const PINK_SHEET_MAP = {
  'SPOT-OIL': [{ name: 'Crude oil, Brent' }, { name: 'Crude oil, WTI' }],
  'SPOT-NG': [{ name: 'Natural gas, US', note: 'Henry Hub' }, { name: 'Natural gas, Europe', note: 'TTF' }],
  'SPOT-JM': [{ name: 'Coal, Australian', note: '动力煤代理：焦煤无 Pink Sheet 序列，用澳洲动力煤作长历史代理' }],
  'SPOT-THERMAL': [{ name: 'Coal, Australian', note: '动力煤国际基准（澳纽卡斯尔，2026-09-08）：与 SPOT-JM 焦煤代理共用同序列，各按 (symbol, kind) 独立持行' }],
  'SPOT-CORN': [{ name: 'Maize' }],
  'SPOT-SOY': [{ name: 'Soybeans' }],
  'SPOT-WH': [{ name: 'Wheat, US HRW' }],
  'SPOT-SUGAR': [{ name: 'Sugar, world', note: '国际原糖代理：郑糖（国内白糖）无 Pink Sheet 序列' }],
  'SPOT-COTTON': [{ name: 'Cotton, A Index' }],
  'SPOT-COFFEE': [{ name: 'Coffee, Arabica' }, { name: 'Coffee, Robusta' }],
  'SPOT-CU': [{ name: 'Copper' }],
  'SPOT-AL': [{ name: 'Aluminum' }],
  'SPOT-ZN': [{ name: 'Zinc' }],
  'SPOT-IO': [{ name: 'Iron ore, cfr spot' }],
  'SPOT-AU': [{ name: 'Gold' }],
  'SPOT-AG': [{ name: 'Silver' }],
  'SPOT-PT': [{ name: 'Platinum' }],
  'SPOT-POTASH': [{ name: 'Potassium chloride', note: 'MOP 钾盐：2020-01 起 Brazil CFR granular spot，此前 fob Vancouver（Pink Sheet 官方注记）' }],
}

// USGS MCS 映射：章节名 → SPOT refs（PGM 一章同时喂铂/钯两个 ref）
const USGS_MAP = {
  ANTIMONY: ['SPOT-SB'],
  'RARE EARTHS': ['SPOT-REE'],
  'RARE EARTHS (Heavy)': ['SPOT-REE'], // Heavy 子章并进稀土同一 payload（rows.chapter 区分）
  LITHIUM: ['SPOT-LI'],
  COPPER: ['SPOT-CU'],
  'IRON ORE': ['SPOT-IO'],
  ZINC: ['SPOT-ZN'],
  GOLD: ['SPOT-AU'],
  SILVER: ['SPOT-AG'],
  'PLATINUM-GROUP METALS': ['SPOT-PT', 'SPOT-PD'],
  ALUMINUM: ['SPOT-AL'],
  TUNGSTEN: ['SPOT-W'],
  GALLIUM: ['SPOT-GA'],
  GERMANIUM: ['SPOT-GE'],
}

// 新浪期货日线映射：SPOT ref → 新浪连续合约代码（与 index.mjs COMMODITY_FUTURE_SYMBOLS 同口径）。
// 东财 secid（兜底源）与 quotes.mjs EAST_MONEY_FUTURES_SECID 同口径，改映射时两边同步。
const SINA_MAP = {
  'SPOT-JM': { sina: 'JM0', eastSecid: '114.jmm' },
  'SPOT-JT': { sina: 'J0', eastSecid: '114.jm' },
  'SPOT-IO': { sina: 'I0', eastSecid: '114.im' },
  'SPOT-RB': { sina: 'RB0', eastSecid: '113.rbm' },
  'SPOT-SI': { sina: 'SI0', eastSecid: '225.sim' },
  'SPOT-ZN': { sina: 'ZN0', eastSecid: '113.znm' },
  'SPOT-LI': { sina: 'LC0', eastSecid: '225.lcm' }, // 碳酸锂连续：锂品种的日线代理
}

// ── 纯 Node xlsx 解析（零依赖：ZIP 容器 + sharedStrings + sheet XML）────────────────
function unzip(buf) {
  const files = new Map()
  let eocd = -1
  const scanFrom = Math.max(0, buf.length - 22 - 65536)
  for (let i = buf.length - 22; i >= scanFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('not a zip (no EOCD)')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const comp = buf.subarray(dataStart, dataStart + compSize)
    files.set(name, method === 0 ? Buffer.from(comp) : inflateRawSync(comp))
    off += 46 + nameLen + extraLen + commentLen
  }
  return files
}

const decodeXml = (s) => String(s ?? '')
  .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&')

function parseSharedStrings(xml) {
  const out = []
  const re = /<si>([\s\S]*?)<\/si>/g
  for (let m; (m = re.exec(xml)) !== null;) {
    let text = ''
    const tRe = /<t(?: [^>]*)?>([\s\S]*?)<\/t>/g
    for (let t; (t = tRe.exec(m[1])) !== null;) text += t[1]
    out.push(decodeXml(text))
  }
  return out
}

function parseWorkbookSheets(workbookXml, relsXml) {
  const rels = {}
  for (const tag of relsXml.match(/<Relationship\b[^>]*\/>/g) ?? []) {
    const id = tag.match(/\bId="([^"]+)"/)?.[1]
    const target = tag.match(/\bTarget="([^"]+)"/)?.[1]
    if (id && target) rels[id] = target
  }
  const sheets = []
  for (const tag of workbookXml.match(/<sheet\b[^>]*\/>/g) ?? []) {
    const name = tag.match(/\bname="([^"]+)"/)?.[1]
    const rId = tag.match(/\br:id="([^"]+)"/)?.[1]
    const target = rels[rId]
    if (!name || !target) continue
    // 相对路径以 xl/ 为基准；绝对路径去前导 /
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^xl\//, '')}`
    sheets.push({ name, path })
  }
  return sheets
}

const colIndexOf = (ref) => {
  let c = 0
  for (const ch of String(ref)) {
    if (/[A-Za-z]/.test(ch)) c = c * 26 + (ch.toUpperCase().charCodeAt(0) - 64)
    else break
  }
  return c - 1
}

// sheet XML → rows（每行 [colIndex, valueString][] 数组，按文档顺序）。
// 注意自闭合单元格 `<c r="A5" s="2"/>`：不能直接用 <c>...</c> 配对正则（自闭合标签
// 会把下一个单元格吞进 lazy 匹配），按 </c> 切块再逐块解析开标签。
function parseSheet(xml, shared) {
  const rows = []
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
  for (let rm; (rm = rowRe.exec(xml)) !== null;) {
    const cells = []
    for (const chunk of rm[1].split('</c>')) {
      const open = chunk.match(/<c\b([^>]*)>/)
      if (!open) continue
      const attrs = open[1]
      const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1]
      if (ref == null) continue
      const t = attrs.match(/\bt="([^"]+)"/)?.[1] ?? 'n'
      const inner = chunk.slice(open[0].length)
      let v = null
      if (t === 'inlineStr') {
        // <is><t>…</t> 可能多段（rich text run），全部拼接
        let text = ''
        const tRe = /<t(?: [^>]*)?>([\s\S]*?)<\/t>/g
        for (let tm; (tm = tRe.exec(inner)) !== null;) text += tm[1]
        v = decodeXml(text)
      } else {
        const vm = inner.match(/<v>([\s\S]*?)<\/v>/)
        if (vm) v = t === 's' ? (shared[Number(vm[1])] ?? null) : vm[1]
      }
      if (v != null) cells.push([colIndexOf(ref), v])
    }
    rows.push(cells)
  }
  return rows
}

// 解析 Pink Sheet 月度 xlsx：返回 { updated, series: [{name, unit, dates, values}] }
function parsePinkSheet(buf) {
  const files = unzip(buf)
  const shared = parseSharedStrings(files.get('xl/sharedStrings.xml')?.toString('utf8') ?? '')
  const sheets = parseWorkbookSheets(
    files.get('xl/workbook.xml')?.toString('utf8') ?? '',
    files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '',
  )
  const sheet = sheets.find((s) => s.name === 'Monthly Prices')
  if (!sheet) throw new Error(`xlsx 无 'Monthly Prices' 表（现有 ${sheets.map((s) => s.name).join(', ')}）`)
  const rows = parseSheet(files.get(sheet.path)?.toString('utf8') ?? '', shared)
  // 表头定位：B 列起连续有值的行 = 系列名行（>50 列），下一行 = 单位行
  let headerIdx = -1
  for (let i = 0; i < rows.length; i++) {
    const named = rows[i].filter(([c, v]) => c > 0 && String(v).trim()).length
    if (named >= 50) { headerIdx = i; break }
  }
  if (headerIdx < 0) throw new Error('xlsx 找不到系列表头行')
  const headerRow = rows[headerIdx]
  const unitsRow = rows[headerIdx + 1] ?? []
  const headerByCol = new Map(headerRow.map(([c, v]) => [c, String(v).trim()]))
  const unitByCol = new Map(unitsRow.map(([c, v]) => [c, String(v).trim()]))
  // 表头尾部「**」= 系列注记符（如 'Potassium chloride **'），剥掉免映射名被注记污染
  // （钾盐接入；既有映射无一带 **，归一零影响；与共享字符串注记对应）。
  const series = headerRow
    .filter(([c, v]) => c > 0 && String(v).trim())
    .map(([c, v]) => ({ name: String(v).trim().replace(/\s*\*+$/, ''), unit: unitByCol.get(c) ?? '', col: c, dates: [], values: [] }))
  const updatedRow = rows[3] ?? []
  const updatedCell = updatedRow.find(([c, v]) => c === 0)
  const updated = updatedCell ? String(updatedCell[1] ?? '').replace(/^Updated on\s*/i, '') : null
  for (let i = headerIdx + 2; i < rows.length; i++) {
    const dateCell = rows[i].find(([c]) => c === 0)
    const rawDate = String(dateCell?.[1] ?? '')
    const m = rawDate.match(/^(\d{4})M(\d{2})$/)
    if (!m) continue // 数据行结束
    const date = `${m[1]}-${m[2]}`
    for (const s of series) {
      const cell = rows[i].find(([c]) => c === s.col)
      const raw = cell?.[1]
      const value = raw == null || raw === '' ? null : Number(raw)
      s.dates.push(date)
      s.values.push(Number.isFinite(value) ? value : null)
    }
  }
  return { updated, series }
}

// ── 极简 CSV 解析（引号/逗号/换行/转义引号）─────────────────────────────────────
function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else inQuotes = false
      } else field += ch
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field); field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      rows.push(row); row = []
    } else field += ch
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

// ── 数据获取 ────────────────────────────────────────────────────────────────────
async function fetchPinkSheetXlsx() {
  // 从 worldbank 商品页解析现行 xlsx 链接（不写死：thedocs 旧链接 2025-01 已停更）
  const page = await (await fetchWithRetry('https://www.worldbank.org/en/research/commodity-markets')).text()
  const m = page.match(/https:\/\/[^"'\s]+CMO-Historical-Data-Monthly\.xlsx/)
  if (!m) throw new Error('worldbank 商品页找不到 Monthly xlsx 链接（页面结构变了？）')
  const url = m[0]
  const buf = Buffer.from(await (await fetchWithRetry(url)).arrayBuffer())
  console.log(`[pink] xlsx 下载 ${buf.length} bytes ← ${url}`)
  return { url, buf }
}

async function fetchUsgsCsv() {
  // 从 sciencebase catalog API 找当年 MCS Data Release 的 Commodities_Data.csv（不写死 disk path）
  const itemUrl = `https://www.sciencebase.gov/catalog/items?q=${encodeURIComponent(`mineral commodity summaries ${USGS_YEAR}`)}&format=json&max=10`
  let fileUrl = null
  try {
    const list = await (await fetchWithRetry(itemUrl)).json()
    const item = (list?.items ?? []).find((it) => String(it?.title ?? '').includes(`${USGS_YEAR} Data Release`))
    if (item) {
      const detail = await (await fetchWithRetry(`https://www.sciencebase.gov/catalog/item/${item.id}?format=json`)).json()
      const file = (detail?.files ?? []).find((f) => /Commodities_Data\.csv$/.test(String(f?.name ?? '')))
      if (file?.url) fileUrl = file.url
    }
  } catch (err) {
    console.log(`[usgs] catalog 查询失败（${err.message.slice(0, 80)}），用硬编码 URL 兜底`)
  }
  if (!fileUrl) {
    if (USGS_YEAR === 2026) {
      fileUrl = 'https://www.sciencebase.gov/catalog/file/get/696a75d5d4be0228872d3bf8?f=__disk__eb%2F4d%2Fd1%2Feb4dd129d4f08cfba010a8b11cbbd2d88bbefdcb'
    } else {
      throw new Error(`sciencebase 找不到 MCS ${USGS_YEAR} 的 Commodities_Data.csv 且无硬编码兜底`)
    }
  }
  const buf = await (await fetchWithRetry(fileUrl)).arrayBuffer()
  const text = new TextDecoder('windows-1252').decode(buf) // 官方 CSV 是 cp1252（含 – — 等）
  console.log(`[usgs] CSV 下载 ${buf.byteLength} bytes ← ${fileUrl}`)
  return text
}

async function fetchSinaDaily(symbol) {
  const url = `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/InnerFuturesNewService.getDailyKLine?symbol=${symbol}`
  const body = await (await fetchWithRetry(url, { timeoutMs: 25_000 })).text()
  const json = body.slice(body.indexOf('(') + 1, body.lastIndexOf(')'))
  const arr = JSON.parse(json)
  if (!Array.isArray(arr) || !arr.length) throw new Error('sina 空 bars')
  return arr.map((b) => ({
    date: String(b?.d ?? ''),
    o: Number(b?.o), h: Number(b?.h), l: Number(b?.l), c: Number(b?.c), v: Number(b?.v),
  })).filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
}

async function fetchEastMoneyDaily(secid) {
  const url =
    `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&klt=101&fqt=0` +
    `&beg=19900101&end=20991231&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58` +
    `&ut=fa5fd1943c7b386f172d6893dbfba10b`
  const data = (await (await fetchWithRetry(url, { timeoutMs: 25_000 })).json())?.data
  const klines = data?.klines
  if (!Array.isArray(klines) || !klines.length) throw new Error('eastmoney 空 klines')
  // 字段顺序：f51=date f52=open f53=close f54=high f55=low f56=volume（close 在 high 之前！）
  return klines.map((k) => {
    const [date, o, c, h, l, v] = String(k).split(',')
    return { date, o: Number(o), h: Number(h), l: Number(l), c: Number(c), v: Number(v) }
  }).filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && [b.o, b.h, b.l, b.c].every(Number.isFinite))
}

// ── 解析 USGS → ref 分组 payload ──────────────────────────────────────────────
function parseUsgs(csvText) {
  const [header, ...rows] = parseCsv(csvText)
  const col = (name) => header.indexOf(name)
  const cChapter = col('MCS chapter'); const cStat = col('Statistics'); const cDetail = col('Statistics_detail')
  const cUnit = col('Unit'); const cYear = col('Year'); const cValue = col('Value')
  const cNotes = col('Notes'); const cCritical = col('Is critical mineral 2025')
  if ([cChapter, cStat, cYear, cValue].some((i) => i < 0)) throw new Error('USGS CSV 表头不符预期')
  const byRef = new Map()
  const num = (s) => {
    const t = String(s ?? '').trim()
    if (!t || t === 'NA' || t === '—' || t === '-' || t === 'W') return null
    const n = Number(t.replace(/,/g, ''))
    return Number.isFinite(n) ? n : null
  }
  const chapters = new Set()
  for (const r of rows) {
    const chapter = String(r[cChapter] ?? '').trim()
    const refs = USGS_MAP[chapter]
    if (!refs) continue
    chapters.add(chapter)
    const record = {
      chapter,
      year: String(r[cYear] ?? '').trim(),
      statistics: String(r[cStat] ?? '').trim(),
      detail: String(r[cDetail] ?? '').trim(),
      unit: String(r[cUnit] ?? '').trim(),
      value: num(r[cValue]),
      valueRaw: String(r[cValue] ?? '').trim(),
      ...(String(r[cNotes] ?? '').trim() ? { notes: String(r[cNotes]).trim() } : {}),
    }
    for (const ref of refs) {
      if (!byRef.has(ref)) byRef.set(ref, [])
      byRef.get(ref).push(record)
    }
  }
  // critical 标记：取该章 Production 行（无则首行）的标记为章级口径
  const criticalByChapter = new Map()
  for (const chapter of chapters) {
    const row = rows.find((r) => String(r[cChapter] ?? '').trim() === chapter && String(r[cStat] ?? '').trim() === 'Production')
      ?? rows.find((r) => String(r[cChapter] ?? '').trim() === chapter)
    criticalByChapter.set(chapter, String(row?.[cCritical] ?? '').trim() === 'Yes')
  }
  return { byRef, criticalByChapter }
}

// ── DB ─────────────────────────────────────────────────────────────────────────
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
// DDL 与 access.mjs ensureSchemaExtras v13 一致（生产磁盘 access.mjs 可能滞后，脚本自确保）
db.exec(`CREATE TABLE IF NOT EXISTS commodity_market (
  symbol     TEXT NOT NULL,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (symbol, kind)
)`)
const writeRow = db.prepare(`INSERT INTO commodity_market (symbol, kind, payload, fetched_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(symbol, kind) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
const readRow = db.prepare(`SELECT payload, fetched_at FROM commodity_market WHERE symbol = ? AND kind = ?`)

// map 可以是 {ref: ...} 对象或 ref 数组
const pickedRefs = (map) => {
  const refs = Array.isArray(map) ? map : Object.keys(map)
  return refs.filter((ref) => !COMMODITY_FILTER.length || COMMODITY_FILTER.includes(ref))
}
const isFresh = (symbol, kind) => {
  if (force) return false
  const row = readRow.get(symbol, kind)
  return !!row && Date.now() - Number(row.fetched_at) < FRESH_MS
}

// ── 各源导入 ───────────────────────────────────────────────────────────────────
async function importPink() {
  const { url, buf } = await fetchPinkSheetXlsx()
  const { updated, series } = parsePinkSheet(buf)
  const byName = new Map(series.map((s) => [s.name, s]))
  let rows = 0
  const results = []
  for (const ref of pickedRefs(PINK_SHEET_MAP)) {
    if (isFresh(ref, 'history-monthly')) {
      results.push({ ref, status: 'skip-fresh' })
      continue
    }
    const matched = []
    for (const want of PINK_SHEET_MAP[ref]) {
      const s = byName.get(want.name)
      if (!s) { console.log(`[pink] ${ref} ${COMMODITY_NAMES[ref]}：表头无「${want.name}」，跳过该系列`); continue }
      const bars = s.dates.map((date, i) => ({ date, value: s.values[i] }))
      matched.push({ name: s.name, unit: s.unit, ...(want.note ? { note: want.note } : {}), bars })
    }
    if (!matched.length) {
      results.push({ ref, status: 'unmapped' })
      continue
    }
    if (yes) writeRow.run(ref, 'history-monthly', JSON.stringify({ source: 'worldbank', meta: { url, updated }, series: matched }), Date.now())
    results.push({ ref, status: yes ? 'written' : 'dry', series: matched })
    rows += matched.length
  }
  return { updated, rows, results }
}

async function importUsgs() {
  const csvText = await fetchUsgsCsv()
  const { byRef, criticalByChapter } = parseUsgs(csvText)
  let rows = 0
  const results = []
  for (const ref of pickedRefs([...new Set(Object.values(USGS_MAP).flat())])) {
    if (isFresh(ref, 'history-annual')) {
      results.push({ ref, status: 'skip-fresh' })
      continue
    }
    const records = byRef.get(ref) ?? []
    if (!records.length) {
      results.push({ ref, status: 'unmapped' })
      continue
    }
    const chapters = [...new Set(records.map((r) => r.chapter))]
    const commodity = chapters.length === 1 ? chapters[0] : `${chapters[0]} (+${chapters.length - 1} 子章)`
    const critical = chapters.map((ch) => criticalByChapter.get(ch) ?? false).some(Boolean)
    if (yes) {
      writeRow.run(ref, 'history-annual', JSON.stringify({
        source: 'usgs', commodity, critical2025: critical, rows: records,
      }), Date.now())
    }
    results.push({ ref, status: yes ? 'written' : 'dry', recordCount: records.length, critical })
    rows += records.length
  }
  return { rows, results }
}

async function importSina() {
  let rows = 0
  const results = []
  for (const ref of pickedRefs(SINA_MAP)) {
    const { sina, eastSecid } = SINA_MAP[ref]
    if (isFresh(ref, 'history-daily')) {
      results.push({ ref, status: 'skip-fresh' })
      continue
    }
    let bars = null
    let source = null
    try {
      bars = await fetchSinaDaily(sina)
      source = 'sina'
    } catch (err) {
      console.log(`[sina] ${ref} ${COMMODITY_NAMES[ref]} ${sina} 失败（${err.message.slice(0, 80)}），兜底东财`)
      try {
        bars = await fetchEastMoneyDaily(eastSecid)
        source = 'eastmoney'
      } catch (err2) {
        console.log(`[sina] ${ref} ${COMMODITY_NAMES[ref]} 东财兜底也失败（${err2.message.slice(0, 80)}），跳过（幂等下次重跑）`)
      }
    }
    if (!bars?.length) {
      results.push({ ref, status: 'failed' })
      continue
    }
    if (yes) writeRow.run(ref, 'history-daily', JSON.stringify({ source, futuresSymbol: sina, bars }), Date.now())
    results.push({ ref, status: yes ? 'written' : 'dry', source, barCount: bars.length })
    rows += bars.length
  }
  return { rows, results }
}

// ── 验证：抽样 + 与站内实时 quote 对照 ──────────────────────────────────────────
function verifyDb() {
  const kinds = ['history-monthly', 'history-annual', 'history-daily']
  for (const kind of kinds) {
    const total = db.prepare(`SELECT COUNT(*) AS n FROM commodity_market WHERE kind = ?`).get(kind).n
    console.log(`\ncommodity_market kind='${kind}' 共 ${total} 行`)
    const sample = db.prepare(`SELECT symbol FROM commodity_market WHERE kind = ? ORDER BY symbol LIMIT 3`).all(kind)
    for (const { symbol } of sample) {
      const row = readRow.get(symbol, kind)
      let p = null
      try { p = JSON.parse(row.payload) } catch { console.log(`  ${symbol}: payload 损坏`); continue }
      if (kind === 'history-monthly') {
        for (const s of p.series ?? []) {
          const bars = s.bars ?? []
          console.log(`  ${symbol} ${p.series.length > 1 ? `· ${s.name}` : ''}（${s.unit}）bars=${bars.length} ${bars[0]?.date} → ${bars[bars.length - 1]?.date} 末值=${bars[bars.length - 1]?.value}`)
        }
      } else if (kind === 'history-annual') {
        const rowsArr = p.rows ?? []
        const years = [...new Set(rowsArr.map((r) => r.year))]
        console.log(`  ${symbol} ${p.commodity}（critical=${p.critical2025}）rows=${rowsArr.length} years=${years.join(',')}`)
      } else {
        const bars = p.bars ?? []
        console.log(`  ${symbol} ${p.source}/${p.futuresSymbol} bars=${bars.length} ${bars[0]?.date} → ${bars[bars.length - 1]?.date} 末收=${bars[bars.length - 1]?.c}`)
      }
    }
  }
  // 对照：history-daily 末日收盘 vs 站内 nf_ 实时 quote（同品种数量级一致）
  console.log('\n对照：新浪/东财日线末日收盘 vs 站内 nf_ 实时 quote')
  for (const [ref, { sina }] of Object.entries(SINA_MAP)) {
    const hist = readRow.get(ref, 'history-daily')
    const quote = readRow.get(`nf_${sina}`, 'quote')
    if (!hist || !quote) { console.log(`  ${ref}: 缺历史或 quote，跳过`); continue }
    let h = null, q = null
    try { h = JSON.parse(hist.payload)?.bars?.at(-1)?.c } catch { /* ignore */ }
    try { q = JSON.parse(quote.payload)?.price } catch { /* ignore */ }
    if (h == null || q == null) { console.log(`  ${ref}: 解析失败`); continue }
    const ratio = q / h
    console.log(`  ${ref} ${COMMODITY_NAMES[ref]}: 日线末日收 ${h} vs 实时 ${q}（比值 ${ratio.toFixed(3)}）${Math.abs(ratio - 1) < 0.1 ? '✓' : '⚠ 偏差 >10%'}`)
  }
}

// ── 主流程 ─────────────────────────────────────────────────────────────────────
console.log(`商品长历史导入${yes ? '' : '（dry-run，加 --yes 执行）'} · 源=${SOURCE} · 品种=${COMMODITY_FILTER.length ? COMMODITY_FILTER.join(',') : '全部 26 个'}${force ? ' · --force' : ''}`)

if (verify) {
  verifyDb()
  db.close()
  process.exit(0)
}

const report = {}
if (SOURCE === 'all' || SOURCE === 'pink') report.pink = await importPink()
if (SOURCE === 'all' || SOURCE === 'usgs') report.usgs = await importUsgs()
if (SOURCE === 'all' || SOURCE === 'sina') report.sina = await importSina()

// ── 汇总报告 ───────────────────────────────────────────────────────────────────
const printResults = (title, results, fmt) => {
  console.log(`\n── ${title} ──`)
  let written = 0, skipped = 0
  for (const r of results) {
    const name = COMMODITY_NAMES[r.ref] ?? r.ref
    if (r.status === 'written') { written++; console.log(`  ✓ ${r.ref} ${name} — ${fmt(r)}`) }
    else if (r.status === 'dry') console.log(`  → ${r.ref} ${name} — ${fmt(r)}（dry-run 未写）`)
    else if (r.status === 'skip-fresh') { skipped++; console.log(`  - ${r.ref} ${name} — 24h 内已导入，跳过（--force 强制）`) }
    else console.log(`  ✗ ${r.ref} ${name} — ${r.status}`)
  }
  console.log(`  已写 ${written} · 跳过(新鲜) ${skipped} · 未覆盖/失败 ${results.length - written - skipped}`)
}
if (report.pink) {
  printResults('Pink Sheet 月度（World Bank，更新于 ' + (report.pink.updated ?? '?') + '）', report.pink.results, (r) => r.series.map((s) => `${s.name}（${s.unit}）${s.bars.length} 根 ${s.bars[0]?.date}→${s.bars[s.bars.length - 1]?.date}`).join('；'))
}
if (report.usgs) {
  printResults(`USGS MCS${USGS_YEAR} 年报`, report.usgs.results, (r) => `${r.recordCount} 行（critical=${r.critical}）`)
}
if (report.sina) {
  printResults('新浪期货日线（兜底东财）', report.sina.results, (r) => `${r.source}/${r.barCount} 根`)
}
// 未覆盖品种清单（skip-fresh 视为已覆盖：24h 内已导入过）
const covered = new Set()
const coveredStatus = new Set(['written', 'dry', 'skip-fresh'])
if (report.pink) for (const r of report.pink.results) if (coveredStatus.has(r.status)) covered.add(r.ref)
if (report.usgs) for (const r of report.usgs.results) if (coveredStatus.has(r.status)) covered.add(r.ref)
if (report.sina) for (const r of report.sina.results) if (coveredStatus.has(r.status)) covered.add(r.ref)
const allRefs = COMMODITY_FILTER.length ? COMMODITY_FILTER : Object.keys(COMMODITY_NAMES)
const uncovered = allRefs.filter((ref) => !covered.has(ref))
console.log(`\n${allRefs.length} 个品种中 ${covered.size} 个有长历史（本次导入范围），未覆盖 ${uncovered.length} 个：${uncovered.map((r) => `${r} ${COMMODITY_NAMES[r]}`).join('、') || '无'}`)
if (!yes) console.log('\ndry-run 未写库。用 --yes 执行（--source / --commodities / --force 可调）。')

db.close()
