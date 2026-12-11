// Blue Line — 任务队列表（收敛-1，架构收敛路径）。
//
// 原实现：meta 表 key='tasks' 的 JSON blob（persistTasks 每次 begin/finish 把
// active+recent 整块序列化重写）。升级为带状态的规范化队列表 task_queue：
//   - beginTask：入队即领队（status='running'），INSERT 单行；
//   - finishTask / noteSkippedTask：UPDATE/INSERT 单行，不再整块重写；
//   - restoreTasks（进程启动）：running → interrupted（不恢复执行），queued 保留；
//   - taskStatus()：从表直读，返回形状与旧实现一致（active/recent）。
// 每行一个任务，status ∈ queued/running/done/skipped/interrupted/failed。
//
// 调度语义零改动（与 index.mjs 旧实现同口径）：
//   - 同名 running 任务 beginTask 返回 { ok:false, code:'TASK_ALREADY_RUNNING' }；
//   - 重启残留的 interrupted 行是终态历史（restoreTasks 补 finished_at），
//     天然不阻塞同名新任务——旧实现是内存里「让位记历史」，表模型下等价；
//   - recent 截断 MAX_TASK_HISTORY=30，超限终态行剪除（表不无限膨胀）。
//
// 表与读写都在本模块（单进程内 nodeDb 单例直连，与 persistState 写路径解耦），
// 是收敛-4（web/worker 双进程拆分）的地基：web 与 worker 各自只读同一张表，
// 靠 status + lease_until 互斥，不再依赖进程内存快照。
//
// lease（lease_until）为收敛-4 预留，本模块只提供读写，不实现调度/重试。
// 将来用法：进程挑到 queued 行执行前 takeLease 抢租约——SQL 层条件更新保证互斥
//   UPDATE task_queue SET lease_until=? WHERE id=?
//     AND (lease_until IS NULL OR lease_until <= ?)
//   以 changes=1 判定抢到（「只领未过期租约的行」）；执行完 finishTask/releaseLease
//   清租约；进程崩溃租约自然过期（lease_until < now 视为无租约），其他进程可接管。
//
// ── 静默停摆治本（三件套，本模块是主场）────────────────────────────
// 事故（changelog 同日记）：22:31 的 cron tick 在
// finally 里 finishTask 撞 SQLITE_BUSY（worker 进程大批量写库争锁）⇒ 收尾 UPDATE 没
// 落地 ⇒ 留下**永久 running** 的僵尸行；此后每分钟的 tick 都在 beginTask 处拿
// TASK_ALREADY_RUNNING，而调用方既不落日志也不告警 ⇒ 数据管线静默停摆 ~72 小时，
// 站点 200、/api/health 全绿（只报 freshness.stale，且要靠 72h 阈值才转红）。
// 三个根因各配一个机制（旋钮在 LIMITS.taskQueue）：
//   ① finishTask 遇锁**有限次退避重试**，且**任何情况下都不抛**（它在调用方的 finally
//      里，抛异常会顶掉真实结果、还可能把进程带走）；重试耗尽 → 日志 + 告警（节流键
//      固定，防按任务 id 分键导致告警风暴），并交给 ② 兜底。
//   ② 长任务**续租**：beginTask 落 lease_until，startTaskLease 起心跳续租；租约过期
//      = 认领进程已死/卡死 ⇒ reclaimStaleTasks 在 beginTask 之前把僵尸行判 interrupted
//      （原来只有**重启进程**才由 restoreTasks 清 ⇒ 72 小时里没有任何自愈路径）。
//      无租约的存量老行（本机制上线前写的）按 legacyStaleMs 兜底回收，不永久卡死。
//   ③ 调用方（pipeline.mjs）对 TASK_ALREADY_RUNNING **落日志 + 超时告警**（本模块
//      提供 taskStatus 的 staleCount/leaseExpired 观测面，/api/health 直接可见）。
// 纪律：本模块所有写操作**都不抛**（返回 { ok, ... } 或吞掉并记日志）——队列是观测/
// 互斥设施，不能让它的写失败变成业务路径的异常源。

