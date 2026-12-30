// ci-exempt: 需本机 3000 活服务与 Chrome，实时浏览器校验由 npm run test:web 单独执行
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const BASE = process.env.BL_REVIEW_BASE ?? 'http://127.0.0.1:3000'
const OUT = path.resolve('.review-tmp/deep-review-2026-10-24')
const CHROME = process.env.BL_UI_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const profile = path.join(OUT, 'chrome-profile-web-review')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const checks = []
let browser
let sampleEventId = ''

fs.rmSync(profile, { recursive: true, force: true })
fs.mkdirSync(profile, { recursive: true })

function save() {
  const summary = {
    checkedAt: new Date().toISOString(),
    base: BASE,
    total: checks.length,
    passed: checks.filter((c) => c.ok).length,
    failed: checks.filter((c) => !c.ok).length,
  }
  fs.writeFileSync(path.join(OUT, 'web-review-results.json'), JSON.stringify({ summary, checks }, null, 2))
}

async function run(id, fn) {
  const startedAt = Date.now()
  try {
    const details = await fn()
    checks.push({ id, ok: true, ms: Date.now() - startedAt, details })
    console.log(`PASS ${id} (${Date.now() - startedAt}ms)`)
  } catch (error) {
    const detail = String(error?.stack ?? error)
    checks.push({ id, ok: false, ms: Date.now() - startedAt, error: detail })
    console.error(`FAIL ${id}: ${detail}`)
  }
  save()
}

async function makePage(width = 390, height = 844) {
  const page = await browser.newPage()
  page.setDefaultTimeout(25_000)
  await page.setViewport({ width, height, deviceScaleFactor: 1 })
  await page.evaluateOnNewDocument(() => {
    try { localStorage.setItem('blueline.consent.analytics', 'denied') } catch {}
  })
  return page
}

async function goto(page, route) {
  const response = await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded', timeout: 35_000 })
  assert(response, `No response for ${route}`)
  assert(response.status() < 400, `${route} returned HTTP ${response.status()}`)
  await page.waitForFunction(() => document.body.innerText.trim().length > 100, { timeout: 25_000 })
  await sleep(350)
}

async function clickExact(page, label, scope = '') {
  const found = await page.evaluate(({ label: wanted, scope: rootSelector }) => {
    document.querySelectorAll('[data-review-click]').forEach((el) => el.removeAttribute('data-review-click'))
    const root = rootSelector ? document.querySelector(rootSelector) : document
    if (!root) return false
    const el = [...root.querySelectorAll('button, a')].find((node) => (node.innerText || '').trim() === wanted)
    if (!el) return false
    el.setAttribute('data-review-click', '1')
    return true
  }, { label, scope })
  assert(found, `Missing click target: ${label}`)
  await page.click('[data-review-click="1"]')
}

async function openSearch(page) {
  await clickExact(page, '搜索')
  await page.waitForSelector('[role="dialog"] input[type="search"]')
}

async function setQuery(page, query) {
  await page.evaluate(() => {
    const input = document.querySelector('[role="dialog"] input[type="search"]')
    input.focus()
    input.select()
  })
  await page.keyboard.type(query)
}

async function searchTitles(page) {
  return page.evaluate(() => [...document.querySelectorAll('[role="dialog"] ul a > div:first-child')].map((el) => el.innerText))
}

async function waitSearchCount(page, count) {
  await page.waitForFunction((n) => document.querySelector('[role="dialog"]')?.innerText.includes(`已显示 ${n} 条结果`), { timeout: 12_000 }, count)
}

async function modalSnapshot(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const active = document.activeElement
    const panel = dialog?.getBoundingClientRect()
    const namedBy = dialog?.getAttribute('aria-labelledby')
    const accessibleName = dialog?.getAttribute('aria-label') || (namedBy ? document.getElementById(namedBy)?.textContent?.trim() : '')
    const fields = dialog ? [...dialog.querySelectorAll('input, textarea')].filter((el) => el.offsetParent !== null).map((el) => {
      const labels = el.labels ? [...el.labels].map((label) => label.textContent.trim()).join(' ') : ''
      return {
        id: el.id,
        tag: el.tagName,
        name: el.getAttribute('aria-label') || labels,
        labelTexts: el.labels ? [...el.labels].map((label) => label.textContent.trim()) : [],
      }
    }) : []
    return {
      open: Boolean(dialog),
      modal: dialog?.getAttribute('aria-modal'),
      accessibleName,
      activeInside: Boolean(dialog?.contains(active)),
      activeTag: active?.tagName,
      activeType: active?.getAttribute('type'),
      activeText: (active?.innerText || '').trim(),
      bodyOverflow: document.body.style.overflow,
      panel: panel ? { top: panel.top, bottom: panel.bottom, left: panel.left, right: panel.right, viewportW: innerWidth, viewportH: innerHeight } : null,
      fields,
    }
  })
}

async function exerciseModal(page, type, triggerLabel, viewport) {
  const triggerId = `${type}-${viewport.width}`
  const found = await page.evaluate(({ triggerLabel: label, triggerId: id }) => {
    const trigger = [...document.querySelectorAll('button')].find((el) => el.innerText.trim() === label)
    if (!trigger) return false
    trigger.setAttribute('data-review-trigger', id)
    return true
  }, { triggerLabel, triggerId })
  assert(found, `${type}: missing trigger ${triggerLabel}`)
  const trigger = `[data-review-trigger="${triggerId}"]`
  await page.focus(trigger)
  await page.click(trigger)
  await page.waitForSelector('[role="dialog"][aria-modal="true"]')
  await sleep(80)

  const opened = await modalSnapshot(page)
  assert(opened.modal === 'true', `${type}: aria-modal missing`)
  assert(opened.accessibleName, `${type}: accessible name missing`)
  assert(opened.activeInside, `${type}: initial focus escaped`)
  assert(opened.bodyOverflow === 'hidden', `${type}: background scroll not locked`)
  assert(opened.panel && opened.panel.top >= -1 && opened.panel.bottom <= viewport.height + 1, `${type}: panel vertically clipped`)
  assert(opened.panel && opened.panel.left >= -1 && opened.panel.right <= viewport.width + 1, `${type}: panel horizontally clipped`)
  assert(opened.fields.every((field) => field.name.trim()), `${type}: unlabeled input ${JSON.stringify(opened.fields)}`)
  if (type === 'feedback') assert(opened.activeTag === 'TEXTAREA', 'feedback: textarea is not initial focus')
  if (type === 'account') {
    assert(opened.activeText.includes('创建账号'), 'account: primary action is not initial focus')
    const labels = opened.fields.flatMap((field) => field.labelTexts).join(' ')
    assert(labels.includes('账号凭证') && labels.includes('恢复邮箱'), `account: persistent labels missing: ${labels}`)
  }
  if (type === 'search') assert(opened.activeType === 'search', 'search: input is not initial focus')

  const forwardWrap = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const nodes = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null || el === document.activeElement)
    nodes.at(-1)?.focus()
    return { count: nodes.length, first: nodes[0]?.outerHTML.slice(0, 100) }
  })
  assert(forwardWrap.count > 0, `${type}: no focusable controls`)
  await page.keyboard.press('Tab')
  assert(await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const nodes = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null || el === document.activeElement)
    return document.activeElement === nodes[0]
  }), `${type}: forward Tab did not wrap`)

  await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const nodes = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null || el === document.activeElement)
    nodes[0]?.focus()
  })
  await page.keyboard.down('Shift')
  await page.keyboard.press('Tab')
  await page.keyboard.up('Shift')
  assert(await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const nodes = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null || el === document.activeElement)
    return document.activeElement === nodes.at(-1)
  }), `${type}: reverse Tab did not wrap`)

  await page.keyboard.press('Escape')
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'))
  await sleep(50)
  assert(await page.evaluate((id) => document.activeElement?.getAttribute('data-review-trigger') === id, triggerId), `${type}: Escape did not restore trigger focus`)
  assert(await page.evaluate(() => document.body.style.overflow !== 'hidden'), `${type}: scroll lock not released`)

  await page.click(trigger)
  await page.waitForSelector('[role="dialog"]')
  await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const close = dialog.querySelector('[aria-label="关闭反馈"]') || [...dialog.querySelectorAll('button')].find((el) => el.innerText.includes('关闭'))
    close?.click()
  })
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'))
  await sleep(50)
  assert(await page.evaluate((id) => document.activeElement?.getAttribute('data-review-trigger') === id, triggerId), `${type}: close button did not restore trigger focus`)
  return { opened, forwardWrap: true, reverseWrap: true, escapeRestore: true, closeRestore: true }
}

