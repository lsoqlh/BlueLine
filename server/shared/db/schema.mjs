// 基础表结构（单一真源）。
//
// 从零建库与历史迁移共用同一份 DDL：
//   - 服务端首次打开空库时由 ensureBaseSchema() 建表；
//   - migrate-normalize 也执行同一份 DDL（镜像表名 stories_v2/sources_v2，迁移后 RENAME）。
//
// 只包含事件模型的九张基础表；旁路表与增量列由 access.ensureSchemaExtras 负责。

export const BASE_SCHEMA_SQL = `
  CREATE TABLE events (
    id            TEXT PRIMARY KEY,
    date          TEXT NOT NULL,
    title         TEXT NOT NULL,
    summary       TEXT NOT NULL,
    major         INTEGER NOT NULL DEFAULT 0,
    image_url     TEXT,
    lat           REAL,
    lon           REAL,
    place         TEXT,
    from_story_id   TEXT,
    from_story_title TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE subject_tags (
    path          TEXT PRIMARY KEY,
    name_zh       TEXT NOT NULL,
    parent        TEXT,
    position      INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE event_subject_tags (
    event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    tag           TEXT NOT NULL REFERENCES subject_tags(path),
    is_primary    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (event_id, tag)
  );

  CREATE TABLE entities (
    ref           TEXT PRIMARY KEY,
    type          TEXT NOT NULL,
    name          TEXT,
    name_zh       TEXT,
    aliases       TEXT,
    ticker        TEXT UNIQUE,
    lat           REAL,
    lon           REAL,
    place         TEXT,
    featured      INTEGER NOT NULL DEFAULT 0,
    tracked       INTEGER NOT NULL DEFAULT 0,
    metadata      TEXT,
    -- 个股页作为实体视图时的运行时字段（cron 回填/预测用），非个股实体留空。
    status        TEXT,
    urgency       INTEGER,
    query         TEXT,
    query_en      TEXT,
    started_at    TEXT,
    forecast_at   TEXT,
    forecast      TEXT,
    last_refreshed_ms INTEGER NOT NULL DEFAULT 0,
    next_refresh_in  INTEGER NOT NULL DEFAULT 0,
    updated_by_agent TEXT,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE event_entities (
    event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    entity_ref    TEXT NOT NULL REFERENCES entities(ref),
    mention_count INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (event_id, entity_ref)
  );
  CREATE INDEX idx_event_entities_entity ON event_entities(entity_ref);

  CREATE TABLE stories_v2 (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL DEFAULT 'topic',
    title         TEXT NOT NULL,
    dek           TEXT NOT NULL,
    status        TEXT NOT NULL,
    urgency       INTEGER NOT NULL,
    position      INTEGER NOT NULL DEFAULT 0,
    pinned        INTEGER NOT NULL DEFAULT 0,
    primary_tag   TEXT,
    tags          TEXT NOT NULL DEFAULT '[]',
    tickers       TEXT NOT NULL DEFAULT '[]',
    query         TEXT,
    query_en      TEXT,
    market_primary INTEGER NOT NULL DEFAULT 0,
    image_url     TEXT,
    started_at    TEXT,
    lat           REAL,
    lon           REAL,
    place         TEXT,
    forecast_at   TEXT,
    forecast      TEXT,
    last_refreshed_ms INTEGER NOT NULL,
    next_refresh_in  INTEGER NOT NULL,
    updated_by_agent TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE story_events (
    story_id      TEXT NOT NULL REFERENCES stories_v2(id) ON DELETE CASCADE,
    event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    is_primary    INTEGER NOT NULL DEFAULT 0,
    added_by      TEXT NOT NULL DEFAULT 'llm',
    added_at      TEXT NOT NULL,
    PRIMARY KEY (story_id, event_id)
  );
  CREATE INDEX idx_story_events_event ON story_events(event_id);

  CREATE TABLE sources_v2 (
    id    TEXT PRIMARY KEY,
    name  TEXT NOT NULL,
    tier  TEXT NOT NULL,
    score INTEGER NOT NULL,
    note  TEXT,
    url   TEXT
  );

  CREATE TABLE event_sources (
    event_id  TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES sources_v2(id),
    url       TEXT,   -- 事件级信源 URL（外链），可为空
    PRIMARY KEY (event_id, source_id)
  );
`

const RENAME_TO_FINAL = `
  ALTER TABLE stories_v2 RENAME TO stories;
  ALTER TABLE sources_v2 RENAME TO sources;
`

export const META_TABLES = `
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS state_info (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`

/**
 * 空库初始化：建基础表并把镜像表名改成正式名。
 * @returns {boolean} true = 本次新建；false = 已存在，跳过。
 */
export function ensureBaseSchema(db) {
  // 只对「完全空库」做引导：已有任意业务表时一律跳过，避免覆盖测试夹具/半成品库。
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
  if (existing.length) return false
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=OFF;')
  db.exec('SAVEPOINT init_base;')
  try {
    db.exec(BASE_SCHEMA_SQL)
    db.exec(RENAME_TO_FINAL)
    db.exec(META_TABLES)
    db.exec('RELEASE init_base;')
  } catch (err) {
    try { db.exec('ROLLBACK TO init_base; RELEASE init_base;') } catch { /* 回滚失败保留原始错误 */ }
    throw err
  } finally {
    try { db.exec('PRAGMA foreign_keys=ON;') } catch { /* 连接可能已关闭 */ }
  }
  return true
}

// Import only public content. Never sync user data or operating state.
export const CONTENT_TABLES = Object.freeze([
  'sources', 'stories', 'entities', 'subject_tags', 'events',
  'story_events', 'event_sources', 'event_entities', 'event_subject_tags',
  'forecast_events', 'stock_market', 'commodity_market',
  'event_documents', 'forecast_decisions',
])
