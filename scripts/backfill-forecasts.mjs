#!/usr/bin/env node
// 预测补全脚本：清空历史预测后，按新策略（可证伪 prompt + 事件数≥5 门槛）重新生成。
// 绕开 cron（cron 每轮还夹带 datapro 日刷/晨报等慢任务，forecast 反而被拖住）。
// 只做 topic 预测（个股量化涨跌预测依赖行情快照，留给 cron 的 stock 分支）。
// 幂等：已生成过预测的专题跳过。
//
// 用法：
//   node scripts/backfill-forecasts.mjs                     # dry-run 看有多少待补
//   node scripts/backfill-forecasts.mjs --yes --limit=20    # 生成前 20 个专题的预测
//   node scripts/backfill-forecasts.mjs --yes --limit=0     # 全部（127 个，约 ¥2-4）
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { llmJSON } from '../server/shared/llm.mjs'
import { SYS } from '../server/modules/predict/prompts.mjs'
import { meterToday } from '../server/shared/metering.mjs'
import { ensureSchemaExtras, upsertForecastEvent } from '../server/shared/db/access.mjs'
// 预测正文长度收口与本函数产物同表（forecast_events）→ 与主路径同口径：不复制第三份实现，
// 直接用全站唯一实现 util.clampVisibleText + 同一旋钮 LIMITS.forecast.rationaleMaxChars
// （修订；原为静默 .slice(0,160)）。
import { clampVisibleText } from '../server/modules/process/util.mjs'
import { LIMITS } from '../server/shared/limits.mjs'

const yes = process.argv.includes('--yes')
const arg = (name, dflt) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`))
  return m ? Number(m.split('=')[1]) : dflt
}
const LIMIT = arg('limit', 20)
const CONCURRENCY = Math.max(1, Math.min(20, arg('concurrency', 10))) // 用户定：10 并行，预算充足

const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')
ensureSchemaExtras(db) // 确保 forecast_events 表存在（写 JSON 后要同步落表）

const sha1 = (s) => createHash('sha1').update(String(s)).digest('hex')

// 与 server/index.mjs setStoryForecast 同口径：写完 stories.forecast JSON 后同步 forecast_events 表。
// 全量替换：先删该 story 旧的「未来待验证」event 预测，再 upsert 新的——否则 title 措辞微调会换
// upsert id，旧行残留成永久 pending 孤儿。过期待验证（在 graded 等裁决）与已裁决历史（verdict 非空）不动。
function syncForecastTable(db, storyId, today, events) {
  db.prepare(`DELETE FROM forecast_events WHERE story_id=? AND kind='event' AND pred_type='result' AND verdict IS NULL AND date >= ?`).run(storyId, today)
  for (const e of events) {
    if (!e?.date || !e?.title) continue
    upsertForecastEvent(db, {
      id: sha1(`${storyId}|event|${e.date}|${e.title}`),
      storyId, kind: 'event', predType: 'result',
      date: e.date.slice(0, 10), title: e.title, rationale: e.rationale ?? null,
      confidence: e.confidence ?? null, probability: null, baselinePrice: null,
    })
  }
}

// 满足条件：topic、事件≥5、无预测。按紧急度降序（热点优先）。
const eligible = db.prepare(`
  SELECT s.id, s.title, s.dek, s.tags, s.tickers, s.urgency
  FROM stories s
  WHERE s.kind='topic' AND s.forecast IS NULL
    AND (SELECT COUNT(*) FROM story_events se WHERE se.story_id=s.id) >= 5
  ORDER BY s.urgency DESC, s.id
