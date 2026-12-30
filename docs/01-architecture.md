# 架构

> 目标：一个单人可维护、零外部框架依赖、能长期跑的新闻数据收集器。
> 所有设计选择都服从三条约束：**能跑很多年**、**数据可追溯**、**出问题能定位**。

---

## 1. 全局图

默认产品是宏观阅读器。full 版保留企业资料、市场数据、基本面分析和历史预测。两种模式都只对新闻专题生成新预测。

```mermaid
flowchart TD
    Browser[浏览器] --> Web[HTTP 服务]
    Web -->|按页查询与编辑| DB[(SQLite)]
    Web -->|提交请求| Queue[SQLite 任务表]
    Queue --> Worker[独立 worker]
    Worker -->|检索和模型调用| Providers[外部服务]
    Worker -->|复核版本与租约| DB
    Worker -->|保存回执| Queue
    Web -->|查询进度| Queue
```

图示为 `BLUE_LINE_JOBS=1` 的部署方式。任务表与业务表位于同一 SQLite 文件。启用前在两个进程上核对环境与代码版本，参阅[部署与回退](07-deploy.md)。默认仍使用兼容路径，已有部署可以分阶段迁移。显式发起的分析、预测及尚未迁移的管理操作仍由 HTTP 服务处理。

## 2. 为什么是零依赖 Node

- **可维护性**：依赖越少，五年后还能跑的概率越高。后端不用 Express/Fastify，只用 `node:http`；不用 ORM，只用 `node:sqlite`（Node 26 内置）；不引构建工具链。
- **可审计**：路由是 `if (pathname === '/api/...')` 的线性表，谁能读、谁要鉴权一眼可见（见 `server/index.mjs` 的 `ROUTE_METHODS`）。
- **代价**：手写路由意味着没有中间件生态，跨域、限流、体解析都要自己写——但这也让「哪些端点有副作用」变得显式。

前端依赖同样克制：只有 React + 路由 + 少量可视化库（`d3-geo`/`topojson`）。

## 3. 模块边界

| 模块 | 职责 | 不该做的事 |
|---|---|---|
| `index.mjs` | HTTP 路由、SSE、鉴权、启动编排 | 不含业务算法 |
| `pipeline.mjs` | cron 编排、预测/裁决/晨报调度 | 不 import `index.mjs`（防环） |
| `retrieval.mjs` | 多源检索（GDELT/RSS/付费源）、超时与熔断 | 不写库 |
| `structuring.mjs` | 检索结果 → 结构化事件（LLM 分块并发） | 不决定专题归属 |
| `materialize.mjs` | 专题/实体落地与刷新周期 | 不做检索 |
| `llm.mjs` | 主备 LLM 调用、并发闸、退避、计价 | 不含 prompt |
| `prompts.mjs` | 全部提示词（单一文件，便于审计） | 不含 IO |
| `db/access.mjs` | 规范化表读写、`assembleState` 组装 | 不含 HTTP 概念 |
| `limits.mjs` | 全部旋钮（配额/并发/TTL/批次） | 不含逻辑 |
| `modules/process/job-handlers.mjs` | 执行刷新与后续预测，校验写入版本并提交回执 | 不控制 HTTP 或定时器 |
| `shared/job-requests.mjs`、`shared/job-processor.mjs` | 保存请求、认领、续租、恢复和调度 | 不判断内容或预测质量 |
| `shared/forecast-budget.mjs` | 在自动预测调用前预留次数和费用 | 不改变其他模型任务的重试策略 |
| `task-queue.mjs` | 长任务落表、租约、防双认领 | 不执行任务 |

**原则**：模块间只经显式导出耦合；`pipeline` 通过注入拿 `structuring`，避免循环依赖。

## 4. 读取与写入

- `scopeForPath` 按路由选择 `/api/view/today`、`/api/view/ledger`、`/api/view/story/:id` 或轻量视图。完整时间线按需读取。`GET /api/state` 留给兼容客户端和管理工具。
- 多次查询在同一 SQLite 读快照中完成。缓存同时检查本连接写入与其他连接的变化。异步组装期间有写入时丢弃混合结果。
- `withStateWrite` 在读取当前记录前获得写锁。提交前再次核对任务租约，冲突时放弃过期结果。事务内禁止检索、模型调用和其他网络等待。
- 定时预测先暂存结果。只有通过版本核对的专题才能在同一事务中变更活跃预测、审核记录和专题状态。独立 worker 模式下，定时任务在最终检查点排入后续预测，worker 从已提交的版本取证。
- V2 写入仍由 `BLUE_LINE_V2_WRITE` 控制。客户端先选定写入协议，若已有请求发出且结果不明，暂停重放并重新读取。旧合并路径在写锁内读取最新状态。

