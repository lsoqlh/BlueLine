#!/usr/bin/env node
// ci-exempt: 需 DB：sqlite3 .backup 从 server/blueline.sqlite 取只读快照作数据源（用真实实体名验撞词）；CI 无该库
// CJK 子串碰撞自动检测的直调断言（零 LLM / 零网络 / 不写主库）。
//
// 用法：node scripts/test-cjk-substring-collision.mjs
//   A) 合成词典（零 DB、纯函数）：判据三条——不同公司屏蔽 / 同公司 A/H 保留 / 同实体保留 / 商品不参与。
//   B) 真实词典（主库 → /tmp 只读副本）：把实证误链的现场文本逐条喂 linkVerdict，断言三态裁决；
//      并断言 8 对同公司 A/H 碰撞**仍然命中**（防过度排除）。
// 必须由 'active'(exDate=，实为 Sinopec 的除净日) 转为 'uncovered'（PetroChina 真实
//      除净日 09-10 源未覆盖 → 诚实降级）。仅作用于 /tmp 副本。
// 退出码 0 = 全绿；1 = 有断言失败。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  buildDynamicEntityTerms,
  buildCjkCollisionShadows,
  installCjkCollisionShadows,
  CJK_COLLISION_SHADOWS,
  termHit,
  cjkShortAliasGuard,
  linkVerdict,
  evidenceTickersWith,
} from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'
import { detectCompanyActionContext } from '../server/modules/process/company-action-context.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SRC_DB = process.env.BLUE_LINE_DB ?? join(__dirname, '../server/blueline.sqlite')
const TMP_DB = join(tmpdir(), `blueline-cjk-collision-${process.pid}.sqlite`)
const TODAY = process.env.BLUE_LINE_TODAY ?? '2026-09-10'

const results = []
function check(name, actual, expected) {
  const ok = actual === expected
  results.push({ ok, name, actual, expected })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  → 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`}`)
}
const hasCjk = (s) => /[一-鿿]/.test(s)

