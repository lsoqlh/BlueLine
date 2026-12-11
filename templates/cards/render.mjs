#!/usr/bin/env node
// 社媒卡片模板 · 零依赖渲染器
// ----------------------------------------------------------------------------
// 读取一份 data.json，把 templates/cards/*.html 里的 {{占位符}} 与
// data-repeat="events" 展开，再用本机 Chrome/Chromium 的 headless 截图输出 PNG。
//
// 不引入 npm 依赖；Chrome 路径约定与 scripts/gen-share-cards.mjs 一致
// （--chrome 或 BL_UI_CHROME）。
//
// 用法：node templates/cards/render.mjs --data templates/cards/data.example.json
// 退出码：0 成功 / 1 数据或模板错误 / 2 未找到 Chrome。

import { accessSync, closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DATA = join(HERE, 'data.json')
const DEFAULT_OUT = join(HERE, 'out')
const TEMPLATES = ['cover', 'timeline', 'stat']
const FORMATS = {
  portrait: { width: 1080, height: 1440 },
  landscape: { width: 1200, height: 630 },
}
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g
const OPEN_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^<>]*?)?)>/g
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

const HELP = `社媒卡片模板渲染器（零依赖，调用本机 Chrome/Chromium headless）

用法：
  node templates/cards/render.mjs [选项]

选项：
  --data <file>       数据文件（默认 templates/cards/data.json）
  --out <dir>         输出目录（默认 templates/cards/out）
  --only <ids>        只渲染指定卡片，逗号分隔（如 cover,timeline）
  --format <name>     portrait | landscape | both（默认 both）
  --chrome <path>     Chrome/Chromium 可执行文件
  --keep-html         保留渲染用的临时 HTML（排查版式时用）
  -h, --help          显示本帮助

环境变量：
  BL_UI_CHROME        Chrome 路径（与 scripts/gen-share-cards.mjs 同一约定）

退出码：
  0 成功   1 数据/模板/渲染失败   2 未找到 Chrome/Chromium

示例：
  cp templates/cards/data.example.json templates/cards/data.json
  node templates/cards/render.mjs
`

function parseArgs(argv) {
  const options = {
    data: null,
    out: null,
    only: [],
    format: 'both',
    chrome: null,
    keepHtml: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    const equals = raw.startsWith('--') ? raw.indexOf('=') : -1
    const flag = equals === -1 ? raw : raw.slice(0, equals)
    const inline = equals === -1 ? undefined : raw.slice(equals + 1)
    const value = (name) => {
      if (inline !== undefined) return inline
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new CliError(`参数 ${name} 缺少值（--help 查看用法）`)
      }
      index += 1
      return next
    }
    switch (flag) {
      case '--help':
      case '-h':
        options.help = true
        break
      case '--data':
        options.data = value(flag)
        break
      case '--out':
        options.out = value(flag)
        break
      case '--only':
        options.only = value(flag).split(',').map((id) => id.trim()).filter(Boolean)
        break
      case '--format':
        options.format = value(flag)
        break
      case '--chrome':
        options.chrome = value(flag)
        break
      case '--keep-html':
        options.keepHtml = true
        break
      default:
        throw new CliError(`未知参数：${raw}（--help 查看用法）`)
    }
  }
  if (!['portrait', 'landscape', 'both'].includes(options.format)) {
    throw new CliError(`--format 只能是 portrait / landscape / both，收到：${options.format}`)
  }
  return options
}

// ── Chrome 发现 ─────────────────────────────────────────────────────────────

