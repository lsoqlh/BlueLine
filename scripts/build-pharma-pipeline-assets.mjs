#!/usr/bin/env node
// 医药管线资产（pipeline_assets）构建脚本 —— 零 LLM 第一版。
// 数据表见 server/shared/db/access.mjs v29。
//
// 数据源：
//   T0 ClinicalTrials.gov API v2（免费无 key，query.spons 片段匹配；纯映射零 LLM）
//   T1 站内事件流（events/event_entities/event_sources：公告标题 + 公告 URL 真源）
// 抽取姿态（红线）：
//   - CT.gov → 纯映射（industry-templates.mjs mapCtStudiesToPipelineAssets）；
//   - 公告 → 确定性规则映射（代码族 + 里程碑关键词 → 枚举），**无片段不落库**（跳过并计数）；
//     LLM 富化（原文片段 → 枚举字段，输出必带 context_snippet + evidence_url）留待下一批，
//     本脚本不调任何 LLM、不新增任何 LLM 依赖；
//   - **不得推断靶点/成功率/竞品**：target/moa 恒 NULL（缺 = NULL + verified='partial'）；
//   - 无 URL 行 source_url=NULL 并在报告标「待补」，不伪造链接。
//
// 幂等：INSERT ... ON CONFLICT(id) DO NOTHING（seed 重跑安全；重复跑不重复烧请求靠 --max-calls
// 与调用方自行控制）；--yes 才写库，默认 dry-run。写 pipeline_assets 旁路表——绝不进 story 视图。
//
// 用法：
//   node scripts/build-pharma-pipeline-assets.mjs                        # dry-run（白名单全量）
//   node scripts/build-pharma-pipeline-assets.mjs --tickers=1093.HK      # 单家
//   node scripts/build-pharma-pipeline-assets.mjs --yes                  # 写库
//   node scripts/build-pharma-pipeline-assets.mjs --db=/tmp/x.sqlite --yes   # 指定库（副本验证）
//   node scripts/build-pharma-pipeline-assets.mjs --print=1093.HK        # 打印行（TSV）
import { pathToFileURL } from 'node:url'
import { openDb } from '../server/shared/db/access.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import {
  T12T13_TRIAL_SPONSORS, mapCtStudiesToPipelineAssets,
  mapAnnouncementEventsToPipelineAssets, mergePipelineAssetRows,
} from '../server/modules/process/industry-templates.mjs'

const CT_API = 'https://clinicaltrials.gov/api/v2/studies'
// 字段短名 + 点路径混用（与 build-company-factors-clinicaltrials.mjs 同口径，另加干预/地点/起始日）
const CT_FIELDS = [
  'NCTId', 'BriefTitle', 'OverallStatus', 'Phase', 'StudyType', 'PrimaryCompletionDate',
  'protocolSection.conditionsModule.conditions',
  'protocolSection.sponsorCollaboratorsModule.leadSponsor.name',
  'protocolSection.armsInterventionsModule.interventions',
  'protocolSection.contactsLocationsModule.locations',
  'protocolSection.statusModule.startDateStruct',
].join(',')
const REQUEST_DELAY_MS = 1200 // ClinicalTrials 限速 ~50 req/min，保守 ≥1.2s/请求

/** CT.gov 单 sponsor 全量拉取（fetchImpl 可注入——测试用假 fetch，零网络）。 */
export async function fetchCtStudies(sponsor, { fetchImpl = fetch, timeoutMs = 60_000, attempts = 2 } = {}) {
  const url = `${CT_API}?query.spons=${encodeURIComponent(sponsor)}&pageSize=1000&countTotal=true&fields=${encodeURIComponent(CT_FIELDS)}&format=json`
  let lastErr = null
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const doc = await res.json()
      if (!Array.isArray(doc?.studies)) throw new Error(`unexpected payload: ${JSON.stringify(doc).slice(0, 120)}`)
      return { studies: doc.studies, totalCount: doc.totalCount ?? doc.studies.length, url }
    } catch (err) {
      lastErr = err
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 3000))
    }
  }
  throw lastErr
}

/** 读该 ticker 的站内事件（标题 + 公告 URL 真源），按日期升序。 */
export function readCompanyEvents(db, ref) {
  const rows = db.prepare(`
    SELECT e.id, e.date, e.title,
           (SELECT group_concat(es.url, char(10)) FROM event_sources es
             WHERE es.event_id = e.id AND es.url IS NOT NULL AND es.url <> '') AS urls
    FROM event_entities ee JOIN events e ON e.id = ee.event_id
    WHERE ee.entity_ref = ? ORDER BY e.date`).all(ref)
  return rows.map((r) => ({
    id: r.id, date: r.date, title: r.title,
    urls: String(r.urls ?? '').split('\n').filter(Boolean),
  }))
}

