#!/usr/bin/env node
// ci-exempt: 需 DB：copyFileSync 把 server/blueline.sqlite（连 -wal/-shm）拷到 $TMPDIR 当可写副本，全部断言都打在真实行上；CI 无该库
// 官方公告前瞻除净日（阶段 1 影子模式）离线回归 — 后端
// 设计文档
//
// 被测面：
//   server/modules/collect/dividend-lookahead.mjs       抽取三形态 / 三闸 / 写行 / R1–R5 / 对账与报表
//   server/modules/process/company-action-context.mjs   阶段 2 开关（默认关=影子期，相位逐字不变）
//   server/worker.mjs                   挂载点（主库守卫内 + 独立 try/catch + setInterval）
//
// 断言：
//   ① pure   —— 抽取正/反例（HK EF001 繁体+空格填充+跨行；A 股叙事式「股权登记日陷阱」；
//                表格式斜杠日期+「－」空列；非法日期；标题宽闸与噪声排除；修订/撤回标记）
//   ② r3     —— 价格机械缺口复核（有金额归一化残差 / 无金额弱口径）
//   ③ write  —— 写路径幂等 + 日历闸（同日 blocked / 近邻不同日 conflict）+ 窗口闸 +
//                R4 修订（旧行作废）+ R5 撤回（撤行）+ R1 对账（日历到达即删前瞻行）+
//                报表一致率数字
//   ④ shadow —— **红线证据**：阶段 1（默认关）下 detectCompanyActionContext 输出与
//                HEAD 旧版**逐字相同**，且**库里存在 srv-ann-div-* 行时仍然相同**；
//                开关开（阶段 2）时输出确实变化（证明开关不是死代码）
//   ⑤ worker —— 子进程挂载：副本库走主库守卫早退（无网络、无写库、无 setInterval）
//   ⑥ rollback —— 回滚演练：按前缀删行（事件+链接+信源级联清零）+ 去前缀识别
//                （相位立刻回到「仅 EODHD 日历」= 写行前状态）
//   ⑦ syntax —— 三个改动文件 node --check
//
// 零网络：deps 注入（生产调用不传，行为不变）+ 全局 fetch 守卫（任何调用即抛错并计数，断言恒 0）。
// 零生产库写入：BLUE_LINE_DB_FILE 指向 /tmp 副本（含 -wal/-shm，只写副本；台账随库派生）。
//
// 用法：
//   node scripts/test-dividend-lookahead.mjs
//   node scripts/test-dividend-lookahead.mjs --pure      # 只跑纯函数（不依赖库）
//   node scripts/test-dividend-lookahead.mjs --keep      # 保留 /tmp 工作目录（排查用）

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const PURE_ONLY = process.argv.includes('--pure')
const KEEP = process.argv.includes('--keep')
const TODAY = '2026-09-11' // 固定「今天」→ 全测试确定性（窗口/撤销判据都用它）
let failed = 0
let passed = 0
const ok = (cond, name, extra = '') => {
  if (cond) { passed++; console.log(`  ok    ${name}${extra ? `：${extra}` : ''}`) }
  else { failed++; console.error(`  FAIL  ${name}${extra ? `：${extra}` : ''}`) }
}
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, `期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}`)

// ── 零网络守卫 + 库/台账指向副本（**必须在任何 server 模块 import 之前**）────────
// 血泪教训（本测试首次运行即踩中）：state-store.mjs 在 **import 时**解析 DB_FILE、
// dividend-lookahead.mjs 在 import 时解析 LEDGER_PATH——env 设晚了，模块会连上**主库**
// 并把台账写到 server/ 下。故：先定 env（副本库 + 台账都在 /tmp），后 import；
// 再断言模块实际解析到的 DB_FILE/LEDGER_PATH 都在 /tmp（防呆：解析失败即中止，绝不写主库）。
let fetchCalls = 0
globalThis.fetch = (() => { fetchCalls++; throw new Error('网络调用被测试守卫拦截') })

const TMP = join('/tmp', `bl-div-lookahead-test-${process.pid}`)
mkdirSync(TMP, { recursive: true })
const COPY = join(TMP, 'blueline.sqlite')
process.env.BLUE_LINE_DIVIDEND_LOOKAHEAD_LEDGER = join(TMP, 'lookahead-ledger.json')
if (PURE_ONLY) {
  process.env.BLUE_LINE_DB_FILE = join(TMP, 'pure-mode-no-db.sqlite') // 不存在 → 任何误写都落在 /tmp
} else {
  copyFileSync(join(REPO, 'server/blueline.sqlite'), COPY)
  for (const ext of ['-wal', '-shm']) {
    const src = join(REPO, `server/blueline.sqlite${ext}`)
    if (existsSync(src)) copyFileSync(src, `${COPY}${ext}`)
  }
  process.env.BLUE_LINE_DB_FILE = COPY
}

// ── 纯函数（不依赖库）────────────────────────────────────────────────────────
const dl = await import('../server/modules/collect/dividend-lookahead.mjs')
const {
  extractAnnouncementExDate,
  extractHkAnnouncementExDate, extractCnAnnouncementExDate, extractCnTableExDate,
  dividendAnnouncementTitleGate, revisionMarkOf, retractionMarkOf, annDivRowId, annDivRowPartsOf,
  priceGapCheck, divAmountFromCalendarTitle, lookaheadReport,
} = dl

