#!/usr/bin/env node
// 资产坐标回填（并购配对愿景"最后一块地基"）。
//
// 背景：project_assets.lat/lon 0/15（location 15/15 为区域级文本）——矿点坐标稀疏是
// "A 与 B 相邻"配对的唯一硬缺口。本批零新源零采购：坐标来自 ① 已抽取公告正文
//（pdf-cache 复用，零网络）② 公告/技术报告正文（白名单 PDF 走 extractPdfText；公司
// 官网证据 PDF 直取 + 本机 pdftotext——URL 来自 DB 既有 evidence_url，非用户输入）
// ③ 免费百科链兜底（Wikidata P625 → en.wikipedia REST summary coordinates）。
//
// 调研结论（本地取证，见任务报告）：公告正文带坐标**不普遍**
// 104 篇 pdf-cache 正文中仅 1 篇（BHP 运营披露：Escondida/Escondida
//     Norte/WAIO 五矿/Jansen）含标签式 DMS 坐标表；SVL Bowdens 用 MGA Zone 55 网格
//     centroid；ASL Cerro Bayo 07-07/07-21 附录 B/C/D 逐孔/采样 E/N 表（无 centroid 词，
// 起由 grid-table-centroid 阶梯收口——；SS1 Maverick Springs 单孔表
//     （<2 行仍不收）；ARU DFS / SFR Motheo 等大文档无任何坐标词。
//   - 因此采用五级阶梯：announcement-gps（DMS/十进制标签）→ grid-converted
//     （UTM/MGA 质心确定性转换）→ grid-table-centroid（钻孔/采样附录表 Easting/Northing
// 列逐点质心派生——新增；ASL Cerro Bayo 07-07/07-21 附录 B/C/D 逐孔/采样
//     E/N 表无 centroid 词即此形态）→ announcement-llm（正文含坐标关键词但格式异常，
//     仅剩 LLM 路径，保守小预算）→ wikipedia-fallback / wikidata-fallback（兜底链）→ none。
//
// 纪律（沿用 paramExtract / 深度研究规范）：
//   - 无 URL 不落库：每行 evidence_url 必带（公告 URL 或百科实体 URL）；
//   - 零覆盖：项目行 lat/lon 已有值不动（--force 显式覆盖除外）；
//   - 幂等：params 键 (project_id, field, evidence_url, extraction_date)——同日同源重跑
//     值覆盖（确定性值不变），隔日重抽留档；主表回写走 upsertProjectAssetParam 明细
//     （asset_lat/asset_lon ≠ params 字段映射新增于 project-db.mjs）；
//   - 预算：LLM 仅 announcement-llm 路径触发（--max-llm-calls 默认 8；本次实测预计 0-2），
//     recordLLMUsage + bumpParamExtractCalls 入既有台账；百科链免费（无 LLM 无密钥）。
//
// 用法：
//   node scripts/extract-asset-coords.mjs                        # dry-run：候选+阶梯判定+坐标信号，零 LLM 零写库
//   node scripts/extract-asset-coords.mjs --yes                  # 抽取+回填
//   node scripts/extract-asset-coords.mjs --yes --tickers=SVL.AX
//   node scripts/extract-asset-coords.mjs --yes --window-days=540
//   node scripts/extract-asset-coords.mjs --yes --force          # 覆盖已有 lat/lon（不推荐：零覆盖纪律）
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { LIMITS } from '../server/shared/limits.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { extractPdfText } from '../server/shared/pdf-parse.mjs'
import { recordLLMUsage, bumpParamExtractCalls } from '../server/shared/metering.mjs'
import { announcementCandidatesForTicker, takeLlm } from '../server/modules/predict/announcement-statements.mjs'
import {
  fetchAsxAnnouncements, fetchEastmoneyAnnouncements, fetchHkexAnnouncements,
  fetchCninfoAnnouncements, fetchCninfoOrgId, fetchEastmoneyAnnouncementContent,
} from '../server/modules/collect/retrieval.mjs'
import { upsertProjectAssetParam } from '../server/modules/process/project-db.mjs'

const yes = process.argv.includes('--yes')
const force = process.argv.includes('--force')
const allowLlm = process.argv.includes('--allow-llm') // LLM 阶梯默认关（本批实测：确定性+兜底链已覆盖；纯零 LLM 路径）
const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const windowDays = Number((process.argv.find((a) => a.startsWith('--window-days=')) ?? '--window-days=540').split('=')[1])
const maxLlmCalls = Number((process.argv.find((a) => a.startsWith('--max-llm-calls=')) ?? '--max-llm-calls=8').split('=')[1])
const now = new Date().toISOString()
const bjDateStr = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
const TODAY = bjDateStr()
const UA = 'BlueLine-data-pipeline/1.0 (https://example.com; mining asset coords research)'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000')

