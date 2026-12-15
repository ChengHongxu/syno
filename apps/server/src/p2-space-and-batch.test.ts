import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import pg from "pg";
import { migrate, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { OperationRegistry, verifyAuditChain, type NodeMetaView, type SpaceView } from "@syno/operations";
import { ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";
import { queryFixture } from "./test-fixtures.js";

function databaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const env = readFileSync(new URL("../../../.env", import.meta.url), "utf8");
    return /^DATABASE_URL=(.*)$/m.exec(env)?.[1]?.trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return undefined;
  }
}

const baseUrl = databaseUrl();
const skip = baseUrl ? false : "Set DATABASE_URL or configure the repository .env";
const dbName = `syno_test_p2_contracts_${ulid().toLowerCase()}`;
const registry = new OperationRegistry();
let admin: pg.Client | undefined;
let dbCreated = false;
let pool: pg.Pool;
let appPool: pg.Pool | undefined;
let owner: PrincipalRow;
let otherOwner: PrincipalRow;
let scoped: PrincipalRow;
const workspaceId = ulid();
const otherWorkspaceId = ulid();
const firstSpaceId = ulid();
const secondSpaceId = ulid();
const otherSpaceId = ulid();

function fixture<T extends pg.QueryResultRow>(sql: string, params?: unknown[]) {
  return queryFixture<T>(pool, sql, params);
}

async function principal(id: string) {
  return (await fixture<PrincipalRow>("select * from principals where id = $1", [id])).rows[0]!;
}

async function op<T = unknown>(name: string, input: unknown, actor = owner, actByPrincipal?: PrincipalRow, sessionId: string | null = null): Promise<T> {
  return await registry.execute(name, input, {
    principal: actor, actByPrincipal, pool: appPool ?? pool, traceId: ulid(), credentialId: null, sessionId, audit: { audited: false },
  }) as T;
}

async function listSpaces(includeArchived = false, actor = owner) {
  return (await op<{ spaces: SpaceView[] }>("space.list", { includeArchived }, actor)).spaces;
}

async function createNode(input: { title: string; spaceId?: string; parentId?: string; tags?: string[] }, actor = owner) {
  return (await op<{ node: NodeMetaView }>("node.create", {
    type: "doc", blocks: [{ type: "paragraph", text: "正文不随批量查询返回" }], ...input,
  }, actor)).node.id;
}

async function createAgent(handle: string, spaceId: string, denyTags?: string[]) {
  const { agent } = await op<{ agent: { id: string } }>("agent.create", {
    handle, displayName: handle, initialRelation: "editor", spaceIds: [spaceId], denyTags,
  });
  return principal(agent.id);
}

async function grant(actor: PrincipalRow, object: string, relation = "viewer") {
  await op("grant.create", { subject: `principal:${actor.id}`, object, relation });
}

before(async () => {
  if (!baseUrl) return;
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = "/postgres";
  const testUrl = new URL(baseUrl);
  testUrl.pathname = `/${dbName}`;
  admin = new pg.Client({ connectionString: adminUrl.href });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  dbCreated = true;
  await migrate(testUrl.href, () => {});
  pool = new pg.Pool({ connectionString: testUrl.href });
  if (process.env.SYNO_RLS_TEST_APP_URL) {
    const appUrl = new URL(process.env.SYNO_RLS_TEST_APP_URL);
    appUrl.pathname = `/${dbName}`;
    appPool = new pg.Pool({ connectionString: appUrl.href });
  }
  await fixture("insert into workspaces (id, slug, name) values ($1,$1,'测试工作区'), ($2,$2,'另一个工作区')", [workspaceId, otherWorkspaceId]);
  const seeded = await fixture<PrincipalRow>(
    `insert into principals (id, workspace_id, kind, handle, display_name)
     values ($1,$4,'human','owner','Owner'), ($2,$5,'human','owner','Other owner'), ($3,$4,'human','scoped','Scoped')
     returning *`, [ulid(), ulid(), ulid(), workspaceId, otherWorkspaceId],
  );
  [owner, otherOwner, scoped] = seeded.rows as [PrincipalRow, PrincipalRow, PrincipalRow];
  await fixture(
    `insert into spaces (id, workspace_id, name, sort_key, created_by)
     values ($1,$4,'原有空间','V',$6), ($2,$4,'独立空间','k',$6), ($3,$5,'跨租户空间','V',$7)`,
    [firstSpaceId, secondSpaceId, otherSpaceId, workspaceId, otherWorkspaceId, owner.id, otherOwner.id],
  );
  await fixture(
    `insert into grants (id, workspace_id, subject, relation, object, granted_by) values
     ($1,$4,'principal:'||$6,'owner','workspace:'||$4,$6),
     ($2,$5,'principal:'||$7,'owner','workspace:'||$5,$7),
     ($3,$4,'principal:'||$8,'viewer','space:'||$9,$6)`,
    [ulid(), ulid(), ulid(), workspaceId, otherWorkspaceId, owner.id, otherOwner.id, scoped.id, firstSpaceId],
  );
});

