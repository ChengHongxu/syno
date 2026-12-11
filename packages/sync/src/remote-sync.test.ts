import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SYNC_STATE_FILENAME,
  createHttpSyncTransport,
  RemoteSyncHttpError,
  parseFrontmatter,
  proposeRemoteSyncChanges,
  pullRemoteSpace,
  pullRemoteWorkspace,
  readSyncState,
  scanLocalSyncChanges,
  serializeFrontmatter,
  type RemoteChangeRecord,
  type RemoteNodeMeta,
  type RemoteSyncTransport,
} from "./remote-sync.js";

function makeTree(paragraphs: string[]) {
  const blocks: Record<string, unknown> = {};
  const root: string[] = [];
  paragraphs.forEach((text, i) => {
    const id = `blk_${i}`;
    root.push(id);
    blocks[id] = {
      id,
      type: "paragraph",
      content: [{ type: "text", text }],
      props: {},
      author: "human:test",
      children: [],
    };
  });
  return { version: 1, root, blocks };
}

interface MockServerFixture {
  spaces: Array<{ id: string; name: string }>;
  nodes: Map<string, { meta: RemoteNodeMeta; doc: unknown }>;
  changes: RemoteChangeRecord[];
  calls: Array<{ op: string; input: Record<string, unknown> }>;
  proposals: Array<Record<string, unknown>>;
  transport: RemoteSyncTransport;
}

function createMockServer(initial?: {
  spaces?: Array<{ id: string; name: string }>;
  nodes?: Array<{ meta: RemoteNodeMeta; doc: unknown }>;
  changes?: RemoteChangeRecord[];
}): MockServerFixture {
  const spaces = initial?.spaces ?? [{ id: "sp-1", name: "Engineering" }];
  const nodes = new Map<string, { meta: RemoteNodeMeta; doc: unknown }>();
  for (const item of initial?.nodes ?? []) {
    nodes.set(item.meta.id, item);
  }
  const changes: RemoteChangeRecord[] = [...(initial?.changes ?? [])];
  const calls: Array<{ op: string; input: Record<string, unknown> }> = [];
  const proposals: Array<Record<string, unknown>> = [];

  const transport: RemoteSyncTransport = {
    async callOp<TOutput = unknown>(
      opName: string,
      input: Record<string, unknown> = {},
    ): Promise<TOutput> {
      calls.push({ op: opName, input });

      if (opName === "space.list") {
        return { spaces } as TOutput;
      }

      if (opName === "change.list") {
        return { changes: [...changes] } as TOutput;
      }

      if (opName === "node.list") {
        const spaceId = String(input["spaceId"] ?? "");
        const list = [...nodes.values()]
          .map((x) => x.meta)
          .filter((n) => !spaceId || n.spaceId === spaceId);
        return { nodes: list, nextCursor: null } as TOutput;
      }

      if (opName === "node.get") {
        const nodeId = String(input["nodeId"]);
        const entry = nodes.get(nodeId);
        if (!entry) throw new Error(`node not found: ${nodeId}`);
        return {
          node: entry.meta,
          doc: input["includeDoc"] === false ? null : entry.doc,
          text: "",
        } as TOutput;
      }

      if (opName === "proposal.create") {
        proposals.push(input);
        return {
          proposal: {
            id: `prop-${proposals.length}`,
            status: "pending_approval",
            changeCount: Array.isArray(input["changes"]) ? input["changes"].length : 0,
            riskClass: 2,
            baseRisk: 2,
            riskReasons: [],
            message: "ok",
          },
        } as TOutput;
      }

      throw new Error(`Unexpected op in mock transport: ${opName}`);
    },
  };

  return { spaces, nodes, changes, calls, proposals, transport };
}

