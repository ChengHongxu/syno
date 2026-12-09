/**
 * @syno/sdk — Zero-dependency TypeScript client for Syno's governed Operation API.
 *
 * Targets Node 22+ and modern browsers using standard Fetch / AbortController APIs.
 */

export type FetchLike = typeof globalThis.fetch;

export type TokenProvider = string | (() => string | Promise<string>);

export interface TokenRefreshContext {
  status: number;
  attempt: number;
  currentToken: string;
  opName?: string;
}

export interface SynoClientOptions {
  /** Syno server base URL, e.g. "https://syno.example.com" */
  baseUrl: string;
  /** Personal Access Token (PAT), short-lived syno_oat_ token, or async provider */
  token: TokenProvider;
  /** Custom Fetch implementation (defaults to globalThis.fetch) */
  fetch?: FetchLike;
  /** Maximum retries on 429/502/503/504 or transient network errors (default: 2) */
  maxRetries?: number;
  /** Base backoff delay in ms for exponential retries (default: 250) */
  retryBaseDelayMs?: number;
  /** Default per-request timeout in ms (default: 30000) */
  timeoutMs?: number;
  /** Optional callback invoked once on 401 Unauthorized to supply a refreshed token */
  onTokenRefresh?: (
    ctx: TokenRefreshContext,
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** Optional default x-syno-session header attached to every callOp request */
  defaultSessionId?: string;
  /** Optional extra headers merged into every HTTP request */
  headers?: Record<string, string>;
}

export interface CallOpOptions {
  signal?: AbortSignal;
  sessionId?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface SynoApiErrorOptions {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  opName?: string;
  retryAfterMs?: number;
}

export class SynoApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly opName?: string;
  readonly retryAfterMs?: number;

  constructor(opts: SynoApiErrorOptions) {
    super(opts.message);
    this.name = "SynoApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.details = opts.details ?? null;
    if (opts.opName !== undefined) this.opName = opts.opName;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(this, SynoApiError);
    }
  }
}

/* ----------------------------- Domain Types ----------------------------- */

export type EpistemicTier =
  | "verified"
  | "reviewed"
  | "human_draft"
  | "agent_unreviewed"
  | "stale";

export type MinTrustTier = "any" | "human_or_reviewed" | "reviewed" | "verified";

