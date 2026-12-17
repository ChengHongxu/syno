import type { PoolClient } from "pg";
import { AppError } from "@syno/shared";
import { z } from "zod";
import { recordChange } from "../audit.js";
import { projectDocumentUpdates } from "../domain-events.js";
import {
  accessSubjects, assertDelegatedAccess, assertNodeTags, assertTags, allSubjectsEditNodeSql, allSubjectsViewNodeSql, effectiveNodeTagsSql, normalizeTags,
  resolveScopedViewerSubjects, spaceAclExistsSql, subjectParams, syncTagProps,
} from "../policy.js";
import { buildNodePlainText } from "../plain-text.js";
import { defineOp, type OpContext } from "../types.js";
import { bindMemoryActor, liveMemorySql, lockMemoryWrites, recordMemoryUpdate, type MemoryRow } from "./memories.js";

const workspaceTarget = (_input: unknown, ctx: OpContext) =>
  ({ type: "workspace" as const, id: ctx.principal.workspace_id, anyScope: true });

export const TAG_COLORS = ["gray", "brown", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "red"] as const;
const tagColorSchema = z.enum(TAG_COLORS);
export type TagColor = z.infer<typeof tagColorSchema>;

const tagListOutput = z.object({
  tags: z.array(z.object({ tag: z.string(), nodeCount: z.number(), memoryCount: z.number(),
    totalCount: z.number(), color: tagColorSchema.nullable() })),
  // Keep all valid tag names, including object keys such as "__proto__".
  colors: z.custom<Record<string, TagColor>>((value) => value !== null && typeof value === "object"
    && !Array.isArray(value) && Object.values(value).every((color) => tagColorSchema.safeParse(color).success)),
});

export const tagList = defineOp({
  name: "tag.list", title: "List tags", description: "Count tags on visible nodes and memories.",
  input: z.object({ query: z.string().max(200).optional(), spaceId: z.string().optional(),
    includeMemories: z.boolean().default(true), limit: z.number().int().min(1).max(200).default(100) }),
  output: tagListOutput,
  relation: "viewer", target: workspaceTarget, baseRisk: 0, readOnly: true, reversible: false, mcp: true,
  async execute(input, ctx, c) {
    const params: unknown[] = [ctx.principal.workspace_id, input.spaceId ?? null,
      input.query?.trim() ?? "", input.limit];
    let memories = "";
    let nodeVisibility: string;
    if (input.includeMemories) {
      params.push(input.includeMemories);
      const actor = bindMemoryActor(ctx, params);
      nodeVisibility = allSubjectsViewNodeSql(actor.subjectSql, "n", "$1");
      memories = `union all
        select tag, false from memories m cross join lateral unnest(m.tags) t(tag)
         where m.workspace_id = $1 and $5::boolean and ($2::text is null or m.space_id = $2)
           and m.status in ('active', 'candidate') and ${liveMemorySql(actor, "m")}`;
    } else {
      const scoped = await resolveScopedViewerSubjects(c, ctx.principal, ctx.actByPrincipal);
      params.push(...scoped);
      nodeVisibility = allSubjectsViewNodeSql(subjectParams(scoped, 5), "n");
    }
    const result = await c.query<z.infer<typeof tagListOutput>>(`
      with occurrences as (
        select tag, true as from_node from nodes n
          cross join lateral unnest(${effectiveNodeTagsSql("n").tags}) t(tag)
         where n.workspace_id = $1 and ($2::text is null or n.space_id = $2)
           and n.deleted_at is null and ${nodeVisibility}
        ${memories}
      ), counts as (
        select tag, count(*) filter (where from_node)::int as "nodeCount",
          count(*) filter (where not from_node)::int as "memoryCount", count(*)::int as "totalCount"
          from occurrences where strpos(lower(tag), lower($3)) > 0 group by tag
          order by "totalCount" desc, tag asc limit $4
      ) select w.tag_colors as colors,
          coalesce((select jsonb_agg(to_jsonb(counts) || jsonb_build_object('color', w.tag_colors ->> tag)
            order by "totalCount" desc, tag asc) from counts), '[]'::jsonb) as tags
        from workspaces w where w.id = $1`, params);
    return result.rows[0] ?? { tags: [], colors: {} };
  },
});

const tagColorInput = z.object({ tag: z.string(), color: tagColorSchema.nullable() });

export const tagSetColor = defineOp({
  name: "tag.setColor", title: "Set tag color", description: "Set or reset a workspace tag color.",
  input: tagColorInput, output: tagColorInput,
  relation: "editor", target: workspaceTarget, baseRisk: 1, humanOnly: true, reversible: false, mcp: false,
  async execute(input, ctx, c) {
    const [tag] = normalizeTags([input.tag]);
    if (!tag) throw new AppError("bad_request", "Specify a non-empty tag");
    const { color } = input;
    await c.query(`update workspaces set tag_colors = case when $3::text is null then tag_colors - $2::text
      else tag_colors || jsonb_build_object($2::text, $3::text) end where id = $1`,
    [ctx.principal.workspace_id, tag, color]);
    const output = { tag, color };
    await recordChange(c, ctx, { op: "tag.setColor", riskClass: 1, nodeId: null, payload: output, inverse: null });
    return output;
  },
});

