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
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Fragment, Slice, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { normalizeMathLatex } from "./blocks/math.js";
import { hasEmojiShortcode, replaceEmojiShortcodes } from "./emoji.js";

export interface MarkdownPasteEvent {
  plainText: string;
  revertToPlainText: () => boolean;
  revertToCodeBlock: () => boolean;
}

export interface ClipboardOptions {
  /** 自动按 Markdown 粘贴完成后触发（供外层展示「转为纯文本 / 转为代码块」回退提示） */
  onMarkdownPaste?: (event: MarkdownPasteEvent) => void;
}

interface TrackedPasteRange {
  id: number;
  from: number;
  to: number;
  plainText: string;
  invalidated: boolean;
}

interface ClipboardPluginState {
  pendingUpgrade: TrackedPasteRange | null;
  lastMarkdownPaste: TrackedPasteRange | null;
}

interface ClipboardMeta {
  setPendingUpgrade?: TrackedPasteRange | null;
  clearPendingUpgrade?: number | true;
  setLastMarkdownPaste?: TrackedPasteRange | null;
  clearLastMarkdownPaste?: number | true;
}

export const ClipboardKey = new PluginKey<ClipboardPluginState>("clipboard");

/** Word 导出的列表容器：<p style="mso-list:l0 level1 lfo1"> 没有 ul/ol 包裹 */
const MSO_LIST = /mso-list:\s*\S+\s+level(\d+)/i;
const MSO_HEADING = /mso-heading\s*:\s*(\d)/i;
const HEADING_STYLE = /^(?:heading|title)\s*([1-6])$/i;

/** 外部 HTML 具备以下任一结构特征时进入 normalizePastedHtml 规整管线 */
const NEEDS_HTML_NORMALIZE_RE =
  /<\/?(?:div|section|article|h[7-9]|o:p|img|a|mjx-[a-z0-9-]+|math)\b|mso-|font-weight:\s*normal|task-list-item|type\s*=\s*["']?checkbox\b|katex|mjx-|\bmath\b|\b(?:language|lang)-(?:math|katex|latex|tex)\b|data-language\s*=\s*["']?(?:math|katex|latex|tex)\b|class\s*=\s*["'][^"']*\btag\b|\[toc\]/i;

const MATH_LANG_CLASS_RE = /\b(?:language|lang)-(?:math|katex|latex|tex)\b/i;
const MATH_LANG_VALUE_RE = /^(?:math|katex|latex|tex)$/i;
const MATH_CONTAINER_SELECTOR = [
  ".katex-display",
  ".math-block",
  ".math-inline",
  "mjx-container",
  ".katex",
  "span.math",
  "div.math",
  'script[type^="math/tex"]',
].join(", ");
const MATHJAX_V2_SIBLING_SELECTOR =
  ".MathJax, .MathJax_Display, .MathJax_Preview, .MathJax_CHTML, .MathJax_SVG";
const PRESERVED_DIV_SELECTOR = 'div[data-type="math-block"], div[data-type="toc"]';
const EMOJI_SKIP_SELECTOR =
  'code, pre, a, script, style, [data-latex], [data-type="math-block"], [data-type="inline-math"]';

function isSafePastedHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const compact = trimmed.replace(/[\u0000- \u007f]+/g, "");
  if (!compact) return false;
  if (/^(?:https?:\/\/|mailto:)/i.test(compact)) return true;
  if (compact.startsWith("#")) return true;
  if (compact.startsWith("/") && !compact.startsWith("//")) return true;
  if (compact.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(compact)) return false;
  return true;
}

/**
 * 把外部剪贴板 HTML 规整成本 schema 能直接解析的结构。
 *
 * 纯 DOM 操作，不依赖 EditorView —— 这样可以在 jsdom 里测。
 * 返回新的 DocumentFragment，改的是副本，不动剪贴板原始数据。
 */
export function normalizePastedHtml(html: string, doc: Document): DocumentFragment {
  const holder = doc.createElement("div");
  holder.innerHTML = html;

  normalizeMathElements(holder);
  stripWordNoise(holder);
  normalizeTaskLists(holder);
  normalizeTagLinks(holder);
  normalizeLinkedImages(holder);
  promoteStyles(holder);
  unwrapBlockLike(holder);
  liftHeadings(holder);
  unwrapSoleBlockWrappers(holder);
  normalizeTocParagraphs(holder);
  normalizeEmojiTextNodes(holder);

  const frag = doc.createDocumentFragment();
  frag.append(...Array.from(holder.childNodes));
  return frag;
}

function isSoleMeaningfulChildOfBlock(el: Element, root: HTMLElement): boolean {
  const parent = el.parentElement;
  if (!parent || parent === root) return false;
  if (parent.tagName !== "P" && parent.tagName !== "DIV") return false;
  for (const sibling of Array.from(parent.childNodes)) {
    if (sibling === el) continue;
    if (sibling.nodeType === 3 && !sibling.textContent?.trim()) continue;
    if (sibling.nodeType === 8) continue;
    return false;
  }
  return true;
}

