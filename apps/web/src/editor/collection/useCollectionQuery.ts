import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import { buildFilterQueryParams, useQueryFilters } from "./FilterPanel.tsx";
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

export function useCollectionQuery({ collectionId, token, filters, filterCombinator, sorts, schemaVersion, onFields }: CollectionQueryOptions) {
  const [fields, setFields] = useState<Field[]>([]);
  const [rows, setRows] = useState<RecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef({ seq: 0, busy: false, cursor: null as string | null });
  type CreatedRecord = { row: RecordRow; titles?: Record<string, string> };
  const creatingDuringLoad = useRef<CreatedRecord[] | null>(null);
  const onFieldsRef = useRef(onFields);
  useLayoutEffect(() => { onFieldsRef.current = onFields; }, [onFields]);
  const queryFilters = useQueryFilters(filters, fields);

  const mergeRelationTitles = useCallback((extra?: Record<string, string>) => {
    if (extra) setRelationTitles((prev) => ({ ...prev, ...extra }));
  }, []);

  const query = useCallback((cursor?: string, fresh = false) => callOp<CollectionQueryResult>("collection.query", {
    collectionId,
    limit: COLLECTION_PAGE_SIZE,
    cursor,
    sorts: sorts.length ? sorts : undefined,
    ...buildFilterQueryParams(queryFilters, filterCombinator),
  }, token, { fresh }), [collectionId, token, sorts, queryFilters, filterCombinator]);

  const load = useCallback(async (created: CreatedRecord[] = []) => {
    const requestedAt = performance.now();
    const seq = ++request.current.seq;
    creatingDuringLoad.current = created;
    Object.assign(request.current, { busy: true, cursor: null });
    setLoading(true);
    setLoadingMore(false);
    setNextCursor(null);
    setError(null);
    try {
      const data = await withDefaultSchema(collectionId, token, () => query(undefined, created.length > 0));
      if (request.current.seq !== seq) return;
      onFieldsRef.current(data.fields, {
        templates: data.templates ?? [],
        savedViews: data.savedViews,
        relationTitles: data.relationTitles,
        requestedAt,
      });
      setFields(data.fields);
      const page = appendRows(appendRows([], data.rows), created.map(({ row }) => row));
      setRows(page);
      setTotal(Math.max(data.total ?? 0, page.length));
      setRelationTitles(Object.assign({}, data.relationTitles, ...created.map(({ titles }) => titles)));
      request.current.cursor = data.nextCursor ?? null;
      setNextCursor(request.current.cursor);
    } catch (err) {
      if (request.current.seq === seq) setError(err instanceof Error ? err.message : "加载失败");
    } finally {
      if (request.current.seq === seq) {
        request.current.busy = false;
        creatingDuringLoad.current = null;
        setLoading(false);
      }
    }
  }, [collectionId, token, query]);

  const addCreatedRecord = useCallback((row: RecordRow, titles?: Record<string, string>) => {
    setRows((prev) => appendRows(prev, [row]));
    setTotal((prev) => prev + 1);
    mergeRelationTitles(titles);
    if (creatingDuringLoad.current) void load([...creatingDuringLoad.current, { row, titles }]);
  }, [load, mergeRelationTitles]);

  const loadMore = useCallback(async () => {
    const { cursor, busy } = request.current;
    if (!cursor || busy) return;
    const seq = ++request.current.seq;
    request.current.busy = true;
    setLoadingMore(true);
    setError(null);
    try {
      const data = await query(cursor);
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
  }, [query, mergeRelationTitles]);

  useLayoutEffect(() => {
    void load();
    return () => { request.current.seq += 1; };
  }, [load, schemaVersion]);

  return {
    fields, setFields, rows, setRows, total, setTotal, nextCursor, queryFilters,
    relationTitles, mergeRelationTitles, addCreatedRecord, error, setError, loading, loadingMore, load, loadMore,
  };
}
