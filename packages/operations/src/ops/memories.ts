import type { Sensitivity } from "@syno/db";
import { AppError, canonicalJson, sha256Hex, ulid } from "@syno/shared";
import type { PoolClient } from "pg";
import { z } from "zod";
import { recordChange } from "../audit.js";
import { eraseMemoryContent, recordPermanentDeletion } from "../deletion-ledger.js";
import { createNode, type NodeView } from "./nodes.js";
import { emitDomainEvent, resourceRef } from "../domain-events.js";
import {
  accessSubjects, allSubjectsViewNodeSql, allSubjectsViewWorkspaceSql, allSubjectsWorkspaceAclSql,
  assertDelegatedAccess, assertTags, spaceDefaultTagsSql, spaceItemAclSql,
  SensitivitySchema, RevisionSchema, TagsSchema, TagMatchSchema, tagsMatchSql, ExternalRefSchema, subjectAllowsTagsSql, subjectParams,
} from "../policy.js";
import { defineOp, type OpContext } from "../types.js";

export const MemoryKindSchema = z.enum(["fact", "preference", "episode", "procedure-reference"]);
export const MemoryVisibilitySchema = z.enum(["owner", "bot", "project"]);
export const MemoryStatusSchema = z.enum(["candidate", "active", "superseded", "rejected", "deleted"]);
const sourceRef = ExternalRefSchema;
const datetime = z.iso.datetime({ offset: true });
const id = z.string().min(1);
const reason = z.string().min(1).max(2000);
const evidenceKind = z.enum(["observation", "inference"]);
const semanticKey = z.string().min(1).max(500);
const expectedRevision = z.union([z.literal(0), RevisionSchema]);
const edits = {
  content: z.string().min(1).max(8000).optional(), tags: TagsSchema.optional(), visibility: MemoryVisibilitySchema.optional(),
  sensitivity: SensitivitySchema.optional(), semanticKey: semanticKey.nullish(),
  validFrom: datetime.optional(), validTo: datetime.nullish(), botPrincipalId: id.nullish(), spaceId: id.nullish(),
};
export const MemoryUpsertSchema = z.object({
  ...edits, memoryId: id.optional(), kind: MemoryKindSchema, content: edits.content.unwrap(), ownerPrincipalId: id.optional(),
  evidenceKind: evidenceKind.optional(), sourceRefs: z.array(sourceRef).min(1).max(100),
  confidence: z.number().min(0).max(1).nullish(), expectedRevision: expectedRevision.default(0),
});
export const MemoryListSchema = z.object({
  tags: TagsSchema.optional(), tagMatch: TagMatchSchema.default("all"), sensitivity: SensitivitySchema.optional(), status: MemoryStatusSchema.optional(),
  kind: MemoryKindSchema.optional(), semanticKey: semanticKey.optional(), spaceId: id.optional(),
  query: z.string().max(200).trim().optional(),
  includeOutOfWindow: z.boolean().default(false), reviewableOnly: z.boolean().optional(),
  asOf: datetime.optional(), limit: z.number().int().min(1).max(100).default(20), cursor: z.string().max(2048).optional(),
});
export const MemoryReviewSchema = z.object({
  ...edits, memoryId: id, expectedRevision: RevisionSchema, decision: z.enum(["confirm", "reject"]), reason: reason.optional(),
  supersedeConflicts: z.boolean().optional(), supersedeMemoryIds: z.array(id).max(100).optional(),
  correctActive: z.boolean().optional(),
});
export const MemoryInvalidateSchema = z.object({
  memoryId: id, expectedRevision: RevisionSchema, reason, supersededByMemoryId: id.optional(), validTo: datetime.optional(),
});
export const MemoryDeleteSchema = z.object({ memoryId: id, expectedRevision: RevisionSchema, reason: reason.optional() });

export const memoryFragmentSchema = z.object({
  memoryId: id, kind: MemoryKindSchema, tags: TagsSchema, visibility: MemoryVisibilitySchema,
  sensitivity: SensitivitySchema, content: z.string(), sourceRefs: z.array(sourceRef),
  revision: RevisionSchema, validFrom: datetime, validTo: datetime.nullable(),
});
const memoryViewSchema = memoryFragmentSchema.extend({
  ownerPrincipalId: id, botPrincipalId: id.nullable(), spaceId: id.nullable(), evidenceKind,
  semanticKey: z.string().nullable(), confidence: z.number().nullable(), status: MemoryStatusSchema,
  producerPrincipalId: id, producerKind: z.enum(["human", "agent", "service"]),
  reviewedBy: id.nullable(), reviewedAt: datetime.nullable(), reviewReason: z.string().nullable(),
  invalidationReason: z.string().nullable(), supersededByMemoryId: id.nullable(),
  createdAt: datetime, updatedAt: datetime,
});
const mutationOutput = z.object({ memoryId: id, revision: RevisionSchema, status: MemoryStatusSchema, eventId: id });

