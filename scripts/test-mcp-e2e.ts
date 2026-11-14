#!/usr/bin/env tsx
/**
 * MCP 端到端测试：验证 Agent 协作流程
 *
 * 流程：
 * 1. 用 Agent token 认证
 * 2. 搜索文档
 * 3. 读取块树
 * 4. 修改内容（node_setBlocks）
 * 5. 验证审计记录
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const BASE_URL = process.env.PUBLIC_BASE_URL || "http://localhost:8787";

interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

async function mcpCall(method: string, params: unknown, token: string): Promise<unknown> {
  const req: RpcRequest = { jsonrpc: "2.0", id: Date.now(), method, params };
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(req),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }

  const data = (await res.json()) as RpcResponse;
  if (data.error) {
    throw new Error(`RPC Error ${data.error.code}: ${data.error.message}`);
  }

  return data.result;
}

async function main() {
  // 1. 读取 Agent token
  const tokensPath = join(process.cwd(), ".tokens");
  const lines = readFileSync(tokensPath, "utf-8").split("\n");
  const agentToken = lines
    .find((l) => l.startsWith("AGENT_PAT="))
    ?.split("=")[1]
    ?.trim();

  if (!agentToken) {
    throw new Error("未找到 AGENT_PAT，请先运行 pnpm bootstrap");
  }

  console.log("✓ Agent token 已加载");

  // 2. 确认身份
  const whoami = await mcpCall("tools/call", {
    name: "principal_whoami",
    arguments: {},
  }, agentToken) as { content: Array<{ type: string; text: string }> };

  const identity = JSON.parse(whoami.content[0]!.text);
  console.log(`✓ 当前身份: ${identity.principal.displayName} (${identity.principal.kind})`);

  if (identity.principal.kind !== "agent") {
    throw new Error("测试需要 Agent 身份，但当前是 " + identity.principal.kind);
  }

  // 3. 搜索文档
  console.log("\n=== 步骤 1: 搜索文档 ===");
  const searchResult = await mcpCall("tools/call", {
    name: "search",
    arguments: { query: "测试", limit: 3 },
  }, agentToken) as { content: Array<{ type: string; text: string }> };

  const hits = JSON.parse(searchResult.content[0]!.text).hits;
  console.log(`找到 ${hits.length} 条结果`);

  if (hits.length === 0) {
    console.log("⚠️  没有文档，跳过后续测试");
    return;
  }

  const targetNodeId = hits[0].nodeId;
  console.log(`选中文档: ${hits[0].title} (${targetNodeId})`);

  // 4. 读取块树
  console.log("\n=== 步骤 2: 读取块树 ===");
  const getResult = await mcpCall("tools/call", {
    name: "node_get",
    arguments: { nodeId: targetNodeId, includeDoc: true },
  }, agentToken) as { content: Array<{ type: string; text: string }> };

  const resultText = getResult.content[0]!.text;
  const parsed = JSON.parse(resultText);
  const doc = parsed.doc;

  if (!doc || !doc.blocks) {
    throw new Error("块树缺失: " + resultText.slice(0, 300));
  }

  console.log(`原块数: ${Object.keys(doc.blocks).length}`);
  console.log(`原根块: ${doc.root.length}`);

  // 5. 修改内容（追加一个段落）
  console.log("\n=== 步骤 3: 修改内容 ===");
  const existingBlocks = doc.root.map((id: string) => doc.blocks[id]);
  const newBlocks = [
    ...existingBlocks,
    { type: "paragraph", text: `Agent 测试写入 ${new Date().toISOString()}` },
  ];

  const setResult = await mcpCall("tools/call", {
    name: "node_setBlocks",
    arguments: {
      nodeId: targetNodeId,
      blocks: newBlocks,
      rationale: "端到端测试：验证 Agent 可以修改文档",
    },
  }, agentToken) as { content: Array<{ type: string; text: string }> };

  const setData = JSON.parse(setResult.content[0]!.text);

  // 检查是否返回提案（L2 风险 + trust_level < 2）
  if (setData.proposal) {
    console.log(`✓ 操作被拦截，生成提案`);
    console.log(`  提案 ID: ${setData.proposal.id}`);
    console.log(`  状态: ${setData.proposal.status}`);
    console.log(`  消息: ${setData.proposal.message}`);

    // 验证提案存在
    console.log("\n=== 步骤 4: 验证提案 ===");
    const proposalsResult = await mcpCall("tools/call", {
      name: "proposal_list",
      arguments: { status: "open", limit: 5 },
    }, agentToken) as { content: Array<{ type: string; text: string }> };

    const proposals = JSON.parse(proposalsResult.content[0]!.text).proposals;
    const ourProposal = proposals.find((p: any) => p.id === setData.proposal.id);

    if (ourProposal) {
      console.log(`✓ 找到提案记录`);
      console.log(`  标题: ${ourProposal.title}`);
      console.log(`  风险等级: ${ourProposal.riskClass}`);
      console.log(`  状态: ${ourProposal.status}`);
    } else {
      throw new Error("提案列表中未找到刚创建的提案");
    }
  } else {
    // 直接执行（不应该发生）
    console.log(`✓ 修改成功，新块数: ${setData.blockCount}`);
    console.log(`  变更 ID: ${setData.changeId}`);
    throw new Error("期望生成提案，但操作直接执行了");
  }

  console.log("\n🎉 端到端测试通过");
}

main().catch((e) => {
  console.error("\n❌ 测试失败:", e.message);
  process.exit(1);
});
