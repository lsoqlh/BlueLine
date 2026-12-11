#!/usr/bin/env node
// ci-exempt: 需 DB：拷 server/blueline.sqlite 副本作数据源（真实实体/事件行 + prompt 留档）；库不存在时按设计 skip+exit 0 ⇒ 登记进 CI 只会得到空跑步骤（假绿）
// 公司行动定价语境层离线回归。
//
// 被测面：
//   server/modules/process/company-action-context.mjs —— detectCompanyActionContext / classifyCompanyActionEvent
//     / buildActionContextPrompt（纯代码检测，零 LLM、零网络、只读）
//   server/shared/limits.mjs   FORECAST_ACTION_CONTEXT（默认关）
//   server/pipeline.mjs forecastStoryEvents 注入点（flag 关 → prompt 逐字节不变）
//   server/modules/process/layer-signals.mjs computeLayerSignals 返回 actionContext 数据字段
//
// 断言：
//   ① pure —— 分类器逐例（含负向防区：合并营收/合并报表/可换股债券/裸回购不误判）+
//             检测窗口（90 天回看 / ex-div 前瞻 30 天、回看 10 天）+ 退市守卫 +
//             渲染段禁词零命中 + 标题含禁词被过滤 + 空态 +
// **除净相位「属主上市地」**（R4-：A/H 各自除净日，本上市地无行 → uncovered +
//             sibling 标注，绝不拿兄弟上市地日期当相位/徽标）+ **非公司 ref 闸**（SPOT-*/type≠company
//             → 诚实空态；无 type 列 schema 与无实体行的历史 ref 不误伤）
//   ② off  —— flag 未设：prompt 无注入段（且与 on 臂其余部分逐字节相同）
//   ③ on   —— flag=1：注入段在场、命中事件在场、未命中事件不进段；无命中标的零注入
// ④ golden —— 复用 /7/8/9 的改动前 golden sha256（ad2d99…dcb0）
//              scripts/test-forecast-injection-flags.mjs --print-hash 必须复现该值
//   ⑤ 插入性 —— on 臂 user == off 臂 user + 一段连续插入（只加不改），system 逐字节相同
//   ⑥ 回归 —— antihallucination / input-density / industry-profile / injection-flags 四套
//              必须全绿且 ok 行数不低于基线
//   ⑦ 语法 —— 四个改动文件 node --check 通过
//
// 零真实 LLM：_llmJSON 注入缝（生产调用不传，行为不变）。
// 零网络：子进程从 server/ 的临时副本导入（副本不含 .env → EODHD_KEY='' → 上游分支早退）；
//   另装 fetch 守卫，任何调用即抛错并计数，断言计数恒为 0。
// 零生产库写入：BLUE_LINE_DB_FILE 指向 /tmp 副本（含 -wal/-shm，只写副本）。
//
// 用法：
//   node scripts/test-company-action-context.mjs
//   node scripts/test-company-action-context.mjs --db=/path/to/other.sqlite
//   node scripts/test-company-action-context.mjs --pure        # 只跑纯函数（不依赖库）

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const CASE = process.env.__BL_CAC_CASE ?? null
const SERVER_DIR = process.env.__BL_CAC_SERVER ?? null
const PROMPT_DIR = process.env.__BL_CAC_PROMPT_DIR ?? null
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const SRC_DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')
const PURE_ONLY = process.argv.includes('--pure')

// 改动前 golden（7/8/9 同一枚，采集，随 基础 prompt
// 变更重采——见 test-forecast-injection-flags.mjs 同常量注释）：flag 关时 prompt 必须复现它。
const GOLDEN_OFF_SHA256 = '1418ae3f55a3f5a6ff08717539e12de627576156db82f6e1530f102374918d8a'
const MARK = '【公司行动定价语境（代码检测，非方向判断）】'
const FORBIDDEN_RE = /看多|看空|涨|跌|利好|利空|买|卖/

// ── 合成样本（全部写进副本库，与生产数据无关）──────────────────────────────
const SELF = 'TESTCAA.SS'   // 命中公司行动语境的标的
const CLEAN = 'TESTCAB.SS'  // 无公司行动的对照标的（on 臂零注入）
const SID = `stock-${SELF}`
const CID = `stock-${CLEAN}`

const norm = (s) => String(s).replace(/\d{4}-\d{2}-\d{2}/g, '<DATE>')
const sha = (s) => createHash('sha256').update(s).digest('hex')
const promptHash = ({ system, user }) => sha(`${norm(system)}\n===USER===\n${norm(user)}`)

// ── server/ 临时副本（不含 .env / *.sqlite / backups）——杜绝 .env 密钥被 loadEnv 注入 ──
function copyServerTree(dstServer) {
  mkdirSync(dstServer, { recursive: true })
  const walk = (dir, rel) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.env' || ent.name === 'backups' || ent.name.startsWith('blueline.sqlite')) continue
      const src = join(dir, ent.name)
      const relPath = rel ? join(rel, ent.name) : ent.name
      if (ent.isDirectory()) { mkdirSync(join(dstServer, relPath), { recursive: true }); walk(src, relPath) }
      else if (ent.name.endsWith('.mjs')) copyFileSync(src, join(dstServer, relPath))
    }
  }
  walk(join(REPO, 'server'), '')
  const geo = join(REPO, 'src/data/geoEntities.ts')
  if (existsSync(geo)) {
    mkdirSync(join(dstServer, '..', 'src/data'), { recursive: true })
    copyFileSync(geo, join(dstServer, '..', 'src/data/geoEntities.ts'))
  }
}

function weekdaysBack(endISO, n) {
  const out = []
  const d = new Date(`${endISO}T00:00:00Z`)
  while (out.length < n) {
    const wd = d.getUTCDay()
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() - 1)
  }
  return out.reverse()
}
function mkBars(endISO, n, fn) {
  return weekdaysBack(endISO, n).map((date, i) => {
    const close = Number(fn(i).toFixed(4))
    return { date, open: close, high: close, low: close, close, adjustedClose: close, volume: 1_000_000 + i }
  })
}

