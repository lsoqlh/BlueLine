// server/state-etag.mjs — /api/state 响应 ETag 的纯函数**真源**（自 index.mjs 抽出）。
//
// ★ 为什么单独成叶子模块（不是随手整理）：本函数此前住在 `server/index.mjs`，而**那个文件
//   顶层会起服务器**（`http.createServer` + `startServerCron` 等）⇒ 任何想"测真身"的机检脚本
//   import 它就等于起一个实例、占端口、跑 cron。于是 `scripts/test-state-cache-freshness.mjs`
// 的只能**在测试文件里手抄一份同名公式**——那条断言测的是副本、**永远抓不到真身被改**

//   抽到叶子模块后，`server/index.mjs` 与测试脚本 **import 同一个函数** ⇒「变体标识不得移动」
//   这条不变式从此有机检在守（对照：`stateContentHash` 住在叶子模块 `db/access.mjs`，所以
//   它那条不变式一直测的是真身——同款做法见 `state-store.mjs` / `market-cache.mjs`）。
//
// ⚠ 本模块必须**零副作用**：零 import、无顶层 I/O、不读环境变量、不起服务；**不得** import
//   `index.mjs`（会起实例）/ `state-store.mjs` / `limits.mjs`（后者在模块加载期求值旋钮，
//   会打破测试里"先设 process.env 再 import"的时序前提）。改本文件前先读这两段。
//
// ── 以下函数与其注释自 `server/index.mjs` **原样搬移**：函数体逐字节不变，仅加 `export`。
//    ETag 口径是对外协议表面（响应头）——要改先按规则 13 想清楚仓外消费者。

// variant：/api/state 双下发窗口的**变体标识**，只在不等于缺省形态时
// 才进种子；`?detail=omit` 的响应另有 ETag，防「先取 full 的 ETag、再拿它 If-None-Match
// 请求 omit」被 304 错答（不变量：不同响应体绝不允许共享 ETag）。
//
// ── 种子改为**内容哈希**────────────────────────
// 种子 = [variant?, contentHash]，其中 contentHash = `stateContentHash(组装结果)`
// （存在缓存条目里，**每次重建只算一次**，不是每请求）。
// ⇒ **不变式：同 ETag ⇒ 同内容**（种子是内容的纯函数，且内容变化必然改哈希）。
//   「旧 ETag 匹配新内容」从构造上不可能——此前种子 = savedAt:stories 数:sources 数:
//   lastRunAt 只是内容的**部分投影**，不 bump savedAt 的直写路径（商品生成/裁决等）改了
// 内容而 ETag 逐字节相同 → 前端 60s 轮询全 304、拿不到更新（六链trace的成因）。
// · `stateCacheVersion` 随之**退出种子**（内容哈希已完全覆盖其用途）：该导出保留在
//   access.mjs（不破坏外部引用），index.mjs 不再 import 它。
// · ⚠ **ETag 格式已变**（种子从「savedAt+计数」换成内容哈希）⇒ 已缓存旧 ETag 的客户端
// **各多一次 200**（此后照常 304）。一次性成本，裁决已接受——**不要再写「缺省
//   ETag 逐字节不变 / 零变化」**：自本次起该陈述不成立。
export function stateEtag(contentHash, variant = '') {
  const etagSeed = [
    // ⚠ 变体标识必须放**种子最前**：ETag 取 base64url 前 40 字符（≈种子前 30 字节），
    // 放末尾会被截掉 → omit 与 full 拿到同一个 ETag，304 会把 omit 请求错答成 full
    // 响应（实测踩到）。** 只换了后面的内容，本项位置不得移动**。
    ...(variant ? [variant] : []),
    contentHash,
  ].join(':')
  return `W/"state-${Buffer.from(etagSeed).toString('base64url').slice(0, 40)}"`
}
