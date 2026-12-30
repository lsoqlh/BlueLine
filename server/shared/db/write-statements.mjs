// persistState 和写端点共享同一套预编译语句和绑定规则。
// 在 SAVEPOINT 之前准备语句；实体快照与证据索引由事务内的 buildWriteContext 读取。
export function buildWriteStmts(db, { partialStories = false } = {}) {
  const upsertEvent = db.prepare(`
    INSERT INTO events (id, date, title, summary, major, image_url, lat, lon, place, enriched, keywords, source_quote, quantities, created_at, updated_at)
    VALUES (@id, @date, @title, @summary, @major, @imageUrl, @lat, @lon, @place, @enriched, @keywords, @sourceQuote, @quantities, @createdAt, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      date=excluded.date, title=excluded.title, summary=excluded.summary, major=excluded.major,
      image_url=COALESCE(excluded.image_url, events.image_url),
      lat=COALESCE(excluded.lat, events.lat), lon=COALESCE(excluded.lon, events.lon),
      place=COALESCE(NULLIF(excluded.place,''), events.place),
      enriched=MAX(events.enriched, excluded.enriched),
      keywords=COALESCE(excluded.keywords, events.keywords),
      source_quote=COALESCE(excluded.source_quote, events.source_quote),
      quantities=COALESCE(excluded.quantities, events.quantities),
      updated_at=excluded.updated_at
  `)
  const upsertTag = db.prepare(`INSERT OR IGNORE INTO subject_tags (path, name_zh, parent) VALUES (?, ?, ?)`)
  const linkTag = db.prepare(`INSERT OR IGNORE INTO event_subject_tags (event_id, tag, is_primary) VALUES (?, ?, 0)`)
  const linkEntity = db.prepare(`INSERT OR IGNORE INTO event_entities (event_id, entity_ref, mention_count, origin) VALUES (?, ?, 1, ?)`)
  // 事件级信源 URL（v18）：每篇源的真实文章外链。
  // 可补齐缺失链接；回读产生的空串、后到的不同链接均不能覆盖已有原文。
  const linkSource = db.prepare(`INSERT INTO event_sources (event_id, source_id, url) VALUES (?, ?, ?)
    ON CONFLICT(event_id,source_id) DO UPDATE SET url=excluded.url
    WHERE COALESCE(TRIM(event_sources.url),'')='' AND excluded.url<>''`)

  const prepareStory = (keepPosition) => db.prepare(`
    INSERT INTO stories (id, kind, title, dek, status, urgency, position, pinned, primary_tag, tags, tickers,
                         query, query_en, market_primary, image_url, started_at, lat, lon, place,
                         forecast_at, forecast, last_refreshed_ms, next_refresh_in, updated_by_agent, created_at, updated_at)
    VALUES (@id,'topic',@title,@dek,@status,@urgency,@position,@pinned,@primaryTag,@tags,@tickers,
            @query,@queryEn,@marketPrimary,@imageUrl,@startedAt,@lat,@lon,@place,
            @forecastAt,@forecast,@lastRefreshed,@nextRefresh,@updatedByAgent,@createdAt,@updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      title=excluded.title, dek=excluded.dek, status=excluded.status, urgency=excluded.urgency,
      position=${keepPosition ? 'stories' : 'excluded'}.position, pinned=excluded.pinned, primary_tag=excluded.primary_tag,
      tags=excluded.tags, tickers=excluded.tickers, query=excluded.query, query_en=excluded.query_en,
      market_primary=excluded.market_primary, image_url=COALESCE(excluded.image_url, stories.image_url),
      started_at=excluded.started_at, lat=excluded.lat, lon=excluded.lon, place=excluded.place,
      forecast_at=excluded.forecast_at, forecast=excluded.forecast,
      last_refreshed_ms=excluded.last_refreshed_ms, next_refresh_in=excluded.next_refresh_in,
      updated_by_agent=excluded.updated_by_agent, updated_at=excluded.updated_at
  `)
  const upsertStory = prepareStory(false)
  // 部分更新保留已有专题的位置，新专题仍使用传入的 position。
  const upsertStoryKeepPosition = partialStories ? prepareStory(true) : null

  const insertStoryEvent = db.prepare(`
    INSERT INTO story_events (story_id, event_id, is_primary, added_by, added_at)
    VALUES (?, ?, ?, 'llm', ?)
    ON CONFLICT(story_id, event_id) DO UPDATE SET is_primary=MAX(story_events.is_primary, excluded.is_primary)
  `)
  const deleteStoryEvent = db.prepare(`DELETE FROM story_events WHERE story_id=? AND event_id=?`)
  // 显式删除配套（Top）：个股是实体视图（无 story_events 行），
  // 解除走 event_entities。与 persistStockEntity 内 reconcile 用的同一条 SQL。
  const detachEntityLink = db.prepare(`DELETE FROM event_entities WHERE entity_ref=? AND event_id=?`)

  // 注册表 upsert（last-write-wins，行为不变）：sources.url = 源头级代表 URL（LLM 首篇
  // 打标文章），只用于信源列表/编辑展示——**不是事件外链**。事件外链走 event_sources.url
  // （写路径见 writeEventRow 的 linkSource；读路径见 eventDetailFull，缺失回退 NULL 不回退
  // 本注册表 url——回退即错配）。
  const upsertSource = db.prepare(`
    INSERT INTO sources (id, name, tier, score, note, url) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, tier=excluded.tier, score=excluded.score,
      note=excluded.note, url=excluded.url
  `)

  const upsertEntity = db.prepare(`
    INSERT INTO entities (ref, type, name, name_zh, aliases, ticker, lat, lon, place, featured, tracked, metadata,
                          status, urgency, query, query_en, started_at, forecast_at, forecast, analysis_at, analysis,
                          last_refreshed_ms, next_refresh_in, updated_by_agent, updated_at)
    VALUES (@ref,'company',@name,@nameZh,@aliases,@ticker,@lat,@lon,@place,@featured,@tracked,@metadata,
            @status,@urgency,@query,@queryEn,@startedAt,@forecastAt,@forecast,@analysisAt,@analysis,
            @lastRefreshed,@nextRefresh,@updatedByAgent,@updatedAt)
    ON CONFLICT(ref) DO UPDATE SET
      name=COALESCE(NULLIF(excluded.name,''), entities.name),
      name_zh=COALESCE(NULLIF(excluded.name_zh,''), entities.name_zh),
      aliases=COALESCE(excluded.aliases, entities.aliases),
      lat=COALESCE(excluded.lat, entities.lat), lon=COALESCE(excluded.lon, entities.lon),
      place=COALESCE(NULLIF(excluded.place,''), entities.place),
      featured=MAX(entities.featured, excluded.featured),
      -- 人工下线标记（metadata.untrackedAt，scripts/untrack-delisted.mjs 写入）优先级最高：
      -- 旧的 tracked=MAX(现有, 本次) 只升不降，任何一次 upsert 都能把人工 untrack 的票
      -- 抬回 tracked=1。2026-09-22 实证：清单里已 'untracked' 的 SYD.AX/VAH.AX/ESS.AX
      -- 三只全部复活（ESS.AX 甚至带着 09-16 写入的标记），且被 cron 每天 sweep。
      -- json_valid 守卫：metadata 非 JSON 时不让本语句抛错拖垮整条 persist 事务。
      tracked=CASE WHEN json_valid(entities.metadata) AND json_extract(entities.metadata,'$.untrackedAt') IS NOT NULL
                   THEN 0 ELSE MAX(entities.tracked, excluded.tracked) END,
      metadata=COALESCE(excluded.metadata, entities.metadata),
      status=excluded.status, urgency=excluded.urgency, query=excluded.query, query_en=excluded.query_en,
      started_at=COALESCE(entities.started_at, excluded.started_at),
      forecast_at=excluded.forecast_at, forecast=excluded.forecast,
      analysis_at=COALESCE(excluded.analysis_at, entities.analysis_at),
      analysis=COALESCE(excluded.analysis, entities.analysis),
      last_refreshed_ms=excluded.last_refreshed_ms, next_refresh_in=excluded.next_refresh_in,
      updated_by_agent=excluded.updated_by_agent, updated_at=excluded.updated_at
  `)

  const deleteStory = db.prepare(`DELETE FROM stories WHERE id=?`)

  return {
    upsertEvent,
    upsertTag,
    linkTag,
    linkEntity,
    linkSource,
    upsertStory,
    upsertStoryKeepPosition,
    insertStoryEvent,
    deleteStoryEvent,
    detachEntityLink,
    deleteStory,
    upsertSource,
    upsertEntity,
  }
}

