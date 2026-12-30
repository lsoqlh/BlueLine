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

const TAXONOMY = [
  'security', 'diplomacy', 'humanitarian', 'middle-east', 'europe',
  'politics', 'politics.election', 'politics.policy', 'politics.law',
  'finance', 'finance.banking', 'finance.crypto',
  'markets', 'markets.resources', 'energy', 'fuels',
  'trade', 'shipping', 'aviation',
  'manufacturing', 'manufacturing.supply-chain', 'manufacturing.autos',
  'tech', 'tech.ai', 'tech.chips', 'tech.quantum', 'tech.robotics', 'tech.space', 'tech.cyber',
  'science', 'science.ai', 'science.physics', 'science.bio', 'science.climate',
  'medical', 'medical.device', 'medical.device.diabetes', 'medical.device.cgm', 'medical.device.insulin-pump', 'medical.pharma', 'medical.regulation',
  'sports', 'sports.football', 'sports.basketball', 'sports.tennis', 'sports.motorsport', 'sports.esports',
  'society', 'society.livelihood', 'society.labor', 'society.crime', 'society.transport',
  'realestate', 'realestate.housing', 'realestate.infrastructure', 'realestate.city',
  'consumer', 'consumer.retail', 'consumer.food', 'consumer.luxury',
  'agriculture', 'agriculture.food', 'agriculture.commodities',
  'education', 'education.policy', 'education.research',
  'climate',
  'travel', 'travel.tourism', 'travel.hospitality',
  'lifestyle', 'lifestyle.wealth',
  'culture', 'culture.animation', 'culture.film', 'culture.games', 'culture.games.live', 'culture.variety', 'culture.music',
]
const allowed = new Set(TAXONOMY)
const tagOrder = new Map(TAXONOMY.map((t, i) => [t, i]))
const aliases = new Map([
  ['tech.regulation', 'tech'],
  ['climate.disaster', 'humanitarian'],
  ['energy.policy', 'politics.policy'],
  ['health', 'medical'],
  ['medical.devices', 'medical.device'],
  ['pharma', 'medical.pharma'],
  ['crypto', 'finance.crypto'],
  ['banking', 'finance.banking'],
  ['autos', 'manufacturing.autos'],
  ['supply-chain', 'manufacturing.supply-chain'],
  ['resources', 'markets.resources'],
  ['food', 'agriculture.food'],
  ['research', 'education.research'],
])