// ── 最小 schema（检测器单测用内存库；与 access.mjs 规范化表同列名）────────────
function memDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE entities (ref TEXT, ticker TEXT, type TEXT, metadata TEXT);
    CREATE TABLE events (id TEXT, date TEXT, title TEXT, summary TEXT);
    CREATE TABLE event_entities (event_id TEXT, entity_ref TEXT, origin TEXT);
  `)
  return db
}

// ── 子进程用例 ─────────────────────────────────────────────────────────────
async function runCase(mode) {
  const TMP_DB = process.env.BLUE_LINE_DB_FILE
  for (const suf of ['', '-wal', '-shm']) {
    if (existsSync(TMP_DB + suf)) unlinkSync(TMP_DB + suf)
    if (existsSync(SRC_DB + suf)) copyFileSync(SRC_DB + suf, TMP_DB + suf)
  }

  const netCalls = []
  globalThis.fetch = async (url) => {
    netCalls.push(String(url))
    throw new Error(`离线测试禁止网络访问：${String(url).slice(0, 80)}`)
  }

  const cac = await import(pathToFileURL(join(SERVER_DIR, 'company-action-context.mjs')).href)
  const { classifyCompanyActionEvent, detectCompanyActionContext, buildActionContextPrompt, ACTION_FORBIDDEN_RE, sameFactConflicts } = cac

  let fail = 0
  const check = (name, cond, detail = '') => {
    if (cond) console.log(`  ok    ${name}`)
    else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
  }

  // ── ① pure：分类器 + 检测窗口 + 渲染 ─────────────────────────────────────
  if (mode === 'pure') {
    check('导出 classify/detect/build 三函数', [classifyCompanyActionEvent, detectCompanyActionContext, buildActionContextPrompt].every((f) => typeof f === 'function'))
    check('禁词表与 #98 同口径', ACTION_FORBIDDEN_RE.source === FORBIDDEN_RE.source, ACTION_FORBIDDEN_RE.source)

    // 分类器逐例（[标题, 期望 kind 数组]）
    const cases = [
      // 正例
      ['上交所并购重组委审议通过中金公司换股吸收合并东兴、信达证券', ['M&A']],
      ['精测电子停牌 筹划重大资产重组', ['M&A', 'suspension']],
      ['国泰君安国际复牌大涨37%，私有化溢价约44.2%', ['M&A', 'suspension']],
      ['澳洲资源应公司要求停牌待发公告', ['suspension']],
      ['金力永磁注销272.32万股已回购股份', ['cap-action']],
      // 修订：ex-dividend 改为**分红日历单一路径**（srv-div-*/srv-cal-*-dividend-*/
      // origin=corporate-action）——新闻标题里的「除权除息/派息」不再单独判除息相位
      //（除权仍由 CAP_PATTERNS 收）；日历未覆盖时由 exDividend.status='uncovered' 诚实降级。
      ['国泰海通宣布8月31日除权除息，每股派息0.34676港元', ['cap-action']],
      ['XX公司拟每10股转增4股送股2股', ['cap-action']],
      ['XX公司增发新股募集资金', ['cap-action']],
      // 负向防区（false-positive）
      ['鹏鼎控股8月合并营收38.1亿元 同比增长18.44%', []],
      ['XX公司合并报表范围变更', []],
      ['XX公司合并净利润同比增长', []],
      ['联想2029年到期可换股债券获部分转换并注销', []],
      ['太古股份公司A及B宣布已成功执行债券加速换股交易', []],
      ['腾讯控股8月25日斥资3亿港元回购68.2万股', []],
      ['腾讯混元合并成立基础模型部，姚顺雨统一管理', []],
      ['XX公司发布独立财务顾问报告，供股东决策参考', []],   // 子串防区：供股(?!东)
      ['XX公司重要约束条件说明', []],                        // 子串防区：要约(?!束)
      ['XX公司合并股份并注销', ['cap-action']],              // 反向拆股：合并 负向表排除 → cap-action 单独收
      ['中金公司发布2026年半年度业绩及中期业绩公告', []],
    ]
    for (const [title, want] of cases) {
      const got = classifyCompanyActionEvent({ id: 'x', title, summary: '' })
      check(`classify「${title.slice(0, 26)}」→ ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want), `got=${JSON.stringify(got)}`)
    }
    // id 派生（EODHD 日历注入）
    check('classify srv-div-* → ex-dividend', JSON.stringify(classifyCompanyActionEvent({ id: 'srv-div-0386.HK-2026-09-21', title: '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21' })) === '["ex-dividend"]')
    check('classify srv-cal-*-dividend-* → ex-dividend', JSON.stringify(classifyCompanyActionEvent({ id: 'srv-cal-0267.HK-dividend-2026-11-02', title: '中信股份除净日 11-02' })) === '["ex-dividend"]')
    check('classify srv-cal-*-split-* → cap-action', JSON.stringify(classifyCompanyActionEvent({ id: 'srv-cal-XXX-split-2026-10-01', title: 'XX拆股 2/1' })) === '["cap-action"]')
    check('classify srv-cal-*-earnings-* → 无命中（日历事实不构成定价语境）', JSON.stringify(classifyCompanyActionEvent({ id: 'srv-cal-XXX-earnings-2026-10-01', title: 'XX财报日（预计 10-01）' })) === '[]')
    check('classify origin=corporate-action → ex-dividend（与 id 前缀冗余，标题无关键词也命中）', JSON.stringify(classifyCompanyActionEvent({ id: 'legacy-id', title: 'XX公司公告', origin: 'corporate-action' })) === '["ex-dividend"]')
    check('classify 空输入 → []', JSON.stringify(classifyCompanyActionEvent(null)) === '[]' && JSON.stringify(classifyCompanyActionEvent({})) === '[]')

    // 检测窗口（内存库）
    const db = memDb()
    const today = '2026-09-08'
    const insEv = db.prepare(`INSERT INTO events (id, date, title, summary) VALUES (?,?,?,?)`)
    const insLink = db.prepare(`INSERT INTO event_entities (event_id, entity_ref, origin) VALUES (?,?,?)`)
    const add = (id, date, title, summary = '', origin = 'evidence') => { insEv.run(id, date, title, summary); insLink.run(id, SELF, origin) }
    db.prepare(`INSERT INTO entities (ref, ticker, metadata) VALUES (?,?,?)`).run(SELF, SELF, null)
    add('ma-1', '2026-08-27', '上交所并购重组委审议通过中金公司换股吸收合并东兴、信达证券')
    add('ma-old', '2026-05-01', 'XX公司重大资产重组预案')          // 130 天前 → 窗口外
    add('fp-1', '2026-08-20', '鹏鼎控股8月合并营收38.1亿元')        // 负向防区 → 不入段
    add('sus-1', '2026-08-30', 'XX公司停牌待发公告')
    add('div-future', '2026-09-21', 'XX派息：每股 0.1 HKD，除净日 09-21', '', 'corporate-action')
    add('div-far', '2026-10-25', 'XX除净日 10-25')                 // 47 天后 → 前瞻 30 天外
    add('div-past', '2026-06-01', 'XX除净日 06-01')                 // 99 天前 → ex-div 回看 10 天外
    const ctx = detectCompanyActionContext(db, SELF, { today })
    const kinds = ctx.kinds.map((k) => k.kind)
    check('检测：命中且顺序 = [M&A, suspension, ex-dividend]', JSON.stringify(kinds) === '["M&A","suspension","ex-dividend"]', JSON.stringify(kinds))
    const ma = ctx.kinds.find((k) => k.kind === 'M&A')
    check('检测：M&A 只收窗口内 1 条（130 天前的不算）', ma?.count === 1 && ma.eventIds.join() === 'ma-1', JSON.stringify(ma))
    check('检测：M&A since = 12 天（今天 − 最近事件日）', ma?.since === 12, String(ma?.since))
    const exd = ctx.kinds.find((k) => k.kind === 'ex-dividend')
    check('检测：ex-dividend 只收前瞻 30 天内 1 条（47 天后/99 天前不算）', exd?.count === 1 && exd.eventIds.join() === 'div-future', JSON.stringify(exd))
    check('检测：ex-dividend since = −13（未来除净日）', exd?.since === -13, String(exd?.since))
    check('检测：负向事件（合并营收）不进任何 kind', !ctx.kinds.some((k) => k.eventIds.includes('fp-1')))
    check('检测：hit=true 且 notes 有汇总行', ctx.hit === true && ctx.notes.length === 3, JSON.stringify(ctx.notes))
    // 数据字段截断（数组有上限、count 恒为真实条数）
    for (let i = 0; i < 25; i++) add(`ma-cap-${i}`, `2026-07-${String((i % 28) + 1).padStart(2, '0')}`, `测试标的收购事项 ${i}`)
    const capMa = detectCompanyActionContext(db, SELF, { today }).kinds.find((k) => k.kind === 'M&A')
    check('检测：eventIds ≤20 / titles ≤5，count 真实（1+25=26）', capMa.eventIds.length === 20 && capMa.titles.length === 5 && capMa.count === 26, JSON.stringify({ ids: capMa.eventIds.length, titles: capMa.titles.length, count: capMa.count }))
    check('检测：无事件标的 → 空态（hit=false, kinds=[]）', detectCompanyActionContext(db, 'NOBODY.SS', { today }).hit === false)
    check('检测：db=null → 空态不抛', detectCompanyActionContext(null, SELF, { today }).hit === false)
    db.prepare(`UPDATE entities SET metadata=? WHERE ticker=?`).run(JSON.stringify({ delisted: true }), SELF)
    check('检测：metadata.delisted → 退市守卫空态', detectCompanyActionContext(db, SELF, { today }).hit === false)

    // ── exDividend 三态（修订：分红日历驱动 + 覆盖降级）────────────────
    const dbD = memDb()
    const insD = dbD.prepare(`INSERT INTO events (id, date, title, summary) VALUES (?,?,?,?)`)
    const linkD = dbD.prepare(`INSERT INTO event_entities (event_id, entity_ref, origin) VALUES (?,?,?)`)
    const entD = (ref) => dbD.prepare(`INSERT INTO entities (ref, ticker, metadata) VALUES (?,?,NULL)`).run(ref, ref)
    const addD = (ref, id, date, title, origin = 'evidence') => { insD.run(id, date, title, ''); linkD.run(id, ref, origin) }
    for (const r of ['DIV-A.SS', 'DIV-B.SS', 'DIV-C.SS', 'DIV-D.SS']) entD(r)
    // A：日历行在窗口内（今日除净）→ active
    addD('DIV-A.SS', 'srv-div-DIV-A.SS-2026-09-08', '2026-09-08', 'A公司派息：每股 0.5 CNY，除净日 09-08', 'corporate-action')
    // B：只有分红线索、无日历行 → uncovered（不猜日期）
    addD('DIV-B.SS', 'news-b-1', '2026-08-26', 'B公司公告中期股息分配方案')
    // C：全是普通新闻 → none
    addD('DIV-C.SS', 'news-c-1', '2026-09-01', 'C公司签署设备采购合同')
    // D：60 天前有过日历行（源覆盖过本股），窗口内无 → none 且 calendarEver=true
    addD('DIV-D.SS', 'srv-div-DIV-D.SS-2026-07-10', '2026-07-10', 'D公司派息：每股 0.3 CNY，除净日 07-10', 'corporate-action')
    const stOf = (t) => detectCompanyActionContext(dbD, t, { today }).exDividend
    const stA = stOf('DIV-A.SS'); const stB = stOf('DIV-B.SS'); const stC = stOf('DIV-C.SS'); const stD = stOf('DIV-D.SS')
    check('exDividend：窗口内日历行 → active + exDate/since', stA.status === 'active' && stA.exDate === '2026-09-08' && stA.since === 0, JSON.stringify(stA))
    check('exDividend：有分红线索无日历行 → uncovered（除净日不可判，不猜）', stB.status === 'uncovered' && stB.exDate === null && stB.clueCount === 1, JSON.stringify(stB))
    check('exDividend：无线索无日历 → none', stC.status === 'none' && stC.calendarEver === false, JSON.stringify(stC))
    check('exDividend：源曾覆盖但窗口内无 → none + calendarEver=true', stD.status === 'none' && stD.calendarEver === true, JSON.stringify(stD))
    check('exDividend：退市守卫空态也带 exDividend 字段（消费方无需判 undefined）',
      detectCompanyActionContext(db, SELF, { today }).exDividend !== undefined && detectCompanyActionContext(null, SELF, { today }).exDividend === null)
    // 线索自带除净日 → clueExDate 提示（仍不构成相位）
    addD('DIV-B.SS', 'news-b-2', '2026-08-28', 'B公司将于9月10日除权除息 每股派息0.2元')
    const stB2 = stOf('DIV-B.SS')
    check('exDividend：线索含明确除净日 → clueExDate 提示但 status 仍 uncovered',
      stB2.status === 'uncovered' && stB2.exDate === null && stB2.clueExDate === '2026-09-10', JSON.stringify(stB2))

    // ── 除净相位「属主上市地」（R4- 修）──────────────────────────
    // 实测靶子：A/H 双上市公司两个上市地**各有自己的除净日**（2318.HK 09-02 价格 −2.29%
    // ≈ 机械 1.14395/56.75 = 2.02%；601318.SS 09-10），两条日历行经同一实体链接同时挂在
    // 两个页面上。旧实现只按「|since| 最近」取行 → 2318.HK/0728.HK 两页把 A 股除净日 09-10
    // 报成自己的「1 日前除息」= 展示了会当真的错误日期（纪律：错误信息 > 信息不足）。
    const todayL = '2026-09-11'
    const dbL = memDb()
    const insL = dbL.prepare(`INSERT INTO events (id, date, title, summary) VALUES (?,?,?,?)`)
    const linkL = dbL.prepare(`INSERT INTO event_entities (event_id, entity_ref, origin) VALUES (?,?,?)`)
    const entL = (ref, type = 'company') => dbL.prepare(`INSERT INTO entities (ref, ticker, type, metadata) VALUES (?,?,?,NULL)`).run(ref, ref, type)
    // 事件行按 id 只插一次（生产 events.id 是主键），再按需挂到多个实体——模拟 A/H 双上市
    // 「同一批日历行同时出现在两个页面上」的真实形态（若每次 addL 都插事件行，最简 schema
    // 无主键约束会造出同 id 重复行、JOIN 后被放大成假重复）。
    const seenEv = new Set()
    const addL = (ref, id, date, title, origin = 'corporate-action') => {
      if (!seenEv.has(id)) { seenEv.add(id); insL.run(id, date, title, '') }
      linkL.run(id, ref, origin)
    }
    for (const r of ['HPAIR.HK', 'APAIR.SS', 'SONLY.HK', 'LEGACY.SS', 'SPOT-XX', 'IDX-XX']) {
      entL(r, r.startsWith('SPOT-') || r.startsWith('IDX-') ? 'commodity' : 'company')
    }
    // 双上市：两条行都挂到两个页面上（模拟 A/H 同日公司）
    addL('HPAIR.HK', 'srv-div-HPAIR.HK-2026-09-02', '2026-09-02', '配对样本派息：每股 1.14395 HKD，除净日 09-02')
    addL('HPAIR.HK', 'srv-div-APAIR.SS-2026-09-10', '2026-09-10', '配对样本派息：每股 0.98 CNY，除净日 09-10')
    addL('APAIR.SS', 'srv-div-HPAIR.HK-2026-09-02', '2026-09-02', '配对样本派息：每股 1.14395 HKD，除净日 09-02')
    addL('APAIR.SS', 'srv-div-APAIR.SS-2026-09-10', '2026-09-10', '配对样本派息：每股 0.98 CNY，除净日 09-10')
    const ctxL = (t) => detectCompanyActionContext(dbL, t, { today: todayL })
    const stPairH = ctxL('HPAIR.HK').exDividend
    const stPairA = ctxL('APAIR.SS').exDividend
    check('属主：H 页相位锚到自己的 09-02（不得被 A 股 09-10 顶掉）',
      stPairH.status === 'active' && stPairH.exDate === '2026-09-02' && stPairH.since === 9, JSON.stringify(stPairH))
    check('属主：A 页相位锚到自己的 09-10（不被兄弟行改写）',
      stPairA.status === 'active' && stPairA.exDate === '2026-09-10' && stPairA.since === 1, JSON.stringify(stPairA))
    check('属主：两页都带 sibling 标注（另一上市地日期，只标注不充相位）',
      stPairH.sibling?.ticker === 'APAIR.SS' && stPairH.sibling?.exDate === '2026-09-10' && stPairA.sibling?.ticker === 'HPAIR.HK' && stPairA.sibling?.exDate === '2026-09-02',
      JSON.stringify([stPairH.sibling, stPairA.sibling]))
    const exdH = ctxL('HPAIR.HK').kinds.find((k) => k.kind === 'ex-dividend')
    check('属主：ex-dividend 徽标只认本上市地行（count=1、锚自己的日期）',
      exdH?.count === 1 && exdH?.latestDate === '2026-09-02', JSON.stringify(exdH))
    check('属主：srv-cal-*-dividend-* 未来行同样认属主（H 页仍取自己的 09-02）',
      (() => {
        addL('HPAIR.HK', 'srv-cal-HPAIR.HK-dividend-2026-10-05', '2026-10-05', '配对样本除净日 10-05', 'calendar')
        return ctxL('HPAIR.HK').exDividend.exDate === '2026-09-02'
      })())
    // 只有兄弟上市地行 → uncovered + sibling 标注（既不报 active、也不报 none）
    addL('SONLY.HK', 'srv-div-PEER.SS-2026-09-10', '2026-09-10', '兄弟样本派息：每股 0.5 CNY，除净日 09-10')
    const stSibOnly = ctxL('SONLY.HK').exDividend
    check('属主：本上市地无行、只有兄弟行 → uncovered + sibling（不拿别家日期当相位）',
      stSibOnly.status === 'uncovered' && stSibOnly.exDate === null && stSibOnly.since === null && stSibOnly.sibling?.exDate === '2026-09-10' && stSibOnly.note.includes('另一上市地'), JSON.stringify(stSibOnly))
    check('属主：该情形 kinds 里不得出现 ex-dividend（徽标不得借兄弟行日期）',
      (ctxL('SONLY.HK').kinds.find((k) => k.kind === 'ex-dividend') ?? null) === null)
    // 属主不可解析（id 格式漂移）→ 按本上市地处理（不因解析失败丢掉真实行）
    addL('LEGACY.SS', 'legacy-div-id', '2026-09-10', '老格式派息行')
    const stLegacyRow = ctxL('LEGACY.SS').exDividend
    check('属主：id 无法解析 → 退化为本上市地（保旧行为）',
      stLegacyRow.status === 'active' && stLegacyRow.exDate === '2026-09-10', JSON.stringify(stLegacyRow))

    // ── 非公司 ref 闸（R4- 派生项）──────────────────────────────
    // 实例：layer-signals?ticker=SPOT-AL 曾返回 exDividend.status='active'（锚到 2600.HK 的
    // 除净日）——商品指标没有除净机制，是埋在管线里的错误答案（今天无消费方）。
    const stSpot = ctxL('SPOT-XX')
    check('非公司闸：type=commodity → 诚实空态（hit=false, kinds=[], exDividend=null）',
      stSpot.hit === false && stSpot.kinds.length === 0 && stSpot.exDividend === null, JSON.stringify(stSpot))
    check('非公司闸：type=index → 诚实空态', ctxL('IDX-XX').exDividend === null && ctxL('IDX-XX').hit === false)
    check('非公司闸：SPOT- 前缀无实体行也拦（零 DB 兜底）', ctxL('SPOT-NOENT').exDividend === null)
    // 事件链仍在但无实体行 → 不拦（历史残留 ref 不应因缺行丢掉已有语境）
    addL('ORPHAN.SS', 'srv-div-ORPHAN.SS-2026-09-10', '2026-09-10', '无实体行样本派息')
    check('非公司闸：entities 无该行 → 不拦（诚实空态 ≠ 假空态）',
      ctxL('ORPHAN.SS').exDividend?.status === 'active', JSON.stringify(ctxL('ORPHAN.SS').exDividend))
    // schema 漂移：entities 无 type 列（旧/极简库）→ 不得把全部标的判成空态
    const dbNoType = new DatabaseSync(':memory:')
    dbNoType.exec(`
      CREATE TABLE entities (ref TEXT, ticker TEXT, metadata TEXT);
      CREATE TABLE events (id TEXT, date TEXT, title TEXT, summary TEXT);
      CREATE TABLE event_entities (event_id TEXT, entity_ref TEXT, origin TEXT);
    `)
    dbNoType.prepare(`INSERT INTO entities (ref, ticker, metadata) VALUES ('NOTYPE.SS','NOTYPE.SS',NULL)`).run()
    dbNoType.prepare(`INSERT INTO events (id, date, title, summary) VALUES ('srv-div-NOTYPE.SS-2026-09-10','2026-09-10','无 type 列派息','')`).run()
    dbNoType.prepare(`INSERT INTO event_entities (event_id, entity_ref, origin) VALUES ('srv-div-NOTYPE.SS-2026-09-10','NOTYPE.SS','corporate-action')`).run()
    check('非公司闸：entities 无 type 列 → 退化为只读 metadata，语境照常（不制造假空态）',
      detectCompanyActionContext(dbNoType, 'NOTYPE.SS', { today: todayL }).exDividend?.status === 'active',
      JSON.stringify(detectCompanyActionContext(dbNoType, 'NOTYPE.SS', { today: todayL }).exDividend))

    // ── 同事实互斥探测────────────────────────────────────────
    const bhpOld = { id: 'srv-stock-bhp-ax-1-0', date: '2026-08-25', title: '必和必拓9月4日除息 每股派息1.98美元' }
    const bhpCal = { id: 'srv-div-BHP.AX-2026-09-03', date: '2026-09-03', title: '必和必拓派息：每股 1.38 AUD，除净日 09-03' }
    const svlA = { id: 'svl-a', date: '2026-07-21', title: 'Silver Mines确认Bowdens项目经济性稳健，银储量升至9350万盎司' }
    const svlB = { id: 'svl-b', date: '2026-08-28', title: 'Silver Mines发布Bowdens银矿DFS' }
    const cBhp = sameFactConflicts(bhpOld, [bhpCal])
    check('同事实：BHP 派息两版本 → 命中 exdate-conflict', cBhp.length === 1 && cBhp[0].reason === 'exdate-conflict' && cBhp[0].theme === 'dividend', JSON.stringify(cBhp))
    const cSvl = sameFactConflicts(svlA, [svlB])
    check('同事实：SVL DFS 成果 vs 二次报道（相隔 38 天）→ same-subject', cSvl.length === 1 && cSvl[0].reason === 'same-subject' && cSvl[0].days === 38, JSON.stringify(cSvl))
    check('同事实：双上市两条日历行（不同 ticker）→ 不报（A/H 两种披露口径并存）',
      sameFactConflicts({ id: 'srv-div-2318.HK-2026-09-02', date: '2026-09-02', title: '中国平安派息：每股 1.14395 HKD，除净日 09-02' },
        [{ id: 'srv-div-601318.SS-2026-09-10', date: '2026-09-10', title: '中国平安派息：每股 0.98 CNY，除净日 09-10' }]).length === 0)
    check('同事实：无关主题/不同事实 → 不报',
      sameFactConflicts({ id: 'x', date: '2026-09-01', title: '紫金矿业发布铜产量指引' }, [{ id: 'y', date: '2026-09-02', title: '紫金矿业扩建冶炼产能' }]).length === 0 &&
      sameFactConflicts({ id: 'p', date: '2026-08-23', title: '中国石化2026年上半年归母净利润256.27亿元' }, [{ id: 'q', date: '2026-09-21', title: '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21' }]).length === 0)
    check('同事实：窗口外（>45 天）→ 不报', sameFactConflicts({ id: 'a', date: '2026-06-01', title: '必和必拓派息：每股 1.0 AUD，除净日 06-01' }, [bhpCal]).length === 0)

    // 渲染段
    const rendered = buildActionContextPrompt(ctx)
    check('渲染：空态 → 空串（prompt 逐字节不变）', buildActionContextPrompt({ kinds: [] }) === '' && buildActionContextPrompt(null) === '')
    check('渲染：含注入段标题', rendered.includes(MARK))
    check('渲染：禁词零命中（静态文案 + 标题样例）', !FORBIDDEN_RE.test(rendered), rendered.slice(0, 200))
    check('渲染：四类中文标签在场（M&A/停牌/除净）', rendered.includes('并购重组协商期') && rendered.includes('停牌/复牌') && rendered.includes('除净（分红机械调整）'))
    check('渲染：命中事件标题原样在场', rendered.includes('换股吸收合并'))
    check('渲染：负向事件标题不在段内', !rendered.includes('合并营收'))
    const withDirty = buildActionContextPrompt({
      windowDays: 90,
      kinds: [{ kind: 'M&A', label: '并购重组协商期', eventIds: ['a'], titles: ['XX复牌大涨37%', '干净的并购标题'], count: 2, latestDate: '2026-08-27', since: 1, notes: [] }],
    })
    check('渲染：含禁词的标题被过滤（不净化不改写，只省略）', withDirty.includes('干净的并购标题') && !withDirty.includes('大涨37%') && !FORBIDDEN_RE.test(withDirty), withDirty)
    return fail
  }

  // ── ②③ 集成：forecastStoryEvents 注入点 ──────────────────────────────────
  const pipeline = await import(pathToFileURL(join(SERVER_DIR, 'pipeline.mjs')).href)
  const { forecastStoryEvents } = pipeline
  const { openDb } = await import(pathToFileURL(join(SERVER_DIR, 'db/access.mjs')).href)
  const db = openDb(TMP_DB)
  const now = new Date().toISOString()
  const nowMs = Date.now()

  // 合成实体 + 事件 + 事件↔实体链接 + 行情（幂等：先删后插）
  db.prepare(`DELETE FROM event_entities WHERE entity_ref IN (?,?)`).run(SELF, CLEAN)
  db.prepare(`DELETE FROM events WHERE id LIKE 'cac-%'`).run()
  db.prepare(`DELETE FROM entities WHERE ref IN (?,?)`).run(SELF, CLEAN)
  db.prepare(`DELETE FROM stock_market WHERE ticker IN (?,?)`).run(SELF, CLEAN)
  const insEnt = db.prepare(`INSERT INTO entities (ref, type, name, name_zh, aliases, ticker, tracked, updated_at) VALUES (?,?,?,?,?,?,?,?)`)
  insEnt.run(SELF, 'company', 'Test Context Alpha', '测试语境阿尔法', JSON.stringify(['TEST CONTEXT ALPHA']), SELF, 1, now)
  insEnt.run(CLEAN, 'company', 'Test Context Beta', '测试语境贝塔', JSON.stringify(['TEST CONTEXT BETA']), CLEAN, 1, now)
  const insEv = db.prepare(`INSERT INTO events (id, date, title, summary, major, created_at, updated_at, enriched) VALUES (?,?,?,?,0,?,?,1)`)
  const insLink = db.prepare(`INSERT INTO event_entities (event_id, entity_ref, origin) VALUES (?,?,?)`)
  // 命中：并购（近 30 天）+ 除净（未来 15 天，EODHD 日历注入同款 id）
  const addEv = (id, date, title, summary) => insEv.run(id, date, title, summary, now, now)
  addEv('cac-ma-1', '2026-08-27', '上交所并购重组委审议通过测试语境阿尔法换股吸收合并东兴、信达证券', '合成摘要：并购重组委审议通过。')
  insLink.run('cac-ma-1', SELF, 'evidence')
  addEv('cac-div-1', '2026-09-23', '测试语境阿尔法派息：每股 0.1 HKD，除净日 09-23', '合成摘要：除净。')
  insLink.run('cac-div-1', SELF, 'corporate-action')
  // 负向：合并营收（不得进语境段）
  addEv('cac-fp-1', '2026-08-20', '测试语境阿尔法8月合并营收38.1亿元', '合成摘要：合并营收。')
  insLink.run('cac-fp-1', SELF, 'evidence')
  // 对照标的：干净事件
  for (const [i, t] of ['测试语境贝塔发布季度业绩', '测试语境贝塔签署供应协议', '测试语境贝塔召开股东大会'].entries()) {
    addEv(`cac-clean-${i}`, `2026-08-2${i + 1}`, t, '合成摘要。')
    insLink.run(`cac-clean-${i}`, CLEAN, 'evidence')
  }
  const insMkt = db.prepare(`INSERT OR REPLACE INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?,?,?,?)`)
  insMkt.run(SELF, 'history', JSON.stringify({ bars: mkBars('2026-09-07', 30, (i) => 100 + i * 0.3 + Math.sin(i / 2)) }), nowMs)
  insMkt.run(CLEAN, 'history', JSON.stringify({ bars: mkBars('2026-09-07', 30, (i) => 50 + i * 0.2) }), nowMs)

  const mkStory = (id, ticker, title, events) => ({ id, kind: 'stock', title, dek: '', tags: [], tickers: [ticker], events, forecast: null })
  const storyA = mkStory(SID, SELF, '测试语境阿尔法（离线）', [
    { id: 'cac-ma-1', date: '2026-08-27', title: '上交所并购重组委审议通过测试语境阿尔法换股吸收合并东兴、信达证券', summary: '合成摘要：并购重组委审议通过。' },
    { id: 'cac-div-1', date: '2026-09-23', title: '测试语境阿尔法派息：每股 0.1 HKD，除净日 09-23', summary: '合成摘要：除净。' },
    { id: 'cac-fp-1', date: '2026-08-20', title: '测试语境阿尔法8月合并营收38.1亿元', summary: '合成摘要：合并营收。' },
    { id: 'cac-a4', date: '2026-08-19', title: '测试语境阿尔法日常动态一', summary: '合成摘要一' },
    { id: 'cac-a5', date: '2026-08-18', title: '测试语境阿尔法日常动态二', summary: '合成摘要二' },
  ])
  const storyB = mkStory(CID, CLEAN, '测试语境贝塔（离线）', [
    { id: 'cac-clean-0', date: '2026-08-21', title: '测试语境贝塔发布季度业绩', summary: '合成摘要。' },
    { id: 'cac-clean-1', date: '2026-08-22', title: '测试语境贝塔签署供应协议', summary: '合成摘要。' },
    { id: 'cac-clean-2', date: '2026-08-23', title: '测试语境贝塔召开股东大会', summary: '合成摘要。' },
  ])
  const captured = {}
  const fake = async (system, user) => { captured[user.includes(CLEAN) ? CID : SID] = { system, user }; return { events: [], price: null } }
  await forecastStoryEvents(storyA, { force: true, _llmJSON: fake })
  await forecastStoryEvents(storyB, { force: true, _llmJSON: fake })

  check('fetch 守卫未被触发（零网络尝试）', netCalls.length === 0, netCalls.join(', '))
  check('两臂 LLM 调用被注入缝接住', captured[SID] && captured[CID])
  const uA = captured[SID]?.user ?? ''
  const uB = captured[CID]?.user ?? ''
  const hasMarkA = uA.includes(MARK)
  const hasMarkB = uB.includes(MARK)

  if (mode === 'off') {
    check('off：命中标的 prompt 无注入段', !hasMarkA)
    check('off：对照标的 prompt 无注入段', !hasMarkB)
    check('off：时间线在场（样本可测）', uA.includes('换股吸收合并') && uA.includes('对该股后续方向给出量化预测'))
  } else if (mode === 'on') {
    check('on：命中标的注入段在场', hasMarkA)
    check('on：对照标的零注入（命中才输出）', !hasMarkB)
    // 注入段边界：MARK → 下一段「今天是」（注入块在头部稳定区，其后即时间线）。
    // 不能用固定长度切片——会把时间线里的负向事件标题卷进来（假失败）。
    const segStart = uA.indexOf(MARK)
    const segEnd = uA.indexOf('\n今天是', segStart)
    const seg = uA.slice(segStart, segEnd > segStart ? segEnd : segStart + 700)
    check('on：段内命中类标签在场（并购重组协商期 / 除净）', seg.includes('并购重组协商期') && seg.includes('除净（分红机械调整）'))
    check('on：段内引用命中事件标题', seg.includes('换股吸收合并'))
    check('on：负向事件（合并营收）不进段', !seg.includes('合并营收'))
    check('on：禁词零命中（段全文）', !FORBIDDEN_RE.test(seg), seg.slice(0, 200))
    check('on：含「只给语境不给方向」纪律句', seg.includes('不要据此推断方向'))
  }

  if (PROMPT_DIR) {
    mkdirSync(PROMPT_DIR, { recursive: true })
    for (const [k, v] of Object.entries(captured)) {
      writeFileSync(join(PROMPT_DIR, `${mode}.${k}.user.txt`), v.user)
      writeFileSync(join(PROMPT_DIR, `${mode}.${k}.system.txt`), v.system)
      writeFileSync(join(PROMPT_DIR, `${mode}.${k}.hash.txt`), promptHash(v))
    }
  }
  return fail
}