/** 事件↔专题归属链接（写端点复用）。ON CONFLICT 保 MAX(is_primary)，幂等。 */
export function linkEventToStory(stmts, storyId, eventId, savedAt) {
  stmts.insertStoryEvent.run(storyId, eventId, 1, savedAt)
}

/** 解除一个 (story,event) 归属（写端点复用）。只解链，不删事件行。 */
export function detachEventFromStory(stmts, storyId, eventId) {
  stmts.deleteStoryEvent.run(storyId, eventId)
}

/** 解除一个 (entity,event) 链接（个股视图写端点复用）。 */
export function detachEntityFromEvent(stmts, entityRef, eventId) {
  stmts.detachEntityLink.run(entityRef, eventId)
}

/** 删除一条专题行（写端点复用）。story_events 随 FK 级联；events 行保留。 */
export function deleteStoryRow(stmts, id) {
  return stmts.deleteStory.run(id).changes
}

function sourceValues(src) {
  return [src.id, src.name ?? src.id, src.tier ?? 'mainstream', src.score ?? 50, src.note ?? null, src.url ?? null]
}

// 内部写入可更新信源，浏览器提交只能新增，避免旧副本覆盖服务端评级和链接。
export function upsertSourceRow(stmts, src) {
  if (!src?.id) return false
  stmts.upsertSource.run(...sourceValues(src))
  return true
}