after(async () => {
  await appPool?.end();
  await pool?.end();
  if (dbCreated) await admin!.query(`drop database ${dbName} with (force)`);
  await admin?.end();
});

test("0037 supports existing inserts, and space metadata and workspace renames are audited", { skip }, async () => {
  const columns = await fixture<{ column_name: string; data_type: string; is_nullable: string }>(
    `select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'spaces' and column_name in ('icon','archived_at','deleted_at')
      order by column_name`,
  );
  assert.deepEqual(columns.rows, [
    { column_name: "archived_at", data_type: "timestamp with time zone", is_nullable: "YES" },
    { column_name: "deleted_at", data_type: "timestamp with time zone", is_nullable: "YES" },
    { column_name: "icon", data_type: "text", is_nullable: "YES" },
  ]);
  assert.equal((await listSpaces())[0]?.icon, null);
  assert.equal((await listSpaces())[0]?.archivedAt, null);
  const { space } = await op<{ space: SpaceView }>("space.create", { name: "新空间", icon: "🗂️" });
  assert.equal(space.icon, "🗂️");
  const { space: edited } = await op<{ space: SpaceView }>("space.update", {
    spaceId: space.id, name: "新名称", icon: null, sortKey: "1V", defaultTags: ["work"], defaultSensitivity: "confidential",
  });
  assert.deepEqual(edited, { ...space, name: "新名称", icon: null, sortKey: "1V", defaultTags: ["work"], defaultSensitivity: "confidential" });
  assert.equal((await listSpaces())[0]?.id, space.id);
  const spaceChanges = await fixture<{ inverse: unknown }>(
    "select inverse from changes where op = 'space.update' and payload->>'spaceId' = $1", [space.id],
  );
  assert.equal(spaceChanges.rows[0]?.inverse, null);
  await op("space.delete", { spaceId: space.id });

  const initial = await op<{ id: string; slug: string; name: string; createdAt: string }>("workspace.get", {}, scoped);
  assert.equal(initial.id, workspaceId);
  assert.ok(Number.isFinite(Date.parse(initial.createdAt)));
  await assert.rejects(op("workspace.update", { name: "未经授权" }, scoped), { code: "forbidden" });
  assert.deepEqual(await op("workspace.update", { name: "新工作区名" }), { ...initial, name: "新工作区名" });
  assert.deepEqual(await op("workspace.get", {}), { ...initial, name: "新工作区名" });
  const workspaceChanges = await fixture<{ inverse: unknown }>("select inverse from changes where op = 'workspace.update'");
  assert.equal(workspaceChanges.rows[0]?.inverse, null);
});

test("archive, trash and restore are owner-only and serialize the last-active-space guard", { skip }, async () => {
  await assert.rejects(op("space.archive", { spaceId: firstSpaceId }, scoped), { code: "forbidden" });
  const attempts = await Promise.allSettled([
    op("space.archive", { spaceId: firstSpaceId }),
    op("space.delete", { spaceId: secondSpaceId }),
  ]);
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = attempts.find((result): result is PromiseRejectedResult => result.status === "rejected");
  assert.equal(rejected?.reason.code, "bad_request");
  const [active] = await listSpaces();
  assert.deepEqual((await listSpaces()).map(({ id }) => id), [active!.id]);
  await assert.rejects(op("space.archive", { spaceId: active!.id }), { code: "bad_request" });
  await assert.rejects(op("space.delete", { spaceId: active!.id }), { code: "bad_request" });
  await op("space.restore", { spaceId: active!.id === firstSpaceId ? secondSpaceId : firstSpaceId });
  assert.deepEqual((await listSpaces()).map(({ id }) => id), [firstSpaceId, secondSpaceId]);

  const { space: archived } = await op<{ space: SpaceView }>("space.archive", { spaceId: secondSpaceId });
  assert.ok(archived.archivedAt);
  assert.deepEqual((await listSpaces()).map(({ id }) => id), [firstSpaceId]);
  assert.deepEqual((await listSpaces(true)).map(({ id }) => id), [firstSpaceId, secondSpaceId]);
  await op("space.delete", { spaceId: secondSpaceId });
  assert.deepEqual((await listSpaces(true)).map(({ id }) => id), [firstSpaceId]);
  const audit = await fixture<{ risk_class: number; inverse: unknown }>(
    "select risk_class, inverse from changes where op = 'space.delete' and payload->>'spaceId' = $1 order by seq desc limit 1",
    [secondSpaceId],
  );
  assert.deepEqual(audit.rows[0], { risk_class: 3, inverse: null });
  const { space: restored } = await op<{ space: SpaceView }>("space.restore", { spaceId: secondSpaceId });
  assert.equal(restored.archivedAt, archived.archivedAt);
  await op("space.restore", { spaceId: secondSpaceId });
  assert.equal((await listSpaces()).length, 2);
});

