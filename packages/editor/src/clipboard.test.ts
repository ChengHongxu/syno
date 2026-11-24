/**
 * 粘贴降级的 DOM 规整测试。
 *
 * 用 jsdom 构造真实的外部 HTML（Notion / Word / Google Docs 的形状），
 * 走「规整 → ProseMirror 解析」整条路，检验粘进来的块是 schema 认得的。
 * 不测 EditorView：那需要完整浏览器环境，而真正会出错的是标签映射本身。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { DOMParser as PMParser, Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import {
  Clipboard,
  _setMarkdownPasteLoaderForTest,
  hasExplicitNonMarkdownCodeLanguage,
  isCodeViewTableSlice,
  isEmptySlice,
  isFlatSlice,
  isInternalPmHtml,
  isPlainCodeBlockSlice,
  looksLikeMarkdown,
  normalizePastedHtml,
  pasteNodesFromTextAsync,
  shouldInterceptMarkdownPaste,
  stripPastedFrontmatter,
  type MarkdownPasteEvent,
} from "./clipboard.js";
import * as clipboardMarkdownMod from "./clipboard-markdown.js";
import { pasteNodesFromText } from "./clipboard-markdown.js";
import { blockIdPlugin } from "./block-id-plugin.js";
import { editStampPlugin } from "./edit-stamp.js";
import { getSchema } from "./schema.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const doc = dom.window.document as unknown as Document;

/** 规整后交给 schema 解析，返回根层块类型与全部文字 */
function paste(html: string): { types: string[]; text: string; json: unknown } {
  const holder = doc.createElement("div");
  holder.append(normalizePastedHtml(html, doc));
  const parsed = PMParser.fromSchema(getSchema()).parse(holder);
  const types: string[] = [];
  parsed.forEach((n) => types.push(n.type.name));
  return { types, text: parsed.textContent, json: parsed.toJSON() };
}

test("Notion：div[data-block-id] 变成段落，不被整段丢掉", () => {
  const html =
    '<div data-block-id="a"><div>第一段</div><div>第二段</div></div>';
  const r = paste(html);
  assert.deepEqual(r.types, ["paragraph", "paragraph"]);
  assert.match(r.text, /第一段/);
  assert.match(r.text, /第二段/);
});

test("Notion：嵌套 div 容器不产生空段落", () => {
  const html = '<div><div><div>只有一段</div></div></div>';
  const r = paste(html);
  assert.deepEqual(r.types, ["paragraph"]);
  assert.equal(r.text, "只有一段");
});

test("Word：o:p 与条件注释被清掉，正文保留", () => {
  const html =
    '<p>正文一<o:p></o:p></p><!--[if gte mso 9]><xml>junk</xml><![endif]--><p>正文二</p>';
  const r = paste(html);
  assert.deepEqual(r.types, ["paragraph", "paragraph"]);
  assert.equal(r.text, "正文一正文二");
});

test("Word：mso-heading 样式提升为标题", () => {
  const r = paste('<p style="mso-heading:2">小标题</p><p>正文</p>');
  assert.deepEqual(r.types, ["heading", "paragraph"]);
  const json = r.json as { content: { type: string; attrs?: { level?: number } }[] };
  assert.equal(json.content[0]!.attrs?.level, 2);
});

test("Google Docs：<b style=font-weight:normal> 不再算加粗", () => {
  const r = paste('<p><b style="font-weight:normal">普通</b><b>粗</b></p>');
  const json = r.json as { content: { content?: { text?: string; marks?: { type: string }[] }[] }[] };
  const inlines = json.content[0]!.content ?? [];
  const plain = inlines.find((n) => n.text === "普通");
  const bold = inlines.find((n) => n.text === "粗");
  assert.ok(plain);
  assert.ok(!plain.marks?.some((m) => m.type === "bold"), "不该带粗体 mark");
  assert.ok(bold?.marks?.some((m) => m.type === "bold"), "该带粗体 mark");
});

test("class 标题（Notion 导出常见）提升为对应级别", () => {
  const r = paste('<div class="heading 3">三级</div>');
  assert.deepEqual(r.types, ["heading"]);
  const json = r.json as { content: { attrs?: { level?: number } }[] };
  assert.equal(json.content[0]!.attrs?.level, 3);
});

