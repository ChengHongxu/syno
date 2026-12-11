/**
 * 公开分享页（只读 SSR + SEO + 密码解锁 + 访客评论 + 分享范围内附件分发）。
 *
 * 路由：
 * - GET  /s/:token               分享首页（节点分享直达该页；空间分享默认展示首篇文档）
 * - GET  /s/:token/n/:nodeId     分享范围内的子页 / 空间内任意页面
 * - POST /s/:token/unlock        校验访问密码并签发 HttpOnly HMAC 解锁 Cookie
 * - POST /s/:token/comments      提交访客评论（支持原生 HTML 表单与 JSON fetch，含 IP 限流与蜜罐）
 * - GET  /s/:token/files/:fileId 仅分发被分享范围内节点实际引用的附件
 * - GET  /s/:token/sitemap.xml   允许收录且无密码保护时输出 XML Sitemap
 * - GET  /robots.txt             搜索引擎抓取策略
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withReadClient, withSystemRead, withWorkspaceClient } from "@syno/db";
import { ulid } from "@syno/shared";
import {
  blockText,
  formatDateFieldValue,
  isBlockTree,
  isDateFieldValue,
  nodeRefTarget,
  normalizeOptionItem,
  readFileBytes,
  redactBlockTree,
  signShareUnlockToken,
  verifySharePassword,
  verifyShareUnlockToken,
  type Block,
  type BlockTree,
  type InlineNode,
  type OptionItem,
  type ShareLinkRow,
} from "@syno/operations";
import { CALLOUT_TONES, isInlineDatabaseViewType, type InlineDatabaseViewType } from "@syno/editor";
import type { Config } from "./config.js";
import { effectiveBaseUrl } from "./oauth.js";

interface SharedNodeRow {
  id: string;
  parent_id: string | null;
  type: string;
  title: string;
  doc: BlockTree | null;
  props: Record<string, unknown> | null;
  sort_key: string;
  updated_at: Date;
  created_at: Date;
}

interface TreeItem {
  node: SharedNodeRow;
  children: TreeItem[];
}

interface TocHeading {
  id: string;
  level: number;
  text: string;
}

interface PublicComment {
  id: string;
  authorName: string;
  body: string;
  blockId: string | null;
  createdAt: Date;
}

const UNLOCK_TTL_SEC = 7 * 24 * 3600;
const UNLOCK_RATE_WINDOW_MS = 5 * 60_000;
const UNLOCK_MAX_FAILURES = 10;
const COMMENT_RATE_WINDOW_MIN = 10;
const COMMENT_RATE_LIMIT = 12;

const SAFE_INLINE_SHARE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
]);

function isSafeInlineShareMime(mime: string): boolean {
  const base = mime.split(";")[0]!.trim().toLowerCase();
  if (SAFE_INLINE_SHARE_MIME.has(base)) return true;
  return base.startsWith("audio/") || base.startsWith("video/");
}

let ephemeralShareSecret: string | null = null;

function shareHmacSecret(_cfg?: Config): string {
  const configured = process.env.SYNO_SHARE_SECRET?.trim();
  if (configured) {
    return createHash("sha256").update(`syno-share-v1:${configured}`).digest("hex");
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("生产环境必须配置 SYNO_SHARE_SECRET 环境变量，禁止回退至数据库连接串");
  }
  if (!ephemeralShareSecret) {
    ephemeralShareSecret = randomBytes(32).toString("hex");
    console.warn("[share] 未设置 SYNO_SHARE_SECRET，已生成仅本次进程有效的临时签名密钥");
  }
  return createHash("sha256").update(`syno-share-v1:${ephemeralShareSecret}`).digest("hex");
}

const unlockFailureBuckets = new Map<string, number[]>();

function isUnlockRateLimited(key: string): boolean {
  const now = Date.now();
  const list = unlockFailureBuckets.get(key);
  if (!list) return false;
  const kept = list.filter((t) => now - t < UNLOCK_RATE_WINDOW_MS);
  if (kept.length === 0) {
    unlockFailureBuckets.delete(key);
    return false;
  }
  unlockFailureBuckets.set(key, kept);
  return kept.length >= UNLOCK_MAX_FAILURES;
}

function recordUnlockFailure(key: string): void {
  const now = Date.now();
  if (unlockFailureBuckets.size > 2000) {
    for (const [k, v] of unlockFailureBuckets) {
      const kept = v.filter((t) => now - t < UNLOCK_RATE_WINDOW_MS);
      if (kept.length === 0) unlockFailureBuckets.delete(k);
      else unlockFailureBuckets.set(k, kept);
    }
  }
  const kept = (unlockFailureBuckets.get(key) ?? []).filter((t) => now - t < UNLOCK_RATE_WINDOW_MS);
  kept.push(now);
  unlockFailureBuckets.set(key, kept);
}

function shareCookieName(token: string): string {
  const safe = token.replace(/[^A-Za-z0-9_-]/g, "");
  return `syno_share_${safe}`;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function wantsJson(req: FastifyRequest): boolean {
  const accept = (req.headers.accept ?? "").toLowerCase();
  const contentType = (req.headers["content-type"] ?? "").toLowerCase();
  return accept.includes("application/json") || contentType.includes("application/json");
}

function formatDateZh(d: Date): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

function isSafeExternalUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:";
  } catch {
    return false;
  }
}

function extractApiFileId(src: string): string | null {
  const m = src.match(/^\/api\/files\/([A-Za-z0-9_-]{6,64})(?:[?#].*)?$/);
  return m?.[1] ?? null;
}

function rewriteImageSrc(src: string, shareToken: string): string | null {
  const fileId = extractApiFileId(src);
  if (fileId) return `/s/${encodeURIComponent(shareToken)}/files/${encodeURIComponent(fileId)}`;
  if (isSafeExternalUrl(src)) return src;
  return null;
}

/** 从块树提取纯文本摘要（供 SEO meta description / OpenGraph） */
function extractExcerpt(tree: BlockTree | null, maxLen = 160): string {
  if (!tree || !Array.isArray(tree.root)) return "";
  const chunks: string[] = [];
  let total = 0;
  const walk = (ids: string[]) => {
    for (const id of ids) {
      if (total >= maxLen + 20) return;
      const b = tree.blocks[id];
      if (!b) continue;
      const txt = blockText(b).replace(/\s+/g, " ").trim();
      if (txt) {
        chunks.push(txt);
        total += txt.length + 1;
      }
      if (b.children?.length) walk(b.children);
    }
  };
  walk(tree.root);
  const joined = chunks.join(" ").trim();
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, maxLen - 1)}…`;
}

/** 收集节点内引用的全部 fileId（图片块、封面/图标 props 与集合记录的 file 字段） */
function collectReferencedFileIds(nodes: SharedNodeRow[]): Set<string> {
  const ids = new Set<string>();
  const scanJson = (val: unknown) => {
    if (!val) return;
    if (typeof val === "string") {
      const m = extractApiFileId(val);
      if (m) ids.add(m);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) scanJson(item);
      return;
    }
    if (typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) {
        scanJson(v);
      }
    }
  };

  for (const n of nodes) {
    if (n.doc) {
      for (const b of Object.values(n.doc.blocks ?? {})) {
        if (b.type === "fileBlock") {
          const fid = typeof b.props?.fileId === "string" ? b.props.fileId.trim() : "";
          if (fid.length >= 6 && fid.length <= 64) ids.add(fid);
        }
        scanJson(b.props);
      }
    }
    if (n.props) {
      scanJson(n.props);
    }
  }
  return ids;
}

/** 从记录节点集合中按所属集合的 file 类型字段收集文件 ID */
function collectCollectionRecordFileIds(
  collections: SharedNodeRow[],
  recordsByCollection: Map<string, SharedNodeRow[]>,
): Set<string> {
  const ids = new Set<string>();
  for (const col of collections) {
    const schema = (col.props?.schema ?? {}) as {
      fields?: Array<{ id: string; type: string; sensitive?: boolean; hidden?: boolean }>;
    };
    const fileFieldIds = (schema.fields ?? [])
      .filter((f) => f.type === "file" && !f.sensitive && !f.hidden)
      .map((f) => f.id);
    if (fileFieldIds.length === 0) continue;
    const recs = recordsByCollection.get(col.id) ?? [];
    for (const r of recs) {
      for (const fid of fileFieldIds) {
        const val = r.props?.[fid];
        if (!Array.isArray(val)) continue;
        for (const entry of val) {
          if (typeof entry === "string" && entry.length >= 6) {
            ids.add(entry);
          } else if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
            ids.add((entry as { id: string }).id);
          }
        }
      }
    }
  }
  return ids;
}

/** 为指定节点集合按需加载 doc 并按匿名只读策略剥离 block_acl deny_read 块 */
async function loadRedactedDocsByIds(
  c: PoolClient,
  workspaceId: string,
  nodeIds: string[],
): Promise<Map<string, BlockTree | null>> {
  const uniqueIds = [...new Set(nodeIds.filter(Boolean))];
  const out = new Map<string, BlockTree | null>();
  if (uniqueIds.length === 0) return out;

  const docRes = await c.query<{ id: string; doc: BlockTree | null }>(
    `select id, doc
       from nodes
      where workspace_id = $1
        and id = any($2::text[])
        and deleted_at is null`,
    [workspaceId, uniqueIds],
  );

  const aclRes = await c.query<{ node_id: string; block_id: string }>(
    `select node_id, block_id
       from block_acl
      where workspace_id = $1
        and node_id = any($2::text[])
        and effect = 'deny_read'`,
    [workspaceId, uniqueIds],
  );

  const denyByNode = new Map<string, Set<string>>();
  for (const r of aclRes.rows) {
    let s = denyByNode.get(r.node_id);
    if (!s) {
      s = new Set();
      denyByNode.set(r.node_id, s);
    }
    s.add(r.block_id);
  }

  for (const r of docRes.rows) {
    const deny = denyByNode.get(r.id);
    if (deny && r.doc && isBlockTree(r.doc)) {
      out.set(r.id, redactBlockTree(r.doc, deny));
    } else {
      out.set(r.id, r.doc);
    }
  }
  return out;
}

/** 解析分享范围内允许公开访问的全部页面/集合节点（默认不加载 doc JSONB，避免大空间侧栏/评论/sitemap 拉取 TOAST 全量正文） */
async function loadSharedScope(
  c: PoolClient,
  share: ShareLinkRow,
  opts?: { includeDoc?: boolean },
): Promise<{
  spaceName: string;
  navNodes: SharedNodeRow[];
  byId: Map<string, SharedNodeRow>;
  rootTree: TreeItem[];
  defaultNodeId: string | null;
}> {
  const includeDoc = opts?.includeDoc ?? false;
  const docCol = includeDoc ? "doc" : "null::jsonb as doc";
  const nDocCol = includeDoc ? "n.doc" : "null::jsonb as doc";

  const spaceRes = await c.query<{ name: string }>(
    "select name from spaces where id = $1 and workspace_id = $2",
    [share.space_id, share.workspace_id],
  );
  const spaceName = spaceRes.rows[0]?.name ?? "同知空间";

  let navNodes: SharedNodeRow[] = [];

  if (share.target_type === "space") {
    const res = await c.query<SharedNodeRow>(
      `select id, parent_id, type, title, ${docCol}, props, sort_key, updated_at, created_at
         from nodes
        where workspace_id = $1
          and space_id = $2
          and deleted_at is null
          and type in ('doc', 'collection')
        order by sort_key asc, created_at asc`,
      [share.workspace_id, share.space_id],
    );
    navNodes = res.rows;
  } else {
    if (!share.include_children) {
      const res = await c.query<SharedNodeRow>(
        `select id, parent_id, type, title, ${docCol}, props, sort_key, updated_at, created_at
           from nodes
          where workspace_id = $1
            and id = $2
            and deleted_at is null`,
        [share.workspace_id, share.target_id],
      );
      navNodes = res.rows;
    } else {
      const res = await c.query<SharedNodeRow>(
        `with recursive sub as (
           select id, parent_id, type, title, ${docCol}, props, sort_key, updated_at, created_at
             from nodes
            where workspace_id = $1 and id = $2 and deleted_at is null
           union all
           select n.id, n.parent_id, n.type, n.title, ${nDocCol}, n.props, n.sort_key, n.updated_at, n.created_at
             from nodes n
             join sub s on n.parent_id = s.id
            where n.workspace_id = $1
              and n.deleted_at is null
              and n.type in ('doc', 'collection')
         )
         select * from sub order by sort_key asc, created_at asc`,
        [share.workspace_id, share.target_id],
      );
      navNodes = res.rows;
    }
  }

  // 公开分享为匿名只读访问：加载正文时，任何存在 block_acl deny_read 例外的块（及其子块）一律脱敏剥离
  if (includeDoc && navNodes.length > 0) {
    const aclRes = await c.query<{ node_id: string; block_id: string }>(
      `select node_id, block_id
         from block_acl
        where workspace_id = $1
          and node_id = any($2::text[])
          and effect = 'deny_read'`,
      [share.workspace_id, navNodes.map((n) => n.id)],
    );
    if (aclRes.rows.length > 0) {
      const denyByNode = new Map<string, Set<string>>();
      for (const r of aclRes.rows) {
        let s = denyByNode.get(r.node_id);
        if (!s) {
          s = new Set();
          denyByNode.set(r.node_id, s);
        }
        s.add(r.block_id);
      }
      navNodes = navNodes.map((n) => {
        const deny = denyByNode.get(n.id);
        if (!deny || !n.doc || !isBlockTree(n.doc)) return n;
        return { ...n, doc: redactBlockTree(n.doc, deny) };
      });
    }
  }

  const byId = new Map<string, SharedNodeRow>(navNodes.map((n) => [n.id, n]));
  const items = new Map<string, TreeItem>(navNodes.map((n) => [n.id, { node: n, children: [] }]));
  const rootTree: TreeItem[] = [];

  for (const n of navNodes) {
    const item = items.get(n.id)!;
    const isShareRoot = share.target_type === "node" && n.id === share.target_id;
    if (!isShareRoot && n.parent_id && items.has(n.parent_id)) {
      items.get(n.parent_id)!.children.push(item);
    } else {
      rootTree.push(item);
    }
  }

  let defaultNodeId: string | null = null;
  if (share.target_type === "node") {
    defaultNodeId = byId.has(share.target_id) ? share.target_id : null;
  } else {
    const firstDoc = navNodes.find((n) => n.type === "doc") ?? navNodes[0] ?? null;
    defaultNodeId = firstDoc?.id ?? null;
  }

  return { spaceName, navNodes, byId, rootTree, defaultNodeId };
}

const SAFE_CSS_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\([0-9.,%\s/]+\)|var\(--[a-zA-Z0-9_-]+\)|[a-zA-Z]{3,20})$/;

function sanitizeCssColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : null;
}

function renderInlineNodes(
  nodes: InlineNode[] | undefined,
  shareToken: string,
  allowedNodeIds: ReadonlySet<string>,
): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes
    .map((n) => {
      if (n.type === "hardBreak") return "<br />";
      if (n.type === "inlineMath") {
        const latex = n.latex ?? "";
        return `<span class="doc-inline-math" data-latex="${escapeHtml(latex)}">${escapeHtml(latex)}</span>`;
      }
      if (n.type === "mention") {
        const label = `@${n.label?.trim() || "未命名页面"}`;
        const targetId = n.id?.trim() ?? "";
        if (targetId && allowedNodeIds.has(targetId)) {
          return `<a class="mention" href="/s/${encodeURIComponent(shareToken)}/n/${encodeURIComponent(targetId)}">${escapeHtml(label)}</a>`;
        }
        return `<span class="mention">${escapeHtml(label)}</span>`;
      }
      let html = escapeHtml(n.text ?? "");
      for (const mark of n.marks ?? []) {
        const type = typeof mark === "string" ? mark : mark.type;
        const attrs = typeof mark === "string" ? {} : mark.attrs ?? {};
        switch (type) {
          case "bold":
          case "strong":
            html = `<strong>${html}</strong>`;
            break;
          case "italic":
          case "em":
            html = `<em>${html}</em>`;
            break;
          case "strike":
          case "s":
            html = `<s>${html}</s>`;
            break;
          case "code":
            html = `<code class="inline-code">${html}</code>`;
            break;
          case "underline":
            html = `<u>${html}</u>`;
            break;
          case "subscript":
            html = `<sub>${html}</sub>`;
            break;
          case "superscript":
            html = `<sup>${html}</sup>`;
            break;
          case "highlight": {
            const bg = sanitizeCssColor(attrs.color);
            html = `<mark class="doc-highlight"${bg ? ` style="background-color:${escapeHtml(bg)}"` : ""}>${html}</mark>`;
            break;
          }
          case "textStyle": {
            const fg = sanitizeCssColor(attrs.color);
            if (fg) html = `<span style="color:${escapeHtml(fg)}">${html}</span>`;
            break;
          }
          case "link": {
            const rawHref = typeof attrs.href === "string" ? attrs.href.trim() : "";
            const rawTitle = typeof attrs.title === "string" && attrs.title.trim() ? attrs.title.trim() : "";
            const titleAttr = rawTitle ? ` title="${escapeHtml(rawTitle)}"` : "";
            const targetNodeId = rawHref ? nodeRefTarget(rawHref) : null;
            if (targetNodeId) {
              if (allowedNodeIds.has(targetNodeId)) {
                const hashMatch = rawHref.match(/(#[A-Za-z0-9_-]+)$/);
                const hash = hashMatch ? `#b-${escapeHtml(hashMatch[1]!.slice(1))}` : "";
                html = `<a class="internal-link" href="/s/${encodeURIComponent(shareToken)}/n/${encodeURIComponent(targetNodeId)}${hash}"${titleAttr}>${html}</a>`;
              } else {
                html = `<span class="internal-ref" title="该链接指向未在此次分享范围内的内部页面">${html}</span>`;
              }
            } else if (rawHref && isSafeExternalUrl(rawHref)) {
              html = `<a href="${escapeHtml(rawHref)}"${titleAttr} target="_blank" rel="noopener noreferrer">${html}</a>`;
            }
            break;
          }
          default:
            break;
        }
      }
      return html;
    })
    .join("");
}

