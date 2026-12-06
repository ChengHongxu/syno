/**
 * 节点级权限聚焦视图与块级权限例外表操作（M4：节点级权限 UI + 块级权限只做「例外表」）。
 */
import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { isBlockTree, type BlockTree, blockText } from "@syno/blocks";
import type { NodeRow } from "@syno/db";
import { defineOp, type Relation, type TargetType } from "../types.js";
import { recordChange } from "../audit.js";
import {
  ALL_RELATIONS,
  expandSatisfiedRelations,
  relationImplies,
  resolveTargetChain,
  subjectOf,
} from "../policy.js";
import {
  type BlockAclEffect,
  loadEffectiveBlockRestrictions,
  redactBlockTree,
  summarizeTreeBlocks,
} from "../block-acl.js";
import { hasNodeEmbeddingsTable } from "../embedding-indexer.js";

const BlockAclSubjectSchema = z
  .string()
  .regex(
    /^(principal:[A-Z0-9]{26}|agent:\*|public:\*)$/,
    "subject 须为 principal:<ULID>、agent:* 或 public:*",
  );

const RAW_PRINCIPAL_ID_RE = /^(principal:)?[0-9A-HJKMNP-TV-Z]{26}$/i;

function formatFallbackActorName(rawActor: string): string {
  const raw = rawActor.trim();
  if (!raw || raw === "system" || raw === "bootstrap") {
    return "系统初始化";
  }
  if (raw.startsWith("principal:") || RAW_PRINCIPAL_ID_RE.test(raw)) {
    return "已移除成员";
  }
  return raw;
}

const BlockAclEffectSchema = z.enum(["deny_read", "deny_write"]);

export interface DirectNodeGrantItem {
  id: string;
  principalId: string;
  displayName: string;
  handle: string;
  kind: "human" | "agent" | "service";
  relation: Relation;
  expiresAt: string | null;
  grantedByName: string;
  createdAt: string;
}

export interface InheritedNodeGrantItem {
  id: string;
  principalId: string;
  displayName: string;
  handle: string;
  kind: "human" | "agent" | "service";
  relation: Relation;
  sourceObject: string;
  sourceType: TargetType;
  sourceTitle: string;
}

export interface BlockExceptionView {
  id: string;
  nodeId: string;
  blockId: string;
  blockPreview: string;
  blockMissing: boolean;
  subject: string;
  subjectLabel: string;
  subjectKind: "human" | "agent" | "service" | "wildcard";
  effect: BlockAclEffect;
  note: string | null;
  createdByName: string;
  createdAt: string;
}

export interface NodePermissionsView {
  node: {
    id: string;
    title: string;
    type: string;
    spaceId: string;
    spaceName: string;
    parentId: string | null;
    reviewState: string;
  };
  viewerCanManage: boolean;
  viewerAllowedRelations: Relation[];
  directGrants: DirectNodeGrantItem[];
  inheritedGrants: InheritedNodeGrantItem[];
  candidatePrincipals: Array<{
    id: string;
    kind: "human" | "agent" | "service";
    handle: string;
    displayName: string;
  }>;
  docBlocks: Array<{ id: string; type: string; depth: number; preview: string }>;
  blockExceptions: BlockExceptionView[];
}

