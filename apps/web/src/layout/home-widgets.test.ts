import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readHomeWidgets, writeHomeWidgets } from "./home-widgets.ts";

const defaults = { greeting: true, today: true, recent: true, tasks: true, inbox: true, agents: false };

function mockStorage(t: TestContext, value: Pick<Storage, "getItem" | "setItem">) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
}

test("home widgets default to essentials and persist individual choices", (t) => {
  const storage = new Map<string, string>();
  mockStorage(t, {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  });
  assert.deepEqual(readHomeWidgets(), defaults);
  const customized = { ...defaults, recent: false, agents: true };
  writeHomeWidgets(customized);
  assert.deepEqual(readHomeWidgets(), customized);
  storage.set("syno.home.widgets", '{"today":false,"tasks":"false","agents":true,"other":true}');
  assert.deepEqual(readHomeWidgets(), { ...defaults, today: false, agents: true });
  storage.set("syno.home.widgets", "{");
  assert.deepEqual(readHomeWidgets(), defaults);
});

test("home widgets fall back safely when storage is unavailable", (t) => {
  mockStorage(t, {
    getItem() { throw new Error("Storage access denied"); },
    setItem() { throw new Error("Storage access denied"); },
  });
  assert.deepEqual(readHomeWidgets(), defaults);
  assert.doesNotThrow(() => writeHomeWidgets({ ...defaults, today: false }));
});
