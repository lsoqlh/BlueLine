// PDF 文本化模块（deep-research 底座配套）。
// 本地 poppler 优先（pdftotext 文本层）+ Doubao 视觉兜底（扫描件/无文本层）。
//
// 零依赖合规：零 npm 依赖；poppler-utils 为系统二进制
// 白名单（与 sqlite3 先例同类，经 execFileSync 调用，见规范）。
// 视觉由 llm.mjs llmVisionJson 承担：默认 Doubao doubao-seed-2-1-turbo-260628
// （Ark /api/v3 OpenAI 兼容端点，key 沿用 ARK_API_KEY），模型名经
// ARK_VISION_MODEL 覆盖——实现细节见 llm.mjs 视觉函数段注释。
//
// ASX 下载路径复核（实施首任务，规范一致）：
//   www.asx.com.au/asxpdf/{d}/pdf/{key}.pdf → 302 → announcements.asx.com.au/...pdf → 404
//   www.asx.com.au/asx/1/announcement/{key} → 404
//   markitdigital API 返回项 url 恒空，无 PDF 直链字段 → ASX 候选保持标题级
//   （既有降级），解析器以 cninfo/HKEX PDF 直链闭环——不编造可达。
//
// 状态码（c.textParse.status，可观测）：
//   text            pdftotext 文本层成功（零 API 成本）
//   vision          pdftotext 文本 <minChars（扫描件）→ 栅格 + 视觉 OCR 成功
//   scanned-unparsed 扫描件且视觉不可用/未配置/失败（诚实空态，不进 LLM 抽取）
//   encrypted       加密/损坏（pdftotext 非零退出且特征匹配）→ 不烧视觉（视觉也读不了）
//   unreachable     host 不在白名单 / 下载失败（404/超时/超限/非 PDF 字节）
//
// 视觉兜底实测记录（如实记录）：
//   ① DeepSeek deepseek-v4-flash-vision-exp：API 形态可调用（有效 PNG 被接受并
//      按图计 prompt_tokens），但对真实文档页一律返回 {"text":""}——模型未实际
// 读取图像内容，不可用（弃用）；
// ② 选型 doubao-seed-1-6-vision-250815：本站 ARK key 实测 404
//      InvalidEndpointOrModel.NotFound（模型列表 status=Retiring，无调用权）——
// 以实测可用型号为准换用；
//   ③ doubao-seed-2-1-turbo-260628（Ark active）：闭环实测成功——无文本层 PDF
//      （pdftotext 0 字符）→ pdftoppm 栅格 → Doubao → 返回 159 字真实中文文本，
//      extractPdfText 落 status='vision'，扫描件链不再空烧。
//
// 降级链（规范）：url 只来自既有公告候选（cninfo adjunyUrl / hkex FILE_LINK
// 直链），非用户输入；下载有 host 白名单 + Content-Length 预检 + 流式截断，SSRF
// 面与 article proxy 同纪律。
//
// 守卫旋钮集中在 PDF_GUARDS（规范拟定的 LIMITS.pdf 值；limits.mjs 属 v25
// 底座 agent 并行修改中、本任务只读，底座合入后按规范迁入 LIMITS.pdf 并删除本节，
// 迁移时同名 env 变量保留）。

