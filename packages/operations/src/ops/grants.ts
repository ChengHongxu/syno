import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import type { PoolClient } from "pg";
import { defineOp, type Relation, type Target, type TargetType } from "../types.js";
import { recordChange } from "../audit.js";
import {
  ALL_RELATIONS,
  expandSatisfiedRelations,
  nodeViewerAclExistsSql,
  relationImplies,
  resolveTargetChain,
  subjectOf,
  syncEffectiveAccessForPrincipal,
  type ChainNodeMeta,
} from "../policy.js";
import {
  computeInheritanceAccess,
  computeManageableRelations,
  evaluateActionMatrix,
  type ActionCapability,
  type GrantTuple,
  type InheritanceStep,
  type MatrixCellSummary,
  type MatrixPrincipal,
  type MatrixResource,
} from "../access-matrix.js";

const RelationSchema = z.enum(["viewer", "commenter", "editor", "publisher", "owner", "approver"]);
const SubjectRefSchema = z.string().regex(/^principal:[A-Z0-9]{26}$/);
const ObjectRefSchema = z.string().regex(/^(workspace|space|node):[A-Z0-9]{26}$/);

export interface GrantView {
  id: string;
  subject: string;
  relation: Relation;
  object: string;
  objectType: TargetType;
  objectTitle: string;
  expiresAt: string | null;
  grantedBy: string;
  grantedByName: string;
}

function parseObjectTarget(objectRef: string): Target {
  const idx = objectRef.indexOf(":");
  const type = objectRef.slice(0, idx) as TargetType;
  const id = objectRef.slice(idx + 1);
  if ((type !== "workspace" && type !== "space" && type !== "node") || !id) {
    throw new AppError("bad_request", `非法授权目标：${objectRef}`);
  }
  return { type, id };
}

const RAW_PRINCIPAL_ID_RE = /^(principal:)?[0-9A-HJKMNP-TV-Z]{26}$/i;

function formatGranterName(displayName: string | null, grantedBy: string): string {
  const cleanName = displayName?.trim();
  if (cleanName) return cleanName;
  const raw = grantedBy.trim();
  if (!raw || raw === "system" || raw === "bootstrap") {
    return "系统初始化";
  }
  if (raw.startsWith("principal:") || RAW_PRINCIPAL_ID_RE.test(raw)) {
    return "已移除成员";
  }
  return raw;
}

/**
 * 授权是治理的核心动作。硬规则写在这里，不在 UI 层：
 * 1. 主体只能把自己在目标对象上有效持有的权限（或其子集）授予他人，不能提权。
 * 2. Agent 不能修改授权，也不能被授予 owner / approver 治理角色。
 * 3. 不能修改或撤销自己的授权，且工作空间必须至少保留一名活跃人类 owner，防止锁死。
 */