export function insertSourceIfAbsent(db, src) {
  if (!src?.id) return 0
  return db.prepare(`INSERT OR IGNORE INTO sources (id, name, tier, score, note, url) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(...sourceValues(src)).changes
}

/** 写面统一收尾：touch state_info.savedAt（与 persistState 同一条 SQL），让 /api/v2/meta
 *  的 savedAt 与 /api/state 的 ETag 反映本次写。由端点在**同一事务内**调用。 */
export function touchStateSavedAt(db, savedAt) {
  return db.prepare(`INSERT INTO state_info (key, value) VALUES ('savedAt', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(savedAt).changes
}

// 批量写入可传入原有的 JSON 字符串，保留没有在客户端展示的股票代码。
export function writeTopic(stmts, story, { position = 0, keepPosition = false, savedAt = new Date().toISOString() }, tickers) {
  const stmt = keepPosition ? stmts.upsertStoryKeepPosition : stmts.upsertStory
  if (!stmt) throw new Error('writeStoryRow: keepPosition 需要 buildWriteStmts(db, { partialStories: true })')
  const loc = story.location || {}
  stmt.run({
    id: story.id,
    title: story.title ?? story.id,
    dek: story.dek ?? '',
    status: story.status ?? 'active',
    urgency: Number.isFinite(story.urgency) ? story.urgency : 3,
    position,
    pinned: story.pinned ? 1 : 0,
    primaryTag: Array.isArray(story.tags) ? story.tags[0] ?? null : null,
    tags: JSON.stringify(Array.isArray(story.tags) ? story.tags : []),
    tickers: tickers ?? JSON.stringify(Array.isArray(story.tickers) ? story.tickers : []),
    query: story.query ?? null,
    queryEn: story.queryEn ?? null,
    marketPrimary: story.marketPrimary ? 1 : 0,
    imageUrl: story.imageUrl ?? null,
    startedAt: story.startedAt ?? null,
    lat: loc.lat ?? null,
    lon: loc.lon ?? null,
    place: loc.place ?? null,
    forecastAt: story.forecast?.at ?? story.forecastGatedAt ?? null,
    forecast: story.forecast ? JSON.stringify(story.forecast) : null,
    lastRefreshed: Number.isFinite(story.lastRefreshed) ? story.lastRefreshed : 0,
    nextRefresh: Number.isFinite(story.nextRefreshIn) ? story.nextRefreshIn : 0,
    updatedByAgent: story.updatedByAgent ?? null,
    createdAt: savedAt,
    updatedAt: savedAt,
  })
  return true
}

export function writeStoryRow(stmts, story, options = {}) {
  return writeTopic(stmts, story, options)
}
