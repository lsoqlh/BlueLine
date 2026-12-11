// BlueLine — 备份保护策略（**单一真源**）｜叶子模块：零依赖、零副作用
// ═══════════════════════════════════════════════════════════════════════════
// 本模块**只**导出常量与纯函数：不 import 任何会起服务/开库/发请求的东西，
// 因此可以被「只读轮换工具」与「生产每日维护」两条路径同时 import 而不拉起依赖图。
//
// ── 治什么问题：同一语义两套实现 ───────────
// 白名单原先只写在 `scripts/rotate-backups.mjs` 里，**只有它自己认**；而生产**每天**在
// 轮换的是另一条路径：
//     `deploy/blueline-maintenance.timer`（每日 03:30 Asia/Shanghai，`upload.sh:90-93`
//     部署时自动 install + enable）
//   → `scripts/run-maintenance.mjs`
//   → `runDailyMaintenance()` → `onlineBackupTo(target, { keep: BACKUP_KEEP })`
//   → `server/maintenance.mjs` 的 `rotateBackups(dir, 14)`
// 该路径**不认白名单**：按 mtime 把超出 14 份的最旧备份直接删掉——**包括关键回滚点**。
// 本机干跑实证：`blueline-pre-multimarket-.sqlite` 正落在它的删除集内。
// ⇒ 修法 = 把白名单提到这里做**单一真源**，两条删除路径都 import 它。
//
// ── ⚠ 安全论证（本模块被接进**生产备份删除路径**的理由）─────────────────────
// 白名单的唯一作用是**把条目从「删除集」里拿走**：它不产生任何新的删除对象。
// 因此对「删什么」这件事，该改动是**单调更安全**的——
//     改动后删除集 ⊆ 改动前删除集
// （池内存在命中项时是**严格**子集）。把白名单接进 `rotateBackups()` 不可能删掉任何
// 「原先不删」的东西；它只能少删。这是本次允许触碰生产备份删除路径的全部依据。
//
// ── 数值语义不变（本条是硬约束，改前先看）──────────────────────────────────
// 白名单条目**不占**「最近 N 份」额度——与 `scripts/rotate-backups.mjs` 现行口径一致。
// 即 `BACKUP_KEEP = 14` 的含义仍是「**非白名单**条目按 mtime 保留最近 14 份」，
// 白名单是「永不在删除集内」，不是「额外多留 14 份以外的份数」。两条路径同口径。
// ═══════════════════════════════════════════════════════════════════════════

// ── 白名单：命中即**永不删除**（不占「最近 N 份」额度）───────────────────────
// 做成**显式常量数组 + 每词一句理由**，而不是散在一条大正则里：
//   ① 正则里加词/改词看不出语义，也无法逐词写理由；
//   ② 输出里要能报「这条命中了哪个关键词」（正则只能报"匹配成功"，说不清为什么）。
// 这些词对应的**不是"任意快照"**，而是「有文档记载的关键时点回滚点」——
// 恰恰是"60 个条目里混着各种 pre-xxx、真回滚时挑错"里**挑对了的那些**。
//
// ⚠ 本数组是**唯一一份**（原 `scripts/rotate-backups.mjs` 的副本已删）；**词不许改**，
// 理由注释随词一起迁自该文件（迁移，逐字保留）。加词/改词只会让删除集更小。
const PROTECTED_KEYWORDS = [
  // 规范化表 cutover（`server/db/cutover.mjs`：备份 → 迁移 → RENAME 旧表为 *_legacy）
  // 之前的快照——回滚旧 blob 表结构的唯一入口，cutover 之后工作区不再有等价副本。
  'pre-cutover',
  // 记账口径版本（generation_version）出问题时的对照基线，用来判断"哪一版口径连坐了账本"。
  'pre-regrade',
  // 预测基期价口径修正（baselinePrice/baselineDate 统一取"已完成收盘"）前的快照——
  // 用于对照改口径前后的账本差异（本次改动顺手把基线重锚，回滚要能看到锚前状态）。
  'pre-baselinefix',
  // 多市场（A股 / 港股 / 美股）行情口径上线前的快照——
  // 多市场是 story / ticker 归一化的分水岭，回滚价格口径必须回到这个点。
  'pre-multimarket',
  // 重述（restatement）事件口径 / 前缀回填前的快照——
  // 重述会改写既有事件文本与事件↔实体关联，回滚需要事件改写前的整库。
  'pre-restatement',
  // 泄漏（leak）事件口径修复前的快照。
  'pre-leak',
]

// 命中的是哪个关键词（用于输出/日志可读性）；未命中（或非字符串）返回 null。
// 纯函数、不碰磁盘：调用方负责决定"命中"意味着什么（当前两条路径都意味着"不进删除集"）。
function protectedReasonOf(name) {
  if (typeof name !== 'string') return null
  return PROTECTED_KEYWORDS.find((kw) => name.includes(kw)) ?? null
}

// 便捷判定：该文件名是否受白名单保护。
function isProtectedBackupName(name) {
  return protectedReasonOf(name) !== null
}

export { PROTECTED_KEYWORDS, protectedReasonOf, isProtectedBackupName }
