// Fictional places and programmes. Generate each event once and project that same
// history into the read models consumed by the app, with a clock fixed at launch.
const topics = [
  // slug, title, category, tag, organisation, measured output, unit, initial target
  ['harbor', '星湾港夜航试点', 'macro', 'shipping', '星湾港务署', '夜间通航', '艘次', 84],
  ['copper', '青屿再生铜回收', 'commodity', 'markets.resources', '青屿循环材料中心', '铜料回收', '吨', 520],
  ['wind', '雾岬海上风电并网', 'topic', 'energy', '雾岬电网调度所', '新增并网容量', '兆瓦', 65],
  ['rail', '河灯走廊货运班列', 'macro', 'trade', '河灯联运局', '跨区班列开行', '列', 42],
  ['grain', '松汀小麦储备轮换', 'commodity', 'agriculture.commodities', '松汀粮储中心', '小麦入库', '吨', 920],
  ['freight', '星湾航运景气指数', 'index', 'shipping', '星湾航运观察站', '运单样本采集', '份', 630],
  ['water', '晴汀水网节水改造', 'macro', 'politics', '晴汀水务署', '节水设施验收', '处', 76],
  ['border', '北弦跨境联合巡护', 'topic', 'diplomacy', '北弦协作处', '联合巡护', '次', 35],
  ['storage', '云谷社区储能计划', 'topic', 'energy', '云谷能源中心', '储能站接入', '座', 28],
  ['nickel', '锦礁镍矿修复工程', 'commodity', 'markets.resources', '锦礁环境署', '矿区复绿', '公顷', 51],
  ['jobs', '澄川用工需求指数', 'index', 'finance.macro', '澄川统计所', '企业问卷回收', '份', 365],
  ['repair', '栖沙旧城公共空间更新', 'macro', 'politics', '栖沙建设署', '公共空间改建', '处', 32],
]
const labels = { macro: '宏观', commodity: '商品', index: '指数', topic: '综合' }
const day = 86_400_000
const iso = ms => new Date(ms).toISOString()
const newest = (a, b) => b.date.localeCompare(a.date)
const brief = ({ id, title, date, major }) => ({ id, title, date, major })
const counts = () => ({ hit: 0, miss: 0, partial: 0, unverifiable: 0, pending: 0 })