type MemoryFields = {
  tags: string[];
  visibility: z.infer<typeof MemoryVisibilitySchema>;
  sensitivity: Sensitivity;
  owner_principal_id: string;
  bot_principal_id: string | null;
  space_id: string | null;
  kind: z.infer<typeof MemoryKindSchema>;
  evidence_kind: z.infer<typeof evidenceKind>;
  semantic_key: string | null;
  content: string;
  content_hash: string;
  source_refs: string[];
  confidence: number | null;
  valid_from: Date;
  valid_to: Date | null;
};
export type MemoryRow = MemoryFields & {
  id: string;
  workspace_id: string;
  status: z.infer<typeof MemoryStatusSchema>;
  revision: string;
  producer_principal_id: string;
  producer_kind: OpContext["principal"]["kind"];
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_reason: string | null;
  invalidation_reason: string | null;
  superseded_by_id: string | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export function memoryView(row: MemoryRow): z.infer<typeof memoryViewSchema> {
  return {
    memoryId: row.id, tags: row.tags, visibility: row.visibility, sensitivity: row.sensitivity,
    ownerPrincipalId: row.owner_principal_id, botPrincipalId: row.bot_principal_id, spaceId: row.space_id,
    kind: row.kind, evidenceKind: row.evidence_kind, semanticKey: row.semantic_key, content: row.content,
    sourceRefs: row.source_refs, confidence: row.confidence, validFrom: row.valid_from.toISOString(),
    validTo: row.valid_to?.toISOString() ?? null, status: row.status, revision: Number(row.revision),
    producerPrincipalId: row.producer_principal_id, producerKind: row.producer_kind, reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at?.toISOString() ?? null, reviewReason: row.review_reason,
    invalidationReason: row.invalidation_reason, supersededByMemoryId: row.superseded_by_id,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  };
}

export function bindMemoryActor(ctx: OpContext, params: unknown[]) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const subjectSql = subjectParams(subjects, params.length + 1);
  params.push(...subjects);
  const actor = '$' + params.push(ctx.principal.id);
  const actBy = '$' + params.push(subjects.length === 2 ? ctx.actByPrincipal!.id : null);
  return { subjectSql, actor, actBy, kind: ctx.principal.kind };
}

function effectiveMemoryTagsSql(alias: string) {
  return `case when ${alias}.visibility = 'project' then merge_distinct_tags(${alias}.tags,
    ${spaceDefaultTagsSql(alias + ".space_id", alias + ".workspace_id")}) else ${alias}.tags end`;
}

function projectMemoryAclSql(subjects: string[], relation: "viewer" | "approver", alias: string, tags = effectiveMemoryTagsSql(alias)) {
  return spaceItemAclSql(subjects, relation, alias + ".space_id", alias + ".workspace_id", tags);
}

async function loadEffectiveMemoryTags(c: PoolClient, row: MemoryRow): Promise<string[]> {
  if (row.visibility !== "project") return row.tags;
  const { rows } = await c.query<{ tags: string[] }>(`select merge_distinct_tags($3, ${spaceDefaultTagsSql("$2", "$1")}) as tags`,
    [row.workspace_id, row.space_id, row.tags]);
  return rows[0]!.tags;
}

function memoryAccessSql(actor: ReturnType<typeof bindMemoryActor>, m: string, deletion = false) {
  const { subjectSql, kind, actor: principal, actBy } = actor;
  const directOwner = `${m}.owner_principal_id = ${principal} and ${actBy}::text is null`;
  const owner = kind === "human" ? directOwner
    : kind === "service" ? `(${actBy}::text is null or ${m}.owner_principal_id = ${actBy})
      and (${allSubjectsViewWorkspaceSql(subjectSql, m + ".workspace_id")})` : "false";
  const bot = kind === "human" ? directOwner : kind === "agent"
    ? `${m}.bot_principal_id = ${principal} and (${actBy}::text is null or ${m}.owner_principal_id = ${actBy})` : "false";
  const allowed = subjectSql.map((s) => subjectAllowsTagsSql(s, m + ".workspace_id", m + ".tags")).join(" and ");
  return `case ${m}.visibility when 'owner' then ((${allowed}) and (${owner}))
      when 'bot' then ((${allowed}) and (${bot}))
      when 'project' then ${projectMemoryAclSql(subjectSql, "viewer", m, deletion ? m + ".tags" : undefined)}
      else false end
    and (${principal}::text is not null and (${actBy}::text is null or ${actBy}::text <> ''))`;
}

export function liveSourceRefsSql(subjects: string[], workspace: string, refs: string) {
  return `not exists (select 1 from jsonb_array_elements_text(${refs}) source(ref)
    where exists (select 1 from deleted_resources d where d.workspace_id = ${workspace} and d.resource_ref = source.ref)
      or (source.ref like 'syno:document:%' and not exists (
        select 1 from nodes n where n.workspace_id = ${workspace} and n.id = split_part(source.ref, ':', 3)
          and n.type = 'doc' and n.deleted_at is null and (${allSubjectsViewNodeSql(subjects, "n")}))))`;
}

export async function sourceRefsAreLive(c: PoolClient, ctx: OpContext, refs: string[]) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const result = await c.query<{ live: boolean }>(
    `select ${liveSourceRefsSql(subjectParams(subjects, 3), "$1", "$2::jsonb")} as live`,
    [ctx.principal.workspace_id, JSON.stringify(refs), ...subjects]);
  return result.rows[0]!.live;
}

export function liveMemorySql(actor: ReturnType<typeof bindMemoryActor>, m: string) {
  const status = actor.kind === "agent"
    ? `and (${m}.status in ('active', 'superseded') or (${m}.status = 'candidate' and ${m}.producer_principal_id = ${actor.actor}))` : "";
  return `${m}.status <> 'deleted' and ${m}.deleted_at is null ${status}
    and not exists (select 1 from deleted_resources d where d.workspace_id = ${m}.workspace_id
      and d.resource_ref = 'syno:memory:' || ${m}.id)
    and ${memoryAccessSql(actor, m)} and ${liveSourceRefsSql(actor.subjectSql, m + ".workspace_id", m + ".source_refs")}`;
}

