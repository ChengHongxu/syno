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
import { DOMParser as PMParser, Fragment, Slice } from "@tiptap/pm/model";
import { normalizePastedHtml, isEmptySlice, isFlatSlice, looksLikeMarkdown, pasteNodesFromTextAsync, stripPastedFrontmatter } from "./clipboard.js";
import { pasteNodesFromText } from "./clipboard-markdown.js";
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

test("looksLikeMarkdown：单处标记不算，两处才算", () => {
  assert.equal(looksLikeMarkdown("# 只有一个标题\n\n普通文字"), false);
  assert.equal(looksLikeMarkdown("# 标题\n\n- 列表项"), true);
  assert.equal(looksLikeMarkdown("```\ncode\n```\n\n# 标题"), true);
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