function extractLatexFromElement(el: HTMLElement): string {
  if (el.tagName === "SCRIPT") {
    return el.textContent ?? "";
  }
  const directAttr = el.getAttribute("data-latex");
  if (directAttr && directAttr.trim()) return directAttr;
  const nestedDataLatex = el.querySelector("[data-latex]")?.getAttribute("data-latex");
  if (nestedDataLatex && nestedDataLatex.trim()) return nestedDataLatex;

  const texAnnotation =
    el.querySelector('annotation[encoding="application/x-tex"]')?.textContent ??
    el.querySelector("annotation")?.textContent;
  if (texAnnotation && texAnnotation.trim()) return texAnnotation;

  const mathScript = el.querySelector('script[type^="math/tex"]')?.textContent;
  if (mathScript && mathScript.trim()) return mathScript;

  const mathAltText =
    el.querySelector("math[alttext]")?.getAttribute("alttext") ?? el.getAttribute("alttext");
  if (mathAltText && mathAltText.trim()) return mathAltText;

  if (
    el.matches(".math-block, .math-inline, span.math, div.math") &&
    !el.querySelector(".katex-html, mjx-math, svg, .MathJax")
  ) {
    return el.textContent ?? "";
  }
  return "";
}

/** P-1：将外部数学代码块、KaTeX、MathJax 与 Obsidian 公式容器规整为 Syno 的 math-block / inline-math */
function normalizeMathElements(root: HTMLElement): void {
  // 1. <pre><code class="language-math|katex|latex|tex"> 或 <pre data-language="math|...">
  for (const pre of Array.from(root.querySelectorAll("pre"))) {
    if (!root.contains(pre)) continue;
    const code = pre.querySelector("code");
    const preClass = pre.getAttribute("class") ?? "";
    const preLang = (pre.getAttribute("data-language") ?? pre.getAttribute("data-lang") ?? "").trim();
    const codeClass = code?.getAttribute("class") ?? "";
    const codeLang = (code?.getAttribute("data-language") ?? code?.getAttribute("data-lang") ?? "").trim();
    const isMathPre =
      MATH_LANG_CLASS_RE.test(preClass) ||
      MATH_LANG_VALUE_RE.test(preLang) ||
      MATH_LANG_CLASS_RE.test(codeClass) ||
      MATH_LANG_VALUE_RE.test(codeLang);
    if (!isMathPre) continue;

    const latex = normalizeMathLatex((code ?? pre).textContent ?? "");
    const div = pre.ownerDocument.createElement("div");
    div.setAttribute("data-type", "math-block");
    div.setAttribute("data-latex", latex);
    pre.replaceWith(div);
  }

  // 2. 外部 KaTeX / MathJax / Obsidian 公式容器（按文档顺序从外向内，避免 .katex-display > .katex 重复处理）
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(MATH_CONTAINER_SELECTOR))) {
    if (!root.contains(el)) continue;
    if (el.matches('div[data-type="math-block"], span[data-type="inline-math"]')) continue;

    const latex = normalizeMathLatex(extractLatexFromElement(el));
    if (!latex) continue;

    // MathJax v2 在 <script type="math/tex"> 前通常会放视觉渲染节点，先清掉避免正文重复
    if (el.tagName === "SCRIPT") {
      let prev = el.previousSibling;
      while (prev) {
        const nextPrev = prev.previousSibling;
        if (prev.nodeType === 3 && !prev.textContent?.trim()) {
          prev = nextPrev;
          continue;
        }
        if (prev.nodeType === 1 && (prev as Element).matches(MATHJAX_V2_SIBLING_SELECTOR)) {
          prev.parentNode?.removeChild(prev);
          prev = nextPrev;
          continue;
        }
        break;
      }
    }

    const scriptType = el.tagName === "SCRIPT" ? (el.getAttribute("type") ?? "") : "";
    const explicitBlock =
      el.classList.contains("katex-display") ||
      el.classList.contains("math-block") ||
      el.getAttribute("display") === "true" ||
      el.getAttribute("display") === "block" ||
      /mode\s*=\s*display/i.test(scriptType) ||
      el.querySelector('mjx-container[display="true"], .katex-display, math[display="block"], script[type*="mode=display"]') !==
        null;
    const explicitInline = el.classList.contains("math-inline") && !explicitBlock;
    const isBlock =
      explicitBlock ||
      (el.tagName === "DIV" && el.classList.contains("math") && !explicitInline) ||
      (!explicitInline && isSoleMeaningfulChildOfBlock(el, root));

    const replacement = el.ownerDocument.createElement(isBlock ? "div" : "span");
    replacement.setAttribute("data-type", isBlock ? "math-block" : "inline-math");
    replacement.setAttribute("data-latex", latex);
    el.replaceWith(replacement);
  }
}

function firstMeaningfulChild(el: Element): ChildNode | null {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 && !child.textContent?.trim()) continue;
    if (child.nodeType === 8) continue;
    return child;
  }
  return null;
}

function isCheckboxInput(node: ChildNode | null): node is HTMLInputElement {
  return (
    node !== null &&
    node.nodeType === 1 &&
    (node as Element).tagName === "INPUT" &&
    ((node as Element).getAttribute("type") ?? "").toLowerCase() === "checkbox"
  );
}

function findLeadingCheckbox(li: HTMLElement): { checkbox: HTMLInputElement; label?: HTMLElement } | null {
  const first = firstMeaningfulChild(li);
  if (!first) return null;
  if (isCheckboxInput(first)) return { checkbox: first };
  if (first.nodeType !== 1) return null;

  const firstEl = first as HTMLElement;
  if (firstEl.tagName === "LABEL") {
    const inner = firstMeaningfulChild(firstEl);
    if (isCheckboxInput(inner)) return { checkbox: inner, label: firstEl };
    return null;
  }
  if (firstEl.tagName === "P" || firstEl.tagName === "SPAN") {
    const inner = firstMeaningfulChild(firstEl);
    if (isCheckboxInput(inner)) return { checkbox: inner };
    if (inner && inner.nodeType === 1 && (inner as Element).tagName === "LABEL") {
      const deep = firstMeaningfulChild(inner as Element);
      if (isCheckboxInput(deep)) return { checkbox: deep, label: inner as HTMLElement };
    }
  }
  return null;
}

