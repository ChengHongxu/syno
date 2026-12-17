import assert from "node:assert/strict";
import { test } from "node:test";
import { matchSlashCommands } from "./match-commands.ts";
import { createSlashItemSource } from "./slash-item-source.ts";
import type { SlashCommand } from "./SlashMenu.ts";

const base = { description: "", group: "基础块", icon: "template", command() {} } satisfies Partial<SlashCommand>;
const paragraph = { ...base, title: "正文", keywords: ["text"] };
const heading = { ...base, title: "标题 1", keywords: ["h1"] };

test("static slash results synchronously honor the typed heading alias", () => {
  assert.deepEqual(matchSlashCommands([paragraph, heading], ""), [paragraph, heading]);
  assert.deepEqual(matchSlashCommands([paragraph, heading], "h1"), [heading]);
  assert.deepEqual(matchSlashCommands([paragraph, heading], "report"), []);
});

test("cold slash commands repaint the latest query before prompts and skip a closed menu", async () => {
  function deferredItems() {
    let resolve!: (items: SlashCommand[]) => void;
    const promise = new Promise<SlashCommand[]>((receive) => { resolve = receive; });
    return { promise, resolve };
  }
  const commands = deferredItems();
  const prompts = deferredItems();
  type Props = { query: string; loading: boolean; items: SlashCommand[] };
  const shown: Props[] = [];
  const source = createSlashItemSource(() => commands.promise, (props: Props) => shown.push(props));
  source.update({ query: "", loading: true, items: [] });
  const merged = Promise.all([source.load(), prompts.promise]);
  source.update({ query: "h1", loading: true, items: [] });
  commands.resolve([paragraph, heading]);
  await source.load();
  assert.equal(shown.length, 1);
  assert.equal(shown[0]?.query, "h1");
  assert.equal(shown[0]?.loading, true);
  assert.deepEqual(shown[0]?.items, [heading]);
  prompts.resolve([]);
  await merged;

  const closedCommands = deferredItems();
  const closed = createSlashItemSource(() => closedCommands.promise, (props: Props) => shown.push(props));
  closed.update({ query: "h1", loading: true, items: [] });
  const pending = closed.load();
  closed.exit();
  closedCommands.resolve([heading]);
  await pending;
  assert.equal(shown.length, 1);
});
