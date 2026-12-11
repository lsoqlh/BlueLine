// persistState 两项写入安全的回归测试。
//
// 背景：这两条都是**只在特定时序下才出现、且不可重建**的写入侧缺陷，靠人工 checklist
// 必然漏掉（本批体检就是从代码读出来、而不是从线上症状发现的）。故各锁一条断言。
//
// ① 读-写窗口期内新建的专题被误删
//      `persistState` 的删除循环原为「凡不在入站 stories 数组里的专题一律 DELETE」，
//      而 `POST /api/state` 是 read-modify-write：读全量 state（实测 assembleState
//      一次 385–410 ms）→ 写回。窗口内 cron 新建/发现的专题既不在读时快照、也不在
//      浏览器入站数组 ⇒ 被判为「用户要删的」而删除，并因
//      `story_events.story_id REFERENCES stories(id) ON DELETE CASCADE`
//      连带销毁时间线关联。修复 = 传入读时基线 `observedStoryIds`，只删
//      「读时确实存在过、且这次没再提交」的专题。
//      本测试断言：**基线外的既有专题被删（功能不变）、窗口期内新建的被留（竞态消除）**。
//
// ② 失败路径把连接留在开事务状态
//      `catch { db.exec('ROLLBACK TO persist_state;') }` —— SQLite 语义下
//      `ROLLBACK TO` **既不关闭事务也不释放 savepoint**（本文件先机验一遍该语义，
//      防止将来有人"凭直觉"改回去）。后果：进程单例连接永久持写锁，后续
//      `mergeStockHistoryBars` 的 BEGIN IMMEDIATE、project-db/portfolio 全抛
//      "cannot start a transaction within a transaction"，只能重启进程恢复。
//      本测试断言：**persistState 失败后 db.isTransaction === false，且下一次写能成功**。
//
// 运行：node scripts/test-persist-state-safety.mjs
import { DatabaseSync } from 'node:sqlite'
import { existsSync, unlinkSync } from 'node:fs'
import { persistState } from '../server/shared/db/access.mjs'

const DBPATH = '/tmp/bl-persist-safety-test.sqlite'
for (const f of [DBPATH, `${DBPATH}-wal`, `${DBPATH}-shm`]) if (existsSync(f)) unlinkSync(f)

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── 夹具：列形状逐字取自生产库 .schema（多余列一并建出，保证与真库同形）──────────
const db = new DatabaseSync(DBPATH)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')
db.exec(`
  CREATE TABLE events (
    id TEXT PRIMARY KEY, date TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
    major INTEGER NOT NULL DEFAULT 0, image_url TEXT, lat REAL, lon REAL, place TEXT,
    from_story_id TEXT, from_story_title TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    enriched INTEGER NOT NULL DEFAULT 0, keywords TEXT, origin TEXT DEFAULT NULL,
    source_quote TEXT, quantities TEXT, correction TEXT
  );
  CREATE TABLE stories (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'topic', title TEXT NOT NULL,
    dek TEXT NOT NULL, status TEXT NOT NULL, urgency INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, primary_tag TEXT,
    tags TEXT NOT NULL DEFAULT '[]', tickers TEXT NOT NULL DEFAULT '[]',
    query TEXT, query_en TEXT, market_primary INTEGER NOT NULL DEFAULT 0,
    image_url TEXT, started_at TEXT, lat REAL, lon REAL, place TEXT,
    forecast_at TEXT, forecast TEXT, last_refreshed_ms INTEGER NOT NULL,
    next_refresh_in INTEGER NOT NULL, updated_by_agent TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE story_events (
    story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    is_primary INTEGER NOT NULL DEFAULT 0, added_by TEXT NOT NULL DEFAULT 'llm',
    added_at TEXT NOT NULL, PRIMARY KEY (story_id, event_id)
  );
  CREATE TABLE sources (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, tier TEXT NOT NULL,
    score INTEGER NOT NULL, note TEXT, url TEXT
  );
  CREATE TABLE event_sources (
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES sources(id), url TEXT,
    PRIMARY KEY (event_id, source_id)
  );
  CREATE TABLE subject_tags (path TEXT PRIMARY KEY, name_zh TEXT NOT NULL, parent TEXT, position INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE event_subject_tags (
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    tag TEXT NOT NULL REFERENCES subject_tags(path),
    is_primary INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (event_id, tag)
  );
  CREATE TABLE entities (
    ref TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, name_zh TEXT, aliases TEXT,
    ticker TEXT UNIQUE, lat REAL, lon REAL, place TEXT,
    featured INTEGER NOT NULL DEFAULT 0, tracked INTEGER NOT NULL DEFAULT 0, metadata TEXT,
    status TEXT, urgency INTEGER, query TEXT, query_en TEXT, started_at TEXT,
    forecast_at TEXT, forecast TEXT, last_refreshed_ms INTEGER NOT NULL DEFAULT 0,
    next_refresh_in INTEGER NOT NULL DEFAULT 0, updated_by_agent TEXT, updated_at TEXT NOT NULL,
    empty_streak INTEGER NOT NULL DEFAULT 0, analysis TEXT, analysis_at TEXT, canonical_ref TEXT
  );
  CREATE TABLE event_entities (
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    entity_ref TEXT NOT NULL REFERENCES entities(ref),
    mention_count INTEGER NOT NULL DEFAULT 1, origin TEXT,
    PRIMARY KEY (event_id, entity_ref)
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- 故意失败用的扳机：置位后任何 sources 写入即抛（persistState 会走到 catch 分支）
  CREATE TABLE test_fail_switch (id INTEGER PRIMARY KEY CHECK (id = 1), fail INTEGER NOT NULL DEFAULT 0);
  INSERT INTO test_fail_switch (id, fail) VALUES (1, 0);
  CREATE TRIGGER test_fail_sources BEFORE INSERT ON sources
  WHEN (SELECT fail FROM test_fail_switch WHERE id = 1) = 1
  BEGIN SELECT RAISE(ABORT, 'injected failure for test'); END;
`)

