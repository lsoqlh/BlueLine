// Blue Line — 地理编码（地名 → 坐标反查）。零依赖 Node 26 全局 fetch，调 Nominatim（OSM 官方，
// 免费无 key）。定位：把 LLM 猜的坐标精修成权威坐标；查不到/歧义时保留 LLM 坐标兜底。
//
// 关键约束：
//   - 中文查中国地名 ✅；中文音译查外国地名 ❌（拼音被模糊匹配到无关欧洲 POI）。因此
//     「英文规范名 placeEn + 国家 country」是首选查询键；存量事件只有中文 place，需靠
//     geoEntities 种子（已知矿区/港口/海峡，中英名都有）+ LLM 坐标对撞校验兜底。
//   - Nominatim 官方 policy：1 req/s、必须带 User-Agent、不并发、只缓存自用查询（禁止批量/转卖）。
//     本项目 395 个唯一地名 ≈ 7 分钟一次性，远低于免费档与「本地装实例」门槛。
//   - 双层缓存：进程内存 Map（命中最快）+ place_cache 表（重启不丢、幂等）。
//
// 架构（异步混合）：LLM 继续吐 place + lat/lon，本模块只在「有信心命中」时替换坐标。
// writeEvent/persistState 是同步热路径，绝不塞网络调用——编码由 cron 每 tick 或回填脚本驱动。
import { GEO_ENTITIES } from '../../../src/data/geoEntities.ts'
import { LIMITS } from '../../shared/limits.mjs'

const NOMINATIM = 'https://nominatim.openstreetmap.org/search'
const USER_AGENT = `BlueLine/1.0 (news tracker; contact: ${process.env.BLUE_LINE_CONTACT ?? 'ops@example.com'})` // Nominatim policy 要求
// Nominatim fetch 超时：单次地理编码查询，10s 足够（官方要求
// 1 req/s 限速已由 throttle 保证，正常 <1s）；超时返回 null 保留 LLM 坐标兜底。
const GEOCODE_FETCH_TIMEOUT_MS = LIMITS.misc.geocodeFetchTimeoutMs

// ── 内存缓存 + 限速令牌桶 ────────────────────────────────────────────────
const memCache = new Map() // queryKey -> {lat, lon, ...} | null（null 表示查过但无果）
let lastRequestAt = 0
const MIN_INTERVAL_MS = 1100 // 1/s 略有余量

async function throttle() {
  const wait = MIN_INTERVAL_MS - (Date.now() - lastRequestAt)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastRequestAt = Date.now()
}

// ── 地名规范化（去噪 / 消歧）─────────────────────────────────────────────
// 库里有 8 种「利川」变体（韩国利川市（SK海力士总部）/韩国京畿道利川市/利川（韩国）…），
// 不规范化缓存命中率崩盘。剥离括号注释 + 「总部/交易所/法院/监狱/机场/大厦/附近海域」后缀。
const NOISE_SUFFIX = /(（[^）]*）|\([^)]*\)|附近海域|周边|一带|空域|边境|上空|总部|交易所|法院|监狱|机场|大厦)/g

export function normalizePlaceKey(place, { placeEn = null, country = null } = {}) {
  if (!place && !placeEn) return null
  // 有英文规范名 + 国家 → 最优键（消歧「利川」这类音译撞车）
  if (placeEn && country) return `${String(placeEn).trim().toLowerCase()}|${String(country).trim().toLowerCase()}`
  if (placeEn) return String(placeEn).trim().toLowerCase()
  // 只有中文：剥离噪音后缀，作为退化键（命中率低，靠对撞校验兜底）
  const cleaned = String(place).replace(NOISE_SUFFIX, '').trim()
  return cleaned ? cleaned.toLowerCase() : null
}

// ── 种子字典：geoEntities 手写节点（矿区/港口/海峡，Nominatim 覆盖差的正是这些）────────
export function seedGeoEntitiesCache(db) {
  const upsert = db.prepare(`INSERT INTO place_cache
    (query_key, place_zh, place_en, country, lat, lon, osm_type, addresstype, importance, source, resolved_at, hit_count)
    VALUES (?, ?, ?, ?, ?, ?, 'node', 'mine/port/chokepoint', 1.0, 'geo-entities', ?, 0)
    ON CONFLICT(query_key) DO NOTHING`)
  const now = new Date().toISOString()
  let seeded = 0
  for (const e of GEO_ENTITIES) {
    for (const key of [normalizePlaceKey(e.nameZh, { placeEn: e.name, country: e.country }), normalizePlaceKey(e.name, { placeEn: e.name })]) {
      if (!key) continue
      const r = upsert.run(key, e.nameZh, e.name, e.country ?? null, e.lat, e.lon, now)
      if (r.changes) seeded++
    }
  }
  return seeded
}

