import assert from "node:assert/strict";
import test from "node:test";
import { formatPublishOptions, formatShareActorCounts, getSharePopoverPlacement } from "./ShareModal.helpers.ts";

test("Share counts human members and Agents separately", () => {
  assert.equal(formatShareActorCounts([
    { kind: "human" }, { kind: "human" }, { kind: "agent" }, { kind: "service" },
  ]), "2 位成员 · 1 个 Agent");
});

test("Share aligns with the trigger and chooses the visible side", () => {
  const anchor = { top: 12, bottom: 42, rightInset: 100 };
  assert.deepEqual(getSharePopoverPlacement(anchor, 1200, 800), {
    top: 48, right: 100, maxHeight: 640,
  });
  assert.equal(getSharePopoverPlacement(anchor, 900, 800)?.right, 100);
  assert.equal(getSharePopoverPlacement(anchor, 1500, 800)?.right, 100);
  assert.equal(getSharePopoverPlacement({ ...anchor, rightInset: 300 }, 650, 800)?.right, 178);
  assert.deepEqual(getSharePopoverPlacement({ top: 675, bottom: 705, rightInset: 4 }, 1200, 720), {
    top: "auto", bottom: 51, right: 12, maxHeight: 640,
  });
  assert.deepEqual(getSharePopoverPlacement({ top: 675, bottom: 705, rightInset: 4 }, 1200, 300), {
    top: "auto", bottom: 12, right: 12, maxHeight: 276,
  });
  assert.equal(getSharePopoverPlacement(anchor, 375, 800), undefined);
});

test("Publish options summarize only non-default settings", () => {
  const defaults = {
    hasCustomTitle: false,
    hasPassword: false,
    expiryPreset: "never",
    includeChildren: true,
    allowComments: true,
    allowIndexing: true,
  } as const;
  assert.equal(formatPublishOptions(defaults), "");
  assert.equal(formatPublishOptions({ ...defaults, hasPassword: true, expiryPreset: "30d", allowIndexing: false }), "已设密码 · 30 天");
  assert.equal(formatPublishOptions({ ...defaults, hasCustomTitle: true, includeChildren: false, allowComments: false, allowIndexing: false }), "关闭评论 · 隐藏子页面导航 · 禁止收录 · 自定义标题");
});