import { nodeDb } from './state-store.mjs'
import { LIMITS } from './limits.mjs'
import { notifyOpsError } from './alerting.mjs'
// 锁判据/同步退避的**单一真源**在 db/access.mjs（openDb 的退避重试同款）；此处只消费。
import { isDbBusyError, sleepSyncMs } from './db/access.mjs'

const MAX_TASK_HISTORY = 30
// 终态集合（进 recent 的状态）。字符串进 SQL IN 子句，值是写死的常量，无注入面。
const TERMINAL_SQL = `('done','skipped','failed','interrupted')`

let tableReady = false

function db() {
  const d = nodeDb()
  if (!tableReady) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS task_queue (
        id          TEXT PRIMARY KEY,             -- 任务实例 id（Date.now()-random）
        key         TEXT NOT NULL,                -- taskKey() = type:key；同名同时只允许一个 running
        type        TEXT NOT NULL,                -- cron/sweep/forecast/analysis/bootstrap/entity-name…
        label       TEXT NOT NULL,                -- 展示用任务名
        source      TEXT NOT NULL DEFAULT 'auto', -- manual | auto
        status      TEXT NOT NULL DEFAULT 'queued', -- queued|running|done|skipped|interrupted|failed
        attempts    INTEGER NOT NULL DEFAULT 0,   -- 领队即 1；重试语义留待收敛-4
        started_at  INTEGER NOT NULL,             -- epoch ms（beginTask 时间）
        finished_at INTEGER,                      -- 终态时间；interrupted 在 restoreTasks 时补
        detail      TEXT,                         -- 完成/跳过/失败说明
        lease_until INTEGER                       -- 租约到期 epoch ms（NULL=无租约）
      )
    `)
    d.exec(`CREATE INDEX IF NOT EXISTS idx_task_queue_key ON task_queue(key)`)
    d.exec(`CREATE INDEX IF NOT EXISTS idx_task_queue_status ON task_queue(status)`)
    // 部分唯一索引（双进程前置）：同一 key 同时最多
    // 一行 running——beginTask 的 INSERT ... ON CONFLICT(key) WHERE status='running'
    // 靠它原子拒绝双认领（终态/queued 行不限个数，天然不阻塞同名新任务）。
    // 建索引前先做存量去重守卫：单进程 beginTask 已互斥、正常不会有重复 running 行，
    // 但双进程上线前的过渡期/手工改库可能残留；保留每 key 最新（started_at 最大，
    // 并列取 id 字典序大者）的 running 行，其余降级 interrupted 终态，避免
    // CREATE UNIQUE INDEX 因存量重复抛错中断启动。
    d.prepare(`UPDATE task_queue SET status='interrupted', finished_at=COALESCE(finished_at, ?)
               WHERE status='running' AND EXISTS (
                 SELECT 1 FROM task_queue t2
                 WHERE t2.key = task_queue.key AND t2.status='running'
                   AND (t2.started_at > task_queue.started_at
                        OR (t2.started_at = task_queue.started_at AND t2.id > task_queue.id))
               )`).run(Date.now())
    d.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_task_queue_running_key ON task_queue(key) WHERE status='running'`)
    tableReady = true
  }
  return d
}

// 表行 → 对外任务对象（与旧实现字段一一对应：id/key/type/label/source/status/
// startedAt/finishedAt/durationMs/detail/interrupted/interruptedAt）
function rowToTask(r) {
  const t = {
    id: r.id,
    key: r.key,
    type: r.type,
    label: r.label,
    source: r.source,
    status: r.status,
    startedAt: r.started_at,
    attempts: r.attempts,
  }
  if (r.detail != null) t.detail = r.detail
  if (r.finished_at != null) {
    t.finishedAt = r.finished_at
    // 旧实现口径：interrupted 的 durationMs 恒为 0（重启/让位不计耗时）；其余 = 起止差
    t.durationMs = r.status === 'interrupted' ? 0 : Math.max(0, r.finished_at - r.started_at)
  }
  if (r.status === 'interrupted') {
    t.interrupted = true
    t.interruptedAt = r.finished_at ?? r.started_at
  }
  return t
}

export function taskKey(type, key) {
  return `${type}:${String(key ?? 'global')}`
}

