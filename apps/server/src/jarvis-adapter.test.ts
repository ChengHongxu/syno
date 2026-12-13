import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { evaluateAutomationsForOutboxEvent, OperationRegistry, type OpContext } from "@syno/operations";
import { AppError, ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";
import { handleMcp } from "./mcp.js";

const base = new URL(process.env.DATABASE_URL ?? /^DATABASE_URL=(.*)$/m.exec(
  readFileSync(new URL("../../../.env", import.meta.url), "utf8"))![1]!.trim());
const dbName = "syno_test_jarvis_" + ulid().toLowerCase();
const dbUrl = new URL(base);
dbUrl.pathname = "/" + dbName;
base.pathname = "/postgres";
const admin = new pg.Client({ connectionString: base.href });
let pool: pg.Pool;
let app: ReturnType<typeof buildServer>["app"];
const registry = new OperationRegistry();
const workspaceId = ulid();
const ownerId = ulid();
const ownerPat = mintToken();
const agentPat = mintToken();
let owner: PrincipalRow;
let agent: PrincipalRow;
let personalSpace: string;
let workSpace: string;
let mixedSpace: string;
let agentGrantId: string;
const context = (principal: PrincipalRow, actByPrincipal?: PrincipalRow): OpContext => ({
  principal, actByPrincipal, credentialId: null, sessionId: null, pool, traceId: ulid(), audit: { audited: false },
});
async function op<T>(name: string, input: unknown, principal = owner, actBy?: PrincipalRow): Promise<T> {
  return await registry.execute(name, input, context(principal, actBy)) as T;
}
const contract = (path: string, payload: Record<string, unknown>, token = ownerPat.token, url = "/api/jarvis/v1") =>
  app.inject({ method: "POST", url: url + path, headers: { authorization: "Bearer " + token },
    payload: { request_id: ulid(), correlation_id: "batch1", scope: "work", ...payload } });
const ref = (id: string) => "syno:document:" + id;
const spaceRef = (id: string) => "syno:space:" + id;
const forbidden = (err: unknown) => err instanceof AppError && err.code === "forbidden";

before(async () => {
  await admin.connect();
  await admin.query("create database " + dbName);
  await migrate(dbUrl.href, () => {});
  pool = new pg.Pool({ connectionString: dbUrl.href });
  // 0035 is safe to rerun as well as being applied during normal migration.
  await pool.query(readFileSync(new URL("../../../packages/db/migrations/0035_scope_revision_and_idempotency.sql", import.meta.url), "utf8"));
  await pool.query("insert into workspaces (id, slug, name) values ($1,$1,'Batch 1')", [workspaceId]);
  owner = (await pool.query<PrincipalRow>(`insert into principals (id,workspace_id,kind,handle,display_name)
    values ($1,$2,'human','admin','Admin') returning *`, [ownerId, workspaceId])).rows[0]!;
  await pool.query(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
    values ($1,$2,'principal:'||$3,'owner','workspace:'||$2,$3)`, [ulid(), workspaceId, ownerId]);
  const created = await op<{ agent: { id: string; externalRef: string; allowedScopes: string[] } }>("agent.create", {
    handle: "work-agent", displayName: "Work Agent", initialRelation: "editor", trustLevel: 4,
    externalRef: "bothub:bot:work-agent", allowedScopes: ["work"],
  });
  assert.deepEqual(created.agent.allowedScopes, ["work"]);
  assert.equal(created.agent.externalRef, "bothub:bot:work-agent");
  agent = (await pool.query<PrincipalRow>("select * from principals where id = $1", [created.agent.id])).rows[0]!;
  agentGrantId = (await pool.query<{ id: string }>("select id from grants where subject = $1 and relation = 'editor'", ["principal:" + agent.id])).rows[0]!.id;
  for (const [principal, pat] of [[owner, ownerPat], [agent, agentPat]] as const) {
    await pool.query("insert into credentials (id,principal_id,kind,label,token_hash) values ($1,$2,'pat','test',$3)", [ulid(), principal.id, pat.hash]);
  }
  const createSpace = async (defaultScope: string, defaultClassification: string) =>
    (await op<{ space: { id: string } }>("space.create", { name: defaultScope, defaultScope, defaultClassification })).space.id;
  personalSpace = await createSpace("personal", "restricted");
  workSpace = await createSpace("work", "internal");
  mixedSpace = await createSpace("mixed", "personal");
  const cfg = loadConfig({ DATABASE_URL: dbUrl.href, PUBLIC_BASE_URL: "http://localhost:8787" });
  ({ app } = buildServer(cfg, pool, registry, { embeddingProvider: null }));
  await app.ready();
});

after(async () => {
  await app?.close();
  await pool?.end();
  await admin.query("drop database if exists " + dbName + " with (force)");
  await admin.end();
});

test("0035 enables and forces workspace RLS for the idempotency ledger", async () => {
  const result = await pool.query(`select relrowsecurity, relforcerowsecurity from pg_class where oid = 'idempotency_records'::regclass`);
  assert.deepEqual(result.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
  assert.equal((await op<{ jarvisManaged: boolean }>("workspace.getJarvisManaged", {})).jarvisManaged, false);
});

test("changing the default space scope bumps the grant epoch exactly once", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Scope settings" });
  const epoch = async () => BigInt((await pool.query<{ grant_epoch: string }>(
    "select grant_epoch from workspaces where id = $1", [workspaceId],
  )).rows[0]!.grant_epoch);
  const previous = await epoch();
  const changed = await op<{ space: { defaultScope: string } }>("space.update", { spaceId: space.id, defaultScope: "work" });
  assert.equal(changed.space.defaultScope, "work");
  assert.equal(await epoch(), previous + 1n);
  await op("space.update", { spaceId: space.id, defaultScope: "work" });
  assert.equal(await epoch(), previous + 1n);
  await assert.rejects(op("space.update", { spaceId: ulid(), defaultScope: "work" }), { code: "not_found" });
});

test("members granted access only to a space can read Jarvis managed mode", async () => {
  const viewer = (await pool.query<PrincipalRow>(
    "insert into principals (id, workspace_id, kind, handle, display_name) values ($1, $2, 'human', 'space-viewer', 'Space Viewer') returning *",
    [ulid(), workspaceId],
  )).rows[0]!;
  await pool.query(
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1, $2, $3, 'viewer', $4, $5)",
    [ulid(), workspaceId, "principal:" + viewer.id, "space:" + workSpace, owner.id],
  );
  assert.deepEqual(await op("workspace.getJarvisManaged", {}, viewer), { workspaceId, jarvisManaged: false, canManage: false });
  assert.deepEqual(await op("workspace.getJarvisManaged", {}), { workspaceId, jarvisManaged: false, canManage: true });
  await assert.rejects(op("workspace.setJarvisManaged", { jarvisManaged: true }, viewer), forbidden);
});

test("memory workbench can count, correct, and retrieve expired history in a selected space", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Memory workbench" });
  const { memoryId, revision } = await op<{ memoryId: string; revision: number }>("memory.upsert", {
    kind: "fact", content: "Original observation", scope: "work", spaceId: space.id, sourceRefs: ["syno:manual:workbench"],
  });
  const inbox = () => op<{
    counts: { memoryCandidates: number };
    memoryCandidateCountsBySpace: Array<{ spaceId: string; count: number }>;
  }>("inbox.list", {});
  assert.equal((await inbox()).counts.memoryCandidates, 1);
  assert.deepEqual((await inbox()).memoryCandidateCountsBySpace, [{ spaceId: space.id, count: 1 }]);

  const target = { memoryId, expectedRevision: revision };
  const confirmed = await op<{ revision: number }>("memory.review", { ...target, decision: "confirm" });
  assert.deepEqual((await inbox()).memoryCandidateCountsBySpace, []);
  await assert.rejects(op("memory.review", { ...target, expectedRevision: confirmed.revision, decision: "confirm" }), { code: "conflict" });
  const corrected = await op<{ revision: number; status: string }>("memory.review", {
    ...target, expectedRevision: confirmed.revision, decision: "confirm", correctActive: true, content: "Corrected observation",
  });
  assert.equal(corrected.status, "active");
  const old = await op<{ content: string }>("memory.get", { memoryId, revision: confirmed.revision });
  assert.equal(old.content, "Original observation");
  await op("memory.invalidate", { memoryId, expectedRevision: corrected.revision, reason: "Outdated" });

  const historical = { scope: "work", includeMixed: false, spaceId: space.id, status: "superseded" };
  const getMemories = (input: unknown) => op<{ memories: Array<{ memoryId: string; content: string }> }>("memory.list", input);
  assert.deepEqual((await getMemories(historical)).memories, []);
  const history = await getMemories({ ...historical, includeOutsideValidity: true });
  assert.deepEqual(history.memories.map((item) => [item.memoryId, item.content]), [[memoryId, "Corrected observation"]]);
  assert.deepEqual((await getMemories({ ...historical, spaceId: workSpace, includeOutsideValidity: true })).memories, []);
});

test("scope inheritance and overrides apply to search, list, get, pack, and delegated writes", async () => {
  const create = (spaceId: string, scope?: string) => op<{ node: { id: string; scope: string; classification: string } }>("node.create", {
    spaceId, title: "isolation needle", scope, blocks: [{ type: "paragraph", text: "isolation needle" }],
  });
  const personal = (await create(personalSpace)).node;
  const work = (await create(workSpace)).node;
  const mixed = (await create(mixedSpace)).node;
  const explicit = (await create(personalSpace, "work")).node;
  assert.deepEqual([personal.scope, personal.classification], ["personal", "restricted"]);
  assert.deepEqual([work.scope, work.classification], ["work", "internal"]);
  assert.deepEqual([mixed.scope, mixed.classification], ["mixed", "personal"]);
  const expected = [work.id, explicit.id].sort();
  const hits = await op<{ hits: Array<{ nodeId: string }> }>("search", { query: "isolation needle" }, agent);
  assert.deepEqual(hits.hits.map((hit) => hit.nodeId).sort(), expected);
  const list = await op<{ nodes: Array<{ id: string }> }>("node.list", {}, agent);
  assert.deepEqual(list.nodes.map((node) => node.id).sort(), expected);
  const packed = await op<{ items: Array<{ nodeId: string }> }>("context.pack", { query: "isolation needle" }, agent);
  assert.deepEqual(packed.items.map((item) => item.nodeId).sort(), expected);
  const query = await op<{ items: Array<{ id: string }> }>("node.query", {}, agent);
  assert.deepEqual(query.items.map((node) => node.id).sort(), expected);
  await assert.rejects(op("node.get", { nodeId: personal.id }, agent), forbidden);
  await assert.rejects(op("node.updateTitle", { nodeId: personal.id, title: "outside" }, owner, agent), forbidden);
  await assert.rejects(op("node.updateProps", { nodeId: work.id, scope: "mixed" }, agent), forbidden);
  assert.equal((await op<{ nodes: unknown[] }>("node.list", {})).nodes.length, 4);
  const scoped = await contract("/documents/search", { query: "isolation needle", bot_ref: "bothub:bot:work-agent" }, agentPat.token);
  assert.equal(scoped.statusCode, 200, scoped.body);
  assert.deepEqual(scoped.json().data.items.map((hit: { ref: string }) => hit.ref).sort(), expected.map(ref));
  const badBot = await contract("/documents/get", { ref: ref(work.id), bot_ref: "syno:principal:" + ownerId }, agentPat.token);
  assert.equal(badBot.statusCode, 403);
});

test("node revisions increment on native writes and stale writes fail before entering proposals", async () => {
  const result = await op<{ node: { id: string; revision: number } }>("node.create", { spaceId: workSpace, title: "revision" });
  const nodeId = result.node.id;
  assert.equal(result.node.revision, 1);
  const writes = [
    ["node.updateTitle", { title: "updated" }],
    ["node.updateProps", { props: { color: "blue" } }],
    ["node.setBlocks", { blocks: [{ type: "paragraph", text: "updated content" }] }],
  ] as const;
  let revision = 1;
  for (const [name, args] of writes) {
    const result = await op<{ node: { revision: number } }>(name, { nodeId, ...args, expectedRevision: revision });
    assert.equal(result.node.revision, ++revision);
  }
  await assert.rejects(op("node.delete", { nodeId, expectedRevision: 1 }, agent), (error) =>
    error instanceof AppError && error.code === "conflict" && (error.details as { currentRevision: number }).currentRevision === revision);
  const deleted = await op<{ revision: number }>("node.delete", { nodeId, expectedRevision: revision });
  assert.equal(deleted.revision, ++revision);
  const restored = await op<{ node: { revision: number } }>("node.restore", { nodeId });
  assert.equal(restored.node.revision, ++revision);
});

test("managed workspaces skip existing scheduled dispatch and reject enabling new rules", async () => {
  const rule = { name: "scheduled work agent", spaceId: workSpace, triggerType: "schedule", cronExpr: "*/5 * * * *",
    actionType: "dispatch_agent", actionConfig: { agentId: agent.id, title: "Scheduled test", instruction: "Check work" } };
  const existing = (await op<{ rule: { id: string } }>("automation.create", rule)).rule;
  await op("workspace.setJarvisManaged", { jarvisManaged: true });
  await pool.query("update automation_rules set next_run_at = now() - interval '1 minute' where id = $1", [existing.id]);
  const conflict = (error: unknown) => error instanceof AppError && error.code === "conflict";
  await assert.rejects(op("automation.create", rule), conflict);
  await assert.rejects(op("automation.update", { ruleId: existing.id, enabled: true }), conflict);
  assert.equal((await evaluateAutomationsForOutboxEvent(pool, registry, null)).matched, 0);
  await op("workspace.setJarvisManaged", { jarvisManaged: false });
  assert.equal((await evaluateAutomationsForOutboxEvent(pool, registry, null)).executed, 1);
});

test("contract mutations replay once, carry current revisions, and persist approval references", async () => {
  const create = { idempotency_key: "contract-create", title: "contract needle", markdown: "# Heading\n\nBody", space_ref: spaceRef(workSpace) };
  const created = await contract("/documents/create", create, agentPat.token);
  assert.equal(created.statusCode, 200, created.body);
  const { data } = created.json();
  assert.equal(data.revision, 1);
  const replay = await contract("/documents/create", create, agentPat.token);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().data, data);
  assert.notEqual(replay.json().request_id, created.json().request_id);
  const different = await contract("/documents/create", { ...create, title: "changed payload" }, agentPat.token);
  assert.equal(different.statusCode, 409, different.body);
  const update = { ref: data.ref, expected_version: 1, title: "contract needle edited", idempotency_key: "update" };
  const updated = await contract("/documents/update", update, agentPat.token);
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(updated.json().data.revision, 2);
  assert.deepEqual((await contract("/documents/update", update, agentPat.token)).json().data, updated.json().data);
  const stale = await contract("/documents/update", { ...update, idempotency_key: "stale-update" }, agentPat.token);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.current_version, 2);
  assert.equal((await contract("/documents/get", { ref: data.ref, revision: 1 })).statusCode, 404);
  const latest = await contract("/documents/get", { ref: data.ref, revision: 2, include_markdown: true });
  assert.equal(latest.statusCode, 200, latest.body);
  assert.match(latest.json().data.markdown, /# Heading/);
  const deletion = { ref: data.ref, expected_version: 2, idempotency_key: "agent-delete" };
  const proposal = await contract("/documents/delete", deletion, agentPat.token);
  assert.equal(proposal.statusCode, 409, proposal.body);
  assert.equal(proposal.json().error.code, "approval_required");
  assert.match(proposal.json().error.approval_ref, /^syno:proposal:/);
  assert.equal((await contract("/documents/delete", deletion, agentPat.token)).json().error.approval_ref, proposal.json().error.approval_ref);
});

test("Jarvis accepts its OAuth audience and isolates it from REST", async () => {
  const exchange = (resource: string) => app.inject({ method: "POST", url: "/api/auth/agent-token",
    headers: { authorization: "Bearer " + agentPat.token }, payload: { resource } });
  const audience = await exchange("http://localhost:8787/api/jarvis/v1");
  assert.equal(audience.statusCode, 200, audience.body);
  const tok = audience.json().access_token as string;
  assert.ok(tok);
  assert.equal((await contract("/documents/search", { query: "isolation needle" }, tok)).statusCode, 200);
  const rest = await app.inject({ method: "POST", url: "/api/ops/principal.whoami",
    headers: { authorization: "Bearer " + tok }, payload: {} });
  assert.equal(rest.statusCode, 401);
  const mcp = await exchange("http://localhost:8787/mcp");
  assert.equal(mcp.statusCode, 200, mcp.body);
  assert.equal((await contract("/documents/search", { query: "isolation needle" }, mcp.json().access_token)).statusCode, 401);
});

test("concurrent requests with one idempotency key create one document", async () => {
  const args = { idempotency_key: "parallel-create", title: "unique concurrent document", space_ref: spaceRef(workSpace) };
  const pair = await Promise.all([contract("/documents/create", args), contract("/documents/create", args)]);
  const first = pair.find((response) => response.statusCode === 200);
  assert.ok(first);
  for (const response of pair) {
    assert.ok([200, 409].includes(response.statusCode), response.body);
    if (response.statusCode === 200) assert.deepEqual(response.json().data, first.json().data);
  }
  const rows = await pool.query("select id from nodes where title = $1", [args.title]);
  assert.equal(rows.rowCount, 1);
  assert.deepEqual((await contract("/documents/create", args)).json().data, first.json().data);
});

test("scoped space discovery and explicit grant matrices handle visible descendants", async () => {
  const hidden = (await op<{ space: { id: string } }>("space.create", { name: "hidden matrix space", defaultScope: "personal" })).space.id;
  const create = async (spaceId: string, title: string, options: Record<string, unknown> = {}) =>
    (await op<{ node: { id: string } }>("node.create", { spaceId, title, ...options })).node.id;
  const invisibleParent = await create(personalSpace, "private ancestor");
  const child = await create(personalSpace, "visible scoped child", { parentId: invisibleParent, scope: "work" });
  const workParent = await create(workSpace, "visible ancestor without direct grant");
  const workChild = await create(workSpace, "visible scoped grandchild", { parentId: workParent });
  for (const nodeId of [child, workChild]) {
    await op("grant.create", { subject: "principal:" + agent.id, object: "node:" + nodeId, relation: "viewer" });
  }
  const spaces = (await op<{ spaces: Array<{ id: string }> }>("space.list", {}, agent)).spaces.map(({ id }) => id);
  assert.ok(spaces.includes(personalSpace) && spaces.includes(workSpace));
  assert.ok(!spaces.includes(hidden));
  const matrix = await op<{ resources: Array<{ id: string }> }>("grant.matrix", { onlyExplicitNodes: true }, owner, agent);
  const ids = matrix.resources.map(({ id }) => id);
  assert.ok([child, workChild, workParent].every((id) => ids.includes(id)));
  assert.ok(!ids.includes(invisibleParent) && !ids.includes(hidden));
});

test("Jarvis updates to verified documents require L3 approval even at trust level four", async () => {
  const node = (await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, title: "verified contract target" })).node;
  const verified = await op<{ node: { revision: number } }>("node.setReviewState", { nodeId: node.id, reviewState: "verified" });
  const update = await contract("/documents/update", { ref: ref(node.id), idempotency_key: "verified-review",
    expected_version: verified.node.revision, title: "should await approval", markdown: "Updated body" }, agentPat.token);
  assert.equal(update.statusCode, 409, update.body);
  assert.equal(update.json().error.code, "approval_required");
  const row = await pool.query("select title, revision from nodes where id = $1", [node.id]);
  assert.equal(row.rows[0].title, "verified contract target");
  assert.equal(Number(row.rows[0].revision), verified.node.revision);
  const proposalId = String(update.json().error.approval_ref).split(":").at(-1);
  assert.equal((await pool.query("select risk_class from proposals where id = $1", [proposalId])).rows[0].risk_class, 3);
});

test("scoped and delegated metadata reads hide private targets and redact stale source titles", async () => {
  const hiddenTitle = "private-metadata-marker";
  const { node: secret } = await op<{ node: { id: string } }>("node.create", { spaceId: personalSpace, title: hiddenTitle });
  const { node: scopedSource } = await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, title: "work source" });
  const { node: dependent } = await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, title: "stale reason regression",
    blocks: [{ type: "paragraph", text: "stale reason regression", provenance: { source: ref(secret.id) } }],
  });
  await op("node.setReviewState", { nodeId: dependent.id, reviewState: "reviewed" });
  await op("node.setReviewState", { nodeId: secret.id, reviewState: "verified" });
  await op("node.setBlocks", { nodeId: secret.id, blocks: [{ type: "paragraph", text: "Source was updated" }] });
  const reason = "引用的上游知识源已变更，需复核";
  const raw = await pool.query("select review_state, stale_reason from nodes where id = $1", [dependent.id]);
  assert.equal(raw.rows[0].review_state, "stale");
  assert.match(raw.rows[0].stale_reason, new RegExp(hiddenTitle));
  const get = await op<{ node: { staleReason: string } }>("node.get", { nodeId: dependent.id }, owner, agent);
  assert.equal(get.node.staleReason, reason);
  const edited = await op<{ node: { staleReason: string } }>("node.updateProps", {
    nodeId: dependent.id, props: { reviewedAtDesk: true },
  }, agent);
  assert.equal(edited.node.staleReason, reason);
  const unredacted = await op<{ node: { staleReason: string } }>("node.get", { nodeId: dependent.id });
  assert.match(unredacted.node.staleReason, new RegExp(hiddenTitle));
  const list = await op<{ nodes: Array<{ id: string; staleReason: string }> }>("node.list", {}, agent);
  assert.equal(list.nodes.find(({ id }) => id === dependent.id)?.staleReason, reason);
  const search = await op<{ hits: Array<{ nodeId: string; staleReason: string }> }>("search", { query: "stale reason regression" }, agent);
  assert.equal(search.hits.find(({ nodeId }) => nodeId === dependent.id)?.staleReason, reason);
  const pack = await op<{ items: Array<{ nodeId: string; staleReason: string }> }>("context.pack", { nodeId: dependent.id }, agent);
  assert.equal(pack.items.find(({ nodeId }) => nodeId === dependent.id)?.staleReason, reason);

  const { proposal } = await op<{ proposal: { id: string } }>("proposal.create", {
    title: hiddenTitle, changes: [{ op: "node.updateTitle", input: { nodeId: secret.id, title: hiddenTitle } }],
  });
  const spaceProposal = await op<{ proposal: { id: string } }>("proposal.create", { title: hiddenTitle,
    changes: [{ op: "node.create", input: { spaceId: personalSpace, title: hiddenTitle } }],
  });
  const { session } = await op<{ session: { id: string } }>("session.create", { title: hiddenTitle }, agent);
  await assert.rejects(op("session.fail", { sessionId: session.id, nodeId: secret.id, errorMessage: hiddenTitle }, owner, agent), forbidden);
  await op("session.fail", { sessionId: session.id, nodeId: secret.id, errorMessage: hiddenTitle });
  await pool.query(`insert into agent_tasks (id, workspace_id, assignee_agent_id, delegated_by_principal_id, node_id, space_id, title, instructions)
    values ($1,$3,$4,$5,$6,$7,$8,$8), ($2,$3,$4,$5,null,$7,$8,$8), ($9,$3,$4,$5,$10,$11,'visible task','visible task')`,
  [ulid(), ulid(), workspaceId, agent.id, ownerId, secret.id, personalSpace, hiddenTitle, ulid(), scopedSource.id, workSpace]);
  await op("grant.create", { subject: "principal:" + agent.id, object: "node:" + secret.id, relation: "viewer" });
  const inbox = await op<{ staleNodes: Array<{ nodeId: string; reason: string }>; failedTasks: Array<{ sessionId: string }> }>("inbox.list", {}, agent);
  assert.equal(inbox.staleNodes.find(({ nodeId }) => nodeId === dependent.id)?.reason, reason);
  assert.ok(inbox.failedTasks.every(({ sessionId }) => sessionId !== session.id));
  for (const name of ["change.list", "proposal.list", "agent.listTasks", "grant.list", "session.list"]) {
    const result = await op(name, {}, owner, agent);
    assert.ok(!JSON.stringify(result).includes(hiddenTitle), name);
  }
  for (const proposalId of [proposal.id, spaceProposal.proposal.id]) {
    await assert.rejects(op("proposal.listReviews", { proposalId }, owner, agent), forbidden);
  }
  await op("grant.create", { subject: "principal:" + agent.id, object: "space:" + personalSpace, relation: "viewer" });
  const grants = await op<{ grants: Array<{ object: string }> }>("grant.list", {}, agent);
  assert.ok(grants.grants.every(({ object }) => object !== "space:" + personalSpace && object !== "node:" + secret.id));
});

test("delete proposal effects list only descendants visible to both actors", async () => {
  const create = async (title: string, parentId?: string, scope?: string) =>
    (await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, parentId, scope, title })).node.id;
  const root = await create("proposal parent");
  const hiddenChild = await create("private descendant title", root, "personal");
  await create("visible grandchild title", hiddenChild, "work");
  const { proposal } = await op<{ proposal: { id: string } }>("node.delete", { nodeId: root }, agent);
  const list = async (viewer: PrincipalRow, actBy?: PrincipalRow) => {
    const result = await op<{ proposals: Array<{ id: string; changes: Array<{ effects: Array<{ text: string }> }> }> }>(
      "proposal.list", { nodeId: root }, viewer, actBy,
    );
    const listed = result.proposals.find(({ id }) => id === proposal.id);
    assert.ok(listed);
    return listed.changes.flatMap(({ effects }) => effects.map(({ text }) => text)).join("\n");
  };
  for (const effects of [await list(agent), await list(owner, agent)]) {
    assert.match(effects, /visible grandchild title/);
    assert.doesNotMatch(effects, /private descendant title/);
  }
  assert.match(await list(owner), /private descendant title/);
});

test("MCP task reads recheck narrowed agent scopes for direct and delegated callers", async () => {
  const create = async (spaceId: string) =>
    (await op<{ node: { id: string } }>("node.create", { spaceId, title: "task target" })).node.id;
  const personal = await create(personalSpace);
  const work = await create(workSpace);
  const mcp = async (principal: PrincipalRow, actByPrincipal: PrincipalRow | null, method: string, params: Record<string, unknown> = {}) => {
    const output = await handleMcp({ jsonrpc: "2.0", id: 1, method, params }, undefined, {
      registry, pool, mcpResource: "http://localhost:8787/mcp",
      resolve: async () => ({ principal, actByPrincipal, credentialId: "mcp-test" }),
    });
    return output.body as { result?: { tasks?: Array<{ id: string }>; task?: { id: string } }; error?: { data?: { code: string } } };
  };
  await op("agent.update", { agentId: agent.id, allowedScopes: null });
  try {
    const assign = (title: string, target: { nodeId?: string; spaceId?: string } = {}) =>
      op<{ taskId: string }>("agent.dispatchTask", { agentId: agent.id, title, instruction: title, ...target });
    const privateTask = await assign("personal document task", { nodeId: personal });
    const privateSpaceTask = await assign("personal space task", { spaceId: personalSpace });
    const workTask = await assign("work document task", { nodeId: work });
    const generalTask = await assign("workspace task");
    for (const { taskId } of [privateTask, privateSpaceTask]) {
      assert.equal((await mcp(agent, null, "tasks/get", { taskId })).result?.task?.id, taskId);
    }
    await op("agent.update", { agentId: agent.id, allowedScopes: ["work"] });
    for (const [principal, actBy] of [[agent, null], [agent, owner], [owner, agent]] as const) {
      const result = await mcp(principal, actBy, "tasks/list", { mine: true });
      const listedIds = result.result?.tasks?.map(({ id }) => id);
      assert.ok(listedIds);
      for (const { taskId } of [privateTask, privateSpaceTask]) {
        assert.ok(!listedIds.includes(taskId));
        assert.equal((await mcp(principal, actBy, "tasks/get", { taskId })).error?.data?.code, "forbidden");
      }
      for (const { taskId } of [workTask, generalTask]) {
        assert.ok(listedIds.includes(taskId));
        assert.equal((await mcp(principal, actBy, "tasks/get", { taskId })).result?.task?.id, taskId);
      }
    }
  } finally {
    await op("agent.update", { agentId: agent.id, allowedScopes: ["work"] });
  }
});

test("Jarvis search ranks the same window across pages with mixed trust tiers", async () => {
  const trusted = ulid();
  const term = "windowrankingfixture";
  await pool.query(`insert into nodes (id,workspace_id,space_id,type,title,plain_text,sort_key,created_by,updated_by,review_state,updated_at)
    select fixture.id,$1,$2,'doc',$4,$4,'V',$3,$3,fixture.state,fixture.updated_at
    from (select $5::text as id,'verified' as state,now() - interval '1 year' as updated_at
          union all select $5 || '-' || n,'draft', now() - n * interval '1 second' from generate_series(1,25) n) fixture`,
  [workspaceId, workSpace, ownerId, term, trusted]);
  const page = await contract("/documents/search", { query: term, mode: "keyword", limit: 1 });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.json().data.items[0].ref, ref(trusted));
  const cursor = page.json().data.next_cursor;
  assert.ok(cursor);
  const next = await contract("/documents/search", { query: term, mode: "keyword", limit: 1, cursor });
  assert.equal(next.statusCode, 200, next.body);
  assert.equal(next.json().data.items[0].epistemic_tier, "human_draft");
  assert.notEqual(next.json().data.items[0].ref, page.json().data.items[0].ref);
});

test("inherited tags and collection numbering survive revision restoration and scope filtering", async () => {
  const { node: collection } = await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, type: "collection", title: "numbered records" });
  await op("collection.updateSchema", { collectionId: collection.id,
    fields: [{ id: "uid", name: "ID", type: "uniqueId", uniqueIdPrefix: "ID-" }],
  });
  const create = () => op<{ node: { id: string; scope: string; classification: string } }>("record.create", { collectionId: collection.id, values: {} });
  const first = (await create()).node;
  await op("node.updateProps", { nodeId: first.id, scope: "personal" });
  const second = (await create()).node;
  assert.deepEqual([second.scope, second.classification], ["work", "internal"]);
  const query = (recordId?: string) => op<{ rows: Array<{ id: string; props: { uid: string } }> }>("collection.query", { collectionId: collection.id, recordId }, agent);
  const list = await query();
  assert.deepEqual(list.rows.map(({ id, props }) => [id, props.uid]), [[second.id, "ID-2"]]);
  assert.deepEqual((await query(second.id)).rows, list.rows);
  const { node } = await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, title: "restore inherited revision" });
  const snapshot = await op<{ revision: { id: string } }>("node.createRevision", { nodeId: node.id });
  await op("node.updateTitle", { nodeId: node.id, title: "changed title" });
  const restored = await op<{ node: { scope: string; classification: string; revision: number } }>("node.restoreRevision", {
    nodeId: node.id, revisionId: snapshot.revision.id,
  });
  assert.deepEqual([restored.node.scope, restored.node.classification, restored.node.revision], ["work", "internal", 3]);
});

test("restoring a pruned relation returns the final revision and tag undo restores inheritance", async () => {
  const createCollection = async (title: string) =>
    (await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, type: "collection", title })).node.id;
  const sources = await createCollection("source records");
  const targets = await createCollection("target records");
  await op("collection.updateSchema", { collectionId: sources, fields: [{ id: "target", name: "target", type: "relation",
    relationTarget: targets, bidirectional: true }] });
  const { node: target } = await op<{ node: { id: string } }>("record.create", { collectionId: targets, values: {} });
  const { node: source } = await op<{ node: { id: string } }>("record.create", { collectionId: sources, values: { target: target.id } });
  const deleted = await op<{ revision: number }>("node.delete", { nodeId: source.id });
  await op("node.delete", { nodeId: target.id });
  const restored = await op<{ node: { revision: number; props: Record<string, unknown> } }>("node.restore", { nodeId: source.id });
  assert.equal(restored.node.props.target, undefined);
  assert.equal(restored.node.revision, deleted.revision + 2);
  const tagged = await op<{ node: { revision: number }; changeId: string }>("node.updateProps", {
    nodeId: source.id, expectedRevision: restored.node.revision, scope: "personal", classification: "restricted",
  });
  await op("change.undo", { changeId: tagged.changeId });
  const after = await op<{ node: { scope: string; classification: string; revision: number } }>("node.get", { nodeId: source.id });
  assert.deepEqual([after.node.scope, after.node.classification, after.node.revision], ["work", "internal", tagged.node.revision + 1]);
  const stored = await pool.query("select scope, classification from nodes where id = $1", [source.id]);
  assert.deepEqual(stored.rows[0], { scope: null, classification: null });

  const { session } = await op<{ session: { id: string } }>("session.create", { title: "tag undo" }, agent);
  const taggedInSession = await registry.execute("node.updateProps", { nodeId: source.id, scope: "mixed", classification: "public" }, {
    ...context(owner), sessionId: session.id,
  }) as { node: { revision: number } };
  await op("session.undo", { sessionId: session.id });
  const read = await op<{ node: { scope: string; classification: string; revision: number } }>("node.get", { nodeId: source.id });
  assert.deepEqual([read.node.scope, read.node.classification, read.node.revision], ["work", "internal", taggedInSession.node.revision + 1]);
});

test("live grant revocation invalidates cursors, download tickets, and idempotent replays", async () => {
  const create = { idempotency_key: "revoke-create", title: "revocation needle", markdown: "# Visible", space_ref: spaceRef(workSpace) };
  const first = await contract("/documents/create", create, agentPat.token);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((await contract("/documents/create", { ...create, idempotency_key: "revoke-second" }, agentPat.token)).statusCode, 200);
  const search = { query: "revocation needle", limit: 1 };
  const page = await contract("/documents/search", search, agentPat.token);
  assert.equal(page.statusCode, 200, page.body);
  const cursor = page.json().data.next_cursor;
  assert.ok(cursor);
  const next = await contract("/documents/search", { ...search, cursor }, agentPat.token);
  assert.equal(next.statusCode, 200, next.body);
  assert.notEqual(next.json().data.items[0].ref, page.json().data.items[0].ref);
  const exported = await contract("/exports/markdown", { refs: [first.json().data.ref], idempotency_key: "export" }, agentPat.token);
  assert.equal(exported.statusCode, 200, exported.body);
  assert.match(exported.json().data.manifest[0].sha256, /^[a-f0-9]{64}$/);
  const download = () => app.inject({ url: exported.json().data.download_path, headers: { authorization: "Bearer " + agentPat.token } });
  assert.match((await download()).body, /# Visible/);
  await pool.query("delete from grants where id = $1", [agentGrantId]);
  const expired = await contract("/documents/search", { ...search, cursor }, agentPat.token);
  assert.equal(expired.statusCode, 409, expired.body);
  assert.equal(expired.json().error.code, "cursor_expired");
  assert.equal((await download()).statusCode, 403);
  assert.ok([403, 404].includes((await contract("/documents/create", create, agentPat.token)).statusCode));
});
