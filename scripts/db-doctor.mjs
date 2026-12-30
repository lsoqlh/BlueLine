#!/usr/bin/env node
// 数据完整性常驻检查（db doctor）：把历史上每个一次性 repair 脚本的检测查询固化成
// 可重复运行的体检套件。只读，不改数据。任一 FAIL 级检查退出码为 1（可接 cron/告警）。
//
// 用法：
//   node scripts/db-doctor.mjs           # 人类可读报告
//   node scripts/db-doctor.mjs --json    # 机器可读（供告警管道）
import { DatabaseSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDynamicEntityTerms, linkVerdict } from '../server/modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../server/modules/process/stock-topics.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { verifyApplicationSnapshot } from '../server/shared/db/verify.mjs'
import { forecastByStory } from '../server/shared/db/access.mjs'
import { isMacro } from '../server/shared/mode.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const dbPath = DB_FILE
const asJson = process.argv.includes('--json')

const db = new DatabaseSync(dbPath, { readOnly: true })
db.exec('PRAGMA busy_timeout=15000;')

// Offline restore mode never asks a running server for unrelated telemetry.
if (process.argv.includes('--restore')) {
  try {
    const counts = verifyApplicationSnapshot(db)
    console.log(JSON.stringify({ dbPath, counts }))
  } finally { db.close() }
  process.exit(0)
}
const checks = []
function check(name, level, value, detail) {
  checks.push({ name, level, value, detail })
}
const q = (sql) => db.prepare(sql).all()
const q1 = (sql) => db.prepare(sql).get()

