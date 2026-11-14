#!/usr/bin/env tsx
import "dotenv/config";
import { createPool } from "@syno/db";

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) throw new Error("DATABASE_URL not found");

const pool = createPool(dbUrl);
const res = await pool.query(
  "select id, handle, kind, trust_level, status from principals where kind = 'agent' order by created_at desc limit 5"
);

console.log("Agent principals:");
for (const row of res.rows) {
  console.log(`  ${row.handle}: trust_level=${row.trust_level}, status=${row.status}`);
}

await pool.end();