test("h7 在 schema 里没有，降级为段落而不是丢失", () => {
  const r = paste("<h7>很深的标题</h7>");
  assert.deepEqual(r.types, ["paragraph"]);
  assert.equal(r.text, "很深的标题");
});

test("表格与列表结构原样保留（本来就认得）", () => {
  const html =
    "<ul><li>甲</li><li>乙</li></ul><table><tbody><tr><td>格</td></tr></tbody></table>";
  const r = paste(html);
  assert.ok(r.types.includes("bulletList"));
  assert.ok(r.types.includes("table"));
});

test("空 div 不产出空段落", () => {
  const r = paste("<div></div><div>有内容</div>");
  assert.deepEqual(r.types, ["paragraph"]);
  assert.equal(r.text, "有内容");
});

test("纯文本粘贴：Markdown 源码解析成块，而不是一行一个段落", () => {
  const schema = getSchema();
  const md = "# Editor.md\n\n## 换行TEST\n\n```bash\necho hi\n```\n\n- 甲\n- 乙\n";
  const nodes = pasteNodesFromText(md, schema);
  assert.deepEqual(nodes.map((n) => n.type.name), ["heading", "heading", "codeBlock", "bulletList"]);
  assert.equal(nodes[2]!.textContent, "echo hi");
});

test("纯文本粘贴：普通文本仍按行拆成段落，不被改写", () => {
  const schema = getSchema();
  const nodes = pasteNodesFromText("今天天气不错\n明天再说", schema);
  assert.deepEqual(nodes.map((n) => n.type.name), ["paragraph", "paragraph"]);
  assert.equal(nodes[0]!.textContent, "今天天气不错");
});

test("looksLikeMarkdown：单行强语法与多行弱语法区分清晰，避免自然语言与货币误伤", () => {
  // 单行强块级特征（1 处即命中）
  assert.equal(looksLikeMarkdown("# 只有一个标题\n\n普通文字"), true);
  assert.equal(looksLikeMarkdown("### 三级标题 **加粗** 与 [Syno](https://example.com)"), true);
  assert.equal(looksLikeMarkdown("- [ ] 待办任务"), true);
  assert.equal(looksLikeMarkdown("- [x] 已完成任务"), true);
  assert.equal(looksLikeMarkdown("$$E=mc^2$$"), true);
  assert.equal(looksLikeMarkdown("$$\nE = mc^2\n$$"), true);
  assert.equal(looksLikeMarkdown("```ts\nconst x = 1;\n```"), true);
  assert.equal(looksLikeMarkdown("~~~bash\necho ok\n~~~"), true);

  // 明确行内特征（1 处即命中）
  assert.equal(looksLikeMarkdown("查看 [Syno 文档](https://example.com/docs)"), true);
  assert.equal(looksLikeMarkdown("这里有 **重点加粗** 内容"), true);
  assert.equal(looksLikeMarkdown("这里有 ~~已废弃~~ 内容"), true);
  assert.equal(looksLikeMarkdown("勾股定理 $a^2 + b^2 = c^2$ 成立"), true);
  assert.equal(looksLikeMarkdown("求和 $\\sum_{i=1}^n i$"), true);

  // 多行弱块级特征（>= 2 处命中，单处不误触发）
  assert.equal(looksLikeMarkdown("- 单行短横线笔记"), false);
  assert.equal(looksLikeMarkdown("- 列表项一\n- 列表项二"), true);
  assert.equal(looksLikeMarkdown("1. 唯一编号句"), false);
  assert.equal(looksLikeMarkdown("1. 第一条\n2. 第二条"), true);
  assert.equal(looksLikeMarkdown("> 单行引用符号"), false);
  assert.equal(looksLikeMarkdown("> 引用第一行\n> 引用第二行"), true);
  assert.equal(looksLikeMarkdown("# 标题\n\n- 列表项"), true);
  assert.equal(looksLikeMarkdown("```\ncode\n```\n\n# 标题"), true);

  // 反例：普通句子、网址、snake_case、货币区间、幂运算不误触发
  assert.equal(looksLikeMarkdown("今天天气不错，明天再说。"), false);
  assert.equal(looksLikeMarkdown("https://example.com/path?a=1&b=2"), false);
  assert.equal(looksLikeMarkdown("foo_bar_baz 与 snake_case_name"), false);
  assert.equal(looksLikeMarkdown("Cost is $5 to $10"), false);
  assert.equal(looksLikeMarkdown("Budget between $100 and $200"), false);
  assert.equal(looksLikeMarkdown("Price $5-$10 or $100/$200"), false);
  assert.equal(looksLikeMarkdown("#hashtag 没有空格不是标题"), false);
  assert.equal(looksLikeMarkdown("const y = x**2**3;"), false);
});

