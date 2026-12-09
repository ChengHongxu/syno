import test from "node:test";
import assert from "node:assert/strict";
import { extractPrincipalMentions, normalizeTree } from "@syno/blocks";
import {
  formatPrincipalMentionText,
  mergeUnifiedMentionItems,
  principalMentionHref,
  principalMentionTitle,
} from "./mentionUtils.ts";

test("mergeUnifiedMentionItems 按 Agent → 成员 → 页面分组并过滤已吊销与 service 主体", () => {
  const principals = [
    { id: "p-human-1", kind: "human", handle: "alice", displayName: "张爱丽", status: "active" },
    { id: "p-agent-1", kind: "agent", handle: "writer", displayName: "写作助手", status: "active" },
    { id: "p-revoked", kind: "agent", handle: "oldbot", displayName: "旧助手", status: "revoked" },
    { id: "p-svc", kind: "service", handle: "ci", displayName: "CI", status: "active" },
  ];
  const pages = [
    { id: "n-1", title: "写作规范" },
    { id: "n-2", title: "团队周报" },
  ];

  const all = mergeUnifiedMentionItems(principals, pages, "");
  assert.deepEqual(
    all.map((x) => `${x.kind}:${x.id}`),
    ["agent:p-agent-1", "human:p-human-1", "page:n-1", "page:n-2"],
  );

  // 按中文显示名或英文 handle 均可筛选
  const byHandle = mergeUnifiedMentionItems(principals, [], "wri");
  assert.equal(byHandle.length, 1);
  assert.equal(byHandle[0]?.id, "p-agent-1");

  const byChineseName = mergeUnifiedMentionItems(principals, [], "爱丽");
  assert.equal(byChineseName.length, 1);
  assert.equal(byChineseName[0]?.id, "p-human-1");
});

test("统一 @mention 插入的 /u/<principalId> + @handle 可被后端 extractPrincipalMentions 直接识别", () => {
  const agentItem = {
    id: "01JAGENT000000000000000001",
    kind: "agent" as const,
    label: "审校助手",
    handle: "reviewer-bot",
  };

  const text = formatPrincipalMentionText(agentItem);
  const href = principalMentionHref(agentItem.id);
  const title = principalMentionTitle(agentItem);

  assert.equal(text, "@reviewer-bot");
  assert.equal(href, "/u/01JAGENT000000000000000001");
  assert.equal(title, "Agent · 审校助手");

  // 模拟落库块树并交给 @syno/blocks 的 extractPrincipalMentions 校验契约
  const tree = normalizeTree(
    [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "请 " },
          {
            type: "text",
            text,
            marks: [{ type: "link", attrs: { href, title } }],
          },
          { type: "text", text: " 复核这一节" },
        ],
      },
    ],
    "01JHUMAN000000000000000001",
  );

  const extracted = extractPrincipalMentions(tree);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]?.targetPrincipalId, agentItem.id);
  assert.ok(extracted[0]?.snippet.includes("@reviewer-bot"));
});
