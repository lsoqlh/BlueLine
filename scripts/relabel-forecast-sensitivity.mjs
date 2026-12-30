#!/usr/bin/env node
// 存量预测「生成时分类」LLM 重标 date_sensitivity（一次性，配额预算制）。
//
// 背景：给 forecast_events 加了 date_sensitivity 列（默认 date_sensitive）
// 存量 298 条 pending（kind='event' AND pred_type='result' AND verdict IS NULL）全部
// 默认归了 date_sensitive——但其中大量是「年底占位日期+
// 最终会不会」形态，本质是 date_insensitive。不重标的话，到 12-31 仍会按硬日期误判 miss。
//
// 本脚本只判 sensitivity、绝不重判 verdict：只 UPDATE forecast_events.date_sensitivity 列，
// 不动 JSON、不动 verdict、不动其他列。判据与 内联 prompt 相同（30 天推后测试）+ 正反例。
//
// 用法：
//   node scripts/relabel-forecast-sensitivity.mjs                    # dry-run：列出待重标 + 预估调用/成本
// node scripts/relabel-forecast-sensitivity.mjs --yes # 执行（默认预算 ¥5，每 条）
//   node scripts/relabel-forecast-sensitivity.mjs --yes --batch=40 --budget-cny=2 --force
//
// 幂等：已标为 date_insensitive 的行默认跳过；--force 全量重标（含已标过的）。
// 配额预算制：按实际 token 用量折算 CNY（口径与 server/shared/metering.mjs 一致），超 --budget-cny 即停。
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverDir = join(__dirname, '../server')

const yes = process.argv.includes('--yes')
const force = process.argv.includes('--force')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  return m ? Number(m.split('=')[1]) : dflt
}
const BATCH = Math.max(1, Math.floor(arg('batch', 50)))
const BUDGET_CNY = arg('budget-cny', 5)

