// 管理层结构化表态旁路：从现有事件流中抽取关键词命中项，落 management_statements 表。
// 这是第一阶段结构化抽取（事件流）；后续可接入财报/业绩会/公告原文级抽取。
import { readStateFile, nodeDb } from '../../shared/state-store.mjs'
import { readManagementStatements } from '../../shared/db/access.mjs'
import { buildDynamicEntityTerms, linkVerdict, firstOtherCompanyEvidence } from '../process/ticker-entities.mjs'
import { LIMITS } from '../../shared/limits.mjs'
import { DAY_MS } from '../process/util.mjs'
import { STOCK_TOPICS } from '../process/stock-topics.mjs'

const MGMT_RE = /管理层|CEO|首席执行官|首席财务官|董事长|董事局|董事会|总裁|业绩会|电话会|业绩发布会|分析师会|公告|披露|宣布|发布|指引|展望|表示|表态|回购计划|资本配置|资产处置|战略|分红|派息|增持|减持|收购|并购|重组|产能|扩张|投资|将继续|将保留|将退出|将剥离|将出售/
// 日历事实/宏观噪声：不是管理层表态，不能进旁路表。刻意不含 派息|除净|除权——
// 那是 dividend 动作词：曾与 actionsFromText 的 /分红|派息/ 自相矛盾（含"派息"的真实
// 分红宣布先被噪声拒绝 → dividend 规则不可达，实锤收窄）。
const NOISE_RE = /财报日|预计|日历|日报|周报|宏观|指数|加息交易|美元指数|美股|商品日报|发运|到港|行情/
const isManagementText = text => MGMT_RE.test(text) && !NOISE_RE.test(text)

export function actionsFromText(title = '', summary = '') {
  const text = `${title} ${summary}`
  const actions = []
  const rules = [
    ['buyback', /回购|增持/],
    ['divest', /出售|剥离|退出|减持/],
    ['acquire', /收购|并购|投资/],
    ['capex', /产能|扩张|投资/],
    ['dividend', /分红|派息/],
    ['restructure', /重组|战略/],
    ['retain', /将继续|将保留|长期|专注/],
  ]
  for (const [action, re] of rules) if (re.test(text)) actions.push(action)
  // “投资”同时命中 acquire/capex，保留更具体的收购/并购语义，去除重复 capex。
  if (actions.includes('acquire') && actions.includes('capex')) {
    actions.splice(actions.indexOf('capex'), 1)
  }
  return actions
}