// ── 每项目百科标题候选（托管/项目名 → en.wikipedia 标题，按序探测）────────────
const WIKI_TITLES = {
  '601899.SS:akim': ['Akyem mine', 'Akyem Gold Mine'],
  '601899.SS:julu': ['Julu', 'Julu copper mine', 'Julu copper'],
  'ADT:vares': ['Vareš'],
  'ARU.AX:nolans': ['Arafura Rare Earths', 'Arafura Resources', 'Nolans', 'Nolans Bore'],
  'ASL.AX:cerro-bayo': ['Cerro Bayo mine', 'Cerro Bayo', 'Cerro Bayo silver mine'],
  'BHP.AX:escondida': ['Escondida'], // 仅 cross-check：tier1 DMS 为主
  'LTR.AX:centenario': ['Centenario', 'Salar Centenario', 'Centenario lithium'],
  'LTR.AX:kathleen-valley': ['Kathleen Valley', 'Kathleen Valley mine', 'Kathleen Valley, Western Australia'],
  'RIO.AX:pilbara': ['Tom Price, Western Australia', 'Yandicoogina mine', 'Mount Tom Price', 'Marandoo mine'],
  'S32.AX:cannington': ['Cannington Mine'],
  'SFR.AX:motheo': ['Motheo mine', 'Motheo', 'Sandfire Resources', 'Motheo Project'],
  'SS1.AX:maverick-springs': ['Maverick Springs', 'Maverick Springs Nevada', 'Maverick Springs mining district'],
  'SVL.AX:bowdens': ['Bowdens silver mine', 'Bowdens'],
  'SVL.AX:calico-north': ['Calico, California', 'Calico Ghost Town', 'Calico Mountain'],
  'SVL.AX:kramer-hills': ['Kramer Hills', 'Kramer Hills, California'],
  // 资产宇宙扩展（第一阶段：零采购）——BHP 文档矿组 + output 边端点 1-2 核心矿
  // BHP 各矿 DMS 走 tier1（FY2026 AR 缓存），spence/olympic-dam 无 DMS → 本兜底链；
  // jansen 不录入：仅服务井 DMS 属实体级，页级 'Jansen, Saskatchewan' 会给出村坐标（误点）——宁缺勿滥
  'BHP.AX:spence': ['Spence mine', 'Minera Spence'],
  'BHP.AX:olympic-dam': ['Olympic Dam mine', 'Olympic Dam'],
  'NEM.AX:goldstrike': ['Goldstrike mine'],
  'NEM.AX:boddington': ['Boddington Gold Mine', 'Boddington gold mine'],
  '1208.HK:las-bambas': ['Las Bambas copper mine', 'Las Bambas'],
  'IGO.AX:greenbushes': ['Greenbushes mine', 'Greenbushes, Western Australia'],
  'MIN.AX:wodgina': ['Wodgina mine'],
  '0857.HK:daqing': ['Daqing Oil Field'],
  'LYC.AX:mount-weld': ['Mount Weld mine', 'Mount Weld'],
  'ILU.AX:eneabba': ['Eneabba, Western Australia'],
}

