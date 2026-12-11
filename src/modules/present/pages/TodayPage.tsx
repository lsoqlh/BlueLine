import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import type { NewsEvent } from '@/types/news'
import { useNews } from '@/modules/present/store/newsStore'
import TerminalShell from '@/modules/present/components/terminal/TerminalShell'
import NewsEntryLink from '@/modules/present/components/NewsEntryLink'
import MacroCalendarStrip from '@/modules/present/components/terminal/MacroCalendarStrip'
import { isDataInjectSource, SourceChip } from '@/modules/present/components/chips'
import { getSource } from '@/data/mockData'
import { cn } from '@/modules/present/lib/utils'
import { fmtDate, fmtDateMD } from '@/modules/present/lib/dates'
import { stripSrvText } from '@/modules/present/lib/cleanText'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
// 宏观/完整模式词表单一出处：页面不写字面量，旧词回潮由 拦。
import { fmt, pick, TODAY_COPY } from '../../../../server/modules/present/product-copy.mjs'
import { stockCategoryOf } from '@/modules/present/components/terminal/terminalData'
import { fetchReminders, getStoredAccountHash, type ReminderItem } from '@/modules/present/lib/api'
// 今日市场环境：打开先看「今天是什么环境」再读预测——
// 分析结论是读者与模型此前都看不见分母端（利率/美元），而环境决定了预测该怎么读。
import RegimeBoard from '@/modules/present/components/RegimeBoard'
// 板块层：挂在环境之下、个股预测之前——阅读顺序 = 环境 → 结构 → 个股
// （同一轮下跌先定性环境，再看落在哪些板块，最后才读单只标的的预测）。自足组件直接挂载
import SectorBoard from '@/modules/present/components/SectorBoard'
import { CONF_COLOR, CONF_LABEL, CONF_TITLE_NOTE, extractPending, heroConfidence, isTruncatedRationale, RATIONALE_COLLAPSE_TITLE, RATIONALE_EXPAND_TITLE, RATIONALE_EXPAND_TITLE_TRUNCATED, RATIONALE_TRUNCATED_MARK, type PendingItem } from '@/modules/present/lib/predictions-ui'
import {
  collectEvidenceIds,
  collectFeedUpdatesFromApi,
  FEED_PRED_MAX,
  FEED_PRED_PAGE,
  FEED_UPDATES_MAX,
  feedDueText,
  feedLocalDay,
  feedTimeOf,
  sortFeedPredictions,
  storyDisplayName,
  storyUrlOf,
  tickerUrlOf,
  type FeedApiItem,
  type FeedUpdateRow,
} from '@/modules/present/lib/feed'

/**
 * 「今日」全站 feed 页（md 推荐形态）：
 * 单列三组——①「今日主预测」hero 价值池序 top-1（brass 线框）→ ②「全站预测」第 2 名起
 * （价值优先序 + 展示进度计数 + 增量「查看更多」，见 FEED_PRED_MAX 注释）→
 * ③「今日动态」近 48h 跨专题更新流（日分段 + W-A 置顶 + 突发徽章）。
 * ⚠ 组头措辞（去伪量化修订）：列表序的**首闸是价值池
 * （valueTotal≥6，+10M 压过池外）**，池内次序由价值分承担（feedValueScore，src/modules/present/lib/feed.ts）——
 * 两处组头曾写「按把握度排序」，与实现不符（实测实报：全站最有把握的 300308.SZ 70% 在 /today
 * 排、在 /forecast 排）。现措辞 =「高价值优先、同档按价值分」（「价值分」是排序口径的
 * 用户词，不冒充概率/把握度）；不用「价值池」字样（verify-ui F15 黑话零命中，内部术语不进可见文字）。
 *
 * 数据 = NewsProvider 已水合的 /api/state 派生视图：零新请求、零新写。
 * storySignature 红线：本页只读，不调任何 mutate（updateStory/updateEvent/togglePin/
 * persistNow 一律不碰），聚合不回传、不改变 state。
 * 承接口径：extractPending（全站唯一展示口径源）→ feedValueScore 重建序（feed.ts）。
 * 入口：TopNav「今日」+ /today 路由（落地终端不动；游客可读，URL 即分享锚点）。 */
