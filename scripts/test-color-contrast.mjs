#!/usr/bin/env node
// 黄铜淡底文字对比度契约（CI 机检、纯函数零库零网）。
//
// 背景：「高置信」等徽章用 `border-brass/40 bg-brass/10 text-brass`：黄铜 #7A5E1C 压在
// 10% 黄铜淡底（再叠在 paper/paper2 或 blue/5 区块上）时，合成底色把对比度拉到
// 4.388~4.50（实测「高置信」4.3996，低于 WCAG AA 普通文本 4.5:1）。
// 处置：新增 `brass.deep`（#634A13，仅用于淡底上的文字/图标），对全部相关合成底色
// （含 hover 的 15%/20% 淡底）≥5.24:1；纸底上的普通 brass 文字维持原 token。
//
// 本脚本断言：
//   1) 从 tailwind.config.js 读出的 deep 色对 paper/paper2/brass10/15/20/blue5 合成底 ≥4.5；
//   2) 负控：原 brass 色确实在某个合成底不达标（证明检测非空转）；
//   3) 源码里凡同一 class 串同时含 `bg-brass/…` 与 `text-brass` 的，必须用 `text-brass-deep`；
//   4) `text-brass-deep` 真的被使用（不是只加 token 没用）。
// 运行：node scripts/test-color-contrast.mjs   （exit 0 = 全过）

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let checks = 0
let failed = 0
const failures = []
const ok = (cond, label, detail = '') => {
  checks++
  if (!cond) { failed++; failures.push(label); console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`) }
}

// ── 色值/对比度工具（WCAG 2.x relative luminance）─────────────────────────────
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const luminance = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export const contrast = (fg, bg) => {
  const L1 = luminance(hexToRgb(fg))
  const L2 = luminance(hexToRgb(bg))
  const [hi, lo] = L1 > L2 ? [L1, L2] : [L2, L1]
  return (hi + 0.05) / (lo + 0.05)
}
const blend = (fgHex, bgHex, alpha) => {
  const f = hexToRgb(fgHex)
  const b = hexToRgb(bgHex)
  const mixed = f.map((v, i) => v * alpha + b[i] * (1 - alpha))
  return '#' + mixed.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()
}

// ── 1) 从 tailwind.config.js 取 token（单一真源，不在本脚本重写色值）──────────
const tailwind = readFileSync(join(ROOT, 'tailwind.config.js'), 'utf8')
const m = /brass:\s*\{[\s\S]*?DEFAULT:\s*'(#[0-9a-fA-F]{6})'[\s\S]*?deep:\s*'(#[0-9a-fA-F]{6})'/.exec(tailwind)
ok(Boolean(m), 'tailwind.config.js 含 brass.DEFAULT 与 brass.deep', m ? '' : '未匹配到 brass 配置')
if (m) {
  const BRASS = m[1].toUpperCase()
  const BRASS_DEEP = m[2].toUpperCase()
  const PAPER = '#F6F1E4'
  const PAPER2 = '#EFE8D6'
  const BLUE5_ON_PAPER = blend('#2E4A6E', PAPER, 0.05)
  const backgrounds = {
    paper: PAPER,
    paper2: PAPER2,
    'brass/10@paper': blend(BRASS, PAPER, 0.1),
    'brass/10@paper2': blend(BRASS, PAPER2, 0.1),
    'brass/15@paper': blend(BRASS, PAPER, 0.15),
    'brass/15@paper2': blend(BRASS, PAPER2, 0.15),
    'brass/20@paper': blend(BRASS, PAPER, 0.2),
    'brass/20@paper2': blend(BRASS, PAPER2, 0.2),
    'brass/10@blue5@paper': blend(BRASS, BLUE5_ON_PAPER, 0.1),
    'brass/20@blue5@paper': blend(BRASS, BLUE5_ON_PAPER, 0.2),
  }
  for (const [name, bg] of Object.entries(backgrounds)) {
    const ratio = contrast(BRASS_DEEP, bg)
    ok(ratio >= 4.5, `brass.deep ${BRASS_DEEP} on ${name} ≥4.5`, `${ratio.toFixed(3)}`)
  }
  // 2) 负控：原 brass 至少在一个合成底不达标（否则本闸无意义）
  const anyFail = Object.entries(backgrounds).some(([, bg]) => contrast(BRASS, bg) < 4.5)
  ok(anyFail, '负控：原 brass 在黄铜淡底上确实 <4.5（检测器非空转）')
  // 记录实测最低值，便于日志审计
  const minDeep = Math.min(...Object.values(backgrounds).map((bg) => contrast(BRASS_DEEP, bg)))
  console.log(`  · brass.deep 最低对比度 ${minDeep.toFixed(3)}:1（阈值 4.5）`)
}

// ── 3) 源码扫描：黄铜淡底上的文字必须用 deep；4) deep 必须被真实使用 ──────────
const walk = (dir) => {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else if (/\.(tsx?|css)$/.test(e.name)) out.push(p)
  }
  return out
}
const files = walk(join(ROOT, 'src'))
let violations = 0
let deepUses = 0
const LEGACY_TEXT = /(?<!-)text-brass(?!-deep)\b/
for (const file of files) {
  const rel = file.replace(ROOT + '/', '')
  for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
    if (LEGACY_TEXT.test(line) && /bg-brass\//.test(line)) {
      violations++
      if (violations <= 8) console.log(`  ✖ ${rel}:${i + 1} 黄铜淡底仍用 text-brass（需 text-brass-deep）：${line.trim().slice(0, 140)}`)
    }
    deepUses += (line.match(/text-brass-deep/g) ?? []).length
  }
}
ok(violations === 0, `黄铜淡底文字全部使用 text-brass-deep（违规 ${violations} 处）`)
ok(deepUses >= 10, `text-brass-deep 已实际接入（${deepUses} 处使用）`)

console.log(`\n黄铜对比度契约：${checks - failed}/${checks} 项通过${failed ? `，${failed} 项失败` : ''}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log('  ·', f)
  process.exitCode = 1
} else {
  console.log('All color-contrast checks passed')
}