function isSafeCssBackground(raw: string): boolean {
  const v = raw.trim();
  if (!v || v.length > 300) return false;
  if (/url\s*\(|expression|import|javascript:/i.test(v)) return false;
  return /^[#a-zA-Z0-9(),.%\s+-]+$/.test(v);
}

function renderPageCoverHtml(props: Record<string, unknown> | null, shareToken: string): string {
  const raw = props?.cover;
  if (!raw) return "";

  let kind = "";
  let value = "";
  let pos = 50;

  if (typeof raw === "string") {
    value = raw.trim();
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    kind = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    value =
      typeof obj.value === "string"
        ? obj.value.trim()
        : typeof obj.url === "string"
          ? obj.url.trim()
          : "";
    const rawPos =
      typeof obj.position === "number"
        ? obj.position
        : typeof obj.y === "number"
          ? obj.y
          : typeof obj.offsetY === "number"
            ? obj.offsetY
            : 50;
    if (Number.isFinite(rawPos)) pos = Math.min(100, Math.max(0, Math.round(rawPos)));
  }

  if (!value) return "";

  const looksLikeImage =
    kind === "image" ||
    kind === "url" ||
    kind === "upload" ||
    value.startsWith("/api/files/") ||
    /^https?:\/\//i.test(value);

  if (looksLikeImage) {
    const safeSrc = rewriteImageSrc(value, shareToken);
    if (!safeSrc) return "";
    return `<div class="doc-cover"><img src="${escapeHtml(safeSrc)}" alt="" style="object-position:50% ${pos}%" loading="lazy" /></div>`;
  }

  if (isSafeCssBackground(value)) {
    return `<div class="doc-cover doc-cover-fill" style="background:${escapeHtml(value)}" aria-hidden="true"></div>`;
  }
  return "";
}

function renderPageIconHtml(
  props: Record<string, unknown> | null,
  shareToken: string,
  hasCover: boolean,
): string {
  const raw = props?.icon;
  if (!raw) return "";

  let kind = "";
  let value = "";
  if (typeof raw === "string") {
    value = raw.trim();
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    kind = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
    value =
      typeof obj.value === "string"
        ? obj.value.trim()
        : typeof obj.emoji === "string"
          ? obj.emoji.trim()
          : "";
  }
  if (!value) return "";

  const cls = `doc-page-icon${hasCover ? " over-cover" : ""}`;
  if (kind === "image" || value.startsWith("/api/files/") || /^https?:\/\//i.test(value)) {
    const safeSrc = rewriteImageSrc(value, shareToken);
    if (!safeSrc) return "";
    return `<div class="${cls}" aria-hidden="true"><img src="${escapeHtml(safeSrc)}" alt="" loading="lazy" /></div>`;
  }
  return `<div class="${cls}" aria-hidden="true">${escapeHtml(value)}</div>`;
}

interface InlineDbRenderedPreview {
  title: string;
  html: string;
  linkHref: string;
}

const INLINE_DB_VIEW_LABELS: Record<InlineDatabaseViewType, string> = {
  table: "表格视图",
  kanban: "看板视图",
  calendar: "日历视图",
  list: "列表视图",
};

function renderBlockTreeHtml(
  tree: BlockTree | null,
  ctx: {
    shareToken: string;
    allowedNodeIds: ReadonlySet<string>;
    nodesById: ReadonlyMap<string, SharedNodeRow>;
    inlineDatabases?: ReadonlyMap<string, InlineDbRenderedPreview>;
  },
): { html: string; toc: TocHeading[]; hasInlineToc: boolean } {
  const toc: TocHeading[] = [];
  let hasInlineToc = false;
  if (!tree || !Array.isArray(tree.root) || tree.root.length === 0) {
    return {
      html: `<p class="empty-doc">此页面暂无正文内容。</p>`,
      toc,
      hasInlineToc,
    };
  }

  // 先扫描一遍全部标题，保证位于文档前部的 toc 目录块也能拿到完整标题列表
  const collectHeadings = (ids: string[], depth: number): void => {
    if (depth > 10) return;
    for (const id of ids) {
      const b = tree.blocks[id];
      if (!b) continue;
      if (b.type === "heading") {
        const rawLevel = Number(b.props?.level ?? 2);
        const level = rawLevel === 1 ? 1 : rawLevel === 3 ? 3 : 2;
        const plain = blockText(b).trim();
        if (plain) toc.push({ id: `b-${escapeHtml(b.id)}`, level, text: plain });
      }
      if (b.children?.length) collectHeadings(b.children, depth + 1);
    }
  };
  collectHeadings(tree.root, 0);

  const renderNode = (id: string, depth: number): string => {
    if (depth > 10) return "";
    const b: Block | undefined = tree.blocks[id];
    if (!b) return "";
    const inline = renderInlineNodes(b.content, ctx.shareToken, ctx.allowedNodeIds);
    const childrenHtml = (b.children ?? []).map((cid) => renderNode(cid, depth + 1)).join("");
    const safeId = `b-${escapeHtml(b.id)}`;

    switch (b.type) {
      case "heading": {
        const rawLevel = Number(b.props?.level ?? 2);
        const level = rawLevel === 1 ? 1 : rawLevel === 3 ? 3 : 2;
        return `<h${level} id="${safeId}" class="doc-h${level}">${inline || "&nbsp;"}<a class="heading-anchor" href="#${safeId}" aria-label="复制标题锚点">#</a></h${level}>${childrenHtml}`;
      }
      case "paragraph": {
        if (!inline && !childrenHtml) return `<p id="${safeId}" class="doc-p doc-p-empty">&nbsp;</p>`;
        return `<p id="${safeId}" class="doc-p">${inline}</p>${childrenHtml}`;
      }
      case "bulletList":
        return `<ul id="${safeId}" class="doc-ul">${childrenHtml}</ul>`;
      case "orderedList": {
        const start = Number(b.props?.start ?? 1);
        const startAttr = Number.isFinite(start) && start > 1 ? ` start="${Math.floor(start)}"` : "";
        return `<ol id="${safeId}" class="doc-ol"${startAttr}>${childrenHtml}</ol>`;
      }
      case "listItem":
        return `<li id="${safeId}">${inline}${childrenHtml}</li>`;
      case "taskList":
        return `<ul id="${safeId}" class="doc-tasks">${childrenHtml}</ul>`;
      case "taskItem": {
        const checked = Boolean(b.props?.checked);
        return `<li id="${safeId}" class="doc-task${checked ? " is-checked" : ""}"><span class="task-box" aria-hidden="true">${checked ? "✓" : ""}</span><div class="task-content">${inline}${childrenHtml}</div></li>`;
      }
      case "blockquote":
        return `<blockquote id="${safeId}" class="doc-quote">${inline}${childrenHtml}</blockquote>`;
      case "codeBlock": {
        const lang = typeof b.props?.language === "string" && b.props.language.trim() ? b.props.language.trim() : "text";
        const wrap = b.props?.wrap === true;
        const code = escapeHtml(blockText(b));
        return `<figure id="${safeId}" class="doc-code${wrap ? " is-wrap" : ""}"><figcaption class="doc-code-lang">${escapeHtml(lang)}</figcaption><pre${wrap ? ' style="white-space:pre-wrap;word-break:break-word"' : ""}><code>${code}</code></pre></figure>`;
      }
      case "callout": {
        const tone = typeof b.props?.tone === "string" ? b.props.tone : "note";
        const allowedTone =
          (CALLOUT_TONES as readonly string[]).includes(tone) || ["ok", "neutral"].includes(tone)
            ? tone
            : "note";
        const icon =
          typeof b.props?.icon === "string"
            ? b.props.icon
            : typeof b.props?.emoji === "string"
              ? b.props.emoji
              : "";
        return `<aside id="${safeId}" class="doc-callout tone-${escapeHtml(allowedTone)}" data-tone="${escapeHtml(allowedTone)}">${icon ? `<span class="callout-icon" aria-hidden="true">${escapeHtml(icon)}</span>` : ""}<div class="callout-body">${inline}${childrenHtml}</div></aside>`;
      }
      case "toggle": {
        const summaryContent = Array.isArray(b.props?.summaryContent)
          ? renderInlineNodes(b.props.summaryContent as InlineNode[], ctx.shareToken, ctx.allowedNodeIds)
          : "";
        const summary =
          summaryContent ||
          (typeof b.props?.summary === "string" && b.props.summary.trim()
            ? escapeHtml(b.props.summary.trim())
            : inline || "展开内容");
        const isOpen = b.props?.open !== false;
        const rawLevel = Number(b.props?.level ?? 0);
        const level = rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? rawLevel : 0;
        const levelCls = level > 0 ? ` doc-toggle-h${level}` : "";
        const levelAttr = level > 0 ? ` data-level="${level}"` : "";
        return `<details id="${safeId}" class="doc-toggle${levelCls}"${levelAttr}${isOpen ? " open" : ""}><summary>${summary}</summary><div class="toggle-body">${childrenHtml}</div></details>`;
      }
      case "columnList":
        return `<div id="${safeId}" class="doc-columns">${childrenHtml}</div>`;
      case "column": {
        const rawW = b.props?.width;
        const wStyle =
          typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0
            ? ` style="flex:${rawW} 1 0%"`
            : "";
        return `<div id="${safeId}" class="doc-column"${wStyle}>${childrenHtml}</div>`;
      }
      case "mathBlock": {
        const latex = typeof b.props?.latex === "string" ? b.props.latex : "";
        return `<div id="${safeId}" class="doc-math-block" data-latex="${escapeHtml(latex)}"><code>${escapeHtml(latex)}</code></div>`;
      }
      case "bookmark": {
        const rawUrl = typeof b.props?.url === "string" ? b.props.url.trim() : "";
        const safeHref = rawUrl && isSafeExternalUrl(rawUrl) ? rawUrl : "";
        const title =
          (typeof b.props?.title === "string" && b.props.title.trim()) || rawUrl || "网页书签";
        const desc = typeof b.props?.description === "string" ? b.props.description.trim() : "";
        const favicon =
          typeof b.props?.favicon === "string" && isSafeExternalUrl(b.props.favicon.trim())
            ? b.props.favicon.trim()
            : "";
        const image =
          typeof b.props?.image === "string" && isSafeExternalUrl(b.props.image.trim())
            ? b.props.image.trim()
            : "";
        const inner = `<div class="doc-bookmark-info"><div class="doc-bookmark-title">${escapeHtml(title)}</div>${desc ? `<div class="doc-bookmark-desc">${escapeHtml(desc)}</div>` : ""}<div class="doc-bookmark-url">${favicon ? `<img class="doc-bookmark-fav" src="${escapeHtml(favicon)}" alt="" loading="lazy" />` : ""}<span>${escapeHtml(rawUrl)}</span></div></div>${image ? `<div class="doc-bookmark-thumb"><img src="${escapeHtml(image)}" alt="" loading="lazy" /></div>` : ""}`;
        if (safeHref) {
          return `<a id="${safeId}" class="doc-bookmark" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
        }
        return `<div id="${safeId}" class="doc-bookmark">${inner}</div>`;
      }
      case "fileBlock": {
        const fileId = typeof b.props?.fileId === "string" ? b.props.fileId.trim() : "";
        const name = (typeof b.props?.name === "string" && b.props.name.trim()) || "附件文件";
        const rawSize = Number(b.props?.size ?? 0);
        const sizeLabel =
          Number.isFinite(rawSize) && rawSize > 0
            ? rawSize >= 1024 * 1024
              ? `${(rawSize / (1024 * 1024)).toFixed(1)} MB`
              : rawSize >= 1024
                ? `${(rawSize / 1024).toFixed(1)} KB`
                : `${Math.floor(rawSize)} B`
            : "";
        const caption = typeof b.props?.caption === "string" ? b.props.caption.trim() : "";
        const href = fileId ? `/s/${encodeURIComponent(ctx.shareToken)}/files/${encodeURIComponent(fileId)}` : "";
        const body = `<span class="doc-file-icon" aria-hidden="true">📎</span><div class="doc-file-meta"><div class="doc-file-name">${escapeHtml(name)}</div>${sizeLabel ? `<div class="doc-file-size">${escapeHtml(sizeLabel)}</div>` : ""}</div>`;
        const card = href
          ? `<a class="doc-file-card" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${body}</a>`
          : `<div class="doc-file-card">${body}</div>`;
        return `<figure id="${safeId}" class="doc-file-block">${card}${caption ? `<figcaption class="doc-file-caption">${escapeHtml(caption)}</figcaption>` : ""}</figure>`;
      }
      case "subpage": {
        const nodeId = typeof b.props?.nodeId === "string" ? b.props.nodeId.trim() : "";
        const targetNode = nodeId ? ctx.nodesById.get(nodeId) : undefined;
        const title =
          (typeof b.props?.title === "string" && b.props.title.trim()) ||
          targetNode?.title ||
          "子页面";
        const icon = typeof b.props?.icon === "string" && b.props.icon.trim() ? b.props.icon.trim() : "📄";
        if (nodeId && ctx.allowedNodeIds.has(nodeId)) {
          const href = `/s/${encodeURIComponent(ctx.shareToken)}/n/${encodeURIComponent(nodeId)}`;
          return `<a id="${safeId}" class="doc-subpage" href="${escapeHtml(href)}"><span class="doc-subpage-icon" aria-hidden="true">${escapeHtml(icon)}</span><span class="doc-subpage-title">${escapeHtml(title)}</span></a>`;
        }
        return `<div id="${safeId}" class="doc-subpage doc-subpage-muted"><span class="doc-subpage-icon" aria-hidden="true">${escapeHtml(icon)}</span><span class="doc-subpage-title">${escapeHtml(title)}</span></div>`;
      }
      case "horizontalRule":
        return `<hr id="${safeId}" class="doc-hr" />`;
      case "toc": {
        hasInlineToc = true;
        if (toc.length === 0) {
          return `<nav id="${safeId}" class="toc-box doc-toc-block" aria-label="目录"><div class="toc-title">目录</div><p class="toc-empty">当前页面暂无标题</p></nav>`;
        }
        const items = toc
          .map((h) => `<li class="toc-l${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`)
          .join("");
        return `<nav id="${safeId}" class="toc-box doc-toc-block" aria-label="目录"><div class="toc-title">目录</div><ul class="toc-list">${items}</ul></nav>`;
      }
      case "image": {
        const rawSrc = typeof b.props?.src === "string" ? b.props.src.trim() : "";
        const safeSrc = rawSrc ? rewriteImageSrc(rawSrc, ctx.shareToken) : null;
        const alt = typeof b.props?.alt === "string" ? b.props.alt : "";
        const caption =
          typeof b.props?.caption === "string" && b.props.caption.trim()
            ? b.props.caption.trim()
            : typeof b.props?.title === "string"
              ? b.props.title
              : "";
        const rawWidth = typeof b.props?.width === "number" && Number.isFinite(b.props.width) && b.props.width > 0
          ? b.props.width
          : null;
        const widthStyle = rawWidth ? ` style="width:${rawWidth <= 100 ? `${rawWidth}%` : `${rawWidth}px`}"` : "";
        const align =
          b.props?.align === "left" || b.props?.align === "right" || b.props?.align === "center"
            ? b.props.align
            : "center";
        const rawHref = typeof b.props?.href === "string" ? b.props.href.trim() : "";
        const imgTitle = typeof b.props?.title === "string" && b.props.title.trim() ? b.props.title.trim() : "";
        const titleAttr = imgTitle ? ` title="${escapeHtml(imgTitle)}"` : "";
        if (!safeSrc) return "";
        const imgTag = `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt)}"${titleAttr}${widthStyle} loading="lazy" />`;
        const wrappedImg =
          rawHref && isSafeExternalUrl(rawHref)
            ? `<a href="${escapeHtml(rawHref)}"${titleAttr} target="_blank" rel="noopener noreferrer">${imgTag}</a>`
            : imgTag;
        return `<figure id="${safeId}" class="doc-img align-${align}" data-align="${align}">${wrappedImg}${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ""}</figure>`;
      }
      case "table":
        return `<div id="${safeId}" class="doc-table-wrap"><table class="doc-table"><tbody>${childrenHtml}</tbody></table></div>`;
      case "tableRow":
        return `<tr>${childrenHtml}</tr>`;
      case "tableHeader":
      case "tableCell": {
        const tag = b.type === "tableHeader" ? "th" : "td";
        const rawColspan = b.props?.colspan;
        const colspan =
          typeof rawColspan === "number" && Number.isInteger(rawColspan) && rawColspan > 1
            ? rawColspan
            : null;
        const rawRowspan = b.props?.rowspan;
        const rowspan =
          typeof rawRowspan === "number" && Number.isInteger(rawRowspan) && rawRowspan > 1
            ? rawRowspan
            : null;
        const rawAlign = b.props?.align;
        const align =
          rawAlign === "left" || rawAlign === "center" || rawAlign === "right" ? rawAlign : null;
        const bg = sanitizeCssColor(b.props?.backgroundColor);
        const styles: string[] = [];
        if (align) styles.push(`text-align:${align}`);
        if (bg) styles.push(`background-color:${escapeHtml(bg)}`);
        const attrs: string[] = [];
        if (colspan) attrs.push(`colspan="${colspan}"`);
        if (rowspan) attrs.push(`rowspan="${rowspan}"`);
        if (styles.length > 0) attrs.push(`style="${styles.join(";")}"`);
        const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
        return `<${tag}${attrStr}>${inline}${childrenHtml}</${tag}>`;
      }
      case "embedBlock": {
        const targetNodeId = typeof b.props?.targetNodeId === "string" ? b.props.targetNodeId.trim() : "";
        const targetBlockId = typeof b.props?.targetBlockId === "string" ? b.props.targetBlockId.trim() : "";
        const targetNode = targetNodeId ? ctx.nodesById.get(targetNodeId) : undefined;
        if (!targetNode) {
          return `<div id="${safeId}" class="doc-embed doc-embed-muted">同步嵌入块（源内容未包含在本次分享范围内）</div>`;
        }
        const targetBlock = targetBlockId ? targetNode.doc?.blocks?.[targetBlockId] : undefined;
        const previewText = targetBlock
          ? blockText(targetBlock).trim()
          : extractExcerpt(targetNode.doc, 180);
        const href = `/s/${encodeURIComponent(ctx.shareToken)}/n/${encodeURIComponent(targetNode.id)}${targetBlockId ? `#b-${encodeURIComponent(targetBlockId)}` : ""}`;
        return `<aside id="${safeId}" class="doc-embed"><div class="doc-embed-head"><span class="doc-embed-badge">同步嵌入</span><a href="${href}">${escapeHtml(targetNode.title || "无标题")}</a></div><div class="doc-embed-body">${escapeHtml(previewText || "点击查看原页面")}</div></aside>`;
      }
      case "inlineDatabase": {
        const collectionId =
          typeof b.props?.collectionId === "string" ? b.props.collectionId.trim() : "";
        const viewType: InlineDatabaseViewType = isInlineDatabaseViewType(b.props?.viewType)
          ? b.props.viewType
          : "table";
        const linked = b.props?.linked === true;
        const badgeText = linked ? "链接数据库" : "内联数据库";
        const viewLabel = INLINE_DB_VIEW_LABELS[viewType];
        const preview = collectionId ? ctx.inlineDatabases?.get(collectionId) : undefined;
        if (!preview) {
          return `<aside id="${safeId}" class="doc-inline-db doc-inline-db-muted" data-collection-id="${escapeHtml(collectionId)}" data-view-type="${escapeHtml(viewType)}" data-linked="${linked ? "true" : "false"}"><div class="doc-inline-db-head"><span class="doc-inline-db-badge">${badgeText}</span><span class="doc-inline-db-title">关联数据库不可用</span><span class="doc-inline-db-view">${escapeHtml(viewLabel)}</span></div><p class="doc-inline-db-note">目标数据库不存在或未包含在本次分享范围内。</p></aside>`;
        }
        return `<section id="${safeId}" class="doc-inline-db" data-collection-id="${escapeHtml(collectionId)}" data-view-type="${escapeHtml(viewType)}" data-linked="${linked ? "true" : "false"}"><header class="doc-inline-db-head"><span class="doc-inline-db-badge">${badgeText}</span><a class="doc-inline-db-title" href="${escapeHtml(preview.linkHref)}">${escapeHtml(preview.title || "未命名数据库")}</a><span class="doc-inline-db-view">${escapeHtml(viewLabel)}</span></header><div class="doc-inline-db-body">${preview.html}</div></section>`;
      }
      default:
        return `<div id="${safeId}" class="doc-p">${inline}${childrenHtml}</div>`;
    }
  };

  const html = tree.root.map((id) => renderNode(id, 0)).join("\n");
  return { html, toc, hasInlineToc };
}

interface ShareCollectionFieldDef {
  id: string;
  name: string;
  type: string;
  sensitive?: boolean;
  hidden?: boolean;
  options?: Array<OptionItem | { value: string; label?: string; color?: string; group?: string }>;
}

function findCollectionOptionMeta(
  field: ShareCollectionFieldDef,
  label: string,
): { color?: string; group?: string } {
  for (const rawOpt of field.options ?? []) {
    if (typeof rawOpt === "string") {
      if (rawOpt === label) return {};
      continue;
    }
    if ("label" in rawOpt && typeof rawOpt.label === "string") {
      const norm = normalizeOptionItem(rawOpt as OptionItem);
      if (norm.label === label) return { color: norm.color, group: norm.group };
    } else if ("value" in rawOpt && (rawOpt.value === label || rawOpt.label === label)) {
      return { color: rawOpt.color, group: rawOpt.group };
    }
  }
  return {};
}

function renderCollectionPill(
  label: string,
  meta: { color?: string; group?: string },
  isStatus = false,
): string {
  const safeColor = meta.color && /^[a-zA-Z0-9_-]{1,24}$/.test(meta.color) ? meta.color : "";
  const safeGroup = meta.group && /^(todo|in_progress|complete)$/.test(meta.group) ? meta.group : "";
  const attrs = [
    `class="tag-pill${isStatus ? " status-pill" : ""}"`,
    safeColor ? `data-color="${escapeHtml(safeColor)}"` : "",
    safeGroup ? `data-group="${escapeHtml(safeGroup)}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const dot = isStatus ? `<span class="status-dot" aria-hidden="true"></span>` : "";
  return `<span ${attrs}>${dot}${escapeHtml(label)}</span>`;
}

function formatCollectionFieldCell(
  field: ShareCollectionFieldDef,
  val: unknown,
  shareToken: string,
  fileMap: ReadonlyMap<string, { name: string }>,
): string {
  if (val === null || val === undefined || val === "") return `<span class="cell-empty">—</span>`;
  if (field.type === "checkbox") return val ? "✓ 是" : "否";
  if (field.type === "url" && typeof val === "string" && isSafeExternalUrl(val)) {
    return `<a href="${escapeHtml(val)}" target="_blank" rel="noopener noreferrer">${escapeHtml(val)}</a>`;
  }
  if (field.type === "select" && typeof val === "string") {
    return renderCollectionPill(val, findCollectionOptionMeta(field, val), false);
  }
  if (field.type === "status" && typeof val === "string") {
    return renderCollectionPill(val, findCollectionOptionMeta(field, val), true);
  }
  if ((field.type === "multiSelect" || field.type === "multi_select") && Array.isArray(val)) {
    return val
      .map((v) => {
        const text = String(v);
        return renderCollectionPill(text, findCollectionOptionMeta(field, text), false);
      })
      .join(" ");
  }
  if (field.type === "date" || isDateFieldValue(val)) {
    const formatted = formatDateFieldValue(val);
    return formatted ? escapeHtml(formatted) : `<span class="cell-empty">—</span>`;
  }
  if (field.type === "file" && Array.isArray(val)) {
    return val
      .map((item) => {
        const fid = typeof item === "string" ? item : (item as { id?: string })?.id;
        if (!fid) return "";
        const name = fileMap.get(fid)?.name ?? "附件";
        return `<a class="file-chip" href="/s/${encodeURIComponent(shareToken)}/files/${encodeURIComponent(fid)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>`;
      })
      .filter(Boolean)
      .join(" ");
  }
  if (typeof val === "object") return escapeHtml(JSON.stringify(val));
  return escapeHtml(String(val));
}

/** 渲染单条 record 节点的结构化属性卡片（只读 SSR） */
async function renderRecordPropsHtml(
  c: PoolClient,
  share: ShareLinkRow,
  recordNode: SharedNodeRow,
): Promise<{ html: string; summary: string }> {
  const props = recordNode.props ?? {};
  let fields: ShareCollectionFieldDef[] = [];
  let hasParentSchema = false;
  if (recordNode.parent_id) {
    const colRes = await c.query<{ props: Record<string, unknown> | null }>(
      "select props from nodes where id = $1 and workspace_id = $2 and type = 'collection' and deleted_at is null",
      [recordNode.parent_id, share.workspace_id],
    );
    const schema = (colRes.rows[0]?.props?.schema ?? {}) as { fields?: ShareCollectionFieldDef[] };
    if (Array.isArray(schema.fields) && schema.fields.length > 0) {
      hasParentSchema = true;
    }
    fields = (schema.fields ?? []).filter(
      (f) => f.type !== "relation" && f.type !== "rollup" && !f.sensitive && !f.hidden,
    );
  }

  const fileIds = new Set<string>();
  for (const f of fields) {
    if (f.type !== "file") continue;
    const val = props[f.id];
    if (!Array.isArray(val)) continue;
    for (const item of val) {
      if (typeof item === "string") fileIds.add(item);
      else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
        fileIds.add((item as { id: string }).id);
      }
    }
  }
  const fileMap = new Map<string, { name: string }>();
  if (fileIds.size > 0) {
    const fRes = await c.query<{ id: string; name: string }>(
      "select id, name from files where workspace_id = $1 and id = any($2::text[]) and deleted_at is null",
      [share.workspace_id, Array.from(fileIds)],
    );
    for (const r of fRes.rows) fileMap.set(r.id, { name: r.name });
  }

  if (fields.length === 0) {
    if (hasParentSchema) return { html: "", summary: "" };
    const ignored = new Set(["icon", "cover", "pageStyle", "font", "fullWidth", "smallText"]);
    const entries = Object.entries(props).filter(
      ([k, v]) => !ignored.has(k) && v !== null && v !== undefined && v !== "",
    );
    if (entries.length === 0) return { html: "", summary: "" };
    const rows = entries
      .map(
        ([k, v]) =>
          `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(typeof v === "object" ? JSON.stringify(v) : String(v))}</td></tr>`,
      )
      .join("");
    return {
      html: `<section class="record-props-card" aria-label="记录属性"><table class="record-props-table"><tbody>${rows}</tbody></table></section>`,
      summary: entries
        .slice(0, 3)
        .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(" · "),
    };
  }

  const rowsHtml = fields
    .map(
      (f) =>
        `<tr><th>${escapeHtml(f.name)}</th><td>${formatCollectionFieldCell(f, props[f.id], share.token, fileMap)}</td></tr>`,
    )
    .join("");
  const summaryParts = fields
    .map((f) => {
      const v = props[f.id];
      if (v === null || v === undefined || v === "") return "";
      const txt = Array.isArray(v)
        ? v.join(", ")
        : isDateFieldValue(v)
          ? formatDateFieldValue(v)
          : String(v);
      return txt ? `${f.name}: ${txt}` : "";
    })
    .filter(Boolean)
    .slice(0, 3);

  return {
    html: `<section class="record-props-card" aria-label="记录属性"><table class="record-props-table"><tbody>${rowsHtml}</tbody></table></section>`,
    summary: summaryParts.join(" · "),
  };
}