export const nodePermissions = defineOp({
  name: "node.permissions",
  title: "查询节点级权限与块例外表",
  description:
    "读取单个节点的直接授权、沿上级目录/空间/工作空间继承的权限链，以及该节点的块级权限例外表（block_acl）。只读操作。",
  input: z.object({
    nodeId: z.string(),
  }),
  output: z.custom<NodePermissionsView>(),
  relation: "viewer",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    const nodeRes = await c.query<NodeRow>(
      "select * from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
      [input.nodeId, ctx.principal.workspace_id],
    );
    const nodeRow = nodeRes.rows[0];
    if (!nodeRow) throw new AppError("not_found", "节点不存在");

    const chain = await resolveTargetChain(c, ctx.principal.workspace_id, {
      type: "node",
      id: input.nodeId,
    });
    const chainObjects = chain.map((m) => m.object);
    const spaceMeta = chain.find((m) => m.type === "space");

    // 当前查看者在该节点上的治理能力判定
    const viewerGrantsRes = await c.query<{ relation: Relation }>(
      `select relation from grants
        where workspace_id = $1 and subject = $2 and object = any($3::text[])
          and (expires_at is null or expires_at > now())`,
      [ctx.principal.workspace_id, subjectOf(ctx.principal.id), chainObjects],
    );
    const viewerSatisfied = expandSatisfiedRelations(viewerGrantsRes.rows.map((r) => r.relation));
    const viewerCanManage =
      ctx.principal.kind === "human" &&
      ctx.principal.status === "active" &&
      viewerSatisfied.some((r) => relationImplies(r, "owner"));
    const viewerAllowedRelations = viewerCanManage
      ? ALL_RELATIONS.filter((r) => viewerSatisfied.includes(r))
      : [];

    // 拉取工作空间活跃主体清单
    const principalsRes = await c.query<{
      id: string;
      kind: "human" | "agent" | "service";
      handle: string;
      display_name: string;
      status: string;
    }>(
      `select id, kind, handle, display_name, status
         from principals
        where workspace_id = $1
        order by case kind when 'human' then 0 when 'agent' then 1 else 2 end, created_at asc`,
      [ctx.principal.workspace_id],
    );
    const principalById = new Map(principalsRes.rows.map((p) => [p.id, p]));

    // 拉取整条继承链上的全部有效授权
    const grantsRes = await c.query<{
      id: string;
      subject: string;
      relation: Relation;
      object: string;
      expires_at: Date | null;
      granted_by: string;
      created_at: Date;
    }>(
      `select id, subject, relation, object, expires_at, granted_by, created_at
         from grants
        where workspace_id = $1
          and object = any($2::text[])
          and (expires_at is null or expires_at > now())
        order by created_at asc`,
      [ctx.principal.workspace_id, chainObjects],
    );

    const metaByObject = new Map(chain.map((m) => [m.object, m]));
    const targetObject = `node:${input.nodeId}`;
    const directGrants: DirectNodeGrantItem[] = [];
    const inheritedGrants: InheritedNodeGrantItem[] = [];

    for (const g of grantsRes.rows) {
      if (!g.subject.startsWith("principal:")) continue;
      const pid = g.subject.slice("principal:".length);
      const p = principalById.get(pid);
      if (!p) continue;
      const granter = principalById.get(g.granted_by.replace(/^principal:/, ""));
      if (g.object === targetObject) {
        directGrants.push({
          id: g.id,
          principalId: pid,
          displayName: p.display_name || p.handle,
          handle: p.handle,
          kind: p.kind,
          relation: g.relation,
          expiresAt: g.expires_at ? g.expires_at.toISOString() : null,
          grantedByName: granter?.display_name || granter?.handle || formatFallbackActorName(g.granted_by),
          createdAt: g.created_at.toISOString(),
        });
      } else {
        const meta = metaByObject.get(g.object);
        if (!meta) continue;
        inheritedGrants.push({
          id: g.id,
          principalId: pid,
          displayName: p.display_name || p.handle,
          handle: p.handle,
          kind: p.kind,
          relation: g.relation,
          sourceObject: meta.object,
          sourceType: meta.type,
          sourceTitle: meta.title,
        });
      }
    }

    // 读取文档块列表（先对非 owner 调用者脱敏 deny_read 块）
    const rawTree: BlockTree | null = isBlockTree(nodeRow.doc) ? nodeRow.doc : null;
    const { denyRead } = await loadEffectiveBlockRestrictions(c, ctx.principal, input.nodeId);
    const visibleTree = rawTree ? redactBlockTree(rawTree, denyRead) : null;
    const docBlocks = summarizeTreeBlocks(visibleTree);

    // 读取块级权限例外表（非 owner 不回显其自身被 deny_read 隐藏块的原文摘录，避免借例外表反推机密文字）
    const aclRes = await c.query<{
      id: string;
      node_id: string;
      block_id: string;
      subject: string;
      effect: BlockAclEffect;
      note: string | null;
      created_by: string;
      created_at: Date;
    }>(
      `select id, node_id, block_id, subject, effect, note, created_by, created_at
         from block_acl
        where workspace_id = $1 and node_id = $2
        order by created_at desc`,
      [ctx.principal.workspace_id, input.nodeId],
    );

    const blockExceptions: BlockExceptionView[] = aclRes.rows.map((r) => {
      const targetBlock = visibleTree?.blocks[r.block_id] ?? null;
      const rawExists = Boolean(rawTree?.blocks[r.block_id]);
      let preview = `块 #${r.block_id.slice(-6)}`;
      if (targetBlock) {
        const txt = blockText(targetBlock).replace(/\s+/g, " ").trim();
        preview = txt ? txt.slice(0, 56) : `${targetBlock.type}（#${r.block_id.slice(-6)}）`;
      } else if (rawExists && denyRead.has(r.block_id)) {
        preview = `受限隐藏块（#${r.block_id.slice(-6)}）`;
      }

      let subjectLabel =
        r.subject === "public:*" ? "公开分享访客（public:*）" : "全部 Agent（agent:*）";
      let subjectKind: BlockExceptionView["subjectKind"] = "wildcard";
      if (r.subject.startsWith("principal:")) {
        const pid = r.subject.slice("principal:".length);
        const p = principalById.get(pid);
        subjectLabel = p ? `${p.display_name || p.handle} (@${p.handle})` : "已移除成员";
        subjectKind = p?.kind ?? "human";
      }
      const creator = principalById.get(r.created_by.replace(/^principal:/, ""));

      return {
        id: r.id,
        nodeId: r.node_id,
        blockId: r.block_id,
        blockPreview: preview,
        blockMissing: !rawExists,
        subject: r.subject,
        subjectLabel,
        subjectKind,
        effect: r.effect,
        note: r.note,
        createdByName: creator?.display_name || creator?.handle || formatFallbackActorName(r.created_by),
        createdAt: r.created_at.toISOString(),
      };
    });

    return {
      node: {
        id: nodeRow.id,
        title: nodeRow.title || "无标题",
        type: nodeRow.type,
        spaceId: nodeRow.space_id,
        spaceName: spaceMeta?.title ?? "",
        parentId: nodeRow.parent_id,
        reviewState: nodeRow.review_state,
      },
      viewerCanManage,
      viewerAllowedRelations,
      directGrants,
      inheritedGrants,
      candidatePrincipals: principalsRes.rows
        .filter((p) => p.status === "active")
        .map((p) => ({
          id: p.id,
          kind: p.kind,
          handle: p.handle,
          displayName: p.display_name || p.handle,
        })),
      docBlocks,
      blockExceptions,
    };
  },
});