console.log('── ① 抽取纯函数 ────────────────────────────────────────────')
{
  // HK EF001：真实形态（繁体「除淨日」+ 标签与日期之间的填充空格 + 跨行）
  const hkReal = 'EF001 股息信息 除淨日 2026年9月10日 為符合獲取股息分派而遞交股份過戶 2026年9月11日 16:30 文件之最後時限 記錄日期 2026年9月18日'
  eq(extractHkAnnouncementExDate(hkReal)?.exDate, '2026-09-10', 'HK EF001 除淨日（真实形态）')
  // 填充空格（实测 30+ 空格）+ 冒号 + 空格日期
  eq(extractHkAnnouncementExDate('除淨日' + ' '.repeat(34) + '2026 年 9 月 10 日')?.exDate, '2026-09-10', 'HK 30+ 填充空格 + 日期内空格')
  eq(extractHkAnnouncementExDate('除淨日：2026年9月10日')?.exDate, '2026-09-10', 'HK 全角冒号')
  eq(extractHkAnnouncementExDate('除淨日 (星期三) 2026年9月10日')?.exDate, '2026-09-10', 'HK 括号星期注')
  // 反例：无日期 / 撤回 / 标签后是别的标签的值（不得把「記錄日期」的值当除淨日）
  eq(extractHkAnnouncementExDate('除淨日 不適用 記錄日期 2026年9月18日'), null, 'HK 反例：除淨日不適用（不得吃 記錄日期 的值）')
  eq(extractHkAnnouncementExDate('除淨日將另行公佈'), null, 'HK 反例：除淨日另行公佈')
  eq(extractHkAnnouncementExDate('暫停辦理股份過戶登記手續之日期 由 2026年9月14日 至 2026年9月18日'), null, 'HK 反例：只有過戶停辦期，无除淨日标签')

  // A 股叙事式 + **股权登记日陷阱**（实测坑①：开宽窗口会把登记日当除净日）
  eq(extractCnAnnouncementExDate('本次权益分派股权登记日为：2026 年 9 月 2 日，除权除息日为：2026 年 9 月 3 日。')?.exDate, '2026-09-03', 'CN 叙事式（不得吃股权登记日 09-02）')
  eq(extractCnAnnouncementExDate('除权除息日为2026年9月3日')?.exDate, '2026-09-03', 'CN 叙事式无冒号')
  eq(extractCnAnnouncementExDate('除息日：2026年9月3日')?.exDate, '2026-09-03', 'CN 纯现金分红「除息日」')
  // 表格式（601318 实测形态：斜杠日期 + 「－」空列 + 行首「Ａ股」）
  {
    const t = '相关日期 股份类别 股权登记日 最后交易日 除权（息）日 现金红利发放日 Ａ股 2026/9/9 － 2026/9/10 2026/9/10 差异化分红送转： 否'
    eq(extractCnTableExDate(t)?.exDate, '2026-09-10', 'CN 表格式（斜杠日期 + －空列，按列序）')
  }
  {
    const t = '股权登记日 除权除息日 现金红利发放日 2026年9月2日 2026年9月3日 2026年9月3日'
    eq(extractCnTableExDate(t)?.exDate, '2026-09-03', 'CN 表格式（无行首标签变体）')
  }
  // 表格式陷阱：列序错（登记日比除净日晚）→ 判对齐错并丢弃
  eq(extractCnTableExDate('股权登记日 除权除息日 2026年9月9日 2026年9月2日'), null, 'CN 表格式反例：登记日晚于除净日 → 丢弃')
  // 反例：预案/无日期/标签与日期之间有实词
  eq(extractCnAnnouncementExDate('2026年中期利润分配方案：每10股派发现金红利1.00元，尚需股东会审议'), null, 'CN 反例：只有预案无除净日')
  eq(extractCnAnnouncementExDate('除权除息日 将另行公告'), null, 'CN 反例：另行公告')
  eq(extractCnAnnouncementExDate('股权登记日 2026年9月2日'), null, 'CN 反例：只有登记日')
  eq(extractCnAnnouncementExDate('除权除息日为2026年2月30日'), null, 'CN 反例：非法日期 2 月 30 日')

  // 标题闸（宽闸 + 噪声排除）——实测：既有 ANN_TITLE_RE 不含「股息」→ 全部 EF001 漏掉
  ok(dividendAnnouncementTitleGate('股票发行人现金股息公告'), '标题闸：EF001「股票发行人现金股息公告」')
  ok(dividendAnnouncementTitleGate('截至2026年6月30日止六个月之中期股息(更新)'), '标题闸：中期股息(更新)')
  ok(dividendAnnouncementTitleGate('中国电信:中国电信股份有限公司2026年半年度A股利润分配实施公告'), '标题闸：A股利润分配实施公告（601728 实测漏网形态）')
  ok(!dividendAnnouncementTitleGate('股息货币选择表格'), '标题闸：货币选择表格 → 排除')
  ok(!dividendAnnouncementTitleGate('[东财公告] 截至2026年8月31日止股份发行人的证券变动月报表'), '标题闸：月报表 → 排除')
  ok(!dividendAnnouncementTitleGate('关于为子公司提供担保的公告'), '标题闸：无关公告 → 排除')

  // 修订/撤回标记
  eq(revisionMarkOf({ title: '截至2026年6月30日止六个月之中期股息(更新)', text: '' }), 'revision', '修订标记：标题 (更新)')
  eq(revisionMarkOf({ title: '股票发行人现金股息公告', text: '公告狀態 修訂公告 股息信息' }), 'revision', '修订标记：EF001 公告狀態 修訂公告')
  eq(revisionMarkOf({ title: '股票发行人现金股息公告', text: '公告狀態 新公告' }), null, '修订标记：新公告 → 无')
  ok(retractionMarkOf({ title: '股票发行人现金股息公告(撤回)', text: '' }), '撤回标记：标题 (撤回)')
  ok(retractionMarkOf({ title: '关于终止2026年中期股息分派的公告', text: '' }), '撤回标记：终止分派')

  // id 契约（与 pipeline srv-div-* 同族；解析用于只删自己的行）
  eq(annDivRowId('00883.HK', '2026-09-10'), 'srv-ann-div-00883.HK-2026-09-10', 'id 契约')
  eq(annDivRowPartsOf('srv-ann-div-00883.HK-2026-09-10'), { ticker: '00883.HK', exDate: '2026-09-10' }, 'id 解析')
  eq(annDivRowPartsOf('srv-div-00883.HK-2026-09-10'), null, 'id 解析：日历行不属于本模块（不误删）')
  eq(divAmountFromCalendarTitle('中海油派息：每股 0.94 HKD，除净日 09-10')?.value, 0.94, '日历行标题取每股派息')

  // 市场严格（真实链路实测踩中）：港股列表会混进 A 股口径公告（06099 招商证券的
  // 港股列表里有「2026年半年度权益分派实施公告」），其除权除息日是 **A 股**上市地的日期
  // （09-15）≠ H 股除净日（09-07）——港股票若用 A 股抽取器读它就会写出错日期。
  const cnBody = '本次权益分派股权登记日为：2026 年 9 月 14 日，除权除息日为：2026 年 9 月 15 日。'
  eq(extractAnnouncementExDate({ ticker: '6099.HK', text: cnBody }), null, '市场严格：港股票不吃 A 股口径的除权除息日')
  eq(extractAnnouncementExDate({ ticker: '600999.SS', text: '除淨日 2026年9月7日' }), null, '市场严格：A 股票不吃港股 EF001 的除淨日')
  eq(extractAnnouncementExDate({ ticker: '600999.SS', text: cnBody })?.exDate, '2026-09-15', '市场严格：A 股票正常抽 A 股实施公告')
  eq(extractAnnouncementExDate({ ticker: '6099.HK', text: '除淨日 2026年9月7日' })?.exDate, '2026-09-07', '市场严格：港股票正常抽 EF001')
  eq(extractAnnouncementExDate({ ticker: 'BHP.AX', text: cnBody }), null, '市场严格：无正文语料市场 → null（不猜）')

  // 撤回闸收紧（同次实测）：A 股实施公告模板句「…将另行公告具体调整情况」曾被判 withdrawn
  ok(!retractionMarkOf({ title: '中国铝业:中国铝业关于2026年中期利润分配方案的公告', text: '如公司总股本发生变动，公司将维持每股分配比例不变，相应调整分配总金额，并将另行公告具体调整情况。' }), '撤回闸反例：模板句「将另行公告…」不得判成撤回')
  ok(retractionMarkOf({ title: '', text: '公司决定取消本次利润分配' }), '撤回闸正例：取消本次利润分配')
  ok(retractionMarkOf({ title: '股票发行人现金股息公告', text: '除淨日將另行公佈' }), '撤回闸正例：除淨日將另行公佈')
}

