#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════
// BlueLine — 备份轮换工具（干跑优先 / 真删需显式 --yes）
// ═══════════════════════════════════════════════════════════════════════════
//
// 治什么问题：**轮换覆盖有洞**——不是"完全不轮换"（口径更正）
//   · **生产其实每天在轮换**：`deploy/blueline-maintenance.timer`（每日 03:30 Asia/Shanghai，
//     `deploy/upload.sh:90-93` 部署时自动 install + enable）→ `scripts/run-maintenance.mjs`
//     → `server/shared/maintenance.mjs` 的 `rotateBackups(dir, BACKUP_KEEP = 14)`，把 `backups/` 下
//     **全部 `*.sqlite`（任意前缀）**按 mtime 保留最近 14 份（`maintenance.mjs:111-112`）。
//     ⇒ 所以「备份只增不减」**对生产不成立**；本工具不是去补"零轮换"。
//   · **真正没被覆盖的是两块**：① **本地 dev 机**（macOS 无 systemd timer ⇒ 池子长到 20 份 /
//     2.6 G，这才是体积的实际来源）；② **`server/` 顶层 `*.pre-*` / `*.bak-*`**（0.88 G / 11 份）
//     ——两者都**不在 `maintenance.mjs` 的轮换范围内**（它只认 `backups/` 下的 `*.sqlite`）。
//     ⇒ 本工具的价值 = **补上这两块**，并给出统一的清单化复核。
//   · 附带治「可读性」：60 个条目里混着 8 月至今各种 pre-xxx，真要回滚时容易挑错。
//
// ⚠️ 这不是磁盘危机：实测 `server/backups/` 2.6 G + `server/` 顶层 pre/bak 0.9 G，
//    而磁盘可用 466 GB（1.8T 盘 75% 使用）。所以本工具的设计目标是
//    **可读 + 可复核 + 可回滚**，不是「尽快腾空间」——默认不删、清单优先。
//
// 三条硬约束（改本文件前先读）：
//   ① **默认干跑**：不带 `--yes` 一律只打印「将保留 / 将删除 / 释放多少」，绝不删文件；
// ② **wal/shm 的两种情形必须分清**（口径更正：旧文写"一律不删"**过宽**）
//      · **活库**的 `blueline.sqlite-wal` / `-shm`：**绝不 unlink、绝不触碰**——
// 这才是规则 3 的 教训所指（活连接下把 WAL 从路径 unlink = split-brain
// 生产）。由 `LIVE_DB_NAMES` 在扫描阶段即排除。
//      · **备份副本**的同名伴生文件（如 `backups/X.sqlite-wal`）：**随其主文件一起删**
//        ——与既有生产轮换**完全同口径**，见 `server/shared/maintenance.mjs:126-157` 的
//        `rotateBackups()`：删主文件后立刻 `unlinkSidecars(e.path, 'rotate')`。
// 理由是 **专修的 bug**：主文件删了而伴生文件留着 = **无主残留**
//        （`maintenance.mjs:38-39` 存量实证：`blueline-20260904-011722` /
//        `blueline-20260905-134752` 两组孤儿）。本项目最忌"同一语义两套实现"——
//        若这里"只列不删"，就会重新制造那次修复要消灭的形态。
//      · `*.tmp` / `*.tmp-wal` / `*.tmp-shm`（备份流水线中间产物）：**不删**
//        （归属 `onlineBackupTo()` 的 top-of-fn 清理，不属任何一份快照）。
//   ③ **白名单条目永不删除**，且**不占**「最近 N 份」的额度。
// ⚠ 白名单的**单一真源 = `server/shared/backup-policy.mjs`**（由本文件迁出）
//      本文件不再自带副本，与**生产每日 03:30 的轮换**（`server/shared/maintenance.mjs` 的
//      `rotateBackups()`）import 同一份常量。两条删除路径同口径，不再"同一语义两套实现"。
//
// 用法：
//   node scripts/rotate-backups.mjs                    # 干跑（默认，安全）
//   node scripts/rotate-backups.mjs --keep=3           # 干跑，改保留份数
//   node scripts/rotate-backups.mjs --scope=pool       # 只看 server/backups 池
//   node scripts/rotate-backups.mjs --scope=toplevel   # 只看 server/ 顶层 pre-*/bak-*
//   node scripts/rotate-backups.mjs --yes              # 真删（唯一会动手的开关）
//   node scripts/rotate-backups.mjs --help
//
// 退出码：0 = 成功（干跑恒为 0）；1 = --yes 模式下有删除失败；2 = 用法错误。
//
// 幂等：输出**不含任何"当前时间"字段**，排序键（mtime / 文件名）在文件集不变时完全确定，
//       因此同一文件集上重复干跑输出逐字一致。
// ═══════════════════════════════════════════════════════════════════════════

