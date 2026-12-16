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
const { default: PagePropertiesBar, isPagePropertiesBarEmpty } = await import("./PagePropertiesBar.tsx")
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
