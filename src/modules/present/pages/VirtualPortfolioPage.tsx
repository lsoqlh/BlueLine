import TerminalShell from '@/modules/present/components/terminal/TerminalShell'
import VirtualPortfolioPanel from '@/modules/present/components/portfolio/VirtualPortfolioPanel'

/** AI 虚拟盘公开面板（URL 即状态：/portfolio/virtual?market=hk|cn|ax，游客可读无登录门槛）。
 * 外壳与分析账本/关于同款（TerminalShell：TerminalHeader + TopNav + 滚动主区）。
 * 扩市场：面板内三 tab 市场切换（默认港股，AC-15）；副标题不写死基准名（随 tab 内容变化）。 */
export default function VirtualPortfolioPage() {
  return (
    <TerminalShell
      title="AI 虚拟盘"
      sub="AI 模拟盘 · 非投资建议"
    >
      <VirtualPortfolioPanel />
    </TerminalShell>
  )
}
