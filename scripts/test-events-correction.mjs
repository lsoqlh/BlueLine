#!/usr/bin/env node
// ci-exempt: 需 DB：从 server/blueline.sqlite 取副本库跑 B/C 段；CI 无该库 ⇒ 按设计打 WARN 跳段（登记进 CI 只剩 A 段 = 空跑）
// events.correction 更正贯穿回归。
//
// 覆盖：
//   A 列迁移（合成内存库）：ensureSchemaExtras 幂等 ALTER——三次调用后 correction 列恰一列、
//     存量行 NULL、重复调用不抛错。
// B 写入 + 读路径（tmp 副本 = 真实库 VACUUM INTO 快照，零主库写入）
//     · applyEventCorrections dry-run 计划 / --yes 应用 / 二次执行零写入（幂等）；
//     · assembleState 透出 correction（两条五粮液更正行）+ 无更正行不发明键；
//     · persistState 回传（客户端整条 story round-trip）不覆盖/不清空 correction；
//     · eventDetailFull 与 assembleState 同口径透出；
// srv-div-BHP.AX-行改为官方最终派息（显示 1.38，不含 1.39）。
//   C 文案一致性：更正文案 = 库内 summary 前缀（#124 已写）逐字同款。
//
// 红线：零网络、零 LLM、零主库写入（副本走 /tmp，源库只读 + VACUUM INTO）。
// 用法：node scripts/test-events-correction.mjs
//       BLUE_LINE_DB=/path/to/other.sqlite node scripts/test-events-correction.mjs
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ensureSchemaExtras, assembleState, persistState, eventDetailFull } from '../server/shared/db/access.mjs'
import { applyEventCorrections, CORRECTIONS } from './apply-event-corrections.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DB = process.env.BLUE_LINE_DB ?? join(REPO, 'server/blueline.sqlite')

let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok    ${name}`)
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── A 列迁移幂等（合成库）────────────────────────────────────────────────────
console.log('A 列迁移（ensureSchemaExtras · 合成内存库）')
{
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE events (id TEXT PRIMARY KEY, date TEXT, title TEXT, summary TEXT, major INTEGER,
    image_url TEXT, lat REAL, lon REAL, place TEXT, from_story_id TEXT, from_story_title TEXT,
    created_at TEXT, updated_at TEXT)`)
  db.prepare(`INSERT INTO events (id, date, title, summary) VALUES ('ev-1', '2026-09-01', 't', 's')`).run()
  ensureSchemaExtras(db)
  ensureSchemaExtras(db)
  ensureSchemaExtras(db)
  const cols = db.prepare(`PRAGMA table_info(events)`).all().map((c) => c.name)
  check('A1 三次 ensureSchemaExtras 后 correction 列恰一列', cols.filter((c) => c === 'correction').length === 1, JSON.stringify(cols))
  check('A2 存量行 correction = NULL（不回填）', db.prepare(`SELECT correction FROM events WHERE id='ev-1'`).get()?.correction === null)
  // 重复调用不抛错已由上面三次调用覆盖（抛错则脚本中断）
  db.close()
}

// ── B 副本：写入 + 读路径 ────────────────────────────────────────────────────
const TMP = mkdtempSync(join(tmpdir(), 'bl-events-correction-'))
const TMP_DB = join(TMP, 'copy.sqlite')
let db = null
try {
  if (existsSync(SRC_DB)) {
    const src = new DatabaseSync(SRC_DB, { readOnly: true })
    src.exec(`VACUUM INTO '${TMP_DB.replace(/'/g, "''")}'`)
    src.close()
  }
} catch (err) {
  console.error(`  WARN  副本制作失败（B 段降级为合成库）：${err.message}`)
}