import { readdirSync, statSync, unlinkSync, readFileSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
// 白名单的**单一真源**：`server/shared/backup-policy.mjs`（叶子模块，零依赖零副作用）。
// 迁出动因：白名单原先是本文件的私有常量，"只有本文件自己认"；而生产每天 03:30 在删备份的
// 是 `server/shared/maintenance.mjs` 的 `rotateBackups()`——它不认白名单，会按 mtime 删掉超额的
// 最旧备份（含关键回滚点）。总经理约定「修」⇒ 提为单一真源，两条路径都 import。
import { PROTECTED_KEYWORDS, protectedReasonOf } from '../server/shared/backup-policy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

// ── 两个待轮换的根 ───────────────────────────────────────────────────────────
// pool     = `server/backups/`：日备 + pre-deploy + 手工快照共用的池子；
// toplevel = `server/` 顶层：`blueline.sqlite.pre-*` / `blueline.sqlite.bak-*`
//            （注意这些名字**不以 `pre-` 开头**，所以匹配要用 `.sqlite.pre-` 而不是 `pre-*`）。
const POOL_DIR = join(REPO_ROOT, 'server', 'backups')
const SERVER_DIR = join(REPO_ROOT, 'server')

// ── 白名单：命中即**永不删除** ───────────────────────────────────────────────
// 常量与匹配函数均已**迁出**到 `server/shared/backup-policy.mjs`（本文件顶部 import），
// 理由见该模块头部「治什么问题」：本文件原先是白名单的**唯一**持有者，而生产每日轮换
// （`server/shared/maintenance.mjs` 的 `rotateBackups()`）走的是另一条路径、不认白名单，
// 于是白名单只保护"经本文件删除"这一条路。现两条路径 import 同一份常量 ⇒ 单一真源。
// 数组本体（6 词，每词一句理由注释）现在只在 `server/shared/backup-policy.mjs` 里，**词不许改**。

// ── 伴生文件（`-wal`/`-shm`）与流水线中间产物（`*.tmp*`）的分类 ────────────────
// **"永不删除"的只有两种**：活库的伴生文件、以及 `*.tmp*` 中间产物。
// **备份副本**的伴生文件**不在其列**——它随主文件同删
// （与 `server/shared/maintenance.mjs:126-157` 同口径，理由 =，见文件头 ②）。
const TMP_ARTIFACT_SUFFIXES = ['.tmp', '.tmp-wal', '.tmp-shm']
function isTmpArtifact(name) {
  return TMP_ARTIFACT_SUFFIXES.some((s) => name.endsWith(s))
}

// `X.sqlite-wal` → `-wal`；`X.sqlite-shm` → `-shm`；非伴生文件 → null。
// **必须先判 isTmpArtifact**（`.tmp-wal` 也以 `-wal` 结尾），故各调用点顺序固定。
function sidecarSuffixOf(name) {
  if (isTmpArtifact(name)) return null
  if (name.endsWith('-wal')) return '-wal'
  if (name.endsWith('-shm')) return '-shm'
  return null
}

// 主文件 → 其同名伴生文件的两个路径。`+ 后缀` 对两种命名都成立：
//   pool     : `X.sqlite`                        → `X.sqlite-wal` / `X.sqlite-shm`
//   toplevel : `blueline.sqlite.pre-regrade-…`   → `…-wal` / `…-shm`
function sidecarPathsOf(mainPath) {
  return ['-wal', '-shm'].map((s) => `${mainPath}${s}`)
}

// 活库及其实时伴生文件：**无论如何绝不删**（规则 3 的本体；见文件头 ② 的两情形之分）。
// 即便名字碰巧落进候选形状也不放行——本脚本只处理**备份产物**，
// 活库的 WAL 守卫归 `server/shared/maintenance.mjs` 的 `guardWalHealth()`。
const LIVE_DB_NAMES = new Set(['blueline.sqlite', 'blueline.sqlite-wal', 'blueline.sqlite-shm'])

// ── 保留份数默认值 ───────────────────────────────────────────────────────────
// pool 默认 14：**刻意与既有策略同源**——`server/shared/maintenance.mjs` 的 `BACKUP_KEEP = 14`
//   已是上线中的池策略（`deploy/blueline-maintenance.timer` 每日 03:30 → `rotateBackups()`），
//   `deploy-production.md` 也白纸黑字写着"全池轮换保留 14 份"。这里若擅自改成 5，
//   就等于用一个新工具**静默推翻**已文档化并已上线的策略——工具只做"显式、可复核"的轮换，
//   不当第二个策略真源。
// toplevel 默认 5：顶层 `pre-*` / `bak-*` 是**逐次操作的快照**（11 个条目、0.88 G），
// 既有策略里**没有**针对它的保留份数，故取保守的小值（给的口径）。
const DEFAULT_KEEP_POOL = 14
const DEFAULT_KEEP_TOPLEVEL = 5

// `server/shared/maintenance.mjs` 里 BACKUP_KEEP 的真值（只读文本提取，用于报告漂移/冲突）。
// 刻意不 `import` 该模块：它经 state-store / ticker-entities / alerting 拉起整个依赖图，
// 对一个**只读轮换工具**过重，也没必要为此打开数据库。
function readMaintenanceKeep() {
  try {
    const src = readFileSync(join(SERVER_DIR, 'maintenance.mjs'), 'utf8')
    const m = src.match(/export const BACKUP_KEEP\s*=\s*(\d+)/)
    return m ? Number(m[1]) : null
  } catch {
    return null
  }
}

// ── 保留判据：**mtime**（不是文件名里的 ISO 时间戳）──────────────────────────
// 选 mtime 的理由：
//   ① **与既有池策略同口径**：`server/shared/maintenance.mjs` 的 `rotateBackups()` 就是按
//      `statSync().mtimeMs` 从新到旧保留最近 N 份。两个轮换若用**不同的排序键**，
//      就会对"谁是最新的"产生分歧，进而互相删掉对方认为该留的文件——单一排序键没有这个面。
//   ② **文件名时间戳不可靠且不一致**：实测本仓至少有四种写法——
//        `blueline-20260906-013804.sqlite`（紧凑 + 时分秒）
// `blueline-pre-multimarket-.sqlite`（带横线，**只有日期**）
// `blueline.sqlite.pre-regrade--49-06-597Z`（ISO + 毫秒 + Z）
// `blueline.sqlite.pre-replay--07-05`（ISO 但无 Z / 无毫秒）
//      更关键的是**名字里的日期 ≠ 文件真实落盘时间**：实测
// `blueline-pre-multimarket-.sqlite` 名字写 09-05，mtime 是:01Z。
//      解析器一旦解析失败或解析错，最坏后果是**把它当成最旧的一份删掉**——
//      在一个删除工具里，"解析失败"必须退化成"不动"，而不是"当最旧删"。
//   ③ **"最近 N 份"的操作含义本来就是落盘先后**，且 mtime 对每个文件都存在（无需解析）。
//   代价与缓解：mtime 会被 `cp` / `rsync` 重写（不带 -p 时），可能不再代表落盘先后。
//   缓解 = 清单里**同时打印 mtime 与文件名里的时间戳**，让人肉眼就能看出"名字与 mtime 打架"；
//   且默认干跑，先看清单再决定——判据被污染时不会先删再说。
// ───────────────────────────────────────────────────────────────────────────

// ── 文件扫描 ─────────────────────────────────────────────────────────────────
// kind: 'pool' | 'toplevel'
function scanRoot(rootDir, kind) {
  const candidates = [] // 可轮换的库快照**主文件**（各带 sidecars 字段 = 其同名 `-wal`/`-shm`）
  const protectedEntries = [] // 活库 / `*.tmp*` 中间产物：只列不删
  const orphanSidecars = [] // 伴生文件但其主文件已不在本目录 = 无主残留：只列不删
  const outOfScope = [] // 形如备份但非"库快照"（如台账 JSON），本脚本不处理

  let names
  try {
    names = readdirSync(rootDir)
  } catch (err) {
    return { candidates, protectedEntries, orphanSidecars, outOfScope, error: err.message }
  }

  const sidecarRecs = [] // 先寄存：等主文件全部判完，才知道它归谁（或有主无主）
  for (const name of names.sort()) {
    // 宽松形态判定：只有"看起来是备份产物"的才进入视野，其它一律不看。
    const inFamily = kind === 'pool'
      ? name.includes('.sqlite')
      : /\.(pre|bak)-/.test(name)
    if (!inFamily) continue

    let st
    try {
      st = statSync(join(rootDir, name))
    } catch {
      continue
    }
    if (!st.isFile()) continue

    const rec = { name, path: join(rootDir, name), size: st.size, mtimeMs: st.mtimeMs }

    // 判定顺序**固定**（改顺序会改变语义）：
    //   ① 活库 → 绝不删；② `*.tmp*` → 不删；③ 伴生文件 → 先寄存（可能随主文件同删）；
    //   ④ 主文件候选；⑤ 其它 → 不处理。
    if (LIVE_DB_NAMES.has(name)) {
      protectedEntries.push({ ...rec, reason: '规则 3 本体：活库 / 其伴生文件，绝不删' })
      continue
    }
    if (isTmpArtifact(name)) {
      protectedEntries.push({ ...rec, reason: '流水线中间产物（*.tmp*）：不删（归 onlineBackupTo 的 top-of-fn 清理）' })
      continue
    }
    if (sidecarSuffixOf(name)) {
      sidecarRecs.push(rec)
      continue
    }

    const isCandidate = kind === 'pool'
      ? name.endsWith('.sqlite') // 与 server/shared/maintenance.mjs 的 rotateBackups 同口径
      : /\.sqlite\.(pre|bak)-/.test(name)
    if (isCandidate) candidates.push({ ...rec, sidecars: [] })
    else outOfScope.push({ ...rec, reason: '非库快照（如台账 JSON）：本脚本不处理' })
  }

  // ── 伴生文件归属 ───────────────────────────────────────────────────────────
  // 主文件在候选里 ⇒ 挂到它身上，**随主文件一起删**（`server/shared/maintenance.mjs:126-157`
  // 同口径；理由 = 主文件删了伴生文件要跟着走，否则留无主残留）。
  // 找不到主文件的 = **无主残留** ⇒ 只列不删：清它是 `maintenance.mjs` 的
  // `sweepOrphanSidecars()` 的职责（在下次备份时扫掉），本工具不越界代劳。
  const byPath = new Map(candidates.map((c) => [c.path, c]))
  for (const sc of sidecarRecs) {
    const suffix = sidecarSuffixOf(sc.name)
    const owner = byPath.get(sc.path.slice(0, -suffix.length))
    if (owner) owner.sidecars.push(sc)
    else orphanSidecars.push({ ...sc, reason: '无主伴生文件：其主文件不在本目录（清理由 maintenance.mjs 的 sweepOrphanSidecars 负责）' })
  }
  // 排序只为输出确定性（幂等要求）。
  for (const c of candidates) c.sidecars.sort((a, b) => a.name.localeCompare(b.name))

  return { candidates, protectedEntries, orphanSidecars, outOfScope, error: null }
}

// ── 保留 / 删除 规划（纯函数，不碰磁盘）──────────────────────────────────────
function planRotation(candidates, keep) {
  // 排序：mtime 降序（新→旧）；mtime 相同时按文件名升序做**确定性 tiebreak**
  // （没有它，同 mtime 的两份文件在两次干跑里可能换位，破坏幂等输出）。
  const sorted = [...candidates].sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name))
  const whitelisted = sorted.filter((e) => protectedReasonOf(e.name))
  const rotatable = sorted.filter((e) => !protectedReasonOf(e.name))
  return {
    // 白名单条目**不占**保留额度：它们是永久保留点，不是"最近 N 份"的竞争者。
    // 否则每加一个白名单词就会挤掉一份日备——白名单不该有这种副作用。
    retained: rotatable.slice(0, keep),
    deleted: rotatable.slice(keep),
    whitelisted,
  }
}

