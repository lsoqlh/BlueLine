// ci-exempt: 需 DB：execFileSync(sqlite3, [server/blueline.sqlite, .schema]) 取生产 DDL 建夹具库；CI 无该库 ⇒ 打印 SKIP、Top① DB 级断言不跑
// 回归测试（既定，R2/R3 双实锤的）：POST /api/state merge 分支
// 的「vs 库内」标题去重必须排除同 id 旧版本——编辑事件（小改标题/改错字/仅改日期）
// 不应被自己的旧版本当重复副本误杀；不同 id 的相似标题副本仍要命中（#142 语义保持）。
//
// 与 server/index.mjs 修复行同口径：
//   findDupIn(e, prior.filter((p) => p.id !== e.id))
//
// 扩充（契约审计 Top①）：显式删除（removeEventIds）与常规 reconcile 缺项
// 的语义分界，用 /tmp 副本库跑真实 persistState（BLUE_LINE_DB_FILE 必须在 import
// state-store/access 之前设好——DB_FILE 是模块加载期解析的）。
// 运行：node scripts/test-merge-dedup-regression.mjs
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findDupIn } from '../server/modules/process/util.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROD_DB = join(__dirname, '..', 'server', 'blueline.sqlite')
const TEST_DB = '/tmp/bl-detach-forced-test.sqlite'
process.env.BLUE_LINE_DB_FILE = TEST_DB

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 修后逻辑（与 index.mjs 修复行逐字同口径）
const mergedDup = (e, prior) => findDupIn(e, prior.filter((p) => p.id !== e.id))

const BASE = {
  id: 'evt-1',
  title: '澳联储维持利率不变 会议纪要释放鸽派信号 市场押注明年降息两次',
  date: '2026-08-10',
  summary: '澳联储连续第五次按兵不动，声明措辞偏鸽。',
}

// 形态 1：小改标题（追加注记）——旧逻辑会与自己的旧版命中（演示缺陷），修后不命中
{
  const old = { ...BASE }
  const edited = { ...BASE, title: BASE.title + '（补充）' }
  check('小改标题：旧逻辑命中（缺陷可复现）', findDupIn(edited, [old]) !== null)
  check('小改标题：修后不命中', mergedDup(edited, [old]) === null)
}

// 形态 2：改错字（长标题单字替换，Jaccard 仍 ≥0.35）
{
  const old = { ...BASE }
  const edited = { ...BASE, title: BASE.title.replace('鸽派', '鸽涨') }
  check('改错字：旧逻辑命中（缺陷可复现）', findDupIn(edited, [old]) !== null)
  check('改错字：修后不命中', mergedDup(edited, [old]) === null)
}

// 形态 3：仅改日期（标题逐字相同，相似度 1.0）
{
  const old = { ...BASE }
  const edited = { ...BASE, date: '2026-08-12' }
  check('仅改日期：旧逻辑命中（缺陷可复现）', findDupIn(edited, [old]) !== null)
  check('仅改日期：修后不命中', mergedDup(edited, [old]) === null)
}

// 形态 4：#142 语义保持——不同 id 的标题重复副本（ai-* vs srv-*）仍应被吸收
{
  const srv = { ...BASE, id: 'srv-x-1' }
  const ai = { ...BASE, id: 'ai-x-2' }
  check('#142：不同 id 同标题副本仍命中', mergedDup(ai, [srv]) !== null)
  check('#142：反向也命中（幂等）', mergedDup(srv, [ai]) !== null)
}

// 形态 5：不同 id、日期不同但标题相似（≥0.35 且日期差 ≤2 天）仍命中
{
  const srv = { ...BASE, id: 'srv-x-1' }
  const ai = { ...BASE, id: 'ai-x-2', date: '2026-08-11' }
  check('不同 id 相似标题（日期差 1 天）仍命中', mergedDup(ai, [srv]) !== null)
}

// 形态 6：不同 id、标题完全不同不误伤
{
  const other = { ...BASE, id: 'other-1', title: '美联储官员称通胀回落仍需时间 强调政策耐心' }
  check('不同 id 不同标题不误伤', mergedDup(other, [BASE]) === null)
}