export function visibleMemoryChangeSql(ctx: OpContext, params: unknown[], changeAlias: string) {
  const actor = bindMemoryActor(ctx, params);
  return `(${changeAlias}.memory_id is null or exists (select 1 from memories m
    where m.workspace_id = ${changeAlias}.workspace_id and m.id = ${changeAlias}.memory_id and ${liveMemorySql(actor, "m")}))`;
}

export async function readVisibleMemory(c: PoolClient, ctx: OpContext, memoryId: string, revision?: number, tags?: string[], tagMatch: "any" | "all" = "all") {
  const params: unknown[] = [ctx.principal.workspace_id, memoryId, revision ?? null, tags ?? null, tagMatch];
  const actor = bindMemoryActor(ctx, params);
  const result = await c.query<MemoryRow>(`with current_memory as (
      select m.id, m.workspace_id, m.tags, m.visibility, m.sensitivity, m.owner_principal_id,
        m.bot_principal_id, m.space_id, m.kind, m.evidence_kind, m.semantic_key, m.content, m.content_hash,
        m.source_refs, m.confidence, m.valid_from, m.valid_to, m.status, m.revision, m.producer_principal_id,
        m.producer_kind, m.reviewed_by, m.reviewed_at, m.review_reason, m.invalidation_reason, m.superseded_by_id,
        m.deleted_at, m.created_at, m.updated_at
      from memories m where m.workspace_id = $1 and m.id = $2
        and ${tagsMatchSql(effectiveMemoryTagsSql("m"), "$4", "$5")} and ${liveMemorySql(actor, "m")}
    ), snapshot as (
      select m.id, m.workspace_id, r.tags, r.visibility, r.sensitivity, m.owner_principal_id,
        r.bot_principal_id, r.space_id, r.kind, r.evidence_kind, r.semantic_key, r.content, m.content_hash,
        r.source_refs, r.confidence, r.valid_from, r.valid_to, r.status, r.revision, m.producer_principal_id,
        m.producer_kind, m.reviewed_by, m.reviewed_at, m.review_reason, m.invalidation_reason, m.superseded_by_id,
        m.deleted_at, m.created_at, r.created_at as updated_at
      from current_memory m join memory_revisions r on r.memory_id = m.id and r.workspace_id = m.workspace_id
      where r.revision = $3::bigint and m.revision <> $3
    ) select m.* from current_memory m where $3 is null or m.revision = $3
      union all select s.* from snapshot s where ${liveMemorySql(actor, "s")}`, params);
  if (!result.rows[0]) throw new AppError("not_found", "Memory is unavailable");
  return result.rows[0];
}

export async function canReadDeletedMemory(c: PoolClient, ctx: OpContext, memoryId: string, deletionRef: unknown, tags: string[] | null = null, tagMatch: "any" | "all" = "all") {
  if (typeof deletionRef !== "string") return false;
  const params: unknown[] = [ctx.principal.workspace_id, resourceRef("memory", memoryId), deletionRef, tags, tagMatch];
  const actor = bindMemoryActor(ctx, params);
  const legacyOwner = actor.kind === "human"
    ? `case when (${allSubjectsWorkspaceAclSql(actor.subjectSql, "owner", "d.workspace_id")}) then ${actor.actor}::text end`
    : "null::text";
  const legacyVisibility = actor.kind === "human" ? "'owner'" : "null";
  const result = await c.query(`with deletion_access as (
    select d.workspace_id, d.tags, coalesce(d.visibility, m.visibility, ${legacyVisibility}) as visibility,
      case when d.visibility is null then coalesce(m.owner_principal_id, ${legacyOwner})
        else d.owner_principal_id end as owner_principal_id,
      case when d.visibility is null then m.bot_principal_id else d.bot_principal_id end as bot_principal_id,
      s.id as space_id
    from deleted_resources d left join memories m on d.visibility is null and m.workspace_id = d.workspace_id
      and m.id = d.resource_id and m.status = 'deleted'
    left join spaces s on s.workspace_id = d.workspace_id and s.id =
      case when d.visibility is null then coalesce(d.space_id, m.space_id) else d.space_id end
    where d.workspace_id = $1 and d.resource_ref = $2 and d.deletion_ref = $3 and d.resource_kind = 'memory'
  ) select 1 from deletion_access a where ${tagsMatchSql("a.tags", "$4", "$5")}
    and ${memoryAccessSql(actor, "a", true)}`, params);
  return Boolean(result.rowCount);
}

const workspaceTarget = (_input: unknown, ctx: OpContext) => ({ type: "workspace" as const, id: ctx.principal.workspace_id, anyScope: true });
const listCursor = z.object({ updatedAt: datetime, id, binding: z.string() });
type MemoryListInput = z.output<typeof MemoryListSchema>;

function includesOutOfWindow(ctx: OpContext, input: MemoryListInput) {
  return ctx.principal.kind === "human" && input.includeOutOfWindow && input.asOf === undefined;
}

