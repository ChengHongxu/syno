import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTree } from "@syno/blocks";
import { EditorState } from "@tiptap/pm/state";
import { DecorationSet } from "@tiptap/pm/view";
import { getSchema } from "./schema.js";
import { treeToDoc } from "./codec.js";
import { AuthorTraceKey, authorTracePlugin } from "./author-trace.js";

const SELF = "01SELF00000000000000000000";
const AGENT = "01AGENT0000000000000000000";
const OTHER = "01OTHER0000000000000000000";

/** 每段一个字，作者按顺序给定，返回带插件状态的 EditorState */
function makeState(authors: string[], selfId: string): EditorState {
  const tree = normalizeTree(
    authors.map((author, i) => ({ type: "paragraph", text: String(i), author })),
    SELF,
  );
  const schema = getSchema();
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const plugin = authorTracePlugin(() => ({ selfId, agentIds: new Set([AGENT]) }));
  return EditorState.create({ doc, plugins: [plugin] });
}

/** 装饰落在第几段上，以及它的 class。find() 返回的是绝对位置，不能用段内偏移比较。 */
function marks(state: EditorState): { index: number; cls: string }[] {
  const set = AuthorTraceKey.getState(state) as DecorationSet;
  const found = set.find(0, state.doc.content.size);
  const spans: { from: number; to: number; index: number }[] = [];
  state.doc.forEach((node, offset, index) => spans.push({ from: offset, to: offset + node.nodeSize, index }));
  return found.map((d) => {
    const span = spans.find((sp) => d.from >= sp.from && d.to <= sp.to);
    const cls = (d as unknown as { type: { attrs: { class?: string } } }).type.attrs.class ?? "";
    return { index: span?.index ?? -1, cls };
  });
}

test("本人的块没有标记，Agent 与其他人类分别标出", () => {
  const state = makeState([SELF, AGENT, OTHER], SELF);
  const m = marks(state);
  assert.deepEqual(
    m.map((x) => x.index),
    [1, 2],
  );
  // Agent 写的块还没有人类复核 → 叠加 pending（wash）
  assert.equal(m[0]!.cls, "is-agent is-agent-pending");
  assert.equal(m[1]!.cls, "is-other-human");
});

test("还不知道自己是谁时不做任何标记", () => {
  const state = makeState([AGENT, OTHER], "");
  assert.deepEqual(marks(state), []);
});

test("没有作者的块不标", () => {
  const state = makeState([""], SELF);
  assert.deepEqual(marks(state), []);
});

test("主体信息晚到时，带 meta 的空事务触发重算", () => {
  const tree = normalizeTree([{ type: "paragraph", text: "a", author: AGENT }], SELF);
  const schema = getSchema();
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  let current = { selfId: "", agentIds: new Set<string>() };
  const state = EditorState.create({ doc, plugins: [authorTracePlugin(() => current)] });
  assert.deepEqual(marks(state), []);

  current = { selfId: SELF, agentIds: new Set([AGENT]) };
  const next = state.apply(state.tr.setMeta(AuthorTraceKey, true));
  assert.deepEqual(marks(next), [{ index: 0, cls: "is-agent is-agent-pending" }]);
});

test("人类编辑过的 Agent 块不再是 pending", () => {
  const tree = normalizeTree(
    [
      { type: "paragraph", text: "a", author: AGENT, lastEdit: AGENT },
      { type: "paragraph", text: "b", author: AGENT, lastEdit: SELF },
      { type: "paragraph", text: "c", author: SELF, lastEdit: AGENT },
    ],
    SELF,
  );
  const schema = getSchema();
  const doc = schema.nodeFromJSON(treeToDoc(tree, schema));
  const state = EditorState.create({
    doc,
    plugins: [authorTracePlugin(() => ({ selfId: SELF, agentIds: new Set([AGENT]) }))],
  });
  const m = marks(state);
  // 第二块本人复核过 → 不标；第三块人类起草、Agent 改过 → 仍是未干墨迹
  assert.deepEqual(
    m.map((x) => [x.index, x.cls]),
    [
      [0, "is-agent is-agent-pending"],
      [2, "is-agent is-agent-pending"],
    ],
  );
});