/** 扫描文档块树中的 inlineDatabase 块，为分享范围内可见的集合预渲染只读表格预览 */
async function loadInlineDatabasesPreview(
  c: PoolClient,
  share: ShareLinkRow,
  tree: BlockTree | null,
  nodesById: ReadonlyMap<string, SharedNodeRow>,
): Promise<Map<string, InlineDbRenderedPreview>> {
  const result = new Map<string, InlineDbRenderedPreview>();
  if (!tree || !tree.blocks) return result;
  const colIds = new Set<string>();
  for (const b of Object.values(tree.blocks)) {
    if (b.type !== "inlineDatabase") continue;
    const cid = typeof b.props?.collectionId === "string" ? b.props.collectionId.trim() : "";
    if (cid) colIds.add(cid);
  }
  for (const cid of colIds) {
    const colNode = nodesById.get(cid);
    if (!colNode || colNode.type !== "collection") continue;
    const rendered = await renderCollectionHtml(c, share, colNode);
    result.set(cid, {
      title: colNode.title || "未命名数据库",
      html: rendered.html,
      linkHref: `/s/${encodeURIComponent(share.token)}/n/${encodeURIComponent(colNode.id)}`,
    });
  }
  return result;
}

/** 将集合节点渲染为只读数据表 HTML */
async function renderCollectionHtml(
  c: PoolClient,
  share: ShareLinkRow,
  collectionNode: SharedNodeRow,
): Promise<{ html: string; excerpt: string }> {
  const schema = (collectionNode.props?.schema ?? {}) as {
    fields?: ShareCollectionFieldDef[];
  };
  const fields = (schema.fields ?? []).filter(
    (f) => f.type !== "relation" && f.type !== "rollup" && !f.sensitive && !f.hidden,
  );

  const recRes = await c.query<SharedNodeRow>(
    `select id, parent_id, type, title, doc, props, sort_key, updated_at, created_at
       from nodes
      where workspace_id = $1 and parent_id = $2 and type = 'record' and deleted_at is null
      order by sort_key asc, created_at asc
      limit 300`,
    [share.workspace_id, collectionNode.id],
  );
  const records = recRes.rows;

  // 收集文件字段引用的元数据，用于展示文件名和下载链接
  const fileIds = new Set<string>();
  for (const f of fields) {
    if (f.type !== "file") continue;
    for (const r of records) {
      const val = r.props?.[f.id];
      if (!Array.isArray(val)) continue;
      for (const item of val) {
        if (typeof item === "string") fileIds.add(item);
        else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          fileIds.add((item as { id: string }).id);
        }
      }
    }
  }
  const fileMap = new Map<string, { name: string }>();
  if (fileIds.size > 0) {
    const fRes = await c.query<{ id: string; name: string }>(
      "select id, name from files where workspace_id = $1 and id = any($2::text[]) and deleted_at is null",
      [share.workspace_id, Array.from(fileIds)],
    );
    for (const r of fRes.rows) fileMap.set(r.id, { name: r.name });
  }

  if (records.length === 0) {
    return {
      html: `<p class="empty-doc">该集合暂无记录。</p>`,
      excerpt: `${collectionNode.title || "数据集合"}（暂无记录）`,
    };
  }

  const headHtml = `<tr><th>标题</th>${fields.map((f) => `<th>${escapeHtml(f.name)}</th>`).join("")}</tr>`;
  const rowsHtml = records
    .map(
      (r) =>
        `<tr><td class="col-title">${escapeHtml(r.title || "无标题")}</td>${fields
          .map((f) => `<td>${formatCollectionFieldCell(f, r.props?.[f.id], share.token, fileMap)}</td>`)
          .join("")}</tr>`,
    )
    .join("");

  return {
    html: `<div class="doc-table-wrap"><table class="doc-table collection-table"><thead>${headHtml}</thead><tbody>${rowsHtml}</tbody></table></div>`,
    excerpt: `${collectionNode.title || "数据集合"} · 共 ${records.length} 条记录`,
  };
}

