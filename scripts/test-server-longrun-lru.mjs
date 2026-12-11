#!/usr/bin/env node
// 纯内存 LRU 回归；零网络、零数据库、零服务。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-server-longrun-lru-'))
process.env.BLUE_LINE_COMMODITY_SPOT_USAGE_FILE = join(workdir, 'unused-usage.json')
process.env.BLUE_LINE_DB_FILE = join(workdir, 'unused.sqlite')
try {
  const { lruCacheGet, lruCacheSet } = await import('../server/modules/collect/quotes.mjs')
  const cache = new Map()
  for (const key of ['a', 'b', 'c']) lruCacheSet(cache, key, { key }, 3)
  assert.equal(lruCacheGet(cache, 'a').key, 'a', '读取应保留并提升热度')
  lruCacheSet(cache, 'd', { key: 'd' }, 3)
  assert.equal(cache.size, 3)
  assert.equal(cache.has('b'), false, '最久未使用的 b 应被淘汰')
  assert.deepEqual([...cache.keys()], ['c', 'a', 'd'])
  lruCacheSet(cache, 'a', null, 3)
  assert.equal(cache.size, 3, '覆写不得增长')
  assert.equal(lruCacheGet(cache, 'a'), null, '负缓存 null 必须保留')
  lruCacheSet(cache, 'e', 1, 0)
  assert.equal(cache.size, 1, '异常上限也保持最小有界语义')
  console.log('PASS - LRU 命中提升、最旧淘汰、覆写与 null 负缓存')
} finally {
  rmSync(workdir, { recursive: true, force: true })
}
