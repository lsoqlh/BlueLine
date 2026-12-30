#!/usr/bin/env node
// Integration tests run in a fresh temporary tree, never on an installed DB or SSH server.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'bl-ops-'))
const bin = join(root, 'bin')
const live = join(root, 'remote.sqlite')
const local = join(root, 'local.sqlite')
const env = {
  PATH: bin + ':' + process.env.PATH, HOME: root, TMPDIR: root,
  BLUE_LINE_PRODUCT_MODE: 'macro', BLUE_LINE_DB_FILE: local,
  DEST: root, LIVE_FIXTURE: live, BACKUP_DIR: join(root, 'offsite'),
}
function run(command, args, overrides = {}, failure = false) {
  const result = spawnSync(command, args, { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 30000 })
  if (result.error) throw result.error
  const output = result.stdout + result.stderr
  assert.equal(result.status === 0, !failure, [command, ...args, output].join(' '))
  return output
}
const node = (args, ...other) => run(process.execPath, args, ...other)
function open(file, fn) {
  const db = new DatabaseSync(file)
  try { return fn(db) } finally { db.close() }
}
const exec = (file, sql) => open(file, db => db.exec(sql))
const ids = file => open(file, db => db.prepare('SELECT id FROM events ORDER BY id').all().map(r => r.id))
const event = id => "INSERT INTO events(id,date,title,summary,created_at,updated_at) VALUES('" + id + "','2020-01-01','zzyy','fixture','t','t');"
function fake(name, body) {
  writeFileSync(join(bin, name), '#!/bin/bash\nset -eu\n' + body + '\n', { mode: 0o700 })
}
function setup() {
  for (const dir of ['server/modules', 'server/shared']) cpSync(join(repo, dir), join(root, dir), { recursive: true })
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'deploy'))
  mkdirSync(bin)
  for (const file of ['server/caliber-words.json', 'server/source-domains.json', 'scripts/init-db.mjs',
    'scripts/db-doctor.mjs', 'scripts/rebuild-derived-state.mjs', 'scripts/import-content-snapshot.mjs',
    'scripts/stage-content-snapshot.mjs', 'deploy/push_local_data.sh', 'deploy/offsite_backup.sh']) {
    cpSync(join(repo, file), join(root, file))
  }
  fake('ssh', `
[[ "$1" == test@fixture ]] || exit 10
shift
export BLUE_LINE_DB_FILE="$LIVE_FIXTURE"
if [[ "$1" == bash ]]; then exec "$@"; fi
exec bash -c "$1"`)
  fake('scp', `
[[ "$1" == test@fixture:* || "$2" == test@fixture:* ]] || exit 10
src="\${1#test@fixture:}"
dest="\${2#test@fixture:}"
if [[ "\${BAD_TRANSFER:-}" == yes ]]; then
  printf 'invalid snapshot' > "$dest"
else
  cp "$src" "$dest"
fi`)
  fake('systemctl', `
echo "$*" >> "$HOME/calls"
case "$1" in
  show) if [[ -e "$HOME/$5.stopped" ]]; then echo inactive; else echo active; fi ;;
  stop) [[ "\${FAIL_STOP:-}" != "$2" ]] || exit 2; touch "$HOME/$2.stopped" ;;
  start) rm -f "$HOME/$2.stopped" ;;
  is-active) [[ ! -e "$HOME/$3.stopped" ]] ;;
  *) exit 3 ;;
esac`)
}

function setupTests() {
  for (const path of [local, live, 'relative.sqlite']) {
    const dbPath = resolve(root, 'server', path)
    const opts = { BLUE_LINE_DB_FILE: path, SQLITE_BIN: join(root, 'missing-sqlite3') }
    assert.match(node(['scripts/init-db.mjs'], opts), /SQLITE_BIN/)
    assert.ok(existsSync(dbPath))
    assert.match(node(['--input-type=module', '-e',
      "import {readStateFile} from './server/shared/state-store.mjs';console.log('read='+readStateFile().stories.length)"], opts), /read=0/)
  }
  assert.ok(!existsSync(join(root, 'server/blueline.sqlite')))
  console.log('PASS: absolute and relative DB paths, CLI unavailable')
}