// 与 server/shared/state-store.mjs 同款 .env 加载（不覆盖已有环境变量）
const envPath = join(serverDir, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

// 强制串行「DeepSeek 主 + Doubao 兜底」：LLM_PARALLEL=0 会让 llm.mjs 走
// callWithFailover('deepseek')（先 DeepSeek、失败才降级 Doubao），而不是两家轮询分摊。
// 必须在动态 import llm.mjs（→ limits.mjs 求值）之前设置才生效。
process.env.LLM_PARALLEL = '0'
const { llmJSON } = await import('../server/shared/llm.mjs')

// ── 计价常量（口径与 server/shared/metering.mjs 一致，仅 dry-run 预估与预算闸用）──────────
const USD_CNY = Number(process.env.BLUE_LINE_USD_CNY ?? 7.2)
const deepseekIsPro = /pro/i.test(process.env.DEEPSEEK_MODEL ?? 'deepseek-chat')
const DS_INPUT_HIT = Number(process.env.DEEPSEEK_INPUT_HIT_USD_PER_1M ?? (deepseekIsPro ? 0.003625 : 0.0028))
const DS_INPUT_MISS = Number(process.env.DEEPSEEK_INPUT_MISS_USD_PER_1M ?? process.env.DEEPSEEK_INPUT_USD_PER_1M ?? (deepseekIsPro ? 0.435 : 0.14))
const DS_OUTPUT = Number(process.env.DEEPSEEK_OUTPUT_USD_PER_1M ?? (deepseekIsPro ? 0.87 : 0.28))
const ARK_INPUT = Number(process.env.ARK_INPUT_CNY_PER_1M ?? 6)
const ARK_OUTPUT = Number(process.env.ARK_OUTPUT_CNY_PER_1M ?? 30)

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const today = new Date().toISOString().slice(0, 10)

// ── 待重标候选：kind='event' AND pred_type='result' AND verdict IS NULL ───────────
const all = db.prepare(`
  SELECT id, date, title, rationale, date_sensitivity
  FROM forecast_events
  WHERE kind='event' AND pred_type='result' AND verdict IS NULL
  ORDER BY date ASC, id ASC`).all()
// 幂等：已标为 date_insensitive 的行默认跳过（重跑不覆盖已判结果）；--force 全量重标。
const candidates = force ? all : all.filter((r) => r.date_sensitivity !== 'date_insensitive')
const skipped = all.length - candidates.length

const chunks = []
for (let i = 0; i < candidates.length; i += BATCH) chunks.push(candidates.slice(i, i + BATCH))

// ── prompt 与 cost 工具 ──────────────────────────────────────────────────────────
const SYSTEM = '你是财经与产业新闻分析师，负责把历史预测按"日期敏感性"分类。只输出 JSON。'

function buildUser(batch) {
  const lines = batch.map((r) => `${r.id}\t${r.date}\t${r.title}\t${r.rationale ?? ''}`)
  return [
    `今天是 ${today}。`,
    `以下是若干条已生成的「事件预测」。请你只判断每条预测的 date_sensitivity（日期敏感性）——绝不重判对错（verdict）、绝不修改预测内容或日期。`,
    ``,
    `判定标准（30 天推后测试）：把这条预测的日期往后推 30 天——`,
    `- 推后 30 天这条预测就没意义/不成立了 → date_sensitive（日期敏感：过了那个日期性质/市场影响就变）`,
    `- 推后 30 天仍然成立、仍然值得报 → date_insensitive（日期不敏感：关键是"最终会不会发生"）`,
    ``,
    `正反例：`,
    `- date_sensitive =「8/15 议息是否降息」「9/30 前是否停火」「财报是否预增」`,
    `- date_insensitive =「最终是否发布产品」「最终是否胜诉」「CEO 最终是否下台」`,
    ``,
    `特别注意：大量「2026-12-31 / 2027-06-30」这类年底/半年底占位日期 + "最终会不会"措辞的预测，本质是 date_insensitive（关键在"最终会不会发生"，不是那个具体日期本身）。`,
    ``,
    `预测列表（每行：id | 日期 | 标题 | 依据）：`,
    ...lines,
    ``,
    `输出 JSON：{"items": {"<id>": "date_sensitive" 或 "date_insensitive", ...}}，覆盖全部输入 id，不要遗漏、不要改 id、不要输出列表外的 id。`,
  ].join('\n')
}

// 从 OpenAI-compatible（DeepSeek）/ Anthropic（Doubao）usage 提取 token 数
function usageTokens(usage) {
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 0)
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? 0)
  const cacheHit = Number(usage?.prompt_cache_hit_tokens ?? 0)
  const cacheMiss = Number(usage?.prompt_cache_miss_tokens ?? Math.max(0, input - cacheHit))
  return { input, output, cacheHit, cacheMiss }
}

// 与 server/shared/metering.mjs tokenCostCny 同口径
function costCny(provider, t) {
  if (provider === 'deepseek') {
    const usd =
      (t.cacheHit / 1_000_000) * DS_INPUT_HIT +
      (t.cacheMiss / 1_000_000) * DS_INPUT_MISS +
      (t.output / 1_000_000) * DS_OUTPUT
    return usd * USD_CNY
  }
  return (t.input / 1_000_000) * ARK_INPUT + (t.output / 1_000_000) * ARK_OUTPUT
}

// dry-run 成本预估：按实际渲染出的 prompt 字符数估 token（中文 ~1.15 token/字符，留余量）
function estimate() {
  let inputChars = 0
  for (const b of chunks) inputChars += buildUser(b).length
  const inputTokens = Math.round(inputChars * 1.15)
  const outputTokens = candidates.length * 5 + chunks.length * 20
  const deepseekCny = (inputTokens / 1e6) * DS_INPUT_MISS * USD_CNY + (outputTokens / 1e6) * DS_OUTPUT * USD_CNY
  const doubaoCny = (inputTokens / 1e6) * ARK_INPUT + (outputTokens / 1e6) * ARK_OUTPUT
  return { inputTokens, outputTokens, deepseekCny, doubaoCny }
}

