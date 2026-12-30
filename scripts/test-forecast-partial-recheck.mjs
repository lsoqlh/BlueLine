#!/usr/bin/env node
// ci-exempt: 需 DB：读 server/blueline.sqlite 副本的 forecast_events 真实行做部分复检；库不存在时按设计 skip+exit 0 ⇒ 登记进 CI 只会得到空跑步骤（假绿）
// Tier-1 裁决档位 + partial 复评的离线回归测试。
//
// 零真实 LLM（注入假 _llmJSON）、零网络、不碰生产库：把 DB_FILE 复制到临时目录后
// 在副本上插两条合成预测行，验证三个场景的行为契约：
//   ① off       —— 无旋钮：Tier-1 调用不传任何 override（默认行为逐字节不变）、无复评
//   ② modelonly —— 只设 FORECAST_TIER1_MODEL：Tier-1 升档、仍无复评
//   ③ on        —— 加 FORECAST_REVIEW_PARTIAL=1：复评触发、写回 graded_by='llm-recheck'
//                  + note 前缀「[复评 partial→X]」；维持 partial 也落终态标记
//
// 用法：
//   node scripts/test-forecast-partial-recheck.mjs            # 跑全部三场景（各自子进程）
//   node scripts/test-forecast-partial-recheck.mjs --db=/path/to/other.sqlite
//
// 说明：三个场景的旋钮都在 limits.mjs 求值时读 env，故每个场景必须独立进程。
// 依赖本地库存在（读副本）；库不存在时跳过并 exit 0（CI/裸环境不误报）。
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CASE = process.env.__BL_RECHECK_CASE ?? null
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const SRC = dbArg ? dbArg.slice(5) : join(dirname(fileURLToPath(import.meta.url)), '../server/blueline.sqlite')
const TMP = join(tmpdir(), `bl-recheck-test-${process.pid}.sqlite`)
const SID = 'test-recheck-story'

