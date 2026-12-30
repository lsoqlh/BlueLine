// 同链邻距分层 L2 信号单测（layer-signals.mjs adjacencyEvidence / l2Signal 集成）
// 纯函数部分直接构造 payload 验证 haversine/置信分层；邻距引擎用内存 SQLite 最小表构造
// 验证配对规则（跨公司/同链/距离档/坐标置信档/无 URL 跳过）。node:sqlite 零依赖。
// 增补：L3 行业粒度解析/同业口径/产业级证据白名单/层间去重
// L5 宏观故事判定边界、mainTension |score| 选层与弱层诚实空态——内存库构造 + 实库抽样。
// 用法：node scripts/test-layer-signals.mjs
// 实库抽样：LAYER_SIGNALS_TEST_DB=/tmp/blueline-p02.sqlite node scripts/test-layer-signals.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import {
  adjacencyEvidence, coordConfidenceOf, haversineKm, computeLayerSignals,
  classifyL3Evidence, l5StoryIdsFor, resolveL3Industry, l3Peers, buildMainTension, scoreL1,
  INDUSTRY_BUCKET_FINE_MAP, extractPipelineTerms, pipelineHit,
  guardL1Direction, polarityOfTexts,
} from '../server/modules/process/layer-signals.mjs'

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

// ── 最小 schema（computeLayerSignals 需触达的全部表——AX 市场无 L4/L5 网络面）───────
function memDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE project_assets (
      project_id TEXT PRIMARY KEY, company_ref TEXT, asset_name TEXT, commodity_ref TEXT,
      location TEXT, lat REAL, lon REAL, evidence_url TEXT);
    CREATE TABLE project_asset_params (
      project_id TEXT, field TEXT, value REAL, evidence_url TEXT, evidence_date TEXT,
      extraction_source TEXT, field_confidence TEXT);
    CREATE TABLE entities (
      ticker TEXT, type TEXT, name TEXT, name_zh TEXT, aliases TEXT, metadata TEXT, tracked INTEGER);
    CREATE TABLE entity_relations (
      from_ref TEXT, to_ref TEXT, kind TEXT, commodity_ref TEXT, note TEXT,
      evidence_url TEXT, confidence TEXT, created_at TEXT);
    CREATE TABLE events (id TEXT, date TEXT, title TEXT, summary TEXT, enriched INTEGER);
    CREATE TABLE event_entities (event_id TEXT, entity_ref TEXT);
    CREATE TABLE company_factors (ticker TEXT, payload TEXT, fetched_at INTEGER);
    CREATE TABLE management_statements (
      id TEXT, ticker TEXT, date TEXT, source_type TEXT, source_title TEXT,
      quote TEXT, summary TEXT, actions TEXT, url TEXT, updated_at TEXT);
    CREATE TABLE commodity_market (symbol TEXT, kind TEXT, payload TEXT, fetched_at INTEGER);
    CREATE TABLE story_events (story_id TEXT, event_id TEXT);
    -- P0-2 新增读取面：L3 细分行业解析（Yahoo 细分行业）与证据白名单（商品族标签）
    CREATE TABLE company_fundamentals (ticker TEXT PRIMARY KEY, payload TEXT, fetched_at INTEGER);
    CREATE TABLE event_subject_tags (event_id TEXT, tag TEXT);
  `)
  return db
}

// 资产构造 helper：写 project_assets 主行 + project_asset_params 两轴（field=asset_lat/lon）。
// url 语义：省略/未传 → 自动生成示例 URL（params 纪律：无 URL 不落库）；显式 null → NULL
//（模拟「无 URL 跳过」防守路径——参数行存在但引用缺失）。
let seq = 0
function addAsset(db, { company, asset, ref, location, lat, lon, method = 'announcement-gps', conf = 'high', url, date = '2026-08-01', withParams = true }) {
  const pid = `${company}:${asset}-${++seq}`
  const evUrl = url === undefined ? `https://example.com/${pid}` : url
  db.prepare(`INSERT INTO project_assets (project_id, company_ref, asset_name, commodity_ref, location, lat, lon, evidence_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(pid, company, asset, ref, location, lat, lon, evUrl)
  if (withParams) {
    for (const field of ['asset_lat', 'asset_lon']) {
      db.prepare(`INSERT INTO project_asset_params
        (project_id, field, value, evidence_url, evidence_date, extraction_source, field_confidence)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(pid, field, field === 'asset_lat' ? lat : lon, evUrl, date, method, conf)
    }
  }
  return pid
}

console.log('── ① 纯函数：haversine / 置信映射 ──')
check('WAIO mining-area-c↔south-flank ≈ 7.7km（公告 DMS 实测锚点）', () => {
  const d = haversineKm(-22.925, 118.98194444, -22.99305555, 118.99583333)
  assert.ok(d > 7.0 && d < 8.5, `got ${d}`)
})
check('RIO pilbara↔BHP mining-area-c ≈ 124.3km（跨公司同链首例）', () => {
  const d = haversineKm(-22.69388889, 117.795, -22.925, 118.98194444)
  assert.ok(d > 120 && d < 128, `got ${d}`)
})
check('1° 纬度 ≈ 111.2km', () => assert.ok(Math.abs(haversineKm(0, 0, 1, 0) - 111.19) < 0.3))
check('置信映射：announcement-gps→high / wikipedia-fallback→medium / 不明→null', () => {
  assert.equal(coordConfidenceOf('announcement-gps', null), 'high')
  assert.equal(coordConfidenceOf('wikipedia-fallback', null), 'medium')
  assert.equal(coordConfidenceOf('none', null), null)
  assert.equal(coordConfidenceOf('grid-converted', null), 'high')
  assert.equal(coordConfidenceOf('x', 'medium'), 'medium')
})

