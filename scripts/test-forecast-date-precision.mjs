// 预测日期精度收敛单测（pipeline.mjs normalizeDatePrecision，修订）
//
// 背景（R2 盲测实锤 601728.SS）：预测卡标「持续观察 → 无固定日期不裁决」，而催化列表把同一条
// 写成「09/15 … 5 天后」——推理原文只说「9月」「9月下旬」。根因是 date_insensitive 行在生成侧
// 与复核降级侧都被强约束成 date_precision='day'，把 week/month 精度抹掉，展示层只能按日粒度读。
// 本次测锁死收敛口径（生成侧与复核侧共用同一函数，防口径分叉）。
// 用法：node scripts/test-forecast-date-precision.mjs
import assert from 'node:assert/strict'
import { normalizeDatePrecision } from '../server/pipeline.mjs'

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n    ${e.message}`)
  }
}

console.log('── B-3 预测日期精度收敛（normalizeDatePrecision 纯函数）──')
check('date_insensitive + month → 保留 month（旧行为：抹成 day，催化条按日倒计）', () => {
  assert.equal(normalizeDatePrecision('result', 'month'), 'month')
})
check('date_insensitive + week → 保留 week', () => {
  assert.equal(normalizeDatePrecision('result', 'week'), 'week')
})
check('calendar 强约束 day（已宣布日期必然精确）', () => {
  assert.equal(normalizeDatePrecision('calendar', 'month'), 'day')
  assert.equal(normalizeDatePrecision('calendar', 'week'), 'day')
  assert.equal(normalizeDatePrecision('calendar', 'day'), 'day')
})
check('day/缺失/非法值 → day（容错不放松语义）', () => {
  assert.equal(normalizeDatePrecision('result', 'day'), 'day')
  assert.equal(normalizeDatePrecision('result', undefined), 'day')
  assert.equal(normalizeDatePrecision('result', null), 'day')
  assert.equal(normalizeDatePrecision('result', '精确到日'), 'day')
  assert.equal(normalizeDatePrecision('result', 'MONTH'), 'day')
})

console.log(failures ? `\n✗ ${failures} 项失败` : '\n✓ 全部通过')
process.exit(failures ? 1 : 0)
