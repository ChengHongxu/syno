import { useEffect, useState } from "react";
import { callOp } from "./api.ts";
import { trimTagText, type WorkspaceTag } from "./tags.ts";

export function useWorkspaceTags(token: string | null, limit = 100, version = 0, input = "") {
  const query = trimTagText(input);
  const [result, setResult] = useState<{ token: string; query: string; tags: WorkspaceTag[] }>();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!token || query.length > 200) return;
    let cancelled = false;
    setError(null);
    const timer = setTimeout(() => {
      void callOp<{ tags: WorkspaceTag[] }>("tag.list", { limit, ...(query ? { query } : {}) }, token)
        .then(({ tags }) => { if (!cancelled) setResult({ token, query, tags }); })
        .catch((err: unknown) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        });
    }, query ? 150 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [token, limit, version, query]);
  return { tags: result?.token === token && result.query === query ? result.tags : [], query, error };
}
