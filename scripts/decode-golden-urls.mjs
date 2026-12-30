#!/usr/bin/env node
// 批量解码金样集里的 Google News 跳转链接 → 直达原文。
// 根因：事件落库时存的是 news.google.com/rss/articles/... 跳转链接（未解码）
// 用户点开是聚合页而非精确原文，无法判断"URL 对不对"。用 resolveGoogleNewsUrl
// （legacy base64 快路径 + batchexecute 完整解码，带缓存）批量解码。
//
// 用法：node scripts/decode-golden-urls.mjs [golden-set-xxx.json]
// 输出：同路径 golden-set-xxx-decoded.json（URL 已解码），再由 build-golden-xlsx.py 生成 xlsx。
import { readFileSync, writeFileSync } from 'node:fs'
import { globSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveGoogleNewsUrl } from '../server/modules/collect/quotes.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const backupDir = join(__dirname, '..', 'backups')

let jsonPath = process.argv[2]
if (!jsonPath) {
  const files = globSync(join(backupDir, 'golden-set-*.json')).filter((f) => !f.includes('decoded'))
  if (!files.length) { console.error('找不到 golden-set json'); process.exit(1) }
  jsonPath = files[files.length - 1]
}

const data = JSON.parse(readFileSync(jsonPath, 'utf8'))
let decoded = 0
let kept = 0

// 串行解码（有 gnewsResolveCache，同 URL 只解一次；控制并发避免 Google 限流）
for (const item of data.items) {
  for (const s of item.sources ?? []) {
    if (!s.url || !s.url.includes('news.google.com')) { kept++; continue }
    const resolved = await resolveGoogleNewsUrl(s.url)
    if (resolved !== s.url && !resolved.includes('news.google.com')) {
      s.url = resolved
      decoded++
    } else {
      kept++
    }
  }
}

const outPath = jsonPath.replace('.json', '-decoded.json')
writeFileSync(outPath, JSON.stringify(data, null, 2))
console.log(`解码完成：${decoded} 条 URL → 直达原文，${kept} 条保持原样（非 Google 跳转或解码失败）`)
console.log(`输出：${outPath}`)
