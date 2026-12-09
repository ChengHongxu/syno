/**
 * 全库导出（md + json + 附件 .zip）与 Notion 导出包（.zip）导入（M5-2）。
 *
 * 路由：
 * - GET  /api/export/workspace.zip  导出整个工作空间或指定空间（Markdown + CSV + JSON 元数据 + 原始附件）
 * - POST /api/import/notion         导入 Notion 导出的 .zip（支持嵌套 Part zip、32 位十六进制后缀剥离、
 *                                   层级父子重构、附件上传重写、CSV 数据库转集合 + 记录正文回填、内部双链重写）
 */
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AppError, ulid } from "@syno/shared";
import {
  markdownToInputWithReport,
  treeToMarkdown,
  type BlockIdExport,
} from "@syno/editor";
import {
  assertAccess,
  expandWithDescendants,
  formatDateFieldValue,
  isBlockTree,
  isDateFieldValue,
  loadBulkDenyReadByNode,
  readFileBytes,
  redactBlockTree,
  type BlockTree,
  type InputBlock,
  type OpContext,
  type OperationRegistry,
} from "@syno/operations";
import type { PrincipalRow } from "@syno/db";
import { createZip, readZip, type ZipInputEntry, type ZipOutputEntry } from "./zip.js";

type ResolveReq = (req: {
  headers: { authorization?: string; cookie?: string };
}) => Promise<{ principal: PrincipalRow; credentialId: string | null } | null>;

interface ExportSpaceRow {
  id: string;
  name: string;
  sort_key: string;
  created_at: Date;
}

interface ExportNodeRow {
  id: string;
  space_id: string;
  parent_id: string | null;
  type: string;
  title: string;
  props: Record<string, unknown> | null;
  doc: BlockTree | null;
  sort_key: string;
  review_state: string;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

interface ExportEdgeRow {
  src_node: string;
  src_block: string | null;
  kind: string;
  dst_node: string | null;
  dst_block: string | null;
  dst_text: string | null;
}

interface ExportFileRow {
  id: string;
  name: string;
  mime: string;
  size: string | number;
  sha256: string;
  created_at: Date;
}

const NOTION_ID_RE = /\s+([0-9a-f]{32})$/i;
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  json: "application/json",
  csv: "text/csv",
  md: "text/markdown",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  zip: "application/zip",
};