export function beginTask(type, key, label, { source = 'manual', retryDelaysMs } = {}) {
  const d = db()
  const k = taskKey(type, key)
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()
  // 原子认领（双进程前置）：旧 SELECT-running → INSERT
  // 是 check-then-act，两个调用（双进程或同进程两请求）可同时穿过检查、插入两行
  // running → 同名任务双跑烧配额。改为 INSERT 直撞「key + status='running' 部分唯一
  // 索引」：ON CONFLICT 目标必须带与索引相同的 WHERE 子句，SQLite 才会用它裁决
  // （冲突命中 DO NOTHING，changes=0）。interrupted 旧行是终态历史，天然让位不阻塞。
  // 同时落租约（lease_until）——认领即持租约，长任务由 startTaskLease
  // 心跳续租；租约过期 = 认领者已死，reclaimStaleTasks 可回收（僵尸行自愈的根据）。
  // **认领也要吃得住写锁**。实测（server.err.log 新行号 :145/:780）单行
  // INSERT 同样会被另一进程的长写事务顶掉——worker 的 21k 行重建持锁 >15s（busy_timeout
  // 上限）⇒ 那一分钟的 tick 压根起不来。与 finishTask 同款：遇锁退避重试，重试耗尽
  // 返回 code='DB_BUSY'（**不抛**：调用方按 409/日志处理，下一轮自然重试）。
  // 语义与 TASK_ALREADY_RUNNING 严格区分：那个是「同名任务在跑」，这个是「写库繁忙」。
  const leaseUntil = startedAt + LIMITS.taskQueue.leaseMs
  const ins = retryOnBusySync(() => d.prepare(`INSERT INTO task_queue (id, key, type, label, source, status, attempts, started_at, lease_until)
             VALUES (?, ?, ?, ?, ?, 'running', 1, ?, ?)
             ON CONFLICT(key) WHERE status='running' DO NOTHING`)
    .run(id, k, type, label, source, startedAt, leaseUntil),
  retryDelaysMs ? { delaysMs: retryDelaysMs } : {})
  if (!ins.ok) {
    const msg = String(ins.error?.message ?? ins.error ?? 'unknown')
    console.error(`[tasks] beginTask 认领失败（${ins.attempts} 次尝试，key=${k}）：${msg}`)
    void notifyOpsError('task begin failed', new Error('任务认领写库失败（SQLITE_BUSY 重试耗尽）——本轮任务未启动，下一轮自动重试'), {
      key: k, type, attempts: ins.attempts, error: msg.slice(0, 200),
    })
    return { ok: false, code: 'DB_BUSY', error: `任务队列写库繁忙（${msg}）` }
  }
  const r = ins.value
  if (r.changes === 0) {
    // changes=0 只可能是同名 running 冲突（id 是随机新值，PK 撞车概率可忽略）。
    // 兜底：万一查不到（理论不可能），仍按旧口径返回 409 语义。
    const existing = d.prepare(`SELECT * FROM task_queue WHERE key=? AND status='running'`).get(k)
    if (existing) {
      return { ok: false, code: 'TASK_ALREADY_RUNNING', error: `任务已在运行：${existing.label}`, task: rowToTask(existing) }
    }
    return { ok: false, code: 'TASK_ALREADY_RUNNING', error: '任务已在运行' }
  }
  const task = rowToTask(d.prepare(`SELECT * FROM task_queue WHERE id=?`).get(id))
  return { ok: true, task }
}

// ── 遇锁重试（纯函数，可单测）────────────────────────────────────────────────
// 同步重试 fn（node:sqlite 是同步契约，退避只能同步 sleep）。只对「库被写锁占住」
// 重试；其他错误（语法/约束/IO）立即返回，不做无意义重试。
// 返回 { ok, value?, error?, attempts, retriable? }——**不抛**。
export function retryOnBusySync(fn, { delaysMs = LIMITS.taskQueue.finishRetryDelaysMs } = {}) {
  const delays = Array.isArray(delaysMs) && delaysMs.length ? delaysMs : [0]
  let attempts = 0
  let lastErr = null
  for (const delay of delays) {
    sleepSyncMs(Number(delay) || 0)
    attempts += 1
    try {
      return { ok: true, value: fn(), attempts }
    } catch (err) {
      lastErr = err
      if (!isDbBusyError(err)) return { ok: false, error: err, attempts, retriable: false }
    }
  }
  return { ok: false, error: lastErr, attempts, retriable: true }
}

