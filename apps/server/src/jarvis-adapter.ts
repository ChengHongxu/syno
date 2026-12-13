import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { withReadClient, withWorkspaceClient, type PrincipalRow, type Scope } from "@syno/db";
import { markdownToInput, treeToMarkdown } from "@syno/editor";
import {
  assertDelegatedAccess, assertScope, ClassificationSchema, effectiveNodeTagsSql, isBlockTree,
  MIN_TRUST_TIERS, RevisionSchema, ScopeSchema, type OpContext, type OperationRegistry,
} from "@syno/operations";
import { AppError, canonicalJson, sha256Hex, ulid } from "@syno/shared";
import type { AuthResult } from "./auth.js";
import type { Config } from "./config.js";
import { allowedJarvisResources, JARVIS_RESOURCE_PATH } from "./oauth.js";
import { createZip } from "./zip.js";

const PREFIX = JARVIS_RESOURCE_PATH;
const EXPORT_OP = "ExportMarkdown";
const CONTROL_BODY_LIMIT = 65536;
const EXPORT_BYTES = 8 * 1024 * 1024;
const EXPORT_TTL = 5 * 60_000;
const identifier = z.string().min(1).max(128).refine((value) => value.trim().length > 0);
const documentRef = z.string().regex(/^syno:document:[A-Za-z0-9_-]{1,128}$/);
const spaceRef = z.string().regex(/^syno:space:[A-Za-z0-9_-]{1,128}$/);
const refId = (ref?: string) => ref?.split(":")[2];
const common = z.object({ request_id: identifier, correlation_id: identifier, scope: ScopeSchema, bot_ref: z.string().optional() });
const mutating = common.extend({ idempotency_key: identifier, rationale: z.string().max(2000).optional() });
const content = { markdown: z.string().optional(), blocks: z.array(z.unknown()).optional() };
const searchInput = common.extend({
  query: z.string().trim().min(1).max(200), space_ref: spaceRef.optional(),
  mode: z.enum(["hybrid", "keyword", "semantic"]).default("hybrid"), min_trust_tier: z.enum(MIN_TRUST_TIERS).default("any"),
  limit: z.number().int().min(1).max(100).default(10), cursor: z.string().max(2048).optional(),
  include_mixed: z.boolean().default(true),
});
const getInput = common.extend({ ref: documentRef, revision: RevisionSchema.optional(), include_markdown: z.boolean().default(false) });
const createInput = mutating.extend({
  ...content, parent_ref: documentRef.optional(), space_ref: spaceRef.optional(), title: z.string().max(500),
  classification: ClassificationSchema.optional(),
}).refine((input) => !(input.markdown !== undefined && input.blocks !== undefined));
const updateInput = mutating.extend({
  ...content, ref: documentRef, expected_version: RevisionSchema, title: z.string().max(500).optional(),
  patches: z.array(z.unknown()).optional(), props: z.record(z.string(), z.unknown()).optional(),
  classification: ClassificationSchema.optional(),
}).refine((input) => [input.markdown, input.blocks, input.patches].filter((value) => value !== undefined).length <= 1);
const deleteInput = mutating.extend({ ref: documentRef, expected_version: RevisionSchema });
const exportInput = mutating.extend({ refs: z.array(documentRef).min(1).max(50), format: z.enum(["markdown", "zip"]).optional() });

type Common = z.infer<typeof common>;
type Mutation = z.infer<typeof mutating>;
type RequestIds = { request_id: string | null; correlation_id: string | null };
type StoredResult = { data?: unknown; error?: ContractErrorData; targets?: string[]; ticket?: ExportTicket };
type ContractErrorData = { code: string; message: string; retryable: boolean; current_version?: number; approval_ref?: string };
type ResolveReq = (req: FastifyRequest, audience?: string | string[]) => Promise<AuthResult | null>;
type Doc = { node: { id: string; title: string; type: string; spaceId: string; scope: Scope; classification: string;
  revision: number; reviewState: string; props: unknown; updatedAt: string }; doc: unknown };