const story = (id, title = `专题 ${id}`) => ({
  id, kind: 'topic', title, dek: `${title} 摘要`, status: 'active', urgency: 3,
  position: 0, pinned: false, tags: [], tickers: [], lastRefreshed: 0, nextRefreshIn: 3600,
  events: [], forecastAt: null, forecast: null,
})
const evt = (id, title) => ({
  id, date: '2026-09-17', title, summary: `${title} 正文`, major: false,
  imageUrl: null, lat: null, lon: null, place: null, tags: [], tickers: [], sourceIds: [],
})

// ── 基线 ─────────────────────────────────────────────────────────────────────
persistState(db, { stories: [story('s-a'), story('s-b')], sources: [], meta: {} })
const idsOf = () => db.prepare('SELECT id FROM stories ORDER BY id').all().map((r) => r.id)
check('基线：两个专题入库', idsOf().join(',') === 's-a,s-b', idsOf().join(','))

// ── ① 竞态保护 ────────────────────────────────────────────────────────
// 场景：浏览器读到 [s-a, s-b]，只提交 [s-a, s-b]（未删任何）；读-写窗口内 cron 建了 s-cron。
db.prepare(`INSERT INTO stories (id, kind, title, dek, status, urgency, tags, tickers, last_refreshed_ms, next_refresh_in, created_at, updated_at)
            VALUES ('s-cron','topic','cron 新建','d','active',3,'[]','[]',0,3600,'2026-09-17T00:00:00Z','2026-09-17T00:00:00Z')`).run()
check('窗口期：s-cron 已入库（模拟 cron 在建）', idsOf().includes('s-cron'))

// 旧语义（不传基线）会连 s-cron 一起删；新语义（传读时基线）只比对读过的 id。
persistState(db, {
  stories: [story('s-a'), story('s-b')],
  sources: [],
  meta: {},
  observedStoryIds: ['s-a', 's-b'], // ← mergeStatePayload 读到的快照
})
check('修复后：窗口期内新建的 s-cron **未被误删**', idsOf().includes('s-cron'), idsOf().join(','))
check('修复后：入站提交的 s-a/s-b 仍在', idsOf().includes('s-a') && idsOf().includes('s-b'))

// 真删除仍必须生效：用户删掉 s-a（它在基线里、又不在入站数组里）⇒ 必须删。
persistState(db, {
  stories: [story('s-b')],
  sources: [],
  meta: {},
  observedStoryIds: ['s-a', 's-b', 's-cron'],
})
check('修复后：用户真删的 s-a **照常删除**（功能不变）', !idsOf().includes('s-a'), idsOf().join(','))

// 未提供基线 ⇒ 退回原语义（内部调用方一律传全量；行为不变，防回归误伤）
db.prepare(`INSERT INTO stories (id, kind, title, dek, status, urgency, tags, tickers, last_refreshed_ms, next_refresh_in, created_at, updated_at)
            VALUES ('s-cron2','topic','cron2','d','active',3,'[]','[]',0,3600,'2026-09-17T00:00:00Z','2026-09-17T00:00:00Z')`).run()
persistState(db, { stories: [story('s-b')], sources: [], meta: {} })
check('无基线时退回原语义（s-cron/s-cron2 均被删）',
  !idsOf().includes('s-cron') && !idsOf().includes('s-cron2'), idsOf().join(','))