## 5. 管理接口过渡期

所有任务查询和提交均需管理员鉴权。以下契约自 v0.1.0 Public Beta 起提供。兼容接口至少保留一个已公告的发布周期。只有在内置客户端、运维脚本和支持中的版本均完成迁移后才公布移除版本。目前没有删除日期。

| 操作 | 新客户端 | 兼容路径 |
|---|---|---|
| 刷新 | `POST /api/sweep` 发送 `canonical: true`、已保存的 `storyId`、查询条件及唯一 `progressId` | 旧客户端仍可读取候选事件。无进度 ID 的请求仍可同步返回 |
| 查结果 | 收到 `202` 后凭 `jobId` 调用 `GET /api/admin/jobs/:id`。若响应丢失，按 `sweep:<progressId>` 查询 | 无 `jobId` 时由 `/api/progress` 推送结果 |
| 运行定时任务 | `POST /api/admin/run-cron` 可带 `Idempotency-Key`。独立 worker 返回 `jobId` | 原定时器保留原响应 |
| 编辑 | 在支持的服务器上使用 V2 单项操作 | 旧的 `POST /api/state` 合并保留，禁止失败后自动跨协议重放 |

例如，已保存专题可提交 `{"canonical":true,"storyId":"energy","query":"energy","progressId":"refresh-20261230-001"}`。任务状态有 `queued`、`running`、`done`、`skipped`、`failed` 和 `interrupted`。在独立 worker 模式下，相同请求 ID 和相同输入得到原回执。改变输入复用 ID 会返回 `409`。连接中断时先查询，切勿自动换 ID 重发。

`result.committed` 返回 `storyId`、`revision`、`addedIds`、`merged` 与 `replaced`。浏览器按回执重读视图，不再合并候选或再次请求预测。证据补充、回填、显式 `skipAutoForecast`、已关闭专题和个股均不触发自动预测。新增事件且符合条件的专题在同一事务中记录后续任务，回执附 `forecastJobId`。已有预测超过 24 小时才算过期，空结果冷却满 24 小时即可重试。

自动预测由 `forecast_attempts` 记录提供商、步骤、次数和预计或已确认的费用。先预留生成和复核，实际复核前按请求重新计价。调用结果不明时保留当日额度，整个操作最多额外派发一次，切换提供商也占用该次数。费用和次数均允许时才能重试。未确认的预测不能清空现有记录。费用依据配置的单价估算，运营者仍需核对提供商账单。

## 6. 高频数据走旁路

行情、基本面这类高频易变数据**不进事件视图**：

- 独立的旁路表（`stock_market` / `commodity_market` / `company_fundamentals` …），只存 `payload` + 时间戳；
- 由独立端点直读（`/api/stock/snapshot` 等），不进 `assembleState`；
- 理由：价格一变就改事件签名，会触发前端整包回传，形成写放大。

这是本项目最重要的一条架构纪律，见 `02-data-model.md` 。

## 7. 可观测性

- `/api/health`：LLM 余额与日花费、各数据源用量台账、SSE 连接数、cron 上次运行、任务队列积压。
- `source_heartbeat` 表：每个信源与管线的最近心跳；超阈值告警，恢复也告警。
- `scripts/db-doctor.mjs`：只读体检（孤儿行、FK 违例、重复、体积构成）。

## 8. 失败策略

| 场景 | 策略 |
|---|---|
| LLM 主供应商 429/503 | 指数退避 → 连续失败熔断 → 切备用供应商 |
| 新闻源失败 | 熔断降频，切下一源（付费 → GDELT → RSS） |
| 预算超限 | 自动预测均受预算限制，包括手动刷新触发的后续任务 |
| 写库失败 | 不静默回退；错误外显，前端标脏重试 |
| 进程崩溃 | 任务表租约超时后可被重新认领 |

**总原则**：宁可显式失败，也不静默降级——收集器最怕的是「看起来在跑，其实没抓到」。
