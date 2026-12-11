#!/usr/bin/env node
// 港股补零重复实体审计+归并。
//
// 根因：datapro 港股是 5 位（01211.HK）、Yahoo/站内规范是 4 位（1211.HK）。
// access.mjs normalizeTicker 已在写路径把 >4 位数字基的 .HK 剥前导零归一，
// 但历史上漏进来的补零变体会与规范 ticker 共存成两个实体 → 两个 story_id
// （stockStoryId 由 ticker 派生）→ 事件/预测账本拆两半。本脚本审计存量并把
// 「同票不同前导零」这类确定性重复归并（merge-duplicate-tickers.mjs 的泛化版：
// 覆盖其后新增的 forecast_events / stock_market / story_events / entities.forecast 归档）。
//
// 判定口径（保守）：只有数字基剥前导零后相同（如 01211/1211、00939/0939、00358/358）
// 且同挂 .HK 的才归并。跨交易所双重上市（A/H/ADR，如 0857.HK↔601857.SS）绝不合并。
// 拿不准的组只报告不归并。
//
// 归并动作（幂等，dry-run 默认，--yes 落库，执行前 VACUUM INTO 备份）：
//   1. 选主行：ticker 等于 normalizeTicker 规范形态（4 位补零）者优先；否则数据更全
//      （featured/tracked/事件链接/行情行数多）者优先。
//   2. event_entities：副行链接改指主行（INSERT OR IGNORE 防重，再删副行引用）。
//   3. forecast_events：story_id stock-<副> → stock-<主>；主侧同 id 已存在则合并裁决
//      （verdict 副有主无时补抄）后删副行。
//   4. stock_market：副 ticker 的行按 (ticker,kind) 补进主 ticker（已有则保留主侧），
//      随后删实体行时由外键级联清掉副侧（FK ON DELETE CASCADE）。
//   5. story_events：stock slug 副→主（主侧已有同 event 则删副行）。
//      主行无 pending（events 空、无 price）而副行有 → 接管副行 pending。
//   7. name/name_zh/aliases 并集补空缺（已有名不覆盖），删副实体行。
//
// 用法：
//   node scripts/merge-hk-padded-tickers.mjs            # dry-run 审计
//   node scripts/merge-hk-padded-tickers.mjs --yes      # 执行归并
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
const now = new Date().toISOString()
const stockIdOf = (t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`

// ── 审计：找补零变体重复组 ─────────────────────────────────────────────────
const hk = db.prepare(`SELECT ref, ticker, name, name_zh, aliases, featured, tracked FROM entities WHERE ticker LIKE '%.HK'`).all()
const byBase = new Map()
for (const e of hk) {
  const base = e.ticker.replace(/\.HK$/i, '')
  if (!/^\d+$/.test(base)) continue
  const stripped = base.replace(/^0+/, '')
  if (!byBase.has(stripped)) byBase.set(stripped, [])
  byBase.get(stripped).push(e)
}
const groups = [...byBase.values()].filter(l => l.length > 1 && new Set(l.map(e => e.ticker)).size > 1)
console.log(`HK 实体：${hk.length} 个；数字基去前导零后成组 ${byBase.size} 组；补零重复组 ${groups.length} 组`)

const lonePadded = hk.filter(e => /^\d{5,}\.HK$/.test(e.ticker) || /^\d{1,3}\.HK$/.test(e.ticker))
if (lonePadded.length) {
  console.log(`注意：以下 HK ticker 非 4 位规范形（无重复组、不归并，仅报告）：`)
  for (const e of lonePadded) console.log(`  ${e.ticker} (${e.ref})`)
} else {
  console.log('规范形检查：全部 HK ticker 均为 4 位数字基，无游离非规范形')
}

const linkCount = (ref) => db.prepare(`SELECT COUNT(*) c FROM event_entities WHERE entity_ref=?`).get(ref).c
const feCount = (slug) => db.prepare(`SELECT COUNT(*) c FROM forecast_events WHERE story_id=?`).get(slug).c
const smCount = (ticker) => db.prepare(`SELECT COUNT(*) c FROM stock_market WHERE ticker=?`).get(ticker).c

if (yes && groups.length) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-hkmerge-${stamp}`
  db.exec(`VACUUM INTO '${bak}'`)
  console.log(`\n[backup] VACUUM INTO → ${bak.split('/').pop()}`)
}

