# 数据模型：事件为树干，两个视图

> 一条新闻只存一次。专题（story）和公司（entity）都是挂在同一批事件上的**视图**，
> 不是事件的副本。这份模型的目的只有一个：**同一件事永远只有一份记录，且能回溯到来源。**

---

## 1. 三棵树

```
                    ┌────────────────────────────┐
                    │ events   （树干，唯一真源） │
                    │ 标题/日期/摘要/地点/引文    │
                    └───────────┬────────────────┘
                                │
        ┌───────────────────────┼───────────────────────┐
        │                       │                       │
   story_events            event_entities          event_sources
   （→ stories 专题视图）   （→ entities 公司视图）   （→ sources 溯源链）
        │                       │                       │
   event_subject_tags ──────┘                       sources（信源注册表）
```

## 2. 核心表

### 2.1 `events`（树干）

| 列 | 说明 |
|---|---|
| `id` | 事件 id（稳定，跨版本可引用） |
| `date` | 事件发生时间（ISO8601） |
| `title` / `summary` | 标题与摘要（**摘要只写事实，不代拟评论**） |
| `major` | 是否要闻 |
| `place` / `lat` / `lon` | 地点与坐标（当前覆盖 10.3%，见 `04-provenance.md`） |
| `source_quote` | **原文引文**：当时读到的原句（可追溯的关键字段） |
| `origin` | 入库路径（发现/回填/人工/迁移…） |
| `correction` | 勘误记录（改了什么、何时、为什么） |
| `created_at` / `updated_at` | 入库与更新时间 |
| `enriched` | 是否已结构化（raw 层与富化层的分界） |
| `keywords` / `quantities` | 结构化产出（关键词、数值） |

> 设计要点：`source_quote` 与 `correction` 是普通收集器最容易漏掉、但**决定能不能自称"可追溯"**的两列。

### 2.2 `stories`（专题视图，仅 `kind='topic'`）

`id / kind / title / dek / status / urgency / position / pinned / primary_tag / tags / tickers / forecast / last_refreshed_ms / …`

- `tags`、`tickers` 是 **JSON 缓存列**，由该专题 `is_primary=1` 的事件聚合得到；真源是关联表。
- 专题不是容器，是**查询定义**：`query` + 检索窗口决定了它每次刷新抓什么。

### 2.3 `entities`（公司视图）

`ref / type / name / name_zh / aliases / ticker / featured / tracked / metadata / canonical_ref / …`

- `canonical_ref`：别名归一到主实体（防止「同一家公司三个 ref」）。
- `tracked`：是否值得持续采集；`featured`：是否进导航（白名单已退化为推荐位，**任何被事件提及的公司都会自动建实体**）。

### 2.4 关联表

| 表 | 键 | 语义 |
|---|---|---|
| `story_events` | `story_id, event_id, is_primary, added_by, added_at` | `is_primary=1` 表示「该专题抓取/创建了这条事件」，由它负责刷新 |
| `event_entities` | `event_id, entity_ref, mention_count, origin` | `origin` 记录链接来源（7 种，见 ）；`evidence` / `llm-unverified` 走 `linkVerdict`，`llm-name` 走名字出现校验；采集、日历、公司行动与 ticker 合并是结构性/数据源路径 |
| `event_subject_tags` | `event_id, tag, is_primary` | 事件 → 层级标签（点路径） |
| `subject_tags` | `path, name_zh, parent, position` | 标签字典（单一真源在 `server/modules/process/taxonomy.mjs`） |
| `event_sources` | `event_id, source_id, url` | **溯源主链**：这条事件来自哪个信源、原文在哪 |
| `sources` | `id, name, tier, score, note, url` | 信源注册表；`tier` = mainstream / official / state_media / osint / wire / rumor |

### 2.5 `event_entities.origin` 取值

| origin | 语义 | 写入路径 |
|---|---|---|
| `evidence` | 文本命中实体名/别名/代码（≥3 字符词边界） | `linkVerdict` 判为 evidence |
| `llm-unverified` | 模型提名，但实体名缺失/文本无法验证 | `linkVerdict` 非 evidence 的暂收档 |
| `llm-name` | LLM 逐字照抄名称、词典未命中，但名字确实出现在文本 | 新建实体后挂链 |
| `stock-sweep` | 个股 sweep 的属主链接（检索 query 即公司名+代码） | 结构性兜底，不因文本裁决 reject 跳过 |
| `calendar` | 日历事实（`srv-cal-*`）注入事件→公司 | 日历注入路径 |
| `corporate-action` | 公司行动（分红/除净等 `srv-div-*`）注入时间线 | 公司行动注入路径 |
| `ticker-merge` | 重复/补零 ticker 合并后迁移事件链接 | `scripts/merge-duplicate-tickers.mjs`、`merge-hk-padded-tickers.mjs` |

