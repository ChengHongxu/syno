#!/usr/bin/env tsx
import "dotenv/config";
import { createPool } from "@syno/db";

const pool = createPool(process.env.DATABASE_URL!);

// 查找关联到提案的变更记录
const proposals = await pool.query(
  `select id, session_id, title from proposals where status = 'open' order by created_at desc limit 1`
);

if (proposals.rows.length === 0) {
  console.log('No open proposals found');
  process.exit(0);
}

const proposal = proposals.rows[0];
console.log(`Proposal: ${proposal.title} (${proposal.id.slice(0, 8)})`);
console.log(`Session: ${proposal.session_id}\n`);

const changes = await pool.query(
  `select id, op, payload, status from changes
   where session_id = $1 and status = 'pending_approval'
   order by created_at desc limit 3`,
  [proposal.session_id]
);

console.log(`Associated changes: ${changes.rows.length}\n`);
for (const c of changes.rows) {
  console.log(`Change ${c.id.slice(0, 8)}:`);
  console.log(`  Op: ${c.op}`);
  console.log(`  Payload keys: ${Object.keys(c.payload).join(', ')}`);
  if (c.payload.blocks) {
    const blocks = c.payload.blocks as any[];
    console.log(`  Blocks count: ${blocks.length}`);
    console.log(`  First block type: ${blocks[0]?.type}`);
  }
  console.log('');
}

await pool.end();
