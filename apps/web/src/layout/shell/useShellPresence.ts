import { useEffect, useMemo, useState } from "react";
import type { PresenceEntry } from "../../editor/EditorPane.tsx";
import { authHeaders } from "../../lib/api.ts";

/**
 * 合并协作实时在线态（Yjs awareness）与 HTTP 轮询在线态（/api/presence），
 * 标签页隐藏时自动暂停轮询，切回前台立刻补拉。
 */
export function useShellPresence(token: string, activeNodeId: string | null) {
  const [collabPresence, setCollabPresence] = useState<PresenceEntry[]>([]);
  const [httpPresence, setHttpPresence] = useState<PresenceEntry[]>([]);

  useEffect(() => {
    setCollabPresence([]);
  }, [activeNodeId]);

  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    let lastHttpSig = "";

    const poll = () => {
      if (!alive || document.hidden) return;
      fetch("/api/presence", { credentials: "include", headers: authHeaders(token) })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { entries?: PresenceEntry[] } | null) => {
          if (alive && Array.isArray(d?.entries)) {
            const sig = d.entries
              .map((e) => `${e.principalId}:${e.kind}:${e.displayName}:${e.activity}:${e.op ?? ""}:${e.summary ?? ""}`)
              .sort()
              .join("|");
            if (sig === lastHttpSig) return;
            lastHttpSig = sig;
            setHttpPresence(d.entries);
          }
        })
        .catch(() => {});
    };

    const startTimer = () => {
      if (timer !== null || document.hidden || !alive) return;
      timer = window.setInterval(poll, 4000);
    };

    const stopTimer = () => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        void poll();
        startTimer();
      }
    };

    if (!document.hidden) {
      void poll();
      startTimer();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      alive = false;
      stopTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [token]);

  const presence = useMemo(() => {
    const merged = new Map<string, PresenceEntry>();
    for (const p of collabPresence) merged.set(p.principalId, p);
    for (const p of httpPresence) {
      const existing = merged.get(p.principalId);
      if (!existing || p.activity === "editing") {
        merged.set(p.principalId, p);
      }
    }
    return [...merged.values()];
  }, [collabPresence, httpPresence]);

  return { presence, setCollabPresence };
}