async function charLines(page) {
  return page.evaluate(() => {
    const link = document.querySelector('[data-lead-title]')
    const node = [...link.childNodes].find((child) => child.nodeType === 3)
    if (!node) return []
    const lines = []
    for (let i = 0; i < node.textContent.length; i++) {
      const char = node.textContent[i]
      if (!char.trim()) continue
      const range = document.createRange()
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const rect = range.getBoundingClientRect()
      range.detach()
      if (!rect.width || !rect.height) continue
      const center = (rect.top + rect.bottom) / 2
      let line = lines.find((candidate) => Math.abs(candidate.center - center) <= Math.max(3, rect.height * 0.35))
      if (!line) {
        line = { center, text: '' }
        lines.push(line)
      }
      line.text += char
    }
    return lines.sort((a, b) => a.center - b.center).map((line) => line.text)
  })
}

async function storyTouchSnapshot(page) {
  return page.evaluate(() => {
    const selectors = {
      headline: '[data-unit="headline-event-link"]',
      briefs: '[data-block="story-briefs"] [data-brief-event-id]',
      storySources: '[data-block="story-sources"] a',
      timelineRows: '#timeline [id^="ev-"] > button[aria-expanded="false"]',
      sourceLinks: '#timeline a[data-unit="source-link"]',
      sourceChips: '#timeline a[data-source-chip]',
    }
    const groups = {}
    const targets = []
    for (const [name, selector] of Object.entries(selectors)) {
      groups[name] = [...document.querySelectorAll(selector)].flatMap((el, index) => {
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0 || getComputedStyle(el).visibility === 'hidden') return []
        const item = {
          key: `${name}:${index}`,
          text: (el.innerText || el.textContent || '').trim().slice(0, 100),
          width: rect.width,
          height: rect.height,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          left: rect.left,
        }
        targets.push(item)
        return [item]
      })
    }
    const overlaps = []
    for (let i = 0; i < targets.length; i++) {
      for (let j = i + 1; j < targets.length; j++) {
        const a = targets[i]
        const b = targets[j]
        const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        if (width > 1 && height > 1) overlaps.push({ a: a.key, b: b.key, width, height })
      }
    }
    return {
      groups,
      overlaps,
      overflow: document.documentElement.scrollWidth - innerWidth,
      bodyOverflow: document.body.scrollWidth - innerWidth,
    }
  })
}

async function clickEventLink(page, selector) {
  const target = await page.evaluate((wanted) => {
    const link = document.querySelector(wanted)
    if (!link) return null
    return {
      href: link.getAttribute('href'),
      path: new URL(link.href, location.origin).pathname,
      eventId: link.getAttribute('data-brief-event-id'),
      fromPath: location.pathname,
    }
  }, selector)
  assert(target?.path?.startsWith('/event/'), `Missing internal event link: ${selector}`)
  await page.click(selector)
  await page.waitForFunction((path) => location.pathname === path, { timeout: 15_000 }, target.path)
  await page.waitForSelector('[data-shell="event"] main h1')
  assert.equal(decodeURIComponent(new URL(page.url()).pathname), decodeURIComponent(target.path))
  return target
}

async function returnToStory(page, target) {
  await page.evaluate(() => history.back())
  await page.waitForFunction((path) => location.pathname === path, { timeout: 15_000 }, target.fromPath)
  await page.waitForSelector('[data-block="story-evidence"] [data-unit="headline-event-link"]')
}

function mapSnapshot(page) {
  return page.evaluate(() => {
    const markers = [...document.querySelectorAll('[data-map-marker]')]
    const canvas = document.querySelector('[data-map-canvas]').getBoundingClientRect()
    return {
      keys: markers.map((el) => el.getAttribute('data-map-key')),
      tabStops: markers.filter((el) => el.tabIndex === 0).map((el) => el.getAttribute('data-map-key')),
      activeKey: document.activeElement?.getAttribute('data-map-key') ?? null,
      allNamed: markers.every((el) => el.getAttribute('role') === 'button' && Boolean(el.getAttribute('aria-label'))),
      canvas: { width: canvas.width, height: canvas.height },
      overflow: document.documentElement.scrollWidth - innerWidth,
    }
  })
}

async function waitMapFocus(page, key) {
  await page.waitForFunction((expected) => {
    const active = document.activeElement
    const stops = [...document.querySelectorAll('[data-map-marker]')].filter((el) => el.tabIndex === 0)
    return active?.getAttribute('data-map-key') === expected
      && stops.length === 1
      && stops[0] === active
      && Boolean(active.getAttribute('aria-label'))
  }, { timeout: 8000 }, key)
}

