#!/usr/bin/env node
// Test SQLite windowing and public feed projection offline. Optional --live requests
// exercise HTTP caching and method handling against a running server.
//   组 1 窗口与候选集 —— total == 脚本自己写的**同口径 SQL 计数**（UNION 式，与真身的 EXISTS 式**不同构**）；
//                        未锚定事件 / 未 tracked 实体的事件**不进**候选集。
//                        并带**反空转探针 A**（见下）。
//                        ⇒ 与"插入后列表"逐行同序、无重复无跳行；并带**反空转探针 B**。
//   组 4 集合式与形状 —— 查询次数**不随页大小变化**（O(1)，不是逐行 4 次预备查询）；
//                        anchors/breaking/事件字段与既有事件形状同源。
// 组 5 located=1 投影过滤—— 缺省/`located=0` 逐字不变；`located=1` ⇒ 每一项都带
//                        `location`（既有形状，不走扁平第二表示）且过 isValidCoord；located 模式下
//                        翻页仍不重不漏；并带**反空转探针 C**（见下）。
//   组 6（**仅 `--live=<baseUrl>`**）—— total/排序/400 面/ETag 304/锚点形状/新档 7d·30d，打真实例。
//
// ★ 反空转（规则 14 ③：新增断言必须给出"它能红"的证据；写在断言里，不是写在注释里）：
//   探针 A：断言"只取下界的计数 > 真身计数"，且差值**恰等于**夹具里注入的未来日期行数。
//           ⇒ 若有人删掉上界（= 不做未来日期排除），真身计数会等于 naive 计数 ⇒ **本断言当场红**。
//   探针 B：断言"真身第 2 页 ≠ offset 语义的第 2 页"，且 **offset 语义确实会重复第 1 页的行**。
//           ⇒ 若有人把 keyset 退化成 offset，真身第 2 页会等于 offset 版 ⇒ **本断言当场红**。
//   探针 C：断言"`located=1` 的 total **严格小于** 只看 lat/lon 非空的 naive SQL 计数"，且差值**恰为**
//           两种假坐标（`materialize` 的 Global 兜底 20/0 + 抽象地名质心"欧洲"50/10）。
//           ⇒ 若有人把过滤删掉（恒真）或在 SQL 里换成"近似判据"，真身计数会升到 naive 值
//             ⇒ **本断言当场红**（这一条正是"假坐标不输出"的承重断言：SQL 判不出来、只有
//             `isValidCoord` 挡得住）。
//   三条都不依赖"我再抄一份实现"：naive 计数与 offset 版都由**脚本自己**用不同构造算出来。
//
// 运行：
//   node scripts/test-feed-endpoint.mjs                    # 默认：离线夹具（零网络、零外部 DB、零写仓内文件）
//   node scripts/test-feed-endpoint.mjs --access=<path>    # 换被测模块（**负控在副本上跑**，见下）
//   node scripts/test-feed-endpoint.mjs --live=http://127.0.0.1:8899   # 追加真实例核对（只发 GET，见组 6）
// 退出码：0 全绿 / 1 任一断言失败（失败逐条点名）。
//
// 负控（**副本优先**，规则 11——绝不动仓内真身）：
//   # ① 未来日期排除去掉 ⇒ 组 2 必红
//   # ② keyset 退化成 offset ⇒ 组 3 必红
//   两步都在 `$TMPDIR` 的 server 树副本上做，真身 shasum 全程不变（做法见本次汇报）。
//
// ⚠ 夹具 = **最小 schema**（只含 `feedWindowPage` 真正读到的列），DDL 由线上库 `sqlite_master` 抄录。
//   漂移兜底有两层：① 列名对不上时查询会**当场报错**（不会静默通过）；② 组 1 末尾有一条
//   「与真实库 schema 对齐」的可选断言（`server/blueline.sqlite` 在且可只读打开时才跑）。

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
// 组 5 用**真身判据**核对每一项的坐标（与 `assembleState`/feed 投影同源同函数——脚本不另写一份
// "坐标合不合法"的判断，否则那正是本仓最忌的"同一语义两套实现"）。
import { isValidCoord } from '../server/modules/process/util.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const argOf = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : null
}
const ACCESS_PATH = resolve(argOf('access') ?? join(REPO, 'server', 'shared', 'db', 'access.mjs'))
const LIVE_BASE = (argOf('live') ?? '').replace(/\/$/, '')
process.env.BLUE_LINE_PRODUCT_MODE = 'full'

