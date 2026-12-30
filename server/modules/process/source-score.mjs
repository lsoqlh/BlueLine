// Shared by ingestion, duplicate selection and the browser source registry.
export const TIER_DEFAULT_SCORE_SERVER = {
  official: 92, wire: 88, mainstream: 78, state_media: 50, osint: 70, rumor: 20,
}

export const SOURCE_SCORE_RULES_SERVER = [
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

export function sourceFingerprintServer(name, url) {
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

export function scoreSourceServer(name, tier, url) {
  const base = TIER_DEFAULT_SCORE_SERVER[tier] ?? 50
  const text = sourceFingerprintServer(name, url)
  const matched = SOURCE_SCORE_RULES_SERVER.find((rule) => rule.patterns.some((pattern) => pattern.test(text)))
  if (!matched) return { score: base }
  if (tier === 'rumor') return { score: Math.min(base, matched.score), note: matched.note }
  if (tier === 'official' && matched.score < 80) return { score: base, note: matched.note }
  return { score: matched.score, note: matched.note }
}
