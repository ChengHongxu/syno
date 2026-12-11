import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createPool, migrate, withReadClient, withSystemClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { assertAccess, nodeEditorAclExistsSql, normalizeTree, OperationRegistry, syncEffectiveAccessForPrincipal, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";
import { mintToken, resolveBearer, type AuthResult } from "./auth.js";
import { loadConfig } from "./config.js";
import { handleMcp } from "./mcp.js";
import { registerOAuthRoutes } from "./oauth.js";
import { registerPortabilityRoutes } from "./portability.js";
import { readZip } from "./zip.js";

const ownerUrl = process.env.SYNO_RLS_TEST_OWNER_URL;
const appUrl = process.env.SYNO_RLS_TEST_APP_URL;
const skip = !ownerUrl || !appUrl ? "Set SYNO_RLS_TEST_OWNER_URL and SYNO_RLS_TEST_APP_URL for a disposable PostgreSQL database" : false;
const ws = ulid();
const otherWs = ulid();
const owner = ulid();
const invoker = ulid();
const agent = ulid();
const shared = ulid();
const privateSpace = ulid();
const first = ulid();
const second = ulid();
const secretNode = ulid();
const taskId = ulid();
const blockId = ulid();
const invokerBlockId = ulid();
const ownerToken = mintToken();
const credentials = new Map([[owner, ulid()], [invoker, ulid()], [agent, ulid()]]);
const registry = new OperationRegistry();
const server = Fastify();
let admin: ReturnType<typeof createPool>;
let pool: ReturnType<typeof createPool>;
let principals: Map<string, PrincipalRow>;

before(async () => {
  if (!ownerUrl || !appUrl) return;
  await migrate(ownerUrl, () => {});
  admin = createPool(ownerUrl);
  pool = createPool(appUrl);

  await withSystemClient(admin, async (c) => {
    await c.query("insert into workspaces (id, slug, name) values ($1,$1,'Security tests'), ($2,$2,'Other tenant')", [ws, otherWs]);
    const p = await c.query<PrincipalRow>(
      `insert into principals (id, workspace_id, kind, handle, display_name, owner_id)
       values ($1,$4,'human','owner','Owner',null), ($2,$4,'human','invoker','Invoker',null),
              ($3,$4,'agent','agent','Agent',$1) returning *`, [owner, invoker, agent, ws],
    );
    principals = new Map(p.rows.map((row) => [row.id, row]));
    await c.query("insert into spaces (id, workspace_id, name, sort_key, created_by) values ($1,$3,'Shared','A',$4), ($2,$3,'Private','B',$4)", [shared, privateSpace, ws, owner]);
    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, granted_by) values
       ($1,$4,'principal:'||$5,'owner','workspace:'||$4,$5),
       ($2,$4,'principal:'||$6,'viewer','space:'||$8,$5),
       ($3,$4,'principal:'||$7,'editor','workspace:'||$4,$5)`,
      [ulid(), ulid(), ulid(), ws, owner, invoker, agent, shared],
    );
    await syncEffectiveAccessForPrincipal(c, ws, agent);
    for (const [principalId, credentialId] of credentials) {
      await c.query("insert into credentials (id, principal_id, kind, label, token_hash) values ($1,$2,'pat','test',$3)",
        [credentialId, principalId, principalId === owner ? ownerToken.hash : mintToken().hash]);
    }

    const visibleDoc = normalizeTree([
      { type: "paragraph", text: "visible needle" },
      { type: "paragraph", id: blockId, text: "agent-restricted block" },
      { type: "paragraph", id: invokerBlockId, text: "invoker-restricted block" },
    ], owner);
    const plainDoc = normalizeTree([{ type: "paragraph", text: "visible needle" }], owner);
    const hiddenDoc = normalizeTree([{ type: "paragraph", id: blockId, text: "hidden needle" }], owner);
    await c.query(
      `insert into nodes (id, workspace_id, space_id, type, title, doc, sort_key, created_by, updated_by)
       values ($1,$4,$5,'doc','Z first',$8,'A',$7,$7), ($2,$4,$5,'doc','Z second',$9,'B',$7,$7),
              ($3,$4,$6,'doc','Private needle',$9,'A',$7,$7)`,
      [first, second, secretNode, ws, shared, privateSpace, owner, JSON.stringify(visibleDoc), JSON.stringify(plainDoc)],
    );
    await c.query(
      `with candidates as (
         insert into nodes (id, workspace_id, space_id, type, title, doc, sort_key, created_by, updated_by)
         select $6 || i, $1, $2, 'doc', 'A ' || i, $3::jsonb, 'V', $4, $4
           from generate_series(1, 205) i returning id
       )
       insert into block_acl (id, workspace_id, node_id, block_id, subject, effect, created_by)
       select id, $1, id, $5, 'agent:*', 'deny_read', $4 from candidates`,
      [ws, shared, JSON.stringify(hiddenDoc), owner, blockId, `${ws}-hidden-`],
    );
    await c.query(
      `insert into block_acl (id, workspace_id, node_id, block_id, subject, effect, created_by) values
       ($1,$3,$4,$5,'agent:*','deny_read',$7), ($2,$3,$4,$6,'principal:'||$8,'deny_read',$7)`,
      [ulid(), ulid(), ws, first, blockId, invokerBlockId, owner, invoker],
    );
    await c.query(
      `insert into edges (workspace_id, src_node, src_block, dst_node, kind, created_by)
       values ($1,$2,$4,$3,'references',$6), ($1,$2,$5,$3,'references',$6)`,
      [ws, first, second, blockId, invokerBlockId, owner],
    );
    await c.query(
      `insert into space_guidelines (id, workspace_id, space_id, title, rule_text, created_by)
       values ($1,$3,$4,'Shared','shared rule',$6), ($2,$3,$5,'Private','private rule',$6)`,
      [ulid(), ulid(), ws, shared, privateSpace, owner],
    );
    await c.query(
      `insert into agent_tasks (id, workspace_id, assignee_agent_id, delegated_by_principal_id, node_id, space_id, title, instructions)
       values ($1,$2,$3,$4,$5,$6,'Task','Instructions')`, [taskId, ws, agent, owner, first, shared],
    );
  });

  const cfg = loadConfig({ DATABASE_URL: appUrl, PUBLIC_BASE_URL: "http://localhost:8787" });
  registerOAuthRoutes(server, cfg, pool, registry, (header, resource, cookie) => resolveBearer(pool, header, resource, cookie));
  registerPortabilityRoutes(server, pool, registry, async () => auth(agent, invoker));
});

after(async () => {
  await server.close();
  await pool?.end();
  if (admin) await withSystemClient(admin, (c) => c.query("delete from workspaces where id = any($1::text[])", [[ws, otherWs]]));
  await admin?.end();
});

function auth(id: string, by?: string): AuthResult {
  return { principal: principals.get(id)!, credentialId: credentials.get(id)!, authKind: "pat", actByPrincipal: by ? principals.get(by) : null };
}

function ctx(id: string, by?: string): OpContext {
  const actor = auth(id, by);
  return { principal: actor.principal, actByPrincipal: actor.actByPrincipal, credentialId: null,
    sessionId: null, pool, traceId: ulid(), audit: { audited: false } };
}

test("非 owner 角色在缺失上下文时默认拒绝，并在事务结束后清空租户和系统上下文", { skip }, async () => {
  const roles = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean; is_owner: boolean }>(
    `select r.rolsuper, r.rolbypassrls, c.relowner = r.oid as is_owner
       from pg_roles r cross join pg_class c where r.rolname = current_user and c.oid = 'nodes'::regclass`,
  );
  assert.deepEqual(roles.rows[0], { rolsuper: false, rolbypassrls: false, is_owner: false });
  const scopedPool = createPool(appUrl!);
  try {
    const pooledClient = await scopedPool.connect();
    const backend = (await pooledClient.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    pooledClient.release();
    const visible = (c: Parameters<Parameters<typeof withReadClient>[2]>[0]) =>
      c.query<{ id: string }>("select id from workspaces order by id");
    assert.deepEqual((await scopedPool.query("select id from workspaces")).rows, []);
    assert.deepEqual((await withReadClient(scopedPool, ws, visible)).rows.map((row) => row.id), [ws]);
    assert.deepEqual((await withReadClient(scopedPool, otherWs, visible)).rows.map((row) => row.id), [otherWs]);
    assert.equal((await withSystemClient(scopedPool, visible)).rowCount, 2);
    await assert.rejects(withWorkspaceClient(scopedPool, ws, (c) => c.query(
      "insert into workspaces (id, slug, name) values ($1,$1,'Forbidden')", [ulid()],
    )), { code: "42501" });
    assert.deepEqual((await scopedPool.query("select pg_backend_pid() as pid from workspaces")).rows, []);
    assert.equal((await scopedPool.query("select pg_backend_pid() as pid")).rows[0]!.pid, backend);
    assert.equal((await admin.query("select id from workspaces")).rowCount, 0);
  } finally {
    await scopedPool.end();
  }
  await assert.rejects(withWorkspaceClient(pool, ws, (c) => c.query(
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1,$2,$3,'owner',$4,$5)",
    [ulid(), ws, `principal:${agent}`, `space:${shared}`, owner],
  )), { code: "23514" });
});

test("node.query 按委托交集过滤节点并按脱敏后的结果计算总数与游标", { skip }, async () => {
  const run = (cursor?: string) => registry.execute("node.query", {
    text: "needle", sortBy: "title", sortDir: "asc", limit: 1, cursor,
  }, ctx(agent, invoker)) as Promise<{ total: number; nextCursor: string | null; items: { id: string; excerpt: string }[] }>;
  const page1 = await run();
  assert.equal(page1.total, 2);
  assert.deepEqual(page1.items.map(({ id, excerpt }) => ({ id, excerpt })), [{ id: first, excerpt: "visible needle" }]);
  assert.ok(page1.nextCursor);
  const page2 = await run(page1.nextCursor);
  assert.equal(page2.total, 2);
  assert.equal(page2.items[0]?.id, second);
  assert.equal(page2.nextCursor, null);
  const linked = await registry.execute("node.query", { linkedToNodeId: second }, ctx(agent, invoker));
  assert.deepEqual(linked, { items: [], total: 0, nextCursor: null });
});

test("ZIP 与 context.pack 只读委托交集可访问的空间、准则、节点和边", { skip }, async () => {
  const result = await server.inject("/api/export/workspace.zip");
  assert.equal(result.statusCode, 200);
  const entries = new Map(readZip(result.rawPayload).map((entry) => [entry.name, entry.data.toString("utf8")]));
  assert.deepEqual(JSON.parse(entries.get("json/spaces.json")!).map((space: { id: string }) => space.id), [shared]);
  const docs = entries.get("json/nodes.json")!;
  assert.ok(docs.includes(first));
  assert.doesNotMatch(docs, /agent-restricted block|invoker-restricted block|Private needle/);
  assert.deepEqual(JSON.parse(entries.get("json/edges.json")!), []);
  const pack = await registry.execute("context.pack", { nodeId: first, spaceId: privateSpace }, ctx(agent, invoker)) as {
    guidelines: { ruleText: string }[];
  };
  assert.deepEqual(pack.guidelines.map((rule) => rule.ruleText), ["shared rule"]);
});

test("MCP Tasks 写入需要分配关系或人类 owner，审计和急停覆盖两个入口", { skip }, async () => {
  const mcp = (id: string, method: string) => handleMcp({ jsonrpc: "2.0", id: 1, method,
    params: { taskId, status: "running" } }, undefined, {
    registry, pool, mcpResource: "http://localhost:8787/mcp",
    resolve: async () => auth(id),
  }).then((out) => out.body as { error?: { message: string }; result?: { task: { status: string } } });
  for (const method of ["tasks/update", "tasks/cancel"]) assert.ok((await mcp(invoker, method)).error);
  const freeze = (value: boolean) => withWorkspaceClient(admin, ws, (c) => c.query(
    "update workspaces set agents_frozen = $2 where id = $1", [ws, value],
  ));
  await freeze(true);
  try {
    for (const method of ["tasks/update", "tasks/cancel"]) assert.match((await mcp(agent, method)).error?.message ?? "", /急停/);
    await assert.rejects(registry.execute("session.create", { title: "Frozen" }, ctx(agent)), /急停/);
    assert.ok((await mcp(agent, "tasks/get")).result);
  } finally {
    await freeze(false);
  }
  assert.equal((await mcp(agent, "tasks/update")).result?.task.status, "running");
  assert.equal((await mcp(owner, "tasks/cancel")).result?.task.status, "cancelled");
  const changes = await withReadClient(pool, ws, (c) => c.query(
    "select id from changes where op = 'agent.updateTask' and payload->>'taskId' = $1", [taskId],
  ));
  assert.equal(changes.rowCount, 2);
});

test("OAuth 替换既有 Agent 授权时同步刷新 PEA", { skip }, async () => {
  const redirectUri = "http://127.0.0.1:9988/callback";
  const registration = await server.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [redirectUri] } });
  assert.equal(registration.statusCode, 201);
  const clientId = registration.json().client_id;
  const deployment = await server.inject({ method: "POST", url: "/oauth/authorize/decision",
    headers: { authorization: `Bearer ${ownerToken.token}` },
    payload: { decision: "approve", clientId, redirectUri, resource: "http://localhost:8787/mcp", codeChallenge: "a".repeat(43),
      codeChallengeMethod: "S256", installMode: "existing", existingAgentId: agent, scopeMode: "workspace", presetRelation: "viewer" },
  });
  assert.equal(deployment.statusCode, 200, deployment.body);
  const projected = await withReadClient(pool, ws, (c) => c.query(
    "select relation_rank from principal_effective_access where principal_id = $1 and object_type = 'workspace'", [agent],
  ));
  assert.deepEqual(projected.rows, [{ relation_rank: 1 }]);
});

test("已删除祖先截断实时继承和 PEA 投影", { skip }, async () => {
  const parent = ulid();
  const leaf = ulid();
  const subject = `principal:${invoker}`;
  await withWorkspaceClient(admin, ws, async (c) => {
    await c.query(
      `insert into nodes (id, workspace_id, space_id, parent_id, type, title, sort_key, created_by, updated_by)
       values ($1,$3,$4,$5,'doc','Parent','B',$6,$6), ($2,$3,$4,$1,'doc','Leaf','C',$6,$6)`,
      [parent, leaf, ws, privateSpace, secretNode, owner],
    );
    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, granted_by) values
       ($1,$3,$4,'editor','node:'||$5,$7), ($2,$3,$4,'viewer','node:'||$6,$7)`,
      [ulid(), ulid(), ws, subject, secretNode, leaf, owner],
    );
    await syncEffectiveAccessForPrincipal(c, ws, invoker);
  });
  const target = { type: "node", id: leaf } as const;
  const check = (c: Parameters<typeof assertAccess>[0]) => assertAccess(c, auth(invoker).principal, "editor", target);
  await withReadClient(pool, ws, check);

  await withWorkspaceClient(admin, ws, (c) => c.query("update nodes set deleted_at = now() where id = $1", [parent]));
  await assert.rejects(withReadClient(pool, ws, check), /editor/);
  await withWorkspaceClient(admin, ws, (c) => syncEffectiveAccessForPrincipal(c, ws, invoker));
  await withReadClient(pool, ws, async (c) => {
    const ancestorGrant = await c.query(
      `select n.id from nodes n where n.id = $1 and ${nodeEditorAclExistsSql("$2", "n")}`,
      [leaf, subject],
    );
    assert.equal(ancestorGrant.rowCount, 0);
    const projection = await c.query(
      "select relation_rank from principal_effective_access where principal_id = $1 and object_type = 'node' and object_id = $2",
      [invoker, leaf],
    );
    assert.deepEqual(projection.rows, [{ relation_rank: 1 }]);
  });
});
