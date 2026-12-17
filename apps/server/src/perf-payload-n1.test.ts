import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { migrate, withSystemClient, type PrincipalRow } from "@syno/db";
import { OperationRegistry, ownerContext, type MatrixCellSummary, type MatrixPrincipal, type MatrixResource } from "@syno/operations";
import { ulid } from "@syno/shared";

const adminUrl = new URL(process.env.DATABASE_URL ?? /^DATABASE_URL=(.*)$/m.exec(
  readFileSync(new URL("../../../.env", import.meta.url), "utf8"))![1]!.trim());
const dbName = `syno_test_perf_payload_${ulid().toLowerCase()}`;
const dbUrl = new URL(adminUrl);
adminUrl.pathname = "/postgres";
dbUrl.pathname = `/${dbName}`;
const admin = new pg.Client({ connectionString: adminUrl.href });
const registry = new OperationRegistry();
let pool: pg.Pool;
let databaseCreated = false;

const workspaceId = ulid();
const [main, secondary, secret, archived, empty] = [ulid(), ulid(), ulid(), ulid(), ulid()];
const liveSpaces = [main, secondary, secret, archived, empty, ...Array.from({ length: 5 }, () => ulid())];
const deletedSpace = ulid();
const [parent, child, focus, secretNode, taggedNode, secondaryNode] = [ulid(), ulid(), ulid(), ulid(), ulid(), ulid()];
const otherNodes = Array.from({ length: 217 }, () => ulid());
const deletedNode = ulid();
const deletedSpaceNode = ulid();
const actors = ["owner", "guest", "restricted", "agent", "suspended", "revoked"] as const;
const principals = {} as Record<(typeof actors)[number], PrincipalRow>;
const globalReset = "2026-01-02T00:00:00.000Z";
const mainReset = "2026-01-03T00:00:00.000Z";
const frozenUntil = "2099-01-01T00:00:00.000Z";

type Matrix = {
  resources: MatrixResource[];
  principals: MatrixPrincipal[];
  cells: Partial<Record<string, Partial<Record<string, MatrixCellSummary>>>>;
};
type TrustStatus = {
  approvals: number;
  rejections: number;
  trustLevel: number;
  resetAt: string | null;
  consecutiveRejections?: number;
  frozenUntil?: string | null;
  freezeReason?: string | null;
};
type TrustResponse = { status: TrustStatus; spaceStatuses?: Record<string, TrustStatus> };

