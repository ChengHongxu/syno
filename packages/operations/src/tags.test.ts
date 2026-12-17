import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { OperationRegistry } from "./index.js";
import { tagList, tagRename, tagSetColor } from "./ops/tags.js";
import type { OpContext } from "./types.js";

function setup(response: (sql: string) => unknown[] = () => []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const ctx = {
    principal: { id: "human", workspace_id: "ws", kind: "human", status: "active" },
    audit: { audited: false },
  } as OpContext;
  const client = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      return { rows: response(sql) };
    },
  } as unknown as PoolClient;
  return { ctx, client, queries };
}

test("tag.setColor normalizes tag names and audits setting and resetting the color", async () => {
  const op = new OperationRegistry().get("tag.setColor");
  assert.equal(op.relation, "editor");
  assert.equal(op.target({}, setup().ctx).anyScope, true);
  assert.equal(op.humanOnly, true);
  assert.equal(op.input.safeParse({ tag: "idea", color: "lime" }).success, false);
  for (const color of ["purple", null] as const) {
    const { ctx, client, queries } = setup((sql) => sql.includes("insert into changes") ? [{}] : []);
    assert.deepEqual(await tagSetColor.execute({ tag: " ## read   later ", color }, ctx, client), { tag: "read later", color });
    assert.deepEqual(queries[0]!.params, ["ws", "read later", color]);
    assert.match(queries[0]!.sql, /then tag_colors - .*\s+else tag_colors \|\| jsonb_build_object/);
    const audit = queries.find(({ sql }) => sql.includes("insert into changes"))!.params;
    assert.deepEqual(audit.slice(7, 10), ["tag.setColor", 1, JSON.stringify({ tag: "read later", color })]);
    assert.equal(ctx.audit.audited, true);
  }
  const { ctx, client, queries } = setup();
  for (const tag of ["##", "bad\nname", "a".repeat(65)]) {
    await assert.rejects(tagSetColor.execute({ tag, color: "blue" }, ctx, client));
  }
  assert.equal(queries.length, 0);
});

test("tag.list returns null for automatic colors and carries the full map independently of visible counts", async () => {
  const row = {
    tags: [
      { tag: "a", nodeCount: 1, memoryCount: 1, totalCount: 2, color: "pink" },
      { tag: "b", nodeCount: 1, memoryCount: 0, totalCount: 1, color: null },
    ],
    colors: { a: "pink", "inherited-only": "teal", ["__proto__"]: "red" },
  };
  const { ctx, client, queries } = setup(() => [row]);
  const result = await tagList.execute(tagList.input.parse({ query: "x", limit: 2 }), ctx, client);
  assert.deepEqual(tagList.output.parse(result), row);
  assert.match(queries[0]!.sql, /'color', w.tag_colors ->> tag/);
  assert.deepEqual(queries[0]!.params.slice(0, 5), ["ws", null, "x", 2, "principal:human"]);
  const zeroCounts = { tags: [], colors: row.colors };
  assert.deepEqual(tagList.output.parse(zeroCounts), zeroCounts);
});

test("tag.rename moves a source color, preserves an existing destination, and clears the source on deletion", async () => {
  for (const toTag of ["new", null]) {
    const { ctx, client, queries } = setup((sql) => {
      if (sql.startsWith("select relation from grants")) return [{ relation: "editor" }];
      if (sql.includes("insert into changes")) return [{}];
      return [];
    });
    await tagRename.execute({ fromTag: "old", toTag }, ctx, client);
    const update = queries.find(({ sql }) => sql.startsWith("update workspaces"))!;
    assert.deepEqual(update.params, ["ws", "old", toTag]);
    assert.match(update.sql, /\(tag_colors - \$2::text\)/);
    assert.match(update.sql, /when \$3::text is null or tag_colors \? \$3::text/);
    assert.match(update.sql, /jsonb_build_object\(\$3::text, tag_colors -> \$2::text\)/);
  }
});

test("tag.rename preserves viewer memory-tag access without changing workspace colors", async () => {
  const { ctx, client, queries } = setup((sql) => {
    if (sql.startsWith("select relation from grants")) return [{ relation: "viewer" }];
    if (sql.includes("insert into changes")) return [{}];
    return [];
  });
  await tagRename.execute({ fromTag: "old", toTag: "new" }, ctx, client);
  assert.ok(!queries.some(({ sql }) => sql.startsWith("update workspaces")));
});
