import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Node runs these tests without Vite's CSS module loader.
const cssLoader = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".module.css")) {
      return { shortCircuit: true, format: "module", source: "export default {}" };
    }
    return nextLoad(url, context);
  },
});
const { default: PagePropertiesBar, PageTagProperty, PropertyRowEditor, isPagePropertiesBarEmpty, isTagPropertyKey, mergePageTags } = await import("./PagePropertiesBar.tsx")
  .finally(() => cssLoader.deregister());

test("属性栏仅在没有属性和标签且未添加项目时标为空态", () => {
  assert.equal(isPagePropertiesBarEmpty(0, 0, false), true);
  assert.equal(isPagePropertiesBarEmpty(0, 2, false), false);
  assert.equal(isPagePropertiesBarEmpty(1, 0, false), false);
  assert.equal(isPagePropertiesBarEmpty(0, 0, true), false);
});

test("只有标签的文档渲染全部标签且不应用空态", () => {
  const markup = renderToStaticMarkup(createElement(PagePropertiesBar, {
    token: "", props: { tags: ["前端", "数据库"] }, spaceDefaultTags: ["研发"], onUpdateProps() {},
  }));
  assert.match(markup, /#前端/);
  assert.match(markup, /#数据库/);
  assert.match(markup, /#研发/);
  assert.doesNotMatch(markup, /data-properties-empty|# 标签/);
  assert.match(markup, /role="combobox"[^>]*aria-autocomplete="list"/);
  assert.match(markup, /aria-label="添加属性"[^>]*aria-expanded="false"[^>]*>\+<\/button>/);
  assert.doesNotMatch(markup, /page-props-add-form/);
});

test("仅继承空间标签的只读文档也会显示标签", () => {
  const markup = renderToStaticMarkup(createElement(PagePropertiesBar, {
    token: "", props: undefined, spaceDefaultTags: ["研发"], readOnly: true, onUpdateProps() {},
  }));
  assert.match(markup, /#研发/);
  assert.doesNotMatch(markup, /data-properties-empty|page-props-add-chip|role="combobox"/);
});

test("空白文档提供标题区可聚焦的添加入口，初始不展开表单", () => {
  const markup = renderToStaticMarkup(createElement(PagePropertiesBar, {
    token: "", props: { pageStyle: { font: "serif" } }, onUpdateProps() {},
  }));
  assert.match(markup, /data-properties-empty="true"/);
  assert.match(markup, /aria-label="添加标签"[^>]*role="combobox"/);
  assert.match(markup, /data-testid="page-props-add-chip"[^>]*>\+ 添加属性<\/button>/);
  assert.doesNotMatch(markup, /page-props-add-form/);
});

test("只读空白文档不渲染属性栏", () => {
  const markup = renderToStaticMarkup(createElement(PagePropertiesBar, {
    token: "", props: {}, readOnly: true, onUpdateProps() {},
  }));
  assert.equal(markup, "");
});

test("已有属性初始折叠，并预览属性名和值", () => {
  const markup = renderToStaticMarkup(createElement(PagePropertiesBar, {
    token: "", props: { 状态: "草稿" }, onUpdateProps() {},
  }));
  assert.match(markup, /aria-expanded="false"[^>]*>.*状态: 草稿/);
  assert.doesNotMatch(markup, /data-properties-empty|page-prop-row-/);
});

test("内置标签复用同一份内容，且仅在展开视图中渲染为内置属性行", () => {
  for (const expanded of [false, true]) {
    const markup = renderToStaticMarkup(createElement(PageTagProperty, { expanded, children: "#工作" }));
    assert.equal(markup.match(/#工作/g)?.length, 1);
    if (expanded) assert.match(markup, /page-prop-row-tags.*标签.*内置.*#工作/);
    else assert.doesNotMatch(markup, /page-prop-row-tags|内置/);
    assert.doesNotMatch(markup, /删除/);
  }
});

test("添加属性时识别 tags、tag 和标签，并统一归入 props.tags", () => {
  for (const key of ["tags", " tag ", "Tags", "TAG", "标签"]) assert.equal(isTagPropertyKey(key), true);
  for (const key of ["aliases", "tagline", "标签列表"]) assert.equal(isTagPropertyKey(key), false);
  assert.deepEqual(mergePageTags(["已有"], "   #已有，#新增, 新增  "), { tags: ["已有", "新增"] });
});

test("旧 tag 属性可原子归并，超限或无效值保留原属性", () => {
  assert.deepEqual(mergePageTags(["工作"], ["#工作", "研发", "带空格的 标签"], true), {
    tags: ["工作", "研发", "带空格的 标签"], tag: null,
  });
  assert.deepEqual(mergePageTags([], "读书", true), { tags: ["读书"], tag: null });
  assert.deepEqual(mergePageTags(["old", "old"], ["old", "new", "new"], true), { tags: ["old", "new"], tag: null });
  assert.equal(mergePageTags([], ["a\tb"], true), null);
  assert.equal(mergePageTags([], Array.from({ length: 51 }, (_, i) => `tag ${i}`), true), null);
});
test("旧 tag 行保留原值并提供归并按钮", () => {
  const row = { value: ["原值"], kind: "tags" as const, readOnly: false, onMerge() {}, onCommit() {}, onDelete() {} };
  const legacy = renderToStaticMarkup(createElement(PropertyRowEditor, { ...row, propKey: "tag" }));
  assert.match(legacy, /page-prop-row-tag.*原值.*归并到标签/);
  const custom = renderToStaticMarkup(createElement(PropertyRowEditor, { ...row, propKey: "aliases" }));
  assert.match(custom, /data-color="\w+"[^>]*><span>原值<\/span>/);
  assert.doesNotMatch(custom, /归并到标签/);
});

test("旧 tag 的非字符串值保持原样，且不能一键归并", () => {
  for (const [value, kind] of [[{ nested: "原值" }, "text"], [["标签", { nested: "原值" }], "tags"], [42, "number"], [true, "checkbox"]] as const) {
    assert.equal(mergePageTags(["已有"], value, true), null);
    const markup = renderToStaticMarkup(createElement(PropertyRowEditor, {
      propKey: "tag", value, kind, readOnly: false, onMerge() {}, onCommit() {}, onDelete() {},
    }));
    assert.doesNotMatch(markup, /归并到标签|\[object Object\]/);
    assert.match(markup, /readOnly=""/i);
    assert.ok(markup.includes(`value="${JSON.stringify(value).replaceAll('"', "&quot;")}"`));
    const summary = renderToStaticMarkup(createElement(PagePropertiesBar, {
      token: "", props: { tag: value }, onUpdateProps() {},
    }));
    assert.doesNotMatch(summary, /\[object Object\]/);
  }
});
