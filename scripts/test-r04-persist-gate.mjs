// ci-exempt: A8 含本地 server/blueline.sqlite 主库只读探针，需手动运行；不强制进入无库 CI。
// R-04 全局「同日同题」写闸回归测试。
//
// 被测对象：server/shared/db/access.mjs 的 persistState 事务内事件写漏斗 writeEventRow 里新增的
// R-04 写闸——写事件前按 `${date.slice(0,10)}\u0000${title.trim()}` 查 events 表全量内存
// 索引；命中且入站 id 是「本事务前不存在的新 id」⇒ 复用既有 event id（不新建 events 行、
// 不覆盖既有行内容，tickers/companies/tags/sources 并集）；既有 id 直通、未命中照旧。
// 方案与断言来自 S1 只读探针
// A1–A8）与。
//
// 运行：node scripts/test-r04-persist-gate.mjs
//   · 主进程（full 形态）跑 A1–A7 夹具库断言 + A8 主库只读校验/A8 副本调度；
//   · A8 真库副本 roundtrip 由本脚本以 `--a8-child` 子进程在 macro 形态（= 生产形态）跑：
//     只读打开真库 → VACUUM INTO /tmp 副本 → assembleState(副本) → persistState(副本) →
//     断言全库行数/内容摘要/exact-duplicates/账本引用不变、闸日志 0 条（存量零重映射）；
//     再用副本里真实的 exact-duplicates 组做 A8b「真数据孤儿/同日异串复用」探针。
//   · 真库（server/blueline.sqlite）**只以 readOnly:true 打开**，测试期间可能有本地
//     cron/worker 并发写入（非本测试）——本测试不对主库计数做相等断言，只做只读校验
//     + 只读连接不可写机检 + 写库路径全部在 /tmp 的断言。
//
// 环境：A1–A7 用 full 形态（覆盖 tickers→event_entities 并集；macro 形态按既有设计跳过
// 实体链接，与本闸无关）。BLUE_LINE_R04_PERSIST_GATE 默认 1；A5c 显式对比 1/0 两种取值
// 在「无重复」载荷下的全库 dump 逐字节等价。
import { DatabaseSync } from 'node:sqlite'
import { existsSync, unlinkSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WORKSPACE = join(__dirname, '..')
const MAIN_DB = join(WORKSPACE, 'server', 'blueline.sqlite')
const FIXTURE_DB = '/tmp/bl-r04-gate-fixture.sqlite'
const EQ_ON_DB = '/tmp/bl-r04-gate-eq-on.sqlite'
const EQ_OFF_DB = '/tmp/bl-r04-gate-eq-off.sqlite'
const COPY_DB = '/tmp/bl-r04-gate-copy.sqlite'
const A8_MARK = 'R04_A8_RESULT '

// ── 模式：A8 子进程 = macro（生产形态）；主进程 = full（覆盖实体并集写路径）──────────
const IS_A8_CHILD = process.argv.includes('--a8-child')
process.env.BLUE_LINE_PRODUCT_MODE = IS_A8_CHILD ? 'macro' : 'full'
process.env.BLUE_LINE_R04_PERSIST_GATE = '1'
// 动态 import：mode.mjs 在模块求值期读 env，必须先设置再加载 access.mjs。
const access = await import(pathToFileURL(join(WORKSPACE, 'server', 'shared', 'db', 'access.mjs')).href)

if (IS_A8_CHILD) {
  await runA8Child()
} else {
  await runMain()
}

// ═══════════════════════════════════════════════════════════════════════════════
// A8 子进程（macro 形态）：真库 /tmp 副本 roundtrip + 真数据复用探针
// ═══════════════════════════════════════════════════════════════════════════════
async function runA8Child() {
  const { assembleState, persistState } = access
  const { DatabaseSync: DS } = await import('node:sqlite')
  const { createHash: ch } = await import('node:crypto')
  const copyPath = process.env.R04_COPY || COPY_DB
  const db = new DS(copyPath)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')

  const contentDigest = () => {
    const cols = db.prepare(`PRAGMA table_info(events)`).all().map((c) => c.name)
      .filter((c) => c !== 'created_at' && c !== 'updated_at')
    const rows = db.prepare(`SELECT ${cols.join(',')} FROM events`).all()
    const norm = rows.map((r) => JSON.stringify(r)).sort()
    return ch('sha256').update(norm.join('\n')).digest('hex').slice(0, 16)
  }
  const dupGroups = () => db.prepare(`SELECT COUNT(*) AS c FROM (SELECT title, date, COUNT(*) AS n FROM events GROUP BY title, date HAVING n>1)`).get().c
  const forecastRefs = () => {
    const rows = db.prepare(`SELECT evidence_event_ids FROM forecast_events WHERE evidence_event_ids IS NOT NULL AND evidence_event_ids <> ''`).all()
    const exists = db.prepare(`SELECT 1 AS x FROM events WHERE id=?`)
    let refs = 0
    let dangling = 0
    for (const r of rows) {
      let arr
      try { arr = JSON.parse(r.evidence_event_ids) } catch { continue }
      if (!Array.isArray(arr)) continue
      for (const id of arr) { refs++; if (!exists.get(id)) dangling++ }
    }
    return { rows: rows.length, refs, dangling }
  }
  const snapshot = () => ({
    events: db.prepare(`SELECT COUNT(*) AS n FROM events`).get().n,
    stories: db.prepare(`SELECT COUNT(*) AS n FROM stories`).get().n,
    storyEvents: db.prepare(`SELECT COUNT(*) AS n FROM story_events`).get().n,
    eventSources: db.prepare(`SELECT COUNT(*) AS n FROM event_sources`).get().n,
    eventEntities: db.prepare(`SELECT COUNT(*) AS n FROM event_entities`).get().n,
    forecastEvents: db.prepare(`SELECT COUNT(*) AS n FROM forecast_events`).get().n,
    dupGroups: dupGroups(),
    contentDigest: contentDigest(),
    forecastRefs: forecastRefs(),
    quickCheck: db.prepare(`PRAGMA quick_check`).get().quick_check,
  })

  const out = {}
  const before = snapshot()

  // ── A8：全量 roundtrip（assembleState → persistState）。全部入站 id 都是既有 id ⇒
  // 闸必须一次都不重映射（存量零触碰）。 ─────────────────────────────────────────
  const logs = []
  const origLog = console.log
  console.log = (...a) => logs.push(a.join(' '))
  let state
  let res
  let assembleMs = 0
  let persistMs = 0
  try {
    let t = Date.now()
    state = assembleState(db)
    assembleMs = Date.now() - t
    t = Date.now()
    res = persistState(db, state)
    persistMs = Date.now() - t
  } finally {
    console.log = origLog
  }
  const after = snapshot()
  out.roundtrip = {
    assembleMs,
    persistMs,
    storyCount: state.stories.length,
    savedAt: res.savedAt,
    gateLogs: logs.filter((l) => l.includes('[persist-dedupe-cross]')).length,
    allLogs: logs.length,
    before,
    after,
  }

  // ── A8b：用副本里真实的 exact-duplicates/同日同题组做「新 id 同键 ⇒ 复用既有行」探针 ──
  // 选两组：① 最早候选 origin='superseded' 的组（=5 组里新造 2 组的旧副本形态）；
  // ② 同一自然日但完整 date 字符串不同的组（=63 组跨视图表达差异面）。
  const { isMacroRedlineText } = await import(pathToFileURL(join(WORKSPACE, 'server', 'mode.mjs')).href)
  const exactGroups = db.prepare(`SELECT title, date FROM events GROUP BY title, date HAVING COUNT(*)>1 ORDER BY date DESC`).all()
  const supersededGroup = exactGroups.find((g) => {
    const first = db.prepare(`SELECT origin FROM events WHERE title=? AND date=? ORDER BY created_at ASC, rowid ASC LIMIT 1`).get(g.title, g.date)
    return first?.origin === 'superseded' && !isMacroRedlineText(g.title, '')
  })
  const sameDayGroups = db.prepare(`SELECT title, substr(date,1,10) AS d FROM events GROUP BY title, d HAVING COUNT(*)>1 AND COUNT(DISTINCT date)>1 ORDER BY title`).all()
  const sameDayGroup = sameDayGroups.find((g) => !isMacroRedlineText(g.title, ''))
  if (!supersededGroup || !sameDayGroup) {
    process.stdout.write(`${A8_MARK}${JSON.stringify({ ...out, a8b: { skipped: true } })}\n`)
    db.close()
    return
  }
  const earliestOf = (title, day) => db.prepare(`SELECT id, origin, created_at FROM events
      WHERE title=? AND substr(date,1,10)=? ORDER BY created_at ASC, rowid ASC LIMIT 1`).get(title, day)
  const probe1 = earliestOf(supersededGroup.title, String(supersededGroup.date).slice(0, 10))
  const probe2 = earliestOf(sameDayGroup.title, sameDayGroup.d)
  const beforeA8b = snapshot()
  const logsB = []
  const origLogB = console.log
  console.log = (...a) => logsB.push(a.join(' '))
  let rewritten
  try {
    const probeStory = {
      id: 'r04-gate-a8b-probe', kind: 'topic', title: 'R04 A8b 真库探针', dek: '', status: 'active',
      urgency: 3, pinned: false, tags: [], tickers: [], lastRefreshed: 0, nextRefreshIn: 3600,
      events: [
        {
          // 探针 1：与 exact-duplicates 旧副本同 key（同 title + 同 date 前 10 位）
          id: 'srv-r04-a8b-probe-1', date: String(supersededGroup.date), title: supersededGroup.title,
          summary: 'a8b probe 1', major: false, tags: ['r04-a8b-probe'], tickers: [],
          sourceIds: ['r04-a8b-src'], sources: [{ id: 'r04-a8b-src', url: 'https://r04.example/probe' }],
        },
        {
          // 探针 2：同一自然日、date 字符串表达不同的既有组（63 组跨视图同日异串面）
          id: 'srv-r04-a8b-probe-2', date: `${sameDayGroup.d}T12:00:00Z`, title: sameDayGroup.title,
          summary: 'a8b probe 2', major: false, tags: [], tickers: [], sourceIds: [], sources: [],
        },
      ],
    }
    const beforeFirst = db.prepare(`SELECT * FROM events WHERE id=?`).get(probe1.id)
    persistState(db, { stories: [probeStory], sources: [], meta: {}, partialStories: true })
    const afterFirst = db.prepare(`SELECT * FROM events WHERE id=?`).get(probe1.id)
    rewritten = probeStory.events.map((e) => e.id)
    const storyEventIds = db.prepare(`SELECT event_id FROM story_events WHERE story_id='r04-gate-a8b-probe' ORDER BY event_id`).all().map((r) => r.event_id)
    const probe1After = db.prepare(`SELECT origin FROM events WHERE id=?`).get(probe1.id)
    out.a8b = {
      skipped: false,
      probe1Title: supersededGroup.title,
      probe2Title: sameDayGroup.title,
      probe2Day: sameDayGroup.d,
      expected1: probe1.id,
      expected2: probe2.id,
      rewritten,
      storyEventIds,
      gateLogs: logsB.filter((l) => l.includes('[persist-dedupe-cross]')).length,
      probe1OriginBefore: beforeFirst?.origin ?? null,
      probe1OriginAfter: probe1After?.origin ?? null,
      probe1Unchanged: JSON.stringify(beforeFirst) === JSON.stringify(afterFirst),
      before: beforeA8b,
      after: snapshot(),
    }
  } finally {
    console.log = origLogB
  }
  process.stdout.write(`${A8_MARK}${JSON.stringify(out)}\n`)
  db.close()
}

// ═══════════════════════════════════════════════════════════════════════════════
// 主进程：A1–A7 夹具断言 + A5c 关闸等价 + A8 主库只读校验/副本调度
// ═══════════════════════════════════════════════════════════════════════════════
async function runMain() {
  const { persistState } = access
  let failures = 0
  function check(name, cond, detail = '') {
    if (cond) { console.log(`  ok  ${name}`) }
    else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
  }
  const section = (s) => console.log(`\n── ${s} ─────────────────────────────────────`)
  const unlinkDb = (p) => { for (const f of [p, `${p}-wal`, `${p}-shm`]) if (existsSync(f)) unlinkSync(f) }

  // 闸的可观测日志捕获（只捕获、不打印，避免 assemble/persist 噪声混入结论）
  const logs = []
  const gateLogs = []
  const origLog = console.log
  // 捕获 + 转发（保留 section/ok 行可读）。闸日志单独入 gateLogs：不能事后从 logs 过滤，
  // 否则断言名里含 '[persist-dedupe-cross]' 字样的 ok 行会被误计入。
  console.log = (...a) => {
    const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
    logs.push(line)
    if (line.includes('[persist-dedupe-cross]')) gateLogs.push(line)
    origLog(line)
  }
  const gateLines = () => gateLogs

  const FIXTURE_DDL = `
    CREATE TABLE events (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
      major INTEGER NOT NULL DEFAULT 0, image_url TEXT, lat REAL, lon REAL, place TEXT,
      from_story_id TEXT, from_story_title TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      enriched INTEGER NOT NULL DEFAULT 0, keywords TEXT, origin TEXT DEFAULT NULL,
      source_quote TEXT, quantities TEXT, correction TEXT,
      macro_hidden INTEGER NOT NULL DEFAULT 0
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
    -- A7 注入失败扳机：置位后任何 event_sources 写入即抛（此时 events/story_events/tags/
    -- entities 已在本事务内写过 ⇒ 真正检验 SAVEPOINT 回滚，而不是"还没写就失败"）
    CREATE TABLE test_fail_switch (id INTEGER PRIMARY KEY CHECK (id = 1), fail INTEGER NOT NULL DEFAULT 0);
    INSERT INTO test_fail_switch (id, fail) VALUES (1, 0);
    CREATE TRIGGER test_fail_event_sources BEFORE INSERT ON event_sources
    WHEN (SELECT fail FROM test_fail_switch WHERE id = 1) = 1
    BEGIN SELECT RAISE(ABORT, 'injected failure for r04 gate test'); END;
  `

  const setupFixture = (path) => {
    unlinkDb(path)
    const d = new DatabaseSync(path)
    d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;')
    d.exec(FIXTURE_DDL)
    return d
  }
  const seedBase = (d) => {
    const insEvent = d.prepare(`INSERT INTO events (id,date,title,summary,major,image_url,lat,lon,place,
        from_story_id,from_story_title,created_at,updated_at,enriched,keywords,origin,source_quote,quantities,correction,macro_hidden)
      VALUES (@id,@date,@title,@summary,0,NULL,NULL,NULL,NULL,NULL,NULL,@createdAt,@updatedAt,1,NULL,@origin,NULL,NULL,NULL,0)`)
    const raw = [
      { id: 'old-orphan', date: '2026-12-02T03:29:00Z', title: '以军称在加沙南部打死一名哈马斯指挥官',
        summary: '旧副本正文（首写）', createdAt: '2026-12-02T12:02:28.863Z', origin: 'superseded' },
      { id: 'old-plain', date: '2026-12-01', title: '某公司发布三季度财报',
        summary: '原始正文', createdAt: '2026-12-01T00:00:00.000Z', origin: null },
      { id: 'old-union', date: '2026-12-05T02:00:00Z', title: 'Test Corp 宣布回购 10 亿美元',
        summary: '并集旧正文', createdAt: '2026-12-05T00:00:00.000Z', origin: null },
      { id: 'old-rollback', date: '2026-12-07T01:00:00Z', title: '回滚探针旧事件标题',
        summary: '回滚探针旧正文', createdAt: '2026-12-07T00:00:00.000Z', origin: null },
    ]
    for (const r of raw) insEvent.run({ ...r, updatedAt: r.createdAt })
    // 并集面既有证据：旧标签 / 旧信源（带 url）/ 旧实体链接
    d.prepare(`INSERT INTO subject_tags (path, name_zh, parent) VALUES ('macro-old', '旧标签', NULL)`).run()
    d.prepare(`INSERT INTO sources (id, name, tier, score) VALUES ('src-old', '旧源', 'mainstream', 50)`).run()
    d.prepare(`INSERT INTO event_sources (event_id, source_id, url) VALUES ('old-union','src-old','https://old.example/x')`).run()
    d.prepare(`INSERT INTO event_subject_tags (event_id, tag, is_primary) VALUES ('old-union','macro-old',0)`).run()
    for (const [ref, name, nameZh] of [['TEST.AX', 'Test Corp', '测试公司'], ['TEST2.AX', 'Test Two Corp', '测试二公司']]) {
      d.prepare(`INSERT INTO entities (ref,type,name,name_zh,aliases,ticker,featured,tracked,metadata,last_refreshed_ms,next_refresh_in,updated_at)
        VALUES (?, 'company', ?, ?, ?, ?, 0, 1, NULL, 0, 0, '2026-12-01T00:00:00.000Z')`)
        .run(ref, name, nameZh, JSON.stringify([name]), ref)
    }
    d.prepare(`INSERT INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES ('old-union','TEST.AX',1,'evidence')`).run()
  }
  const story = (id, title) => ({
    id, kind: 'topic', title, dek: `${title} 摘要`, status: 'active', urgency: 3, position: 0,
    pinned: false, tags: [], tickers: [], lastRefreshed: 0, nextRefreshIn: 3600, events: [],
    forecastAt: null, forecast: null,
  })
  const evt = (id, date, title, summary) => ({
    id, date, title, summary, major: false, imageUrl: null, lat: null, lon: null, place: null,
    tags: [], tickers: [], sourceIds: [], sources: [],
  })
  const countEvents = (d) => d.prepare(`SELECT COUNT(*) AS n FROM events`).get().n
  const rowOf = (d, id) => d.prepare(`SELECT * FROM events WHERE id=?`).get(id)
  const storyEventIds = (d, sid) => d.prepare(`SELECT event_id FROM story_events WHERE story_id=? ORDER BY event_id`).all(sid).map((r) => r.event_id)
  const partial = (d, st) => persistState(d, { stories: [st], sources: [], meta: {}, partialStories: true })

  try {
    section('夹具：最小同形 schema（生产 DDL 形状）+ 孤儿/superseded/并集面种子')
    const db = setupFixture(FIXTURE_DB)
    seedBase(db)
    const SEED = countEvents(db)
    check('夹具：4 条种子事件入库', SEED === 4, String(SEED))
    check('夹具：old-orphan 是孤儿（无 story_events 且 origin=superseded）',
      rowOf(db, 'old-orphan')?.origin === 'superseded' && storyEventIds(db, 's-x').length === 0)

    // ── A1：同日同题两次写入 ⇒ 1 行（第二次复用首次的 event id）────────────────────
    section('A1 同日同题两次写入 → 1 行（跨两次 persist，新 id 被复用）')
    {
      const t1 = '澳联储维持利率不变 市场押注明年降息'
      const sA = story('s-a', 'A1 专题甲')
      sA.events = [evt('srv-a1-new', '2026-12-03', t1, '第一次正文')]
      partial(db, sA)
      const n1 = countEvents(db)
      check('A1 首次写入：新建 1 行', n1 === SEED + 1, String(n1 - SEED))
      check('A1 首次写入：无复用日志', gateLines().length === 0, gateLines().join(' | '))
      const sB = story('s-b', 'A1 专题乙')
      const eB = evt('srv-a1-dup', '2026-12-03T16:00:00+08:00', t1, '第二次正文')
      sB.events = [eB]
      partial(db, sB)
      check('A1 同日同题第二次写入：不新建 events 行', countEvents(db) === n1, String(countEvents(db) - n1))
      check('A1 第二次：入站事件 id 被原地改写为复用 id', eB.id === 'srv-a1-new', eB.id)
      check('A1 第二次：s-b 的 story_events 指向既有 event id', storyEventIds(db, 's-b').join(',') === 'srv-a1-new', storyEventIds(db, 's-b').join(','))
      check('A1 既有行内容未被覆盖（首写胜）', rowOf(db, 'srv-a1-new')?.summary === '第一次正文')
      check('A1 复用日志 1 条（persist-dedupe-cross 标记）', gateLines().length === 1, String(gateLines().length))
    }

    // ── A1b：同一 persist 本轮同键两个新 id ⇒ 只建 1 行 ──────────────────────────
    section('A1b 同批同键两个新 id → 只建 1 行（批内索引同步）')
    {
      const n0 = countEvents(db)
      const sBatch = story('s-batch', 'A1b 批内专题')
      sBatch.events = [
        evt('srv-batch-1', '2026-12-03', '同批同日同题标题', '批内正文 1'),
        evt('srv-batch-2', '2026-12-03T09:00:00Z', '同批同日同题标题', '批内正文 2'),
      ]
      partial(db, sBatch)
      check('A1b 批内同键：events 只 +1', countEvents(db) === n0 + 1, String(countEvents(db) - n0))
      check('A1b 批内同键：story_events 只 1 行且指向首个 id', storyEventIds(db, 's-batch').join(',') === 'srv-batch-1', storyEventIds(db, 's-batch').join(','))
      check('A1b 批内同键：第二个 id 被改写', sBatch.events[1].id === 'srv-batch-1', sBatch.events[1].id)
      check('A1b 批内同键：复用日志 +1', gateLines().length === 2, String(gateLines().length))
    }

    // ── A2：同日不同题 ⇒ 2 行 ───────────────────────────────────────────────────
    section('A2 同日不同题 → 2 行（键含标题，不许误合并）')
    {
      const n0 = countEvents(db)
      const s2 = story('s-a2', 'A2 专题')
      s2.events = [evt('srv-a2', '2026-12-03', '同日但完全不同的另一条新闻标题', '正文')]
      partial(db, s2)
      check('A2 同日不同题：+1 行（与 A1 行并存）', countEvents(db) === n0 + 1, String(countEvents(db) - n0))
      check('A2 不存在两行合并', rowOf(db, 'srv-a2')?.summary === '正文' && rowOf(db, 'srv-a1-new')?.summary === '第一次正文')
      check('A2 无复用日志', gateLines().length === 2, String(gateLines().length))
    }

    // ── A3：同题不同日 ⇒ 2 行 ───────────────────────────────────────────────────
    section('A3 同题不同日 → 2 行（键含 date.slice(0,10)）')
    {
      const n0 = countEvents(db)
      const t1 = '澳联储维持利率不变 市场押注明年降息'
      const s3 = story('s-a3', 'A3 专题')
      s3.events = [evt('srv-a3', '2026-12-04', t1, '次日正文')]
      partial(db, s3)
      check('A3 同题不同日：+1 行', countEvents(db) === n0 + 1, String(countEvents(db) - n0))
      check('A3 不同日同题未复用同日行', storyEventIds(db, 's-a3').join(',') === 'srv-a3', storyEventIds(db, 's-a3').join(','))
      check('A3 无复用日志', gateLines().length === 2, String(gateLines().length))
    }

    // ── A5：无重复时行为不变（普通新事件 + 既有 id 直通）──────────────────────────
    section('A5 无重复：普通新事件照旧 / 既有 id 直通（存量行不被重映射）')
    {
      const n0 = countEvents(db)
      const s5 = story('s-a5', 'A5 专题')
      s5.events = [evt('srv-a5', '2026-12-06', '无重复的全新事件标题', '全新正文')]
      partial(db, s5)
      const r = rowOf(db, 'srv-a5')
      check('A5a 普通新事件：+1 行', countEvents(db) === n0 + 1, String(countEvents(db) - n0))
      check('A5a 写入列形状不变（title/summary/major/enriched）',
        r?.title === '无重复的全新事件标题' && r?.summary === '全新正文' && r?.major === 0 && r?.enriched === 1,
        JSON.stringify({ title: r?.title, summary: r?.summary, major: r?.major, enriched: r?.enriched }))
      check('A5a 普通新事件：无复用日志', gateLines().length === 2, String(gateLines().length))
      check('A5a 普通新事件：story_events 建链', storyEventIds(db, 's-a5').join(',') === 'srv-a5', storyEventIds(db, 's-a5').join(','))

      const n1 = countEvents(db)
      const s5b = story('s-a5b', 'A5b 专题')
      s5b.events = [evt('old-plain', '2026-12-01', '某公司发布三季度财报', '编辑后的正文（round-trip 更新应生效）')]
      partial(db, s5b)
      check('A5b 既有 id 直通：不新建行', countEvents(db) === n1, String(countEvents(db) - n1))
      check('A5b 既有 id 直通：内容 upsert 语义照旧（summary 被更新）', rowOf(db, 'old-plain')?.summary === '编辑后的正文（round-trip 更新应生效）')
      check('A5b 既有 id 直通：无复用日志（同 id 不判定）', gateLines().length === 2, String(gateLines().length))
      check('A5b 既有 id 直通：story_events 建链', storyEventIds(db, 's-a5b').join(',') === 'old-plain')
    }

    // ── A4：孤儿 / superseded 既有行可见 ⇒ 复用（R-04 核心缺口）─────────────────
    section('A4 孤儿/superseded 既有行 → 复用既有 event id（不新建行、不改存量内容）')
    {
      const n0 = countEvents(db)
      const beforeRow = rowOf(db, 'old-orphan')
      const s4 = story('s-a4', 'A4 专题')
      const e4 = evt('srv-a4-dup', '2026-12-02T16:00:00+08:00', '以军称在加沙南部打死一名哈马斯指挥官', '新副本正文（应被丢弃）')
      s4.events = [e4]
      partial(db, s4)
      const afterRow = rowOf(db, 'old-orphan')
      check('A4 孤儿命中：不新建 events 行', countEvents(db) === n0, String(countEvents(db) - n0))
      check('A4 孤儿命中：入站 id 改写为既有孤儿 id', e4.id === 'old-orphan', e4.id)
      check('A4 孤儿命中：story_events 指向既有孤儿行（原不可见 → 现可达）', storyEventIds(db, 's-a4').join(',') === 'old-orphan', storyEventIds(db, 's-a4').join(','))
      check('A4 存量行内容零改写（summary/date/origin/created_at 全等）',
        JSON.stringify(beforeRow) === JSON.stringify(afterRow))
      check('A4 origin=superseded 标记保留（不清标记、不删行）', afterRow?.origin === 'superseded')
      check('A4 复用日志 +1', gateLines().length === 3, String(gateLines().length))
    }

    // ── A6：sources / tickers（event_entities）/ tags 并集 ──────────────────────
    section('A6 复用分支证据并集：tags / sources / event_entities（新副本证据不丢）')
    {
      const n0 = countEvents(db)
      const s6 = story('s-a6', 'A6 专题')
      const e6 = evt('srv-a6-dup', '2026-12-05T10:00:00+08:00', 'Test Corp 宣布回购 10 亿美元',
        'Test Corp 与 Test Two Corp 联合宣布回购')
      e6.tags = ['macro-new']
      e6.tickers = ['TEST.AX', 'TEST2.AX']
      e6.sourceIds = ['src-new']
      e6.sources = [{ id: 'src-new', url: 'https://new.example/y' }]
      s6.events = [e6]
      partial(db, s6)
      check('A6 并集：不新建 events 行', countEvents(db) === n0, String(countEvents(db) - n0))
      check('A6 并集：入站 id 改写为 old-union', e6.id === 'old-union', e6.id)
      const tags = db.prepare(`SELECT tag FROM event_subject_tags WHERE event_id='old-union' ORDER BY tag`).all().map((r) => r.tag)
      check('A6 tags 并集（旧 macro-old + 新 macro-new）', tags.join(',') === 'macro-new,macro-old', tags.join(','))
      const srcs = db.prepare(`SELECT source_id, url FROM event_sources WHERE event_id='old-union' ORDER BY source_id`).all()
      check('A6 sources 并集（旧 src-old 保留原 url + 新 src-new）',
        srcs.map((s) => `${s.source_id}=${s.url}`).join(';') === 'src-new=https://new.example/y;src-old=https://old.example/x',
        srcs.map((s) => `${s.source_id}=${s.url}`).join(';'))
      const ents = db.prepare(`SELECT entity_ref FROM event_entities WHERE event_id='old-union' ORDER BY entity_ref`).all().map((r) => r.entity_ref)
      check('A6 tickers 并集（既有 TEST.AX + 新副本 TEST2.AX）', ents.join(',') === 'TEST.AX,TEST2.AX', ents.join(','))
      check('A6 既有行内容首写胜（summary 未被新副本覆盖）', rowOf(db, 'old-union')?.summary === '并集旧正文')
      check('A6 复用日志 +1', gateLines().length === 4, String(gateLines().length))
    }

    // ── A7：事务失败整体回滚（事件已写后注入失败）+ 连接不毒化 ──────────────────
    section('A7 事务失败回滚：已写事件/链接全部撤销，连接可继续写')
    {
      const n0 = countEvents(db)
      const linkCount = () => db.prepare(`SELECT COUNT(*) AS n FROM story_events`).get().n
      const l0 = linkCount()
      db.prepare(`UPDATE test_fail_switch SET fail=1 WHERE id=1`).run()
      let threw = ''
      try {
        const sf = story('s-fail', 'A7 失败专题')
        sf.events = [
          evt('srv-a7-new', '2026-12-08', '回滚探针全新事件标题', '失败批次正文'),
          evt('srv-a7-dup', '2026-12-07T02:00:00Z', '回滚探针旧事件标题', '失败批次复用正文'),
        ]
        sf.events[0].sourceIds = ['src-trigger']
        sf.events[0].sources = [{ id: 'src-trigger', url: 'https://trigger.example/z' }]
        partial(db, sf)
      } catch (err) {
        threw = String(err?.message ?? err)
      }
      db.prepare(`UPDATE test_fail_switch SET fail=0 WHERE id=1`).run()
      check('A7 注入失败：persistState 如实抛错', /injected failure/.test(threw), threw)
      check('A7 失败批次整体回滚：events 行数不变', countEvents(db) === n0, String(countEvents(db) - n0))
      check('A7 失败批次整体回滚：story_events 行数不变', linkCount() === l0, String(linkCount() - l0))
      check('A7 失败批次整体回滚：复用行未被建链', storyEventIds(db, 's-fail').length === 0)
      check('A7 失败批次整体回滚：失败批次来源未残留',
        !db.prepare(`SELECT 1 AS x FROM event_sources WHERE event_id='srv-a7-new'`).get())
      check('A7 失败后连接不在事务内（SAVEPOINT 收尾正确）', db.isTransaction === false)
      let recovered = true
      let recoveredErr = ''
      try {
        const sr = story('s-recover', 'A7 恢复专题')
        sr.events = [evt('srv-a7-recover', '2026-12-08', '回滚探针全新事件标题', '恢复批次正文')]
        partial(db, sr)
      } catch (err) {
        recovered = false
        recoveredErr = String(err?.message ?? err)
      }
      check('A7 失败之后同一连接可继续写', recovered, recoveredErr)
      check('A7 恢复写：事件与链接落库', storyEventIds(db, 's-recover').join(',') === 'srv-a7-recover', storyEventIds(db, 's-recover').join(','))
      check('A7 恢复写：失败批次的半成品事件未复活',
        !db.prepare(`SELECT 1 AS x FROM events WHERE id IN ('srv-a7-new','srv-a7-dup')`).get())
      check('A7 恢复写后事件行数 = 失败前 + 1', countEvents(db) === n0 + 1, String(countEvents(db) - n0))
    }

    db.close()

    // ── A5c：无重复载荷下「闸开/闸关」全库 dump 逐字节等价 ─────────────────────
    section('A5c 无重复载荷：闸开 vs 闸关 全库 dump 等价（逐字不变机检）')
    {
      const TABLES = ['events', 'stories', 'story_events', 'sources', 'event_sources', 'subject_tags',
        'event_subject_tags', 'entities', 'event_entities', 'meta']
      const dumpDigest = (d) => {
        const out = {}
        for (const t of TABLES) {
          const cols = d.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
            .filter((c) => c !== 'created_at' && c !== 'updated_at' && c !== 'added_at')
          out[t] = d.prepare(`SELECT ${cols.join(',')} FROM ${t}`).all()
            .map((r) => JSON.stringify(r)).sort()
        }
        return createHash('sha256').update(JSON.stringify(out)).digest('hex')
      }
      const payload = () => {
        const payloadStory = story('s-eq', 'A5c 等价专题')
        payloadStory.tags = ['macro-eq']
        payloadStory.events = [
          { ...evt('srv-eq-1', '2026-12-09', '闸开闸关等价载荷标题一', '等价正文一'), tags: ['macro-eq-1'], sourceIds: ['src-old'], sources: [{ id: 'src-old', url: 'https://eq.example/1' }] },
          { ...evt('srv-eq-2', '2026-12-09', '闸开闸关等价载荷标题二', '等价正文二') },
        ]
        return { stories: [payloadStory], sources: [], meta: {}, partialStories: true }
      }
      const runWithGate = (path, gate) => {
        const d = setupFixture(path)
        seedBase(d)
        const before = dumpDigest(d)
        process.env.BLUE_LINE_R04_PERSIST_GATE = gate
        const res = persistState(d, payload())
        const after = dumpDigest(d)
        d.close()
        return { before, after, res }
      }
      const on = runWithGate(EQ_ON_DB, '1')
      const off = runWithGate(EQ_OFF_DB, '0')
      process.env.BLUE_LINE_R04_PERSIST_GATE = '1'
      check('A5c 两个夹具起点完全一致', on.before === off.before)
      check('A5c 无重复载荷：闸开/闸关写入后全库 dump 逐字节相同', on.after === off.after, `${on.after} vs ${off.after}`)
      check('A5c 无重复载荷：返回值 linkStats 相同', JSON.stringify(on.res.linkStats) === JSON.stringify(off.res.linkStats),
        `${JSON.stringify(on.res.linkStats)} vs ${JSON.stringify(off.res.linkStats)}`)
      check('A5c 无重复载荷：闸开/闸关均零复用日志', gateLines().length === 4, String(gateLines().length))
    }

    // ── A8：主库只读校验 + VACUUM INTO /tmp 副本 + 子进程（macro）roundtrip ──────
    section('A8 真库只读校验 + /tmp 副本 roundtrip（macro 子进程）+ 真数据复用探针')
    {
      const openMain = () => new DatabaseSync(MAIN_DB, { readOnly: true })
      check('A8 主库文件存在', existsSync(MAIN_DB))
      const mainStatBefore = statSync(MAIN_DB)
      const main1 = openMain()
      const mainCounts = () => ({
        events: main1.prepare(`SELECT COUNT(*) AS n FROM events`).get().n,
        stories: main1.prepare(`SELECT COUNT(*) AS n FROM stories`).get().n,
        storyEvents: main1.prepare(`SELECT COUNT(*) AS n FROM story_events`).get().n,
        forecastEvents: main1.prepare(`SELECT COUNT(*) AS n FROM forecast_events`).get().n,
      })
      const before = mainCounts()
      check('A8 主库只读校验：quick_check=ok', main1.prepare(`PRAGMA quick_check`).get().quick_check === 'ok')
      console.log(`     主库读数（只读）：${JSON.stringify(before)}`)
      let roWrite = ''
      try { main1.exec(`CREATE TABLE r04_readonly_probe (x INTEGER)`) } catch (err) { roWrite = String(err?.message ?? err) }
      check('A8 主库连接只读：写入被 SQLite 拒绝（证明零写入可能）', /readonly|read-only/i.test(roWrite), roWrite)
      // VACUUM INTO 只写目标文件；源库以只读连接读取（不产生主库写事务）
      unlinkDb(COPY_DB)
      main1.exec(`VACUUM INTO '${COPY_DB.replace(/'/g, "''")}'`)
      main1.close()
      check('A8 副本已生成（/tmp 路径）', existsSync(COPY_DB) && COPY_DB.startsWith('/tmp/'))
      const copyDb = new DatabaseSync(COPY_DB, { readOnly: true })
      const copyEvents = copyDb.prepare(`SELECT COUNT(*) AS n FROM events`).get().n
      const copyDup = copyDb.prepare(`SELECT COUNT(*) AS c FROM (SELECT title, date, COUNT(*) AS n FROM events GROUP BY title, date HAVING n>1)`).get().c
      const copyQuick = copyDb.prepare(`PRAGMA quick_check`).get().quick_check
      copyDb.close()
      console.log(`     副本读数：events=${copyEvents} exact-duplicates=${copyDup} 组 quick_check=${copyQuick}`)
      check('A8 副本 events 行数 > 0（真数据副本）', copyEvents > 0, String(copyEvents))
      check('A8 副本 quick_check=ok（VACUUM INTO 副本完整）', copyQuick === 'ok', String(copyQuick))

      // 子进程：macro 形态（=生产）对副本做全量 roundtrip + 真数据复用探针
      const childOut = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--a8-child'], {
        env: { ...process.env, BLUE_LINE_PRODUCT_MODE: 'macro', BLUE_LINE_R04_PERSIST_GATE: '1', R04_COPY: COPY_DB },
        encoding: 'utf8',
        timeout: 240000,
        maxBuffer: 64 * 1024 * 1024,
      })
      const line = childOut.split('\n').find((l) => l.startsWith(A8_MARK))
      check('A8 子进程返回结构化结果', !!line)
      const r = line ? JSON.parse(line.slice(A8_MARK.length)) : null
      if (r) {
        const { before: rtBefore, after: rtAfter, gateLogs, persistMs, assembleMs, storyCount } = r.roundtrip
        console.log(`     roundtrip：assemble=${assembleMs}ms persist=${persistMs}ms stories=${storyCount} 闸日志=${gateLogs}`)
        check('A8 roundtrip 全量写：events 行数不变', rtBefore.events === rtAfter.events, `${rtBefore.events}→${rtAfter.events}`)
        check('A8 roundtrip：stories / story_events 行数不变', rtBefore.stories === rtAfter.stories && rtBefore.storyEvents === rtAfter.storyEvents,
          `${rtBefore.stories}→${rtAfter.stories} / ${rtBefore.storyEvents}→${rtAfter.storyEvents}`)
        check('A8 roundtrip：event_sources / event_entities 行数不变', rtBefore.eventSources === rtAfter.eventSources && rtBefore.eventEntities === rtAfter.eventEntities,
          `${rtBefore.eventSources}→${rtAfter.eventSources} / ${rtBefore.eventEntities}→${rtAfter.eventEntities}`)
        check('A8 roundtrip：forecast_events 行数不变', rtBefore.forecastEvents === rtAfter.forecastEvents)
        check('A8 roundtrip：events 内容摘要不变（除 created_at/updated_at）', rtBefore.contentDigest === rtAfter.contentDigest,
          `${rtBefore.contentDigest} vs ${rtAfter.contentDigest}`)
        check('A8 roundtrip：exact-duplicates 组数不增', rtBefore.dupGroups === rtAfter.dupGroups, `${rtBefore.dupGroups}→${rtAfter.dupGroups}`)
        check('A8 roundtrip：exact-duplicates 仍为现有存量（5 组）', rtAfter.dupGroups === 5, String(rtAfter.dupGroups))
        check('A8 roundtrip：账本 evidence_event_ids 引用数不变、悬空数不增',
          rtBefore.forecastRefs.refs === rtAfter.forecastRefs.refs && rtBefore.forecastRefs.dangling === rtAfter.forecastRefs.dangling,
          `${JSON.stringify(rtBefore.forecastRefs)}→${JSON.stringify(rtAfter.forecastRefs)}`)
        console.log(`     账本引用（副本实测，悬空为存量）：${JSON.stringify(rtAfter.forecastRefs)}`)
        check('A8 roundtrip：quick_check=ok', rtAfter.quickCheck === 'ok')
        check('★ A8 roundtrip：闸日志 0 条（存量 id 全部直通、零重映射）', gateLogs === 0, String(gateLogs))

        const b = r.a8b
        if (b?.skipped) {
          check('A8b 真数据探针可用', false, '副本内无符合探针条件的同日同题组')
        } else {
          console.log(`     A8b 探针：①「${b.probe1Title}」（earliest=${b.expected1}，origin=${b.probe1OriginBefore}） ②「${b.probe2Title}」(同日=${b.probe2Day})`)
          check('A8b 真数据：不新建 events 行', b.before.events === b.after.events, `${b.before.events}→${b.after.events}`)
          check('A8b 真数据：入站新 id 改写为既有最早行 id', b.rewritten[0] === b.expected1 && b.rewritten[1] === b.expected2,
            `${b.rewritten} vs ${[b.expected1, b.expected2]}`)
          const gotLinks = [...new Set(b.storyEventIds)].sort().join(',')
          const wantLinks = [...new Set([b.expected1, b.expected2])].sort().join(',')
          check('A8b 真数据：story_events 指向既有行', gotLinks === wantLinks, `${gotLinks} vs ${wantLinks}`)
          check('A8b 真数据：复用日志 2 条', b.gateLogs === 2, String(b.gateLogs))
          check('A8b 真数据：既有 superseded 行内容零改写（首写胜/不清标记）',
            b.probe1Unchanged && b.probe1OriginBefore === b.probe1OriginAfter, `${b.probe1OriginBefore}→${b.probe1OriginAfter}`)
          check('A8b 真数据：exact-duplicates 组数不增', b.before.dupGroups === b.after.dupGroups, `${b.before.dupGroups}→${b.after.dupGroups}`)
          check('A8b 真数据：events 内容摘要不变', b.before.contentDigest === b.after.contentDigest)
        }
      }

      const main2 = openMain()
      const after = {
        events: main2.prepare(`SELECT COUNT(*) AS n FROM events`).get().n,
        stories: main2.prepare(`SELECT COUNT(*) AS n FROM stories`).get().n,
        storyEvents: main2.prepare(`SELECT COUNT(*) AS n FROM story_events`).get().n,
        forecastEvents: main2.prepare(`SELECT COUNT(*) AS n FROM forecast_events`).get().n,
      }
      check('A8 主库测试后 quick_check=ok', main2.prepare(`PRAGMA quick_check`).get().quick_check === 'ok')
      main2.close()
      const mainStatAfter = statSync(MAIN_DB)
      console.log(`     主库读数（测试后只读）：${JSON.stringify(after)}；文件 mtime ${mainStatBefore.mtimeMs}→${mainStatAfter.mtimeMs}`)
      console.log(`     说明：本地 cron/worker 在测试窗口内可能并发写主库（非本测试）；本进程仅以 readOnly:true 打开主库，写库路径全部在 /tmp。`)
      check('A8 写库路径全部在 /tmp（主库零写入路径）', [FIXTURE_DB, EQ_ON_DB, EQ_OFF_DB, COPY_DB].every((p) => p.startsWith('/tmp/')))
      check('A8 主库路径 ≠ 任何写库路径', ![FIXTURE_DB, EQ_ON_DB, EQ_OFF_DB, COPY_DB].includes(MAIN_DB))
    }
  } finally {
    console.log = origLog
  }

  for (const p of [FIXTURE_DB, EQ_ON_DB, EQ_OFF_DB]) unlinkDb(p)
  // 副本保留在 /tmp 供人工复核（含 A8b 探针痕迹）；如不需要可注释下一行。
  // unlinkDb(COPY_DB)

  console.log(failures ? `\nFAIL ❌  ${failures} 条断言未过` : '\nPASS ✅  全部断言通过')
  process.exit(failures ? 1 : 0)
}
