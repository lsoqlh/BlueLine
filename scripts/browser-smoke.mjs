// Both production bundles run with local assets and deterministic API responses.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, extname, resolve, sep } from 'node:path'
import puppeteer from 'puppeteer-core'

const executablePath = [process.env.CHROME_PATH, process.env.CHROME_BIN,
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p))
if (!executablePath) throw new Error('Set CHROME_PATH to a local Chrome or Chromium executable')
const browser = await puppeteer.launch({ headless:true, executablePath, args: process.env.GITHUB_ACTIONS ? ['--no-sandbox'] : [] })
const work = mkdtempSync(join(tmpdir(),'blueline-browser-'))
const side = {hit:0,miss:0,pending:0,partial:0,unverifiable:0}
const ledger = {n:0,hits:0,misses:0,rate:null,...side,event:side,price:side}
const date = '2026-12-24'
const stories = ['Alpha','Beta'].map((id,i)=>({
  id,title:id+' fixture',category:i?'macro':'topic',categoryLabel:id,
  judgment:null,judgmentFrom:null,judgmentDate:null,judgmentEventId:null,
  density:Array(27).fill(0),weekCount:1,recentCount90:1,latestEventDate:date,
  latestMajor:null,latestEvent:{id:'event'+i,title:id+' event',date,major:false},tickers:[],ledger,
}))
const overview = { stories, generatedAt:date+'T04:00:00Z', sort:[],
  totals:{stories:2,active:2,displayed:2,limit:20,offset:0,matched:2,
    byCategory:{commodity:0,index:0,macro:1,topic:1}},
  window:{densityFrom:'2024-10-01',densityTo:date,densityMonths:27,densityAsOf:date,activeDays:90,
    activeSince:'2026-09-25',weekFrom:'2026-12-21',weekTo:date,timezone:'Asia/Shanghai'} }
const origin = 'https://blueline.invalid'
const mime = {'.js':'text/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.svg':'image/svg+xml'}
try {
  for (const mode of ['macro','full']) {
    const dir = join(work,mode)
    const run = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',['run','build','--','--outDir',dir],{
      env:{...process.env,VITE_PRODUCT_MODE:mode},stdio:'inherit',
    })
    assert.equal(run.status,0,mode + ' production build failed')
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror',e=>{ errors.push(String(e)); console.error(e) })
    await page.setViewport({width:mode==='macro'?390:1280,height:844})
    await page.setRequestInterception(true)
    page.on('request', req => {
      const url = new URL(req.url())
      if (url.origin !== origin) return req.abort()
      if (url.pathname.startsWith('/api/')) {
        let data = {}
        if (url.pathname === '/api/stories/overview') {
          const category = url.searchParams.get('category') || 'all'
          const shown = category === 'all' ? stories : stories.filter(s => s.category === category)
          data = {
            ...overview,
            stories: shown,
            totals: { ...overview.totals, displayed: shown.length, matched: shown.length },
          }
        }
        return req.respond({status:200,contentType:'application/json',body:JSON.stringify(data)})
      }
      const path = resolve(dir, '.' + (url.pathname === '/' ? '/index.html' : url.pathname))
      if (!path.startsWith(dir+sep) || !existsSync(path)) return req.respond({status:404})
      return req.respond({status:200,contentType:mime[extname(path)] ?? 'application/octet-stream',body:readFileSync(path)})
    })
    await page.goto(origin+'/',{waitUntil:'domcontentloaded'})
    // 首页已改成服务端分页 + chips（原选择器是旧版客户端筛选的 select）。
    await page.waitForSelector('[data-block="overview-controls"]',{visible:true,timeout:15000})
    const clickChip = label => page.evaluate((text) => {
      const group = globalThis.document.querySelector('[aria-label="领域筛选"]')
      const button = [...(group?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim().startsWith(text))
      if (!button) throw new Error('filter chip not found: ' + text)
      button.click()
    }, label)
    await clickChip('宏观')
    await page.waitForFunction("document.body.innerText.includes('Beta fixture') && !document.body.innerText.includes('Alpha fixture')")
    await clickChip('全部')
    await page.waitForFunction("document.body.innerText.includes('Alpha fixture') && document.body.innerText.includes('Beta fixture')")
    assert.deepEqual(errors,[])
    await page.close()
    console.log('PASS production bundle, single match and filter reset',mode)
  }
} finally {
  await browser.close()
  rmSync(work,{recursive:true,force:true})
}
