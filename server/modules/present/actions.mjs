// 事件结构化关键词·动作受控词典（单一事实来源，关键词管线）。
//
// 与 server/taxonomy.mjs 同一模式：LLM 只从封闭集选词（规范化动词），集外词经同义表映射，
// 映射不上的丢弃进 freeActions（只观测、不参与去重）。这样「去重判据里的 sharedAction」拿到的
// 永远是规范词，不会被 LLM 措辞不稳（acquire vs acquisition vs buyout）拆散。
//
// 单一事实来源：服务端 util.mjs（normalizeKeywords）与前端（经 util.mjs 共享）都走这里的
// normalizeAction，不再各写一份同义词表。

// 规范动词（唯一标识 = 英文不定式小写）。约 60 个，覆盖财经/突发新闻高频动作。
export const ACTION_VOCAB = [
  'acquire', 'merge', 'invest', 'finance', 'fundraise', 'ipo', 'delist', 'bankrupt', 'default',
  'expand', 'cut', 'halt', 'launch', 'release', 'announce', 'approve', 'reject', 'ban', 'sanction',
  'regulate', 'investigate', 'sue', 'settle', 'fine', 'recall', 'warn', 'sign', 'ratify', 'withdraw',
  'suspend', 'resume', 'terminate', 'layoff', 'hire', 'restructure', 'divest', 'exit',
  'produce', 'export', 'import', 'restrict', 'impose', 'lift',
  'rise', 'fall', 'surge', 'plunge', 'beat', 'miss', 'forecast', 'upgrade', 'downgrade',
  'elect', 'appoint', 'resign', 'strike', 'protest', 'attack', 'negotiate', 'agree', 'dispute',
  'die', 'injure', 'rescue', 'report',
]

const ACTION_SET = new Set(ACTION_VOCAB)

