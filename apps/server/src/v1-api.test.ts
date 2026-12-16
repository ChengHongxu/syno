import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { migrate, type PrincipalRow } from "@syno/db";
import { queryFixture } from "./test-fixtures.js";
import { evaluateAutomationsForOutboxEvent, OperationRegistry, type OpContext } from "@syno/operations";
import { AppError, ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";
import { handleMcp } from "./mcp.js";

const base = new URL(process.env.DATABASE_URL ?? /^DATABASE_URL=(.*)$/m.exec(
  readFileSync(new URL("../../../.env", import.meta.url), "utf8"))![1]!.trim());
const dbName = "syno_test_v1_" + ulid().toLowerCase();
const dbUrl = new URL(base);
dbUrl.pathname = "/" + dbName;
base.pathname = "/postgres";
const admin = new pg.Client({ connectionString: base.href });
let pool: pg.Pool;
const fixtureQuery = <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) =>
  queryFixture<T>(pool, sql, params);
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
const contract = (path: string, payload: Record<string, unknown>, token = ownerPat.token, url = "/api/v1") =>
  app.inject({ method: "POST", url: url + path, headers: { authorization: "Bearer " + token },
    payload: { request_id: ulid(), correlation_id: "batch1", ...payload } });
const ref = (id: string) => "syno:document:" + id;
const spaceRef = (id: string) => "syno:space:" + id;
const forbidden = (err: unknown) => err instanceof AppError && err.code === "forbidden";

