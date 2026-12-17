import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import pg from "pg";
import { createPool, migrate, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type OpContext } from "@syno/operations";
import { ulid } from "@syno/shared";
import { queryFixture } from "./test-fixtures.js";

const adminUrl = new URL(process.env.DATABASE_URL ?? /^DATABASE_URL=(.*)$/m.exec(
  readFileSync(new URL("../../../.env", import.meta.url), "utf8"))![1]!.trim());
const database = `syno_test_readpaths_${ulid().toLowerCase()}`;
const dbUrl = new URL(adminUrl);
dbUrl.pathname = `/${database}`;
adminUrl.pathname = "/postgres";
const admin = new pg.Client({ connectionString: adminUrl.href });
const registry = new OperationRegistry();
const workspaceId = ulid();
let pool: pg.Pool;
let owner: PrincipalRow;
let viewer: PrincipalRow;
let agent: PrincipalRow;
let visibleSpace: string;
let deletedSpace: string;
const sql = <T extends pg.QueryResultRow = pg.QueryResultRow>(query: string, params?: unknown[]) =>
  queryFixture<T>(pool, query, params);

async function op<T>(name: string, input: unknown, principal = owner, actByPrincipal?: PrincipalRow): Promise<T> {
  const ctx: OpContext = { principal, actByPrincipal, pool, audit: { audited: false }, traceId: ulid(),
    credentialId: null, sessionId: null };
  return await registry.execute(name, input, ctx) as T;
}

async function grant(principal: PrincipalRow, scope: string, relation: string, expiresAt: Date | null = null) {
  await sql(`insert into grants (id, workspace_id, subject, relation, object, granted_by, expires_at)
    values ($1, $2, $3, $4, $5, $6, $7)`,
  [ulid(), workspaceId, `principal:${principal.id}`, relation, scope, owner.id, expiresAt]);
}

async function createDoc(title: string, tags: string[], spaceId = visibleSpace, blocks: unknown[] = []) {
  const { node } = await op<{ node: { id: string } }>("node.create", { type: "doc", title, tags, spaceId, blocks });
  return node.id;
}

before(async () => {
  await admin.connect();
  await admin.query(`create database ${database}`);
  await migrate(dbUrl.href, () => {});
  pool = createPool(dbUrl.href);
  await sql("insert into workspaces (id, slug, name) values ($1, $1, 'Read paths')", [workspaceId]);
  const insertPrincipal = async (handle: string, kind: "human" | "agent", ownerId: string | null) =>
    (await sql<PrincipalRow>(`insert into principals (id, workspace_id, handle, display_name, kind, owner_id)
      values ($1, $2, $3, $3, $4, $5) returning *`, [ulid(), workspaceId, handle, kind, ownerId])).rows[0]!;
  owner = await insertPrincipal("owner", "human", null);
  viewer = await insertPrincipal("viewer", "human", null);
  agent = await insertPrincipal("agent", "agent", owner.id);
  await sql("update principals set allow_tags = array['allowed'], deny_tags = array['blocked'] where id = $1", [agent.id]);
  await grant(owner, `workspace:${workspaceId}`, "owner");
  await grant(agent, `workspace:${workspaceId}`, "editor");
  const createSpace = async (name: string) =>
    (await op<{ space: { id: string } }>("space.create", { name })).space.id;
  visibleSpace = await createSpace("Visible");
  deletedSpace = await createSpace("Deleted");
  await grant(viewer, `space:${visibleSpace}`, "viewer");
  await grant(viewer, `workspace:${workspaceId}`, "viewer", new Date(0));
});

after(async () => {
  await pool?.end();
  await admin.query(`drop database if exists ${database} with (force)`);
  await admin.end();
});

