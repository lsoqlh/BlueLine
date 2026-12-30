#!/usr/bin/env node
// 要素引擎第二版模板组：银行——FDIC Call Report 公开批量要素回填（免注册免 key 主源）。
// 主通道为 FDIC Call Report 公开批量（与 FFIEC UBPR 同源）；维护侧无法完成 FFIEC PWS
// 注册，故改走公开批量。
// 零 LLM：全部为 FDIC 出版比值（RAT*.CSV）与监管原始值，纯函数映射，无任何抽取/计算调用。
//
// ── 数据源实测矩阵（本机逐通道 curl 实测，均带 UA）────────────
// A  banks.data.fdic.gov/api/financials（JSON API）          200 可达、无 key 可取数据；
//    ⚠ UI 横幅「Beginning September 8th, an API key will be required to access the FDIC's
// BankFind Suite API. Register for an API key at Data.gov」——起公告进 key 门槛
//    本脚本 --api 分支仅在 keyless 宽限期可用（备案用），不作主通道。
// B  RIS 公开批量（主通道，本脚本默认路径）：
//    https://www.fdic.gov/foia/ris/risdata/csv/ris2403-ris2606-csv.zip
// 200 可达/186.7MB/Last-Modified；无注册无 key（fdic.gov FOIA 阅读室）。
//    含 10 个季度目录（ris2403…ris2606），每季 5 个 CSV：
//      RAT*.CSV（FDIC 出版比值本：NIMY=净息差%、RBCRWAJ=总风险加权资本/RWA%、
//        RBC1RWAJ=Tier1%、RBCT1CER、NPERFV=非应计+逾期90d+OREO÷总资产%、DEPY1=存款同比%、
//        LNLSDEPR=净贷款÷存款%）——五要素全部为出版值，零站点计算；
//      FTS*.CSV（RCON/RIAD 原始值：DEP/LNLSNET/ASSET，未用——出版比值已够）；
//    CDI/MERG/STRU 未用。
//    字段语义（FDIC QSOM/RIS 定义）：NPERFV = noncurrent assets plus ORE to assets（分母=
//    总资产——与 UBPR「非应计+90d ÷ 贷款总额」不同分母；Springer Table 2 引 FDIC 定义）。
// C  cdr.ffiec.gov/public/PWS/DownloadBulkData.aspx → PWS 登录会话（未注册不可下）；
//    www.ffiec.gov/ubprdata → 403 F5 WAF；
// D  fdic.gov/system/files/all_YYYY_MM.zip → 404（旧直链已死）；data.gov 镜像
//    api.data.gov/fdic/banks-d → 404（需 key/路径已变）。
// 判定（任务决策树）：B 无注册免费成立 → 以 B 为主；A 有 key 门槛（今日起公告）→ 仅备分支。
//
// 主体匹配（CERT 是 FDIC 保险银行唯一编号，实测核对 NAME 全称一致）
//   JPM → CERT 628  JPMORGAN CHASE BANK, NATIONAL ASSOCIATION（~$4.09T 资产）
//   BAC → CERT 3510 BANK OF AMERICA, NATIONAL ASSOCIATION
//   WFC → CERT 3511 WELLS FARGO BANK, NATIONAL ASSOCIATION（库内暂无实体）
//   C   → CERT 7213 CITIBANK, NATIONAL ASSOCIATION
// 周期：默认取 zip 内最新季度（现 20260630 即 2026Q2；与 2025Q2 无耦合——存款同比用
//   DEPY1 出版值，不需上年行）；--period=YYYYMMDD 可指定。
// 口实对照（抓 jpm-20260630.htm 逐字核对；用于可信度标注，不进 payload）
// JPM 10-Q -26 季度：「net yield on these assets,on an FTE basis,was 2.40%」
//     avg interest-earning assets ~$4.3T（集团合并口径）；银行子行资本（Standardized，footnote d）：
//     CET1 14.2% / Tier1 15.1% / 总资本 17.0%（Advanced CET1 11.5%）。
//   对照：FDIC NIMY 2.88%（银行子行+UBPR 口径：NII 年化÷平均生息资产，含应计调整，非 FTE）——
//     与 10-Q 2.40% 差异主因=主体层级（集团 vs 银行子行）+FTE/应计口径，如实标注不可直接比较；
//   FDIC RBC1RWAJ 15.03% ≈ 10-Q Tier1 15.1%（0.07pp），RBCRWAJ 16.21% vs 10-Q 总资本 17.0%
//     （0.79pp，FDIC 报表口径与 Standardized 表格之 RWA 差异——RWA 见 10-Q 表 2,132,428 vs
//     FDIC TFRA 2,048,836 千美元，差 3.9%）。
// 缺失/陈旧：某期 RAT 无该票行或缺列 → 该票 fail + note（如实，不编造）；某字段空 → missing。
// 幂等：确定性映射（同输入同输出）；写库 industry.bankFactors 整字段覆盖（读现有行合并失败不写）。
// 缓存：zip 缓存在 server/.ris-cache/（--refresh-zip 强制重下；--from-zip=path 离线复用）。
// 运维注意：RIS 段档案按年度持续更新（ris2403-ris2606 = 2024Q1–2026Q2），FDIC 出新段时会以
// 新文件名替换（如 risXXXX-risYYYY-csv.zip）→ 每季观察 Last-Modified/文件清单，段切换时更新
// RIS_ZIP_URL 与 CACHE_META（表头含最新实测值与快速自查命令）。
//
// 用法：
//   node scripts/build-company-factors-banks-fdic.mjs                       # dry-run（计划+缓存状态，不下载不写库）
//   node scripts/build-company-factors-banks-fdic.mjs --demo               # 纯函数口径验算（合成样例）
//   node scripts/build-company-factors-banks-fdic.mjs --yes                # 同步+写库（白名单 ∩ 库内实体；untracked 跳过）
//   node scripts/build-company-factors-banks-fdic.mjs --yes --tickers=JPM,BAC --include-untracked
//   node scripts/build-company-factors-banks-fdic.mjs --from-zip=/tmp/ris2403-ris2606-csv.zip --yes
//   node scripts/build-company-factors-banks-fdic.mjs --api --yes          # API 分支（keyless 宽限期）
//   node scripts/build-company-factors-banks-fdic.mjs --verify             # 打印已落库票要素
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { T05_US_BANKS, mapFdicDataToFactors } from '../server/modules/process/industry-templates.mjs'

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
const yes = process.argv.includes('--yes')
const verify = process.argv.includes('--verify')
const demo = process.argv.includes('--demo')
const useApi = process.argv.includes('--api')
const refreshZip = process.argv.includes('--refresh-zip')
const includeUntracked = process.argv.includes('--include-untracked')
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const ONLY_TICKERS = tickersArg ? new Set(tickersArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean)) : null
const maxCallsArg = process.argv.find((a) => a.startsWith('--max-calls='))
const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : 8
const periodArg = process.argv.find((a) => a.startsWith('--period='))
const PERIOD = periodArg ? periodArg.split('=')[1] : null // 'YYYYMMDD'
const fromZipArg = process.argv.find((a) => a.startsWith('--from-zip='))
const FROM_ZIP = fromZipArg ? fromZipArg.split('=')[1] : null

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const RIS_ZIP_URL = 'https://www.fdic.gov/foia/ris/risdata/csv/ris2403-ris2606-csv.zip'
const FILE_DIR = dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = join(FILE_DIR, '..', 'server', '.ris-cache')
const CACHE_ZIP = join(CACHE_DIR, 'ris2403-ris2606-csv.zip')
const CACHE_META = join(CACHE_DIR, 'fdic-ris-meta.json')
// 出版比值列（RAT*.CSV 表头必须存在，缺列 = 结构变更 → fail 不猜；身份列仅 CERT——RAT 无 NAME）
const RAT_COLS = ['CERT', 'NIMY', 'RBCRWAJ', 'RBC1RWAJ', 'NPERFV', 'DEPY1', 'LNLSDEPR']
// 白名单 → FDIC CERT（实测核对 NAME 全称一致；bankName 对齐 T05_US_BANKS）
const T05_CERT = {
  JPM: { cert: '628', name: 'JPMORGAN CHASE BANK NA' },
  BAC: { cert: '3510', name: 'BANK OF AMERICA NA' },
  WFC: { cert: '3511', name: 'WELLS FARGO BANK NA' },
  C: { cert: '7213', name: 'CITIBANK NATIONAL ASSN' },
}
// 文档对照常量（抓 jpm-20260630.htm 逐字核对，仅打印对照行，不进 payload）
const DOC_COMPARE_JPM = '10-Q(Q2-26)：FTE net yield 2.40%（集团合并 avg EEA $4.3T）；银行子行 Standardized CET1 14.2%/Tier1 15.1%/总资本 17.0%（Advanced CET1 11.5%）'