test("deleted spaces hide their nodes from reads and search and block writes until restored", { skip }, async () => {
  const { space } = await op<{ space: SpaceView }>("space.create", { name: "Deleted space" });
  const parentId = await createNode({ title: "Parent", spaceId: space.id });
  const childId = await createNode({ title: "Lifecycleprobe child", parentId, tags: ["lifecycleprobe"] });
  const liveId = await createNode({ title: "Lifecycleprobe live", spaceId: firstSpaceId, tags: ["lifecycleprobe"] });
  await grant(scoped, `node:${childId}`);
  const search = async (input: { query: string; tags?: string[] }, actor = owner) =>
    (await op<{ hits: { nodeId: string }[] }>("search", { ...input, mode: "keyword" }, actor)).hits.map(({ nodeId }) => nodeId).sort();
  const keyword = { query: "lifecycleprobe" };
  const tagOnly = { query: "", tags: ["lifecycleprobe"] };
  const both = [childId, liveId].sort();
  assert.deepEqual(await search(keyword), both);
  assert.deepEqual(await search(keyword, scoped), both);
  assert.deepEqual(await search(tagOnly), both);

  await op("space.delete", { spaceId: space.id });
  await assert.rejects(op("node.get", { nodeId: childId }), { code: "not_found" });
  await assert.rejects(op("node.create", { spaceId: space.id, title: "Root" }), { code: "not_found" });
  await assert.rejects(op("node.create", { parentId, title: "Nested" }), { code: "not_found" });
  await assert.rejects(op("node.move", { nodeId: liveId, spaceId: space.id }), { code: "not_found" });
  await assert.rejects(op("node.move", { nodeId: liveId, spaceId: space.id, parentId }), { code: "not_found" });
  await assert.rejects(op("node.move", { nodeId: childId, spaceId: firstSpaceId }), { code: "not_found" });
  await assert.rejects(op("node.updateTitle", { nodeId: childId, title: "Blocked" }), { code: "not_found" });
  assert.deepEqual(await search(keyword), [liveId]);
  assert.deepEqual(await search(keyword, scoped), [liveId]);
  assert.deepEqual(await search(tagOnly), [liveId]);
  const { nodes } = await op<{ nodes: NodeMetaView[] }>("node.list", {});
  assert.ok(!nodes.some(({ id }) => id === parentId || id === childId));
  await assert.rejects(op("node.list", { spaceId: space.id }), { code: "not_found" });
  await assert.rejects(op("node.list", { parentId }), { code: "not_found" });
  assert.deepEqual(await op("node.getBatch", { nodeIds: [parentId, childId], includeAncestors: true }), {
    nodes: [], ancestorsByNodeId: {},
  });
  await assert.rejects(op("space.restore", { spaceId: space.id }, scoped), { code: "forbidden" });
  await op("space.restore", { spaceId: space.id });
  assert.deepEqual(await search(keyword), both);
  const restored = await op<BatchResult>("node.getBatch", { nodeIds: [childId], includeAncestors: true });
  assert.deepEqual(restored.ancestorsByNodeId?.[childId]?.map(({ id }) => id), [parentId]);
  await op("space.delete", { spaceId: space.id });
});