function renderSidebarTree(
  items: TreeItem[],
  shareToken: string,
  activeNodeId: string | null,
  depth = 0,
): string {
  if (items.length === 0) return "";
  return `<ul class="nav-list depth-${Math.min(depth, 4)}">${items
    .map((it) => {
      const active = it.node.id === activeNodeId;
      const href = `/s/${encodeURIComponent(shareToken)}/n/${encodeURIComponent(it.node.id)}`;
      const badge = it.node.type === "collection" ? `<span class="nav-kind">表</span>` : "";
      const children = it.children.length > 0 ? renderSidebarTree(it.children, shareToken, activeNodeId, depth + 1) : "";
      return `<li><a class="nav-link${active ? " is-active" : ""}" href="${href}"${active ? ' aria-current="page"' : ""}><span class="nav-title">${escapeHtml(it.node.title || "无标题")}</span>${badge}</a>${children}</li>`;
    })
    .join("")}</ul>`;
}

/** 复用 Syno 纸墨设计系统（apps/web/src/styles/tokens.css 真实色值） */
const SHARE_CSS = `
:root {
  --paper: #ffffff;
  --surface: #ffffff;
  --surface-sunk: #f9f8f7;
  --hover: rgba(33,27,23,0.05);
  --hairline: #e6e5e3;
  --hairline-soft: rgba(42,28,0,0.07);
  --ink: #2c2c2b;
  --ink-2: #75726e;
  --ink-3: #75726f;
  --agent: #0F7A6C;
  --agent-wash: #E8F2EF;
  --agent-ink: #0B5A50;
  --accent: #2783de;
  --code-ink: #cf5148;
  --code-bg: rgba(66,35,3,0.035);
  --danger: #B3261E;
  --warn: #9A5B00;
  --ok: #2E6B3A;
  --notion-bg-gray: #f1f1ef;
  --notion-bg-brown: #f4eeee;
  --notion-bg-orange: #fbecdd;
  --notion-bg-yellow: #fbf3db;
  --notion-bg-green: #edf3ec;
  --notion-bg-teal: #e6f4f3;
  --notion-bg-blue: #e7f3f8;
  --notion-bg-purple: #f6f3f9;
  --notion-bg-pink: #faf1f5;
  --notion-bg-red: #fdebec;
  --font-ui: "Inter", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", system-ui, -apple-system, sans-serif;
  --font-body: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-serif: "Source Serif 4", "Noto Serif SC", "Songti SC", "Source Han Serif SC", Georgia, serif;
  --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --paper: #191919;
    --surface: #202020;
    --surface-sunk: #202020;
    --hover: rgba(255,255,255,0.06);
    --hairline: #383836;
    --hairline-soft: rgba(255,255,243,0.082);
    --ink: #f0efed;
    --ink-2: #ada9a3;
    --ink-3: #898782;
    --agent: #5FC7B6;
    --agent-wash: #1A3430;
    --agent-ink: #7FD9CA;
    --code-ink: #f28b82;
    --code-bg: rgba(255,255,255,0.045);
    --danger: #E57373;
    --warn: #F4A836;
    --ok: #66BB6A;
    --notion-bg-gray: #2f2f2f;
    --notion-bg-brown: #4a3228;
    --notion-bg-orange: #5c3b23;
    --notion-bg-yellow: #564328;
    --notion-bg-green: #243d30;
    --notion-bg-teal: #1d3b3c;
    --notion-bg-blue: #1d3247;
    --notion-bg-purple: #39274a;
    --notion-bg-pink: #4a2439;
    --notion-bg-red: #522626;
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --paper: #191919;
  --surface: #202020;
  --surface-sunk: #202020;
  --hover: rgba(255,255,255,0.06);
  --hairline: #383836;
  --hairline-soft: rgba(255,255,243,0.082);
  --ink: #f0efed;
  --ink-2: #ada9a3;
  --ink-3: #898782;
  --agent: #5FC7B6;
  --agent-wash: #1A3430;
  --agent-ink: #7FD9CA;
  --code-ink: #f28b82;
  --code-bg: rgba(255,255,255,0.045);
  --danger: #E57373;
  --warn: #F4A836;
  --ok: #66BB6A;
  --notion-bg-gray: #2f2f2f;
  --notion-bg-brown: #4a3228;
  --notion-bg-orange: #5c3b23;
  --notion-bg-yellow: #564328;
  --notion-bg-green: #243d30;
  --notion-bg-teal: #1d3b3c;
  --notion-bg-blue: #1d3247;
  --notion-bg-purple: #39274a;
  --notion-bg-pink: #4a2439;
  --notion-bg-red: #522626;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-ui);
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.topbar {
  position: sticky; top: 0; z-index: 20;
  display: flex; align-items: center; gap: 12px;
  height: 52px; padding: 0 20px;
  background: var(--paper);
  border-bottom: 1px solid var(--hairline);
}
.brand {
  display: inline-flex; align-items: center; gap: 8px;
  font-weight: 600; font-size: 14px; color: var(--ink);
  white-space: nowrap;
}
.brand-dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--agent); display: inline-block;
}
.readonly-pill {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: var(--agent-wash); color: var(--agent-ink);
  font-weight: 500;
}
.topbar-spacer { flex: 1; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 32px; padding: 0 10px; border-radius: 6px;
  border: 1px solid var(--hairline); background: transparent;
  color: var(--ink-2); font: inherit; font-size: 12px; cursor: pointer;
}
.icon-btn:hover { background: var(--hover); color: var(--ink); }
.menu-toggle { display: none; }
.layout {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  min-height: calc(100vh - 52px);
}
.layout.no-sidebar { grid-template-columns: minmax(0, 1fr); }
.sidebar {
  background: var(--surface-sunk);
  border-right: 1px solid var(--hairline);
  padding: 16px 12px;
  overflow-y: auto;
  max-height: calc(100vh - 52px);
  position: sticky; top: 52px;
}
.sidebar-label {
  font-size: 11px; font-weight: 600; letter-spacing: 0.04em;
  color: var(--ink-3); text-transform: uppercase;
  margin: 0 0 8px 8px;
}
.nav-list { list-style: none; margin: 0; padding: 0; }
.nav-list .nav-list { padding-left: 14px; }
.nav-link {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  padding: 6px 8px; border-radius: 6px; color: var(--ink-2);
  font-size: 13.5px; line-height: 1.4;
}
.nav-link:hover { background: var(--hover); color: var(--ink); text-decoration: none; }
.nav-link.is-active { background: var(--hover); color: var(--ink); font-weight: 600; }
.nav-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-kind {
  font-size: 10px; padding: 1px 5px; border-radius: 4px;
  border: 1px solid var(--hairline); color: var(--ink-3); flex-shrink: 0;
}
.main {
  min-width: 0;
  padding: 36px 28px 72px;
  display: flex; justify-content: center;
}
.article-shell { width: 100%; max-width: 740px; }
.meta-row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
  font-size: 12.5px; color: var(--ink-3); margin-bottom: 12px;
}
.doc-cover {
  margin: 0 0 20px; border-radius: 10px; overflow: hidden;
  height: 200px; border: 1px solid var(--hairline-soft);
  background: var(--surface-sunk);
}
.doc-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.doc-page-icon {
  font-size: 48px; line-height: 1.1; margin: 0 0 12px;
  display: inline-flex; align-items: center; justify-content: center;
}
.doc-page-icon img { width: 52px; height: 52px; border-radius: 8px; object-fit: cover; display: block; }
.doc-page-icon.over-cover {
  margin-top: -46px; position: relative; z-index: 1;
  background: var(--paper); border-radius: 10px; padding: 4px 8px;
}
.doc-title {
  margin: 0 0 20px; font-size: 32px; line-height: 1.25;
  font-weight: 700; letter-spacing: -0.02em; color: var(--ink);
}
.toc-box {
  margin: 0 0 24px; padding: 12px 16px;
  background: var(--surface-sunk); border: 1px solid var(--hairline);
  border-radius: 8px; font-size: 13px;
}
.doc-toc-block { margin: 16px 0; font-family: var(--font-ui); }
.toc-empty { margin: 0; font-size: 12.5px; color: var(--ink-3); }
.toc-title { font-weight: 600; color: var(--ink-2); margin-bottom: 6px; font-size: 12px; }
.toc-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.toc-l2 { padding-left: 12px; }
.toc-l3 { padding-left: 24px; }
.prose { font-family: var(--font-body); font-size: 16.5px; line-height: 1.8; color: var(--ink); }
.doc-p { margin: 0 0 14px; }
.doc-p-empty { margin: 0 0 8px; }
.doc-h1, .doc-h2, .doc-h3 {
  font-family: var(--font-ui); font-weight: 700; color: var(--ink);
  margin: 28px 0 12px; line-height: 1.35; position: relative;
}
.doc-h1 { font-size: 24px; }
.doc-h2 { font-size: 20px; }
.doc-h3 { font-size: 17px; }
.heading-anchor {
  margin-left: 8px; opacity: 0; font-weight: 400; color: var(--ink-3);
  font-size: 0.85em; transition: opacity 120ms;
}
.doc-h1:hover .heading-anchor, .doc-h2:hover .heading-anchor, .doc-h3:hover .heading-anchor { opacity: 1; }
.doc-ul, .doc-ol { margin: 0 0 14px; padding-left: 24px; }
.doc-ul li, .doc-ol li { margin: 4px 0; }
.doc-tasks { list-style: none; margin: 0 0 14px; padding: 0; }
.doc-task { display: flex; align-items: flex-start; gap: 10px; margin: 6px 0; }
.task-box {
  width: 18px; height: 18px; margin-top: 5px; border-radius: 4px; flex-shrink: 0;
  border: 1.5px solid var(--hairline); display: inline-flex; align-items: center; justify-content: center;
  font-size: 12px; font-family: var(--font-ui);
}
.doc-task.is-checked .task-box { background: var(--agent); border-color: var(--agent); color: #fff; }
.doc-task.is-checked .task-content { color: var(--ink-2); text-decoration: line-through; }
.doc-quote {
  margin: 16px 0; padding: 4px 0 4px 16px;
  border-left: 3px solid var(--hairline); color: var(--ink-2);
}
.inline-code {
  font-family: var(--font-mono); font-size: 0.86em;
  color: var(--code-ink); background: var(--code-bg);
  padding: 2px 5px; border-radius: 4px;
}
.doc-code {
  margin: 16px 0; border-radius: 8px; border: 1px solid var(--hairline);
  background: var(--code-bg); overflow: hidden;
}
.doc-code-lang {
  font-family: var(--font-mono); font-size: 11px; color: var(--ink-3);
  padding: 6px 12px; border-bottom: 1px solid var(--hairline-soft);
}
.doc-code pre {
  margin: 0; padding: 14px; overflow-x: auto;
  font-family: var(--font-mono); font-size: 13.5px; line-height: 1.55;
}
.doc-callout {
  display: flex; gap: 10px; margin: 16px 0; padding: 12px 14px;
  border-radius: 8px; border: 1px solid var(--hairline);
  background: var(--surface-sunk); font-family: var(--font-ui); font-size: 14.5px;
}
.doc-callout.tone-warn { border-left: 3px solid var(--warn); }
.doc-callout.tone-danger { border-left: 3px solid var(--danger); }
.doc-callout.tone-ok { border-left: 3px solid var(--ok); }
.doc-callout.tone-info { border-left: 3px solid var(--agent); }
.doc-toggle {
  margin: 14px 0; padding: 10px 14px;
  border: 1px solid var(--hairline); border-radius: 8px;
}
.doc-toggle summary { cursor: pointer; font-family: var(--font-ui); font-weight: 500; }
.toggle-body { margin-top: 8px; }
.doc-hr { border: none; border-top: 1px solid var(--hairline); margin: 24px 0; }
.doc-img { margin: 18px 0; }
.doc-img img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--hairline); display: block; }
.doc-img figcaption { font-family: var(--font-ui); font-size: 12.5px; color: var(--ink-3); margin-top: 6px; }
.doc-table-wrap { overflow-x: auto; margin: 18px 0; }
.doc-table {
  width: 100%; border-collapse: collapse; font-family: var(--font-ui); font-size: 14px;
}
.doc-table th, .doc-table td {
  border: 1px solid var(--hairline); padding: 8px 10px; text-align: left; vertical-align: top;
}
.doc-table th { background: var(--surface-sunk); font-weight: 600; color: var(--ink-2); }
.col-title { font-weight: 500; }
.cell-empty { color: var(--ink-3); }
.tag-pill, .file-chip {
  display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 1px 8px; border-radius: 999px;
  background: var(--surface-sunk); border: 1px solid var(--hairline); color: var(--ink);
  margin: 1px 2px;
}
.status-dot {
  width: 6px; height: 6px; border-radius: 50%; background: var(--ink-3); flex-shrink: 0;
}
.status-pill[data-group="in_progress"] .status-dot { background: #2f74c0; }
.status-pill[data-group="complete"] .status-dot { background: #0f7a6c; }
.doc-embed {
  margin: 16px 0; padding: 12px 14px; border-radius: 8px;
  border: 1px solid var(--hairline); background: var(--surface-sunk);
  font-family: var(--font-ui); font-size: 14px;
}
.doc-embed-muted { color: var(--ink-3); font-style: italic; }
.doc-embed-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; font-weight: 600; }
.doc-embed-badge {
  font-size: 11px; padding: 1px 6px; border-radius: 4px;
  background: var(--agent-wash); color: var(--agent-ink);
}
.doc-inline-db {
  margin: 20px 0; border-radius: 8px;
  border: 1px solid var(--hairline); background: var(--surface);
  overflow: hidden; font-family: var(--font-ui);
}
.doc-inline-db-muted {
  background: var(--surface-sunk); color: var(--ink-3);
}
.doc-inline-db-head {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 14px; border-bottom: 1px solid var(--hairline-soft);
  background: var(--surface-sunk); font-size: 13.5px;
}
.doc-inline-db-badge {
  font-size: 11px; padding: 1px 6px; border-radius: 4px;
  background: var(--agent-wash); color: var(--agent-ink); font-weight: 500;
}
.doc-inline-db-title { font-weight: 600; color: var(--ink); }
.doc-inline-db-view { margin-left: auto; font-size: 12px; color: var(--ink-3); }
.doc-inline-db-body { padding: 8px 12px 12px; }
.doc-inline-db-body .doc-table-wrap { margin: 0; }
.doc-inline-db-note { margin: 0; padding: 10px 14px; font-size: 13px; color: var(--ink-3); }
.doc-toggle-h1 > summary { font-size: 1.5em; font-weight: 700; }
.doc-toggle-h2 > summary { font-size: 1.25em; font-weight: 600; }
.doc-toggle-h3 > summary { font-size: 1.1em; font-weight: 600; }
.doc-columns { display: flex; gap: 16px; margin: 12px 0; align-items: flex-start; }
.doc-column { flex: 1 1 0%; min-width: 0; }
@media (max-width: 720px) { .doc-columns { flex-direction: column; } }
.doc-math-block { margin: 12px 0; padding: 14px 16px; border-radius: 6px; background: var(--surface-2, #f7f7f5); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; text-align: center; overflow-x: auto; }
.doc-inline-math { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 1px 4px; border-radius: 3px; background: var(--surface-2, #f7f7f5); }
.doc-bookmark { display: flex; justify-content: space-between; align-items: stretch; gap: 12px; margin: 10px 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; text-decoration: none; color: inherit; }
.doc-bookmark-info { padding: 12px 14px; min-width: 0; flex: 1; }
.doc-bookmark-title { font-weight: 600; font-size: 14px; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.doc-bookmark-desc { margin-top: 4px; font-size: 12px; color: var(--ink-2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.doc-bookmark-url { margin-top: 6px; display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.doc-bookmark-fav { width: 14px; height: 14px; flex-shrink: 0; }
.doc-bookmark-thumb { width: 160px; flex-shrink: 0; }
.doc-bookmark-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.doc-file-block { margin: 10px 0; }
.doc-file-card { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 8px; text-decoration: none; color: inherit; }
.doc-file-name { font-size: 14px; font-weight: 500; color: var(--ink); }
.doc-file-size { font-size: 12px; color: var(--ink-3); }
.doc-file-caption { margin-top: 4px; font-size: 12px; color: var(--ink-3); }
.doc-subpage { display: flex; align-items: center; gap: 8px; padding: 8px 12px; margin: 6px 0; border-radius: 6px; border: 1px solid var(--border); text-decoration: none; color: var(--ink); }
.doc-subpage-muted { opacity: 0.7; }
.doc-subpage-title { font-weight: 500; }
.record-props-card {
  margin: 0 0 24px; padding: 12px 14px; border-radius: 8px;
  border: 1px solid var(--hairline); background: var(--surface-sunk);
  font-family: var(--font-ui); font-size: 13.5px;
}
.record-props-table { width: 100%; border-collapse: collapse; }
.record-props-table th, .record-props-table td {
  text-align: left; padding: 6px 8px; vertical-align: top;
  border-bottom: 1px solid var(--hairline-soft);
}
.record-props-table tr:last-child th, .record-props-table tr:last-child td { border-bottom: none; }
.record-props-table th { width: 140px; color: var(--ink-2); font-weight: 500; white-space: nowrap; }
.internal-ref { border-bottom: 1px dashed var(--ink-3); color: var(--ink-2); }
.empty-doc { color: var(--ink-3); font-family: var(--font-ui); }

.comments-section {
  margin-top: 48px; padding-top: 28px;
  border-top: 1px solid var(--hairline);
}
.comments-title { margin: 0 0 16px; font-size: 18px; font-weight: 600; }
.comment-list { list-style: none; margin: 0 0 24px; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.comment-card {
  padding: 12px 14px; border-radius: 8px;
  border: 1px solid var(--hairline); background: var(--surface-sunk);
}
.comment-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
  margin-bottom: 6px; font-size: 13px;
}
.comment-author { font-weight: 600; color: var(--ink); }
.comment-time { font-size: 12px; color: var(--ink-3); }
.comment-body { margin: 0; font-size: 14.5px; white-space: pre-wrap; word-break: break-word; }
.comment-form {
  display: flex; flex-direction: column; gap: 12px;
  padding: 16px; border-radius: 8px; border: 1px solid var(--hairline);
  background: var(--surface);
}
.form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.field label { display: block; font-size: 12.5px; color: var(--ink-2); margin-bottom: 4px; }
.field input, .field textarea {
  width: 100%; padding: 8px 10px; border-radius: 6px;
  border: 1px solid var(--hairline); background: var(--paper); color: var(--ink);
  font: inherit; font-size: 14px;
}
.field textarea { min-height: 88px; resize: vertical; }
.hp-field { position: absolute; left: -9999px; opacity: 0; pointer-events: none; }
.btn-primary {
  align-self: flex-start; height: 36px; padding: 0 16px; border-radius: 6px;
  border: none; background: #0F7A6C; color: #ffffff;
  font: inherit; font-size: 13.5px; font-weight: 500; cursor: pointer;
}
.btn-primary:hover { filter: brightness(1.06); }
.form-msg { font-size: 13px; margin: 0; }
.form-msg.is-err { color: var(--danger); }
.form-msg.is-ok { color: var(--ok); }

.gate-wrap {
  min-height: 100vh; display: flex; align-items: center; justify-content: center;
  padding: 24px; background: var(--surface-sunk);
}
.gate-card {
  width: 100%; max-width: 400px; padding: 28px;
  border-radius: 12px; border: 1px solid var(--hairline);
  background: var(--surface);
}
.gate-title { margin: 0 0 8px; font-size: 20px; font-weight: 700; }
.gate-desc { margin: 0 0 18px; font-size: 13.5px; color: var(--ink-2); }
.gate-form { display: flex; flex-direction: column; gap: 12px; }

.footer {
  margin-top: 56px; padding-top: 16px; border-top: 1px solid var(--hairline-soft);
  font-size: 12px; color: var(--ink-3);
  display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}

@media (max-width: 860px) {
  .menu-toggle { display: inline-flex; }
  .layout { grid-template-columns: minmax(0, 1fr); }
  .sidebar {
    position: fixed; left: 0; top: 52px; bottom: 0; width: 270px; z-index: 30;
    transform: translateX(-100%); transition: transform 180ms ease;
    box-shadow: 0 12px 30px rgba(0,0,0,0.2);
  }
  .sidebar.is-open { transform: translateX(0); }
  .main { padding: 24px 16px 56px; }
  .doc-title { font-size: 26px; }
  .form-row { grid-template-columns: 1fr; }
}
`;