function isExecutable(file) {
  try {
    accessSync(file, fsConstants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function findOnPath(name) {
  if (name.includes('/') || name.includes('\\')) return null
  const probe = process.platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [name], { encoding: 'utf8', timeout: 5000 })
  if (result.status !== 0) return null
  const first = String(result.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean)
  return first && isExecutable(first) ? first : null
}

function resolveExecutable(candidate, label) {
  if (!candidate) return null
  const asPath = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate)
  if (isExecutable(asPath)) return asPath
  const onPath = findOnPath(candidate)
  if (onPath) return onPath
  throw new CliError(`${label} 指向的可执行文件不存在：${candidate}\n  请传绝对路径，或确认命令在 PATH 中。`, 2)
}

function findChrome(explicit) {
  if (explicit) return resolveExecutable(explicit, '--chrome')

  const fromEnv = process.env.BL_UI_CHROME || process.env.CHROME_PATH
  if (fromEnv) return resolveExecutable(fromEnv, 'BL_UI_CHROME')

  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/opt/google/chrome/chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate
  }

  const names = process.platform === 'win32'
    ? ['chrome.exe', 'chromium.exe', 'msedge.exe']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']
  for (const name of names) {
    const found = findOnPath(name)
    if (found) return found
  }

  throw new CliError(
    `未找到可用的 Chrome / Chromium。\n` +
    `  卡片渲染需要本机浏览器做 headless 截图，且不会自动下载浏览器。\n` +
    `  请用 --chrome 指定可执行文件，或设置 BL_UI_CHROME：\n` +
    `    node templates/cards/render.mjs --chrome "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"\n` +
    `    BL_UI_CHROME="/usr/bin/chromium" node templates/cards/render.mjs\n` +
    `  已检查常见安装位置与 PATH（Chrome / Chromium / Edge / Brave）。`,
    2,
  )
}

// ── 数据校验 ─────────────────────────────────────────────────────────────────

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireText(record, field, where) {
  const value = record[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliError(`${where}.${field} 必须是非空字符串`)
  }
  return value
}

function optionalText(record, field, where) {
  const value = record[field]
  if (value !== undefined && typeof value !== 'string') {
    throw new CliError(`${where}.${field} 必须是字符串`)
  }
}

function readJson(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new CliError(
      `无法读取数据文件：${file}\n  ${error.message}\n` +
      `  可以先复制示例：cp ${join(HERE, 'data.example.json')} ${join(HERE, 'data.json')}`,
    )
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new CliError(`JSON 解析失败：${file}\n  ${error.message}`)
  }
}

function normalizeCards(root) {
  if (!isRecord(root)) throw new CliError('data.json 根节点必须是对象')
  if (!isRecord(root.brand)) throw new CliError('缺少 brand 对象')
  for (const field of ['name', 'tagline', 'site']) {
    requireText(root.brand, field, 'brand')
  }
  if (!Array.isArray(root.cards) || root.cards.length === 0) {
    throw new CliError('cards 必须是非空数组')
  }

  const ids = new Set()
  return root.cards.map((card, index) => {
    const where = `cards[${index}]`
    if (!isRecord(card)) throw new CliError(`${where} 必须是对象`)

    const id = typeof card.id === 'string' ? card.id.trim() : ''
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw new CliError(`${where}.id 必须是小写字母/数字/连字符（会用作 PNG 文件名）`)
    }
    if (ids.has(id)) throw new CliError(`重复的卡片 id：${id}`)
    ids.add(id)

    if (!TEMPLATES.includes(card.template)) {
      throw new CliError(`${where}.template 必须是 ${TEMPLATES.join(' / ')}，收到：${String(card.template)}`)
    }
    if (!isRecord(card.data)) throw new CliError(`${where}.data 必须是对象`)

    const formats = card.formats === undefined ? ['portrait', 'landscape'] : card.formats
    if (!Array.isArray(formats) || formats.length === 0) {
      throw new CliError(`${where}.formats 必须是非空数组`)
    }
    for (const format of formats) {
      if (!FORMATS[format]) throw new CliError(`${where}.formats 含未知格式：${String(format)}`)
    }

    validateCard(card.template, card.data, where)
    return { ...card, id, formats: [...new Set(formats)] }
  })
}

