/**
 * 文件附件：上传、下载、删除。
 *
 * 存储策略（M1 阶段）：
 *   字节落本地磁盘 SYNO_FILES_DIR（默认 <repo>/.data/files），库表 files 只存元数据。
 *   内容寻址：路径 = sha256 前两位 / 中间两位 / 完整 sha256。
 *   同一份字节只存一次，多条记录可以引用同一个 file。
 *
 * 为什么用内容寻址：
 *   1. 天然去重（同一张图被两处引用不会占两份空间）；
 *   2. 路径只由哈希决定，不含用户输入，杜绝路径穿越；
 *   3. 将来换对象存储时，storage_path 直接对应 bucket key。
 *
 * 上传走 base64 塞进 JSON 请求体，不引入 multipart 依赖。
 * 代价是体积膨胀 33%，所以限制解码后 4MB —— 服务端 bodyLimit 是 8MB。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { defineOp } from "../types.js";
import { recordChange } from "../audit.js";

/** 解码后的字节上限：4MB */
const MAX_BYTES = 4 * 1024 * 1024;

export interface FileView {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** 下载地址（相对路径，前端拼 origin）。需要 Bearer，不能直接当图片 src 用 */
  url: string;
  createdBy: string;
  createdAt: string;
}

function toFileView(r: {
  id: string;
  name: string;
  mime: string;
  size: string | number;
  uploaded_by: string;
  created_at: Date;
}): FileView {
  return {
    id: r.id,
    name: r.name,
    mime: r.mime,
    size: Number(r.size),
    url: `/api/files/${r.id}`,
    createdBy: r.uploaded_by,
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * 存储根目录。
 * SYNO_FILES_DIR 可覆盖；默认放仓库根的 .data/files —— 和 .env 一样属于本地状态，
 * 已在 .gitignore 里。
 */
export function filesDir(): string {
  const configured = process.env.SYNO_FILES_DIR;
  if (configured) return resolve(configured);
  return resolve(import.meta.dirname, "../../../../.data/files");
}

/** sha256 → 两级目录 + 文件名，形如 "ab/cd/abcd...ef" */
function storagePathFor(sha: string): string {
  return join(sha.slice(0, 2), sha.slice(2, 4), sha);
}

/* ------------------------------ 读取字节 ------------------------------ */

/** 按 file id 读回字节，供下载路由使用。越权或不存在都返回 null。 */
export async function readFileBytes(
  fileId: string,
  workspaceId: string,
  query: (sql: string, params: unknown[]) => Promise<{ rows: { storage_path: string; name: string; mime: string }[] }>,
): Promise<{ data: Buffer; name: string; mime: string } | null> {
  const res = await query(
    "select storage_path, name, mime from files where id = $1 and workspace_id = $2 and deleted_at is null",
    [fileId, workspaceId],
  );
  const row = res.rows[0];
  if (!row) return null;
  try {
    const data = await readFile(join(filesDir(), row.storage_path));
    return { data, name: row.name, mime: row.mime };
  } catch {
    return null;
  }
}

/* ------------------------------ file.upload ------------------------------ */

export const fileUpload = defineOp({
  name: "file.upload",
  title: "上传文件",
  description:
    "把一份文件（base64 编码，解码后不超过 4MB）存进当前工作空间，返回文件元数据。" +
    "上传后要挂到记录的附件字段上，需要用返回的 file.id 调 record.update。" +
    "内容按 sha256 去重，重复上传同一份文件只会占一份空间。低风险可逆操作，会记录审计。",
  input: z.object({
    name: z.string().min(1).max(255).describe("显示用文件名，含扩展名"),
    mime: z.string().max(120).default("application/octet-stream"),
    dataBase64: z.string().min(1).describe("文件内容的 base64（不含 data: 前缀）"),
  }),
  output: z.object({ file: z.custom<FileView>() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    // 去掉可能混进来的 data URL 前缀
    const b64 = input.dataBase64.replace(/^data:[^;]*;base64,/, "");
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new AppError("bad_request", "内容不是合法的 base64");

    const data = Buffer.from(b64, "base64");
    if (data.length === 0) throw new AppError("bad_request", "文件内容为空");
    if (data.length > MAX_BYTES) {
      throw new AppError("bad_request", `文件超过 ${MAX_BYTES / 1024 / 1024}MB 上限`, {
        size: data.length,
        limit: MAX_BYTES,
      });
    }

    const sha = createHash("sha256").update(data).digest("hex");
    const relPath = storagePathFor(sha);
    const absPath = join(filesDir(), relPath);

    // 同一工作空间内已存在同内容的活文件：直接复用，不重复落盘
    const existing = await c.query<{
      id: string;
      name: string;
      mime: string;
      size: string;
      uploaded_by: string;
      created_at: Date;
    }>(
      `select id, name, mime, size, uploaded_by, created_at
         from files
        where workspace_id = $1 and sha256 = $2 and deleted_at is null
        limit 1`,
      [ctx.principal.workspace_id, sha],
    );
    if (existing.rows[0]) {
      // 去重命中：不写盘、不新增行，但操作仍然发生了（用户拿到了文件），
      // 所以照样留痕 —— 注册表要求每个 baseRisk >= 1 的操作都写审计。
      await recordChange(c, ctx, {
        op: "file.upload",
        riskClass: 1,
        nodeId: null,
        payload: { fileId: existing.rows[0].id, name: input.name, deduped: true, sha256: sha },
        inverse: null,
      });
      return { file: toFileView(existing.rows[0]) };
    }

    await mkdir(dirname(absPath), { recursive: true });
    // 写入可能并发（同 sha 两个请求同时到），writeFile 覆盖相同内容是幂等的
    await writeFile(absPath, data);

    const id = ulid();
    const res = await c.query<{
      id: string;
      name: string;
      mime: string;
      size: string;
      uploaded_by: string;
      created_at: Date;
    }>(
      `insert into files (id, workspace_id, name, mime, size, sha256, storage_path, uploaded_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       returning id, name, mime, size, uploaded_by, created_at`,
      [id, ctx.principal.workspace_id, input.name, input.mime, data.length, sha, relPath, ctx.principal.id],
    );

    await recordChange(c, ctx, {
      op: "file.upload",
      riskClass: 1,
      nodeId: null,
      payload: { fileId: id, name: input.name, mime: input.mime, size: data.length, sha256: sha },
      inverse: { kind: "file.delete", fileId: id },
    });

    return { file: toFileView(res.rows[0]!) };
  },
});

/* ------------------------------ file.get ------------------------------ */

export const fileGet = defineOp({
  name: "file.get",
  title: "读取文件元数据",
  description: "按 id 读取一个文件的元数据（名称、类型、大小、下载地址）。只读操作。",
  input: z.object({ fileId: z.string() }),
  output: z.object({ file: z.custom<FileView>() }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query<{
      id: string;
      name: string;
      mime: string;
      size: string;
      uploaded_by: string;
      created_at: Date;
    }>(
      `select id, name, mime, size, uploaded_by, created_at
         from files
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [input.fileId, ctx.principal.workspace_id],
    );
    const row = res.rows[0];
    if (!row) throw new AppError("not_found", "文件不存在");
    return { file: toFileView(row) };
  },
});

/* ------------------------------ file.delete ------------------------------ */

export const fileDelete = defineOp({
  name: "file.delete",
  title: "删除文件",
  description:
    "软删除一个文件：记录不再出现在查询结果里，磁盘上的字节保留（内容寻址下可能仍被其他引用使用）。" +
    "低风险可逆操作，会记录审计。",
  input: z.object({ fileId: z.string() }),
  output: z.object({ fileId: z.string(), deleted: z.boolean() }),
  relation: "editor",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const res = await c.query(
      `update files set deleted_at = now()
        where id = $1 and workspace_id = $2 and deleted_at is null
        returning id`,
      [input.fileId, ctx.principal.workspace_id],
    );
    const deleted = res.rows.length > 0;

    await recordChange(c, ctx, {
      op: "file.delete",
      riskClass: 1,
      nodeId: null,
      payload: { fileId: input.fileId },
      inverse: deleted ? { kind: "file.restore", fileId: input.fileId } : null,
    });

    return { fileId: input.fileId, deleted };
  },
});