export const grantCreate = defineOp({
  name: "grant.create",
  title: "授予权限",
  description:
    "把某个对象上的权限授予一个主体。subject 形如 principal:<id>；object 形如 workspace:<id>、space:<id> 或 node:<id>；" +
    "relation 为 viewer/commenter/approver/editor/publisher/owner。" +
    "只能授予自己已拥有的同级或更低权限；Agent 不能调用此工具，也不可被授予 owner/approver。高风险操作，需人工执行。",
  input: z.object({
    subject: SubjectRefSchema,
    relation: RelationSchema,
    object: ObjectRefSchema,
    expiresInHours: z.number().int().min(1).max(8760).optional(),
    replaceExisting: z
      .boolean()
      .optional()
      .describe("若为 true，原子替换该主体在同一对象上的既有直接授权（用于矩阵内直接切换角色等级）"),
  }),
  output: z.object({ grant: z.custom<GrantView>() }),
  relation: "owner",
  target: (input) => parseObjectTarget(input.object),
  baseRisk: 3,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "human") {
      throw new AppError("forbidden", "只有人类可以修改授权");
    }
    if (input.subject === subjectOf(ctx.principal.id)) {
      throw new AppError("bad_request", "不能给自己授权或修改自身权限");
    }

    const parsedTarget = parseObjectTarget(input.object);
    const chainMeta = await resolveTargetChain(c, ctx.principal.workspace_id, parsedTarget);
    const chainObjects = chainMeta.map((m) => m.object);

    // 防提权：沿完整继承链计算授予者在该对象上的有效关系集合
    const mine = await c.query<{ relation: Relation }>(
      `select relation from grants
        where workspace_id = $1 and subject = $2 and object = any($3::text[])
          and (expires_at is null or expires_at > now())`,
      [ctx.principal.workspace_id, subjectOf(ctx.principal.id), chainObjects],
    );
    const mySatisfied = expandSatisfiedRelations(mine.rows.map((r) => r.relation));
    if (!mySatisfied.includes(input.relation)) {
      throw new AppError("forbidden", "不能授予超出自己权限范围的角色");
    }

    const targetPrincipalId = input.subject.slice("principal:".length);
    const targetRes = await c.query<{ id: string; kind: "human" | "agent" | "service" }>(
      "select id, kind from principals where id = $1 and workspace_id = $2",
      [targetPrincipalId, ctx.principal.workspace_id],
    );
    const targetPrincipal = targetRes.rows[0];
    if (!targetPrincipal) throw new AppError("not_found", "被授权主体不存在");

    if (
      targetPrincipal.kind !== "human" &&
      (input.relation === "owner" || input.relation === "approver")
    ) {
      throw new AppError(
        "bad_request",
        "Agent 不能被授予所有者或审批者角色；审批与权限治理权仅归人类成员所有",
      );
    }

    let replacedRelations: Relation[] = [];
    if (input.replaceExisting) {
      // 若把工作空间上一名人类 owner 降级为非 owner，必须确认仍有其他活跃人类 owner
      if (parsedTarget.type === "workspace" && input.relation !== "owner") {
        await assertRemainingWorkspaceHumanOwner(c, ctx.principal.workspace_id, input.subject);
      }
      const deleted = await c.query<{ relation: Relation }>(
        `delete from grants
          where workspace_id = $1 and subject = $2 and object = $3 and relation <> $4
          returning relation`,
        [ctx.principal.workspace_id, input.subject, input.object, input.relation],
      );
      replacedRelations = deleted.rows.map((r) => r.relation);
    }

    const candidateId = ulid();
    const expiresAt = input.expiresInHours
      ? new Date(Date.now() + input.expiresInHours * 3600_000)
      : null;
    const upserted = await c.query<{ id: string }>(
      `insert into grants (id, workspace_id, subject, relation, object, expires_at, granted_by)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (subject, relation, object)
       do update set expires_at = excluded.expires_at, granted_by = excluded.granted_by
       returning id`,
      [
        candidateId,
        ctx.principal.workspace_id,
        input.subject,
        input.relation,
        input.object,
        expiresAt,
        ctx.principal.id,
      ],
    );
    const storedId = upserted.rows[0]!.id;

    await syncEffectiveAccessForPrincipal(c, ctx.principal.workspace_id, targetPrincipalId);

    await recordChange(c, ctx, {
      op: "grant.create",
      riskClass: 3,
      nodeId: parsedTarget.type === "node" ? parsedTarget.id : null,
      payload: {
        subject: input.subject,
        relation: input.relation,
        object: input.object,
        objectTitle: chainMeta[0]?.title ?? input.object,
        expiresAt: expiresAt?.toISOString() ?? null,
        ...(replacedRelations.length > 0 ? { replacedRelations } : {}),
      },
      inverse: {
        kind: "grant.revoke",
        subject: input.subject,
        relation: input.relation,
        object: input.object,
        ...(replacedRelations.length > 0 ? { restoreRelations: replacedRelations } : {}),
      },
    });

    return {
      grant: {
        id: storedId,
        subject: input.subject,
        relation: input.relation,
        object: input.object,
        objectType: parsedTarget.type,
        objectTitle: chainMeta[0]?.title ?? input.object,
        expiresAt: expiresAt?.toISOString() ?? null,
        grantedBy: ctx.principal.id,
        grantedByName: ctx.principal.display_name,
      },
    };
  },
});