const RULES = [
  ['middle-east', ['iran', 'israel', 'gaza', 'hormuz', 'oman', 'kuwait', 'tehran', '伊朗', '以色列', '加沙', '霍尔木兹', '阿曼', '科威特', '德黑兰']],
  ['europe', ['ukraine', 'russia', 'eu ', 'europe', 'nato', '乌克兰', '俄罗斯', '欧洲', '北约']],
  ['security', ['attack', 'war', 'missile', 'military', 'conflict', 'sanction', 'drone', 'base', 'navy', 'threat', '袭击', '战争', '导弹', '军事', '冲突', '制裁', '无人机', '基地', '威胁', '封锁']],
  ['diplomacy', ['talk', 'summit', 'treaty', 'foreign ministry', 'negotiation', '外交', '谈判', '峰会', '条约', '外长', '会见', '声明']],
  ['humanitarian', ['earthquake', 'landslide', 'volcano', 'flood', 'wildfire', 'casualty', 'refugee', 'disaster', 'aid', '山体', '崩塌', '火山', '地震', '洪水', '灾害', '疏散', '救援', '伤亡', '难民']],
  ['politics.election', ['election', 'vote', 'candidate', 'poll', '选举', '投票', '候选人', '民调']],
  ['politics.law', ['court', 'lawsuit', 'ruling', 'legal', 'antitrust', 'trial', '法院', '判决', '诉讼', '司法', '反垄断', '案件']],
  ['politics.policy', ['policy', 'bill', 'budget', 'regulation', 'ministry', 'government', '法案', '政策', '监管', '政府', '国务院', '官方语言']],
  ['finance.banking', ['bank', 'central bank', 'fdic', 'liquidity', '银行', '央行', '流动性', '资本充足']],
  ['finance.crypto', ['crypto', 'bitcoin', 'ethereum', 'blockchain', '加密', '比特币', '以太坊', '区块链']],
  ['finance', ['finance', 'bond', 'rate cut', '金融', '债券', '降息']],
  ['markets.resources', ['asx', 'mining', 'iron ore', 'lithium', 'copper', 'uranium', 'gold', 'rare earth', 'bhp', 'rio tinto', '矿业', '铁矿', '锂矿', '铜矿', '铀矿', '黄金', '稀土', '必和必拓', '力拓']],
  ['markets', ['market', 'stock', 'shares', 'earnings', 'guidance', 'price', '指数', '股价', '股票', '市场', '财报', '指引', '涨停', '市值']],
  ['energy', ['energy', 'power', 'electricity', 'lng', '能源', '电力', '天然气', 'lng']],
  ['fuels', ['oil', 'gasoline', 'diesel', 'fuel', 'brent', '油价', '原油', '汽油', '柴油', '燃油']],
  ['shipping', ['shipping', 'ship', 'vessel', 'freight', 'port', 'container', '航运', '船', '油轮', '货船', '港口', '集装箱', '海峡']],
  ['aviation', ['airline', 'aircraft', 'airport', 'flight', '航空', '飞机', '机场', '航班']],
  ['trade', ['trade', 'tariff', 'export', 'import', 'customs', '贸易', '关税', '出口', '进口', '海关']],
  ['manufacturing.autos', ['ev', 'electric vehicle', 'car', 'tesla', 'byd', 'battery', '汽车', '电动车', '新能源车', '特斯拉', '比亚迪', '电池']],
  ['manufacturing.supply-chain', ['supply chain', 'factory', 'production', 'offtake', '供应链', '工厂', '产能', '量产', '订单']],
  ['manufacturing', ['manufacturing', 'industrial', '制造', '工业']],
  ['tech.ai', ['ai', 'artificial intelligence', 'llm', 'openai', 'anthropic', '大模型', '人工智能', '生成式', '算力']],
  ['tech.chips', ['chip', 'semiconductor', 'wafer', 'foundry', 'gpu', 'hbm', '芯片', '半导体', '晶圆', '光刻', '先进封装']],
  ['tech.quantum', ['quantum', '量子']],
  ['tech.robotics', ['robot', '机器人']],
  ['tech.space', ['space', 'satellite', 'rocket', 'launch', 'nasa', '卫星', '火箭', '发射', '航天', '低轨']],
  ['tech.cyber', ['cyber', 'ransomware', 'cve', 'vulnerability', 'breach', '网络安全', '勒索', '漏洞', '数据泄露']],
  ['tech', ['technology', 'digital', 'software', '科技', '数字化', '软件', '互联网']],
  ['science.ai', ['ai research', 'machine learning', 'deep learning', '机器学习', 'ai 研究']],
  ['science.physics', ['physics', '物理']],
  ['science.bio', ['biology', 'biotech', 'gene', 'crispr', '生命科学', '生物技术', '基因']],
  ['science.climate', ['climate science', 'ipcc', 'noaa', '气候科学']],
  ['science', ['research', 'paper', 'arxiv', 'journal', '科研', '论文', '研究']],
  ['medical.device.cgm', ['cgm', 'continuous glucose', 'glucose monitor', '连续血糖', '血糖监测']],
  ['medical.device.insulin-pump', ['insulin pump', 'omnipod', 'patch pump', '胰岛素泵', '贴敷式', '和淳']],
  ['medical.device.diabetes', ['diabetes device', 'dexcom', 'abbott', 'medtronic diabetes', '糖尿病器械', '糖尿病 医疗器械', '雅培', '美敦力']],
  ['medical.device', ['medical device', '510(k)', 'pma', 'de novo', 'udi', 'maude', '医疗器械', '器械', '召回']],
  ['medical.pharma', ['drug', 'pharma', 'clinical trial', 'glp-1', 'vaccine', '药品', '制药', '临床试验', '创新药', '疫苗']],
  ['medical.regulation', ['fda', 'nmpa', 'ema', 'approval', 'recall', 'warning letter', '获批', '药监', '召回', '监管']],
  ['medical', ['health', 'disease', 'outbreak', 'who', 'hospital', 'medical', '健康', '疾病', '疫情', '世卫', '医院', '医疗']],
  ['sports.football', ['football', 'soccer', 'fifa', '足球']],
  ['sports.basketball', ['basketball', 'nba', '篮球']],
  ['sports.tennis', ['tennis', '网球']],
  ['sports.motorsport', ['formula 1', 'f1', 'motorsport', '赛车']],
  ['sports.esports', ['esports', '电竞']],
  ['sports', ['sports', 'league', 'tournament', '体育', '联赛', '赛事']],
  ['society.livelihood', ['livelihood', 'welfare', 'pension', '民生', '福利', '养老金']],
  ['society.labor', ['labor', 'employment', 'worker', 'union', 'labor strike', 'job cuts', '就业', '劳工', '工会', '罢工', '裁员']],
  ['society.crime', ['crime', 'police', 'murder', 'fraud', '犯罪', '警方', '诈骗']],
  ['society.transport', ['traffic', 'metro', 'rail', 'transport', '交通', '地铁', '铁路']],
  ['society', ['society', 'public', '社区', '社会']],
  ['realestate.housing', ['housing', 'rent', 'mortgage', 'home price', '住房', '租金', '房贷', '房价']],
  ['realestate.infrastructure', ['infrastructure', 'metro', 'road', 'rail', 'airport', '基建', '地铁', '公路', '铁路', '机场']],
  ['realestate.city', ['city planning', 'urban', '城市', '规划']],
  ['realestate', ['property', 'real estate', 'developer', '地产', '房地产', '开发商']],
  ['consumer.retail', ['retail', 'e-commerce', 'shopping', '零售', '电商', '购物']],
  ['consumer.food', ['food safety', 'restaurant', '食品安全', '餐饮', '牛蛙', '抗生素']],
  ['consumer.luxury', ['luxury', '奢侈品']],
  ['consumer', ['consumer', 'spending', 'brand', '消费', '品牌']],
  ['agriculture.food', ['grain', 'food supply', 'farm product', '粮食', '食品', '农产品', '抗生素']],
  ['agriculture.commodities', ['soybean', 'corn', 'wheat', '农产品期货', '大豆', '玉米', '小麦']],
  ['agriculture', ['agriculture', 'farm', '农业', '农民']],
  ['education.policy', ['school policy', 'education bill', 'curriculum', '语言法案', '教育政策', '学校政策', '课程']],
  ['education.research', ['university research', 'lab', '大学研究', '实验室']],
  ['education', ['education', 'school', 'university', '教育', '学校', '大学']],
  ['climate', ['climate', 'emissions', 'carbon', 'extreme weather', '气候', '排放', '碳', '极端天气']],
  ['travel.tourism', ['tourism', 'visa', 'destination', '旅游', '签证', '景区']],
  ['travel.hospitality', ['hotel', 'hospitality', '酒店', '民宿']],
  ['travel', ['travel', 'tourist', '旅行', '出行']],
  ['lifestyle.wealth', ['wealth', 'family office', 'luxury lifestyle', '财富', '家族办公室']],
  ['lifestyle', ['lifestyle', '生活方式']],
  ['culture.animation', ['anime', 'animation', 'manga', '动漫', '动画', '漫画']],
  ['culture.film', ['film', 'movie', 'box office', '影视', '电影', '票房']],
  ['culture.games.live', ['game livestream', 'twitch', 'youtube gaming', 'douyu', 'huya', '游戏直播', '主播', '斗鱼', '虎牙']],
  ['culture.games', ['game', 'gaming', 'steam', '游戏']],
  ['culture.variety', ['variety show', '综艺']],
  ['culture.music', ['music', 'concert', '音乐', '演唱会']],
  ['culture', ['culture', 'entertainment', '文化', '娱乐']],
]

