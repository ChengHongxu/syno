/**
 * 单页独立 HTML 与打印导出 PDF 生成器（按需动态加载，零首屏与 openDocJs 开销）。
 */
import { getActiveDocSnapshot, type ActiveDocSnapshot } from "./activeDocExport.ts";

export interface StandaloneHtmlOptions {
  title: string;
  bodyHtml: string;
  font?: "sans" | "serif" | "mono";
  forPrint?: boolean;
  exportedAt?: Date;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeFilename(title: string): string {
  return title.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-").trim().slice(0, 80) || "无标题";
}

function formatExportTime(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function fontStackFor(font: "sans" | "serif" | "mono" | undefined): string {
  if (font === "serif") {
    return '"Source Serif 4", "Noto Serif SC", "Songti SC", Georgia, serif';
  }
  if (font === "mono") {
    return '"JetBrains Mono", "SF Mono", ui-monospace, monospace';
  }
  return 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
}

/** 清理编辑器运行期 DOM 痕迹与潜在危险标签/属性，仅保留干净语义 HTML */
export function sanitizeExportBodyHtml(rawHtml: string, origin = ""): string {
  if (!rawHtml.trim()) return "";

  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<div>${rawHtml}</div>`, "text/html");
    const root = doc.body.firstElementChild;
    if (!root) return "";

    for (const bad of root.querySelectorAll(
      "script, style, iframe, object, embed, form, .ProseMirror-trailingBreak, .ProseMirror-separator, .syno-collab-cursor, .toggle-caret",
    )) {
      bad.remove();
    }

    for (const el of root.querySelectorAll("*")) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (
          name.startsWith("on") ||
          name === "contenteditable" ||
          name === "draggable" ||
          name === "spellcheck" ||
          name === "data-block-id" ||
          name === "data-author" ||
          name === "data-last-edit"
        ) {
          el.removeAttribute(attr.name);
          continue;
        }
        if ((name === "href" || name === "src") && /^\s*(?:javascript|vbscript|data:text\/html):/i.test(val)) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === "src" && origin && val.startsWith("/") && !val.startsWith("//")) {
          el.setAttribute("src", `${origin}${val}`);
        }
      }
      // 导出与打印时默认展开所有折叠块，避免信息被隐藏
      if (el.getAttribute("data-type") === "toggle") {
        el.setAttribute("data-open", "true");
        el.setAttribute("open", "");
      }
      // 将带 data-caption 的图片包进 figure + figcaption，便于独立网页展示图注
      if (el.tagName === "IMG" && el.getAttribute("data-caption") && el.parentElement?.tagName !== "FIGURE") {
        const caption = el.getAttribute("data-caption") ?? "";
        const figure = doc.createElement("figure");
        const figcaption = doc.createElement("figcaption");
        figcaption.textContent = caption;
        el.replaceWith(figure);
        figure.appendChild(el);
        figure.appendChild(figcaption);
      }
    }
    return root.innerHTML;
  }

  // 无 DOM 环境（如 Node 单元测试）下的保守清理
  return rawHtml
    .replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(href|src)\s*=\s*["']\s*javascript:[^"']*["']/gi, "");
}

/**
 * 构建自包含纸墨排版 HTML5 文档（支持直接离线阅读与系统打印转 PDF）。
 */
export function buildStandaloneHtmlDocument(opts: StandaloneHtmlOptions): string {
  const safeTitle = escapeHtml(opts.title.trim() || "无标题");
  const exportedAt = formatExportTime(opts.exportedAt ?? new Date());
  const bodyFont = fontStackFor(opts.font);
  const cleanBody = sanitizeExportBodyHtml(
    opts.bodyHtml,
    typeof window !== "undefined" ? window.location.origin : "",
  );
  const printBar = opts.forPrint
    ? `<div class="syno-print-bar" role="region" aria-label="打印操作">
    <span>PDF 打印预览 · 可在打印对话框中选择「存储为 PDF」</span>
    <button type="button" onclick="window.print()">打印 / 导出 PDF</button>
  </div>`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root {
      --paper: #fdfcfb;
      --surface: #f9f8f7;
      --ink: #2c2c2b;
      --ink-2: #6b6864;
      --ink-3: #85827d;
      --hairline: #e6e5e3;
      --agent: #0f7a6c;
      --agent-wash: #e8f2ef;
      --agent-ink: #0b5a50;
      --accent: #2383e2;
      --code-ink: #cf5148;
      --code-bg: #f6f5f3;
      --warn-bg: #fbf3db;
      --danger-bg: #fdebec;
      --tip-bg: #edf3ec;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--paper);
      color: var(--ink);
      font-family: ${bodyFont};
      font-size: 16px;
      line-height: 1.65;
      -webkit-font-smoothing: antialiased;
    }
    .syno-print-bar {
      position: sticky;
      top: 0;
      z-index: 10;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 24px;
      background: var(--surface);
      border-bottom: 1px solid var(--hairline);
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      font-size: 13px;
      color: var(--ink-2);
    }
    .syno-print-bar button {
      padding: 6px 14px;
      border: none;
      border-radius: 6px;
      background: #196fd2;
      color: #ffffff;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .syno-doc {
      max-width: 760px;
      margin: 0 auto;
      padding: 56px 32px 72px;
    }
    .syno-header {
      margin-bottom: 32px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--hairline);
    }
    .syno-title {
      margin: 0 0 8px;
      font-size: 36px;
      font-weight: 700;
      line-height: 1.25;
      letter-spacing: -0.01em;
    }
    .syno-meta {
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      font-size: 12px;
      color: var(--ink-3);
    }
    .syno-content > * { margin: 0 0 14px; }
    .syno-content h1 { font-size: 28px; font-weight: 600; line-height: 1.3; margin: 32px 0 12px; }
    .syno-content h2 { font-size: 22px; font-weight: 600; line-height: 1.35; margin: 28px 0 10px; }
    .syno-content h3 { font-size: 18px; font-weight: 600; line-height: 1.4; margin: 22px 0 8px; }
    .syno-content p { margin: 0 0 12px; }
    .syno-content strong { font-weight: 600; }
    .syno-content a { color: var(--ink); text-decoration: underline; text-underline-offset: 2px; }
    .syno-content a[href^="/u/"],
    .syno-content .mention {
      display: inline;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--surface);
      text-decoration: none;
      font-weight: 500;
    }
    .syno-content a[href^="/u/"][title^="Agent"] {
      background: var(--agent-wash);
      color: var(--agent-ink);
    }
    .syno-content blockquote {
      margin: 16px 0;
      padding: 8px 16px;
      border-left: 3px solid var(--ink);
      color: var(--ink-2);
    }
    .syno-content ul, .syno-content ol { margin: 0 0 14px; padding-left: 24px; }
    .syno-content li { margin: 4px 0; }
    .syno-content ul[data-type="taskList"] { list-style: none; padding-left: 0; }
    .syno-content ul[data-type="taskList"] > li { display: flex; align-items: flex-start; gap: 8px; }
    .syno-content ul[data-type="taskList"] > li[data-checked="true"] > div { text-decoration: line-through; opacity: 0.7; }
    .syno-content ul[data-type="taskList"] input[type="checkbox"] { margin-top: 5px; accent-color: var(--accent); }
    .syno-content :not(pre) > code {
      font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
      font-size: 0.88em;
      padding: 2px 5px;
      border-radius: 4px;
      background: var(--code-bg);
      color: var(--code-ink);
    }
    .syno-content pre {
      margin: 16px 0;
      padding: 16px 18px;
      border-radius: 8px;
      background: var(--code-bg);
      border: 1px solid var(--hairline);
      overflow-x: auto;
      font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
      font-size: 13px;
      line-height: 1.6;
    }
    .syno-content pre code { background: none; color: inherit; padding: 0; }
    .syno-content mark { padding: 0 3px; border-radius: 3px; background: var(--warn-bg); color: inherit; }
    .syno-content hr { border: none; height: 1px; background: var(--hairline); margin: 24px 0; }
    .syno-content table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px; }
    .syno-content th, .syno-content td { border: 1px solid var(--hairline); padding: 8px 12px; text-align: left; vertical-align: top; }
    .syno-content th { background: var(--surface); font-weight: 600; }
    .syno-content [data-type="callout"] {
      margin: 16px 0;
      padding: 12px 16px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--surface);
    }
    .syno-content [data-type="callout"][data-tone="warn"] { background: var(--warn-bg); }
    .syno-content [data-type="callout"][data-tone="danger"] { background: var(--danger-bg); }
    .syno-content [data-type="callout"][data-tone="tip"] { background: var(--tip-bg); }
    .syno-content [data-type="toggle"] {
      margin: 12px 0;
      padding: 8px 12px;
      border-left: 2px solid var(--hairline);
    }
    .syno-content .toggle-title { font-weight: 600; margin-bottom: 6px; }
    .syno-content .syno-column-list { display: flex; gap: 24px; align-items: flex-start; }
    .syno-content .syno-column { flex: 1; min-width: 0; }
    .syno-content figure { margin: 16px 0; text-align: center; }
    .syno-content img { max-width: 100%; height: auto; border-radius: 6px; }
    .syno-content figcaption { margin-top: 6px; font-size: 12px; color: var(--ink-3); }
    .syno-empty { color: var(--ink-3); font-style: italic; }
    @page { margin: 18mm 16mm; }
    @media print {
      html, body { background: #ffffff; }
      .syno-print-bar { display: none !important; }
      .syno-doc { max-width: none; padding: 0; }
      .syno-content h1, .syno-content h2, .syno-content h3 { break-after: avoid; }
      .syno-content pre, .syno-content table, .syno-content [data-type="callout"], .syno-content figure { break-inside: avoid; }
    }
  </style>
</head>
<body>
  ${printBar}
  <article class="syno-doc">
    <header class="syno-header">
      <h1 class="syno-title">${safeTitle}</h1>
      <div class="syno-meta">导出自 Syno · ${escapeHtml(exportedAt)}</div>
    </header>
    <main class="syno-content">
      ${cleanBody || '<p class="syno-empty">（空文档）</p>'}
    </main>
  </article>
</body>
</html>`;
}

export function captureCurrentDocumentSnapshot(fallbackTitle: string): ActiveDocSnapshot {
  const registered = getActiveDocSnapshot();
  if (registered) {
    return {
      title: registered.title || fallbackTitle || "无标题",
      bodyHtml: registered.bodyHtml,
      font: registered.font,
    };
  }
  const editorWrap = document.querySelector<HTMLElement>('[data-testid="editor-wrap"]');
  const prose = editorWrap?.querySelector<HTMLElement>(".tiptap");
  const fontAttr = editorWrap?.getAttribute("data-font");
  const font = fontAttr === "serif" || fontAttr === "mono" ? fontAttr : "sans";
  return {
    title: fallbackTitle || "无标题",
    bodyHtml: prose?.innerHTML ?? "",
    font,
  };
}

export function downloadStandaloneHtml(fallbackTitle: string): void {
  const snapshot = captureCurrentDocumentSnapshot(fallbackTitle);
  const html = buildStandaloneHtmlDocument({
    title: snapshot.title,
    bodyHtml: snapshot.bodyHtml,
    font: snapshot.font,
    forPrint: false,
  });
  const filename = `${safeFilename(snapshot.title)}.html`;
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function openPrintPdfPreview(fallbackTitle: string): void {
  const snapshot = captureCurrentDocumentSnapshot(fallbackTitle);
  const html = buildStandaloneHtmlDocument({
    title: snapshot.title,
    bodyHtml: snapshot.bodyHtml,
    font: snapshot.font,
    forPrint: true,
  });

  const popup = window.open("", "_blank");
  if (popup) {
    try {
      popup.document.open();
      popup.document.write(html);
      popup.document.close();
      popup.opener = null;
      const triggerPrint = () => {
        try {
          popup.focus();
          popup.print();
        } catch {
          // 若浏览器拦截自动打印，保留预览页上的手动打印按钮
        }
      };
      if (popup.document.readyState === "complete") {
        window.setTimeout(triggerPrint, 180);
      } else {
        popup.addEventListener("load", () => window.setTimeout(triggerPrint, 120), { once: true });
      }
      return;
    } catch {
      popup.close();
    }
  }

  // 若浏览器拦截了弹窗，静默降级到隐藏 iframe 打印，不带任何应用侧栏/顶栏噪声
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  document.body.appendChild(iframe);

  const cleanup = () => {
    iframe.remove();
  };

  const frameWin = iframe.contentWindow;
  const frameDoc = iframe.contentDocument;
  if (!frameWin || !frameDoc) {
    cleanup();
    throw new Error("当前浏览器环境不支持打印导出");
  }
  frameDoc.open();
  frameDoc.write(html);
  frameDoc.close();
  frameWin.addEventListener("afterprint", cleanup, { once: true });
  window.setTimeout(cleanup, 60_000);
  window.setTimeout(() => {
    frameWin.focus();
    frameWin.print();
  }, 150);
}