test("scoped lists preserve delegation, tag restrictions, live spaces, purged targets and failed-task ownership", async () => {
  const restrictedSpace = (await op<{ space: { id: string } }>("space.create", { name: "Restricted" })).space.id;
  const allowed = await createDoc("Readpaths allowed", ["allowed"]);
  const denied = await createDoc("Readpaths denied", ["allowed", "blocked"]);
  const unlisted = await createDoc("Readpaths unlisted", ["other"]);
  const restricted = await createDoc("Readpaths restricted", ["allowed"], restrictedSpace);
  const deleted = await createDoc("Readpaths deleted", ["deleted-marker"], deletedSpace);
  const purged = await createDoc("Readpaths purged", ["purged-marker"]);
  for (const nodeId of [allowed, denied, restricted, deleted, purged]) {
    await op("proposal.create", { title: nodeId, changes: [{ op: "node.updateTitle", input: { nodeId, title: "Proposed" } }] });
    const { session } = await op<{ session: { id: string } }>("session.create", { title: nodeId }, agent);
    await op("session.fail", { sessionId: session.id, nodeId, errorMessage: "Fixture failed" });
  }
  const targetless = ulid();
  await sql(`insert into agent_sessions (id, workspace_id, principal_id, title, status, error_message)
    values ($1, $2, $3, 'Targetless', 'failed', 'Fixture failed')`, [targetless, workspaceId, agent.id]);
  await sql("update spaces set deleted_at = now() where id = $1", [deletedSpace]);
  await sql("delete from nodes where id = $1", [purged]);
  await sql(`update nodes set review_state = 'stale', tainted_by_node_id = $1, stale_reason = 'Hidden source title'
    where id = $2`, [deleted, allowed]);

  type ProposalList = { proposals: Array<{ title: string }> };
  type SessionList = { sessions: Array<{ title: string }> };
  type Inbox = { counts: { proposals: number; failedTasks: number }; staleNodes: Array<{ reason: string }> };
  const titles = (items: Array<{ title: string }>) => items.map(({ title }) => title).sort();
  const listChecks = [
    { principal: owner, delegated: undefined, nodes: [allowed, denied, unlisted, restricted], proposals: [allowed, denied, restricted], own: true },
    { principal: viewer, delegated: undefined, nodes: [allowed, denied, unlisted], proposals: [allowed, denied], own: false },
    { principal: agent, delegated: undefined, nodes: [allowed, restricted], proposals: [allowed, restricted], own: true },
    { principal: agent, delegated: viewer, nodes: [allowed], proposals: [allowed], own: false },
  ];
  for (const { principal, delegated, nodes, proposals, own } of listChecks) {
    const run = <T>(name: string, input: unknown = {}) => op<T>(name, input, principal, delegated);
    const proposalScope = principal === viewer || delegated === viewer ? { nodeId: allowed } : {};
    const expectedProposals = "nodeId" in proposalScope ? [allowed] : proposals;
    assert.deepEqual(titles((await run<ProposalList>("proposal.list", proposalScope)).proposals), [...expectedProposals].sort());
    assert.deepEqual(titles((await run<ProposalList>("proposal.list", { mine: true })).proposals), principal === owner ? [...proposals].sort() : []);
    const summary = await run<Inbox>("inbox.summary");
    assert.equal(summary.counts.proposals, proposals.length);
    assert.equal(summary.counts.failedTasks, proposals.length + Number(own));
    const inbox = await run<Inbox>("inbox.list");
    assert.deepEqual(inbox.counts, summary.counts);
    assert.equal(inbox.staleNodes[0]?.reason, "引用的上游知识源已变更，需复核");
    assert.deepEqual((await run<{ nodes: Array<{ id: string }> }>("node.graph")).nodes.map(({ id }) => id).sort(), [...nodes].sort());
    const tagInput = { includeMemories: false };
    const tags = await run<{ tags: Array<{ tag: string; nodeCount: number }> }>("tag.list", tagInput);
    assert.deepEqual(await run("tag.list"), tags);
    assert.equal(tags.tags.some(({ tag }) => tag === "blocked"), nodes.includes(denied));
    assert.equal(tags.tags.some(({ tag }) => tag === "other"), nodes.includes(unlisted));
    assert.equal(tags.tags.some(({ tag }) => tag === "deleted-marker" || tag === "purged-marker"), false);
    const search = await run<{ hits: Array<{ nodeId: string }> }>("search", { query: "Readpaths", mode: "keyword" });
    assert.deepEqual(search.hits.map(({ nodeId }) => nodeId).sort(), [...nodes].sort());
  }
  assert.deepEqual(titles((await op<SessionList>("session.list", {})).sessions), [...listChecks[0]!.proposals, "Targetless"].sort());
  assert.deepEqual(titles((await op<SessionList>("session.list", {}, agent, owner)).sessions), [...listChecks[2]!.proposals, "Targetless"].sort());
  const changes = (await op<{ changes: Array<{ nodeId: string | null }> }>("change.list", { limit: 200 })).changes;
  assert.ok(changes.some(({ nodeId }) => nodeId === allowed));
  assert.equal(changes.some(({ nodeId }) => nodeId === deleted || nodeId === purged), false);
  await assert.rejects(op("change.list", { nodeId: deleted }), { code: "not_found" });
  await assert.rejects(op("change.list", { nodeId: purged }), { code: "not_found" });

  await op("node.updateProps", { nodeId: denied, tags: ["allowed"] });
  await op("node.updateTitle", { nodeId: denied, title: "Retagged node" });
  const reTagged = (await op<{ changes: Array<{ op: string }> }>("change.list", { nodeId: denied }, agent)).changes;
  assert.ok(reTagged.some((change) => change.op === "node.updateTitle"));
  assert.equal(reTagged.some((change) => change.op === "node.updateProps"), false);
  const moveSource = (await op<{ space: { id: string } }>("space.create", { name: "Move source" })).space.id;
  const moved = await createDoc("Moved node", ["allowed"], moveSource);
  await op("node.move", { nodeId: moved, spaceId: visibleSpace });
  await sql("update spaces set deleted_at = now() where id = $1", [moveSource]);
  const movedChanges = (await op<{ changes: Array<{ op: string }> }>("change.list", { nodeId: moved })).changes;
  assert.ok(movedChanges.some((change) => change.op === "node.create"));
  assert.equal(movedChanges.some((change) => change.op === "node.move"), false);
  await sql("delete from grants where subject = $1", [`principal:${viewer.id}`]);
  await assert.rejects(op("node.graph", {}, agent, viewer), { code: "forbidden" });
});

