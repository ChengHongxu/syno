import test from "node:test";
import assert from "node:assert/strict";
import {
  diffTrees,
  extractBlockEdges,
  extractNodeRefs,
  extractPrincipalMentions,
  nodeRefTarget,
  normalizeTree,
  patchTree,
  principalRefTarget,
  treeText,
  treeToInput,
} from "./index.js";

test("treeToInput ∘ normalizeTree 保持 id/顺序/作者/props", () => {
  const tree = normalizeTree(
    [
      { type: "heading", props: { level: 1 }, text: "标题" },
      { type: "paragraph", text: "正文", author: "agent:pi" },
      { type: "blockquote", children: [{ type: "paragraph", text: "引用" }] },
    ],
    "human:cheng",
  );
  const again = normalizeTree(treeToInput(tree), "someone-else");
  assert.deepEqual(again, tree, "逐块 author 不能被调用者覆盖");
});

test("缺省 author 时沿用调用者", () => {
  const tree = normalizeTree([{ type: "paragraph", text: "x" }], "human:cheng");
  assert.equal(tree.blocks[tree.root[0]!]!.author, "human:cheng");
});

test("diffTrees 忽略键序差异（jsonb 读回后的常见情形）", () => {
  const a = normalizeTree([{ type: "paragraph", text: "同一段" }], "h");
  const b: typeof a = {
    version: 1,
    root: [...a.root],
    blocks: Object.fromEntries(
      Object.entries(a.blocks).map(([id, blk]) => [
        id,
        { ...blk, content: blk.content.map((n) => ({ text: n.text ?? "", type: n.type, marks: n.marks })) },
      ]),
    ),
  };
  assert.equal(JSON.stringify(a) === JSON.stringify(b), false, "前提：键序确实不同");
  const d = diffTrees(a, b);
  assert.deepEqual([d.added, d.removed, d.changed], [[], [], []]);
});

test("nodeRefTarget 只认 /p/ 前缀", () => {
  assert.equal(nodeRefTarget("/p/ABC"), "ABC");
  assert.equal(nodeRefTarget("/p/ABC#block"), "ABC");
  assert.equal(nodeRefTarget("https://x.com/p/ABC"), null);
  assert.equal(nodeRefTarget("/pages/ABC"), null);
  assert.equal(nodeRefTarget("/p/"), null);
});

test("extractNodeRefs：按块记、同块多目标、忽略外链", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "见 " },
          { type: "text", text: "页面一", marks: [{ type: "link", attrs: { href: "/p/N1" } }] },
          { type: "text", text: " 与 " },
          { type: "text", text: "页面二", marks: [{ type: "link", attrs: { href: "/p/N2" } }] },
        ],
      },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "外链", marks: [{ type: "link", attrs: { href: "https://example.com/p/N1" } }] },
        ],
      },
    ],
    "human:test",
  );
  const refs = extractNodeRefs(tree);
  assert.equal(refs.length, 2);
  assert.deepEqual(refs.map((r) => r.targetNodeId).sort(), ["N1", "N2"]);
  assert.deepEqual(refs.map((r) => r.text).sort(), ["页面一", "页面二"]);
  // 每个引用都带上了自己所在的块
  for (const r of refs) assert.ok(tree.blocks[r.blockId]);
});

test("extractNodeRefs：同一目标在同一块内只记一次", () => {
  const tree = normalizeTree(
    [{
      type: "paragraph",
      content: [
        { type: "text", text: "A", marks: [{ type: "link", attrs: { href: "/p/N1" } }] },
        { type: "text", text: "B", marks: [{ type: "link", attrs: { href: "/p/N1" } }] },
      ],
    }],
    "human:test",
  );
  const refs = extractNodeRefs(tree);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.text, "AB");
});

test("principalRefTarget 只认 /u/ 前缀", () => {
  assert.equal(principalRefTarget("/u/01M7USER"), "01M7USER");
  assert.equal(principalRefTarget("/p/01M7NODE"), null);
  assert.equal(principalRefTarget("https://x.com/u/01M7USER"), null);
  assert.equal(principalRefTarget("/u/"), null);
});

