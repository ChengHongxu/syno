import { AppError, keyBetween, ulid } from "@syno/shared";
import { z } from "zod";
import type { NodeRow } from "@syno/db";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { clearOutgoingLinks, queryBacklinks, syncNodeLinks } from "../links.js";
import { subjectOf } from "../policy.js";
import {
  EMPTY_TREE,
  InputBlockSchema,
  BlockPatchSchema,
  diffTrees,
  isBlockTree,
  normalizeTree,
  patchTree,
  treeText,
  type BlockTree,
} from "@syno/blocks";
import { getSchema, validateTree } from "@syno/editor";

const NodeTypeSchema = z.enum(["doc", "collection", "record", "view", "canvas", "file", "link"]);

/**
 * 写入前的最后一道校验：块树必须在编辑器里打得开。
 *
 * normalizeTree 只保证结构自洽（id、父子引用），它不知道哪种块允许为空。
 * 一个空的 bulletList（比如调用方把子项写在了不认识的字段上，被 zod 静默丢弃）
 * 会顺利落库，直到有人打开这篇文档、codec 才报「容器块 bulletList 为空」——
 * 那时文档已经存坏了。写入点校验，把错误挡在产生它的那次调用里。
 */
function assertOpenable(tree: BlockTree): void {
  validateTree(tree, getSchema());
}

/** 返回给 Agent / UI 的精简节点视图 */
export interface NodeView {
  id: string;
  type: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  props: Record<string, unknown>;
  reviewState: string;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

export function toNodeView(r: NodeRow): NodeView {
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    spaceId: r.space_id,
    parentId: r.parent_id,
    props: r.props,
    reviewState: r.review_state,
    createdBy: r.created_by,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at.toISOString(),
  };
}

async function nextSortKey(
  c: import("pg").PoolClient,
  spaceId: string,
  parentId: string | null,
): Promise<string> {
  const res = await c.query<{ sort_key: string }>(
    parentId
      ? "select sort_key from nodes where space_id = $1 and parent_id = $2 order by sort_key collate \"C\" desc limit 1"
      : "select sort_key from nodes where space_id = $1 and parent_id is null order by sort_key collate \"C\" desc limit 1",
    parentId ? [spaceId, parentId] : [spaceId],
  );
  return keyBetween(res.rows[0]?.sort_key ?? null, null);
}

async function loadNode(c: import("pg").PoolClient, nodeId: string): Promise<NodeRow> {
  const res = await c.query<NodeRow>("select * from nodes where id = $1 and deleted_at is null", [
    nodeId,
  ]);
  const row = res.rows[0];
  if (!row) throw new AppError("not_found", "节点不存在");
  return row;
}

export const nodeCreate = defineOp({
  name: "node.create",
  title: "创建节点",
  description:
    "在工作空间中创建一篇文档（type=doc）或一条结构化记录（type=record，需指定 parentId 指向集合）。" +
    "创建文档时可用 blocks 一次性写入初始块。若不确定应该放在哪个空间，先用 space.list 查看。" +
    "这是可逆的低风险操作，会记录审计。",
  input: z.object({
    spaceId: z.string().optional().describe("目标空间 ID；省略时用 parentId 所在空间"),
    parentId: z.string().optional().describe("父节点 ID；省略则创建在空间根下"),
    type: NodeTypeSchema.default("doc"),
    title: z.string().max(500).default(""),
    blocks: z.array(InputBlockSchema).optional().describe("初始块（仅 doc 有效）"),
    props: z.record(z.string(), z.unknown()).optional(),
  }),
  output: z.object({ node: z.custom<NodeView>() }),
  relation: "editor",
  target: (input) =>
    input.parentId ? { type: "node", id: input.parentId } : { type: "space", id: input.spaceId! },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    if (!input.spaceId && !input.parentId) {
      throw new AppError("bad_request", "spaceId 与 parentId 至少提供一个");
    }
    let spaceId = input.spaceId;
    if (input.parentId) {
      const parent = await loadNode(c, input.parentId);
      spaceId = parent.space_id;
      if (input.type === "record" && parent.type !== "collection") {
        throw new AppError("bad_request", "记录（record）只能创建在集合（collection）下");
      }
    }
    if (!spaceId) throw new AppError("bad_request", "无法确定目标空间");

    const tree: BlockTree | null =
      input.type === "doc" ? normalizeTree(input.blocks ?? [], ctx.principal.id) : null;
    if (tree) assertOpenable(tree);
    const id = ulid();
    const sortKey = await nextSortKey(c, spaceId, input.parentId ?? null);

    const res = await c.query<NodeRow>(
      `insert into nodes
        (id, workspace_id, space_id, parent_id, type, title, props, doc, sort_key, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$10)
       returning *`,
      [
        id,
        ctx.principal.workspace_id,
        spaceId,
        input.parentId ?? null,
        input.type,
        input.title,
        JSON.stringify(input.props ?? {}),
        tree ? JSON.stringify(tree) : null,
        sortKey,
        ctx.principal.id,
      ],
    );

    if (tree) {
      await syncNodeLinks(c, ctx.principal.workspace_id, id, tree);
    }

    await recordChange(c, ctx, {
      op: "node.create",
      riskClass: 1,
      nodeId: id,
      payload: {
        nodeId: id,
        type: input.type,
        title: input.title,
        spaceId,
        parentId: input.parentId ?? null,
        blockCount: tree ? Object.keys(tree.blocks).length : 0,
      },
      inverse: { kind: "node.delete", nodeId: id },
    });

    return { node: toNodeView(res.rows[0]!) };
  },
});