// ══ A) 合成词典：判据三条 ══════════════════════════════════════════════════
console.log('── A) 合成词典（判据：不同公司屏蔽 / 同公司保留 / 同实体保留 / 商品不参与）──')
{
  const rows = [
    // 不同公司、名互为子串（PetroChina vs Sinopec）
    { ref: '0857.HK', ticker: '0857.HK', name: 'PETROCHINA', name_zh: '中国石油', aliases: '[]' },
    { ref: '0386.HK', ticker: '0386.HK', name: 'SINOPEC CORP', name_zh: '中国石油化工股份', aliases: '["中国石化"]' },
    // 不同公司、无交叉引用（BYD vs BYD Electronic）
    { ref: '1211.HK', ticker: '1211.HK', name: 'BYD COMPANY', name_zh: '比亚迪', aliases: '[]' },
    { ref: '0285.HK', ticker: '0285.HK', name: 'BYD ELECTRONIC', name_zh: '比亚迪电子', aliases: '["比亚迪电子"]' },
    // 同实体长短名（小米 / 小米集团-W 都由 1810.HK 承载）
    { ref: '1810.HK', ticker: '1810.HK', name: 'XIAOMI', name_zh: '小米集团-W', aliases: '["小米"]' },
    // 同公司 A/H：600362.SS 的 aliases 交叉引用 0358.HK
    { ref: '600362.SS', ticker: '600362.SS', name: 'JIANGXI COPPER CO', name_zh: '江西铜业', aliases: '["0358.HK"]' },
    { ref: '0358.HK', ticker: '0358.HK', name: 'JIANGXI COPPER', name_zh: '江西铜业股份', aliases: '["JIANGXI COPPER"]' },
    // 同公司 A/H：只有一侧登记（反向交叉引用也要能识别）
    { ref: '1398.HK', ticker: '1398.HK', name: 'ICBC', name_zh: '中国工商银行', aliases: '["601398.SS"]' },
    { ref: '601398.SS', ticker: '601398.SS', name: 'INDUSTRIAL & COMMERCIAL BK OF C', name_zh: '工商银行', aliases: '[]' },
  ]
  const dict = buildDynamicEntityTerms(rows, {})
  const table = CJK_COLLISION_SHADOWS

  check('A1 不同公司子串进表：中国石油 ⇐ 中国石油化工股份',
    (table.get('中国石油') ?? []).includes('中国石油化工股份'), true)
  check('A2 不同公司子串进表：比亚迪 ⇐ 比亚迪电子',
    (table.get('比亚迪') ?? []).includes('比亚迪电子'), true)
  check('A3 同实体长短名不进表：小米 / 小米集团-W',
    [table.has('小米'), table.has('小米集团')].join(','), 'false,false')
  check('A4 同公司 A/H 不进表：江西铜业 ⊂ 江西铜业股份',
    table.has('江西铜业'), false)
  check('A5 同公司 A/H 不进表：工商银行 ⊂ 中国工商银行（仅单侧登记）',
    table.has('工商银行'), false)
  check('A6 商品词条不参与碰撞域（合成词典无商品实体，表内无商品词）',
    [...table.keys()].every(hasCjk), true)

  check('A7 termHit：中国石油 × 「中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21」→ 不命中',
    termHit('中国石油', '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21', '中国石油化工股份派息：每股 0.1223 hkd，除净日 09-21'), false)
  check('A8 termHit：中国石油 × 「中国石油发布中期股息方案」→ 命中',
    termHit('中国石油', '中国石油发布中期股息方案', '中国石油发布中期股息方案'), true)
  check('A9 termHit：比亚迪 × 「比亚迪电子更新股息安排」→ 不命中；× 「比亚迪发布产销快报」→ 命中',
    [termHit('比亚迪', '比亚迪电子更新股息安排', '比亚迪电子更新股息安排'),
      termHit('比亚迪', '比亚迪发布产销快报', '比亚迪发布产销快报')].join(','), 'false,true')
  check('A10 termHit：江西铜业 × 「江西铜业股份发布公告」→ 命中（A/H 不误伤）',
    termHit('江西铜业', '江西铜业股份发布公告', '江西铜业股份发布公告'), true)
  check('A11 span 级否决：中国石油 出现在「中国石油化工股份…」+ 另一处干净出现 → 命中',
    termHit('中国石油', '中国石油化工股份派息，中国石油股价回升', '中国石油化工股份派息，中国石油股价回升'), true)
  check('A12 长词不误伤：中国石油 × 「中国石油集团昆仑资本增资」→ 命中（集团 不是屏蔽词）',
    termHit('中国石油', '中国石油集团昆仑资本增资', '中国石油集团昆仑资本增资'), true)
  check('A13 linkVerdict：Sinopec 派息稿 → 0857.HK reject',
    linkVerdict(dict, '0857.HK', '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21'), 'reject')
  check('A14 linkVerdict：Sinopec 派息稿 → 0386.HK evidence（正主不受影响）',
    linkVerdict(dict, '0386.HK', '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21'), 'evidence')
  check('A15 evidenceTickers：Sinopec 派息稿不再带出 0857.HK',
    String(evidenceTickersWith({ title: '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21' }, dict).includes('0857.HK')), 'false')
  // 商品词条不参与的正面断言：铝（SPOT-AL）⊂ 南山铝业国际 时必须仍命中商品
  check('A16 商品词条不参与：词典无 SPOT-* 时表内不含裸商品词（回归锚）',
    ['铝', '铜', '石油', '稀土'].every((t) => !table.has(t)), true)
  // 直调守卫也必须吃自动表：scripts/audit-stock-sweep-attribution.mjs 的复制版匹配器只调
  // cjkShortAliasGuard（不调 termHit），若守卫只认手写表，审计口径就会与写路径漂移。
  check('A18 直调 cjkShortAliasGuard 同口径（audit 复制版匹配器）：中国石油 × Sinopec 派息稿 → false',
    cjkShortAliasGuard('中国石油', '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21'), false)
  check('A19 直调 cjkShortAliasGuard：中国石油 × 「中国石油发布中期股息方案」→ true',
    cjkShortAliasGuard('中国石油', '中国石油发布中期股息方案'), true)
  // 单实体词典不得清空共享表（layer-signals.entityTermsFor 的 WHERE ticker = ? 场景）
  buildDynamicEntityTerms([{ ref: '0857.HK', ticker: '0857.HK', name: 'PETROCHINA', name_zh: '中国石油', aliases: '[]' }], {})
  check('A17 单实体词典不覆盖共享碰撞表（表仍含 中国石油）', CJK_COLLISION_SHADOWS.has('中国石油'), true)
}

