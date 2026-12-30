import { Link } from 'react-router'
import TerminalShell from '@/modules/present/components/terminal/TerminalShell'
import ProseSection from '@/modules/present/components/ProseSection'

export default function About() {
  return (
    <TerminalShell title="关于" sub="怎样沿着时间线查新闻、核对来源">
      <div className="px-4 py-5">
        <div className="max-w-3xl">
          <p className="mb-5 font-serif text-[16px] font-bold tracking-wide text-ink">
            Blue Line · 新闻历史 · 事件来源 · 可追溯
          </p>
          <ProseSection title="从一条新闻往前查">
            <p>
              Blue Line 把公开报道和公告按事件整理成专题时间线。你可以用它追踪政策、供给、地缘局势和宏观数据的变化。
            </p>
            <p>
              例如，读到一项政策落地的消息，可以沿着时间线往前找征求意见稿和正式公告，
              分清提议、公布和生效的日期。同一事件也可能出现在多个相关专题中。
            </p>
          </ProseSection>

          <ProseSection title="怎样核对来源">
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>打开事件，查看日期、摘要和列出的来源。</li>
              <li>有原文链接时，回到报道或公告核对原句、数字和适用范围。多家媒体可能转述同一篇报道。</li>
              <li>只有来源名称时，站内信息可能不足以核实细节。可以按标题和日期另查原文。</li>
            </ol>
            <p>
              AI 会参与整理摘要和关联专题，可能误读或遗漏信息。
              你可以查看<Link to="/methodology">方法论文档</Link>了解来源覆盖情况，或
              <Link to="/privacy#contact">反馈错误</Link>。
            </p>
          </ProseSection>

          <ProseSection title="怎样看待预测">
            <p>
              <Link to="/forecast">预测记录</Link>单独列出 AI 对后续事件的判断。到期后，系统会结合规则和模型核对新资料，
              证据不足时可能无法验证。预测和验证结果都可能出错，仅供研究参考，不构成投资建议。
            </p>
            <p>
              阅读无需注册。账号、访问统计和反馈的处理方式见<Link to="/privacy">隐私政策</Link>。
            </p>
          </ProseSection>
        </div>
      </div>
    </TerminalShell>
  )
}
