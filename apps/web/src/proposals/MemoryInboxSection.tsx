import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, EmptyState, Modal, Tag, Textarea } from "@syno/ui";
import { callOp } from "../lib/api.ts";
import { CONTENT_SCOPES, SCOPE_LABELS, type ContentScope } from "../lib/scope-labels.ts";
import { MemoryInboxDetail, type MemoryPrincipal } from "./MemoryInboxDetail.tsx";
import type { InboxSpaceOption } from "./inbox-space.ts";
import {
  MEMORY_ACTION_LABELS, MEMORY_KIND_LABELS, MEMORY_STATUS_LABELS, MEMORY_TAB_STATUSES,
  matchesMemoryFilters, memoryListFilters, memoryStatusLabel,
  type MemoryItem, type MemoryStatus, type MemoryTab, type ScopeFilter,
} from "./memory-inbox.ts";
import styles from "./MemoryInboxSection.module.css";

const EMPTY_LABELS: Record<MemoryTab, string> = {
  candidate: "暂无待确认的记忆",
  active: "暂无已确认的记忆",
  history: "暂无历史记录",
};

interface Props {
  token: string;
  spaces: InboxSpaceOption[];
  spaceFilter: string;
  getNodePath?: (nodeId: string) => string | undefined;
  onNavigateNode?: (nodeId: string) => void;
  refreshVersion: number;
  onMutated: () => void;
}

interface Page {
  memories: MemoryItem[];
  nextCursor: string | null;
}

type Pages = Partial<Record<MemoryStatus, Page>>;

interface MemoryQuery {
  token: string;
  tab: MemoryTab;
  scope: ScopeFilter;
  spaceFilter: string;
}

async function loadPages({ token, tab, scope, spaceFilter }: MemoryQuery, previous: Pages) {
  const pages = await Promise.all(MEMORY_TAB_STATUSES[tab].map(async (status) => {
    const current = previous[status];
    if (current && !current.nextCursor) return [status, current] as const;
    const page = await callOp<Page>("memory.list", {
      ...memoryListFilters(status, scope, spaceFilter),
      ...(current?.nextCursor ? { cursor: current.nextCursor } : {}),
    }, token);
    return [status, { ...page, memories: [...(current?.memories ?? []), ...page.memories] }] as const;
  }));
  return Object.fromEntries(pages);
}

