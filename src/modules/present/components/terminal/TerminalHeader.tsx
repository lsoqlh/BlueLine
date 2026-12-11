import { Link, useParams } from 'react-router'
import logoUrl from '@/modules/present/lib/logo'
import TopNav from '@/modules/present/components/TopNav'
import { MACRO_MODE } from '@/modules/present/lib/productMode'
import HeaderActions from '@/modules/present/components/HeaderActions'
import IndexTape from '@/modules/present/components/terminal/IndexTape'

/**
 * 终端同款顶栏（单一实现； 命名批：顶行重复的「分析账本」
 * 链接删除——TopNav 就在其下 40px，同标签双入口冗余）+ logo（终端首页）+ 自选行情/关于 +
 * AI 披露小字 + HeaderActions（账号/反馈/运维）+ TopNav 一级导航（今日/我的/分析账本（可选）/市场/快讯）。
 * 冻结/收敛：顶行「终端预览」(`/v2`) 入口删除——V2 终端
 * 页面与路由保留、可深链（v2 及其子路由），只是一级入口撤下；同一撤下 TopNav 的
 * `/macro`、`/map` 两个一级项（见 TopNav.tsx 注释）。
 * 语义为 <header>（批断言：全站十个上层路由各渲染且仅渲染一个 <header>）。
 * StockTerminal、TerminalShell（分析账本（可选）/关于/虚拟盘）与 PageShell（我的/市场/方法论/隐私；
 * 地图/宏观页面仍用 PageShell，只是不再占一级导航）共用——此前两处各自实现、当天即漂移：
 * ① IA 洞：StockTerminal 顶栏无 TopNav/HeaderActions——关注/市场入口在终端
 * 主入口不可见，只能绕道 /forecast 或 /about；
 * ② 375px 折行：TerminalShell 旧顶栏 flex-wrap 折两行（实测 header 105px）+ TopNav 37px
 * 占 21% 视口——本组件主行 h-11 单行不折（nowrap + HeaderActions compact 窄屏小按钮、
 * 运维类按钮 sm 以下折叠），披露小字 md 以上才显示，TopNav 单行横向滚动（原样式不动）。
 * 改这里即各页同步（旧注释「改一处同步另一处」的债随本组件消灭）。 */
export default function TerminalHeader() {
  // 首屏压缩 C1（清单）：IndexTape 从股票详情页（terminal/:cat/stock/:ticker）
  // 移除——详情页降级为「列表页全导航 + 详情页仅主 header」折中；列表（/terminal/:cat）、
  // 终端首页与其余页面（/forecast、/about、/markets 等，无 ticker 参数）指数条保留。
  // V2 终端（V2TerminalFull）直接引用 IndexTape 自管，不经本组件，不受影响。
  const params = useParams()
  return (
    <header className="shrink-0 border-b border-rule bg-paper">
      <div className="flex h-11 items-center gap-2 px-2 sm:gap-3 sm:px-3">
        <Link
          to="/"
          className="flex shrink-0 items-center gap-1.5 text-ink2 transition hover:text-ink"
          title="Blue Line 专题总览（首页）"
        >
          <img src={logoUrl} alt="Blue Line 标志" className="h-5 w-5" />
          <span className="whitespace-nowrap text-[13px] font-semibold tracking-wide text-ink">Blue Line</span>
        </Link>
        <div className="ml-auto flex items-center gap-2 whitespace-nowrap text-[11px]">
          {/* macro：自选/行情入口软下线（/terminal/watch 会落 /），不显示死链。 */}
          {!MACRO_MODE && <Link to="/terminal/watch" className="text-blue transition hover:underline">自选行情</Link>}
          {/* 顶栏「关于」入口——首访用户一眼知道这是什么站；小字披露可选分析层性质。
 窄屏只保留「关于」链接，披露文案桌面可见（移动端在关于页可读）。 */}
          <Link to="/about" className="inline-flex min-h-11 items-center text-[12px] text-blue transition hover:underline">关于</Link>
          <span
            className="hidden text-[11px] text-ink2 md:inline"
            title={MACRO_MODE ? '所有情景由 AI 生成，尚未裁决，仅供参考，不构成投资建议' : '可选分析层内容由 AI 生成并公开复盘裁决，仅供参考，不构成投资建议'}
          >
            AI 生成 · 仅供参考
          </span>
        </div>
        <HeaderActions compact />
      </div>
      {/* 宏观指数条：8 指数常驻一行，375px 横向滚动不破布局；
 点指数跳 /markets 市场日历条（含 #macro-calendar 前端锚点直达）。失败/无数据整条不渲染。
 详情页（params.ticker 存在）经 C1 不挂；列表/首页/其他页保留。 */}
      {/* macro：宏观指数条是行情面（/api/index/quotes 已 404），整条不渲染；
 这也会避免 404 请求把首屏 React 树打断（TopNav 在它之后渲染）。 */}
      {!MACRO_MODE && !params.ticker && <IndexTape />}
      {/* 一级页导航（今日/我的/分析账本（可选）/市场 + 快讯；地图/宏观 撤下一级导航、
 页面保留可深链）——桌面横排、窄屏横向滚动，TopNav 原样式不动。 */}
      <TopNav className="border-t border-rule" />
    </header>
  )
}
