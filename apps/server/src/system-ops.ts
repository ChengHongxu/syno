/**
 * M5-3 系统运维状态、升级迁移兼容自检与单容器静态资源托管。
 * M6-1 审计导出：GET /api/export/audit（JSONL / CSV，按时间段/主体/操作过滤，流式传输）。
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { getMigrationStatus, lintMigrations, withReadClient, type PrincipalRow } from "@syno/db";
import { verifyAuditChain } from "@syno/operations";

const here = dirname(fileURLToPath(import.meta.url));

type ResolveReq = (req: {
  headers: { authorization?: string; cookie?: string };
}) => Promise<{ principal: PrincipalRow; credentialId: string | null } | null>;

async function assertWorkspaceOwner(pool: Pool, principal: PrincipalRow): Promise<boolean> {
  if (principal.kind !== "human") return false;
  const r = await withReadClient(pool, principal.workspace_id, (c) => c.query<{ id: string }>(
    `select id from grants
      where workspace_id = $1 and subject = $2 and relation = 'owner' and object = $3
        and (expires_at is null or expires_at > now())`,
    [principal.workspace_id, `principal:${principal.id}`, `workspace:${principal.workspace_id}`],
  ));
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

/** CSV 单元格转义：引号翻倍，含特殊字符时加双引号包裹 */
function csvCell(v: unknown): string {
  const s =
    v === null || v === undefined
      ? ""
      : typeof v === "object"
        ? JSON.stringify(v)
        : String(v);
  if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const CSV_HEADER = [
  "seq", "id", "op", "status", "risk_class",
  "principal_id", "session_id", "node_id", "proposal_id",
  "hash", "prev_hash", "created_at", "payload",
].join(",");

/**
 * M6-1 审计导出：流式导出当前工作空间全部（或过滤后的）变更记录。
 *
 * GET /api/export/audit
 *   ?format=jsonl|csv          默认 jsonl
 *   &from=<ISO date>           created_at >= from
 *   &to=<ISO date>             created_at <  to
 *   &principalId=<id>          过滤主体
 *   &op=<op name>              过滤操作名（精确匹配）
 *   &minRisk=<0–4>             最低风险等级
 *   &nodeId=<id>               过滤节点
 *
 * 响应：Readable 流，application/x-ndjson 或 text/csv；
 * Content-Disposition 触发浏览器「另存为」。
 * payload 在 JSONL 中原样输出；CSV 中 JSON 序列化为字符串。
 * 只有工作空间 owner 可调用。
 */
export function registerAuditExportRoutes(
  app: FastifyInstance,
  pool: Pool,
  resolveReq: ResolveReq,
) {
  app.get("/api/export/audit", async (req, reply) => {
    const auth = await resolveReq(req);
    if (!auth) {
      return reply.code(401).send({ error: { code: "unauthorized", message: "缺少或无效的凭据" } });
    }
    if (!(await assertWorkspaceOwner(pool, auth.principal))) {
      return reply.code(403).send({ error: { code: "forbidden", message: "只有工作空间所有者可导出审计记录" } });
    }

    const q = (req.query ?? {}) as Record<string, string>;
    const format: "jsonl" | "csv" = q.format === "csv" ? "csv" : "jsonl";
    const fromDate = q.from ? new Date(q.from) : null;
    const toDate = q.to ? new Date(q.to) : null;
    const principalId = q.principalId || null;
    const opFilter = q.op || null;
    const minRisk = q.minRisk !== undefined ? parseInt(q.minRisk, 10) : null;
    const nodeIdFilter = q.nodeId || null;

    if (fromDate && isNaN(fromDate.getTime())) {
      return reply.code(400).send({ error: { code: "bad_request", message: "from 日期格式无效" } });
    }
    if (toDate && isNaN(toDate.getTime())) {
      return reply.code(400).send({ error: { code: "bad_request", message: "to 日期格式无效" } });
    }

    const dateStr = new Date().toISOString().slice(0, 10);
    const ext = format === "csv" ? "csv" : "jsonl";
    const filename = `syno-audit-${dateStr}.${ext}`;
    const contentType = format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8";

    reply
      .header("content-type", contentType)
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
      .header("transfer-encoding", "chunked")
      .header("cache-control", "no-store");

    const pass = new PassThrough();
    reply.send(pass);

    // 游标式分批读取，每批 500 行，避免单次大查询撑爆内存
    const BATCH = 500;
    let lastSeq: bigint | null = null;
    let first = true;

    if (format === "csv") {
      pass.write(CSV_HEADER + "\r\n");
    }

    try {
      // 构造参数化查询
      const params: unknown[] = [auth.principal.workspace_id];
      let idx = 2;
      const conditions: string[] = ["workspace_id = $1"];

      if (fromDate) { conditions.push(`created_at >= $${idx++}`); params.push(fromDate); }
      if (toDate)   { conditions.push(`created_at < $${idx++}`);  params.push(toDate); }
      if (principalId) { conditions.push(`principal_id = $${idx++}`); params.push(principalId); }
      if (opFilter)    { conditions.push(`op = $${idx++}`);           params.push(opFilter); }
      if (minRisk !== null && !isNaN(minRisk)) { conditions.push(`risk_class >= $${idx++}`); params.push(minRisk); }
      if (nodeIdFilter) { conditions.push(`node_id = $${idx++}`);      params.push(nodeIdFilter); }

      const baseWhere = conditions.join(" and ");

      while (true) {
        const cursorParams = [...params];
        let cursorWhere = baseWhere;
        if (lastSeq !== null) {
          cursorWhere += ` and seq > $${cursorParams.length + 1}`;
          cursorParams.push(lastSeq);
        }

        const res = await withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{
          seq: string;
          id: string;
          op: string;
          status: string;
          risk_class: number;
          principal_id: string;
          session_id: string | null;
          node_id: string | null;
          proposal_id: string | null;
          payload: Record<string, unknown>;
          hash: string;
          prev_hash: string | null;
          created_at: Date;
        }>(
          `select seq, id, op, status, risk_class, principal_id, session_id,
                  node_id, proposal_id, payload, hash, prev_hash, created_at
             from changes
            where ${cursorWhere}
            order by seq
            limit ${BATCH}`,
          cursorParams,
        ));

        if (res.rows.length === 0) break;

        for (const row of res.rows) {
          if (format === "jsonl") {
            const line = JSON.stringify({
              seq: row.seq,
              id: row.id,
              op: row.op,
              status: row.status,
              riskClass: row.risk_class,
              principalId: row.principal_id,
              sessionId: row.session_id,
              nodeId: row.node_id,
              proposalId: row.proposal_id,
              hash: row.hash,
              prevHash: row.prev_hash,
              createdAt: row.created_at.toISOString(),
              payload: row.payload,
            });
            pass.write(line + "\n");
          } else {
            const cells = [
              csvCell(row.seq),
              csvCell(row.id),
              csvCell(row.op),
              csvCell(row.status),
              csvCell(row.risk_class),
              csvCell(row.principal_id),
              csvCell(row.session_id),
              csvCell(row.node_id),
              csvCell(row.proposal_id),
              csvCell(row.hash),
              csvCell(row.prev_hash),
              csvCell(row.created_at.toISOString()),
              csvCell(row.payload),
            ].join(",");
            pass.write(cells + "\r\n");
          }
          first = false;
        }

        lastSeq = BigInt(res.rows.at(-1)!.seq);
        if (res.rows.length < BATCH) break;
      }

      if (first && format === "jsonl") {
        // 空结果时 JSONL 写一个空数组注释让客户端知道响应已完整
        pass.write("// no audit records matched the filter\n");
      }
    } catch (err) {
      pass.destroy(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    pass.end();
  });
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
      withReadClient(pool, auth.principal.workspace_id, (c) => c.query<{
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
      )),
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
    const result = await withReadClient(pool, auth.principal.workspace_id, (c) =>
      verifyAuditChain(c, auth.principal.workspace_id),
    );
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
