// 任务队列「静默停摆治本三件套」的机检。
//
// 事故（本测试存在的理由）：22:31 的 cron tick 在 finally 里 finishTask
// 撞 SQLITE_BUSY ⇒ 收尾 UPDATE 没落地 ⇒ task_queue 留下**永久 running** 的僵尸行；
// 之后每分钟的 tick 都在 beginTask 处被 TASK_ALREADY_RUNNING 静默挡回 ⇒ 数据管线
// 停摆 ~72 小时（模拟盘 asOf 停在 10-06），而站点 200、健康面全绿。三个根因各有一组断言：
//   ① finishTask 遇锁退避重试、**绝不抛**（retryOnBusySync 纯函数 + finishTask 返回形状）；
//   ② 租约 + 僵尸行回收（isStaleRunningRow 判据矩阵 / reclaimStaleTasks 幂等回收 /
//      startTaskLease 心跳续租与「行已被回收」的双跑告警 / 回收后同名任务可再起）；
//   ③ 挡回可观测（taskStatus 的 leaseExpired/staleCount —— /api/health 直接带出去）。
//
// 隔离（规则：零生产库、零网络、零写盘到仓库）：
//   · BLUE_LINE_DB_FILE 指向 $TMPDIR 临时库——**必须在 import server 模块之前**设置
//     （state-store 的 DB_FILE 与 nodeDb 单例都在模块求值时定型）；
//   · 告警 webhook 显式清空（alerting 的 loadEnv 不覆盖已有环境变量）⇒ 断言里用注入的
//     fake notify 计数，绝不真发飞书。
//
// 运行：node scripts/test-task-queue-lease.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'bl-taskq-'))
process.env.BLUE_LINE_DB_FILE = join(DIR, 'taskq.sqlite')
process.env.BLUE_LINE_ALERT_WEBHOOK_URL = ''
delete process.env.ALERT_WEBHOOK_URL

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

const {
  beginTask, finishTask, taskStatus, retryOnBusySync, isStaleRunningRow,
  renewTaskLease, startTaskLease, reclaimStaleTasks, reclaimCronRunningTasks,
} = await import('../server/shared/task-queue.mjs')
const { nodeDb } = await import('../server/shared/state-store.mjs')
const { LIMITS } = await import('../server/shared/limits.mjs')

const db = nodeDb()
const LEASE = LIMITS.taskQueue.leaseMs
const LEGACY = LIMITS.taskQueue.legacyStaleMs
const runStmt = (sql, ...args) => db.prepare(sql).run(...args)
const getRow = (id) => db.prepare(`SELECT * FROM task_queue WHERE id=?`).get(id)

// ── ① retryOnBusySync：遇锁重试的纯函数判据 ─────────────────────────────────
console.log('\n① 遇锁退避重试（retryOnBusySync）')
{
  const busy = () => { throw new Error('database is locked') }
  let calls = 0
  const twiceThenOk = () => { calls += 1; if (calls < 3) throw new Error('database is locked'); return 'ok' }
  const r1 = retryOnBusySync(twiceThenOk, { delaysMs: [0, 0, 0] })
  check('前两次撞锁、第三次成功 → ok 且 attempts=3', r1.ok === true && r1.value === 'ok' && r1.attempts === 3, JSON.stringify(r1))

  const r2 = retryOnBusySync(busy, { delaysMs: [0, 0, 0] })
  check('★ 一直撞锁 → ok:false（**不抛**）且 retriable，attempts=3', r2.ok === false && r2.retriable === true && r2.attempts === 3 && !r2.value, JSON.stringify(r2))

  let nonBusyCalls = 0
  const r3 = retryOnBusySync(() => { nonBusyCalls += 1; throw new Error('UNIQUE constraint failed') }, { delaysMs: [0, 0, 0] })
  check('非锁错误立即返回（不重试）', r3.ok === false && r3.retriable === false && nonBusyCalls === 1, `calls=${nonBusyCalls}`)

  const r4 = retryOnBusySync(() => 'x', { delaysMs: [] })
  check('delays 空数组 → 退回默认序列仍执行一次', r4.ok === true && r4.attempts === 1, JSON.stringify(r4))
}

