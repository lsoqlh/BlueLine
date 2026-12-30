import { Link } from 'react-router'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

const FOOTER_LINKS = [
  { to: '/about', label: '关于' },
  { to: '/methodology', label: '方法论文档' },
  { to: '/privacy', label: '隐私政策' },
  { to: '/privacy#copyright', label: '版权/删除' },
  { to: '/privacy#contact', label: '联系方式' },
]

/** 全站页脚（记录封底）：读者向免责声明 + 合规导航。
 * 与报头 border-b-2 对称，用 border-t-2 收口；完整版免责声明只在这里出现一次，
 * 页面内不再重复铺陈。放在各页内容容器内，宽度跟随内容列。 */
export default function SiteFooter() {
  return (
    <footer className="mt-8 border-t-2 border-ink">
      <div className="flex flex-col gap-4 py-6 sm:flex-row sm:items-start sm:justify-between">
        <div className="max-w-2xl">
          {/* 品牌标语：全站唯一版本，字面固定「Blue Line · 新闻历史 · 事件来源 · 可追溯」，
              页脚 / 关于 / 首访引导 / index.html 四处同源同字。 */}
          <p className="font-serif text-sm font-bold tracking-wide text-ink">Blue Line · 新闻历史 · 事件来源 · 可追溯</p>
          <p className="mt-1.5 font-serif text-sm font-bold tracking-wide text-ink">
            {MACRO_MODE ? 'AI 预测 · 请核对依据' : 'AI 预测 · 仅供参考'}
          </p>
          {MACRO_MODE ? (
            <>
              <p className="mt-1.5 text-[13px] leading-[1.7] text-ink2">
                Blue Line 的专题、事件整理与预测由大语言模型辅助生成，仅用于信息整理与研究参考，
                不构成投资、交易或操作建议。预测所参考的资料可能不完整，请结合原文核对。
                决策请独立判断、自担后果。
              </p>
              {/* 红线声明：宏观形态下不提供价格/涨跌/交易面能力，把边界写在每页底部。
                  `data-block="macro-redline"` 供机检；full 回滚态不渲染（该态确有行情面）。 */}
              <p data-block="macro-redline" className="mt-2 text-[13px] leading-[1.7] font-semibold text-ink">
                本站不提供价格、涨跌或交易建议；只做政策、供给与地缘新闻，以及待验证的事件预测。
              </p>
            </>
          ) : (
            <>
              <p className="mt-1.5 text-[13px] leading-[1.7] text-ink2">
                Blue Line 通过规则和大语言模型辅助整理专题、事件与可选预测，仅用于信息整理与研究参考，
                不构成任何投资、交易或操作建议。市场有风险，决策请独立判断、自担后果。
              </p>
              {/* 完整形态保留可选预测模块的说明（历史回滚态）。 */}
              <p className="mt-1.5 text-[13px] leading-[1.7] text-ink2">
                预测为可选模块：结论由 AI 生成、概率为模型自评，到期后按真实行情与事件动态对照。
              </p>
            </>
          )}
        </div>
        <nav className="flex shrink-0 flex-wrap gap-x-4 gap-y-1.5 text-[13px]" aria-label="页脚导航">
          {FOOTER_LINKS.map((l) => (
            <Link key={l.to} to={l.to} className="inline-flex min-h-11 items-center text-ink2 transition hover:text-ink hover:underline">
              {l.label}
            </Link>
          ))}
        </nav>
      </div>
      <div className="flex flex-col gap-1 border-t border-rule py-3 text-[12px] text-ink2 sm:flex-row sm:items-center sm:justify-between">
        <span>© {new Date().getFullYear()} Blue Line</span>
        <span className="font-mono tracking-wide">新闻历史 · 事件可追溯</span>
      </div>
    </footer>
  )
}