// ── 中介角色偏移过滤（FORECAST_MGMT_FILTER，默认关）────────────────────
// 背景（3908.HK预测prompt实拍）：券商类公司的表态旁路把「中介/投行业务」
// 当成管理层表态注入——「聚辰 IPO（中金任保荐人）/东兴证券公告/中邮证券覆盖宏桥」。
// 共同点：声明主体是券商（本公司或他方）、内容是他方公司的中介服务/公告、没有本公司
// 管理层签名。本过滤器只作用于预测注入的读侧（pipeline.pickManagementStatements），
// story.events 与 management_statements 表都不动（事件流展示照旧）。
// 零 LLM / 零网络：白名单 + 实体 metadata.industry + 关键词 + 动态实体词表（linkVerdict）。
//
// 判据（两把刀 + 一条反向豁免，先匹配先返回）：
//      业绩说明会/致辞/年报…）→ 保留——券商自身真实管理表态（如年报董事长致辞）仍应注入。
//   ② 刀一（券商中介业务）：本公司=券商/投行类 且 命中中介角色词 且 点名了他方公司
//      （服务对象：如「中金任保荐人」= 中金是主体、动作对象是聚辰）→ 剔除。
//   ③ 刀二（无签名中介稿）：无管理层签名 且 命中中介角色词 → 剔除。刀一 ⊂ 刀二（签名闸
//      在前），保留刀一只为 reason 可分辨「券商中介」与「无签名中介稿」两类，便于
// 观察剔除构成。
//   ④ 刀二副（他方券商冠名）：标题以他方券商名开头（「东兴证券公告…」挂在被并方页，
//      声明人不是本公司）→ 剔除。
// 已知假阳性面（flag 关时零影响；开臂按试跑设计一页结论表 行判据抽查）：非券商
// 公司标题命中中介词且无签名（如「拟分拆子公司 IPO」、纯治理类「召开临时股东会」）；
// 券商年报致辞类因签名闸在前不受影响。
// 白名单种子：metadata.industry 不可靠的标的（「金融」/null/英文行业缺失）靠它兜底；
// 与 BROKER_INDUSTRY_RE 取并集（实测行业词表覆盖 25 只，漏网的是金融/null 类）。
export const BANK_BROKER_TICKERS = new Set([
  // 券商（A/H）
  '3908.HK', '601995.SS',                                   // 中金公司
  '600030.SS', '6030.HK',                                   // 中信证券
  '601066.SS', '6066.HK',                                   // 中信建投
  '601881.SS', '6881.HK',                                   // 中国银河
  '600837.SS', '6837.HK',                                   // 海通证券
  '601688.SS', '6886.HK',                                   // 华泰证券
  '600999.SS', '6099.HK',                                   // 招商证券
  '601211.SS', '2611.HK',                                   // 国泰海通
  '000776.SZ', '1776.HK',                                   // 广发证券
  '000783.SZ',                                              // 长江证券
  '002736.SZ',                                              // 国信证券
  '600109.SS',                                              // 国金证券
  '601198.SS', '601059.SS', '601696.SS',                    // 东兴/信达/中银证券
  '600958.SS', '3958.HK', '601377.SS', '000166.SZ', '6806.HK',
  '601555.SS', '601878.SS', '002939.SZ', '000728.SZ', '601456.SS', '1456.HK',
  // 银行（承销/财务顾问同属中介面；metadata.industry 多为 Banks-*，靠白名单兜底）
  '601398.SS', '1398.HK', '601939.SS', '939.HK', '601288.SS', '1288.HK',
  '601988.SS', '3988.HK', '600036.SS', '3968.HK', '601328.SS', '3328.HK',
  '600016.SS', '601166.SS', '600000.SS', '000001.SZ', '601818.SS',
  '601998.SS', '0998.HK', '600015.SS', '601169.SS', '601009.SS',
  '002142.SZ', '601658.SS', '601916.SS', '600926.SS',
  // 海外大行/投行（站内已有实体）
  'BAC', 'DB', 'JPM', 'GS', 'MS', 'C', 'WFC', '0005.HK', 'NAB.AX', 'WBC.AX', 'ANZ.AX',
])

const BROKER_INDUSTRY_RE = /Capital Markets|Securities|Investment Banking|Investment Services|券商|证券|投行|投资银行/i

/** 中介角色词：券商/投行对他方公司的服务动作与中介稿特征（判据核心词表）。
 *  含繁体变体（HK 公告标题多为繁体：保薦/承銷/股東會/獨立董事/研報/財務顧問）。 */
export const MGMT_INTERMEDIARY_RE = /保荐|保薦|承销|承銷|财务顾问|財務顧問|独立董事|獨立董事|股东会|股東會|股東大會|配售|覆盖评级|覆蓋評級|研报|研報|首次公开发行|首次公開發行|IPO|首次覆盖|首次覆蓋/
/** 本公司管理层签名：标题或摘要命中即视为本公司真实表态，豁免中介过滤（反向判据）。
 *  含繁体变体；用全文（title+summary）而非仅标题——摘要常写「董事会建议派发…/尚需提交
 * 股东会审议」，只看标题会把分红类真实表态误剔（生产库副本实测）。 */
