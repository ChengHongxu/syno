import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { EditorState } from "@tiptap/pm/state";
import { normalizeTree } from "@syno/blocks";
import {
  clearHighlightCache,
  computeCodeHighlightSpans,
  ensureLowlightLoaded,
  getHighlightCacheStats,
  normalizeCodeLanguage,
} from "./blocks/code-block.js";
import { authorTracePlugin, AuthorTraceKey } from "./author-trace.js";
import { treeToDoc } from "./codec.js";
import { BLOCK_ID, BLOCK_LAST_EDIT, BLOCK_PROPS } from "./extensions.js";
import { getSchema } from "./schema.js";
import { dedupeTopLevelBlocks, treeToYDoc, yDocToTree } from "./ydoc.js";

test("normalizeCodeLanguage：提取围栏首 token、剥离前导点并映射常见别名", () => {
  assert.equal(normalizeCodeLanguage("python title:customize"), "python");
  assert.equal(normalizeCodeLanguage("cpp title:kernel.cpp fold"), "cpp");
  assert.equal(normalizeCodeLanguage("mlir title:mod.module fold"), "mlir");
  assert.equal(normalizeCodeLanguage("  .TSX title:App.tsx  "), "typescript");
  assert.equal(normalizeCodeLanguage("py"), "python");
  assert.equal(normalizeCodeLanguage("ts"), "typescript");
  assert.equal(normalizeCodeLanguage("tsx"), "typescript");
  assert.equal(normalizeCodeLanguage("js"), "javascript");
  assert.equal(normalizeCodeLanguage("jsx"), "javascript");
  assert.equal(normalizeCodeLanguage("mjs"), "javascript");
  assert.equal(normalizeCodeLanguage("cjs"), "javascript");
  assert.equal(normalizeCodeLanguage("sh"), "bash");
  assert.equal(normalizeCodeLanguage("zsh"), "bash");
  assert.equal(normalizeCodeLanguage("shell"), "bash");
  assert.equal(normalizeCodeLanguage("yml"), "yaml");
  assert.equal(normalizeCodeLanguage("html"), "xml");
  assert.equal(normalizeCodeLanguage("htm"), "xml");
  assert.equal(normalizeCodeLanguage("svg"), "xml");
  assert.equal(normalizeCodeLanguage("md"), "markdown");
  assert.equal(normalizeCodeLanguage("rs"), "rust");
  assert.equal(normalizeCodeLanguage("cs"), "csharp");
  assert.equal(normalizeCodeLanguage("h"), "cpp");
  assert.equal(normalizeCodeLanguage("hpp"), "cpp");
  assert.equal(normalizeCodeLanguage("cc"), "cpp");
  assert.equal(normalizeCodeLanguage("cxx"), "cpp");
  assert.equal(normalizeCodeLanguage("golang"), "go");
  assert.equal(normalizeCodeLanguage("mmd"), "mermaid");
  assert.equal(normalizeCodeLanguage(null), "");
  assert.equal(normalizeCodeLanguage(undefined), "");
  assert.equal(normalizeCodeLanguage("   "), "");
});

test("未知显式语言与纯文本/Mermaid 直接跳过 highlightAuto（<1ms）", async () => {
  await ensureLowlightLoaded();
  clearHighlightCache();

  // 构造 12KB MLIR 块，验证不会退化为 37 语言 highlightAuto
  const mlirLine = "  %0 = arith.addf %arg0, %arg1 : tensor<32x32xf32>\n";
  const mlirBlock = `module {\n${mlirLine.repeat(240)}}\n`;
  assert.ok(mlirBlock.length > 11_000);

  const t0 = performance.now();
  const mlirSpans = computeCodeHighlightSpans("mlir title:mod.module fold", mlirBlock);
  const mlirElapsed = performance.now() - t0;
  assert.deepEqual(mlirSpans, []);
  assert.ok(mlirElapsed < 5, `未知语言不应触发 highlightAuto，实际耗时 ${mlirElapsed.toFixed(2)}ms`);

  for (const skipLang of ["text", "plaintext", "txt", "plain", "mermaid", "mmd", "none", "raw"]) {
    assert.deepEqual(computeCodeHighlightSpans(skipLang, "def foo(): return 42"), []);
  }

  // 未指定语言的超长日志（>2500 字符）同样直接跳过
  const bigUntyped = "const value = 12345;\n".repeat(200);
  assert.ok(bigUntyped.length > 2500);
  const t1 = performance.now();
  assert.deepEqual(computeCodeHighlightSpans("", bigUntyped), []);
  assert.ok(performance.now() - t1 < 5);

  // 未指定语言的短代码仍走精简子集自动高亮
  const autoSpans = computeCodeHighlightSpans("", "def add(a, b):\n  return a + b\n");
  assert.ok(autoSpans.length > 0);
});

test("模块级 LRU 缓存：重复高亮与别名归一化后直接命中缓存", async () => {
  await ensureLowlightLoaded();
  clearHighlightCache();

  const code = "def customize(x: int) -> int:\n    return x * 2\n";
  const first = computeCodeHighlightSpans("python title:customize", code);
  assert.ok(first.length > 0, "合法 Python 代码应产出语法高亮 span");
  assert.deepEqual(getHighlightCacheStats(), { size: 1, hits: 0, misses: 1 });

  // 相同代码 + 等价别名 py 应命中同一缓存项
  const second = computeCodeHighlightSpans("py", code);
  assert.strictEqual(second, first);
  assert.deepEqual(getHighlightCacheStats(), { size: 1, hits: 1, misses: 1 });
});