// 形态 7：同 id 混在多个 prior 事件中时，只排除自身、仍与其它不同 id 事件正常去重
{
  const selfOld = { ...BASE }
  const otherDup = { ...BASE, id: 'ai-x-2' } // 与入站编辑后的标题仍高度相似（不同 id）
  const edited = { ...BASE, title: BASE.title + '（补充）' }
  const hit = mergedDup(edited, [selfOld, otherDup])
  check('混合 prior：命中对象是不同 id 的那条（自身被排除）', hit?.id === 'ai-x-2', `hit=${hit?.id}`)
}

// 形态 8：空 prior（新专题无库内事件）不误伤
check('空 prior 不误伤', mergedDup(BASE, []) === null)

// ── 配套：共享事件的编辑版本跨专题传播（mergeStatePayload 层）─────────────
// 同一事件挂在多个专题的 events 数组里（story_events 多对多）。浏览器只上报编辑所在
// 专题的入站数组；若只合并该专题副本，persistState 遍历时另一专题的旧副本会把编辑
// 写回覆盖（HTTP 往返实测复现）。mergeStatePayload 必须把「cur 已有同 id」的入站版本
// 权威化到所有专题副本。mergeStatePayload 是纯函数（不触 DB），可安全直接调用。
{
  const { mergeStatePayload } = await import('../server/shared/state-store.mjs')
  const shared = { ...BASE, id: 'evt-shared-1' }
  const edited = { ...shared, title: shared.title + '（编辑）', summary: '改过的摘要' }
  // 注意：mergeStatePayload 的传播遍会原地更新 current 里未入站 story 的事件数组引用，
  // 所以每个用例各自新建 current（index.mjs 里 current 来自 readStateFile() 的全新副本，
  // 原地更新无害；测试夹具不能跨用例复用同一对象）。
  const makeCurrent = () => ({
    stories: [
      { id: 'topic-A', kind: 'topic', title: 'A', events: [{ ...shared }], lastRefreshed: 1 },
      { id: 'topic-B', kind: 'topic', title: 'B', events: [{ ...shared }], lastRefreshed: 1 },
      { id: 'stock-x', kind: 'stock', title: 'X', events: [{ ...shared }], lastRefreshed: 1 },
    ],
    sources: [],
    meta: {},
  })
  {
    const current = makeCurrent()
    const incoming = { mode: 'merge', stories: [{ id: 'topic-A', events: [edited] }], sources: [] }
    const merged = mergeStatePayload(current, incoming)
    const titleOf = (storyId) => merged.stories.find((s) => s.id === storyId)?.events?.find((e) => e.id === shared.id)?.title
    check('传播：编辑专题副本带新标题', titleOf('topic-A') === edited.title)
    check('传播：另一专题旧副本被权威化', titleOf('topic-B') === edited.title)
    check('传播：个股视图副本被权威化', titleOf('stock-x') === edited.title)
    const sumB = merged.stories.find((s) => s.id === 'topic-B').events.find((e) => e.id === shared.id)
    check('传播：字段级合并（summary 更新、date 保留）', sumB.summary === edited.summary && sumB.date === shared.date)
  }
  // 新 id 事件不应传播（其他专题不可能持有）
  {
    const current = makeCurrent()
    const fresh = { ...BASE, id: 'evt-new-1' }
    const incoming2 = { mode: 'merge', stories: [{ id: 'topic-A', events: [fresh] }], sources: [] }
    const merged2 = mergeStatePayload(current, incoming2)
    const bHas = merged2.stories.find((s) => s.id === 'topic-B').events.some((e) => e.id === fresh.id)
    check('传播：新 id 事件不传播到其他专题', bHas === false)
  }
  // removeEventIds 删除的事件不传播（该专题删、其他专题保持原样）
  {
    const current = makeCurrent()
    const incoming3 = { mode: 'merge', stories: [{ id: 'topic-A', events: [edited] }], removeEventIds: { 'topic-A': [shared.id] }, sources: [] }
    const merged3 = mergeStatePayload(current, incoming3)
    const aHas = merged3.stories.find((s) => s.id === 'topic-A').events.some((e) => e.id === shared.id)
    const bKeepsOld = merged3.stories.find((s) => s.id === 'topic-B').events.find((e) => e.id === shared.id)?.title
    check('传播：被 removeEventIds 删除的事件不传播', aHas === false && bKeepsOld === shared.title)
    // Top① 配套：removeEventIds 必须透传给 persistState（数组剔除之外还要解除关联）
    check('透传：removeEventIds 原样带出', merged3.removeEventIds?.['topic-A']?.join(',') === shared.id,
      JSON.stringify(merged3.removeEventIds))
    // 无声明时不带噪音（persistState 据此走常规 reconcile 守卫）
    const noDecl = mergeStatePayload(makeCurrent(), { mode: 'merge', stories: [{ id: 'topic-A', events: [edited] }], sources: [] })
    check('透传：无 removeEventIds 时为空对象', Object.keys(noDecl.removeEventIds ?? {}).length === 0)
  }
}

