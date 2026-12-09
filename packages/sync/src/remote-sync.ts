/**
 * Authenticated HTTPS/PAT Incremental Local Sync Engine.
 *
 * Replaces raw DATABASE_URL mirrors with a fully governed, HTTPS-only sync engine:
 * 1. Authenticated over HTTPS/PAT via POST /api/ops/* (zero raw Postgres access).
 * 2. Incremental delta sync via `.syno-sync-state.json` (`lastChangeSeq` + per-file sha256/updatedAt)
 *    using `change.list` + `node.list` so unchanged documents skip `node.get` and disk rewrites.
 * 3. Full recursive nested subdirectory discovery for external edits and newly created `.md` files.
 * 4. YAML frontmatter round-trip for BOTH `doc` and `record` nodes, turning local edits/additions
 *    into governed Syno Proposals (`proposal.create` with `node.setBlocks` / `node.updateProps` /
 *    `node.updateTitle` / `record.update` / `node.create` / `record.create`).
 */
import { lstat, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isBlockTree, type BlockTree } from "@syno/blocks";
import { markdownToInput, treeToMarkdown } from "@syno/editor";
import { sha256Hex } from "@syno/shared";
import { assignSpaceDirs, isInsideRoot, safeName } from "./mirror.js";

export const SYNC_STATE_FILENAME = ".syno-sync-state.json";

const SYSTEM_FRONTMATTER_KEYS = new Set(["syno_id", "type", "title", "review_state", "props"]);
const RESERVED_INTERNAL_PROP_KEYS = new Set(["schema", "templates", "_revisionLabel"]);
const RECORD_META_PROP_KEYS = new Set(["pageStyle", "favorite", "icon", "cover", "coverPos"]);
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

/* ============================= Transport ============================= */

export interface RemoteSyncTransport {
  callOp<TOutput = unknown>(
    opName: string,
    input?: Record<string, unknown>,
  ): Promise<TOutput>;
}

export interface HttpSyncTransportOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

export class RemoteSyncHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly opName: string;
  readonly details: unknown;

  constructor(opts: {
    status: number;
    code: string;
    message: string;
    opName: string;
    details?: unknown;
  }) {
    super(opts.message);
    this.name = "RemoteSyncHttpError";
    this.status = opts.status;
    this.code = opts.code;
    this.opName = opts.opName;
    this.details = opts.details ?? null;
  }
}

export function createHttpSyncTransport(opts: HttpSyncTransportOptions): RemoteSyncTransport {
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("Remote sync requires a non-empty baseUrl");
  }
  const token = opts.token.trim();
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Remote sync requires a Fetch implementation (Node 22+)");
  }
  const timeoutMs = Math.max(1000, Math.trunc(opts.timeoutMs ?? 30_000));
  const maxRetries = Math.max(0, Math.trunc(opts.maxRetries ?? 2));
  const retryBaseDelayMs = Math.max(1, Math.trunc(opts.retryBaseDelayMs ?? 250));

  return {
    async callOp<TOutput = unknown>(
      opName: string,
      input: Record<string, unknown> = {},
    ): Promise<TOutput> {
      const url = `${baseUrl}/api/ops/${encodeURIComponent(opName)}`;
      let attempt = 0;

      while (true) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let res: Response;
        try {
          res = await fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(input),
            signal: controller.signal,
          });
        } catch (err) {
          clearTimeout(timer);
          if (attempt < maxRetries) {
            await delay(retryBaseDelayMs * 2 ** attempt);
            attempt++;
            continue;
          }
          throw new RemoteSyncHttpError({
            status: 0,
            code: "network_error",
            message: err instanceof Error ? err.message : String(err),
            opName,
            details: err,
          });
        } finally {
          clearTimeout(timer);
        }

        if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxRetries) {
          const retryAfterHeader = res.headers.get("retry-after");
          const retrySec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
          const waitMs = Number.isFinite(retrySec) && retrySec >= 0
            ? Math.min(retrySec * 1000, 15_000)
            : retryBaseDelayMs * 2 ** attempt;
          await res.text().catch(() => "");
          await delay(waitMs);
          attempt++;
          continue;
        }

        const rawText = await res.text();
        let parsed: unknown = null;
        if (rawText) {
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parsed = rawText;
          }
        }

        if (!res.ok) {
          const errEnvelope =
            parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? ((parsed as Record<string, unknown>)["error"] as Record<string, unknown> | undefined)
              : undefined;
          throw new RemoteSyncHttpError({
            status: res.status,
            code:
              typeof errEnvelope?.["code"] === "string" ? errEnvelope["code"] : `http_${res.status}`,
            message:
              typeof errEnvelope?.["message"] === "string"
                ? errEnvelope["message"]
                : `Operation ${opName} failed with HTTP ${res.status}`,
            opName,
            details: errEnvelope?.["details"] ?? null,
          });
        }

        return parsed as TOutput;
      }
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/* =========================== Remote API Shapes =========================== */

export interface RemoteSpaceView {
  id: string;
  name: string;
  sortKey?: string;
}

export interface RemoteNodeMeta {
  id: string;
  type: string;
  title: string;
  spaceId: string;
  parentId: string | null;
  props: Record<string, unknown>;
  reviewState: string;
  updatedAt: string;
}

