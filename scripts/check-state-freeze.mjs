#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// 「迁移 v1→v2」冻结令的**机检闸**。
//
// 冻结令条文：F1 不得扩 v1 状态模型 / F2 不得加 v1 页面 / F3 例外通道。
// 判据**可机检性逐条判定**：本脚本只实现其中被判定为「✅ 可机检」的那些；
//     被判「❌ 不可机检 / ⚠️ 只有弱判据」的三条，本脚本**显式声明不覆盖**，见文件尾
//     「本闸不覆盖（如实声明）」段——**豁免必须可数、可读、可复核**，不许静默省略）。
//
// **为什么要有这道闸**：（写路径服务端化）完成前，一边迁移一边给 v1 加东西 =
// 一边拆一边建。冻结令只有落成【机检】才算生效，否则是口号。
//
// ── 本脚本覆盖的 7 条判据（全部纯文本、零副作用、零 DB、零网）─────────────────
//   （★ **七条判据（F2-a/b/c/d + F1-b/d/f）的抽取现在共用同一条注释感知路径**：
//      \`commentAwareCodeLines\` / \`commentStrippedView\` —— 单行、行内、**跨行**块注释里的散文都不计数，
//   F2-b  `useNews()` 调用点：文件集合 ⊆ 允许清单 **且** 每文件调用次数不增
//   F2-c  `fetch('/api/state'` 调用点：文件集合 ⊆ 允许清单 **且** 每文件调用次数不增
//   F2-d  `src/App.tsx` 路由表新增 `<Route path=` 字面量 ⇒ 该文件必须出现
//         `useV2Query|useV2Stream|v2Api`（新增页面必须走 v2 取数）
//   F1-b  `/api/state` 响应**顶层键集**不增（现 4 键 stories/sources/meta/savedAt）
//   F1-d  `stripStoryDetailForClient` **摘除段键集合**：**新增 = 红；缩减 = 红**（现 7 键
// F1-f `truncateStateForClient` **摘除键集合**不增（现只有 `events` 一项 = 的已批核心动作
//         **函数锚点在、但一个 `delete` 都抽不到 ⇒ 也算红**——那是"摘除面被整体撤销"，不是迁移推进）
//
// ── ★★★ 两向总纲（约定 (b)；这是本闸的方向判据，供后人读）──────────
//   **【present 集合】增长 = 红（新增下发面）；【detach 集合】缩减 = 红（本该摘掉的字段又长回去了）。**
//   ⇒ 一句话：**"载荷两向都不许长"**。
//   · detach 集合 = **F1-d**（`stripStoryDetailForClient`，7 键）+ **F1-f**（`truncateStateForClient`，1 键）
//     ⇒ **两向都判**（新增 = 红 **且** 缩减 = 红）。
//   · present 集合 = **F1-b**（顶层 4 键：stories/sources/meta/savedAt）⇒ **新增/缺失均红**，
// 这是最终 对冻结响应契约的显式要求；抽取落空同样判红，不得抛 TypeError。
//   · F2-a/b/c（依赖面）：新增 = 红；依赖面消失 = 迁移推进 ⇒ 单侧。
//
//   **依赖面新增 = 红；消失 = 【不红】，但必须【点名可见】**（陈旧行只提示、**不阻塞**）。
//   **为什么依赖面不做成红（两条，都实测过）**：
//   ① **会误伤迁移本身**：此后每一次页面迁移（某文件离开依赖面）都会红，直到有人去改**被冻结的允许清单**
// 而这正是 ⊆ 设计当初要避免的"**每迁一页都要动冻结面**"。 该条那两次 exit 0
//      （`StockTerminal` 调用点 3→0、`ForecastLedger` 整文件退出依赖面）就是这条契约的人工实测。
//   ② **会造成"判据行与退出码互相矛盾"**：判据行逐字写「**消失不判红**：⊆ 语义」而退出码是 1 ——
//      这正是本仓反复在打的那类缺陷（**打印出来的字必须与判定一致**）。
//   ⇒ 陈旧行的价值在于**可见**（点名 + 每次运行的「陈旧行检查」一节），**不在于阻塞**。
//   ⇒ 该契约现由常驻臂看守：`★ ⊆ 契约（文件离开依赖面 ⇒ 不判红 + 点名）`。
//
// ── ★★ 依赖面允许清单是【⊆】；F1-b 响应四键是【==】，两者不得混用 ──
//   文件中**新增** import / 调用点 / 路由 ⇒ **红**；文件中**删除**依赖面 ⇒ **不红**。
//   ⇒ 依赖面清单是「上界」，迁移过程中它只会越来越宽松，绝不需要为了"保持不变"而维持清单。
//   ⚠ **方向已在上方「两向总纲」写死**（detach 集合缩减 = 红）；F1-f 在「函数锚点在、但抽不到
// 任何 `delete`」时判红，正是 把 `DETACH_LIST_EVENTS` 翻回 `false` 的回滚点形态
//     （见 `access.mjs` 该常量注释）。F1-b 则独立严格断言响应四键完整且无新增。
//     两向都有负控证明（F1-d / F1-f 各自两臂，见下「负控自检」）。
//
// ── ★★ 允许清单必须【当场量取】，不许从方案抄 ────────────────────────────────
// 的数字是**方案写作时**的（实测集合 16 → 17、`newsStore.tsx` 1,270 → 1,459 行）
//   从文档抄会立刻过期（"给会变的交付物发静态基线"是已知高频坑）。
//   ⇒ 本文件的 ALLOW_* 常量 = **本次开工时现取**，量取时刻见 MEASURED_AT_UTC；
//     每一项都带 provenance（来自哪个文件的哪一行），便于复核（复核命令见文件尾）。
//
// ── ★ 自带负控自检（照 `scripts/check-route-methods.mjs` 样板）─────────────────
//   断言的是**反方向**：块注释散文（单行 + 跨行）⇒ **必须绿、计数不变**（假阳性面），
//   同时保留"真调用 ⇒ 仍红"与"清单外真调用 ⇒ 仍红"的危险方向回归臂。
//   并**每次都打印**负控结果。理由（规则 14）：**"我加了一条断言"不是结论，
//   "我见过它为假"才是**——否则"新增 0 项"可能只是"什么都没抽到"。
//   负控全部在**内存字符串**上做（`skipped=true` 的哨兵输入），**不写任何文件**。
//
// ── 副本参数（规则 11「破坏性负控一律副本优先」）─────────────────────────────
//   `--root=<dir>` 可把被测仓根指向一份**真实目录副本**（**不要 symlink**）⇒
//   外部负控可以在 `$TMPDIR` 副本树上做，**真身 `src/`/`server/` 全程不被写**。
//
// 用法：
//   node scripts/check-state-freeze.mjs               # 正常机检
//   node scripts/check-state-freeze.mjs --verbose      # 额外列出每个依赖面的文件:行号
//   node scripts/check-state-freeze.mjs --root=/tmp/x # 对副本树求值（负控用）
//
// 退出码：0 = 7 条判据全绿 **且** 26 组负控全部"见过它为假" **且** 实跑臂数 == EXPECTED_ARMS（26）。
//    这样树上有**无关违规**（例如合法走 F3 的窗口期）时，不会把"别人的违规"误报成"本臂未击穿/判据空转"。
//    另有独立的一节「抽取空转检查」把**空转**与**未击穿**分成两个原因分别输出。
//  1 = 任一判据红 / 判据失效 / 负控未击穿 / 抽取空转。
//
// 边界：本脚本**只读源码做文本分析**，绝不 import `server/index.mjs`（import 会真的起服务、
// 监听端口并开 cron——机检绝不能有这种副作用）；也绝不 import `src/`。
// 文本级判据的通病是"改写法会让抽取落空" ⇒ 每条判据都带**抽取空转守卫**（抽到 0 项 = 报红，
// 而不是静默通过）。
// ─────────────────────────────────────────────────────────────────────────────

import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF_PATH = fileURLToPath(import.meta.url)
const SELF_SHA = createHash('sha256').update(readFileSync(SELF_PATH)).digest('hex')

const argRoot = process.argv.find((a) => a.startsWith('--root='))
const ROOT = argRoot ? argRoot.slice('--root='.length) : join(dirname(SELF_PATH), '..')
const VERBOSE = process.argv.includes('--verbose')

// ─────────────────────────────────────────────────────────────────────────────
// 允许清单（ALLOWLIST）——【当场量取】，量取时刻：:59:48Z（AEST 13:59）
// 量取方式：`grep -rn ... src/`（逐条 provenance 即下面每行的行号），**不从方案 抄**。
// 与方案数字的差异：方案 记 F2-a「16 个（09:20）→ 17 个（09:45，+CommodityPane）」
//   本次量到 **17 个**（含 CommodityPane）；F2-b 方案记「17 调用点 / 15 文件」，
//   本次量到 **18 调用点 / 16 文件**（+CommodityPane 的 1 个调用点）；
//   F2-c 方案记「5 处」，本次量到 **5 处**（一致）。
//   —— 差异**如实保留**，不为了对上方案而改数。
//
// ⚠ **provenance 行号的时效性（别把它读成缺陷）**：下面每一项带着「量取时刻那一行」的行号，
// 而**别的单随时会编辑 `src/`** —— 本次窗口内 就改过 `newsStore.tsx` / `StoryPage.tsx` /
//   `EventsPane.tsx` / `TodayPage.tsx`（实测行号因此整体位移，如 F2-c 的 `newsStore.tsx`
//   由 516/556/603/650 漂到 474/511/548/590）。**判据只比【文件集合 + 每文件次数】，从不比行号**
//   ⇒ 行号漂移**不会**造成假红/假绿；行号只是"当时是哪一行"的复核线索。
//   `--verbose` 打印的是**现观测行号**（可能与下面的量取行号不同），二者不一致**不是**缺陷。
// ─────────────────────────────────────────────────────────────────────────────
const MEASURED_AT_UTC = '2026-09-17T03:59:48Z'

/***
 *
 * （语法完全合法）。只有**实跑**看到 `负控 22/22`（比记忆少 3）才发现 —— **那是记忆，不是断言**。
 * 后人若再插一条到不可达处，读数会**静默下降**（26 → 25 → 24…）而**没有任何东西会红**：
 * 一个"看起来在、其实没跑"的检查，正是本仓反复出现的那类缺陷（**不可见的缺失**）。
 *
 * ⇒ 本常量 + 汇总处的 `armCountCheck` 断言是**第五层兜底**，**不替代**任何其它层：
 * ① 各臂自己的断言 ② 抽取空转检查 ③ 陈旧行检查 ④ 增量基线 ⑤ **臂数断言**。
 * 并且**每次运行都逐条打印臂清单**（让"26 条"是一个**可数清单**，而不是一个数字）。
 * ⚠ **新增/删除臂时必须同步改这里** —— 这正是它作为断言的意义：改了但没同步 ⇒ 立刻红。 */
const EXPECTED_ARMS = 26
//   「陈旧行检查」一节的**观察 + 提示**（不再进臂清单、不参与 exit code），同时新增
//   「★ ⊆ 契约（文件离开依赖面 ⇒ 不判红 + 点名）」⇒ **26 → 26（净 0）**。
//   ⇒ 正因为"一增一减"时**纯计数看不见**，本次**另加**关键臂 canary 断言（见 `REQUIRED_ARM_CANARIES`）：
//     只数个数不足以发现"某条承重臂被静默换掉"。

/**
 * **关键臂 canary（承重性质清单）**：这些臂各自看守今天被实测过的**承重性质**，
 * 一旦某条**静默消失**（被删/改名/被换掉），`armCanaryCheck` 会红 —— 补纯计数在"一增一减"时的盲区。
 * ⚠ 新增承重臂时把它的**名字片段**加进来；删除承重臂时必须**显式**从本表移除（= 一次有意识的动作）。
 */
const REQUIRED_ARM_CANARIES = [
  '⊆ 契约',
  '臂数断言 + 关键臂 canary 两向', // ⚠ 该臂在补充 9 改名（增 canary 两向）⇒ canary 必须同步（本行就是被 canary 自己抓出来的）
  '无关违规**免疫',
  '值被中和',
  'JSX 注释里的 <Route>',
]