export interface SynoNodeView {
  id: string;
  type: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  props: Record<string, unknown>;
  reviewState: string;
  epistemicTier?: EpistemicTier;
  staleReason?: string | null;
  taintedByNodeId?: string | null;
  verifiedAt?: string | null;
  reviewDueAt?: string | null;
  excerpt?: string;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

export interface SynoInlineNode {
  type: string;
  text?: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  attrs?: Record<string, unknown>;
}

export interface SynoBlock {
  id: string;
  type: string;
  content: SynoInlineNode[];
  props: Record<string, unknown>;
  author: string;
  children: string[];
  lastEdit?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

export interface SynoBlockTree {
  version: number;
  root: string[];
  blocks: Record<string, SynoBlock>;
}

export interface SynoInputBlock {
  id?: string;
  type: string;
  text?: string;
  content?: SynoInlineNode[];
  props?: Record<string, unknown>;
  children?: SynoInputBlock[];
}

export type SynoBlockPatch =
  | {
      op: "insert";
      parentId?: string | null;
      afterId?: string | null;
      block: SynoInputBlock;
    }
  | {
      op: "update";
      blockId: string;
      text?: string;
      content?: SynoInlineNode[];
      props?: Record<string, unknown>;
      expectedText?: string;
    }
  | {
      op: "delete";
      blockId: string;
    }
  | {
      op: "move";
      blockId: string;
      parentId?: string | null;
      afterId?: string | null;
    }
  | Record<string, unknown>;

export interface BlockDiff {
  added: string[];
  removed: string[];
  changed: string[];
  before: number;
  after: number;
}

export interface SearchOptions {
  limit?: number;
  spaceId?: string;
  mode?: "hybrid" | "keyword" | "semantic";
  minTrustTier?: MinTrustTier;
}

export interface SearchHit {
  nodeId: string;
  title: string;
  spaceId: string;
  updatedAt: string;
  snippet: string;
  blockId: string | null;
  matchIn: "title" | "body";
  matchSource?: "keyword" | "semantic" | "hybrid";
  epistemicTier?: EpistemicTier;
  reviewState?: string;
  staleReason?: string | null;
  matchedHeadingPath?: string | null;
}

export interface SearchResult {
  hits: SearchHit[];
  engine?: string;
}

export interface GetNodeResult {
  node: SynoNodeView;
  doc: SynoBlockTree | null;
  text: string;
}

export interface PatchBlocksResult {
  node: SynoNodeView;
  diff: BlockDiff;
  changeId: string;
}

export interface SearchAndPatchOptions extends SearchOptions, CallOpOptions {
  /** Whether to attach node.updatedAt as expectedUpdatedAt when available (default: true) */
  useOptimisticLock?: boolean;
}

export type SearchAndPatchTransformer = (
  doc: GetNodeResult,
  hit: SearchHit,
) =>
  | SynoBlockPatch[]
  | null
  | undefined
  | Promise<SynoBlockPatch[] | null | undefined>;

export interface SearchAndPatchItemResult {
  nodeId: string;
  title: string;
  patchCount: number;
  changeId?: string;
  result: PatchBlocksResult;
}

export interface SearchAndPatchResult {
  query: string;
  matched: number;
  patched: SearchAndPatchItemResult[];
  skipped: string[];
}

export interface NodePropFilter {
  key: string;
  op: "eq" | "neq" | "contains" | "exists" | "gt" | "lt";
  value?: unknown;
}

export interface QueryNodesInput {
  spaceIds?: string[];
  types?: string[];
  reviewStates?: string[];
  tag?: string;
  propFilters?: NodePropFilter[];
  updatedAfter?: string;
  updatedBefore?: string;
  linkedToNodeId?: string;
  text?: string;
  sortBy?: "updatedAt" | "createdAt" | "title";
  sortDir?: "asc" | "desc";
  limit?: number;
  cursor?: string;
  [key: string]: unknown;
}

export interface QueryNodeItem {
  id: string;
  spaceId: string;
  spaceName: string;
  parentId: string | null;
  type: string;
  title: string;
  props: Record<string, unknown>;
  reviewState: string;
  epistemicTier: EpistemicTier;
  updatedAt: string;
  createdAt: string;
  excerpt: string;
}

export interface QueryNodesResult {
  items: QueryNodeItem[];
  total: number;
  nextCursor: string | null;
}

export interface PackContextInput {
  query?: string;
  nodeId?: string;
  spaceId?: string;
  tokenBudget?: number;
  minTrustTier?: MinTrustTier;
  includeGuidelines?: boolean;
}

export interface PackContextGuideline {
  id: string;
  spaceId: string;
  title: string;
  ruleText: string;
}

export interface PackContextItem {
  nodeId: string;
  title: string;
  spaceId: string;
  source: "seed" | "neighbor" | "search";
  epistemicTier: EpistemicTier;
  reviewState: string;
  staleReason: string | null;
  provenanceCount: number;
  content: string;
  estimatedTokens: number;
}

export interface PackContextResult {
  guidelines: PackContextGuideline[];
  items: PackContextItem[];
  estimatedTokens: number;
  truncatedCount: number;
}

export type AgentTaskStatus =
  | "queued"
  | "running"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface DispatchTaskInput {
  agentId: string;
  instruction: string;
  title?: string;
  nodeId?: string;
  spaceId?: string;
  parentTaskId?: string;
  scopeRelation?: "viewer" | "commenter" | "editor";
}

export interface DispatchTaskResult {
  taskId: string;
  changeId: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  nodeId: string | null;
  spaceId: string | null;
  delegationDepth: number;
  status: AgentTaskStatus;
  matchedWebhooks: number;
}

export interface AgentTaskView {
  id: string;
  assigneeAgentId: string;
  assigneeName: string;
  assigneeHandle: string;
  delegatedByPrincipalId: string;
  delegatedByName: string;
  invokerHumanId: string | null;
  delegationDepth: number;
  parentTaskId: string | null;
  nodeId: string | null;
  spaceId: string | null;
  title: string;
  instructions: string;
  scopeGrant: Record<string, unknown> | null;
  status: AgentTaskStatus;
  progressPercent: number | null;
  progressMessage: string | null;
  sessionId: string | null;
  resultSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListTasksInput {
  assigneeAgentId?: string;
  mine?: boolean;
  status?: AgentTaskStatus;
  nodeId?: string;
  spaceId?: string;
  parentTaskId?: string;
  limit?: number;
}

export interface UpdateTaskInput {
  taskId: string;
  status?: AgentTaskStatus;
  progressPercent?: number | null;
  progressMessage?: string | null;
  sessionId?: string | null;
  resultSummary?: string | null;
}

export interface SessionView {
  id: string;
  principalId: string;
  title: string;
  status: "open" | "closed" | "reverted" | "failed";
  errorMessage: string | null;
  failedOp: string | null;
  targetNodeId: string | null;
  acknowledgedAt: string | null;
  startedAt: string;
  closedAt: string | null;
}

export interface AgentTokenExchangeOptions {
  agentId?: string;
  ttlSeconds?: number;
  resource?: string;
  scope?: string;
  actByPrincipalId?: string | null;
}

export interface AgentTokenExchangeResult {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  expires_at: string;
  credential_id: string;
  agent_id: string;
  resource: string;
  scope: string;
  act_by: string | null;
}

export interface PaginatePage<TItem> {
  items: TItem[];
  nextCursor?: string | Record<string, unknown> | null;
}

/* ----------------------------- Helpers ----------------------------- */

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1000), MAX_RETRY_DELAY_MS);
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return Math.min(Math.max(0, delta), MAX_RETRY_DELAY_MS);
  }
  return undefined;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Request aborted"),
      );
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractErrorEnvelope(body: unknown, status: number): {
  code: string;
  message: string;
  details: unknown;
} {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const errObj =
      record["error"] && typeof record["error"] === "object" && !Array.isArray(record["error"])
        ? (record["error"] as Record<string, unknown>)
        : record;
    const code =
      typeof errObj["code"] === "string" && errObj["code"].trim()
        ? errObj["code"].trim()
        : `http_${status}`;
    const message =
      typeof errObj["message"] === "string" && errObj["message"].trim()
        ? errObj["message"].trim()
        : `Syno API request failed with status ${status}`;
    const details = errObj["details"] ?? null;
    return { code, message, details };
  }
  if (typeof body === "string" && body.trim()) {
    return {
      code: `http_${status}`,
      message: body.trim().slice(0, 500),
      details: null,
    };
  }
  return {
    code: `http_${status}`,
    message: `Syno API request failed with status ${status}`,
    details: null,
  };
}

