#!/usr/bin/env node
// 宏观日历「产业/政策/调仓/中国数据」四类新增项的离线单测（信息补强 ③④）
// 零网络：只 import 种子与纯函数，不触发 FOMC 在线探测（探测失败会自然回退种子）。
//
// 断言：
//   ① 四类种子存在且字段合规（date/title/basis；rule/window 必须在标题里如实标注）
//   ② TYPE_ORDER 收录四类（排序优先级生效，不落到 -1 变 NaN）
//   ③ 窗口过滤：窗口外的事件不得出现、窗口内的必须出现
//   ④ 标注纪律：basis='rule' → 「（规则推算）」；'window' → 「（常规窗口）」；official → 不加后缀
//   ⑤ 关键事件在表：产业类关键事件（云栖/进博会/乌镇/医保窗口四选一，相对今天判定——
// 原钉死「云栖大会 」，该事件 起已滚出前瞻窗口，钉绝对日期 =
//      时间衰减型假红；种子表在 server/ 且本测试不碰，故在断言侧相对化）、
//      调仓类未来项、LPR（每月 20 日）、中国月度经济数据
// 产品模式在模块加载时固化；本进程固定测 macro，full 由下方独立子进程验证。
process.env.BLUE_LINE_PRODUCT_MODE = 'macro'
const { macroCalendarEvents } = await import('../server/modules/collect/macro-calendar.mjs')
const { execFileSync } = await import('node:child_process')

let fails = 0
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else { fails++; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

// 固定「今天」并注入日历函数，避免种子随真实日期滚出窗口而形成时间衰减型假红。
const NOW = Date.UTC(2026, 8, 22, 12)
const DAYS = 120
const res = await macroCalendarEvents({ db: null, days: DAYS, now: NOW })
const byType = (t) => res.events.filter((e) => e.type === t)
const titles = res.events.map((e) => `${e.date} ${e.title}`)
const today = new Date(NOW).toISOString().slice(0, 10)
const hi = new Date(NOW + DAYS * 86400000).toISOString().slice(0, 10)

console.log('[1] 四类种子在场且字段合规')
for (const t of ['industry', 'policy', 'rebalance', 'cnData']) {
  ok(`${t} 类有事件`, byType(t).length > 0, `${byType(t).length}`)
}
ok('每条都有 date/title/type/source', res.events.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.title && e.type && e.source))
ok('asof 使用同一个注入时钟', res.asof === new Date(NOW).toISOString(), res.asof)

console.log('[2] 固定窗口过滤')
ok('没有事件落在窗口之外', res.events.every((e) => e.date >= today && e.date <= hi), res.events.filter((e) => e.date < today || e.date > hi).map((e) => e.date).join(','))
ok('窗口内 industry 事件出现且均在窗内', byType('industry').length > 0 && byType('industry').every((e) => e.date >= today && e.date <= hi), byType('industry').map((e) => `${e.date} ${e.title}`).join(' | '))

console.log('[3] 标注纪律（rule/window 不得冒充官方）')
ok('规则推算项带「（规则推算）」', byType('rebalance').every((e) => e.title.includes('（规则推算）')), byType('rebalance').map((e) => e.title).join(' | '))
ok('常规窗口项带「（常规窗口）」', byType('industry').every((e) => e.title.includes('（常规窗口）')), byType('industry').map((e) => e.title).join(' | '))
ok('source 如实写「规则/惯例推算」（不写官方）', res.events.filter((e) => e.type === 'rebalance' || e.type === 'cnData').every((e) => e.source === '规则/惯例推算'))

console.log('[4] 关键事件在表')
ok('关键产业事件在表（云栖/进博会/乌镇/医保窗口之一）', titles.some((t) => ['云栖', '进博会', '乌镇', '医保'].some((k) => t.includes(k))), byType('industry').map((e) => `${e.date} ${e.title}`).join(' | '))
ok('调仓类未来项在表（MSCI 半年调 / 恒指季检生效）', titles.some((t) => t.includes('MSCI')) && titles.some((t) => t.includes('恒生指数季检')), byType('rebalance').map((e) => `${e.date} ${e.title}`).join(' | '))
ok('LPR 报价在表（每月 20 日）', byType('cnData').some((e) => e.title.includes('LPR') && e.date.endsWith('-20')), byType('cnData').map((e) => `${e.date} ${e.title}`).join(' | '))
ok('中国月度经济数据在表', byType('cnData').some((e) => e.title.includes('工业增加值')))

console.log('[5] macro 内容边界与排序')
ok('默认 macro 不显示交割日', byType('expiry').length === 0)
ok('默认 macro 不显示个股财报日', byType('earnings').length === 0)
ok('排序：2026-10-20 同日 cnData 在 policy 之前', (() => {
  const sameDay = res.events.filter((e) => e.date === '2026-10-20')
  const idx = sameDay.map((e) => e.type)
  return idx.length >= 2 && idx.indexOf('cnData') >= 0 && idx.indexOf('policy') >= 0 && idx.indexOf('cnData') < idx.indexOf('policy')
})(), JSON.stringify(res.events.filter((e) => e.date === '2026-10-20').map((e) => e.type)))

console.log('[6] full 回滚态恢复交割日（独立进程，不改生产默认）')
const moduleUrl = new URL('../server/modules/collect/macro-calendar.mjs', import.meta.url).href
const fullOut = execFileSync(process.execPath, ['--input-type=module', '-e', `
  const { macroCalendarEvents } = await import(${JSON.stringify(moduleUrl)});
  const result = await macroCalendarEvents({ db: null, days: ${DAYS}, now: ${NOW} });
  console.log(JSON.stringify(result));
`], {
  env: { ...process.env, BLUE_LINE_PRODUCT_MODE: 'full' },
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
})
const full = JSON.parse(fullOut.trim().split('\n').at(-1))
ok('full 恢复第三个周五交割日', full.events.some((e) => e.type === 'expiry'), full.events.filter((e) => e.type === 'expiry').map((e) => e.date).join(','))

console.log(fails ? `\nFAILED ${fails} 项` : '\nALL PASS（宏观日历类型、固定时钟与产品模式）')
process.exit(fails ? 1 : 0)
