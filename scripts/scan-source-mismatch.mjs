// 存量幻觉/信源错配扫描（ORA 案治本 ③）——只读报告，绝不写库。
// 用法：node scripts/scan-source-mismatch.mjs [db路径] [--json 输出文件]
// 信号：
//   SIG-A 主题错配（确定）：事件标题/摘要含英文 token（≥4 字母），URL slug 主题 token ≥2，
//          且两者交集（含互为子串）为空 → LLM 自由分配信源错配（如 ORA 私募事件 ↔ 南澳债务文章）。
//   SIG-D 日期错配（确定）：URL 内嵌 YYYY[-/]MM 与事件日期差 > 365 天 → 旧闻 URL 挂新事件。
//   SIG-B 纯中文事件 + slug 主题词（可疑）：事件无英文 token 但 slug 主题 token ≥3 → 字面无法验证，
//          但 ORA 案即此类（中文标题挂英文主题 slug）。
//   SIG-C 同事件多源互斥（可疑）：同事件 ≥2 个可判定 URL，slug 主题两两零交集 → 至少一个错配。
//   SIG-D2 日期错配（可疑）：URL 内嵌日期与事件日期差 120-365 天。
// 跳转域（google rss / 无解码目标的聚合跳转）标「无法判定」，不进错配档。
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2] || new URL('../server/blueline.sqlite', import.meta.url).pathname
const jsonOut = process.argv[3] === '--json' ? process.argv[4] : null

const STOP = new Set([
  'https', 'http', 'www', 'com', 'au', 'html', 'htm', 'php', 'asp', 'shtml', 'pdf', 'news', 'story',
  'stories', 'article', 'articles', 'artilce', 'index', 'page', 'rss', 'feed', 'mobile', 'www2', 'app',
  'breaking', 'world', 'business', 'finance', 'money', 'company', 'market', 'markets',
  'report', 'reports', 'features', 'latest', 'video', 'videos', 'photos', 'amp', 'ref',
  'aid', 'tid', 'c', 'mkt', 'oc', 'us', 'en', 'au', 'uk', 'cn', 'aspx', 'apiclick',
  // 常见栏目/平台路径词（非主题词）
  'detail', 'herald', 'internation', 'qishidongtai', 'guojiyuanyousc', 'listedco', 'listconews',
  'sehk', 'doc', 'jjzl', 'fund', 'nation', 'national', 'general', 'analysis', 'analyses',
  'preview', 'hans', 'blog', 'default', 'content', 'view', 'home', 'opinion', 'archive',
  'media', 'press', 'release', 'wire', 'post', 'breakingnews', 'topnews', 'headlines',
])
const REDIRECT_HOSTS = new Set([
  'news.google.com', 'www.bing.com', 'bing.com', 'feedproxy.google.com', 't.co', 'archive.ph',
  'archive.today', 'r.jina.ai', 'www.google.com', 'google.com', 'bit.ly', 'tinyurl.com',
])
const THEMATIC_MIN = 4 // 主题 token 最短字母数
const isStop = (t) => STOP.has(t)
// 主题词判定：纯字母（或字母为主）、4-16 字符；数字混杂（含 4+ 连续数字）与
// 长 hex id（16+ 字符且字母数字混杂）视为 ID 而非主题词。
const isThematic = (t) =>
  t.length >= THEMATIC_MIN && t.length <= 16 && !isStop(t) && /^[a-z]+$/.test(t)

function slugTokens(url) {
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^www\./, '')
    const path = u.pathname.replace(/\.(html|htm|shtml|php|aspx|asp|pdf|do|jsp)(\?.*)?$/i, '')
    const parts = [...path.split('/'), ...host.split('.')]
      .flatMap((p) => p.split(/[-_+]/))
      .map((t) => t.toLowerCase().replace(/[^a-z0-9]/g, ''))
      .filter(isThematic)
    return { host, tokens: [...new Set(parts)] }
  } catch { return { host: '', tokens: [] } }
}

function urlDate(url) {
  const m = url.match(/\/((?:19|20)\d{2})[\/-](\d{2})(?:\/|\b)/)
  return m ? `${m[1]}-${m[2]}` : null
}

