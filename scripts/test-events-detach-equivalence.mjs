#!/usr/bin/env node
// 默认只用仓内的合成样本和真实列表投影函数，离线验证新旧列表与按需获取的时间线。
// --fixture=<path> 也接受已展开的样本。只有显式传入 --live-before=<URL>
// 和 --live-after=<URL> 才会读取两个实例。私有采集结果仅写到指定的 --live-out=<path>，
// 请勿将其提交到仓库。--inject=<key> 可单独验证故障检测。
import { truncateStateForClient } from '../server/shared/db/access.mjs'
import { relatedStoriesOf } from '../src/modules/present/lib/relations.ts'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const SELF = fileURLToPath(import.meta.url)
const SELF_SHA = createHash('sha256').update(readFileSync(SELF)).digest('hex')

const DEFAULT_FIXTURE = fileURLToPath(new URL('./fixtures/p15b-equivalence-fixture.json', import.meta.url))
/*** 逐条比较的字段（**视图层真正会渲染/用到的**；不比较服务端内部列如 enriched）。
 * 集合型字段（sourceIds/tags/tickers）按**集合**比较：顺序不是语义。 */
const COMPARE_FIELDS = ['id', 'date', 'title', 'summary', 'major', 'imageUrl']
const SET_FIELDS = ['sourceIds', 'tags', 'tickers']

const args = new Map()
for (const a of process.argv.slice(2)) {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/)
  if (m) args.set(m[1], m[2] ?? 'true')
}
const num = (k, d) => (args.has(k) ? Number(args.get(k)) : d)

// ─────────────────────────────────────────────────────────────────────────────
// 断言框架（每组可单独判红；反空转自检逐组击穿）
// ─────────────────────────────────────────────────────────────────────────────
const groups = []
function group(name, fn) {
  const issues = []
  const notes = []
  const add = (msg) => issues.push(msg)
  const note = (msg) => notes.push(msg)
  try {
    fn({ add, note })
  } catch (err) {
    issues.push(`抛出异常：${err && err.stack ? err.stack : err}`)
  }
  groups.push({ name, issues, notes })
  return issues.length === 0
}

function normalizeEvent(ev) {
  const out = {}
  for (const f of COMPARE_FIELDS) out[f] = ev[f] ?? null
  for (const f of SET_FIELDS) out[f] = [...new Set(ev[f] ?? [])].sort()
  out.location = ev.location ? [ev.location.lat ?? null, ev.location.lon ?? null, ev.location.place ?? null] : null
  return out
}
// 视图层口径：升序（`expandStoryEvents` 排序口径）；**同日事件按 id 规范化**——同日次序
// 在两个数据路径（`/api/state` 的组装序 vs `/api/story/:id/events` 的 SQL 序）本就不构成契约，
// 故判据用规范化序（保真检的是**集合与日期序**），同日翻转另行**计数并如实报告**（见 group 2 的 note）。
const viewOrder = (events) => [...events].sort((a, b) => (+new Date(a.date) - +new Date(b.date)) || String(a.id).localeCompare(String(b.id)))
/** 同日相邻对的相对次序在两个口径间是否翻转（＝"同一批事件、同一日期，渲染先后可能对调"）。 */
function dateTieFlips(aEvents, bEvents) {
  const key = (list) => new Map([...list].map((e, i) => [e.id, i]))
  const idxA = key(aEvents)
  const idxB = key(bEvents)
  const a = viewOrder(aEvents)
  let flips = 0
  for (let i = 1; i < a.length; i++) {
    const p = a[i - 1]
    const q = a[i]
    if (String(p.date) !== String(q.date)) continue
    const ia = idxA.get(p.id) ?? -1
    const ib = idxA.get(q.id) ?? -1
    const ja = idxB.get(p.id) ?? -1
    const jb = idxB.get(q.id) ?? -1
    if ((ia - ib) * (ja - jb) < 0) flips++
  }
  return flips
}

