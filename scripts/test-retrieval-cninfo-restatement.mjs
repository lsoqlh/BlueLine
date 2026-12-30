// cninfo 重述类公告清单单测：纯函数注入行 + fetch 注入，**零网络**。
// 覆盖：标题闸（更正/追溯/重述/会计差错）、<em> 高亮清洗、URL 三态归一化、日期/org 形状
// since/tickers 过滤、翻页与跨板去重、请求参数（searchkey/seDate/column/pageSize）、HTTP 失败抛错。
// 用法：node scripts/test-retrieval-cninfo-restatement.mjs
import assert from 'node:assert/strict'
import {
  fetchCninfoRestatementAnnouncements, cninfoRestatementRows,
} from '../server/modules/collect/retrieval.mjs'

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`  FAIL ${name}\n    ${e.message}`)
  }
}

const CN_ENDPOINT = 'https://www.cninfo.com.cn/new/hisAnnouncement/query'
// 行形状取自 cninfo hisAnnouncement/query 响应（字段名与 fetchCninfoAnnouncements 消费的一致）
const row = (o = {}) => ({
  secCode: '000858', secName: '五粮液', orgId: 'gssz0000858',
  announcementId: '1225273122',
  announcementTitle: '关于前期会计差错更正的公告',
  announcementTime: Date.parse('2026-04-30T00:00:00+08:00'),
  adjunctUrl: 'finalpage/2026-04-30/1225273122.PDF',
  ...o,
})

// 假 fetch：按 column 分板供行、按 50/页切片、hasMore 由剩余量决定；记录每次调用。
function fakeFetch(rowsByBoard = {}) {
  const calls = []
  const impl = async (url, opts) => {
    const body = new URLSearchParams(opts.body)
    const board = body.get('column')
    const page = Number(body.get('pageNum'))
    calls.push({ url, opts, body, board, page })
    const all = rowsByBoard[board] ?? []
    const slice = all.slice((page - 1) * 50, page * 50)
    return { ok: true, json: async () => ({ announcements: slice, hasMore: page * 50 < all.length, totalRecordNum: all.length }) }
  }
  return { impl, calls }
}

console.log('cninfo 重述类公告清单（C2-1）')

await check('导出：两个函数均可用', () => {
  assert.equal(typeof fetchCninfoRestatementAnnouncements, 'function')
  assert.equal(typeof cninfoRestatementRows, 'function')
})

await check('标题闸：更正/追溯/重述/会计差错命中，非命中丢弃', () => {
  const rows = [
    row({ announcementId: 'a', announcementTitle: '关于前期会计差错更正的公告' }),
    row({ announcementId: 'b', announcementTitle: '关于2025年度财务报表追溯调整的公告', adjunctUrl: 'finalpage/2026-04-30/b.PDF' }),
    row({ announcementId: 'c', announcementTitle: '关于前期差错追溯重述的专项说明', adjunctUrl: 'finalpage/2026-04-30/c.PDF' }),
    row({ announcementId: 'd', announcementTitle: '2025年年度报告（更正后）', adjunctUrl: 'finalpage/2026-04-30/d.PDF' }),
    row({ announcementId: 'e', announcementTitle: '关于召开2026年第一次临时股东大会的通知', adjunctUrl: 'finalpage/2026-04-30/e.PDF' }),
    row({ announcementId: 'f', announcementTitle: '关于董事会换届选举的公告', adjunctUrl: 'finalpage/2026-04-30/f.PDF' }),
  ]
  const out = cninfoRestatementRows(rows, { board: 'szse' })
  assert.deepEqual(out.map((r) => r.title), [
    '关于前期会计差错更正的公告', '关于2025年度财务报表追溯调整的公告',
    '关于前期差错追溯重述的专项说明', '2025年年度报告（更正后）',
  ])
})

await check('标题清洗：<em> 高亮标签去除 + 实体解码 + 压空白', () => {
  const out = cninfoRestatementRows([
    row({ announcementTitle: '关于前期<em>会计差错更正</em>的公告' }),
    row({ announcementTitle: '关于前期会计差错更正&amp;追溯调整的公告', adjunctUrl: 'finalpage/x.PDF' }),
  ], { board: 'szse' })
  assert.equal(out[0].title, '关于前期会计差错更正的公告')
  assert.equal(out[1].title, '关于前期会计差错更正&追溯调整的公告')
})