// ── Top① 显式删除 vs 常规 reconcile（真实 persistState，/tmp 副本库）────────────
// 语义分界（契约审计 Top①）
//   · removeEventIds（前端 deleteEvent 显式传达）→ 命中的 (story,event) 关联无条件解除，
//     不受 lastRefreshed>0 门槛约束（库内 9 个 lastRefreshed=0 专题 / 155 实体在门槛内）；
//   · 入站 events 数组缺项（sweep/合并 reconcile）→ 仍守 lastRefreshed>0 守卫，
//     空壳/迁移关联绝不误删。
{
  if (!existsSync(PROD_DB)) {
    console.log('\nSKIP: 未找到 server/blueline.sqlite，跳过 Top① DB 级断言')
  } else {
    // 建库：从生产库克隆 schema（只借 DDL，零数据，不碰生产文件）
    for (const p of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (existsSync(p)) unlinkSync(p)
    const ddl = execFileSync('sqlite3', [PROD_DB, '.schema'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    const raw = new DatabaseSync(TEST_DB)
    raw.exec(ddl)
    raw.close()

    const { openDb, persistState, assembleState } = await import('../server/shared/db/access.mjs')
    const { mergeStatePayload } = await import('../server/shared/state-store.mjs')
    const db = openDb(TEST_DB)

    const HOT = Date.now()
    const EV = (id, title, date) => ({ id, title, date, summary: `${title} 摘要`, major: false, tags: ['markets'], sourceIds: [] })
    // 夹具：① lastRefreshed=0 专题（commodity-* 同型，含共享事件）② 已 sweep 专题 ③ lastRefreshed=0 个股实体
    const seedStories = () => [
      { id: 'topic-zero', kind: 'topic', title: '空壳专题', dek: '', status: 'active', urgency: 3, tags: ['markets'], tickers: [],
        events: [EV('evt-z1', '空壳事件一', '2026-09-01'), EV('evt-shared', '共享事件', '2026-09-02')], lastRefreshed: 0 },
      { id: 'topic-hot', kind: 'topic', title: '已 sweep 专题', dek: '', status: 'active', urgency: 3, tags: ['markets'], tickers: [],
        events: [EV('evt-shared', '共享事件', '2026-09-02'), EV('evt-h2', '热点事件二', '2026-09-03')], lastRefreshed: HOT },
      { id: 'stock-sim-ax', kind: 'stock', title: 'SimCo（SIM.AX）个股动态', dek: '', status: 'active', urgency: 3, tags: ['markets'], tickers: ['SIM.AX'],
        events: [EV('evt-s1', 'SimCo 事件一', '2026-09-04'), EV('evt-s2', 'SimCo 事件二', '2026-09-05')], lastRefreshed: 0 },
    ]
    const reseed = () => persistState(db, { stories: seedStories(), sources: [], meta: {} })
    const countSE = (sid, eid) => db.prepare(`SELECT COUNT(*) c FROM story_events WHERE story_id=? AND event_id=?`).get(sid, eid).c
    const countEE = (ref, eid) => db.prepare(`SELECT COUNT(*) c FROM event_entities WHERE entity_ref=? AND event_id=?`).get(ref, eid).c
    // 全量覆盖路径（POST /api/state 无 mode=merge）：入站数组 = 夹具，按 need 改某专题的 events
    const overwriteWithout = (storyId, dropEventId) => {
      const all = seedStories().map((s) => (s.id === storyId ? { ...s, events: s.events.filter((e) => e.id !== dropEventId) } : s))
      persistState(db, { stories: all, sources: [], meta: {} })
    }
    const mergeDelete = (storyId, eventId) => {
      const cur = assembleState(db)
      const target = cur.stories.find((s) => s.id === storyId)
      const incoming = {
        mode: 'merge',
        stories: [{ ...target, events: target.events.filter((e) => e.id !== eventId) }],
        removeEventIds: { [storyId]: [eventId] },
        sources: [],
      }
      const merged = mergeStatePayload(cur, incoming)
      persistState(db, merged)
      return merged
    }

    // 夹具自检
    reseed()
    check('夹具：topic-zero 挂 2 事件', countSE('topic-zero', 'evt-z1') === 1 && countSE('topic-zero', 'evt-shared') === 1)
    check('夹具：topic-hot 挂 2 事件（含共享事件）', countSE('topic-hot', 'evt-shared') === 1 && countSE('topic-hot', 'evt-h2') === 1)
    check('夹具：个股实体 SIM.AX 挂 2 事件', countEE('SIM.AX', 'evt-s1') === 1 && countEE('SIM.AX', 'evt-s2') === 1)
    check('夹具：个股 story 已进 assembleState', assembleState(db).stories.some((s) => s.id === 'stock-sim-ax'))

    // (a) 显式删除：lastRefreshed=0 专题 → 无条件解除
    {
      reseed()
      mergeDelete('topic-zero', 'evt-z1')
      check('a1 显式删除 + lastRefreshed=0 专题：关联解除', countSE('topic-zero', 'evt-z1') === 0)
      check('a2 显式删除：同专题其他事件关联保留', countSE('topic-zero', 'evt-shared') === 1)
      check('a3 显式删除：同事件挂其他专题的关联不受影响', countSE('topic-hot', 'evt-shared') === 1)
      check('a4 显式删除：事件行本身保留（树干不删）', db.prepare(`SELECT COUNT(*) c FROM events WHERE id='evt-z1'`).get().c === 1)
    }

    // (a') 显式删除：lastRefreshed=0 个股实体 → event_entities 无条件解除
    {
      reseed()
      mergeDelete('stock-sim-ax', 'evt-s1')
      check("a5 显式删除 + lastRefreshed=0 个股：event_entities 解除", countEE('SIM.AX', 'evt-s1') === 0)
      check('a6 显式删除：个股其他事件关联保留', countEE('SIM.AX', 'evt-s2') === 1)
    }

    // (b) 常规 reconcile 缺项 + lastRefreshed=0 → 关联保留（空壳/迁移保护，绝不回归）
    {
      reseed()
      overwriteWithout('topic-zero', 'evt-shared')
      check('b1 reconcile 缺项 + lastRefreshed=0：关联保留', countSE('topic-zero', 'evt-shared') === 1)
      check('b2 reconcile 缺项：其他专题关联不受影响', countSE('topic-hot', 'evt-shared') === 1)
      overwriteWithout('stock-sim-ax', 'evt-s2')
      check('b3 reconcile 缺项 + lastRefreshed=0 个股：event_entities 保留', countEE('SIM.AX', 'evt-s2') === 1)
    }

    // (c) 常规 reconcile 缺项 + lastRefreshed>0 → 解除（既有语义不破）
    {
      reseed()
      overwriteWithout('topic-hot', 'evt-h2')
      check('c1 reconcile 缺项 + lastRefreshed>0：关联解除', countSE('topic-hot', 'evt-h2') === 0)
      check('c2 reconcile 缺项：同专题其他事件保留', countSE('topic-hot', 'evt-shared') === 1)
    }

    // (d) 破坏面：merge 透传的 removeEventIds 只解除声明的 (story,event) 对
    {
      reseed()
      mergeDelete('topic-zero', 'evt-shared')
      check('d1 显式删除共享事件：本专题关联解除', countSE('topic-zero', 'evt-shared') === 0)
      check('d2 显式删除共享事件：其他专题关联保留', countSE('topic-hot', 'evt-shared') === 1)
      check('d3 显式删除：未声明专题的关联全量保留', countSE('topic-hot', 'evt-h2') === 1 && countSE('topic-zero', 'evt-z1') === 1)
    }

    // (e) 破坏面：无删除声明的常规 persist（迁移/空壳回填的常态）绝不动关联
    {
      reseed()
      const cur = assembleState(db)
      persistState(db, { stories: cur.stories, sources: [], meta: {} }) // 原样回写（模拟轮询回传）
      check('e1 原样回写：全部关联不变（topic-zero）', countSE('topic-zero', 'evt-z1') === 1 && countSE('topic-zero', 'evt-shared') === 1)
      check('e2 原样回写：全部关联不变（topic-hot / 个股）', countSE('topic-hot', 'evt-shared') === 1 && countEE('SIM.AX', 'evt-s1') === 1)
    }
  }
}

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
