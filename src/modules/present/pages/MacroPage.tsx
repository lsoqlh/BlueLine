import { useMemo } from 'react'
import { Link } from 'react-router'
import PageShell from '@/modules/present/components/PageShell'
import MacroCalendarStrip from '@/modules/present/components/terminal/MacroCalendarStrip'
// 宏观聚合页：三块面板全部自足（自带取数 / 模块级缓存 / in-flight 去重 /
// 失败诚实态），直接挂载——同屏与 /markets、/today 重复挂载由各自模块级 in-flight 去重兜底
import RegimeBoard from '@/modules/present/components/RegimeBoard'
import SectorBoard from '@/modules/present/components/SectorBoard'
import HkFlowBoard from '@/modules/present/components/HkFlowBoard'
import { useNews } from '@/modules/present/store/newsStore'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

/** 宏观专题 id 前缀。真源 = server/macro-index-registry.mjs 的 MACRO_STORY_PREFIXES——
 * 该模块头注释明写「前端禁 import」（依赖服务端域 taxonomy），故两个前缀在此就近重述，
 * 只用于**过滤**已水合的 stories，不是硬编码专题清单（清单本身仍由 /api/state 下发）。 */
const MACRO_TOPIC_PREFIXES = ['IDX-', 'MACRO-'] as const
const isMacroTopic = (id: unknown): id is string =>
  typeof id === 'string' && MACRO_TOPIC_PREFIXES.some((p) => id.startsWith(p))

/** 宏观（一级页）：宏观读数聚合——日历 → 环境 → 结构（板块）→ 港股资金。
 * 外层结构 / 标题风格照抄 MarketsPage（PageShell + max-w-5xl 居中列 + 组件自带卡片外框）。
 * ⚠ 日历条不带 id="macro-calendar"：该锚点是 /markets 上 IndexTape「市场日历」chip 的
 * 落点（决定不改那条导航语义），本页无需锚点，避免两页语义混淆。 */
export default function MacroPage() {
  const { stories } = useNews()
  // 宏观专题链接区：清单来自 NewsProvider 已水合的 /api/state（零新请求），按 id 前缀过滤。
  // 不硬编码 id 列表（注册表禁前端 import，且无独立专题列表端点）；/api/state 未水合 /
  // 无宏观专题时整块不渲染——不摆空壳、也不写「暂无专题」（未加载 ≠ 没有）。
  const macroTopics = useMemo(() => stories.filter((s) => isMacroTopic(s.id)), [stories])

  return (
    <PageShell
      title="宏观"
      /* macro：页面只剩「日历 + 宏观专题链接」，副标题同步去行情词；
 full（回滚态）保留原四块说明 */
      sub={MACRO_MODE ? '政策 · 供给 · 地缘 · 日历' : '宏观日历 · 市场环境 · 板块层 · 港股资金与筹码'}
    >
      {/* 宏观日历条：未来 7/30 天 FOMC/CPI/OPEC/中国数据/政策窗口（macro 下不含财报日/交割日；组件自足，60s 轮询） */}
      <div className="mx-auto max-w-5xl">
        <MacroCalendarStrip />
      </div>

      {/* macro（宏观切换，UI/UX 清单）：撤 RegimeBoard / SectorBoard /
 HkFlowBoard 三块行情板——它们分别读 /api/regime、/api/sectors、/api/market/flows
 （利率/美元/商品读数、板块涨跌中位、港股成交与沽空），均属 价格/资金流红线。
 组件文件与代码保留，只从本页移除；回滚 `VITE_PRODUCT_MODE=full` 即原样复活。 */}
      {!MACRO_MODE && (
        <>
          {/* 今日市场环境：利率 → 美元/汇率 → 商品 → 风险偏好（api/regime，日线口径） */}
          <div className="mx-auto mt-4 max-w-5xl">
            <RegimeBoard />
          </div>

          {/* 板块层：环境之下看结构——590 只个股归并的板块中位读数（/api/sectors） */}
          <div className="mx-auto mt-4 max-w-5xl">
            <SectorBoard />
          </div>

          {/* 港股资金与筹码：港交所每日市场说明——成交额/涨跌家数/沽空/南向（/api/market/flows） */}
          <div className="mx-auto mt-4 max-w-5xl">
            <HkFlowBoard />
          </div>
        </>
      )}

      {/* 宏观专题：/api/state 下发的 IDX-・MACRO- 前缀专题直达链接（与 /story/:id 详情页衔接）。
 顺序 = 服务端下发顺序（不重排——注册表顺序即编排意图）；整块省略的判据见上方注释 */}
      {macroTopics.length > 0 && (
        <section className="mx-auto mt-4 max-w-5xl border border-rule bg-paper2/30 p-4" aria-label="宏观专题">
          <h2 className="mb-2 border-b border-rule pb-1.5 whitespace-nowrap font-serif text-[13px] font-bold tracking-[0.3em] text-ink2">宏 观 专 题</h2>
          <ul>
            {macroTopics.map((s) => (
              <li key={s.id} className="border-b border-rule/60 py-1.5 last:border-b-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink2">{s.id}</span>
                  <Link to={`/story/${s.id}`} className="min-w-0 text-[13px] font-semibold text-ink hover:underline">
                    {s.title}
                  </Link>
                </div>
                {s.dek && <p className="mt-0.5 truncate text-[11px] text-ink2" title={s.dek}>{s.dek}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </PageShell>
  )
}
