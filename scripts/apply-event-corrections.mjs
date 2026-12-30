#!/usr/bin/env node
// 事件更正贯穿——**主库写入口，默认 dry-run**。
//
// 语义（红线，改前先读）：
//   · correction 列（events，v30 加列）= 官方更正摘要。**原文数字一律不改**——title/
//     summary/keywords.amounts 保持原报道口径（事实记录），更正只加标记 + 正确值，
//     由前端 badge / 正确金额行呈现（读路径见 access.mjs assembleState / eventDetailFull）。
//   · 只有「机器/日历注入行」允许改 title/summary（srv-div-* 分红日历注入没有「原报道」，
//     数据口径以官方最终为准）；新闻事件行一律只写 correction。
//   · 幂等：目标值与现值逐字段比对，无差异 → unchanged（二次执行零写入）。
//   · 写路径纪律：persistState 的 events upsert 列清单不含 correction → 客户端回传不会
//     覆盖/清空；本脚本是 correction 列的唯一写入方。
//
// 用法：
//   node scripts/apply-event-corrections.mjs            # dry-run（默认，只打印计划）
//   node scripts/apply-event-corrections.mjs --yes      # 执行（主库写；先停 8787 web 进程）
//   node scripts/apply-event-corrections.mjs --json     # 机器可读（配合 --yes）
//   BLUE_LINE_DB=/tmp/copy.sqlite node scripts/apply-event-corrections.mjs --yes   # 副本演练
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatDividendValue } from '../server/modules/process/util.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_PATH = process.env.BLUE_LINE_DB ?? join(__dirname, '../server/blueline.sqlite')

// ── 更正清单（单一真源；新增更正只加行，不改执行逻辑）─────────────────────────
// 每条：id（events PK）/ correction（必填，官方更正摘要）/ title·summary（仅注入行可改）/
// why（依据，人读，不落库）。
export const CORRECTIONS = [
  {
    id: 'srv-stock-000858-sz-1788092130734-34',
    correction: '[已被 2026 中期财报更正：归母净利 87.53 亿元]',
    why: '原报道「上半年净利8.75亿元」（Moomoo 转载，少一位）；五粮液 2026 中期财报法定口径归母净利 87.53 亿元。原文数字不动，更正只加标记。',
  },
  {
    id: 'srv-stock-000858-sz-1788092130736-16',
    correction: '[已被 2026 中期财报更正：归母净利 87.53 亿元]',
    why: '原报道「净利达776亿元」（富途牛牛，小数点位错）；2026 中期财报法定口径归母净利 87.53 亿元。原文数字不动，更正只加标记。',
  },
  {
    // EODHD /div/ 日历值为 1.39（provider 两位小数）；官方 FY26 最终股息
    // 1.3798871 AUD（0.99 USD 等值，支付）。注入行无「原报道」语义
    // 数据口径以官方最终为准：title/summary 改为官方值（显示层 2 位小数 → 1.38）。
    id: 'srv-div-BHP.AX-2026-09-03',
    correction: '[官方最终派息 1.3798871 AUD（0.99 USD 等值，支付日 2026-09-23）；EODHD 日历早期值 1.39 已更正]',
    title: (() => { const v = formatDividendValue(1.3798871); return `必和必拓派息：每股 ${v} AUD，除净日 09-03` })(),
    summary: `必和必拓（BHP.AX）2026-09-03 除净，每股派息 1.3798871 AUD（官方最终口径，0.99 USD 等值），支付日 2026-09-23。`,
    why: 'EODHD /div/ 值 1.39 为两位小数近似；BHP FY26 年报口径最终股息 1.3798871 AUD。显示层 formatDividendValue → 1.38。',
  },
]

/***
 * 应用更正清单（纯 DB 写，幂等）。dryRun=true 时只读比对、零写入。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{dryRun?:boolean,at?:string}} [opts]
 * @returns {{results:Array<{id:string,action:'set'|'unchanged'|'missing',fields:string[],before:object,after:object}>}} */
export function applyEventCorrections(db, opts = {}) {
  const dryRun = opts.dryRun !== false
  const at = opts.at ?? new Date().toISOString()
  // v30 列未迁移（服务尚未重启）时：dry-run 仍可出计划（correction 视为 NULL），
  // 真执行则明确报错——不隐式改 schema（dry-run 保持纯只读）。
  const hasCorrection = db.prepare(`PRAGMA table_info(events)`).all().some((c) => c.name === 'correction')
  if (!hasCorrection && !dryRun) {
    throw new Error('events.correction 列缺失：先重启服务完成 v30 迁移（openDb → ensureSchemaExtras 幂等 ALTER），再执行本脚本')
  }
  const get = db.prepare(hasCorrection
    ? `SELECT id, title, summary, correction FROM events WHERE id = ?`
    : `SELECT id, title, summary, NULL AS correction FROM events WHERE id = ?`)
  const upd = db.prepare(`UPDATE events SET correction = ?, title = ?, summary = ?, updated_at = ? WHERE id = ?`)
  const results = []
  for (const c of CORRECTIONS) {
    const cur = get.get(c.id)
    if (!cur) {
      results.push({ id: c.id, action: 'missing', fields: [], before: null, after: null })
      continue
    }
    const next = {
      correction: c.correction,
      title: c.title ?? cur.title,
      summary: c.summary ?? cur.summary,
    }
    const fields = ['correction', 'title', 'summary'].filter((k) => (cur[k] ?? null) !== (next[k] ?? null))
    if (!fields.length) {
      results.push({ id: c.id, action: 'unchanged', fields, before: cur, after: next })
      continue
    }
    if (!dryRun) upd.run(next.correction, next.title, next.summary, at, c.id)
    results.push({ id: c.id, action: 'set', fields, before: cur, after: next })
  }
  return { results, dryRun, at, schemaPending: !hasCorrection }
}

// ── CLI ──────────────────────────────────────────────────────────────────────
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const yes = process.argv.includes('--yes')
  const asJson = process.argv.includes('--json')
  const db = new DatabaseSync(DB_PATH)
  db.exec('PRAGMA busy_timeout=15000;')
  const out = applyEventCorrections(db, { dryRun: !yes })
  db.close()
  if (asJson) {
    console.log(JSON.stringify({ db: DB_PATH, ...out }, null, 2))
  } else {
    console.log(`事件更正贯穿（${yes ? '执行' : 'dry-run'}）· 库：${DB_PATH}`)
    if (out.schemaPending) console.log('  ⚠ events.correction 列未迁移（服务尚未重启）——dry-run 计划仍有效；执行前先重启服务或部署')
    for (const r of out.results) {
      const why = CORRECTIONS.find((c) => c.id === r.id)?.why ?? ''
      if (r.action === 'missing') console.log(`  MISS  ${r.id}（库内无此事件，跳过）`)
      else if (r.action === 'unchanged') console.log(`  ok    ${r.id}（已是最新，零写入）`)
      else console.log(`  SET   ${r.id} · 字段[${r.fields.join(',')}]\n        → correction=${r.after.correction}`)
      if (why && r.action === 'set') console.log(`        依据：${why}`)
    }
    if (!yes) console.log('（dry-run：未写库；确认后加 --yes 执行）')
  }
}
