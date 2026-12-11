// 管理层表态旁路测试：验证未来日期、日历噪声、动作冲突已过滤。
// 所有服务端模块均在指向 workspace 临时库后动态加载，绝不触碰默认主库。
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const workdir = mkdtempSync(join(ROOT, '.tmp-management-statements-'))
const dbPath = join(workdir, 'management.sqlite')
process.env.BLUE_LINE_DB_FILE = dbPath

let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`)
  else { failures++; console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

let db
try {
  const { actionsFromText, extractStatementsFromEvent } = await import('../server/modules/predict/management-statements.mjs')
  const { annRowStableKey } = await import('../server/modules/predict/announcement-statements.mjs')
  const { readManagementStatements, upsertManagementStatement } = await import('../server/shared/db/access.mjs')
  const { DB_FILE, nodeDb } = await import('../server/shared/state-store.mjs')
  if (DB_FILE !== dbPath) throw new Error(`测试库路径隔离失败：${DB_FILE}`)

  // actions 去重
  const actions = actionsFromText('公司拟投资 10 亿元建设新产能', '')
  check('投资同时命中 acquire/capex 时去重', !(actions.includes('acquire') && actions.includes('capex')), JSON.stringify(actions))

  // 未来日期事件不抽取
  const future = extractStatementsFromEvent(
    { id: 'ev-future', date: '2099-01-01', title: '公司宣布回购计划', summary: '' },
    { tickers: ['0001.HK'] },
  )
  check('未来日期不抽取', future.length === 0)

  // 日历噪声事件不抽取
  const noise = extractStatementsFromEvent(
    { id: 'ev-noise', date: '2026-08-01', title: '比亚迪财报日（预计 10-29）', summary: '' },
    { tickers: ['1211.HK'] },
  )
  check('财报日日历事件不抽取', noise.length === 0)

  // 多公司事件逐公司建行（R8/R9 P3）：去重/去空、id 带 ticker 幂等
  const multi = extractStatementsFromEvent(
    { id: 'ev-multi', date: '2026-08-01', title: '公司宣布回购计划', summary: '' },
    { tickers: ['0001.HK', 'BHP', '0001.hk', ''] },
  )
  check(
    '多 ticker 事件逐家建行（去重/去空）',
    multi.length === 2 && multi.map((r) => r.id).join(',') === 'mgmt-ev-multi-0001.HK,mgmt-ev-multi-BHP',
    JSON.stringify(multi.map((r) => r.id)),
  )

  // 公告行稳定键（trader-r5 F2 / R10 SUGGESTION 测试缺口）：纯函数，无网络无库。
  // 规范化 = host 小写 + 去查询串/锚点 + path 去尾部斜杠；无/非法 url 回退 sourceKey。
  const stKey = (url, sourceKey = 'sk') => annRowStableKey({ url, sourceKey }, '0001.HK')
  const stA = stKey('https://www.Cninfo.com.cn/ann/xyz?from=home&_=123', 's1')
  const stB = stKey('https://www.cninfo.com.cn/ann/xyz?_=999', 's2')
  check(
    '公告键：query 参数/大小写不同 → 同键',
    stA === stB && stA === 'www.cninfo.com.cn/ann/xyz',
    `${stA} vs ${stB}`,
  )
  check(
    '公告键：path 尾斜杠不同 → 同键',
    stKey('https://x.com/a/', 's') === stKey('https://x.com/a', 's') && stKey('https://x.com/a/') === 'x.com/a',
  )
  check(
    '公告键：不同 path → 异键',
    stKey('https://x.com/a', 's') !== stKey('https://x.com/b', 's'),
  )
  check(
    '公告键：无 url 回退 sourceKey；非法 URL 回退 sourceKey（不崩）',
    stKey('', 'em-123') === 'em-123' && stKey('not a url', 'hkex-9') === 'hkex-9',
  )

  // nodeDb 经生产 openDb/ensureSchemaExtras 建真 schema；生产抽取 + upsert 接口种入有效历史行。
  // 这样未来日期为 0 的断言不会因空表而 trivially 通过，读侧也验证同一批生产行。
  db = nodeDb()
  for (const row of multi) upsertManagementStatement(db, row)
  const historical = readManagementStatements(db, '0001.HK')
  check(
    '生产写入/读取接口保留有效历史 management 行',
    historical.length === 1 && historical[0]?.id === multi[0]?.id
      && historical[0]?.date === '2026-08-01' && historical[0]?.actions?.includes('buyback'),
    JSON.stringify(historical),
  )

  // 临时库已有有效历史行，未来日期行数仍应为 0；保留原 SQL 判据。
  const futureCount = db.prepare(`SELECT COUNT(*) AS n FROM management_statements WHERE date > date('now')`).get().n
  check('临时库无未来日期 management 行', Number(futureCount) === 0, `future=${futureCount}`)
} finally {
  try { db?.close() } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
}

console.log(failures ? `\n${failures} failure(s)` : '\nAll management statement checks passed.')
process.exitCode = failures ? 1 : 0