test("extractPrincipalMentions：支持 /u/ 链接与中文旁 @handle，忽略邮箱且同块去重", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        author: "agent:bot",
        content: [
          { type: "text", text: "请" },
          { type: "text", text: "@Cheng", marks: [{ type: "link", attrs: { href: "/u/P_CHENG" } }] },
          { type: "text", text: "与 @ops-agent 确认，联系邮箱 ops@example.com 不算提及，重复 @ops-agent 只算一次。" },
        ],
      },
    ],
    "human:fallback",
  );
  const mentions = extractPrincipalMentions(tree);
  assert.equal(mentions.length, 2);
  assert.equal(mentions.find((m) => m.targetPrincipalId === "P_CHENG")?.authorId, "agent:bot");
  assert.equal(mentions.find((m) => m.targetHandle === "ops-agent")?.authorId, "agent:bot");
  assert.ok(mentions[0]!.snippet.includes("@Cheng"));
});

test("inlineDatabase：normalizeTree / treeToInput / patchTree 完整保留属性并校验合法性", () => {
  const tree = normalizeTree(
    [
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JCOL00000000000000000001",
          viewType: "kanban",
          linked: true,
          viewConfig: { groupBy: "status", filters: [{ field: "priority", op: "eq", value: "P0" }] },
        },
      },
      {
        type: "inlineDatabase",
        props: {
          collectionId: "01JCOL00000000000000000002",
        },
      },
    ],
    "human:cheng",
  );
  const first = tree.blocks[tree.root[0]!]!;
  const second = tree.blocks[tree.root[1]!]!;
  assert.equal(first.props["collectionId"], "01JCOL00000000000000000001");
  assert.equal(first.props["viewType"], "kanban");
  assert.equal(first.props["linked"], true);
  assert.deepEqual(first.props["viewConfig"], {
    groupBy: "status",
    filters: [{ field: "priority", op: "eq", value: "P0" }],
  });
  assert.equal(second.props["collectionId"], "01JCOL00000000000000000002");
  assert.equal(second.props["viewType"], "table");
  assert.equal(second.props["linked"], false);
  assert.equal("viewConfig" in second.props, false);

  // treeToInput 往返无损
  const roundTripped = normalizeTree(treeToInput(tree), "other");
  assert.deepEqual(roundTripped, tree);

  // patchTree 更新 viewType 与 viewConfig 无损，且不污染原树
  const patched = patchTree(
    tree,
    [
      {
        op: "update",
        blockId: second.id,
        props: {
          collectionId: "01JCOL00000000000000000002",
          viewType: "calendar",
          linked: false,
          viewConfig: { dateField: "due_date" },
        },
      },
    ],
    "human:cheng",
  );
  assert.equal(patched.blocks[second.id]!.props["viewType"], "calendar");
  assert.deepEqual(patched.blocks[second.id]!.props["viewConfig"], { dateField: "due_date" });
  assert.equal(tree.blocks[second.id]!.props["viewType"], "table");

  // 非法 viewType 或非对象 viewConfig 拒绝
  assert.throws(
    () =>
      normalizeTree(
        [{ type: "inlineDatabase", props: { collectionId: "c1", viewType: "gallery" } }],
        "human:cheng",
      ),
    /viewType 非法/,
  );
  assert.throws(
    () =>
      normalizeTree(
        [{ type: "inlineDatabase", props: { collectionId: "c1", viewConfig: ["not-object"] } }],
        "human:cheng",
      ),
    /viewConfig 必须是纯 JSON 对象/,
  );
});

