import { loadEmbeddingConfig, type EmbeddingConfig } from "@syno/operations";

export interface Config {
  port: number;
  databaseUrl: string;
  publicBaseUrl: string;
  mcpResource: string;
  collabPath: string;
  collabDebounceMs: number;
  collabVerbose: boolean;
  embedding?: EmbeddingConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("缺少 DATABASE_URL");
  const publicBaseUrl = (env.PUBLIC_BASE_URL ?? `http://localhost:${env.PORT ?? 8787}`).replace(
    /\/$/,
    "",
  );
  return {
    port: Number(env.PORT ?? 8787),
    databaseUrl,
    publicBaseUrl,
    // MCP 的 resource 标识（RFC 8707 / RFC 9728）。必须与 token 的 aud 一致。
    mcpResource: `${publicBaseUrl}/mcp`,
    collabPath: env.SYNO_COLLAB_PATH ?? "/collab",
    collabDebounceMs: Number(env.SYNO_COLLAB_DEBOUNCE_MS ?? 2000),
    collabVerbose: env.SYNO_COLLAB_VERBOSE === "1",
    embedding: loadEmbeddingConfig(env),
  };
}