export function demoData(origin, now) {
  const generatedAt = iso(now)
  const ago = n => iso(now - n * day)
  const bulletin = { id: 'demo-report', name: '群岛通讯社（虚构）', tier: 'wire', score: 88 }
  // Calendar announcements are independent of forecast outcomes.
  const calendar = days => ({
    days, asof: generatedAt,
    events: [
      [2, 'cpi', '澄川居民消费价格指数发布'],
      [5, 'earnings', '青屿循环材料中心季度报告'],
      [12, 'expiry', '松汀小麦合约交割日'],
    ].filter(([offset]) => offset < days).map(([offset, type, title]) => ({
      date: ago(-offset).slice(0, 10), type, title, source: bulletin.name,
    })),
  })
  const articles = new Map()
  const byEvent = new Map()
  const sources = [bulletin]
  const stories = topics.map(([slug, title, category, tag, agency, metric, unit, base], position) => {
    const id = 'demo-' + slug
    const start = now - (position + 1) * 17 * 60_000
    const source = { id: id + '-office', name: agency + '（虚构）', tier: 'official', score: 92 }
    sources.push(source)
    const tags = [tag]
    const events = []
    // Six consecutive reports, each traced from plan to preliminary count to audit.
    const target = round => base + 4 * round
    const final = round => target(round) + ((position + round) % 2 ? 3 : -2)
    for (let round = 1; round <= 6; round++) {
      const goal = target(round)
      const total = final(round)
      const corrected = position === 0 && round === 6
      const interim = corrected ? total + 10 : total
      const label = `第${round}期${metric}`
      const updates = [
        [`${label}目标定为 ${goal} ${unit}`, `${agency}公布本期安排，目标为 ${goal} ${unit}。各站点将在期末按统一口径提交清单。`],
        [`${label}首批完成 ${Math.floor(goal * 0.36)} ${unit}`, `首批记录已通过形式审查。${agency}将交叉核对各站点的原始编号，防止跨区重复登记。`],
        [`${label}过半，已有 ${Math.floor(goal * 0.68)} ${unit}登记`, `${agency}收到进一步回报，尚有两处站点未提交明细。当前进度按已交清单计算。`],
        [`${label}初报 ${interim} ${unit}`, `${agency}初步汇总为 ${interim} ${unit}。本期清单尚待逐条去重，以复核通报为准。`],
        [`${label}复核结果为 ${total} ${unit}`, `${agency}确认本期共完成 ${total} ${unit}，${total >= goal ? '超过目标' : '距目标尚差'} ${Math.abs(total - goal)} ${unit}。${corrected ? '初报中重复登记的 10 艘次已剔除。' : '复核清单已归档。'}`],
      ]
      updates.forEach(([headline, summary], phase) => {
        const eventId = `${id}-${(round - 1) * 5 + phase + 1}`
        const date = iso(start - ((6 - round) * 35 + 4 - phase) * day)
        const path = '/article/' + eventId
        const links = [{ ...source, url: origin + path }]
        // A wire report can corroborate a count even when its article link is missing.
        if (phase === 3) links.push(bulletin)
        const event = {
          id: eventId, date, title: title + ' · ' + headline, summary, major: phase === 3 || (phase === 4 && position !== 0),
          enriched: true, tags, sourceIds: links.map(s => s.id), sources: links,
          sourceQuote: summary.split('。')[0] + '。',
          ...(corrected && phase === 3 ? { hasCorrection: true, correction: `港务署复核后剔除 10 艘次重复登记，确认 ${total} 艘次。` } : {}),
        }
        articles.set(path, { event, source })
        events.unshift(event)
        byEvent.set(eventId, { event, members: [id] })
      })
    }

    function forecastFor(round, evidence, date, created) {
      const threshold = target(round)
      return {
        date, created, title: `${title}第${round}期预计完成至少 ${threshold} ${unit}`,
        rationale: `上期${metric}完成 ${final(round - 1)} ${unit}。若各站点维持进度并补足新增任务，预计能达到 ${threshold} ${unit}。`,
        resolutionSource: `以${agency}发布的第${round}期复核通报为准。`,
        falsification: `若复核总数低于 ${threshold} ${unit}，则预测未中。`,
        confidence: 'medium', dateSensitivity: 'date_sensitive', datePrecision: 'day',
        predType: 'result', evidenceEventIds: evidence.map(e => e.id), valueTotal: 4,
      }
    }
    const pending = forecastFor(7, [events[0], events[2]], ago(-2 - position).slice(0, 10), ago(0).slice(0, 10))
    const graded = [5, 4].map(round => {
      const i = (6 - round) * 5
      const outcome = events[i]
      const hit = final(round) >= target(round)
      return {
        ...forecastFor(round, [events[i + 5], events[i + 4]], outcome.date.slice(0, 10), events[i + 4].date.slice(0, 10)),
        verdict: {
          status: hit ? 'hit' : 'miss',
          gradedAt: outcome.date, gradedBy: 'human', evidenceEventIds: [outcome.id],
          note: `${agency}第${round}期复核总数为 ${final(round)} ${unit}，${hit ? '达到' : '未达到'} ${target(round)} ${unit} 的门槛。`,
        },
      }
    })
    const event = counts()
    event.pending = 1
    for (const row of graded) event[row.verdict.status]++
    return {
      id, title, category, tags, events, kind: 'topic', tickers: [], urgency: position === 0 ? 4 : 3,
      status: 'active', dek: `追踪${agency}公布的${metric}计划、初报和复核结果。`,
      lastRefreshed: now, nextRefreshIn: 0, startedAt: events.at(-1).date,
      forecast: { at: generatedAt, events: [pending], graded }, evidenceEventIds: pending.evidenceEventIds,
      record: {
        event, eventBySensitivity: { date_sensitive: event, date_insensitive: counts() },
        eventByPrecision: { day: event, week: counts(), month: counts() },
      },
    }
  })

  const byId = new Map(stories.map(s => [s.id, s]))
  // The port and its shipping index cite one another's preliminary reports.
  for (const [eventId, storyId] of [['demo-harbor-29', 'demo-freight'], ['demo-freight-29', 'demo-harbor']]) {
    const { event, members } = byEvent.get(eventId)
    members.push(storyId)
    byId.get(storyId).events.push(event)
  }
  const ledgerTotals = counts()
  for (const s of stories) {
    s.events.sort(newest)
    s.eventRevision = 'demo-' + now
    s.eventTotal = s.events.length
    s.firstEventDate = s.events.at(-1).date
    s.lastEventDate = s.events[0].date
    s.sourceTotal = new Set(s.events.flatMap(e => e.sourceIds)).size
    for (const key of Object.keys(ledgerTotals)) ledgerTotals[key] += s.record.event[key]
  }
  const feed = [...byEvent.values()].map(({ event, members }) => {
    const anchors = members.map(storyId => {
      const { title, kind, urgency, category } = byId.get(storyId)
      return { storyId, title, kind, urgency, category, url: '/story/' + storyId }
    })
    return { event, anchors, breaking: anchors.some(a => a.urgency >= 4) }
  }).sort((a, b) => newest(a.event, b.event))

  function detail(eventId) {
    const row = byEvent.get(eventId)
    if (!row) return null
    const { event, members } = row
    const primary = byId.get(members[0])
    const i = primary.events.indexOf(event)
    return {
      event, sources: event.sources,
      stories: members.map((id, offset) => {
        const { title, kind, urgency, forecast, eventTotal, lastEventDate } = byId.get(id)
        return { id, title, kind, urgency, forecast, eventTotal, latestEventDate: lastEventDate, isPrimary: offset === 0 }
      }),
      context: {
        storyId: primary.id, storyTitle: primary.title,
        before: primary.events.slice(i + 1, i + 4).map(brief),
        after: primary.events.slice(Math.max(0, i - 3), i).reverse().map(brief),
      },
    }
  }

  const month = new Date(now)
  const weekFrom = ago((month.getUTCDay() + 6) % 7).slice(0, 10)
  const months = Array.from({ length: 27 }, (_, i) => iso(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 26 + i, 1)).slice(0, 7))
  const overview = stories.map(({ id, title, category, events, record, tickers }) => {
    const major = events.find(e => e.major)
    const { hit, miss, pending, partial, unverifiable } = record.event
    return {
      id, title, category, tickers, categoryLabel: labels[category],
      judgment: major.correction ?? major.sourceQuote, judgmentFrom: 'latest_major_summary', judgmentEventId: major.id, judgmentDate: major.date,
      latestEvent: brief(events[0]), latestMajor: brief(major), latestEventDate: events[0].date,
      density: months.map(m => events.filter(e => e.date.startsWith(m)).length),
      weekCount: events.filter(e => e.date >= weekFrom).length,
      recentCount90: events.filter(e => e.date >= ago(90)).length,
      briefs: events.slice(0, 5).map(brief),
      ledger: { n: hit + miss, hits: hit, misses: miss, pending, partial, unverifiable, rate: hit / (hit + miss), event: record.event, price: counts() },
    }
  })
  const window = {
    densityFrom: months[0], densityTo: months.at(-1), densityMonths: months.length, densityAsOf: generatedAt,
    activeDays: 90, activeSince: ago(90), weekFrom, weekTo: generatedAt, timezone: 'UTC',
  }
  const byCategory = Object.fromEntries(Object.keys(labels).map(c => [c, stories.filter(s => s.category === c).length]))
  return { generatedAt, sources, stories, byId, calendar, ledgerTotals, articles, detail, feed, overview, byCategory, window }
}
