/**
 * 把当前主体的空间写出为 vault/ 目录。
 *
 *   pnpm mirror                     # 全部空间 → ./vault
 *   pnpm mirror --out ~/notes/vault  # 指定输出目录
 *   pnpm mirror --space 01J...       # 只镜像一个空间
 *
 * 这是「单向」镜像：只写不读。外部对 vault 的改动不会回流。
 */
import "dotenv/config";
import { join } from "node:path";
import { createPool } from "@syno/db";
import { assignSpaceDirs, mirrorSpace } from "@syno/sync";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("缺少 DATABASE_URL");
  process.exit(1);
}

const args = process.argv.slice(2);
const outArg = valueOf("--out") ?? "vault";
const spaceArg = valueOf("--space");

const pool = createPool(url);
try {
  const spaces = spaceArg
    ? await pool.query<{ id: string; name: string }>("select id, name from spaces where id = $1", [spaceArg])
    : await pool.query<{ id: string; name: string }>("select id, name from spaces order by sort_key collate \"C\"");

  if (spaces.rows.length === 0) {
    console.log("没有可镜像的空间");
    process.exit(0);
  }

  // 目录名由全部空间一起决定：重名时要看全局才知道该不该加尾号
  const dirs = assignSpaceDirs(spaces.rows);

  let total = 0;
  for (const s of spaces.rows) {
    // 每个空间一个目录，便于按空间迁移到别的工具
    const dir = join(outArg, dirs.get(s.id)!);
    const result = await mirrorSpace(pool, s.id, dir);
    total += result.written;
    console.log(`[${s.name}] 写出 ${result.written} 个文件，跳过 ${result.skipped} → ${result.root}`);
  }
  console.log(`完成：共 ${total} 个文件`);
} finally {
  await pool.end();
}

function valueOf(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
