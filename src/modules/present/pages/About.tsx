import TerminalShell from '@/modules/present/components/terminal/TerminalShell'
import ProseSection from '@/modules/present/components/ProseSection'
import { MACRO_MODE } from '@/modules/present/lib/productMode'

/** 关于页：这是什么站、给谁看、为什么可信——「可追溯」的信任基石。
 * 批⑤：壳从 PageShell（居中 max-w）改为四栏终端同款
 * （TerminalShell 顶栏 + 纸色滚动主区）；本页无分类可钻取，不挂左 rail，
 * 正文仍居中窄栏保持阅读宽度（与终端观感同源即可，不做功能重排）。 */
export default function About() {
  return (
    <TerminalShell title="关于" sub="定位 · 读者 · 可信度口径">
      <div className="px-4 py-4">
        <div className="mx-auto max-w-2xl">
          {/* 品牌标语（自旧 SiteHeader 迁来；
 定位变更：全站唯一版本 =「Blue Line · 新闻历史 · 事件证据 · 可追溯」，
 旧的两版 tagline（「AI 情报站」型与「AI 驱动…追踪站」型）已删——
 下面的正文只留功能说明，不再承担 tagline 角色） */}
          <p className="mb-4 font-serif text-[15px] font-bold tracking-wide text-ink">
            Blue Line · 新闻历史 · 事件证据 · 可追溯
          </p>
          <ProseSection title="这是什么站">
            <p>
              Blue Line 是一个可追溯历史的财经新闻数据收集器：自动聚合全球头条，把散落的报道结构化成一條条事件，
              按时间、地点、来源归档，并保留原文链接与引文。专题只是同一批事件的一种视图。
            </p>
            {MACRO_MODE ? (
              <p>
                和只看「当下发生了什么」的新闻站不同，Blue Line 的每条事件都带来源与时间，能回溯到它读到的那篇报道；
                库攒得越久，历史越厚——这是本站唯一真正的资产。
              </p>
            ) : (
              <p>
                和只看「当下发生了什么」的新闻站不同，Blue Line 的每条事件都带来源与时间，能回溯到它读到的那篇报道；
                库攒得越久，历史越厚——这是本站唯一真正的资产。
              </p>
            )}
            <p>
              '本站输出为新闻索引、摘要与统计，不构成投资建议，也不提供荐股或价格预测。'
            </p>
          </ProseSection>

          <ProseSection title="给谁看">
            <p>
              面向宏观研究者、政策与产业链从业者，以及追踪大事件的读者；内容围绕政策、供给、地缘与宏观数据展开。
            </p>
          </ProseSection>

          <ProseSection title="为什么可信">
            {MACRO_MODE ? (
              <ul className="list-disc space-y-1.5 pl-5">
                <li>每条事件都标注来源与日期，可追溯到公开信源。</li>
                <li>同一事件并列多个来源，不把单一报道包装成结论。</li>
                <li>可追溯率与历史深度的当前缺口，在方法论文档里如实列出。</li>
              </ul>
            ) : (
              <ul className="list-disc space-y-1.5 pl-5">
                <li>每条事件都标注来源与日期，可追溯到公开信源。</li>
                <li>同一事件并列多个来源，不把单一报道包装成结论。</li>
                <li>可追溯率与历史深度的当前缺口，在方法论文档里如实列出。</li>
              </ul>
            )}
            <p>
              数据、生成与展示口径见「方法论文档」；你的账号与隐私处理见「隐私政策」。
            </p>
          </ProseSection>
        </div>
      </div>
    </TerminalShell>
  )
}
