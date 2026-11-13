/**
 * lib/api.ts — 对 /api/ops/:name 的薄封装。
 * 避免在组件里散落 fetch + header 组合。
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

export async function callOp<T>(
  name: string,
  body: unknown,
  token: string,
): Promise<T> {
  const res = await fetch(`/api/ops/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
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

let principalCache: { token: string; id: string } | null = null;

/**
 * 当前 token 对应的主体 ID，进程内缓存一次。
 *
 * 用途：本地镜像的键要按主体隔离。每次切文档都多打一次 whoami 不划算，
 * 所以按 token 缓存；token 变了（重新登录/换账号）自然重新取。
 */
export async function getPrincipalId(token: string): Promise<string> {
  if (principalCache?.token === token) return principalCache.id;
  const data = await callOp<{ principal: { id: string } }>("principal.whoami", {}, token);
  principalCache = { token, id: data.principal.id };
  return data.principal.id;
}

/** 退出登录时调用，避免下一个账号复用上一个账号的缓存键 */
export function resetPrincipalCache(): void {
  principalCache = null;
}
