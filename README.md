# BlueLine

**一个可追溯历史的财经新闻数据收集器。**
把每天流过的新闻变成一条条带来源、带时间、可回溯、可重建的历史事件；攒得越久，越有价值。

> 本项目**公开方法与代码，不公开数据**。仓库内不含任何新闻库、用户数据或密钥。

---


![专题总览界面](docs/assets/screenshot-home.png)

## 四个板块

| # | 板块 | 一句话 | 代码 | 文档 |
|---|---|---|---|---|
| 1 | **新闻来源 / 获取** | 把外部信号抓进来 | `server/modules/collect/retrieval.mjs` 等 | [01-collect](docs/modules/01-collect.md) |
| 2 | **新闻过滤 / 处理（含归类）** | 文章 → 事件 → 专题/公司/标签 | `server/modules/process/structuring.mjs` 等 | [02-process](docs/modules/02-process.md) |
| 3 | **新闻展示 / 网页 UI** | 事件库 → 页面、时间线、图形 | `src/modules/present/pages/` `src/modules/present/components/` | [03-present](docs/modules/03-present.md) |
| 4 | **新闻预测 / 裁决 / 复盘** | 对专题推演后续事件并判定对错 | `server/pipeline.mjs` 等 | [04-predict](docs/modules/04-predict.md) |

AI、可视化、Web 不是并列的一级板块，而是上面某个板块的组成部分：

- **AI（LLM）**：板块 2 的结构化引擎、板块 4 的推演引擎；
- **可视化**：板块 3 的渲染层（地图 / 折线 / 时间轴 / 账本视图）；
- **Web / 框架**：板块 3 的载体。

## 数据流

```
 外部源 ──▶ ① 获取 ──▶ 原始素材 ──▶ ② 处理 ──▶ events（唯一真源）
                                                      │
                              ┌───────────────────────┼───────────────────────┐
                              ▼                       ▼                       ▼
                         story_events            event_entities          event_sources
                         （专题视图）             （公司视图）             （溯源主链）
                              │
                    ┌─────────┴─────────┐
                    ▼                   ▼
              ③ 展示 / UI          ④ 预测 / 裁决 / 复盘
              （页面与图表）          （专题事件账本）
```

**核心主张**：事件是树干，专题与公司只是挂在同一批事件上的两个视图；每条事件必须能回溯到「哪家媒体、什么时间、原文在哪、当时引用了什么」。

## 可追溯性：五级阶梯

| 级别 | 判据 | 本项目现状 |
|---|---|---|
| L1 | 有信源名 | 95.6% |
| L2 | 有原文 URL | 85.1% |
| L3 | 有入库时间 + 原文引文 | 0.02% 引文（主要缺口） |
| L4 | 有勘误记录 | 流程建立中 |
| L5 | 有后续复盘（板块 4） | 见 [账本](docs/06-ledger.md) |

判据全部可机检，定义与缺口见 [可追溯性](docs/04-provenance.md)。

## 快速开始

要求 **Node.js ≥ 26**（依赖内置 `node:sqlite`）。

```bash
npm install

# 可选：配置数据源与 LLM（不配也能跑，自动降级到免费源 GDELT / Google / Bing RSS）
cp server/.env.local.example server/.env

npm run server   # 后端 127.0.0.1:8787，首次启动自动初始化空库（也可先跑 node scripts/init-db.mjs）
# 端口被占用时：BLUE_LINE_PORT=8798 npm run server；前端 BLUE_LINE_API_PROXY=http://127.0.0.1:8798 npm run dev -- --port 3002
npm run dev      # 前端 127.0.0.1:3000（/api 代理到 8787）
```

常用命令：

```bash
npm run build          # tsc -b && vite build
npm run typecheck      # tsc -b
npm run lint           # eslint
npm run ci             # 仓库机检（lint + tsc + node --check + check-* 家族）
node scripts/init-db.mjs                # 初始化空库（幂等；服务端首启也会自动做）
node scripts/db-doctor.mjs              # 库体检（只读）
node scripts/rebuild-derived-state.mjs  # 衍生数据重建（默认 dry-run）
```

## 目录

```
server/          板块 1/2/4 的实现（零依赖 Node）
  db/            规范化表读写
  pipeline.mjs   采集编排 + 预测/裁决
src/             板块 3：React 浏览层
  modules/present/  页面、组件、可视化模板、状态
  types/ data/      共享类型与静态数据
scripts/         运维与数据工具
templates/cards/ 社媒发布图片模板（HTML + headless 截图）
deploy/          Caddy + systemd 部署样例
docs/            方法学文档（四板块 + 支撑文档）
```

## 文档

| 文档 | 内容 |
|---|---|
| [docs/00-positioning.md](docs/00-positioning.md) | 四板块定义与成功判据 |
| [docs/modules/](docs/modules/) | 每个板块一篇：职责、输入输出、代码位置 |
| [docs/01-architecture.md](docs/01-architecture.md) | 模块边界与关键取舍 |
| [docs/02-data-model.md](docs/02-data-model.md) | 事件为中心的规范化模型 |
| [docs/04-provenance.md](docs/04-provenance.md) | 可追溯性与数据保留 |
| [docs/05-governance.md](docs/05-governance.md) | 多 agent 协作方法（模板） |
| [docs/06-ledger.md](docs/06-ledger.md) | 账本：让判断可以被裁决 |
| [docs/07-deploy.md](docs/07-deploy.md) | 部署与运维（脱敏） |

## 开源边界

- **公开**：代码、架构、数据模型、四板块方法、治理模板、可视化模板。
- **不公开**：新闻数据库（`server/blueline.sqlite`）、用户数据、密钥、供应商合同。
- 仓库不含任何抓取产物；本地跑起来时数据由你自己的抓取产生。

## 支持与协作

个人项目，**不提供技术支持**，issue 与 PR 不保证回复。欢迎学习、fork、按自己的数据源改造。

## License

代码以 **Apache-2.0** 授权（见 `LICENSE`），包含明确的专利授权与商标条款。

**代码许可证不覆盖数据与内容**：站内新闻索引、摘要、数据库与各数据源抓取产物不在授权范围内；仓库本身不包含任何抓取产物。