test("session undo skips removing the only active space and still removes other empty spaces", { skip }, async () => {
  const { agent } = await op<{ agent: { id: string } }>("agent.create", {
    handle: "undo-agent", displayName: "Undo agent", initialRelation: "editor", trustLevel: 3,
  });
  const actor = await principal(agent.id);
  async function createSessionSpace() {
    const { session } = await op<{ session: { id: string } }>("session.create", { title: "Create an empty space" }, actor);
    const { space } = await op<{ space: SpaceView }>("space.create", { name: "Empty" }, actor, undefined, session.id);
    return { spaceId: space.id, sessionId: session.id };
  }
  const { spaceId, sessionId } = await createSessionSpace();
  await op("space.archive", { spaceId: firstSpaceId });
  await op("space.archive", { spaceId: secondSpaceId });
  assert.deepEqual(await op("session.undo", { sessionId }), { sessionId, reverted: 0, skipped: 1 });
  assert.deepEqual((await listSpaces()).map(({ id }) => id), [spaceId]);

  await op("space.restore", { spaceId: firstSpaceId });
  await op("space.restore", { spaceId: secondSpaceId });
  await op("space.delete", { spaceId });
  const removable = await createSessionSpace();
  assert.deepEqual(await op("session.undo", { sessionId: removable.sessionId }), {
    sessionId: removable.sessionId, reverted: 1, skipped: 0,
  });
  assert.equal((await fixture("select 1 from spaces where id = $1", [removable.spaceId])).rowCount, 0);
});

test("member invitation projects workspace roles, and concurrent suspension preserves an active human owner", { skip }, async () => {
  type Invited = { principal: { id: string; status: string; email: string | null } };
  const { principal: member } = await op<Invited>("principal.invite", {
    displayName: "成员", handle: "new-member", email: "invite@example.com", role: "approver",
  });
  assert.equal(member.status, "active");
  assert.equal(member.email, "invite@example.com");
  const permissions = await fixture<{ object_type: string; has_approver: boolean }>(
    `select object_type, has_approver from principal_effective_access
      where principal_id = $1 and object_id in ($2, $3) order by object_type`, [member.id, workspaceId, firstSpaceId],
  );
  assert.deepEqual(permissions.rows, [
    { object_type: "space", has_approver: true }, { object_type: "workspace", has_approver: true },
  ]);
  const invite = { displayName: "另一个成员", handle: "second-owner" };
  const { principal: second } = await op<Invited>("principal.invite", invite);
  const secondOwner = await principal(second.id);
  const defaultRole = await fixture<{ relation: string }>("select relation from grants where subject = 'principal:' || $1", [second.id]);
  assert.equal(defaultRole.rows[0]?.relation, "viewer");
  await assert.rejects(op("principal.invite", invite), { code: "conflict" });
  await assert.rejects(op("principal.invite", { ...invite, handle: "forbidden" }, scoped), { code: "forbidden" });
  await assert.rejects(op("principal.setStatus", { principalId: owner.id, status: "suspended" }), { code: "bad_request" });
  await assert.rejects(op("principal.setStatus", { principalId: otherOwner.id, status: "suspended" }), { code: "not_found" });
  await op("principal.setStatus", { principalId: member.id, status: "suspended" });
  await assert.rejects(op("workspace.get", {}, await principal(member.id)), { code: "forbidden" });
  await op("principal.setStatus", { principalId: member.id, status: "active" });
  assert.equal((await principal(member.id)).status, "active");
  const audit = await fixture<{ inverse: unknown }>(
    "select inverse from changes where op = 'principal.setStatus' and payload->>'principalId' = $1 order by seq desc limit 1", [member.id],
  );
  assert.equal(audit.rows[0]?.inverse, null);

  await grant(secondOwner, `workspace:${workspaceId}`, "owner");
  const suspensions = await Promise.allSettled([
    op("principal.setStatus", { principalId: second.id, status: "suspended" }),
    op("principal.setStatus", { principalId: owner.id, status: "suspended" }, secondOwner),
  ]);
  assert.equal(suspensions.filter(({ status }) => status === "fulfilled").length, 1);
  if (suspensions[1]?.status === "fulfilled") {
    await op("principal.setStatus", { principalId: owner.id, status: "active" }, secondOwner);
  } else {
    await op("principal.setStatus", { principalId: second.id, status: "active" });
  }

  const races = await Promise.allSettled([
    op("principal.setStatus", { principalId: second.id, status: "suspended" }),
    op("grant.revoke", { subject: `principal:${owner.id}`, object: `workspace:${workspaceId}`, relation: "owner" }, secondOwner),
  ]);
  assert.equal(races.filter(({ status }) => status === "fulfilled").length, 1);
  if (races[1]?.status === "fulfilled") {
    await op("grant.create", { subject: `principal:${owner.id}`, object: `workspace:${workspaceId}`, relation: "owner" }, secondOwner);
  }
});