function safeSegment(raw: string, fallback = "未命名"): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return "";
  let s: string;
  if (Array.isArray(val)) {
    s = val
      .map((item) =>
        item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
          ? (item as { name: string }).name
          : String(item),
      )
      .join(", ");
  } else if (isDateFieldValue(val)) {
    s = formatDateFieldValue(val);
  } else if (typeof val === "object") {
    s = JSON.stringify(val);
  } else {
    s = String(val);
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** RFC-4180 CSV 解析器（支持 UTF-8 BOM、双引号转义、单元格内逗号与换行） */
export function parseCsv(raw: string): string[][] {
  const text = raw.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function stripNotionId(name: string): { title: string; notionId: string | null } {
  const trimmed = name.trim();
  const m = NOTION_ID_RE.exec(trimmed);
  if (m) {
    const title = trimmed.slice(0, m.index).trim() || "无标题";
    return { title, notionId: m[1]!.toLowerCase() };
  }
  return { title: trimmed || "无标题", notionId: null };
}

function splitDirAndBase(path: string): { dir: string; base: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: path };
  return { dir: path.slice(0, idx), base: path.slice(idx + 1) };
}

function resolveRelativePath(fromDir: string, relHref: string): string {
  let decoded = relHref;
  try {
    decoded = decodeURIComponent(relHref);
  } catch {
    decoded = relHref;
  }
  const clean = decoded.split(/[?#]/, 1)[0] ?? "";
  const baseParts = fromDir ? fromDir.split("/").filter(Boolean) : [];
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }
  return baseParts.join("/");
}

function guessMime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function normalizeNotionDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // Notion 英文日期，如 "November 19, 2026" 或 "Nov 19, 2026"
  if (/^[A-Za-z]{3,9}\s+\d{1,2},\s+\d{4}/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  // 中文日期，如 "2026年11月19日" 或 "2026/11/19"
  const zh = s.match(/^(\d{4})[年/](\d{1,2})[月/](\d{1,2})日?/);
  if (zh) {
    return `${zh[1]}-${zh[2]!.padStart(2, "0")}-${zh[3]!.padStart(2, "0")}`;
  }
  return null;
}

/** 根据 Notion CSV 列样本自动推断 Syno 集合字段 schema 与记录值转换器 */
function inferCollectionFields(headers: string[], dataRows: string[][]) {
  const fields: Array<{
    id: string;
    name: string;
    type: "text" | "number" | "select" | "multiSelect" | "date" | "checkbox" | "url";
    options?: string[];
  }> = [];

  const converters: Array<{
    colIndex: number;
    fieldId: string;
    convert: (raw: string) => unknown;
  }> = [];

  // 第 0 列作为集合首个 text 字段（Syno 集合的 record.create 会取首个非空文本字段作为记录标题）
  const titleColName = headers[0]?.trim() || "标题";
  fields.push({ id: "f_0_title", name: titleColName, type: "text" });
  converters.push({
    colIndex: 0,
    fieldId: "f_0_title",
    convert(raw: string): unknown {
      return raw.trim() || "未命名记录";
    },
  });

  for (let col = 1; col < headers.length; col++) {
    const name = headers[col]?.trim() || `字段 ${col}`;
    const fieldId = `f_${col}_${safeSegment(name, "col").replace(/[^A-Za-z0-9_一-龥]/g, "").slice(0, 16) || col}`;
    const nonEmpty = dataRows.map((r) => (r[col] ?? "").trim()).filter((v) => v.length > 0);

    let type: "text" | "number" | "select" | "multiSelect" | "date" | "checkbox" | "url" = "text";
    let options: string[] | undefined;

    if (nonEmpty.length > 0) {
      const isAllBool = nonEmpty.every((v) => /^(yes|no|true|false|是|否|✓|✗)$/i.test(v));
      const isAllNum = nonEmpty.every((v) => /^-?\d+(?:\.\d+)?$/.test(v.replace(/,/g, "")));
      const isAllDate = nonEmpty.every((v) => normalizeNotionDate(v) !== null);
      const isAllUrl = nonEmpty.every((v) => /^https?:\/\/\S+$/i.test(v));

      if (isAllBool) {
        type = "checkbox";
      } else if (isAllNum) {
        type = "number";
      } else if (isAllDate) {
        type = "date";
      } else if (isAllUrl) {
        type = "url";
      } else {
        // 检测多选（多数含逗号且每项短标签）或单选（值域小且短标签）
        const hasCommaTags =
          nonEmpty.some((v) => v.includes(",")) &&
          nonEmpty.every((v) => v.split(",").every((p) => p.trim().length > 0 && p.trim().length <= 24));
        if (hasCommaTags) {
          const tagSet = new Set<string>();
          for (const v of nonEmpty) {
            for (const p of v.split(",")) {
              const t = p.trim();
              if (t) tagSet.add(t);
            }
          }
          if (tagSet.size > 0 && tagSet.size <= 20) {
            type = "multiSelect";
            options = [...tagSet];
          }
        } else {
          const uniq = new Set(nonEmpty);
          const allShort = nonEmpty.every((v) => v.length <= 24 && !v.includes("\n"));
          if (allShort && uniq.size <= 12 && (nonEmpty.length >= 2 && uniq.size <= Math.ceil(nonEmpty.length * 0.75))) {
            type = "select";
            options = [...uniq];
          }
        }
      }
    }

    fields.push(options ? { id: fieldId, name, type, options } : { id: fieldId, name, type });

    converters.push({
      colIndex: col,
      fieldId,
      convert(raw: string): unknown {
        const v = raw.trim();
        if (!v) return null;
        switch (type) {
          case "checkbox":
            return /^(yes|true|是|✓)$/i.test(v);
          case "number": {
            const n = Number(v.replace(/,/g, ""));
            return Number.isFinite(n) ? n : null;
          }
          case "date":
            return normalizeNotionDate(v);
          case "multiSelect":
            return v
              .split(",")
              .map((p) => p.trim())
              .filter(Boolean);
          default:
            return v;
        }
      },
    });
  }

  return { fields, converters };
}

/** 展开 Notion 嵌套 ZIP（例如外层 zip 仅包含 Export-...-Part-1.zip） */
function unpackNotionZipEntries(rawZip: Buffer): ZipOutputEntry[] {
  const top = readZip(rawZip, { maxEntries: 4000, maxTotalBytes: 128 * 1024 * 1024 });
  const hasContent = top.some((e) => /\.(md|markdown|csv)$/i.test(e.name));
  const innerZips = top.filter((e) => /\.zip$/i.test(e.name));

  if (!hasContent && innerZips.length > 0) {
    const merged: ZipOutputEntry[] = [];
    for (const iz of innerZips) {
      const sub = readZip(iz.data, { maxEntries: 4000, maxTotalBytes: 128 * 1024 * 1024 });
      merged.push(...sub);
    }
    return merged;
  }
  return top;
}

/** 从块树提取引用的所有 /api/files/<id> 与记录文件字段 id */
function extractWorkspaceFileRefs(nodes: ExportNodeRow[]): Set<string> {
  const ids = new Set<string>();
  const scan = (val: unknown) => {
    if (!val) return;
    if (typeof val === "string") {
      const m = val.match(/\/api\/files\/([A-Za-z0-9_-]{6,64})/);
      if (m?.[1]) ids.add(m[1]);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) scan(item);
      return;
    }
    if (typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) scan(v);
    }
  };
  const colFileFields = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.type === "collection") {
      const schema = (n.props?.schema ?? {}) as { fields?: Array<{ id: string; type: string }> };
      const fids = (schema.fields ?? []).filter((f) => f.type === "file").map((f) => f.id);
      if (fids.length > 0) colFileFields.set(n.id, fids);
    }
  }
  for (const n of nodes) {
    if (n.doc) scan(n.doc);
    if (n.type === "record" && n.parent_id && n.props) {
      const fids = colFileFields.get(n.parent_id);
      if (fids) {
        for (const fid of fids) {
          const val = n.props[fid];
          if (!Array.isArray(val)) continue;
          for (const item of val) {
            if (typeof item === "string" && item.length >= 6) ids.add(item);
            else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
              ids.add((item as { id: string }).id);
            }
          }
        }
      }
    }
  }
  return ids;
}