test("compact audit summaries and search exclude denied descendant blocks", async () => {
  const secret = "protected descendant text";
  const nodeId = await createDoc("Block access fixture", ["allowed"], visibleSpace, [
    { type: "paragraph", text: "visible body" },
    { type: "toggle", children: [{ type: "paragraph", text: secret }] },
  ]);
  const { doc } = await op<{ doc: { root: string[]; blocks: Record<string, { children: string[] }> } }>(
    "node.get", { nodeId, includeDoc: true });
  const [visibleBlock, parentBlock] = doc.root as [string, string];
  const childBlock = doc.blocks[parentBlock]!.children[0]!;
  await op("blockAcl.upsert", { nodeId, blockId: parentBlock, subject: "agent:*", effect: "deny_read" });
  await op("node.patchBlocks", { nodeId, patches: [
    { op: "update", blockId: visibleBlock, text: "updated visible body" },
    { op: "update", blockId: childBlock, text: `${secret} updated` },
  ] });
  await op("comment.create", { nodeId, blockId: childBlock, body: secret, quote: secret });
  await op("node.updateProps", { nodeId, props: { note: "long value ".repeat(2000) } });
  const link = await createDoc("Referring fixture", ["allowed"], visibleSpace, [{ type: "paragraph", text: `((${childBlock}))` }]);

  type Changes = { changes: Array<{ id: string; op: string; payload: Record<string, unknown> }> };
  const full = (await op<Changes>("change.list", { nodeId }, agent, owner)).changes;
  const compact = (await op<Changes>("change.list", { nodeId, compact: true }, agent, owner)).changes;
  const payload = (entries: Changes["changes"], name: string) => entries.find((entry) => entry.op === name)!.payload;
  assert.deepEqual(compact.map(({ id }) => id), full.map(({ id }) => id));
  assert.deepEqual((payload(full, "node.patchBlocks").diff as { changed: string[] }).changed, [visibleBlock]);
  assert.deepEqual(payload(compact, "node.patchBlocks").diff, { added: 0, removed: 0, changed: 1 });
  assert.deepEqual(payload(compact, "node.updateProps").patch, { note: true });
  assert.equal(payload(full, "comment.create").body, "[受保护内容已隐藏]");
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 10_000);
  for (const needle of [parentBlock, childBlock, secret, "long value"]) {
    assert.equal(JSON.stringify(compact).includes(needle), false);
  }
  for (const query of ["visible body", "Block access fixture", visibleBlock.slice(0, 14)]) {
    const { blocks } = await op<{ blocks: Array<{ blockId: string }> }>("block.search", { query }, agent, owner);
    assert.deepEqual(blocks.map(({ blockId }) => blockId), [visibleBlock]);
  }
  for (const query of [secret, childBlock.slice(0, 14)]) {
    const { blocks } = await op<{ blocks: Array<{ blockId: string }> }>("block.search", { query }, agent, owner);
    assert.equal(blocks.some(({ blockId }) => blockId === childBlock), false);
  }
  // Verify historical rows still match body text when the materialized column is absent.
  await sql("update nodes set plain_text = null where id = $1", [nodeId]);
  const legacy = await op<{ blocks: Array<{ blockId: string }> }>("block.search", { query: "visible body" }, agent, owner);
  assert.deepEqual(legacy.blocks.map(({ blockId }) => blockId), [visibleBlock]);
  const search = await op<{ hits: Array<{ nodeId: string }> }>("search", { query: secret, mode: "keyword" }, agent, owner);
  assert.equal(search.hits.some((hit) => hit.nodeId === nodeId), false);
  type Graph = { edges: Array<{ srcNode: string; dstNode: string; kind: string }> };
  const hasProtectedEdge = (graph: Graph) => graph.edges.some((edge) =>
    edge.srcNode === link && edge.dstNode === nodeId && edge.kind === "block_ref");
  for (const centerNodeId of [undefined, link, nodeId]) {
    assert.ok(hasProtectedEdge(await op<Graph>("node.graph", { centerNodeId })));
    assert.equal(hasProtectedEdge(await op<Graph>("node.graph", { centerNodeId }, agent, owner)), false);
  }
});