console.log('── ② R3 价格机械缺口复核（纯函数）──────────────────────────')
{
  const bars = [
    { date: '2026-09-14', open: 10.0, close: 10.0 },
    { date: '2026-09-15', open: 10.0, close: 10.0 },   // 公告日（无缺口）
    { date: '2026-09-19', open: 10.0, close: 10.0 },
    { date: '2026-09-20', open: 9.5, close: 9.6 },     // 日历日（有 5% 机械缺口）
  ]
  const db = { prepare: () => { throw new Error('unused') } }
  // 用注入的 readMarket 替身：div=0.5 / prevClose=10 → 期望 -5%
  const fake = { prepare: () => ({ get: () => ({ payload: JSON.stringify({ bars }), fetched_at: Date.now() }) }) }
  const r = priceGapCheck(fake, 'X.HK', { dates: ['2026-09-15', '2026-09-20'], div: 0.5 })
  eq(r.verdict, 'points-to-second', 'R3 归一化残差：指向日历日（09-20 有机械缺口）')
  ok(r.checks[1].residual < r.checks[0].residual, 'R3 残差数字（日历日残差更小）')
  const r2 = priceGapCheck(fake, 'X.HK', { dates: ['2026-09-15', '2026-09-20'], div: null })
  eq(r2.basis, 'gap-only', 'R3 无金额 → 弱口径（只比跳空方向）')
  eq(r2.verdict, 'points-to-second', 'R3 弱口径同样指向 09-20')
  eq(priceGapCheck({ prepare: () => ({ get: () => null }) }, 'X.HK', { dates: ['2026-09-15', '2026-09-20'] }).verdict, 'no-bars', 'R3 无行情 → no-bars（诚实空态）')
}

if (PURE_ONLY) {
  console.log(`\n纯函数段：${passed} 通过 / ${failed} 失败`)
  process.exit(failed ? 1 : 0)
}

// ── 库相关（tmp 副本）──────────────────────────────────────────────────────
const readOnlyDb = new DatabaseSync(COPY)

console.log('\n── ③ 写路径 / 三闸 / R1–R5 / 对账（/tmp 副本库）─────────────')
const { runDividendLookahead, LEDGER_PATH } = dl
const { DB_FILE } = await import('../server/shared/state-store.mjs')
// 防呆闸（**先于任何写**）：模块解析到的库/台账必须都在 /tmp 副本上。
if (DB_FILE !== COPY || !LEDGER_PATH.startsWith(TMP)) {
  console.error(`  FAIL  隔离闸：模块指向了非副本路径（DB_FILE=${DB_FILE} / LEDGER_PATH=${LEDGER_PATH}）——立即中止，绝不写主库`)
  process.exit(1)
}
ok(true, '隔离闸：DB_FILE 与 LEDGER_PATH 均在 /tmp 副本（不碰主库/主台账）', `${DB_FILE} | ${LEDGER_PATH}`)

