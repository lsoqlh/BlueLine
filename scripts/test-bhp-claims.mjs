#!/usr/bin/env node
// BHP 数据口径更正回归（收入结构句 + 股息显示口径）。
//
// 覆盖：
// A 边 SPOT-IO→BHP.AX 的 note 常量句 = FY26 法定口径（铜 290.31 亿美元 >
//     铁矿石 238.83 亿美元），**不含旧句「铁矿石…最大收入来源」**；RIO 边不受影响
//     （力拓铁矿石仍是最大收入来源，只改 BHP）。
//   B 播种 re-assert：ensureSchemaExtras 每次启动把种子 note 写回（合成库注入旧句 → 重启后被纠正）。
// C formatDividendValue 显示口径——1.3798871 → '1.38'（≥1 两位小数）
//     0.1223 → '0.1223'（<1 保留四位，港股小额派息不被压成 0.12）、1.39 → '1.39'。
// D 数据行口径：更正脚本的 BHP 分红行 title 显示 1.38、summary 保留官方精确值。
//
// 红线：零网络、零 LLM、零主库写入（合成内存库 + 常量断言）。
// 用法：node scripts/test-bhp-claims.mjs
import { DatabaseSync } from 'node:sqlite'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'
import { T01_ENTITY_RELATIONS } from '../server/modules/process/industry-templates.mjs'
import { formatDividendValue } from '../server/modules/process/util.mjs'
import { CORRECTIONS } from './apply-event-corrections.mjs'

let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok    ${name}`)
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

const bhpEdge = T01_ENTITY_RELATIONS.find((r) => r.from_ref === 'SPOT-IO' && r.to_ref === 'BHP.AX' && r.kind === 'output')
const rioEdge = T01_ENTITY_RELATIONS.find((r) => r.from_ref === 'SPOT-IO' && r.to_ref === 'RIO.AX' && r.kind === 'output')

console.log('A P0-2 常量句（T01 边 note）')
check('A1 BHP 边存在', !!bhpEdge)
check('A2 BHP note = FY26 法定口径句（铜 290.31 亿美元 > 铁矿石 238.83 亿美元）',
  !!bhpEdge && bhpEdge.note.includes('铜 290.31 亿美元') && bhpEdge.note.includes('铁矿石 238.83 亿美元'),
  bhpEdge?.note)
check('A3 BHP note 不含旧句（铁矿石…最大收入来源）',
  !!bhpEdge && !/铁矿石.{0,6}最大|最大收入来源/.test(bhpEdge.note), bhpEdge?.note)
check('A4 BHP note 注明来源（FY26 报 21 页）', !!bhpEdge && /FY26 报 21 页/.test(bhpEdge.note), bhpEdge?.note)
check('A5 RIO 边不受影响（力拓铁矿石仍是最大收入来源）',
  !!rioEdge && /铁矿石最大收入来源/.test(rioEdge.note), rioEdge?.note)

console.log('B 播种 re-assert（ensureSchemaExtras · 合成内存库）')
{
  const db = new DatabaseSync(':memory:')
  ensureSchemaExtras(db)
  const read = () => db.prepare(`SELECT note FROM entity_relations WHERE from_ref='SPOT-IO' AND to_ref='BHP.AX' AND kind='output'`).get()?.note
  check('B1 首次播种即 FY26 新句', String(read() ?? '').includes('铜 290.31 亿美元'), read())
  db.prepare(`UPDATE entity_relations SET note='铁矿石是最大收入来源（WAIO），另主产铜' WHERE from_ref='SPOT-IO' AND to_ref='BHP.AX' AND kind='output'`).run()
  ensureSchemaExtras(db) // 模拟重启：种子 re-assert
  check('B2 旧句被重启 re-assert 纠正（常量句是唯一真源）',
    !/铁矿石.{0,6}最大/.test(String(read() ?? '')) && String(read() ?? '').includes('铜 290.31 亿美元'), read())
  db.close()
}

console.log('C P0-3 股息显示口径（formatDividendValue）')
check('C1 round(1.3798871, 2) = 1.38（≥1 两位小数）', formatDividendValue(1.3798871) === '1.38', formatDividendValue(1.3798871))
check('C2 0.1223 HKD 不被压成 0.12（<1 保留四位）', formatDividendValue(0.1223) === '0.1223', formatDividendValue(0.1223))
check('C3 provider 值 1.39 原样（显示函数不做口径判断）', formatDividendValue(1.39) === '1.39', formatDividendValue(1.39))
check('C4 0.99 USD 等值原样', formatDividendValue(0.99) === '0.99', formatDividendValue(0.99))
check('C5 空值/非数 → 空串（诚实空态）', formatDividendValue(null) === '' && formatDividendValue('x') === '' && formatDividendValue(0) === '')

console.log('D P0-3 数据行口径（更正脚本清单）')
const divFix = CORRECTIONS.find((c) => c.id === 'srv-div-BHP.AX-2026-09-03')
check('D1 清单含 BHP 分红行', !!divFix)
check('D2 title 显示 1.38 且不含 1.39', !!divFix && divFix.title.includes('每股 1.38 AUD') && !divFix.title.includes('1.39'), divFix?.title)
check('D3 summary 保留官方精确值 1.3798871', !!divFix && divFix.summary.includes('1.3798871'), divFix?.summary)
check('D4 correction 记录口径来源（EODHD 1.39 → 官方最终）', !!divFix && /1\.39/.test(divFix.correction) && /1\.3798871/.test(divFix.correction), divFix?.correction)

console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