// ── 删除前最后一道闸（防御性：即使上面的筛选逻辑将来被改坏，这层也拦得住）─────
// 主文件闸：白名单 / 活库（规则 3 本体）/ 形状 / 非 tmp / 不是伴生文件。
function assertDeletable(rec, rootDir) {
  const { name } = rec
  if (isTmpArtifact(name)) throw new Error(`拒绝删除流水线中间产物：${name}`)
  if (sidecarSuffixOf(name)) throw new Error(`拒绝把伴生文件当主文件删（须走 rec.sidecars）：${name}`)
  if (LIVE_DB_NAMES.has(name)) throw new Error(`拒绝删除活库文件（规则 3 本体）：${name}`)
  const kw = protectedReasonOf(name)
  if (kw) throw new Error(`拒绝删除白名单条目（命中「${kw}」）：${name}`)
  const kind = rootDir === POOL_DIR ? 'pool' : 'toplevel'
  const okShape = kind === 'pool' ? name.endsWith('.sqlite') : /\.sqlite\.(pre|bak)-/.test(name)
  if (!okShape) throw new Error(`拒绝删除形状不符的文件：${name}`)
}

// 伴生文件闸：**只有**在其主文件本次确实被删时才放行，且必须确属该主文件的伴生文件。
// 口径 = `server/shared/maintenance.mjs:126-157` 的 `unlinkSidecars(e.path,'rotate')`。
// **活库与 `*.tmp*` 在这里永不放行**——这两类归 protectedEntries，根本不会进 candidates。
function assertSidecarDeletable(mainRec, sidecarRec) {
  const { name, path } = sidecarRec
  if (!sidecarPathsOf(mainRec.path).includes(path)) {
    throw new Error(`拒绝删除非本主文件的伴生文件：${name}（声称属于 ${mainRec.name}）`)
  }
  if (LIVE_DB_NAMES.has(name)) throw new Error(`拒绝删除活库伴生文件（规则 3 本体）：${name}`)
  if (isTmpArtifact(name)) throw new Error(`拒绝删除流水线中间产物：${name}`)
  if (protectedReasonOf(mainRec.name) || protectedReasonOf(name)) {
    throw new Error(`拒绝删除白名单条目的伴生文件：${name}`)
  }
}