const T1 = 'TESTDIV1.HK'   // 正常补位 → 写行
const T2 = 'TESTDIV2.HK'   // 日历同日 → 不写行
const T3 = 'TESTDIV3.HK'   // 日历近邻不同日 → 不写行 + conflict + R3
const T4 = 'TESTDIV4.HK'   // R4 修订（跨轮：旧日期行作废）
const T5 = 'TESTDIV5.HK'   // R5 撤回（跨轮：先写行，后撤回 → 撤行）
const T6 = 'TESTDIV6.HK'   // 窗口外 → 不写行
const T7 = 'TESTDIV7.HK'   // R1：日历到达即删前瞻行
const T8 = 'TESTDIV8.HK'   // R2 相位（公告行 + 日历行并存，不同日）
const ALL = [T1, T2, T3, T4, T5, T6, T7, T8]
{
  const w = readOnlyDb
  // 副本可能带有历史遗留的 srv-ann-div 行（如主库清理未落）——测试自持副本，先清干净，
  // 保证「第一轮写出 N 行」这类计数断言只反映本轮行为。
  w.prepare(`DELETE FROM events WHERE id LIKE 'srv-ann-div-%'`).run()
  const insEnt = w.prepare(`INSERT OR REPLACE INTO entities (ref, type, name, name_zh, ticker, tracked, updated_at) VALUES (?, 'company', ?, ?, ?, 1, ?)`)
  for (const t of ALL) insEnt.run(t, `测试${t.slice(-4, -3)}`, `测试票${t}`, t, new Date().toISOString())
  // 日历行（合成）：T2 同日、T3 近邻不同日（带金额，供 R3）
  const insEv = w.prepare(`INSERT OR REPLACE INTO events (id, date, title, summary, major, from_story_id, from_story_title, created_at, updated_at, enriched) VALUES (?, ?, ?, ?, 0, NULL, NULL, ?, ?, 1)`)
  const link = w.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'corporate-action')`)
  insEv.run(`srv-div-${T2}-2026-09-15`, '2026-09-15', '测试票2派息：每股 1.00 USD，除净日 09-15', 'x', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z')
  link.run(`srv-div-${T2}-2026-09-15`, T2)
  insEv.run(`srv-div-${T3}-2026-09-20`, '2026-09-20', '测试票3派息：每股 0.50 USD，除净日 09-20', 'x', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z')
  link.run(`srv-div-${T3}-2026-09-20`, T3)
  // T3 行情（R3 用）：公告日无缺口、日历日有 5% 机械缺口
  w.prepare(`INSERT OR REPLACE INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?, 'history', ?, ?)`).run(T3,
    JSON.stringify({ bars: [
      { date: '2026-09-14', open: 10, close: 10 }, { date: '2026-09-15', open: 10, close: 10 },
      { date: '2026-09-19', open: 10, close: 10 }, { date: '2026-09-20', open: 9.5, close: 9.6 },
    ] }), Date.now())
  // T8：公告行 + 日历行并存且不同日（R2 相位场景）——按生产时序直接落两行：
  // 公告行先写（当时日历无行），日历行后到（不同日）。写路径的「日历闸」不允许这种并存，
  // 故这里用与写路径同形状的直写夹具。
  insEv.run(annDivRowId(T8, '2026-09-15'), '2026-09-15', '测试票8公告除净日：09-15', 'x', '2026-09-10T00:00:00Z', '2026-09-10T00:00:00Z')
  link.run(annDivRowId(T8, '2026-09-15'), T8)
  insEv.run(`srv-div-${T8}-2026-09-20`, '2026-09-20', '测试票8派息：每股 0.60 HKD，除净日 09-20', 'x', '2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z')
  link.run(`srv-div-${T8}-2026-09-20`, T8)
}
// 假公告源（deps 注入：零网络）
const mkList = (map) => async (ticker) => map[ticker] ?? []
const mkContent = (map) => async (artCode) => ({ ok: true, text: map[artCode] ?? '' })
const ann = (title, seendate, artCode) => ({ title, seendate, artCode, url: `https://data.eastmoney.com/notices/detail/x/${artCode}.html` })
// 第二轮在 T4/T5 追加公告（R4 修订 / R5 撤回——真实时序是「先见原版、后见修订/撤回」）
const LIST_V1 = {
  [T1]: [ann('股票发行人现金股息公告', '2026-09-08', 'A1')],
  [T2]: [ann('股票发行人现金股息公告', '2026-09-08', 'A2')],
  [T3]: [ann('股票发行人现金股息公告', '2026-09-08', 'A3')],
  [T4]: [ann('截至2026年6月30日止六个月之中期股息', '2026-08-20', 'A4a')],
  [T5]: [ann('股票发行人现金股息公告', '2026-08-20', 'A5')],
  [T6]: [ann('股票发行人现金股息公告', '2026-09-08', 'A6')],
  [T7]: [ann('股票发行人现金股息公告', '2026-09-08', 'A7')],
  [T8]: [], // T8 的相位场景用直写夹具，不经扫描
}
const LIST_V2 = {
  ...LIST_V1,
  [T4]: [ann('截至2026年6月30日止六个月之中期股息', '2026-08-20', 'A4a'), ann('截至2026年6月30日止六个月之中期股息(更新)', '2026-08-25', 'A4b')],
  [T5]: [ann('股票发行人现金股息公告', '2026-08-20', 'A5'), ann('股票发行人现金股息公告(撤回)', '2026-08-28', 'A5r')],
}
const TEXT = {
  A1: '除淨日 2026年9月15日 記錄日期 2026年9月18日',
  A2: '除淨日 2026年9月15日',
  A3: '除淨日 2026年9月15日',
  A4a: '除淨日 2026年9月14日',
  A4b: '公告狀態 修訂公告 除淨日 2026年9月16日',
  A5: '除淨日 2026年9月15日',
  A5r: '本公司決定撤回本次股息分派，除淨日另行公佈',
  A6: '除淨日 2026年10月20日',
  A7: '除淨日 2026年9月15日',
}
const clearLedger = () => { try { rmSync(LEDGER_PATH, { force: true }) } catch { /* 首次运行无台账 */ } }
const run = (opts = {}) => runDividendLookahead({ today: TODAY, tickers: ALL, deps: { list: mkList(LIST_V1), content: mkContent(TEXT) }, ...opts })
const runV2 = (opts = {}) => runDividendLookahead({ today: TODAY, tickers: ALL, deps: { list: mkList(LIST_V2), content: mkContent(TEXT) }, ...opts })
const rowOf = (ticker, date) => readOnlyDb.prepare(`SELECT * FROM events WHERE id = ?`).get(annDivRowId(ticker, date))

