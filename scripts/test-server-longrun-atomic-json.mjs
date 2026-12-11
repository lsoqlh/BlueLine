#!/usr/bin/env node
// JSON 台账原子替换与损坏降级；全部文件/数据库位于 workspace 临时目录。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-json-'))
const dbPath = join(workdir, 'ledger.sqlite')
process.env.BLUE_LINE_DB_FILE = dbPath
process.env.SERVER_CRON_ENABLED = '0'
process.env.BLUE_LINE_PRODUCT_MODE = 'full'
const { readJsonLedger, writeJsonLedgerAtomic } = await import('../server/shared/atomic-json.mjs')
const migration = readFileSync(join(ROOT, 'server/shared/db/schema.mjs'), 'utf8')
const db = new DatabaseSync(dbPath)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;')
for (const match of migration.matchAll(/CREATE TABLE (?!IF NOT EXISTS meta|IF NOT EXISTS state_info)[\s\S]*?\);/g)) db.exec(match[0])
db.exec(`
  ALTER TABLE stories_v2 RENAME TO stories;
  ALTER TABLE sources_v2 RENAME TO sources;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)

let cronDb = null
try {
  const file = join(workdir, 'ledger.json')
  assert.deepEqual(readJsonLedger(join(workdir, 'missing.json'), { checked: {} }), { checked: {} }, '仅 ENOENT 可采用默认空进度')
  writeJsonLedgerAtomic(file, { checked: { 'BHP.AX': '2026-12-01' }, generation: 1 })
  writeJsonLedgerAtomic(file, { checked: { 'BHP.AX': '2026-12-08' }, generation: 2 })
  assert.equal(readJsonLedger(file).generation, 2)
  assert.equal(readJsonLedger(file).checked['BHP.AX'], '2026-12-08')
  assert.deepEqual(readdirSync(workdir).filter((name) => name.includes('.tmp')), [], '成功写后不得遗留临时文件')
  console.log('ok - 同目录原子替换、持久化内容可读、无临时文件残留')

  writeFileSync(file, '{broken json', 'utf8')
  assert.throws(() => readJsonLedger(file), (err) => err?.code === 'JSON_LEDGER_INVALID')
  assert.equal(readFileSync(file, 'utf8'), '{broken json', '损坏读取不得改写原文件')
  const cyclic = {}; cyclic.self = cyclic
  writeJsonLedgerAtomic(file, { generation: 3 })
  assert.throws(() => writeJsonLedgerAtomic(file, cyclic))
  assert.equal(readJsonLedger(file).generation, 3, '序列化失败不得破坏上一份完整台账')
  const occupied = join(workdir, 'occupied')
  mkdirSync(occupied)
  assert.throws(() => writeJsonLedgerAtomic(occupied, { value: 1 }))
  assert.deepEqual(readdirSync(workdir).filter((name) => name.includes('.tmp')), [], '失败路径也必须清理临时文件')
  console.log('ok - 损坏显式报错，失败保留旧文件并清理临时文件')

  // 分红真身：损坏台账必须在任何 universe 查询/上游调用之前非致命跳过。
  const dividendPath = join(workdir, 'dividend.json')
  writeFileSync(dividendPath, '{broken dividend', 'utf8')
  process.env.BLUE_LINE_DIVIDEND_SYNC_FILE = dividendPath
  const { runDividendSync } = await import('../server/pipeline.mjs')
  assert.equal(await runDividendSync({ now: Date.parse('2026-12-08T01:00:00Z') }), null)
  assert.equal(readFileSync(dividendPath, 'utf8'), '{broken dividend')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0, '损坏不得按零进度重扫或注入事件')
  console.log('ok - 分红台账损坏：本轮跳过、文件不改、事件零写入')

  // quotes 在独立进程按临时路径加载，分别验证健康写与损坏保守降级。
  const quotesProbe = `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    const { commoditySpotBudgetOk, noteCommoditySpotCall } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'server/modules/collect/quotes.mjs')).href)})
    if (process.env.PROBE_MODE === 'healthy') {
      assert.equal(commoditySpotBudgetOk(), true)
      assert.equal(noteCommoditySpotCall('sunsirs', true), true)
      const saved = JSON.parse(readFileSync(process.env.BLUE_LINE_COMMODITY_SPOT_USAGE_FILE, 'utf8'))
      assert.equal(saved.sources.sunsirs, 1)
      assert.equal(saved.gated, 1)
      assert.equal(commoditySpotBudgetOk(), true)
    } else {
      const before = readFileSync(process.env.BLUE_LINE_COMMODITY_SPOT_USAGE_FILE, 'utf8')
      assert.equal(commoditySpotBudgetOk(), false)
      assert.equal(noteCommoditySpotCall('sunsirs', true), false)
      assert.equal(readFileSync(process.env.BLUE_LINE_COMMODITY_SPOT_USAGE_FILE, 'utf8'), before)
    }
  `
  for (const mode of ['healthy', 'corrupt']) {
    const usagePath = join(workdir, `commodity-${mode}.json`)
    if (mode === 'corrupt') writeFileSync(usagePath, '{bad usage', 'utf8')
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', quotesProbe], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PROBE_MODE: mode, BLUE_LINE_COMMODITY_SPOT_USAGE_FILE: usagePath },
      timeout: 20_000,
    })
    assert.equal(result.status, 0, `${mode} quotes probe failed:\n${result.stdout}\n${result.stderr}`)
    if (mode === 'corrupt') assert.match(result.stdout, /保守停用上游预算调用/)
  }
  console.log('ok - 商品用量健康原子写；损坏拒绝预算调用且不覆盖坏文件')

  console.log('PASS - JSON 台账原子写 / 损坏跳过 / 商品预算保守降级')
} finally {
  if (db.isTransaction) db.exec('ROLLBACK')
  db.close()
  try {
    const { nodeDb } = await import('../server/shared/state-store.mjs')
    cronDb = nodeDb()
    cronDb.close()
  } catch { /* 未打开或已关闭 */ }
  rmSync(workdir, { recursive: true, force: true })
}
