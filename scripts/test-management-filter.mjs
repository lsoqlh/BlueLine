#!/usr/bin/env node
// 管理表态中介角色偏移过滤（FORECAST_MGMT_FILTER，默认关）离线回归。
//
// 背景：3908.HK（中金公司）预测 prompt 实拍——券商类公司的表态旁路把中介/投行业务当
// 「管理层表态」注入（聚辰 IPO 中金任保荐人 / 东兴证券公告 / 中邮证券覆盖宏桥）。
// 机制：server/modules/predict/management-statements.mjs 的 mgmtIntermediaryVerdict（纯函数），读侧接在
// pipeline.pickManagementStatements（预测注入），story.events 与表都不动。
//
// 断言：
//   ① 纯函数四例（任务指定）：中金-聚辰保荐→剔除；中金-年报董事长致辞→保留；
//      东兴-公告（对方公司名）→剔除；银行-业绩说明会→保留。另加反向判据/刀二副/同一
//      公司另一上市地不误判/非券商中介稿等边界。
//   ② golden off 复现（注入面）：flag 关时 3908.HK 三行全部注入（改动前缺陷原样复现），
//      输出 sha256 == 改动前 golden（本脚本改动前用同一临时库采集；off 路径零字节变化）。
//   ③ on 臂：中介稿两行剔除、年报致辞与银行业绩说明会保留；off/on 由独立子进程执行
//      （limits.mjs 在模块求值时读 env）。
//
// 零真实 LLM：不调用任何生成函数。
// 零网络：fetch 守卫，任何调用即抛错并计数（断言恒 0）。
// 零生产库读写：BLUE_LINE_DB_FILE 指向 /tmp 自建临时库（脚本自建 schema + 合成行），
//   不打开 server/blueline.sqlite。
//
// 用法：node scripts/test-management-filter.mjs

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const CASE = process.env.__BL_MGMT_CASE ?? null
const TODAY = '2026-09-09'

// ── 改动前 golden（本脚本采集：同一临时库、同一 pick 输入、flag 关）────────
// 采集方式：改动前先给 pickManagementStatements 加 export（无逻辑改动），跑本脚本的
// off 臂同款输入取 sha256。任何 off 路径的非过滤改动都会打破该断言。
const GOLDEN_OFF_SHA256 = '828bba66c4aee8560dfd6f306c40d26ddc61cf85aa1a191704106a79e086f5e9'

// 合成临时库（镜像生产 3908.HK 实拍行的真实内容；ticker/实体名用真名，库是隔离副本）
const ENTITIES = [
  ['3908.HK', '3908.HK', 'CICC', '中金公司', '[]', 'company', '{"industry":"金融"}'],
  ['601995.SS', '601995.SS', 'CHINA INTL CAPITAL CORPORATION', '中金公司', '["中金公司","CHINA INTL CAPITAL"]', 'company', '{"industry":"Capital Markets"}'],
  ['601198.SS', '601198.SS', 'DONGXING SECURITIES CO LTD', '东兴证券', '["DONGXING SECURITIES"]', 'company', '{"industry":"Capital Markets"}'],
  ['601059.SS', '601059.SS', 'CINDA SECURITIES CO LTD', '信达证券', '["CINDA SECURITIES"]', 'company', '{"industry":"Capital Markets"}'],
  ['601696.SS', '601696.SS', 'BOC INTERNATIONAL (CHINA) CO LT', '中银证券', '["中银证券"]', 'company', '{"industry":"Capital Markets"}'],
  ['688123.SS', '688123.SS', 'GIANTEC SEMICONDUCTOR CORPORATI', '迅策科技', '["聚辰股份"]', 'company', '{"industry":"Semiconductors"}'],
  ['600036.SS', '600036.SS', 'CHINA MERCHANTS BANK CO LTD', '招商银行', '[]', 'company', '{"industry":"Banks - Regional"}'],
]
const MGMT_ROWS = [
  ['mgmt-e1-3908.HK', '3908.HK', '2026-09-03', 'event', '聚辰股份向港交所递交IPO招股书，拟推进H股上市', '聚辰股份向港交所递交IPO招股书，拟推进H股上市', '聚辰股份（688123.SS）在港交所递交IPO招股书，启动H股上市进程，中金公司担任独家保荐人。报道未披露发行规模与募资用途。', '[]', null, '2026-09-03T00:00:00.000Z'],
  ['mgmt-e2-3908.HK', '3908.HK', '2026-08-28', 'event', '中金公司2025年度报告：董事长致辞', '中金公司2025年度报告：董事长致辞', '聚焦主责主业，稳步推进国际化战略，持续提升股东回报。', '["restructure"]', null, '2026-08-28T00:00:00.000Z'],
  ['mgmt-e3-3908.HK', '3908.HK', '2026-08-30', 'event', '东兴证券公告中金换股吸收合并东兴、信达审核问询函回复', '东兴证券公告中金换股吸收合并东兴、信达审核问询函回复', '东兴证券发布公告，就中国国际金融股份有限公司换股吸收合并东兴证券股份有限公司、信达证券股份有限公司申请的审核问询函回复进行披露。', '["acquire"]', null, '2026-08-30T00:00:00.000Z'],
  ['mgmt-e4-600036.SS', '600036.SS', '2026-08-29', 'event', '招商银行2026年半年度业绩说明会', '招商银行2026年半年度业绩说明会', '本行管理层就半年度经营情况与投资者进行交流。', '[]', null, '2026-08-29T00:00:00.000Z'],
]