export const MGMT_SIGNATURE_RE = /董事会|董事會|董事长|董事長|CEO|首席执行官|首席執行官|首席财务官|首席財務官|CFO|总裁|總裁|总经理|總經理|高管|管理层|管理層|董秘|业绩说明会|業績說明會|业绩发布会|業績發佈會|业绩会|業績會|电话会|電話會|分析师会|分析師會|致辞|致辭|年报|年報|年度报告|年度報告|中期报告|中期報告|半年度报告|半年度報告|致股东|致股東/
/** 模板句剔除：分红/回购等自有公告常写「尚需股东会审议/尚待股东大会批准」——这是公司
 * 自身的治理流程，不是中介角色（生产库副本实测：不清掉会把分红类真实表态
 *  误剔）。只从中介词扫描文本里剔除该句式，不改动原文/签名判定。 */
const MGMT_BOILERPLATE_RE = /(尚需|尚待|需|提交|提请|待|将提交|將提交)[^。；]{0,14}(股东会|股東會|股东大会|股東大會)[^。；]{0,10}(审议|批准|通過|通过)/g

function entityIndustryOf(row) {
  try { return String(JSON.parse(row?.metadata ?? '{}')?.industry ?? '') } catch { return '' }
}

/** 券商/投行类实体索引：BANK_BROKER_TICKERS 白名单 ∪ metadata.industry 命中行业词。 */
export function buildBrokerClassIndex(entityRows = []) {
  const out = new Set()
  for (const row of entityRows ?? []) {
    const sym = String(row?.ticker || row?.ref || '').trim().toUpperCase()
    if (!sym) continue
    if (BANK_BROKER_TICKERS.has(sym) || BROKER_INDUSTRY_RE.test(entityIndustryOf(row))) out.add(sym)
  }
  return out
}

