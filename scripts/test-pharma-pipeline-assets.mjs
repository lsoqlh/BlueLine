// 医药管线资产（pipeline_assets）单测（医药深研批 A+B+C）。
// ③ 置信三态 ④ URL 必填直链 ⑤ 零 LLM 无网络跑（fetchImpl 注入）⑥ 白名单词族表。
// 全部用内存 SQLite（node:sqlite）+ 手写 fixture，零网络、零 LLM、零生产库写入。
// 用法：node scripts/test-pharma-pipeline-assets.mjs
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  T12T13_TRIAL_SPONSORS, PIPELINE_PHASES, PIPELINE_STATUSES,
  buildPipelineAssetId, extractDrugCodes, parsePhaseFromText, parseAnnouncementMilestone,
  parseDealFromTitle, mapAnnouncementEventsToPipelineAssets, mapCtStudiesToPipelineAssets,
  mergePipelineAssetRows, assessPipelineAssetConfidence, isDirectPipelineUrl,
} from '../server/modules/process/industry-templates.mjs'
import { ensureSchemaExtras } from '../server/shared/db/access.mjs'
import { fetchCtStudies, buildCompanyRows, writePipelineAssetRows, readCompanyEvents, selectWhitelist } from './build-pharma-pipeline-assets.mjs'

let failures = 0
const pending = []
function check(name, fn) {
  const pass = () => console.log(`  ok  ${name}`)
  const fail = (e) => { failures++; console.error(`  FAIL ${name}\n    ${e.message}`) }
  try {
    const r = fn()
    if (r && typeof r.then === 'function') pending.push(r.then(pass, fail))
    else pass()
  } catch (e) {
    fail(e)
  }
}

const ENTRY = T12T13_TRIAL_SPONSORS.find((s) => s.ticker === '1093.HK')
const ASOF = '2026-09-09'

// ── fixture：真实响应裁剪（CSPC query.spons，仅留断言所需字段）──────────
function ctStudy({ nct, title, status = 'RECRUITING', phases = ['PHASE1'], conditions = [], interventions = [], countries = ['China'], pcd = null, sponsor = 'CSPC ZhongQi Pharmaceutical Technology Co., Ltd.' }) {
  return {
    protocolSection: {
      identificationModule: { nctId: nct, briefTitle: title },
      statusModule: { overallStatus: status, primaryCompletionDateStruct: pcd ? { date: pcd } : undefined, startDateStruct: { date: '2026-01-01' } },
      sponsorCollaboratorsModule: { leadSponsor: { name: sponsor } },
      conditionsModule: { conditions },
      designModule: { studyType: 'INTERVENTIONAL', phases },
      armsInterventionsModule: { interventions: interventions.map((name) => ({ type: 'DRUG', name })) },
      contactsLocationsModule: { locations: countries.map((country) => ({ country })) },
    },
  }
}
const STUDIES = [
  ctStudy({ nct: 'NCT07776041', title: 'A Study of SYH2092 Injection in Healthy Participants', status: 'NOT_YET_RECRUITING', phases: ['PHASE1'], conditions: ['Overweight or Obesity'], interventions: ['SYH2092 Injection', 'Placebo'], countries: ['Australia'], pcd: '2027-02-09', sponsor: 'CSPC Megalith Biopharmaceutical Co.,Ltd.' }),
  ctStudy({ nct: 'NCT06927986', title: 'Phase III Trial of SYS6010 Versus Chemotherapy for EGFR', status: 'RECRUITING', phases: ['PHASE3'], conditions: ['EGFR Mutant NSCLC'], interventions: ['SYS6010 Injection'], pcd: '2026-07-30' }),
  ctStudy({ nct: 'NCT07251062', title: 'A Study of SYS6010 and Chemotherapy', status: 'NOT_YET_RECRUITING', phases: ['PHASE2'], conditions: ['Head and Neck Squamous Cell Carcinoma'], interventions: ['SYS6010 Injection'], pcd: '2029-12-30' }),
  ctStudy({ nct: 'NCT00000001', title: 'A Study of Placebo in Healthy Participants', interventions: ['Placebo'] }), // 无药物代码 → 跳过
]
const EVENTS = [
  { id: 'ev-syh2092-1', date: '2026-08-27T10:18:00.000Z', title: 'SYH2092注射液在中国获批开展临床试验', urls: [] },
  { id: 'ev-syh2092-2', date: '2026-08-31', title: '石药集团SYH2092注射液减重I期临床试验在中国启动', urls: [] },
  { id: 'ev-sys6010-1', date: '2026-08-26', title: 'SYS6010治疗EGFR突变NSCLC III期临床达主要终点', urls: ['https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0901/2026090102960_c.pdf'] },
  { id: 'ev-sys6090-1', date: '2026-08-19', title: 'SYS6090注射液肝细胞癌Ib/II期临床在中国启动', urls: [] },
  { id: 'ev-sys6090-2', date: '2026-08-26', title: 'SYS6090（JMT108）获美国FDA快速通道资格', urls: [] },
  { id: 'ev-deal-1', date: '2026-08-12', title: '石药集团收到阿斯利康siRNA协议3000万美元首付款', urls: [] },
  { id: 'ev-deal-2', date: '2026-08-05', title: '石药集团收到阿斯利康1000万美元里程碑付款', urls: ['https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0805/2026080501385_c.pdf'] },
  { id: 'ev-noise-1', date: '2026-08-28', title: '石药集团在石家庄成立健康创新科技公司', urls: [] }, // 无药码 → 跳过
]