function runAs<T>(name: string, input: unknown, actor = principals.owner, actBy?: PrincipalRow): Promise<T> {
  return registry.execute(name, input, { ...ownerContext(pool, actor), actByPrincipal: actBy }) as Promise<T>;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  databaseCreated = true;
  await migrate(dbUrl.href, () => {});
  pool = new pg.Pool({ connectionString: dbUrl.href });
  await withSystemClient(pool, async (c) => {
    await c.query("insert into workspaces (id, slug, name) values ($1, $1, 'Payload fixture')", [workspaceId]);
    for (const actor of [...actors, ...Array.from({ length: 9 }, (_, i) => `member${i}`)]) {
      const agent = ["restricted", "agent", "suspended", "revoked"].includes(actor);
      const row = await c.query<PrincipalRow>(
        `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, status,
                                 trust_level, trust_reset_at, allow_tags, deny_tags)
         values ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10) returning *`,
        [ulid(), workspaceId, agent ? "agent" : "human", actor, agent ? principals.owner.id : null,
          actor === "suspended" || actor === "revoked" ? actor : "active", actor === "agent" ? 2 : 0,
          actor === "agent" ? globalReset : null, actor === "restricted" ? ["public"] : null,
          actor === "restricted" ? ["secret"] : []],
      );
      if (actors.some((name) => name === actor)) principals[actor as keyof typeof principals] = row.rows[0]!;
    }
    await c.query(`insert into spaces (id, workspace_id, name, sort_key, created_by, default_tags, deleted_at, archived_at)
      select id, $1, 'Space ' || ord, 'a' || lpad(ord::text, 3, '0'), $2,
             case when id = $4 then array['secret'] else array['public'] end,
             case when id = $5 then now() end, case when id = $6 then now() end
        from unnest($3::text[]) with ordinality as spaces(id, ord)`,
    [workspaceId, principals.owner.id, [...liveSpaces, deletedSpace], secret, deletedSpace, archived]);
    const nodes = [parent, child, focus, secretNode, taggedNode, secondaryNode, ...otherNodes, deletedNode, deletedSpaceNode];
    await c.query(`insert into nodes (id, workspace_id, space_id, parent_id, type, title, sort_key, created_by, updated_by, tags, deleted_at)
      select id, $1, case id when $6 then $7 when $8 then $9 when $10 then $11 else $4 end,
             case when id = any($5::text[]) then $12 end,
             'doc', 'Document ' || ord, 'a' || lpad(ord::text, 3, '0'), $2, $2,
             case when id = $13 then array['secret'] else array[]::text[] end,
             case when id = $14 then now() end
        from unnest($3::text[]) with ordinality as nodes(id, ord)`,
    [workspaceId, principals.owner.id, nodes, main, [child, focus], secretNode, secret,
      secondaryNode, secondary, deletedSpaceNode, deletedSpace, parent, taggedNode, deletedNode]);
    for (const [actor, relation, object] of [
      ["owner", "owner", `workspace:${workspaceId}`],
      ["guest", "viewer", `space:${main}`],
      ["guest", "viewer", `node:${secondaryNode}`],
      ["restricted", "viewer", `workspace:${workspaceId}`],
      ["suspended", "viewer", `node:${child}`],
      ["suspended", "editor", `space:${secondary}`],
    ] as const) {
      await c.query(`insert into grants (id, workspace_id, subject, relation, object, granted_by)
        values ($1, $2, 'principal:' || $3, $4, $5, $6)`,
      [ulid(), workspaceId, principals[actor].id, relation, object, principals.owner.id]);
    }
    await c.query(`insert into agent_space_trust (workspace_id, principal_id, space_id, trust_level,
        consecutive_rejections, frozen_until, freeze_reason, trust_reset_at)
      values ($1, $2, $3, 3, 3, $4, 'fixture freeze', $5), ($1, $2, $6, 1, 0, null, null, $7),
             ($1, $8, $3, 2, 0, null, null, null)`,
    [workspaceId, principals.agent.id, main, frozenUntil, mainReset, secondary,
      "2026-01-01T00:00:00.000Z", principals.restricted.id]);

    for (const [status, reviewedAt, targets] of [
      ["approved", "2026-01-04T00:00:00Z", [{ node: parent, spaceId: main }, { nodeId: child }, { parentId: parent, spaceId: secondary }]],
      ["rejected", "2026-01-05T00:00:00Z", [{ recordId: child }, { collectionId: parent }, { node: secretNode }]],
      ["approved", "2026-01-02T12:00:00Z", [{ node: child, spaceId: secondary }]],
      ["approved", mainReset, [{ node: child, spaceId: secondary }]],
      ["approved", globalReset, [{ spaceId: secondary }]],
      ["applied", "2026-01-06T00:00:00Z", [{ node: parent }]],
      ["approved", null, [{ node: parent }]],
      ["approved", "2026-01-07T00:00:00Z", [{ spaceId: deletedSpace }]],
      ["approved", "2026-01-07T00:00:00Z", [{ spaceId: archived }]],
    ] as const) {
      const proposalId = ulid();
      await c.query(`insert into proposals (id, workspace_id, author_id, title, risk_class, status, reviewed_at)
        values ($1, $2, $3, 'Trust fixture', 2, $4, $5)`, [proposalId, workspaceId, principals.agent.id, status, reviewedAt]);
      for (const target of targets) {
        const { node, ...payload } = target;
        await c.query(`insert into changes (id, workspace_id, principal_id, node_id, proposal_id, op, risk_class, payload, status, hash)
          values ($1, $2, $3, $4, $5, 'fixture', 2, $6, 'applied', $1)`,
        [ulid(), workspaceId, principals.agent.id, node ?? null, proposalId, payload]);
      }
    }
  });
});

after(async () => {
  try {
    await pool?.end();
    if (databaseCreated) await admin.query(`drop database ${dbName} with (force)`);
  } finally {
    await admin.end();
  }
});

const jsonBytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));

