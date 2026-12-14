import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { migrate, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { OperationRegistry, verifyAuditChain, type OpContext } from "@syno/operations";
import { canonicalJson, sha256Hex, ulid } from "@syno/shared";
import { mintToken } from "./auth.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";

const base = new URL(process.env.DATABASE_URL ?? /^DATABASE_URL=(.*)$/m.exec(
  readFileSync(new URL("../../../.env", import.meta.url), "utf8"))![1]!.trim());
const dbName = "syno_test_memories_" + ulid().toLowerCase();
const dbUrl = new URL(base);
dbUrl.pathname = "/" + dbName;
base.pathname = "/postgres";
const admin = new pg.Client({ connectionString: base.href });
const registry = new OperationRegistry();
const workspaceId = ulid();
const spaceId = ulid();
const actors = ["owner", "botA", "botB"] as const;
type Actor = (typeof actors)[number];
const principals = {} as Record<Actor, PrincipalRow>;
const tokens = Object.fromEntries(actors.map((actor) => [actor, mintToken()])) as Record<Actor, ReturnType<typeof mintToken>>;
let pool: pg.Pool;
let app: ReturnType<typeof buildServer>["app"];
let directory: string;
const previousLedger = process.env.SYNO_DELETION_LEDGER_PATH;
const workspace = <T>(run: (c: pg.PoolClient) => Promise<T>) => withWorkspaceClient(pool, workspaceId, run);
const context = (actor: Actor, delegated?: Actor): OpContext => ({ principal: principals[actor],
  actByPrincipal: delegated ? principals[delegated] : undefined, pool, traceId: ulid(), credentialId: null, sessionId: null, audit: { audited: false } });
const op = <T>(name: string, input: unknown, actor: Actor = "owner", delegated?: Actor) =>
  registry.execute(name, input, context(actor, delegated)) as Promise<T>;
const contract = (path: string, payload: Record<string, unknown>, actor: Actor = "owner") => app.inject({
  url: "/api/v1" + path, method: "POST", headers: { authorization: "Bearer " + tokens[actor].token },
  payload: { request_id: ulid(), correlation_id: "batch2", idempotency_key: ulid(), ...payload },
});
const evidence = ["ext:task:diagnose"];
const memoryId = (ref: string) => ref.split(":")[2]!;
const data = async (response: ReturnType<typeof contract>) => {
  const reply = await response;
  assert.equal(reply.statusCode, 200, reply.body);
  return reply.json().data;
};
const create = (fields: Record<string, unknown> = {}, actor: Actor = "owner") => data(contract("/memories/upsert", {
  kind: "fact", tags: ["personal"], content: "Persistent fact " + ulid(), source_refs: evidence, expected_version: 0, ...fields,
}, actor));
const review = (ref: string, fields: Record<string, unknown> = {}) => contract("/memories/review", {
  memory_ref: ref, expected_version: 1, decision: "confirm", ...fields,
});

before(async () => {
  await mkdir(".tmp", { recursive: true });
  directory = await mkdtemp(join(".tmp", "v1-memory-"));
  process.env.SYNO_DELETION_LEDGER_PATH = join(directory, "deletion-ledger.ndjson");
  await admin.connect();
  await admin.query("create database " + dbName);
  await migrate(dbUrl.href, () => {});
  pool = new pg.Pool({ connectionString: dbUrl.href });
  await workspace(async (c) => {
    await c.query("insert into workspaces (id,slug,name) values ($1,$1,'Batch 2')", [workspaceId]);
    for (const actor of actors) {
      const human = actor === "owner";
      const id = ulid();
      principals[actor] = (await c.query<PrincipalRow>(`insert into principals (id,workspace_id,kind,handle,display_name,owner_id,allow_tags)
        values ($1,$2,$3,$4,$4,$5,$6) returning *`,
      [id, workspaceId, human ? "human" : "agent", actor, human ? null : principals.owner.id, human ? null : ["personal"]])).rows[0]!;
      await c.query(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
        values ($1,$2,'principal:'||$3,$4,'workspace:'||$2,$5)`, [ulid(), workspaceId, id, human ? "owner" : "viewer", principals.owner.id]);
      await c.query("insert into credentials (id,principal_id,kind,label,token_hash) values ($1,$2,'pat','test',$3)", [ulid(), id, tokens[actor].hash]);
    }
    await c.query("insert into spaces (id,workspace_id,name,sort_key,created_by,default_tags) values ($1,$2,'Personal','a0',$3,array['personal'])",
      [spaceId, workspaceId, principals.owner.id]);
  });
  const cfg = loadConfig({ DATABASE_URL: dbUrl.href, PUBLIC_BASE_URL: "http://localhost:8787" });
  ({ app } = buildServer(cfg, pool, registry, { embeddingProvider: null }));
  await app.ready();
});

after(async () => {
  try {
    await app?.close();
    await pool?.end();
    await admin.query("drop database if exists " + dbName + " with (force)");
  } finally {
    await admin.end();
    if (directory) await rm(directory, { recursive: true, force: true });
    if (previousLedger === undefined) delete process.env.SYNO_DELETION_LEDGER_PATH;
    else process.env.SYNO_DELETION_LEDGER_PATH = previousLedger;
  }
});

test("IT-00 diagnosis frames 8 and 9 preserve the request and event on retry", async () => {
  const frame = { schema_version: "1.0", correlation_id: "corr-fixture", tags: ["personal"], sensitivity: "confidential",
    type: "syno.upsert_memory", request_id: "req-memory", idempotency_key: "candidate-disk",
    data: { kind: "episode", status: "candidate", content: "合成节点复检为 93%，未做清理。", source_refs: evidence, expected_version: 0 } };
  const result = await data(contract("/memories/upsert", frame, "botA"));
  const retry = await data(contract("/memories/upsert", { ...frame, request_id: "retry-memory" }, "botA"));
  assert.deepEqual(retry, result);
  assert.equal(result.status, "candidate");
  const candidate = await data(contract("/memories/list", { status: "candidate" }));
  assert.equal(candidate.items.length, 1);
  assert.equal((await data(contract("/memories/list", {}))).items.length, 0);
  const sub = await data(contract("/events/subscribe", { name: "diagnosis", types: ["syno.memory.updated"] }));
  const read = await data(contract("/events/read", { subscription_ref: sub.subscription_ref, cursor: sub.cursor }));
  assert.equal(read.events.length, 1);
  const event = read.events[0];
  assert.match(event.event_id, /^[A-Za-z0-9_-]{1,96}$/);
  for (const at of [event.occurred_at, event.recorded_at]) assert.equal(new Date(at).toISOString(), at);
  assert.deepEqual(event, { schema_version: "1.0", correlation_id: "corr-fixture", tags: ["personal"], sensitivity: "confidential",
    type: "syno.memory.updated", event_id: result.event_id, source: "syno", subject: result.memory_ref, revision: 1,
    occurred_at: event.occurred_at, recorded_at: event.recorded_at, source_refs: evidence,
    data: { request_id: "req-memory", status: "candidate" } });
  assert.equal((await op<{ counts: { memoryCandidates: number } }>("inbox.summary", {})).counts.memoryCandidates, 1);
  assert.equal((await workspace((c) => c.query("select 1 from domain_events where subject_ref = $1", [result.memory_ref]))).rowCount, 1);
});

test("0036 reruns cleanly and forces RLS on every lifecycle table", async () => {
  await pool.query(readFileSync(new URL("../../../packages/db/migrations/0036_memories_events_and_deletion_ledger.sql", import.meta.url), "utf8"));
  const tables = ["memories", "memory_revisions", "domain_events", "event_subscriptions", "deleted_resources"];
  const rls = await pool.query<{ enabled: boolean }>(`select relrowsecurity and relforcerowsecurity as enabled from pg_class
    where relnamespace = 'public'::regnamespace and relname = any($1::text[])`, [tables]);
  assert.equal(rls.rowCount, tables.length);
  assert.ok(rls.rows.every((row) => row.enabled));
  const appUrl = process.env.SYNO_RLS_TEST_APP_URL;
  if (!appUrl) return;
  const url = new URL(appUrl);
  url.pathname = dbUrl.pathname;
  const runtime = new pg.Pool({ connectionString: url.href });
  try {
    assert.equal((await runtime.query("select 1 from memories")).rowCount, 0);
    assert.equal((await withWorkspaceClient(runtime, workspaceId, (c) => c.query("select 1 from memories"))).rowCount, 1);
    const result = await registry.execute("memory.upsert", { kind: "episode", content: "Runtime role can publish an event",
      sourceRefs: evidence, tags: ["work"] }, { ...context("owner"), pool: runtime });
    assert.equal((result as { status: string }).status, "candidate");
  } finally {
    await runtime.end();
  }
});

test("IT-04 owner and two-bot isolation, duplicate candidates, historical ACL and recall", async () => {
  const secret = await create({ content: "candidate-unique-needle" }, "botA");
  const duplicate = await create({ content: "candidate-unique-needle" }, "botB");
  assert.deepEqual(duplicate, secret);
  const bot = await create({ visibility: "bot", bot_principal_ref: "syno:principal:" + principals.botB.id }, "botB");
  await assert.rejects(op("memory.get", { memoryId: memoryId(bot.memory_ref) }, "botA"), { code: "not_found" });
  await assert.rejects(op("memory.get", { memoryId: memoryId(secret.memory_ref) }, "botA"), { code: "not_found" });
  assert.deepEqual((await data(contract("/memories/list", { status: "candidate" }, "botA"))).items, []);
  assert.deepEqual((await data(contract("/memories/list", { status: "candidate" }, "botB"))).items.map((item: { memory_ref: string }) => item.memory_ref), [bot.memory_ref]);
  assert.deepEqual((await op<{ hits: unknown[] }>("search", { query: "candidate-unique-needle" })).hits, []);
  assert.deepEqual((await op<{ memories: unknown[] }>("context.pack", {})).memories, []);
  await data(review(bot.memory_ref));
  await data(review(secret.memory_ref));
  assert.deepEqual((await data(contract("/memories/list", {}, "botA"))).items, []);
  assert.equal((await data(contract("/memories/list", {}, "botB"))).items[0].memory_ref, bot.memory_ref);
  await assert.rejects(op("memory.get", { memoryId: memoryId(bot.memory_ref) }, "botA", "owner"), { code: "not_found" });
  const firstRevision = await op<{ status: string }>("memory.get", { memoryId: memoryId(bot.memory_ref), revision: 1 });
  assert.equal(firstRevision.status, "candidate");
  const audit = await op<{ changes: Array<{ payload: { memoryId?: string } }> }>("change.list", {}, "botA");
  assert.ok(audit.changes.every((change) => change.payload.memoryId !== memoryId(secret.memory_ref)));
  const disabled = await op<{ memories: unknown[] }>("context.pack", { includeMemories: false });
  assert.deepEqual(disabled.memories, []);
});

test("contradictions use CAS and temporal intervals, and deletion overrides historical queries", async () => {
  const old = await create({ semantic_key: "release-day", content: "Tuesday", valid_from: "2020-01-01T00:00:00Z" });
  await data(review(old.memory_ref));
  const current = await create({ semantic_key: "release-day", content: "Thursday", valid_from: "2021-01-01T00:00:00Z" });
  const conflict = await review(current.memory_ref);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.deepEqual(conflict.json().error.conflictingMemoryIds, [memoryId(old.memory_ref)]);
  await data(review(current.memory_ref, { supersedeConflicts: true }));
  const list = (as_of?: string) => data(contract("/memories/list", { semantic_key: "release-day", as_of }));
  assert.deepEqual((await list("2020-06-01T00:00:00Z")).items.map((item: { content: string }) => item.content), ["Tuesday"]);
  assert.deepEqual((await list()).items.map((item: { content: string }) => item.content), ["Thursday"]);
  const erased = await data(contract("/memories/delete", { memory_ref: old.memory_ref, expected_version: 3 }));
  assert.equal(erased.status, "deleted");
  assert.deepEqual((await list("2020-06-01T00:00:00Z")).items, []);
  await assert.rejects(op("memory.get", { memoryId: memoryId(old.memory_ref), revision: 2 }), { code: "not_found" });
});

test("a deleted source immediately shields list, context, and issued export tickets", async () => {
  const doc = await op<{ node: { id: string } }>("node.create", { spaceId, type: "doc", title: "private evidence" });
  const ref = "syno:document:" + doc.node.id;
  const candidate = await create({ semantic_key: "evidence-dependent", source_refs: [ref] });
  await data(review(candidate.memory_ref));
  const pack = () => op<{ memories: Array<{ memoryId: string }> }>("context.pack", { tokenBudget: 4000 });
  assert.ok((await pack()).memories.some((item) => item.memoryId === memoryId(candidate.memory_ref)));
  const ticket = await data(contract("/memories/export", { refs: [candidate.memory_ref] }));
  const download = () => app.inject({ method: "GET", url: ticket.download_path, headers: { authorization: "Bearer " + tokens.owner.token } });
  assert.equal((await download()).statusCode, 200);
  await op("node.delete", { nodeId: doc.node.id });
  assert.deepEqual((await data(contract("/memories/list", { semantic_key: "evidence-dependent" }))).items, []);
  assert.ok(!(await pack()).memories.some((item) => item.memoryId === memoryId(candidate.memory_ref)));
  assert.equal((await download()).statusCode, 403);
  await op("node.purge", { nodeId: doc.node.id });
  const revoked = await contract("/memories/upsert", { kind: "fact", content: "Revoked source", source_refs: [ref], expected_version: 0 });
  assert.equal(revoked.statusCode, 403);
});

test("subscription read, acknowledgement, replay, epoch revocation and receipt", async () => {
  const target = await create();
  const sub = await data(contract("/events/subscribe", { name: "deletions", types: ["syno.resource.deleted"] }));
  const command = { memory_ref: target.memory_ref, expected_version: 1, idempotency_key: "receipt-delete" };
  const erased = await data(contract("/memories/delete", command));
  assert.deepEqual(await data(contract("/memories/delete", command)), erased);
  const receipt = () => data(contract("/deletions/receipt", { deletion_ref: erased.deletion_ref }));
  assert.equal((await receipt()).status, "pending");
  const read = await data(contract("/events/read", { subscription_ref: sub.subscription_ref, cursor: sub.cursor }));
  const event = read.events.find((item: { subject: string }) => item.subject === target.memory_ref);
  assert.ok(event);
  assert.deepEqual(event.source_refs, []);
  assert.deepEqual(Object.keys(event.data).sort(), ["deletion_ref", "request_id"]);
  assert.equal(event.data.deletion_ref, erased.deletion_ref);
  const ack = { subscription_ref: sub.subscription_ref, event_id: event.event_id, idempotency_key: "ack-delete" };
  assert.deepEqual(await data(contract("/events/ack", ack)), await data(contract("/events/ack", ack)));
  assert.equal((await receipt()).status, "complete");
  const replay = await data(contract("/events/replay", { subscription_ref: sub.subscription_ref, from_seq: 0 }));
  assert.deepEqual(replay.events.find((item: { event_id: string }) => item.event_id === event.event_id), event);
  await workspace((c) => c.query("update principals set allow_tags = '{}' where id = $1", [principals.botA.id]));
  const expired = await contract("/events/read", { subscription_ref: sub.subscription_ref, cursor: read.next_cursor });
  assert.equal(expired.statusCode, 409);
  assert.equal(expired.json().error.code, "cursor_expired");
  const renewed = await data(contract("/events/subscribe", { name: "deletions", types: ["syno.resource.deleted"] }));
  assert.equal(renewed.subscription_ref, sub.subscription_ref);
  assert.deepEqual((await data(contract("/events/read", { subscription_ref: renewed.subscription_ref, cursor: renewed.cursor }))).events, []);
});

test("mixed audit formulas detect tampering and verify after irreversible document scrubbing", async () => {
  // A separate workspace lets us seed a pre-0036 head before exercising the new format.
  const ws = ulid();
  const owner = ulid();
  const space = ulid();
  const db = <T>(run: (c: pg.PoolClient) => Promise<T>) => withWorkspaceClient(pool, ws, run);
  const principal = await db(async (c) => {
    await c.query("insert into workspaces (id,slug,name) values ($1,$1,'Audit history')", [ws]);
    const principal = (await c.query<PrincipalRow>(`insert into principals (id,workspace_id,kind,handle,display_name)
      values ($1,$2,'human','owner','Owner') returning *`, [owner, ws])).rows[0]!;
    await c.query(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
      values ($1,$2,'principal:'||$3,'owner','workspace:'||$2,$3)`, [ulid(), ws, owner]);
    await c.query("insert into spaces (id,workspace_id,name,sort_key,created_by) values ($1,$2,'Mixed','a0',$3)", [space, ws, owner]);
    const payload = { legacy: true };
    const meta = { workspaceId: ws, principalId: owner, credentialId: null, sessionId: null, nodeId: null, op: "legacy", riskClass: 1, status: "applied" };
    const hash = sha256Hex(canonicalJson({ prevHash: null, meta, payload, inverse: null }));
    await c.query(`insert into changes (id,workspace_id,principal_id,op,risk_class,status,payload,hash)
      values ($1,$2,$3,'legacy',1,'applied',$4,$5)`, [ulid(), ws, owner, payload, hash]);
    return principal;
  });
  const execute = <T>(name: string, input: unknown) => registry.execute(name, input, { ...context("owner"), principal }) as Promise<T>;
  const doc = await execute<{ node: { id: string }; changeId: string }>("node.create", { type: "doc", spaceId: space, title: "private audit title" });
  const verify = () => db((c) => verifyAuditChain(c, ws));
  assert.equal((await verify()).ok, true);
  const memory = await execute<{ memoryId: string }>("memory.upsert", { kind: "episode", content: "discard on rollback", sourceRefs: evidence });
  const ledgerBefore = readFileSync(process.env.SYNO_DELETION_LEDGER_PATH!, "utf8");
  await assert.rejects(db(async (c) => {
    await registry.execute("memory.delete", { memoryId: memory.memoryId, expectedRevision: 1 }, { ...context("owner"), principal },
      (run) => run(c));
    throw new Error("rollback after deletion");
  }), /rollback after deletion/);
  assert.equal(readFileSync(process.env.SYNO_DELETION_LEDGER_PATH!, "utf8"), ledgerBefore);
  assert.equal((await execute<{ status: string }>("memory.get", { memoryId: memory.memoryId })).status, "candidate");
  const original = (await db((c) => c.query("select payload from changes where id = $1", [doc.changeId]))).rows[0].payload;
  await db((c) => c.query("update changes set payload = '{}' where id = $1", [doc.changeId]));
  assert.equal((await verify()).ok, false);
  await db((c) => c.query("update changes set payload = $2 where id = $1", [doc.changeId, original]));
  await execute("node.delete", { nodeId: doc.node.id });
  const deliveryId = ulid();
  await db(async (c) => {
    const subscription = ulid();
    const derived = ulid();
    await c.query(`insert into webhook_subscriptions (id,workspace_id,name,target_url,signing_secret,created_by)
      values ($1,$2,'scrub-test','https://example.invalid','unused',$3)`, [subscription, ws, owner]);
    await c.query(`insert into outbox_events (id,workspace_id,change_id,op,risk_class,actor_id,actor_kind,node_id,node_title,payload)
      select $1,$2,id,'node.taintedStale',1,$3,'human',$4,'private audit title','{"title":"private audit title"}'::jsonb
      from changes where workspace_id = $2 and op = 'legacy'`, [derived, ws, owner, doc.node.id]);
    await c.query(`insert into webhook_deliveries (id,workspace_id,subscription_id,outbox_id,event_op,request_body,response_excerpt)
      values ($1,$2,$3,$4,'node.taintedStale','{"title":"private audit title"}'::jsonb,'private audit title')`,
    [deliveryId, ws, subscription, derived]);
  });
  await execute("node.purge", { nodeId: doc.node.id });
  assert.equal((await verify()).ok, true);
  const audits = await db((c) => c.query("select payload, inverse, after_doc, content_scrubbed_at from changes where node_id = $1", [doc.node.id]));
  assert.ok(audits.rows.every((row) => row.payload.scrubbed && row.inverse === null && row.after_doc === null && row.content_scrubbed_at));
  const outbox = await db((c) => c.query("select payload, node_title from outbox_events where node_id = $1", [doc.node.id]));
  assert.ok(outbox.rows.every((row) => Object.keys(row.payload).length === 0 && row.node_title === null));
  const delivery = await db((c) => c.query("select request_body, response_excerpt from webhook_deliveries where id = $1", [deliveryId]));
  assert.deepEqual(delivery.rows, [{ request_body: { scrubbed: true }, response_excerpt: null }]);
});

test("project tags, candidate CAS, cursor filters and invalidation use current access", async () => {
  const candidate = await create({ visibility: "project", space_ref: "syno:space:" + spaceId, semantic_key: "project-test" });
  const update = { memory_ref: candidate.memory_ref, expected_version: 1, kind: "fact", content: "updated project fact", source_refs: evidence };
  const updated = await data(contract("/memories/upsert", update));
  assert.equal(updated.revision, 2);
  assert.equal((await contract("/memories/upsert", update)).statusCode, 409);
  await data(review(candidate.memory_ref, { expected_version: 2 }));
  const scopeDenied = await contract("/memories/list", { tags: ["work"] }, "botB");
  assert.deepEqual(scopeDenied.json().data.items, []);
  assert.equal((await data(contract("/memories/list", { semantic_key: "project-test" }, "botB"))).items[0].content, update.content);
  const first = await data(contract("/memories/list", { limit: 1 }));
  assert.ok(first.next_cursor);
  const second = await data(contract("/memories/list", { limit: 1, cursor: first.next_cursor }));
  assert.notEqual(second.items[0].memory_ref, first.items[0].memory_ref);
  const changed = await contract("/memories/list", { limit: 1, cursor: first.next_cursor, kind: "episode" });
  assert.equal(changed.json().error.code, "cursor_expired");
  const invalidated = await data(contract("/memories/invalidate", { memory_ref: candidate.memory_ref, expected_version: 3, reason: "No longer valid" }));
  assert.equal(invalidated.status, "superseded");
  assert.deepEqual((await data(contract("/memories/list", { semantic_key: "project-test" }, "botB"))).items, []);
});

test("V1 document mutations emit redacted events and permanently delete trashed documents", async () => {
  const doc = await data(contract("/documents/create", { space_ref: "syno:space:" + spaceId,
    title: "private document title", markdown: "private document body" }));
  const updated = await data(contract("/documents/update", { ref: doc.ref, expected_version: doc.revision,
    title: "private replacement title", markdown: "private replacement body", request_id: "doc-update" }));
  const sub = await data(contract("/events/subscribe", { name: "document-updates", types: ["syno.document.updated"] }));
  const read = await data(contract("/events/read", { subscription_ref: sub.subscription_ref, cursor: sub.cursor }));
  const events = read.events.filter((event: { subject: string }) => event.subject === doc.ref);
  assert.deepEqual(events.map((event: { revision: number }) => event.revision), [doc.revision, updated.revision]);
  assert.equal(events.at(-1).data.request_id, "doc-update");
  assert.ok(!JSON.stringify(events).includes("private"));
  const soft = await data(contract("/documents/delete", { ref: doc.ref, expected_version: updated.revision }));
  const request = { ref: doc.ref, expected_version: soft.revision, permanent: true, idempotency_key: "purge-trashed" };
  const erased = await data(contract("/documents/delete", request));
  assert.match(erased.deletion_ref, /^syno:deletion:/);
  assert.deepEqual(await data(contract("/documents/delete", request)), erased);
  const receipt = await data(contract("/deletions/receipt", { deletion_ref: erased.deletion_ref }));
  assert.equal(receipt.resource_ref, doc.ref);
  assert.ok(!JSON.stringify(receipt).includes("private"));
});

test("document proposals reject memory operations before appending any change", async () => {
  const doc = await op<{ node: { id: string } }>("node.create", { spaceId, title: "Proposal boundary" });
  const count = async () => (await workspace((c) => c.query("select count(*)::int as count from changes"))).rows[0].count;
  const before = await count();
  for (const name of ["memory.upsert", "memory_upsert", "memory.review"]) {
    await assert.rejects(op("proposal.create", { changes: [
      { op: "node.updateTitle", input: { nodeId: doc.node.id, title: "Never recorded" } },
      { op: name, input: { kind: "fact", content: "Private proposal input", sourceRefs: evidence } },
    ] }), { code: "bad_request" });
  }
  assert.equal(await count(), before);
});

test("permanent document proposals describe irreversible removal of the whole subtree", async () => {
  const doc = await op<{ node: { id: string } }>("node.create", { spaceId, title: "Permanent proposal" });
  const child = await op<{ node: { id: string } }>("node.create", { spaceId, parentId: doc.node.id, title: "Child already in trash" });
  await op("node.delete", { nodeId: child.node.id });
  const result = await op<{ proposal: { id: string } }>("proposal.create", {
    changes: [{ op: "node.delete", input: { nodeId: doc.node.id, permanent: true } }],
  });
  const list = await op<{ proposals: Array<{ id: string; title: string; changes: Array<{ effects: Array<{ text: string }> }> }> }>("proposal.list", {});
  const proposal = list.proposals.find((item) => item.id === result.proposal.id)!;
  assert.match(proposal.title, /永久删除.*1 个子页面.*不可恢复/);
  const descriptions = proposal.changes.flatMap((change) => change.effects.map((effect) => effect.text)).join("\n");
  assert.match(descriptions, /永久删除.*不可恢复/);
  assert.match(descriptions, /连带永久删除.*Child already in trash/);
});

test("unconfirmed memories cannot enter historical recall through invalidation", async () => {
  const active = await create({ valid_from: "2020-01-01T00:00:00Z" });
  await data(review(active.memory_ref));
  const candidate = await create({ semantic_key: "unconfirmed-invalidation", valid_from: "2020-01-01T00:00:00Z" });
  const rejected = await create({ semantic_key: "unconfirmed-invalidation-rejected", valid_from: "2020-01-01T00:00:00Z" });
  await data(review(rejected.memory_ref, { decision: "reject" }));
  const rejectedInvalidation = await contract("/memories/invalidate", { memory_ref: rejected.memory_ref, expected_version: 2, reason: "Already rejected" });
  assert.equal(rejectedInvalidation.statusCode, 409, rejectedInvalidation.body);
  const erased = await data(contract("/memories/delete", { memory_ref: rejected.memory_ref, expected_version: 2 }));
  for (const [memory_ref, expected_version] of [[candidate.memory_ref, 1], [erased.memory_ref, 3]] as const) {
    const response = await contract("/memories/invalidate", { memory_ref, expected_version, reason: "Replacement submitted",
      superseded_by_memory_ref: active.memory_ref, valid_to: "2022-01-01T00:00:00Z" });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error.code, "conflict");
  }
  assert.deepEqual((await data(contract("/memories/list", { as_of: "2021-01-01T00:00:00Z", semantic_key: "unconfirmed-invalidation" }))).items, []);
  assert.equal((await op<{ status: string }>("memory.get", { memoryId: memoryId(candidate.memory_ref) })).status, "candidate");
});

test("workspace reviewers inherit project approval and inbox counts across owners", async () => {
  const creatorId = ulid();
  const approverId = ulid();
  const [creator, approver] = await workspace(async (c) => {
    const result = await c.query<PrincipalRow>(`insert into principals (id,workspace_id,kind,handle,display_name)
      values ($1,$3,'human','project-creator','Project creator'),($2,$3,'human','project-approver','Project approver') returning *`,
    [creatorId, approverId, workspaceId]);
    await c.query(`insert into grants (id,workspace_id,subject,relation,object,granted_by)
      values ($1,$5,'principal:'||$3,'viewer','space:'||$6,$7),($2,$5,'principal:'||$4,'approver','workspace:'||$5,$7)`,
    [ulid(), ulid(), creatorId, approverId, workspaceId, spaceId, principals.owner.id]);
    return [result.rows[0]!, result.rows[1]!];
  });
  const execute = <T>(principal: PrincipalRow, name: string, input: unknown) =>
    registry.execute(name, input, { ...context("owner"), principal }) as Promise<T>;
  const count = async (principal: PrincipalRow, name: string) => (await execute<{ counts: { memoryCandidates: number } }>(principal, name, {})).counts.memoryCandidates;
  const before = await count(principals.owner, "inbox.summary");
  const make = (content: string) => execute<{ memoryId: string }>(creator, "memory.upsert", { kind: "fact", tags: ["personal"],
    visibility: "project", spaceId, content, sourceRefs: evidence });
  const first = await make("Workspace owner approval");
  const second = await make("Workspace approver inherited approval");
  assert.equal(await count(principals.owner, "inbox.summary"), before + 2);
  assert.equal(await count(approver, "inbox.list"), 2);
  await data(review("syno:memory:" + first.memoryId));
  assert.equal(await count(approver, "inbox.summary"), 1);
  await execute(approver, "memory.review", { memoryId: second.memoryId, expectedRevision: 1, decision: "confirm" });
  assert.equal(await count(approver, "inbox.list"), 0);
});

test("session undo preserves a space containing a project memory", async () => {
  const sessionId = ulid();
  await workspace((c) => c.query(`insert into agent_sessions (id,workspace_id,principal_id,title,status)
    values ($1,$2,$3,'Space creation','closed')`, [sessionId, workspaceId, principals.botB.id]));
  const result = await registry.execute("space.create", { name: "Project memories", defaultTags: ["personal"] },
    { ...context("owner"), sessionId }) as { space: { id: string } };
  const { memoryId } = await op<{ memoryId: string }>("memory.upsert", { kind: "fact", tags: ["personal"], visibility: "project",
    spaceId: result.space.id, content: "A project memory prevents space removal", sourceRefs: evidence });
  const undo = await op<{ reverted: number; skipped: number }>("session.undo", { sessionId });
  assert.deepEqual([undo.reverted, undo.skipped], [0, 1]);
  assert.equal((await op<{ spaceId: string }>("memory.get", { memoryId })).spaceId, result.space.id);
});

test("human management can list and erase active memories outside their validity window", async () => {
  async function confirmTimedMemory(content: string, validFrom: string, validTo?: string) {
    const candidate = await op<{ memoryId: string; revision: number }>("memory.upsert", {
      kind: "fact", tags: ["personal"], visibility: "bot", botPrincipalId: principals.botB.id, spaceId,
      content, sourceRefs: evidence, validFrom, validTo,
    });
    const active = await op<{ revision: number; status: string }>("memory.review", {
      memoryId: candidate.memoryId, expectedRevision: candidate.revision, decision: "confirm",
    });
    assert.equal(active.status, "active");
    return { memoryId: candidate.memoryId, revision: active.revision };
  }

  const expired = await confirmTimedMemory("Expired observation", "2020-01-01T00:00:00Z", "2021-01-01T00:00:00Z");
  const current = await confirmTimedMemory("Current observation", "2022-01-01T00:00:00Z");
  const future = await confirmTimedMemory("Upcoming observation", new Date(Date.now() + 86_400_000).toISOString());
  const fixtureIds = [expired.memoryId, current.memoryId, future.memoryId].sort();
  const fixtureMatches = (items: Array<{ memoryId: string }>) => items.map((item) => item.memoryId)
    .filter((id) => fixtureIds.includes(id)).sort();

  const list = (options: Record<string, unknown>, actor: Actor = "owner") =>
    op<{ memories: Array<{ memoryId: string }> }>("memory.list", { spaceId, status: "active", limit: 100, ...options }, actor);
  assert.deepEqual(fixtureMatches((await list({})).memories), [current.memoryId]);
  assert.deepEqual(fixtureMatches((await list({ includeOutOfWindow: false })).memories), [current.memoryId]);
  assert.deepEqual(fixtureMatches((await list({ includeOutOfWindow: true })).memories), fixtureIds);
  assert.deepEqual(fixtureMatches((await list({ includeOutOfWindow: true }, "botB")).memories), [current.memoryId]);
  assert.deepEqual(fixtureMatches((await list({ includeOutOfWindow: true, asOf: "2020-06-01T00:00:00Z" })).memories), [expired.memoryId]);

  for (const actor of ["owner", "botB"] as const) {
    const pack = await op<{ memories: Array<{ memoryId: string }> }>("context.pack", { spaceId }, actor);
    assert.deepEqual(fixtureMatches(pack.memories), [current.memoryId]);
  }
  const automationPolicy = await data(contract("/memories/list", { status: "active", space_ref: "syno:space:" + spaceId }, "botB"));
  assert.deepEqual(fixtureMatches(automationPolicy.items.map((item: { memory_ref: string }) => ({ memoryId: memoryId(item.memory_ref) }))), [current.memoryId]);

  const erased = await op<{ status: string }>("memory.delete", { memoryId: expired.memoryId, expectedRevision: expired.revision });
  assert.equal(erased.status, "deleted");
  assert.deepEqual(fixtureMatches((await list({ includeOutOfWindow: true })).memories), [current.memoryId, future.memoryId].sort());
});

test("tag-only search and quick capture keep inherited and captured tags searchable", async () => {
  const { node } = await op<{ node: { id: string } }>("node.create", {
    type: "doc", spaceId, title: "Capture fixture", props: { captureInbox: true }, tags: ["玩乐"],
  });
  const { node: captured } = await op<{ node: { ownTags: string[]; props: { tags: string[] } } }>("node.patchBlocks", {
    nodeId: node.id, captureTags: ["玩乐", "Batch B capture"],
    patches: [{ op: "insert", block: { type: "paragraph", text: "A captured thought" } }],
  });
  assert.deepEqual(captured.ownTags, ["玩乐", "Batch B capture"]);
  assert.deepEqual(captured.props.tags, captured.ownTags);
  const find = (tags: string[], actor: Actor = "owner") => op<{ hits: Array<{ nodeId: string; tags: string[] }> }>("search", {
    query: "", tags, tagMatch: "all",
  }, actor);
  const { hits } = await find(["personal", "Batch B capture"], "botB");
  assert.deepEqual(hits.map((hit) => hit.nodeId), [node.id]);
  assert.ok(hits[0]?.tags.includes("personal"));
  assert.deepEqual((await find(["Batch B capture", "工作"])).hits, []);
});

test("memory text search finds matching active and currently valid memories before limiting", async () => {
  const older = await create({ content: "Observation: Quartz Relay", tags: ["工作", "读书"] });
  await data(review(older.memory_ref));
  const semantic = await create({ content: "Another observation", semantic_key: "quartz relay documentation", tags: ["工作", "读书"] });
  await data(review(semantic.memory_ref));
  const tag = await create({ content: "Tagged observation", tags: ["工作", "读书", "Quartz Relay"] });
  await data(review(tag.memory_ref));
  const expired = await create({ content: "Expired Quartz Relay", valid_from: "2020-01-01T00:00:00Z",
    valid_to: "2021-01-01T00:00:00Z", tags: ["工作", "读书"] });
  await data(review(expired.memory_ref));
  await create({ content: "Candidate Quartz Relay", tags: ["工作", "读书"] });
  for (let index = 0; index < 8; index++) {
    const newer = await create({ content: "Unrelated observation " + index, tags: ["工作", "读书"] });
    await data(review(newer.memory_ref));
  }
  const { memories } = await op<{ memories: Array<{ memoryId: string }> }>("memory.list", {
    status: "active", query: " QUARTZ RELAY ", tags: ["工作", "读书"], tagMatch: "all", limit: 8,
  });
  assert.deepEqual(new Set(memories.map(({ memoryId }) => memoryId)), new Set([
    older.memory_ref, semantic.memory_ref, tag.memory_ref,
  ].map(memoryId)));
});

test("memory tag policy protects project recall and promotion copies tags and evidence", async () => {
  const tags = ["personal", "idea", "隐私"];
  const content = "Promoted memory observation\nAdditional details";
  const { node: source } = await op<{ node: { id: string } }>("node.create", { type: "doc", spaceId, title: "Source note" });
  const { memory_ref: ref } = await create({ tags, content, visibility: "project", sensitivity: "restricted",
    space_ref: "syno:space:" + spaceId, source_refs: [...evidence, "syno:document:" + source.id] });
  await data(review(ref));
  const request = { memory_ref: ref, tags: ["idea", "personal"] };
  assert.deepEqual((await data(contract("/memories/get", request, "botB"))).tags, tags);
  const published = await op<{ node: { id: string; ownTags: string[]; sensitivity: string }; memoryId: string }>("memory.promoteToNode", {
    memoryId: memoryId(ref), spaceId, title: "Promoted note",
  });
  assert.equal(published.memoryId, memoryId(ref));
  assert.deepEqual(published.node.ownTags, tags);
  assert.equal(published.node.sensitivity, "restricted");
  const audit = await workspace((c) => c.query("select payload from changes where node_id = $1 and op = 'node.create'", [published.node.id]));
  assert.deepEqual(audit.rows[0]?.payload.promotedFromMemory, { memoryId: memoryId(ref), revision: 2 });
  assert.ok(!JSON.stringify(audit.rows[0]?.payload).includes("Additional details"));
  const note = await data(contract("/documents/get", { ref: "syno:document:" + published.node.id, include_markdown: true }));
  assert.match(note.markdown, /Promoted memory observation/);
  assert.match(note.markdown, /Additional details/);
  assert.ok(note.markdown.includes(evidence[0]!));
  assert.ok(note.markdown.includes("来源出处"));
  assert.ok(note.markdown.includes("(/p/" + source.id + ")"));
  const { backlinks } = await op<{ backlinks: Array<{ sourceNodeId: string; kind: string }> }>("node.backlinks", { nodeId: source.id });
  assert.ok(backlinks.some((edge) => edge.sourceNodeId === published.node.id && edge.kind === "references"));
  await workspace((c) => c.query("update principals set deny_tags = array['隐私'] where id = $1", [principals.botB.id]));
  try {
    assert.equal((await contract("/memories/get", request, "botB")).statusCode, 404);
    for (const [name, args] of [["memory.list", { tags: ["idea"] }], ["context.pack", { spaceId, tags: ["idea"] }]] as const) {
      assert.ok(!JSON.stringify(await op(name, args, "botB")).includes(memoryId(ref)));
      assert.ok(!JSON.stringify(await op(name, args, "owner", "botB")).includes(memoryId(ref)));
    }
    const sub = await data(contract("/events/subscribe", { name: "memory-tag-deny", tag_filter: ["idea"],
      types: ["syno.memory.updated"] }, "botB"));
    const events = await data(contract("/events/read", { subscription_ref: sub.subscription_ref }, "botB"));
    assert.ok(events.events.every((event: { subject: string }) => event.subject !== ref));
    assert.equal((await data(contract("/memories/get", request))).sensitivity, "restricted");
  } finally {
    await workspace((c) => c.query("update principals set deny_tags = '{}' where id = $1", [principals.botB.id]));
  }
});

test("all-tag subscriptions keep their filter across read, replay, ack, and receipts after a purge", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Untagged deletion space" });
  const make = async (tags: string[]) => data(contract("/documents/create", {
    title: "Deletion fixture", tags, space_ref: "syno:space:" + space.id,
  }));
  const matching = await make(["personal", "purge-fixture"]);
  const partial = await make(["personal"]);
  const subscribe = (name: string, tag_match?: "all") => data(contract("/events/subscribe", {
    name, ...(tag_match ? { tag_filter: ["personal", "purge-fixture"], tag_match } : { tags: ["personal", "purge-fixture"] }),
    types: ["syno.resource.deleted"],
  }, "botB"));
  await subscribe("purge-all", "all");
  await subscribe("purge-any");
  const purge = (doc: { ref: string; revision: number }) => data(contract("/documents/delete", {
    ref: doc.ref, expected_version: doc.revision, permanent: true,
  }));
  const one = await purge(matching);
  const two = await purge(partial);
  const all = await subscribe("purge-all", "all");
  const any = await subscribe("purge-any");
  const { events, next_cursor } = await data(contract("/events/read", { subscription_ref: all.subscription_ref, cursor: all.cursor }, "botB"));
  assert.deepEqual(events.map((event: { subject: string }) => event.subject), [matching.ref]);
  const anyEvents = await data(contract("/events/read", { subscription_ref: any.subscription_ref, cursor: any.cursor }, "botB"));
  const fixtureEvents = anyEvents.events.filter((event: { subject: string }) => [matching.ref, partial.ref].includes(event.subject));
  assert.deepEqual(fixtureEvents.map((event: { subject: string }) => event.subject), [matching.ref, partial.ref]);
  assert.deepEqual((await data(contract("/events/replay", { subscription_ref: all.subscription_ref, cursor: all.cursor }, "botB"))).events, events);
  const denied = { subscription_ref: all.subscription_ref, event_id: fixtureEvents[1].event_id };
  assert.equal((await contract("/events/ack", denied, "botB")).statusCode, 404);
  assert.equal((await contract("/events/replay", { subscription_ref: all.subscription_ref, after_event_id: denied.event_id }, "botB")).statusCode, 404);
  await data(contract("/events/ack", { subscription_ref: all.subscription_ref, cursor: next_cursor }, "botB"));
  const receipt = (deletion_ref: string) => data(contract("/deletions/receipt", { deletion_ref }, "botB"));
  assert.ok((await receipt(one.deletion_ref)).consumers.some((entry: { subscription_ref: string; status: string }) =>
    entry.subscription_ref === all.subscription_ref && entry.status === "complete"));
  assert.ok((await receipt(two.deletion_ref)).consumers.every((entry: { subscription_ref: string }) => entry.subscription_ref !== all.subscription_ref));
});