const SHARE_CLIENT_JS = `
(function(){
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem("syno-share-theme");
    if (saved === "dark" || saved === "light") root.setAttribute("data-theme", saved);
  } catch (e) {}
  var themeBtn = document.getElementById("syno-theme-toggle");
  if (themeBtn) {
    themeBtn.addEventListener("click", function(){
      var cur = root.getAttribute("data-theme");
      var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      var next = cur ? (cur === "dark" ? "light" : "dark") : (prefersDark ? "light" : "dark");
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("syno-share-theme", next); } catch (e) {}
    });
  }
  var menuBtn = document.getElementById("syno-menu-toggle");
  var sidebar = document.getElementById("syno-sidebar");
  if (menuBtn && sidebar) {
    menuBtn.addEventListener("click", function(){
      var open = sidebar.classList.toggle("is-open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
  }
})();
`;

function renderErrorPage(opts: {
  title: string;
  heading: string;
  message: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)} — 同知 Syno</title>
  <meta name="robots" content="noindex, nofollow" />
  <style>${SHARE_CSS}</style>
</head>
<body>
  <main class="gate-wrap">
    <section class="gate-card">
      <div class="brand" style="margin-bottom:14px"><span class="brand-dot"></span><span>同知 Syno</span></div>
      <h1 class="gate-title">${escapeHtml(opts.heading)}</h1>
      <p class="gate-desc">${escapeHtml(opts.message)}</p>
    </section>
  </main>