// ── 输出格式（确定性：无"当前时间"、无随机、无本地化）────────────────────────
function fmtBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${n} B`
}

// mtime 统一按 UTC ISO 打印（同一文件在任何机器/时区下输出一致 → 幂等输出可跨机比对）。
function fmtTime(ms) {
  return new Date(ms).toISOString()
}

// 文件名里的时间戳（仅用于**展示对照**，不做排序键——理由见上文「保留判据」）。
function nameStamp(name) {
  return name.match(/(\d{4}-?\d{2}-?\d{2}(?:[T-]\d{2}[-:]?\d{2}(?:[-:]?\d{2})?)?)/)?.[1] ?? '（文件名无时间戳）'
}

function relPath(p) {
  return relative(REPO_ROOT, p)
}

function printEntries(entries, label) {
  if (!entries.length) return
  entries.forEach((e, i) => {
    const idx = String(i + 1).padStart(2, '0')
    console.log(`  [${label} ${idx}] ${relPath(e.path)}`)
    console.log(`        大小 ${fmtBytes(e.size)}   mtime ${fmtTime(e.mtimeMs)}（UTC）   文件名时间戳 ${nameStamp(e.name)}`)
    if (e.sidecars?.length) {
      // 让复核人**在干跑阶段就看见**伴生文件会跟着走（真删时同批 unlink）。
      const scBytes = e.sidecars.reduce((t, x) => t + x.size, 0)
      console.log(`        同名伴生文件 ${e.sidecars.length} 个（随本主文件一起删，口径 = server/shared/maintenance.mjs:126-157）：`)
      for (const sc of e.sidecars) console.log(`          · ${relPath(sc.path)}  ${fmtBytes(sc.size)}`)
      console.log(`        （伴生文件合计 ${fmtBytes(scBytes)}，已计入释放量）`)
    }
    if (e.reason) console.log(`        理由：${e.reason}`)
    if (e.keyword) console.log(`        命中白名单关键词：「${e.keyword}」`)
  })
}

// 一份候选的"总占用" = 主文件 + 其同名伴生文件（释放量按这个算才准）。
function totalBytesOf(rec) {
  return rec.size + (rec.sidecars ?? []).reduce((t, x) => t + x.size, 0)
}

// ── 命令行解析 ───────────────────────────────────────────────────────────────
const USAGE = `用法：node scripts/rotate-backups.mjs [--scope=all|pool|toplevel] [--keep=N] [--yes]

  --scope=all        同时处理 server/backups（池）与 server/ 顶层 pre-*/bak-*（默认）
  --scope=pool       只处理 server/backups
  --scope=toplevel   只处理 server/ 顶层 *.sqlite.pre-* / *.sqlite.bak-*
  --keep=N           每个根各自保留最近 N 份（N >= 1；默认 pool=${DEFAULT_KEEP_POOL}、toplevel=${DEFAULT_KEEP_TOPLEVEL}）
  --yes              真删。**不带本开关一律干跑**（只打印，不删任何文件）
  --help             显示本说明

