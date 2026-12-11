#!/usr/bin/env node
// 今日市场环境（regime）离线单测（宏观内容补强 ②③；//同步）
// 零网络（注入式 fetchUst/now 缝 + series:[] 跳过远端序列）、零 LLM、零真实库（合成 SQLite）。
//
// 断言：
//   ① dirOf：带宽内为 flat（利率 0.05pp / 价格 0.5%）、null → flat
//   ② stanceOf：由序列的传导符号决定（利率上行=tightening、日元上行=easing 镜像）
//   ③ buildRegimeItem：d5Kind='abs' 与 'pct' 两种量纲；值/变化保留位数；dir/stance 派生
//   ④ buildRegimeSummary：净偏紧/净偏松/分歧/持平四种措辞 + 显著项排序 + 空输入诚实文案
//   ⑤ buildRegimePayload：四行固定顺序、coverage 静态集成状态（items 空仍 true）、行分组
//   ⑥ trendFromBars：abs 口径给绝对差、pct 口径给百分比；样本不足 → null
// ⑦ UST 缓存分级：成功 6h / 失败 5min（注入 fetchUst 计数 + now 推进）
// ⑧ 商品 96h 新鲜度上限：超龄剔除 + note 如实说明；行内全剔 → items 空、coverage 仍 true
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  dirOf, stanceOf, buildRegimeItem, buildRegimeSummary, buildRegimePayload, trendFromBars,
  pickTenorSeries, buildRatesAnchorPrompt, collectRegime, REGIME_UST,
  STANCE_BAND, REGIME_ROWS, REGIME_SERIES, COMMODITY_MAX_AGE_MS,
} from '../server/modules/collect/regime.mjs'

