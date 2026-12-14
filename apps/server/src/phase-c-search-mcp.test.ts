/**
 * Phase C 端到端集成测试：
 * 1. Hybrid Search v2（语义向量索引、content_hash 跳过、block_acl deny_read 剥离与失效清除、
 *    mode=semantic/hybrid、SQL RRF(k=60) 融合排序、REST 与 MCP search 零权限泄露）。
 * 2. MCP 协议深化（Mcp-Session-Id、capabilities、prompts/list & prompts/get + ACL/脱敏、
 *    resources/subscribe + GET /mcp SSE + 撤权停推 + DELETE /mcp、
 *    tools/call inline SSE notifications/progress、notifications/cancelled -32800 与跨主体隔离）。
 */
import { queryFixture } from "./test-fixtures.js";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import {
  OperationRegistry,
  syncPendingNodeEmbeddings,
  type EmbeddingProviderLike,
  type OpContext,
} from "@syno/operations";
import { AppError, ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import type { Config } from "./config.js";
import { buildServer } from "./http.js";

const here = dirname(fileURLToPath(import.meta.url));
const envText = readFileSync(join(here, "..", "..", "..", ".env"), "utf8");
const baseDbUrl = /^DATABASE_URL=(.*)$/m.exec(envText)![1]!.trim();
const adminDbUrl = baseDbUrl.replace(/\/[^/]+$/, "/postgres");
const TEST_DB = `syno_test_phase_c_${Date.now().toString(36)}`;
const testDbUrl = baseDbUrl.replace(/\/[^/]+$/, `/${TEST_DB}`);

const admin = new pg.Client({ connectionString: adminDbUrl });
let pool!: pg.Pool;
let registry!: OperationRegistry;
let server!: ReturnType<typeof buildServer>;
let httpBaseUrl = "";

const wsId = ulid();
const ownerId = ulid();
const agentId = ulid();
const otherAgentId = ulid();
const spaceAId = ulid();
const spaceBId = ulid();
const spaceGrantId = ulid();

let ownerToken = "";
let agentToken = "";
let otherAgentToken = "";
let ownerRow!: PrincipalRow;

let docHybridId = "";
let docLexOnlyId = "";
let docSemanticOnlyId = "";
let docSecretSpaceBId = "";
let docBlockAclId = "";
let blockSecretId = "BLK_SECRET";

const openSseAborts: AbortController[] = [];

/** 可控延时闸门：用于确定性验证 in-flight 请求取消 */
let cancelGateStarted: (() => void) | null = null;
let releaseCancelGate: (() => void) | null = null;

function armCancelGate(): Promise<void> {
  return new Promise<void>((resolve) => {
    cancelGateStarted = resolve;
  });
}

const mockEmbeddingProvider: EmbeddingProviderLike = {
  model: "mock-embed-v1",
  async embed(texts, opts) {
    const out: number[][] = [];
    for (const raw of texts) {
      if (opts?.signal?.aborted) {
        throw new AppError("cancelled", "请求已取消");
      }
      if (raw.includes("__CANCEL_GATE__")) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            reject(new AppError("cancelled", "检索已取消"));
          };
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          releaseCancelGate = () => {
            opts?.signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          cancelGateStarted?.();
        });
      }
      const t = raw.toLowerCase();
      if (t.includes("classified_secret_phrase") || t.includes("secret_vector_marker")) {
        // 故意映射到一个极端特征维，以便验证 deny_read 若未被剥离就会被该向量召回
        out.push([0, 1, 0, 0]);
        continue;
      }
      if (t.includes("keyword_branch_only")) {
        // 仅保留正交维，使其在语义分支余弦相似度为 0
        out.push([0, 0, 0, 1]);
        continue;
      }
      if (
        t.includes("latency profiler") ||
        t.includes("vector_dim_perf") ||
        t.includes("卡顿") ||
        t.includes("慢查询") ||
        t.includes("吞吐")
      ) {
        out.push([1, 0, 0, 0]);
        continue;
      }
      if (t.includes("roadmap") || t.includes("会议")) {
        out.push([0, 0, 1, 0]);
        continue;
      }
      out.push([0, 0, 0, 1]);
    }
    return out;
  },
};

