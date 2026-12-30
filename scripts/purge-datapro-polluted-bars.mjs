#!/usr/bin/env node
// 一次性幂等存量清理：删除 stock_market kind='history'（datapro 日频 bar）中的
// 周末 bar + 复制污染 bar + 脏日期 bar。
//
// 背景（既定三处全修之三）：datapro 日频接口在查询窗口含周末时对
// 周末日期返回填充数据——OHLC/volume 照抄上一根交易日、close 错位替换
// （实测 0175.HK 08-22 周六 bar = 08-21 的 OHLC/vol + 08-20 的 close 18.54）。
// parseBarsItem（server/modules/collect/datapro.mjs）已拦截新数据；本脚本清存量，判据与
// parseBarsItem 共用同一函数 barPollutionFlag，口径不漂移。
//
// 只碰 kind='history'（datapro 管线）：kind='history-5y' 是 Yahoo 5 年回填
// （scripts/backfill-stock-history-yahoo.mjs），其「周末」bar 多为美东时区日期
// 偏移的合法交易日（ASX 周一记为美东周日），不在本治理范围，一律不动。
//
// 幂等：重复跑第二次只会再删 0 根。执行前先停 server（活 WAL 独占写者），
// 跑完按原 env 重启；库备份由调用方先做（惯例 server/blueline.sqlite.pre-*）。
//
// 用法：
//   node scripts/purge-datapro-polluted-bars.mjs            # dry-run 只统计不写
//   node scripts/purge-datapro-polluted-bars.mjs --yes      # 执行清理 + 对账 + 0175 抽验
import { DatabaseSync } from 'node:sqlite'
import { barPollutionFlag } from '../server/modules/collect/datapro.mjs'
import { DB_FILE } from '../server/shared/state-store.mjs'

const yes = process.argv.includes('--yes')
const db = new DatabaseSync(DB_FILE)
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000;')

// 单次全量扫描：逐根 bar 用 barPollutionFlag 判脏（union），另独立统计周末/污染
// 两个维度（重叠的 bar 两个维度都计——与排查基线 64/18 的统计口径一致）。
function scan() {
  const rows = db.prepare(`SELECT ticker, payload FROM stock_market WHERE kind = 'history'`).all()
  const out = { rows: rows.length, total: 0, weekend: 0, pollution: 0, badDate: 0, union: 0, dirty: [] }
  for (const r of rows) {
    let payload = null
    try { payload = JSON.parse(r.payload) } catch { continue }
    const bars = Array.isArray(payload?.bars) ? payload.bars : []
    let prev = null
    for (const b of bars) {
      out.total++
      const flag = barPollutionFlag(b?.date, b, prev)
      prev = b
      const day = String(b?.date ?? '').replace(/\//g, '-').slice(0, 10)
      if (flag === 'bad-date') out.badDate++
      else if (flag === 'pollution') out.pollution++
      const wd = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00Z`).getUTCDay() : -1
      if (wd === 0 || wd === 6) out.weekend++
      if (flag) {
        out.union++
        out.dirty.push({ ticker: r.ticker, date: b?.date, flag, close: b?.close })
      }
    }
  }
  return out
}

console.log(`[purge] 库：${DB_FILE}（${yes ? '--yes 执行模式' : 'dry-run 只统计不写'}）`)
const before = scan()
console.log(`[purge] 清理前：history 行 ${before.rows} / bars ${before.total} / 周末 ${before.weekend} / 复制污染 ${before.pollution} / 脏日期 ${before.badDate} / 去重后待删 ${before.union}`)

if (yes && before.union > 0) {
  const rows = db.prepare(`SELECT ticker, payload FROM stock_market WHERE kind = 'history'`).all()
  db.exec('BEGIN')
  let rowsWritten = 0
  try {
    for (const r of rows) {
      let payload = null
      try { payload = JSON.parse(r.payload) } catch { continue }
      const bars = Array.isArray(payload?.bars) ? payload.bars : []
      const kept = []
      let prev = null
      let removed = 0
      for (const b of bars) {
        const flag = barPollutionFlag(b?.date, b, prev)
        prev = b
        if (flag) removed++
        else kept.push(b)
      }
      if (removed > 0) {
        payload.bars = kept
        db.prepare(`UPDATE stock_market SET payload = ? WHERE ticker = ? AND kind = 'history'`).run(JSON.stringify(payload), r.ticker)
        rowsWritten++
        console.log(`[purge] ${r.ticker}：删 ${removed} 根（剩 ${kept.length}）`)
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    console.error(`[purge] 写入失败已回滚：${err?.message ?? err}`)
    process.exit(1)
  }
  console.log(`[purge] 已写 ${rowsWritten} 行（fetched_at 保留原值，仅换 payload.bars）`)
}

const after = scan()
console.log(`[purge] 清理后：bars ${after.total} / 周末 ${after.weekend} / 复制污染 ${after.pollution} / 脏日期 ${after.badDate} / 待删 ${after.union}`)

// 抽验 0175.HK（本次污染的实锤样本）：末三根 bar 应为 08-19/08-20/08-21，周六假 bar 消失
const row0175 = db.prepare(`SELECT payload FROM stock_market WHERE ticker = '0175.HK' AND kind = 'history'`).get()
if (row0175) {
  const bars = JSON.parse(row0175.payload).bars ?? []
  console.log(`[purge] 0175.HK 末 3 根：${JSON.stringify(bars.slice(-3).map((b) => ({ date: b.date, close: b.close })))}（共 ${bars.length} 根）`)
}

if (yes) {
  if (after.union !== 0) {
    console.error(`[purge] 对账失败：清理后仍剩 ${after.union} 根待删`)
    process.exit(1)
  }
  console.log('[purge] 对账通过：周末 0 / 污染 0 / 脏日期 0')
} else {
  console.log('[purge] dry-run 未写库；确认数字无误后加 --yes 执行')
}