test("owners provision a member's initial password and suspension invalidates cached HTTP sessions", { skip }, async (t) => {
  const workerSetting = process.env.SYNO_DISABLE_INPROCESS_WORKER;
  process.env.SYNO_DISABLE_INPROCESS_WORKER = "true";
  const cfg = loadConfig({ DATABASE_URL: baseUrl, PUBLIC_BASE_URL: "http://localhost:8787" });
  const { app } = buildServer(cfg, appPool ?? pool, registry);
  t.after(() => app.close());
  if (workerSetting === undefined) delete process.env.SYNO_DISABLE_INPROCESS_WORKER;
  else process.env.SYNO_DISABLE_INPROCESS_WORKER = workerSetting;

  async function bearer(principalId: string) {
    const { token, hash } = mintToken();
    await fixture("insert into credentials (id, principal_id, kind, label, token_hash) values ($1,$2,'pat','test',$3)", [ulid(), principalId, hash]);
    return { authorization: `Bearer ${token}` };
  }
  const adminHeaders = await bearer(owner.id);
  const scopedHeaders = await bearer(scoped.id);
  const { principal: member } = await op<{ principal: { id: string } }>("principal.invite", {
    displayName: "Local member", handle: "local-member", role: "editor",
  });
  const endpoint = `/api/auth/members/${member.id}/password`;
  const { token: password } = mintToken();
  const payload = { email: "LOCAL.MEMBER@example.com", password };
  assert.equal((await app.inject({ method: "POST", url: endpoint, payload })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: endpoint, headers: scopedHeaders, payload })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: `/api/auth/members/${otherOwner.id}/password`, headers: adminHeaders, payload })).statusCode, 404);
  const provisionExisting = () => app.inject({
    method: "POST", url: `/api/auth/members/${scoped.id}/password`, headers: adminHeaders, payload,
  });
  const patOnly = await provisionExisting();
  assert.equal(patOnly.statusCode, 409, patOnly.body);
  assert.equal(patOnly.json().error.code, "conflict");

  const exchanged = await app.inject({ method: "POST", url: "/api/auth/pat-session", headers: scopedHeaders });
  assert.equal(exchanged.statusCode, 200, exchanged.body);
  await op("principal.setStatus", { principalId: scoped.id, status: "suspended" });
  await fixture("update credentials set revoked_at = now() where principal_id = $1", [scoped.id]);
  await op("principal.setStatus", { principalId: scoped.id, status: "active" });
  const pastSession = await provisionExisting();
  assert.equal(pastSession.statusCode, 409, pastSession.body);
  assert.equal(pastSession.json().error.code, "conflict");
  assert.equal((await principal(scoped.id)).email, null);

  assert.equal((await app.inject({ method: "POST", url: endpoint, headers: adminHeaders, payload: { ...payload, email: "invite@example.com" } })).statusCode, 409);
  const provisioned = await app.inject({ method: "POST", url: endpoint, headers: adminHeaders, payload });
  assert.equal(provisioned.statusCode, 200, provisioned.body);
  assert.deepEqual(provisioned.json(), { ok: true, email: "local.member@example.com" });
  assert.equal((await app.inject({ method: "POST", url: endpoint, headers: adminHeaders, payload })).statusCode, 409);
  const changes = await fixture<{ payload: unknown }>("select payload from changes where op = 'auth.setMemberPassword'");
  assert.deepEqual(changes.rows, [{ payload: { principalId: member.id } }]);

  const login = () => app.inject({ method: "POST", url: "/api/auth/login", payload });
  const loggedIn = await login();
  assert.equal(loggedIn.statusCode, 200, loggedIn.body);
  assert.equal(loggedIn.json().principal.id, member.id);
  const headers = { cookie: String(loggedIn.headers["set-cookie"]).split(";")[0]! };
  const memberPat = await bearer(member.id);
  const whoami = (auth: typeof headers | typeof memberPat) => app.inject({ method: "POST", url: "/api/ops/principal.whoami", headers: auth });
  assert.equal((await whoami(headers)).statusCode, 200);
  assert.equal((await whoami(memberPat)).statusCode, 200);

  const setStatus = (status: string) => app.inject({
    method: "POST", url: "/api/ops/principal.setStatus", headers: adminHeaders, payload: { principalId: member.id, status },
  });
  const suspended = await setStatus("suspended");
  assert.equal(suspended.statusCode, 200, suspended.body);
  const write = await app.inject({ method: "POST", url: "/api/ops/node.create", headers, payload: { spaceId: firstSpaceId, title: "Blocked" } });
  assert.equal(write.statusCode, 401, write.body);
  assert.equal((await whoami(memberPat)).statusCode, 401);
  assert.equal((await fixture("select 1 from human_sessions where principal_id = $1 and revoked_at is not null", [member.id])).rowCount, 1);
  assert.equal((await login()).statusCode, 401);
  assert.equal((await setStatus("active")).statusCode, 200);
  assert.equal((await whoami(headers)).statusCode, 401);
  assert.equal((await login()).statusCode, 200);
});