function denseBytes(matrix: Matrix): number {
  // 重建旧契约每个缺省单元格的完整 JSON，用同一资源和授权数据比较。
  const cells = Object.fromEntries(matrix.resources.map(({ object }) => [object, Object.fromEntries(
    matrix.principals.map((principal) => [principal.id, matrix.cells[object]?.[principal.id] ?? {
      directRelations: [], directPrimary: null, directExpiresAt: null, effectiveRelations: [],
      primaryRelation: null, source: "none", inheritedFrom: null, statusBlocked: principal.status !== "active",
    }]),
  )]));
  return jsonBytes({ ...matrix, cells });
}

test("matrix keeps direct, inherited and frozen grants while omitting empty cells", async (t) => {
  const matrix = await runAs<Matrix>("grant.matrix", {});
  assert.equal(matrix.principals.length, 15);
  assert.equal(matrix.resources.length, 234);
  const workspace = matrix.cells[`workspace:${workspaceId}`];
  assert.deepEqual(Object.keys(workspace ?? {}), [principals.owner.id, principals.restricted.id]);
  const childRow = matrix.cells[`node:${child}`];
  assert.equal(childRow?.[principals.owner.id]?.source, "inherited");
  assert.deepEqual(childRow?.[principals.suspended.id]?.directRelations, ["viewer"]);
  assert.equal(childRow?.[principals.suspended.id]?.statusBlocked, true);
  const inherited = matrix.cells[`node:${secondaryNode}`]?.[principals.suspended.id];
  assert.equal(inherited?.source, "inherited");
  assert.equal(inherited?.statusBlocked, true);
  assert.equal(matrix.cells[`node:${parent}`]?.[principals.suspended.id], undefined);
  assert.equal(childRow?.[principals.revoked.id], undefined);
  assert.equal(matrix.principals.find(({ id }) => id === principals.revoked.id)?.status, "revoked");
  assert.ok(Object.values(matrix.cells).every((row) => Object.values(row ?? {}).every((cell) => cell?.source !== "none")));

  const explicit = await runAs<Matrix>("grant.matrix", { onlyExplicitNodes: true });
  assert.deepEqual(explicit.resources.filter(({ type }) => type === "node").map(({ id }) => id), [parent, child, secondaryNode]);
  const focused = await runAs<Matrix>("grant.matrix", { onlyExplicitNodes: true, focusObject: `node:${focus}` });
  assert.ok(focused.resources.some(({ id, parentObject }) => id === focus && parentObject === `node:${parent}`));

  for (const [label, data] of [["full", matrix], ["explicit", explicit]] as const) {
    const before = denseBytes(data);
    const after = jsonBytes(data);
    t.diagnostic(`${label} matrix JSON ${before} → ${after} bytes (${data.resources.length} resources)`);
    assert.ok(after < before * 0.65);
  }
  assert.ok(jsonBytes(explicit) < 25_000);
});

test("matrix fast path and delegated ACL paths keep deleted and confidential resources out", async () => {
  const actorPairs = [
    [principals.owner, undefined, [deletedSpace, deletedSpaceNode, deletedNode]],
    [principals.guest, undefined, [secret, secretNode, deletedSpace, deletedNode]],
    [principals.owner, principals.guest, [secret, secretNode, deletedSpace, deletedNode]],
    [principals.restricted, undefined, [secret, secretNode, taggedNode, deletedSpace, deletedNode]],
    [principals.owner, principals.restricted, [secret, secretNode, taggedNode, deletedSpace, deletedNode]],
  ] as const;
  for (const [actor, actBy, hidden] of actorPairs) {
    for (const onlyExplicitNodes of [false, true]) {
      const matrix = await runAs<Matrix>("grant.matrix", { onlyExplicitNodes, focusObject: `node:${deletedNode}` }, actor, actBy);
      const serialized = JSON.stringify(matrix);
      for (const id of hidden) assert.equal(serialized.includes(id), false);
      assert.ok(matrix.resources.some(({ id }) => id === secondaryNode));
    }
  }
});

