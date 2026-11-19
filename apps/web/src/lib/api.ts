/**
 * lib/api.ts — 对 /api/ops/:name 的薄封装。
 * 同时兼容 Bearer 访问令牌与同站 HttpOnly 会话 Cookie（token === "cookie"）。
 */

export interface ApiError {
  code: string;
  message: string;
  details?: unknown;
}

export class SynoApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export function authHeaders(token: string): Record<string, string> {
  if (!token || token === "cookie") return {};
  return { authorization: `Bearer ${token}` };
}

export async function callOp<T>(
  name: string,
  body: unknown,
  token: string,
): Promise<T> {
  const res = await fetch(`/api/ops/${name}`, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...authHeaders(token),
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: { code: "unknown", message: res.statusText } }))) as
      | { error: ApiError }
      | undefined;
    throw new SynoApiError(
      err?.error?.code ?? "unknown",
      err?.error?.message ?? res.statusText,
      res.status,
    );
  }

  return res.json() as Promise<T>;
}

/* ------------------------------ 主体缓存 ------------------------------ */

export interface PrincipalSelf {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  email?: string | null;
}

let principalCache: { token: string; self: PrincipalSelf } | null = null;

/**
 * 当前 token 对应的主体 ID，进程内缓存一次。
 *
 * 用途：本地镜像的键要按主体隔离。每次切文档都多打一次 whoami 不划算，
 * 所以按 token 缓存；token 变了（重新登录/换账号）自然重新取。
 */
export async function getPrincipalId(token: string): Promise<string> {
  return (await getPrincipalSelf(token)).id;
}

/** 完整的自身主体信息。同一个 token 只打一次网络请求。 */
export async function getPrincipalSelf(token: string): Promise<PrincipalSelf> {
  if (principalCache?.token === token) return principalCache.self;
  const data = await callOp<{ principal: PrincipalSelf }>("principal.whoami", {}, token);
  principalCache = { token, self: data.principal };
  return data.principal;
}

/** 退出登录时调用，避免下一个账号复用上一个账号的缓存键 */
export function resetPrincipalCache(): void {
  principalCache = null;
}