function defaultExtractPage<TItem>(res: unknown): PaginatePage<TItem> {
  if (!res || typeof res !== "object" || Array.isArray(res)) {
    return { items: [], nextCursor: null };
  }
  const obj = res as Record<string, unknown>;
  const candidateKeys = ["items", "nodes", "records", "tasks", "changes", "proposals", "sessions", "hits"];
  let items: TItem[] = [];
  for (const key of candidateKeys) {
    if (Array.isArray(obj[key])) {
      items = obj[key] as TItem[];
      break;
    }
  }
  const rawCursor = obj["nextCursor"];
  const nextCursor =
    typeof rawCursor === "string"
      ? rawCursor || null
      : rawCursor && typeof rawCursor === "object" && !Array.isArray(rawCursor)
        ? (rawCursor as Record<string, unknown>)
        : null;
  return { items, nextCursor };
}

/* ----------------------------- Client Class ----------------------------- */

export class SynoClient {
  readonly baseUrl: string;
  private tokenProvider: TokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly onTokenRefresh?: SynoClientOptions["onTokenRefresh"];
  private readonly defaultSessionId?: string;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: SynoClientOptions) {
    if (!options.baseUrl || !options.baseUrl.trim()) {
      throw new Error("SynoClient requires a non-empty baseUrl");
    }
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
    this.tokenProvider = options.token;
    const resolvedFetch = options.fetch ?? globalThis.fetch;
    if (typeof resolvedFetch !== "function") {
      throw new Error("SynoClient requires a Fetch implementation (Node 22+ or custom fetch option)");
    }
    this.fetchImpl = resolvedFetch;
    this.maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 2));
    this.retryBaseDelayMs = Math.max(0, Math.trunc(options.retryBaseDelayMs ?? 250));
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? 30_000));
    this.onTokenRefresh = options.onTokenRefresh;
    this.defaultSessionId = options.defaultSessionId;
    this.extraHeaders = { ...(options.headers ?? {}) };
  }

  /** Creates a lightweight clone bound to a default Agent session ID. */
  withDefaultSession(sessionId: string): SynoClient {
    return new SynoClient({
      baseUrl: this.baseUrl,
      token: () => this.resolveToken(),
      fetch: this.fetchImpl,
      maxRetries: this.maxRetries,
      retryBaseDelayMs: this.retryBaseDelayMs,
      timeoutMs: this.timeoutMs,
      onTokenRefresh: this.onTokenRefresh,
      defaultSessionId: sessionId,
      headers: this.extraHeaders,
    });
  }

  private async resolveToken(): Promise<string> {
    if (typeof this.tokenProvider === "function") {
      return (await this.tokenProvider()) ?? "";
    }
    return this.tokenProvider ?? "";
  }

  private async requestJson<TOutput>(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    opts: {
      opName?: string;
      signal?: AbortSignal;
      sessionId?: string;
      timeoutMs?: number;
      headers?: Record<string, string>;
      requireAuth?: boolean;
    } = {},
  ): Promise<TOutput> {
    const url = `${this.baseUrl}${path}`;
    const timeoutMs = Math.max(1, Math.trunc(opts.timeoutMs ?? this.timeoutMs));
    const effectiveSessionId = opts.sessionId ?? this.defaultSessionId;

    let tokenRefreshed = false;
    let attempt = 0;

    while (true) {
      const token = await this.resolveToken();
      const headers: Record<string, string> = {
        accept: "application/json",
        ...this.extraHeaders,
        ...(opts.headers ?? {}),
      };
      if (method === "POST") {
        headers["content-type"] = "application/json";
      }
      if (token && opts.requireAuth !== false) {
        headers["authorization"] = `Bearer ${token}`;
      }
      if (effectiveSessionId) {
        headers["x-syno-session"] = effectiveSessionId;
      }

      const controller = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => {
        controller.abort(opts.signal?.reason);
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          controller.abort(opts.signal.reason);
        } else {
          opts.signal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onExternalAbort);

        if (opts.signal?.aborted) {
          throw err;
        }
        if (timedOut) {
          if (attempt < this.maxRetries) {
            const delay = Math.min(this.retryBaseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
            attempt++;
            await sleepWithSignal(delay, opts.signal);
            continue;
          }
          throw new SynoApiError({
            status: 408,
            code: "timeout",
            message: `Syno request timed out after ${timeoutMs}ms`,
            opName: opts.opName,
          });
        }
        if (attempt < this.maxRetries) {
          const delay = Math.min(this.retryBaseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
          attempt++;
          await sleepWithSignal(delay, opts.signal);
          continue;
        }
        throw new SynoApiError({
          status: 0,
          code: "network_error",
          message: err instanceof Error ? err.message : String(err),
          details: err,
          opName: opts.opName,
        });
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onExternalAbort);
      }

      if (res.status === 401 && !tokenRefreshed && this.onTokenRefresh) {
        tokenRefreshed = true;
        const nextToken = await this.onTokenRefresh({
          status: res.status,
          attempt,
          currentToken: token,
          opName: opts.opName,
        });
        if (typeof nextToken === "string" && nextToken.trim()) {
          if (typeof this.tokenProvider === "string") {
            this.tokenProvider = nextToken.trim();
          }
          continue;
        }
      }

      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));

      if (RETRYABLE_STATUSES.has(res.status) && attempt < this.maxRetries) {
        // Consume body quietly if present to avoid leaking connections
        await res.text().catch(() => "");
        const backoff = Math.min(this.retryBaseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
        const delayMs = retryAfterMs !== undefined ? retryAfterMs : backoff;
        attempt++;
        await sleepWithSignal(delayMs, opts.signal);
        continue;
      }

      const contentType = res.headers.get("content-type") ?? "";
      let parsed: unknown = null;
      if (res.status !== 204) {
        const rawText = await res.text();
        if (rawText) {
          if (contentType.includes("application/json") || rawText.trim().startsWith("{") || rawText.trim().startsWith("[")) {
            try {
              parsed = JSON.parse(rawText);
            } catch {
              parsed = rawText;
            }
          } else {
            parsed = rawText;
          }
        }
      }

      if (!res.ok) {
        const { code, message, details } = extractErrorEnvelope(parsed, res.status);
        throw new SynoApiError({
          status: res.status,
          code,
          message,
          details,
          opName: opts.opName,
          retryAfterMs,
        });
      }

      return parsed as TOutput;
    }
  }

  /** Invoke any governed Syno operation via POST /api/ops/:opName. */
  async callOp<TOutput = unknown>(
    opName: string,
    input: Record<string, unknown> = {},
    opts: CallOpOptions = {},
  ): Promise<TOutput> {
    const cleanOp = opName.trim();
    if (!cleanOp) {
      throw new Error("opName must be a non-empty string");
    }
    return this.requestJson<TOutput>("POST", `/api/ops/${encodeURIComponent(cleanOp)}`, input, {
      ...opts,
      opName: cleanOp,
    });
  }

  /**
   * Cursor-paginated async iterator over any paginated Syno operation.
   * Automatically handles string cursors (`cursor`) and object cursors (`after` on `node.list`).
   */
  async *paginate<TItem>(
    opName: string,
    input: Record<string, unknown> = {},
    extract?: (res: unknown) => PaginatePage<TItem>,
    opts: CallOpOptions = {},
  ): AsyncGenerator<TItem> {
    const extractor = extract ?? defaultExtractPage<TItem>;
    let cursor: string | Record<string, unknown> | null | undefined = undefined;
    const seenCursors = new Set<string>();

    while (true) {
      const pageInput: Record<string, unknown> = { ...input };
      if (cursor !== undefined && cursor !== null) {
        if (opName === "node.list" && typeof cursor === "object") {
          pageInput["after"] = cursor;
        } else {
          pageInput["cursor"] = cursor;
        }
      }

      const response = await this.callOp<unknown>(opName, pageInput, opts);
      const { items, nextCursor } = extractor(response);

      for (const item of items) {
        yield item;
      }

      if (nextCursor === undefined || nextCursor === null || nextCursor === "") {
        break;
      }

      const cursorKey = typeof nextCursor === "string" ? nextCursor : JSON.stringify(nextCursor);
      if (seenCursors.has(cursorKey)) {
        break;
      }
      seenCursors.add(cursorKey);
      cursor = nextCursor;
    }
  }

  /* --------------------- High-Level Workflow Helpers --------------------- */

  async search(
    query: string,
    opts: SearchOptions = {},
    callOpts: CallOpOptions = {},
  ): Promise<SearchResult> {
    return this.callOp<SearchResult>(
      "search",
      {
        query,
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.spaceId !== undefined ? { spaceId: opts.spaceId } : {}),
        ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
        ...(opts.minTrustTier !== undefined ? { minTrustTier: opts.minTrustTier } : {}),
      },
      callOpts,
    );
  }

  async getNode(
    nodeId: string,
    opts: { includeDoc?: boolean } = {},
    callOpts: CallOpOptions = {},
  ): Promise<GetNodeResult> {
    return this.callOp<GetNodeResult>(
      "node.get",
      {
        nodeId,
        includeDoc: opts.includeDoc ?? true,
      },
      callOpts,
    );
  }

  async patchBlocks(
    nodeId: string,
    patches: SynoBlockPatch[],
    rationale?: string,
    opts: { expectedUpdatedAt?: string } & CallOpOptions = {},
  ): Promise<PatchBlocksResult> {
    const { expectedUpdatedAt, ...callOpts } = opts;
    return this.callOp<PatchBlocksResult>(
      "node.patchBlocks",
      {
        nodeId,
        patches,
        ...(rationale !== undefined ? { rationale } : {}),
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      },
      callOpts,
    );
  }

  async setBlocks(
    nodeId: string,
    blocks: SynoInputBlock[],
    rationale?: string,
    opts: { expectedUpdatedAt?: string } & CallOpOptions = {},
  ): Promise<PatchBlocksResult> {
    const { expectedUpdatedAt, ...callOpts } = opts;
    return this.callOp<PatchBlocksResult>(
      "node.setBlocks",
      {
        nodeId,
        blocks,
        ...(rationale !== undefined ? { rationale } : {}),
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      },
      callOpts,
    );
  }

  /**
   * Search matching documents, inspect each document's block tree, compute patches via
   * `transformer`, and apply non-empty patches with rationale & optional optimistic locking.
   */
  async searchAndPatch(
    query: string,
    transformer: SearchAndPatchTransformer,
    rationale: string,
    opts: SearchAndPatchOptions = {},
  ): Promise<SearchAndPatchResult> {
    const {
      limit,
      spaceId,
      mode,
      minTrustTier,
      useOptimisticLock = true,
      ...callOpts
    } = opts;

    const searchRes = await this.search(query, { limit, spaceId, mode, minTrustTier }, callOpts);
    const patched: SearchAndPatchItemResult[] = [];
    const skipped: string[] = [];

    for (const hit of searchRes.hits) {
      const nodeRes = await this.getNode(hit.nodeId, { includeDoc: true }, callOpts);
      const patches = await transformer(nodeRes, hit);
      if (!patches || patches.length === 0) {
        skipped.push(hit.nodeId);
        continue;
      }

      const patchRes = await this.patchBlocks(hit.nodeId, patches, rationale, {
        ...callOpts,
        ...(useOptimisticLock && nodeRes.node?.updatedAt
          ? { expectedUpdatedAt: nodeRes.node.updatedAt }
          : {}),
      });
      patched.push({
        nodeId: hit.nodeId,
        title: nodeRes.node?.title ?? hit.title,
        patchCount: patches.length,
        changeId: patchRes.changeId,
        result: patchRes,
      });
    }

    return {
      query,
      matched: searchRes.hits.length,
      patched,
      skipped,
    };
  }

  async queryNodes(
    filter: QueryNodesInput = {},
    callOpts: CallOpOptions = {},
  ): Promise<QueryNodesResult> {
    return this.callOp<QueryNodesResult>("node.query", filter, callOpts);
  }

  async packContext(
    input: PackContextInput,
    callOpts: CallOpOptions = {},
  ): Promise<PackContextResult> {
    return this.callOp<PackContextResult>(
      "context.pack",
      input as Record<string, unknown>,
      callOpts,
    );
  }

  async dispatchTask(
    input: DispatchTaskInput,
    callOpts: CallOpOptions = {},
  ): Promise<DispatchTaskResult> {
    return this.callOp<DispatchTaskResult>(
      "agent.dispatchTask",
      input as unknown as Record<string, unknown>,
      callOpts,
    );
  }

  async listTasks(
    input: ListTasksInput = {},
    callOpts: CallOpOptions = {},
  ): Promise<{ tasks: AgentTaskView[] }> {
    return this.callOp<{ tasks: AgentTaskView[] }>(
      "agent.listTasks",
      input as Record<string, unknown>,
      callOpts,
    );
  }

  async updateTask(
    input: UpdateTaskInput,
    callOpts: CallOpOptions = {},
  ): Promise<{ task: AgentTaskView }> {
    return this.callOp<{ task: AgentTaskView }>(
      "agent.updateTask",
      input as unknown as Record<string, unknown>,
      callOpts,
    );
  }

  async createSession(
    input: string | { title: string },
    callOpts: CallOpOptions = {},
  ): Promise<{ session: SessionView }> {
    const payload = typeof input === "string" ? { title: input } : input;
    return this.callOp<{ session: SessionView }>("session.create", payload, callOpts);
  }

  async closeSession(
    sessionId: string,
    callOpts: CallOpOptions = {},
  ): Promise<{ session: SessionView }> {
    return this.callOp<{ session: SessionView }>("session.close", { sessionId }, callOpts);
  }

  async failSession(
    sessionId: string,
    errorMessage: string,
    opts: { failedOp?: string; nodeId?: string } = {},
    callOpts: CallOpOptions = {},
  ): Promise<{ session: SessionView }> {
    const trimmed = errorMessage.trim() || "Session failed";
    return this.callOp<{ session: SessionView }>(
      "session.fail",
      {
        sessionId,
        errorMessage: trimmed.slice(0, 2000),
        ...(opts.failedOp !== undefined ? { failedOp: opts.failedOp } : {}),
        ...(opts.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
      },
      callOpts,
    );
  }

  /**
   * Opens an auditable Agent session, invokes `fn(sessionId, scopedClient)`,
   * closes the session on success, or marks the session as `failed` on error before rethrowing.
   */
  async withSession<T>(
    title: string,
    fn: (sessionId: string, scopedClient: SynoClient) => Promise<T>,
    callOpts: CallOpOptions = {},
  ): Promise<T> {
    const { session } = await this.createSession({ title }, callOpts);
    const scoped = this.withDefaultSession(session.id);

    try {
      const result = await fn(session.id, scoped);
      await this.closeSession(session.id, callOpts);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failedOp = err instanceof SynoApiError ? err.opName : undefined;
      try {
        await this.failSession(session.id, message, { failedOp }, callOpts);
      } catch {
        // Preserve original error if reporting session failure itself fails
      }
      throw err;
    }
  }

  /**
   * Exchange a long-lived PAT (or human credential) for a short-lived 15-min `syno_oat_` token
   * via POST /api/auth/agent-token (with optional `actByPrincipalId` delegation).
   */
  async exchangeAgentToken(
    opts: AgentTokenExchangeOptions = {},
    callOpts: { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<AgentTokenExchangeResult> {
    const body: Record<string, unknown> = {};
    if (opts.agentId !== undefined) body["agentId"] = opts.agentId;
    if (opts.ttlSeconds !== undefined) body["ttlSeconds"] = opts.ttlSeconds;
    if (opts.resource !== undefined) body["resource"] = opts.resource;
    if (opts.scope !== undefined) body["scope"] = opts.scope;
    if (opts.actByPrincipalId !== undefined) body["actByPrincipalId"] = opts.actByPrincipalId;

    return this.requestJson<AgentTokenExchangeResult>("POST", "/api/auth/agent-token", body, {
      ...callOpts,
      opName: "auth.exchangeAgentToken",
    });
  }

  /** Fetch the server's OpenAPI 3.1 specification from GET /api/openapi.json. */
  async fetchOpenApi(
    callOpts: { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>("GET", "/api/openapi.json", undefined, {
      ...callOpts,
      requireAuth: false,
      opName: "openapi",
    });
  }
}