console.log('── ② 邻距引擎（内存库：跨公司/同链/档位/置信/URL 纪律）──')
// 布局：A（两矿 B 侧、智利、high 双轴）+ B（high 双轴）+ C（wikipedia medium）+ D（异链）
//       + E（同链但 params 无 URL——纪律跳过）+ F（同链 params low——跳过）
const db = memDb()
// A 公司两矿（同公司对：A1-A2 111km——应被剔除）
const a1 = addAsset(db, { company: 'A.AX', asset: 'mine-a1', ref: 'SPOT-CU', location: 'Chile', lat: -24.0, lon: -69.0 })
const a2 = addAsset(db, { company: 'A.AX', asset: 'mine-a2', ref: 'SPOT-CU', location: 'Chile', lat: -23.0, lon: -69.0 })
// B 公司：B1 距 A1 ~12.6km（<50，high-high → adjacency）；B2 距 A1 ~101.6km（high-high → proximity）
addAsset(db, { company: 'B.BX', asset: 'mine-b1', ref: 'SPOT-CU', location: 'Chile', lat: -24.11, lon: -69.03 })
addAsset(db, { company: 'B.BX', asset: 'mine-b2', ref: 'SPOT-CU', location: 'Chile', lat: -24.9, lon: -69.1 })
// C 公司：C1 距 A1 ~9km 但 wikipedia-fallback(medium) → 只入近邻层（核心规则）
addAsset(db, { company: 'C.CX', asset: 'mine-c1', ref: 'SPOT-CU', location: 'Chile', lat: -24.02, lon: -69.1, method: 'wikipedia-fallback', conf: 'medium', date: '2026-08-10' })
// D 公司：异链（SPOT-LI）→ 不产生
addAsset(db, { company: 'D.DX', asset: 'mine-d1', ref: 'SPOT-LI', location: 'Chile', lat: -24.0, lon: -69.0 })
// E 公司：同链高置信坐标但 params 无 URL（证据链不完整）→ 跳过
addAsset(db, { company: 'E.EX', asset: 'mine-e1', ref: 'SPOT-CU', location: 'Chile', lat: -24.005, lon: -69.001, url: null })
// F 公司：同链但坐标置信 low → 跳过
addAsset(db, { company: 'F.FX', asset: 'mine-f1', ref: 'SPOT-CU', location: 'Chile', lat: -24.01, lon: -69.01, method: 'announcement-llm', conf: 'low' })

let adjA = adjacencyEvidence(db, 'A.AX')
check('A.AX：跨公司同链 ≤150km 共 5 对（≥medium）', () => assert.equal(adjA.entries.length, 5))
check('A.AX entries[0] = adjacency 档（A1↔B1，<50km，high 坐标）', () => {
  const e = adjA.entries[0]
  assert.equal(e.tier, 'adjacency')
  assert.ok(e.distKm < 50, `got ${e.distKm}`)
  assert.equal(e.targetAsset, 'mine-a1')
  assert.equal(e.peerCompany, 'B.BX')
  assert.equal(e.conf, 'high')
})
check('medium 坐标只入近邻层（C1 距 A1 ~9km 仍 proximity）', () => {
  const e = adjA.entries.find((x) => x.peerAsset === 'mine-c1')
  assert.ok(e, 'C1 应在近邻层')
  assert.equal(e.tier, 'proximity')
  assert.equal(e.conf, 'medium')
})
check('同公司对剔除（A1↔A2 无条目）', () => {
  assert.ok(!adjA.entries.some((e) => e.peerCompany === 'A.AX'), '同公司对不得成证据')
})
check('异链（D 公司 SPOT-LI）不产生', () => assert.ok(!adjA.entries.some((e) => e.peerCompany === 'D.DX')))
check('无 URL 跳过（E 公司）', () => assert.ok(!adjA.entries.some((e) => e.peerCompany === 'E.EX')))
check('low 置信跳过（F 公司）', () => assert.ok(!adjA.entries.some((e) => e.peerCompany === 'F.FX')))
check('每条证据带 url + 非空 date（前端依据行依赖）', () => {
  for (const e of adjA.entries) {
    assert.ok(/^https?:/.test(String(e.url)), `${e.peerAsset} url 缺失`)
    assert.match(String(e.date), /^\d{4}-\d{2}-\d{2}$/, `${e.peerAsset} date 非法`)
  }
})
check('成矿带 presence：A 侧 7 对（含自有 1 对=跨公司 6 对；low 坐标不参与）', () => {
  const belt = adjA.entries[0].belt
  assert.ok(belt, 'entries 应携带 belt（presence 存在）')
  assert.equal(belt.country, '智利')
  assert.equal(belt.totalPairs, 7)
  assert.equal(belt.crossPairs, 6)
})
check('对称侧：B.BX 同样得到 adjacency（镜像对）', () => {
  const adjB = adjacencyEvidence(db, 'B.BX')
  assert.equal(adjB.entries.length, 5)
  assert.equal(adjB.entries[0].tier, 'adjacency')
  assert.equal(adjB.entries[0].peerCompany, 'A.AX')
})
// 无邻距公司（异链 D.DX）→ 空
check('无同链对（D.DX 仅 SPOT-LI）→ 空', () => assert.equal(adjacencyEvidence(db, 'D.DX').entries.length, 0))

console.log('── ③ L2 集成（仅邻距无边的公司：方向 unknown，邻据/强度按档）──')
check('A.AX 集成：L2 方向 unknown + 强度 strong（adjacency 档）+ channel 邻距句', async () => {
  const { signals } = await computeLayerSignals(db, 'A.AX', { today: '2026-09-07' })
  const l2 = signals.find((s) => s.layer === 'L2')
  assert.ok(l2, 'L2 存在（邻距进层）')
  assert.equal(l2.strength, 'strong')
  assert.equal(l2.direction, 'unknown')
  assert.equal(l2.evidence.length, 1)
  assert.match(String(l2.evidence[0].ref), /^adj-/)
  assert.match(String(l2.evidence[0].title), /空间邻接·邻接/)
  assert.match(String(l2.channel), /同链空间邻接/)
  assert.match(String(l2.channel), /成矿带背景/)
})
check('无邻距无边的公司 → L2 诚实空态（SVL 同款路径）', async () => {
  const { signals } = await computeLayerSignals(db, 'D.DX', { today: '2026-09-07' })
  const l2 = signals.find((s) => s.layer === 'L2')
  assert.equal(l2.strength, 'none')
  assert.equal(l2.channel, null)
  assert.equal(l2.evidence.length, 0)
})