export const blockAclUpsert = defineOp({
  name: "blockAcl.upsert",
  title: "设置块级权限例外",
  description:
    "在文档节点的块级权限例外表（block_acl）中新增或更新一条块例外规则：" +
    "deny_read 对指定主体隐藏该块及其子块，deny_write 锁定该块禁止指定主体修改或删除。仅限节点人类所有者操作。",
  input: z.object({
    nodeId: z.string(),
    blockId: z.string().min(1).max(64),
    subject: BlockAclSubjectSchema,
    effect: BlockAclEffectSchema,
    note: z.string().max(300).optional(),
  }),
  output: z.object({
    rule: z.object({
      id: z.string(),
      nodeId: z.string(),
      blockId: z.string(),
      subject: z.string(),
      effect: BlockAclEffectSchema,
      note: z.string().nullable(),
    }),
  }),
  relation: "owner",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 3,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind === "agent") {
      throw new AppError("forbidden", "Agent 不能修改块级权限例外");
    }
    if (input.subject === subjectOf(ctx.principal.id)) {
      throw new AppError("bad_request", "不能对自己设置块级权限限制");
    }

    const nodeRes = await c.query<NodeRow>(
      "select * from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
      [input.nodeId, ctx.principal.workspace_id],
    );
    const nodeRow = nodeRes.rows[0];
    if (!nodeRow) throw new AppError("not_found", "节点不存在");
    if (nodeRow.type !== "doc" && nodeRow.type !== "record") {
      throw new AppError("bad_request", "只有文档或记录节点支持设置块级权限例外");
    }
    const tree = isBlockTree(nodeRow.doc) ? nodeRow.doc : null;
    if (!tree || !tree.blocks[input.blockId]) {
      throw new AppError("not_found", "指定的块不存在于当前文档中");
    }

    if (input.subject.startsWith("principal:")) {
      const targetId = input.subject.slice("principal:".length);
      const pRes = await c.query<{ id: string }>(
        "select id from principals where id = $1 and workspace_id = $2",
        [targetId, ctx.principal.workspace_id],
      );
      if (!pRes.rows[0]) throw new AppError("not_found", "目标主体不存在");
    }

    const cleanNote = input.note?.trim() ? input.note.trim() : null;
    const candidateId = ulid();
    const res = await c.query<{
      id: string;
      node_id: string;
      block_id: string;
      subject: string;
      effect: BlockAclEffect;
      note: string | null;
    }>(
      `insert into block_acl (id, workspace_id, node_id, block_id, subject, effect, note, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (node_id, block_id, subject)
       do update set effect = excluded.effect, note = excluded.note, created_by = excluded.created_by, created_at = now()
       returning id, node_id, block_id, subject, effect, note`,
      [
        candidateId,
        ctx.principal.workspace_id,
        input.nodeId,
        input.blockId,
        input.subject,
        input.effect,
        cleanNote,
        ctx.principal.id,
      ],
    );
    const saved = res.rows[0]!;

    await recordChange(c, ctx, {
      op: "blockAcl.upsert",
      riskClass: 3,
      nodeId: input.nodeId,
      payload: {
        ruleId: saved.id,
        nodeId: input.nodeId,
        blockId: input.blockId,
        subject: input.subject,
        effect: input.effect,
        note: cleanNote,
      },
      inverse: { kind: "blockAcl.remove", id: saved.id },
    });

    if (saved.effect === "deny_read" && (await hasNodeEmbeddingsTable(c, ctx.pool))) {
      await c.query("delete from node_embeddings where node_id = $1", [input.nodeId]);
    }

    return {
      rule: {
        id: saved.id,
        nodeId: saved.node_id,
        blockId: saved.block_id,
        subject: saved.subject,
        effect: saved.effect,
        note: saved.note,
      },
    };
  },
});