/** 关键臂在位断言（纯函数 ⇒ 可被负控臂两向验证）。 */
function armCanaryCheck(arms, canaries) {
  const names = (arms ?? []).map((a) => a.criterion).join('\n')
  const missing = (canaries ?? []).filter((c) => !names.includes(c))
  if (missing.length) {
    return { ok: false, msg: `关键臂缺失 ${missing.length} 条：${missing.join('、')} ⇒ 有**承重性质的臂静默消失**（纯计数在"一增一减"时看不见）` }
  }
  return { ok: true, msg: `关键臂 ${canaries.length} 条全部在位（承重性质未被静默删除）` }
}

/**
 * 臂数断言（纯函数 ⇒ 可被负控臂**两向**验证：期望值不符必须红、相符必须绿）。
 * 与各臂自己的断言正交：它管"**有没有臂没跑**"，不管"某条臂判得对不对"。
 */
function armCountCheck(arms, expected) {
  if (!Array.isArray(arms) || arms.length !== expected) {
    const got = Array.isArray(arms) ? arms.length : '未知'
    return {
      ok: false,
      msg:
        `臂数不符：期望 ${expected}，实跑 ${got} ⇒ **有臂未被执行**` +
        '（典型成因：被插到 `return`/`continue` 之后的**不可达代码** —— `node --check` 不会报、语法完全合法）',
    }
  }
  return { ok: true, msg: `臂数 ${arms.length} == EXPECTED_ARMS ${expected}` }
}

/*** F2-a：`src/` 中 import `newsStore` 的文件（[文件,行号]；行号 = 那条 import 所在行）。 */
/***
 * ★★★ **F3 例外通道行**（`src/modules/present/components/WatchlistPanel.tsx`）—— **一行【记账】，不是永久豁免**。
 *
 * 它同时出现在两张表：**F2-a**（import `newsStore`，:` + '21' + `）与 **F2-b**（`useNews` 调用，:` + '46' + `）。
 * 加行日期 ****。三要件全做（缺一不可）：
 *
 * ① **通道**：迁移方案 **F3 条文** ——"新增的依赖面若确有必要 ⇒ ①落变更说明 ②在 `ALLOW_*` 里
 * 显式加行（带 provenance 行号）③留 CI 红→绿过程留痕"。
 * ② **变更说明**：\`\`
 * ** 补令第 2 批，"**选案 A：面板自持取数**"）—— 该节逐字写明
 * 「新增 \`useNews\` 取 \`ensureStoryEvents\` / \`storyEventsPhase\` —— 这是本面板的**必要依赖**」，
 * 并发上限 \`WATCH_EVENTS_CONCURRENCY = 3\`。
 * ③ **为什么必要（三句，不是"为了过闸"）**：
 * (a) 该面板自述职责就是「每票最新动态」；后列表不再下发 \`events\` ⇒ **不取数则每行只能说
 * "未加载"**，而"未加载"是**无效信息**（与"少展示无效信息"的产品口径直接冲突）；
 * (b) 它复用**既有唯一按需口** \`ensureStoryEvents\`（store 内按 id 去重、会话级只取一次、
 * \`eventsOverrides\` 贴回、不触发签名回传），与专题页 / 终端 \`EventsPane\` **同一条通道**，
 * **不是新机制**；
 * (c) 浏览器实测：并发被 \`WATCH_EVENTS_CONCURRENCY = 3\` 钳住（恰好 3 次请求）；
 * \`eventTotal === 0\` 的标的**一个请求都不发**（\`MOR.AX\` / \`ZZZZ.AA\` 零请求）。
 * ④ ★ **删除条件（本次立的惯例：防允许清单靠惯性变永久）**：**若该面板日后改为不取数、或随 v1
 * 下线 / 迁移到 v2 取数 ⇒ 本行（F2-a 与 F2-b **两处**）应被【删除】**。F3 行是记账，不是豁免。 */
const ALLOW_F2A = [
  ['src/App.tsx', 3], // import { NewsProvider } from './store/newsStore'
  ['src/modules/present/components/ForecastLedger.tsx', 3],
  ['src/modules/present/components/HeaderActions.tsx', 4],
  ['src/modules/present/components/admin/DataTab.tsx', 2],
  ['src/modules/present/components/admin/StockTab.tsx', 32],
  ['src/modules/present/components/terminal/CommodityPane.tsx', 41],
  ['src/modules/present/components/terminal/EventsPane.tsx', 39],
  ['src/modules/present/components/terminal/OverviewPane.tsx', 33],
  ['src/modules/present/components/terminal/StockTerminalView.tsx', 25],
  ['src/modules/present/pages/EventPage.tsx', 5],
  ['src/modules/present/pages/ForecastPage.tsx', 7],
  // （原 `['src/modules/present/pages/MapPage.tsx',5]`（F2-a）与 `['src/modules/present/pages/MapPage.tsx',[24]]`（F2-b）于 **删除**
  // 该文件在 ′ 改用 `GET /api/feed` 后**已离开依赖面**（实测 `grep -c store/newsStore` = 0
  //   `grep -c 'useNews()'` = 0）⇒ 两行都是**陈旧行**。按「**允许清单必须说真话**」原则清理：
  //   留着它，任何**新**的消失都只是把"已消失 1"变成"已消失 2"，**信号被掩掉**。
  //   ⚠ 这是**删除面**上表（⊆ 语义）⇒ 该文件的离开**本来就不判红**；本行仅为记账真实性而删。）
  ['src/modules/present/pages/MarketsPage.tsx', 8],
  ['src/modules/present/pages/StockTerminal.tsx', 26],
  ['src/modules/present/pages/StoryPage.tsx', 4],
  ['src/modules/present/pages/TodayPage.tsx', 4],
  ['src/modules/present/pages/WatchlistPage.tsx', 8],
  ['src/modules/present/components/WatchlistPanel.tsx', 21], // ★ **F3 行**（约定）——依据链见上方「F3 例外通道行」
  ['src/modules/present/pages/MacroPage.tsx', 10], // ★ **F3 行**（约定）——依据链见下方「F3 例外通道行（MacroPage）」
]

/***
 * ★★★ **F3 例外通道行（`src/modules/present/pages/MacroPage.tsx`，约定）**—— **一行【记账】，不是永久豁免**。
 *
 * 它出现在三张表：**F2-a**（import `newsStore`，:10）与 **F2-b**（`useNews` 调用，:24，
 * 1 处）与 **F2-d**（`/macro` 路由，App.tsx:123）。三要件全做（缺一不可）：
 *
 * ① **通道**：迁移方案 **F3 条文**（同 WatchlistPanel 先例）。
 * ② **变更说明**：``
 * 含必要性论证、raw/gzip 体积预算（**双零**：复用 NewsProvider 已水合的 /api/state，
 * 零新增请求、零新增字段）、CI 红→绿留痕。
 * ③ **为什么必要（三句，不是"为了过闸"）**：
 * (a) MacroPage 的「宏观专题」链接区需要 IDX-・MACRO- 前缀专题的 id/title/dek 清单；
 * `server/modules/collect/macro-index-registry.mjs` 头注释明写「**前端禁 import**」（依赖服务端域
 * taxonomy），前端机器可读来源只剩 HTTP 端点；
 * (b) v2 侧**有** `/api/v2/stories` 列表端点（`v2-api.mjs:142`，kind×category×q 过滤 +
 * 分页，summary 含 id/title/dek），但**没有宏观专题筛选维度**——q 是 title/dek/
 * tickers/tags 的子串匹配，无法按 id 前缀精确圈选 IDX-・MACRO-；用它须 `limit=1000`
 * 拉全量再客户端前缀过滤（多发一次大请求，前缀口径不变）。而 /api/state 已由
 * NewsProvider 全局水合（`src/App.tsx:100`），`useNews.stories` 是**零新增请求**；
 * (c) 复用**既有唯一水合通道**，零新端点、零新请求、零新字段；/api/state 未水合或无
 * 宏观专题时整块不渲染（不摆空壳）。
 * ④ ★ **删除条件（沿用 WatchlistPanel 先例的惯例）**：`/api/v2/stories` 增加宏观专题筛选
 * 维度（id 前缀或等价 kind 档）、或为宏观专题建独立端点后 ⇒ MacroPage 改用新取数面，
 * 删除本三行（F2-a/F2-b/F2-d 各一）。F3 行是记账，不是豁免。 */

/***
 * F2-b：`useNews` **调用点**（[文件,[行号…]]）。
 * 不含 `src/modules/present/store/newsStore.tsx:1455` 的定义行（`export function useNews` 不是调用点，
 * 抽取器显式排除，并断言"定义恰好存在一处"——定义被改名 ⇒ 抽取失效 ⇒ 报红）。 */
const ALLOW_F2B = [
  ['src/modules/present/components/ForecastLedger.tsx', [225]],
  ['src/modules/present/components/HeaderActions.tsx', [37]],
  ['src/modules/present/components/admin/DataTab.tsx', [12]],
  ['src/modules/present/components/admin/StockTab.tsx', [166]],
  ['src/modules/present/components/terminal/CommodityPane.tsx', [462]],
  ['src/modules/present/components/terminal/EventsPane.tsx', [172]],
  ['src/modules/present/components/terminal/OverviewPane.tsx', [807]],
  ['src/modules/present/components/terminal/StockTerminalView.tsx', [41]],
  ['src/modules/present/pages/EventPage.tsx', [396]],
  ['src/modules/present/pages/ForecastPage.tsx', [19]],
  // （`MapPage.tsx` 的 F2-b 行同批量删除除 —— 理由见 ALLOW_F2A 内该处的注释。）
  ['src/modules/present/pages/MarketsPage.tsx', [22]],
  ['src/modules/present/pages/StockTerminal.tsx', [102, 476, 620]], // 3 处
  ['src/modules/present/pages/StoryPage.tsx', [1238]],
  ['src/modules/present/pages/TodayPage.tsx', [49]],
  ['src/modules/present/pages/WatchlistPage.tsx', [16]],
  ['src/modules/present/components/WatchlistPanel.tsx', [46]], // ★ **F3 行**（同上；`useNews()` 调用）
  ['src/modules/present/pages/MacroPage.tsx', [24]], // ★ **F3 行**（约定；`useNews` 调用 1 处）——依据链见 ALLOW_F2A 下「F3 例外通道行（MacroPage）」
]

/*** F2-c：`fetch('/api/state'` 调用点（[文件,[行号…]]）。 */
const ALLOW_F2C = [
  ['src/modules/present/components/admin/StockTab.tsx', [745]],
  ['src/modules/present/store/newsStore.tsx', [516, 556, 603, 650]],
]

/** F2-d：`src/App.tsx` 现有 `<Route path=` 字面量（冻结路由清单，24 条 + 1 条 F3 记账）。 */
const ALLOW_F2D_ROUTES = [
  '/',
  '/terminal',
  '/today',
  '/feed',
  '/forecast',
  '/markets',
  '/watchlist',
  '/map',
  '/about',
  '/methodology',
  '/privacy',
  '/v2',
  '/portfolio/virtual',
  '/v2/forecasts',
  '/v2/markets',
  '/v2/terminal',
  '/v2/terminal/:category',
  '/v2/terminal/:category/stock/:ticker',
  '/story/:id',
  '/event/:id',
  '/terminal/:category',
  '/terminal/:category/stock/:ticker',
  '/stock/:id',
  // ★ **F3 行（约定）**：/macro 宏观聚合页（App.tsx:123）——页面主体三块面板自足
  // 取数（api/regime、/api/sectors、/api/market/flows），仅「宏观专题」链接区借 v1 水合通道
  //   （useNews().stories）；v2 取数面暂无可按 id 前缀圈选宏观专题的清单端点。
  //   依据链见 ALLOW_F2A 下「F3 例外通道行（MacroPage）」；删除条件同（v2 补筛选维度即撤）。
  '/macro',
  // ★ F3 行：/account/magic 只消费 /api/account/magic/consume 与本地凭证
  //   不读取 v1 新闻状态，因此无需为该账户流程硬接 v2 新闻取数。删除条件：页面开始读取
  //   v1 新闻状态时先迁到对应 v2 数据面，或账户路由退出 App 时删除本登记。
  '/account/magic',
  '*',
]