interface BatchResult {
  nodes: NodeMetaView[];
  ancestorsByNodeId?: Record<string, NodeMetaView[]>;
}

test("node.getBatch filters tenants, live ACLs and tag policies with root-to-parent metadata only", { skip }, async () => {
  const root = await createNode({ title: "Root", spaceId: secondSpaceId });
  const parent = await createNode({ title: "Private parent", parentId: root, tags: ["private"] });
  const leaf = await createNode({ title: "Leaf", parentId: parent });
  const first = await createNode({ title: "Other branch", spaceId: firstSpaceId });
  const removed = await createNode({ title: "Deleted", spaceId: firstSpaceId });
  await op("node.delete", { nodeId: removed });
  const other = await createNode({ title: "Other tenant", spaceId: otherSpaceId }, otherOwner);
  await grant(scoped, `node:${leaf}`);
  const requested = { nodeIds: [leaf, first, leaf, other, removed, ulid(), root], includeAncestors: true };
  const viewer = await op<BatchResult>("node.getBatch", requested, scoped);
  assert.deepEqual(viewer.nodes.map(({ id }) => id), [leaf, first]);
  assert.deepEqual(viewer.ancestorsByNodeId, { [leaf]: [], [first]: [] });

  const visible = await op<BatchResult>("node.getBatch", requested);
  assert.deepEqual(visible.nodes.map(({ id }) => id), [leaf, first, root]);
  assert.deepEqual(visible.ancestorsByNodeId?.[leaf]?.map(({ id }) => id), [root, parent]);
  assert.ok(!JSON.stringify(visible).includes("正文不随批量查询返回"));
  assert.ok(visible.nodes.every((node) => !("doc" in node)));
  const agent = await createAgent("tagged-agent", secondSpaceId, ["private"]);
  const agentResult = await op<BatchResult>("node.getBatch", { nodeIds: [leaf, root, parent], includeAncestors: true }, agent);
  assert.deepEqual(agentResult.nodes.map(({ id }) => id), [leaf, root]);
  assert.deepEqual(agentResult.ancestorsByNodeId?.[leaf]?.map(({ id }) => id), [root]);
  const delegated = await op<BatchResult>("node.getBatch", requested, agent, scoped);
  assert.deepEqual(delegated.nodes.map(({ id }) => id), [leaf]);
  assert.deepEqual(delegated.ancestorsByNodeId, { [leaf]: [] });

  // Prove a formerly valid workspace projection cannot leak unrelated data.
  const { principal: projected } = await op<{ principal: { id: string } }>("principal.invite", {
    handle: "projected", displayName: "Projected viewer",
  });
  const projectedActor = await principal(projected.id);
  const full = await op<BatchResult>("node.getBatch", { nodeIds: [parent] }, projectedActor);
  assert.deepEqual(full.nodes.map(({ id }) => id), [parent]);
  assert.ok(!("ancestorsByNodeId" in full));
  await grant(projectedActor, `space:${firstSpaceId}`);
  await op("grant.revoke", { subject: `principal:${projected.id}`, object: `workspace:${workspaceId}` });
  assert.ok((await fixture("select 1 from principal_effective_access where principal_id = $1 and object_type = 'workspace'", [projected.id])).rowCount);
  const stale = await op<BatchResult>("node.getBatch", { nodeIds: [first, parent] }, projectedActor);
  assert.deepEqual(stale.nodes.map(({ id }) => id), [first]);
  assert.deepEqual(await op("node.getBatch", { nodeIds: [], includeAncestors: true }), { nodes: [], ancestorsByNodeId: {} });

  const deepPath = [root, parent, leaf];
  while (deepPath.length < 18) {
    deepPath.push(await createNode({ title: `Depth ${deepPath.length}`, parentId: deepPath.at(-1) }));
  }
  const deepest = deepPath.at(-1)!;
  const deep = await op<BatchResult>("node.getBatch", { nodeIds: [deepest], includeAncestors: true });
  assert.deepEqual(deep.ancestorsByNodeId?.[deepest]?.map(({ id }) => id), deepPath.slice(0, -1));
});

