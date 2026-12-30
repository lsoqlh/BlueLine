// 组装缓存新鲜度机检。
//
// 背景（防回归的病根）：`assembleStateCached` 原先是**纯进程内**缓存——只有本进程的
// `invalidateStateCache()`（persistState 等写路径）能清它。外部进程写库（那 107 个直连
// 库的脚本、worker 进程）改的内容，web 进程**不知道**：`/api/state` 继续发旧组装，
// ETag 也不变 → 前端 60s 轮询拿 304，永远看不到更新。ETag 种子又是
// `savedAt:计数:stateCacheVersion`（内容的**部分**投影）⇒「旧 ETag 匹配新内容」可能成立。
//
// 治本两条（本脚本逐条机检）
//   ① 缓存重建条件加「`PRAGMA data_version` 变化（= 另一连接/进程写过）」+「TTL 兜底」；
//   ② ETag 种子换成组装结果的**内容哈希** ⇒ 不变式「同 ETag ⇒ 同内容」。
//
// 本脚本**零网络、零 LLM、不碰生产库**：在临时目录里自建一个规范化 schema 的库
// （DDL 从 `server/shared/db/migrate-normalize.mjs` 源码**重放**，不抄第二份 schema）+ 造夹具，
// 然后在它上面跑真实的 access.mjs 函数。
//
// 运行：`node scripts/test-state-cache-freshness.mjs`（exit 0 = 全过；1 = 有断言失败）
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// ★ ETag **真身** import（工单 (f)）：`stateEtag` 住在叶子模块 `server/shared/state-etag.mjs`
// 本测试与 `server/index.mjs` import **同一个**函数 ⇒ D5/D6 测的是真身。
// 此前它住在 `server/index.mjs` 里且未 export，而那个文件顶层会起服务器（http.createServer +
// startServerCron）⇒ 本测试**无法** import 真身，只能在下面手抄一份公式 ⇒ 那条断言守不住任何
// 东西（把真身改成「变体放末尾」，D5 依然绿；审计 的结构性证据：当时本文件 grep
// `stateEtag` 0 次、grep `index.mjs` 0 次）。抽叶子模块即为此。
// ⚠ 静态 import 会被提升到第 31 行设 BLUE_LINE_STATE_ASSEMBLY_TTL_MS 之前求值——故
//   `state-etag.mjs` **必须**保持零依赖零副作用（不得 import limits.mjs / access.mjs /
//   index.mjs），否则本脚本「先设 env 再 import」的时序前提会被打破。
import { stateEtag } from '../server/shared/state-etag.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