before(async () => {
  await admin.connect();
  await admin.query("create database " + dbName);
  await migrate(dbUrl.href, () => {});
  pool = new pg.Pool({ connectionString: dbUrl.href });
  // 0035 is safe to rerun as well as being applied during normal migration.
  await fixtureQuery(readFileSync(new URL("../../../packages/db/migrations/0035_tags_revision_and_idempotency.sql", import.meta.url), "utf8"));
  await fixtureQuery("insert into workspaces (id, slug, name) values ($1,$1,'Batch 1')", [workspaceId]);
  owner = (await fixtureQuery<PrincipalRow>(`insert into principals (id,workspace_id,kind,handle,display_name)
    values ($1,$2,'human','admin','Admin') returning *`, [ownerId, workspaceId])).rows[0]!;
  await fixtureQuery(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
    values ($1,$2,'principal:'||$3,'owner','workspace:'||$2,$3)`, [ulid(), workspaceId, ownerId]);
  const created = await op<{ agent: { id: string; externalRef: string; allowTags: string[] } }>("agent.create", {
    handle: "work-agent", displayName: "Work Agent", initialRelation: "editor", trustLevel: 4,
    externalRef: "ext:agent:work-agent", allowTags: ["work"],
  });
  assert.deepEqual(created.agent.allowTags, ["work"]);
  assert.equal(created.agent.externalRef, "ext:agent:work-agent");
  agent = (await fixtureQuery<PrincipalRow>("select * from principals where id = $1", [created.agent.id])).rows[0]!;
  agentGrantId = (await fixtureQuery<{ id: string }>("select id from grants where subject = $1 and relation = 'editor'", ["principal:" + agent.id])).rows[0]!.id;
  for (const [principal, pat] of [[owner, ownerPat], [agent, agentPat]] as const) {
    await fixtureQuery("insert into credentials (id,principal_id,kind,label,token_hash) values ($1,$2,'pat','test',$3)", [ulid(), principal.id, pat.hash]);
  }
  const createSpace = async (defaultTags: string, defaultSensitivity: string) =>
    (await op<{ space: { id: string } }>("space.create", { name: defaultTags, defaultTags: [defaultTags], defaultSensitivity })).space.id;
  personalSpace = await createSpace("personal", "restricted");
  workSpace = await createSpace("work", "confidential");
  mixedSpace = await createSpace("mixed", "normal");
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
  const result = await fixtureQuery(`select relrowsecurity, relforcerowsecurity from pg_class where oid = 'idempotency_records'::regclass`);
  assert.deepEqual(result.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
  assert.equal((await op<{ scheduledDispatchEnabled: boolean }>("workspace.getAutomationPolicy", {})).scheduledDispatchEnabled, true);
});

test("changing the default space tags bumps the grant epoch exactly once", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Scope settings" });
  const epoch = async () => BigInt((await fixtureQuery<{ grant_epoch: string }>(
    "select grant_epoch from workspaces where id = $1", [workspaceId],
  )).rows[0]!.grant_epoch);
  const previous = await epoch();
  const changed = await op<{ space: { defaultTags: string[] } }>("space.update", { spaceId: space.id, defaultTags: ["work"] });
  assert.deepEqual(changed.space.defaultTags, ["work"]);
  assert.equal(await epoch(), previous + 1n);
  await op("space.update", { spaceId: space.id, defaultTags: ["work"] });
  assert.equal(await epoch(), previous + 1n);
  await assert.rejects(op("space.update", { spaceId: ulid(), defaultTags: ["work"] }), { code: "not_found" });
});

test("members granted access only to a space can read scheduled dispatch policy", async () => {
  const viewer = (await fixtureQuery<PrincipalRow>(
    "insert into principals (id, workspace_id, kind, handle, display_name) values ($1, $2, 'human', 'space-viewer', 'Space Viewer') returning *",
    [ulid(), workspaceId],
  )).rows[0]!;
  await fixtureQuery(
    "insert into grants (id, workspace_id, subject, relation, object, granted_by) values ($1, $2, $3, 'viewer', $4, $5)",
    [ulid(), workspaceId, "principal:" + viewer.id, "space:" + workSpace, owner.id],
  );
  assert.deepEqual(await op("workspace.getAutomationPolicy", {}, viewer), { workspaceId, scheduledDispatchEnabled: true, canManage: false });
  assert.deepEqual(await op("workspace.getAutomationPolicy", {}), { workspaceId, scheduledDispatchEnabled: true, canManage: true });
  await assert.rejects(op("workspace.setAutomationPolicy", { scheduledDispatchEnabled: true }, viewer), forbidden);
});

test("memory workbench can count, correct, and retrieve expired history in a selected space", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Memory workbench" });
  const { memoryId, revision } = await op<{ memoryId: string; revision: number }>("memory.upsert", {
    kind: "fact", content: "Original observation", tags: ["work"], spaceId: space.id, sourceRefs: ["syno:manual:workbench"],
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

  const historical = { tags: ["work"], spaceId: space.id, status: "superseded" };
  const getMemories = (input: unknown) => op<{ memories: Array<{ memoryId: string; content: string }> }>("memory.list", input);
  assert.deepEqual((await getMemories(historical)).memories, []);
  const history = await getMemories({ ...historical, includeOutOfWindow: true });
  assert.deepEqual(history.memories.map((item) => [item.memoryId, item.content]), [[memoryId, "Corrected observation"]]);
  assert.deepEqual((await getMemories({ ...historical, spaceId: workSpace, includeOutOfWindow: true })).memories, []);
});

test("tag inheritance and policy apply to search, list, get, pack, and delegated writes", async () => {
  const create = (spaceId: string, scope?: string) => op<{ node: { id: string; tags: string[]; sensitivity: string } }>("node.create", {
    spaceId, title: "isolation needle", tags: scope ? [scope] : undefined, blocks: [{ type: "paragraph", text: "isolation needle" }],
  });
  const personal = (await create(personalSpace)).node;
  const work = (await create(workSpace)).node;
  const mixed = (await create(mixedSpace)).node;
  const explicit = (await create(personalSpace, "work")).node;
  assert.deepEqual([personal.tags, personal.sensitivity], [["personal"], "restricted"]);
  assert.deepEqual([work.tags, work.sensitivity], [["work"], "confidential"]);
  assert.deepEqual([mixed.tags, mixed.sensitivity], [["mixed"], "normal"]);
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
  await assert.rejects(op("node.updateProps", { nodeId: explicit.id, tags: [] }, agent), forbidden);
  assert.equal((await op<{ nodes: unknown[] }>("node.list", {})).nodes.length, 4);
  const scoped = await contract("/documents/search", { query: "isolation needle", actor_ref: "ext:agent:work-agent" }, agentPat.token);
  assert.equal(scoped.statusCode, 200, scoped.body);
  assert.deepEqual(scoped.json().data.items.map((hit: { ref: string }) => hit.ref).sort(), expected.map(ref));
  const badBot = await contract("/documents/get", { ref: ref(work.id), actor_ref: "syno:principal:" + ownerId }, agentPat.token);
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
  await op("workspace.setAutomationPolicy", { scheduledDispatchEnabled: false });
  await fixtureQuery("update automation_rules set next_run_at = now() - interval '1 minute' where id = $1", [existing.id]);
  const conflict = (error: unknown) => error instanceof AppError && error.code === "conflict";
  await assert.rejects(op("automation.create", rule), conflict);
  await assert.rejects(op("automation.update", { ruleId: existing.id, enabled: true }), conflict);
  assert.equal((await evaluateAutomationsForOutboxEvent(pool, registry, null)).matched, 0);
  await op("workspace.setAutomationPolicy", { scheduledDispatchEnabled: true });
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

test("V1 accepts its OAuth audience and isolates it from REST", async () => {
  const exchange = (resource: string) => app.inject({ method: "POST", url: "/api/auth/agent-token",
    headers: { authorization: "Bearer " + agentPat.token }, payload: { resource } });
  const audience = await exchange("http://localhost:8787/api/v1");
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
  const rows = await fixtureQuery("select id from nodes where title = $1", [args.title]);
  assert.equal(rows.rowCount, 1);
  assert.deepEqual((await contract("/documents/create", args)).json().data, first.json().data);
});

test("tag-based space discovery and explicit grant matrices handle visible descendants", async () => {
  const hidden = (await op<{ space: { id: string } }>("space.create", { name: "hidden matrix space", defaultTags: ["personal"] })).space.id;
  const create = async (spaceId: string, title: string, options: Record<string, unknown> = {}) =>
    (await op<{ node: { id: string } }>("node.create", { spaceId, title, ...options })).node.id;
  const invisibleParent = await create(personalSpace, "private ancestor");
  const child = await create(personalSpace, "visible scoped child", { parentId: invisibleParent, tags: ["work"] });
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

test("V1 updates to verified documents require L3 approval even at trust level four", async () => {
  const node = (await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, title: "verified contract target" })).node;
  const verified = await op<{ node: { revision: number } }>("node.setReviewState", { nodeId: node.id, reviewState: "verified" });
  const update = await contract("/documents/update", { ref: ref(node.id), idempotency_key: "verified-review",
    expected_version: verified.node.revision, title: "should await approval", markdown: "Updated body" }, agentPat.token);
  assert.equal(update.statusCode, 409, update.body);
  assert.equal(update.json().error.code, "approval_required");
  const row = await fixtureQuery("select title, revision from nodes where id = $1", [node.id]);
  assert.equal(row.rows[0]!.title, "verified contract target");
  assert.equal(Number(row.rows[0]!.revision), verified.node.revision);
  const proposalId = String(update.json().error.approval_ref).split(":").at(-1);
  assert.equal((await fixtureQuery("select risk_class from proposals where id = $1", [proposalId])).rows[0]!.risk_class, 3);
});

test("tag-restricted and delegated metadata reads hide private targets and redact stale source titles", async () => {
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
  const raw = await fixtureQuery("select review_state, stale_reason from nodes where id = $1", [dependent.id]);
  assert.equal(raw.rows[0]!.review_state, "stale");
  assert.match(raw.rows[0]!.stale_reason, new RegExp(hiddenTitle));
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
  await fixtureQuery(`insert into agent_tasks (id, workspace_id, assignee_agent_id, delegated_by_principal_id, node_id, space_id, title, instructions)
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
    (await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, parentId, tags: scope ? [scope] : undefined, title })).node.id;
  const root = await create("proposal parent");
  const hiddenChild = await create("private descendant title", root, "proposal-private");
  await op("agent.update", { agentId: agent.id, denyTags: ["proposal-private"] });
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
  await op("agent.update", { agentId: agent.id, denyTags: [] });
});

