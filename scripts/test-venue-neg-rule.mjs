#!/usr/bin/env node
// ci-exempt: 需 DB：sqlite3 .backup 从 server/blueline.sqlite 取只读快照跑 R3 场馆负规则；CI 无该库
// R3 场所型实体降级闸 + 裸代码负向屏蔽的直调断言（零 LLM / 零网络 / 不写主库）。
//
// 用法：node scripts/test-venue-neg-rule.mjs
//   1) 用 sqlite3 在线备份 API 把主库快照到 /tmp（只读副本），失败回退文件拷贝；
//   2) 从副本读 entities 行 → buildDynamicEntityTerms（与写路径同一份词典构建）；
//   3) 逐例直调 linkVerdict / venueContextReject，断言三态裁决。
//
// 覆盖两条规则：
//   ① 场所降级：命中实体属「交易所/场所」类 且 文本含披露语境词（披露|公告|发布|文件|监管|发函）
//   ② 裸代码屏蔽：PLS.AX 的裸代码 \bPLS\b 不再作证据（Paladin 的「PLS 项目」误链），
//      带后缀全写 PLS.AX 仍作证据。
// 退出码 0 = 全绿；1 = 有断言失败。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  buildDynamicEntityTerms,
  linkVerdict,
  venueContextReject,
  LINK_VENUE_STATS,
  cjkShortAliasGuard,
  termHit,
  evidenceTickersWith,
} from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SRC_DB = process.env.BLUE_LINE_DB ?? join(__dirname, '../server/blueline.sqlite')
const TMP_DB = join(tmpdir(), `blueline-r3-venue-${process.pid}.sqlite`)

function snapshot() {
  try {
    execFileSync('sqlite3', [`file:${SRC_DB}?mode=ro`, `.backup '${TMP_DB}'`], { stdio: ['ignore', 'ignore', 'pipe'] })
    return 'sqlite3 .backup（在线备份 API 快照）'
  } catch {
    for (const suffix of ['', '-wal', '-shm']) {
      const from = SRC_DB + suffix
      if (existsSync(from)) copyFileSync(from, TMP_DB + suffix)
    }
    return 'fs.copyFileSync（sqlite3 CLI 不可用，回退拷贝）'
  }
}

const how = snapshot()
const db = new DatabaseSync(TMP_DB, { readOnly: true })
const entityRows = db.prepare('SELECT ref, ticker, name, name_zh, aliases FROM entities').all()
db.close()
const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)

// ── 断言框架 ──────────────────────────────────────────────────────────────
const results = []
function check(name, actual, expected) {
  const ok = actual === expected
  results.push({ ok, name, actual, expected })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  → 实际 ${actual}，期望 ${expected}`}`)
}
// 公司实体裁决 span = title + summary（与 writeEvent 一致）；商品实体 span 只认 title。
const verdict = (sym, title, summary = '') => linkVerdict(dict, sym, `${title} ${summary}`.trim(), { title })
const verdictTitleOnly = (sym, title) => linkVerdict(dict, sym, title, { title })

console.log(`库快照：${how}\n词典：${Object.keys(dict).length} 个 ref（entities ${entityRows.length} 行 + 种子）\n`)

// 前置：场所实体的词表必须能命中场所名（否则「正常挂」断言无意义），且裸 PLS 已被剔除
check('词表前置：0388.HK 含「香港交易所」', (dict['0388.HK'] ?? []).includes('香港交易所'), true)
check('词表前置：PLS.AX 已剔除裸「pls」', (dict['PLS.AX'] ?? []).some((t) => t.toLowerCase() === 'pls'), false)

// ── ① 场所降级闸 ─────────────────────────────────────────────────────────
check('1 披露语境+场所名 → 0388.HK reject',
  verdict('0388.HK', '五矿资源(1208.HK)发布公告：港交所披露权益变动'), 'reject')
check('2 非披露语境+场所名 → 0388.HK evidence',
  verdict('0388.HK', '香港交易所推出新产品方案'), 'evidence')
check('3 场所自身公告（已知假阴性，锁行为） → 0388.HK reject',
  verdict('0388.HK', '港交所刊发《法律程序》公告'), 'reject')
check('4 标题无场所名、摘要含「港交所披露易」 → 0388.HK reject',
  verdict('0388.HK', '融创服务9月8日发布翌日披露报表', '该报表经港交所披露易网站刊发'), 'reject')
check('5 披露词但非场所实体 → BHP.AX evidence（闸不误伤公司）',
  verdict('BHP.AX', '必和必拓发布季度生产报告'), 'evidence')
check('6 场所降级不影响商品实体（title span） → SPOT-IO evidence',
  verdictTitleOnly('SPOT-IO', '铁矿石期货价格下跌 2%'), 'evidence')