test("isEmptySlice：单个空段落算空，有文字就不算", () => {
  const schema = getSchema();
  const p = schema.nodes["paragraph"]!;
  const empty = new Slice(Fragment.from(p.create()), 0, 0);
  assert.equal(isEmptySlice(empty), true);

  const filled = new Slice(Fragment.from(p.create(null, schema.text("x"))), 0, 0);
  assert.equal(isEmptySlice(filled), false);

  assert.equal(isEmptySlice(Slice.empty), true);
});

test("纯文本粘贴：开头的 YAML frontmatter 去掉，不变成分隔线和标题", () => {
  const schema = getSchema();
  const md = "---\ntitle: YAML Front Matter\ndescription: x\n---\n\n# Editor.md\n\n# 换行TEST\n\n1\n2\n";
  const nodes = pasteNodesFromText(md, schema);
  assert.deepEqual(nodes.map((n) => n.type.name), ["heading", "heading", "paragraph"]);
  assert.equal(nodes[0]!.textContent, "Editor.md");
});

test("stripPastedFrontmatter：以分隔线开头的正文不当 frontmatter", () => {
  const text = "---\n普通一段话\n---\n";
  assert.equal(stripPastedFrontmatter(text), text);
});

test("isFlatSlice：只有段落才算扁平，有标题就不是", () => {
  const schema = getSchema();
  const p = schema.nodes["paragraph"]!.create(null, schema.text("# 标题"));
  const h = schema.nodes["heading"]!.create({ level: 1 }, schema.text("标题"));
  assert.equal(isFlatSlice(new Slice(Fragment.from([p, p]), 0, 0)), true);
  assert.equal(isFlatSlice(new Slice(Fragment.from([h, p]), 0, 0)), false);
});

test("pasteNodesFromTextAsync：动态按需加载 Markdown 解析器同样正确产出块", async () => {
  const schema = getSchema();
  const md = "# 异步解析\n\n- 条目一\n- 条目二\n";
  const nodes = await pasteNodesFromTextAsync(md, schema);
  assert.deepEqual(nodes.map((n) => n.type.name), ["heading", "bulletList"]);
  assert.equal(nodes[0]!.textContent, "异步解析");
});

/* ------------------- R2 (#3)：粘贴引擎升级、异步竞态与回退回调 ------------------- */

interface MockPasteHarness {
  view: EditorView;
  getState: () => EditorState;
  dispatch: (tr: Transaction) => void;
  paste: (opts: { text: string; html?: string; slice?: Slice }) => boolean;
  events: MarkdownPasteEvent[];
  destroy: () => void;
}

