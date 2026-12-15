import assert from "node:assert/strict";
import test from "node:test";
import {
  CAPTURE_NOTEBOOK_TITLE,
  DISPATCH_TASK_LABEL,
  SPACE_LABEL,
  UNTITLED_PAGE_LABEL,
  WORKSPACE_LABEL,
  formatAgentTrustLevel,
  formatPresenceStatus,
  formatPrincipalAccountStatus,
  formatReviewState,
  formatRiskEscalation,
  formatRiskLevel,
  formatWorkspaceActorCounts,
} from "./domain-labels.ts";

test("uses the four T-coded Agent trust levels and their authorization summaries", () => {
  assert.deepEqual([0, 1, 2, 3].map(formatAgentTrustLevel), [
    { code: "T0", name: "观察者", label: "T0 观察者", summary: "只读检索与观察，写操作需人工审批" },
    { code: "T1", name: "建议者", label: "T1 建议者", summary: "在授权范围内写草稿或评论，中/高风险需审批" },
    { code: "T2", name: "协作者", label: "T2 协作者", summary: "日常协作提交修改提案，由人工审阅合并" },
    { code: "T3", name: "自主代理", label: "T3 自主代理", summary: "授权范围内中风险可逆操作免审，高风险始终需审批" },
  ]);
});

test("uses the four R-coded risk levels and readable escalation labels", () => {
  assert.deepEqual([0, 1, 2, 3].map(formatRiskLevel), [
    { code: "R0", label: "低风险", tone: "neutral" },
    { code: "R1", label: "常规", tone: "info" },
    { code: "R2", label: "中风险", tone: "warning" },
    { code: "R3", label: "高风险", tone: "danger" },
  ]);
  assert.equal(formatRiskEscalation(1, 3), "常规 → 高风险");
  assert.equal(formatRiskEscalation(0, 0), "低风险 → 低风险");
  assert.equal(formatRiskEscalation(4, 2), "未知风险 → 中风险");
  assert.equal(formatRiskEscalation(2, undefined), "中风险 → 未知风险");
});

test("recognizes neither missing nor out-of-range trust and risk levels", () => {
  for (const value of [-1, 4, 1.5, NaN, Infinity, null, undefined]) {
    assert.equal(formatAgentTrustLevel(value), null);
    assert.equal(formatRiskLevel(value), null);
  }
});

test("formats account status independently of connection and editing status", () => {
  assert.deepEqual(["active", "suspended", "revoked"].map(formatPrincipalAccountStatus), ["已启用", "已暂停", "已吊销"]);
  for (const status of ["online", "", null, undefined]) {
    assert.equal(formatPrincipalAccountStatus(status), "未知状态");
  }
  assert.equal(formatPresenceStatus(true), "在线");
  assert.equal(formatPresenceStatus(true, false), "在线");
  assert.equal(formatPresenceStatus(true, true), "写入中");
  assert.equal(formatPresenceStatus(false), "离线");
  assert.equal(formatPresenceStatus(false, true), "离线");
});

test("maps page review states to badge labels and tones", () => {
  assert.deepEqual(formatReviewState("verified"), { label: "已验证", tone: "success" });
  assert.deepEqual(formatReviewState("stale"), { label: "已过期", tone: "warning" });
  for (const state of ["draft", "reviewed", "", "other", null, undefined]) {
    assert.deepEqual(formatReviewState(state), { label: "未验证", tone: "neutral" });
  }
});

test("uses the canonical names and formats separate member and Agent counts", () => {
  assert.deepEqual(
    [WORKSPACE_LABEL, SPACE_LABEL, CAPTURE_NOTEBOOK_TITLE, DISPATCH_TASK_LABEL, UNTITLED_PAGE_LABEL],
    ["工作区", "空间", "速记本", "派发任务", "无标题"],
  );
  assert.equal(formatWorkspaceActorCounts(2, 13), "2 位成员 · 13 个 Agent");
  assert.equal(formatWorkspaceActorCounts(0, 1), "0 位成员 · 1 个 Agent");
  assert.equal(formatWorkspaceActorCounts(1, 0), "1 位成员 · 0 个 Agent");
  assert.equal(formatWorkspaceActorCounts(-1, 2.9), "0 位成员 · 2 个 Agent");
  assert.equal(formatWorkspaceActorCounts(NaN, Infinity), "0 位成员 · 0 个 Agent");
});
