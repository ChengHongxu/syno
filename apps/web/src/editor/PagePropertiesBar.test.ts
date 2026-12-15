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
  assert.doesNotMatch(markup, /data-properties-empty/);
});

test("仅继承空间标签的只读文档也会显示标签", () => {
  const markup = renderToStaticMarkup(createElement(PagePropertiesBar, {
    token: "", props: undefined, spaceDefaultTags: ["研发"], readOnly: true, onUpdateProps() {},
  }));
  assert.match(markup, /#研发/);
  assert.doesNotMatch(markup, /data-properties-empty/);
});
