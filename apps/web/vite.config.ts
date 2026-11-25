import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

// 开发期把 /collab（WebSocket）和 /api（REST）代理到 Fastify，避免 CORS 折腾。
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // node:crypto is server-only; stub it for the browser bundle
      "node:crypto": resolve(__dirname, "src/lib/node-crypto-stub.ts"),
    },
  },
  build: {
    // 编辑器 chunk 天生 > 500 kB（Tiptap + ProseMirror + Yjs），它按需加载、不进首屏。
    // 真正的门槛是 scripts/check-budget.mjs 的首屏 / 打开文档预算，这里只消掉通用警告
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        // 按依赖分组拆包：编辑器栈（Tiptap/ProseMirror/Yjs）只在打开文档时才需要，
        // 登录页和只读视图不该为它付出首屏代价
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return;
          // lowlight 的 37 种语言语法包拆进独立异步 chunk，只在文档含代码块时按需拉取，
          // 不占用首屏与普通文档的打开预算（openDocJs 330 KB）
          if (/node_modules\/\.pnpm\/(highlight\.js@[^/]+\/node_modules\/highlight\.js\/(?:es|lib)\/languages\/|lowlight@[^/]+\/node_modules\/lowlight\/lib\/(?:common|all)\.js)/.test(id)) {
            return "code-highlight";
          }
          // KaTeX 拆进独立异步 chunk，仅在文档真实渲染数学公式时按需拉取（不污染首屏与 openDocJs）
          if (/node_modules\/\.pnpm\/katex@/.test(id)) {
            return "katex";
          }
          // Pele（Mermaid 渲染器）走 pele/lazy 按图表类型动态分包，返回 undefined 避免落入首屏 vendor
          if (/node_modules\/\.pnpm\/pele@/.test(id)) {
            return undefined;
          }
          // 编辑器栈连同它的传递依赖一起归组。少列一个就会形成
          // 「editor -> vendor -> editor」的循环：两边互相静态引用，Rollup
          // 无法保持加载顺序。orderedmap / rope-sequence / w3c-keyname 是
          // ProseMirror 的依赖，lib0 是 Yjs 的；tippy / popper / floating-ui / linkify /
          // fast-equals / use-sync-external-store / @lifeomic 只被编辑器弹层、
          // Tiptap React 绑定和 Hocuspocus 重连用，lowlight / highlight.js core / devlop
          // 仅用于编辑器代码块高亮，归进来后首屏不再需要 vendor
          if (/node_modules\/\.pnpm\/(@tiptap|prosemirror-|orderedmap@|rope-sequence@|w3c-keyname@|yjs@|y-protocols@|lib0@|y-prosemirror@|y-indexeddb@|@hocuspocus|@lifeomic|tippy\.js@|@popperjs|@floating-ui|linkifyjs@|fast-equals@|use-sync-external-store@|lowlight@|highlight\.js@|devlop@)/.test(id)) return "editor";
          if (/node_modules\/\.pnpm\/(react@|react-dom@|scheduler@)/.test(id)) return "react";
          if (/node_modules\/\.pnpm\/zod@/.test(id)) return "zod";
          return "vendor";
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      "/collab": {
        target: "ws://localhost:8787",
        ws: true,
      },
      "/api": {
        target: "http://localhost:8787",
        xfwd: true,
      },
      "/.well-known": {
        target: "http://localhost:8787",
        xfwd: true,
      },
      "/oauth": {
        target: "http://localhost:8787",
        xfwd: true,
      },
      "/mcp": {
        target: "http://localhost:8787",
        xfwd: true,
      },
      "/s/": {
        target: "http://localhost:8787",
        xfwd: true,
      },
      "/robots.txt": {
        target: "http://localhost:8787",
        xfwd: true,
      },
      "/health": "http://localhost:8787",
    },
  },
});