> 实测分布（2026-12-09，`event_entities` 共 30,246 行）：`evidence` 27,604 / `stock-sweep` 1,836 / `llm-name` 421 / `llm-unverified` 152 / `calendar` 116 / `corporate-action` 101 / `ticker-merge` 16。
>
> 口径：`evidence` 才是文本证据命中；`llm-unverified` 是「模型说有、文本验不了」的暂收档，可被审计推翻；有名称可验证但文本未命中则直接拒绝，不落链接。其余四类是采集/日历/公司行动/合并等结构性路径，不冒充文本证据。


## 3. 完整性约束与坑

- 关联表的 `event_id` 都是 **`ON DELETE CASCADE`**：删事件会静默带走链接行。任何「清理事件」的脚本必须先并链后删。
- `forecast_events.evidence_event_ids`、`management_statements.id` 是**非 FK 的文本内嵌 id**：删事件后悬空但不报错——更隐蔽，需要审计脚本兜底。
- 关联解除要区分「真删」与「空壳」：`last_refreshed_ms = 0` 的新记录不能把迁移/回填建好的关联误删。
- 事件 id 在迁移后可能变化（`legacy-hidden-idx` 等标记），账本引用必须能容忍。

## 4. 旁路表：高频数据不进事件视图

| 表 | 内容 | 写入路径 |
|---|---|---|
| `stock_market` | 个股行情（snapshot/history JSON） | cron 批刷 + 收盘探测 + 请求驱动懒补 |
| `commodity_market` | 商品现货/期货/日频 | 同上（按 symbol/kind 主键） |
| `company_fundamentals` | 财务与行业（TTM + 4 年序列） | 离线回填（免费源，24h 幂等） |
| `company_factors` | 要素引擎快照 | 零 LLM、幂等整行覆盖 |
| `entity_relations` | 产业链关系边（input/output/substitute/complement） | 手写种子 + 抽取 |
| `management_statements` | 管理层表态（事件级/公告级） | worker 双循环 |

**为什么必须旁路**：这些数据高频变化（分钟级），一旦进 `stories[].events`，签名每次变化都会触发前端回传，形成写放大。旁路表由独立端点直读，不进 `assembleState`。

## 5. 读写契约

- **读**：`assembleState` 把规范表 JOIN 回 `{stories[], sources, meta}`；HTTP 边界裁剪每个 story 至最近 40 条事件（`eventsTruncated/eventTotal` 标记），完整时间线走 `/api/story/:id/events`。
- **写**：`persistState` 增量 upsert；标签/tickers/来源取并集（`INSERT OR IGNORE`）；关联只在真正刷新过（`last_refreshed>0`）时才解除。
- **版本化**：旧 blob 表（`*_legacy`）在 cutover 后保留一个稳定窗口作回滚，之后显式清理（`scripts/drop-legacy-tables.mjs --yes`）。

## 6. 当前规模（截至 ，只读复算）

| 对象 | 行数 |
|---|---:|
| `events` | 37,319 |
| `event_sources` | 45,878 |
| `sources` | 4,408 |
| `stories`（topic） | 285 |
| `entities` | 1,003 |
| 库体积 | 约 296 MB（其中行情旁路 `stock_market` 占 60.9%） |

> 复算 SQL（`node:sqlite`，`readOnly: true`；库在持续采集，行数会随后续写入变化）：
>
> ```sql
> SELECT COUNT(*) FROM events;                                  -- 37,319
> SELECT COUNT(*) FROM event_sources;                           -- 45,878
> SELECT COUNT(*) FROM sources;                                 -- 4,408
> SELECT COUNT(*) FROM stories WHERE kind = 'topic';            -- 285
> SELECT COUNT(*) FROM entities;                                -- 1,003
> SELECT SUM(pgsize) FROM dbstat WHERE name = 'stock_market';   -- 180,183,040 B
> PRAGMA page_count; PRAGMA page_size;                          -- 72,287 页 × 4,096 B/页；行情占比 60.9%
> ```

> 数据截至 2026-12-09（本次只读复算；库在持续采集，行数会随后续写入变化）。