import { execFileSync } from 'node:child_process'
import {
  mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { llmVisionJson } from './llm.mjs'
import { writeAtomicJson } from './file-lock.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

const num = (name, dflt) => {
  const v = process.env[name]
  if (v === undefined || v === '') return dflt
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}

const PDF_GUARDS = {
  maxBytes: Math.max(1024 * 1024, num('BLUE_LINE_PDF_MAX_BYTES', 25 * 1024 * 1024)), // 单份 PDF 上限（25MB，自15MB提额——ASX挂的BHP 20-F 19.2MB/LTR年报21.5MB/ 18.7MB均被15MB结构拦截）
  downloadTimeoutMs: Math.max(3000, num('BLUE_LINE_PDF_TIMEOUT_MS', 30_000)),
  maxPages: Math.max(1, num('BLUE_LINE_PDF_MAX_PAGES', 60)),   // 单次 pdftotext 的页窗（>总页数文档自动分段提取段长）
  maxPagesTotal: Math.max(60, num('BLUE_LINE_PDF_MAX_PAGES_TOTAL', 2000)), // 整份文档页数上限（自动分段提取的封顶；0 = 不封顶）
  minChars: Math.max(20, num('BLUE_LINE_PDF_MIN_CHARS', 200)), // 文本 < 200 字符 = 判扫描件（规范阈值）
  rasterPages: Math.max(1, num('BLUE_LINE_PDF_RASTER_PAGES', 3)), // 扫描件只栅格前 N 页
  rasterDpi: Math.max(72, num('BLUE_LINE_PDF_RASTER_DPI', 150)),
  toolTimeoutMs: Math.max(5000, num('BLUE_LINE_PDF_TOOL_TIMEOUT_MS', 90_000)),
  pdftotextMaxBuffer: 32 * 1024 * 1024,
  visionMinChars: 20, // 视觉 OCR 结果的下限（短于它视为不可辨识）
  cacheMaxEntries: 500,
}

// 文本层提取版本号：前 maxPages=60 截断（BHP 20-F 储量表在 ~211 页被切掉，
// 整表不可见 → 下游参数抽取结构性 no-disclosure）。本次改为 pdfinfo 定总页数 +
// 按 maxPages 分段提取，文本不再截断——旧缓存里的「截断文本」不可复用，命中需版本匹配。
const TEXT_LAYER_VERSION = 2

// host 白名单 = 站内公告源 PDF 域（规范）。后缀匹配（www1.hkexnews.hk 命中 hkexnews.hk）。
// ASX：asxpdf 域已 404 停用，官方文件端点 = ASX 官网 API 域
// asx.api.cmfyapp.com（调研实测正版 PDF；cmfyapp.com 基底兜 ECS 复测变体）。
// markitdigital 同 host file 端点是错版（98 页无文本层）——白名单不含，禁止落该 host。
const PDF_HOST_WHITELIST = [
  'asx.com.au', 'announcements.asx.com.au', 'asx.api.cmfyapp.com', 'cmfyapp.com',
  'static.cninfo.com.cn', 'cninfo.com.cn', 'hkexnews.hk', 'eastmoney.com',
]

const CACHE_PATH = join(__dirname, '..', 'pdf-cache.json')
const UA = 'Mozilla/5.0 (compatible; blueline-prototype/0.1)'

function hostAllowed(u) {
  let host
  try { host = new URL(u).hostname.toLowerCase() } catch { return false }
  return PDF_HOST_WHITELIST.some((h) => host === h || host.endsWith(`.${h}`))
}

function cacheKeyOf(u) {
  try {
    const p = new URL(u)
    return `${p.hostname.toLowerCase()}${p.pathname.toLowerCase()}` // 去查询串：同一公告不同跟踪参数收敛
  } catch { return null }
}

let _cache = null
function pdfCache() {
  if (_cache) return _cache
  try { _cache = JSON.parse(readFileSync(CACHE_PATH, 'utf8')) ?? {} } catch { _cache = {} }
  return _cache
}
function pdfCachePut(key, entry) {
  const c = pdfCache()
  c[key] = { ...entry, v: TEXT_LAYER_VERSION, parsedAt: new Date().toISOString() }
  const keys = Object.keys(c)
  if (keys.length > PDF_GUARDS.cacheMaxEntries) {
    keys.sort((a, b) => (c[a].parsedAt ?? '').localeCompare(c[b].parsedAt ?? ''))
    for (const k of keys.slice(0, keys.length - PDF_GUARDS.cacheMaxEntries)) delete c[k]
  }
  writeAtomicJson(CACHE_PATH, c) // 失败非致命（下次再写）
}

/** 下载 PDF 字节：Content-Length 预检 + 流式截断（maxBytes）+ 魔数校验。 */
async function downloadPdf(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/pdf,*/*' },
    signal: AbortSignal.timeout(PDF_GUARDS.downloadTimeoutMs),
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const cl = Number(res.headers.get('content-length') ?? 0)
  if (cl > PDF_GUARDS.maxBytes) throw new Error(`too large (content-length ${cl})`)
  const reader = res.body?.getReader()
  let buf = Buffer.alloc(0)
  let total = 0
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > PDF_GUARDS.maxBytes) { try { await reader.cancel() } catch { /* ignore */ } throw new Error(`too large (streamed ${total})`) }
      buf = Buffer.concat([buf, value])
    }
  } else {
    buf = Buffer.from(await res.arrayBuffer())
  }
  if (buf.subarray(0, 4).toString('ascii') !== '%PDF') throw new Error('not a PDF file')
  return buf
}

