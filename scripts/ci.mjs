#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// BlueLine CI —— **唯一入口**。
//
// 为什么强调"单一入口"：闸门的语义只允许有一份实现。`.github/workflows/ci.yml` 只做
// checkout / setup-node / `npm ci` / `npm run ci` 这四件事，**绝不在 workflow 里另写一套
// 命令**——同一语义两套实现必然漂移，最后落到「CI 绿而本地红」或反过来，没人能复现。
//
// 用法：
//   npm run ci                 # 跑全部步骤
//   node scripts/ci.mjs        # 同上
//   CI_VERBOSE=1 npm run ci    # 每步打印完整输出（默认：通过步只打最后一行，失败步打全量）
//
// 退出码：0 = 全部通过；1 = 任一步失败，或"完整性门"不通过。
//
// 失败不早退（run-all）：所有步骤都跑完再汇总，一次 CI 就能看到**全部**坏掉的闸门，
// 而不是一次只暴露一个、来回 push 挤牙膏。单步超时会中断该步并判失败（防 CI 挂死）。
// ─────────────────────────────────────────────────────────────────────────────
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const VERBOSE = process.env.CI_VERBOSE === '1'
const STEP_TIMEOUT_MS = Number(process.env.CI_STEP_TIMEOUT_MS ?? 300_000)

const NODE = process.execPath
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx'

// ── 步骤清单 ─────────────────────────────────────────────────────────────────
// 显式列全，不用通配：通配会让"新加的文件没接进 CI"变成静默漏掉，
// 那正是本次要消灭的那类"假绿"。
const GATE_STEPS = [
  { label: 'npm run lint', cmd: NPM, args: ['run', 'lint'] },
  { label: 'npx tsc -b', cmd: NPX, args: ['--no-install', 'tsc', '-b'] },
  // tsc 管不到 .mjs（它不在 tsconfig 的 include 里），.mjs 的语法闸只能靠 node --check。
  { label: 'node --check server/index.mjs', cmd: NODE, args: ['--check', 'server/index.mjs'] },
  { label: 'node --check server/pipeline.mjs', cmd: NODE, args: ['--check', 'server/pipeline.mjs'] },
  { label: 'node --check server/shared/maintenance.mjs', cmd: NODE, args: ['--check', 'server/shared/maintenance.mjs'] },
]

// `scripts/check-*.mjs`（机检脚本家族）——同样**逐个显式列出**，不用通配。
// 这个家族的门是**默认拒绝**：凡是 scripts/check-*.mjs，没接进这里就必须在文件内
// 写一行 `// ci-exempt:<理由>`（为什么不能沿用标记判据、如何定案，见下方 FAMILIES）。
const MANDATED_CHECKS = [
  // 路由 method 声明表 ↔ 实际路由字面量（脚本自带负控自检，每次运行都打印）
  'check-route-methods.mjs',
  // 口径登记表机检：夹具自建 $TMPDIR 临时库 + 从 migrate-normalize.mjs 重放 DDL
  // 联机断言组 C 由 `--live=<baseUrl>` 门控、**默认不跑** ⇒ 零库零网可跑
  // （本次实测：无 flag 运行 exit 0，0/A/B/B′/D/E 六组共 46 条断言全过）
  // a 预渲染产物 ↔ Caddy 接线的机检。**A 组是纯静态接线一致性**（scripts/prerender-pages.mjs
  // 的 PAGES ↔ deploy/Caddyfile 的 `@pp_*` 接入段 ↔ deploy/upload.sh 的部署前置门，三者自洽；
  // 外加"接入集合**恰好 =** APPROVED_WIRED 4 页"的双向咬合断言——多接一页、少接一页都红）
  // ⇒ 零库、零网、零产物。实测（本次，无 `dist/prerendered/`）：exit 0、A 组 11 条断言全过。
  // B 组（产物哈希对齐 manifest / 零内联 script·style / 入口资源新鲜度 / 根节点非空）需
  // `npm run prerender` 的产物 ⇒ **本 CI 无产物时打印显式 `⊘ SKIP …` 行**（不静默跳过、不假绿），
  // 只有部署路径 `check-prerender-wiring.mjs --require-artifacts`（upload.sh 前置门）才硬拦
  // （实测：同一无产物状态下 exit 1）。
  //   它**含**实测可跑的 DB 组与网组（夹具 $TMPDIR 临时库 / `--live` 门控）⇒ 被**标记判据**归为
  //   "需 DB/网"、打印在「清单内、但标记判为…（刻意纳入，非错误）」那行；
  //   本个是**纯静态 + 产物组 SKIP**（文件内无 DB/网标记）⇒ 每次 CI 都**真跑**且必然有意义的断言，
  //   不依赖任何标记判据的宽容度。**两者都不靠标记判据兜底——check-* 家族默认拒绝，不登记就红。**
  'check-prerender-wiring.mjs',
  // 冻结令机检（v1→v2 迁移 F1/F2）：把「之前不得给 v1 加字段/加依赖 v1 的页面」
  // 从纪律变成 CI 红。覆盖 6 条纯文本判据（F2-a 导入面 / F2-b useNews 调用点 / F2-c
  // fetch('/api/state') 调用点 / F2-d 新增路由须走 v2 取数 / F1-b /api/state 顶层键集 /
  // F1-d ?detail 摘除键集），并**如实声明不覆盖** F1-c（只有弱判据）/ F1-e / F2-e（不可机检）
  // —— 那三条每次运行都显式打印「本闸不覆盖、需人工 diff 审 + 口径登记表兜底」。
  // 允许清单是**执行当时现取**的常量（带 provenance 行号），语义是 **⊆ 子集**（新增⇒红，删除⇒不红）。
  // 自带 8 组内存负控（每次运行都打印），另有 `--root=<副本目录>` 供副本树上做外部负控（规则 11）。
  // ⚠ **标记载荷 ≠ 资格判据**：本文件含 `fetch(` 字样（只在负控的**内存探针字符串**里、无网调用）
  //   ⇒ 会被标记判为"需网"、打印在「清单内、但标记判为需 DB/网（实测可跑，刻意纳入，非错误）」那行。
  //   **check-* 家族默认拒绝：登记才是资格**（不登记 ⇒ 门必报「应纳未纳」）。
  // ★ 本条目使 check-* 家族**成员数变为 5**（上一条注释里的「当前 4 个」是 定案当时的历史口径）。
  // 实测：`node scripts/check-state-freeze.mjs` exit 0（6/6 判据 + 8/8 负控）。
  'check-state-freeze.mjs',
  // 专题页时间线机检（R1–R8，前端单）。规格唯一事实来源 =
  // `` R1–R8」
  // A 组 8 条**静态**判据（R2 条目做瘦 / R3 信源列表区 / R4 chip 外链 + 优雅降级 / R6 口径注脚 /
  // R5 事件要素行 / R1+R8 确认不改 / 零新造色值）+ 8 组**内存负控**（每次运行都打印；
  // 负控不击穿 = 判据空转 ⇒ 本闸判红）。零 DB / 零网 / 零浏览器 ⇒ 每次 CI 真跑。
  // 色值内核 `buildColorWhitelist`/`scanColorText` **从 verify-ui.mjs 复用**（不造第二套实现；
  // 全树范围仍以 verify-ui 的「色值白名单」为真源，本闸只把范围收到本次 3 文件）。
  // B 组（真实 DOM）由 `--live=<baseUrl>` 门控、**默认不跑**（需 dev server + Chrome）。
  // ★ 本条目使 check-* 家族**成员数变为 6**（上一条「变为 5」是更早的历史口径）。
  // 实测：`node scripts/check-story-timeline.mjs` exit 0（8/8 判据 + 8/8 负控）；
  //      `--live=http://localhost:3000` 另加 B 组 9 条全绿。
  'check-story-timeline.mjs',
  // BL-WEB-001—011 离线源码契约：独立快讯入口、搜索代次、共享模态、手机布局、
  // 地图键盘、触控区、标题语义、紧迫度口径与详情页全局操作。零 DB / 零网 / 零浏览器；
  'check-web-review.mjs',
]