test("N6-A 块与行内节点：columnList/column/mathBlock/inlineMath/bookmark/fileBlock/subpage/toggle(level)/comment 校验与往返", () => {
  const tree = normalizeTree(
    [
      {
        type: "toggle",
        props: { summary: "二级折叠标题", open: true, level: 2 },
        children: [{ type: "paragraph", text: "折叠正文" }],
      },
      {
        type: "columnList",
        children: [
          {
            type: "column",
            props: { width: 0.4 },
            children: [{ type: "paragraph", text: "左栏内容" }],
          },
          {
            type: "column",
            props: { width: 0.6 },
            children: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "行内公式 " },
                  { type: "inlineMath", latex: "E = mc^2" },
                  { type: "text", text: " 与 " },
                  {
                    type: "text",
                    text: "评论锚点",
                    marks: [{ type: "comment", attrs: { commentId: "01JCMT00000000000000000001" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "mathBlock",
        props: { latex: "\\int_0^1 x^2 \\, dx = \\frac{1}{3}" },
      },
      {
        type: "bookmark",
        props: {
          url: "https://example.com/spec",
          title: "规范文档",
          description: "书签摘要",
          favicon: "https://example.com/favicon.ico",
          image: "https://example.com/og.png",
        },
      },
      {
        type: "fileBlock",
        props: {
          fileId: "01JFILE0000000000000000001",
          name: "roadmap.pdf",
          size: 4096,
          mimeType: "application/pdf",
          caption: "路线图文档",
        },
      },
      {
        type: "subpage",
        props: {
          nodeId: "01JSUB00000000000000000001",
          title: "子页面标题",
          icon: "📄",
        },
      },
    ],
    "human:cheng",
  );

  // treeToInput -> normalizeTree 完全幂等
  assert.deepEqual(normalizeTree(treeToInput(tree), "other"), tree);

  const [toggleId, colListId, mathId, bmId, fileId, subId] = tree.root;
  assert.equal(tree.blocks[toggleId!]!.props["level"], 2);
  assert.equal(tree.blocks[colListId!]!.children.length, 2);
  const col0 = tree.blocks[tree.blocks[colListId!]!.children[0]!]!;
  assert.equal(col0.props["width"], 0.4);
  assert.equal(tree.blocks[mathId!]!.props["latex"], "\\int_0^1 x^2 \\, dx = \\frac{1}{3}");
  assert.equal(tree.blocks[bmId!]!.props["title"], "规范文档");
  assert.equal(tree.blocks[fileId!]!.props["size"], 4096);
  assert.equal(tree.blocks[subId!]!.props["nodeId"], "01JSUB00000000000000000001");

  // subpage 纳入 extractNodeRefs，确保双链与反向引用追踪
  const refs = extractNodeRefs(tree);
  assert.ok(refs.some((r) => r.blockId === subId && r.targetNodeId === "01JSUB00000000000000000001"));

  // treeText 包含公式、书签、附件与子页信息
  const fullText = treeText(tree);
  assert.ok(fullText.includes("E = mc^2"));
  assert.ok(fullText.includes("规范文档"));
  assert.ok(fullText.includes("roadmap.pdf"));
  assert.ok(fullText.includes("子页面标题"));

  // 非法属性校验
  assert.throws(
    () => normalizeTree([{ type: "toggle", props: { summary: "x", level: 5 } }], "human:cheng"),
    /level/,
  );
  assert.throws(
    () => normalizeTree([{ type: "column", props: { width: -1 } }], "human:cheng"),
    /width/,
  );
  assert.throws(
    () => normalizeTree([{ type: "fileBlock", props: { fileId: "f1", name: "a", size: -1 } }], "human:cheng"),
    /size/,
  );
});

test("mention 行内节点：校验、纯文本、edges 与 nodeRefs 提取", () => {
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "参考 " },
          { type: "mention", id: "01JMNT00000000000000000001", label: "架构说明" },
        ],
      },
    ],
    "human:cheng",
  );
  assert.deepEqual(normalizeTree(treeToInput(tree), "other"), tree);
  assert.ok(treeText(tree).includes("@架构说明"));

  const refs = extractNodeRefs(tree);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.targetNodeId, "01JMNT00000000000000000001");

  const edges = extractBlockEdges(tree);
  assert.ok(edges.some((e) => e.kind === "references" && e.dstNodeId === "01JMNT00000000000000000001"));

  assert.throws(
    () => normalizeTree([{ type: "paragraph", content: [{ type: "mention", id: "" }] }], "human:cheng"),
    /mention/,
  );
});

