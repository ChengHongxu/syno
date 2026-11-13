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
  server: {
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