function isTaskListItemEl(li: HTMLElement): boolean {
  return (
    li.getAttribute("data-type") === "taskItem" ||
    li.classList.contains("task-list-item") ||
    findLeadingCheckbox(li) !== null
  );
}

function convertLiToTaskItem(li: HTMLElement): void {
  if (li.getAttribute("data-type") === "taskItem") return;
  const hit = findLeadingCheckbox(li);
  let checked = false;
  if (hit) {
    if (hit.checkbox.hasAttribute("checked")) {
      checked = hit.checkbox.getAttribute("checked")?.toLowerCase() !== "false";
    } else {
      checked = Boolean(hit.checkbox.checked);
    }
    const afterCheckbox = hit.checkbox.nextSibling;
    hit.checkbox.remove();
    if (afterCheckbox && afterCheckbox.nodeType === 3 && afterCheckbox.nodeValue) {
      afterCheckbox.nodeValue = afterCheckbox.nodeValue.replace(/^[ \t]+/, "");
    }
    if (hit.label) {
      const afterLabel = hit.label.nextSibling;
      if (!hit.label.textContent?.trim() && hit.label.children.length === 0) {
        hit.label.remove();
        if (afterLabel && afterLabel.nodeType === 3 && afterLabel.nodeValue) {
          afterLabel.nodeValue = afterLabel.nodeValue.replace(/^[ \t]+/, "");
        }
      } else {
        replaceWithChildren(hit.label);
      }
    }
  } else {
    const dc = li.getAttribute("data-checked");
    checked = dc === "" || dc === "true";
  }
  li.classList.remove("task-list-item");
  li.setAttribute("data-type", "taskItem");
  li.setAttribute("data-checked", checked ? "true" : "false");
}

/** P-2：将 GFM / Obsidian 风格的任务列表（含嵌套任务列表）规整为 Tiptap taskList / taskItem */
function normalizeTaskLists(root: HTMLElement): void {
  for (const ul of Array.from(root.querySelectorAll("ul")).reverse()) {
    if (!root.contains(ul)) continue;
    if (ul.getAttribute("data-type") === "taskList") continue;
    const directLis = Array.from(ul.children).filter((c): c is HTMLElement => c.tagName === "LI");
    if (directLis.length === 0) continue;

    const flags = directLis.map((li) => isTaskListItemEl(li));
    if (!flags.some(Boolean)) continue;

    if (flags.every(Boolean)) {
      ul.setAttribute("data-type", "taskList");
      for (const li of directLis) convertLiToTaskItem(li);
      continue;
    }

    // 混合列表按连续任务项 / 普通项拆分，满足 taskList schema 的 taskItem+ 约束
    const doc = ul.ownerDocument;
    const fragments: HTMLUListElement[] = [];
    let currentList: HTMLUListElement | null = null;
    let currentIsTask: boolean | null = null;

    for (let idx = 0; idx < directLis.length; idx++) {
      const li = directLis[idx]!;
      const isTask = flags[idx]!;
      if (currentList === null || currentIsTask !== isTask) {
        currentList = doc.createElement("ul");
        if (isTask) currentList.setAttribute("data-type", "taskList");
        fragments.push(currentList);
        currentIsTask = isTask;
      }
      if (isTask) convertLiToTaskItem(li);
      currentList.append(li);
    }
    ul.replaceWith(...fragments);
  }
}

/** P-6：Obsidian 导出的标签链接 `<a class="tag" href="#...">` 还原为纯文本 */
function normalizeTagLinks(root: HTMLElement): void {
  for (const a of Array.from(root.querySelectorAll("a"))) {
    const href = a.getAttribute("href")?.trim() ?? "";
    if (a.classList.contains("tag") && href.startsWith("#")) {
      a.replaceWith(a.ownerDocument.createTextNode(a.textContent ?? ""));
    }
  }
}

/** P-3 / B-4：`<a href="..." title="..."><img ...></a>` 提取安全 href/title 到 img 并去掉外层 a */
function normalizeLinkedImages(root: HTMLElement): void {
  for (const a of Array.from(root.querySelectorAll("a"))) {
    if (!root.contains(a)) continue;
    const imgs: HTMLImageElement[] = [];
    let onlyImg = true;
    for (const child of Array.from(a.childNodes)) {
      if (child.nodeType === 3) {
        if (child.textContent?.trim()) {
          onlyImg = false;
          break;
        }
      } else if (child.nodeType === 1 && (child as Element).tagName === "IMG") {
        imgs.push(child as HTMLImageElement);
      } else {
        onlyImg = false;
        break;
      }
    }
    if (!onlyImg || imgs.length !== 1) continue;

    const img = imgs[0]!;
    const href = a.getAttribute("href")?.trim() ?? "";
    if (href && isSafePastedHref(href) && !img.getAttribute("data-href")) {
      img.setAttribute("data-href", href);
    }
    const linkTitle = a.getAttribute("title")?.trim() ?? "";
    if (linkTitle && !img.getAttribute("title")?.trim()) {
      img.setAttribute("title", linkTitle);
    }
    a.replaceWith(img);
  }
}

