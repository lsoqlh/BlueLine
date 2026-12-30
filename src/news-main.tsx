// 独立入口：`/news` 叙事流水（薄壳）。
//
// 为什么是**独立入口**而不是 App 里的一条路由（实测）
// App 全站经 NewsProvider 首屏 hydrate `GET /api/state` = **14.5MB raw / ≈2.65MB gzip**，
// 而本页要的 river 数据 `/api/feed?window=72h&limit=30` 只有 **25KB**。挂在 App 里则任何
// 首屏预算（≤0.5MB）都不可达（差 5.3 倍）。⇒ 本页自带轻壳：不引用 store、不拉 /api/state。
// 形态依据：`` 「叙事在前，标的在后」
// + 「网页收缩为证据落地页并可静态化」。
// 与 App 的关系：纯链接互通（本页 → /story/:id 与 /today），**不共享状态**（改 App 不影响本页，
// 反之亦然）——这是把"零回归"做成结构而不是承诺。
// 产物兜底：**用 `data-seed` 作初始态，而不是上 `hydrateRoot`**。
//
// 实测过的两种做法（产物 = 客户端渲染后快照，非 `renderToString` ⇒ 无 `<!--$-->` 标记）：
// · `hydrateRoot`：内容从 233ms 起就有 30 条、拦掉 /api/feed 也保留 30 条（目标达成），
// 但**必然抛 React error（hydration mismatch，args[]=text）**——产物 DOM 不是 hydration 形状。
// · `createRoot` + seed：首帧即从 seed 渲染 30 条（不再有实测的 3.17s 空窗与"归零"），
// 代价只是一次 ~30 行的 render，**且零控制台错误**。
// 取舍：控制台零错误是本站机检的一条扫描面（console face），用 换掉一次 render 不划算 ⇒ 选后者。
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import './index.css'
import './news.css'
import NewsRiver from './modules/present/pages/NewsRiver'
import ConsentBanner from './modules/present/components/ConsentBanner'
import IslandAnalytics from './modules/present/components/ledger/IslandAnalytics'

// 本页原先零埋点 ⇒ 对 `产品指标` 的 触达闸门零贡献。
// 现挂上**带同意门**的统计（同意前不发请求、不写存储），与 App 共用 `src/modules/present/lib/analytics.ts` 的发送侧口径。
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* 只提供路由上下文给全局搜索；/news 仍是独立轻量入口，不挂 NewsProvider。 */}
    <BrowserRouter>
      <NewsRiver />
      <ConsentBanner />
      <IslandAnalytics path="/news" />
    </BrowserRouter>
  </StrictMode>,
)
