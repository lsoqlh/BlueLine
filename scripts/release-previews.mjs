// Render only the local synthetic demo, with real components and bundled fonts.
// Run with CHROME_PATH set if Chrome is installed outside the standard locations.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'
import { startDemo } from './demo.mjs'

const executablePath = [
  process.env.CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome',
  '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p))
if (!executablePath) throw new Error('Set CHROME_PATH to a Chrome executable.')
const temp = mkdtempSync(join(tmpdir(), 'bl-previews-'))
const output = process.env.BL_PREVIEW_DIR || '.'
const docs = join(output, 'docs', 'assets')
mkdirSync(docs, { recursive: true })
mkdirSync(join(output, 'public'), { recursive: true })
const demo = await startDemo()
let browser
try {
  browser = await puppeteer.launch({ executablePath, headless: true,
    args: process.env.GITHUB_ACTIONS ? ['--no-sandbox'] : [] })
  const page = await browser.newPage()
  await page.emulateMediaFeatures([{name:'prefers-reduced-motion',value:'reduce'}])
  await page.setRequestInterception(true)
  page.on('request', req => {
    const u = new URL(req.url())
    if (u.origin === demo.url || u.protocol === 'data:') return req.continue()
    return req.abort()
  })
  const desktop = { width:1280, height:900, deviceScaleFactor:1 }
  const mobile = { width:390, height:844, deviceScaleFactor:1 }
  const ready = async () => {
    await page.evaluate(async () => {
      await globalThis.document.fonts.ready
      await new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)))
    })
  }
  async function capture(name, route, selector, viewport, frame) {
    await page.setViewport(viewport)
    await page.goto(demo.url + route, { waitUntil:'networkidle0' })
    await page.waitForSelector(selector, { visible:true })
    await ready()
    if (route.startsWith('/story/')) {
      // Include the interactive timeline itself in both wide and phone captures.
      await page.$eval('#timeline', node => node.scrollIntoView({ block:'start', behavior:'instant' }))
      await ready()
    }
    const width = await page.evaluate(() => globalThis.document.documentElement.scrollWidth)
    if (width > viewport.width) throw new Error(`Horizontal overflow on ${route} (${width}px)`)
    const path = join(docs, `screenshot-${name}.png`)
    await page.screenshot({ path })
    if (frame !== undefined) copyFileSync(path, join(temp, `frame-${frame}.png`))
  }
  await capture('home', '/', '[data-lead-title]', desktop, 1)
  await capture('story', '/story/demo-harbor', '[data-overview-segment]', desktop, 2)
  await capture('event', '/event/demo-harbor-29', '[data-block="source-quote"]', desktop, 3)
  await capture('mobile', '/story/demo-harbor', '[data-overview-segment]', mobile)

  execFileSync('ffmpeg', ['-loglevel','error','-y','-framerate','1/3','-start_number','1',
    '-i',join(temp,'frame-%d.png'), '-filter_complex',
    '[0:v]scale=896:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer',
    '-loop','0', '-final_delay','300',join(docs,'demo.gif')], { stdio:'inherit' })

  // No deployment-specific host, counts or dates on the generic share card.
  const card = await browser.newPage()
  await card.setViewport({ width:1200, height:630 })
  await card.setContent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <style>
      *{box-sizing:border-box}body{background:#f6f1e4;color:#201d16;margin:0;padding:60px 76px;
        font:30px "Noto Sans CJK SC","PingFang SC",sans-serif}
      header,footer{display:flex;align-items:baseline;justify-content:space-between;color:#2e4a6e}
      header{padding-bottom:28px;border-bottom:3px solid #201d16}
      b{font:bold 60px Georgia,"Liberation Serif",serif;letter-spacing:-2px}
      header span{font:21px monospace;letter-spacing:.14em}
      h1{font:700 78px "Noto Serif CJK SC","Songti SC",serif;margin:61px 0 20px}
      p{margin:0;color:#5c5647;letter-spacing:.075em}
      footer{margin-top:91px;border-top:4px solid #2e4a6e;padding-top:23px;font-size:25px}
      footer span{position:relative}
      footer span:before{content:'';position:absolute;width:19px;height:19px;border-radius:50%;
        background:#2e4a6e;top:-35px;left:calc(50% - 9px);box-shadow:0 0 0 6px #f6f1e4}
      footer span:last-child:before{background:#7a5e1c}
    </style>
    <header><b>Blue Line</b><span>NEWS HISTORY</span></header>
    <h1>一件事，后来怎样了？</h1>
    <p>沿时间线阅读财经新闻，核对来源与更正。</p>
    <footer><span>专题</span><span>事件</span><span>来源</span><span>复盘</span></footer></html>`)
  await card.evaluate(() => globalThis.document.fonts.ready)
  await card.screenshot({ path:join(output, 'public', 'og-default.png') })
} finally {
  await browser?.close()
  await demo.close()
  rmSync(temp, { recursive:true, force:true })
}
