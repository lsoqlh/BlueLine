// Browser-independent, offline smoke test with the same compiled app and service as npm run demo.
import assert from 'node:assert/strict'
import { startDemo } from './demo.mjs'

const { url, close } = await startDemo()
const get = async path => {
  const response = await fetch(url + path, { redirect: 'error' })
  assert.equal(response.status, 200, path)
  return response
}
const json = async path => (await get(path)).json()
try {
  const home = await json('/api/stories/overview')
  const { stories, meta } = await json('/api/state')
  assert.equal(home.totals.active, 12)
  assert.equal(home.stories.length, stories.length)
  assert.equal(home.stories[0].id, 'demo-harbor')
  assert.deepEqual(meta.ledgerTotals, { pending: 12, hit: 12, miss: 12, partial: 0, unverifiable: 0 })
  const events = new Set()
  for (const story of stories) {
    const ids = new Set(story.events.map(e => e.id))
    const linked = row => row.evidenceEventIds.length && row.evidenceEventIds.every(id => ids.has(id))
    assert.equal(story.eventTotal, ids.size)
    const card = home.stories.find(s => s.id === story.id)
    assert.equal(card.density.reduce((a, b) => a + b), ids.size)
    assert.equal(card.latestEvent.id, story.events[0].id)
    assert.equal(story.forecast.events.length, 1)
    for (const claim of [...story.forecast.events, ...story.forecast.graded]) {
      assert.ok(claim.created <= claim.date && claim.resolutionSource && claim.falsification)
      assert.ok(linked(claim))
      if (claim.verdict) {
        assert.ok(linked(claim.verdict))
        assert.ok(claim.verdict.gradedAt <= home.generatedAt)
      } else assert.ok(claim.date > home.generatedAt.slice(0, 10))
    }
    for (const e of story.events) {
      assert.ok(e.title && e.summary && Date.parse(e.date) <= Date.parse(home.generatedAt))
      assert.ok(e.sources.some(s => s.url === url + '/article/' + e.id))
      assert.ok(e.sources.every(s => !s.url || new URL(s.url).origin === url))
      events.add(e.id)
    }
  }
  assert.equal(events.size, 360)
  const filtered = await json('/api/stories/overview?category=index')
  assert.ok(filtered.stories.length && filtered.stories.every(s => s.category === 'index'))
  const lead = await json('/api/view/story/demo-harbor')
  const snapshot = await json('/api/story/demo-harbor/events')
  assert.ok(snapshot.eventRevision && snapshot.events.length === snapshot.eventTotal)
  assert.equal(home.stories[0].latestEvent.id, 'demo-harbor-30')
  assert.equal(home.stories[0].latestMajor.id, 'demo-harbor-29')
  const corrected = lead.stories[0].events.find(e => e.hasCorrection)
  const detail = await json('/api/event/' + corrected.id)
  assert.ok(detail.event.correction && detail.context.before.length && detail.context.after.length)
  assert.equal(detail.stories.length, 2)
  assert.ok(detail.sources.some(s => !s.url))
  const article = await (await get(new URL(detail.sources[0].url).pathname)).text()
  assert.ok(article.includes(detail.event.sourceQuote) && article.includes(detail.event.correction))
  for (const view of ['today', 'ledger', 'lite']) {
    assert.equal((await json('/api/view/' + view)).stories.length, stories.length)
  }
  const calendar = await json('/api/macro/calendar?days=30')
  assert.equal(calendar.asof, home.generatedAt)
  assert.equal(calendar.days, 30)
  assert.deepEqual(calendar.events.map(e => e.type), ['cpi', 'earnings', 'expiry'])
  for (const item of calendar.events) {
    assert.ok(item.title && item.source.includes('虚构'))
    assert.ok(item.date > home.generatedAt.slice(0, 10))
  }
  assert.deepEqual((await json('/api/macro/calendar')).events, calendar.events.slice(0, 2))
  assert.deepEqual(await json('/api/macro/calendar?days=90'), calendar)
  const news = await json('/api/feed?window=7d&limit=30')
  const next = await json('/api/feed?window=7d&limit=30&cursor=' + news.nextCursor)
  assert.equal(news.items.length, 30)
  assert.equal(new Set([...news.items, ...next.items].map(i => i.event.id)).size, 60)
  assert.equal((await json('/api/feed?window=48h&limit=200')).total, 24)
  const search = await json('/api/v2/search?q=' + encodeURIComponent('夜航'))
  assert.ok(search.items.some(i => i.type === 'story') && search.items.some(i => i.type === 'event'))

  const scripts = new Set()
  for (const route of ['/', '/news', '/today', '/forecast', '/story/demo-harbor', '/event/' + corrected.id]) {
    const response = await get(route)
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/)
    const html = await response.text()
    assert.match(html, /data-demo.*离线演示/)
    const entry = html.match(/<script type="module"[^>]+src="([^"]+)"/)?.[1]
    assert.ok(entry?.startsWith(route === '/news' ? '/assets/news-' : '/assets/index-'))
    for (const [, path] of html.matchAll(/(?:src|href)="([^"]+\.js)"/g)) scripts.add(path)
  }
  for (const path of scripts) {
    assert.ok(path.startsWith('/'))
    const js = await (await get(path)).text()
    assert.doesNotMatch(js, /\/api\/analytics\/event|\b(localStorage|sessionStorage)\b/)
  }
  for (const path of ['/server/.env', '/.env', '/server/blueline.sqlite', '/api/admin', '/api/event/missing']) {
    assert.equal((await fetch(url + path)).status, 404)
  }
  for (const path of ['/api/analytics/event', '/api/state', '/api/sweep', '/api/auth']) {
    assert.equal((await fetch(url + path, { method: 'POST' })).status, 405)
  }
  if (process.argv.includes('--browser')) {
    const { checkDemoBrowser } = await import('./demo-browser.mjs')
    await checkDemoBrowser(url, home)
  }
  console.log('PASS offline demo: 12 topics, 360 events, 12 pending + 24 resolved forecasts, correction, sources, calendar, routes, isolation')
} finally {
  await close()
}
