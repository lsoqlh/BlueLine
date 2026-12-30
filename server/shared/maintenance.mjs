// BlueLine — 数据库维护原语（备份 / WAL 守卫 / 每日体检），SRE 从 pipeline.mjs 拆出。
//
// 拆出动因：runDailyMaintenance 与 guardWalHealth 原先的
// 唯一调用点都在 runServerCron 内——线上永久关闭 SERVER_CRON_ENABLED 后，备份与 WAL
// 守卫一起停摆（零定时备份 / 零 split-brain 守卫）。维护是可用性底线，必须与产品开关解绑：
//   · 调用者唯一 = scripts/run-maintenance.mjs（deploy/blueline-maintenance.timer 拉起）；
//   · pipeline.mjs 内的两处 cron 调用已移除（双调用者会造成双份 .backup 竞争 + 轮换互相
//     删除对方刚写的快照），pipeline.mjs 只转发导出 onlineBackupTo 供 index.mjs 复用；
//   · 依赖方向单向：pipeline → maintenance，maintenance → 叶子模块（state-store/
//     ticker-entities/stock-topics/alerting），无环。
//
// 本模块刻意只依赖叶子模块：维护进程（systemd oneshot）不需要 LLM/检索/行情的依赖图。
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, unlinkSync, renameSync, mkdirSync, statSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { nodeDb, usingNormalized, DB_FILE, SQLITE_BIN } from './state-store.mjs'
import { buildDynamicEntityTerms, linkVerdict } from '../modules/process/ticker-entities.mjs'
import { STOCK_TOPICS } from '../modules/process/stock-topics.mjs'
import { notifyOpsError } from './alerting.mjs'
// 备份保护白名单的**单一真源**：叶子模块，零依赖零副作用。
// 动因 = 消除「同一语义两套实现」：白名单原先只写在 `scripts/rotate-backups.mjs` 里，
// 而**生产每天**在删备份的是本模块的 `rotateBackups()`——它不认白名单，会按 mtime 把
// 超出 14 份的最旧备份直接删掉，**包括关键回滚点**（本机干跑实证
// `blueline-pre-multimarket-.sqlite` 落在其删除集内）。
// 安全依据见 `server/backup-policy.mjs` 头部「安全论证」：白名单只把条目**从删除集里拿走**，
// 不产生任何新的删除对象 ⇒ 删除集单调变小，改动在"删什么"上只可能更保守。
import { isProtectedBackupName, protectedReasonOf } from './backup-policy.mjs'

// 备份统一保留份数（backups/ 全池：日备 + pre-deploy + pre-push + 手工快照共用）。
// 14 ≈ 两周日备；部署频繁时自然挤掉更早的日备（部署点本身也是回滚点）。
// 刻意不做成环境变量旋钮：站内旋钮集中在 limits.mjs，而本模块只依赖叶子模块；
// 如需线上可调，请迁 limits.mjs 的 backup 段（与本常量同源改名）。
export const BACKUP_KEEP = 14

// ── sidecar（-wal/-shm 伴生文件）清理原语─────────────
// 动因：备份产物在 sqlite3 CLI 打开期间会带出同名 -wal/-shm（本机实测：.backup 之后的
// quick_check 一开就留下 *.sqlite.tmp-wal/-shm）。主文件被轮换删除或 rename 迁走后，
// sidecar 就留在 backups/ 变成无主残留——存量实证：blueline-20260904-011722 /
// blueline-20260905-134752 两组孤儿。三个原语：删除伴生文件（unlinkSidecars）、
// 只读探测（findOrphanSidecars）、清扫（sweepOrphanSidecars，失败只记日志不抛出）。
function unlinkSidecars(path, ctx) {
  for (const suffix of ['-wal', '-shm']) {
    const p = `${path}${suffix}`
    if (!existsSync(p)) continue
    try { unlinkSync(p); console.log(`[backup] ${ctx}: removed ${basename(p)}`) } catch (err) { console.log(`[backup] ${ctx}: sidecar unlink failed ${p}: ${err.message}`) }
  }
}