export default function TodayPage() {
  const { stories } = useNews()
  // 只读派生（useMemo 纯计算）：挂载/轮询更新时重算，零请求零写。
  const pending = useMemo(() => extractPending(stories), [stories])
  const order = useMemo(() => sortFeedPredictions(pending), [pending])
  const hero = order[0] ?? null
  const evidenceIds = useMemo(() => collectEvidenceIds(stories), [stories])
  // ★ -b：组③ 更新流改走服务端 `GET /api/feed`（a 已落地的跨 story 事件口）。
  // 为什么必须换源：`/api/state` 的列表不再下发 `stories[].events` ⇒ 原来"扫全站 events"的实现
  // 恒返回空（页面会显示「近 48 小时暂无新动态」这种**假陈述**）。
  // ⚠ 只换**更新流**这一半：组①②（今日主预测 + 全站预测）继续吃 `/api/state` 的 `forecast`，
  // 比较器 `sortFeedPredictions`/`extractPending` **零改动**（迁移方案 (c)/
  // 预测组改走 `/api/v2/stories` 是后续迁移动作，本次不搬比较器）。
  const [reminders, setReminders] = useState<ReminderItem[]>([])
  useEffect(() => {
    const account = getStoredAccountHash()
    if (!account) return
    let alive = true
    fetchReminders().then((r) => { if (alive) setReminders(r.items ?? []) }).catch(() => { /* 未登录/网络失败不打扰今日页 */ })
    return () => { alive = false }
  }, [])
  const [feedItems, setFeedItems] = useState<FeedApiItem[]>([])
  const [feedPhase, setFeedPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        // 渲染硬顶 200 行 ⇒ 一页取满（服务端 limit 上限 = FEED_UPDATES_MAX 同值）。
        const res = await fetch(`/api/feed?window=48h&limit=${FEED_UPDATES_MAX}`)
        if (!res.ok) throw new Error(`GET /api/feed → ${res.status}`)
        const body = (await res.json()) as { items?: FeedApiItem[] }
        if (cancelled) return
        setFeedItems(Array.isArray(body.items) ? body.items : [])
        setFeedPhase('ready')
      } catch {
        if (!cancelled) setFeedPhase('error') // 外显失败态；绝不静默显示"暂无新动态"
      }
    }
    void load()
    return () => { cancelled = true }
  }, [])
  const days = useMemo(() => collectFeedUpdatesFromApi(feedItems, evidenceIds), [feedItems, evidenceIds])
  // 首屏先回答「今天发生了什么」。只取 feed 前 3 条（服务端已按时间倒序 +
  // 宏观可见性/内容闸过滤），不另造新闻判断；feed 未就绪时显式 loading/error。
  const topNews = useMemo(() => feedItems.slice(0, 3), [feedItems])
  // 「查看更多」内存分页（top-N + 增量展开；硬顶 FEED_PRED_MAX——会话局部态不写 URL）
  const [predLimit, setPredLimit] = useState(FEED_PRED_PAGE)
  const groupList = order.slice(1, FEED_PRED_MAX + 1) // 第 1 名已见今日主预测卡，组内不重复渲染
  const visible = groupList.slice(0, Math.min(predLimit, groupList.length))
  // 组头诚实计数：shown = 页面当前实际渲染的预测卡（hero 1 + 组内已展开数），
  // total = 全站待验证预测总数——「价值池全序」对 973 条纯小样本切片排序，不实陈述已删。
  const totalCount = order.length
  const shownCount = (hero ? 1 : 0) + visible.length
  // 实体守卫：kind='stock' 的 story 即实体视图（assembleState 只发 tracked 实体）
  // 集合外的 ticker 站点无档案（点进终端=「未找到」落差）→ 卡不落链接、标「暂无详情页」
  const knownTickers = useMemo(() => {
    const set = new Set<string>()
    for (const s of stories) if (s.kind === 'stock') for (const t of s.tickers ?? []) set.add(t.toUpperCase())
    return set
  }, [stories])

  // 常量 scrollKey：数据派生 key（hero.id-updateTotal）随 60s 轮询漂移
  // 会在阅读「今日动态」中途把用户滚回顶部；本页唯一会话态「查看更多」不写 URL、
  // 无 URL 驱动状态需复位——取消数据派生，读中不回滚。
  return (
    <TerminalShell
      title="今日事件与更新流"
      /* macro：首屏承诺只讲「事件 + 快讯」，不出现市场/行情/涨跌（红线）；
 预测已降级为可选分析层，副题不再以判断为主语（定位调整）。 */
      sub="今日事件与更新流：近 48 小时事件与快讯；预测仅为可选分析层，是历史判断的留痕与裁决记录，不构成投资建议"
      scrollKey="today"
    >
      <div className="mx-auto w-full max-w-4xl px-4 py-3 xl:max-w-6xl">
        <div className="xl:relative">
        {reminders.length > 0 && (
          <div data-block="today-reminders" className="mb-3 flex flex-wrap items-center justify-between gap-2 border border-brass/40 bg-brass/5 px-2.5 py-1.5 text-[12px] text-ink">
            <span>未来 7 天有 <strong className="text-brass">{reminders.length}</strong> 条关注预测到期</span>
            {/* macro：`/watchlist` 已软下线 ⇒ 到期裁决入口改分析账本（事件账本） */}
            <Link
              to={MACRO_MODE ? '/forecast' : '/watchlist'}
              className="text-blue underline decoration-rule underline-offset-2 hover:decoration-blue"
            >
              到期回来看裁决 →
            </Link>
          </div>
        )}
        {/* ① 今日主预测：hero 全序 top-1（brass 线框；无 pending 时整槽不渲染——空态归②）。
 ★ 首屏错位修复（「/today 停止叠模块，只修首屏错位」）：
 副标题承诺「打开先看：全站最有把握的预测 + 近 48 小时全站动态」，而原顺序是
 RegimeBoard → SectorBoard → hero——第一屏第一块是市场环境，与承诺不符。
 本次把 hero **提到第一块**（环境/板块各让一位，模块一个不增不减、顺序外零改动），
 让「打开先看」落回预测。原「环境→结构→个股」的阅读理由由下方注释保留：
 环境仍是读个股预测的前提，只是不再抢在 hero 之前。 */}
        {/* 新闻优先——先给「今天发生了什么」3 条，再给预测。
 这是双实测共同的第一个流失点；预测仍是产品差异，但不再抢首屏新闻位。 */}
        <section data-block="today-top-news" aria-label="今天发生了什么" className="mb-4">
          <div className="mb-1.5 flex items-baseline justify-between border-b border-rule pb-1">
            <h2 className="font-serif text-[13px] font-bold tracking-[0.18em] text-ink">今天发生了什么</h2>
            <NewsEntryLink className="inline-flex min-h-11 items-center text-[11px] text-blue underline decoration-rule underline-offset-2 hover:decoration-blue">看全部快讯 →</NewsEntryLink>
          </div>
          {feedPhase === 'loading' ? (
            <p className="py-2 text-[12px] text-ink2">正在取近 48 小时快讯…</p>
          ) : feedPhase === 'error' ? (
            <p className="py-2 text-[12px] text-ink2">快讯暂时取不到（不是「今天没有新闻」）——稍后刷新重试。</p>
          ) : topNews.length === 0 ? (
            <p className="py-2 text-[12px] text-ink2">近 48 小时暂无已核实的宏观动态。</p>
          ) : (
            <ol className="divide-y divide-rule/60 border-y border-rule/60">
              {topNews.map((it) => (
                <li key={it.event.id}>
                  <Link
                    to={`/event/${encodeURIComponent(it.event.id)}`}
                    data-top-news-link
                    className="flex min-h-11 items-baseline gap-2 px-1 py-2 text-[13px] font-semibold leading-snug text-ink hover:bg-paper2/60 hover:underline hover:decoration-rule hover:underline-offset-2"
                  >
                    <span className="shrink-0 font-mono text-[11px] font-normal tabular-nums text-ink2">{fmtDateMD(it.event.date)}</span>
                    <span className="min-w-0 flex-1">{stripSrvText(it.event.title)}</span>
                  </Link>
                </li>
              ))}
            </ol>
          )}
        </section>
        {/* /macro 合并进 /today——日历直接放今日首屏新闻之后，
 原 /macro 只保留深链重定向（full 回滚态仍可打开原页）。 */}
        <div className="mb-4">
          <MacroCalendarStrip />
        </div>
        {hero && (
          <section aria-label="今日主预测" className="mb-4">
            <div className="border border-brass">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 border-b border-brass/60 px-2.5 py-1.5">
                <h2 className="whitespace-nowrap text-[11px] font-bold tracking-wider text-brass">分析层（可选）· 主条</h2>
                <span className="text-[11px] leading-4 text-ink2">{pick(TODAY_COPY.heroBadge, MACRO_MODE)}</span>
              </div>
              <PredictionCard p={hero} emphasized knownTickers={knownTickers} />
            </div>
          </section>
        )}
        {/* ① 今日市场环境：四行读数 + 一句话判断。
 起排在 hero 之后（原在 hero 之前）——环境仍是读预测的前提（同一天同样的
 「看涨」，在净偏紧与净偏松的环境里含义不同），但首屏第一块按副标题承诺还给预测。
 自带取数与卡片外框，不占页内标题层级。 */}
        {/* ①-2 今日市场环境 / ② 板块层 —— **macro 下整块不渲染**（宏观切换）：
 两块都是行情面（api/regime、/api/sectors：利率/美元/商品读数 + 板块涨跌中位），
 与「不提供价格、涨跌或交易建议」红线冲突（UI/UX 清单）。
 组件文件与代码保留（`src/modules/present/components/RegimeBoard.tsx` / `SectorBoard.tsx`），
 只从本页移除；回滚 `VITE_PRODUCT_MODE=full` 即原样复活（含原 xl 侧栏定位）。 */}
        {!MACRO_MODE && (
          <aside className="mt-4 flex flex-col gap-4 xl:absolute xl:right-0 xl:top-0 xl:mt-0 xl:w-[420px]">
            <RegimeBoard />
            {/* ② 板块层：环境之下、全站预测之前——阅读顺序 预测榜首 → 环境 → 结构 → 其余个股。
 读者看完「今天是什么环境」后先看结构（哪些板块在系统性动），再读单只标的预测，
 避免脱离板块背景解读个股信号。组件自带取数与卡片外框，不占页内标题层级 */}
            <SectorBoard />
          </aside>
        )}

        {/* ② 全站预测：同比较器全序（第 2 名起；≤FEED_PRED_MAX 卡 + 加载更多） */}
        <section aria-label="全站预测" className="mb-4">
          {/* 组头不再让长句在窄屏挤压标题；小屏描述独占一行、标题不断行。 */}
          <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 border-b border-rule pb-1">
            <h2 className="whitespace-nowrap text-[11px] font-bold tracking-wider text-ink2">分析层（可选）</h2>
            <span
              className="w-full text-[11px] leading-4 text-ink2 sm:w-auto sm:min-w-0"
              title={pick(TODAY_COPY.listHintTitle, MACRO_MODE)}
            >
              {totalCount > 0
                ? fmt(pick(TODAY_COPY.listHint, MACRO_MODE), { shown: shownCount, total: totalCount })
                : pick(TODAY_COPY.listHintEmpty, MACRO_MODE)}
            </span>
          </div>
          {order.length === 0 ? (
            <p className="rounded-none border border-rule bg-paper2/50 px-3 py-4 text-center text-[13px] text-ink2">
              {pick(TODAY_COPY.emptyAll, MACRO_MODE)}
            </p>
          ) : (
            <>
              {visible.length === 0 && order.length === 1 ? (
                <p className="rounded-none border border-rule bg-paper2/50 px-3 py-4 text-center text-[13px] text-ink2">
                  {pick(TODAY_COPY.emptyOthers, MACRO_MODE)}
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {visible.map((p, i) => (
                    <li key={predKey(p)} className="rounded-none">
                      <PredictionCard p={p} rank={i + 2} knownTickers={knownTickers} />
                    </li>
                  ))}
                </ul>
              )}
              {visible.length < groupList.length && (
                <>
                  <button
                    type="button"
                    onClick={() => setPredLimit((n) => Math.min(n + FEED_PRED_PAGE, FEED_PRED_MAX))}
                    className="mt-1.5 w-full rounded-none border border-rule px-3 py-1 text-[12px] font-semibold text-ink transition hover:border-ink2 hover:bg-paper2/60"
                  >
                    查看更多（本组已列 {visible.length} 条，上限 {FEED_PRED_MAX} 条）
                  </button>
                  {/* 两个计数口径不同（报「同一列表两个总数」）：组头「已显示 X 条 ·
 共 Y 条待验证」的 Y = **全站**待验证预测总数、X = 页面已渲染卡（含上方榜首卡）；
 本组是「第 2 名起、受 FEED_PRED_MAX 硬顶」的切片，与全站总数不是一个量纲——
 按钮不再写分数、上限写在按钮里，口径与去处就地说明，不让读者自己猜 1092 与 24 的关系。 */}
                  <p className="mt-1 text-[11px] leading-4 text-ink2">
                    {pick(TODAY_COPY.groupFootnote, MACRO_MODE)}
                  </p>
                </>
              )}
              {visible.length === groupList.length && totalCount > shownCount && (
                <p className="mt-1.5 text-[11px] leading-4 text-ink2">
                  {fmt(pick(TODAY_COPY.groupFootnoteAll, MACRO_MODE), { total: totalCount, shown: shownCount })}
                </p>
              )}
            </>
          )}
        </section>

        {/* ③ 今日快讯：近 48h 跨专题、按事件 id 去重、日分段 + W-A 段内置顶
 （命名收敛：统一用「快讯」——`/news` 页（72h 窗口）与本站块（48h 窗口）
 同属"按时间的消息流"，只差窗口；「动态」一词与站内其他用法冲突，已弃用） */}
        <section aria-label="今日快讯">
          <div className="mb-1.5 flex items-baseline justify-between border-b border-rule pb-1">
            <h2 className="text-[11px] font-bold tracking-wider text-ink2">今日快讯</h2>
            <span className="text-[11px] text-ink2">近 48 小时 · 跨专题去重</span>
          </div>
          {days.length === 0 && feedPhase === 'loading' ? (
            /* ★ -b 加载态：更新流是独立请求（不再随 /api/state 一次到手）⇒ 首帧必须显示
 "正在加载"，而不是"暂无新动态"（未取回前后者是**假陈述**）。 */
            <div role="status" className="rounded-none border border-rule bg-paper2/50 px-3 py-4 text-center">
              <p className="text-[13px] text-ink2">正在加载近 48 小时动态…</p>
            </div>
          ) : days.length === 0 && feedPhase === 'error' ? (
            <div role="status" className="rounded-none border border-rule bg-paper2/50 px-3 py-4 text-center">
              <p className="text-[13px] text-ink2">近 48 小时动态加载失败（/api/feed 未成功）· 刷新页面重试</p>
            </div>
          ) : days.length === 0 ? (
            <div className="rounded-none border border-rule bg-paper2/50 px-3 py-4 text-center">
              <p className="text-[13px] text-ink2">近 48 小时暂无新动态</p>
              <p className="mt-1 text-[11px] leading-4 text-ink2">
                {/* macro：`/terminal/*` 已软下线（落到 `/`），出口改专题总览；回滚态保留原终端入口 */}
                {MACRO_MODE ? (
                  <>
                    去 <Link to="/" className="text-blue hover:underline">专题总览</Link> 或{' '}
                    <Link to="/map" className="text-blue hover:underline">地图</Link> 看全站
                  </>
                ) : (
                  <>
                    去 <Link to="/terminal/hk" className="text-blue hover:underline">终端</Link> 或{' '}
                    <Link to="/map" className="text-blue hover:underline">地图</Link> 看全站
                  </>
                )}
              </p>
            </div>
          ) : (
            days.map((day) => (
              <div key={day.key} className="mb-3">
                <h3 data-day-seg={day.key} className="mb-1 text-[11px] font-bold tracking-wider text-ink2">
                  {day.label} · {day.rows.length} 条
                  {/* 截断说明就地标注：段头声称 323 条、实际只渲染 200 行，
 原说明压在页底（要滚到底才看到）——读者在段头读数字的地方就该知道行数被裁过。 */}
                  {day.rows.length > FEED_UPDATES_MAX && (
                    <span className="ml-1 font-normal tracking-normal">· 仅示前 {FEED_UPDATES_MAX} 行</span>
                  )}
                </h3>
                <ol className="rounded-none border border-rule bg-paper/40">
                  {day.rows.slice(0, FEED_UPDATES_MAX).map((row) => (
                    <FeedRow key={row.event.id} row={row} />
                  ))}
                </ol>
              </div>
            ))
          )}
        </section>
        </div>

        {/* 页脚 fine print（裁剪边界/分页边界一次声明，非常驻） */}
        <footer className="mt-5 border-t border-rule pt-2">
          <p className="text-[11px] leading-4 text-ink2">
            {pick(TODAY_COPY.footerFeed, MACRO_MODE)}
          </p>
          <p className="mt-0.5 text-[11px] leading-4 text-ink2">
            {MACRO_MODE
              ? '分析层（可选）：历史情景的留痕与裁决记录，用于演示「可裁决」设计，不构成投资建议'
              : '分析层（可选）：历史判断的留痕与裁决记录，用于演示「可裁决」设计，不构成投资建议'}
          </p>
        </footer>
      </div>
    </TerminalShell>
  )
}

