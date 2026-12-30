# 板块 3 · 新闻展示与网页 UI

> 职责：把事件库渲染成可浏览的历史，并保持首屏可用。
> 边界：只读数据、只做视图；业务判定不在前端。

---

## 1. 页面结构

| 页面 | 路由 | 内容 |
|---|---|---|
| 专题总览 | `/` | 专题列表与最近更新 |
| 专题页 | `/story/:id` | 事件时间线 + 地图 + 相关专题 |
| 事件页 | `/event/:id` | 单条事件、来源、原文链接 |
| 今日 | `/today` | 今日要闻 + 临近日程 + 近 48h 进展 + AI 预测简版 |
| 快讯 | `/news` | 近 7 天（full 形态 72 小时）跨专题快讯 |
| 预测记录 | `/forecast` | 待验证预测、搜索/排序/品类筛选与后续验证 |
| 市场 | `/markets` | 指数 / 商品读数（旁路数据，带时间戳与来源） |
| 搜索 | 全局 | 标题 / 事件 / 实体 |

## 2. 数据契约

| 端点 | 用途 | 约定 |
|---|---|---|
| `GET /api/state` | 首屏全量视图 | ETag/304；每个专题只回最近 40 条事件 + `eventsTruncated/eventTotal` |
| `GET /api/stories/overview` | 首页专题总览 | 支持 `limit/offset/sort/category`（增量参数，旧调用兼容）；`totals.matched` 与 `totals.byCategory` 为新增字段 |
| `GET /api/story/:id/events` | 完整时间线 | 按需拉取，展开不触发回传 |
| `GET /api/v2/*` | 分页资源 | stories / sources / search / markets |
| `GET /api/v2/stream` / `/api/progress` | SSE | 数据更新与长任务进度 |

首页默认取 20 个专题、支持「加载更多」；`sort` 可取 `week`（默认）/`recent`，`category` 可取
`all`/`commodity`/`index`/`macro`/`topic`。`today` 页按 `nextCursor` 读取完整 48h 窗口，但首屏只渲染
20 条进展并提供「加载更多」；预测只展示榜首 + 2 条，其余在 `/forecast`。

**读边界裁剪**只发生在 HTTP 层，写路径永远全量；裁剪不改变 304 语义（ETag 按裁剪后计算）。

## 3. 可视化模板

这些组件就是可复用的图形模板，数据全部经 props 传入（旁路面板例外）。

| 模板 | 组件 | 用途 | 数据形状 | 依赖 |
|---|---|---|---|---|
| 世界地图 | `WorldMap.tsx` | 事件地理分布、区域聚合 | `{lat, lon, place, count}[]` | `d3-geo` `topojson-client` `world-atlas` |
| 事件地图 | `EventMap.tsx` | 单事件定位 | `{lat, lon, title}` | 同上 |
| 事件时间线 | `Timeline.tsx` | 事件按时间排列、折叠/展开 | `events[]` | 无 |
| 叙事时间轴 | `BilibiliTimeline.tsx` | 带图的横向叙事流 | `events[]` | 无 |
| 价格叠加图 | `EventPriceChart.tsx` | 事件与行情叠加（数据视图） | `{date, close}[]` + 事件标记 | 无 |
| 命中时间轴 | `HitRateTimeline.tsx` | 预测裁决随时间的分布 | `{date, verdict}[]` | 无 |
| 行情面板 | `QuotesBoard.tsx` / `SpotBoard.tsx` | 指数、商品现货 | 行情 payload | 无 |
| 板块面板 | `SectorBoard.tsx` / `RegimeBoard.tsx` / `HkFlowBoard.tsx` | 行业、市场状态、资金 | 聚合行 | 无 |
| 跑马灯 | `TickerTape.tsx` | 顶部行情滚动 | 行情数组 | 无 |
| 虚拟列表 | `VirtualList.tsx` | 长列表渲染 | 任意行 | 无 |
| 决策条 | `terminal/DecisionStrip.tsx` | 单个专题的判断摘要 | 汇总行 | 无 |

**复用约定**：图形组件不自己发请求（行情类面板除外）；颜色语义全站统一（涨红跌绿仅用于行情）；AI 生成内容与真实数据必须有视觉区分。

### 社媒发布模板（图片）

`templates/cards/` 提供一套可直接出图的社媒卡片模板（竖版 1080×1440 / 横版 1200×630）：封面、事件时间线、数据卡。纯 HTML + CSS，`render.mjs` 用 headless Chrome 截图，零 npm 依赖。

| 模板 | 用途 |
|---|---|
| `cover.html` | 专题封面：标题 + 日期 + 一句判断 |
| `timeline.html` | 事件时间线：3–6 条事件 |
| `stat.html` | 数据卡：一个大数字 + 说明 |

用法与字段见 `templates/cards/README.md`；品牌色集中在 `theme.css` 的 `:root`。

## 4. 性能约定

- 首屏只走裁剪后的 `/api/state`；
- 完整时间线按需拉取，展开后不被轮询缩回；
- 长列表用虚拟滚动；
- 行情类高频数据走旁路端点，不进事件视图（否则签名变化会触发写放大）。

## 5. 代码位置

| 路径 | 职责 |
|---|---|
| `src/modules/present/pages/` | 页面级组件与路由 |
| `src/modules/present/components/` | 展示组件与可视化模板 |
| `src/modules/present/store/newsStore.tsx` | 全站状态（hydrate / 轮询 / 手动刷新） |
| `src/modules/present/components/terminal/` | 终端形态的成套组件 |
