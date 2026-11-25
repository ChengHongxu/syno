import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// 字体本地化：替换 Google Fonts CDN
// 只引 latin / latin-ext 子集：中文走系统字体，西里尔、希腊、越南语子集的
// @font-face 规则会让阻塞渲染的 CSS 多出约 11 kB gzip
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-ext-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-ext-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-ext-600.css";
import "@fontsource/inter/latin-700.css";
import "@fontsource/inter/latin-ext-700.css";
import "@fontsource/source-serif-4/latin-400.css";
import "@fontsource/source-serif-4/latin-ext-400.css";
import "@fontsource/source-serif-4/latin-600.css";
import "@fontsource/source-serif-4/latin-ext-600.css";
import "@fontsource/source-serif-4/latin-700.css";
import "@fontsource/source-serif-4/latin-ext-700.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-ext-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-ext-500.css";
import "./styles/tokens.css";
import "./styles/global.css";
import App from "./App.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// 离线缓存 Service Worker：仅在生产构建注册；开发态主动清理历史残留 SW 与缓存，
// 彻底杜绝 Vite 无 hash CSS/JS 被旧 SW Cache-First 劫持导致样式错乱
if ("serviceWorker" in navigator) {
  if (import.meta.env.DEV) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    void Promise.all([
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister()))),
      "caches" in window
        ? caches
            .keys()
            .then((keys) =>
              Promise.all(keys.filter((k) => k.startsWith("syno-")).map((k) => caches.delete(k))),
            )
        : Promise.resolve([]),
    ])
      .then(([unregistered]) => {
        const cleaned = unregistered.some(Boolean);
        if ((hadController || cleaned) && !sessionStorage.getItem("syno_dev_sw_cleaned")) {
          sessionStorage.setItem("syno_dev_sw_cleaned", "1");
          window.location.reload();
        }
      })
      .catch(() => {});
  } else {
    window.addEventListener("load", () => {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .then((reg) => {
          // 有新版本时静默更新
          reg.addEventListener("updatefound", () => {
            reg.installing?.addEventListener("statechange", (e) => {
              const sw = e.target as ServiceWorker;
              if (sw.state === "installed" && navigator.serviceWorker.controller) {
                sw.postMessage({ type: "SKIP_WAITING" });
              }
            });
          });
        })
        .catch(() => {
          // SW 注册失败不影响主应用
        });
    });
  }
}
