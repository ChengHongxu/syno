import { loadEnv } from "./env.js";
loadEnv();

import { createPool, migrate } from "@syno/db";
import { OperationRegistry } from "@syno/operations";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";

async function main() {
  const cfg = loadConfig();
  if (process.env.SYNO_AUTO_MIGRATE !== "false") {
    await migrate(process.env.MIGRATION_DATABASE_URL ?? cfg.databaseUrl);
  }

  const pool = createPool(cfg.databaseUrl);
  const registry = new OperationRegistry();
  const { app } = buildServer(cfg, pool, registry);

  await app.listen({ port: cfg.port, host: "0.0.0.0" });
  console.log(`syno server listening on ${cfg.publicBaseUrl}`);
  console.log(`ops: ${registry.list().length}  mcp tools: ${registry.toMcpTools().length}`);
  console.log(`collab ws: ${cfg.publicBaseUrl.replace(/^http/, "ws")}${cfg.collabPath}`);

  const shutdown = async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
