#!/usr/bin/env node
// ci-exempt: 需 DB：拷 server/blueline.sqlite 副本到 $TMPDIR 当数据源，再自起 server 子进程（随机端口）打 /api/state 找 stock story；CI 无该库（gitignored）⇒ 副本为空、必然假红
// 个股分析卡持久化回归。
//
// 实测根因（本脚本 A 段 + B 段同时钉住）：
//   ① /api/story/analysis POST 的落库路径本身正确（fresh 读 + 只回写本 story 的 analysis）；
//   ② 但 `mergeStatePayload`（浏览器 POST /api/state mode=merge 的合并口径）此前对 `analysis`
//      无「较新者优先」保护（forecast 有）——前端 requestForecast/runSweepStory 在本地更新后
//      persistNow 回传**整条 story**（newsStore.tsx 注释「调用方需先 await persistNow」），
//      携带的是浏览器上次同步时的旧 analysis → 服务端刚生成的新卡被旧卡顶回。
//      表现：「POST 200 生成新卡但 /api/state 仍旧 at=旧值」= 分析卡持久化失效。
//   修法：state-store.mjs mergeStatePayload 给 analysis 与 forecast 同族的「.at 较新者优先」。
//
// 覆盖：
//   A 纯函数（零 DB 零网络）：旧入站不覆盖新服务端 / 新入站覆盖旧服务端 / 单侧有值 / 双侧无值不发明键
// B 端到端（tmp 副本库 + 环回 stub LLM + 真实 server/index.mjs）
//     POST 写入 → /api/state 读回 at 与 sections（锚块）→ 直查副本库 → 旧副本 merge 回传后仍为新卡
//
// 红线：零真实 LLM（环回 stub）、零外部网络（子进程 --import fetch 守卫，仅放行 127.0.0.1）、
//       零主库写入（BLUE_LINE_DB_FILE 指向 /tmp 副本，从 server/blueline.sqlite 拷贝；缺库时
//       用合成库兜底）。
//
// 用法：node scripts/test-analysis-persist.mjs
//       node scripts/test-analysis-persist.mjs --db=/path/to/other.sqlite

import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import http from 'node:http'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const SRC_DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')

const TMP = join(tmpdir(), `bl-analysis-persist-${process.pid}`)
mkdirSync(TMP, { recursive: true })
const TMP_DB = join(TMP, 'copy.sqlite')
for (const suf of ['', '-wal', '-shm']) {
  if (existsSync(TMP_DB + suf)) rmSync(TMP_DB + suf)
  if (existsSync(SRC_DB + suf)) copyFileSync(SRC_DB + suf, TMP_DB + suf)
}
if (!existsSync(TMP_DB)) writeFileSync(TMP_DB, '')

