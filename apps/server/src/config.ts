export interface Config {
  port: number;
  databaseUrl: string;
  publicBaseUrl: string;
  mcpResource: string;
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
  };
}