// ── ② 失败路径不毒化连接 ──────────────────────────────────────────────
// 先机验 SQLite 语义本身（防将来有人"凭直觉"把 release 段删掉）
{
  const probe = new DatabaseSync(':memory:')
  probe.exec('CREATE TABLE t(a)')
  probe.exec('SAVEPOINT sp')
  probe.exec('ROLLBACK TO sp')
  const stillOpen = probe.isTransaction === true
  check('前提机验：ROLLBACK TO 后事务仍开着（isTransaction=true）', stillOpen)
  probe.close()
}

check('persistState 成功后不在事务内', db.isTransaction === false)
db.prepare('UPDATE test_fail_switch SET fail=1 WHERE id=1').run()
let threw = false
try {
  persistState(db, { stories: [story('s-b'), story('s-fail')], sources: [{ id: 'src-x', name: 'X' }], meta: {} })
} catch {
  threw = true
}
check('注入失败：persistState 如实抛错（不吞）', threw)
check('★ 失败后连接**不在事务内**（修复前此处为 true ⇒ 连接被毒化）', db.isTransaction === false)

// ★ 这一条才是 的**真实症状**（实测补强）：失败的写路径残留的
// 开事务会**持住库的写锁**，于是**另一个进程**（worker.mjs / 运维脚本 / cron 子进程）
// 的写入被阻塞到 busy_timeout（生产 = 15000 ms）之后报 "database is locked"。
// 本断言用第二个连接模拟那个"另一个进程"，且 busy_timeout 故意设成 200ms 以免拖慢 CI。
// 失败语义：修复前残留写锁 ⇒ 第二连接必抛；修复后应能正常写。
{
  const other = new DatabaseSync(DBPATH)
  other.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=200;')
  let otherWrote = true
  let otherErr = ''
  try {
    other.prepare(`INSERT INTO meta (key, value) VALUES ('other-proc-probe', '1')
                   ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run()
  } catch (err) {
    otherWrote = false
    otherErr = String(err?.message ?? err)
  }
  check('★ 失败后**另一进程仍能写库**（修复前残留写锁 ⇒ database is locked）', otherWrote, otherErr)
  other.close()
}

// 失败批量必须整体回滚：s-fail 不应半途落库
check('失败批次整体回滚（s-fail 未落库）', !idsOf().includes('s-fail'), idsOf().join(','))

// 连接可用性：解除扳机后下一次写必须成功（修复前这里抛
// "cannot start a transaction within a transaction"）
db.prepare('UPDATE test_fail_switch SET fail=0 WHERE id=1').run()
let recovered = true
try {
  persistState(db, { stories: [story('s-b'), story('s-recover')], sources: [{ id: 'src-y', name: 'Y' }], meta: {} })
} catch (err) {
  recovered = false
  console.error(`    （恢复写失败：${err?.message ?? err}）`)
}
check('★ 失败之后连接仍可写（修复前 BEGIN IMMEDIATE 会抛 cannot start a transaction…）', recovered)
check('恢复写的数据已落库', idsOf().includes('s-recover'), idsOf().join(','))

// 宏观写闸拒收事件后，不能再给未落库 events.id 写 story_events（生产外键错误回归）。
// 同批保留一条白样本，证明只是跳过被拒事件，不误伤正常事件与专题。
const gatedStory = story('s-gated')
gatedStory.events = [evt('e-gated-red', '金价涨1%'), evt('e-gated-white', '工业企业利润同比增长')]
let gateError = ''
try {
  persistState(db, { stories: [story('s-b'), gatedStory], sources: [], meta: {} })
} catch (err) {
  gateError = String(err?.message ?? err)
}
check('宏观拒收事件不写孤儿关联，也不让整批保存失败', !gateError, gateError)
check('内容闸批次仍保留专题', idsOf().includes('s-gated'), idsOf().join(','))
check('被拒事件及其关联均未落库',
  !db.prepare(`SELECT 1 ok FROM events WHERE id='e-gated-red'`).get()
  && !db.prepare(`SELECT 1 ok FROM story_events WHERE event_id='e-gated-red'`).get())
check('同批白样本事件与专题关联照常落库',
  !!db.prepare(`SELECT 1 ok FROM events WHERE id='e-gated-white'`).get()
  && !!db.prepare(`SELECT 1 ok FROM story_events WHERE story_id='s-gated' AND event_id='e-gated-white'`).get())

db.close()
for (const f of [DBPATH, `${DBPATH}-wal`, `${DBPATH}-shm`]) if (existsSync(f)) unlinkSync(f)

console.log(failures ? `\nFAIL ❌  ${failures} 条断言未过` : '\nPASS ✅  全部断言通过')
process.exit(failures ? 1 : 0)
