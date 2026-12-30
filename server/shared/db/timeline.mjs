// 时间线版本与实际写入同事务；回滚不改变读端版本。仅内容差异触发更新。
// 主键分区使一个专题的变更不会让所有已展开的专题重载。
export function installTimelineRevisions(db, tables) {
  if (!['events', 'event_sources', 'event_entities', 'event_subject_tags', 'story_events', 'sources'].every(t => tables.includes(t))) return
  db.exec(`CREATE TABLE IF NOT EXISTS timeline_revisions (
    scope TEXT NOT NULL, owner TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(scope, owner))`)
  const membership = (alias, key, scope) => `
    INSERT INTO timeline_revisions VALUES ('${scope}', ${alias}.${key}, hex(randomblob(12))) ON CONFLICT(scope,owner) DO UPDATE SET version=excluded.version;`
  function notify(table, a) {
    if (table === 'story_events') return membership(a, 'story_id', 'topic')
    const predicate = table === 'sources'
      ? `event_id IN (SELECT event_id FROM event_sources WHERE source_id=${a}.id)`
      : `event_id=${a}.${table === 'events' ? 'id' : 'event_id'}`
    return `
      INSERT INTO timeline_revisions
        SELECT 'topic', story_id, hex(randomblob(12)) FROM story_events WHERE ${predicate} ON CONFLICT(scope,owner) DO UPDATE SET version=excluded.version;
      INSERT INTO timeline_revisions
        SELECT 'stock', entity_ref, hex(randomblob(12)) FROM event_entities WHERE ${predicate} ON CONFLICT(scope,owner) DO UPDATE SET version=excluded.version;
      ${table === 'event_entities' ? membership(a, 'entity_ref', 'stock') : ''}`
  }
  for (const [table, columns] of Object.entries({
    events: 'date title summary major enriched keywords image_url lat lon place correction',
    sources: 'name tier score url',
    event_sources: 'event_id source_id url',
    event_subject_tags: 'event_id tag',
    story_events: 'event_id story_id',
    event_entities: 'event_id entity_ref',
  })) {
    const changed = columns.split(' ').map(key => `OLD.${key} IS NOT NEW.${key}`).join(' OR ')
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      // 事件和来源先建行后挂链，初始版本由挂链负责；删除走外键级联。
      if (['events', 'sources'].includes(table) && action !== 'UPDATE') continue
      const body = action === 'DELETE' ? notify(table, 'OLD') :
        (action === 'UPDATE' && !['events', 'sources'].includes(table) ? notify(table, 'OLD') : '') + notify(table, 'NEW')
      db.exec(`CREATE TRIGGER IF NOT EXISTS timeline_${table}_${action} AFTER ${action} ON ${table}
        ${action === 'UPDATE' ? 'WHEN ' + changed : ''} BEGIN ${body} END`)
    }
  }
}

export function timelineRevisions(db) {
  return new Map(db.prepare('SELECT scope,owner,version FROM timeline_revisions').all()
    .map(r => [`${r.scope}:${r.owner}`, r.version]))
}

export function projectCorrection(out, row) {
  if (row.correction) {
    out.correction = row.correction
    out.hasCorrection = true
  }
  return out
}

function group(db, sql, ids) {
  const result = new Map()
  for (const row of db.prepare(sql).all(ids)) {
    if (!result.has(row.event_id)) result.set(row.event_id, [])
    result.get(row.event_id).push(row)
  }
  return result
}

// 同一快照内读取总量、稳定键集页和本页关联行。limit 缺省保留完整导出契约。
export function readTimeline(db, { id, owner, stock, macro, visibility, limit, before, jsonParse }) {
  db.exec('SAVEPOINT timeline_read')
  try {
    const scope = stock ? 'stock' : 'topic'
    const version = db.prepare('SELECT version FROM timeline_revisions WHERE scope=? AND owner=?').get(scope, owner)
    const from = `FROM ${stock ? 'event_entities' : 'story_events'} link JOIN events ev ON ev.id=link.event_id
      WHERE link.${stock ? 'entity_ref' : 'story_id'}=? ${visibility}`
    const agg = db.prepare(`SELECT count(*) AS n, min(ev.date) AS first, max(ev.date) AS last ${from}`).get(owner)
    const sourceTotal = db.prepare(`SELECT count(DISTINCT source_id) AS n FROM event_sources
      WHERE event_id IN (SELECT ev.id ${from})`).get(owner).n
    const rows = db.prepare(`SELECT ev.* ${from} ${before ? 'AND (ev.date, ev.id) < (?, ?)' : ''}
      ORDER BY ev.date DESC, ev.id DESC LIMIT ?`).all(owner, ...(before ? [before.date, before.id] : []), limit ?? -1).reverse()
    const ids = JSON.stringify(rows.map(r => r.id))
    const page = 'IN (SELECT value FROM json_each(?))'
    const sources = group(db, `SELECT es.event_id, es.url AS article, s.id, s.name, s.tier, s.score, s.url
      FROM event_sources es JOIN sources s ON s.id=es.source_id WHERE es.event_id ${page} ORDER BY es.source_id`, ids)
    const tags = group(db, `SELECT event_id, tag FROM event_subject_tags WHERE event_id ${page} ORDER BY tag`, ids)
    const entities = macro ? new Map() : group(db, `SELECT event_id,entity_ref FROM event_entities WHERE event_id ${page} ORDER BY entity_ref`, ids)
    const registry = new Map()
    const events = rows.map(row => {
      const links = sources.get(row.id) ?? []
      for (const { id, name, tier, score, url } of links) registry.set(id, { id, name, tier, score, url })
      const out = projectCorrection({
        id: row.id, date: row.date, title: row.title, summary: row.summary ?? '',
        major: !!row.major, enriched: row.enriched === 1,
        sourceIds: links.map(s => s.id),
        sources: links.map(s => ({ id: s.id, name: s.name, ...(s.article ? { url: s.article } : {}) })),
        tags: (tags.get(row.id) ?? []).map(t => t.tag),
      }, row)
      const tickers = (entities.get(row.id) ?? []).map(t => t.entity_ref).filter(ref => /^[A-Z0-9]+(?:\.[A-Z]{1,4})?$/.test(ref))
      if (tickers.length) out.tickers = tickers
      if (row.image_url) out.imageUrl = row.image_url
      const kw = jsonParse(row.keywords, undefined)
      if (kw) out.keywords = kw
      if (row.lat != null || row.lon != null || row.place) {
        out.location = { lat: row.lat ?? undefined, lon: row.lon ?? undefined, place: row.place ?? undefined }
      }
      return out
    })
    const cursor = rows[0]
    return {
      id, eventTotal: agg.n, events, sources: [...registry.values()], sourceTotal,
      firstEventDate: agg.first?.slice(0,10), lastEventDate: agg.last?.slice(0,10),
      eventRevision: version?.version ?? '0',
      ...(limit && rows.length === limit ? { before: { date: cursor.date, id: cursor.id } } : {}),
    }
  } finally {
    db.exec('RELEASE timeline_read')
  }
}