/** F1-b：`/api/state` GET 的 200 响应顶层键（`server/index.mjs:1867-1870`）。 */
const ALLOW_F1B_KEYS = ['stories', 'sources', 'meta', 'savedAt']

/*****
 * F1-d：`stripStoryDetailForClient` 的**删除键**集合
 * （`server/shared/db/access.mjs:3041,3042,3045,3046×2,3050`）。
 * 注：`?detail=omit` 摘除 `analysis / record` 两段，`forecast` 是"摘空连壳去掉"的结构性删除。
 * ⇒ 本清单冻的是**删除键全集**（2 键）：新增任何删除键都算扩摘除面。
 *
 * **两向都判（约定 (b)："载荷两向都不许长"）**：
 * · 正向：新增任一删除键 ⇒ 红（上面那句）；
 * · **反向：本集合缩减（少了一个 `delete`）⇒ 红**，且**逐字打印缺了哪几个键**
 * 少了 delete = 本该摘掉的字段**又长回 `?detail=omit` 的响应里** ⇒ 载荷长回去。
 * ⚠ **已知代价（不是漏报）**：抽取是**文本级**（只认 `delete <obj>.<key>` 字面形态）⇒
 * 把某个 `delete` 改写成**等价写法**的合法重构（例：解构剔除 `const { record,...rest } = out`、
 * 或把摘除搬进别的 helper）**也会被判红**。看到这条红**先想 F3 例外通道**
 * （变更说明 + 显式改允许清单 + 留痕 + CI 红→绿留痕），**别以为闸坏了**。 */
const ALLOW_F1D_KEYS = ['analysis', 'record']

/***
 * F1-d **第三臂**：允许被"空值中和"的键 —— **空集**（现 0 处，任何一处都算红）。
 * 语义：把 \`delete out.record\` 换成/叠加 \`out.record = null\` ⇒ 键还在、值被中和 ⇒
 * **\`?detail=omit\` 照旧多下发这一段** ⇒ "载荷不许长"不止键集，**值被中和也算长回**。
 * ⚠ 该臂**只认空值形态**（\`= null\` / \`= undefined\`，目标 \`out\`/\`nf\`）——**不认任意赋值**，
 * 理由见 \`extractNeutralizedKeysInFn\` 注释（现行树有 \`out.forecast = nf\`，朴素规则会误伤）。 */
const ALLOW_F1D_NEUTRALIZED_KEYS = []

/*****
 * F1-f：`truncateStateForClient` 的**删除键**集合 —— 现只有 `events` 一项。
 *
 * **这一项的来历（不许当"凭空加的一段"）**：
 * · 改动 = ****「`/api/state` 列表去 `stories[].events`」（= 迁移方案 的
 * 已批核心动作，去掉 omit 载荷的 75.8%）；落址 `server/shared/db/access.mjs` 的
 * `export function truncateStateForClient(` 内 `delete out.events`（实测行号见下 provenance）。
 * · F3 变更说明：``。
 * · **约定（乙 → 甲案）**：这一项**必须进允许清单被显式记账**，
 * 而**不是**因为它落在 F1-d 锚点（`stripStoryDetailForClient`）之外、
 * 闸看不见它而"合法通过"。原话精神：**"看不见的通过不算通过"**。
 * · ⚠ 这就是本闸的**盲区修复**：F1-d 的锚点是另一个函数，**不覆盖** `truncateStateForClient`。
 *
 * provenance（量取时刻同 MEASURED_AT_UTC）：`server/shared/db/access.mjs` 内
 * `export function truncateStateForClient(state,maxEvents)` = 函数声明行；
 * `delete out.events` = 该函数体内**唯一**的 `delete`（回滚开关 `!DETACH_LIST_EVENTS` 那一支
 * 没有任何 `delete`，它走的是 `events:s.events.slice(-max)` 的"裁到最近 N 条"旧形态）。 */
const ALLOW_F1F_KEYS = ['events']

/** F2-d 的 v2 取数判据：新增路由时 `src/App.tsx` 必须出现其中之一。 */
const V2_FETCH_RE = /useV2Query|useV2Stream|v2Api/

// ─────────────────────────────────────────────────────────────────────────────
// 抽取工具（纯文本、逐行、只剥"行首即 //"的整行注释——照 check-route-methods.mjs 的
// 保守口径：不冒险动字符串内容）
// ─────────────────────────────────────────────────────────────────────────────
//   刻意不留着它：留着会被后人误用 ⇒ 把已修掉的盲区埋回来。）

/*****
 * ★ **跨行注释感知**：返回 \`[{ no,code }]\`（\`no\` = **真实文件行号**，\`code\` = 剥掉注释后的该行代码）。
 * **F1-d / F1-f 与 F2-a / F2-b / F2-c 六条判据的抽取全部共用本函数**（同源：一处修，六处生效）。
 *
 * 处理形态：① 整行 \`//\` 注释 ② 行内块注释段 ③ **跨行块注释**（中间行整行丢弃、
 * 结束行的残余代码保留；jsdoc 的 \`*\` 续行属此类）。
 *
 * 一段**块注释散文**里的文字会被当成依赖面 —— 单行块注释形态（散文里写了 useNews）与
 * **多行形态**（散文独占几行、其中一行以 \`import …\` / \`useNews\` 开头）**都会假阳性**。
 * ⇒ **一个闸逼作者为了过闸去删文档**（′ 已在注释里被迫写"连那个钩子名都不写"）。
 * **判据应当判代码，不判散文。**
 *
 * ⚠ **两处已知代价（明写；别当它是漏报）**：
 * · **字符串字面量里的 token 仍会被计数**（例：\`const s = 'useNews'\`）⇒ 假红。
 * 本次**不做字符串感知**（要做须先证明"字符串感知不会漏掉真实调用"，本次未证明 ⇒ 宁可不做只声明）。
 * · **代码行尾随的 \`// …\` 不剥** —— \`//\` 可能出现在字符串/URL（\`https://…\`）里，
 * 剥它需要字符串感知，**剥错会漏掉行内真实调用 = 假绿（最危险的方向）**；不剥只会**假红（方向响）**。
 * ⇒ 与 \`check-route-methods.mjs\` 同一条保守口径，**有意选"不剥"**。 */
/** 全文的"代码行"视图 + 其拼接文本（供 \`indexOf\` 定位锚点用）——**七条判据共用同一条注释感知路径**。 */
function commentStrippedView(source) {
  const lines = commentAwareCodeLines(source)
  return { lines, code: lines.map((l) => l.code).join('\n') }
}

function commentAwareCodeLines(source) {
  const out = []
  let inBlock = false
  source.split('\n').forEach((raw, i) => {
    if (!inBlock && /^\s*\/\//.test(raw)) return // 整行行注释
    let rest = raw
    let code = ''
    while (rest.length) {
      if (inBlock) {
        const end = rest.indexOf('*/')
        if (end < 0) { rest = ''; break }
        rest = rest.slice(end + 2)
        inBlock = false
        continue
      }
      const b = rest.indexOf('/*')
      if (b < 0) { code += rest; rest = ''; break }
      code += rest.slice(0, b)
      rest = rest.slice(b + 2)
      inBlock = true
    }
    if (code.trim()) out.push({ no: i + 1, code })
  })
  return out
}

function readText(abs, label) {
  try {
    return readFileSync(abs, 'utf8')
  } catch (err) {
    throw new Error(`读不到 ${label}（${abs}）：${err?.message ?? err}`)
  }
}

function walkSrcFiles() {
  const out = []
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(ent.name)) out.push({ abs: p, rel: relative(ROOT, p).split(sep).join('/') })
    }
  }
  walk(join(ROOT, 'src'))
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

/** 采集三张"前端依赖面"表：newsStore 导入 / useNews 调用 / fetch('/api/state') 调用。 */
function collectSrcFaces() {
  const files = walkSrcFiles().map((f) => ({ rel: f.rel, text: readText(f.abs, f.rel) }))
  return { files, ...extractSrcFaces(files) }
}