</body>
</html>`;
}

function renderPasswordGatePage(opts: {
  shareToken: string;
  shareTitle: string;
  nextPath: string;
  errorMsg?: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>需要访问密码 · ${escapeHtml(opts.shareTitle)} — 同知 Syno</title>
  <meta name="robots" content="noindex, nofollow" />
  <style>${SHARE_CSS}</style>
</head>
<body>
  <main class="gate-wrap">
    <section class="gate-card">
      <div class="brand" style="margin-bottom:14px"><span class="brand-dot"></span><span>同知 Syno · 受保护分享</span></div>
      <h1 class="gate-title">${escapeHtml(opts.shareTitle)}</h1>
      <p class="gate-desc">该公开分享链接已设置访问密码，请输入密码后继续阅读。</p>
      <form class="gate-form" method="post" action="/s/${encodeURIComponent(opts.shareToken)}/unlock">
        <input type="hidden" name="next" value="${escapeHtml(opts.nextPath)}" />
        <div class="field">
          <label for="share-password">访问密码</label>
          <input id="share-password" name="password" type="password" required autocomplete="current-password" autofocus placeholder="请输入分享密码" />
        </div>
        ${opts.errorMsg ? `<p class="form-msg is-err" role="alert">${escapeHtml(opts.errorMsg)}</p>` : ""}
        <button type="submit" class="btn-primary">验证并查看</button>
      </form>
    </section>
  </main>
</body>
</html>`;
}

function renderSharePageHtml(opts: {
  share: ShareLinkRow;
  siteTitle: string;
  spaceName: string;
  pageTitle: string;
  pageIconHtml?: string;
  pageCoverHtml?: string;
  excerpt: string;
  canonicalUrl: string;
  updatedAt: Date;
  sidebarHtml: string;
  hasSidebar: boolean;
  toc: TocHeading[];
  hasInlineToc?: boolean;
  contentHtml: string;
  activeNodeId: string;
  comments: PublicComment[];
  commentStatus?: "ok" | "err";
  commentMsg?: string;
}): string {
  const indexable = opts.share.allow_indexing && !opts.share.password_hash;
  const robots = indexable ? "index, follow" : "noindex, nofollow";
  const fullTitle =
    opts.pageTitle === opts.siteTitle
      ? `${opts.pageTitle} — 同知 Syno`
      : `${opts.pageTitle} · ${opts.siteTitle} — 同知 Syno`;

  const jsonLd = indexable
    ? `<script type="application/ld+json">${safeJsonLd({
        "@context": "https://schema.org",
        "@type": "Article",
        headline: opts.pageTitle,
        description: opts.excerpt || opts.pageTitle,
        dateModified: opts.updatedAt.toISOString(),
        url: opts.canonicalUrl,
        publisher: {
          "@type": "Organization",
          name: "同知 Syno",
        },
      })}</script>`
    : "";

  const tocHtml =
    !opts.hasInlineToc && opts.toc.length >= 2
      ? `<nav class="toc-box" aria-label="目录"><div class="toc-title">目录</div><ul class="toc-list">${opts.toc
          .map(
            (h) =>
              `<li class="toc-l${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`,
          )
          .join("")}</ul></nav>`
      : "";

  const commentsHtml = opts.share.allow_comments
    ? `<section id="comments" class="comments-section" aria-label="访客评论">
        <h2 class="comments-title">访客评论（${opts.comments.length}）</h2>
        ${
          opts.comments.length === 0
            ? `<p class="empty-doc" style="margin-bottom:16px">还没有访客评论，欢迎留下你的想法。</p>`
            : `<ul class="comment-list">${opts.comments
                .map(
                  (c) => `<li class="comment-card" id="comment-${escapeHtml(c.id)}">
                    <div class="comment-head">
                      <span class="comment-author">${escapeHtml(c.authorName)}</span>
                      <time class="comment-time" datetime="${c.createdAt.toISOString()}">${escapeHtml(formatDateZh(c.createdAt))}</time>
                    </div>
                    <p class="comment-body">${escapeHtml(c.body)}</p>
                  </li>`,
                )
                .join("")}</ul>`
        }
        <form class="comment-form" method="post" action="/s/${encodeURIComponent(opts.share.token)}/comments">
          <input type="hidden" name="nodeId" value="${escapeHtml(opts.activeNodeId)}" />
          <input type="text" name="website" class="hp-field" tabindex="-1" autocomplete="off" />
          <div class="form-row">
            <div class="field">
              <label for="c-name">昵称（必填）</label>
              <input id="c-name" name="authorName" type="text" required maxlength="60" placeholder="怎么称呼你？" />
            </div>
            <div class="field">
              <label for="c-contact">联系方式（选填，仅作者可见）</label>
              <input id="c-contact" name="authorContact" type="text" maxlength="120" placeholder="邮箱或微信号（不会公开展示）" />
            </div>
          </div>
          <div class="field">
            <label for="c-body">评论内容</label>
            <textarea id="c-body" name="body" required maxlength="2000" placeholder="写下你的反馈或补充建议…"></textarea>
          </div>
          ${
            opts.commentMsg
              ? `<p class="form-msg ${opts.commentStatus === "ok" ? "is-ok" : "is-err"}" role="status">${escapeHtml(opts.commentMsg)}</p>`
              : ""
          }
          <button type="submit" class="btn-primary">发表评论</button>
        </form>
      </section>`
    : "";

  const expiryBadge = opts.share.expires_at
    ? `<span>有效期至 ${escapeHtml(formatDateZh(opts.share.expires_at))}</span>`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(fullTitle)}</title>
  <meta name="description" content="${escapeHtml(opts.excerpt || opts.pageTitle)}" />
  <meta name="robots" content="${robots}" />
  <link rel="canonical" href="${escapeHtml(opts.canonicalUrl)}" />
  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="${escapeHtml(opts.siteTitle)}" />
  <meta property="og:title" content="${escapeHtml(opts.pageTitle)}" />
  <meta property="og:description" content="${escapeHtml(opts.excerpt || opts.pageTitle)}" />
  <meta property="og:url" content="${escapeHtml(opts.canonicalUrl)}" />
  <meta name="twitter:card" content="summary" />
  <meta name="twitter:title" content="${escapeHtml(opts.pageTitle)}" />
  <meta name="twitter:description" content="${escapeHtml(opts.excerpt || opts.pageTitle)}" />
  ${jsonLd}
  <style>${SHARE_CSS}</style>
</head>
<body>
  <header class="topbar">
    ${
      opts.hasSidebar
        ? `<button type="button" id="syno-menu-toggle" class="icon-btn menu-toggle" aria-expanded="false" aria-controls="syno-sidebar">目录</button>`
        : ""
    }
    <a class="brand" href="/s/${encodeURIComponent(opts.share.token)}">
      <span class="brand-dot" aria-hidden="true"></span>
      <span>${escapeHtml(opts.siteTitle)}</span>
    </a>
    <span class="readonly-pill">${opts.share.target_type === "space" ? "空间只读分享" : "公开只读分享"}</span>
    <span class="topbar-spacer"></span>
    <button type="button" id="syno-theme-toggle" class="icon-btn" title="切换深浅色主题">明暗切换</button>
  </header>
  <div class="layout${opts.hasSidebar ? "" : " no-sidebar"}">
    ${
      opts.hasSidebar
        ? `<aside id="syno-sidebar" class="sidebar" aria-label="分享导航">
            <div class="sidebar-label">${escapeHtml(opts.spaceName)}</div>
            ${opts.sidebarHtml}
          </aside>`
        : ""
    }
    <main class="main">
      <article class="article-shell">
        ${opts.pageCoverHtml ?? ""}
        <div class="meta-row">
          <span>更新于 ${escapeHtml(formatDateZh(opts.updatedAt))}</span>
          ${expiryBadge}
          ${opts.share.password_hash ? `<span>密码保护</span>` : ""}
        </div>
        ${opts.pageIconHtml ?? ""}
        <h1 class="doc-title">${escapeHtml(opts.pageTitle)}</h1>
        ${tocHtml}
        <div class="prose">${opts.contentHtml}</div>
        ${commentsHtml}
        <footer class="footer">
          <span>由 同知 Syno 公开分享（只读）</span>
          <span>访问量 ${Number(opts.share.view_count ?? 0) + 1}</span>
        </footer>
      </article>
    </main>
  </div>
  <script>${SHARE_CLIENT_JS}</script>
</body>
</html>`;
}

