#!/usr/bin/env node
// 专题封面广告图回退（一次性）：存量 story.image_url 是广告域（itc.cn 等）时
// 用 preferredStoryImage 从事件里重选一张非广告图回写。封面选择逻辑（preferredStoryImage）
// 已修，但存量 image_url 列里的旧广告图需要显式回退，否则要等下次 sweep 才自然修复。
//
// 用法
// node scripts/fix-story-covers.mjs # dry-run 预览
// node scripts/fix-story-covers.mjs --yes # 执行（先备份）
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync } from 'node:fs'
import { DB_FILE } from '../server/shared/state-store.mjs'
import { preferredStoryImage, isAdImageHost, usableImage } from '../server/modules/process/util.mjs'

const yes = process.argv.includes('--yes')
const noBackup = process.argv.includes('--no-backup')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA busy_timeout=15000;')

if (yes && !noBackup) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bak = `${DB_FILE}.bak-covers-${stamp}`
  copyFileSync(DB_FILE, bak)
  console.log(`[backup] blueline.sqlite → ${bak.split('/').pop()}`)
}

// 广告封面的 story
const stories = db.prepare('SELECT id, title, image_url FROM stories WHERE image_url IS NOT NULL').all()
  .filter((s) => isAdImageHost(s.image_url))

console.log(`广告封面专题 ${stories.length} 个`)
const eventsByStory = new Map()
if (stories.length) {
  const ids = stories.map((s) => `'${s.id}'`).join(',')
  for (const r of db.prepare(`
    SELECT se.story_id, e.date, e.major, e.image_url
    FROM story_events se JOIN events e ON e.id = se.event_id
    WHERE se.story_id IN (${ids}) AND e.image_url IS NOT NULL`).all()) {
    if (!eventsByStory.has(r.story_id)) eventsByStory.set(r.story_id, [])
    eventsByStory.get(r.story_id).push({ date: r.date, major: !!r.major, imageUrl: r.image_url })
  }
}

const upd = db.prepare('UPDATE stories SET image_url=?, updated_at=? WHERE id=?')
let fixed = 0
for (const s of stories) {
  const evs = eventsByStory.get(s.id) ?? []
  const newImg = preferredStoryImage(evs, null)
  if (!newImg || newImg === s.image_url) {
    console.log(`  跳过 ${s.id}：无可回退图（${s.image_url.slice(0, 50)}）`)
    continue
  }
  console.log(`  ${s.id}: ${s.image_url.slice(0, 44)} → ${newImg.slice(0, 44)}`)
  if (yes) { upd.run(newImg, new Date().toISOString(), s.id); fixed++ }
}

console.log(yes ? `\n已回退 ${fixed}/${stories.length} 个封面` : '\ndry-run（加 --yes 执行）')