export function finishTask(task, status = 'done', detail = '', { notify = notifyOpsError } = {}) {
  if (!task?.id) return { ok: true, changes: 0, note: 'no-task-id' }
  const d = db()
  const finishedAt = Date.now()
  // 只收 running 行（幂等防双收）；终态同时清租约（收敛-4：租约随任务结束归还）。
  // 整体走遇锁退避重试——这是僵尸 running 行的直接来源（收尾 UPDATE 撞
  // SQLITE_BUSY 后原实现直接把异常抛进调用方的 finally）。
  const r = retryOnBusySync(() => {
    const res = d.prepare(`UPDATE task_queue SET status=?, detail=?, finished_at=?, lease_until=NULL
               WHERE id=? AND status='running'`)
      .run(status, detail || null, finishedAt, task.id)
    pruneHistory(d)
    return res
  })
  if (!r.ok) {
    // ⚠ 本函数在调用方的 finally 里调用：**绝不抛**（否则顶掉 try 的真实返回值/异常，
    // 严重时把进程带走）。重试耗尽的后果是「该行可能滞留 running」——不清不掉，
    // 如实记日志 + 告警（节流键固定，不会按任务 id 分键刷屏），并靠租约回收兜底
    // （startTaskLease 的心跳此时已停，lease_until 到期后下个 tick 回收）。
    const msg = String(r.error?.message ?? r.error ?? 'unknown')
    console.error(`[tasks] finishTask 写终态失败（${r.attempts} 次尝试，任务 ${task.key ?? task.id}）：${msg}`)
    void notify('task finish failed', new Error('任务收尾写终态失败（SQLITE_BUSY 重试耗尽）——该行可能滞留 running，等待租约回收自愈'), {
      taskId: task.id,
      key: task.key ?? null,
      status,
      attempts: r.attempts,
      error: msg.slice(0, 200),
    })
    return { ok: false, attempts: r.attempts, error: msg }
  }
  return { ok: true, changes: r.value?.changes ?? 0, attempts: r.attempts }
}

// 直记历史（任务从未入队执行，例如预算门控跳过的批次）
export function noteSkippedTask(type, key, label, detail, { source = 'auto' } = {}) {
  const d = db()
  const now = Date.now()
  d.prepare(`INSERT INTO task_queue (id, key, type, label, source, status, attempts, started_at, finished_at, detail)
             VALUES (?, ?, ?, ?, ?, 'skipped', 0, ?, ?, ?)`)
    .run(`${now}-skip-${Math.random().toString(36).slice(2, 8)}`, taskKey(type, key), type, label, source, now, now, detail ?? null)
  pruneHistory(d)
}

/** 任务行是否已「失联」（可回收）：有租约 ⇒ 租约过期；无租约（本机制上线前的存量行，
 *  只在迁移/手工改库时出现）⇒ started_at 超过 legacyStaleMs 兜底阈值。
 *  纯函数（now/legacyMs 注入），单测直接喂。 */
export function isStaleRunningRow(row, now = Date.now(), legacyMs = LIMITS.taskQueue.legacyStaleMs) {
  if (!row || row.status !== 'running') return false
  if (row.lease_until != null) return Number(row.lease_until) <= now
  return now - Number(row.started_at ?? now) > Number(legacyMs)
}

export function taskStatus({ now = Date.now() } = {}) {
  const d = db()
  const legacyMs = LIMITS.taskQueue.legacyStaleMs
  const active = d.prepare(`SELECT * FROM task_queue WHERE status IN ('queued','running') ORDER BY started_at ASC, id ASC`).all()
  const recent = d.prepare(`SELECT * FROM task_queue WHERE status IN ${TERMINAL_SQL}
                            ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC
                            LIMIT ${MAX_TASK_HISTORY}`).all()
  // 观测面：running 行带 ageMs / leaseUntil / leaseExpired / stale。
  // /api/health 的 tasks 字段直接带出去 —— 「有一行 running 卡了 72 小时」此前要人工
  // 翻 sqlite 才看得见，现在是健康面上的一眼事实（staleCount > 0 即自愈即将/已触发）。
  const activeTasks = active.map((r) => {
    const t = rowToTask(r)
    t.ageMs = Math.max(0, now - Number(r.started_at ?? now))
    t.leaseUntil = r.lease_until ?? null
    t.leaseExpired = t.status === 'running' ? isStaleRunningRow(r, now, legacyMs) : false
    return t
  })
  return {
    active: activeTasks,
    recent: recent.map(rowToTask),
    staleCount: activeTasks.filter((t) => t.leaseExpired).length,
    now,
  }
}

