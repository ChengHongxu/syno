import { keyBetween, ulid } from "@syno/shared";
import { z } from "zod";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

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
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(_input, ctx, c) {
    // target 用真实工作空间；权限由 assertAccess 在该对象上判定
    const res = await c.query<{ id: string; name: string; sort_key: string; created_at: Date }>(
      "select id, name, sort_key, created_at from spaces where workspace_id = $1 order by sort_key collate \"C\"",
      [ctx.principal.workspace_id],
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
  description: "创建一个新空间（例如项目、领域、归档），创建者自动成为 owner。中风险操作。",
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
    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, granted_by)
       values ($1,$2,$3,'owner',$4,$5)`,
      [ulid(), ctx.principal.workspace_id, `principal:${ctx.principal.id}`, `space:${id}`, ctx.principal.id],
    );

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
