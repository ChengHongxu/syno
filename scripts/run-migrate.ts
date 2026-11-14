#!/usr/bin/env tsx
import "dotenv/config";
import { migrate } from "@syno/db";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const applied = await migrate(url, console.log);
console.log(`✓ Applied ${applied.length} migrations`);
