/**
 * 信任阶梯判定测试（纯函数，不连数据库）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_EXECUTE_THRESHOLD,
  PROMOTE_MAX_REJECTIONS,
  PROMOTE_MIN_APPROVALS,
  requiresProposal,
  shouldPromote,
} from "./trust.js";

const agent = (trust_level: number) => ({ kind: "agent" as const, trust_level });
const human = { kind: "human" as const, trust_level: 0 };

test("人类不经提案，任何风险等级", () => {
  for (const r of [0, 1, 2, 3] as const) assert.equal(requiresProposal(human, r), false);
});

test("Agent 的 L0/L1 直接执行", () => {
  assert.equal(requiresProposal(agent(0), 0), false);
  assert.equal(requiresProposal(agent(0), 1), false);
});

test("Agent 的 L2：未达阈值走提案，达到阈值自动执行", () => {
  assert.equal(requiresProposal(agent(AUTO_EXECUTE_THRESHOLD - 1), 2), true);
  assert.equal(requiresProposal(agent(AUTO_EXECUTE_THRESHOLD), 2), false);
  assert.equal(requiresProposal(agent(4), 2), false);
});

test("Agent 的 L3：无论信任等级一律走提案", () => {
  for (const t of [0, 1, 2, 3, 4]) assert.equal(requiresProposal(agent(t), 3), true);
});

test("升级：批准够数且驳回少于上限", () => {
  assert.equal(shouldPromote(0, { approvals: PROMOTE_MIN_APPROVALS, rejections: 0 }), true);
  assert.equal(shouldPromote(1, { approvals: PROMOTE_MIN_APPROVALS, rejections: PROMOTE_MAX_REJECTIONS - 1 }), true);
});

test("升级：批准不够 / 驳回达上限 都不升", () => {
  assert.equal(shouldPromote(0, { approvals: PROMOTE_MIN_APPROVALS - 1, rejections: 0 }), false);
  assert.equal(shouldPromote(0, { approvals: 99, rejections: PROMOTE_MAX_REJECTIONS }), false);
});

test("升级：已达阈值的不再升（L4 只能人类设）", () => {
  assert.equal(shouldPromote(AUTO_EXECUTE_THRESHOLD, { approvals: 99, rejections: 0 }), false);
  assert.equal(shouldPromote(4, { approvals: 99, rejections: 0 }), false);
});
