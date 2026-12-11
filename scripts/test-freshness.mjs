// 数据新鲜度判据的回归测试（全面体检 配套）。
//
// 为什么需要它（这条最容易被将来的人改坏）：判据必须用 `last_refreshed_ms`
// （真实内容刷新），**不能用 `savedAt`** —— `savedAt` 在任何写库路径上都会刷新，
// 包括与"内容是否更新"无关的部署重建（`rebuild-derived-state.mjs` /
// `backfill-entity-names.mjs`）、浏览器回传、行情旁路写。实测线上：
// `savedAt` 显示"2 小时前"，而真实内容刷新停在 **61 小时前** ——
// 用 savedAt 判新鲜度会**永远报绿**，正是要防的假信号。
//
// 本测试同时起一个真 sqlite 夹具库，证明 `readNewestContentRefreshMs` 读的是
// stories/entities 的 last_refreshed_ms，且**写 savedAt 不会影响读数**。
//
// 运行：node scripts/test-freshness.mjs
process.env.BLUE_LINE_FRESHNESS_WARN_HOURS = '36'
process.env.BLUE_LINE_FRESHNESS_CRITICAL_HOURS = '72'

import { DatabaseSync } from 'node:sqlite'
import { existsSync, unlinkSync } from 'node:fs'

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

const { freshnessOf, readNewestContentRefreshMs } = await import('../server/shared/freshness.mjs')
const HOUR = 3600_000

// ── ① 纯函数：三档阈值 ──────────────────────────────────────────────────────
const now = Date.UTC(2026, 8, 18, 0, 0, 0)
const at = (hours) => ({ newestRefreshMs: now - hours * HOUR, nowMs: now })

check('0 小时前 → ok', freshnessOf(at(0)).level === 'ok')
check('35 小时前 → ok（警戒线 36h 之下）', freshnessOf(at(35)).level === 'ok', freshnessOf(at(35)).level)
check('36 小时前 → stale（正好触线）', freshnessOf(at(36)).level === 'stale', freshnessOf(at(36)).level)
check('71 小时前 → stale（严重线 72h 之下）', freshnessOf(at(71)).level === 'stale', freshnessOf(at(71)).level)
check('72 小时前 → critical（正好触线）', freshnessOf(at(72)).level === 'critical', freshnessOf(at(72)).level)
check('61 小时前（本次线上实测停摆时长）→ stale', freshnessOf(at(61)).level === 'stale', freshnessOf(at(61)).level)

check('ageHours 数值正确（61h）', Math.abs(freshnessOf(at(61)).ageHours - 61) < 1e-6)
check('newestRefreshIso 是合法 ISO', !Number.isNaN(Date.parse(freshnessOf(at(61)).newestRefreshIso)))
check('未来时间不产生负数（时钟偏移防御）', freshnessOf(at(-5)).ageMs === 0)

// ── ② 从未刷新过 ⇒ unknown，且**不得**误判为 stale/critical ─────────────────
for (const v of [0, null, undefined, NaN, 'x']) {
  const f = freshnessOf({ newestRefreshMs: v, nowMs: now })
  check(`newestRefreshMs=${JSON.stringify(v)} → unknown（新库/空库不误报）`, f.level === 'unknown', f.level)
}

// ── ③ 真库读数：口径必须是 last_refreshed_ms，且不受 savedAt 影响 ─────────────
const P = '/tmp/bl-freshness-test.sqlite'
for (const f of [P, `${P}-wal`, `${P}-shm`]) if (existsSync(f)) unlinkSync(f)
const db = new DatabaseSync(P)
db.exec(`
  CREATE TABLE stories (id TEXT PRIMARY KEY, last_refreshed_ms INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE entities (ref TEXT PRIMARY KEY, tracked INTEGER NOT NULL DEFAULT 0, last_refreshed_ms INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE state_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)
const OLD = now - 61 * HOUR // 复刻线上实测：内容停更 61 小时
db.prepare('INSERT INTO stories VALUES (?,?)').run('s1', OLD)
db.prepare('INSERT INTO stories VALUES (?,?)').run('s2', 0) // 从未刷新
db.prepare('INSERT INTO entities VALUES (?,?,?)').run('e1', 1, OLD - 2 * HOUR)
db.prepare('INSERT INTO entities VALUES (?,?,?)').run('e2', 0, now) // **未 tracked**，不应计入
db.prepare('INSERT INTO entities VALUES (?,?,?)').run('e3', 1, 0)

check('读数 = stories 与 tracked entities 的 last_refreshed_ms 最大值',
  readNewestContentRefreshMs(db) === OLD, String(readNewestContentRefreshMs(db)))
check('未 tracked 实体的新时间**不**计入（否则会把停摆掩盖成新鲜）',
  readNewestContentRefreshMs(db) !== now)
check('该读数判为 stale（61h）', freshnessOf({ newestRefreshMs: readNewestContentRefreshMs(db), nowMs: now }).level === 'stale')

// ★ 关键负控：把 savedAt 刷成"刚刚"（模拟部署重建），内容读数**必须不变**
db.prepare('INSERT INTO state_info VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  .run('savedAt', new Date(now).toISOString())
check('★ 写 savedAt=now 后，内容读数**不变**（证明口径不是 savedAt）',
  readNewestContentRefreshMs(db) === OLD, String(readNewestContentRefreshMs(db)))
check('★ savedAt=now 时仍判 stale（若误用 savedAt 会在此报 ok = 假绿）',
  freshnessOf({ newestRefreshMs: readNewestContentRefreshMs(db), nowMs: now }).level === 'stale')

// ── ④ 缺表不得抛（读路径要能在半成品库上工作）───────────────────────────────
const bare = new DatabaseSync(':memory:')
let threw = false
let got = 'unset'
try { got = readNewestContentRefreshMs(bare) } catch { threw = true }
check('缺表时返回 null 而不抛异常', !threw && got === null, `threw=${threw} got=${got}`)

db.close(); bare.close()
for (const f of [P, `${P}-wal`, `${P}-shm`]) if (existsSync(f)) unlinkSync(f)

console.log(failures ? `\nFAIL ❌  ${failures} 条断言未过` : '\nPASS ✅  全部断言通过')
process.exit(failures ? 1 : 0)