test("diffTrees：捕获顶层 root 重排变更，不因单纯插入/删除产生误报", () => {
  const a = normalizeTree(
    [
      { id: "B1", type: "paragraph", text: "一" },
      { id: "B2", type: "paragraph", text: "二" },
      { id: "B3", type: "paragraph", text: "三" },
    ],
    "human:cheng",
  );
  // 交换顶层块顺序：B1 与 B2 互换
  const reordered = patchTree(a, [{ op: "move", blockId: "B2", parentId: null, afterId: null }], "human:cheng");
  // 注意 afterId: null 在 patchTree 里是追加到末尾，得到 [B1, B3, B2]
  const dReorder = diffTrees(a, reordered);
  assert.deepEqual(dReorder.added, []);
  assert.deepEqual(dReorder.removed, []);
  assert.ok(dReorder.changed.includes("B2"), "重排的顶层块必须进入 changed");
  assert.ok(dReorder.changed.includes("B3"), "顺位受影响的顶层块应进入 changed");

  // 单纯删除首块：不应产生多余 changed
  const deleted = patchTree(a, [{ op: "delete", blockId: "B1" }], "human:cheng");
  const dDel = diffTrees(a, deleted);
  assert.deepEqual(dDel.removed, ["B1"]);
  assert.deepEqual(dDel.changed, []);
});

test("patchTree：insert 与 move 严格校验 MAX_DEPTH（≤ 8 层）", () => {
  // 构造 8 层合法嵌套树
  type NestedBlock = { id: string; type: string; children?: NestedBlock[] };
  const makeNested = (depth: number): NestedBlock =>
    depth === 1
      ? { id: "D8", type: "paragraph" }
      : { id: `D${9 - depth}`, type: "blockquote", children: [makeNested(depth - 1)] };
  const deepTree = normalizeTree([makeNested(8)], "human:cheng");

  // 在第 8 层下继续 insert 应报错
  assert.throws(
    () =>
      patchTree(
        deepTree,
        [{ op: "insert", parentId: "D8", block: { type: "paragraph", text: "越界" } }],
        "human:cheng",
      ),
    /超过 8 层/,
  );

  // 把含子树的块 move 到第 7 层下（总深 9）也应报错
  const withTwo = patchTree(
    deepTree,
    [
      {
        op: "insert",
        parentId: null,
        block: { id: "SUB1", type: "blockquote", children: [{ id: "SUB2", type: "paragraph", text: "子" }] },
      },
    ],
    "human:cheng",
  );
  assert.throws(
    () => patchTree(withTwo, [{ op: "move", blockId: "SUB1", parentId: "D7" }], "human:cheng"),
    /超过 8 层/,
  );
});

test("BlockProvenance：normalizeTree / treeToInput / patchTree 完整往返与更新", () => {
  const tree = normalizeTree(
    [
      {
        id: "BP1",
        type: "paragraph",
        text: "由 Agent 整理的性能摘要",
        provenance: {
          source: "mcp:claude-code",
          tool: "node_setBlocks",
          rationale: "根据评审报告整理核心指标",
        },
      },
      {
        id: "BP2",
        type: "paragraph",
        text: "空白 provenance 会被折叠为 undefined",
        provenance: { source: "   " },
      },
    ],
    "agent:bot",
  );

  assert.deepEqual(tree.blocks["BP1"]!.provenance, {
    source: "mcp:claude-code",
    tool: "node_setBlocks",
    rationale: "根据评审报告整理核心指标",
  });
  assert.equal(tree.blocks["BP2"]!.provenance, undefined);

  // treeToInput -> normalizeTree 保持 provenance 不丢失
  const back = normalizeTree(treeToInput(tree), "other");
  assert.deepEqual(back, tree);

  // patchTree update 支持单独更新或清除 provenance
  const updated = patchTree(
    tree,
    [
      {
        op: "update",
        blockId: "BP1",
        provenance: { source: "session:S1", tool: "node_patchBlocks", rationale: "补充数据引用" },
      },
    ],
    "agent:bot",
  );
  assert.deepEqual(updated.blocks["BP1"]!.provenance, {
    source: "session:S1",
    tool: "node_patchBlocks",
    rationale: "补充数据引用",
  });

  const cleared = patchTree(updated, [{ op: "update", blockId: "BP1", provenance: null }], "human:cheng");
  assert.equal(cleared.blocks["BP1"]!.provenance, undefined);
});