function sqliteJson(sql) {
  const out = execFileSync('sqlite3', ['-json', dbFile, sql], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 }).trim()
  return out ? JSON.parse(out) : []
}

function sqlQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

function normalizeText(parts) {
  return parts.filter(Boolean).join(' ').toLowerCase()
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function termMatches(text, term) {
  const needle = term.toLowerCase()
  if (!needle) return false
  if (/^[a-z0-9.+#-]+$/i.test(needle) && needle.length <= 4) {
    return new RegExp(`(^|[^a-z0-9])${escapeRegExp(needle)}([^a-z0-9]|$)`, 'i').test(text)
  }
  return text.includes(needle)
}

function cleanExisting(tags) {
  const out = []
  for (const raw of tags ?? []) {
    const mapped = aliases.get(raw) ?? raw
    if (allowed.has(mapped) && !out.includes(mapped)) out.push(mapped)
  }
  return out
}

function scoreTags({ existing = [], textParts = [], boost = [] }) {
  const text = normalizeText(textParts)
  const scores = new Map()
  const add = (tag, points) => {
    if (!allowed.has(tag)) return
    scores.set(tag, (scores.get(tag) ?? 0) + points)
  }
  for (const tag of cleanExisting(existing)) add(tag, 1.5)
  for (const tag of boost) add(tag, 2)
  for (const [tag, terms] of RULES) {
    for (const term of terms) {
      if (termMatches(text, term)) add(tag, 3)
    }
  }
  return scores
}

function tagSpecificity(tag) {
  return tag.split('.').length * 10 + (tag.includes('-') ? 1 : 0)
}

function pickTags(scores, fallback = [], limit = 5) {
  const ranked = [...scores.entries()]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || tagSpecificity(b[0]) - tagSpecificity(a[0]) || (tagOrder.get(a[0]) ?? 999) - (tagOrder.get(b[0]) ?? 999))
    .map(([tag]) => tag)
  const out = []
  const fallbackTags = cleanExisting(fallback)
  for (const tag of ranked.length ? ranked : fallbackTags.length ? fallbackTags : ['society']) {
    if (!out.includes(tag)) out.push(tag)
    if (out.length >= limit) break
  }
  return out
}

function retagEvent(event, story) {
  const scores = scoreTags({
    existing: event.tags,
    textParts: [
      story.title,
      story.dek,
      story.query,
      story.queryEn,
      story.location?.place,
      event.title,
      event.summary,
      event.location?.place,
    ],
  })
  return pickTags(scores, event.tags, 4)
}

function retagStory(story, newEvents) {
  const scores = scoreTags({
    existing: story.tags,
    textParts: [
      story.title,
      story.dek,
      story.query,
      story.queryEn,
      story.location?.place,
      ...newEvents.flatMap((e) => [e.title, e.summary, e.location?.place]),
    ],
    boost: newEvents.flatMap((e) => e.tags ?? []),
  })
  return pickTags(scores, story.tags, 6)
}

function countTags(stories) {
  const counts = new Map()
  const invalid = new Map()
  for (const story of stories) {
    for (const tag of story.tags ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
      if (!allowed.has(tag)) invalid.set(tag, (invalid.get(tag) ?? 0) + 1)
    }
    for (const event of story.events ?? []) {
      for (const tag of event.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1)
        if (!allowed.has(tag)) invalid.set(tag, (invalid.get(tag) ?? 0) + 1)
      }
    }
  }
  return {
    counts: Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1])),
    invalid: Object.fromEntries([...invalid.entries()].sort((a, b) => b[1] - a[1])),
  }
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
    `INSERT INTO meta (key, value) VALUES ('app', ${sqlQuote(JSON.stringify({ ...(state.meta ?? {}), retaggedAt: Date.now(), retaggedBy: 'scripts/retag_state.mjs' }))});`,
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
const before = countTags(state.stories)
let storyChanged = 0
let eventChanged = 0
const examples = []

