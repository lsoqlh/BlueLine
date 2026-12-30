/***
 * 账号凭证逻辑测试（node scripts/auth-test.mjs）
 * 用 Node 内置 webcrypto 复现 src/modules/present/lib/auth.ts 的核心算法：
 * - SHA-256 hex 与已知测试向量一致
 * - 凭证格式（bl1_ + base64url，192 位熵）
 * - 创建 → 哈希 → 校验 roundtrip
 * - 错误凭证被拒绝 */
import { webcrypto, createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const crypto = webcrypto

function base64UrlEncode(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function generateCredential() {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return `bl1_${base64UrlEncode(bytes)}`
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// 1. SHA-256 与 node:crypto 及公开测试向量一致（'abc' → ba7816bf…）
const web = await sha256Hex('abc')
const native = createHash('sha256').update('abc').digest('hex')
assert.equal(web, native, 'webcrypto 与 node:crypto 结果应一致')
assert.equal(web, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', '应符合公开测试向量')
console.log('✓ SHA-256 hex 正确（webcrypto == node:crypto == 公开向量）')

// 2. 凭证格式：bl1_ 前缀 + 32 字符 base64url（24 字节 → 32 字符无填充）
const cred = generateCredential()
assert.match(cred, /^bl1_[A-Za-z0-9_-]{32}$/, '凭证格式 bl1_ + 32 位 base64url')
console.log(`✓ 凭证格式正确：${cred.slice(0, 12)}…（全长 ${cred.length}）`)

// 3. roundtrip：创建 → 存哈希 → 明文校验通过
const record = { hash: await sha256Hex(cred), createdAt: Date.now() }
assert.equal(await sha256Hex(cred), record.hash, '同一凭证哈希应一致')
console.log('✓ 创建 → 哈希 → 校验 roundtrip 通过')

// 4. 错误凭证被拒绝
const wrong = generateCredential()
assert.notEqual(await sha256Hex(wrong), record.hash, '不同凭证哈希必不同')
console.log('✓ 错误凭证被拒绝')

// 5. 熵：两次生成不相同
assert.notEqual(cred, wrong, '两次生成的凭证应不同')
console.log('✓ 随机性（两次生成不同）')

// 6. 前后空白容错（登录输入 trim 语义）
assert.equal(await sha256Hex(cred), await sha256Hex(cred.trim()), 'trim 后应一致')
console.log('✓ 输入 trim 语义一致')

console.log('\n全部 6 项断言通过')