// ══ B) 真实词典（tmp 只读副本）════════════════════════════════════════════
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
const db = new DatabaseSync(TMP_DB, { readOnly: false })
const entityRows = db.prepare('SELECT ref, ticker, name, name_zh, aliases FROM entities').all()
const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
console.log(`\n── B) 真实词典（${how}；entities ${entityRows.length} 行 / dict ${Object.keys(dict).length} ref）──`)
const verdict = (sym, title, summary = '') => linkVerdict(dict, sym, `${title} ${summary}`.trim(), { title })

// B1 现场实证：Sinopec 除净日事件（srv-div-0386.HK-，全文照抄库内 title+summary）
const SINOPEC_DIV = '中国石油化工股份派息：每股 0.1223 HKD，除净日 09-21 中国石油化工股份（0386.HK）2026-09-21 除净，每股派息 0.1223 HKD，支付日 2026-10-14。'
check('B1 中国石油化工股份派息稿 → 0857.HK reject（本次主证）', verdict('0857.HK', SINOPEC_DIV), 'reject')
check('B2 中国石油化工股份派息稿 → 601857.SS reject', verdict('601857.SS', SINOPEC_DIV), 'reject')
check('B3 中国石油化工股份派息稿 → 0386.HK evidence（正主）', verdict('0386.HK', SINOPEC_DIV), 'evidence')
// 注：「中石油」只是 601857.SS 的词条（0857.HK 词表 = PETROCHINA + 中国石油），
// 故「中石油…」稿本来就只命中 601857.SS——这是既有行为，与本次无关（断言锁在正确的票上）。
check('B4 中石油发布2026年半年度A股权益分派实施公告 → 601857.SS evidence（不误伤）',
  verdict('601857.SS', '中石油发布2026年半年度A股权益分派实施公告'), 'evidence')
check('B5 中石油公布2026年中期股息方案 → 601857.SS evidence（不误伤）',
  verdict('601857.SS', '中石油公布2026年中期股息方案'), 'evidence')
// span 级否决的正面证据：正文含 PetroChina 全写「中国石油天然气股份有限公司」（不是 Sinopec 的影子词）
// → 该次出现干净 → 照常命中（若按「词条进表即永不再命中」的粗粒度做法，这条正确链接会被误杀）
check('B5b 中国石油天然气股份有限公司… → 0857.HK evidence（影子词只吞「中国石油化工股份」跨度）',
  verdict('0857.HK', '中石油发布2026年半年度A股权益分派实施公告',
    '9月7日，中国石油天然气股份有限公司在港交所披露2026年半年度A股权益分派实施公告'), 'evidence')
check('B6 中国石油发布董事会会议通知 → 0857.HK evidence（不误伤）',
  verdict('0857.HK', '中国石油发布董事会会议通知'), 'evidence')

// B7 比亚迪 2 票 × 比亚迪电子
check('B7 比亚迪电子更新末期股息安排 → 1211.HK / 002594.SZ 双双 reject',
  [verdict('1211.HK', '比亚迪电子更新2025年度末期股息安排'),
    verdict('002594.SZ', '比亚迪电子更新2025年度末期股息安排')].join(','), 'reject,reject')
check('B8 比亚迪电子… → 0285.HK evidence（正主）',
  verdict('0285.HK', '比亚迪电子更新2025年度末期股息安排'), 'evidence')
// B9 南山铝业 ⊂ 南山铝业国际
const NANSHAN = '南山铝业国际派息：每股 0.16 HKD，除净日 09-03'
check('B9 南山铝业国际派息稿 → 600219.SS reject；→ 2610.HK evidence',
  [verdict('600219.SS', NANSHAN), verdict('2610.HK', NANSHAN)].join(','), 'reject,evidence')
check('B10 南山铝业：德兴…（真南山铝业稿）→ 600219.SS evidence（不误伤）',
  verdict('600219.SS', '南山铝业发布2026年半年度报告'), 'evidence')

