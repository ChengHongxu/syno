import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  filterNodesBySpace,
  pickDeleteFallbackNode,
  resolveBreadcrumbSpaceName,
  groupNodesBySpace,
} from "./space-scope.ts";

describe("space-scope", () => {
  const spaces = [
    { id: "sp-notes", name: "笔记" },
    { id: "sp-vault", name: "MyVault" },
  ];

  const nodes = [
    { id: "n1", type: "doc", spaceId: "sp-notes", parentId: null, props: { favorite: true } },
    { id: "n2", type: "doc", spaceId: "sp-notes", parentId: "n1", props: {} },
    { id: "n3", type: "doc", spaceId: "sp-vault", parentId: null, props: { favorite: true } },
    { id: "n4", type: "record", spaceId: "sp-vault", parentId: "n3", props: {} },
  ];

  it("filterNodesBySpace 按指定空间过滤", () => {
    const vaultNodes = filterNodesBySpace(nodes, "sp-vault");
    assert.deepEqual(vaultNodes.map((n) => n.id), ["n3", "n4"]);

    const notesNodes = filterNodesBySpace(nodes, "sp-notes");
    assert.deepEqual(notesNodes.map((n) => n.id), ["n1", "n2"]);

    const emptyVault = filterNodesBySpace(
      nodes.filter((n) => n.spaceId === "sp-notes"),
      "sp-vault",
    );
    assert.deepEqual(emptyVault, []);

    // activeSpaceId 尚未加载时保留全量
    assert.equal(filterNodesBySpace(nodes, null).length, nodes.length);
  });

  it("resolveBreadcrumbSpaceName 优先按活动文档真实 spaceId 展示空间名", () => {
    // 即使 activeSpaceId 暂未同步为 sp-notes，也不会把笔记文档误标为 MyVault
    assert.equal(resolveBreadcrumbSpaceName("sp-notes", "sp-vault", spaces), "笔记");
    assert.equal(resolveBreadcrumbSpaceName("sp-vault", "sp-notes", spaces), "MyVault");
    // 首页（无活动文档）时显示当前活跃空间名
    assert.equal(resolveBreadcrumbSpaceName(undefined, "sp-vault", spaces), "MyVault");
    // 兜底默认文案
    assert.equal(resolveBreadcrumbSpaceName(undefined, null, []), "空间");
  });

  it("groups the workspace tree and assigns each legacy page to only the default space", () => {
    const legacy = { id: "legacy", type: "doc", spaceId: undefined, props: { favorite: true } };
    const groups = groupNodesBySpace([...nodes, legacy], "sp-notes");
    assert.deepEqual(groups.get("sp-notes")?.map(({ id }) => id), ["n1", "n2", "legacy"]);
    assert.deepEqual(groups.get("sp-vault")?.map(({ id }) => id), ["n3", "n4"]);
    assert.equal(groupNodesBySpace([legacy], null).size, 0);
  });

  it("pickDeleteFallbackNode 仅在同空间内寻找邻近兜底文档，删除空间末篇时回首页", () => {
    // 删除 MyVault 唯一非 record 文档 n3，不会误跳到笔记空间的 n1
    const fallbackVault = pickDeleteFallbackNode(nodes, new Set(["n3"]), {
      spaceId: "sp-vault",
      parentId: null,
    });
    assert.equal(fallbackVault, null);

    // 删除笔记空间 n2，应回到同空间的 n1
    const fallbackNotes = pickDeleteFallbackNode(nodes, new Set(["n2"]), {
      spaceId: "sp-notes",
      parentId: "n1",
    });
    assert.equal(fallbackNotes?.id, "n1");
  });
});
