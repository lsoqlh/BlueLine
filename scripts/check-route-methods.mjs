#!/usr/bin/env node
// 路由 method 声明表 ↔ 实际路由字面量 的机检。
//
// 背景（真缺陷，非理论风险）：`server/index.mjs` 的路由是手写 `if (pathname === '<路径>')`
// 串，method 只写在条件里（`&& req.method === 'GET'`）。一旦新增路由忘了在 的
// `ROUTE_METHODS` 表里声明，那条路由就**不在 method 守卫的覆盖范围内**——它不会 405，
// 而是继续"任意动词都放行"，症状与本次要治的缺陷一模一样（`PUT /api/health` → 200）。
// 这是**静默**的：没有报错、没有告警，只有下次有人拿 PUT/DELETE 试探时才暴露。
//
// 本脚本只做一件事：**从源码抽出路由判据里的路径字面量，与声明表的键集合求差。**
//   · 抽出：`pathname === '<路径>'`（精确键）与 `pathname.startsWith('<路径>')`（前缀键）
//   · 差集 = 抽到但**未声明**的路径 → 打印清单 + **exit 1**
//   · 差集为空 → 打印「已声明 N 条 / 未声明 0 条」+ exit 0
//
// ⚠ **HEAD 不进声明表，它在守卫处派生**（修 把 HEAD 打成 405 的对外回归）
// `server/index.mjs` 的守卫对「声明集合含 GET」的路由**同时允许 HEAD**（RFC 9110）
// 那是**判定规则**、不是新的声明 ⇒ 本表与判据都不动：本脚本没有 HEAD 概念，也不会因为某条
// 路由没写 'HEAD' 而判红。要验 HEAD 的真实行为请打真端点（`curl -I /api/live` → 200），
// **别在表里补一行 'HEAD'**——那会让表与「按实测调用点声明」这条口径漂移（守则里的派生
// 判定已经覆盖它，表里再写一遍是第二个真源）。回归记录见
// 声明表里"多出来的键"（声明了但源码无对应字面量）**只告警不判红**：可能是路由刚被删、
// 表还没跟着删（陈旧声明无害：未命中的 pathname 走不到守卫分支）。方向偏保守是有意的——
// 判红只留给"实际路由没被守卫覆盖"这个真风险。
//
// ⚠ **本脚本自带负控（自检）**：每次运行都会在内存里**故意从键集合删掉一条已知路由**
// （默认 `/api/health`），断言"该条必被判为未声明"。若自检不通过（= 比较逻辑写坏了、
// 正则没抽到东西、集合空转），**exit 1**——用一个必然失败的场景证明比较不是空转，
// 而不是只声明"脚本会检查"。没有这一步，"未声明 0 条"可能只是"什么都没抽到"。
//
// 用法：
//   node scripts/check-route-methods.mjs          # 正常机检
//   node scripts/check-route-methods.mjs --verbose # 额外列出每条路由的声明动词
//
// 边界：本脚本**只读**源码做文本分析，不 import `server/index.mjs`（import 会真的起服务、
// 监听端口并开 cron——机检绝不能有这种副作用）。判据因此是文本级的：改路由写法
// （比如换成正则匹配、路由表驱动）会让抽取落空，届时本脚本会以「抽到 0 条」自检失败**报红**
// 而不是静默通过。

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(ROOT, 'server', 'index.mjs')
const VERBOSE = process.argv.includes('--verbose')

let src
try {
  src = readFileSync(TARGET, 'utf8')
} catch (err) {
  console.error(`✗ 读不到 ${TARGET}：${err?.message ?? err}`)
  process.exit(1)
}

/** 整行注释剥掉（只剥"行首即 //"的整行，不做通用注释剥离——不冒险动字符串内容）。 */
function stripFullLineComments(source) {
  return source
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
}

/**
 * 抽取路由判据里的路径字面量。
 * 只看 `/` 开头的字符串（路径），且**只认裸字面量**：`pathname.startsWith(key)`（变量）
 * 有意不算——它是守卫自己的实现代码，不是路由声明。
 */
