/**
 * vault 导入的筛选逻辑测试。
 *
 * 目录选择的 FileList 在 Node 里构造不出来，但「哪些文件该进、哪些该跳过」
 * 才是会出错的地方（把 .obsidian 当笔记、把 .canvas 当 Markdown）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { screenVaultFiles, prepareImport, planVaultFolders, vaultRoot } from "./doc-io.ts";

test("vault：只收 Markdown", () => {
  const { accepted, skipped } = screenVaultFiles(["a.md", "b.canvas", "c.pdf", "d.png"]);
  assert.deepEqual(accepted, ["a.md"]);
  assert.equal(skipped.length, 3);
  assert.ok(skipped.every((s) => s.reason === "不是 Markdown"));
});

test("vault：跳过 Obsidian 元数据目录，但保留同名普通目录", () => {
  const { accepted, skipped } = screenVaultFiles([
    ".obsidian/app.json",
    ".obsidian/plugins/x.md",
    ".trash/旧笔记.md",
    "笔记/.obsidian.md", // 这是文件不是目录，不该被误杀
    "项目/规划.md",
  ]);
  assert.deepEqual(accepted, ["笔记/.obsidian.md", "项目/规划.md"]);
  assert.equal(skipped.filter((s) => s.reason === "Obsidian 元数据目录").length, 3);
  // .obsidian/app.json 既是元数据又非 md，理由应给出更具体的那个
  assert.equal(skipped.find((s) => s.path === ".obsidian/app.json")?.reason, "Obsidian 元数据目录");
});

test("vault：保留嵌套路径与大小写扩展名", () => {
  const { accepted } = screenVaultFiles(["a/b/c.MD", "a/b/c.markdown", "深度/很/深/的/笔记.md"]);
  assert.equal(accepted.length, 3);
});

test("vault：空列表不报错", () => {
  const { accepted, skipped } = screenVaultFiles([]);
  assert.deepEqual(accepted, []);
  assert.deepEqual(skipped, []);
});

test("导入：剥掉 frontmatter，title 当标题，其余键保留", async () => {
  const { blocks, title, frontmatter } = await prepareImport(
    "---\ntitle: 真正的标题\nauthor: 某人\n---\n正文第一段\n",
    "随便.md",
  );
  assert.equal(title, "真正的标题");
  assert.deepEqual(frontmatter, { title: "真正的标题", author: "某人" });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.content?.[0]?.text, "正文第一段");
});

test("导入：与文件名相同的一级标题不留在正文里", async () => {
  const { blocks, title } = await prepareImport("# 周报\n\n本周完成了三件事。\n", "周报.md");
  assert.equal(title, "周报");
  assert.equal(blocks.length, 1);
  assert.notEqual(blocks[0]?.type, "heading");
});

test("导入：与标题不同的一级标题留在正文里", async () => {
  const { blocks, title } = await prepareImport("# 0. 背景\n\n项目始于去年。\n", "系统设计.md");
  assert.equal(title, "系统设计");
  assert.equal(blocks[0]?.type, "heading");
});

test("导入：frontmatter 标题与正文一级标题相同时，正文里的那份去掉", async () => {
  const { blocks, title } = await prepareImport("---\ntitle: 周报\n---\n# 周报\n\n内容\n", "笔记.md");
  assert.equal(title, "周报");
  assert.equal(blocks.length, 1);
  assert.notEqual(blocks[0]?.type, "heading");
});

test("导入：空文件也能导入，标题取文件名", async () => {
  const { blocks, title } = await prepareImport("", "空白.md");
  assert.equal(title, "空白");
  assert.deepEqual(blocks, []);
});

test("导入：正文中间的分隔线不当 frontmatter", async () => {
  const { blocks, frontmatter } = await prepareImport("第一段\n\n---\n\n第二段\n", "a.md");
  assert.deepEqual(frontmatter, {});
  assert.equal(blocks.length, 3);
});

test("目录规划：父目录排在子目录前，vault 根不建节点", () => {
  const paths = ["MyVault/a/b/x.md", "MyVault/a/y.md", "MyVault/c/z.md"];
  assert.equal(vaultRoot(paths), "MyVault");
  assert.deepEqual(planVaultFolders(paths, "MyVault"), ["a", "c", "a/b"]);
});

test("目录规划：单文件没有目录", () => {
  assert.equal(vaultRoot(["笔记.md"]), "");
  assert.deepEqual(planVaultFolders(["笔记.md"], ""), []);
});