本工具只读 / 只 unlink **备份库快照主文件及其同名 \`-wal\`/\`-shm\` 伴生文件**
（伴生文件随主文件同删，口径 = server/shared/maintenance.mjs:126-157）。
**绝不触碰活库**的 blueline.sqlite / -wal / -shm（规则 3 本体），也不删 *.tmp* 中间产物。`

function parseArgs(argv) {
  const opts = { scope: 'all', keep: null, yes: false, help: false }
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--yes') opts.yes = true
    else if (arg.startsWith('--keep=')) {
      const n = Number(arg.slice('--keep='.length))
      if (!Number.isInteger(n) || n < 1) {
        console.error(`✗ --keep 必须是不小于 1 的整数（收到「${arg}」）。`)
        console.error('  刻意不允许 0：--keep=0 意味着"把所有候选都删掉"，那是清空而非轮换。')
        process.exit(2)
      }
      opts.keep = n
    } else if (arg.startsWith('--scope=')) {
      const s = arg.slice('--scope='.length)
      if (!['all', 'pool', 'toplevel'].includes(s)) {
        console.error(`✗ --scope 只能是 all / pool / toplevel（收到「${s}」）。`)
        process.exit(2)
      }
      opts.scope = s
    } else {
      console.error(`✗ 未知参数「${arg}」。\n`)
      console.error(USAGE)
      process.exit(2)
    }
  }
  return opts
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  console.log(USAGE)
  process.exit(0)
}