export const blockAclRemove = defineOp({
  name: "blockAcl.remove",
  title: "移除块级权限例外",
  description: "删除一条块级权限例外规则，恢复该块继承当前节点的默认权限。仅限节点人类所有者操作。",
  input: z.object({
    nodeId: z.string(),
    ruleId: z.string(),
  }),
  output: z.object({ removed: z.boolean(), ruleId: z.string() }),
  relation: "owner",
  target: (input) => ({ type: "node", id: input.nodeId }),
  baseRisk: 3,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind === "agent") {
      throw new AppError("forbidden", "Agent 不能修改块级权限例外");
    }
    const del = await c.query<{
      id: string;
      block_id: string;
      subject: string;
      effect: BlockAclEffect;
      note: string | null;
    }>(
      `delete from block_acl
        where id = $1 and node_id = $2 and workspace_id = $3
        returning id, block_id, subject, effect, note`,
      [input.ruleId, input.nodeId, ctx.principal.workspace_id],
    );
    const row = del.rows[0];
    if (!row) throw new AppError("not_found", "块级权限例外规则不存在");

    await recordChange(c, ctx, {
      op: "blockAcl.remove",
      riskClass: 3,
      nodeId: input.nodeId,
      payload: {
        ruleId: row.id,
        nodeId: input.nodeId,
        blockId: row.block_id,
        subject: row.subject,
        effect: row.effect,
      },
      inverse: {
        kind: "blockAcl.upsert",
        nodeId: input.nodeId,
        blockId: row.block_id,
        subject: row.subject,
        effect: row.effect,
        note: row.note,
      },
    });

    if (row.effect === "deny_read" && (await hasNodeEmbeddingsTable(c, ctx.pool))) {
      await c.query("delete from node_embeddings where node_id = $1", [input.nodeId]);
    }

    return { removed: true, ruleId: row.id };
  },
});
