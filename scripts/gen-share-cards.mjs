// 逐专题分享卡（分发）：1200×630 PNG → dist/share/story-<id>.png。
// 只用本地 Chrome 渲染一张无外部资源的文字卡，不抓媒体图，不引入新依赖。
// 依赖顺序：vite build 之后、prerender-pages 之前（storySeo 会把 og:image 指到这里）。
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import puppeteer from 'puppeteer-core'
import { loadSiteData } from './lib/site-data.mjs'

const CHROME = process.env.BL_UI_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const OUT = join('dist', 'share')
const STAGE = join('dist', 'share.next')
const PREVIOUS = join('dist', 'share.previous')
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
rmSync(STAGE, { recursive: true, force: true })
rmSync(PREVIOUS, { recursive: true, force: true })
mkdirSync(STAGE, { recursive: true })

const data = loadSiteData()
const profile = mkdtempSync(join(tmpdir(), 'bl-share-'))
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox'],
  userDataDir: profile,
})
const page = await browser.newPage()
await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 })
const cards = []
try {
  for (const s of data.stories) {
    const size = s.title.length > 26 ? 58 : s.title.length > 18 ? 68 : 78
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      *{box-sizing:border-box}html,body{margin:0;width:1200px;height:630px;background:#f6f1e4;color:#201d16;
        font-family:"Songti SC","STSong","Noto Serif CJK SC","Source Han Serif SC",serif}
      .box{position:relative;width:1200px;height:630px;padding:54px 64px 44px;display:flex;flex-direction:column;justify-content:space-between;border-top:14px solid #201d16}
      .top{display:flex;justify-content:space-between;align-items:baseline;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:18px;letter-spacing:.08em;color:#5c5647}
      .brand{font-family:Georgia,"Times New Roman",serif;font-size:30px;letter-spacing:.14em;color:#201d16}
      .kicker{margin-top:34px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:17px;letter-spacing:.1em;color:#7a5e1c}
      h1{margin:12px 0 0;max-width:1030px;font-size:${size}px;line-height:1.18;font-weight:700;letter-spacing:-.01em;overflow-wrap:anywhere}
      .meta{margin-top:26px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:18px;color:#5c5647}
      .bottom{display:flex;justify-content:space-between;align-items:flex-end;border-top:1px solid #d9d0ba;padding-top:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:16px;color:#5c5647}
      .url{color:#2e4a6e}
    </style></head><body><main class="box">
      <div>
        <div class="top"><span class="brand">BLUELINE</span><span>专题追踪 · TRACKER</span></div>
        <div class="kicker">今天为什么值得看</div>
        <h1>${esc(s.title)}</h1>
        <p class="meta">${s.eventCount} 条事件 · ${esc(s.firstDate || '—')} — ${esc(s.lastDate || '—')}</p>
      </div>
      <div class="bottom"><span>战略商品情报 · 公开复盘账本</span><span class="url">example.com/story/${esc(s.id)}</span></div>
    </main></body></html>`
    await page.setContent(html, { waitUntil: 'load' })
    const file = `${s.id}.png`
    await page.screenshot({ path: join(STAGE, file), type: 'png' })
    cards.push({ id: s.id, file: `share/${file}`, bytes: 0 })
  }
  writeFileSync(join(STAGE, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), cards }, null, 2) + '\n')
  const hadPrevious = existsSync(OUT)
  if (hadPrevious) renameSync(OUT, PREVIOUS)
  try {
    renameSync(STAGE, OUT)
  } catch (error) {
    if (hadPrevious && !existsSync(OUT)) renameSync(PREVIOUS, OUT)
    throw error
  }
  rmSync(PREVIOUS, { recursive: true, force: true })
  console.log(`share cards -> dist/share（${cards.length} 张）`)
} finally {
  await page.close().catch(() => {})
  await browser.close().catch(() => {})
  rmSync(profile, { recursive: true, force: true })
  rmSync(STAGE, { recursive: true, force: true })
}