/** P-3 / P-1：拆掉仅含 `<img>` 或仅含 `<div data-type="math-block">` 的 `<p>`/`<div>`，消除上方多余空段落 */
function unwrapSoleBlockWrappers(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll("p, div")).reverse()) {
    if (!root.contains(el)) continue;
    if (el.matches(PRESERVED_DIV_SELECTOR)) continue;
    const blockChildren: Element[] = [];
    let onlyTargetBlocks = true;
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3) {
        if (child.textContent?.trim()) {
          onlyTargetBlocks = false;
          break;
        }
      } else if (child.nodeType === 8) {
        continue;
      } else if (
        child.nodeType === 1 &&
        ((child as Element).tagName === "IMG" || (child as Element).matches('div[data-type="math-block"]'))
      ) {
        blockChildren.push(child as Element);
      } else {
        onlyTargetBlocks = false;
        break;
      }
    }
    if (onlyTargetBlocks && blockChildren.length > 0) {
      el.replaceWith(...blockChildren);
    }
  }
}

/** P-4：独立纯文本 `[TOC]` 段落转为 `<div data-type="toc"></div>` */
function normalizeTocParagraphs(root: HTMLElement): void {
  for (const p of Array.from(root.querySelectorAll("p"))) {
    if (p.children.length > 0) continue;
    if (/^\[toc\]$/i.test(p.textContent?.trim() ?? "")) {
      const toc = p.ownerDocument.createElement("div");
      toc.setAttribute("data-type", "toc");
      p.replaceWith(toc);
    }
  }
}

