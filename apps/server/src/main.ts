import { loadEnv } from "./env.js";
loadEnv();

import { createPool, migrate, withSystemRead, withWorkspaceClient } from "@syno/db";
import { OperationRegistry, syncEffectiveAccessForWorkspace } from "@syno/operations";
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

  // 启动时异步检测：若 principal_effective_access 为空而 grants 已有存量授权，后台补齐全部工作空间物化权限投影
  void (async () => {
    try {
      const wsRes = await withSystemRead(pool, (c) => c.query<{ id: string }>(
        `select id from workspaces
          where not exists (select 1 from principal_effective_access limit 1)
            and exists (select 1 from grants limit 1)
          order by id asc`,
      ));
      for (const ws of wsRes.rows) {
        await withWorkspaceClient(pool, ws.id, (c) => syncEffectiveAccessForWorkspace(c, ws.id, pool));
      }
    } catch (err) {
      console.error("[startup] principal_effective_access backfill failed:", err);
    }
  })();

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