function createPasteHarness(
  initialNodes: PMNode[],
  selectionPos: { from: number; to?: number },
  opts: { withMetadataPlugins?: boolean } = {},
): MockPasteHarness {
  const schema = getSchema();
  const events: MarkdownPasteEvent[] = [];
  const configured = Clipboard.configure({
    onMarkdownPaste: (ev) => events.push(ev),
  });
  const clipboardPlugins =
    configured.config.addProseMirrorPlugins?.call({
      name: configured.name,
      options: configured.options,
      storage: {},
      editor: {} as never,
      type: null,
      parent: undefined,
    }) ?? [];

  const plugins = [
    ...clipboardPlugins,
    ...(opts.withMetadataPlugins
      ? [blockIdPlugin(), editStampPlugin({ selfId: () => "human:test" })]
      : []),
  ];

  const initialDoc = schema.nodes["doc"]!.create(null, initialNodes);
  let state = EditorState.create({
    doc: initialDoc,
    selection: TextSelection.create(initialDoc, selectionPos.from, selectionPos.to ?? selectionPos.from),
    plugins,
  });
  let destroyed = false;

  const dispatch = (tr: Transaction) => {
    if (destroyed) throw new Error("dispatched after destroy");
    state = state.apply(tr);
  };

  const view = {
    get state() {
      return state;
    },
    get isDestroyed() {
      return destroyed;
    },
    dispatch,
  } as unknown as EditorView;

  const clipboardPlugin = clipboardPlugins[0]!;
  const handlePaste = clipboardPlugin.props.handlePaste!;
  const transformPastedHTML = clipboardPlugin.props.transformPastedHTML!;

  const parseHtmlToSlice = (html: string, text: string): Slice => {
    const parser = PMParser.fromSchema(schema);
    if (html) {
      const transformed = transformPastedHTML.call(clipboardPlugin, html, view);
      const holder = doc.createElement("div");
      holder.innerHTML = transformed;
      return parser.parseSlice(holder);
    }
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const paras = lines.map((line) =>
      schema.nodes["paragraph"]!.create(null, line ? schema.text(line) : undefined),
    );
    return new Slice(Fragment.from(paras), 1, 1);
  };

  return {
    view,
    getState: () => state,
    dispatch,
    events,
    destroy: () => {
      destroyed = true;
    },
    paste: ({ text, html = "", slice }) => {
      const parsedSlice = slice ?? parseHtmlToSlice(html, text);
      const event = {
        clipboardData: {
          getData(type: string) {
            if (type === "text/plain") return text;
            if (type === "text/html") return html;
            return "";
          },
        },
      } as unknown as ClipboardEvent;
      return Boolean(handlePaste.call(clipboardPlugin, view, event, parsedSlice));
    },
  };
}

test("R2-粘贴：<pre> / 无语言 codeBlock 包裹的 Markdown（GitHub Raw / VS Code）渲染为富文本块而非巨型代码块", async () => {
  const schema = getSchema();
  const md = "# 架构文档\n\n- 第一项\n- 第二项\n\n| 列A | 列B |\n| --- | :---: |\n| 1 | 2 |";
  // 预热模块确保同步路径覆盖
  await pasteNodesFromTextAsync(md, schema);

  // 1. Chrome Raw .md：<pre> 包裹
  const rawHtml = `<pre style="word-wrap: break-word; white-space: pre-wrap;">${md}</pre>`;
  const h1 = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  const handled1 = h1.paste({ text: md, html: rawHtml });
  assert.equal(handled1, true);
  const types1: string[] = [];
  h1.getState().doc.forEach((n) => types1.push(n.type.name));
  assert.deepEqual(types1, ["heading", "bulletList", "table"]);
  assert.equal(h1.events.length, 1);

  // 2. <pre><code class="language-markdown"> 前后夹带空段落
  const cb = schema.nodes["codeBlock"]!.create({ language: "markdown" }, schema.text(md));
  const emptyP = schema.nodes["paragraph"]!.create();
  const paddedSlice = new Slice(Fragment.from([emptyP, cb, emptyP]), 0, 0);
  assert.equal(isPlainCodeBlockSlice(paddedSlice), true);
  assert.equal(
    shouldInterceptMarkdownPaste({
      html: `<p></p><pre><code class="language-markdown">${md}</code></pre><p></p>`,
      text: md,
      slice: paddedSlice,
    }),
    true,
  );

  // 3. GitHub Gist / Blob 行号代码表格（blob-code）包装的 Markdown
  const gistHtml =
    '<table class="highlight tab-size js-file-line-container"><tbody>' +
    '<tr><td class="blob-num"></td><td class="blob-code blob-code-inner"># 架构文档</td></tr>' +
    '<tr><td class="blob-num"></td><td class="blob-code blob-code-inner">- 第一项</td></tr>' +
    '<tr><td class="blob-num"></td><td class="blob-code blob-code-inner">- 第二项</td></tr>' +
    "</tbody></table>";
  const h2 = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  const handled2 = h2.paste({ text: "# 架构文档\n\n- 第一项\n- 第二项", html: gistHtml });
  assert.equal(handled2, true);
  const types2: string[] = [];
  h2.getState().doc.forEach((n) => types2.push(n.type.name));
  assert.deepEqual(types2, ["heading", "bulletList"]);

  // 普通富文本表格（无代码视图特征）不被误拦截
  const normalTableHtml =
    "<table><tbody><tr><td># 标题</td><td>**加粗**</td></tr></tbody></table>";
  const normalHolder = doc.createElement("div");
  normalHolder.innerHTML = normalTableHtml;
  const normalTableSlice = PMParser.fromSchema(schema).parseSlice(normalHolder);
  assert.equal(isCodeViewTableSlice(normalTableHtml, normalTableSlice), false);
  assert.equal(
    shouldInterceptMarkdownPaste({
      html: normalTableHtml,
      text: "# 标题\t**加粗**",
      slice: normalTableSlice,
    }),
    false,
  );
});