// ── 断言骨架（失败逐条点名；退出码 1）─────────────────────────────────────────
let pass = 0
const failures = []
function ok(cond, label, detail = '') {
  if (cond) { pass++; console.log(`  ✔ ${label}${detail ? ` — ${detail}` : ''}`); return true }
  failures.push(label)
  console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`)
  return false
}
function group(title) { console.log(`\n──── ${title} ────`) }

// ── 夹具：最小 schema（抄自 server/blueline.sqlite 的 sqlite_master）+ 确定性数据 ──
// 窗口固定为两个 UTC 零点之间的区间（**不依赖真实时钟** ⇒ CI 可复现）。
const SINCE = '2026-09-10T00:00:00.000Z'
const UNTIL = '2026-09-12T00:00:00.000Z'
const FIXTURE_DDL = `
CREATE TABLE events (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
  major INTEGER NOT NULL DEFAULT 0, image_url TEXT, lat REAL, lon REAL, place TEXT,
  enriched INTEGER NOT NULL DEFAULT 0, keywords TEXT, correction TEXT,
  macro_hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE story_events (
  story_id TEXT NOT NULL, event_id TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (story_id, event_id)
);
CREATE INDEX idx_story_events_event ON story_events(event_id);
CREATE TABLE stories (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'topic', title TEXT NOT NULL, urgency INTEGER NOT NULL, tickers TEXT NOT NULL DEFAULT '[]');
CREATE TABLE entities (ref TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, name_zh TEXT, ticker TEXT UNIQUE, tracked INTEGER NOT NULL DEFAULT 0, urgency INTEGER);
CREATE TABLE event_entities (event_id TEXT NOT NULL, entity_ref TEXT NOT NULL, origin TEXT, PRIMARY KEY (event_id, entity_ref));
CREATE TABLE event_sources (event_id TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (event_id, source_id));
CREATE TABLE event_subject_tags (event_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (event_id, tag));
`

/** 夹具行：date 一律 ISO-Z；in-window 候选 = e1..e6（6 行）+ 头插前的 6 行。 */
const FX = {
  stories: [
    ['ST-A', 'topic', '夹具专题 A', 5, '["BHP.AX"]'],   // urgency 5 ≥4 ⇒ 其锚定的行 breaking=true
    ['ST-B', 'topic', '夹具专题 B', 2, '[]'],
  ],
  entities: [
    ['BHP.AX', 'company', 'BHP Group', null, 'BHP.AX', 1, 3],
    ['UNTRACKED.XY', 'company', 'Untracked Co', null, 'UNTRACKED.XY', 0, 3], // tracked=0 ⇒ 不得进候选集
  ],
  events: [
    ['e1', '2026-09-11T10:00:00.000Z', 1, 1.35, 103.8, 'Singapore'], // e1 带坐标 + major=1
    ['e2', '2026-09-11T09:00:00.000Z', 0, null, null, null],
    ['e3', '2026-09-11T08:00:00.000Z', 0, null, null, null],
    ['e4', '2026-09-11T07:00:00.000Z', 0, null, null, null],
    ['e5', '2026-09-11T06:00:00.000Z', 0, null, null, null],
    ['e6', '2026-09-11T05:00:00.000Z', 0, null, null, null],
    ['e-future', '2026-09-20T00:00:00.000Z', 0, null, null, null], // 未来日期 ⇒ 必须缺席（校验②）
    ['e-old', '2026-09-01T00:00:00.000Z', 0, null, null, null],    // 早于下界 ⇒ 缺席
    ['e-orphan', '2026-09-11T11:00:00.000Z', 0, null, null, null], // 无任何锚点 ⇒ 缺席（候选集判据）
    ['e-untracked', '2026-09-11T11:30:00.000Z', 0, null, null, null], // 只挂 tracked=0 实体 ⇒ 缺席
  ],
  storyEvents: [
    ['ST-A', 'e1'], ['ST-A', 'e2'], ['ST-B', 'e3'], ['ST-A', 'e5'], ['ST-B', 'e6'],
    ['ST-A', 'e-future'], ['ST-A', 'e-old'],
  ],
  eventEntities: [
    ['e1', 'BHP.AX'], ['e4', 'BHP.AX'], ['e-untracked', 'UNTRACKED.XY'],
  ],
  eventSources: [['e1', 'srv-a'], ['e1', 'srv-b']],
  eventTags: [['e1', 'macro'], ['e1', 'energy']],
}
const IN_WINDOW_IDS = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']

function buildFixture(dir) {
  const db = new DatabaseSync(join(dir, 'feed-fixture.sqlite'))
  db.exec('PRAGMA journal_mode=WAL;')
  db.exec(FIXTURE_DDL)
  const insEvent = db.prepare(`INSERT INTO events (id,date,title,summary,major,image_url,lat,lon,place,enriched,keywords,correction)
    VALUES (?,?,?,?,?,NULL,?,?,?,1,NULL,NULL)`)
  for (const [id, date, major, lat, lon, place] of FX.events) {
    insEvent.run(id, date, `夹具事件 ${id}`, `summary of ${id}`, major, lat, lon, place)
  }
  const insStory = db.prepare(`INSERT INTO stories (id,kind,title,urgency,tickers) VALUES (?,?,?,?,?)`)
  for (const [id, kind, title, urgency, tickers] of FX.stories) insStory.run(id, kind, title, urgency, tickers)
  const insEntity = db.prepare(`INSERT INTO entities (ref,type,name,name_zh,ticker,tracked,urgency) VALUES (?,?,?,?,?,?,?)`)
  for (const [ref, type, name, zh, ticker, tracked, urgency] of FX.entities) insEntity.run(ref, type, name, zh, ticker, tracked, urgency)
  const insSE = db.prepare(`INSERT INTO story_events (story_id,event_id,is_primary) VALUES (?,?,1)`)
  for (const [sid, eid] of FX.storyEvents) insSE.run(sid, eid)
  const insEE = db.prepare(`INSERT INTO event_entities (event_id,entity_ref,origin) VALUES (?,?,'evidence')`)
  for (const [eid, ref] of FX.eventEntities) insEE.run(eid, ref)
  const insSrc = db.prepare(`INSERT INTO event_sources (event_id,source_id) VALUES (?,?)`)
  for (const [eid, sid] of FX.eventSources) insSrc.run(eid, sid)
  const insTag = db.prepare(`INSERT INTO event_subject_tags (event_id,tag) VALUES (?,?)`)
  for (const [eid, tag] of FX.eventTags) insTag.run(eid, tag)
  return db
}

/*** 脚本自己的"同口径 SQL 计数"——**UNION 式**（与真身的 `EXISTS … OR EXISTS …` 不同构，
 * 故这不是同义反复：两种写法要真的都对才可能相等）。`upperBound=false` = 探针 A 的 naive 版。 */
function sameCaliberCount(db, { upperBound = true } = {}) {
  const bound = upperBound ? ` AND datetime(ev.date) <= datetime('${UNTIL}')` : ''
  const sql = `
    SELECT COUNT(*) AS c FROM (
      SELECT ev.id FROM events ev JOIN story_events se ON se.event_id = ev.id
       WHERE datetime(ev.date) >= datetime('${SINCE}')${bound}
      UNION
      SELECT ev.id FROM events ev JOIN event_entities ee ON ee.event_id = ev.id
        JOIN entities e ON e.ref = ee.entity_ref AND e.type='company' AND e.tracked=1
       WHERE datetime(ev.date) >= datetime('${SINCE}')${bound}
    )`
  return Number(db.prepare(sql).get().c ?? 0)
}

const ids = (page) => page.items.map((i) => i.event.id)

// ── 组 5 的夹具：`located=1` 投影过滤（审计 处置②）───────────
// ★ 为什么**另起一个库**而不是往主夹具里加行：主夹具的行数/顺序被组 1–4 逐字钉死
//   （`total==6`、页 1/页 2 的逐行期望），加一行会连坐十条无关断言 ⇒ 自建第二个最小库
//   （DDL 同一份 `FIXTURE_DDL`，故仍与真库同 schema）。窗口取 11 天（≈ 本次新加的 7d/30d 档的
//   形态：更长窗口 + 更多行 ⇒ 翻页与游标也必须在这条路上被验）。
const LOC_SINCE = '2026-09-01T00:00:00.000Z'
const LOC_UNTIL = '2026-09-12T00:00:00.000Z'
/*** [id,date,lat,lon,place] —— 每行的"应当被 located 过滤留下吗"由**真身 `isValidCoord`** 决定，
 * 但下面的期望集合是**手写的**（不是拿实现算出来的），这才叫独立期望。 */
const LOC_EVENTS = [
  ['g1', '2026-09-11T10:00:00.000Z', 1.35, 103.8, 'Singapore'],   // 真坐标（T1 城市）⇒ 留下
  ['g2', '2026-09-11T09:00:00.000Z', 0, 0, '全球'],                // Null Island ⇒ 滤掉
  ['g3', '2026-09-11T08:00:00.000Z', 20, 0, 'Global'],             // materialize Global 兜底 ⇒ 滤掉
  ['g4', '2026-09-11T07:00:00.000Z', 50, 10, '欧洲'],              // ★抽象地名质心：lat/lon **看着完全正常**
  ['g5', '2026-09-11T06:00:00.000Z', null, 5, 'Perth'],            // lat 空 ⇒ 滤掉
  ['g6', '2026-09-11T05:00:00.000Z', 5, null, 'Perth'],            // lon 空 ⇒ 滤掉
  ['g7', '2026-09-11T04:00:00.000Z', -31.95, 115.86, 'Perth'],     // 真坐标 ⇒ 留下
  ['g8', '2026-09-10T03:00:00.000Z', 35.68, 139.69, null],         // place 为空（非字符串）不当抽象地名 ⇒ 留下
  ['g-future', '2026-09-20T00:00:00.000Z', 40.7, -74.0, 'New York'], // 上界外 ⇒ 缺席（located 模式下也须缺席）
  ['g-old', '2026-08-20T00:00:00.000Z', 51.5, -0.12, 'London'],       // 下界外 ⇒ 缺席
  ['g-orphan', '2026-09-11T11:00:00.000Z', 22.3, 114.17, '香港'],     // 无锚点 ⇒ 不进候选集
]
/** 期望集合（date DESC）：过 `isValidCoord` 的窗口内锚定行。 */
const LOC_EXPECT = ['g1', 'g7', 'g8']
/** 期望集合（date DESC）：**不过滤**时的窗口内锚定行（= 缺省行为，含全部假坐标行）。 */
const LOC_ALL = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8']
/*** 期望集合（date DESC）：只看"lat/lon 非空"的 **naive SQL 判据**会放进来的行 —— 探针 C 的前件基线。
 * 它比 `LOC_EXPECT` 多三行，且多的这三行**恰好是 isValidCoord 的三类假坐标**（Null Island /
 * Global 兜底 / 抽象地名质心）⇒ "坐标过滤有没有真的走 isValidCoord"这件事**可机检**。 */
const LOC_NAIVE_SQL = ['g1', 'g2', 'g3', 'g4', 'g7', 'g8']

function buildLocatedFixture(dir) {
  const db = new DatabaseSync(join(dir, 'feed-located.sqlite'))
  db.exec('PRAGMA journal_mode=WAL;')
  db.exec(FIXTURE_DDL)
  const insEvent = db.prepare(`INSERT INTO events (id,date,title,summary,major,image_url,lat,lon,place,enriched,keywords,correction)
    VALUES (?,?,?,?,0,NULL,?,?,?,1,NULL,NULL)`)
  for (const [id, date, lat, lon, place] of LOC_EVENTS) insEvent.run(id, date, `夹具事件 ${id}`, `summary of ${id}`, lat, lon, place)
  db.prepare(`INSERT INTO stories (id,kind,title,urgency,tickers) VALUES ('ST-L','topic','夹具专题 L',3,'[]')`).run()
  const insSE = db.prepare(`INSERT INTO story_events (story_id,event_id,is_primary) VALUES ('ST-L',?,1)`)
  for (const [id] of LOC_EVENTS) if (id !== 'g-orphan') insSE.run(id)
  return db
}

async function main() {
  console.log('════ /api/feed 机检 ════')
  console.log(`  被测模块 ${ACCESS_PATH}`)
  console.log(`  联机组   ${LIVE_BASE || '（未启用：默认不跑；--live=<baseUrl> 打开）'}`)
  const fx = await import(pathToFileURL(ACCESS_PATH).href)
  const { feedWindowPage, decodeFeedCursor, encodeFeedCursor, FEED_MAX_LIMIT, FEED_DEFAULT_LIMIT, FEED_WINDOW_MS } = fx

  const { parseFeedParams, feedResponse } = await import('../server/modules/present/feed-api.mjs')
  const now = Date.parse('2026-09-12T00:00:37Z')
  const parse = q => parseFeedParams(new URLSearchParams(q), now)
  for (const [query, code] of [
    ['window=90d', 'BAD_WINDOW'], ['window=constructor', 'BAD_WINDOW'],
    ['since=invalid', 'BAD_SINCE'], ['until=invalid', 'BAD_UNTIL'],
    ['since=2026-10-01', 'BAD_WINDOW_ORDER'], ['limit=1.5', 'BAD_LIMIT'],
    ['limit=0', 'LIMIT_OUT_OF_RANGE'], ['limit=201', 'LIMIT_OUT_OF_RANGE'],
    ['cursor=bad', 'BAD_CURSOR'], ['kind=all', 'BAD_KIND'], ['located=yes', 'BAD_LOCATED'],
  ]) ok(parse(query).code === code, `${query} → ${code}`)
  const params = parse('until=2026-11-01')
  ok(params.since === SINCE && params.until === UNTIL && params.generatedAt === UNTIL, '默认 48h，排除未来时间')
  const dir = mkdtempSync(join(tmpdir(), 'bl-feed-test-'))
  let db = null
  try {
    db = buildFixture(dir)
    const page = (opts) => feedWindowPage(db, { since: SINCE, until: UNTIL, ...opts })
    const first = feedResponse(page({ limit: params.limit }), params)
    const repeat = feedResponse(page({ limit: params.limit }), parse('window=48h'))
    ok(first.etag === repeat.etag && first.body === repeat.body, '同一窗口内容和 ETag 保持一致')
    ok(first.etag !== feedResponse(page({ limit: 1 }), parse('limit=1')).etag, '分页改变 ETag')
    const anchors = JSON.parse(first.body).items.flatMap(item => item.anchors)
    ok(anchors.length > 0 && anchors.every(a => a.url && 'category' in a), '锚点包含导航 URL 和分类')

    group('组 1 窗口与候选集（校验①：total 与同口径 SQL 计数一致）')
    const p0 = page({ limit: 50 })
    const sqlCount = sameCaliberCount(db)
    ok(p0.total === sqlCount, 'total == 脚本自己写的同口径 SQL 计数', `total=${p0.total} sql=${sqlCount}`)
    ok(p0.total === IN_WINDOW_IDS.length, `窗口内候选行数 == 夹具预期 ${IN_WINDOW_IDS.length}`, `total=${p0.total}`)
    const got = ids(p0)
    ok(got.join(',') === [...IN_WINDOW_IDS].join(','), 'items 顺序 == date DESC, id DESC 的全序', got.join(','))
    ok(!got.includes('e-orphan'), '无锚点事件不进候选集（不是"全部事件"）')
    ok(!got.includes('e-untracked'), '只挂 tracked=0 实体的事件不进候选集')
    ok(!got.includes('e-old'), '早于 since 的事件不进窗口')

    group('组 2 未来日期排除（校验②）')
    ok(!got.includes('e-future'), 'date > until 的事件**缺席** items（未来日期排除）')
    ok(p0.items.every((i) => Date.parse(i.event.date) <= Date.parse(UNTIL)), '全部 items 的 date 均 <= until（双闭区间）')
    const naive = sameCaliberCount(db, { upperBound: false })
    const futureRows = FX.events.filter(([, d]) => Date.parse(d) > Date.parse(UNTIL)).length
    ok(naive === p0.total + futureRows,
      '★ 反空转探针 A：只取下界的计数 == 真身计数 + 未来行数（删掉上界 ⇒ 本断言必红）',
      `naive=${naive} reader=${p0.total} future=${futureRows}`)
    ok(naive > p0.total, '★ 反空转探针 A（同一条的更弱形态）：naive 必须严格大于真身计数',
      `naive=${naive} > reader=${p0.total}`)

    group('组 3 keyset 翻页稳定性（校验③：插入新行后翻页无重复、无跳行）')
    const p1 = page({ limit: 2 })
    ok(p1.items.length === 2 && !!p1.nextCursor, '第 1 页 2 行且有 nextCursor', `ids=${ids(p1).join(',')}`)
    const cur = decodeFeedCursor(p1.nextCursor)
    ok(!!cur && typeof cur.d === 'string' && typeof cur.i === 'string', '游标可解码为 {d,i}（keyset 载体 = 末行 date/id）', JSON.stringify(cur))
    ok(decodeFeedCursor('AAAA') === null && decodeFeedCursor('') === null && decodeFeedCursor('%') === null,
      '非法游标一律解码失败（⇒ HTTP 层 400，绝不静默当首页）')
    // 头部插入一条新事件（date 比现有最新还新 ⇒ 必成新首行）
    db.prepare(`INSERT INTO events (id,date,title,summary,major,enriched) VALUES ('e-head','2026-09-11T12:00:00.000Z','夹具事件 e-head','summary of e-head',0,1)`).run()
    db.prepare(`INSERT INTO story_events (story_id,event_id,is_primary) VALUES ('ST-A','e-head',1)`).run()
    const p2 = page({ limit: 2, cursor: decodeFeedCursor(p1.nextCursor) })
    const big = page({ limit: 50 })
    const L = ids(big) // 插入后的完整列表（新首行 = e-head）
    ok(L[0] === 'e-head', '头部插入已生效（插入后列表首行 = e-head）', `L=${L.join(',')}`)
    const expect2 = L.slice(3, 5) // 第 1 页 = L[1..2]（e1,e2），游标续页 = 紧随其后的两行
    ok(ids(p2).join(',') === expect2.join(','), '第 2 页 == 插入后列表里紧随游标的两行（无跳行）',
      `page2=${ids(p2).join(',')} expect=${expect2.join(',')}`)
    ok(p2.items.every((i) => !ids(p1).includes(i.event.id)), '第 2 页与第 1 页**无重复行**',
      `交集=${[...new Set(ids(p2))].filter((x) => ids(p1).includes(x)).join(',') || '空集'}`)
    ok([...ids(p1), ...ids(p2)].join(',') === L.slice(1, 5).join(','),
      '★ 不变式：page1+page2 == 插入后列表[1:5]（逐行同序、长度 4）', `concat=${[...ids(p1), ...ids(p2)].join(',')}`)
    // 反空转探针 B：offset 语义的第 2 页（offset = 页大小 2）在头部插入下**必然重复**
    const offsetPage2 = L.slice(2, 4)
    ok(offsetPage2.some((x) => ids(p1).includes(x)),
      '★ 反空转探针 B（前件）：offset 语义的第 2 页**确实**会重复第 1 页的行',
      `offsetPage2=${offsetPage2.join(',')} 重复=${offsetPage2.filter((x) => ids(p1).includes(x)).join(',')}`)
    ok(ids(p2).join(',') !== offsetPage2.join(','),
      '★ 反空转探针 B：真身第 2 页 ≠ offset 版第 2 页（把 keyset 退化成 offset ⇒ 本断言必红）',
      `reader=${ids(p2).join(',')} offset=${offsetPage2.join(',')}`)

    // ── 组 4：集合式（查询次数 O(1)）与形状 ─────────────────────────────────────
    group('组 4 集合式 SQL（查询次数不随页大小变化）与响应形状')
    const counting = () => { const w = { n: 0, prepare(sql) { w.n++; return db.prepare(sql) } }; return w }
    const w2 = counting(); feedWindowPage(w2, { since: SINCE, until: UNTIL, limit: 2 })
    const w7 = counting(); feedWindowPage(w7, { since: SINCE, until: UNTIL, limit: 7 })
    ok(w2.n === w7.n, 'limit=2 与 limit=7 的 SQL 条数相同（O(1)，不是逐行 4 次预备查询）', `${w2.n} vs ${w7.n}`)
    ok(w7.n <= 8, 'SQL 条数上界 ≤ 8（total + 本页 + 3 张关联 + 2 类锚点 + 1 次 tickers 聚合）', `n=${w7.n}`)
    const e1 = p0.items.find((i) => i.event.id === 'e1')
    ok(!!e1 && e1.event.sourceIds.length === 2 && e1.event.tags.length === 2,
      '事件形状：sourceIds/tags 按 IN 批量带出且正确', `sourceIds=${e1?.event.sourceIds} tags=${e1?.event.tags}`)
    ok(e1?.event.major === true && e1?.event.enriched === true && !!e1?.event.location,
      '事件形状：major/enriched/location 与既有事件形状同源', JSON.stringify(e1?.event.location))
    ok(e1?.breaking === true, 'breaking = 任一锚点 urgency ≥ 4（ST-A urgency=5）', `breaking=${e1?.breaking}`)
    const e3 = p0.items.find((i) => i.event.id === 'e3')
    ok(e3?.breaking === false, '非突发锚点（ST-B urgency=2）⇒ breaking=false')
    ok((e1?.anchors ?? []).some((a) => a.kind === 'topic' && a.storyId === 'ST-A') &&
       (e1?.anchors ?? []).some((a) => a.kind === 'stock' && a.storyId === 'stock-bhp-ax' && a.tickers[0] === 'BHP.AX'),
      'e1 的 anchors = topic 锚点 + 个股锚点（个股 storyId 走 stockStoryId 规则）',
      JSON.stringify((e1?.anchors ?? []).map((a) => `${a.kind}:${a.storyId}`)))
    const e4 = p0.items.find((i) => i.event.id === 'e4')
    ok((e4?.anchors ?? []).length === 1 && e4.anchors[0].kind === 'stock',
      '只挂个股实体的事件 ⇒ 只有个股锚点', JSON.stringify((e4?.anchors ?? []).map((a) => a.storyId)))
    ok(FEED_MAX_LIMIT === 200 && FEED_DEFAULT_LIMIT === 50 && FEED_WINDOW_MS === 48 * 3600 * 1000,
      '常量与口径：上限 200（= FEED_UPDATES_MAX 同值）/ 默认 50 / 窗口 48h',
      `${FEED_MAX_LIMIT}/${FEED_DEFAULT_LIMIT}/${FEED_WINDOW_MS}`)
    const rt = decodeFeedCursor(encodeFeedCursor({ date: SINCE, id: 'x' }))
    ok(rt?.d === SINCE && rt?.i === 'x', '游标编解码往返一致（{d,i} 逐字段复原）', JSON.stringify(rt))

    // 可选：与真实库 schema 对齐（只在真库存在且可只读打开时跑；不读任何数据行）
    const realDb = join(REPO, 'server', 'blueline.sqlite')
    if (existsSync(realDb)) {
      let real = null
      try { real = new DatabaseSync(realDb, { readOnly: true }) } catch { real = null }
      if (real) {
        const cols = (t) => new Set(real.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name))
        const need = {
          events: ['id', 'date', 'title', 'summary', 'major', 'enriched', 'image_url', 'lat', 'lon', 'place', 'keywords', 'correction'],
          story_events: ['story_id', 'event_id'],
          stories: ['id', 'title', 'urgency', 'tickers'],
          entities: ['ref', 'type', 'ticker', 'name', 'name_zh', 'tracked', 'urgency'],
          event_entities: ['event_id', 'entity_ref'],
          event_sources: ['event_id', 'source_id'],
          event_subject_tags: ['event_id', 'tag'],
        }
        const missing = []
        for (const [t, cs] of Object.entries(need)) {
          const have = cols(t)
          for (const c of cs) if (!have.has(c)) missing.push(`${t}.${c}`)
        }
        ok(missing.length === 0, '真实库 schema 含夹具所依赖的全部列（漂移守卫）', missing.join(',') || '无缺列')
      } else {
        console.log('  · 跳过真实库 schema 对齐（只读打开失败）')
      }
    } else {
      console.log('  · 跳过真实库 schema 对齐（未找到 server/blueline.sqlite）')
    }
  } finally {
    try { db?.close() } catch { /* 已关 */ }
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
  }

  // ── 组 5：`located=1` 投影过滤（审计 处置②）─────────
  // 四个判据：① 缺省/`located=0` 与改动前**逐字不变**（不传就不筛）；② `located=1` ⇒ **每一项都带
  // `location` 且过 isValidCoord**（假坐标不输出）；③ 翻页在 located 模式下仍是不重不漏的 keyset
  // （上/下界谓词也照样生效）；④ **反空转探针 C**（见下）。
  {
    const locDir = mkdtempSync(join(tmpdir(), 'bl-feed-located-'))
    let locDb = null
    try {
      locDb = buildLocatedFixture(locDir)
      const lp = (opts) => feedWindowPage(locDb, { since: LOC_SINCE, until: LOC_UNTIL, ...opts })

      group('组 5 located=1 投影过滤（P1.5-c：只回带有效坐标的事件；缺省逐字不变）')
      // ② located=1：只看带坐标的（且必须过 isValidCoord）
      const L = lp({ limit: 50, located: true })
      ok(L.total === LOC_EXPECT.length, 'located=1 的 total == 手写期望条数（只留过 isValidCoord 的行）',
        `total=${L.total} 期望=${LOC_EXPECT.length}`)
      ok(ids(L).join(',') === LOC_EXPECT.join(','), 'located=1 的 items == 手写期望集合（date DESC 全序）', ids(L).join(','))
      ok(L.items.every((i) => !!i.event.location),
        '★ located=1 ⇒ **每一项都带 location**（不是"过滤了应该就有"——投影仍走 isValidCoord）',
        `无 location 的项=${L.items.filter((i) => !i.event.location).map((i) => i.event.id).join(',') || '无'}`)
      ok(L.items.every((i) => {
        const l = i.event.location ?? {}
        return ['lat', 'lon', 'place', 'precision'].every((k) => k in l)
      }), 'location 形状 == 既有 {lat,lon,place,precision}（与 /api/state 的 story.events 同形）',
        JSON.stringify(L.items.map((i) => i.event.location)))
      ok(L.items.every((i) => {
        const l = i.event.location ?? {} // 缺 location 时按"不过判据"处理：本条要**判红**，不是崩
        return isValidCoord(l.lat, l.lon, l.place)
      }), 'locations 全部过真身 isValidCoord（假坐标零输出）')
      ok(L.items.every((i) => !('lat' in i.event) && !('lon' in i.event) && !('place' in i.event)),
        '★ 事件上没有扁平 lat/lon/place 第二表示（那会绕开 isValidCoord 假坐标闸）',
        `键=${JSON.stringify([...new Set(L.items.flatMap((i) => Object.keys(i.event)))].sort())}`)
      ok(!ids(L).includes('g-future'), 'located 模式下：date > until 的事件仍**缺席**（上界谓词未被过滤改动）')
      ok(!ids(L).includes('g-old'), 'located 模式下：早于 since 的事件仍缺席（下界谓词）')
      ok(!ids(L).includes('g-orphan'), 'located 模式下：无锚点事件仍不进候选集（候选集谓词未被改动）')
      // ① 缺省 / located=0 ⇒ 逐字不变（含全部的假坐标行）
      const D = lp({ limit: 50 })
      ok(D.total === LOC_ALL.length, '不传 located ⇒ total == 窗口内全部锚定行（含假坐标行）—— 缺省不筛',
        `total=${D.total} 期望=${LOC_ALL.length}`)
      ok(ids(D).join(',') === LOC_ALL.join(','), '不传 located ⇒ items == 手写期望（改动前的那份集合）', ids(D).join(','))
      const D0 = lp({ limit: 50, located: false })
      ok(JSON.stringify(D) === JSON.stringify(D0), '★ located=0 与不传 located **逐字节同响应**（缺省行为不变的夹具侧证据）',
        `sha 同否=${JSON.stringify(D) === JSON.stringify(D0)}`)
      ok(D0.items.some((i) => !i.event.location), '缺省模式下确实存在"没有 location"的行（否则本组的分辨力为 0）',
        `无 location=${D0.items.filter((i) => !i.event.location).map((i) => i.event.id).join(',')}`)
      // ④ 反空转探针 C：SQL 侧"近似判据"（只看 lat/lon 非空）会放进假坐标行 ⇒ 真身计数必须严格更小
      const naiveRows = locDb.prepare(`
        SELECT ev.id AS id FROM events ev JOIN story_events se ON se.event_id = ev.id
         WHERE datetime(ev.date) >= datetime('${LOC_SINCE}') AND datetime(ev.date) <= datetime('${LOC_UNTIL}')
           AND ev.lat IS NOT NULL AND ev.lon IS NOT NULL
         ORDER BY datetime(ev.date) DESC, ev.id DESC`).all().map((r) => r.id)
      ok(naiveRows.length === 6 && naiveRows.join(',') === 'g1,g2,g3,g4,g7,g8',
        '★ 探针 C（前件）：只看"lat/lon 非空"的 SQL 判据会放进 6 条（含 g2=Null Island、g3=Global 兜底、g4=抽象地名质心）',
        `naive=${naiveRows.join(',')}`)
      ok(L.total < naiveRows.length,
        '★ 反空转探针 C：真身 located 计数**严格小于** naive SQL 计数 ⇒ 把过滤删掉/换成 SQL 近似判据，本断言必红',
        `reader=${L.total} naive=${LOC_NAIVE_SQL.length}`)
      ok(naiveRows.filter((x) => !LOC_EXPECT.includes(x)).join(',') === 'g2,g3,g4',
        '探针 C（后件）：差值恰为三类"SQL 非空判据挡不住、只有 isValidCoord 挡得住"的假坐标',
        `差值=${naiveRows.filter((x) => !LOC_EXPECT.includes(x)).join(',')}`)
      // ③ located 模式下的翻页：page1 ∩ page2 = ∅、page1+page2 == L'[1:2n]（头部插入后不重不漏）
      const l1 = lp({ limit: 1, located: true })
      ok(l1.items.length === 1 && !!l1.nextCursor && ids(l1)[0] === 'g1', 'located 模式首页 limit=1 ⇒ [g1] + nextCursor', ids(l1).join(','))
      locDb.prepare(`INSERT INTO events (id,date,title,summary,major,enriched,lat,lon,place)
        VALUES ('g-head','2026-09-11T12:00:00.000Z','夹具事件 g-head','summary of g-head',0,1,31.23,121.47,'上海')`).run()
      locDb.prepare(`INSERT INTO story_events (story_id,event_id,is_primary) VALUES ('ST-L','g-head',1)`).run()
      const l2 = lp({ limit: 1, located: true, cursor: decodeFeedCursor(l1.nextCursor) })
      const LAll = ids(lp({ limit: 50, located: true }))
      ok(LAll[0] === 'g-head', '头部插入（带坐标）已生效：插入后 located 列表首行 = g-head', `L=${LAll.join(',')}`)
      ok(l2.items.every((i) => !ids(l1).includes(i.event.id)), '★ located 翻页：page1 ∩ page2 = ∅（无重复行）',
        `交集=${ids(l2).filter((x) => ids(l1).includes(x)).join(',') || '空集'}`)
      ok([...ids(l1), ...ids(l2)].join(',') === LAll.slice(1, 3).join(','),
        "★ located 翻页不变式：page1 + page2 == L'[1:2n]（头部插入后不重不漏）",
        `concat=${[...ids(l1), ...ids(l2)].join(',')} 期望=${LAll.slice(1, 3).join(',')}`)
      ok(l2.items.every((i) => !!i.event.location), 'located 模式下**每一页**的每一项同样带 location',
        `无 location=${l2.items.filter((i) => !i.event.location).map((i) => i.event.id).join(',') || '无'}`)
      const l4 = lp({ limit: 2, located: true })
      ok(l4.items.length === 2 && l4.total === 4, 'located 模式下 total 仍是"窗口内带坐标行数"（与筛选谓词同源，不随页大小变）',
        `limit=2 ⇒ items=${l4.items.length} total=${l4.total}`)
    } finally {
      try { locDb?.close() } catch { /* 已关 */ }
      try { rmSync(locDir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
    }
  }

  // ── 组 6：联机组（--live）──────────────────────────────────────────────────
  if (LIVE_BASE) {
    group(`组 6 联机组（${LIVE_BASE}）`)
    const get = async (q) => {
      const r = await fetch(`${LIVE_BASE}/api/feed${q}`)
      let body = null
      try { body = await r.json() } catch { body = null }
      return { status: r.status, etag: r.headers.get('etag'), body }
    }
    const base = await get('?window=48h&limit=50')
    ok(base.status === 200 && Array.isArray(base.body?.items), 'GET /api/feed?window=48h&limit=50 → 200 + items[]', `status=${base.status}`)
    ok(base.body?.items?.length === Math.min(50, base.body?.total ?? 0), 'items 长度 == min(limit,total)', `${base.body?.items?.length}/${base.body?.total}`)
    const desc = base.body?.items?.every((it, i, arr) => i === 0 || Date.parse(arr[i - 1].event.date) >= Date.parse(it.event.date))
    ok(desc === true, 'items 按 date 降序（服务端保证的稳定全序）')
    ok((base.body?.items ?? []).every((it) => Date.parse(it.event.date) <= Date.parse(base.body.window.until)),
      '默认窗口下恒无未来日期事件（date <= window.until）')
    ok((base.body?.items ?? []).every((it) => Array.isArray(it.anchors) && it.anchors.every((a) => a.url && a.storyId && a.kind)),
      '每条 item 的 anchors 带 url/storyId/kind（HTTP 层补的展示字段）')
    for (const [q, label] of [
      ['?limit=500', 'limit=500'], ['?limit=201', 'limit=201'], ['?limit=0', 'limit=0'], ['?limit=abc', 'limit=abc'],
      ['?window=12h', 'window=12h'], ['?window=90d', 'window=90d（白名单外，不自由解析 Nd）'], ['?window=abc', 'window=abc'],
      ['?located=yes', 'located=yes'], ['?located=true', 'located=true'], ['?located=2', 'located=2'], ['?located=', 'located=（空串）'],
      ['?since=nope', 'since 非法'], ['?cursor=AAAA', 'cursor 非法'], ['?kind=all', 'kind=all（预留未实现）'],
      ['?since=2026-09-10T00:00:00Z&until=2026-09-01T00:00:00Z', 'since>until'],
    ]) {
      const r = await get(q)
      ok(r.status === 400, `${label} → 400（不静默截断/不静默退回）`, `status=${r.status} code=${r.body?.code}`)
    }
    // 白名单**新档**：7d / 30d 必须真的收（射程恢复），且窗口宽度与档位一致
    for (const [d, span] of [['7d', 7], ['30d', 30]]) {
      const r = await get(`?window=${d}&located=1&limit=50`)
      const hours = r.body?.window ? (Date.parse(r.body.window.until) - Date.parse(r.body.window.since)) / 3600000 : NaN
      ok(r.status === 200 && Math.abs(hours - span * 24) < 1e-6, `window=${d} → 200 且窗口宽度 == ${span}×24h`,
        `status=${r.status} 宽度=${hours}h`)
      ok((r.body?.items ?? []).length === Math.min(50, r.body?.total ?? 0), `window=${d}&located=1 的 items 长度 == min(limit,total)`,
        `${r.body?.items?.length}/${r.body?.total}`)
      ok((r.body?.items ?? []).every((it) => it.event?.location && typeof it.event.location.lat === 'number'),
        `window=${d}&located=1 ⇒ 联机实测每一项都带 location`, `带 location=${(r.body?.items ?? []).filter((it) => it.event?.location).length}/${(r.body?.items ?? []).length}`)
    }
    const e1 = await get('?window=48h&limit=50')
    const e2 = await get('?window=48h&limit=50')
    ok(!!e1.etag && e1.etag === e2.etag, '同参数两次请求 ETag 相同（60s 粒度内）', `${e1.etag} vs ${e2.etag}`)
    if (e1.etag && e2.etag && e1.etag === e2.etag) {
      const nm = await fetch(`${LIVE_BASE}/api/feed?window=48h&limit=50`, { headers: { 'If-None-Match': e1.etag } })
      const txt = await nm.text()
      ok(nm.status === 304 && txt.length === 0, 'If-None-Match 命中 → 304 且零字节体', `status=${nm.status} bodyBytes=${txt.length}`)
    } else {
      ok(false, 'If-None-Match → 304（前件：两次 ETag 相同，跨分钟边界时需重跑）')
    }
    const eL = await get('?window=48h&limit=51')
    ok(!!eL.etag && eL.etag !== e1.etag, '改一个参与内容哈希的输入（limit=51）⇒ ETag 必变', `${e1.etag} → ${eL.etag}`)
    const eW = await get('?window=24h&limit=50')
    ok(!!eW.etag && eW.etag !== e1.etag, '换窗口（24h）⇒ ETag 必变', `${e1.etag} → ${eW.etag}`)
    // located 的 ETag/304 语义：**不进响应体** ⇒ 不传它 ⇒ ETag 与改动前同值
    // 传 located=1 ⇒ 内容本就不同 ⇒ ETag 必变；304 对两种模式都要能命中。
    const e0 = await get('?window=48h&limit=50&located=0')
    ok(!!e0.etag && e0.etag === e1.etag, 'located=0 与不传 located 的 ETag 相同（缺省不变的联机证据）', `${e1.etag} vs ${e0.etag}`)
    const eLoc = await get('?window=48h&limit=50&located=1')
    ok(!!eLoc.etag && eLoc.etag !== e1.etag, 'located=1 ⇒ ETag 必变（内容本就不同，304 语义不变）', `${e1.etag} → ${eLoc.etag}`)
    if (eLoc.etag) {
      const nm2 = await fetch(`${LIVE_BASE}/api/feed?window=48h&limit=50&located=1`, { headers: { 'If-None-Match': eLoc.etag } })
      const t2 = await nm2.text()
      ok(nm2.status === 304 && t2.length === 0, 'located=1 模式下 If-None-Match 命中 → 304 且零字节体', `status=${nm2.status} bodyBytes=${t2.length}`)
    } else {
      ok(false, 'located=1 模式的 304（前件：需先拿到 ETag）')
    }
    ok((eLoc.body?.items ?? []).every((it) => it.event?.location && isValidCoord(it.event.location.lat, it.event.location.lon, it.event.location.place)),
      '联机 located=1：每一项的 location 都过真身 isValidCoord',
      `N=${(eLoc.body?.items ?? []).length} total=${eLoc.body?.total}`)
    ok((eLoc.body?.total ?? -1) <= (e1.body?.total ?? 0),
      '联机：located=1 的 total ≤ 缺省的 total（同窗口同候选集，筛选只可能变少）',
      `located=${eLoc.body?.total} 缺省=${e1.body?.total}`)
    const pg1 = await get('?window=48h&limit=2')
    const cur = pg1.body?.nextCursor
    if (cur) {
      const pg2 = await get(`?window=48h&limit=2&cursor=${encodeURIComponent(cur)}`)
      const s1 = new Set((pg1.body.items ?? []).map((i) => i.event.id))
      const dup = (pg2.body?.items ?? []).map((i) => i.event.id).filter((x) => s1.has(x))
      ok(dup.length === 0, '联机翻页：第 2 页与第 1 页无重复行', `重复=${dup.join(',') || '无'}`)
    } else {
      console.log('  · 跳过联机翻页（首页没有 nextCursor）')
    }
  } else {
    console.log('\n──── 组 6 联机组：未启用（默认不跑；--live=<baseUrl> 打开）────')
  }

  console.log(`\n════ 结果：${pass} 条通过 / ${failures.length} 条失败 ════`)
  if (failures.length) {
    for (const f of failures) console.log(`  ✖ ${f}`)
    process.exit(1)
  }
  console.log('  全部通过（退出码 0）')
}

main().catch((err) => {
  console.error(`✗ 机检自身失败：${err?.stack ?? err}`)
  process.exit(1)
})