/** 归因裁决 + 过滤共用上下文（dict/commodityRefs 与 linkVerdict 同源；brokers 供过滤）。 */
export function buildMgmtGateCtx(db) {
  const rows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases, type, metadata FROM entities`).all()
  return {
    dict: buildDynamicEntityTerms(rows, STOCK_TOPICS),
    commodityRefs: new Set(rows.filter((r) => r.type === 'commodity').map((r) => r.ref)),
    brokers: buildBrokerClassIndex(rows),
  }
}

function ownCompanyTerms(dict, ownSym) {
  return new Set((dict?.[ownSym] ?? []).map((t) => String(t).toLowerCase()))
}

// 文本点名的「他方公司」：排除本公司、商品种子/商品实体、以及同一公司的另一上市地
// （中金 3908.HK/601995.SS 共享名称词，不能当「他方」——否则自家表态也会被刀一误剔）。
function firstOtherCompanyForFilter(dict, ownSym, text, commodityRefs) {
  if (!dict) return null
  return firstOtherCompanyEvidence(dict, ownSym, text, commodityRefs, ownCompanyTerms(dict, ownSym))
}

// 标题冠名的「他方券商」（声明人）：标题前 3 字符内出现他方券商名/别名。用位置而非全句
// 命中——「东兴证券公告…」声明人是东兴；「中金公司换股吸收合并东兴证券获批复」对东兴页
// 而言声明人不是东兴，但标题主体是他方券商，同样不属于东兴管理层的表态。
function firstOtherBrokerDeclarer(dict, ownSym, title, brokers, commodityRefs) {
  if (!dict || !brokers?.size || !title) return null
  const ownUpper = String(ownSym ?? '').toUpperCase()
  const ownTerms = ownCompanyTerms(dict, ownSym)
  for (const sym of brokers) {
    if (String(sym).toUpperCase() === ownUpper) continue
    if (commodityRefs?.has(sym)) continue
    const terms = dict[sym] ?? []
    if (!terms.length) continue
    if (terms.some((t) => ownTerms.has(String(t).toLowerCase()))) continue
    for (const term of terms) {
      const idx = String(title).indexOf(term)
      if (idx >= 0 && idx <= 2) return sym
    }
  }
  return null
}

/** 纯函数：一行候选表态是否为「中介/投行业务稿」。返回 { exclude, reason, detail }。
 *  只在 FORECAST_MGMT_FILTER=1 时由 pipeline.pickManagementStatements 调用；flag 关时
 *  本函数不参与任何路径，注入面与改动前逐字节一致（离线断言 test-management-filter.mjs）。 */
export function mgmtIntermediaryVerdict({ ticker, title = '', summary = '', brokers = null, dict = null, commodityRefs = null } = {}) {
  const sym = String(ticker ?? '').toUpperCase()
  const headline = String(title ?? '')
  const text = `${headline} ${summary ?? ''}`
  // ① 反向豁免：本公司管理层签名（标题或摘要命中；券商自身真实表态仍应入，如年报董事长致辞）。
  if (MGMT_SIGNATURE_RE.test(text)) return { exclude: false, reason: 'signature' }
  const intermediary = MGMT_INTERMEDIARY_RE.test(text.replace(MGMT_BOILERPLATE_RE, ''))
  // ② 刀一：本公司是券商/投行 且 中介业务 且 服务对象是他方公司。
  if (intermediary && brokers?.has(sym)) {
    const other = firstOtherCompanyForFilter(dict, sym, text, commodityRefs)
    if (other) return { exclude: true, reason: 'broker-intermediary', detail: other }
  }
  // ③ 刀二：无签名 + 中介词。
  if (intermediary) return { exclude: true, reason: 'intermediary-no-signature' }
  // ④ 刀二副：标题冠名他方券商（声明人不是本公司）。
  const declarer = firstOtherBrokerDeclarer(dict, sym, headline, brokers, commodityRefs)
  if (declarer) return { exclude: true, reason: 'other-broker-declarer', detail: declarer }
  return { exclude: false, reason: '' }
}

// 对事件的全部 tickers 逐家生成行（不再只取tickers[0]）。
// tickers 先去空、去重（大小写归一），id 带 ticker 保持幂等。
// 返回行数组（被 MGMT_RE/NOISE_RE/日期闸过滤时为空数组）。
// gateCtx（可选，{ dict, commodityRefs }，由 syncManagementStatementsFromEvents 构建，
// 与写路径 linkVerdict 同源）：归因主体裁决——文本点名其他公司且未点名本行 ticker
// 对应公司名/别名/代码的行跳过（中信股份挂中信证券保荐稿类跨主体噪声，trader-）。
// 无 gateCtx 时闸静默关闭（离线单测兼容）。注意：「无任何公司证据」的研报/宏观式
// quote（如券商点评挂 BHP）不在本闸拦截范围——需要券商名词典（审计建议 5，可选）。
export function extractStatementsFromEvent(ev, story, gateCtx = null) {
  const text = `${ev?.title ?? ''} ${ev?.summary ?? ''}`
  if (!isManagementText(text)) return []
  let tickers = [...new Set(
    (ev?.tickers ?? (story?.tickers ?? []))
      .map((t) => (typeof t === 'string' ? t.trim().toUpperCase() : ''))
      .filter(Boolean),
  )]
  if (!tickers.length) return []
  const date = String(ev?.date ?? '').slice(0, 10)
  const today = new Date().toISOString().slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2}/.test(date) && date.slice(0, 10) > today) return []
  const actions = actionsFromText(ev?.title ?? '', ev?.summary ?? '')
  // 收购/剥离/重组/资本开支类动作只保留近 90 天，更早的历史动作不应冒充“当前表态”。
  const needsRecent = actions.some((a) => ['acquire', 'divest', 'restructure', 'capex'].includes(a))
  if (needsRecent && /^\d{4}-\d{2}-\d{2}/.test(date)) {
    const dateMs = +new Date(`${date.slice(0, 10)}T00:00:00Z`)
    if (Number.isFinite(dateMs) && dateMs < Date.now() - 90 * 86400000) return []
  }
  // 归因主体裁决（trader-）：最后一道闸，只在有 gateCtx 时启用。
  // 文本点名其他公司且未点名本行 ticker 对应公司名/别名/代码 → 跳过该行
  // （中信股份挂中信证券保荐稿类跨主体噪声）。「无任何公司证据」的研报/宏观式
  // quote（如券商点评挂 BHP.AX）不在本闸范围——需券商名词典（审计建议 5，可选）。
  if (gateCtx?.dict) {
    tickers = tickers.filter((ticker) => {
      if (linkVerdict(gateCtx.dict, ticker, text) === 'evidence') return true
      const other = firstOtherCompanyEvidence(gateCtx.dict, ticker, text, gateCtx.commodityRefs)
      if (other) {
        console.log(`[mgmt] 归因拦截：${ticker} 行跳过（文本主体为他司 ${other}）——"${String(ev?.title ?? '').slice(0, 60)}"`)
        return false
      }
      return true
    })
    if (!tickers.length) return []
  }
  return tickers.map((ticker) => ({
    id: `mgmt-${ev?.id}-${ticker}`,
    ticker,
    date: /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null,
    sourceType: 'event',
    sourceTitle: ev?.title ?? '',
    quote: String(ev?.title ?? '').slice(0, 160),
    summary: String(ev?.summary ?? '').slice(0, 300),
    actions,
  }))
}

// ── 重建的分段提交（单）────────────────────────────
// 旧实现是**单个 BEGIN IMMEDIATE 长事务**：DELETE 全部 event 行 + 逐行 upsert 25k 次。
// 库副本实测 rebuild 13.7s、其中**主库写锁被独占 11.4s**（外部探针 5ms 一次
// BEGIN IMMEDIATE 测到的最大 busy 窗口；旧报告在更小的库上是 9.4s）。
// busy_timeout 已于降到 5000 ⇒ 这 5s+ 的窗口里 web 进程的**纯写**
// （task_queue 认领/收尾、行情写、cron 写回）会等满 5s 后直接失败；POST /api/state
// 则更快失败（persistState 的读快照升级写不吃 busy handler）。这是本次要消掉的残留冻结源。
//
// 新形状（**不再长时间持有主库写锁**）：
//   ① 暂存：把「按当前 state 重新抽取」的全部结果写进**连接级 TEMP 表**（无索引、无
//      主库页），每 batchSize 行 COMMIT 一次。TEMP 库是连接私有的：写它不需要主库写锁
//      （实测 staging 全程 10.7s 内主库 busy 窗口 = 0；只写 temp 的 BEGIN 是 deferred，
//      不碰主库页就不会升级成 RESERVED）。进程被 kill ⇒ TEMP 表随连接消失，主表一个
//      字节都没动 ⇒ 天然可重入（下次运行从 DROP/CREATE 重来）。
//   ② 交换：把暂存结果与主表现存 event 行做 delta（insert/update/delete），在**一次
//      BEGIN IMMEDIATE … COMMIT** 里应用。只写真正变化的行（日更通常几十~几百行），
//      实测持锁 4~7ms；事务失败 ⇒ ROLLBACK，主表仍是上一份完整数据（不留半套）。
//   ③ 语义：最终表内容 = 「按当前 state 全量重建」的结果（与旧实现逐字段一致；只有
//      updated_at 不同——未变化行保持上次重建的时间，不再被无意义地重写一遍；
//      created_at 对既有行保持首次插入时间，与旧 ON CONFLICT DO UPDATE 语义一致）。
// 注：为什么 batch 用 BEGIN 而不是 BEGIN IMMEDIATE —— IMMEDIATE 会**立刻**抢主库写锁，
// 正是本改动要避免的；这里的分段提交目的只是「别让一个事务横跨整个重建」，两者不冲突。
const MGMT_STAGE_TABLE = 'mgmt_stage_event'
const MGMT_STAGE_COLUMNS = 'id, ticker, date, source_type, source_title, quote, summary, actions, url, created_at, updated_at'

/** @param {{windowDays?: number, batchSize?: number}} opts */
export function syncManagementStatementsFromEvents({ windowDays = 365, batchSize = 5000 } = {}) {
  const state = readStateFile()
  const db = nodeDb()
  // 归因主体裁决字典（trader-）：与写路径 persistState 的
  // tickerDict 同源（entities 表 + 种子 + 白名单名）；构建失败 → 闸静默降级为不拦截
  // （抽取照旧，不因裁决字典故障丢管理层表态行）。
  let gateCtx = null
  try {
    gateCtx = buildMgmtGateCtx(db)
  } catch (err) {
    console.log(`[mgmt] 归因裁决字典构建失败（静默放行）：${err?.message ?? err}`)
  }
  // ── ① 暂存（TEMP，不占主库写锁；每 batchSize 行提交一次）──
  db.exec(`DROP TABLE IF EXISTS temp.${MGMT_STAGE_TABLE}`)
  db.exec(`CREATE TEMP TABLE ${MGMT_STAGE_TABLE} (
    id           TEXT PRIMARY KEY,
    ticker       TEXT NOT NULL,
    date         TEXT,
    source_type  TEXT NOT NULL DEFAULT 'event',
    source_title TEXT,
    quote        TEXT,
    summary      TEXT,
    actions      TEXT NOT NULL DEFAULT '[]',
    url          TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  ) WITHOUT ROWID`)
  const stageInsert = db.prepare(`
    INSERT INTO temp.${MGMT_STAGE_TABLE} (${MGMT_STAGE_COLUMNS})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      date=excluded.date,
      source_type=excluded.source_type,
      source_title=excluded.source_title,
      quote=excluded.quote,
      summary=excluded.summary,
      actions=excluded.actions,
      url=excluded.url,
      updated_at=excluded.updated_at
  `)
  const nowIso = new Date().toISOString()
  const cutoff = Date.now() - windowDays * 86400000
  const batchEvery = Math.max(1, Number(batchSize) || 5000)
  let added = 0
  let pending = 0
  db.exec('BEGIN')
  try {
    for (const story of state.stories ?? []) {
      for (const ev of story.events ?? []) {
        const dateMs = +new Date(String(ev?.date ?? '').slice(0, 10))
        if (!Number.isFinite(dateMs) || dateMs < cutoff) continue
        const rows = extractStatementsFromEvent(ev, story, gateCtx)
        for (const row of rows) {
          stageInsert.run(
            row.id,
            row.ticker,
            row.date ?? null,
            row.sourceType ?? 'event',
            row.sourceTitle ?? null,
            row.quote ?? null,
            row.summary ?? null,
            JSON.stringify(Array.isArray(row.actions) ? row.actions : []),
            row.url ?? null,
            nowIso,
            nowIso,
          )
          added++
          if (++pending >= batchEvery) {
            db.exec('COMMIT')
            db.exec('BEGIN')
            pending = 0
          }
        }
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    // 主表一个字节都没动（TEMP 只在连接内）：回滚 + 清掉暂存表，错误照抛给 worker 的
    // try/catch（worker.mjs 记日志、下一轮重来）。DROP 失败也不掩盖原始错误。
    try { db.exec('ROLLBACK') } catch { /* 回滚失败仅说明连接已坏，原错误照抛 */ }
    try { db.exec(`DROP TABLE IF EXISTS temp.${MGMT_STAGE_TABLE}`) } catch { /* 清理失败不掩盖原始错误 */ }
    throw err
  }

  // ── ② delta + 原子交换 ──
  // 读两份快照（都在主库写锁之外）。并发的写者只有 announcement sync，它不碰
  // source_type='event' 行；本函数有 running 闸，同进程不会重入。
  let stageRows
  let mainRows
  try {
    stageRows = db.prepare(`SELECT ${MGMT_STAGE_COLUMNS} FROM temp.${MGMT_STAGE_TABLE}`).all()
    mainRows = db.prepare(`SELECT ${MGMT_STAGE_COLUMNS} FROM management_statements WHERE source_type='event'`).all()
  } finally {
    db.exec(`DROP TABLE IF EXISTS temp.${MGMT_STAGE_TABLE}`)
  }
  const mainById = new Map(mainRows.map((r) => [r.id, r]))
  const stageIds = new Set()
  const toInsert = []
  const toUpdate = []
  for (const r of stageRows) {
    stageIds.add(r.id)
    const cur = mainById.get(r.id)
    if (!cur) { toInsert.push(r); continue }
    if (cur.ticker !== r.ticker || cur.date !== r.date || cur.source_type !== r.source_type
      || cur.source_title !== r.source_title || cur.quote !== r.quote || cur.summary !== r.summary
      || cur.actions !== r.actions || cur.url !== r.url) toUpdate.push(r)
  }
  const toDelete = mainRows.filter((r) => !stageIds.has(r.id))
  const delta = { inserted: toInsert.length, updated: toUpdate.length, deleted: toDelete.length }
  // swapMs = 「BEGIN IMMEDIATE 拿到主库写锁 → COMMIT 释放」的墙钟时长，也就是**真正持锁**
  // （或等锁）的窗口。此后随返回值上报，供 worker/巡检消费（现状：worker.mjs 只打印
  // res.added；把 swapMs 落日志/健康面需改 worker.mjs，不在本次允许的文件范围内）。
  // 判据：真实持锁应稳定在个位数~几十 ms（空表一次插 17,333 行实测 110ms）；若见秒级，
  // 说明库/机器异常或 delta 退化，需要查。
  let swapMs = 0
  if (delta.inserted || delta.updated || delta.deleted) {
    const swapIso = new Date().toISOString()
    const swapStart = performance.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      const del = db.prepare(`DELETE FROM management_statements WHERE id=? AND source_type='event'`)
      for (const r of toDelete) del.run(r.id)
      const upd = db.prepare(`
        UPDATE management_statements
        SET ticker=?, date=?, source_type=?, source_title=?, quote=?, summary=?, actions=?, url=?, updated_at=?
        WHERE id=? AND source_type='event'`)
      for (const r of toUpdate) {
        upd.run(r.ticker, r.date, r.source_type, r.source_title, r.quote, r.summary, r.actions, r.url, swapIso, r.id)
      }
      const ins = db.prepare(`
        INSERT INTO management_statements (${MGMT_STAGE_COLUMNS})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const r of toInsert) {
        ins.run(r.id, r.ticker, r.date, r.source_type, r.source_title, r.quote, r.summary, r.actions, r.url, r.created_at, swapIso)
      }
      db.exec('COMMIT')
      swapMs = +(performance.now() - swapStart).toFixed(1)
    } catch (err) {
      swapMs = +(performance.now() - swapStart).toFixed(1)
      try { db.exec('ROLLBACK') } catch { /* 回滚失败仅说明连接已坏，原错误照抛 */ }
      throw err
    }
  }
  return { added, staged: stageRows.length, swapMs, ...delta }
}