function decodeRedirect(url) {
  // bing apiclick 等跳转域：url= 参数解码出真实目标
  const m = url.match(/[?&]url=([^&]+)/i)
  if (!m) return null
  try { return decodeURIComponent(m[1]) } catch { return null }
}

function englishTokens(text) {
  const raw = String(text ?? '').match(/[A-Za-z][A-Za-z0-9.-]{3,}/g) ?? []
  const toks = raw
    .map((t) => t.replace(/[^a-z0-9]/gi, '').toLowerCase())
    .filter((t) => t.length >= THEMATIC_MIN && !isStop(t))
  return [...new Set(toks)]
}

function related(aTokens, bTokens) {
  if (!aTokens.length || !bTokens.length) return false
  return aTokens.some((a) => bTokens.some((b) => a.includes(b) || b.includes(a)))
}

function monthDiff(d1, d2) {
  const [y1, m1] = d1.slice(0, 7).split('-').map(Number)
  const [y2, m2] = d2.slice(0, 7).split('-').map(Number)
  return (y2 - y1) * 12 + (m2 - m1)
}

const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = db.prepare(`
  SELECT e.id AS event_id, e.date AS event_date, e.title AS event_title, e.summary AS event_summary,
         es.url AS url, s.name AS source_name, s.url AS source_url
  FROM events e
  JOIN event_sources es ON es.event_id = e.id
  JOIN sources s ON s.id = es.source_id
  WHERE (es.url IS NOT NULL AND es.url != '') OR (s.url IS NOT NULL AND s.url != '')
  ORDER BY e.id
`).all()

const findings = [] // { level, signal, eventId, eventDate, eventTitle, url, sourceName }
const byEvent = new Map() // eventId -> [{url, tokens, host, resolved}]
const unresolved = [] // 纯跳转无法判定

for (const r of rows) {
  const url = r.url || r.source_url
  if (!url) continue
  const list = byEvent.get(r.event_id) ?? []
  const entry = { url, host: '', tokens: [], resolved: null }
  try {
    const u = new URL(url)
    entry.host = u.hostname.replace(/^www\./, '')
  } catch { continue }
  if (REDIRECT_HOSTS.has(entry.host)) {
    const real = decodeRedirect(url)
    if (real) entry.resolved = real
    else { unresolved.push({ ...r, url }); continue }
  }
  const target = entry.resolved ?? url
  const st = slugTokens(target)
  entry.tokens = st.tokens
  entry.host = st.host || entry.host
  list.push(entry)
  byEvent.set(r.event_id, list)
}