// ── 租约续期 / 心跳──────────────────────────────────────
// 续租：只续 running 行（终态行不该再被续）。返回 { ok } —— ok=false 的语义是
// 「这行已经不是 running 了」（被回收/被手工改），**不是**写失败（写失败抛给调用方，
// 由心跳 catch 后下个周期再试）。
export function renewTaskLease(taskId, { durationMs = LIMITS.taskQueue.leaseMs, now = Date.now() } = {}) {
  const d = db()
  const leaseUntil = now + durationMs
  const r = d.prepare(`UPDATE task_queue SET lease_until=? WHERE id=? AND status='running'`).run(leaseUntil, taskId)
  return { ok: r.changes === 1, leaseUntil: r.changes === 1 ? leaseUntil : null }
}

/** 长任务保活：起一个心跳定时器定期续租，返回 stop()（调用方在 finally 里调）。
 *  - 间隔被钳到 ≤ durationMs/2（配置写错也不会「自己把自己回收掉」）；
 *  - timer.unref()：心跳不阻止进程退出（CLI/脚本里用不挂住事件循环）；
 *  - 续租发现行已非 running ⇒ 记日志 + 告警一次并停表（双跑风险的真实信号，
 *    不是噪声：说明同时存在第二个执行者或本行已被回收）。 */
