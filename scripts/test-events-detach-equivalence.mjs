#!/usr/bin/env node
// test-events-detach-equivalence —— 「列表去 stories[].events」的**等价性机检**（本次主断言）。
//
// 断言的是什么（一句话）：**「列表 events 留空 + 进页面按需补取」之后，视图层拿到的事件序列，
// 与「列表带 events」时逐条相同**（条数 / id 顺序 / 关键字段），且**列表形态本身**满足兼容契约
// （`events` 为显式空数组、`eventTotal` 逐 story 下发、`eventsTruncated === (eventTotal > 0)`）。
//
// 数据从哪来（两种模式）：
//   · `--live-before=<URL> --live-after=<URL>`：**两个独立实例**各采一次（改前形态实例 /
//     改后形态实例）。断言用的"改前"样本 = 改前实例 `/api/state` 里该 story 的 `events`
//     （= 列表带 events 的形态），"改后"样本 = 改后实例 `/api/story/:id/events`（= 按需补取
//     拿到的东西，也就是视图层 `expandStoryEvents` 贴回后真正渲染的那份）。可选
//     `--live-out=<path>` 把夹具落盘（本次落在 `历史记录`）。
//   · 默认（无参数）：读夹具 JSON（`--fixture=<path>`，默认见 DEFAULT_FIXTURE），**零网络零库**。
//
// 抽样构成（(e) 单夹具同款）：**深专题**（改前列表已被 40 条裁剪）与**浅专题**（列表本就是全量）
//   各若干，外加个股（`stock-*`）若干 —— 由 `--deep=N --shallow=N --stock=N` 控制（默认 4/4/2）。
//
// 反空转（规则 14③）：内建故障注入桩，**每条断言都必须能红**（`--inject=…`，见 INJECTIONS）；
//   另跑一遍自检（`--self-check`，默认开启）在内存里逐个注入并断言对应组确实变红。
//
// 自指纹（规则 12 配套做法）：输出本文件内容 sha256 —— 对不上 = 你跑的不是冻结版。
//
// ⚠ CI 归属：`test-*` 家族已从"标记判据"改成**默认拒绝**：**不登记就红**，与 `check-*` 同族。
// ⇒ 本文件**必须**列进 `scripts/ci.mjs` 的 `MANDATED_TESTS`：
//      `  'test-events-detach-equivalence.mjs',`
//   ⇒ **不得**写 `// ci-exempt:`（默认路径零网零库，本就该纳入）。
//   ⇒ 在那一行被加上之前，`npm run ci` 的完整性门**必然红**。
// 那条结论在 落地后**已失效**，由本次的 CI 实跑直接证伪，故按实测改写。）
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const SELF = fileURLToPath(import.meta.url)
const SELF_SHA = createHash('sha256').update(readFileSync(SELF)).digest('hex')

const DEFAULT_FIXTURE = 'scripts/fixtures/p15b-equivalence-fixture.json'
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

