import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { callOp } from "./api.ts";
import { trimTagText, type TagColor, type WorkspaceTag } from "./tags.ts";
import { getOpQuery, type QuerySnapshot } from "../state/queryStore.ts";

type TagList = { tags: WorkspaceTag[]; colors: Record<string, TagColor> };
const emptyTags: WorkspaceTag[] = [];
const emptyColors: Record<string, TagColor> = {};
const snapshot: QuerySnapshot<TagList> = { loading: false };
const noQuery = { subscribe: () => () => {}, getSnapshot: () => snapshot };

function useTagList(token: string | null, query = "", version = 0) {
  const store = token ? getOpQuery<TagList>("tag.list", query ? { limit: 200, query } : { limit: 200 }, token) : null;
  const { subscribe, getSnapshot } = store ?? noQuery;
  const previousVersion = useRef(version);
  useEffect(() => {
    if (previousVersion.current !== version) void store?.refresh();
    previousVersion.current = version;
  }, [store, version]);
  return useSyncExternalStore(subscribe, getSnapshot, noQuery.getSnapshot);
}

export function useWorkspaceTags(token: string | null, limit = 100, version = 0, input = "") {
  const query = trimTagText(input);
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    if (!token || !query || query.length > 200) return;
    const timer = setTimeout(() => setDebounced(query), 150);
    return () => clearTimeout(timer);
  }, [token, query]);
  const base = useTagList(token, "", version);
  const search = useTagList(query && query === debounced && query.length <= 200 ? token : null, query);
  const { data, error } = query ? search : base;
  const tags = data?.tags ?? emptyTags;
  return { tags: tags.length > limit ? tags.slice(0, limit) : tags, colors: base.data?.colors ?? emptyColors, query, error };
}

export function setTagColor(token: string, tag: string, color: TagColor | null) {
  // callOp invalidates the shared tag.list query after successful tag mutations.
  return callOp("tag.setColor", { tag, color }, token);
}
