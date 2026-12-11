// HKEX 官方「Board Lot（每手股数）」数据落地（虚拟盘四件套之一）。
// 数据源：https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx
//   —— 免费、免鉴权、每日更新（官方 securities lists；板内注释：每日 15:00 前后更新）。
// 零依赖解析：xlsx = ZIP 容器（本地文件头 PK\x03\x04 + zlib.deflate 流）→ 无需 xlsx npm 包：
//   zlib.inflateRawSync 解 xl/worksheets/*.xml + xl/sharedStrings.xml → 正则/字符串切分提行。
// 产出：server/hkex-boardlot.json { fetchedAt, lots: { '00988': 50, ... } }（gitignore 数据文件；
// 无表行不落文件——查表未命中 → 调用方 skip data-gap（定，不再回落 1000 猜手数；
//   见 portfolio.mjs lotConfigOf 的 { unknown: true } 早退）。
// 刷新策略（推荐，详见 portfolio.mjs/汇报）：主路径 = 每日 cron 低峰重拉（随 runServerCron，
//   cache 龄 > 24h 才触发，失败静默保留旧文件 + alerting 弱告警）；兜底 = 首次读取时 fire-and-forget
//   refreshHkexBoardLots()（本模块单飞锁防并发重复拉）。重放（F3）确定性：重放只读文件，不触碰网络。
import { inflateRawSync } from 'node:zlib'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE_PATH = join(HERE, 'hkex-boardlot.json')
const LIST_URL = 'https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx'
const MAX_AGE_MS = 24 * 3600 * 1000

// ── 低级 ZIP 读取（仅需 xlsx 内的 XML 成员；本地文件头序，无需中央目录）──
function zipEntries(buf) {
  const entries = new Map()
  let off = 0
  while (off + 30 <= buf.length) {
    if (buf.toString('latin1', off, off + 4) !== 'PK') break
    const get16 = (o) => buf.readUInt16LE(o)
    const get32 = (o) => buf.readUInt32LE(o)
    const method = get16(off + 8)
    const compSize = get32(off + 18)
    const nameLen = get16(off + 26)
    const extraLen = get16(off + 28)
    const name = buf.toString('utf8', off + 30, off + 30 + nameLen)
    const start = off + 30 + nameLen + extraLen
    const chunk = buf.subarray(start, start + compSize)
    entries.set(name, method === 0 ? chunk : inflateRawSync(chunk))
    off = start + compSize
    if (!buf.toString('latin1', off, off + 4).startsWith('PK')) break
  }
  return entries
}

// ── 共享字符串 / 单元格 XML 抽值（零依赖；大文件用切分而非巨型正则回溯）──
function parseSharedStrings(xml) {
  const out = []
  for (const si of xml.split('</si>')) {
    const t = si.split(/<t[^>]*>/)
    if (t.length < 2) continue
    const parts = t.slice(1).map((x) => x.split('</t>')[0])
    if (parts.length) out.push(parts.join(''))
  }
  return out
}

/** 工作表行抽取：rows = [{cells: [{col, value, shared}], }]；cell：shared=true → value 为共享串索引 */
function parseSheet(xml) {
  const rows = []
  // 行切分（<row>…</row>），cell 再切（<c …>…</c>　含 is 内联串）
  for (const rowXml of xml.split('<row')) {
    const cells = []
    for (const cXml of rowXml.split('<c ')) {
      const attr = cXml.slice(0, cXml.indexOf('>'))
      const m = /r="([A-Z]+)\d+"/.exec(attr)
      const col = m ? m[1] : null
      if (!col) continue
      const colIdx = [...col].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1
      const isShared = /t="s"/.test(attr)
      let val = null
      const v = /<v>([^<]*)<\/v>/.exec(cXml)
      if (v) val = v[1]
      else {
        const is = /<is><t[^>]*>([^<]*)<\/t>/.exec(cXml)
        if (is) val = is[1]
      }
      if (val != null) cells.push({ colIdx, value: val, shared: isShared })
    }
    if (cells.length) rows.push(cells)
  }
  return rows
}

