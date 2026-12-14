import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { withReadClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { markdownToInput, treeToMarkdown } from "@syno/editor";
import {
  assertDelegatedAccess, assertTags, SensitivitySchema, spaceItemAclSql, tagsMatchSql, isBlockTree,
  MIN_TRUST_TIERS, RevisionSchema, TagsSchema, TagMatchSchema, ExternalRefSchema, subjectAllowsTagsSql, type OpContext, type OperationRegistry, type Relation,
  MemoryUpsertSchema, MemoryListSchema, MemoryReviewSchema, MemoryInvalidateSchema, MemoryDeleteSchema,
  assertMemoryMutationAccess, canReadDeletedMemory, memoryView, readVisibleMemory, sourceRefsAreLive,
  accessSubjects, subjectParams, allSubjectsViewNodeSql,
  DOMAIN_EVENT_TYPES, type DomainEventRow, type DomainEventType,
} from "@syno/operations";
import { AppError, canonicalJson, sha256Hex, ulid } from "@syno/shared";
import type { AuthResult } from "./auth.js";
import type { Config } from "./config.js";
import { allowedV1Resources, V1_RESOURCE_PATH } from "./oauth.js";
import { createZip } from "./zip.js";

const PREFIX = V1_RESOURCE_PATH;
const EXPORT_OP = "ExportMarkdown";
const MEMORY_EXPORT_OP = "ExportMemory";
const CONTROL_BODY_LIMIT = 65536;
const EXPORT_BYTES = 8 * 1024 * 1024;
const EXPORT_TTL = 5 * 60_000;
const identifier = z.string().min(1).max(128).refine((value) => value.trim().length > 0);
const documentRef = z.string().regex(/^syno:document:[A-Za-z0-9_-]{1,128}$/);
const spaceRef = z.string().regex(/^syno:space:[A-Za-z0-9_-]{1,128}$/);
const refId = (ref?: string) => ref?.split(":")[2];
const common = z.object({ request_id: identifier, correlation_id: identifier, tags: TagsSchema.optional(), tag_match: TagMatchSchema.optional(), sensitivity: SensitivitySchema.optional(), actor_ref: ExternalRefSchema.optional() });
const mutating = common.extend({ idempotency_key: identifier, rationale: z.string().max(2000).optional() });
const content = { markdown: z.string().optional(), blocks: z.array(z.unknown()).optional() };
const searchInput = common.extend({
  query: z.string().trim().min(1).max(200), space_ref: spaceRef.optional(),
  mode: z.enum(["hybrid", "keyword", "semantic"]).default("hybrid"), min_trust_tier: z.enum(MIN_TRUST_TIERS).default("any"),
  limit: z.number().int().min(1).max(100).default(10), cursor: z.string().max(2048).optional(),
});
const getInput = common.extend({ ref: documentRef, revision: RevisionSchema.optional(), include_markdown: z.boolean().default(false) });
const createInput = mutating.extend({
  ...content, parent_ref: documentRef.optional(), space_ref: spaceRef.optional(), title: z.string().max(500),
  sensitivity: SensitivitySchema.optional(),
}).refine((input) => !(input.markdown !== undefined && input.blocks !== undefined));
const updateInput = mutating.extend({
  ...content, ref: documentRef, expected_version: RevisionSchema, title: z.string().max(500).optional(),
  patches: z.array(z.unknown()).optional(), props: z.record(z.string(), z.unknown()).optional(),
  sensitivity: SensitivitySchema.optional(),
}).refine((input) => [input.markdown, input.blocks, input.patches].filter((value) => value !== undefined).length <= 1);
const deleteInput = mutating.extend({ ref: documentRef, expected_version: RevisionSchema, permanent: z.boolean().default(false) });
const exportInput = mutating.extend({ refs: z.array(documentRef).min(1).max(50), format: z.enum(["markdown", "zip"]).optional() });

type Common = z.infer<typeof common>;
type Mutation = z.infer<typeof mutating>;
type ItemFilter = Pick<Common, "tags" | "tag_match" | "sensitivity">;
type RequestIds = { request_id: string | null; correlation_id: string | null };
type StoredResult = { data?: unknown; error?: ContractErrorData; targets?: string[]; creationSpaceId?: string; ticket?: ExportTicket };
type ContractErrorData = { code: string; message: string; retryable: boolean; current_version?: number; approval_ref?: string;
  conflictingMemoryIds?: string[] };
type ResolveReq = (req: FastifyRequest, audience?: string | string[]) => Promise<AuthResult | null>;
type Doc = { node: { id: string; title: string; type: string; spaceId: string; tags: string[]; sensitivity: string;
  revision: number; reviewState: string; props: unknown; updatedAt: string }; doc: unknown };
type ManifestEntry = { ref: string; revision: number; sha256: string; path: string; bytes: number };
type ExportTicket = { id: string; epoch: string; filter?: ItemFilter; actBy: string | null; expires: number;
  format: "markdown" | "zip" | "json"; manifest: ManifestEntry[]; ids: RequestIds };

class ContractError extends Error {
  constructor(readonly status: number, readonly data: ContractErrorData) { super(data.message); }
}
function contractError(status: number, code: string, message: string, retryable = false) {
  return new ContractError(status, { code, message, retryable });
}
function requestIds(body: unknown): RequestIds {
  const value = body as Partial<Common> | undefined;
  const request = identifier.safeParse(value?.request_id);
  const correlation = identifier.safeParse(value?.correlation_id);
  return { request_id: request.success ? request.data : null, correlation_id: correlation.success ? correlation.data : null };
}
function errorResponse(reply: FastifyReply, ids: RequestIds, error: ContractError) {
  return reply.header("cache-control", "no-store").code(error.status).send({ schema_version: "1.0", ...ids, error: { ...error.data, ...ids } });
}
function success(reply: FastifyReply, ids: RequestIds, data: unknown) {
  return reply.header("cache-control", "no-store").send({ schema_version: "1.0", ...ids, status: "succeeded", data });
}
function mapError(error: unknown, signal?: AbortSignal): ContractError {
  if (error instanceof ContractError) return error;
  const pgCode = (error as { code?: string } | null)?.code;
  if (signal?.aborted || pgCode === "57014") return contractError(504, "timeout", "Request deadline exceeded", true);
  if (pgCode === "23505") return contractError(409, "conflict", "Resource already exists");
  if (error instanceof AppError) {
    switch (error.code) {
      case "bad_request": return contractError(400, "invalid_argument", error.message);
      case "unauthorized": return contractError(401, "unauthenticated", "Bearer authentication required");
      case "forbidden": return contractError(403, "forbidden", "Permission denied");
      case "not_found": return contractError(404, "not_found", "Resource not found");
      case "conflict": {
        const details = error.details as { currentRevision?: number; conflictingMemoryIds?: string[] } | undefined;
        const current = details?.currentRevision;
        return new ContractError(409, { code: "conflict", message: error.message, retryable: false,
          ...(details?.conflictingMemoryIds ? { conflictingMemoryIds: details.conflictingMemoryIds } : {}),
          ...(current === undefined ? {} : { current_version: current }) });
      }
      case "rate_limited": return contractError(429, "rate_limited", error.message, true);
      case "cancelled": return contractError(503, "unknown_outcome", error.message);
    }
  }
  return contractError(500, "internal", "Internal server error");
}
const memoryRef = z.string().regex(/^syno:memory:[A-Za-z0-9_-]{1,128}$/);
const principalRef = z.string().regex(/^syno:principal:[A-Za-z0-9_-]{1,128}$/);
const subscriptionRef = z.string().regex(/^syno:subscription:[A-Za-z0-9_-]{1,128}$/);
const deletionRef = z.string().regex(/^syno:deletion:[A-Za-z0-9_-]{1,128}$/);
const memoryEdits = {
  content: MemoryReviewSchema.shape.content,
  visibility: MemoryReviewSchema.shape.visibility,
  sensitivity: SensitivitySchema.optional(),
  semantic_key: MemoryReviewSchema.shape.semanticKey,
  valid_from: MemoryReviewSchema.shape.validFrom,
  valid_to: MemoryReviewSchema.shape.validTo,
  space_ref: spaceRef.nullish(),
};
const upsertBody = z.object({ ...memoryEdits, memory_ref: memoryRef.optional(), kind: MemoryUpsertSchema.shape.kind,
  content: MemoryUpsertSchema.shape.content, owner_ref: principalRef.optional(), bot_principal_ref: principalRef.optional(),
  evidence_kind: MemoryUpsertSchema.shape.evidenceKind, source_refs: MemoryUpsertSchema.shape.sourceRefs,
  confidence: MemoryUpsertSchema.shape.confidence, expected_version: MemoryUpsertSchema.shape.expectedRevision });
const memoryUpsertInput = z.union([
  mutating.extend({ schema_version: z.literal("1.0"), type: z.literal("syno.upsert_memory"),
    sensitivity: SensitivitySchema.optional(), data: upsertBody.extend({ status: z.literal("candidate").optional() }) })
    .transform(({ schema_version: _version, type: _type, data: { status: _status, ...data }, ...outer }) => ({
      ...outer, ...data, sensitivity: data.sensitivity ?? outer.sensitivity,
    })),
  mutating.extend(upsertBody.shape),
]);
const memoryListInput = common.extend({ status: MemoryListSchema.shape.status, kind: MemoryListSchema.shape.kind,
  as_of: MemoryListSchema.shape.asOf, limit: MemoryListSchema.shape.limit,
  semantic_key: MemoryListSchema.shape.semanticKey, space_ref: spaceRef.optional(), cursor: MemoryListSchema.shape.cursor });
const memoryTargetInput = mutating.extend({ memory_ref: memoryRef, expected_version: RevisionSchema });
const memoryReviewInput = memoryTargetInput.extend({ ...memoryEdits, decision: MemoryReviewSchema.shape.decision,
  reason: MemoryReviewSchema.shape.reason, bot_principal_ref: principalRef.nullish(),
  supersede_conflicts: z.boolean().optional(), supersede_memory_refs: z.array(memoryRef).max(100).optional(),
  supersedeConflicts: z.boolean().optional(), supersedeMemoryIds: MemoryReviewSchema.shape.supersedeMemoryIds });
const memoryInvalidateInput = memoryTargetInput.extend({ reason: MemoryInvalidateSchema.shape.reason,
  superseded_by_memory_ref: memoryRef.optional(), valid_to: MemoryInvalidateSchema.shape.validTo });
const memoryDeleteInput = memoryTargetInput.extend({ reason: MemoryDeleteSchema.shape.reason });
const memoryExportInput = mutating.extend({ refs: z.array(memoryRef).min(1).max(50), format: z.enum(["json", "markdown", "zip"]).default("json") });

const eventType = z.enum(DOMAIN_EVENT_TYPES);
const eventInput = common.extend({ subscription_ref: subscriptionRef, cursor: z.string().max(2048).optional(),
  limit: z.number().int().min(1).max(100).default(20) });
const subscribeInput = mutating.extend({ name: identifier, tag_filter: TagsSchema.nullable().optional(),
  types: z.array(eventType).min(1).max(DOMAIN_EVENT_TYPES.length).optional() });
const ackInput = mutating.extend({ subscription_ref: subscriptionRef, cursor: eventInput.shape.cursor, event_id: identifier.optional() })
  .refine((input) => input.cursor !== undefined || input.event_id !== undefined);
const replayInput = eventInput.extend({ from_seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  after_event_id: identifier.optional() }).refine((input) => [input.cursor, input.from_seq, input.after_event_id]
    .filter((value) => value !== undefined).length <= 1);
const receiptInput = common.extend({ deletion_ref: deletionRef });

type Subscription = { id: string; tag_filter: string[] | null; tag_match: "any" | "all"; types: DomainEventType[] | null;
  acked_seq: string; grant_epoch: string; cursor_version: string };

function memoryEditArgs(input: z.infer<typeof memoryReviewInput> | z.infer<typeof memoryUpsertInput>) {
  return { content: input.content, visibility: input.visibility, sensitivity: input.sensitivity,
    semanticKey: input.semantic_key, validFrom: input.valid_from, validTo: input.valid_to,
    spaceId: input.space_ref === null ? null : refId(input.space_ref) };
}

function memoryContractItem(item: ReturnType<typeof memoryView>) {
  return { memory_ref: "syno:memory:" + item.memoryId, kind: item.kind, tags: item.tags, visibility: item.visibility,
    sensitivity: item.sensitivity, content: item.content, source_refs: item.sourceRefs, revision: item.revision,
    status: item.status, owner_ref: "syno:principal:" + item.ownerPrincipalId,
    bot_principal_ref: item.botPrincipalId ? "syno:principal:" + item.botPrincipalId : null,
    space_ref: item.spaceId ? "syno:space:" + item.spaceId : null, semantic_key: item.semanticKey,
    evidence_kind: item.evidenceKind, confidence: item.confidence, valid_from: item.validFrom, valid_to: item.validTo,
    updated_at: item.updatedAt };
}

type EventAccess = Pick<DomainEventRow, "type" | "resource_kind" | "resource_id" | "tags" | "sensitivity" | "space_id" | "revision" | "data" | "source_refs">;

async function documentTombstoneAllows(c: PoolClient, ctx: OpContext, event: EventAccess, relation: Relation) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const access = spaceItemAclSql(subjectParams(subjects, 5), relation, "d.space_id", "d.workspace_id", "d.tags");
  const { rowCount } = await c.query(`select 1 from deleted_resources d where d.workspace_id = $1
    and d.resource_kind = 'document' and d.resource_id = $2 and d.deletion_ref = $3 and d.deleted_revision = $4
    and ${access}`, [ctx.principal.workspace_id, event.resource_id, event.data.deletion_ref, event.revision, ...subjects]);
  return Boolean(rowCount);
}

