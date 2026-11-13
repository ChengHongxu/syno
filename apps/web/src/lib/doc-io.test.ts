/**
 * vault 导入的筛选逻辑测试。
 *
 * 目录选择的 FileList 在 Node 里构造不出来，但「哪些文件该进、哪些该跳过」
 * 才是会出错的地方（把 .obsidian 当笔记、把 .canvas 当 Markdown）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { screenVaultFiles } from "./doc-io.ts";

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
