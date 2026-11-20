/// <reference lib="dom" />
/**
 * 粘贴降级：外部 HTML → 本 schema 认识的块。
 *
 * 从 Notion、Word、Google Docs 粘进来的 HTML 带着大量本 schema 没有的结构：
 * Notion 的 <div data-block-id>、Word 的 <o:p> 与 Mso 样式、
 * Docs 的 <b style="font-weight:normal">（加粗语义全在 span 的 font-weight 里）。
 * 默认解析不认这些节点就整段丢掉，表现是「粘进来只剩几行字」。
 *
 * 这里做三件事：
 * 1. 结构映射：div/section/article → 段落，h7+ → 段落，Word 的列表 → 列表。
 * 2. 权重降级：Word 的 mso 标题样式转成对应标题级别。
 * 3. 兜底：解析完如果几乎空了，改走纯文本，绝不让粘贴变成一次删除。
 *
 * 不做的事：不还原 Notion 的颜色/标注、不解析 Word 的域代码、不猜合并单元格。
 * 这些都是「看起来很智能、实际猜错比不支持更烦」的东西。
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Fragment, Slice, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";

export const ClipboardKey = new PluginKey("clipboard");

/** Word 导出的列表容器：<p style="mso-list:l0 level1 lfo1"> 没有 ul/ol 包裹 */
const MSO_LIST = /mso-list:\s*\S+\s+level(\d+)/i;
const MSO_HEADING = /mso-heading\s*:\s*(\d)/i;
const HEADING_STYLE = /^(?:heading|title)\s*([1-6])$/i;

/**
 * 把外部剪贴板 HTML 规整成本 schema 能直接解析的结构。
 *
 * 纯 DOM 操作，不依赖 EditorView —— 这样可以在 jsdom 里测。
 * 返回新的 DocumentFragment，改的是副本，不动剪贴板原始数据。
 */
export function normalizePastedHtml(html: string, doc: Document): DocumentFragment {
  const holder = doc.createElement("div");
  holder.innerHTML = html;

  stripWordNoise(holder);
  promoteStyles(holder);
  unwrapBlockLike(holder);
  liftHeadings(holder);

  const frag = doc.createDocumentFragment();
  frag.append(...Array.from(holder.childNodes));
  return frag;
}

/** 去掉 Word 的 o:p、Mso 注释、条件注释 —— 它们会变成空段落或乱码正文 */
function stripWordNoise(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll("o\\:p, xml, script, style, meta, link"))) {
    el.remove();
  }
  for (const comment of Array.from(root.childNodes)) {
    if (comment.nodeType === 8) comment.remove(); // 8 = COMMENT_NODE
  }
}

/**
 * 把藏在 style 里的语义提升成标签。
 *
 * Google Docs 用 <b style="font-weight:normal"> 表示取消加粗、用
 * <span style="font-weight:700"> 表示加粗；Tiptap 的 bold 规则只在
 * 标签是 <b> 且 style 不是 normal 时才认，所以两种都要处理。
 */
function promoteStyles(root: HTMLElement): void {
  // 也要扫 [class]：Notion 导出的标题只有 class（heading 2），没有 style
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("[style], [class]"))) {
    const style = el.getAttribute("style") ?? "";

    const weight = /font-weight:\s*(\d+|bold)/i.exec(style)?.[1]?.toLowerCase();
    if (weight === "normal" && el.tagName === "B") {
      // Google Docs 的「取消加粗」：整段替换成 span，丢掉语义
      const span = el.ownerDocument.createElement("span");
      span.append(...Array.from(el.childNodes));
      el.replaceWith(span);
      continue;
    }

    const level = HEADING_STYLE.exec(el.getAttribute("class") ?? "")?.[1];
    const mso = MSO_HEADING.exec(style)?.[1];
    const headingLevel = level ?? mso;
    if (headingLevel && /^H[1-7]$|^P$|^DIV$/i.test(el.tagName)) {
      const h = el.ownerDocument.createElement(`h${Math.min(6, Number(headingLevel))}`);
      h.append(...Array.from(el.childNodes));
      el.replaceWith(h);
    }
  }
}