test("block.search paginates past newer property-only candidates", async () => {
  const query = "candidate overflow";
  const real = await createDoc("Body hit", ["allowed"], visibleSpace, [
    { id: "body-hit", type: "paragraph", text: query },
  ]);
  const decoys = await Promise.all(Array.from({ length: 45 }, (_, i) => createDoc(`Property fixture ${i}`, ["allowed"], visibleSpace, [
    { type: "paragraph", text: "unrelated block" },
  ])));
  for (const nodeId of decoys) await op("node.updateProps", { nodeId, props: { note: query } });
  // Make the text page cross a full set of timestamp ties and a sub-millisecond boundary.
  await sql(`update nodes set updated_at = case when id = $1 then '2025-01-01 10:00:00.123455+00'::timestamptz
    else '2025-01-01 10:00:00.123456+00'::timestamptz end where id = $1 or id = any($2::text[])`, [real, decoys]);
  const { blocks } = await op<{ blocks: Array<{ nodeId: string; blockId: string }> }>(
    "block.search", { query, spaceId: visibleSpace, limit: 1 });
  assert.deepEqual(blocks.map(({ nodeId, blockId }) => ({ nodeId, blockId })), [{ nodeId: real, blockId: "body-hit" }]);
});

test("block.search merges block IDs and body hits by preferred space and exact node order", async () => {
  const other = (await op<{ space: { id: string } }>("space.create", { name: "Other block results" })).space.id;
  const query = "rankkey";
  const preferredId = await createDoc("Preferred ID match", ["allowed"], visibleSpace, [
    { id: "rankkey-preferred", type: "paragraph", text: "visible block" },
  ]);
  const combined = await createDoc("Preferred body match", ["allowed"], visibleSpace, [
    { id: "rankkey-combined", type: "paragraph", text: query },
    { id: "another-block", type: "paragraph", text: query },
  ]);
  const remote = await createDoc("Remote body match", ["allowed"], other, [
    { id: "remote-block", type: "paragraph", text: query },
  ]);
  await sql(`update nodes set updated_at = case id when $1 then '2025-01-01 10:00:00.123456+00'::timestamptz
    when $2 then '2025-01-01 10:00:00.123455+00'::timestamptz else '2025-01-01 11:00:00+00'::timestamptz end
    where id = any($3::text[])`, [preferredId, combined, [preferredId, combined, remote]]);
  const ids = async (limit: number, spaceId?: string) => (await op<{ blocks: Array<{ blockId: string }> }>(
    "block.search", { query, limit, spaceId })).blocks.map(({ blockId }) => blockId);
  assert.deepEqual(await ids(1, visibleSpace), ["rankkey-preferred"]);
  assert.deepEqual(await ids(2, visibleSpace), ["rankkey-preferred", "rankkey-combined"]);
  assert.deepEqual(await ids(5, visibleSpace), ["rankkey-preferred", "rankkey-combined", "another-block", "remote-block"]);
  assert.deepEqual(await ids(2), ["remote-block", "rankkey-preferred"]);

  // With equal timestamps, node ID is the last ordering key in both candidate paths.
  await sql("update nodes set updated_at = '2025-01-01 10:00:00+00' where id = any($1::text[])", [[preferredId, combined]]);
  const expected = preferredId > combined ? ["rankkey-preferred", "rankkey-combined"] : ["rankkey-combined", "another-block"];
  assert.deepEqual(await ids(2, visibleSpace), expected);
});

