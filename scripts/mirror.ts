/**
 * 把当前主体的空间写出为 vault/ 目录，并支持持续监听与外部改动「导入提案」。
 *
 *   pnpm mirror                       # 全部空间 + _attachments → ./vault
 *   pnpm mirror --out ~/notes/vault    # 指定输出目录
 *   pnpm mirror --space 01J...         # 只镜像一个空间
 *   pnpm mirror --watch                # 后台持续监听变更自动增量写出（保护未决外部编辑）
 *   pnpm mirror --import-proposals     # 扫描 vault 内的外部改动/新增 Markdown 并提交导入提案
 */
import "dotenv/config";
import { join } from "node:path";
import { createPool, type PrincipalRow } from "@syno/db";
import { OperationRegistry } from "@syno/operations";
import {
  assignSpaceDirs,
  mirrorAttachments,
  mirrorSpace,
  proposeMirrorImports,
} from "@syno/sync";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("缺少 DATABASE_URL");
  process.exit(1);
}

const args = process.argv.slice(2);
const outArg = valueOf("--out") ?? "vault";
const spaceArg = valueOf("--space");
const watchMode = args.includes("--watch");
const importMode = args.includes("--import-proposals");

const pool = createPool(url);

async function runOnce(preserveExternalEdits: boolean) {
  const spaces = spaceArg
    ? await pool.query<{ id: string; workspace_id: string; name: string }>(
        "select id, workspace_id, name from spaces where id = $1",
        [spaceArg],
      )
    : await pool.query<{ id: string; workspace_id: string; name: string }>(
        'select id, workspace_id, name from spaces order by sort_key collate "C"',
      );

  if (spaces.rows.length === 0) {
    console.log("没有可镜像的空间");
    return;
  }

  const dirs = assignSpaceDirs(spaces.rows);
  const workspaceIds = new Set(spaces.rows.map((s) => s.workspace_id));

  let total = 0;
  for (const s of spaces.rows) {
    const dir = join(outArg, dirs.get(s.id)!);
    const result = await mirrorSpace(pool, s.id, dir, { preserveExternalEdits });
    total += result.written;
    const extHint =
      result.externalModified && result.externalModified.length > 0
        ? `，检测到 ${result.externalModified.length} 个外部修改（未覆盖，可用 --import-proposals 转提案）`
        : "";
    console.log(`[${s.name}] 写出 ${result.written} 个文件，跳过 ${result.skipped} → ${result.root}${extHint}`);
  }

  let attCount = 0;
  for (const wsId of workspaceIds) {
    const att = await mirrorAttachments(pool, wsId, outArg);
    attCount += att.written;
  }
  console.log(`完成：共 ${total} 个文档，${attCount} 个附件`);
}

async function runImportProposals() {
  const registry = new OperationRegistry();
  const spaces = spaceArg
    ? await pool.query<{ id: string; workspace_id: string; name: string }>(
        "select id, workspace_id, name from spaces where id = $1",
        [spaceArg],
      )
    : await pool.query<{ id: string; workspace_id: string; name: string }>(
        'select id, workspace_id, name from spaces order by sort_key collate "C"',
      );
  if (spaces.rows.length === 0) {
    console.log("没有可扫描的空间");
    return;
  }
  const dirs = assignSpaceDirs(spaces.rows);
  let createdTotal = 0;
  for (const s of spaces.rows) {
    const actorRes = await pool.query<PrincipalRow>(
      `select * from principals
        where workspace_id = $1 and status = 'active'
        order by case when kind = 'agent' then 0 else 1 end, created_at asc
        limit 1`,
      [s.workspace_id],
    );
    const actor = actorRes.rows[0];
    if (!actor) continue;
    const dir = join(outArg, dirs.get(s.id)!);
    const proposals = await proposeMirrorImports(pool, registry, actor, dir, s.id);
    createdTotal += proposals.length;
    for (const p of proposals) {
      console.log(`[${s.name}] 已生成导入提案 ${p.proposalId}：${p.file}（${p.kind === "update" ? "更新文档" : "新建文档"}）`);
    }
  }
  console.log(`导入提案扫描完成：新建 ${createdTotal} 条待审提案`);
}

try {
  if (importMode) {
    await runImportProposals();
  } else if (!watchMode) {
    await runOnce(false);
  } else {
    console.log(`[mirror:watch] 正在持续监听变更并同步至 ${outArg}（按 Ctrl+C 停止）…`);
    let lastSeq = "0";
    await runOnce(true);
    const seqRes = await pool.query<{ m: string | null }>("select max(seq)::text as m from changes");
    lastSeq = seqRes.rows[0]?.m ?? "0";
    await new Promise<void>((resolveStop) => {
      const timer = setInterval(async () => {
        try {
          const cur = await pool.query<{ m: string | null }>("select max(seq)::text as m from changes");
          const nextSeq = cur.rows[0]?.m ?? "0";
          if (nextSeq !== lastSeq) {
            lastSeq = nextSeq;
            await runOnce(true);
          }
        } catch (err) {
          console.error("[mirror:watch] 同步出错:", err);
        }
      }, 2500);
      const stop = () => {
        clearInterval(timer);
        resolveStop();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  }
} finally {
  await pool.end();
}

function valueOf(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