async function resolveShareByToken(pool: Pool, token: string): Promise<ShareLinkRow | null> {
  const res = await withSystemRead(pool, (c) =>
    c.query<ShareLinkRow>("select * from share_links where token = $1", [token]),
  );
  return res.rows[0] ?? null;
}

function checkShareAvailability(
  share: ShareLinkRow | null,
): { ok: true; share: ShareLinkRow } | { ok: false; status: number; title: string; heading: string; message: string } {
  if (!share) {
    return {
      ok: false,
      status: 404,
      title: "分享链接不存在",
      heading: "找不到此分享页面",
      message: "链接可能拼写有误，或发布者已删除该内容。",
    };
  }
  if (share.revoked_at) {
    return {
      ok: false,
      status: 410,
      title: "分享已撤销",
      heading: "此公开分享已关闭",
      message: "发布者已撤销该分享链接，外部访问权限已失效。",
    };
  }
  if (share.expires_at && share.expires_at.getTime() <= Date.now()) {
    return {
      ok: false,
      status: 410,
      title: "分享已过期",
      heading: "此分享链接已过期",
      message: `该链接已于 ${formatDateZh(share.expires_at)} 过期，请联系发布者获取新的链接。`,
    };
  }
  return { ok: true, share };
}

function isUnlocked(req: FastifyRequest, cfg: Config, share: ShareLinkRow): boolean {
  if (!share.password_hash) return true;
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[shareCookieName(share.token)];
  return verifyShareUnlockToken(shareHmacSecret(cfg), raw, share.id, share.password_version);
}