export async function listVisibleMemories(c: PoolClient, ctx: OpContext, input: MemoryListInput,
  after?: Pick<z.infer<typeof listCursor>, "updatedAt" | "id">) {
  if (input.status === "deleted" || (ctx.principal.kind === "agent" && input.status && !["active", "candidate"].includes(input.status))) return [];
  const statuses = input.status ? [input.status] : input.asOf ? ["active", "superseded"] : ["active"];
  const params: unknown[] = [ctx.principal.workspace_id, input.tags ?? null, input.tagMatch, statuses,
    input.kind ?? null, input.semanticKey ?? null, input.spaceId ?? null, input.asOf ?? null,
    after?.updatedAt ?? null, after?.id ?? null, input.limit + 1,
    includesOutOfWindow(ctx, input), input.sensitivity ?? null, input.query ?? ""];
  const actor = bindMemoryActor(ctx, params);
  const reviewAccess = input.reviewableOnly
    ? (ctx.principal.kind === "human" ? reviewAuthorizationSql(actor, "m") : "false") : "true";
  return (await c.query<MemoryRow & { cursor_time: string }>(`select m.*,
      to_char(m.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_time from memories m
    where m.workspace_id = $1 and ${tagsMatchSql(effectiveMemoryTagsSql("m"), "$2", "$3")}
      and ($13::text is null or m.sensitivity = $13)
      and ($14::text = '' or strpos(lower(m.content), lower($14)) > 0
        or strpos(lower(m.semantic_key), lower($14)) > 0
        or exists (select 1 from unnest(${effectiveMemoryTagsSql("m")}) t(tag)
          where strpos(lower(t.tag), lower($14)) > 0))
      and m.status = any($4::text[]) and ($5::text is null or m.kind = $5)
      and ($6::text is null or m.semantic_key = $6) and ($7::text is null or m.space_id = $7)
      and ($12::boolean or (m.valid_from <= coalesce($8::timestamptz, now())
        and (m.valid_to is null or m.valid_to > coalesce($8::timestamptz, now()))))
      and ($9::timestamptz is null or (m.updated_at, m.id) < ($9, $10::text))
      and ${liveMemorySql(actor, "m")} and (${reviewAccess})
    order by m.updated_at desc, m.id desc limit $11`, params)).rows;
}

function reviewAuthorizationSql(actor: ReturnType<typeof bindMemoryActor>, m: string) {
  const workspace = m + ".workspace_id";
  const owner = `${actor.actBy}::text is null and ${m}.owner_principal_id = ${actor.actor}`;
  const workspaceOwner = allSubjectsWorkspaceAclSql(actor.subjectSql, "owner", workspace);
  const approval = projectMemoryAclSql(actor.subjectSql, "approver", m);
  const projectViewer = projectMemoryAclSql(actor.subjectSql, "viewer", m);
  return `case when ${m}.visibility = 'project'
    then ((${owner} or ${workspaceOwner} or (${approval})) and (${projectViewer}))
    else (${owner} or ${workspaceOwner}) end`;
}

export async function countMemoryCandidatesBySpace(c: PoolClient, ctx: OpContext) {
  if (ctx.principal.kind !== "human") return [];
  const params: unknown[] = [ctx.principal.workspace_id];
  const actor = bindMemoryActor(ctx, params);
  const result = await c.query<{ spaceId: string | null; count: number }>(`select m.space_id as "spaceId", count(*)::int as count from memories m
    where m.workspace_id = $1 and m.status = 'candidate' and ${liveMemorySql(actor, "m")}
      and ${reviewAuthorizationSql(actor, "m")} group by m.space_id`, params);
  return result.rows;
}

async function assertCanReview(c: PoolClient, ctx: OpContext, row: MemoryRow) {
  if (row.visibility !== "project") await assertTags(c, ctx.principal, ctx.actByPrincipal, row.tags);
  if (ctx.principal.kind !== "human") throw new AppError("forbidden", "Memory reviewer permission required");
  const params: unknown[] = [row.workspace_id, row.owner_principal_id, row.visibility, row.space_id, row.tags];
  const actor = bindMemoryActor(ctx, params);
  const result = await c.query(`select 1 from (values ($1::text, $2::text, $3::text, $4::text, $5::text[]))
    m(workspace_id, owner_principal_id, visibility, space_id, tags) where ${reviewAuthorizationSql(actor, "m")}`, params);
  if (!result.rowCount) throw new AppError("forbidden", "Memory reviewer permission required");
}

async function assertWriteVisibility(c: PoolClient, ctx: OpContext, fields: MemoryFields) {
  if (fields.visibility === "project") {
    if (!fields.space_id) throw new AppError("bad_request", "Project memory requires a space");
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const tags = `merge_distinct_tags($3, ${spaceDefaultTagsSql("$2", "$1")})`;
    const access = await c.query(`select 1 where ${spaceItemAclSql(subjectParams(subjects, 4), "viewer", "$2", "$1", tags)}`,
      [ctx.principal.workspace_id, fields.space_id, fields.tags, ...subjects]);
    if (!access.rowCount) throw new AppError("forbidden", "Project memory is outside the principal's access");
  } else {
    await assertTags(c, ctx.principal, ctx.actByPrincipal, fields.tags);
    if (fields.space_id) {
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", { type: "space", id: fields.space_id });
    }
  }
  if (fields.visibility === "bot") {
    if (!fields.bot_principal_id) throw new AppError("bad_request", "Bot memory requires a bot principal");
    if (ctx.principal.kind === "agent" && ctx.principal.id !== fields.bot_principal_id) {
      throw new AppError("forbidden", "Bot memory must belong to the authenticated bot");
    }
  }
  if (ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id &&
      ctx.actByPrincipal.id !== fields.owner_principal_id && fields.visibility !== "project") {
    throw new AppError("forbidden", "Delegating principal must own the memory");
  }
  if (fields.bot_principal_id) {
    const bot = await c.query("select 1 from principals where workspace_id = $1 and id = $2 and kind = 'agent' and status = 'active'",
      [ctx.principal.workspace_id, fields.bot_principal_id]);
    if (!bot.rowCount) throw new AppError("bad_request", "Bot principal is unavailable in this workspace");
  }
}

