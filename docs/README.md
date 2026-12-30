# 文档索引

[本地演示](../README.md) · [公测清单与计划](public-beta.md) · [升级与回退](upgrade-2026-12.md) · [版本记录](../CHANGELOG.md)

## 四个板块

| 板块 | 文档 | 内容 |
|---|---|---|
| 1 · 新闻来源 / 获取 | [`modules/01-collect.md`](modules/01-collect.md) | 源分层、检索降级链、熔断、心跳 |
| 2 · 新闻过滤 / 处理（含归类） | [`modules/02-process.md`](modules/02-process.md) | 事件化、去重、归类、证据裁决 |
| 3 · 新闻展示 / 网页 UI | [`modules/03-present.md`](modules/03-present.md) | 页面、数据契约、**可视化模板** |
| 4 · 新闻预测 / 裁决 / 复盘 | [`modules/04-predict.md`](modules/04-predict.md) | 生成闸门、裁决、复盘、版本化 |

## 支撑文档

| 文档 | 内容 |
|---|---|
| [`00-positioning.md`](00-positioning.md) | 四个板块的定义与成功判据 |
| [`01-architecture.md`](01-architecture.md) | 模块边界与整体架构 |
| [`02-data-model.md`](02-data-model.md) | 事件为中心的规范化数据模型 |
| [`04-provenance.md`](04-provenance.md) | 可追溯性与数据保留 |
| [`05-governance.md`](05-governance.md) | 单人 + 多 agent 的协作方法（模板） |
| [`06-ledger.md`](06-ledger.md) | 账本：让判断可以被裁决 |
| [`07-deploy.md`](07-deploy.md) | 部署与运维（脱敏） |

## 三条贯穿全文的原则

1. **事件是唯一真源**：专题与公司只是视图。
2. **可追溯高于量**：没有来源与时间的条目，不算收集到的数据。
3. **显式失败**：不静默降级、不静默回退、不假装成功。
