#!/usr/bin/env node
// 运维整改隔离回归：不 SSH、不发 webhook、不重启、不触真实 DB/备份/账本。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = mkdtempSync(path.join(tmpdir(), 'bl-ops-longrun-'))
let passed = 0
const pass = (name) => { passed++; console.log(`ok ${passed} - ${name}`) }

function run(cmd, args, { cwd = ROOT, env = {}, allowFailure = false } = {}) {
  const result = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (!allowFailure) {
    assert.equal(result.status, 0, `${cmd} ${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  }
  return result
}

function executable(file, text) {
  writeFileSync(file, text)
  chmodSync(file, 0o755)
}

function section(text, start, end) {
  const from = text.indexOf(start)
  assert.notEqual(from, -1, `缺少输出段 ${start}`)
  const to = end ? text.indexOf(end, from + start.length) : -1
  return text.slice(from, to === -1 ? undefined : to)
}

try {
  console.log('# sync：活进程拒绝、pgrep 自匹配、SQLite 快照与 dry-run 安装')
  const syncRoot = path.join(TMP, 'sync-root')
  mkdirSync(path.join(syncRoot, 'server', 'backups'), { recursive: true })
  const fakeBin = path.join(TMP, 'fake-bin')
  mkdirSync(fakeBin)
  const psFixture = path.join(TMP, 'ps-active.txt')
  // The sync guard ignores its shell PID and parent. The test runner's parent
  // is the shell's grandparent, so it cannot collide with either one.
  const writerPid = process.ppid
  writeFileSync(psFixture, `  ${writerPid} /opt/homebrew/bin/node ${syncRoot}/server/index.mjs\n`)
  executable(path.join(fakeBin, 'ps'), '#!/bin/bash\ncat "$PS_FIXTURE"\n')
  const callLog = path.join(TMP, 'unexpected-calls.log')
  for (const cmd of ['ssh', 'scp', 'sqlite3']) {
    executable(path.join(fakeBin, cmd), `#!/bin/bash\nprintf '%s %s\\n' '${cmd}' "$*" >> '${callLog}'\nexit 97\n`)
  }
  const active = run('bash', ['deploy/sync_server_data.sh'], {
    env: {
      SYNC_ROOT: syncRoot,
      PS_FIXTURE: psFixture,
      PATH: `${fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      SSH_KEY: '/tmp/no-ops-test-key',
    },
    allowFailure: true,
  })
  assert.notEqual(active.status, 0)
  assert.match(active.stderr, /拒绝同步/)
  assert.ok(active.stderr.includes(`${writerPid}|`), active.stderr)
  assert.equal(existsSync(callLog), false, '活进程拒绝前不得调用 ssh/scp/sqlite3')
  pass('活 web 进程触发清晰拒绝，且未进入任何外部命令')

  const guardFixture = path.join(TMP, 'ps-guard.txt')
  writeFileSync(guardFixture, [
    '  500 /bin/bash -c pgrep -f server/index.mjs',
    '  501 /usr/bin/pgrep -f server/worker.mjs',
    `  502 /bin/bash -c node ${syncRoot}/server/index.mjs`,
    '  503 /opt/homebrew/bin/node server/worker.mjs',
    '  504 node server/shared/cron-child.mjs',
    '  505 node ./server/index.mjs',
    '  506 node /another/repository/server/index.mjs',
    '',
  ].join('\n'))
  const guardScript = `
export SYNC_SERVER_DATA_SOURCE_ONLY=1 SYNC_ROOT='${syncRoot}'
source deploy/sync_server_data.sh
ps() { cat '${guardFixture}'; }
kill() { return 0; }
process_cwd() {
  case "$1" in
    503) printf '%s\\n' '${syncRoot}' ;;
    504) printf '%s\\n' '/another/repository' ;;
    505) return 1 ;;
    *) return 1 ;;
  esac
}
local_db_writer_records
`
  const guard = run('bash', ['-c', guardScript])
  const records = guard.stdout.trim().split('\n').filter(Boolean)
  assert.equal(records.length, 2, guard.stdout)
  assert.match(records[0], /^503\|/)
  assert.match(records[1], /^505\|.*cwd 无法确认/)
  assert.doesNotMatch(guard.stdout, /\b500\|/)
  assert.doesNotMatch(guard.stdout, /\b501\|/)
  assert.doesNotMatch(guard.stdout, /\b502\|/)
  assert.doesNotMatch(guard.stdout, /\b504\|/)
  assert.doesNotMatch(guard.stdout, /\b506\|/)
  pass('精确识别相对路径 worker，并排除 pgrep/ shell 自匹配与其它实例')

  const psFailure = run('bash', ['-c', `
export SYNC_SERVER_DATA_SOURCE_ONLY=1 SYNC_ROOT='${syncRoot}'
source deploy/sync_server_data.sh
ps() { return 1; }
if assert_no_local_db_writers; then exit 0; else exit 23; fi
`], { allowFailure: true })
  assert.equal(psFailure.status, 23, '进程枚举失败必须失败关闭')
  assert.match(psFailure.stderr, /不能可靠确认/)
  pass('ps 故障时失败关闭，不把未知当作已停服')

  const dbDir = path.join(syncRoot, 'server')
  const localDb = path.join(dbDir, 'blueline.sqlite')
  run('sqlite3', [localDb, 'PRAGMA journal_mode=WAL; CREATE TABLE sample(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO sample(v) VALUES (\'from-wal-safe-snapshot\');'])
  writeFileSync(`${localDb}-wal`, 'fake-sidecar-must-stay')
  writeFileSync(`${localDb}-shm`, 'fake-shm-must-stay')
  writeFileSync(path.join(dbDir, 'data.json'), '{"test":true}\n')
  const beforeMain = readFileSync(localDb)
  run('bash', ['-c', `
export SYNC_SERVER_DATA_SOURCE_ONLY=1 SYNC_ROOT='${syncRoot}' SYNC_STAMP='20261208-010203'
source deploy/sync_server_data.sh
backup_local_data
`])
  const localBackup = path.join(dbDir, 'backups', 'local-before-server-sync-20261208-010203.sqlite')
  assert.equal(existsSync(localBackup), true)
  assert.deepEqual(readFileSync(localDb), beforeMain, '备份不得改写主库')
  assert.equal(existsSync(`${localBackup}-wal`), false, '不得把活 WAL 搬成备份 sidecar')
  assert.equal(existsSync(`${localBackup}-shm`), false, '不得把活 SHM 搬成备份 sidecar')
  const backupValue = run('sqlite3', [localBackup, 'PRAGMA integrity_check; SELECT v FROM sample;'])
  assert.equal(backupValue.stdout.trim(), 'ok\nfrom-wal-safe-snapshot')
  pass('本地旧库经 SQLite .backup 生成一致快照，主库不变且 sidecar 未被搬移')

  const downloaded = path.join(dbDir, 'backups', 'server-sync-20261208-010203.sqlite')
  copyFileSync(localBackup, downloaded)
  writeFileSync(localDb, 'live-main-must-not-change')
  writeFileSync(`${localDb}-wal`, 'live-wal-must-not-change')
  writeFileSync(`${localDb}-shm`, 'live-shm-must-not-change')
  const dry = run('bash', ['-c', `
export SYNC_SERVER_DATA_SOURCE_ONLY=1 SYNC_ROOT='${syncRoot}' SYNC_STAMP='20261208-010203' SYNC_DRY_RUN=1
source deploy/sync_server_data.sh
ps() { printf ''; }
install_downloaded_snapshot
`])
  assert.match(dry.stdout, /DRY-RUN: staging=/)
  assert.equal(readFileSync(localDb, 'utf8'), 'live-main-must-not-change')
  assert.equal(readFileSync(`${localDb}-wal`, 'utf8'), 'live-wal-must-not-change')
  assert.equal(readFileSync(`${localDb}-shm`, 'utf8'), 'live-shm-must-not-change')
  const syncSource = readFileSync(path.join(ROOT, 'deploy/sync_server_data.sh'), 'utf8')
  assert.match(syncSource, /assert_no_local_db_writers\s+rm -f "\$\{LOCAL_SQLITE\}-wal" "\$\{LOCAL_SQLITE\}-shm"\s+mv -f "\$\{INSTALL_TMP\}" "\$\{LOCAL_SQLITE\}"/)
  pass('同目录 staging 的 dry-run 不替换文件；真实路径保持最终守卫→sidecar→原子 mv 顺序')

  console.log('# backups：部署快照进入现有轮换池')
  const upload = readFileSync(path.join(ROOT, 'deploy/upload.sh'), 'utf8')
  const push = readFileSync(path.join(ROOT, 'deploy/push_local_data.sh'), 'utf8')
  assert.match(upload, /\$\{DEST\}\/server\/backups\/pre-deploy-/)
  assert.match(push, /\$\{DEST\}\/server\/backups\/pre-push-/)
  assert.doesNotMatch(upload, /\$\{DEST\}\/backups/)
  assert.doesNotMatch(push, /\$\{DEST\}\/backups/)

  const rotationRoot = path.join(TMP, 'rotation-root')
  mkdirSync(path.join(rotationRoot, 'scripts'), { recursive: true })
  mkdirSync(path.join(rotationRoot, 'server', 'backups'), { recursive: true })
  mkdirSync(path.join(rotationRoot, 'server', 'shared'), { recursive: true })
  copyFileSync(path.join(ROOT, 'scripts/rotate-backups.mjs'), path.join(rotationRoot, 'scripts/rotate-backups.mjs'))
  copyFileSync(path.join(ROOT, 'server/shared/backup-policy.mjs'), path.join(rotationRoot, 'server/shared/backup-policy.mjs'))
  writeFileSync(path.join(rotationRoot, 'server/shared/maintenance.mjs'), 'export const BACKUP_KEEP = 14\n')
  const oldBackup = path.join(rotationRoot, 'server/backups/pre-deploy-20261201-000000.sqlite')
  const newBackup = path.join(rotationRoot, 'server/backups/pre-push-20261208-000000.sqlite')
  writeFileSync(oldBackup, 'old')
  writeFileSync(newBackup, 'new')
  const now = Date.now() / 1000
  utimesSync(oldBackup, now - 7200, now - 7200)
  utimesSync(newBackup, now, now)
  const rotation = run(process.execPath, ['scripts/rotate-backups.mjs', '--scope=pool', '--keep=1'], { cwd: rotationRoot })
  assert.match(section(rotation.stdout, '【将保留】', '【白名单保护'), /pre-push-20261208-000000\.sqlite/)
  assert.match(section(rotation.stdout, '【将删除】', '【只列不删'), /pre-deploy-20261201-000000\.sqlite/)
  assert.equal(existsSync(oldBackup), true)
  assert.equal(existsSync(newBackup), true)
  pass('pre-deploy/pre-push 路径和 .sqlite 命名被现有轮换识别，干跑未删除')

  console.log('# deploy：rsync 排除表与同版重启')
  const update = readFileSync(path.join(ROOT, 'deploy/update_and_test.sh'), 'utf8')
  const requiredExcludes = [
    'data.json*', 'blueline.sqlite*', '*.sqlite*', 'backfill-cache.json', 'usage-meter.json', '.env*',
    'backups/', 'datapro-usage.json', '*.tmp', 'dividend-sync.json', 'calendar-sync.json',
    'market-sync-failures.json', 'eodhd-no-coverage.json', 'eodhd-usage.json',
    'eodhd-news-backfill-ledger-*.json', '.ris-cache/', 'announcement-sync.json', 'param-extract-sync.json',
    'eodhd-news-cache.json', 'eodhd-news-history-ledger-*.json', 'eodhd-short-history.json',
    'hkex-boardlot.json', 'delisted-candidates.json', 'commodity-spot-usage.json',
    'industry-auto.json', 'industry-semi.json', 'pdf-cache.json', 'pipeline-batch-ledger-*.json',
    'blueline.log', '.DS_Store',
  ]
  const serverRsyncBlock = (text) => {
    const target = 'server/ "${SERVER}:${DEST}/server/"'
    const end = text.indexOf(target)
    assert.notEqual(end, -1, '找不到 server rsync 目标')
    const start = text.lastIndexOf('rsync ', end)
    assert.notEqual(start, -1, '找不到 server rsync 起点')
    return text.slice(start, end + target.length)
  }
  const uploadBlock = serverRsyncBlock(upload)
  const updateBlock = serverRsyncBlock(update)
  const excludesOf = (block) => new Set([...block.matchAll(/--exclude '([^']+)'/g)].map((match) => match[1]))
  const uploadExcludes = excludesOf(uploadBlock)
  const updateExcludes = excludesOf(updateBlock)
  for (const exclude of requiredExcludes) {
    assert.equal(uploadExcludes.has(exclude), true, `upload.sh 漏排除 ${exclude}`)
    assert.equal(updateExcludes.has(exclude), true, `update_and_test.sh 漏排除 ${exclude}`)
  }
  for (const exclude of uploadExcludes) assert.equal(updateExcludes.has(exclude), true, `update 与 upload 交集漏项 ${exclude}`)
  assert.doesNotMatch(updateBlock, /--delete/, '保留 update_and_test.sh 原有不 delete server/ 的行为')
  assert.match(upload, /systemctl restart blueline blueline-worker && systemctl is-active blueline blueline-worker/)
  assert.match(update, /systemctl restart blueline blueline-worker && systemctl is-active blueline blueline-worker/)
  pass('全部运行时排除项对齐，保留脚本参数差异，web/worker 同批重启')

  console.log('# soak：bytes/MiB、阈值边界、连续 FAIL mock 告警与禁用')
  const soak = await import(`${pathToFileURL(path.join(ROOT, 'scripts/soak-check.mjs')).href}?ops-test=${Date.now()}`)
  assert.equal(soak.formatBytesMiB(2_000_000), '2000000 bytes（1.91 MiB）')
  assert.match(soak.formatBytesMiB(2_000_000), /bytes（.* MiB）/)
  assert.equal(soak.stateBytesOk(100_000, true), false)
  assert.equal(soak.stateBytesOk(100_001, true), true)
  assert.equal(soak.stateBytesOk(2_000_000, true), false)
  assert.equal(soak.stateBytesOk(5_000_000, false), false)
  assert.equal(soak.stateBytesOk(30_000_000, false), false)
  assert.equal(soak.viewBytesOk(100_000), false)
  assert.equal(soak.viewBytesOk(3_000_000), false)
  pass('显示同时含原始 bytes 与 MiB，所有既有严格阈值边界保持不变')

  const ledger = [
    '| 2026-12-04 | **PASS** | ok |',
    '| 2026-12-05 | **FAIL** | one |',
    '| 2026-12-06 | ~~FAIL~~ **判无效** | 不计 |',
    '| 2026-12-07 | **FAIL** | two |',
    '| 2026-12-08 | **FAIL** | three |',
  ].join('\n')
  assert.equal(soak.previousConsecutiveFailures(ledger), 2)
  const calls = []
  const notify = async (...args) => { calls.push(args) }
  const failures = [{ name: '/api/state 热', value: '2000000 bytes（1.91 MiB）', verdict: 'FAIL', note: '体积超限' }]
  const first = await soak.notifySoakFailures({ failures, consecutiveFailures: 1, day: '2026-12-08', env: {}, notify })
  assert.equal(first.length, 1)
  assert.equal(calls[0][0], 'soak-check FAIL')
  assert.deepEqual(calls[0][3], { throttleKey: 'any-fail' })
  calls.length = 0
  const second = await soak.notifySoakFailures({ failures, consecutiveFailures: 2, day: '2026-12-09', env: {}, notify })
  assert.equal(second.length, 2)
  assert.deepEqual(calls.map((call) => call[3]), [{ throttleKey: 'any-fail' }, { throttleKey: 'consecutive-fail' }])
  assert.equal(calls[1][2].consecutiveFailures, 2)
  pass('任一 FAIL 与连续 FAIL 均触达 mock 告警，节流键不随日期/读数变化')

  const throttleProbe = run(process.execPath, ['--input-type=module', '-e', `
    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(String(url))
      return { ok: true, json: async () => ({ code: 0 }) }
    }
    const { notifyOpsError } = await import('./server/shared/alerting.mjs')
    await notifyOpsError('soak-check FAIL', new Error('day-one'), {}, { throttleKey: 'any-fail' })
    await notifyOpsError('soak-check FAIL', new Error('day-two-dynamic-message'), {}, { throttleKey: 'any-fail' })
    await notifyOpsError('soak-check 连续 FAIL', new Error('separate-alert'), {}, { throttleKey: 'consecutive-fail' })
    console.log(JSON.stringify({ fetchCalls: calls.length }))
  `], {
    env: {
      BLUE_LINE_ALERT_WEBHOOK_URL: 'https://ops-test.invalid/webhook',
      BLUE_LINE_ALERT_MIN_INTERVAL_MS: '600000',
    },
  })
  assert.deepEqual(JSON.parse(throttleProbe.stdout), { fetchCalls: 2 })
  pass('真实告警函数在 fetch mock 下按稳定键节流，动态消息不绕过间隔')

  for (const env of [{ SOAK_SILENT: '1' }, { SOAK_DISABLE_ALERTS: '1' }, { SOAK_ALERTS: '0' }, { SOAK_TEST: '1' }]) {
    calls.length = 0
    const deliveries = await soak.notifySoakFailures({ failures, consecutiveFailures: 3, day: '2026-12-10', env, notify })
    assert.equal(deliveries.length, 0)
    assert.equal(calls.length, 0)
  }
  calls.length = 0
  assert.equal((await soak.notifySoakFailures({ failures: [], consecutiveFailures: 0, day: '2026-12-10', env: {}, notify })).length, 0)
  assert.equal(calls.length, 0)
  pass('SOAK_SILENT、显式禁用、测试模式与 PASS 均不调用告警通道')

  console.log(`\nPASS: ${passed} 组运维隔离回归（0 SSH / 0 webhook / 0 restart / 0 真实 DB 写入）`)
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