// ── 三级查询：内存 → place_cache 表 → Nominatim 网络 ──────────────────────
export async function geocodePlace(db, place, { placeEn = null, country = null, expected = null } = {}) {
  const key = normalizePlaceKey(place, { placeEn, country })
  if (!key) return null
  if (memCache.has(key)) return memCache.get(key)

  const row = db.prepare(`SELECT * FROM place_cache WHERE query_key=?`).get(key)
  if (row) {
    memCache.set(key, row)
    db.prepare(`UPDATE place_cache SET hit_count=hit_count+1 WHERE query_key=?`).run(key)
    return row
  }

  // 网络查询：优先英文规范名，退化用中文
  const query = placeEn ? placeEn : place
  const result = await nominatimSearch(query, country)
  memCache.set(key, result)
  if (result) {
    db.prepare(`INSERT INTO place_cache
      (query_key, place_zh, place_en, country, lat, lon, osm_type, addresstype, importance, source, resolved_at, hit_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'osm', ?, 0)
      ON CONFLICT(query_key) DO NOTHING`).run(
      key, place, placeEn, country ?? null, result.lat, result.lon,
      result.osm_type ?? null, result.addresstype ?? null, result.importance ?? null, new Date().toISOString(),
    )
  }
  return result
}

async function nominatimSearch(query, country) {
  try {
    await throttle()
    const params = new URLSearchParams({ q: query, format: 'json', limit: '3' })
    if (country) params.set('countrycodes', country)
    // 超时覆盖响应体读取；每次调用新建（一次性 signal）。超时打日志后走 catch 返回 null
    //（保留 LLM 坐标兜底），throttle 已推进 lastRequestAt，不会立刻重试风暴。
    const res = await fetch(`${NOMINATIM}?${params}`, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'zh-CN,zh;q=0.8,en;q=0.6' },
      signal: AbortSignal.timeout(GEOCODE_FETCH_TIMEOUT_MS),
    }).catch((err) => {
      if (err?.name === 'TimeoutError') {
        console.log(`[geocode] fetch timeout after ${GEOCODE_FETCH_TIMEOUT_MS}ms: ${new URL(NOMINATIM).host}`)
        throw new Error(`fetch timeout after ${GEOCODE_FETCH_TIMEOUT_MS}ms (${new URL(NOMINATIM).host})`)
      }
      throw err
    })
    if (!res.ok) return null
    const rows = await res.json()
    if (!Array.isArray(rows) || !rows.length) return null
    // 只接受「有地点意义」的类型：拒掉 amenity/restaurant/hospital 这类 POI 噪声
    const ok = rows.find((r) => !/(restaurant|hospital|amenity|shop|bar|cafe)/i.test(r.addresstype ?? r.type ?? ''))
    const r = ok ?? rows[0]
    return {
      lat: Number(r.lat), lon: Number(r.lon),
      osm_type: r.osm_type ?? r.type ?? null, addresstype: r.addresstype ?? null, importance: r.importance ?? null,
    }
  } catch {
    return null
  }
}

// ── 反查未编码事件（回填 + cron 都走这里）────────────────────────────────
// 只处理「place 非空但坐标无效」的事件；有信心命中才覆盖更新 events.lat/lon。
// 对撞校验：Nominatim 结果离 LLM 已有坐标 >100km 时，宁可保留 LLM 坐标（弱先验排除「巴黎医院」类离谱命中）。
export async function geocodeUnresolvedEvents(db, { limit = 10 } = {}) {
  const events = db.prepare(`SELECT id, lat, lon, place FROM events WHERE place IS NOT NULL AND place != '' AND (lat IS NULL OR lon IS NULL OR lat=0 OR lon=0) ORDER BY id LIMIT ?`).all(limit)
  let filled = 0
  for (const ev of events) {
    const hit = await geocodePlace(db, ev.place, { expected: ev.lat != null ? { lat: ev.lat, lon: ev.lon } : null })
    if (!hit) continue
    // 对撞：已有 LLM 坐标且偏离 >100km → 拒绝
    if (ev.lat != null && ev.lon != null) {
      const d = distKm({ lat: ev.lat, lon: ev.lon }, { lat: hit.lat, lon: hit.lon })
      if (d > 100) continue
    }
    db.prepare(`UPDATE events SET lat=?, lon=?, updated_at=? WHERE id=?`).run(hit.lat, hit.lon, new Date().toISOString(), ev.id)
    filled++
  }
  return { checked: events.length, filled }
}

function distKm(a, b) {
  const R = 6371
  const dLat = (b.lat - a.lat) * Math.PI / 180
  const dLon = (b.lon - a.lon) * Math.PI / 180
  const la1 = a.lat * Math.PI / 180
  const la2 = b.lat * Math.PI / 180
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
