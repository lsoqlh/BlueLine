import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  // `.dsh-artifacts/` = 体检/审计期的临时脚本与截图（非产品代码，且脚本内的
  // `page.evaluate(() => …)` 回调体跑在浏览器里、`document`/`location` 等全局
  // 在 Node 作用域下必然 no-undef）。不纳入 lint 面，与 `.review-tmp/` 同待遇。
  globalIgnores(['dist', '.dsh-artifacts/', '.review-tmp/', '.archive-internal/', '.qa-evidence/', '.verify/', '.history-rewrite/', '.publish/']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      // ── (g)：让 `_` 前缀「故意不用」约定在本仓**生效** ────────────────────────────
      // eslint.config.js` → **0 命中** ⇒ `no-unused-vars` 对 `.ts`/`.tsx` 是**开着**的
      // （否则不会报），但 `_` 前缀**不被豁免**。
      //
      // 它的**实际代价**（不是洁癖，是已发生的）：src/modules/present/lib/storyDetail.ts 要「剥掉注入的 3 键、
      // 只留其余字段」，最自然的写法
      //   const { storyId: _sid, storyTitle: _st, kind: _k, ...rowOnly } = row
      // 被判 3 条 error（`'_sid' is assigned a value but never used` ×3），作者**被迫**改写成
      // 等价但更长、更绕、更容易写错的命令式循环（逐键 `if (k === …) continue`）。
      // **两种写法都对 ⇒ 这是【配置缺口在向所有作者征收可读性税】，不是作者品味问题。**
      // `_` 前缀是 TS 生态里「我故意不用」的标准表达，typescript-eslint 官方文档就建议配这三个模式。
      //
      // ★ 为什么这个改动是**零风险**的（三条论证，逐条可核）：
      //   ① 这三个模式**只会让规则更宽松**——把原本报错的 `_x` 放行，**不新增任何检查**
      //      ⇒ **不可能让任何现在绿的变红**（且它们只作用于以 `_` 开头的标识符）。
      //   ② 当前 `.ts`/`.tsx` 在**已开启该规则**的前提下**违规为 0**（否则 `npm run lint` 早就红了）
      //      ⇒ **不存在「顺手打开一个新洞」的问题：没有存量违规被新放行。**
      //      `E10b` 是给 `.mjs` 块**新开** `no-unused-vars`——那会当场带出 **75~111 处存量违规**，
      //      是另一个需单独裁决的存量清理（棘轮）；
      //      **本条是给【已经开着】的规则【补忽略模式】，方向是放宽，不是开闸。**
      //
      // 只加这三个模式：不动 `.mjs` 块（那块只开 `no-undef` 有自己的历史与理由，见下），
      // 不开关任何其它规则、不顺手修无关问题。
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          varsIgnorePattern: '^_',
          argsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      // The project uses shadcn-style component modules and a few deliberate
      // render-time clocks. Keep lint focused on defects until those patterns
      // are refactored into stricter React Compiler style.
      'react-refresh/only-export-components': 'off',
      'react-hooks/purity': 'off',
      'react-hooks/set-state-in-effect': 'off',
    },
  },
  {
    // 后端/脚本侧（server/ 62 个 .mjs ≈ 39k 行 + scripts/ 170 个 .mjs）此前**零规则覆盖**：
    // 上面那个块只匹配 `**/*.{ts,tsx}`，所以 `npm run lint` 对 .mjs 是空转的
    // （实测：含 `var`/`==`/空块 的 .mjs → exit 0 零错误；同内容移到 .ts 立刻 2 错）。
    // 空转的闸门会放跑真 bug，例如 server/pipeline.mjs 的 E7 事故：`finally` 里引用了
    // 声明在兄弟作用域 `else {}` 块内的 `doneInBatch` ⇒ ReferenceError，且抛点排在
    // `drainPendingManualCron()` 之前（排队的手动 cron 不被排空）——正是 `no-undef`
    // 能当场抓出的那一类「引用了当前作用域链上根本不存在的绑定」。
    //
    // 为什么**现在只开这一条**：开 `js.configs.recommended` 全套 ⇒ 全仓 164~166 处违规
    // （no-unused-vars 112 / no-useless-escape 29 / no-undef 11 / …），是另一项需要单独
    // 裁决的存量清理（登记为 E8 待裁项）；而只开 `no-undef` ⇒ 只剩 **10 处**，且全部集中
    // 在同一文件同一函数（scripts/verify-terminal-e2e.mjs 的 NAV_LOG_FN，跑在浏览器上下文
    // 的 window/location/history），属纯假阳性，一行 `/* global */` 即可消除。
    // 以最小成本把闸门从"空转"变成"真"，其余规则的引入留给后续裁决。
    files: ['**/*.mjs'],
    languageOptions: {
      // 不用上面 .tsx 块的 2020：这批 .mjs 是 Node 26 ESM，2020 会直接在顶层 await 上
      // 报解析错误（实测多文件 Parsing error）——那就是人为制造的假红。
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
    rules: {
      'no-undef': 'error',
    },
  },
  {
    // 这些 Node 脚本会把明确划定的回调交给 Puppeteer 在浏览器里执行。
    // 只对已核实的文件补充浏览器全局，保留 no-undef；不放宽其他脚本的检查面。
    files: [
      'scripts/check-page-api.mjs',
      'scripts/test-web-review.mjs',
    ],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    // ── E9：仓库根下 3 个 .js 配置文件此前**匹配不到任何 rules 块** ──────────────
    // 上面两块分别是 `**/*.{ts,tsx}` 与 `**/*.mjs`，都盖不到 .js ⇒ 这 3 个文件只被
    // **解析**、零规则（改动前实测 `--print-config`：3 个文件均「生效规则条数 = 0、
    // 不含 no-undef」，而它们**本来就在被检集合里**、只是没有任何规则挂在上面）。
    //
    // **为什么必须按文件区分 sourceType**：这 3 个文件是 CJS / ESM 混装 ——
    //   `tailwind.config.js` = `module.exports = …`（CJS）
    //   `postcss.config.js` / `eslint.config.js` = `export default …`（ESM）
    // 若图省事照抄 CJS 那块的形态套到另两个上，实测直接解析报错：
    //   `Parsing error: 'import' and 'export' may appear only with 'sourceType: module'`
    //   （两个文件各 1 错、exit 1）
    // —— 那就是**人为制造的假红**，与上面 .mjs 块里避开 `ecmaVersion: 2020` 防的是同一类事。
    // 所以这里必须拆成两块、各自设对 sourceType。
    files: ['tailwind.config.js'],
    // **该族已实测零违规**（按文件区分 sourceType 后跑全套 `js.configs.recommended`：
    // exit 0、零违规）⇒ 可以直接上**全套 recommended**，不必像 .mjs 块那样退而只开
    // `no-undef`。那个折中是 164~166 处存量违规逼出来的，这里没有存量，
    // 就没有理由用更弱的规则集。
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
  {
    // 同族，但这两个是 ESM（`export default …`）⇒ `sourceType: 'module'`。
    // 正向副作用：`eslint.config.js` 自己也在这一族里 ⇒ **配置文件开始 lint 自己**，
    // 「规则块写错了却没人检查规则块」的自举盲区一并消失。
    files: ['postcss.config.js', 'eslint.config.js'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
  },
])