/** pdfinfo 定总页数（`-` 走 stdin；失败返回 null → 退回单趟行为）。 */
function pdfPageCount(buf) {
  try {
    const out = execFileSync(
      'pdfinfo',
      ['-l', String(PDF_GUARDS.maxPages), '-'],
      { input: buf, maxBuffer: 4 * 1024 * 1024, timeout: PDF_GUARDS.toolTimeoutMs, encoding: 'utf8' },
    )
    const m = /^Pages:\s*(\d+)/m.exec(out ?? '')
    return m ? Number(m[1]) : null
  } catch { return null }
}

/**
 * pdftotext -layout 文本层。整份超过 maxPages 的文档自动分段提取（每趟 maxPages 页，
 * 封顶 maxPagesTotal），文本全程不截断——修复：BHP 20-F（1028 页，储量/
 * 单位成本表在 ~211 页）此前被 maxPages=60 单趟截断，下游参数抽取结构性 no-disclosure。
 * 分段路径走临时文件（pdftotext 对 stdin 反复分段偶发漏页/短出实测：19.8MB 文档重复
 * 流式输入有 1 次结果少了 ~296K 字符，文件路径查询稳定），单趟路径保持 stdin 不动
 * （既有生产行为，从未出问题）。非零退出按加密/损坏分类（视觉兜底不覆盖加密——
 * 读不了，诚实空态）；后续分段失败只收已提取部分（宁可部分文本，不丢整篇）。
 */
