#!/usr/bin/env node
// a 机检：`storySignature` 对 `GET /api/state?detail=omit` 变换的**不变性**。
//
// `storySignature` 决定哪些 story 会被 debounce 回传 POST /api/state。
// 服务端 `stripStoryDetailForClient` 摘掉 analysis / record 两段派生字段
// （价格预测已整套删除，forecast 不再被摘）。这些字段若参与签名，omit 成为默认后
// 全站签名会变化 → 回传风暴。护栏断言 = 对任一 story，sig(story) === sig(omit(story))。
//
// 零 LLM、零网络、零写盘：只 import 本地 `src/modules/present/lib/storySignature.ts`
// （Node 26 原生类型擦除）。
import { storySignature } from '../src/modules/present/lib/storySignature.ts'

function omitTransform(s) {
  const hasAnalysis = Object.prototype.hasOwnProperty.call(s, 'analysis')
  const hasRecord = Object.prototype.hasOwnProperty.call(s, 'record')
  if (!hasAnalysis && !hasRecord) return s
  const out = { ...s }
  if (hasAnalysis) delete out.analysis
  if (hasRecord) delete out.record
  return out
}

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
