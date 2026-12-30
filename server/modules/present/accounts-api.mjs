// 服务端账号表与账号设置 API（留存闭环）。
//
// 设计边界（不要越界）：
//   · 账号 = 本地生成的 `bl1_` 凭证；服务端**只存它的 SHA-256**（accounts.account_hash），
//     绝不存明文、绝不回显凭证。凭证本身就是 bearer token，客户端本地也只持久化哈希
//     （src/modules/present/lib/auth.ts 的不变量）。**PUT 写设置**要求请求方出示明文凭证（改邮箱/偏好
//     不能只凭浏览器里可被同源脚本读到的哈希放行）；**GET 读设置**接受 64-hex 哈希
//     （与 watchlists 同款 bearer），避免页面为了读设置而把明文塞进任何 storage。
//   · prefs 只认两个布尔开关（dueReminders / weeklyDigest），未知键忽略——避免客户端
//     把任意 JSON 塞进账号表。
//   · 邮箱是**可选** PII：空串/null 都表示清除；格式校验用简单 RFC5322 子集，不追求
//     完整语法（本地域、引号地址等高级形态一律不收）。
//
// 表由 ensureAccountsTable 懒建（幂等）。放在 handler 里而不是 openDb 迁移里，是为了
// 不把"账号"耦合进内容库的建表路径；第一次访问 /api/account 时建表即可。

import { createHash } from 'node:crypto'

export const ACCOUNT_PREFIX = 'bl1_'
export const PREFS_DEFAULT = Object.freeze({ dueReminders: true, weeklyDigest: false })
export const FOLLOWS_MAX = 200
const FOLLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// 生成侧 = bl1_ + 32 个 base64url 字符；这里放宽到 16~200，兼容测试凭证/未来熵调整。
const CREDENTIAL_RE = /^bl1_[A-Za-z0-9_-]{16,200}$/
const ACCOUNT_HASH_RE = /^[a-f0-9]{64}$/
const MAX_EMAIL_LEN = 254
const LOCAL_PART_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const DOMAIN_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

/** 严格凭证校验：只接受 bl1_ 明文凭证。返回 64-hex 账号哈希或 null。 */
export function accountHashFromCredential(raw) {
  const credential = String(raw ?? '').trim()
  if (!CREDENTIAL_RE.test(credential)) return null
  return sha256Hex(credential)
}

/** 宽松账号键：接受 bl1_ 明文（哈希）或已经是 64-hex 的账号哈希（只读端点用）。 */
export function accountHashFromAny(raw) {
  const value = String(raw ?? '').trim()
  if (ACCOUNT_HASH_RE.test(value)) return value
  return accountHashFromCredential(value)
}

export function ensureAccountsTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS accounts (
    account_hash TEXT PRIMARY KEY,
    email        TEXT,
    prefs        TEXT NOT NULL DEFAULT '{"dueReminders":true,"weeklyDigest":false}',
    follows      TEXT NOT NULL DEFAULT '[]',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  )`)
  // 迁移：follows 是追加的列；已存在的 accounts 表（早期 /线上）懒补。
  try {
    const cols = db.prepare(`PRAGMA table_info(accounts)`).all().map((c) => c.name)
    if (!cols.includes('follows')) db.exec(`ALTER TABLE accounts ADD COLUMN follows TEXT NOT NULL DEFAULT '[]'`)
  } catch { /* 建表失败会在后续语句暴露，不在这里吞成假成功 */ }
  // 一次性 magic-link 令牌：只存 token 的 SHA-256，不存明文；15 分钟过期。
  db.exec(`CREATE TABLE IF NOT EXISTS account_magic_tokens (
    token_hash   TEXT PRIMARY KEY,
    account_hash TEXT NOT NULL,
    expires_at   INTEGER NOT NULL,
    used_at      TEXT,
    created_at   TEXT NOT NULL
  )`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_account_magic_account ON account_magic_tokens(account_hash)`)
}

/** 宽松解析库里的 prefs（损坏/旧值回退默认，不让一次坏 JSON 挡住整条账号）。 */
export function parsePrefs(raw, base = PREFS_DEFAULT) {
  let parsed
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return { ...base } }
  return normalizePrefs(parsed, base) ?? { ...base }
}

/** 只提取两个已知布尔键；input 不是对象时返回 null（PUT 用 400 拒绝）。 */
export function normalizePrefs(input, base = PREFS_DEFAULT) {
  const out = { ...base }
  if (input === undefined) return out
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  if (typeof input.dueReminders === 'boolean') out.dueReminders = input.dueReminders
  if (typeof input.weeklyDigest === 'boolean') out.weeklyDigest = input.weeklyDigest
  return out
}