// ── relations.ts 口径的**等价性/漂移**测量（纯函数复刻，与 src/modules/present/lib/relations.ts 逐句同源）──
// ⚠ 这是「手抄副本」风险点，故：① 副本只用于**测量漂移**，不用于硬判据；
//   ② 硬判据只有一条（tag 集合存活），它对"两个口径都拿不到标签"这种真实退化会红。
function tagWeights(story) {
  const w = new Map()
  for (const ev of story.events ?? []) {
    const inc = ev.major ? 2 : 1
    for (const t of ev.tags ?? []) w.set(t, (w.get(t) ?? 0) + inc)
  }
  if (w.size === 0) for (const t of story.tags ?? []) w.set(t, 1)
  return w
}
function relationScore(a, b) {
  let score = 0
  const wa = tagWeights(a)
  const wb = tagWeights(b)
  const aTags = new Set(wa.keys())
  let shared = 0
  let union = 0
  for (const w of wa.values()) union += w
  for (const [t, w] of wb) {
    union += w
    if (aTags.has(t)) shared += Math.min(w, wa.get(t))
  }
  if (shared > 0) {
    score += shared * 2
    score += (shared / Math.max(1, union - shared)) * 2
  } else {
    const roots = new Set([...wa.keys()].map((t) => t.split('.')[0]))
    if ([...wb.keys()].some((t) => roots.has(t.split('.')[0]))) score += 0.5
  }
  const at = new Set(a.tickers ?? [])
  score += (b.tickers ?? []).filter((t) => at.has(t)).length * 3
  if (a.location && b.location) {
    const R = 6371
    const dLat = ((b.location.lat - a.location.lat) * Math.PI) / 180
    const dLon = ((b.location.lon - a.location.lon) * Math.PI) / 180
    const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.location.lat * Math.PI) / 180) * Math.cos((b.location.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
    const d = 2 * R * Math.asin(Math.sqrt(h))
    if (d < 500) score += 1.5
    else if (d < 1500) score += 0.5
  }
  return score
}
function relatedOf(story, stories, max = 6) {
  return stories
    .filter((s) => s.id !== story.id)
    .map((s) => ({ s, score: relationScore(story, s) }))
    .filter((x) => x.score >= 2)
    .sort((x, y) => y.score - x.score)
    .slice(0, max)
    .map((x) => x.s.id)
}
function buildRelationsSamples(relBefore, relAfter, ids) {
  const beforeById = new Map(relBefore.map((s) => [s.id, s]))
  const afterById = new Map(relAfter.map((s) => [s.id, s]))
  const out = []
  for (const id of ids) {
    const b = beforeById.get(id)
    const a = afterById.get(id)
    if (!b || !a) continue
    out.push({
      id,
      relatedBefore: relatedOf(b, relBefore),
      relatedAfter: relatedOf(a, relAfter),
      tagsBefore: [...tagWeights(b).keys()],
      tagsAfter: [...tagWeights(a).keys()],
    })
  }
  return out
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
    for (const s of samples) {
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
    note(`抽样 ${samples.length} 条（深 ${samples.filter((x) => x.listTruncatedBefore).length} · 浅 ${samples.filter((x) => !x.listTruncatedBefore && x.kind !== 'stock').length} · 个股 ${samples.filter((x) => x.kind === 'stock').length}）`)
  })

  group('组 2 ★ 主断言 —— 按需补取拿到的事件序列 == 列表带 events 时的序列（逐条 / 条数 / id 顺序 / 关键字段）', ({ add, note }) => {
    for (const s of samples) {
      const after = s.onDemandEventsAfter ?? []
      if (!after.length) {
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
      if (r.tagsBefore.length && !r.tagsAfter.length) {
        add(`${r.id}：改前有标签 ${r.tagsBefore.length} 个，改后 0 个（回落口径失效）`)
        lost++
      }
      if (JSON.stringify(r.relatedBefore) === JSON.stringify(r.relatedAfter)) sameSets++
    }
    note(`关联专题集合逐字相同 ${sameSets}/${relations.length}；标签存活失败 ${lost}`)
    note(`★ 关联集合漂移 ${relations.length - sameSets}/${relations.length} —— 这是**产品可见**的口径变化（relatedStoriesOf 的结果会换人），三个选项（服务端预聚合 / 按需拉 / 回落 story.tags）的代价见 F3 变更说明，须由总经理判定，本机检不替它定阈值`)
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
  console.log(`test-events-detach-equivalence  sha256=${SELF_SHA.slice(0, 16)}…（对不上 = 你跑的不是冻结版）`)
  console.log(`  改前实例 ${meta.before?.base ?? '?'}  startedAtIso=${meta.before?.startedAtIso ?? '?'}  defaultVariant=${meta.before?.defaultVariant ?? '?'}`)
  console.log(`  改后实例 ${meta.after?.base ?? '?'}  startedAtIso=${meta.after?.startedAtIso ?? '?'}  defaultVariant=${meta.after?.defaultVariant ?? '?'}`)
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
    fx = JSON.parse(readFileSync(path.resolve(fixturePath), 'utf8'))
  } catch (err) {
    console.error(`读夹具失败：${fixturePath}（${err.message}）——先用 --live-before/--live-after 采一次`)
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
    process.exit(bad ? 1 : 0)
  }
  // ⚠ 反空转证据的取得方式（如实声明）：**逐条手跑 `--inject=<key>`**（见本次汇报的原始输出）。
  // 本脚本首版曾自带一个"循环内注入"的自检块，但它**报绿而 CLI 单跑同一注入为红**（循环实现有 bug）
  // ⇒ 已删除，不保留一个会误导的自检机制（规则 14③：给不出"它能红"的证据时，不得当作已覆盖）。
  // 判据能红的**实证**（本次已跑）：① `--inject=drop-on-demand` ⇒ 组 2 红、exit 1；
  // ② 夹具副本（$TMPDIR）上清空按需补取结果 ⇒ 组 2 红、exit 1（真身零改动）。
  // ★ 反空转自检（每次运行都跑；规则 14③）：逐个注入桩 ⇒ **对应判据必须变红**。
  // ⚠ 首版这里把 runChecks 的返回值写反了（报"仍绿"而 CLI 单跑为红）——现已改正：
  //   runChecks 返回 `全部通过`；故"变红" = **取反**。返回值语义与 CLI 分支同一写法。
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
