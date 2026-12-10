import { useEffect, useMemo, useState } from "react";
import type { PresenceEntry } from "../../editor/EditorPane.tsx";
import { authEpoch, authHeaders } from "../../lib/api.ts";

export type PresenceEntryWithExpiry = PresenceEntry & { expiresAt?: number };

const PRESENCE_FRESH_MS = 2000;
let cachedPresence: { token: string; epoch: number; at: number; entries: PresenceEntryWithExpiry[] } | null = null;
let inFlightPresence: { token: string; epoch: number; promise: Promise<PresenceEntryWithExpiry[] | null> } | null = null;

/**
 * 共享的 /api/presence 拉取（在途去重 + 2s 短缓存），供 Shell 轮询与编辑器首次连接复用，
 * 避免冷启动与 StrictMode 发出重复请求。
 */
export function fetchWorkspacePresence(
  token: string,
  force = false,
): Promise<PresenceEntryWithExpiry[] | null> {
  const epoch = authEpoch;
  if (
    !force &&
    cachedPresence &&
    cachedPresence.token === token &&
    cachedPresence.epoch === epoch &&
    Date.now() - cachedPresence.at < PRESENCE_FRESH_MS
  ) {
    return Promise.resolve(cachedPresence.entries);
  }
  if (inFlightPresence?.token === token && inFlightPresence.epoch === epoch) {
    return inFlightPresence.promise;
  }
  const promise = fetch("/api/presence", { credentials: "include", headers: authHeaders(token) })
    .then((r) => (r.ok ? r.json() : null))
    .then((d: { entries?: PresenceEntryWithExpiry[] } | null) => {
      if (Array.isArray(d?.entries)) {
        if (epoch === authEpoch) cachedPresence = { token, epoch, at: Date.now(), entries: d.entries };
        return d.entries;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightPresence?.promise === promise) inFlightPresence = null;
    });
  inFlightPresence = { token, epoch, promise };
  return promise;
}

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

    const poll = (force: boolean) => {
      if (!alive || document.hidden) return;
      void fetchWorkspacePresence(token, force).then((entries) => {
        if (!alive || !entries) return;
        const sig = entries
          .map((e) => `${e.principalId}:${e.kind}:${e.displayName}:${e.activity}:${e.op ?? ""}:${e.summary ?? ""}`)
          .sort()
          .join("|");
        if (sig === lastHttpSig) return;
        lastHttpSig = sig;
        setHttpPresence(entries);
      });
    };

    const startTimer = () => {
      if (timer !== null || document.hidden || !alive) return;
      timer = window.setInterval(() => poll(true), 4000);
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
        poll(true);
        startTimer();
      }
    };

    if (!document.hidden) {
      poll(false);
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
