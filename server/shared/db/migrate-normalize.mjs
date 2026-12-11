// 把旧的 JSON-blob 模型展开为规范化表（只读镜像）。
//
// 重要安全约束：
//   - 不 DROP/改写线上正在用的 stories / sources 表。新专题表叫 stories_v2、新信源表叫 sources_v2，
//     其余新表名（events/entities/...）与现网不冲突。停服切换时再 RENAME。
//   - 迁移前自动备份 blueline.sqlite。
//   - 可重复运行：先用一个 SAVEPOINT 清空新表（DROP...CREATE）再重灌，旧表不动。
//
// 运行：node server/db/migrate-normalize.mjs [--db path] [--no-backup]
//
// 对账：脚本末尾打印旧→新行数，任何不一致以非零退出码提示。

import { DatabaseSync } from 'node:sqlite'
import { existsSync, copyFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STOCK_TOPICS } from '../../modules/process/stock-topics.mjs'
import { TICKER_ENTITY_TERMS } from '../../modules/process/ticker-entities.mjs'
import { TAG_GROUPS, TAG_LABELS, EXTRA_TAG_LABELS, parentTag } from '../../modules/process/taxonomy.mjs'
import { BASE_SCHEMA_SQL } from './schema.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

const now = () => new Date().toISOString()

const FEATURED_TICKERS = new Set(Object.keys(STOCK_TOPICS))

