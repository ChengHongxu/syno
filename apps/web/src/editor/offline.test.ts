import assert from "node:assert/strict";
import { test } from "node:test";
import { isCollabAccessDenied } from "./offline.ts";

test("only explicit collaboration denials may remove a local draft", () => {
  for (const reason of ["syno:acl-denied", "syno:auth-denied", "forbidden", "Unauthorized", "当前主体无权访问", "凭据已失效", "collaboration access revoked"]) {
    assert.equal(isCollabAccessDenied(reason), true, reason);
  }
  for (const reason of ["syno:doc-load-error", "syno:doc-load-error: cannot read credentials", "permission-denied", "", "数据库连接超时", "文档内容无法在编辑器里打开", "network error"]) {
    assert.equal(isCollabAccessDenied(reason), false, reason);
  }
});
