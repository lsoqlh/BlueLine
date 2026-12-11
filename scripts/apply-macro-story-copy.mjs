#!/usr/bin/env node
// 保留专题的去价格化文案。
//
// 范围：4 个改写 IDX（DXY/US10Y/USDCNY/USDJPY）+ 20 个商品专题。
// 8 个下线 IDX 不动（软隐藏，历史保留；不出现在 API/页面）。
// 只改 stories.title/dek/query/query_en；不动事件、不动 forecast、不动 tags。
//
// 用法：
//   node scripts/apply-macro-story-copy.mjs            # dry-run（默认，只打印 diff）
//   node scripts/apply-macro-story-copy.mjs --apply --yes  # 备份 DB 后写入
//
// 安全：dry-run 只读；apply 前 copyFileSync 备份；单事务。

import { copyFileSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_PATH = process.env.BLUE_LINE_COPY_DB || join(__dirname, '..', 'server', 'blueline.sqlite')
const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const dryRun = !args.has('apply')
const confirmed = args.get('yes') === 'true'

// 与 既定 表格同源；dek/query 由人工改写，避免“价格/涨跌/收益率/目标价/买卖/仓位”等红线词。
const COPY = {
  'IDX-DXY': {
    title: '美联储政策与美元流动性',
    dek: '美联储政策、美元流动性与主要央行政策分化的完整事件时间线（只收政策与流动性事实）。',
    query: '美联储 美元流动性 货币政策',
    queryEn: 'Fed dollar liquidity monetary policy',
  },
  'IDX-US10Y': {
    title: '美联储政策与政策利率路径',
    dek: '美联储政策利率路径、通胀与就业数据的完整事件时间线（只收政策利率事实）。',
    query: '美联储 政策利率 通胀',
    queryEn: 'Fed policy rate inflation',
  },
  'IDX-USDCNY': {
    title: '人民币汇率政策与形成机制',
    dek: '人民币汇率政策、形成机制与跨境使用的事实时间线。',
    query: '人民币 汇率政策 形成机制',
    queryEn: 'yuan exchange rate policy',
  },
  'IDX-USDJPY': {
    title: '日本央行政策与日元流动性',
    dek: '日本央行政策、日元流动性与美日政策分化的事实时间线。',
    query: '日本央行 日元 货币政策',
    queryEn: 'BOJ yen monetary policy',
  },
  'commodity-SPOT-OIL': {
    title: '原油：地缘冲突与 OPEC+ 产量政策',
    dek: 'OPEC+ 产量政策、地缘冲突与航运扰动的完整事件时间线。',
    query: 'OPEC 原油 产量 地缘',
    queryEn: 'OPEC oil supply geopolitics',
  },
  'commodity-SPOT-W': {
    title: '钨：出口管制与供给格局',
    dek: '出口管制、硬质合金需求与矿山供给格局的完整事件时间线。',
    query: '钨 出口管制 供给',
    queryEn: 'tungsten export controls supply',
  },
  'commodity-SPOT-AG': {
    title: '白银：工业需求与矿山供给',
    dek: '光伏用银、矿山供给与库存变化的完整事件时间线。',
    query: '白银 光伏 矿山 供给',
    queryEn: 'silver industrial demand mine supply',
  },
  'commodity-SPOT-AL': {
    title: '铝：电解铝产能天花板与氧化铝扰动',
    dek: '电解铝产能红线、氧化铝供给与云南电力的完整事件时间线。',
    query: '电解铝 产能 氧化铝 云南',
    queryEn: 'aluminum capacity alumina',
  },
  'commodity-SPOT-AU': {
    title: '黄金：央行购金与储备多元化',
    dek: '央行购金、储备多元化与地缘风险的完整事件时间线。',
    query: '黄金 央行购金 储备',
    queryEn: 'gold central bank reserves',
  },
  'commodity-SPOT-CU': {
    title: '铜：供给扰动与绿色需求',
    dek: '矿山供给、冶炼产能与电网/新能源需求的完整事件时间线。',
    query: '铜矿 冶炼 电网 新能源',
    queryEn: 'copper mine smelter demand',
  },
  'commodity-SPOT-IO': {
    title: '铁矿石：矿端供给与钢厂需求',
    dek: '四大矿山发运、钢厂需求与西芒杜等新项目的完整事件时间线。',
    query: '铁矿石 发运 钢厂 西芒杜',
    queryEn: 'iron ore shipment steel demand',
  },
  'commodity-SPOT-JM': {
    title: '焦煤：黑色系供给与安监博弈',
    dek: '煤矿安监、进口格局与焦化产能的完整事件时间线。',
    query: '焦煤 安监 进口 焦化',
    queryEn: 'coking coal safety imports',
  },
  'commodity-SPOT-JT': {
    title: '焦炭：出口与焦化产能',
    dek: '出口关税、焦化产能与环保限产的完整事件时间线。',
    query: '焦炭 出口 产能 环保',
    queryEn: 'coke export capacity',
  },
  'commodity-SPOT-LI': {
    title: '锂：供给出清与项目投产',
    dek: '矿山减产、盐湖扩产与电池需求的完整事件时间线。',
    query: '锂 矿山 盐湖 电池',
    queryEn: 'lithium mine brine battery',
  },
  'commodity-SPOT-NG': {
    title: '天然气：欧洲库存与地缘断供',
    dek: '俄乌管道、欧洲库存与 LNG 贸易的完整事件时间线。',
    query: '天然气 管道 库存 LNG',
    queryEn: 'natural gas pipeline storage LNG',
  },
  'commodity-SPOT-PD': {
    title: '钯金：电动化冲击与回收供给',
    dek: '汽车催化剂需求、俄罗斯供给与回收替代的完整事件时间线。',
    query: '钯金 催化剂 俄罗斯 回收',
    queryEn: 'palladium autocatalyst recycling',
  },
  'commodity-SPOT-REE': {
    title: '稀土：出口管制与磁材供应链',
    dek: '出口管制、矿山供给与磁材供应链的完整事件时间线。',
    query: '稀土 出口管制 磁材',
    queryEn: 'rare earths export controls magnets',
  },
  'commodity-SPOT-WH': {
    title: '小麦：黑海供给与天气风险',
    dek: '俄乌出口、天气风险与全球库存的完整事件时间线。',
    query: '小麦 出口 天气 库存',
    queryEn: 'wheat export weather stocks',
  },
  'commodity-SPOT-GE': {
    title: '锗：出口管制与红外光学',
    dek: '出口管制、红外光学需求与海外扩产的完整事件时间线。',
    query: '锗 出口管制 红外',
    queryEn: 'germanium export controls infrared',
  },
  'commodity-SPOT-SB': {
    title: '锑：供给与出口管制',
    dek: '出口管制、矿山扰动与政策信号的完整事件时间线。',
    query: '锑 出口管制 矿山',
    queryEn: 'antimony export controls mine',
  },
  'commodity-SPOT-SOY': {
    title: '大豆：中美贸易与南美供给',
    dek: '中美关税、巴西供给与压榨需求的完整事件时间线。',
    query: '大豆 关税 巴西 压榨',
    queryEn: 'soybean tariff Brazil crush',
  },
  'commodity-SPOT-ZN': {
    title: '锌：冶炼产能与矿端供给',
    dek: '精矿供给、冶炼产能与需求修复的完整事件时间线。',
    query: '锌 精矿 冶炼 需求',
    queryEn: 'zinc concentrate smelter',
  },
  'commodity-SPOT-GA': {
    title: '镓：出口管制与半导体供应链',
    dek: '出口管制、化合物半导体与海外复产的完整事件时间线。',
    query: '镓 出口管制 半导体',
    queryEn: 'gallium export controls semiconductor',
  },
  'commodity-SPOT-IN': {
    title: '铟：锌冶炼伴生与 ITO 靶材',
    dek: '锌冶炼伴生供给、ITO 靶材需求与替代材料的完整事件时间线。',
    query: '铟 锌冶炼 ITO',
    queryEn: 'indium zinc smelting ITO',
  },
}

const BANNED = /涨幅|跌幅|涨跌|涨停|跌停|股价|收盘|点位|目标价|收益率|估值|市值|买入|卖出|做多|做空|仓位|止损|走势|价格中枢|价格周期|价格寻底|升水|贴水|崩跌|加工费|定价|利润|共振/

if (!existsSync(DB_PATH)) {
  console.error(`[copy] missing ${DB_PATH}`)
  process.exit(2)
}

const db = new DatabaseSync(DB_PATH, { readOnly: dryRun })
const rows = db.prepare(`SELECT id, title, dek, query, query_en FROM stories WHERE id IN (${Object.keys(COPY).map(() => '?').join(',')})`).all(...Object.keys(COPY))
const byId = new Map(rows.map((r) => [r.id, r]))
const changes = []
for (const [id, next] of Object.entries(COPY)) {
  const cur = byId.get(id)
  if (!cur) { changes.push({ id, missing: true }); continue }
  for (const [field, value] of Object.entries(next)) {
    const dbField = field === 'queryEn' ? 'query_en' : field
    if (String(cur[dbField] ?? '') !== value) changes.push({ id, field: dbField, from: cur[dbField], to: value })
  }
}
const bad = Object.entries(COPY).flatMap(([id, c]) => Object.entries(c).filter(([, v]) => BANNED.test(String(v))).map(([k, v]) => ({ id, field: k, value: v })))

console.log(`[copy] ${dryRun ? 'dry-run' : 'apply'} · ${Object.keys(COPY).length} 个专题 · ${changes.length} 处字段变化`)
for (const c of changes) {
  if (c.missing) { console.log(`  ! ${c.id} 不存在`); continue }
  console.log(`  ${c.id}.${c.field}\n    - ${String(c.from ?? '').slice(0, 90)}\n    + ${String(c.to ?? '').slice(0, 90)}`)
}
if (bad.length) {
  console.error('[copy] 新文案命中红线词，拒绝执行：', bad)
  db.close()
  process.exit(1)
}
if (dryRun) {
  db.close()
  console.log('[copy] dry-run 未写库；确认后加 --apply --yes')
  process.exit(0)
}
if (!confirmed) {
  console.error('[copy] --apply 需要同时传 --yes')
  db.close()
  process.exit(2)
}

const backup = `${DB_PATH}.bak-copy-${new Date().toISOString().replace(/[:.]/g, '-')}`
copyFileSync(DB_PATH, backup)
console.log(`[copy] backup → ${backup}`)
const upd = db.prepare(`UPDATE stories SET title=?, dek=?, query=?, query_en=?, updated_at=? WHERE id=?`)
let n = 0
db.exec('BEGIN')
try {
  const now = new Date().toISOString()
  for (const [id, c] of Object.entries(COPY)) {
    if (!byId.has(id)) continue
    n += Number(upd.run(c.title, c.dek, c.query, c.queryEn, now, id).changes ?? 0)
  }
  db.exec('COMMIT')
} catch (err) {
  db.exec('ROLLBACK')
  console.error(`[copy] failed, rolled back: ${err.message}`)
  db.close()
  process.exit(1)
}
db.close()
console.log(`[copy] applied: ${n} story row(s) updated`)
