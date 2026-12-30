// ci-exempt: 需 DB：snapshotDb() 必须能打开 server/blueline.sqlite（VACUUM INTO 出 /tmp 只读副本）；T7 实库只读段与全品种断言都依赖真实行 ⇒ CI 无该库必假红
// 商品 spec 元数据 + 价格变因对齐单测（A 单②）
//
// 覆盖：
//   T1 spec 全覆盖：每个 COMMODITIES 条目有 spec 且 basis/unit 非空、字段集收敛、类型合法
//   T2 商品族标签 ⊆ TAXONOMY（防 taxonomy 漂移后标签判定静默失效）
//   T3 日期边界（合成库）：±2 天命中、±3 天不命中、上限 3 条、不改入参
//   T4 空态：零匹配不附字段且返回入参引用（调用方可用 === 判零变化）
//   T5 排序：证据强度（title>tag）→ 日期差升序 → major 优先 → 日期/id 兜底
//   T6 负向词：成簇噪音（如 SPOT-AU 的「奥运金牌」）即便带商品族标签也排除
//   T7 真实库只读：/tmp 副本库跑全品种，抽真实有事件的样本，断言命中≥1、±2 边界、上限
//   T8 buildSpotDailyDoc（端点同一函数）：spec 落位、context=0 关候选、aux 第二序列、无数据返 null
//   T9 端点接线静态检查：/api/spot 与 /api/spot/daily 路由和读模型使用上述函数/字段
// 副本库只读断言：任何写操作必须失败（证明本测试零写库）
//
// 零网络：只用 node:sqlite 副本库 + 内存合成库。用法：
//   node scripts/test-commodity-context.mjs [--db server/blueline.sqlite]
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMMODITIES, commodityEntryFor } from '../server/modules/collect/commodity-registry.mjs'
import { TAXONOMY } from '../server/modules/process/taxonomy.mjs'
import { COMMODITY_CONTEXT_FAMILY_TAGS, attachSpotContextCandidates, buildSpotDailyDoc, AUX_SPOT_SERIES } from '../server/modules/collect/quotes.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const argDb = process.argv.find((a) => a.startsWith('--db='))?.slice(5)
const SOURCE_DB = resolve(ROOT, argDb ?? 'server/blueline.sqlite')

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n    ${e.message}`)
  }
}
const ymd = (d) => new Date(d).toISOString().slice(0, 10)
const shift = (day, n) => ymd(+new Date(`${day}T00:00:00Z`) + n * 86_400_000)

// ── 合成最小库（只建 attachSpotContextCandidates 触达的两张表）──────────────────
function memDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE events (id TEXT PRIMARY KEY, date TEXT, title TEXT, major INTEGER);
    CREATE TABLE event_subject_tags (event_id TEXT, tag TEXT);
  `)
  return db
}
function seed(db, rows) {
  const ev = db.prepare('INSERT INTO events (id, date, title, major) VALUES (?, ?, ?, ?)')
  const tg = db.prepare('INSERT INTO event_subject_tags (event_id, tag) VALUES (?, ?)')
  for (const r of rows) {
    ev.run(r.id, r.date, r.title, r.major ?? 0)
    for (const t of r.tags ?? []) tg.run(r.id, t)
  }
}

// ── 真实库快照（VACUUM INTO，只读源连接 → /tmp 副本；不碰生产文件）──────────────
function snapshotDb() {
  assert.ok(existsSync(SOURCE_DB), `源库不存在：${SOURCE_DB}`)
  const dir = mkdtempSync(join(tmpdir(), 'blueline-commodity-context-'))
  const target = join(dir, 'snapshot.sqlite')
  const src = new DatabaseSync(SOURCE_DB, { readOnly: true })
  try {
    src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  } finally {
    src.close()
  }
  assert.ok(statSync(target).size > 0, '副本库为空')
  return { db: new DatabaseSync(target, { readOnly: true }), dir, target }
}