// ── 1. 候选清单（与 extract-project-params.mjs rawCandidatesForTicker 同源同口径）─
async function rawCandidatesForTicker(ticker, { startDate, endDate }) {
  const upper = String(ticker ?? '').toUpperCase()
  const clip = (v) => String(v ?? '').slice(0, 10)
  const out = []
  try {
    if (upper.endsWith('.SS') || upper.endsWith('.SZ')) {
      const secCode = upper.slice(0, -3)
      let em = []
      try { em = await fetchEastmoneyAnnouncements(upper, { from: startDate, to: endDate }) } catch { em = [] }
      for (const a of em ?? []) {
        if (!a?.artCode) continue
        out.push({ sourceKey: `em-${a.artCode}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: a.artCode })
      }
      if (!out.length) {
        const orgId = upper.endsWith('.SS') ? await fetchCninfoOrgId(secCode) : null
        const cn = await fetchCninfoAnnouncements(secCode, upper.endsWith('.SS') ? 'sse' : 'szse', { startDate, endDate, orgId })
        for (const a of cn ?? []) {
          if (!a?.announcementId) continue
          out.push({ sourceKey: `cninfo-${a.announcementId}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: null })
        }
      }
    } else if (upper.endsWith('.HK')) {
      let em = []
      try { em = await fetchEastmoneyAnnouncements(upper, { from: startDate, to: endDate }) } catch { em = [] }
      for (const a of em ?? []) {
        if (!a?.artCode) continue
        out.push({ sourceKey: `em-${a.artCode}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: a.artCode })
      }
      if (!out.length) {
        const hk = await fetchHkexAnnouncements(upper.slice(0, -3), { startDate, endDate, max: 30 })
        for (const a of hk ?? []) {
          const key = String(a?.url ?? '').split('/').pop() || null
          if (!key) continue
          out.push({ sourceKey: `hkex-${key}`, date: clip(a.seendate), title: String(a.title ?? ''), url: a.url ?? null, text: null, artCode: null })
        }
      }
    } else if (upper.endsWith('.AX')) {
      const ax = await fetchAsxAnnouncements(upper.slice(0, -3), { startDate, endDate, count: 20 })
      for (const a of ax ?? []) {
        if (!a?.documentKey) continue
        out.push({ sourceKey: `asx-${a.documentKey}`, date: clip(a.seendate), title: String(a.title ?? '').replace(/^\[ASX公告\]\s*/, ''), url: a.pdfUrl ?? a.url ?? null, text: null, artCode: null })
      }
    }
  } catch (err) {
    console.log(`[coords] raw candidates ${upper} failed (non-fatal): ${err.message}`)
  }
  return out.filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.title)
}

// ── 2. 正文富化 ──
// 白名单 PDF → extractPdfText（cache-first）；公司官网证据 PDF → 直取+本机 pdftotext
//（URL 来自 DB 既有 evidence_url；SSRF 面 = 种子证据 URL，无用户输入；Content-Length
//  预检 + 超时 + 流式截断同 pdf-parse 守卫精神）；HTML 证据页 → fetch + 剥标签。
async function directFetchPdfText(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(45_000) })
    if (!r.ok) return { ok: false, status: `http-${r.status}` }
    const ct = String(r.headers.get('content-type') ?? '')
    if (!/pdf/i.test(ct)) return { ok: false, status: 'not-pdf' }
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > 12_000_000) return { ok: false, status: 'too-large' }
    if (buf.length < 4096) return { ok: false, status: 'suspicious-small' }
    const dir = mkdtempSync(join(tmpdir(), 'blueline-coords-'))
    const pdfPath = join(dir, 'input.pdf')
    try {
      writeFileSync(pdfPath, buf)
      const t = execFileSync('pdftotext', ['-layout', pdfPath, '-'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 90_000, maxBuffer: 64 * 1024 * 1024 })
      const text = String(t ?? '')
      if (text.trim().length < 1000) return { ok: false, status: 'no-text-layer' }
      return { ok: true, text, status: 'direct-pdftotext' }
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  } catch (err) {
    return { ok: false, status: `direct-fetch-err:${String(err?.message ?? '').slice(0, 60)}` }
  }
}

async function fetchHtmlText(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30_000) })
    if (!r.ok) return null
    let t = String(await r.text())
    t = t.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    t = t.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    t = t.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n')
    return t.slice(0, 200_000)
  } catch {
    return null
  }
}

async function enrichDocument(c, { visionAllowed }) {
  if (c.artCode) {
    try {
      const r = await fetchEastmoneyAnnouncementContent(c.artCode, { maxPages: 12, maxChars: 60000, pauseMs: 250 })
      c.textParse = { status: r?.ok ? 'content' : String(r?.error ?? 'failed'), chars: r?.text?.length ?? 0 }
      if (r?.ok && r.text) c.text = String(r.text)
    } catch (err) {
      c.textParse = { status: 'error', chars: 0 }
    }
    return
  }
  const u = String(c.url ?? '')
  if (/\.pdf(\?|$)/i.test(u) || /\.PDF(\?|$)/i.test(u)) {
    const r = await extractPdfText(u, { visionAllowed })
    c.textParse = { status: r.status, chars: r.text?.length ?? 0 }
    if (r.ok && r.text) c.text = String(r.text)
    else if (r.status === 'host-not-whitelisted') {
      const d = await directFetchPdfText(u)
      c.textParse = { status: d.status, chars: d.text?.length ?? 0 }
      if (d.ok && d.text) c.text = String(d.text)
    }
    return
  }
  if (/^https?:/.test(u)) {
    const t = await fetchHtmlText(u)
    if (t) { c.text = t; c.textParse = { status: 'html', chars: t.length } }
  }
}

// ── 3. 确定性坐标解析 ──
const HEMI = '[NnSs]|North|north|South|south|N\\.|S\\.|北|南'
const HEMI_EW = '[EeWw]|East|east|West|west|E\\.|W\\.|东|西'

function dmsDec(deg, min, sec) {
  const d = Number(deg ?? 0)
  const m = Number(min ?? 0)
  const s = Number(sec ?? 0)
  const v = Math.abs(d) + m / 60 + s / 3600
  return Math.sign(d === 0 ? 1 : d) * v
}

function signFor(h, south) {
  if (!h) return south ? -1 : 1
  const hh = h.toLowerCase().replace('.', '')
  if (hh.startsWith('s') || hh.startsWith('南')) return -1
  if (hh.startsWith('n') || hh.startsWith('北')) return 1
  if (hh.startsWith('w') || hh.startsWith('西')) return -1
  return 1
}

// A/B：标签式 DMS / 十进制（"Latitude: 23°21'40" S, Longitude: 119°40'15" E"、
//    "Latitude 24°16' S, Longitude 69° 04' W"、"latitude 24°16' south / longitude 69°04' west"）
const LABELED_RE = new RegExp(
  '([^│\\n]{0,60}?)\\s*\\b(?:latitude|lat\\.?)\\s*[:=]?\\s*' +
  '(-?\\d{1,3}(?:\\.\\d+)?)\\s*(?:°|deg\\.?)?\\s*(?:(\\d{1,2})\\s*[\\x27\\u2032\\u2019]\\s*)?(?:(\\d{1,2}(?:\\.\\d+)?)\\s*["″]\\s*)?' +
  '\\s*(' + HEMI + ')?\\s*(?:(?:[,;/]|\\band\\b)\\s*)?(?:\\b(?:longitude|lon\\.?)\\s*[:=]?)\\s*' +
  '(-?\\d{1,3}(?:\\.\\d+)?)\\s*(?:°|deg\\.?)?\\s*(?:(\\d{1,2})\\s*[\\x27\\u2032\\u2019]\\s*)?(?:(\\d{1,2}(?:\\.\\d+)?)\\s*["″]\\s*)?' +
  '\\s*(' + HEMI_EW + ')?', 'ig')

// C：度数散文式（"33.6 degrees south" 单边不会被抽——需要成对；成对走 A 的变体见下）
// D：无标签成对 DMS（"33°36'S 149°10'E"）——仅当行内邻近（<40 字符）且无其它数字簇
const PAIRED_RE = new RegExp(
  '(-?\\d{1,3}(?:\\.\\d+)?)\\s*(?:°)\\s*(?:(\\d{1,2})\\s*[\\x27\\u2032\\u2019]\\s*)?(?:(\\d{1,2}(?:\\.\\d+)?)\\s*["″]?\\s*)?' +
  '\\s*(' + HEMI + ')\\s*[,;\\s]{1,4}\\s*' +
  '(-?\\d{1,3}(?:\\.\\d+)?)\\s*(?:°)\\s*(?:(\\d{1,2})\\s*[\\x27\\u2032\\u2019]\\s*)?(?:(\\d{1,2}(?:\\.\\d+)?)\\s*["″]?\\s*)?' +
  '\\s*(' + HEMI_EW + ')', 'ig')

function parseLabeledCoords(text) {
  const out = []
  for (const m of text.matchAll(LABELED_RE)) {
    const [, nameRaw, dLat, mLat, sLat, hLat, dLon, mLon, sLon, hLon] = m
    const lat = dmsDec(dLat, mLat, sLat) * signFor(hLat, false)
    const lon = dmsDec(dLon, mLon, sLon) * signFor(hLon, false)
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180) {
      const name = String(nameRaw ?? '').replace(/^[\s•·]*(?:figure|fig|table|map|etc)[\s.:-]*/i, '').trim()
      out.push({ name, lat, lon, snippet: m[0].replace(/\s+/g, ' ').trim(), kind: 'labeled' })
    }
  }
  return out
}

function parsePairedCoords(text) {
  const out = []
  for (const m of text.matchAll(PAIRED_RE)) {
    const [, dLat, mLat, sLat, hLat, dLon, mLon, sLon, hLon] = m
    const lat = dmsDec(dLat, mLat, sLat) * signFor(hLat, false)
    const lon = dmsDec(dLon, mLon, sLon) * signFor(hLon, false)
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180) {
      out.push({ name: '', lat, lon, snippet: m[0].replace(/\s+/g, ' ').trim(), kind: 'paired' })
    }
  }
  return out
}

// ── 4. UTM/MGA 网格质心 → WGS84（Snyder 逆解标准式；Bowdens 锚点校验见报告）──
function utmToLatLon(easting, northing, zone, hemiS) {
  const a = 6378137.0
  const f = 1 / 298.257223563
  const k0 = 0.9996
  const e2 = f * (2 - f)
  const ep2 = e2 / (1 - e2)
  const x = easting - 500000
  const yRaw = northing - (hemiS ? 10000000 : 0)
  const mmax = a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256)
  const mu = yRaw / (mmax * k0)
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2))
  const phi1 = mu
    + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu)
    + (21 * e1 ** 2 / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu)
    + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu)
  const sin2 = Math.pow(Math.sin(phi1), 2)
  const N1 = a / Math.sqrt(1 - e2 * sin2)
  const T1 = Math.pow(Math.tan(phi1), 2)
  const C1 = ep2 * Math.pow(Math.cos(phi1), 2)
  const R1 = (a * (1 - e2)) / Math.pow(1 - e2 * sin2, 1.5)
  const D = x / (N1 * k0)
  const centerLonRad = ((zone - 1) * 6 - 177) * (Math.PI / 180)
  const latRad = phi1 - ((N1 * Math.tan(phi1)) / R1) * (
    (D * D) / 2
    - ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * Math.pow(D, 4)) / 24
    + ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * Math.pow(D, 6)) / 720
  )
  const lonRad = centerLonRad + (
    D
    - ((1 + 2 * T1 + C1) * Math.pow(D, 3)) / 6
    + ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * Math.pow(D, 5)) / 120
  ) / Math.cos(phi1)
  return { lat: (latRad * 180) / Math.PI, lon: (lonRad * 180) / Math.PI }
}

const GRID_ZONE_RE = /(?:UTM|MGA|AMG\d*|GD9[0-9]?|GDA9[0-9]?|GRS)\s*[^\n]{0,30}?Zone\s*([0-9]{1,2})/i
const GRID_CENTROID_RE = /(centroid|centre|center|central point)[^\n]{0,140}?\(?([0-9]{5,7})\s*[Ee]\s*[,x]?\s*([0-9]{6,7})\s*[Nn]/i
// 半球引导词（parseGridCentroid / parseGridTableCentroid 共用；坐标表跨附录时文本不定向）
const SOUTH_TEXT = /australia|chile|argentina|botswana|tibet|ghana|africa|southern|south africa|tanzania|peru|brazil|namibia|zambia|bolivia/i
const NORTH_TEXT = /nevada|canada|united states|california|europe|bosnia|china|asia|alaska/i

function parseGridCentroid(text, locationText) {
  const cm = text.match(GRID_CENTROID_RE)
  if (!cm) return null
  const zm = text.match(GRID_ZONE_RE)
  if (!zm) return null
  const e = Number(cm[2])
  const n = Number(cm[3])
  const zone = Number(zm[1])
  const hemiS = SOUTH_TEXT.test(locationText ?? '') || (!NORTH_TEXT.test(locationText ?? '') && n < 7_000_000 && zone > 10)
  const { lat, lon } = utmToLatLon(e, n, zone, hemiS)
  return { lat, lon, zone, easting: e, northing: n, snippet: cm[0].replace(/\s+/g, ' ').trim() }
}

// ── 4b. 钻孔/采样附录表 UTM 列 → 质心派生（grid-table-centroid）──
// 形态：附录 B/C/D 逐孔/采样表带 Easting/Northing 列（千分位或 6/7 位无分隔），全表无
// 「centroid」词——ASL Cerro Bayo 07-07/07-21 公告即此形态；既有 grid-converted 因缺
// centroid 词不触发，原四级阶梯落 none。匹配条件（任务口径）：正文含「UTM Zone」+
// 「Coordinate」且存在 ≥2 行 (E,N) 数对；质心 = 去重坐标点均值，反算复用 utmToLatLon。
// 优先级：位于 grid-converted 之后、LLM/wiki 之前（文档化于文件头）。置信 medium。
const GRID_TABLE_NUM_RE = /^[0-9]{1,3}(?:,[0-9]{3})+$|^[0-9]{6,7}$/

function parseGridTableCentroid(text, locationText) {
  const zm = text.match(GRID_ZONE_RE)
  if (!zm) return null // 无 UTM/MGA Zone 词 → 不收（无法定带，跨区表危险）
  if (!/coordinate/i.test(text)) return null // 「Coordinate」关键词门（匹配条件）
  const zone = Number(zm[1])
  const pairs = []
  const seen = new Set()
  for (const line of String(text).split('\n')) {
    const toks = line.match(/\S+/g) ?? []
    for (let i = 0; i + 1 < toks.length; i++) {
      if (!GRID_TABLE_NUM_RE.test(toks[i]) || !GRID_TABLE_NUM_RE.test(toks[i + 1])) continue
      const e = Number(toks[i].replace(/,/g, ''))
      const n = Number(toks[i + 1].replace(/,/g, ''))
      // 量级方向规则（同既有 sanity 逻辑）：E ∈ [100k, 1M)，N ∈ [1M, 10M)
      if (e < 100_000 || e >= 1_000_000 || n < 1_000_000 || n >= 10_000_000) continue
      const key = `${e}:${n}`
      if (!seen.has(key)) { seen.add(key); pairs.push([e, n]) }
      i++ // 成对消费；失败不消费（防 5 位样本号被误吞成 E——rock chip 表 45582 型）
    }
  }
  if (pairs.length < 2) return null
  const es = pairs.map((p) => p[0])
  const ns = pairs.map((p) => p[1])
  // 簇内扩散护栏：>100 km 扩散 = 混入跨区数对，弃（同一项目表扩散通常 <10 km）
  if (Math.max(...es) - Math.min(...es) > 100_000) return null
  if (Math.max(...ns) - Math.min(...ns) > 100_000) return null
  const me = es.reduce((a, b) => a + b, 0) / pairs.length
  const mn = ns.reduce((a, b) => a + b, 0) / pairs.length
  const hemiS = SOUTH_TEXT.test(locationText ?? '') || (!NORTH_TEXT.test(locationText ?? '') && mn < 7_000_000 && zone > 10)
  const { lat, lon } = utmToLatLon(me, mn, zone, hemiS)
  return {
    lat, lon, zone, easting: me, northing: mn, points: pairs.length,
    snippet: `钻孔采样表 UTM 质心派生（${pairs.length} 点，Zone ${zone}${hemiS ? 'S' : 'N'}）— E ${Math.round(me).toLocaleString('en-US')} N ${Math.round(mn).toLocaleString('en-US')}`,
  }
}

// ── 5. 半球/地理合理校验 ──
const REGION_RULES = [
  [/australia|nsw|queensland|western australia/i, (la, lo) => la < 0 && la > -45 && lo > 110 && lo < 160],
  [/chile|aysen|antofagasta/i, (la, lo) => la < 0 && la > -56 && lo < -65 && lo > -76],
  [/argentina|salta/i, (la, lo) => la < 0 && la > -56 && lo < -50 && lo > -78],
  [/bosnia|herzegovina/i, (la, lo) => la > 40 && la < 47 && lo > 14 && lo < 21],
  [/ghana/i, (la, lo) => la > 2 && la < 9 && lo > -5 && lo < 2],
  [/peru/i, (la, lo) => la < 0 && la > -20 && lo < -68 && lo > -84],
  [/canada|saskatchewan/i, (la, lo) => la > 45 && la < 70 && lo < -60 && lo > -130],
  [/heilongjiang|songliao|manchuria/i, (la, lo) => la > 40 && la < 55 && lo > 118 && lo < 137],
  [/tibet|china/i, (la, lo) => la > 24 && la < 36 && lo > 70 && lo < 106],
  [/nevada|california|usa|united states/i, (la, lo) => la > 28 && la < 50 && lo < -100 && lo > -127],
  [/botswana/i, (la, lo) => la < -17 && la > -28 && lo > 19 && lo < 30],
]
function sanityCheck(lat, lon, locationText) {
  // 去重音归一（'Aysén' → 'aysen'）：地点文本既可能带重音也可能不带
  const loc = String(locationText ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  for (const [re, fn] of REGION_RULES) {
    if (re.test(loc)) return fn(lat, lon)
  }
  return Math.abs(lat) <= 60 && Math.abs(lon) <= 150
}

// ── 6. 免费百科链（Wikidata P625 → en.wikipedia REST summary）──
async function wikidataCoordsFor(q) {
  try {
    const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(q)}&language=en&uselang=en&type=item&limit=5&format=json`
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) return null
    const j = await r.json()
    const items = (j?.search ?? []).filter((s) => s.id && s.label)
    for (const s of items.slice(0, 5)) {
      await sleep(700)
      const eu = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${s.id}&props=claims&languages=en&format=json`
      const r2 = await fetch(eu, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) })
      if (!r2.ok) continue
      const j2 = await r2.json()
      const p625 = j2?.entities?.[s.id]?.claims?.P625?.[0]?.maindatavalue?.value
      if (p625?.latitude != null && p625?.longitude != null) {
        return {
          lat: p625.latitude, lon: p625.longitude, method: 'wikidata-fallback',
          url: `https://www.wikidata.org/wiki/${s.id}`, title: `Wikidata: ${s.label}`,
        }
      }
    }
    return null
  } catch {
    return null
  }
}