test("MCP task reads recheck narrowed agent tag policies for direct and delegated callers", async () => {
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
  await op("agent.update", { agentId: agent.id, allowTags: null });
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
    await op("agent.update", { agentId: agent.id, allowTags: ["work"] });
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
    await op("agent.update", { agentId: agent.id, allowTags: ["work"] });
  }
});

test("V1 search ranks the same window across pages with mixed trust tiers", async () => {
  const trusted = ulid();
  const term = "windowrankingfixture";
  await fixtureQuery(`insert into nodes (id,workspace_id,space_id,type,title,plain_text,sort_key,created_by,updated_by,review_state,updated_at)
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

test("inherited tags and collection numbering survive revision restoration and tag filtering", async () => {
  const { node: collection } = await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, type: "collection", title: "numbered records" });
  await op("collection.updateSchema", { collectionId: collection.id,
    fields: [{ id: "uid", name: "ID", type: "uniqueId", uniqueIdPrefix: "ID-" }],
  });
  const create = () => op<{ node: { id: string; tags: string[]; sensitivity: string } }>("record.create", { collectionId: collection.id, values: {} });
  const first = (await create()).node;
  await op("node.updateProps", { nodeId: first.id, tags: ["collection-private"] });
  await op("agent.update", { agentId: agent.id, denyTags: ["collection-private"] });
  const second = (await create()).node;
  assert.deepEqual([second.tags, second.sensitivity], [["work"], "confidential"]);
  const query = (recordId?: string) => op<{ rows: Array<{ id: string; props: { uid: string } }> }>("collection.query", { collectionId: collection.id, recordId }, agent);
  const list = await query();
  assert.deepEqual(list.rows.map(({ id, props }) => [id, props.uid]), [[second.id, "ID-2"]]);
  assert.deepEqual((await query(second.id)).rows, list.rows);
  await op("agent.update", { agentId: agent.id, denyTags: [] });
  const { node } = await op<{ node: { id: string } }>("node.create", { spaceId: workSpace, title: "restore inherited revision" });
  const snapshot = await op<{ revision: { id: string } }>("node.createRevision", { nodeId: node.id });
  await op("node.updateTitle", { nodeId: node.id, title: "changed title" });
  const restored = await op<{ node: { tags: string[]; sensitivity: string; revision: number } }>("node.restoreRevision", {
    nodeId: node.id, revisionId: snapshot.revision.id,
  });
  assert.deepEqual([restored.node.tags, restored.node.sensitivity, restored.node.revision], [["work"], "confidential", 3]);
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
    nodeId: source.id, expectedRevision: restored.node.revision, tags: ["personal"], sensitivity: "restricted",
  });
  await op("change.undo", { changeId: tagged.changeId });
  const after = await op<{ node: { tags: string[]; sensitivity: string; revision: number } }>("node.get", { nodeId: source.id });
  assert.deepEqual([after.node.tags, after.node.sensitivity, after.node.revision], [["work"], "confidential", tagged.node.revision + 1]);
  const stored = await fixtureQuery("select tags, sensitivity from nodes where id = $1", [source.id]);
  assert.deepEqual(stored.rows[0], { tags: [], sensitivity: null });

  const { session } = await op<{ session: { id: string } }>("session.create", { title: "tag undo" }, agent);
  const taggedInSession = await registry.execute("node.updateProps", { nodeId: source.id, tags: ["mixed"], sensitivity: "public" }, {
    ...context(owner), sessionId: session.id,
  }) as { node: { revision: number } };
  await op("session.undo", { sessionId: session.id });
  const read = await op<{ node: { tags: string[]; sensitivity: string; revision: number } }>("node.get", { nodeId: source.id });
  assert.deepEqual([read.node.tags, read.node.sensitivity, read.node.revision], [["work"], "confidential", taggedInSession.node.revision + 1]);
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
  await fixtureQuery("delete from grants where id = $1", [agentGrantId]);
  const expired = await contract("/documents/search", { ...search, cursor }, agentPat.token);
  assert.equal(expired.statusCode, 409, expired.body);
  assert.equal(expired.json().error.code, "cursor_expired");
  assert.equal((await download()).statusCode, 403);
  assert.ok([403, 404].includes((await contract("/documents/create", create, agentPat.token)).statusCode));
});

test("normalizes tag writes, counts inherited tags and renames tags across editable resources", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", {
    name: "多标签回归", defaultTags: [" #架构 ", "架构"], defaultSensitivity: "confidential",
  });
  type TagNode = { id: string; tags: string[]; ownTags: string[]; props: Record<string, unknown>; revision: number; sensitivity: string };
  const { node } = await op<{ node: TagNode }>("node.create", {
    spaceId: space.id, title: "tag normalization fixture", props: { tags: [" #架构 ", "##idea", " idea ", " 新　主题 ", " "] },
  });
  assert.deepEqual(node.ownTags, ["架构", "idea", "新 主题"]);
  assert.deepEqual(node.props.tags, node.ownTags);
  assert.equal(node.sensitivity, "confidential");
  const duplicate = await op<{ node: TagNode }>("node.duplicate", { nodeId: node.id });
  assert.deepEqual(duplicate.node.props.tags, node.ownTags);
  const cleared = await op<{ node: TagNode }>("node.updateProps", { nodeId: duplicate.node.id, props: { tags: null } });
  assert.deepEqual(cleared.node.tags, ["架构"]);
  assert.deepEqual(cleared.node.ownTags, []);
  assert.equal(cleared.node.props.tags, undefined);
  await assert.rejects(op("node.updateProps", { nodeId: node.id, props: { tags: ["control\ncharacter"] } }), { code: "bad_request" });
  const memory = await op<{ memoryId: string }>("memory.upsert", {
    spaceId: space.id, kind: "fact", content: "Tag count fixture", tags: ["架构"], sourceRefs: ["example.dev:capture:voice-9"],
  });
  const response = await contract("/tags/list", { query: "架", space_ref: spaceRef(space.id) });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().data, {
    tags: [{ tag: "架构", nodeCount: 2, memoryCount: 1, totalCount: 3, color: null }], colors: {},
  });
  const nodesOnly = await op("tag.list", { query: "架", spaceId: space.id, includeMemories: false });
  assert.deepEqual(nodesOnly, {
    tags: [{ tag: "架构", nodeCount: 2, memoryCount: 0, totalCount: 2, color: null }], colors: {},
  });
  const rename = await op("tag.rename", { fromTag: "#架构", toTag: "idea" });
  assert.deepEqual(rename, { fromTag: "架构", toTag: "idea", updatedSpaces: 1, updatedNodes: 1, updatedMemories: 1 });
  const next = await op<{ node: TagNode }>("node.get", { nodeId: node.id });
  assert.deepEqual(next.node.props.tags, ["idea", "新 主题"]);
  assert.deepEqual(next.node.tags, next.node.ownTags);
  assert.equal(next.node.revision, node.revision + 1);
  const inherited = await op<{ node: TagNode }>("node.get", { nodeId: duplicate.node.id });
  assert.deepEqual(inherited.node.tags, ["idea"]);
  assert.deepEqual(inherited.node.ownTags, []);
  const lookup = await contract("/memories/get", { memory_ref: "syno:memory:" + memory.memoryId, tags: ["idea"] });
  assert.equal(lookup.statusCode, 200, lookup.body);
  assert.equal(lookup.json().data.revision, 2);
  assert.deepEqual(await op("tag.rename", { fromTag: "idea", toTag: null }),
    { fromTag: "idea", toTag: null, updatedSpaces: 1, updatedNodes: 1, updatedMemories: 1 });
});

test("deny tags override allow tags for direct and delegated access, including event subscriptions", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "工作边界", defaultTags: ["工作"] });
  const title = "tag-policy-boundary-needle";
  const create = (tags: string[], label = title) => op<{ node: { id: string; tags: string[] } }>("node.create", {
    spaceId: space.id, title: label, tags,
  });
  const { node: sensitive } = await create(["idea", "隐私"]);
  await create(["idea"]);

  const { node: visible } = await create([], "Visible target");
  await op("node.setBlocks", { nodeId: sensitive.id, blocks: [{ type: "paragraph", content: [{ type: "text", text: "Visible target",
    marks: [{ type: "link", attrs: { href: "/p/" + visible.id } }] }] }] });
  await op("grant.create", { subject: "principal:" + agent.id, object: "workspace:" + workspaceId, relation: "viewer" });
  const { proposal } = await op<{ proposal: { id: string } }>("proposal.create", {
    title, changes: [{ op: "node.updateTitle", input: { nodeId: sensitive.id, title } }],
  });
  await fixtureQuery(`insert into agent_tasks (id,workspace_id,assignee_agent_id,delegated_by_principal_id,node_id,space_id,title,instructions)
    values ($1,$2,$3,$4,$5,$6,$7,$7)`, [ulid(), workspaceId, agent.id, ownerId, sensitive.id, space.id, title]);
  await op("agent.update", { agentId: agent.id, allowTags: ["工作"], denyTags: [] });
  assert.deepEqual(sensitive.tags, ["idea", "隐私", "工作"]);
  assert.ok(await op("node.get", { nodeId: sensitive.id }, agent));
  const links = await op<{ backlinks: Array<{ sourceNodeId: string }> }>("node.backlinks", { nodeId: visible.id }, agent);
  assert.ok(links.backlinks.some(({ sourceNodeId }) => sourceNodeId === sensitive.id));
  const page = await contract("/documents/search", { query: title, limit: 1, tags: ["工作", "idea"] }, agentPat.token);
  assert.equal(page.statusCode, 200, page.body);
  assert.ok(page.json().data.next_cursor);
  const subscription = await contract("/events/subscribe", { name: "tag-policy-boundary", tag_filter: ["工作"], idempotency_key: ulid() }, agentPat.token);
  assert.equal(subscription.statusCode, 200, subscription.body);
  const subscriptionRef = subscription.json().data.subscription_ref;
  const before = await contract("/events/read", { subscription_ref: subscriptionRef }, agentPat.token);
  assert.equal(before.statusCode, 200, before.body);
  assert.ok(before.json().data.events.some((event: { subject: string }) => event.subject === ref(sensitive.id)));
  try {
    await op("agent.update", { agentId: agent.id, denyTags: ["隐私"] });
    await assert.rejects(op("node.get", { nodeId: sensitive.id }, agent), forbidden);
    await assert.rejects(op("node.get", { nodeId: sensitive.id }, owner, agent), forbidden);
    assert.ok(await op("node.get", { nodeId: sensitive.id }));
    for (const [name, args] of [["search", { query: title }], ["node.query", { tags: ["工作", "idea"] }],
      ["node.list", { spaceId: space.id }], ["node.backlinks", { nodeId: visible.id }], ["context.pack", { spaceId: space.id, query: title }], ["change.list", {}],
      ["proposal.list", {}], ["agent.listTasks", {}]] as const) {
      for (const result of [await op(name, args, agent), await op(name, args, owner, agent)]) {
        assert.ok(!JSON.stringify(result).includes(sensitive.id), name);
      }
    }
    await assert.rejects(op("proposal.listReviews", { proposalId: proposal.id }, owner, agent), forbidden);
    const expired = await contract("/documents/search", { query: title, tags: ["工作", "idea"], cursor: page.json().data.next_cursor }, agentPat.token);
    assert.equal(expired.json().error.code, "cursor_expired");
    const renew = await contract("/events/subscribe", { name: "tag-policy-boundary", tag_filter: ["工作"], idempotency_key: ulid() }, agentPat.token);
    assert.equal(renew.statusCode, 200, renew.body);
    const after = await contract("/events/read", { subscription_ref: subscriptionRef }, agentPat.token);
    assert.equal(after.statusCode, 200, after.body);
    assert.ok(after.json().data.events.length > 0);
    assert.ok(after.json().data.events.every((event: { subject: string }) => event.subject !== ref(sensitive.id)));
  } finally {
    await op("agent.update", { agentId: agent.id, allowTags: ["work"], denyTags: [] });
  }
});

test("document mutation replays require the original destination and target to remain editable", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Replay permissions", defaultTags: ["work"] });
  const make = (title: string) => op<{ node: { id: string; revision: number } }>("node.create", { spaceId: space.id, title });
  const { node: parent } = await make("Replay parent");
  const { node: target } = await make("Replay update target");
  const grant = await fixtureQuery<{ id: string }>(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
    values ($1,$2,$3,'editor',$4,$5) returning id`, [ulid(), workspaceId, "principal:" + agent.id, "space:" + space.id, ownerId]);
  const grantId = grant.rows[0]!.id;
  const commands = [
    ["/documents/create", { space_ref: spaceRef(space.id), title: "Replay root creation", idempotency_key: ulid() }, 200],
    ["/documents/create", { parent_ref: ref(parent.id), title: "Replay creation", idempotency_key: ulid() }, 200],
    ["/documents/update", { ref: ref(target.id), title: "Replay updated", expected_version: target.revision, idempotency_key: ulid() }, 200],
    ["/documents/delete", { ref: ref(target.id), expected_version: target.revision + 1, idempotency_key: ulid() }, 409],
  ] as const;
  for (const [path, args, status] of commands) {
    const first = await contract(path, args, agentPat.token);
    assert.equal(first.statusCode, status, first.body);
    assert.equal((await contract(path, args, agentPat.token)).statusCode, status);
  }
  await fixtureQuery("delete from grants where id = $1", [grantId]);
  for (const [path, args] of commands) {
    const replay = await contract(path, args, agentPat.token);
    assert.equal(replay.statusCode, 403, replay.body);
  }
});

