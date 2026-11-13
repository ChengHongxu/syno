import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { RELATION_RANK, type Relation } from "../types.js";

export interface GrantView {
  id: string;
  subject: string;
  relation: Relation;
  object: string;
  expiresAt: string | null;
  grantedBy: string;
}

/**
 * 授权是治理的核心动作。两条硬规则写在这里，不在 UI 层：
 * 1. 主体只能把自己的权限（或其子集）授予他人，不能提权。
 * 2. Agent 不能修改授权——这是「人类治理」的硬约束。
 */
export const grantCreate = defineOp({
  name: "grant.create",
  title: "授予权限",
  description:
    "把某个对象上的权限授予一个主体。subject 形如 principal:<id>；object 形如 space:<id> 或 node:<id>；" +
    "relation 为 viewer/commenter/editor/publisher/owner/approver。" +
    "只能授予自己已拥有的同级或更低权限；Agent 不能调用此工具。高风险操作，需人工执行。",
  input: z.object({
    subject: z.string().regex(/^principal:[A-Z0-9]{26}$/),
    relation: z.enum(["viewer", "commenter", "editor", "publisher", "owner", "approver"]),
    object: z.string().regex(/^(space|node|workspace):([A-Z0-9]{26})?$/),
    expiresInHours: z.number().int().min(1).max(8760).optional(),
  }),
  output: z.object({ grant: z.custom<GrantView>() }),
  relation: "owner",
  target: (input) => {
    const [type, id] = input.object.split(":");
    if (type === "workspace") {
      throw new AppError("bad_request", "工作空间级授权请走管理入口");
    }
    return { type: type as "space" | "node", id: id! };
  },
  baseRisk: 3,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    if (ctx.principal.kind === "agent") {
      throw new AppError("forbidden", "Agent 不能修改授权");
    }
    if (input.subject === `principal:${ctx.principal.id}`) {
      throw new AppError("bad_request", "不能给自己授权");
    }

    // 防提权：授予者在该对象上的关系必须 >= 被授予的关系
    const [objType, objId] = input.object.split(":");
    const chain =
      objType === "node"
        ? [`node:${objId}`]
        : objType === "space"
          ? [`space:${objId}`]
          : [];
    if (chain.length > 0) {
      const mine = await c.query<{ relation: Relation }>(
        `select relation from grants
          where workspace_id = $1 and subject = $2 and object = any($3::text[])
            and (expires_at is null or expires_at > now())`,
        [ctx.principal.workspace_id, `principal:${ctx.principal.id}`, chain],
      );
      const best = Math.max(0, ...mine.rows.map((r) => RELATION_RANK[r.relation]));
      if (best < RELATION_RANK[input.relation]) {
        throw new AppError("forbidden", "不能授予超出自己权限范围的角色");
      }
    }

    const target = await c.query<{ id: string }>(
      "select p.id from principals p where p.id = $1 and p.workspace_id = $2",
      [input.subject.replace("principal:", ""), ctx.principal.workspace_id],
    );
    if (!target.rows[0]) throw new AppError("not_found", "被授权主体不存在");

    const id = ulid();
    const expiresAt = input.expiresInHours
      ? new Date(Date.now() + input.expiresInHours * 3600_000)
      : null;
    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, expires_at, granted_by)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (subject, relation, object)
       do update set expires_at = excluded.expires_at, granted_by = excluded.granted_by`,
      [id, ctx.principal.workspace_id, input.subject, input.relation, input.object, expiresAt, ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "grant.create",
      riskClass: 3,
      nodeId: null,
      payload: {
        subject: input.subject,
        relation: input.relation,
        object: input.object,
        expiresAt: expiresAt?.toISOString() ?? null,
      },
      inverse: { kind: "grant.revoke", subject: input.subject, relation: input.relation, object: input.object },
    });

    return {
      grant: {
        id,
        subject: input.subject,
        relation: input.relation,
        object: input.object,
        expiresAt: expiresAt?.toISOString() ?? null,
        grantedBy: ctx.principal.id,
      },
    };
  },
});

export const grantRevoke = defineOp({
  name: "grant.revoke",
  title: "撤销权限",
  description:
    "移除一个主体在某个对象上的某条授权。撤销立即生效（下一次请求就会被拒绝）。" +
    "只有 owner 可以撤销；Agent 不能调用此工具。高风险操作，需人工执行。",
  input: z.object({
    subject: z.string().regex(/^principal:[A-Z0-9]{26}$/),
    relation: z.enum(["viewer", "commenter", "editor", "publisher", "owner", "approver"]),
    object: z.string().regex(/^(space|node):[A-Z0-9]{26}$/),
  }),
  output: z.object({ revoked: z.number() }),
  relation: "owner",
  target: (input) => {
    const [type, id] = input.object.split(":");
    return { type: type as "space" | "node", id: id! };
  },
  baseRisk: 3,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    if (ctx.principal.kind === "agent") {
      throw new AppError("forbidden", "Agent 不能修改授权");
    }
    const res = await c.query(
      `delete from grants
        where workspace_id = $1 and subject = $2 and relation = $3 and object = $4`,
      [ctx.principal.workspace_id, input.subject, input.relation, input.object],
    );
    const revoked = res.rowCount ?? 0;
    await recordChange(c, ctx, {
      op: "grant.revoke",
      riskClass: 3,
      nodeId: null,
      payload: { ...input, revoked },
      inverse:
        revoked > 0
          ? { kind: "grant.create", subject: input.subject, relation: input.relation, object: input.object }
          : null,
    });
    return { revoked };
  },
});

export const grantList = defineOp({
  name: "grant.list",
  title: "查看授权",
  description:
    "列出对象上的授权，或某个主体拥有的授权。用于回答「谁能看到这个空间」「这个 Agent 能动哪些东西」。只读操作。",
  input: z.object({
    object: z.string().optional(),
    subject: z.string().optional(),
  }),
  output: z.object({ grants: z.array(z.custom<GrantView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<{
      id: string;
      subject: string;
      relation: Relation;
      object: string;
      expires_at: Date | null;
      granted_by: string;
    }>(
      `select id, subject, relation, object, expires_at, granted_by
         from grants
        where workspace_id = $1
          and ($2::text is null or object = $2)
          and ($3::text is null or subject = $3)
        order by created_at`,
      [ctx.principal.workspace_id, input.object ?? null, input.subject ?? null],
    );
    return {
      grants: res.rows.map((r) => ({
        id: r.id,
        subject: r.subject,
        relation: r.relation,
        object: r.object,
        expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
        grantedBy: r.granted_by,
      })),
    };
  },
});