export const grantRevoke = defineOp({
  name: "grant.revoke",
  title: "撤销权限",
  description:
    "移除一个主体在某个对象上的直接授权（可指定单条 relation，或省略 relation 一次性清除该对象上的全部直接授权）。" +
    "撤销立即生效。只有 owner 可以撤销；Agent 不能调用此工具。高风险操作，需人工执行。",
  input: z.object({
    subject: SubjectRefSchema,
    relation: RelationSchema.optional(),
    object: ObjectRefSchema,
  }),
  output: z.object({ revoked: z.number(), revokedRelations: z.array(RelationSchema) }),
  relation: "owner",
  target: (input) => parseObjectTarget(input.object),
  baseRisk: 3,
  reversible: true,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    if (ctx.principal.kind !== "human") {
      throw new AppError("forbidden", "只有人类可以修改授权");
    }
    if (input.subject === subjectOf(ctx.principal.id)) {
      throw new AppError("bad_request", "不能撤销自己的权限，避免误操作自锁");
    }

    const parsedTarget = parseObjectTarget(input.object);
    const chainMeta = await resolveTargetChain(c, ctx.principal.workspace_id, parsedTarget);

    if (parsedTarget.type === "workspace" && (!input.relation || input.relation === "owner")) {
      await assertRemainingWorkspaceHumanOwner(c, ctx.principal.workspace_id, input.subject);
    }

    const res = input.relation
      ? await c.query<{ relation: Relation }>(
          `delete from grants
            where workspace_id = $1 and subject = $2 and relation = $3 and object = $4
            returning relation`,
          [ctx.principal.workspace_id, input.subject, input.relation, input.object],
        )
      : await c.query<{ relation: Relation }>(
          `delete from grants
            where workspace_id = $1 and subject = $2 and object = $3
            returning relation`,
          [ctx.principal.workspace_id, input.subject, input.object],
        );

    const revokedRelations = res.rows.map((r) => r.relation);
    const revoked = revokedRelations.length;

    const revokedPrincipalId = input.subject.slice("principal:".length);
    await syncEffectiveAccessForPrincipal(c, ctx.principal.workspace_id, revokedPrincipalId);

    await recordChange(c, ctx, {
      op: "grant.revoke",
      riskClass: 3,
      nodeId: parsedTarget.type === "node" ? parsedTarget.id : null,
      payload: {
        subject: input.subject,
        object: input.object,
        objectTitle: chainMeta[0]?.title ?? input.object,
        relation: input.relation ?? null,
        revoked,
        revokedRelations,
      },
      inverse:
        revoked > 0
          ? {
              kind: "grant.create",
              subject: input.subject,
              relation: revokedRelations[0]!,
              relations: revokedRelations,
              object: input.object,
            }
          : null,
    });
    return { revoked, revokedRelations };
  },
});

async function assertRemainingWorkspaceHumanOwner(
  c: PoolClient,
  workspaceId: string,
  excludingSubject: string,
): Promise<void> {
  const remaining = await c.query<{ cnt: string }>(
    `select count(*)::text as cnt
       from grants g
       join principals p on ('principal:' || p.id) = g.subject
      where g.workspace_id = $1
        and g.object = $2
        and g.relation = 'owner'
        and g.subject <> $3
        and (g.expires_at is null or g.expires_at > now())
        and p.workspace_id = $1
        and p.kind = 'human'
        and p.status = 'active'`,
    [workspaceId, `workspace:${workspaceId}`, excludingSubject],
  );
  if (Number(remaining.rows[0]?.cnt ?? "0") < 1) {
    throw new AppError("bad_request", "工作空间必须至少保留一名活跃的人类所有者");
  }
}

