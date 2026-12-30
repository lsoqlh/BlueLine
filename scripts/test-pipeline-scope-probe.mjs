#!/usr/bin/env node
/*****
 * 作用域缺陷探针（零成本：不连库、不起服务、零 LLM、零网络）。
 *
 * 背景（审计）：`server/pipeline.mjs` 的 `runServerCron` 里，
 * `doneInBatch` 曾声明在选题分派链的 `else` 块内（原:892 `let doneInBatch = 0`），
 * 而收尾语句在**兄弟作用域**的 `finally`（原:1934）里读它 ⇒ 条件
 * （`progressForRun && onlyKind === 'stock'`，即「带 progressId 的 stock-only 运行」）
 * 成立时抛 `ReferenceError:doneInBatch is not defined`。抛点恰好排在
 * `drainPendingManualCron` 之前 ⇒ ① `stock-done` 进度永不到达；② 排队中的手动
 * cron 任务不被排空；③ 异常冒到调用方被记为「手动 cron 失败」，真实原因却是收尾语句
 * 的作用域错。定时器路径不传 progressId（progressForRun 为 null）故一直没爆。
 *
 * 本探针两部分：
 * A. 语义实证——`vm` 里跑与 pipeline **完全同构**的 `try { if{} else { let v = 0 } } finally { 读 v }`，
 * 证明 ①块内声明 + finally 引用 ⇒ ReferenceError；②提升到函数作用域 ⇒ 不抛且读到 0。
 * B. 结构回归守卫——直接读 `server/pipeline.mjs`，断言 `doneInBatch` 的声明
 * **不再**位于 try 内的块作用域（本轮修复前本项 FAIL，修复后 PASS）。
 *
 * 用法：node scripts/test-pipeline-scope-probe.mjs （退出码 0=全过，1=有失败） */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const PIPELINE = join(HERE, '..', 'server', 'pipeline.mjs')
const IDENT = 'doneInBatch'

let failed = 0
const pass = (name, detail = '') => console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
const fail = (name, detail = '') => { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }

/** 在独立 vm 上下文里跑一段源码，返回 { value } 或 { error }。 */
function run(src) {
  try {
    return { value: vm.runInNewContext(src) }
  } catch (err) {
    return { error: err }
  }
}

console.log('== A. 语义实证（与 pipeline 同构的嵌套）==')

// ① 与 pipeline 原缺陷同构：v 声明在 else 块内，finally 是它的兄弟作用域。
const BLOCK_SCOPED = `
(function runServerCron({ onlyKind, progressForRun }) {
  const emitted = []
  try {
    if (onlyKind !== 'stock') {
      emitted.push('non-stock')
    } else {
      let v = 0            // ← 原 :892 的块内声明
      v++                  // ← 原 :920 的循环内自增（作用域内，合法）
    }
    return emitted
  } finally {
    if (progressForRun && onlyKind === 'stock') emitted.push('stock-done:' + (v ?? 0))  // ← 原 :1934
  }
})({ onlyKind: 'stock', progressForRun: true })
`
const a1 = run(BLOCK_SCOPED)
// ⚠ 跨 realm：vm 内抛出的 ReferenceError 不是本 realm 的 ReferenceError 实例，故按 name 判。
if (a1.error?.name === 'ReferenceError') {
  pass('① 块内声明 + finally 引用 ⇒ ReferenceError', `ReferenceError: ${a1.error.message}`)
} else {
  fail('① 块内声明 + finally 引用 ⇒ ReferenceError', a1.error ? String(a1.error) : `未抛错，返回 ${JSON.stringify(a1.value)}`)
}

// ② 与本轮修法同构：v 提升到函数作用域（try 之前声明一次），finally 与 else 读到同一绑定。
const HOISTED = `
(function runServerCron({ onlyKind, progressForRun }) {
  let v = 0                // ← 修法：提到函数作用域，try 之前声明一次
  const emitted = []
  try {
    if (onlyKind !== 'stock') {
      emitted.push('non-stock')
    } else {
      v++                  // ← 原 :920：与 finally 读的是同一个绑定
    }
    return emitted
  } finally {
    if (progressForRun && onlyKind === 'stock') emitted.push('stock-done:' + (v ?? 0))
    emitted.push('drainPendingManualCron()')
  }
})({ onlyKind: 'stock', progressForRun: true })
`
const a2 = run(HOISTED)
const want = JSON.stringify(['stock-done:1', 'drainPendingManualCron()'])
if (a2.error) {
  fail('② 提升到函数作用域 ⇒ 不抛且读到正确值', `意外抛错：${a2.error}`)
} else if (JSON.stringify(a2.value) === want) {
  pass('② 提升到函数作用域 ⇒ 不抛且读到正确值', `emitted=${JSON.stringify(a2.value)}（stock-done 送达 + drain 被调用）`)
} else {
  fail('② 提升到函数作用域 ⇒ 不抛且读到正确值', `emitted=${JSON.stringify(a2.value)}，期望 ${want}`)
}

