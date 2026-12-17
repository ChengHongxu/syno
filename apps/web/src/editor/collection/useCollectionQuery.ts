import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { appendUniqueRows } from "./appendUniqueRows.ts";
import { callOp, getOpScopeKey, subscribeOpWrites } from "../../lib/api.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import { buildFilterQueryParams, toQueryFilters, useQueryFilters, type QueryFilters } from "./FilterPanel.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import type { RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { withDefaultSchema } from "./defaultSchema.ts";
import { COLLECTION_PAGE_SIZE, type SavedViewSpec } from "./optionUtils.ts";
import { recordChangesQuery } from "./recordQueryChange.ts";

interface CollectionQueryResult {
  fields: Field[];
  rows: RecordRow[];
  nextCursor: string | null;
  total: number;
  templates?: RecordTemplateItem[];
  savedViews?: SavedViewSpec[];
  relationTitles?: Record<string, string>;
}

interface CollectionQueryOptions extends Pick<ViewQueryProps, "filters" | "filterCombinator" | "sorts" | "schemaVersion" | "onFields" | "fixedFilters" | "initialFields"> {
  collectionId: string;
  token: string;
}

function fetchPage(
  query: Pick<CollectionQueryOptions, "collectionId" | "token" | "sorts" | "filterCombinator" | "fixedFilters">,
  filters: QueryFilters,
  cursor?: string,
  fresh = false,
) {
  const userFilters = buildFilterQueryParams(filters, query.filterCombinator);
  const conditions = query.fixedFilters?.length ? {
    filterGroup: { combinator: "and", rules: [...query.fixedFilters, ...(userFilters.filterGroup ? [userFilters.filterGroup] : userFilters.filters ?? [])] },
  } : userFilters;
  return callOp<CollectionQueryResult>("collection.query", {
    collectionId: query.collectionId,
    limit: COLLECTION_PAGE_SIZE,
    cursor,
    sorts: query.sorts.length ? query.sorts : undefined,
    ...conditions,
  }, query.token, { fresh });
}

export function useCollectionQuery({ collectionId, token, filters, filterCombinator, sorts, schemaVersion, onFields, fixedFilters, initialFields }: CollectionQueryOptions) {
  const [fields, setFields] = useState<Field[]>(initialFields ?? []);
  const [rows, setRows] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef({
    seq: 0, active: false, busy: false, loaded: 0, refreshSize: 0, refreshTimer: undefined as number | undefined,
    cursor: null as string | null, pageFilters: [] as QueryFilters,
  });
  const onFieldsRef = useRef(onFields);
  useLayoutEffect(() => { onFieldsRef.current = onFields; }, [onFields]);
  const queryFilters = useQueryFilters(filters, fields);
  const latest = useRef({ collectionId, token, sorts, filterCombinator, fixedFilters, queryFilters, filters, fields, rows });
  useLayoutEffect(() => {
    latest.current = { collectionId, token, sorts, filterCombinator, fixedFilters, queryFilters, filters, fields, rows };
  });

  const mergeRelationTitles = useCallback((extra?: Record<string, string>) => {
    if (extra) setRelationTitles((prev) => ({ ...prev, ...extra }));
  }, []);

  const loadFirst = useCallback(async (fresh: boolean, windowSize = 0) => {
    if (!request.current.active) return;
    const query = latest.current;
    // Creation can complete before a newly edited filter's debounce has elapsed.
    const filters = fresh ? toQueryFilters(query.filters, query.fields) : query.queryFilters;
    const requestedAt = performance.now();
    const seq = ++request.current.seq;
    request.current.busy = true;
    setLoading(true);
    setLoadingMore(false);
    if (!windowSize) {
      request.current.cursor = null;
      request.current.loaded = 0;
      setNextCursor(null);
    }
    setError(null);
    try {
      const data = await withDefaultSchema(query.collectionId, query.token, () => fetchPage(query, filters, undefined, fresh));
      if (request.current.seq !== seq) return;
      let page = appendUniqueRows([], data.rows);
      const titles = { ...data.relationTitles };
      let cursor = data.nextCursor ?? null;
      while (cursor && page.length < windowSize) {
        const next = await fetchPage(query, filters, cursor, fresh);
        if (request.current.seq !== seq) return;
        page = appendUniqueRows(page, next.rows);
        Object.assign(titles, next.relationTitles);
        cursor = next.nextCursor === cursor ? null : next.nextCursor ?? null;
      }
      onFieldsRef.current(data.fields, {
        templates: data.templates ?? [],
        savedViews: data.savedViews,
        relationTitles: data.relationTitles,
        requestedAt,
      });
      setFields(data.fields);
      setRows(page);
      request.current.loaded = page.length;
      setTotal(data.total ?? page.length);
      setRelationTitles(titles);
      request.current.cursor = cursor;
      request.current.pageFilters = filters;
      setNextCursor(request.current.cursor);
    } catch (err) {
      if (request.current.seq === seq) setError(err instanceof Error ? err.message : "加载失败");
    } finally {
      if (request.current.seq === seq) {
        request.current.busy = false;
        setLoading(false);
      }
    }
  }, []);

  const load = useCallback(() => loadFirst(false), [loadFirst]);
  const refreshWindow = useCallback((created = false) => {
    const current = request.current;
    if (!current.active) return;
    const size = current.loaded + Number(created && !current.cursor);
    current.refreshSize = Math.max(current.refreshSize, size, 1);
    if (current.refreshTimer !== undefined) return;
    current.refreshTimer = window.setTimeout(() => {
      const size = Math.max(current.refreshSize, current.loaded);
      current.refreshTimer = undefined;
      current.refreshSize = 0;
      void loadFirst(true, size);
    });
  }, [loadFirst]);
  const refreshAfterCreate = useCallback(() => refreshWindow(true), [refreshWindow]);

  const loadMore = useCallback(async () => {
    const { active, cursor, busy, pageFilters } = request.current;
    if (!active || !cursor || busy) return;
    const query = latest.current;
    const seq = ++request.current.seq;
    request.current.busy = true;
    setLoadingMore(true);
    setError(null);
    try {
      const data = await fetchPage(query, pageFilters, cursor);
      if (request.current.seq !== seq) return;
      setRows((prev) => appendUniqueRows(prev, data.rows));
      request.current.loaded += data.rows.length;
      if (typeof data.total === "number") setTotal(data.total);
      mergeRelationTitles(data.relationTitles);
      request.current.cursor = data.nextCursor === cursor ? null : data.nextCursor ?? null;
      setNextCursor(request.current.cursor);
    } catch (err) {
      if (request.current.seq === seq) setError(err instanceof Error ? err.message : "加载更多失败");
    } finally {
      if (request.current.seq === seq) {
        request.current.busy = false;
        setLoadingMore(false);
      }
    }
  }, [mergeRelationTitles]);

  useLayoutEffect(() => {
    const current = request.current;
    current.active = true;
    void load();
    const scope = getOpScopeKey(token);
    const unsubscribe = subscribeOpWrites((changedScope, op, data) => {
      if (changedScope !== scope) return;
      const query = latest.current;
      if (op === "node.delete") {
        const deleted = new Set((data as { deletedIds: string[] }).deletedIds);
        if (query.rows.some(({ id }) => deleted.has(id))) {
          setRows((prev) => prev.filter(({ id }) => !deleted.has(id)));
          refreshWindow();
        }
        return;
      }
      if (op !== "record.create" && op !== "record.update") return;
      const { record, relationTitles } = data as { record: RecordRow; relationTitles?: Record<string, string> };
      if (record.collectionId !== collectionId) return;
      if (op === "record.create") {
        refreshAfterCreate();
        return;
      }
      const before = query.rows.find(({ id }) => id === record.id);
      if (!before) {
        if (current.busy || query.sorts.length || query.queryFilters.length || query.fixedFilters?.length) refreshWindow();
        return;
      }
      if (before.updatedAt > record.updatedAt) return;
      setRows((prev) => prev.map((row) => row.id === record.id && row.updatedAt <= record.updatedAt ? record : row));
      mergeRelationTitles(relationTitles);
      if (current.busy || recordChangesQuery(before, record, query.fields, query.queryFilters,
        query.fixedFilters ?? [], query.sorts, query.filterCombinator)) refreshWindow();
    });
    return () => {
      unsubscribe();
      window.clearTimeout(current.refreshTimer);
      current.refreshTimer = undefined;
      current.refreshSize = 0;
      current.active = false;
      current.seq += 1;
    };
  }, [load, collectionId, token, queryFilters, filterCombinator, fixedFilters, sorts, schemaVersion, refreshWindow, refreshAfterCreate, mergeRelationTitles]);

  return {
    fields, setFields, rows, setRows, total, setTotal, nextCursor, queryFilters,
    relationTitles, mergeRelationTitles, refreshAfterCreate, error, setError, loading, loadingMore, load, loadMore,
  };
}