// ── 最小 zip 读取（零依赖：EOCD → central dir → inflateRaw；本文件无 zip64/加密）─────────
function readZipEntry(buf, entryName) {
  const sig = buf.readUInt32LE.bind(buf)
  let eocd = -1
  const from = Math.max(0, buf.length - 22 - 65536)
  for (let i = buf.length - 22; i >= from; i--) {
    if (sig(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('zip EOCD not found')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    if (sig(off) !== 0x02014b50) throw new Error('zip central directory entry corrupt')
    const method = buf.readUInt16LE(off + 10)
    const csize = buf.readUInt32LE(off + 20)
    const nlen = buf.readUInt16LE(off + 28)
    const elen = buf.readUInt16LE(off + 30)
    const clen = buf.readUInt16LE(off + 32)
    const fname = buf.toString('utf8', off + 46, off + 46 + nlen)
    const lho = buf.readUInt32LE(off + 42)
    if (fname === entryName) {
      const lname = buf.readUInt16LE(lho + 26)
      const lextra = buf.readUInt16LE(lho + 28)
      const dataStart = lho + 30 + lname + lextra
      const data = buf.subarray(dataStart, dataStart + csize)
      if (method === 8) return inflateRawSync(data)
      if (method === 0) return Buffer.from(data)
      throw new Error(`zip method ${method} unsupported`)
    }
    off += 46 + nlen + elen + clen
  }
  return null
}

// ── CSV 引号感知行切分（RAT/FTS 含逗号字段名；indexOf 快路径，RAT~27MB 解析 <1s）─────────
function parseCsvLine(line) {
  const out = []
  const n = line.length
  let i = 0
  while (i < n) {
    if (line[i] === '"') {
      let j = i + 1
      let field = ''
      for (;;) {
        if (j >= n) { field += line.slice(i + 1); break }
        if (line[j] === '"') {
          if (line[j + 1] === '"') { field += '"'; j += 2 } else { j++; break }
        } else j++
      }
      out.push(field)
      if (line[j] === ',') { i = j + 1; continue }
      break
    } else {
      const k = line.indexOf(',', i)
      if (k < 0) { out.push(line.slice(i)); break }
      out.push(line.slice(i, k))
      i = k + 1
    }
  }
  return out
}

/*** RAT 文本 → { idx,rows:Map(cert→行数组) }（整文件只解析一次；缺列抛结构变更）。 */
function indexRat(text) {
  const lines = text.split('\n')
  const header = parseCsvLine(lines[0] ?? '')
  const idx = {}
  for (const c of RAT_COLS) idx[c] = header.indexOf(c)
  const missing = RAT_COLS.filter((c) => idx[c] == null)
  if (missing.length) throw new Error(`RAT 表头缺列（${missing.join(',')}）——FDIC 结构变更`)
  const rows = new Map()
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue
    const row = parseCsvLine(lines[i])
    const cert = row[idx['CERT']]
    if (cert) rows.set(cert, row)
  }
  return { idx, rows }
}
// ── 同步命令（--yes 时执行）：HEAD 缓存检查 → 下载 → 解析 → 映射 → 写库）────────────
async function ensureZip(calls) {
  if (FROM_ZIP) return { path: FROM_ZIP, cached: false, note: '--from-zip 离线复用' }
  const meta = existsSync(CACHE_META) ? JSON.parse(readFileSync(CACHE_META, 'utf8')) : null
  if (calls.count >= MAX_CALLS) throw new Error(`达 --max-calls=${MAX_CALLS}，剩余网络操作跳过`)
  calls.count++
  const head = await fetch(RIS_ZIP_URL, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) })
  if (!head.ok) throw new Error(`RIS zip HEAD HTTP ${head.status}`)
  const lm = head.headers.get('last-modified') ?? ''
  if (!refreshZip && meta && meta.lastModified === lm && existsSync(CACHE_ZIP)) {
    return { path: CACHE_ZIP, cached: true, note: `缓存命中（Last-Modified ${lm}）` }
  }
  if (calls.count >= MAX_CALLS) throw new Error(`达 --max-calls=${MAX_CALLS}，未下载（需 2 次网络操作：HEAD+GET）`)
  calls.count++
  mkdirSync(CACHE_DIR, { recursive: true })
  const tmp = CACHE_ZIP + '.part'
  const res = await fetch(RIS_ZIP_URL, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(600_000) })
  if (!res.ok || !res.body) throw new Error(`RIS zip GET HTTP ${res.status}`)
  const out = createWriteStream(tmp)
  await pipeline(Readable.fromWeb(res.body), out)
  renameSync(tmp, CACHE_ZIP)
  writeFileSync(CACHE_META, JSON.stringify({ url: RIS_ZIP_URL, lastModified: lm, file: CACHE_ZIP, savedAt: new Date().toISOString() }, null, 2))
  return { path: CACHE_ZIP, cached: false, note: `已下载（${statSync(CACHE_ZIP).size / 1e6 | 0}MB，Last-Modified ${lm}）` }
}

