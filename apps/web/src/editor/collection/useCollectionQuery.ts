import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import { buildFilterQueryParams, toQueryFilters, useQueryFilters, type QueryFilters } from "./FilterPanel.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import type { RecordTemplateItem } from "./TemplateManagerModal.tsx";
import { withDefaultSchema } from "./defaultSchema.ts";
import { COLLECTION_PAGE_SIZE, type SavedViewSpec } from "./optionUtils.ts";

interface CollectionQueryResult {
  fields: Field[];
  rows: RecordRow[];
  nextCursor: string | null;
  total: number;
  templates?: RecordTemplateItem[];
  savedViews?: SavedViewSpec[];
  relationTitles?: Record<string, string>;
}

interface CollectionQueryOptions extends Pick<ViewQueryProps, "filters" | "filterCombinator" | "sorts" | "schemaVersion" | "onFields"> {
  collectionId: string;
  token: string;
}

function appendRows(previous: RecordRow[], incoming: RecordRow[]): RecordRow[] {
  const seen = new Set(previous.map((row) => row.id));
  return [...previous, ...incoming.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  })];
}

function fetchPage(
  query: Pick<CollectionQueryOptions, "collectionId" | "token" | "sorts" | "filterCombinator">,
  filters: QueryFilters,
  cursor?: string,
  fresh = false,
) {
  return callOp<CollectionQueryResult>("collection.query", {
    collectionId: query.collectionId,
    limit: COLLECTION_PAGE_SIZE,
    cursor,
    sorts: query.sorts.length ? query.sorts : undefined,
    ...buildFilterQueryParams(filters, query.filterCombinator),
  }, query.token, { fresh });
}

export function useCollectionQuery({ collectionId, token, filters, filterCombinator, sorts, schemaVersion, onFields }: CollectionQueryOptions) {
  const [fields, setFields] = useState<Field[]>([]);
  const [rows, setRows] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef({
    seq: 0, active: false, busy: false, cursor: null as string | null, pageFilters: [] as QueryFilters,
  });
  const onFieldsRef = useRef(onFields);
  useLayoutEffect(() => { onFieldsRef.current = onFields; }, [onFields]);
  const queryFilters = useQueryFilters(filters, fields);
  const latest = useRef({ collectionId, token, sorts, filterCombinator, queryFilters, filters, fields });
  useLayoutEffect(() => {
    latest.current = { collectionId, token, sorts, filterCombinator, queryFilters, filters, fields };
  });

  const mergeRelationTitles = useCallback((extra?: Record<string, string>) => {
    if (extra) setRelationTitles((prev) => ({ ...prev, ...extra }));
  }, []);

  const loadFirst = useCallback(async (fresh: boolean) => {
    if (!request.current.active) return;
    const query = latest.current;
    // Creation can complete before a newly edited filter's debounce has elapsed.
    const filters = fresh ? toQueryFilters(query.filters, query.fields) : query.queryFilters;
    const requestedAt = performance.now();
    const seq = ++request.current.seq;
    Object.assign(request.current, { busy: true, cursor: null });
    setLoading(true);
    setLoadingMore(false);
    setNextCursor(null);
    setError(null);
    try {
      const data = await withDefaultSchema(query.collectionId, query.token, () => fetchPage(query, filters, undefined, fresh));
      if (request.current.seq !== seq) return;
      onFieldsRef.current(data.fields, {
        templates: data.templates ?? [],
        savedViews: data.savedViews,
        relationTitles: data.relationTitles,
        requestedAt,
      });
      setFields(data.fields);
      const page = appendRows([], data.rows);
      setRows(page);
      setTotal(data.total ?? page.length);
      setRelationTitles(data.relationTitles ?? {});
      request.current.cursor = data.nextCursor ?? null;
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
  const refreshAfterCreate = useCallback(() => loadFirst(true), [loadFirst]);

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
      setRows((prev) => appendRows(prev, data.rows));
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
    return () => {
      current.active = false;
      current.seq += 1;
    };
  }, [load, collectionId, token, queryFilters, filterCombinator, sorts, schemaVersion]);

  return {
    fields, setFields, rows, setRows, total, setTotal, nextCursor, queryFilters,
    relationTitles, mergeRelationTitles, refreshAfterCreate, error, setError, loading, loadingMore, load, loadMore,
  };
}