test("YAML frontmatter round-trips doc metadata, structured props, arrays, nested objects, and body", () => {
  const fm = serializeFrontmatter(
    {
      syno_id: "01JDOC0001",
      type: "doc",
      title: "Architecture: Phase 3",
      review_state: "verified",
    },
    {
      owner: "alice",
      priority: 1,
      published: true,
      tags: ["sdk", "remote-sync", "phase:3"],
      pageStyle: { fullWidth: true, font: "serif" },
      emptyList: [],
      ratio: 1e-7,
      rows: [{ label: "quote \" and colon: ", settings: [{ enabled: true }] }],
    },
  );
  const full = `${fm}\n# Overview\n\nBody paragraph here.\n`;
  const parsed = parseFrontmatter(full);

  assert.equal(parsed.hasFrontmatter, true);
  assert.deepEqual(parsed.meta, {
    syno_id: "01JDOC0001",
    type: "doc",
    title: "Architecture: Phase 3",
    review_state: "verified",
  });
  assert.deepEqual(parsed.props, {
    owner: "alice",
    priority: 1,
    published: true,
    tags: ["sdk", "remote-sync", "phase:3"],
    pageStyle: { fullWidth: true, font: "serif" },
    emptyList: [],
    ratio: 1e-7,
    rows: [{ label: "quote \" and colon: ", settings: [{ enabled: true }] }],
  });
  assert.equal(parsed.body, "# Overview\n\nBody paragraph here.\n");
});