type ManifestEntry = { ref: string; revision: number; sha256: string; path: string; bytes: number };
type ExportTicket = { id: string; epoch: string; scope: Scope; actBy: string | null; expires: number;
  format: "markdown" | "zip"; manifest: ManifestEntry[]; ids: RequestIds };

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
        const current = (error.details as { currentRevision?: number } | undefined)?.currentRevision;
        return new ContractError(409, { code: "conflict", message: error.message, retryable: false,
          ...(current === undefined ? {} : { current_version: current }) });
      }
      case "rate_limited": return contractError(429, "rate_limited", error.message, true);
      case "cancelled": return contractError(503, "unknown_outcome", error.message);
    }
  }
  return contractError(500, "internal", "Internal server error");
}
function matchesScope(scope: Scope, actual: Scope, includeMixed = true) {
  return scope === actual || (includeMixed && scope !== "mixed" && actual === "mixed");
}
function assertDocumentScope(scope: Scope, actual: Scope) {
  if (!matchesScope(scope, actual)) throw new AppError("not_found", "Document not found in requested scope");
}
async function grantEpoch(c: PoolClient, ctx: OpContext) {
  const result = await c.query<{ grant_epoch: string }>("select grant_epoch from workspaces where id = $1", [ctx.principal.workspace_id]);
  return result.rows[0]!.grant_epoch;
}
async function verifyActor(c: PoolClient, ctx: OpContext, botRef?: string) {
  const actors = await c.query<PrincipalRow>("select * from principals where workspace_id = $1 and id = any($2::text[])",
    [ctx.principal.workspace_id, [ctx.principal.id, ctx.actByPrincipal?.id].filter(Boolean)]);
  const principal = actors.rows.find((row) => row.id === ctx.principal.id);
  if (!principal || principal.status !== "active") throw new AppError("unauthorized", "Principal is inactive");
  if (botRef !== undefined && botRef !== "syno:principal:" + principal.id &&
      !(botRef.startsWith("bothub:bot:") && botRef.length > "bothub:bot:".length && botRef === principal.external_ref)) {
    throw new AppError("forbidden", "bot_ref does not match the authenticated principal");
  }
  ctx.principal = principal;
  if (ctx.actByPrincipal) {
    const actBy = actors.rows.find((row) => row.id === ctx.actByPrincipal?.id);
    if (!actBy || actBy.status !== "active") throw new AppError("forbidden", "Delegating principal is inactive");
    ctx.actByPrincipal = actBy;
  }
}
async function checkTarget(c: PoolClient, ctx: OpContext, scope: Scope, id: string, includeDeleted = false, lock = false) {
  const tags = effectiveNodeTagsSql("n");
  // Check visibility before locking or examining a target supplied by the caller.
  await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", { type: "node", id, includeDeleted });
  const result = await c.query<{ scope: Scope; space_id: string; deleted_at: Date | null }>(
    `select ${tags.scope} as scope, n.space_id, n.deleted_at from nodes n
      where n.workspace_id = $1 and n.id = $2 and n.type = 'doc' ${lock ? "for update of n" : ""}`,
    [ctx.principal.workspace_id, id],
  );
  const row = result.rows[0];
  if (!row || (row.deleted_at && !includeDeleted)) throw new AppError("not_found", "Document not found");
  if (lock) await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", { type: "node", id, includeDeleted });
  assertDocumentScope(scope, row.scope);
  return row;
}
async function readDoc(registry: OperationRegistry, c: PoolClient, ctx: OpContext, scope: Scope, id: string): Promise<Doc> {
  const result = await registry.execute("node.get", { nodeId: id }, ctx, (run) => run(c)) as Doc;
  if (result.node.type !== "doc") throw new AppError("not_found", "Document not found");
  assertDocumentScope(scope, result.node.scope);
  return result;
}
function markdown(doc: Doc) { return isBlockTree(doc.doc) ? treeToMarkdown(doc.doc) : ""; }