/** 无主 sidecar 探测（只读、不删）：*.sqlite-wal / *.sqlite-shm 且对应主文件不存在。 */
function findOrphanSidecars(dir) {
  try {
    return readdirSync(dir).filter((f) =>
      (f.endsWith('.sqlite-wal') || f.endsWith('.sqlite-shm')) &&
      !existsSync(join(dir, f.slice(0, -4)))) // '-wal'/'-shm' 均 4 字符
  } catch (err) {
    console.log(`[backup] orphan sidecar scan skipped: ${err.message}`)
    return []
  }
}

/** 清扫无主 sidecar（主文件已不在）。返回清除数；单份失败只记日志。 */
function sweepOrphanSidecars(dir) {
  let removed = 0
  for (const f of findOrphanSidecars(dir)) {
    try { unlinkSync(join(dir, f)); removed++; console.log(`[backup] orphan sidecar removed: ${f}`) } catch (err) { console.log(`[backup] orphan sidecar unlink failed ${f}: ${err.message}`) }
  }
  return removed
}

// ── 在线备份（SQLite 官方 .backup API）──────────────────────────────────────
// 生产库根因修复。旧实现 `wal_checkpoint(TRUNCATE)` + `copyFileSync(DB_FILE)`
// 是"主库文件的裸拷贝"：一旦路径上的 -wal/-shm 被外部 unlink（split-brain，实证可复现），
// 裸拷贝读不到本进程已删 WAL 里的帧 → 备份出来的是缺页库；且 checkpoint 与并发写交错
// 放大了页撕裂面。`.backup` 走 SQLite 在线备份 API（与 deploy/upload.sh、push_local_data.sh
// 同款）：一致性快照由 SQLite 自身保证，不打断主连接、不依赖 -wal 在路径上、不 checkpoint。
// 备份后立即 quick_check 验证；验证失败丢弃并告警——宁可少一份备份，绝不轮换出坏备份
// 覆盖好备份（昨晚的 21:29 备份正是这样才救回了库）。
// 阻塞提示：execFileSync 同步运行（备份+校验 143MB 库约 1-3s），仅每日维护进程执行一次，
// 可接受（与 analytics 写路径的 sqliteExec 同款折衷）。
function onlineBackupTo(target, { keep = 0, verify = true } = {}) {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.sqlite.tmp') || f.endsWith('.sqlite.tmp-wal') || f.endsWith('.sqlite.tmp-shm')) { try { unlinkSync(join(dir, f)) } catch {} }
  }
  const tmp = `${target}.tmp`
  // 无主 sidecar 清扫：维护 timer / 部署 / 手工备份都走本函数，
  // 等价「备份进程启动时顺手清一次」——存量孤儿随下次备份自动消失。
  sweepOrphanSidecars(dir)
  try { unlinkSync(tmp) } catch {}
  execFileSync(SQLITE_BIN, [DB_FILE, `.backup ${tmp}`], { stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 })
  if (verify) {
    // 不用 -readonly：macOS 的 sqlite3 CLI 对 WAL 库 readonly 打开会报 CANTOPEN(14)，
    // 而 quick_check 本身只读不写，普通打开即可（同款用法见 push_local_data.sh 校验步）。
    const check = execFileSync(SQLITE_BIN, [tmp, 'PRAGMA quick_check;'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
    if (!check.startsWith('ok')) {
      try { unlinkSync(tmp) } catch {}
      throw new Error(`backup quick_check failed: ${check.slice(0, 160)}`)
    }
  }
  renameSync(tmp, target)
  // tmp 的 -wal/-shm 不随 rename 迁移：rename 成功后清掉，否则
  // *.sqlite.tmp-wal/-shm 孤儿会一直留在 backups/ 直到下一次备份的 top-of-fn 清理。
  unlinkSidecars(tmp, 'tmp-sidecar')
  if (keep > 0) rotateBackups(dir, keep)
  return target
}
// ── 备份轮换（SRE修复）───────────────────────────────────────────
// 旧规则只轮换 `blueline-*`（每日维护产物）：pre-deploy-*/pre-push-*/手工快照**永不轮换**
// ——upload.sh 每次部署留一份 pre-deploy（~140MB），几个月就是几十 GB 堆在 backups/。
// 新规则：backups/ 下全部快照（*.sqlite，任意前缀）统一按 mtime 从新到旧保留最近 keep 份，
// 日备与部署快照共用一个池子（部署点本身也是回滚点，挤掉更早的日备是预期）。
// 语义要点：
// · 只删 `*.sqlite` 及其同名 `-wal`/`-shm` 伴生文件，不碰其它文件
//     （台账 JSON / tmp 等）；
//   · 调用点只在备份**验证通过并 rename 落位之后**——坏备份绝不轮换掉好备份；
//   · 刚写入的这份 mtime 最新，永远落在保留集内；
//   · 单份删除失败只记日志不抛出（陈旧/只读文件不该让一次已成功的备份被判失败）；
//   · **白名单条目（`server/backup-policy.mjs` 的 PROTECTED_KEYWORDS）永不进删除集**，
// 且**不占** keep 额度——与 `scripts/rotate-backups.mjs` 同口径。
//     ⚠ 单调安全性：白名单只把条目**从删除集里拿走**，不新增任何删除对象 ⇒
//     改动后删除集 ⊆ 改动前删除集（池内有命中项时为**严格**子集）。
//     `BACKUP_KEEP = 14` 的**数值语义不变**：仍是「**非白名单**条目按 mtime 保留最近 14 份」。
//     它的伴生文件也一并安全：`unlinkSidecars` 只在主文件确实被删时才调用，
//     白名单条目被摘出后其 `-wal`/`-shm` 自然也不在删除路径上。
function rotateBackups(dir, keep) {
  let entries
  try {
    entries = readdirSync(dir)
      .filter((f) => f.endsWith('.sqlite'))
      .map((f) => {
        const path = join(dir, f)
        try { return { path, mtime: statSync(path).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
  } catch (err) {
    console.log(`[backup] rotate skipped: readdir failed: ${err.message}`)
    return
  }
  // 先摘白名单：这是**唯一**的语义变更点，且只做减法（见上方单调安全性）。
  const rotatable = entries.filter((e) => !isProtectedBackupName(basename(e.path)))
  if (rotatable.length <= keep) return
  rotatable.sort((a, b) => b.mtime - a.mtime) // 新 → 旧
  for (const e of rotatable.slice(keep)) {
    try {
      unlinkSync(e.path)
      console.log(`[backup] rotate: removed ${basename(e.path)}`)
      // 主文件被轮换时同步清掉同名 -wal/-shm，不留无主残留
      unlinkSidecars(e.path, 'rotate')
    } catch (err) { console.log(`[backup] rotate: unlink failed ${e.path}: ${err.message}`) }
  }
  // 被白名单挡下的明细（只记日志，供运维复核"为什么这份没被轮换掉"）。
  const guarded = entries.filter((e) => isProtectedBackupName(basename(e.path)))
  for (const e of guarded) {
    console.log(`[backup] rotate: kept (protected「${protectedReasonOf(basename(e.path))}」) ${basename(e.path)}`)
  }
}

// ── WAL/shm 路径守卫（split-brain 检测 + 自愈）───────────────────────────────
// 根因修复之二：当晚损坏的直接机制是 -wal/-shm 在活连接下被从路径 unlink
// 后续新连接在路径上建起第二套 WAL 宇宙，两套宇宙往同一个主库文件折回页 → 页槽互踩
// → 树指针越界（本地复现：server 连接 5588 轮后报 database disk image is malformed，
// 与线上 22:18:50 首条 malformed 同款）。本守卫检查路径上 -wal/-shm 是否存在；缺失即
// split-brain 前兆：
//   1) 用本连接的 TRUNCATE checkpoint 把已删 WAL 的帧折回主库文件（自愈：下一条新连接
//      会在路径上重建 wal/shm，数据不丢）；
//   2) 告警（30 分钟节流）；
//   3) 低频深检（30 分钟一次）：从全新连接的视角 quick_check 主库——若仍不一致说明
// 主库文件本身也被替换，折回无效，按恢复流程升级告警。
// 调用者（此后）：唯一 = scripts/run-maintenance.mjs（systemd timer 每日拉起）。
// ⚠ 短命进程语义差异：维护进程不是长连接持有者——① 步骤 1 的"折回"只对本进程新开的
// 连接有意义，被 unlink 的 WAL 帧（帧随文件消失）无法从短命进程抢救，真自愈仍需
// web/worker 进程内的活连接；② wal/shm 缺失在「服务已停」时是正常态（SQLite 干净关闭
// 会删除它们），此时本守卫的告警是误报——人工排查时先看 blueline.service 是否在跑。
// 保留原因：路径被 unlink 的检测（本函数的核心价值）在短命进程里依然有效。
let walGuardState = { lastAlertAt: 0, lastDeepCheckAt: 0 }
function guardWalHealth() {
  if (!usingNormalized()) return
  const walAt = existsSync(`${DB_FILE}-wal`)
  const shmAt = existsSync(`${DB_FILE}-shm`)
  if (walAt && shmAt) return
  const now = Date.now()
  console.log(`[wal-guard] -wal/-shm missing at path while connection open (wal=${walAt}, shm=${shmAt}) — healing via checkpoint`)
  try {
    nodeDb().exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch (err) {
    console.log(`[wal-guard] heal checkpoint failed: ${err.message}`)
  }
  if (now - walGuardState.lastAlertAt > 30 * 60_000) {
    walGuardState.lastAlertAt = now
    void notifyOpsError('WAL/shm 文件从路径消失（split-brain）——已尝试 checkpoint 折回，请排查谁动了 db 文件', new Error(`wal exists=${walAt}, shm exists=${shmAt}`))
  }
  if (now - walGuardState.lastDeepCheckAt > 30 * 60_000) {
    walGuardState.lastDeepCheckAt = now
    try {
      const qc = execFileSync(SQLITE_BIN, [DB_FILE, 'PRAGMA quick_check;'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }).trim()
      if (!qc.startsWith('ok')) {
        void notifyOpsError('主库文件对全新连接已损坏（split-brain 已发生）——按 P0 恢复流程处理（恢复点：server/backups/ 最近一次验证通过的备份）', new Error(qc.slice(0, 200)))
      }
    } catch (err) {
      void notifyOpsError('主库 quick_check 深检失败', err)
    }
  }
}

// ── 每日维护（systemd timer 每日一次，此后脱离 cron）────────────────
// 1) doctor-lite：链接证据违例/sweep 噪声超阈 → 走既有告警通道（完整体检是 scripts/db-doctor.mjs，
//    部署时必跑；这里是部署间隔期的回归哨兵）。
// 2) 备份：SQLite 在线备份 API（.backup，见 onlineBackupTo）+ quick_check 验证，
//    轮换保留 BACKUP_KEEP 份（全池统一，见 rotateBackups）。
// 注意：WAL 守卫不在此函数内（曾在此调用）——调用方 scripts/run-maintenance.mjs 显式
// 先调 guardWalHealth() 再调本函数，保证备份失败时守卫已经跑过。
function runDailyMaintenance(state) {
  const report = { doctor: null, backup: null }
  try {
    if (usingNormalized()) {
      const db = nodeDb()
      const entityRows = db.prepare(`SELECT ref, ticker, name, name_zh, aliases FROM entities`).all()
      const dict = buildDynamicEntityTerms(entityRows, STOCK_TOPICS)
      const links = db.prepare(`SELECT ee.entity_ref AS ref, ee.event_id AS eventId, se.story_id AS storyId, se.is_primary AS isPrimary
        FROM event_entities ee LEFT JOIN story_events se ON se.event_id = ee.event_id`).all()
      const evById = new Map(db.prepare(`SELECT id, title, summary FROM events`).all().map((e) => [e.id, e]))
      const ownerOf = new Map()
      for (const l of links) {
        const cur = ownerOf.get(l.eventId)
        if (!cur || l.isPrimary) ownerOf.set(l.eventId, l.storyId)
      }
      let violations = 0, sweepNoise = 0
      for (const l of links) {
        const ev = evById.get(l.eventId)
        if (!ev) continue
        // 与 scripts/db-doctor.mjs 同口径：商品实体证据只认标题，必须传 { title }，
        // 否则所有商品链接一律被计为 reject（误报「1634违例」的根因）。
        const v = linkVerdict(dict, l.ref, `${ev.title ?? ''} ${ev.summary ?? ''}`, { title: ev.title })
        if (v !== 'reject') continue
        if (ownerOf.get(l.eventId)) violations++
        else sweepNoise++
      }
      // 数据质量闭环：根因路由表——每个指标超阈值时，告警里带上"指定修复动作"，而非笼统提示。
      // 路由规则（数据ML岗设计）：
      //   violations>0（有属主专题的 reject 链接）= 写路径 bug，应立即排查 linkVerdict 口径
      //   unverified 占比 >10% = 实体字典覆盖不足，跑 scripts/backfill-entity-names.mjs 扩字典
      //   sweepNoise>50（无属主 reject）= 个股 sweep 打捞噪声，跑 scripts/rebuild-derived-state.mjs 收敛
      const totalLinks = links.length
      const unverifiedCount = db.prepare(`SELECT COUNT(*) AS c FROM event_entities WHERE origin='llm-unverified'`).get().c
      const unverifiedPct = totalLinks ? (unverifiedCount / totalLinks) * 100 : 0
      report.doctor = { violations, sweepNoise, unverifiedCount, unverifiedPct }
      const actions = []
      if (violations > 0) actions.push(`链接违例 ${violations} 条 → 写路径 linkVerdict 口径 bug，立即排查（rebuild 收敛前先定位根因）`)
      if (unverifiedPct > 10) actions.push(`llm-unverified 占比 ${unverifiedPct.toFixed(1)}%（>10%）→ 实体字典覆盖不足，跑 scripts/backfill-entity-names.mjs`)
      if (sweepNoise > 50) actions.push(`sweep 噪声 ${sweepNoise} 条（>50）→ 个股打捞噪声，跑 scripts/rebuild-derived-state.mjs`)
      if (actions.length) {
        void notifyOpsError('db-doctor 日报异常（E6 根因路由）', new Error(actions.join('；')), { violations, sweepNoise, unverifiedPct: Number(unverifiedPct.toFixed(1)) })
      }
    }
  } catch (err) {
    console.log(`[maintenance] doctor-lite failed: ${err.message}`)
  }
  try {
    const dir = join(dirname(DB_FILE), 'backups')
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
    const target = join(dir, `blueline-${stamp}.sqlite`)
    report.backup = onlineBackupTo(target, { keep: BACKUP_KEEP })
    console.log(`[maintenance] backup → ${report.backup}（保留 ${BACKUP_KEEP} 份，quick_check 已验证）`)
  } catch (err) {
    console.log(`[maintenance] backup failed: ${err.message}`)
    void notifyOpsError('daily backup failed', err)
  }
  return report
}

export { guardWalHealth, onlineBackupTo, runDailyMaintenance, findOrphanSidecars, sweepOrphanSidecars }