function overviewSnapshot(page) {
  return page.evaluate(() => {
    const elements = [...document.querySelectorAll('[data-overview-segment]')]
    const segments = elements.map((el) => {
      const rect = el.getBoundingClientRect()
      return {
        index: Number(el.getAttribute('data-overview-segment')),
        count: Number(el.getAttribute('data-overview-count')),
        active: el.getAttribute('data-overview-active') === 'true',
        pressed: el.getAttribute('aria-pressed') === 'true',
        label: el.getAttribute('aria-label'),
        width: rect.width,
        height: rect.height,
        left: rect.left,
        right: rect.right,
      }
    })
    const headerMetric = (selector) => {
      const el = document.querySelector(selector)
      const rect = el.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(el)
      // React 会把日期拆成多个文本节点；同一行的多个 rect 不是多次换行，按纵坐标归并。
      const lineCenters = []
      for (const clientRect of range.getClientRects()) {
        if (!clientRect.width || !clientRect.height) continue
        const center = clientRect.top + clientRect.height / 2
        if (!lineCenters.some((existing) => Math.abs(existing - center) <= Math.max(2, clientRect.height * 0.35))) lineCenters.push(center)
      }
      const lines = lineCenters.length
      range.detach()
      return { text: el.textContent.trim(), lines, whiteSpace: getComputedStyle(el).whiteSpace, top: rect.top, bottom: rect.bottom, width: rect.width }
    }
    const toolbar = document.querySelector('[data-overview-toolbar]')
    return {
      count: elements.length,
      tabStops: elements.filter((el) => el.tabIndex === 0).map((el) => Number(el.getAttribute('data-overview-segment'))),
      focusedIndex: document.activeElement?.hasAttribute('data-overview-segment') ? Number(document.activeElement.getAttribute('data-overview-segment')) : null,
      segments,
      gaps: segments.slice(1).map((segment, index) => segment.left - segments[index].right),
      toolbar: { role: toolbar?.getAttribute('role'), label: toolbar?.getAttribute('aria-label') },
      title: headerMetric('[data-overview-title]'),
      date: headerMetric('[data-overview-range]'),
      status: document.querySelector('[data-overview-status]')?.textContent.replace(/\s+/g, ' ').trim(),
      totalEvents: [...document.querySelectorAll('[data-month-group]')].reduce((sum, el) => sum + Number(el.getAttribute('data-month-count') || 0), 0),
      overflow: document.documentElement.scrollWidth - innerWidth,
      bodyOverflow: document.body.scrollWidth - innerWidth,
    }
  })
}

async function waitOverviewFocus(page, index) {
  await page.waitForFunction((expected) => {
    const active = document.activeElement
    const stops = [...document.querySelectorAll('[data-overview-segment]')].filter((el) => el.tabIndex === 0)
    return active?.getAttribute('data-overview-segment') === String(expected)
      && stops.length === 1
      && stops[0] === active
      && Boolean(active.getAttribute('aria-label'))
  }, { timeout: 8000 }, index)
}