const nextStories = state.stories.map((story) => {
  const events = (story.events ?? []).map((event) => {
    const tags = retagEvent(event, story)
    if (JSON.stringify(tags) !== JSON.stringify(event.tags ?? [])) {
      eventChanged++
      if (examples.length < 20) examples.push({ type: 'event', title: event.title, before: event.tags ?? [], after: tags })
    }
    return { ...event, tags }
  })
  const tags = retagStory(story, events)
  if (JSON.stringify(tags) !== JSON.stringify(story.tags ?? [])) {
    storyChanged++
    if (examples.length < 20) examples.push({ type: 'story', title: story.title, before: story.tags ?? [], after: tags })
  }
  return { ...story, tags, events }
})

const after = countTags(nextStories)
const report = {
  at: new Date().toISOString(),
  dbFile,
  write,
  stories: nextStories.length,
  storyChanged,
  eventChanged,
  invalidBefore: before.invalid,
  invalidAfter: after.invalid,
  topBefore: Object.fromEntries(Object.entries(before.counts).slice(0, 30)),
  topAfter: Object.fromEntries(Object.entries(after.counts).slice(0, 30)),
  examples,
}

const reportFile = join(backupDir, `retag-report-${stamp}.json`)
writeFileSync(reportFile, JSON.stringify(report, null, 2))

if (write) {
  const backupFile = join(backupDir, `retag-before-${stamp}.sqlite`)
  copyFileSync(dbFile, backupFile)
  writeState({ ...state, stories: nextStories })
  writeFileSync(dataJson, JSON.stringify({ stories: nextStories, sources: state.sources, meta: { ...(state.meta ?? {}), retaggedAt: Date.now() }, savedAt: new Date().toISOString() }))
  console.log(`Retagged ${storyChanged} stories and ${eventChanged} events.`)
  console.log(`Backup: ${backupFile}`)
} else {
  console.log(`Dry run: ${storyChanged} stories and ${eventChanged} events would change.`)
  console.log('Run with --write to update local SQLite and data.json.')
}
console.log(`Report: ${reportFile}`)
console.log(`Invalid tags before: ${Object.keys(before.invalid).length}; after: ${Object.keys(after.invalid).length}`)