/** CT.gov + 公告 → 合并后的 pipeline_assets 行（纯函数，零网络零 LLM）。 */
export function buildCompanyRows({ studies = [], events = [], entry, asOf }) {
  const ct = mapCtStudiesToPipelineAssets(studies, entry.ticker, entry, asOf)
  const ann = mapAnnouncementEventsToPipelineAssets(events, entry.ticker, entry, asOf)
  const rows = mergePipelineAssetRows([...ann.rows, ...ct.rows]).filter((r) => r.verified !== '0')
  return { rows, stats: { ctgov: ct.stats, announcement: ann.stats } }
}

/** 幂等写库：INSERT ... ON CONFLICT(id) DO NOTHING（重复跑不覆盖既有行）。返回新增行数。 */
export function writePipelineAssetRows(db, rows) {
  const stmt = db.prepare(`INSERT INTO pipeline_assets
    (id, ref, drug_code, drug_name, target, moa, indication, phase, status, region,
     milestone_date, milestone_type, source_type, source_url, detail, verified, fetched_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING`)
  const nowIso = new Date().toISOString()
  const now = Date.now()
  let inserted = 0
  db.exec('BEGIN')
  try {
    for (const r of rows) {
      const res = stmt.run(
        r.id, r.ref, r.drug_code, r.drug_name, r.target, r.moa, r.indication, r.phase, r.status,
        r.region, r.milestone_date, r.milestone_type, r.source_type, r.source_url,
        JSON.stringify(r.detail ?? {}), r.verified, now, nowIso, nowIso,
      )
      if (res.changes) inserted++
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return inserted
}

export function selectWhitelist(tickers) {
  if (!tickers?.length) return T12T13_TRIAL_SPONSORS
  const want = new Set(tickers)
  return T12T13_TRIAL_SPONSORS.filter((s) => want.has(s.ticker))
}

function fmtRow(r) {
  return [
    r.id, r.phase ?? '-', r.status ?? '-', r.indication ?? '-',
    r.milestone_date ?? '-', r.milestone_type ?? '-', r.region ?? '-',
    r.verified, r.source_url ?? '待补',
  ].join('\t')
}

export async function main(argv = process.argv.slice(2)) {
  const yes = argv.includes('--yes')
  const tickersArg = argv.find((a) => a.startsWith('--tickers='))
  const printArg = argv.find((a) => a.startsWith('--print='))
  const dbArg = argv.find((a) => a.startsWith('--db='))
  const maxCallsArg = argv.find((a) => a.startsWith('--max-calls='))
  const tickers = tickersArg ? tickersArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean) : null
  const printTickers = new Set(printArg ? printArg.split('=')[1].split(',').map((t) => t.trim()).filter(Boolean) : [])
  const mappings = selectWhitelist(tickers)
  const MAX_CALLS = maxCallsArg ? Number(maxCallsArg.split('=')[1]) : mappings.length
  const asOf = new Date().toISOString().slice(0, 10)
  const db = openDb(dbArg ? dbArg.split('=')[1] : DB_FILE)

  console.log(`医药管线资产：白名单 ${mappings.length} 家（--max-calls=${MAX_CALLS}，${yes ? '写入 mode' : 'dry-run（加 --yes 执行）'}）`)
  const stats = { companies: 0, rows: 0, inserted: 0, calls: 0, fail: 0, noCode: 0 }
  for (const entry of mappings) {
    if (stats.calls >= MAX_CALLS) { console.log(`⚠ 达 --max-calls=${MAX_CALLS} 上限，剩余跳过`); break }
    let studies = []
    try {
      const r = await fetchCtStudies(entry.sponsor)
      studies = r.studies
      stats.calls++
    } catch (err) {
      stats.fail++
      console.log(`[${entry.ticker}] CT.gov FAIL：${err.message}（本家仅公告源）`)
    }
    const events = readCompanyEvents(db, entry.ticker)
    const { rows, stats: s } = buildCompanyRows({ studies, events, entry, asOf })
    const inserted = yes ? writePipelineAssetRows(db, rows) : 0
    stats.companies++
    stats.rows += rows.length
    stats.inserted += inserted
    if (!rows.length) stats.noCode++
    console.log(`[${entry.ticker}] sponsor=${entry.sponsor} CT ${studies.length} 条（跳过无代码 ${s.ctgov.skippedNoCode}）｜公告事件 ${s.announcement.events}（无药码跳过 ${s.announcement.skippedNoDrug}，交易 ${s.announcement.dealRows}）→ 资产行 ${rows.length}${yes ? `，新增 ${inserted}` : ''}`)
    if (printTickers.has(entry.ticker)) {
      console.log('id\tphase\tstatus\tindication\tmilestone_date\tmilestone_type\tregion\tverified\tsource_url')
      for (const r of rows) console.log(fmtRow(r))
    }
    await new Promise((r) => setTimeout(r, REQUEST_DELAY_MS))
  }
  console.log(`\n完成：公司 ${stats.companies} / 资产行 ${stats.rows} / 新增 ${stats.inserted} / CT 请求 ${stats.calls} 次 / 失败 ${stats.fail}${yes ? '' : '，dry-run'}`)
  return stats
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err); process.exit(1) })
}
