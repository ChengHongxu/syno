import "dotenv/config";
import { migrate } from "@syno/db";
import { createPool } from "@syno/db";

const url = process.env.DATABASE_URL!;
const applied = await migrate(url);
console.log(applied.length ? `已应用 ${applied.length} 个迁移: ${applied.join(", ")}` : "数据库已是最新");

const pool = createPool(url);
const col = await pool.query<{ column_name: string }>(
  "select column_name from information_schema.columns where table_name='changes' and column_name='proposal_id'"
);
console.log("proposal_id column exists:", col.rows.length > 0);
await pool.end();
