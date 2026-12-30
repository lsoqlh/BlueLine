#!/usr/bin/env node
// a 机检：`storySignature` 对 `GET /api/state?detail=omit` 变换的**不变性**。
//
// `storySignature` 决定哪些 story 会被 debounce 回传 POST /api/state。
// 服务端 `stripStoryDetailForClient` 摘掉 analysis / record 两段派生字段
// （价格预测已整套删除，forecast 不再被摘）。这些字段若参与签名，omit 成为默认后
// 全站签名会变化 → 回传风暴。护栏断言 = 对任一 story，sig(story) === sig(omit(story))。
//
// 离线合成数据。直接调用服务端投影和前端补取函数，不打开数据库。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripStoryDetailForClient } from '../server/shared/db/access.mjs'
import { storySignature } from '../src/modules/present/lib/storySignature.ts'
import {
  applyStoryDetailOverrides, detailOverridesFromRecords, storyNeedsDetail, storyNeedsRecord,
} from '../src/modules/present/lib/storyDetail.ts'

function omitTransform(story) {
  return stripStoryDetailForClient({ stories: [story] }).stories[0]
}

const fixture = JSON.parse(readFileSync(new URL('./fixtures/omit-detail-equivalence.json', import.meta.url), 'utf8'))
assert.equal(fixture.synthetic, true)
const full = fixture.stories
const snapshot = structuredClone(full)
const { stories: omitted } = stripStoryDetailForClient(fixture)
assert.deepEqual(full, snapshot)
const details = new Map()
const records = { 'absent-story': { event: { pending: 99 } } }
const combinations = new Set()
for (const [i, story] of full.entries()) {
  const { analysis, record, ...rest } = story
  assert.deepEqual(omitted[i], rest)
  assert.equal(storySignature(story), storySignature(omitted[i]))
  assert.equal(storyNeedsDetail(story), !analysis || !record)
  assert.equal(storyNeedsRecord(story), !record)
  combinations.add([Boolean(analysis), Boolean(record)].join())
  if (record) records[story.id] = record
  details.set(story.id, { id: story.id, analysis, record })
}
assert.equal(combinations.size, 4, '需覆盖两段同时存在、各缺一段、两段均缺')
const original = structuredClone(omitted)
assert.deepEqual(applyStoryDetailOverrides(omitted, details), full)
const overrides = detailOverridesFromRecords({ records, totals: { pending: 999 } }, omitted)
assert.equal(overrides.has('absent-story'), false)
assert.deepEqual(applyStoryDetailOverrides(omitted, overrides), full.map(({ analysis, ...rest }) => rest))
assert.deepEqual(omitted, original)
console.log('ok  合成样本：详情补取、逐条记录、缺失字段、孤立记录、输入不变')

const ev = (id, date, title) => ({ id, date, title, summary: `${title} 摘要`, major: false, sourceIds: [], tags: [] })
const ANALYSIS = { at: '2026-09-10T00:00:00.000Z', summary: '基本面备忘录', sections: [{ key: 'a', title: '结论', text: '偏多' }] }
const RECORD = { event: { hit: 7, miss: 3, partial: 1, unverifiable: 0, pending: 2 } }
const FORECAST = { at: '2026-09-15T00:00:00.000Z', events: [{ id: 'f1', date: '2026-09-20', text: '铜价上行' }] }

const SAMPLES = [
  {
    label: '[1] analysis + record + forecast',
    expectStrip: ['analysis', 'record'],
    story: {
      id: 's-normal', kind: 'topic', title: '铜价专题', dek: '摘要', status: 'active', urgency: 3,
      tags: ['commodity'], events: [ev('e1', '2026-09-01', '铜矿减产')],
      lastRefreshed: 1758000000000, nextRefreshIn: 600,
      analysis: ANALYSIS, record: RECORD, forecast: FORECAST,
    },
  },
  {
    label: '[2] 只有 analysis/record（无 forecast）',
    expectStrip: ['analysis', 'record'],
    story: { id: 's-ce', kind: 'topic', title: '事件专题', dek: '', status: 'active', urgency: 2, tags: [], events: [ev('e1', '2026-09-02', '事件')], analysis: ANALYSIS, record: RECORD },
  },
  {
    label: '[3] 无派生段（零改动路径）',
    expectStrip: [],
    story: { id: 's-plain', kind: 'topic', title: '纯 story', dek: '', status: 'active', urgency: 1, tags: [], events: [ev('e1', '2026-09-03', '事件')], forecast: FORECAST },
  },
]

let fails = 0
const check = (group, name, cond, detail = '') => {
  if (cond) console.log(`  ok  [${group}] ${name}`)
  else { fails++; console.log(`  FAIL [${group}] ${name}${detail ? ` ｜ ${detail}` : ''}`) }
}
const diff = (a, b) => storySignature(a) !== storySignature(b)

console.log('[1] omit 不变性 + 剥离路径')
for (const s of SAMPLES) {
  const omit = omitTransform(s.story)
  const stripped = Object.keys(s.story).filter((k) => omit[k] === undefined && s.story[k] !== undefined)
  check('omit', `${s.label}：签名不变`, !diff(s.story, omit))
  check('omit', `${s.label}：剥离路径 = 声明`, JSON.stringify(stripped.sort()) === JSON.stringify(s.expectStrip.sort()),
    `实际[${stripped.join(',') || '无'}] / 声明[${s.expectStrip.join(',') || '无'}]`)
  const before = JSON.stringify(s.story)
  omitTransform(s.story)
  check('pure', `${s.label}：入参未被就地修改`, JSON.stringify(s.story) === before)
}

console.log('[2] 负控：内容变化必须改签名')
const s1 = SAMPLES[0].story
check('negctl', '只改 title → 签名必须不同', diff(s1, { ...s1, title: `${s1.title}（改）` }))
check('negctl', '只删一条 events → 签名必须不同', diff(s1, { ...s1, events: s1.events.slice(1) }))
check('negctl', '只改 forecast.at → 签名必须不同', diff(s1, { ...s1, forecast: { ...s1.forecast, at: '2027-01-01T00:00:00.000Z' } }))

console.log('[3] 排除项：派生内容变化不得改签名')
check('exclude', '改 analysis.summary → 签名必须相同', !diff(s1, { ...s1, analysis: { ...s1.analysis, summary: '改过的备忘录' } }))
check('exclude', '改 record.event.hit → 签名必须相同', !diff(s1, { ...s1, record: { event: { ...s1.record.event, hit: 999 } } }))
check('guard', '只改 nextRefreshIn → 签名必须相同', !diff(s1, { ...s1, nextRefreshIn: 12345 }))

console.log(fails ? `\n结果：${fails} 项失败（exit 1）` : '\n结果：全部通过')
process.exit(fails ? 1 : 0)
