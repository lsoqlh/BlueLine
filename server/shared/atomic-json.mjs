// 小型 JSON 台账：只有文件不存在才允许采用默认进度；损坏必须显式报错。
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

let sequence = 0

export function readJsonLedger(filePath, defaults = {}) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (err) {
    if (err?.code === 'ENOENT') return { ...defaults }
    const wrapped = new Error(`JSON 台账不可读或已损坏：${err?.message ?? err}`, { cause: err })
    wrapped.code = 'JSON_LEDGER_INVALID'
    throw wrapped
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON 台账顶层必须是对象')
    err.code = 'JSON_LEDGER_INVALID'
    throw err
  }
  return { ...defaults, ...parsed }
}

export function writeJsonLedgerAtomic(filePath, value) {
  // 同目录临时文件保证 rename 不跨文件系统；wx + 序号避免进程内/多进程临时名碰撞。
  const tempPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.${sequence++}.tmp`
  const text = JSON.stringify(value)
  let fd = null
  try {
    fd = openSync(tempPath, 'wx', 0o600)
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tempPath, filePath)
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* 保留原始异常 */ }
    }
    try { unlinkSync(tempPath) } catch (err) { if (err?.code !== 'ENOENT') { /* 清理失败不掩盖原始异常 */ } }
  }
}