function runCase(mode) {
  // ── 库副本（含 WAL/SHM，保证读到一致快照；只写副本）──
  for (const suf of ['', '-wal', '-shm']) {
    if (existsSync(TMP + suf)) unlinkSync(TMP + suf)
    if (existsSync(SRC + suf)) copyFileSync(SRC + suf, TMP + suf)
  }
  process.env.BLUE_LINE_DB_FILE = TMP
  return (async () => {
    const { gradeStoryPredictions } = await import('../server/pipeline.mjs')
    const { openDb } = await import('../server/shared/db/access.mjs')
    const db = openDb(TMP)

    // 合成两行 pending 预测：标题刻意不含任何 verifier 断言族关键词（V6 无源族，
    // 纯代码不联网），保证 Tier-0 不 settled → 全量走 Tier-1（被假 LLM 接住）。
    db.prepare(`DELETE FROM forecast_events WHERE story_id=?`).run(SID)
    const now = new Date().toISOString()
    const ins = db.prepare(`INSERT INTO forecast_events
      (id, story_id, kind, pred_type, date_sensitivity, date_precision, date, title, rationale, confidence,
       content_value, value_total, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    ins.run('test-recheck-1', SID, 'event', 'result', 'date_sensitive', 'day', '2026-08-01',
      '公司将于下月举办投资者交流活动', '离线测试依据', 'medium', 2, 4, now, now)
    ins.run('test-recheck-2', SID, 'event', 'result', 'date_sensitive', 'day', '2026-08-01',
      '公司计划发布新一代产品系列', '离线测试依据', 'medium', 2, 4, now, now)

    const calls = []
    const fake = async (system, user, onRetry, opts = {}) => {
      calls.push({ model: opts.model, effort: opts.reasoningEffort, recheck: user.includes('待复评预测') })
      if (user.includes('待复评预测')) {
        return { verdicts: [
          { i: 0, status: 'hit', evidenceIndices: [0], note: '复评：活动已举行，结果完全达成 [源:语料]' },
          { i: 1, status: 'partial', evidenceIndices: [0], note: '复评：仍差一步 [源:语料]' },
        ] }
      }
      return { verdicts: [
        { i: 0, status: 'partial', evidenceIndices: [0], note: '初判：有进展未达成 [源:语料]' },
        { i: 1, status: 'partial', evidenceIndices: [0], note: '初判：有进展未达成 2 [源:语料]' },
      ] }
    }
    const story = {
      id: SID, title: '测试专题（离线）', tickers: [],
      events: [{ id: 'ev-t1', date: '2026-08-05', title: '公司举办投资者交流活动', summary: '活动如期举行' }],
    }
    const n = await gradeStoryPredictions(story, { _llmJSON: fake })
    const rows = db.prepare(`SELECT id, verdict, graded_by, verdict_note FROM forecast_events WHERE story_id=? ORDER BY id`).all(SID)
    const row = (id) => rows.find((r) => r.id === id)
    const recheckWrites = rows.filter((r) => r.graded_by === 'llm-recheck')

    let fail = 0
    const check = (name, cond, detail = '') => {
      if (cond) console.log(`  ok    ${name}`)
      else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
    }
    console.log(`\n[${mode}] n=${n} calls=${calls.length} model=${JSON.stringify(calls.map((c) => c.model))} recheckCalls=${calls.filter((c) => c.recheck).length}`)
    if (mode === 'off') {
      check('Tier-1 调用 1 次、无复评调用', calls.length === 1 && !calls[0].recheck)
      check('调用不传 model/reasoningEffort（默认行为零变化）', calls[0].model === undefined && calls[0].effort === undefined)
      check('无 llm-recheck 写回', recheckWrites.length === 0)
      check('两行落 verdict=partial（graded_by=llm）', rows.every((r) => r.verdict === 'partial' && r.graded_by === 'llm'))
    } else if (mode === 'modelonly') {
      check('Tier-1 调用 1 次、带 model override、无复评', calls.length === 1 && calls[0].model === 'deepseek-v4-pro' && !calls[0].recheck)
      check('无 llm-recheck 写回', recheckWrites.length === 0)
    } else {
      check('Tier-1 + 复评共 2 次调用', calls.length === 2 && calls[0].recheck === false && calls[1].recheck === true)
      check('两次调用均带同档 model override', calls.every((c) => c.model === 'deepseek-v4-pro'))
      check('复评 hit 行 verdict=hit / graded_by=llm-recheck', row('test-recheck-1')?.verdict === 'hit' && row('test-recheck-1')?.graded_by === 'llm-recheck')
      check('复评 hit 行 note 前缀 [复评 partial→hit]', /^\[复评 partial→hit\]/.test(row('test-recheck-1')?.verdict_note ?? ''))
      check('维持 partial 行落终态标记（graded_by=llm-recheck）', row('test-recheck-2')?.verdict === 'partial' && row('test-recheck-2')?.graded_by === 'llm-recheck')
      check('维持 partial 行 note 前缀 [复评 partial→partial]', /^\[复评 partial→partial\]/.test(row('test-recheck-2')?.verdict_note ?? ''))
    }
    for (const suf of ['', '-wal', '-shm']) { if (existsSync(TMP + suf)) unlinkSync(TMP + suf) }
    return fail
  })()
}

if (!existsSync(SRC)) {
  console.log(`skip: 本地库不存在（${SRC}），--db= 指定其他库或先建库`)
  process.exit(0)
}

if (CASE) {
  const fail = await runCase(CASE)
  process.exit(fail ? 1 : 0)
}

// 父进程：三个场景各自子进程（旋钮在 limits.mjs 求值时读 env）
const cases = [
  ['off', {}],
  ['modelonly', { FORECAST_TIER1_MODEL: 'deepseek-v4-pro' }],
  ['on', { FORECAST_TIER1_MODEL: 'deepseek-v4-pro', FORECAST_REVIEW_PARTIAL: '1' }],
]
let failed = 0
for (const [mode, env] of cases) {
  const res = spawnSync(process.execPath, [process.argv[1]], {
    env: { ...process.env, ...env, __BL_RECHECK_CASE: mode },
    stdio: 'inherit',
  })
  if (res.status !== 0) failed++
}
console.log(failed ? `\n${failed} 个场景失败` : '\n全部场景通过')
process.exit(failed ? 1 : 0)
