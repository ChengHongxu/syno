import assert from "node:assert/strict";
import { test } from "node:test";
import { matchSlashCommands } from "./match-commands.ts";
import type { SlashCommand } from "./SlashMenu.ts";

const base = { description: "", group: "基础块", icon: "template", command() {} } satisfies Partial<SlashCommand>;
const paragraph = { ...base, title: "正文", keywords: ["text"] };
const heading = { ...base, title: "标题 1", keywords: ["h1"] };

test("static slash results synchronously honor the typed heading alias", () => {
  assert.deepEqual(matchSlashCommands([paragraph, heading], ""), [paragraph, heading]);
  assert.deepEqual(matchSlashCommands([paragraph, heading], "h1"), [heading]);
  assert.deepEqual(matchSlashCommands([paragraph, heading], "report"), []);
});
