// BlueLine — 跨进程台账文件锁（零依赖，web/worker双进程拆分前置）。
//
// 适用对象：进程各自持有内存副本、落盘为整量 JSON 的台账文件
//   usage-meter.json（metering.mjs）/ datapro-usage.json（datapro.mjs）/
//   market-sync-failures.json、eodhd-no-coverage.json（market-sync.mjs）。
// 旧实现直接 writeFileSync（个别 tmp+rename 原子但 last-writer-wins），双进程
// 并发时丢增量、日配额低估。本模块提供两个原语：
//
//   withFileLock(targetPath, fn, opts) → boolean
//     抢 {targetPath}.lock 哨兵（openSync 'wx' = O_EXCL 原子创建）成功后执行
//     fn()（必须是同步代码段），finally 删哨兵。抢不到：Atomics.wait 睡 retryMs
//     重试，超 timeoutMs 放弃（返回 false，不抛错——台账写失败不应阻断调用链，
//     调用方记日志，内存值下次落盘重试）。
//     孤儿锁接管：哨兵 mtime 超过 staleMs 视为持有者已死（临界区都是毫秒级同步
//     段），rename 挪到 .stale.* 后再抢（rename 原子：两个进程同时接管只有一个
//     成功，另一个 ENOENT 回循环重试）。stale 文件极小且每次接管覆盖同名，不清理。
// 释放按哨兵内 token 校验所有权（只删自己的哨兵）：临界区
//     超过 staleMs 时锁已被接管者换新，无条件 unlink 会拆掉接管者的锁，第三进程
//     即可与接管者同时持锁（double-hold）。校验（读哨兵）与 unlink 之间仍有微秒级
//     TOCTOU 窗口（实测中位 ~24µs/p99 ~55µs，**未消除**）：要靠它出事，接管必须恰好
//     落在该窗口内，而临界区是毫秒级同步段、staleMs=20s（差 3 个数量级）。
//     fn 内不得 await、不得递归申请同路径锁（会等到超时返回 false）。
//
//   withJsonLedger(filePath, merge, opts) → boolean（是否成功写盘）
//     = withFileLock 包住「读磁盘 JSON（缺失/损坏视为 null）→ merge(disk) 返回
//     新对象 → writeAtomicJson 原子写回」。merge 返回 null 表示跳过本次写（读多
//     写少的台账用它省无谓写盘）。
//
//   writeAtomicJson(file, obj, space = 0) → boolean（是否写成功）
// tmp+rename 原子写共享工具（原子写收敛：announcement 台账
//     writeLedger 与此处 withJsonLedger 的原子写合并为单一实现）。不抢锁——只做
//     原子写本身，调用方自行决定锁语义。
//
// 语义边界：锁只保证「整个 read-modify-write 不交错」。各台账「吸收磁盘上其它
// 进程增量」的合并口径由调用方在 merge 里实现（见 metering.mjs / datapro.mjs /
// market-sync.mjs 各自注释）——锁本身不替你合并。
import {
  openSync, closeSync, writeSync, unlinkSync, renameSync, statSync,
  existsSync, readFileSync, writeFileSync,
} from 'node:fs'

// Node 主线程可用的同步睡眠（零依赖；SharedArrayBuffer 每次新建，一次性等待）。
function sleepSync(ms) {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function withFileLock(targetPath, fn, { timeoutMs = 5_000, retryMs = 5, staleMs = 20_000 } = {}) {
  const lockPath = `${targetPath}.lock`
  // 本次调用的哨兵令牌：pid 在同进程内多次申请同路径时并不唯一（且会被系统复用），
  // 加随机量才能可靠区分「我的哨兵」与「接管者换上的新哨兵」。
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }))
      } catch { /* 哨兵内容写失败不影响持锁（释放时校验不过 → 不删，见 finally） */ }
      try { closeSync(fd) } catch { /* ignore */ }
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') return false // 权限/只读盘等：无法加锁，放弃本次落盘
      // 锁已存在：可能是活跃持有者，也可能是崩溃遗留的孤儿锁
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          try { renameSync(lockPath, `${lockPath}.stale.${process.pid}.${Date.now()}`) } catch { /* 接管竞争失败 */ }
          continue // 无论接管成不成，回循环重新抢
        }
      } catch { /* 锁刚被释放（stat ENOENT），回循环直接抢 */ }
      if (Date.now() >= deadline) return false
      sleepSync(retryMs)
    }
  }
  let ok = true
  try {
    fn()
  } catch (err) {
    ok = false
    console.log(`[file-lock] 临界区异常（non-fatal）：${err?.message ?? err}`)
  } finally {
    // 只删自己的哨兵：临界区超过 staleMs 时锁可能已被接管者 rename 挪走并重抢，
    // 那时删掉的是接管者的新锁（第三进程可与接管者双持 = double-hold）。
    // 校验（read）与 unlink 之间仍有微秒级 TOCTOU 窗口，见模块说明；不删的残留
    // 哨兵（含内容写失败的空哨兵）由 stale 接管路径回收。
    try {
      if (JSON.parse(readFileSync(lockPath, 'utf8')).token === token) unlinkSync(lockPath)
    } catch { /* 哨兵已不在（被接管挪走）/ 内容不可读：不删 */ }
  }
  return ok
}

/** tmp+rename 原子写 JSON。失败返回 false 不抛错（台账写失败不应阻断调用链）。 */
export function writeAtomicJson(file, obj, space = 0) {
  const tmp = `${file}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, space))
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

export function withJsonLedger(filePath, merge, opts = {}) {
  let wrote = false
  const locked = withFileLock(filePath, () => {
    let disk = null
    try {
      if (existsSync(filePath)) disk = JSON.parse(readFileSync(filePath, 'utf8'))
    } catch { disk = null } // 缺失/损坏都视为无磁盘基线，由 merge 决定重建
    const next = merge(disk)
    if (next == null) return // 调用方表示无需写盘
    wrote = writeAtomicJson(filePath, next, 2) // 2 空格缩进 = 历史 pretty-print 口径
  }, opts)
  return locked && wrote
}
