/**
 * M5-3 系统运维状态、升级迁移兼容自检与单容器静态资源托管。
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { getMigrationStatus, lintMigrations, type PrincipalRow } from "@syno/db";
import { verifyAuditChain } from "@syno/operations";

const here = dirname(fileURLToPath(import.meta.url));

type ResolveReq = (req: {
  headers: { authorization?: string; cookie?: string };
}) => Promise<{ principal: PrincipalRow; credentialId: string | null } | null>;

async function assertWorkspaceOwner(pool: Pool, principal: PrincipalRow): Promise<boolean> {
  if (principal.kind !== "human") return false;
  const r = await pool.query<{ id: string }>(
    `select id from grants
      where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3`,
    [principal.workspace_id, `principal:${principal.id}`, `workspace:${principal.workspace_id}`],
  );
  return Boolean(r.rows[0]);
}

async function listLocalBackups(dir: string): Promise<{
  dir: string;
  count: number;
  latest: { name: string; sizeBytes: number; mtime: string } | null;
}> {
  if (!existsSync(dir)) return { dir, count: 0, latest: null };
  const names = (await readdir(dir))
    .filter((f) => f.startsWith("syno-backup-") && f.endsWith(".tar.gz"))
    .sort()
    .reverse();
  if (names.length === 0) return { dir, count: 0, latest: null };
  const top = names[0]!;
  const st = await stat(join(dir, top));
  return {
    dir,
    count: names.length,
    latest: { name: top, sizeBytes: st.size, mtime: st.mtime.toISOString() },
  };
}

export function registerSystemOpsRoutes(
  app: FastifyInstance,
  pool: Pool,
  resolveReq: ResolveReq,
) {
  app.get("/api/system/status", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    if (!(await assertWorkspaceOwner(pool, auth.principal))) {
      return reply
        .code(403)
        .send({ error: { code: "forbidden", message: "只有工作空间所有者可查看系统运维状态" } });
    }

    const [migrationStatus, lintIssues, pgVerRow, countsRow, backups] = await Promise.all([
      getMigrationStatus(pool),
      lintMigrations(),
      pool.query<{ v: string }>("select current_setting('server_version') as v"),
      pool.query<{
        docs: string;
        collections: string;
        records: string;
        changes: string;
        files: string;
        files_bytes: string;
        shares: string;
      }>(
        `select
           (select count(*) from nodes where workspace_id = $1 and deleted_at is null and type = 'doc')::text as docs,
           (select count(*) from nodes where workspace_id = $1 and deleted_at is null and type = 'collection')::text as collections,
           (select count(*) from nodes where workspace_id = $1 and deleted_at is null and type = 'record')::text as records,
           (select count(*) from changes where workspace_id = $1)::text as changes,
           (select count(*) from files where workspace_id = $1)::text as files,
           (select coalesce(sum(size), 0) from files where workspace_id = $1)::text as files_bytes,
           (select count(*) from share_links where workspace_id = $1 and revoked_at is null)::text as shares`,
        [auth.principal.workspace_id],
      ),
      listLocalBackups(
        process.env.SYNO_BACKUPS_DIR
          ? resolve(process.env.SYNO_BACKUPS_DIR)
          : resolve(here, "../../..", ".data/backups"),
      ),
    ]);

    const c = countsRow.rows[0]!;
    return reply.send({
      pgVersion: pgVerRow.rows[0]?.v ?? "unknown",
      nodeVersion: process.version,
      migrations: migrationStatus,
      backwardCompatLint: {
        ok: lintIssues.filter((i) => i.severity === "error").length === 0,
        issueCount: lintIssues.length,
        issues: lintIssues,
      },
      workspaceCounts: {
        docs: Number(c.docs),
        collections: Number(c.collections),
        records: Number(c.records),
        changes: Number(c.changes),
        files: Number(c.files),
        filesBytes: Number(c.files_bytes),
        activeShares: Number(c.shares),
      },
      backups,
      commands: {
        backup: "pnpm backup --retain 14",
        verifyBackup: "pnpm restore <备份文件.tar.gz> --verify-only",
        restore: "pnpm restore <备份文件.tar.gz> --yes",
        upgrade: "pnpm syno:upgrade",
        upgradeDocker: "pnpm syno:upgrade --pull --docker",
      },
    });
  });

  app.post("/api/system/verify-audit", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    if (!(await assertWorkspaceOwner(pool, auth.principal))) {
      return reply
        .code(403)
        .send({ error: { code: "forbidden", message: "只有工作空间所有者可执行审计链校验" } });
    }
    const result = await verifyAuditChain(pool, auth.principal.workspace_id);
    return reply.send(result);
  });
}

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};

/**
 * 2C4G 单容器部署模式：当 SYNO_SERVE_WEB=1 时由同知服务端直接托管构建好的 SPA 静态产物。
 */
export function registerStaticWebRoutes(app: FastifyInstance) {
  if (process.env.SYNO_SERVE_WEB !== "1") return;
  const distDir = resolve(process.env.SYNO_WEB_DIST_DIR ?? join(here, "..", "..", "web", "dist"));
  const indexHtml = join(distDir, "index.html");
  if (!existsSync(indexHtml)) return;

  app.setNotFoundHandler(async (req, reply) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return reply.code(404).send({ error: { code: "not_found", message: "路由不存在" } });
    }
    const rawPath = (req.url.split("?")[0] ?? "/").replace(/^\/+/, "");
    // API / MCP / OAuth / Share 路径不回退到 SPA
    if (
      rawPath.startsWith("api/") ||
      rawPath.startsWith("mcp") ||
      rawPath.startsWith("oauth/") ||
      rawPath.startsWith(".well-known/") ||
      rawPath.startsWith("s/")
    ) {
      return reply.code(404).send({ error: { code: "not_found", message: "路由不存在" } });
    }

    if (rawPath && !rawPath.includes("..")) {
      const candidate = resolve(distDir, rawPath);
      if (candidate.startsWith(distDir + "/") && existsSync(candidate)) {
        const st = await stat(candidate);
        if (st.isFile()) {
          const mime = MIME_MAP[extname(candidate).toLowerCase()] ?? "application/octet-stream";
          const cache = rawPath.startsWith("assets/")
            ? "public, max-age=31536000, immutable"
            : "no-cache";
          reply.header("content-type", mime).header("cache-control", cache);
          return reply.send(await readFile(candidate));
        }
      }
    }

    reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-cache");
    return reply.send(await readFile(indexHtml));
  });
}