try {
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir: profile,
    args: ['--no-sandbox'],
  })

  const overviewResponse = await fetch(`${BASE}/api/stories/overview?limit=80`)
  assert(overviewResponse.ok, `overview HTTP ${overviewResponse.status}`)
  const overview = await overviewResponse.json()
  const sampleStory = overview.stories?.find((story) => story.latestEvent?.id || story.briefs?.[0]?.id) ?? overview.stories?.[0]
  sampleEventId = sampleStory?.latestEvent?.id ?? sampleStory?.briefs?.[0]?.id ?? ''
  assert(sampleEventId, 'No event available for browser review')
  const detailStory = overview.stories?.find((story) => story.id && story.briefs?.length >= 2) ?? sampleStory
  assert(detailStory?.id, 'No multi-event story available for touch-target review')
  const stateResponse = await fetch(`${BASE}/api/state?detail=omit`)
  assert(stateResponse.ok, `state HTTP ${stateResponse.status}`)
  const state = await stateResponse.json()
  const longStory = (state.stories ?? [])
    .filter((story) => Number(story.eventTotal) >= 24)
    .sort((a, b) => Number(b.eventTotal) - Number(a.eventTotal))[0]
  assert(longStory?.id, 'No long story with eventTotal >= 24 available for overview review')

  await run('BL-WEB-001', async () => {
    const results = []
    for (const width of [1440, 390]) {
      const page = await makePage(width, width === 1440 ? 900 : 844)
      try {
        await goto(page, '/today')
        await page.waitForSelector('[data-block="today-top-news"] a[href="/news"]')
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15_000 }),
          page.click('[data-block="today-top-news"] a[href="/news"]'),
        ])
        await page.waitForFunction(() => document.title === '快讯 · Blue Line' && [...document.querySelectorAll('h1')].some((el) => el.innerText.trim() === '快讯'))
        const arrived = await page.evaluate(() => ({ path: location.pathname, title: document.title, h1: [...document.querySelectorAll('h1')].map((el) => el.innerText), has404: document.body.innerText.includes('页面不存在或已被移除') }))
        assert.equal(arrived.path, '/news')
        assert.equal(arrived.has404, false)
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 })
        await page.waitForSelector('[data-block="today-top-news"]')
        assert.equal(new URL(page.url()).pathname, '/today')
        results.push({ width, arrived, returnedToToday: true })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-002', async () => {
    const page = await makePage(1440, 900)
    const requests = []
    try {
      await page.setRequestInterception(true)
      page.on('request', (req) => {
        const url = new URL(req.url())
        if (!url.pathname.includes('/api/v2/search')) {
          req.continue().catch(() => {})
          return
        }
        const q = url.searchParams.get('q')
        const offset = Number(url.searchParams.get('offset') || 0)
        requests.push({ q, offset })
        const make = (prefix, start, nextOffset) => ({
          items: Array.from({ length: 8 }, (_, i) => ({ type: 'story', id: `${prefix}-${start + i}`, title: `${prefix} 结果 ${start + i}`, kind: 'topic', tickers: [], eventTotal: i + 1 })),
          collected: 16,
          offset,
          limit: 8,
          nextOffset,
          truncated: nextOffset != null,
        })
        let payload = make('OTHER', 0, null)
        let delay = 30
        if (q === 'alpha' && offset === 0) payload = make('ALPHA', 0, 8)
        else if (q === 'alpha' && offset === 8) { payload = make('OLD-ALPHA', 8, null); delay = 900 }
        else if (q === 'beta' && offset === 0) { payload = make('BETA', 0, null); delay = 80 }
        else if (q === 'gamma' && offset === 0) { payload = make('OLD-GAMMA', 0, null); delay = 900 }
        else if (q === 'delta' && offset === 0) { payload = make('DELTA', 0, null); delay = 80 }
        else if (q === 'epsilon' && offset === 0) payload = make('EPSILON', 0, 8)
        else if (q === 'epsilon' && offset === 8) { payload = make('EPSILON', 8, null); delay = 80 }
        setTimeout(() => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) }).catch(() => {}), delay)
      })
      await goto(page, '/')
      await openSearch(page)

      await setQuery(page, 'alpha')
      await waitSearchCount(page, 8)
      await clickExact(page, '加载更多结果', '[role="dialog"]')
      await sleep(30)
      await setQuery(page, 'beta')
      await sleep(1400)
      const betaTitles = await searchTitles(page)
      assert.equal(betaTitles.length, 8)
      assert(betaTitles.every((title) => title.startsWith('BETA')), JSON.stringify(betaTitles))
      assert(!betaTitles.some((title) => title.includes('OLD-ALPHA')))
      assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"] input').value), 'beta')
      assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]')?.innerText.includes('加载中…')), false)

      await setQuery(page, 'gamma')
      await sleep(260)
      await setQuery(page, 'delta')
      await sleep(1350)
      const deltaTitles = await searchTitles(page)
      assert.equal(deltaTitles.length, 8)
      assert(deltaTitles.every((title) => title.startsWith('DELTA')), JSON.stringify(deltaTitles))
      assert(!deltaTitles.some((title) => title.includes('OLD-GAMMA')))

      await setQuery(page, 'epsilon')
      await waitSearchCount(page, 8)
      await page.evaluate(() => {
        const button = [...document.querySelectorAll('[role="dialog"] button')].find((el) => el.innerText.includes('加载更多结果'))
        button.click()
        button.click()
        button.click()
      })
      await waitSearchCount(page, 16)
      await sleep(180)
      const epsilonTitles = await searchTitles(page)
      assert.equal(epsilonTitles.length, 16)
      assert.equal(new Set(epsilonTitles).size, 16)
      assert.equal(requests.filter((req) => req.q === 'epsilon' && req.offset === 8).length, 1)
      assert(requests.some((req) => req.q === 'gamma' && req.offset === 0), 'gamma first-page request was not issued')
      return { requests, betaTitles, deltaTitles, epsilonCount: epsilonTitles.length, epsilonUnique: new Set(epsilonTitles).size }
    } finally {
      await page.close()
    }
  })

  await run('BL-WEB-003', async () => {
    const results = []
    for (const viewport of [{ width: 320, height: 740 }, { width: 390, height: 844 }]) {
      const page = await makePage(viewport.width, viewport.height)
      try {
        await goto(page, '/')
        for (const [type, trigger] of [['search', '搜索'], ['feedback', '反馈'], ['account', '账号']]) {
          results.push({ viewport: viewport.width, type, ...(await exerciseModal(page, type, trigger, viewport)) })
        }
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-004', async () => {
    const results = []
    for (const width of [320, 390, 768, 1440]) {
      const page = await makePage(width, width === 1440 ? 900 : width === 768 ? 1024 : 844)
      try {
        await goto(page, '/today')
        await page.waitForSelector('section[aria-label="今日主预测"] [data-prediction-title]')
        const metric = await page.evaluate(() => {
          const section = document.querySelector('section[aria-label="今日主预测"]')
          const link = section.querySelector('[data-prediction-title]')
          const parent = link.parentElement
          const rect = link.getBoundingClientRect()
          const parentRect = parent.getBoundingClientRect()
          return {
            text: link.innerText,
            width: rect.width,
            height: rect.height,
            parentWidth: parentRect.width,
            ratio: rect.width / parentRect.width,
            flexWrap: getComputedStyle(parent).flexWrap,
            overflow: document.documentElement.scrollWidth - innerWidth,
            allTitleHeights: [...document.querySelectorAll('[data-prediction-title]')].map((el) => el.getBoundingClientRect().height),
          }
        })
        assert(metric.overflow <= 1, `${width}px horizontal overflow ${metric.overflow}`)
        if (width < 640) {
          assert(metric.ratio >= 0.9, `${width}px hero title ratio ${metric.ratio}`)
          assert(metric.height >= 44, `${width}px hero title height ${metric.height}`)
          assert(metric.flexWrap === 'wrap')
          assert(metric.allTitleHeights.every((height) => height >= 44), `${width}px prediction titles below 44px`)
        } else {
          assert(metric.flexWrap === 'nowrap')
          assert(metric.width > 100)
        }
        results.push({ width, ...metric })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-007', async () => {
    const results = []
    for (const width of [320, 390]) {
      const page = await makePage(width, 844)
      try {
        await goto(page, '/today')
        await page.waitForSelector('[data-block="today-top-news"] [data-top-news-link]')
        const today = await page.evaluate(() => {
          const top = [...document.querySelectorAll('[data-top-news-link]')].map((link) => {
            const rect = link.getBoundingClientRect()
            return { width: rect.width, height: rect.height, rowWidth: link.parentElement.getBoundingClientRect().width, dateText: link.querySelector('span')?.textContent.trim() ?? '' }
          })
          const heroLinks = [...document.querySelectorAll('section[aria-label="今日主预测"] a')].map((link) => ({ text: link.innerText, height: link.getBoundingClientRect().height }))
          const feedButtons = [...document.querySelectorAll('li[data-event-id] > button')].map((button) => button.getBoundingClientRect().height)
          const feedAnchors = [...document.querySelectorAll('li[data-event-id] a')].map((link) => link.getBoundingClientRect().height)
          return { top, heroLinks, feedButtons, feedAnchors, overflow: document.documentElement.scrollWidth - innerWidth }
        })
        assert(today.top.length > 0)
        assert(today.top.every((link) => link.height >= 44 && link.width >= link.rowWidth * 0.95 && link.dateText.length > 0), JSON.stringify(today.top))
        assert(today.heroLinks.every((link) => link.height >= 24))
        assert(today.feedButtons.length > 0 && today.feedButtons.every((height) => height >= 44))
        assert(today.feedAnchors.every((height) => height >= 24))
        assert(today.overflow <= 1)
        await page.evaluate(() => document.querySelector('li[data-event-id] > button')?.click())
        await page.waitForSelector('li[data-event-id] > button[aria-expanded="true"]')
        const detailHeight = await page.evaluate(() => {
          const row = document.querySelector('li[data-event-id]:has(> button[aria-expanded="true"])')
          const link = row?.querySelector('a[href^="/event/"]')
          return link?.getBoundingClientRect().height ?? 0
        })
        assert(detailHeight >= 24, `event detail link height ${detailHeight}`)

        await goto(page, '/')
        await page.waitForSelector('[data-lead-title]')
        const home = await page.evaluate(() => ({
          leadTitle: document.querySelector('[data-lead-title]').getBoundingClientRect().height,
          briefLinks: [...document.querySelectorAll('[data-brief-event-id]')].filter((el) => el.offsetParent !== null).map((el) => el.getBoundingClientRect().height),
          latestLinks: [...document.querySelectorAll('[data-latest-event-link]')].map((el) => el.getBoundingClientRect().height),
          overflow: document.documentElement.scrollWidth - innerWidth,
        }))
        assert(home.leadTitle >= 44)
        assert(home.briefLinks.every((height) => height >= 24))
        assert(home.latestLinks.every((height) => height >= 24))
        assert(home.overflow <= 1)
        results.push({ width, today, detailHeight, home })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-005', async () => {
    const results = []
    for (const width of [320, 390, 1440]) {
      const page = await makePage(width, width === 1440 ? 900 : 844)
      try {
        await goto(page, '/map')
        await page.waitForSelector('[data-map-canvas] [data-map-marker="event"], [data-map-canvas] [data-map-marker="cluster"]', { timeout: 30_000 })
        const geometry = await page.evaluate(() => {
          const canvas = document.querySelector('[data-map-canvas]').getBoundingClientRect()
          const legendEl = document.querySelector('[data-map-legend]')
          const legend = legendEl.getBoundingClientRect()
          const intersectionW = Math.max(0, Math.min(canvas.right, legend.right) - Math.max(canvas.left, legend.left))
          const intersectionH = Math.max(0, Math.min(canvas.bottom, legend.bottom) - Math.max(canvas.top, legend.top))
          const markers = [...document.querySelectorAll('[data-map-marker]')]
          return {
            canvas: { top: canvas.top, bottom: canvas.bottom, width: canvas.width, height: canvas.height },
            legend: { top: legend.top, bottom: legend.bottom, width: legend.width, height: legend.height, position: getComputedStyle(legendEl).position },
            intersectionArea: intersectionW * intersectionH,
            svgRole: document.querySelector('svg[aria-label^="事件地图"]')?.getAttribute('role'),
            markerCount: markers.length,
            keyboardReady: markers.every((el) => el.getAttribute('role') === 'button' && Boolean(el.getAttribute('aria-label'))),
            eventListLinks: document.querySelectorAll('a[href^="/event/"]').length,
            overflow: document.documentElement.scrollWidth - innerWidth,
          }
        })
        assert.equal(geometry.svgRole, 'group')
        assert(geometry.keyboardReady)
        assert(geometry.eventListLinks > 0)
        assert(geometry.overflow <= 1)
        if (width < 640) {
          assert.equal(geometry.intersectionArea, 0, `${width}px legend overlaps map`)
          assert.equal(geometry.legend.position, 'static')
          assert(geometry.legend.top >= geometry.canvas.bottom - 1)
        } else {
          assert.equal(geometry.legend.position, 'absolute')
          await page.click('[aria-label="放大地图"]')
          await page.waitForFunction(() => !document.querySelector('[aria-label="缩小地图"]').disabled)
          await page.click('[aria-label="复位视图"]')
          await page.waitForFunction(() => document.querySelector('[aria-label="缩小地图"]').disabled)
        }

        let keyboard = null
        if (width < 640) {
          const key = width === 320 ? 'Enter' : 'Space'
          const entityReady = await page.evaluate(() => {
            const entity = document.querySelector('[data-map-marker="entity"]')
            if (!entity) return false
            entity.setAttribute('data-review-entity', '1')
            entity.focus()
            return document.activeElement === entity
          })
          if (entityReady) {
            await page.keyboard.press(key)
            await page.waitForSelector('[data-review-entity][aria-pressed="true"]')
            await page.keyboard.press(key)
            await page.waitForSelector('[data-review-entity][aria-pressed="false"]')
          }
          const focused = await page.evaluate(() => {
            const marker = document.querySelector('[data-map-marker="event"], [data-map-marker="cluster"]')
            marker.setAttribute('data-review-marker', '1')
            marker.focus()
            return {
              active: document.activeElement === marker,
              id: marker.getAttribute('data-marker'),
              label: marker.getAttribute('aria-label'),
            }
          })
          await page.waitForFunction(() => {
            const marker = document.querySelector('[data-review-marker]')
            return document.activeElement === marker && Boolean(marker?.querySelector('[data-map-focus-ring]'))
          })
          focused.focusRing = true
          assert(focused.active && focused.label && focused.focusRing)
          await page.keyboard.press(key)
          await page.waitForSelector('[data-review-marker][aria-pressed="true"]')
          assert.equal(new URL(page.url()).pathname, '/map')
          await page.keyboard.press(key)
          await page.waitForFunction(() => location.pathname.startsWith('/event/'))
          await page.waitForSelector('main h1')
          assert.equal(decodeURIComponent(new URL(page.url()).pathname), `/event/${focused.id}`)
          keyboard = { key, entityToggle: entityReady, ...focused, enteredDetail: true }
        }
        results.push({ width, geometry, keyboard })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-008', async () => {
    const samples = [
      '西藏那曲发生强震 已致16人遇难',
      '央行发布最新政策声明 强调跨周期调节与流动性合理充裕',
      'Global supply chains face renewed pressure as Red Sea shipping routes remain disrupted',
      'AI芯片出口管制升级 2026年供应链重新评估',
      '欧佩克宣布延长减产协议 至2027年3月底',
    ]
    const results = []
    for (const width of [320, 390, 768, 1440]) {
      const page = await makePage(width, width === 1440 ? 900 : width === 768 ? 1024 : 844)
      try {
        await goto(page, '/')
        await page.waitForSelector('[data-lead-title]')
        const original = await page.evaluate(() => document.querySelector('[data-lead-title]').textContent)
        const sampleResults = []
        try {
          for (const sample of samples) {
            await page.evaluate((text) => { document.querySelector('[data-lead-title]').textContent = text }, sample)
            await sleep(60)
            const lines = await charLines(page)
            const metric = await page.evaluate(() => ({
              textWrap: getComputedStyle(document.querySelector('[data-lead-title]')).textWrap,
              titleHeight: document.querySelector('[data-lead-title]').getBoundingClientRect().height,
              leadWidth: document.querySelector('[data-lead-package]').clientWidth,
              leadScrollWidth: document.querySelector('[data-lead-package]').scrollWidth,
              overflow: document.documentElement.scrollWidth - innerWidth,
            }))
            const orphan = lines.length > 1 && lines.some((line) => [...line.trim()].length === 1)
            assert(!orphan, `${width}px orphan line in “${sample}”: ${JSON.stringify(lines)}`)
            assert.equal(metric.textWrap, 'balance')
            assert(metric.titleHeight >= 44)
            assert(metric.leadScrollWidth <= metric.leadWidth + 1)
            assert(metric.overflow <= 1)
            sampleResults.push({ sample, lines, metric })
          }
        } finally {
          await page.evaluate((text) => { document.querySelector('[data-lead-title]').textContent = text }, original)
        }
        results.push({ width, samples: sampleResults })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-009', async () => {
    const results = []
    const page = await makePage(1440, 900)
    try {
      for (const route of ['/about', '/methodology', '/privacy']) {
        await goto(page, route)
        await page.waitForSelector('main h1')
        const outline = await page.evaluate(() => [...document.querySelectorAll('main h1, main h2, main h3, main h4, main h5, main h6')]
          .filter((el) => el.getBoundingClientRect().height > 0)
          .map((el) => ({ level: Number(el.tagName[1]), text: el.innerText, fontSize: getComputedStyle(el).fontSize })))
        assert.equal(outline.filter((heading) => heading.level === 1).length, 1)
        assert(outline.some((heading) => heading.level === 2), `${route}: no h2`)
        for (let i = 1; i < outline.length; i++) {
          assert(outline[i].level <= outline[i - 1].level + 1, `${route}: heading skip ${JSON.stringify(outline)}`)
        }
        results.push({ route, outline })
      }
    } finally {
      await page.close()
    }
    return results
  })

  await run('BL-WEB-010', async () => {
    const results = []
    for (const width of [390, 1440]) {
      const page = await makePage(width, width === 1440 ? 900 : 844)
      try {
        await goto(page, '/news')
        await page.waitForSelector('[data-unit="urgent"]', { timeout: 30_000 })
        const metric = await page.evaluate(() => {
          const units = [...document.querySelectorAll('[data-unit="urgent"]')]
          const values = units.map((unit) => {
            const value = Number(unit.getAttribute('data-urgency-value'))
            const tick = unit.querySelector('[data-urgency-ticks]')
            return {
              value,
              text: (unit.innerText || '').trim(),
              tickText: tick?.textContent.trim() ?? '',
              tickVisible: Boolean(tick && tick.getBoundingClientRect().height > 0 && tick.getBoundingClientRect().width > 0 && getComputedStyle(tick).display !== 'none'),
              ticks: Boolean(tick),
              title: unit.getAttribute('title'),
            }
          })
          const footer = document.querySelector('[data-block="chart-provenance"]')?.textContent.replace(/\s+/g, ' ')
          return { count: units.length, values, footer, overflow: document.documentElement.scrollWidth - innerWidth }
        })
        assert(metric.count > 0)
        assert(metric.values.every((item) => Number.isInteger(item.value) && item.value >= 1 && item.value <= 5), 'data-urgency-value 必须在 1–5')
        // 新契约：只有重要程度 ≥4 才显示「要闻」小标；低重要度不显示可见数字标签（数值只在 data-/title 中）。
        assert(metric.values.every((item) => item.ticks === (item.value >= 4)), '要闻标记只在 urgency≥4 渲染')
        assert(metric.values.every((item) => (item.value >= 4 ? item.tickText === '要闻' && item.tickVisible : item.text === '')), '要闻标记文本/可见性或低行静默不符')
        assert(metric.values.every((item) => item.title.includes(`重要程度 ${item.value}/5`) && item.title.includes('全部关联专题最高 urgency（最高重要程度，1–5）') && item.title.includes('非涨跌方向')))
        assert(metric.footer.includes('重要程度 = 全部关联专题最高 urgency（最高重要程度，1–5）'))
        assert(metric.footer.includes('要闻'))
        assert(!metric.footer.includes('专题当前关注度') && !metric.footer.includes('专题热度'))
        assert(!/紧迫度|可信度较高|中置信|低置信/.test(metric.footer))
        assert(metric.overflow <= 1)
        results.push({ width, count: metric.count, lowValues: metric.values.filter((item) => item.value < 4).length, highValues: metric.values.filter((item) => item.value >= 4).length, footer: metric.footer })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-011', async () => {
    const results = []
    for (const width of [320, 390]) {
      const page = await makePage(width, 844)
      try {
        await goto(page, `/event/${encodeURIComponent(sampleEventId)}`)
        await page.waitForSelector('[data-shell="event"] main h1')
        await page.waitForSelector('[data-shell="event"] [data-block="global-tools"]')
        const metric = await page.evaluate(() => {
          const tools = document.querySelector('[data-shell="event"] [data-block="global-tools"]')
          const back = document.querySelector('[data-shell="event"] button[title^="返回"]')
          const labels = ['关于', '搜索', '账号', '反馈']
          return {
            operations: Object.fromEntries(labels.map((label) => [label, [...tools.querySelectorAll('a,button')].some((el) => el.innerText.trim() === label && el.getBoundingClientRect().height > 0)])),
            toolsTop: tools.getBoundingClientRect().top,
            backBottom: back.getBoundingClientRect().bottom,
            primaryContext: Boolean(document.querySelector('[data-shell="event"] a[title^="主专题："]')),
            overflow: document.documentElement.scrollWidth - innerWidth,
          }
        })
        assert(Object.values(metric.operations).every(Boolean), JSON.stringify(metric.operations))
        assert(metric.toolsTop >= metric.backBottom - 1, 'global tools did not wrap below first row')
        assert(metric.primaryContext)
        assert(metric.overflow <= 1)
        for (const [label, dialogText] of [['账号', '创建账号后可在不同设备同步关注与偏好'], ['反馈', '问题、建议、想追踪的专题']]) {
          await clickExact(page, label, '[data-shell="event"] [data-block="global-tools"]')
          await page.waitForSelector('[role="dialog"][aria-modal="true"]')
          assert(await page.evaluate((text) => document.querySelector('[role="dialog"]')?.innerText.includes(text), dialogText))
          await page.keyboard.press('Escape')
          await page.waitForFunction(() => !document.querySelector('[role="dialog"]'))
        }
        results.push({ width, ...metric, accountOpened: true, feedbackOpened: true })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-012', async () => {
    const results = []
    const assertTargets = (metric, width, stage) => {
      assert.equal(metric.groups.headline.length, 1, `${width}px ${stage}: missing headline event link`)
      assert(metric.groups.headline.every((item) => item.width >= 44 && item.height >= 44), `${width}px ${stage}: headline target ${JSON.stringify(metric.groups.headline)}`)
      assert(metric.groups.briefs.length >= 2, `${width}px ${stage}: missing recent-event links`)
      assert(metric.groups.briefs.every((item) => item.width >= 44 && item.height >= 44), `${width}px ${stage}: brief target below 44px`)
      assert(metric.groups.timelineRows.every((item) => item.width >= 44 && item.height >= 44), `${width}px ${stage}: timeline row below 44px`)
      for (const name of ['storySources', 'sourceLinks', 'sourceChips']) {
        assert(metric.groups[name].every((item) => item.height >= 24), `${width}px ${stage}: ${name} target below 24px ${JSON.stringify(metric.groups[name])}`)
      }
      assert.deepEqual(metric.overlaps, [], `${width}px ${stage}: adjacent targets overlap`)
      assert(metric.overflow <= 1 && metric.bodyOverflow <= 1, `${width}px ${stage}: horizontal overflow ${metric.overflow}/${metric.bodyOverflow}`)
    }
    for (const width of [320, 390]) {
      const page = await makePage(width, 844)
      try {
        await goto(page, `/story/${encodeURIComponent(detailStory.id)}`)
        await page.waitForSelector('[data-block="story-evidence"] [data-unit="headline-event-link"]')
        await page.waitForSelector('[data-block="story-briefs"] [data-brief-event-id]')
        await page.waitForSelector('#timeline [id^="ev-"]')
        const initial = await storyTouchSnapshot(page)
        assertTargets(initial, width, 'initial')

        const expandable = await page.evaluate(() => {
          const button = document.querySelector('#timeline [id^="ev-"] > button[aria-expanded="false"]')
          if (!button) return false
          button.parentElement.setAttribute('data-review-expand', '1')
          return true
        })
        let expanded = null
        if (expandable) {
          await page.click('[data-review-expand] > button[aria-expanded="false"]')
          await page.waitForSelector('[data-review-expand] [data-unit="event-summary"]')
          expanded = await storyTouchSnapshot(page)
          assertTargets(expanded, width, 'expanded')
        }

        const headline = await clickEventLink(page, '[data-unit="headline-event-link"]')
        await returnToStory(page, headline)
        await page.waitForSelector('[data-block="story-briefs"] [data-brief-event-id]')
        const brief = await clickEventLink(page, '[data-block="story-briefs"] [data-brief-event-id]')
        assert(brief.eventId, 'recent-event link did not expose its dynamic event id')
        const finalMetrics = expanded ?? initial
        results.push({
          width,
          storyId: detailStory.id,
          targetCounts: Object.fromEntries(Object.entries(finalMetrics.groups).map(([name, items]) => [name, items.length])),
          expandedTimelineRow: expandable,
          headlineEvent: headline.path,
          briefEvent: brief.path,
          realClicks: 2,
        })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-013', async () => {
    const results = []
    for (const width of [320, 390, 1440]) {
      const page = await makePage(width, width === 1440 ? 900 : 844)
      try {
        await goto(page, '/map')
        await page.waitForSelector('[data-map-canvas] [data-map-marker="event"], [data-map-canvas] [data-map-marker="cluster"]', { timeout: 30_000 })
        await page.waitForSelector('[data-map-canvas] [data-map-marker="entity"]')
        const initial = await mapSnapshot(page)
        assert(initial.keys.length > 1, `${width}px: not enough markers for roving-focus review`)
        assert.equal(new Set(initial.keys).size, initial.keys.length, `${width}px: duplicate marker keys`)
        assert.equal(initial.tabStops.length, 1, `${width}px: expected one marker Tab stop, got ${initial.tabStops.length}`)
        assert.equal(initial.tabStops[0], initial.keys[0])
        assert(initial.allNamed, `${width}px: marker role or accessible name missing`)
        assert(initial.overflow <= 1, `${width}px: horizontal overflow ${initial.overflow}`)
        if (width === 320) assert(initial.canvas.height >= 190, `320px map remains too short: ${initial.canvas.height}`)

        const firstKey = initial.tabStops[0]
        const focused = await page.evaluate((key) => {
          const marker = [...document.querySelectorAll('[data-map-marker]')].find((el) => el.getAttribute('data-map-key') === key)
          marker?.focus()
          return document.activeElement === marker
        }, firstKey)
        assert(focused, `${width}px: could not focus initial marker`)
        await waitMapFocus(page, firstKey)

        const visited = [firstKey]
        for (let i = 1; i < initial.keys.length; i++) {
          await page.keyboard.press('ArrowRight')
          await waitMapFocus(page, initial.keys[i])
          visited.push(initial.keys[i])
        }
        assert.equal(new Set(visited).size, initial.keys.length, `${width}px: arrows did not reach every marker`)

        await page.keyboard.press('ArrowRight')
        await waitMapFocus(page, initial.keys[0])
        await page.keyboard.press('ArrowLeft')
        await waitMapFocus(page, initial.keys.at(-1))
        await page.keyboard.press('Home')
        await waitMapFocus(page, initial.keys[0])
        await page.keyboard.press('ArrowDown')
        await waitMapFocus(page, initial.keys[1])
        await page.keyboard.press('ArrowUp')
        await waitMapFocus(page, initial.keys[0])
        await page.keyboard.press('End')
        await waitMapFocus(page, initial.keys.at(-1))
        await page.keyboard.press('Home')
        await waitMapFocus(page, initial.keys[0])

        const focusVisual = await page.evaluate(() => {
          const active = document.activeElement
          const style = getComputedStyle(active)
          return {
            outlineStyle: style.outlineStyle,
            outlineWidth: style.outlineWidth,
            hasFocusRing: Boolean(active.querySelector('[data-map-focus-ring]')),
          }
        })
        assert(focusVisual.hasFocusRing || focusVisual.outlineStyle !== 'none', `${width}px: no visible keyboard focus indicator`)

        await page.keyboard.press('Tab')
        await page.waitForFunction(() => document.activeElement !== document.body && !document.activeElement?.hasAttribute('data-map-key'))
        const leftMarker = await page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          label: document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.trim(),
        }))
        await page.keyboard.down('Shift')
        await page.keyboard.press('Tab')
        await page.keyboard.up('Shift')
        await waitMapFocus(page, initial.keys[0])

        let reachedEventList = false
        for (let i = 0; i < 8 && !reachedEventList; i++) {
          await page.keyboard.press('Tab')
          reachedEventList = await page.evaluate(() => {
            const active = document.activeElement
            return Boolean(active?.matches('a[href^="/event/"]') && !active.closest('[data-map-canvas]') && !active.closest('[data-map-legend]'))
          })
        }
        assert(reachedEventList, `${width}px: could not Tab past map controls to the equivalent event list`)

        results.push({
          width,
          markerCount: initial.keys.length,
          tabStopCount: initial.tabStops.length,
          visitedCount: new Set(visited).size,
          canvas: initial.canvas,
          wrapForwardBackward: true,
          homeEndAndVerticalArrows: true,
          focusVisual,
          leftMarker,
          shiftTabRestored: true,
          reachedEventList,
        })
      } finally {
        await page.close()
      }
    }
    return results
  })

  await run('BL-WEB-014', async () => {
    const results = []
    for (const width of [320, 390, 768, 1440]) {
      const page = await makePage(width, width === 1440 ? 900 : width === 768 ? 1024 : 844)
      // 收尾回归：月分组标签重复会让 React 复用错 DOM（旧 014 超时的根因）。断言 0 条。
      const duplicateKeyWarnings = []
      page.on('console', (message) => {
        if (message.type() === 'error' && message.text().includes('same key')) duplicateKeyWarnings.push(message.text())
      })
      try {
        await goto(page, `/story/${encodeURIComponent(longStory.id)}`)
        await page.waitForSelector('[data-overview-toolbar] [data-overview-segment]')
        await page.waitForFunction(() => {
          const segments = [...document.querySelectorAll('[data-overview-segment]')]
          return segments.length > 0 && segments.every((el) => {
            const rect = el.getBoundingClientRect()
            return rect.width >= 43.9 && rect.height >= 44
          })
        }, { timeout: 10_000 })
        await sleep(120)
        const initial = await overviewSnapshot(page)
        assert(initial.count > 1 && initial.count <= 12, `${width}px: responsive segment count ${initial.count}`)
        let wideTrackCap = null
        if (width === 1440) {
          // 真实布局在该页只容纳 9 段；受控拉宽轨道以击穿旧 48 上限（旧逻辑会给出 25 段）。
          await page.evaluate(() => { document.querySelector('[data-overview-toolbar]').style.width = '1200px' })
          await page.waitForFunction((before) => document.querySelectorAll('[data-overview-segment]').length > before, { timeout: 5000 }, initial.count)
          const widened = await overviewSnapshot(page)
          assert.equal(widened.count, 12, `1440px: 1200px controlled track must hit the 12-segment cap, got ${widened.count}`)
          wideTrackCap = widened.count
          await page.evaluate(() => { document.querySelector('[data-overview-toolbar]').style.removeProperty('width') })
          await page.waitForFunction((expected) => document.querySelectorAll('[data-overview-segment]').length === expected, { timeout: 5000 }, initial.count)
        }
        assert.deepEqual(initial.tabStops, [0], `${width}px: expected one overview Tab stop`)
        assert.equal(initial.toolbar.role, 'toolbar', `${width}px: toolbar role missing`)
        assert(initial.toolbar.label, `${width}px: toolbar accessible name missing`)
        assert(initial.segments.every((segment) => segment.width >= 43.9 && segment.height >= 44 && segment.label), `${width}px: segment target or label failed ${JSON.stringify(initial.segments)}`)
        assert(initial.gaps.every((gap) => Math.abs(gap - 4) <= 0.2), `${width}px: expected 4px gaps ${JSON.stringify(initial.gaps)}`)
        assert(initial.overflow <= 1 && initial.bodyOverflow <= 1, `${width}px: horizontal overflow ${initial.overflow}/${initial.bodyOverflow}`)
        assert(initial.status.includes('尚未聚焦'), `${width}px: initial status missing`)
        if (width === 320) {
          assert.equal(initial.title.lines, 1, `320px: overview title wrapped ${JSON.stringify(initial.title)}`)
          assert.equal(initial.date.lines, 1, `320px: overview date wrapped ${JSON.stringify(initial.date)}`)
          assert(initial.date.top >= initial.title.bottom - 1, `320px: date is not on a separate row ${JSON.stringify({ title: initial.title, date: initial.date })}`)
        }
        const originalTotal = initial.totalEvents
        assert(originalTotal > 0, `${width}px: no timeline events to compare`)

        await page.evaluate(() => document.querySelector('[data-overview-segment="0"]')?.focus())
        await waitOverviewFocus(page, 0)
        const visited = [0]
        for (let i = 1; i < initial.count; i++) {
          await page.keyboard.press('ArrowRight')
          await waitOverviewFocus(page, i)
          visited.push(i)
        }
        assert.equal(new Set(visited).size, initial.count, `${width}px: arrows did not visit every segment`)
        await page.keyboard.press('ArrowRight')
        await waitOverviewFocus(page, 0)
        await page.keyboard.press('ArrowLeft')
        await waitOverviewFocus(page, initial.count - 1)
        await page.keyboard.press('Home')
        await waitOverviewFocus(page, 0)
        await page.keyboard.press('ArrowDown')
        await waitOverviewFocus(page, 1)
        await page.keyboard.press('ArrowUp')
        await waitOverviewFocus(page, 0)
        await page.keyboard.press('End')
        await waitOverviewFocus(page, initial.count - 1)
        await page.keyboard.press('Home')
        await waitOverviewFocus(page, 0)

        const focusVisual = await page.evaluate(() => {
          const style = getComputedStyle(document.activeElement)
          return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, boxShadow: style.boxShadow }
        })
        assert((focusVisual.outlineStyle !== 'none' && parseFloat(focusVisual.outlineWidth) >= 2) || focusVisual.boxShadow !== 'none', `${width}px: no visible segment focus indicator`)
        await page.keyboard.press('Tab')
        await page.waitForFunction(() => !document.activeElement?.hasAttribute('data-overview-segment'))
        await page.keyboard.down('Shift')
        await page.keyboard.press('Tab')
        await page.keyboard.up('Shift')
        await waitOverviewFocus(page, 0)

        const target = initial.segments.find((segment) => segment.count > 0)
        assert(target, `${width}px: no non-empty segment available`)
        await page.evaluate((index) => document.querySelector(`[data-overview-segment="${index}"]`)?.focus(), target.index)
        await waitOverviewFocus(page, target.index)
        const activationKey = width === 390 ? 'Space' : 'Enter'
        await page.keyboard.press(activationKey)
        await page.waitForFunction(() => {
          const total = [...document.querySelectorAll('[data-month-group]')].reduce((sum, el) => sum + Number(el.getAttribute('data-month-count') || 0), 0)
          const active = document.querySelector('[data-overview-active="true"]')
          return Boolean(document.querySelector('[data-overview-clear]'))
            && Boolean(active)
            && total === Number(active.getAttribute('data-overview-count'))
            && document.querySelectorAll('[data-overview-active="true"]').length === 1
        }, { timeout: 8000 })
        const zoomed = await overviewSnapshot(page)
        const activeAfterZoom = zoomed.segments.find((segment) => segment.active)
        assert(activeAfterZoom, `${width}px: no active segment after zoom`)
        assert.equal(zoomed.totalEvents, activeAfterZoom.count, `${width}px: filtered event count does not match selected segment`)
        assert(zoomed.status.includes('已聚焦') && zoomed.status.includes('取消'), `${width}px: zoom status or cancellation help missing`)
        assert.equal(zoomed.tabStops.length, 1, `${width}px: zoom changed Tab stop count`)
        const activeSegment = zoomed.segments.find((segment) => segment.active && segment.pressed)
        assert(activeSegment, `${width}px: selected segment is not exposed as pressed`)
        await waitOverviewFocus(page, activeSegment.index)

        await page.keyboard.press(activationKey)
        await page.waitForFunction(() => {
          const total = [...document.querySelectorAll('[data-month-group]')].reduce((sum, el) => sum + Number(el.getAttribute('data-month-count') || 0), 0)
          const segmentTotal = [...document.querySelectorAll('[data-overview-segment]')].reduce((sum, el) => sum + Number(el.getAttribute('data-overview-count') || 0), 0)
          return !document.querySelector('[data-overview-clear]') && total === segmentTotal
        }, { timeout: 8000 })
        const canceled = await overviewSnapshot(page)
        assert(canceled.status.includes('尚未聚焦'), `${width}px: cancellation status missing`)
        assert.equal(canceled.tabStops.length, 1, `${width}px: cancellation changed Tab stop count`)

        const clickTarget = canceled.segments.find((segment) => segment.count > 0)
        assert(clickTarget, `${width}px: no segment for real-click review`)
        await page.click(`[data-overview-segment="${clickTarget.index}"]`)
        await page.waitForFunction(() => {
          const total = [...document.querySelectorAll('[data-month-group]')].reduce((sum, el) => sum + Number(el.getAttribute('data-month-count') || 0), 0)
          const active = document.querySelector('[data-overview-active="true"]')
          return Boolean(document.querySelector('[data-overview-clear]')) && Boolean(active) && total === Number(active.getAttribute('data-overview-count'))
        }, { timeout: 8000 })
        const clearTarget = await page.$eval('[data-overview-clear]', (el) => {
          const rect = el.getBoundingClientRect()
          return { width: rect.width, height: rect.height }
        })
        assert(clearTarget.width >= 44 && clearTarget.height >= 44, `${width}px: external clear target below 44px`)
        await page.click('[data-overview-clear]')
        await page.waitForFunction(() => {
          const total = [...document.querySelectorAll('[data-month-group]')].reduce((sum, el) => sum + Number(el.getAttribute('data-month-count') || 0), 0)
          const segmentTotal = [...document.querySelectorAll('[data-overview-segment]')].reduce((sum, el) => sum + Number(el.getAttribute('data-overview-count') || 0), 0)
          return !document.querySelector('[data-overview-clear]') && total === segmentTotal
        }, { timeout: 8000 })

        results.push({
          width,
          storyId: longStory.id,
          storyEventTotal: longStory.eventTotal,
          segmentCount: initial.count,
          wideTrackCap,
          tabStopCount: initial.tabStops.length,
          minSegmentWidth: Math.min(...initial.segments.map((segment) => segment.width)),
          minSegmentHeight: Math.min(...initial.segments.map((segment) => segment.height)),
          gaps: initial.gaps,
          title: initial.title,
          date: initial.date,
          visitedCount: new Set(visited).size,
          wrapForwardBackward: true,
          homeEndAndVerticalArrows: true,
          tabLeaveAndShiftTabReturn: true,
          focusVisual,
          activationKey,
          originalTotal,
          zoomedTotal: zoomed.totalEvents,
          keyboardCancel: true,
          realClickAndExternalClear: true,
          clearTarget,
          overflow: initial.overflow,
        })
        assert.equal(duplicateKeyWarnings.length, 0, `${width}px: React duplicate-key warnings (${duplicateKeyWarnings[0] ?? ''})`)
      } finally {
        await page.close()
      }
    }
    return results
  })
} catch (error) {
  checks.push({ id: 'HARNESS', ok: false, error: String(error?.stack ?? error) })
  console.error(error)
} finally {
  if (browser) await browser.close()
  fs.rmSync(profile, { recursive: true, force: true })
  save()
}

const failed = checks.filter((check) => !check.ok)
console.log(`Web review: ${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) process.exitCode = 1
