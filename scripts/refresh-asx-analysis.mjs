#!/usr/bin/env node
// 一次性：为全部 ASX 个股（.AX）生成基本面分析 + 刷新 AI 预测。
// 用法：node scripts/refresh-asx-analysis.mjs [--base https://example.com] [--suffix .AX]
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const envPath = join(__dirname, '../server/.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : dflt
}
const BASE = arg('base', 'https://example.com').replace(/\/$/, '')
const SUFFIX = arg('suffix', '.AX')
const TOKEN = process.env.ADMIN_TOKEN ?? ''
if (!TOKEN) { console.error('server/.env 里没有 ADMIN_TOKEN'); process.exit(1) }
const H = { 'Content-Type': 'application/json', 'x-admin-token': TOKEN }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const state = await (await fetch(`${BASE}/api/state`)).json()
const stocks = (state.stories ?? []).filter((s) => s.kind === 'stock' && (s.tickers?.[0] ?? '').endsWith(SUFFIX) && (s.events?.length ?? 0) >= 1)
console.log(`ASX（${SUFFIX}）个股 ${stocks.length} 只，逐只生成基本面分析 + 刷新预测…`)

let ok = 0, failed = 0
for (const s of stocks) {
  const label = s.title.slice(0, 26)
  try {
    const ar = await fetch(`${BASE}/api/story/analysis`, { method: 'POST', headers: H, body: JSON.stringify({ storyId: s.id }) })
    const aOut = await ar.json().catch(() => null)
    const aOk = ar.ok && aOut?.analysis
    const fr = await fetch(`${BASE}/api/story/forecast`, { method: 'POST', headers: H, body: JSON.stringify({ storyId: s.id }) })
    const fOut = await fr.json().catch(() => null)
    console.log(`  ${aOk ? '✓分析' : '✗分析'} ${fr.ok ? `✓预测(${fOut?.forecast?.events?.length ?? 0})` : '✗预测'} ${label}`)
    if (aOk && fr.ok) ok++; else failed++
  } catch (err) {
    failed++
    console.log(`  ✗✗ ${label} → ${err.message}`)
  }
  await sleep(1200) // 温和节奏，避免打满并发闸
}
console.log(`\n完成：成功 ${ok}，失败 ${failed}`)