async function wikipediaCoordsFor(q) {
  try {
    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q)}`
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) })
    if (!r.ok) return null
    const j = await r.json()
    const c = j?.coordinates
    if (c?.lat != null && c?.lon != null) {
      return {
        lat: c.lat, lon: c.lon, method: 'wikipedia-fallback',
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(j?.title ?? q).replace(/ /g, '_'))}`,
        title: `Wikipedia: ${j?.title ?? q}`,
      }
    }
    return null
  } catch {
    return null
  }
}

async function freeChainFor(projectId, locationText) {
  const titles = WIKI_TITLES[projectId] ?? []
  for (const t of titles) {
    // P625 优先（实体级），其后 Wikipedia summary（页级）
    const w = await wikidataCoordsFor(t)
    if (w && sanityCheck(w.lat, w.lon, locationText)) return w
    const p = await wikipediaCoordsFor(t)
    if (p && sanityCheck(p.lat, p.lon, locationText)) return p
    await sleep(400)
  }
  return null
}

// ── 7. LLM 兜底（正文含坐标关键词但格式异常；LLM 不产 URL）──
const COORD_SYS = `你是矿业项目坐标抽取器。给定公告正文或项目描述，输出 JSON 单对象：
{"lat":<十进制纬度或 null>,"lon":<十进制经度或 null>,"presented":"<原文出现的坐标描述，逐字摘录，缺失填 null>","confidence":"high|medium|low","note":"<一句话依据>"}。
只抽取正文/描述中**明确给出**的坐标（十进制"latitude -33.61, longitude 149.18"、度分秒"33°36'S 149°10'E"、
网格+投影带"MGA Zone 55, 768840 E 6385228 N"——网格请给出东/北值与带号并提供转换结果）。
坐标必须是矿区/矿床/项目本体；城市/州/镇名不起算。正文没有坐标输出 {"lat":null,"lon":null,...}。只输出 JSON。`