let fails = 0
const ok = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else { fails++; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

console.log('[1] dirOf')
ok('价格 +1% → up', dirOf(1, 'pct') === 'up')
ok('价格 +0.4% → flat（带宽内）', dirOf(0.4, 'pct') === 'flat')
ok('价格 -0.6% → down', dirOf(-0.6, 'pct') === 'down')
ok('利率 +0.03pp → flat（利率带宽 0.05）', dirOf(0.03, 'abs') === 'flat')
ok('利率 +0.12pp → up', dirOf(0.12, 'abs') === 'up')
ok('null → flat（不假装有方向）', dirOf(null, 'pct') === 'flat' && dirOf(NaN, 'abs') === 'flat')
ok('带宽常量与 spec 一致', STANCE_BAND.abs === 0.05 && STANCE_BAND.pct === 0.5)

console.log('[2] stanceOf')
// 利率条 起由 REGIME_UST（EODHD /ust/*）供数，不再走 Yahoo ^TNX
const rates = REGIME_UST.find((s) => s.tenor === '2Y')
const jpy = REGIME_SERIES.find((s) => s.symbol === 'JPY=X')
const hsi = REGIME_SERIES.find((s) => s.symbol === '^HSI')
ok('利率上行 = 偏紧 / 下行 = 偏松', stanceOf(rates, 'up') === 'tightening' && stanceOf(rates, 'down') === 'easing')
ok('日元上行（美元兑日元）= 偏松（镜像）', stanceOf(jpy, 'up') === 'easing' && stanceOf(jpy, 'down') === 'tightening')
ok('股指上行 = 偏松', stanceOf(hsi, 'up') === 'easing')
ok('无方向 → neutral', stanceOf(rates, 'flat') === 'neutral')

console.log('[3] buildRegimeItem')
const itAbs = buildRegimeItem(rates, { value: 4.9629998, d5: 0.1234, d20: 0.225, asof: '2026-09-21' })
ok('abs 量纲：值 3 位小数、变化 3 位（pp）', itAbs.value === 4.963 && itAbs.d5 === 0.123 && itAbs.d20 === 0.225, JSON.stringify(itAbs))
ok('abs：dir=up、stance=tightening、d5Kind 透传', itAbs.dir === 'up' && itAbs.stance === 'tightening' && itAbs.d5Kind === 'abs')
const itPct = buildRegimeItem(hsi, { value: 25102.44, d5: -3.31, d20: -1.6, asof: '2026-09-22' })
ok('pct 量纲：值 2 位、变化 2 位', itPct.value === 25102.44 && itPct.d5 === -3.31)
ok('pct：下行且 stance=tightening（股指跌=偏紧）', itPct.dir === 'down' && itPct.stance === 'tightening')
ok('缺失趋势 → value/d5 为 null、dir=flat（不冒充 0）', (() => {
  const x = buildRegimeItem(rates, {})
  return x.value === null && x.d5 === null && x.dir === 'flat'
})())

console.log('[4] buildRegimeSummary')
const mk = (name, d5, d5Kind, stance) => ({ name, d5, d5Kind, stance, dir: d5 > 0 ? 'up' : d5 < 0 ? 'down' : 'flat' })
const rowsTight = [{ key: 'rates', label: '利率', items: [mk('美债10年', 0.23, 'abs', 'tightening')] }, { key: 'fx', label: '美元与汇率', items: [mk('美元指数', 0.7, 'pct', 'tightening')] }]
ok('净偏紧：措辞 + 计数 + 显著项（pp/% 两种量纲各自带对单位）', (() => {
  const s = buildRegimeSummary(rowsTight)
  return s.startsWith('净偏紧（2 紧 / 0 松）') && s.includes('美债10年 +0.23pp') && s.includes('美元指数 +0.70%')
})(), buildRegimeSummary(rowsTight))
const rowsEase = [{ key: 'risk', label: '风险偏好', items: [mk('恒生指数', 1.4, 'pct', 'easing')] }]
ok('净偏松', buildRegimeSummary(rowsEase).startsWith('净偏松（0 紧 / 1 松）'))
const rowsEven = [{ key: 'a', label: 'a', items: [mk('x', 1, 'pct', 'tightening')] }, { key: 'b', label: 'b', items: [mk('y', 1, 'pct', 'easing')] }]
ok('紧松相等 → 多空分歧', buildRegimeSummary(rowsEven).startsWith('多空分歧（1 紧 / 1 松）'))
const rowsFlat = [{ key: 'a', label: 'a', items: [mk('x', 0, 'pct', 'neutral')] }]
ok('全部持平 → 全部持平（不硬造方向）', buildRegimeSummary(rowsFlat).includes('全部持平'))
ok('空输入 → 诚实文案（不写「净偏紧」）', buildRegimeSummary([]).includes('数据不足') && buildRegimeSummary(null).includes('数据不足'))

console.log('[5] buildRegimePayload')
const payload = buildRegimePayload({
  items: [
    { row: 'rates', ...buildRegimeItem(rates, { value: 4.963, d5: 0.123, d20: 0.225, asof: '2026-09-21' }) },
    { row: 'risk', ...buildRegimeItem(hsi, { value: 25102.44, d5: 1.2, d20: -1.6, asof: '2026-09-22' }) },
  ],
  asof: '2026-09-22',
})
ok('四行恒在且顺序固定 rates→fx→commodity→risk', payload.rows.map((r) => r.key).join(',') === 'rates,fx,commodity,risk' && payload.rows.length === REGIME_ROWS.length)
ok('coverage：静态集成状态（P0-2）——四行恒 true，与本轮 items 是否为空无关', payload.meta.coverage.rates === true && payload.meta.coverage.fx === true && payload.meta.coverage.commodity === true && payload.meta.coverage.risk === true, JSON.stringify(payload.meta.coverage))
ok('item 不带 row 字段（行分组后剥离）', payload.rows[0].items[0].row === undefined)
ok('asof 透传', payload.asof === '2026-09-22')
ok('summary 由行内容生成', payload.summary.includes('美债10年') || payload.summary.includes('恒生指数'))

console.log('[6] trendFromBars')
const bars = (vals) => vals.map((v, i) => ({ date: `2026-08-${String(i + 1).padStart(2, '0')}`, close: v }))
const flat = bars([...new Array(19).fill(100), 100, 100, 100, 100, 101])
const tPct = trendFromBars(flat, 'pct')
ok('pct 口径：5 日 ≈ +1%', tPct && Math.abs(tPct.d5 - 1) < 1e-9, JSON.stringify(tPct))
const tAbs = trendFromBars(flat, 'abs')
ok('abs 口径：5 日 = +1.00（绝对差，不是百分比）', tAbs && Math.abs(tAbs.d5 - 1) < 1e-9, JSON.stringify(tAbs))
ok('样本不足 → null（<2 根有效 bar）/ 2 根时 value 在、变化为 null（不编造）', trendFromBars(bars([1]), 'pct') === null && trendFromBars(null, 'pct') === null && (() => { const t = trendFromBars(bars([1, 2]), 'pct'); return t && t.value === 2 && t.d5 === null })())
ok('坏数据被过滤（非正/缺日期的 bar 不参与）', trendFromBars([{ date: '2026-08-01', close: 100 }, { date: 'bad', close: 200 }, { date: '2026-08-02', close: 0 }], 'pct') === null)

console.log('[7] 美债利率（EODHD /ust/* 长表：pickTenorSeries）')
// 2Y 给足 6 个交易日（d5 需要 6 根 bar——不足时 d5=null 是**正确**行为，见下方断言）
const ust = [
  { date: '2026-09-14', tenor: '2Y', rate: 4.60 },
  { date: '2026-09-15', tenor: '2Y', rate: 4.62 },
  { date: '2026-09-16', tenor: '2Y', rate: 4.70 },
  { date: '2026-09-17', tenor: '2Y', rate: 4.66 },
  { date: '2026-09-18', tenor: '2Y', rate: 4.65 },
  { date: '2026-09-21', tenor: '2Y', rate: 4.757 },
  { date: '2026-09-21', tenor: '10Y', rate: 2.62 },
  { date: '2026-09-18', tenor: '10Y', rate: 2.68 },
  { date: 'bad', tenor: '10Y', rate: 9 },
  { date: '2026-09-21', tenor: '10Y', rate: null },
]
const s10 = pickTenorSeries(ust, '10Y')
ok('只取指定期限、按日期升序', s10.length === 2 && s10[0].date === '2026-09-18' && s10[1].date === '2026-09-21', JSON.stringify(s10))
ok('坏行被剔除（坏日期/非数值）', s10.every((r) => Number.isFinite(r.close)))
ok('期限不存在 → 空数组', pickTenorSeries(ust, '30Y').length === 0 && pickTenorSeries(null, '2Y').length === 0)
ok('汇率/指数走 EODHD（避开 Yahoo 429）：CNH/JPY/HSI/GSPC 均有 eodhd 符号',
  ['CNH=X', 'JPY=X', '^HSI', '^GSPC'].every((sym) => Boolean(REGIME_SERIES.find((x) => x.symbol === sym)?.eodhd)))
ok('REGIME_UST 覆盖 10Y/2Y 名义与 10Y 实际（利率行全 EODHD 供数）', REGIME_UST.filter((x) => x.kind === 'nominal').length >= 2)
ok('REGIME_UST 覆盖 2Y 名义与 10Y 实际（短端 + 分母）', REGIME_UST.some((x) => x.kind === 'nominal' && x.tenor === '2Y') && REGIME_UST.some((x) => x.kind === 'real' && x.tenor === '10Y'))
const s2 = trendFromBars(pickTenorSeries(ust, '2Y'), 'abs')
ok('abs 口径：2Y 5 日变化 = 4.757−4.60 = +0.157pp（不是百分比）', s2 && Math.abs(s2.d5 - (4.757 - 4.60)) < 1e-9, JSON.stringify(s2))
ok('样本不足 5 日 → d5=null（不假装有值）', (() => { const t = trendFromBars(pickTenorSeries(ust, '10Y'), 'abs'); return t && t.value === 2.62 && t.d5 === null })())
ok('空汇率被拒绝（Number(null)=0 陷阱）', pickTenorSeries(ust, '10Y').every((r) => r.close > 0))

console.log('[8] 贴现率锚（buildRatesAnchorPrompt）')
const ratesRow = { key: 'rates', label: '利率', items: [
  { name: '美债10年', value: 4.968, unit: '%', d5: -0.028, d5Kind: 'abs', dir: 'flat', stance: 'neutral' },
  { name: '美债2年', value: 4.76, unit: '%', d5: 0.11, d5Kind: 'abs', dir: 'up', stance: 'tightening' },
  { name: '美债10年实际利率', value: 2.62, unit: '%', d5: 0.02, d5Kind: 'abs', dir: 'flat', stance: 'neutral' },
] }
const rp = buildRatesAnchorPrompt({ rows: [ratesRow] })
ok('含三档利率与 pp 单位', rp.includes('美债10年 4.97%') && rp.includes('美债2年 4.76%') && rp.includes('实际利率 2.62%') && rp.includes('+0.11pp'), rp.slice(0, 140))
ok('含久期纪律（实际利率→长久期承压）', rp.includes('实际利率') && rp.includes('久期') && rp.includes('分母'))
ok('无利率数据 → 空串（prompt 零字节变化）', buildRatesAnchorPrompt({ rows: [] }) === '' && buildRatesAnchorPrompt(null) === '')
ok('全为 null 的条目被跳过（不留空壳）', buildRatesAnchorPrompt({ rows: [{ key: 'rates', items: [{ name: 'x', value: null }] }] }) === '')

console.log('[9] UST 缓存分级（P1-3：成功 6h / 失败 5min；注入 fetchUst 计数 + now 推进）')
const T0 = Date.parse('2026-09-23T02:00:00Z')
const ustMeta = (kind) => [{ row: 'rates', kind, tenor: '10Y', name: `测试美债${kind}`, unit: '%', d5Kind: 'abs', stanceUp: 'tightening', stanceDown: 'easing' }]
const ustRows = Array.from({ length: 8 }, (_, i) => ({ date: `2026-09-${String(14 + i).padStart(2, '0')}`, tenor: '10Y', rate: 4.5 + i * 0.01 }))
{
  let calls = 0
  const fetchUst = async () => { calls++; return { ok: false, error: 'stub-429' } }
  const r1 = await collectRegime(null, { series: [], commodities: [], ust: ustMeta('t-fail'), fetchUst, now: T0 })
  ok('UST 失败 → 该条缺席 + note 列明', r1.rows.find((r) => r.key === 'rates').items.length === 0 && r1.meta.note.includes('t-fail:10Y'), r1.meta.note)
  await collectRegime(null, { series: [], commodities: [], ust: ustMeta('t-fail'), fetchUst, now: T0 + 4 * 60_000 })
  ok('失败快照 5 分钟内命中短缓存（不再打 EODHD）', calls === 1, `calls=${calls}`)
  await collectRegime(null, { series: [], commodities: [], ust: ustMeta('t-fail'), fetchUst, now: T0 + 6 * 60_000 })
  ok('失败快照 5 分钟后过期（自愈重试）', calls === 2, `calls=${calls}`)
}
{
  let calls = 0
  const fetchUst = async () => { calls++; return { ok: true, rows: ustRows } }
  const r1 = await collectRegime(null, { series: [], commodities: [], ust: ustMeta('t-ok'), fetchUst, now: T0 })
  ok('UST 成功 → 利率行有条目', r1.rows.find((r) => r.key === 'rates').items.length === 1)
  await collectRegime(null, { series: [], commodities: [], ust: ustMeta('t-ok'), fetchUst, now: T0 + 5 * 3600_000 })
  ok('成功快照 6h 内命中缓存', calls === 1, `calls=${calls}`)
  await collectRegime(null, { series: [], commodities: [], ust: ustMeta('t-ok'), fetchUst, now: T0 + 7 * 3600_000 })
  ok('成功快照 6h 后过期重取', calls === 2, `calls=${calls}`)
}

console.log('[10] 商品 96h 新鲜度上限（P1-4；合成 SQLite 的 commodity_market）')
const dir2 = mkdtempSync(join(tmpdir(), 'bl-regime-'))
const db2 = new DatabaseSync(join(dir2, 'test.sqlite'))
db2.exec(`CREATE TABLE commodity_market (symbol TEXT, kind TEXT, payload TEXT, fetched_at INTEGER, PRIMARY KEY (symbol, kind))`)
const nowMs = Date.now()
const dayMs = 24 * 3600_000
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10)
const spotBars = (endMs, days = 25) => JSON.stringify({ bars: Array.from({ length: days }, (_, i) => ({ date: isoDay(endMs - (days - 1 - i) * dayMs), price: 100 + i })) })
const insSpot = db2.prepare(`INSERT INTO commodity_market (symbol, kind, payload, fetched_at) VALUES (?,?,?,?)`)
insSpot.run('SPOT-AU', 'spot-daily', spotBars(nowMs), nowMs) // 新鲜（最后日期 = 今天）
insSpot.run('SPOT-OIL', 'spot-daily', spotBars(nowMs - 8 * dayMs), nowMs) // 数据陈旧 8 天（fetched_at 是新的——判的是数据日期）
ok('COMMODITY_MAX_AGE_MS = 96h（容忍周末/小长假）', COMMODITY_MAX_AGE_MS === 96 * 3600_000)
const r10 = await collectRegime(db2, { series: [], commodities: [
  { row: 'commodity', ref: 'SPOT-AU', name: '黄金', unit: '元/克', stanceUp: 'easing', stanceDown: 'tightening' },
  { row: 'commodity', ref: 'SPOT-OIL', name: '原油', unit: '美元/桶', stanceUp: 'tightening', stanceDown: 'easing' },
], ust: [], now: nowMs })
const commRow10 = r10.rows.find((r) => r.key === 'commodity')
ok('新鲜商品保留、超龄商品剔除', commRow10.items.length === 1 && commRow10.items[0].name === '黄金', JSON.stringify(commRow10.items.map((i) => i.name)))
ok('note 如实写「因陈旧剔除：原油(截至MM-DD)」', r10.meta.note === `因陈旧剔除：原油(截至${isoDay(nowMs - 8 * dayMs).slice(5)})`, r10.meta.note)
const r11 = await collectRegime(db2, { series: [], commodities: [
  { row: 'commodity', ref: 'SPOT-OIL', name: '原油', unit: '美元/桶', stanceUp: 'tightening', stanceDown: 'easing' },
], ust: [], now: nowMs })
const commRow11 = r11.rows.find((r) => r.key === 'commodity')
ok('行内全剔除 → items 空 + coverage 仍 true（P0-2 静态语义，前端走「暂时不可用」）', commRow11.items.length === 0 && r11.meta.coverage.commodity === true, JSON.stringify(r11.meta))
db2.close()
rmSync(dir2, { recursive: true, force: true })

console.log(fails ? `\nFAILED ${fails} 项` : '\nALL PASS（今日市场环境）')
process.exit(fails ? 1 : 0)