// ── 父进程 ────────────────────────────────────────────────────────────────
const TMP_ROOT = join(tmpdir(), `bl-cac-${process.pid}`)
const TMP_SERVER = join(TMP_ROOT, 'server')
const TMP_PROMPT = join(TMP_ROOT, 'prompts')
const TMP_DB = join(TMP_ROOT, 'copy.sqlite')

if (CASE) {
  const fail = await runCase(CASE)
  process.exit(fail ? 1 : 0)
}

if (!PURE_ONLY && !existsSync(SRC_DB)) {
  console.log(`skip: 本地库不存在（${SRC_DB}），--db= 指定其他库或先建库`)
  process.exit(0)
}

let failed = 0

// ⑦ 语法（四个改动文件）
for (const f of ['company-action-context.mjs', 'layer-signals.mjs', 'limits.mjs', 'pipeline.mjs']) {
  const r = spawnSync(process.execPath, ['--check', join(REPO, 'server', f)], { stdio: 'pipe' })
  if (r.status === 0) console.log(`  ok    node --check server/${f}`)
  else { failed++; console.error(`  FAIL  node --check server/${f}\n${r.stderr}`) }
}

copyServerTree(TMP_SERVER)
const envBase = {
  ...process.env,
  __BL_CAC_SERVER: TMP_SERVER,
  __BL_CAC_PROMPT_DIR: TMP_PROMPT,
  BLUE_LINE_DB_FILE: TMP_DB,
  // 与 变量正交、且全臂一致：复核层关（省调用）、层信号关（computeLayerSignals 会拉 Yahoo）
  FORECAST_REVIEW_ENABLED: '0',
  FORECAST_LAYER_INJECT_ENABLED: '0',
}
const runArm = (mode, flags = {}) => {
  const r = spawnSync(process.execPath, [process.argv[1]], {
    env: { ...envBase, ...flags, __BL_CAC_CASE: mode },
    stdio: 'inherit',
  })
  if (r.status !== 0) failed++
}

