/**
 * 本地镜像的纯函数部分测试。
 *
 * 落盘路径的风险点（文件名清洗、同名去重、路径穿越）都在这里盯住，
 * 不依赖数据库：mirrorSpace 的 IO 部分用临时目录单独测一次。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isInsideRoot, mirrorSpace, safeName, type MirrorNode } from "./mirror.js";

test("文件名：去掉路径分隔符与 Windows 保留字符", () => {
  assert.equal(safeName("a/b\\c:d*e?f\"g<h>i|j"), "a-b-c-d-e-f-g-h-i-j");
});

test("文件名：前导点被去掉，避免变成隐藏文件", () => {
  assert.equal(safeName("...secret"), "secret");
});

test("文件名：空标题与纯点标题回退到占位名", () => {
  assert.equal(safeName(""), "无标题");
  assert.equal(safeName("   "), "无标题");
  assert.equal(safeName(".."), "无标题");
});

test("文件名：超长标题被截断到 80 字符", () => {
  const name = safeName("长".repeat(200));
  assert.equal(name.length, 80);
});

test("路径校验：同名文件与子路径都在根内", () => {
  const root = "/tmp/vault";
  assert.equal(isInsideRoot(root, "/tmp/vault/a.md"), true);
  assert.equal(isInsideRoot(root, "/tmp/vault/sub/a.md"), true);
  assert.equal(isInsideRoot(root, "/tmp/vault"), true);
});

test("路径校验：穿越到根外的路径被判定为外", () => {
  const root = "/tmp/vault";
  assert.equal(isInsideRoot(root, "/tmp/vault/../etc/passwd"), false);
  assert.equal(isInsideRoot(root, "/etc/passwd"), false);
  assert.equal(isInsideRoot(root, "/tmp/vault-evil/a.md"), false);
});

test("镜像：doc 写成 Markdown，集合建目录，record 写成字段清单", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-mirror-"));
  try {
    // 用一个假的 pool 顶住 loadNodes：这里测的是文件布局，不是 SQL
    const pool = fakePool([
      node({ id: "d1", type: "doc", title: "第一篇", doc: tree([para("正文")]) }),
      node({ id: "d2", type: "doc", title: "第一篇", doc: tree([para("同名")]) }),
      node({ id: "c1", type: "collection", title: "任务" }),
      node({ id: "r1", type: "record", title: "写周报", parentId: "c1", props: { status: "进行中" } }),
      node({ id: "v1", type: "view", title: "视图" }),
    ]) as never;

    const result = await mirrorSpace(pool, "space1", dir);
    assert.equal(result.written, 3); // 两篇文档 + 集合里的一条记录（集合目录不算文件）
    assert.equal(result.skipped, 1); // 视图不落盘

    const first = await readFile(join(dir, "第一篇.md"), "utf8");
    assert.match(first, /正文/);

    // 同名文档不能互相覆盖
    assert.ok(result.files.includes("第一篇 (2).md"), `实际: ${result.files.join(", ")}`);

    const rec = await readFile(join(dir, "任务", "写周报.md"), "utf8");
    assert.match(rec, /进行中/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------ 测试夹具 ------------------------------ */

function node(over: Partial<MirrorNode> & { id: string }): MirrorNode {
  return {
    id: over.id,
    type: over.type ?? "doc",
    title: over.title ?? "",
    props: over.props ?? {},
    doc: over.doc ?? null,
    parentId: over.parentId ?? null,
    spaceId: "space1",
    spaceName: "默认空间",
    sortKey: over.sortKey ?? over.id,
  };
}

function para(text: string) {
  return { type: "paragraph", text };
}

function tree(blocks: { type: string; text?: string }[]) {
  const out: Record<string, unknown> = {};
  const root: string[] = [];
  blocks.forEach((b, i) => {
    const id = `b${i}`;
    root.push(id);
    out[id] = {
      id,
      type: b.type,
      content: b.text ? [{ type: "text", text: b.text }] : [],
      props: {},
      author: "human:test",
      children: [],
    };
  });
  return { version: 1, root, blocks: out };
}

/** 假 pool：返回 SQL 形状的行（snake_case），不是镜像用的 camelCase 视图 */
function fakePool(nodes: MirrorNode[]) {
  return {
    query: async () => ({
      rows: nodes.map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        props: n.props,
        doc: n.doc,
        parent_id: n.parentId,
        space_id: n.spaceId,
        space_name: n.spaceName,
        sort_key: n.sortKey,
      })),
    }),
  };
}
