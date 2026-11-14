#!/usr/bin/env tsx
import "dotenv/config";
import { createPool } from "@syno/db";

const pool = createPool(process.env.DATABASE_URL!);
const res = await pool.query(
  'select id, title, status, risk_class, created_at from proposals order by created_at desc limit 5'
);
console.log('Recent proposals:');
for (const r of res.rows) {
  console.log(`  ${r.id.slice(0,8)}: ${r.title} (L${r.risk_class}, ${r.status})`);
}
await pool.end();