export const nodeGet = defineOp({
  name: "node.get",
  title: "读取节点",
  description:
    "读取一个节点的元信息与正文。includeDoc=true 时返回块树（blocks 为扁平 map，root 是顶层顺序），" +
    "改内容前先用它拿到准确的块 ID。只读操作。",
  input: z.object({
    nodeId: z.string(),
    includeDoc: z.boolean().default(true),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    doc: z.unknown().nullable(),
    text: z.string().describe("按渲染顺序拼接的纯文本，便于快速理解内容"),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, _ctx, c) {
    const row = await loadNode(c, input.nodeId);
    const doc = input.includeDoc ? (isBlockTree(row.doc) ? row.doc : null) : null;
    return {
      node: toNodeView(row),
      doc,
      text: doc ? treeText(doc) : "",
    };
  },
});

export const nodeList = defineOp({
  name: "node.list",
  title: "列出节点",
  description:
    "按空间或父节点列出子节点（不含正文）。用于浏览目录结构。只读操作。",
  input: z.object({
    spaceId: z.string().optional(),
    parentId: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
    // 上一页最后一条的 sortKey。sort_key 只在同级内唯一，所以必须成对带上 id，
    // 否则跨父节点的全空间列表会漏掉同键的节点。
    after: z.object({ sortKey: z.string(), id: z.string() }).optional(),
  }),
  output: z.object({
    nodes: z.array(z.custom<NodeView>()),
    // 本页排满时给出下一页的起点；不满则没有下一页
    nextCursor: z.object({ sortKey: z.string(), id: z.string() }).nullable(),
  }),
  relation: "viewer",
  // 三个参数都可省：省略时按工作空间列出全部节点（侧栏的默认调用）。
  // 若这里退回 space:"" ，权限判定会查不到空间直接报「空间不存在」，
  // 整个文档列表就永远加载不出来。
  target: (input, ctx) =>
    input.parentId
      ? { type: "node", id: input.parentId }
      : input.spaceId
        ? { type: "space", id: input.spaceId }
        : { type: "workspace", id: ctx.principal.workspace_id },
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<NodeRow>(
      `select * from nodes
        where workspace_id = $1 and deleted_at is null
          and ($2::text is null or space_id = $2)
          and ($3::text is null or parent_id = $3)
          and ($4::text is null or (sort_key collate "C", id) > ($4, $5))
        order by sort_key collate "C", id
        limit $6`,
      [
        ctx.principal.workspace_id,
        input.spaceId ?? null,
        input.parentId ?? null,
        input.after?.sortKey ?? null,
        input.after?.id ?? null,
        input.limit,
      ],
    );
    const nodes = res.rows.map(toNodeView);
    const last = res.rows.at(-1);
    return {
      nodes,
      nextCursor: res.rows.length === input.limit && last ? { sortKey: last.sort_key, id: last.id } : null,
    };
  },
});