const cursorSchema = z.object({ ws: z.string(), principal: z.string(), actBy: z.string().nullable(),
  scope: ScopeSchema, queryHash: z.string(), epoch: z.string(), offset: z.number().int().positive(), anchor: z.string() });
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
  throw contractError(409, "cursor_expired", "Search cursor expired");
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
  const { request_id: _request, correlation_id: _correlation, bot_ref: _bot, idempotency_key, ...args } = input;
  const values = [ctx.principal.workspace_id, ctx.principal.id, input.scope, op, idempotency_key];
  const hash = sha256Hex(canonicalJson({ op, ...args }));
  const lock = await c.query<{ locked: boolean }>("select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as locked", [canonicalJson(values)]);
  if (!lock.rows[0]?.locked) throw contractError(409, "conflict", "An identical idempotency key is in progress", true);
  const key = "workspace_id = $1 and principal_id = $2 and scope_key = $3 and op_name = $4 and idempotency_key = $5";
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
    (workspace_id, principal_id, scope_key, op_name, idempotency_key, request_hash, status, expires_at)
    values ($1,$2,$3,$4,$5,$6,'in_progress',now() + interval '7 days')`, [...values, hash]);
  const result = await write();
  if (ctx.signal?.aborted) throw new AppError("cancelled", "Request deadline exceeded");
  await c.query(`update idempotency_records set status = 'completed', response_body = $6::jsonb, http_status = $7 where ${key}`,
    [...values, JSON.stringify(result), result.error ? 409 : 200]);
  return result;
}

export function registerJarvisContractRoutes(
  app: FastifyInstance, cfg: Config, pool: Pool, registry: OperationRegistry, resolveReq: ResolveReq,
  options: Pick<OpContext, "embeddingProvider" | "onExternalDocChange" | "onExternalMetaChange" | "onExternalProposalChange">,
) {
  const secret = process.env.SYNO_JARVIS_CURSOR_SECRET || randomBytes(32);
  const authenticate = async (req: FastifyRequest, signal: AbortSignal): Promise<OpContext> => {
    const auth = await resolveReq(req, allowedJarvisResources(req, cfg));
    if (!auth || auth.authKind === "session") throw new AppError("unauthorized", "Bearer authentication required");
    return { ...options, pool, principal: auth.principal, credentialId: auth.credentialId, actByPrincipal: auth.actByPrincipal,
      sessionId: null, traceId: ulid(), delegationChain: auth.delegationChain, audit: { audited: false }, signal };
  };
  const routeError = (error: unknown, req: FastifyRequest, reply: FastifyReply, ids: RequestIds, signal?: AbortSignal) => {
    const mapped = mapError(error, signal);
    if (mapped.status === 500) req.log.error({ err: error }, "Jarvis contract request failed");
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
        const result = await handler(parsed.data, ctx);
        if (signal.aborted) throw new AppError("cancelled", "Request deadline exceeded");
        if (result.error) return errorResponse(reply, ids, new ContractError(409, result.error));
        return success(reply, ids, result.data);
      } catch (error) { return routeError(error, req, reply, ids, signal); }
    });
  };
  const read = <T>(input: Common, ctx: OpContext, run: (c: PoolClient) => Promise<T>) =>
    withReadClient(pool, ctx.principal.workspace_id, async (c) => {
      await c.query("set local statement_timeout = '9s'");
      await verifyActor(c, ctx, input.bot_ref);
      return run(c);
    });
  const mutate = async (
    name: string, op: string, input: Mutation, args: Record<string, unknown>, ctx: OpContext,
    setup: (c: PoolClient) => Promise<void>, map: (output: unknown) => StoredResult,
  ): Promise<StoredResult> => {
    // Registry side effects run after this wrapper commits both the write and the ledger.
    return await registry.execute(op, args, ctx, (run) => withWorkspaceClient(pool, ctx.principal.workspace_id, async (c) => {
      await c.query("set local statement_timeout = '9s'");
      await verifyActor(c, ctx, input.bot_ref);
      return ledger(c, ctx, input, name, async () => {
        await setup(c);
        await c.query("savepoint jarvis_mutation");
        let output: unknown;
        try {
          output = await run(c);
        } catch (error) {
          const mapped = mapError(error, ctx.signal);
          if (mapped.data.code !== "conflict" || mapped.data.current_version === undefined) throw error;
          await c.query("rollback to savepoint jarvis_mutation");
          return { error: mapped.data, targets: [String(args.nodeId)] };
        }
        const { proposal } = output as { proposal?: { id: string } };
        if (proposal) return { error: { code: "approval_required", message: "Operation requires approval", retryable: false,
          approval_ref: "syno:proposal:" + proposal.id }, targets: args.nodeId ? [String(args.nodeId)] : [] };
        return map(output);
      }, async (stored) => {
        for (const id of stored.targets ?? []) await checkTarget(c, ctx, input.scope, id, name === "DeleteDocument");
        if (!stored.targets?.length) await setup(c);
      });
    })) as StoredResult;
  };

  post("/documents/search", searchInput, (input, ctx) => read(input, ctx, async (c) => {
    const epoch = await grantEpoch(c, ctx);
    const scope = input.scope;
    const spaceId = refId(input.space_ref);
    const queryHash = sha256Hex(canonicalJson({ query: input.query, mode: input.mode, spaceId,
      minTrustTier: input.min_trust_tier, includeMixed: input.include_mixed }));
    const binding = { ws: ctx.principal.workspace_id, principal: ctx.principal.id, actBy: ctx.actByPrincipal?.id ?? null,
      scope, queryHash, epoch };
    let offset = 0;
    let anchor: string | undefined;
    if (input.cursor !== undefined) {
      const parsed = decodeCursor(secret, input.cursor);
      offset = parsed.offset;
      anchor = parsed.anchor;
      const { offset: _offset, anchor: _anchor, ...expected } = parsed;
      if (canonicalJson(binding) !== canonicalJson(expected)) throw contractError(409, "cursor_expired", "Search cursor expired");
    }
    const scopes: Scope[] = [scope];
    if (scope !== "mixed" && input.include_mixed) scopes.push("mixed");
    ctx.documentSearch = { scopes, offset, limit: input.limit };
    const result = await registry.execute("search", { query: input.query, mode: input.mode,
      minTrustTier: input.min_trust_tier, spaceId }, ctx, (run) => run(c)) as {
        hits: Array<{ nodeId: string; blockId: string | null; title: string; snippet: string; scope: Scope;
          classification: string; revision: number; epistemicTier: string; updatedAt: string }>;
        engine?: string; hasMore?: boolean; degraded?: boolean; previousAnchor?: string | null;
      };
    if (anchor !== undefined && result.previousAnchor !== anchor) {
      throw contractError(409, "cursor_expired", "Search results changed");
    }
    const lastHit = result.hits.at(-1);
    return { data: {
      items: result.hits.map((hit) => ({ ref: "syno:document:" + hit.nodeId,
        ...(hit.blockId ? { block_ref: "syno:block:" + hit.blockId } : {}), title: hit.title, snippet: hit.snippet,
        scope: hit.scope, classification: hit.classification, revision: hit.revision, epistemic_tier: hit.epistemicTier,
        source_refs: ["syno:document:" + hit.nodeId], updated_at: hit.updatedAt })),
      next_cursor: result.hasMore && lastHit ? encodeCursor(secret, { ...binding,
        offset: offset + input.limit, anchor: lastHit.nodeId + "@" + lastHit.updatedAt }) : null,
      snapshot_revision: Number(epoch), engine: result.engine, degraded: result.degraded ?? false,
    } };
  }));

  post("/documents/get", getInput, (input, ctx) => read(input, ctx, async (c) => {
    const doc = await readDoc(registry, c, ctx, input.scope, refId(input.ref)!);
    const node = doc.node;
    if (input.revision !== undefined && node.revision !== input.revision) {
      throw new AppError("not_found", "Requested document revision is unavailable");
    }
    return { data: { ref: input.ref, title: node.title, type: node.type, space_ref: "syno:space:" + node.spaceId,
      scope: node.scope, classification: node.classification, revision: node.revision, review_state: node.reviewState,
      blocks: doc.doc, ...(input.include_markdown ? { markdown: markdown(doc) } : {}), props: node.props, updated_at: node.updatedAt } };
  }));

  post("/documents/create", createInput, (input, ctx) => {
    const parentId = refId(input.parent_ref);
    const args = { type: "doc", spaceId: refId(input.space_ref), parentId, scope: input.scope, title: input.title,
      classification: input.classification, rationale: input.rationale,
      blocks: input.markdown === undefined ? input.blocks : markdownToInput(input.markdown) };
    // Resolve a default target before registry input parsing and recheck it in the write transaction.
    const resolveSpace = async () => {
      if (args.spaceId || parentId) return;
      await read(input, ctx, async (c) => {
        const result = await registry.execute("space.list", {}, ctx, (run) => run(c)) as { spaces: Array<{ id: string; defaultScope: Scope }> };
        for (const space of result.spaces.filter((space) => matchesScope(input.scope, space.defaultScope))) {
          try { await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "space", id: space.id }); }
          catch (error) { if (error instanceof AppError && error.code === "forbidden") continue; throw error; }
          args.spaceId = space.id;
          return;
        }
      });

    };
    return resolveSpace().then(() => mutate("CreateDocument", "node.create", input, args, ctx, async (c) => {
      await assertScope(c, ctx.principal, ctx.actByPrincipal, input.scope);
      if (parentId) {
        const parent = await checkTarget(c, ctx, input.scope, parentId, false, true);
        if (args.spaceId && args.spaceId !== parent.space_id) throw new AppError("bad_request", "Parent belongs to another space");
      } else {
        if (!args.spaceId) throw new AppError("not_found", "No writable space for this scope");
        await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", { type: "space", id: args.spaceId });
      }
    }, (output) => {
      const created = output as { node: Doc["node"]; changeId: string };
      return { data: { ref: "syno:document:" + created.node.id, revision: created.node.revision,
        change_ref: "syno:change:" + created.changeId }, targets: [created.node.id] };
    }));
  });

  post("/documents/update", updateInput, (input, ctx) => {
    const nodeId = refId(input.ref)!;
    const args = { nodeId, expectedRevision: input.expected_version, title: input.title, classification: input.classification,
      props: input.props, patches: input.patches, rationale: input.rationale,
      blocks: input.markdown === undefined ? input.blocks : markdownToInput(input.markdown) };
    return mutate("UpdateDocument", "node.updateDocument", input, args, ctx,
      async (c) => { await checkTarget(c, ctx, input.scope, nodeId, false, true); }, (output) => {
        const changed = output as { node: Doc["node"]; changeId: string };
        return { data: { ref: input.ref, revision: changed.node.revision, change_ref: "syno:change:" + changed.changeId }, targets: [nodeId] };
      });
  });

  post("/documents/delete", deleteInput, (input, ctx) => {
    const nodeId = refId(input.ref)!;
    return mutate("DeleteDocument", "node.delete", input, { nodeId, expectedRevision: input.expected_version, rationale: input.rationale }, ctx,
      async (c) => { await checkTarget(c, ctx, input.scope, nodeId, false, true); }, (output) => {
        const deleted = output as { count: number; revision: number };
        return { data: { ref: input.ref, deleted: true, deleted_count: deleted.count, revision: deleted.revision }, targets: [nodeId] };
      });
  });

  const exportFiles = async (c: PoolClient, ctx: OpContext, scope: Scope, refs: string[]) => {
    let total = 0;
    const files: Array<{ entry: ManifestEntry; data: string }> = [];
    for (const ref of refs) {
      const doc = await readDoc(registry, c, ctx, scope, refId(ref)!);
      const data = markdown(doc);
      const bytes = Buffer.byteLength(data);
      total += bytes;
      if (total > EXPORT_BYTES) throw contractError(413, "invalid_argument", "Export exceeds 8 MiB");
      files.push({ entry: { ref, revision: doc.node.revision, sha256: sha256Hex(data), path: doc.node.id + ".md", bytes }, data });
    }
    return files;
  };
  const verifyTicket = async (c: PoolClient, ctx: OpContext, ticket: ExportTicket) => {
    if (ticket.expires <= Date.now()) throw new AppError("not_found", "Export expired");
    if (ticket.epoch !== await grantEpoch(c, ctx) || ticket.actBy !== (ctx.actByPrincipal?.id ?? null)) {
      throw new AppError("forbidden", "Export access changed");
    }
    const files = await exportFiles(c, ctx, ticket.scope, ticket.manifest.map((item) => item.ref));
    if (canonicalJson(files.map(({ entry }) => entry)) !== canonicalJson(ticket.manifest)) {
      throw new AppError("conflict", "Export document revision has changed");
    }
    return files;
  };
  post("/exports/markdown", exportInput, (input, ctx) => withWorkspaceClient(pool, ctx.principal.workspace_id, async (c) => {
    await c.query("set local statement_timeout = '9s'");
    await verifyActor(c, ctx, input.bot_ref);
    return ledger(c, ctx, input, EXPORT_OP, async () => {
      // A consistent export snapshot also applies to the manifest's grant epoch.
      const epoch = await grantEpoch(c, ctx);
      const refs = [...new Set(input.refs)];
      const format = input.format ?? (refs.length === 1 ? "markdown" : "zip");
      if (format === "markdown" && refs.length !== 1) throw new AppError("bad_request", "Multi-document exports require ZIP");
      const files = await exportFiles(c, ctx, input.scope, refs);
      if (epoch !== await grantEpoch(c, ctx)) throw new AppError("forbidden", "Export access changed");
      const ticket = { id: ulid(), epoch, scope: input.scope, actBy: ctx.actByPrincipal?.id ?? null,
        expires: Date.now() + EXPORT_TTL, format, manifest: files.map(({ entry }) => entry), ids: requestIds(input) };
      return { data: { export_ref: "syno:export:" + ticket.id, expires_at: new Date(ticket.expires).toISOString(),
        download_path: PREFIX + "/exports/" + ticket.id + "/download", manifest: ticket.manifest }, ticket };
    }, async (stored) => { await verifyTicket(c, ctx, stored.ticket!); });
  }));

  app.get<{ Params: { exportId: string } }>(PREFIX + "/exports/:exportId/download", async (req, reply) => {
    let ids = requestIds(req.query);
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
    try {
      const ctx = await authenticate(req, signal);
      const bundle = await withReadClient(pool, ctx.principal.workspace_id, async (c) => {
        await c.query("set local statement_timeout = '9s'");
        await verifyActor(c, ctx);
        const stored = await c.query<{ ticket: ExportTicket }>(`select response_body->'ticket' as ticket
          from idempotency_records where workspace_id = $1 and principal_id = $2 and op_name = $3
            and status = 'completed' and response_body->'ticket'->>'id' = $4`,
        [ctx.principal.workspace_id, ctx.principal.id, EXPORT_OP, req.params.exportId]);
        const ticket = stored.rows[0]?.ticket;
        if (!ticket) throw new AppError("not_found", "Export not found");
        ids = { request_id: ids.request_id ?? ticket.ids.request_id, correlation_id: ids.correlation_id ?? ticket.ids.correlation_id };
        const files = await verifyTicket(c, ctx, ticket);
        return { ticket, files };
      });
      if (signal.aborted) throw new AppError("cancelled", "Request deadline exceeded");
      reply.header("cache-control", "no-store");
      if (bundle.ticket.format === "markdown") {
        return reply.type("text/markdown; charset=utf-8").header("content-disposition", 'attachment; filename="document.md"')
          .send(bundle.files[0]!.data);
      }
      return reply.type("application/zip").header("content-disposition", 'attachment; filename="documents.zip"')
        .send(createZip(bundle.files.map(({ entry, data }) => ({ name: entry.path, data }))));
    } catch (error) { return routeError(error, req, reply, ids, signal); }
  });
}