test("createHttpSyncTransport authenticates over HTTPS Bearer PAT and retries on 503", async () => {
  let attempts = 0;
  const captured: Array<{ url: string; auth: string | null; body: unknown }> = [];

  const transport = createHttpSyncTransport({
    baseUrl: "https://syno.example.com/",
    token: "syno_pat_secret",
    maxRetries: 1,
    retryBaseDelayMs: 5,
    fetch: async (url, init) => {
      attempts++;
      captured.push({
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (attempts === 1) {
        return new Response(
          JSON.stringify({ error: { code: "unavailable", message: "Retry me" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ spaces: [{ id: "sp-1", name: "Docs" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const res = await transport.callOp<{ spaces: Array<{ id: string }> }>("space.list", {});
  assert.equal(attempts, 2);
  assert.equal(res.spaces[0]?.id, "sp-1");
  assert.equal(captured[0]?.url, "https://syno.example.com/api/ops/space.list");
  assert.equal(captured[0]?.auth, "Bearer syno_pat_secret");
});

test("pullRemoteSpace initial pull exports docs, nested subpages, and records with YAML frontmatter + state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-remote-pull-"));
  try {
    const server = createMockServer({
      changes: [{ seq: "10", id: "ch-10", op: "node.setBlocks", nodeId: "doc-1" }],
      nodes: [
        {
          meta: {
            id: "doc-1",
            type: "doc",
            title: "Product Spec",
            spaceId: "sp-1",
            parentId: null,
            props: { owner: "alice", tags: ["core", "v3"] },
            reviewState: "verified",
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
          doc: makeTree(["Root product overview."]),
        },
        {
          meta: {
            id: "doc-2",
            type: "doc",
            title: "Sync Protocol",
            spaceId: "sp-1",
            parentId: "doc-1",
            props: { area: "sync" },
            reviewState: "reviewed",
            updatedAt: "2026-12-01T10:05:00.000Z",
          },
          doc: makeTree(["Nested child page body."]),
        },
        {
          meta: {
            id: "col-1",
            type: "collection",
            title: "Roadmap Tasks",
            spaceId: "sp-1",
            parentId: null,
            props: { schema: { fields: [] } },
            reviewState: "draft",
            updatedAt: "2026-12-01T09:00:00.000Z",
          },
          doc: null,
        },
        {
          meta: {
            id: "rec-1",
            type: "record",
            title: "Ship SDK",
            spaceId: "sp-1",
            parentId: "col-1",
            props: { status: "in_progress", priority: "P0", points: 5 },
            reviewState: "draft",
            updatedAt: "2026-12-01T10:10:00.000Z",
          },
          doc: makeTree(["Implementation checklist for SDK."]),
        },
        {
          meta: {
            id: "view-1",
            type: "view",
            title: "Kanban View",
            spaceId: "sp-1",
            parentId: "col-1",
            props: {},
            reviewState: "draft",
            updatedAt: "2026-12-01T09:05:00.000Z",
          },
          doc: null,
        },
      ],
    });

    const pull1 = await pullRemoteSpace(server.transport, "sp-1", dir);
    assert.equal(pull1.written, 3);
    assert.equal(pull1.skipped, 1); // view skipped
    assert.equal(pull1.fetchedNodes, 3);
    assert.equal(pull1.lastChangeSeq, "10");
    assert.equal(pull1.incremental, false);

    // Check doc frontmatter & body
    const rootDocRaw = await readFile(join(dir, "Product Spec.md"), "utf8");
    const rootParsed = parseFrontmatter(rootDocRaw);
    assert.equal(rootParsed.meta.syno_id, "doc-1");
    assert.equal(rootParsed.meta.type, "doc");
    assert.equal(rootParsed.meta.review_state, "verified");
    assert.deepEqual(rootParsed.props, { owner: "alice", tags: ["core", "v3"] });
    assert.match(rootParsed.body, /Root product overview\./);

    // Check nested child doc
    const childRaw = await readFile(join(dir, "Product Spec", "Sync Protocol.md"), "utf8");
    const childParsed = parseFrontmatter(childRaw);
    assert.equal(childParsed.meta.syno_id, "doc-2");
    assert.match(childParsed.body, /Nested child page body\./);

    // Check record frontmatter + Markdown body
    const recRaw = await readFile(join(dir, "Roadmap Tasks", "Ship SDK.md"), "utf8");
    const recParsed = parseFrontmatter(recRaw);
    assert.equal(recParsed.meta.syno_id, "rec-1");
    assert.equal(recParsed.meta.type, "record");
    assert.deepEqual(recParsed.props, { status: "in_progress", priority: "P0", points: 5 });
    assert.match(recParsed.body, /Implementation checklist for SDK\./);

    // Check `.syno-sync-state.json`
    const stateRaw = JSON.parse(await readFile(join(dir, SYNC_STATE_FILENAME), "utf8")) as {
      lastChangeSeq: string;
      files: Record<string, { nodeId: string; type: string; sha256: string; updatedAt: string }>;
    };
    assert.equal(stateRaw.lastChangeSeq, "10");
    assert.equal(stateRaw.files["Product Spec.md"]?.nodeId, "doc-1");
    assert.equal(stateRaw.files["Product Spec/Sync Protocol.md"]?.nodeId, "doc-2");
    assert.equal(stateRaw.files["Roadmap Tasks/Ship SDK.md"]?.type, "record");
    assert.ok(stateRaw.files["Roadmap Tasks/Ship SDK.md"]?.sha256);

    // Second pull rechecks node identity and visibility without loading block trees.
    server.calls.length = 0;
    const pull2 = await pullRemoteSpace(server.transport, "sp-1", dir);
    assert.equal(pull2.incremental, true);
    assert.equal(pull2.written, 0);
    assert.equal(pull2.fetchedNodes, 0);
    assert.equal(pull2.skipped, 4);
    assert.deepEqual(
      server.calls.map((c) => c.op),
      ["change.list", "node.list"],
    );

    // Third pull when ONLY doc-2 changes -> fetches ONLY doc-2, skips doc-1 & rec-1!
    server.calls.length = 0;
    const prevDoc1Stat = await stat(join(dir, "Product Spec.md"));
    server.nodes.set("doc-2", {
      meta: {
        ...server.nodes.get("doc-2")!.meta,
        updatedAt: "2026-12-01T11:00:00.000Z",
      },
      doc: makeTree(["Updated nested child body."]),
    });
    server.changes.unshift({ seq: "11", id: "ch-11", op: "node.setBlocks", nodeId: "doc-2" });

    const pull3 = await pullRemoteSpace(server.transport, "sp-1", dir);
    assert.equal(pull3.incremental, true);
    assert.equal(pull3.written, 1);
    assert.equal(pull3.fetchedNodes, 1);
    assert.equal(pull3.lastChangeSeq, "11");
    const nodeGetCalls = server.calls.filter((c) => c.op === "node.get");
    assert.deepEqual(
      nodeGetCalls.map((c) => c.input["nodeId"]),
      ["doc-2"],
    );
    const updatedChild = await readFile(join(dir, "Product Spec", "Sync Protocol.md"), "utf8");
    assert.match(updatedChild, /Updated nested child body\./);
    const afterDoc1Stat = await stat(join(dir, "Product Spec.md"));
    assert.equal(afterDoc1Stat.mtimeMs, prevDoc1Stat.mtimeMs, "unchanged file must not be rewritten");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("watch continues after a file conflict and binds an approved creation at its local path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-remote-watch-"));
  const server = createMockServer();
  try {
    await pullRemoteSpace(server.transport, "sp-1", dir);
    await writeFile(join(dir, "Blocked.md"), "Local conflict.\n");
    await writeFile(join(dir, "Approved.md"), "Approved body.\n");
    const failed: string[] = [];
    const transport: RemoteSyncTransport = {
      callOp: async (op, input) => {
        if (op === "proposal.create" && String(input?.title).includes("Blocked")) {
          throw new RemoteSyncHttpError({ status: 409, code: "conflict", message: "stale", opName: op });
        }
        return server.transport.callOp(op, input);
      },
    };
    const proposals = await proposeRemoteSyncChanges(transport, "sp-1", dir, { onFileError: (path) => failed.push(path) });
    assert.deepEqual(failed, ["Blocked.md"]);
    assert.deepEqual(proposals.map(({ relPath }) => relPath), ["Approved.md"]);
    server.nodes.set("approved-id", {
      meta: { id: "approved-id", title: "Approved", type: "doc", spaceId: "sp-1", parentId: null,
        props: {}, reviewState: "draft", updatedAt: "2026-12-01T10:00:00.000Z" },
      doc: makeTree(["Approved body."]),
    });
    const pull = await pullRemoteSpace(transport, "sp-1", dir);
    assert.deepEqual(pull.files, ["Approved.md"]);
    assert.equal((await readSyncState(dir, "sp-1"))?.files["Approved.md"]?.nodeId, "approved-id");
    assert.equal(await readFile(join(dir, "Blocked.md"), "utf8"), "Local conflict.\n");
    assert.deepEqual((await scanLocalSyncChanges(dir, "sp-1")).map(({ relPath }) => relPath), ["Blocked.md"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pending create binds an approved node without overwriting edits made after submission", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-remote-pending-create-"));
  const server = createMockServer();
  try {
    await pullRemoteSpace(server.transport, "sp-1", dir);
    const file = join(dir, "Draft.md");
    await writeFile(file, "Original draft.\n");
    assert.equal((await proposeRemoteSyncChanges(server.transport, "sp-1", dir)).length, 1);
    const revised = "Original draft.\n\nEdited before the first pull.\n";
    await writeFile(file, revised);
    assert.deepEqual(await proposeRemoteSyncChanges(server.transport, "sp-1", dir), []);

    server.nodes.set("approved-id", {
      meta: { id: "approved-id", title: "Draft", type: "doc", spaceId: "sp-1", parentId: null,
        props: {}, reviewState: "draft", updatedAt: "2026-12-01T10:00:00.000Z" },
      doc: makeTree(["Original draft."]),
    });
    const pull = await pullRemoteSpace(server.transport, "sp-1", dir);
    assert.deepEqual(pull.files, ["Draft.md"]);
    assert.deepEqual(pull.externalModified, ["Draft.md"]);
    assert.equal(await readFile(file, "utf8"), revised);
    const followup = await proposeRemoteSyncChanges(server.transport, "sp-1", dir);
    assert.deepEqual(followup.map(({ kind, nodeId, ops }) => ({ kind, nodeId, ops })), [
      { kind: "update", nodeId: "approved-id", ops: ["node.setBlocks"] },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remote moves and deletions preserve dirty tracked files by node ID", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-remote-conflict-"));
  const original = {
    id: "doc-one", title: "Original", type: "doc", spaceId: "sp-1", parentId: null,
    props: {}, reviewState: "draft", updatedAt: "2026-12-01T10:00:00.000Z",
  };
  const server = createMockServer({ nodes: [{ meta: original, doc: makeTree(["Original body."]) }] });
  try {
    await pullRemoteSpace(server.transport, "sp-1", dir);
    const path = join(dir, "Original.md");
    const dirty = `${await readFile(path, "utf8")}\nLocal edits.\n`;
    await writeFile(path, dirty);
    server.nodes.get(original.id)!.meta = { ...original, title: "Renamed", updatedAt: "2026-12-01T11:00:00.000Z" };
    const renamed = await pullRemoteSpace(server.transport, "sp-1", dir);
    assert.deepEqual(renamed.externalModified, ["Original.md"]);
    assert.equal(await readFile(path, "utf8"), dirty);
    assert.equal((await scanLocalSyncChanges(dir, "sp-1"))[0]?.nodeId, original.id);

    server.nodes.delete(original.id);
    const deleted = await pullRemoteSpace(server.transport, "sp-1", dir);
    assert.deepEqual(deleted.externalModified, ["Original.md"]);
    assert.equal(deleted.removed, 0);
    assert.equal(await readFile(path, "utf8"), dirty);
    assert.deepEqual(await scanLocalSyncChanges(dir, "sp-1"), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recursive scan & proposeRemoteSyncChanges detects modified docs/records and newly added nested .md files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-remote-propose-"));
  try {
    const server = createMockServer({
      changes: [{ seq: "5", id: "ch-5", op: "node.create", nodeId: "doc-1" }],
      nodes: [
        {
          meta: {
            id: "doc-1",
            type: "doc",
            title: "Architecture",
            spaceId: "sp-1",
            parentId: null,
            props: { owner: "alice", status: "draft" },
            reviewState: "draft",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          doc: makeTree(["Original architecture doc."]),
        },
        {
          meta: {
            id: "doc-child",
            type: "doc",
            title: "Security",
            spaceId: "sp-1",
            parentId: "doc-1",
            props: {},
            reviewState: "reviewed",
            updatedAt: "2026-12-01T08:01:00.000Z",
          },
          doc: makeTree(["Original security rules."]),
        },
        {
          meta: {
            id: "col-tasks",
            type: "collection",
            title: "Tasks",
            spaceId: "sp-1",
            parentId: null,
            props: {},
            reviewState: "draft",
            updatedAt: "2026-12-01T08:00:00.000Z",
          },
          doc: null,
        },
        {
          meta: {
            id: "rec-1",
            type: "record",
            title: "Build CLI",
            spaceId: "sp-1",
            parentId: "col-tasks",
            props: { status: "todo", points: 3 },
            reviewState: "draft",
            updatedAt: "2026-12-01T08:02:00.000Z",
          },
          doc: makeTree(["Initial record notes."]),
        },
      ],
    });

    await pullRemoteSpace(server.transport, "sp-1", dir);

    // 1. Modify root doc frontmatter props AND Markdown body
    await writeFile(
      join(dir, "Architecture.md"),
      [
        "---",
        "syno_id: doc-1",
        "type: doc",
        "title: Architecture",
        "review_state: draft",
        "owner: bob",
        "status: active",
        "---",
        "",
        "Updated architecture doc with new diagram notes.",
        "",
      ].join("\n"),
      "utf8",
    );

    // 2. Modify record frontmatter props AND body (must emit record.update + node.setBlocks, NOT node.updateProps)
    await writeFile(
      join(dir, "Tasks", "Build CLI.md"),
      [
        "---",
        "syno_id: rec-1",
        "type: record",
        "title: Build CLI",
        "review_state: draft",
        "points: 5",
        "status: done",
        "---",
        "",
        "Completed CLI with watch mode.",
        "",
      ].join("\n"),
      "utf8",
    );

    // 3. Create new nested doc inside Architecture/ (resolves parentId = doc-1)
    await writeFile(
      join(dir, "Architecture", "New Subpage.md"),
      [
        "---",
        "title: New Subpage",
        "tags:",
        "  - design",
        "---",
        "",
        "Fresh nested page content.",
        "",
      ].join("\n"),
      "utf8",
    );

    // 4. Create new deeply nested doc inside brand-new subdirectories (recursive discovery!)
    await mkdir(join(dir, "Architecture", "Deep", "Nested"), { recursive: true });
    await writeFile(
      join(dir, "Architecture", "Deep", "Nested", "Research Notes.md"),
      "# Research Notes\n\nDiscovered recursively.\n",
      "utf8",
    );

    // 5. Create new record inside Tasks/ collection directory (resolves collectionId = col-tasks)
    await writeFile(
      join(dir, "Tasks", "Write Tests.md"),
      [
        "---",
        "status: todo",
        "priority: P1",
        "---",
        "",
        "Add unit tests for remote sync.",
        "",
      ].join("\n"),
      "utf8",
    );

    // 6. Hidden dotdir file must be ignored
    await mkdir(join(dir, ".obsidian"), { recursive: true });
    await writeFile(join(dir, ".obsidian", "ignored.md"), "should be ignored", "utf8");

    // Verify preserveExternalEdits keeps local edits safe during pull
    server.nodes.set("doc-1", {
      meta: { ...server.nodes.get("doc-1")!.meta, updatedAt: "2026-12-01T09:00:00.000Z" },
      doc: makeTree(["Server concurrent edit"]),
    });
    server.changes.unshift({ seq: "6", id: "ch-6", op: "node.setBlocks", nodeId: "doc-1" });
    const pullWithConflict = await pullRemoteSpace(server.transport, "sp-1", dir, {
      preserveExternalEdits: true,
    });
    assert.deepEqual(pullWithConflict.externalModified, [
      "Architecture.md",
      "Tasks/Build CLI.md",
    ]);
    assert.match(
      await readFile(join(dir, "Architecture.md"), "utf8"),
      /Updated architecture doc/,
      "local edit must not be clobbered",
    );
    assert.match(
      await readFile(join(dir, "Tasks", "Build CLI.md"), "utf8"),
      /Completed CLI with watch mode/,
      "local record edit must not be clobbered",
    );

    // Scan recursively
    const detected = await scanLocalSyncChanges(dir, "sp-1");
    assert.deepEqual(
      detected.map((d) => `${d.kind}:${d.relPath}`).sort(),
      [
        "create:Architecture/Deep/Nested/Research Notes.md",
        "create:Architecture/New Subpage.md",
        "create:Tasks/Write Tests.md",
        "update:Architecture.md",
        "update:Tasks/Build CLI.md",
      ],
    );

    // Submit all changes as Syno Proposals via mocked /api/ops/proposal.create
    const submitted = await proposeRemoteSyncChanges(server.transport, "sp-1", dir);
    assert.equal(submitted.length, 5);

    const byPath = new Map(submitted.map((s, idx) => [s.relPath, { summary: s, payload: server.proposals[idx]! }]));

    // Modified doc -> node.updateProps + node.setBlocks
    const archProp = byPath.get("Architecture.md")!;
    assert.deepEqual(archProp.summary.ops, ["node.updateProps", "node.setBlocks"]);
    const archChanges = archProp.payload["changes"] as Array<{ op: string; input: Record<string, unknown> }>;
    assert.deepEqual(archChanges[0]?.input, {
      nodeId: "doc-1",
      props: { owner: "bob", status: "active" },
    });
    assert.equal(archChanges[1]?.input["nodeId"], "doc-1");

    // Modified record -> record.update + node.setBlocks
    const recProp = byPath.get("Tasks/Build CLI.md")!;
    assert.deepEqual(recProp.summary.ops, ["record.update", "node.setBlocks"]);
    const recChanges = recProp.payload["changes"] as Array<{ op: string; input: Record<string, unknown> }>;
    assert.deepEqual(recChanges[0]?.input, {
      recordId: "rec-1",
      values: { points: 5, status: "done" },
    });

    // New nested doc under tracked parent dir -> node.create with parentId = doc-1 & props
    const subProp = byPath.get("Architecture/New Subpage.md")!;
    assert.equal(subProp.summary.parentId, "doc-1");
    assert.deepEqual(subProp.summary.ops, ["node.create"]);
    const subChanges = subProp.payload["changes"] as Array<{ op: string; input: Record<string, unknown> }>;
    assert.equal(subChanges[0]?.input["parentId"], "doc-1");
    assert.deepEqual(subChanges[0]?.input["props"], { tags: ["design"] });

    assert.deepEqual(await proposeRemoteSyncChanges(server.transport, "sp-1", dir), []);

    // New deeply nested doc -> discovered and proposed as node.create
    const deepProp = byPath.get("Architecture/Deep/Nested/Research Notes.md")!;
    assert.equal(deepProp.summary.kind, "create");
    assert.deepEqual(deepProp.summary.ops, ["node.create"]);

    // New record inside collection dir -> record.create with collectionId = col-tasks
    const newRecProp = byPath.get("Tasks/Write Tests.md")!;
    assert.equal(newRecProp.summary.nodeType, "record");
    assert.deepEqual(newRecProp.summary.ops, ["record.create"]);
    const newRecChanges = newRecProp.payload["changes"] as Array<{ op: string; input: Record<string, unknown> }>;
    assert.equal(newRecChanges[0]?.input["collectionId"], "col-tasks");
    assert.deepEqual(newRecChanges[0]?.input["values"], { status: "todo", priority: "P1" });

    // Confirm state readable via readSyncState
    const state = await readSyncState(dir, "sp-1");
    assert.ok(state);
    assert.equal(state.spaceId, "sp-1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pullRemoteWorkspace pulls multiple spaces and filters with spaceId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "syno-remote-ws-"));
  try {
    const server = createMockServer({
      spaces: [
        { id: "sp-1", name: "Docs" },
        { id: "sp-2", name: "Design" },
      ],
      nodes: [
        {
          meta: {
            id: "n1",
            type: "doc",
            title: "Welcome",
            spaceId: "sp-1",
            parentId: null,
            props: {},
            reviewState: "draft",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          doc: makeTree(["Hello from Docs"]),
        },
        {
          meta: {
            id: "n2",
            type: "doc",
            title: "Tokens",
            spaceId: "sp-2",
            parentId: null,
            props: {},
            reviewState: "verified",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          doc: makeTree(["Design tokens"]),
        },
      ],
    });

    const filtered = await pullRemoteWorkspace(server.transport, dir, { spaceId: "sp-2" });
    assert.equal(filtered.spaces.length, 1);
    assert.equal(filtered.spaces[0]?.spaceId, "sp-2");
    assert.match(await readFile(join(dir, "Design", "Tokens.md"), "utf8"), /Design tokens/);

    const all = await pullRemoteWorkspace(server.transport, dir);
    assert.equal(all.spaces.length, 2);
    assert.match(await readFile(join(dir, "Docs", "Welcome.md"), "utf8"), /Hello from Docs/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
