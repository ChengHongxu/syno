/**
 * 事件订阅过滤 DSL 与 SSRF IP 判定单元测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  describeWebhookFilter,
  matchesWebhookFilter,
  parseWebhookFilterDsl,
} from "./webhook-filter.js";
import {
  isPrivateOrReservedIp,
  signWebhookPayload,
  validateWebhookTargetUrl,
} from "./webhook-dispatch.js";

test("过滤 DSL：空表达式匹配所有 applied 事件，默认忽略 pending_approval", () => {
  const ast = parseWebhookFilterDsl("");
  assert.equal(describeWebhookFilter(ast), "工作空间全部已生效变更");
  assert.equal(
    matchesWebhookFilter(ast, {
      op: "node.create",
      changeStatus: "applied",
      riskClass: 1,
      actorId: "p1",
      actorKind: "human",
      spaceId: "s1",
      nodeId: "n1",
      nodeType: "doc",
    }),
    true,
  );
  assert.equal(
    matchesWebhookFilter(ast, {
      op: "node.delete",
      changeStatus: "pending_approval",
      riskClass: 3,
      actorId: "a1",
      actorKind: "agent",
      spaceId: "s1",
      nodeId: "n1",
      nodeType: "doc",
    }),
    false,
  );
});

test("过滤 DSL：组合空间、类型、通配操作、排除项、风险阈值与主体类别", () => {
  const ast = parseWebhookFilterDsl(
    "space:sp_1,sp_2 type:doc,record op:node.*,record.*,!node.delete risk>=2 actor:agent",
  );
  assert.equal(
    matchesWebhookFilter(ast, {
      op: "node.patchBlocks",
      changeStatus: "applied",
      riskClass: 2,
      actorId: "ag_1",
      actorKind: "agent",
      spaceId: "sp_1",
      nodeId: "nd_1",
      nodeType: "doc",
    }),
    true,
  );
  // 被 !node.delete 排除
  assert.equal(
    matchesWebhookFilter(ast, {
      op: "node.delete",
      changeStatus: "applied",
      riskClass: 3,
      actorId: "ag_1",
      actorKind: "agent",
      spaceId: "sp_1",
      nodeId: "nd_1",
      nodeType: "doc",
    }),
    false,
  );
  // 人类改动不命中 actor:agent
  assert.equal(
    matchesWebhookFilter(ast, {
      op: "node.patchBlocks",
      changeStatus: "applied",
      riskClass: 2,
      actorId: "hu_1",
      actorKind: "human",
      spaceId: "sp_1",
      nodeId: "nd_1",
      nodeType: "doc",
    }),
    false,
  );
  // 风险等级不足
  assert.equal(
    matchesWebhookFilter(ast, {
      op: "record.create",
      changeStatus: "applied",
      riskClass: 1,
      actorId: "ag_1",
      actorKind: "agent",
      spaceId: "sp_2",
      nodeId: "rc_1",
      nodeType: "record",
    }),
    false,
  );
});

test("过滤 DSL：非法语法抛出明确中文错误", () => {
  assert.throws(() => parseWebhookFilterDsl("unknown:foo"), /未知过滤键/);
  assert.throws(() => parseWebhookFilterDsl("type:invalidType"), /未知节点类型/);
  assert.throws(() => parseWebhookFilterDsl("risk>=9"), /0\.\.3/);
  assert.throws(() => parseWebhookFilterDsl("risk>=3 risk<=1"), /大于最高风险/);
});

test("SSRF 防护：私网、回环、云元数据 IP 判定与默认拦截", async () => {
  assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("10.0.1.5"), true);
  assert.equal(isPrivateOrReservedIp("172.16.5.1"), true);
  assert.equal(isPrivateOrReservedIp("192.168.1.1"), true);
  assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("::1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);

  await assert.rejects(
    () => validateWebhookTargetUrl("http://127.0.0.1:9999/hook", false),
    /SSRF/,
  );
  await assert.rejects(
    () => validateWebhookTargetUrl("http://169.254.169.254/latest/meta-data", false),
    /SSRF/,
  );
  await assert.rejects(
    () => validateWebhookTargetUrl("ftp://example.com/hook", true),
    /http/,
  );
  const allowed = await validateWebhookTargetUrl("http://127.0.0.1:9999/hook", true);
  assert.equal(allowed.hostname, "127.0.0.1");
});

test("HMAC-SHA256 签名格式稳定", () => {
  const sig = signWebhookPayload("whsec_test_secret", 1700000000, '{"hello":"syno"}');
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
});