test("block.search matches punctuation and Han block IDs while hiding denied descendants", async () => {
  const nodeId = await createDoc("Custom IDs", ["allowed"], visibleSpace, [
    { id: "sec.4-part", type: "paragraph", text: "visible section" },
    { id: "item%7", type: "paragraph", text: "visible item" },
    { id: "itemX7", type: "paragraph", text: "another item" },
    { id: "示例123", type: "paragraph", text: "visible example" },
    { id: "parent", type: "toggle", children: [
      { id: "sec.4-private", type: "paragraph", text: "hidden section" },
    ] },
  ]);
  await op("blockAcl.upsert", { nodeId, blockId: "parent", subject: "agent:*", effect: "deny_read" });
  const ids = async (query: string, principal = agent) => (await op<{ blocks: Array<{ blockId: string }> }>(
    "block.search", { query }, principal, owner)).blocks.map(({ blockId }) => blockId);
  assert.deepEqual(await ids("sec.4"), ["sec.4-part"]);
  assert.deepEqual(await ids("sec.4", owner), ["sec.4-part", "sec.4-private"]);
  assert.deepEqual(await ids("item%7"), ["item%7"]);
  assert.deepEqual(await ids("示例"), ["示例123"]);
  assert.deepEqual(await ids("sec.4-private"), []);
});

test("createPool configures PostgreSQL JIT through startup options", async () => {
  const previous = process.env.PG_JIT;
  try {
    for (const [override, startupOptions, expected] of [
      [undefined, undefined, "off"], [" On ", undefined, "on"], ["TRUE", undefined, "on"],
      ["1", undefined, "on"], ["false", "-c application_name=readpaths", "off"],
      [undefined, "-c jit=on", "on"], ["on", "-cjit=off", "off"],
    ] as const) {
      if (override === undefined) delete process.env.PG_JIT;
      else process.env.PG_JIT = override;
      const url = new URL(dbUrl);
      if (startupOptions) url.searchParams.set("options", startupOptions);
      const configured = createPool(url.href);
      try {
        assert.equal((await configured.query("show jit")).rows[0].jit, expected);
        if (startupOptions?.includes("application_name")) {
          assert.equal((await configured.query("show application_name")).rows[0].application_name, "readpaths");
        }
      } finally {
        await configured.end();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PG_JIT;
    else process.env.PG_JIT = previous;
  }
});
