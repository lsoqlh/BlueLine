import path from "path"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { inspectAttr } from 'kimi-plugin-inspect-react'

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  base: '/',
  // kimi-plugin-inspect-react is a dev/inspection tool; keep it out of production builds.
  plugins: [...(command === 'serve' ? [inspectAttr()] : []), react()],
  server: {
    // 固定 IPv4 回环：Node 在 macOS 上解析 localhost 时可能只绑定 [::1]:3000，
    // 导致 http://127.0.0.1:3000 直接拒绝连接。固定后两种写法都可达。
    host: '127.0.0.1',
    port: 3000,
    proxy: {
      // 代理目标可由环境变量覆盖（缺省仍是 http://localhost:8787，行为与改动前逐字相同、向后兼容）。
      //（BLUE_LINE_PORT=8798 BLUE_LINE_STATE_DETAIL_DEFAULT=omit node server/index.mjs），
      // 再用 `BLUE_LINE_API_PROXY=http://localhost:8798 npm run dev -- --port 3002` 把
      // dev server 指过去——不必改端口、不必停项目在用的 8787/3000。
      '/api': process.env.BLUE_LINE_API_PROXY ?? 'http://localhost:8787',
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    rollupOptions: {
 // 双入口（T1，）：`index.html` = App（终端/今日/专题…），
      // `news.html` = `/news` 叙事流水薄壳（不引用 store、不拉 /api/state，见 src/news-main.tsx 注释）。
      // 产物 = dist/index.html + dist/news.html；两者各自预渲染到 dist/prerendered/，
      // 由 Caddy 的 @pp_* 段直出；机检 scripts/check-prerender-wiring.mjs 按路由核对各自的入口脚本。
      input: {
        main: path.resolve(__dirname, 'index.html'),
        news: path.resolve(__dirname, 'news.html'),
      },
    },
  },
}))