const IMPORT_NEWSSTORE_RE = /^\s*(?:import|export)\b[^\n]*?['"]([^'"]*\/store\/newsStore(?:\.tsx?)?)['"]/
const USENEWS_CALL_RE = /\buseNews\s*\(\s*\)/g
const USENEWS_DEF_RE = /(?:function|const|let|var)\s+useNews\s*\(/
const FETCH_STATE_RE = /fetch\s*\(\s*[`'"]\/api\/state(?![A-Za-z0-9_-])/g

/***
 * 纯函数：从 [{rel,text}] 抽出三张面。
 * 刻意与文件系统解耦 ⇒ 负控可以在**内存**里塞一份假文件进去，证明判据会红。 */
function extractSrcFaces(files) {
  const imports = [] // [{rel, line}]
  const useNews = [] // [{rel, line}]
  const fetchState = [] // [{rel, line}]
  const useNewsDefs = [] // [{rel, line}]
  for (const f of files) {
    //   \`no\` 现在是**真实文件行号**（旧版按"剥注释后的下标"报行号 ⇒ 有注释的文件会整体偏移）。
    for (const { no, code } of commentAwareCodeLines(f.text)) {
      if (IMPORT_NEWSSTORE_RE.test(code)) imports.push({ rel: f.rel, line: no })
      if (USENEWS_DEF_RE.test(code)) useNewsDefs.push({ rel: f.rel, line: no })
      else if (USENEWS_CALL_RE.test(code)) {
        USENEWS_CALL_RE.lastIndex = 0
        for (const _ of code.matchAll(USENEWS_CALL_RE)) useNews.push({ rel: f.rel, line: no })
      }
      FETCH_STATE_RE.lastIndex = 0
      for (const _ of code.matchAll(FETCH_STATE_RE)) fetchState.push({ rel: f.rel, line: no })
    }
  }
  return { imports, useNews, fetchState, useNewsDefs }
}

function countByFile(hits) {
  const m = new Map()
  for (const h of hits) m.set(h.rel, (m.get(h.rel) ?? 0) + 1)
  return m
}

/** F2-d：抽 `<Route path="…"` 字面量（`[^>]*?` 保证不跨出该标签）。 */
function extractAppRoutes(text) {
  //   \`<Route path=…>\` 不再被当成路由（此前只用 stripFullLineComments ⇒ 注释里的路由会假红）。
  const routes = []
  for (const { code } of commentAwareCodeLines(text)) {
    for (const m of code.matchAll(/<Route\b[^>]*?path=(['"])([^'"]*)\1/g)) routes.push(m[2])
  }
  return routes
}

/**
 * F1-b：沿 `/api/state` GET 的 `projection.body` 找到 `clientStateProjection` 的响应字面量，
 * 抽取其顶层键。返回 null 表示**抽取落空/输入无效** ⇒ 调用方必须报红，不得抛错或当成没有新键。
 */
function extractStateTopKeys(indexText, stateStoreText) {
  if (typeof indexText !== 'string' || typeof stateStoreText !== 'string') return null
  const code = commentStrippedView(indexText).code
  const branchAt = code.indexOf("pathname === '/api/state' && req.method === 'GET'")
  if (branchAt < 0) return null
  const sendAt = code.indexOf(ANCHOR_STATE_SEND, branchAt)
  const projectionAt = code.indexOf(ANCHOR_STATE_PROJECTION_CALL, branchAt)
  if (sendAt < 0 || projectionAt < 0 || projectionAt > sendAt) return null

  const storeCode = commentStrippedView(stateStoreText).code
  const fnAt = storeCode.indexOf(ANCHOR_STATE_PROJECTION_FN)
  if (fnAt < 0) return null
  const bodyMatch = /\bbody\s*:\s*\{/.exec(storeCode.slice(fnAt))
  if (!bodyMatch) return null
  const bodyAt = fnAt + bodyMatch.index + bodyMatch[0].length
  const lines = storeCode.slice(bodyAt).split('\n')
  const keys = []
  for (const line of lines) {
    if (/^\s*\},/.test(line)) break
    const m = line.match(/^\s*([A-Za-z_$][\w$]*)\s*:/)
    if (m) keys.push(m[1])
  }
  return keys.length ? keys : null
}

/** 抽取器与负控**共用的锚点**（同源 ⇒ 抽取器还能工作、负控就能成立）。 */
const ANCHOR_STATE_SEND = 'sendJsonMaybeGzip(res, req, 200, projection.body'
const ANCHOR_STATE_PROJECTION_CALL = 'const projection = clientStateProjection('
const ANCHOR_STATE_PROJECTION_FN = 'function clientStateProjection('
const ANCHOR_STATE_BODY = '    body: {'
const ANCHOR_STATE_SAVED_AT = '      savedAt: projected.savedAt,'
const ANCHOR_STRIP_FN = 'export function stripStoryDetailForClient('
const ANCHOR_TRUNCATE_FN = 'export function truncateStateForClient('

/*****
 * 取「某函数体内、**注释感知**的代码行」——F1-d 三条臂**共用**（同源）。
 *
 * ★ **注释感知的逐行匹配**（本次外部副本负控实测抓到的真缺口，勿改回"整块正则"）：
 * 首版只剥"行首即 //"的整行注释 ⇒ 把 `delete out.record` **注释掉**（用注释符把它包起来）时，
 * 注释里的那段文字**仍被数成一个摘除键** ⇒ **反向臂假绿（该红不红）**。
 * 该缺口由**维护的独立外部负控**打穿（本次自带负控当时用的是"删掉文字"形态 ⇒ 通过了，属假证据）。
 * 处置：① 跳过注释行（`//` / 块注释起止符 / `*` 开头）② 删掉**同一行内**的块注释段
 * 与未闭合块注释的尾部。**只做行级处理、不全局剥块注释**——因为代码里 `…/api/…*` 这类续写
 * 会让全局非贪婪匹配吃掉真实代码（本仓实测：`access.mjs` 有 4 处 `/api/…*`）。
 *
 * 返回 `{ found,lines }`；`found=false` = 函数锚点找不到（被改名/搬走/删掉）⇒ 调用方判"判据失效"。 */
function fnBodyCommentAwareLines(text, anchor) {
  const code = commentStrippedView(text).code
  const start = code.indexOf(anchor)
  if (start < 0) return { found: false, lines: [] }
  const end = code.indexOf('\n}\n', start)
  if (end < 0) return { found: false, lines: [] }
  const body = code.slice(start, end)
  //   跨行块注释里的 `delete x.y` 也不再被计成摘除键（旧版只处理单行/行内形态）。
  return { found: true, lines: commentAwareCodeLines(body).map((l) => l.code) }
}

/*** F1-d 臂①/②：函数体内所有 `delete <obj>.<key>` 的键。
 * `keys=[]` = 摘除面被整体撤销（⇒ 由调用方判红，不是"抽取失败"）；`found=false` = 函数锚点找不到。 */
function extractDeleteKeysInFn(text, anchor) {
  const { found, lines } = fnBodyCommentAwareLines(text, anchor)
  if (!found) return { found: false, keys: [] }
  const keys = []
  for (const line of lines) {
    for (const m of line.matchAll(/delete\s+[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)/g)) keys.push(m[1])
  }
  return { found: true, keys }
}

/***
 * ★ F1-d **第三臂**：抽「**空值中和**」——`out.<key> = null|undefined` / `nf.<key> = null|undefined`。
 * 为什么只认"空值"、不认"任何对摘除键的赋值"：
 * 现行树 `stripStoryDetailFromClient` 内有 **`out.forecast = nf`**（`access.mjs`，实测行号见 \`--verbose\`），
 * 而 \`forecast\` **正是冻结 7 键之一** ⇒ 朴素规则"对摘除键赋值即红"会**误伤现行合法代码**
 * （最坏的一种假红）。**⇒ 只覆盖 \`= null\` / \`= undefined\` 且目标为 \`out\` / \`nf\` 的形态。**
 * 实测：现行树上该形态命中 **0** ⇒ 第三臂为绿（① 与 ② 同时成立，见汇报）。 */
function extractNeutralizedKeysInFn(text, anchor) {
  const { found, lines } = fnBodyCommentAwareLines(text, anchor)
  if (!found) return { found: false, pairs: [] }
  const pairs = []
  for (const line of lines) {
    for (const m of line.matchAll(/\b(out|nf)\s*\.\s*([A-Za-z_$][\w$]*)\s*=\s*(null|undefined)\b/g)) {
      pairs.push({ obj: m[1], key: m[2], val: m[3] })
    }
  }
  return { found: true, pairs }
}

/** F1-d：抽 `stripStoryDetailForClient` 里所有 `delete <obj>.<key>` 的键。 */
function extractStripDeleteKeys(text) {
  const { found, keys } = extractDeleteKeysInFn(text, ANCHOR_STRIP_FN)
  return found && keys.length ? keys : null
}

/** F1-f：抽 `truncateStateForClient` 里所有 `delete <obj>.<key>` 的键。 */
function extractTruncateDeleteKeys(text) {
  return extractDeleteKeysInFn(text, ANCHOR_TRUNCATE_FN)
}

// ─────────────────────────────────────────────────────────────────────────────
// 判据实现（纯函数：吃采集结果 + 冻结基线 ⇒ 返回 violations 数组）
// 每条判据的语义都是 **⊆**：只判"多出来的"，减少**不判红**（迁移在推进）。
// ─────────────────────────────────────────────────────────────────────────────
function judgeSetCriterion(id, title, nowMap, allowPairs, unitLabel) {
  const allowMap = new Map(allowPairs.map(([f, v]) => [f, Array.isArray(v) ? v.length : 1]))
  const violations = []
  const addedFiles = []
  const bumpedFiles = []
  for (const [file, n] of nowMap) {
    if (!allowMap.has(file)) {
      addedFiles.push({ file, n })
      continue
    }
    if (n > allowMap.get(file)) bumpedFiles.push({ file, now: n, allow: allowMap.get(file) })
  }
  for (const a of addedFiles) violations.push(`新增 ${unitLabel}：${a.file}（${a.n} 处）不在允许清单内`)
  for (const b of bumpedFiles) violations.push(`${unitLabel}次数增加：${b.file} 现 ${b.now} 处 > 清单 ${b.allow} 处`)
  const removed = [...allowMap.keys()].filter((f) => !nowMap.has(f))
  //   为什么必须点名：⊆ 语义下"新增"判红、"消失"**不**判红 ⇒ **"谁离开了依赖面"是唯一需要人看的信息**；
  //   只给数字会让 `1 → 2` 这种变化无法定位（同族：净数 +1/−1 = 计数判据看不见变化）。
  //   两个数都保留：`现 N`（现状规模）与 `清单 N`（冻结规模）各自承载不同信息，不得合并。
  const goneText = removed.length
    ? `清单中已消失 ${removed.length}【点名】${removed.join('、')}（= 清单里有、现状里没有 ⇒ **该行已陈旧**；**消失不判红**：⊆ 语义）`
    : '清单中已消失 0'
  return {
    id,
    title,
    violations,
    removed,
    summary: `现 ${nowMap.size} 个文件 / 清单 ${allowMap.size} 个文件；新增 ${addedFiles.length}，次数增加 ${bumpedFiles.length}，${goneText}`,
  }
}

function judgeF2a(faces, allowOverride) {
  const r = judgeSetCriterion('F2-a', 'src/ 中 import newsStore 的文件集合 ⊆ 允许清单', countByFile(faces.imports), allowOverride ?? ALLOW_F2A, 'import newsStore 的文件')
  if (faces.imports.length === 0) r.violations.push('抽取空转：一个 newsStore 导入都没抽到（抽取正则与写法脱节 ⇒ 判据失效）')
  return r
}

function judgeF2b(faces, allowOverride) {
  const defs = faces.useNewsDefs
  const defOk = defs.length === 1 && defs[0].rel === 'src/modules/present/store/newsStore.tsx'
  const r = judgeSetCriterion('F2-b', 'useNews() 调用点文件集合 ⊆ 允许清单 且 次数不增', countByFile(faces.useNews), allowOverride ?? ALLOW_F2B, 'useNews() 调用点')
  if (!defOk) {
    r.violations.push(
      `useNews 定义点异常（期望恰 1 处 @ src/modules/present/store/newsStore.tsx，实得 ${defs.length} 处${defs.length ? `：${defs.map((d) => `${d.rel}:${d.line}`).join(', ')}` : ''}）⇒ 调用点抽取失效（定义行排除规则已脱节）`,
    )
  }
  if (faces.useNews.length === 0) r.violations.push('抽取空转：一个 useNews() 调用点都没抽到 ⇒ 判据失效')
  return r
}

function judgeF2c(faces, allowOverride) {
  const r = judgeSetCriterion('F2-c', "fetch('/api/state' 调用点集合 ⊆ 允许清单 且 次数不增", countByFile(faces.fetchState), allowOverride ?? ALLOW_F2C, "fetch('/api/state' 调用点")
  if (faces.fetchState.length === 0) r.violations.push("抽取空转：一个 fetch('/api/state' 都抽不到 ⇒ 判据失效")
  return r
}

function judgeF2d(appText) {
  const routes = extractAppRoutes(appText)
  const allowed = new Set(ALLOW_F2D_ROUTES)
  const violations = []
  if (routes.length === 0) {
    violations.push('抽取空转：App.tsx 里一条 `<Route path=` 都没抽到 ⇒ 判据失效')
    return { id: 'F2-d', title: 'App.tsx 新增 <Route path= ⇒ 该文件必须出现 useV2Query|useV2Stream|v2Api', violations, removed: [], summary: `现 ${routes.length} 条路由 / 冻结清单 ${allowed.size} 条` }
  }
  const news = [...new Set(routes.filter((p) => !allowed.has(p)))]
  if (news.length) {
    const hasV2Fetch = V2_FETCH_RE.test(appText)
    if (!hasV2Fetch) {
      violations.push(
        `新增路由 ${news.length} 条但 src/App.tsx 未出现 useV2Query|useV2Stream|v2Api ⇒ 新页面走了 v1 取数面：${news.map((p) => `'${p}'`).join(', ')}`,
      )
    }
  }
  const removed = ALLOW_F2D_ROUTES.filter((p) => !routes.includes(p))
  return {
    id: 'F2-d',
    title: 'App.tsx 新增 <Route path= ⇒ 该文件必须出现 useV2Query|useV2Stream|v2Api',
    violations,
    removed,
    summary: `现 ${routes.length} 条路由 / 冻结清单 ${allowed.size} 条；新增 ${news.length} 条，清单中已消失 ${removed.length}（消失不判红）`,
  }
}

function judgeF1b(indexText, stateStoreText) {
  const allowed = new Set(ALLOW_F1B_KEYS)
  const keys = extractStateTopKeys(indexText, stateStoreText)
  if (!keys) {
    return {
      id: 'F1-b',
      title: '/api/state 顶层键严格保持四键',
      violations: ['抽取落空：无法沿 projection.body 找到 clientStateProjection 的响应顶层键（锚点被改名/搬走或输入无效）⇒ 判据失效'],
      removed: [],
      summary: `现 0 键 / 冻结清单 ${allowed.size} 键`,
    }
  }
  const now = [...new Set(keys)]
  const news = now.filter((k) => !allowed.has(k))
  const removed = ALLOW_F1B_KEYS.filter((k) => !now.includes(k))
  const violations = []
  if (news.length) violations.push(`新增顶层键 ${news.length} 个：${news.map((k) => `\`${k}\``).join(', ')}（F1：不得给 v1 状态模型加字段）`)
  if (removed.length) violations.push(`缺失顶层键 ${removed.length} 个：${removed.map((k) => `\`${k}\``).join(', ')}（/api/state 冻结四键必须完整）`)
  return {
    id: 'F1-b',
    title: '/api/state 顶层键严格保持四键',
    violations,
    removed,
    summary: `现 ${now.length} 键 [${now.join(', ')}] / 冻结清单 ${allowed.size} 键 [${ALLOW_F1B_KEYS.join(', ')}]；新增 ${news.length}，缺失 ${removed.length}（新增/缺失均判红）`,
  }
}

function judgeF1d(accessText) {
  const allowed = new Set(ALLOW_F1D_KEYS)
  const { found, keys } = extractDeleteKeysInFn(accessText, ANCHOR_STRIP_FN)
  const title = '?detail 摘除段键集合：新增 = 红；缩减 = 红；值被中和(null/undefined) = 红'
  if (!found) {
    return {
      id: 'F1-d',
      title,
      violations: [`抽取落空：源码里找不到 \`${ANCHOR_STRIP_FN}\` 的函数体（被改名/搬走/删除？）⇒ 判据失效`],
      removed: [],
      summary: `现 0 键 / 冻结清单 ${allowed.size} 键`,
    }
  }
  const now = [...new Set(keys)]
  const news = now.filter((k) => !allowed.has(k))
  const removed = ALLOW_F1D_KEYS.filter((k) => !now.includes(k))
  const neutral = extractNeutralizedKeysInFn(accessText, ANCHOR_STRIP_FN)
  const neutralNow = neutral.found ? [...new Set(neutral.pairs.map((p) => `${p.obj}.${p.key}`))] : []
  const neutralBad = neutralNow.filter((k) => !ALLOW_F1D_NEUTRALIZED_KEYS.includes(k))
  const violations = []
  if (news.length) {
    violations.push(`新增摘除键 ${news.length} 个：${news.map((k) => `\`${k}\``).join(', ')}（F1：不得为 v1 新增"省流量摘段"机制）`)
  }
  if (neutralBad.length) {
    // ★ 第三臂：值被中和 —— 键还在、值变 null/undefined ⇒ omit 照旧多下发这一段
    const detail = neutral.pairs
      .filter((pr) => neutralBad.includes(`${pr.obj}.${pr.key}`))
      .map((pr) => `\`${pr.obj}.${pr.key} = ${pr.val}\``)
      .join(', ')
    violations.push(
      `**值被中和** ${neutralBad.length} 处：${neutralBad.map((k) => `\`${k}\``).join(', ')}（${detail}）` +
        ` ⇒ 字段**仍在下发**（只是值成了 null/undefined）⇒ \`?detail=omit\` 照旧多带这一段：` +
        `"载荷不许长"不止【键集】，**值被中和也算长回**（与"键缺失"是两回事，故单列一臂）。`,
    )
  }
  if (removed.length) {
    // ★ 反向臂（约定 (b)）：detach 集合缩减 = 本该摘掉的字段又长回去 ⇒ 红，且**逐字点名缺了哪几键**
    violations.push(
      `摘除面**缩减** ${removed.length} 个：${removed.map((k) => `\`${k}\``).join(', ')}` +
        ` ⇒ 本该在 \`?detail=omit\` 下摘掉的字段**又长回响应里**（"载荷两向都不许长"）` +
        (now.length === 0 ? `（本次**${allowed.size} 键全部消失** = 摘除面被整体撤销）` : `（现存 ${now.length} 键）`) +
        `。修法：确有必要 ⇒ 走 F3 例外通道；若是等价写法的合法重构 ⇒ **同样走 F3 显式改允许清单**，不要改判据。`,
    )
  }
  return {
    id: 'F1-d',
    title,
    violations,
    removed,
    // ⚠ 注解**只在计数 >0 时追加**：把"该轴 >0 即红"的**图例**
    //   无条件写在数字后面，会变成一句"可以被读成判定"的自相矛盾文字（`新增 0（红）`）。
    //   ⇒ 方向规则写在标题/头注（图例位），**明细位只报数 + 命中时给理由**。
    summary: `现 ${now.length} 键 [${now.join(', ')}] / 冻结清单 ${allowed.size} 键 [${ALLOW_F1D_KEYS.join(', ')}]；` +
      `新增 ${news.length}${news.length ? '（红：新增下发面）' : ''}，缩减 ${removed.length}${removed.length ? '（红：detach 集合缩减 = 载荷长回去）' : ''}，` +
      `空值中和 ${neutralBad.length}${neutralBad.length ? '（红：字段仍在下发，只是值被中和）' : ''}`,
  }
}