async function canReadEvent(c: PoolClient, ctx: OpContext, event: EventAccess) {
  try {
    if (event.type === "syno.resource.deleted") {
      if (event.resource_kind === "memory") return await canReadDeletedMemory(c, ctx, event.resource_id, event.data.deletion_ref);
      const { rows: [node] } = await c.query<{ deleted_at: Date | null; revision: string }>(
        "select deleted_at, revision from nodes where workspace_id = $1 and id = $2", [ctx.principal.workspace_id, event.resource_id]);
      if (!node) return await documentTombstoneAllows(c, ctx, event, "viewer");
      if (!node.deleted_at || node.revision !== event.revision) return false;
      await assertTags(c, ctx.principal, ctx.actByPrincipal, event.tags);
      await checkTarget(c, ctx, event.resource_id, { includeDeleted: true });
      return true;
    }
    await assertTags(c, ctx.principal, ctx.actByPrincipal, event.tags);
    if (event.resource_kind === "memory") {
      await readVisibleMemory(c, ctx, event.resource_id, Number(event.revision));
      return true;
    }
    await checkTarget(c, ctx, event.resource_id);
    return await sourceRefsAreLive(c, ctx, event.source_refs);
  } catch (error) {
    if (error instanceof AppError && (error.code === "forbidden" || error.code === "not_found")) return false;
    throw error;
  }
}