clearLedger()
const r1 = await run()
eq(r1.written, 4, '第一轮：写出 4 行（T1 09-15 / T4 09-14 / T5 09-15 / T7 09-15）')
ok(Boolean(rowOf(T1, '2026-09-15')), 'T1 前瞻行落库')
eq(rowOf(T1, '2026-09-15').date, '2026-09-15', 'T1 行日期 = 公告除净日')
eq(rowOf(T1, '2026-09-15').title, `测试票${T1}公告除净日：09-15`, 'T1 行标题（无金额，不编造）')
ok(/据交易所公告《股票发行人现金股息公告》/.test(rowOf(T1, '2026-09-15').summary), 'T1 行 summary 标注公告来源（可追溯）')
eq(readOnlyDb.prepare(`SELECT origin FROM event_entities WHERE event_id = ?`).get(annDivRowId(T1, '2026-09-15'))?.origin, 'corporate-action', 'T1 行 event_entities.origin=corporate-action（与 srv-div 同款）')
eq(readOnlyDb.prepare(`SELECT url FROM event_sources WHERE event_id = ?`).get(annDivRowId(T1, '2026-09-15'))?.url, 'https://data.eastmoney.com/notices/detail/x/A1.html', 'T1 行信源 url = 公告原文（可追溯）')
ok(Boolean(readOnlyDb.prepare(`SELECT 1 AS x FROM sources WHERE id='srv-ann-div'`).get()?.x), '注入信源行落库（note 含「非新闻文章」→ 前端既有判据不渲染芯片）')
ok(!rowOf(T2, '2026-09-15'), 'T2 日历同日 → 不写行（补位而非并行）')
ok(!rowOf(T3, '2026-09-15'), 'T3 日历近邻不同日 → 不写行（绝不静默切换日期）')
ok(!rowOf(T6, '2026-10-20'), 'T6 窗口外（39 天）→ 不写行')
eq(r1.blockedCalendar, 2, '第一轮：日历闸挡住 2 只（T2/T3）')
eq(r1.outOfWindow, 1, '第一轮：窗口闸挡 1 只（T6）')

// 幂等：重跑（清台账的 checked 以便重扫；行写入幂等）
rmSync(LEDGER_PATH, { force: true })
const r1b = await run()
eq(r1b.written, 0, '重跑幂等：不重复写行（INSERT OR IGNORE）')
ok(Boolean(rowOf(T1, '2026-09-15')), '重跑后 T1 行仍在')

// 第二轮：R4 修订（旧日期行作废）+ R5 撤回（撤行）——真实时序「先原版、后修订/撤回」
rmSync(LEDGER_PATH, { force: true })
const r2 = await runV2()
eq(r2.written, 1, '第二轮：只新增 1 行（T4 修订后的 09-16）', `scanned=${r2.scanned} due=${r2.due} facts=${r2.facts} capped=${r2.capped}`)
eq(r2.superseded, 1, '第二轮：R4 旧版本日期行作废计数=1')
eq(r2.retracted, 1, '第二轮：R5 撤回计数=1')
ok(!rowOf(T4, '2026-09-14'), 'R4：旧版本日期行已作废（09-14 不在库）')
ok(Boolean(rowOf(T4, '2026-09-16')), 'R4：最新版本日期生效（09-16）')
ok(!rowOf(T5, '2026-09-15'), 'R5：撤回公告 → 前瞻行撤除（回落 uncovered 路径）')
ok(Boolean(rowOf(T1, '2026-09-15')), '第二轮：未受影响的 T1 行保留')

// 台账口径
{
  const ledger = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
  eq(ledger.samples[`${T3}|2026-09-15`]?.verdict, 'conflict', 'T3 台账记 conflict（两侧日期）')
  eq(ledger.samples[`${T3}|2026-09-15`]?.calendarDate, '2026-09-20', 'T3 台账冲突侧日期 = 日历日')
  eq(ledger.samples[`${T3}|2026-09-15`]?.priceCheck?.verdict, 'points-to-second', 'T3 台账记 R3 复核（指向日历日；阶段 2 才处置）')
  eq(ledger.samples[`${T6}|2026-10-20`]?.verdict, 'out-of-window', 'T6 台账记 out-of-window')
  eq(ledger.samples[`${T5}|2026-09-15`]?.verdict, 'retracted', 'T5 台账记 retracted')
  eq(ledger.samples[`${T4}|2026-09-14`]?.verdict, 'superseded', 'T4 旧日期样本记 superseded（可追溯）')
}

