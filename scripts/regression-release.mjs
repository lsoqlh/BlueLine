import assert from 'node:assert/strict'
import { overviewFixture, referenceTime as now } from './lib/overview-fixture.mjs'
import { buildStoriesOverview } from '../server/modules/present/overview-api.mjs'
import { gradeEvidenceLines, parseForecastVerdicts } from '../server/modules/predict/grade-evidence.mjs'
import { titleSimScore, sharedSpecificNumber, shareNonTrivialToken } from '../server/modules/process/title-matching.mjs'
import { isMacro } from '../server/shared/mode.mjs'
import { siteOrigin } from '../server/shared/site-origin.mjs'
import { staticSeo } from './lib/seo.mjs'

assert.equal(titleSimScore('Harbor A', 'harbor-a'), 1)
assert.equal(titleSimScore('', ''), 0)
assert.equal(sharedSpecificNumber('临港集团投资1.5亿美元', '临港集团确认1.5亿美元融资'), true)
assert.equal(sharedSpecificNumber('临港集团投资1.5亿美元', '临港集团投资15亿美元'), false)
assert.equal(shareNonTrivialToken('Harborway schedule', 'Harborway expansion'), true)
const db = overviewFixture(1, 3)
try {
  db.exec(`
    UPDATE events SET created_at='2026-12-30T13:00:00.000Z' WHERE id='demo-000-1';
    INSERT INTO events VALUES ('future','2027-01-01','预告','',1,'2026-12-30T13:40:00.000Z',0),
      ('hidden','2026-12-30','更正','',0,'2026-12-30T14:20:00.000Z',1);
    INSERT INTO story_events VALUES ('demo-000','future'),('demo-000','hidden');
  `)
  const {payload,etag} = buildStoriesOverview(db, { now })
  const first = payload.stories[0]
  assert.equal(first.latestEvent.id, isMacro() ? 'demo-000-0' : 'hidden')
  assert.equal(first.latestMajor.id, 'demo-000-1')
  assert.equal(first.judgmentEventId, first.latestMajor.id)
  assert.equal(first.recentCount90, isMacro() ? 3 : 4)
  assert.equal(first.density.reduce((a,b) => a+b), first.recentCount90)
  assert.equal(payload.latestCollectedAt, isMacro() ? '2026-12-30T13:00:00.000Z' : '2026-12-30T14:20:00.000Z')
  assert.ok(!first.briefs.some(b => b.id === 'future'))
  assert.equal(buildStoriesOverview(db, {now:new Date(+now + 60000)}).payload.latestCollectedAt, payload.latestCollectedAt)
  assert.equal(buildStoriesOverview(db, {now:new Date(+now + 1000)}).etag, etag)
  const empty = buildStoriesOverview(db, {now, category:'commodity'}).payload
  assert.equal(empty.totals.matched, 0)
  assert.equal(empty.totals.active, 1)
  assert.deepEqual(empty.stories, [])
  db.exec("UPDATE events SET created_at='invalid'")
  assert.equal(buildStoriesOverview(db, {now}).payload.latestCollectedAt, null)
} finally {
  db.close()
}
const eligibleIds = []
const prompt = gradeEvidenceLines(['srv-cal-day', 'srv-macro-next', 'a'].map(id => ({
  id, date:'2026-12-29', title:'通告', correction:'修订日期',
})), 10, eligibleIds)
assert.deepEqual(eligibleIds, ['a'])
assert.match(prompt, /修订日期/)
const parse = (events, authority) => parseForecastVerdicts([{id:'one'}], {
  verdicts:[{ i:0, status:'hit', note:'documented', evidenceIndices:events, authorityIndices:authority }],
}, { eligibleIds, verifierByRow:new Map([['one',{evidenceLines:['report']}]]), sanitizeVerdictNote:s=>s }).get('one')
assert.deepEqual(parse([0],[0]).refs,['a'])
assert.deepEqual(parse([0],[0]).authority,[0])
assert.equal(parse([],[]).status,'unverifiable')
assert.equal(parse([99],[0]).status,'unverifiable')
assert.equal(parse([],['0']).status,'unverifiable')
for (const host of ['', 'https://example.com', 'http://insecure.test', 'https://reader.test/path', 'https://user@reader.test']) {
  assert.equal(siteOrigin(host), null)
}
assert.equal(siteOrigin('https://reader.test/'), 'https://reader.test')
assert.equal(siteOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787')
assert.doesNotMatch(staticSeo('/').description,/34 个|24 个|战绩/)
assert.match(staticSeo('/privacy').description,/邮箱/)
assert.match(staticSeo('/news').description, isMacro() ? /7 天/ : /72 小时/)
console.log('PASS overview freshness, dates, filtered counts, grading references, site settings and metadata')
