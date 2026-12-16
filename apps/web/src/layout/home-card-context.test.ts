import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveHomeCardContext } from "./home-card-context.ts";
import type { NavNode } from "./shell/types.ts";

test("resolves the parent title even when the parent has no card", () => {
  const nodes: NavNode[] = [
    { id: "parent", title: " 项目计划 " },
    { id: "child", title: "里程碑", parentId: "parent" },
    { id: "orphan", title: "旧页面", parentId: "unavailable" },
  ];
  const context = resolveHomeCardContext(nodes.slice(1), nodes);
  assert.deepEqual(context.get("child"), { parentTitle: "项目计划", duplicateTitle: false });
  assert.deepEqual(context.get("orphan"), { parentTitle: undefined, duplicateTitle: false });
});

test("matches only visible cards by their display titles across spaces and page types", () => {
  const nodes: NavNode[] = [
    { id: "doc", spaceId: "notes", title: "周报 " },
    { id: "db", spaceId: "projects", type: "collection", title: "周报" },
    { id: "legacy", spaceId: "notes", title: "收集箱", props: { synoCaptureInbox: true } },
    { id: "capture", spaceId: "projects", title: "速记本" },
  ];
  const visible = resolveHomeCardContext(nodes.slice(0, 3), nodes);
  assert.equal(visible.get("doc")?.duplicateTitle, true);
  assert.equal(visible.get("db")?.duplicateTitle, true);
  assert.equal(visible.get("legacy")?.duplicateTitle, false);

  const all = resolveHomeCardContext(nodes, nodes);
  assert.equal(all.get("legacy")?.duplicateTitle, true);
  assert.equal(all.get("capture")?.duplicateTitle, true);
});
