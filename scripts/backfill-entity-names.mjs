#!/usr/bin/env node
// 实体名回填：动态证据字典（buildDynamicEntityTerms）的覆盖率取决于 entities.name/name_zh。
// 非白名单实体（persistStockEntity 只给白名单写名）名字为空时，LLM 事件打标无法验证，
// 只能按 llm-unverified 暂收。本脚本两轮补名：
//   1. Yahoo search → 英文名（name）
//   2. DeepSeek 批量 → 中文名（name_zh）——中文事件占多数，没有中文名则中文事件永远
//      无法通过证据裁决（LMT ↔ 洛克希德·马丁 这类正确链接会被误杀）
// 幂等，可反复运行；只补空缺，不覆盖已有名称。
//
// 用法：
//   node scripts/backfill-entity-names.mjs           # dry-run 预览
//   node scripts/backfill-entity-names.mjs --yes     # 执行
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { yahooShortName } from '../server/modules/collect/quotes.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { stripLegalSuffixes, normalizeEntity, isShortEntityKey } from '../server/modules/process/ticker-entities.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverDir = join(__dirname, '../server')
const dbPath = DB_FILE
const yes = process.argv.includes('--yes')

// 与 server/shared/state-store.mjs 同款 .env 加载（不覆盖已有环境变量）
const envPath = join(serverDir, '.env')
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

const db = new DatabaseSync(dbPath)
db.exec('PRAGMA busy_timeout=15000;')
const now = new Date().toISOString()

// ── 第零轮：清洗垃圾名（早期 Yahoo 回填无期权过滤，写入过期权合约名/澳股同名 FPO）──
const junkRows = db.prepare(`
  SELECT ref, name FROM entities
  WHERE name LIKE '% call' OR name LIKE '% put' OR name LIKE '%FPO%' OR name LIKE '%[%]%' OR LENGTH(name) > 40`).all()
const scrub = db.prepare(`UPDATE entities SET name=NULL, updated_at=? WHERE ref=?`)
for (const j of junkRows) {
  console.log(`  清洗 ${j.ref}: "${j.name}" → NULL`)
  if (yes) scrub.run(now, j.ref)
}
if (junkRows.length) console.log(`清洗轮：${junkRows.length} 个垃圾名`)
// name_zh 被早期轮次填成代码本身的（"F"→"F"）同样清洗：它不是名称，且会污染证据词表
const zhJunk = db.prepare(`SELECT ref, name_zh FROM entities WHERE name_zh = ref OR name_zh = ticker`).all()
const scrubZh = db.prepare(`UPDATE entities SET name_zh=NULL, updated_at=? WHERE ref=?`)
for (const j of zhJunk) {
  console.log(`  清洗 ${j.ref}: name_zh "${j.name_zh}" → NULL`)
  if (yes) scrubZh.run(now, j.ref)
}

// ── 第一轮：Yahoo 英文名 ─────────────────────────────────────────────────────
const nameless = db.prepare(`
  SELECT ref, ticker FROM entities
  WHERE (name IS NULL OR name='') AND (name_zh IS NULL OR name_zh='')
  ORDER BY tracked DESC, ref ASC`).all()
console.log(`缺名实体 ${nameless.length} 个，逐个查询 Yahoo…`)

const updName = db.prepare(`UPDATE entities SET name=?, updated_at=? WHERE ref=? AND (name IS NULL OR name='')`)
let filled = 0, missed = 0
for (const e of nameless) {
  const sym = e.ticker || e.ref
  let name = await yahooShortName(sym).catch(() => null)
  // Yahoo search 对 BRK.B 这类会返回期权合约名（"BRK.B Sep 2026 425.000 call"），过滤
  if (name && (/\b(call|put)\b/i.test(name) || /\d{4,}/.test(name) || name.length > 40)) name = null
  if (name) {
    filled++
    console.log(`  ${sym} → ${name}`)
    if (yes) updName.run(name, now, e.ref)
  } else {
    missed++
  }
  // 温和限速，避免触发 Yahoo 风控
  await new Promise((r) => setTimeout(r, 250))
}
console.log(`Yahoo 轮：补名 ${filled}，未解析 ${missed}`)