/**
 * 关注专题同步（补闭环）：follows 原先只在本机 localStorage，服务端没有，
 * 导致"专题的到期预测"提醒不到。服务端只存 story id 字符串数组（不是凭证），用于
 * reminders/digest 的 story 集合 = follows ∪ watchlists 推导出的个股 story。
 * 限制 200 个、只收安全字符、去重；null 表示清空，undefined 表示保留旧值。
 */
export function normalizeFollows(input, base = []) {
  if (input === undefined) return [...base]
  if (input === null) return []
  if (!Array.isArray(input)) return null
  const out = []
  const seen = new Set()
  for (const raw of input) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || !FOLLOW_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= FOLLOWS_MAX) break
  }
  return out
}

export function parseFollows(raw, base = []) {
  let parsed
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return [...base] }
  return normalizeFollows(parsed, base) ?? [...base]
}

/**
 * 简单 RFC5322 子集：local@domain.tld，无空白/连续点，域标签不以上下划线/连字符开头或结尾。
 */
export function validateEmail(value) {
  if (value === null || value === undefined || value === '') return { ok: true, email: null }
  if (typeof value !== 'string') return { ok: false, error: '邮箱必须是字符串' }
  const email = value.trim()
  if (!email) return { ok: true, email: null }
  if (email.length > MAX_EMAIL_LEN) return { ok: false, error: `邮箱过长（上限 ${MAX_EMAIL_LEN} 字符）` }
  const at = email.lastIndexOf('@')
  if (at <= 0 || at === email.length - 1 || email.indexOf('@') !== at) {
    return { ok: false, error: '邮箱格式不正确（需要 local@domain.tld）' }
  }
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  if (local.length > 64) return { ok: false, error: '邮箱 local part 过长（上限 64 字符）' }
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..') || !LOCAL_PART_RE.test(local)) {
    return { ok: false, error: '邮箱 local part 含非法字符' }
  }
  if (domain.length > 253 || !DOMAIN_RE.test(domain)) {
    return { ok: false, error: '邮箱域名格式不正确' }
  }
  return { ok: true, email }
}

function accountView(row, hash) {
  const email = typeof row?.email === 'string' && row.email.trim() ? row.email.trim() : null
  return {
    accountHash: hash,
    email,
    prefs: parsePrefs(row?.prefs),
    follows: parseFollows(row?.follows),
    hasEmail: Boolean(email),
    // exists=false 表示"这个账号还没有设置行"（GET 仍返回默认偏好，前端可直接渲染表单）。
    exists: Boolean(row),
    updatedAt: row?.updated_at ?? null,
  }
}

/** 按凭证明文读账号；凭证非法返回 null。 */
export function getAccountByCredential(db, rawCredential) {
  const hash = accountHashFromCredential(rawCredential)
  if (!hash) return null
  ensureAccountsTable(db)
  const row = db.prepare(`SELECT account_hash, email, prefs, follows, updated_at FROM accounts WHERE account_hash=?`).get(hash)
  return accountView(row, hash)
}

/**
 * 按明文凭证 upsert。返回 { ok, value } 或 { ok:false, status, error, code }。
 * email 缺省 = 保留旧值；email=null/'' = 清除。prefs 缺省 = 保留旧值。
 */
export function putAccount(db, body = {}) {
  // 先获取写锁，再比较客户端读到的版本，防止跨进程先读后写丢失关注。
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT account_sync' : 'BEGIN IMMEDIATE')
  try {
    const result = saveAccount(db, body)
    db.exec(nested ? 'RELEASE account_sync' : 'COMMIT')
    return result
  } catch (err) {
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO account_sync; RELEASE account_sync' : 'ROLLBACK')
    throw err
  }
}

