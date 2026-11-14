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
import { Fragment, Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { normalizeTree } from "@syno/blocks";
import { markdownToInput } from "./markdown.js";
import { treeToDoc } from "./codec.js";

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
/**
 * 纯文本粘贴的降级产出。
 *
 * 普通文本按行拆成段落；但当文本明显是 Markdown 源码时（标题、围栏代码块、
 * 表格、列表、引用），按 Markdown 解析成块。否则从网页复制的 Markdown
 * 会原样进文档，标题和代码块都变成一行行普通文字。
 *
 * 判断要保守：误判的代价是把用户的纯文本改写了，所以至少要有两处块级标记。
 */
export function pasteNodesFromText(text: string, schema: import("@tiptap/pm/model").Schema): import("@tiptap/pm/model").Node[] {
  const raw = text.replace(/\r\n?/g, "\n");
  const stripped = stripPastedFrontmatter(raw);
  const normalized = looksLikeMarkdown(stripped) ? stripped : raw;
  if (looksLikeMarkdown(normalized)) {
    const input = markdownToInput(normalized);
    if (input.length > 0) {
      const tree = normalizeTree(input, "human:paste");
      const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
      return Array.from({ length: doc.childCount }, (_, i) => doc.child(i));
    }
  }
  const paragraph = schema.nodes["paragraph"]!;
  return normalized.split("\n").map((line) => paragraph.create(null, line ? schema.text(line) : undefined));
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
 * slice 是否只有扁平段落（没有标题、列表、代码块、表格等结构）。
 * 纯文本粘贴、VS Code 这类只给等宽 div 的 HTML 解析出来都是这样；
 * 这时文本若是 Markdown，按 Markdown 解析才是用户想要的。
 */
export function isFlatSlice(slice: Slice): boolean {
  let flat = true;
  slice.content.forEach((node) => {
    if (node.type.name !== "paragraph") flat = false;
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
            // 两种情况改走纯文本：解析没产出东西（别让粘贴变成删除）；
            // 或者剪贴板里的 HTML 只是纯文本外壳、而文本本身是 Markdown 源码
            if (!isEmptySlice(slice) && !(isFlatSlice(slice) && looksLikeMarkdown(stripPastedFrontmatter(text)))) {
              return false;
            }
            const { schema } = view.state;
            const nodes = pasteNodesFromText(text, schema);
            if (nodes.length === 0) return false;
            // 直接换掉选区，不走 parse：纯文本已经在手里了
            view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)));
            return true;
          },
        },
      }),
    ];
  },
});
