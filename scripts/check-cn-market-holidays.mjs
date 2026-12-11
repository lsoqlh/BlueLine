#!/usr/bin/env node
// ci-exempt: 需外网（抓 raw.githubusercontent.com 的 holiday-cn 第三方机读数据集）；断网按设计 exit 2（见下「退出码」）⇒ 纳入无网 CI 必然假红
// CN 休市表离线核对：把 server/shared/cn-market-holidays.mjs 的表与第三方
// 机读数据集 holiday-cn（每年从国务院通知/交易所公告整理，带 papers 出处）逐日对比。
//
// 定位（明确要求）：**只出差异报告、绝不自动写表**。核对 ≠ 真源——真源永远是
// 交易所休市公告（表里逐条带文号/URL）；本脚本的用途是防「将来漂移」（新年度摘录时
// 抄错、或第三方数据集自身出错时，两边对不上就要人工看）。
//
// 口径：只比「周一至周五的休市日」——周末归 nonTradingDayOf 的 IANA 星期判据管，
// 数据集里 isOffDay=false 的调休上班日（如 周六）我方不录也是对的。
//
// 退出码：0 = 一致；1 = 有差异（人工核对）；2 = 拉取失败/数据不可解析（不判定，非红）。
// 用法：node scripts/check-cn-market-holidays.mjs [--year=2026] [--url-base=https://raw.githubusercontent.com/NateScarlet/holiday-cn/master]
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const { CN_MARKET_HOLIDAY_TABLE, CN_MARKET_HOLIDAY_SOURCES } = await import(resolve(HERE, '../server/shared/cn-market-holidays.mjs'))

const args = process.argv.slice(2)
const argOf = (k, d = null) => {
  const hit = args.find((a) => a.startsWith(`--${k}=`))
  return hit ? hit.slice(k.length + 3) : d
}
const URL_BASE = argOf('url-base', 'https://raw.githubusercontent.com/NateScarlet/holiday-cn/master')
const THIS_YEAR = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date()))
const years = argOf('year')
  ? [String(argOf('year'))]
  : [...new Set([...Object.keys(CN_MARKET_HOLIDAY_TABLE), String(THIS_YEAR), String(THIS_YEAR + 1)])].sort()

const isWeekday = (d) => { const wd = new Date(`${d}T00:00:00Z`).getUTCDay(); return wd >= 1 && wd <= 5 }

async function fetchDataset(year) {
  const url = `${URL_BASE}/${year}.json`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 20_000)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (res.status === 404) return { ok: false, missing: true, url }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, url }
    const j = await res.json()
    const days = Array.isArray(j?.days) ? j.days : []
    // 该仓库对「当年通知尚未发布」给的是 days: [] 占位（如 2027 现在）——按未发布处理，
    // 不算差异也不算失败（次年通知通常 11-12 月才出，本脚本那时再跑才有意义）。
    if (!days.length) return { ok: false, missing: true, url }
    return { ok: true, url, days, papers: j.papers ?? [] }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), url }
  } finally {
    clearTimeout(timer)
  }
}

let diffs = 0
let decided = 0
for (const year of years) {
  const ours = CN_MARKET_HOLIDAY_TABLE[year]
  const src = CN_MARKET_HOLIDAY_SOURCES[year]
  console.log(`\n═══ ${year} ═══`)
  console.log(`  本表：${Array.isArray(ours) ? `${ours.length} 个工作日休市日` : '无（未录 → fail-open）'}` +
    (src ? ` | 真源：${src.id}（${src.url}）` : ''))
  const ds = await fetchDataset(year)
  if (!ds.ok) {
    if (ds.missing) {
      console.log(`  数据集：未发布该年（占位/404，跳过不判定）${ds.url}`)
    } else {
      console.log(`  数据集：拉取失败（${ds.error}）→ 不判定 ${ds.url}`)
      process.exitCode = process.exitCode || 2
    }
    continue
  }
  const theirs = new Set(ds.days.filter((d) => d?.isOffDay === true && /^\d{4}-\d{2}-\d{2}$/.test(String(d?.date))).map((d) => d.date).filter(isWeekday))
  console.log(`  数据集：${theirs.size} 个工作日休市日（isOffDay=true 且周一至周五）| 出处 papers: ${ds.papers.join(' ')}`)
  if (!Array.isArray(ours)) {
    console.log('  → 缺口：本表未录该年（数据集有数据）。**报告项，不自动写表**。')
    diffs++
    continue
  }
  decided++
  const mine = new Set(ours)
  const onlyMine = [...mine].filter((d) => !theirs.has(d)).sort()
  const onlyTheirs = [...theirs].filter((d) => !mine.has(d)).sort()
  if (!onlyMine.length && !onlyTheirs.length) {
    console.log(`  ✓ 逐日一致（${mine.size} 天）`)
  } else {
    diffs++
    console.log(`  ✗ 有差异：`)
    if (onlyMine.length) console.log(`     仅本表有（第三方未列）：${onlyMine.join(', ')}`)
    if (onlyTheirs.length) console.log(`     仅第三方有（本表缺）：${onlyTheirs.join(', ')}`)
    console.log('     → 人工核对交易所公告原文后再决定是否改表（本脚本绝不写表）。')
  }
}

console.log(`\n结论：${decided} 年参与比对，差异 ${diffs} 年。`)
if (!decided) console.log('⚠ 没有任何一年参与比对——若这不是预期（如 --url-base 打错、网络不通），请检查参数/网络。')
if (diffs) process.exit(1)
console.log('（核对通过：本表与第三方数据集一致；真源仍是表内标注的交易所公告，本脚本只做漂移哨兵。）')
