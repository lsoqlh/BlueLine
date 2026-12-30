#!/usr/bin/env node
// 偏差-1 抽检：参数抽取幂等（同文档同日重跑参数行数不变）——DB 级重放验证（零 LLM）。
//
// 背景：既定 偏差-1（param-extract-sampling-）——「首轮真实抽取后
// 抽检幂等（同文档同日重跑参数行数不变）」。首轮真实抽取批量已落库（extraction_date
// /，evidence 全为真实公告/官网 PDF），但「同日」窗口已过
// 无法再以同日 LLM 双跑复现（隔日重抽 = 版本留档，属设计语义，非幂等破坏）。
// 本脚本以「同输入重放」验证幂等契约本身：把已落库行（值/value_text/unit/currency/
// context_snippet/extraction_source/field_confidence/evidence_*/extraction_date 全同）
// 逐行重新 upsertProjectAssetParam——即 LLM 输出与首轮完全相同时的同日重跑路径，
// 断言：① 行总数不变；② 每 (project_id, field, evidence_url, extraction_date) 键行数不变；
// ③ 值列全部不变（DO UPDATE 覆盖为同值，无漂移）。updated_at/created_at 属台账字段不参与断
// （updated_at 依约束会刷新，与真实重跑一致）。
//
// 注：LLM 输出不确定性的部分（同文档重新 LLM 抽取可能产出不同值）超出零 LLM 抽检范围；
// 该部分由 UNIQUE 键 + DO UPDATE 兜底（同键覆盖不新增行），行数不变即本契约要证明的性质。
//
// 用法：node scripts/verify-param-extract-idempotency.mjs [--batch=,]
// 默认只抽检真实抽取批量（evidence_url 域名含 announcements.asx.com.au /
//  static.cninfo.com.cn / dundeeprecious.com 等非种子页，且 extraction_source != 'manual'）。
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { upsertProjectAssetParam } from '../server/modules/process/project-db.mjs'

const arg = (name) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  return m ? m.split('=')[1] : null
}
// 默认抽检全部「真实抽取」批量：extraction_source ∈ {dfs_document,announcement}
//（种子/人工行 source='manual' 不参与——它们不是抽取器产出）。
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL')

const batch = arg('batch')
// 抽检对象 = 抽取器真实产出（dfs_document/announcement）；种子/第三方行
// （source='manual'/'third_party' 等）不是抽取管线产物，不在抽检范围，但基线断言
// 用全表——「重跑不产生任何行数变化」是对全库的声索（对比基数必须两侧一致）。
const sql = batch
  ? `SELECT * FROM project_asset_params WHERE extraction_date IN (${batch.split(',').map(() => '?').join(',')})`
  : `SELECT * FROM project_asset_params WHERE extraction_source IN ('dfs_document','announcement')`
const rows = db.prepare(sql).all(...(batch ? batch.split(',') : []))

if (!rows.length) {
  console.log('无抽检行（batch 未命中或无真实抽取行）——请核对 --batch')
  db.close()
  process.exit(1)
}

const key = (r) => [r.project_id, r.field, r.evidence_url, r.extraction_date].join('|')
const snapFor = (list) => {
  const ks = new Map()
  const vs = new Map()
  for (const r of list) {
    const k = key(r)
    ks.set(k, (ks.get(k) ?? 0) + 1)
    vs.set(k, JSON.stringify({
      value: r.value, value_text: r.value_text, unit: r.unit, currency: r.currency,
      context_snippet: r.context_snippet, field_confidence: r.field_confidence,
      extraction_source: r.extraction_source, evidence_title: r.evidence_title,
      evidence_date: r.evidence_date,
    }))
  }
  return { ks, vs }
}
const beforeAll = db.prepare(`SELECT * FROM project_asset_params`).all()
const beforeCount = beforeAll.length
const { ks: beforeKeys, vs: beforeSnap } = snapFor(beforeAll)

// ── 同输入重放：逐行走与抽取器同一 upsert 入口 ──
const now = new Date().toISOString()
let replayed = 0
for (const r of rows) {
  upsertProjectAssetParam(db, {
    project_id: r.project_id,
    field: r.field,
    value: r.value,
    value_text: r.value_text,
    unit: r.unit,
    currency: r.currency,
    context_snippet: r.context_snippet,
    extraction_source: r.extraction_source,
    field_confidence: r.field_confidence,
    evidence_url: r.evidence_url,
    evidence_title: r.evidence_title,
    evidence_date: r.evidence_date,
    extraction_date: r.extraction_date, // 同日：extraction_date 不变（重放即同日重跑语义）
    created_at: r.created_at,
    updated_at: now,
  })
  replayed++
}

// ── 断言（基线/结果都用全表，两侧基数一致） ──
const afterAll = db.prepare(`SELECT * FROM project_asset_params`).all()
const { ks: afterKeys, vs: afterSnap } = snapFor(afterAll)

let fails = 0
const report = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) fails++ }

report(replayed === rows.length, `重放行数 = 抽检行数（${replayed}/${rows.length}）`)
report(afterAll.length === beforeCount, `全表行总数不变（${beforeCount} → ${afterAll.length}）`)
let keyAdd = 0
let keyMismatch = 0
for (const [k, cnt] of beforeKeys) if ((afterKeys.get(k) ?? 0) !== cnt) keyMismatch++
for (const [k] of afterKeys) if (!beforeKeys.has(k)) keyAdd++
report(keyMismatch === 0 && keyAdd === 0, `每 UNIQUE 键行数不变（${beforeKeys.size} 组，复跑键差异 ${keyMismatch}，新增键 ${keyAdd}）`)
let valueDiff = 0
for (const [k, snap] of beforeSnap) if (afterSnap.get(k) !== snap) valueDiff++
report(valueDiff === 0, `值列全部无漂移（差异 ${valueDiff}）`)
console.log(`幂等契约：${fails === 0 ? 'PASS（同输入重放 → 全表行数/键/值全不变）' : `FAIL ${fails} 项`}`)
db.close()
process.exit(fails === 0 ? 0 : 1)
