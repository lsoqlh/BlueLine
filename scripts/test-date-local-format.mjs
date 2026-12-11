#!/usr/bin/env node
// 日期展示回归：带时间的输入按读者本地时区取日，纯 YYYY-MM-DD 保留日历语义。
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const INSTANT = '2026-10-25T15:34:00.000Z'
const originalTZ = process.env.TZ
let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`✔ ${name}`)
}

const server = await createServer({
  root: REPO,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false },
})

try {
  const { fmtDateMD } = await server.ssrLoadModule('/src/modules/present/lib/dates.ts')
  assert.equal(typeof fmtDateMD, 'function')

  for (const [tz, expected] of [['UTC', '10/25'], ['Australia/Melbourne', '10/26']]) {
    check(`${tz}：ISO 字符串、Date 与时间戳都按本地时区显示 ${expected}`, () => {
      process.env.TZ = tz
      assert.equal(fmtDateMD(INSTANT), expected)
      assert.equal(fmtDateMD(new Date(INSTANT)), expected)
      assert.equal(fmtDateMD(Date.parse(INSTANT)), expected)
      assert.equal(fmtDateMD('2026-10-25 15:34:00.000Z'), expected)
      assert.equal(fmtDateMD('2026-10-25'), '10/25')
    })
  }

  check('非法与空输入不编造日期', () => {
    for (const value of [null, undefined, '', 'not-a-date', Number.NaN, new Date('invalid')]) {
      assert.equal(fmtDateMD(value), '')
    }
  })
} finally {
  if (originalTZ == null) delete process.env.TZ
  else process.env.TZ = originalTZ
  await server.close()
}

console.log(`DATE LOCAL FORMAT PASS (${passed}/${passed})`)
