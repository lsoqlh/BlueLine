#!/usr/bin/env node
// /api/state SWR、最终投影与 ETag/304 回归；不启动 HTTP 服务，不碰真实库。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stateEtag } from '../server/shared/state-etag.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-state-'))
const dbPath = join(workdir, 'state.sqlite')
process.env.BLUE_LINE_DB_FILE = dbPath
// limits.mjs 对 TTL 有 1000ms 下限；等待真实 TTL，不用短于下限的假配置制造误判。
process.env.BLUE_LINE_STATE_ASSEMBLY_TTL_MS = '1000'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const migration = readFileSync(join(ROOT, 'server/shared/db/schema.mjs'), 'utf8')
const ddl = [...migration.matchAll(/CREATE TABLE (?!IF NOT EXISTS meta|IF NOT EXISTS state_info)[\s\S]*?\);/g)].map((m) => m[0])
const db = new DatabaseSync(dbPath)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;')
for (const sql of ddl) db.exec(sql)
db.exec(`
  ALTER TABLE stories_v2 RENAME TO stories;
  ALTER TABLE sources_v2 RENAME TO sources;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)

const { persistState, ensureSchemaExtras, assembleState, assembleStateChunked, assembleStateCached, stateCacheInfo, stateContentHash } = await import('../server/shared/db/access.mjs')
const { clientStateProjection } = await import('../server/shared/state-store.mjs')
ensureSchemaExtras(db)
const event = (id) => ({ id, date: '2026-12-01', title: `工业企业利润同比增长 ${id}`, summary: `工业企业利润同比增长 ${id}，国家统计局发布数据。`, major: false, tags: [], tickers: [], sourceIds: [] })
const makeState = (title) => ({
  stories: [{
    id: 'topic-a', kind: 'topic', title, dek: '', status: 'active', urgency: 3,
    tags: [], tickers: [], lastRefreshed: 1, nextRefreshIn: 0,
    analysis: { at: '2026-12-01T00:00:00Z', text: 'detail' }, record: { event: { total: 1 } },
    events: [event('e1'), event('e2'), event('e3')],
  }],
  sources: [], meta: { fixture: true },
})

try {
  persistState(db, makeState('初始标题'))
  const assembled = assembleStateCached(db)
  assert.equal(assembled.stories[0].events.length, 3, '夹具事件应实际入库并组装')
  const projectionState = makeState('初始标题')
  const hash = stateContentHash(projectionState)
  const full1 = clientStateProjection(projectionState, hash, { maxStoryEvents: 1, omitDetail: false })
  const full2 = clientStateProjection(projectionState, hash, { maxStoryEvents: 1, omitDetail: false })
  assert.equal(full1, full2, '同 hash + full 应直接命中最终投影')
  assert.equal(full1.body.stories[0].events.length, 0, '列表投影保持 events 分离契约')
  assert.equal(full1.body.stories[0].eventTotal, 3, 'eventTotal 保留完整事件数')
  assert.ok(full1.body.stories[0].analysis && full1.body.stories[0].record)
  const omit = clientStateProjection(projectionState, hash, { maxStoryEvents: 1, omitDetail: true })
  assert.notEqual(omit.body, full1.body, 'omit 不得复用 full 投影')
  assert.equal(omit.body.stories[0].analysis, undefined)
  assert.equal(omit.body.stories[0].record, undefined)
  const fullEtag = stateEtag(hash, full1.variant)
  const omitEtag = stateEtag(hash, omit.variant)
  assert.equal(stateEtag(hash, full2.variant), fullEtag, '同变体同 ETag，可返回 304')
  assert.notEqual(fullEtag, omitEtag, '跨 detail 变体不得误 304')
  console.log('ok - 最终投影复用、detail 隔离与条件 304 ETag')

  persistState(db, makeState('写后标题'))
  const afterWrite = assembleStateCached(db, { staleWhileRevalidate: true })
  const writeHash = stateCacheInfo().hash
  assert.notEqual(writeHash, hash)
  assert.equal(afterWrite.stories[0].title, '写后标题')
  const afterWriteProjection = clientStateProjection(afterWrite, writeHash, { maxStoryEvents: 1, omitDetail: false })
  assert.notEqual(afterWriteProjection.body, full1.body)
  assert.notEqual(stateEtag(writeHash, afterWriteProjection.variant), fullEtag)
  console.log('ok - 本进程写后立即可见，旧投影/旧 ETag 不复用')

  const builtAt = stateCacheInfo().builtAt
  await sleep(1100)
  let unchangedAssemblies = 0
  const stale = assembleStateCached(db, {
    staleWhileRevalidate: true,
    assembleImpl: (conn) => { unchangedAssemblies++; return assembleState(conn) },
  })
  assert.equal(stale, afterWrite, 'TTL 到期且代际不变时直接返回现条目')
  assert.ok(stateCacheInfo().builtAt > builtAt, '代际不变应延长缓存有效期')
  await sleep(30)
  assert.equal(unchangedAssemblies, 0, '无代际变化不得发生同步或延迟 assemble')
  assert.equal(stateCacheInfo().hash, writeHash, '无写入时内容哈希/ETag 稳定')
  console.log('ok - TTL 到期只做代际检查，无变化零 assemble，无后台重活')

  const beforeExternal = assembleStateCached(db, { staleWhileRevalidate: true })
  let externalAssemblies = 0
  const other = new DatabaseSync(dbPath)
  other.prepare(`UPDATE stories SET title=? WHERE id='topic-a'`).run('外部连接标题')
  other.close()
  const afterExternal = assembleStateCached(db, {
    staleWhileRevalidate: true,
    assembleImpl: (conn) => { externalAssemblies++; return assembleState(conn) },
  })
  assert.equal(externalAssemblies, 1, '外部代际变化必须同步组装一次')
  assert.notEqual(afterExternal, beforeExternal, '外部写代际变化不能吃旧条目')
  assert.equal(afterExternal.stories[0].title, '外部连接标题')
  console.log('ok - 外部连接写入同步触发新代际，写后状态不陈旧')

  // 让出事件循环时，共享写连接仍能提交。该次分段读取须保留起始快照。
  let yields = 0
  const chunked = await assembleStateChunked(db, async () => {
    assert.equal(db.isTransaction, false)
    if (++yields === 2) persistState(db, makeState('分段读取时更新'))
  })
  assert.ok(yields >= 2)
  assert.equal(chunked.stories[0].title, '外部连接标题')
  assert.equal(assembleStateCached(db).stories[0].title, '分段读取时更新')
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec("UPDATE stories SET title='未提交'")
    assert.equal(assembleStateCached(db).stories[0].title, '未提交')
  } finally {
    db.exec('ROLLBACK')
  }
  assert.equal(assembleStateCached(db).stories[0].title, '分段读取时更新')

  // 持久故障在退避窗口内只尝试一次；窗口结束后允许恢复，不靠每请求重试制造风暴。
  persistState(db, makeState('退避前标题'))
  let failedAssemblies = 0
  const failingOptions = {
    staleWhileRevalidate: true,
    failureBackoffMs: 40,
    assembleImpl: () => { failedAssemblies++; throw new Error('injected persistent assemble failure') },
  }
  for (let i = 0; i < 5; i++) assert.throws(() => assembleStateCached(db, failingOptions), /injected persistent/)
  assert.equal(failedAssemblies, 1, '退避窗口内五个请求只能组装一次')
  await sleep(60)
  assert.equal(assembleStateCached(db, { staleWhileRevalidate: true }).stories[0].title, '退避前标题')
  console.log('ok - 持续组装失败指数退避，窗口后可恢复')

  console.log('PASS - state 代际门控 / 失败退避 / 最终投影 / ETag 新鲜度回归')
} finally {
  if (db.isTransaction) db.exec('ROLLBACK')
  db.close()
  rmSync(workdir, { recursive: true, force: true })
}