function rebuildTests() {
  for (const linked of [false, true]) {
    const path = join(root, 'dups-' + linked + '.sqlite')
    const opts = { BLUE_LINE_DB_FILE: path }
    node(['scripts/init-db.mjs'], opts)
    open(path, db => {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0')
      db.exec(event('e1') + event('e2'))
      if (linked) db.exec("INSERT INTO sources(id,name,tier,score) VALUES ('a','One','wire',1),('b','Two','wire',1); INSERT INTO event_sources VALUES('e1','a',''),('e2','a','https://example.org/a'),('e2','b','https://example.org/b')")
      const cmd = ['scripts/rebuild-derived-state.mjs']
      const plan = node(cmd, opts).match(/"planId": "(\w+)"/)[1]
      node([...cmd, '--yes', '--plan=' + plan], opts)
      assert.deepEqual(ids(path), ['e1'])
      if (linked) assert.deepEqual(db.prepare('SELECT url FROM event_sources ORDER BY source_id').all().map(r => r.url), ['https://example.org/a','https://example.org/b'])
      const snapshot = readdirSync(root).find(name => join(root, name).startsWith(path + '.pre-rebuild-'))
      assert.deepEqual(ids(join(root, snapshot)), ['e1','e2'])
      assert.match(node(cmd, opts), /"deletionSurface":\s*\{\s*"total": 0/)
      db.exec(event('e3'))
      const oldPlan = node(cmd, opts).match(/"planId": "(\w+)"/)[1]
      db.exec(`INSERT INTO forecast_events(id,story_id,date,title,evidence_event_ids,created_at,updated_at)
        VALUES('f','story','2020-01-01','new','["e3"]','t','t')`)
      node([...cmd, '--yes', '--plan=' + oldPlan], opts, true)
      assert.deepEqual(ids(path), ['e1','e3'])
    })
  }
  console.log('PASS: duplicate survivor, evidence transfer, idempotence, stale plan, uncheckpointed WAL')
}

function migrationTests() {
  const path = join(root, 'legacy.sqlite')
  const cmd = ['server/shared/db/cutover.mjs', '--db', path]
  exec(path, `CREATE TABLE stories(id TEXT PRIMARY KEY,position INT,data TEXT,updated_at TEXT);
    CREATE TABLE sources(id TEXT PRIMARY KEY,position INT,data TEXT);
    INSERT INTO stories VALUES('s',0,'{"id":"s","title":"Sample","events":[{"id":"e","date":"2020-01-01","title":"News"}]}','t');
    CREATE TABLE stories_legacy(id TEXT)`)
  node(cmd, {}, true)
  assert.equal(open(path, db => db.prepare('SELECT COUNT(*) n FROM stories WHERE data IS NOT NULL').get().n), 1)
  exec(path, 'DROP TABLE stories_legacy')
  node(cmd)
  assert.deepEqual(ids(path), ['e'])
  assert.match(node(cmd), /already verified/)
  exec(path, 'DROP TRIGGER IF EXISTS timeline_events_UPDATE; ALTER TABLE events DROP COLUMN enriched; PRAGMA user_version=2;')
  node(cmd)
  assert.deepEqual(ids(path), ['e'])
  assert.match(node(cmd), /already verified/)
  const fresh = join(root, 'fresh.sqlite')
  exec(fresh, 'PRAGMA user_version=0;')
  node(['server/shared/db/cutover.mjs','--db',fresh])
  assert.match(node(['server/shared/db/cutover.mjs','--db',fresh]), /already verified/)
  console.log('PASS: interrupted, legacy, partial and fresh cutovers')
}

function deploymentTests() {
  const push = ['deploy/push_local_data.sh', 'test@fixture']
  exec(local, event('local') + `
    INSERT INTO event_documents VALUES ('local','doc','wire','https://example.org/doc',NULL,'t','verified','v1');
    INSERT INTO forecast_decisions(forecast_id,phase,cutoff,rule_version,inputs,outcome)
      VALUES ('f','grade','t','v1','{"eligibleIds":["remote"]}','{}');`)
  exec(live, event('remote'))
  run('bash', push, { BAD_TRANSFER: 'yes' }, true)
  assert.deepEqual(ids(live), ['remote'])
  assert.ok(!existsSync(join(root, 'calls')), 'invalid staging must precede service stops')
  run('bash', push, { FAIL_STOP: 'blueline-worker' }, true)
  assert.deepEqual(ids(live), ['remote'])
  assert.match(run('bash', push, { ACCEPT_PROD_ONLY_ROWS: '1' }, true), /Live rows missing or changed/)
  assert.deepEqual(ids(live), ['remote'])
  exec(local, event('remote') + "CREATE TABLE private_test(id TEXT); INSERT INTO private_test VALUES ('private')")
  exec(live, "CREATE TRIGGER fail_insert BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'write blocked'); END;")
  assert.match(run('bash', push, {}, true), /write blocked/)
  assert.deepEqual(ids(live), ['remote'])
  exec(live, 'DROP TRIGGER fail_insert')
  run('bash', push)
  assert.deepEqual(ids(live), ['local','remote'])
  open(live, db => {
    assert.equal(db.prepare('SELECT event_id FROM event_documents').get().event_id, 'local')
    assert.equal(db.prepare('SELECT forecast_id FROM forecast_decisions').get().forecast_id, 'f')
    assert.ok(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='private_test'").get())
  })
  const repair = ['scripts/rebuild-derived-state.mjs']
  const preview = node(repair, { BLUE_LINE_DB_FILE: live })
  assert.match(preview, /"auditEventIds": 2/)
  const plan = preview.match(/"planId": "(\w+)"/)[1]
  node([...repair, '--yes', '--plan=' + plan], { BLUE_LINE_DB_FILE: live })
  assert.deepEqual(ids(live), ['local','remote'], 'keep document and forecast evidence under original event IDs')
  assert.ok(!existsSync(join(root, 'blueline.stopped')) && !existsSync(join(root, 'blueline-worker.stopped')))
  const backup = ['deploy/offsite_backup.sh', 'test@fixture']
  run('bash', backup)
  const original = readdirSync(env.BACKUP_DIR)
  assert.equal(original.length, 1)
  assert.deepEqual(ids(join(env.BACKUP_DIR, original[0])), ['local','remote'])
  exec(live, "PRAGMA foreign_keys=OFF; INSERT INTO story_events VALUES('ghost','local',0,'test','t')")
  assert.match(run('bash', backup, {}, true), /Foreign key violation/)
  exec(live, 'DELETE FROM story_events; DROP TABLE events')
  assert.match(run('bash', backup, { VERIFY: '1' }, true), /ALERT/)
  assert.deepEqual(readdirSync(env.BACKUP_DIR), original)
  console.log('PASS: invalid staging, writer stop, row divergence, transaction rollback, additive import, verified rotation')
}

function rsyncTests() {
  const ledgers = ['reminder-log.json', 'dividend-lookahead-sync.json', 'new-runtime.json']
  const src = join(root, 'rsync-src')
  const dest = join(root, 'rsync-dest')
  for (const dir of [src,dest]) mkdirSync(join(dir, 'shared/db'), { recursive: true })
  writeFileSync(join(src, 'shared/db/code.mjs'), 'new version')
  for (const script of ['upload.sh', 'update_and_test.sh']) {
    const code = readFileSync(join(repo, 'deploy', script), 'utf8')
    const end = code.indexOf('server/ "${SERVER}:${DEST}/server/"')
    const section = code.slice(code.lastIndexOf('rsync ', end), end)
    const filters = Array.from(section.matchAll(/--(include|exclude) '([^']+)'/g), m => '--' + m[1] + '=' + m[2])
    assert.ok(filters.length)
    for (const name of ledgers) writeFileSync(join(dest, name), 'remote')
    for (const variant of ['remote-only','both']) {
      if (variant === 'both') for (const name of ledgers) writeFileSync(join(src, name), 'local')
      run('rsync', ['-r', ...(section.includes('--delete') ? ['--delete'] : []), ...filters, src + '/', dest + '/'])
      for (const name of ledgers) assert.equal(readFileSync(join(dest, name), 'utf8'), 'remote')
      assert.equal(readFileSync(join(dest, 'shared/db/code.mjs'), 'utf8'), 'new version')
    }
    for (const name of ledgers) rmSync(join(src, name))
    rmSync(join(dest, 'shared/db/code.mjs'))
  }
  console.log('PASS: both deployment filters preserve remote-only and divergent ledgers')
}

try {
  setup()
  setupTests()
  rebuildTests()
  migrationTests()
  deploymentTests()
  rsyncTests()
} finally {
  rmSync(root, { recursive: true, force: true })
}