test("R2-粘贴：显式编程语言 codeBlock 与 Syno 站内复制（data-pm-slice）不被 Markdown 管线劫持", () => {
  const schema = getSchema();
  const tsCode = "# pseudo comment\n- not a list\n**bold**";

  // 1. 显式 language: "typescript" 代码块
  const tsNode = schema.nodes["codeBlock"]!.create({ language: "typescript" }, schema.text(tsCode));
  const tsSlice = new Slice(Fragment.from(tsNode), 0, 0);
  assert.equal(isPlainCodeBlockSlice(tsSlice), false);
  assert.equal(
    shouldInterceptMarkdownPaste({
      html: `<pre><code class="language-typescript">${tsCode}</code></pre>`,
      text: tsCode,
      slice: tsSlice,
    }),
    false,
  );

  // 2. HTML <pre class="lang-python"> 即使 schema 未捕获 language 属性也拒绝劫持
  const plainNode = schema.nodes["codeBlock"]!.create({ language: null }, schema.text(tsCode));
  const plainSlice = new Slice(Fragment.from(plainNode), 0, 0);
  assert.equal(hasExplicitNonMarkdownCodeLanguage('<pre class="lang-python"># comment</pre>'), true);
  assert.equal(
    shouldInterceptMarkdownPaste({
      html: `<pre class="lang-python">${tsCode}</pre>`,
      text: tsCode,
      slice: plainSlice,
    }),
    false,
  );

  // 3. Syno 站内复制（包含 data-pm-slice）不被拦截
  const internalHtml = `<p data-pm-slice="1 1 []">### 站内保留的源码 **文字**</p>`;
  assert.equal(isInternalPmHtml(internalHtml), true);
  const h = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  const handled = h.paste({
    text: "### 站内保留的源码 **文字**",
    html: internalHtml,
  });
  assert.equal(handled, false);
  assert.equal(h.events.length, 0);
});

test("R2-粘贴：单行 Markdown（标题+行内富文本、任务项、单行公式）直接渲染，普通文本与货币保持纯文本", async () => {
  const schema = getSchema();
  await pasteNodesFromTextAsync("# warmup", schema);

  // 单行标题 + 加粗 + 链接
  const h1 = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  assert.equal(
    h1.paste({ text: "### 三级标题 **加粗** 与 [Syno](https://example.com)" }),
    true,
  );
  const heading = h1.getState().doc.child(0);
  assert.equal(heading.type.name, "heading");
  assert.equal(heading.attrs["level"], 3);
  assert.equal(heading.textContent, "三级标题 加粗 与 Syno");

  // 单行任务项
  const h2 = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  assert.equal(h2.paste({ text: "- [ ] 补齐粘贴单测" }), true);
  assert.equal(h2.getState().doc.child(0).type.name, "taskList");

  // 单行公式
  const h3 = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  assert.equal(h3.paste({ text: "$$E=mc^2$$" }), true);
  assert.equal(h3.getState().doc.child(0).type.name, "mathBlock");
  assert.equal(h3.getState().doc.child(0).attrs["latex"], "E=mc^2");

  // 货币文本 & snake_case 不拦截（返回 false 交给 ProseMirror 原生纯文本粘贴）
  const h4 = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
  assert.equal(h4.paste({ text: "Cost $5 to $10 for foo_bar_baz" }), false);
});