check('7 venueContextReject 直调：场所+披露 = true / 场所无披露 = false / 非场所 = false',
  [venueContextReject(dict, '0388.HK', '港交所公告'), venueContextReject(dict, '0388.HK', '港交所推出新产品'),
    venueContextReject(dict, 'PLS.AX', 'PLS 项目公告')].join(','), 'true,false,false')

// ── ② 裸代码负向屏蔽（PLS.AX） ─────────────────────────────────────────────
check('8 裸「PLS 项目」（Paladin） → PLS.AX reject',
  verdict('PLS.AX', 'Paladin 的 PLS 项目资源量更新'), 'reject')
check('9 全称公司名 → PLS.AX evidence',
  verdict('PLS.AX', 'Pilbara Minerals 宣布扩产'), 'evidence')
check('10 全写代码 PLS.AX（带后缀）仍作证据 → PLS.AX evidence',
  verdict('PLS.AX', 'PLS.AX 公布季度产量'), 'evidence')

// ── ③ 2 字中文别名子串守卫──────────────────────────────
// 港铁（0066.HK）⊂「黑德兰港铁矿石」；长城（2333.HK）⊂「长城证券」。守卫只否决
// 「与排除短语跨度重叠」的出现，干净出现照常命中（香港铁路公司/港铁公司…）。
check('11 港铁 ⊂ 黑德兰港铁矿石 → 不命中（cjkShortAliasGuard 直调）',
  cjkShortAliasGuard('港铁', '黑德兰港铁矿石工人投票支持罢工'), false)
check('12 香港铁路公司 → 命中（港铁 在词内但无排除短语重叠）',
  cjkShortAliasGuard('港铁', '香港铁路公司公布中期业绩'), true)
check('13 港铁公司 2026 年报 → 命中',
  cjkShortAliasGuard('港铁', '港铁公司 2026 年报：乘客量回升'), true)
check('14 termHit 收口：港铁 × 黑德兰港铁矿石 → false（全消费方同口径）',
  termHit('港铁', '黑德兰港铁矿石工人投票支持罢工', '黑德兰港铁矿石工人投票支持罢工'), false)
check('15 termHit 收口：港铁 × 港铁公司 2026 年报 → true',
  termHit('港铁', '港铁公司 2026 年报：乘客量回升', '港铁公司 2026 年报：乘客量回升'), true)
check('16 长城 ⊂ 长城证券 → 不命中；长城汽车 → 命中',
  [cjkShortAliasGuard('长城', '长城证券发布2026年半年报'), cjkShortAliasGuard('长城', '长城汽车披露7月产销快报')].join(','),
  'false,true')
// 别名本身不在文本 → 不命中（守卫回归：初版先判排除短语、无排除短语即放行，
// 会让「港铁/长城」命中一切无排除短语的文本——集成实测抓到，修）
check('16b 别名不在文本 → 不命中（无排除短语也不得放行）',
  [cjkShortAliasGuard('长城', '黑德兰港铁矿石工人投票支持罢工'),
    cjkShortAliasGuard('港铁', '长城证券发布2026年半年报'),
    termHit('长城', '完全无关的文本', '完全无关的文本')].join(','),
  'false,false,false')
// 集成（依赖副本库有 0066.HK 词条）：铁矿石稿不再挂港铁公司
check('17 linkVerdict：黑德兰港铁矿石稿 → 0066.HK reject（词条在但命中被守卫否决）',
  verdict('0066.HK', '黑德兰港铁矿石工人投票支持罢工'), 'reject')
check('18 linkVerdict：港铁公司年报 → 0066.HK evidence（不误伤）',
  verdict('0066.HK', '港铁公司 2026 年报：乘客量回升'), 'evidence')
// 集成（相关个股路径，守卫初版 bug 的实测现场）：黑德兰稿不得带出 0066.HK/2333.HK
{
  const related = evidenceTickersWith({ title: '黑德兰港铁矿石工人投票支持罢工' }, dict)
  check('19 evidenceTickers：黑德兰港铁矿石稿不含 0066.HK / 2333.HK',
    String(!related.includes('0066.HK') && !related.includes('2333.HK')), 'true')
  const related2 = evidenceTickersWith({ title: '港铁公司 2026 年报：乘客量回升' }, dict)
  check('20 evidenceTickers：港铁公司年报仍带出 0066.HK',
    String(related2.includes('0066.HK')), 'true')
}

// ── 计数与清理 ────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok)
console.log(`\n场所降级计数 LINK_VENUE_STATS.venueContextRejected = ${LINK_VENUE_STATS.venueContextRejected}（本次进程内）`)
console.log(`${results.length - failed.length}/${results.length} 通过`)
for (const suffix of ['', '-wal', '-shm']) {
  try { rmSync(TMP_DB + suffix, { force: true }) } catch { /* 清理失败不影响结论 */ }
}
process.exit(failed.length ? 1 : 0)