test("AuthorTrace 增量更新：单块修改与 setNodeAttribute 精确更新装饰而不波及未改块", () => {
  const SELF = "01SELF00000000000000000000";
  const AGENT = "01AGENT0000000000000000000";
  const OTHER = "01OTHER0000000000000000000";
  const schema = getSchema();
  const tree = normalizeTree(
    [
      { type: "paragraph", text: "本人段落", author: SELF },
      { type: "paragraph", text: "Agent段落", author: AGENT, lastEdit: AGENT },
      { type: "paragraph", text: "他人段落", author: OTHER, lastEdit: OTHER },
    ],
    SELF,
  );
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const state = EditorState.create({
    doc,
    plugins: [authorTracePlugin(() => ({ selfId: SELF, agentIds: new Set([AGENT]) }))],
  });

  // 1. 在第一段打字，第二/三段装饰应保持完好且位置正确映射
  const typed = state.apply(state.tr.insertText("追加", 2));
  const set1 = AuthorTraceKey.getState(typed)!;
  const decs1 = set1.find(0, typed.doc.content.size);
  assert.equal(decs1.length, 2);

  // 2. 通过 setNodeAttribute（AttrStep）把 Agent 段落标为本人已复核，应精准移除该块装饰
  const agentPos = typed.doc.child(0).nodeSize;
  const reviewed = typed.apply(typed.tr.setNodeAttribute(agentPos, BLOCK_LAST_EDIT, SELF));
  const set2 = AuthorTraceKey.getState(reviewed)!;
  const decs2 = set2.find(0, reviewed.doc.content.size);
  assert.equal(decs2.length, 1);
  const thirdPos = agentPos + reviewed.doc.child(1).nodeSize;
  assert.equal(decs2[0]!.from, thirdPos);
});

test("codec：原生属性不再重复写入 BLOCK_PROPS，同时保留自定义扩展属性", () => {
  const schema = getSchema();
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 2 }, text: "标题" },
      { type: "codeBlock", props: { language: "python", wrap: true }, text: "print(1)" },
      { type: "paragraph", props: { customMeta: "keep-me" }, text: "带自定义属性" },
    ],
    "human:cheng",
  );
  const pmJson = treeToDoc(tree, schema);
  const nodes = pmJson.content ?? [];
  assert.equal(nodes[0]!.attrs?.[BLOCK_PROPS], undefined, "heading.level 已是原生属性，不应重复写入 BLOCK_PROPS");
  assert.equal(nodes[1]!.attrs?.[BLOCK_PROPS], undefined, "codeBlock.language/wrap 不应重复写入 BLOCK_PROPS");
  assert.deepEqual(nodes[2]!.attrs?.[BLOCK_PROPS], { customMeta: "keep-me" });

  const back = yDocToTree(treeToYDoc(tree, schema), schema);
  assert.equal(back.blocks[tree.root[0]!]!.props["level"], 2);
  assert.equal(back.blocks[tree.root[1]!]!.props["language"], "python");
  assert.equal(back.blocks[tree.root[1]!]!.props["wrap"], true);
  assert.equal(back.blocks[tree.root[2]!]!.props["customMeta"], "keep-me");
});

test("dedupeTopLevelBlocks：无重复时走惰性快路径，撞号时区分同构副本删除与异构重签 ID", () => {
  const schema = getSchema();
  const tree = normalizeTree(
    Array.from({ length: 100 }, (_, i) => ({ type: "paragraph" as const, text: `段落 ${i}` })),
    "human:cheng",
  );
  const cleanDoc = treeToYDoc(tree, schema);
  assert.deepEqual(dedupeTopLevelBlocks(cleanDoc), []);

  // 制造一个同构重复副本 + 一个内容不同的撞号块
  const frag = cleanDoc.getXmlFragment("content");
  const dupId = tree.root[0]!;
  const diffId = tree.root[1]!;
  cleanDoc.transact(() => {
    const sameCopy = new Y.XmlElement("paragraph");
    sameCopy.setAttribute(BLOCK_ID, dupId);
    sameCopy.setAttribute("author", "human:cheng");
    sameCopy.setAttribute("lastEdit", "human:cheng");
    sameCopy.insert(0, [new Y.XmlText("段落 0")]);

    const diffCopy = new Y.XmlElement("paragraph");
    diffCopy.setAttribute(BLOCK_ID, diffId);
    diffCopy.insert(0, [new Y.XmlText("用户拆分出的新内容")]);

    frag.insert(frag.length, [sameCopy, diffCopy]);
  });

  const removed = dedupeTopLevelBlocks(cleanDoc);
  assert.deepEqual(removed, [dupId]);
  // 总块数应为 101（原 100 块 + 1 个异构撞号块获得新 ID；同构副本已被删）
  const back = yDocToTree(cleanDoc, schema);
  assert.equal(back.root.length, 101);
  assert.equal(back.blocks[back.root[100]!]!.content[0]!.text, "用户拆分出的新内容");
  assert.notEqual(back.root[100], diffId);
});