console.log('── ③b L2/L1 产出品归因（P1 裁决 2026-09-10：output 边归 L1，L2 只留外部关联方）──')
{
  const dbP1 = memDb()
  const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
  // 6 根单调 bar（近 10 天内 → commodityMove 的 30 天窗口内命中）
  const bars = (from, step) => JSON.stringify({ bars: Array.from({ length: 6 }, (_, i) => ({ date: dayAgo(10 - i * 2), price: from + i * step })) })
  const addCompany = (ticker, nameZh, cashStatus = 'fcf-positive') => {
    dbP1.prepare(`INSERT INTO entities (ticker, type, name, name_zh, aliases, metadata, tracked) VALUES (?, 'company', ?, ?, '[]', '{}', 1)`).run(ticker, nameZh, nameZh)
    dbP1.prepare(`INSERT INTO company_factors (ticker, payload, fetched_at) VALUES (?, ?, ?)`)
      .run(ticker, JSON.stringify({ general: { cashRunway: { status: cashStatus } }, builtAt: new Date().toISOString() }), Date.now())
  }
  const addEdge = (from, to, kind, note, conf = 'high') => dbP1.prepare(
    `INSERT INTO entity_relations (from_ref, to_ref, kind, commodity_ref, note, evidence_url, confidence, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, '2026-09-01')`,
  ).run(from, to, kind, note, `https://example.com/${from}`, conf)
  const addSpot = (ref, from, step) => dbP1.prepare(
    `INSERT INTO commodity_market (symbol, kind, payload, fetched_at) VALUES (?, 'spot-daily', ?, ?)`,
  ).run(ref, bars(from, step), Date.now())

  // 形态 1：五矿铜——单资产铜矿（output SPOT-CU + 铜价上涨 + 一条财务要素）
  addCompany('M.MX', '五矿资源')
  addEdge('SPOT-CU', 'M.MX', 'output', 'Las Bambas 铜矿（秘鲁）')
  addSpot('SPOT-CU', 9000, 100)
  // 形态 2：外部供应商——炼钢厂买铁矿石（input SPOT-IO），铁矿石上涨
  addCompany('S.SX', '示例钢铁')
  addEdge('SPOT-IO', 'S.SX', 'input', '铁矿石为炼钢原料（外购）')
  addSpot('SPOT-IO', 95, 1)
  // 形态 3：既有边界——锂生产商（output SPOT-LI）+ 外购铁矿（input SPOT-IO）+ 公司边 partner
  addCompany('P.PX', '示例锂业')
  addEdge('SPOT-LI', 'P.PX', 'output', '锂精矿为核心产品')
  addEdge('SPOT-IO', 'P.PX', 'input', '外购铁矿石用于冶炼辅料', 'medium') // medium → indirect（tier 规则不变断言）
  addCompany('B.BX', '示例合作方')
  addEdge('B.BX', 'P.PX', 'partner', '与 B 公司签署合作协议', 'medium')
  // 公司边依据行需要一条 B.BX 近期事件（date 来源；无事件 → 依据行无 date 被跳过）
  dbP1.prepare(`INSERT INTO events (id, date, title, summary, enriched) VALUES ('ev-b1', ?, '示例合作方与 P 公司签署合作协议', '', 1)`).run(dayAgo(2))
  dbP1.prepare(`INSERT INTO event_entities (event_id, entity_ref) VALUES ('ev-b1', 'B.BX')`).run()
  addSpot('SPOT-LI', 800, 20)

  check('③b-1 五矿铜形态：铜价驱动进 L1 依据（quote-SPOT-CU），不进 L2', async () => {
    const { signals } = await computeLayerSignals(dbP1, 'M.MX', { today: dayAgo(0) })
    const l1 = signals.find((s) => s.layer === 'L1')
    const l2 = signals.find((s) => s.layer === 'L2')
    assert.ok(l1.evidence.some((e) => e.ref === 'quote-SPOT-CU' && /自产商品·铜/.test(e.title) && /上涨/.test(e.title)),
      `L1 evidence=${JSON.stringify(l1.evidence)}`)
    assert.match(String(l1.channel), /商品驱动（产出品）/)
    assert.ok(!(l2.evidence ?? []).some((e) => /SPOT-CU/.test(String(e.ref))), `L2 不得含 output 边：${JSON.stringify(l2.evidence)}`)
    assert.equal(l2.strength, 'none', '无外部边无邻距 → L2 诚实空态')
  })
  check('③b-2 强度纪律：商品驱动不改 L1 direction/strength（仅依据/channel）', async () => {
    const { signals } = await computeLayerSignals(dbP1, 'M.MX', { today: dayAgo(0) })
    const l1 = signals.find((s) => s.layer === 'L1')
    assert.equal(l1.direction, 'positive', '方向仍只由要素/表态/活跃度计分决定')
    assert.equal(l1.strength, 'weak')
  })
  check('③b-3 外部供应商形态（input 边）：L2 保留 er-*-input，L1 无商品驱动', async () => {
    const { signals } = await computeLayerSignals(dbP1, 'S.SX', { today: dayAgo(0) })
    const l1 = signals.find((s) => s.layer === 'L1')
    const l2 = signals.find((s) => s.layer === 'L2')
    assert.ok(l2.evidence.some((e) => e.ref === 'er-SPOT-IO-input'), `L2 evidence=${JSON.stringify(l2.evidence)}`)
    assert.ok(!(l1.evidence ?? []).some((e) => String(e.ref).startsWith('quote-')), `L1 不得有商品驱动：${JSON.stringify(l1.evidence)}`)
    assert.ok(!/商品驱动/.test(String(l1.channel ?? '')), `L1 channel=${l1.channel}`)
  })
  check('③b-4 既有边界不破：output→L1 / input 与公司边→L2 / tier 规则不变', async () => {
    const { signals } = await computeLayerSignals(dbP1, 'P.PX', { today: dayAgo(0) })
    const l1 = signals.find((s) => s.layer === 'L1')
    const l2 = signals.find((s) => s.layer === 'L2')
    assert.ok(l1.evidence.some((e) => e.ref === 'quote-SPOT-LI' && /自产商品·锂/.test(e.title)), `L1=${JSON.stringify(l1.evidence)}`)
    assert.ok(l2.evidence.some((e) => e.ref === 'er-SPOT-IO-input'), `L2=${JSON.stringify(l2.evidence)}`)
    assert.ok(l2.evidence.some((e) => e.ref === 'er-B.BX-partner'), `L2=${JSON.stringify(l2.evidence)}`)
    assert.ok(!l2.evidence.some((e) => e.ref === 'er-SPOT-LI-output'), 'output 边不得回 L2')
    assert.equal(l2.strength, 'weak', '公司边 medium → indirect → weak（tier 规则不变）')
    assert.equal(l2.direction, 'negative', 'input 商品上涨 → 本公司负向（combineEdgeDirection 语义不变）')
  })
  dbP1.close()
}

