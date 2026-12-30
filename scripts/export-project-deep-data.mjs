#!/usr/bin/env node
// 深研数据导出契约（②）CLI：报告层接口 + 契约校验。
//   导出（exportProjectDeepData，project-db.mjs）：每条数值行带 {value, currency, as_of,
//   source} + evidence 三元 {url, title, date}；三元缺任一 → value:null + verified:false
//   （诚实：报告层绝不输出点不开的数字）。币种：按 reportBaseCurrencyFor 统一到报告基准币
//   （FX 0.709 USD↔AUD 已登记；未登记对保持原币 converted:false+fx:null）。
//   版本：权威行 = 库内标记（applyParamVersionAuthority）优先，未标记回退判定序实时计算。
// 校验（--verify，默认开）：全导出行缺 URL 行数=0 为达标；>0 打印例外清单（报告层应
//   对例外行诚实省略）。
// 用法：
//   node scripts/export-project-deep-data.mjs --tickers=ARU.AX,BHP.AX            # 导出+校验（零写）
//   node scripts/export-project-deep-data.mjs --tickers=ARU.AX --apply-authority # 先跑版本权威标记再导出
//   node scripts/export-project-deep-data.mjs                                     # 全部分project的公司
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import {
  exportProjectDeepData, applyParamVersionAuthority,
} from '../server/modules/process/project-db.mjs'

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000')

const tickersArg = process.argv.find((a) => a.startsWith('--tickers='))
const TICKERS = (tickersArg ? tickersArg.split('=')[1] : '')
  .split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
const applyAuthority = process.argv.includes('--apply-authority')

let tickers = TICKERS
if (!tickers.length) {
  tickers = db.prepare(`SELECT DISTINCT company_ref FROM project_assets ORDER BY company_ref`).all()
    .map((r) => r.company_ref)
}
if (applyAuthority) {
  const projects = db.prepare(`SELECT project_id FROM project_assets ORDER BY project_id`).all()
  let n = 0
  for (const p of projects) n += applyParamVersionAuthority(db, p.project_id)
  console.log(`[export-deep] --apply-authority：${projects.length} 项目跑完，权威标记 ${n} 字段（幂等）`)
}

for (const t of tickers) {
  const out = exportProjectDeepData(db, t)
  const missing = out.missing_evidence
  const nRows = out.projects.reduce((s, p) => s + p.params.length, 0)
  const nVerified = out.projects.reduce((s, p) => s + p.params.filter((r) => r.verified).length, 0)
  console.log(`\n[export-deep] ${out.ticker}（基准币 ${out.base_currency ?? '未定（保持原币）'}）— 项目 ${out.projects.length}，参数行 ${nRows}（verified ${nVerified}），缺 evidence 三元 ${missing.length}`)
  for (const p of out.projects) {
    console.log(`  [项目] ${p.project_id} ${p.asset_name}（${p.commodity_ref}; ${p.stage}）scenarios=${p.scenarios.rows} 行（schema-only）`)
    const caps = ['dfs_npv', 'dfs_irr', 'dfs_capex_initial', 'dfs_aisc', 'resource_treo_pct', 'ndpr_pct_of_treo', 'aisc_full_cost_kg', 'plant_capacity_tpa', 'wpa_capacity_tpa', 'annual_output_amt', 'cash_cost_usd_unit']
    for (const c of caps) {
      const r = p.params.find((x) => x.field === c)
      if (!r) continue
      console.log(`    ${c}: value=${r.value}${r.value_text ? `（${String(r.value_text).slice(0, 40)}…）` : ''} ${r.unit ?? ''} ${r.currency ?? ''} asOf=${r.as_of} src=${r.source} verified=${r.verified}` +
        `${r.converted ? ` fx=${r.fx?.rate}` : ''} ← ${(r.evidence?.url ?? 'NO-URL').slice(0, 64)}`)
    }
    const unverifiedRows = p.params.filter((r) => !r.verified)
    for (const r of unverifiedRows) console.log(`    ⚠ 缺三元: ${r.field} value=${r.value} ${(r.evidence?.url ?? '').slice(0, 64)}`)
  }
  if (missing.length) {
    console.log(`  [契约不达标] 例外清单（${missing.length} 行，报告层须诚实省略）：`)
    for (const m of missing) console.log(`    - ${m.project_id} ${m.field}`)
  } else {
    console.log(`  [契约达标] 0 行缺 evidence 三元`)
  }
}

db.close()
process.exit(0)