// ── ① id 键法 ────────────────────────────────────────────────────────────────
check('id 键法：<ref>:<小写键>（代码/中文名/交易 slug）', () => {
  assert.equal(buildPipelineAssetId('1093.HK', 'SYH2092'), '1093.HK:syh2092')
  assert.equal(buildPipelineAssetId('1093.HK', 'SHR-1210'), '1093.HK:shr-1210')
  assert.equal(buildPipelineAssetId('1093.HK', '安尼妥单抗'), '1093.HK:安尼妥单抗')
  assert.equal(buildPipelineAssetId('1093.HK', 'deal-astrazeneca-sirna'), '1093.HK:deal-astrazeneca-sirna')
})

check('代码抽取：按公司前缀族，且不截断（SYS6037 ≠ SYS603）', () => {
  assert.deepEqual(extractDrugCodes('猴痘mRNA疫苗SYS6037在美国获临床试验批准', ENTRY.codePrefixes), ['SYS6037'])
  assert.deepEqual(extractDrugCodes('SYS6090（JMT108）获美国FDA快速通道资格', ENTRY.codePrefixes), ['SYS6090', 'JMT108'])
  assert.deepEqual(extractDrugCodes('SHR-1210 联合化疗', ['SHR']), ['SHR-1210'])
  assert.deepEqual(extractDrugCodes('石药集团成立新公司', ENTRY.codePrefixes), [])
  assert.deepEqual(extractDrugCodes('恒瑞 PD-1 单抗', ENTRY.codePrefixes), []) // 非本族前缀不猜
})

check('别名归并：JMT108 → SYS6090（同资产双代码）', () => {
  const { rows } = mapAnnouncementEventsToPipelineAssets([EVENTS[4]], '1093.HK', ENTRY, ASOF)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, '1093.HK:sys6090')
  assert.equal(rows[0].drug_code, 'SYS6090')
})

