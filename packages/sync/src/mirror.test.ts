/**
 * 本地镜像的纯函数部分测试。
 *
 * 落盘路径的风险点（文件名清洗、同名去重、路径穿越）都在这里盯住，
 * 不依赖数据库：mirrorSpace 的 IO 部分用临时目录单独测一次。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignSpaceDirs, isInsideRoot, mirrorSpace, safeName, type MirrorNode } from "./mirror.js";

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

test("空间目录：不重名时直接用空间名", () => {
  const dirs = assignSpaceDirs([
    { id: "01ABC", name: "笔记" },
    { id: "01DEF", name: "归档" },
  ]);
  assert.equal(dirs.get("01ABC"), "笔记");
  assert.equal(dirs.get("01DEF"), "归档");
});

test("空间目录：重名时追加 ID 尾号，且各自唯一", () => {
  const spaces = [
    { id: "01M7AAAAAAAAAAAA111", name: "M0 验收" },
    { id: "01M7BBBBBBBBBBBB222", name: "M0 验收" },
    { id: "01M7CCCCCCCCCCCC333", name: "笔记" },
  ];
  const dirs = assignSpaceDirs(spaces);
  assert.equal(dirs.get("01M7AAAAAAAAAAAA111"), "M0 验收-AAA111");
  assert.equal(dirs.get("01M7BBBBBBBBBBBB222"), "M0 验收-BBB222");
  assert.equal(dirs.get("01M7CCCCCCCCCCCC333"), "笔记", "不重名的空间不受影响");
  assert.equal(new Set(dirs.values()).size, 3);
});

test("空间目录：重名且清洗后撞车（A/B 与 A:B）也不互相覆盖", () => {
  const dirs = assignSpaceDirs([
    { id: "01X", name: "A/B" },
    { id: "01Y", name: "A:B" },
  ]);
  assert.equal(new Set(dirs.values()).size, 2);
});

test("镜像：上一轮写过、这一轮已删除的文档从 vault 里消失", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-prune-"));
  try {
    const both = [
      node({ id: "d1", type: "doc", title: "保留", doc: tree([para("还在")]) }),
      node({ id: "d2", type: "doc", title: "会被删", doc: tree([para("旧内容")]) }),
    ];
    await mirrorSpace(fakePool(both) as never, "space1", dir);
    assert.ok(await exists(join(dir, "会被删.md")));

    const result = await mirrorSpace(fakePool([both[0]!]) as never, "space1", dir);
    assert.equal(result.removed, 1);
    assert.equal(await exists(join(dir, "会被删.md")), false);
    assert.equal(await exists(join(dir, "保留.md")), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("镜像：文档改名后旧文件消失、新文件出现，不留两份", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-rename-"));
  try {
    await mirrorSpace(fakePool([node({ id: "d1", title: "旧标题" })]) as never, "space1", dir);
    await mirrorSpace(fakePool([node({ id: "d1", title: "新标题" })]) as never, "space1", dir);
    assert.equal(await exists(join(dir, "旧标题.md")), false);
    assert.equal(await exists(join(dir, "新标题.md")), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("镜像：不删用户自己放进 vault 的文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-userfile-"));
  try {
    await mirrorSpace(fakePool([node({ id: "d1", title: "文档" })]) as never, "space1", dir);
    await writeFile(join(dir, "我自己的笔记.md"), "手写的", "utf8");
    await mirrorSpace(fakePool([]) as never, "space1", dir);
    assert.equal(await exists(join(dir, "文档.md")), false, "我们写过的该删");
    assert.equal(await exists(join(dir, "我自己的笔记.md")), true, "用户的不该删");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("镜像：集合空了以后目录被收掉，vault 根保留", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-emptydir-"));
  try {
    await mirrorSpace(
      fakePool([
        node({ id: "c1", type: "collection", title: "任务" }),
        node({ id: "r1", type: "record", title: "一条", parentId: "c1" }),
      ]) as never,
      "space1",
      dir,
    );
    assert.equal(await exists(join(dir, "任务", "一条.md")), true);

    await mirrorSpace(fakePool([node({ id: "c1", type: "collection", title: "任务" })]) as never, "space1", dir);
    assert.equal(await exists(join(dir, "任务", "一条.md")), false);
    assert.equal(await exists(dir), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("镜像：嵌套子页面（doc → 子 doc → 孙 doc）按目录层级递归落盘并可随删除清理", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-nested-"));
  try {
    const all = [
      node({ id: "p1", type: "doc", title: "产品文档", doc: tree([para("父页正文")]) }),
      node({ id: "c1", type: "doc", title: "子模块", parentId: "p1", doc: tree([para("子页正文")]) }),
      node({ id: "g1", type: "doc", title: "接口细则", parentId: "c1", doc: tree([para("孙页正文")]) }),
    ];

    const res1 = await mirrorSpace(fakePool(all) as never, "space1", dir);
    assert.equal(res1.written, 3);
    assert.match(await readFile(join(dir, "产品文档.md"), "utf8"), /父页正文/);
    assert.match(await readFile(join(dir, "产品文档", "子模块.md"), "utf8"), /子页正文/);
    assert.match(await readFile(join(dir, "产品文档", "子模块", "接口细则.md"), "utf8"), /孙页正文/);

    const res2 = await mirrorSpace(fakePool([all[0]!]) as never, "space1", dir);
    assert.equal(res2.removed, 2);
    assert.equal(await exists(join(dir, "产品文档", "子模块", "接口细则.md")), false);
    assert.equal(await exists(join(dir, "产品文档.md")), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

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
    connect: async () => ({
      release() {},
      async query(sql: string) {
        if (sql.includes("select workspace_id from spaces")) return { rows: [{ workspace_id: "workspace1" }] };
        if (!sql.includes("from nodes")) return { rows: [] };
        return { rows: nodes.map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          props: n.props,
          doc: n.doc,
          parent_id: n.parentId,
          space_id: n.spaceId,
          space_name: n.spaceName,
          sort_key: n.sortKey,
        })) };
      },
    }),
  };
}