/** 解析 xlsx → Map(code5 → lot)（lot 列非数字/‘N/A’/‘—’ → 不落表，调用方 skip data-gap）。 */
export function parseBoardLotsBuffer(buf) {
  const entries = zipEntries(buf)
  // HKEX 官方文件为 x: 命名空间前缀（<x:worksheet>）；统一剥前缀降为一普通标签流
  const ns = (s) => s.replaceAll('<x:', '<').replaceAll('</x:', '</')
  const ssXml = ns(entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '')
  const ss = ssXml ? parseSharedStrings(ssXml) : []
  const sheets = [...entries.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()
  const lots = new Map()
  let header = null // { codeCol, lotCol }（首个含 Stock Code + Board Lot 头行的工作表即数据表）
  for (const sheet of sheets) {
    const xml = ns(entries.get(sheet).toString('utf8'))
    const rows = parseSheet(xml)
    for (const row of rows) {
      const cells = row.sort((a, b) => a.colIdx - b.colIdx)
      if (!header) {
        const toStr = (c) => (c && c.shared ? ss[Number(c.value)] : String(c.value ?? '')).trim()
        const codeCol = cells.findIndex((c) => /^stock code$/i.test(toStr(c)))
        const lotCol = cells.findIndex((c) => /^board lot$/i.test(toStr(c)))
        if (codeCol >= 0 && lotCol >= 0 && lotCol !== codeCol) header = { codeCol, lotCol }
        continue
      }
      const codeCell = cells[header.codeCol]
      const lotCell = cells[header.lotCol]
      if (!codeCell) continue
      const code = String(codeCell.shared ? ss[Number(codeCell.value)] : codeCell.value ?? '').trim()
      if (!/^\d{1,5}$/.test(code)) continue
      const lotVal = lotCell ? String(lotCell.value ?? '').trim() : ''
      const n = Number(lotVal.replaceAll(',', '').trim()) // 官方表千分逗号（'1,000'）→ 1000
      if (Number.isInteger(n) && n > 0) lots.set(code.padStart(5, '0'), n)
    }
    if (header) break // 主列表表（通常 sheet1）命中即止；其余 sheet 是 ETF/其他类别
  }
  return lots
}

export async function fetchHkexBoardLots() {
  const res = await fetch(LIST_URL, {
    headers: { 'User-Agent': 'BlueLine/1.0 (portfolio board-lot refresh; contact: ops@example.com)', Accept: '*/*' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) throw new Error(`hkex list http ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const lots = parseBoardLotsBuffer(buf)
  if (!lots.size) throw new Error('hkex list parse: 0 lots')
  return lots
}

// ── 缓存文件（重放真源：端口只读文件，绝不网络）──
let mem = null // { at, lots }（模块级；单进程写/读一致）
export function loadHkexBoardLots() {
  if (mem) return mem.lots
  try {
    if (existsSync(CACHE_PATH)) {
      const d = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
      mem = { at: String(d.fetchedAt ?? ''), lots: new Map(Object.entries(d.lots ?? {})) }
      return mem.lots
    }
  } catch { /* 文件损坏/缺失 → 空表（调用方 skip data-gap + 触发重拉） */ }
  mem = { at: '', lots: new Map() }
  return mem.lots
}

export function hkexBoardLotCacheAgeMs() {
  loadHkexBoardLots()
  return mem.at ? Date.now() - Date.parse(mem.at) : Infinity
}

// 单飞锁：多触发（首读/cron）并发只发一次网络
let inflight = null
export function refreshHkexBoardLots() {
  if (inflight) return inflight
  inflight = (async () => {
    const lots = await fetchHkexBoardLots()
    const out = { fetchedAt: new Date().toISOString(), lots: Object.fromEntries(lots) }
    writeFileSync(CACHE_PATH, JSON.stringify(out))
    mem = { at: out.fetchedAt, lots }
    console.log(`[hkex-lots] board lots refreshed: ${lots.size} tickers → ${CACHE_PATH}`)
    return lots
  })().finally(() => { inflight = null })
  return inflight
}

/** 查询：code5（如 '00988'）→ lot | null（表无 → 调用方 skip data-gap，不猜）。 */
export function hkexBoardLotOf(code5) {
  const lots = loadHkexBoardLots()
  return lots.get(String(code5).padStart(5, '0')) ?? null
}