// ③ 反证「非 stock 分支」语义不变：不进入 else ⇒ 计数保持 0，且 :1934 条件为假故不外发。
const NON_STOCK = HOISTED.replace("({ onlyKind: 'stock', progressForRun: true })", "({ onlyKind: null, progressForRun: true })")
const a3 = run(NON_STOCK)
if (!a3.error && JSON.stringify(a3.value) === JSON.stringify(['non-stock', 'drainPendingManualCron()'])) {
  pass('③ 非 stock 分支语义不变', `emitted=${JSON.stringify(a3.value)}（不吐 stock-done）`)
} else {
  fail('③ 非 stock 分支语义不变', a3.error ? String(a3.error) : JSON.stringify(a3.value))
}

console.log('== B. 结构回归守卫（在真实 server/pipeline.mjs 上断言）==')
const lines = readFileSync(PIPELINE, 'utf8').split('\n')
const indentOf = (s) => s.match(/^[ \t]*/)[0].length

const declLines = []
const readLines = []
lines.forEach((l, i) => {
  const t = l.trim()
  if (new RegExp(`^(let|const|var)\\s+${IDENT}\\b`).test(t)) declLines.push(i + 1)
  // 只统计「读」：排除声明行与纯注释行
  if (new RegExp(`\\b${IDENT}\\b`).test(l) && !t.startsWith('//') && !t.startsWith('*') && !new RegExp(`^(let|const|var)\\s+${IDENT}\\b`).test(t)) readLines.push(i + 1)
})

if (declLines.length === 1) pass(`${IDENT} 恰好 1 处声明`, `line ${declLines[0]}`)
else fail(`${IDENT} 恰好 1 处声明`, `实际 ${declLines.length} 处：${declLines.join(', ')}`)

if (declLines.length === 1) {
  const declLine = declLines[0]
  const declIndent = indentOf(lines[declLine - 1])
  // 必须在**本函数**里定位 try：文件里另有多处 `  try {`（原裸正则误命中 :167）。
  const fnLine = lines.findIndex((l) => /^async function runServerCron\s*\(/.test(l)) + 1
  const tryLine = (fnLine ? lines.findIndex((l, i) => i + 1 > fnLine && /^ {2}try\s*\{\s*$/.test(l)) : -1) + 1
  // runServerCron 的 try 在函数体顶层（缩进 2）；finally(:1934) 缩进 4。
  // 声明必须落在该 try 之前（缩进 ≤ 2），否则它就在某个块作用域里，finally 解析不到。
  if (tryLine > 0 && declLine < tryLine && declIndent <= 2) {
    pass('声明位于该函数 try 之前（函数作用域）', `runServerCron@${fnLine}, decl line ${declLine} indent=${declIndent} < try line ${tryLine}`)
  } else {
    fail('声明位于该函数 try 之前（函数作用域）', `runServerCron@${fnLine}, decl line ${declLine} indent=${declIndent}, try line ${tryLine} — 声明在 try 内或缩进过深，finally 将解析不到`)
  }
  // 声明必须早于所有读取点（TDZ / 作用域可用性）。
  const earliestRead = Math.min(...readLines.filter((n) => n !== declLine))
  if (declLine < earliestRead) pass('声明早于全部读取点', `decl ${declLine} < 最早读 ${earliestRead}`)
  else fail('声明早于全部读取点', `decl ${declLine} >= 最早读 ${earliestRead}`)
}

// finally 收尾语句存在且读的就是这个标识符（防有人删掉 :1934 来「修」掉报错）。
const finallyRead = readLines.filter((n) => /phase:\s*'stock-done'/.test(lines[n - 1]))
if (finallyRead.length === 1 && new RegExp(`\\b${IDENT}\\b`).test(lines[finallyRead[0] - 1])) {
  pass("stock-done 收尾语句仍读该计数（未被删语句掩盖）", `line ${finallyRead[0]}`)
} else {
  fail('stock-done 收尾语句仍读该计数（未被删语句掩盖）', `命中 ${finallyRead.length} 处`)
}

console.log(failed ? `\n结果：${failed} 项 FAIL` : '\n结果：全部 PASS')
process.exit(failed ? 1 : 0)
