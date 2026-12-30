/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class"],
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // down=墨绿(跌)。裁决章不跟涨跌色：命中章=黄铜金(brass)、部分章=淡墨灰(ink2)、
        // 未中章=深墨(ink，2026-08-23 产品决定由 ink2 加深)——
        // 未中不用绿/蓝，避免与"跌"或"可点链接"语义歧义；blue 只留给审计/链接（钢印蓝）。
        paper: '#F6F1E4',      // 页面底（新闻纸白）
        paper2: '#EFE8D6',     // 卡片/模块底（台账分栏纸）
        ink: '#201D16',        // 主文字（墨）；未中章/负面结果（2026-08-23 产品决定：miss 章由 ink2 加深到 ink）
        ink2: '#5C5647',       // 次级文字/时间戳（淡墨）；部分章
        rule: '#D9D0BA',       // 栏线/分隔线（hairline）
        up: '#B93526',         // 涨（朱砂红）；由 #C43A2C 加深，保证对 paper2 #EFE8D6 ≥4.5:1（WCAG 普通文本）
        down: '#16725A',       // 跌 / 现货（墨绿）
        blue: '#2E4A6E',       // 审计蓝 / 链接（钢印蓝）
        brass: {
          DEFAULT: '#7A5E1C',  // 金属品类点缀/图标 + 命中章（铜/黄铜）；对 paper/paper2 均 ≥4.5:1 对比度
          // 合成底色把对比度拉到 4.39~4.50（AA 需 4.5，实测「高置信」4.3996 不合格）。
          // deep 只用于**淡底上的文字/图标**（含 hover 态）：对 paper/paper2/brass10/15/20
          // 全部合成底色 ≥5.24:1（见 scripts/test-color-contrast.mjs 机检）；纯 paper 上的
          // brass 文字不受影响、维持原 token。
          deep: '#634A13',
        },
      },
      fontFamily: {
        // 中文走系统字体栈（零体积、国内可用）：标题用系统宋体（Songti SC/SimSun），
        // 正文用系统黑体（PingFang SC/Microsoft YaHei）；Noto 作可选增强留后。
        serif: ['"Noto Serif SC"', '"Songti SC"', 'STSong', 'SimSun', 'serif'],
        sans: ['-apple-system', '"PingFang SC"', '"Microsoft YaHei"', 'system-ui', '"Noto Sans SC"', 'sans-serif'],
        mono: ['"IBM Plex Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      // 唯一例外是印章 .seal 的不规则墨迹圆角（index.css 内联，非 tailwind 类）。
      // full 保留真圆：圆点/胶囊指示条（图例 swatch、轮播指示条、三级列表圆点）是小 UI 元素，
      // 与「卡片/按钮纸张方角」规则不冲突——rounded-full 本就语义为「完全圆」。lg/xl 等仍归 0。
      borderRadius: {
        DEFAULT: '0',
        none: '0',
        sm: '0',
        md: '0',
        lg: '0',
        xl: '0',
        '2xl': '0',
        '3xl': '0',
        full: '9999px',
      },
      boxShadow: {
        xs: "0 1px 2px 0 rgb(0 0 0 / 0.05)",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
}
