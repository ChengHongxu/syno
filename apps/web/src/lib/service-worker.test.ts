import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("the service worker skips private API GETs and removes the old shared API cache", async () => {
  const handlers = new Map<string, (event: unknown) => void>();
  const deletions: string[] = [];
  const apiCache = "syno-v4-api";
  runInNewContext(readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8"), {
    URL,
    self: {
      location: { origin: "https://syno.example" }, clients: { claim() {} },
      addEventListener: (name: string, callback: (event: unknown) => void) => handlers.set(name, callback),
    },
    caches: {
      keys: async () => [apiCache, "syno-v5-static"],
      delete: async (name: string) => deletions.push(name),
    },
  });
  handlers.get("fetch")!({
    request: { url: "https://syno.example/api/presence", method: "GET", credentials: "include" },
    respondWith() { assert.fail("private API should go directly to the network"); },
  });
  let activation: Promise<unknown> | undefined;
  handlers.get("activate")!({ waitUntil: (promise: Promise<unknown>) => { activation = promise; } });
  await activation;
  assert.deepEqual(deletions, [apiCache]);
});