async function assertCanEdit(c: PoolClient, ctx: OpContext, row: MemoryRow) {
  const directOwner = ctx.principal.kind === "human" && (!ctx.actByPrincipal || ctx.actByPrincipal.id === ctx.principal.id) &&
    ctx.principal.id === row.owner_principal_id;
  if (!directOwner && ctx.principal.id !== row.producer_principal_id) {
    throw new AppError("forbidden", "Memory edit permission required");
  }
  await assertWriteVisibility(c, ctx, row);
}

export async function assertMemoryMutationAccess(c: PoolClient, ctx: OpContext, memoryId: string,
  operation: "upsert" | "review" | "invalidate" | "delete", candidateSubmission: boolean) {
  await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", workspaceTarget(null, ctx));
  const row = (await c.query<MemoryRow>("select * from memories where workspace_id = $1 and id = $2",
    [ctx.principal.workspace_id, memoryId])).rows[0];
  if (!row || (row.status === "deleted" && operation !== "delete")) {
    throw new AppError("not_found", "Memory is unavailable");
  }
  if (candidateSubmission && row.status === "candidate") {
    if (await resolveOwner(c, ctx, row.owner_principal_id) !== row.owner_principal_id) {
      throw new AppError("forbidden", "Memory owner is unavailable");
    }
    await assertWriteVisibility(c, ctx, row);
  } else if (operation === "review" || operation === "delete") await assertCanReview(c, ctx, row);
  else await assertCanEdit(c, ctx, row);
  if ((operation === "upsert" || (operation === "review" && row.status === "active")) &&
      !await sourceRefsAreLive(c, ctx, row.source_refs)) throw new AppError("forbidden", "Memory evidence is unavailable");
}

export async function lockMemoryWrites(c: PoolClient, ctx: OpContext) {
  // Serializes candidate deduplication and review of overlapping intervals.
  await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", ["memories:" + ctx.principal.workspace_id]);
}

async function loadMemoryForWrite(c: PoolClient, ctx: OpContext, memoryId: string, allowDeleted = false) {
  const row = (await c.query<MemoryRow>(`select m.* from memories m where m.workspace_id = $1 and m.id = $2
    and ($3::boolean or m.status <> 'deleted') and (m.status = 'deleted' or not exists (select 1 from deleted_resources d
      where d.workspace_id = m.workspace_id and d.resource_ref = 'syno:memory:' || m.id)) for update`,
    [ctx.principal.workspace_id, memoryId, allowDeleted])).rows[0];
  if (!row) throw new AppError("not_found", "Memory is unavailable");
  return row;
}

function checkRevision(row: MemoryRow, revision: number) {
  if (Number(row.revision) !== revision) throw new AppError("conflict", "Memory revision has changed", { currentRevision: Number(row.revision) });
}

async function resolveOwner(c: PoolClient, ctx: OpContext, requested?: string) {
  const { principal, actByPrincipal } = ctx;
  const defaultOwner = actByPrincipal?.kind === "human" ? actByPrincipal.id : principal.kind === "human" ? principal.id : principal.owner_id;
  if (requested && principal.kind !== "service" && requested !== defaultOwner) {
    throw new AppError("forbidden", "Cannot create memory for this owner");
  }
  const ownerId = requested ?? defaultOwner;
  if (!ownerId && principal.kind !== "service") throw new AppError("forbidden", "Memory requires an active human owner");
  const owner = await c.query<{ id: string }>(`select p.id from principals p where p.workspace_id = $1 and p.kind = 'human'
    and p.status = 'active' and (p.id = $2 or ($2::text is null and exists (select 1 from grants g
      where g.workspace_id = p.workspace_id and g.subject = 'principal:' || p.id and g.object = 'workspace:' || p.workspace_id
        and g.relation = 'owner' and (g.expires_at is null or g.expires_at > now())))) order by p.created_at, p.id limit 1`,
    [principal.workspace_id, ownerId ?? null]);
  if (!owner.rows[0]) throw new AppError("forbidden", "Memory requires an active human owner");
  return owner.rows[0].id;
}

function editFields(fields: MemoryFields, input: z.output<z.ZodObject<typeof edits>>): MemoryFields {
  const content = input.content ?? fields.content;
  const result = {
    ...fields, tags: input.tags ?? fields.tags, visibility: input.visibility ?? fields.visibility,
    sensitivity: input.sensitivity ?? fields.sensitivity, content, content_hash: sha256Hex(content),
    semantic_key: input.semanticKey === undefined ? fields.semantic_key : input.semanticKey,
    bot_principal_id: input.botPrincipalId === undefined ? fields.bot_principal_id : input.botPrincipalId,
    space_id: input.spaceId === undefined ? fields.space_id : input.spaceId,
    valid_from: input.validFrom === undefined ? fields.valid_from : new Date(input.validFrom),
    valid_to: input.validTo === undefined ? fields.valid_to : input.validTo === null ? null : new Date(input.validTo),
  };
  if (result.valid_to && result.valid_to < result.valid_from) throw new AppError("bad_request", "Memory validity ends before it starts");
  return result;
}

function fieldValues(f: MemoryFields) {
  return [f.tags, f.visibility, f.sensitivity, f.owner_principal_id, f.bot_principal_id, f.space_id,
    f.kind, f.evidence_kind, f.semantic_key, f.content, f.content_hash, JSON.stringify(f.source_refs), f.confidence, f.valid_from, f.valid_to];
}

