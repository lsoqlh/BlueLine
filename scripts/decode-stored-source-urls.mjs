#!/usr/bin/env node
// 存量修复：把 sources 表里的 Google News 跳转链接批量解码成直达原文。
// 根因：检索层 gnewsArticles 之前没解码（已修），导致 1320 条信源存的是
// news.google.com/rss/articles/... obfuscated token，用户点开是聚合页，且
// fillSourceUrls 会把 token 错贴到别的事件（张冠李戴）。
//
// 幂等：已解码的 URL（非 news.google.com）跳过；解码失败的保留原样（下次再试）。
// 用法
// node scripts/decode-stored-source-urls.mjs # dry-run 看有多少待解码
// node scripts/decode-stored-source-urls.mjs --yes # 执行解码
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { resolveGoogleNewsUrl } from '../server/modules/collect/quotes.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

const rows = db.prepare(`SELECT id, url FROM sources WHERE url LIKE '%news.google.com%'`).all()
console.log(`待解码的信源 URL：${rows.length} 条`)

if (!yes) {
  console.log('dry-run：加 --yes 执行解码。')
  db.close()
  process.exit(0)
}

let decoded = 0, failed = 0
const BATCH = 8 // 并发解码（有 gnewsResolveCache，重复 URL 只解一次）
for (let i = 0; i < rows.length; i += BATCH) {
  const batch = rows.slice(i, i + BATCH)
  await Promise.all(batch.map(async (row) => {
    try {
      const resolved = await resolveGoogleNewsUrl(row.url)
      if (resolved !== row.url && !resolved.includes('news.google.com')) {
        db.prepare(`UPDATE sources SET url=? WHERE id=?`).run(resolved, row.id)
        decoded++
      } else {
        failed++
      }
    } catch {
      failed++
    }
  }))
  if ((i / BATCH) % 10 === 0) console.log(`进度 ${Math.min(i + BATCH, rows.length)}/${rows.length}（解码 ${decoded}，失败/保留 ${failed}）`)
}

// 更新 savedAt 让 ETag 失效（信源 URL 变了，前端要重新拉）
try { db.prepare(`UPDATE state_info SET value=? WHERE key='savedAt'`).run(new Date().toISOString()) } catch {}

console.log(`\n完成：解码 ${decoded} 条 → 直达原文，${failed} 条保持原样（解码失败，下次可再试）`)
db.close()
