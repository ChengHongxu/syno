import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AddressInfo } from "node:net";
import { HocuspocusProvider, type HocuspocusProviderConfiguration } from "@hocuspocus/provider";
import { createPool, migrate, withReadClient, withSystemClient, withWorkspaceClient } from "@syno/db";
import { OperationRegistry } from "@syno/operations";
import { CollabStore } from "@syno/sync";
import { ulid } from "@syno/shared";
import WebSocket from "ws";
import * as Y from "yjs";
import { flushCollab } from "./collab.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";
import { createWorker } from "./worker.js";

const ownerUrl = process.env.SYNO_RLS_TEST_OWNER_URL;
const appUrl = process.env.SYNO_RLS_TEST_APP_URL;
const database = process.env.SYNO_RLS_TEST_RUNTIME_DB;
const skip = ownerUrl && appUrl && database ? false : "Configure the disposable syno_app runtime database";

test("syno_app serves password auth, public shares, collaboration and standalone worker queues", { skip, timeout: 30_000 }, async (t) => {
  const runtimeUrl = (base: string) => {
    const url = new URL(base);
    url.pathname = `/${database}`;
    return url.toString();
  };
  const runtimeOwnerUrl = runtimeUrl(ownerUrl!);
  const runtimeAppUrl = runtimeUrl(appUrl!);
  await migrate(runtimeOwnerUrl, () => {});
  const ownerPool = createPool(runtimeOwnerUrl);
  const pool = createPool(runtimeAppUrl);
  const { rows: [role] } = await pool.query(`select current_user as name, rolsuper, rolbypassrls,
         pg_has_role(current_user, c.relowner, 'member') as owner_member, c.relforcerowsecurity
    from pg_roles r cross join pg_class c where r.rolname = current_user and c.oid = 'nodes'::regclass`);
  assert.deepEqual(role, {
    name: "syno_app", rolsuper: false, rolbypassrls: false, owner_member: false, relforcerowsecurity: true,
  });

  const registry = new OperationRegistry();
  const cfg = loadConfig({ DATABASE_URL: runtimeAppUrl, PUBLIC_BASE_URL: "http://127.0.0.1", SYNO_COLLAB_DEBOUNCE_MS: "100" });
  const oldSetting = process.env.SYNO_DISABLE_INPROCESS_WORKER;
  process.env.SYNO_DISABLE_INPROCESS_WORKER = "true";
  const { app, collab } = buildServer(cfg, pool, registry);
  if (oldSetting === undefined) delete process.env.SYNO_DISABLE_INPROCESS_WORKER;
  else process.env.SYNO_DISABLE_INPROCESS_WORKER = oldSetting;

  const workspaces: string[] = [];
  const deliveries: Record<string, unknown>[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    deliveries.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(204).end();
  });
  let worker: ReturnType<typeof spawn> | undefined;
  let provider: HocuspocusProvider | undefined;
  t.after(async () => {
    provider?.destroy();
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, "exit");
      worker.kill("SIGTERM");
      await exited;
    }
    await app.close();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    await pool.end();
    try {
      await withSystemClient(ownerPool, (c) => c.query("delete from workspaces where id = any($1::text[])", [workspaces]));
    } finally {
      await ownerPool.end();
    }
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");

  const inject = async (method: "GET" | "POST", url: string, status: number, payload?: object, token?: string) => {
    const res = await app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
    assert.equal(res.statusCode, status, `${method} ${url}: ${res.body}`);
    return res;
  };
  const health = await inject("GET", "/health", 200);
  assert.equal(health.json().pendingMigrations, 0);
  assert.equal((await inject("GET", "/api/auth/status", 200)).json().initialized, false);

  const email = "runtime@example.test";
  const password = "runtime-password";
  const bootstrap = { workspaceName: "Runtime workspace", email, password };
  const created = await inject("POST", "/api/auth/bootstrap", 201, bootstrap);
  const principalId: string = created.json().principal.id;
  const ws = (await withSystemClient(ownerPool, async (c) => (await c.query<{ workspace_id: string }>(
    "select workspace_id from principals where id = $1", [principalId],
  )).rows[0]!.workspace_id));
  workspaces.push(ws);
  await inject("POST", "/api/auth/bootstrap", 409, bootstrap);
  const status = (await inject("GET", "/api/auth/status", 200)).json();
  assert.equal(status.initialized, true);
  assert.equal(status.hasPasswordLogin, true);
  await inject("POST", "/api/auth/login", 401, { email, password: "wrong" });
  const login = await inject("POST", "/api/auth/login", 200, { email, password });
  assert.match(String(login.headers["set-cookie"]), /HttpOnly/);
  const token: string = login.json().sessionToken;
  await inject("POST", "/api/auth/set-password", 200, { currentPassword: password, password: "new-runtime-password" }, token);
  await inject("POST", "/api/auth/login", 401, { email, password });
  const op = async (name: string, payload: object) => (await inject("POST", `/api/ops/${name}`, 200, payload, token)).json();
  const spaceId: string = (await op("space.list", {})).spaces[0].id;
  const nodeId: string = (await op("node.create", {
    spaceId, title: "Shared runtime document", blocks: [{ type: "paragraph", text: "Runtime document before collaboration" }],
  })).node.id;
  await inject("POST", "/api/presence/heartbeat", 200, { nodeId }, token);
  const agent = (await op("agent.create", { handle: "runtime-agent", displayName: "Runtime agent" })).agent;
  const delegated = await inject("POST", "/api/auth/agent-token", 200, { agentId: agent.id }, token);
  assert.equal(delegated.json().act_by, principalId);

  const neighbor = { workspace: ulid(), principal: ulid(), space: ulid(), node: ulid() };
  workspaces.push(neighbor.workspace);
  await withWorkspaceClient(ownerPool, neighbor.workspace, async (c) => {
    await c.query("insert into workspaces (id,slug,name) values ($1,$1,'Neighbor workspace')", [neighbor.workspace]);
    await c.query("insert into principals (id,workspace_id,kind,handle,display_name) values ($1,$2,'human','neighbor','Neighbor')",
      [neighbor.principal, neighbor.workspace]);
    await c.query("insert into spaces (id,workspace_id,name,sort_key,created_by) values ($1,$2,'Neighbor space','A',$3)",
      [neighbor.space, neighbor.workspace, neighbor.principal]);
    await c.query("insert into nodes (id,workspace_id,space_id,type,title,sort_key,created_by,updated_by) values ($1,$2,$3,'doc','Neighbor secret','A',$4,$4)",
      [neighbor.node, neighbor.workspace, neighbor.space, neighbor.principal]);
  });
  await inject("POST", "/api/ops/node.get", 404, { nodeId: neighbor.node }, token);
  await inject("POST", "/api/presence/heartbeat", 404, { nodeId: neighbor.node }, token);
  assert.equal((await pool.query("select id from nodes")).rowCount, 0);
  assert.equal((await withReadClient(pool, ws, (c) => c.query("select id from nodes where id = $1", [neighbor.node]))).rowCount, 0);

  const share = (await op("share.create", { targetType: "node", targetId: nodeId, allowComments: true, allowIndexing: true })).share;
  const sharePath = `/s/${share.token}`;
  assert.match((await inject("GET", sharePath, 200)).body, /Runtime document before collaboration/);
  await inject("GET", `${sharePath}/n/${neighbor.node}`, 404);
  await inject("GET", `${sharePath}/sitemap.xml`, 200);
  const comment = await app.inject({ method: "POST", url: `${sharePath}/comments`, headers: { accept: "application/json" },
    payload: { nodeId, authorName: "Guest", body: "Public comment survived RLS" } });
  assert.equal(comment.statusCode, 201, comment.body);
  assert.match((await inject("GET", sharePath, 200)).body, /Public comment survived RLS/);

  const doc = new Y.Doc();
  const options: HocuspocusProviderConfiguration & { WebSocketPolyfill: typeof WebSocket } = {
    url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/collab`,
    name: nodeId, document: doc, token, WebSocketPolyfill: WebSocket,
  };
  const connection = provider = new HocuspocusProvider(options);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Collaboration did not sync")), 5000);
    connection.on("synced", () => { clearTimeout(timer); resolve(); });
  });
  const paragraph = doc.getXmlFragment("content").get(0) as Y.XmlElement;
  paragraph.delete(0, paragraph.length);
  paragraph.insert(0, [new Y.XmlText("Runtime collaboration persisted")]);
  for (let i = 0; i < 50; i++) {
    await delay(100);
    await flushCollab({ hocuspocus: collab.hocuspocus });
    if ((await op("node.get", { nodeId })).text === "Runtime collaboration persisted") break;
  }
  assert.equal((await op("node.get", { nodeId })).text, "Runtime collaboration persisted");
  const store = new CollabStore(pool);
  const saved = new Y.Doc();
  Y.applyUpdate(saved, (await store.load(ws, nodeId))!);
  assert.match(saved.getXmlFragment("content").toString(), /Runtime collaboration persisted/);
  assert.equal(await store.load(neighbor.workspace, nodeId), null);
  assert.match((await inject("GET", sharePath, 200)).body, /Runtime collaboration persisted/);
  provider.destroy();
  provider = undefined;

  const targetUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/events`;
  const oldWebhookSetting = process.env.SYNO_ALLOW_LOCAL_WEBHOOKS;
  process.env.SYNO_ALLOW_LOCAL_WEBHOOKS = "true";
  try {
    await op("webhook.create", { name: "Runtime subscription", targetUrl, filterDsl: "op:node.updateProps", allowLocal: true });
  } finally {
    if (oldWebhookSetting === undefined) delete process.env.SYNO_ALLOW_LOCAL_WEBHOOKS;
    else process.env.SYNO_ALLOW_LOCAL_WEBHOOKS = oldWebhookSetting;
  }
  const event = (await op("automation.create", { name: "Runtime event", spaceId, triggerType: "event",
    filterDsl: "op:node.updateProps", actionType: "set_prop", actionConfig: { key: "eventRan", value: true } })).rule;
  const cron = (await op("automation.create", { name: "Runtime cron", spaceId, triggerType: "schedule",
    cronExpr: "*/5 * * * *", actionType: "set_prop", actionConfig: { nodeId, key: "cronRan", value: true } })).rule;
  await withWorkspaceClient(ownerPool, ws, async (c) => {
    await c.query("update automation_rules set next_run_at = now() - interval '1 minute' where id = $1", [cron.id]);
    await c.query("update nodes set review_due_at = now() - interval '1 minute' where id = $1", [nodeId]);
  });
  await op("node.updateProps", { nodeId, props: { seed: true } });

  const workerEntry = new URL("./worker.ts", import.meta.url);
  worker = spawn(process.execPath, ["--import", "tsx", workerEntry.pathname], {
    env: { ...process.env, DATABASE_URL: runtimeAppUrl, SYNO_AUTO_MIGRATE: "false",
      SYNO_OUTBOX_INTERVAL_MS: "500", SYNO_ALLOW_LOCAL_WEBHOOKS: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let workerErrors = "";
  worker.stderr!.on("data", (data: Buffer) => { workerErrors += data.toString(); });
  const queueState = () => withReadClient(pool, ws, async (c) => (await c.query(
    `select (select status from outbox_events where node_id = $1 and op = 'node.updateProps' order by seq limit 1) as outbox,
       (select count(*)::int from automation_runs where rule_id = $2 and status = 'success') as events,
       (select count(*)::int from automation_runs where rule_id = $3 and status = 'success') as cron,
       (select next_run_at > now() from automation_rules where id = $3) as rescheduled,
       (select status from webhook_deliveries where event_op = 'node.updateProps' order by created_at limit 1) as delivery,
       (select review_state from nodes where id = $1) as review`, [nodeId, event.id, cron.id],
  )).rows[0]);
  for (let i = 0; i < 75 && worker.exitCode === null; i++) {
    const state = await queueState();
    if (state.outbox === "processed" && state.events === 1 && state.cron === 1 && state.delivery === "success" && state.review === "stale") break;
    await delay(100);
  }
  assert.deepEqual(await queueState(), { outbox: "processed", events: 1, cron: 1, rescheduled: true, delivery: "success", review: "stale" }, workerErrors);
  assert.ok(deliveries.some((body) => body.workspaceId === ws && body.op === "node.updateProps"));
  const indexed: string[] = [];
  const embeddingWorker = createWorker(pool, { embeddingProvider: { model: "test", async embed(texts) {
    indexed.push(...texts);
    return texts.map(() => [0.1, 0.2, 0.3]);
  } }, onError(_task, err) { throw err; } });
  await embeddingWorker.runEmbeddingOnce();
  assert.ok(indexed.some((text) => text.includes("Runtime collaboration persisted")));
  assert.equal((await withReadClient(pool, ws, (c) => c.query("select node_id from node_embeddings where node_id = $1", [nodeId]))).rowCount, 1);
  assert.equal((await withReadClient(pool, neighbor.workspace, (c) => c.query("select node_id from node_embeddings where node_id = $1", [nodeId]))).rowCount, 0);

  await inject("POST", "/api/auth/logout", 200, {}, token);
  await inject("POST", "/api/ops/principal.whoami", 401, {}, token);
  await inject("POST", "/api/auth/login", 200, { email, password: "new-runtime-password" });
});