// ── 1. 备份 ────────────────────────────────────────────────────────────────
function backup(dbPath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${dbPath}.bak-${stamp}`
  copyFileSync(dbPath, bak)
  console.log(`[backup] ${basename(dbPath)} → ${basename(bak)}`)
  return bak
}

/**
 * 把旧 JSON-blob 模型展开为规范化镜像表（stories_v2/sources_v2/events/...）。
 * 幂等：每次先 DROP 镜像表再重建，旧 stories/sources 表不动。
 * @returns {{ ok: true, reports: string[] }}
 */
export function runNormalizeMigration(dbPath, { doBackup = true } = {}) {
  if (!existsSync(dbPath)) throw new Error(`DB not found: ${dbPath}`)
  if (doBackup) backup(dbPath)

  const db = new DatabaseSync(dbPath)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000;')
// 批量导入期间先关外键：事件的 sourceIds 常引用注册表外的临时信源（旧模型允许），
// 逐个补 stub 会污染信源表。导入后用 foreign_key_check 校验并报告孤儿。
db.exec('PRAGMA foreign_keys=OFF;')

// ── 2. 建表（幂等：先 drop 新镜像表再建）────────────────────────────────────
let expectedTopics = 0
let expectedShells = 0
let legacyStories = []
const unknownTags = new Set()
db.exec('SAVEPOINT migrate_normalize;')
try {
  for (const t of [
    'event_sources', 'story_events', 'event_entities', 'event_subject_tags',
    'entities', 'subject_tags', 'events', 'stories_v2', 'sources_v2',
  ]) {
    db.exec(`DROP TABLE IF EXISTS ${t};`)
  }

  db.exec(BASE_SCHEMA_SQL)

  // ── 3. subject_tags：官方字典 + 数据中实际出现的标签全入库 ────────────────
  const insertTag = db.prepare(
    `INSERT OR IGNORE INTO subject_tags (path, name_zh, parent, position) VALUES (?, ?, ?, ?)`
  )
  let pos = 0
  for (const g of TAG_GROUPS) {
    for (const tag of g.tags) {
      insertTag.run(tag, TAG_LABELS[tag] ?? tag, parentTag(tag), pos++)
    }
  }
  for (const [tag, label] of Object.entries(EXTRA_TAG_LABELS)) {
    insertTag.run(tag, label, parentTag(tag), pos++)
  }

  // ── 4. entities：白名单（featured）+ 实体别名表 + 数据中出现的所有 ticker ─
  const insertEntity = db.prepare(`
    INSERT INTO entities (ref, type, name, name_zh, aliases, ticker, lat, lon, place, featured, tracked, metadata,
                          status, urgency, query, query_en, started_at, last_refreshed_ms, next_refresh_in, updated_at)
    VALUES (@ref, 'company', @name, @nameZh, @aliases, @ticker, @lat, @lon, @place, @featured, 0, @metadata,
            @status, @urgency, @query, @queryEn, @startedAt, @lastRefreshed, @nextRefresh, @updatedAt)
    ON CONFLICT(ref) DO UPDATE SET
      name=COALESCE(NULLIF(excluded.name,''), entities.name),
      name_zh=COALESCE(NULLIF(excluded.name_zh,''), entities.name_zh),
      aliases=COALESCE(excluded.aliases, entities.aliases),
      lat=COALESCE(excluded.lat, entities.lat),
      lon=COALESCE(excluded.lon, entities.lon),
      place=COALESCE(NULLIF(excluded.place,''), entities.place),
      featured=MAX(entities.featured, excluded.featured),
      metadata=COALESCE(excluded.metadata, entities.metadata),
      status=COALESCE(entities.status, excluded.status),
      urgency=COALESCE(entities.urgency, excluded.urgency),
      query=COALESCE(entities.query, excluded.query),
      query_en=COALESCE(entities.query_en, excluded.query_en),
      started_at=COALESCE(entities.started_at, excluded.started_at),
      updated_at=excluded.updated_at
  `)
  function defaultCompanyQuery(info, ticker) {
    // 短词化（与 stock-topics.mjs 同口径）：query 只留公司名，不塞 ticker 与长词汤。
    const name = info?.name ?? ticker
    const nameEn = info?.nameEn ?? ticker
    return { query: name, queryEn: nameEn }
  }
  function upsertCompany(ticker, opts = {}) {
    const info = STOCK_TOPICS[ticker]
    const featured = FEATURED_TICKERS.has(ticker) ? 1 : 0
    const aliasesRaw = TICKER_ENTITY_TERMS[ticker]
    const defaults = defaultCompanyQuery(info, ticker)
    const startedAt = info?.ipo
      ? new Date(Math.max(+new Date(`${info.ipo}T00:00:00Z`), Date.now() - 10 * 365.25 * 86_400_000)).toISOString()
      : null
    insertEntity.run({
      ref: ticker,
      name: opts.nameEn || info?.nameEn || ticker,
      nameZh: opts.nameZh || info?.name || null,
      aliases: aliasesRaw ? JSON.stringify(aliasesRaw) : null,
      ticker,
      lat: info?.lat ?? null,
      lon: info?.lon ?? null,
      place: info?.place ?? null,
      featured,
      metadata: info ? JSON.stringify({ tags: info.tags, ipo: info.ipo }) : null,
      status: featured ? 'active' : null,
      urgency: featured ? 3 : null,
      query: featured ? defaults.query : null,
      queryEn: featured ? defaults.queryEn : null,
      startedAt,
      lastRefreshed: 0,
      nextRefresh: 900,
      updatedAt: now(),
    })
  }
  for (const t of FEATURED_TICKERS) upsertCompany(t)
  for (const t of Object.keys(TICKER_ENTITY_TERMS)) upsertCompany(t)

  // ── 5. 读旧数据 ───────────────────────────────────────────────────────────
  legacyStories = db.prepare('SELECT id, position, data, updated_at FROM stories ORDER BY position ASC, rowid ASC').all()
  const legacySources = db.prepare('SELECT id, position, data FROM sources ORDER BY position ASC, rowid ASC').all()

  // sources_v2
  const insertSource = db.prepare(
    `INSERT OR IGNORE INTO sources_v2 (id, name, tier, score, note, url) VALUES (?, ?, ?, ?, ?, ?)`
  )
  for (const s of legacySources) {
    let d
    try { d = JSON.parse(s.data) } catch { continue }
    insertSource.run(d.id ?? s.id, d.name ?? d.id, d.tier ?? 'mainstream', d.score ?? 50, d.note ?? null, d.url ?? null)
  }

  // ── 6. 展开事件 ─────────────────────────────────────────────────────────
  // 事件收集：按 event id 合并（同一 id 在多个专题出现时，核心字段取最丰富的一份，tags/tickers/sources 取并集）。
  const events = new Map() // id -> merged event
  const owners = new Map() // id -> [{storyId, isTopic, title, idx}]

  function scoreRichness(ev) {
    return (ev.summary?.length ?? 0) + (ev.sourceIds?.length ?? 0) * 20 + (ev.tags?.length ?? 0) * 5
  }

  for (const row of legacyStories) {
    let story
    try { story = JSON.parse(row.data) } catch { continue }
    const isShell = isStockShell(story)
    const list = Array.isArray(story.events) ? story.events : []
    list.forEach((ev, idx) => {
      if (!ev || !ev.id) return
      const existing = events.get(ev.id)
      if (!existing || scoreRichness(ev) > scoreRichness(existing)) {
        events.set(ev.id, { ...ev })
      }
      // 并集 tags / tickers / sourceIds（合并到已存对象）
      const target = events.get(ev.id)
      target.tags = union(target.tags, ev.tags)
      target.tickers = union(target.tickers, ev.tickers)
      target.sourceIds = union(target.sourceIds, ev.sourceIds)
      if (!owners.has(ev.id)) owners.set(ev.id, [])
      owners.get(ev.id).push({ storyId: story.id, isTopic: !isShell, title: story.title, idx })
    })
  }

  // ── 7. 写 events + 关联表 ────────────────────────────────────────────────
  const insertEvent = db.prepare(`
    INSERT INTO events (id, date, title, summary, major, image_url, lat, lon, place, from_story_id, from_story_title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertEvTag = db.prepare(
    `INSERT OR IGNORE INTO event_subject_tags (event_id, tag, is_primary) VALUES (?, ?, 0)`
  )
  const insertEvEntity = db.prepare(
    `INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count) VALUES (?, ?, 1)`
  )
  const insertEvSource = db.prepare(
    `INSERT OR IGNORE INTO event_sources (event_id, source_id) VALUES (?, ?)`
  )

  for (const [id, ev] of events) {
    const loc = ev.location || {}
    insertEvent.run(
      id,
      ev.date ?? now().slice(0, 10),
      ev.title ?? '(无标题)',
      ev.summary ?? '',
      ev.major ? 1 : 0,
      ev.imageUrl ?? null,
      loc.lat ?? null,
      loc.lon ?? null,
      loc.place ?? null,
      ev.fromStoryId ?? null,
      ev.fromStoryTitle ?? null,
      now(),
      now()
    )
    for (const tag of ev.tags ?? []) {
      if (!tag) continue
      // 任何实际出现的标签都确保在 subject_tags 中（AI 新叶子也登记）
      if (!TAG_LABELS[tag] && !EXTRA_TAG_LABELS[tag]) unknownTags.add(tag)
      insertTag.run(tag, TAG_LABELS[tag] ?? EXTRA_TAG_LABELS[tag] ?? tag, parentTag(tag), pos++)
      insertEvTag.run(id, tag)
    }
    for (const t of ev.tickers ?? []) {
      if (!t) continue
      if (!FEATURED_TICKERS.has(t) && !TICKER_ENTITY_TERMS[t]) upsertCompany(t)
      insertEvEntity.run(id, t)
    }
    for (const sid of ev.sourceIds ?? []) {
      if (sid) insertEvSource.run(id, sid)
    }
  }

  // ── 8. 写 stories_v2（仅专题，不含个股壳）+ story_events ──────────────────
  const insertStory = db.prepare(`
    INSERT INTO stories_v2
      (id, kind, title, dek, status, urgency, position, pinned, primary_tag, tags, tickers, query, query_en, market_primary,
       image_url, started_at, lat, lon, place, forecast_at, forecast, last_refreshed_ms,
       next_refresh_in, updated_by_agent, created_at, updated_at)
    VALUES (@id,'topic',@title,@dek,@status,@urgency,@position,@pinned,@primaryTag,@tags,@tickers,@query,@queryEn,@marketPrimary,
       @imageUrl,@startedAt,@lat,@lon,@place,@forecastAt,@forecast,@lastRefreshedMs,
       @nextRefreshIn,@updatedByAgent,@createdAt,@updatedAt)
  `)
  const insertStoryEvent = db.prepare(
    `INSERT OR IGNORE INTO story_events (story_id, event_id, is_primary, added_by, added_at) VALUES (?, ?, ?, 'llm', ?)`
  )
  // 个股壳的 sweep/forecast 状态迁移到实体行，保证切换后 cron 能继续按个股实体刷新。
  const copyShellToEntity = db.prepare(`
    UPDATE entities SET
      tracked = 1,
      status = COALESCE(entities.status, @status),
      urgency = COALESCE(entities.urgency, @urgency),
      query = COALESCE(entities.query, @query),
      query_en = COALESCE(entities.query_en, @queryEn),
      started_at = COALESCE(entities.started_at, @startedAt),
      forecast_at = COALESCE(entities.forecast_at, @forecastAt),
      forecast = COALESCE(entities.forecast, @forecast),
      last_refreshed_ms = MAX(entities.last_refreshed_ms, @lastRefreshed),
      next_refresh_in = CASE WHEN @nextRefresh > 0 THEN @nextRefresh ELSE entities.next_refresh_in END,
      updated_by_agent = @updatedByAgent,
      updated_at = @updatedAt
    WHERE ref = @ticker
  `)

  let storiesWritten = 0
  let stockShellsSkipped = 0
  let positionIndex = 0
  for (const row of legacyStories) {
    let story
    try { story = JSON.parse(row.data) } catch { continue }
    if (isStockShell(story)) {
      stockShellsSkipped++; expectedShells++
      const ticker = story.tickers?.[0]
      if (ticker) {
        copyShellToEntity.run({
          ticker,
          status: story.status ?? 'active',
          urgency: Number.isFinite(story.urgency) ? story.urgency : 3,
          query: story.query ?? null,
          queryEn: story.queryEn ?? null,
          startedAt: story.startedAt ?? null,
          forecastAt: story.forecast?.at ?? null,
          forecast: story.forecast ? JSON.stringify(story.forecast) : null,
          lastRefreshed: Number.isFinite(story.lastRefreshed) ? story.lastRefreshed : 0,
          nextRefresh: Number.isFinite(story.nextRefreshIn) ? story.nextRefreshIn : 0,
          updatedByAgent: story.updatedByAgent ?? null,
          updatedAt: row.updated_at ?? now(),
        })
      }
      continue
    }
    expectedTopics++
    const loc = story.location || {}
    insertStory.run({
      id: story.id,
      title: story.title ?? story.id,
      dek: story.dek ?? '',
      status: story.status ?? 'active',
      urgency: Number.isFinite(story.urgency) ? story.urgency : 3,
      position: positionIndex++,
      pinned: story.pinned ? 1 : 0,
      primaryTag: primaryTagOf(story),
      tags: JSON.stringify(Array.isArray(story.tags) ? story.tags : []),
      tickers: JSON.stringify(Array.isArray(story.tickers) ? story.tickers : []),
      query: story.query ?? null,
      queryEn: story.queryEn ?? null,
      marketPrimary: story.marketPrimary ? 1 : 0,
      imageUrl: story.imageUrl ?? null,
      startedAt: story.startedAt ?? null,
      lat: loc.lat ?? null,
      lon: loc.lon ?? null,
      place: loc.place ?? null,
      forecastAt: story.forecast?.at ?? null,
      forecast: story.forecast ? JSON.stringify(story.forecast) : null,
      lastRefreshedMs: Number.isFinite(story.lastRefreshed) ? story.lastRefreshed : 0,
      nextRefreshIn: Number.isFinite(story.nextRefreshIn) ? story.nextRefreshIn : 0,
      updatedByAgent: story.updatedByAgent ?? null,
      createdAt: row.updated_at ?? now(),
      updatedAt: row.updated_at ?? now(),
    })
    storiesWritten++
  }

  // story_events：专题拥有事件。主专题 = 该事件所有属主里的第一个专题（按旧 position 顺序）；
  // 若事件只出现在个股壳里（无专题属主），则成为孤立事件（保留在 events 表，经实体视图可见，后续重新聚类）。
  let storyEventRows = 0
  for (const [eventId, list] of owners) {
    const topicOwners = list.filter((o) => o.isTopic)
    if (topicOwners.length === 0) continue
    // 旧数据按 position ASC 读入，第一个即最早/最主要的专题。
    const primaryId = topicOwners[0].storyId
    for (const o of topicOwners) {
      insertStoryEvent.run(o.storyId, eventId, o.storyId === primaryId ? 1 : 0, now())
      storyEventRows++
    }
  }

  db.exec('RELEASE migrate_normalize;')
} catch (err) {
  try { db.exec('ROLLBACK TO migrate_normalize;') } catch { /* ignore */ }
  console.error('[migrate] FAILED:', err)
  throw err
}

const reports = []
const log = (line) => { reports.push(line); console.log(line) }

// ── 9. 对账 ────────────────────────────────────────────────────────────────
function q1(sql) { return db.prepare(sql).get().n }
const oldStories = q1(`SELECT count(*) n FROM stories`)
const oldTopics = q1(`SELECT count(*) n FROM stories WHERE json_extract(data,'$.kind') IS 'topic' OR json_extract(data,'$.kind') IS NULL`)
const oldStock = q1(`SELECT count(*) n FROM stories WHERE json_extract(data,'$.kind')='stock'`)
const oldEventRefs = q1(`SELECT count(*) n FROM stories, json_each(stories.data,'$.events')`)
const oldSources = q1(`SELECT count(*) n FROM sources`)
const oldTagRefs = q1(`SELECT count(*) n FROM stories, json_each(stories.data,'$.events') e, json_each(json_extract(e.value,'$.tags'))`)
const oldTickerRefs = q1(`SELECT count(*) n FROM stories, json_each(stories.data,'$.events') e, json_each(json_extract(e.value,'$.tickers'))`)
const oldSourceRefs = q1(`SELECT count(*) n FROM stories, json_each(stories.data,'$.events') e, json_each(json_extract(e.value,'$.sourceIds'))`)

const newEvents = q1(`SELECT count(*) n FROM events`)
const newStories = q1(`SELECT count(*) n FROM stories_v2`)
const newSources = q1(`SELECT count(*) n FROM sources_v2`)
const newStoryEvents = q1(`SELECT count(*) n FROM story_events`)
const newEvTags = q1(`SELECT count(*) n FROM event_subject_tags`)
const newEvEntities = q1(`SELECT count(*) n FROM event_entities`)
const newEvSources = q1(`SELECT count(*) n FROM event_sources`)
const newEntities = q1(`SELECT count(*) n FROM entities`)
const newFeatured = q1(`SELECT count(*) n FROM entities WHERE featured=1`)

const distinctOldEvents = q1(`SELECT count(DISTINCT json_extract(e.value,'$.id')) n FROM stories, json_each(stories.data,'$.events') e`)

log(`\n═══ 对账 ═══`)
log(`旧 stories: ${oldStories}（按 id/标题判定: 专题 ${expectedTopics} / 个股壳 ${expectedShells}）`)
log(`(SQL 按 kind 字段统计: topic/NULL ${oldTopics} / stock ${oldStock}；其中 ${oldStock - expectedShells} 个 kind:stock 实际是 LLM 真实专题，保留为专题)`)
log(`旧事件引用总数（含跨专题重复）: ${oldEventRefs}；去重后事件: ${distinctOldEvents}`)
log(`旧信源: ${oldSources}`)
log(`旧 event.tags 引用: ${oldTagRefs}；event.tickers 引用: ${oldTickerRefs}；event.sourceIds 引用: ${oldSourceRefs}`)
log(`──`)
log(`新 stories_v2(仅专题): ${newStories}  (期望 ${expectedTopics})`)
log(`新 events(去重树干): ${newEvents}  (期望 ${distinctOldEvents})`)
log(`新 sources_v2: ${newSources}  (期望 ${oldSources})`)
log(`新 story_events: ${newStoryEvents}  (应 ≤ ${oldEventRefs}，且 ≥ 专题自身事件数)`)
log(`新 event_subject_tags: ${newEvTags}  (旧引用 ${oldTagRefs}，去重后通常更少)`)
log(`新 event_entities: ${newEvEntities}  (旧引用 ${oldTickerRefs}，去重后通常更少)`)
log(`新 event_sources: ${newEvSources}  (旧引用 ${oldSourceRefs}，去重后通常更少)`)
log(`新 entities: ${newEntities}（featured 白名单 ${newFeatured}，期望 ${FEATURED_TICKERS.size}）`)

// 孤儿信源：事件引用了不在 sources_v2 注册表中的 source_id
const orphanSources = db.prepare(
  `SELECT count(DISTINCT es.source_id) n FROM event_sources es LEFT JOIN sources_v2 s ON s.id=es.source_id WHERE s.id IS NULL`
).get().n
log(`孤儿 source 引用（事件引用了注册表外的 source_id）: ${orphanSources}`)

const failures = []
if (newStories !== expectedTopics) failures.push(`stories_v2 ${newStories} != 旧专题 ${expectedTopics}`)
if (newEvents !== distinctOldEvents) failures.push(`events ${newEvents} != 去重事件 ${distinctOldEvents}`)
if (newSources !== oldSources) failures.push(`sources_v2 ${newSources} != 旧信源 ${oldSources}`)
if (newFeatured !== FEATURED_TICKERS.size) failures.push(`featured 实体 ${newFeatured} != 白名单 ${FEATURED_TICKERS.size}`)
// 每个 topic 专题的事件数，在新表里不应减少（除非旧数据里该事件 id 重复，去重后行数 ≤ 旧数）
for (const row of legacyStories) {
  let story
  try { story = JSON.parse(row.data) } catch { continue }
  if (isStockShell(story)) continue
  const oldN = new Set((story.events ?? []).map((e) => e.id)).size
  const newN = db.prepare(`SELECT count(*) n FROM story_events WHERE story_id=?`).get(story.id).n
  if (newN < oldN) failures.push(`专题 ${story.id} 事件丢失: 旧 ${oldN} → 新 ${newN}`)
}

if (unknownTags.size) {
  log(`\n[注意] 数据中出现了字典外的 AI 标签，已登记为 subject_tags 叶子：`)
  log('  ' + [...unknownTags].join(', '))
}

if (failures.length) {
  const msg = `对账失败：\n - ${failures.join('\n - ')}`
  console.error(`\n❌ ${msg}`)
  throw new Error(msg)
}
log(`\n✅ 对账通过。新表为只读镜像，线上 stories/sources 未改动。`)
db.close()
return { ok: true, reports, orphanSources, counts: { events: newEvents, stories: newStories, sources: newSources, entities: newEntities } }

// ── helpers ──────────────────────────────────────────────────────────────
function union(a, b) {
  return [...new Set([...(a ?? []), ...(b ?? [])].filter(Boolean))]
}
function isStockShell(story) {
  if (!story) return false
  // 明确标 kind:stock，且是自动生成的个股壳（标题以"个股动态"结尾，或 id 以 stock- 开头）。
  // 注意：有少数 kind:stock 是 LLM 聚出的真实专题（如 EIX 伊顿大火、VOW.DE 大众施压），
  // 它们标题是普通新闻标题、id 不以 stock- 开头——这些保留为专题。
  if (story.kind !== 'stock') return false
  if (typeof story.id === 'string' && story.id.startsWith('stock-')) return true
  if (typeof story.title === 'string' && /个股动态|个股动态$|（[A-Z0-9.\-]+）$/.test(story.title)) return true
  return false
}
function primaryTagOf(story) {
  if (Array.isArray(story.tags) && story.tags.length) return story.tags[0]
  return null
}
} // end runNormalizeMigration

// ── CLI 入口：node server/db/migrate-normalize.mjs [--db path] [--no-backup] ──
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cliArgs = process.argv.slice(2)
  const idx = cliArgs.indexOf('--db')
  const dbPath = resolve(idx >= 0 ? cliArgs[idx + 1] : resolve(__dirname, '../../blueline.sqlite'))
  const doBackup = !cliArgs.includes('--no-backup')
  try {
    runNormalizeMigration(dbPath, { doBackup })
  } catch (err) {
    console.error(err)
    process.exit(1)
  }
}