export interface RemoteNodeGetResult {
  node: RemoteNodeMeta;
  doc: unknown;
  text?: string;
}

export interface RemoteChangeRecord {
  seq: string;
  id: string;
  op: string;
  nodeId: string | null;
  payload?: Record<string, unknown>;
}

/* ============================= State Schema ============================= */

export interface SyncFileState {
  nodeId: string;
  type: string;
  sha256: string;
  updatedAt: string;
  title?: string;
  parentId?: string | null;
  reviewState?: string;
  bodySha256?: string;
  props?: Record<string, unknown>;
}

export interface SyncDirState {
  nodeId: string;
  type: string;
  title: string;
}

export interface RemoteSyncState {
  version: 1;
  spaceId: string;
  lastChangeSeq: string | null;
  files: Record<string, SyncFileState>;
  dirs?: Record<string, SyncDirState>;
}

/* ========================== YAML Frontmatter ========================== */

export interface FrontmatterMeta {
  syno_id?: string;
  type?: string;
  title?: string;
  review_state?: string;
}

export interface ParsedFrontmatterDocument {
  hasFrontmatter: boolean;
  meta: FrontmatterMeta;
  props: Record<string, unknown>;
  body: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const PLAIN_YAML_STRING_RE = /^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff .\/\-]*$/;
const YAML_RESERVED_LITERALS = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "null",
  "~",
]);

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    const needsQuotes =
      value.length === 0 ||
      value !== value.trim() ||
      YAML_RESERVED_LITERALS.has(lower) ||
      /^[+-]?\d+(\.\d+)?$/.test(value) ||
      value.includes(": ") ||
      value.includes(" #") ||
      value.endsWith(":") ||
      !PLAIN_YAML_STRING_RE.test(value);
    return needsQuotes ? JSON.stringify(value) : value;
  }
  return JSON.stringify(value);
}

function formatYamlKey(key: string): string {
  return /^[A-Za-z0-9_\-\u4e00-\u9fff]+$/.test(key) ? key : JSON.stringify(key);
}