function extractRouteLiterals(source) {
  const code = stripFullLineComments(source)
  const exact = new Map() // path -> [行号…]
  const prefix = new Map()
  const lines = code.split('\n')
  lines.forEach((line, i) => {
    const lineNo = i + 1
    for (const m of line.matchAll(/pathname\s*===\s*(['"])(\/[^'"]*)\1/g)) {
      if (!exact.has(m[2])) exact.set(m[2], [])
      exact.get(m[2]).push(lineNo)
    }
    for (const m of line.matchAll(/pathname\.startsWith\(\s*(['"])(\/[^'"]*)\1\s*\)/g)) {
      if (!prefix.has(m[2])) prefix.set(m[2], [])
      prefix.get(m[2]).push(lineNo)
    }
  })
  return { exact, prefix }
}

/***
 * 解析 `const ROUTE_METHODS = { ... }` 文本块 → Map(path -> ['GET',…])。
 * 逐行匹配 `'<路径>':['A','B'],`（表内每条声明独占一行，是本仓的书写约定）。
 * 重复键**必须报错**：JS 对象字面量里重复键会静默覆盖前一条，文本解析是唯一能发现它的地方。 */
function parseRouteMethods(source) {
  const start = source.indexOf('const ROUTE_METHODS = {')
  if (start < 0) throw new Error('源码里找不到 `const ROUTE_METHODS = {`（声明表被改名或删除？机检判据依赖它）')
  const end = source.indexOf('\n}', start)
  if (end < 0) throw new Error('ROUTE_METHODS 对象字面量没有找到结束行')
  const block = source.slice(start, end)
  const table = new Map()
  const duplicates = []
  let declaredLines = 0
  for (const rawLine of block.split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '') // 行尾注释（表内注释不含引号路径，安全）
    const m = line.match(/^\s*(['"])(\/[^'"]*)\1\s*:\s*\[([^\]]*)\]\s*,?\s*$/)
    if (!m) continue
    const path = m[2]
    const methods = m[3]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
    if (table.has(path)) {
      duplicates.push(path)
      continue
    }
    table.set(path, methods)
  }
  return { table, duplicates }
}

function diff(literalSet, declaredSet) {
  const missing = [...literalSet].filter((p) => !declaredSet.has(p))
  const extra = [...declaredSet].filter((p) => !literalSet.has(p))
  return { missing, extra }
}

let parsed
let lits
try {
  parsed = parseRouteMethods(src)
  lits = extractRouteLiterals(src)
} catch (err) {
  console.error(`✗ 机检自身失败：${err?.message ?? err}`)
  process.exit(1)
}

const { table, duplicates } = parsed
const declared = new Set(table.keys())
const literalPaths = new Set([...lits.exact.keys(), ...lits.prefix.keys()])
const routeOccurrences = [...lits.exact.values(), ...lits.prefix.values()].reduce((n, a) => n + a.length, 0)

// ── 结构自检：表自身的形态约定（前缀键必须以 '/' 结尾；动词非空）─────────────────
const shapeErrors = []
for (const [path, methods] of table) {
  if (methods.length === 0) shapeErrors.push(`'${path}' 声明了空动词集合（该路径会被判成任何 method 都 405）`)
  if (path.endsWith('/') && !lits.prefix.has(path) && lits.exact.has(path)) {
    shapeErrors.push(`'${path}' 以 '/' 结尾（= 前缀键形态）但源码里是 ` + '`pathname ===` 精确判据，两者不匹配')
  }
  if (!path.endsWith('/') && lits.prefix.has(path)) {
    shapeErrors.push(`'${path}' 在源码里是 ` + '`pathname.startsWith` 前缀判据，必须写成以 \'/\' 结尾的前缀键')
  }
  if (methods.some((m) => m !== m.toUpperCase())) shapeErrors.push(`'${path}' 的动词必须大写：${methods.join(', ')}`)
}

// ── 负控自检（关键：证明比较逻辑不是空转）─────────────────────────────────────
// 每题必跑：从键集合里删掉一条**确实存在于源码**的路由，断言它必被判成"未声明"。
// 期望值取自源码字面量本身（不硬编码），所以路由被重命名后自检依然成立。
const NEG_CTL_CANDIDATES = ['/api/health', '/api/state']
const negCtlProbe = NEG_CTL_CANDIDATES.find((p) => literalPaths.has(p) && declared.has(p))
  ?? [...literalPaths].find((p) => declared.has(p))
let negCtlOk = false
let negCtlDetail = ''
if (!negCtlProbe) {
  negCtlDetail = '抽不到任何"既在源码、又在声明表"的路径——抽取或解析失效'
} else {
  const mutated = new Set(declared)
  mutated.delete(negCtlProbe)
  const r = diff(literalPaths, mutated)
  negCtlOk = r.missing.includes(negCtlProbe)
  negCtlDetail = `临时删除 '${negCtlProbe}' → 判为未声明 ${r.missing.includes(negCtlProbe) ? '✓' : '✗'}（缺失 ${r.missing.length} 条）`
}

const { missing, extra } = diff(literalPaths, declared)

if (VERBOSE) {
  console.log(`路由声明表（${declared.size} 条）：`)
  for (const [path, methods] of table) console.log(`  ${path.padEnd(38)} ${methods.join(', ')}`)
  console.log('')
}

console.log(`路由字面量：${routeOccurrences} 处（去重 ${literalPaths.size} 条 = 精确 ${lits.exact.size} + 前缀 ${lits.prefix.size}）`)
console.log(`负控自检：${negCtlDetail}`)

let failed = false

if (!negCtlOk) {
  console.error('✗ 负控自检失败：比较逻辑或抽取失效（"未声明 0 条"不可信）')
  failed = true
}
if (duplicates.length) {
  console.error(`✗ ROUTE_METHODS 有重复键（JS 后者静默覆盖前者，必为手误）：${duplicates.map((d) => `'${d}'`).join(', ')}`)
  failed = true
}
if (shapeErrors.length) {
  console.error('✗ 声明表形态错误：')
  for (const e of shapeErrors) console.error(`   · ${e}`)
  failed = true
}
// 抽取完全落空 = 判据失效（例如路由改成正则/表驱动写法），必须报红而不是"0 条未声明"。
if (literalPaths.size === 0) {
  console.error('✗ 一个路由字面量都没抽到——抽取正则与实际路由写法已脱节，机检失效')
  failed = true
}

if (missing.length) {
  console.error(`✗ 未声明 ${missing.length} 条（有实际路由但 ROUTE_METHODS 里没有 → 这些路由不受 method 守卫覆盖）：`)
  for (const p of missing) {
    const where = lits.exact.has(p) ? `精确判据 @ ${TARGET}:${lits.exact.get(p).join(',')}` : `前缀判据 @ ${TARGET}:${lits.prefix.get(p).join(',')}`
    console.error(`   · ${p}   （${where}）`)
  }
  console.error('   修法：在 server/index.mjs 的 ROUTE_METHODS 里补上该路径 + 实际在用的动词。')
  failed = true
}

if (extra.length) {
  console.warn(`⚠ 声明了 ${extra.length} 条但源码里找不到对应路由判据（陈旧声明，不判红）：${extra.map((p) => `'${p}'`).join(', ')}`)
}

if (failed) process.exit(1)

console.log(`已声明 ${declared.size} 条 / 未声明 0 条`)
