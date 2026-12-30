import { assembleState, storyDetailFull } from './access.mjs'
import { checkIntegrity, checkReferences } from './snapshot.mjs'

// Verification must not run openDb/ensureSchemaExtras. A restore test should
// fail if the stored snapshot cannot satisfy the application read contract.
export function verifyApplicationSnapshot(db) {
  checkIntegrity(db)
  checkReferences(db)
  const counts = {}
  for (const table of ['stories', 'events', 'stock_market', 'forecast_events', 'sources', 'event_sources', 'story_events', 'event_entities', 'subject_tags', 'event_subject_tags', 'entities', 'meta', 'state_info']) {
    counts[table] = db.prepare('SELECT count(*) n FROM ' + table).get().n
  }
  const state = assembleState(db)
  const first = state.stories.find(s => s.kind === 'topic')
  if (first && storyDetailFull(db, first.id)?.id !== first.id) throw new Error('Story read failed')
  if (counts.stories && !first) {
    const sample = db.prepare('SELECT id FROM stories ORDER BY id LIMIT 1').get()
    if (storyDetailFull(db, sample.id)?.id !== sample.id) throw new Error('No readable story in backup')
  }
  return counts
}
