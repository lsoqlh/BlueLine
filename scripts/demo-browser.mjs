// npm run test:demo -- --browser, with Chrome on the runner (or CHROME_PATH).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

export async function checkDemoBrowser(origin, home) {
  const executablePath = [
    process.env.CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome',
    '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(p => p && existsSync(p))
  assert.ok(executablePath, 'Set CHROME_PATH to your local Chrome or Chromium executable')
  const browser = await puppeteer.launch({
    executablePath, headless: true,
    args: process.env.GITHUB_ACTIONS ? ['--no-sandbox'] : [],
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(15000)
    const problems = []
    page.on('pageerror', e => problems.push(String(e)))
    page.on('console', msg => { if (msg.type() === 'error') problems.push(msg.text()) })
    page.on('response', res => { if (res.status() >= 400) problems.push(res.url()) })
    await page.setRequestInterception(true)
    page.on('request', request => {
      const u = new URL(request.url())
      if (u.protocol === 'data:') return request.continue()
      if (u.origin !== origin || request.method() !== 'GET' || u.pathname.startsWith('/api/analytics')) {
        problems.push(request.method() + ' ' + request.url())
        return request.abort()
      }
      // Every demo category has examples. Simulate an empty category for one UI state only.
      if (u.pathname === '/api/stories/overview' && u.searchParams.get('category') === 'commodity') {
        return request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
          ...home, stories: [], totals: { ...home.totals, matched: 0, displayed: 0 },
        }) })
      }
      return request.continue()
    })
    const visible = selector => page.waitForSelector(selector, { visible: true })
    async function open(path, selector) {
      await page.goto(origin + path, { waitUntil: 'domcontentloaded' })
      await visible('[data-demo]')
      await visible(selector)
      assert.ok(await page.evaluate(() => globalThis.document.body.scrollWidth <= globalThis.innerWidth), 'Overflow on ' + path)
    }
    await page.setViewport({ width: 390, height: 844 })
    await open('/', '[data-lead-title]')
    await visible('[data-lead-package] [data-latest-event-link][href="/event/demo-harbor-30"]')
    await visible('[data-lead-package] [data-major-block] a[href="/event/demo-harbor-29"]')
    await page.evaluate(() => {
      const buttons = globalThis.document.querySelectorAll('[aria-label="领域筛选"] button')
      Array.from(buttons).find(b => b.textContent.trim().startsWith('商品')).click()
    })
    await visible('[data-empty="empty"] button')
    await visible('[data-block="overview-controls"]')
    await page.click('[data-empty="empty"] button')
    await visible('[data-lead-title]')
    await page.click('[data-lead-title]')
    await visible('[data-shell="story"] [data-overview-segment="0"]')
    await page.focus('[data-overview-segment="0"]')
    await page.keyboard.press('ArrowRight')
    await page.waitForSelector('[data-overview-segment="1"]:focus')
    await page.keyboard.press('Enter')
    await visible('[data-overview-active="true"]')
    await page.click('[data-overview-clear]')
    await page.waitForSelector('[data-overview-active="true"]', { hidden: true })
    await page.click('[data-demo] a')
    await visible('[data-block="source-quote"]')
    await visible('a[href$="/article/demo-harbor-29"]')
    assert.match(await page.$eval('[data-shell="event"]', el => el.innerText), /已更正/)

    await page.setViewport({ width: 1280, height: 840 })
    await open('/', '[data-lead-title]')
    await page.click('[data-lead-package] a[href$="#timeline"]')
    await page.waitForFunction(() => {
      const strip = globalThis.document.querySelector('[data-history-strip]')
      return strip && strip.getBoundingClientRect().top >= 0 && strip.getBoundingClientRect().top < globalThis.innerHeight
    })
    await page.click('nav[aria-label="本页章节"] button[aria-label="回到顶部"]')
    await page.waitForFunction(() => globalThis.scrollY === 0)
    await open('/forecast', '[data-scenario-expand]')
    await page.click('[data-scenario-expand]')
    await visible('[data-forecast-detail] a[href^="/event/"]')
    await page.click('[data-forecast-view="history"]')
    await visible('[data-history-item] [data-scenario-expand]')
    await page.click('[data-history-item] [data-scenario-expand]')
    await visible('[data-history-item] [data-forecast-detail]')
    assert.match(await page.$eval('[data-history-item] [data-forecast-detail]', el => el.innerText), /人工核对/)
    await open('/today', '[data-top-news-link]')
    await visible('[aria-label="临近日程"] [role="listitem"]')
    await open('/news', '#root a[href^="/event/"]')
    await page.click('#root a[href^="/event/"]')
    await visible('[data-shell="event"] [data-block="source-quote"]')
    assert.equal(await page.evaluate(() => globalThis.localStorage.length), 0)
    assert.deepEqual(problems, [])
    console.log('PASS demo browser: latest / major, empty filter reset, timeline keyboard zoom, sources, review and news')
  } finally {
    await browser.close()
  }
}
