import { randomBytes } from "node:crypto";
import { sha256Hex } from "@syno/shared";
import type { Pool } from "pg";
import type { PrincipalRow } from "@syno/db";

export const PAT_PREFIX = "syno_pat_";

/** 生成一个 PAT。明文只在创建时返回一次，库里只存 sha256。 */
export function mintToken(): { token: string; hash: string } {
  const token = `${PAT_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, hash: sha256Hex(token) };
}

export interface AuthResult {
  principal: PrincipalRow;
  credentialId: string;
}

/**
 * Bearer 解析。M0 只有 PAT；M3 加入 OAuth 2.1 access token 时，
 * 在这里增加一个分支即可，上层（REST/MCP）不感知。
 */
export async function resolveBearer(pool: Pool, header: string | undefined): Promise<AuthResult | null> {
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  if (!token.startsWith(PAT_PREFIX)) return null;

  const hash = sha256Hex(token);
  const res = await pool.query<PrincipalRow & { credential_id: string }>(
    `select p.*, cr.id as credential_id
       from credentials cr
       join principals p on p.id = cr.principal_id
      where cr.token_hash = $1
        and cr.revoked_at is null
        and (cr.expires_at is null or cr.expires_at > now())
        and p.status = 'active'
      limit 1`,
    [hash],
  );
  const row = res.rows[0];
  if (!row) return null;

  // 记录最后使用时间（不阻塞请求）
  void pool
    .query("update credentials set last_used_at = now() where id = $1", [row.credential_id])
    .catch(() => {});

  return { principal: row, credentialId: row.credential_id };
}