// ── dry-run：列出待重标 + 预估 ───────────────────────────────────────────────────
console.log(`待重标 ${candidates.length} 条${skipped ? `（另有 ${skipped} 条已标 date_insensitive，${force ? '--force 强制重标' : '已跳过'}）` : ''}`)
for (const r of candidates) {
  console.log(`  ${r.date} | ${(r.title ?? '').slice(0, 48)} | ${r.id}`)
}
const est = estimate()
console.log(`\n分 ${chunks.length} 批（每批 ${BATCH}）≈ ${chunks.length} 次 LLM 调用`)
console.log(`预估输入 ~${est.inputTokens} tokens，输出 ~${est.outputTokens} tokens`)
console.log(`预估成本：DeepSeek ¥${est.deepseekCny.toFixed(3)}（主）· Doubao ¥${est.doubaoCny.toFixed(3)}（兜底）· 本次预算 ¥${BUDGET_CNY}`)

if (!yes) {
  console.log(`\ndry-run（加 --yes 执行；实际以 DeepSeek 为主，失败才兜底 Doubao）`)
  process.exit(0)
}

if (!process.env.DEEPSEEK_API_KEY) {
  console.log('\nDEEPSEEK_API_KEY 未配置，无法执行 --yes（请先配好 server/.env）')
  process.exit(1)
}

// ── 执行：分批 LLM 判定 → 只写 date_sensitivity 列 ────────────────────────────────
const updateSens = db.prepare(`UPDATE forecast_events SET date_sensitivity=?, updated_at=? WHERE id=?`)
const nowIso = new Date().toISOString()
let spentCny = 0
let judged = 0, nSensitive = 0, nInsensitive = 0, unjudged = 0, failed = 0
const insensitiveOut = []

for (let i = 0; i < chunks.length; i++) {
  const batch = chunks[i]
  if (spentCny >= BUDGET_CNY) {
    console.log(`\n预算用完（已花 ¥${spentCny.toFixed(3)} ≥ ¥${BUDGET_CNY}），剩余 ${chunks.length - i} 批下次再跑（幂等）`)
    break
  }
  let out = null
  let servedBy = '?'
  try {
    out = await llmJSON(SYSTEM, buildUser(batch), null, {
      onUsage: (provider, usage) => {
        servedBy = provider
        const t = usageTokens(usage)
        spentCny += costCny(provider, t)
      },
    })
  } catch (err) {
    failed += batch.length
    console.log(`[批 ${i + 1}/${chunks.length}] 失败：${String(err?.message ?? err).slice(0, 120)}`)
    continue
  }
  const items = out?.items ?? {}
  let batchSensitive = 0, batchInsensitive = 0, batchUnjudged = 0
  for (const r of batch) {
    const v = items[r.id]
    const sens = v === 'date_insensitive' ? 'date_insensitive' : v === 'date_sensitive' ? 'date_sensitive' : null
    if (!sens) { unjudged++; batchUnjudged++; continue }
    judged++
    if (sens === 'date_insensitive') { nInsensitive++; batchInsensitive++ } else { nSensitive++; batchSensitive++ }
    if (sens !== r.date_sensitivity) {
      updateSens.run(sens, nowIso, r.id)
      if (sens === 'date_insensitive') insensitiveOut.push(r)
    }
  }
  console.log(`[批 ${i + 1}/${chunks.length}] ${batch.length} 条 → 日期敏感 ${batchSensitive} · 持续观察 ${batchInsensitive} · 未判 ${batchUnjudged}（${servedBy}）`)
}

// ── 汇总 ────────────────────────────────────────────────────────────────────────
console.log(`\n===== 重标汇总 =====`)
console.log(`判定 ${judged} 条 · 持续观察(date_insensitive) ${nInsensitive} · 日期敏感(date_sensitive) ${nSensitive} · 未返回 ${unjudged} · 批失败 ${failed}`)
console.log(`实际成本 ¥${spentCny.toFixed(3)}（预算 ¥${BUDGET_CNY}）`)
if (insensitiveOut.length) {
  console.log(`\n判为 date_insensitive（持续观察）的 ${insensitiveOut.length} 条（供审阅）：`)
  for (const r of insensitiveOut) {
    console.log(`  ${r.date} | ${(r.title ?? '').slice(0, 60)} | ${r.id}`)
  }
}
console.log(`\n${yes ? '已写入' : 'dry-run（加 --yes 执行）'}`)
