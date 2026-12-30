/**
 * 本地账号凭证：随机 192 位密钥 + SHA-256 哈希校验。
 * - 创建：crypto.getRandomValues 生成真随机串（base64url，前缀 bl1_），只展示一次
 * - 校验：本地只保存凭证的 SHA-256 哈希，登录时哈希比对，永不保存明文
 * - 新账号先注册，换设备时先确认服务端记录存在。 */

import { emitAuthChanged, fetchAccountSettings } from './api.ts'

const STORAGE_KEY = 'blueline.auth'

export interface AuthRecord {
  /** 凭证的 SHA-256（hex） */
  hash: string
  createdAt: number
}

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 生成新凭证（明文只在此刻可见，务必复制保存）。 */
export function generateCredential(): string {
  const bytes = new Uint8Array(24) // 192 位熵
  crypto.getRandomValues(bytes)
  return `bl1_${base64UrlEncode(bytes)}`
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function loadAuth(): AuthRecord | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const rec = JSON.parse(raw)
    return typeof rec?.hash === 'string' && typeof rec?.createdAt === 'number' ? rec : null
  } catch {
    return null
  }
}

/** magic-link 签发的新凭证：保存其哈希并触发全局登录态事件（明文只由页面展示一次）。 */
export async function adoptCredential(credential: string): Promise<AuthRecord> {
  const rec: AuthRecord = { hash: await sha256Hex(credential), createdAt: Date.now() }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(rec))
  emitAuthChanged()
  return rec
}

export async function createAccount(): Promise<{ credential: string; record: AuthRecord }> {
  const credential = generateCredential()
  const response = await fetch('/api/account', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: credential }),
  })
  const out = await response.json()
  if (!response.ok || !out?.exists || out.accountHash !== await sha256Hex(credential)) {
    throw new Error('注册失败，请稍后重试。')
  }
  return { credential, record: await adoptCredential(credential) }
}

export async function restoreAccount(input: string): Promise<AuthRecord> {
  const value = input.trim()
  if (!/^bl1_[A-Za-z0-9_-]{16,200}$/.test(value)) throw new Error('凭证格式不正确')
  const hash = await sha256Hex(value)
  const saved = await fetchAccountSettings(hash)
  if (!saved?.exists || saved.accountHash !== hash) throw new Error('未找到该凭证对应的账号，请核对凭证或使用绑定邮箱找回。')
  return adoptCredential(value)
}

/** 只用于解锁已登录账号的设置。 */
export async function verifyCredential(credential: string): Promise<boolean> {
  const rec = loadAuth()
  if (!rec || !credential.trim()) return false
  return (await sha256Hex(credential.trim())) === rec.hash
}

export function clearAccount(): void {
  localStorage.removeItem(STORAGE_KEY)
  emitAuthChanged()
}
