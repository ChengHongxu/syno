import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readHomeCalendarPinned, readHomeWidgets, resetHomeWidgets, writeHomeCalendarPinned, writeHomeWidgets } from "./home-widgets.ts";

const defaults = { greeting: true, recent: true, tasks: true, inbox: true, agents: false };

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
  storage.set("syno.home.widgets", '{"today":true,"greeting":false,"tasks":"false","agents":true,"other":true}');
  assert.deepEqual(readHomeWidgets(), { ...defaults, greeting: false, agents: true });
  storage.set("syno.home.widgets", '{"today":false}');
  assert.deepEqual(readHomeWidgets(), defaults);
  storage.set("syno.home.widgets", "{");
  assert.deepEqual(readHomeWidgets(), defaults);
});

test("home widgets fall back safely when storage is unavailable", (t) => {
  mockStorage(t, {
    getItem() { throw new Error("Storage access denied"); },
    setItem() { throw new Error("Storage access denied"); },
  });
  assert.deepEqual(readHomeWidgets(), defaults);
  assert.deepEqual(resetHomeWidgets(), defaults);
  assert.doesNotThrow(() => writeHomeWidgets({ ...defaults, greeting: false }));
  assert.equal(readHomeCalendarPinned(), false);
  assert.doesNotThrow(() => writeHomeCalendarPinned(true));
});

test("the calendar rail is opt-in and persists pin and unpin", (t) => {
  const storage = new Map<string, string>();
  mockStorage(t, {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  });
  assert.equal(readHomeCalendarPinned(), false);
  writeHomeCalendarPinned(true);
  assert.equal(readHomeCalendarPinned(), true);
  writeHomeCalendarPinned(false);
  assert.equal(readHomeCalendarPinned(), false);
});


test("resetting widgets restores and persists each default", (t) => {
  const storage = new Map<string, string>();
  mockStorage(t, {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  });
  writeHomeWidgets({ greeting: false, recent: false, tasks: false, inbox: false, agents: true });
  assert.deepEqual(resetHomeWidgets(), defaults);
  assert.deepEqual(readHomeWidgets(), defaults);
});
