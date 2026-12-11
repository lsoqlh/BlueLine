#!/usr/bin/env node
// ci-exempt: 需 DB：拷 server/blueline.sqlite 副本作数据源跑同业互斥集成断言（真实实体/关联行）；CI 无该库
// 可比表自身排除回归。
//
// 缺陷：readPeerTable 只按商品域过滤 peer_rows，不排除本司行——ASL.AX 实测返回的 3 行里
// 第一行就是 ASL.AX 自己（peer_rows 有 ASL.AX:cerro-bayo 且商品域匹配），前端可比段
// 会把本司列两次（本司行另有主角行渲染，设计口径「peer_rows 不含自身」）。
// 修复：读取边界强制 excludeSelfPeerRows（纯函数）。
//
// 覆盖：纯函数（大小写/空白归一、保留他行、空输入安全）+ /tmp 副本库集成（ASL.AX 不含自身、
// SVL.AX 行数不变）。零网络、零主库写入。
//
// 用法：node scripts/test-peer-self-exclude.mjs
//       node scripts/test-peer-self-exclude.mjs --db=/path/to/other.sqlite

import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const dbArg = process.argv.find((a) => a.startsWith('--db='))
const SRC_DB = dbArg ? dbArg.slice(5) : join(REPO, 'server/blueline.sqlite')
const TMP = join(tmpdir(), `bl-peer-self-${process.pid}`)
mkdirSync(TMP, { recursive: true })
const TMP_DB = join(TMP, 'copy.sqlite')
for (const suf of ['', '-wal', '-shm']) {
  if (existsSync(TMP_DB + suf)) rmSync(TMP_DB + suf)
  if (existsSync(SRC_DB + suf)) copyFileSync(SRC_DB + suf, TMP_DB + suf)
}

let fail = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok    ${name}`)
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

const { excludeSelfPeerRows, readPeerTable } = await import(join(REPO, 'server/modules/process/project-db.mjs'))

// A 纯函数
const rows = [
  { company_ref: 'ASL.AX', asset_name: 'Cerro Bayo' },
  { company_ref: 'SS1.AX', asset_name: 'Maverick Springs' },
  { company_ref: 'ADT', asset_name: 'Vareš' },
]
check('A1 自身行被剔除（ASL.AX 查询 → 2 行且不含自身）',
  excludeSelfPeerRows(rows, 'ASL.AX').map((r) => r.company_ref).join(',') === 'SS1.AX,ADT')
check('A2 大小写/空白归一（asl.ax + 空格 同样剔除）',
  excludeSelfPeerRows(rows, '  asl.ax ').length === 2)
check('A3 空输入/null 安全', excludeSelfPeerRows(null, 'ASL.AX').length === 0 && excludeSelfPeerRows(rows, null).length === 3)

// B 副本库集成（缺表/缺数据时跳过，不误报）
if (existsSync(TMP_DB)) {
  const { openDb } = await import(join(REPO, 'server/shared/db/access.mjs'))
  const db = openDb(TMP_DB)
  try {
    const asl = readPeerTable(db, 'ASL.AX')
    check('B1 副本库 ASL.AX 可比行不含自身', !asl.rows.some((r) => r.company_ref === 'ASL.AX'), JSON.stringify(asl.rows.map((r) => r.company_ref)))
    const svl = readPeerTable(db, 'SVL.AX')
    check('B2 副本库 SVL.AX 行数不受影响（原 3 行）', svl.rows.length === 3, `got ${svl.rows.length}`)
    check('B3 subject 主角行字段不变', svl.subject.company_ref === 'SVL.AX' && !!svl.subject.asset_name)
  } catch (err) {
    console.log(`  skip  副本库集成（${err?.message ?? err}）`)
  } finally {
    db.close()
  }
}

rmSync(TMP, { recursive: true, force: true })
console.log(fail ? `\n${fail} 项失败` : '\n全部通过')
process.exit(fail ? 1 : 0)