function eventEnvelope(event: DomainEventRow) {
  return { schema_version: "1.0", event_id: event.event_id, type: event.type, source: "syno", subject: event.subject_ref,
    occurred_at: event.occurred_at.toISOString(), recorded_at: event.recorded_at.toISOString(), revision: Number(event.revision),
    correlation_id: event.correlation_id, tags: event.tags, sensitivity: event.sensitivity, data: event.data,
    source_refs: event.source_refs };
}

async function matchesItem(c: PoolClient, item: { tags: string[]; sensitivity: string }, filter?: ItemFilter) {
  if (filter?.sensitivity !== undefined && item.sensitivity !== filter.sensitivity) return false;
  if (!filter?.tags?.length) return true;
  const { rows: [match] } = await c.query<{ matches: boolean }>(`select ${tagsMatchSql("$1", "$2", "$3")} as matches`,
    [item.tags, filter.tags, filter.tag_match ?? "all"]);
  return match!.matches;
}

async function grantEpoch(c: PoolClient, ctx: OpContext) {
  const result = await c.query<{ grant_epoch: string }>("select grant_epoch from workspaces where id = $1", [ctx.principal.workspace_id]);
  return result.rows[0]!.grant_epoch;
}
async function verifyActor(c: PoolClient, ctx: OpContext, actorRef?: string) {
  const actors = await c.query<PrincipalRow>("select * from principals where workspace_id = $1 and id = any($2::text[])",
    [ctx.principal.workspace_id, [ctx.principal.id, ctx.actByPrincipal?.id].filter(Boolean)]);
  const principal = actors.rows.find((row) => row.id === ctx.principal.id);
  if (!principal || principal.status !== "active") throw new AppError("unauthorized", "Principal is inactive");
  if (actorRef !== undefined && actorRef !== "syno:principal:" + principal.id &&
      actorRef !== principal.external_ref) {
    throw new AppError("forbidden", "actor_ref does not match the authenticated principal");
  }
  ctx.principal = principal;
  if (ctx.actByPrincipal) {
    const actBy = actors.rows.find((row) => row.id === ctx.actByPrincipal?.id);
    if (!actBy || actBy.status !== "active") throw new AppError("forbidden", "Delegating principal is inactive");
    ctx.actByPrincipal = actBy;
  }
}
async function checkTarget(c: PoolClient, ctx: OpContext, id: string,
  { relation = "viewer", includeDeleted = false, lock = false }:
    { relation?: Relation; includeDeleted?: boolean; lock?: boolean } = {}) {
  const target = { type: "node" as const, id, includeDeleted };
  await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, relation, target);
  const { rows: [row] } = await c.query<{ space_id: string; deleted_at: Date | null }>(
    `select n.space_id, n.deleted_at from nodes n where n.workspace_id = $1 and n.id = $2 and n.type = 'doc'
      ${lock ? "for update of n" : ""}`, [ctx.principal.workspace_id, id],
  );
  if (!row || (row.deleted_at && !includeDeleted)) throw new AppError("not_found", "Document not found");
  if (lock) await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, relation, target);
  return row;
}
async function readDoc(registry: OperationRegistry, c: PoolClient, ctx: OpContext, id: string, filter?: ItemFilter): Promise<Doc> {
  const result = await registry.execute("node.get", { nodeId: id }, ctx, (run) => run(c)) as Doc;
  if (result.node.type !== "doc") throw new AppError("not_found", "Document not found");
  if (!await matchesItem(c, result.node, filter)) {
    throw new AppError("not_found", "Document not found");
  }
  return result;
}
function markdown(doc: Doc) { return isBlockTree(doc.doc) ? treeToMarkdown(doc.doc) : ""; }

const cursorSchema = z.object({ ws: z.string(), principal: z.string(), actBy: z.string().nullable(),
  queryHash: z.string(), epoch: z.string(), offset: z.number().int().positive(), anchor: z.string() });
function decodeCursor(secret: Buffer | string, raw: string) {
  const parts = raw.split(".");
  const [payload, signature] = parts;
  if (parts.length === 2 && payload && signature) {
    const expected = createHmac("sha256", secret).update(payload).digest();
    const actual = Buffer.from(signature, "base64url");
    if (expected.length === actual.length && timingSafeEqual(expected, actual) && actual.toString("base64url") === signature) {
      try { return cursorSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString())); } catch { /* malformed cursor */ }
    }
  }
  throw contractError(409, "cursor_expired", "Cursor expired");
}
function encodeCursor(secret: Buffer | string, data: z.infer<typeof cursorSchema>) {
  const body = Buffer.from(JSON.stringify(data)).toString("base64url");
  return body + "." + createHmac("sha256", secret).update(body).digest("base64url");
}

type LedgerRow = { status: string; request_hash: string; http_status: number; response_body: StoredResult; stale: boolean };
async function ledger(
  c: PoolClient, ctx: OpContext, input: Mutation, op: string,
  write: () => Promise<StoredResult>, replay: (stored: StoredResult) => Promise<void>,
): Promise<StoredResult> {
  const { request_id: _request, correlation_id: _correlation, actor_ref: _actor, idempotency_key, ...args } = input;
  const values = [ctx.principal.workspace_id, ctx.principal.id, ctx.actByPrincipal?.id ?? "", op, idempotency_key];
  const hashArgs: Record<string, unknown> = args;
  if (op === "DeleteDocument" && hashArgs.permanent === false) delete hashArgs.permanent;
  const hash = sha256Hex(canonicalJson({ op, ...hashArgs }));
  const lock = await c.query<{ locked: boolean }>("select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked", [canonicalJson(values)]);
  if (!lock.rows[0]?.locked) throw contractError(409, "conflict", "An identical idempotency key is in progress", true);
  const key = "workspace_id = $1 and principal_id = $2 and context_key = $3 and op_name = $4 and idempotency_key = $5";
  await c.query(`delete from idempotency_records where ${key} and expires_at <= now()`, values);
  const previous = (await c.query<LedgerRow>(
    `select *, created_at < now() - interval '30 seconds' as stale from idempotency_records where ${key}`, values,
  )).rows[0];
  if (previous) {
    if (previous.request_hash !== hash) throw contractError(409, "conflict", "Idempotency key was used with a different payload");
    if (previous.status !== "completed") throw contractError(409, previous.stale ? "unknown_outcome" : "conflict", "Request is in progress", !previous.stale);
    await replay(previous.response_body);
    return previous.response_body;
  }
  await c.query(`insert into idempotency_records
    (workspace_id, principal_id, context_key, op_name, idempotency_key, request_hash, status, expires_at)
    values ($1,$2,$3,$4,$5,$6,'in_progress',now() + interval '7 days')`, [...values, hash]);
  const result = await write();
  if (ctx.signal?.aborted) throw new AppError("cancelled", "Request deadline exceeded");
  await c.query(`update idempotency_records set status = 'completed', response_body = $6::jsonb, http_status = $7 where ${key}`,
    [...values, JSON.stringify(result), result.error ? 409 : 200]);
  return result;
}

