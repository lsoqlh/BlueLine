# CLAUDE.md

本文件是给 AI 编程助手（以及人类贡献者）的**项目速览**。产品定位与完整方法见 [`docs/`](docs/)。

## 这是什么

一个**可追溯历史的财经新闻数据收集器**：多源采集 → LLM 事件化 → 去重 → 落库（SQLite）→ 时间线浏览。
事件是唯一真源；专题与公司是事件的视图；每条事件必须能回溯到信源与原文 URL。

项目由四个板块构成：**来源/获取、过滤/处理（含归类）、展示/UI、预测/裁决/复盘**（见 `docs/00-positioning.md`）。
板块 4 只做**专题事件**的预测与判定（见 `docs/06-ledger.md`）。

## 技术栈

- 后端：零依赖 Node（`node:http` + `node:sqlite`），Node ≥ 26
- 前端：React 19 + TypeScript + Vite 7 + Tailwind 3，无状态管理库，一个 Context 持有全站状态
- 数据库：单个 SQLite（WAL），规范化表 + 旁路表
- LLM：DeepSeek 主 + 火山方舟 Doubao 备，熔断切换

## 常用命令

```bash
npm run server    # 后端 127.0.0.1:8787
npm run dev       # 前端 127.0.0.1:3000（/api 代理到 8787）
npm run build     # tsc -b && vite build
npm run typecheck # tsc -b
npm run lint      # eslint
npm run ci        # 仓库机检（lint + tsc + node --check + check-* 家族）
node scripts/db-doctor.mjs             # 库体检（只读）
node scripts/rebuild-derived-state.mjs # 衍生数据重建（默认 dry-run）
```

## 目录

```
server/      采集器主体（路由、检索、结构化、存储、cron）
  db/        规范化表读写（assembleState / persistState）
src/         React 浏览层
scripts/     运维与数据工具
deploy/      Caddy + systemd 部署样例
docs/        方法学文档
```

## 硬规则（改代码前先看）

1. **事件只存一份**。新增功能优先做视图，不要复制事件到新表。
2. **高频数据走旁路**：行情/基本面/表态不进 `stories[].events`，否则签名变化会触发写放大。
3. **不静默降级**：抓取/写库失败要外显，不要 `catch` 后假装成功。
4. **删数据是单向门**：关联表 `ON DELETE CASCADE`，删事件会带走链接；重建脚本必须先 dry-run，并证明「删除面 ∩ 账本引用集 = 0」。
5. **口径变更升版本**：影响判定/统计的改动，要能在数据里看出「哪一版产生的」。
6. **密钥只进 `server/.env`**，永不提交；`.env` 已在 `.gitignore`。
7. **数据不进仓库**：`server/blueline.sqlite` 与各类缓存台账均已忽略，不要为了「方便」提交。

## 验证

- 提交前跑 `npm run ci`；
- 网页改动用 headless 浏览器核对渲染/溢出/控制台错误（`scripts/verify-ui.mjs`）；
- 涉及数据模型/契约的改动，先写一份说明进 `docs/`，再动代码。

## 开源边界

公开方法、代码、架构；**不公开**新闻数据、用户数据、密钥、供应商合同与内部台账。