let llmCalls = 0
async function llmCoordsFor(text, projectLabel) {
  if (llmCalls >= maxLlmCalls) return null
  llmCalls++
  bumpParamExtractCalls()
  try {
    const out = await llmJSON(COORD_SYS, `项目：${projectLabel}\n正文（截断至 60k 字符）：\n${String(text ?? '').slice(0, 60_000)}`, null, {
      onUsage: (provider, usage) => recordLLMUsage(provider, usage),
    })
    const lat = Number(out?.lat)
    const lon = Number(out?.lon)
    if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180) {
      return {
        lat, lon, method: 'announcement-llm', conf: out?.confidence === 'high' ? 'high' : (out?.confidence === 'medium' ? 'medium' : 'low'),
        snippet: String(out?.presented ?? '').slice(0, 160), note: String(out?.note ?? '').slice(0, 80),
      }
    }
    return null
  } catch (err) {
    console.log(`[coords] LLM ${projectLabel} failed (non-fatal): ${err.message}`)
    return null
  }
}

const COORD_KEYWORD_RE = /(latitude|longitude|coordinates?\b|co-ordinates|UTM|MGA|grid reference|经纬|坐标|度分秒|degrees)/i

// ── 8. 资产命中优先（多项目公司文档需按资产名选取）──
function normalizeName(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '')
}
function pickEntry(entries, assetName) {
  if (!entries.length) return null
  if (entries.length === 1) return entries[0]
  const core = normalizeName(assetName)
  const withName = entries.filter((e) => e.name)
  const exact = withName.find((e) => normalizeName(e.name) === core)
  if (exact) return exact
  const contains = withName
    .filter((e) => normalizeName(e.name).includes(core) || core.includes(normalizeName(e.name)))
    .sort((a, b) => normalizeName(a.name).length - normalizeName(b.name).length)
  if (contains.length) return contains[0]
  return null
}

