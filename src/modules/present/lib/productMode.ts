/**
 * 产品形态总闸（前端半边）——宏观新闻形态 / 完整终端形态。
 *
 * 依据：`` v0.4 /（单开关
 * `BLUE_LINE_PRODUCT_MODE=macro`（默认）/ `full`）与
 * `` 「模式」。
 *
 * 语义：
 * · 默认（未设置 / 任何非 'full' 值）= **macro**：路由软下线、顶栏收成四项、
 * 页面撤下行情/价格/个股面（组件代码保留，只从页面移除）；
 * · `VITE_PRODUCT_MODE=full` = **回滚开关**：恢复完整终端形态（终端/市场/自选/
 * 虚拟盘/个股、行情板）。回滚只需设置该环境变量并重新构建，
 * **不需要改回任何页面代码**。
 *
 * 与后端开关的关系：后端读 `BLUE_LINE_PRODUCT_MODE`（`server/**`，本次不改）；
 * 前端只能用 `VITE_` 前缀的变量（Vite 只暴露前缀变量给客户端）。两者语义同源、
 * 值域同构，部署时成对设置：宏观点 = 都设 macro（或都不设），回滚 = 都设 full。
 *
 * 边界：本文件是**前端唯一判定点**，页面/组件只 import `MACRO_MODE`，
 * 不得在各处散写 `import.meta.env.*` 判断（「叶子模块统一读，禁止散落判断」）。 */
export const MACRO_MODE = (import.meta.env.VITE_PRODUCT_MODE ?? 'macro').trim().toLowerCase() !== 'full'