/**
 * F1-f：`truncateStateForClient` 的摘除键集合不增（**盲区修复**，来历见 ALLOW_F1F_KEYS 注释）。
 * 与 F1-b/F1-d 同构，但**多一条反向判据**：函数锚点在、却一个 `delete` 都抽不到 ⇒ 判红
 * （= 已批的摘除面被整体撤销 = 列表又开始携带 `events` = v1 载荷长回去）。
 * 该反向判据**必须有负控证明**（见 runNegativeControls 的 `F1-f（撤销摘除面）` 臂），
 * 否则它就只是"注释里的主张"（规则 14）。
 */
function judgeF1f(accessText) {
  const allowed = new Set(ALLOW_F1F_KEYS)
  const { found, keys } = extractTruncateDeleteKeys(accessText)
  if (!found) {
    return {
      id: 'F1-f',
      title: 'truncateStateForClient 摘除键集合不增',
      violations: [`抽取落空：源码里找不到 \`${ANCHOR_TRUNCATE_FN}\` 的函数体（被改名/搬走/删除？）⇒ 判据失效`],
      removed: [],
      summary: `现 0 键 / 冻结清单 ${allowed.size} 键`,
    }
  }
  if (keys.length === 0) {
    return {
      id: 'F1-f',
      title: 'truncateStateForClient 摘除键集合不增',
      violations: [
        `\`truncateStateForClient\` 函数锚点在、但**一个 \`delete\` 都没有** ⇒ 已批的摘除面被整体撤销` +
          `（预期恰有 ${ALLOW_F1F_KEYS.map((k) => `\`${k}\``).join('/')}；典型成因 = 把 \`DETACH_LIST_EVENTS\` 翻回 \`false\` 走回"裁到最近 N 条"旧形态）` +
          ` ⇒ 列表又开始携带该字段 = v1 载荷长回去（F1：摘除面被撤销与"依赖面被删除"方向相反，**不适用 ⊆ 的宽容**）`,
      ],
      removed: [],
      summary: `现 0 键 / 冻结清单 ${allowed.size} 键`,
    }
  }
  const now = [...new Set(keys)]
  const news = now.filter((k) => !allowed.has(k))
  const removed = ALLOW_F1F_KEYS.filter((k) => !now.includes(k))
  return {
    id: 'F1-f',
    title: 'truncateStateForClient 摘除键集合不增',
    violations: news.length ? [`新增摘除键 ${news.length} 个：${news.map((k) => `\`${k}\``).join(', ')}（F1：不得为 v1 新增"省流量摘段"机制）`] : [],
    removed,
    summary: `现 ${now.length} 键 [${now.join(', ')}] / 冻结清单 ${allowed.size} 键 [${ALLOW_F1F_KEYS.join(', ')}]；新增 ${news.length}，清单中已消失 ${removed.length}`,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 负控自检（★ 每题必跑、每次运行都打印）：临时构造假的"违规输入"，
// 断言对应判据**确实会红**。全部在内存里做，**不写任何文件**。
// 「我加了一条断言」不是结论，「我见过它为假」才是（规则 14）。
// ─────────────────────────────────────────────────────────────────────────────
const NEGCTL_FILE = 'src/modules/present/pages/__negctl_probe__.tsx'

function negCtlReplace(text, anchor, inject) {
  // 规则 11 附带红线①：改文本前**必须断言 anchor 非空且确实命中**，绝不 replace('')。
  // ⚠ 锚点**不硬编码缩进**——一律取自抽取器自己用的那个字面量（二者同源）：
  //   首版负控 F1-d 就因把锚点缩进写成 8 空格（实际 6 空格）而"未击穿"，
  //   被本自检当场判红抓到（这正说明"我加了一条断言"必须先"见过它为假"）。
  if (!anchor || !text.includes(anchor)) return null
  // 锚点必须**唯一**：多处命中时 `replace` 只改第一处，负控就可能注入到无关位置（假红/假绿）。
  const hits = text.split(anchor).length - 1
  if (hits !== 1) return null
  const next = text.replace(anchor, anchor + inject)
  return next === text ? null : next
}

function negCtlDelete(text, anchor) {
  if (typeof text !== 'string' || !anchor) return null
  const hits = text.split(anchor).length - 1
  if (hits !== 1) return null
  const next = text.replace(anchor, '')
  return next === text ? null : next
}

function runNegativeControls(ctx) {
  const out = []
  const add = (criterion, ok, detail) => out.push({ criterion, ok, detail })
  //    （`added = 注入后 − 基线`），**不再**看 `violations.length` 的绝对值。
  //    为什么必须改：绝对式 `length === 0` 在树上有**与本臂无关**的违规时会把
  //    "树上有别人的违规"误报成"我的臂未击穿 / 判据可能空转"——**而这恰好在合法走 F3 的那一刻发生**
  //    （冻结面因已批准变更暂时变红、允许清单行还没加），会把复核者引向错误方向（去查抽取器）。
  //    同一改动也消掉反方向的**假绿**：绝对式 `length > 0` 会被无关违规顶成"击穿"。
  const added = (probe, base) => probe.filter((v) => !base.includes(v))
  const noAdded = (probe, base) => added(probe, base).length === 0
  const showAdded = (probe, base) => added(probe, base).map((v) => v.slice(0, 90)).join(' ｜ ') || '（无新增）'

  const baseSrc = extractSrcFaces(ctx.files)
  const baseResults = {
    'F2-a': judgeF2a(baseSrc),
    'F2-b': judgeF2b(baseSrc),
    'F2-c': judgeF2c(baseSrc),
    'F2-d': judgeF2d(ctx.appText),
    'F1-b': judgeF1b(ctx.indexText, ctx.stateStoreText),
    'F1-d': judgeF1d(ctx.accessText),
    'F1-f': judgeF1f(ctx.accessText),
  }
  const BASE = Object.fromEntries(Object.entries(baseResults).map(([k, r]) => [k, r.violations]))
  out.baseline = BASE
  out.stale = Object.fromEntries(Object.entries(baseResults).map(([k, r]) => [k, r.removed ?? []]))
  const bumpFile = (files, rel, add2) => files.map((x) => (x.rel === rel ? { ...x, text: x.text + add2 } : x))
  const NEG_FILE = NEGCTL_FILE

  // ── 正向臂（注入 ⇒ 必须有新增）─────────────────────────────────────────────
  const probeNew = [{ rel: NEG_FILE, text: "import { useNews } from '@/modules/present/store/newsStore'\nconst a = useNews()\nconst b = fetch('/api/state')\n" }]
  const rA = judgeF2a(extractSrcFaces(ctx.files.concat([{ rel: NEG_FILE, text: "import { useNews } from '@/modules/present/store/newsStore'\n" }])))
  add('F2-a（清单外新文件真 import）⇒ 必须红', added(rA.violations, BASE['F2-a']).some((v) => v.includes(NEG_FILE)), `新增文件 ${NEG_FILE}（import newsStore）⇒ 新增违规 ${added(rA.violations, BASE['F2-a']).length} 条：${showAdded(rA.violations, BASE['F2-a'])}`)
  const rB1 = judgeF2b(extractSrcFaces(ctx.files.concat([{ rel: NEG_FILE, text: 'const a = useNews()\n' }])))
  add('F2-b（清单外新文件真调用）⇒ 必须红', added(rB1.violations, BASE['F2-b']).some((v) => v.includes(NEG_FILE)), `新增文件 ${NEG_FILE}（useNews()）⇒ 新增违规 ${added(rB1.violations, BASE['F2-b']).length} 条：${showAdded(rB1.violations, BASE['F2-b'])}`)
  const bumpTarget = ALLOW_F2B.find(([f]) => ctx.files.some((x) => x.rel === f && /useNews\s*\(\s*\)/.test(x.text)))
  if (bumpTarget) {
    const [file] = bumpTarget
    const r = judgeF2b(extractSrcFaces(bumpFile(ctx.files, file, '\nconst __negctlProbe__ = useNews()\n')))
    add('F2-b（清单内文件次数增加）⇒ 必须红', added(r.violations, BASE['F2-b']).some((v) => v.includes('次数增加') && v.includes(file)), `在 ${file} 尾部追加 1 处 useNews() ⇒ 新增违规 ${added(r.violations, BASE['F2-b']).length} 条：${showAdded(r.violations, BASE['F2-b'])}`)
  } else add('F2-b（清单内文件次数增加）⇒ 必须红', false, '找不到可注入的清单内文件 —— 臂无法成立')
  const rC1 = judgeF2c(extractSrcFaces(ctx.files.concat([{ rel: NEG_FILE, text: "fetch('/api/state')\n" }])))
  add('F2-c（清单外新文件真调用）⇒ 必须红', added(rC1.violations, BASE['F2-c']).some((v) => v.includes(NEG_FILE)), `新增文件 ${NEG_FILE}（fetch('/api/state')）⇒ 新增违规 ${added(rC1.violations, BASE['F2-c']).length} 条：${showAdded(rC1.violations, BASE['F2-c'])}`)
  const cBump = ALLOW_F2C.find(([f]) => ctx.files.some((x) => x.rel === f && x.text.includes("fetch('/api/state'")))
  if (cBump) {
    const [file] = cBump
    const r = judgeF2c(extractSrcFaces(bumpFile(ctx.files, file, "\nconst __negctlProbeC__ = fetch('/api/state')\n")))
    add('F2-c（清单内文件次数增加）⇒ 必须红', added(r.violations, BASE['F2-c']).some((v) => v.includes('次数增加') && v.includes(file)), `在 ${file} 尾部追加 1 处 fetch('/api/state') ⇒ 新增违规 ${added(r.violations, BASE['F2-c']).length} 条：${showAdded(r.violations, BASE['F2-c'])}`)
  } else add('F2-c（清单内文件次数增加）⇒ 必须红', false, '找不到可注入的清单内文件 —— 臂无法成立')
  const rD = judgeF2d(`${ctx.appText}\n<Route path="/__negctl_probe__" element={<NotFound />} />\n`)
  add('F2-d（真新增路由且无 v2 取数）⇒ 必须红', added(rD.violations, BASE['F2-d']).some((v) => v.includes('/__negctl_probe__')), `往 App.tsx 追加真 <Route path="/__negctl_probe__"> ⇒ 新增违规 ${added(rD.violations, BASE['F2-d']).length} 条：${showAdded(rD.violations, BASE['F2-d'])}`)
  const rF1b = judgeF1b(ctx.indexText, negCtlReplace(ctx.stateStoreText, ANCHOR_STATE_BODY, '\n      __negctlProbe__: 1,'))
  const rF1bMissing = judgeF1b(ctx.indexText, negCtlDelete(ctx.stateStoreText, ANCHOR_STATE_SAVED_AT))
  const f1bExtraRed = added(rF1b.violations, BASE['F1-b']).some((v) => v.includes('__negctlProbe__'))
  const f1bMissingRed = added(rF1bMissing.violations, BASE['F1-b']).some((v) => v.includes('缺失顶层键') && v.includes('savedAt'))
  const f1bRestoredGreen = BASE['F1-b'].length === 0
  add('F1-b（顶层加键/缺 key 红，恢复绿）⇒ 必须成立', f1bExtraRed && f1bMissingRed && f1bRestoredGreen, `加 __negctlProbe__：${f1bExtraRed ? '红' : '未击穿'}；缺 savedAt：${f1bMissingRed ? '红' : '未击穿'}；恢复四键：${f1bRestoredGreen ? '绿' : '红'}`)
  const rF1dNew = judgeF1d(negCtlReplace(ctx.accessText, ANCHOR_STRIP_FN, '\n  delete nf.__negctlProbe__'))
  add('F1-d（新增摘除键）⇒ 必须红', added(rF1dNew.violations, BASE['F1-d']).some((v) => v.includes('__negctlProbe__')), `stripStoryDetailForClient 新增 delete nf.__negctlProbe__ ⇒ 新增违规 ${added(rF1dNew.violations, BASE['F1-d']).length} 条：${showAdded(rF1dNew.violations, BASE['F1-d'])}`)
  const rF1fNew = judgeF1f(negCtlReplace(ctx.accessText, ANCHOR_TRUNCATE_FN, '\n  delete nf.__negctlProbeF1f__'))
  add('F1-f（新增摘除键）⇒ 必须红', added(rF1fNew.violations, BASE['F1-f']).some((v) => v.includes('__negctlProbeF1f__')), `truncateStateForClient 新增 delete nf.__negctlProbeF1f__ ⇒ 新增违规 ${added(rF1fNew.violations, BASE['F1-f']).length} 条：${showAdded(rF1fNew.violations, BASE['F1-f'])}`)

  // ── 反向臂（"注释里的散文/被中和的字段"⇒ 增量必须为 0）──────────────────────
  const proseBlock = '\n/* 说明：本文件通过 useNews() 读取全局状态。 */\n'
  const proseMulti = "\n/*\n说明：下面提到 useNews() 只是散文\nimport { useNews } from '@/modules/present/store/newsStore'\n*/\n"
  const proseLine = '\n// 说明：本文件通过 useNews() 读取全局状态。\n'
  const bT = ALLOW_F2B.find(([f]) => ctx.files.some((x) => x.rel === f))?.[0]
  const cT = ALLOW_F2C.find(([f]) => ctx.files.some((x) => x.rel === f))?.[0]
  const offList = 'src/modules/present/pages/About.tsx'
  const armGreen = (name, judgeId, probeViolations, detail) =>
    add(name, noAdded(probeViolations, BASE[judgeId]), `${detail} ⇒ 判红合计 ${probeViolations.length} 条、**新增 ${added(probeViolations, BASE[judgeId]).length}**（增量期望 0）`)

  if (bT) {
    armGreen('F2-b（块注释散文·单行）⇒ 增量应 0', 'F2-b', judgeF2b(extractSrcFaces(bumpFile(ctx.files, bT, proseBlock))).violations, `往清单内文件 ${bT} 追加 \`/* 说明：… useNews() … */\``)
    armGreen('F2-b（整行 // 散文）⇒ 增量应 0（回归）', 'F2-b', judgeF2b(extractSrcFaces(bumpFile(ctx.files, bT, proseLine))).violations, `追加整行 \`// 说明：… useNews() …\``)
    armGreen('F2-b（**跨行**块注释散文）⇒ 增量应 0', 'F2-b', judgeF2b(extractSrcFaces(bumpFile(ctx.files, bT, proseMulti))).violations, `追加跨行块注释散文到 ${bT}`)
  } else {
    for (const n of ['F2-b（块注释散文·单行）⇒ 增量应 0', 'F2-b（整行 // 散文）⇒ 增量应 0（回归）', 'F2-b（**跨行**块注释散文）⇒ 增量应 0']) add(n, false, '找不到清单内的 F2-b 目标文件 —— 臂无法成立')
  }
  if (ctx.files.some((x) => x.rel === offList)) {
    armGreen('F2-a（**跨行**块注释散文·内含 import 行）⇒ 增量应 0', 'F2-a', judgeF2a(extractSrcFaces(bumpFile(ctx.files, offList, proseMulti))).violations, `往清单外文件 ${offList} 追加跨行块注释散文（其内一行以 \`import … newsStore\` 开头）`)
  } else add('F2-a（**跨行**块注释散文·内含 import 行）⇒ 增量应 0', false, `找不到 ${offList} —— 臂无法成立`)
  if (cT) {
    armGreen('F2-c（块注释散文）⇒ 增量应 0', 'F2-c', judgeF2c(extractSrcFaces(bumpFile(ctx.files, cT, "\n/* 说明：本文件用 fetch('/api/state' 取全局态。 */\n"))).violations, `往清单内文件 ${cT} 追加含 \`fetch('/api/state'\` 的块注释散文`)
  } else add('F2-c（块注释散文）⇒ 增量应 0', false, '找不到清单内的 F2-c 目标文件 —— 臂无法成立')
  armGreen('F2-d（JSX 注释里的 <Route>·单行）⇒ 增量应 0', 'F2-d', judgeF2d(`${ctx.appText}\n              {/* <Route path="/__nc_f2d_comment__" element={<NotFound />} /> */}\n`).violations, '往 App.tsx 追加 JSX 注释里的 <Route path="/__nc_f2d_comment__">')
  armGreen('F2-d（JSX 注释里的 <Route>·**跨行**）⇒ 增量应 0', 'F2-d', judgeF2d(`${ctx.appText}\n              {/*\n                <Route path="/__nc_f2d_comment__" element={<NotFound />} />\n              */}\n`).violations, '往 App.tsx 追加**跨行** JSX 注释里的 <Route>')

  if (bT && ctx.files.some((x) => x.rel === offList)) {
    const withUnrelated = bumpFile(ctx.files, offList, '\nconst __ncUnrelatedCall__ = useNews()\n')
    const baseU = judgeF2b(extractSrcFaces(withUnrelated)).violations
    const proseU = judgeF2b(extractSrcFaces(bumpFile(withUnrelated, bT, proseBlock))).violations
    add(
      '★ F2-b（散文臂对**无关违规**免疫·增量语义）⇒ 仍判"击穿"',
      baseU.length > 0 && noAdded(proseU, baseU),
      `先在 ${offList} 注入一条**无关**违规（基线违规 ${baseU.length} 条），再对 ${bT} 加散文 ⇒ 违规仍 ${proseU.length} 条、**新增 ${added(proseU, baseU).length}** ⇒ 本臂判"击穿"`,
    )
  } else add('★ F2-b（散文臂对**无关违规**免疫·增量语义）⇒ 仍判"击穿"', false, '找不到注入点 —— 臂无法成立')

  // ── 危险方向臂（散文绿了，真调用必须仍红）────────────────────────────────
  if (bT) {
    const r = judgeF2b(extractSrcFaces(bumpFile(ctx.files, bT, '\nconst __ncProseArm__ = useNews()\n')))
    add('F2-b（真调用）⇒ 必须仍红（危险方向）', added(r.violations, BASE['F2-b']).some((v) => v.includes('次数增加') && v.includes(bT)), `往 ${bT} 追加真调用 ⇒ 新增违规 ${added(r.violations, BASE['F2-b']).length} 条：${showAdded(r.violations, BASE['F2-b'])}`)
  } else add('F2-b（真调用）⇒ 必须仍红（危险方向）', false, '找不到清单内的 F2-b 目标文件 —— 臂无法成立')
  if (cT) {
    const r = judgeF2c(extractSrcFaces(bumpFile(ctx.files, cT, "\nconst __ncProseArmC__ = fetch('/api/state')\n")))
    add('F2-c（真调用）⇒ 必须仍红（危险方向）', added(r.violations, BASE['F2-c']).some((v) => v.includes(cT)), `往 ${cT} 追加真调用 ⇒ 新增违规 ${added(r.violations, BASE['F2-c']).length} 条：${showAdded(r.violations, BASE['F2-c'])}`)
  } else add('F2-c（真调用）⇒ 必须仍红（危险方向）', false, '找不到清单内的 F2-c 目标文件 —— 臂无法成立')

  // ── F1-d / F1-f 两向臂 ─────────────────────────────────────────────────
  const dKey = ALLOW_F1D_KEYS.find((k) => new RegExp(`delete\\s+[A-Za-z_$][\\w$]*\\s*\\.\\s*${k}\\b`).test(ctx.accessText))
  if (dKey) {
    const dm = ctx.accessText.match(new RegExp(`delete\\s+[A-Za-z_$][\\w$]*\\s*\\.\\s*${dKey}\\b`))
    // ⚠ 注入形态 = **真实人类写法**（把这一行注释掉，保留文字）：首版用"删掉文字"⇒ 测不出"注释里的 delete 被误数"。
    const r = judgeF1d(ctx.accessText.replace(dm[0], `/* ${dm[0]} */`))
    add('F1-d（缩减摘除面：注释掉一处 delete）⇒ 必须红', added(r.violations, BASE['F1-d']).some((v) => v.includes(dKey)), `撤掉一处 \`${dm[0]}\`（少一个摘除键 \`${dKey}\`）⇒ 新增违规 ${added(r.violations, BASE['F1-d']).length} 条：${showAdded(r.violations, BASE['F1-d'])}`)
  } else add('F1-d（缩减摘除面：注释掉一处 delete）⇒ 必须红', false, '7 键里找不到任何 delete 可撤 —— 臂无法成立')
  const neutralAnchor = 'if (hasRecord) delete out.record'
  if (ctx.accessText.includes(neutralAnchor)) {
    const r = judgeF1d(ctx.accessText.replace(neutralAnchor, 'if (hasRecord) { delete out.record; out.record = null }'))
    const A2 = added(r.violations, BASE['F1-d'])
    add(
      'F1-d（值被中和）⇒ 必须红且理由=值被中和（不是缩减）',
      A2.some((v) => v.includes('值被中和') && v.includes('record')) && !A2.some((v) => v.includes('缩减')),
      `臂 E 形态（\`delete out.record;\` 保留 + \`out.record = null\`）⇒ 新增违规 ${A2.length} 条、理由=[${A2.map((v) => (v.includes('值被中和') ? '值被中和' : v.includes('缩减') ? '缩减' : '其他')).join(',')}]：${showAdded(r.violations, BASE['F1-d'])}`,
    )
  } else add('F1-d（值被中和）⇒ 必须红且理由=值被中和（不是缩减）', false, `锚点未命中（${neutralAnchor}）—— 臂无法成立`)
  const truncRollback = ctx.accessText.replace(/delete\s+out\.events/g, '/* __negctl_removed_delete__ */')
  if (truncRollback !== ctx.accessText && !/delete\s+out\.events/.test(truncRollback)) {
    const r = judgeF1f(truncRollback)
    add('F1-f（撤销唯一摘除面）⇒ 必须红', added(r.violations, BASE['F1-f']).some((v) => v.includes('一个 `delete` 都没有')), `把唯一允许的摘除面 \`delete out.events\` 整体撤销（= DETACH_LIST_EVENTS 翻回 false 的形态）⇒ 新增违规 ${added(r.violations, BASE['F1-f']).length} 条：${showAdded(r.violations, BASE['F1-f'])}`)
  } else add('F1-f（撤销唯一摘除面）⇒ 必须红', false, '源码里没有 `delete out.events` 可供撤销 —— 臂无法成立')

  // ① **危险方向**：删掉一条**仍在依赖面内**的清单行 ⇒ 必须红（证明清单不是随便删的）
  const liveRow = ALLOW_F2B.find(([f]) => ctx.files.some((x) => x.rel === f && /useNews\s*\(\s*\)/.test(x.text)))
  if (liveRow) {
    const r = judgeF2b(extractSrcFaces(ctx.files), ALLOW_F2B.filter(([f]) => f !== liveRow[0]))
    add(
      'F2-b（删掉**仍在依赖面内**的清单行）⇒ 必须红',
      added(r.violations, BASE['F2-b']).some((v) => v.includes('新增') && v.includes(liveRow[0])),
      `把仍在依赖面的 ${liveRow[0]} 从清单里删掉 ⇒ 新增违规 ${added(r.violations, BASE['F2-b']).length} 条：${showAdded(r.violations, BASE['F2-b'])}`,
    )
  } else add('F2-b（删掉**仍在依赖面内**的清单行）⇒ 必须红', false, '找不到仍在依赖面的清单行 —— 臂无法成立')
  // ② **清理安全方向**：注入一条**陈旧行**（清单有、现状无）⇒ 仍绿 + **点名**（不是只给数字）
  const staleProbe = ['src/modules/present/pages/MapPage.tsx', 5]
  const rStale = judgeF2a(extractSrcFaces(ctx.files), ALLOW_F2A.concat([staleProbe]))
  add(
    'F2-a（注入一条**陈旧行**）⇒ 仍绿 + **点名**',
    noAdded(rStale.violations, BASE['F2-a']) && rStale.removed.includes(staleProbe[0]),
    `清单里注入陈旧行 ${staleProbe[0]}（现状已无该依赖）⇒ 新增违规 ${added(rStale.violations, BASE['F2-a']).length}（期望 0）、removed=[${rStale.removed.join('、')}]`,
  )
  //   它曾把 ⊆ 契约反掉：同一份输出里判据行写「消失不判红」而退出码是 1，且**每迁一页都会红**
  // 直到有人动冻结清单。**陈旧行只提示、不阻塞**。
  // ★ 取而代之：给**⊆ 契约本身**加常驻臂（= 该条那个"两次都 exit 0"的机检形态）。
  const leftFiles = ctx.files.map((x) =>
    x.rel === bT
      ? { ...x, text: x.text.split('\n').filter((l) => !/store\/newsStore/.test(l)).join('\n').replace(/useNews\s*\(\s*\)/g, 'undefined') }
      : x,
  )
  if (bT) {
    const rLeft = judgeF2b(extractSrcFaces(leftFiles))
    add(
      '★ ⊆ 契约（文件离开依赖面 ⇒ **不判红** + **点名**）',
      noAdded(rLeft.violations, BASE['F2-b']) && rLeft.removed.includes(bT),
      `把 ${bT} 从**现状**里移出（清单行保留 = 陈旧行形态）⇒ 新增违规 ${added(rLeft.violations, BASE['F2-b']).length}（期望 0）、判据绝对红数 ${rLeft.violations.length}、removed=[${rLeft.removed.join('、')}]`,
    )
  } else add('★ ⊆ 契约（文件离开依赖面 ⇒ **不判红** + **点名**）', false, '找不到可移出的清单内文件 —— 臂无法成立')

  const chkBad = armCountCheck([{ criterion: '（合成）单臂', ok: true }], 2)
  const chkGood = armCountCheck([{ criterion: '（合成）单臂', ok: true }], 1)
  const canBad = armCanaryCheck([{ criterion: '无关的臂', ok: true }], ['⊆ 契约'])
  const canGood = armCanaryCheck([{ criterion: '★ ⊆ 契约（…）', ok: true }], ['⊆ 契约'])
  add(
    '★ 臂数断言 + 关键臂 canary 两向（不符 ⇒ 红；相符 ⇒ 绿）',
    chkBad.ok === false && chkGood.ok === true && chkBad.msg.includes('臂数不符') && chkBad.msg.includes('不可达') &&
      canBad.ok === false && canGood.ok === true && canBad.msg.includes('关键臂缺失'),
    `（合成，非真身）臂数：期望 2 实得 1 ⇒ ${chkBad.ok ? '未判红 ✗' : '判红 ✓'}；canary：缺 1 条 ⇒ ${canBad.ok ? '未判红 ✗' : '判红 ✓'}「${canBad.msg.slice(0, 60)}…」；在位 ⇒ ${canGood.ok ? '判绿 ✓' : '误判红 ✗'}`,
  )
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────
console.log('════════ 冻结令机检（v1→v2 迁移  F1/F2）════════')
console.log(`  脚本自身 sha256 = ${SELF_SHA}`)
console.log(`  （指纹用途：对不上 = 你跑的不是冻结版；先确认自己跑的是不是最终版）`)
console.log(`  被测仓根 = ${ROOT}${argRoot ? '（--root 副本模式；真身未被读之外地触碰）' : ''}`)
console.log(`  允许清单量取时刻 = ${MEASURED_AT_UTC}（本次当场现取，未从方案  抄）`)
console.log('  清单语义 = 依赖面【⊆】：新增红、消失不红；/api/state 四键【==】：新增/缺失均红')