// R1 对账：日历行到达（同日）→ 前瞻行删除（「EODHD 一到即转已确认」）
{
  readOnlyDb.prepare(`INSERT OR REPLACE INTO events (id, date, title, summary, major, from_story_id, from_story_title, created_at, updated_at, enriched) VALUES (?, ?, ?, 'x', 0, NULL, NULL, ?, ?, 1)`)
    .run(`srv-div-${T7}-2026-09-15`, '2026-09-15', '测试票7派息：每股 0.80 HKD，除净日 09-15', '2026-09-12T00:00:00Z', '2026-09-12T00:00:00Z')
  readOnlyDb.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'corporate-action')`).run(`srv-div-${T7}-2026-09-15`, T7)
  const r3 = await run({ tickers: [] }) // 只跑对账
  ok(!rowOf(T7, '2026-09-15'), 'R1：日历同日到达 → 前瞻行删除（转「已确认」）')
  // 对账每轮对**全量样本**重算状态（无状态重算，不是增量计数）：本轮 matched=2 = T2（写时即同日）
  // + T7（本轮日历到达确认）——两票都属「两侧都有日期且同日」。
  eq(r3.reconcile.matched, 2, 'R1 对账计数 matched=2（T2 写时同日 + T7 本轮确认）')
  const ledger = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
  eq(ledger.samples[`${T7}|2026-09-15`]?.verdict, 'match', 'R1 台账 verdict=match')
  eq(ledger.samples[`${T7}|2026-09-15`]?.rowRemovedReason, 'confirmed-by-calendar', 'R1 台账记删除原因（可追溯）')
}

// 报表：一致率判据（≥95% 的算法）——本测试样本刻意含 1 条冲突（T3）与 2 条一致（T2/T7）
{
  const ledger = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
  const rep = lookaheadReport(ledger)
  ok(rep.crossChecked === rep.matched + rep.conflicted, '报表：一致率分母 = 两侧都有日期的样本（match+conflict）')
  ok(rep.matched === 2 && rep.conflicted === 1, '报表：match=2 / conflict=1', JSON.stringify({ matched: rep.matched, conflicted: rep.conflicted }))
  eq(rep.agreement, 0.6667, '报表：一致率 = 2/3（本测试样本刻意含 1 冲突）')
  ok(rep.byMarket.HK?.match === 2, '报表：按市场分档存在')
  ok(rep.conflicts.length === 1 && rep.conflicts[0].ticker === T3, '报表：冲突逐条可列（ticker/两侧日期/证据 id/价格复核）')
  ok(rep.byVerdict.pending === 2, '报表：pending（日历未到）单列，不进一致率分母', JSON.stringify(rep.byVerdict))
}

// 未扫描（checked 未过期）不重扫
{
  rmSync(LEDGER_PATH, { force: true })
  await run()
  const r3b = await run()
  eq(r3b.scanned, 0, '轮转台账：20h 内不重扫（tickerRefreshMs）')
}

// 属主过滤（R4- 同款纪律，真实链路实测再证）：兄弟上市地的日历行不得
// 当作「本上市地已覆盖」挡住补位，也不得在对账里算成冲突。
{
  const T9 = 'TESTDIV9.SS'
  const SIB = 'TESTDIV9H.HK'
  readOnlyDb.prepare(`INSERT OR REPLACE INTO entities (ref, type, name, name_zh, ticker, tracked, updated_at) VALUES (?, 'company', '测试9', '测试票9', ?, 1, ?)`).run(T9, T9, new Date().toISOString())
  readOnlyDb.prepare(`INSERT OR REPLACE INTO events (id, date, title, summary, major, from_story_id, from_story_title, created_at, updated_at, enriched) VALUES (?, ?, ?, 'x', 0, NULL, NULL, ?, ?, 1)`)
    .run(`srv-div-${SIB}-2026-09-20`, '2026-09-20', '兄弟上市地派息：每股 0.60 HKD，除净日 09-20', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z')
  readOnlyDb.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, origin) VALUES (?, ?, 'corporate-action')`).run(`srv-div-${SIB}-2026-09-20`, T9)
  rmSync(LEDGER_PATH, { force: true })
  const r9 = await runDividendLookahead({
    today: TODAY, tickers: [T9],
    deps: { list: mkList({ [T9]: [ann('2026年半年度权益分派实施公告', '2026-09-08', 'A9')] }), content: mkContent({ A9: '股权登记日为：2026 年 9 月 14 日，除权除息日为：2026 年 9 月 15 日。' }) },
  })
  eq(r9.written, 1, '属主过滤：兄弟上市地日历行不挡补位（本上市地仍写前瞻行）')
  ok(Boolean(rowOf(T9, '2026-09-15')), '属主过滤：T9 前瞻行落库（09-15）')
  const led9 = JSON.parse(readFileSync(LEDGER_PATH, 'utf8'))
  eq(led9.samples[`${T9}|2026-09-15`]?.verdict, 'pending', '属主过滤：兄弟上市地行不算冲突（verdict=pending，非 conflict）')
}

