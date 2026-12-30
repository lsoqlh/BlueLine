// Synthetic rows and in-memory SQLite only. No server, external services or credentials.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  dayMillis, eventTimeMs, forecastDeadline, forecastStatus, historyPeriods, isoDay, periodOfForecast,
} from '../src/modules/present/lib/historyPeriods.ts'
import { forecastWindowEnd } from '../server/modules/process/util.mjs'
import {
  assembleState, ensureSchemaExtras, eventDetailFull, eventForecastByStory, eventRowToForecastEvent,
  feedWindowPage, forecastForStory, persistState,
} from '../server/shared/db/access.mjs'
import { ensureBaseSchema } from '../server/shared/db/schema.mjs'
import { buildStoriesOverview } from '../server/modules/present/overview-api.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'
import { isMacro } from '../server/shared/mode.mjs'

for (const date of ['2024-02-22', '2025-02-28', '2026-12-31']) {
  for (const datePrecision of ['day', 'week', 'month']) {
    assert.equal(forecastDeadline({ date, datePrecision }), forecastWindowEnd(date, datePrecision))
  }
}
const week = { date: '2026-12-30', datePrecision: 'week' }
assert.equal(periodOfForecast(week), '2026-12-30 至 2027-01-05')
assert.equal(forecastStatus(week, '2027-01-05'), '待验证')
assert.equal(forecastStatus(week, '2027-01-06'), '已到期，待验证')
assert.equal(forecastDeadline({ ...week, dateSensitivity: 'date_insensitive' }), null)
assert.equal(forecastDeadline({ date: '2026-02-29' }), null)
assert.equal(forecastDeadline({}), null)
const one = { date: '2026-12-30T23:59:00-11:00', major: true, hasCorrection: true, correction: '数字有误' }
const two = { date: '2026-12-31T00:01:00+13:00' }
const events = [one, two, two, { date: '2027-01-05' }]
const coverage = (e) => ({ official: e === one, linked: e === two })
assert.equal(eventTimeMs(one), dayMillis('2026-12-30'))
assert.equal(historyPeriods([one], [], 12, coverage).length, 1)
assert.equal(historyPeriods([], [], 12, coverage).length, 0)
assert.equal(historyPeriods([{ date: '---' }], [], 12, coverage).length, 0)
assert.equal(historyPeriods([one, two], [], 12, coverage).length, 2)
for (let width = 1; width <= 12; width++) {
  const periods = historyPeriods(events, [
    week, { ...week, predType: 'calendar' }, { ...week, dateSensitivity: 'date_insensitive' },
  ], width, coverage)
  assert.equal(isoDay(periods[0].start), '2026-12-30')
  assert.equal(isoDay(periods.at(-1).end - 1), '2027-01-05')
  assert.equal(periods[0].corrections, 1)
  assert.equal(periods[0].majors, 1)
  assert.equal(periods[0].official, 1)
  assert.equal(periods.reduce((n, p) => n + p.linked, 0), 2)
  assert.equal(periods.at(-1).due, 1)
  assert.equal(periods.reduce((n, p) => n + p.due, 0), 1)
  assert.equal(periods.reduce((n, p) => n + p.count, 0), events.length)
  for (const [i, p] of periods.entries()) {
    if (i) assert.equal(periods[i - 1].end, p.start)
    assert.equal(p.count, events.filter(e => eventTimeMs(e) >= p.start && eventTimeMs(e) < p.end).length)
  }
}

