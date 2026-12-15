import assert from "node:assert/strict";
import test from "node:test";
import { MEMBER_PASSWORD_MAX_LENGTH, MEMBER_PASSWORD_MIN_LENGTH, memberPasswordError } from "./member-password.ts";

test("allows skipping the password on invitation but blocks an empty password retry", () => {
  assert.equal(memberPasswordError("", false), undefined);
  assert.equal(memberPasswordError("", true), "请重新输入初始登录密码。");
});

test("enforces the password length policy when inviting or retrying", () => {
  for (const retrying of [false, true]) {
    assert.ok(memberPasswordError("a".repeat(MEMBER_PASSWORD_MIN_LENGTH - 1), retrying));
    assert.equal(memberPasswordError("a".repeat(MEMBER_PASSWORD_MIN_LENGTH), retrying), undefined);
    assert.equal(memberPasswordError("a".repeat(MEMBER_PASSWORD_MAX_LENGTH), retrying), undefined);
    assert.ok(memberPasswordError("a".repeat(MEMBER_PASSWORD_MAX_LENGTH + 1), retrying));
  }
});
