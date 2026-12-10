import { loadEnv } from "./env.js";
loadEnv();

import { createPool, migrate } from "@syno/db";
import { OperationRegistry, syncEffectiveAccessForWorkspace } from "@syno/operations";
import { loadConfig } from "./config.js";
import { buildServer } from "./http.js";

async function main() {
  const cfg = loadConfig();
  if (process.env.SYNO_AUTO_MIGRATE !== "false") {
    await migrate(cfg.databaseUrl);
  }

  const pool = createPool(cfg.databaseUrl);
  const registry = new OperationRegistry();
  const { app } = buildServer(cfg, pool, registry);

  // 启动时异步检测：若 principal_effective_access 为空而 grants 已有存量授权，后台补齐全部工作空间物化权限投影
  void (async () => {
    try {
      const check = await pool.query<{ need_backfill: boolean }>(
        `select (
           to_regclass('public.principal_effective_access') is not null
           and not exists (select 1 from principal_effective_access limit 1)
           and exists (select 1 from grants limit 1)
         ) as need_backfill`,
      );
      if (!check.rows[0]?.need_backfill) return;
      const wsRes = await pool.query<{ id: string }>("select id from workspaces order by id asc");
      const client = await pool.connect();
      try {
        for (const ws of wsRes.rows) {
          await syncEffectiveAccessForWorkspace(client, ws.id, pool);
        }
      } finally {
        client.release();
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