async function updateMemory(c: PoolClient, row: MemoryRow, f: MemoryFields, metadata: Partial<MemoryRow> = {}) {
  const m = { ...row, ...metadata };
  const res = await c.query<MemoryRow>(`update memories set tags = $1, visibility = $2, sensitivity = $3, owner_principal_id = $4,
      bot_principal_id = $5, space_id = $6, kind = $7, evidence_kind = $8, semantic_key = $9, content = $10,
      content_hash = $11, source_refs = $12::jsonb, confidence = $13, valid_from = $14, valid_to = $15,
      status = $16, reviewed_by = $17, reviewed_at = $18, review_reason = $19, invalidation_reason = $20,
      superseded_by_id = $21, revision = revision + 1, updated_at = now()
    where workspace_id = $22 and id = $23 and revision = $24 returning *`,
    [...fieldValues(f), m.status, m.reviewed_by, m.reviewed_at, m.review_reason, m.invalidation_reason,
      m.superseded_by_id, row.workspace_id, row.id, row.revision]);
  if (!res.rows[0]) throw new AppError("conflict", "Memory revision has changed");
  return res.rows[0];
}

export async function recordMemoryUpdate(c: PoolClient, ctx: OpContext, row: MemoryRow, op: string, reason?: string) {
  await c.query(`insert into memory_revisions (id, memory_id, workspace_id, revision, status, tags, visibility,
      sensitivity, bot_principal_id, space_id, kind, evidence_kind, semantic_key, content, source_refs,
      confidence, valid_from, valid_to, actor_id, reason)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20)`,
    [ulid(), row.id, row.workspace_id, row.revision, row.status, row.tags, row.visibility, row.sensitivity,
      row.bot_principal_id, row.space_id, row.kind, row.evidence_kind, row.semantic_key, row.content,
      JSON.stringify(row.source_refs), row.confidence, row.valid_from, row.valid_to, ctx.principal.id, reason ?? null]);
  await recordChange(c, ctx, { op, riskClass: 1, nodeId: null, memoryId: row.id,
    payload: { memoryId: row.id, revision: Number(row.revision), status: row.status }, inverse: null });
  const eventId = await emitDomainEvent(c, { workspaceId: row.workspace_id, type: "syno.memory.updated",
    resourceKind: "memory", resourceId: row.id, revision: row.revision, tags: await loadEffectiveMemoryTags(c, row), sensitivity: row.sensitivity,
    sourceRefs: row.source_refs, spaceId: row.space_id, correlationId: ctx.correlationId, requestId: ctx.requestId, data: { status: row.status } });
  return { memoryId: row.id, status: row.status, revision: Number(row.revision), eventId };
}

export const memoryUpsert = defineOp({
  name: "memory.upsert", title: "Submit memory", description: "Create or edit a memory candidate backed by evidence.",
  input: MemoryUpsertSchema, output: mutationOutput, relation: "viewer", target: workspaceTarget,
  baseRisk: 1, reversible: true, mcp: true,
  async execute(input, ctx, c) {
    const workspaceId = ctx.principal.workspace_id;
    await lockMemoryWrites(c, ctx);
    const source_refs = [...new Set(input.sourceRefs)].sort();
    if (!await sourceRefsAreLive(c, ctx, source_refs)) throw new AppError("forbidden", "Memory evidence is unavailable");
    if (input.expectedRevision > 0) {
      if (!input.memoryId) throw new AppError("bad_request", "A memory ID is required to edit a candidate");
      const row = await loadMemoryForWrite(c, ctx, input.memoryId);
      await assertCanEdit(c, ctx, row);
      checkRevision(row, input.expectedRevision);
      if (row.status !== "candidate") throw new AppError("conflict", "Only candidates can be edited");
      if (input.ownerPrincipalId && input.ownerPrincipalId !== row.owner_principal_id) throw new AppError("forbidden", "Memory owner is immutable");
      const fields = editFields({ ...row, kind: input.kind, source_refs, evidence_kind: input.evidenceKind ?? row.evidence_kind,
        confidence: input.confidence === undefined ? row.confidence : input.confidence }, input);
      await assertWriteVisibility(c, ctx, fields);
      return recordMemoryUpdate(c, ctx, await updateMemory(c, row, fields), "memory.upsert");
    }
    const fields = editFields({ tags: [], visibility: "owner", sensitivity: "normal",
      owner_principal_id: await resolveOwner(c, ctx, input.ownerPrincipalId),
      bot_principal_id: (input.visibility === "bot" && ctx.principal.kind === "agent") ? ctx.principal.id : null,
      space_id: null, kind: input.kind, evidence_kind: input.evidenceKind ?? "observation", semantic_key: null,
      content: input.content, content_hash: "", source_refs, confidence: input.confidence ?? null,
      valid_from: (await c.query<{ now: Date }>("select now()")).rows[0]!.now, valid_to: null }, input);
    await assertWriteVisibility(c, ctx, fields);
    const duplicate = await c.query<{ id: string; revision: string; event_id: string }>(`select m.id, m.revision,
        (select e.event_id from domain_events e where e.workspace_id = m.workspace_id and e.subject_ref = 'syno:memory:' || m.id
          and e.revision = m.revision order by e.seq desc limit 1) as event_id
      from memories m where m.workspace_id = $1 and m.owner_principal_id = $2 and m.tags @> $3 and m.tags <@ $3 and m.visibility = $4
        and m.bot_principal_id is not distinct from $5 and m.space_id is not distinct from $6 and m.kind = $7
        and coalesce(m.semantic_key, m.content_hash) = $8 and m.source_refs = $9::jsonb and m.status = 'candidate'
        and not exists (select 1 from deleted_resources d where d.workspace_id = m.workspace_id
          and d.resource_ref = 'syno:memory:' || m.id)
      order by m.id limit 1`, [workspaceId, fields.owner_principal_id, fields.tags, fields.visibility, fields.bot_principal_id,
      fields.space_id, fields.kind, fields.semantic_key ?? fields.content_hash, JSON.stringify(source_refs)]);
    const existing = duplicate.rows[0];
    if (existing) {
      // The existing candidate already carries an audited creation or update.
      ctx.audit.audited = true;
      return { memoryId: existing.id, status: "candidate" as const, revision: Number(existing.revision), eventId: existing.event_id };
    }
    const inserted = await c.query<MemoryRow>(`insert into memories (tags, visibility, sensitivity, owner_principal_id,
      bot_principal_id, space_id, kind, evidence_kind, semantic_key, content, content_hash, source_refs, confidence,
      valid_from, valid_to, id, workspace_id, producer_principal_id, producer_kind)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19) returning *`,
    [...fieldValues(fields), ulid(), workspaceId, ctx.principal.id, ctx.principal.kind]);
    return recordMemoryUpdate(c, ctx, inserted.rows[0]!, "memory.upsert");
  },
});