// ── 9. 主流程 ──
function statusHint(st) {
  return st.llmEligible && !allowLlm ? ` [LLM 候选 ${st.llmEligible} 文 — --allow-llm 才触发，默认关]` : st.llmEligible ? ` [LLM 候选 ${st.llmEligible} 文]` : ''
}

async function runAsset(asset, { windowDays }) {
  const { project_id, company_ref, asset_name, location, lat: curLat, lon: curLon } = asset
  const label = project_id
  const status = { project_id, label, asset_name, location, curLat, curLon, candidates: 0, texts: 0, tier1: null, grid: null, gridTbl: null, llm: null, free: null, decision: null }
  if (curLat != null && curLon != null && !force) {
    status.decision = 'skip-existing'
    return status
  }
  const start = bjDateStr(Date.now() - windowDays * 86400_000)
  const end = bjDateStr()
  const generic = await announcementCandidatesForTicker(company_ref, { startDate: start, endDate: end })
  const raw = await rawCandidatesForTicker(company_ref, { startDate: start, endDate: end })
  const byKey = new Map()
  for (const c of generic) if (!byKey.has(c.sourceKey)) byKey.set(c.sourceKey, c)
  for (const c of raw) if (!byKey.has(c.sourceKey)) byKey.set(c.sourceKey, c)
  let cands = [...byKey.values()]
  // 资产既有证据文档优先（sourceKey 列外也作为证据源——含官网 PDF/HTML）
  const seedEvidences = db.prepare(`SELECT DISTINCT evidence_url, evidence_title, evidence_date FROM project_asset_params WHERE project_id = ? AND evidence_url IS NOT NULL`).all(project_id)
  for (const s of seedEvidences ?? []) {
    const u = String(s.evidence_url ?? '')
    if (!u || byKey.has(`seed-${u}`)) continue
    byKey.set(`seed-${u}`, { sourceKey: `seed-${u}`, date: String(s.evidence_date ?? '').slice(0, 10), title: String(s.evidence_title ?? u).slice(0, 120), url: u, artCode: null, text: null })
  }
  cands = [...byKey.values()]
  status.candidates = cands.length
  const titleRe = normalizeName(asset_name)
  // 排序：公司级大报（运营/年报——坐标表所在）与资产名命中优先，其余按日期 desc
  const rank = (c) => {
    const t = String(c.title ?? '')
    let s = 0
    if (normalizeName(t).includes(titleRe)) s += 20
    if (/(annual report|operating|operations review|sustainability|quarterly|review|年|半年报|年报|运营)/i.test(t)) s += 10
    return s
  }
  cands.sort((a, b) => rank(b) - rank(a) || String(b.date ?? '').localeCompare(String(a.date ?? '')))
  const cap = LIMITS.paramExtract.maxDocsPerTicker
  const enriched = []
  for (const c of cands.slice(0, Math.max(cap, 4))) {
    await enrichDocument(c, { visionAllowed: yes ? () => takeLlm() : () => false })
    status.texts += c.text && String(c.text).length > 500 ? 1 : 0
    enriched.push(c)
  }
  // 阶梯判定
  const allTexts = enriched.map((c) => ({ c, text: String(c.text ?? '') })).filter((x) => x.text.length > 500)
  for (const { c, text } of allTexts) {
    if (status.tier1 || status.grid || status.gridTbl) break
    const entries = parseLabeledCoords(text)
    const pe = pickEntry(entries, asset_name)
    if (pe && sanityCheck(pe.lat, pe.lon, location)) {
      status.tier1 = { ...pe, url: c.url, title: c.title, date: c.date }
      continue
    }
    const g = parseGridCentroid(text, location)
    if (g && sanityCheck(g.lat, g.lon, location)) {
      status.grid = { ...g, url: c.url, title: c.title, date: c.date }
      continue
    }
    const gt = parseGridTableCentroid(text, location)
    if (gt && sanityCheck(gt.lat, gt.lon, location)) {
      status.gridTbl = { ...gt, url: c.url, title: c.title, date: c.date }
    }
  }
  if (!status.tier1 && !status.grid && !status.gridTbl) {
    for (const { c, text } of allTexts) {
      if (COORD_KEYWORD_RE.test(text)) {
        status.llmEligible = (status.llmEligible ?? 0) + 1
        if (!allowLlm) break // LLM 阶梯默认关（--allow-llm 显式开启）：本批确定性+链已够
        const llm = await llmCoordsFor(text, label)
        if (llm && sanityCheck(llm.lat, llm.lon, location)) {
          status.llm = { ...llm, url: c.url, title: c.title, date: c.date }
          break
        }
      }
    }
  }
  if (!status.tier1 && !status.grid && !status.gridTbl && !status.llm) {
    status.free = await freeChainFor(project_id, location)
  }
  status.decision = status.tier1 ? 'announcement-gps' : status.grid ? 'grid-converted' : status.gridTbl ? 'grid-table-centroid' : status.llm ? 'announcement-llm' : status.free ? status.free.method : 'none'
  return status
}