function saveAccount(db, body) {
  const rawAccount = String(body?.account ?? '').trim()
  let hash = accountHashFromCredential(rawAccount)
  // follows 同步的窄例外：浏览器持久登录态只有哈希、没有明文凭证，
  // 但 follows 本身不是 PII/密钥，且哈希已经是 watchlists 的既有 bearer。因此允许
  // **只带 account+follows** 的请求用 64-hex 账号哈希（不能改 email/prefs）；
  // 邮箱/偏好等敏感写入仍必须出示 bl1_ 明文凭证（见下面 hasOwnProperty 分支）。
  if (!hash && ACCOUNT_HASH_RE.test(rawAccount)) {
    const keys = Object.keys(body ?? {})
    const followsOnly = Object.prototype.hasOwnProperty.call(body, 'follows')
      && keys.every((key) => key === 'account' || key === 'follows' || key === 'expectedUpdatedAt')
    if (followsOnly) hash = rawAccount
  }
  if (!hash) {
    return { ok: false, status: 400, code: 'ACCOUNT_INVALID', error: '账号格式不正确：需要 bl1_ 前缀的本地凭证（16–200 字符）' }
  }
  ensureAccountsTable(db)
  const row = db.prepare(`SELECT account_hash, email, prefs, follows, updated_at FROM accounts WHERE account_hash=?`).get(hash)

  if (Object.hasOwn(body, 'expectedUpdatedAt') && body.expectedUpdatedAt !== (row?.updated_at ?? null)) {
    return { ok: false, status: 409, code: 'ACCOUNT_CONFLICT', error: '关注已在其他设备更新，请重新同步' }
  }
  let email = typeof row?.email === 'string' && row.email.trim() ? row.email.trim() : null
  if (Object.prototype.hasOwnProperty.call(body, 'email')) {
    const checked = validateEmail(body.email)
    if (!checked.ok) return { ok: false, status: 400, code: 'EMAIL_INVALID', error: checked.error }
    email = checked.email
  }

  let prefs = parsePrefs(row?.prefs)
  if (Object.prototype.hasOwnProperty.call(body, 'prefs')) {
    if (body.prefs === null) {
      prefs = { ...PREFS_DEFAULT }
    } else {
      const next = normalizePrefs(body.prefs, prefs)
      if (!next) return { ok: false, status: 400, code: 'PREFS_INVALID', error: 'prefs 必须是对象（dueReminders/weeklyDigest 为布尔）' }
      prefs = next
    }
  }

  let follows = parseFollows(row?.follows)
  if (Object.prototype.hasOwnProperty.call(body, 'follows')) {
    const next = normalizeFollows(body.follows, follows)
    if (!next) return { ok: false, status: 400, code: 'FOLLOWS_INVALID', error: 'follows 必须是 story id 字符串数组' }
    follows = next
  }

  const nowIso = new Date(Math.max(Date.now(), (Date.parse(row?.updated_at) || 0) + 1)).toISOString()
  // 只覆盖请求里显式出现的字段：follows 同步（前端 debounce）与账号设置保存可能并发，
  // 无条件写回会把对方刚写的列覆盖掉。CASE WHEN + hasX 让每次 PUT 成为字段级更新。
  const hasEmail = Object.prototype.hasOwnProperty.call(body, 'email')
  const hasPrefs = Object.prototype.hasOwnProperty.call(body, 'prefs')
  const hasFollows = Object.prototype.hasOwnProperty.call(body, 'follows')
  db.prepare(`INSERT INTO accounts (account_hash, email, prefs, follows, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_hash) DO UPDATE SET
      email=CASE WHEN ? THEN excluded.email ELSE accounts.email END,
      prefs=CASE WHEN ? THEN excluded.prefs ELSE accounts.prefs END,
      follows=CASE WHEN ? THEN excluded.follows ELSE accounts.follows END,
      updated_at=excluded.updated_at`)
    .run(hash, email, JSON.stringify(prefs), JSON.stringify(follows), nowIso, nowIso,
      hasEmail ? 1 : 0, hasPrefs ? 1 : 0, hasFollows ? 1 : 0)

  const saved = db.prepare(`SELECT account_hash, email, prefs, follows, updated_at FROM accounts WHERE account_hash=?`).get(hash)
  return { ok: true, value: accountView(saved, hash) }
}

/**
 * HTTP handler：GET /api/account?account=<bl1_...> / PUT /api/account {account,email?,prefs?}。
 * 依赖注入 db/readBody/send，避免叶子模块反向 import index.mjs（index 是启动入口，不能成环）。
 */
export async function handleAccount(req, res, url, { db, readBody, send }) {
  try {
    if (req.method === 'GET') {
      const raw = req.headers?.['x-bl-account'] ?? url.searchParams.get('account')
      // 读路径接受 bl1_ 明文或 64-hex 哈希：前端只持久化哈希，读设置不应逼它存明文。
      const hash = accountHashFromAny(raw)
      if (!hash) {
        return send(res, 400, { error: '账号格式不正确：需要 bl1_ 凭证或 64-hex 账号哈希', code: 'ACCOUNT_INVALID' })
      }
      ensureAccountsTable(db)
      const row = db.prepare(`SELECT account_hash, email, prefs, follows, updated_at FROM accounts WHERE account_hash=?`).get(hash)
      return send(res, 200, accountView(row, hash), { 'Cache-Control': 'private, no-store' })
    }
    if (req.method === 'PUT') {
      const body = await readBody(req)
      const result = putAccount(db, body)
      if (!result.ok) return send(res, result.status ?? 400, { error: result.error, code: result.code })
      return send(res, 200, { ok: true, ...result.value }, { 'Cache-Control': 'private, no-store' })
    }
    return send(res, 405, { error: '请求方法不被允许', code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, PUT' })
  } catch (err) {
    const status = Number(err?.statusCode) || 500
    if (status >= 500) console.error('[account] request failed', err?.message ?? err)
    const error = status === 413 ? '请求体过大' : status === 400 ? '请求体不是合法 JSON' : '账号服务暂不可用'
    return send(res, status, { error, code: err?.code ?? 'ACCOUNT_UNAVAILABLE' })
  }
}
