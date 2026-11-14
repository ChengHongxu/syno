#!/usr/bin/env tsx
import "dotenv/config";
import { createPool } from "@syno/db";

const pool = createPool(process.env.DATABASE_URL!);

const changes = await pool.query(
  `select id, op, node_id, payload, status, created_at
   from changes
   where status = 'pending_approval'
   order by created_at desc limit 3`
);

console.log(`Pending approval changes: ${changes.rows.length}\n`);
for (const c of changes.rows) {
  console.log(`Change ${c.id.slice(0, 8)}:`);
  console.log(`  Op: ${c.op}`);
  console.log(`  Node: ${c.node_id?.slice(0, 8) || 'null'}`);
  console.log(`  Status: ${c.status}`);
  console.log(`  Payload keys: ${Object.keys(c.payload).join(', ')}`);

  if (c.op === 'node.setBlocks' && c.payload.blocks) {
    const blocks = c.payload.blocks as any[];
    console.log(`  Blocks: ${blocks.length} items`);
    blocks.slice(0, 2).forEach((b: any, i: number) => {
      console.log(`    [${i}] ${b.type}: ${JSON.stringify(b.text || b.checked || '...').slice(0, 60)}`);
    });
  }
  console.log('');
}

await pool.end();