test("matrix omits resource rows that are discoverable through a node grant but have no grants of their own", async () => {
  const tenant = ulid();
  const spaceId = ulid();
  const nodeId = ulid();
  const actor = await withSystemClient(pool, async (c) => {
    const actorId = ulid();
    await c.query("insert into workspaces (id, slug, name) values ($1, $1, 'Node-only fixture')", [tenant]);
    const { rows } = await c.query<PrincipalRow>(`insert into principals (id, workspace_id, kind, handle, display_name)
      values ($1, $2, 'human', 'node-viewer', 'Node viewer') returning *`, [actorId, tenant]);
    await c.query(`insert into spaces (id, workspace_id, name, sort_key, created_by)
      values ($1, $2, 'Discoverable', 'a0', $3)`, [spaceId, tenant, actorId]);
    await c.query(`insert into nodes (id, workspace_id, space_id, type, title, sort_key, created_by, updated_by)
      values ($1, $2, $3, 'doc', 'Shared node', 'a0', $4, $4)`, [nodeId, tenant, spaceId, actorId]);
    await c.query(`insert into grants (id, workspace_id, subject, relation, object, granted_by)
      values ($1, $2, 'principal:' || $3, 'viewer', 'node:' || $4, $3)`, [ulid(), tenant, actorId, nodeId]);
    return rows[0]!;
  });
  const matrix = await runAs<Matrix>("grant.matrix", {}, actor);
  assert.deepEqual(matrix.resources.map(({ id }) => id), [tenant, spaceId, nodeId]);
  assert.deepEqual(Object.keys(matrix.cells), [`node:${nodeId}`]);
});

test("batch trust stats match each legacy space result and keep both reset boundaries", async () => {
  const agentId = principals.agent.id;
  const legacy = await runAs<TrustResponse>("agent.trustStatus", { agentId });
  const batch = await runAs<TrustResponse>("agent.trustStatus", { agentId, includeSpaces: true });
  assert.deepEqual(Object.keys(legacy), ["status"]);
  assert.deepEqual(await runAs<TrustResponse>("agent.trustStatus", { agentId, includeSpaces: false }), legacy);
  assert.deepEqual(batch.status, legacy.status);
  const statuses = batch.spaceStatuses!;
  assert.deepEqual(Object.keys(statuses).sort(), [...liveSpaces].sort());
  for (const spaceId of liveSpaces) {
    const single = await runAs<TrustResponse>("agent.trustStatus", { agentId, spaceId });
    assert.deepEqual(single, { status: statuses[spaceId] });
    assert.deepEqual(await runAs<TrustResponse>("agent.trustStatus", { agentId, spaceId, includeSpaces: true }), single);
  }
  const counts = ({ approvals, rejections, resetAt }: TrustStatus) => [approvals, rejections, resetAt];
  assert.deepEqual(counts(statuses[main]!), [1, 1, mainReset]);
  assert.deepEqual(counts(statuses[secondary]!), [3, 0, globalReset]);
  assert.deepEqual(counts(statuses[secret]!), [0, 1, globalReset]);
  assert.deepEqual(counts(statuses[empty]!), [0, 0, globalReset]);
  assert.equal(statuses[main]?.trustLevel, 3);
  assert.equal(statuses[main]?.consecutiveRejections, 3);
  assert.equal(statuses[main]?.frozenUntil, frozenUntil);
  assert.equal(statuses[main]?.freezeReason, "fixture freeze");
  assert.equal(statuses[empty]?.trustLevel, 2);

  const noReset = await runAs<TrustResponse>("agent.trustStatus", { agentId: principals.restricted.id, includeSpaces: true });
  assert.deepEqual(counts(noReset.spaceStatuses![main]!), [0, 0, null]);
  assert.deepEqual(counts(noReset.spaceStatuses![empty]!), [0, 0, null]);
});

test("batch trust status limits space IDs and data to both actors' visibility", async () => {
  const input = { agentId: principals.agent.id, includeSpaces: true };
  const owner = await runAs<TrustResponse>("agent.trustStatus", input);
  for (const [actor, actBy, visible] of [
    [principals.guest, undefined, [main, secondary]],
    [principals.owner, principals.guest, [main, secondary]],
    [principals.restricted, principals.guest, [main, secondary]],
    [principals.owner, principals.restricted, liveSpaces.filter((id) => id !== secret)],
  ] as const) {
    const result = await runAs<TrustResponse>("agent.trustStatus", input, actor, actBy);
    assert.deepEqual(result.spaceStatuses, Object.fromEntries(visible.map((id) => [id, owner.spaceStatuses![id]])));
    const serialized = JSON.stringify(result);
    for (const id of [secret, deletedSpace]) assert.equal(serialized.includes(id), false);
  }
});