export const nodeSetBlocks = defineOp({
  name: "node.setBlocks",
  title: "替换文档正文",
  description:
    "用一组块原子替换整篇文档的正文。这是 Agent 写正文的唯一通道。" +
    "传入完整的新块树（嵌套结构，可省略 id 让平台生成；保留原有 id 的块会被识别为「修改」）。" +
    "服务端会计算块级 diff 并写入审计；高风险时可能转为待审批提案。" +
    "不要用它做局部追加——局部修改请先 node.get 拿到块树，改完再整体提交。",
  input: z.object({
    nodeId: z.string(),
    blocks: z.array(InputBlockSchema),
    rationale: z.string().max(2000).optional().describe("为什么做这次修改；会进入审计与提案"),
    expectedUpdatedAt: z
      .string()
      .optional()
      .describe("乐观并发：若节点在此之后被改过则失败，避免覆盖他人修改"),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    diff: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(z.string()),
      before: z.number(),
      after: z.number(),
    }),
    changeId: z.string(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId);
    if (row.type !== "doc") throw new AppError("bad_request", "只有 doc 类型节点有块树");

    if (input.expectedUpdatedAt && row.updated_at.toISOString() !== input.expectedUpdatedAt) {
      throw new AppError("conflict", "节点已被修改，请重新读取后再提交", {
        currentUpdatedAt: row.updated_at.toISOString(),
      });
    }

    const before: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    const after = normalizeTree(input.blocks, ctx.principal.id);
    assertOpenable(after);
    const diff = diffTrees(before, after);

    const updated = await c.query<NodeRow>(
      `update nodes set doc = $2::jsonb, updated_by = $3, updated_at = now()
        where id = $1 returning *`,
      [input.nodeId, JSON.stringify(after), ctx.principal.id],
    );

    // 出链索引跟着正文一起重建：删掉旧的、按新树插入
    await syncNodeLinks(c, ctx.principal.workspace_id, input.nodeId, after);

    const change = await recordChange(c, ctx, {
      op: "node.setBlocks",
      riskClass: 2,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        rationale: input.rationale ?? null,
        diff: {
          added: diff.added,
          removed: diff.removed,
          changed: diff.changed,
          before: diff.before,
          after: diff.after,
        },
      },
      // 逆操作存整棵树：撤销是一次新的写入，历史永不删
      inverse: { kind: "node.restoreDoc", nodeId: input.nodeId, doc: before },
    });

    return {
      node: toNodeView(updated.rows[0]!),
      diff,
      changeId: change.id,
    };
  },
});

export const nodePatchBlocks = defineOp({
  name: "node.patchBlocks",
  title: "局部修改文档",
  description:
    "用一组块级补丁局部修改文档正文，不必回传整篇。支持四种操作：" +
    "insert（在 parentId 下、afterId 之后插入一个块树）、update（改指定块的文本/内容/属性）、" +
    "delete（删除指定块及其子块）、move（把块挪到新位置）。" +
    "补丁按顺序原子应用，任一失败整批不生效。被改的块会标记最后编辑者，" +
    "人类在正文左侧看到 Agent 的痕迹。" +
    "改某块前建议用 node.get 拿到 blockId；update 可带 expectedText 防止覆盖他人刚做的编辑。",
  input: z.object({
    nodeId: z.string(),
    patches: z.array(BlockPatchSchema).min(1).max(200).describe("按顺序应用的块级补丁"),
    rationale: z.string().max(2000).optional().describe("为什么做这次修改；会进入审计与提案"),
    expectedUpdatedAt: z
      .string()
      .optional()
      .describe("乐观并发：若节点在此之后被改过则失败，避免覆盖他人修改"),
  }),
  output: z.object({
    node: z.custom<NodeView>(),
    diff: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(z.string()),
      before: z.number(),
      after: z.number(),
    }),
    changeId: z.string(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId);
    if (row.type !== "doc") throw new AppError("bad_request", "只有 doc 类型节点有块树");

    if (input.expectedUpdatedAt && row.updated_at.toISOString() !== input.expectedUpdatedAt) {
      throw new AppError("conflict", "节点已被修改，请重新读取后再提交", {
        currentUpdatedAt: row.updated_at.toISOString(),
      });
    }

    const before: BlockTree = isBlockTree(row.doc) ? row.doc : EMPTY_TREE;
    const after = patchTree(before, input.patches, ctx.principal.id);
    assertOpenable(after);
    const diff = diffTrees(before, after);
    if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
      throw new AppError("bad_request", "补丁没有产生任何改动");
    }

    const updated = await c.query<NodeRow>(
      `update nodes set doc = $2::jsonb, updated_by = $3, updated_at = now()
        where id = $1 returning *`,
      [input.nodeId, JSON.stringify(after), ctx.principal.id],
    );

    await syncNodeLinks(c, ctx.principal.workspace_id, input.nodeId, after);

    const change = await recordChange(c, ctx, {
      op: "node.patchBlocks",
      riskClass: 2,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        rationale: input.rationale ?? null,
        patches: input.patches,
        diff: {
          added: diff.added,
          removed: diff.removed,
          changed: diff.changed,
          before: diff.before,
          after: diff.after,
        },
      },
      inverse: { kind: "node.restoreDoc", nodeId: input.nodeId, doc: before },
    });

    return {
      node: toNodeView(updated.rows[0]!),
      diff,
      changeId: change.id,
    };
  },
});

