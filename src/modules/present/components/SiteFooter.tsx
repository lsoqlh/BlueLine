import { Link } from 'react-router'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

const FOOTER_LINKS = [
  { to: '/about', label: '关于' },
  { to: '/methodology', label: '方法论文档' },
  { to: '/privacy', label: '隐私政策' },
  { to: '/privacy#copyright', label: '版权/删除' },
  { to: '/privacy#contact', label: '联系方式' },
]

/** 全站页脚（账本封底）：全局免责声明 + 合规导航，每页底部可。
 * 与报头 border-b-2 对称，用 border-t-2 收口；免责声明不再只是专题页里一行小字。
 * 放在各页内容容器内，宽度跟随容器（max-w-7xl / 专题页 max-w-6xl）。 */
export default function SiteFooter() {
  return (
    <footer className="mt-8 border-t-2 border-ink">
      <div className="flex flex-col gap-4 py-6 sm:flex-row sm:items-start sm:justify-between">
        <div className="max-w-2xl">
          {/* 品牌标语（自旧三行式 SiteHeader 迁来——header
 单行化后标语不再占两行，页脚承载品牌身份）。
 品牌收敛：本站**唯一**的品牌一句话就是下一行，字面固定
 「Blue Line · 新闻历史 · 事件证据 · 可追溯」——页脚 / 关于 / 首访引导 / index.html
 四处同源同字；其余各句只做免责与机制说明，不得另造 tagline。 */}
          <p className="font-serif text-sm font-bold tracking-wide text-ink">Blue Line · 新闻历史 · 事件证据 · 可追溯</p>
          <p className="mt-1.5 font-serif text-sm font-bold tracking-wide text-ink">AI 推演，非投资建议</p>
          {MACRO_MODE ? (
            <>
              <p className="mt-1.5 text-[12px] leading-5 text-ink2">
                BlueLine 的专题、事件整理与情景推演由大语言模型自动生成，仅用于信息整理与研究参考，
                不构成任何投资、交易或操作建议。决策请独立判断、自担后果。
              </p>
              <p className="mt-1.5 text-[12px] leading-5 text-ink2">
                当前按未裁决情景展示；核对来源与证伪条件随条目保留，不把情景当作已验证事实。
              </p>
              {/* 红线声明（UI/UX 清单 「页脚」）：
 宏观形态下本站不提供任何价格/涨跌/交易面能力，把边界写在每页底部。
 `data-block="macro-redline"` 供机检；full 回滚态不渲染（该态确有行情面）。 */}
              <p data-block="macro-redline" className="mt-1.5 text-[12px] leading-5 font-semibold text-ink">
                本站不提供价格、涨跌或交易建议；只做政策/供给/地缘事实与未裁决事件情景。
              </p>
            </>
          ) : (
            <>
              <p className="mt-1.5 text-[12px] leading-5 text-ink2">
                BlueLine 的专题、事件整理与可选分析层内容由大语言模型自动生成，仅用于信息整理与研究参考，
                不构成任何投资、交易或操作建议。市场有风险，决策请独立判断、自担后果。
              </p>
              {/* 首页 AI 信任声明：分析层已降级为可选模块（定位 v3.0），
 这里只说明「结论由 AI 生成、概率为模型自评、到期对照」，不再把预测当卖点。 */}
              <p className="mt-1.5 text-[12px] leading-5 text-ink2">
                分析层为可选模块：结论由 AI 生成、概率为模型自评，到期后按真实行情与事件动态对照。
              </p>
            </>
          )}
        </div>
        <nav className="flex shrink-0 flex-wrap gap-x-4 gap-y-1.5 text-[12px]" aria-label="页脚导航">
          {FOOTER_LINKS.map((l) => (
            <Link key={l.to} to={l.to} className="inline-flex min-h-11 items-center text-ink2 transition hover:text-ink hover:underline">
              {l.label}
            </Link>
          ))}
        </nav>
      </div>
      <div className="flex flex-col gap-1 border-t border-rule py-3 text-[11px] text-ink2 sm:flex-row sm:items-center sm:justify-between">
        <span>© {new Date().getFullYear()} BlueLine · example.com</span>
        <span className="font-mono tracking-wide">'新闻历史 · 事件可追溯'</span>
      </div>
    </footer>
  )
}