export const grantList = defineOp({
  name: "grant.list",
  title: "查看授权",
  description:
    "列出对象上的有效授权，或某个主体拥有的有效授权（附对象标题与授予人姓名）。用于回答「谁能看到这个空间」「这个 Agent 能动哪些东西」。只读操作。",
  input: z.object({
    object: z.string().optional(),
    subject: z.string().optional(),
  }),
  output: z.object({ grants: z.array(z.custom<GrantView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const viewerSubject = subjectOf(ctx.principal.id);
    const wsCheck = await c.query<{ ok: number }>(
      `select 1 as ok from grants
        where workspace_id = $1 and subject = $2 and object = $3
          and (expires_at is null or expires_at > now())
        limit 1`,
      [ctx.principal.workspace_id, viewerSubject, `workspace:${ctx.principal.workspace_id}`],
    );
    const hasWorkspaceAccess = Boolean(wsCheck.rows[0]);

    const res = await c.query<{
      id: string;
      subject: string;
      relation: Relation;
      object: string;
      expires_at: Date | null;
      granted_by: string;
      granted_by_name: string | null;
      ws_name: string | null;
      space_name: string | null;
      node_title: string | null;
      node_deleted: Date | null;
    }>(
      `select g.id, g.subject, g.relation, g.object, g.expires_at, g.granted_by,
              coalesce(nullif(gp.display_name, ''), gp.handle) as granted_by_name,
              w.name as ws_name,
              s.name as space_name,
              n.title as node_title,
              n.deleted_at as node_deleted
         from grants g
         left join principals gp on gp.id = replace(g.granted_by, 'principal:', '') and gp.workspace_id = g.workspace_id
         left join workspaces w on g.object = ('workspace:' || w.id)
         left join spaces s on g.object = ('space:' || s.id) and s.workspace_id = g.workspace_id
         left join nodes n on g.object = ('node:' || n.id) and n.workspace_id = g.workspace_id
        where g.workspace_id = $1
          and ($2::text is null or g.object = $2)
          and ($3::text is null or g.subject = $3)
          and (g.expires_at is null or g.expires_at > now())
          and (
            $4::boolean = true
            or g.subject = $5
            or (s.id is not null and exists (
              select 1 from grants sg
               where sg.workspace_id = g.workspace_id
                 and sg.subject = $5
                 and sg.object = ('space:' || s.id)
                 and (sg.expires_at is null or sg.expires_at > now())
            ))
            or (n.id is not null and n.deleted_at is null and ${nodeViewerAclExistsSql("$5", "n")})
          )
        order by g.created_at`,
      [
        ctx.principal.workspace_id,
        input.object ?? null,
        input.subject ?? null,
        hasWorkspaceAccess,
        viewerSubject,
      ],
    );

    const grants: GrantView[] = [];
    for (const r of res.rows) {
      if (r.object.startsWith("node:") && r.node_deleted) continue;
      const objectType: TargetType = r.object.startsWith("workspace:")
        ? "workspace"
        : r.object.startsWith("space:")
          ? "space"
          : "node";
      const objectTitle =
        objectType === "workspace"
          ? r.ws_name ?? "工作空间"
          : objectType === "space"
            ? r.space_name ?? "未命名空间"
            : r.node_title || "未命名文档";
      grants.push({
        id: r.id,
        subject: r.subject,
        relation: r.relation,
        object: r.object,
        objectType,
        objectTitle,
        expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
        grantedBy: r.granted_by,
        grantedByName: formatGranterName(r.granted_by_name, r.granted_by),
      });
    }

    return { grants };
  },
});

export interface GrantMatrixOutput {
  workspace: { id: string; name: string; slug: string };
  viewer: { principalId: string; kind: "human" | "agent" | "service" };
  principals: MatrixPrincipal[];
  resources: MatrixResource[];
  cells: Record<string, Record<string, MatrixCellSummary>>;
}

/**
 * 权限矩阵全景快照：单次查询返回可见的「资源层级树 × 主体列表 × 单元格有效权限与继承来源」。
 * 保密空间与无权访问的目录自动在服务端完成 ACL 过滤，零元数据泄露。
 */
export const grantMatrix = defineOp({
  name: "grant.matrix",
  title: "查看权限矩阵",
  description:
    "返回当前可见范围内的「主体 × 资源」权限矩阵快照，区分显式授权与沿工作空间/空间/父目录继承的权限，并标出继承来源。只读操作。",
  input: z.object({
    spaceId: z.string().optional().describe("可选：仅看某个空间下的资源"),
    focusObject: ObjectRefSchema.optional().describe("可选：确保特定目标节点及其祖先链包含在矩阵树中"),
    onlyExplicitNodes: z.boolean().optional().describe("若为 true，文档节点仅返回含显式授权或聚焦路径上的节点"),
  }),
  output: z.custom<GrantMatrixOutput>(),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const viewerSubject = subjectOf(ctx.principal.id);

    const wsRes = await c.query<{ id: string; name: string; slug: string }>(
      "select id, name, slug from workspaces where id = $1",
      [wsId],
    );
    const ws = wsRes.rows[0];
    if (!ws) throw new AppError("not_found", "工作空间不存在");

    // 1. 主体目录（含 Agent 的人类负责人姓名）
    const pRes = await c.query<{
      id: string;
      kind: "human" | "agent" | "service";
      handle: string;
      display_name: string;
      owner_id: string | null;
      owner_name: string | null;
      agent_kind: string | null;
      trust_level: number;
      status: string;
    }>(
      `select p.id, p.kind, p.handle, p.display_name, p.owner_id,
              op.display_name as owner_name,
              p.agent_kind, p.trust_level, p.status
         from principals p
         left join principals op on op.id = p.owner_id
        where p.workspace_id = $1
        order by case p.kind when 'human' then 0 when 'agent' then 1 else 2 end, p.created_at`,
      [wsId],
    );
    const principals: MatrixPrincipal[] = pRes.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      handle: r.handle,
      displayName: r.display_name,
      ownerId: r.owner_id,
      ownerName: r.owner_name,
      agentKind: r.agent_kind,
      trustLevel: r.trust_level,
      status: r.status,
    }));

    // 2. 当前调用者可见的空间列表
    const spaceRes = await c.query<{ id: string; name: string; sort_key: string }>(
      `select s.id, s.name, s.sort_key
         from spaces s
        where s.workspace_id = $1
          and ($3::text is null or s.id = $3)
          and (
            exists (
              select 1 from grants g
               where g.workspace_id = s.workspace_id
                 and g.subject = $2
                 and g.object = any(array['workspace:' || s.workspace_id, 'space:' || s.id])
                 and (g.expires_at is null or g.expires_at > now())
            )
            or exists (
              select 1 from nodes n
                join grants g on g.workspace_id = n.workspace_id and g.object = ('node:' || n.id)
               where n.space_id = s.id
                 and n.deleted_at is null
                 and g.subject = $2
                 and (g.expires_at is null or g.expires_at > now())
            )
          )
        order by s.sort_key collate "C"`,
      [wsId, viewerSubject, input.spaceId ?? null],
    );

    // 收集聚焦节点的完整祖先 ID，确保深层节点或集合记录在聚焦时一定入树
    const mustIncludeNodeIds = new Set<string>();
    if (input.focusObject?.startsWith("node:")) {
      const focusNodeId = input.focusObject.slice("node:".length);
      try {
        const focusChain = await resolveTargetChain(c, wsId, { type: "node", id: focusNodeId });
        // 校验调用者对该聚焦节点拥有 viewer 权限，无权时静默忽略以防越权探测
        await assertViewerOnChain(c, wsId, viewerSubject, focusChain);
        for (const item of focusChain) {
          if (item.type === "node") mustIncludeNodeIds.add(item.id);
        }
      } catch {
        // 聚焦节点已删除或无权查看时忽略
      }
    }

    const visibleSpaceIds = spaceRes.rows.map((s) => s.id);
    interface RawMatrixNode {
      id: string;
      space_id: string;
      parent_id: string | null;
      type: string;
      title: string;
      review_state: string;
      sort_key: string;
      has_explicit: boolean;
    }

    let nodeRows: RawMatrixNode[] = [];
    if (visibleSpaceIds.length > 0) {
      if (input.onlyExplicitNodes) {
        // 万级文档可扩展路径：先从 SQL 层直查含显式授权或聚焦路径上的节点，再递归回查其可见祖先以保路径完整
        const seedRes = await c.query<RawMatrixNode>(
          `select n.id, n.space_id, n.parent_id, n.type, n.title, n.review_state, n.sort_key,
                  exists (
                    select 1 from grants eg
                     where eg.workspace_id = n.workspace_id
                       and eg.object = ('node:' || n.id)
                       and (eg.expires_at is null or eg.expires_at > now())
                  ) as has_explicit
             from nodes n
            where n.workspace_id = $1
              and n.deleted_at is null
              and n.space_id = any($2::text[])
              and (
                n.id = any($4::text[])
                or exists (
                  select 1 from grants eg
                   where eg.workspace_id = n.workspace_id
                     and eg.object = ('node:' || n.id)
                     and (eg.expires_at is null or eg.expires_at > now())
                )
              )
              and ${nodeViewerAclExistsSql("$3", "n")}
            order by n.sort_key collate "C", n.id
            limit 500`,
          [wsId, visibleSpaceIds, viewerSubject, Array.from(mustIncludeNodeIds)],
        );
        const mergedById = new Map<string, RawMatrixNode>();
        for (const row of seedRes.rows) {
          mergedById.set(row.id, row);
        }
        const missingParentIds = Array.from(
          new Set(
            seedRes.rows
              .map((r) => r.parent_id)
              .filter((pid): pid is string => Boolean(pid && !mergedById.has(pid))),
          ),
        );
        if (missingParentIds.length > 0) {
          const ancRes = await c.query<RawMatrixNode>(
            `with recursive anc as (
               select p.id, p.workspace_id, p.space_id, p.parent_id, p.type, p.title,
                      p.review_state, p.sort_key, false as has_explicit, 0 as depth, array[p.id] as visited
                 from nodes p
                where p.workspace_id = $1
                  and p.deleted_at is null
                  and p.id = any($2::text[])
               union all
               select gp.id, gp.workspace_id, gp.space_id, gp.parent_id, gp.type, gp.title,
                      gp.review_state, gp.sort_key, false as has_explicit, anc.depth + 1, anc.visited || gp.id
                 from nodes gp
                 join anc on gp.id = anc.parent_id
                where gp.workspace_id = $1
                  and gp.deleted_at is null
                  and anc.depth < 16
                  and not (gp.id = any(anc.visited))
             )
             select a.id, a.space_id, a.parent_id, a.type, a.title, a.review_state, a.sort_key, a.has_explicit
               from (
                 select distinct on (id)
                        id, workspace_id, space_id, parent_id, type, title, review_state, sort_key, has_explicit
                   from anc
                  order by id
               ) a
              where ${nodeViewerAclExistsSql("$3", "a")}`,
            [wsId, missingParentIds, viewerSubject],
          );
          for (const row of ancRes.rows) {
            if (!mergedById.has(row.id)) {
              mergedById.set(row.id, row);
            }
          }
        }
        nodeRows = Array.from(mergedById.values()).sort(
          (a, b) => a.sort_key.localeCompare(b.sort_key, "en") || a.id.localeCompare(b.id, "en"),
        );
      } else {
        const nRes = await c.query<RawMatrixNode>(
          `select n.id, n.space_id, n.parent_id, n.type, n.title, n.review_state, n.sort_key,
                  exists (
                    select 1 from grants eg
                     where eg.workspace_id = n.workspace_id
                       and eg.object = ('node:' || n.id)
                       and (eg.expires_at is null or eg.expires_at > now())
                  ) as has_explicit
             from nodes n
            where n.workspace_id = $1
              and n.deleted_at is null
              and n.space_id = any($2::text[])
              and (
                n.type <> 'record'
                or n.id = any($4::text[])
                or exists (
                  select 1 from grants rg
                   where rg.workspace_id = n.workspace_id
                     and rg.object = ('node:' || n.id)
                     and (rg.expires_at is null or rg.expires_at > now())
                )
              )
              and ${nodeViewerAclExistsSql("$3", "n")}
            order by n.sort_key collate "C", n.id
            limit 400`,
          [wsId, visibleSpaceIds, viewerSubject, Array.from(mustIncludeNodeIds)],
        );
        nodeRows = nRes.rows;
      }
    }

    // 3. 拉取这些可见对象上的全部活跃 grants
    const visibleObjects: string[] = [
      `workspace:${ws.id}`,
      ...spaceRes.rows.map((s) => `space:${s.id}`),
      ...nodeRows.map((n) => `node:${n.id}`),
    ];

    const grantRes = await c.query<{
      id: string;
      subject: string;
      relation: Relation;
      object: string;
      expires_at: Date | null;
      granted_by: string;
      granted_by_name: string | null;
      created_at: Date;
    }>(
      `select g.id, g.subject, g.relation, g.object, g.expires_at, g.granted_by,
              coalesce(nullif(gp.display_name, ''), gp.handle) as granted_by_name, g.created_at
         from grants g
         left join principals gp on gp.id = replace(g.granted_by, 'principal:', '') and gp.workspace_id = g.workspace_id
        where g.workspace_id = $1
          and g.object = any($2::text[])
          and (g.expires_at is null or g.expires_at > now())
        order by g.created_at`,
      [wsId, visibleObjects],
    );

    // 按 subject → object → GrantTuple[] 建索引，并统计每个 object 的显式授权数
    const grantsBySubject = new Map<string, Map<string, GrantTuple[]>>();
    const explicitCountByObject = new Map<string, number>();

    for (const r of grantRes.rows) {
      explicitCountByObject.set(r.object, (explicitCountByObject.get(r.object) ?? 0) + 1);
      let objMap = grantsBySubject.get(r.subject);
      if (!objMap) {
        objMap = new Map();
        grantsBySubject.set(r.subject, objMap);
      }
      const list = objMap.get(r.object) ?? [];
      list.push({
        id: r.id,
        subject: r.subject,
        relation: r.relation,
        object: r.object,
        expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
        grantedBy: r.granted_by,
        grantedByName: formatGranterName(r.granted_by_name, r.granted_by),
        createdAt: r.created_at.toISOString(),
      });
      objMap.set(r.object, list);
    }

    // 4. 组装层级有序的资源列表与每个资源的 nearest-first 继承链
    const wsMeta: ChainNodeMeta = {
      object: `workspace:${ws.id}`,
      type: "workspace",
      id: ws.id,
      nodeType: null,
      title: ws.name,
      reviewState: null,
    };

    const chainByObject = new Map<string, ChainNodeMeta[]>();
    chainByObject.set(wsMeta.object, [wsMeta]);

    const spaceMetaById = new Map<string, ChainNodeMeta>();
    for (const s of spaceRes.rows) {
      const sm: ChainNodeMeta = {
        object: `space:${s.id}`,
        type: "space",
        id: s.id,
        nodeType: null,
        title: s.name,
        reviewState: null,
      };
      spaceMetaById.set(s.id, sm);
      chainByObject.set(sm.object, [sm, wsMeta]);
    }

    const nodeById = new Map(nodeRows.map((n) => [n.id, n]));
    const nodeMetaById = new Map<string, ChainNodeMeta>();
    for (const n of nodeRows) {
      nodeMetaById.set(n.id, {
        object: `node:${n.id}`,
        type: "node",
        id: n.id,
        nodeType: n.type,
        title: n.title || "未命名文档",
        reviewState: n.review_state,
      });
    }

    for (const n of nodeRows) {
      const chain: ChainNodeMeta[] = [];
      let cur: RawMatrixNode | undefined = n;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id) && seen.size < 16) {
        seen.add(cur.id);
        chain.push(nodeMetaById.get(cur.id)!);
        cur = cur.parent_id ? nodeById.get(cur.parent_id) : undefined;
      }
      const sm = spaceMetaById.get(n.space_id);
      if (sm) chain.push(sm);
      chain.push(wsMeta);
      chainByObject.set(`node:${n.id}`, chain);
    }

    // 按空间分组构建文档树深度优先顺序
    const childrenByParent = new Map<string, RawMatrixNode[]>();
    for (const n of nodeRows) {
      const parentKey =
        n.parent_id && nodeById.has(n.parent_id) ? `node:${n.parent_id}` : `space:${n.space_id}`;
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(n);
      childrenByParent.set(parentKey, list);
    }

    const viewerObjMap = grantsBySubject.get(viewerSubject) ?? new Map<string, GrantTuple[]>();
    const buildResourceEntry = (
      meta: ChainNodeMeta,
      parentObject: string | null,
      spaceId: string | null,
      depth: number,
    ): MatrixResource => {
      const chain = chainByObject.get(meta.object) ?? [meta];
      const viewerAccess = computeInheritanceAccess(chain, viewerObjMap, ctx.principal.status);
      const viewerRels = viewerAccess.summary.statusBlocked
        ? []
        : viewerAccess.summary.effectiveRelations;
      const canManage =
        ctx.principal.kind === "human" &&
        ctx.principal.status === "active" &&
        viewerRels.includes("owner");
      const allowedRelations = canManage
        ? ALL_RELATIONS.filter((r) => viewerRels.some((vr) => relationImplies(vr, r)))
        : [];
      return {
        object: meta.object,
        type: meta.type,
        id: meta.id,
        nodeType: meta.nodeType,
        title: meta.title,
        parentObject,
        spaceId,
        depth,
        reviewState: meta.reviewState,
        viewerCanManage: canManage,
        viewerAllowedRelations: allowedRelations,
        explicitGrantCount: explicitCountByObject.get(meta.object) ?? 0,
      };
    };

    const resources: MatrixResource[] = [];
    // 若当前用户持有工作空间级授权或是人类成员，展示工作空间根行以完整呈现继承链起点
    const viewerHasWsGrant = (viewerObjMap.get(wsMeta.object)?.length ?? 0) > 0;
    if (!input.spaceId) {
      resources.push(buildResourceEntry(wsMeta, null, null, 0));
    }

    const appendNodeSubtree = (parentObj: string, spaceId: string, depth: number) => {
      const kids = childrenByParent.get(parentObj) ?? [];
      for (const child of kids) {
        const meta = nodeMetaById.get(child.id)!;
        resources.push(buildResourceEntry(meta, parentObj, spaceId, depth));
        appendNodeSubtree(meta.object, spaceId, depth + 1);
      }
    };

    for (const s of spaceRes.rows) {
      const sm = spaceMetaById.get(s.id)!;
      const spaceDepth = input.spaceId ? 0 : 1;
      resources.push(
        buildResourceEntry(sm, input.spaceId ? null : wsMeta.object, s.id, spaceDepth),
      );
      appendNodeSubtree(sm.object, s.id, spaceDepth + 1);
    }

    // 若受限协作者没有任何工作空间级授权，隐藏不相关主体在 workspace 根行上的私有明细？
    // 注意：工作空间级授权实际覆盖该协作者所在空间，因此在可见空间内属于真实生效的权限来源，应如实展示；
    // 若未展示工作空间行或无工作空间级权限，viewerCanManage 已严格为 false。
    void viewerHasWsGrant;

    // 5. 计算每个 (resource × principal) 单元格的有效权限与继承来源摘要
    const cells: Record<string, Record<string, MatrixCellSummary>> = {};
    for (const resItem of resources) {
      const chain = chainByObject.get(resItem.object) ?? [];
      const rowCells: Record<string, MatrixCellSummary> = {};
      for (const p of principals) {
        const pGrants = grantsBySubject.get(subjectOf(p.id)) ?? new Map<string, GrantTuple[]>();
        const { summary } = computeInheritanceAccess(chain, pGrants, p.status);
        rowCells[p.id] = summary;
      }
      cells[resItem.object] = rowCells;
    }

    return {
      workspace: ws,
      viewer: { principalId: ctx.principal.id, kind: ctx.principal.kind },
      principals,
      resources,
      cells,
    };
  },
});