test("audit, inbox, and delegated widgets hide restricted data after a tag is removed", async () => {
  const { node } = await op<{ node: { id: string } }>("node.create", {
    spaceId: workSpace, title: "Visible after retagging", props: { tags: ["audit-private"], confidential: "old private metadata" },
  });
  const { node: hidden } = await op<{ node: { id: string } }>("node.create", {
    spaceId: workSpace, title: "Still hidden", tags: ["audit-private"],
  });
  const { proposal } = await op<{ proposal: { id: string } }>("proposal.create", {
    changes: [{ op: "node.updateTitle", input: { nodeId: hidden.id, title: "Hidden proposal" } }],
  });
  const { app: widget } = await op<{ app: { id: string } }>("mcpApp.register", {
    name: "Tag policy widget", serverUrl: "builtin://syno", uiResourceUri: "ui://syno/kpi",
  });
  await op("agent.update", { agentId: agent.id, denyTags: ["audit-private"] });
  try {
    const { changeId } = await op<{ changeId: string }>("node.updateProps", {
      nodeId: node.id, props: { tags: null, confidential: null },
    });
    assert.ok(await op("node.get", { nodeId: node.id }, agent));
    const human = await op<{ changes: Array<{ id: string; payload: { beforeTags?: string[] } }> }>("change.list", { nodeId: node.id });
    assert.deepEqual(human.changes.find((change) => change.id === changeId)?.payload.beforeTags, ["audit-private", "work"]);
    const { changes } = await op<{ changes: Array<{ id: string }> }>("change.list", {}, agent);
    assert.ok(changes.every((change) => change.id !== changeId));
    const { proposals } = await op<{ proposals: Array<{ id: string }> }>("proposal.list", { status: "open", limit: 100 }, owner, agent);
    assert.ok(proposals.every(({ id }) => id !== proposal.id));
    const { counts } = await op<{ counts: { proposals: number } }>("inbox.summary", {}, owner, agent);
    assert.equal(counts.proposals, proposals.length);
    const { html } = await op<{ html: string }>("mcpApp.fetchUi", { appId: widget.id }, owner, agent);
    const { total } = await op<{ total: number }>("node.query", {}, owner, agent);
    assert.ok(html.includes('<div class="label">可见节点总数</div><div class="value">' + total + '</div>'));
    assert.ok(html.includes('<div class="label">待审批提案</div><div class="value">' + proposals.length + '</div>'));
  } finally {
    await op("agent.update", { agentId: agent.id, denyTags: [] });
  }
});