test("R2-异步竞态：(a) 视图销毁后静默中止不抛错；(b) 加载期间移光标改别处不破坏新光标，改粘贴区内则不覆盖用户编辑", async () => {
  const schema = getSchema();

  try {
    // (a) 销毁视图
    let resolveA!: (mod: typeof clipboardMarkdownMod) => void;
    _setMarkdownPasteLoaderForTest(
      () =>
        new Promise((resolve) => {
          resolveA = resolve;
        }),
    );

    const hDestroyed = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
    assert.equal(hDestroyed.paste({ text: "# 延迟标题\n\n- 条目" }), true);
    // 同步阶段先落纯文本，无空白闪烁
    assert.equal(hDestroyed.getState().doc.child(0).type.name, "paragraph");
    hDestroyed.destroy();
    resolveA(clipboardMarkdownMod);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hDestroyed.events.length, 0);

    // (b-1) 加载期间用户把光标移到后续段落并输入：只升级原粘贴区间，不破坏新光标与新输入
    let resolveB1!: (mod: typeof clipboardMarkdownMod) => void;
    _setMarkdownPasteLoaderForTest(
      () =>
        new Promise((resolve) => {
          resolveB1 = resolve;
        }),
    );

    const hMove = createPasteHarness(
      [
        schema.nodes["paragraph"]!.create(null, schema.text("首段")),
        schema.nodes["paragraph"]!.create(),
        schema.nodes["paragraph"]!.create(null, schema.text("尾段")),
      ],
      { from: 5 }, // 中间空段落内部
      { withMetadataPlugins: true },
    );
    assert.equal(hMove.paste({ text: "# 异步标题\n\n正文段" }), true);
    // 把光标移到尾段末尾并输入「追加」
    const endPos = hMove.getState().doc.content.size - 1;
    hMove.dispatch(
      hMove
        .getState()
        .tr.setSelection(TextSelection.create(hMove.getState().doc, endPos))
        .insertText("追加"),
    );
    const caretBeforeResolve = hMove.getState().selection.from;
    assert.equal(hMove.getState().doc.lastChild!.textContent, "尾段追加");

    resolveB1(clipboardMarkdownMod);
    await new Promise((r) => setTimeout(r, 10));

    const finalDoc = hMove.getState().doc;
    const types: string[] = [];
    finalDoc.forEach((n) => types.push(n.type.name));
    assert.deepEqual(types, ["paragraph", "heading", "paragraph", "paragraph"]);
    assert.equal(finalDoc.child(0).textContent, "首段");
    assert.equal(finalDoc.child(1).textContent, "异步标题");
    assert.equal(finalDoc.child(2).textContent, "正文段");
    assert.equal(finalDoc.child(3).textContent, "尾段追加");
    // 光标仍停留在尾段末尾（随上方文档长度变化准确映射），未被跳回粘贴处
    assert.equal(hMove.getState().selection.$from.parent.textContent, "尾段追加");
    assert.notEqual(caretBeforeResolve, 0);
    assert.equal(hMove.events.length, 1);

    // (b-2) 加载期间用户直接编辑了粘贴区间内部：放弃自动升级，保留用户编辑
    let resolveB2!: (mod: typeof clipboardMarkdownMod) => void;
    _setMarkdownPasteLoaderForTest(
      () =>
        new Promise((resolve) => {
          resolveB2 = resolve;
        }),
    );

    const hEditInside = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 });
    assert.equal(hEditInside.paste({ text: "# 原标题" }), true);
    hEditInside.dispatch(hEditInside.getState().tr.insertText("手动修改", 3));
    resolveB2(clipboardMarkdownMod);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(hEditInside.getState().doc.child(0).type.name, "paragraph");
    assert.match(hEditInside.getState().doc.child(0).textContent, /手动修改/);
    assert.equal(hEditInside.events.length, 0);
  } finally {
    _setMarkdownPasteLoaderForTest(null);
  }
});