const DRY = !opts.yes
const roots = []
if (opts.scope === 'all' || opts.scope === 'pool') {
  roots.push({ label: 'backups 池', dir: POOL_DIR, kind: 'pool', keep: opts.keep ?? DEFAULT_KEEP_POOL, keepDefault: DEFAULT_KEEP_POOL })
}
if (opts.scope === 'all' || opts.scope === 'toplevel') {
  roots.push({ label: 'server 顶层 pre-/bak-', dir: SERVER_DIR, kind: 'toplevel', keep: opts.keep ?? DEFAULT_KEEP_TOPLEVEL, keepDefault: DEFAULT_KEEP_TOPLEVEL })
}

console.log('════════════════════════════════════════════════════════════════════════')
if (DRY) {
  console.log(' BlueLine 备份轮换 · 干跑（DRY-RUN）——本次不会删除任何文件')
  console.log(' 真删需要显式加 --yes；本模式下全部输出仅供人工复核')
} else {
  console.log(' BlueLine 备份轮换 · 真删模式（--yes）')
}
console.log('════════════════════════════════════════════════════════════════════════')
console.log('保留判据：文件 mtime（不是文件名时间戳）——理由见脚本头「保留判据」段。')
console.log('白名单：命中即永不删除，且不占「最近 N 份」额度。')
console.log(`白名单关键词（${PROTECTED_KEYWORDS.length} 条，均带理由注释）：${PROTECTED_KEYWORDS.join('、')}`)
console.log('')

const grand = { retained: 0, deleted: 0, freed: 0, whitelisted: 0, protectedEntries: 0, orphanSidecars: 0, handedSidecars: 0, errors: 0, removed: 0, removedSidecars: 0, failed: 0 }
let exitCode = 0

for (const root of roots) {
  const scan = scanRoot(root.dir, root.kind)
  console.log(`──────── ${root.label}  ──  ${relPath(root.dir)} ────────`)
  if (scan.error) {
    console.log(`  ⚠ 目录不可读，已跳过（不删任何文件）：${scan.error}`)
    console.log('')
    grand.errors++
    continue
  }

  const candidatesBytes = scan.candidates.reduce((s, e) => s + e.size, 0)
  console.log(`  保留策略：保留最近 ${root.keep} 份${opts.keep ? '（--keep 指定）' : `（默认值 ${root.keepDefault}）`}`)
  console.log(`  候选（本工具认定可轮换的库快照）：${scan.candidates.length} 份，合计 ${fmtBytes(candidatesBytes)}`)

  const { retained, deleted, whitelisted } = planRotation(scan.candidates, root.keep)
  // 释放量 = 主文件 + 其同名伴生文件（伴生文件随主文件同删，必须计入；否则会低报）。
  const freed = deleted.reduce((s, e) => s + totalBytesOf(e), 0)
  const handedSidecars = deleted.reduce((s, e) => s + e.sidecars.length, 0)

  console.log('')
  console.log(`  【将保留】${retained.length} 份`)
  printEntries(retained, 'RETAIN')

  console.log('')
  console.log(`  【白名单保护·永不删除】${whitelisted.length} 份（不占保留额度）`)
  printEntries(whitelisted.map((e) => ({ ...e, keyword: protectedReasonOf(e.name) })), 'WHITELIST')

  console.log('')
  if (DRY) console.log(`  【将删除】${deleted.length} 份主文件（+ 同名伴生文件 ${handedSidecars} 个），预计释放 ${fmtBytes(freed)}`)
  else console.log(`  【本次删除】${deleted.length} 份主文件（+ 同名伴生文件 ${handedSidecars} 个），预计释放 ${fmtBytes(freed)}`)
  printEntries(deleted, 'DELETE')

  console.log('')
  console.log(`  【只列不删·活库与 *.tmp*】${scan.protectedEntries.length} 份（规则 3 本体 + 流水线中间产物）`)
  printEntries(scan.protectedEntries, 'NEVER-TOUCH')

  if (scan.orphanSidecars.length) {
    console.log('')
    console.log(`  【只列不删·无主伴生文件】${scan.orphanSidecars.length} 份（主文件已不在本目录）`)
    printEntries(scan.orphanSidecars, 'ORPHAN-SIDECAR')
  }

  if (scan.outOfScope.length) {
    console.log('')
    console.log(`  【不在处理范围·只列不删】${scan.outOfScope.length} 份`)
    printEntries(scan.outOfScope, 'OUT-OF-SCOPE')
  }

  // ── 真删模式：逐条过 assertDeletable() / assertSidecarDeletable() 再 unlink ──
  if (!DRY && deleted.length) {
    console.log('')
    console.log('  ── 执行删除（逐条过两道防御闸）──')
    for (const rec of deleted) {
      try {
        assertDeletable(rec, root.dir)
        // 卸载点 1/2：**备份库快照主文件**。只可能来自 planRotation 的 deleted（已排除白名单），
        // 且刚过 assertDeletable 的四道检查；活库与 `*.tmp*` 在扫描阶段就不可能进 candidates。
        unlinkSync(rec.path)
        grand.removed++
        console.log(`    ✓ removed ${relPath(rec.path)}`)
        // 卸载点 2/2：**同一主文件的同名 `-wal`/`-shm` 伴生文件**，随主文件同删。
        // 口径 = server/shared/maintenance.mjs:126-157（删主文件后调 unlinkSidecars(e.path,'rotate')），
        // 理由 = 主文件删了伴生文件留着 = 无主残留（存量实证两孤儿组）。
        // ⚠ 这里动的是**备份副本**的伴生文件；**活库**的 wal/shm 由 LIVE_DB_NAMES 在扫描
        //   阶段排除，assertSidecarDeletable 再拦一道，两处都不可能落到这里。
        for (const sc of rec.sidecars) {
          assertSidecarDeletable(rec, sc)
          unlinkSync(sc.path)
          grand.removedSidecars++
          console.log(`      ↳ removed sidecar ${relPath(sc.path)}`)
        }
      } catch (err) {
        grand.failed++
        exitCode = 1
        console.log(`    ✗ failed  ${relPath(rec.path)}：${err.message}`)
      }
    }
  }

  console.log('')
  console.log(`  小计：保留 ${retained.length} / 白名单 ${whitelisted.length} / ${DRY ? '将删除' : '本次删除'} ${deleted.length}（+伴生 ${handedSidecars}）/ 释放 ${fmtBytes(freed)} / 只列不删 ${scan.protectedEntries.length + scan.orphanSidecars.length}`)
  console.log('')

  grand.retained += retained.length
  grand.deleted += deleted.length
  grand.freed += freed
  grand.whitelisted += whitelisted.length
  grand.protectedEntries += scan.protectedEntries.length
  grand.orphanSidecars += scan.orphanSidecars.length
  grand.handedSidecars += handedSidecars
}

