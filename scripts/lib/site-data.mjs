// 站点数据只读取数（预渲染 / sitemap 共用；全量预渲染单）。
//
// 为什么直读 SQLite 而不是 GET /api/state（实测）
//   `GET /api/state` 现已**不再内联事件**（stories[].events 恒为空、只有 eventTotal）——
//   专题页靠 `/api/story/:id/events` 二次取数。预渲染需要「每个专题的事件数 / 首末事件日期 /
//   最新一条事件标题」，这些只能从库里拿；`/api/state` 的 699 条 stories 只剩元数据。
//   本模块只用 `readOnly: true` 打开（`SQLITE_OPEN_READONLY`）：不建表、不写入、不动 WAL，
//   对正在写库的 server 进程无阻塞（WAL 读快照）。
//
// 纪律：本模块**只读**，且只被 scripts/ 下的构建/机检脚本 import；server/** 不得 import 它。
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { isMacro, isHiddenStoryId, visibleEventPredicate } from '../../server/shared/mode.mjs'

import { siteOrigin } from '../../server/shared/site-origin.mjs'

export const SITE_ORIGIN = siteOrigin(process.env.BL_SITE_ORIGIN || process.env.BLUE_LINE_SITE_URL) ?? 'http://localhost:8787'
export const DEFAULT_DB = process.env.BL_DB ?? 'server/blueline.sqlite'

/*** 事件页取数窗口（天，含今天）与上限：对齐「最近 7 天或 top 20」。 */
export const EVENT_WINDOW_DAYS = Number(process.env.BL_EVENT_WINDOW_DAYS ?? 7)
export const EVENT_PAGE_MAX = Number(process.env.BL_EVENT_PAGE_MAX ?? 20)

/***
 * 进 sitemap 的**静态页**（除专题/事件外的固定页）。
 * 口径 = 「预渲染产物 + Caddy 真的会直出」两条件同时成立：
 * · `/` 排除——重定向页（LandingRedirect → /terminal/hk），不是可索引的 canonical 内容；
 * · `/v2/markets`、`/v2/forecasts` 排除——有产物但**故意不接线**（数据重页，见 Caddyfile 注释），
 * 爬虫拿到的是 SPA 壳，列进 sitemap 等于让入口指向空壳。
 * 机检会用 Caddyfile 的实际接线集合反过来核对本表（多列/漏列都判红）。 */
export const SITEMAP_STATIC_ROUTES = ['/about', '/methodology', '/privacy', '/news']

/** 产物命名约定（Caddyfile 的 rewrite 目标必须与之逐字一致，机检会核对）。 */
export const fileOf = (route) => (route === '/' ? 'index.html' : `${route.replace(/^\//, '').replace(/\//g, '-')}.html`)
export const urlOf = (route) => `${SITE_ORIGIN}${route === '/' ? '/' : route}`