let mergedGroups = 0
for (const group of groups) {
  const normalized = group[0].ticker.replace(/\.HK$/i, '').replace(/^0+/, '').padStart(4, '0') + '.HK'
  const exact = group.find(e => e.ticker === normalized)
  const canonical = exact ?? [...group].sort((a, b) =>
    (b.featured - a.featured) || (b.tracked - a.tracked) ||
    (linkCount(b.ref) + smCount(b.ticker) - linkCount(a.ref) - smCount(a.ticker)) ||
    a.ticker.localeCompare(b.ticker))[0]
  const dups = group.filter(e => e !== canonical)

  console.log(`\n组：${group.map(e => e.ticker).join(' / ')}`)
  console.log(`  主行 ${canonical.ticker} (${canonical.ref}, name=${canonical.name ?? '—'})${canonical.ticker !== normalized ? '（非 4 位规范形，按数据量选主）' : ''}`)
  for (const d of dups) {
    const oldSid = stockIdOf(d.ref)
    const newSid = stockIdOf(canonical.ref)
    console.log(`  副行 ${d.ticker} (${d.ref})：事件链接 ${linkCount(d.ref)}、预测行 ${feCount(oldSid)}、行情行 ${smCount(d.ticker)}`)
    if (!yes) continue

    // 2. event_entities 改指
    const evIds = db.prepare(`SELECT event_id FROM event_entities WHERE entity_ref=?`).all(d.ref).map(r => r.event_id)
    const insEv = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 0, 'ticker-merge')`)
    for (const evid of evIds) insEv.run(evid, canonical.ref)
    db.prepare(`DELETE FROM event_entities WHERE entity_ref=?`).run(d.ref)

    // 3. forecast_events story_id 迁移：主侧已有同款预测（同 kind/date/title、不同 id）
    //    → 副行是重复账本行，补抄裁决（副有主无）后删副行；否则直接改指主侧。
    const feRows = db.prepare(`SELECT * FROM forecast_events WHERE story_id=?`).all(oldSid)
    for (const r of feRows) {
      const twin = db.prepare(`SELECT id, verdict FROM forecast_events WHERE story_id=? AND kind=? AND date=? AND title=? AND id != ?`)
        .get(newSid, r.kind, r.date, r.title, r.id)
      if (twin) {
        if (r.verdict != null && twin.verdict == null) {
          db.prepare(`UPDATE forecast_events SET verdict=?, verdict_at=?, verdict_note=?, graded_by=? WHERE id=?`)
            .run(r.verdict, r.verdict_at, r.verdict_note, r.graded_by, twin.id)
        }
        db.prepare(`DELETE FROM forecast_events WHERE id=?`).run(r.id)
      } else {
        db.prepare(`UPDATE forecast_events SET story_id=? WHERE id=?`).run(newSid, r.id)
      }
    }

    // 4. stock_market 补进主 ticker（主侧已有同 kind 则保留主侧；副侧随后随实体删除级联清掉）
    const smRows = db.prepare(`SELECT ticker, kind, payload, fetched_at FROM stock_market WHERE ticker=?`).all(d.ticker)
    for (const s of smRows) {
      const has = db.prepare(`SELECT 1 FROM stock_market WHERE ticker=? AND kind=?`).get(canonical.ticker, s.kind)
      if (!has) db.prepare(`INSERT INTO stock_market (ticker, kind, payload, fetched_at) VALUES (?, ?, ?, ?)`)
        .run(canonical.ticker, s.kind, s.payload, s.fetched_at)
    }

    // 5. story_events slug 迁移（个股虚拟 story 一般无行，防御性处理）
    const seRows = db.prepare(`SELECT event_id, is_primary, added_by, added_at FROM story_events WHERE story_id=?`).all(oldSid)
    for (const s of seRows) {
      const has = db.prepare(`SELECT 1 FROM story_events WHERE story_id=? AND event_id=?`).get(newSid, s.event_id)
      if (has) db.prepare(`DELETE FROM story_events WHERE story_id=? AND event_id=?`).run(oldSid, s.event_id)
      else db.prepare(`UPDATE story_events SET story_id=? WHERE story_id=? AND event_id=?`).run(newSid, oldSid, s.event_id)
    }
    const storyRow = db.prepare(`SELECT id FROM stories WHERE id=?`).get(oldSid)
    if (storyRow) { db.prepare(`DELETE FROM stories WHERE id=?`).run(oldSid); console.log(`    删派生重复 story 行 ${oldSid}`) }

    // 6. forecast JSON 归档并入主行
    const parse = (raw) => { try { return JSON.parse(raw ?? '{}') } catch { return {} } }
    const dupFc = parse(db.prepare(`SELECT forecast FROM entities WHERE ref=?`).get(d.ref)?.forecast)
    const canFc = parse(db.prepare(`SELECT forecast FROM entities WHERE ref=?`).get(canonical.ref)?.forecast)
    if (Object.keys(dupFc).length || Object.keys(canFc).length) {
      const merged = { ...canFc }
      for (const k of ['graded', 'priceGraded']) {
        const dupArr = Array.isArray(dupFc[k]) ? dupFc[k] : []
        const canArr = Array.isArray(canFc[k]) ? canFc[k] : []
        const seen = new Set(canArr.map(x => `${x.date}|${x.title}`))
        merged[k] = [...canArr, ...dupArr.filter(x => !seen.has(`${x.date}|${x.title}`))]
      }
      if (!(merged.events ?? []).length && !merged.price && (dupFc.events ?? []).length) merged.events = dupFc.events
      if (!merged.price && dupFc.price) merged.price = dupFc.price
      if (Object.keys(merged).length) db.prepare(`UPDATE entities SET forecast=?, updated_at=? WHERE ref=?`).run(JSON.stringify(merged), now, canonical.ref)
    }

    // 7. 名称并集 + 删副行（主行字段每次重读，防同组多副行时用陈旧值）
    const canRow = db.prepare(`SELECT name, name_zh, aliases FROM entities WHERE ref=?`).get(canonical.ref)
    let oldAli = [], canAli = []
    try { oldAli = JSON.parse(db.prepare(`SELECT aliases FROM entities WHERE ref=?`).get(d.ref)?.aliases ?? '[]') } catch { oldAli = [] }
    try { canAli = JSON.parse(canRow?.aliases ?? '[]') } catch { canAli = [] }
    const mergedAli = [...new Set([...canAli, ...oldAli].filter(Boolean))]
    const name = canRow?.name || d.name || null
    const nameZh = canRow?.name_zh || d.name_zh || null
    db.prepare(`UPDATE entities SET name=?, name_zh=?, aliases=?, updated_at=? WHERE ref=?`)
      .run(name, nameZh, JSON.stringify(mergedAli), now, canonical.ref)
    db.prepare(`DELETE FROM entities WHERE ref=?`).run(d.ref)
    mergedGroups++
    console.log(`  已归并：${d.ticker} → ${canonical.ticker}（事件链接 ${evIds.length} 迁移、预测 ${feRows.length} 行迁移、行情 ${smRows.length} 行迁移）`)
  }
}

// ── 对账 ───────────────────────────────────────────────────────────────────
if (yes && mergedGroups) {
  const remaining = db.prepare(`SELECT COUNT(*) c FROM entities WHERE ticker LIKE '%.HK'`).get().c
  const feTotal = db.prepare(`SELECT COUNT(*) c FROM forecast_events`).get().c
  console.log(`\n[对账] HK 实体数：${hk.length} → ${remaining}`)
  console.log(`[对账] forecast_events 总行数：${feTotal}`)
}
console.log(`\n${yes ? '已写入' : 'dry-run（加 --yes 执行；执行前自动 VACUUM INTO 备份）'}`)