export function registerPortabilityRoutes(
  app: FastifyInstance,
  pool: Pool,
  registry: OperationRegistry,
  resolveReq: ResolveReq,
  onExternalDocChange?: OpContext["onExternalDocChange"],
): void {
  // 允许二进制 ZIP 直接上传（避免 base64 33% 膨胀）
  for (const mime of ["application/zip", "application/x-zip-compressed", "application/octet-stream"]) {
    if (!app.hasContentTypeParser(mime)) {
      app.addContentTypeParser(mime, { parseAs: "buffer" }, (_req, body, done) => {
        done(null, body);
      });
    }
  }

  /* ==================== 全库导出（md + json + 附件 .zip） ==================== */
  app.get("/api/export/workspace.zip", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }

    const q = (req.query ?? {}) as { spaceId?: string; blockIds?: string };
    const blockIds: BlockIdExport =
      q.blockIds === "none" || q.blockIds === "all" || q.blockIds === "referenced"
        ? q.blockIds
        : "referenced";

    const wsRes = await pool.query<{ id: string; slug: string; name: string }>(
      "select id, slug, name from workspaces where id = $1",
      [auth.principal.workspace_id],
    );
    const ws = wsRes.rows[0];
    if (!ws) {
      return reply.code(404).send({ error: { code: "not_found", message: "工作空间不存在" } });
    }

    // 通过 OperationRegistry 复用完整 ACL 过滤空间与节点
    const makeCtx = (): OpContext => ({
      principal: auth.principal,
      credentialId: auth.credentialId,
      sessionId: null,
      pool,
      traceId: ulid(),
      audit: { audited: false },
    });

    const spacesOut = (await registry.execute("space.list", {}, makeCtx())) as {
      spaces: Array<{ id: string; name: string }>;
    };
    const targetSpaces = q.spaceId
      ? spacesOut.spaces.filter((s) => s.id === q.spaceId)
      : spacesOut.spaces;

    if (q.spaceId && targetSpaces.length === 0) {
      return reply.code(404).send({ error: { code: "not_found", message: "空间不存在或无权访问" } });
    }

    const spaceIds = targetSpaces.map((s) => s.id);
    const spaceRows =
      spaceIds.length > 0
        ? (
            await pool.query<ExportSpaceRow>(
              "select id, name, sort_key, created_at from spaces where workspace_id = $1 and id = any($2::text[]) order by sort_key asc",
              [ws.id, spaceIds],
            )
          ).rows
        : [];

    // 收集每个空间内当前用户有权查看的节点 ID（完整分页，避免 >200 节点被静默截断）
    const readableIds: string[] = [];
    for (const sp of spaceRows) {
      let after: string | undefined;
      for (;;) {
        const list = (await registry.execute(
          "node.list",
          { spaceId: sp.id, limit: 200, ...(after ? { after } : {}) },
          makeCtx(),
        )) as { nodes: Array<{ id: string }>; nextCursor?: string | null };
        for (const n of list.nodes) readableIds.push(n.id);
        if (!list.nextCursor || list.nodes.length === 0) break;
        after = list.nextCursor;
      }
    }

    let nodes: ExportNodeRow[] = [];
    if (readableIds.length > 0) {
      const nodeRes = await pool.query<ExportNodeRow>(
        `select id, space_id, parent_id, type, title, props, doc, sort_key, review_state,
                created_by, updated_by, created_at, updated_at
           from nodes
          where workspace_id = $1 and deleted_at is null
            and (id = any($2::text[]) or (type = 'record' and parent_id = any($2::text[])))
          order by sort_key asc, created_at asc`,
        [ws.id, readableIds],
      );
      nodes = nodeRes.rows;
    }

    // 对非节点人类 owner 主体执行 block_acl deny_read 脱敏（兼容工作空间/空间/节点级 owner 判定），
    // 并同步收集每个节点展开后代后的完整隐藏块集合，用于过滤 json/edges.json 避免关系侧信道泄露
    let isWsOwner = false;
    const hiddenBlocksByNode = new Map<string, Set<string>>();
    const client = await pool.connect();
    try {
      if (auth.principal.kind === "human") {
        const own = await client.query<{ id: string }>(
          `select id from grants where workspace_id = $1 and subject = $2 and object = $3 and relation = 'owner'
             and (expires_at is null or expires_at > now())`,
          [ws.id, `principal:${auth.principal.id}`, `workspace:${ws.id}`],
        );
        isWsOwner = own.rows.length > 0;
      }
      if (!isWsOwner && nodes.length > 0) {
        const denyMap = await loadBulkDenyReadByNode(
          client,
          auth.principal,
          nodes.map((n) => n.id),
        );
        if (denyMap.size > 0) {
          nodes = nodes.map((n) => {
            const denied = denyMap.get(n.id);
            if (!denied) return n;
            const expanded = new Set(denied);
            if (n.doc && isBlockTree(n.doc)) {
              for (const bid of expandWithDescendants(n.doc, denied)) {
                expanded.add(bid);
              }
            }
            hiddenBlocksByNode.set(n.id, expanded);
            if (!n.doc || !isBlockTree(n.doc)) return n;
            return { ...n, doc: redactBlockTree(n.doc, denied) };
          });
        }
      }
    } finally {
      client.release();
    }

    const nodeIdList = nodes.map((n) => n.id);
    const nodeIdSet = new Set(nodeIdList);
    const rawEdges =
      nodeIdList.length > 0
        ? (
            await pool.query<ExportEdgeRow>(
              `select src_node, src_block, kind, dst_node, dst_block, dst_text
                 from edges
                where workspace_id = $1 and src_node = any($2::text[])`,
              [ws.id, nodeIdList],
            )
          ).rows
        : [];
    const edges = rawEdges.filter((e) => {
      if (!nodeIdSet.has(e.src_node)) return false;
      if (e.src_block && hiddenBlocksByNode.get(e.src_node)?.has(e.src_block)) {
        return false;
      }
      if (e.dst_node !== null) {
        if (!nodeIdSet.has(e.dst_node)) return false;
        if (e.dst_block && hiddenBlocksByNode.get(e.dst_node)?.has(e.dst_block)) {
          return false;
        }
      }
      return true;
    });

    // 收集附件：仅工作空间人类 owner 执行全库导出时包含未引用活文件；其余情况严格按可见节点引用的文件导出
    const refFileIds = extractWorkspaceFileRefs(nodes);
    const includeAllWorkspaceFiles = !q.spaceId && isWsOwner;
    const filesRes = includeAllWorkspaceFiles
      ? await pool.query<ExportFileRow>(
          `select id, name, mime, size, sha256, created_at
             from files
            where workspace_id = $1 and deleted_at is null
            order by created_at asc`,
          [ws.id],
        )
      : refFileIds.size > 0
        ? await pool.query<ExportFileRow>(
            `select id, name, mime, size, sha256, created_at
               from files
              where workspace_id = $1 and id = any($2::text[]) and deleted_at is null`,
            [ws.id, Array.from(refFileIds)],
          )
        : { rows: [] as ExportFileRow[] };

    const zipEntries: ZipInputEntry[] = [];
    const fileZipPathMap = new Map<string, string>();
    const filesManifest: Array<{
      id: string;
      name: string;
      mime: string;
      size: number;
      sha256: string;
      zipPath: string;
      createdAt: string;
    }> = [];

    for (const f of filesRes.rows) {
      const loaded = await readFileBytes(f.id, ws.id, (sql, params) => pool.query(sql, params));
      if (!loaded) continue;
      const zipPath = `attachments/${f.id}-${safeSegment(f.name, "file")}`;
      fileZipPathMap.set(f.id, zipPath);
      zipEntries.push({ name: zipPath, data: loaded.data, mtime: f.created_at });
      filesManifest.push({
        id: f.id,
        name: f.name,
        mime: f.mime,
        size: Number(f.size),
        sha256: f.sha256,
        zipPath,
        createdAt: f.created_at.toISOString(),
      });
    }

    // 构筑每个节点的相对目录路径（markdown/<space>/<parent...>/<title>.md）
    const spaceNameById = new Map(spaceRows.map((s) => [s.id, safeSegment(s.name, "空间")]));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const recordsByCollection = new Map<string, ExportNodeRow[]>();
    for (const n of nodes) {
      if (n.type === "record" && n.parent_id) {
        const list = recordsByCollection.get(n.parent_id) ?? [];
        list.push(n);
        recordsByCollection.set(n.parent_id, list);
      }
    }

    const usedPaths = new Set<string>();
    const uniqueZipPath = (basePath: string, ext: string): string => {
      let candidate = `${basePath}${ext}`;
      let seq = 2;
      while (usedPaths.has(candidate.toLowerCase())) {
        candidate = `${basePath}-${seq}${ext}`;
        seq++;
      }
      usedPaths.add(candidate.toLowerCase());
      return candidate;
    };

    const ancestorSegments = (n: ExportNodeRow): string[] => {
      const segs: string[] = [];
      let pid = n.parent_id;
      const seen = new Set<string>([n.id]);
      while (pid && !seen.has(pid)) {
        seen.add(pid);
        const parent = nodeById.get(pid);
        if (!parent) break;
        segs.unshift(safeSegment(parent.title, "未命名"));
        pid = parent.parent_id;
      }
      return segs;
    };

    const rewriteMarkdownAttachmentLinks = (md: string, depthFromRoot: number): string => {
      const prefix = "../".repeat(depthFromRoot);
      return md.replace(/\/api\/files\/([A-Za-z0-9_-]{6,64})/g, (full, fid: string) => {
        const zp = fileZipPathMap.get(fid);
        return zp ? `${prefix}${zp}` : full;
      });
    };

    let docCount = 0;
    let collectionCount = 0;
    let recordCount = 0;

    for (const n of nodes) {
      if (n.type === "record") {
        recordCount++;
        continue;
      }
      const spDir = spaceNameById.get(n.space_id) ?? "空间";
      const ancestors = ancestorSegments(n);
      const baseDir = ["markdown", spDir, ...ancestors].join("/");
      const slug = safeSegment(n.title, "无标题");

      if (n.type === "collection") {
        collectionCount++;
        const schema = (n.props?.schema ?? {}) as {
          fields?: Array<{ id: string; name: string; type: string }>;
        };
        const fields = schema.fields ?? [];
        const recs = recordsByCollection.get(n.id) ?? [];
        const csvLines = [
          ["标题", ...fields.map((f) => f.name)].map(escapeCsvCell).join(","),
          ...recs.map((r) =>
            [r.title || "无标题", ...fields.map((f) => r.props?.[f.id] ?? "")]
              .map(escapeCsvCell)
              .join(","),
          ),
        ];
        const csvPath = uniqueZipPath(`${baseDir}/${slug}`, ".csv");
        zipEntries.push({
          name: csvPath,
          data: `﻿${csvLines.join("\n")}\n`,
          mtime: n.updated_at,
        });
        zipEntries.push({
          name: uniqueZipPath(`${baseDir}/${slug}.schema`, ".json"),
          data: JSON.stringify({ id: n.id, title: n.title, schema: n.props?.schema ?? {} }, null, 2),
          mtime: n.updated_at,
        });
        continue;
      }

      if (n.type === "doc") {
        docCount++;
        const mdPath = uniqueZipPath(`${baseDir}/${slug}`, ".md");
        const depth = mdPath.split("/").length - 1;
        const bodyMd =
          n.doc && isBlockTree(n.doc) ? treeToMarkdown(n.doc, { blockIds }) : "";
        const frontmatter = [
          "---",
          `id: ${n.id}`,
          `title: ${JSON.stringify(n.title || "无标题")}`,
          `review_state: ${n.review_state}`,
          `updated_at: ${n.updated_at.toISOString()}`,
          "---",
          "",
        ].join("\n");
        const finalMd = `${frontmatter}${rewriteMarkdownAttachmentLinks(bodyMd, depth)}`;
        zipEntries.push({ name: mdPath, data: finalMd, mtime: n.updated_at });
      }
    }

    // 写入结构化 JSON 快照（支持无损审计与二次迁移）
    const manifest = {
      format: "syno-export/v1",
      exportedAt: new Date().toISOString(),
      exportedBy: {
        id: auth.principal.id,
        handle: auth.principal.handle,
        displayName: auth.principal.display_name,
      },
      workspace: { id: ws.id, slug: ws.slug, name: ws.name },
      scope: q.spaceId ? { type: "space", spaceId: q.spaceId } : { type: "workspace" },
      blockIds,
      counts: {
        spaces: spaceRows.length,
        docs: docCount,
        collections: collectionCount,
        records: recordCount,
        attachments: filesManifest.length,
        edges: edges.length,
      },
    };

    zipEntries.unshift({
      name: "manifest.json",
      data: JSON.stringify(manifest, null, 2),
    });
    zipEntries.push(
      {
        name: "json/spaces.json",
        data: JSON.stringify(
          spaceRows.map((s) => ({
            id: s.id,
            name: s.name,
            sortKey: s.sort_key,
            createdAt: s.created_at.toISOString(),
          })),
          null,
          2,
        ),
      },
      {
        name: "json/nodes.json",
        data: JSON.stringify(
          nodes.map((n) => ({
            id: n.id,
            spaceId: n.space_id,
            parentId: n.parent_id,
            type: n.type,
            title: n.title,
            props: n.props ?? {},
            doc: n.doc ?? null,
            sortKey: n.sort_key,
            reviewState: n.review_state,
            createdBy: n.created_by,
            updatedBy: n.updated_by,
            createdAt: n.created_at.toISOString(),
            updatedAt: n.updated_at.toISOString(),
          })),
          null,
          2,
        ),
      },
      {
        name: "json/edges.json",
        data: JSON.stringify(edges, null, 2),
      },
      {
        name: "json/files.json",
        data: JSON.stringify(filesManifest, null, 2),
      },
    );

    const zipBuf = createZip(zipEntries);
    const stamp = new Date().toISOString().slice(0, 10);
    const zipFilename = `syno-export-${safeSegment(ws.slug || ws.name, "workspace")}-${stamp}.zip`;

    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(zipFilename)}`)
      .header("cache-control", "no-store")
      .send(zipBuf);
  });

  /* ==================== 导入 Notion 导出包（.zip） ==================== */
  app.post(
    "/api/import/notion",
    { bodyLimit: 32 * 1024 * 1024 },
    async (req, reply) => {
      const auth = await resolveReq(req);
      if (!auth) {
        return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
      }

      const q = (req.query ?? {}) as { spaceId?: string; fileName?: string; createRoot?: string };
      let spaceId = q.spaceId?.trim() ?? "";
      let fileName = q.fileName?.trim() || "Notion 导出包.zip";
      let createRoot = q.createRoot !== "false";
      let zipBuf: Buffer;

      if (Buffer.isBuffer(req.body)) {
        zipBuf = req.body;
      } else if (req.body && typeof req.body === "object") {
        const body = req.body as {
          spaceId?: string;
          fileName?: string;
          createRoot?: boolean;
          dataBase64?: string;
        };
        if (body.spaceId) spaceId = body.spaceId.trim();
        if (body.fileName) fileName = body.fileName.trim();
        if (typeof body.createRoot === "boolean") createRoot = body.createRoot;
        if (!body.dataBase64) {
          return reply.code(400).send({ error: { code: "bad_request", message: "缺少 ZIP 文件内容" } });
        }
        const cleanB64 = body.dataBase64.replace(/^data:[^;]*;base64,/, "");
        zipBuf = Buffer.from(cleanB64, "base64");
      } else {
        return reply.code(400).send({ error: { code: "bad_request", message: "请上传 Notion 导出的 .zip 文件" } });
      }

      if (!spaceId) {
        return reply.code(400).send({ error: { code: "bad_request", message: "缺少目标空间 spaceId" } });
      }

      // 权限校验：需对目标空间具备 editor 权限
      const client = await pool.connect();
      try {
        await assertAccess(client, auth.principal, "editor", { type: "space", id: spaceId });
      } catch (err) {
        if (err instanceof AppError) {
          return reply.code(err.httpStatus).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      } finally {
        client.release();
      }

      let entries: ZipOutputEntry[];
      try {
        entries = unpackNotionZipEntries(zipBuf);
      } catch (err) {
        return reply.code(400).send({
          error: {
            code: "bad_request",
            message: err instanceof Error ? err.message : "ZIP 解压失败",
          },
        });
      }

      if (entries.length === 0) {
        return reply.code(400).send({ error: { code: "bad_request", message: "ZIP 压缩包内没有可导入的文件" } });
      }

      const execOp = async <T = unknown>(op: string, input: Record<string, unknown>): Promise<T> => {
        const ctx: OpContext = {
          principal: auth.principal,
          credentialId: auth.credentialId,
          sessionId: null,
          pool,
          traceId: ulid(),
          audit: { audited: false },
          onExternalDocChange,
        };
        return (await registry.execute(op, input, ctx)) as T;
      };

      // 分类条目：Markdown、CSV 数据库、附件
      const mdEntries: ZipOutputEntry[] = [];
      const csvEntries: ZipOutputEntry[] = [];
      const assetEntries: ZipOutputEntry[] = [];
      const warnings: string[] = [];
      let skipped = 0;

      for (const e of entries) {
        const lower = e.name.toLowerCase();
        if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
          mdEntries.push(e);
        } else if (lower.endsWith(".csv")) {
          csvEntries.push(e);
        } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
          skipped++;
        } else {
          assetEntries.push(e);
        }
      }

      // 去掉所有文件共享的单一顶层目录前缀，避免多余套壳
      const commonTopDirs = new Set(entries.map((e) => e.name.split("/")[0] ?? ""));
      const stripPrefix =
        commonTopDirs.size === 1 && entries.every((e) => e.name.includes("/"))
          ? `${[...commonTopDirs][0]}/`
          : "";
      const normPath = (p: string) => (stripPrefix && p.startsWith(stripPrefix) ? p.slice(stripPrefix.length) : p);

      // 1. 先上传附件（≤4MB 的文件通过 file.upload 落盘并按 sha256 去重）
      const uploadedByPath = new Map<string, { id: string; url: string; name: string }>();
      let attachmentsCount = 0;

      for (const asset of assetEntries) {
        const rel = normPath(asset.name);
        if (asset.data.length === 0) {
          skipped++;
          continue;
        }
        if (asset.data.length > 4 * 1024 * 1024) {
          warnings.push(`附件「${rel}」超过 4MB 单文件上限，已跳过`);
          skipped++;
          continue;
        }
        const { base } = splitDirAndBase(rel);
        try {
          const res = await execOp<{ file: { id: string; url: string; name: string } }>(
            "file.upload",
            {
              name: base,
              mime: guessMime(base),
              dataBase64: asset.data.toString("base64"),
            },
          );
          uploadedByPath.set(rel, res.file);
          uploadedByPath.set(asset.name, res.file);
          attachmentsCount++;
        } catch (err) {
          warnings.push(`附件「${rel}」上传失败：${err instanceof Error ? err.message : "未知错误"}`);
          skipped++;
        }
      }

      // 2. 创建本次 Notion 导入的根目录文档（避免直接散落在空间顶层）
      let importRootId: string | null = null;
      if (createRoot) {
        const cleanZipTitle = safeSegment(fileName.replace(/\.zip$/i, ""), "Notion 导入");
        const stamp = new Date().toISOString().slice(0, 10);
        const rootCreated = await execOp<{ node: { id: string } }>("node.create", {
          spaceId,
          type: "doc",
          title: `Notion 导入 · ${cleanZipTitle} (${stamp})`,
          blocks: [
            {
              type: "paragraph",
              text: `从 Notion 导出包「${fileName}」导入于 ${stamp}，下方保留原始层级目录、数据库集合与附件引用。`,
            },
          ],
        });
        importRootId = rootCreated.node.id;
      }

      // 路径目录 → Syno 容器节点 ID 映射
      const dirToNodeId = new Map<string, string>();
      if (importRootId) dirToNodeId.set("", importRootId);

      // 预建 Markdown 与 CSV 映射，识别「同名文件夹对应同名页面」的 Notion 结构
      const mdByNoExt = new Map<string, ZipOutputEntry>();
      for (const m of mdEntries) {
        const rel = normPath(m.name);
        const noExt = rel.replace(/\.(md|markdown)$/i, "");
        mdByNoExt.set(noExt, { name: rel, data: m.data });
      }

      const csvByDirPrefix = new Map<string, { entry: ZipOutputEntry; title: string; notionId: string | null }>();
      // Notion 对同一个数据库常同时导出 xxx.csv 和 xxx_all.csv；优先选 _all.csv（字段最全）
      const dedupedCsvs = new Map<string, ZipOutputEntry>();
      for (const c of csvEntries) {
        const rel = normPath(c.name);
        const key = rel.replace(/_all\.csv$/i, ".csv");
        const isAll = /_all\.csv$/i.test(rel);
        if (!dedupedCsvs.has(key) || isAll) {
          dedupedCsvs.set(key, { name: rel, data: c.data });
        }
      }

      for (const [key, entry] of dedupedCsvs) {
        const noExt = key.replace(/\.csv$/i, "");
        const { base } = splitDirAndBase(noExt);
        const { title, notionId } = stripNotionId(base);
        csvByDirPrefix.set(noExt, { entry, title, notionId });
      }

      // 确保父目录节点存在（若该目录正好有同名 .md，将在创建 md 时复用其节点 ID）
      const createdDocsByPath = new Map<string, string>(); // relPath -> nodeId
      const createdByNotionId = new Map<string, string>(); // 32-hex -> nodeId
      const createdRecordsByDbDirAndTitle = new Map<string, string>(); // `${dbDir}::${lowerTitle}` -> recordNodeId

      const ensureDirParent = async (dir: string): Promise<string | null> => {
        if (!dir) return importRootId;
        const cached = dirToNodeId.get(dir);
        if (cached) return cached;

        const { dir: grandDir, base } = splitDirAndBase(dir);
        const parentId = await ensureDirParent(grandDir);

        // 如果该目录对应一个同名 .md 页面，先建该页面作为父节点
        const matchingMd = mdByNoExt.get(dir);
        if (matchingMd) {
          const { title, notionId } = stripNotionId(base);
          const created = await execOp<{ node: { id: string } }>("node.create", {
            spaceId,
            parentId: parentId ?? undefined,
            type: "doc",
            title,
          });
          dirToNodeId.set(dir, created.node.id);
          createdDocsByPath.set(matchingMd.name, created.node.id);
          if (notionId) createdByNotionId.set(notionId, created.node.id);
          return created.node.id;
        }

        // 否则建一个目录占位文档节点
        const { title, notionId } = stripNotionId(base);
        const folderDoc = await execOp<{ node: { id: string } }>("node.create", {
          spaceId,
          parentId: parentId ?? undefined,
          type: "doc",
          title,
        });
        dirToNodeId.set(dir, folderDoc.node.id);
        if (notionId) createdByNotionId.set(notionId, folderDoc.node.id);
        return folderDoc.node.id;
      };

      // 3. 先导入所有 Notion 数据库 CSV → Syno Collection + Records
      let collectionsCount = 0;
      let recordsCount = 0;
      const dbDirs = new Set<string>();

      for (const [dbDir, dbInfo] of csvByDirPrefix) {
        const csvText = dbInfo.entry.data.toString("utf8");
        const parsed = parseCsv(csvText);
        if (parsed.length === 0) {
          skipped++;
          continue;
        }
        const headers = parsed[0]!;
        const dataRows = parsed.slice(1);
        const { dir } = splitDirAndBase(dbDir);
        const parentId = await ensureDirParent(dir);
        const { fields, converters } = inferCollectionFields(headers, dataRows);

        const colRes = await execOp<{ node: { id: string } }>("node.create", {
          spaceId,
          parentId: parentId ?? undefined,
          type: "collection",
          title: dbInfo.title,
          props: {
            schema: { fields },
          },
        });
        const colId = colRes.node.id;
        collectionsCount++;
        dbDirs.add(dbDir);
        dirToNodeId.set(dbDir, colId);
        createdDocsByPath.set(dbInfo.entry.name, colId);
        if (dbInfo.notionId) createdByNotionId.set(dbInfo.notionId, colId);

        for (const r of dataRows) {
          const recTitle = (r[0] ?? "").trim() || "未命名记录";
          const values: Record<string, unknown> = {};
          for (const conv of converters) {
            const val = conv.convert(r[conv.colIndex] ?? "");
            if (val !== null && val !== undefined) {
              values[conv.fieldId] = val;
            }
          }
          const recRes = await execOp<{ record: { id: string } }>("record.create", {
            collectionId: colId,
            values,
          });
          recordsCount++;
          createdRecordsByDbDirAndTitle.set(
            `${dbDir}::${recTitle.toLowerCase()}`,
            recRes.record.id,
          );
        }
      }

      // 4. 按路径浅到深先创建所有 Markdown 文档节点（拿到全部目标 ID，便于下一步重写双链）
      const sortedMds = [...mdByNoExt.entries()]
        .map(([noExt, entry]) => ({ noExt, entry }))
        .sort((a, b) => a.noExt.split("/").length - b.noExt.split("/").length);

      interface PendingDocBody {
        nodeId: string;
        relPath: string;
        title: string;
        rawMd: string;
        isRecordBody: boolean;
      }
      const pendingBodies: PendingDocBody[] = [];
      let docsCount = 0;

      for (const { noExt, entry } of sortedMds) {
        const { dir, base } = splitDirAndBase(noExt);
        const { title, notionId } = stripNotionId(base);
        const rawMd = entry.data.toString("utf8");

        // 若该 .md 位于某数据库同名子目录下，且标题命中某条 CSV 记录 → 回填为该记录正文！
        if (dbDirs.has(dir)) {
          const matchedRecordId = createdRecordsByDbDirAndTitle.get(
            `${dir}::${title.toLowerCase()}`,
          );
          if (matchedRecordId) {
            createdDocsByPath.set(entry.name, matchedRecordId);
            if (notionId) createdByNotionId.set(notionId, matchedRecordId);
            pendingBodies.push({
              nodeId: matchedRecordId,
              relPath: entry.name,
              title,
              rawMd,
              isRecordBody: true,
            });
            continue;
          }
        }

        let nodeId = createdDocsByPath.get(entry.name);
        if (!nodeId) {
          const parentId = await ensureDirParent(dir);
          const created = await execOp<{ node: { id: string } }>("node.create", {
            spaceId,
            parentId: parentId ?? undefined,
            type: "doc",
            title,
          });
          nodeId = created.node.id;
          createdDocsByPath.set(entry.name, nodeId);
          dirToNodeId.set(noExt, nodeId);
          if (notionId) createdByNotionId.set(notionId, nodeId);
        }
        docsCount++;
        pendingBodies.push({
          nodeId,
          relPath: entry.name,
          title,
          rawMd,
          isRecordBody: false,
        });
      }

      // 5. 第二阶段：重写每篇 Markdown 内的附件路径与内部页面双链，并写入块树
      let linkedRefsCount = 0;

      for (const item of pendingBodies) {
        const { dir } = splitDirAndBase(item.relPath);
        let md = item.rawMd.replace(/^﻿/, "");

        // 去掉与页面标题完全一致的首行 H1（Notion 导出总在第一行重复标题）
        const lines = md.split(/\r?\n/);
        if (lines[0]?.trim().startsWith("# ")) {
          const firstHeading = lines[0].trim().slice(2).trim();
          if (firstHeading === item.title) {
            md = lines.slice(1).join("\n").replace(/^\n+/, "");
          }
        }

        // 重写 Markdown 图片与链接：[text](href) / ![alt](href)
        md = md.replace(/(!?\[[^\]]*\])\(([^)\s]+)\)/g, (full, label: string, rawHref: string) => {
          if (/^(https?:|mailto:|#)/i.test(rawHref)) return full;
          const resolved = resolveRelativePath(dir, rawHref);

          // 1) 命中上传的附件（图片或文件）
          const asset = uploadedByPath.get(resolved) ?? uploadedByPath.get(`${stripPrefix}${resolved}`);
          if (asset) {
            return `${label}(${asset.url})`;
          }

          // 2) 命中内部页面（按相对路径或 Notion 32-hex ID 匹配）
          let targetNodeId = createdDocsByPath.get(resolved);
          if (!targetNodeId) {
            const hexMatch = resolved.match(/([0-9a-f]{32})(?:\.(?:md|markdown|csv))?$/i);
            if (hexMatch?.[1]) {
              targetNodeId = createdByNotionId.get(hexMatch[1].toLowerCase());
            }
          }
          if (targetNodeId) {
            linkedRefsCount++;
            return `${label}(/p/${targetNodeId})`;
          }
          return full;
        });

        const { blocks, warnings: mdWarnings } = markdownToInputWithReport(md);
        for (const w of mdWarnings) {
          if (warnings.length < 15) {
            warnings.push(`「${item.title}」：${w.message}`);
          }
        }

        const safeBlocks: InputBlock[] =
          blocks.length > 0 ? blocks : [{ type: "paragraph", text: "" }];
        await execOp("node.setBlocks", {
          nodeId: item.nodeId,
          blocks: safeBlocks,
        });
      }

      return reply.code(200).send({
        ok: true,
        rootNodeId: importRootId ?? (pendingBodies[0]?.nodeId ?? null),
        stats: {
          docs: docsCount,
          collections: collectionsCount,
          records: recordsCount,
          attachments: attachmentsCount,
          linkedRefs: linkedRefsCount,
          skipped,
        },
        warnings,
      });
    },
  );
}
