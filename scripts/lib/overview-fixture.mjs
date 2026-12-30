import { DatabaseSync } from 'node:sqlite'

export const referenceTime = new Date('2026-12-30T14:30:00Z')

// Minimal read schema, deterministic rows, no production database or external calls.
export function overviewFixture(count, eventsPerTopic) {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE stories (id TEXT PRIMARY KEY, kind TEXT, title TEXT, tickers TEXT, status TEXT);
    CREATE TABLE events (id TEXT PRIMARY KEY, date TEXT, title TEXT, summary TEXT, major INTEGER, created_at TEXT, macro_hidden INTEGER);
    CREATE TABLE story_events (story_id TEXT, event_id TEXT, PRIMARY KEY(story_id, event_id));
    CREATE TABLE forecast_events (story_id TEXT, kind TEXT, pred_type TEXT, superseded_at TEXT, verdict TEXT, title TEXT, rationale TEXT, resolution_source TEXT);
    BEGIN;
  `)
  const topic = db.prepare("INSERT INTO stories VALUES (?, 'topic', ?, '[]', 'active')")
  const event = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, 0)')
  const attach = db.prepare('INSERT INTO story_events VALUES (?, ?)')
  for (let i = 0; i < count; i++) {
    const id = 'demo-' + String(i).padStart(3, '0')
    topic.run(id, '港区交通 ' + i)
    for (let j = 0; j < eventsPerTopic; j++) {
      const when = new Date(+referenceTime - (j + 1) * 86400000).toISOString()
      const key = id + '-' + j
      event.run(key, when, '航线通告 ' + j, '港区公布新的通行安排。将分阶段实施。', Number(j === 1), when)
      attach.run(id, key)
    }
  }
  db.exec('COMMIT')
  return db
}