// 已登记、且在**无库无密钥**的 CI 里每次真跑的测试脚本。逐个显式列出。
//
// 判据（★ 定案，约定）：本家族**默认拒绝** —— 凡 scripts/test-*.mjs
// 必须在这里登记，或在文件内显式写一行 `// ci-exempt: <理由>`（与 check-* 家族同判据）。
// **不得再退回"标记判据"**（`!db && !net` 才算应纳）：那是本门已实证的洞，见下方 FAMILIES。
//
// 本家族 62 个文件，单逐个实测后的归类
//   · **登记 40**（原有 21 + 本次新增 19）—— 每个都单独 `node scripts/<f>.mjs` 实跑过 exit 0
//   · **豁免 22** —— 逐条理由写在各自文件内，可 `grep -n 'ci-exempt:' scripts/test-*.mjs` 复核
//     （构成：需生产库副本作数据源 19｜需外部注入库路径 1｜需本机活服务(localhost:8787) 1｜
//       ④ 非 DB/网原因、纯 node 下 import 失败 1 —— 明细与逐条理由见 changelog / 各文件内注释）
//     ④ `test-portfolio-edge-surge.mjs`：**不是** DB/网依赖 —— 它 import 的
//       `src/modules/present/components/portfolio/format.ts` 含 Vite 别名 `@/modules/present/lib/direction`，
//       `node` 无法解析 ⇒ ERR_MODULE_NOT_FOUND exit 1。**已在报告中如实上报，本次边界内不修**
//       （修它要动 `src/` 或改该测试的 import，两者都越出本次文件边界）。
//
// ★ **计数变更（待办 (l) 落地）：豁免 22 → 21** —— −1 的唯一原因 = 本项。
//   ④ 已**修好并纳入 CI**：`src/modules/present/components/portfolio/format.ts:21` 的别名 import 改为相对路径
//   `'../../lib/direction.ts'`（**只改路径写法，逻辑逐字未动**）；`test-portfolio-edge-surge.mjs`
//   首行 `// ci-exempt:` 已删、并登记进下方 `MANDATED_TESTS` ⇒ 该文件从"从不执行"变成"每次 CI 真跑"
//   （实测 `node scripts/test-portfolio-edge-surge.mjs` ⇒ exit 0、84 项检查 0 失败 / ALL PASS）。
// ⇒ 上方 ④ 那一段自此是**历史记录**（当时的归类），不再代表现状
//     现行豁免构成 = 需生产库副本 19｜需外部注入库路径 1｜需本机活服务(localhost:8787) 1 = **21**。
// ⚠ 上述 62/40/22 是 ** 定案当时** 的快照（不随后续新增而改）。
//     静默停摆治本次新增登记 2 个（test-task-queue-lease / test-portfolio-freshness，
//     均为自建临时库或 :memory: 合成库）⇒ 现行登记数 = 42。
// 清单与判据见文件末尾的 assertCompleteness()，CI 每次都重算并打印。
const MANDATED_TESTS = [
  'test-init-db.mjs',
  // 命中率诊断 /市场 regime / 基率锚 / honest-null 三旋钮的纯函数与提示块
  // （零 DB/网/LLM，直接 import 真源；默认值断言防"悄悄关掉"）。
  // 诊断 （追涨护栏）：buildMomentumGuardLine 触发矩阵/文案契约（22-33%
  // 实证只在正动量行）+ 旋钮默认值 + marketBlock 接线结构断言。零 DB/网/LLM。
  // 诊断 （同向簇监控，先监控后限额）：evaluateClusterStats 边界矩阵
  // （60% 严格大于 / flat 不进分子 / n<10 方向条静默 / 板块 ≥4 笔）+ 包装层注入缝
  // （fake db/notify/today/now：当日口径、payload 要素、20h 节流、开关关静默）。
  // 宏观内容补强 ②③ + //regime 纯函数（方向/立场/量纲/摘要）
  // + coverage 静态集成状态 + UST 失败 5min 短 TTL + 商品 96h 新鲜度剔除。合成 SQLite
  // （commodity_market/pf_benchmark_bars）+ 注入式 fetchUst/now 缝，零网络零生产库。
  'test-regime.mjs',
  // 宏观内容补强 ① + 板块归并/中位数/涨跌家数 + forecast.pending
  // 新口径（direction 为 null 的待裁计数）。合成 SQLite（entities/stock_market/forecast_events），
  // 零网络零生产库。
  'test-sectors.mjs',
  // 宏观内容补强（港股资金）：港交所每日报告解析读数（成交额/涨跌家数/沽空）
  // 的合成库断言。实测 单独跑 exit 0（ALL PASS）。零网络零生产库。
  'test-hk-flows.mjs',
  // 预测锚补强：驱动资产锚 / 逆势闸门 / 噪声下限 / 上游治理 / 宏观传导的纯函数
  // 与合成库断言。实测 单独跑 exit 0（ALL PASS）。零网络零生产库。
  // 概率校准（分桶命中率/校准曲线）纯函数断言。实测 单独跑 exit 0（ALL PASS）。
  // 零网络零生产库。
  // 信息补强 ③④：宏观日历四类新增项（产业/政策/调仓/中国数据）种子合规 +
  // 窗口过滤 + 标注纪律。修时间衰减型夹具（云栖大会 已滚出前瞻窗口
  // 断言侧改为相对今天判定，意图不变）后实测 exit 0（ALL PASS）。零网络零生产库。
  'test-macro-calendar-types.mjs',
  // 宏观内容闸：独立正反控制、编译后正则、事件/预测同谓词、feed 与账本内存库回归。
  'test-macro-content-gate.mjs',
  // 今日页跨时区日期：UTC/Melbourne、字符串/Date/时间戳与纯日历日。
  'test-date-local-format.mjs',
  // wedge 根治 ②：出站熔断器全生命周期（闭合→3 连败开路→fail-fast→冷却→
  // 半开探测成功闭合/失败再开路）+ host 隔离 + 'http' 不计失败口径。纯内存、now 注入。
  'test-outbound-guard.mjs',
  // wedge 根治 ①：事件循环看门狗——连续 3 窗超阈才触发 / 宽限期不判 /
  // 单尖峰不触发 / 触发先 dump（resources+熔断器快照）再 exit(1)。now/exit/logger 全注入，
  // 不真 exit、不真等窗口。
  'test-watchdog.mjs',
  // 缓存新鲜度 + ETag 不变式（名字里管着 DB，但用的是自己的 /tmp 临时库，CI 可跑）
  'test-state-cache-freshness.mjs',
  // a 签名对 omit 免疫
  'test-story-signature.mjs',
  // b 详情覆盖
  // (e) 单：**omit 形态 ≡ full 形态**的端到端核验（图实际消费的那条管线：priceBandRows →
  // 剔 live → dedupeHistoryByDay/8 条封顶），覆盖四类数据形态（普通 / commodity-* 16 个 /
  // IDX-* 5 个 / 空态文案）—— 定的"唯一能同时抓住 (c)(d) 两类回归的检查"。
  // 默认**纯离线**：读仓内夹具 `scripts/fixtures/omit-detail-equivalence.json`（21Z 采集）
  // + `src/modules/present/lib/` 三个纯函数真源；真接口那一组由 `--live=<baseUrl>` 门控、默认不跑
  // （`--live` 路径开头有"陈旧实例守卫"）。
  // ⚠ **标记载荷 ≠ 资格判据**：脚本里有 `fetch(` 字面量（只在 --live 组里用到）⇒ 它仍会被
  // 打印在「清单内、但标记判为"需 DB/网"（实测可跑，刻意纳入，非错误）」那行——那段输出**保留**
  // （它是有价值的诚实说明），但**本家族自 定案起改默认拒绝**，所以**登记对本文件同样有杠杆**
  // 注释掉这一行 ⇒ 门必报「应纳未纳」。旧标记判据下则不会红（反向负控实证），那是已关的洞。
  // 实测：无 flag 运行 exit 0（54 条断言全过）。
  // 默认**纯离线**：只读 `src/modules/present/lib/storyDetail.ts` 与仓内夹具常量，零库零网零写盘；
  // 真数据那一组由 `--live=<baseUrl>` 门控、默认不跑（见脚本 `if (LIVE_BASE)`）。
  // ⚠ 同类处境：脚本里有 `fetch(` 字面量（只在 `--live` 组里用到）
  // ⇒ 标记判据会把它归为"含网标记"，打印在「清单内、但标记判为"需 DB/网"（实测可跑，刻意纳入，非错误）」那行
  // （那段打印**保留**：标记载荷 ≠ 资格判据）。
  // ★ **本文件正是该洞的实证样本**：旧标记判据下，**把它这一行注释掉，门不会红**
  //   ——因为 `net=true` ⇒ 它从一开始就不在"应纳"集合里，"登记"对它不承载任何约束。
  // 本家族改默认拒绝后，这行成了**断言**：注释掉 ⇒ 门必报「应纳未纳」（本次反向负控实测）。
  // 实测：无 flag 运行 exit 0（27 条断言全过）。
  // (i) 单：账本「已复盘涨跌行 + 对照基准」补取路径的**离线机检**（(a) 单的机检固化）。
  // 钉六条口径：① 归组**从 stories 出发**（绝不遍历 items 键造行 = 幽灵专题）；② 剥 v2 注入的
  // 3 键（storyId/storyTitle/kind）⇒ 贴回值与 full 逐行同键同值；③ **不伪造 0**（无行 ⇒ 保持
  // "没有该段"，绝不写 `[]`）；④ `priceLedgerRowState` **路 A 四态**（graded/superseded/live/无行，
  // 且**判据真的是行内 `status`**——`status='superseded'` + verdict 非空仍判 superseded）；
  // ⑤ `gradedTruncationOf` 的**封顶被咬**分支（今日真库单 story ≤10 行、该形态不可得 ⇒ 用
  // **合成夹具**覆盖，来源见脚本文件头）；⑥ **等价主断言**：omit + 补取 后账本读数与 full
  // **逐条相同**（逐 story 逐行逐字段）。另含**组 7 反空转自检**（6 类桩必须击穿对应组）。
  // 默认**纯离线**：零库、零网、零写盘、零 LLM——只读仓内夹具
  // `scripts/fixtures/omit-detail-equivalence.json`（(e) 单产物，**复用、不造第二份全量夹具**；
  // 采集时点:21:36Z，随夹具落盘）+ `src/modules/present/lib/storyDetail.ts` 真源。
  // **无 DB/网标记** ⇒ 完整性门把它判为"纯"并要求登记（本行即登记）。
  // 负控用 `--module=$TMPDIR/副本.ts`（不在本清单里跑）。实测：无 flag 运行 exit 0（47 条断言全过）。
  // 静默停摆治本三件套：任务队列的「遇锁重试 / 租约心跳 / 僵尸行回收 /
  // 挡回可观测」。自建 $TMPDIR 临时库（BLUE_LINE_DB_FILE 在 import 前指向它）+ 清空
  // 告警 webhook（notify 全注入 fake）⇒ 零生产库、零网络、零真实告警。
  'test-task-queue-lease.mjs',
  // 同日治本 ④：模拟盘账本新鲜度审计的边界（盘中正常态不误报 / 引擎停摆必报 /
  // 行情源停摆必报 / CN 长假不误报 / ok 不发告警）。:memory: 合成库，零生产库零网络。
  'test-portfolio-freshness.mjs',
  // 作用域回归守卫（finally 引用兄弟作用域绑定的 ReferenceError 类）
  'test-pipeline-scope-probe.mjs',
  // ── 下列 15 个纯函数测试（实测：无 DB、无网）────────────────────────────────
  'test-cn-market-holidays.mjs',
  'test-portfolio-cash-derive.mjs',
  'test-dividend-sync-rounds.mjs',
  'test-portfolio-math.mjs',
  'test-file-lock-ledgers.mjs',
  'test-quote-verification.mjs',
  'test-forecast-date-precision.mjs',
  'test-retrieval-cninfo-restatement.mjs',
  'test-management-statements.mjs',
  'test-v2-stream-gate.mjs',

  // ── ★ 单新增 19 个──────────────────────────────────────────
  // 这 19 个原先**不是**因为不能跑才不在清单里，而是被"标记判据"误排除——
  // 它们各自命中了某个 DB/网标记（多为 `DatabaseSync` / `node:sqlite` 字样），
  // 但**逐处核对可达性后确认：全部只用 `:memory:` 内存库或自建 `$TMPDIR` 临时库，
  // 零生产库、零网络、零写盘**（判据：先看标记命中处 → 再看那几处在不在可达路径上 →
  // 最后**逐个实际 `node scripts/<f>.mjs` 实跑，exit 0**，不是读码猜的）。
  // ⚠ 逐文件实测记录（每个都单独跑过、exit 0）见 changelog「」条；未实跑的**一个都没有**
  //   —— 需生产库/需活服务的 21 个已按规则 12 在各自文件内写 `ci-exempt`（可 grep 复核；
  // 原 22 个中的 ④「非 DB/网原因」已于 修好并登记进本清单——见文件头「计数变更」）。
  // 登记后它们从"从不执行"变成"每次 CI 真跑"。
  // ① 内存库 / 自建临时库夹具（16）
  'test-bhp-claims.mjs',
  'test-delisted-empty-tracked.mjs',
  'test-history-merge-tx.mjs',
  // 写入安全：读-写窗口期内新建专题不被误删
  // （observedStoryIds 基线）+ 失败路径不留开事务/写锁。纯内存夹具库、无网、无外部依赖。
  'test-persist-state-safety.mjs',
  // LLM 并发闸选择：起假上游量真峰值，锁住「按有效 model 选池」
  // —— 同值模型必共池、传 pro 档名必走 pro 池。本地回环 HTTP，无外网。
  'test-llm-gate-selection.mjs',
  // 数据新鲜度判据：三档阈值 + 「用 last_refreshed_ms 而不是
  // savedAt」的负控（写 savedAt=now 后读数必须不变）。真 sqlite 夹具，无网。
  'test-freshness.mjs',
  'test-layer-signals.mjs',
  'test-ma-motive-review.mjs',
  'test-ma-signals.mjs',
  'test-market-close-semantics.mjs',
  'test-pharma-pipeline-assets.mjs',
  'test-stock-shell-untracked-skip.mjs',
  'test-forecast-rationale-length.mjs',
  // 复核 ID 文本清洗单一真源（server/shared/internal-id-text.mjs）单测。
  // 覆盖复核实测的全部泄漏形态（`（<epoch>-n）`/`（证据事件 …）`/`（动态…）`/`（事件-…）`/
  // `（eventId：…）`/`（id …）`/截断残片等）+ 干净正文负控（日期/金额/普通括号/「事件 173 起」
  // 逐字不变）+ 审计检测器负控 + 幂等。纯函数、零 DB/网 ⇒ 每次 CI 真跑。
  'test-internal-id-text.mjs',
  // 复核：情景账本首屏「近期事件情景」选择口径（未来日期优先
  // 已过期但未裁决的积压排后但保留）+ 旧升序口径负控。纯函数零 DB/网/React，
  // 直接 import src/modules/present/lib/topClaims.ts（Node 26 类型擦除，同 test-portfolio-edge-surge 先例）。
  'test-top-claims.mjs',
  // 复核 ≥4.5:1，含 hover 15%/20% 合成底）
  // + 源码扫描（凡 bg-brass/* 与 text-brass 同串必须用 text-brass-deep）+ 原色负控。
  // 纯函数/读源码，零 DB/网。
  'test-color-contrast.mjs',
  // 复核 子进程宿主（归属决策/消息排队/崩溃重启/优雅退出）。
  // 纯内存假子进程，零 fork/零库/零网。
  'test-cron-host.mjs',
  // ② 自建 $TMPDIR 库 + 显式注入 BLUE_LINE_DB_FILE 的守卫型（3）
  //    （test-verifier-* 两个在模块顶部即把 BLUE_LINE_DB_FILE 指向临时库；
  //      test-management-filter 用自建 base.sqlite 逐臂拷副本给子进程——均不读生产库）
  'test-verifier-anchor.mjs',
  'test-verifier-family.mjs',
  'test-management-filter.mjs',
  // ③ （feed 端点）的机检：默认路径零库零网（联机 HTTP 组由 `--live=` 门控）
  // 故应纳。⚠ 该单因并发护栏未自行登记（单当时正冻结本文件）
  // 由总经理在此补入；单已用副本实测"补此行 ⇒ 49/49、exit 0、该步 PASS"。
  'test-feed-endpoint.mjs',
  // ③′ （列表去 events）的机检：离线夹具默认跑、联机采集由
  //     `--live-before/--live-after` 门控 ⇒ 应纳。⚠ 该单同样因并发护栏未自行登记
  // （独占本文件），由总经理补入；单已用副本实测"补此行 ⇒ 50/50、exit 0"。
  'test-events-detach-equivalence.mjs',
  // ④（待办 (l) 收口）`test-portfolio-edge-surge.mjs` —— **原为"非 DB/网原因"豁免**：
  // 单实测发现它 import 的 `src/modules/present/components/portfolio/format.ts` 含 Vite 别名
  //    `@/modules/present/lib/direction`，纯 node 无法解析 ⇒ ERR_MODULE_NOT_FOUND exit 1（当时的处置
  //    = 如实豁免并上报，修法被判定越出该单边界）。
  // 把该别名 import 改为相对路径 `'../../lib/direction.ts'`（**只改路径写法
  //    逻辑与断言零改动**；`direction.ts` 是零 import 叶子模块 ⇒ 整条链在纯 node 下可解析）
  //    ⇒ 该测试首行 `// ci-exempt:` 已删、正式纳入 CI。
  //    纳入前实测：`node scripts/test-portfolio-edge-surge.mjs` ⇒ exit 0、84 项检查 0 失败 / ALL PASS。

  // ── 长期运行 / 独立复核 / 安全治理隔离回归（12）──────────────────
  // 前端：真实源码配内存网络、存储与 React hooks 夹具，零真实网络/数据库。
  'test-frontend-longrun-core.mjs',
  'test-frontend-review-blockers.mjs',
  // 服务端：各自独立的临时目录与 SQLite，不触生产库，结束清理。
  'test-server-longrun-analytics.mjs',
  'test-server-longrun-atomic-json.mjs',
  'test-server-longrun-cron.mjs',
  'test-server-longrun-lru.mjs',
  'test-server-longrun-persist.mjs',
  'test-server-longrun-state-cache.mjs',
  // 运维：临时目录与命令/mock 告警夹具，不 SSH、不重启、不触真实数据。
  'test-ops-longrun-ops-guards.mjs',
  // 安全：临时目录/库、随机 loopback 与 mock fetch，零外发；登记即生成 CI 执行步，不靠豁免。
  'test-security-longrun-phase2-core.mjs',
  'test-security-longrun-phase2-http.mjs',
  'test-security-longrun-governance.mjs',

  // ── 本轮收口补登（4）───────────────────────────────────────────────────────
  // 服务端：health cache 纯内存；sqlite timeout 只用独立临时目录/库与 wrapper。
  'test-server-longrun-health-cache.mjs',
  'test-server-longrun-sqlite-timeout.mjs',
  // records 快照：临时库、随机 loopback 与 mock fetch，绝不打开正式库。
  'test-security-records-snapshot.mjs',
  // 写面遥测：注入样本的纯函数回归，零网络、零 DB、零文件写。
  'test-write-telemetry.mjs',
]

