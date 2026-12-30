#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const envFiles = [
  join(root, '.env'),
  join(root, 'server', '.env'),
]

for (const file of envFiles) {
  if (!existsSync(file)) continue
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

const key = process.env.ARK_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN ?? ''
// ⚠ 端点路径真源 = `server/shared/llm.mjs` 的 `cfg().arkBase`（文本走 Anthropic 兼容，
// 本脚本拼 `${base}/v1/messages`，与 llm.mjs 的 doubaoOnce 同形状）。**正确值 =
// `https://ark.cn-beijing.volces.com/api/plan`**；旧默认 `/api/compatible` 是**错的**，
// 实测返回 **401 AuthenticationError（不是 404）**，与「key 无效」的响应无法区分——
// 该错误默认值在 llm.mjs 里曾让 Doubao 兜底自 起静默失效一个月
// （修）；本脚本是同一错误的第二处残留，同期修正。
// 改动前请实测，勿凭文档直觉回填旧路径。
const base = (process.env.ARK_BASE_URL ?? 'https://ark.cn-beijing.volces.com/api/plan').replace(/\/$/, '')
const model = process.env.ARK_MODEL ?? 'doubao-seed-evolving'

if (!key) {
  console.error('ARK_API_KEY is not configured.')
  process.exit(1)
}

const res = await fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
  },
  body: JSON.stringify({
    model,
    max_tokens: 32,
    system: 'Reply with JSON only.',
    messages: [{ role: 'user', content: 'Return {"ok":true}.' }],
  }),
})

const text = await res.text()
console.log(JSON.stringify({
  ok: res.ok,
  status: res.status,
  model,
  bodyPreview: text.slice(0, 300),
}, null, 2))

if (!res.ok) process.exit(1)