test("R2-回退回调：revertToPlainText 与 revertToCodeBlock 仅替换粘贴区间且不影响前后正文（含元数据插件栈）", async () => {
  const schema = getSchema();
  const md = "# 标题\n\n- 列表一\n- 列表二";
  await pasteNodesFromTextAsync(md, schema);

  // 1. 转为纯文本（挂载 BlockIdAssigner + EditStamp 验证元数据补发不会误废追踪区间）
  const hPlain = createPasteHarness(
    [
      schema.nodes["paragraph"]!.create(null, schema.text("前文")),
      schema.nodes["paragraph"]!.create(),
      schema.nodes["paragraph"]!.create(null, schema.text("后文")),
    ],
    { from: 5 },
    { withMetadataPlugins: true },
  );
  assert.equal(hPlain.paste({ text: md }), true);
  assert.equal(hPlain.events.length, 1);
  assert.equal(hPlain.getState().doc.child(1).type.name, "heading");
  assert.equal(hPlain.getState().doc.child(2).type.name, "bulletList");

  const okPlain = hPlain.events[0]!.revertToPlainText();
  assert.equal(okPlain, true);
  const plainTypes: string[] = [];
  const plainTexts: string[] = [];
  hPlain.getState().doc.forEach((n) => {
    plainTypes.push(n.type.name);
    plainTexts.push(n.textContent);
  });
  assert.deepEqual(plainTypes, ["paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph"]);
  assert.deepEqual(plainTexts, ["前文", "# 标题", "", "- 列表一", "- 列表二", "后文"]);
  // 二次调用安全返回 false
  assert.equal(hPlain.events[0]!.revertToPlainText(), false);

  // 2. 转为代码块（同时验证前后文被编辑后区间仍准确映射）
  const hCode = createPasteHarness(
    [
      schema.nodes["paragraph"]!.create(null, schema.text("前文")),
      schema.nodes["paragraph"]!.create(),
      schema.nodes["paragraph"]!.create(null, schema.text("后文")),
    ],
    { from: 5 },
    { withMetadataPlugins: true },
  );
  assert.equal(hCode.paste({ text: md }), true);
  // 在「前文」开头插入内容，验证位置自动映射
  hCode.dispatch(hCode.getState().tr.insertText("补充", 1));

  const okCode = hCode.events[0]!.revertToCodeBlock();
  assert.equal(okCode, true);
  const codeTypes: string[] = [];
  hCode.getState().doc.forEach((n) => codeTypes.push(n.type.name));
  assert.deepEqual(codeTypes, ["paragraph", "codeBlock", "paragraph"]);
  assert.equal(hCode.getState().doc.child(0).textContent, "补充前文");
  assert.equal(hCode.getState().doc.child(1).textContent, md);
  assert.equal(hCode.getState().doc.child(2).textContent, "后文");

  // 3. 句中行内粘贴 **加粗** 后回退为纯文本：恢复原句不拆段
  const hInline = createPasteHarness(
    [schema.nodes["paragraph"]!.create(null, schema.text("前缀 后缀"))],
    { from: 4 },
    { withMetadataPlugins: true },
  );
  assert.equal(hInline.paste({ text: "**强调**" }), true);
  assert.equal(hInline.getState().doc.childCount, 1);
  assert.equal(hInline.getState().doc.child(0).textContent, "前缀 强调后缀");
  assert.equal(hInline.events[0]!.revertToPlainText(), true);
  assert.equal(hInline.getState().doc.childCount, 1);
  assert.equal(hInline.getState().doc.child(0).textContent, "前缀 **强调**后缀");

  // 4. 空白文档末尾粘贴非段落结尾块 + TrailingNode 在 doc.content.size 处追加尾段落后，回退仍必须生效
  const mdEnd = "## 末尾粘贴回退测试\n\n- 末尾列表项";
  const hEndPlain = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 }, { withMetadataPlugins: true });
  assert.equal(hEndPlain.paste({ text: mdEnd }), true);
  // 模拟 Tiptap TrailingNode 在文档末尾（恰好等于 tracked.to）追加空段落
  const endPosPlain = hEndPlain.getState().doc.content.size;
  hEndPlain.dispatch(hEndPlain.getState().tr.insert(endPosPlain, schema.nodes["paragraph"]!.create()));
  assert.equal(hEndPlain.events[0]!.revertToPlainText(), true);
  const endPlainTexts: string[] = [];
  hEndPlain.getState().doc.forEach((n) => endPlainTexts.push(n.textContent));
  assert.ok(endPlainTexts.includes("## 末尾粘贴回退测试"));
  assert.ok(endPlainTexts.includes("- 末尾列表项"));

  const hEndCode = createPasteHarness([schema.nodes["paragraph"]!.create()], { from: 1 }, { withMetadataPlugins: true });
  assert.equal(hEndCode.paste({ text: mdEnd }), true);
  const endPosCode = hEndCode.getState().doc.content.size;
  hEndCode.dispatch(hEndCode.getState().tr.insert(endPosCode, schema.nodes["paragraph"]!.create()));
  assert.equal(hEndCode.events[0]!.revertToCodeBlock(), true);
  assert.equal(hEndCode.getState().doc.child(0).type.name, "codeBlock");
  assert.equal(hEndCode.getState().doc.child(0).textContent, mdEnd);
});
