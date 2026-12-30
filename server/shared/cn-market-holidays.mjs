// CN（沪/深）休市表 —— 本地权威日历。
//
// 什么有这张表：EODHD 的 CN 交易日历实测只到 （SHG 8 条）+
// （SHE 1 条），中秋/国庆全缺 → 「非交易日闸」（pipeline.mjs nonTradingDayOf）对 CN
// 多数时候不命中而 fail-open 照常探测。代价实测 ≈ 10k calls/非交易日（收盘探测
// 17轮×299 + eodLive 16×299），2026 剩余 6 个 CN 假日工作日 ≈ 6 万 calls。
//
// 真源 = 交易所年度公告（沪深北同日发布，日期一致）：**只放周一至周五**（周末由
// nonTradingDayOf 的 IANA 本地星期判据管，两级判据不重叠）。本表是 EODHD 日历的
// **补充源**（OR 语义：任一命中即休市），不是替换。年中可能有补充公告（
// 上交所另发〔2026〕12号讲劳动节）——表以「年份 → 日期数组」存，**加行即可**。
//
// ⚠ 纪律（要求逐条）：
//   · 每条目必须带年份 + 文号 + URL + 摘录日（见 CN_MARKET_HOLIDAY_SOURCES）；
//   · 缺当年数据 = 空集 → fail-open 照常探测（与既有闸同向，绝不用「猜的日期」兜底）；
//   · 失效方向只防「缺数据」，不防「错数据」——所以**只收交易所公告原文列出的日期**，
//     不做任何推导（调休上班的周末照常是周末，本表不收）；
//   · 漂移防线：scripts/check-cn-market-holidays.mjs（对第三方 holiday-cn JSON 只出
//     差异报告、绝不写表）+ scripts/test-cn-market-holidays.mjs 的「12-15 后缺下一年
//     → 测试红」+ runServerCron 每日维护区的一天一行告警（防 fail-open 静默整年）。
//
// 维护节奏：每年 11-12 月国务院办公厅发通知、沪深北交易所同步发休市安排公告后，
// 摘录「周一至周五的休市日」加进 CN_MARKET_HOLIDAY_TABLE，跑一次核对脚本再提交。

/** 年份 → 交易日休市日（'YYYY-MM-DD'，只含周一至周五）。缺年 = 无数据（fail-open）。 */
export const CN_MARKET_HOLIDAY_TABLE = {
  2027: [
    '2027-01-01',
    '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12',
    '2027-04-05',
    '2027-05-03', '2027-05-04', '2027-05-05',
    '2027-06-09',
    '2027-09-15',
    '2027-10-01', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
  ],
  2026: [
    '2026-01-01', '2026-01-02', // 元旦（01-03 周六、01-04 周日为周末）
    '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23', // 春节（02-14/02-15/02-21/02-22/02-28 为周末）
    '2026-04-06', // 清明（04-04 周六、04-05 周日）
    '2026-05-01', '2026-05-04', '2026-05-05', // 劳动节（05-02/05-03 为周末）
    '2026-06-19', // 端午（06-20 周六、06-21 周日）
    '2026-09-25', // 中秋（09-26 周六、09-27 周日）——EODHD 缺此日，本表主目标之一
    '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07', // 国庆（10-03 周六、10-04 周日）——同上
  ],
}

/** 年份 → 来源标注（文号 + URL + 发布日 + 摘录日；摘录人 = 本岗）。 */
export const CN_MARKET_HOLIDAY_SOURCES = {
  2027: {
    id: '证监办发〔2026〕105号（交易所通知所引）',
    title: '2027年部分节假日休市安排',
    url: 'https://www.stcn.com/article/detail/4393333.html',
    issuer: '沪深北交易所（证券时报转引）',
    publishedAt: '2026-12-23',
    supplement: 'https://www.cls.cn/detail/2570486',
    excerptedAt: '2026-12-24',
    note: '仅收交易所通知列出的工作日，周末由市场本地星期判据覆盖',
  },
  2026: {
    id: '上证公告〔2025〕45号',
    title: '关于上海证券交易所2026年部分节假日休市安排的通知',
    url: 'http://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml',
    issuer: '上海证券交易所（沪深北同日发布，日期一致）',
    publishedAt: '2025-12-22',
    upstream: 'https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm', // 国办发明电〔2025〕7号（放假安排上游）
    supplement: '上证公告〔2026〕12号（2026-04-23，劳动节专项，日期与本表一致）',
    excerptedAt: '2026-09-11',
    note: '只录周一至周五的休市日；周末与调休上班的周末工作日（01-04、02-14、02-28、05-09、09-20、10-10）不录——A 股周末恒休市，由本地星期判据覆盖',
  },
}

/**
 * 某年的休市日集合。返回 null = **该年无数据**（调用方 fail-open，绝不回退到别的年份）。
 * 返回 { dates: Set<string>, source: object }。
 */
export function cnMarketHolidayFor(year) {
  const dates = CN_MARKET_HOLIDAY_TABLE[year]
  if (!Array.isArray(dates) || !dates.length) return null
  return { dates: new Set(dates), source: CN_MARKET_HOLIDAY_SOURCES[year] ?? null }
}

/**
 * CN 市场专用：dayStr（'YYYY-MM-DD'，市场本地日）是否是本地表登记的工作日休市日。
 * 返回 'cn-table' | null。**只认 CN**（沪/深/北同表；HK/AX 不适用本表——它们的日历
 * 覆盖良好且休市日规则不同）。调用方须自行保证 dayStr 来自 Asia/Shanghai 本地日。
 * 开关：LIMITS.marketSync.cnHolidayTable（调用点判定，本函数不读 LIMITS，保持纯函数）。
 */
export function cnMarketHolidayOf(marketKey, dayStr) {
  if (String(marketKey).toUpperCase() !== 'CN') return null
  const y = String(dayStr).slice(0, 4)
  const t = cnMarketHolidayFor(y)
  return t && t.dates.has(String(dayStr)) ? 'cn-table' : null
}

/**
 * 表过期哨兵（防静默，最重要的一条）：fail-open 的设计会让「表过期」安静地
 * 持续一整年——2026 缺国庆 = 6 万 calls 量级白烧，且没有任何症状。
 * 判据：市场本地日 ≥ 当年 12-15 时，**必须**已有次年表；否则返回告警文案（否则 null）。
 * 由 (a) scripts/test-cn-market-holidays.mjs 在测试里判红、(b) runServerCron 每日维护区
 * 一天一行日志 + 告警 webhook 消费。
 */
export function cnHolidayTableStaleness(now = new Date(), { warnFromMonthDay = '12-15', lookup = cnMarketHolidayFor } = {}) {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  const year = Number(ymd.slice(0, 4))
  const mmdd = ymd.slice(5)
  if (!lookup(year)) return `CN 休市表缺 ${year} 年，请更新 server/shared/cn-market-holidays.mjs`
  if (mmdd < warnFromMonthDay) return null
  const next = year + 1
  if (lookup(next)) return null
  return `CN 休市表缺 ${next} 年（${ymd} 已过 ${warnFromMonthDay}）：` +
    `沪深北通常 11-12 月发布次年休市安排，请摘录进 server/shared/cn-market-holidays.mjs 的 CN_MARKET_HOLIDAY_TABLE ` +
    `（真源见同文件 CN_MARKET_HOLIDAY_SOURCES；缺表期间 CN 非交易日闸会 fail-open 照常探测，实测 ≈10k calls/日白烧）`
}