function buildBaseDb(file) {
  for (const suf of ['', '-wal', '-shm']) if (existsSync(file + suf)) unlinkSync(file + suf)
  const db = new DatabaseSync(file)
  db.exec(`
CREATE TABLE entities (ref TEXT PRIMARY KEY, ticker TEXT, name TEXT, name_zh TEXT, aliases TEXT, type TEXT, metadata TEXT);
CREATE TABLE management_statements (id TEXT PRIMARY KEY, ticker TEXT, date TEXT, source_type TEXT, source_title TEXT, quote TEXT, summary TEXT, actions TEXT, url TEXT, updated_at TEXT);
`)
  const insE = db.prepare(`INSERT INTO entities VALUES (?,?,?,?,?,?,?)`)
  for (const e of ENTITIES) insE.run(...e)
  const insM = db.prepare(`INSERT INTO management_statements VALUES (?,?,?,?,?,?,?,?,?,?)`)
  for (const r of MGMT_ROWS) insM.run(...r)
  db.close()
}

// ── 子进程臂：真实 pickManagementStatements（off / on）────────────────────────
async function runArm(arm) {
  const dbFile = process.env.BLUE_LINE_DB_FILE
  if (!dbFile) throw new Error('子进程缺少 BLUE_LINE_DB_FILE')
  // fetch 守卫：任何真实网络调用即抛错（断言恒 0）
  const netCalls = []
  globalThis.fetch = async (url) => { netCalls.push(String(url)); throw new Error(`离线测试禁止网络访问：${String(url).slice(0, 80)}`) }

  const { pickManagementStatements } = await import(pathToFileURL(join(REPO, 'server/pipeline.mjs')).href)
  const { LIMITS } = await import(pathToFileURL(join(REPO, 'server/shared/limits.mjs')).href)
  const { buildMgmtGateCtx } = await import(pathToFileURL(join(REPO, 'server/modules/predict/management-statements.mjs')).href)
  const { nodeDb } = await import(pathToFileURL(join(REPO, 'server/shared/state-store.mjs')).href)

  const ctx = buildMgmtGateCtx(nodeDb())
  const out = {
    '3908.HK': pickManagementStatements([], TODAY, '3908.HK'),
    '600036.SS': pickManagementStatements([], TODAY, '600036.SS'),
  }
  console.log(`__ARM__${JSON.stringify({
    arm,
    flag: LIMITS.forecast.mgmtFilter,
    brokers: [...ctx.brokers].sort(),
    out,
    netCalls: netCalls.length,
  })}`)
}