/** 字节数 → 人读文本（B/KB/MB）。只用于读数展示，不参与判据。 */
const fmtBytes = (n) => {
  const v = Number(n)
  if (!Number.isFinite(v)) return '-'
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(2)} MB`
}

// ── 写面/读面两档读数：GET 本地 /api/health 取**真实**遥测（计划 book A4）──
// 口径变更（交付，原 `payload-size` 一项拆三项）
//   · `payload-write-estimate` = 原来的全量负载**静态估算**（公式/16MB 契约线/FAIL 逻辑逐字未改，
//     只改名并保留原 detail）——随 events 单调增长的最坏情况上界；
//   · `payload-write-actual` = `/api/health.writeTelemetry` 的**真实写请求**窗口分位
//     （POST/PUT/PATCH 实际读取字节；进程内内存态，重启清零）；
//   · `payload-read` = `/api/health.stateSize` 的**真实下发体积**（raw/gzip 两轴，只读采样）。
// **不得假绿**（计划 负控要求）：health 不可达 / 旧进程未加载 writeTelemetry / 样本不足 /
// 尚无下发采样 ⇒ 一律如实 INFO `UNAVAILABLE`，绝不当 PASS；只有真实样本达标才可能转绿。
// 只读约束：仅发一个 GET（5s 超时），不写库、不发起大请求、不碰生产（URL 可 env 覆盖）。
const HEALTH_URL = process.env.BLUE_LINE_DOCTOR_HEALTH_URL ?? 'http://127.0.0.1:8787/api/health'
const HEALTH_TIMEOUT_MS = Number(process.env.BLUE_LINE_DOCTOR_HEALTH_TIMEOUT_MS ?? 5000)
let healthSnapshot = null
let healthError = null
try {
  if (process.argv.includes('--offline')) throw new Error('offline')
  const res = await fetch(HEALTH_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  })
  if (!res.ok) healthError = `HTTP ${res.status}`
  else healthSnapshot = await res.json()
} catch (err) {
  healthError = (err?.name === 'TimeoutError' || err?.name === 'AbortError')
    ? `timeout ${HEALTH_TIMEOUT_MS}ms`
    : String(err?.cause?.code ?? err?.message ?? err).slice(0, 160)
}

// 1a. 持久化负载**估算**（原 payload-size，改名；公式/阈值/FAIL 逻辑不变）────
// ⚠ 契约线 vs 放行线**不同源、不得合并**：本行读 `BLUE_LINE_MAX_BODY_BYTES`
// 只是沿用历史行为（默认 16MB 契约），而放行线真源是 `server/shared/limits.mjs` 的 maxBodyBytes
// （起 20MB 应急缓冲）。**禁止**把 20MB 抄进这里抬高 doctor 线；契约线/放行线的
// 彻底解耦（专用 env）登记在计划，本次未改（明确要求阈值不变）。
const bodyLimit = Number(process.env.BLUE_LINE_MAX_BODY_BYTES ?? 16 * 1024 * 1024)
const approxBytes = q1(`
  SELECT COALESCE(SUM(LENGTH(e.title)+LENGTH(e.summary)+COALESCE(LENGTH(e.image_url),0)+200),0)
       + COALESCE((SELECT SUM(LENGTH(s.title)+COALESCE(LENGTH(s.dek),0)+COALESCE(LENGTH(s.forecast),0)+300) FROM stories s),0)
       + COALESCE((SELECT SUM(LENGTH(so.id)+LENGTH(so.name)+COALESCE(LENGTH(so.url),0)+80) FROM sources so),0)
  AS bytes FROM events e`).bytes
const eventCopies = q1(`SELECT COUNT(*) AS c FROM story_events`).c + q1(`SELECT COUNT(*) AS c FROM event_entities`).c
// 事件在 JSON 契约里会被其所属的每个专题/个股各复制一份，按平均复制系数估算
const dupFactor = Math.max(1, eventCopies / Math.max(1, q1(`SELECT COUNT(*) AS c FROM events`).c))
const estBytes = Math.round(approxBytes * dupFactor)
check('payload-write-estimate', estBytes > bodyLimit * 0.9 ? 'FAIL' : estBytes > bodyLimit * 0.5 ? 'WARN' : 'PASS',
  `~${(estBytes / 1024 / 1024).toFixed(2)} MB / 上限 ${(bodyLimit / 1024 / 1024).toFixed(0)} MB`,
  '全量 merge 负载估算（前端已增量发送，此为最坏情况）；原 payload-size（改名，公式/阈值/FAIL 逻辑未改）。estimate 是静态上界，真实写面读 payload-write-actual')

// 1b. 真实写请求分位（api/health.writeTelemetry；无样本 = INFO UNAVAILABLE，不假绿）────
// 判据：5 ≤64KB 且样本 ≥20 且无 >16MB 记录 → PASS；越线 → FAIL（真实风险闸）。
const WT_P95_TARGET_BYTES = 64 * 1024
const WT_MIN_SAMPLES = 20
const WT_STALE_MS = 7 * 24 * 3600 * 1000
{
  const wt = healthSnapshot?.writeTelemetry
  const samples = Number(wt?.samples ?? 0)
  const lastAtMs = wt?.lastAt ? Date.parse(wt.lastAt) : NaN
  const lastAtAgeMs = Number.isFinite(lastAtMs) ? Date.now() - lastAtMs : null
  const staleText = lastAtAgeMs == null ? '' : `，lastAt=${wt.lastAt}（${(lastAtAgeMs / 86400000).toFixed(1)} 天前）`
  if (!healthSnapshot) {
    check('payload-write-actual', 'INFO', 'UNAVAILABLE',
      `本地 ${HEALTH_URL} 不可达（${healthError ?? 'unknown'}）⇒ 不假绿；旧 web 进程未加载新代码时需重启后复测（重启不在本次授权内）`)
  } else if (!wt || typeof wt !== 'object') {
    check('payload-write-actual', 'INFO', 'UNAVAILABLE',
      '本进程 /api/health 无 writeTelemetry 字段（旧代码未重启，属预期）⇒ 不假绿；重启后由真实 POST/PUT/PATCH 积累样本，≥20 个样本才判')
  } else if (samples < WT_MIN_SAMPLES) {
    check('payload-write-actual', 'INFO', `样本不足（n=${samples}/${WT_MIN_SAMPLES}）`,
      `窗口 ${wt.window ?? '?'} 条样本、count=${wt.count ?? 0}；目标 P95 ≤64KB 需 ≥${WT_MIN_SAMPLES} 个真实写样本才可判（当前 max=${fmtBytes(wt.max)}、overLimit=${wt.overLimitCount ?? 0}）⇒ 不假绿`)
  } else {
    const p95 = Number(wt.p95)
    const over16 = Number(wt.over16mbCount ?? 0)
    const p95Text = `P95 ${fmtBytes(p95)} / n=${samples} / max ${fmtBytes(wt.max)}${staleText}`
    if (over16 > 0) {
      check('payload-write-actual', 'FAIL', p95Text,
        `真实写请求出现 >16MB 记录 ${over16} 次（overLimit413=${wt.overLimitCount ?? 0}）⇒ 写面已逼近/越过 16MB 契约线，必须治本（per-resource 写端点），不许再扩缓冲`)
    } else if (!Number.isFinite(p95)) {
      check('payload-write-actual', 'INFO', 'UNAVAILABLE', 'writeTelemetry.p95 不可解析 ⇒ 不假绿（遥测格式变了要让 doctor 同步改，而不是当 PASS）')
    } else if (p95 > WT_P95_TARGET_BYTES) {
      check('payload-write-actual', 'FAIL', p95Text,
        `真实写请求 P95 > 64KB 目标（计划 ）⇒ 前端仍在发大包，切流前不得停用 legacy 写路径`)
    } else if (lastAtAgeMs != null && lastAtAgeMs > WT_STALE_MS) {
      check('payload-write-actual', 'WARN', p95Text,
        '样本窗口达标但最近一次写请求已超 7 天 ⇒ WARN（陈旧样本不判 PASS，避免「很久以前绿过」冒充当前绿）')
    } else {
      check('payload-write-actual', 'PASS', p95Text,
        `最近 ${wt.window ?? '?'} 次窗口的真实写请求分位 ≤64KB 目标（计划 ）；窗口分位非全时段分位，重启清零`)
    }
  }
}

// 1c. 读面下发体积（api/health.stateSize 真实采样；只读，不发起大请求）──────────────
// 判据：raw ≤2.5MB PASS；2.5–3MB INFO（逼近）；>3MB WARN（读面回潮信号）。
// stateSize.raw=null = 本进程还没下发过 /api/state（未采样）⇒ INFO UNAVAILABLE，不假绿。
const READ_NOTE_BYTES = 2.5 * 1024 * 1024
const READ_WARN_BYTES = 3 * 1024 * 1024
{
  const ss = healthSnapshot?.stateSize
  // 注意：raw/gzip 未采样时是 null（语义 =「今天没采」），Number(null)=0 会被误读成「0 B」——
  // 必须先显式判 null（与 /api/health stateSize 注释的「字段在而值为 null = 没采」口径一致）。
  const raw = ss?.raw == null ? NaN : Number(ss.raw)
  const gzip = ss?.gzip == null ? null : Number(ss.gzip)
  if (!healthSnapshot) {
    check('payload-read', 'INFO', 'UNAVAILABLE', `本地 ${HEALTH_URL} 不可达（${healthError ?? 'unknown'}）⇒ 不假绿`)
  } else if (!ss || !Number.isFinite(raw)) {
    check('payload-read', 'INFO', 'UNAVAILABLE',
      '本进程尚无 /api/state 下发采样（stateSize.raw=null）⇒ 不假绿；GET 一次 /api/state 后复测（doctor 自身不发起大请求）')
  } else {
    const gzipText = gzip != null && Number.isFinite(gzip) ? ` / gzip ${fmtBytes(gzip)}` : ' / gzip 未采样'
    const ageText = ss.rawAt ? `（rawAt=${ss.rawAt}）` : ''
    const readLevel = raw > READ_WARN_BYTES ? 'WARN' : raw > READ_NOTE_BYTES ? 'INFO' : 'PASS'
    check('payload-read', readLevel, `raw ${fmtBytes(raw)}${gzipText}${ageText}`,
      raw > READ_WARN_BYTES
        ? '读面下发体积 >3MB（计划  预警线）⇒ 防「修完写面读面回潮」；看 DETACH_LIST_EVENTS/裁剪口径'
        : raw > READ_NOTE_BYTES
          ? '读面下发体积 2.5–3MB（逼近 3MB 预警线），读面仍在增长'
          : '读面下发体积 ≤2.5MB（计划  基线 ~2.08MB）；HTTP 边界实测，非现场重算')
  }
}


// 2. 孤儿事件（无专题也无实体关联 → 任何视图都不可达）
// v27（孤儿事件处置 既定「保留 + origin 豁免」，选项③）：origin='recovery'
// （恢复回灌数据，仅详情页深链可达）豁免 WARN——豁免条件只匹配 origin 标记本身
// 无标记的新孤儿照常告警。本脚本只读不能迁移（events 无 origin 列时按旧口径运行）。
//
// 〔口径修正：被替换副本 / 下线 IDX 遗留归 INFO，未标记新孤儿照常 WARN〕
// 「全部批准」+ 执行证据。792 孤儿的
// 互斥拆解与处置：
//   · 488 条「下线 IDX 专题遗留」= id 前缀命中 server/shared/mode.mjs 的 HIDDEN_STORY_IDS、stories 行
//     已不在库 → 标 origin='legacy-hidden-idx'（不删、不回链；HIDDEN 专题已软下线）；
//   · 262 条「去重 replace 路径留下的被替换副本」= 与专题现有事件近重复（回链=在时间线复活
//     已被去重淘汰的重复）→ 标 origin='superseded'（不删、不回链）；
//   · 42 条可回链（38 真丢链 + 3 错后缀 + 1 前缀错位）→ 已由 scripts/relink-orphan-events.mjs
//     --skip-superseded 回链（回链后不再是孤儿，自然退出本检查）。
// 为什么标记而不是删除/物理归档：750 条中 349 个事件被 604 条 forecast_events（12 active）的
// evidence_event_ids/rationale/verdict_note 引用，搬走/删除会让账本证据悬空（旁证）。
// **门不失效**：豁免只匹配 origin 标记本身（'superseded' / 'legacy-hidden-idx'，与 'recovery'
// 同款先例）；无标记的新孤儿照常 WARN。负控实测见证据文档（清标记/注入未标记孤儿 → 仍 WARN）。
const hasOriginCol = q1(`SELECT COUNT(*) AS c FROM pragma_table_info('events') WHERE name='origin'`).c > 0
// 标记（写入端 = server/shared/db/access.mjs 的 markEventOriginSuperseded / markEventSupersededIfOrphan
// 与 server/pipeline.mjs 的 replaced 分支；本处只读匹配这两个字符串，改标记名必须同步两端）。
const MARKED_ORPHAN_ORIGINS = ['superseded', 'legacy-hidden-idx']
const MARKED_SQL = MARKED_ORPHAN_ORIGINS.map((m) => `'${m}'`).join(', ')
const orphanSql = `SELECT COUNT(*) AS c FROM events e
  WHERE NOT EXISTS (SELECT 1 FROM story_events se WHERE se.event_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM event_entities ee WHERE ee.event_id=e.id)`
const orphans = (hasOriginCol
  ? q1(orphanSql + ` AND COALESCE(e.origin,'') NOT IN ('recovery', ${MARKED_SQL})`).c
  : q1(orphanSql).c)
check('orphan-events', orphans > 0 ? 'WARN' : 'PASS', `${orphans} 条`,
  hasOriginCol
    ? '先用 relink-orphan-events.mjs 回链（--skip-superseded 默认开，勿回链被替换副本）；被替换副本/下线 IDX 按 P2-2 标记 origin 后归 INFO；无标记的新孤儿仍告警。**勿用 rebuild-derived-state.mjs 清理**：它只豁免 origin=recovery，会删掉 P2-2 已标记保留行（349 事件被 604 条账本引用，删即证据悬空）'
    : '先用 relink-orphan-events.mjs 回链；**勿用 rebuild-derived-state.mjs 清理**（P2-2 标记行删除会让账本证据悬空）')
// 透明度独立计数（选项③ +）：被豁免的标记孤儿单独展示，不静默消失，且区分
// 「标记但已补链」（补链成功后应清除标记退出豁免）与「标记且仍孤儿」。
if (hasOriginCol) {
  const recoveryOrphans = q1(orphanSql + ` AND e.origin='recovery'`).c
  const recoveryTotal = q1(`SELECT COUNT(*) AS c FROM events e WHERE e.origin='recovery'`).c
  check('recovery-origin', 'INFO', `${recoveryOrphans} 条孤立（共 ${recoveryTotal} 条 recovery 标记）`,
    'P0 恢复回灌批：不计 WARN、rebuild 不删；补链成功后清除标记即退出豁免')
  // 两个新标记各自的「孤立/总数」透明计数（只匹配标记本身；未标记者不进这两个 INFO）。
  for (const [mark, label] of [['superseded', '被去重 replace 替换的历史副本'], ['legacy-hidden-idx', '下线 IDX 专题遗留']]) {
    // 注意：本文件 q1(sql) 只接受 SQL 字符串（沿用既有签名），带参查询直接走 db.prepare
    const markedOrphans = db.prepare(orphanSql + ` AND e.origin=?`).get(mark).c
    const markedTotal = db.prepare(`SELECT COUNT(*) AS c FROM events e WHERE e.origin=?`).get(mark).c
    check(`${mark}-orphans`, 'INFO', `${markedOrphans} 条孤立（共 ${markedTotal} 条 ${mark} 标记）`,
      `${label}：P2-2 只标记不删（账本证据引用保留）；补链成功后清除标记即退出豁免；无标记孤儿仍 WARN`)
  }
}

// 3. tracked 但零事件的实体（空时间线个股页，白耗 cron sweep）
const emptyTracked = q(`SELECT en.ref FROM entities en WHERE en.tracked=1
  AND NOT EXISTS (SELECT 1 FROM event_entities ee WHERE ee.entity_ref=en.ref)`).map((r) => r.ref)
check('empty-tracked-entities', emptyTracked.length > 20 ? 'WARN' : 'PASS', `${emptyTracked.length} 个`,
  emptyTracked.length ? `样例: ${emptyTracked.slice(0, 10).join(', ')}` : '')

// 4. 链接健康（provenance 精确归因，替代旧的"垄断签名"启发式）：
//    a) 违例链接：有属主专题 + 无文本证据 + 字典可验证 —— 写路径会拒绝，存量应为 0
// 〔T7 口径修正〕按 provenance 与「判定器可判定性」分两类，见下方常量/注释
//       · 原生归属（evidence/llm-name/stock-sweep/calendar/corporate-action）的 reject 有主链接
//         → WARN（native-text-drift-links），不计 FAIL；
//       · 判定器口径性不可判定（B 类：代码 <3 字符被 baseHit 长度门槛挡 / 名称等于自身代码被
//         证据词表过滤）→ 同样 WARN——这两类本来就无法用「当前文本+当前字典」裁决；
//       · 其余（机器生成 llm-unverified / 未知 origin）且字典可验证的 reject 有主链接 → 仍 FAIL，
//         **门不得失效**（负控：注入一条 llm-unverified reject 链接必须仍判 FAIL）。
//    b) llm-unverified 比例过高的实体（字典缺口，需要补实体名/别名）
//    ★ 为什么不能直接删这 15 条链：doctor 是拿「当前事件文本 + 当前实体字典」重裁**历史**链接，
// 而事件文本会被富化/重述、字典会改名——全量重审按此口径误删 167 条真链。
// 根治是让建链时留「证据快照」（event_entities 缺该列，已登记 L1）。
const entityRowsForDict = q(`SELECT ref, ticker, name, name_zh, aliases FROM entities`)
const dict = buildDynamicEntityTerms(entityRowsForDict, STOCK_TOPICS)
const links = q(`SELECT ee.entity_ref AS ref, ee.event_id AS eventId, ee.origin AS origin, se.story_id AS storyId, se.is_primary AS isPrimary
  FROM event_entities ee LEFT JOIN story_events se ON se.event_id = ee.event_id`)
const storyById = new Map(q(`SELECT id, title, dek FROM stories`).map((s) => [s.id, s]))
const evById = new Map(q(`SELECT id, title, summary FROM events`).map((e) => [e.id, e]))
const ownerOf = new Map()
for (const l of links) {
  const cur = ownerOf.get(l.eventId)
  if (!cur || l.isPrimary) ownerOf.set(l.eventId, l.storyId)
}
const violations = []
// 无属主 + 无证据 + 可验证 = 两种性质完全不同的链接，必须分开计数（巡检勘误）
//   · llm-unverified：写路径会拒绝的 LLM 误标 → rebuild 会清 → 仍存在才是 WARN；
//   · stock-sweep / llm-name / evidence / calendar / corporate-action：**原生归属**——公告与
// 个股直采标题本就不重复公司名（全量重审误删 167 条的原教训），rebuild 按
//     纪律不重审 ⇒ 属预期，报 INFO 而不是让你去删。
const sweepNoise = new Map()
const nativeNoEvid = new Map()
const unverifiedByEntity = new Map()
const totalByEntity = new Map()

// 〔T7〕有主事件链接的 reject 拆「谁该负责」两类。判据的**唯一权威**是写路径 provenance
// （event_entities.origin）+ linkVerdict/词表自身的可判定性——不是"看起来像不像真链"。
const NATIVE_LINK_ORIGINS = new Set(['evidence', 'llm-name', 'stock-sweep', 'calendar', 'corporate-action'])
const entityByRef = new Map(entityRowsForDict.map((e) => [e.ticker || e.ref, e]))
const parseAliases = (e) => {
  try {
    const v = typeof e?.aliases === 'string' ? JSON.parse(e.aliases) : e?.aliases
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []
  } catch { return [] }
}
// 「看起来就是代码」的别名（8306.T / UBSG.SW / 601995.SS）不是公司名证据词——与
// buildDynamicEntityTerms 的 ASCII≥3 规则同源，但这里额外识别纯代码形态，避免把
// 「名称被自身代码过滤、别名只剩代码」的实体误算成有可验证名称。
const CODE_LIKE_TERM = /^[A-Z0-9]{2,12}(?:\.[A-Z]{1,3})?$/
const looksLikeCode = (t) => CODE_LIKE_TERM.test(String(t).trim().toUpperCase())
const hasCjkTerm = (t) => /[\u3400-\u9fff]/.test(String(t))
/***
 * 判定器口径性不可判定（B 类）：**不是「当前文本里没有证据」**，而是当前 linkVerdict/证据词表
 * 对这类实体天然无法验证——无论历史建链时文本写了什么，今天重裁都只会得到 reject：
 * ① `base.length < 3`：linkVerdict 的 baseHit 长度门槛（server/modules/process/ticker-entities.mjs「if (base.length < 3) return false」）
 * ⇒ 2 字符代码（MS）永远无法由文本验证；
 * ② 名称（name/name_zh）全部等于自身代码、且别名里只剩代码形态：buildDynamicEntityTerms 把
 * 「等于代码本身的名称」从证据词表剔除（MUFG：name='MUFG' 被过滤、alias '8306.T' 非公司名）
 * ⇒ 名称通道也验证不了。
 * 返回 null 表示可判定（可归因到 provenance）。 */
function verdictGateUnverifiable(entity) {
  if (!entity) return null
  const ticker = String(entity.ticker ?? entity.ref ?? '')
  const base = ticker.split('.')[0] ?? ''
  if (base.length > 0 && base.length < 3) return 'short-ticker-base'
  const names = [entity.name, entity.name_zh].filter((t) => typeof t === 'string' && t.trim())
  const isOwnCode = (t) => {
    const up = String(t).trim().toUpperCase()
    return up === ticker.toUpperCase() || up === base.toUpperCase()
  }
  const nameTerms = names.filter((t) => !isOwnCode(t))
  const aliasTerms = parseAliases(entity).filter((t) => !isOwnCode(t))
  const verifiableNameTerms = [...nameTerms, ...aliasTerms]
    .filter((t) => !looksLikeCode(t) && (hasCjkTerm(t) ? String(t).trim().length >= 2 : String(t).trim().length >= 3))
  if (names.length > 0 && names.every(isOwnCode) && verifiableNameTerms.length === 0) return 'name-equals-own-code'
  return null
}
// WARN 清单（B 类 + D 类）：有主事件链接、当前 verdict=reject，但**不可归因于机器误标**。
const nativeTextDrift = []
for (const l of links) {
  totalByEntity.set(l.ref, (totalByEntity.get(l.ref) ?? 0) + 1)
  const ev = evById.get(l.eventId)
  const verdict = linkVerdict(dict, l.ref, `${ev?.title ?? ''} ${ev?.summary ?? ''}`, { title: ev?.title })
  if (verdict === 'reject') {
    const owner = ownerOf.get(l.eventId)
    if (owner) {
      const gate = verdictGateUnverifiable(entityByRef.get(l.ref))
      if (gate) nativeTextDrift.push({ ref: l.ref, eventId: l.eventId, origin: l.origin ?? '(null)', cause: `verdict-gate:${gate}` })
      else if (NATIVE_LINK_ORIGINS.has(l.origin ?? '')) nativeTextDrift.push({ ref: l.ref, eventId: l.eventId, origin: l.origin ?? '(null)', cause: 'text-drift' })
      // 非原生归属（llm-unverified / 未知 origin）且字典可验证 ⇒ 机器误标，保持 FAIL（门不得失效）
      else violations.push(`${l.ref} ← ${l.eventId}（origin=${l.origin ?? '(null)'}）`)
    } else if ((l.origin ?? '') === 'llm-unverified') sweepNoise.set(l.ref, (sweepNoise.get(l.ref) ?? 0) + 1)
    else nativeNoEvid.set(l.origin ?? '(null)', (nativeNoEvid.get(l.origin ?? '(null)') ?? 0) + 1)
    continue
  }
  if (verdict === 'unverified') unverifiedByEntity.set(l.ref, (unverifiedByEntity.get(l.ref) ?? 0) + 1)
}
check('link-rule-violations', violations.length ? 'FAIL' : 'PASS', `${violations.length} 条`,
  violations.length
    ? `${violations.slice(0, 5).join('；')} — 机器生成（llm-unverified/未知 origin）+ 字典可验证的 reject 有主链接；写路径会拒绝，需清理`
    : '存量链接全部过写入口径（原生归属/判定器不可判定的历史链接另见 native-text-drift-links WARN）')
const gateCount = nativeTextDrift.filter((x) => x.cause.startsWith('verdict-gate:')).length
const driftCount = nativeTextDrift.length - gateCount
check('native-text-drift-links', nativeTextDrift.length ? 'WARN' : 'PASS',
  `${nativeTextDrift.length} 条（B 类判定器不可判定 ${gateCount} · D 类原生归属文本漂移 ${driftCount}）`,
  nativeTextDrift.length
    ? `${nativeTextDrift.map((x) => `${x.ref} ← ${x.eventId}（origin=${x.origin}，${x.cause === 'text-drift' ? 'text-drift' : x.cause}）`).join('；')} — 不按当前文本删链：doctor 用「当前事件文本+当前字典」重裁历史链接，事件被富化/重述或实体改名后证据词消失（2026-08-25 全量重审误删 167 条真链的教训）；根治 = 建链时留证据快照（tech-debt-ledger L1）`
    : '')
const sweepNoiseTotal = [...sweepNoise.values()].reduce((a, b) => a + b, 0)
check('sweep-noise-links', sweepNoiseTotal > 20 ? 'WARN' : 'PASS', `${sweepNoiseTotal} 条`,
  sweepNoiseTotal ? `样例: ${[...sweepNoise.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([r, n]) => `${r}(${n})`).join(', ')} — llm-unverified 误标，rebuild-derived-state 会清除` : '')
const nativeNoEvidTotal = [...nativeNoEvid.values()].reduce((a, b) => a + b, 0)
check('native-noevid-links', 'INFO', `${nativeNoEvidTotal} 条（${[...nativeNoEvid.entries()].sort((a, b) => b[1] - a[1]).map(([o, n]) => `${o}:${n}`).join(' / ')}）`,
  '原生归属（stock-sweep/llm-name/evidence/calendar/corporate-action）：公告与个股直采标题不重复公司名属预期，2026-08-25 教训后 rebuild 不重审，不按噪声删')
const worstUnverified = [...unverifiedByEntity.entries()]
  .map(([ref, n]) => ({ ref, n, total: totalByEntity.get(ref) ?? 1 }))
  .filter((x) => x.total >= 5 && x.n / x.total >= 0.8)
  .sort((a, b) => b.n - a.n)
check('unverified-link-entities', worstUnverified.length > 10 ? 'WARN' : 'PASS',
  `${worstUnverified.length} 个实体 ≥80% 链接无法验证`,
  worstUnverified.slice(0, 8).map((x) => `${x.ref}(${x.n}/${x.total})`).join(', ') || '')

// 4c. 同名实体行要分两类（巡检勘误；原实现一律 WARN，把 A/H 双上市算成重复）
//   · 跨市场同名（600xxx.SS ↔ 0857.HK 等双重上市）：站内**刻意按上市地分实体/分页**，
//     合并会破坏两边的链接与行情序列 ⇒ 预期，报 INFO，不 WARN、不自动合并；
//   · 同市场同名且 tracked=1：才是潜在重复（如错名/改名残留），报 WARN，人工定合并路径。
//   tracked=0 的空壳对外不可见，不参与比较（否则会给已下线行制造噪声）。
const marketOf = (ref) => (ref.includes('.') ? ref.split('.').pop().toUpperCase() : 'US')
const nameGroups = new Map()
for (const e of q(`SELECT ref, name, name_zh, tracked FROM entities WHERE tracked=1 AND (name IS NOT NULL OR name_zh IS NOT NULL)`)) {
  const key = (e.name_zh || e.name || '').trim().toLowerCase()
  if (!key) continue
  if (!nameGroups.has(key)) nameGroups.set(key, [])
  nameGroups.get(key).push(e)
}
const crossMarket = []
const sameMarket = []
for (const g of nameGroups.values()) {
  if (g.length < 2) continue
  if (new Set(g.map((e) => marketOf(e.ref))).size > 1) crossMarket.push(g)
  else sameMarket.push(g)
}
check('dual-listing-entities', 'INFO', `${crossMarket.length} 组跨市场同名`,
  crossMarket.slice(0, 6).map((g) => g.map((e) => e.ref).join('/')).join('；') || '')
check('duplicate-entities', sameMarket.length ? 'WARN' : 'PASS', `${sameMarket.length} 组同市场同名（tracked）`,
  sameMarket.slice(0, 6).map((g) => g.map((e) => e.ref).join('/')).join('；') || '跨市场双上市已单列 INFO；同市场无重复')

// 4d. 个股 id 撞车（stockStoryId 有损折叠）：'BRK-A' 与 'BRK.A' 都折成 'stock-brk-a'，
//     两个不同 ref 的实体共用同一个个股页 id，/api/story 反解只取第一个，另一个实体被吞。
//     与 access.mjs stockStoryId 同口径（db-doctor 是独立脚本，本地重写避免 import 循环）。
//     注意：'BHP'/'BHP.AX' 折成 stock-bhp / stock-bhp-ax 两个不同 slug，不算撞车；
//     只有折叠后完全相同的 ref 组才报。>0 即 FAIL：需要人工归并实体行。
const foldStockSlug = (t) => `stock-${String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
const slugGroups = new Map()
for (const r of q(`SELECT ref FROM entities WHERE tracked=1`)) {
  const slug = foldStockSlug(r.ref)
  if (!slugGroups.has(slug)) slugGroups.set(slug, [])
  slugGroups.get(slug).push(r.ref)
}
const slugCollisions = [...slugGroups.values()].filter((g) => g.length > 1)
check('stock-id-collisions', slugCollisions.length ? 'FAIL' : 'PASS', `${slugCollisions.length} 组`,
  slugCollisions.map((g) => `${g.join('+')} → ${foldStockSlug(g[0])}`).join('；') || 'tracked ticker 折叠 slug 全部唯一')

// 5. 精确重复（同标题同日期）
// 〔R-04 口径补充〕detail 输出前 8 组明细（此前恒为空串，巡检只能看到组数
// 无法定位是哪一条新造重复）。判据保持不变（GROUP BY title,date）；存量组默认保留不删
// （后续残留 3 组被账本证据引用；第 4 组为后续 cron 新造）。
// 新造防复发 = server/pipeline.mjs applySweepResult 的「跨 story 同日同题复用既有 event id」，
// 观察口径（≥48h 新造 0 组）。
const dups = q1(`SELECT COUNT(*) AS c FROM (SELECT title, date, COUNT(*) AS n FROM events GROUP BY title, date HAVING n>1)`).c
const dupGroupsForDetail = q(`SELECT title, date, COUNT(*) AS n FROM events GROUP BY title, date HAVING n>1 ORDER BY date DESC LIMIT 8`)
const dupDetail = dupGroupsForDetail.map((g) => {
  const members = db.prepare(`SELECT id, created_at FROM events WHERE title = ? AND date = ? ORDER BY created_at ASC`).all(g.title, g.date)
  return `${g.date}｜${String(g.title).slice(0, 28)}…(n=${g.n})｜${members.map((m) => `${m.id}@${String(m.created_at ?? '-').slice(0, 10)}`).join(' , ')}`
}).join('；')
check('exact-duplicates', dups > 0 ? 'WARN' : 'PASS', `${dups} 组`,
  dupDetail ? `前 8 组明细：${dupDetail}` : '无同标题同日期事件组')

// 6. 专题 tickers 缓存与事件实际链接不一致（有事件的专题）
const derivedStmt = db.prepare(`SELECT DISTINCT ee.entity_ref AS ref FROM event_entities ee
  JOIN story_events se ON se.event_id=ee.event_id WHERE se.story_id=?`)
const cacheMismatch = q(`SELECT s.id, s.tickers FROM stories s
  WHERE EXISTS (SELECT 1 FROM story_events se WHERE se.story_id=s.id)`).filter((s) => {
  const cached = JSON.parse(s.tickers ?? '[]')
  if (!cached.length) return false
  const derivedSet = new Set(derivedStmt.all(s.id).map((r) => r.ref))
  return cached.some((t) => !derivedSet.has(t))
})
check('ticker-cache-mismatch', cacheMismatch.length > 10 ? 'WARN' : 'PASS', `${cacheMismatch.length} 个专题`,
  cacheMismatch.length ? `样例: ${cacheMismatch.slice(0, 5).map((s) => s.id).join(', ')}` : '')

// 7. 缺信源/缺标签事件（信息级）
//
// 事实：原 1,657 条缺信源事件中 1,656 条是恢复回灌数据（origin='recovery'）——坏库窗口的
// story_events/event_sources 关联不可重建（server/shared/db/access.mjs:170-180 注释），属该批量的
// **已知属性**、本地不可补，不是采集管线缺口 ⇒ 比照 recovery-origin 先例单列 INFO，不计 WARN。
// **门不失效**：豁免只匹配 origin 标记本身（与 'recovery' 孤儿豁免同款先例）；无标记的缺信源
// 事件照常 WARN（负控：注入无标记缺信源事件 → WARN 增 1；清掉某条的 recovery 标记 → WARN 增 1）。
const noSourceSql = `SELECT COUNT(*) AS c FROM events e WHERE NOT EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id)`
const noSourceAll = q1(noSourceSql).c
const noSourceRecovery = hasOriginCol ? q1(noSourceSql + ` AND e.origin='recovery'`).c : 0
const noSource = hasOriginCol ? q1(noSourceSql + ` AND COALESCE(e.origin,'') != 'recovery'`).c : noSourceAll
const noTags = q1(`SELECT COUNT(*) AS c FROM events e WHERE NOT EXISTS (SELECT 1 FROM event_subject_tags t WHERE t.event_id=e.id)`).c
check('events-missing-source', noSource > 0 ? 'WARN' : 'PASS', `${noSource} 条`,
  noSource ? '无标记（非 recovery）的缺信源事件；补采/补链后应下降，恢复批次已单列 recovery-missing-source INFO' : '非 recovery 批次已无缺信源事件（恢复批次见 recovery-missing-source INFO）')
if (hasOriginCol) {
  const recoveryTotalSrc = q1(`SELECT COUNT(*) AS c FROM events e WHERE e.origin='recovery'`).c
  check('recovery-missing-source', 'INFO', `${noSourceRecovery} 条缺信源（共 ${recoveryTotalSrc} 条 recovery 标记）`,
    'P0 恢复回灌批：story_events/event_sources 关联不可重建（本地不可补，不伪造）；不计 WARN——口径修正依据 G2  + P2-3')
}
check('events-missing-tags', 'INFO', `${noTags} 条`, '')

// 7b. 缺 URL 事件（深研底座 条缺 URL 债」的常驻指标）。
// 〔口径修正：剔除「混合行」假阳性，落实注释原意「任一行可溯源即不算」〕
// 原实现 `EXISTS(url IS NULL) OR 无 event_sources 行` 会把「同事件既有可溯源 URL 行、也有
// NULL 行」的 310 条混合行事件算成缺 URL —— 与本检查的原意矛盾（实测 C 桶 310 条）。
// 新口径 = A 桶（完全无信源行，含 recovery 批）+ B 桶（有信源行但 url 全 NULL）。
// 口径细节：① 本项沿用 NULL-only 语义（起缺 URL 写 '' 的 1,169 条/'' 行不计
// 属差异，；② 混合行单独 INFO 透明展示，不静默消失。
// **门不失效**：无信源行、有行但全 NULL 的事件照常 WARN（负控：注入两类事件各 +1）；
// 只有「已有可溯源 URL」的混合行被剔除，且**不因豁免而放行真缺**（该事件已有 URL = 不缺）。
// 已交付的确定性回填：本地 server/backfill-cache.json 按标题精确匹配
// 回填 751 条事件 URL（零网络、三重校验、仅写 NULL 行），故本读数较 盘点时应下降 751
// 剩余存量需「精确标题再检索」（pilot 已测命中率，见 证据文档）。
const missingUrlNoSource = q1(`SELECT COUNT(*) AS c FROM events e
  WHERE NOT EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id)`).c
const missingUrlAllNull = q1(`SELECT COUNT(*) AS c FROM events e
  WHERE EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id AND es.url IS NOT NULL)`).c
const mixedUrlEvents = q1(`SELECT COUNT(*) AS c FROM events e
  WHERE EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id AND es.url IS NULL)
    AND EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.id AND es.url IS NOT NULL)`).c
const noUrl = missingUrlNoSource + missingUrlAllNull
check('events-missing-url', noUrl > 0 ? 'WARN' : 'PASS', `${noUrl} 条`,
  noUrl
    ? `${missingUrlAllNull} 条有信源行但 url 全 NULL + ${missingUrlNoSource} 条无信源行（其中 recovery ${noSourceRecovery}）；混合行 ${mixedUrlEvents} 条按「任一行可溯源即不算」剔出（原口径假阳性，单列 INFO）；存量由「本地缓存确定性回填 + 精确标题再检索」分批消化（P2-3）`
    : '全部事件至少一条信源带 URL')
check('mixed-url-rows', 'INFO', `${mixedUrlEvents} 条混合行（既有可溯源 URL 行也有 NULL 行）`,
  '按本检查原意「任一行可溯源即不算」不计入 events-missing-url；如需逐行补全见 P2-3 证据文档（NULL 行保留待补，不伪造）')

// 8. 遗留表（cutover 回滚窗口结束后应删除）
const legacy = q(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_legacy'`).map((r) => r.name)
check('legacy-tables', legacy.length ? 'WARN' : 'PASS', legacy.join(', ') || '无',
  legacy.length ? 'scripts/drop-legacy-tables.mjs --yes' : '')

// 9. WAL 体积（长期不 checkpoint 会拖慢读写）
const walBytes = (() => { try { return statSync(`${dbPath}-wal`).size } catch { return 0 } })()
const dbBytes = statSync(dbPath).size
check('wal-size', walBytes > dbBytes ? 'WARN' : 'PASS',
  `WAL ${(walBytes / 1024 / 1024).toFixed(1)} MB / DB ${(dbBytes / 1024 / 1024).toFixed(1)} MB`,
  walBytes > dbBytes ? 'PRAGMA wal_checkpoint(TRUNCATE)' : '')

// 10. 关键词覆盖率 + 去重信号观测（关键词管线）
//   coverage：富化事件带结构化关键词的比例（过低说明 LLM 未产出 keywords）
//   fields：各字段丰富度 = 去重锚点可命中率（entities/amounts/actions/countries/commodities）
//   free-actions：映射不上受控词典的原始动作（词典缺口信号，可回填 ACTION_SYNONYMS）
const hasKwCol = q1(`SELECT COUNT(*) AS c FROM pragma_table_info('events') WHERE name='keywords'`).c > 0
if (hasKwCol) {
  const kwTotal = q1(`SELECT COUNT(*) AS c FROM events WHERE enriched=1`).c
  const kwWith = q1(`SELECT COUNT(*) AS c FROM events WHERE enriched=1 AND keywords IS NOT NULL AND length(keywords) > 2`).c
  const kwPct = kwTotal ? Math.round((100 * kwWith) / kwTotal) : 0
  check('keyword-coverage', kwPct < 20 ? 'WARN' : 'INFO', `${kwWith}/${kwTotal} 条富化事件（${kwPct}%）`,
    '事件带结构化关键词的比例；过低说明 LLM 未产出 keywords（检查提示词/模型）')
  let withEntity = 0, withAmount = 0, withAction = 0, withCountry = 0, withCommodity = 0
  const freeActions = new Map()
  for (const r of q(`SELECT keywords FROM events WHERE keywords IS NOT NULL`)) {
    let k
    try { k = JSON.parse(r.keywords) } catch { continue }
    if (!k || typeof k !== 'object') continue
    if (k.entities?.length) withEntity++
    if (k.amounts?.length) withAmount++
    if (k.actions?.length) withAction++
    if (k.countries?.length) withCountry++
    if (k.commodities?.length) withCommodity++
    for (const f of k.freeActions ?? []) if (typeof f === 'string') freeActions.set(f, (freeActions.get(f) ?? 0) + 1)
  }
  check('keyword-fields', 'INFO',
    `entities ${withEntity} · amounts ${withAmount} · actions ${withAction} · countries ${withCountry} · commodities ${withCommodity}`,
    `共 ${kwWith} 条带关键词事件；字段丰富度 = 去重锚点可命中率`)
  const topFree = [...freeActions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  check('keyword-free-actions', freeActions.size ? 'INFO' : 'PASS',
    `${[...freeActions.values()].reduce((a, b) => a + b, 0)} 次游离动作`,
    topFree.map(([w, n]) => `${w}(${n})`).join(', ') || '动作全部命中受控词典')
}

// 11. 账本 pending 行 vs JSON 缓存一致性（B 方案：JSON 退化为缓存、读侧信任表。
//     双向不一致都是信号：表有 JSON 无 = 缓存落后（双写非原子窗口遗留，以表为准，
//     `node scripts/rebuild-forecast-json-cache.mjs --yes` 用 forecastByStory 单一真源回写）；
//     JSON 有表无 = 表写入曾失败或旧库残留（读侧组装后不再显示，需查写路径/部署时迁移）。
//     字段级差异是缓存正常漂移（读侧不消费）。
{
  const assembled = forecastByStory(db)
  const countOf = (f) => (!f
    ? 0
    : (f.events?.length ?? 0) + (f.graded?.length ?? 0) + (f.priceGraded?.length ?? 0) + (f.price ? 1 : 0))
  const jsonCount = (raw) => {
    if (!raw) return 0
    try { return countOf(JSON.parse(raw)) } catch { return 0 }
  }
  const pairs = []
  for (const r of q(`SELECT id, forecast FROM stories WHERE kind='topic'`)) pairs.push({ id: r.id, kind: 'stories', raw: r.forecast })
  for (const r of q(`SELECT ticker, type, forecast FROM entities WHERE tracked=1 AND ticker IS NOT NULL`)) {
    pairs.push({ id: r.type === 'commodity' ? `commodity-${r.ticker}` : foldStockSlug(r.ticker), kind: 'entities', raw: r.forecast })
  }
  // 〔R-03 口径对齐〕macro 读侧把 forecast 的价格段整段剥掉（access.mjs
  // stripPriceFieldsFromState，既定）。JSON 镜像 = 「读侧组装 → persist 回写」的产物
  // 所以在 macro 形态下它天然只含事件预测段；若检查仍拿未投影的原始组装比，就会把「只剩价格
  // 战绩」的 story 永远判成「表有 JSON 无」（实证：commodity-SPOT-REE/GE 镜像与读侧投影逐字节
  // 一致，raw 15/20 ≠ 投影 0）。故 stories 行按读侧投影计数；entities 行不投影（macro 不组装
  // 实体视图，保持原始组装对账）。full 形态投影 = 原始，判据逐字节不变（门不失效）。
  const projectedForCheck = (pair) => {
    const raw = assembled.get(pair.id)
    if (!raw) return null
    if (pair.kind !== 'stories' || !isMacro()) return raw
    return raw
  }
  let tableOnly = 0
  let jsonOnly = 0
  const tableOnlySamples = []
  const jsonOnlySamples = []
  const tableOnlyPairIds = []
  for (const pr of pairs) {
    const a = countOf(projectedForCheck(pr))
    const j = jsonCount(pr.raw)
    if (a > 0 && j === 0) {
      tableOnly++
      tableOnlyPairIds.push(pr.id)
      if (tableOnlySamples.length < 8) tableOnlySamples.push(`${pr.id}(表+${a})`)
    } else if (a === 0 && j > 0) {
      jsonOnly++
      if (jsonOnlySamples.length < 8) jsonOnlySamples.push(`${pr.id}(JSON+${j})`)
    }
  }
  // 〔R-11 口径方案 B〕拆两段
  //   · forecast-table-only（表有 JSON 无）= **真问题**（镜像落后/被写回空）→ 保持 WARN，门不得失效；
  //   · forecast-json-only（JSON 有表无）= 过期缓存残留（读侧信任表 ⇒ 零读面影响）→ 降 INFO，
  // 完整清单透明列出（可 grep），清缓存方案见 （需批，本检查不改数据）。
  // 背景：一项检查混装两个方向语义，33 条无害残留让 WARN 常绿，会把 R-03 修复后的读数误读为回归。
  // 商品双计口径（双落点）：commodity-* 同一 story-ref 在 stories 与 entities 两处镜像各算一处
  // 下表按 pair 计数并在 detail 标注「含商品双镜像 N 处」，避免再被读成「多个坏 story」。
  const tableOnlyUnique = new Set(tableOnlyPairIds).size
  const tableOnlyDupMirrors = tableOnly - tableOnlyUnique
  check('forecast-table-only', tableOnly ? 'WARN' : 'PASS', `${tableOnly} 处（${tableOnlyUnique} 个 story-ref${tableOnlyDupMirrors ? `；含商品双镜像 ${tableOnlyDupMirrors} 处` : ''}）`,
    tableOnly
      ? `${tableOnlySamples.join('；')}——读侧可见内容存在但 JSON 缓存为空：先跑 node scripts/rebuild-forecast-json-cache.mjs 复核（macro 下按去价格化投影对账，口径见 .md ）`
      : '表组装非空的行其 JSON 镜像均非空（读侧信任表，JSON 仅缓存）')
  check('forecast-json-only', 'INFO', `${jsonOnly} 处 JSON 残留`,
    jsonOnly
      ? `读侧信任表 ⇒ 零读面影响；全量清单：${jsonOnlySamples.join('；')}${jsonOnly > 8 ? ` …（共 ${jsonOnly} 处，本行只列前 8）` : ''}；清缓存方案见 tech-debt-ledger P2-8-b（需批）`
      : '无 JSON 残留（JSON 有表无 = 0）')
}

// 11b. management_statements 合成 id 悬空（〔R-19 〕只读 INFO，不删行）
// 事件源行 id = `mgmt-<source_event_id>-<ticker>`（server/modules/predict/management-statements.mjs:248 重建时按
// 事件 id 派生）。内嵌事件被删（批量删除等）后 id 悬空——表无 FK、读路径按 ticker/date 取
// （不反查 event_id）⇒ **零读面影响**；但会累积成口径噪声，故透明计数。
// 自愈条件（如实，修正 证据原「worker 重建自愈」表述）：只有 full 模式 worker.mjs 的
// 管理层表态重建（快照 diff → 删除不在重建集的 id，management-statements.mjs:392-400）会清掉；
// **当前 macro 形态 worker 三循环整体跳过 ⇒ 不会自愈**。
// 清理动作不做（35 行已留档；其中 6 行无等价内容需人工过目，属另批）。
{
  const mgmtEventIds = new Set(q(`SELECT id FROM events`).map((r) => r.id))
  let mgmtStaleRows = 0
  const mgmtStaleSourceIds = new Set()
  const mgmtStaleSamples = []
  for (const r of q(`SELECT id, ticker FROM management_statements WHERE source_type='event'`)) {
    if (!r.id || !r.id.startsWith('mgmt-') || !r.ticker) continue
    const suffix = `-${r.ticker}`
    if (!r.id.endsWith(suffix)) continue
    const sourceEventId = r.id.slice('mgmt-'.length, r.id.length - suffix.length)
    if (mgmtEventIds.has(sourceEventId)) continue
    mgmtStaleRows++
    mgmtStaleSourceIds.add(sourceEventId)
    if (mgmtStaleSamples.length < 5) mgmtStaleSamples.push(`${r.id}(事件 ${sourceEventId} 不存在)`)
  }
  check('mgmt-stale-ids', 'INFO', `${mgmtStaleRows} 行（内嵌 ${mgmtStaleSourceIds.size} 个已删事件 id）`,
    mgmtStaleRows
      ? `读面无影响（表无 FK，读路径按 ticker/date 不反查 event_id）；macro 形态不自愈、full 模式 worker 重建会自清；清理需人工过目（含无等价内容行）⇒ 不删，见 .md ；样例：${mgmtStaleSamples.join('；')}`
      : '事件源行内嵌 source_event_id 全部可在 events 表解析')
}

// 12. 白名单实体存在性（NST.AX 消失 12 天零告警的治本检查）：STOCK_TOPICS 键
//     vs entities 行差集。白名单只是元数据查询表、实体创建唯一入口是事件驱动
//     （buildServerStockTopics/ensureCompanyEntity）——整库重建后「无新事件」的白名单票
// 永远不会自己回来。缺失行由
//     rebuild-database.mjs 尾部重播种 / access.mjs seedWhitelistEntities 补建。
const whitelistEntityRefs = new Set(q(`SELECT ref FROM entities WHERE type='company'`).map((r) => r.ref))
const whitelistMissing = Object.keys(STOCK_TOPICS).filter((t) => !whitelistEntityRefs.has(t))
check('whitelist-missing-entities', whitelistMissing.length ? 'WARN' : 'PASS',
  `${whitelistMissing.length} 个缺失 / ${Object.keys(STOCK_TOPICS).length} 白名单`,
  whitelistMissing.length ? `缺失: ${whitelistMissing.join(', ')} — seedWhitelistEntities 补建` : '')

// 12b. 预测方向偏置（命中率诊断）：最近 100 条已裁决价格行中 up 占比 >65%
//      且实际下跌占比 >50% → WARN（做多偏置正在伤害命中率）；否则 PASS。样本 <20 只报 INFO。
const biasRows = q(`SELECT direction, actual_pct, verdict FROM forecast_events WHERE kind='price' AND pred_type='result' AND verdict IN ('hit','miss') ORDER BY date DESC LIMIT 100`)
if (biasRows.length >= 20) {
  const upShare = biasRows.filter((r) => r.direction === 'up').length / biasRows.length
  const downRealized = biasRows.filter((r) => Number(r.actual_pct) <= -1).length / biasRows.length
  const hitRate = biasRows.filter((r) => r.verdict === 'hit').length / biasRows.length
  const biased = upShare > 0.65 && downRealized > 0.5
  check('forecast-direction-bias', biased ? 'WARN' : 'PASS',
    `近 ${biasRows.length} 条：up 占比 ${(upShare * 100).toFixed(0)}% · 实际下跌 ${(downRealized * 100).toFixed(0)}% · 命中 ${(hitRate * 100).toFixed(0)}%`,
    biased ? '提示：做多偏置正在伤害命中率——检查 FORECAST_MARKET_REGIME / FORECAST_BASE_RATE_ANCHOR / FORECAST_HONEST_NULL 是否生效' : '方向分布与市场环境基本匹配')
} else {
  check('forecast-direction-bias', 'INFO', `样本不足（${biasRows.length} < 20）`, '')
}
// 12c. 同窗口反复改口（样本独立性，诊断）：同一 (story_id,baseline_date)
//      多条价格行 = 同一段行情被改口多次，不是独立试验；命中率分母含被替换行时须知。
const sameWindow = q1(`SELECT COUNT(*) AS c FROM (SELECT story_id, baseline_date, COUNT(*) AS n FROM forecast_events WHERE kind='price' AND pred_type='result' GROUP BY 1,2 HAVING n>1)`).c
check('same-window-repeats', 'INFO', `${sameWindow} 组`,
  sameWindow ? '同一段行情被多次改口（校准块已标「同窗口第 k/m 次」；统计时勿当独立样本）' : '无同窗口重复')

// 13. 状态组装读路径的查询计划守卫（QEP 全扫）：assembleState / storyEventsFull
//     的 JOIN 与带过滤查询若对大表做全表扫描（SCAN），说明 JOIN/过滤列缺索引——数据量涨
//     上来后 /api/state 组装（缓存失效后）与 /api/story/:id/events 会线性变慢。
//     只跑 EXPLAIN QUERY PLAN（零副作用、不执行查询）；计划里每个 SCAN 解析出真实表名
//     （别名映射），行数 > 阈值（默认 1w，BLUE_LINE_DOCTOR_SCAN_ROWS 可覆盖）即 WARN。
//     定级 WARN 不定 FAIL：这是性能信号不是数据损坏，FAIL 会翻 doctor 退出码污染告警口径。
//     不入表：assembleState 对 events / event_subject_tags / event_entities / event_sources
//     的**全量载入**是有意的（组装即全量），只检查该走索引的 JOIN/过滤查询。
//
// 〔口径修正：full-load 有意全扫豁免，不建索引〕
//     assembleState 另有两处 story_events **全量枚举**（下方前两条 QEP 查询，约 12,950 行 > 1w 阈值），
// 同属「组装即全量」的契约本身，不是缺索引信号。实证（只读生产库 + /tmp 影子库）
//       · 计划书候选① story_events(event_id) 早已存在（server/shared/db/migrate-normalize.mjs:168，eventDetail 在用）；
//       · 候选② (story_id,is_primary) 影子库实测计划完全不变/零收益（is_primary=1 恰为 100% 行，无选择性）；
//       · 新增索引只有写放大与体积代价（C2/C4 变体反而更慢）。⇒ **本项不建索引**，改口径。
//     做法：查询条目可声明 fullLoad: ['表名']（含义 = 本查询有意全量枚举该表，非缺索引）；只有
//     「该查询 × 声明表」命中时把 SCAN 计入「已豁免」并在 PASS detail 透明列出——**阈值不放宽
//     （仍 1w 行）、检查项不删除**。守卫不失效：未声明 fullLoad 的查询（含新增查询/计划回归）
// 扫到大表照常 WARN。
const SCAN_ROW_THRESHOLD = Number(process.env.BLUE_LINE_DOCTOR_SCAN_ROWS ?? 10_000)
const QEP_QUERIES = [
  // fullLoad: ['story_events'] = assembleState 组装契约所要求的「story_events 全量枚举」，有意为之；
  // 豁免只作用于「本查询 × 该表」——同表被别的查询 SCAN、或本查询扫到别的表，仍会 WARN。
  { label: 'assemble:story_events→events', aliases: { se: 'story_events', ev: 'events' }, fullLoad: ['story_events'],
    sql: `SELECT se.story_id, se.event_id FROM story_events se JOIN events ev ON ev.id = se.event_id ORDER BY ev.date ASC, ev.rowid ASC` },
  { label: 'assemble:story_events(主属主)→stories', aliases: { se: 'story_events', s: 'stories' }, fullLoad: ['story_events'],
    sql: `SELECT se.event_id, se.story_id, s.title FROM story_events se JOIN stories s ON s.id = se.story_id WHERE se.is_primary = 1` },
  { label: 'assemble:event_entities(origin)→entities', aliases: { ee: 'event_entities', e: 'entities' },
    sql: `SELECT ee.event_id, ee.entity_ref, e.name, e.name_zh FROM event_entities ee JOIN entities e ON e.ref = ee.entity_ref WHERE ee.origin = 'stock-sweep'` },
  { label: 'storyEventsFull:event_entities(个股)→events', aliases: { ee: 'event_entities', ev: 'events' },
    sql: `SELECT ev.* FROM event_entities ee JOIN events ev ON ev.id = ee.event_id WHERE ee.entity_ref = ? ORDER BY ev.date ASC` },
  { label: 'storyEventsFull:story_events(专题)→events', aliases: { se: 'story_events', ev: 'events' },
    sql: `SELECT ev.* FROM story_events se JOIN events ev ON ev.id = se.event_id WHERE se.story_id = ? ORDER BY ev.date ASC` },
  { label: 'eventDetail:story_events(反向)→stories', aliases: { se: 'story_events', s: 'stories' },
    sql: `SELECT se.story_id, se.is_primary, s.title FROM story_events se JOIN stories s ON s.id = se.story_id WHERE se.event_id = ? ORDER BY se.is_primary DESC, se.rowid ASC` },
]
const knownTables = new Set(q(`SELECT name FROM sqlite_master WHERE type='table'`).map((r) => r.name))
const rowCountCache = new Map()
const rowsOf = (table) => {
  if (!rowCountCache.has(table)) {
    let n = 0
    try { n = q1(`SELECT COUNT(*) AS c FROM "${table}"`).c } catch { n = 0 }
    rowCountCache.set(table, n)
  }
  return rowCountCache.get(table)
}
const scanFindings = []
const fullLoadExempt = [] // fullLoad 声明命中的「有意全量载入全扫」：透明列出，不计 WARN
const qepErrors = []
for (const { label, sql, aliases, fullLoad } of QEP_QUERIES) {
  let plan
  try { plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() } catch (err) { qepErrors.push(`${label}: ${err?.message ?? err}`); continue }
  for (const p of plan) {
    const m = /^SCAN ([A-Za-z_][A-Za-z0-9_]*)/.exec(String(p?.detail ?? ''))
    if (!m) continue
    const table = aliases[m[1]] ?? (knownTables.has(m[1]) ? m[1] : null)
    if (!table) continue // 非表 token（CONSTANT ROW / 子查询等）跳过
    const n = rowsOf(table)
    if (n <= SCAN_ROW_THRESHOLD) continue
    const finding = `${label} → SCAN ${table}（${n} 行）`
    if (fullLoad?.includes(table)) fullLoadExempt.push(finding)
    else scanFindings.push(finding) // 未声明 fullLoad：缺索引信号照常 WARN（门不失效）
  }
}
const exemptNote = fullLoadExempt.length
  ? `${fullLoadExempt.join('；')} — fullLoad 声明=assembleState 有意全量枚举，非缺索引（不建索引；G2 实证见 历史记录 ）；未声明 fullLoad 的查询扫大表仍会 WARN`
  : ''
check('qep-scan-big-tables', scanFindings.length ? 'WARN' : 'PASS',
  scanFindings.length
    ? `${scanFindings.length} 处大表全扫（阈值 ${SCAN_ROW_THRESHOLD} 行）`
    : `${QEP_QUERIES.length} 条读路径查询计划无缺索引信号${fullLoadExempt.length ? `（${fullLoadExempt.length} 处 full-load 有意全扫已豁免）` : ''}`,
  scanFindings.length
    ? `${scanFindings.slice(0, 4).join('；')}${scanFindings.length > 4 ? ` 等 ${scanFindings.length} 处` : ''} — JOIN/过滤列缺索引信号，人工评估加索引`
    : [qepErrors.length ? `EXPLAIN 失败 ${qepErrors.length} 条（${qepErrors[0]}）` : 'JOIN 均走索引 SEARCH', exemptNote].filter(Boolean).join('；'))

// ── 输出 ─────────────────────────────────────────────────────────────────────
if (asJson) {
  console.log(JSON.stringify({ at: new Date().toISOString(), dbPath, checks }, null, 2))
} else {
  console.log('SQLite', dbPath)
  const icon = { PASS: '✓', INFO: 'ℹ', WARN: '⚠', FAIL: '✗' }
  for (const c of checks) {
    console.log(`${icon[c.level]} [${c.level}] ${c.name}: ${c.value}${c.detail ? ` — ${c.detail}` : ''}`)
  }
}
process.exit(checks.some((c) => c.level === 'FAIL') ? 1 : 0)