// ── ② isStaleRunningRow：判据矩阵（纯函数）────────────────────────────────
console.log('\n② 失联判据（isStaleRunningRow）')
{
  const now = 1_800_000_000_000
  const base = { status: 'running', started_at: now - 60_000 }
  check('租约未到期 → 不回收', isStaleRunningRow({ ...base, lease_until: now + 1000 }, now, LEGACY) === false)
  check('租约到期（<=now）→ 回收', isStaleRunningRow({ ...base, lease_until: now }, now, LEGACY) === true)
  check('无租约 + 未超龄 → 不回收（本机制上线前的存量行不乱杀）', isStaleRunningRow({ ...base, lease_until: null }, now, LEGACY) === false)
  check('无租约 + 超龄 → 回收（存量僵尸行兜底）', isStaleRunningRow({ started_at: now - LEGACY - 1, status: 'running', lease_until: null }, now, LEGACY) === true)
  check('终态行恒不回收', isStaleRunningRow({ ...base, status: 'interrupted', lease_until: now - 1 }, now, LEGACY) === false)
  check('空行不回收（防御）', isStaleRunningRow(null, now, LEGACY) === false)
}

// ── ③ beginTask 落租约 + taskStatus 观测面 ─────────────────────────────────
console.log('\n③ 认领即持租约 / 观测面')
const t1 = beginTask('cron', 'test-lease', '测试任务')
check('beginTask 成功', t1.ok === true, JSON.stringify(t1))
{
  const row = getRow(t1.task.id)
  check('★ 行上带 lease_until ≈ started_at + leaseMs（认领即持租约）',
    Number(row.lease_until) === Number(row.started_at) + LEASE, `lease=${row.lease_until} started=${row.started_at}`)
  const st = taskStatus()
  const act = st.active.find((x) => x.id === t1.task.id)
  check('taskStatus.active 带 ageMs / leaseUntil / leaseExpired=false', act && act.leaseExpired === false && act.leaseUntil === row.lease_until && act.ageMs >= 0, JSON.stringify(act))
  check('staleCount = 0（没有失联行）', st.staleCount === 0, String(st.staleCount))
}
{
  const dup = beginTask('cron', 'test-lease', '测试任务(重复)')
  check('同名 running 再认领仍被原子拒绝（语义未变）', dup.ok === false && dup.code === 'TASK_ALREADY_RUNNING', JSON.stringify(dup))
  check('★ 被拒时**带回挡路的任务行**（调用方可据此报「谁挡的、挡了多久」）', dup.task?.id === t1.task.id && typeof dup.task.startedAt === 'number', JSON.stringify(dup.task))
}

