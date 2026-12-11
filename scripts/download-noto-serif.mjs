#!/usr/bin/env node
// 下载 Noto Serif SC（700/900）本地打包：Google Fonts 对 CJK 字体按 unicode-range 分片
// 返回 ~202 个 woff2。本脚本拉取 CSS → 下载全部分片到 src/assets/fonts/ → 生成本地 CSS
// （@font-face 的 unicode-range 原样保留，url 改本地相对路径）。
// 浏览器按需加载命中 unicode-range 的分片，实际用户只下载其页面字符覆盖的几十 KB。
// 用法：node scripts/download-noto-serif.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FONT_DIR = join(__dirname, '..', 'src', 'assets', 'fonts')

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
const CSS_URL = 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@700;900&display=swap'

mkdirSync(FONT_DIR, { recursive: true })

// 1. 拉 CSS
const cssRes = await fetch(CSS_URL, { headers: { 'User-Agent': UA } })
if (!cssRes.ok) throw new Error(`CSS fetch failed: ${cssRes.status}`)
const css = await cssRes.text()

// 2. 解析每个 @font-face 块：weight + url + unicode-range
const blocks = []
const re = /@font-face\s*\{([^}]*)\}/g
let m
while ((m = re.exec(css)) !== null) {
  const body = m[1]
  const weight = /font-weight:\s*(\d+)/.exec(body)?.[1] ?? '400'
  const url = /url\((https:[^)]+)\)/.exec(body)?.[1]
  const range = /unicode-range:\s*([^;]+);/.exec(body)?.[1]
  if (url) blocks.push({ weight, url, range })
}
console.log(`解析到 ${blocks.length} 个分片（700/900 各 ~${blocks.length / 2}）`)

// 3. 下载分片（并发 16）。fname 直接挂在 block 上（weight+shard），生成 CSS 时用它
//    不经过 url→文件名的 Map 回查——700/900 的 shard 编号重叠，按 url 回查会错位。
let i = 0
async function download(b) {
  const shard = b.url.match(/\.(\d+)\.woff2$/)?.[1] ?? String(i++)
  b.fname = `noto-serif-sc-${b.weight}-${shard}.woff2`
  const res = await fetch(b.url)
  if (!res.ok) throw new Error(`woff2 fetch failed ${res.status}: ${b.url}`)
  writeFileSync(join(FONT_DIR, b.fname), Buffer.from(await res.arrayBuffer()))
}
const CONC = 16
for (let s = 0; s < blocks.length; s += CONC) {
  const batch = blocks.slice(s, s + CONC)
  await Promise.all(batch.map(download))
  process.stdout.write(`\r下载 ${Math.min(s + CONC, blocks.length)}/${blocks.length}`)
}
process.stdout.write('\n')

// 4. 生成本地 CSS（src 用 block 自己的 fname，weight 与文件一一对应）
let outCss = '/* Noto Serif SC 700/900 本地打包（分片，浏览器按 unicode-range 按需加载）——由 scripts/download-noto-serif.mjs 生成 */\n'
for (const b of blocks) {
  outCss += `@font-face {\n  font-family: 'Noto Serif SC';\n  font-style: normal;\n  font-weight: ${b.weight};\n  font-display: swap;\n  src: url('./${b.fname}') format('woff2');\n  unicode-range: ${b.range};\n}\n`
}
writeFileSync(join(FONT_DIR, 'noto-serif-sc.css'), outCss)

// 5. 汇总体积
const { execSync } = await import('node:child_process')
const total = execSync(`du -ch ${FONT_DIR}/noto-serif-sc-*.woff2 | tail -1`, { encoding: 'utf8' }).trim().split('\t')[0]
console.log(`\n完成：${blocks.length} 个分片 → ${FONT_DIR}/noto-serif-sc.css（总 ${total}）`)
