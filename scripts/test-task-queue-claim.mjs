// ci-exempt: 需 DB：必须由外部传入 BLUE_LINE_DB_FILE 指向自建库（state-store.mjs 在 import 期读取该变量）；未传时按设计 exit 2。ci.mjs 的步骤只支持「命令+参数」、无法注入 per-step 环境变量 ⇒ 纳入即假红
// 回归测试（既定，Step 3 web/worker 双进程前置）
//   - 同名 running 行二次 beginTask 返回 409（TASK_ALREADY_RUNNING）
//   - key + status='running' 部分唯一索引生效：重复 running key 的直接 INSERT 被拒
//   - 存量重复 running 行建索引前的去重守卫（保留最新、其余降级 interrupted）
//   - 终态行不阻塞同名新任务（interrupted 天然让位）
// 运行：BLUE_LINE_DB_FILE=/tmp/xxx.sqlite node scripts/test-task-queue-claim.mjs
// （BLUE_LINE_DB_FILE 在 state-store.mjs import 时读取，必须经环境变量传入）
import { DatabaseSync } from 'node:sqlite'
import { existsSync, unlinkSync } from 'node:fs'

const DBPATH = process.env.BLUE_LINE_DB_FILE
if (!DBPATH) {
  console.error('用法：BLUE_LINE_DB_FILE=/tmp/xxx.sqlite node scripts/test-task-queue-claim.mjs')
  process.exit(2)
}

let failures = 0
function check(name, cond, detail = '') {
  if (cond) { console.log(`  ok  ${name}`) }
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 第一步：在 task-queue.mjs 首次建表/建索引之前，用原生 sqlite 预置两张
// 同 key 的存量 running 行（模拟双进程上线前过渡期残留），验证去重守卫。
if (existsSync(DBPATH)) unlinkSync(DBPATH)
const pre = new DatabaseSync(DBPATH)
pre.exec(`CREATE TABLE IF NOT EXISTS task_queue (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL,
  type        TEXT NOT NULL,
  label       TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'auto',
  status      TEXT NOT NULL DEFAULT 'queued',
  attempts    INTEGER NOT NULL DEFAULT 0,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  detail      TEXT,
  lease_until INTEGER
)`)
const ins = pre.prepare(`INSERT INTO task_queue (id, key, type, label, source, status, attempts, started_at)
                         VALUES (?, ?, 'sweep', ?, 'auto', 'running', 1, ?)`)
ins.run('legacy-dup-1', 'legacy:dup', '旧残留 1', 1000)
ins.run('legacy-dup-2', 'legacy:dup', '旧残留 2', 2000)
pre.close()

// 第二步：import task-queue（db() 首次调用时才建索引 + 跑去重守卫）
const { beginTask, finishTask, taskStatus, restoreTasks, taskKey } = await import('../server/shared/task-queue.mjs')
const { nodeDb } = await import('../server/shared/state-store.mjs')

// beginTask 正常认领 + 二次认领 409（首次 beginTask 同时触发 db() 建索引 + 去重守卫）
const first = beginTask('sweep', 'N4TEST', '并发认领测试', { source: 'manual' })
check('beginTask 首次认领成功', first.ok === true, JSON.stringify(first))

// 去重守卫（在建索引前执行）：每 key 保留最新（started_at 大者）的 running 行，其余降级 interrupted
{
  const rows = nodeDb().prepare(`SELECT id, status FROM task_queue WHERE key='legacy:dup' ORDER BY id`).all()
  const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]))
  check('去重守卫：旧 running 行一条保留 running', byId['legacy-dup-2'] === 'running', `got ${byId['legacy-dup-2']}`)
  check('去重守卫：另一条降级 interrupted', byId['legacy-dup-1'] === 'interrupted', `got ${byId['legacy-dup-1']}`)
  const idx = nodeDb().prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_task_queue_running_key'`).get()
  check('部分唯一索引已创建', Boolean(idx))
}

const second = beginTask('sweep', 'N4TEST', '并发认领测试', { source: 'manual' })
check('同名 running 二次 beginTask 返回 409', second.ok === false && second.code === 'TASK_ALREADY_RUNNING', JSON.stringify(second))
check('409 携带既有任务信息', second.task?.id === first.task?.id && second.task?.label === '并发认领测试')

// 不同 key 并发 running 互不影响
const other = beginTask('forecast', 'N4OTHER', '另一任务', { source: 'manual' })
check('不同 key 可同时 running', other.ok === true)

// 直接 INSERT 重复 running key 被唯一索引拒绝
{
  let rejected = false
  try {
    nodeDb().prepare(`INSERT INTO task_queue (id, key, type, label, source, status, attempts, started_at)
                      VALUES ('manual-dup', ?, 'sweep', '手工重复', 'auto', 'running', 1, ?)`)
      .run(taskKey('sweep', 'N4TEST'), Date.now())
  } catch (err) {
    rejected = /UNIQUE/i.test(String(err?.message ?? err))
  }
  check('部分唯一索引拒绝重复 running key 的直接 INSERT', rejected)
}

// 终态不阻塞：finish 后同名 beginTask 可再次认领
finishTask(first.task, 'done', '完成')
const third = beginTask('sweep', 'N4TEST', '并发认领测试', { source: 'manual' })
check('终态（done）不阻塞同名新任务', third.ok === true)
finishTask(third.task, 'done', '完成')

// restoreTasks：running → interrupted（旧口径保持）
const t4 = beginTask('cron', 'N4RESTORE', '重启恢复测试', { source: 'auto' })
restoreTasks()
const restored = nodeDb().prepare(`SELECT status FROM task_queue WHERE id=?`).get(t4.task.id)
check('restoreTasks 把 running 转 interrupted', restored?.status === 'interrupted')
const t5 = beginTask('cron', 'N4RESTORE', '重启恢复测试', { source: 'auto' })
check('interrupted 终态不阻塞同名新任务', t5.ok === true)

// taskStatus 形状仍与旧实现一致（active/recent）
const st = taskStatus()
check('taskStatus 返回 active/recent', Array.isArray(st.active) && Array.isArray(st.recent))

if (failures) {
  console.error(`\n${failures} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