function renderYamlValueLines(key: string, value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  const k = formatYamlKey(key);

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return [`${pad}${k}: []`];
    }
    const lines = [`${pad}${k}:`];
    for (const item of value) {
      if (isPlainObject(item) || Array.isArray(item)) {
        lines.push(`${pad}  - ${JSON.stringify(item)}`);
      } else {
        lines.push(`${pad}  - ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      return [`${pad}${k}: {}`];
    }
    const lines = [`${pad}${k}:`];
    for (const [subKey, subVal] of entries) {
      lines.push(...renderYamlValueLines(subKey, subVal, indent + 2));
    }
    return lines;
  }

  return [`${pad}${k}: ${formatYamlScalar(value)}`];
}

export function extractExportableProps(props: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!isPlainObject(props)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (RESERVED_INTERNAL_PROP_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function serializeFrontmatter(
  meta: FrontmatterMeta,
  props: Record<string, unknown> = {},
): string {
  const lines: string[] = ["---"];

  if (meta.syno_id !== undefined) {
    lines.push(...renderYamlValueLines("syno_id", meta.syno_id, 0));
  }
  if (meta.type !== undefined) {
    lines.push(...renderYamlValueLines("type", meta.type, 0));
  }
  if (meta.title !== undefined) {
    lines.push(...renderYamlValueLines("title", meta.title, 0));
  }
  if (meta.review_state !== undefined && meta.review_state !== "") {
    lines.push(...renderYamlValueLines("review_state", meta.review_state, 0));
  }

  const collidingProps: Record<string, unknown> = {};
  const sortedKeys = Object.keys(props).sort((a, b) => a.localeCompare(b));
  for (const key of sortedKeys) {
    const val = props[key];
    if (val === undefined || RESERVED_INTERNAL_PROP_KEYS.has(key)) continue;
    if (SYSTEM_FRONTMATTER_KEYS.has(key)) {
      collidingProps[key] = val;
    } else {
      lines.push(...renderYamlValueLines(key, val, 0));
    }
  }
  if (Object.keys(collidingProps).length > 0) {
    lines.push(...renderYamlValueLines("props", collidingProps, 0));
  }

  lines.push("---");
  return lines.join("\n") + "\n";
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }

  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        return splitFlowList(inner).map((part) => parseYamlScalar(part));
      }
      return trimmed;
    }
  }

  if (/^[+-]?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) return num;
  }
  if (/^[+-]?\d+\.\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }

  return trimmed;
}

function splitFlowList(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      current += ch;
      escape = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

function unquoteYamlKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function splitYamlKeyValue(line: string): { key: string; rest: string } | null {
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === line.length || line[i + 1] === " " || line[i + 1] === "\t")) {
      const key = unquoteYamlKey(line.slice(0, i));
      const rest = line.slice(i + 1).trim();
      return key ? { key, rest } : null;
    }
  }
  return null;
}

function countIndent(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

function parseYamlBlock(
  lines: string[],
  startIdx: number,
  minIndent: number,
): { value: Record<string, unknown>; nextIdx: number } {
  const out: Record<string, unknown> = {};
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const indent = countIndent(line);
    if (indent < minIndent) break;

    const kv = splitYamlKeyValue(line.slice(indent));
    if (!kv) {
      i++;
      continue;
    }

    if (kv.rest !== "") {
      out[kv.key] = parseYamlScalar(kv.rest);
      i++;
      continue;
    }

    // Look ahead for nested array or object block
    let j = i + 1;
    while (j < lines.length && (!lines[j]!.trim() || lines[j]!.trim().startsWith("#"))) {
      j++;
    }
    if (j >= lines.length || countIndent(lines[j]!) <= indent) {
      out[kv.key] = null;
      i = j;
      continue;
    }

    const childIndent = countIndent(lines[j]!);
    const childTrimmed = lines[j]!.slice(childIndent);
    if (childTrimmed.startsWith("- ") || childTrimmed === "-") {
      const arr: unknown[] = [];
      let k = j;
      while (k < lines.length) {
        const itemLine = lines[k]!;
        const itemTrimmed = itemLine.trim();
        if (!itemTrimmed || itemTrimmed.startsWith("#")) {
          k++;
          continue;
        }
        const itemIndent = countIndent(itemLine);
        if (itemIndent < childIndent) break;
        const content = itemLine.slice(itemIndent);
        if (!content.startsWith("-")) break;
        const afterDash = content.slice(1).trim();
        arr.push(parseYamlScalar(afterDash));
        k++;
      }
      out[kv.key] = arr;
      i = k;
    } else {
      const nested = parseYamlBlock(lines, j, childIndent);
      out[kv.key] = nested.value;
      i = nested.nextIdx;
    }
  }

  return { value: out, nextIdx: i };
}

/**
 * Parses YAML frontmatter from a Markdown file, returning structured metadata,
 * user/record props, and the remaining Markdown body.
 */
export function parseFrontmatter(raw: string): ParsedFrontmatterDocument {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      hasFrontmatter: false,
      meta: {},
      props: {},
      body: normalized,
    };
  }

  const lines = normalized.split("\n");
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) {
    return {
      hasFrontmatter: false,
      meta: {},
      props: {},
      body: normalized,
    };
  }

  const yamlLines = lines.slice(1, endIdx);
  const { value: parsed } = parseYamlBlock(yamlLines, 0, 0);

  const meta: FrontmatterMeta = {};
  if (typeof parsed["syno_id"] === "string" && parsed["syno_id"].trim()) {
    meta.syno_id = parsed["syno_id"].trim();
  }
  if (typeof parsed["type"] === "string" && parsed["type"].trim()) {
    meta.type = parsed["type"].trim();
  }
  if (typeof parsed["title"] === "string") {
    meta.title = parsed["title"];
  }
  if (typeof parsed["review_state"] === "string" && parsed["review_state"].trim()) {
    meta.review_state = parsed["review_state"].trim();
  }

  const props: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "syno_id" || key === "type" || key === "title" || key === "review_state") {
      continue;
    }
    if (key === "props" && isPlainObject(value)) {
      for (const [subK, subV] of Object.entries(value)) {
        if (!RESERVED_INTERNAL_PROP_KEYS.has(subK)) {
          props[subK] = subV;
        }
      }
      continue;
    }
    if (!RESERVED_INTERNAL_PROP_KEYS.has(key)) {
      props[key] = value;
    }
  }

  let bodyLines = lines.slice(endIdx + 1);
  // Strip single separator blank line emitted after frontmatter closing fence
  if (bodyLines.length > 0 && bodyLines[0] === "") {
    bodyLines = bodyLines.slice(1);
  }
  const body = bodyLines.join("\n");

  return {
    hasFrontmatter: true,
    meta,
    props,
    body,
  };
}

export function renderRemoteNode(
  node: RemoteNodeMeta,
  doc: unknown,
): { content: string; body: string; exportedProps: Record<string, unknown> } {
  const exportedProps = extractExportableProps(node.props);
  const frontmatter = serializeFrontmatter(
    {
      syno_id: node.id,
      type: node.type,
      title: node.title,
      review_state: node.reviewState || "draft",
    },
    exportedProps,
  );

  let body = "";
  if (node.type === "doc" || node.type === "record") {
    const tree: BlockTree | null = isBlockTree(doc) ? doc : null;
    if (tree && tree.root.length > 0) {
      body = treeToMarkdown(tree);
    }
  } else {
    body = `<!-- Syno node type "${node.type}" is not rendered to Markdown -->\n`;
  }

  const content = body ? `${frontmatter}\n${body}` : frontmatter;
  return { content, body, exportedProps };
}

/* ============================= Sync State IO ============================= */

export async function readSyncState(
  spaceDir: string,
  expectedSpaceId?: string,
): Promise<RemoteSyncState | null> {
  try {
    const raw = await readFile(join(resolve(spaceDir), SYNC_STATE_FILENAME), "utf8");
    const parsed = JSON.parse(raw) as Partial<RemoteSyncState>;
    if (!parsed || typeof parsed !== "object") return null;
    if (expectedSpaceId && parsed.spaceId !== expectedSpaceId) return null;
    if (typeof parsed.spaceId !== "string" || !parsed.spaceId) return null;
    if (!parsed.files || typeof parsed.files !== "object") return null;
    return {
      version: 1,
      spaceId: parsed.spaceId,
      lastChangeSeq: typeof parsed.lastChangeSeq === "string" ? parsed.lastChangeSeq : null,
      files: parsed.files as Record<string, SyncFileState>,
      dirs: isPlainObject(parsed.dirs) ? (parsed.dirs as Record<string, SyncDirState>) : {},
    };
  } catch {
    return null;
  }
}

async function writeSyncState(spaceDir: string, state: RemoteSyncState): Promise<void> {
  const sortedFiles: Record<string, SyncFileState> = {};
  for (const key of Object.keys(state.files).sort((a, b) => a.localeCompare(b))) {
    sortedFiles[key] = state.files[key]!;
  }
  const sortedDirs: Record<string, SyncDirState> = {};
  for (const key of Object.keys(state.dirs ?? {}).sort((a, b) => a.localeCompare(b))) {
    sortedDirs[key] = state.dirs![key]!;
  }
  const normalized: RemoteSyncState = {
    version: 1,
    spaceId: state.spaceId,
    lastChangeSeq: state.lastChangeSeq,
    files: sortedFiles,
    dirs: sortedDirs,
  };
  await writeAtomic(
    join(resolve(spaceDir), SYNC_STATE_FILENAME),
    JSON.stringify(normalized, null, 2) + "\n",
  );
}

/* =========================== Incremental Pull =========================== */

export interface RemotePullOptions {
  /** Preserve locally edited files instead of overwriting them (default: true) */
  preserveExternalEdits?: boolean;
  /** Ignore incremental skip optimizations and re-fetch every node */
  forceFull?: boolean;
}

export interface RemotePullResult {
  root: string;
  spaceId: string;
  written: number;
  skipped: number;
  removed: number;
  fetchedNodes: number;
  incremental: boolean;
  lastChangeSeq: string | null;
  files: string[];
  externalModified: string[];
}

function parseSeqBigInt(seq: string | null | undefined): bigint | null {
  if (!seq || !/^\d+$/.test(seq)) return null;
  try {
    return BigInt(seq);
  } catch {
    return null;
  }
}

async function fetchAllSpaceNodes(
  transport: RemoteSyncTransport,
  spaceId: string,
): Promise<RemoteNodeMeta[]> {
  const all: RemoteNodeMeta[] = [];
  let after: { sortKey: string; id: string } | undefined = undefined;
  const seen = new Set<string>();

  while (true) {
    const res: {
      nodes: RemoteNodeMeta[];
      nextCursor: { sortKey: string; id: string } | null;
    } = await transport.callOp<{
      nodes: RemoteNodeMeta[];
      nextCursor: { sortKey: string; id: string } | null;
    }>("node.list", {
      spaceId,
      limit: 200,
      ...(after ? { after } : {}),
    });
    const batch = Array.isArray(res.nodes) ? res.nodes : [];
    for (const n of batch) all.push(n);

    if (!res.nextCursor) break;
    const key = `${res.nextCursor.sortKey}:${res.nextCursor.id}`;
    if (seen.has(key)) break;
    seen.add(key);
    after = res.nextCursor;
  }

  return all;
}

async function fetchRecentChangesSafe(
  transport: RemoteSyncTransport,
): Promise<{ available: boolean; changes: RemoteChangeRecord[] }> {
  try {
    const res = await transport.callOp<{ changes: RemoteChangeRecord[] }>("change.list", {
      limit: 200,
    });
    return {
      available: true,
      changes: Array.isArray(res.changes) ? res.changes : [],
    };
  } catch (err) {
    if (err instanceof RemoteSyncHttpError && (err.status === 403 || err.status === 404)) {
      return { available: false, changes: [] };
    }
    throw err;
  }
}

/**
 * Incrementally pulls a single Syno space over HTTPS/PAT into `spaceDir`.
 */
export async function pullRemoteSpace(
  transport: RemoteSyncTransport,
  spaceId: string,
  spaceDir: string,
  opts: RemotePullOptions = {},
): Promise<RemotePullResult> {
  const dir = resolve(spaceDir);
  await mkdir(dir, { recursive: true });

  const preserveExternalEdits = opts.preserveExternalEdits ?? true;
  const forceFull = opts.forceFull === true;
  const prevState = await readSyncState(dir, spaceId);
  const prevFiles = prevState?.files ?? {};

  // 1. Check incremental change log via `change.list`
  const changeProbe = await fetchRecentChangesSafe(transport);
  const prevSeqBig = parseSeqBigInt(prevState?.lastChangeSeq);

  let maxSeqBig = prevSeqBig;
  const changedNodeIds = new Set<string>();
  let newChangesCount = 0;

  if (changeProbe.available) {
    for (const ch of changeProbe.changes) {
      const seqBig = parseSeqBigInt(ch.seq);
      if (seqBig !== null && (maxSeqBig === null || seqBig > maxSeqBig)) {
        maxSeqBig = seqBig;
      }
      if (prevSeqBig !== null && seqBig !== null && seqBig > prevSeqBig) {
        newChangesCount++;
        if (ch.nodeId) changedNodeIds.add(ch.nodeId);
        const payload = ch.payload;
        if (payload && typeof payload === "object") {
          for (const idKey of ["nodeId", "recordId", "parentId"]) {
            const val = payload[idKey];
            if (typeof val === "string" && val) changedNodeIds.add(val);
          }
        }
      }
    }
  }

  const nextChangeSeq = maxSeqBig !== null ? maxSeqBig.toString() : (prevState?.lastChangeSeq ?? null);

  // Incremental fast-path: if `change.list` confirms zero new changes since last pull
  if (
    !forceFull &&
    changeProbe.available &&
    prevState !== null &&
    prevSeqBig !== null &&
    newChangesCount === 0
  ) {
    const existingFiles = Object.keys(prevFiles).sort();
    return {
      root: dir,
      spaceId,
      written: 0,
      skipped: existingFiles.length,
      removed: 0,
      fetchedNodes: 0,
      incremental: true,
      lastChangeSeq: nextChangeSeq,
      files: existingFiles,
      externalModified: [],
    };
  }

  // 2. Fetch lightweight space node hierarchy via paginated `node.list`
  const nodes = await fetchAllSpaceNodes(transport, spaceId);
  const byParent = new Map<string | null, RemoteNodeMeta[]>();
  for (const n of nodes) {
    const pid = n.parentId ?? null;
    const list = byParent.get(pid) ?? [];
    list.push(n);
    byParent.set(pid, list);
  }

  const nextFiles: Record<string, SyncFileState> = {};
  const nextDirs: Record<string, SyncDirState> = {};
  const externalModified: string[] = [];
  const usedPaths = new Set<string>();

  let written = 0;
  let skipped = 0;
  let fetchedNodes = 0;

  const walk = async (parentId: string | null, currentDir: string): Promise<void> => {
    for (const node of byParent.get(parentId) ?? []) {
      if (node.type === "view") {
        skipped++;
        continue;
      }

      if (node.type === "collection") {
        const sub = uniquePath(usedPaths, currentDir, safeName(node.title || "未命名集合"));
        await mkdir(sub, { recursive: true });
        nextDirs[toPosix(relative(dir, sub))] = {
          nodeId: node.id,
          type: "collection",
          title: node.title || "未命名集合",
        };
        await walk(node.id, sub);
        continue;
      }

      const fallbackTitle = node.type === "record" ? "未命名记录" : "无标题";
      const baseName = safeName(node.title || fallbackTitle);
      const file = uniquePath(usedPaths, currentDir, `${baseName}.md`);
      const rel = toPosix(relative(dir, file));
      const children = byParent.get(node.id);
      const prevEntry = prevFiles[rel];

      const diskExists = await fileExists(file);
      const unchangedMeta =
        !forceFull &&
        prevEntry !== undefined &&
        prevEntry.nodeId === node.id &&
        prevEntry.type === node.type &&
        prevEntry.updatedAt === node.updatedAt &&
        !changedNodeIds.has(node.id) &&
        diskExists;

      if (unchangedMeta) {
        if (preserveExternalEdits) {
          try {
            const onDisk = await readFile(file, "utf8");
            if (sha256Hex(onDisk) !== prevEntry.sha256) {
              externalModified.push(rel);
            }
          } catch {
            // ignore read race
          }
        }
        nextFiles[rel] = prevEntry;
        skipped++;
      } else {
        const fetched = await transport.callOp<RemoteNodeGetResult>("node.get", {
          nodeId: node.id,
          includeDoc: true,
        });
        fetchedNodes++;
        const fullNode = fetched.node ?? node;
        const rendered = renderRemoteNode(fullNode, fetched.doc);
        const contentHash = sha256Hex(rendered.content);
        const bodyHash = sha256Hex(rendered.body);

        let preserved = false;
        if (preserveExternalEdits && prevEntry && diskExists) {
          try {
            const onDisk = await readFile(file, "utf8");
            const diskHash = sha256Hex(onDisk);
            if (diskHash !== prevEntry.sha256 && diskHash !== contentHash) {
              externalModified.push(rel);
              nextFiles[rel] = prevEntry;
              skipped++;
              preserved = true;
            }
          } catch {
            // file missing -> write normally
          }
        }

        if (!preserved) {
          await writeAtomic(file, rendered.content);
          written++;
          nextFiles[rel] = {
            nodeId: fullNode.id,
            type: fullNode.type,
            sha256: contentHash,
            updatedAt: fullNode.updatedAt || node.updatedAt,
            title: fullNode.title,
            parentId: fullNode.parentId,
            reviewState: fullNode.reviewState,
            bodySha256: bodyHash,
            props: rendered.exportedProps,
          };
        }
      }

      if (children && children.length > 0) {
        const sub = uniquePath(usedPaths, currentDir, baseName);
        await mkdir(sub, { recursive: true });
        nextDirs[toPosix(relative(dir, sub))] = {
          nodeId: node.id,
          type: node.type,
          title: node.title || fallbackTitle,
        };
        await walk(node.id, sub);
      }
    }
  };

  await walk(null, dir);

  // 3. Remove tracked files whose nodes were deleted/renamed on server
  const removed = await pruneStaleTrackedFiles(dir, prevFiles, nextFiles);

  // 4. Persist `.syno-sync-state.json`
  await writeSyncState(dir, {
    version: 1,
    spaceId,
    lastChangeSeq: nextChangeSeq,
    files: nextFiles,
    dirs: nextDirs,
  });

  return {
    root: dir,
    spaceId,
    written,
    skipped,
    removed,
    fetchedNodes,
    incremental: prevState !== null && !forceFull,
    lastChangeSeq: nextChangeSeq,
    files: Object.keys(nextFiles).sort(),
    externalModified,
  };
}

export interface WorkspacePullResult {
  root: string;
  spaces: Array<{
    spaceId: string;
    spaceName: string;
    dir: string;
    result: RemotePullResult;
  }>;
}

/**
 * Pulls all accessible spaces (or a single `--space`) over HTTPS/PAT into `rootDir`.
 */
export async function pullRemoteWorkspace(
  transport: RemoteSyncTransport,
  rootDir: string,
  opts: RemotePullOptions & { spaceId?: string } = {},
): Promise<WorkspacePullResult> {
  const root = resolve(rootDir);
  await mkdir(root, { recursive: true });

  const spaceRes = await transport.callOp<{ spaces: RemoteSpaceView[] }>("space.list", {});
  const allSpaces = Array.isArray(spaceRes.spaces) ? spaceRes.spaces : [];
  const selected = opts.spaceId
    ? allSpaces.filter((s) => s.id === opts.spaceId)
    : allSpaces;

  const dirNames = assignSpaceDirs(selected);
  const results: WorkspacePullResult["spaces"] = [];

  for (const space of selected) {
    const subDir = join(root, dirNames.get(space.id)!);
    const result = await pullRemoteSpace(transport, space.id, subDir, opts);
    results.push({
      spaceId: space.id,
      spaceName: space.name,
      dir: subDir,
      result,
    });
  }

  return { root, spaces: results };
}

/* ==================== Recursive Local Change Discovery ==================== */

export interface LocalSyncChange {
  kind: "update" | "create";
  relPath: string;
  nodeId: string | null;
  nodeType: string;
  parentId: string | null;
  title: string;
  reviewState: string | null;
  frontmatter: FrontmatterMeta;
  props: Record<string, unknown>;
  /** Diff of props against previous state (null means delete key) */
  propsDiff: Record<string, unknown>;
  titleChanged: boolean;
  bodyChanged: boolean;
  bodyMarkdown: string;
  rawMarkdown: string;
}

function stableEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      out[k] = sortDeep(value[k]);
    }
    return out;
  }
  return value;
}

function computePropsDiff(
  prevProps: Record<string, unknown>,
  nextProps: Record<string, unknown>,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {};
  const allKeys = new Set([...Object.keys(prevProps), ...Object.keys(nextProps)]);
  for (const key of allKeys) {
    if (RESERVED_INTERNAL_PROP_KEYS.has(key)) continue;
    const hasPrev = Object.prototype.hasOwnProperty.call(prevProps, key);
    const hasNext = Object.prototype.hasOwnProperty.call(nextProps, key);
    if (!hasNext && hasPrev) {
      diff[key] = null;
    } else if (hasNext && (!hasPrev || !stableEquals(prevProps[key], nextProps[key]))) {
      diff[key] = nextProps[key];
    }
  }
  return diff;
}

/**
 * Recursively walks `spaceDir` (including all arbitrarily nested subdirectories)
 * to discover all `.md` files, skipping dotfiles/dotdirs, `_attachments`, and symlinks
 * escaping `spaceDir`.
 */
async function collectMarkdownFilesRecursive(rootDir: string): Promise<string[]> {
  const root = resolve(rootDir);
  const found: string[] = [];

  const visit = async (currentDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (currentDir === root && entry.name === "_attachments") continue;

      const abs = join(currentDir, entry.name);
      if (!isInsideRoot(root, abs)) continue;

      if (entry.isSymbolicLink()) {
        // Avoid traversing symlinks that could escape root or create cycles
        continue;
      }
      if (entry.isDirectory()) {
        await visit(abs);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        found.push(toPosix(relative(root, abs)));
      }
    }
  };

  await visit(root);
  found.sort((a, b) => a.localeCompare(b));
  return found;
}

function resolveParentForNewFile(
  relPath: string,
  state: RemoteSyncState | null,
): { parentId: string | null; parentType: string | null } {
  if (!state) return { parentId: null, parentType: null };
  const dirPart = toPosix(dirname(relPath));
  if (!dirPart || dirPart === ".") {
    return { parentId: null, parentType: null };
  }

  const directDir = state.dirs?.[dirPart];
  if (directDir) {
    return { parentId: directDir.nodeId, parentType: directDir.type };
  }

  const siblingDoc = state.files[`${dirPart}.md`];
  if (siblingDoc) {
    return { parentId: siblingDoc.nodeId, parentType: siblingDoc.type };
  }

  return { parentId: null, parentType: null };
}

/**
 * Recursively scans a synced space directory for externally modified tracked files
 * (docs & records, including frontmatter edits) and newly created nested `.md` files.
 */
export async function scanLocalSyncChanges(
  spaceDir: string,
  expectedSpaceId?: string,
): Promise<LocalSyncChange[]> {
  const dir = resolve(spaceDir);
  const state = await readSyncState(dir, expectedSpaceId);
  const trackedByPath = state?.files ?? {};
  const trackedByNodeId = new Map<string, SyncFileState>();
  for (const entry of Object.values(trackedByPath)) {
    trackedByNodeId.set(entry.nodeId, entry);
  }

  const mdPaths = await collectMarkdownFilesRecursive(dir);
  const changes: LocalSyncChange[] = [];

  for (const relPath of mdPaths) {
    const abs = resolve(dir, relPath);
    if (!isInsideRoot(dir, abs)) continue;

    let raw: string;
    try {
      raw = await readFile(abs, "utf8");
    } catch {
      continue;
    }

    const parsed = parseFrontmatter(raw);
    const tracked =
      trackedByPath[relPath] ??
      (parsed.meta.syno_id ? trackedByNodeId.get(parsed.meta.syno_id) : undefined);

    if (tracked) {
      if (sha256Hex(raw) === tracked.sha256) {
        continue;
      }

      const fallbackTitle = basename(relPath, ".md");
      const nextTitle =
        parsed.meta.title !== undefined && parsed.meta.title !== ""
          ? parsed.meta.title
          : tracked.title ?? fallbackTitle;
      const titleChanged =
        tracked.title !== undefined &&
        parsed.meta.title !== undefined &&
        parsed.meta.title !== tracked.title;

      const prevProps = tracked.props ?? {};
      const propsDiff = parsed.hasFrontmatter ? computePropsDiff(prevProps, parsed.props) : {};
      const bodyHash = sha256Hex(parsed.body);
      const bodyChanged = tracked.bodySha256 !== undefined ? bodyHash !== tracked.bodySha256 : true;

      changes.push({
        kind: "update",
        relPath,
        nodeId: tracked.nodeId,
        nodeType: parsed.meta.type || tracked.type || "doc",
        parentId: tracked.parentId ?? null,
        title: nextTitle,
        reviewState: parsed.meta.review_state ?? tracked.reviewState ?? null,
        frontmatter: parsed.meta,
        props: parsed.props,
        propsDiff,
        titleChanged,
        bodyChanged,
        bodyMarkdown: parsed.body,
        rawMarkdown: raw,
      });
      continue;
    }

    // Untracked newly created `.md` file (at root or any nested subdirectory)
    const { parentId, parentType } = resolveParentForNewFile(relPath, state);
    const nodeType =
      parsed.meta.type ?? (parentType === "collection" ? "record" : "doc");
    const fallbackTitle = basename(relPath, ".md");
    const title =
      parsed.meta.title !== undefined && parsed.meta.title.trim() !== ""
        ? parsed.meta.title
        : fallbackTitle;

    changes.push({
      kind: "create",
      relPath,
      nodeId: null,
      nodeType,
      parentId,
      title,
      reviewState: parsed.meta.review_state ?? null,
      frontmatter: parsed.meta,
      props: parsed.props,
      propsDiff: { ...parsed.props },
      titleChanged: false,
      bodyChanged: true,
      bodyMarkdown: parsed.body,
      rawMarkdown: raw,
    });
  }

  return changes;
}

/* ========================= Proposal Submission ========================= */

export interface SubmittedSyncProposal {
  proposalId: string;
  relPath: string;
  kind: "update" | "create";
  nodeType: string;
  nodeId: string | null;
  parentId: string | null;
  ops: string[];
}

/**
 * Turns all locally modified & newly added (including deeply nested) `.md` files
 * into governed Syno Proposals via `proposal.create` over HTTPS/PAT.
 */
export async function proposeRemoteSyncChanges(
  transport: RemoteSyncTransport,
  spaceId: string,
  spaceDir: string,
): Promise<SubmittedSyncProposal[]> {
  const detected = await scanLocalSyncChanges(spaceDir, spaceId);
  const submitted: SubmittedSyncProposal[] = [];

  for (const item of detected) {
    const opChanges: Array<{ op: string; input: Record<string, unknown> }> = [];

    if (item.kind === "update" && item.nodeId) {
      if (item.nodeType === "record") {
        const recordValues: Record<string, unknown> = {};
        const metaProps: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(item.propsDiff)) {
          if (RECORD_META_PROP_KEYS.has(k)) {
            metaProps[k] = v;
          } else {
            recordValues[k] = v;
          }
        }
        if (Object.keys(recordValues).length > 0) {
          opChanges.push({
            op: "record.update",
            input: {
              recordId: item.nodeId,
              values: recordValues,
            },
          });
        }
        if (Object.keys(metaProps).length > 0) {
          opChanges.push({
            op: "node.updateProps",
            input: {
              nodeId: item.nodeId,
              props: metaProps,
            },
          });
        }
        if (item.titleChanged && Object.keys(recordValues).length === 0) {
          opChanges.push({
            op: "node.updateTitle",
            input: {
              nodeId: item.nodeId,
              title: item.title,
            },
          });
        }
        if (item.bodyChanged) {
          const blocks = markdownToInput(item.bodyMarkdown);
          opChanges.push({
            op: "node.setBlocks",
            input: {
              nodeId: item.nodeId,
              blocks: blocks.length > 0 ? blocks : [{ type: "paragraph", text: "" }],
              rationale: `从本地同步文件 ${item.relPath} 更新记录正文`,
            },
          });
        }
      } else {
        if (item.titleChanged) {
          opChanges.push({
            op: "node.updateTitle",
            input: {
              nodeId: item.nodeId,
              title: item.title,
            },
          });
        }
        if (Object.keys(item.propsDiff).length > 0) {
          opChanges.push({
            op: "node.updateProps",
            input: {
              nodeId: item.nodeId,
              props: item.propsDiff,
            },
          });
        }
        if (item.bodyChanged || opChanges.length === 0) {
          const blocks = markdownToInput(item.bodyMarkdown);
          opChanges.push({
            op: "node.setBlocks",
            input: {
              nodeId: item.nodeId,
              blocks: blocks.length > 0 ? blocks : [{ type: "paragraph", text: "" }],
              rationale: `从本地同步文件 ${item.relPath} 导入外部修改`,
            },
          });
        }
      }

      if (opChanges.length === 0) continue;

      const res = await transport.callOp<{ proposal: { id: string } }>("proposal.create", {
        title: `导入本地改动：《${item.title}》`,
        rationale: `检测到本地同步文件 ${item.relPath} 被修改，提交受治理提案供人工审阅。`,
        changes: opChanges,
      });

      submitted.push({
        proposalId: res.proposal.id,
        relPath: item.relPath,
        kind: "update",
        nodeType: item.nodeType,
        nodeId: item.nodeId,
        parentId: item.parentId,
        ops: opChanges.map((c) => c.op),
      });
      continue;
    }

    if (item.kind === "create") {
      if (item.nodeType === "record" && item.parentId) {
        const recordValues: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(item.props)) {
          if (!RECORD_META_PROP_KEYS.has(k) && !RESERVED_INTERNAL_PROP_KEYS.has(k)) {
            recordValues[k] = v;
          }
        }
        opChanges.push({
          op: "record.create",
          input: {
            collectionId: item.parentId,
            values: recordValues,
            ...(item.bodyMarkdown.trim() ? { bodyMarkdown: item.bodyMarkdown } : {}),
          },
        });
      } else {
        const blocks = markdownToInput(item.bodyMarkdown);
        const cleanProps: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(item.props)) {
          if (!RESERVED_INTERNAL_PROP_KEYS.has(k)) cleanProps[k] = v;
        }
        opChanges.push({
          op: "node.create",
          input: {
            spaceId,
            ...(item.parentId ? { parentId: item.parentId } : {}),
            type: "doc",
            title: item.title,
            blocks: blocks.length > 0 ? blocks : [{ type: "paragraph", text: "" }],
            ...(Object.keys(cleanProps).length > 0 ? { props: cleanProps } : {}),
          },
        });
      }

      const res = await transport.callOp<{ proposal: { id: string } }>("proposal.create", {
        title: `从本地同步导入新${item.nodeType === "record" ? "记录" : "文档"}：《${item.title}》`,
        rationale: `检测到本地同步目录新增文件 ${item.relPath}，提交导入提案创建对应节点。`,
        changes: opChanges,
      });

      submitted.push({
        proposalId: res.proposal.id,
        relPath: item.relPath,
        kind: "create",
        nodeType: item.nodeType,
        nodeId: null,
        parentId: item.parentId,
        ops: opChanges.map((c) => c.op),
      });
    }
  }

  return submitted;
}

export async function proposeRemoteWorkspaceChanges(
  transport: RemoteSyncTransport,
  rootDir: string,
  opts: { spaceId?: string } = {},
): Promise<Array<{ spaceId: string; spaceName: string; proposals: SubmittedSyncProposal[] }>> {
  const root = resolve(rootDir);
  const spaceRes = await transport.callOp<{ spaces: RemoteSpaceView[] }>("space.list", {});
  const allSpaces = Array.isArray(spaceRes.spaces) ? spaceRes.spaces : [];
  const selected = opts.spaceId
    ? allSpaces.filter((s) => s.id === opts.spaceId)
    : allSpaces;
  const dirNames = assignSpaceDirs(selected);

  const out: Array<{ spaceId: string; spaceName: string; proposals: SubmittedSyncProposal[] }> = [];
  for (const space of selected) {
    const spaceDir = join(root, dirNames.get(space.id)!);
    const proposals = await proposeRemoteSyncChanges(transport, space.id, spaceDir);
    out.push({
      spaceId: space.id,
      spaceName: space.name,
      proposals,
    });
  }
  return out;
}

/* ============================= File Helpers ============================= */

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function uniquePath(used: Set<string>, dir: string, base: string): string {
  const isDir = !base.endsWith(".md");
  const stem = isDir ? base : base.slice(0, -3);
  const ext = isDir ? "" : ".md";

  let candidate = join(dir, `${stem}${ext}`);
  let n = 2;
  while (used.has(candidate)) {
    candidate = join(dir, `${stem} (${n})${ext}`);
    n++;
  }
  used.add(candidate);
  return candidate;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, file);
}

async function pruneStaleTrackedFiles(
  rootDir: string,
  prevFiles: Record<string, SyncFileState>,
  nextFiles: Record<string, SyncFileState>,
): Promise<number> {
  let removed = 0;
  const touchedDirs = new Set<string>();

  for (const rel of Object.keys(prevFiles)) {
    if (Object.prototype.hasOwnProperty.call(nextFiles, rel)) continue;
    const abs = resolve(rootDir, rel);
    if (!isInsideRoot(rootDir, abs)) continue;
    try {
      const info = await lstat(abs);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      await unlink(abs);
      removed++;
      touchedDirs.add(resolve(abs, ".."));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  for (const d of touchedDirs) {
    await pruneEmptyDirs(rootDir, d);
  }
  return removed;
}

async function pruneEmptyDirs(root: string, start: string): Promise<void> {
  let current = start;
  while (current !== root && isInsideRoot(root, current)) {
    try {
      const entries = await readdir(current);
      if (entries.length > 0) return;
      await rmdir(current);
      current = resolve(current, "..");
    } catch {
      return;
    }
  }
}
