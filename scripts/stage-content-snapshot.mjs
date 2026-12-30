#!/usr/bin/env node
// Copy only content tables into a new SQLite file. Never transmit a full
// local database containing credentials, private accounts or messages.
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { databasePath } from '../server/shared/db/paths.mjs'
import { CONTENT_TABLES, META_TABLES } from '../server/shared/db/schema.mjs'
import { verifyApplicationSnapshot } from '../server/shared/db/verify.mjs'

const path = process.argv[2]
const source = databasePath()
if (!path || existsSync(path) || !existsSync(source)) throw new Error('Expected existing source and a new stage path')
const db = new DatabaseSync(path)
try {
  db.prepare('ATTACH DATABASE ? AS source').run(source)
  db.exec('BEGIN; PRAGMA defer_foreign_keys=ON;')
  db.exec(META_TABLES)
  for (const table of CONTENT_TABLES) {
    const row = db.prepare("SELECT sql FROM source.sqlite_schema WHERE type='table' AND name=?").get(table)
    if (!row) throw new Error('Missing table: ' + table)
    db.exec(row.sql)
    db.exec('INSERT INTO main.' + table + ' SELECT * FROM source.' + table)
  }
  verifyApplicationSnapshot(db)
  db.exec('COMMIT')
} finally {
  if (db.isTransaction) db.exec('ROLLBACK')
  db.close()
}