const db = new DatabaseSync(':memory:')
db.exec(`
  CREATE TABLE forecast_events (
    id TEXT PRIMARY KEY, story_id TEXT, kind TEXT, pred_type TEXT, superseded_at TEXT,
    date TEXT, title TEXT, rationale TEXT, resolution_source TEXT, evidence_event_ids TEXT,
    verdict TEXT, verdict_note TEXT, verdict_at TEXT, graded_by TEXT
  );
  CREATE TABLE events (id TEXT PRIMARY KEY, date TEXT, title TEXT, summary TEXT, macro_hidden INTEGER);
  CREATE TABLE story_events (story_id TEXT, event_id TEXT);
  INSERT INTO forecast_events VALUES
    ('f','one','event','result',NULL,'2025-01-01','港口开放','已发布公告','通报','["basis"]',
     'partial','部分区域开放','2025-01-03','llm-recheck');
  INSERT INTO events VALUES ('basis','2024-12-30','预告','',0), ('result','2025-01-02','开放','',0),
    ('other','2025-01-02','公告','',0), ('hidden','2025-01-02','通报','',1),
    ('quote','2025-01-02','金价涨1%','',0);
  INSERT INTO story_events VALUES ('one','basis'),('one','result'),('one','hidden'),('one','quote'),('two','other');
`)
const record = () => eventForecastByStory(db).get('one').graded[0]
assert.equal(record().verdict.evidenceEventIds, undefined)
assert.equal(record().verdict.gradedBy, 'llm-recheck')
db.exec('CREATE TABLE forecast_decisions (seq INTEGER PRIMARY KEY, forecast_id TEXT, phase TEXT, inputs TEXT, outcome TEXT)')
const decision = db.prepare("INSERT INTO forecast_decisions VALUES (NULL,'f','grade','private',?)")
decision.run('invalid json')
assert.equal(record().verdict.evidenceEventIds, undefined)
decision.run(JSON.stringify({ status: 'partial', gradedAt: '2025-01-03', refs: ['result','result','hidden','quote','other','deleted'] }))
const result = record()
assert.deepEqual(result.evidenceEventIds, ['basis'])
assert.deepEqual(result.verdict.evidenceEventIds, isMacro() ? ['result'] : ['hidden','quote','result'])
assert.deepEqual(result, forecastForStory(db, 'one').graded[0])
assert.ok(!JSON.stringify(result).includes('private'))
decision.run(JSON.stringify({ status: 'partial', gradedAt: '2025-01-01', refs: ['basis'] }))
assert.equal(record().verdict.evidenceEventIds, undefined)
decision.run(JSON.stringify({ status: 'hit', gradedAt: '2025-01-03', refs: ['basis'] }))
assert.equal(record().verdict.evidenceEventIds, undefined)
for (const method of ['code', 'llm', 'human', 'backfill', 'unknown']) {
  const row = eventRowToForecastEvent({ verdict: 'miss', graded_by: method, verdict_note: '金价涨1%' })
  assert.equal(row.verdict.gradedBy, method === 'unknown' ? undefined : method)
  if (isMacro()) assert.equal(row.verdict.note, undefined)
}
db.close()

// A shared event belongs to a topic with a forecast and another still in cooldown.
const history = new DatabaseSync(':memory:')
ensureBaseSchema(history)
ensureSchemaExtras(history)
const day = id => ({ id, date: `2026-05-${id}`, title: `Port update ${id}` })
const gated = '2026-05-21'
persistState(history, { stories: [
  { id: 'port', title: 'Port', events: ['22', '23', '28'].map(day), forecastGatedAt: gated },
  { id: 'trade', title: 'Trade', events: [day('23')], forecastGatedAt: gated },
] })
history.exec(`
  UPDATE events SET macro_hidden=1 WHERE id='28';
  INSERT INTO entities(ref,type,ticker,name_zh,tracked,updated_at)
    VALUES ('BHP.AX','company','BHP.AX','Custom name',1,'2026-05-23');
  INSERT INTO event_entities(event_id,entity_ref) VALUES ('23','BHP.AX');
`)
const add = history.prepare(`INSERT INTO forecast_events
  (id,story_id,kind,date,title,verdict,superseded_at,created_at,updated_at)
  VALUES (?,'port',?,'2026-05-24','Port opens',?,?,'2026-05-22','2026-05-22')`)
add.run('1', 'event', 'hit', null)
add.run('2', 'event', 'miss', null)
add.run('3', 'event', 'miss', gated)
add.run('4', 'event', null, gated)
add.run('5', 'price', 'hit', null)

const state = assembleState(history).stories
const members = eventDetailFull(history, '23').stories
const port = members.find(s => s.id === 'port')
const topic = state.find(s => s.id === 'port')
assert.equal(port.eventTotal, isMacro() ? 2 : 3)
assert.equal(port.eventTotal, topic.events.length)
assert.equal(port.latestEventDate, isMacro() ? '2026-05-23' : '2026-05-28')
assert.equal(port.latestEventDate, topic.events.at(-1).date)
assert.deepEqual(port.forecast, topic.forecast)
assert.ok(port.forecast && !port.forecastGatedAt)
for (const rows of [state, members]) assert.equal(rows.find(s => s.id === 'trade').forecastGatedAt, gated)

// Stock cards use the configured title. Event membership retains the database name.
const stock = rows => rows.find(s => s.id === 'stock-bhp-ax')
assert.equal(stock(members)?.title, isMacro() ? undefined : 'Custom name（BHP.AX）个股动态')
assert.equal(stock(state)?.title, isMacro() ? undefined : `${STOCK_TOPICS['BHP.AX'].name}（BHP.AX）个股动态`)
const feed = feedWindowPage(history, { since: '2026-05-22', until: '2026-05-25' })
const anchors = feed.items.find(i => i.event.id === '23').anchors
assert.equal(anchors.find(a => a.storyId === 'stock-bhp-ax')?.title, stock(state)?.title)

const overview = buildStoriesOverview(history, { now: new Date('2026-06-01') }).payload.stories
const { n, hits, misses, pending, rate } = overview.find(s => s.id === 'port').ledger
assert.deepEqual([n, hits, misses, pending, rate], isMacro() ? [3, 1, 2, 0, 0.3333] : [4, 2, 2, 0, 0.5])
assert.equal(overview.find(s => s.id === 'trade').ledger.rate, null)
history.close()
console.log('PASS history periods, deadlines, evidence, visibility, story titles and overview totals')
