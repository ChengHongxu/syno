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