console.log('\n── ④ 影子期红线：前瞻行对相位层完全不可见 ────────────────')
{
  const newMod = await import('../server/modules/process/company-action-context.mjs')
  // 取**改动前**的 company-action-context.mjs：不能写死 HEAD（本特性提交后 HEAD 就是新版，
  // 对照会退化成自己比自己——本测试首版即踩中）。取 `git log --skip=1` = 该文件的上一次改动
  // （即引入本特性之前的那一版）；若该判据失效（比如本文件又被别人改过），用下方的标记断言
  // 明确失败，并允许 BL_DIV_LOOKAHEAD_BASELINE_REV=<rev> 显式指定基线。
  const revOut = spawnSync('git', ['log', '--skip=1', '-1', '--format=%H', '--', 'server/modules/process/company-action-context.mjs'], { cwd: REPO, encoding: 'utf8' })
  const baselineRev = process.env.BL_DIV_LOOKAHEAD_BASELINE_REV ?? String(revOut.stdout ?? '').trim()
  const oldSrc = spawnSync('git', ['show', `${baselineRev}:server/modules/process/company-action-context.mjs`], { cwd: REPO, encoding: 'utf8' })
  ok(oldSrc.status === 0 && oldSrc.stdout.length > 1000, '取得改动前基线模块（git show）', `rev=${baselineRev.slice(0, 8)}`)
  ok(!/ANN_DIV_ID_RE/.test(oldSrc.stdout), '基线确为改动前版本（不含 srv-ann-div 标记；若失败设 BL_DIV_LOOKAHEAD_BASELINE_REV）')
  const oldPath = join(TMP, 'old-company-action-context.mjs')
  writeFileSync(oldPath, oldSrc.stdout.replace(`'./util.mjs'`, `'${pathToFileURL(join(REPO, 'server/modules/process/util.mjs')).href}'`))
  const oldMod = await import(pathToFileURL(oldPath).href)

  // 造一份「无前瞻行」的同内容副本（VACUUM INTO = 一致快照，含 WAL 内容）
  const COPY2 = join(TMP, 'clean.sqlite')
  readOnlyDb.exec(`VACUUM INTO '${COPY2}'`)
  const cleanDb = new DatabaseSync(COPY2)
  const removed = cleanDb.prepare(`DELETE FROM events WHERE id LIKE 'srv-ann-div-%'`).run().changes
  const dirtyCount = readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE id LIKE 'srv-ann-div-%'`).get().n
  ok(dirtyCount >= 3 && removed === dirtyCount, '对照副本：前瞻行已全部从 clean 副本移除（证明对照非空跑）', `dirty=${dirtyCount} removed=${removed}`)

  const tickers = readOnlyDb.prepare(`SELECT ticker FROM entities WHERE type='company' AND ticker IS NOT NULL ORDER BY ticker`).all().map((r) => r.ticker)
  ok(tickers.length > 100, '对照样本 = 库内全部公司实体', `${tickers.length} 只`)

  // Pass A：clean 副本（无前瞻行）上，HEAD 旧版 vs 新版 → 除**加法字段** conflict（文档
  // 明示的 additive 字段，恒 null）外逐字相同；旧的 source 字段在两版都有。
  // 归一化：仅在 conflict 为 null 时去掉该键，其余任何差异都算失败。
  const norm = (o) => {
    const c = JSON.parse(JSON.stringify(o))
    if (c?.exDividend && c.exDividend.conflict == null) delete c.exDividend.conflict
    return JSON.stringify(c)
  }
  let diffA = 0
  let rawDiff = 0
  for (const t of tickers) {
    const oldOut = oldMod.detectCompanyActionContext(cleanDb, t, { today: TODAY })
    const newOut = newMod.detectCompanyActionContext(cleanDb, t, { today: TODAY })
    const a = JSON.stringify(oldOut)
    const b = JSON.stringify(newOut)
    if (a !== b) rawDiff++
    if (norm(oldOut) !== norm(newOut)) { diffA++; if (diffA <= 3) console.error(`      差异样本 ${t}:\n      old=${norm(oldOut)}\n      new=${norm(newOut)}`) }
  }
  eq(diffA, 0, 'Pass A（无前瞻行）：HEAD 旧版 vs 新版输出逐字相同（归一化掉加法字段 conflict）')
  // 原始差异的票数应当**恰好等于** exDividend 非空的票数（exDividend=null 的早退空态不受影响；
  // 其余每票的原始差异都只是一处 conflict 加法键——由上面的归一化比对保证「只此一处」）。
  const withExDiv = tickers.filter((t) => oldMod.detectCompanyActionContext(cleanDb, t, { today: TODAY }).exDividend != null).length
  ok(rawDiff === withExDiv, 'Pass A 原始差异 = exDividend 非空的票数（差异只来自 conflict 加法键）', `rawDiff=${rawDiff} exDiv非空=${withExDiv}/${tickers.length}`)

  // Pass B：同一批票，含前瞻行 vs 不含 → 逐字相同（**影子期红线的最强形式**）
  // 前瞻行对相位层等价于不存在——含徽标/exDividend 全部字段）。
  let diffB = 0
  for (const t of tickers) {
    const withRows = JSON.stringify(newMod.detectCompanyActionContext(readOnlyDb, t, { today: TODAY }))
    const without = JSON.stringify(newMod.detectCompanyActionContext(cleanDb, t, { today: TODAY }))
    if (withRows !== without) { diffB++; if (diffB <= 3) console.error(`      差异样本 ${t}:\n      含前瞻行=${withRows}\n      无前瞻行=${without}`) }
  }
  eq(diffB, 0, 'Pass B：含前瞻行 vs 无前瞻行 → 相位输出逐字相同（影子期不改变用户可见输出）')
  // 逐票点名：写行票（T1/T4/T7）在影子期状态必须与「从未写过」一致
  for (const t of [T1, T4, T7]) {
    eq(
      newMod.detectCompanyActionContext(readOnlyDb, t, { today: TODAY }).exDividend,
      newMod.detectCompanyActionContext(cleanDb, t, { today: TODAY }).exDividend,
      `影子期：${t} 的 exDividend 载荷与写行前一致`,
    )
  }
  // 开关有效性（证明确实有开关、不是死代码）：阶段 2 打开时前瞻行才参与相位
  const on = newMod.detectCompanyActionContext(readOnlyDb, T1, { today: TODAY, lookaheadPhase: true })
  eq(on.exDividend.status, 'active', '开关开（阶段 2）：前瞻行参与相位 → active')
  eq(on.exDividend.exDate, '2026-09-15', '开关开：相位日期 = 公告除净日')
  eq(on.exDividend.source, 'announcement', '开关开：source=announcement（加法字段）')
  eq(newMod.detectCompanyActionContext(cleanDb, T1, { today: TODAY, lookaheadPhase: true }).exDividend.status, 'none', '开关开但无前瞻行：仍 none（对照）')
  // R2（T8：公告行 + 日历行并存、不同日）：采用公告日期 + 可见冲突标注，绝不静默切换
  const onT8 = newMod.detectCompanyActionContext(readOnlyDb, T8, { today: TODAY, lookaheadPhase: true })
  eq(onT8.exDividend.exDate, '2026-09-15', 'R2：两源不同日 → 采用公告日期（09-15），不静默切到日历日')
  ok(/数据商日历为 2026-09-20/.test(onT8.exDividend.note), 'R2：note 带可见冲突标注', onT8.exDividend.note)
  eq(onT8.exDividend.conflict?.calendarDate, '2026-09-20', 'R2：conflict 加法字段（日历侧日期）')
  eq(onT8.exDividend.source, 'both', 'R2：source=both（两源都在场）')
  const offT8 = newMod.detectCompanyActionContext(readOnlyDb, T8, { today: TODAY })
  eq(offT8.exDividend.exDate, '2026-09-20', '影子期：同票相位仍按日历（09-20）——公告行完全不可见')
  // 渲染段禁词（注入 prompt 的那一段）——新前缀不得引入禁词
  const prompt = newMod.buildActionContextPrompt(newMod.detectCompanyActionContext(readOnlyDb, T1, { today: TODAY, lookaheadPhase: true }))
  ok(!/看多|看空|涨|跌|利好|利空|买|卖/.test(prompt), '注入段禁词零命中（含前瞻行场景）')
  cleanDb.close()
}

console.log('\n── ⑤ worker 挂载（子进程；副本库走主库守卫）──────────────')
{
  const r = spawnSync(process.execPath, [join(REPO, 'server/worker.mjs')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, BLUE_LINE_DB_FILE: COPY, BLUE_LINE_DIVIDEND_LOOKAHEAD_LEDGER: join(TMP, 'worker-ledger.json') },
    encoding: 'utf8', timeout: 60_000,
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  ok(r.status === 0, 'worker 副本库早退（exit 0，不挂定时器）', `exit=${r.status}`)
  ok(/dividend-lookahead sync disabled/.test(out), '主库守卫覆盖 dividend-lookahead 一路（副本库不写不拉）')
  ok(/dividend-lookahead sync every/.test(out), '启动横幅含 dividend-lookahead（挂载点在场）')
  ok(!/network|fetch failed|EAI_AGAIN/i.test(out), '早退路径零网络报错')
}

console.log('\n── ⑥ 回滚演练（按前缀删行 + 去前缀识别）──────────────────')
{
  const before = readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE id LIKE 'srv-ann-div-%'`).get().n
  ok(before > 0, '演练前库内前瞻行数', `${before}`)
  // 回滚前：开关开 → 相位 active（阶段 2 语义）
  const newMod = await import('../server/modules/process/company-action-context.mjs')
  eq(newMod.detectCompanyActionContext(readOnlyDb, T1, { today: TODAY, lookaheadPhase: true }).exDividend.status, 'active', '回滚前（阶段 2 开关开）：T1 active')
  // ① 去前缀识别（把开关关掉——即「company-action-context 去掉前缀识别」的可逆等价操作）
  eq(newMod.detectCompanyActionContext(readOnlyDb, T1, { today: TODAY }).exDividend.status, 'none', '去前缀识别：相位立刻回到「仅 EODHD 日历」（P0-4 现状）')
  // ② 按前缀删行（event_entities / event_sources 走外键级联）+ 对账台账单独弃用
  const linksBefore = readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM event_entities WHERE event_id LIKE 'srv-ann-div-%'`).get().n
  const srcBefore = readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM event_sources WHERE event_id LIKE 'srv-ann-div-%'`).get().n
  const del = readOnlyDb.prepare(`DELETE FROM events WHERE id LIKE 'srv-ann-div-%'`).run()
  eq(del.changes, before, '回滚：DELETE FROM events WHERE id LIKE \'srv-ann-div-%\' 删净')
  eq(readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM events WHERE id LIKE 'srv-ann-div-%'`).get().n, 0, '回滚后前瞻行 = 0')
  eq(readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM event_entities WHERE event_id LIKE 'srv-ann-div-%'`).get().n, 0, '回滚后链接级联清零', `删除前 ${linksBefore} 行`)
  eq(readOnlyDb.prepare(`SELECT COUNT(*) AS n FROM event_sources WHERE event_id LIKE 'srv-ann-div-%'`).get().n, 0, '回滚后信源行级联清零', `删除前 ${srcBefore} 行`)
  eq(newMod.detectCompanyActionContext(readOnlyDb, T1, { today: TODAY, lookaheadPhase: true }).exDividend.status, 'none', '回滚后（开关开）相位 = 写行前状态（无残留）')
  // ③ 台账弃用即失效（独立 JSON，无 schema 残留）
  ok(existsSync(LEDGER_PATH), '台账为独立 JSON 文件（弃用即失效）')
}

console.log('\n── ⑦ 语法闸 ──────────────────────────────────────────────')
{
  for (const f of ['server/modules/collect/dividend-lookahead.mjs', 'server/modules/process/company-action-context.mjs', 'server/worker.mjs']) {
    const r = spawnSync(process.execPath, ['--check', join(REPO, f)], { encoding: 'utf8' })
    ok(r.status === 0, `node --check ${f}`, r.status === 0 ? '' : (r.stderr ?? '').slice(0, 200))
  }
}

eq(fetchCalls, 0, '零网络：全局 fetch 守卫计数恒 0', `实际 ${fetchCalls}`)
readOnlyDb.close()
if (!KEEP) rmSync(TMP, { recursive: true, force: true })
console.log(`\n${failed ? `${failed} 个用例失败` : '全部用例通过'}（${passed} 通过）${KEEP ? `；工作目录保留：${TMP}` : ''}`)
process.exit(failed ? 1 : 0)