console.log('── ④ L3 产业级证据白名单（classifyL3Evidence 纯函数）──')
check('① 商品价格变动：品种名 + 价格方向词 → price', () => {
  assert.equal(classifyL3Evidence('铜价上涨3%，江西铜业上调产量指引'), 'price')
  assert.equal(classifyL3Evidence('国际油价走高，布伦特原油升破 90 美元'), 'price')
})
check('① 商品族标签 + 价格方向词 → price（COMMODITY_CONTEXT_FAMILY_TAGS 复用）', () => {
  assert.equal(classifyL3Evidence('大宗商品价格普遍上涨', ['markets.resources']), 'price')
})
check('② 行业政策文件 → policy', () => {
  assert.equal(classifyL3Evidence('商务部对稀土实施出口管制，配额细则落地'), 'policy')
  assert.equal(classifyL3Evidence('印尼镍矿出口禁令生效，冶炼产能整治'), 'policy')
})
check('③ 行业产量/库存/景气数据 → data', () => {
  assert.equal(classifyL3Evidence('SIA：8月全球半导体销售额同比增长12%'), 'data')
  assert.equal(classifyL3Evidence('北方铜业：铜箔销售情况良好、产销平衡'), 'data')
})
check('④ 同业权威经营动作 → peer-action', () => {
  assert.equal(classifyL3Evidence('Sandfire发布MATSA矿产资源与矿石储量更新'), 'peer-action')
  assert.equal(classifyL3Evidence('江西铜业加码资源勘探与海外铜金资源储备'), 'peer-action')
})
check('④-医药收窄（P2-4）：同业经营动作需与本公司自有管线交集', () => {
  const own = extractPipelineTerms([
    '石药集团SYS6010治疗EGFR突变NSCLC III期临床达主要终点',
    '石药集团SYH2092注射液减重I期临床试验在中国启动',
  ])
  assert.ok(own.codes.has('SYS6010') && own.codes.has('SYH2092'), '药物代码抽取')
  assert.ok(own.terms.has('EGFR') && own.terms.has('NSCLC') && own.terms.has('减重'), '靶点/适应症抽取')
  // 交集命中 → peer-action 保留（同靶点 / 同适应症 / 同药物代码三种形态）
  assert.equal(classifyL3Evidence('同业公司SYS6010生物类似药签署合作协议', [], own), 'peer-action')
  assert.equal(classifyL3Evidence('某药企EGFR抑制剂签署海外授权协议', [], own), 'peer-action')
  assert.equal(classifyL3Evidence('某药企NSCLC新药扩建产线投产', [], own), 'peer-action')
  // 盲测实锤（1093.HK）：CRO 检测中标类与自有管线无交集 → 不再冒充产业级证据
  assert.equal(classifyL3Evidence('百诚医药旗下百伦检测中标昆药集团基因毒性杂质评估采购项目', [], own), null)
  assert.equal(classifyL3Evidence('某检测公司扩建实验室', [], own), null)
  // 守卫：不传 ownPipeline（其他行业）/ 空词表 → 行为与改动前一致（不收窄）
  assert.equal(classifyL3Evidence('百诚医药旗下百伦检测中标昆药集团基因毒性杂质评估采购项目'), 'peer-action')
  assert.equal(classifyL3Evidence('某公司扩建原料药产线', [], { codes: new Set(), terms: new Set() }), 'peer-action')
  // 其他三类事实不受收窄影响（全行业事实，仍按原白名单）
  assert.equal(classifyL3Evidence('药品集中采购政策细则落地', [], own), 'policy')
  assert.equal(classifyL3Evidence('某药企创新药销售额同比增长12%', [], own), 'data')
  assert.equal(pipelineHit('任何标题', null), true, 'ownPipeline=null 恒 true')
})

check('反例：例行公司事务/行情评述一律不命中', () => {
  for (const t of [
    '中国太保公布2026年中期利润分配方案', // 派息/分红类（利润分配）
    '中国平安选举庄严为职工董事', // 人事
    '江西铜业完成2026年度第三期并购中期票据发行', // 债券（含「并购」字样但非产业事实）
    '北方铜业：2026年第二季度单季净利润同比增长573.17%', // 财报
    '国联民生证券研报：双焦供给紧张延续，钢材利润承压', // 研报
    '宇树具身智能产业学院在大连正式揭牌成立', // 同业产品/机构动态（非产业供需事实）
  ]) assert.equal(classifyL3Evidence(t), null, `不应命中：${t}`)
})

console.log('── ⑤ L5 判定边界（l5StoryIdsFor 纯函数）──')
// B-1（R2 盲测修订）：**任何股市盘面故事都不入 L5**（本地已排；海外盘面同样排
// 六个页面逐字相同的美股存储芯片依据即来自 IDX-US 的日频收评）。L5 只留全局宏观变量：
// 汇率（IDX-DXY）/ 利率政策（MACRO-CN/MACRO-FED）。
check('HK/CN/US：全部指数与波动率盘面故事一律不入 L5，六个宏观变量保留', () => {
  const boardIds = [
    'IDX-HSI', 'IDX-SSE', 'IDX-CSI300', 'IDX-US',
    'IDX-HSTECH', 'IDX-HSCEI', 'IDX-HXC', 'IDX-VHSI',
  ]
  const macroIds = ['IDX-DXY', 'IDX-US10Y', 'IDX-USDCNY', 'IDX-USDJPY', 'MACRO-CN', 'MACRO-FED']
  for (const mkt of ['HK', 'CN', 'US']) {
    const ids = l5StoryIdsFor(mkt)
    for (const board of boardIds) assert.ok(!ids.includes(board), `${mkt} 盘面故事 ${board} 未排除`)
    assert.deepEqual(ids.slice().sort(), macroIds.slice().sort(), `${mkt} 宏观故事集不符`)
  }
})
check('未知市场（AX/无后缀）→ 空故事集（诚实空态）', () => {
  assert.deepEqual(l5StoryIdsFor('AX'), [])
  assert.deepEqual(l5StoryIdsFor(null), [])
})
check('粗标签映射表：混装标签一律 null（不猜），可映射项有模板桶依据', () => {
  assert.equal(INDUSTRY_BUCKET_FINE_MAP['工业'], null)
  assert.equal(INDUSTRY_BUCKET_FINE_MAP['材料'], null)
  assert.equal(INDUSTRY_BUCKET_FINE_MAP['金融'], null)
  assert.equal(INDUSTRY_BUCKET_FINE_MAP['能源'].key, 'T04')
})

