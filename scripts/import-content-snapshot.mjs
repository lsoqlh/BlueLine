#!/usr/bin/env node
// Additive import only. Never replace the live SQLite file, WAL, credentials,
// accounts, sessions, user preferences, feedback, usage records or queue.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, realpathSync } from 'node:fs'
import { CONTENT_TABLES as tables } from '../server/shared/db/schema.mjs'
import { databasePath } from '../server/shared/db/paths.mjs'
import { snapshotBeforeWrite } from '../server/shared/db/snapshot.mjs'
import { verifyApplicationSnapshot } from '../server/shared/db/verify.mjs'

const [staging, backup] = process.argv.slice(2)
const live = databasePath()
if (!staging || !backup || !existsSync(live) || realpathSync(live) === realpathSync(staging)) {
  throw new Error('Usage: node scripts/import-content-snapshot.mjs <staged DB> <new backup path>. A distinct, existing live DB is required.')
}

const db = new DatabaseSync(live)
try {
  db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;')
  db.prepare('ATTACH DATABASE ? AS incoming').run(staging)
  db.exec('BEGIN IMMEDIATE')
  // Compare complete rows under the same lock as the insert. An upload that is
  // stale, divergent or missing a column fails before modifying a single row.
  for (const table of tables) {
    const shape = schema => db.prepare('PRAGMA ' + schema + '.table_info(' + table + ')').all()
    if (!shape('main').length || JSON.stringify(shape('main')) !== JSON.stringify(shape('incoming'))) {
      throw new Error('Schema mismatch: ' + table)
    }
    if (db.prepare('SELECT * FROM main.' + table + ' EXCEPT SELECT * FROM incoming.' + table + ' LIMIT 1').get()) {
      throw new Error('Live rows missing or changed in ' + table + '. Reconcile offline before importing.')
    }
  }
  snapshotBeforeWrite(db, live, backup)
  db.exec('PRAGMA defer_foreign_keys=ON')
  for (const table of tables) {
    db.exec('INSERT INTO main.' + table + ' SELECT * FROM incoming.' + table + ' EXCEPT SELECT * FROM main.' + table)
  }
  // Avoid committing an import that silently skipped a row or broke a query.
  for (const table of tables) {
    if (db.prepare('SELECT * FROM incoming.' + table + ' EXCEPT SELECT * FROM main.' + table + ' LIMIT 1').get()) {
      throw new Error('Incomplete import: ' + table)
    }
  }
  verifyApplicationSnapshot(db)
  db.exec('COMMIT')
  console.log('[import] Committed content. Recovery snapshot:', backup)
} finally {
  if (db.isTransaction) db.exec('ROLLBACK')
  db.close()
}