async function commitStatus(st) {
  const chosen = st.tier1 ?? st.grid ?? st.gridTbl ?? st.llm ?? st.free
  if (!chosen) return 0
  const method = st.decision
  const conf = method === 'announcement-gps' ? 'high'
    : method === 'grid-converted' ? (chosen.zone != null ? 'high' : 'medium')
    : method === 'grid-table-centroid' ? 'medium'
    : method === 'announcement-llm' ? (chosen.conf ?? 'low') : 'medium'
  const evUrl = chosen.url
  if (!evUrl) return 0 // 无 URL 不落库
  const evTitle = chosen.title ?? null
  const evDate = String(chosen.date ?? TODAY).slice(0, 10)
  const snippet = chosen.snippet ?? null
  let n = 0
  for (const [field, value] of [['asset_lat', chosen.lat], ['asset_lon', chosen.lon]]) {
    upsertProjectAssetParam(db, {
      project_id: st.project_id,
      field,
      value,
      unit: 'deg',
      extraction_source: method,
      field_confidence: conf,
      context_snippet: snippet,
      evidence_url: evUrl,
      evidence_title: evTitle,
      evidence_date: evDate,
      extraction_date: TODAY,
      created_at: now,
      updated_at: now,
    })
    n++
  }
  return n
}

// ── 执行 ──
;(async () => {
  const tickersArg2 = tickersArg ? tickersArg.split('=')[1].split(',').map((t) => t.trim().toUpperCase()).filter(Boolean) : null
  const assets = db.prepare(`SELECT * FROM project_assets ORDER BY company_ref, project_id`).all()
    .filter((a) => !tickersArg2 || tickersArg2.includes(String(a.company_ref ?? '')))
  console.log(`[coords] 项目行 ${assets.length}（${tickersArg2 ? '--tickers=' + tickersArg2.join(',') : '全量'}；窗口 ${windowDays}d；LLM 预算 ${maxLlmCalls}）`)
  const results = []
  for (const a of assets) {
    const st = await runAsset(a, { windowDays })
    results.push(st)
    const fmt = (v) => v == null ? '—' : Number(v).toFixed(4)
    console.log(`[coords] ${st.project_id} ${st.asset_name}`)
    console.log(`        池 ${st.candidates} 文 / 富化 ${st.texts} → ${st.decision}` +
      (st.tier1 ? ` (DMS: ${fmt(st.tier1.lat)}, ${fmt(st.tier1.lon)}; ev=${(st.tier1.url ?? '').slice(0, 58)})` : '') +
      (st.grid ? ` (GRID: ${fmt(st.grid.lat)}, ${fmt(st.grid.lon)}; 带 ${st.grid.zone}; ev=${(st.grid.url ?? '').slice(0, 48)})` : '') +
      (st.gridTbl ? ` (GRID-TBL: ${fmt(st.gridTbl.lat)}, ${fmt(st.gridTbl.lon)}; 带 ${st.gridTbl.zone}; ${st.gridTbl.points} 点; ev=${(st.gridTbl.url ?? '').slice(0, 48)})` : '') +
      (st.llm ? ` (LLM: ${fmt(st.llm.lat)}, ${fmt(st.llm.lon)}; ev=${(st.llm.url ?? '').slice(0, 48)})` : '') +
      (st.free ? ` (FREE: ${st.free.method} ${fmt(st.free.lat)}, ${fmt(st.free.lon)}; ${st.free.title})` : '') +
      (statusHint(st)))
    void st
  }
  if (!yes) {
    console.log('[coords] dry-run：零 LLM 零写库（--yes 执行回填）')
  } else {
    let written = 0
    for (const st of results) {
      if (st.decision === 'skip-existing') { console.log(`[coords] ${st.project_id} 已有坐标（零覆盖纪律），跳过`); continue }
      const n = await commitStatus(st)
      written += n
      console.log(`[coords] ${st.project_id} → ${st.decision}（写 ${n} 行）`)
    }
    console.log(`[coords] 写库 ${written} 行；LLM 调用 ${llmCalls} 次（预算 ${maxLlmCalls}）`)
  }
  db.close()
  process.exit(0)
})()
