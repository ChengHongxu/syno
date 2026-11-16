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
    rollupOptions: {
      output: {
        // 按依赖分组拆包：编辑器栈（Tiptap/ProseMirror/Yjs）只在打开文档时才需要，
        // 登录页和只读视图不该为它付出首屏代价
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return;
          // 编辑器栈连同它的传递依赖一起归组。少列一个就会形成
          // 「editor -> vendor -> editor」的循环：两边互相静态引用，Rollup
          // 无法保持加载顺序。orderedmap / rope-sequence / w3c-keyname 是
          // ProseMirror 的依赖，lib0 是 Yjs 的
          if (/node_modules\/\.pnpm\/(@tiptap|prosemirror-|orderedmap@|rope-sequence@|w3c-keyname@|yjs@|y-protocols@|lib0@|y-prosemirror@|y-indexeddb@|@hocuspocus)/.test(id)) return "editor";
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
      "/api": "http://localhost:8787",
      "/health": "http://localhost:8787",
    },
  },
});