console.log('── ⑥ L3 行业粒度解析 + 同业口径 + 层间去重（内存库）──')
const db3 = memDb()
// 实体：粗标签 + Yahoo 细分（BBB/CCC 同细分）、细分原值（DDD/EEE）、同名双上市（FFF）、
//        粗标签无细分（AAA，待细分）、ticker 覆盖（601615.SS）
const ent = (ticker, name_zh, industry, yahoo) => {
  db3.prepare(`INSERT INTO entities (ticker, type, name, name_zh, aliases, metadata, tracked) VALUES (?, 'company', ?, ?, '[]', ?, 1)`)
    .run(ticker, name_zh, name_zh, JSON.stringify(industry == null ? {} : { industry }))
  if (yahoo) db3.prepare(`INSERT INTO company_fundamentals (ticker, payload) VALUES (?, ?)`).run(ticker, JSON.stringify({ profile: { industry: yahoo } }))
}
ent('AAA.SS', '待细分公司', '工业', null)
ent('BBB.SS', '细分设备公司', '工业', 'Electrical Equipment & Parts')
ent('CCC.SS', '同业设备公司', '工业', 'Electrical Equipment & Parts')
ent('DDD.SS', '铜矿公司', 'Copper', null)
// DDD 的商品锚（铜）——B-4① 窄桶有锚路径的 fixture；须在首次 computeLayerSignals 前插入
// （商品锚索引按 db 缓存 10 分钟，测试中途插入不会被二次读取看到）。
db3.prepare(`INSERT INTO entity_relations (from_ref, to_ref, kind) VALUES ('SPOT-CU', 'DDD.SS', 'output')`).run()
ent('EEE.SS', '同业铜矿公司', 'Copper', null)
ent('FFF.SS', '同名公司', 'Copper', null)
ent('FFF.HK', '同名公司', 'Copper', null) // 同名双上市（normalizeEntity 后同键）
ent('III.SS', '铁路公司', 'Railroads', null)
ent('JJJ.SS', '同业铁路公司', 'Railroads', null)
ent('601615.SS', '明阳智能', '工业', null) // ticker 覆盖 → 风电设备
// 医药收窄集成样本：同细分行业两家（PH1 自有管线 / PH2 同业）
// 必须与上面实体一起建——industryIndex 按 db 缓存 10 分钟，后插的实体索引不到。
ent('PH1.HK', '石药测试', 'Drug Manufacturers - General', null)
ent('PH2.HK', '百诚测试', 'Drug Manufacturers - General', null)
const evt = (id, date, title) => db3.prepare(`INSERT INTO events (id, date, title, summary, enriched) VALUES (?, ?, ?, '', 1)`).run(id, date, title)
const link = (id, ref) => db3.prepare(`INSERT INTO event_entities (event_id, entity_ref) VALUES (?, ?)`).run(id, ref)
// BBB 自身事件（产业级措辞，但主体是本公司 → 必须被剔除）+ 同业事件 + 例行事务 + 共享事件
evt('ev-bbb-self', '2026-09-05', 'BBB设备公司铜产量指引上调，产能扩张')
link('ev-bbb-self', 'BBB.SS')
evt('ev-ccc-peer', '2026-09-04', 'CCC同业设备公司投产新产线，产能扩张')
link('ev-ccc-peer', 'CCC.SS')
evt('ev-ccc-shared', '2026-09-03', 'BBB设备公司与CCC同业设备公司签署战略合作协议')
link('ev-ccc-shared', 'BBB.SS'); link('ev-ccc-shared', 'CCC.SS') // 同一事件挂本公司 + 同业
evt('ev-ccc-div', '2026-09-02', 'CCC同业设备公司派息：每股 0.1 HKD')
link('ev-ccc-div', 'CCC.SS')
// B-4：无锚公司的行业级事实（政策/数据、不点名同业）仍入证据
// 「白名单命中 → 有依据」的集成路径由此条承载（同业公司级动作已按 B-4 剔除，见 ⑥b）。
evt('ev-ccc-data', '2026-09-05', '行业景气度回升，电气设备出货量同比增长12%')
link('ev-ccc-data', 'CCC.SS')
evt('ev-eee-peer', '2026-09-04', 'EEE同业铜矿公司发布铜产量指引：9.9万吨')
link('ev-eee-peer', 'EEE.SS')
evt('ev-eee-data', '2026-09-04', '铜精矿库存降至三年低位，冶炼厂开工率下滑')
link('ev-eee-data', 'EEE.SS')
evt('ev-fff-peer', '2026-09-04', 'FFF同名公司扩产项目投产')
link('ev-fff-peer', 'FFF.SS'); link('ev-fff-peer', 'FFF.HK')
evt('ev-aaa-self', '2026-09-04', 'AAA待细分公司产量指引上调')
link('ev-aaa-self', 'AAA.SS')
evt('ev-jjj-div', '2026-09-02', 'JJJ同业铁路公司派息：每股 0.1 HKD')
link('ev-jjj-div', 'JJJ.SS')

