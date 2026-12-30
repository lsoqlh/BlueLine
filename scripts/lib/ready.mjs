/* global document */
// 渲染就绪判据（共享 helper；预渲染与 live 段共用）。
//
// 背景（实测教训）：`scripts/prerender-pages.mjs` 原先用 `waitUntil: 'networkidle2'` + 固定 1s，
// 结果专题页产物是 **2,726B 的纯壳**、`/v2/forecasts` 拍在「加载中」上；换成"等正文就绪"后
// 同一路由产出 **906,833B 真实内容**（7.4s）。⇒ 就绪判据是本仓预渲染正确性的核心，不能各写一套。
//
// 本文件两个导出分工（别混用）：
//   · `waitForReady`     —— 整页"正文是否已落屏"（字数阈值 + 稳定 + 无 Suspense 兜底）：预渲染产物用；
//   · `waitForLiveReady` —— 调用方**指名的锚点**是否出现（页面内任意读数 + 宿主侧谓词）：负控真实页段用。
//
// 判据（与 `scripts/verify-ui.mjs` 的四条件同源，此处取可独立复用的三条）：
//   ① 正文可见长度 ≥ minChars（默认 2000）——排除"渲染上但没数据"的半成品；
//   ② 不含 Suspense 兜底文案「加载中…/加载中」（`src/App.tsx` 的懒路由兜底）；
//   ③ 连续两次采样的正文长度不再增长（稳定），即可认定数据已落屏。
// 超时不清空返回值：返回 `{ ready:false, ... }`，由调用方决定判红还是记录。
const SUSPENSE_HINTS = ['加载中...', '加载中…', '加载中']

// ── 单次页面求值的硬超时（全量预渲染实测教训）──────────────────────
// puppeteer 的 `page.evaluate` **没有** timeout：页面主线程一旦被卡住（15MB 状态水合 + 大表格
// 布局，或别的构建把 CPU 吃满），`await evaluate(...)` 会**永不返回** ⇒ 就绪轮询里的
// `while (Date.now() - t0 < timeoutMs)` 连一次判断都等不到（卡在 await 上），整轮预渲染
// 就此挂死（实测：65 页跑了 5 分钟 0 产物、日志一行没有）。⇒ 每次求值都必须自己带超时。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function evalWithTimeout(page, fn, arg, ms = 8000) {
  const res = await Promise.race([
    page.evaluate(fn, arg).then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: String(e?.message ?? e) })),
    sleep(ms).then(() => ({ ok: false, error: 'eval-timeout', timedOut: true })),
  ])
  return res
}

