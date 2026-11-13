import "dotenv/config";
import { migrate } from "@syno/db";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("缺少 DATABASE_URL");
  process.exit(1);
}
const applied = await migrate(url);
console.log(applied.length ? `已应用 ${applied.length} 个迁移` : "数据库已是最新");