check('粗标签 + 无 Yahoo 细分 → fine=null（待细分，不猜）', () => {
  const r = resolveL3Industry(db3, 'AAA.SS')
  assert.equal(r.raw, '工业'); assert.equal(r.coarse, true); assert.equal(r.fine, null)
})
check('粗标签 + Yahoo 细分 → 细分键取 Yahoo 行业', () => {
  const r = resolveL3Industry(db3, 'BBB.SS')
  assert.equal(r.source, 'yahoo-fine')
  assert.equal(r.fine.key, 'electrical equipment & parts')
})
check('细分原值（Copper）→ gics 源，键为原值小写', () => {
  const r = resolveL3Industry(db3, 'DDD.SS')
  assert.equal(r.source, 'gics'); assert.equal(r.fine.key, 'copper')
})
check('ticker 覆盖表优先（明阳 → 风电设备）', () => {
  const r = resolveL3Industry(db3, '601615.SS')
  assert.equal(r.source, 'ticker-override'); assert.equal(r.fine.label, '风电设备')
})
check('同业集：同细分键 + 剔除本公司/同名双上市', () => {
  const peers = l3Peers(db3, 'BBB.SS').map((p) => p.ticker)
  assert.deepEqual(peers, ['CCC.SS'])
  assert.ok(!l3Peers(db3, 'FFF.SS').some((p) => p.ticker === 'FFF.HK'), '同名双上市（FFF.HK）须剔除')
  assert.deepEqual(l3Peers(db3, 'AAA.SS'), [], '待细分公司无同业')
})
check('L3 集成：无锚公司不出依据行（含本公司事件/例行事务/共享事件/异链政策数据），密度照实', async () => {
  const { signals } = await computeLayerSignals(db3, 'BBB.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  const refs = l3.evidence.map((e) => e.ref)
  // B-4②：BBB 无商品锚 → 依据行一律不出（本公司事件/例行事务/共享事件本就该排除；
  // 「行业景气度回升…出货量」这类政策数据类事实无锚也无法核验相关性 → 同样不出）。
  assert.deepEqual(refs, [], `无锚公司不应出依据行：${refs.join(',')}`)
  assert.notEqual(l3.strength, 'none', '密度档不受依据闸影响')
  assert.match(l3.channel, /行业「Electrical Equipment & Parts」/)
  assert.match(l3.channel, /暂无产业级依据/)
})
check('L3 层间去重：同一 event id 不得同时出现在 L1 与 L3', async () => {
  for (const t of ['BBB.SS', 'DDD.SS']) {
    const { signals } = await computeLayerSignals(db3, t, { today: '2026-09-09' })
    const l1 = signals.find((s) => s.layer === 'L1'); const l3 = signals.find((s) => s.layer === 'L3')
    const l1Ids = new Set((l1.evidence ?? []).map((e) => e.ref))
    for (const e of l3.evidence ?? []) assert.ok(!l1Ids.has(e.ref), `${t}: ${e.ref} 双现 L1/L3`)
  }
})
check('L3 待细分空态：channel 如实写「行业分类「工业」（粗标签，待细分）」', async () => {
  const { signals } = await computeLayerSignals(db3, 'AAA.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  assert.equal(l3.strength, 'none')
  assert.equal(l3.evidence.length, 0)
  assert.match(l3.channel, /粗标签，待细分/)
})
check('L3 证据空缺（同业只有例行事务）→「暂无产业级依据」，强度档仍按密度', async () => {
  const { signals } = await computeLayerSignals(db3, 'III.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  assert.equal(l3.evidence.length, 0)
  assert.equal(l3.strength, 'weak') // 同业 1 条事件（密度档口径不变）
  assert.match(l3.channel, /暂无产业级依据/)
})
check('L3 有白名单证据时：密度档 + 方向不判定语（有锚 → 依据须点名主营商品，B-4①）', async () => {
  // B-4①：窄桶 + 有锚（DDD.SS 铜锚，见 fixture 区）→ 依据须点名主营商品；EEE 的
  // 「铜精矿库存…」含铜 → 入；EEE 的「铜矿公司」字样标题被本公司主体闸排除（含本公司名）。
  const { signals } = await computeLayerSignals(db3, 'DDD.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  assert.ok(l3.evidence.length > 0)
  for (const e of l3.evidence) assert.ok(/铜/.test(String(e.title)), `有锚依据须点名主营商品：${e.title}`)
  assert.match(l3.channel, /密度档：/)
  assert.ok(!/beta|代码/.test(l3.channel), 'channel 不得含 beta/代码 内部词')
})

// 医药收窄集成：同细分行业的同业事件，仅与本公司管线交集（药物代码/靶点/适应症）
// 才入 L3 证据；CRO 检测中标类弱关联被剔除。非医药行业（上文 BBB/DDD）不受影响。
evt('ev-ph1-self', '2026-09-08', 'PH1公司SYS6010治疗EGFR突变NSCLC III期临床达主要终点')
link('ev-ph1-self', 'PH1.HK')
evt('ev-ph2-cro', '2026-09-06', 'PH2公司旗下检测中心中标基因毒性杂质评估采购项目')
link('ev-ph2-cro', 'PH2.HK')
evt('ev-ph2-target', '2026-09-05', 'PH2公司签署EGFR抑制剂海外授权协议')
link('ev-ph2-target', 'PH2.HK')
check('L3 医药收窄集成：CRO 中标类（无管线交集）不入证据，同靶点同业事件保留', async () => {
  const { signals } = await computeLayerSignals(db3, 'PH1.HK', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  const refs = l3.evidence.map((e) => e.ref)
  assert.ok(refs.includes('event-ev-ph2-target'), `同靶点同业事件应保留：${refs.join(',')}`)
  assert.ok(!refs.includes('event-ev-ph2-cro'), `CRO 中标类应剔除：${refs.join(',')}`)
})

console.log('── ⑥b L3 子行业切分 + 依据商品校验（P1-2 修订批 6）──')
const db6 = memDb()
// 商品锚 = entity_relations kind='output'（与 L1/L2 同源）；宽桶 = Other Industrial Metals & Mining
// / Specialty Chemicals（实测混装多子行业），窄桶 = Solar（桶名即子行业）。
const ent6 = (ticker, name_zh, yahoo, anchors = []) => {
  db6.prepare(`INSERT INTO entities (ticker, type, name, name_zh, aliases, metadata, tracked) VALUES (?, 'company', ?, ?, '[]', ?, 1)`)
    .run(ticker, name_zh, name_zh, JSON.stringify({ industry: yahoo }))
  for (const a of anchors) db6.prepare(`INSERT INTO entity_relations (from_ref, to_ref, kind) VALUES (?, ?, 'output')`).run(a, ticker)
}
ent6('SUB-LI.SS', '锂业主角', 'Other Industrial Metals & Mining', ['SPOT-LI'])
ent6('SUB-NONE.SS', '金属无锚主角', 'Other Industrial Metals & Mining', [])
ent6('P-LI.SS', '锂业同业', 'Other Industrial Metals & Mining', ['SPOT-LI'])
ent6('P-FE.SS', '铁矿同业', 'Other Industrial Metals & Mining', ['SPOT-IO'])
ent6('P-NONE.SS', '无锚同业', 'Other Industrial Metals & Mining', [])
ent6('SUB-SOLAR.SS', '光伏主角', 'Solar', ['SPOT-LI'])
ent6('S-SAME.SS', '光伏同锚同业', 'Solar', ['SPOT-LI'])
ent6('S-NONE.SS', '光伏无锚同业', 'Solar', [])
ent6('S-OTHER.SS', '光伏异锚同业', 'Solar', ['SPOT-AG'])
ent6('SUB-SOLAR2.SS', '光伏无锚主角', 'Solar', [])
const evt6 = (id, date, title) => db6.prepare(`INSERT INTO events (id, date, title, summary, enriched) VALUES (?, ?, ?, '', 1)`).run(id, date, title)
const link6 = (id, ref) => db6.prepare(`INSERT INTO event_entities (event_id, entity_ref) VALUES (?, ?)`).run(id, ref)
evt6('ev6-li', '2026-09-05', '锂精矿产量指引上调，锂矿产能扩张')
link6('ev6-li', 'P-LI.SS')
evt6('ev6-li-noanchorword', '2026-09-05', '锂业同业签署长期承购协议')       // 池内同业，但标题不含锂 → 商品校验拦
link6('ev6-li-noanchorword', 'P-LI.SS')
evt6('ev6-fe', '2026-09-05', '铁矿石产量指引上调，产能扩张')
link6('ev6-fe', 'P-FE.SS')
evt6('ev6-named-peer', '2026-09-05', '无锚同业扩产项目投产')             // 点名池内同业（宽桶无锚 → 抑制）
link6('ev6-named-peer', 'P-NONE.SS')
evt6('ev6-generic', '2026-09-05', '金属价格指数走高，行业库存上升')        // 行业级事实、不点名同业 → 保留
link6('ev6-generic', 'P-NONE.SS')

check('宽桶 + 本公司有锚 → 严格切分（只留共享商品锚的同业）', () => {
  // 池内同业：锂同业（共享锚，留）/ 铁矿同业（异锚，切）/ 无锚同业（宽桶严格切分下不留）
  assert.deepEqual(l3Peers(db6, 'SUB-LI.SS').map((p) => p.ticker), ['P-LI.SS'])
})
check('宽桶 + 本公司无锚 → 保持全集（站内数据无法判定可比性，不据此删池）', () => {
  assert.deepEqual(l3Peers(db6, 'SUB-NONE.SS').map((p) => p.ticker), ['SUB-LI.SS', 'P-LI.SS', 'P-FE.SS', 'P-NONE.SS'])
})
check('窄桶 + 本公司有锚 → 软切（剔除异锚同业，保留无锚同业）', () => {
  assert.deepEqual(l3Peers(db6, 'SUB-SOLAR.SS').map((p) => p.ticker), ['S-SAME.SS', 'S-NONE.SS', 'SUB-SOLAR2.SS'])
})
check('窄桶 + 本公司无锚 → 全集（桶名即子行业，行为与改动前一致）', () => {
  assert.deepEqual(l3Peers(db6, 'SUB-SOLAR2.SS').map((p) => p.ticker).sort(), ['S-NONE.SS', 'S-OTHER.SS', 'S-SAME.SS', 'SUB-SOLAR.SS'])
})
await check('L3 集成：宽桶有锚 → 依据须点名本公司主营商品（非同商品同业事件被拦）', async () => {
  const { signals } = await computeLayerSignals(db6, 'SUB-LI.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  const refs = l3.evidence.map((e) => e.ref)
  assert.ok(refs.includes('event-ev6-li'), `同商品同业依据应保留：${refs.join(',')}`)
  assert.ok(!refs.includes('event-ev6-li-noanchorword'), `标题不含主营商品的同业事件应剔除：${refs.join(',')}`)
  assert.match(l3.channel, /同业池已按主营商品切分/)
})
await check('L3 集成：宽桶无锚 → 依据行一律不出（批 6 只抑制点名同业；B-4② 收紧到全不出）', async () => {
  const { signals } = await computeLayerSignals(db6, 'SUB-NONE.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  const refs = l3.evidence.map((e) => e.ref)
  assert.ok(!refs.includes('event-ev6-named-peer'), `点名池内同业的事件应抑制：${refs.join(',')}`)
  assert.deepEqual(refs, [], `无锚公司不应出依据行：${refs.join(',')}`)
  assert.match(l3.channel, /GICS 行业级/)
})
// ── B-4（R2 盲测修订）：依据相关性闸推广到全部桶 + 同业公司级动作分「结构性/交易类」
evt6('ev6-deal', '2026-09-05', '锂业同业签署战略合作协议，收购锂矿项目权益')  // 交易类同业动作
link6('ev6-deal', 'P-LI.SS')
evt6('ev6-retail-policy', '2026-09-05', '同行企业门店落地离境退税业务')        // 政策词命中但与本行业无关
link6('ev6-retail-policy', 'P-NONE.SS')
evt6('ev6-price-other', '2026-09-05', '六氟磷酸锂单周涨价超12% 行业库存仅一周') // 商品族标签命中的异链价格事实
link6('ev6-price-other', 'P-NONE.SS')
db6.prepare(`INSERT INTO event_subject_tags (event_id, tag) VALUES (?, ?)`).run('ev6-price-other', 'markets.resources')
await check('B-4①：窄桶 + 本公司有锚 → 依据同样须点名主营商品（批 6 宽桶闸推广）', async () => {
  const { signals } = await computeLayerSignals(db6, 'SUB-SOLAR.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  // S-NONE.SS 的「光伏无锚同业扩产项目投产」不含本公司锚商品（锂）→ 剔除
  for (const e of l3.evidence) assert.ok(/锂/.test(String(e.title)), `窄桶有锚也要点名主营商品：${e.title}`)
})
await check('B-4②：同业公司级「交易类」动作（签署/收购）不作产业级依据', async () => {
  const { signals } = await computeLayerSignals(db6, 'SUB-LI.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  const refs = l3.evidence.map((e) => e.ref)
  assert.ok(!refs.includes('event-ev6-deal'), `交易类同业动作应剔除：${refs.join(',')}`)
  assert.ok(refs.includes('event-ev6-li'), `结构性同业动作（产能/产量）应保留：${refs.join(',')}`)
})
await check('B-4②：无锚公司依据行一律不出（华熙×六氟磷酸锂/稀土配额实锤），密度与 channel 照实', async () => {
  const { signals } = await computeLayerSignals(db6, 'SUB-NONE.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  const refs = l3.evidence.map((e) => e.ref)
  assert.deepEqual(refs, [], `无锚公司不应出依据行：${refs.join(',')}`)
  assert.ok(l3.strength !== 'none', '密度档不受依据闸影响')
  assert.match(l3.channel, /暂无产业级依据/)
  assert.match(l3.channel, /GICS 行业级/) // 宽桶声明（密度仅供参照）不变
})
await check('B-5：L1 偿债能力标签（英文枚举在服务端即出中文，标签不再冒充「财务健康」）', async () => {
  for (const [verdict, zh] of [['strong', '强'], ['stretched', '承压'], ['weak', '弱']]) {
    const s = scoreL1({ factors: { general: { financialHealth: { verdict, score: 50 } }, builtAt: '2026-09-09' }, events90Count: 0 })
    const ev = s.items.find((it) => it.ref === 'factor-financial-health')
    assert.ok(ev, `${verdict} 应产出偿债能力依据项`)
    assert.equal(ev.title, `偿债能力：${zh}`)
    assert.ok(!/财务健康/.test(ev.title), '不得再写「财务健康」')
  }
})

await check('L3 集成：窄桶行为不变（无宽桶声明、证据照取）', async () => {
  const { signals } = await computeLayerSignals(db6, 'SUB-SOLAR.SS', { today: '2026-09-09' })
  const l3 = signals.find((s) => s.layer === 'L3')
  assert.ok(!/GICS 行业级/.test(l3.channel))
  assert.ok(!/切分/.test(l3.channel))
})

console.log('── ⑦ mainTension：|score| 选层 + 弱层诚实空态（纯函数）──')
const sig = (layer, strength, direction, score, titles = ['证据标题']) => ({
  layer, label: { L1: '公司本体', L2: '关联方', L3: '产业', L4: '国家/大盘', L5: '全球宏观' }[layer],
  direction, strength, score, freshness: '≤7d', confidence: 'medium', channel: null,
  evidence: titles.map((t, i) => ({ ref: `event-${layer}-${i}`, title: t, date: '2026-09-08', url: null })),
})
check('取 |score| 最高的方向层（L2 strong 压过 L1 weak）', () => {
  const mt = buildMainTension([sig('L1', 'weak', 'positive', 1), sig('L2', 'strong', 'negative', 3)])
  assert.match(mt, /^当前主要矛盾在关联方层/)
})
check('并列 |score| → 按 L1→L5 层序归义', () => {
  const mt = buildMainTension([sig('L2', 'moderate', 'positive', 2), sig('L1', 'moderate', 'negative', 2)])
  assert.match(mt, /^当前主要矛盾在公司本体层/)
})
check('方向未知层不参选（L3 strong/unknown 不夺魁）', () => {
  const mt = buildMainTension([sig('L3', 'strong', 'unknown', 3), sig('L1', 'moderate', 'negative', 2)])
  assert.match(mt, /^当前主要矛盾在公司本体层/)
})
check('最高档仍为 weak → 诚实空态（层间信源均弱，不硬挑）', () => {
  assert.equal(buildMainTension([sig('L1', 'weak', 'positive', 1), sig('L4', 'weak', 'negative', 1)]), null)
  assert.equal(buildMainTension([sig('L1', 'weak', 'positive', 1)]), null)
})
check('无方向可算层 → null', () => {
  assert.equal(buildMainTension([sig('L3', 'strong', 'unknown', 3), sig('L5', 'weak', 'unknown', 1)]), null)
  assert.equal(buildMainTension([]), null)
})
check('score 缺省时回退按 strength 折算（外部构造兼容）', () => {
  const a = sig('L1', 'weak', 'positive', 0); delete a.score
  const b = sig('L2', 'strong', 'negative', 0); delete b.score
  assert.match(buildMainTension([a, b]), /^当前主要矛盾在关联方层/)
})

console.log('── ⑧ 实库抽样（可选：LAYER_SIGNALS_TEST_DB=库副本路径）──')
const REAL_DB = process.env.LAYER_SIGNALS_TEST_DB ?? '/tmp/blueline-p02.sqlite'
if (existsSync(REAL_DB)) {
  const rdb = new DatabaseSync(REAL_DB, { readOnly: true })
  const SAMPLES = ['601615.SS', '601318.SS', '3908.HK', '1208.HK', 'STO.AX']
  const LOCAL_MARKET_TITLE_RE = /恒指|港股.*(收|跌|涨)|中国股市|沪深300|上证/
  for (const t of SAMPLES) {
    const { signals, mainTension } = await computeLayerSignals(rdb, t, { today: '2026-09-09' })
    await check(`实库 ${t}：L1/L3 无同 event id 双现`, () => {
      const l1 = signals.find((s) => s.layer === 'L1'); const l3 = signals.find((s) => s.layer === 'L3')
      const l1Ids = new Set((l1.evidence ?? []).map((e) => e.ref))
      for (const e of l3.evidence ?? []) assert.ok(!l1Ids.has(e.ref), `${e.ref} 双现`)
    })
    await check(`实库 ${t}：L5 无本地盘面事件（恒指/上证/中国股市/沪深300）`, () => {
      const l5 = signals.find((s) => s.layer === 'L5')
      for (const e of l5.evidence ?? []) {
        assert.ok(!LOCAL_MARKET_TITLE_RE.test(String(e.title)), `L5 含本地盘面：${e.title}`)
      }
    })
    await check(`实库 ${t}：首要驱动层 = 方向层中 |score| 最高（并列按层序）`, () => {
      const dirOk = (s) => s.strength !== 'none' && ['positive', 'negative', 'mixed'].includes(s.direction)
      const eligible = signals.filter(dirOk)
      if (!eligible.length || Math.max(...eligible.map((s) => s.score ?? 0)) <= 1) {
        assert.equal(mainTension, null, '弱层/无方向层应诚实空态')
      } else {
        const top = [...eligible].sort((a, b) => (b.score - a.score) || (a.layer < b.layer ? -1 : 1))[0]
        assert.ok(mainTension && mainTension.includes(`在${top.label}层`), `期望 ${top.layer}/${top.label}，实得 ${mainTension}`)
      }
    })
  }
  await check('实库 601615.SS：L3 不再含宇树科技事件、不含本公司事件', async () => {
    const { signals } = await computeLayerSignals(rdb, '601615.SS', { today: '2026-09-09' })
    const l3 = signals.find((s) => s.layer === 'L3')
    for (const e of l3.evidence ?? []) {
      assert.ok(!/宇树/.test(String(e.title)), `含宇树：${e.title}`)
      assert.ok(!/明阳/.test(String(e.title)), `含本公司：${e.title}`)
    }
  })
  await check('清理实库副本连接', () => rdb.close())
} else {
  console.log(`  skip 实库抽样（未找到 ${REAL_DB}；设置 LAYER_SIGNALS_TEST_DB 指向副本库后重跑）`)
}

// ── （GPT review 修）：L1 证据极性守卫（只降级不翻转）────────
// 根因：L1 direction 只由计分项符号决定，不校验展示依据（evidence 行）极性——
// 五矿资源 1208.HK 方向「利好·弱」/ 依据行「欧盟正式警告」自相矛盾。
await check('P0-C ① 欧盟警告 vs 利好方向 → 降级中性', () => {
  const g = guardL1Direction('positive', ['五矿资源（MMG）预计将就收购英美资源镍业务收到欧盟正式警告'])
  assert.equal(g.direction, 'unknown')
  assert.match(g.note, /极性/)
})
await check('P0-C ② 增持证据 vs 利好方向 → 保留利好（不误伤）', () => {
  const g = guardL1Direction('positive', ['控股股东增持公司股份'])
  assert.equal(g.direction, 'positive')
  assert.equal(g.note, null)
})
await check('P0-C ③ 事故证据 vs 利好方向 → 降级中性', () => {
  const g = guardL1Direction('positive', ['拉斯邦巴斯矿区因事故暂停营运 五矿资源预计8月21日起逐步恢复'])
  assert.equal(g.direction, 'unknown')
})
await check('P0-C ④ 仅密度（方向未判定）→ 不变', () => {
  const g = guardL1Direction('unknown', ['某公司发布日常经营公告'])
  assert.equal(g.direction, 'unknown')
  assert.equal(g.note, null)
})
await check('P0-C ⑤ 反向镜像：获批证据 vs 利空方向 → 降级中性（对称，且不翻转）', () => {
  const g = guardL1Direction('negative', ['公司新药获批上市'])
  assert.equal(g.direction, 'unknown')
  assert.notEqual(g.direction, 'positive')
})
await check('P0-C ⑥ 极性 mixed → 不降级（双侧都有词，方向未被纯反）', () => {
  const g = guardL1Direction('positive', ['公司中标新项目', '子公司因事故停产'])
  assert.equal(g.direction, 'positive')
})

await check('清理', () => db.close())

console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
