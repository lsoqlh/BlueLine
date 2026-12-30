// 在停服窗口运行 node server/shared/db/cutover.mjs [--db path]。
// v2 只表示表名已切换。v3 表示增量列、读路径与外键检查在同一事务中通过。
import { DatabaseSync } from 'node:sqlite'
import { runNormalizeMigration } from './migrate-normalize.mjs'
import { databaseArgument } from './paths.mjs'
import { ensureBaseSchema, META_TABLES } from './schema.mjs'
import { checkReferences } from './snapshot.mjs'
import { cutoverToNormalized, ensureSchemaExtras, assembleState } from './access.mjs'

const dbPath = databaseArgument(process.argv.slice(2))
const VERSION = 3

function verify(db) {
  checkReferences(db)
  const state = assembleState(db)
  const first = state.stories.find(s => s.kind === 'topic')
  if (first && !db.prepare('SELECT 1 FROM stories WHERE id=?').get(first.id)) {
    throw new Error('Failed to read back story ' + first.id)
  }
  console.log('[cutover] stories=%d sources=%d', state.stories.length, state.sources.length)
}

const probe = new DatabaseSync(dbPath, { readOnly: true })
let ready = false
try {
  const { user_version: version } = probe.prepare('PRAGMA user_version').get()
  if (version > VERSION) throw new Error('Database is newer than this cutover tool')
  if (version === VERSION) {
    verify(probe)
    ready = true
  }
} finally { probe.close() }

if (!ready) {
  runNormalizeMigration(dbPath, {
    finalize(db, legacy) {
      if (legacy) cutoverToNormalized(db)
      else ensureBaseSchema(db)
      db.exec(META_TABLES)
      ensureSchemaExtras(db)
      verify(db)
      db.exec('PRAGMA user_version = ' + VERSION)
    },
  })
}
console.log('[cutover] schema v%d %s', VERSION, ready ? 'already verified' : 'committed')