console.log('B 写入 + 读路径（/tmp 副本）')
if (existsSync(TMP_DB)) {
  db = new DatabaseSync(TMP_DB)
  db.exec('PRAGMA busy_timeout=15000;')
  ensureSchemaExtras(db) // v30 加列（副本模拟部署后首启）
  const ids = CORRECTIONS.map((c) => c.id)
  const stockRows = ids.filter((id) => id.startsWith('srv-stock-000858'))
  const DIV_ID = 'srv-div-BHP.AX-2026-09-03'

  // ── 状态无关化──────────────────────────────────────
  // 本测试 clone 主库**当前**状态，而主库可能已处于「已应用」态（遗留① 已于
  // 实际执行：主库现有 3 行 correction 已写）。旧断言 B1b（dry-run 后仍 NULL）与 B2（apply
  // 后 action='set'）以「未应用」为前提，而 B8 又以「已应用」为前提 → 主库状态一变即假失败
  // （实测报告：B1b/B2 两条）。修法：**先把三条目标行复位到确定的「未应用」态**，再走
  // dry-run → apply → 二次 apply 全流程；无论主库处于哪个状态，断言前提一致，且比原来更强
  // （真实跨越 NULL → 已写 的跃迁，而非只断言终态）。复位只作用于 /tmp 副本（主库零写入）。
  const resetNews = db.prepare(`UPDATE events SET correction = NULL WHERE id = ?`)
  for (const id of stockRows) resetNews.run(id)
  // 分红行为「机器/日历注入行」——脚本会同时改写 title/summary，故连同两字段一起复位到
  // 「EODHD 日历早期值」形态（合成前态：注入行无「原报道」语义，此处按 CORRECTIONS 注释
  // 记载的 provider 口径构造；目的仅是让字段跃迁可断言，值不参与其它断言）。
  db.prepare(`UPDATE events SET correction = NULL, title = ?, summary = ? WHERE id = ?`)
    .run('必和必拓派息：每股 1.39 AUD，除净日 09-03',
      '必和必拓（BHP.AX）2026-09-03 除净，每股派息 1.39 AUD（EODHD 日历口径近似值），支付日 2026-09-23。',
      DIV_ID)
  const resetRow = db.prepare(`SELECT correction, title FROM events WHERE id = ?`).get(DIV_ID)
  check('B0 复位生效（三条 correction 均 NULL + 注入行回到合成前态），跃迁可断言',
    ids.every((id) => (db.prepare(`SELECT correction FROM events WHERE id = ?`).get(id)?.correction ?? null) === null)
    && !!resetRow?.title?.includes('1.39'),
    `div correction=${resetRow?.correction ?? 'n/a'} title=${resetRow?.title ?? 'n/a'}`)

  // B1 dry-run：计划包含清单行，且零写入
  const dry = applyEventCorrections(db, { dryRun: true })
  const dryBy = new Map(dry.results.map((r) => [r.id, r]))
  const present = stockRows.filter((id) => dryBy.get(id)?.action !== 'missing')
  check('B1 dry-run 计划含两条五粮液更正行', present.length === stockRows.length, JSON.stringify(dry.results.map((r) => [r.id, r.action])))
  check('B1b dry-run 零写入（三条目标 correction 全部仍为 NULL）',
    ids.every((id) => (db.prepare(`SELECT correction FROM events WHERE id = ?`).get(id)?.correction ?? null) === null),
    `非空=${ids.filter((id) => (db.prepare(`SELECT correction FROM events WHERE id = ?`).get(id)?.correction ?? null) !== null).join(',')}`)

  // B2 --yes 应用
  const run1 = applyEventCorrections(db, { dryRun: false })
  const setRows = run1.results.filter((r) => r.action === 'set')
  check('B2 应用后两条五粮液行 correction 已写入', present.every((id) => {
    const r = run1.results.find((x) => x.id === id)
    return r?.action === 'set' && r.after.correction === '[已被 2026 中期财报更正：归母净利 87.53 亿元]'
  }), JSON.stringify(run1.results.map((r) => [r.id, r.action])))
  check('B2b 新闻事件行只写 correction（title/summary 未被改）', present.every((id) => {
    const r = run1.results.find((x) => x.id === id)
    return r.before.title === r.after.title && r.before.summary === r.after.summary
  }))
  // B2c 终态断言（状态无关，比 B2 更强）：不论初始态，apply 后**库内实际值**必须 == 清单期望值。
  // 分红行（注入行）额外断言 title/summary 已被脚本改成官方口径（B0 复位保证二者此前不同）。
  {
    const exp = new Map(CORRECTIONS.map((c) => [c.id, c]))
    const rowsNow = new Map(ids.map((id) => [id, db.prepare(`SELECT title, summary, correction FROM events WHERE id = ?`).get(id)]))
    check('B2c 应用后三条终态 = 清单期望值（库内实读，非只看返回值）',
      ids.every((id) => rowsNow.get(id)?.correction === exp.get(id).correction),
      JSON.stringify(ids.map((id) => [id, rowsNow.get(id)?.correction ?? null])))
    const divNow = rowsNow.get(DIV_ID)
    check('B2d 注入行 title/summary 同步为官方口径（1.38 展示 + 精确值 1.3798871）',
      divNow?.title === exp.get(DIV_ID).title && divNow?.summary === exp.get(DIV_ID).summary,
      `title=${divNow?.title ?? null}`)
  }

  // B3 幂等：二次执行零写入
  const run2 = applyEventCorrections(db, { dryRun: false })
  check('B3 二次执行全部 unchanged（幂等零写入）',
    run2.results.filter((r) => r.action === 'set').length === 0,
    JSON.stringify(run2.results.map((r) => [r.id, r.action])))

  // B4/B5 assembleState 透出 / 不发明键
  const state = assembleState(db)
  const allEvents = state.stories.flatMap((s) => s.events ?? [])
  const byId = new Map(allEvents.map((e) => [e.id, e]))
  check('B4 assembleState：两条更正行带 correction + hasCorrection 标记', present.every((id) =>
    byId.get(id)?.correction === '[已被 2026 中期财报更正：归母净利 87.53 亿元]' && byId.get(id)?.hasCorrection === true),
    JSON.stringify(present.map((id) => [byId.get(id)?.correction ?? null, byId.get(id)?.hasCorrection])))
  const plain = allEvents.find((e) => e.id !== 'srv-div-BHP.AX-2026-09-03' && !Object.prototype.hasOwnProperty.call(e, 'correction'))
  check('B5 assembleState：无更正事件不带 correction/hasCorrection 键（default null 不列）',
    !!plain && !Object.prototype.hasOwnProperty.call(plain, 'hasCorrection'), `样本=${plain?.id ?? '无'}`)

  // B6 persistState round-trip 不覆盖 correction
  const stockStory = state.stories.find((s) => (s.events ?? []).some((e) => e.id === present[0]))
  if (stockStory) {
    persistState(db, { stories: [stockStory], sources: [], meta: {} })
    const after = assembleState(db).stories.flatMap((s) => s.events ?? []).find((e) => e.id === present[0])
    check('B6 persistState 回传后 correction 仍在（写路径不覆盖）',
      after?.correction === '[已被 2026 中期财报更正：归母净利 87.53 亿元]', `got=${after?.correction ?? null}`)
  } else {
    check('B6 persistState 回传后 correction 仍在（写路径不覆盖）', false, '副本库未找到含更正事件的 story')
  }

  // B7 eventDetailFull 同口径（返回 { event, sources, stories, context } 包装）
  const det = eventDetailFull(db, present[0])
  check('B7 eventDetailFull 透出 correction', det?.event?.correction === '[已被 2026 中期财报更正：归母净利 87.53 亿元]', `got=${det?.event?.correction ?? null}`)

  // B8 分红行：官方最终口径 + 显示 1.38
  const div = db.prepare(`SELECT title, summary, correction FROM events WHERE id = 'srv-div-BHP.AX-2026-09-03'`).get()
  if (div) {
    check('B8 分红行 title 显示 1.38（官方最终 1.3798871 的 2 位小数展示）',
      div.title.includes('每股 1.38 AUD') && !div.title.includes('1.39'), `title=${div.title}`)
    check('B8b 分红行 summary 保留官方精确值 + correction 记口径来源',
      div.summary.includes('1.3798871') && /1\.39/.test(div.correction ?? ''), `summary=${div.summary} correction=${div.correction}`)
  } else {
    console.error('  WARN  副本库无 srv-div-BHP.AX-2026-09-03 行（跳过 B8）')
  }

  // C 文案一致性：与 #124 已写摘要前缀同款
  const prefRow = db.prepare(`SELECT summary FROM events WHERE id = ?`).get(present[0])
  const prefix = String(prefRow?.summary ?? '').match(/^\[[^\]]+\]/)?.[0] ?? ''
  check('C1 更正文案 = 库内 summary 前缀逐字同款', prefix === '[已被 2026 中期财报更正：归母净利 87.53 亿元]', `prefix=${prefix}`)

  db.close()
} else {
  console.error('  WARN  无可用副本库，B/C 段跳过（源库不存在：' + SRC_DB + '）')
}

rmSync(TMP, { recursive: true, force: true })
console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