export async function waitForReady(page, { minChars = 2000, minCharsShort = 200, graceMs = 3000, allowShort = false, requirePattern = null, timeoutMs = 40000, intervalMs = 500, stableRounds = 2 } = {}) {
  const t0 = Date.now()
  const rx = requirePattern ? new RegExp(requirePattern) : null
  let lastLen = -1
  let stable = 0
  let snapshot = { ready: false, chars: 0, reason: 'not-polled', elapsedMs: 0 }
  while (Date.now() - t0 < timeoutMs) {
    // 每次求值 8s 硬超时（页面主线程卡住时不能让整轮挂死，见 evalWithTimeout 注释）
    const res = await evalWithTimeout(page, () => {
      const txt = (document.body?.innerText ?? '').trim()
      return { len: txt.length, head: txt.slice(0, 40) }
    }, undefined, 8000)
    const st = res.ok ? res.value : { len: 0, head: '', evalError: res.error }
    const suspended = SUSPENSE_HINTS.some((h) => st.head.startsWith(h))
    const elapsed = Date.now() - t0
    // 可选：内容计数锚点（比字数更硬的信号）。例：专题页头部「579/579 条动态」——
    // 用 `(\d+)/\1 条动态` 可要求「已加载 = 总数」，部分加载（12/579）不匹配。
    // 实测动机：仅靠字数会把"载入了一部分的专题页"判成就绪（一轮 933KB、一轮 36KB）。
    if (rx) {
      const rxRes = await evalWithTimeout(page, (src) => new RegExp(src).test(document.body?.innerText ?? ''), requirePattern, 8000)
      const hit = rxRes.ok ? !!rxRes.value : false
      if (!hit) {
        stable = 0
        lastLen = st.len
        snapshot = { ready: false, chars: st.len, reason: 'content-marker-unmet', elapsedMs: elapsed }
        await new Promise((r) => setTimeout(r, intervalMs))
        continue
      }
    }
    // ⚠ `allowShort` 必须**按路由显式声明**（默认 false）：只有正文天然很短的纯文案页
    // （about、/methodology、/privacy）才可走"短而稳定即就绪"的放行分支。
    //   实测教训：若把它设成全局默认，数据重页的空骨架（>200 字即可）会被误判为就绪——
    //   `/v2/forecasts` 曾因此在 3s 时被拍成 4,217B 的空壳（对照：真正就绪时 279KB）。
    //   这里宁可假红（等满 timeout 也不放行）也不假绿（把空壳当产物）。
    if (!suspended && st.len >= (allowShort ? minCharsShort : minChars)) {
      stable = st.len === lastLen ? stable + 1 : 0
      if (stable >= stableRounds - 1) {
        if (st.len >= minChars) return { ready: true, chars: st.len, reason: 'content-stable', elapsedMs: elapsed }
        if (allowShort && elapsed >= graceMs) return { ready: true, chars: st.len, reason: 'content-stable-short', elapsedMs: elapsed }
      }
    } else {
      stable = 0
    }
    lastLen = st.len
    snapshot = {
      ready: false,
      chars: st.len,
      reason: suspended ? 'suspense-fallback' : st.len >= minChars ? 'not-stable' : allowShort ? 'below-min-chars-short' : 'below-min-chars',
      elapsedMs: elapsed,
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return snapshot
}

// ── 数据页就绪 helper（全量预渲染）────────────────────────────────
// 用途：`/story/:id`、`/event/:id` 这类**路由参数决定内容**的页面，不能靠固定 sleep、也不能只靠字数：
//   ① 字数门槛挡不住"标题已渲染、时间线还空着"——专题页的事件是二次 fetch `/api/story/:id/events`
//      才到的（`GET /api/state` 现在**不内联事件**），半截产物里缺的正是爬虫要的那块；
//   ② 固定 sleep 在负载敏感时必然 flaky（同一 URL 实测 1.4s ~ >21s）。
// ⇒ 判据 = **按该页真实数据指名的 marker 全部成立** + 正文稳定 + 无 Suspense 兜底文案：
//   · `selectors`   ：DOM 锚点必须存在（例：`[data-block="story-meta"]`）
//   · `textIncludes`：正文必须出现该文本（例：最新一条事件的标题）——比对前**双向规范化**
//     （去空白与标点、小写），避免全角/半角、引号、断行造成假红；
//   · `minChars`    ：正文下限（防只剩导航）。
// 超时返回 `{ready:false, missing:[...]}`，由调用方判红——不静默放行。
export async function waitForMarkers(page, {
  selectors = [], textIncludes = [], minChars = 400, timeoutMs = 45000, intervalMs = 400, stableRounds = 2,
} = {}) {
  const t0 = Date.now()
  const norm = (s) => String(s ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。、；：？！“”‘’（）《》【】·—…,.;:?!"'()\[\]{}<>|/\\+*=_~`^%$#@&]/g, '')
    .toLowerCase()
  const wantText = textIncludes.filter(Boolean).map((s) => norm(s).slice(0, 24)).filter((s) => s.length >= 4)
  let lastLen = -1
  let stable = 0
  let snap = { ready: false, chars: 0, reason: 'not-polled', missing: [], elapsedMs: 0 }
  while (Date.now() - t0 < timeoutMs) {
    // 每次求值 8s 硬超时：页面主线程被卡住时不能让整轮预渲染挂死（见 evalWithTimeout 注释）。
    const res = await evalWithTimeout(page, (sels) => {
      const txt = (document.body?.innerText ?? '').trim()
      return { len: txt.length, text: txt, head: txt.slice(0, 40), missingSel: sels.filter((s) => !document.querySelector(s)) }
    }, selectors, 8000)
    const st = res.ok ? res.value : { len: 0, text: '', head: '', missingSel: selectors, evalError: res.error }
    const suspended = SUSPENSE_HINTS.some((h) => st.head.startsWith(h))
    const hay = norm(st.text)
    const missing = [
      ...st.missingSel.map((s) => `selector:${s}`),
      ...wantText.filter((w) => !hay.includes(w)).map((t) => `text:${t.slice(0, 12)}…`),
    ]
    const elapsed = Date.now() - t0
    const ok = !suspended && missing.length === 0 && st.len >= minChars
    stable = ok && st.len === lastLen ? stable + 1 : 0
    if (ok && stable >= stableRounds - 1) return { ready: true, chars: st.len, reason: 'markers-stable', missing: [], elapsedMs: elapsed }
    lastLen = st.len
    snap = {
      ready: false,
      chars: st.len,
      reason: suspended ? 'suspense-fallback' : missing.length ? 'markers-unmet' : 'below-min-chars',
      missing,
      elapsedMs: elapsed,
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return snap
}

// ── 真实页就绪 helper（negctl 五条真实页臂共用）────────────────────
// 语义：轮询页面直到**调用方指名的 marker** 成立（可传多个候选），返回耗时与最终读数；
// 就绪超时**不清空返回值**——返回 `{ ready:false, reason:'timeout' }`，由调用方判红或如实记账。
//
// 为什么必须收敛到一处：negctl 真实页段原先每条臂各自 `sleep(4000/4500/6000/8000)` + 内联轮询，
// 而真实页的就绪依赖 `GET /api/state`（**实测 14,990,253B = 15MB**）水合 + React 提交，
// 负载敏感（同一 URL 同一份代码不同轮次 1.4s ~ >21s）⇒ 固定 sleep 必然 flaky。
//
// 三条规则（踩过，别违反）：
//   ① marker 必须**独立于被测判据**——不得拿被测表达式自身当就绪条件。反例：F14 臂若用
//      「chips>0」当就绪，选择器一漂移就变成"没就绪→跳过"，判据被自己的失败豁免（假绿）。
//      正确做法：等"预测区已渲染或显式空态"，再让 `judgeF14` 去判 chips。
//   ② 就绪超时**不是跳过**：超时说明页面在该截止内没渲染出来，属页面级事实，调用方应判红并记明读数。
//   ③ 夹具为空（水合完成但数据本身没有）才是跳过，且必须写清原因——「跳过不等于通过」。
//
// marker 形态（两者可混用）：
//   · 页面侧：`{ id, expr: '<页面内 JS 表达式>', ok?: (v) => boolean }`（`ok` 缺省 = 真值即成立）
//   · 宿主侧：`{ id, check: () => v, ok?: (v) => boolean }`（用于"某个响应已到达"这类页面外观测）
// 候选之间是**任一成立即就绪**（`any`）：本文件只服务「等某一类锚点出现」这一种语义，
// 不提供 `all`（需要「多个条件同时成立」时，把条件写进同一个 marker 的 `expr`/`ok` 里）。
//
// `hydration` = `observeStateHydration(page)` 的返回：传了就作为**必过前置（AND）**压在所有候选之上——
// 它表达的就是根因门（15MB 水合已发生），且是页面内表达不出来的宿主侧事实，故不做成普通候选。
export async function waitForLiveReady(page, {
  markers = [], hydration = null, timeoutMs = 30000, intervalMs = 400, label = 'live',
} = {}) {
  const t0 = Date.now()
  const values = {}
  let polls = 0
  let lastError = null
  const base = () => ({ label, values: { ...values }, elapsedMs: Date.now() - t0, polls, lastError, timeoutMs, hydration: hydration ? hydration.stat() : null })
  const parts = []
  if (hydration) parts.push({ id: 'state-hydrated', required: true, check: () => hydration.seen(), ok: Boolean })
  for (const m of markers) parts.push({ ...m, required: false })
  if (!parts.length) return { ...base(), ready: false, reason: 'no-markers', marker: null, value: null }
  const evalMarker = async (m) => {
    if (typeof m.check === 'function') return { value: m.check(), err: null }
    try {
      return { value: await page.evaluate(m.expr), err: null }
    } catch (e) {
      // 导航竞态（Execution context destroyed）等：记为 lastError 后继续轮询，不当作"未就绪"的终局。
      return { value: undefined, err: String(e?.message ?? e).slice(0, 160) }
    }
  }
  while (Date.now() - t0 < timeoutMs) {
    polls++
    const hits = []
    for (const m of parts) {
      const { value, err } = await evalMarker(m)
      if (err) { lastError = `${m.id}: ${err}`; continue }
      values[m.id] = value
      let ok = false
      try { ok = m.ok ? !!m.ok(value) : !!value } catch (e) { lastError = `${m.id} ok() 抛错: ${String(e?.message ?? e).slice(0, 120)}` }
      if (ok) hits.push({ id: m.id, value, required: m.required })
    }
    const reqOk = parts.filter((m) => m.required).every((m) => hits.some((h) => h.id === m.id))
    const opts = hits.filter((h) => !h.required)
    const optN = parts.filter((m) => !m.required).length
    const optOk = optN === 0 ? true : opts.length > 0
    if (reqOk && optOk) {
      const hit = opts[0] ?? hits[0]
      return { ...base(), ready: true, reason: 'marker-satisfied', marker: hit?.id ?? null, value: hit?.value ?? null, satisfied: hits.map((h) => h.id) }
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return { ...base(), ready: false, reason: 'timeout', marker: null, value: null, satisfied: [] }
}

// `/api/state` 水合观测：把"页面就绪依赖 15MB 水合"这一根因变成可读数的证据
// （每条真实页臂都可把 `stat()` 写进 detail，超时时尤其有用）。
// 只读 response 事件，不修改请求；`reset()` 用于"同页第二次导航"重新计时。
export function observeStateHydration(page) {
  const info = { responses: 0, firstAtMs: null, lastAtMs: null, lastBytes: null, t0: Date.now() }
  const onRes = (res) => {
    try {
      if (!/\/api\/state(\?|$)/.test(res.url())) return
      info.responses++
      const at = Date.now() - info.t0
      if (info.firstAtMs == null) info.firstAtMs = at
      info.lastAtMs = at
      const cl = Number(res.headers()['content-length'])
      if (Number.isFinite(cl) && cl > 0) info.lastBytes = cl
    } catch { /* 事件竞态：忽略该条 */ }
  }
  page.on('response', onRes)
  return {
    info,
    reset() { info.responses = 0; info.firstAtMs = null; info.lastAtMs = null; info.lastBytes = null; info.t0 = Date.now() },
    // 供 marker 用：水合响应已到达（页面侧观测不到，故为宿主侧 marker）
    seen: () => info.responses > 0,
    stat() {
      const mb = info.lastBytes == null ? '?' : (info.lastBytes / 1048576).toFixed(1) + 'MB'
      return `state=${info.responses}次/首${info.firstAtMs ?? '-'}ms/${mb}`
    },
  }
}