/** 预测卡片稳定 key（与 OverviewPane PRED_KEY 同法：日期+标题，避免重复渲染串 key） */
function predKey(p: PendingItem): string {
  return `${p.kind}|${p.at}|${p.text}`
}

/** 预测卡（展示规则：置信徽章 + 标题 + 到期文案 + rationale line-clamp-2 可展开 +
 * 所属故事锚点 + ticker chip；禁止行情数值/概率百分数裸显）。
 * qa C4：标题为 Link（与 ForecastLedger/OverviewPane 同模式）——预测页最大视觉目标
 * 必须可点；qa：knownTickers 外的 ticker 无站点档案，chip 不落链接标「暂无详情页」。 */
function PredictionCard({ p, emphasized = false, rank = 0, knownTickers }: {
  p: PendingItem
  emphasized?: boolean
  rank?: number
  knownTickers: Set<string>
}) {
  const [openRationale, setOpenRationale] = useState(false)
  const truncated = isTruncatedRationale(p.rationale)
  const conf = heroConfidence(p)
  const anchor = storyUrlOf(p.story)
  const title = storyDisplayName(p.story)
  const due = feedDueText(p)
  return (
    <div className={cn('bg-paper/50', emphasized ? 'px-2.5 pb-1.5 pt-2' : 'border border-rule px-2 pb-1 pt-1.5')}>
      <div className={cn('flex flex-wrap items-center gap-1.5 sm:flex-nowrap', emphasized && 'gap-2')}>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{fmtDateMD(p.at)}</span>
        {rank > 0 && <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">#{rank}</span>}
        {/* 类型徽章——今日页只列事件预测，徽章固定「事件」，
 零新造色（border+text-ink2），与 ForecastLedger 事件条目同口径。 */}
        <span className="shrink-0 rounded-none border border-brass/40 px-1 py-px text-[11px] leading-4 text-ink2">
          事件
        </span>
        <Link
          to={anchor}
          title={p.text}
          data-prediction-title
          className={cn(
            'order-last mt-1 min-h-11 w-full min-w-0 break-words py-2 text-ink hover:underline sm:order-none sm:mt-0 sm:min-h-0 sm:w-auto sm:flex-1 sm:py-0',
            emphasized ? 'flex items-center text-[15px] font-semibold leading-snug sm:text-[16px]' : 'line-clamp-2 text-[13px] leading-snug',
          )}
        >
          {p.text}
        </Link>
        {/* 置信档是模型自评、非校准概率（去伪量化）：解释挂 title，可见面不显示概率百分数 */}
        <span title={CONF_TITLE_NOTE} className={cn('ml-auto shrink-0 border px-1 py-px text-[11px] font-semibold sm:ml-0', CONF_COLOR[conf])}>{CONF_LABEL[conf]}</span>
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <Link
          to={anchor}
          className="block min-h-6 min-w-0 truncate border border-blue/40 bg-blue/10 px-1.5 py-1 text-[11px] font-semibold leading-4 text-blue transition hover:border-blue"
          title={p.story.kind === 'stock' ? `${title} · 进入四栏终端` : `${title} · 进入专题时间线`}
        >
          {title}
        </Link>
        {/* macro：不出现个股锚点（软下线个股；服务端已不下发 kind:'stock'，
 此处是展示层兜底——避免点进已重定向到 `/` 的死链）。回滚态原样保留。 */}
        {!MACRO_MODE && (p.tickers?.length ?? 0) > 0 && (
          <span className="flex shrink-0 flex-wrap gap-1">
            {p.tickers!.map((t) => {
              const chipCls = 'inline-flex min-h-6 items-center rounded-none border border-brass/40 bg-brass/10 px-1 py-px font-mono text-[11px] font-bold leading-4 text-brass-deep'
              // 守卫双重：实体存在（有档案）且 core 市场（终端 byTicker 可达——
              // 非 core 的 /stock/:id 别名按 story.id 反查、裸 ticker id 不匹配，点进去=空壳）
              const linkable = knownTickers.has(t.toUpperCase()) && stockCategoryOf(t) !== null
              return linkable ? (
                <Link
                  key={t}
                  to={tickerUrlOf(t)}
                  title={`${t} · 跨股锚点`}
                  className={cn(chipCls, 'transition hover:border-brass')}
                >
                  {t}
                </Link>
              ) : (
                <span
                  key={t}
                  data-ticker-no-entity
                  title={`${t} · 暂无详情页（站点暂无该标的详情）`}
                  className={chipCls}
                >
                  {t} 暂无详情页
                </span>
              )
            })}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[11px] text-ink2">{due}</span>
      </div>
      {p.rationale && (
        <button
          type="button"
          onClick={() => setOpenRationale((v) => !v)}
          aria-expanded={openRationale}
          // 存量截断行不承诺「全文」（判据/误判取舍见 lib/predictions-ui.isTruncatedRationale）；
          // 展开态尾注同一句，点开即可核验
          title={openRationale ? RATIONALE_COLLAPSE_TITLE : (truncated ? RATIONALE_EXPAND_TITLE_TRUNCATED : RATIONALE_EXPAND_TITLE)}
          className="mt-0.5 block w-full text-left"
        >
          <p className={cn('max-w-[68ch] text-[12px] leading-5 text-ink2', !openRationale && 'line-clamp-2')}>
            <span className="font-semibold text-brass">推理：</span>
            {stripSrvText(p.rationale)}
            {openRationale && truncated && <span className="text-ink2">{RATIONALE_TRUNCATED_MARK}</span>}
          </p>
        </button>
      )}
    </div>
  )
}

/** 更新流行：行 + 时间 + chips + 点击展开摘要；行挂双徽章——
 * 「预测依据」（证据集）/「突发」（所属 story.urgency ≥4）。严禁行情数值。 */
function FeedRow({ row }: { row: FeedUpdateRow }) {
  const [open, setOpen] = useState(false)
  const ev: NewsEvent = row.event
  const tm = feedTimeOf(ev.date)
  // qa：行首日期与段分界统一本地日（同一 feedLocalDay 纯函数）——raw UTC 切片在
  // UTC+8/+10 每天凌晨错标一天；时间（getHours）本就是本地，二者不再时区打架。
  const localDay = feedLocalDay(ev.date)
  const dayTitle = `${localDay ? fmtDate(localDay) : ''}${tm ? ' ' + tm : ''}`
  // srv-data（供应商数据注入标记）不在信源区渲染——未知源随 SourceChip 自身返回 null
  const visibleSourceIds = ev.sourceIds.filter((id) => {
    const s = getSource(id)
    return Boolean(s) && !isDataInjectSource(s)
  })
  return (
    <li id={`feed-ev-${ev.id}`} data-event-id={ev.id} className="border-b border-rule last:border-b-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="block min-h-11 w-full px-2 py-1.5 text-left transition hover:bg-paper2/60"
      >
        <span className="flex items-start gap-2">
          <time className="shrink-0 pt-px font-mono text-[11px] tabular-nums text-ink2" title={dayTitle}>
            {localDay ? fmtDateMD(localDay) : ''}
            {tm ? ` ${tm}` : ''}
          </time>
          <span className={cn('min-w-0 flex-1 text-[13px] leading-snug text-ink', open ? '' : 'line-clamp-1')}>
            {ev.title}
          </span>
          {row.isEvidence && (
            <span className="shrink-0 rounded-none border border-brass px-1 py-px text-[11px] leading-4 font-bold text-brass" title={pick(TODAY_COPY.feedEvidenceTitle, MACRO_MODE)}>
              {pick(TODAY_COPY.feedEvidenceBadge, MACRO_MODE)}
            </span>
          )}
          {row.breaking && (
            <span className="shrink-0 rounded-none border border-up px-1 py-px text-[11px] leading-4 font-bold text-up" title="所属专题紧急度 ≥4">
              突发
            </span>
          )}
          <span className="shrink-0 text-[11px] font-bold text-blue">{open ? '▾' : '▸'}</span>
        </span>
      </button>
      {/* 锚点 chips（每事件多所属故事时行挂多 chip；同一目的地只留一个主名） */}
      <div className="flex flex-wrap items-center gap-1 px-2 pb-1.5">
        {row.anchors.map((a) => (
          <Link
            key={a.story.id}
            to={a.url}
            className="block min-h-6 min-w-0 max-w-[15rem] truncate py-1 text-[11px] leading-4 text-blue underline-offset-2 hover:underline"
            title={a.story.kind === 'stock' ? `${storyDisplayName(a.story)} · 进入四栏终端` : `${storyDisplayName(a.story)} · 进入专题时间线`}
          >
            {a.story.kind === 'stock' ? `个股 · ${storyDisplayName(a.story)}` : `专题 · ${storyDisplayName(a.story)}`} →
          </Link>
        ))}
      </div>
      {open && (
        <div className="mt-0.5 border-t border-rule/70 px-2 pb-2 pt-1.5">
          {ev.summary ? (
            <p className="text-[12px] leading-[1.75] text-ink">{ev.summary}</p>
          ) : (
            <p className="text-[11px] text-ink2">该动态暂无摘要</p>
          )}
          {/* /：今日页信源 = /api/state 事件仅带 sourceIds（无事件级 url 契约，
 故不渲染外链——注册表 url 是源头级代表 URL，禁用）；srv-data 供应商标记
 （EODHD/datapro 日历数据）不是媒体信源，此处即过滤，全为标记时整行不渲染 */}
          {visibleSourceIds.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-bold tracking-wider text-ink2">信源</span>
              {visibleSourceIds.map((id) => <SourceChip key={id} sourceId={id} />)}
            </div>
          )}
          <div className="mt-1.5 flex items-center gap-2">
            <span className="text-[11px] text-ink2">{ev.tags.length > 0 ? `标签 ${ev.tags.length}` : ''}</span>
            <Link
              to={`/event/${ev.id}`}
              className="inline-flex min-h-6 items-center text-[11px] text-blue hover:underline"
              title={MACRO_MODE ? '打开事件详情页（完整信源/摘要/所属专题）' : '打开事件详情页（完整信源/摘要/相关标的）'}
            >
              进事件详情页 →
            </Link>
          </div>
        </div>
      )}
    </li>
  )
}