export { readManagementStatements }

// Rows arrive newest first. Keep repeated actions outside the deduplication window.
// An undated announcement matches any date for the same ticker and action set.
export function dedupeManagementStatements(rows, withinDays = 3) {
  const datesByAction = new Map()
  const windowMs = withinDays * DAY_MS
  const kept = []
  for (const r of rows ?? []) {
    const actions = Array.isArray(r?.actions) ? r.actions.slice().sort().join(',') : ''
    const key = `${String(r?.ticker ?? '').toUpperCase()}|${actions}`
    const date = String(r?.date ?? '').slice(0, 10)
    const ts = /^\d{4}-\d{2}-\d{2}$/.test(date) ? +new Date(`${date}T00:00:00Z`) : NaN
    const dates = datesByAction.get(key) ?? []
    if (dates.some(t => !Number.isFinite(t) || !Number.isFinite(ts) || Math.abs(t - ts) <= windowMs)) continue
    dates.push(ts)
    datesByAction.set(key, dates)
    kept.push(r)
  }
  return kept
}

// ASX announcement pages give headline-only evidence. Rank full-text rows first.
const ASX_HOST_RE = /(^|\.)asx\.com\.au$/i
export function mgmtRowGrade(r) {
  if (r?.sourceType !== 'announcement') return 'full'
  const u = String(r?.url ?? '')
  if (!u) return 'full'
  try { return ASX_HOST_RE.test(new URL(u).hostname) ? 'title-only' : 'full' } catch { return 'full' }
}
// 纯函数：读侧行 → 排序降权 + 标注 + 截断（供 pickManagementStatements 与离线单测）。
// 稳定排序：同级内保持输入顺序（即 dedupe 输出的 date DESC 序）。
export function gradeAndRankManagementRows(rows, max = 3) {
  return (rows ?? [])
    .map((r) => ({ r, grade: mgmtRowGrade(r) }))
    .sort((a, b) => (a.grade === 'title-only' ? 1 : 0) - (b.grade === 'title-only' ? 1 : 0))
    .slice(0, max)
    .map(({ r, grade }) => ({
      date: r?.date ?? '',
      title: `${grade === 'title-only' ? '[标题级] ' : ''}${r?.quote || r?.summary || ''}`.slice(0, 160),
      summary: r?.summary ?? '',
      sourceGrade: grade,
    }))
}
// 管理层表态：优先读 management_statements 旁路表（结构化），无表项时回退事件流关键词。
// export 供离线单测直测（scripts/test-management-filter.mjs 的 off/on 两臂）。
export function pickManagementStatements(events, today, ticker = null, windowDays = 180) {
  const todayStr = String(today ?? '').slice(0, 10)
  // 只在组装预测时过滤中介稿，保留原始事件和表态记录。
  let filterCtx = null
  if (LIMITS.forecast.mgmtFilter && ticker) {
    try {
      filterCtx = buildMgmtGateCtx(nodeDb())
    } catch (err) {
      console.log(`[mgmt-filter] 过滤字典构建失败（本次不过滤）：${err?.message ?? err}`)
    }
  }
  const isIntermediaryRow = (title, summary) => {
    if (!filterCtx) return false
    const v = mgmtIntermediaryVerdict({ ticker, title, summary, ...filterCtx })
    if (v.exclude) console.log(`[mgmt-filter] 中介稿剔除（${v.reason}${v.detail ? `:${v.detail}` : ''}）${ticker}：${String(title ?? '').slice(0, 60)}`)
    return v.exclude
  }
  if (ticker) {
    try {
      const rows = readManagementStatements(nodeDb(), ticker, 8)
        .filter((r) => (!r.date || r.date <= todayStr) && !NOISE_RE.test(`${r.quote ?? ''} ${r.summary ?? ''}`))
        .filter((r) => !isIntermediaryRow(r.quote ?? '', r.summary ?? ''))
      if (rows.length) return gradeAndRankManagementRows(dedupeManagementStatements(rows))
    } catch { /* 旁路表不可用则回退事件流 */ }
  }
  const end = +new Date(`${todayStr}T00:00:00Z`)
  const cutoff = end - windowDays * DAY_MS
  return [...events]
    .filter((ev) => {
      const text = `${ev?.title ?? ''} ${ev?.summary ?? ''}`
      const d = String(ev?.date ?? '').slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false
      const t = +new Date(`${d}T00:00:00Z`)
      if (!Number.isFinite(t) || t < cutoff || t > end) return false
      if (!isManagementText(text)) return false
      return !isIntermediaryRow(ev?.title ?? '', ev?.summary ?? '')
    })
    .sort((a, b) => +new Date(b.date) - +new Date(a.date))
    .slice(0, 3)
}
