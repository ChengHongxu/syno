import { useMemo, useSyncExternalStore } from "react";
import type { PresenceEntry } from "../editor/EditorPane.tsx";
import { authHeaders, getOpScopeKey, subscribeOpInvalidation } from "../lib/api.ts";

type PresenceEntryWithExpiry = PresenceEntry & { expiresAt?: number };
const EMPTY: PresenceEntryWithExpiry[] = [];
export const PRESENCE_POLL_MS = 4_000;

export function createPresenceStore(token: string, page: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">) {
  const scope = getOpScopeKey(token);
  const listeners = new Set<() => void>();
  let entries = EMPTY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let nextPoll = 0;
  let controller: AbortController | undefined;

  const updateEntries = (next: PresenceEntryWithExpiry[]) => {
    clearTimeout(expiryTimer);
    const now = Date.now();
    let earliest = Infinity;
    const live = next.filter(({ expiresAt = Infinity }) => {
      if (expiresAt <= now) return false;
      earliest = Math.min(earliest, expiresAt);
      return true;
    });
    if (earliest < Infinity) expiryTimer = setTimeout(() => updateEntries(entries), earliest - now);
    if (next !== entries || live.length !== entries.length) {
      entries = live;
      for (const listener of listeners) listener();
    }
  };

  const pause = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    if (!listeners.size || page.hidden || pending || scope !== getOpScopeKey(token)) return;
    pause();
    timer = setTimeout(poll, Math.max(0, nextPoll - Date.now()));
  };
  function poll() {
    if (page.hidden || !listeners.size || pending || scope !== getOpScopeKey(token)) return;
    if (Date.now() < nextPoll) {
      schedule();
      return;
    }
    pause();
    nextPoll = Date.now() + PRESENCE_POLL_MS;
    controller = new AbortController();
    pending = fetch("/api/presence", { credentials: "include", headers: authHeaders(token),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(PRESENCE_POLL_MS)]),
    }).then((response) => response.ok ? response.json() : null)
      .then((data: { entries?: PresenceEntryWithExpiry[] } | null) => {
        if (scope !== getOpScopeKey(token) || !Array.isArray(data?.entries)) return;
        updateEntries(data.entries);
      })
      .catch(() => {})
      .finally(() => { pending = undefined; controller = undefined; schedule(); });
  }
  const onVisibility = () => {
    if (page.hidden) pause();
    else {
      updateEntries(entries);
      poll();
    }
  };
  return {
    getSnapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        page.addEventListener("visibilitychange", onVisibility);
        updateEntries(entries);
        poll();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          page.removeEventListener("visibilitychange", onVisibility);
          pause();
        }
      };
    },
    reset() {
      controller?.abort();
      pause();
      updateEntries(EMPTY);
    },
  };
}

let current: { scope: string; store: ReturnType<typeof createPresenceStore> } | undefined;
subscribeOpInvalidation((scope) => {
  if (scope !== null) return;
  current?.store.reset();
  current = undefined;
});

export function useWorkspacePresence(token: string) {
  const scope = getOpScopeKey(token);
  const store = useMemo(() => {
    if (current?.scope !== scope) {
      if (typeof document === "undefined") return undefined;
      current = { scope, store: createPresenceStore(token, document) };
    }
    return current.store;
  }, [scope, token]);
  return useSyncExternalStore(store?.subscribe ?? (() => () => {}), store?.getSnapshot ?? (() => EMPTY), () => EMPTY);
}