let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok    ${name}`)
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── A 纯函数：mergeStatePayload 的 analysis 合并口径 ──────────────────────────
const { mergeStatePayload } = await import(pathToFileURL(join(REPO, 'server/shared/state-store.mjs')).href)
const story = (analysis) => ({
  id: 'stock-test-ax', kind: 'stock', title: '测试公司（TEST.AX）个股动态',
  tickers: ['TEST.AX'], events: [], ...(analysis ? { analysis } : {}),
})
const card = (at, summary) => ({ at, summary, sections: [{ key: 'industry', title: '行业现状', text: summary }] })
const mergeOne = (cur, inc) => mergeStatePayload(
  { stories: [cur], sources: [], meta: {} },
  { stories: [inc], mode: 'merge' },
).stories[0]

console.log('A 纯函数（mergeStatePayload · analysis 较新者优先）')
{
  const cur = story(card('2026-09-09T12:00:00.000Z', '新卡'))
  const inc = story(card('2026-09-04T00:00:00.000Z', '浏览器旧副本'))
  check('A1 入站旧卡不覆盖服务端新卡（P0-A 核心回归）',
    mergeOne(cur, inc).analysis?.summary === '新卡', JSON.stringify(mergeOne(cur, inc).analysis))
  check('A2 入站新卡覆盖服务端旧卡（较新者优先，非「服务端恒赢」）',
    mergeOne(story(card('2026-09-04T00:00:00.000Z', '旧卡')), story(card('2026-09-09T12:00:00.000Z', '新卡'))).analysis?.summary === '新卡')
  check('A3 服务端无卡、入站有卡 → 采用入站（恢复场景）',
    mergeOne(story(null), story(card('2026-09-01T00:00:00.000Z', '唯一卡'))).analysis?.summary === '唯一卡')
  const noAnalysis = mergeOne(story(null), story(null))
  check('A4 双侧无卡 → 合并结果不发明 analysis 键（旧形状不破）',
    !Object.prototype.hasOwnProperty.call(noAnalysis, 'analysis'))
}

// ── B 端到端：真实 server/index.mjs + 环回 stub LLM + /tmp 副本库 ──────────────
console.log('B 端到端（POST /api/story/analysis → /api/state 读回 → 旧副本回传）')

const stub = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const analysis = {
      summary: 'P0A-E2E 分析总评（stub）',
      sections: {
        industry: '行业现状 E2E', competition: '竞争格局 E2E', valueChain: '利润池 E2E',
        coreAsset: '核心资产 E2E', financials: '财务状况 E2E', macro: '地缘敏感性 E2E',
      },
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(analysis) }, finish_reason: 'stop' }], usage: {} }))
  })
})
await new Promise((r) => stub.listen(0, '127.0.0.1', r))
const stubPort = stub.address().port

// 子进程 fetch 守卫：只放行环回（stub LLM + 本站端点），其余一律抛错 → 零外部网络。
const guardPath = join(TMP, 'fetch-guard.mjs')
writeFileSync(guardPath, `
const real = globalThis.fetch
globalThis.fetch = (url, init) => {
  const u = String(url)
  if (u.startsWith('http://127.0.0.1:') || u.startsWith('http://localhost:')) return real(url, init)
  throw new Error('offline test: blocked non-loopback fetch ' + u.slice(0, 80))
}
`)

// 端口：先占位再释放（避开 8787 在飞 dev server）
const port = await new Promise((resolve) => {
  const s = http.createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const env = {
  ...process.env,
  BLUE_LINE_PORT: String(port),
  BLUE_LINE_DB_FILE: TMP_DB,
  BLUE_LINE_PRODUCT_MODE: 'full',
  BLUE_LINE_STATE_LEGACY_MERGE: '1',
  ADMIN_TOKEN: 'e2e-token',
  DEEPSEEK_API_KEY: 'stub-key',
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${stubPort}`,
  DEEPSEEK_MODEL: 'stub-model',
  ARK_API_KEY: '',
  SERVER_CRON_ENABLED: '0',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(guardPath).href}`.trim(),
}
// 独立个股 fixture：tracked entity 会由 assembleState 组装成虚拟 stock story。
// 同时准备事件、信源及两类关联，保证分析 prompt 的 recent/anchors 路径也真实执行。
const FIXTURE_TICKER = 'P0AE2E.AX'
const FIXTURE_STORY_ID = 'stock-p0ae2e-ax'
{
  const { DatabaseSync } = await import('node:sqlite')
  const fixtureDb = new DatabaseSync(TMP_DB)
  const fixtureAt = '2026-09-09T00:00:00.000Z'
  fixtureDb.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;')
  try {
    fixtureDb.prepare(`
      INSERT INTO entities (ref, type, name, name_zh, aliases, ticker, featured, tracked, metadata,
                            status, urgency, query, query_en, started_at, last_refreshed_ms, next_refresh_in, updated_at)
      VALUES (?, 'company', 'P0A E2E Test Co', 'P0A 端到端测试公司', ?, ?, 0, 1, '{"tags":["markets"]}',
              'active', 3, 'P0A 端到端测试公司', 'P0A E2E Test Co', '2026-01-01T00:00:00.000Z', 0, 0, ?)
      ON CONFLICT(ref) DO UPDATE SET
        name=excluded.name, name_zh=excluded.name_zh, aliases=excluded.aliases, ticker=excluded.ticker,
        tracked=1, metadata=excluded.metadata, status='active', urgency=3, query=excluded.query,
        query_en=excluded.query_en, started_at=excluded.started_at, last_refreshed_ms=0,
        next_refresh_in=0, analysis_at=NULL, analysis=NULL, updated_at=excluded.updated_at
    `).run(FIXTURE_TICKER, JSON.stringify(['P0A E2E TEST CO']), FIXTURE_TICKER, fixtureAt)
    fixtureDb.prepare(`
      INSERT INTO sources (id, name, tier, score, note, url)
      VALUES ('p0a-e2e-source', 'P0A E2E Fixture Source', 'official', 100, 'offline fixture', NULL)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, tier=excluded.tier, score=excluded.score,
        note=excluded.note, url=excluded.url
    `).run()
    fixtureDb.prepare(`
      INSERT INTO events (id, date, title, summary, major, enriched, created_at, updated_at)
      VALUES ('p0a-e2e-event', '2026-09-09', 'P0A 端到端测试公司发布年度财务报告',
              '营业收入为 100 万元，净利润为 20 万元。', 0, 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET date=excluded.date, title=excluded.title, summary=excluded.summary,
        major=0, enriched=1, updated_at=excluded.updated_at
    `).run(fixtureAt, fixtureAt)
    fixtureDb.prepare(`
      INSERT INTO event_entities (event_id, entity_ref, mention_count, origin)
      VALUES ('p0a-e2e-event', ?, 1, 'stock-sweep')
      ON CONFLICT(event_id, entity_ref) DO UPDATE SET mention_count=1, origin='stock-sweep'
    `).run(FIXTURE_TICKER)
    fixtureDb.prepare(`
      INSERT INTO event_sources (event_id, source_id, url)
      VALUES ('p0a-e2e-event', 'p0a-e2e-source', NULL)
      ON CONFLICT(event_id, source_id) DO UPDATE SET url=NULL
    `).run()
    fixtureDb.exec('COMMIT;')
  } catch (err) {
    fixtureDb.exec('ROLLBACK;')
    throw err
  } finally {
    fixtureDb.close()
  }
}

const child = spawn(process.execPath, ['server/index.mjs'], { cwd: REPO, env, stdio: ['ignore', 'ignore', 'ignore'] })
const base = `http://127.0.0.1:${port}`
const H = { 'Content-Type': 'application/json', 'x-admin-token': 'e2e-token' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`${base}/api/health`)).ok } catch { up = false }
    if (!up) await sleep(400)
  }
  if (!up) throw new Error('server 未在 24s 内就绪')

  const getStory = async (id) => {
    const j = await (await fetch(`${base}/api/state`, { headers: H })).json()
    return (j.stories ?? []).find((s) => s.id === id)
  }
  const all = (await (await fetch(`${base}/api/state`, { headers: H })).json()).stories ?? []
  const target = all.find((s) => s.id === FIXTURE_STORY_ID)
  if (!target) throw new Error(`临时库 fixture 未组装成 stock story：${FIXTURE_STORY_ID}`)
  const before = target.analysis?.at ?? null

  const pr = await fetch(`${base}/api/story/analysis`, { method: 'POST', headers: H, body: JSON.stringify({ storyId: target.id }) })
  const pj = await pr.json().catch(() => null)
  check('B1 POST /api/story/analysis → 200 且响应带新卡', pr.status === 200 && !!pj?.analysis?.at, `status=${pr.status} err=${pj?.error ?? ''}`)
  const newAt = pj?.analysis?.at ?? null
  check('B2 新卡 at 不同于旧卡（确实生成）', !!newAt && newAt !== before, `before=${before} new=${newAt}`)

  const s1 = await getStory(target.id)
  check('B3 /api/state 读回新卡 at', s1?.analysis?.at === newAt, `got=${s1?.analysis?.at}`)
  check('B4 读回锚块完整（6 节 key/title/text 逐项一致）',
    JSON.stringify((s1?.analysis?.sections ?? []).map((x) => [x.key, x.title, x.text])) === JSON.stringify([
      ['industry', '行业现状', '行业现状 E2E'], ['competition', '竞争格局与优劣势', '竞争格局 E2E'],
      ['valueChain', '上下游与利润池分配', '利润池 E2E'], ['coreAsset', '核心资产风险', '核心资产 E2E'],
      ['financials', '财务状况', '财务状况 E2E'], ['macro', '地缘政治与市场敏感性', '地缘敏感性 E2E'],
    ]), JSON.stringify(s1?.analysis?.sections))
  check('B5 摘要读回一致', s1?.analysis?.summary === 'P0A-E2E 分析总评（stub）')

  // 直查副本库：落库真源（entities.analysis_at / analysis）
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(TMP_DB, { readOnly: true })
  const row = db.prepare(`SELECT analysis_at, analysis FROM entities WHERE ref = ?`).get(String(target.tickers?.[0] ?? ''))
  db.close()
  check('B6 副本库 entities.analysis_at 已落新值', row?.analysis_at === newAt, `db=${row?.analysis_at}`)

  // 模拟浏览器旧副本回传（requestForecast/runSweepStory 的 persistNow 整条 story）
  const stale = { ...s1, analysis: { at: '2000-01-01T00:00:00.000Z', summary: 'STALE-BROWSER-COPY', sections: [] } }
  const mr = await fetch(`${base}/api/state`, { method: 'POST', headers: H, body: JSON.stringify({ mode: 'merge', stories: [stale] }) })
  check('B7 旧副本 merge 回传 → 200', mr.status === 200)
  const s2 = await getStory(target.id)
  check('B8 旧副本回传后 /api/state 仍为新卡（端到端修复验证）',
    s2?.analysis?.at === newAt && s2?.analysis?.summary !== 'STALE-BROWSER-COPY', `got=${s2?.analysis?.at} ${s2?.analysis?.summary}`)
  const db2 = new DatabaseSync(TMP_DB, { readOnly: true })
  const row2 = db2.prepare(`SELECT analysis_at FROM entities WHERE ref = ?`).get(String(target.tickers?.[0] ?? ''))
  db2.close()
  check('B9 旧副本回传后库内仍为新值', row2?.analysis_at === newAt, `db=${row2?.analysis_at}`)
} catch (err) {
  fail++
  console.error(`  FAIL  B 段异常 — ${err?.message ?? err}`)
} finally {
  child.kill()
  stub.close()
  rmSync(TMP, { recursive: true, force: true })
}

console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