console.log('════════════════════════════════════════════════════════════════════════')
console.log(' 汇总')
console.log(`   将保留（非白名单，按 mtime 最近 N 份）：${grand.retained} 份`)
console.log(`   白名单保护（永不删除）：                ${grand.whitelisted} 份`)
console.log(`   只列不删（活库/其伴生 + *.tmp*）：      ${grand.protectedEntries} 份`)
console.log(`   只列不删（无主伴生文件）：              ${grand.orphanSidecars} 份`)
console.log(`   ${DRY ? '将删除主文件' : '本次已删主文件'}：                ${DRY ? grand.deleted : grand.removed} 份`)
console.log(`   ${DRY ? '将随删的伴生文件（-wal/-shm）' : '本次已删伴生文件'}：      ${DRY ? grand.handedSidecars : grand.removedSidecars} 个`)
console.log(`   ${DRY ? '预计释放' : '实际释放'}：                        ${fmtBytes(grand.freed)}${DRY ? '（估算 = 主文件 + 伴生文件大小求和）' : ''}`)
if (!DRY) console.log(`   删除失败：                              ${grand.failed} 份`)
if (grand.errors) console.log(`   不可读目录跳过：                        ${grand.errors} 个`)
console.log('════════════════════════════════════════════════════════════════════════')