// ── ③′ beginTask 遇锁：认领本身也要吃得住写锁 ────────────────
console.log('\n③′ beginTask 遇锁重试（worker 长事务顶掉单行 INSERT 的形态）')
{
  const { DatabaseSync } = await import('node:sqlite')
  const DBF = process.env.BLUE_LINE_DB_FILE
  const other = new DatabaseSync(DBF) // 第二连接 = 模拟 worker 的长写事务
  other.exec('PRAGMA busy_timeout=100')
  other.exec('CREATE TABLE IF NOT EXISTS lock_probe (k TEXT PRIMARY KEY, v TEXT)') // 只为持锁，不参与断言
  db.exec('PRAGMA busy_timeout=150') // 本连接缩短锁等待，避免测试等 15s

  other.exec('BEGIN IMMEDIATE')
  other.prepare(`INSERT INTO lock_probe (k,v) VALUES ('lock', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(String(Date.now()))
  const blocked = beginTask('cron', 'test-dbbusy', '锁忙测试', { retryDelaysMs: [0, 0, 0] })
  check('★ 写锁被长事务持住 ⇒ 返回 code=DB_BUSY（**不抛**、不误报 TASK_ALREADY_RUNNING）',
    blocked.ok === false && blocked.code === 'DB_BUSY' && !blocked.task, JSON.stringify(blocked))
  other.exec('COMMIT')
  const ok = beginTask('cron', 'test-dbbusy', '锁忙测试', { retryDelaysMs: [0, 0, 0] })
  check('★ 锁释放后立刻认领成功（同 key 未被上一次失败污染）', ok.ok === true, JSON.stringify(ok))
  finishTask(ok.task, 'done', 'test')

  // 锁在重试窗口内释放 ⇒ 重试成功。
  // ⚠ 必须用**另一个进程**持锁：beginTask 是同步的，会独占事件循环——同进程的
  // setTimeout(COMMIT) 在 beginTask 返回之前根本不会执行（第一版就栽在这里）。
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const d = new DatabaseSync(process.argv[1])
    d.exec('PRAGMA busy_timeout=2000')
    d.exec('BEGIN IMMEDIATE')
    d.prepare("INSERT INTO lock_probe (k,v) VALUES ('lock2', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(Date.now()))
    console.log('LOCKED') // 已确定性持锁：父进程据此开工，不用固定 sleep 猜启动时间
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
    d.exec('COMMIT')
  `, DBF], { stdio: ['ignore', 'pipe', 'ignore'] })
  // ⚠：原实现固定 `setTimeout(120)` 假设子进程 120ms 内拿到锁；实测本机
  // node 启动+node:sqlite 加载 ~150ms（机器负载相关）⇒ 父进程先跑、首试直接成功，
  // 断言稳定假红（与业务无关的机器速度依赖）。改成等子进程打印 LOCKED（确定性同步点）。
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程 5s 内未拿到写锁')), 5000)
    child.stdout.on('data', (buf) => {
      if (String(buf).includes('LOCKED')) { clearTimeout(timer); resolve() }
    })
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`子进程提前退出 code=${code}`)) })
  })
  const t0 = Date.now()
  const recovered = beginTask('cron', 'test-dbbusy-retry', '锁忙重试测试', { retryDelaysMs: [0, 400, 400] })
  const ms = Date.now() - t0
  await new Promise((r) => child.on('exit', r))
  check('★ 重试期间锁被释放 ⇒ 认领成功（实际等了 >400ms = 首试失败后退避重试）',
    recovered.ok === true && ms >= 400, `ms=${ms} ${JSON.stringify(recovered)}`)
  if (recovered.ok) finishTask(recovered.task, 'done', 'test')

  other.close()
  db.exec('PRAGMA busy_timeout=15000') // 还原：后续断言（心跳/回收）需要默认锁等待
}