if (CASE) {
  await runArm(CASE)
} else {
  let failures = 0
  const check = (name, cond, detail = '') => {
    if (cond) console.log(`  ok  ${name}`)
    else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
  }

  // ── ① 纯函数四例（任务指定）+ 边界 ──────────────────────────────────────────
  const { mgmtIntermediaryVerdict, buildBrokerClassIndex, BANK_BROKER_TICKERS, MGMT_INTERMEDIARY_RE, MGMT_SIGNATURE_RE } = await import('../server/modules/predict/management-statements.mjs')
  const dict = {
    '3908.HK': ['CICC', '中金公司'],
    '601995.SS': ['中金公司', 'CHINA INTL CAPITAL'],
    '601198.SS': ['东兴证券', 'DONGXING SECURITIES'],
    '601059.SS': ['信达证券', 'CINDA SECURITIES'],
    '601696.SS': ['中银证券'],
    '688123.SS': ['聚辰股份', 'GIANTEC SEMICONDUCTOR CORPORATI'],
  }
  const brokers = buildBrokerClassIndex(ENTITIES.map(([ticker, , , , , , metadata]) => ({ ticker, metadata })))
  const ctx = { brokers, dict, commodityRefs: new Set() }
  const v = (ticker, title, summary = '') => mgmtIntermediaryVerdict({ ticker, title, summary, ...ctx })

  console.log('① 纯函数（判据四例 + 边界）')
  check('券商索引：种子（3908.HK 金融）+ 行业词（601198.SS Capital Markets）命中',
    brokers.has('3908.HK') && brokers.has('601198.SS') && brokers.has('600036.SS') && !brokers.has('688123.SS'),
    [...brokers].join(','))
  check('词表：中介词/签名词常量就位', MGMT_INTERMEDIARY_RE.test('保荐') && MGMT_SIGNATURE_RE.test('董事长'))

  const c1 = v('3908.HK', '聚辰股份向港交所递交IPO招股书，拟推进H股上市', '聚辰股份（688123.SS）在港交所递交IPO招股书，启动H股上市进程，中金公司担任独家保荐人。')
  check('例1 中金-聚辰保荐 → 剔除（刀一：券商中介业务，服务对象他方）',
    c1.exclude === true && c1.reason === 'broker-intermediary', JSON.stringify(c1))

  const c2 = v('3908.HK', '中金公司2025年度报告：董事长致辞', '聚焦主责主业，稳步推进国际化战略，持续提升股东回报。')
  check('例2 中金-年报董事长致辞 → 保留（反向判据：管理层签名豁免）',
    c2.exclude === false && c2.reason === 'signature', JSON.stringify(c2))

  const c2b = v('3908.HK', '中金公司董事长：全年完成IPO项目20单')
  check('例2b 券商带签名 + 中介词 → 保留（签名闸优先于刀二）',
    c2b.exclude === false && c2b.reason === 'signature', JSON.stringify(c2b))

  const c3 = v('3908.HK', '东兴证券公告中金换股吸收合并东兴、信达审核问询函回复', '东兴证券发布公告，就中国国际金融股份有限公司换股吸收合并东兴证券股份有限公司、信达证券股份有限公司申请的审核问询函回复进行披露。')
  check('例3 东兴-公告（对方公司名）→ 剔除（刀二副：标题冠名他方券商）',
    c3.exclude === true && c3.reason === 'other-broker-declarer' && c3.detail === '601198.SS', JSON.stringify(c3))

  const c3b = v('601198.SS', '东兴证券公告中金换股吸收合并东兴、信达审核问询函回复', '东兴证券发布公告，就中国国际金融股份有限公司换股吸收合并东兴证券股份有限公司、信达证券股份有限公司申请的审核问询函回复进行披露。')
  check('例3b 同一标题挂东兴自家页 → 保留（声明人=本公司，不误剔）', c3b.exclude === false, JSON.stringify(c3b))

  const c3c = v('3908.HK', '中银国际证券披露中金换股吸收合并项目独立财务顾问报告（注册稿）', '中银国际证券发布关于中金公司换股吸收合并东兴证券、信达证券的独立财务顾问报告（注册稿）。')
  check('例3c 他方券商中介稿（财务顾问）→ 剔除（文本点名他方公司 → 刀一）',
    c3c.exclude === true && c3c.reason === 'broker-intermediary', JSON.stringify(c3c))

  const c3d = v('3908.HK', '中金公司研报：维持行业增持观点')
  check('例3d 券商中介稿未点名他方公司 → 剔除（刀二兜底）',
    c3d.exclude === true && c3d.reason === 'intermediary-no-signature', JSON.stringify(c3d))

  const c4 = v('600036.SS', '招商银行2026年半年度业绩说明会', '本行管理层就半年度经营情况与投资者进行交流。')
  check('例4 银行-业绩说明会 → 保留（反向判据）',
    c4.exclude === false && c4.reason === 'signature', JSON.stringify(c4))

  const c4b = v('600036.SS', '招商银行完成XX亿元债券承销')
  check('例4b 银行中介业务（承销，无签名）→ 剔除（刀二）',
    c4b.exclude === true && c4b.reason === 'intermediary-no-signature', JSON.stringify(c4b))

  const c4c = v('000333.SZ', '美的集团2026年中期分红方案：每10股派现5元', '公司拟每10股派现金5元，合计分红约37.24亿元，尚需股东会审议。')
  check('例4c 分红公告的「尚需股东会审议」模板句 → 不当中介词，保留（生产库副本实测修正）',
    c4c.exclude === false, JSON.stringify(c4c))

  const c5 = v('3908.HK', '中金公司完成XX亿元IPO承销')
  check('边界：同一公司另一上市地（601995.SS 共享名称词）不算他方 → 刀一不误判',
    c5.exclude === true && c5.reason === 'intermediary-no-signature', JSON.stringify(c5))

  const c6 = v('688123.SS', '公司公告：拟分拆子公司IPO')
  check('边界：非券商命中中介词无签名 → 刀二通用生效（已知假阳性面，flag 关零影响）',
    c6.exclude === true && c6.reason === 'intermediary-no-signature', JSON.stringify(c6))

  const c7 = mgmtIntermediaryVerdict({ ticker: '3908.HK', title: '某公司完成IPO保荐', summary: '' })
  check('边界：无过滤上下文（dict/brokers 均缺）→ 仅刀二生效，不崩',
    c7.exclude === true && c7.reason === 'intermediary-no-signature', JSON.stringify(c7))
  check('边界：种子白名单非空且为 Set', BANK_BROKER_TICKERS instanceof Set && BANK_BROKER_TICKERS.size > 40)

  // ── ② off 臂：golden 复现（注入面）─────────────────────────────────────────
  const dir = mkdtempSync(join(tmpdir(), 'bl-mgmt-filter-'))
  const baseDb = join(dir, 'base.sqlite')
  buildBaseDb(baseDb)
  const runArmProc = (arm) => {
    const dbFile = join(dir, `${arm}.sqlite`)
    copyFileSync(baseDb, dbFile)
    const env = { ...process.env, __BL_MGMT_CASE: arm, BLUE_LINE_DB_FILE: dbFile }
    // off 臂必须「未设」该旋钮（limits.on() 只认 '0' 为关，空串会被读成开）
    if (arm === 'on') env.FORECAST_MGMT_FILTER = '1'
    else delete env.FORECAST_MGMT_FILTER
    const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { encoding: 'utf8', env })
    if (res.status !== 0) throw new Error(`子进程 ${arm} 失败（status=${res.status}）：${res.stderr}`)
    const line = String(res.stdout).split('\n').find((l) => l.startsWith('__ARM__'))
    if (!line) throw new Error(`子进程 ${arm} 无结果：${res.stdout}\n${res.stderr}`)
    return JSON.parse(line.slice('__ARM__'.length))
  }

  console.log('② off 臂（flag 关）：golden 复现 + 注入面 = 改动前缺陷')
  const off = runArmProc('off')
  check('off 臂 flag=false', off.flag === false)
  check('off 臂零网络调用', off.netCalls === 0, `netCalls=${off.netCalls}`)
  check('off 臂过滤上下文 brokers 就位（3908.HK/601198.SS）',
    off.brokers.includes('3908.HK') && off.brokers.includes('601198.SS'), off.brokers.join(','))
  check('off 臂 3908.HK 三行全注入（中介稿未被拦 = 缺陷原样复现）',
    off.out['3908.HK'].length === 3, JSON.stringify(off.out['3908.HK'].map((r) => r.title)))
  check('off 臂 600036.SS 业绩说明会注入', off.out['600036.SS'].length === 1, JSON.stringify(off.out['600036.SS']))
  const offHash = createHash('sha256').update(JSON.stringify(off.out)).digest('hex')
  check('off 臂 sha256 == 改动前 golden（off 路径零字节变化）', offHash === GOLDEN_OFF_SHA256, `${offHash} vs ${GOLDEN_OFF_SHA256}`)

  // ── ③ on 臂：中介稿剔除、真实管理表态保留 ───────────────────────────────────
  console.log('③ on 臂（flag 开）：中介稿剔除 + 真实管理表态保留')
  const on = runArmProc('on')
  check('on 臂 flag=true', on.flag === true)
  check('on 臂零网络调用', on.netCalls === 0, `netCalls=${on.netCalls}`)
  const titles3908 = on.out['3908.HK'].map((r) => r.title)
  check('on 臂 3908.HK 只剩年报致辞（聚辰保荐/东兴公告被剔）',
    on.out['3908.HK'].length === 1 && titles3908[0] === '中金公司2025年度报告：董事长致辞', JSON.stringify(titles3908))
  check('on 臂 3908.HK 无中介稿残留',
    !titles3908.some((t) => /保荐|东兴证券公告/.test(t)), JSON.stringify(titles3908))
  check('on 臂 600036.SS 业绩说明会保留',
    on.out['600036.SS'].length === 1 && on.out['600036.SS'][0].title === '招商银行2026年半年度业绩说明会', JSON.stringify(on.out['600036.SS']))
  check('on 臂输出与 off 臂不同（过滤确实生效）',
    JSON.stringify(on.out) !== JSON.stringify(off.out))

  rmSync(dir, { recursive: true, force: true })

  console.log(failures ? `\n${failures} failure(s)` : '\nAll management filter checks passed.')
  process.exit(failures ? 1 : 0)
}
