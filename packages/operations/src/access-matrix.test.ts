import test from "node:test";
import assert from "node:assert/strict";
import {
  computeInheritanceAccess,
  computeManageableRelations,
  evaluateActionMatrix,
  type GrantTuple,
} from "./access-matrix.js";
import { expandSatisfiedRelations, relationImplies, type ChainNodeMeta } from "./policy.js";

test("关系蕴含格：commenter 与 approver 互不蕴含，editor 及以上同时覆盖两者", () => {
  assert.equal(relationImplies("commenter", "viewer"), true);
  assert.equal(relationImplies("commenter", "commenter"), true);
  assert.equal(relationImplies("commenter", "approver"), false);

  assert.equal(relationImplies("approver", "viewer"), true);
  assert.equal(relationImplies("approver", "approver"), true);
  assert.equal(relationImplies("approver", "commenter"), false);

  assert.deepEqual(expandSatisfiedRelations(["editor"]), [
    "viewer",
    "commenter",
    "approver",
    "editor",
  ]);
  assert.deepEqual(expandSatisfiedRelations(["owner"]), [
    "viewer",
    "commenter",
    "approver",
    "editor",
    "publisher",
    "owner",
  ]);
});

test("多级继承链计算：父目录显式授权覆盖空间级只读，并定位正确继承来源", () => {
  const chainNearestFirst: ChainNodeMeta[] = [
    {
      object: "node:DOC_LEAF",
      type: "node",
      id: "DOC_LEAF",
      nodeType: "doc",
      title: "生产发布门禁准则",
      reviewState: "verified",
    },
    {
      object: "node:FOLDER_SPEC",
      type: "node",
      id: "FOLDER_SPEC",
      nodeType: "doc",
      title: "研发规范目录",
      reviewState: "draft",
    },
    {
      object: "space:SPACE_MAIN",
      type: "space",
      id: "SPACE_MAIN",
      nodeType: null,
      title: "笔记",
      reviewState: null,
    },
    {
      object: "workspace:WS_ROOT",
      type: "workspace",
      id: "WS_ROOT",
      nodeType: null,
      title: "同知工作空间",
      reviewState: null,
    },
  ];

  const grants = new Map<string, GrantTuple[]>([
    [
      "space:SPACE_MAIN",
      [
        {
          id: "g1",
          subject: "principal:AGENT_1",
          relation: "viewer",
          object: "space:SPACE_MAIN",
          expiresAt: null,
          grantedBy: "OWNER",
          grantedByName: "负责人",
          createdAt: "2026-11-19T00:00:00.000Z",
        },
      ],
    ],
    [
      "node:FOLDER_SPEC",
      [
        {
          id: "g2",
          subject: "principal:AGENT_1",
          relation: "editor",
          object: "node:FOLDER_SPEC",
          expiresAt: "2026-11-26T00:00:00.000Z",
          grantedBy: "OWNER",
          grantedByName: "负责人",
          createdAt: "2026-11-19T00:00:00.000Z",
        },
      ],
    ],
  ]);

  const { summary, stepsRootFirst } = computeInheritanceAccess(
    chainNearestFirst,
    grants,
    "active",
  );

  assert.equal(summary.primaryRelation, "editor");
  assert.equal(summary.source, "inherited");
  assert.deepEqual(summary.inheritedFrom, {
    object: "node:FOLDER_SPEC",
    type: "node",
    title: "研发规范目录",
    relation: "editor",
  });
  assert.equal(stepsRootFirst.length, 4);
  assert.equal(stepsRootFirst[0]!.object, "workspace:WS_ROOT");
  assert.equal(stepsRootFirst[1]!.contributesEffective, false); // space viewer 被 folder editor 覆盖
  assert.equal(stepsRootFirst[2]!.contributesEffective, true); // folder editor 为主生效源
  assert.equal(stepsRootFirst[3]!.isTarget, true);
});

test("动作能力矩阵：区分 L0 Agent、L3 Agent（草稿 vs 已验证）与人类治理硬约束", () => {
  const editorCell = {
    directRelations: [] as const,
    directPrimary: null,
    directExpiresAt: null,
    effectiveRelations: expandSatisfiedRelations(["editor"]),
    primaryRelation: "editor" as const,
    source: "inherited" as const,
    inheritedFrom: {
      object: "node:FOLDER_SPEC",
      type: "node" as const,
      title: "研发规范目录",
      relation: "editor" as const,
    },
    statusBlocked: false,
  };

  // L0 Agent 在普通草稿文档上：L1 直接执行，L2/L3 提案待审，审批与治理禁止
  const l0Draft = evaluateActionMatrix({
    principal: { kind: "agent", status: "active", trustLevel: 0 },
    resource: { type: "node", nodeType: "doc", reviewState: "draft", title: "草稿" },
    cell: { ...editorCell, directRelations: [] },
  });
  const byKey0 = new Map(l0Draft.map((a) => [a.key, a.decision]));
  assert.equal(byKey0.get("read"), "allow");
  assert.equal(byKey0.get("comment"), "allow");
  assert.equal(byKey0.get("write_low"), "allow");
  assert.equal(byKey0.get("write_mid"), "propose");
  assert.equal(byKey0.get("delete_high"), "propose");
  assert.equal(byKey0.get("approve"), "deny");
  assert.equal(byKey0.get("govern"), "deny");

  // L3 Agent 在普通草稿文档上：L2 直接执行，L3 删除仍提案待审
  const l3Draft = evaluateActionMatrix({
    principal: { kind: "agent", status: "active", trustLevel: 3 },
    resource: { type: "node", nodeType: "doc", reviewState: "draft", title: "草稿" },
    cell: { ...editorCell, directRelations: [] },
  });
  assert.equal(l3Draft.find((a) => a.key === "write_mid")!.decision, "allow");
  assert.equal(l3Draft.find((a) => a.key === "delete_high")!.decision, "propose");

  // L3 Agent 在「已验证」文档上：L1/L2 均被敏感度抬升至 L3 转为提案待审
  const l3Verified = evaluateActionMatrix({
    principal: { kind: "agent", status: "active", trustLevel: 3 },
    resource: { type: "node", nodeType: "doc", reviewState: "verified", title: "门禁准则" },
    cell: { ...editorCell, directRelations: [] },
  });
  assert.equal(l3Verified.find((a) => a.key === "write_low")!.decision, "propose");
  assert.equal(l3Verified.find((a) => a.key === "write_mid")!.decision, "propose");

  // 已暂停的 Agent：全部动作一律 deny
  const suspended = evaluateActionMatrix({
    principal: { kind: "agent", status: "suspended", trustLevel: 4 },
    resource: { type: "node", nodeType: "doc", reviewState: "draft", title: "草稿" },
    cell: { ...editorCell, directRelations: [], statusBlocked: true },
  });
  assert.ok(suspended.every((a) => a.decision === "deny"));
});

test("可管理性约束：禁止自改权限，且对 Agent 自动屏蔽 owner 与 approver", () => {
  const selfManage = computeManageableRelations(
    "human",
    "active",
    expandSatisfiedRelations(["owner"]),
    "HUMAN_1",
    { id: "HUMAN_1", kind: "human" },
  );
  assert.equal(selfManage.canManage, false);

  const agentManage = computeManageableRelations(
    "human",
    "active",
    expandSatisfiedRelations(["owner"]),
    "HUMAN_1",
    { id: "AGENT_1", kind: "agent" },
  );
  assert.equal(agentManage.canManage, true);
  assert.deepEqual(agentManage.allowedRelations, ["viewer", "commenter", "editor", "publisher"]);
});
