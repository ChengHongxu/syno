import { keyBetween, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";
import { subjectOf } from "../policy.js";

export interface SpaceView {
  id: string;
  name: string;
  sortKey: string;
  createdAt: string;
}

export const spaceList = defineOp({
  name: "space.list",
  title: "列出空间",
  description:
    "列出当前身份可访问的空间。空间是组织结构的最小单位，文档与集合都建在空间里。" +
    "不确定内容该放哪里时，先调这个。只读操作。",
  input: z.object({}),
  output: z.object({ spaces: z.array(z.custom<SpaceView>()) }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    const res = await c.query<{ id: string; name: string; sort_key: string; created_at: Date }>(
      `select s.id, s.name, s.sort_key, s.created_at
         from spaces s
        where s.workspace_id = $1
          and (
            exists (
              select 1 from grants g
               where g.workspace_id = s.workspace_id
                 and g.subject = $2
                 and g.object = any(array['workspace:' || s.workspace_id, 'space:' || s.id])
                 and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                 and (g.expires_at is null or g.expires_at > now())
            )
            or exists (
              select 1 from nodes n
                join grants g on g.workspace_id = n.workspace_id and g.object = 'node:' || n.id
               where n.space_id = s.id
                 and n.deleted_at is null
                 and g.subject = $2
                 and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                 and (g.expires_at is null or g.expires_at > now())
            )
          )
        order by s.sort_key collate "C"`,
      [ctx.principal.workspace_id, subjectOf(ctx.principal.id)],
    );
    return {
      spaces: res.rows.map((r) => ({
        id: r.id,
        name: r.name,
        sortKey: r.sort_key,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const spaceCreate = defineOp({
  name: "space.create",
  title: "创建空间",
  description:
    "创建一个新空间（例如项目、领域、归档）。人类创建者自动成为 owner；" +
    "Agent 创建时仅获得 editor 权限，其人类责任人（owner）自动成为该空间 owner。中风险操作。",
  input: z.object({ name: z.string().min(1).max(200) }),
  output: z.object({ space: z.custom<SpaceView>() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 2,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const id = ulid();
    const last = await c.query<{ sort_key: string }>(
      "select sort_key from spaces where workspace_id = $1 order by sort_key collate \"C\" desc limit 1",
      [ctx.principal.workspace_id],
    );
    const sortKey = keyBetween(last.rows[0]?.sort_key ?? null, null);

    await c.query(
      `insert into spaces (id, workspace_id, name, sort_key, created_by)
       values ($1,$2,$3,$4,$5)`,
      [id, ctx.principal.workspace_id, input.name, sortKey, ctx.principal.id],
    );
    if (ctx.principal.kind === "agent") {
      // 红线约束：Agent 绝不可获得 owner 权限；仅授予 editor，并由其人类 owner 接管空间 owner
      await c.query(
        `insert into grants (id, workspace_id, subject, relation, object, granted_by)
         values ($1,$2,$3,'editor',$4,$5)
         on conflict (subject, relation, object) do nothing`,
        [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.id}`, `space:${id}`, ctx.principal.id],
      );
      if (ctx.principal.owner_id) {
        await c.query(
          `insert into grants (id, workspace_id, subject, relation, object, granted_by)
           values ($1,$2,$3,'owner',$4,$5)
           on conflict (subject, relation, object) do nothing`,
          [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.owner_id}`, `space:${id}`, ctx.principal.id],
        );
      }
    } else {
      await c.query(
        `insert into grants (id, workspace_id, subject, relation, object, granted_by)
         values ($1,$2,$3,'owner',$4,$5)
         on conflict (subject, relation, object) do nothing`,
        [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.id}`, `space:${id}`, ctx.principal.id],
      );
    }

    const change = await recordChange(c, ctx, {
      op: "space.create",
      riskClass: 2,
      nodeId: null,
      payload: { spaceId: id, name: input.name },
      inverse: { kind: "space.remove", spaceId: id },
    });

    return {
      space: { id, name: input.name, sortKey, createdAt: change.created_at.toISOString() },
    };
  },
});