// ── ④ renewTaskLease / startTaskLease 心跳 ─────────────────────────────────
console.log('\n④ 续租与心跳')
{
  const before = Number(getRow(t1.task.id).lease_until)
  check('租约到期瞬间不允许续租', !renewTaskLease(t1.task.id, { now: before }).ok)
  const r = renewTaskLease(t1.task.id, { now: before - 1, durationMs: 60_001 })
  check('renewTaskLease 把租约推到 now+durationMs', r.ok === true && r.leaseUntil === before + 60_000, JSON.stringify(r))
  const r2 = renewTaskLease('no-such-id')
  check('续租非 running/不存在的行 → ok:false（不抛）', r2.ok === false)
}
{
  // 心跳：注入 20ms 间隔（minIntervalMs 是测试注入缝），证明会持续续租。
  // durationMs 取 > 默认租约（600s），这样「续租把 lease_until 往后推」是可断言的。
  const task = beginTask('sweep', 'test-heartbeat', '心跳测试').task
  const before = Number(getRow(task.id).lease_until)
  const lost = []
  const stop = startTaskLease(task, { durationMs: 600_000, intervalMs: 20, minIntervalMs: 20, notify: (scope) => { lost.push(scope) }, logger: { warn() {}, log() {}, error() {} } })
  await new Promise((r) => setTimeout(r, 120))
  const mid = Number(getRow(task.id).lease_until)
  check('★ 心跳在跑：lease_until 被推后（> 认领时的值，且 > 现在）', mid > before && mid > Date.now(), `before=${before} mid=${mid}`)
  stop()
  await new Promise((r) => setTimeout(r, 60))
  const after = Number(getRow(task.id).lease_until)
  await new Promise((r) => setTimeout(r, 60))
  check('stop() 后心跳停止（租约不再被推后）', Number(getRow(task.id).lease_until) === after, `after=${after} now=${getRow(task.id).lease_until}`)
  check('未丢租约时不告警', lost.length === 0, JSON.stringify(lost))

  // 双跑信号：行被回收（不再是 running）后，心跳必须告警一次并自行停表
  const lost2 = []
  const stop2 = startTaskLease(task, { durationMs: 600_000, intervalMs: 20, minIntervalMs: 20, notify: (scope) => { lost2.push(scope) }, logger: { warn() {}, log() {}, error() {} } })
  await new Promise((r) => setTimeout(r, 60))
  runStmt(`UPDATE task_queue SET status='interrupted', finished_at=?, lease_until=NULL, detail='test 回收' WHERE id=?`, Date.now(), task.id)
  await new Promise((r) => setTimeout(r, 120))
  check('★ 行被回收后续租失败 → 告警一次（双跑风险的真实信号）', lost2.length === 1 && lost2[0] === 'task lease lost', JSON.stringify(lost2))
  stop2()
}

// ── ⑤ reclaimStaleTasks：僵尸行回收（本事故的直接解药）──────────────────────
console.log('\n⑤ 僵尸行回收（reclaimStaleTasks）')
{
  // 场景 A：租约过期的 running 行（= 事故里那行的形态：finishTask 收尾失败后再无心跳）
  const zombie = beginTask('cron', 'test-zombie-lease', '僵尸任务(租约过期)').task
  runStmt(`UPDATE task_queue SET lease_until=? WHERE id=?`, Date.now() - 1000, zombie.id)
  const notes = []
  const r = reclaimStaleTasks({ notify: (scope, err) => { notes.push([scope, String(err?.message ?? err)]) } })
  check('★ 租约过期的 running 行被回收', r.reclaimed.some((x) => x.id === zombie.id), JSON.stringify(r.reclaimed))
  const row = getRow(zombie.id)
  check('回收后 = interrupted 终态 + finished_at + 租约清空 + detail 可溯', row.status === 'interrupted' && row.finished_at != null && row.lease_until == null && /租约过期|超龄/.test(String(row.detail)), JSON.stringify(row))
  check('★ 回收时发一次告警（固定文案，节流键稳定）', notes.length === 1 && notes[0][0] === 'task queue 僵尸行', JSON.stringify(notes))
  const again = reclaimStaleTasks({ notify: () => { throw new Error('不该再发告警') } })
  check('幂等：已回收的行不再被回收/不再告警', again.reclaimed.length === 0, JSON.stringify(again))
  const reopened = beginTask('cron', 'test-zombie-lease', '僵尸任务(回收后可再起)')
  check('★ 回收后同名任务**可以再起**（这就是 72 小时死锁的解药）', reopened.ok === true, JSON.stringify(reopened))
  finishTask(reopened.task, 'done', 'test')

  // 场景 B：无租约的存量老行（本机制上线前写的行）——超龄兜底回收
  const now = Date.now()
  runStmt(`INSERT INTO task_queue (id, key, type, label, source, status, attempts, started_at, lease_until)
           VALUES (?, ?, 'cron', '存量僵尸行(无租约)', 'auto', 'running', 1, ?, NULL)`,
  'legacy-zombie', 'cron:test-legacy', now - LEGACY - 60_000)
  const r2 = reclaimStaleTasks({ notify: () => {} })
  check('无租约 + 超龄的存量行也被回收（不永久卡死）', r2.reclaimed.some((x) => x.id === 'legacy-zombie'), JSON.stringify(r2.reclaimed))
  check('回收后 taskStatus.staleCount 归零', taskStatus().staleCount === 0, String(taskStatus().staleCount))
}