// ── 完整性门的判据 ───────────────────────────────────────────────────────────
// 「需 DB / 需网」的识别标记。**这是被实测校准过的**，不要凭直觉改：
//
//   ❌ 不能用 `BLUE_LINE_DB_FILE` 当"需 DB"标记：test-quote-verification.mjs 与
//      test-forecast-index-close-guard.mjs 把 BLUE_LINE_DB_FILE 指向**临时文件**，
//      语义恰恰相反——那是"绝不碰生产库"的隔离手段，本身是纯函数测试。
//   ❌ 不能用 `http.get(` 单独当"需网"标记：test-v2-sse.mjs 打的是 127.0.0.1 回环
//      （自己起的本地服务），与外部网络无关。
//   ✅ 真正区分"要生产库"的是 `blueline.sqlite`（把生产库文件当数据源拷贝）与
//      node:sqlite / DatabaseSync（直接开库句柄）。
//
// 已知的保守方向：判据若把某个**新**纯测试误判成"需 DB"（例如只在注释里提了
// blueline.sqlite），它就不会被标成"应纳未纳" ⇒ 漏报，CI 仍绿。反过来（新纯测试
// 无标记却没接进清单）会红——这正是本门要的：**把"忘了加"变成 CI 红**。
const DB_MARKERS = [/node:sqlite/, /DatabaseSync/, /blueline\.sqlite/]
const NET_MARKERS = [/fetch\(/, /https?\.request/, /https?\.get\(/, /undici/, /puppeteer/, /EventSource\(/]
// 需要豁免的测试，必须**在文件内**显式写一行 `// ci-exempt: <理由>`——
// 豁免是显式、可复核、可被 grep 出来的，而不是"默认漏掉"。空理由视为无效豁免。
const EXEMPT_RE = /^[ \t]*\/\/[ \t]*ci-exempt:[ \t]*(\S.*)$/m

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`)
// npm 自身的环境告警（本仓 .npmrc 的 manage-package-manager-versions）混在子进程 stderr 里，
// 且因为是最后一段，取"最后一行"时会顶掉真正的结果行（如 `> eslint .`）——当噪声滤掉，
// 否则 CI 日志里"通过"的证据行会变成一句与闸门无关的 npm 告警，等于没有证据。
const NOISE_RE = /^npm (warn|notice) /i
const tailLine = (s) => {
  const lines = String(s ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !NOISE_RE.test(l.trim()))
  return lines.length ? lines[lines.length - 1] : ''
}

// ── 完整性门 ─────────────────────────────────────────────────────────────────
// 管**两个机检脚本家族**（scripts/test-*.mjs 与 scripts/check-*.mjs），把
// "新写了机检脚本但忘了接进 CI"从"没人发现"变成"CI 红"。
//
// **两个家族现在用同一资格判据：默认拒绝（`listed-or-exempt`）。**
// 历史上 `test-*` 曾用"标记判据"（`!db && !net` 才算应纳），那是本门最锋利的一处自欺——
// 标记是整文件文本扫描、不判可达性 ⇒ 含 `fetch(` 字样的文件永远不进"应纳"集合 ⇒
// 对它登记与否门都看不见。 定案后统一。
// ⇒ 两个家族的差别只剩"规模与豁免构成"，不再有"判据松紧"的差别；
//   **标记载荷（db/net）只用于分类说明与「清单内、但标记判为需 DB/网」那段诚实输出**。
const FAMILIES = [
  {
    name: 'test-*',
    re: /^test-.*\.mjs$/,
    mode: 'listed-or-exempt',
    // ★ 默认拒绝（**约定**；本行原为 `mode:'marker'`）。
    //
    // **为什么标记判据必须停用（反向负控实证，别改回去）**：标记定义 `DB_MARKERS` /
    // `NET_MARKERS` 是**整文件文本扫描、不判可达性** ⇒ 某些测试文件的三处
    // `fetch(` 全在 `if (LIVE_BASE)` 块内、**默认路径永不执行**，却仍得 `net = true` ⇒
    // **该文件从一开始就不在"应纳"集合里** ⇒ **对它而言"登记"不承载任何约束**：
    // 把它的登记注释掉（`ci-exempt` 已删）⇒ **门不红、CI 全绿**（实测）。
    // 这不是一个文件的孤例，是**一整类**（`NET_MARKERS` 见 `fetch(`/`puppeteer`/`EventSource(` 字样即命中）。
    // ⇒ 改默认拒绝后，"登记"对**任意**已登记文件都成了真断言（不登记就红，与标记载荷无关）。
    //
    // ⚠ **`DB_MARKERS` / `NET_MARKERS` 本身保留、不动**：它们仍用于 ① 家族分类说明
    // ② 「清单内、但标记判为需 DB/网（实测可跑，刻意纳入，非错误）」那段**诚实输出**
    // ——改成默认拒绝后，**标记载荷与资格判据正交**（前者只说明"文件里出现过这些字样"）。
    // 代价已量过：本家族 62 个文件逐个归类（登记 40 / 显式豁免 22），一次性付清、无新增漂移面。
    // （62/40/22 = ** 当次**测量；现行值 = 64 个文件：登记 43 / 显式豁免 21
    // 差异来自后续两单新增机检 + 待办 (l) 的 ④ 转登记，见文件头「计数变更」。）
    why: '默认拒绝（必须接进清单，或文件内显式 ci-exempt）—— E10 定案，取代原标记判据',
  },
  {
    name: 'check-*',
    re: /^check-.*\.mjs$/,
    mode: 'listed-or-exempt',
    // 默认拒绝：凡 check-* 必须在 CI 清单里，或文件内显式 `// ci-exempt: <理由>`。
    //
    // 同时命中两个标记——`DatabaseSync`（只用于 `$TMPDIR` 里的夹具临时库）+ `fetch(`
    // （被 `--live=<baseUrl>` 门控、默认不跑）——但它在无库无网下 **exit 0 / 46 条断言全过**。
    // 若让标记决定本家族的资格，把它从清单里删掉时门**不会**变红：那就是本门要治的
    // "忘了接"漏洞在 check-* 家族里的原样复现（`check-route-methods.mjs` 恰好在清单里，
    // 只能说明"这一个被记得"，没有任何机制保证下一个被记得）。
    // 该家族规模极小（当前 4 个：route-methods / caliber-registry / prerender-wiring /
    // cn-market-holidays）且语义上就是"给 CI 用的机检"，默认拒绝的代价 ≈ 0。
    // ⇒ **本家族判据本次未动**（单只把 test-* 提上来，没有把 check-* 降下去）。
    why: '默认拒绝（必须接进清单，或文件内显式 ci-exempt）',
  },
]

function assertCompleteness(included) {
  const dir = join(REPO, 'scripts')
  const OK = '  ✔'
  const BAD = '  ✖'
  const errors = []

  console.log('\n──── 完整性门：scripts/ 下的机检脚本是否都接进了 CI ────')
  console.log(`  CI 已纳入 ${included.size} 个脚本（check 家族 + test 家族）`)
  console.log('  家族与判据：' + FAMILIES.map((f) => `${f.name}=${f.why}`).join('；'))
  console.log('  标记定义 = DB ' + DB_MARKERS.map((r) => String(r.source)).join(' | ') +
    ' ／ 网 ' + NET_MARKERS.map((r) => String(r.source)).join(' | '))

  let scannedTotal = 0
  for (const fam of FAMILIES) {
    const all = readdirSync(dir).filter((f) => fam.re.test(f)).sort()
    scannedTotal += all.length
    const exempted = []
    const shouldBeListed = []
    const listedButMarkedBlocked = []
    let markerPure = 0

    for (const f of all) {
      const src = readFileSync(join(dir, f), 'utf8')
      const db = DB_MARKERS.some((re) => re.test(src))
      const net = NET_MARKERS.some((re) => re.test(src))
      const isListed = included.has(f)
      if (!db && !net) markerPure++

      // 无效豁免：写了 `// ci-exempt:` 却整行没理由，不得被当成豁免静默吞掉。
      if (/^[ \t]*\/\/[ \t]*ci-exempt:[ \t]*$/m.test(src)) {
        errors.push(`${f}：有 \`// ci-exempt:\` 但未写理由（豁免必须可复核）`)
      }

      const m = src.match(EXEMPT_RE)
      if (m) { exempted.push({ file: f, reason: m[1].trim(), listed: isListed }); continue }

      if (isListed) {
        if (db || net) listedButMarkedBlocked.push({ file: f, db, net })
        continue
      }
      // 未接进清单、且无显式豁免 ⇒ 是否判错，取决于本家族的判据
      if (fam.mode === 'listed-or-exempt') shouldBeListed.push({ file: f, db, net, mode: fam.mode })
      else if (!db && !net) shouldBeListed.push({ file: f, db, net, mode: fam.mode })
    }

    console.log(`  ── ${fam.name}：扫描 ${all.length} 个｜已纳入 ${all.length - all.filter((f) => !included.has(f)).length} 个｜` +
      `标记判"纯"${markerPure} 个｜豁免 ${exempted.length} 个`)
    if (listedButMarkedBlocked.length) {
      console.log(`${OK}   清单内、但标记判为"需 DB/网"（${listedButMarkedBlocked.length}，实测可跑，刻意纳入，非错误）：`)
      for (const e of listedButMarkedBlocked) {
        console.log(`        · ${e.file}（${[e.db && 'DB标记', e.net && '网标记'].filter(Boolean).join('+')}）`)
      }
    }
    for (const e of exempted) {
      console.log(`${OK}   显式豁免 · ${e.file} —— ${e.reason}${e.listed ? '（⚠ 已在清单里，豁免行多余）' : ''}`)
    }
    for (const e of shouldBeListed) {
      const mark = [e.db && 'DB标记', e.net && '网标记'].filter(Boolean).join('+') || '无标记'
      errors.push(
        fam.mode === 'listed-or-exempt'
          ? `${e.file}：${fam.name} 家族默认拒绝——未接进 CI 清单，且文件内无 \`// ci-exempt:\`（${mark}）`
          : `${e.file}：判据认为是纯函数测试（无 DB/无网），却不在 CI 清单里`,
      )
    }
  }

  if (errors.length) {
    console.log(`${BAD} 完整性门不通过 —— 「应纳未纳」${errors.length} 项（扫描 ${scannedTotal} 个脚本）：`)
    for (const e of errors) console.log(`      · ${e}`)
    console.log('    处理方式：① 接进 scripts/ci.mjs 的 MANDATED_CHECKS / MANDATED_TESTS；或')
    console.log('              ② 若确实不该纳入（如真需外网），在该脚本文件内显式加一行')
    console.log('                 `// ci-exempt: <理由>` —— 豁免必须显式、可复核、可 grep。')
    return errors
  }
  console.log(`${BAD.replace('✖', '✔')} 完整性门通过：扫描 ${scannedTotal} 个脚本，两个家族均无「应纳未纳」（0 项）`)
  return []
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
const checkSteps = [...new Set(MANDATED_CHECKS)].map((f) => ({
  label: `node scripts/${f}`,
  cmd: NODE,
  args: [`scripts/${f}`],
}))
const testSteps = [...new Set(MANDATED_TESTS)].map((f) => ({
  label: `node scripts/${f}`,
  cmd: NODE,
  args: [`scripts/${f}`],
}))
const STEPS = [...GATE_STEPS, ...checkSteps, ...testSteps]

// 自检：去重后的步数必须等于清单去重后的条目数（防止后来编辑清单时静默丢步）。
if (checkSteps.length !== new Set(MANDATED_CHECKS).size || testSteps.length !== new Set(MANDATED_TESTS).size) {
  console.error('[ci] 内部错误：脚本步数与去重清单不一致')
  process.exit(1)
}

console.log('════════ BlueLine CI（单一入口：scripts/ci.mjs）════════')
console.log(`  node ${process.version}   repo ${REPO}`)
console.log(`  步骤 ${STEPS.length} 个（门基础 ${GATE_STEPS.length} + check 脚本 ${checkSteps.length} + 测试 ${testSteps.length}），单步超时 ${fmtMs(STEP_TIMEOUT_MS)}`)
console.log(`  MANDATED_CHECKS ${MANDATED_CHECKS.length} 个，MANDATED_TESTS 原始条目 ${MANDATED_TESTS.length} 个，去重后 ${new Set(MANDATED_TESTS).size} 个` +
  (MANDATED_TESTS.length !== new Set(MANDATED_TESTS).size ? '（test-story-signature.mjs 重复列出，只跑一次）' : ''))

const failures = []
const t0All = Date.now()

for (let i = 0; i < STEPS.length; i++) {
  const step = STEPS[i]
  const n = `[${String(i + 1).padStart(2)}/${STEPS.length}]`
  process.stdout.write(`▶ ${n} ${step.label}\n`)
  const t0 = Date.now()
  const r = spawnSync(step.cmd, step.args, {
    cwd: REPO,
    encoding: 'utf8',
    timeout: STEP_TIMEOUT_MS,
    env: process.env,
  })
  const ms = Date.now() - t0
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const timedOut = r.error && r.error.code === 'ETIMEDOUT'
  const ok = !timedOut && r.status === 0

  if (ok) {
    console.log(`✔ ${n} PASS ${fmtMs(ms)}  ${step.label}${VERBOSE ? '' : `  ← ${tailLine(out).slice(0, 100)}`}`)
    if (VERBOSE && out.trim()) console.log(out.trimEnd().split('\n').map((l) => `      │ ${l}`).join('\n'))
  } else {
    console.log(`✖ ${n} FAIL ${fmtMs(ms)}  ${step.label}${timedOut ? `  （超时 ${fmtMs(STEP_TIMEOUT_MS)}）` : `  （exit ${r.status}）`}`)
    if (r.error && !timedOut) console.log(`      spawn error: ${r.error.message}`)
    const body = out.trimEnd()
    if (body) console.log(body.split('\n').map((l) => `      │ ${l}`).join('\n'))
    failures.push({ step: step.label, ms, why: timedOut ? `超时 ${fmtMs(STEP_TIMEOUT_MS)}` : `exit ${r.status}` })
  }
}

// 完整性门在步骤之后跑（无论步骤是否失败都要跑：它是"CI 自身有没有漏接闸门"的自检）。
// 两个家族都要传进去：check 与 test 清单的并集 = "已接进 CI 的机检脚本"全集。
const gateErrors = assertCompleteness(
  new Set([...checkSteps, ...testSteps].map((s) => s.args[0].replace(/^scripts\//, ''))),
)

const total = Date.now() - t0All
console.log('\n──────────────── 汇总 ────────────────')
console.log(`  步骤 通过 ${STEPS.length - failures.length} / ${STEPS.length}，失败 ${failures.length}`)
if (failures.length) {
  console.log('  失败步骤：')
  for (const f of failures) console.log(`    · ${f.step} （${f.why}）`)
}
console.log(`  完整性门：${gateErrors.length ? `不通过（${gateErrors.length} 项应纳未纳）` : '通过'}`)
console.log(`  总用时 ${fmtMs(total)}`)

const pass = failures.length === 0 && gateErrors.length === 0
console.log(pass ? '\nCI PASS ✅' : '\nCI FAIL ❌')
process.exit(pass ? 0 : 1)