let ctx
try {
  const src = collectSrcFaces()
  ctx = {
    files: src.files,
    imports: src.imports,
    useNews: src.useNews,
    fetchState: src.fetchState,
    useNewsDefs: src.useNewsDefs,
    appText: readText(join(ROOT, 'src/App.tsx'), 'src/App.tsx'),
    indexText: readText(join(ROOT, 'server/index.mjs'), 'server/index.mjs'),
    stateStoreText: readText(join(ROOT, 'server/shared/state-store.mjs'), 'server/shared/state-store.mjs'),
    accessText: readText(join(ROOT, 'server/shared/db/access.mjs'), 'server/shared/db/access.mjs'),
  }
} catch (err) {
  console.error(`✗ 机检自身失败（采集阶段）：${err?.message ?? err}`)
  process.exit(1)
}

console.log(`  扫描面：src/ 下 ${ctx.files.length} 个 .ts/.tsx`)

// ── 逐条判据 ─────────────────────────────────────────────────────────────────
const results = [judgeF2a(ctx), judgeF2b(ctx), judgeF2c(ctx), judgeF2d(ctx.appText), judgeF1b(ctx.indexText, ctx.stateStoreText), judgeF1d(ctx.accessText), judgeF1f(ctx.accessText)]

console.log('\n──── 判据（7 条；每条一行）────')
let failed = false
for (const r of results) {
  if (r.violations.length) {
    failed = true
    console.error(`✖ ${r.id}  ${r.title}`)
    console.error(`      ${r.summary}`)
    for (const v of r.violations) console.error(`      · ${v}`)
  } else {
    console.log(`✔ ${r.id}  ${r.title}`)
    console.log(`      ${r.summary}`)
  }
}