export default function MemoryInboxSection(props: Props) {
  const { token, spaceFilter, refreshVersion, onMutated, spaces, getNodePath, onNavigateNode } = props;
  const [tab, setTab] = useState<MemoryTab>("candidate");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [principals, setPrincipals] = useState<MemoryPrincipal[]>([]);
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [result, setResult] = useState<{ query: MemoryQuery; pages: Pages } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const query = useMemo(() => ({ token, tab, scope, spaceFilter }), [token, tab, scope, spaceFilter]);
  const listSeqRef = useRef(0);
  const loadedDepth = useRef({ query, depth: 1 });
  const lastSpace = useRef(spaceFilter);
  const listRef = useRef<HTMLUListElement>(null);
  const focusOnBack = useRef<string | null>(null);

  const items = useMemo(() => {
    if (result?.query.token !== token) return [];
    const visible = Object.values(result.pages).flatMap((page) => page.memories)
      .filter((item) => matchesMemoryFilters(item, tab, scope, spaceFilter));
    return [...new Map(visible.map((item) => [item.memoryId, item])).values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.memoryId.localeCompare(a.memoryId));
  }, [result, token, tab, scope, spaceFilter]);
  const selected = items.find((item) => item.memoryId === selectedId);

  const loadList = useCallback(async (previous?: Pages) => {
    const seq = ++listSeqRef.current;
    const depth = loadedDepth.current.query === query ? loadedDepth.current.depth : 1;
    setLoading(true);
    setLoadError(null);
    try {
      let pages = await loadPages(query, previous ?? {});
      // Keep the loaded range on refresh so editing a later item survives another item's mutation.
      for (let page = 1; !previous && page < depth && Object.values(pages).some((entry) => entry.nextCursor); page += 1) {
        if (seq !== listSeqRef.current) return;
        pages = await loadPages(query, pages);
      }
      if (seq !== listSeqRef.current) return;
      loadedDepth.current = { query, depth: previous ? depth + 1 : depth };
      setResult({ query, pages });
      setSelectedId((id) => id && Object.values(pages).some(({ memories }) => memories.some((item) => item.memoryId === id)) ? id : null);
    } catch {
      if (seq === listSeqRef.current) setLoadError("加载记忆失败，请刷新列表。");
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    void loadList();
    return () => { listSeqRef.current += 1; };
  }, [loadList, refreshVersion, retry]);

  useEffect(() => {
    if (lastSpace.current === spaceFilter) return;
    lastSpace.current = spaceFilter;
    if (!selected) setSelectedId(null);
  }, [spaceFilter, selected]);

  useLayoutEffect(() => {
    const id = focusOnBack.current;
    if (selectedId || !id) return;
    focusOnBack.current = null;
    listRef.current?.querySelector<HTMLButtonElement>('[data-memory-id="' + CSS.escape(id) + '"]')?.focus();
  }, [selectedId]);

  useEffect(() => {
    let current = true;
    setPrincipals([]);
    void callOp<{ principals: MemoryPrincipal[] }>("principal.list", {}, token).then(({ principals }) => {
      if (current) setPrincipals(principals);
    }).catch(() => {});
    return () => { current = false; };
  }, [token]);

  function changeFilters(nextTab: MemoryTab, nextScope: ScopeFilter) {
    if (nextTab === tab && nextScope === scope) return;
    if (!selected || !matchesMemoryFilters(selected, nextTab, nextScope, spaceFilter)) setSelectedId(null);
    setTab(nextTab);
    setScope(nextScope);
  }

  function backToList() {
    focusOnBack.current = selectedId;
    setSelectedId(null);
  }

  return (
    <section className={styles.section} aria-label="记忆">
      <div className={styles.toolbar}>
        <div className={styles.filters} role="group" aria-label="记忆状态">
          {(Object.keys(MEMORY_TAB_STATUSES) as MemoryTab[]).map((value) => (
            <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={tab === value}
              onClick={() => changeFilters(value, scope)}>
              {MEMORY_STATUS_LABELS[value]}
            </Button>
          ))}
        </div>
        <Button type="button" size="sm" variant="secondary" onClick={() => setCreating(true)}>+ 记录记忆</Button>
        <div className={styles.scopeFilters} role="group" aria-label="按标签筛选记忆">
          {(["all", ...CONTENT_SCOPES] as const).map((value) => (
            <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={scope === value}
              onClick={() => changeFilters(tab, value)}>
              {value === "all" ? "全部" : SCOPE_LABELS[value]}
            </Button>
          ))}
        </div>
      </div>

      <div className={styles.split} data-detail={Boolean(selected) || undefined}>
        <div className={styles.listPane}>
          {items.length > 0 && (
            <ul ref={listRef} className={styles.list} aria-label="记忆列表">
              {items.map((item) => {
                const statusLabel = memoryStatusLabel(item);
                return (
                  <li key={item.memoryId}>
                    <button type="button" className={styles.item} aria-current={item === selected || undefined}
                      data-memory-id={item.memoryId} onClick={() => setSelectedId(item.memoryId)}>
                      <span className={styles.preview}>{item.content}</span>
                      <span className={styles.tags}>
                        <Tag size="sm" color="teal">{SCOPE_LABELS[item.scope]}</Tag>
                        <span>{MEMORY_KIND_LABELS[item.kind]}</span>
                        {statusLabel !== MEMORY_STATUS_LABELS[tab] && <Tag size="sm">{statusLabel}</Tag>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {loadError ? (
            <div className={styles.feedback}>
              <p role="alert">{loadError}</p>
              <Button type="button" variant="secondary" size="sm" onClick={() => setRetry((value) => value + 1)}>{MEMORY_ACTION_LABELS.refresh}</Button>
            </div>
          ) : loading ? <p className={styles.feedback} role="status">加载中…</p>
            : items.length === 0 ? <EmptyState>{EMPTY_LABELS[tab]}</EmptyState>
            : result?.query === query && Object.values(result.pages).some((page) => page.nextCursor) && (
              <div className={styles.feedback}>
                <Button type="button" variant="secondary" size="sm" onClick={() => void loadList(result.pages)}>加载更多</Button>
              </div>
            )}
        </div>
        <div className={styles.detailPane}>
          {selected ? (
            <>
              <Button type="button" size="sm" variant="ghost" className={styles.back} onClick={backToList}>返回列表</Button>
              <MemoryInboxDetail key={selected.memoryId} item={selected} token={token} spaces={spaces} principals={principals}
                getNodePath={getNodePath} onNavigateNode={onNavigateNode} onMutated={onMutated}
                onReload={() => setRetry((value) => value + 1)} />
            </>
          ) : items.length > 0 && <EmptyState>选择一条记忆查看详情</EmptyState>}
        </div>
      </div>

      {creating && (
        <CreateMemory token={token} scopeFilter={scope} spaceFilter={spaceFilter} onClose={() => setCreating(false)}
          onCreated={(memoryId) => {
            listSeqRef.current += 1;
            setCreating(false);
            setTab("candidate");
            setScope("all");
            setSelectedId(memoryId);
            onMutated();
          }} />
      )}
    </section>
  );
}

function CreateMemory({ token, scopeFilter, spaceFilter, onClose, onCreated }: {
  token: string;
  scopeFilter: ScopeFilter;
  spaceFilter: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [content, setContent] = useState("");
  const [scope, setScope] = useState<ContentScope>(scopeFilter === "all" ? "mixed" : scopeFilter);
  const [kind, setKind] = useState<MemoryItem["kind"]>("fact");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceRef] = useState(() => "syno:manual:" + Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")).join(""));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !content.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { memoryId } = await callOp<{ memoryId: string }>("memory.upsert", {
        content: content.trim(), scope, kind, sourceRefs: [sourceRef],
        ...(spaceFilter === "all" ? {} : { spaceId: spaceFilter }),
      }, token);
      onCreated(memoryId);
    } catch {
      setError("保存记忆失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title="记录记忆" size="sm" onClose={() => { if (!busy) onClose(); }}>
      <form className={styles.form} onSubmit={submit}>
        <label className={styles.field}>记忆内容
          <Textarea value={content} onChange={(event) => setContent(event.target.value)} rows={4} maxLength={8000} required autoFocus disabled={busy} />
        </label>
        <div className={styles.fields}>
          <label className={styles.field}>内容标签
            <select value={scope} onChange={(event) => setScope(event.target.value as ContentScope)} disabled={busy}>
              {CONTENT_SCOPES.map((value) => <option key={value} value={value}>{SCOPE_LABELS[value]}</option>)}
            </select>
          </label>
          <label className={styles.field}>类型
            <select value={kind} onChange={(event) => setKind(event.target.value as MemoryItem["kind"])} disabled={busy}>
              {Object.entries(MEMORY_KIND_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </div>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <Button type="button" onClick={onClose} disabled={busy}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy || !content.trim()}>
            {busy ? "保存中…" : "保存为待确认"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