// ── ⑥ finishTask：不抛 + 幂等 + 清租约 ──────────────────────────────────────
console.log('\n⑥ finishTask 语义（finally 里调用 ⇒ 绝不抛）')
{
  const t = beginTask('forecast', 'test-finish', '收尾测试').task
  const r = finishTask(t, 'done', 'ok')
  check('正常收尾 → ok:true', r.ok === true, JSON.stringify(r))
  const row = getRow(t.id)
  check('收尾后终态 + 租约清空', row.status === 'done' && row.lease_until == null && row.detail === 'ok', JSON.stringify(row))
  const r2 = finishTask(t, 'done', 'ok')
  check('重复收尾幂等（changes=0，不抛）', r2.ok === true && r2.changes === 0, JSON.stringify(r2))
  const r3 = finishTask(null)
  check('无 task 入参不抛（返回 ok）', r3.ok === true, JSON.stringify(r3))
  const r4 = finishTask({ id: 'no-such-id', key: 'cron:ghost' }, 'failed', 'ghost')
  check('收尾一个不存在的行不抛（ok，changes=0）', r4.ok === true && r4.changes === 0, JSON.stringify(r4))
}

// ── ⑦ cron owner 重启的定向回收（治本）────────────────────
console.log('\n⑦ cron owner 重启：只回收 cron: 前缀 running 行')
{
  const cronTask = beginTask('cron', 'test-owner-restart', '上一任 cron owner 的僵尸行', { source: 'auto' })
  check('前置：cron running 行已建立', cronTask.ok === true, JSON.stringify(cronTask))
  const sweepTask = beginTask('sweep', 'test-owner-restart-sweep', 'web 进程里合法在跑的手动任务')
  check('前置：非 cron running 行已建立', sweepTask.ok === true, JSON.stringify(sweepTask))
  reclaimCronRunningTasks('healthy restart')
  check('健康 cron 继续运行', getRow(cronTask.task.id).status === 'running')
  db.prepare('UPDATE task_queue SET lease_until=? WHERE id=?').run(Date.now()-1, cronTask.task.id)
  const n = reclaimCronRunningTasks('test restart')
  check('只回收过期 cron 行', n === 1, String(n))
  const cronRow = getRow(cronTask.task.id)
  check('cron 僵尸行 → interrupted + finished_at + 租约清空 + detail 留痕',
    cronRow.status === 'interrupted' && cronRow.finished_at != null && cronRow.lease_until == null && /test restart/.test(String(cronRow.detail)),
    JSON.stringify(cronRow))
  const sweepRow = getRow(sweepTask.task.id)
  check('★ 非 cron 的合法在跑行**不受影响**（仍 running、租约保留）',
    sweepRow.status === 'running' && sweepRow.lease_until != null, JSON.stringify(sweepRow))
  const again = reclaimCronRunningTasks('test restart again')
  check('幂等：无 running cron 行时返回 0', again === 0, String(again))
  finishTask(sweepTask.task, 'done', 'test')
  const reopened = beginTask('cron', 'test-owner-restart', '新 owner 的 cron')
  check('★ 回收后新 cron owner 可立即起跑（不被僵尸行挡 10 分钟）', reopened.ok === true, JSON.stringify(reopened))
  finishTask(reopened.task, 'done', 'test')
}

rmSync(DIR, { recursive: true, force: true })
console.log(failures ? `\nFAIL ❌  ${failures} 条断言未过` : '\nPASS ✅  全部断言通过')
process.exit(failures ? 1 : 0)
