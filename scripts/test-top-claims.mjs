#!/usr/bin/env node
// 情景账本首屏「近期事件情景」选择口径单测（复核）
//
// 口径（src/modules/present/lib/topClaims.ts 单一实现）：未来日期（>= today）按日期升序优先；
// 仍未裁决的过期/长期观察情景按日期升序排在后面（不隐藏积压）；无日期归积压组。
// 本轮修的是：原实现全量按日期升序取前 3 ⇒ 「近期」位被更早日期占据（复核当次 11-09/11-16/11-20）。
//
// 纯函数、零 DB/零网/零 React；直接 import .ts（Node 26 类型擦除，同 test-portfolio-edge-surge 先例）。
// 运行：node scripts/test-top-claims.mjs   （exit 0 = 全过）

import { selectTopPendingClaims } from '../src/modules/present/lib/topClaims.ts'

let checks = 0
let failed = 0
const failures = []

function ok(cond, label, detail = '') {
  checks++
  if (!cond) { failed++; failures.push(label); console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`) }
}
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(a === e, label, `期望 ${e}，实际 ${a}`)
}

const TODAY = '2026-11-29'
const mk = (id, date, extra = {}) => ({ id, event: { date, verdict: null, predType: 'result', ...extra } })
const ids = (rows) => rows.map((r) => r.id)

// ① 未来优先（核心回归）：过去日期不得占据「近期」前三位。
eq(
  ids(selectTopPendingClaims([
    mk('past-1109', '2026-11-09'),
    mk('future-1210', '2026-12-10'),
    mk('future-1201', '2026-12-01'),
    mk('today', '2026-11-29'),
  ], { today: TODAY, macro: true, limit: 3 })),
  ['today', 'future-1201', 'future-1210'],
  '未来日期优先且升序',
)
eq(
  ids(selectTopPendingClaims([
    mk('past-a', '2026-11-09'),
    mk('past-b', '2026-11-16'),
    mk('future', '2026-12-05'),
  ], { today: TODAY, macro: true, limit: 2 })),
  ['future', 'past-a'],
  '修复前旧排序会让 11-09 置顶——本轮必须 future 在前',
)

// ② 全部过期：按日期升序保留积压（不隐藏、不置底丢失）。
eq(
  ids(selectTopPendingClaims([
    mk('p20', '2026-11-20'),
    mk('p09', '2026-11-09'),
    mk('p16', '2026-11-16'),
  ], { today: TODAY, macro: true, limit: 3 })),
  ['p09', 'p16', 'p20'],
  '全部过期时按日期升序（积压仍可见）',
)

// ③ 宏观排除日历事实；full 模式保留（既有口径不变）。
const rows = [mk('cal', '2026-12-02', { predType: 'calendar' }), mk('event', '2026-12-03')]
eq(ids(selectTopPendingClaims(rows, { today: TODAY, macro: true, limit: 3 })), ['event'], '宏观模式排除 calendar')
eq(ids(selectTopPendingClaims(rows, { today: TODAY, macro: false, limit: 3 })), ['cal', 'event'], 'full 模式保留 calendar（回滚口径）')

// ④ 已裁决条目永不进入。
eq(
  ids(selectTopPendingClaims([
    { id: 'judged', event: { date: '2026-12-01', verdict: { status: 'hit' }, predType: 'result' } },
    mk('pending', '2026-12-02'),
  ], { today: TODAY, macro: true, limit: 3 })),
  ['pending'],
  '已裁决条目排除',
)

// ⑤ 无日期的情景归积压组、排在未来之后；不因缺字段崩溃。
eq(
  ids(selectTopPendingClaims([
    { id: 'nodate', event: { verdict: null, predType: 'result' } },
    mk('future', '2026-12-04'),
  ], { today: TODAY, macro: true, limit: 3 })),
  ['future', 'nodate'],
  '无日期归积压组',
)
eq(ids(selectTopPendingClaims([{ id: 'x' }], { today: TODAY, macro: true, limit: 3 })), [], '缺 event 不崩且被跳过')

// ⑥ limit 边界 & 同日稳定序（同日期保持输入顺序）。
eq(ids(selectTopPendingClaims([mk('a', '2026-12-01'), mk('b', '2026-12-01')], { today: TODAY, macro: true, limit: 1 })), ['a'], 'limit 截断')
eq(ids(selectTopPendingClaims([mk('a', '2026-12-01'), mk('b', '2026-12-01')], { today: TODAY, macro: true, limit: 2 })), ['a', 'b'], '同日保持输入稳定序')
eq(selectTopPendingClaims([mk('a', '2026-12-01')], { today: TODAY, macro: true, limit: 0 }), [], 'limit=0 返回空')
eq(selectTopPendingClaims([mk('a', '2026-12-01')], { today: TODAY, macro: true, limit: -3 }), [], 'limit<0 返回空')

// ⑦ 负控：旧口径（全量按日期升序）会给出不同结果——证明用例能抓住回归。
const oldStyle = [
  mk('past-1109', '2026-11-09'),
  mk('future-1201', '2026-12-01'),
].sort((a, b) => String(a.event.date).localeCompare(String(b.event.date))).slice(0, 2).map((r) => r.id)
const newStyle = ids(selectTopPendingClaims([
  mk('past-1109', '2026-11-09'),
  mk('future-1201', '2026-12-01'),
], { today: TODAY, macro: true, limit: 2 }))
ok(JSON.stringify(oldStyle) !== JSON.stringify(newStyle), '负控：旧升序口径与修复后结果确实不同', `old=${JSON.stringify(oldStyle)} new=${JSON.stringify(newStyle)}`)

console.log(`\n近期事件情景选择口径：${checks - failed}/${checks} 项通过${failed ? `，${failed} 项失败` : ''}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log('  ·', f)
  process.exitCode = 1
} else {
  console.log('All top-claims checks passed')
}