console.log(`商品 spec + 变因对齐单测（源库只读快照：${SOURCE_DB}）`)
const { db, dir, target } = snapshotDb()
try {
  // ── T1 spec 全覆盖 ─────────────────────────────────────────────────────────
  await check('T1 每个 SPOT-* 条目有 spec 且 basis+unit 非空', () => {
    assert.ok(COMMODITIES.length >= 29, `注册表条目数异常：${COMMODITIES.length}`)
    const allowed = new Set(['unit', 'grade', 'basis', 'currency', 'note'])
    for (const c of COMMODITIES) {
      const s = c.spec
      assert.ok(s && typeof s === 'object', `${c.ref} 缺 spec`)
      for (const k of Object.keys(s)) assert.ok(allowed.has(k), `${c.ref} spec 含未知字段 ${k}`)
      assert.ok(typeof s.unit === 'string' && s.unit.length > 0, `${c.ref} spec.unit 为空`)
      assert.ok(typeof s.basis === 'string' && s.basis.length > 0, `${c.ref} spec.basis 为空`)
      assert.ok(s.grade === null || (typeof s.grade === 'string' && s.grade.length > 0), `${c.ref} spec.grade 非法`)
      assert.ok(s.note === null || typeof s.note === 'string', `${c.ref} spec.note 非法`)
      assert.ok(s.currency === null || ['CNY', 'USD'].includes(s.currency), `${c.ref} spec.currency 非法：${s.currency}`)
      for (const k of ['grade', 'note', 'currency']) {
        assert.ok(Object.prototype.hasOwnProperty.call(s, k), `${c.ref} spec 缺 ${k}（应显式 null 而非省略）`)
      }
    }
    assert.equal(commodityEntryFor('spot-thermal')?.spec?.unit, '元/吨', 'ref 大小写归一查询失败')
  })

  await check('T2 商品族标签全部在 TAXONOMY 内（防漂移）', () => {
    for (const t of COMMODITY_CONTEXT_FAMILY_TAGS) assert.ok(TAXONOMY.includes(t), `未知标签 ${t}`)
    assert.ok(COMMODITY_CONTEXT_FAMILY_TAGS.size >= 4, '商品族标签数异常')
  })

  // ── T3 日期边界 + 上限 + 不改入参 ──────────────────────────────────────────
  await check('T3 ±2 天边界 / 上限 3 / 不改入参', () => {
    const dbm = memDb()
    const D = '2026-09-10'
    seed(dbm, [-3, -2, -1, 0, 1, 2, 3].map((n) => ({
      id: `e${n}`, date: shift(D, n), title: `锑价异动 ${n}`, tags: ['markets.resources'],
    })))
    const bars = [{ date: D, price: 100 }, { date: shift(D, 1), price: 101 }]
    const snapshot = JSON.stringify(bars)
    const out = attachSpotContextCandidates(dbm, 'SPOT-SB', bars)
    assert.notEqual(out, bars, '有命中时应返回新数组')
    assert.equal(JSON.stringify(bars), snapshot, '入参被修改')
    const first = out.find((b) => b.date === D)
    assert.ok(Array.isArray(first.contextCandidates), '有命中未附 contextCandidates')
    assert.equal(first.contextCandidates.length, 3, '上限应为 3')
    const dates = first.contextCandidates.map((c) => c.date).sort()
    assert.deepEqual(dates, [shift(D, -1), D, shift(D, 1)].sort(), `±2 边界/近邻排序不对：${dates}`)
    for (const c of first.contextCandidates) {
      const dd = Math.abs((+new Date(`${c.date}T00:00:00Z`) - +new Date(`${D}T00:00:00Z`)) / 86_400_000)
      assert.ok(dd <= 2, `候选超出 ±2 天：${c.date}`)
      assert.ok(['title', 'tag'].includes(c.via), `via 非法：${c.via}`)
      assert.equal(typeof c.major, 'boolean', 'major 应为布尔')
      assert.ok(typeof c.title === 'string' && c.title.length > 0, 'title 为空')
    }
  })

  await check('T4 零匹配不附字段且返回入参引用', () => {
    const dbm = memDb()
    seed(dbm, [{ id: 'x1', date: '2026-09-10', title: '完全无关的体育新闻', tags: ['sports'] }])
    const bars = [{ date: '2026-09-10', price: 1 }]
    assert.equal(attachSpotContextCandidates(dbm, 'SPOT-SB', bars), bars, '零匹配应原样返回引用')
    assert.equal(Object.prototype.hasOwnProperty.call(bars[0], 'contextCandidates'), false, '零匹配不应附字段')
    // 无 bars / 无 db / 空库也不炸
    assert.equal(attachSpotContextCandidates(dbm, 'SPOT-SB', []).length, 0)
    assert.equal(attachSpotContextCandidates(null, 'SPOT-SB', bars), bars)
    const empty = new DatabaseSync(':memory:')
    assert.equal(attachSpotContextCandidates(empty, 'SPOT-SB', bars), bars, '库结构异常应静默回退')
  })

  await check('T5 排序：证据强度 → 日期差 → major → 日期/id', () => {
    const dbm = memDb()
    const D = '2026-09-10'
    seed(dbm, [
      { id: 'tag0', date: D, title: '某金属价格综述', tags: ['markets.resources'] },       // tag, 同一天
      { id: 'kw2', date: shift(D, -2), title: '锑出口管制落地', tags: ['trade'] },          // title, 差 2
      { id: 'kw0b', date: D, title: '锑价创新高', major: 0, tags: ['markets.resources'] },  // title, 同天, 非 major
      { id: 'kw0a', date: D, title: '锑矿停产', major: 1, tags: ['markets.resources'] },    // title, 同天, major
    ])
    const [bar] = attachSpotContextCandidates(dbm, 'SPOT-SB', [{ date: D, price: 1 }]).filter((b) => b.contextCandidates)
    assert.deepEqual(bar.contextCandidates.map((c) => c.id), ['kw0a', 'kw0b', 'kw2'],
      `排序不符（应 title 优先 + 同层 major 优先 + 日期差升序）：${bar.contextCandidates.map((c) => c.id)}`)
  })

  await check('T6 负向词排除成簇噪音（即便带商品族标签）', () => {
    const dbm = memDb()
    seed(dbm, [
      { id: 'noise', date: '2026-09-10', title: '奥运金牌榜：Gold 再夺一金', tags: ['markets.resources'] },
      { id: 'real', date: '2026-09-10', title: '金价突破 3500 美元', tags: ['markets.resources'] },
    ])
    const [bar] = attachSpotContextCandidates(dbm, 'SPOT-AU', [{ date: '2026-09-10', price: 1 }]).filter((b) => b.contextCandidates)
    assert.deepEqual(bar.contextCandidates.map((c) => c.id), ['real'], '负向词未生效')
  })

  // ── T7 真实库只读 ─────────────────────────────────────────────────────────
  const spotRefs = COMMODITIES
    .map((c) => c.ref)
    .filter((ref) => db.prepare(`SELECT 1 FROM commodity_market WHERE symbol = ? AND kind = 'spot-daily'`).get(ref))
  const stats = []
  for (const ref of spotRefs) {
    const doc = JSON.parse(db.prepare(`SELECT payload FROM commodity_market WHERE symbol = ? AND kind = 'spot-daily'`).get(ref).payload)
    const bars = doc.bars ?? []
    const out = attachSpotContextCandidates(db, ref, bars)
    const withCand = out.filter((b) => b.contextCandidates).length
    const withTitle = out.filter((b) => (b.contextCandidates ?? []).some((c) => c.via === 'title')).length
    stats.push({ ref, bars: bars.length, withCand, withTitle })
  }
  // 样本选择（任务书口径）：优先点名品种（SPOT-SB/SPOT-POTASH；后者无 spot-daily 序列，
  // 自动跳过），都无命中时回退「title 命中最多的品种」——样本始终打印在下方汇总里。
  const PREFERRED_SAMPLE_REFS = ['SPOT-SB', 'SPOT-POTASH']
  const sample = stats.find((s) => PREFERRED_SAMPLE_REFS.includes(s.ref) && s.withTitle >= 1)
    ?? [...stats].sort((a, b) => b.withTitle - a.withTitle || b.withCand - a.withCand)[0]

  await check(`T7 真实库（${spotRefs.length} 个有 spot-daily 的品种）命中≥1 且边界/上限正确`, () => {
    assert.ok(sample, '无任何 spot-daily 品种')
    assert.ok(sample.withCand >= 1, `样本 ${sample.ref} 命中 0（±2 天内无相关事件）`)
    console.log(`      样本（点名优先，缺则 title 命中最多）：${sample.ref} — bars=${sample.bars} 有候选=${sample.withCand} title 候选 bar=${sample.withTitle}`)
    for (const ref of spotRefs) {
      const doc = JSON.parse(db.prepare(`SELECT payload FROM commodity_market WHERE symbol = ? AND kind = 'spot-daily'`).get(ref).payload)
      const out = attachSpotContextCandidates(db, ref, doc.bars ?? [])
      for (const bar of out) {
        if (!bar.contextCandidates) continue
        assert.ok(bar.contextCandidates.length <= 3, `${ref} ${bar.date} 超上限`)
        for (const c of bar.contextCandidates) {
          const dd = Math.abs((+new Date(`${c.date}T00:00:00Z`) - +new Date(`${bar.date}T00:00:00Z`)) / 86_400_000)
          assert.ok(dd <= 2, `${ref} ${bar.date} 候选超 ±2 天：${c.date}`)
          assert.ok(['title', 'tag'].includes(c.via), `${ref} via 非法`)
        }
      }
    }
    const sampleDoc = JSON.parse(db.prepare(`SELECT payload FROM commodity_market WHERE symbol = ? AND kind = 'spot-daily'`).get(sample.ref).payload)
    const sampleBars = attachSpotContextCandidates(db, sample.ref, sampleDoc.bars ?? [])
    // 优先展示「最近一根带 title 证据的 bar」（强证据样本更可读），否则退最近一根有候选的
    const withCandBars = sampleBars.filter((b) => b.contextCandidates)
    const top = withCandBars.filter((b) => b.contextCandidates.some((c) => c.via === 'title')).at(-1) ?? withCandBars.at(-1)
    console.log(`      最近一根${top.contextCandidates.some((c) => c.via === 'title') ? '带 title 证据' : '仅 tag 证据'}的 bar ${top.date}：`)
    for (const c of top.contextCandidates) console.log(`        [${c.via}] ${c.date} ${c.title.slice(0, 60)}`)
    console.log(`      全品种汇总：${stats.map((s) => `${s.ref}:${s.withCand}/${s.bars}(title ${s.withTitle})`).join(' ')}`)
  })

  // ── T8 buildSpotDailyDoc（端点同一函数）────────────────────────────────────
  await check('T8 buildSpotDailyDoc：spec 落位 / context=0 关候选 / aux / 无数据返 null', () => {
    const on = buildSpotDailyDoc(db, sample.ref)
    assert.ok(on, '样本 doc 为空')
    assert.ok(on.spec && typeof on.spec.basis === 'string', 'spec 未落位')
    assert.equal(on.bars.length, sample.bars, 'bars 数量应与库内一致')
    assert.ok(on.bars.some((b) => b.contextCandidates), '默认应附变因候选')
    const off = buildSpotDailyDoc(db, sample.ref, { withContext: false })
    assert.ok(off.spec, 'context=0 时 spec 仍应存在')
    assert.ok(off.bars.every((b) => !b.contextCandidates), 'context=0 不应附候选')
    // aux 第二序列（OIL/AU/AG/PD 之一必有数据）
    const auxRef = Object.keys(AUX_SPOT_SERIES).find((r) => db.prepare(`SELECT 1 FROM commodity_market WHERE symbol = ?`).get(r))
    const auxDoc = buildSpotDailyDoc(db, auxRef)
    assert.ok(auxDoc?.aux && Array.isArray(auxDoc.aux.bars), `${auxRef} aux 未并出`)
    assert.equal(auxDoc.aux.name, AUX_SPOT_SERIES[auxRef][1], 'aux 展示名不符')
    console.log(`      aux 抽查：${auxRef} → ${auxDoc.aux.name}（${auxDoc.aux.bars.length} bars，附候选 ${auxDoc.aux.bars.filter((b) => b.contextCandidates).length}）`)
    // 无 spot-daily 也无 aux 的品种（如 SPOT-POTASH 只有月频）应返 null
    const noDaily = COMMODITIES.map((c) => c.ref).find((ref) => (
      !db.prepare(`SELECT 1 FROM commodity_market WHERE symbol = ? AND kind = 'spot-daily'`).get(ref)
      && !AUX_SPOT_SERIES[ref]
    ))
    if (noDaily) assert.equal(buildSpotDailyDoc(db, noDaily), null, `${noDaily} 应返 null`)
  })

  await check('T9 端点与商品读模型接线检查', () => {
    const routes = readFileSync(join(ROOT, 'server/index.mjs'), 'utf8')
    assert.match(routes, /await spotPrices\(marketDb\(\)\)/)
    assert.match(routes, /await spotDaily\(marketDb\(\), url.searchParams\)/)
    const src = readFileSync(join(ROOT, 'server/modules/present/commodity-prices.mjs'), 'utf8')
    assert.match(src, /buildSpotDailyDoc\(db, ref, \{ withContext \}\)/, '/api/spot/daily 未走 buildSpotDailyDoc')
    assert.match(src, /searchParams\.get\('context'\) !== '0'/, '缺少 ?context=0 开关')
    assert.match(src, /commodityRefForCcmnItem\(it\)/, '/api/spot 未做 ccmn label→ref 映射')
    assert.match(src, /commodityEntryFor\(ref\)\?\.spec/, '/api/spot 未附 spec')
  })

  await check('T10 副本库只读（任何写操作必须失败）', () => {
    assert.throws(() => db.exec('CREATE TABLE __probe (a)'), /readonly|read-only/i)
  })
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

// ── node --check（源文件语法自检）────────────────────────────────
await check('T11 node --check 语法自检', () => {
  for (const f of ['server/modules/collect/quotes.mjs', 'server/modules/present/commodity-prices.mjs', 'server/index.mjs', 'server/modules/collect/commodity-registry.mjs']) {
    execFileSync(process.execPath, ['--check', join(ROOT, f)], { stdio: 'pipe' })
  }
})

console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
