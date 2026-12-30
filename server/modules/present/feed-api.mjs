import { createHash } from 'node:crypto'
import { decodeFeedCursor, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT, FEED_WINDOW_MS } from '../../shared/db/access.mjs'
import { isCoreMarketTicker, marketSuffixOfTicker } from '../process/stock-topics.mjs'
import { categoryOfStory } from './v2-api.mjs'

const FEED_WINDOWS = {
  '24h': 24 * 60 * 60 * 1000,
  '48h': FEED_WINDOW_MS,
  '72h': 72 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

// The feed polls once per minute. Round the window and generatedAt together to keep
// identical pages cacheable across polls, and exclude future events even with an explicit until.
const MINUTE = 60_000

export function parseFeedParams(searchParams, now = Date.now()) {
  const bad = (code, error) => ({ ok: false, code, error })
  const window = searchParams.get('window') ?? '48h'
  if (!Object.hasOwn(FEED_WINDOWS, window)) {
    return bad('BAD_WINDOW', `window must be one of ${Object.keys(FEED_WINDOWS).join('|')}`)
  }
  const nowMs = Math.floor(now / MINUTE) * MINUTE
  const sinceRaw = searchParams.get('since')
  const untilRaw = searchParams.get('until')
  const untilMs = untilRaw === null ? nowMs : Math.min(Date.parse(untilRaw), nowMs)
  const sinceMs = sinceRaw === null ? untilMs - FEED_WINDOWS[window] : Date.parse(sinceRaw)
  if (sinceRaw !== null && !Number.isFinite(sinceMs)) return bad('BAD_SINCE', 'since must be an ISO8601 timestamp')
  if (!Number.isFinite(untilMs)) return bad('BAD_UNTIL', 'until must be an ISO8601 timestamp')
  if (sinceMs > untilMs) return bad('BAD_WINDOW_ORDER', 'since must not be later than until')

  let limit = FEED_DEFAULT_LIMIT
  const limitRaw = searchParams.get('limit')
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) return bad('BAD_LIMIT', `limit must be an integer in 1..${FEED_MAX_LIMIT}`)
    limit = Number(limitRaw)
    if (limit < 1 || limit > FEED_MAX_LIMIT) {
      return bad('LIMIT_OUT_OF_RANGE', `limit must be in 1..${FEED_MAX_LIMIT} (got ${limit})`)
    }
  }
  const cursorRaw = searchParams.get('cursor')
  let cursor = null
  if (cursorRaw !== null) {
    cursor = decodeFeedCursor(cursorRaw)
    if (!cursor) return bad('BAD_CURSOR', 'cursor is not a valid feed cursor')
  }

  // Forecasts are served separately. Reject unsupported kinds explicitly.
  const kindRaw = searchParams.get('kind')
  if (kindRaw !== null && kindRaw !== 'event') {
    return bad('BAD_KIND', "kind must be 'event' ('all' 为预留位、尚未实现；forecast 那半不走本口)")
  }

  const located = searchParams.get('located')
  if (located !== null && located !== '0' && located !== '1') return bad('BAD_LOCATED', "located must be '1' or '0'")
  return {
    ok: true,
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    generatedAt: new Date(nowMs).toISOString(),
    limit,
    located: located === '1',
    cursor,
  }
}

function feedAnchorUrl(anchor) {
  const t = anchor.kind === 'stock' ? anchor.tickers?.[0] : null
  if (t && isCoreMarketTicker(t)) {
    const sfx = marketSuffixOfTicker(t)
    const cat = sfx === 'hk' ? 'hk' : sfx === 'ax' ? 'ax' : (sfx === 'ss' || sfx === 'sz') ? 'cn' : null
    if (cat) return `/terminal/${cat}/stock/${t}`
  }
  return `/story/${anchor.storyId}`
}

function publicAnchor(anchor) {
  const category = categoryOfStory({ id: anchor.storyId, tickers: anchor.tickers })
  return { ...anchor, category, url: feedAnchorUrl(anchor) }
}

// The response must contain exactly the bytes used for the ETag.
export function feedResponse(page, { since, until, limit, generatedAt }) {
  const body = JSON.stringify({
    window: { since, until },
    total: page.total,
    limit,
    nextCursor: page.nextCursor,
    generatedAt,
    items: page.items.map(({ event, tags, anchors, breaking }) => ({
      event,
      ...(tags ? { tags } : {}),
      anchors: anchors.map(publicAnchor),
      breaking,
    })),
  })
  const etag = `W/"feed-${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`
  return { body, etag }
}