// B11 同公司 A/H 碰撞必须**仍然命中**（防过度排除——最容易搞错的方向）
const AH_PAIRS = [
  ['600362.SS', '江西铜业', '江西铜业股份'], ['0358.HK', '江西铜业股份', '江西铜业股份'],
  ['2475.HK', '立讯精密', '立讯精密工业股份有限公司'], ['002475.SZ', '立讯精密工业股份有限公司', '立讯精密工业股份有限公司'],
  ['601869.SS', '长飞光纤', '长飞光纤光缆'], ['6869.HK', '长飞光纤光缆', '长飞光纤光缆'],
  ['688052.SS', '纳芯微', '纳芯微电子'], ['2676.HK', '纳芯微电子', '纳芯微电子'],
  ['688249.SS', '晶合集成', '合肥晶合集成电路股份有限公司'], ['2249.HK', '合肥晶合集成电路股份有限公司', '合肥晶合集成电路股份有限公司'],
  ['601398.SS', '工商银行', '中国工商银行'], ['1398.HK', '中国工商银行', '中国工商银行'],
  ['002487.SZ', '大金重工', '大金重工股份有限公司'], ['1081.HK', '大金重工股份有限公司', '大金重工股份有限公司'],
  ['603906.SS', '龙蟠科技', '江苏龙蟠科技集团股份有限公司'], ['2465.HK', '江苏龙蟠科技集团股份有限公司', '江苏龙蟠科技集团股份有限公司'],
]
for (const [sym, term, longer] of AH_PAIRS) {
  if (!(dict[sym] ?? []).some((t) => t === term)) { check(`B11 A/H ${sym} 词表前置（含「${term}」）`, false, true); continue }
  check(`B11 A/H 碰撞仍命中：${sym} × 「${longer}发布公告」`, verdict(sym, `${longer}发布公告`), 'evidence')
}
// 同实体长短名也必须仍命中（小米 / 小米集团-W）
check('B12 同实体长短名仍命中：1810.HK × 「小米集团-W 发布公告」',
  verdict('1810.HK', '小米集团-W 发布公告'), 'evidence')

console.log('\n── C) 校验锚 detectCompanyActionContext(\'0857.HK\').exDividend ──')
const before = detectCompanyActionContext(db, '0857.HK', { today: TODAY })
check('C1 清理前（存量误链在库）：status=active 且 exDate=2026-09-21（Sinopec 的除净日，实证 bug）',
  `${before.exDividend.status}:${before.exDividend.exDate}`, 'active:2026-09-21')
// 只删「本次改动判为 reject 的 evidence 链」（副本库；主库绝不动）。
// 判据 = 旧口径（清空自动碰撞表）判 evidence、新口径判 reject —— 只有这一差集才是本次误链。
// 读**生产路径装好的**表（buildDynamicEntityTerms 的 install 钩子），不自行重建——
// 这样「关掉自动检测」时本节断言也跟着失败（证伪有效性）。
const autoTable = new Map(CJK_COLLISION_SHADOWS)
const victims = []
for (const l of db.prepare(`SELECT ee.entity_ref AS ref, ee.event_id AS id, e.title, e.summary
                             FROM event_entities ee JOIN events e ON e.id = ee.event_id
                             WHERE ee.origin = 'evidence'`).all()) {
  if (!dict[l.ref]) continue
  const text = `${l.title ?? ''} ${l.summary ?? ''}`
  installCjkCollisionShadows(autoTable)
  if (linkVerdict(dict, l.ref, text, { title: l.title }) !== 'reject') continue
  installCjkCollisionShadows(new Map())
  const old = linkVerdict(dict, l.ref, text, { title: l.title })
  installCjkCollisionShadows(autoTable)
  if (old === 'evidence') victims.push(l)
}
console.log(`   副本库待清理误链：${victims.length} 条（origin='evidence'，旧 evidence → 新 reject）`)
const del = db.prepare(`DELETE FROM event_entities WHERE entity_ref = ? AND event_id = ? AND origin = 'evidence'`)
let removed = 0
for (const v of victims) removed += del.run(v.ref, v.id).changes
console.log(`   副本库已删 ${removed} 行`)
const after = detectCompanyActionContext(db, '0857.HK', { today: TODAY })
check('C2 清理后：status=uncovered（除净日历无行 + 有分红线索 → 诚实降级）',
  after.exDividend.status, 'uncovered')
check('C3 清理后：exDate 归 null（不再把 Sinopec 的 09-21 冒充 PetroChina 的）',
  after.exDividend.exDate, null)
check('C4 清理后：线索仍在（中石油权益分派实施公告）', after.exDividend.clueCount >= 1, true)
check('C5 清理后：ex-dividend kind 消失（不再有除净相位）', after.kinds.some((k) => k.kind === 'ex-dividend'), false)

// ══ 收尾 ═══════════════════════════════════════════════════════════════════
db.close()
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) console.log('失败：' + failed.map((f) => f.name).join(' | '))
for (const suffix of ['', '-wal', '-shm']) {
  try { rmSync(TMP_DB + suffix, { force: true }) } catch { /* 清理失败不影响结论 */ }
}
process.exit(failed.length ? 1 : 0)
