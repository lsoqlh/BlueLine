// ci-exempt: 需网（本机活服务）：真打 http://localhost:8787/api/v2/* 验响应契约；CI 无 server 进程 ⇒ 必然假红
// V2 resource API smoke test.
// 需要 server 在 localhost:8787 运行（或者改 BASE）。只读检查响应契约。
const BASE = process.env.BLUE_LINE_V2_BASE ?? 'http://localhost:8787'
let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
async function get(path) {
  const r = await fetch(`${BASE}${path}`)
  if (!r.ok) throw new Error(`${path} -> ${r.status}`)
  return r.json()
}

try {
  const meta = await get('/api/v2/meta')
  check('meta has savedAt', typeof meta.savedAt === 'string')
  check('meta story count > 0', Number(meta.stories) > 0)
  check('meta has category counts', meta.categories && typeof meta.categories.hk === 'number')

  const list = await get('/api/v2/stories?limit=3&kind=stock&category=hk')
  check('stories list has items', Array.isArray(list.items) && list.items.length > 0)
  check('stories list respects limit', list.items.length <= 3)
  check('stories summary has no events', list.items.every((s) => s.events === undefined))
  check('stories has pagination field', typeof list.nextOffset === 'number' || list.nextOffset === null)

  const detail = await get(`/api/v2/stories/${encodeURIComponent(list.items[0].id)}`)
  check('story detail matches id', detail.id === list.items[0].id)
  check('story detail includes eventTotal', typeof detail.eventTotal === 'number')

  const events = await get(`/api/v2/stories/${encodeURIComponent(list.items[0].id)}/events?limit=2`)
  check('events has items', Array.isArray(events.items) && events.items.length > 0)
  check('events has total', typeof events.total === 'number' && events.total >= events.items.length)

  const f = await get('/api/v2/forecasts?limit=2')
  check('forecasts has items or empty', Array.isArray(f.items))
  const fg = await get('/api/v2/forecasts?status=graded&limit=2')
  check('forecasts graded has items', Array.isArray(fg.items) && fg.items.length > 0)

  // ── /api/v2/forecasts 过滤/计数/排序契约（页签假空态 + 切片未披露）──────
  // 旧实现：排序键 `a.date` 对涨跌行恒为空串（涨跌行只有 at）→ 涨跌行整类聚头部 →
  // limit=300 第 1 页 300/300 全涨跌行 → 「事件预测」页签 0 条（页面显示「暂无预测记录」，
  // 实际全站事件预测 700+ 条）。新契约：服务端 kind/status 过滤 + counts 全站真值 +
  // 排序键恒非空（活动时间倒序）。
  const fcKey = (x) => x.verdict?.gradedAt ?? (x.kind === 'price' ? (x.at ?? '') : (x.created ?? ''))
  const fe = await get('/api/v2/forecasts?kind=event&limit=200')
  check('forecasts kind=event 全为事件行且非空', fe.items.length > 0 && fe.items.every((x) => x.kind === 'event'), `got ${fe.items.length}`)
  check('forecasts kind=event total = counts.event（total 语义=当前筛选全量）', fe.total === fe.counts?.event, `total ${fe.total} vs counts.event ${fe.counts?.event}`)
  check('forecasts 排序键恒非空（无整类空键塌陷）', fe.items.every((x) => fcKey(x).length >= 10), JSON.stringify(fe.items.slice(0, 3).map(fcKey)))
  check('forecasts 活动时间倒序（最近在前）', fe.items.every((x, i) => i === 0 || fcKey(fe.items[i - 1]).localeCompare(fcKey(x)) >= 0))
  const fp = await get('/api/v2/forecasts?kind=price&limit=200')
  check('forecasts kind=price 全为涨跌行且非空', fp.items.length > 0 && fp.items.every((x) => x.kind === 'price'), `got ${fp.items.length}`)
  const fGraded = await get('/api/v2/forecasts?status=graded&limit=200')
  check('forecasts status=graded 全带 verdict', fGraded.items.length > 0 && fGraded.items.every((x) => x.verdict), `got ${fGraded.items.length}`)
  const fPending = await get('/api/v2/forecasts?status=pending&limit=200')
  check('forecasts status=pending 全无 verdict', fPending.items.every((x) => !x.verdict))
  const fc = fe.counts ?? {}
  check('forecasts counts 五键齐（all/event/price/pending/graded）', ['all', 'event', 'price', 'pending', 'graded'].every((k) => typeof fc[k] === 'number'), JSON.stringify(fc))
  check('forecasts counts 守恒（event+price=all）', fc.event + fc.price === fc.all, JSON.stringify(fc))
  check('forecasts counts 守恒（pending+graded=all）', fc.pending + fc.graded === fc.all, JSON.stringify(fc))
  check('forecasts sort 口径随包下发', typeof f.sort === 'string' && f.sort.length > 0, String(f.sort))
  if (fe.total > 200) {
    // 翻页连续性（切片披露的三件套：total / nextOffset / offset 语义自洽）
    const fe2 = await get('/api/v2/forecasts?kind=event&limit=200&offset=200')
    check('forecasts nextOffset 指向下一页', fe.nextOffset === 200, `got ${fe.nextOffset}`)
    check('forecasts 翻页连续（第2页首键 ≤ 第1页尾键）', fe2.items.length > 0 && fcKey(fe.items[fe.items.length - 1]).localeCompare(fcKey(fe2.items[0])) >= 0)
  }
  const badKind = await fetch(`${BASE}/api/v2/forecasts?kind=events`)
  check('forecasts 非法 kind → 400（不再静默空集）', badKind.status === 400, `got ${badKind.status}`)
  const badKindBody = await badKind.json().catch(() => null)
  check('forecasts 400 载荷带值域 allowed', Array.isArray(badKindBody?.allowed) && badKindBody.allowed.includes('event'))
  const badStatus = await fetch(`${BASE}/api/v2/forecasts?status=done`)
  check('forecasts 非法 status → 400', badStatus.status === 400, `got ${badStatus.status}`)

  const s = await get(`/api/v2/search?q=${encodeURIComponent('0700')}&limit=2`)
  check('search can find ticker', s.items.length > 0 && s.items[0].tickers.some((t) => t.includes('0700')))
  check('search has collected (not total)', typeof s.collected === 'number' && s.total === undefined)

  const es = await get(`/api/v2/search?q=${encodeURIComponent('回购')}&limit=2`)
  check('search can find events', es.items.some((x) => x.type === 'event'))

  const t = await get('/api/v2/terminal/hk?limit=5')
  check('terminal has counts', t.counts && t.counts.hk > 0)
  check('terminal items category hk', t.items.every((x) => x.category === 'hk'))
  check('terminal pagination fields', typeof t.offset === 'number' && typeof t.total === 'number' && t.items.length <= 5 && (t.nextOffset === null || t.nextOffset === 5))

  // ── /api/v2/stories 契约：total/counts 语义 + 切片披露───────────────
  // 旧缺陷：V2MarketsPage 与 V2TerminalFull(watch) 都只取 limit=500 且忽略 total/nextOffset
  // → 全站 554 只个股被切掉尾部 54 只（全是 .AX，sort=latest 下澳股排尾），其中 40 只有
  // 待验证涨跌预测 → 行整片不渲染、零提示；同一批澳股在自选清单里也一并消失。
  // 契约：total=当前筛选全量（与切片无关）；counts=全站真值分档（与筛选/切片无关，
  // 与 /api/v2/terminal/* 同源）；total>limit 时 nextOffset 必须非 null（切片披露）。
  const st1 = await get('/api/v2/stories?kind=stock&limit=1')
  const stP = await get('/api/v2/stories?kind=stock&limit=100')
  const stTopic = await get('/api/v2/stories?kind=topic&limit=1')
  check('stories total 与 limit 无关（切片不改全量口径）', st1.total === stP.total, `${st1.total} vs ${stP.total}`)
  check('stories counts 五键齐（hk/ax/cn/commodity/watch）', ['hk', 'ax', 'cn', 'commodity', 'watch'].every((k) => typeof stP.counts?.[k] === 'number'), JSON.stringify(stP.counts))
  check('stories counts 与切片无关', JSON.stringify(st1.counts) === JSON.stringify(stP.counts), `${JSON.stringify(st1.counts)} vs ${JSON.stringify(stP.counts)}`)
  check('stories counts 与筛选无关（kind=stock vs kind=topic）', JSON.stringify(stTopic.counts) === JSON.stringify(stP.counts))
  check('stories counts 与 terminal counts 同源', JSON.stringify(stP.counts) === JSON.stringify(t.counts), `${JSON.stringify(stP.counts)} vs ${JSON.stringify(t.counts)}`)
  check('stories counts 与 meta.categories 四键一致', ['hk', 'ax', 'cn', 'commodity'].every((k) => stP.counts[k] === meta.categories[k]), `${JSON.stringify(stP.counts)} vs ${JSON.stringify(meta.categories)}`)
  if (stP.total > stP.limit) {
    check('stories 切片披露：total>limit → nextOffset 非 null（不静默截断）', stP.nextOffset === stP.limit, `total ${stP.total} limit ${stP.limit} nextOffset ${stP.nextOffset}`)
    const stP2 = await get(`/api/v2/stories?kind=stock&limit=100&offset=100`)
    const seenIds = new Set(stP.items.map((x) => x.id))
    const dup = stP2.items.filter((x) => seenIds.has(x.id)).length
    check('stories 翻页无重（第2页与第1页 id 不相交）', dup === 0, `dups ${dup}`)
    check('stories 翻页可累积到全量（页1+页2 ≤ total 且页2 非空）', stP2.items.length > 0 && seenIds.size + stP2.items.length <= st1.total)
  } else {
    check('stories 切片披露：total≤limit → nextOffset=null（真取全）', stP.nextOffset === null)
  }
  check('stories 默认 limit 下的 total 仍是全量（尾部不隐藏）', stP.items.length === Math.min(stP.limit, stP.total), `got ${stP.items.length} / total ${stP.total}`)

  const m = await get('/api/v2/markets/indices')
  check('indices has quotes array', Array.isArray(m.quotes) && m.quotes.length > 0)

  // ── 省略 limit → 必须回「默认条数」（修复回归）──────────────────
  // 缺陷：`num()` 里 `Number(null) === 0` 是有限值 → 哨兵不触发 → Math.max(min, 0) = 1 →
  // 省略 limit 的三个端点各只回 1 条，且 HTTP 200 / total / nextOffset 形状全正常、零错误信号。
  // 断言用 `items.length === min(默认值, total)`（精确到默认值，改默认值会被本测试逮到）。
  const storiesDef = await get('/api/v2/stories?kind=stock')
  check('stories 省略 limit → 默认 50（旧缺陷为 1）', storiesDef.items.length === Math.min(50, storiesDef.total), `got ${storiesDef.items.length} / total ${storiesDef.total}`)
  const eventsDef = await get(`/api/v2/stories/${encodeURIComponent(list.items[0].id)}/events`)
  check('story events 省略 limit → 默认 50', eventsDef.items.length === Math.min(50, eventsDef.total), `got ${eventsDef.items.length} / total ${eventsDef.total}`)
  const forecastsDef = await get('/api/v2/forecasts')
  check('forecasts 省略 limit → 默认 100', forecastsDef.items.length === Math.min(100, forecastsDef.total), `got ${forecastsDef.items.length} / total ${forecastsDef.total}`)
  // search 无 total（collected = 截断收集数）；用「与显式 limit=20 同条数」对照（口径无关默认值）
  const searchDef = await get(`/api/v2/search?q=${encodeURIComponent('回购')}`)
  const search20 = await get(`/api/v2/search?q=${encodeURIComponent('回购')}&limit=20`)
  check('search 省略 limit → 与显式 limit=20 同条数（旧缺陷为 1）', searchDef.items.length === search20.items.length && searchDef.items.length > 1, `got ${searchDef.items.length} vs ${search20.items.length}`)
  const terminalDef = await get('/api/v2/terminal/hk')
  check('terminal 省略 limit → 默认 100', terminalDef.items.length === Math.min(100, terminalDef.total), `got ${terminalDef.items.length} / total ${terminalDef.total}`)

  console.log(failures ? `\n${failures} failure(s)` : '\nAll v2 API checks passed.')
  process.exit(failures ? 1 : 0)
} catch (err) {
  console.error('V2 test error:', err)
  process.exit(1)
}