test("diffTrees：捕获仅 lastEdit 变更与仅 provenance 变更，不因 undefined/省略产生误报", () => {
  const base = normalizeTree(
    [
      { id: "B1", type: "paragraph", text: "Agent 起草的段落", author: "agent:bot", lastEdit: "agent:bot" },
      { id: "B2", type: "paragraph", text: "人类段落", author: "human:cheng" },
    ],
    "human:cheng",
  );

  // 1. 人类点「标记已复核」：只更新 B1 的 lastEdit，正文/属性/子块均不变
  const reviewed = normalizeTree(
    [
      { id: "B1", type: "paragraph", text: "Agent 起草的段落", author: "agent:bot", lastEdit: "human:cheng" },
      { id: "B2", type: "paragraph", text: "人类段落", author: "human:cheng", lastEdit: "human:cheng" },
    ],
    "human:cheng",
  );
  const dReview = diffTrees(base, reviewed);
  assert.deepEqual(dReview.added, []);
  assert.deepEqual(dReview.removed, []);
  assert.deepEqual(dReview.changed, ["B1"]);

  // 2. 仅更新 provenance（新增、修改与清除均应捕获）
  const withProv = patchTree(
    base,
    [
      {
        op: "update",
        blockId: "B1",
        provenance: { source: "mcp:claude-code", tool: "node_patchBlocks", rationale: "补充出处" },
      },
    ],
    "agent:bot",
  );
  const dProvAdd = diffTrees(base, withProv);
  assert.deepEqual(dProvAdd.changed, ["B1"]);

  const withProvModified = patchTree(
    withProv,
    [
      {
        op: "update",
        blockId: "B1",
        provenance: { source: "mcp:claude-code", tool: "node_patchBlocks", rationale: "更新出处" },
      },
    ],
    "agent:bot",
  );
  assert.deepEqual(diffTrees(withProv, withProvModified).changed, ["B1"]);

  const withProvCleared = patchTree(withProvModified, [{ op: "update", blockId: "B1", provenance: null }], "agent:bot");
  assert.deepEqual(diffTrees(withProvModified, withProvCleared).changed, ["B1"]);

  // 3. 键序不同、空白 provenance 与旧数据缺省 lastEdit（等于 author）不产生误报
  const legacyBefore: typeof base = {
    version: 1,
    root: [...base.root],
    blocks: {
      B1: {
        ...base.blocks["B1"]!,
        provenance: { tool: "t1", source: "s1" },
      },
      B2: {
        id: "B2",
        type: "paragraph",
        content: base.blocks["B2"]!.content,
        props: {},
        author: "human:cheng",
        children: [],
      },
    },
  };
  const equivalentAfter: typeof base = {
    version: 1,
    root: [...base.root],
    blocks: {
      B1: {
        ...base.blocks["B1"]!,
        provenance: { source: "s1", tool: "t1" },
      },
      B2: {
        ...base.blocks["B2"]!,
        lastEdit: "human:cheng",
        provenance: undefined,
      },
    },
  };
  const dEq = diffTrees(legacyBefore, equivalentAfter);
  assert.deepEqual([dEq.added, dEq.removed, dEq.changed], [[], [], []]);
});