`).all()

console.log(`待补预测专题：${eligible.length} 个（本次${LIMIT === 0 ? '全部' : '前 ' + LIMIT + ' 个'}）`)
if (!yes) {
  console.log('dry-run：加 --yes 执行。')
  db.close()
  process.exit(0)
}

const targets = LIMIT > 0 ? eligible.slice(0, LIMIT) : eligible

// worker pool：CONCURRENCY 个并发，共享游标，每 worker 处理完一个取下一个。
// llm.mjs 内部已有 DeepSeek(8)+Doubao(8) 并发闸，脚本层 10 并发会被 LLM 闸排队，
// 正好把两个 provider 都打满（预算充足，用户定 10 并行）。
let cursor = 0
let doneCount = 0
async function worker() {
  while (cursor < targets.length) {
    const i = cursor++
    const s = targets[i]
    const events = db.prepare(`
      SELECT e.title, e.summary, e.date FROM story_events se JOIN events e ON e.id=se.event_id
      WHERE se.story_id=? ORDER BY e.date DESC LIMIT 20
    `).all(s.id)
    const recent = events.map((ev) => `- ${String(ev.date).slice(0, 10)} ${ev.title}：${String(ev.summary ?? '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')
    const today = meterToday()
    const tags = JSON.parse(s.tags ?? '[]')
    const tickers = JSON.parse(s.tickers ?? '[]')

    const prompt = `专题：${s.title}\n副标题：${s.dek ?? ''}\n标签：${tags.join('、') || '无'}\n相关股票：${tickers.join(', ') || '无'}\n今天是 ${today}。\n\n已有动态（新→旧）：\n${recent || '（暂无动态）'}\n\n基于以上动态，推测该专题后续最可能发生的具体事件（最多 5 个，可以更少；没有可合理推测的事件就返回空数组）。要求：\n- 全部用简体中文输出（title/rationale 均为中文）\n- 每个事件给出预计发生日期（YYYY-MM-DD，必须晚于 ${today}）、一句话标题、一句推测依据、置信度（high/medium/low）\n- 只推测有现实依据支撑的事件（已宣布的财报/庭审/发射/政策生效日期、明确的计划时间表、强季节性规律等），日期不确定时给最可能的估计，不要编造\n- 【可证伪纪律】每条预测必须具体到能被"发生/未发生"二选一裁决：写"氧化镝两周内突破 210 万/吨"而非"稀土延续强势"，写"XX 公司 Q3 财报预增"而非"XX 板块向好"。没有可量化的具体落点，宁可返回空数组。\n输出 JSON：{"events":[{"date":"YYYY-MM-DD","title":"...","rationale":"...","confidence":"high|medium|low"}]}`

    try {
      const out = await llmJSON(SYS, prompt)
      const list = (Array.isArray(out?.events) ? out.events : [])
        .filter((e) => {
          const d = String(e?.date ?? '').slice(0, 10)
          return /^\d{4}-\d{2}-\d{2}$/.test(d) && +new Date(`${d}T00:00:00Z`) > +new Date(`${today}T00:00:00Z`) && String(e?.title ?? '').trim()
        })
        .map((e) => ({ date: e.date.slice(0, 10), title: String(e.title).trim().slice(0, 80), rationale: clampVisibleText(e?.rationale, LIMITS.forecast.rationaleMaxChars), confidence: e?.confidence ?? 'medium' }))
      const forecast = { at: new Date().toISOString(), events: list }
      db.prepare(`UPDATE stories SET forecast=?, forecast_at=? WHERE id=?`).run(JSON.stringify(forecast), forecast.at, s.id)
      // 补漏：forecast JSON 落库后同步 forecast_events 表（裁决层真源），非致命。
      try { syncForecastTable(db, s.id, today, list) }
      catch (err) { console.log(`[forecast-table] ${s.title.slice(0, 18)} 落表失败（非致命）：${String(err?.message ?? err).slice(0, 80)}`) }
      doneCount++
      const titles = list.map((e) => `${e.date.slice(5)} ${e.title.slice(0, 20)}`).join(' · ')
      console.log(`[${doneCount}/${targets.length}] ${s.title.slice(0, 18)}：${list.length} 条 ${titles || '(空)'}`)
    } catch (err) {
      console.log(`[fail] ${s.title.slice(0, 18)}：${String(err?.message ?? err).slice(0, 80)}`)
    }
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()))

// 更新 savedAt 让 ETag 失效
try { db.prepare(`UPDATE state_info SET value=? WHERE key='savedAt'`).run(new Date().toISOString()) } catch {}

const done = db.prepare(`SELECT COUNT(*) c FROM stories WHERE forecast IS NOT NULL`).get().c
console.log(`\n完成。当前有预测专题：${done} 个`)
db.close()
