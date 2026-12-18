/**
 * 公开分享链接（节点 / 空间）与访客评论治理操作（M5：可分享与可部署）。
 *
 * 治理边界：
 * 1. 创建、修改、吊销公开分享以及治理访客评论均要求持有目标资源上的 `publisher`（或 `owner`）权限，且仅限人类执行（`humanOnly: true`）。
 * 2. 访问密码采用 Argon2id 哈希存储，修改或清除密码时自动递增 `password_version`，使历史解锁 Cookie 即刻失效。
 * 3. 所有变更完整记入 `changes` 哈希链审计日志。
 */
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import type { PoolClient } from "pg";
import { defineOp, type Relation } from "../types.js";
import { recordChange } from "../audit.js";
import {
  assertAccess,
  expandSatisfiedRelations,
  relationImplies,
  resolveTargetChain,
  subjectOf,
} from "../policy.js";
import { hashSharePassword, mintShareToken } from "../share-crypto.js";

export interface ShareLinkRow {
  id: string;
  workspace_id: string;
  token: string;
  target_type: "node" | "space";
  target_id: string;
  space_id: string;
  node_id: string | null;
  title: string;
  include_children: boolean;
  allow_comments: boolean;
  allow_indexing: boolean;
  password_hash: string | null;
  password_version: number;
  expires_at: Date | null;
  view_count: string | number;
  last_viewed_at: Date | null;
  created_by: string;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ShareLinkView {
  id: string;
  token: string;
  urlPath: string;
  targetType: "node" | "space";
  targetId: string;
  targetTitle: string;
  spaceId: string;
  nodeId: string | null;
  title: string;
  includeChildren: boolean;
  allowComments: boolean;
  allowIndexing: boolean;
  hasPassword: boolean;
  expiresAt: string | null;
  isExpired: boolean;
  isActive: boolean;
  viewCount: number;
  commentCount: number;
  lastViewedAt: string | null;
  createdBy: string;
  createdByName: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShareCommentView {
  id: string;
  shareId: string;
  shareToken: string;
  nodeId: string;
  nodeTitle: string;
  blockId: string | null;
  authorName: string;
  /** 仅持有 publisher/owner 的管理员可见，不对普通只读成员暴露 */
  authorContact: string | null;
  body: string;
  status: "visible" | "hidden";
  createdAt: string;
}

export interface ShareOverviewResult {
  nodeId: string | null;
  nodeTitle: string | null;
  spaceId: string;
  spaceName: string;
  viewerCanPublishNode: boolean;
  viewerCanPublishSpace: boolean;
  nodeShares: ShareLinkView[];
  spaceShares: ShareLinkView[];
}

async function hasRelationOnTarget(
  c: PoolClient,
  workspaceId: string,
  principalId: string,
  principalKind: string,
  principalStatus: string,
  required: Relation,
  target: { type: "node" | "space"; id: string },
  humanOnly = false,
): Promise<boolean> {
  if (principalStatus !== "active") return false;
  if (humanOnly && principalKind !== "human") return false;
  try {
    const chain = await resolveTargetChain(c, workspaceId, target);
    const objects = chain.map((m) => m.object);
    const res = await c.query<{ relation: Relation }>(
      `select relation from grants
        where workspace_id = $1 and subject = $2 and object = any($3::text[])
          and (expires_at is null or expires_at > now())`,
      [workspaceId, subjectOf(principalId), objects],
    );
    const satisfied = expandSatisfiedRelations(res.rows.map((r) => r.relation));
    return satisfied.some((r) => relationImplies(r, required));
  } catch {
    return false;
  }
}

function parseOptionalExpiresAt(raw: string | null | undefined): Date | null {
  if (!raw || !raw.trim()) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new AppError("bad_request", "无效的有效期时间格式");
  }
  if (d.getTime() <= Date.now()) {
    throw new AppError("bad_request", "有效期必须晚于当前时间");
  }
  return d;
}

async function hydrateShareViews(
  c: PoolClient,
  workspaceId: string,
  rows: ShareLinkRow[],
): Promise<ShareLinkView[]> {
  if (rows.length === 0) return [];
  const shareIds = rows.map((r) => r.id);
  const nodeIds = Array.from(new Set(rows.map((r) => r.node_id).filter((v): v is string => Boolean(v))));
  const spaceIds = Array.from(new Set(rows.map((r) => r.space_id)));
  const creatorIds = Array.from(new Set(rows.map((r) => r.created_by)));

  const commentCountsRes = await c.query<{ share_id: string; cnt: string }>(
    `select share_id, count(*)::text as cnt
       from share_comments
      where workspace_id = $1 and share_id = any($2::text[]) and status = 'visible'
      group by share_id`,
    [workspaceId, shareIds],
  );
  const nodesRes =
    nodeIds.length > 0
      ? await c.query<{ id: string; title: string }>(
          "select id, title from nodes where workspace_id = $1 and id = any($2::text[])",
          [workspaceId, nodeIds],
        )
      : { rows: [] as Array<{ id: string; title: string }> };
  const spacesRes = await c.query<{ id: string; name: string }>(
    "select id, name from spaces where workspace_id = $1 and id = any($2::text[])",
    [workspaceId, spaceIds],
  );
  const creatorsRes = await c.query<{ id: string; display_name: string; handle: string }>(
    "select id, display_name, handle from principals where workspace_id = $1 and id = any($2::text[])",
    [workspaceId, creatorIds],
  );

  const commentMap = new Map(commentCountsRes.rows.map((r) => [r.share_id, Number(r.cnt)]));
  const nodeTitleMap = new Map(nodesRes.rows.map((r) => [r.id, r.title || "无标题"]));
  const spaceNameMap = new Map(spacesRes.rows.map((r) => [r.id, r.name]));
  const creatorMap = new Map(
    creatorsRes.rows.map((r) => [r.id, r.display_name || r.handle || r.id.slice(-6)]),
  );

  const now = Date.now();
  return rows.map((r) => {
    const isExpired = Boolean(r.expires_at && r.expires_at.getTime() <= now);
    const isActive = !r.revoked_at && !isExpired;
    const targetTitle =
      r.target_type === "node"
        ? (nodeTitleMap.get(r.target_id) ?? "已删除页面")
        : (spaceNameMap.get(r.target_id) ?? "工作空间");
    return {
      id: r.id,
      token: r.token,
      urlPath: `/s/${r.token}`,
      targetType: r.target_type,
      targetId: r.target_id,
      targetTitle,
      spaceId: r.space_id,
      nodeId: r.node_id,
      title: r.title,
      includeChildren: r.include_children,
      allowComments: r.allow_comments,
      allowIndexing: r.allow_indexing,
      hasPassword: Boolean(r.password_hash),
      expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
      isExpired,
      isActive,
      viewCount: Number(r.view_count ?? 0),
      commentCount: commentMap.get(r.id) ?? 0,
      lastViewedAt: r.last_viewed_at ? r.last_viewed_at.toISOString() : null,
      createdBy: r.created_by,
      createdByName: creatorMap.get(r.created_by) ?? r.created_by.slice(-6),
      revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  });
}

export const shareList = defineOp({
  name: "share.list",
  title: "查询公开分享链接",
  description: "查询当前页面及所属空间的公开分享链接与发布权限概况。只读操作。",
  input: z.object({
    nodeId: z.string().optional(),
    spaceId: z.string().optional(),
    includeRevoked: z.boolean().optional(),
  }),
  output: z.custom<ShareOverviewResult>(),
  relation: "viewer",
  target: (_input, ctx) => ({
    type: "workspace",
    id: ctx.principal.workspace_id,
    anyScope: true,
  }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    let resolvedSpaceId = input.spaceId ?? null;
    let nodeTitle: string | null = null;

    if (input.nodeId) {
      await assertAccess(c, ctx.principal, "viewer", { type: "node", id: input.nodeId });
      const nRes = await c.query<{ id: string; title: string; space_id: string }>(
        "select id, title, space_id from nodes where id = $1 and workspace_id = $2 and deleted_at is null",
        [input.nodeId, ctx.principal.workspace_id],
      );
      const nRow = nRes.rows[0];
      if (!nRow) throw new AppError("not_found", "节点不存在");
      nodeTitle = nRow.title || "无标题";
      resolvedSpaceId = nRow.space_id;
    } else if (resolvedSpaceId) {
      await assertAccess(c, ctx.principal, "viewer", { type: "space", id: resolvedSpaceId });
    } else {
      throw new AppError("bad_request", "nodeId 与 spaceId 至少提供一项");
    }

    const sRes = await c.query<{ id: string; name: string }>(
      "select id, name from spaces where id = $1 and workspace_id = $2",
      [resolvedSpaceId, ctx.principal.workspace_id],
    );
    const spaceRow = sRes.rows[0];
    if (!spaceRow) throw new AppError("not_found", "空间不存在");

    const canViewSpace = await hasRelationOnTarget(
      c,
      ctx.principal.workspace_id,
      ctx.principal.id,
      ctx.principal.kind,
      ctx.principal.status,
      "viewer",
      { type: "space", id: spaceRow.id },
    );
    const viewerCanPublishNode = input.nodeId
      ? await hasRelationOnTarget(
          c,
          ctx.principal.workspace_id,
          ctx.principal.id,
          ctx.principal.kind,
          ctx.principal.status,
          "publisher",
          { type: "node", id: input.nodeId },
          true,
        )
      : false;
    const viewerCanPublishSpace = await hasRelationOnTarget(
      c,
      ctx.principal.workspace_id,
      ctx.principal.id,
      ctx.principal.kind,
      ctx.principal.status,
      "publisher",
      { type: "space", id: spaceRow.id },
      true,
    );

    const revokedFilter = input.includeRevoked ? "" : "and revoked_at is null";

    const nodeShareRows = input.nodeId
      ? (
          await c.query<ShareLinkRow>(
            `select * from share_links
              where workspace_id = $1 and target_type = 'node' and target_id = $2 ${revokedFilter}
              order by created_at desc`,
            [ctx.principal.workspace_id, input.nodeId],
          )
        ).rows
      : [];

    const spaceShareRows = canViewSpace
      ? (
          await c.query<ShareLinkRow>(
            `select * from share_links
              where workspace_id = $1 and target_type = 'space' and target_id = $2 ${revokedFilter}
              order by created_at desc`,
            [ctx.principal.workspace_id, spaceRow.id],
          )
        ).rows
      : [];

    const nodeShares = await hydrateShareViews(c, ctx.principal.workspace_id, nodeShareRows);
    const spaceShares = await hydrateShareViews(c, ctx.principal.workspace_id, spaceShareRows);

    return {
      nodeId: input.nodeId ?? null,
      nodeTitle,
      spaceId: spaceRow.id,
      spaceName: spaceRow.name,
      viewerCanPublishNode,
      viewerCanPublishSpace,
      nodeShares,
      spaceShares,
    };
  },
});

async function lockShareTarget(c: PoolClient, workspaceId: string, targetType: ShareLinkRow["target_type"], targetId: string) {
  if (targetType === "node") {
    const { rows: [node] } = await c.query<{ id: string; title: string; space_id: string }>(
      "select id, title, space_id from nodes where id = $1 and workspace_id = $2 and deleted_at is null for update",
      [targetId, workspaceId],
    );
    if (!node) throw new AppError("not_found", "要分享的节点不存在");
    return { spaceId: node.space_id, nodeId: node.id, defaultTitle: node.title || "无标题" };
  }
  const { rows: [space] } = await c.query<{ id: string; name: string }>(
    "select id, name from spaces where id = $1 and workspace_id = $2 for update", [targetId, workspaceId],
  );
  if (!space) throw new AppError("not_found", "要分享的空间不存在");
  return { spaceId: space.id, nodeId: null, defaultTitle: space.name };
}

export const shareCreate = defineOp({
  name: "share.create",
  title: "创建公开分享链接",
  description:
    "为页面（含可选子页面）或整个空间创建只读公开分享链接，支持访问密码保护、有效期、搜索引擎收录控制与访客评论开关。需 publisher/owner 权限，仅限人类操作。",
  input: z.object({
    targetType: z.enum(["node", "space"]),
    targetId: z.string().min(1),
    title: z.string().max(120).optional(),
    includeChildren: z.boolean().optional(),
    allowComments: z.boolean().optional(),
    allowIndexing: z.boolean().optional(),
    password: z.string().max(128).nullable().optional(),
    expiresAt: z.string().nullable().optional(),
  }),
  output: z.object({ share: z.custom<ShareLinkView>() }),
  relation: "publisher",
  target: (input) => ({ type: input.targetType, id: input.targetId }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const { spaceId, nodeId, defaultTitle } = await lockShareTarget(c, ctx.principal.workspace_id, input.targetType, input.targetId);

    const rawPassword = input.password?.trim() ?? "";
    if (rawPassword.length > 0 && rawPassword.length < 4) {
      throw new AppError("bad_request", "访问密码至少需要 4 个字符");
    }
    const passwordHash = rawPassword.length > 0 ? await hashSharePassword(rawPassword) : null;
    const expiresAt = parseOptionalExpiresAt(input.expiresAt);
    const includeChildren = input.targetType === "space" ? true : (input.includeChildren ?? true);
    const allowComments = input.allowComments ?? false;
    const allowIndexing = input.allowIndexing ?? true;
    const cleanTitle = input.title?.trim() ?? "";

    const shareId = ulid();
    let token = mintShareToken();
    for (let attempt = 0; attempt < 4; attempt++) {
      const exists = await c.query<{ id: string }>("select id from share_links where token = $1", [token]);
      if (!exists.rows[0]) break;
      token = mintShareToken();
    }

    const inserted = await c.query<ShareLinkRow>(
      `insert into share_links (
         id, workspace_id, token, target_type, target_id, space_id, node_id,
         title, include_children, allow_comments, allow_indexing,
         password_hash, password_version, expires_at, created_by
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14)
       returning *`,
      [
        shareId,
        ctx.principal.workspace_id,
        token,
        input.targetType,
        input.targetId,
        spaceId,
        nodeId,
        cleanTitle,
        includeChildren,
        allowComments,
        allowIndexing,
        passwordHash,
        expiresAt,
        ctx.principal.id,
      ],
    );

    await recordChange(c, ctx, {
      op: "share.create",
      riskClass: 2,
      nodeId,
      payload: {
        shareId,
        token,
        targetType: input.targetType,
        targetId: input.targetId,
        targetTitle: defaultTitle,
        includeChildren,
        allowComments,
        allowIndexing,
        hasPassword: Boolean(passwordHash),
        expiresAt: expiresAt?.toISOString() ?? null,
      },
      inverse: { kind: "share.revoke", shareId },
    });

    const [view] = await hydrateShareViews(c, ctx.principal.workspace_id, inserted.rows);
    return { share: view! };
  },
});

export const shareUpdate = defineOp({
  name: "share.update",
  title: "更新公开分享设置",
  description:
    "修改已创建的公开分享链接配置（密码、有效期、是否包含子页面、访客评论开关、搜索引擎收录开关）。修改或清除密码会使旧的访客解锁凭证立即失效。",
  input: z.object({
    shareId: z.string().min(1),
    title: z.string().max(120).optional(),
    includeChildren: z.boolean().optional(),
    allowComments: z.boolean().optional(),
    allowIndexing: z.boolean().optional(),
    password: z.string().max(128).nullable().optional(),
    expiresAt: z.string().nullable().optional(),
  }),
  output: z.object({ share: z.custom<ShareLinkView>() }),
  relation: "publisher",
  target: (_input, ctx) => ({
    type: "workspace",
    id: ctx.principal.workspace_id,
    anyScope: true,
  }),
  baseRisk: 2,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const workspaceId = ctx.principal.workspace_id;
    const { rows: [target] } = await c.query<Pick<ShareLinkRow, "target_type" | "target_id">>(
      "select target_type, target_id from share_links where id = $1 and workspace_id = $2", [input.shareId, workspaceId],
    );
    if (!target) throw new AppError("not_found", "分享链接不存在");
    await assertAccess(c, ctx.principal, "publisher", { type: target.target_type, id: target.target_id });
    await lockShareTarget(c, workspaceId, target.target_type, target.target_id);
    const { rows: [row] } = await c.query<ShareLinkRow>(
      "select * from share_links where id = $1 and workspace_id = $2 for update", [input.shareId, workspaceId],
    );
    if (!row) throw new AppError("not_found", "分享链接不存在");
    if (row.revoked_at) throw new AppError("bad_request", "已撤销的分享链接不可修改");

    const nextTitle = input.title !== undefined ? input.title.trim() : row.title;
    const nextIncludeChildren =
      row.target_type === "space"
        ? true
        : input.includeChildren !== undefined
          ? input.includeChildren
          : row.include_children;
    const nextAllowComments =
      input.allowComments !== undefined ? input.allowComments : row.allow_comments;
    const nextAllowIndexing =
      input.allowIndexing !== undefined ? input.allowIndexing : row.allow_indexing;

    let nextPasswordHash = row.password_hash;
    let nextPasswordVersion = row.password_version;
    if (input.password !== undefined) {
      const trimmed = input.password?.trim() ?? "";
      if (trimmed === "") {
        nextPasswordHash = null;
        nextPasswordVersion = row.password_version + 1;
      } else {
        if (trimmed.length < 4) {
          throw new AppError("bad_request", "访问密码至少需要 4 个字符");
        }
        nextPasswordHash = await hashSharePassword(trimmed);
        nextPasswordVersion = row.password_version + 1;
      }
    }

    const nextExpiresAt =
      input.expiresAt !== undefined ? parseOptionalExpiresAt(input.expiresAt) : row.expires_at;

    const updatedRes = await c.query<ShareLinkRow>(
      `update share_links
          set title = $1,
              include_children = $2,
              allow_comments = $3,
              allow_indexing = $4,
              password_hash = $5,
              password_version = $6,
              expires_at = $7,
              updated_at = now()
        where id = $8 and workspace_id = $9
        returning *`,
      [
        nextTitle,
        nextIncludeChildren,
        nextAllowComments,
        nextAllowIndexing,
        nextPasswordHash,
        nextPasswordVersion,
        nextExpiresAt,
        row.id,
        ctx.principal.workspace_id,
      ],
    );

    await recordChange(c, ctx, {
      op: "share.update",
      riskClass: 2,
      nodeId: row.node_id,
      payload: {
        shareId: row.id,
        token: row.token,
        includeChildren: nextIncludeChildren,
        allowComments: nextAllowComments,
        allowIndexing: nextAllowIndexing,
        hasPassword: Boolean(nextPasswordHash),
        passwordChanged: nextPasswordVersion !== row.password_version,
        expiresAt: nextExpiresAt?.toISOString() ?? null,
      },
      inverse: {
        kind: "share.update",
        shareId: row.id,
        includeChildren: row.include_children,
        allowComments: row.allow_comments,
        allowIndexing: row.allow_indexing,
        expiresAt: row.expires_at?.toISOString() ?? null,
      },
    });

    const [view] = await hydrateShareViews(c, ctx.principal.workspace_id, updatedRes.rows);
    return { share: view! };
  },
});

export const shareRevoke = defineOp({
  name: "share.revoke",
  title: "撤销公开分享链接",
  description: "立即吊销指定的公开分享链接，外部访客将无法继续访问。",
  input: z.object({
    shareId: z.string().min(1),
  }),
  output: z.object({ ok: z.literal(true), shareId: z.string() }),
  relation: "publisher",
  target: (_input, ctx) => ({
    type: "workspace",
    id: ctx.principal.workspace_id,
    anyScope: true,
  }),
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const existingRes = await c.query<ShareLinkRow>(
      "select * from share_links where id = $1 and workspace_id = $2",
      [input.shareId, ctx.principal.workspace_id],
    );
    const row = existingRes.rows[0];
    if (!row) throw new AppError("not_found", "分享链接不存在");

    await assertAccess(c, ctx.principal, "publisher", {
      type: row.target_type,
      id: row.target_id,
    });

    if (!row.revoked_at) {
      await c.query(
        "update share_links set revoked_at = now(), updated_at = now() where id = $1 and workspace_id = $2",
        [row.id, ctx.principal.workspace_id],
      );
    }

    await recordChange(c, ctx, {
      op: "share.revoke",
      riskClass: 2,
      nodeId: row.node_id,
      payload: {
        shareId: row.id,
        token: row.token,
        targetType: row.target_type,
        targetId: row.target_id,
      },
      inverse: null,
    });

    return { ok: true as const, shareId: row.id };
  },
});