async function assertViewerOnChain(
  c: PoolClient,
  workspaceId: string,
  viewerSubject: string,
  chain: readonly ChainNodeMeta[],
): Promise<void> {
  const res = await c.query<{ ok: number }>(
    `select 1 as ok from grants
      where workspace_id = $1 and subject = $2 and object = any($3::text[])
        and (expires_at is null or expires_at > now())
      limit 1`,
    [workspaceId, viewerSubject, chain.map((m) => m.object)],
  );
  if (!res.rows[0]) {
    throw new AppError("forbidden", "无权查看该对象");
  }
}

export interface GrantExplainOutput {
  principal: MatrixPrincipal;
  resource: ChainNodeMeta;
  cell: MatrixCellSummary;
  chain: InheritanceStep[];
  actions: ActionCapability[];
  manageability: {
    canManage: boolean;
    allowedRelations: Relation[];
    disabledReason: string | null;
  };
}

/**
 * 检视单个「主体 × 资源」单元格：返回自顶向下的完整继承链溯源、7 项平台动作的三态判定与可管理性信息。
 */
export const grantExplain = defineOp({
  name: "grant.explain",
  title: "解释权限继承链与可执行动作",
  description:
    "针对指定的 (subject, object) 返回完整 Zanzibar 继承链（工作空间 → 空间 → 父目录 → 目标节点）、每级显式授权记录，以及结合 Agent 信任等级与页面审阅状态计算出的 7 类动作能力判定。只读操作。",
  input: z.object({
    subject: SubjectRefSchema,
    object: ObjectRefSchema,
  }),
  output: z.custom<GrantExplainOutput>(),
  relation: "viewer",
  target: (input) => parseObjectTarget(input.object),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const targetPrincipalId = input.subject.slice("principal:".length);

    const pRes = await c.query<{
      id: string;
      kind: "human" | "agent" | "service";
      handle: string;
      display_name: string;
      owner_id: string | null;
      owner_name: string | null;
      agent_kind: string | null;
      trust_level: number;
      status: string;
    }>(
      `select p.id, p.kind, p.handle, p.display_name, p.owner_id,
              op.display_name as owner_name,
              p.agent_kind, p.trust_level, p.status
         from principals p
         left join principals op on op.id = p.owner_id
        where p.id = $1 and p.workspace_id = $2`,
      [targetPrincipalId, wsId],
    );
    const pRow = pRes.rows[0];
    if (!pRow) throw new AppError("not_found", "主体不存在");

    const principal: MatrixPrincipal = {
      id: pRow.id,
      kind: pRow.kind,
      handle: pRow.handle,
      displayName: pRow.display_name,
      ownerId: pRow.owner_id,
      ownerName: pRow.owner_name,
      agentKind: pRow.agent_kind,
      trustLevel: pRow.trust_level,
      status: pRow.status,
    };

    const parsedTarget = parseObjectTarget(input.object);
    const chainNearestFirst = await resolveTargetChain(c, wsId, parsedTarget);
    const chainObjects = chainNearestFirst.map((m) => m.object);
    const viewerSubject = subjectOf(ctx.principal.id);

    const gRes = await c.query<{
      id: string;
      subject: string;
      relation: Relation;
      object: string;
      expires_at: Date | null;
      granted_by: string;
      granted_by_name: string | null;
      created_at: Date;
    }>(
      `select g.id, g.subject, g.relation, g.object, g.expires_at, g.granted_by,
              coalesce(nullif(gp.display_name, ''), gp.handle) as granted_by_name, g.created_at
         from grants g
         left join principals gp on gp.id = replace(g.granted_by, 'principal:', '') and gp.workspace_id = g.workspace_id
        where g.workspace_id = $1
          and g.subject = any($2::text[])
          and g.object = any($3::text[])
          and (g.expires_at is null or g.expires_at > now())
        order by g.created_at`,
      [wsId, [input.subject, viewerSubject], chainObjects],
    );

    const subjectGrants = new Map<string, GrantTuple[]>();
    const viewerGrants = new Map<string, GrantTuple[]>();

    for (const r of gRes.rows) {
      const tuple: GrantTuple = {
        id: r.id,
        subject: r.subject,
        relation: r.relation,
        object: r.object,
        expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
        grantedBy: r.granted_by,
        grantedByName: formatGranterName(r.granted_by_name, r.granted_by),
        createdAt: r.created_at.toISOString(),
      };
      if (r.subject === input.subject) {
        const list = subjectGrants.get(r.object) ?? [];
        list.push(tuple);
        subjectGrants.set(r.object, list);
      }
      if (r.subject === viewerSubject) {
        const list = viewerGrants.get(r.object) ?? [];
        list.push(tuple);
        viewerGrants.set(r.object, list);
      }
    }

    const { summary: cell, stepsRootFirst: chain } = computeInheritanceAccess(
      chainNearestFirst,
      subjectGrants,
      principal.status,
    );
    const viewerEval = computeInheritanceAccess(
      chainNearestFirst,
      viewerGrants,
      ctx.principal.status,
    );
    const viewerEffectiveRels = viewerEval.summary.statusBlocked
      ? []
      : viewerEval.summary.effectiveRelations;

    const resource = chainNearestFirst[0]!;
    const actions = evaluateActionMatrix({
      principal,
      resource,
      cell,
    });
    const manageability = computeManageableRelations(
      ctx.principal.kind,
      ctx.principal.status,
      viewerEffectiveRels,
      ctx.principal.id,
      principal,
    );

    return {
      principal,
      resource,
      cell,
      chain,
      actions,
      manageability,
    };
  },
});