console.log('\n──── 陈旧行检查（不含 F1-b：响应缺 key 已在判据行直接判红，不属于依赖面陈旧行）────')
for (const r of results.filter((r) => r.id !== 'F1-b')) {
  const arr = r.removed ?? []
  console.log(`  ${r.id}：已消失 ${arr.length}${arr.length ? '：' + arr.join('、') : ''}`)
}
const staleRows = results.filter((r) => r.id !== 'F1-b').flatMap((r) => (r.removed ?? []).map((f) => `${r.id}:${f}`))
if (staleRows.length) {
  console.log(`  ⚠ 陈旧行 ${staleRows.length} 条：${staleRows.join('、')}`)
  console.log('     ⇒ 建议由该行的属主按「允许清单说真话」删除（点名 + 每次运行打印已让"新的消失"不会被掩掉）。')
  console.log('     ★ **不影响本闸判定**：⊆ 语义下"**消失不判红**" —— 迁移推进本身不能红，否则每迁一页都要动冻结面；')
  console.log('       且"判据行说不判红、退出码却是红"会自相矛盾。**本项是观察项：只提示、不参与 exit code。**')
  console.log('       ')
} else {
  console.log('  ⇒ 全部为 0（**"已消失 0"是新常态**）：清单规模与现状规模逐表一致，无陈旧记账。')
}

if (VERBOSE) {
  console.log('\n──── 观测到的依赖面（**现观测**文件:行号；供人工复核清单 provenance）────')
  console.log('  ⚠ 与 ALLOW_* 里记的「量取时刻行号」可能有差（别的单会编辑 `src/`）——判据只比集合与次数，不比行号，该差异不是缺陷。')
  const show = (label, hits) => {
    console.log(`  ${label}（${hits.length} 处）：`)
    for (const h of hits) console.log(`    ${h.rel}:${h.line}`)
  }
  show('F2-a newsStore 导入', ctx.imports)
  show('F2-b useNews() 调用', ctx.useNews)
  show("F2-c fetch('/api/state')", ctx.fetchState)
  console.log(`  F2-d 路由字面量（${extractAppRoutes(ctx.appText).length} 条）：${extractAppRoutes(ctx.appText).join(' ')}`)
  console.log(`  F1-b 顶层键：${(extractStateTopKeys(ctx.indexText, ctx.stateStoreText) ?? []).join(', ')}`)
  console.log(`  F1-d 摘除键（stripStoryDetailForClient）：${(extractStripDeleteKeys(ctx.accessText) ?? []).join(', ')}`)
  const nz = extractNeutralizedKeysInFn(ctx.accessText, ANCHOR_STRIP_FN)
  console.log(`  F1-d 值被中和（第三臂，**允许清单 ${ALLOW_F1D_NEUTRALIZED_KEYS.length} 项** = 空集）：${nz.found ? (nz.pairs.length ? nz.pairs.map((x) => `${x.obj}.${x.key}=${x.val}`).join(', ') : '（无）') : '（⚠ 函数锚点找不到）'}`)
  const tf = extractTruncateDeleteKeys(ctx.accessText)
  console.log(`  F1-f 摘除键（truncateStateForClient，**允许清单 ${ALLOW_F1F_KEYS.length} 项** = ${ALLOW_F1F_KEYS.join(', ')}）：${tf.found ? (tf.keys.length ? [...new Set(tf.keys)].join(', ') : '（0 键 —— ⚠ 摘除面被整体撤销 ⇒ 判红）') : '（⚠ 函数锚点找不到 ⇒ 判据失效）'}`)
  console.log
}

