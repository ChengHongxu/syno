import { useSyncExternalStore } from "react";
import { cacheEpoch, callOp, getOpKey, getOpScopeKey, subscribeOpInvalidation } from "../lib/api.ts";

export interface QuerySnapshot<T> {
  data?: T;
  error?: unknown;
  loading: boolean;
}

const EMPTY = { loading: false };
const disabledQuery = {
  subscribe: () => () => {}, getSnapshot: () => EMPTY, refresh: () => Promise.resolve(),
};
const queries = new Map<string, ReturnType<typeof createQuery<unknown>>>();

function createQuery<T>(op: string, token: string, scope: string, body: unknown) {
  let snapshot: QuerySnapshot<T> = EMPTY;
  let version = 0;
  let invalidatedAt = 0;
  const listeners = new Set<() => void>();
  const publish = (next: QuerySnapshot<T>) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const refresh = (options?: { fresh: boolean }): Promise<void> => {
    if (scope !== getOpScopeKey(token)) return Promise.resolve();
    const request = ++version;
    const epoch = cacheEpoch;
    const current = () => request === version && epoch >= invalidatedAt;
    if (!snapshot.loading) publish({ data: snapshot.data, loading: true });
    return callOp<T>(op, body, token, options).then(
      (data) => { if (current()) publish({ data, loading: false }); },
      (error: unknown) => { if (current()) publish({ data: snapshot.data, error, loading: false }); },
    );
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) void refresh();
      return () => { listeners.delete(listener); };
    },
    refresh,
    updateData(update: (data: T | undefined) => T) {
      const data = update(snapshot.data);
      if (data !== snapshot.data) publish({ ...snapshot, data });
    },
    isObserved: () => listeners.size > 0,
    invalidate(changedScope: string | null, ops: ReadonlySet<string>) {
      if (changedScope !== null && (scope !== changedScope || !ops.has(op))) return;
      invalidatedAt = cacheEpoch;
      if (changedScope !== null && listeners.size) void refresh();
      else publish(EMPTY);
    },
  };
}

subscribeOpInvalidation((scope, ops) => {
  for (const query of queries.values()) query.invalidate(scope, ops);
  if (scope === null) queries.clear();
});

export function getOpQuery<T>(op: string, body: unknown, token: string) {
  const scope = getOpScopeKey(token);
  const key = getOpKey(scope, op, body);
  let query = queries.get(key);
  if (!query) {
    if (queries.size >= 128) {
      for (const [k, entry] of queries) if (!entry.isObserved()) queries.delete(k);
    }
    query = createQuery(op, token, scope, body ?? {});
    queries.set(key, query);
  }
  return query as ReturnType<typeof createQuery<T>>;
}

export function useOpQuery<T>(op: string, body: unknown, token: string | null) {
  const query = token === null ? disabledQuery : getOpQuery<T>(op, body, token);
  const snapshot = useSyncExternalStore<QuerySnapshot<T>>(query.subscribe, query.getSnapshot, () => EMPTY);
  return { ...snapshot, refresh: query.refresh };
}