// 同义词 → 规范动词。键一律小写、多词用连字符（normalizeAction 会先把空格归一为连字符）。
// 只放「新闻措辞的常见变体」，不放反向/不同语义词（如 'sell' 不进 'divest'——卖资产才是 divest）。
export const ACTION_SYNONYMS = {
  acquires: 'acquire', acquired: 'acquire', acquisition: 'acquire', buy: 'acquire', buys: 'acquire',
  buyout: 'acquire', takeover: 'acquire', 'take-over': 'acquire', purchase: 'acquire', purchases: 'acquire', purchased: 'acquire',
  merger: 'merge', merges: 'merge', merged: 'merge',
  investment: 'invest', invests: 'invest', invested: 'invest', backing: 'invest',
  financing: 'finance', funding: 'finance', funded: 'finance', loan: 'finance', lends: 'finance',
  raise: 'fundraise', raises: 'fundraise', raised: 'fundraise', fundraising: 'fundraise',
  listing: 'ipo', listed: 'ipo', lists: 'ipo', 'go-public': 'ipo', 'goes-public': 'ipo', float: 'ipo',
  delisting: 'delist',
  bankruptcy: 'bankrupt', insolvent: 'bankrupt', insolvency: 'bankrupt', 'chapter-11': 'bankrupt',
  defaults: 'default', defaulted: 'default',
  expansion: 'expand', expands: 'expand', expanded: 'expand', 'increase-capacity': 'expand',
  cuts: 'cut', reduce: 'cut', reduces: 'cut', reduced: 'cut', reduction: 'cut', curtail: 'cut', curtailed: 'cut',
  halts: 'halt', halted: 'halt', stop: 'halt', stops: 'halt', stopped: 'halt', shutdown: 'halt', 'shut-down': 'halt',
  launches: 'launch', launched: 'launch', introduce: 'launch', introduced: 'launch', 'roll-out': 'launch', 'rolls-out': 'launch',
  releases: 'release', released: 'release',
  announces: 'announce', announced: 'announce', announce: 'announce', declare: 'announce', declares: 'announce', declared: 'announce',
  says: 'announce', said: 'announce', confirms: 'announce', confirm: 'announce', confirmed: 'announce',
  approves: 'approve', approved: 'approve', approval: 'approve', clears: 'approve', clearance: 'approve',
  greenlight: 'approve', greenlit: 'approve', 'green-light': 'approve',
  rejects: 'reject', rejected: 'reject', rejection: 'reject', denies: 'reject', deny: 'reject', denied: 'reject',
  blocks: 'reject', block: 'reject', blocked: 'reject', veto: 'reject', vetoes: 'reject',
  bans: 'ban', banned: 'ban', prohibit: 'ban', prohibits: 'ban', prohibited: 'ban', prohibition: 'ban',
  sanctions: 'sanction', sanctioned: 'sanction',
  regulation: 'regulate', regulates: 'regulate', regulator: 'regulate',
  probe: 'investigate', investigation: 'investigate', investigates: 'investigate', investigated: 'investigate',
  audit: 'investigate', audits: 'investigate', raids: 'investigate', raid: 'investigate',
  sues: 'sue', sued: 'sue', lawsuit: 'sue', litigates: 'sue', litigation: 'sue',
  settles: 'settle', settled: 'settle', settlement: 'settle',
  fines: 'fine', fined: 'fine', penalty: 'fine', penalized: 'fine',
  recalls: 'recall', recalled: 'recall',
  warns: 'warn', warned: 'warn', warning: 'warn', alerts: 'warn', alert: 'warn',
  signs: 'sign', signed: 'sign', inks: 'sign', inked: 'sign',
  ratifies: 'ratify', ratified: 'ratify', ratification: 'ratify',
  withdraws: 'withdraw', withdrew: 'withdraw', withdrawal: 'withdraw', 'pulls-out': 'withdraw', 'pull-out': 'withdraw',
  suspends: 'suspend', suspended: 'suspend', suspension: 'suspend', pauses: 'suspend', pause: 'suspend', paused: 'suspend',
  resumes: 'resume', resumed: 'resume', restarts: 'resume', restart: 'resume', restarted: 'resume',
  terminates: 'terminate', terminated: 'terminate', ends: 'terminate', end: 'terminate', ended: 'terminate',
  cancels: 'terminate', cancel: 'terminate', canceled: 'terminate', cancelled: 'terminate',
  scraps: 'terminate', scrap: 'terminate', scrapped: 'terminate',
  layoffs: 'layoff', 'lay-off': 'layoff', 'lays-off': 'layoff', 'let-go': 'layoff',
  hires: 'hire', hired: 'hire', hiring: 'hire',
  restructures: 'restructure', restructured: 'restructure', reorganization: 'restructure', reorganize: 'restructure',
  divests: 'divest', divested: 'divest', divestiture: 'divest', 'spins-off': 'divest', 'spin-off': 'divest',
  exits: 'exit', exited: 'exit',
  produces: 'produce', produced: 'produce', output: 'produce',
  exports: 'export', exported: 'export', ships: 'export',
  imports: 'import', imported: 'import',
  restricts: 'restrict', restricted: 'restrict', restriction: 'restrict', curbs: 'restrict', curb: 'restrict', curbed: 'restrict',
  imposes: 'impose', imposed: 'impose',
  lifts: 'lift', lifted: 'lift', removes: 'lift', remove: 'lift', removed: 'lift', eases: 'lift', ease: 'lift', eased: 'lift',
  rises: 'rise', rose: 'rise', climbs: 'rise', climb: 'rise', gains: 'rise', gain: 'rise', jumps: 'rise', jump: 'rise',
  falls: 'fall', fell: 'fall', drops: 'fall', drop: 'fall', dropped: 'fall',
  declines: 'fall', decline: 'fall', declined: 'fall', slides: 'fall', slide: 'fall', slumps: 'fall', slump: 'fall',
  surges: 'surge', surged: 'surge', soars: 'surge', soar: 'surge', rockets: 'surge', rocket: 'surge',
  plunges: 'plunge', plunged: 'plunge', crashes: 'plunge', crash: 'plunge', tumbles: 'plunge', tumble: 'plunge',
  beats: 'beat', tops: 'beat', exceeds: 'beat', exceed: 'beat', 'beat-expectations': 'beat',
  misses: 'miss', missed: 'miss', 'misses-expectations': 'miss',
  forecasts: 'forecast', guidance: 'forecast', projects: 'forecast', project: 'forecast',
  upgrades: 'upgrade', upgraded: 'upgrade',
  downgrades: 'downgrade', downgraded: 'downgrade',
  elects: 'elect', elected: 'elect', election: 'elect', 'wins-election': 'elect',
  appoints: 'appoint', appointed: 'appoint', appointment: 'appoint', names: 'appoint', named: 'appoint',
  resigns: 'resign', resigned: 'resign', resignation: 'resign', 'steps-down': 'resign', 'step-down': 'resign',
  strikes: 'strike', walkout: 'strike', 'walk-out': 'strike', 'work-stoppage': 'strike',
  protests: 'protest', protested: 'protest', demonstration: 'protest', demonstrates: 'protest', demonstrated: 'protest',
  attacks: 'attack', attacked: 'attack', 'strikes-at': 'attack', 'strike-at': 'attack',
  negotiates: 'negotiate', negotiation: 'negotiate', talks: 'negotiate', 'talks-with': 'negotiate',
  agrees: 'agree', agreed: 'agree', agreement: 'agree', deal: 'agree', 'reaches-deal': 'agree', 'reach-deal': 'agree',
  disputes: 'dispute', disputed: 'dispute', disagreement: 'dispute',
  dies: 'die', died: 'die', death: 'die', killed: 'die', 'dead': 'die',
  injures: 'injure', injured: 'injure', injuries: 'injure', casualties: 'injure', wounded: 'injure',
  rescues: 'rescue', rescued: 'rescue',
  reports: 'report', reported: 'report', results: 'report', earnings: 'report', files: 'report', filing: 'report',
}

/**
 * 归一动作词：规范动词直接返回；集外词走同义表映射；映射不上返回 null（由调用方丢进 freeActions）。
 */
export function normalizeAction(word) {
  if (typeof word !== 'string') return null
  const w = word.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-')
  if (!w || w.length > 40) return null
  if (ACTION_SET.has(w)) return w
  return ACTION_SYNONYMS[w] ?? null
}