export const shareCommentsList = defineOp({
  name: "share.comments.list",
  title: "查询分享页访客评论",
  description: "查询当前页面或空间分享收到的外部访客评论列表（治理者可查看隐藏评论与访客联系方式）。",
  input: z.object({
    nodeId: z.string().optional(),
    spaceId: z.string().optional(),
    shareId: z.string().optional(),
  }),
  output: z.object({
    canModerate: z.boolean(),
    comments: z.array(z.custom<ShareCommentView>()),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({
    type: "workspace",
    id: ctx.principal.workspace_id,
    anyScope: true,
  }),
  baseRisk: 0,
  reversible: false,
  mcp: false,
  async execute(input, ctx, c) {
    let targetForAccess: { type: "node" | "space"; id: string };
    let filterSql = "";
    const params: unknown[] = [ctx.principal.workspace_id];

    if (input.shareId) {
      const sRes = await c.query<ShareLinkRow>(
        "select * from share_links where id = $1 and workspace_id = $2",
        [input.shareId, ctx.principal.workspace_id],
      );
      const sRow = sRes.rows[0];
      if (!sRow) throw new AppError("not_found", "分享链接不存在");
      targetForAccess = { type: sRow.target_type, id: sRow.target_id };
      params.push(sRow.id);
      filterSql = `and sc.share_id = $${params.length}`;
    } else if (input.nodeId) {
      targetForAccess = { type: "node", id: input.nodeId };
      params.push(input.nodeId);
      filterSql = `and sc.node_id = $${params.length}`;
    } else if (input.spaceId) {
      targetForAccess = { type: "space", id: input.spaceId };
      params.push(input.spaceId);
      filterSql = `and sl.space_id = $${params.length}`;
    } else {
      throw new AppError("bad_request", "nodeId、spaceId 或 shareId 至少提供一项");
    }

    await assertAccess(c, ctx.principal, "viewer", targetForAccess);
    const canModerate = await hasRelationOnTarget(
      c,
      ctx.principal.workspace_id,
      ctx.principal.id,
      ctx.principal.kind,
      ctx.principal.status,
      "publisher",
      targetForAccess,
      true,
    );

    const visibilityClause = canModerate ? "" : "and sc.status = 'visible'";
    const rows = await c.query<{
      id: string;
      share_id: string;
      share_token: string;
      node_id: string;
      node_title: string | null;
      block_id: string | null;
      author_name: string;
      author_contact: string | null;
      body: string;
      status: "visible" | "hidden";
      created_at: Date;
    }>(
      `select sc.id, sc.share_id, sl.token as share_token, sc.node_id,
              n.title as node_title, sc.block_id, sc.author_name,
              sc.author_contact, sc.body, sc.status, sc.created_at
         from share_comments sc
         join share_links sl on sl.id = sc.share_id
         left join nodes n on n.id = sc.node_id
        where sc.workspace_id = $1 ${filterSql} ${visibilityClause}
        order by sc.created_at desc
        limit 200`,
      params,
    );

    return {
      canModerate,
      comments: rows.rows.map((r) => ({
        id: r.id,
        shareId: r.share_id,
        shareToken: r.share_token,
        nodeId: r.node_id,
        nodeTitle: r.node_title || "无标题",
        blockId: r.block_id,
        authorName: r.author_name,
        authorContact: canModerate ? r.author_contact : null,
        body: r.body,
        status: r.status,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const shareCommentModerate = defineOp({
  name: "share.comment.moderate",
  title: "治理分享页访客评论",
  description: "隐藏、恢复显示或永久删除公开分享页上的外部访客评论。需目标资源的 publisher/owner 权限。",
  input: z.object({
    commentId: z.string().min(1),
    action: z.enum(["hide", "show", "delete"]),
  }),
  output: z.object({
    ok: z.literal(true),
    commentId: z.string(),
    action: z.enum(["hide", "show", "delete"]),
  }),
  relation: "publisher",
  target: (_input, ctx) => ({
    type: "workspace",
    id: ctx.principal.workspace_id,
    anyScope: true,
  }),
  baseRisk: 1,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    const res = await c.query<{
      id: string;
      share_id: string;
      node_id: string;
      author_name: string;
      body: string;
      status: "visible" | "hidden";
      target_type: "node" | "space";
      target_id: string;
    }>(
      `select sc.id, sc.share_id, sc.node_id, sc.author_name, sc.body, sc.status,
              sl.target_type, sl.target_id
         from share_comments sc
         join share_links sl on sl.id = sc.share_id
        where sc.id = $1 and sc.workspace_id = $2`,
      [input.commentId, ctx.principal.workspace_id],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "评论不存在");

    await assertAccess(c, ctx.principal, "publisher", {
      type: row.target_type,
      id: row.target_id,
    });

    if (input.action === "delete") {
      await c.query("delete from share_comments where id = $1 and workspace_id = $2", [
        row.id,
        ctx.principal.workspace_id,
      ]);
    } else {
      const nextStatus = input.action === "hide" ? "hidden" : "visible";
      await c.query(
        "update share_comments set status = $1 where id = $2 and workspace_id = $3",
        [nextStatus, row.id, ctx.principal.workspace_id],
      );
    }

    await recordChange(c, ctx, {
      op: "share.comment.moderate",
      riskClass: 1,
      nodeId: row.node_id,
      payload: {
        commentId: row.id,
        shareId: row.share_id,
        action: input.action,
        authorName: row.author_name,
        excerpt: row.body.slice(0, 80),
      },
      inverse:
        input.action === "delete"
          ? null
          : {
              kind: "share.comment.moderate",
              commentId: row.id,
              action: row.status === "visible" ? "show" : "hide",
            },
    });

    return { ok: true as const, commentId: row.id, action: input.action };
  },
});