export const nodeMove = defineOp({
  name: "node.move",
  title: "移动节点",
  description:
    "把节点移动到另一个父节点或空间下的指定位置。beforeId 指定插入在哪个兄弟节点之前；省略则追加到末尾。" +
    "中风险操作，会记录审计。",
  input: z.object({
    nodeId: z.string(),
    parentId: z.string().nullable().optional(),
    spaceId: z.string().optional(),
    beforeId: z.string().nullable().optional(),
  }),
  output: z.object({ node: z.custom<NodeView>() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId);
    const spaceId = input.spaceId ?? row.space_id;

    let parentId = input.parentId === undefined ? row.parent_id : input.parentId;
    if (parentId === input.nodeId) throw new AppError("bad_request", "不能把节点移动到自己下面");
    if (parentId) {
      const parent = await loadNode(c, parentId);
      if (parent.space_id !== spaceId) {
        throw new AppError("bad_request", "父节点与目标空间不一致");
      }
    }

    const beforeKey = input.beforeId
      ? (
          await c.query<{ sort_key: string }>("select sort_key from nodes where id = $1", [
            input.beforeId,
          ])
        ).rows[0]?.sort_key
      : null;
    if (input.beforeId && beforeKey === undefined) {
      throw new AppError("not_found", "beforeId 不存在");
    }
    const sortKey = await nextSortKey(c, spaceId, parentId ?? null);

    const updated = await c.query<NodeRow>(
      `update nodes set space_id = $2, parent_id = $3, sort_key = $4,
              updated_by = $5, updated_at = now()
        where id = $1 returning *`,
      [input.nodeId, spaceId, parentId ?? null, beforeKey ?? sortKey, ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "node.move",
      riskClass: 2,
      nodeId: input.nodeId,
      payload: {
        nodeId: input.nodeId,
        from: { spaceId: row.space_id, parentId: row.parent_id, sortKey: row.sort_key },
        to: { spaceId, parentId: parentId ?? null },
      },
      inverse: { kind: "node.restorePlacement", nodeId: input.nodeId, spaceId: row.space_id, parentId: row.parent_id, sortKey: row.sort_key },
    });

    return { node: toNodeView(updated.rows[0]!) };
  },
});

export const nodeUpdateTitle = defineOp({
  name: "node.updateTitle",
  title: "更新节点标题",
  description:
    "修改节点的显示标题。这是轻量操作，不影响正文内容。可逆，会记录审计。",
  input: z.object({
    nodeId: z.string(),
    title: z.string().max(500),
  }),
  output: z.object({ node: z.custom<NodeView>() }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId);
    const updated = await c.query<NodeRow>(
      `update nodes set title = $2, updated_by = $3, updated_at = now()
        where id = $1 returning *`,
      [input.nodeId, input.title, ctx.principal.id],
    );
    await recordChange(c, ctx, {
      op: "node.updateTitle",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: { nodeId: input.nodeId, before: row.title, after: input.title },
      inverse: { kind: "node.updateTitle", nodeId: input.nodeId, title: row.title },
    });
    return { node: toNodeView(updated.rows[0]!) };
  },
});

/**
 * 反向链接：谁在这篇文档里提到了我。
 *
 * 索引由 node.setBlocks 维护，这里只读。目标节点本身要过一次 ACL；
 * 来源文档各自再过一次（在 SQL 里），避免「他引用了我不代表他有权被看见」的反向泄漏。
 */