// 只允许 ASCII 安全 id：它们要落成文件名，并被 Caddy 的正则捕获进 rewrite 目标。
// 不合规的 id **跳过并记账**（不猜、不转义——转义会让 "URL → 文件名" 不可机检）。
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** 站点侧「今天」：按 Asia/Shanghai 取日（站点服务中文市场；不随本机 TZ 漂移）。 */
export function todayInSiteTz(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

/**** 事件日期可能是 ISO 时间戳（50:03Z）或纯日期；统一取前 10 位（站点展示口径）。 */
const day = (s) => (typeof s === 'string' ? s.slice(0, 10) : '')

const shiftDays = (dayStr, delta) => {
  const d = new Date(`${dayStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

/**
 * 读取站点事实：专题（kind='topic'）+ 最近窗口内的头部事件。
 * 返回结构是**确定性**的（排序、字段、命名都固定），供 manifest/sitemap/机检三处共用。
 */
export function loadSiteData({ dbPath = DEFAULT_DB, now = new Date() } = {}) {
  const abs = resolve(dbPath)
  if (!existsSync(abs)) throw new Error(`库不存在：${abs}（预渲染/sitemap 需要只读取数；BL_DB 可覆盖）`)
  const db = new DatabaseSync(abs, { readOnly: true })
  try {
    const today = todayInSiteTz(now)
    // ── 专题（全部，不做「事件数 Top-N」筛选：要求全量） ──────────────
    const storyRows = db
      .prepare(
        `SELECT s.id, s.title, s.dek, s.started_at, s.position
           FROM stories s
          WHERE s.kind = 'topic'
          ORDER BY (s.position IS NULL), s.position, s.id`,
      )
      .all()
    // 必须先套用与 API 相同的可见性谓词，再统计和挑 marker。不能先在 SQL 取每个专题的
    // 第一条再过滤：那会让被隐藏的头条挡住下一条真正可见的事件，预渲染永远等不到它。
    const statsByStory = new Map()
    const eventRows = db.prepare(
      `SELECT se.story_id, e.id, e.date, e.title, e.summary, e.macro_hidden
         FROM story_events se JOIN events e ON e.id = se.event_id
        ORDER BY se.story_id, e.date, e.id`,
    ).all()
    for (const r of eventRows) {
      if (!visibleEventPredicate(r) || (isMacro() && isHiddenStoryId(r.story_id))) continue
      const stats = statsByStory.get(r.story_id) ?? { count: 0, firstDate: '', lastDate: '', latest: null }
      const date = day(r.date)
      stats.count++
      if (!stats.firstDate || date < stats.firstDate) stats.firstDate = date
      if (!stats.lastDate || date > stats.lastDate) stats.lastDate = date
      // 与页面时间线一致使用非未来事件作为就绪 marker；空字符串日期排在最前，不会被选中。
      if (date && date <= today) stats.latest = { id: r.id, date, title: r.title ?? '' }
      statsByStory.set(r.story_id, stats)
    }

    const skipped = []
    const stories = []
    for (const r of storyRows) {
      if (isMacro() && isHiddenStoryId(r.id)) continue
      if (!SAFE_ID.test(r.id)) { skipped.push({ kind: 'story', id: r.id, reason: 'id 含非 ASCII 安全字符，无法安全落成文件名' }); continue }
      const stats = statsByStory.get(r.id) ?? { count: 0, firstDate: '', lastDate: '', latest: null }
      const route = `/story/${r.id}`
      stories.push({
        kind: 'story',
        id: r.id,
        route,
        file: fileOf(route),
        url: urlOf(route),
        title: r.title ?? r.id,
        dek: r.dek ?? '',
        startedAt: day(r.started_at),
        eventCount: stats.count,
        firstDate: stats.firstDate,
        lastDate: stats.lastDate,
        // 停更 >90 天：仍可直链，但不进 sitemap（归档策略）。
        stale: Boolean(stats.lastDate && stats.lastDate < shiftDays(today, -90)),
        latestEvent: stats.latest,
        // 就绪 marker 用：整页文本里必须出现「最新可见事件标题」的一段（规范化后比对）。
        expectText: stats.latest?.title ?? '',
        // ⚠ lastmod 口径：专题**最近事件日期**（数据真源）。库里有未来日的日历类事件
        // （MACRO-FED/CN 的 等）⇒ 压到今天，避免 sitemap 出现未来 lastmod。
        lastmod: clampDay(stats.latest?.date || stats.lastDate, today),
      })
    }

    // ── 头部事件页（最近 N 天；排除未来日历事件与摘要过短的条目） ────────────────
    const since = shiftDays(today, -(EVENT_WINDOW_DAYS - 1))
    const evRows = db
      .prepare(
        `SELECT e.id, e.date, e.title, e.summary, e.major, e.macro_hidden,
                (SELECT s.id FROM story_events se JOIN stories s ON s.id = se.story_id
                  WHERE se.event_id = e.id AND s.kind = 'topic' AND se.is_primary = 1 LIMIT 1) AS primary_story_id,
                (SELECT s.title FROM story_events se JOIN stories s ON s.id = se.story_id
                  WHERE se.event_id = e.id AND s.kind = 'topic' AND se.is_primary = 1 LIMIT 1) AS primary_story_title,
                (SELECT COUNT(*) FROM story_events se JOIN stories s ON s.id = se.story_id
                  WHERE se.event_id = e.id AND s.kind = 'topic') AS topic_links
           FROM events e
          WHERE substr(e.date, 1, 10) >= ? AND substr(e.date, 1, 10) <= ?
            AND e.id NOT LIKE 'srv-cal-%'
            AND e.summary IS NOT NULL AND length(e.summary) >= 40
          ORDER BY e.major DESC, topic_links > 0 DESC, e.date DESC, e.id`,
      )
      .all(since, today)

    const events = []
    const seenTitle = new Set()
    for (const r of evRows) {
      if (events.length >= EVENT_PAGE_MAX) break
      if (!visibleEventPredicate(r)) continue
      if (!SAFE_ID.test(r.id)) { skipped.push({ kind: 'event', id: r.id, reason: 'id 含非 ASCII 安全字符' }); continue }
      const primaryHidden = isMacro() && isHiddenStoryId(r.primary_story_id)
      const d = day(r.date)
      const key = normalizeKey(r.title).slice(0, 24)
      if (key && seenTitle.has(key)) continue // 同标题多 id（同题转载）只留一条，避免 sitemap 内重复内容
      seenTitle.add(key)
      const route = `/event/${r.id}`
      events.push({
        kind: 'event',
        id: r.id,
        route,
        file: fileOf(route),
        url: urlOf(route),
        title: r.title ?? r.id,
        summary: r.summary ?? '',
        date: d,
        major: !!r.major,
        storyId: primaryHidden ? null : (r.primary_story_id ?? null),
        storyTitle: primaryHidden ? null : (r.primary_story_title ?? null),
        topicLinks: Number(r.topic_links ?? 0),
        expectText: r.title ?? '',
        lastmod: clampDay(d, today),
      })
    }

    return {
      generatedAt: now.toISOString(),
      today,
      siteOrigin: SITE_ORIGIN,
      dbPath: abs,
      eventWindow: { since, until: today, days: EVENT_WINDOW_DAYS, max: EVENT_PAGE_MAX },
      stories,
      events,
      skipped,
    }
  } finally {
    db.close()
  }
}

/** 未来日压到今天（lastmod 不得出现未来时间）。 */
function clampDay(d, today) {
  if (!d) return today
  return d > today ? today : d
}

/** 文本规范化（去空白/标点，仅留 CJK 与字母数字）：用于「页面里是否真的出现了这段数据」的比对。 */
export function normalizeKey(s) {
  return String(s ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。、；：？！“”‘’（）《》【】·—…,.;:?!"'()\[\]{}<>|/\\+*=_~`^%$#@&]/g, '')
    .toLowerCase()
}
