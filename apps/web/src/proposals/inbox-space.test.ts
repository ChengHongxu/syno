import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import {
  computeFilteredInboxCounts,
  formatProposalSpaceLabel,
  matchesItemSpace,
  matchesProposalSpace,
  orderInboxSpaceOptions,
} from "./inbox-space.ts";

describe("inbox-space (全局收件箱空间标识与筛选)", () => {
  const spaces = [
    { id: "sp-notes", name: "笔记" },
    { id: "sp-vault", name: "MyVault" },
    { id: "sp-team", name: "项目" },
  ];

  it("orderInboxSpaceOptions 把当前活跃空间置顶并标注 isCurrent", () => {
    const ordered = orderInboxSpaceOptions(spaces, "sp-vault");
    assert.deepEqual(
      ordered.map((s) => [s.id, s.isCurrent]),
      [
        ["sp-vault", true],
        ["sp-notes", false],
        ["sp-team", false],
      ],
    );
  });

  it("matchesProposalSpace 支持单空间、跨空间与全部空间匹配", () => {
    const single = { spaceId: "sp-notes", spaceIds: ["sp-notes"] };
    const cross = { spaceId: "sp-notes", spaceIds: ["sp-notes", "sp-vault"] };
    const globalOnly = { spaceId: null, spaceIds: [] };

    assert.equal(matchesProposalSpace(single, "all"), true);
    assert.equal(matchesProposalSpace(single, "sp-notes"), true);
    assert.equal(matchesProposalSpace(single, "sp-vault"), false);
    assert.equal(matchesProposalSpace(cross, "sp-vault"), true);
    assert.equal(matchesProposalSpace(globalOnly, "sp-vault"), false);
    assert.equal(matchesProposalSpace(globalOnly, "all"), true);
  });

  it("matchesItemSpace 过滤单空间及无归属的全局任务", () => {
    assert.equal(matchesItemSpace("sp-notes", "all"), true);
    assert.equal(matchesItemSpace(null, "all"), true);
    assert.equal(matchesItemSpace("sp-notes", "sp-notes"), true);
    assert.equal(matchesItemSpace("sp-notes", "sp-vault"), false);
    assert.equal(matchesItemSpace(null, "sp-vault"), false);
  });

  it("formatProposalSpaceLabel 正确格式化单空间、多空间与全局回退", () => {
    assert.equal(formatProposalSpaceLabel({ spaceNames: ["笔记"] }), "笔记");
    assert.equal(formatProposalSpaceLabel({ spaceNames: ["笔记", "MyVault"] }), "笔记 · MyVault");
    assert.equal(formatProposalSpaceLabel({ spaceName: null, spaceNames: [] }), "全局");
    assert.equal(formatProposalSpaceLabel({ spaceName: null }, WORKSPACE_LABEL), "工作区");
  });

  it("computeFilteredInboxCounts 在 all 时使用服务端计数，按空间筛选时按过滤结果重新汇总", () => {
    const serverCounts = { proposals: 10, memoryCandidates: 6, mentions: 2, stale: 3, failedTasks: 1, total: 22 };
    assert.deepEqual(
      computeFilteredInboxCounts({
        spaceFilter: "all",
        serverCounts,
        filteredOpenProposalsCount: 0,
        filteredUnreadMentionsCount: 0,
        filteredStaleCount: 0,
        filteredUnackedFailedCount: 0,
      }),
      serverCounts,
    );

    assert.deepEqual(
      computeFilteredInboxCounts({
        spaceFilter: "sp-vault",
        serverCounts,
        filteredOpenProposalsCount: 1,
        filteredMemoryCandidatesCount: 4,
        filteredUnreadMentionsCount: 0,
        filteredStaleCount: 2,
        filteredUnackedFailedCount: 0,
      }),
      { proposals: 1, memoryCandidates: 4, mentions: 0, stale: 2, failedTasks: 0, total: 7 },
    );
  });

  it("旧版计数缺少记忆字段时默认使用 0", () => {
    const serverCounts = { proposals: 1, mentions: 0, stale: 0, failedTasks: 0, total: 1 };
    const filters = {
      serverCounts,
      filteredOpenProposalsCount: 0,
      filteredUnreadMentionsCount: 0,
      filteredStaleCount: 0,
      filteredUnackedFailedCount: 0,
    };
    assert.deepEqual(computeFilteredInboxCounts({ ...filters, spaceFilter: "all" }), { ...serverCounts, memoryCandidates: 0 });
    assert.deepEqual(computeFilteredInboxCounts({ ...filters, spaceFilter: "sp-team" }), {
      proposals: 0, memoryCandidates: 0, mentions: 0, stale: 0, failedTasks: 0, total: 0,
    });
  });
});