export const nodeBacklinks = defineOp({
  name: "node.backlinks",
  title: "查看反向链接",
  description:
    "列出引用了指定节点的文档及引用位置（块级）。内部链接写在正文里，形式是 href 为 /p/<nodeId> 的链接。" +
    "回答「这篇文档被谁提到过」时用它。只读操作，结果已按权限过滤。",
  input: z.object({
    nodeId: z.string(),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  output: z.object({
    nodeId: z.string(),
    backlinks: z.array(
      z.object({
        sourceNodeId: z.string(),
        title: z.string(),
        blockId: z.string(),
        snippet: z.string(),
        spaceId: z.string(),
        updatedAt: z.string(),
      }),
    ),
  }),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const rows = await queryBacklinks(
      c,
      ctx.principal.workspace_id,
      input.nodeId,
      subjectOf(ctx.principal.id),
      input.limit,
    );
    return {
      nodeId: input.nodeId,
      backlinks: rows.map((r) => ({
        sourceNodeId: r.sourceNodeId,
        title: r.title,
        blockId: r.blockId,
        snippet: r.snippet,
        spaceId: r.spaceId,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  },
});

export const nodeDelete = defineOp({
  name: "node.delete",
  title: "删除节点",
  description:
    "删除节点及其全部子节点（软删除：标记 deleted_at，数据保留可恢复）。" +
    "删除后 node.list / node.get / 搜索都不再返回这些节点。高风险操作，会记录审计。",
  input: z.object({ nodeId: z.string() }),
  output: z.object({
    nodeId: z.string(),
    deletedIds: z.array(z.string()),
    count: z.number(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 3,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const row = await loadNode(c, input.nodeId);
    // 软删除不会触发外键级联，子孙节点要自己沿 parent_id 找出来一并标记
    const deleted = await c.query<{ id: string }>(
      `with recursive t as (
         select id from nodes where id = $1
         union all
         select n.id from nodes n join t on n.parent_id = t.id where n.deleted_at is null
       )
       update nodes set deleted_at = now(), updated_by = $2, updated_at = now()
        where id in (select id from t) and deleted_at is null
        returning id`,
      [input.nodeId, ctx.principal.id],
    );
    const deletedIds = deleted.rows.map((r) => r.id);
    // 出链索引同步清理；入链（别人指向这些节点）保留，恢复后自动生效
    await clearOutgoingLinks(c, deletedIds);
    await recordChange(c, ctx, {
      op: "node.delete",
      riskClass: 3,
      nodeId: input.nodeId,
      payload: { nodeId: input.nodeId, title: row.title, deletedIds, count: deletedIds.length },
      inverse: { kind: "node.restore", nodeIds: deletedIds },
    });
    return { nodeId: input.nodeId, deletedIds, count: deletedIds.length };
  },
});

export const nodeRestore = defineOp({
  name: "node.restore",
  title: "恢复节点",
  description:
    "恢复一次 node.delete 删掉的节点：根节点和同一次删除里一并标记的子孙节点。" +
    "节点未被删除时返回 bad_request。",
  input: z.object({ nodeId: z.string() }),
  output: z.object({
    nodeId: z.string(),
    restoredIds: z.array(z.string()),
    count: z.number(),
  }),
  relation: "editor",
  target: (input) => ({ type: "node", id: input.nodeId, includeDeleted: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const root = await c.query<{ title: string | null; deleted_at: Date | null }>(
      "select title, deleted_at from nodes where id = $1",
      [input.nodeId],
    );
    const row = root.rows[0];
    if (!row) throw new AppError("not_found", "节点不存在");
    if (!row.deleted_at) throw new AppError("bad_request", "节点未被删除，无需恢复");
    // 同一次删除在一个事务里完成，deleted_at 相同；早先单独删掉的子孙保持删除状态
    const restored = await c.query<{ id: string }>(
      `with recursive t as (
         select id from nodes where id = $1
         union all
         select n.id from nodes n join t on n.parent_id = t.id where n.deleted_at = $2
       )
       update nodes set deleted_at = null, updated_by = $3, updated_at = now()
        where id in (select id from t)
        returning id`,
      [input.nodeId, row.deleted_at, ctx.principal.id],
    );
    const restoredIds = restored.rows.map((r) => r.id);
    await recordChange(c, ctx, {
      op: "node.restore",
      riskClass: 1,
      nodeId: input.nodeId,
      payload: { nodeId: input.nodeId, title: row.title, restoredIds, count: restoredIds.length },
      inverse: { kind: "node.delete", nodeId: input.nodeId },
    });
    return { nodeId: input.nodeId, restoredIds, count: restoredIds.length };
  },
});