export function registerPublicShareRoutes(app: FastifyInstance, cfg: Config, pool: Pool): void {
  // 支持原生 HTML 表单提交（application/x-www-form-urlencoded），无需引入额外依赖
  if (!app.hasContentTypeParser("application/x-www-form-urlencoded")) {
    app.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, body, done) => {
        try {
          const params = new URLSearchParams(String(body));
          const obj: Record<string, string> = {};
          for (const [k, v] of params.entries()) obj[k] = v;
          done(null, obj);
        } catch (err) {
          done(err as Error);
        }
      },
    );
  }

  app.get("/robots.txt", async (_req, reply) => {
    const body = [
      "User-agent: *",
      "Allow: /s/",
      "Disallow: /api/",
      "Disallow: /oauth/",
      "Disallow: /mcp",
      "Disallow: /collab",
      "",
    ].join("\n");
    return reply.header("content-type", "text/plain; charset=utf-8").send(body);
  });

  const handleRenderShare = async (
    req: FastifyRequest,
    reply: FastifyReply,
    token: string,
    requestedNodeId?: string,
  ) => {
    const shareRow = await resolveShareByToken(pool, token);
    const avail = checkShareAvailability(shareRow);
    if (!avail.ok) {
      return reply
        .code(avail.status)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .send(renderErrorPage(avail));
    }
    const share = avail.share;
    const base = effectiveBaseUrl(req, cfg);
    const currentPath = requestedNodeId
      ? `/s/${encodeURIComponent(share.token)}/n/${encodeURIComponent(requestedNodeId)}`
      : `/s/${encodeURIComponent(share.token)}`;

    if (!isUnlocked(req, cfg, share)) {
      const gateTitle = share.title || (share.target_type === "space" ? "受保护的空间分享" : "受保护的公开文档");
      return reply
        .code(200)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header("x-robots-tag", "noindex, nofollow")
        .send(
          renderPasswordGatePage({
            shareToken: share.token,
            shareTitle: gateTitle,
            nextPath: currentPath,
          }),
        );
    }

    const page = await withReadClient(pool, share.workspace_id, async (c) => {
      const scope = await loadSharedScope(c, share, { includeDoc: false });
      const activeNodeId = requestedNodeId ?? scope.defaultNodeId;
      const activeNode = activeNodeId ? scope.byId.get(activeNodeId) : undefined;

      if (!activeNode) return null;

      // 仅为当前渲染页（及其内联 embedBlock 引用到的分享内目标页）按需加载脱敏后的 doc
      if (activeNode.type !== "collection") {
        const loadedActive = await loadRedactedDocsByIds(c, share.workspace_id, [activeNode.id]);
        activeNode.doc = loadedActive.get(activeNode.id) ?? null;
        if (activeNode.doc && isBlockTree(activeNode.doc)) {
          const embedTargetIds: string[] = [];
          for (const blk of Object.values(activeNode.doc.blocks ?? {})) {
            if (blk.type === "embedBlock") {
              const tid = typeof blk.props?.targetNodeId === "string" ? blk.props.targetNodeId.trim() : "";
              if (tid && tid !== activeNode.id && scope.byId.has(tid)) {
                embedTargetIds.push(tid);
              }
            }
          }
          if (embedTargetIds.length > 0) {
            const embedDocs = await loadRedactedDocsByIds(c, share.workspace_id, embedTargetIds);
            for (const [tid, doc] of embedDocs) {
              const target = scope.byId.get(tid);
              if (target) target.doc = doc;
            }
          }
        }
      }

      const siteTitle = share.title || (share.target_type === "space" ? scope.spaceName : activeNode.title || "同知分享");
      const allowedIds = new Set(scope.byId.keys());

      let contentHtml = "";
      let toc: TocHeading[] = [];
      let hasInlineToc = false;
      let excerpt = "";

      if (activeNode.type === "collection") {
        const rendered = await renderCollectionHtml(c, share, activeNode);
        contentHtml = rendered.html;
        excerpt = rendered.excerpt;
      } else {
        const inlineDatabases = await loadInlineDatabasesPreview(c, share, activeNode.doc, scope.byId);
        let propsHtml = "";
        let propsSummary = "";
        if (activeNode.type === "record") {
          const propsRendered = await renderRecordPropsHtml(c, share, activeNode);
          propsHtml = propsRendered.html;
          propsSummary = propsRendered.summary;
        }
        const hasDocBlocks = Boolean(activeNode.doc && Array.isArray(activeNode.doc.root) && activeNode.doc.root.length > 0);
        if (hasDocBlocks || !propsHtml) {
          const rendered = renderBlockTreeHtml(activeNode.doc, {
            shareToken: share.token,
            allowedNodeIds: allowedIds,
            nodesById: scope.byId,
            inlineDatabases,
          });
          contentHtml = propsHtml ? `${propsHtml}\n${rendered.html}` : rendered.html;
          toc = rendered.toc;
          hasInlineToc = rendered.hasInlineToc;
          excerpt = extractExcerpt(activeNode.doc) || propsSummary;
        } else {
          contentHtml = propsHtml;
          excerpt = propsSummary;
        }
      }

      const comments: PublicComment[] = share.allow_comments
        ? (
            await c.query<{
              id: string;
              author_name: string;
              body: string;
              block_id: string | null;
              created_at: Date;
            }>(
              `select id, author_name, body, block_id, created_at
                 from share_comments
                where share_id = $1 and node_id = $2 and status = 'visible'
                order by created_at asc
                limit 200`,
              [share.id, activeNode.id],
            )
          ).rows.map((r) => ({
            id: r.id,
            authorName: r.author_name,
            body: r.body,
            blockId: r.block_id,
            createdAt: r.created_at,
          }))
        : [];

      return { scope, activeNode, siteTitle, contentHtml, toc, hasInlineToc, excerpt, comments };
    });
    if (!page) {
      return reply
        .code(404)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .send(
          renderErrorPage({
            title: "页面不存在",
            heading: "页面不在当前分享范围内",
            message: "该页面可能已被删除，或未被包含在此分享链接中。",
          }),
        );
    }

    const { scope, activeNode, siteTitle, contentHtml, toc, hasInlineToc, excerpt, comments } = page;

    // 异步递增浏览计数，不阻塞响应体
    void withWorkspaceClient(pool, share.workspace_id, (c) => c.query(
      "update share_links set view_count = view_count + 1, last_viewed_at = now() where id = $1",
      [share.id],
    )).catch(() => {});

    const q = (req.query ?? {}) as { comment?: string; msg?: string };
    const commentStatus = q.comment === "ok" ? "ok" : q.comment === "err" ? "err" : undefined;
    const commentMsg =
      commentStatus === "ok"
        ? "评论已发布，感谢反馈！"
        : commentStatus === "err"
          ? (q.msg || "提交失败，请检查内容后重试")
          : undefined;

    const hasSidebar = share.target_type === "space" || scope.navNodes.length > 1;
    const sidebarHtml = hasSidebar ? renderSidebarTree(scope.rootTree, share.token, activeNode.id) : "";
    const canonicalUrl = `${base}${currentPath}`;

    const pageCoverHtml = renderPageCoverHtml(activeNode.props, share.token);
    const pageIconHtml = renderPageIconHtml(activeNode.props, share.token, Boolean(pageCoverHtml));

    const html = renderSharePageHtml({
      share,
      siteTitle,
      spaceName: scope.spaceName,
      pageTitle: activeNode.title || "无标题",
      pageIconHtml,
      pageCoverHtml,
      excerpt,
      canonicalUrl,
      updatedAt: activeNode.updated_at,
      sidebarHtml,
      hasSidebar,
      toc,
      hasInlineToc,
      contentHtml,
      activeNodeId: activeNode.id,
      comments,
      commentStatus,
      commentMsg,
    });

    const robotsHeader = share.allow_indexing && !share.password_hash ? "index, follow" : "noindex, nofollow";
    return reply
      .code(200)
      .header("content-type", "text/html; charset=utf-8")
      .header("x-robots-tag", robotsHeader)
      .header("cache-control", share.password_hash ? "private, no-store" : "public, max-age=30")
      .send(html);
  };

  app.get("/s/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    return handleRenderShare(req, reply, token);
  });

  app.get("/s/:token/n/:nodeId", async (req, reply) => {
    const { token, nodeId } = req.params as { token: string; nodeId: string };
    return handleRenderShare(req, reply, token, nodeId);
  });

  app.post("/s/:token/unlock", async (req, reply) => {
    const { token } = req.params as { token: string };
    const shareRow = await resolveShareByToken(pool, token);
    const avail = checkShareAvailability(shareRow);
    if (!avail.ok) {
      if (wantsJson(req)) {
        return reply.code(avail.status).send({ error: { code: "gone", message: avail.message } });
      }
      return reply
        .code(avail.status)
        .header("content-type", "text/html; charset=utf-8")
        .send(renderErrorPage(avail));
    }
    const share = avail.share;
    const body = (req.body ?? {}) as { password?: string; next?: string };
    const rawPassword = typeof body.password === "string" ? body.password : "";
    const safePrefix = `/s/${encodeURIComponent(share.token)}`;
    const nextPath =
      typeof body.next === "string" && body.next.startsWith(safePrefix) ? body.next : safePrefix;

    if (share.password_hash) {
      const unlockRateKey = `${(req.ip ?? "unknown").toString()}:${share.id}`;
      if (isUnlockRateLimited(unlockRateKey)) {
        if (wantsJson(req)) {
          return reply
            .code(429)
            .header("retry-after", String(Math.ceil(UNLOCK_RATE_WINDOW_MS / 1000)))
            .send({ error: { code: "rate_limited", message: "密码尝试次数过多，请 5 分钟后再试" } });
        }
        const gateTitle = share.title || (share.target_type === "space" ? "受保护的空间分享" : "受保护的公开文档");
        return reply
          .code(429)
          .header("retry-after", String(Math.ceil(UNLOCK_RATE_WINDOW_MS / 1000)))
          .header("content-type", "text/html; charset=utf-8")
          .header("cache-control", "no-store")
          .send(
            renderPasswordGatePage({
              shareToken: share.token,
              shareTitle: gateTitle,
              nextPath,
              errorMsg: "密码尝试次数过多，请 5 分钟后再试。",
            }),
          );
      }

      const ok = await verifySharePassword(rawPassword, share.password_hash);
      if (!ok) {
        recordUnlockFailure(unlockRateKey);
        if (wantsJson(req)) {
          return reply.code(403).send({ error: { code: "forbidden", message: "访问密码不正确" } });
        }
        const gateTitle = share.title || (share.target_type === "space" ? "受保护的空间分享" : "受保护的公开文档");
        return reply
          .code(403)
          .header("content-type", "text/html; charset=utf-8")
          .header("cache-control", "no-store")
          .send(
            renderPasswordGatePage({
              shareToken: share.token,
              shareTitle: gateTitle,
              nextPath,
              errorMsg: "访问密码不正确，请重试。",
            }),
          );
      }
      unlockFailureBuckets.delete(unlockRateKey);

      const exp = Math.floor(Date.now() / 1000) + UNLOCK_TTL_SEC;
      const signed = signShareUnlockToken(shareHmacSecret(cfg), share.id, share.password_version, exp);
      const isHttps = (req.headers["x-forwarded-proto"] ?? "").toString().includes("https");
      const cookieParts = [
        `${shareCookieName(share.token)}=${encodeURIComponent(signed)}`,
        `Path=/s/${encodeURIComponent(share.token)}`,
        `Max-Age=${UNLOCK_TTL_SEC}`,
        "HttpOnly",
        "SameSite=Lax",
      ];
      if (isHttps) cookieParts.push("Secure");
      reply.header("set-cookie", cookieParts.join("; "));
    }

    if (wantsJson(req)) {
      return reply.send({ ok: true, redirectTo: nextPath });
    }
    return reply.redirect(nextPath, 303);
  });

  app.post("/s/:token/comments", async (req, reply) => {
    const { token } = req.params as { token: string };
    const shareRow = await resolveShareByToken(pool, token);
    const avail = checkShareAvailability(shareRow);
    if (!avail.ok) {
      return reply.code(avail.status).send({ error: { code: "gone", message: avail.message } });
    }
    const share = avail.share;
    if (!share.allow_comments) {
      return reply.code(403).send({ error: { code: "forbidden", message: "该分享未开启访客评论" } });
    }
    if (!isUnlocked(req, cfg, share)) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "请先通过访问密码验证" } });
    }

    const body = (req.body ?? {}) as {
      nodeId?: string;
      blockId?: string;
      authorName?: string;
      authorContact?: string;
      body?: string;
      website?: string;
    };

    const scope = await withReadClient(pool, share.workspace_id, (c) =>
      loadSharedScope(c, share, { includeDoc: false }),
    );
    const targetNodeId = (body.nodeId ?? "").trim() || scope.defaultNodeId || "";
    const targetNode = scope.byId.get(targetNodeId);
    if (!targetNode) {
      return reply.code(404).send({ error: { code: "not_found", message: "目标页面不在分享范围内" } });
    }

    const redirectBase =
      share.target_type === "node" && targetNode.id === share.target_id
        ? `/s/${encodeURIComponent(share.token)}`
        : `/s/${encodeURIComponent(share.token)}/n/${encodeURIComponent(targetNode.id)}`;

    const fail = (status: number, msg: string) => {
      if (wantsJson(req)) {
        return reply.code(status).send({ error: { code: "bad_request", message: msg } });
      }
      return reply.redirect(`${redirectBase}?comment=err&msg=${encodeURIComponent(msg)}#comments`, 303);
    };

    // 蜜罐拦截垃圾机器人
    if (typeof body.website === "string" && body.website.trim().length > 0) {
      return fail(400, "提交异常，请刷新页面后重试");
    }

    const authorName = (body.authorName ?? "").trim();
    const authorContact = (body.authorContact ?? "").trim() || null;
    const text = (body.body ?? "").trim();
    const blockId = (body.blockId ?? "").trim() || null;

    if (!authorName || authorName.length > 60) {
      return fail(400, "请填写 1–60 字的昵称");
    }
    if (!text || text.length > 2000) {
      return fail(400, "评论内容需在 1–2000 字之间");
    }
    if (authorContact && authorContact.length > 120) {
      return fail(400, "联系方式长度不能超过 120 字");
    }

    const ip = (req.ip ?? req.headers["x-forwarded-for"] ?? "unknown").toString();
    const ipHash = createHash("sha256").update(`${shareHmacSecret(cfg)}:${ip}`).digest("hex").slice(0, 32);
    const rateRes = await withSystemRead(pool, (c) => c.query<{ cnt: string }>(
      `select count(*)::text as cnt
         from share_comments
        where ip_hash = $1 and created_at > now() - ($2::text || ' minutes')::interval`,
      [ipHash, String(COMMENT_RATE_WINDOW_MIN)],
    ));
    if (Number(rateRes.rows[0]?.cnt ?? 0) >= COMMENT_RATE_LIMIT) {
      return fail(429, "评论过于频繁，请稍后再试");
    }

    const commentId = ulid();
    const inserted = await withWorkspaceClient(pool, share.workspace_id, (c) => c.query<{ id: string; created_at: Date }>(
      `insert into share_comments (
         id, workspace_id, share_id, node_id, block_id,
         author_name, author_contact, body, ip_hash, status
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'visible')
       returning id, created_at`,
      [
        commentId,
        share.workspace_id,
        share.id,
        targetNode.id,
        blockId,
        authorName,
        authorContact,
        text,
        ipHash,
      ],
    ));

    if (wantsJson(req)) {
      return reply.code(201).send({
        ok: true,
        comment: {
          id: commentId,
          nodeId: targetNode.id,
          blockId,
          authorName,
          body: text,
          createdAt: inserted.rows[0]!.created_at.toISOString(),
        },
      });
    }
    return reply.redirect(`${redirectBase}?comment=ok#comment-${encodeURIComponent(commentId)}`, 303);
  });

  app.get("/s/:token/files/:fileId", async (req, reply) => {
    const { token, fileId } = req.params as { token: string; fileId: string };
    const shareRow = await resolveShareByToken(pool, token);
    const avail = checkShareAvailability(shareRow);
    if (!avail.ok) {
      return reply.code(avail.status).send({ error: { code: "gone", message: avail.message } });
    }
    const share = avail.share;
    if (!isUnlocked(req, cfg, share)) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "需要访问密码" } });
    }

    const result = await withReadClient(pool, share.workspace_id, async (c) => {
      const scope = await loadSharedScope(c, share, { includeDoc: false });
      // 先仅扫描节点 props（封面/图标等）；未命中时再按 fileId 精准定位含该引用的 0-N 个候选节点正文并应用 block_acl 脱敏
      const allowedFiles = collectReferencedFileIds(scope.navNodes);
      if (!allowedFiles.has(fileId) && scope.navNodes.length > 0) {
        const likePattern = `%${fileId.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        const candRes = await c.query<{ id: string }>(
          `select id
             from nodes
            where workspace_id = $1
              and id = any($2::text[])
              and deleted_at is null
              and doc is not null
              and doc::text like $3 escape '\\'`,
          [share.workspace_id, scope.navNodes.map((n) => n.id), likePattern],
        );
        if (candRes.rows.length > 0) {
          const redactedDocs = await loadRedactedDocsByIds(
            c,
            share.workspace_id,
            candRes.rows.map((r) => r.id),
          );
          const hydratedNodes: SharedNodeRow[] = [];
          for (const r of candRes.rows) {
            const baseNode = scope.byId.get(r.id);
            if (baseNode) {
              hydratedNodes.push({ ...baseNode, doc: redactedDocs.get(r.id) ?? null });
            }
          }
          for (const fid of collectReferencedFileIds(hydratedNodes)) {
            allowedFiles.add(fid);
          }
        }
      }
      const collections = scope.navNodes.filter((n) => n.type === "collection");
      const directRecords = scope.navNodes.filter((n) => n.type === "record" && n.parent_id);
      if (directRecords.length > 0 && !allowedFiles.has(fileId)) {
        const parentColIds = [...new Set(directRecords.map((r) => r.parent_id!))];
        const colRes = await c.query<SharedNodeRow>(
          `select id, parent_id, type, title, null::jsonb as doc, props, sort_key, updated_at, created_at
             from nodes
            where workspace_id = $1 and id = any($2::text[]) and type = 'collection' and deleted_at is null`,
          [share.workspace_id, parentColIds],
        );
        const byCol = new Map<string, SharedNodeRow[]>();
        for (const r of directRecords) {
          const arr = byCol.get(r.parent_id!) ?? [];
          arr.push(r);
          byCol.set(r.parent_id!, arr);
        }
        for (const fid of collectCollectionRecordFileIds(colRes.rows, byCol)) {
          allowedFiles.add(fid);
        }
      }
      if (collections.length > 0 && !allowedFiles.has(fileId)) {
        const recRes = await c.query<SharedNodeRow>(
          `select id, parent_id, type, title, null::jsonb as doc, props, sort_key, updated_at, created_at
             from nodes
            where workspace_id = $1 and parent_id = any($2::text[]) and type = 'record' and deleted_at is null`,
          [share.workspace_id, collections.map((c) => c.id)],
        );
        const byCol = new Map<string, SharedNodeRow[]>();
        for (const r of recRes.rows) {
          if (!r.parent_id) continue;
          let arr = byCol.get(r.parent_id);
          if (!arr) {
            arr = [];
            byCol.set(r.parent_id, arr);
          }
          arr.push(r);
        }
        for (const fid of collectCollectionRecordFileIds(collections, byCol)) {
          allowedFiles.add(fid);
        }
      }

      if (!allowedFiles.has(fileId)) return { allowed: false } as const;
      const file = await readFileBytes(fileId, share.workspace_id, (sql, params) => c.query(sql, params));
      return { allowed: true, file } as const;
    });
    if (!result.allowed) {
      return reply.code(404).send({ error: { code: "not_found", message: "附件不在当前分享范围内" } });
    }
    const { file } = result;
    if (!file) {
      return reply.code(404).send({ error: { code: "not_found", message: "文件不存在" } });
    }

    const disposition = isSafeInlineShareMime(file.mime) ? "inline" : "attachment";
    return reply
      .header("content-type", file.mime)
      .header("content-disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header(
        "cache-control",
        share.password_hash ? "private, no-store" : "public, max-age=3600",
      )
      .send(file.data);
  });

  app.get("/s/:token/sitemap.xml", async (req, reply) => {
    const { token } = req.params as { token: string };
    const shareRow = await resolveShareByToken(pool, token);
    const avail = checkShareAvailability(shareRow);
    if (!avail.ok || !avail.share.allow_indexing || avail.share.password_hash) {
      return reply.code(404).header("content-type", "text/plain; charset=utf-8").send("Not Found");
    }
    const share = avail.share;
    const scope = await withReadClient(pool, share.workspace_id, (c) =>
      loadSharedScope(c, share, { includeDoc: false }),
    );
    const base = effectiveBaseUrl(req, cfg);

    const urls = scope.navNodes.map((n) => {
      const loc =
        share.target_type === "node" && n.id === share.target_id
          ? `${base}/s/${encodeURIComponent(share.token)}`
          : `${base}/s/${encodeURIComponent(share.token)}/n/${encodeURIComponent(n.id)}`;
      return `  <url><loc>${escapeHtml(loc)}</loc><lastmod>${n.updated_at.toISOString()}</lastmod></url>`;
    });

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls,
      "</urlset>",
    ].join("\n");

    return reply
      .header("content-type", "application/xml; charset=utf-8")
      .header("cache-control", "public, max-age=300")
      .send(xml);
  });
}