export function registerV1ApiRoutes(
  app: FastifyInstance, cfg: Config, pool: Pool, registry: OperationRegistry, resolveReq: ResolveReq,
  options: Pick<OpContext, "embeddingProvider" | "onExternalDocChange" | "onExternalMetaChange" | "onExternalProposalChange">,
) {
  const secret = process.env.SYNO_CURSOR_SECRET || randomBytes(32);
  const authenticate = async (req: FastifyRequest, signal: AbortSignal): Promise<OpContext> => {
    const auth = await resolveReq(req, allowedV1Resources(req, cfg));
    if (!auth || auth.authKind === "session") throw new AppError("unauthorized", "Bearer authentication required");
    return { ...options, pool, principal: auth.principal, credentialId: auth.credentialId, actByPrincipal: auth.actByPrincipal,
      sessionId: null, traceId: ulid(), delegationChain: auth.delegationChain, audit: { audited: false }, signal };
  };
  const routeError = (error: unknown, req: FastifyRequest, reply: FastifyReply, ids: RequestIds, signal?: AbortSignal) => {
    const mapped = mapError(error, signal);
    if (mapped.status === 500) req.log.error({ err: error }, "V1 contract request failed");
    return errorResponse(reply, ids, mapped);
  };
  const post = <T extends Common>(path: string, schema: z.ZodType<T>, handler: (input: T, ctx: OpContext) => Promise<StoredResult>) => {
    app.post(PREFIX + path, { bodyLimit: CONTROL_BODY_LIMIT, errorHandler(error, req, reply) {
      const status = (error as { statusCode?: number }).statusCode ?? 400;
      return errorResponse(reply, requestIds(req.body), contractError(status, "invalid_argument", "Invalid request body"));
    } }, async (req, reply) => {
      const ids = requestIds(req.body);
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
      try {
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) throw new AppError("bad_request", "Invalid contract request");
        const ctx = await authenticate(req, signal);
        ctx.traceId = parsed.data.request_id;
        ctx.requestId = parsed.data.request_id;
        ctx.correlationId = parsed.data.correlation_id;
        const result = await handler(parsed.data, ctx);
        if (signal.aborted) throw new AppError("cancelled", "Request deadline exceeded");
        if (result.error) return errorResponse(reply, ids, new ContractError(409, result.error));
        return success(reply, ids, result.data);
      } catch (error) { return routeError(error, req, reply, ids, signal); }
    });
  };
  const transaction = <T>(mode: "read" | "write", ctx: OpContext, actorRef: string | undefined,
    run: (c: PoolClient) => Promise<T>) =>
    (mode === "read" ? withReadClient : withWorkspaceClient)(pool, ctx.principal.workspace_id, async (c) => {
      await c.query("set local statement_timeout = '9s'");
      await verifyActor(c, ctx, actorRef);
      return run(c);
    });
  const read = <T>(input: Common, ctx: OpContext, run: (c: PoolClient) => Promise<T>) => transaction("read", ctx, input.actor_ref, run);
  const write = <T>(input: Common, ctx: OpContext, run: (c: PoolClient) => Promise<T>) => transaction("write", ctx, input.actor_ref, run);
  const mutate = async (
    name: string, op: string, input: Mutation, args: Record<string, unknown>, ctx: OpContext,
    setup: (c: PoolClient) => Promise<void>, map: (output: unknown) => StoredResult,
    reverify?: (c: PoolClient, stored: StoredResult) => Promise<void>,
  ): Promise<StoredResult> => {
    // Registry side effects run after this wrapper commits both the write and the ledger.
    return await registry.execute(op, args, ctx, (run) => write(input, ctx, async (c) => {
      return ledger(c, ctx, input, name, async () => {
        await setup(c);
        await c.query("savepoint v1_mutation");
        let output: unknown;
        try {
          output = await run(c);
        } catch (error) {
          const mapped = mapError(error, ctx.signal);
          if (mapped.data.code !== "conflict" || mapped.data.current_version === undefined) throw error;
          await c.query("rollback to savepoint v1_mutation");
          const id = args.nodeId ?? args.memoryId;
          return { error: mapped.data, targets: id ? [String(id)] : [] };
        }
        const { proposal } = output as { proposal?: { id: string } };
        if (proposal) return { error: { code: "approval_required", message: "Operation requires approval", retryable: false,
          approval_ref: "syno:proposal:" + proposal.id }, targets: args.nodeId ? [String(args.nodeId)] : [] };
        return map(output);
      }, async (stored) => {
        if (reverify) return reverify(c, stored);
        await setup(c);
      });
    })) as StoredResult;
  };

  post("/tags/list", common.extend({ query: z.string().optional(), space_ref: spaceRef.optional(),
    include_memories: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() }),
  (input, ctx) => read(input, ctx, async (c) => ({ data: await registry.execute("tag.list", {
    query: input.query, spaceId: refId(input.space_ref), includeMemories: input.include_memories, limit: input.limit,
  }, ctx, (run) => run(c)) })));

  post("/memories/get", common.extend({ memory_ref: memoryRef, revision: RevisionSchema.optional() }),
    (input, ctx) => read(input, ctx, async (c) => {
      const row = await readVisibleMemory(c, ctx, refId(input.memory_ref)!, input.revision, input.tags, input.tag_match);
      if (input.sensitivity !== undefined && row.sensitivity !== input.sensitivity) throw new AppError("not_found", "Memory is unavailable");
      return { data: memoryContractItem(memoryView(row)) };
    }));

  post("/documents/search", searchInput, (input, ctx) => read(input, ctx, async (c) => {
    const epoch = await grantEpoch(c, ctx);
    const spaceId = refId(input.space_ref);
    const queryHash = sha256Hex(canonicalJson({ query: input.query, mode: input.mode, spaceId,
      minTrustTier: input.min_trust_tier, tags: input.tags, tagMatch: input.tag_match, sensitivity: input.sensitivity }));
    const binding = { ws: ctx.principal.workspace_id, principal: ctx.principal.id, actBy: ctx.actByPrincipal?.id ?? null,
      queryHash, epoch };
    let offset = 0;
    let anchor: string | undefined;
    if (input.cursor !== undefined) {
      const parsed = decodeCursor(secret, input.cursor);
      offset = parsed.offset;
      anchor = parsed.anchor;
      const { offset: _offset, anchor: _anchor, ...expected } = parsed;
      if (canonicalJson(binding) !== canonicalJson(expected)) throw contractError(409, "cursor_expired", "Search cursor expired");
    }
    ctx.documentSearch = { offset, limit: input.limit };
    const result = await registry.execute("search", { query: input.query, mode: input.mode,
      minTrustTier: input.min_trust_tier, spaceId, tags: input.tags, tagMatch: input.tag_match, sensitivity: input.sensitivity }, ctx, (run) => run(c)) as {
        hits: Array<{ nodeId: string; blockId: string | null; title: string; snippet: string; tags: string[];
          sensitivity: string; revision: number; epistemicTier: string; updatedAt: string }>;
        engine?: string; hasMore?: boolean; degraded?: boolean; previousAnchor?: string | null;
      };
    if (anchor !== undefined && result.previousAnchor !== anchor) {
      throw contractError(409, "cursor_expired", "Search results changed");
    }
    const lastHit = result.hits.at(-1);
    return { data: {
      items: result.hits.map((hit) => ({ ref: "syno:document:" + hit.nodeId,
        ...(hit.blockId ? { block_ref: "syno:block:" + hit.blockId } : {}), title: hit.title, snippet: hit.snippet,
        tags: hit.tags, sensitivity: hit.sensitivity, revision: hit.revision, epistemic_tier: hit.epistemicTier,
        source_refs: ["syno:document:" + hit.nodeId], updated_at: hit.updatedAt })),
      next_cursor: result.hasMore && lastHit ? encodeCursor(secret, { ...binding,
        offset: offset + input.limit, anchor: lastHit.nodeId + "@" + lastHit.updatedAt }) : null,
      snapshot_revision: Number(epoch), engine: result.engine, degraded: result.degraded ?? false,
    } };
  }));

  post("/documents/get", getInput, (input, ctx) => read(input, ctx, async (c) => {
    const doc = await readDoc(registry, c, ctx, refId(input.ref)!, input);
    const node = doc.node;
    if (input.revision !== undefined && node.revision !== input.revision) {
      throw new AppError("not_found", "Requested document revision is unavailable");
    }
    return { data: { ref: input.ref, title: node.title, type: node.type, space_ref: "syno:space:" + node.spaceId,
      tags: node.tags, sensitivity: node.sensitivity, revision: node.revision, review_state: node.reviewState,
      blocks: doc.doc, ...(input.include_markdown ? { markdown: markdown(doc) } : {}), props: node.props, updated_at: node.updatedAt } };
  }));

  post("/documents/create", createInput, (input, ctx) => {
    const parentId = refId(input.parent_ref);
    const args = { type: "doc", spaceId: refId(input.space_ref), parentId, tags: input.tags, title: input.title,
      sensitivity: input.sensitivity, rationale: input.rationale,
      blocks: input.markdown === undefined ? input.blocks : markdownToInput(input.markdown) };
    // Resolve a default target before registry input parsing and recheck it in the write transaction.
    const resolveSpace = async () => {
      if (args.spaceId || parentId) return;
      await read(input, ctx, async (c) => {
        const result = await registry.execute("space.list", {}, ctx, (run) => run(c)) as { spaces: Array<{ id: string; defaultTags: string[] }> };
        for (const space of result.spaces) {
          try { await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "space", id: space.id, useResultingTags: true });
            await assertTags(c, ctx.principal, ctx.actByPrincipal, [...(input.tags ?? []), ...space.defaultTags]); }
          catch (error) { if (error instanceof AppError && error.code === "forbidden") continue; throw error; }
          args.spaceId = space.id;
          return;
        }
      });

    };
    const checkDestination = async (c: PoolClient, spaceId: string | undefined, lock: boolean) => {
      if (parentId) {
        const parent = await checkTarget(c, ctx, parentId, { relation: "editor", lock });
        if (spaceId && spaceId !== parent.space_id) throw new AppError("bad_request", "Parent belongs to another space");
      } else {
        if (!spaceId) throw new AppError("not_found", "No writable space");
        await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "space", id: spaceId, useResultingTags: true });
      }
    };
    return resolveSpace().then(() => mutate("CreateDocument", "node.create", input, args, ctx,
      (c) => checkDestination(c, args.spaceId, true), (output) => {
        const created = output as { node: Doc["node"]; changeId: string };
        return { data: { ref: "syno:document:" + created.node.id, revision: created.node.revision,
          change_ref: "syno:change:" + created.changeId }, targets: [created.node.id], creationSpaceId: args.spaceId };
      }, async (c, stored) => {
        const id = stored.targets?.[0];
        const doc = id ? await checkTarget(c, ctx, id, { relation: "editor" }) : undefined;
        await checkDestination(c, parentId ? refId(input.space_ref) : stored.creationSpaceId ?? doc?.space_id ?? args.spaceId, false);
      }));
  });

  post("/documents/update", updateInput, (input, ctx) => {
    const nodeId = refId(input.ref)!;
    const args = { nodeId, expectedRevision: input.expected_version, title: input.title, tags: input.tags, sensitivity: input.sensitivity,
      props: input.props, patches: input.patches, rationale: input.rationale,
      blocks: input.markdown === undefined ? input.blocks : markdownToInput(input.markdown) };
    return mutate("UpdateDocument", "node.updateDocument", input, args, ctx,
      async (c) => { await checkTarget(c, ctx, nodeId, { relation: "editor", lock: true }); }, (output) => {
        const changed = output as { node: Doc["node"]; changeId: string };
        return { data: { ref: input.ref, revision: changed.node.revision, change_ref: "syno:change:" + changed.changeId }, targets: [nodeId] };
      });
  });

  post("/documents/delete", deleteInput, (input, ctx) => {
    const nodeId = refId(input.ref)!;
    return mutate("DeleteDocument", "node.delete", input, { nodeId, expectedRevision: input.expected_version,
      permanent: input.permanent, rationale: input.rationale }, ctx,
    async (c) => { await checkTarget(c, ctx, nodeId, { relation: "editor", includeDeleted: input.permanent, lock: true }); }, (output) => {
      const deleted = output as { count: number; revision: number; deletionRef?: string };
      return { data: { ref: input.ref, deleted: true, deleted_count: deleted.count, revision: deleted.revision,
        ...(deleted.deletionRef ? { deletion_ref: deleted.deletionRef } : {}) }, targets: [nodeId] };
    }, async (c, stored) => {
      if (!input.permanent || stored.error) { await checkTarget(c, ctx, nodeId, { relation: "editor", includeDeleted: true }); return; }
      const event = (await c.query<DomainEventRow>(`select * from domain_events where workspace_id = $1
        and subject_ref = $2 and data->>'deletion_ref' = $3`,
      [ctx.principal.workspace_id, input.ref, (stored.data as { deletion_ref: string }).deletion_ref])).rows[0];
      if (!event || !await documentTombstoneAllows(c, ctx, event, "editor")) {
        throw new AppError("forbidden", "Document deletion is unavailable");
      }
    });
  });

  const cursorBinding = async (c: PoolClient, ctx: OpContext, query: unknown) => ({
    ws: ctx.principal.workspace_id, principal: ctx.principal.id, actBy: ctx.actByPrincipal?.id ?? null,
    queryHash: sha256Hex(canonicalJson(query)), epoch: await grantEpoch(c, ctx),
  });
  type CursorBinding = Awaited<ReturnType<typeof cursorBinding>>;
  const cursorPosition = (binding: CursorBinding, raw: string) => {
    const { offset: _offset, anchor, ...expected } = decodeCursor(secret, raw);
    if (canonicalJson(binding) !== canonicalJson(expected)) throw contractError(409, "cursor_expired", "Cursor expired");
    return anchor;
  };
  const cursorAt = (binding: CursorBinding, anchor: string) => encodeCursor(secret, { ...binding, offset: 1, anchor });

  const memoryWrite = (name: string, operation: "upsert" | "review" | "invalidate" | "delete", input: Mutation,
    args: Record<string, unknown>, ctx: OpContext) =>
    mutate(name, "memory." + operation, input, args, ctx, async () => {}, (output) => {
      const result = output as { memoryId: string; status: string; revision: number; eventId?: string; deletionRef?: string };
      return { targets: [result.memoryId], data: { memory_ref: "syno:memory:" + result.memoryId, status: result.status,
        revision: result.revision, ...(result.eventId ? { event_id: result.eventId } : {}),
        ...(result.deletionRef ? { deletion_ref: result.deletionRef } : {}) } };
    }, async (c, stored) => {
      for (const id of stored.targets ?? []) {
        await assertMemoryMutationAccess(c, ctx, id, operation,
          operation === "upsert" && args.expectedRevision === 0);
      }
    });

  post("/memories/upsert", memoryUpsertInput, (input, ctx) => {
    const botPrincipalId = refId(input.bot_principal_ref);
    return memoryWrite("UpsertMemory", "upsert", input, { ...memoryEditArgs(input), memoryId: refId(input.memory_ref),
      kind: input.kind, tags: input.tags, content: input.content, ownerPrincipalId: refId(input.owner_ref), botPrincipalId,
      evidenceKind: input.evidence_kind, sourceRefs: input.source_refs, confidence: input.confidence,
      expectedRevision: input.expected_version, rationale: input.rationale }, ctx);
  });

  post("/memories/list", memoryListInput, (input, ctx) => read(input, ctx, async (c) => {
    const filters = { tags: input.tags, tagMatch: input.tag_match, sensitivity: input.sensitivity, status: input.status, kind: input.kind,
      asOf: input.as_of, semanticKey: input.semantic_key, spaceId: refId(input.space_ref) };
    const binding = await cursorBinding(c, ctx, { operation: "ListMemory", ...filters });
    const cursor = input.cursor === undefined ? undefined : cursorPosition(binding, input.cursor);
    const result = await registry.execute("memory.list", { ...filters, limit: input.limit, cursor }, ctx, (run) => run(c)) as {
      memories: ReturnType<typeof memoryView>[]; nextCursor: string | null;
    };
    return { data: { items: result.memories.map(memoryContractItem), next_cursor: result.nextCursor
      ? cursorAt(binding, result.nextCursor) : null } };
  }));

  post("/memories/review", memoryReviewInput, (input, ctx) => memoryWrite("ReviewMemory", "review", input, {
    ...memoryEditArgs(input), tags: input.tags, memoryId: refId(input.memory_ref), expectedRevision: input.expected_version,
    decision: input.decision, reason: input.reason, botPrincipalId: input.bot_principal_ref === null ? null : refId(input.bot_principal_ref),
    supersedeConflicts: input.supersede_conflicts ?? input.supersedeConflicts,
    supersedeMemoryIds: input.supersede_memory_refs?.map((ref) => refId(ref)!) ?? input.supersedeMemoryIds,
  }, ctx));
  post("/memories/invalidate", memoryInvalidateInput, (input, ctx) => memoryWrite("InvalidateMemory", "invalidate", input, {
    memoryId: refId(input.memory_ref), expectedRevision: input.expected_version, reason: input.reason,
    supersededByMemoryId: refId(input.superseded_by_memory_ref), validTo: input.valid_to,
  }, ctx));
  post("/memories/delete", memoryDeleteInput, (input, ctx) => memoryWrite("DeleteMemory", "delete", input, {
    memoryId: refId(input.memory_ref), expectedRevision: input.expected_version, reason: input.reason,
  }, ctx));

  const loadSubscription = async (c: PoolClient, ctx: OpContext, ref: string, lock = false) => {
    const row = (await c.query<Subscription>(`select * from event_subscriptions where workspace_id = $1
      and id = $2 and principal_id = $3 and act_by_principal_id is not distinct from $4 ${lock ? "for update" : ""}`,
      [ctx.principal.workspace_id, refId(ref), ctx.principal.id, ctx.actByPrincipal?.id ?? null])).rows[0];
    if (!row) throw new AppError("not_found", "Subscription is unavailable");
    return row;
  };
  const subscriptionBinding = async (c: PoolClient, ctx: OpContext, input: ItemFilter, sub: Subscription) => {
    const binding = await cursorBinding(c, ctx, { operation: "ReadEvents", subscription: sub.id, version: sub.cursor_version,
      ...subscriptionFilter(sub, input) });
    if (binding.epoch !== sub.grant_epoch) throw contractError(409, "cursor_expired", "Subscription grant epoch changed");
    return binding;
  };
  function subscriptionFilter(sub: Subscription, input?: ItemFilter): ItemFilter {
    return { tags: input?.tags ?? sub.tag_filter ?? undefined, tag_match: input?.tag_match ?? sub.tag_match,
      sensitivity: input?.sensitivity };
  }
  const subscriptionAllows = async (c: PoolClient, sub: Subscription, event: EventAccess, input?: ItemFilter) =>
    (!sub.types || sub.types.includes(event.type)) && await matchesItem(c, event, subscriptionFilter(sub)) &&
    (!input || await matchesItem(c, event, subscriptionFilter(sub, input)));
  const selectEvents = (c: PoolClient, ctx: OpContext, sub: Subscription, input: ItemFilter, start: string, limit: number, end?: string) => {
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const filter = subscriptionFilter(sub, input);
    const viewers = subjectParams(subjects, 11);
    return c.query<DomainEventRow>(`select e.* from domain_events e where e.workspace_id = $1 and e.seq > $2::bigint
      and ${tagsMatchSql("e.tags", "$3", "$7")} and ($4::text[] is null or e.type = any($4))
      and ($5::bigint is null or e.seq <= $5)
      and ${tagsMatchSql("e.tags", "$8", "$9")} and ($10::text is null or e.sensitivity = $10)
      and (e.type <> 'syno.document.updated' or exists (select 1 from nodes n where n.workspace_id = e.workspace_id
        and n.id = e.resource_id and n.deleted_at is null and (${allSubjectsViewNodeSql(viewers, "n")})))
      order by e.seq limit $6`, [ctx.principal.workspace_id, start, sub.tag_filter, sub.types, end ?? null, limit,
      sub.tag_match, filter.tags ?? null, filter.tag_match, filter.sensitivity ?? null, ...subjects]);
  };
  const readEvents = async (c: PoolClient, ctx: OpContext, sub: Subscription, input: Common, start: string, limit: number) => {
    const events = [];
    let last = start;
    while (events.length < limit) {
      const batch = (await selectEvents(c, ctx, sub, input, last, 100)).rows;
      for (const event of batch) {
        last = event.seq;
        if (await canReadEvent(c, ctx, event)) events.push(eventEnvelope(event));
        if (events.length === limit) break;
      }
      if (batch.length < 100) break;
    }
    return { events, last };
  };
  const eventById = async (c: PoolClient, ctx: OpContext, id: string) => {
    const event = (await c.query<DomainEventRow>("select * from domain_events where workspace_id = $1 and event_id = $2",
      [ctx.principal.workspace_id, id])).rows[0];
    if (!event) throw new AppError("not_found", "Event is unavailable");
    return event;
  };

  post("/events/subscribe", subscribeInput, (input, ctx) => write(input, ctx, async (c) => {
    const filter = input.tag_filter === undefined ? input.tags ?? null : input.tag_filter;
    const match = input.tag_match ?? "any";
    const types = input.types ? [...new Set(input.types)].sort() : null;
    return ledger(c, ctx, input, "SubscribeChanges", async () => {
      const epoch = await grantEpoch(c, ctx);
      const sub = (await c.query<Subscription>(`insert into event_subscriptions (id, workspace_id, principal_id, act_by_principal_id,
          name, tag_filter, tag_match, types, grant_epoch) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        on conflict (workspace_id, principal_id, (coalesce(act_by_principal_id, '')), name) do update set
          tag_filter = excluded.tag_filter, tag_match = excluded.tag_match, types = excluded.types,
          grant_epoch = excluded.grant_epoch, updated_at = now(),
          cursor_version = event_subscriptions.cursor_version + 1,
          acked_seq = case when event_subscriptions.tag_filter is distinct from excluded.tag_filter or
            event_subscriptions.tag_match is distinct from excluded.tag_match or
            event_subscriptions.types is distinct from excluded.types then 0 else event_subscriptions.acked_seq end
        returning *`, [ulid(), ctx.principal.workspace_id, ctx.principal.id, ctx.actByPrincipal?.id ?? null,
        input.name, filter, match, types, epoch])).rows[0]!;
      const binding = await subscriptionBinding(c, ctx, { sensitivity: input.sensitivity }, sub);
      return { data: { subscription_ref: "syno:subscription:" + sub.id, cursor: cursorAt(binding, sub.acked_seq) } };
    }, async (stored) => {
      const data = stored.data as { subscription_ref: string; cursor: string };
      const sub = await loadSubscription(c, ctx, data.subscription_ref);
      cursorPosition(await subscriptionBinding(c, ctx, { sensitivity: input.sensitivity }, sub), data.cursor);
    });
  }));

  post("/events/read", eventInput, (input, ctx) => read(input, ctx, async (c) => {
    const sub = await loadSubscription(c, ctx, input.subscription_ref);
    const binding = await subscriptionBinding(c, ctx, input, sub);
    const start = input.cursor === undefined ? sub.acked_seq : cursorPosition(binding, input.cursor);
    const { events, last } = await readEvents(c, ctx, sub, input, start, input.limit);
    return { data: { events, next_cursor: cursorAt(binding, last) } };
  }));

  post("/events/replay", replayInput, (input, ctx) => read(input, ctx, async (c) => {
    const sub = await loadSubscription(c, ctx, input.subscription_ref);
    const binding = await subscriptionBinding(c, ctx, input, sub);
    let start = String(Math.max(0, (input.from_seq ?? 1) - 1));
    if (input.cursor !== undefined) start = cursorPosition(binding, input.cursor);
    if (input.after_event_id !== undefined) {
      const event = await eventById(c, ctx, input.after_event_id);
      if (!await subscriptionAllows(c, sub, event, input) || !await canReadEvent(c, ctx, event)) {
        throw new AppError("not_found", "Event is unavailable");
      }
      start = event.seq;
    }
    const { events, last } = await readEvents(c, ctx, sub, input, start, input.limit);
    return { data: { events, next_cursor: cursorAt(binding, last) } };
  }));

  post("/events/ack", ackInput, (input, ctx) => write(input, ctx, async (c) => {
    const sub = await loadSubscription(c, ctx, input.subscription_ref, true);
    const binding = await subscriptionBinding(c, ctx, input, sub);
    const cursorEnd = input.cursor === undefined ? undefined : cursorPosition(binding, input.cursor);
    const event = input.event_id === undefined ? undefined : await eventById(c, ctx, input.event_id);
    if (event && (!await subscriptionAllows(c, sub, event, input) || !await canReadEvent(c, ctx, event))) {
      throw new AppError("not_found", "Event is unavailable");
    }
    return ledger(c, ctx, input, "Ack", async () => {
      const end = event?.seq ?? cursorEnd ?? sub.acked_seq;
      let start = sub.acked_seq;
      while (BigInt(start) < BigInt(end)) {
        const batch = (await selectEvents(c, ctx, { ...sub, types: ["syno.resource.deleted"] }, input, start, 100, end)).rows;
        if (!sub.types || sub.types.includes("syno.resource.deleted")) {
          for (const event of batch) {
            if (!await canReadEvent(c, ctx, event)) continue;
            await c.query(`update deleted_resources set consumer_acks = jsonb_set(consumer_acks, array[$3::text], to_jsonb(now()))
              where workspace_id = $1 and deletion_ref = $2 and not (consumer_acks ? $3)`,
              [ctx.principal.workspace_id, event.data.deletion_ref, sub.id]);
          }
        }
        if (batch.length < 100) break;
        start = batch.at(-1)!.seq;
      }
      const updated = (await c.query<{ acked_seq: string }>(`update event_subscriptions set acked_seq = greatest(acked_seq, $2::bigint),
        updated_at = now() where id = $1 returning acked_seq`, [sub.id, end])).rows[0]!;
      return { data: { subscription_ref: input.subscription_ref, acked_seq: Number(updated.acked_seq), cursor: cursorAt(binding, updated.acked_seq) } };
    }, async (stored) => { cursorPosition(binding, (stored.data as { cursor: string }).cursor); });
  }));

  post("/deletions/receipt", receiptInput, (input, ctx) => read(input, ctx, async (c) => {
    const workspaceId = ctx.principal.workspace_id;
    const row = (await c.query<{ resource_ref: string; deleted_revision: string; deleted_at: Date; consumer_acks: Record<string, string>;
      resource_id: string; resource_kind: "document" | "memory"; tags: string[]; sensitivity: DomainEventRow["sensitivity"]; space_id: string | null }>(
      "select * from deleted_resources where workspace_id = $1 and deletion_ref = $2", [workspaceId, input.deletion_ref])).rows[0];
    const storedEvent = (await c.query<DomainEventRow>(`select * from domain_events where workspace_id = $1
      and type = 'syno.resource.deleted' and data->>'deletion_ref' = $2`, [workspaceId, input.deletion_ref])).rows[0];
    const event = storedEvent ?? (row ? {
      type: "syno.resource.deleted" as const, resource_kind: row.resource_kind, resource_id: row.resource_id,
      tags: row.tags, sensitivity: row.sensitivity, space_id: row.space_id, revision: row.deleted_revision,
      data: { deletion_ref: input.deletion_ref }, source_refs: [],
    } : undefined);
    if (!row || !event || !await matchesItem(c, row, input) || !await canReadEvent(c, ctx, event)) {
      throw new AppError("not_found", "Deletion receipt is unavailable");
    }
    const subscriptions = await c.query<Subscription & { principal_id: string; act_by_principal_id: string | null }>(`select s.*
      from event_subscriptions s join principals p on p.id = s.principal_id
      where s.workspace_id = $1 and p.status = 'active' and s.created_at <= $2 order by s.id`, [workspaceId, row.deleted_at]);
    const consumers = [];
    for (const sub of subscriptions.rows) {
      if (!await subscriptionAllows(c, sub, event)) continue;
      const actors = (await c.query<PrincipalRow>("select * from principals where workspace_id = $1 and id = any($2::text[]) and status = 'active'",
        [workspaceId, [sub.principal_id, sub.act_by_principal_id].filter(Boolean)])).rows;
      const principal = actors.find((actor) => actor.id === sub.principal_id);
      const actByPrincipal = actors.find((actor) => actor.id === sub.act_by_principal_id);
      if (!principal || (sub.act_by_principal_id && !actByPrincipal) || !await canReadEvent(c, { ...ctx, principal, actByPrincipal }, event)) continue;
      consumers.push({ subscription_ref: "syno:subscription:" + sub.id, status: row.consumer_acks[sub.id] ? "complete" : "pending",
        acknowledged_at: row.consumer_acks[sub.id] ?? null });
    }
    const count = consumers.filter((consumer) => consumer.status === "complete").length;
    return { data: { deletion_ref: input.deletion_ref, resource_ref: row.resource_ref, revision: Number(row.deleted_revision),
      status: count === consumers.length ? "complete" : count === 0 ? "pending" : "partial", consumers, deleted_at: row.deleted_at.toISOString() } };
  }));

  const exportFiles = async (c: PoolClient, ctx: OpContext, filter: ItemFilter | undefined, refs: string[]) => {
    let total = 0;
    const files: Array<{ entry: ManifestEntry; data: string }> = [];
    for (const ref of refs) {
      const doc = await readDoc(registry, c, ctx, refId(ref)!, filter);
      const data = markdown(doc);
      const bytes = Buffer.byteLength(data);
      total += bytes;
      if (total > EXPORT_BYTES) throw contractError(413, "invalid_argument", "Export exceeds 8 MiB");
      files.push({ entry: { ref, revision: doc.node.revision, sha256: sha256Hex(data), path: doc.node.id + ".md", bytes }, data });
    }
    return files;
  };
  const exportMemories = async (c: PoolClient, ctx: OpContext, filter: ItemFilter | undefined, refs: string[], format: ExportTicket["format"]) => {
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", { type: "workspace", id: ctx.principal.workspace_id, anyScope: true });
    let total = 0;
    const files: Array<{ entry: ManifestEntry; data: string; item: ReturnType<typeof memoryContractItem> }> = [];
    for (const ref of refs) {
      const row = await readVisibleMemory(c, ctx, refId(ref)!, undefined, filter?.tags, filter?.tag_match);
      if (filter?.sensitivity !== undefined && row.sensitivity !== filter.sensitivity) throw new AppError("not_found", "Memory is unavailable");
      const item = memoryContractItem(memoryView(row));
      const data = format === "markdown" ? item.content : JSON.stringify(item);
      const bytes = Buffer.byteLength(data);
      total += bytes;
      if (total > EXPORT_BYTES) throw contractError(413, "invalid_argument", "Export exceeds 8 MiB");
      files.push({ entry: { ref, revision: item.revision, sha256: sha256Hex(data),
        path: row.id + (format === "markdown" ? ".md" : ".json"), bytes }, data, item });
    }
    return files;
  };
  const verifyTicket = async (c: PoolClient, ctx: OpContext, ticket: ExportTicket, op: string) => {
    if (ticket.expires <= Date.now()) throw new AppError("not_found", "Export expired");
    if (ticket.epoch !== await grantEpoch(c, ctx) || ticket.actBy !== (ctx.actByPrincipal?.id ?? null)) {
      throw new AppError("forbidden", "Export access changed");
    }
    const refs = ticket.manifest.map((item) => item.ref);
    const files = op === MEMORY_EXPORT_OP
      ? await exportMemories(c, ctx, ticket.filter, refs, ticket.format)
      : await exportFiles(c, ctx, ticket.filter, refs);
    if (canonicalJson(files.map(({ entry }) => entry)) !== canonicalJson(ticket.manifest)) {
      throw new AppError("conflict", "Export resource revision has changed");
    }
    return files;
  };
  post("/exports/markdown", exportInput, (input, ctx) => write(input, ctx, async (c) => {
    return ledger(c, ctx, input, EXPORT_OP, async () => {
      // A consistent export snapshot also applies to the manifest's grant epoch.
      const epoch = await grantEpoch(c, ctx);
      const refs = [...new Set(input.refs)];
      const format = input.format ?? (refs.length === 1 ? "markdown" : "zip");
      if (format === "markdown" && refs.length !== 1) throw new AppError("bad_request", "Multi-document exports require ZIP");
      const files = await exportFiles(c, ctx, input, refs);
      if (epoch !== await grantEpoch(c, ctx)) throw new AppError("forbidden", "Export access changed");
      const ticket = { id: ulid(), epoch, filter: { tags: input.tags, tag_match: input.tag_match, sensitivity: input.sensitivity }, actBy: ctx.actByPrincipal?.id ?? null,
        expires: Date.now() + EXPORT_TTL, format, manifest: files.map(({ entry }) => entry), ids: requestIds(input) };
      return { data: { export_ref: "syno:export:" + ticket.id, expires_at: new Date(ticket.expires).toISOString(),
        download_path: PREFIX + "/exports/download/" + ticket.id, manifest: ticket.manifest }, ticket };
    }, async (stored) => { await verifyTicket(c, ctx, stored.ticket!, EXPORT_OP); });
  }));

  post("/memories/export", memoryExportInput, (input, ctx) => write(input, ctx, (c) =>
    ledger(c, ctx, input, MEMORY_EXPORT_OP, async () => {
      const epoch = await grantEpoch(c, ctx);
      const refs = [...new Set(input.refs)];
      if (input.format === "markdown" && refs.length !== 1) throw new AppError("bad_request", "Multi-memory exports require JSON or ZIP");
      const files = await exportMemories(c, ctx, input, refs, input.format);
      if (epoch !== await grantEpoch(c, ctx)) throw new AppError("forbidden", "Export access changed");
      const ticket = { id: ulid(), epoch, filter: { tags: input.tags, tag_match: input.tag_match, sensitivity: input.sensitivity }, actBy: ctx.actByPrincipal?.id ?? null, format: input.format,
        expires: Date.now() + EXPORT_TTL, manifest: files.map(({ entry }) => entry), ids: requestIds(input) };
      return { data: { export_ref: "syno:export:" + ticket.id, expires_at: new Date(ticket.expires).toISOString(),
        download_path: PREFIX + "/exports/memories/" + ticket.id + "/download", manifest: ticket.manifest }, ticket };
    }, async (stored) => { await verifyTicket(c, ctx, stored.ticket!, MEMORY_EXPORT_OP); })));

  const registerDownload = (path: string, op: string, filename: string) =>
    app.get<{ Params: { exportId: string } }>(PREFIX + path, async (req, reply) => {
    let ids = requestIds(req.query);
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
    try {
      const ctx = await authenticate(req, signal);
      const bundle = await transaction("read", ctx, undefined, async (c) => {
        const stored = await c.query<{ ticket: ExportTicket }>(`select response_body->'ticket' as ticket
          from idempotency_records where workspace_id = $1 and principal_id = $2 and op_name = $3
            and status = 'completed' and response_body->'ticket'->>'id' = $4`,
        [ctx.principal.workspace_id, ctx.principal.id, op, req.params.exportId]);
        const ticket = stored.rows[0]?.ticket;
        if (!ticket) throw new AppError("not_found", "Export not found");
        ids = { request_id: ids.request_id ?? ticket.ids.request_id, correlation_id: ids.correlation_id ?? ticket.ids.correlation_id };
        const files = await verifyTicket(c, ctx, ticket, op);
        return { ticket, files };
      });
      if (signal.aborted) throw new AppError("cancelled", "Request deadline exceeded");
      reply.header("cache-control", "no-store");
      if (bundle.ticket.format === "markdown") {
        return reply.type("text/markdown; charset=utf-8").header("content-disposition", `attachment; filename="${filename}.md"`)
          .send(bundle.files[0]!.data);
      }
      if (bundle.ticket.format === "json") {
        return reply.type("application/json").header("content-disposition", 'attachment; filename="memories.json"')
          .send({ items: bundle.files.map(({ data }) => JSON.parse(data)) });
      }
      const zipName = op === MEMORY_EXPORT_OP ? "memories" : "documents";
      return reply.type("application/zip").header("content-disposition", `attachment; filename="${zipName}.zip"`)
        .send(createZip(bundle.files.map(({ entry, data }) => ({ name: entry.path, data }))));
    } catch (error) { return routeError(error, req, reply, ids, signal); }
  });
  registerDownload("/exports/download/:exportId", EXPORT_OP, "document");
  registerDownload("/exports/memories/:exportId/download", MEMORY_EXPORT_OP, "memory");
}