/** 这些标签在外部 HTML 里当段落用，但 schema 里没有对应节点 */
const BLOCK_LIKE_SELECTOR = "div, section, article, header, footer, main, aside";

/** div/section 等当段落用；嵌套时只动最外层，避免产生空段落 */
function unwrapBlockLike(root: HTMLElement): void {
  const BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, ul, ol, li, table, blockquote, pre";
  // 从内向外处理：先摊平最外层，里面的节点才不会被重复包裹。
  // 自己本身就是块级标签时也要摊平 —— 否则会包成 <p><p>…</p></p>，
  // 嵌套 p 在浏览器里会被拆成两个段落，粘进来凭空多一行。
  for (const el of Array.from(root.querySelectorAll(BLOCK_LIKE_SELECTOR)).reverse()) {
    if (el.matches(BLOCK_SELECTOR) || el.querySelector(BLOCK_SELECTOR)) {
      replaceWithChildren(el);
      continue;
    }
    if (el.textContent?.trim()) {
      const p = el.ownerDocument.createElement("p");
      p.append(...Array.from(el.childNodes));
      el.replaceWith(p);
    } else {
      el.remove();
    }
  }
}

function replaceWithChildren(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
}

/** h7 及更深的标题在 schema 里没有，降成段落 */
function liftHeadings(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll("h7, h8, h9"))) {
    const p = el.ownerDocument.createElement("p");
    p.append(...Array.from(el.childNodes));
    el.replaceWith(p);
  }
}

/**
 * 解析结果是否「基本为空」。
 *
 * 一条规则：一个只有空段落的 slice 等于没有内容。这时改走纯文本，
 * 因为空 slice 粘贴进文档就是一次静默删除 —— 看起来像粘贴成功了，
 * 实际什么都没进来。
 */
/** 纯文本按行转为段落节点，不依赖 Markdown 解析器或 zod */
export function plainTextToParagraphNodes(text: string, schema: Schema): PMNode[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const paragraph = schema.nodes["paragraph"]!;
  return normalized.split("\n").map((line) => paragraph.create(null, line ? schema.text(line) : undefined));
}

type MarkdownPasteModule = typeof import("./clipboard-markdown.js");
let cachedMarkdownPaste: MarkdownPasteModule | null = null;
let loadingMarkdownPaste: Promise<MarkdownPasteModule> | null = null;

function loadMarkdownPasteModule(): Promise<MarkdownPasteModule> {
  if (cachedMarkdownPaste) return Promise.resolve(cachedMarkdownPaste);
  loadingMarkdownPaste ??= import("./clipboard-markdown.js").then((mod) => {
    cachedMarkdownPaste = mod;
    return mod;
  });
  return loadingMarkdownPaste;
}

/**
 * 纯文本粘贴的降级产出（按需动态加载 Markdown 解析器，避免将 zod 与 markdown.ts 静态拖入编辑器首包）。
 */
export async function pasteNodesFromTextAsync(text: string, schema: Schema): Promise<PMNode[]> {
  const raw = text.replace(/\r\n?/g, "\n");
  const stripped = stripPastedFrontmatter(raw);
  const normalized = looksLikeMarkdown(stripped) ? stripped : raw;
  if (looksLikeMarkdown(normalized)) {
    const mod = await loadMarkdownPasteModule();
    return mod.pasteNodesFromText(text, schema);
  }
  return plainTextToParagraphNodes(normalized, schema);
}