// ── ② 幂等（真实 DDL + 重跑）──────────────────────────────────────────────────
check('幂等：同批行写两次，第二次新增 0（ON CONFLICT DO NOTHING）', () => {
  const db = new DatabaseSync(':memory:')
  ensureSchemaExtras(db) // 真实 DDL（v29 pipeline_assets 在此创建）
  const cols = db.prepare(`PRAGMA table_info(pipeline_assets)`).all().map((c) => c.name)
  for (const c of ['id', 'ref', 'drug_code', 'drug_name', 'target', 'moa', 'indication', 'phase', 'status', 'region', 'milestone_date', 'milestone_type', 'source_type', 'source_url', 'detail', 'verified', 'fetched_at']) {
    assert.ok(cols.includes(c), `缺列 ${c}`)
  }
  const { rows } = buildCompanyRows({ studies: STUDIES, events: EVENTS, entry: ENTRY, asOf: ASOF })
  assert.ok(rows.length >= 4, `行数 ${rows.length}`)
  assert.equal(writePipelineAssetRows(db, rows), rows.length)
  assert.equal(writePipelineAssetRows(db, rows), 0)
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM pipeline_assets`).get().c, rows.length)
  assert.equal(db.prepare(`SELECT COUNT(DISTINCT id) c FROM pipeline_assets`).get().c, rows.length)
})

// ── ③ 置信三态 ────────────────────────────────────────────────────────────────
check('置信三态：1 / partial / 0（0 = 无源，写侧过滤）', () => {
  const full = { source_url: 'https://clinicaltrials.gov/study/NCT1', phase: 'P2', indication: 'NSCLC', milestone_date: '2027-01-01', target: 'EGFR', detail: {} }
  assert.equal(assessPipelineAssetConfidence(full), '1')
  assert.equal(assessPipelineAssetConfidence({ ...full, target: null, moa: null }), 'partial') // 缺靶点 → partial
  assert.equal(assessPipelineAssetConfidence({ ...full, source_url: null }), '0') // 无 URL 且无留痕 → 无源
  assert.equal(assessPipelineAssetConfidence({ ...full, source_url: null, detail: { eventIds: ['e1'] } }), 'partial') // 无 URL 但事件留痕 → 待补
  assert.equal(assessPipelineAssetConfidence({ ...full, source_url: null, detail: {} }), '0')
  // 写侧过滤：verified='0' 不进 buildCompanyRows 输出
  const { rows } = mapAnnouncementEventsToPipelineAssets([{ id: 'x', date: '2026-01-01', title: 'SYS6010治疗EGFR突变NSCLC III期临床达主要终点', urls: [] }], '1093.HK', ENTRY, ASOF)
  assert.equal(rows.length, 1)
  assert.notEqual(rows[0].verified, '0') // 有 eventId 留痕 → partial，不落库过滤仅针对无源行
})

// ── ④ URL 必填直链 ────────────────────────────────────────────────────────────
check('直链判定：CT.gov 研究页/披露易 PDF 为直链，检索页不算', () => {
  assert.equal(isDirectPipelineUrl('https://clinicaltrials.gov/study/NCT07776041'), true)
  assert.equal(isDirectPipelineUrl('https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0901/2026090102960_c.pdf'), true)
  assert.equal(isDirectPipelineUrl('https://example.com/search?q=SYS6010'), false)
  assert.equal(isDirectPipelineUrl('https://example.com/query?keyword=x'), false)
  assert.equal(isDirectPipelineUrl('javascript:void(0)'), false)
  assert.equal(isDirectPipelineUrl(null), false)
})

check('行级 URL 均为直链或 NULL（无 URL 标待补，不伪造）', () => {
  const { rows } = buildCompanyRows({ studies: STUDIES, events: EVENTS, entry: ENTRY, asOf: ASOF })
  for (const r of rows) {
    assert.ok(r.source_url === null || isDirectPipelineUrl(r.source_url), `${r.id} 非直链 ${r.source_url}`)
    for (const s of r.detail?.sources ?? []) assert.ok(s.url === null || isDirectPipelineUrl(s.url), `${r.id} sources 非直链 ${s.url}`)
  }
})

// ── ⑤ 零 LLM 无网络跑（fetchImpl 注入）────────────────────────────────────────
check('fetchCtStudies：fetchImpl 注入，零真实网络，解析 totalCount', async () => {
  let calls = 0
  const fake = async (url, opts) => {
    calls++
    assert.ok(url.includes('query.spons=CSPC'))
    assert.ok(url.includes('countTotal=true'))
    return { ok: true, json: async () => ({ totalCount: 365, studies: STUDIES }) }
  }
  const out = await fetchCtStudies('CSPC', { fetchImpl: fake })
  assert.equal(calls, 1)
  assert.equal(out.totalCount, 365)
  assert.equal(out.studies.length, STUDIES.length)
})

check('fetchCtStudies：HTTP 失败重试后抛出（不静默）', async () => {
  let calls = 0
  const bad = async () => { calls++; return { ok: false, status: 500 } }
  await assert.rejects(() => fetchCtStudies('CSPC', { fetchImpl: bad, attempts: 2 }))
  assert.equal(calls, 2)
})

// ── 阶段/状态/枚举与红线 ──────────────────────────────────────────────────────
check('枚举合法：phase/status/region 均在字典内；target/moa 恒 null（不推断）', () => {
  const { rows } = buildCompanyRows({ studies: STUDIES, events: EVENTS, entry: ENTRY, asOf: ASOF })
  for (const r of rows) {
    assert.ok(r.phase === null || PIPELINE_PHASES.includes(r.phase), `${r.id} phase=${r.phase}`)
    assert.ok(r.status === null || PIPELINE_STATUSES.includes(r.status), `${r.id} status=${r.status}`)
    assert.equal(r.target, null)
    assert.equal(r.moa, null)
    for (const tok of String(r.region ?? '').split('/').filter(Boolean)) assert.ok(['CN', 'US', 'EU', 'JP', 'global'].includes(tok), `${r.id} region=${r.region}`)
  }
})

check('阶段解析：Ib/II 取高者；NDA 受理 → filed；BTD/快速通道不带阶段（不猜）', () => {
  assert.equal(parsePhaseFromText('肝细胞癌Ib/II期临床').phase, 'P2')
  assert.equal(parsePhaseFromText('III期临床达主要终点').phase, 'P3')
  assert.equal(parsePhaseFromText('无期数描述'), null)
  assert.equal(parseAnnouncementMilestone('安尼妥单抗联合HB1801一线治疗晚期乳腺癌新药上市申请获受理').phase, 'filed')
  assert.equal(parseAnnouncementMilestone('SYS6090（JMT108）获美国FDA快速通道资格').milestoneType, 'fda-fast-track')
  assert.equal(parseAnnouncementMilestone('SYS6090（JMT108）获美国FDA快速通道资格').phase, null)
  assert.equal(parseAnnouncementMilestone('石药集团成立新公司'), null)
})

check('交易条款：首付/里程碑/合作方（无片段不落库）', () => {
  const d = parseDealFromTitle('石药集团收到阿斯利康siRNA协议3000万美元首付款')
  assert.deepEqual({ partner: d.partner, upfront: d.upfrontUsd, program: d.program }, { partner: '阿斯利康', upfront: 30000000, program: 'sirna' })
  assert.equal(parseDealFromTitle('石药集团发布中期业绩'), null)
  // 同一合作方 3 事件 → 1 行（合资合同无 siRNA 字样也不裂行），条款并集
  const rows = mergePipelineAssetRows(mapAnnouncementEventsToPipelineAssets([
    { id: 'd1', date: '2026-08-05', title: '石药集团与阿斯利康签署合资合同成立合资公司', urls: [] },
    { id: 'd2', date: '2026-08-05', title: '石药集团收到阿斯利康1000万美元里程碑付款', urls: [] },
    { id: 'd3', date: '2026-08-12', title: '石药集团收到阿斯利康siRNA协议3000万美元首付款', urls: [] },
  ], '1093.HK', ENTRY, ASOF).rows)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, '1093.HK:deal-astrazeneca-sirna')
  assert.equal(rows[0].detail.deal.upfrontUsd, 30000000)
  assert.equal(rows[0].detail.deal.milestoneUsd, 10000000)
})

check('多源合并：公告里程碑优先于 CT.gov PCD 估计；nctIds 全量入 detail', () => {
  const ct = mapCtStudiesToPipelineAssets(STUDIES, '1093.HK', ENTRY, ASOF)
  const ann = mapAnnouncementEventsToPipelineAssets(EVENTS, '1093.HK', ENTRY, ASOF)
  const rows = mergePipelineAssetRows([...ann.rows, ...ct.rows])
  const sys6010 = rows.find((r) => r.id === '1093.HK:sys6010')
  assert.equal(sys6010.phase, 'P3')
  assert.equal(sys6010.milestone_type, 'primary-endpoint-met') // 公告事实优先于 CT.gov 估计
  assert.deepEqual(sys6010.detail.nctIds, ['NCT06927986', 'NCT07251062'])
  assert.equal(sys6010.source_url, 'https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0901/2026090102960_c.pdf')
  const syh2092 = rows.find((r) => r.id === '1093.HK:syh2092')
  assert.equal(syh2092.milestone_date, '2026-08-31')
  assert.equal(syh2092.indication, '减重') // 「注射液」剂型词让位给真适应症
  assert.deepEqual(syh2092.detail.nctIds, ['NCT07776041'])
})

// ── ⑥ 白名单词族表 ────────────────────────────────────────────────────────────
check('白名单：11 家（6 存量 + 5 新增），词族实测非空、无重复、A+H 去重', () => {
  assert.equal(T12T13_TRIAL_SPONSORS.length, 11)
  const tickers = T12T13_TRIAL_SPONSORS.map((s) => s.ticker)
  assert.equal(new Set(tickers).size, tickers.length)
  assert.ok(!tickers.includes('1276.HK'), '恒瑞 H 股与 600276.SS 同主体，不得重复')
  assert.ok(!tickers.includes('2315.HK'), 'Biocytogen 实测 0 命中，本批不进白名单')
  for (const s of T12T13_TRIAL_SPONSORS) {
    assert.ok(s.sponsor, `${s.ticker} 缺 sponsor`)
    assert.ok(['T12', 'T13'].includes(s.template), `${s.ticker} template=${s.template}`)
    assert.ok(Number(s.familyTotalCount) > 0, `${s.ticker} familyTotalCount`)
    if (s.ticker !== '3320.HK') assert.ok(s.sponsorFamily?.length > 0, `${s.ticker} 词族空`)
  }
  assert.equal(T12T13_TRIAL_SPONSORS.find((s) => s.ticker === '1093.HK').familyTotalCount, 365)
  assert.equal(T12T13_TRIAL_SPONSORS.find((s) => s.ticker === '9926.HK').familyTotalCount, 184)
  assert.equal(T12T13_TRIAL_SPONSORS.find((s) => s.ticker === '688506.SS').familyTotalCount, 135)
})

check('无代码前缀的公司（3320.HK/688363.SS）：不产行、不抛错', () => {
  const blank = T12T13_TRIAL_SPONSORS.find((s) => s.ticker === '3320.HK')
  const { rows } = buildCompanyRows({
    studies: [ctStudy({ nct: 'NCT1', title: 'A Study of Something', interventions: ['Some Drug'] })],
    events: [{ id: 'e', date: '2026-01-01', title: '华润医药发布中期业绩', urls: [] }],
    entry: blank, asOf: ASOF,
  })
  assert.equal(rows.length, 0)
})

check('白名单选择器：--tickers 过滤', () => {
  assert.equal(selectWhitelist(['1093.HK']).length, 1)
  assert.equal(selectWhitelist(['1093.HK'])[0].ticker, '1093.HK')
  assert.equal(selectWhitelist(null).length, 11)
})

check('readCompanyEvents：从规范化表读标题 + URL 真源', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE events (id TEXT PRIMARY KEY, date TEXT, title TEXT);
           CREATE TABLE event_entities (event_id TEXT, entity_ref TEXT);
           CREATE TABLE event_sources (event_id TEXT, source_id TEXT, url TEXT);`)
  db.prepare(`INSERT INTO events VALUES (?,?,?)`).run('e1', '2026-08-31', 'SYH2092注射液减重I期临床试验在中国启动')
  db.prepare(`INSERT INTO event_entities VALUES (?,?)`).run('e1', '1093.HK')
  db.prepare(`INSERT INTO event_sources VALUES (?,?,?)`).run('e1', 's1', 'https://example.com/a.pdf')
  db.prepare(`INSERT INTO event_sources VALUES (?,?,?)`).run('e1', 's2', '')
  const out = readCompanyEvents(db, '1093.HK')
  assert.equal(out.length, 1)
  assert.deepEqual(out[0].urls, ['https://example.com/a.pdf'])
})

await Promise.all(pending)
console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