function ownerCtx(): OpContext {
  return {
    principal: ownerRow,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
    embeddingProvider: mockEmbeddingProvider,
  };
}

async function callOpHttp<T>(
  token: string,
  op: string,
  body: unknown,
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${httpBaseUrl}/api/ops/${op}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function callMcpJson<T = unknown>(
  body: unknown,
  opts?: { token?: string; sessionId?: string | null; accept?: string },
): Promise<{ status: number; json: T | null; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (opts?.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts?.sessionId) headers["mcp-session-id"] = opts.sessionId;
  if (opts?.accept) headers.accept = opts.accept;

  const res = await fetch(`${httpBaseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as T) : null,
    headers: res.headers,
  };
}

function parseSseFrames(text: string): Array<{ event: string; id?: string; data: unknown }> {
  const frames: Array<{ event: string; id?: string; data: unknown }> = [];
  for (const chunk of text.split("\n\n")) {
    if (!chunk.trim()) continue;
    let ev = "message";
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of chunk.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) ev = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n");
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      /* keep raw string */
    }
    frames.push({ event: ev, id, data });
  }
  return frames;
}

function openSseStream(url: string, headers: Record<string, string>) {
  const ac = new AbortController();
  openSseAborts.push(ac);
  const queue: Array<{ event: string; id?: string; data: unknown }> = [];
  const waiters: Array<{
    resolve: (ev: { event: string; id?: string; data: unknown }) => void;
    reject: (err: unknown) => void;
  }> = [];
  let closed = false;

  const ready = (async () => {
    const res = await fetch(url, { headers, signal: ac.signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE 连接失败 (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const pump = async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sepIdx: number;
          while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
            const rawFrame = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            for (const parsedFrame of parseSseFrames(`${rawFrame}\n\n`)) {
              const waiter = waiters.shift();
              if (waiter) waiter.resolve(parsedFrame);
              else queue.push(parsedFrame);
            }
          }
        }
      } catch (err) {
        if (!closed) {
          while (waiters.length > 0) waiters.shift()!.reject(err);
        }
      } finally {
        closed = true;
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
    };
    void pump();
  })();

  return {
    ready,
    async nextEvent(timeoutMs = 4000): Promise<{ event: string; id?: string; data: unknown }> {
      await ready;
      if (queue.length > 0) return queue.shift()!;
      if (closed) throw new Error("SSE stream closed unexpectedly");
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === onResolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`等待 SSE 事件超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        const onResolve = (ev: { event: string; id?: string; data: unknown }) => {
          clearTimeout(timer);
          resolve(ev);
        };
        const onReject = (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        };
        waiters.push({ resolve: onResolve, reject: onReject });
      });
    },
    async expectNoEvent(waitMs = 220): Promise<void> {
      await ready;
      await new Promise((r) => setTimeout(r, waitMs));
      assert.equal(queue.length, 0, `预期不应收到 SSE 事件，实际收到: ${JSON.stringify(queue)}`);
    },
    close() {
      closed = true;
      ac.abort();
    },
  };
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${TEST_DB}`);
  await migrate(testDbUrl, () => {});
  pool = new pg.Pool({ connectionString: testDbUrl });
  registry = new OperationRegistry();

  await queryFixture(pool, "insert into workspaces (id, slug, name) values ($1, $2, $3)", [
    wsId,
    "phase-c-ws",
    "Phase C 测试空间",
  ]);
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, status)
     values ($1, $2, 'human', 'owner', '测试负责人', 'active')`,
    [ownerId, wsId],
  );
  await queryFixture(
    pool,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, status)
     values ($1, $2, 'agent', 'agent1', '协同检索助手', $3, 'active'),
            ($4, $2, 'agent', 'agent2', '其他观察者', $3, 'active')`,
    [agentId, wsId, ownerId, otherAgentId],
  );

  await queryFixture(
    pool,
    "insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1, $2, '工程研发', 'a0', $4), ($3, $2, '私密财务', 'a1', $4)",
    [spaceAId, wsId, spaceBId, ownerId],
  );
  await queryFixture(
    pool,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by)
     values ($1, $2, $3, 'owner', $4, $5),
            ($6, $2, $7, 'editor', $8, $5),
            ($9, $2, $10, 'viewer', $8, $5)`,
    [
      ulid(),
      wsId,
      `principal:${ownerId}`,
      `workspace:${wsId}`,
      ownerId,
      spaceGrantId,
      `principal:${agentId}`,
      `space:${spaceAId}`,
      ulid(),
      `principal:${otherAgentId}`,
    ],
  );

  const mOwner = mintToken();
  const mAgent = mintToken();
  const mOther = mintToken();
  ownerToken = mOwner.token;
  agentToken = mAgent.token;
  otherAgentToken = mOther.token;

  await queryFixture(
    pool,
    `insert into credentials (id, principal_id, kind, label, token_hash)
     values ($1, $2, 'pat', 'owner', $3),
            ($4, $5, 'pat', 'agent1', $6),
            ($7, $8, 'pat', 'agent2', $9)`,
    [ulid(), ownerId, mOwner.hash, ulid(), agentId, mAgent.hash, ulid(), otherAgentId, mOther.hash],
  );

  ownerRow = (await queryFixture<PrincipalRow>(pool, "select * from principals where id = $1", [ownerId])).rows[0]!;

  const cfg: Config = {
    port: 0,
    databaseUrl: testDbUrl,
    publicBaseUrl: "http://127.0.0.1:0",
    mcpResource: "http://127.0.0.1:0/mcp",
    collabPath: "/collab",
    collabDebounceMs: 2000,
    collabVerbose: false,
    embedding: {
      provider: "openai",
      baseUrl: "http://127.0.0.1:0",
      apiKey: "mock",
      model: "mock-embed-v1",
      timeoutMs: 5000,
      syncIntervalMs: 60_000,
    },
  };
  server = buildServer(cfg, pool, registry, { embeddingProvider: mockEmbeddingProvider });
  httpBaseUrl = await server.app.listen({ port: 0, host: "127.0.0.1" });
});