await check('URL 归一化三态：相对→static 直链 / 绝对原样 / 缺失→disclosure 兜底', () => {
  const out = cninfoRestatementRows([
    row({ adjunctUrl: 'finalpage/2026-04-30/1225273122.PDF' }),
    row({ announcementId: 'b', adjunctUrl: 'https://static.cninfo.com.cn/finalpage/2026-04-30/b.PDF' }),
    row({ announcementId: 'c', adjunctUrl: '' }),
  ], { board: 'szse' })
  assert.equal(out[0].url, 'https://static.cninfo.com.cn/finalpage/2026-04-30/1225273122.PDF')
  assert.equal(out[1].url, 'https://static.cninfo.com.cn/finalpage/2026-04-30/b.PDF')
  assert.equal(out[2].url, 'https://www.cninfo.com.cn/new/disclosure/stock?stockCode=000858')
})

await check('形状：ticker/date/org + 键集合精确', () => {
  const out = cninfoRestatementRows([
    row(),
    row({ secCode: '601636', orgId: null, announcementId: 'b', adjunctUrl: 'finalpage/b.PDF' }),
  ], { board: 'szse' })
  assert.deepEqual(Object.keys(out[0]).sort(), ['date', 'org', 'ticker', 'title', 'url'])
  assert.equal(out[0].ticker, '000858.SZ')
  assert.equal(out[0].date, new Date(Date.parse('2026-04-30T00:00:00+08:00')).toISOString())
  assert.equal(out[0].org, 'gssz0000858')
  assert.equal(out[1].org, null)
  // 板块决定后缀；未知板块不猜交易所 → ticker=null
  assert.equal(cninfoRestatementRows([row()], { board: 'sse' })[0].ticker, '000858.SS')
  assert.equal(cninfoRestatementRows([row()], { board: null })[0].ticker, null)
})

await check('since/endDate 过滤（北京日闭区间）', () => {
  const rows = [
    row({ announcementId: 'old', announcementTime: Date.parse('2026-01-01T10:00:00+08:00'), adjunctUrl: 'finalpage/old.PDF' }),
    row({ announcementId: 'in', announcementTime: Date.parse('2026-04-30T10:00:00+08:00'), adjunctUrl: 'finalpage/in.PDF' }),
    row({ announcementId: 'new', announcementTime: Date.parse('2026-05-10T10:00:00+08:00'), adjunctUrl: 'finalpage/new.PDF' }),
  ]
  assert.deepEqual(
    cninfoRestatementRows(rows, { board: 'szse', since: '2026-04-01', endDate: '2026-05-01' }).map((r) => r.title.length && r.url),
    ['https://static.cninfo.com.cn/finalpage/in.PDF'],
  )
  assert.equal(cninfoRestatementRows(rows, { board: 'szse', since: '2026-01-01' }).length, 3)
})

await check('tickers 过滤：接受 000858.SZ 与 000858 两种写法', () => {
  const rows = [
    row({ secCode: '000858', adjunctUrl: 'finalpage/a.PDF' }),
    row({ secCode: '601636', announcementId: 'b', adjunctUrl: 'finalpage/b.PDF' }),
  ]
  assert.equal(cninfoRestatementRows(rows, { board: 'szse', tickers: ['000858.SZ'] }).length, 1)
  assert.equal(cninfoRestatementRows(rows, { board: 'szse', tickers: ['000858'] }).length, 1)
  assert.equal(cninfoRestatementRows(rows, { board: 'szse', tickers: ['601636.SS'] }).length, 0, '板块不符不应命中')
  assert.equal(cninfoRestatementRows(rows, { board: 'szse', tickers: null }).length, 2)
})

await check('空行/坏行不炸：null、缺字段、坏时间戳全部丢弃', () => {
  const out = cninfoRestatementRows([
    null, undefined, {},
    row({ announcementTime: 'not-a-number' }),
    row({ announcementTime: 0 }),
    row({ announcementTitle: '' }),
  ], { board: 'szse' })
  assert.equal(out.length, 0)
  assert.deepEqual(cninfoRestatementRows(null, { board: 'szse' }), [])
})