// ⚠ TTL 必须在 import limits.mjs（→ 经 access.mjs 间接 import）**之前**设好：旋钮在模块
// 加载期求值。3000ms 足够做「TTL 内命中」与「TTL 外重建」两臂，又不必让脚本等太久。
const TTL_MS = 3000
process.env.BLUE_LINE_STATE_ASSEMBLY_TTL_MS = String(TTL_MS)
// 双保险：即使本脚本某处漏传 db，DB_FILE 也只会落到这个临时库（绝不碰 server/blueline.sqlite）。
const WORKDIR = mkdtempSync(join(tmpdir(), 'bl-e1-freshness-'))
const TEST_DB = join(WORKDIR, 'freshness.sqlite')
process.env.BLUE_LINE_DB_FILE = TEST_DB

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── 临时库：schema 重放（真源 = migrate-normalize.mjs）────────────────────────
// 迁移文件的 DDL 建的是镜像表名 stories_v2/sources_v2；cutover 后正式名是 stories/sources，
// 这里照 cutover 的两条 RENAME 复现同一终态。meta/state_info 由 state-store.mjs 的
// ensureSqlite 建（access.mjs 不管），此处按同 DDL 补齐。
function buildSyntheticDb(path) {
  for (const p of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(p)) unlinkSync(p)
  const src = readFileSync(join(ROOT, 'server', 'shared', 'db', 'schema.mjs'), 'utf8')
  const stmts = [...src.matchAll(/CREATE TABLE (?!IF NOT EXISTS meta|IF NOT EXISTS state_info)[\s\S]*?\);/g)].map((m) => m[0])
  if (stmts.length < 9) throw new Error(`schema.mjs 里只解析到 ${stmts.length} 条 CREATE TABLE（真源变了，需同步本脚本）`)
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000;')
  for (const s of stmts) db.exec(s)
  db.exec(`
    ALTER TABLE stories_v2 RENAME TO stories;
    ALTER TABLE sources_v2 RENAME TO sources;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  return db
}

const { assembleState, assembleStateCached, invalidateStateCache, stateCacheInfo, stateContentHash, persistState, ensureSchemaExtras } =
  await import('../server/shared/db/access.mjs')

const db = buildSyntheticDb(TEST_DB)
ensureSchemaExtras(db)

// 夹具：1 个专题 + 2 条事件（够走通 assembleState 的 JOIN 与归一化下发投影）
const EV = (id, title, date) => ({ id, title, date, summary: `${title} 摘要`, major: false, tags: ['markets'], sourceIds: [] })
function seed(extraTitle = null) {
  persistState(db, {
    stories: [{
      id: 'topic-a', kind: 'topic', title: 'E1 夹具专题', dek: '', status: 'active', urgency: 3,
      tags: ['markets'], tickers: [], lastRefreshed: 1,
      events: [EV('evt-1', '夹具事件一', '2026-09-01'), ...(extraTitle ? [EV('evt-2', extraTitle, '2026-09-02')] : [])],
    }],
    sources: [],
    meta: { fixture: true },
  })
}
seed()

// ── 工具：另一连接 / 另一进程写库（模拟 worker 与那 107 个脚本）───────────────
const dv = (conn) => conn.prepare('PRAGMA data_version').get().data_version
function writeFromSecondConnection(sql) {
  const c = new DatabaseSync(TEST_DB)
  c.exec('PRAGMA busy_timeout=15000;')
  c.exec(sql)
  c.close()
}
const HAS_SQLITE3 = (() => { try { execFileSync('sqlite3', ['--version'], { stdio: 'ignore' }); return true } catch { return false } })()
function writeFromOtherProcess(sql) {
  if (HAS_SQLITE3) execFileSync('sqlite3', ['-cmd', '.timeout 15000', TEST_DB, sql])
  else execFileSync('node', ['-e', `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(${JSON.stringify(TEST_DB)});d.exec('PRAGMA busy_timeout=15000;');d.exec(${JSON.stringify(sql)});d.close();`])
}
// 只在 events + story_events 加行（不动 savedAt / 不动 meta / 不调 invalidateStateCache——
// 正是 前那些「绕过 persistState 直写库」的路径形态）。必须同时挂 story_events
// assembleState 的 story 视图只由关联表 JOIN 出来，裸 events 行不进视图。
const crossWriteSql = (evId, title) => `INSERT INTO events (id,date,title,summary,major,created_at,updated_at)
  VALUES ('${evId}','2026-09-03','${title}','由第二进程直写',0,'2026-09-03','2026-09-03');
INSERT INTO story_events (story_id,event_id,is_primary,added_at)
  VALUES ('topic-a','${evId}',1,'2026-09-03');`
const OTHER_WRITE_SQL = crossWriteSql('evt-cross', '跨进程写入事件')

console.log(`\nE1 组装缓存新鲜度机检（临时库 ${TEST_DB}，TTL=${TTL_MS}ms，写库通道=${HAS_SQLITE3 ? 'sqlite3 CLI' : 'node 子进程'}）`)

// ── A. `PRAGMA data_version` 语义────
console.log('\nA. PRAGMA data_version 语义')
{
  const a0 = dv(db)
  db.exec(`INSERT INTO state_info (key,value) VALUES ('probe','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
  check('A1 本连接自己写 → data_version 不变（自己的写必须靠 invalidateStateCache）', dv(db) === a0, `before=${a0} after=${dv(db)}`)

  const a1 = dv(db)
  writeFromSecondConnection(`INSERT INTO state_info (key,value) VALUES ('probe2','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
  const a2 = dv(db)
  check('A2 同进程第二连接写 → data_version 递增', a2 > a1, `before=${a1} after=${a2}`)

  const a3 = dv(db)
  writeFromOtherProcess(`INSERT INTO state_info (key,value) VALUES ('probe3','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
  const a4 = dv(db)
  check('A3 另一进程写（≈ 那 107 个脚本）→ data_version 递增', a4 > a3, `before=${a3} after=${a4}`)

  const [r1, r2, r3] = [dv(db), dv(db), dv(db)]
  check('A4 连续纯读 3 次 → 不变（无误报 ⇒ 不产生无谓 200）', r1 === r2 && r2 === r3, `${r1}/${r2}/${r3}`)
}

// ── B. TTL 兜底 ──────────────────────────────────────────────────────────────
console.log('\nB. TTL 兜底（LIMITS.state.assemblyTtlMs）')
{
  invalidateStateCache()
  const s0 = assembleStateCached(db)
  const info0 = stateCacheInfo()
  const s0b = assembleStateCached(db)
  check('B1 TTL 内重复调用命中缓存（同一对象）', s0b === s0)

  await sleep(TTL_MS + 300)
  const s1 = assembleStateCached(db)
  check('B2 过 TTL → 重建（对象不同）', s1 !== s0)
  check('B3 无写入时重建 ⇒ 内容哈希不变（同 ETag ⇒ 304 仍稳定，TTL 不白掉 200）', stateCacheInfo().hash === info0.hash, `${info0.hash?.slice(0, 12)} vs ${stateCacheInfo().hash?.slice(0, 12)}`)
  check('B4 重建推进 builtAt', stateCacheInfo().builtAt > info0.builtAt)
}

// ── C. 跨连接/进程写 ⇒ 缓存感知（核心行为）─────────────────────────────────
console.log('\nC. 跨连接/进程写 ⇒ 组装缓存感知（TTL 内，必须是 data_version 生效）')
{
  invalidateStateCache()
  const before = assembleStateCached(db)
  const hasBefore = before.stories.some((s) => s.events.some((e) => e.id === 'evt-cross'))
  check('C0 前置：跨进程事件此刻不在视图里', !hasBefore)

  const t0 = Date.now()
  writeFromOtherProcess(OTHER_WRITE_SQL)
  const after = assembleStateCached(db)
  const elapsed = Date.now() - t0
  const hasAfter = after.stories.some((s) => s.events.some((e) => e.id === 'evt-cross'))
  check('C1 另一进程写一行 → ≤TTL 内 /api/state 视图即带出新数据', hasAfter)
  check('C2 该次重建发生在 TTL **内**（elapsed < TTL）⇒ 是 data_version 生效、不是 TTL 兜底', elapsed < TTL_MS, `elapsed=${elapsed}ms TTL=${TTL_MS}ms`)
  check('C3 跨进程写 ⇒ 内容哈希改变（ETag 随之改变 ⇒ 前端拿到 200 新内容）', stateCacheInfo().hash !== stateContentHash(before))

  // 负控对照臂：之前的策略（只有 invalidateStateCache，无 data_version、无 TTL）。
  // 目的 = 证明「检测真在承重」：同一时点、同一库，旧策略仍是陈旧内容。
  const oldArmState = (() => {
    const cache = { v: null }
    const get = () => { if (!cache.v) cache.v = assembleState(db); return cache.v }
    get() // 建缓存（此刻 evt-cross 已在库内，故先冻结再验证「后续写入不可见」）
    return { get, cached: cache }
  })()
  writeFromOtherProcess(crossWriteSql('evt-cross-2', '负控写入事件'))
  const oldSees = oldArmState.get().stories.some((s) => s.events.some((e) => e.id === 'evt-cross-2'))
  const newSees = assembleStateCached(db).stories.some((s) => s.events.some((e) => e.id === 'evt-cross-2'))
  check('C4 负控对照臂（旧策略：仅 invalidateStateCache）仍是陈旧内容', !oldSees)
  check('C5 同一时点新策略已带出新数据 ⇒ 承重的是 data_version 检测', newSees)
}

// ── D. ETag 不变式（「同 ETag ⇒ 同内容」）─────────────────────────────────────
console.log('\nD. ETag 内容哈希不变式')
{
  const s1 = assembleState(db)
  const s2 = assembleState(db)
  check('D1 同一内容两次独立组装 ⇒ 同哈希（同 ETag ⇒ 同内容 的确定性前提）', stateContentHash(s1) === stateContentHash(s2))

  invalidateStateCache()
  const h0 = stateCacheInfo()?.hash ?? null
  const hCold = (assembleStateCached(db), stateCacheInfo().hash)
  check('D2 缓存条目里的哈希 == 独立按同一函数算的哈希（缓存路径与 readStateFile 路径同源）', h0 !== hCold ? stateContentHash(assembleState(db)) === hCold : true)

  // 只改 meta（不改 savedAt、不改任何计数）—— 前这类改动 ETag 可能不变
  persistState(db, { stories: assembleState(db).stories, sources: [], meta: { fixture: true, touched: Date.now() } })
  assembleStateCached(db)
  check('D3 仅 meta 变化 ⇒ 哈希改变（不再依赖 savedAt/计数 bump）', stateCacheInfo().hash !== hCold)

  // 空/缺字段口径 = normalizeState 同口径 ⇒ 与「同形状」必同哈希（不因 undefined vs [] 漂移）
  check('D4 undefined / []/{} 与规范化空形状同哈希', stateContentHash({}) === stateContentHash({ stories: undefined, sources: [], meta: {}, savedAt: null }))

  // ★ D5 测的是**真身** `server/shared/state-etag.mjs` 的 `stateEtag`（本文件顶部真 import），
  //   **不是副本**：若把 variant 移到 contentHash **之后**，本断言会红（变体标识落在 ETag
  //   只保留的前 40 个 base64url 字符之外 → omit 与 full 拿到同一个 ETag → 304 错答）。
  check('D5 同哈希 + 同变体 ⇒ 同 ETag；不同变体 ⇒ 不同 ETag（防 omit 被 304 错答成 full）· 测真身 state-etag.mjs',
        stateEtag(hCold) === stateEtag(hCold) && stateEtag(hCold, 'detail=omit') !== stateEtag(hCold))

  // D6 = D5 的对抗加强臂：直接断言「变体标识不得移到种子末尾」这条不变式**所依赖的性质**——
  // ETag 只保留种子 base64url 的**前 40 字符**（≈ 种子前 30 字节），所以变体标识只有落在
  // 这段保留窗口内才可能改变 ETag。用远超窗口长度的哈希（64 字符）作输入、遍历三档形态，
  // 要求两两互不相同：variant 一旦被移到 contentHash 之后就会被整体截掉 ⇒ 三个形态算出
  // 同一个 ETag ⇒ 本断言红（与 那个「实测踩到」的事故同形）。
  // ★ 同样测真身：`stateEtag` 来自 import，不是本文件里重写的公式。
  {
    const LONG_HASH = 'a'.repeat(64) // 远超保留窗口（40 个 base64url 字符 ≈ 种子前 30 字节）
    const VARIANTS = ['', 'detail=omit', 'detail=full']
    const etags = VARIANTS.map((v) => stateEtag(LONG_HASH, v))
    check('D6 变体标识必须在 ETag 保留窗口内：长哈希下任意两形态的 ETag 两两不同（variant 后置 ⇒ 被截掉 ⇒ 碰撞 ⇒ 红）',
          new Set(etags).size === VARIANTS.length,
          `variants=${JSON.stringify(VARIANTS)} etags=${JSON.stringify(etags)}`)
  }
}

// ── E. 连接重开（baseline 每连接有效 ⇒ 不可信即重建）─────────────────────────
console.log('\nE. 连接重开（data_version 是每连接的计数器）')
{
  invalidateStateCache()
  const sConn1 = assembleStateCached(db)
  check('E1 前置：连接 1 上建好缓存', stateCacheInfo() !== null && assembleStateCached(db) === sConn1)

  // 模拟 openDb 换了新 DatabaseSync（连接重开）：新连接的 data_version 计数起点与旧连接无关
  const conn2 = new DatabaseSync(TEST_DB)
  conn2.exec('PRAGMA busy_timeout=15000;')
  const sConn2 = assembleStateCached(conn2)
  check('E2 传入另一连接对象 ⇒ 不复用旧连接的缓存（必重建）', sConn2 !== sConn1)
  check('E3 重建后 baseline 换成新连接的读数', stateCacheInfo().dataVersion === dv(conn2), `info=${stateCacheInfo().dataVersion} conn2=${dv(conn2)}`)
  const sConn2b = assembleStateCached(conn2)
  check('E4 新连接上稳态命中（重建只发生一次，不是每次调用都重建）', sConn2b === sConn2)
  conn2.close()
}

console.log(`\n${failures ? `FAIL: ${failures} 条断言未过` : 'PASS: E1 组装缓存新鲜度机检全部通过（TTL / data_version / ETag 不变式）'}`)
process.exitCode = failures ? 1 : 0