function validateCard(template, data, where) {
  if (template === 'cover') {
    for (const field of ['kicker', 'title', 'date', 'judgement']) requireText(data, field, `${where}.data`)
    for (const field of ['subtitle', 'issue']) optionalText(data, field, `${where}.data`)
    return
  }

  if (template === 'timeline') {
    for (const field of ['kicker', 'title', 'range']) requireText(data, field, `${where}.data`)
    optionalText(data, 'lede', `${where}.data`)
    if (!Array.isArray(data.events)) throw new CliError(`${where}.data.events 必须是数组`)
    if (data.events.length < 3 || data.events.length > 6) {
      throw new CliError(`${where}.data.events 需要 3–6 条事件，当前 ${data.events.length} 条`)
    }
    data.events.forEach((event, index) => {
      const at = `${where}.data.events[${index}]`
      if (!isRecord(event)) throw new CliError(`${at} 必须是对象`)
      requireText(event, 'date', at)
      requireText(event, 'title', at)
      optionalText(event, 'detail', at)
    })
    return
  }

  for (const field of ['kicker', 'title', 'value', 'caption']) requireText(data, field, `${where}.data`)
  optionalText(data, 'unit', `${where}.data`)
  optionalText(data, 'note', `${where}.data`)
  optionalText(data, 'source', `${where}.data`)
  if (!Array.isArray(data.breakdown)) {
    throw new CliError(`${where}.data.breakdown 必须是数组（不需要时传空数组 []）`)
  }
  if (data.breakdown.length > 3) {
    throw new CliError(`${where}.data.breakdown 最多 3 项，当前 ${data.breakdown.length} 项`)
  }
  data.breakdown.forEach((item, index) => {
    const at = `${where}.data.breakdown[${index}]`
    if (!isRecord(item)) throw new CliError(`${at} 必须是对象`)
    requireText(item, 'label', at)
    requireText(item, 'value', at)
  })
}

// ── 模板展开 ─────────────────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char])
}

function resolvePath(context, path) {
  let current = context
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return { found: false, value: undefined }
    if (!Object.prototype.hasOwnProperty.call(current, key)) return { found: false, value: undefined }
    current = current[key]
  }
  return { found: true, value: current }
}

function renderFragment(fragment, context, warnings, cardId) {
  return fragment.replace(PLACEHOLDER_RE, (match, rawPath) => {
    const path = rawPath.trim()
    const { found, value } = resolvePath(context, path)
    if (!found) {
      warnings.add(`${cardId}: 未提供 {{${path}}}，按空字符串渲染`)
      return ''
    }
    if (value === null || value === undefined) return ''
    if (typeof value === 'object') {
      warnings.add(`${cardId}: {{${path}}} 不是可打印的标量`)
      return ''
    }
    return escapeHtml(value)
  })
}

function findElement(html, attribute) {
  OPEN_TAG_RE.lastIndex = 0
  let match
  while ((match = OPEN_TAG_RE.exec(html))) {
    if (match[0].endsWith('/>')) continue
    const tagName = match[1]
    const attrs = match[2] ?? ''
    const attrMatch = attrs.match(new RegExp(`\\b${attribute}\\s*=\\s*(["'])([\\s\\S]*?)\\1`))
    if (!attrMatch) continue

    const openEnd = OPEN_TAG_RE.lastIndex
    const closeTagRe = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi')
    closeTagRe.lastIndex = openEnd
    let depth = 1
    let closeMatch
    while ((closeMatch = closeTagRe.exec(html))) {
      if (closeMatch[0].endsWith('/>')) continue
      if (closeMatch[1] === '/') depth -= 1
      else depth += 1
      if (depth === 0) {
        return {
          start: match.index,
          end: closeTagRe.lastIndex,
          openTag: match[0],
          inner: html.slice(openEnd, closeMatch.index),
          attrValue: attrMatch[2],
          tagName,
        }
      }
    }
    throw new CliError(`模板里的 <${tagName} ${attribute}="${attrMatch[2]}"> 没有闭合标签`)
  }
  return null
}