export const memoryList = defineOp({
  name: "memory.list", title: "List memories", description: "List memories visible at the requested time.",
  input: MemoryListSchema, output: z.object({ memories: z.array(memoryViewSchema), nextCursor: z.string().nullable() }),
  relation: "viewer", target: workspaceTarget, baseRisk: 0, reversible: false, readOnly: true, mcp: true,
  async execute(input, ctx, c) {
    const { cursor: _cursor, limit: _limit, includeOutOfWindow: _includeOutOfWindow, ...filters } = input;
    const windowOverride = includesOutOfWindow(ctx, input);
    const epoch = (await c.query<{ grant_epoch: string }>("select grant_epoch from workspaces where id = $1",
      [ctx.principal.workspace_id])).rows[0]?.grant_epoch;
    const binding = sha256Hex(canonicalJson({ filters: { ...filters, ...(windowOverride ? { includeOutOfWindow: true } : {}) },
      epoch, workspace: ctx.principal.workspace_id,
      subjects: accessSubjects(ctx.principal, ctx.actByPrincipal) }));
    let after: z.infer<typeof listCursor> | undefined;
    if (input.cursor) {
      try { after = listCursor.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString())); }
      catch { throw new AppError("bad_request", "Invalid memory cursor"); }
      if (after.binding !== binding) throw new AppError("conflict", "Memory cursor expired");
    }
    const rows = await listVisibleMemories(c, ctx, input, after);
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return { memories: page.map(memoryView), nextCursor: last && rows.length > input.limit
      ? Buffer.from(JSON.stringify({ updatedAt: last.cursor_time, id: last.id, binding })).toString("base64url") : null };
  },
});

export const memoryGet = defineOp({
  name: "memory.get", title: "Get memory", description: "Read a memory or one of its revisions with current access controls.",
  input: z.object({ memoryId: id, revision: RevisionSchema.optional() }), output: memoryViewSchema,
  relation: "viewer", target: workspaceTarget, baseRisk: 0, reversible: false, readOnly: true, mcp: true,
  async execute(input, ctx, c) { return memoryView(await readVisibleMemory(c, ctx, input.memoryId, input.revision)); },
});

const closeAt = (row: MemoryRow, at: Date) => new Date(Math.max(row.valid_from.getTime(), Math.min(row.valid_to?.getTime() ?? Infinity, at.getTime())));

export const memoryReview = defineOp({
  name: "memory.review", title: "Review memory", description: "Confirm or reject a memory candidate and resolve contradictions.",
  input: MemoryReviewSchema, output: mutationOutput, relation: "viewer", target: workspaceTarget,
  baseRisk: 1, reversible: true, humanOnly: true, mcp: false,
  async execute(input, ctx, c) {
    await lockMemoryWrites(c, ctx);
    const row = await loadMemoryForWrite(c, ctx, input.memoryId);
    if (input.correctActive) await assertCanEdit(c, ctx, row);
    else await assertCanReview(c, ctx, row);
    checkRevision(row, input.expectedRevision);
    const confirmed = input.decision === "confirm";
    if (input.correctActive ? row.status !== "active" || !confirmed : row.status !== "candidate") {
      throw new AppError("conflict", input.correctActive ? "Only active memories can be corrected" : "Only candidates can be reviewed");
    }
    const fields = confirmed ? editFields(row, input) : row;
    if (confirmed) {
      await assertWriteVisibility(c, ctx, fields);
      if (!fields.source_refs.length || !await sourceRefsAreLive(c, ctx, fields.source_refs)) {
        throw new AppError("forbidden", "Memory evidence is unavailable");
      }
      if (fields.semantic_key !== null) {
        const conflicts = await c.query<MemoryRow>(`select * from memories where workspace_id = $1 and owner_principal_id = $2
          and id <> $3 and semantic_key = $4 and status = 'active' and content_hash <> $5
          and tstzrange(valid_from, valid_to, '[)') && tstzrange($6, $7, '[)') order by id for update`,
          [row.workspace_id, row.owner_principal_id, row.id, fields.semantic_key, fields.content_hash, fields.valid_from, fields.valid_to]);
        for (const old of conflicts.rows) await assertCanReview(c, ctx, old);
        const missing = conflicts.rows.filter((item) => !input.supersedeConflicts && !input.supersedeMemoryIds?.includes(item.id));
        if (missing.length) throw new AppError("conflict", "Overlapping active memories contradict this candidate",
          { conflictingMemoryIds: missing.map((item) => item.id) });
        for (const old of conflicts.rows) {
          const updated = await updateMemory(c, old, { ...old, valid_to: closeAt(old, fields.valid_from) },
            { status: "superseded", superseded_by_id: row.id });
          await recordMemoryUpdate(c, ctx, updated, "memory.review", input.reason);
        }
      }
    }
    const updated = await updateMemory(c, row, fields, { status: confirmed ? "active" : "rejected",
      reviewed_by: ctx.principal.id, reviewed_at: new Date(), review_reason: input.reason ?? null });
    return recordMemoryUpdate(c, ctx, updated, "memory.review", input.reason);
  },
});