async function renameTagColor(ctx: OpContext, c: PoolClient, from: string, to: string | null) {
  // A viewer can rename their own memory tags, but changing workspace colors requires edit access.
  try {
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", workspaceTarget(null, ctx));
  } catch (err) {
    if (err instanceof AppError && err.code === "forbidden") return;
    throw err;
  }
  await c.query(`update workspaces set tag_colors = (tag_colors - $2::text) ||
    case when $3::text is null or tag_colors ? $3::text then '{}'::jsonb
      else jsonb_build_object($3::text, tag_colors -> $2::text) end
    where id = $1 and tag_colors ? $2::text`, [ctx.principal.workspace_id, from, to]);
}

export const tagRename = defineOp({
  name: "tag.rename", title: "Rename or remove tag", description: "Change a tag on editable spaces, nodes, and memories.",
  input: z.object({ fromTag: z.string(), toTag: z.string().nullable() }),
  output: z.object({ fromTag: z.string(), toTag: z.string().nullable(),
    updatedSpaces: z.number(), updatedNodes: z.number(), updatedMemories: z.number() }),
  relation: "viewer", target: workspaceTarget, baseRisk: 2, humanOnly: true, reversible: false, mcp: false,
  async execute(input, ctx, c) {
    const [fromTag] = normalizeTags([input.fromTag]);
    const [toTag] = input.toTag === null ? [null] : normalizeTags([input.toTag]);
    if (!fromTag || toTag === undefined) throw new AppError("bad_request", "Specify a non-empty tag");
    const output = { fromTag, toTag, updatedSpaces: 0, updatedNodes: 0, updatedMemories: 0 };
    if (fromTag === toTag) {
      await recordChange(c, ctx, { op: "tag.rename", riskClass: 2, nodeId: null,
        payload: { updatedSpaces: 0, updatedNodes: 0, updatedMemories: 0 }, inverse: null });
      return output;
    }
    const rename = (tags: string[]) => [...new Set(tags.flatMap((tag) => tag === fromTag ? toTag ? [toTag] : [] : [tag]))];
    await lockMemoryWrites(c, ctx);
    const params = [ctx.principal.workspace_id, fromTag, ...accessSubjects(ctx.principal, ctx.actByPrincipal)];
    const subjects = subjectParams(params.slice(2), 3);
    const spaceAcl = subjects.map((subject) => spaceAclExistsSql(subject, "editor", "s.id", "s.workspace_id")).join(" and ");
    const spaces = await c.query<{ id: string; default_tags: string[] }>(`select s.id, s.default_tags from spaces s
      where s.workspace_id = $1 and s.default_tags @> array[$2::text] and (${spaceAcl}) order by s.id for update`, params);
    const nodes = await c.query<{ id: string; tags: string[]; props: Record<string, unknown>; doc: unknown }>(`
      select n.id, n.tags, n.props, n.doc from nodes n where n.workspace_id = $1 and n.tags @> array[$2::text]
        and n.deleted_at is null and (${allSubjectsEditNodeSql(subjects, "n")}) order by n.id for update`, params);
    const memoryParams: unknown[] = [ctx.principal.workspace_id, fromTag];
    const actor = bindMemoryActor(ctx, memoryParams);
    const memories = await c.query<MemoryRow>(`select m.* from memories m where m.workspace_id = $1
      and m.tags @> array[$2::text] and (${liveMemorySql(actor, "m")})
      and (m.producer_principal_id = ${actor.actor} or (m.owner_principal_id = ${actor.actor} and ${actor.actBy}::text is null))
      order by m.id for update`, memoryParams);
    for (const space of spaces.rows) {
      const tags = rename(space.default_tags);
      await assertTags(c, ctx.principal, ctx.actByPrincipal, tags);
      await c.query("update spaces set default_tags = $2 where id = $1", [space.id, tags]);
    }
    for (const node of nodes.rows) {
      const tags = rename(node.tags);
      const props = syncTagProps(node.props, tags);
      await c.query(`update nodes set tags = $2, props = $3::jsonb, plain_text = $4, updated_by = $5, updated_at = now() where id = $1`,
        [node.id, tags, JSON.stringify(props), buildNodePlainText(node.doc, props), ctx.principal.id]);
      (ctx.externalMetaUpdates ??= []).push({ nodeId: node.id, editorId: ctx.principal.id });
    }
    await assertNodeTags(c, ctx, nodes.rows.map((node) => node.id));
    await renameTagColor(ctx, c, fromTag, toTag);
    for (const memory of memories.rows) {
      const tags = rename(memory.tags);
      await assertTags(c, ctx.principal, ctx.actByPrincipal, tags);
      const updated = await c.query<MemoryRow>(`update memories set tags = $2,
        revision = revision + 1, updated_at = now() where id = $1 returning *`, [memory.id, tags]);
      await recordMemoryUpdate(c, ctx, updated.rows[0]!, "tag.rename");
    }
    output.updatedSpaces = spaces.rows.length;
    output.updatedNodes = nodes.rows.length;
    output.updatedMemories = memories.rows.length;
    await recordChange(c, ctx, { op: "tag.rename", riskClass: 2, nodeId: null,
      payload: { updatedSpaces: output.updatedSpaces, updatedNodes: output.updatedNodes, updatedMemories: output.updatedMemories }, inverse: null });
    await projectDocumentUpdates(c, ctx, nodes.rows.map((node) => node.id));
    return output;
  },
});
