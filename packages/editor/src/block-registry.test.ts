import assert from "node:assert/strict";
import test from "node:test";
import { Node } from "@tiptap/core";
import { normalizeTree } from "@syno/blocks";
import {
  BLOCK_NODE_TYPES,
  BlockDescriptorRegistry,
  defaultBlockRegistry,
  docToTree,
  getSchema,
  markdownToInput,
  treeToDoc,
  treeToMarkdown,
  validateTree,
} from "./index.js";

test("BlockDescriptorRegistry：支持注册、按类别筛选、防重、覆盖与订阅通知", () => {
  const reg = new BlockDescriptorRegistry();
  const events: Array<{ type: string; active: boolean }> = [];
  const unsub = reg.subscribe((type, desc) => {
    events.push({ type, active: Boolean(desc) });
  });

  const DummyBlock = Node.create({
    name: "dummyWidget",
    group: "block",
    atom: true,
  });

  reg.register({
    type: "dummyWidget",
    category: "widget",
    isAtomic: true,
    extension: DummyBlock,
    toMarkdown: (_block, indent) => `${" ".repeat(indent)}<!-- syno:dummyWidget -->\n\n`,
    fromMarkdownLine: (line) =>
      /^<!--\s*syno:dummyWidget\s*-->$/.test(line.trim()) ? { type: "dummyWidget", props: {} } : null,
    isMarkdownStart: (trimmed) => /^<!--\s*syno:dummyWidget\s*-->$/.test(trimmed),
  });

  assert.equal(reg.has("dummyWidget"), true);
  assert.equal(reg.get("dummyWidget")?.category, "widget");
  assert.deepEqual(reg.atomicTypes(), ["dummyWidget"]);
  assert.deepEqual(reg.identityTypes(), ["dummyWidget"]);
  assert.equal(reg.extensions().length, 1);
  assert.equal(reg.list({ category: "widget" }).length, 1);
  assert.equal(reg.list({ category: "basic" }).length, 0);

  // 重复注册默认抛错，显式 override 允许替换
  assert.throws(() => {
    reg.register({
      type: "dummyWidget",
      category: "widget",
      extension: DummyBlock,
    });
  });

  reg.register(
    {
      type: "dummyWidget",
      category: "advanced",
      isVoid: true,
      hasBlockIdentity: false,
      extension: DummyBlock,
    },
    { override: true },
  );
  assert.equal(reg.get("dummyWidget")?.category, "advanced");
  assert.deepEqual(reg.voidTypes(), ["dummyWidget"]);
  assert.deepEqual(reg.identityTypes(), []);

  assert.equal(reg.unregister("dummyWidget"), true);
  assert.equal(reg.has("dummyWidget"), false);
  unsub();
  assert.deepEqual(events, [
    { type: "dummyWidget", active: true },
    { type: "dummyWidget", active: true },
    { type: "dummyWidget", active: false },
  ]);
});

test("defaultBlockRegistry：内置预注册 queryView 与 mcpAppWidget 并同步 BLOCK_NODE_TYPES", () => {
  assert.equal(defaultBlockRegistry.has("queryView"), true);
  assert.equal(defaultBlockRegistry.has("mcpAppWidget"), true);
  assert.equal(BLOCK_NODE_TYPES.has("queryView"), true);
  assert.equal(BLOCK_NODE_TYPES.has("mcpAppWidget"), true);
  assert.ok(defaultBlockRegistry.atomicTypes().includes("queryView"));
  assert.ok(defaultBlockRegistry.atomicTypes().includes("mcpAppWidget"));
});

test("queryView 与 mcpAppWidget：BlockTree ⇄ ProseMirror 无损往返与原子块校验", () => {
  const schema = getSchema();
  const queryCfg = JSON.stringify({ types: ["doc"], tag: "架构", sortBy: "updatedAt" });
  const widgetParams = JSON.stringify({ filter: "verified", limit: 10 });

  const tree = normalizeTree(
    [
      {
        type: "queryView",
        props: {
          title: "已验证架构文档",
          layout: "cards",
          queryConfigJson: queryCfg,
        },
      },
      {
        type: "mcpAppWidget",
        props: {
          appId: "01JAPP001",
          title: "知识健康仪表盘",
          paramsJson: widgetParams,
          height: 420,
        },
      },
    ],
    "human-1",
  );

  validateTree(tree, schema);
  const pmJson = treeToDoc(tree, schema);
  const pmDoc = schema.nodeFromJSON(pmJson);
  const roundtrip = docToTree(pmDoc, { authorFallback: "human-1" });

  assert.equal(roundtrip.root.length, 2);
  const qBlock = roundtrip.blocks[roundtrip.root[0]!]!;
  const wBlock = roundtrip.blocks[roundtrip.root[1]!]!;

  assert.equal(qBlock.type, "queryView");
  assert.equal(qBlock.props["title"], "已验证架构文档");
  assert.equal(qBlock.props["layout"], "cards");
  assert.equal(qBlock.props["queryConfigJson"], queryCfg);

  assert.equal(wBlock.type, "mcpAppWidget");
  assert.equal(wBlock.props["appId"], "01JAPP001");
  assert.equal(wBlock.props["title"], "知识健康仪表盘");
  assert.equal(wBlock.props["paramsJson"], widgetParams);
  assert.equal(wBlock.props["height"], 420);

  // 原子块不允许携带正文内联内容
  const badAtomic = normalizeTree(
    [{ type: "queryView", props: { title: "非法" }, text: "不允许正文" }],
    "human-1",
  );
  assert.throws(() => treeToDoc(badAtomic, schema));
});

test("queryView 与 mcpAppWidget：Markdown 注释投影导出与导入无损往返（含特殊字符转义）", () => {
  const tree = normalizeTree(
    [
      { type: "paragraph", text: "前文段落" },
      {
        type: "queryView",
        props: {
          title: "跨库视图 --> 过滤",
          layout: "list",
          queryConfigJson: JSON.stringify({ text: "a--b>c", sortBy: "updatedAt" }),
        },
      },
      {
        type: "mcpAppWidget",
        props: {
          appId: "app_demo",
          title: "SEP-1865 组件",
          paramsJson: JSON.stringify({ note: "x-->y" }),
          height: 480,
        },
      },
      { type: "paragraph", text: "后文段落" },
    ],
    "human-1",
  );

  const md = treeToMarkdown(tree, { blockIds: "none" });
  assert.match(md, /<!-- syno:queryView \{.*\} -->/);
  assert.match(md, /<!-- syno:mcpAppWidget \{.*\} -->/);

  const parsed = markdownToInput(md);
  assert.deepEqual(
    parsed.map((b) => b.type),
    ["paragraph", "queryView", "mcpAppWidget", "paragraph"],
  );

  assert.equal(parsed[1]!.props?.["title"], "跨库视图 --> 过滤");
  assert.equal(parsed[1]!.props?.["layout"], "list");
  assert.equal(
    parsed[1]!.props?.["queryConfigJson"],
    JSON.stringify({ text: "a--b>c", sortBy: "updatedAt" }),
  );

  assert.equal(parsed[2]!.props?.["appId"], "app_demo");
  assert.equal(parsed[2]!.props?.["title"], "SEP-1865 组件");
  assert.equal(parsed[2]!.props?.["height"], 480);
  assert.equal(parsed[2]!.props?.["paramsJson"], JSON.stringify({ note: "x-->y" }));
});
