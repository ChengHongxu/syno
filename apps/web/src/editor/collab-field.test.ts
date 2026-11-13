/**
 * 回归：协作扩展必须读服务端写入的 fragment。
 *
 * 字段名不一致不会报错，只会让所有文档打开时正文为空，
 * 所以这里直接断言配置值，而不是依赖浏览器里的表现。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { FRAGMENT } from "@syno/editor";
import { collaborationField } from "./collab-field.ts";

test("协作扩展绑定的字段名与服务端一致", () => {
  const ext = collaborationField(new Y.Doc());
  assert.equal(ext.options.field, FRAGMENT);
  assert.notEqual(FRAGMENT, "default", "服务端字段名不能与客户端默认值碰巧相同，否则这条测试失去意义");
});