export const memoryInvalidate = defineOp({
  name: "memory.invalidate", title: "Invalidate memory", description: "End a memory's validity while preserving its history.",
  input: MemoryInvalidateSchema, output: mutationOutput, relation: "viewer", target: workspaceTarget,
  baseRisk: 1, reversible: true, mcp: true,
  async execute(input, ctx, c) {
    await lockMemoryWrites(c, ctx);
    const row = await loadMemoryForWrite(c, ctx, input.memoryId, true);
    await assertCanEdit(c, ctx, row);
    checkRevision(row, input.expectedRevision);
    if (row.status !== "active") throw new AppError("conflict", "Only active memories can be invalidated");
    if (input.supersededByMemoryId) {
      if (row.id === input.supersededByMemoryId) throw new AppError("bad_request", "Memory cannot supersede itself");
      const replacement = await readVisibleMemory(c, ctx, input.supersededByMemoryId);
      if (replacement.owner_principal_id !== row.owner_principal_id) throw new AppError("forbidden", "Replacement must belong to the same owner");
    }
    const updated = await updateMemory(c, row, { ...row, valid_to: closeAt(row, input.validTo ? new Date(input.validTo) : new Date()) }, {
      status: "superseded",
      superseded_by_id: input.supersededByMemoryId ?? row.superseded_by_id, invalidation_reason: input.reason,
    });
    return recordMemoryUpdate(c, ctx, updated, "memory.invalidate", input.reason);
  },
});

export const memoryDelete = defineOp({
  name: "memory.delete", title: "Permanently delete memory", description: "Erase memory content, evidence and revisions.",
  input: MemoryDeleteSchema, output: mutationOutput.omit({ eventId: true }).extend({ deletionRef: id }), relation: "viewer", target: workspaceTarget,
  baseRisk: 2, reversible: false, humanOnly: true, mcp: false,
  async execute(input, ctx, c) {
    await lockMemoryWrites(c, ctx);
    const row = await loadMemoryForWrite(c, ctx, input.memoryId);
    await assertCanReview(c, ctx, row);
    checkRevision(row, input.expectedRevision);
    const revision = input.expectedRevision + 1;
    const deletedAt = new Date();
    await recordChange(c, ctx, { op: "memory.delete", riskClass: 2, nodeId: null, memoryId: row.id,
      payload: { scrubbed: true, resourceRef: resourceRef("memory", row.id) }, inverse: null });
    const record = await recordPermanentDeletion(c, ctx, { id: row.id, kind: "memory", revision: String(revision), tags: await loadEffectiveMemoryTags(c, row),
      sensitivity: row.sensitivity, visibility: row.visibility, ownerPrincipalId: row.owner_principal_id,
      botPrincipalId: row.bot_principal_id, spaceId: row.space_id, reason: input.reason, deletedAt });
    if (!record) throw new AppError("conflict", "Memory is already deleted");
    await eraseMemoryContent(c, row.workspace_id, row.id);
    return { memoryId: row.id, status: "deleted" as const, revision, deletionRef: record.deletionRef };
  },
});

export const memoryPromoteToNode = defineOp({
  name: "memory.promoteToNode", title: "Promote memory to a note",
  description: "Create a document with the memory content, tags, sensitivity, and source references.",
  input: z.object({ memoryId: id, spaceId: id, title: z.string().max(500).optional() }),
  output: z.object({ node: z.custom<NodeView>(), memoryId: id }),
  relation: "editor", target: (input) => ({ type: "space", id: input.spaceId, useResultingTags: true }),
  baseRisk: 1, reversible: false, humanOnly: true, mcp: false,
  async execute(input, ctx, c) {
    const memory = await readVisibleMemory(c, ctx, input.memoryId);
    const { node } = await createNode({
      type: "doc", spaceId: input.spaceId,
      title: input.title ?? memory.content.split(/\r?\n/, 1)[0]!.slice(0, 100),
      tags: memory.tags, sensitivity: memory.sensitivity,
      blocks: [
        ...memory.content.split(/\r?\n/).map((text) => ({ type: "paragraph", text })),
        { type: "heading", props: { level: 2 }, text: "来源出处" },
        ...memory.source_refs.map((ref) => {
          const docId = /^syno:document:([^:]+)$/.exec(ref)?.[1];
          if (!docId) return { type: "paragraph", text: ref };
          return { type: "paragraph", content: [{ type: "text" as const, text: ref,
            marks: [{ type: "link", attrs: { href: "/p/" + encodeURIComponent(docId) } }] }] };
        }),
      ],
    }, ctx, c, { memoryId: memory.id, revision: Number(memory.revision) });
    return { node, memoryId: memory.id };
  },
});