// ── 第二轮：英文裸品牌名补齐──────────────────────────────────────────
// Yahoo 回填的英文名常带法律后缀（"General Motors Company"/"BYD Co., Ltd."），
// 新闻正文总写裸名（"General Motors"/"BYD"）。把 name 剥法律后缀后的裸名写入
// aliases（若缺失），供 buildNameIndex/buildDynamicEntityTerms 证据匹配。幂等。
// 复用 ticker-entities.mjs 的 stripLegalSuffixes/normalizeEntity（与查表键同源，
// 保证「证据词 = 查表键」不漂移）。
const enBareRows = db.prepare(`SELECT ref, ticker, name, aliases FROM entities WHERE type='company' AND name IS NOT NULL AND name != ''`).all()
const parseAliases = (raw) => { try { const a = JSON.parse(raw ?? '[]'); return Array.isArray(a) ? a : [] } catch { return [] } }
const updAliasesBare = db.prepare(`UPDATE entities SET aliases=?, updated_at=? WHERE ref=?`)
let bareFilled = 0, bareCovered = 0, bareNoStrip = 0, bareShort = 0
for (const e of enBareRows) {
  if (/[一-鿿]/.test(e.name)) continue // 只处理英文名（中文名归 name_zh / DeepSeek 轮）
  const bare = stripLegalSuffixes(e.name)
  if (!bare) continue
  if (bare.toLowerCase() === e.name.toLowerCase()) { bareNoStrip++; continue } // 本来就裸名
  const bareNorm = normalizeEntity(bare)
  if (!bareNorm || isShortEntityKey(bareNorm)) { bareShort++; continue } // 剥后缀后过短（单字母等）不是有效证据词
  const sym = (e.ticker || e.ref).toUpperCase()
  if (bareNorm.replace(/[\s\p{P}\p{S}]+/gu, '').toUpperCase() === sym) continue // 裸名=代码，代码匹配由 base 规则负责
  const aliases = parseAliases(e.aliases)
  const covered = aliases.some((a) => normalizeEntity(a) === bareNorm)
  if (covered) { bareCovered++; continue }
  console.log(`  ${e.ticker || e.ref} → alias "${bare}"（剥自 "${e.name}"）`)
  bareFilled++
  if (yes) updAliasesBare.run(JSON.stringify([...aliases, bare]), now, e.ref)
}
console.log(`英文裸名轮：补 ${bareFilled}，已覆盖跳过 ${bareCovered}，本就裸名 ${bareNoStrip}，过短跳过 ${bareShort}`)

// ── 第三轮：DeepSeek 中文常用简称 → aliases（证据匹配的主战场）──────────────
// 目标不只是"缺中文名"的行：白名单里 name 直接是英文的（PDN.AX='Paladin Energy'）、
// 上一轮 LLM 把 name_zh 填成代码本身的（TEAM/LTBR）都算缺口。判据：名称+别名里
// 没有任何 CJK 词——中文事件对这样的实体永远无法通过证据裁决。
const hasCjk = (s) => typeof s === 'string' && /[一-鿿]/.test(s)
const rows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases FROM entities ORDER BY tracked DESC, ref ASC`).all()
const needZh = rows.filter((e) => {
  let aliases = []
  try { aliases = JSON.parse(e.aliases ?? '[]') } catch { aliases = [] }
  return !hasCjk(e.name) && !hasCjk(e.name_zh) && !aliases.some(hasCjk)
})
const apiKey = process.env.DEEPSEEK_API_KEY
if (!needZh.length) {
  console.log('中文名轮：无缺口')
} else if (!apiKey) {
  console.log(`中文名轮：${needZh.length} 个缺口，但 DEEPSEEK_API_KEY 未配置，跳过`)
} else {
  console.log(`中文名轮：${needZh.length} 个实体无 CJK 名称，批量问 DeepSeek…`)
  const list = needZh.map((e) => `${e.ticker || e.ref}${e.name ? ` (${e.name})` : ''}`).join('\n')
  const res = await fetch(`${process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com'}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是金融数据助手。只输出 JSON。' },
        { role: 'user', content: `以下是股票代码（括号内为英文名，如有）。给出每个公司在中国大陆财经媒体里最常用的中文简称（2-6 字，如 Berkshire Hathaway→伯克希尔、Lockheed Martin→洛克希德·马丁、Paladin Energy→帕拉丁能源；不要带"A类/B类"等股本结构后缀；ETF/基金给中文全称；实在没有通行中文名就给公司英文简称，绝不要只回代码）。输出 JSON：{"names": {"代码": "名称", ...}}，覆盖全部输入代码。\n\n${list}` },
      ],
    }),
  })
  const out = await res.json().catch(() => null)
  let names = {}
  try { names = JSON.parse(out?.choices?.[0]?.message?.content ?? '{}')?.names ?? {} } catch { names = {} }
  const getAliases = db.prepare(`SELECT aliases FROM entities WHERE ref=?`)
  const updAliases = db.prepare(`UPDATE entities SET aliases=?, name_zh=CASE WHEN name_zh IS NULL OR name_zh='' OR name_zh=ref THEN ? ELSE name_zh END, updated_at=? WHERE ref=?`)
  let zhFilled = 0
  for (const e of needZh) {
    const zh = names[e.ticker || e.ref]
    if (typeof zh !== 'string' || !zh.trim() || zh.trim() === (e.ticker || e.ref)) continue
    const cur = JSON.parse(getAliases.get(e.ref)?.aliases ?? '[]')
    if (!cur.includes(zh.trim())) cur.push(zh.trim())
    zhFilled++
    console.log(`  ${e.ticker || e.ref} → ${zh.trim()}`)
    if (yes) updAliases.run(JSON.stringify(cur), hasCjk(zh) ? zh.trim() : null, now, e.ref)
  }
  console.log(`中文名轮：补 ${zhFilled}/${needZh.length}`)
}

console.log(`\n${yes ? '已写入' : 'dry-run（加 --yes 执行）'}`)
