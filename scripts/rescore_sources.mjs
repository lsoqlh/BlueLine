#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const dbFile = process.env.BLUE_LINE_DB_FILE
  ? join(root, 'server', process.env.BLUE_LINE_DB_FILE)
  : join(root, 'server', 'blueline.sqlite')
const dataJson = join(root, 'server', 'data.json')
const backupDir = join(root, 'backups')
const write = process.argv.includes('--write')
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')

const TIER_DEFAULT_SCORE = {
  official: 92, wire: 88, mainstream: 78, state_media: 50, osint: 70, rumor: 20,
}

const SCORE_RULES = [
  {
    score: 94,
    note: 'Regulator or official primary source',
    patterns: [
      /\bfda\b|fda\.gov|openfda|clinicaltrials\.gov|nmpa|国家药监局|药监局/i,
      /\bwho\b|who\.int|un\.org|sec\.gov|asx\.com\.au|gov\.uk|europa\.eu/i,
    ],
  },
  { score: 89, note: 'Global wire service', patterns: [/\breuters\b|apnews|associated press|afp|法新社|美联社|路透/i] },
  { score: 84, note: 'High-trust business or policy outlet', patterns: [/\bbloomberg\b|financial times|\bft\b|wall street journal|wsj|财新|nikkei|economist/i] },
  { score: 82, note: 'Established national outlet', patterns: [/\bbbc\b|abc\.net\.au|afr|new york times|washington post|guardian|pbs|france 24|nhk/i] },
  { score: 80, note: 'Specialist industry outlet', patterns: [/stat news|massdevice|medical device network|medtech|endpoints|fierce|medical xpress|clinical leader|mining\.com|mining weekly/i] },
  { score: 72, note: 'Specialist data or trade source', patterns: [/kpler|tankertrackers|bellingcat|citeline|lexology|globenewswire|pr newswire/i] },
  { score: 58, note: 'State-backed or official-background media', patterns: [/xinhua|新华|cctv|央视|人民网|people's daily|chinadaily|中国日报|中新网|环球时报|global times|观察者/i] },
  { score: 45, note: 'Aggregator or thinly attributed repost', patterns: [/news\.google\.com|google news|yahoo news|msn\.com|新浪军事|手机新浪网/i] },
  { score: 22, note: 'Social or unverified channel', patterns: [/telegram|reddit|x posts|twitter|weibo|微博|rumor|爆料/i] },
]

function sqliteJson(sql) {
  const out = execFileSync('sqlite3', ['-json', dbFile, sql], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 }).trim()
  return out ? JSON.parse(out) : []
}

function sqlQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

function sourceFingerprint(name, url) {
  let host = ''
  let urlText = url ?? ''
  try {
    host = url ? new URL(url).hostname.replace(/^www\./, '') : ''
    if (host === 'news.google.com') urlText = ''
  } catch {
    host = ''
  }
  return `${name ?? ''} ${host === 'news.google.com' ? '' : host} ${urlText}`.toLowerCase()
}

function scoreSource(source) {
  const tier = Object.hasOwn(TIER_DEFAULT_SCORE, source?.tier) ? source.tier : 'mainstream'
  const base = TIER_DEFAULT_SCORE[tier] ?? 50
  const text = sourceFingerprint(source?.name, source?.url)
  const matched = SCORE_RULES.find((rule) => rule.patterns.some((pattern) => pattern.test(text)))
  if (!matched) return { score: base, note: source?.note }
  if (tier === 'rumor') return { score: Math.min(base, matched.score), note: source?.note ?? matched.note }
  if (tier === 'official' && matched.score < 80) return { score: base, note: source?.note ?? matched.note }
  return { score: matched.score, note: source?.note ?? matched.note }
}

function readState() {
  const stories = sqliteJson('SELECT data FROM stories ORDER BY position ASC, id ASC;').map((row) => JSON.parse(row.data))
  const sources = sqliteJson('SELECT data FROM sources ORDER BY position ASC, id ASC;').map((row) => JSON.parse(row.data))
  const metaRows = sqliteJson("SELECT value FROM meta WHERE key = 'app' LIMIT 1;")
  const infoRows = sqliteJson("SELECT value FROM state_info WHERE key = 'savedAt' LIMIT 1;")
  let meta = {}
  try {
    meta = metaRows[0]?.value ? JSON.parse(metaRows[0].value) : {}
  } catch {
    meta = {}
  }
  return { stories, sources, meta, savedAt: infoRows[0]?.value ?? null }
}

function writeState(state) {
  const savedAt = new Date().toISOString()
  const sql = [
    'BEGIN IMMEDIATE;',
    'DELETE FROM stories;',
    'DELETE FROM sources;',
    'DELETE FROM meta;',
    'DELETE FROM state_info;',
    ...state.stories.map((story, i) => `INSERT INTO stories (id, position, data, updated_at) VALUES (${sqlQuote(story.id)}, ${i}, ${sqlQuote(JSON.stringify(story))}, ${sqlQuote(savedAt)});`),
    ...state.sources.map((source, i) => `INSERT INTO sources (id, position, data, updated_at) VALUES (${sqlQuote(source.id)}, ${i}, ${sqlQuote(JSON.stringify(source))}, ${sqlQuote(savedAt)});`),
    `INSERT INTO meta (key, value) VALUES ('app', ${sqlQuote(JSON.stringify({ ...(state.meta ?? {}), sourcesRescoredAt: Date.now(), sourcesRescoredBy: 'scripts/rescore_sources.mjs' }))});`,
    `INSERT INTO state_info (key, value) VALUES ('savedAt', ${sqlQuote(savedAt)});`,
    'COMMIT;',
  ].join('\n')
  execFileSync('sqlite3', [dbFile], { input: sql, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 })
}

if (!existsSync(dbFile)) {
  console.error(`SQLite file not found: ${dbFile}`)
  process.exit(1)
}

mkdirSync(backupDir, { recursive: true })
const state = readState()
const changes = []
const sources = state.sources.map((source) => {
  const scored = scoreSource(source)
  const next = { ...source, score: scored.score }
  if (scored.note) next.note = scored.note
  if (next.score !== source.score || next.note !== source.note) {
    changes.push({ id: source.id, name: source.name, tier: source.tier, before: source.score, after: next.score, note: next.note })
  }
  return next
})

const report = {
  at: new Date().toISOString(),
  dbFile,
  write,
  sources: sources.length,
  changed: changes.length,
  examples: changes.slice(0, 50),
}
const reportFile = join(backupDir, `source-rescore-report-${stamp}.json`)
writeFileSync(reportFile, JSON.stringify(report, null, 2))

if (write) {
  const backupFile = join(backupDir, `source-rescore-before-${stamp}.sqlite`)
  copyFileSync(dbFile, backupFile)
  writeState({ ...state, sources })
  writeFileSync(dataJson, JSON.stringify({
    stories: state.stories,
    sources,
    meta: { ...(state.meta ?? {}), sourcesRescoredAt: Date.now() },
    savedAt: new Date().toISOString(),
  }))
  console.log(`Rescored ${changes.length}/${sources.length} sources.`)
  console.log(`Backup: ${backupFile}`)
} else {
  console.log(`Dry run: ${changes.length}/${sources.length} sources would change.`)
  console.log('Run with --write to update local SQLite and data.json.')
}
console.log(`Report: ${reportFile}`)