after(async () => {
  releaseCancelGate?.();
  for (const ac of openSseAborts) {
    ac.abort();
  }
  await server.app.close();
  await pool.end();
  await admin.query(
    `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`drop database if exists ${TEST_DB}`);
  await admin.end();
});

test("1. Hybrid Search v2: 增量向量索引 + RRF(k=60) 融合排序 + block_acl deny_read 清除与零泄露", async () => {
  const ctx = ownerCtx();

  docHybridId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spaceAId,
        type: "doc",
        title: "Engine latency profiler tuning",
        blocks: [
          {
            id: "BLK_H1",
            type: "paragraph",
            text: "Full latency profiler analysis with vector_dim_perf flamegraph",
            provenance: { source: "benchmark-2026", rationale: "实测剖析记录" },
          },
        ],
      },
      ctx,
    )) as { node: { id: string } }
  ).node.id;

  docLexOnlyId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spaceAId,
        type: "doc",
        title: "Checklist about latency and profiler flags",
        blocks: [{ id: "BLK_L1", type: "paragraph", text: "keyword_branch_only exact flag checklist for latency and profiler" }],
      },
      ctx,
    )) as { node: { id: string } }
  ).node.id;

  docSemanticOnlyId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spaceAId,
        type: "doc",
        title: "系统卡顿慢查询排查手记",
        blocks: [{ id: "BLK_S1", type: "paragraph", text: "数据库全表扫描引发端到端吞吐下降" }],
      },
      ctx,
    )) as { node: { id: string } }
  ).node.id;

  docSecretSpaceBId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spaceBId,
        type: "doc",
        title: "Secret latency profiler budget",
        blocks: [{ id: "BLK_B1", type: "paragraph", text: "latency profiler vector_dim_perf confidential" }],
      },
      ctx,
    )) as { node: { id: string } }
  ).node.id;

  docBlockAclId = (
    (await registry.execute(
      "node.create",
      {
        spaceId: spaceAId,
        type: "doc",
        title: "公开协作与受限附录页",
        blocks: [
          { id: "BLK_VISIBLE", type: "paragraph", text: "normal welcome paragraph for collaborators" },
          { id: blockSecretId, type: "paragraph", text: "classified_secret_phrase secret_vector_marker" },
        ],
      },
      ctx,
    )) as { node: { id: string } }
  ).node.id;

  // 先在尚未加 block_acl 时建一次索引，随后添加 deny_read，验证 blockAcl.upsert 立即失效清除旧向量
  const pass1 = await syncPendingNodeEmbeddings(pool, mockEmbeddingProvider, { workspaceId: wsId });
  assert.equal(pass1.indexed, 5, `pass1 mismatch: ${JSON.stringify(pass1)}`);
  assert.equal(pass1.failed, 0);

  const pass2 = await syncPendingNodeEmbeddings(pool, mockEmbeddingProvider, { workspaceId: wsId });
  assert.equal(pass2.indexed, 0);
  assert.equal(pass2.skipped, 0);

  const pass2ByIds = await syncPendingNodeEmbeddings(pool, mockEmbeddingProvider, {
    workspaceId: wsId,
    nodeIds: [docHybridId, docLexOnlyId, docSemanticOnlyId, docSecretSpaceBId, docBlockAclId],
  });
  assert.equal(pass2ByIds.indexed, 0);
  assert.equal(pass2ByIds.skipped, 5);

  // 验证加锁前受限块确实进入了初始向量
  const preAclEmb = await queryFixture<{ embedding: number[] }>(
    pool,
    "select embedding from node_embeddings where node_id = $1",
    [docBlockAclId],
  );
  assert.deepEqual(preAclEmb.rows[0]?.embedding, [0, 1, 0, 0]);

  await registry.execute(
    "blockAcl.upsert",
    {
      nodeId: docBlockAclId,
      blockId: blockSecretId,
      subject: "agent:*",
      effect: "deny_read",
      note: "敏感密文不进 Agent 索引",
    },
    ctx,
  );

  const staleRowCheck = await queryFixture<{ cnt: string }>(
    pool,
    "select count(*)::text as cnt from node_embeddings where node_id = $1",
    [docBlockAclId],
  );
  assert.equal(Number(staleRowCheck.rows[0]?.cnt), 0, "blockAcl.upsert(deny_read) 后必须立即清理旧向量");

  // 重新索引时必须先通过 redactBlockTree 剥离 deny_read 块
  const pass3 = await syncPendingNodeEmbeddings(pool, mockEmbeddingProvider, { workspaceId: wsId });
  assert.equal(pass3.indexed, 1);

  const postAclEmb = await queryFixture<{ embedding: number[] }>(
    pool,
    "select embedding from node_embeddings where node_id = $1",
    [docBlockAclId],
  );
  assert.deepEqual(postAclEmb.rows[0]?.embedding, [0, 0, 0, 1], "重索引后向量中不得保留 deny_read 块语义特征");

  // 1a. 纯语义模式：不带任何字面关键词也应召回 docSemanticOnly，且不误标 hybrid
  const semRes = await callOpHttp<{
    hits: Array<{ nodeId: string; matchSource?: string }>;
    engine?: string;
  }>(agentToken, "search", {
    query: "latency profiler",
    mode: "semantic",
    limit: 10,
  });
  assert.equal(semRes.status, 200);
  assert.equal(semRes.json.engine, "vector");
  const semIds = semRes.json.hits.map((h) => h.nodeId);
  assert.ok(semIds.includes(docSemanticOnlyId), "纯语义模式应召回无关键词重叠的近义文档");
  assert.ok(!semIds.includes(docLexOnlyId), "纯语义模式下正交向量文档不应被召回");
  assert.ok(!semIds.includes(docSecretSpaceBId), "无权空间的文档严禁出现在语义召回中");
  for (const hit of semRes.json.hits) {
    assert.equal(hit.matchSource, "semantic");
  }

  // 1b. 混合模式（RRF k=60）：双路命中的 docHybrid 应严格排在单路词法与单路语义之前
  const hybRes = await callOpHttp<{
    hits: Array<{ nodeId: string; matchSource?: string }>;
    engine?: string;
  }>(agentToken, "search", {
    query: "latency profiler",
    mode: "hybrid",
    limit: 10,
  });
  assert.equal(hybRes.status, 200);
  assert.equal(hybRes.json.engine, "trgm+vector-rrf");
  const hitById = new Map(hybRes.json.hits.map((h) => [h.nodeId, h]));
  assert.equal(hitById.get(docHybridId)?.matchSource, "hybrid");
  assert.equal(hitById.get(docLexOnlyId)?.matchSource, "keyword");
  assert.equal(hitById.get(docSemanticOnlyId)?.matchSource, "semantic");
  assert.equal(hybRes.json.hits[0]?.nodeId, docHybridId, "双路 RRF 融合结果应排在首位");
  assert.ok(!hitById.has(docSecretSpaceBId));

  // 1c. block_acl deny_read 词法+向量零侧信道验证（REST + MCP tools/call 双路径）
  const restLeak = await callOpHttp<{ hits: Array<{ nodeId: string }> }>(agentToken, "search", {
    query: "classified_secret_phrase",
    mode: "hybrid",
  });
  assert.equal(restLeak.status, 200);
  assert.equal(restLeak.json.hits.length, 0);

  const mcpLeak = await callMcpJson<{
    result: { structuredContent: { hits: Array<{ nodeId: string }> } };
  }>(
    {
      jsonrpc: "2.0",
      id: "mcp-leak-check",
      method: "tools/call",
      params: {
        name: "search",
        arguments: { query: "secret_vector_marker", mode: "hybrid" },
      },
    },
    { token: agentToken },
  );
  assert.equal(mcpLeak.status, 200);
  assert.equal(mcpLeak.json?.result.structuredContent.hits.length, 0);
});

test("2. MCP Prompts、资源变更 SSE 订阅、任务进度流与取消通知 (-32800)", async () => {
  // 2a. initialize 返回 Mcp-Session-Id 与 prompts/resources.subscribe 能力
  const initRes = await callMcpJson<{
    result: {
      capabilities: {
        prompts?: { listChanged: boolean };
        resources?: { subscribe?: boolean };
      };
    };
  }>(
    { jsonrpc: "2.0", id: "init-1", method: "initialize", params: { protocolVersion: "2026-07-28" } },
    { token: agentToken },
  );
  assert.equal(initRes.status, 200);
  const sessionId = initRes.headers.get("mcp-session-id");
  assert.ok(sessionId && sessionId.length > 0, "已认证 initialize 必须返回 Mcp-Session-Id");
  assert.equal(initRes.json?.result.capabilities.resources?.subscribe, true);
  assert.ok(initRes.json?.result.capabilities.prompts);

  // 2b. prompts/list 公开可读（4 套内置模板）与 prompts/get 鉴权+脱敏+ACL
  const plist = await callMcpJson<{
    result: { prompts: Array<{ name: string }> };
  }>({ jsonrpc: "2.0", id: "plist", method: "prompts/list" });
  assert.equal(plist.status, 200);
  assert.deepEqual(
    plist.json?.result.prompts.map((p) => p.name),
    ["weekly_todo_triage", "audit_stale_knowledge", "meeting_notes_distill", "doc_evidence_review"],
  );

  const pgetUnauth = await callMcpJson({
    jsonrpc: "2.0",
    id: "pget-unauth",
    method: "prompts/get",
    params: { name: "weekly_todo_triage" },
  });
  assert.equal(pgetUnauth.status, 401);
  assert.ok(pgetUnauth.headers.get("www-authenticate"));

  const pgetRedacted = await callMcpJson<{
    result: { messages: Array<{ content: { text: string } }> };
  }>(
    {
      jsonrpc: "2.0",
      id: "pget-distill",
      method: "prompts/get",
      params: { name: "meeting_notes_distill", arguments: { nodeId: docBlockAclId } },
    },
    { token: agentToken },
  );
  assert.equal(pgetRedacted.status, 200);
  const distillText = pgetRedacted.json?.result.messages[0]?.content.text ?? "";
  assert.ok(distillText.includes("normal welcome paragraph"));
  assert.ok(!distillText.includes("classified_secret_phrase"), "Prompt 渲染结果不得泄露 deny_read 块");

  const pgetForbidden = await callMcpJson<{
    error?: { code: number; data?: { code: string } };
  }>(
    {
      jsonrpc: "2.0",
      id: "pget-sec",
      method: "prompts/get",
      params: { name: "doc_evidence_review", arguments: { nodeId: docSecretSpaceBId } },
    },
    { token: agentToken },
  );
  assert.equal(pgetForbidden.status, 200);
  assert.ok(pgetForbidden.json?.error, "无权文档的 prompts/get 必须返回 JSON-RPC 错误");

  const pgetTriage = await callMcpJson<{
    result: { messages: Array<{ content: { text: string } }> };
  }>(
    {
      jsonrpc: "2.0",
      id: "pget-triage",
      method: "prompts/get",
      params: { name: "weekly_todo_triage", arguments: { spaceId: spaceAId, days: 7 } },
    },
    { token: agentToken },
  );
  assert.equal(pgetTriage.status, 200);
  assert.ok(pgetTriage.json?.result.messages[0]?.content.text.includes("协同检索助手"));

  // 2c. resources/subscribe ACL + GET /mcp SSE 门禁、实推、退订与撤权停推
  const subForbidden = await callMcpJson<{ error?: { code: number } }>(
    {
      jsonrpc: "2.0",
      id: "sub-forb",
      method: "resources/subscribe",
      params: { uri: `syno://node/${docSecretSpaceBId}/md` },
    },
    { token: agentToken, sessionId },
  );
  assert.ok(subForbidden.json?.error, "无权资源不得允许 subscribe");

  const getNoAccept = await fetch(`${httpBaseUrl}/mcp`, {
    headers: { authorization: `Bearer ${agentToken}`, "mcp-session-id": sessionId },
  });
  assert.equal(getNoAccept.status, 405);

  const getNoSid = await fetch(`${httpBaseUrl}/mcp`, {
    headers: { authorization: `Bearer ${agentToken}`, accept: "text/event-stream" },
  });
  assert.equal(getNoSid.status, 400);

  const getCrossPrincipal = await fetch(`${httpBaseUrl}/mcp`, {
    headers: {
      authorization: `Bearer ${otherAgentToken}`,
      accept: "text/event-stream",
      "mcp-session-id": sessionId,
    },
  });
  assert.equal(getCrossPrincipal.status, 403);

  const targetUri = `syno://node/${docHybridId}/md`;
  const subOk = await callMcpJson(
    {
      jsonrpc: "2.0",
      id: "sub-ok",
      method: "resources/subscribe",
      params: { uri: targetUri },
    },
    { token: agentToken, sessionId },
  );
  assert.equal(subOk.status, 200);

  const sse = openSseStream(`${httpBaseUrl}/mcp`, {
    authorization: `Bearer ${agentToken}`,
    accept: "text/event-stream",
    "mcp-session-id": sessionId,
  });
  await sse.ready;

  // 修改文档标题 -> SSE 应收到 notifications/resources/updated
  const upd1 = await callOpHttp(ownerToken, "node.updateTitle", {
    nodeId: docHybridId,
    title: "Engine latency profiler tuning v2",
  });
  assert.equal(upd1.status, 200);
  const pushEv = await sse.nextEvent();
  assert.deepEqual(pushEv.data, {
    jsonrpc: "2.0",
    method: "notifications/resources/updated",
    params: { uri: targetUri },
  });

  // unsubscribe 后再次修改 -> 不再收到推送
  await callMcpJson(
    {
      jsonrpc: "2.0",
      id: "unsub-1",
      method: "resources/unsubscribe",
      params: { uri: targetUri },
    },
    { token: agentToken, sessionId },
  );
  await callOpHttp(ownerToken, "node.updateTitle", {
    nodeId: docHybridId,
    title: "Engine latency profiler tuning v3",
  });
  await sse.expectNoEvent(180);

  // 重新订阅后撤销空间权限 -> 再次修改必须静默停推且清理订阅
  await callMcpJson(
    {
      jsonrpc: "2.0",
      id: "sub-re",
      method: "resources/subscribe",
      params: { uri: targetUri },
    },
    { token: agentToken, sessionId },
  );
  const revokeRes = await callOpHttp(ownerToken, "grant.revoke", {
    subject: `principal:${agentId}`,
    object: `space:${spaceAId}`,
  });
  assert.equal(revokeRes.status, 200);
  await callOpHttp(ownerToken, "node.updateTitle", {
    nodeId: docHybridId,
    title: "Engine latency profiler tuning v4",
  });
  await sse.expectNoEvent(180);

  // 恢复 agent1 空间授权供后续测试使用
  await callOpHttp(ownerToken, "grant.create", {
    subject: `principal:${agentId}`,
    relation: "editor",
    object: `space:${spaceAId}`,
  });

  // 2d. tools/call 向后兼容（无 progressToken 返回 JSON）与 inline SSE notifications/progress
  const compatRes = await callMcpJson<{ result: { tools: unknown[] } }>(
    { jsonrpc: "2.0", id: "compat-1", method: "tools/list" },
    { token: agentToken, accept: "application/json, text/event-stream" },
  );
  assert.equal(compatRes.status, 200);
  assert.ok(compatRes.headers.get("content-type")?.includes("application/json"));

  const inlineRes = await fetch(`${httpBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${agentToken}`,
      accept: "application/json, text/event-stream",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "prog-req-1",
      method: "tools/call",
      params: {
        name: "search",
        arguments: { query: "latency profiler", mode: "hybrid" },
        _meta: { progressToken: "ptok-1" },
      },
    }),
  });
  assert.equal(inlineRes.status, 200);
  assert.ok(inlineRes.headers.get("content-type")?.includes("text/event-stream"));
  const inlineFrames = parseSseFrames(await inlineRes.text());
  const progressFrames = inlineFrames.filter(
    (f) => (f.data as { method?: string })?.method === "notifications/progress",
  );
  const finalFrame = inlineFrames.find((f) => (f.data as { id?: string })?.id === "prog-req-1");
  assert.ok(progressFrames.length >= 2, "inline SSE 应至少流式返回 2 帧进度通知");
  assert.equal(
    (progressFrames[0]!.data as { params: { progressToken: string } }).params.progressToken,
    "ptok-1",
  );
  assert.ok(finalFrame && (finalFrame.data as { result?: unknown }).result);

  // 2e. notifications/cancelled 跨主体忽略 + 同主体中止并返回 JSON-RPC -32800
  const enteredGate = armCancelGate();
  const inflightPromise = callMcpJson<{
    id: string;
    error?: { code: number; data?: { code: string } };
  }>(
    {
      jsonrpc: "2.0",
      id: "req-cancel-1",
      method: "tools/call",
      params: {
        name: "search",
        arguments: { query: "__CANCEL_GATE__", mode: "hybrid" },
      },
    },
    { token: agentToken, sessionId },
  );

  await enteredGate;

  // 其他主体发送同一 requestId 的取消通知不得生效
  let settledByOther = false;
  void inflightPromise.then(() => {
    settledByOther = true;
  });
  const otherCancel = await callMcpJson(
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "req-cancel-1", reason: "cross-principal" },
    },
    { token: otherAgentToken },
  );
  assert.equal(otherCancel.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(settledByOther, false, "其他主体不得取消他人进行中的请求");

  // 原主体发送取消通知 -> 返回 202，in-flight 请求立即返回 -32800 (cancelled)
  const selfCancel = await callMcpJson(
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "req-cancel-1", reason: "user aborted" },
    },
    { token: agentToken, sessionId },
  );
  assert.equal(selfCancel.status, 202);

  const cancelledOutcome = await inflightPromise;
  assert.equal(cancelledOutcome.status, 200);
  assert.equal(cancelledOutcome.json?.error?.code, -32800);
  assert.equal(cancelledOutcome.json?.error?.data?.code, "cancelled");

  // DELETE /mcp 关闭会话并返回 204
  const delRes = await fetch(`${httpBaseUrl}/mcp`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${agentToken}`, "mcp-session-id": sessionId },
  });
  assert.equal(delRes.status, 204);
  sse.close();
});