/** B-6：在富文本正文文本节点中替换标准 Emoji 短代码，跳过 code / pre / a / 公式节点 */
function normalizeEmojiTextNodes(node: Node): void {
  if (node.nodeType === 3) {
    const val = node.nodeValue;
    if (val && val.includes(":")) {
      const next = replaceEmojiShortcodes(val);
      if (next !== val) node.nodeValue = next;
    }
    return;
  }
  if (node.nodeType === 1 && (node as Element).matches(EMOJI_SKIP_SELECTOR)) {
    return;
  }
  for (const child of Array.from(node.childNodes)) {
    normalizeEmojiTextNodes(child);
  }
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
  const BLOCK_SELECTOR =
    'p, h1, h2, h3, h4, h5, h6, ul, ol, li, table, blockquote, pre, img, hr, div[data-type="math-block"], div[data-type="toc"]';
  // 从内向外处理：先摊平最外层，里面的节点才不会被重复包裹。
  // 自己本身就是块级标签时也要摊平 —— 否则会包成 <p><p>…</p></p>，
  // 嵌套 p 在浏览器里会被拆成两个段落，粘进来凭空多一行。
  for (const el of Array.from(root.querySelectorAll(BLOCK_LIKE_SELECTOR)).reverse()) {
    if (el.matches(PRESERVED_DIV_SELECTOR)) continue;
    if (el.matches(BLOCK_SELECTOR) || el.querySelector(BLOCK_SELECTOR)) {
      replaceWithChildren(el);
      continue;
    }
    if (el.textContent?.trim() || el.querySelector('span[data-type="inline-math"]')) {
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
let customMarkdownPasteLoader: (() => Promise<MarkdownPasteModule>) | null = null;
let pasteBatchSeq = 0;

/** @internal 仅供单测模拟首次粘贴异步加载延迟与竞态 */
export function _setMarkdownPasteLoaderForTest(
  loader: (() => Promise<MarkdownPasteModule>) | null,
): void {
  cachedMarkdownPaste = null;
  loadingMarkdownPaste = null;
  customMarkdownPasteLoader = loader;
}

function loadMarkdownPasteModule(): Promise<MarkdownPasteModule> {
  if (cachedMarkdownPaste) return Promise.resolve(cachedMarkdownPaste);
  loadingMarkdownPaste ??= (customMarkdownPasteLoader ? customMarkdownPasteLoader() : import("./clipboard-markdown.js"))
    .then((mod) => {
      cachedMarkdownPaste = mod;
      return mod;
    })
    .catch((err) => {
      loadingMarkdownPaste = null;
      throw err;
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

const INLINE_MD_LINK_RE = /!?\[[^\]\n]+\]\((?:https?:\/\/|\/|#)[^)\s]+\)/;
const INLINE_MD_BOLD_RE = /(?:^|[^\w*])\*\*[^\s*](?:[^*\n]*?[^\s*])?\*\*(?!\*)/;
const INLINE_MD_STRIKE_RE = /(?:^|[^~])~~[^\s~](?:[^~\n]*?[^\s~])?~~(?!~)/;

function isLikelyMathExpression(inner: string): boolean {
  // 排除纯数字或货币符号尾缀（如 $100 / $5- / $1,000.50）
  if (/^\d[\d,.\s]*[-–—~/+,]*$/.test(inner)) return false;
  const hasLatexSignal = /\\[a-zA-Z]+|[_^{}]/.test(inner);
  // 排除「数字 + 空格 + 英文单词」且无数学信号的短语（如 $5 to$10）
  if (/^\d[\d,.]*\s+[a-zA-Z]/.test(inner) && !hasLatexSignal && !/[=<>]/.test(inner)) {
    return false;
  }
  if (hasLatexSignal) return true;
  if (/[a-zA-Z0-9)\]}]\s*[=<>+\-*/]\s*[a-zA-Z0-9(\[{]/.test(inner)) {
    const words = inner.match(/\b[a-zA-Z]{2,}\b/g) ?? [];
    if (words.length >= 3) return false;
    return true;
  }
  if (/^[a-zA-Z]\([a-zA-Z0-9,\s]+\)$/.test(inner)) return true;
  return false;
}

function hasInlineLatexMath(line: string): boolean {
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(line.slice(i))![0];
      const close = line.indexOf(run, i + run.length);
      i = close >= 0 ? close + run.length : i + run.length;
      continue;
    }
    if (ch === "$" && line[i + 1] !== "$" && line[i + 1] !== undefined && !/\s/.test(line[i + 1]!)) {
      let close = -1;
      for (let j = i + 1; j < line.length; j++) {
        if (line[j] === "\\") {
          j++;
          continue;
        }
        if (line[j] === "$") {
          if (line[j + 1] !== "$" && j > i + 1 && !/\s/.test(line[j - 1]!)) {
            close = j;
          }
          break;
        }
      }
      if (close > i + 1) {
        const afterClose = line[close + 1] ?? "";
        const inner = line.slice(i + 1, close);
        // 闭合 $ 紧跟数字（如 $5-$10 / $100/$200）属于货币区间，不判为数学公式
        if (!/^\d/.test(afterClose) && isLikelyMathExpression(inner)) {
          return true;
        }
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return false;
}

/**
 * 判断纯文本是否具有明显的 Markdown 特征：
 * - 单行强块级特征（ATX 标题、任务列表项、单行/成对 $$ 公式块、闭合代码围栏对）命中 1 处即成立；
 * - 明确行内语法（Markdown 链接/图片、**粗体**、~~删除线~~、排除货币区间的行内 $LaTeX$）命中 1 处即成立；
 * - 普通列表、引用、表格行、分隔线等弱块级特征仍需命中至少 2 处，避免误改普通自然语言。
 */
export function looksLikeMarkdown(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let weakHits = 0;
  let openFenceChar: string | null = null;
  let openFenceLen = 0;
  let inMathBlock = false;
  let mathHasContent = false;

  for (const line of lines) {
    const t = line.trim();

    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(t);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (openFenceChar === null) {
        openFenceChar = marker[0]!;
        openFenceLen = marker.length;
      } else if (marker[0] === openFenceChar && marker.length >= openFenceLen && fenceMatch[2]!.trim() === "") {
        return true;
      }
      continue;
    }
    if (openFenceChar !== null) continue;

    if (/^\$\$\s*$/.test(t)) {
      if (!inMathBlock) {
        inMathBlock = true;
        mathHasContent = false;
      } else {
        inMathBlock = false;
        if (mathHasContent) return true;
      }
      continue;
    }
    if (inMathBlock) {
      if (t.length > 0) mathHasContent = true;
      continue;
    }

    if (!t) continue;

    if (
      /^#{1,6}\s+\S/.test(t) ||
      /^\s*[-*+]\s+\[[ xX]\]\s+\S/.test(line) ||
      (t.startsWith("$$") && t.endsWith("$$") && t.length > 4 && t.slice(2, -2).trim().length > 0)
    ) {
      return true;
    }

    const withoutInlineCode = t.replace(/`+[^`\n]*?`+/g, "");
    if (
      INLINE_MD_LINK_RE.test(withoutInlineCode) ||
      INLINE_MD_BOLD_RE.test(withoutInlineCode) ||
      INLINE_MD_STRIKE_RE.test(withoutInlineCode) ||
      hasInlineLatexMath(t)
    ) {
      return true;
    }

    if (
      /^[-*+]\s+\S/.test(t) ||
      /^\d+[.)]\s+\S/.test(t) ||
      /^>\s+\S/.test(t) ||
      /^\|.+\|$/.test(t) ||
      /^(?:-{3,}|\*{3,}|_{3,})$/.test(t)
    ) {
      weakHits++;
      if (weakHits >= 2) return true;
    }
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

const PLAIN_OR_MARKDOWN_LANGUAGES = new Set([
  "",
  "plaintext",
  "plain",
  "text",
  "txt",
  "md",
  "markdown",
]);

const CODE_VIEW_TABLE_HTML_RE =
  /\b(?:blob-code|blob-num|js-file-line|react-code-lines|hljs-ln|code-line)\b/i;

/** 是否来自 ProseMirror / Syno 站内富文本剪贴板切片 */
export function isInternalPmHtml(html: string): boolean {
  return /\bdata-pm-slice\s*=/i.test(html);
}

function isPlainCodeBlockNode(node: PMNode): boolean {
  if (node.type.name !== "codeBlock") return false;
  const rawLang = node.attrs["language"];
  const lang = typeof rawLang === "string" ? rawLang.trim().toLowerCase() : "";
  return PLAIN_OR_MARKDOWN_LANGUAGES.has(lang);
}

/**
 * slice 是否仅包含单个未标定编程语言的 codeBlock（允许前后夹带浏览器选区产生的空段落）。
 * 典型来源：Chrome Raw `.md` / GitHub Raw / `<pre>` 包裹的 Markdown 文本。
 */
export function isPlainCodeBlockSlice(slice: Slice): boolean {
  if (slice.content.childCount === 0) return false;
  let codeBlockCount = 0;
  let valid = true;
  slice.content.forEach((node) => {
    if (isPlainCodeBlockNode(node)) {
      codeBlockCount++;
      return;
    }
    if (node.type.name === "paragraph" && node.textContent.trim() === "" && node.childCount === 0) {
      return;
    }
    valid = false;
  });
  return valid && codeBlockCount === 1;
}

/** 检查 HTML 中的 `<pre>`/`<code>` 标签是否显式标定了非 Markdown 的编程语言类（如 `language-typescript`） */
export function hasExplicitNonMarkdownCodeLanguage(html: string): boolean {
  if (!html) return false;
  const tagRe = /<(?:pre|code)\b[^>]*\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const tagMatch of html.matchAll(tagRe)) {
    const cls = tagMatch[1] ?? tagMatch[2] ?? tagMatch[3] ?? "";
    for (const langMatch of cls.matchAll(/\b(?:language|lang)-([a-z0-9_+#-]+)\b/gi)) {
      const lang = (langMatch[1] ?? "").trim().toLowerCase();
      if (lang && !PLAIN_OR_MARKDOWN_LANGUAGES.has(lang)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 识别 GitHub Gist / Blob / Highlight.js 等带行号代码视图复制产生的 `<table>` 包装，
 * 避免粘贴 Markdown 源码时被塞进表格单元格，同时不影响真实富文本表格粘贴。
 */
export function isCodeViewTableSlice(html: string, slice: Slice): boolean {
  if (!html || slice.content.childCount === 0) return false;
  let tableCount = 0;
  let onlyTableAndEmpty = true;
  slice.content.forEach((node) => {
    if (node.type.name === "table") {
      tableCount++;
      return;
    }
    if (node.type.name === "paragraph" && node.textContent.trim() === "" && node.childCount === 0) {
      return;
    }
    onlyTableAndEmpty = false;
  });
  if (!onlyTableAndEmpty || tableCount !== 1) return false;

  if (CODE_VIEW_TABLE_HTML_RE.test(html)) return true;
  if (/<table\b/i.test(html) && /<pre\b/i.test(html)) return true;
  return false;
}

/** 判断本次外部粘贴是否应进入 Markdown 解析管线 */
export function shouldInterceptMarkdownPaste(input: {
  html: string;
  text: string;
  slice: Slice;
}): boolean {
  if (!input.text.trim()) return false;
  if (isInternalPmHtml(input.html)) return false;
  const stripped = stripPastedFrontmatter(input.text);
  if (!looksLikeMarkdown(stripped)) return false;
  if (isEmptySlice(input.slice) || isFlatSlice(input.slice)) return true;
  if (isPlainCodeBlockSlice(input.slice) && !hasExplicitNonMarkdownCodeLanguage(input.html)) {
    return true;
  }
  if (isCodeViewTableSlice(input.html, input.slice)) return true;
  return false;
}

function makePasteSlice(nodes: PMNode[]): Slice {
  if (nodes.length === 1 && nodes[0]!.type.name === "paragraph") {
    return new Slice(Fragment.from(nodes), 1, 1);
  }
  return new Slice(Fragment.from(nodes), 0, 0);
}

function computeInsertedRange(tr: Transaction): { from: number; to: number } | null {
  if (tr.steps.length === 0) return null;
  let from = Infinity;
  let to = -Infinity;
  for (let i = 0; i < tr.steps.length; i++) {
    const map = tr.mapping.maps[i]!;
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const mappedStart = tr.mapping.slice(i + 1).map(newStart, -1);
      const mappedEnd = tr.mapping.slice(i + 1).map(newEnd, 1);
      if (mappedStart < from) from = mappedStart;
      if (mappedEnd > to) to = mappedEnd;
    });
  }
  return Number.isFinite(from) && from <= to ? { from, to } : null;
}

/** 识别 BlockIdAssigner / EditStamp 补发元数据属性时的等长同类型 setNodeMarkup 事务 */
function isMetadataOnlyTransaction(tr: Transaction, oldDoc: PMNode): boolean {
  if (tr.getMeta("addToHistory") !== false) return false;
  if (tr.steps.length === 0) return true;
  let curDoc = oldDoc;
  for (const step of tr.steps) {
    const s = step as {
      from?: number;
      to?: number;
      gapFrom?: number;
      gapTo?: number;
      insert?: number;
      slice?: Slice;
    };
    const isSameTypeMarkup =
      typeof s.from === "number" &&
      typeof s.to === "number" &&
      typeof s.gapFrom === "number" &&
      typeof s.gapTo === "number" &&
      s.gapFrom === s.from + 1 &&
      s.gapTo === s.to - 1 &&
      s.insert === 1 &&
      s.slice !== undefined &&
      s.slice.size === 2 &&
      s.slice.content.childCount === 1 &&
      curDoc.nodeAt(s.from)?.type === s.slice.content.firstChild?.type;
    if (!isSameTypeMarkup) return false;
    const applied = step.apply(curDoc);
    if (!applied.doc) return false;
    curDoc = applied.doc;
  }
  return true;
}

function mapTrackedRange(
  tr: Transaction,
  tracked: TrackedPasteRange | null,
  oldDoc: PMNode,
): TrackedPasteRange | null {
  if (!tracked || !tr.docChanged || tracked.invalidated) return tracked;
  if (isMetadataOnlyTransaction(tr, oldDoc)) return tracked;

  let from = tracked.from;
  let to = tracked.to;
  for (const map of tr.mapping.maps) {
    let touched = false;
    map.forEach((oldStart, oldEnd) => {
      // 纯点插入恰好位于区间两端（例如 TrailingNode 在粘贴后于文档末尾追加空段落）
      // 属于区间外部，不应使刚粘贴的回退范围失效；仅改动严格落入内部或替换跨入区间时失效
      if (oldStart === oldEnd) {
        if (oldStart > from && oldStart < to) {
          touched = true;
        }
      } else if (oldStart < to && oldEnd > from) {
        touched = true;
      }
    });
    if (touched) {
      return { ...tracked, invalidated: true };
    }
    from = map.map(from, 1);
    to = map.map(to, -1);
    if (from > to) {
      return { ...tracked, invalidated: true };
    }
  }
  return { ...tracked, from, to };
}

function createMarkdownPasteEvent(
  view: EditorView,
  batchId: number,
  plainText: string,
): MarkdownPasteEvent {
  const revert = (mode: "plain" | "code"): boolean => {
    if (view.isDestroyed) return false;
    const pluginState = ClipboardKey.getState(view.state);
    const tracked = pluginState?.lastMarkdownPaste;
    if (!tracked || tracked.id !== batchId || tracked.invalidated) return false;
    const docSize = view.state.doc.content.size;
    if (tracked.from < 0 || tracked.to > docSize || tracked.from > tracked.to) return false;

    const { schema } = view.state;
    let replacement: Slice;
    if (mode === "plain") {
      const nodes = plainTextToParagraphNodes(tracked.plainText, schema);
      if (nodes.length === 0) return false;
      replacement = makePasteSlice(nodes);
    } else {
      const codeBlockType = schema.nodes["codeBlock"];
      if (!codeBlockType) return false;
      const normalized = tracked.plainText.replace(/\r\n?/g, "\n");
      const codeNode = codeBlockType.create(null, normalized ? schema.text(normalized) : undefined);
      replacement = new Slice(Fragment.from(codeNode), 0, 0);
    }

    const tr = view.state.tr.replaceRange(tracked.from, tracked.to, replacement);
    tr.setMeta(ClipboardKey, { clearLastMarkdownPaste: batchId } satisfies ClipboardMeta);
    view.dispatch(tr);
    return true;
  };

  return {
    plainText,
    revertToPlainText: () => revert("plain"),
    revertToCodeBlock: () => revert("code"),
  };
}

/**
 * Clipboard 扩展：规整外部 HTML、智能识别外部 Markdown 粘贴，并提供回退至纯文本/代码块的回调。
 */
export const Clipboard = Extension.create<ClipboardOptions>({
  name: "clipboard",

  addOptions() {
    return {
      onMarkdownPaste: undefined,
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin<ClipboardPluginState>({
        key: ClipboardKey,

        state: {
          init: () => ({ pendingUpgrade: null, lastMarkdownPaste: null }),
          apply(tr, prev, oldState) {
            const meta = tr.getMeta(ClipboardKey) as ClipboardMeta | undefined;
            if (meta) {
              let pendingUpgrade = prev.pendingUpgrade;
              let lastMarkdownPaste = prev.lastMarkdownPaste;

              if (meta.clearPendingUpgrade === true) {
                pendingUpgrade = null;
              } else if (
                typeof meta.clearPendingUpgrade === "number" &&
                pendingUpgrade?.id === meta.clearPendingUpgrade
              ) {
                pendingUpgrade = null;
              }
              if (meta.setPendingUpgrade !== undefined) {
                pendingUpgrade = meta.setPendingUpgrade;
              }

              if (meta.clearLastMarkdownPaste === true) {
                lastMarkdownPaste = null;
              } else if (
                typeof meta.clearLastMarkdownPaste === "number" &&
                lastMarkdownPaste?.id === meta.clearLastMarkdownPaste
              ) {
                lastMarkdownPaste = null;
              }
              if (meta.setLastMarkdownPaste !== undefined) {
                lastMarkdownPaste = meta.setLastMarkdownPaste;
              }

              return { pendingUpgrade, lastMarkdownPaste };
            }

            if (!tr.docChanged) return prev;
            const pendingUpgrade = mapTrackedRange(tr, prev.pendingUpgrade, oldState.doc);
            const lastMarkdownPaste = mapTrackedRange(tr, prev.lastMarkdownPaste, oldState.doc);
            if (pendingUpgrade === prev.pendingUpgrade && lastMarkdownPaste === prev.lastMarkdownPaste) {
              return prev;
            }
            return { pendingUpgrade, lastMarkdownPaste };
          },
        },

        props: {
          transformPastedHTML(html: string, view?: EditorView): string {
            // 站内 ProseMirror 复制原样保留
            if (isInternalPmHtml(html)) return html;
            // 没有需要规整的外部 HTML 特征时原样返回
            if (!NEEDS_HTML_NORMALIZE_RE.test(html) && !hasEmojiShortcode(html)) {
              return html;
            }
            const doc = typeof document !== "undefined" ? document : (view?.dom?.ownerDocument ?? null);
            if (!doc) return html;
            const frag = normalizePastedHtml(html, doc);
            const tmp = doc.createElement("div");
            tmp.append(frag);
            return tmp.innerHTML;
          },

          handlePaste(view: EditorView, event: ClipboardEvent, slice: Slice): boolean {
            const text = event.clipboardData?.getData("text/plain") ?? "";
            if (!text.trim()) return false;
            // 代码块里粘贴就是源码，原样进去
            if (view.state.selection.$from.parent.type.spec.code) return false;

            const html = event.clipboardData?.getData("text/html") ?? "";
            // 站内复制（带 data-pm-slice）不经过 Markdown 拦截，保护站内代码块与含 Markdown 符号的段落
            if (isInternalPmHtml(html)) return false;

            const normalizedRaw = text.replace(/\r\n?/g, "\n");
            const isEmpty = isEmptySlice(slice);
            const interceptMarkdown = shouldInterceptMarkdownPaste({ html, text: normalizedRaw, slice });

            if (!isEmpty && !interceptMarkdown) {
              return false;
            }

            const { schema } = view.state;
            if (!interceptMarkdown) {
              // 仅 HTML 解析为空且非 Markdown 时兜底按纯文本粘贴
              const nodes = plainTextToParagraphNodes(normalizedRaw, schema);
              if (nodes.length === 0) return false;
              view.dispatch(view.state.tr.replaceSelection(makePasteSlice(nodes)));
              return true;
            }

            const batchId = ++pasteBatchSeq;
            if (cachedMarkdownPaste) {
              const nodes = cachedMarkdownPaste.pasteNodesFromText(normalizedRaw, schema);
              if (nodes.length === 0) return false;
              const tr = view.state.tr.replaceSelection(makePasteSlice(nodes));
              const range = computeInsertedRange(tr);
              tr.setMeta(ClipboardKey, {
                clearPendingUpgrade: true,
                setLastMarkdownPaste: range
                  ? {
                      id: batchId,
                      from: range.from,
                      to: range.to,
                      plainText: normalizedRaw,
                      invalidated: false,
                    }
                  : null,
              } satisfies ClipboardMeta);
              view.dispatch(tr);
              if (range && options.onMarkdownPaste) {
                options.onMarkdownPaste(createMarkdownPasteEvent(view, batchId, normalizedRaw));
              }
              return true;
            }

            // 冷启动路径：先同步落入纯文本并记录精确映射区间，模块就绪后原地无损升级，避免异步选区竞态与丢字
            const plainNodes = plainTextToParagraphNodes(normalizedRaw, schema);
            if (plainNodes.length === 0) return false;
            const initialTr = view.state.tr.replaceSelection(makePasteSlice(plainNodes));
            const initialRange = computeInsertedRange(initialTr);
            initialTr.setMeta(ClipboardKey, {
              setPendingUpgrade: initialRange
                ? {
                    id: batchId,
                    from: initialRange.from,
                    to: initialRange.to,
                    plainText: normalizedRaw,
                    invalidated: false,
                  }
                : null,
              clearLastMarkdownPaste: true,
            } satisfies ClipboardMeta);
            view.dispatch(initialTr);

            if (!initialRange) return true;

            void loadMarkdownPasteModule()
              .then((mod) => {
                if (view.isDestroyed) return;
                const pluginState = ClipboardKey.getState(view.state);
                const pending = pluginState?.pendingUpgrade;
                if (!pending || pending.id !== batchId || pending.invalidated) return;
                const docSize = view.state.doc.content.size;
                if (pending.from < 0 || pending.to > docSize || pending.from > pending.to) return;

                const nodes = mod.pasteNodesFromText(normalizedRaw, view.state.schema);
                if (nodes.length === 0) return;

                const upgradeTr = view.state.tr.replaceRange(pending.from, pending.to, makePasteSlice(nodes));
                const upgradedRange = computeInsertedRange(upgradeTr);
                upgradeTr.setMeta(ClipboardKey, {
                  clearPendingUpgrade: batchId,
                  setLastMarkdownPaste: upgradedRange
                    ? {
                        id: batchId,
                        from: upgradedRange.from,
                        to: upgradedRange.to,
                        plainText: normalizedRaw,
                        invalidated: false,
                      }
                    : null,
                } satisfies ClipboardMeta);
                view.dispatch(upgradeTr);

                if (upgradedRange && options.onMarkdownPaste) {
                  options.onMarkdownPaste(createMarkdownPasteEvent(view, batchId, normalizedRaw));
                }
              })
              .catch((err) => {
                console.warn("[paste] 动态加载 Markdown 解析器失败，保留纯文本粘贴结果", err);
                if (!view.isDestroyed) {
                  const pluginState = ClipboardKey.getState(view.state);
                  if (pluginState?.pendingUpgrade?.id === batchId) {
                    view.dispatch(
                      view.state.tr.setMeta(ClipboardKey, { clearPendingUpgrade: batchId } satisfies ClipboardMeta),
                    );
                  }
                }
              });
            return true;
          },
        },

        // 空闲预加载 clipboard-markdown 动态模块，消除绝大多数首次粘贴的异步等待，同时不污染编辑器首包
        view() {
          if (cachedMarkdownPaste || typeof window === "undefined") {
            return {};
          }
          const win = window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
            cancelIdleCallback?: (id: number) => void;
          };
          let idleId: number | null = null;
          let timerId: ReturnType<typeof setTimeout> | null = null;

          const preload = () => {
            idleId = null;
            timerId = null;
            void loadMarkdownPasteModule().catch(() => {
              // 忽略预加载失败，真正粘贴时仍会按需重试并兜底纯文本
            });
          };

          if (typeof win.requestIdleCallback === "function") {
            idleId = win.requestIdleCallback(preload, { timeout: 2000 });
          } else {
            timerId = setTimeout(preload, 500);
          }

          return {
            destroy() {
              if (idleId !== null && typeof win.cancelIdleCallback === "function") {
                win.cancelIdleCallback(idleId);
                idleId = null;
              }
              if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
              }
            },
          };
        },
      }),
    ];
  },
});