// ── 与既有 backups/ 池轮换的关系（对照报告，**不代它行事**）──────────────────
// `server/shared/maintenance.mjs` 的 `rotateBackups()` 由 `deploy/blueline-maintenance.timer`
// 每日 03:30 调用（`deploy/upload.sh:90-93` 部署时自动 install + enable），按 mtime
// 保留 BACKUP_KEEP 份。起它 **import 同一份白名单**（`server/shared/backup-policy.mjs`）
// ⇒ 两条删除路径同口径。下面同时给出**改动前/改动后**的删除集作对照：
//   · 改动前 = 全部 `*.sqlite` 排序后 `slice(keep)`（白名单条目会被静默删掉）；
//   · 改动后 = 先摘白名单再 `slice(keep)` ⇒ 白名单条目**不在**删除集内（严格子集）。
// 这是**只读**对照（本工具不修改该模块，也不代它删任何文件）。
if (opts.scope !== 'toplevel') {
  const mk = readMaintenanceKeep()
  if (mk === null) {
    console.log('ℹ 未能从 server/shared/maintenance.mjs 读到 BACKUP_KEEP（跳过既有轮换交叉检查）。')
  } else {
    const poolScan = scanRoot(POOL_DIR, 'pool')
    if (!poolScan.error) {
      const sorted = [...poolScan.candidates].sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name))
      const guardedEntries = sorted.filter((e) => protectedReasonOf(e.name))
      const beforeDeletes = sorted.slice(mk) // 改动前口径（无白名单）
      const afterDeletes = sorted.filter((e) => !protectedReasonOf(e.name)).slice(mk) // 改动后口径
      const rescued = beforeDeletes.filter((e) => protectedReasonOf(e.name))
      const newlyAdded = afterDeletes.filter((e) => !beforeDeletes.includes(e))
      console.log('')
      console.log('── 既有轮换（server/shared/maintenance.mjs）与本白名单的关系 ──')
      console.log(`   server/shared/maintenance.mjs 的 BACKUP_KEEP = ${mk}（deploy/blueline-maintenance.timer 每日 03:30 调 rotateBackups）`)
      console.log(`   白名单真源 = server/shared/backup-policy.mjs（该模块已于 2026-09-16 import 同一份；本工具亦同源）。`)
      console.log(`   **本机**池内 .sqlite 共 ${sorted.length} 份，其中命中白名单 ${guardedEntries.length} 份。`)
      console.log(`   · 改动前删除集（无白名单、全部排序后 slice(${mk})）= ${beforeDeletes.length} 份`)
      console.log(`   · 改动后删除集（先摘白名单再 slice(${mk})）          = ${afterDeletes.length} 份`)
      console.log('   ⚠ 口径提醒：「备份只增不减」**对生产不成立**——生产每天在轮换（保留 14 份）；')
      console.log('      池子涨到 20 份是**本地 dev 机**的现象（macOS 无 systemd timer，该 timer 不跑）。')
      console.log('      上面两个删除集是**按本机当前池子**算的；生产池的实际构成需在生产上跑本工具核对（本次未 ssh）。')
      if (rescued.length) {
        console.log(`   ✓ 白名单把 ${rescued.length} 份从删除集里**救回**（改动前会被该模块静默删）：`)
        for (const e of rescued) console.log(`       · ${relPath(e.path)}（命中「${protectedReasonOf(e.name)}」）`)
      } else {
        console.log('   当前池内没有白名单条目落在删除集内（本机无冲突；该判定随池子变化）。')
      }
      if (newlyAdded.length) {
        console.log(`   🚨 异常：改动后删除集出现了改动前没有的条目 ${newlyAdded.length} 份——`)
        console.log('      白名单只应做减法，出现新增即为 bug，**请立即停下人工排查**：')
        for (const e of newlyAdded) console.log(`       · ${relPath(e.path)}`)
      } else {
        console.log('   ✓ 单调安全性实测：改动后删除集是改动前的**子集**（未新增任何删除对象）。')
      }
      if (mk === DEFAULT_KEEP_POOL) {
        console.log(`   （本脚本 pool 默认保留 ${DEFAULT_KEEP_POOL} 份 = 与该模块 BACKUP_KEEP 同源，避免两个策略真源打架；`)
        console.log('     白名单条目**不占**该额度，两条路径同口径。）')
        console.log('   （伴生文件口径也同源：两边删主文件时同步删同名 -wal/-shm —— 见 maintenance.mjs 的 unlinkSidecars。）')
      } else {
        console.log(`   ⚠ 漂移：脚本默认 ${DEFAULT_KEEP_POOL} ≠ 模块 BACKUP_KEEP ${mk}——两处需同步（真源在 server/shared/maintenance.mjs）。`)
      }
    }
  }
}

console.log('')
if (DRY) {
  console.log('干跑结束：**未删除任何文件**。复核上面清单后，确认要删再加 --yes 重跑。')
} else {
  console.log(`真删结束：主文件成功 ${grand.removed} 份、伴生文件成功 ${grand.removedSidecars} 个、失败 ${grand.failed} 份。`)
  console.log('回滚提示：本工具删除的快照**不可从本工具恢复**；如需保留某份，请在删除前先从清单里挑出，')
  console.log('          或把白名单关键词加进 PROTECTED_KEYWORDS —— **单一真源 = server/shared/backup-policy.mjs**，')
  console.log('          改一处即两条删除路径（本工具 + 每日维护 rotateBackups）同时生效；加词只缩小删除集。')
}

process.exit(exitCode)