function diffEvents(aEvents, bEvents, label, add) {
  const a = viewOrder(aEvents)
  const b = viewOrder(bEvents)
  if (a.length !== b.length) {
    add(`${label}：条数不同（改前 ${a.length} / 改后 ${b.length}）`)
    return false
  }
  let bad = 0
  for (let i = 0; i < a.length; i++) {
    const na = normalizeEvent(a[i])
    const nb = normalizeEvent(b[i])
    if (JSON.stringify(na) !== JSON.stringify(nb)) {
      if (bad < 3) {
        const fields = [...COMPARE_FIELDS, ...SET_FIELDS].filter(
          (f) => JSON.stringify(na[f]) !== JSON.stringify(nb[f]),
        )
        add(`${label}：第 ${i} 条不同（id 改前=${na.id} 改后=${nb.id}，差异字段=${fields.join(',')}）`)
      }
      bad++
    }
  }
  if (bad) {
    add(`${label}：逐条比较共 ${bad}/${a.length} 条不同`)
    return false
  }
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// 故障注入桩（反空转：每个桩必须击穿对应断言）
// ─────────────────────────────────────────────────────────────────────────────
const INJECTIONS = {
  'drop-on-demand': {
    desc: '停掉按需补取（等价性机检「必须红」的那条负控 ①）：把改后实例的 /api/story/:id/events 结果清空',
    apply: (fx) => {
      fx.samples = fx.samples.map((s) => ({ ...s, onDemandEventsAfter: [] }))
      return fx
    },
  },
  'drop-oldest': {
    desc: '按需结果遗漏一个早期事件，最近 40 条仍然相同',
    apply: (fx) => {
      const sample = fx.samples.find(s => s.listTruncatedBefore) ?? fx.samples[0]
      sample.onDemandEventsAfter.shift()
      return fx
    },
  },
  'change-summary': {
    desc: '事件总数一致但最后一条摘要有改动',
    apply: (fx) => {
      const sample = fx.samples.find(s => s.onDemandEventsAfter.length)
      sample.onDemandEventsAfter.at(-1).summary += ' (changed)'
      return fx
    },
  },
  'keep-events-in-list': {
    desc: '假装列表仍携带事件正文（形状契约必须红）：把 events 标为非空',
    apply: (fx) => {
      fx.samples = fx.samples.map((s) => ({ ...s, eventsEmptyAfter: false }))
      return fx
    },
  },
  'drop-events-key': {
    desc: '删掉兼容字段 events（旧消费者契约必须红）',
    apply: (fx) => {
      fx.samples = fx.samples.map((s) => ({ ...s, hasEventsKeyAfter: false }))
      return fx
    },
  },
  'drop-eventtotal': {
    desc: '去掉 eventTotal（消费面①与保守签名都依赖它 ⇒ 必须红）',
    apply: (fx) => {
      fx.samples = fx.samples.map((s) => ({ ...s, eventTotalAfter: null }))
      return fx
    },
  },
  'truncated-inverted': {
    desc: 'eventsTruncated 语义写反（恒 false）⇒ 必须红',
    apply: (fx) => {
      fx.samples = fx.samples.map((s) => ({ ...s, eventsTruncatedAfter: false }))
      return fx
    },
  },
  'lose-tag-fallback': {
    desc: '把 story.tags 也清空（relations 的回落口径都没了）⇒ relations 存活断言必须红',
    apply: (fx) => {
      fx.relations = (fx.relations ?? []).map((r) => ({ ...r, tagsAfter: [] }))
      return fx
    },
  },
}

// ─────────────────────────────────────────────────────────────────────────────
// 采集（live 模式）
// ─────────────────────────────────────────────────────────────────────────────
async function getJson(base, pathname) {
  const r = await fetch(`${base}${pathname}`)
  if (!r.ok) throw new Error(`GET ${pathname} → ${r.status}`)
  return r.json()
}

function pickSamples(stateAfter, beforeEventsById, nDeep, nShallow, nStock) {
  const stories = stateAfter.stories ?? []
  const withTotal = stories.map((s) => ({
    id: s.id,
    kind: s.kind ?? (String(s.id).startsWith('stock-') ? 'stock' : 'topic'),
    eventTotalAfter: s.eventTotal ?? 0,
    eventsTruncatedAfter: s.eventsTruncated === true,
    hasEventsKeyAfter: Object.prototype.hasOwnProperty.call(s, 'events'),
    eventsEmptyAfter: Array.isArray(s.events) && s.events.length === 0,
    tagsAfter: s.tags ?? [],
  }))
  const stock = withTotal.filter((s) => s.kind === 'stock').slice(0, nStock)
  const deep = withTotal.filter((s) => s.kind !== 'stock' && (beforeEventsById.get(s.id)?.truncated ?? false)).slice(0, nDeep)
  const shallow = withTotal
    .filter((s) => s.kind !== 'stock' && !(beforeEventsById.get(s.id)?.truncated ?? false))
    .slice(0, nShallow)
  return [...deep, ...shallow, ...stock]
}

async function capture(beforeBase, afterBase, opts) {
  const beforeVariant = (await getJson(beforeBase, '/api/health')).stateSize?.defaultVariant ?? null
  const afterVariant = (await getJson(afterBase, '/api/health')).stateSize?.defaultVariant ?? null
  const beforeLive = await getJson(beforeBase, '/api/live')
  const afterLive = await getJson(afterBase, '/api/live')
  const beforeState = await getJson(beforeBase, '/api/state')
  const afterState = await getJson(afterBase, '/api/state')
  const beforeEventsById = new Map()
  for (const s of beforeState.stories ?? []) {
    beforeEventsById.set(s.id, {
      truncated: s.eventsTruncated === true,
      total: s.eventTotal ?? (s.events ?? []).length,
      events: s.events ?? [],
    })
  }
  const picked = pickSamples(afterState, beforeEventsById, opts.deep, opts.shallow, opts.stock)
  const samples = []
  for (const p of picked) {
    const full = await getJson(afterBase, `/api/story/${encodeURIComponent(p.id)}/events`)
    const b = beforeEventsById.get(p.id) ?? { truncated: false, total: 0, events: [] }
    samples.push({
      ...p,
      eventTotalBefore: b.total,
      listTruncatedBefore: b.truncated,
      listEventsBefore: b.events,
      onDemandEventsAfter: (full.events ?? []).map((e) => e),
    })
  }
  // relations 漂移样本（深/浅各若干）：改前 = 带 events 的 story 数组，改后 = 无 events（回落到 tags）
  const relBefore = beforeState.stories ?? []
  const relAfter = afterState.stories ?? []
  const ids = samples.map((s) => s.id)
  const relations = buildRelationsSamples(relBefore, relAfter, ids)
  return {
    capturedAt: new Date().toISOString(),
    before: {
      base: beforeBase,
      startedAtIso: beforeLive?.version?.startedAtIso ?? null,
      defaultVariant: beforeVariant,
      stateStoryCount: (beforeState.stories ?? []).length,
    },
    after: {
      base: afterBase,
      startedAtIso: afterLive?.version?.startedAtIso ?? null,
      defaultVariant: afterVariant,
      stateStoryCount: (afterState.stories ?? []).length,
      topLevelKeys: Object.keys(afterState).sort(),
    },
    samples,
    relations,
  }
}

// 用读者页面的实际关联函数，避免测试内另维护一份过时的打分逻辑。
function buildRelationsSamples(before, after, ids) {
  const related = (story, stories) => relatedStoriesOf(story, stories).map(s => s.id)
  return ids.flatMap(id => {
    const b = before.find(s => s.id === id)
    const a = after.find(s => s.id === id)
    if (!a || !b) return []
    return [{ id, relatedBefore: related(b, before), relatedAfter: related(a, after),
      tagsBefore: b.tags ?? [], tagsAfter: a.tags ?? [] }]
  })
}

// 由独立的旧列表规则（尾部 40 条）构造预期值。按需结果模拟同日次序及集合顺序不同。
function syntheticFixture(spec) {
  const stories = spec.stories.map(({ id, kind, count }, group) => {
    const tags = ['synthetic.group-' + (group % 3), 'synthetic.' + id]
    const events = Array.from({ length: count }, (_, i) => ({
      id: `${id}-${i}`,
      date: new Date(Date.UTC(2000, 0, 1 + Math.floor(i / 2))).toISOString().slice(0, 10),
      title: `合成事件 ${i}`,
      summary: `${id} 样本 ${i}`,
      major: i % 3 === 0,
      sourceIds: ['synthetic-a', 'synthetic-b'],
      tags: [...tags, 'synthetic.event-' + (i % 5)],
      tickers: i % 2 ? ['SYNTH-A', 'SYNTH-B'] : [],
      ...(i % 4 === 0 && { imageUrl: `https://fixture.invalid/${i}.png` }),
      ...(i % 5 === 0 && { location: { lat: 1, lon: 2, place: '合成地点' } }),
    }))
    return { id, kind, title: id, tags, events }
  })
  const before = stories.map(s => ({ ...s, events: s.events.slice(-40) }))
  const state = { stories, sources: [], meta: {}, savedAt: '2000-01-01T00:00:00Z' }
  const after = truncateStateForClient(state, 40)
  const byId = new Map(before.map((s, i) => [s.id, {
    truncated: spec.stories[i].count > 40, total: spec.stories[i].count, events: s.events,
  }]))
  const samples = pickSamples(after, byId, stories.length, stories.length, stories.length).map(sample => {
    const previous = byId.get(sample.id)
    const events = structuredClone(stories.find(s => s.id === sample.id).events)
    for (const event of events) {
      event.sourceIds.reverse()
      event.tags.reverse()
      event.tickers.reverse()
    }
    // 同日调序不能跨越旧列表的裁剪边界。
    for (let i = 1; i < events.length; i += 2) {
      if (i !== events.length - 40) [events[i - 1], events[i]] = [events[i], events[i - 1]]
    }
    return { ...sample, eventTotalBefore: previous.total, listTruncatedBefore: previous.truncated,
      listEventsBefore: previous.events, onDemandEventsAfter: events }
  })
  return {
    synthetic: true, expectedCount: spec.stories.length,
    after: { topLevelKeys: Object.keys(after).sort() }, samples,
    relations: buildRelationsSamples(before, after.stories, stories.map(s => s.id)),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 判据
// ─────────────────────────────────────────────────────────────────────────────
function runChecks(fx) {
  const meta = fx?.meta ?? fx
  const samples = meta.samples ?? []
  const relations = meta.relations ?? []

  group('组 1 —— 形状契约：events 显式留空 / eventTotal 逐 story 下发 / eventsTruncated 语义非退化', ({ add, note }) => {
    if (!samples.length) {
      add('抽样为空 ⇒ 判据失效（抽取空转）')
      return
    }
    if (meta.synthetic && (samples.length !== meta.expectedCount || relations.length !== meta.expectedCount)) {
      add('列表投影丢失样本')
    }
    for (const s of samples) {
      if (meta.synthetic && s.eventTotalAfter !== s.eventTotalBefore) add(`${s.id}：列表计数与合成事件数不符`)
      if (!s.hasEventsKeyAfter) add(`${s.id}：改后列表缺兼容字段 \`events\`（应为显式空数组）`)
      if (s.eventsEmptyAfter !== true) add(`${s.id}：改后列表 \`events\` 不是空数组（正文必须按需补取）`)
      if (s.eventTotalAfter == null) add(`${s.id}：改后列表缺 \`eventTotal\`（消费面①与保守签名都依赖它）`)
      else if (s.eventTotalAfter !== s.eventTotalBefore && s.listTruncatedBefore) {
        // 快照漂移不算错误（两实例读同一库、相隔数分钟），只记 note
        note(`${s.id}：eventTotal 两实例间不同（${s.eventTotalBefore} → ${s.eventTotalAfter}，数据漂移）`)
      }
      const expectTrunc = (s.eventTotalAfter ?? 0) > 0
      if (s.eventsTruncatedAfter !== expectTrunc) {
        add(`${s.id}：eventsTruncated=${s.eventsTruncatedAfter}，但按"列表未携带事件全集"应为 ${expectTrunc}（eventTotal=${s.eventTotalAfter}）`)
      }
    }
    note(`抽样 ${samples.length} 条（深 ${samples.filter((x) => x.listTruncatedBefore && x.kind !== 'stock').length} · 浅 ${samples.filter((x) => !x.listTruncatedBefore && x.kind !== 'stock').length} · 个股 ${samples.filter((x) => x.kind === 'stock').length}）`)
  })

  group('组 2 ★ 主断言 —— 按需补取拿到的事件序列 == 列表带 events 时的序列（逐条 / 条数 / id 顺序 / 关键字段）', ({ add, note }) => {
    for (const s of samples) {
      const after = s.onDemandEventsAfter ?? []
      if (after.length !== s.eventTotalAfter) add(`${s.id}：按需返回 ${after.length} 条，列表标记 ${s.eventTotalAfter} 条`)
      if (!after.length && s.eventTotalBefore > 0) {
        add(`${s.id}：按需补取返回 0 条，而列表形态下 eventTotalBefore=${s.eventTotalBefore}（补取路径失效）`)
        continue
      }
      if (s.listTruncatedBefore) {
        // 深专题：改前列表 = 最近 40 条（升序）⇒ 断言「按需全量」的**尾部 40 条逐条相同**，
        // 且总条数 == 改前 eventTotal（等价性的正确形式：全量 ⊇ 旧列表且旧列表确为最新 40）
        const N = s.listEventsBefore.length
        const tail = after.slice(-N)
        diffEvents(s.listEventsBefore, tail, `${s.id}（深专题：按需全量的尾部 ${N} 条 vs 改前列表 ${N} 条）`, add)
        const flips = dateTieFlips(s.listEventsBefore, tail)
        if (flips) note(`${s.id}：同日相邻对次序翻转 ${flips} 处（集合/字段一致，仅同日次序列不同——两路径的 SQL 序不同，本就不是契约）`)
        if (s.eventTotalAfter > s.listEventsBefore.length) {
          note(`${s.id}：按需补取 ${after.length} 条 > 改前列表 ${N} 条（改前被 40 条裁剪，正是本次要救回的那部分）`)
        }
      } else {
        diffEvents(s.listEventsBefore, after, `${s.id}（浅专题/个股：改前列表全量 vs 按需补取）`, add)
        const flips = dateTieFlips(s.listEventsBefore, after)
        if (flips) note(`${s.id}：同日相邻对次序翻转 ${flips} 处（集合/字段一致，仅同日次序列不同）`)
      }
    }
  })

  group('组 3 —— 顶层契约不增（冻结令 F1-b）：改后 /api/state 顶层键 == stories/sources/meta/savedAt', ({ add, note }) => {
    const keys = meta.after?.topLevelKeys ?? null
    if (!keys) {
      add('夹具缺 after.topLevelKeys ⇒ 判据失效')
      return
    }
    const want = ['meta', 'savedAt', 'sources', 'stories']
    const missing = want.filter(k => !keys.includes(k))
    if (missing.length) add(`缺少顶层键：${missing.join(', ')}`)
    const extra = keys.filter((k) => !want.includes(k))
    if (extra.length) add(`新增顶层键：${extra.join(', ')}`)
    note(`实测顶层键 [${keys.join(', ')}]`)
  })

  group('组 4 —— relations.ts 口径存活（回落 story.tags，不出现"两个口径都空"的真实退化）', ({ add, note }) => {
    if (!relations.length) {
      add('relations 样本为空 ⇒ 判据失效')
      return
    }
    let sameSets = 0
    let lost = 0
    for (const r of relations) {
      if (meta.synthetic && (!r.relatedBefore.length || JSON.stringify(r.relatedBefore) !== JSON.stringify(r.relatedAfter))) {
        add(`${r.id}：列表去掉事件后关联专题应保持不变且非空`)
      }
      if (r.tagsBefore.length && !r.tagsAfter.length) {
        add(`${r.id}：改前有标签 ${r.tagsBefore.length} 个，改后 0 个（回落口径失效）`)
        lost++
      }
      if (JSON.stringify(r.relatedBefore) === JSON.stringify(r.relatedAfter)) sameSets++
    }
    note(`关联专题集合逐字相同 ${sameSets}/${relations.length}；标签存活失败 ${lost}`)
    for (const r of relations) {
      if (JSON.stringify(r.relatedBefore) !== JSON.stringify(r.relatedAfter)) {
        note(`漂移 ${r.id}：改前 [${r.relatedBefore.join(', ')}] → 改后 [${r.relatedAfter.join(', ')}]`)
      }
    }
  })
  return groups.every((g) => g.issues.length === 0)
}

// ─────────────────────────────────────────────────────────────────────────────
function print(fx, ok) {
  const meta = fx?.meta ?? fx
  console.log(`test-events-detach-equivalence  sha256=${SELF_SHA.slice(0, 16)}…`)
  if (meta.synthetic) console.log('  离线合成数据（无网络、无数据库）')
  else {
    console.log(`  改前实例 ${meta.before?.base ?? '?'}  startedAtIso=${meta.before?.startedAtIso ?? '?'}  defaultVariant=${meta.before?.defaultVariant ?? '?'}`)
    console.log(`  改后实例 ${meta.after?.base ?? '?'}  startedAtIso=${meta.after?.startedAtIso ?? '?'}  defaultVariant=${meta.after?.defaultVariant ?? '?'}`)
  }
  console.log(`  抽样 ${(meta.samples ?? []).length} 条 · relations 样本 ${(meta.relations ?? []).length} 条`)
  for (const g of groups) {
    console.log(`\n[${g.issues.length ? 'FAIL' : 'ok'}] ${g.name}`)
    for (const n of g.notes) console.log(`   · ${n}`)
    for (const i of g.issues) console.log(`   ✘ ${i}`)
  }
  console.log(`\n${ok ? 'PASS：等价性成立（列表去 events + 按需补取 与 列表带 events 逐条相同）' : 'FAIL：存在不等价/契约破损项（见上）'}`)
  return ok ? 0 : 1
}

// ─────────────────────────────────────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────────────────────────────────────
const fixturePath = args.get('fixture') ?? DEFAULT_FIXTURE
let exitCode = 0

if (args.has('live-before') || args.has('live-after')) {
  const beforeBase = args.get('live-before')
  const afterBase = args.get('live-after')
  if (!beforeBase || !afterBase) {
    console.error('用法：--live-before=<URL> --live-after=<URL> [--live-out=<path>]')
    process.exit(2)
  }
  const fx = await capture(beforeBase, afterBase, {
    deep: num('deep', 4),
    shallow: num('shallow', 4),
    stock: num('stock', 2),
  })
  if (args.has('live-out')) {
    writeFileSync(args.get('live-out'), JSON.stringify(fx, null, 2))
    console.log(`夹具已落盘：${args.get('live-out')}`)
  }
  const ok = runChecks({ meta: fx })
  if (args.has('inject')) {
    const inj = INJECTIONS[args.get('inject')]
    if (!inj) {
      console.error(`未知注入：${args.get('inject')}（可选：${Object.keys(INJECTIONS).join(', ')}）`)
      process.exit(2)
    }
    groups.length = 0
    const bad = runChecks({ meta: inj.apply(JSON.parse(JSON.stringify(fx))) })
    console.log(`\n── 故障注入 \`${args.get('inject')}\`：${inj.desc}`)
    const injected = inj.apply(JSON.parse(JSON.stringify(fx)))
    console.log(`   注入后判据${bad ? '仍绿 ✘（断言无法击穿 = 空转）' : '变红 ✓（断言确实在检）'}`)
    print({ meta: injected }, bad)   // print 第二参 = "是否通过"，与 runChecks 同语义
    process.exit(bad ? 0 : 1)        // 断言成立（未击穿）⇒ 0；被击穿（红）⇒ 1（负控期望红）
  }
  exitCode = print({ meta: fx }, ok)
} else {
  let fx
  try {
    const input = JSON.parse(readFileSync(path.resolve(fixturePath), 'utf8'))
    if (path.resolve(fixturePath) === DEFAULT_FIXTURE && input.synthetic !== true) {
      throw new Error('默认测试只使用合成样本。外部样本请另存后用 --fixture 指定。')
    }
    fx = input.synthetic ? syntheticFixture(input) : input
  } catch (err) {
    console.error(`读夹具失败：${fixturePath}（${err.message}）`)
    process.exit(2)
  }
  if (args.has('inject')) {
    const inj = INJECTIONS[args.get('inject')]
    if (!inj) {
      console.error(`未知注入：${args.get('inject')}（可选：${Object.keys(INJECTIONS).join(', ')}）`)
      process.exit(2)
    }
    const bad = runChecks({ meta: inj.apply(JSON.parse(JSON.stringify(fx))) })
    console.log(`── 故障注入 \`${args.get('inject')}\`：${inj.desc}`)
    console.log(`   注入后判据${bad ? '仍绿 ✘（断言无法击穿 = 空转）' : '变红 ✓（断言确实在检）'}`)
    print({ meta: inj.apply(JSON.parse(JSON.stringify(fx))) }, bad)
    process.exit(bad ? 0 : 1)
  }
  console.log('── 反空转自检（每个注入桩必须击穿对应判据；--inject=<key> 可单独复跑）')
  {
    let allCaught = true
    for (const [key, inj] of Object.entries(INJECTIONS)) {
      groups.length = 0
      const passed = runChecks({ meta: inj.apply(JSON.parse(JSON.stringify(fx))) })
      const red = !passed
      if (!red) allCaught = false
      console.log(`   ${red ? '✓' : '✘'} --inject=${key} ⇒ ${red ? '判红（会咬）' : '仍绿（不会咬！）'}：${inj.desc}`)
    }
    if (!allCaught) {
      console.log('   ✘ 存在无法击穿的判据 ⇒ 该断言只能记「未证伪」，不得记「已覆盖」')
      process.exitCode = 1
    }
  }
  groups.length = 0
  const ok = runChecks(fx)
  exitCode = print(fx, ok)
}

process.exit(process.exitCode ?? exitCode)