function pdfTextLayer(buf) {
  const total = pdfPageCount(buf)
  if (total == null || total <= PDF_GUARDS.maxPages) { // 小文档/页数未知：单趟（行为不变）
    try {
      const out = execFileSync(
        'pdftotext',
        ['-layout', '-f', '1', '-l', String(PDF_GUARDS.maxPages), '-', '-'],
        { input: buf, maxBuffer: PDF_GUARDS.pdftotextMaxBuffer, timeout: PDF_GUARDS.toolTimeoutMs, encoding: 'utf8' },
      )
      return { ok: true, text: out ?? '' }
    } catch (err) {
      const diag = `${err?.stderr ?? ''} ${err?.message ?? ''}`
      return { ok: false, encrypted: /password|encrypt/i.test(diag), diag: diag.slice(0, 200) }
    }
  }
  const endPage = PDF_GUARDS.maxPagesTotal > 0 ? Math.min(total, PDF_GUARDS.maxPagesTotal) : total
  const dir = mkdtempSync(join(tmpdir(), 'blueline-pdftotext-'))
  const pdfPath = join(dir, 'input.pdf')
  const parts = []
  let cleaned = false
  const cleanup = () => { if (cleaned) return; cleaned = true; try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  try {
    writeFileSync(pdfPath, buf)
    for (let from = 1; from <= endPage; from += PDF_GUARDS.maxPages) {
      const to = Math.min(from + PDF_GUARDS.maxPages - 1, endPage)
      try {
        const out = execFileSync(
          'pdftotext',
          ['-layout', '-f', String(from), '-l', String(to), pdfPath, '-'],
          { maxBuffer: PDF_GUARDS.pdftotextMaxBuffer, timeout: PDF_GUARDS.toolTimeoutMs, encoding: 'utf8' },
        )
        parts.push(out ?? '')
      } catch (err) {
        const diag = `${err?.stderr ?? ''} ${err?.message ?? ''}`
        if (parts.length === 0) return { ok: false, encrypted: /password|encrypt/i.test(diag), diag: diag.slice(0, 200) }
        console.log(`[pdf-parse] 分段提取到第 ${from}-${to} 页失败（非致命，已收前 ${parts.length} 段）: ${diag.slice(0, 120)}`)
        break
      }
    }
    return { ok: true, text: parts.join('') }
  } finally {
    cleanup()
  }
}

/** pdftoppm 栅格前 N 页 → PNG base64 数组（pdftoppm 不接受 stdin，需临时文件）。 */
function rasterPdfPages(buf) {
  const dir = mkdtempSync(join(tmpdir(), 'blueline-pdf-'))
  const pdfPath = join(dir, 'input.pdf')
  try {
    writeFileSync(pdfPath, buf)
    execFileSync(
      'pdftoppm',
      ['-png', '-r', String(PDF_GUARDS.rasterDpi), '-f', '1', '-l', String(PDF_GUARDS.rasterPages), pdfPath, join(dir, 'page')],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: PDF_GUARDS.toolTimeoutMs, maxBuffer: 64 * 1024 * 1024 },
    )
    return readdirSync(dir)
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => readFileSync(join(dir, f)).toString('base64'))
  } catch (err) {
    console.log(`[pdf-parse] pdftoppm failed (non-fatal): ${String(err?.message ?? err).slice(0, 120)}`)
    return []
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

const VISION_OCR_PROMPT =
  '你是文档 OCR 引擎。逐页完整转写图片中的全部文字（中文、英文、数字按原文；保持原版式顺序与换行）。' +
  '只输出 JSON：{"text": "全部转写文本"}。若图片模糊、无文字或无法辨识，text 返回空字符串。'

/**
 * PDF 文本化主入口。urlOrPath：http(s) 直链（走白名单+下载守卫）或本机路径（测试用）。
 * opts：
 *   allowVision   默认 true；false 时不进视觉兜底（纯本地链，零 LLM）
 *   visionAllowed 可选 async 函数，视觉调用前调用——返回 false 则跳过视觉且不烧 LLM
 *                 （调用方接日/月配额闸，如 announcement-statements.mjs 的 takeLlm）
 * 返回 { ok, text, status, source, cached }：ok = status ∈ ('text','vision')。
 * 任何失败不抛崩——状态码透出，调用方决定降级（规范诚实空态）。
 */
export async function extractPdfText(urlOrPath, { allowVision = true, visionAllowed = null } = {}) {
  const isUrl = /^https?:/i.test(String(urlOrPath ?? ''))
  const key = isUrl ? cacheKeyOf(urlOrPath) : null
  if (key) {
    const hit = pdfCache()[key]
    if (hit && hit.v === TEXT_LAYER_VERSION && (hit.status === 'text' || hit.status === 'vision')) {
      return { ok: true, text: hit.text ?? null, status: hit.status, source: hit.status, cached: true }
    }
  }
  let buf
  try {
    if (isUrl) {
      if (!hostAllowed(urlOrPath)) return { ok: false, text: null, status: 'unreachable', source: 'host-not-whitelisted' }
      buf = await downloadPdf(urlOrPath)
    } else {
      buf = readFileSync(urlOrPath)
    }
  } catch (err) {
    console.log(`[pdf-parse] download failed (non-fatal): ${isUrl ? String(urlOrPath).slice(0, 90) : urlOrPath} ${String(err?.message ?? err).slice(0, 120)}`)
    return { ok: false, text: null, status: 'unreachable', source: 'download', error: String(err?.message ?? err) }
  }

  // 1) 本地文本层（零 API 成本）
  const t = pdfTextLayer(buf)
  if (t.ok && t.text.trim().length >= PDF_GUARDS.minChars) {
    if (key) pdfCachePut(key, { text: t.text, status: 'text' })
    return { ok: true, text: t.text, status: 'text', source: 'pdftotext' }
  }
  if (!t.ok && t.encrypted) return { ok: false, text: null, status: 'encrypted', source: 'pdftotext' }

  // 2) 扫描件/空文本 → 栅格 + 视觉 OCR 兜底
  if (!allowVision) return { ok: false, text: null, status: 'scanned-unparsed', source: 'vision-disabled' }
  if (typeof visionAllowed === 'function') {
    try {
      if (!(await visionAllowed())) return { ok: false, text: null, status: 'scanned-unparsed', source: 'vision-gated' }
    } catch {
      return { ok: false, text: null, status: 'scanned-unparsed', source: 'vision-gated' }
    }
  }
  const pages = rasterPdfPages(buf)
  if (!pages.length) return { ok: false, text: null, status: 'scanned-unparsed', source: 'raster-failed' }
  try {
    const out = await llmVisionJson(pages, VISION_OCR_PROMPT, { maxTokens: 8192 })
    const text = String(typeof out === 'object' && out?.text !== undefined ? out.text : out ?? '').trim()
    if (text.length >= PDF_GUARDS.visionMinChars) {
      if (key) pdfCachePut(key, { text, status: 'vision' })
      return { ok: true, text, status: 'vision', source: 'llm-vision' }
    }
    return { ok: false, text: null, status: 'scanned-unparsed', source: 'vision-empty' }
  } catch (err) {
    console.log(`[pdf-parse] vision OCR failed (non-fatal): ${String(err?.message ?? err).slice(0, 150)}`)
    return { ok: false, text: null, status: 'scanned-unparsed', source: 'vision-failed', error: String(err?.message ?? err) }
  }
}
