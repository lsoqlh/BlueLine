// 指标。模拟连续 3 个不同自然日 sweep 空窗（旧口径 tracked 会在第 3 天翻为 0），断言
// 新口径下 tracked 保持 1、empty_streak=3（计数保留）；再验证 sweep 链到新事件时
// empty_streak 清零、tracked 仍 1。
// 运行：node scripts/test-delisted-empty-tracked.mjs
import { existsSync, unlinkSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { openDb, persistState, stockStoryId } from '../server/shared/db/access.mjs'

const DBPATH = '/tmp/bl-delisted-empty-tracked-test.sqlite'
if (existsSync(DBPATH)) unlinkSync(DBPATH)

let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 最小表（persistStockEntity 路径实际用到的；其余表 prepare 懒绑定不触发 run）
const pre = new DatabaseSync(DBPATH)
pre.exec(`
CREATE TABLE entities (
  ref TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'company', name TEXT, name_zh TEXT, aliases TEXT,
  ticker TEXT UNIQUE, lat REAL, lon REAL, place TEXT, featured INTEGER NOT NULL DEFAULT 0,
  tracked INTEGER NOT NULL DEFAULT 0, metadata TEXT, status TEXT, urgency INTEGER NOT NULL DEFAULT 3,
  query TEXT, query_en TEXT, started_at INTEGER, forecast_at INTEGER, forecast TEXT,
  analysis_at INTEGER, analysis TEXT, last_refreshed_ms INTEGER NOT NULL DEFAULT 0,
  next_refresh_in INTEGER NOT NULL DEFAULT 0, updated_by_agent TEXT, updated_at TEXT,
  empty_streak INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE events (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, title TEXT NOT NULL, summary TEXT, major INTEGER NOT NULL DEFAULT 0,
  image_url TEXT, lat REAL, lon REAL, place TEXT, enriched INTEGER NOT NULL DEFAULT 0, keywords TEXT,
  created_at TEXT, updated_at TEXT
);
CREATE TABLE event_entities (
  event_id TEXT NOT NULL, entity_ref TEXT NOT NULL, mention_count INTEGER NOT NULL DEFAULT 1,
  origin TEXT, PRIMARY KEY (event_id, entity_ref)
);
CREATE TABLE subject_tags (path TEXT PRIMARY KEY, name_zh TEXT, parent TEXT);
CREATE TABLE event_subject_tags (event_id TEXT NOT NULL, tag TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (event_id, tag));
CREATE TABLE event_sources (event_id TEXT NOT NULL, source_id TEXT NOT NULL, url TEXT, PRIMARY KEY (event_id, source_id));
CREATE TABLE story_events (story_id TEXT NOT NULL, event_id TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0, added_by TEXT, added_at TEXT, PRIMARY KEY (story_id, event_id));
CREATE TABLE stories (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, dek TEXT, status TEXT, urgency INTEGER NOT NULL DEFAULT 3,
  position INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, primary_tag TEXT, tags TEXT, tickers TEXT,
  query TEXT, query_en TEXT, market_primary TEXT, image_url TEXT, started_at INTEGER, lat REAL, lon REAL, place TEXT,
  forecast_at INTEGER, forecast TEXT, last_refreshed_ms INTEGER NOT NULL DEFAULT 0, next_refresh_in INTEGER NOT NULL DEFAULT 0,
  updated_by_agent TEXT, created_at TEXT, updated_at TEXT
);
CREATE TABLE sources (id TEXT PRIMARY KEY, name TEXT, tier TEXT, score INTEGER NOT NULL DEFAULT 50, note TEXT, url TEXT);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT);
`)
pre.close()

const db = openDb(DBPATH)

const stockStory = (ticker, lastRefreshed, events = []) => ({
  id: stockStoryId(ticker), kind: 'stock', title: `TestCo（${ticker}）个股动态`, dek: '',
  status: 'active', urgency: 3, tickers: [ticker], location: {}, lastRefreshed, events,
})
// 单位 ms。三个不同服务器本地自然日（+10 时区下 Z 时间戳落在不同本地日）
const day = (iso) => new Date(iso).getTime()
const d1 = day('2026-09-01T00:00:00Z')
const d2 = day('2026-09-02T00:00:00Z')
const d3 = day('2026-09-03T00:00:00Z')

const T = 'TEST.AX'
const simple = (story) => persistState(db, { stories: [story], sources: [], meta: {} })
const row = () => db.prepare(`SELECT tracked, empty_streak FROM entities WHERE ref=?`).get(T)

// 1) 新壳：entites 建行 tracked=1
simple(stockStory(T, 0))
check('新壳建行 tracked=1', row()?.tracked === 1, JSON.stringify(row()))

// 2) 三个不同自然日、每轮 sweep 零新链接（模拟空窗）
simple(stockStory(T, d1))
check('空窗第 1 天 tracked=1 empty_streak=1', row()?.tracked === 1 && row()?.empty_streak === 1, JSON.stringify(row()))
simple(stockStory(T, d2))
check('空窗第 2 天 tracked=1 empty_streak=2', row()?.tracked === 1 && row()?.empty_streak === 2, JSON.stringify(row()))
simple(stockStory(T, d3))
// 核心断言：旧口径在第 3 天翻转 tracked=0；新口径保持 1（空窗仅观察指标）
check('空窗第 3 天 tracked 仍=1（不翻转）', row()?.tracked === 1, JSON.stringify(row()))
check('empty_streak 计数保留=3（观察指标）', row()?.empty_streak === 3, JSON.stringify(row()))

// 3) sweep 链到新事件 → empty_streak 清零、tracked 保持
simple(stockStory(T, day('2026-09-04T00:00:00Z'), [{ id: 'ev-1', date: '2026-09-04', title: 'TestCo 公告：重大合同', summary: '' }]))
check('链到新事件后 empty_streak 清零、tracked=1', row()?.empty_streak === 0 && row()?.tracked === 1, JSON.stringify(row()))

// 4) 退市核查 untrack（模拟 UPDATE tracked=0）后再 persist：tracked 不被常规 persist 复活
db.prepare(`UPDATE entities SET tracked=0 WHERE ref=?`).run(T)
simple(stockStory(T, day('2026-09-05T00:00:00Z'), []))
check('人工 untrack 后常规 persist 不复活（tracked 保持 0）', row()?.tracked === 0, JSON.stringify(row()))

// 5)：新壳（lastRefreshed=0）不复活人工 untrack 的实体。
//    背景：buildServerStockTopics 每 tick 为「无个股视图」的票建新壳（扫全站 tickers，
//    含别家公司事件），旧口径新壳分支会把 tracked 置回 1——实测 09-07 批 untrack 12 只
//    复活 10 只。标记 = metadata.untrackedAt（untrack-delisted.mjs 写入）。
db.prepare(`UPDATE entities SET metadata='{"untrackedAt":"2026-09-07T08:57:00.000Z"}' WHERE ref=?`).run(T)
simple(stockStory(T, 0)) // 新壳
check('有 untrackedAt 标记：新壳不复活（tracked 保持 0）', row()?.tracked === 0, JSON.stringify(row()))
// 语义边界：无标记的 tracked=0 行（从未 tracked / 非人工下线）照旧按新壳复活
db.prepare(`UPDATE entities SET metadata='{}' WHERE ref=?`).run(T)
simple(stockStory(T, 0))
check('无标记：新壳照旧复活 tracked=1（边界未被误伤）', row()?.tracked === 1, JSON.stringify(row()))

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED')
process.exit(failures ? 1 : 0)