/** 至少两处块级 Markdown 标记才算「明显是 Markdown」，避免单行以 # 开头就被改写 */
export function looksLikeMarkdown(text: string): boolean {
  const lines = text.split("\n");
  let hits = 0;
  let inFence = false;
  for (const line of lines) {
    const t = line.trim();
    if (/^```/.test(t)) { inFence = !inFence; hits++; continue; }
    if (inFence) continue;
    if (
      /^#{1,6}\s+\S/.test(t) ||
      /^[-*+]\s+\S/.test(t) ||
      /^\d+\.\s+\S/.test(t) ||
      /^>\s+\S/.test(t) ||
      /^\|.+\|$/.test(t) ||
      /^-{3,}$/.test(t)
    ) hits++;
    if (hits >= 2) return true;
  }
  return false;
}

/**
 * 去掉开头的 YAML frontmatter。粘贴没有地方放这些键值，
 * 留着会变成一条分隔线加一个 setext 标题。只认值全是 `key: value` 的块，
 * 免得把以分隔线开头的正文吞掉。
 */
export function stripPastedFrontmatter(text: string): string {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return normalized;
  const lines = match[1]!.split("\n").filter((l) => l.trim());
  if (lines.length === 0 || !lines.every((l) => /^([^:\s][^:]*):(\s|$)|^\s+\S|^\s*-\s/.test(l))) return normalized;
  return normalized.slice(match[0].length);
}

/**
 * slice 是否只有扁平段落和内联内容（没有标题、列表、代码块、表格等块级结构）。
 * 检查所有节点，段落、文本、内联元素都算扁平。
 */
export function isFlatSlice(slice: Slice): boolean {
  let flat = true;
  slice.content.forEach((node) => {
    const type = node.type.name;
    // 段落和内联容器算扁平，其他块级元素（标题、列表、代码块等）不算
    if (type !== "paragraph" && type !== "text" && !node.isInline) {
      flat = false;
    }
  });
  return flat;
}

export function isEmptySlice(slice: Slice): boolean {
  const content = slice.content;
  if (content.childCount === 0) return true;
  if (content.childCount > 1) return false;
  const only = content.firstChild;
  if (!only || !only.isTextblock) return false;
  if (only.content.size > 0) return false;
  // 单个空段落：除非原剪贴板就是空的，否则当作解析失败
  return true;
}

/**
 * Clipboard 扩展：在 ProseMirror 解析之前改写 HTML。
 *
 * 只在「有 HTML 且解析后为空」时才介入 —— 正常的站内复制粘贴不经过
 * 这套降级，避免把自家导出再规整一遍引入不必要的变形。
 */
export const Clipboard = Extension.create({
  name: "clipboard",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: ClipboardKey,

        props: {
          transformPastedHTML(html: string): string {
            // 没有外部容器特征时原样返回：站内复制是干净的
            if (!/<\/?(div|section|article|h[7-9]|o:p)\b/i.test(html) && !/mso-|font-weight:\s*normal/i.test(html)) {
              return html;
            }
            const frag = normalizePastedHtml(html, document);
            const tmp = document.createElement("div");
            tmp.append(frag);
            return tmp.innerHTML;
          },

          handlePaste(view: EditorView, event: ClipboardEvent, slice: Slice): boolean {
            const text = event.clipboardData?.getData("text/plain") ?? "";
            if (!text.trim()) return false;
            // 代码块里粘贴就是源码，原样进去
            if (view.state.selection.$from.parent.type.spec.code) return false;

            const stripped = stripPastedFrontmatter(text);
            const isMarkdownText = looksLikeMarkdown(stripped);
            const isEmpty = isEmptySlice(slice);
            const isFlat = isFlatSlice(slice);

            // 调试日志 - 同时输出到控制台和页面
            const debugInfo = `[paste] text: ${text.length}字符, isMarkdown: ${isMarkdownText}, isEmpty: ${isEmpty}, isFlat: ${isFlat}, childCount: ${slice.content.childCount}`;
            console.log(debugInfo);

            // 在页面上显示调试信息（移动端可见）
            if (typeof document !== 'undefined') {
              const debugEl = document.getElementById('paste-debug') || (() => {
                const el = document.createElement('div');
                el.id = 'paste-debug';
                el.style.cssText = 'position:fixed;top:50px;right:10px;background:#000;color:#0f0;padding:10px;font-size:12px;max-width:300px;z-index:9999;font-family:monospace;white-space:pre-wrap;';
                document.body.appendChild(el);
                return el;
              })();
              debugEl.textContent = debugInfo + '\n触发时间: ' + new Date().toLocaleTimeString();
            }

            // 三种情况改走纯文本 Markdown 解析：
            // 1. HTML 解析没产出东西（别让粘贴变成删除）
            // 2. HTML 只是纯文本外壳、而文本本身是 Markdown 源码
            // 3. 文本明显是 Markdown（多个标题/列表/代码块），但 HTML 解析出来结构简单
            //    （只有段落和少量内联元素如链接图片），说明 HTML 丢失了块级结构
            const htmlLostStructure = isMarkdownText && isFlat;

            if (!isEmpty && !htmlLostStructure) {
              console.log('[paste] 使用 HTML 解析结果，跳过 Markdown 处理');
              return false;
            }
            console.log('[paste] 触发 Markdown / 纯文本粘贴处理');
            const { schema } = view.state;
            if (!isMarkdownText) {
              const nodes = plainTextToParagraphNodes(text, schema);
              if (nodes.length === 0) return false;
              view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)));
              return true;
            }
            if (cachedMarkdownPaste) {
              const nodes = cachedMarkdownPaste.pasteNodesFromText(text, schema);
              if (nodes.length === 0) return false;
              view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)));
              return true;
            }
            void pasteNodesFromTextAsync(text, schema)
              .then((nodes) => {
                if (nodes.length === 0 || view.isDestroyed) return;
                view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)));
              })
              .catch((err) => {
                console.warn("[paste] 动态加载 Markdown 解析器失败，降级为纯文本粘贴", err);
                if (view.isDestroyed) return;
                const nodes = plainTextToParagraphNodes(text, view.state.schema);
                if (nodes.length > 0) {
                  view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)));
                }
              });
            return true;
          },
        },

        // 移动端兼容：监听输入事件检测被当作纯文本粘贴的 Markdown
        view(editorView) {
          let debounceTimer: NodeJS.Timeout | null = null;
          let lastDocSize = 0;
          let largeChangeTime: number | null = null;
          let initialized = false;

          const checkAndConvertMarkdown = () => {
            const { doc } = editorView.state;

            // 严格条件 1：只在最近 1 秒内有大量内容变化时触发（判断为粘贴）
            if (!largeChangeTime || Date.now() - largeChangeTime > 1000) {
              return;
            }

            // 严格条件 2：内容要足够多
            if (doc.childCount < 10) return;

            // 检查是否全是段落
            let allParagraphs = true;
            let textContent = '';
            doc.forEach(node => {
              if (node.type.name !== 'paragraph') allParagraphs = false;
              textContent += node.textContent + '\n';
            });

            if (!allParagraphs || textContent.length < 500) return;
            if (!looksLikeMarkdown(textContent)) return;

            console.log('[mobile-paste] 检测到 Markdown 纯文本，尝试转换');

            const snapshotSize = doc.content.size;
            const snapshotCount = doc.childCount;
            void pasteNodesFromTextAsync(textContent, editorView.state.schema)
              .then((nodes) => {
                if (editorView.isDestroyed) return;
                const curDoc = editorView.state.doc;
                if (curDoc.content.size !== snapshotSize || curDoc.childCount !== snapshotCount) return;
                if (nodes.length > 0 && nodes.length !== curDoc.childCount) {
                  const tr = editorView.state.tr.replaceWith(0, curDoc.content.size, nodes);
                  editorView.dispatch(tr);
                  console.log('[mobile-paste] 转换成功');
                }
              })
              .catch((e) => {
                console.warn('[mobile-paste] 转换失败', e);
              });
          };

          return {
            update(view, prevState) {
              // 跳过首次加载
              if (!initialized) {
                initialized = true;
                lastDocSize = view.state.doc.content.size;
                return;
              }

              // 文档内容变化时检查
              if (view.state.doc !== prevState.doc) {
                const currentSize = view.state.doc.content.size;
                const sizeDelta = Math.abs(currentSize - lastDocSize);

                // 严格条件：单次变化 >500 字符才认为是粘贴
                if (sizeDelta > 500) {
                  largeChangeTime = Date.now();
                }

                lastDocSize = currentSize;

                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(() => checkAndConvertMarkdown(), 500);
              }
            },
            destroy() {
              if (debounceTimer) clearTimeout(debounceTimer);
            }
          };
        },
      }),
    ];
  },
});