test("project memories use the space grant and effective item tags for submit, list, get, and events", async () => {
  const { space } = await op<{ space: { id: string } }>("space.create", { name: "Untagged project memory space" });
  const space_ref = "syno:space:" + space.id;
  const submitted = await create({ visibility: "project", space_ref }, "botB");
  const lookup = { memory_ref: submitted.memory_ref };
  assert.equal((await data(contract("/memories/get", lookup, "botB"))).status, "candidate");
  assert.equal((await data(contract("/memories/list", { status: "candidate", space_ref }, "botB"))).items[0].memory_ref, submitted.memory_ref);
  await data(review(submitted.memory_ref));
  const sub = await data(contract("/events/subscribe", { name: "project-grant", tag_filter: ["personal"], types: ["syno.memory.updated"] }, "botB"));
  assert.ok((await data(contract("/events/read", { subscription_ref: sub.subscription_ref, cursor: sub.cursor }, "botB"))).events
    .some((event: { subject: string }) => event.subject === submitted.memory_ref));

  await op("space.update", { spaceId: space.id, defaultTags: ["personal"] });
  const inherited = await create({ visibility: "project", space_ref, tags: ["inheritance-fixture"] }, "botB");
  assert.equal((await data(contract("/memories/get", { memory_ref: inherited.memory_ref, tags: ["personal"] }, "botB"))).memory_ref, inherited.memory_ref);
  await workspace((c) => c.query("update principals set deny_tags = array['private-default'] where id = $1", [principals.botB.id]));
  try {
    await op("space.update", { spaceId: space.id, defaultTags: ["personal", "private-default"] });
    assert.equal((await contract("/memories/get", lookup, "botB")).statusCode, 404);
    const denied = await contract("/memories/upsert", { visibility: "project", space_ref, tags: ["personal"],
      kind: "fact", content: "Denied by inherited tag", source_refs: evidence }, "botB");
    assert.equal(denied.statusCode, 403, denied.body);
  } finally {
    await workspace((c) => c.query("update principals set deny_tags = '{}' where id = $1", [principals.botB.id]));
  }
});