// ── 负控自检（★ 每次运行都打印）───────────────────────────────────────────────
console.log('\n──── 负控自检（临时构造违规输入，断言判据确实会红；纯内存，零文件写入）────')
const negCtls = runNegativeControls(ctx)
const negBase = negCtls.baseline ?? {}
console.log(`  增量基线（本树既有违规数，**所有臂只判"新增"、不受其影响**）：` +
  Object.entries(negBase).map(([k, v]) => `${k}=${v.length}`).join(' ｜ '))

for (const n of negCtls) {
  if (n.ok) console.log(`✔ 负控 ${n.criterion}：${n.detail}`)
  else {
    failed = true
    //   会把"树上有别的违规"或"本臂注入没生效"误导成"抽取器坏了"）。
    console.error(`✖ 负控 ${n.criterion} **未击穿**（= 本臂断言未命中；与"抽取器空转"是两回事，见下方独立检查）`)
    console.error(`      ${n.detail}`)
  }
}
const negOk = negCtls.filter((n) => n.ok).length
console.log(`  负控 ${negOk}/${negCtls.length} 击穿${negOk === negCtls.length ? '（7 条判据都"见过它为假"）' : '（有臂未击穿 ⇒ 该判据的这条性质只算"未证伪"）'}`)

const armChk = armCountCheck(negCtls, EXPECTED_ARMS)
const canChk = armCanaryCheck(negCtls, REQUIRED_ARM_CANARIES)
console.log(`\n──── 负控臂清单（**可数**：实跑 ${negCtls.length} 条 / EXPECTED_ARMS ${EXPECTED_ARMS}；陈旧行观察**不在**臂清单内 —— 它是观察项，见上方「陈旧行检查」）────`)
negCtls.forEach((n, i) => console.log(`  ${String(i + 1).padStart(2)}. ${n.ok ? '✔' : '✖'} ${n.criterion}`))
if (armChk.ok) console.log(`  ⇒ ${armChk.msg}`)
else {
  failed = true
  console.error(`  ✖ ${armChk.msg}`)
}
if (canChk.ok) console.log(`  ⇒ ${canChk.msg}`)
else {
  failed = true
  console.error(`  ✖ ${canChk.msg}`)
}

const vacItems = [
  ['F2-a newsStore 导入', ctx.imports.length],
  ['F2-b useNews() 调用', ctx.useNews.length],
  ['F2-c fetch(…) 调用', ctx.fetchState.length],
  ['F2-d 路由字面量', extractAppRoutes(ctx.appText).length],
  ['F1-b 顶层键', (extractStateTopKeys(ctx.indexText, ctx.stateStoreText) ?? []).length],
  ['F1-d 摘除键', (extractStripDeleteKeys(ctx.accessText) ?? []).length],
  ['F1-f 摘除键', (() => { const t = extractTruncateDeleteKeys(ctx.accessText); return t.found ? [...new Set(t.keys)].length : 0 })()],
]
const vacZero = vacItems.filter(([, n]) => n === 0)
console.log('\n──── 抽取空转检查（与"负控未击穿"是两个独立失败原因，故分列）────')
console.log('  ' + vacItems.map(([k, n]) => `${k} ${n}`).join(' ｜ '))
if (vacZero.length) {
  failed = true
  console.error(`  ✖ 有 ${vacZero.length} 项抽到 0：${vacZero.map(([k]) => k).join(', ')} ⇒ **抽取器空转**（判据会把该情形在判据行显式报"抽取空转/判据失效"，不静默）`)
} else {
  console.log('  ⇒ 七项均非 0：**无"抽取器空转"**（若某项为 0，对应判据会在判据行显式报红，不是静默通过）')
}

// ── ★ 本闸不覆盖（如实声明，不许假称可机检）─────────────────────────────────
// 出处：方案 2.2 的可机检性逐条判定。**这三条本脚本不判、也不假装判**。
console.log('\n──── 本闸不覆盖（如实声明；不许当绿读）────')
console.log('  ⚠ F1-c  `mergeStatePayload` 不得增语义 —— 只有【弱判据】，本闸不当闸用：')
console.log('         方案判词：「行数不增 ≠ 语义不变（可以同长度改语义）⇒ 只能当"提醒"，不能当闸」。')
console.log('         ⇒ 下面两个数字**不参与 exit code**，仅供参考：')
try {
  const ssLines = readText(join(ROOT, 'server/shared/state-store.mjs'), 'server/shared/state-store.mjs').split('\n')
  const at = ssLines.findIndex((l) => /^function mergeStatePayload\s*\(/.test(l))
  if (at >= 0) {
    let end = at
    while (end < ssLines.length && !/^\}/.test(ssLines[end])) end++
    const body = ssLines.slice(at, end + 1)
    const refs = new Set()
    for (const l of body) for (const m of l.matchAll(/\b(?:inc|cur)\.([A-Za-z_$][\w$]*)/g)) refs.add(`${m[0]}`)
    console.log(`           行数 ${body.length}（方案写作时 111）；inc./cur. 字段引用集合 ${refs.size} 个 —— 二者不增【不等于】语义未变。`)
  } else {
    console.log('           （提醒哨兵：找不到 `function mergeStatePayload(` 的定义——它被改名/搬走了。）')
  }
} catch (err) {
  console.log(`           （提醒哨兵：读不到 server/shared/state-store.mjs：${err?.message ?? err}）`)
}
console.log('  ⚠ F1-e  「不得给 v1 加字段」的【语义半边】—— **不可机检**：')
console.log('         改字段含义/取值集合/口径而不改键名（例：`status` 取值集合由 {live,superseded,graded} 变化、')
console.log('         `record` 计数口径变化）⇒ 文本级与键集合级**都不可判**。')
console.log('         ⇒ 兜底：变更说明 + **人工 diff 审** + 口径登记表（`caliber-registry`）。')
console.log('  ⚠ F2-e  「`src/` 不得新增读取未在允许清单内的 state 字段」——**按示例字面不可机检**：')
console.log('         字段名是通用词（`status`/`record`/`title`/`at`/`events`），文本级无法把 `x.status` 归属到')
console.log('         "来自 state 的对象"，grep 会同时命中无关对象。')
console.log('         ⇒ 兜底：可行替代（需改 `src/types/news.ts`，属前端单）＝ 编译期键集冻结（方案 F2-f，**未实测**）。')
console.log('  ⇒ 合计：**可机检 7 条（本闸）／不可机检或仅弱判据 3 条（上述）**；')
console.log('     三条不是"以后再说"，而是**本闸明确不宣称覆盖**——需人工 diff 审 + 口径登记表兜底。')
console.log('  ⚠ **已知代价 / 反向臂覆盖不到**：')
console.log('     · F1-d / F1-f 的抽取是**文本级**（只认 `delete <obj>.<key>` 字面形态）⇒ 把某个 `delete`')
console.log('       改写成**等价写法**的合法重构（例：解构剔除 `const { record, ...rest } = out`、或把摘除')
console.log('       搬进别的 helper）**也会红**。这**不是漏报，是已知代价**；出路 = F3 例外通道')
console.log('       （变更说明 + 显式改允许清单 + CI 红→绿留痕）⇒ **先想 F3，别以为闸坏了**。')
console.log('     · 抽取已做**注释感知**（注释行 / 行内 `/* … */` 里的 `delete` 不算）⇒ 「把 delete 注释掉」会被')
console.log('       正确判为"缩减"；**残留**：代码行**尾随**的 `// delete x.y` 不剥（`//` 可能出现在字符串/URL 里，')
console.log('       与 check-route-methods.mjs 同一条保守口径）⇒ 那种写法会多算一个键 = **假红（方向是响的，不是静默）**。')
console.log('     · ★ **七条判据共用同一条注释感知路径**（`commentAwareCodeLines` / `commentStrippedView`）：')
console.log('       F2-a 导入 / F2-b 调用 / F2-c fetch / **F2-d 路由（含 JSX 注释 `{/* <Route … /> */}`）** /')
console.log('       F1-b 顶层键 / F1-d 摘除键 / F1-f 摘除键 —— 单行、行内、**跨行**块注释里的散文都不计数，真代码照计数。')
console.log('       —— 起因：旧版只剥整行 `//` ⇒ 一段块注释散文会让"次数增加"，**逼作者为了过闸去删文档**。')
console.log('       **残留（有意不做，方向已选）**：① 字符串字面量里的 token 仍被计数（例：`const s = \'useNews()\'`）⇒ 假红；')
console.log('       ② 代码行**尾随**的 `// … useNews()` 不剥（`//` 可能在字符串/URL 里，剥错会漏掉行内真实调用 = **假绿**，')
console.log('       那是最危险的方向）⇒ 只假红不假绿。**要改须先证明字符串感知不漏真调用**，本次未证 ⇒ 宁可不做只声明。')
console.log('     · 覆盖不到①「在别处另造第三种摘段机制」——不在上述两个函数体内的摘除，任何判据都不看')
console.log('       （与 F1-a 未实测同源）。')
console.log('     · 覆盖不到② 现已由**第三臂（值被中和）**覆盖 \`delete out.record; out.record = null\`（键集不变、字段以 null 下发）。')
console.log('       ⚠ **勘误**：本行原写"`delete out.record` 改成 `out.record = null`')
console.log('         键集不变 ⇒ 不红"——**实测不成立**：那种写法 delete 没了 ⇒ 键集缩减 ⇒ 命中"缩减"红（**方向是响的，不是静默**）。')
console.log('         真正"键集不变却仍多下发"的形态是**臂 E**（delete 与 \`= null\` 并存），由第三臂按"值被中和"这条理由判红。')

console.log('\n──── 汇总 ────')
console.log(`  判据 通过 ${results.length - results.filter((r) => r.violations.length).length} / ${results.length}，失败 ${results.filter((r) => r.violations.length).length}`)
console.log(`  负控 击穿 ${negOk} / ${negCtls.length}`)
console.log('  本闸覆盖 F2-a / F2-b / F2-c / F2-d / F1-b / F1-d / F1-f；不覆盖 F1-c（弱判据）/ F1-e / F2-e（不可机检）')
console.log(`  sha256=${SELF_SHA.slice(0, 12)}…（对不上 = 你跑的不是冻结版）`)

if (failed) {
  console.error('\n冻结令机检 FAIL ❌ —— 有新增的 v1 依赖面 / 抽取空转 / 负控未击穿')
  console.error('  修法：① 新增的依赖面若确有必要 ⇒ 走冻结令 F3【例外通道】（ 2.1）落变更说明 +')
  console.error('        在 ALLOW_* 里显式加行（带 provenance 行号）+ 留 CI 红→绿过程留痕；')
  console.error('        ② 否则撤掉该改动（P1-5 前不得给 v1 加东西）。')
  console.error('  ⚠ 绝不为了让本闸变绿去改被测文件的内容以规避判据。')
  process.exit(1)
}
console.log('\n冻结令机检 PASS ✅（7 条判据全绿 + 26 组负控全部击穿 + 臂数 == EXPECTED_ARMS 26 + 关键臂在位）')
