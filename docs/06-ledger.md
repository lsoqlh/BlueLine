# 预测账本与复核方法

账本分开保存生成时的判断和到期时的核对结果。复核一条判断，需要知道当时能看到什么、到期后查了什么，以及谁作出了判定。规则和大语言模型（LLM）都参与裁决，模型的结论可能随输入、版本或重复调用而变化。

## 1. 读一条记录

在 `forecast_events` 表中，专题事件的结果预测对应 `kind='event'` 且 `pred_type='result'`。已公布的日历事项单列，不应混入结果预测的命中统计。

| 字段 | 复核问题 |
|---|---|
| `id`、`story_id`、`title`、`rationale` | 哪个专题提出了什么判断，理由是什么？ |
| `date`、`date_precision`、`date_sensitivity`、`created_at` | 按指定日期窗口还是从生成时起的观察期核对？ |
| `resolution_source`、`falsification` | 有无指定核对来源和证伪条件？ |
| `evidence_event_ids` | 生成时引用了哪些站内事件？ |
| `generation_version` | 生成时使用哪一版规则？旧记录可能为空。 |
| `superseded_at`、`superseded_by` | 是否已被后续预测替换？批量替换时可能没有对应的新编号。 |
| `verdict`、`verdict_at`、`verdict_note`、`graded_by` | 何时得出什么结果，由谁评估，理由是什么？ |

生成时，系统按提供给模型的候选事件筛选引用，去重后最多保留 6 条。一般要求至少一条有效引用。时间线不足 3 条且经强制生成时，可能没有引用。编号有效只能证明该事件在候选集合中，仍需核对原文是否支持预测。

## 2. 区分记录状态

- **待验证**。`verdict` 和 `superseded_at` 均为空。尚未到期、数据尚未到齐或处理延迟都可能造成这种状态。
- **已替换**。刷新可能将旧判断标记为 `superseded_at` 非空。保留这些行便于查看预测变化，常规到期裁决会跳过它们。
- **已判定**。`hit`、`partial`、`miss` 分别表示命中、部分命中和未命中。判断日期与结果时要同时看原条件。
- **无法证实**。`unverifiable` 可能源于有效证据不足，也可能是逾期未处理后的归档。它和未命中的含义不同。

先检查 `graded_by`。`code` 表示程序规则，`llm` 表示模型评估，`llm-recheck` 表示模型复评。`backfill` 表示超期归档，不能据此推断已查遍所有来源。详细流程见[预测模块](modules/04-predict.md)。

## 3. 查生成与裁决时的资料

在采用规范化表的新流程中，`forecast_decisions` 记录 `generate` 和 `grade` 两个阶段的输入与结果。下面的只读查询按预测编号回看记录。

```sql
SELECT phase, cutoff, rule_version, inputs, outcome
FROM forecast_decisions
WHERE forecast_id = :forecast_id
ORDER BY seq;
```

1. 对照 `generate` 的候选编号、生成版本、输出和 `evidence_event_ids`，核查生成时的引用。
2. 对照 `grade` 的时间截止点、后续事件片段和外部核验资料，检查引用是否与原判定条件相符。
3. 有勘误时留意修改时间。今天的事件正文可能已发生变化。旧记录和超期归档可能缺少上述阶段记录。

读者页面的验证引用取自最近一次 `grade` 记录的 `outcome.refs`，并检查结果、裁决时间、专题关联和事件可见性。不能把生成时的 `evidence_event_ids` 或模型看到的所有候选事件当作实际验证引用。外部资料和旧记录可能没有可展示的站内事件链接。

这些资料有助于审计一次决定。模型重跑无法保证逐字一致，外部来源也可能更新或失效。

## 4. 统计时保留分母

报告历史结果时，应说明时间范围、样本量、覆盖的专题、生成版本以及部分命中的计算方式。单列待验证、已替换和无法证实的数量。下例只统计未被替换的结果预测，按生成版本和状态分组，`NULL` 版本表示旧记录。

```sql
SELECT generation_version, COALESCE(verdict, 'pending') AS status, COUNT(*) AS n
FROM forecast_events
WHERE kind = 'event' AND pred_type = 'result' AND superseded_at IS NULL
GROUP BY generation_version, verdict
ORDER BY generation_version, verdict;
```

本例按当前预测列表的条件筛选。全量统计函数还会保留已被替换但已有结果的历史记录，使用 `superseded_at IS NULL OR verdict IS NOT NULL`。页面还可能按专题可见性、日期和产品模式筛选，结果不一定相同。