test("retry uses normal dispatch authorization and commits the queue and acknowledgement together", { skip }, async () => {
  const agent = await createAgent("retry-agent", secondSpaceId);
  const nodeId = await createNode({ title: "Retry target", spaceId: secondSpaceId });
  async function newSession(node?: string, fail = true) {
    const { session } = await op<{ session: { id: string } }>("session.create", { title: "导入任务" }, agent);
    if (fail) await op("session.fail", { sessionId: session.id, errorMessage: "输入列缺失", nodeId: node }, agent);
    return session.id;
  }
  async function ack(sessionId: string) {
    return (await fixture<{ acknowledged_at: Date | null; acknowledged_by: string | null }>(
      "select acknowledged_at, acknowledged_by from agent_sessions where id = $1", [sessionId],
    )).rows[0]!;
  }

  const sessionId = await newSession(nodeId);
  const queuedBefore = (await fixture("select id from agent_tasks")).rowCount;
  await assert.rejects(op("inbox.retryFailedSession", { sessionId }, scoped), { code: "not_found" });
  await assert.rejects(op("inbox.retryFailedSession", { sessionId }, otherOwner), { code: "not_found" });
  await assert.rejects(op("inbox.retryFailedSession", { sessionId }, agent), { code: "forbidden" });
  await assert.rejects(op("inbox.retryFailedSession", { sessionId: await newSession(undefined, false) }), { code: "not_found" });
  await op("agent.update", { agentId: agent.id, status: "suspended" });
  await assert.rejects(op("inbox.retryFailedSession", { sessionId }), { code: "bad_request" });
  await op("agent.update", { agentId: agent.id, status: "active", denyTags: ["private"] });
  await op("node.updateProps", { nodeId, tags: ["private"] });
  await assert.rejects(op("inbox.retryFailedSession", { sessionId }), { code: "forbidden" });
  assert.equal((await ack(sessionId)).acknowledged_at, null);
  assert.equal((await fixture("select id from agent_tasks")).rowCount, queuedBefore);

  await op("node.updateProps", { nodeId, tags: [] });
  await grant(scoped, `node:${nodeId}`);
  await fixture("alter table agent_sessions add constraint enforce_unacknowledged check (acknowledged_at is null) not valid");
  try {
    await assert.rejects(op("inbox.retryFailedSession", { sessionId }, scoped), { code: "23514" });
    assert.equal((await fixture("select id from agent_tasks")).rowCount, queuedBefore);
  } finally {
    await fixture("alter table agent_sessions drop constraint enforce_unacknowledged");
  }
  type RetryResult = { taskId: string; sessionId: string };
  const retries = await Promise.allSettled([
    op<RetryResult>("inbox.retryFailedSession", { sessionId }, scoped),
    op<RetryResult>("inbox.retryFailedSession", { sessionId }, scoped),
  ]);
  const successful = retries.filter((result): result is PromiseFulfilledResult<RetryResult> => result.status === "fulfilled");
  assert.equal(successful.length, 1);
  const duplicate = retries.find((result): result is PromiseRejectedResult => result.status === "rejected");
  assert.equal(duplicate?.reason.code, "conflict", duplicate?.reason.message);
  const retry = successful[0]!.value;
  assert.equal(retry.sessionId, sessionId);
  const queued = await fixture<{ node_id: string; space_id: string; assignee_agent_id: string; status: string; instructions: string }>(
    "select node_id, space_id, assignee_agent_id, status, instructions from agent_tasks where id = $1", [retry.taskId],
  );
  assert.deepEqual(queued.rows[0], {
    node_id: nodeId, space_id: secondSpaceId, assignee_agent_id: agent.id, status: "queued",
    instructions: "请复查任务「导入任务」。上次失败原因：输入列缺失。请检查原因并重新执行适用的步骤。",
  });
  const acked = await ack(sessionId);
  assert.ok(acked.acknowledged_at);
  assert.equal(acked.acknowledged_by, scoped.id);
  const audits = await fixture<{ op: string }>("select op from changes where payload->>'taskId' = $1 order by seq", [retry.taskId]);
  assert.deepEqual(audits.rows.map(({ op }) => op), ["agent.dispatchTask", "inbox.retryFailedSession"]);

  const spaceOnly = await newSession();
  const { taskId: original } = await op<{ taskId: string }>("agent.dispatchTask", {
    agentId: agent.id, instruction: "仅空间任务", spaceId: secondSpaceId, scopeRelation: "editor",
  });
  await op("agent.updateTask", { taskId: original, status: "failed", sessionId: spaceOnly }, agent);
  const custom = await op<{ taskId: string }>("inbox.retryFailedSession", { sessionId: spaceOnly, instruction: "只检查列名" });
  assert.deepEqual((await fixture("select node_id, space_id, title, instructions, scope_grant->>'relation' as relation from agent_tasks where id = $1", [custom.taskId])).rows[0],
    { node_id: null, space_id: secondSpaceId, title: "复查失败任务", instructions: "只检查列名", relation: "editor" });
  const workspaceSessionId = await newSession();
  const { taskId: defaultTask } = await op<{ taskId: string }>("agent.dispatchTask", {
    agentId: agent.id, instruction: "默认作用域任务",
  });
  await op("agent.updateTask", { taskId: defaultTask, status: "failed", sessionId: workspaceSessionId }, agent);
  const workspaceRetry = await op<RetryResult>("inbox.retryFailedSession", { sessionId: workspaceSessionId });
  const generic = await fixture<{ node_id: string | null; space_id: string | null; title: string; instructions: string; relation: string }>(
    "select node_id, space_id, title, instructions, scope_grant->>'relation' as relation from agent_tasks where id = $1", [workspaceRetry.taskId],
  );
  assert.equal(generic.rows[0]?.node_id, null);
  assert.equal(generic.rows[0]?.space_id, null);
  assert.equal(generic.rows[0]?.relation, "viewer");
  assert.doesNotMatch(`${generic.rows[0]?.title} ${generic.rows[0]?.instructions}`, /导入任务|输入列缺失/);

  const missingNode = await createNode({ title: "Original target", spaceId: secondSpaceId });
  const hardDeletedSession = await newSession(missingNode);
  const linkedSession = await newSession();
  const { taskId: linkedTask } = await op<{ taskId: string }>("agent.dispatchTask", {
    agentId: agent.id, instruction: "Targeted task", nodeId: missingNode,
  });
  await op("agent.updateTask", { taskId: linkedTask, status: "failed", sessionId: linkedSession }, agent);
  await fixture("delete from nodes where id = $1", [missingNode]);
  assert.equal((await fixture("select target_node_id from agent_sessions where id = $1", [hardDeletedSession])).rows[0]?.target_node_id, null);
  const countBefore = (await fixture("select id from agent_tasks")).rowCount;
  await assert.rejects(op("inbox.retryFailedSession", { sessionId: hardDeletedSession }), /原任务作用域已失效/);
  await assert.rejects(op("inbox.retryFailedSession", { sessionId: linkedSession }), /原任务作用域已失效/);
  assert.equal((await ack(hardDeletedSession)).acknowledged_at, null);
  assert.equal((await ack(linkedSession)).acknowledged_at, null);
  assert.equal((await fixture("select id from agent_tasks")).rowCount, countBefore);

  const legacySessionId = ulid();
  await fixture(
    "insert into agent_sessions (id, workspace_id, principal_id, status) values ($1, $2, $3, 'failed')",
    [legacySessionId, workspaceId, agent.id],
  );
  await assert.rejects(op("inbox.retryFailedSession", { sessionId: legacySessionId }), /原任务作用域已失效/);

  const spaceSession = await newSession();
  const { taskId: spaceTask } = await op<{ taskId: string }>("agent.dispatchTask", {
    agentId: agent.id, instruction: "Space-only task", spaceId: secondSpaceId,
  });
  await op("agent.updateTask", { taskId: spaceTask, status: "failed", sessionId: spaceSession }, agent);
  await op("space.delete", { spaceId: secondSpaceId });
  try {
    await assert.rejects(op("inbox.retryFailedSession", { sessionId: spaceSession }), /原任务作用域已失效/);
  } finally {
    await op("space.restore", { spaceId: secondSpaceId });
  }
  assert.equal((await withWorkspaceClient(pool, workspaceId, (c) => verifyAuditChain(c, workspaceId))).ok, true);
});