/** 枚举 zip 内的 quarter 目录（risYYMM），升序返回。 */
function listZipDirs(buf) {
  const dirs = new Set()
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('zip EOCD not found')
  let off = buf.readUInt32LE(eocd + 16)
  const count = buf.readUInt16LE(eocd + 10)
  for (let n = 0; n < count; n++) {
    const nlen = buf.readUInt16LE(off + 28)
    const elen = buf.readUInt16LE(off + 30)
    const clen = buf.readUInt16LE(off + 32)
    const fname = buf.toString('utf8', off + 46, off + 46 + nlen)
    const m = fname.match(/^ris(\d{4})\//)
    if (m) dirs.add(m[1])
    off += 46 + nlen + elen + clen
  }
  return [...dirs].sort()
}

/** 从 zip 取 RAT{quarter}.CSV 文本；quarter 缺省时自动选最新目录（接受 '20260630' 或 '2606' 两种入参）。 */
function loadRatZip(zipPath, quarter) {
  const buf = readFileSync(zipPath)
  const dirs = listZipDirs(buf)
  const q0 = quarter?.match(/^(\d{4})(\d{2})(\d{2})$/) ? quarter.slice(2, 6) : quarter
  const q = q0 ?? dirs.at(-1)
  if (!q) throw new Error('zip 内无季度目录')
  if (!dirs.includes(q)) throw new Error(`目标期不在 zip（可用季度：${dirs.join(',')}）`)
  const entry = `ris${q}/RAT${q}.CSV`
  const text = readZipEntry(buf, entry)
  if (!text) throw new Error(`zip 内无 ${entry}`)
  return { text: text.toString('utf8'), dirs, quarter: q }
}

/** RAT 索引 → 该 CERT 的单期 record（缺行 = fail 返回原因）。 */
function recordFromRatIndex(index, cert, name) {
  const row = index.rows.get(cert)
  if (!row) return { record: null, cause: `RAT 无 CERT ${cert} 行` }
  const get = (c) => {
    const v = row[index.idx[c]]
    return v == null || v === '' ? null : Number(v)
  }
  return {
    record: {
      quarter: null, // 由 call 侧填（zip dir 提供）
      bankName: name,
      netInterestMarginPct: get('NIMY'),
      nonperformingPct: get('NPERFV'),
      totalRiskBasedCapitalPct: get('RBCRWAJ'),
      tier1RiskBasedCapitalPct: get('RBC1RWAJ'),
      depositGrowthYoyPct: get('DEPY1'),
      loansToDepositPct: get('LNLSDEPR'),
    },
    cause: null,
  }
}

// ── API 分支（keyless 宽限期备用；A 通道字段差异：无 DEPY1，存款同比由出版 DEP 计算）──
async function recordFromApi(cert, period, calls) {
  const params = new URLSearchParams({
    filters: `CERT:${cert} AND REPDTE:${period}`,
    fields: 'CERT,NAME,REPDTE,DEP,NIMY,RBCRWAJ,IDT1RWAJR,NPERFV,LNLSDEPR',
    sort_by: 'REPDTE', sort_order: 'DESC', limit: '1', format: 'json', download: 'false',
  })
  if (calls.count >= MAX_CALLS) throw new Error(`达 --max-calls=${MAX_CALLS}`)
  calls.count++
  const res = await fetch(`https://api.fdic.gov/banks/financials?${params}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(45_000),
  })
  if (!res.ok) throw new Error(`API HTTP ${res.status}`)
  const body = await res.json()
  const rows = body?.data ?? []
  if (!rows.length) return { record: null, cause: `API 无 CERT ${cert} @${period}` }
  const x = rows[0].data
  return {
    record: {
      quarter: null,
      bankName: x.NAME ?? cert,
      netInterestMarginPct: x.NIMY ?? null,
      nonperformingPct: x.NPERFV ?? null,
      totalRiskBasedCapitalPct: x.RBCRWAJ ?? null,
      tier1RiskBasedCapitalPct: x.IDT1RWAJR ?? null,
      depositGrowthYoyPct: null, // API 分支由 DEP 计算（看板字段无 DEPY1）
      loansToDepositPct: x.LNLSDEPR ?? null,
      _apiDep: x.DEP ?? null,
    },
    cause: null,
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────────────
export async function fdicMain() {
  const db = new DatabaseSync(DB_FILE)
  db.exec('PRAGMA busy_timeout=15000;')
  const readRow = db.prepare('SELECT payload FROM company_factors WHERE ticker = ?')
  const writeRow = db.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET payload=excluded.payload, fetched_at=excluded.fetched_at`)
  const entityExists = db.prepare(`SELECT tracked FROM entities WHERE ticker = ? AND type = 'company'`)
  const jsonParse = (s, dflt) => { try { return JSON.parse(s) } catch { return dflt } }

  const mappings = ONLY_TICKERS ? T05_US_BANKS.filter((b) => ONLY_TICKERS.has(b.ticker)) : T05_US_BANKS
  console.log(`T05 银行 FDIC Call Report 回填：白名单 ${T05_US_BANKS.length} 条，本批 ${mappings.length} 条（--max-calls=${MAX_CALLS}，${useApi ? 'API 分支' : 'RIS 批量分支'}）`)

  if (demo) {
    console.log('\n── mapFdicDataToFactors 映射口径验算（合成样例，仅验证数学与缺失分支）──')
    const DEMO_RECORD = {
      quarter: '2026Q2', bankName: 'JPMorgan Chase Bank (demo)',
      netInterestMarginPct: 2.88, nonperformingPct: 0.32,
      totalRiskBasedCapitalPct: 16.21, tier1RiskBasedCapitalPct: 15.03,
      depositGrowthYoyPct: 5.66, loansToDepositPct: 54.45,
      _missing: {},
    }
    const f = mapFdicDataToFactors(DEMO_RECORD, '2026-09-08')
    console.log(JSON.stringify(f, null, 2))
    const ok = Object.values(f.ratios).filter((r) => r.status === 'ok').length
    console.log(`  五键全 ok=${ok}/5；四舍五入核对：NIM 2.88 / 资本 16.21 / 非现行 0.32 / 存款同比 5.66 / 贷存比 54.45`)
    const f2 = mapFdicDataToFactors({ ...DEMO_RECORD, netInterestMarginPct: null }, '2026-09-08')
    console.log(`  缺失分支：${f2.ratios.netInterestMargin.status}（note=${f2.ratios.netInterestMargin.note.slice(0, 50)}…）`)
    return
  }

  if (verify) {
    console.log('\n── 已落库 T05 票抽查（company_factors.industry.bankFactors）──')
    for (const m of mappings) {
      const row = readRow.get(m.ticker)
      const f = row ? jsonParse(row.payload, null)?.industry?.bankFactors : null
      console.log(`[${m.ticker}] ${f ? `${f.status} @ ${f.quarter}（${f.asOf}，source=${f.source} / ${f.sourceKind}）` : '（无 T05 要素行）'}`)
    }
    return
  }

  if (!yes) {
    console.log('\n[dry-run] 计划：')
    console.log(`  1) 通道：${useApi ? 'API（api.fdic.gov，keyless 宽限期）' : `RIS 批量 ${RIS_ZIP_URL.replace('https://www.fdic.gov', '')}`}`)
    if (!useApi) console.log(`  2) 缓存：${existsSync(CACHE_ZIP) ? `${CACHE_ZIP}（${(statSync(CACHE_ZIP).size / 1e6) | 0}MB${existsSync(CACHE_META) ? `，meta ${JSON.parse(readFileSync(CACHE_META, 'utf8')).lastModified}` : ''}）` : '无（--yes 时下载 ~187MB）'}`)
    console.log(`  3) 写库：${DB_FILE} company_factors.industry.bankFactors（整字段覆盖；untracked 跳过/--include-untracked 放开）`)
    console.log('  加 --yes 执行（同步依赖 --max-calls 网络预算；--from-zip=path 可离线）。')
    return
  }

  const stats = { ok: 0, allMissing: 0, fail: 0, skipped: 0 }
  const calls = { count: 0 }
  let zipInfo = null
  let ratCache = new Map() // quarter -> indexRat 结果（每期全表只解析一次）
  try {
    if (!useApi) zipInfo = await ensureZip(calls)
  } catch (err) {
    console.log(`sync 失败：${err.message}`)
    process.exitCode = 1
    return
  }
  // 目标期：--period 或 zip 最新季度（API 分支默认 20260630 = 当前最新已发）
  let period = PERIOD
  if (zipInfo) {
    console.log(`zip：${zipInfo.note}`)
    if (!period) {
      const latestDir = listZipDirs(readFileSync(zipInfo.path)).at(-1) // '2606'
      if (!latestDir) throw new Error('zip 内无季度目录')
      const mm = latestDir.slice(2, 4)
      period = `20${latestDir}${mm === '03' ? '31' : '30'}`
      console.log(`  目标期自动选择：${period}（zip 内最新季度 ris${latestDir}）`)
    }
  }
  period = period ?? '20260630'
  const quarterLabel = `${period.slice(0, 4)}Q${Math.ceil(Number(period.slice(4, 6)) / 3)}`

  for (const m of mappings) {
    const ent = entityExists.get(m.ticker)
    if (!ent) { stats.skipped++; console.log(`[${m.ticker}] 库内无实体（${m.bankName}），跳过`); continue }
    if (!ent.tracked && !includeUntracked) {
      stats.skipped++
      console.log(`[${m.ticker}] 实体存在但 untracked（${m.bankName}），默认跳过（--include-untracked 放开）`)
      continue
    }
    const t = T05_CERT[m.ticker]
    if (!t) { stats.fail++; console.log(`[${m.ticker}] 无 CERT 映射（${m.bankName}）`); continue }
    try {
      let res
      if (useApi) {
        res = await recordFromApi(t.cert, period, calls)
      } else {
        let ri = ratCache.get(period)
        if (ri == null) {
          ri = indexRat(loadRatZip(zipInfo.path, period).text)
          ratCache.set(period, ri)
        }
        res = recordFromRatIndex(ri, t.cert, m.bankName)
      }
      if (!res.record) { stats.fail++; console.log(`[${m.ticker}] ${m.bankName} FAIL：${res.cause}`); continue }
      const record = res.record
      record.quarter = quarterLabel
      if (useApi && record._apiDep != null) {
        // API 分支：存款同比 = 出版 DEP / 上年同期（再 1 call）——DEPY1 在 bulk 分支出版
        const prev = period.slice(0, 4) - 1 + period.slice(4)
        const rPrev = await recordFromApi(t.cert, prev, calls)
        record.depositGrowthYoyPct = rPrev.record?._apiDep && record._apiDep > 0 && rPrev.record._apiDep > 0
          ? Math.round((record._apiDep / rPrev.record._apiDep - 1) * 10000) / 100
          : null
      }
      delete record._apiDep
      const asOf = new Date().toISOString().slice(0, 10)
      const factors = mapFdicDataToFactors(record, asOf)
      const covered = Object.values(factors.ratios).filter((r) => r.status === 'ok').length
      if (covered === 0) { stats.allMissing++; console.log(`[${m.ticker}] ${factors.quarter} 五键全 missing（${m.bankName}），不写库`); continue }
      stats.ok++
      const sum = Object.values(factors.ratios).map((r) => `${r.key}=${r.status === 'ok' ? `${r.valuePct}%` : 'missing'}`).join(' / ')
      console.log(`[${m.ticker}] ${m.bankName}（FDIC Call Report）${factors.quarter} ok ${covered}/5：${sum}`)
      if (m.ticker === 'JPM') console.log(`    对照：${DOC_COMPARE_JPM}`)
      if (yes) {
        const row = readRow.get(m.ticker)
        const existing = row ? (jsonParse(row.payload, null) ?? {}) : {}
        const payload = {
          ...existing,
          ticker: m.ticker,
          template: existing.template ?? 'T05',
          industry: { ...(existing.industry ?? {}), bankFactors: factors },
        }
        if (!payload.builtAt) payload.builtAt = new Date().toISOString()
        writeRow.run(m.ticker, JSON.stringify(payload), Date.now())
      }
    } catch (err) {
      stats.fail++; console.log(`[${m.ticker}] ${m.bankName} FAIL：${err.message}`)
    }
  }
  console.log(`\n完成：ok ${stats.ok} / all-missing ${stats.allMissing} / fail ${stats.fail} / skipped ${stats.skipped}（网络操作 ${calls.count} 次）${yes ? '，「写入 mode」' : ''}`)
}
if (isMain) fdicMain().catch((e) => { console.error(e); process.exitCode = 1 })
