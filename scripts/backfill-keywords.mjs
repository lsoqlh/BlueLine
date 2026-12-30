#!/usr/bin/env node
// keywords 回填：events.keywords 覆盖率极低（30/4173），导致结构化关键词去重
// （isDupByKeywords）近乎空转。本脚本只让 LLM 补 keywords 字段——不重生成事件、
// 不改 title/summary/tags/tickers，比 structureLayeredBackfill 重跑省一个数量级的
// token（后者要检索 + 全文事件结构化）。幂等、预算门控、可反复运行；每次只补
// 「keywords 为空」的事件，已补的自动跳过。
//
// 用法：
// node scripts/backfill-keywords.mjs # dry-run：列出待补数量与批量
// node scripts/backfill-keywords.mjs --yes # 执行（默认预算 ¥10 / 400 条）
//   node scripts/backfill-keywords.mjs --yes --limit=100 --budget-cny=5 --batch=20
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { recordLLMUsage, tokenCostCny } from '../server/shared/metering.mjs'
import { normalizeKeywords } from '../server/modules/process/util.mjs'
import { ACTION_VOCAB } from '../server/modules/present/actions.mjs'
import { COMMODITY_ENTITY_TERMS } from '../server/modules/process/ticker-entities.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverDir = join(__dirname, '../server')

// 与 server/shared/state-store.mjs 同款 .env 加载（不覆盖已有环境变量）；metering.mjs 顶层也已加载一次。
const envPath = join(serverDir, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

const arg = (name, def) => {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (!p) return def
  const v = p.slice(name.length + 3)
  return v === '' ? def : v
}
const yes = process.argv.includes('--yes')
const BATCH = Math.max(1, Math.min(40, Number(arg('batch', 20)) || 20))
const LIMIT = Math.max(0, Number(arg('limit', 400)) || 0)          // 0 = 不限
const BUDGET_CNY = Math.max(0, Number(arg('budget-cny', 10)) || 0) // 0 = 不限
const ACTIONS_LIST = ACTION_VOCAB.join(', ')
const SPOT_CODES = Object.keys(COMMODITY_ENTITY_TERMS).join(', ')

const db = new DatabaseSync(DB_FILE, { readOnly: !yes }) // dry-run 只读，绝不碰库
db.exec('PRAGMA busy_timeout=15000;')

const NO_KW = `(keywords IS NULL OR keywords='' OR keywords='null')`
const total = db.prepare(`SELECT count(*) n FROM events WHERE ${NO_KW}`).get().n
const rows = db.prepare(`
  SELECT id, title, summary FROM events
  WHERE ${NO_KW}
  ORDER BY date DESC, id DESC${LIMIT > 0 ? ` LIMIT ${LIMIT}` : ''}`).all()

console.log(`keywords 回填${yes ? '' : '（dry-run，加 --yes 执行）'}：本次 ${rows.length} 条 / 共 ${total} 条缺 keywords · 批大小 ${BATCH} · 预算 ¥${BUDGET_CNY || '不限'}`)
if (!rows.length) { console.log('无待补事件。'); process.exit(0) }
if (!yes) {
  const batches = Math.ceil(rows.length / BATCH)
  console.log(`预计 ${batches} 个批次（每批 ≤${BATCH} 条）LLM 调用${BUDGET_CNY > 0 ? `，单次运行预算 ¥${BUDGET_CNY} 用完即停（幂等续跑）` : ''}`)
  console.log('样例（date DESC，最新优先）：')
  for (const e of rows.slice(0, 3)) console.log(`  ${e.id} | ${String(e.title ?? '').slice(0, 60)}`)
  console.log('\ndry-run 未调用 LLM、未写入。加 --yes 执行。')
  process.exit(0)
}

const SYS = '你是金融新闻结构化助手。只输出 JSON。'
let runSpendCny = 0
function onUsage(provider, usage) {
  recordLLMUsage(provider, usage)
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 0)
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? 0)
  runSpendCny += tokenCostCny(provider, usage, input, output)
}
const overBudget = () => BUDGET_CNY > 0 && runSpendCny >= BUDGET_CNY

const upd = db.prepare(`UPDATE events SET keywords=?, updated_at=? WHERE id=? AND ${NO_KW}`)
const now = new Date().toISOString()
let filled = 0
let missed = 0

const prompt = (batch) => `以下是一组已入库新闻事件（id + 标题 + 摘要）。为每条事件输出去重用的结构化关键词 keywords，字段规则（与上线管线同口径）：
- actions：仅从封闭动词表选（小写不定式）：${ACTIONS_LIST}。可多选 ≤4，只选确有发生的动作。
- amounts：仅当标题/摘要里有明确「数字+币种」时输出：[{"value": 150000000, "currency": "USD", "raw": "原表述"}]，≤2。
- countries：ISO 3166 alpha-2 国家码（如 US / CN），≤4。
- entities：明确点名的私有公司/组织/人名（无股票代码者；上市公司别放这里），≤3，给原名。
- commodities：仅 SPOT-* 代码：${SPOT_CODES}，≤3。
稀疏即可、不确定的字段就省略，完全没有把握就 keywords 为 null；绝不编造。
事件：
${batch.map((e) => `id=${e.id}\n  标题=${String(e.title ?? '').slice(0, 200)}\n  摘要=${String(e.summary ?? '').slice(0, 300)}`).join('\n')}

只输出 JSON：{"events":[{"id":"...", "keywords": {...} | null}, ...]}，覆盖全部输入 id。`

for (let i = 0; i < rows.length; i += BATCH) {
  if (overBudget()) { console.log(`LLM 预算 ¥${BUDGET_CNY} 用完（已花 ¥${runSpendCny.toFixed(2)}），剩余 ${rows.length - i} 条下次再跑（幂等）`); break }
  const batch = rows.slice(i, i + BATCH)
  try {
    const out = await llmJSON(SYS, prompt(batch), undefined, { onUsage })
    const items = Array.isArray(out?.events) ? out.events : []
    const byId = new Map(items.filter((x) => x && typeof x.id === 'string').map((x) => [x.id, x]))
    for (let j = 0; j < batch.length; j++) {
      const e = batch[j]
      // LLM 偶发 id 拼错时按位置兜底（与 backfill-commodity-history.mjs 同口径）
      const row = byId.get(e.id) ?? items[j]
      const kw = normalizeKeywords(row?.keywords)
      if (!kw) { missed++; continue }
      filled++
      if (yes) upd.run(JSON.stringify(kw), now, e.id)
    }
    console.log(`[${Math.min(i + BATCH, rows.length)}/${rows.length}] 累计成功 ${filled}，未产出 ${missed}，累计 ¥${runSpendCny.toFixed(3)}`)
  } catch (err) {
    missed += batch.length
    console.log(`[${Math.min(i + BATCH, rows.length)}/${rows.length}] 批次失败（非致命）：${String(err?.message ?? err).slice(0, 120)}`)
  }
}

console.log(`\n完成：成功 ${filled}，失败/未产出 ${missed}，总花费 ¥${runSpendCny.toFixed(3)}。${yes ? '已写入' : 'dry-run 未写入（加 --yes 执行）'}`)