function expandRepeats(html, context, warnings, cardId) {
  let guard = 0
  while (true) {
    const element = findElement(html, 'data-repeat')
    if (!element) break
    guard += 1
    if (guard > 50) throw new CliError(`${cardId}: data-repeat 嵌套/数量异常（超过 50 个）`)

    const path = element.attrValue.trim()
    const resolved = resolvePath(context, path)
    if (!resolved.found) throw new CliError(`${cardId}: data-repeat="${path}" 找不到对应字段`)
    if (!Array.isArray(resolved.value)) throw new CliError(`${cardId}: data-repeat="${path}" 必须是数组`)

    const openTag = element.openTag.replace(/\s+data-repeat\s*=\s*(["']).*?\1/i, '')
    if (openTag === element.openTag) throw new CliError(`${cardId}: 无法移除 data-repeat 属性`)

    const items = resolved.value.map((item, index) => {
      if (!isRecord(item)) throw new CliError(`${cardId}: ${path}[${index}] 必须是对象`)
      const itemContext = {
        ...context,
        ...item,
        index: index + 1,
        indexPadded: String(index + 1).padStart(2, '0'),
      }
      return renderFragment(element.inner, itemContext, warnings, cardId)
    }).join('')

    html = html.slice(0, element.start) + openTag + items + `</${element.tagName}>` + html.slice(element.end)
  }
  return html
}

function inlineTheme(html, templatePath) {
  const linkPattern = /<link\b[^>]*\bhref\s*=\s*(["'])\.\/theme\.css\1[^>]*>/i
  if (!linkPattern.test(html)) {
    if (html.includes('theme.css')) {
      throw new CliError(`${templatePath} 的 theme.css 引用必须写成 href="./theme.css"`)
    }
    return html
  }
  const themePath = join(dirname(templatePath), 'theme.css')
  if (!existsSync(themePath)) throw new CliError(`缺少主题文件：${themePath}`)
  const css = readFileSync(themePath, 'utf8')
  if (css.includes('</style>')) throw new CliError('theme.css 不能包含 </style>，否则内联后会截断样式')
  return html.replace(linkPattern, `<style>\n${css}\n</style>`)
}

// ── Chrome 截图 ──────────────────────────────────────────────────────────────

function readPngSize(file) {
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(24)
    const bytes = readSync(fd, header, 0, 24, 0)
    if (bytes < 24) throw new CliError(`截图文件不完整：${file}`)
    if (!header.subarray(0, 8).equals(PNG_SIGNATURE)) throw new CliError(`截图不是 PNG：${file}`)
    if (header.toString('ascii', 12, 16) !== 'IHDR') throw new CliError(`PNG 缺少 IHDR：${file}`)
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  } finally {
    closeSync(fd)
  }
}

function screenshot({ chrome, htmlPath, pngPath, profileDir, width, height }) {
  rmSync(pngPath, { force: true })
  mkdirSync(profileDir, { recursive: true })
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--metrics-recording-only',
    '--force-device-scale-factor=1',
    '--force-color-profile=srgb',
    '--lang=zh-CN',
    '--virtual-time-budget=1500',
    '--run-all-compositor-stages-before-draw',
    `--window-size=${width},${height}`,
    `--user-data-dir=${profileDir}`,
    `--screenshot=${pngPath}`,
    pathToFileURL(htmlPath).href,
  ]
  const result = spawnSync(chrome, args, {
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  if (result.error) {
    const reason = result.error.code === 'ETIMEDOUT' ? 'Chrome 渲染超时（60s）' : result.error.message
    throw new CliError(`Chrome 渲染失败：${reason}\n  HTML：${htmlPath}`)
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? '').trim().split(/\r?\n/).slice(-12).join('\n')
    throw new CliError(
      `Chrome 渲染失败（exit ${String(result.status)}）\n  HTML：${htmlPath}\n` +
      (stderr ? `  Chrome 输出：\n${stderr.replace(/^/gm, '    ')}` : '  Chrome 没有输出 stderr'),
    )
  }
  if (!existsSync(pngPath)) throw new CliError(`Chrome 退出码为 0，但没有生成 PNG：${pngPath}`)
  const bytes = statSync(pngPath).size
  if (bytes < 1024) throw new CliError(`生成的 PNG 过小（${bytes} B），可能是空白页：${pngPath}`)
  const actual = readPngSize(pngPath)
  if (actual.width !== width || actual.height !== height) {
    throw new CliError(`截图尺寸不符：期望 ${width}×${height}，实际 ${actual.width}×${actual.height}（${pngPath}）`)
  }
  const sha256 = createHash('sha256').update(readFileSync(pngPath)).digest('hex')
  return { bytes, sha256, width: actual.width, height: actual.height }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// ── 主流程 ───────────────────────────────────────────────────────────────────

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(HELP)
    return
  }

  const chrome = findChrome(options.chrome)
  const dataPath = options.data ? resolve(process.cwd(), options.data) : DEFAULT_DATA
  const root = readJson(dataPath)
  const allCards = normalizeCards(root)

  let selected = allCards
  if (options.only.length > 0) {
    const wanted = new Set(options.only)
    selected = allCards.filter((card) => wanted.has(card.id))
    if (selected.length === 0) {
      throw new CliError(`--only 未匹配到卡片：${options.only.join(', ')}（可用：${allCards.map((card) => card.id).join(', ')}）`)
    }
  }

  for (const card of selected) {
    const templatePath = join(HERE, `${card.template}.html`)
    if (!existsSync(templatePath)) throw new CliError(`缺少模板文件：${templatePath}`)
  }

  const requestedFormats = options.format === 'both' ? Object.keys(FORMATS) : [options.format]
  const outDir = options.out ? resolve(process.cwd(), options.out) : DEFAULT_OUT
  mkdirSync(outDir, { recursive: true })

  const runDir = mkdtempSync(join(tmpdir(), 'bl-cards-'))
  const results = []
  let finished = false

  try {
    for (const card of selected) {
      const templatePath = join(HERE, `${card.template}.html`)
      const template = inlineTheme(readFileSync(templatePath, 'utf8'), templatePath)
      const formats = card.formats.filter((format) => requestedFormats.includes(format))
      if (formats.length === 0) {
        console.warn(`! ${card.id}: 当前 --format 与 cards[].formats 不匹配，跳过`)
        continue
      }

      for (const format of formats) {
        const size = FORMATS[format]
        const warnings = new Set()
        const context = {
          ...card.data,
          brand: root.brand,
          format: { name: format, ...size },
          card: { id: card.id, template: card.template },
        }
        let html = expandRepeats(template, context, warnings, card.id)
        html = renderFragment(html, context, warnings, card.id)
        for (const warning of warnings) console.warn(`! ${warning}`)

        const htmlPath = join(runDir, `${card.id}-${format}.html`)
        writeFileSync(htmlPath, html)

        const pngName = `${card.id}-${size.width}x${size.height}.png`
        const pngPath = join(outDir, pngName)
        const info = screenshot({
          chrome,
          htmlPath,
          pngPath,
          profileDir: join(runDir, `profile-${card.id}-${format}`),
          width: size.width,
          height: size.height,
        })

        results.push({
          id: card.id,
          template: `${card.template}.html`,
          format,
          width: info.width,
          height: info.height,
          file: pngName,
          bytes: info.bytes,
          sha256: info.sha256,
        })
        console.log(`✓ ${pngName}  ${info.width}×${info.height}  ${formatBytes(info.bytes)}`)
      }
    }

    if (results.length === 0) {
      throw new CliError('没有生成任何 PNG：请检查 --format 与 cards[].formats 的组合')
    }

    const manifest = {
      generatedAt: new Date().toISOString(),
      generator: 'templates/cards/render.mjs',
      data: dataPath,
      chrome,
      cards: results,
    }
    writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    finished = true
    console.log(`\n完成：${results.length} 张 PNG + manifest.json → ${outDir}`)
  } finally {
    if (options.keepHtml || !finished) {
      console.error(`! 临时 HTML 保留在：${runDir}`)
    } else {
      rmSync(runDir, { recursive: true, force: true })
    }
  }
}

try {
  main()
} catch (error) {
  if (error instanceof CliError) {
    console.error(`✗ ${error.message}`)
    process.exitCode = error.exitCode
  } else {
    console.error(error?.stack ?? String(error))
    process.exitCode = 1
  }
}