await check('fetch 注入：请求参数 = 市场级 searchkey + 日期窗 + 两板', async () => {
  const { impl, calls } = fakeFetch({ szse: [row()], sse: [] })
  const out = await fetchCninfoRestatementAnnouncements({
    since: '2026-01-01', endDate: '2026-09-09', fetchImpl: impl,
  })
  assert.equal(out.length, 1)
  assert.equal(out[0].ticker, '000858.SZ')
  assert.equal(calls.length, 2, 'szse 1 页 + sse 1 页 = 2 次（两板各一次）')
  for (const c of calls) {
    assert.equal(c.url, CN_ENDPOINT)
    assert.equal(c.opts.method, 'POST')
    assert.equal(c.body.get('searchkey'), '会计差错更正', 'searchkey 必须是实测关键词')
    assert.equal(c.body.get('seDate'), '2026-01-01~2026-09-09')
    assert.equal(c.body.get('tabName'), 'fulltext')
    assert.equal(c.body.get('pageSize'), '50')
    assert.ok(['szse', 'sse'].includes(c.body.get('column')))
    assert.equal(c.body.get('stock'), null, '市场级扫描不得带 stock 参数')
  }
})

await check('翻页：hasMore 驱动 + 跨板去重 + 按日期降序', async () => {
  const mk = (i, time) => row({
    announcementId: `id-${i}`,
    announcementTitle: `关于前期会计差错更正的公告（${i}）`,
    announcementTime: Date.parse(time),
    adjunctUrl: `finalpage/2026-04-30/${i}.PDF`,
  })
  const szse = Array.from({ length: 60 }, (_, i) => mk(i, `2026-04-${String((i % 28) + 1).padStart(2, '0')}T10:00:00+08:00`))
  const sse = [mk('dup', '2026-04-30T10:00:00+08:00')] // 与 szse 同 adjunctUrl → 去重
  sse[0].adjunctUrl = szse[0].adjunctUrl
  const { impl, calls } = fakeFetch({ szse, sse })
  const out = await fetchCninfoRestatementAnnouncements({ since: '2026-04-01', endDate: '2026-04-30', fetchImpl: impl })
  assert.equal(calls.filter((c) => c.body.get('column') === 'szse').length, 2, 'szse 60 行应翻 2 页')
  assert.equal(calls.filter((c) => c.body.get('column') === 'sse').length, 1, 'sse 1 行 1 页')
  assert.equal(out.length, 60, '跨板同 URL 去重')
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].date >= out[i].date, '应按日期降序')
})

await check('HTTP 失败抛错（与 fetchCninfoAnnouncements 同口径）', async () => {
  const impl = async () => ({ ok: false, status: 500, json: async () => null })
  await assert.rejects(
    () => fetchCninfoRestatementAnnouncements({ since: '2026-01-01', endDate: '2026-01-02', fetchImpl: impl }),
    /HTTP 500/,
  )
})

await check('缺省窗口 = 近 365 天（北京日）', async () => {
  const { impl, calls } = fakeFetch({})
  await fetchCninfoRestatementAnnouncements({ fetchImpl: impl })
  const se = calls[0].body.get('seDate')
  const [s, e] = se.split('~')
  assert.match(se, /^\d{4}-\d{2}-\d{2}~\d{4}-\d{2}-\d{2}$/)
  const spanDays = (Date.parse(e) - Date.parse(s)) / 86_400_000
  assert.ok(spanDays >= 364 && spanDays <= 366, `窗口应为 ~365 天，实得 ${spanDays}`)
})

await check('非法 since/endDate 回退默认窗口（不抛 RangeError）', async () => {
  const { impl, calls } = fakeFetch({})
  await fetchCninfoRestatementAnnouncements({ since: 'not-a-date', endDate: 'also-bad', fetchImpl: impl })
  assert.match(calls[0].body.get('seDate'), /^\d{4}-\d{2}-\d{2}~\d{4}-\d{2}-\d{2}$/)
})

console.log(failures ? `\n${failures} 项失败` : '\n全部通过')
process.exit(failures ? 1 : 0)