export function startTaskLease(task, {
  durationMs = LIMITS.taskQueue.leaseMs,
  intervalMs = LIMITS.taskQueue.heartbeatMs,
  minIntervalMs = 30_000, // 注入缝：单测用极小值（默认下限 30s，防配置写错把心跳打成忙轮询）
  notify = notifyOpsError,
  logger = console,
} = {}) {
  if (!task?.id) return () => {}
  const every = Math.max(Number(minIntervalMs) || 30_000, Math.min(Number(intervalMs) || 0, Math.floor(Number(durationMs) / 2)))
  let lost = false
  const timer = setInterval(() => {
    try {
      const r = renewTaskLease(task.id, { durationMs })
      if (!r.ok && !lost) {
        lost = true
        logger.warn(`[tasks] 续租失败：任务 ${task.key ?? task.id} 已不在 running 状态（疑似被租约回收）——存在双跑风险`)
        void notify('task lease lost', new Error('长任务续租失败：该任务行已不是 running（疑似被租约回收），存在双跑风险'), {
          taskId: task.id, key: task.key ?? null,
        })
        clearInterval(timer)
      }
    } catch (err) {
      // 遇锁/异常：不中断任务本体，下个心跳再试（租约本身还有 durationMs 的余量）。
      logger.warn(`[tasks] 续租异常（下个心跳再试）：${err?.message ?? err}`)
    }
  }, every)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** 回收失联的 running 行（僵尸行自愈）。
 *  调用点：runServerCron 在 beginTask 之前（此刻本进程的 tick 还没持锁，安全窗口），
 *  以及需要时的手工运维。语义：租约过期（或无租约且超龄）= 认领者已死/卡死 ⇒ 判
 *  interrupted 终态（不重跑，与 restoreTasks 同口径：中断的任务由下一轮 tick 自然重来）。
 *  **绝不抛**（队列写失败不该变成 cron 的异常源）：失败只记日志，下个 tick 再试。 */
export function reclaimStaleTasks({ now = Date.now(), reason = '租约过期（认领进程已死或收尾失败）', notify = notifyOpsError } = {}) {
  const d = db()
  const legacyMs = LIMITS.taskQueue.legacyStaleMs
  let rows = []
  try {
    rows = d.prepare(`SELECT * FROM task_queue WHERE status='running'`).all().filter((r) => isStaleRunningRow(r, now, legacyMs))
  } catch (err) {
    console.error(`[tasks] 僵尸行扫描失败（非致命）：${err?.message ?? err}`)
    return { reclaimed: [], scanned: 0 }
  }
  if (!rows.length) return { reclaimed: [], scanned: 0 }
  const reclaimed = []
  for (const r of rows) {
    try {
      const detail = `${reason}${r.lease_until != null ? `（lease_until=${new Date(Number(r.lease_until)).toISOString()}）` : `（无租约且超龄 ${Math.round((now - Number(r.started_at)) / 60000)}min）`}`
      const res = d.prepare(`UPDATE task_queue SET status='interrupted', finished_at=?, lease_until=NULL, detail=?
                             WHERE id=? AND status='running'`).run(now, detail, r.id)
      if (res.changes === 1) reclaimed.push({ id: r.id, key: r.key, label: r.label, ageMs: now - Number(r.started_at), leaseUntil: r.lease_until ?? null })
    } catch (err) {
      console.error(`[tasks] 僵尸行回收失败（${r.key}，下个 tick 再试）：${err?.message ?? err}`)
    }
  }
  if (reclaimed.length) {
    const list = reclaimed.map((x) => `${x.key}（起于 ${new Date(now - x.ageMs).toISOString()}，${Math.round(x.ageMs / 60000)}min）`).join('; ')
    console.log(`[tasks] 回收失联 running 行 ${reclaimed.length} 个 → interrupted：${list}`)
    // 固定文案 + 明细走 context：节流键 = scope:message，同因多次回收（每个 tick 都回收
    // 说明有任务反复收尾失败）在 minIntervalMs 内只提醒一次，不按任务 id 分键刷屏。
    void notify('task queue 僵尸行', new Error('检测到失联的 running 任务行（租约过期/超龄），已回收为 interrupted —— 数据管线自愈继续'), {
      reclaimed: reclaimed.map((x) => ({ key: x.key, ageMin: Math.round(x.ageMs / 60000) })),
    })
  }
  return { reclaimed, scanned: rows.length }
}

// 终态行只保留最新 MAX_TASK_HISTORY 条（与旧实现 taskHistory.splice(30) 同口径）。
function pruneHistory(d) {
  d.prepare(`DELETE FROM task_queue WHERE status IN ${TERMINAL_SQL}
             AND id NOT IN (
               SELECT id FROM task_queue WHERE status IN ${TERMINAL_SQL}
               ORDER BY COALESCE(finished_at, started_at) DESC, started_at DESC
               LIMIT ${MAX_TASK_HISTORY}
             )`).run()
}

// 进程启动恢复：running → interrupted（不恢复执行，与旧实现一致）；queued 保留；
// 残留租约清空（重启进程的租约必然已过期）。旧 meta.tasks JSON 一并迁移。
/** cron owner 子进程重启后的**定向**回收：
 *  只把 `cron:` 前缀的 running 行标 interrupted——不能复用 restoreTasks（那会把 web 进程
 *  里**合法在跑**的手动 sweep/forecast 等行也标断，taskStatus 会撒谎）。
 *  适用场景：cron 子进程被 kill/崩溃后由宿主拉起；旧进程的 tok 行租约还有最多 10 分钟，
 *  不回收会让新 owner 的 startup tick 被 TASK_ALREADY_RUNNING 挡到租约过期（静默停摆窗口）。
 *  单进程模式（cron 在 web）下启动时调用同样安全：上一任 web 已死，其 cron 行必为僵尸。 */
export function reclaimCronRunningTasks(reason = 'cron owner restart') {
  const d = db()
  const now = Date.now()
  const r = d.prepare(`UPDATE task_queue
                       SET status='interrupted', finished_at=?, lease_until=NULL,
                           detail = CASE WHEN detail IS NULL OR detail = '' THEN ? ELSE detail || ' · ' || ? END
                       WHERE status='running' AND key LIKE 'cron:%'`).run(now, `[${reason}]`, `[${reason}]`)
  if (r.changes) console.log(`[tasks] cron owner restart: ${r.changes} 个 cron running 行 → interrupted`)
  return r.changes
}

export function restoreTasks() {
  const d = db()
  const restoredAt = Date.now()
  migrateFromMeta(d, restoredAt)
  const r = d.prepare(`UPDATE task_queue SET status='interrupted', finished_at=?, lease_until=NULL
                       WHERE status='running'`).run(restoredAt)
  if (r.changes) console.log(`[tasks] restored: ${r.changes} running → interrupted (not resumed)`)
  pruneHistory(d)
}

// 一次性迁移：旧 meta.tasks JSON blob → task_queue，随后清掉 meta 里的 'tasks' 行。
// 触发条件：meta 存在 'tasks' 行且 task_queue 为空（避免覆盖表里已写入的新行）。
// meta 表还承载 'app'/'entity-name-backfill' 等 key——只删 'tasks' 行，不动其他。
// 迁移行为旧任务分配新 id（旧 id 是 Date.now()-skip 之类，跨条不保证唯一，不能做 PK）。
function migrateFromMeta(d, restoredAt) {
  try {
    const hasMeta = d.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`).get()
    if (!hasMeta) return
    const row = d.prepare(`SELECT value FROM meta WHERE key=?`).get('tasks')
    if (!row?.value) return
    const saved = JSON.parse(row.value)
    const n = d.prepare(`SELECT COUNT(*) AS n FROM task_queue`).get().n
    if (n === 0) {
      const ins = d.prepare(`INSERT INTO task_queue (id, key, type, label, source, status, attempts, started_at, finished_at, detail)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      let nActive = 0
      let nRecent = 0
      for (const t of Array.isArray(saved?.active) ? saved.active : []) {
        if (!t || typeof t.key !== 'string' || !t.label) continue
        ins.run(`mig-${restoredAt}-a${nActive}`, t.key, t.type ?? 'unknown', t.label, t.source ?? 'auto',
          'interrupted', t.attempts ?? 1, t.startedAt ?? restoredAt, restoredAt, t.detail ?? 'server restart')
        nActive++
      }
      for (const t of (Array.isArray(saved?.recent) ? saved.recent : []).slice(0, MAX_TASK_HISTORY)) {
        if (!t || typeof t.key !== 'string' || !t.label) continue
        const status = ['done', 'skipped', 'failed', 'interrupted'].includes(t.status) ? t.status : 'done'
        ins.run(`mig-${restoredAt}-r${nRecent}`, t.key, t.type ?? 'unknown', t.label, t.source ?? 'auto',
          status, t.status === 'skipped' ? 0 : (t.attempts ?? 1),
          t.startedAt ?? restoredAt, t.finishedAt ?? restoredAt, t.detail ?? null)
        nRecent++
      }
      console.log(`[tasks] migrated meta.tasks → task_queue: ${nActive} interrupted + ${nRecent} recent`)
    }
    d.prepare(`DELETE FROM meta WHERE key=?`).run('tasks')
  } catch (err) {
    console.log(`[tasks] meta.tasks migration failed (non-fatal): ${err?.message ?? err}`)
  }
}

// ── 租约互斥原语（收敛-4 双进程抢领用的将来用法；此后 beginTask/renewTaskLease
//    已实际使用 lease_until 列，本两个函数仍留给「挑 queued 行执行前抢租约」的调度器）──
const DEFAULT_LEASE_MS = LIMITS.taskQueue.leaseMs

// 抢租约：只有租约未过期（NULL 或已过期）的行能 claim——SQL 条件更新保证互斥，
// changes=1 即抢到（双进程各自「只领未过期租约的行」的将来用法）。
export function takeLease(taskId, { durationMs = DEFAULT_LEASE_MS, now = Date.now() } = {}) {
  const d = db()
  const leaseUntil = now + durationMs
  const r = d.prepare(`UPDATE task_queue SET lease_until=? WHERE id=? AND (lease_until IS NULL OR lease_until <= ?)`)
    .run(leaseUntil, taskId, now)
  return { ok: r.changes === 1, leaseUntil: r.changes === 1 ? leaseUntil : null }
}

// 归还租约（正常结束/主动让位；任务终态由 finishTask 顺带清租约）。
export function releaseLease(taskId) {
  const d = db()
  d.prepare(`UPDATE task_queue SET lease_until=NULL WHERE id=?`).run(taskId)
}