for (const [eventId, list] of byEvent) {
  const r = rows.find((x) => x.event_id === eventId)
  if (!r) continue
  // 只取标题英文词（summary 长文本易混入正文杂词，误报多）
  const enTok = englishTokens(r.event_title)
  const eventDate = String(r.event_date ?? '').slice(0, 7)
  const isOra = eventId.includes('ora-ax')
  const seen = new Set()
  for (const e of list) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    const url = e.resolved ?? e.url
    const d = urlDate(url)
    let level = null, signal = null, why = null
    if (d) {
      const diff = Math.abs(monthDiff(d, eventDate))
      if (diff > 12) { level = '确定错配'; signal = 'SIG-D'; why = `URL 日期 ${d} 与事件日期 ${eventDate} 差 ${diff} 月` }
      else if (diff > 4) { level = '可疑'; signal = 'SIG-D2'; why = `URL 日期 ${d} 与事件日期 ${eventDate} 差 ${diff} 月` }
    }
    if (!level && enTok.length && e.tokens.length >= 2 && !related(enTok, e.tokens)) {
      // 事件英文词 ≥3 才定「确定」（单/双词零交集可能是「事件提多主体、URL 讲其一」的部分相关）
      const strong = enTok.length >= 3
      level = strong ? '确定错配' : '可疑'
      signal = strong ? 'SIG-A' : 'SIG-A2'
      why = `事件英文词 [${enTok.slice(0, 4).join(', ')}] 与 slug [${e.tokens.slice(0, 4).join(', ')}] 零交集${strong ? '' : '（英文词<3，可能部分相关）'}`
    }
    if (!level && !enTok.length && e.tokens.length >= 3) {
      level = '可疑'; signal = 'SIG-B'
      why = `纯中文事件挂英文主题 slug [${e.tokens.slice(0, 5).join(', ')}]`
    }
    if (level) findings.push({
      level, signal, eventId, eventDate: String(r.event_date ?? '').slice(0, 10),
      eventTitle: r.event_title, url, sourceName: r.source_name, why, ora: isOra,
    })
  }
  // SIG-C 同事件多源互斥
  const judged = list.filter((e) => (e.resolved ?? e.url) && (e.tokens.length >= 2 || urlDate(e.resolved ?? e.url)))
  if (judged.length >= 2) {
    let mutex = false
    for (let i = 0; i < judged.length && !mutex; i++)
      for (let j = i + 1; j < judged.length; j++)
        if (judged[i].tokens.length >= 2 && judged[j].tokens.length >= 2 && !related(judged[i].tokens, judged[j].tokens)) { mutex = true; break }
    if (mutex) {
      findings.push({
        level: '可疑', signal: 'SIG-C', eventId, eventDate: String(r.event_date ?? '').slice(0, 10),
        eventTitle: r.event_title,
        url: judged.slice(0, 4).map((e) => e.resolved ?? e.url).join('  ||  '),
        sourceName: `${judged.length} 个 URL 主题互斥`, why: '同事件多个信源 URL slug 主题两两零交集', ora: isOra,
      })
    }
  }
}

const def = findings.filter((f) => f.level === '确定错配')
const susp = findings.filter((f) => f.level === '可疑')
const oraDef = def.filter((f) => f.ora)
// URL 复读机：同一 URL 挂在 ≥5 个不同事件上（LLM 复制信源模式，ORA 案外更广的错配形态）
const urlEventCount = new Map()
for (const [eventId, list] of byEvent) for (const e of list) {
  const u = e.resolved ?? e.url
  if (!urlEventCount.has(u)) urlEventCount.set(u, new Set())
  urlEventCount.get(u).add(eventId)
}
const repeaters = [...urlEventCount.entries()].filter(([, s]) => s.size >= 5).sort((a, b) => b[1].size - a[1].size)
console.log(`事件-信源链接总数（带 URL）: ${rows.length}`)
console.log(`纯跳转无法判定: ${unresolved.length}`)
console.log(`确定错配: ${def.length}（其中 ORA 案 ${oraDef.length}）`)
console.log(`可疑: ${susp.length}`)
console.log(`URL 复读机（同 URL 挂 ≥5 个不同事件）: ${repeaters.length} 个 URL，涉及 ${repeaters.reduce((n, [, s]) => n + s.size, 0)} 条事件-链接`)
for (const [u, s] of repeaters.slice(0, 10)) console.log(`  ${s.size} 事件 ← ${u.slice(0, 100)}`)
console.log('\n===== 确定错配（按信号分组 Top 30）=====')
for (const sig of ['SIG-A', 'SIG-D']) {
  const g = def.filter((f) => f.signal === sig)
  console.log(`\n-- ${sig} (${g.length} 条) --`)
  for (const f of g.slice(0, 15)) {
    console.log(`[${f.eventDate}] ${f.eventTitle.slice(0, 42)}`)
    console.log(`    ← ${f.url.slice(0, 110)} (${f.sourceName ?? '?'}) | ${f.why}`)
  }
}
console.log('\n===== 可疑（Top 30）=====')
for (const f of susp.slice(0, 30)) {
  console.log(`[${f.signal}][${f.eventDate}] ${f.eventTitle.slice(0, 42)}`)
  console.log(`    ← ${f.url.slice(0, 110)} (${f.sourceName ?? '?'}) | ${f.why}`)
}
if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ determined: def, suspect: susp, unresolved: unresolved.length, ora: { determined: oraDef }, generatedAt: new Date().toISOString() }, null, 2))
  console.log(`\n清单已写入 ${jsonOut}`)
}