console.log('\n── ① 纯函数 ─────────────────────────────────────────────')
runArm('pure')
if (!PURE_ONLY) {
  console.log('\n── ② off 臂（flag 未设）─────────────────────────────────')
  runArm('off')
  console.log('\n── ③ on 臂（FORECAST_ACTION_CONTEXT=1）──────────────────')
  runArm('on', { FORECAST_ACTION_CONTEXT: '1' })

  // ⑤ 跨臂插入性证明：on 臂 user == off 臂 user + 一段连续插入（其余逐字节相同）
  console.log('\n── ⑤ 插入性证明 ─────────────────────────────────────────')
  if (!existsSync(join(TMP_PROMPT, `on.${SID}.user.txt`)) || !existsSync(join(TMP_PROMPT, `off.${SID}.user.txt`))) {
    failed++
    console.error('  FAIL  留档 prompt 缺失（off/on 臂未跑通），跳过插入性证明')
  } else {
  const readP = (m, k) => readFileSync(join(TMP_PROMPT, `${m}.${k}.user.txt`), 'utf8')
  const offUser = readP('off', SID)
  const onUser = readP('on', SID)
  const offSys = readFileSync(join(TMP_PROMPT, `off.${SID}.system.txt`), 'utf8')
  const onSys = readFileSync(join(TMP_PROMPT, `on.${SID}.system.txt`), 'utf8')
  let p = 0
  while (p < offUser.length && p < onUser.length && offUser[p] === onUser[p]) p++
  let s = 0
  while (s < offUser.length - p && s < onUser.length - p && offUser[offUser.length - 1 - s] === onUser[onUser.length - 1 - s]) s++
  const inserted = onUser.slice(p, onUser.length - s)
  const rebuilt = offUser.slice(0, p) + inserted + offUser.slice(offUser.length - s)
  const insOk = rebuilt === onUser && inserted.length > 0 && onSys === offSys && inserted.includes(MARK) && !offUser.includes(MARK)
  if (insOk) {
    console.log(`  ok    on = off + 一段连续插入（「${MARK}」仅 on 臂在场），system 逐字节相同`)
    console.log(`       ↳ 插入段（${inserted.length} 字符）：${inserted.replace(/\n/g, '\\n')}`)
  } else {
    failed++
    console.error(`  FAIL  非纯插入（ok=${rebuilt === onUser} sysSame=${onSys === offSys} inserted=${inserted.slice(0, 60)}）`)
  }
  }

  // ⑥ 回归套件（先跑——④ 的 golden 断言复用 injection-flags 的输出）
  console.log('\n── ⑥ 回归套件（四套，ok 行数不低于基线）───────────────────')
  const suites = [
    ['test-forecast-antihallucination.mjs', 43],
    ['test-forecast-input-density.mjs', 65],
    ['test-forecast-industry-profile.mjs', 39],
    ['test-forecast-injection-flags.mjs', 42],
  ]
  const suiteOut = {}
  for (const [f, baseline] of suites) {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts', f)], { stdio: 'pipe', encoding: 'utf8' })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    suiteOut[f] = out
    // ok 行两种前缀：`  ok ` / `ok - `（antihallucination 用后者）
    const oks = (out.match(/^(?: {2}ok {4}|ok - )/gm) ?? []).length
    if (r.status === 0 && oks >= baseline) console.log(`  ok    ${f}：exit 0，ok=${oks}（基线 ${baseline}）`)
    else { failed++; console.error(`  FAIL  ${f}：exit=${r.status} ok=${oks}（基线 ${baseline}）\n${out.slice(-500)}`) }
  }

  // ④ golden 复现（7/8/9 同一枚改动前 hash）
  //   injection-flags 的 off 臂内部断言 `sha256 == GOLDEN_OFF_SHA256`（该常量在它脚本里），
  //   这里① 校验两边常量一致、② 校验那条断言真的 ok——两重保险，防常量被悄悄改掉。
  console.log('\n── ④ golden 复现（A/B-6/7/8/9 同一枚）────────────────────')
  const upstreamSrc = readFileSync(join(REPO, 'scripts/test-forecast-injection-flags.mjs'), 'utf8')
  const declared = /GOLDEN_OFF_SHA256 = '([0-9a-f]{64})'/.exec(upstreamSrc)?.[1]
  const goldenLineOk = /^ {2}ok {4}off：prompt 归一化 sha256 == 改动前 golden/m.test(suiteOut['test-forecast-injection-flags.mjs'] ?? '')
  if (declared === GOLDEN_OFF_SHA256 && goldenLineOk) {
    console.log(`  ok    off 臂归一化 sha256 == 改动前 golden（${GOLDEN_OFF_SHA256.slice(0, 12)}…）`)
  } else {
    failed++
    console.error(`  FAIL  golden 未复现（declared=${declared ?? 'n/a'} lineOk=${goldenLineOk}）`)
  }
}

rmSync(TMP_ROOT, { recursive: true, force: true })
console.log(failed ? `\n${failed} 个用例失败` : '\n全部用例通过')
process.exit(failed ? 1 : 0)
