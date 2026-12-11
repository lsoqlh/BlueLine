# 架构

> 目标：一个单人可维护、零外部框架依赖、能长期跑的新闻数据收集器。
> 所有设计选择都服从三条约束：**能跑很多年**、**数据可追溯**、**出问题能定位**。

---

## 1. 全局图

```
浏览器 (React 19 + Vite)
   │  GET /api/state（只读轮询 + ETag/304）        SSE /api/v2/stream、/api/progress
   ▼
┌──────────────────────────────────────────────────────────────┐
│ web 进程  server/index.mjs                                    │
│   · 手写路由（http 模块，无 Web 框架）                          │
│   · 静态/预渲染页、限流、鉴权                                   │
│   · cron 编排入口（pipeline.mjs）                               │
└───────┬──────────────────────────────────┬───────────────────┘
        │                                  │
        ▼                                  ▼
┌───────────────┐                 ┌──────────────────┐
│ SQLite        │◀────────────────│ worker 进程       │
│ node:sqlite   │                 │ server/worker.mjs │
│ WAL           │                 │ 旁路同步/长任务    │
└───────┬───────┘                 └──────────────────┘
        │
        ▼
┌──────────────────────────────────────────────────────────────┐
│ 外部：新闻检索源 · LLM（主/备）· 行情源 · 公告源                │
└──────────────────────────────────────────────────────────────┘
```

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
| `task-queue.mjs` | 长任务落表、租约、防双认领 | 不执行任务 |

**原则**：模块间只经显式导出耦合；`pipeline` 通过注入拿 `structuring`，避免循环依赖。

## 4. 数据进出：一个契约，两个路径

- 对前端只有一个契约：`GET /api/state → {stories[], sources, meta}`，其中 story 带 `events[]`。
- `db/access.mjs` 的 `assembleState` 把规范化表 JOIN 回这个形状；`persistState` 拆解为增量 upsert。
- **读的边界做裁剪**：每个 story 只回最近 40 条事件 + `eventsTruncated/eventTotal`，完整时间线走 `/api/story/:id/events`。裁剪只发生在 HTTP 边界，写路径永远全量。
- 目标：首屏包体可控，且**裁剪不改变 304 语义**（ETag 按裁剪后计算）。

## 5. 长任务：202 + 任务表 + SSE

检索/结构化是分钟级任务，不适合同步 HTTP：

1. `POST /api/sweep` 立即返回 `202` 与任务 id；
2. 任务落 `task_queue`（`type:key` 部分唯一索引，保证同类型同时只有一个 running，web/worker 双进程都拦得住）；
3. 进度经 `/api/progress?id=` 的 SSE 推 `phase` 与最终 `result`；
4. 租约（lease）防止进程崩溃后任务永久卡死。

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
| 预算超限 | cron 自动任务门控；手动任务不受门控 |
| 写库失败 | 不静默回退；错误外显，前端标脏重试 |
| 进程崩溃 | 任务表租约超时后可被重新认领 |

**总原则**：宁可显式失败，也不静默降级——收集器最怕的是「看起来在跑，其实没抓到」。
