import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, rmSync } from 'node:fs'

export function checkIntegrity(db) {
  const result = db.prepare('PRAGMA integrity_check').get()
  if (result?.integrity_check !== 'ok') throw new Error('SQLite integrity_check failed')
}

export function checkReferences(db) {
  const broken = db.prepare('PRAGMA foreign_key_check').get()
  if (broken) throw new Error('Foreign key violation in ' + broken.table)
}

// The caller owns BEGIN IMMEDIATE and has made no changes yet. A separate reader
// includes committed WAL pages while the caller excludes competing writers.
export function snapshotBeforeWrite(db, source, destination) {
  if (!db.isTransaction || existsSync(destination)) throw new Error('Expected a write transaction and a new backup path')
  const reader = new DatabaseSync(source, { readOnly: true })
  let created = false
  try {
    reader.prepare('VACUUM INTO ?').run(destination)
    created = true
    chmodSync(destination, 0o600)
    const backup = new DatabaseSync(destination, { readOnly: true })
    try {
      checkIntegrity(backup)
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
      for (const { name } of tables) {
        const table = '"' + name.replaceAll('"', '""') + '"'
        const count = 'SELECT count(*) n FROM ' + table
        if (db.prepare(count).get().n !== backup.prepare(count).get().n) throw new Error('Incomplete backup table ' + name)
      }
      // Match the actual protected IDs as well as row counts.
      for (const { name } of tables.filter(t => ['events','stories','sources','forecast_events'].includes(t.name))) {
        const sql = 'SELECT id FROM "' + name + '" ORDER BY id'
        const saved = backup.prepare(sql).iterate()
        for (const { id } of db.prepare(sql).iterate()) {
          if (saved.next().value?.id !== id) throw new Error('Backup ID mismatch in ' + name)
        }
        saved.return()
      }
    } finally { backup.close() }
    return destination
  } catch (err) {
    if (created) rmSync(destination, { force: true })
    throw err
  } finally { reader.close() }
}
